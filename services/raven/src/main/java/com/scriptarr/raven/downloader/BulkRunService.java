package com.scriptarr.raven.downloader;

import com.fasterxml.jackson.databind.JsonNode;
import com.scriptarr.raven.settings.RavenBrokerClient;
import com.scriptarr.raven.support.ScriptarrLogger;
import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Service;

import java.time.Duration;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Durable owner-only bulk downloadall run orchestration for Raven.
 */
@Service
public class BulkRunService {
    private static final String OWNER_SERVICE = "scriptarr-raven";
    private static final String RUN_JOB_KIND = "raven-bulk-downloadall";
    private static final String PROVIDER_ID = "weebcentral";
    private static final String STATUS_QUEUED = "queued";
    private static final String STATUS_RUNNING = "running";
    private static final String STATUS_PAUSED = "paused";
    private static final String STATUS_COMPLETED = "completed";
    private static final String STATUS_FAILED = "failed";
    private static final String STATUS_CANCELLED = "cancelled";
    private static final int MAX_TITLE_ATTEMPTS = 3;
    private static final int DEFAULT_BATCHES_PER_APPROVAL = 1;
    private static final int MAX_BATCHES_PER_APPROVAL = 25;
    private static final Duration POLL_DELAY = Duration.ofSeconds(2);
    private static final Duration TITLE_PROGRESS_TIMEOUT = Duration.ofMinutes(45);
    private static final Duration RETRY_WIND_DOWN_TIMEOUT = Duration.ofMinutes(2);
    private static final List<String> BULK_TYPES = List.of("Manga", "Manhwa", "Manhua", "OEL");
    private static final List<String> TITLE_GROUPS = List.of(
        "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M",
        "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z"
    );

    private final DownloaderService downloaderService;
    private final RavenBrokerClient brokerClient;
    private final ScriptarrLogger logger;
    private final BulkRunGateway gateway;
    private final Clock clock;
    private final Duration pollDelay;
    private final ScheduledExecutorService recoveryWorker = Executors.newSingleThreadScheduledExecutor((runnable) -> {
        Thread thread = new Thread(runnable, "raven-bulk-recovery");
        thread.setDaemon(true);
        return thread;
    });
    private final AtomicBoolean recoveryStarted = new AtomicBoolean();
    private final ExecutorService worker = Executors.newSingleThreadExecutor((runnable) -> {
        Thread thread = new Thread(runnable, "raven-bulk-downloadall-runner");
        thread.setDaemon(true);
        return thread;
    });
    private final Set<String> activeRunIds = ConcurrentHashMap.newKeySet();
    private final Set<String> cancelledRunIds = ConcurrentHashMap.newKeySet();
    private final Set<String> pendingRunIds = ConcurrentHashMap.newKeySet();

    /**
     * Create the durable Raven bulk-run orchestrator.
     *
     * @param downloaderService existing Raven download queue service
     * @param brokerClient Sage-backed broker client for durable jobs
     * @param logger shared Raven logger
     */
    @Autowired
    public BulkRunService(DownloaderService downloaderService, RavenBrokerClient brokerClient, ScriptarrLogger logger) {
        this(downloaderService, brokerClient, logger, downloaderService.bulkRunGateway(), Clock.systemUTC(), POLL_DELAY);
    }

    /**
     * Supply deterministic time and a bulk gateway for isolated orchestration tests.
     *
     * @param downloaderService title retry and cancellation controls
     * @param brokerClient durable job storage
     * @param logger service logger
     * @param gateway durable discovery and ownership boundary
     * @param clock progress clock
     * @param pollDelay delay between title polls
     */
    BulkRunService(DownloaderService downloaderService, RavenBrokerClient brokerClient, ScriptarrLogger logger,
                   BulkRunGateway gateway, Clock clock, Duration pollDelay) {
        this.downloaderService = downloaderService;
        this.brokerClient = brokerClient;
        this.logger = logger;
        this.gateway = gateway;
        this.clock = clock;
        this.pollDelay = pollDelay;
    }

    /**
     * Create a durable bulk run and optionally start it immediately.
     *
     * @param body caller payload with type, titlegroup, requestedBy, and optional start
     * @return durable run status payload
     */
    public synchronized Map<String, Object> createRun(Map<String, Object> body) {
        Map<String, Object> request = body == null ? Map.of() : body;
        String requestedBy = firstNonBlank(stringValue(request.get("requestedBy")), "scriptarr-portal");
        String typeFilter = firstNonBlank(stringValue(request.get("type")), "all");
        String groupFilter = firstNonBlank(
            stringValue(request.get("titlegroup")),
            stringValue(request.get("titleGroup")),
            stringValue(request.get("group")),
            stringValue(request.get("titlePrefix")),
            "all"
        );
        List<String> types = resolveTypes(typeFilter);
        List<String> groups = resolveTitleGroups(groupFilter);
        boolean nsfw = booleanValue(request.get("nsfw"));
        boolean autoAdvance = Boolean.TRUE.equals(request.get("autoAdvance"));
        if (autoAdvance && (nsfw || !"all".equalsIgnoreCase(typeFilter) || !"all".equalsIgnoreCase(groupFilter))) {
            throw new IllegalArgumentException("autoAdvance requires type all, titlegroup all, and nsfw false.");
        }
        int batchesPerApproval = resolveBatchesPerApproval(request.get("batchesPerApproval"), request.get("groupsize"));
        if (request.containsKey("titleLimit") && request.get("titleLimit") == null) throw new IllegalArgumentException("titleLimit must be a positive integer.");
        int titleLimit = BulkTitleLimit.parse(request.get("titleLimit"));
        if (autoAdvance && batchesPerApproval != 4) throw new IllegalArgumentException("autoAdvance requires a four-type letter window (groupsize 4).");
        String requestId = BulkRunIdentity.requestId(request.get("requestId"));
        String fingerprint = BulkRunIdentity.fingerprint(normalizeRunTypeFilter(typeFilter), normalizeRunGroupFilter(groupFilter),
            nsfw, batchesPerApproval, requestedBy);
        if (autoAdvance) fingerprint = BulkRunIdentity.digest(List.of(fingerprint, "autoAdvance:true"));
        if (titleLimit > 0) fingerprint = BulkRunIdentity.digest(List.of(fingerprint, "titleLimit:" + titleLimit));
        String runId = BulkRunIdentity.runId(requestId);
        String now = now();
        Map<String, Object> existing = findRun(runId);
        if (existing != null) {
            if (!fingerprint.equals(stringValue(normalizeMap(existing.get("payload")).get("fingerprint")))) {
                throw new BulkRunConflictException("requestId was already used for different downloadall options or owner.");
            }
            repairManifest(existing);
            return status(runId);
        }

        Map<String, Object> runPayload = new LinkedHashMap<>();
        runPayload.put("providerId", PROVIDER_ID);
        runPayload.put("type", normalizeRunTypeFilter(typeFilter));
        runPayload.put("titlegroup", normalizeRunGroupFilter(groupFilter));
        runPayload.put("nsfw", nsfw);
        runPayload.put("autoAdvance", autoAdvance);
        runPayload.put("batchCount", groups.size() * types.size());
        runPayload.put("batchesPerApproval", batchesPerApproval);
        if ("all".equalsIgnoreCase(typeFilter)) runPayload.put("schedulingPolicy", "per-type-v2");
        if (titleLimit > 0) runPayload.put("titleLimit", titleLimit);
        runPayload.put("requestId", requestId);
        runPayload.put("fingerprint", fingerprint);
        runPayload.put("schemaVersion", 2);
        runPayload.put("startRequested", !Boolean.FALSE.equals(request.get("start")));
        runPayload.put("manifestComplete", false);
        runPayload.put("approvalId", newApprovalId());
        runPayload.put("approvalGeneration", 0);
        runPayload.put("approvalBatchCount", 0);
        runPayload.put("decisionReceipts", Map.of());

        Map<String, Object> job = new LinkedHashMap<>();
        job.put("jobId", runId);
        job.put("kind", RUN_JOB_KIND);
        job.put("ownerService", OWNER_SERVICE);
        job.put("status", STATUS_QUEUED);
        job.put("label", "Raven mega downloadall");
        job.put("requestedBy", requestedBy);
        job.put("payload", runPayload);
        job.put("result", emptyRunSummary(groups.size() * types.size()));
        job.put("createdAt", now);
        job.put("startedAt", null);
        job.put("finishedAt", null);
        job.put("updatedAt", now);
        putJob(runId, job);

        repairManifest(job);

        if (Boolean.FALSE.equals(request.get("start"))) {
            return status(runId);
        }
        return startRun(runId);
    }

    /**
     * Start a queued durable bulk run.
     *
     * @param runId durable bulk run id
     * @return durable run status payload
     */
    public synchronized Map<String, Object> startRun(String runId) {
        Map<String, Object> job = requireRun(runId);
        if (STATUS_PAUSED.equals(stringValue(job.get("status")))) {
            return resumeRun(runId);
        }
        if (isRunTerminal(stringValue(job.get("status")))) {
            return status(runId);
        }
        Map<String, Object> payload = new LinkedHashMap<>(normalizeMap(job.get("payload")));
        payload.put("startRequested", true);
        approveStorageResume();
        job.put("payload", payload);
        putJob(runId, job);
        repairManifest(job);
        tryScheduleRunWorker(runId);
        return status(runId);
    }

    /**
     * Resume or continue a non-terminal durable bulk run.
     *
     * @param runId durable bulk run id
     * @return durable run status payload
     */
    public synchronized Map<String, Object> resumeRun(String runId) {
        return decide(runId, "continue", "", "", false);
    }

    /**
     * Continue one captured approval window, idempotently across HTTP retries.
     *
     * @param runId durable run id
     * @param expectedApprovalId captured state token
     * @param requestId stable caller decision id
     * @return stable accepted receipt, or the full snapshot for legacy callers
     */
    public synchronized Map<String, Object> resumeRun(String runId, String expectedApprovalId, String requestId) {
        return decide(runId, "continue", expectedApprovalId, requestId, !stringValue(expectedApprovalId).isBlank());
    }

    /** Continue healthy owned work while retaining explicitly held failed source titles.
     * @param runId parent @param approval current token @param requestId stable decision
     * @param taskIds requested holds @param reason owner explanation @return replay-safe receipt */
    public synchronized Map<String,Object> resumeRun(String runId, String approval, String requestId, Object taskIds, String reason) {
        Map<String,Object> options = BulkTaskDeferrals.options(taskIds, reason);
        if (!options.isEmpty() && (stringValue(approval).isBlank() || stringValue(requestId).isBlank())) throw new IllegalArgumentException("Deferral requires approvalId and requestId.");
        return decide(runId, "continue", approval, requestId, !stringValue(approval).isBlank(), options);
    }

    private List<Map<String,Object>> ownedSnapshots(String runId) {
        List<Map<String,Object>> rows = new ArrayList<>();
        for (Map<String,Object> batch : loadBatchTasks(runId)) rows.addAll(gateway.ownedTasks(runId, stringValue(batch.get("taskId"))));
        return rows;
    }

