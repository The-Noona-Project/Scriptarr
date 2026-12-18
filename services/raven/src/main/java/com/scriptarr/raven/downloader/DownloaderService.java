package com.scriptarr.raven.downloader;

import com.fasterxml.jackson.databind.JsonNode;

import com.scriptarr.raven.library.LibraryChapter;
import com.scriptarr.raven.library.ArchiveImageEntries;
import com.scriptarr.raven.library.SourcePageValidator;
import com.scriptarr.raven.library.ArchiveDownloadEvidence;
import com.scriptarr.raven.library.LibraryNaming;
import com.scriptarr.raven.library.LibraryService;
import com.scriptarr.raven.library.LibraryTitle;
import com.scriptarr.raven.library.IngestProgress;
import com.scriptarr.raven.metadata.MetadataService;
import com.scriptarr.raven.downloader.providers.DownloadProvider;
import com.scriptarr.raven.downloader.providers.DownloadProviderRegistry;
import com.scriptarr.raven.settings.RavenBrokerClient;
import com.scriptarr.raven.settings.RavenDownloadRuntimeSettings;
import com.scriptarr.raven.settings.RavenNamingSettings;
import com.scriptarr.raven.settings.RavenSettingsService;
import com.scriptarr.raven.support.ScriptarrLogger;
import com.scriptarr.raven.vpn.VpnService;
import jakarta.annotation.PreDestroy;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Service;

import javax.imageio.ImageIO;
import java.awt.Color;
import java.awt.Font;
import java.awt.FontMetrics;
import java.awt.Graphics2D;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CancellationException;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/**
 * Serialized Raven download queue that scrapes chapters, stages them under the
 * downloading root, and promotes completed titles into the downloaded root.
 */
@Service
public class DownloaderService {
    private static final String DOWNLOADING_FOLDER_NAME = "downloading";
    private static final String DOWNLOADED_FOLDER_NAME = "downloaded";
    private static final String DOWNLOAD_JOB_KIND = "download";
    private static final String SUPERSEDED_STATUS = "superseded";
    private static final String PRIORITY_HIGH = "high";
    private static final String PRIORITY_NORMAL = "normal";
    private static final String PRIORITY_LOW = "low";
    private static final int PAGE_DOWNLOAD_WORKER_COUNT = 2;
    private static final int CHAPTER_SOURCE_RETRY_ATTEMPTS = 3;
    private static final int CHAPTER_DOWNLOAD_RETRY_ATTEMPTS = 3;
    private static final int IMAGE_DOWNLOAD_RETRY_ATTEMPTS = 3;
    private static final int CHAPTER_DOWNLOAD_PROGRESS_CAP = 90;
    private static final int MAX_PARTIAL_MISSING_PAGES = 2;
    private static final double MAX_PARTIAL_MISSING_RATIO = 0.05d;
    private static final int MISSING_CONTENT_PAGE_THRESHOLD = 3;
    private static final double MISSING_CONTENT_RATIO = 0.10d;
    private static final Duration IMAGE_DOWNLOAD_TIMEOUT = Duration.ofSeconds(30);
    private static final Duration PAGE_DOWNLOAD_TIMEOUT = Duration.ofMinutes(2);
    private static final int MAX_RETAINED_TERMINAL_TASKS = 200;
    private static final int RESTORE_RETRY_ATTEMPTS = 6;
    private static final Duration RESTORE_RETRY_BACKOFF = Duration.ofSeconds(5);
    private static final long RETRY_BACKOFF_MS = 1_500L;
    private static final String WEBCENTRAL_PROVIDER_ID = "weebcentral";
    private static final String WEBCENTRAL_REFERER = "https://weebcentral.com";
    private static final String USER_AGENT =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

    private final Map<String, Map<String, Object>> tasks = new ConcurrentHashMap<>();
    private final Map<String, PrioritizedTask> queuedTasks = new ConcurrentHashMap<>();
    private final Map<String, Thread> runningTaskThreads = new ConcurrentHashMap<>();
    private final Set<String> cancellationRequestedTaskIds = ConcurrentHashMap.newKeySet();
    private final AtomicBoolean persistedTaskRestoreStarted = new AtomicBoolean(false);
    private final AtomicBoolean persistedTaskRestoreInProgress = new AtomicBoolean(false);
    private final CompletableFuture<Void> persistedTaskRestoreCompletion = new CompletableFuture<>();
    private final BulkQueueCoordinator bulkQueueCoordinator;
    private final DownloadCompletionVerifier completionVerifier;
    private final CanonicalArchiveRecovery canonicalArchiveRecovery;
    private final AtomicLong queueSortSequence = new AtomicLong();
    private final Map<String, Long> ingestProgressPersistedAt = new ConcurrentHashMap<>();
    private final Map<String, String> bulkTaskDispatches = new ConcurrentHashMap<>();
    private final AtomicLong queueSequence = new AtomicLong();
    private final Map<String, Object> checkpointLocks = new ConcurrentHashMap<>();
    private final Map<String, Long> checkpointSequences = new ConcurrentHashMap<>();
    private volatile int configuredActiveTitleDownloads = RavenDownloadRuntimeSettings.DEFAULT_ACTIVE_TITLE_DOWNLOADS;
    private volatile int configuredActiveTitleDownloadsPerType = 1;
    private TitleTaskScheduler queueWorker = createQueueWorker(configuredActiveTitleDownloads);
    private java.util.concurrent.ExecutorService pageDownloadWorker = createPageDownloadWorker();
    private final ScheduledExecutorService persistedTaskRestoreWorker =
        Executors.newSingleThreadScheduledExecutor((runnable) -> {
            Thread thread = new Thread(runnable, "raven-task-restore");
            thread.setDaemon(true);
            return thread;
        });
    private final HttpClient httpClient = HttpClient.newBuilder()
        .connectTimeout(Duration.ofSeconds(10))
        .followRedirects(HttpClient.Redirect.NORMAL)
        .build();

    private final DownloadProviderRegistry downloadProviderRegistry;
    private final VpnService vpnService;
    private final HttpClient sourceImages = HttpClient.newBuilder().connectTimeout(java.time.Duration.ofSeconds(8)).build();
    private DownloadConnectivity connectivity;

    /** @param value protected network recovery coordinator */
    @org.springframework.beans.factory.annotation.Autowired
    public void setDownloadConnectivity(DownloadConnectivity value) { connectivity = value; }

    /** @return cached transport diagnostics, independent of application liveness */
    public Map<String, Object> connectivityStatus() { return connectivity == null ? Map.of("state", "unknown") : connectivity.snapshot(); }

    /** @param error source failure @return independently confirmed transport outage, never an HTTP denial */
    boolean confirmedNetworkOutage(Throwable error) {
        return connectivity != null && SourceFailure.network(error)
            && (vpnService == null || vpnService.networkRecoveryAllowed()) && connectivity.confirmOutage();
    }

    /** @return stable transport recovery; lifecycle only */
    boolean networkRecovered() {
        if (connectivity == null) return false;
        connectivity.requestRecovery();
        return connectivity.stableOnline();
    }

    private final LibraryService libraryService;
    private final DownloadIntakeService downloadIntakeService;
    private final MetadataService metadataService;
    private final RavenBrokerClient brokerClient;
    private final RavenSettingsService settingsService;
    private final ScriptarrLogger logger;
    private final DownloadPipeline pipeline;

    /**
     * Create the download queue service.
     *
     * @param downloadProviderRegistry registry of enabled Raven download providers
     * @param vpnService VPN coordinator for optional protected downloads
     * @param libraryService library projection and persistence service
     * @param downloadIntakeService metadata-first Raven intake service
     * @param metadataService metadata persistence service
     * @param brokerClient Sage-backed broker client for Raven state
     * @param settingsService Sage-backed Raven settings service
     * @param logger shared Raven logger
     */
    public DownloaderService(
        DownloadProviderRegistry downloadProviderRegistry,
        VpnService vpnService,
        LibraryService libraryService,
        DownloadIntakeService downloadIntakeService,
        MetadataService metadataService,
        RavenBrokerClient brokerClient,
        RavenSettingsService settingsService,
        ScriptarrLogger logger
    ) {
        this.downloadProviderRegistry = downloadProviderRegistry;
        this.vpnService = vpnService;
        this.libraryService = libraryService;
        this.downloadIntakeService = downloadIntakeService;
        this.metadataService = metadataService;
        this.brokerClient = brokerClient;
        this.settingsService = settingsService;
        this.logger = logger;
        this.pipeline = new DownloadPipeline(brokerClient, tasks, () -> queueWorker, this::persistTask, this::isCancellationRequested,
            () -> libraryService != null && libraryService.remoteIngestRequired());
        this.completionVerifier = new DownloadCompletionVerifier(libraryService);
        this.canonicalArchiveRecovery = new CanonicalArchiveRecovery(libraryService, completionVerifier);
        this.bulkQueueCoordinator = new BulkQueueCoordinator(this, downloadProviderRegistry, libraryService, downloadIntakeService, brokerClient, settingsService);
    }

    /**
     * Start queued Raven task recovery after the web server is ready so stale
     * or large recovery scans cannot block container health checks.
     */
    @EventListener(ApplicationReadyEvent.class)
    public void restorePersistedTasksAfterStartup() {
        if (!persistedTaskRestoreStarted.compareAndSet(false, true)) {
            return;
        }
        persistedTaskRestoreWorker.submit(this::restorePersistedTasks);
    }

    /**
     * Restore queued Raven download tasks so the serialized worker can resume
     * after a container restart.
     */
    public void restorePersistedTasks() {
        if (persistedTaskRestoreCompletion.isDone() || !persistedTaskRestoreInProgress.compareAndSet(false, true)) return;
        try {
            reloadDownloadRuntimeSettings();
            for (int attempt = 1; attempt <= RESTORE_RETRY_ATTEMPTS; attempt++) {
                try {
                    restorePersistedTasksOnce();
                    persistedTaskRestoreCompletion.complete(null);
                    return;
                } catch (Exception error) {
                    logger.warn("DOWNLOAD", "Failed to restore persisted Raven tasks.", "attempt=" + attempt + " reason=" + normalizeString(error.getMessage(), "unknown"));
                    if (attempt < RESTORE_RETRY_ATTEMPTS && !sleepBeforeRestoreRetry()) return;
                }
            }
        } finally {
            persistedTaskRestoreInProgress.set(false);
            if (!persistedTaskRestoreCompletion.isDone() && !persistedTaskRestoreWorker.isShutdown()) {
                persistedTaskRestoreWorker.schedule(this::restorePersistedTasks, 30, TimeUnit.SECONDS);
            }
        }
    }

    private void restorePersistedTasksOnce() throws Exception {
            var payload = brokerClient.listDownloadTasks();
            if (payload == null || !payload.isArray()) {
                throw new IllegalStateException("Raven task restoration did not receive a complete durable task snapshot.");
            }

            List<Map<String, Object>> restoredTasks = new ArrayList<>();
            Map<String, String> durableStatuses = new LinkedHashMap<>();
            Map<String, Map<String, Object>> activeByKey = new LinkedHashMap<>();

            payload.forEach((node) -> {
                Map<String, Object> task = new ConcurrentHashMap<>();
                task.put("taskId", node.path("taskId").asText(""));
                durableStatuses.put(node.path("taskId").asText(""), node.path("status").asText("queued"));
                task.put("jobId", node.path("jobId").asText(node.path("taskId").asText("")));
                task.put("titleId", node.path("titleId").asText(""));
                task.put("titleName", node.path("titleName").asText(""));
                task.put("titleUrl", node.path("titleUrl").asText(""));
                task.put("requestType", node.path("requestType").asText("manga"));
                task.put("requestedBy", node.path("requestedBy").asText("scriptarr"));
                task.put("status", node.path("status").asText("queued"));
                task.put("message", node.path("message").asText(""));
                task.put("percent", node.path("percent").asInt(0));
                task.put("queuedAt", node.path("queuedAt").asText(Instant.now().toString()));
                task.put("updatedAt", node.path("updatedAt").asText(Instant.now().toString()));
                task.put("priority", normalizePriorityLabel(node.path("priority").asText(PRIORITY_NORMAL)));
                long restoredSortOrder = normalizeSortOrder(
                    node.has("sortOrder") ? brokerClientValue(node.path("sortOrder")) : null,
                    -1L
                );
                copyIfPresent(node, task, "providerId");
                copyIfPresent(node, task, "requestId");
                copyIfPresent(node, task, "replacementTitleId");
                copyIfPresent(node, task, "libraryTypeLabel");
                copyIfPresent(node, task, "libraryTypeSlug");
                copyIfPresent(node, task, "workingRoot");
                copyIfPresent(node, task, "downloadRoot");
                copyIfPresent(node, task, "coverUrl");
                copyIfPresent(node, task, "startedAt");
                copyNumberIfPresent(node, task, "downloadSpeedBytesPerSecond");
                if (node.hasNonNull("details")) {
                    var detailsNode = node.path("details");
                    task.put("details", brokerClientPayloadToMap(detailsNode));
                    if (detailsNode.has("selectedMetadata")) {
                        task.put("selectedMetadata", brokerClientPayloadToMap(detailsNode.path("selectedMetadata")));
                    }
                    if (detailsNode.has("selectedDownload")) {
                        task.put("selectedDownload", brokerClientPayloadToMap(detailsNode.path("selectedDownload")));
                    }
                    if (detailsNode.hasNonNull("coverUrl") && !detailsNode.path("coverUrl").asText("").isBlank()) {
                        task.put("coverUrl", detailsNode.path("coverUrl").asText(""));
                    }
                    if (detailsNode.has("priority")) {
                        task.put("priority", normalizePriorityLabel(detailsNode.path("priority").asText(PRIORITY_NORMAL)));
                    }
                    copyIfPresent(detailsNode, task, "startedAt");
                    copyNumberIfPresent(detailsNode, task, "downloadSpeedBytesPerSecond");
                    for (String key : List.of("checkpointSequence", "bulkRunId", "bulkBatchId", "bulkPlanId", "bulkRetryAttempt", "networkWait", "networkInterruptions", "failureCode", "imageRepair", "verifiedDownloads", "completionProblems", "chapterRepair", "intakePending", "actualProgressAt", "stage", "pipeline", "completedAt", "ingestCompletedPages", "ingestTotalPages", "ingestCompletedChapters", "ingestTotalChapters", "ingestCompletedSegments", "ingestTotalSegments")) {
                        if (detailsNode.has(key)) task.put(key, brokerClientValue(detailsNode.path(key)));
                    }
                    if (restoredSortOrder < 0) {
                        restoredSortOrder = normalizeSortOrder(
                            detailsNode.has("sortOrder") ? brokerClientValue(detailsNode.path("sortOrder")) : null,
                            -1L
                        );
                    }
                }
                if (restoredSortOrder < 0) {
                    restoredSortOrder = nextQueuedSortOrder();
                }
                task.put("sortOrder", restoredSortOrder);
                rememberQueueSortOrder(restoredSortOrder);

                String taskId = String.valueOf(task.get("taskId"));
                if (taskId.isBlank()) {
                    return;
                }

                try { ChapterSelection.numbers(normalizeMap(task.get("selectedDownload"))); }
                catch (IllegalArgumentException invalid) { task.put("status", "failed"); task.put("message", invalid.getMessage()); }
                if (Boolean.TRUE.equals(task.get("intakePending"))) task.put("status", "failed");
                String status = String.valueOf(task.get("status"));
                if ("queued".equals(status) || "running".equals(status)) {
                    String dedupeKey = restorableTaskKey(task);
                    if (!dedupeKey.isBlank()) {
                        Map<String, Object> existing = activeByKey.get(dedupeKey);
                        if (existing == null) {
                            activeByKey.put(dedupeKey, task);
                        } else if (compareTaskFreshness(task, existing) >= 0) {
                            markTaskSuperseded(existing, taskId);
                            activeByKey.put(dedupeKey, task);
                        } else {
                            markTaskSuperseded(task, String.valueOf(existing.getOrDefault("taskId", "")));
                        }
                    }
                }

                restoredTasks.add(task);
            });

            for (Map<String, Object> task : restoredTasks) {
                String taskId = String.valueOf(task.get("taskId"));
                if (queuedTasks.containsKey(taskId) || runningTaskThreads.containsKey(taskId)) continue;
                // Terminal history is already durable. Rewriting it can violate a cancelled parent's fence
                // and must never hold the global restore barrier behind unrelated historical jobs.
                if (isTerminalStatus(String.valueOf(task.get("status")))
                    && !normalizeString(task.get("bulkRunId")).isBlank()
                    && normalizeString(task.get("persistenceError")).isBlank()
                    && task.get("status").equals(durableStatuses.get(taskId))) { tasks.put(taskId, task); continue; }
                if (isIngestTask(task)) {
                    if ("queued".equals(task.get("status")) || "running".equals(task.get("status"))) {
                        task.put("status", "failed");
                        task.put("message", "Raven restarted during ingest. Retry reader-page ingest from the admin queue.");
                        task.put("percent", Math.max(0, Math.min(99, toInt(task.get("percent")))));
                    }
                    tasks.put(taskId, task);
                    persistTask(taskId);
                    continue;
                }
                tasks.put(taskId, task);
                try {
                    ChapterSelection.numbers(normalizeMap(task.get("selectedDownload")));
                } catch (IllegalArgumentException invalid) {
                    task.put("status", "failed"); task.put("message", invalid.getMessage());
                    persistTask(taskId); continue;
                }
                if (Boolean.TRUE.equals(task.get("intakePending"))) {
                    task.put("status", "failed"); task.put("message", "Download intake was not accepted before restart. Retry this task explicitly.");
                    persistTask(taskId); continue;
                }
                persistTask(taskId);

                String status = String.valueOf(task.getOrDefault("status", ""));
                if (task.containsKey("networkWait")) { closeBulkWindow(normalizeString(task.get("bulkRunId"))); continue; }
                if ("failed".equals(status) && isRecoverablePersistFailure(task)
                    && normalizeString(task.get("bulkRunId")).isBlank() && recoverCompletedTask(taskId)) {
                    continue;
                }
                if (!"queued".equals(status) && !"running".equals(status)) {
                    continue;
                }

                // Bulk restore rebuilds durable ownership only. Media verification belongs to the admitted
                // execution (process starts with recoverCompletedTask), never the global restore barrier.
                if (normalizeString(task.get("bulkRunId")).isBlank() && recoverCompletedTask(taskId)) {
                    continue;
                }

                task.put("status", "queued");
                task.put("message", "Restored after Raven restart.");
                persistTask(taskId);
                submitQueuedTask(taskId, new DownloadRequest(
                    String.valueOf(task.get("titleName")),
                    String.valueOf(task.get("titleUrl")),
                    String.valueOf(task.get("requestType")),
                    String.valueOf(task.get("requestedBy")),
                    String.valueOf(task.getOrDefault("providerId", "")),
                    String.valueOf(task.getOrDefault("requestId", "")),
                    normalizeMap(task.get("selectedMetadata")),
                    normalizeMap(task.get("selectedDownload")),
                    String.valueOf(task.getOrDefault("replacementTitleId", "")),
                    String.valueOf(task.getOrDefault("priority", PRIORITY_NORMAL))
                ));
        }
        pruneTerminalTaskHistory();
    }

    private boolean isRecoverablePersistFailure(Map<String, Object> task) {
        String message = normalizeString(task.get("message")).toLowerCase(Locale.ROOT);
        return "failed".equals(normalizeString(task.get("status")).toLowerCase(Locale.ROOT))
            && (message.contains("persist raven title") || message.contains("persist raven chapters"));
    }

    private boolean isIngestTask(Map<String, Object> task) {
        Map<String, Object> details = normalizeMap(task.get("details"));
        return "raven-ingest".equals(normalizeString(task.get("providerId")))
            || "library-ingest".equals(normalizeString(details.get("kind")))
            || "retry-ingest".equals(normalizeString(details.get("recoveryAction")));
    }

    private boolean sleepBeforeRestoreRetry() {
        try {
            Thread.sleep(RESTORE_RETRY_BACKOFF.toMillis());
            return true;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            logger.warn("DOWNLOAD", "Interrupted while retrying Raven task restore.", interrupted.getMessage());
            return false;
        }
    }

    /**
     * Search the upstream source for titles Raven can queue.
     *
     * @param query user-supplied search text
     * @return normalized search results
     */
    public List<Map<String, String>> searchTitles(String query) {
        return downloadProviderRegistry.enabledProviders().stream()
            .findFirst()
            .map((provider) -> provider.searchTitles(query).stream()
                .map((entry) -> {
                    Map<String, String> next = new LinkedHashMap<>(entry);
                    next.put("providerId", provider.id());
                    next.put("provider", provider.name());
                    next.putIfAbsent("titleName", entry.getOrDefault("title", ""));
                    next.putIfAbsent("titleUrl", entry.getOrDefault("href", ""));
                    next.putIfAbsent("requestType", LibraryNaming.normalizeTypeLabel(entry.getOrDefault("type", "manga")));
                    next.putIfAbsent("status", "available");
                    return next;
                })
                .toList())
            .orElse(List.of());
    }