    /**
     * Reconsider terminal metadata skips in a captured pause without starting downloads.
     * @param runId durable run identity
     * @param expectedApprovalId current paused approval window
     * @param decisionRequestId stable idempotency key
     * @return durable recheck receipt
     */
    public synchronized Map<String, Object> recheckMetadata(String runId, String expectedApprovalId, String decisionRequestId) {
        runId = normalizeRunId(runId);
        Map<String, Object> job = requireRun(runId);
        Map<String, Object> payload = new LinkedHashMap<>(normalizeMap(job.get("payload")));
        String requestId = BulkRunIdentity.requestId(decisionRequestId);
        if (requestId.isBlank() || stringValue(expectedApprovalId).isBlank()) throw new IllegalArgumentException("requestId and approvalId are required.");
        Map<String, Object> receipts = new LinkedHashMap<>(normalizeMap(payload.get("metadataRechecks")));
        Map<String, Object> prior = normalizeMap(receipts.get(requestId));
        if (!prior.isEmpty()) {
            if (!expectedApprovalId.equals(prior.get("approvalId"))) throw new BulkRunConflictException("Recheck request belongs to another approval window.");
            return new LinkedHashMap<>(normalizeMap(prior.get("response")));
        }
        if (!STATUS_PAUSED.equals(job.get("status")) || activeRunIds.contains(runId) || !expectedApprovalId.equals(approvalId(job))) {
            throw new BulkRunConflictException("Metadata recheck requires the current idle paused approval window.");
        }
        Map<String, Object> pending = normalizeMap(payload.get("metadataRecheckPending"));
        if (!pending.isEmpty() && !requestId.equals(pending.get("requestId"))) throw new BulkRunConflictException("Another metadata recheck needs reconciliation.");
        if (pending.isEmpty()) {
            List<String> selected = new ArrayList<>();
            for (Map<String, Object> task : loadAllTasks(runId)) {
                Map<String, Object> plan = normalizeMap(task.get("payload"));
                String category = stringValue(normalizeMap(task.get("result")).get("category"));
                if ("bulk-title-plan".equals(plan.get("kind")) && Set.of("noMetadata", "ambiguous").contains(category)
                    && !plan.containsKey("request")) selected.add(stringValue(task.get("taskId")));
            }
            payload.put("metadataRecheckPending", Map.of("requestId", requestId, "approvalId", expectedApprovalId,
                "planIds", selected, "startedAt", now()));
            job.put("payload", payload); putJob(runId, job);
        }
        repairMetadataRecheck(job);
        Map<String, Object> receipt = normalizeMap(normalizeMap(normalizeMap(job.get("payload")).get("metadataRechecks")).get(requestId));
        return new LinkedHashMap<>(normalizeMap(receipt.get("response")));
    }

    /**
     * Load durable plans independently of local terminal task history.
     * @param runId durable run identity
     * @return all persisted child task records
     */
    private List<Map<String, Object>> loadAllTasks(String runId) {
        try {
            JsonNode rows = brokerClient.listJobTasks(runId, "");
            if (rows == null || !rows.isArray()) throw new IllegalStateException("Bulk task records are unavailable.");
            List<Map<String, Object>> tasks = new ArrayList<>(); rows.forEach(row -> tasks.add(jsonToMap(row))); return tasks;
        } catch (Exception error) {
            if (error instanceof InterruptedException) Thread.currentThread().interrupt();
            throw new IllegalStateException("Metadata recheck could not load durable plans.", error);
        }
    }

    /**
     * Complete the recorded recheck intent while preserving accepted work and the pause.
     * @param job mutable durable run snapshot to reconcile
     */
    private void repairMetadataRecheck(Map<String, Object> job) {
        Map<String, Object> payload = new LinkedHashMap<>(normalizeMap(job.get("payload")));
        Map<String, Object> pending = normalizeMap(payload.get("metadataRecheckPending"));
        if (pending.isEmpty()) return;
        String runId = stringValue(job.get("jobId")), requestId = stringValue(pending.get("requestId"));
        if (!STATUS_PAUSED.equals(job.get("status")) || !approvalId(job).equals(pending.get("approvalId"))) {
            throw new BulkRunConflictException("Metadata recheck state changed before reconciliation.");
        }
        List<?> ids = pending.get("planIds") instanceof List<?> list ? list : List.of();
        List<Map<String, Object>> tasks = loadAllTasks(runId);
        Map<String, List<String>> parentPlans = new LinkedHashMap<>();
        for (Object id : ids) {
            Map<String, Object> plan = tasks.stream().filter(row -> id.equals(row.get("taskId"))).findFirst()
                .orElseThrow(() -> new IllegalStateException("A captured metadata plan is missing."));
            String batchId = stringValue(normalizeMap(plan.get("payload")).get("batchId"));
            Map<String, Object> batch = tasks.stream().filter(row -> batchId.equals(row.get("taskId")) && "bulk-batch".equals(row.get("taskKey"))).findFirst()
                .orElseThrow(() -> new IllegalStateException("A metadata plan has no durable parent batch."));
            if (STATUS_CANCELLED.equals(batch.get("status"))) throw new BulkRunConflictException("Cancelled batches cannot be reopened by metadata repair.");
            parentPlans.computeIfAbsent(batchId, key -> new ArrayList<>()).add(stringValue(id));
        }
        for (Object id : ids) {
            Map<String, Object> task = tasks.stream().filter(row -> id.equals(row.get("taskId"))).findFirst()
                .orElseThrow(() -> new IllegalStateException("A captured metadata plan is missing."));
            Map<String, Object> plan = new LinkedHashMap<>(normalizeMap(task.get("payload")));
            Map<String, Object> history = new LinkedHashMap<>(normalizeMap(plan.get("metadataRecheckHistory")));
            if (history.containsKey(requestId)) continue;
            Map<String, Object> result = normalizeMap(task.get("result"));
            if (!"bulk-title-plan".equals(plan.get("kind")) || plan.containsKey("request")
                || !Set.of("noMetadata", "ambiguous").contains(stringValue(result.get("category")))) {
                throw new BulkRunConflictException("A captured metadata plan now owns different work.");
            }
            history.put(requestId, Map.of("status", stringValue(task.get("status")), "result", result, "recheckedAt", now()));
            plan.put("metadataRecheckHistory", history); plan.put("metadataPolicy", "provider-first-source-fallback-v1");
            task.put("payload", plan); task.put("result", Map.of("category", "unresolved", "reason", "Metadata policy recheck requested."));
            task.put("status", "planned"); task.put("finishedAt", null); task.put("updatedAt", now());
            putBatchTask(runId, task);
        }
        for (Map.Entry<String, List<String>> entry : parentPlans.entrySet()) {
            Map<String, Object> batch = tasks.stream().filter(row -> entry.getKey().equals(row.get("taskId"))).findFirst().orElseThrow();
            Map<String, Object> batchPayload = new LinkedHashMap<>(normalizeMap(batch.get("payload")));
            Map<String, Object> history = new LinkedHashMap<>(normalizeMap(batchPayload.get("metadataRecheckHistory")));
            if (history.containsKey(requestId)) continue;
            Map<String, Object> previous = normalizeMap(batch.get("result"));
            history.put(requestId, Map.of("status", stringValue(batch.get("status")), "result", previous,
                "finishedAt", stringValue(batch.get("finishedAt")), "recheckedAt", now()));
            batchPayload.put("metadataRecheckHistory", history);
            Map<String, Object> result = new LinkedHashMap<>(previous);
            Set<String> unresolved = new LinkedHashSet<>(stringList(previous.get("unresolvedPlanIds")));
            unresolved.addAll(entry.getValue()); result.put("unresolvedPlanIds", List.copyOf(unresolved));
            batch.put("payload", batchPayload); batch.put("result", result); batch.put("status", STATUS_PAUSED);
            batch.put("percent", 0); batch.put("finishedAt", null); batch.put("updatedAt", now());
            batch.put("message", "Metadata skips prepared for rechecking; waiting for owner continuation.");
            putBatchTask(runId, batch);
        }
        Map<String, Object> response = Map.of("runId", runId, "status", "paused", "recheckedPlanIds", ids,
            "requestId", requestId, "approvalId", pending.get("approvalId"), "started", false);
        Map<String, Object> receipts = new LinkedHashMap<>(normalizeMap(payload.get("metadataRechecks")));
        receipts.put(requestId, Map.of("approvalId", pending.get("approvalId"), "response", response));
        payload.put("metadataRechecks", receipts); payload.remove("metadataRecheckPending");
        job.put("payload", payload); job.put("updatedAt", now()); putJob(runId, job);
    }

    /**
     * Load a deterministic durable bulk-run status response.
     *
     * @param runId durable bulk run id
     * @return durable run status payload
     */
    public Map<String, Object> status(String runId) {
        String normalizedRunId = normalizeRunId(runId);
        Map<String, Object> job = requireRun(normalizedRunId);
        List<Map<String, Object>> batches = loadBatchTasks(normalizedRunId);
        Map<String, Object> response = new LinkedHashMap<>();
        response.put("runId", normalizedRunId);
        response.put("status", stringValue(job.get("status")));
        response.put("message", stringValue(job.get("message")));
        response.put("requestedBy", stringValue(job.get("requestedBy")));
        response.put("active", activeRunIds.contains(normalizedRunId));
        response.put("supportsAdmissionPause", true);
        response.put("filters", publicFilters(job));
        response.put("schedulingPolicy", stringValue(normalizeMap(job.get("payload")).get("schedulingPolicy")));
        response.put("approvalId", approvalId(job));
        response.put("requiresApproval", STATUS_PAUSED.equals(job.get("status")) && !normalizeMap(job.get("payload")).containsKey("networkRecovery"));
        response.put("summaryRevision", toInt(normalizeMap(job.get("payload")).get("summaryRevision"), 0));
        response.put("summaryUpdatedAt", stringValue(normalizeMap(job.get("payload")).get("summaryUpdatedAt")));
        response.put("metadataRecheckPending", normalizeMap(normalizeMap(job.get("payload")).get("metadataRecheckPending")));
        response.put("recoveryReady", restoreReady());
        response.put("recoveryError", restoreFailure());
        Map<String, Object> summary = buildRunSummary(batches);
        response.put("summary", summary);
        response.put("counts", summary);
        response.put("currentBatch", currentBatchPayload(batches));
        response.put("batches", batches.stream().map(this::batchStatusPayload).toList());
        Map<String, Object> typeCounts = new LinkedHashMap<>();
        for (String type : BULK_TYPES) {
            List<Map<String, Object>> typed = batches.stream()
                .filter(batch -> type.equals(stringValue(normalizeMap(batch.get("payload")).get("type")))).toList();
            Map<String, Object> counts = buildRunSummary(typed);
            typeCounts.put(type, Map.of("active", counts.get("runningTitleTaskCount"),
                "queued", counts.get("queuedTitleTaskCount"), "completed", counts.get("completedTitleTaskCount")));
        }
        response.put("typeCounts", typeCounts);
        response.put("createdAt", stringValue(job.get("createdAt")));
        response.put("startedAt", stringValue(job.get("startedAt")));
        response.put("finishedAt", stringValue(job.get("finishedAt")));
        response.put("updatedAt", stringValue(job.get("updatedAt")));
        return response;
    }

    /**
     * Cancel a durable run and any queued or running run-owned title tasks.
     *
     * @param runId durable bulk run id
     * @return durable run status payload
     */
    public synchronized Map<String, Object> cancelRun(String runId) {
        return decide(runId, "cancel", "", "", false);
    }

    /**
     * Cancel a captured state without allowing an older reaction to cancel a newer window.
     *
     * @param runId durable run id
     * @param expectedApprovalId captured state token
     * @param requestId stable caller decision id
     * @return stable accepted receipt, or the full snapshot for legacy callers
     */
    public synchronized Map<String, Object> cancelRun(String runId, String expectedApprovalId, String requestId) {
        return decide(runId, "cancel", expectedApprovalId, requestId, !stringValue(expectedApprovalId).isBlank());
    }

    /**
     * Resume interrupted runs after Raven restarts. Paused runs intentionally
     * stay paused until the owner explicitly continues them.
     */
    @EventListener(ApplicationReadyEvent.class)
    public void resumeInterruptedRuns() {
        if (recoveryStarted.compareAndSet(false, true)) {
            recoveryWorker.scheduleWithFixedDelay(this::reconcileInterruptedRuns, 0, 30, TimeUnit.SECONDS);
        }
    }

    /**
     * Reconcile only explicitly started runs after the complete downloader restore barrier.
     * Status reads never call this lifecycle operation.
     */
    public synchronized void reconcileInterruptedRuns() {
        try {
            boolean restored = restoreReady();
            String restoreError = restoreFailure();
            if (!restored && restoreError.isBlank()) return;
            if (restored) downloaderService.reconcileFailedBulkTaskPersistence();
            for (Map<String, Object> job : loadRunJobs()) {
                try {
                    String runId = stringValue(job.get("jobId"));
                    String status = stringValue(job.get("status")).toLowerCase(Locale.ROOT);
                    Map<String, Object> payload = normalizeMap(job.get("payload"));
                    if (restored && payload.containsKey("metadataRecheckPending")) repairMetadataRecheck(job);
                    if (!restored) {
                        if (STATUS_RUNNING.equals(status) || (STATUS_QUEUED.equals(status)
                            && booleanValue(payload.get("startRequested")))) {
                            updateRunStatus(job, STATUS_PAUSED, "Downloader restoration failed: " + restoreError,
                                buildRunSummary(loadBatchTasks(runId)));
                        }
                    } else if (STATUS_CANCELLED.equals(status) && booleanValue(payload.get("cancellationPending"))) {
                        finishCancellation(runId);
                    } else if (STATUS_PAUSED.equals(status) && !activeRunIds.contains(runId)) {
                        if (payload.containsKey("networkRecovery")) reconcileNetworkPause(job);
                        else reconcilePausedOutcomes(job);
                    } else if (STATUS_RUNNING.equals(status)
                        || (STATUS_QUEUED.equals(status) && booleanValue(payload.get("startRequested")))) {
                        repairManifest(job);
                        tryScheduleRunWorker(runId);
                    }
                } catch (RuntimeException error) {
                    logger.warn("DOWNLOAD", "Bulk recovery could not reconcile one durable run.",
                        "runId=" + stringValue(job.get("jobId")) + " error=" + error.getMessage());
                }
            }
        } catch (RuntimeException error) {
            logger.warn("DOWNLOAD", "Raven could not inspect durable bulk runs during startup.", error.getMessage());
        }
    }

    /**
     * Stop the bulk-run worker on Spring shutdown.
     */
    @PreDestroy
    public void shutdown() {
        activeRunIds.forEach(downloaderService::closeBulkWindow);
        recoveryWorker.shutdownNow();
        worker.shutdownNow();
    }

    private void reconcilePausedOutcomes(Map<String, Object> job) {
        String runId = stringValue(job.get("jobId"));
        List<Map<String, Object>> batches = loadBatchTasks(runId);
        List<Map<String, Object>> owned = gateway.ownedTasks(runId, "");
        if (downloaderService != null) {
            List<Map<String, Object>> reconciled = downloaderService.reconcileBulkChapterGaps(runId, owned);
            if (reconciled != null && reconciled.size() == owned.size()) owned = reconciled;
        }
        for (Map<String, Object> batch : batches) {
            Map<String, Object> previous = normalizeMap(batch.get("result"));
            String batchId = stringValue(batch.get("taskId"));
            Set<String> accepted = new LinkedHashSet<>(stringList(previous.get("taskIds")));
            List<Map<String, Object>> scoped = owned.stream().filter(task -> batchId.equals(firstNonBlank(
                stringValue(task.get("bulkBatchId")), stringValue(normalizeMap(task.get("details")).get("bulkBatchId"))))
                || accepted.contains(stringValue(task.get("taskId")))).toList();
            Map<String, Object> observed = BulkOwnedTaskObservation.reconcile(previous,
                scoped, this::isTitleTaskStale, now());
            if (!BulkOwnedTaskObservation.sameValue(observed, previous)) {
                batch.put("result", observed); putBatchTask(runId, batch);
            }
        }
        Map<String, Object> summary = buildRunSummary(batches);
        if (!BulkOwnedTaskObservation.sameValue(summary, normalizeMap(job.get("result")))) {
            updateRunStatus(job, STATUS_PAUSED, stringValue(job.get("message")), summary);
        }
    }

    /** Stop new admissions, preserving running chapters and all queued tasks.
     * @param runId durable parent
     * @param approval current decision fence
     * @param requestId stable caller identity
     * @return durable receipt
     */
    public synchronized Map<String,Object> pauseRun(String runId, String approval, String requestId) {
        if (approval.isBlank() || requestId.isBlank()) throw new IllegalArgumentException("A current approval and request id are required.");
        return decide(runId, "pause", approval, requestId, true);
    }

    private Map<String, Object> decide(String runId, String action, String expectedApprovalId,
                                      String decisionRequestId, boolean tokened) {
        return decide(runId, action, expectedApprovalId, decisionRequestId, tokened, Map.of());
    }

    private Map<String,Object> decide(String runId, String action, String expectedApprovalId, String decisionRequestId,
                                      boolean tokened, Map<String,Object> options) {
        String normalizedRunId = normalizeRunId(runId);
        Map<String, Object> job = requireRun(normalizedRunId);
        repairMetadataRecheck(job);
        Map<String, Object> payload = new LinkedHashMap<>(normalizeMap(job.get("payload")));
        String requestId = BulkRunIdentity.requestId(decisionRequestId);
        String expected = stringValue(expectedApprovalId);
        Map<String, Object> receipts = new LinkedHashMap<>(normalizeMap(payload.get("decisionReceipts")));
        for (Map.Entry<String, Object> entry : receipts.entrySet()) {
            Map<String, Object> receipt = normalizeMap(entry.getValue());
            if ((!expected.isBlank() && expected.equals(entry.getKey()))
                || (!requestId.isBlank() && requestId.equals(stringValue(receipt.get("requestId"))))) {
                if (!BulkOwnedTaskObservation.sameValue(normalizeMap(receipt.get("options")), options)
                    || !action.equals(stringValue(receipt.get("action")))
                    || (!expected.isBlank() && !expected.equals(entry.getKey()))) {
                    throw new BulkRunConflictException("This decision was already accepted for a different action or approval window.");
                }
                return new LinkedHashMap<>(normalizeMap(receipt.get("response")));
            }
        }
        String currentToken = approvalId(job);
        if (!expected.isBlank() && !expected.equals(currentToken)) {
            throw new BulkRunConflictException("This approval window is no longer current. Refresh the run before deciding again.");
        }
        String currentStatus = stringValue(job.get("status"));
        if (STATUS_COMPLETED.equals(currentStatus) || STATUS_CANCELLED.equals(currentStatus)) {
            if (tokened) {
                throw new BulkRunConflictException("The bulk run is already " + currentStatus + ".");
            }
            return status(normalizedRunId);
        }
        if ("continue".equals(action) && STATUS_RUNNING.equals(currentStatus)) {
            if (tokened) {
                throw new BulkRunConflictException("The bulk run is already running.");
            }
            tryScheduleRunWorker(normalizedRunId);
            return status(normalizedRunId);
        }
        if ("continue".equals(action)) {
            Map<String,Object> holds = new LinkedHashMap<>(normalizeMap(payload.get("deferredTasks")));
            if (!options.isEmpty()) holds.putAll(BulkTaskDeferrals.capture(normalizedRunId, options, ownedSnapshots(normalizedRunId),
                stringValue(job.get("requestedBy")), currentToken, now()));
            else if (!holds.isEmpty() && BulkTaskDeferrals.onlyHeldRemain(holds, ownedSnapshots(normalizedRunId))) holds.clear();
            payload.put("deferredTasks", holds);
            payload.put("continuationEvent", Map.of("id", requestId.isBlank() ? newApprovalId() : requestId, "at", now()));
        }
        if ("pause".equals(action) && !STATUS_RUNNING.equals(currentStatus)) throw new BulkRunConflictException("Only a running batch may be paused.");
        if ("continue".equals(action) && booleanValue(payload.get("ownerPaused")) && activeRunIds.contains(normalizedRunId))
            throw new BulkRunConflictException("The prior dispatcher is still closing. Refresh and retry.");
        payload.remove("networkRecovery");
        payload.remove("networkEvent");
        payload.put("approvalId", newApprovalId());
        payload.put("ownerPaused", "pause".equals(action));
        payload.put("startRequested", true);
        if ("continue".equals(action)) {
            approveStorageResume();
            payload.put("approvalGeneration", toInt(payload.get("approvalGeneration"), 0) + 1);
            payload.put("approvalBatchCount", 0);
            job.put("status", STATUS_RUNNING);
            job.put("message", "Owner approved unresolved work and the next batch window.");
        } else if ("pause".equals(action)) {
            job.put("status", STATUS_PAUSED);
            job.put("message", "Owner paused new admissions. Active work can finish.");
        } else {
            cancelledRunIds.add(normalizedRunId);
            payload.put("cancellationPending", true);
            job.put("status", STATUS_CANCELLED);
            job.put("message", "Cancelled by owner.");
            job.put("finishedAt", now());
        }
        job.put("updatedAt", now());
        job.put("payload", payload);
        Map<String, Object> accepted = decisionReceipt(job, action, requestId, currentToken);
        receipts.put(currentToken, Map.of("action", action, "requestId", requestId, "options", options, "response", accepted));
        payload.put("decisionReceipts", receipts);
        putJob(normalizedRunId, job);
        if ("continue".equals(action)) {
            repairManifest(job);
            if (activeRunIds.contains(normalizedRunId)) {
                pendingRunIds.add(normalizedRunId);
            } else {
                tryScheduleRunWorker(normalizedRunId);
            }
        } else if ("pause".equals(action)) {
            downloaderService.closeBulkWindow(normalizedRunId);
        } else {
            finishCancellation(normalizedRunId);
        }
        return tokened || !requestId.isBlank() ? accepted : status(normalizedRunId);
    }

    private Map<String, Object> decisionReceipt(Map<String, Object> job, String action, String requestId, String consumedToken) {
        String runId = stringValue(job.get("jobId"));
        List<Map<String, Object>> batches = loadBatchTasks(runId);
        Map<String, Object> receipt = new LinkedHashMap<>();
        receipt.put("runId", runId);
        receipt.put("status", stringValue(job.get("status")));
        receipt.put("message", stringValue(job.get("message")));
        receipt.put("requestedBy", stringValue(job.get("requestedBy")));
        receipt.put("filters", publicFilters(job));
        Map<String, Object> summary = compactReceiptSummary(buildRunSummary(batches));
        receipt.put("summary", summary);
        receipt.put("counts", summary);
        receipt.put("currentBatch", currentBatchPayload(batches));
        receipt.put("approvalId", approvalId(job));
        receipt.put("acceptedApprovalId", consumedToken);
        receipt.put("decision", action);
        receipt.put("requestId", requestId);
        receipt.put("accepted", true);
        for (String field : List.of("createdAt", "startedAt", "finishedAt", "updatedAt")) {
            receipt.put(field, stringValue(job.get(field)));
        }
        return receipt;
    }

    /**
     * Keep replay receipts bounded instead of duplicating every owned task id per approval.
     *
     * @param fullSummary current run counters and ownership projection
     * @return numeric counters and bounded batch metadata only
     */
    private Map<String, Object> compactReceiptSummary(Map<String, Object> fullSummary) {
        Map<String, Object> compact = new LinkedHashMap<>();
        fullSummary.forEach((key, value) -> {
            if (value instanceof Number || "lastCompletedBatch".equals(key) || "nextBatch".equals(key)) {
                compact.put(key, value);
            }
        });
        return compact;
    }