    /**
     * Queue every provider title matching the supplied browse filters.
     *
     * @param providerId explicit provider id for the bulk browse path
     * @param type requested display type label
     * @param nsfw whether adult-only titles should be included
     * @param titlePrefix visible title prefix filter
     * @param requestedBy user or system actor requesting the bulk queue
     * @return bulk queue summary
     */
    public BulkQueueDownloadResult bulkQueueDownload(String providerId, String type, Boolean nsfw, String titlePrefix, String requestedBy) {
        return bulkQueueCoordinator.queueLegacy(providerId, type, nsfw, titlePrefix, requestedBy);
    }

    /**
     * Expose durable run discovery and task ownership without the UI history cap.
     *
     * @return bulk run gateway
     */
    public BulkRunGateway bulkRunGateway() { return bulkQueueCoordinator; }

    /** Return the stable successful-restoration barrier. */
    CompletableFuture<Void> restorationCompletion() { return persistedTaskRestoreCompletion; }

    /** Return live task evidence for merging with durable owned history. */
    List<Map<String, Object>> bulkTaskSnapshots() { return tasks.values().stream().map(Map::copyOf).toList(); }

    /**
     * Persist failed bulk executions after a transient broker outage without dispatching work.
     * Only the lifecycle reconciler calls this operation; task and run status reads remain pure.
     */
    synchronized void reconcileFailedBulkTaskPersistence() {
        List<Map<String, Object>> dirty = tasks.values().stream().filter(BulkTaskTerminalRecovery::dirtyFailure).toList();
        if (dirty.isEmpty()) return;
        Map<String, Map<String, Object>> durable = new LinkedHashMap<>();
        try {
            var rows = brokerClient.listDownloadTasks();
            if (rows == null || !rows.isArray()) throw new IllegalStateException("Invalid durable task snapshot.");
            rows.forEach(node -> durable.put(node.path("taskId").asText(""), brokerClientPayloadToMap(node)));
        } catch (Exception error) {
            logger.warn("DOWNLOAD", "Failed bulk task persistence is awaiting broker recovery.", error.getMessage());
            return;
        }
        for (Map<String, Object> task : dirty) {
            String taskId = normalizeString(task.get("taskId"));
            if (runningTaskThreads.containsKey(taskId) || queuedTasks.containsKey(taskId) || bulkTaskDispatches.containsKey(taskId)
                || cancellationRequestedTaskIds.contains(taskId) || tasks.get(taskId) != task) continue;
            Map<String, Object> saved = durable.get(taskId);
            if (!BulkTaskTerminalRecovery.matchingFailure(task, saved) && !BulkTaskTerminalRecovery.writableShadow(task, saved)) continue;
            Map<String, Object> repaired = new ConcurrentHashMap<>(task);
            try {
                persistTaskSnapshot(taskId, repaired);
                tasks.replace(taskId, task, repaired);
            } catch (RuntimeException error) {
                // Keep the original dirty snapshot available for the next lifecycle pass.
                logger.warn("DOWNLOAD", "Failed bulk task persistence remains pending.", "taskId=" + taskId);
            }
        }
    }

    /** Check active source identity without adopting another task owner. */
    boolean bulkTitleAlreadyActive(String url, String type, String ignoredId) {
        return tasks.values().stream().anyMatch(task -> !ignoredId.equals(normalizeString(task.get("taskId")))
            && Set.of("queued", "running").contains(normalizeString(task.get("status")))
            && java.util.Objects.equals(BulkTitleSelection.canonicalSeriesUrl(url), BulkTitleSelection.canonicalSeriesUrl(normalizeString(task.get("titleUrl"))))
            && LibraryNaming.normalizeTypeSlug(type).equals(LibraryNaming.normalizeTypeSlug(normalizeString(task.get("requestType")))));
    }

    /** Require a healthy archive and reusable reader pages. */
    boolean bulkChapterHealthy(LibraryChapter chapter) { return completionVerifier.healthy(chapter); }

    /** Persist a stable owned identity before submitting any executable download. */
    synchronized Map<String, Object> queueBulkOwned(String taskId, String runId, String batchId, String planId, DownloadRequest request) {
        ChapterSelection.numbers(request.selectedDownload());
        if (bulkQueueCoordinator.isRunCancelled(runId)) throw new CancellationException("Bulk run cancelled.");
        Map<String, Object> existing = tasks.get(taskId);
        if (existing == null) {
            try {
                var records = brokerClient.listDownloadTasks();
                if (records == null || !records.isArray()) throw new IllegalStateException("Invalid durable task snapshot.");
                for (var node : records) {
                    if (taskId.equals(node.path("taskId").asText())) {
                        existing = brokerClientPayloadToMap(node);
                        Map<String, Object> detail = normalizeMap(existing.get("details"));
                        for (String key : List.of("checkpointSequence", "bulkRunId", "bulkBatchId", "bulkPlanId", "bulkRetryAttempt", "selectedMetadata", "selectedDownload", "actualProgressAt", "stage", "pipeline", "completedAt")) {
                            if (!existing.containsKey(key) && detail.containsKey(key)) existing.put(key, detail.get(key));
                        }
                        break;
                    }
                }
            } catch (Exception error) { throw new IllegalStateException("Could not verify durable bulk task identity.", error); }
        }
        if (existing != null) {
            if (!runId.equals(normalizeString(existing.get("bulkRunId"))) || !batchId.equals(normalizeString(existing.get("bulkBatchId")))) {
                throw new IllegalStateException("Bulk task identity belongs to another owner.");
            }
            if (!(existing instanceof ConcurrentHashMap<?, ?>)) {
                Map<String, Object> stable = new ConcurrentHashMap<>();
                existing.forEach((key, value) -> { if (value != null) stable.put(key, value); });
                existing = stable;
            }
            tasks.put(taskId, existing);
            if ("queued".equals(normalizeString(existing.get("status"))) && !queuedTasks.containsKey(taskId) && !runningTaskThreads.containsKey(taskId)) {
                persistTask(taskId);
                submitQueuedTask(taskId, request);
            }
            return Map.copyOf(existing);
        }
        Map<String, Object> selectedDownload = request.selectedDownload() == null ? Map.of() : request.selectedDownload();
        Map<String, Object> task = new ConcurrentHashMap<>();
        task.put("taskId", taskId);
        task.put("jobId", taskId);
        task.put("titleId", normalizeString(selectedDownload.get("appendTitleId")));
        task.put("titleName", request.titleName());
        task.put("titleUrl", request.titleUrl());
        task.put("requestType", request.requestType());
        task.put("requestedBy", request.requestedBy());
        task.put("providerId", request.providerId() == null ? "" : request.providerId());
        task.put("requestId", request.requestId() == null ? "" : request.requestId());
        task.put("replacementTitleId", request.replacementTitleId() == null ? "" : request.replacementTitleId());
        task.put("status", "queued");
        task.put("message", "Queued for Raven download.");
        task.put("percent", 0);
        task.put("queuedAt", Instant.now().toString());
        task.put("updatedAt", Instant.now().toString());
        task.put("libraryTypeLabel", LibraryNaming.normalizeTypeLabel(request.requestType()));
        task.put("libraryTypeSlug", LibraryNaming.normalizeTypeSlug(request.requestType()));
        task.put("selectedMetadata", request.selectedMetadata() == null ? Map.of() : request.selectedMetadata());
        task.put("selectedDownload", selectedDownload);
        task.put("coverUrl", resolveCoverUrl(request));
        task.put("priority", normalizePriorityLabel(request.priority()));
        task.put("sortOrder", nextQueuedSortOrder());
        task.put("startedAt", "");
        task.put("downloadSpeedBytesPerSecond", 0L);
        task.put("bulkRunId", runId);
        task.put("bulkBatchId", batchId);
        task.put("bulkPlanId", planId);
        task.put("stage", "queued");
        task.put("actualProgressAt", Instant.now().toString());
        task.put("details", buildTaskDetails(task));
        tasks.put(taskId, task);
        try { persistTask(taskId); }
        catch (RuntimeException error) { tasks.remove(taskId, task); throw error; }
        submitQueuedTask(taskId, request);
        return Map.copyOf(task);
    }

    /** Cancel only an active task matching the specified durable run owner. */
    synchronized void cancelBulkOwned(String taskId, String runId) {
        Map<String, Object> task = tasks.get(taskId);
        if (task != null && runId.equals(normalizeString(task.get("bulkRunId")))
            && Set.of("queued", "running").contains(normalizeString(task.get("status")))) cancelTask(taskId);
    }

    private List<Map<String, String>> expectedChapters(Map<String, Object> task) {
        Map<String, Object> selected = normalizeMap(task.get("selectedDownload"));
        Object raw = selected.get("expectedChapters");
        if (!(raw instanceof List<?> rows) || rows.isEmpty()) return ChapterSelection.expected(selected);
        return rows.stream().map(row -> {
            Map<String, String> next = new LinkedHashMap<>();
            normalizeMap(row).forEach((key, value) -> next.put(key, normalizeString(value)));
            return next;
        }).toList();
    }

    private void rememberExpectedChapters(String taskId, List<Map<String, String>> chapters) {
        Map<String, Object> task = tasks.get(taskId);
        if (task == null) return;
        Map<String, Object> selected = new LinkedHashMap<>(normalizeMap(task.get("selectedDownload")));
        if (selected.get("expectedChapters") instanceof List<?> rows && !rows.isEmpty()) return;
        selected.put("expectedChapters", List.copyOf(chapters));
        task.put("selectedDownload", selected);
        persistTask(taskId);
    }

    private void verifyExpectedSourceChapters(String taskId, List<Map<String, String>> source) {
        Map<String, Object> task = tasks.get(taskId);
        String titleId = normalizeString(task.get("titleId"), normalizeString(normalizeMap(task.get("selectedDownload")).get("appendTitleId")));
        LibraryTitle catalog = titleId.isBlank() ? null : libraryService.findTitle(titleId);
        List<Map<String, String>> expected = expectedChapters(task);
        if (expected.isEmpty()) {
            Object selected = normalizeMap(task.get("selectedDownload")).get("chapterNumbers");
            if (selected instanceof List<?> numbers) expected = numbers.stream().map(n -> Map.of("chapter_number", normalizeString(n))).toList();
        }
        for (Map<String, String> wanted : expected) {
            boolean exists = source.stream().anyMatch(row -> DownloadCompletionVerifier.number(row.get("chapter_number")).equals(DownloadCompletionVerifier.number(wanted.get("chapter_number")))
                || (!normalizeString(wanted.get("href")).isBlank() && wanted.get("href").equals(row.get("href"))));
            boolean ready = catalog != null && catalog.chapters() != null && catalog.chapters().stream().anyMatch(c -> DownloadCompletionVerifier.matches(c,wanted) && completionVerifier.archiveHealthy(c));
            if (!exists && !ready) throw new IllegalStateException("Expected source chapter disappeared before it became reader-ready: " + normalizeString(wanted.get("chapter_number")));
        }
    }

    /**
     * Restore catalog-only gaps from current failed owned plans without retrying any execution.
     * @param runId non-cancelled parent run selected by the restore-gated lifecycle
     * @param owned complete durable owned task history
     * @return updated diagnostic observations
     */
    List<Map<String, Object>> reconcileBulkChapterGaps(String runId, List<Map<String, Object>> owned) {
        List<Map<String, Object>> observed = new ArrayList<>();
        Map<String, JsonNode> plans = new LinkedHashMap<>();
        try {
            JsonNode records = brokerClient.listJobTasks(runId, "");
            if (records == null || !records.isArray()) throw new IllegalStateException("Durable chapter plans are unavailable.");
            records.forEach(row -> plans.put(row.path("taskId").asText(), row));
        } catch (Exception failure) { throw new IllegalStateException("Durable chapter plans are unavailable.", failure); }
        for (Map<String, Object> original : owned) {
            Map<String, Object> task = new LinkedHashMap<>(original);
            normalizeMap(original.get("details")).forEach(task::putIfAbsent);
            JsonNode plan = plans.get(normalizeString(task.get("bulkPlanId")));
            boolean currentPlan = plan != null && "bulk-title-plan".equals(plan.path("payload").path("kind").asText())
                && runId.equals(plan.path("payload").path("runId").asText()) && !"cancelled".equals(plan.path("status").asText())
                && normalizeString(task.get("taskId")).equals(plan.path("result").path("downloadTaskId").asText());
            if (!currentPlan || bulkQueueCoordinator.isRunCancelled(runId)
                || !"failed".equals(normalizeString(task.get("status"))) || !runId.equals(normalizeString(task.get("bulkRunId")))
                || normalizeString(task.get("titleId")).isBlank() || expectedChapters(task).isEmpty()
                || runningTaskThreads.containsKey(normalizeString(task.get("taskId")))) { observed.add(original); continue; }
            try {
                LibraryTitle title = libraryService.restorePlannedChapterGaps(normalizeString(task.get("titleId")),
                    normalizeString(task.get("titleUrl")), expectedChapters(task));
                observed.add(checkpointBulkChapterProblems(task, completionVerifier.problems(title, expectedChapters(task), false)));
            } catch (IllegalStateException unavailable) {
                logger.warn("DOWNLOAD", "Chapter gap reconciliation remains unresolved; other owned outcomes will still be observed.",
                    "runId=" + runId + " taskId=" + normalizeString(task.get("taskId")));
                observed.add(original);
            }
        }
        return List.copyOf(observed);
    }

    /** Re-read and merge diagnostics under the same boundary as accepted retries; never replace a newer execution. */
    private synchronized Map<String, Object> checkpointBulkChapterProblems(Map<String, Object> observed, List<Map<String, Object>> problems) {
        String id = normalizeString(observed.get("taskId"));
        Map<String, Object> current = loadDurableBulkRetryTask(id);
        normalizeMap(current.get("details")).forEach(current::putIfAbsent);
        if (!"failed".equals(normalizeString(current.get("status"))) || bulkQueueCoordinator.isRunCancelled(normalizeString(current.get("bulkRunId")))
            || normalizeString(current.get("message")).toLowerCase(Locale.ROOT).startsWith("cancelled")
            || runningTaskThreads.containsKey(id) || queuedTasks.containsKey(id) || bulkTaskDispatches.containsKey(id)) return current;
        for (String key : List.of("taskId", "bulkRunId", "bulkBatchId", "bulkPlanId", "bulkRetryAttempt", "titleId", "titleUrl", "queuedAt", "startedAt", "selectedDownload", "selectedMetadata")) {
            if (!BulkOwnedTaskObservation.sameValue(observed.get(key), current.get(key))) return current;
        }
        if (problems.isEmpty() || BulkOwnedTaskObservation.sameValue(problems, current.get("completionProblems"))) return current;
        current.put("completionProblems", problems); persistTaskSnapshot(id, current);
        Map<String, Object> local = tasks.get(id);
        if (local != null && "failed".equals(normalizeString(local.get("status")))
            && BulkOwnedTaskObservation.sameValue(local.get("bulkRetryAttempt"), current.get("bulkRetryAttempt"))
            && BulkOwnedTaskObservation.sameValue(local.get("startedAt"), current.get("startedAt"))) local.put("completionProblems", problems);
        current.put("details", buildTaskDetails(current)); return current;
    }

    private void requireComplete(String taskId, LibraryTitle title) {
        Map<String, Object> task = tasks.get(taskId);
        List<Map<String, String>> expected = expectedChapters(task);
        LibraryTitle persisted = title == null ? null : libraryService.findTitle(title.id());
        if (completionVerifier.complete(persisted, expected)) return;
        List<Map<String, Object>> problems = completionVerifier.problems(persisted, expected, true);
        task.put("completionProblems", problems);
        String message = problems.isEmpty() ? "Planned chapter completion could not be verified." : normalizeString(problems.getFirst().get("message"));
        throw new IllegalStateException(message);
    }

    private void finishCanonicalIngest(String taskId, DownloadRequest request, LibraryTitle recovered) throws Exception {
        throwIfCancelled(taskId);
        LibraryTitle title = persistSelectedMetadata(recovered, request);
        Map<String, Object> task = tasks.get(taskId);
        task.put("titleId", title.id());
        task.put("libraryTypeLabel", title.libraryTypeLabel());
        task.put("libraryTypeSlug", title.libraryTypeSlug());
        task.put("workingRoot", normalizeString(title.workingRoot()));
        task.put("downloadRoot", normalizeString(title.downloadRoot()));
        task.put("coverUrl", normalizeString(title.coverUrl()));
        update(taskId, "running", "Resuming reader-page ingest from verified canonical CBZ archives.", 98);
        if (!completionVerifier.complete(title, expectedChapters(task))) {
            pipeline.handoff(taskId, title.id(), title.downloadRoot());
            title = libraryService.ingestTitle(title.id(), request.requestedBy(), () -> isCancellationRequested(taskId), progress -> rememberIngestProgress(taskId, progress));
        }
        throwIfCancelled(taskId);
        requireComplete(taskId, title);
        pipeline.verifying(taskId);
        update(taskId, "completed", "Recovered Raven download from unchanged canonical archives.", 100);
    }

    private void rememberIngestProgress(String taskId, IngestProgress progress) {
        Map<String, Object> task = tasks.get(taskId);
        if (task == null) return;
        boolean chapterAdvanced = progress.completedChapters() > toInt(task.get("ingestCompletedChapters"));
        task.put("stage", progress.stage());
        task.put("ingestCompletedPages", progress.completedPages());
        task.put("ingestTotalPages", progress.totalPages());
        task.put("ingestCompletedChapters", progress.completedChapters());
        task.put("ingestTotalChapters", progress.totalChapters());
        task.put("ingestCompletedSegments", progress.completedSegments());
        task.put("ingestTotalSegments", progress.totalSegments());
        task.put("updatedAt", Instant.now().toString());
        if (progress.advanced()) task.put("actualProgressAt", Instant.now().toString());
        long now = System.currentTimeMillis();
        if (chapterAdvanced || now - ingestProgressPersistedAt.getOrDefault(taskId, 0L) >= 10_000L) {
            persistTask(taskId);
            ingestProgressPersistedAt.put(taskId, now);
        }
    }


    /**
     * Accept a root-authorized selected-chapter repair with durable owner-scoped idempotency.
     * @param titleId canonical title @param body selected IDs, stable key and authenticated actor
     * @return original durable task for retries, or the newly accepted task
     */
    public synchronized Map<String, Object> queueChapterRepair(String titleId, Map<String, Object> body) {
        if (!persistedTaskRestoreCompletion.isDone() || persistedTaskRestoreCompletion.isCompletedExceptionally()) throw new IllegalStateException("Download restoration has not completed; retry shortly.");
        List<String> ids = ChapterRepairSelection.ids(body);
        String requestKey = ChapterRepairSelection.requestId(body.get("requestId"));
        String owner = normalizeString(body.get("requestedBy"));
        if (owner.isBlank()) throw new IllegalArgumentException("An authenticated repair owner is required.");
        String choice = normalizeString(body.get("candidateId"));
        if (!choice.isEmpty() && (ids.size()!=1 || !choice.matches("[0-9a-f]{64}"))) throw new IllegalArgumentException("Invalid alternative selection.");
        String taskId = ChapterRepairSelection.taskId(owner, requestKey), fingerprint = ChapterRepairSelection.fingerprint(titleId, owner, ids)
            + (choice.isEmpty() ? "" : ":" + choice);
        try {
            JsonNode rows = brokerClient.listDownloadTasks();
            if (rows == null || !rows.isArray()) throw new IllegalStateException("Durable repair history is unavailable.");
            for (JsonNode node : rows) if (taskId.equals(node.path("taskId").asText())) {
                Map<String, Object> existing = new ConcurrentHashMap<>();
                brokerClientPayloadToMap(node).forEach((key, value) -> { if (value != null) existing.put(key, value); });
                normalizeMap(existing.get("details")).forEach(existing::putIfAbsent);
                if (!fingerprint.equals(normalizeString(normalizeMap(existing.get("chapterRepair")).get("fingerprint")))) throw new IllegalStateException("Repair requestId conflicts with a different owner or selection.");
                Map<String, Object> local = tasks.get(taskId);
                if (local != null && (queuedTasks.containsKey(taskId) || runningTaskThreads.containsKey(taskId) || bulkTaskDispatches.containsKey(taskId))) {
                    Map<String, Object> replay = new LinkedHashMap<>(local); replay.put("replayed", true); return Map.copyOf(replay);
                }
                persistTaskSnapshot(taskId, existing);
                if ("queued".equals(normalizeString(existing.get("status"))) && !queuedTasks.containsKey(taskId) && !runningTaskThreads.containsKey(taskId)) {
                    tasks.put(taskId, existing); submitQueuedTask(taskId, requestFromTask(existing));
                }
                existing.put("replayed", true);
                return Map.copyOf(existing);
            }
        } catch (IllegalArgumentException | IllegalStateException failure) { throw failure; }
        catch (Exception unavailable) { throw new IllegalStateException("Durable repair intake is unavailable.", unavailable); }
        LibraryTitle title = libraryService.findTitle(titleId);
        if (title == null || normalizeString(title.sourceUrl()).isBlank()) throw new IllegalArgumentException("A source-bound library title is required.");
        var savedProvider = downloadProviderRegistry.resolve("", title.sourceUrl()).orElseThrow(() -> new IllegalArgumentException("Source disabled."));
        List<Map<String, Object>> frozen = ChapterRepairSelection.freeze(title, ids, savedProvider);
        Map<String, Object> selection = new LinkedHashMap<>(); selection.put("appendTitleId", title.id()); selection.put("coverUrl", normalizeString(title.coverUrl()));
        DownloadRequest request = new DownloadRequest(title.title(), title.sourceUrl(), title.libraryTypeLabel(), owner, "", "", Map.of(), selection, "", "normal");
        DownloadProvider provider = resolveProvider(request);
        request = new DownloadRequest(request.titleName(), request.titleUrl(), request.requestType(), owner, provider.id(), "", Map.of(), selection, "", "normal");
        if (!choice.isEmpty()) {
            var item = new LinkedHashMap<>(frozen.getFirst());
            item.put("candidateId",choice);
            frozen = List.of(item);
        }
        return queueDownload(request, taskId, Map.of("titleId", title.id(), "requestId", requestKey, "fingerprint", fingerprint, "chapters", frozen));
    }