    private synchronized void finishCancellation(String runId) {
        downloaderService.closeBulkWindow(runId);
        pendingRunIds.remove(runId);
        try {
            gateway.cancelRun(runId);
            for (Map<String, Object> batch : loadBatchTasks(runId)) {
                if (!STATUS_COMPLETED.equals(stringValue(batch.get("status")))) {
                    putBatchTask(runId, withBatchStatus(batch, STATUS_CANCELLED, "Cancelled by owner.", toInt(batch.get("percent"), 0)));
                }
            }
            Map<String, Object> job = requireRun(runId);
            Map<String, Object> payload = new LinkedHashMap<>(normalizeMap(job.get("payload")));
            payload.put("cancellationPending", activeRunIds.contains(runId));
            job.put("payload", payload);
            putJob(runId, job);
            if (!activeRunIds.contains(runId)) {
                cancelledRunIds.remove(runId);
            }
        } catch (Exception error) {
            logger.warn("DOWNLOAD", "Bulk cancellation will retry owned-task cleanup.", error.getMessage());
        }
    }

    private void processRun(String runId) {
        try {
            Map<String, Object> job = beginWorker(runId);
            if (job == null) {
                return;
            }
            Map<String, Object> payload = normalizeMap(job.get("payload"));
            int generation = toInt(payload.get("approvalGeneration"), 0);
            int batchesPerApproval = resolveBatchesPerApproval(payload.get("batchesPerApproval"));
            int completedInGeneration = (int) loadBatchTasks(runId).stream()
                .filter(batch -> STATUS_COMPLETED.equals(stringValue(batch.get("status"))))
                .filter(batch -> toInt(normalizeMap(batch.get("result")).get("approvalGeneration"), -1) == generation)
                .count();
            // A batch checkpoint can survive a crash before the separate parent counter write.
            int processedBatches = Math.max(toInt(payload.get("approvalBatchCount"), 0), completedInGeneration);
            boolean parallel = Set.of("one-per-type-v1", "per-type-v2").contains(stringValue(payload.get("schedulingPolicy")));
            while (processedBatches < batchesPerApproval || booleanValue(payload.get("autoAdvance"))) {
                int remaining = booleanValue(payload.get("autoAdvance")) ? 4 : batchesPerApproval - processedBatches;
                List<Map<String, Object>> window = BulkBatchWindow.select(loadBatchTasks(runId), remaining, parallel,
                    batch -> !STATUS_COMPLETED.equals(stringValue(batch.get("status")))
                        || hasUnresolvedBatch(normalizeMap(batch.get("result"))));
                Map<String, Object> savedWindow = normalizeMap(normalizeMap(requireRun(runId).get("payload")).get("activeBatchWindow"));
                if (toInt(savedWindow.get("approvalGeneration"), -1) == generation) {
                    Set<String> approvedIds = new LinkedHashSet<>(stringList(savedWindow.get("batchIds")));
                    List<Map<String, Object>> unfinished = loadBatchTasks(runId).stream()
                        .filter(b -> approvedIds.contains(stringValue(b.get("taskId"))))
                        .filter(b -> !STATUS_COMPLETED.equals(b.get("status")) || hasUnresolvedBatch(normalizeMap(b.get("result")))).toList();
                    if (!unfinished.isEmpty()) window = unfinished;
                }
                if (window.isEmpty()) {
                    Map<String, Object> completedJob = requireRun(runId);
                    updateRunStatus(completedJob, STATUS_COMPLETED, "Raven mega downloadall completed.", buildRunSummary(loadBatchTasks(runId)));
                    return;
                }
                throwIfRunCancelled(runId);
                com.scriptarr.raven.support.StorageBudget.require(logger.getDownloadsRoot());
                if (booleanValue(payload.get("autoAdvance"))) downloaderService.requireMassDownloadReady(stringValue(normalizeMap(window.getFirst().get("payload")).get("titleGroup")));
                // Attach approved failed retries before opening restored lanes to later queued titles.
                List<Map<String, Object>> restoredWindow = new ArrayList<>();
                for (Map<String, Object> batch : window) {
                    if (Boolean.TRUE.equals(normalizeMap(batch.get("result")).get("discoveryComplete"))) {
                        batch = prepareBatch(runId, batch);
                        pollBatchTasks(runId, batch);
                    }
                    restoredWindow.add(batch);
                }
                admitWindow(runId, parallel, window.stream()
                    .map(batch -> stringValue(batch.get("taskId"))).collect(java.util.stream.Collectors.toSet()));
                List<Map<String, Object>> queued = new ArrayList<>();
                Set<String> completed = new LinkedHashSet<>();
                Set<String> heldBatches = new LinkedHashSet<>();
                for (Map<String, Object> batch : restoredWindow) {
                    Map<String, Object> prepared = prepareBatch(runId, batch);
                    queued.add(prepared);
                    // Reattach accepted retries now; discovery of another type may take a long time.
                    if (pollBatchTasks(runId, prepared)) completed.add(stringValue(prepared.get("taskId")));
                    else if (heldBatchDrained(prepared)) heldBatches.add(stringValue(prepared.get("taskId")));
                }
                while (completed.size() + heldBatches.size() < queued.size()) {
                    for (Map<String, Object> batch : queued) {
                        String batchId = stringValue(batch.get("taskId"));
                        if (!completed.contains(batchId) && !heldBatches.contains(batchId)) {
                            if (pollBatchTasks(runId, batch)) completed.add(batchId);
                            else if (heldBatchDrained(batch)) heldBatches.add(batchId);
                        }
                    }
                    if (completed.size() + heldBatches.size() < queued.size()) sleepBeforeNextPoll();
                }
                downloaderService.closeBulkWindow(runId);
                if (!heldBatches.isEmpty()) {
                    checkpointApprovalBudget(runId, generation, processedBatches + completed.size());
                    updateRunStatus(requireRun(runId), STATUS_PAUSED, "Healthy queued titles finished. Held source failures still need recovery.", buildRunSummary(loadBatchTasks(runId)));
                    return;
                }
                processedBatches += window.size();
                checkpointApprovalBudget(runId, generation, processedBatches);
            }
            Map<String, Object> refreshedJob = requireRun(runId);
            if (nextRunnableBatch(runId) == null) {
                updateRunStatus(refreshedJob, STATUS_COMPLETED, "Raven mega downloadall completed.", buildRunSummary(loadBatchTasks(runId)));
                return;
            }
            updateRunStatus(
                refreshedJob,
                STATUS_PAUSED,
                "Batch completed. Waiting for owner permission to continue.",
                buildRunSummary(loadBatchTasks(runId))
            );
        } catch (NetworkWaitException waiting) {
            // The network pause and its approval fence were committed together before unwinding.
        } catch (BulkRunNeedsAdminRecoveryException recovery) {
            safelyUpdateRunAfterFailure(runId, STATUS_PAUSED, recovery.getMessage(), null);
        } catch (BulkRunCancelledException ignored) {
            safelyUpdateRunAfterFailure(runId, STATUS_CANCELLED, "Cancelled by owner.", null);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            logger.warn("DOWNLOAD", "Raven mega downloadall worker was interrupted.", interrupted.getMessage());
            safelyUpdateRunAfterFailure(
                runId,
                STATUS_RUNNING,
                "Raven interrupted downloadall before completion. It will resume when Raven is ready.",
                interrupted
            );
        } catch (Exception error) {
            if (downloaderService.confirmedNetworkOutage(error)) {
                try { pauseForNetwork(runId); return; }
                catch (RuntimeException checkpointError) { error.addSuppressed(checkpointError); }
            }
            logger.error("DOWNLOAD", "Raven mega downloadall run failed.", error);
            safelyUpdateRunAfterFailure(
                runId,
                STATUS_PAUSED,
                firstNonBlank(error.getMessage(), "Raven paused downloadall. Continue after resolving the reported failure."),
                error
            );
        } finally {
            downloaderService.closeBulkWindow(runId);
        }
    }

    private synchronized void pauseForNetwork(String runId) {
        downloaderService.closeBulkWindow(runId);
        Map<String, Object> job = requireRun(runId);
        if (!STATUS_RUNNING.equals(job.get("status"))) throw new BulkRunNeedsAdminRecoveryException("The run no longer permits automatic recovery.");
        Map<String, Object> payload = new LinkedHashMap<>(normalizeMap(job.get("payload")));
        String token = newApprovalId();
        payload.put("approvalId", token);
        payload.put("networkRecovery", Map.of("token", token, "approvalGeneration", toInt(payload.get("approvalGeneration"), 0),
            "window", payload.getOrDefault("activeBatchWindow", Map.of()), "since", now(), "phase", "waiting"));
        job.put("payload", payload); job.put("status", STATUS_PAUSED);
        job.put("message", "Protected network is unavailable. This run will resume automatically after connectivity is stable.");
        job.put("updatedAt", now()); job.put("result", buildRunSummary(loadBatchTasks(runId)));
        putJob(runId, job);
    }

    private void reconcileNetworkPause(Map<String, Object> job) {
        String runId = stringValue(job.get("jobId"));
        Map<String, Object> payload = new LinkedHashMap<>(normalizeMap(job.get("payload")));
        Map<String, Object> intent = normalizeMap(payload.get("networkRecovery"));
        if (!stringValue(intent.get("token")).equals(approvalId(job))
            || toInt(intent.get("approvalGeneration"), -1) != toInt(payload.get("approvalGeneration"), 0)) return;
        if (!downloaderService.networkRecovered()) return;
        List<Map<String, Object>> owned = gateway.ownedTasks(runId, "");
        Set<String> ownedIds = owned.stream().map(t -> stringValue(t.get("taskId"))).collect(java.util.stream.Collectors.toSet());
        boolean missingOwned = loadBatchTasks(runId).stream().flatMap(b -> stringList(normalizeMap(b.get("result")).get("taskIds")).stream())
            .anyMatch(id -> !ownedIds.contains(id));
        Map<String,Object> holds = normalizeMap(payload.get("deferredTasks"));
        if (missingOwned || owned.stream().anyMatch(t -> !BulkTaskDeferrals.networkRecoverable(holds, t)
            || !stringValue(t.get("persistenceError")).isBlank())) {
            payload.remove("networkRecovery"); payload.remove("networkEvent"); payload.put("approvalId", newApprovalId());
            job.put("payload", payload); job.put("message", "Connectivity recovered; other owned work needs explicit recovery.");
            job.put("result", buildRunSummary(loadBatchTasks(runId))); job.put("updatedAt", now()); putJob(runId, job);
            return;
        }
        Map<String, Object> resuming = new LinkedHashMap<>(intent); resuming.put("phase", "resuming");
        payload.put("networkRecovery", resuming); job.put("payload", payload); putJob(runId, job);
        if (!downloaderService.resumeNetworkTasks(runId)) return;
        payload.remove("networkRecovery");
        payload.put("networkEvent", Map.of("id", intent.get("token"), "kind", "resumed", "at", now()));
        payload.put("approvalId", newApprovalId());
        job.put("payload", payload); job.put("status", STATUS_RUNNING); job.put("updatedAt", now());
        job.put("message", "Protected network recovered. Resuming the same approved work.");
        putJob(runId, job); tryScheduleRunWorker(runId);
    }

    /** Signals a durably committed transport pause without overwriting its token. */
    private static final class NetworkWaitException extends RuntimeException { }

    private Map<String, Object> nextRunnableBatch(String runId) {
        for (Map<String, Object> batch : loadBatchTasks(runId)) {
            String status = stringValue(batch.get("status")).toLowerCase(Locale.ROOT);
            if (!STATUS_COMPLETED.equals(status) || hasUnresolvedBatch(normalizeMap(batch.get("result")))) {
                return batch;
            }
        }
        return null;
    }