    /**
     * Queue a new download job and return the initial task snapshot.
     *
     * @param request normalized download request payload
     * @return queued task snapshot
     */
    public synchronized Map<String, Object> queueDownload(DownloadRequest request) {
        return queueDownload(request, "task_" + UUID.randomUUID().toString().replace("-", ""), Map.of());
    }

    private Map<String, Object> queueDownload(DownloadRequest request, String taskId, Map<String, Object> repair) {
        ChapterSelection.numbers(request.selectedDownload());
        String activeKey = activeBulkTaskKey(Map.of(
            "providerId", request.providerId() == null ? "" : request.providerId(),
            "titleUrl", request.titleUrl()
        ));
        if (isTaskAlreadyActive(activeKey, request.titleName()) || isRequestAlreadyActive(request.requestId())) {
            throw new IllegalStateException("A Raven download for this title is already queued or running.");
        }

        Map<String, Object> selectedDownload = request.selectedDownload() == null ? Map.of() : request.selectedDownload();
        Map<String, Object> task = new ConcurrentHashMap<>();
        task.put("taskId", taskId);
        task.put("jobId", taskId);
        task.put("titleId", normalizeString(selectedDownload.get("appendTitleId")));
        task.put("titleName", request.titleName());
        task.put("titleUrl", request.titleUrl());
        task.put("requestType", request.requestType());
        task.put("requestedBy", request.requestedBy());
        task.put("providerId", request.providerId() == null ? "" : request.providerId());
        task.put("requestId", request.requestId() == null ? "" : request.requestId());
        task.put("replacementTitleId", request.replacementTitleId() == null ? "" : request.replacementTitleId());
        task.put("status", "queued");
        task.put("message", "Queued for Raven download.");
        task.put("percent", 0);
        task.put("queuedAt", Instant.now().toString());
        task.put("updatedAt", Instant.now().toString());
        task.put("libraryTypeLabel", LibraryNaming.normalizeTypeLabel(request.requestType()));
        task.put("libraryTypeSlug", LibraryNaming.normalizeTypeSlug(request.requestType()));
        task.put("selectedMetadata", request.selectedMetadata() == null ? Map.of() : request.selectedMetadata());
        task.put("selectedDownload", selectedDownload);
        task.put("coverUrl", resolveCoverUrl(request));
        task.put("priority", normalizePriorityLabel(request.priority()));
        task.put("sortOrder", nextQueuedSortOrder());
        task.put("startedAt", "");
        task.put("downloadSpeedBytesPerSecond", 0L);
        task.put("details", buildTaskDetails(task));
        if (!repair.isEmpty()) task.put("chapterRepair", repair);
        tasks.put(taskId, task);
        try { if (!acceptTaskForDispatch(taskId)) return Map.copyOf(task); }
        catch (RuntimeException failure) { tasks.remove(taskId, task); throw failure; }
        syncLinkedRequest(task, "", "queued", "Queued for Raven download.");

        submitQueuedTask(taskId, request);
        return Map.copyOf(task);
    }

    /**
     * Snapshot the current task history sorted by newest queue time first.
     *
     * @return task snapshots
     */
    public List<Map<String, Object>> snapshot() {
        pruneTerminalTaskHistory();
        return tasks.values().stream()
            .sorted(Comparator
                .comparing((Map<String, Object> entry) -> String.valueOf(entry.get("queuedAt")), Comparator.reverseOrder())
                .thenComparingLong(this::taskSortOrder))
            .map(Map::copyOf)
            .toList();
    }

    /** @param taskIds exact selected historical task identities @return actual executable work, never inferred from cancelled status labels */
    public Map<String, Object> scopedExecutionActivity(Set<String> taskIds) {
        long threads = runningTaskThreads.keySet().stream().filter(taskIds::contains).count();
        long queued = queuedTasks.keySet().stream().filter(taskIds::contains).count();
        long reserved = bulkTaskDispatches.keySet().stream().filter(taskIds::contains).count();
        long pages = pageDownloadWorker instanceof ThreadPoolExecutor pool ? pool.getActiveCount() + pool.getQueue().size() : 0;
        return Map.of("executionThreads", threads, "queuedExecutions", queued, "dispatchReservations", reserved, "pageDownloadWork", pages);
    }

    /**
     * Summarize current queue counters for the health endpoint.
     *
     * @return aggregate queue counts
     */
    public Map<String, Object> stats() {
        long queued = tasks.values().stream().filter(entry -> "queued".equals(entry.get("status"))).count();
        long running = tasks.values().stream().filter(entry -> "running".equals(entry.get("status"))).count();
        long failed = tasks.values().stream().filter(entry -> "failed".equals(entry.get("status"))).count();
        long complete = tasks.values().stream().filter(entry -> "completed".equals(entry.get("status"))).count();
        int titleSlots = configuredActiveTitleDownloads;
        Map<String, Object> summary = new LinkedHashMap<>(Map.of(
            "queued", queued,
            "running", running,
            "failed", failed,
            "completed", complete,
            "activeSlots", titleSlots,
            "totalSlots", titleSlots,
            "runningSlots", running,
            "pageSlots", PAGE_DOWNLOAD_WORKER_COUNT
        ));
        summary.put("pipeline", queueWorker.pipeline());
        return summary;
    }

    /**
     * Reload live title-download concurrency from brokered settings.
     *
     * @return refreshed runtime snapshot
     */
    public synchronized Map<String, Object> reloadDownloadRuntimeSettings() {
        RavenDownloadRuntimeSettings settings = settingsService == null
            ? RavenDownloadRuntimeSettings.defaults()
            : settingsService.getDownloadRuntimeSettings();
        configuredActiveTitleDownloadsPerType = settings.activeTitleDownloadsPerType();
        resizeQueueWorker(settings.activeTitleDownloads());
        queueWorker.resizePerType(configuredActiveTitleDownloadsPerType);
        try { pipeline.refresh(); } catch (Exception unavailable) { queueWorker.resizeConversions(0, Map.of(), 12); }
        Map<String, Object> runtime = new LinkedHashMap<>();
        runtime.put("activeTitleDownloads", configuredActiveTitleDownloads);
        runtime.put("activeTitleDownloadsPerType", settings.activeTitleDownloadsPerType());
        runtime.put("minActiveTitleDownloads", RavenDownloadRuntimeSettings.MIN_ACTIVE_TITLE_DOWNLOADS);
        runtime.put("maxActiveTitleDownloads", RavenDownloadRuntimeSettings.MAX_ACTIVE_TITLE_DOWNLOADS);
        runtime.put("pageDownloadsPerTitle", PAGE_DOWNLOAD_WORKER_COUNT);
        runtime.put("queue", stats());
        return runtime;
    }

    /**
     * Cancel a queued or running Raven task.
     *
     * @param taskId Raven task id
     * @return updated task snapshot
     */
    public synchronized Map<String, Object> cancelTask(String taskId) {
        Map<String, Object> task = requireTask(taskId);
        cancellationRequestedTaskIds.add(taskId);
        String status = normalizeString(task.get("status")).toLowerCase(Locale.ROOT);
        if ("queued".equals(status)) {
            removeQueuedTaskEntry(taskId);
            update(taskId, "failed", "Cancelled by admin.", Math.max(0, Math.min(99, toInt(task.get("percent")))));
            return Map.copyOf(task);
        }
        if ("running".equals(status)) {
            cancellationRequestedTaskIds.add(taskId);
            update(taskId, "failed", "Cancelled by admin.", Math.max(0, Math.min(99, toInt(task.get("percent")))));
            Thread runningThread = runningTaskThreads.get(taskId);
            if (runningThread != null) {
                runningThread.interrupt();
            }
            return Map.copyOf(task);
        }
        throw new IllegalStateException("Only queued or running Raven tasks can be cancelled.");
    }

    /**
     * Retry a previously failed Raven task.
     *
     * @param taskId Raven task id
     * @return updated task snapshot
     */
    public synchronized Map<String, Object> retryTask(String taskId) {
        Map<String, Object> task = requireBulkRetryTask(taskId);
        if (!normalizeString(task.get("bulkRunId")).isBlank() && bulkQueueCoordinator.isRunCancelled(normalizeString(task.get("bulkRunId")))) throw new CancellationException("The owning bulk run was cancelled.");
        String status = normalizeString(task.get("status")).toLowerCase(Locale.ROOT);
        if ("queued".equals(status) || "running".equals(status) || "completed".equals(status) || SUPERSEDED_STATUS.equals(status)) {
            throw new IllegalStateException("Only failed or stale Raven tasks can be retried.");
        }
        if (runningTaskThreads.containsKey(taskId)) {
            throw new IllegalStateException("This Raven task is still winding down. Try retrying it again in a moment.");
        }
        cancellationRequestedTaskIds.remove(taskId);
        if (normalizeString(task.get("bulkRunId")).isBlank() && !DownloadPipeline.state(task).isEmpty()) {
            Map<String, Object> previousAttempt = normalizeMap(task.get("bulkRetryAttempt"));
            task.put("bulkRetryAttempt", Map.of("attemptId", UUID.randomUUID().toString(),
                "cumulativeAttempt", toLong(previousAttempt.getOrDefault("cumulativeAttempt", 1L)) + 1L));
        }
        task.put("status", "queued");
        task.put("message", "Queued for Raven retry.");
        task.put("percent", 0);
        task.put("queuedAt", Instant.now().toString());
        task.put("updatedAt", Instant.now().toString());
        task.put("sortOrder", nextQueuedSortOrder());
        task.put("startedAt", "");
        task.put("downloadSpeedBytesPerSecond", 0L);
        task.put("details", buildTaskDetails(task));
        if (!acceptTaskForDispatch(taskId)) return Map.copyOf(task);
        syncLinkedRequest(task, status, "queued", "Queued for Raven retry.");
        submitQueuedTask(taskId, requestFromTask(task));
        return Map.copyOf(task);
    }

    /**
     * Accept one durable owned retry identity before dispatch, or replay its existing receipt.
     *
     * @param taskId stable owned download task id
     * @param runId owning bulk run id
     * @param batchId owning batch id
     * @param attemptId deterministic retry identity
     * @param cumulativeAttempt cumulative execution ordinal, including the initial download
     * @param approvalGeneration current explicit approval generation
     * @param approvalAttempt execution ordinal within that approval, at most three
     * @return authoritative accepted task snapshot
     */
    public synchronized Map<String, Object> retryBulkTask(String taskId, String runId, String batchId, String attemptId,
        int cumulativeAttempt, int approvalGeneration, int approvalAttempt) {
        BulkRetryAttemptReceipt requested = new BulkRetryAttemptReceipt(attemptId, cumulativeAttempt, approvalGeneration, approvalAttempt, Instant.now().toString());
        Map<String, Object> durable = loadDurableBulkRetryTask(taskId);
        if (!runId.equals(normalizeString(durable.get("bulkRunId"))) || !batchId.equals(normalizeString(durable.get("bulkBatchId")))) {
            throw new BulkRetryBlockedException("The retry task belongs to another bulk owner.");
        }
        BulkRetryAttemptReceipt previous = BulkRetryAttemptReceipt.from(durable);
        if (requested.same(previous)) {
            reattachAcceptedBulkRetry(taskId, runId, durable);
            return Map.copyOf(durable);
        }
        if (bulkQueueCoordinator.isRunCancelled(runId)) throw new BulkRetryBlockedException("The owning bulk run was cancelled.");
        requested.requireSuccessor(previous);
        if (runningTaskThreads.containsKey(taskId) || queuedTasks.containsKey(taskId) || bulkTaskDispatches.containsKey(taskId)) {
            throw new BulkRetryBlockedException("This Raven task is still winding down. Retry the same attempt shortly.");
        }
        String status = normalizeString(durable.get("status")).toLowerCase(Locale.ROOT);
        if (!"failed".equals(status)) throw new BulkRetryBlockedException("Only failed owned title tasks can accept a retry.");
        Map<String, Object> accepted = new ConcurrentHashMap<>(durable);
        accepted.put("bulkRetryAttempt", requested.payload());
        accepted.put("status", "queued"); accepted.put("message", "Queued for approved bulk retry."); accepted.put("percent", 0);
        accepted.put("queuedAt", Instant.now().toString()); accepted.put("updatedAt", Instant.now().toString());
        accepted.put("sortOrder", durable.getOrDefault("sortOrder", nextQueuedSortOrder())); accepted.put("startedAt", ""); accepted.put("downloadSpeedBytesPerSecond", 0L);
        accepted.put("stage", "queued");
        // Never publish an uncommitted receipt or let it make a later replay look accepted.
        persistTaskSnapshot(taskId, accepted);
        tasks.put(taskId, accepted);
        syncLinkedRequest(accepted, status, "queued", "Queued for approved bulk retry.");
        reattachAcceptedBulkRetry(taskId, runId, accepted);
        return Map.copyOf(accepted);
    }

    private Map<String, Object> loadDurableBulkRetryTask(String taskId) {
        try {
            var records = brokerClient.listDownloadTasks(taskId);
            if (records == null || !records.isArray()) throw new IllegalStateException("Invalid durable task snapshot.");
            for (var node : records) {
                if (!taskId.equals(node.path("taskId").asText())) continue;
                Map<String, Object> restored = brokerClientPayloadToMap(node);
                Map<String, Object> details = normalizeMap(restored.get("details"));
                for (String key : List.of("checkpointSequence", "bulkRunId", "bulkBatchId", "bulkPlanId", "bulkRetryAttempt", "networkWait", "networkInterruptions", "failureCode", "imageRepair", "verifiedDownloads", "chapterRepair", "completionProblems", "selectedMetadata", "selectedDownload", "priority", "sortOrder", "actualProgressAt", "stage", "pipeline", "completedAt")) {
                    if (!restored.containsKey(key) && details.containsKey(key)) restored.put(key, details.get(key));
                }
                Map<String, Object> stable = new ConcurrentHashMap<>();
                restored.forEach((key, value) -> { if (value != null) stable.put(key, value); });
                return stable;
            }
        } catch (Exception error) { throw new IllegalStateException("Could not verify the durable owned retry receipt.", error); }
        throw new BulkRetryBlockedException("The owned retry task is missing.");
    }

    private void reattachAcceptedBulkRetry(String taskId, String runId, Map<String, Object> accepted) {
        if (accepted.containsKey("networkWait")) return;
        if (!"queued".equals(normalizeString(accepted.get("status"))) || queuedTasks.containsKey(taskId) || runningTaskThreads.containsKey(taskId)) return;
        tasks.put(taskId, accepted);
        cancellationRequestedTaskIds.remove(taskId);
        if (bulkQueueCoordinator.isRunCancelled(runId)) {
            update(taskId, "failed", "Cancelled by owning bulk run.", 0);
            return;
        }
        submitQueuedTask(taskId, requestFromTask(accepted));
    }

    /**
     * Remove a failed or queued Raven title task and its incomplete managed working folder.
     *
     * @param taskId Raven task id
     * @return removal result payload
     */
    public synchronized Map<String, Object> removeTask(String taskId) {
        String normalizedTaskId = normalizeString(taskId);
        Map<String, Object> task = requireTask(normalizedTaskId);
        String status = normalizeString(task.get("status")).toLowerCase(Locale.ROOT);
        if ("running".equals(status) || "completed".equals(status) || SUPERSEDED_STATUS.equals(status)) {
            throw new IllegalStateException("Only failed or stale queued Raven tasks can be removed.");
        }
        if (!"failed".equals(status) && !"queued".equals(status)) {
            throw new IllegalStateException("Only failed or stale queued Raven tasks can be removed.");
        }

        removeQueuedTaskEntry(normalizedTaskId);
        cancellationRequestedTaskIds.remove(normalizedTaskId);
        try {
            deletePersistedTask(normalizedTaskId);
        } catch (IllegalStateException error) {
            if ("queued".equals(status)) {
                submitQueuedTask(normalizedTaskId, requestFromTask(task));
            }
            throw error;
        }
        tasks.remove(normalizedTaskId);
        boolean deletedWorkingRoot = deleteManagedWorkingRoot(task);

        return Map.of(
            "ok", true,
            "removed", true,
            "taskId", normalizedTaskId,
            "titleName", normalizeString(task.get("titleName"), "Untitled"),
            "deletedWorkingRoot", deletedWorkingRoot
        );
    }

    /**
     * Change the priority band for a queued Raven task.
     *
     * @param taskId Raven task id
     * @param priority target priority band
     * @return updated task snapshot
     */
    public synchronized Map<String, Object> updateTaskPriority(String taskId, String priority) {
        Map<String, Object> task = requireTask(taskId);
        ensureQueuedTaskMutable(taskId, task);
        String normalizedPriority = normalizePriorityLabel(priority);
        String currentPriority = normalizePriorityLabel(String.valueOf(task.getOrDefault("priority", PRIORITY_NORMAL)));
        if (normalizedPriority.equals(currentPriority)) {
            return Map.copyOf(task);
        }
        task.put("priority", normalizedPriority);
        task.put("sortOrder", nextQueuedSortOrder());
        task.put("message", "Priority changed to " + normalizedPriority + ".");
        task.put("updatedAt", Instant.now().toString());
        task.put("details", buildTaskDetails(task));
        persistTask(taskId);
        requeuePendingTask(taskId, requestFromTask(task));
        return Map.copyOf(task);
    }

    /**
     * Move a queued Raven task up or down inside its priority band.
     *
     * @param taskId Raven task id
     * @param direction up or down
     * @return updated task snapshot
     */
    public synchronized Map<String, Object> moveQueuedTask(String taskId, String direction) {
        Map<String, Object> task = requireTask(taskId);
        ensureQueuedTaskMutable(taskId, task);
        String normalizedDirection = normalizeString(direction).toLowerCase(Locale.ROOT);
        if (!"up".equals(normalizedDirection) && !"down".equals(normalizedDirection)) {
            throw new IllegalStateException("Move direction must be up or down.");
        }
        String priority = normalizePriorityLabel(String.valueOf(task.getOrDefault("priority", PRIORITY_NORMAL)));
        List<Map<String, Object>> queuedInBand = tasks.values().stream()
            .filter((entry) -> "queued".equals(normalizeString(entry.get("status")).toLowerCase(Locale.ROOT)))
            .filter((entry) -> priority.equals(normalizePriorityLabel(String.valueOf(entry.getOrDefault("priority", PRIORITY_NORMAL)))))
            .filter((entry) -> queuedTasks.containsKey(String.valueOf(entry.getOrDefault("taskId", ""))))
            .sorted(Comparator.comparingLong(this::taskSortOrder))
            .toList();
        int currentIndex = -1;
        for (int index = 0; index < queuedInBand.size(); index++) {
            if (taskId.equals(String.valueOf(queuedInBand.get(index).getOrDefault("taskId", "")))) {
                currentIndex = index;
                break;
            }
        }
        if (currentIndex < 0) {
            throw new IllegalStateException("This Raven task is no longer in the queued band.");
        }
        int targetIndex = "up".equals(normalizedDirection) ? currentIndex - 1 : currentIndex + 1;
        if (targetIndex < 0 || targetIndex >= queuedInBand.size()) {
            throw new IllegalStateException("This Raven task cannot move " + normalizedDirection + " any further.");
        }

        Map<String, Object> swapTask = queuedInBand.get(targetIndex);
        long currentSort = taskSortOrder(task);
        long swapSort = taskSortOrder(swapTask);
        task.put("sortOrder", swapSort);
        task.put("updatedAt", Instant.now().toString());
        task.put("message", "Moved " + normalizedDirection + " in the " + priority + " priority band.");
        task.put("details", buildTaskDetails(task));
        swapTask.put("sortOrder", currentSort);
        swapTask.put("updatedAt", Instant.now().toString());
        swapTask.put("message", "Queue order adjusted.");
        swapTask.put("details", buildTaskDetails(swapTask));
        persistTask(String.valueOf(task.get("taskId")));
        persistTask(String.valueOf(swapTask.get("taskId")));
        requeuePendingTask(String.valueOf(swapTask.get("taskId")), requestFromTask(swapTask));
        requeuePendingTask(taskId, requestFromTask(task));
        return Map.copyOf(task);
    }