    /** Open dispatch atomically with respect to owner decisions, including cancellation during dependency checks.
     * @param runId parent @param parallel one-per-type policy @param batches approved identities */
    private synchronized void admitWindow(String runId, boolean parallel, Set<String> batches) {
        throwIfRunCancelled(runId);
        if (!STATUS_RUNNING.equals(stringValue(requireRun(runId).get("status")))) {
            throw new BulkRunNeedsAdminRecoveryException("The run no longer permits title dispatch.");
        }
        Map<String, Object> job = requireRun(runId);
        Map<String, Object> payload = new LinkedHashMap<>(normalizeMap(job.get("payload")));
        payload.put("activeBatchWindow", Map.of("approvalGeneration", toInt(payload.get("approvalGeneration"), 0), "batchIds", List.copyOf(batches)));
        job.put("payload", payload); putJob(runId, job);
        downloaderService.admitBulkWindow(runId, parallel, batches);
    }

    /** Clear pressure only at an explicit creation/continue boundary, never lifecycle recovery or status GET. */
    private void approveStorageResume() {
        try { com.scriptarr.raven.support.StorageBudget.approveResume(logger.getDownloadsRoot()); }
        catch (java.io.IOException pressure) { throw new IllegalStateException(pressure.getMessage(), pressure); }
    }

    private boolean tryScheduleRunWorker(String runId) {
        if (worker.isShutdown() || !restoreReady() || !activeRunIds.add(runId)) {
            return false;
        }
        cancelledRunIds.remove(runId);
        try {
            worker.execute(() -> {
                try {
                    processRun(runId);
                } finally {
                    activeRunIds.remove(runId);
                    try {
                        if (runCancelled(runId)) {
                            // Reconcile a checkpoint that crossed the cancellation write before its callback returned.
                            finishCancellation(runId);
                        }
                    } catch (Exception error) {
                        logger.warn("DOWNLOAD", "Bulk worker could not finish cancellation cleanup.", error.getMessage());
                    }
                    cancelledRunIds.remove(runId);
                    if (pendingRunIds.remove(runId)) {
                        tryScheduleRunWorker(runId);
                    }
                }
            });
            return true;
        } catch (RuntimeException error) {
            activeRunIds.remove(runId);
            logger.warn("DOWNLOAD", "Raven bulk-run worker could not accept a durable run.", "runId=" + runId + " error=" + error.getMessage());
            return false;
        }
    }

    private synchronized Map<String, Object> beginWorker(String runId) {
        Map<String, Object> job = requireRun(runId);
        String status = stringValue(job.get("status"));
        if (!restoreReady() || isRunTerminal(status) || STATUS_PAUSED.equals(status)
            || (STATUS_QUEUED.equals(status) && !booleanValue(normalizeMap(job.get("payload")).get("startRequested")))) {
            return null;
        }
        Map<String, Object> payload = new LinkedHashMap<>(normalizeMap(job.get("payload")));
        if ("all".equalsIgnoreCase(stringValue(payload.get("type")))) {
            payload.put("schedulingPolicy", "per-type-v2");
            job.put("payload", payload);
            putJob(runId, job);
        }
        updateRunStatus(job, STATUS_RUNNING, "Raven mega downloadall is running.", buildRunSummary(loadBatchTasks(runId)));
        return requireRun(runId);
    }

    private synchronized void checkpointApprovalBudget(String runId, int generation, int completedBatches) {
        throwIfRunCancelled(runId);
        Map<String, Object> job = requireRun(runId);
        Map<String, Object> payload = new LinkedHashMap<>(normalizeMap(job.get("payload")));
        if (toInt(payload.get("approvalGeneration"), 0) != generation) {
            throw new BulkRunNeedsAdminRecoveryException("The approval window changed while its worker was finishing.");
        }
        payload.put("approvalBatchCount", completedBatches);
        job.put("payload", payload);
        putJob(runId, job);
    }

    private Map<String, Object> prepareBatch(String runId, Map<String, Object> batch) throws InterruptedException {
        Map<String, Object> current = new LinkedHashMap<>(batch);
        Map<String, Object> result = new LinkedHashMap<>(normalizeMap(current.get("result")));
        int generation = toInt(normalizeMap(requireRun(runId).get("payload")).get("approvalGeneration"), 0);
        if (toInt(result.get("approvalGeneration"), -1) != generation) {
            result.put("approvalAttempts", Map.of());
            Map<String, Object> retryBlockedSince = new LinkedHashMap<>();
            normalizeMap(result.get("retryBlockedSince")).keySet().forEach(taskId -> retryBlockedSince.put(taskId, now()));
            result.put("retryBlockedSince", retryBlockedSince);
            result.put("approvalGeneration", generation);
        }
        current.put("result", result);
        current = withBatchStatus(current, STATUS_RUNNING, "Discovering or reconciling owned title work.", 5);
        putBatchTask(runId, current);
        return queueBatch(runId, current);
    }

    private Map<String, Object> queueBatch(String runId, Map<String, Object> batch) throws InterruptedException {
        Map<String, Object> payload = normalizeMap(batch.get("payload"));
        Map<String, Object> current = new LinkedHashMap<>(batch);
        try {
            java.util.function.Consumer<Map<String, Object>> progress = (checkpoint) -> {
                    throwIfRunCancelled(runId);
                    current.put("result", mergeCheckpoint(normalizeMap(current.get("result")), checkpoint));
                    putBatchTask(runId, current);
                };
            int titleLimit = BulkTitleLimit.parse(payload.get("titleLimit"));
            BulkQueueDownloadResult bulkResult = titleLimit > 0
                ? gateway.queueBatchLimited(runId, stringValue(batch.get("taskId")), PROVIDER_ID,
                    stringValue(payload.get("type")), booleanValue(payload.get("nsfw")), stringValue(payload.get("titleGroup")),
                    stringValue(payload.get("requestedBy")), titleLimit, () -> runCancelled(runId), progress)
                : gateway.queueBatch(runId, stringValue(batch.get("taskId")), PROVIDER_ID,
                    stringValue(payload.get("type")), booleanValue(payload.get("nsfw")), stringValue(payload.get("titleGroup")),
                    stringValue(payload.get("requestedBy")), () -> runCancelled(runId), progress);
            throwIfRunCancelled(runId);
            Map<String, Object> result = mergeCheckpoint(normalizeMap(current.get("result")), bulkResultToMap(bulkResult));
            result.put("discoveryComplete", !BulkQueueDownloadResult.STATUS_INVALID_REQUEST.equals(bulkResult.status()));
            if (BulkQueueDownloadResult.STATUS_INVALID_REQUEST.equals(bulkResult.status())) {
                result.put("discoveryError", bulkResult.message());
            } else {
                result.remove("discoveryError");
            }
            Map<String, Object> attempts = new LinkedHashMap<>(normalizeMap(result.get("attempts")));
            Map<String, Object> approvalAttempts = new LinkedHashMap<>(normalizeMap(result.get("approvalAttempts")));
            for (String taskId : stringList(result.get("taskIds"))) {
                if (!attempts.containsKey(taskId)) {
                    attempts.put(taskId, 1);
                    approvalAttempts.put(taskId, 1);
                }
            }
            result.put("attempts", attempts);
            result.put("approvalAttempts", approvalAttempts);
            current.put("result", result);
            Map<String, Object> waiting = withBatchStatus(current, STATUS_RUNNING, "Waiting for owned title tasks.", 25);
            putBatchTask(runId, waiting);
            if (hasUnresolvedDiscovery(result)) {
                pauseBatch(runId, waiting, "Bulk discovery has unresolved work. Continue after resolving the reported failure.", List.of());
            }
            return waiting;
        } catch (BulkRunNeedsAdminRecoveryException recovery) {
            throw recovery;
        } catch (BulkRunCancelledException | java.util.concurrent.CancellationException cancelled) {
            throw new BulkRunCancelledException();
        } catch (Exception error) {
            if (Thread.currentThread().isInterrupted()) {
                throw new InterruptedException("Raven interrupted bulk discovery.");
            }
            throwIfRunCancelled(runId);
            Map<String, Object> result = new LinkedHashMap<>(normalizeMap(current.get("result")));
            result.put("discoveryComplete", false);
            result.put("discoveryError", firstNonBlank(error.getMessage(), "Bulk discovery could not finish."));
            if (error instanceof BulkDiscoveryException discovery) {
                result.put("errorCode", discovery.code());
                result.put("pagesScanned", discovery.pagesScanned());
            }
            current.put("result", result);
            pauseBatch(runId, current, "Bulk discovery did not finish. Continue to retry unresolved discovery.", List.of());
            throw new IllegalStateException("Unreachable discovery recovery path.");
        }
    }

    private Map<String, Object> mergeCheckpoint(Map<String, Object> previous, Map<String, Object> checkpoint) {
        Map<String, Object> result = new LinkedHashMap<>(previous);
        Set<String> protectedFields = Set.of("attempts", "approvalAttempts", "approvalGeneration", "terminalOutcomes",
            "completedTaskIds", "failedTaskIds", "removedTaskIds", "missingTaskIds", "staleTaskIds", "retryBlockedSince");
        for (Map.Entry<String, Object> entry : checkpoint.entrySet()) {
            if (!protectedFields.contains(entry.getKey()) && !"taskIds".equals(entry.getKey()) && !"queuedTaskIds".equals(entry.getKey())) {
                result.put(entry.getKey(), entry.getValue());
            }
        }
        Set<String> taskIds = new LinkedHashSet<>(stringList(previous.get("taskIds")));
        taskIds.addAll(stringList(checkpoint.get("taskIds")));
        taskIds.addAll(stringList(checkpoint.get("queuedTaskIds")));
        result.put("taskIds", List.copyOf(taskIds));
        result.put("queuedTaskIds", List.copyOf(taskIds));
        return result;
    }

    private boolean pollBatchTasks(String runId, Map<String, Object> batch) throws InterruptedException {
        Map<String, Object> current = new LinkedHashMap<>(batch);
            throwIfRunCancelled(runId);
            try { com.scriptarr.raven.support.StorageBudget.require(logger.getDownloadsRoot()); }
            catch (java.io.IOException pressure) { throw new BulkRunNeedsAdminRecoveryException(pressure.getMessage()); }
            Map<String, Object> result = new LinkedHashMap<>(normalizeMap(current.get("result")));
            Map<String, Object> attempts = new LinkedHashMap<>(normalizeMap(result.get("attempts")));
            Map<String, Object> approvalAttempts = new LinkedHashMap<>(normalizeMap(result.get("approvalAttempts")));
            Map<String, Object> blockedSince = new LinkedHashMap<>(normalizeMap(result.get("retryBlockedSince")));
            Map<String, Object> terminals = new LinkedHashMap<>(normalizeMap(result.get("terminalOutcomes")));
            Set<String> completed = new LinkedHashSet<>(stringList(result.get("completedTaskIds")));
            Set<String> failed = new LinkedHashSet<>();
            Set<String> held = new LinkedHashSet<>();
            Map<String,Object> holds = normalizeMap(normalizeMap(requireRun(runId).get("payload")).get("deferredTasks"));
            Set<String> missing = new LinkedHashSet<>();
            Set<String> stale = new LinkedHashSet<>(stringList(result.get("staleTaskIds")));
            Map<String, Map<String, Object>> snapshots = new LinkedHashMap<>();
            for (Map<String, Object> task : gateway.ownedTasks(runId, stringValue(batch.get("taskId")))) {
                snapshots.put(stringValue(task.get("taskId")), task);
            }
            result = BulkOwnedTaskObservation.reconcile(result, List.copyOf(snapshots.values()), this::isTitleTaskStale, now());
            completed.addAll(stringList(result.get("completedTaskIds")));
            terminals.putAll(normalizeMap(result.get("terminalOutcomes")));
            stale.removeAll(completed);
            Set<String> taskIds = new LinkedHashSet<>(stringList(result.get("taskIds")));
            taskIds.addAll(snapshots.keySet());
            taskIds.addAll(terminals.keySet());
            Map<String, Object> observed = new LinkedHashMap<>();
            boolean pending = false;
            for (String taskId : taskIds) {
                if (completed.contains(taskId) || STATUS_COMPLETED.equals(stringValue(normalizeMap(terminals.get(taskId)).get("status")))) {
                    completed.add(taskId);
                    observed.put(taskId, STATUS_COMPLETED);
                    continue;
                }
                Map<String, Object> task = snapshots.get(taskId);
                if (task == null) {
                    missing.add(taskId);
                    observed.put(taskId, "missing");
                    continue;
                }
                String status = stringValue(task.get("status")).toLowerCase(Locale.ROOT);
                observed.put(taskId, status);
                Map<String, Object> acceptedRetry = acceptedRetry(task);
                if (!attempts.containsKey(taskId)) {
                    attempts.put(taskId, 1);
                    if (acceptedRetry.isEmpty()
                        || toInt(acceptedRetry.get("approvalGeneration"), -1) == toInt(result.get("approvalGeneration"), 0)) {
                        approvalAttempts.put(taskId, 1);
                    }
                }
                if (!acceptedRetry.isEmpty()) {
                    int acceptedCumulative = toInt(acceptedRetry.get("cumulativeAttempt"), 0);
                    boolean newlyAccepted = acceptedCumulative > toInt(attempts.get(taskId), 0);
                    attempts.put(taskId, Math.max(toInt(attempts.get(taskId), 0), acceptedCumulative));
                    if (toInt(acceptedRetry.get("approvalGeneration"), -1) == toInt(result.get("approvalGeneration"), 0)) {
                        newlyAccepted |= toInt(acceptedRetry.get("approvalAttempt"), 0) > toInt(approvalAttempts.get(taskId), 0);
                        approvalAttempts.put(taskId, Math.max(toInt(approvalAttempts.get(taskId), 0), toInt(acceptedRetry.get("approvalAttempt"), 0)));
                    }
                    if (isNonProgressingQueuedTask(status) && (blockedSince.containsKey(taskId) || newlyAccepted)) {
                        // A durable acceptance can survive a lost response before a local executor was attached.
                        if (!safeRetryTask(runId, stringValue(batch.get("taskId")), taskId, acceptedRetry)) {
                            blockedSince.putIfAbsent(taskId, now());
                            failed.add(taskId);
                            continue;
                        }
                        blockedSince.remove(taskId);
                        pending = true;
                        continue;
                    }
                    if (newlyAccepted) blockedSince.remove(taskId);
                }
                if (!stringValue(task.get("persistenceError")).isBlank()) {
                    failed.add(taskId);
                    continue;
                }
                if (STATUS_COMPLETED.equals(status)) {
                    completed.add(taskId);
                    stale.remove(taskId);
                    terminals.put(taskId, Map.of("status", STATUS_COMPLETED, "observedAt", now(),
                        "titleId", stringValue(task.get("titleId"))));
                    continue;
                }
                if (STATUS_RUNNING.equals(status)) {
                    if (isTitleTaskStale(task)) {
                        safeCancelTask(taskId);
                        stale.add(taskId);
                        failed.add(taskId);
                    } else {
                        pending = true;
                    }
                    continue;
                }
                if (isNonProgressingQueuedTask(status)) {
                    pending = true;
                    continue;
                }
                if (STATUS_FAILED.equals(status) && BulkTaskDeferrals.held(holds, task)) { failed.add(taskId); held.add(taskId); continue; }
                if (STATUS_FAILED.equals(status)) {
                    int used = toInt(approvalAttempts.get(taskId), 0);
                    boolean explicitlyCancelled = stringValue(task.get("message")).toLowerCase(Locale.ROOT).startsWith("cancelled")
                        || "cancelled".equals(stringValue(task.get("failureCode")));
                    if (used > 0 && !explicitlyCancelled && BulkTaskDeferrals.invalidPage(task)) {
                        // The image and refreshed page list have already exhausted their bounded retries.
                        // Preserve this failure until a new approval generation resets approvalAttempts.
                        held.add(taskId);
                        failed.add(taskId);
                    } else if (used >= MAX_TITLE_ATTEMPTS || (explicitlyCancelled && used > 0)) {
                        failed.add(taskId);
                    } else if (safeRetryTask(runId, stringValue(batch.get("taskId")), taskId,
                        retryAttempt(runId, stringValue(batch.get("taskId")), taskId, toInt(attempts.get(taskId), 0) + 1,
                            toInt(result.get("approvalGeneration"), 0), used + 1))) {
                        attempts.put(taskId, toInt(attempts.get(taskId), 0) + 1);
                        approvalAttempts.put(taskId, used + 1);
                        blockedSince.remove(taskId);
                        pending = true;
                    } else {
                        blockedSince.putIfAbsent(taskId, now());
                        if (olderThan(stringValue(blockedSince.get(taskId)), RETRY_WIND_DOWN_TIMEOUT)) {
                            failed.add(taskId);
                        } else {
                            pending = true;
                        }
                    }
                    continue;
                }
                // Unknown, cancelled and superseded identities need explicit reconciliation, never silent success.
                failed.add(taskId);
            }
            result.put("taskIds", List.copyOf(taskIds));
            result.put("queuedTaskIds", List.copyOf(taskIds));
            result.put("attempts", attempts);
            result.put("approvalAttempts", approvalAttempts);
            result.put("retryBlockedSince", blockedSince);
            result.put("terminalOutcomes", terminals);
            result.put("observedStatuses", observed);
            result.put("completedTaskIds", List.copyOf(completed));
            result.put("failedTaskIds", List.copyOf(failed));
            result.put("deferredTitleTaskCount", held.size());
            result.put("deferredTaskIds", List.copyOf(held));
            result.put("missingTaskIds", List.copyOf(missing));
            result.put("removedTaskIds", List.of());
            result.put("staleTaskIds", List.copyOf(stale));
            result.put("lastFinishedCount", completed.size());
            result.put("terminalCounts", Map.of("completed", completed.size(), "failed", failed.size(), "missing", missing.size(),
                "removed", 0, "stale", stale.size()));
            current.put("result", result);
            if (!held.containsAll(failed) || !missing.isEmpty() || hasUnresolvedDiscovery(result)) {
                Set<String> unresolved = new LinkedHashSet<>(failed);
                unresolved.addAll(missing);
                pauseBatch(runId, current, "Some owned title work needs recovery. Continue retries only unresolved work.", List.copyOf(unresolved));
            }
            boolean networkWaiting = snapshots.values().stream().anyMatch(task ->
                task.containsKey("networkWait") || normalizeMap(task.get("details")).containsKey("networkWait"));
            if (networkWaiting) {
                putBatchTask(runId, withBatchStatus(current, STATUS_RUNNING, "Waiting for protected network recovery.", 25));
                pauseForNetwork(runId);
                throw new NetworkWaitException();
            }
            if (!pending && completed.size() == taskIds.size()) {
                result.remove("recoveryAction");
                current.put("result", result);
                putBatchTask(runId, withBatchStatus(current, STATUS_COMPLETED, "Batch completed.", 100));
                return true;
            }
            if (!pending && !held.isEmpty()) {
                current = withBatchStatus(current, STATUS_PAUSED, "Healthy titles finished; held source failures still need recovery.", 98);
                putBatchTask(runId, current); batch.clear(); batch.putAll(current); return false;
            }
            int percent = taskIds.isEmpty() ? 25 : Math.min(98, 25 + (int) Math.floor(completed.size() * 70.0 / taskIds.size()));
            current = withBatchStatus(current, STATUS_RUNNING, "Waiting for owned title tasks.", percent);
            putBatchTask(runId, current);
            batch.clear();
            batch.putAll(current);
            return false;
    }

    private boolean heldBatchDrained(Map<String,Object> batch) {
        return STATUS_PAUSED.equals(batch.get("status")) && toInt(normalizeMap(batch.get("result")).get("deferredTitleTaskCount"), 0) > 0;
    }

    private boolean hasUnresolvedDiscovery(Map<String, Object> result) {
        return Boolean.FALSE.equals(result.get("discoveryComplete"))
            || toInt(result.get("failedCount"), 0) > 0 || toInt(result.get("invalidSourceCount"), 0) > 0
            || !stringList(result.get("unresolvedPlanIds")).isEmpty();
    }

    private boolean hasUnresolvedBatch(Map<String, Object> result) {
        return hasUnresolvedDiscovery(result) || !stringList(result.get("failedTaskIds")).isEmpty()
            || !stringList(result.get("missingTaskIds")).isEmpty() || !stringList(result.get("removedTaskIds")).isEmpty();
    }

    private void pauseBatch(String runId, Map<String, Object> batch, String message, List<String> taskIds) {
        downloaderService.closeBulkWindow(runId);
        Map<String, Object> result = new LinkedHashMap<>(normalizeMap(batch.get("result")));
        result.put("recoveryAction", Map.of("type", "unresolved-bulk-work", "runId", runId,
            "batchId", stringValue(batch.get("taskId")), "taskIds", taskIds,
            "planIds", stringList(result.get("unresolvedPlanIds")), "adminPath", "/admin/activity/queue",
            "followUp", "Resolve the reported source or task error, then continue this run.", "message", message));
        batch.put("result", result);
        putBatchTask(runId, withBatchStatus(batch, STATUS_PAUSED, message, Math.min(98, toInt(batch.get("percent"), 25))));
        throw new BulkRunNeedsAdminRecoveryException(message);
    }

    private Map<String, Object> buildBatchTask(String runId, String requestedBy, String type, String titleGroup, boolean nsfw, int sortOrder, String now) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("providerId", PROVIDER_ID);
        payload.put("type", type);
        payload.put("titleGroup", titleGroup);
        payload.put("titlePrefix", titleGroup);
        payload.put("nsfw", nsfw);
        payload.put("requestedBy", requestedBy);