    /**
     * Preview the managed Raven content reset scope.
     *
     * @return preview payload for managed tasks and folders
     */
    public synchronized Map<String, Object> previewManagedContentReset() {
        Path downloadsRoot = logger.getDownloadsRoot();
        return Map.of(
            "downloadsRoot", downloadsRoot == null ? "" : downloadsRoot.toString(),
            "counts", Map.of(
                "activeTasks", tasks.size(),
                "downloadingTitleFolders", countManagedTitleFolders(DOWNLOADING_FOLDER_NAME),
                "downloadedTitleFolders", countManagedTitleFolders(DOWNLOADED_FOLDER_NAME)
            )
        );
    }

    /**
     * Clear managed Raven workers, in-memory tasks, and managed title folders.
     *
     * @return reset result payload
     */
    public synchronized Map<String, Object> executeManagedContentReset() {
        Map<String, Object> preview = previewManagedContentReset();
        TitleTaskScheduler previousQueueWorker = queueWorker;
        java.util.concurrent.ExecutorService previousPageWorker = pageDownloadWorker;
        queueWorker = createQueueWorker(configuredActiveTitleDownloads);
        pageDownloadWorker = createPageDownloadWorker();
        previousQueueWorker.shutdownNow();
        previousPageWorker.shutdownNow();
        tasks.clear();
        bulkTaskDispatches.clear();
        queuedTasks.clear();
        runningTaskThreads.clear();
        cancellationRequestedTaskIds.clear();
        queueSortSequence.set(0);
        queueSequence.set(0);
        deleteDirectoryQuietly(logger.getDownloadsRoot().resolve(DOWNLOADING_FOLDER_NAME));
        deleteDirectoryQuietly(logger.getDownloadsRoot().resolve(DOWNLOADED_FOLDER_NAME));
        return preview;
    }

    /**
     * Stop the queue worker when the Spring context shuts down.
     */
    @PreDestroy
    public void shutdown() {
        persistedTaskRestoreWorker.shutdownNow();
        if (!persistedTaskRestoreCompletion.isDone()) persistedTaskRestoreCompletion.completeExceptionally(new IllegalStateException("Raven stopped before task restoration completed."));
        queueWorker.shutdownNow();
        pageDownloadWorker.shutdownNow();
    }

    /** @param group current A-Z letter @throws Exception when the next automatic window cannot safely start */
    public void requireMassDownloadReady(String group) throws Exception { MassDownloadReadiness.require(logger.getDownloadsRoot(), vpnService, group); }

    /** @return observational capacity and owner-pause state */
    public Map<String, Object> storageStatus() { return com.scriptarr.raven.support.StorageBudget.status(logger.getDownloadsRoot()); }

    /** @param runId parent @param onePerType enforce one title per type @param batches approved window */
    void admitBulkWindow(String runId, boolean onePerType, Set<String> batches) {
        queueWorker.admit(runId, onePerType, batches);
    }

    /** @param runId parent whose queued work must stop dispatching */
    void closeBulkWindow(String runId) { queueWorker.close(runId); }

    private void process(String taskId, DownloadRequest request) {
        queuedTasks.remove(taskId);
        runningTaskThreads.put(taskId, Thread.currentThread());
        try (var maintenance = com.scriptarr.raven.library.ContentMaintenance.enter("task:" + taskId,
            "logical:" + LibraryNaming.normalizeTypeSlug(request.requestType()) + ":" + LibraryNaming.sanitizeTitleFolder(request.titleName()));
             var attribution = conversionContext(taskId, request); var sourceClaim = claimCanonicalSource(request)) {
            throwIfCancelled(taskId);
            ChapterSelection.numbers(request.selectedDownload());
            com.scriptarr.raven.support.StorageBudget.require(logger.getDownloadsRoot());
            tasks.get(taskId).remove("failureCode");
            tasks.get(taskId).remove("imageRepair");
            tasks.get(taskId).remove("verifiedDownloads");
            pipeline.begin(taskId);
            update(taskId, "running", "Preparing Raven download.", 5);
            verifyCanonicalSourceOwner(taskId, request);
            if (tasks.get(taskId).containsKey("chapterRepair")) {
                ensureVpnProtectedIfEnabled();
                DownloadProvider repairProvider = resolveProvider(request);
                ChapterRepairRunner.run(taskId, request, normalizeMap(tasks.get(taskId).get("chapterRepair")), libraryService,
                    repairProvider, logger.getDownloadsRoot(), (scope, root) -> downloadRepairCandidate(repairProvider, request, scope, root),
                    () -> isCancellationRequested(taskId), problems -> { tasks.get(taskId).put("completionProblems", problems); persistTask(taskId); },
                    progress -> rememberIngestProgress(taskId, progress));
                update(taskId, "completed", "Selected chapter repairs are verified and reader-ready.", 100);
                return;
            }
            if (recoverCompletedTask(taskId)) return;
            LibraryTitle canonicalTitle = canonicalArchiveRecovery.inspect(tasks.get(taskId), request, expectedChapters(tasks.get(taskId)),
                logger.getDownloadsRoot(), settingsService.getNamingSettings(), () -> isCancellationRequested(taskId));
            if (completionVerifier.archivesComplete(canonicalTitle, expectedChapters(tasks.get(taskId)))) {
                finishCanonicalIngest(taskId, request, canonicalTitle);
                return;
            }
            if (DownloadPipeline.conversionReady(tasks.get(taskId))) {
                throw new IllegalStateException("pipeline_archives_missing: Verified handoff archives require recovery before downloading can resume.");
            }
            if (connectivity != null && !connectivity.check() && (vpnService == null || vpnService.networkRecoveryAllowed()))
                throw new SourceFailure("network_connection", "Protected source connectivity is unavailable.", null);
            ensureVpnProtectedIfEnabled();

            DownloadProvider provider = resolveProvider(request);
            throwIfCancelled(taskId);
            if (connectivity != null && !connectivity.check()) throw new SourceFailure("network_connection", "Protected source connectivity is unavailable.", null);
            ChapterDiscoveryResult discovery = provider.discoverChapters(request.titleUrl(), () -> isCancellationRequested(taskId));
            throwIfCancelled(taskId);
            if (!discovery.error().isBlank()) throw new SourceFailure(discovery.failureCode(), discovery.error(), null);
            if (discovery.unavailable()) throw new SourceFailure("source_unavailable", "The planned source title is no longer available.", null);
            List<Map<String, String>> chapters = discovery.chapters();
            if (chapters.isEmpty()) throw new SourceFailure("source_empty", "The source did not return a verifiable chapter list.", null);
            TitleDetails details = provider.getTitleDetails(request.titleUrl());
            details = mergeRequestTagsIntoDetails(details, request);
            String typeLabel = resolveLibraryTypeLabel(request, details);
            String typeSlug = LibraryNaming.normalizeTypeSlug(typeLabel);
            RavenNamingSettings namingSettings = settingsService.getNamingSettings();
            boolean appendDownload = isAppendDownload(request);
            Path canonicalFinalRoot = resolveDownloadTargetRoot(request, typeSlug);
            boolean replacementDownload = isReplacementDownload(request);
            if (canonicalTitle != null && !normalizeString(canonicalTitle.id()).isBlank()) tasks.get(taskId).put("titleId", canonicalTitle.id());
            verifyExpectedSourceChapters(taskId, chapters);
            List<Map<String, String>> chaptersToDownload = ChapterSelection.select(chapters, request.selectedDownload(), appendDownload);
            rememberExpectedChapters(taskId, chaptersToDownload);
            if (chaptersToDownload.isEmpty()) {
                if (recoverCompletedTask(taskId)) return;
                throw new IllegalStateException("Requested append chapters are missing from the source and are not verified reader-ready.");
            }
            Path workingRoot = replacementDownload || appendDownload
                ? resolveStagedTitleRoot(DOWNLOADING_FOLDER_NAME, request.titleName(), typeSlug, taskId)
                : resolveTitleRoot(DOWNLOADING_FOLDER_NAME, request.titleName(), typeSlug);
            Path finalRoot = replacementDownload
                ? resolveStagedTitleRoot(DOWNLOADED_FOLDER_NAME, request.titleName(), typeSlug, taskId)
                : canonicalFinalRoot;

            rememberRoots(taskId, typeLabel, typeSlug, workingRoot, canonicalFinalRoot);
            Files.createDirectories(workingRoot);

            int total = chaptersToDownload.size();
            Map<String, ChapterDownloadResult> chapterDetailsByNumber = new LinkedHashMap<>();
            Map<String, LibraryChapter> reusedChapters = new LinkedHashMap<>();
            int verifiedDownloads = 0;
            for (int index = 0; index < chaptersToDownload.size(); index++) {
                throwIfCancelled(taskId);
                com.scriptarr.raven.support.StorageBudget.require(logger.getDownloadsRoot());
                Map<String, String> chapter = chaptersToDownload.get(index);
                Instant chapterStartedAt = Instant.now();
                LibraryChapter reusable = replacementDownload ? null : canonicalArchiveRecovery.reusable(canonicalTitle, chapter);
                ChapterDownloadResult chapterResult;
                if (reusable != null) {
                    String number = normalizeStoredChapterNumber(chapter.getOrDefault("chapter_number", reusable.chapterNumber()));
                    reusedChapters.put(number, reusable);
                    chapterResult = new ChapterDownloadResult(number, new LinkedHashMap<>(chapter), Path.of(reusable.archivePath()),
                        reusable.expectedPageCount(), reusable.missingPageCount(), reusable.missingPages(), reusable.qualityNotes(), reusable.qualityStatus(), "Reused canonical chapter " + number + ".");
                } else chapterResult = downloadChapterWithRetries(provider, workingRoot, request, typeLabel, chapter, namingSettings);
                if (reusable == null && chapterResult.archivePath() != null) {
                    rememberDownloadSpeed(taskId, chapterResult.archivePath(), chapterStartedAt, Instant.now());
                }
                if (chapterResult.archivePath() != null && chapterResult.missingPageCount() == 0) verifiedDownloads++;
                tasks.get(taskId).put("verifiedDownloads", verifiedDownloads);
                chapterDetailsByNumber.put(chapterResult.chapterNumber(), chapterResult);
                int percent = Math.max(10, (int) (((index + 1) / (double) total) * CHAPTER_DOWNLOAD_PROGRESS_CAP));
                update(taskId, "running", chapterResult.message(), percent);
            }

            throwIfCancelled(taskId);
            update(taskId, "running", "Promoting completed files into the Raven library.", 95);
            promoteTitleFolder(workingRoot, finalRoot);
            if (replacementDownload) {
                throwIfCancelled(taskId);
                update(taskId, "running", "Swapping the staged replacement into the live Raven library.", 97);
                swapReplacementFolder(finalRoot, canonicalFinalRoot);
                finalRoot = canonicalFinalRoot;
            }
            throwIfCancelled(taskId);
            List<LibraryChapter> incomingChapters = buildLibraryChapters(finalRoot, chapterDetailsByNumber, typeLabel, namingSettings, reusedChapters);
            List<LibraryChapter> finalChapters = replacementDownload || canonicalTitle == null ? incomingChapters
                : AppendChapterMerger.merge(canonicalTitle.chapters(), incomingChapters);
            LibraryTitle title = libraryService.recordDownloadedTitle(
                request.titleName(),
                typeLabel,
                request.titleUrl(),
                resolveCoverUrl(request),
                details,
                finalChapters,
                workingRoot,
                finalRoot
            );
            if (title == null || title.id() == null || title.id().isBlank()) {
                throw new IllegalStateException("Raven could not persist the downloaded title into the library catalog.");
            }
            title = persistSelectedMetadata(title, request);
            throwIfCancelled(taskId);
            update(taskId, "running", "Converting downloaded CBZ files into reader-ready pages.", 98);
            tasks.get(taskId).put("titleId", title.id());
            pipeline.handoff(taskId, title.id(), title.downloadRoot());
            title = libraryService.ingestTitle(title.id(), request.requestedBy(), () -> isCancellationRequested(taskId), progress -> rememberIngestProgress(taskId, progress));
            if (title == null || isAppendDownload(request) || ChapterSelection.explicit(request.selectedDownload())
                || !normalizeString(tasks.get(taskId).get("bulkRunId")).isBlank()) requireComplete(taskId, title);
            if (title != null) {
                Map<String, Object> task = tasks.get(taskId);
                if (task != null) {
                    task.put("titleId", title.id());
                    task.put("libraryTypeLabel", title.libraryTypeLabel());
                    task.put("libraryTypeSlug", title.libraryTypeSlug());
                    task.put("workingRoot", title.workingRoot());
                    task.put("downloadRoot", title.downloadRoot());
                    task.put("coverUrl", title.coverUrl());
                }
            }

            throwIfCancelled(taskId);
            pipeline.verifying(taskId);
            update(taskId, "completed", "Raven download completed.", 100);
        } catch (CancellationException error) {
            markTaskCancelled(taskId);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            if (isCancellationRequested(taskId)) {
                markTaskCancelled(taskId);
            } else {
                update(taskId, "failed", normalizeString(error.getMessage(), "Raven download failed."), 90);
                logger.error("DOWNLOAD", "Raven download failed.", error);
            }
        } catch (Exception error) {
            if (isCancellationRequested(taskId)) {
                markTaskCancelled(taskId);
            } else if (!waitForNetwork(taskId, error)) {
                tasks.get(taskId).put("failureCode", SourceFailure.classify(error));
                for (Throwable cause = error; cause != null; cause = cause.getCause()) {
                    if (cause instanceof SourceImageDataException invalid) {
                        tasks.get(taskId).put("imageRepair", invalid.diagnostic());
                        break;
                    }
                }
                update(taskId, "failed", normalizeString(error.getMessage(), "Raven download failed."), 90);
                logger.error("DOWNLOAD", "Raven download failed.", error);
            }
        } finally {
            pipeline.finished(taskId);
            ingestProgressPersistedAt.remove(taskId);
            queuedTasks.remove(taskId);
            cancellationRequestedTaskIds.remove(taskId);
            bulkTaskDispatches.remove(taskId);
            // Keep winding-down visible until all per-execution cleanup has finished.
            runningTaskThreads.remove(taskId);
        }
    }

    /**
     * Retain saved request artwork and apply selected metadata when its provider identity is available.
     *
     * @param title current catalog title
     * @param request frozen intake request used for the download or archive recovery
     * @return title with retained artwork and any applicable selected metadata
     */
    private LibraryTitle persistSelectedMetadata(LibraryTitle title, DownloadRequest request) {
        if (title != null && !normalizeString(title.id()).isBlank() && normalizeString(title.coverUrl()).isBlank() && !resolveCoverUrl(request).isBlank()) {
            LibraryTitle retained = libraryService.retainCoverUrl(title.id(), resolveCoverUrl(request));
            if (retained != null) title = retained;
        }
        Map<String, Object> selectedMetadata = normalizeMap(request.selectedMetadata());
        String provider = stringValue(selectedMetadata.get("provider"));
        String providerSeriesId = stringValue(selectedMetadata.get("providerSeriesId"));
        if (title == null || title.id() == null || title.id().isBlank() || provider.isBlank() || providerSeriesId.isBlank()) {
            return title;
        }

        Map<String, Object> result = metadataService.persistResolvedMatch(title.id(), selectedMetadata);
        if (!Boolean.TRUE.equals(result.get("ok"))) {
            throw new IllegalStateException(normalizeString(result.get("error"), "Raven could not persist metadata for the downloaded title."));
        }
        LibraryTitle refreshed = libraryService.findTitle(title.id());
        return refreshed == null ? title : refreshed;
    }

    private synchronized boolean waitForNetwork(String taskId, Exception error) {
        Map<String, Object> task = tasks.get(taskId);
        String runId = normalizeString(task.get("bulkRunId"));
        if (runId.isBlank() || connectivity == null || (vpnService != null && !vpnService.networkRecoveryAllowed()) || !SourceFailure.network(error) || !connectivity.confirmOutage()) return false;
        closeBulkWindow(runId);
        if (isCancellationRequested(taskId) || bulkQueueCoordinator.isRunCancelled(runId)) return false;
        Map<String, Object> waiting = new ConcurrentHashMap<>(task);
        waiting.put("networkWait", Map.of("id", UUID.randomUUID().toString(), "since", Instant.now().toString(), "code", SourceFailure.classify(error)));
        waiting.put("networkInterruptions", toInt(task.get("networkInterruptions")) + 1);
        waiting.put("status", "queued"); waiting.put("stage", "network_wait");
        waiting.put("message", "Waiting for protected network recovery; the current execution will resume automatically.");
        waiting.put("updatedAt", Instant.now().toString());
        try { persistTaskSnapshot(taskId, waiting); }
        catch (RuntimeException unavailable) {
            try {
                Map<String, Object> accepted = loadDurableBulkRetryTask(taskId);
                if (runId.equals(accepted.get("bulkRunId")) && "queued".equals(accepted.get("status"))
                    && normalizeMap(waiting.get("networkWait")).equals(normalizeMap(accepted.get("networkWait")))) waiting = accepted;
            } catch (RuntimeException unreadable) { /* Retain dirty wait evidence for an explicit recovery pause. */ }
        }
        tasks.put(taskId, waiting);
        connectivity.requestRecovery();
        return true;
    }

    /** Reattach only nonterminal network waiters without allocating another attempt.
     * @param runId durable parent @return false while any execution is still winding down */
    synchronized boolean resumeNetworkTasks(String runId) {
        if (bulkQueueCoordinator.isRunCancelled(runId)) return false;
        List<Map<String, Object>> waiting = tasks.values().stream()
            .filter(t -> runId.equals(t.get("bulkRunId")) && t.containsKey("networkWait")).toList();
        if (waiting.stream().anyMatch(t -> runningTaskThreads.containsKey(normalizeString(t.get("taskId"))))) return false;
        for (Map<String, Object> local : waiting) {
            String taskId = normalizeString(local.get("taskId"));
            Map<String, Object> durable = loadDurableBulkRetryTask(taskId);
            if (!"queued".equals(durable.get("status")) || !runId.equals(durable.get("bulkRunId"))
                || !normalizeMap(local.get("networkWait")).equals(normalizeMap(durable.get("networkWait")))) {
                throw new IllegalStateException("Network recovery identity changed for " + taskId);
            }
            Map<String, Object> resumed = new ConcurrentHashMap<>(durable);
            resumed.remove("networkWait"); resumed.put("stage", "queued");
            resumed.put("message", "Protected network recovered. Resuming the existing execution.");
            persistTaskSnapshot(taskId, resumed); tasks.put(taskId, resumed);
        }
        // Also repair a crash after clearing a marker but before executor attachment.
        for (Map<String, Object> task : tasks.values()) {
            if (runId.equals(task.get("bulkRunId")) && "queued".equals(task.get("status")))
                reattachAcceptedBulkRetry(normalizeString(task.get("taskId")), runId, task);
        }
        return true;
    }

    private void ensureVpnProtectedIfEnabled() {
        if (vpnService != null) {
            vpnService.ensureConnectedIfEnabled();
        }
    }

    private final Map<String,Map<String,Object>> sourceChecks = new ConcurrentHashMap<>();

    /** Last explicit diagnostics, without issuing network requests. */
    public Map<String,Map<String,Object>> sourceChecks() { return Map.copyOf(sourceChecks); }

    /** Test a registered provider without enabling it or queueing work. */
    public Map<String,Object> probeSource(String id) {
        var provider = downloadProviderRegistry.getById(id).orElseThrow(() -> new IllegalArgumentException("Unknown source"));
        var previous = sourceChecks.getOrDefault(id,Map.of());
        long start = System.nanoTime();
        boolean healthy = false;
        try {
            ensureVpnProtectedIfEnabled();
            String query = switch (id) {
                case "webtoons" -> "Tower of God";
                case "manhuaplus", "mangaread" -> "Martial Peak";
                default -> "One Piece";
            };
            var result = provider.searchTitles(query);
            healthy = result.stream().anyMatch(row -> provider.supportsUrl(row.get("href")));
        } catch (RuntimeException unavailable) { healthy = false; }
        var check = new LinkedHashMap<String,Object>();
        check.put("ok",healthy);
        check.put("latencyMs",(System.nanoTime()-start)/1_000_000);
        check.put("lastSuccess",healthy ? java.time.Instant.now().toString() : previous.getOrDefault("lastSuccess",""));
        check.put("consecutiveFailures",healthy ? 0 : toInt(previous.get("consecutiveFailures")) + 1);
        check.put("cooldownSeconds",provider instanceof com.scriptarr.raven.downloader.providers.HtmlSource h ? h.cooldownSeconds() : 0);
        check.put("checkedAt",java.time.Instant.now().toString());
        sourceChecks.put(id,Map.copyOf(check));
        return check;
    }

    /** Compare replacement chapters without publishing or accepting client URLs. */
    public List<Map<String,Object>> compareRepair(String titleId, String chapterId) {
        var title = libraryService.findTitle(titleId);
        if (title == null) throw new IllegalArgumentException("Unknown title.");
        var chapter = title.chapters().stream().filter(c -> c.id().equals(chapterId)).findFirst().orElseThrow();
        var provider = downloadProviderRegistry.resolve("", title.sourceUrl()).orElseThrow();
        ensureVpnProtectedIfEnabled();
        var request = new DownloadRequest(title.title(),title.sourceUrl(),title.libraryTypeLabel(),"",provider.id(),"",Map.of(),Map.of(),"","normal");
        return AlternatePages.candidates(downloadProviderRegistry, request, chapter.chapterNumber()).stream()
            .map(m -> Map.<String,Object>of("candidateId", m.id(), "providerId",m.provider(),"chapterNumber",chapter.chapterNumber(),
                "pages",m.images().size(),"language","English","edition",title.title())).toList();
    }