        Map<String, Object> task = new LinkedHashMap<>();
        task.put("taskId", batchTaskId(runId, type, titleGroup));
        task.put("jobId", runId);
        task.put("taskKey", "bulk-batch");
        task.put("label", titleGroup + " " + type);
        task.put("status", STATUS_QUEUED);
        task.put("message", "Queued.");
        task.put("percent", 0);
        task.put("sortOrder", sortOrder);
        task.put("payload", payload);
        task.put("result", emptyBatchResult(type, titleGroup, nsfw));
        task.put("createdAt", now);
        task.put("startedAt", null);
        task.put("finishedAt", null);
        task.put("updatedAt", now);
        return task;
    }

    private Map<String, Object> withBatchStatus(Map<String, Object> batch, String status, String message, int percent) {
        Map<String, Object> updated = new LinkedHashMap<>(batch);
        String previousStatus = stringValue(updated.get("status"));
        String now = Instant.now().toString();
        updated.put("status", status);
        updated.put("message", firstNonBlank(message, status));
        updated.put("percent", Math.max(0, Math.min(100, percent)));
        if (STATUS_RUNNING.equals(status) && !STATUS_RUNNING.equals(previousStatus) && stringValue(updated.get("startedAt")).isBlank()) {
            updated.put("startedAt", now);
        }
        if (isBatchTerminal(status)) {
            updated.put("finishedAt", now);
        }
        updated.put("updatedAt", now);
        return updated;
    }

    private Map<String, Object> batchStatusPayload(Map<String, Object> batch) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("batchId", stringValue(batch.get("taskId")));
        payload.put("status", stringValue(batch.get("status")));
        payload.put("message", stringValue(batch.get("message")));
        payload.put("percent", toInt(batch.get("percent"), 0));
        payload.put("sortOrder", toInt(batch.get("sortOrder"), 0));
        payload.put("filters", normalizeMap(batch.get("payload")));
        payload.put("result", normalizeMap(batch.get("result")));
        payload.put("createdAt", stringValue(batch.get("createdAt")));
        payload.put("startedAt", stringValue(batch.get("startedAt")));
        payload.put("finishedAt", stringValue(batch.get("finishedAt")));
        payload.put("updatedAt", stringValue(batch.get("updatedAt")));
        return payload;
    }

    private Map<String, Object> currentBatchPayload(List<Map<String, Object>> batches) {
        Map<String, Object> selected = batches.stream()
            .filter((batch) -> STATUS_RUNNING.equals(stringValue(batch.get("status")).toLowerCase(Locale.ROOT)))
            .findFirst()
            .orElseGet(() -> batches.stream()
                .filter((batch) -> !isBatchTerminal(stringValue(batch.get("status")).toLowerCase(Locale.ROOT)))
                .findFirst()
                .orElse(null));
        if (selected == null) {
            return Map.of();
        }
        Map<String, Object> filters = normalizeMap(selected.get("payload"));
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("batchId", stringValue(selected.get("taskId")));
        payload.put("status", stringValue(selected.get("status")));
        payload.put("type", stringValue(filters.get("type")));
        payload.put("titlegroup", stringValue(filters.get("titleGroup")));
        payload.put("titlePrefix", stringValue(filters.get("titlePrefix")));
        return payload;
    }

    private Map<String, Object> bulkResultToMap(BulkQueueDownloadResult result) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("status", result.status());
        payload.put("message", result.message());
        payload.put("filters", Map.of(
            "type", result.filters().type(),
            "nsfw", result.filters().nsfw(),
            "titlePrefix", result.filters().titlePrefix()
        ));
        payload.put("pagesScanned", result.pagesScanned());
        payload.put("matchedCount", result.matchedCount());
        payload.put("queuedCount", result.queuedCount());
        payload.put("skippedActiveCount", result.skippedActiveCount());
        payload.put("skippedAdultContentCount", result.skippedAdultContentCount());
        payload.put("skippedNoMetadataCount", result.skippedNoMetadataCount());
        payload.put("skippedAmbiguousMetadataCount", result.skippedAmbiguousMetadataCount());
        payload.put("skippedCompletedCount", result.skippedCompletedCount());
        payload.put("skippedCurrentCount", result.skippedCurrentCount());
        payload.put("appendedCount", result.appendedCount());
        payload.put("invalidSourceCount", result.invalidSourceCount());
        payload.put("failedCount", result.failedCount());
        payload.put("taskIds", result.queuedTaskIds());
        payload.put("queuedTaskIds", result.queuedTaskIds());
        payload.put("queuedTitles", result.queuedTitles());
        payload.put("skippedActiveTitles", result.skippedActiveTitles());
        payload.put("skippedAdultContentTitles", result.skippedAdultContentTitles());
        payload.put("skippedNoMetadataTitles", result.skippedNoMetadataTitles());
        payload.put("skippedAmbiguousMetadataTitles", result.skippedAmbiguousMetadataTitles());
        payload.put("skippedCompletedTitles", result.skippedCompletedTitles());
        payload.put("skippedCurrentTitles", result.skippedCurrentTitles());
        payload.put("appendedTitles", result.appendedTitles());
        payload.put("invalidSourceTitles", result.invalidSourceTitles());
        payload.put("failedTitles", result.failedTitles());
        payload.put("completedTaskIds", List.of());
        payload.put("failedTaskIds", List.of());
        payload.put("removedTaskIds", List.of());
        payload.put("missingTaskIds", List.of());
        payload.put("staleTaskIds", List.of());
        payload.put("lastProgressAt", "");
        payload.put("lastFinishedCount", 0);
        payload.put("observedStatuses", Map.of());
        return payload;
    }

    private Map<String, Object> emptyBatchResult(String type, String titleGroup, boolean nsfw) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("status", STATUS_QUEUED);
        result.put("message", "");
        result.put("filters", Map.of("type", type, "nsfw", nsfw, "titlePrefix", titleGroup));
        result.put("taskIds", List.of());
        result.put("queuedTaskIds", List.of());
        result.put("skippedCompletedTitles", List.of());
        result.put("skippedCurrentTitles", List.of());
        result.put("appendedTitles", List.of());
        result.put("invalidSourceTitles", List.of());
        result.put("completedTaskIds", List.of());
        result.put("failedTaskIds", List.of());
        result.put("removedTaskIds", List.of());
        result.put("missingTaskIds", List.of());
        result.put("staleTaskIds", List.of());
        result.put("lastProgressAt", "");
        result.put("lastFinishedCount", 0);
        result.put("observedStatuses", Map.of());
        result.put("attempts", Map.of());
        result.put("approvalAttempts", Map.of());
        result.put("terminalOutcomes", Map.of());
        result.put("discoveryComplete", false);
        return result;
    }

    private Map<String, Object> emptyRunSummary(int count) { return BulkRunSummary.emptyRunSummary(count); }
    private Map<String, Object> buildRunSummary(List<Map<String,Object>> batches) { return BulkRunSummary.buildRunSummary(batches); }

    private synchronized void updateRunStatus(Map<String, Object> job, String status, String message, Map<String, Object> summary) {
        if (!STATUS_RUNNING.equals(status)) downloaderService.closeBulkWindow(stringValue(job.get("jobId")));
        Map<String, Object> updated = new LinkedHashMap<>(requireRun(stringValue(job.get("jobId"))));
        String previousStatus = stringValue(updated.get("status"));
        String runId = stringValue(updated.get("jobId"));
        if (booleanValue(normalizeMap(updated.get("payload")).get("ownerPaused"))) return;
        if (STATUS_CANCELLED.equals(previousStatus) && !STATUS_CANCELLED.equals(status)) {
            throw new BulkRunCancelledException();
        }
        String now = now();
        if (STATUS_PAUSED.equals(status) && !STATUS_PAUSED.equals(previousStatus)) {
            Map<String, Object> payload = new LinkedHashMap<>(normalizeMap(updated.get("payload")));
            payload.put("approvalId", newApprovalId());
            updated.put("payload", payload);
        }
        updated.put("status", status);
        updated.put("message", firstNonBlank(message, status));
        if (!BulkOwnedTaskObservation.sameValue(normalizeMap(updated.get("result")), summary)) {
            Map<String, Object> payload = new LinkedHashMap<>(normalizeMap(updated.get("payload")));
            payload.put("summaryRevision", toInt(payload.get("summaryRevision"), 0) + 1);
            payload.put("summaryUpdatedAt", now); updated.put("payload", payload);
        }
        updated.put("result", summary == null ? Map.of() : summary);
        if (STATUS_RUNNING.equals(status) && !STATUS_RUNNING.equals(previousStatus) && stringValue(updated.get("startedAt")).isBlank()) {
            updated.put("startedAt", now);
        }
        if (isRunTerminal(status)) {
            updated.put("finishedAt", now);
        }
        updated.put("updatedAt", now);
        putJob(runId, updated);
        if (STATUS_COMPLETED.equals(status) || STATUS_FAILED.equals(status)) {
            cancelledRunIds.remove(runId);
        }
    }

    private void safelyUpdateRunAfterFailure(String runId, String status, String message, Exception originalError) {
        try {
            Map<String, Object> job = requireRun(runId);
            updateRunStatus(job, status, message, safeRunSummary(runId, originalError));
        } catch (Exception statusError) {
            logger.error("DOWNLOAD", "Raven could not persist bulk-run failure state.", statusError);
        }
    }

    private Map<String, Object> safeRunSummary(String runId, Exception originalError) {
        try {
            return buildRunSummary(loadBatchTasks(runId));
        } catch (Exception summaryError) {
            logger.warn(
                "DOWNLOAD",
                "Raven could not load bulk-run batches while handling a run failure.",
                "runId=" + runId + " error=" + summaryError.getMessage()
            );
            Map<String, Object> fallback = new LinkedHashMap<>();
            fallback.put("summaryUnavailable", true);
            fallback.put("error", firstNonBlank(
                originalError == null ? "" : originalError.getMessage(),
                summaryError.getMessage(),
                "Raven could not load durable bulk-run batches."
            ));
            return fallback;
        }
    }

    private boolean isDurableBrokerFailure(Exception error) {
        String message = stringValue(error == null ? "" : error.getMessage());
        return message.startsWith("Raven could not persist the durable bulk run.")
            || message.startsWith("Raven could not persist a durable bulk-run batch.")
            || message.startsWith("Raven could not load durable bulk runs.")
            || message.startsWith("Raven could not load durable bulk-run batches.");
    }

    private void throwIfRunCancelled(String runId) {
        if (cancelledRunIds.contains(runId)) {
            throw new BulkRunCancelledException();
        }
        Map<String, Object> job = requireRun(runId);
        if (booleanValue(normalizeMap(job.get("payload")).get("ownerPaused"))) throw new BulkRunNeedsAdminRecoveryException("Owner paused admissions.");
        if (STATUS_CANCELLED.equals(stringValue(job.get("status")).toLowerCase(Locale.ROOT))) {
            throw new BulkRunCancelledException();
        }
    }

    private boolean runCancelled(String runId) {
        return cancelledRunIds.contains(runId) || STATUS_CANCELLED.equals(stringValue(requireRun(runId).get("status")));
    }

    private boolean restoreReady() {
        return gateway.restoreCompletion().isDone() && !gateway.restoreCompletion().isCompletedExceptionally()
            && !gateway.restoreCompletion().isCancelled();
    }

    private String restoreFailure() {
        if (!gateway.restoreCompletion().isCompletedExceptionally()) {
            return "";
        }
        try {
            gateway.restoreCompletion().join();
            return "";
        } catch (RuntimeException error) {
            Throwable cause = error.getCause() == null ? error : error.getCause();
            String message = firstNonBlank(cause.getMessage(), cause.getClass().getSimpleName());
            return message.substring(0, Math.min(500, message.length()));
        }
    }

    private String now() {
        return clock.instant().toString();
    }

    private String newApprovalId() {
        return "approval_" + UUID.randomUUID().toString().replace("-", "");
    }

    private String approvalId(Map<String, Object> job) {
        String saved = stringValue(normalizeMap(job.get("payload")).get("approvalId"));
        return saved.isBlank() ? "approval_legacy_" + BulkRunIdentity.digest(List.of(stringValue(job.get("jobId")),
            stringValue(job.get("status")), stringValue(job.get("updatedAt")))) : saved;
    }

    private Map<String, Object> publicFilters(Map<String, Object> job) {
        Map<String, Object> payload = normalizeMap(job.get("payload"));
        Map<String, Object> filters = new LinkedHashMap<>();
        for (String key : List.of("providerId", "type", "titlegroup", "nsfw", "batchCount", "batchesPerApproval", "autoAdvance", "titleLimit")) {
            if (payload.containsKey(key)) {
                filters.put(key, payload.get(key));
            }
        }
        return filters;
    }

    private synchronized void repairManifest(Map<String, Object> job) {
        String runId = stringValue(job.get("jobId"));
        Map<String, Object> payload = normalizeMap(job.get("payload"));
        Set<String> existingIds = new LinkedHashSet<>();
        loadBatchTasks(runId).forEach((batch) -> existingIds.add(stringValue(batch.get("taskId"))));
        int sortOrder = 0;
        for (String group : resolveTitleGroups(stringValue(payload.get("titlegroup")))) {
            for (String type : resolveTypes(stringValue(payload.get("type")))) {
                String taskId = batchTaskId(runId, type, group);
                if (!existingIds.contains(taskId)) {
                    Map<String, Object> batch = buildBatchTask(runId, stringValue(job.get("requestedBy")), type, group,
                        booleanValue(payload.get("nsfw")), sortOrder, now());
                    if (payload.containsKey("titleLimit")) {
                        Map<String, Object> batchPayload = normalizeMap(batch.get("payload"));
                        batchPayload.put("titleLimit", payload.get("titleLimit"));
                        batch.put("payload", batchPayload);
                    }
                    putBatchTask(runId, batch);
                }
                sortOrder++;
            }
        }
        if (!booleanValue(payload.get("manifestComplete"))) {
            Map<String, Object> current = requireRun(runId);
            Map<String, Object> updatedPayload = new LinkedHashMap<>(normalizeMap(current.get("payload")));
            updatedPayload.put("manifestComplete", true);
            current.put("payload", updatedPayload);
            putJob(runId, current);
        }
    }

    private List<String> resolveTypes(String value) {
        String normalized = stringValue(value).toLowerCase(Locale.ROOT);
        if (normalized.isBlank() || "all".equals(normalized)) {
            return BULK_TYPES;
        }
        String type = switch (normalized) {
            case "manga", "managa" -> "Manga";
            case "manhwa" -> "Manhwa";
            case "manhua" -> "Manhua";
            case "oel" -> "OEL";
            default -> "";
        };
        if (type.isBlank()) {
            throw new IllegalArgumentException("type must be one of all, Manga, Manhwa, Manhua, or OEL.");
        }
        return List.of(type);
    }

    private List<String> resolveTitleGroups(String value) {
        String normalized = stringValue(value).toUpperCase(Locale.ROOT);
        if (normalized.isBlank() || "ALL".equals(normalized)) {
            return TITLE_GROUPS;
        }
        if (normalized.length() == 1 && normalized.charAt(0) >= 'A' && normalized.charAt(0) <= 'Z') {
            return List.of(normalized);
        }
        throw new IllegalArgumentException("titlegroup must be all or a single A-Z letter.");
    }

    private String normalizeRunTypeFilter(String value) {
        return "all".equalsIgnoreCase(stringValue(value)) || stringValue(value).isBlank()
            ? "all"
            : resolveTypes(value).getFirst();
    }

    private String normalizeRunGroupFilter(String value) {
        return "all".equalsIgnoreCase(stringValue(value)) || stringValue(value).isBlank()
            ? "all"
            : resolveTitleGroups(value).getFirst();
    }

    private boolean isTitleTaskStale(Map<String, Object> task) {
        if ("awaiting-conversion".equals(DownloadPipeline.state(task).get("phase"))) return false;
        if (Set.of("waiting-for-encoder", "waiting-for-worker").contains(stringValue(task.get("stage")))) {
            return false;
        }
        return olderThan(firstNonBlank(stringValue(task.get("actualProgressAt")),
            stringValue(task.get("updatedAt")), stringValue(task.get("queuedAt"))), TITLE_PROGRESS_TIMEOUT);
    }

    private boolean olderThan(String timestamp, Duration duration) {
        if (timestamp.isBlank()) {
            return false;
        }
        try {
            return Instant.parse(timestamp).isBefore(clock.instant().minus(duration));
        } catch (Exception ignored) {
            return false;
        }
    }

    private boolean isNonProgressingQueuedTask(String status) {
        return STATUS_QUEUED.equals(status) || "pending".equals(status);
    }

    private void safeCancelTask(String taskId) {
        try {
            downloaderService.cancelTask(taskId);
        } catch (Exception error) {
            logger.warn("DOWNLOAD", "Bulk run could not cancel a stale title task.", "taskId=" + taskId + " error=" + error.getMessage());
        }
    }

    private Map<String, Object> acceptedRetry(Map<String, Object> task) {
        BulkRetryAttemptReceipt receipt = BulkRetryAttemptReceipt.from(task);
        return receipt == null ? Map.of() : receipt.payload();
    }

    private Map<String, Object> retryAttempt(String runId, String batchId, String taskId, int cumulativeAttempt,
                                           int approvalGeneration, int approvalAttempt) {
        String id = "bulk_retry_" + BulkRunIdentity.digest(List.of(runId, batchId, taskId,
            String.valueOf(cumulativeAttempt), String.valueOf(approvalGeneration), String.valueOf(approvalAttempt)));
        return Map.of("attemptId", id, "cumulativeAttempt", cumulativeAttempt,
            "approvalGeneration", approvalGeneration, "approvalAttempt", approvalAttempt);
    }

    private boolean safeRetryTask(String runId, String batchId, String taskId, Map<String, Object> attempt) {
        try {
            downloaderService.retryBulkTask(taskId, runId, batchId, stringValue(attempt.get("attemptId")),
                toInt(attempt.get("cumulativeAttempt"), 0), toInt(attempt.get("approvalGeneration"), 0),
                toInt(attempt.get("approvalAttempt"), 0));
            return true;
        } catch (Exception error) {
            logger.warn("DOWNLOAD", "Bulk run could not retry a failed title task.", "taskId=" + taskId + " error=" + error.getMessage());
            return false;
        }
    }

    private int resolveBatchesPerApproval(Object... values) {
        for (Object value : values) {
            int parsed = toInt(value, 0);
            if (parsed > 0) {
                return Math.min(MAX_BATCHES_PER_APPROVAL, Math.max(DEFAULT_BATCHES_PER_APPROVAL, parsed));
            }
        }
        return DEFAULT_BATCHES_PER_APPROVAL;
    }

    private Map<String, Object> requireRun(String runId) {
        String normalizedRunId = normalizeRunId(runId);
        Map<String, Object> found = findRun(normalizedRunId);
        if (found != null) {
            return found;
        }
        throw new IllegalStateException("Bulk run not found.");
    }

    private Map<String, Object> findRun(String normalizedRunId) {
        for (Map<String, Object> job : loadRunJobs()) {
            if (normalizedRunId.equals(stringValue(job.get("jobId")))) {
                return job;
            }
        }
        return null;
    }

    private List<Map<String, Object>> loadRunJobs() {
        try {
            JsonNode payload = brokerClient.listJobs(OWNER_SERVICE, RUN_JOB_KIND, "");
            if (payload == null || !payload.isArray()) {
                return List.of();
            }
            List<Map<String, Object>> jobs = new ArrayList<>();
            payload.forEach((node) -> {
                Map<String,Object> job = jsonToMap(node);
                job.put("message", firstNonBlank(stringValue(job.get("message")), stringValue(normalizeMap(job.get("payload")).get("statusMessage"))));
                jobs.add(job);
            });
            return jobs;
        } catch (Exception error) {
            throw new IllegalStateException("Raven could not load durable bulk runs.", error);
        }
    }

    private List<Map<String, Object>> loadBatchTasks(String runId) {
        try {
            JsonNode payload = brokerClient.listJobTasks(runId, "", "bulk-batch");
            if (payload == null || !payload.isArray()) {
                return List.of();
            }
            List<Map<String, Object>> batches = new ArrayList<>();
            payload.forEach((node) -> {
                String kind = node.path("payload").path("kind").asText("");
                if (!Set.of("bulk-title-plan", "bulk-discovery-plan", "bulk-selection-plan").contains(kind)) {
                    batches.add(jsonToMap(node));
                }
            });
            batches.sort(Comparator
                .comparingInt((Map<String, Object> batch) -> toInt(batch.get("sortOrder"), Integer.MAX_VALUE))
                .thenComparing((batch) -> stringValue(batch.get("taskId"))));
            return List.copyOf(batches);
        } catch (Exception error) {
            throw new IllegalStateException("Raven could not load durable bulk-run batches.", error);
        }
    }

    private void putJob(String runId, Map<String, Object> payload) {
        try {
            Map<String,Object> durable = new LinkedHashMap<>(payload);
            Map<String,Object> state = new LinkedHashMap<>(normalizeMap(payload.get("payload")));
            state.put("statusMessage", firstNonBlank(stringValue(payload.get("message")), stringValue(state.get("statusMessage"))));
            durable.put("payload", state);
            brokerClient.putJob(runId, durable);
        } catch (Exception error) {
            throw new IllegalStateException("Raven could not persist the durable bulk run.", error);
        }
    }

    private void putBatchTask(String runId, Map<String, Object> payload) {
        try {
            brokerClient.putJobTask(runId, stringValue(payload.get("taskId")), payload);
        } catch (Exception error) {
            throw new IllegalStateException("Raven could not persist a durable bulk-run batch.", error);
        }
    }

    private void sleepBeforeNextPoll() throws InterruptedException {
        TimeUnit.MILLISECONDS.sleep(Math.max(1, pollDelay.toMillis()));
    }

    private String batchTaskId(String runId, String type, String titleGroup) {
        return runId + "_batch_" + titleGroup.toLowerCase(Locale.ROOT) + "_" + type.toLowerCase(Locale.ROOT);
    }

    private boolean isRunTerminal(String status) {
        return STATUS_COMPLETED.equals(status) || STATUS_FAILED.equals(status) || STATUS_CANCELLED.equals(status);
    }

    private boolean isBatchTerminal(String status) {
        return STATUS_COMPLETED.equals(status) || STATUS_FAILED.equals(status) || STATUS_CANCELLED.equals(status);
    }

    private String normalizeRunId(String value) {
        String normalized = stringValue(value);
        if (normalized.isBlank()) {
            throw new IllegalArgumentException("runId is required.");
        }
        return normalized;
    }

    private Map<String, Object> normalizeMap(Object value) {
        if (value instanceof Map<?, ?> map) {
            Map<String, Object> normalized = new LinkedHashMap<>();
            map.forEach((key, entryValue) -> normalized.put(String.valueOf(key), entryValue));
            return normalized;
        }
        return Map.of();
    }

    private List<String> stringList(Object value) {
        if (value instanceof Iterable<?> iterable) {
            List<String> values = new ArrayList<>();
            for (Object entry : iterable) {
                String normalized = stringValue(entry);
                if (!normalized.isBlank()) {
                    values.add(normalized);
                }
            }
            return List.copyOf(values);
        }
        return List.of();
    }

    private Map<String, Object> jsonToMap(JsonNode node) {
        Map<String, Object> output = new LinkedHashMap<>();
        if (node == null || !node.isObject()) {
            return output;
        }
        node.fields().forEachRemaining((entry) -> output.put(entry.getKey(), jsonValue(entry.getValue())));
        return output;
    }

    private Object jsonValue(JsonNode node) {
        if (node == null || node.isNull() || node.isMissingNode()) {
            return null;
        }
        if (node.isObject()) {
            return jsonToMap(node);
        }
        if (node.isArray()) {
            List<Object> values = new ArrayList<>();
            node.forEach((child) -> values.add(jsonValue(child)));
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

    private int toInt(Object value, int fallback) {
        if (value instanceof Number number) {
            return number.intValue();
        }
        try {
            return Integer.parseInt(stringValue(value));
        } catch (NumberFormatException ignored) {
            return fallback;
        }
    }

    private boolean booleanValue(Object value) {
        if (value instanceof Boolean bool) {
            return bool;
        }
        String normalized = stringValue(value).toLowerCase(Locale.ROOT);
        return "true".equals(normalized) || "yes".equals(normalized) || "1".equals(normalized);
    }

    private String stringValue(Object value) {
        return value == null ? "" : String.valueOf(value).trim();
    }

    private String firstNonBlank(String... values) {
        for (String value : values) {
            if (value != null && !value.isBlank()) {
                return value.trim();
            }
        }
        return "";
    }

    private static final class BulkRunCancelledException extends RuntimeException {
    }

    private static final class BulkRunNeedsAdminRecoveryException extends RuntimeException {
        private BulkRunNeedsAdminRecoveryException(String message) {
            super(message);
        }
    }
}