    private ChapterDownloadResult downloadRepairCandidate(DownloadProvider provider, DownloadRequest request, Map<String, Object> scope, Path root) throws Exception {
        ChapterDownloadResult result = null;
        for (int attempt = 1; attempt <= CHAPTER_DOWNLOAD_RETRY_ATTEMPTS; attempt++) {
            try {
                result = downloadRepairCandidateOnce(provider, request, scope, root, attempt == CHAPTER_DOWNLOAD_RETRY_ATTEMPTS);
            } catch (SourceImageDataException invalid) {
                if (attempt == CHAPTER_DOWNLOAD_RETRY_ATTEMPTS || !sleepBeforeRetry("repair image refresh",
                    request.titleName(), normalizeString(scope.get("chapter_number")), attempt, invalid)) throw invalid;
                continue;
            }
            if (!hasSourceImageNotFoundNote(result.qualityNotes()) || attempt == CHAPTER_DOWNLOAD_RETRY_ATTEMPTS) return result;
            if (!sleepBeforeRetry("repair chapter page refresh", request.titleName(), result.chapterNumber(), attempt, null)) return result;
        }
        return result;
    }

    private ChapterDownloadResult downloadRepairCandidateOnce(DownloadProvider provider, DownloadRequest request, Map<String, Object> scope, Path root, boolean last) throws Exception {
        ensureVpnProtectedIfEnabled();
        Map<String, String> chapter = new LinkedHashMap<>();
        for (String field : List.of("chapter_number", "chapter_title", "href")) chapter.put(field, normalizeString(scope.get(field)));
        String choice = normalizeString(scope.get("candidateId"));
        AlternatePages.Match selected = choice.isEmpty() ? null : AlternatePages.candidates(downloadProviderRegistry,request,chapter.get("chapter_number"))
            .stream().filter(m -> m.id().equals(choice)).findFirst().orElseThrow(() -> new IllegalStateException("Source comparison changed. Review again."));
        if (selected != null) {
            chapter.put("alternateProvider",selected.provider());
            chapter.put("alternateRef",selected.chapter());
            chapter.put("candidateId",selected.id());
        }
        List<String> images = selected != null ? selected.images() : findChapterPagesWithRetries(provider, request.titleName(), chapter.get("chapter_number"), chapter.get("chapter_title"), chapter.get("href"));
        if (images.isEmpty()) throw new IllegalStateException("Repair page discovery did not finish.");
        int expected = toInt(scope.get("expectedPageCount"));
        if (expected > 0 && expected != images.size()) throw new IllegalStateException("The selected source page count changed; review is required.");
        Path isolated = root.resolve(ArchiveDownloadEvidence.pageListId(images));
        Files.createDirectories(isolated);
        String archiveName = LibraryNaming.buildChapterArchiveName(settingsService.getNamingSettings(), request.titleName(), request.requestType(),
            chapter.get("chapter_number"), "", images.size(), resolveDomain(chapter.get("href")));
        Path previous = isolated.resolve(archiveName);
        if (Files.isRegularFile(previous)) {
            ArchiveDownloadEvidence.Quality quality = ArchiveDownloadEvidence.read(previous, chapter.get("href"), images.size());
            if (quality != null) {
                String digest = com.scriptarr.raven.library.WebpChapterEncoder.sha256(previous);
                Path evidence = isolated.resolve("failed-candidate-" + digest + ".cbz");
                if (!Files.exists(evidence)) Files.copy(previous, evidence);
                Files.delete(previous);
            }
        }
        // A crash may leave generated placeholder bytes before archive evidence is closed.
        // Retain that private staging rather than treating those bytes as successful source downloads.
        Path staged = resolveChapterStageRoot(isolated, archiveName).resolve(ArchiveDownloadEvidence.pageListId(images));
        if (Files.exists(staged)) Files.move(staged, isolated.resolve("retained-stage-" + UUID.randomUUID()));
        if (selected == null && scope.get("reuseArchive") instanceof Path original) {
            Files.createDirectories(staged);
            var naming = settingsService.getNamingSettings();
            ArchivePageRepair.inspect(original, images.size(), naming, request.requestType(), staged,
                n -> LibraryNaming.buildPageFileName(naming, request.titleName(), request.requestType(),
                    chapter.get("chapter_number"), "", n, resolveExtension(images.get(n - 1), ".jpg")));
        }
        return writeChapterArchive(isolated, request, request.requestType(), chapter, settingsService.getNamingSettings(), chapter.get("chapter_number"), images, false, last && selected == null);
    }

    private ChapterDownloadResult downloadChapterWithRetries(
        DownloadProvider provider,
        Path titleRoot,
        DownloadRequest request,
        String typeLabel,
        Map<String, String> chapter,
        RavenNamingSettings namingSettings
    ) throws IOException, InterruptedException {
        String chapterNumber = normalizeStoredChapterNumber(chapter.getOrDefault("chapter_number", "0"));
        String lastFailureMessage = "No chapter pages were found for " + chapter.get("href");
        IOException lastIoFailure = null;

        for (int attempt = 1; attempt <= CHAPTER_DOWNLOAD_RETRY_ATTEMPTS; attempt++) {
            com.scriptarr.raven.support.StorageBudget.require(logger.getDownloadsRoot());
            ensureVpnProtectedIfEnabled();
            List<String> images = findChapterPagesWithRetries(
                provider,
                request.titleName(),
                chapterNumber,
                chapter.get("chapter_title"),
                chapter.get("href")
            );
            if (images.isEmpty()) {
                lastFailureMessage = "No chapter pages were found for " + chapter.get("href");
                if (attempt < CHAPTER_DOWNLOAD_RETRY_ATTEMPTS && !sleepBeforeRetry("chapter page resolution", request.titleName(), chapterNumber, attempt, null)) {
                    break;
                }
                continue;
            }

            try {
                ChapterDownloadResult result = writeChapterArchive(titleRoot, request, typeLabel, chapter, namingSettings, chapterNumber, images, attempt > 1, attempt == CHAPTER_DOWNLOAD_RETRY_ATTEMPTS);
                if (hasSourceImageNotFoundNote(result.qualityNotes()) && attempt < CHAPTER_DOWNLOAD_RETRY_ATTEMPTS
                    && !result.retained()) {
                    lastFailureMessage = "Source image returned 404; refreshing chapter pages.";
                    if (!sleepBeforeRetry("chapter page refresh", request.titleName(), chapterNumber, attempt, null)) {
                        return result;
                    }
                    continue;
                }
                return result;
            } catch (IOException error) {
                lastIoFailure = error;
                lastFailureMessage = normalizeString(error.getMessage(), "Raven could not save chapter " + chapterNumber + ".");
                logger.warn(
                    "DOWNLOAD",
                    "Chapter archive attempt failed.",
                    "title=" + request.titleName() + " chapter=" + chapterNumber + " attempt="
                        + attempt + "/" + CHAPTER_DOWNLOAD_RETRY_ATTEMPTS + " reason=" + lastFailureMessage
                );
                if (attempt < CHAPTER_DOWNLOAD_RETRY_ATTEMPTS && !sleepBeforeRetry("chapter archive", request.titleName(), chapterNumber, attempt, error)) {
                    break;
                }
            }
        }

        if (lastIoFailure != null) {
            throw lastIoFailure;
        }
        throw new SourcePageLookupException(lastFailureMessage, null);
    }

    private List<LibraryChapter> buildLibraryChapters(
        Path finalRoot,
        Map<String, ChapterDownloadResult> chapterDetailsByNumber,
        String typeLabel,
        RavenNamingSettings namingSettings,
        Map<String, LibraryChapter> reusedChapters
    ) throws IOException {
        List<LibraryChapter> chapters = new ArrayList<>();
        for (ChapterDownloadResult result : chapterDetailsByNumber.values()) {
            LibraryChapter reused = reusedChapters.get(result.chapterNumber());
            if (reused != null) { chapters.add(reused); continue; }
            Path finalArchive = result.archivePath() == null ? null : finalRoot.resolve(result.archivePath().getFileName());
            String releaseDate = firstNonBlank(
                normalizeString(result.chapter().get("release_date")),
                finalArchive == null ? "" : resolveArchiveTimestamp(finalArchive)
            );
            int pageCount = finalArchive == null ? 0 : countArchiveEntries(finalArchive);
            chapters.add(new LibraryChapter(
                "",
                normalizeString(result.chapter().get("chapter_title"), "Chapter " + result.chapterNumber()),
                result.chapterNumber(),
                pageCount,
                releaseDate,
                finalArchive != null && Files.exists(finalArchive),
                finalArchive == null ? "" : finalArchive.toString(),
                normalizeString(result.chapter().get("href"), null),
                result.qualityStatus(),
                result.expectedPageCount(),
                result.missingPageCount(),
                result.missingPages(),
                result.qualityNotes(),
                null
            ));
        }
        return chapters;
    }

    private String resolveArchiveTimestamp(Path archivePath) {
        if (archivePath == null) {
            return null;
        }

        try {
            return Files.getLastModifiedTime(archivePath).toInstant().toString();
        } catch (IOException ignored) {
            return null;
        }
    }

    private ChapterDownloadResult writeChapterArchive(
        Path titleRoot,
        DownloadRequest request,
        String typeLabel,
        Map<String, String> chapter,
        RavenNamingSettings namingSettings,
        String chapterNumber,
        List<String> images, boolean refresh, boolean fallback
    ) throws IOException, InterruptedException {
        String volumeNumber = normalizeStoredVolumeNumber(chapter.get("volume_number"));
        String archiveName = LibraryNaming.buildChapterArchiveName(
            namingSettings,
            request.titleName(),
            typeLabel,
            chapterNumber,
            volumeNumber,
            images.size(),
            resolveDomain(chapter.get("href"))
        );
        Path archivePath = titleRoot.resolve(archiveName);
        if (!refresh && DownloadCompletionVerifier.archiveImageCount(archivePath.toString()) == images.size()) {
            ArchiveDownloadEvidence.Quality quality = ArchiveDownloadEvidence.read(archivePath, chapter.get("href"), images.size());
            logger.info("DOWNLOAD", "Skipping chapter archive that already exists.", "file=" + archivePath.getFileName());
            if (quality != null) return new ChapterDownloadResult(chapterNumber, new LinkedHashMap<>(chapter), archivePath,
                quality.pages(), quality.missing().size(), quality.missing(), quality.notes(), quality.status(),
                "Reused chapter " + chapterNumber + " with retained source-quality evidence.", true);
            return ChapterDownloadResult.clean(chapter, chapterNumber, archivePath, images.size(), "Downloaded chapter " + chapterNumber + ".");
        }

        Path stagedPagesRoot = resolveChapterStageRoot(titleRoot, archiveName).resolve(ArchiveDownloadEvidence.pageListId(images));
        Files.createDirectories(stagedPagesRoot);
        List<Future<PageDownloadResult>> pageDownloads = new ArrayList<>();
        for (int index = 0; index < images.size(); index++) {
            final int pageNumber = index + 1;
            final String imageUrl = images.get(index);
            final String extension = resolveExtension(imageUrl, ".jpg");
            final String pageFileName = LibraryNaming.buildPageFileName(
                namingSettings,
                request.titleName(),
                typeLabel,
                chapterNumber,
                volumeNumber,
                pageNumber,
                extension
            );
            final Path stagedPage = stagedPagesRoot.resolve(pageFileName);
            if (Files.exists(stagedPage) && SourcePageValidator.valid(stagedPage)) {
                pageDownloads.add(CompletableFuture.completedFuture(PageDownloadResult.success(pageNumber, stagedPage, imageUrl)));
                continue;
            }

            pageDownloads.add(pageDownloadWorker.submit(() -> {
                try {
                    com.scriptarr.raven.support.StorageBudget.require(logger.getDownloadsRoot());
                    Files.createDirectories(stagedPage.getParent());
                    byte[] body = downloadImageWithRetries(imageUrl, chapter.getOrDefault("alternateRef",chapter.get("href")), request.titleName(), chapterNumber);
                    Path temporary = Files.createTempFile(stagedPage.getParent(), ".page-", ".part");
                    try {
                        Files.write(temporary, body);
                        if (Thread.currentThread().isInterrupted()) throw new InterruptedException();
                        Files.move(temporary, stagedPage, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
                    } finally {
                        Files.deleteIfExists(temporary);
                    }
                    return PageDownloadResult.success(pageNumber, stagedPage, imageUrl);
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw error;
                } catch (IOException error) {
                    if (error instanceof SourceImageDataException) {
                        if (fallback) return PageDownloadResult.failure(pageNumber,stagedPage,imageUrl,"source_invalid_image");
                        throw new SourceImageDataException(chapterNumber, pageNumber);
                    }
                    if (!isSourceImageNotFound(error)) throw error;
                    return PageDownloadResult.failure(pageNumber, stagedPage, imageUrl, normalizeString(error.getMessage(), "Image download failed."));
                }
            }));
        }

        List<PageDownloadResult> pages = awaitDownloadedPages(pageDownloads);
        List<PageDownloadResult> bad = pages.stream().filter(page -> !page.success()).toList();
        Map<String,Object> evidence = new LinkedHashMap<>();
        if (chapter.containsKey("candidateId")) evidence.putAll(Map.of("candidate",chapter.get("candidateId"),
            "provider",chapter.get("alternateProvider"),"validation","staff-selected"));
        if (fallback && bad.size()==1) {
            PageDownloadResult gap = bad.getFirst();
            int n = gap.pageNumber();
            if (n>1 && n<pages.size()) {
                for (var match : AlternatePages.candidates(downloadProviderRegistry,request,chapterNumber)) {
                    try {
                        byte[] bytes = AlternatePages.verified(match,pages.size(),n,pages.get(n-2).path(),pages.get(n).path(),
                            (url,ref) -> downloadImageWithRetries(url,ref,request.titleName(),chapterNumber));
                        if (bytes==null) continue;
                        Path alternate = Files.createTempDirectory(stagedPagesRoot,"verified-").resolve(gap.path().getFileName());
                        Files.write(alternate,bytes);
                        pages.set(n-1, PageDownloadResult.success(n,alternate,gap.imageUrl()));
                        evidence.putAll(Map.of("candidate",match.id(),"provider",match.provider(),"page",n,"validation","both-neighbors-pixel-identical"));
                        break;
                    } catch (IOException unavailable) { /* retain original failure on an unavailable alternate */ }
                }
            }
        }
        List<PageDownloadResult> missingPages = pages.stream().filter((page) -> !page.success()).toList();
        for (var gap : missingPages) if ("source_invalid_image".equals(gap.failureReason()))
            throw new SourceImageDataException(chapterNumber,gap.pageNumber());
        List<PageDownloadResult> downloadedPages = pages.stream().filter(PageDownloadResult::success).toList();
        String qualityStatus = chapterQualityStatus(images.size(), missingPages.size(), downloadedPages.size());
        if (downloadedPages.isEmpty()) {
            deleteDirectoryQuietly(stagedPagesRoot);
            logger.warn("DOWNLOAD", "Chapter had no usable pages and was marked as missing content.", "title=" + request.titleName() + " chapter=" + chapterNumber);
            return ChapterDownloadResult.missing(
                chapter,
                chapterNumber,
                images.size(),
                "No usable pages were downloaded for chapter " + chapterNumber + ".",
                missingPages.stream().map(PageDownloadResult::pageNumber).toList(),
                missingPages.stream().map(PageDownloadResult::failureReason).filter((reason) -> !reason.isBlank()).distinct().toList()
            );
        }
        Path candidate = Files.createTempFile(titleRoot, ".chapter-", ".part");
        try {
            try (ZipOutputStream zip = new ZipOutputStream(Files.newOutputStream(candidate))) {
                for (PageDownloadResult page : pages) {
                    zip.putNextEntry(new ZipEntry(page.path().getFileName().toString()));
                    if (page.success()) Files.copy(page.path(), zip);
                    else zip.write(placeholderImageBytes(request.titleName(), chapterNumber, page.pageNumber(),
                        resolveExtension(page.imageUrl(), ".jpg")));
                    zip.closeEntry();
                }
                if (!evidence.isEmpty()) {
                    evidence.put("originalProvider",request.providerId());
                    evidence.put("chapter",chapterNumber);
                    zip.putNextEntry(new ZipEntry("scriptarr-page-repair.json"));
                    zip.write(new com.fasterxml.jackson.databind.ObjectMapper().writeValueAsBytes(evidence));
                    zip.closeEntry();
                }
                ArchiveDownloadEvidence.write(zip, chapter.get("href"), images.size(),
                    missingPages.stream().map(PageDownloadResult::pageNumber).toList(),
                    missingPages.stream().map(PageDownloadResult::failureReason).filter(reason -> !reason.isBlank()).distinct().toList(), qualityStatus);
            }
            if (ArchiveImageEntries.verifiedCount(candidate) != images.size()) throw new IOException("Chapter verification failed.");
            if (Thread.currentThread().isInterrupted()) throw new InterruptedException();
            Files.move(candidate, archivePath, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            if (missingPages.isEmpty()) deleteDirectoryQuietly(stagedPagesRoot);
        } finally {
            Files.deleteIfExists(candidate);
        }

        logger.info("DOWNLOAD", "Saved chapter archive.", "file=" + archivePath.getFileName());
        if (!"clean".equals(qualityStatus)) {
            logger.warn(
                "DOWNLOAD",
                "Saved chapter archive with generated missing-page placeholders.",
                "title=" + request.titleName() + " chapter=" + chapterNumber + " missingPages=" + missingPages.size()
            );
        }
        return new ChapterDownloadResult(
            chapterNumber,
            new LinkedHashMap<>(chapter),
            archivePath,
            images.size(),
            missingPages.size(),
            missingPages.stream().map(PageDownloadResult::pageNumber).toList(),
            missingPages.stream().map(PageDownloadResult::failureReason).filter((reason) -> !reason.isBlank()).distinct().toList(),
            qualityStatus,
            "clean".equals(qualityStatus)
                ? "Downloaded chapter " + chapterNumber + "."
                : "Downloaded chapter " + chapterNumber + " with " + missingPages.size() + " possible missing page(s)."
        );
    }

    private List<String> findChapterPagesWithRetries(
        DownloadProvider provider,
        String titleName,
        String chapterNumber,
        String chapterTitle,
        String chapterUrl
    ) throws InterruptedException {
        if (chapterUrl == null || chapterUrl.isBlank()) {
            return List.of();
        }

        Exception lastFailure = null;
        for (int attempt = 1; attempt <= CHAPTER_SOURCE_RETRY_ATTEMPTS; attempt++) {
            if (Thread.currentThread().isInterrupted()) throw new InterruptedException("Chapter page discovery was interrupted.");
            try {
                List<String> pageUrls = provider.resolvePages(chapterUrl);
                if (pageUrls != null && !pageUrls.isEmpty()) {
                    return pageUrls;
                }
                logger.warn(
                    "DOWNLOAD",
                    "Chapter page lookup returned no pages.",
                    "title=" + titleName + " chapter=" + chapterNumber + " label=" + normalizeString(chapterTitle)
                        + " attempt=" + attempt + "/" + CHAPTER_SOURCE_RETRY_ATTEMPTS
                );
            } catch (SourcePageLookupException | CancellationException error) {
                throw error;
            } catch (Exception error) {
                lastFailure = error;
                logger.warn(
                    "DOWNLOAD",
                    "Chapter page lookup failed.",
                    "title=" + titleName + " chapter=" + chapterNumber + " label=" + normalizeString(chapterTitle)
                        + " attempt=" + attempt + "/" + CHAPTER_SOURCE_RETRY_ATTEMPTS + " reason="
                        + normalizeString(error.getMessage(), "unknown")
                );
            }

            if (attempt < CHAPTER_SOURCE_RETRY_ATTEMPTS && !sleepBeforeRetry("chapter page lookup", titleName, chapterNumber, attempt, null)) {
                break;
            }
        }

        throw new SourcePageLookupException("Chapter page discovery did not finish with a verified page list.", lastFailure);
    }

    private byte[] downloadImageWithRetries(
        String imageUrl,
        String chapterUrl,
        String titleName,
        String chapterNumber
    ) throws IOException, InterruptedException {
        IOException lastFailure = null;
        for (int attempt = 1; attempt <= IMAGE_DOWNLOAD_RETRY_ATTEMPTS; attempt++) {
            try {
                ensureVpnProtectedIfEnabled();
                return downloadImage(imageUrl, chapterUrl);
            } catch (IOException error) {
                lastFailure = error;
                logger.warn(
                    "DOWNLOAD",
                    "Image download attempt failed.",
                    "title=" + titleName + " chapter=" + chapterNumber + " attempt="
                        + attempt + "/" + IMAGE_DOWNLOAD_RETRY_ATTEMPTS + " reason="
                        + normalizeString(error.getMessage(), "unknown")
                );
                if (isSourceImageNotFound(error)) {
                    throw error;
                }
                if (attempt < IMAGE_DOWNLOAD_RETRY_ATTEMPTS && !sleepBeforeRetry("image download", titleName, chapterNumber, attempt, error)) {
                    break;
                }
            }
        }

        throw lastFailure == null
            ? new IOException("Image download failed for " + imageUrl)
            : lastFailure;
    }

    private byte[] downloadImage(String imageUrl, String chapterUrl) throws IOException, InterruptedException {
        HttpRequest request = HttpRequest.newBuilder()
            .uri(URI.create(imageUrl))
            .timeout(IMAGE_DOWNLOAD_TIMEOUT)
            .header("User-Agent", USER_AGENT)
            .header("Referer", normalizeString(chapterUrl, WEBCENTRAL_REFERER))
            .GET()
            .build();
        var origin = downloadProviderRegistry == null ? null : downloadProviderRegistry.htmlForChapter(chapterUrl);
        if (origin != null && !origin.permitsImage(imageUrl)) throw new IOException("Rejected image origin.");
        HttpResponse<byte[]> response = (origin == null ? httpClient : sourceImages).send(request, info -> new PageBodySubscriber());
        if (response.statusCode() == 404) {
            throw new SourceImageNotFoundException(imageUrl);
        }
        if (response.statusCode() < 200 || response.statusCode() >= 300) {
            throw new IOException("Image download failed with status " + response.statusCode() + " for " + imageUrl);
        }
        if (!SourcePageValidator.valid(response.body())) throw new SourceImageDataException("", 0);
        return response.body();
    }

    private boolean isSourceImageNotFound(Throwable error) {
        Throwable current = error;
        while (current != null) {
            if (current instanceof SourceImageNotFoundException) {
                return true;
            }
            current = current.getCause();
        }
        return false;
    }

    private boolean hasSourceImageNotFoundNote(List<String> notes) {
        if (notes == null || notes.isEmpty()) {
            return false;
        }
        for (String note : notes) {
            String normalized = normalizeString(note).toLowerCase(Locale.ROOT);
            if (normalized.contains("source image returned 404")) {
                return true;
            }
        }
        return false;
    }

    private boolean sleepBeforeRetry(String stage, String titleName, String chapterNumber, int attempt, Exception error) throws InterruptedException {
        logger.info(
            "DOWNLOAD",
            "Retrying " + stage + ".",
            "title=" + titleName + " chapter=" + chapterNumber + " nextAttempt=" + (attempt + 1)
                + " reason=" + normalizeString(error == null ? "" : error.getMessage(), "retrying")
        );
        long delay = RETRY_BACKOFF_MS;
        String reason = normalizeString(error == null ? "" : error.getMessage()).toLowerCase(Locale.ROOT);
        if (reason.contains("429") || reason.contains("too many requests") || reason.contains("timed out")) {
            delay = RETRY_BACKOFF_MS * (attempt + 1L);
        }
        Thread.sleep(delay);
        return true;
    }

    private synchronized void update(String taskId, String status, String message, int percent) {
        Map<String, Object> task = tasks.get(taskId);
        if (task == null) {
            return;
        }
        Map<String, Object> previousSnapshot = task;
        String nextStatus = normalizeString(status).toLowerCase(Locale.ROOT);
        boolean checkedCompletion = "completed".equals(nextStatus) && (!normalizeString(task.get("bulkRunId")).isBlank() || !DownloadPipeline.state(task).isEmpty() || task.containsKey("chapterRepair")
            || ChapterSelection.explicit(normalizeMap(task.get("selectedDownload"))));
        if (checkedCompletion) task = new ConcurrentHashMap<>(task);
        String currentStatus = normalizeString(task.get("status")).toLowerCase(Locale.ROOT);
        if (cancellationRequestedTaskIds.contains(taskId) && "failed".equals(currentStatus) && !"failed".equals(nextStatus)) {
            return;
        }
        String previousStatus = String.valueOf(task.getOrDefault("status", ""));
        if (percent > toInt(task.get("percent")) || !message.equals(normalizeString(task.get("message")))) task.put("actualProgressAt", Instant.now().toString());
        task.put("status", status);
        task.put("message", message);
        task.put("percent", percent);
        String updatedAt = Instant.now().toString();
        if ("completed".equals(nextStatus)) task.putIfAbsent("completedAt", updatedAt);
        task.put("updatedAt", updatedAt);
        if ("running".equals(nextStatus) && !"running".equals(currentStatus)) {
            task.put("startedAt", updatedAt);
        }
        if (!"running".equals(nextStatus)) {
            task.put("downloadSpeedBytesPerSecond", 0L);
        }
        task.put("details", buildTaskDetails(task));
        if (checkedCompletion) {
            persistTaskSnapshot(taskId, task);
            tasks.replace(taskId, previousSnapshot, task);
        } else persistTask(taskId);
        syncLinkedRequest(task, previousStatus, status, message);
        if (isTerminalStatus(nextStatus)) {
            pruneTerminalTaskHistory();
        }
    }

    private void rememberRoots(String taskId, String typeLabel, String typeSlug, Path workingRoot, Path finalRoot) {
        Map<String, Object> task = tasks.get(taskId);
        if (task == null) {
            return;
        }
        task.put("libraryTypeLabel", typeLabel);
        task.put("libraryTypeSlug", typeSlug);
        task.put("workingRoot", workingRoot.toString());
        task.put("downloadRoot", finalRoot.toString());
        task.put("details", buildTaskDetails(task));
        persistTask(taskId);
    }

    private void persistTask(String taskId) {
        Map<String, Object> task = tasks.get(taskId);
        if (task == null) {
            return;
        }
        persistTaskSnapshot(taskId, task);
    }

    private boolean acceptTaskForDispatch(String taskId) {
        Map<String, Object> task = tasks.get(taskId);
        if (!ChapterSelection.explicit(normalizeMap(task.get("selectedDownload"))) || !normalizeString(task.get("bulkRunId")).isBlank()) {
            persistTask(taskId); return true;
        }
        return BoundedTaskIntake.accept(task, () -> persistTask(taskId), () -> {
            try { return brokerClient.listDownloadTasks(); }
            catch (Exception error) { throw new IllegalStateException("Could not reconcile durable intake acceptance.", error); }
        });
    }

    private void persistTaskSnapshot(String taskId, Map<String, Object> task) {
        synchronized (checkpointLocks.computeIfAbsent(taskId, ignored -> new Object())) {
            persistTaskSnapshotLocked(taskId, task);
        }
    }

    private void persistTaskSnapshotLocked(String taskId, Map<String, Object> task) {
        task.remove("persistenceError");
        try {
            boolean owned = !normalizeString(task.get("bulkRunId")).isBlank() || !DownloadPipeline.state(task).isEmpty();
            long sequence = 0L;
            if (owned) {
                sequence = Math.max(toLong(task.get("checkpointSequence")), checkpointSequences.getOrDefault(taskId, 0L)) + 1L;
                checkpointSequences.put(taskId, sequence);
                task.put("checkpointSequence", sequence);
            }
            task.put("details", buildTaskDetails(task));
            String jobId = String.valueOf(task.getOrDefault("jobId", taskId));
            if (owned) {
                JsonNode receipt = brokerClient.checkpointOwnedDownload(taskId, Map.of("task", task,
                    "job", buildJobPayload(jobId, task), "jobTask", buildJobTaskPayload(jobId, task), "sequence", sequence));
                if (receipt == null || !receipt.path("committed").asBoolean() || receipt.path("sequence").asLong() != sequence
                    || !taskId.equals(receipt.path("taskId").asText())) throw new IllegalStateException("Owned checkpoint was not acknowledged.");
            } else {
                brokerClient.putDownloadTask(taskId, task);
                brokerClient.putJob(jobId, buildJobPayload(jobId, task));
                brokerClient.putJobTask(jobId, jobTaskId(jobId), buildJobTaskPayload(jobId, task));
            }
        } catch (Exception error) {
            if (!normalizeString(task.get("bulkRunId")).isBlank() || !DownloadPipeline.state(task).isEmpty() || task.containsKey("chapterRepair")
                || ChapterSelection.explicit(normalizeMap(task.get("selectedDownload")))) {
                task.put("persistenceError", "Could not persist the owned download state.");
                throw new IllegalStateException("Could not persist owned task " + taskId + ": " + normalizeString(error.getMessage(), "checkpoint unavailable"), error);
            }
            logger.warn("DOWNLOAD", "Failed to persist a Raven task snapshot.", error.getMessage());
        }
    }

    private void deletePersistedTask(String taskId) {
        try {
            brokerClient.deleteDownloadTask(taskId);
        } catch (Exception error) {
            throw new IllegalStateException("Raven could not remove the persisted task snapshot.", error);
        }
    }

    private boolean deleteManagedWorkingRoot(Map<String, Object> task) {
        String workingRootValue = normalizeString(task.get("workingRoot"));
        if (workingRootValue.isBlank()) {
            return false;
        }
        Path downloadsRoot = logger.getDownloadsRoot();
        if (downloadsRoot == null) {
            return false;
        }
        Path downloadingRoot = downloadsRoot.resolve(DOWNLOADING_FOLDER_NAME).toAbsolutePath().normalize();
        Path workingRoot = Path.of(workingRootValue).toAbsolutePath().normalize();
        if (!workingRoot.startsWith(downloadingRoot) || workingRoot.equals(downloadingRoot)) {
            logger.warn("DOWNLOAD", "Skipped unsafe Raven task working-root removal.", "path=" + workingRoot);
            return false;
        }
        deleteDirectoryQuietly(workingRoot);
        return !Files.exists(workingRoot);
    }

    private DownloadProvider resolveProvider(DownloadRequest request) {
        return downloadProviderRegistry.resolve(request.providerId(), request.titleUrl())
            .orElseThrow(() -> new IllegalStateException("No enabled Raven download provider could handle the selected title URL."));
    }

    private Map<String, Object> buildTaskDetails(Map<String, Object> task) {
        Map<String, Object> details = new LinkedHashMap<>();
        details.put("selectedMetadata", task.getOrDefault("selectedMetadata", Map.of()));
        details.put("selectedDownload", task.getOrDefault("selectedDownload", Map.of()));
        details.put("libraryTypeLabel", String.valueOf(task.getOrDefault("libraryTypeLabel", "")));
        details.put("libraryTypeSlug", String.valueOf(task.getOrDefault("libraryTypeSlug", "")));
        details.put("workingRoot", String.valueOf(task.getOrDefault("workingRoot", "")));
        details.put("downloadRoot", String.valueOf(task.getOrDefault("downloadRoot", "")));
        details.put("coverUrl", String.valueOf(task.getOrDefault("coverUrl", "")));
        details.put("replacementTitleId", String.valueOf(task.getOrDefault("replacementTitleId", "")));
        details.put("priority", String.valueOf(task.getOrDefault("priority", PRIORITY_NORMAL)));
        details.put("sortOrder", taskSortOrder(task));
        details.put("startedAt", String.valueOf(task.getOrDefault("startedAt", "")));
        details.put("downloadSpeedBytesPerSecond", toLong(task.get("downloadSpeedBytesPerSecond")));
        for (String key : List.of("checkpointSequence", "bulkRunId", "bulkBatchId", "bulkPlanId", "bulkRetryAttempt", "networkWait", "networkInterruptions", "failureCode", "imageRepair", "verifiedDownloads", "completionProblems", "chapterRepair", "intakePending", "actualProgressAt", "stage", "pipeline", "completedAt", "ingestCompletedPages", "ingestTotalPages", "ingestCompletedChapters", "ingestTotalChapters", "ingestCompletedSegments", "ingestTotalSegments")) {
            if (task.containsKey(key)) details.put(key, task.get(key));
        }
        return details;
    }

    private void syncLinkedRequest(Map<String, Object> task, String previousTaskStatus, String nextTaskStatus, String message) {
        String requestId = String.valueOf(task.getOrDefault("requestId", ""));
        if (requestId.isBlank()) {
            return;
        }

        String nextRequestStatus = toRequestStatus(nextTaskStatus);
        String previousRequestStatus = toRequestStatus(previousTaskStatus);
        Map<String, Object> detailsPatch = new LinkedHashMap<>();
        detailsPatch.put("jobId", String.valueOf(task.getOrDefault("jobId", task.getOrDefault("taskId", ""))));
        detailsPatch.put("taskId", String.valueOf(task.getOrDefault("taskId", "")));
        detailsPatch.put("availability", "available");
        detailsPatch.put("selectedMetadata", task.get("selectedMetadata"));
        detailsPatch.put("selectedDownload", task.get("selectedDownload"));
        detailsPatch.put("coverUrl", String.valueOf(task.getOrDefault("coverUrl", "")));

        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("status", nextRequestStatus);
        payload.put("actor", "scriptarr-raven");
        payload.put("detailsMerge", detailsPatch);
        if (!nextRequestStatus.equals(previousRequestStatus)) {
            payload.put("eventType", nextRequestStatus);
            payload.put("eventMessage", message);
        }

        try {
            brokerClient.patchRequest(requestId, payload);
        } catch (Exception error) {
            logger.warn("DOWNLOAD", "Failed to sync Raven task state back to the request record.", error.getMessage());
        }
    }

    private String toRequestStatus(String taskStatus) {
        return switch (String.valueOf(taskStatus).trim().toLowerCase(Locale.ROOT)) {
            case "running" -> "downloading";
            case "completed" -> "completed";
            case "failed" -> "failed";
            case "queued" -> "queued";
            default -> "queued";
        };
    }

    private Map<String, Object> buildJobPayload(String jobId, Map<String, Object> task) {
        String status = String.valueOf(task.getOrDefault("status", "queued"));
        String queuedAt = String.valueOf(task.getOrDefault("queuedAt", Instant.now().toString()));
        String updatedAt = String.valueOf(task.getOrDefault("updatedAt", queuedAt));
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("jobId", jobId);
        payload.put("kind", DOWNLOAD_JOB_KIND);
        payload.put("ownerService", "scriptarr-raven");
        payload.put("status", status);
        payload.put("label", "Download " + task.getOrDefault("titleName", "Untitled"));
        payload.put("requestedBy", String.valueOf(task.getOrDefault("requestedBy", "scriptarr")));
        payload.put("payload", Map.of(
            "titleName", String.valueOf(task.getOrDefault("titleName", "")),
            "titleUrl", String.valueOf(task.getOrDefault("titleUrl", "")),
            "requestType", String.valueOf(task.getOrDefault("requestType", "manga")),
            "providerId", String.valueOf(task.getOrDefault("providerId", "")),
            "requestId", String.valueOf(task.getOrDefault("requestId", "")),
            "priority", String.valueOf(task.getOrDefault("priority", PRIORITY_NORMAL)),
            "sortOrder", taskSortOrder(task),
            "libraryTypeLabel", String.valueOf(task.getOrDefault("libraryTypeLabel", "")),
            "libraryTypeSlug", String.valueOf(task.getOrDefault("libraryTypeSlug", ""))
        ));
        payload.put("result", Map.of(
            "titleId", String.valueOf(task.getOrDefault("titleId", "")),
            "workingRoot", String.valueOf(task.getOrDefault("workingRoot", "")),
            "downloadRoot", String.valueOf(task.getOrDefault("downloadRoot", "")),
            "coverUrl", String.valueOf(task.getOrDefault("coverUrl", "")),
            "message", String.valueOf(task.getOrDefault("message", ""))
        ));
        payload.put("createdAt", queuedAt);
        payload.put("startedAt", resolveTaskStartedAt(task));
        payload.put("finishedAt", isTerminalStatus(status) ? updatedAt : null);
        payload.put("updatedAt", updatedAt);
        return payload;
    }

    private Map<String, Object> buildJobTaskPayload(String jobId, Map<String, Object> task) {
        String status = String.valueOf(task.getOrDefault("status", "queued"));
        String queuedAt = String.valueOf(task.getOrDefault("queuedAt", Instant.now().toString()));
        String updatedAt = String.valueOf(task.getOrDefault("updatedAt", queuedAt));
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("taskId", jobTaskId(jobId));
        payload.put("jobId", jobId);
        payload.put("taskKey", "download");
        payload.put("label", "Download " + task.getOrDefault("titleName", "Untitled"));
        payload.put("status", status);
        payload.put("message", String.valueOf(task.getOrDefault("message", "")));
        payload.put("percent", task.getOrDefault("percent", 0));
        payload.put("sortOrder", taskSortOrder(task));
        payload.put("payload", Map.of(
            "titleName", String.valueOf(task.getOrDefault("titleName", "")),
            "titleUrl", String.valueOf(task.getOrDefault("titleUrl", "")),
            "requestType", String.valueOf(task.getOrDefault("requestType", "manga")),
            "providerId", String.valueOf(task.getOrDefault("providerId", "")),
            "requestId", String.valueOf(task.getOrDefault("requestId", "")),
            "priority", String.valueOf(task.getOrDefault("priority", PRIORITY_NORMAL)),
            "sortOrder", taskSortOrder(task)
        ));
        payload.put("result", Map.of(
            "titleId", String.valueOf(task.getOrDefault("titleId", "")),
            "workingRoot", String.valueOf(task.getOrDefault("workingRoot", "")),
            "downloadRoot", String.valueOf(task.getOrDefault("downloadRoot", "")),
            "coverUrl", String.valueOf(task.getOrDefault("coverUrl", ""))
        ));
        payload.put("createdAt", queuedAt);
        payload.put("startedAt", resolveTaskStartedAt(task));
        payload.put("finishedAt", isTerminalStatus(status) ? updatedAt : null);
        payload.put("updatedAt", updatedAt);
        return payload;
    }

    private String jobTaskId(String jobId) {
        return jobId + "_download";
    }

    private boolean isTerminalStatus(String status) {
        return "completed".equals(status) || "failed".equals(status) || SUPERSEDED_STATUS.equals(status);
    }

    private void pruneTerminalTaskHistory() {
        List<Map.Entry<String, Map<String, Object>>> terminalTasks = tasks.entrySet().stream()
            .filter((entry) -> isTerminalStatus(normalizeString(entry.getValue().get("status")).toLowerCase(Locale.ROOT))
                && !BulkTaskTerminalRecovery.pendingFailure(entry.getValue())
                && !(entry.getValue().containsKey("chapterRepair") && entry.getValue().containsKey("persistenceError")))
            .sorted((left, right) -> {
                int timestampComparison = taskTimestamp(right.getValue()).compareTo(taskTimestamp(left.getValue()));
                if (timestampComparison != 0) {
                    return timestampComparison;
                }
                return left.getKey().compareTo(right.getKey());
            })
            .toList();
        for (int index = MAX_RETAINED_TERMINAL_TASKS; index < terminalTasks.size(); index++) {
            String taskId = terminalTasks.get(index).getKey();
            Map<String, Object> task = tasks.get(taskId);
            if (task != null && isTerminalStatus(normalizeString(task.get("status")).toLowerCase(Locale.ROOT))
                && !BulkTaskTerminalRecovery.pendingFailure(task) && !(task.containsKey("chapterRepair") && task.containsKey("persistenceError"))) {
                tasks.remove(taskId, task);
            }
        }
    }

    private Path resolveTitleRoot(String stateFolder, String titleName, String typeSlug) {
        return logger.getDownloadsRoot()
            .resolve(stateFolder)
            .resolve(typeSlug)
            .resolve(LibraryNaming.sanitizeTitleFolder(titleName));
    }

    private Path resolveStagedTitleRoot(String stateFolder, String titleName, String typeSlug, String taskId) {
        return logger.getDownloadsRoot()
            .resolve(stateFolder)
            .resolve(typeSlug)
            .resolve(LibraryNaming.sanitizeTitleFolder(titleName) + "__repair_" + LibraryNaming.slugifySegment(taskId));
    }

    private boolean isReplacementDownload(DownloadRequest request) {
        return request != null && request.replacementTitleId() != null && !request.replacementTitleId().isBlank();
    }

    private boolean isAppendDownload(DownloadRequest request) {
        Map<String, Object> selectedDownload = normalizeMap(request == null ? null : request.selectedDownload());
        return "append".equalsIgnoreCase(normalizeString(selectedDownload.get("downloadMode")))
            || !normalizeString(selectedDownload.get("appendTitleId")).isBlank();
    }

    private Path resolveDownloadTargetRoot(DownloadRequest request, String typeSlug) {
        if (isAppendDownload(request)) {
            Map<String, Object> selectedDownload = normalizeMap(request.selectedDownload());
            LibraryTitle existing = libraryService.findTitle(normalizeString(selectedDownload.get("appendTitleId")));
            if (existing != null && existing.downloadRoot() != null && !existing.downloadRoot().isBlank()) {
                return Path.of(existing.downloadRoot());
            }
        }
        return resolveReplacementTargetRoot(request, typeSlug);
    }

    private Path resolveReplacementTargetRoot(DownloadRequest request, String typeSlug) {
        if (!isReplacementDownload(request)) {
            return resolveTitleRoot(DOWNLOADED_FOLDER_NAME, request.titleName(), typeSlug);
        }

        LibraryTitle existing = libraryService.findTitle(request.replacementTitleId());
        if (existing != null && existing.downloadRoot() != null && !existing.downloadRoot().isBlank()) {
            return Path.of(existing.downloadRoot());
        }
        return resolveTitleRoot(DOWNLOADED_FOLDER_NAME, request.titleName(), typeSlug);
    }

    private void promoteTitleFolder(Path sourceFolder, Path targetFolder) throws IOException {
        if (sourceFolder == null || targetFolder == null) {
            return;
        }

        Path normalizedSource = sourceFolder.normalize();
        Path normalizedTarget = targetFolder.normalize();
        if (normalizedSource.equals(normalizedTarget) || !Files.exists(normalizedSource) || !Files.isDirectory(normalizedSource)) {
            return;
        }

        Path targetParent = normalizedTarget.getParent();
        if (targetParent != null) {
            Files.createDirectories(targetParent);
        }

        if (!Files.exists(normalizedTarget)) {
            Files.move(normalizedSource, normalizedTarget, StandardCopyOption.REPLACE_EXISTING);
        } else {
            moveDirectoryContents(normalizedSource, normalizedTarget);
            Files.deleteIfExists(normalizedSource);
        }

        pruneEmptyManagedParents(normalizedSource.getParent(), logger.getDownloadsRoot().resolve(DOWNLOADING_FOLDER_NAME).normalize());
    }

    private void swapReplacementFolder(Path stagedFolder, Path targetFolder) throws IOException {
        if (stagedFolder == null || targetFolder == null) {
            return;
        }

        Path normalizedStaged = stagedFolder.normalize();
        Path normalizedTarget = targetFolder.normalize();
        if (!Files.exists(normalizedStaged) || !Files.isDirectory(normalizedStaged) || normalizedStaged.equals(normalizedTarget)) {
            return;
        }

        Path targetParent = normalizedTarget.getParent();
        if (targetParent != null) {
            Files.createDirectories(targetParent);
        }

        Path backupFolder = normalizedTarget.resolveSibling(
            normalizedTarget.getFileName().toString() + "__backup_" + Instant.now().toEpochMilli()
        );
        boolean backedUp = false;
        try {
            if (Files.exists(normalizedTarget)) {
                Files.move(normalizedTarget, backupFolder, StandardCopyOption.REPLACE_EXISTING);
                backedUp = true;
            }

            Files.move(normalizedStaged, normalizedTarget, StandardCopyOption.REPLACE_EXISTING);
            if (backedUp) {
                deleteDirectoryQuietly(backupFolder);
            }
        } catch (IOException error) {
            if (!Files.exists(normalizedTarget) && backedUp && Files.exists(backupFolder)) {
                Files.move(backupFolder, normalizedTarget, StandardCopyOption.REPLACE_EXISTING);
            }
            throw error;
        } finally {
            pruneEmptyManagedParents(normalizedStaged.getParent(), logger.getDownloadsRoot().resolve(DOWNLOADED_FOLDER_NAME).normalize());
        }
    }

    private void moveDirectoryContents(Path sourceFolder, Path targetFolder) throws IOException {
        Files.createDirectories(targetFolder);

        List<Path> children;
        try (var stream = Files.list(sourceFolder)) {
            children = stream.toList();
        }

        for (Path child : children) {
            Path targetChild = targetFolder.resolve(child.getFileName().toString());
            if (Files.isDirectory(child)) {
                moveDirectoryContents(child, targetChild);
                Files.deleteIfExists(child);
                continue;
            }

            if (child.getFileName().toString().toLowerCase(Locale.ROOT).endsWith(".cbz") && Files.exists(targetChild)) {
                Files.move(child, targetChild, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } else Files.move(child, targetChild, StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private void pruneEmptyManagedParents(Path folder, Path stopRoot) {
        Path current = folder;
        while (current != null && current.startsWith(stopRoot) && !current.equals(stopRoot)) {
            try (var stream = Files.list(current)) {
                if (stream.findAny().isPresent()) {
                    break;
                }
            } catch (Exception ignored) {
                break;
            }

            try {
                Files.deleteIfExists(current);
            } catch (IOException ignored) {
                break;
            }
            current = current.getParent();
        }
    }

    private String resolveLibraryTypeLabel(DownloadRequest request, TitleDetails details) {
        if (details != null && details.type() != null && !details.type().isBlank()) {
            return LibraryNaming.normalizeTypeLabel(details.type());
        }
        return LibraryNaming.normalizeTypeLabel(request.requestType());
    }

    private String resolveCoverUrl(DownloadRequest request) {
        Map<String, Object> selectedDownload = normalizeMap(request.selectedDownload());
        Map<String, Object> selectedMetadata = normalizeMap(request.selectedMetadata());
        Map<String, Object> metadataDetails = normalizeMap(selectedMetadata.get("details"));
        return firstNonBlank(
            stringValue(selectedDownload.get("coverUrl")),
            stringValue(selectedMetadata.get("coverUrl")),
            stringValue(metadataDetails.get("coverUrl")),
            stringValue(metadataDetails.get("coverImageUrl"))
        );
    }

    /**
     * Fence provider-series ownership before archive recovery, reuse, creation or promotion.
     * Metadata search shortcuts never authorize a different original source or edition.
     * @param taskId exact execution identity
     * @param request immutable requested source
     * @throws Exception when the durable catalog or source binding cannot be verified
     */
    private void verifyCanonicalSourceOwner(String taskId, DownloadRequest request) throws Exception {
        var objectMapper = new com.fasterxml.jackson.databind.ObjectMapper();
        Map<String, Object> task = tasks.get(taskId), download = normalizeMap(request.selectedDownload()), metadata = normalizeMap(request.selectedMetadata());
        if (!normalizeString(task.get("bulkRunId")).isBlank() && !metadata.isEmpty()) {
            List<String> aliases = new ArrayList<>(); Object raw = download.get("sourceAliases"); if (raw instanceof List<?> list) for (Object value : list) if (value instanceof String text) aliases.add(text);
            boolean anchored = metadata.containsKey("sourceBinding")
                ? com.scriptarr.raven.metadata.SourceMetadataFacts.matchesBoundSelection(request.titleUrl(), request.titleName(), metadata)
                : BulkMetadataAnchor.matches(request.titleName(), aliases, metadata);
            if (!anchored) throw new IllegalStateException("metadata_source_ambiguous: Original source labels do not anchor the selected metadata.");
        }
        String explicit = firstNonBlank(normalizeString(task.get("titleId")), normalizeString(download.get("appendTitleId")), normalizeString(request.replacementTitleId()));
        String type = LibraryNaming.normalizeTypeSlug(request.requestType()), name = LibraryNaming.slugifySegment(request.titleName());
        String root = normalizeString(task.get("downloadRoot")); if (root.isBlank()) root = resolveTitleRoot(DOWNLOADED_FOLDER_NAME, request.titleName(), type).toString();
        JsonNode rows = brokerClient.listLibraryTitles(); if (rows == null || !rows.isArray()) throw new IllegalStateException("Canonical source ownership could not be verified.");
        Map<String, LibraryTitle> candidates = new LinkedHashMap<>();
        Map<String, LibraryTitle> aliasCandidates = new LinkedHashMap<>();
        if (!explicit.isBlank()) { JsonNode row = brokerClient.getLibraryTitle(explicit); if (row != null && row.isObject() && row.hasNonNull("id")) { LibraryTitle title = objectMapper.treeToValue(row, LibraryTitle.class); candidates.put(title.id(), title); } }
        for (JsonNode row : rows) {
            LibraryTitle title = objectMapper.treeToValue(row, LibraryTitle.class); if (!type.equals(title.libraryTypeSlug())) continue;
            boolean primaryLabel = name.equals(LibraryNaming.slugifySegment(title.title()));
            boolean label = primaryLabel || title.aliases() != null && title.aliases().stream().anyMatch(alias -> name.equals(LibraryNaming.slugifySegment(alias)));
            boolean sameRoot = root.equals(normalizeString(title.downloadRoot()));
            boolean sameSource = !normalizeString(title.sourceUrl()).isBlank() && CanonicalSourceOwnership.sourceKey(title.sourceUrl()).equals(CanonicalSourceOwnership.sourceKey(request.titleUrl()));
            if (primaryLabel || sameRoot || sameSource) candidates.put(title.id(), title);
            else if (label) aliasCandidates.put(title.id(), title);
        }
        boolean exactSourceOwned = candidates.values().stream().anyMatch(title -> !normalizeString(title.sourceUrl()).isBlank()
            && CanonicalSourceOwnership.sourceKey(title.sourceUrl()).equals(CanonicalSourceOwnership.sourceKey(request.titleUrl())));
        for (LibraryTitle title : aliasCandidates.values()) {
            // Shared aliases cannot override an exact source owner, but unknown ownership still fails closed.
            if (!exactSourceOwned || normalizeString(title.sourceUrl()).isBlank()) candidates.put(title.id(), title);
        }
        if (candidates.size() > 1) throw new IllegalStateException("source_identity_conflict: More than one canonical identity claims this source or storage root.");
        if (!candidates.isEmpty()) {
            LibraryTitle title = candidates.values().iterator().next();
            if (normalizeString(task.get("bulkRunId")).isBlank() && !normalizeString(request.replacementTitleId()).isBlank() && request.replacementTitleId().equals(title.id())) {
                task.put("titleId", title.id()); persistTask(taskId); return;
            }
            CanonicalSourceOwnership.assertCompatible(title, request.titleUrl()); task.put("titleId", title.id()); persistTask(taskId);
        }
    }

    /** @param request frozen source and selected metadata @return exclusive source binding across all actual concurrent writers */
    private CanonicalSourceClaims claimCanonicalSource(DownloadRequest request) {
        String type = LibraryNaming.normalizeTypeSlug(request.requestType()); Map<String, Object> metadata = normalizeMap(request.selectedMetadata()), selected = normalizeMap(request.selectedDownload());
        List<String> keys = new ArrayList<>(); keys.add("root:" + resolveTitleRoot(DOWNLOADED_FOLDER_NAME, request.titleName(), type));
        String provider = normalizeString(metadata.get("provider")), series = normalizeString(metadata.get("providerSeriesId"));
        if (!provider.isBlank() && !series.isBlank()) keys.add("metadata:" + type + ":" + provider + ":" + series);
        String canonical = firstNonBlank(normalizeString(selected.get("appendTitleId")), normalizeString(request.replacementTitleId())); if (!canonical.isBlank()) keys.add("title:" + canonical);
        return CanonicalSourceClaims.acquire(request.titleUrl(), keys);
    }

    /** @param taskId durable title execution @param request frozen source request @return conversion-only attribution without request mutation */
    private com.scriptarr.raven.library.IngestExecutionContext conversionContext(String taskId, DownloadRequest request) {
        Map<String, Object> task = tasks.get(taskId), owner = new LinkedHashMap<>(); owner.put("requestedBy", normalizeString(request.requestedBy())); owner.put("downloadTaskId", taskId);
        String run = normalizeString(task.get("bulkRunId"));
        if (!run.isBlank()) {
            owner.put("runId", run); owner.put("batchId", normalizeString(task.get("bulkBatchId"))); owner.put("planId", normalizeString(task.get("bulkPlanId")));
            BulkRetryAttemptReceipt receipt = BulkRetryAttemptReceipt.from(task);
            if (receipt != null) owner.putAll(receipt.payload());
            else { owner.put("cumulativeAttempt", 1); owner.put("approvalGeneration", 0); owner.put("approvalAttempt", 1); }
        }
        return com.scriptarr.raven.library.IngestExecutionContext.enter(run.isBlank() ? "interactive" : "bulk", owner);
    }

    private TitleDetails mergeRequestTagsIntoDetails(TitleDetails details, DownloadRequest request) {
        Map<String, Object> selectedDownload = normalizeMap(request.selectedDownload());
        Map<String, Object> selectedMetadata = normalizeMap(request.selectedMetadata());
        Map<String, Object> metadataDetails = normalizeMap(selectedMetadata.get("details"));
        List<String> mergedTags = mergeDisplayStrings(
            details == null ? List.of() : details.tags(),
            objectToStringList(selectedDownload.get("tags")),
            objectToStringList(selectedMetadata.get("tags")),
            objectToStringList(metadataDetails.get("tags"))
        );
        if (details == null) {
            return new TitleDetails(
                "",
                "",
                List.of(),
                "",
                "",
                null,
                null,
                null,
                mergedTags,
                List.of()
            );
        }
        return new TitleDetails(
            details.summary(),
            details.type(),
            details.associatedNames(),
            details.status(),
            details.released(),
            details.adultContent(),
            details.officialTranslation(),
            details.animeAdaptation(),
            mergedTags,
            details.relatedSeries()
        );
    }

    private int countArchiveEntries(Path archivePath) {
        try { return ArchiveImageEntries.count(archivePath); }
        catch (Exception error) { return 0; }
    }

    private String normalizeStoredChapterNumber(String value) {
        if (value == null || value.isBlank()) {
            return "0";
        }
        try {
            return new java.math.BigDecimal(value.trim()).stripTrailingZeros().toPlainString();
        } catch (NumberFormatException ignored) {
            return value.trim();
        }
    }

    private String normalizeStoredVolumeNumber(String value) {
        if (value == null || value.isBlank()) {
            return "";
        }
        try {
            String normalized = new java.math.BigDecimal(value.trim()).stripTrailingZeros().toPlainString();
            return "0".equals(normalized) ? "" : normalized;
        } catch (NumberFormatException ignored) {
            return value.trim();
        }
    }

    private String resolveExtension(String url, String fallback) {
        int dotIndex = url.lastIndexOf('.');
        if (dotIndex < 0 || dotIndex >= url.length() - 1) {
            return fallback;
        }
        String extension = url.substring(dotIndex).toLowerCase(Locale.ROOT);
        if (extension.contains("?")) {
            extension = extension.substring(0, extension.indexOf('?'));
        }
        return extension.isBlank() ? fallback : extension;
    }

    private String resolveDomain(String href) {
        try {
            URI uri = URI.create(Optional.ofNullable(href).orElse(""));
            return uri.getHost() == null ? "" : uri.getHost();
        } catch (Exception ignored) {
            return "";
        }
    }

    private void copyIfPresent(com.fasterxml.jackson.databind.JsonNode node, Map<String, Object> target, String field) {
        if (node.hasNonNull(field) && !node.path(field).asText("").isBlank()) {
            target.put(field, node.path(field).asText(""));
        }
    }

    private void copyNumberIfPresent(com.fasterxml.jackson.databind.JsonNode node, Map<String, Object> target, String field) {
        if (node != null && node.hasNonNull(field) && node.path(field).isNumber()) {
            target.put(field, node.path(field).asLong());
        }
    }

    private boolean recoverCompletedTask(String taskId) {
        Map<String, Object> task = tasks.get(taskId);
        if (task == null || task.containsKey("chapterRepair") || !normalizeString(task.get("replacementTitleId")).isBlank()) {
            return false;
        }
        Optional<LibraryTitle> recovered = findRecoveredTitle(task);
        if (recovered.isEmpty() || !completionVerifier.complete(recovered.get(), expectedChapters(task))) {
            return false;
        }

        LibraryTitle title = persistSelectedMetadata(recovered.get(), requestFromTask(task));
        if (!completionVerifier.complete(title, expectedChapters(task))) return false;
        task.put("titleId", title.id());
        task.put("libraryTypeLabel", title.libraryTypeLabel());
        task.put("libraryTypeSlug", title.libraryTypeSlug());
        task.put("workingRoot", title.workingRoot());
        task.put("downloadRoot", title.downloadRoot());
        task.put("coverUrl", title.coverUrl());
        update(taskId, "completed", "Recovered completed Raven download from existing files.", 100);
        return true;
    }

    private Optional<LibraryTitle> findRecoveredTitle(Map<String, Object> task) {
        String titleId = normalizeString(task.get("titleId"));
        if (!titleId.isBlank()) {
            LibraryTitle existing = libraryService.findTitle(titleId);
            if (existing != null) {
                return Optional.of(existing);
            }
        }

        String requestedDownloadRoot = normalizeString(task.get("downloadRoot"));
        String titleName = normalizeString(task.get("titleName"));
        String typeSlug = LibraryNaming.normalizeTypeSlug(normalizeString(task.get("libraryTypeSlug"), normalizeString(task.get("requestType"), "manga")));

        Set<Path> candidateDownloadRoots = new LinkedHashSet<>();
        if (!requestedDownloadRoot.isBlank()) {
            candidateDownloadRoots.add(Path.of(requestedDownloadRoot));
        }
        if (!titleName.isBlank()) {
            candidateDownloadRoots.add(resolveTitleRoot(DOWNLOADED_FOLDER_NAME, titleName, typeSlug));
        }

        for (Path downloadRoot : candidateDownloadRoots) {
            if (Files.exists(downloadRoot) && hasArchiveFiles(downloadRoot)) {
                String normalizedCandidateRoot = downloadRoot.toString();
                for (LibraryTitle title : libraryService.listTitles()) {
                    if (normalizedCandidateRoot.equals(normalizeString(title.downloadRoot()))) {
                        return Optional.of(title);
                    }
                }
            }
        }

        if (titleName.isBlank()) {
            return Optional.empty();
        }

        for (LibraryTitle title : libraryService.listTitles()) {
            if (title == null) {
                continue;
            }
            if (titleName.equalsIgnoreCase(normalizeString(title.title()))
                && typeSlug.equals(LibraryNaming.normalizeTypeSlug(title.libraryTypeSlug()))) {
                return Optional.of(title);
            }
        }
        return Optional.empty();
    }

    private int compareTaskFreshness(Map<String, Object> left, Map<String, Object> right) {
        return taskTimestamp(left).compareTo(taskTimestamp(right));
    }

    private Instant taskTimestamp(Map<String, Object> task) {
        String updatedAt = normalizeString(task.get("updatedAt"), normalizeString(task.get("queuedAt"), Instant.EPOCH.toString()));
        try {
            return Instant.parse(updatedAt);
        } catch (Exception ignored) {
            return Instant.EPOCH;
        }
    }

    private void markTaskSuperseded(Map<String, Object> task, String winnerTaskId) {
        task.put("status", SUPERSEDED_STATUS);
        task.put("message", winnerTaskId == null || winnerTaskId.isBlank()
            ? "Superseded duplicate Raven download task."
            : "Superseded by Raven task " + winnerTaskId + ".");
        task.put("updatedAt", Instant.now().toString());
        task.put("details", buildTaskDetails(task));
    }

    private String restorableTaskKey(Map<String, Object> task) {
        String requestId = normalizeString(task.get("requestId"));
        if (!requestId.isBlank()) {
            return "request::" + requestId;
        }
        String providerAndUrl = activeBulkTaskKey(task);
        if (!providerAndUrl.isBlank()) {
            return "download::" + providerAndUrl;
        }
        String titleName = normalizeString(task.get("titleName"));
        return titleName.isBlank() ? "" : "title::" + titleName.toLowerCase(Locale.ROOT);
    }

    private boolean isRequestAlreadyActive(String requestId) {
        String normalized = normalizeString(requestId);
        if (normalized.isBlank()) {
            return false;
        }
        return tasks.values().stream().anyMatch((task) -> {
            String status = normalizeString(task.get("status")).toLowerCase(Locale.ROOT);
            return ("queued".equals(status) || "running".equals(status))
                && normalized.equals(normalizeString(task.get("requestId")));
        });
    }

    private void submitQueuedTask(String taskId, DownloadRequest request) {
        Map<String, Object> task = tasks.get(taskId);
        if (task == null) {
            return;
        }
        if (!task.containsKey("sortOrder")) {
            task.put("sortOrder", nextQueuedSortOrder());
        }
        PrioritizedTask prioritizedTask = new PrioritizedTask(
            taskId,
            priorityRank(request.priority()),
            taskSortOrder(task),
            queueSequence.getAndIncrement(),
            request,
            normalizeString(task.get("bulkRunId")),
            normalizeString(task.get("bulkBatchId")),
            () -> process(taskId, request),
            DownloadPipeline.conversionReady(task), task.containsKey("chapterRepair")
        );
        boolean owned = !normalizeString(task.get("bulkRunId")).isBlank() || task.containsKey("chapterRepair");
        String dispatchIdentity = normalizeString(normalizeMap(task.get("bulkRetryAttempt")).get("attemptId"), "initial");
        // Reserve before publishing the queue entry, including restored and initial owned downloads.
        if (owned && bulkTaskDispatches.putIfAbsent(taskId, dispatchIdentity) != null) return;
        queuedTasks.put(taskId, prioritizedTask);
        try { queueWorker.execute(prioritizedTask); }
        catch (RuntimeException error) {
            queuedTasks.remove(taskId, prioritizedTask);
            if (owned) bulkTaskDispatches.remove(taskId, dispatchIdentity);
            throw error;
        }
    }

    private TitleTaskScheduler createQueueWorker(int activeTitleDownloads) {
        int safeActiveTitleDownloads = RavenDownloadRuntimeSettings.normalizeActiveTitleDownloads(activeTitleDownloads);
        TitleTaskScheduler scheduler = new TitleTaskScheduler(safeActiveTitleDownloads);
        scheduler.resizePerType(configuredActiveTitleDownloadsPerType);
        return scheduler;
    }

    private void resizeQueueWorker(int requestedActiveTitleDownloads) {
        int nextActiveTitleDownloads = RavenDownloadRuntimeSettings.normalizeActiveTitleDownloads(requestedActiveTitleDownloads);
        TitleTaskScheduler worker = queueWorker;
        if (worker == null) {
            configuredActiveTitleDownloads = nextActiveTitleDownloads;
            queueWorker = createQueueWorker(nextActiveTitleDownloads);
            return;
        }
        worker.resize(nextActiveTitleDownloads);
        configuredActiveTitleDownloads = nextActiveTitleDownloads;
    }

    private java.util.concurrent.ExecutorService createPageDownloadWorker() {
        return Executors.newFixedThreadPool(PAGE_DOWNLOAD_WORKER_COUNT);
    }

    private int priorityRank(String value) {
        return switch (normalizePriorityLabel(value)) {
            case PRIORITY_HIGH -> 10;
            case PRIORITY_LOW -> 90;
            default -> 50;
        };
    }

    private String normalizePriorityLabel(String value) {
        String normalized = normalizeString(value).toLowerCase(Locale.ROOT);
        return switch (normalized) {
            case PRIORITY_HIGH -> PRIORITY_HIGH;
            case PRIORITY_LOW -> PRIORITY_LOW;
            default -> PRIORITY_NORMAL;
        };
    }

    private Map<String, Object> requireBulkRetryTask(String taskId) {
        Map<String, Object> task = tasks.get(taskId);
        if (task != null) return task;
        try {
            var records = brokerClient.listDownloadTasks();
            if (records != null && records.isArray()) {
                for (var node : records) {
                    if (!taskId.equals(node.path("taskId").asText())) continue;
                    Map<String, Object> restored = brokerClientPayloadToMap(node);
                    Map<String, Object> details = normalizeMap(restored.get("details"));
                    if (normalizeString(details.get("bulkRunId")).isBlank() && !details.containsKey("chapterRepair")) break;
                    for (String key : List.of("checkpointSequence", "bulkRunId", "bulkBatchId", "bulkPlanId", "bulkRetryAttempt", "networkWait", "networkInterruptions", "failureCode", "imageRepair", "verifiedDownloads", "chapterRepair", "completionProblems", "selectedMetadata", "selectedDownload", "priority", "sortOrder", "actualProgressAt", "stage", "pipeline", "completedAt")) {
                        if (!restored.containsKey(key) && details.containsKey(key)) restored.put(key, details.get(key));
                    }
                    Map<String, Object> stable = new ConcurrentHashMap<>();
                    restored.forEach((key, value) -> { if (value != null) stable.put(key, value); });
                    tasks.put(taskId, stable);
                    return stable;
                }
            }
        } catch (Exception error) {throw new IllegalStateException("Could not load a durable bulk-owned task for retry.", error);}
        return requireTask(taskId);
    }

    private Map<String, Object> requireTask(String taskId) {
        Map<String, Object> task = tasks.get(normalizeString(taskId));
        if (task == null) {
            throw new IllegalStateException("Raven task not found.");
        }
        return task;
    }

    private void ensureQueuedTaskMutable(String taskId, Map<String, Object> task) {
        String status = normalizeString(task.get("status")).toLowerCase(Locale.ROOT);
        if (!"queued".equals(status) || !queuedTasks.containsKey(taskId)) {
            throw new IllegalStateException("Only queued Raven tasks can be reordered or reprioritized.");
        }
    }

    private DownloadRequest requestFromTask(Map<String, Object> task) {
        return new DownloadRequest(
            String.valueOf(task.getOrDefault("titleName", "")),
            String.valueOf(task.getOrDefault("titleUrl", "")),
            String.valueOf(task.getOrDefault("requestType", "manga")),
            String.valueOf(task.getOrDefault("requestedBy", "scriptarr")),
            String.valueOf(task.getOrDefault("providerId", "")),
            String.valueOf(task.getOrDefault("requestId", "")),
            normalizeMap(task.get("selectedMetadata")),
            normalizeMap(task.get("selectedDownload")),
            String.valueOf(task.getOrDefault("replacementTitleId", "")),
            String.valueOf(task.getOrDefault("priority", PRIORITY_NORMAL))
        );
    }

    private void requeuePendingTask(String taskId, DownloadRequest request) {
        removeQueuedTaskEntry(taskId);
        submitQueuedTask(taskId, request);
    }

    private void removeQueuedTaskEntry(String taskId) {
        PrioritizedTask queuedTask = queuedTasks.remove(taskId);
        if (queuedTask != null && queueWorker.remove(queuedTask)) {
            // A truly removed queued execution may be safely reprioritized or restored after a failed removal.
            bulkTaskDispatches.remove(taskId);
        }
    }

    private boolean isCancellationRequested(String taskId) {
        Map<String, Object> task = tasks.get(normalizeString(taskId));
        String runId = task == null ? "" : normalizeString(task.get("bulkRunId"));
        return cancellationRequestedTaskIds.contains(normalizeString(taskId))
            || (!runId.isBlank() && bulkQueueCoordinator.isRunCancelled(runId));
    }

    private void throwIfCancelled(String taskId) {
        if (isCancellationRequested(taskId)) {
            throw new CancellationException("Cancelled by admin.");
        }
    }

    private void markTaskCancelled(String taskId) {
        Map<String, Object> task = tasks.get(taskId);
        if (task == null) {
            return;
        }
        update(taskId, "failed", "Cancelled by admin.", Math.max(0, Math.min(99, toInt(task.get("percent")))));
    }

    private long nextQueuedSortOrder() {
        return queueSortSequence.getAndIncrement();
    }

    private void rememberQueueSortOrder(long sortOrder) {
        queueSortSequence.updateAndGet((current) -> Math.max(current, sortOrder + 1));
    }

    private void rememberDownloadSpeed(String taskId, Path archivePath, Instant startedAt, Instant finishedAt) {
        Map<String, Object> task = tasks.get(taskId);
        if (task == null || archivePath == null || startedAt == null || finishedAt == null) {
            return;
        }
        try {
            long sizeBytes = Files.exists(archivePath) ? Files.size(archivePath) : 0L;
            long durationMillis = Math.max(1L, Duration.between(startedAt, finishedAt).toMillis());
            long bytesPerSecond = Math.max(0L, Math.round((sizeBytes * 1000d) / durationMillis));
            task.put("downloadSpeedBytesPerSecond", bytesPerSecond);
        } catch (IOException ignored) {
            task.put("downloadSpeedBytesPerSecond", 0L);
        }
    }

    private long taskSortOrder(Map<String, Object> task) {
        return normalizeSortOrder(task == null ? null : task.get("sortOrder"), Long.MAX_VALUE);
    }

    private long normalizeSortOrder(Object value, long fallback) {
        if (value instanceof Number number) {
            return number.longValue();
        }
        String normalized = normalizeString(value);
        if (normalized.isBlank()) {
            return fallback;
        }
        try {
            return Long.parseLong(normalized);
        } catch (NumberFormatException ignored) {
            return fallback;
        }
    }

    private int toInt(Object value) {
        if (value instanceof Number number) {
            return number.intValue();
        }
        try {
            return Integer.parseInt(normalizeString(value, "0"));
        } catch (NumberFormatException ignored) {
            return 0;
        }
    }

    private long toLong(Object value) {
        if (value instanceof Number number) {
            return number.longValue();
        }
        try {
            return Long.parseLong(normalizeString(value, "0"));
        } catch (NumberFormatException ignored) {
            return 0L;
        }
    }

    private Map<String, Object> normalizeMap(Object value) {
        if (value instanceof Map<?, ?> map) {
            Map<String, Object> normalized = new LinkedHashMap<>();
            map.forEach((key, entryValue) -> normalized.put(String.valueOf(key), entryValue));
            return normalized;
        }
        return Map.of();
    }

    private List<String> objectToStringList(Object value) {
        if (value instanceof List<?> list) {
            return list.stream()
                .map(this::normalizeString)
                .filter((entry) -> !entry.isBlank())
                .toList();
        }
        return List.of();
    }

    private List<String> mergeDisplayStrings(List<String>... values) {
        Map<String, String> merged = new LinkedHashMap<>();
        for (List<String> entries : values) {
            if (entries == null) {
                continue;
            }
            for (String entry : entries) {
                String normalized = normalizeString(entry);
                if (normalized.isBlank()) {
                    continue;
                }
                merged.putIfAbsent(normalized.toLowerCase(Locale.ROOT), normalized);
            }
        }
        return List.copyOf(merged.values());
    }

    private String normalizeString(Object value, String fallback) {
        String normalized = normalizeString(value);
        return normalized.isBlank() ? fallback : normalized;
    }

    private String normalizeString(Object value) {
        return value == null ? "" : String.valueOf(value).trim();
    }

    private String resolveTaskStartedAt(Map<String, Object> task) {
        String startedAt = normalizeString(task.get("startedAt"));
        if (startedAt.isBlank()) {
            return null;
        }
        return startedAt;
    }

    private String firstNonBlank(String... values) {
        for (String value : values) {
            if (value != null && !value.isBlank()) {
                return value.trim();
            }
        }
        return "";
    }

    private String stringValue(Object value) {
        return normalizeString(value);
    }

    private Path resolveChapterStageRoot(Path titleRoot, String archiveName) {
        String stageFolder = LibraryNaming.slugifySegment(archiveName.replaceFirst("\\.[^.]+$", ""));
        return titleRoot.resolve(".scriptarr-stage").resolve(stageFolder);
    }

    private PageDownloadResult awaitDownloadedPage(Future<PageDownloadResult> download) throws IOException, InterruptedException {
        try {
            return download.get(PAGE_DOWNLOAD_TIMEOUT.toMillis(), TimeUnit.MILLISECONDS);
        } catch (TimeoutException error) {
            download.cancel(true);
            throw new IOException("Page download timed out after " + PAGE_DOWNLOAD_TIMEOUT.toSeconds() + " seconds.", error);
        } catch (InterruptedException error) {
            download.cancel(true);
            throw error;
        } catch (CancellationException error) {
            throw new IOException("Page download was cancelled.", error);
        } catch (ExecutionException error) {
            Throwable cause = error.getCause();
            if (cause instanceof IOException ioException) {
                throw ioException;
            }
            if (cause instanceof InterruptedException interruptedException) {
                throw interruptedException;
            }
            throw new IOException(cause == null ? error.getMessage() : cause.getMessage(), cause == null ? error : cause);
        }
    }

    private List<PageDownloadResult> awaitDownloadedPages(List<Future<PageDownloadResult>> downloads) throws IOException, InterruptedException {
        List<PageDownloadResult> pages = new ArrayList<>();
        try {
            for (Future<PageDownloadResult> download : downloads) {
                pages.add(awaitDownloadedPage(download));
            }
            return pages;
        } catch (InterruptedException error) {
            cancelPageDownloads(downloads);
            throw error;
        } catch (IOException | RuntimeException error) {
            cancelPageDownloads(downloads);
            throw error;
        }
    }

    private void cancelPageDownloads(List<Future<PageDownloadResult>> downloads) {
        for (Future<PageDownloadResult> download : downloads) {
            if (download != null && !download.isDone()) {
                download.cancel(true);
            }
        }
    }

    private String chapterQualityStatus(int expectedPages, int missingPages, int downloadedPages) {
        if (downloadedPages <= 0) {
            return "missing_content";
        }
        if (missingPages <= 0) {
            return "clean";
        }
        double missingRatio = expectedPages <= 0 ? 1.0d : missingPages / (double) expectedPages;
        if (missingPages >= MISSING_CONTENT_PAGE_THRESHOLD || missingRatio >= MISSING_CONTENT_RATIO) {
            return "missing_content";
        }
        if (missingPages <= MAX_PARTIAL_MISSING_PAGES && missingRatio <= MAX_PARTIAL_MISSING_RATIO) {
            return "possible_missing_page";
        }
        return "missing_content";
    }

    private byte[] placeholderImageBytes(String titleName, String chapterNumber, int pageNumber, String extension) throws IOException {
        BufferedImage image = new BufferedImage(1200, 1800, BufferedImage.TYPE_INT_RGB);
        Graphics2D graphics = image.createGraphics();
        try {
            graphics.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON);
            graphics.setColor(new Color(13, 17, 19));
            graphics.fillRect(0, 0, image.getWidth(), image.getHeight());
            graphics.setColor(new Color(255, 165, 54));
            graphics.setFont(new Font(Font.SANS_SERIF, Font.BOLD, 58));
            drawCenteredText(graphics, "Possible missing page", image.getWidth(), 700);
            graphics.setColor(new Color(235, 244, 246));
            graphics.setFont(new Font(Font.SANS_SERIF, Font.PLAIN, 34));
            drawCenteredText(graphics, "Generated by Scriptarr", image.getWidth(), 780);
            drawCenteredText(graphics, normalizeString(titleName, "Untitled"), image.getWidth(), 900);
            drawCenteredText(graphics, "Chapter " + chapterNumber + " - page " + Math.max(1, pageNumber), image.getWidth(), 960);
        } finally {
            graphics.dispose();
        }
        String format = normalizeString(extension).equalsIgnoreCase(".png") ? "png" : "jpeg";
        try (ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            ImageIO.write(image, format, output);
            return output.toByteArray();
        }
    }

    private void drawCenteredText(Graphics2D graphics, String text, int width, int y) {
        FontMetrics metrics = graphics.getFontMetrics();
        int x = Math.max(40, (width - metrics.stringWidth(text)) / 2);
        graphics.drawString(text, x, y);
    }

    private void deleteDirectoryQuietly(Path folder) {
        if (folder == null || !Files.exists(folder)) {
            return;
        }
        try (var walk = Files.walk(folder)) {
            walk.sorted(Comparator.reverseOrder()).forEach((path) -> {
                try {
                    Files.deleteIfExists(path);
                } catch (IOException ignored) {
                }
            });
        } catch (IOException ignored) {
        }
    }

    private boolean hasArchiveFiles(Path folder) {
        if (folder == null || !Files.exists(folder) || !Files.isDirectory(folder)) {
            return false;
        }
        try (var files = Files.list(folder)) {
            return files.anyMatch((path) ->
                Files.isRegularFile(path)
                    && path.getFileName().toString().toLowerCase(Locale.ROOT).endsWith(".cbz")
            );
        } catch (IOException ignored) {
            return false;
        }
    }

    private int countManagedTitleFolders(String stateFolder) {
        Path root = logger.getDownloadsRoot().resolve(stateFolder);
        if (!Files.exists(root) || !Files.isDirectory(root)) {
            return 0;
        }
        try (var typeFolders = Files.list(root).filter(Files::isDirectory)) {
            return typeFolders
                .mapToInt((typeFolder) -> {
                    try (var titles = Files.list(typeFolder).filter(Files::isDirectory)) {
                        return (int) titles.count();
                    } catch (IOException ignored) {
                        return 0;
                    }
                })
                .sum();
        } catch (IOException ignored) {
            return 0;
        }
    }

    private static final class SourceImageNotFoundException extends IOException {
        private SourceImageNotFoundException(String imageUrl) {
            super("Source image returned 404 for " + imageUrl + ".");
        }
    }

    private static final class PrioritizedTask implements TitleTaskScheduler.Task {
        private final String taskId;
        private final int priorityRank;
        private final long sortOrder;
        private final long sequence;
        private final DownloadRequest request;
        private final String runId;
        private final String batchId;
        private final Runnable delegate;
        private final boolean conversionReady;
        private final boolean chapterRepair;

        private PrioritizedTask(
            String taskId,
            int priorityRank,
            long sortOrder,
            long sequence,
            DownloadRequest request,
            String runId,
            String batchId,
            Runnable delegate,
            boolean conversionReady, boolean chapterRepair
        ) {
            this.taskId = taskId;
            this.priorityRank = priorityRank;
            this.sortOrder = sortOrder;
            this.sequence = sequence;
            this.request = request;
            this.runId = runId;
            this.batchId = batchId;
            this.delegate = delegate;
            this.conversionReady = conversionReady;
            this.chapterRepair = chapterRepair;
        }

        @Override
        public void run() {
            delegate.run();
        }

        @Override
        public int compareTo(TitleTaskScheduler.Task value) {
            PrioritizedTask other = (PrioritizedTask) value;
            int priorityComparison = Integer.compare(this.priorityRank, other.priorityRank);
            if (priorityComparison != 0) {
                return priorityComparison;
            }
            int sortComparison = Long.compare(this.sortOrder, other.sortOrder);
            if (sortComparison != 0) {
                return sortComparison;
            }
            return Long.compare(this.sequence, other.sequence);
        }

        @Override public String taskId() { return taskId; }
        @Override public int priority() { return priorityRank; }
        @Override public boolean conversionReady() { return conversionReady; }
        @Override public boolean chapterRepair() { return chapterRepair; }
        @Override public String runId() { return runId; }
        @Override public String batchId() { return batchId; }
        @Override public String type() { return LibraryNaming.normalizeTypeSlug(request.requestType()); }
    }

    private Map<String, Object> brokerClientPayloadToMap(com.fasterxml.jackson.databind.JsonNode node) {
        if (node == null || node.isMissingNode() || node.isNull() || !node.isObject()) {
            return Map.of();
        }
        return brokerClientPayloadToMapObject(node);
    }

    private Map<String, Object> brokerClientPayloadToMapObject(com.fasterxml.jackson.databind.JsonNode node) {
        Map<String, Object> output = new LinkedHashMap<>();
        node.fields().forEachRemaining((entry) -> output.put(entry.getKey(), brokerClientValue(entry.getValue())));
        return output;
    }

    private Object brokerClientValue(com.fasterxml.jackson.databind.JsonNode node) {
        if (node == null || node.isNull() || node.isMissingNode()) {
            return null;
        }
        if (node.isObject()) {
            return brokerClientPayloadToMapObject(node);
        }
        if (node.isArray()) {
            List<Object> values = new ArrayList<>();
            node.forEach((child) -> values.add(brokerClientValue(child)));
            return values;
        }
        if (node.isIntegralNumber()) {
            return node.asLong();
        }
        if (node.isFloatingPointNumber()) {
            return node.asDouble();
        }
        if (node.isBoolean()) {
            return node.asBoolean();
        }
        return node.asText("");
    }

    private boolean isTaskAlreadyActive(String activeKey, String titleName) {
        return tasks.values().stream().anyMatch((task) -> {
            String status = String.valueOf(task.getOrDefault("status", "")).trim().toLowerCase(Locale.ROOT);
            if (!"queued".equals(status) && !"running".equals(status)) {
                return false;
            }
            String taskKey = activeBulkTaskKey(task);
            if (!taskKey.isBlank() && taskKey.equals(activeKey)) {
                return true;
            }
            return normalizeString(task.get("titleName")).equalsIgnoreCase(titleName);
        });
    }

    private String activeBulkTaskKey(Map<String, ?> task) {
        String providerId = normalizeString(task.get("providerId"));
        String titleUrl = normalizeString(task.get("titleUrl"));
        if (providerId.isBlank() && titleUrl.isBlank()) {
            return "";
        }
        return providerId.toLowerCase(Locale.ROOT) + "::" + titleUrl;
    }

    private record PageDownloadResult(
        int pageNumber,
        Path path,
        String imageUrl,
        boolean success,
        String failureReason
    ) {
        private static PageDownloadResult success(int pageNumber, Path path, String imageUrl) {
            return new PageDownloadResult(pageNumber, path, imageUrl, true, "");
        }

        private static PageDownloadResult failure(int pageNumber, Path path, String imageUrl, String reason) {
            return new PageDownloadResult(pageNumber, path, imageUrl, false, reason == null ? "" : reason);
        }
    }

    /** Source download outcome including any retained missing-page evidence. */
    record ChapterDownloadResult(
        String chapterNumber,
        Map<String, String> chapter,
        Path archivePath,
        int expectedPageCount,
        int missingPageCount,
        List<Integer> missingPages,
        List<String> qualityNotes,
        String qualityStatus,
        String message,
        boolean retained
    ) {
        /** Construct a result from the current page lookup, without a previous missing-page receipt. */
        ChapterDownloadResult(String number, Map<String, String> source, Path path, int expected, int count,
                              List<Integer> missing, List<String> notes, String quality, String summary) {
            this(number, source, path, expected, count, missing, notes, quality, summary, false);
        }

        private static ChapterDownloadResult clean(
            Map<String, String> chapter,
            String chapterNumber,
            Path archivePath,
            int expectedPageCount,
            String message
        ) {
            return new ChapterDownloadResult(chapterNumber, new LinkedHashMap<>(chapter), archivePath, expectedPageCount, 0, List.of(), List.of(), "clean", message);
        }

        private static ChapterDownloadResult missing(Map<String, String> chapter, String chapterNumber, int expectedPageCount, String note) {
            return missing(chapter, chapterNumber, expectedPageCount, note, List.of(), List.of(note));
        }

        private static ChapterDownloadResult missing(
            Map<String, String> chapter,
            String chapterNumber,
            int expectedPageCount,
            String note,
            List<Integer> missingPages,
            List<String> qualityNotes
        ) {
            return new ChapterDownloadResult(
                chapterNumber,
                new LinkedHashMap<>(chapter),
                null,
                expectedPageCount,
                Math.max(missingPages == null ? 0 : missingPages.size(), expectedPageCount),
                missingPages == null ? List.of() : List.copyOf(missingPages),
                qualityNotes == null ? List.of() : List.copyOf(qualityNotes),
                "missing_content",
                "Marked chapter " + chapterNumber + " as missing content."
            );
        }
    }
}
