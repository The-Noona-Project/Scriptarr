package com.scriptarr.raven.library;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.scriptarr.raven.downloader.TitleDetails;
import com.scriptarr.raven.settings.RavenBrokerClient;
import com.scriptarr.raven.settings.RavenNamingSettings;
import com.scriptarr.raven.settings.RavenSettingsService;
import com.scriptarr.raven.support.ScriptarrLogger;
import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Service;

import javax.imageio.ImageIO;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * Sage-brokered Raven library projection and reader implementation.
 */
@Service
public final class LibraryService {
    private static final String DOWNLOADING_FOLDER_NAME = "downloading";
    private static final String DOWNLOADED_FOLDER_NAME = "downloaded";
    private static final String IMPORT_STAGING_FOLDER_NAME = "import-staging";
    private static final String RESCAN_JOB_ID = "raven-library-rescan";
    private static final String RESCAN_TASK_ID = RESCAN_JOB_ID + "_scan";
    private static final int CHAPTER_CHECKPOINT_ATTEMPTS = 3;
    private static final TypeReference<List<LibraryTitle>> TITLE_LIST_TYPE = new TypeReference<>() {
    };
    private static final TypeReference<List<LibraryChapter>> CHAPTER_LIST_TYPE = new TypeReference<>() {
    };

    private final RavenBrokerClient brokerClient;
    private final RavenSettingsService settingsService;
    private final ScriptarrLogger logger;
    private final LibraryIngestService ingestService;
    private final ObjectMapper objectMapper = new ObjectMapper();
    private final AtomicBoolean startupCatalogScanStarted = new AtomicBoolean(false);
    private final ExecutorService startupCatalogScanExecutor = Executors.newSingleThreadExecutor(new StartupScanThreadFactory());
    private final Map<String, ReaderArchiveIndex> readerArchiveIndexes = new ConcurrentHashMap<>();
    private final Map<String, PageValidationResult> readerPageValidations = new ConcurrentHashMap<>();
    private final Map<String, String> ingestTaskStartedAt = new ConcurrentHashMap<>();
    private final LibraryTitleLocks titleOperationLocks = new LibraryTitleLocks();
    private final ChapterRepairPublication chapterRepairs;
    private final MigrationVerificationCursor migrationVerification = new MigrationVerificationCursor();
    private final Object importOperationLock = new Object();

    /**
     * Create the shared Raven library service.
     *
     * @param brokerClient Sage-backed broker client for durable catalog state
     * @param settingsService Sage-backed Raven settings service
     * @param logger shared Raven logger
     */
    @Autowired
    public LibraryService(
        RavenBrokerClient brokerClient,
        RavenSettingsService settingsService,
        ScriptarrLogger logger,
        LibraryIngestService ingestService
    ) {
        this.brokerClient = brokerClient;
        this.settingsService = settingsService;
        this.logger = logger;
        this.ingestService = ingestService;
        this.chapterRepairs = new ChapterRepairPublication(logger.getDownloadsRoot() == null ? Path.of("/downloads") : logger.getDownloadsRoot(),
            ingestService, titleOperationLocks, this::loadTitleById, this::checkpointIngestChapter, this::refreshChapterInventory);
        if (logger.getDownloadsRoot() != null) try { ContentMaintenance.restore(logger.getDownloadsRoot().toAbsolutePath().normalize()); }
        catch (IOException invalidFence) { throw new IllegalStateException("Durable content maintenance could not be restored before writers start.", invalidFence); }
    }

    /**
     * Create a library service with an in-process transcoder for direct unit
     * construction. Spring uses the injectable constructor and real AVIF bean.
     *
     * @param brokerClient Sage-backed broker client
     * @param settingsService Sage-backed Raven settings service
     * @param logger shared Raven logger
     */
    public LibraryService(RavenBrokerClient brokerClient, RavenSettingsService settingsService, ScriptarrLogger logger) {
        this(brokerClient, settingsService, logger, new LibraryIngestService(settingsService, logger, new PassthroughPageTranscoder()));
    }

    /**
     * Start the catalog scan after Raven is ready so large libraries cannot
     * block the web server from exposing health checks during container startup.
     *
     * @param event Spring application-ready event
     */
    @EventListener(ApplicationReadyEvent.class)
    public void initializeCatalog(ApplicationReadyEvent event) {
        if (!startupCatalogScanStarted.compareAndSet(false, true)) {
            return;
        }
        startupCatalogScanExecutor.submit(this::runInitialCatalogScan);
    }

    /**
     * Stop the startup catalog scan worker during Raven shutdown.
     */
    @PreDestroy
    public void shutdownCatalogScanExecutor() {
        startupCatalogScanExecutor.shutdownNow();
        try {
            if (!startupCatalogScanExecutor.awaitTermination(2, TimeUnit.SECONDS)) {
                logger.warn("LIBRARY", "Initial Raven library scan worker did not stop cleanly.");
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    /**
     * List every title currently exposed by Raven.
     *
     * @return immutable title list
     */
    public List<LibraryTitle> listTitles() {
        try {
            JsonNode payload = brokerClient.listLibraryTitles();
            if (payload == null || !payload.isArray()) {
                return List.of();
            }
            return dedupeTitles(objectMapper.convertValue(payload, TITLE_LIST_TYPE)).stream()
                .map(this::normalizeLibraryTitle)
                .toList();
        } catch (Exception error) {
            logger.warn("LIBRARY", "Failed to list Raven titles.", error.getMessage());
            return List.of();
        }
    }

    /**
     * List compact title-card projections for Moon browse and shelf surfaces.
     *
     * @return immutable list with chapter and filesystem details omitted
     */
    public List<Map<String, Object>> listTitleCards() {
        Object titles = listTitleCardPage(Map.of()).get("titles");
        if (titles instanceof List<?> titleList) {
            return titleList.stream()
                .filter(Map.class::isInstance)
                .map((entry) -> new java.util.LinkedHashMap<>((Map<String, Object>) entry))
                .map((entry) -> java.util.Collections.unmodifiableMap(entry))
                .toList();
        }
        return List.of();
    }

    /**
     * List a compact title-card page without materializing chapter rows.
     *
     * @param query card page filters and pagination
     * @return card page payload with titles, counts, and pageInfo
     */
    public Map<String, Object> listTitleCardPage(Map<String, String> query) {
        try {
            JsonNode payload = brokerClient.listLibraryTitleCards(query == null ? Map.of() : query);
            if (payload != null && payload.isObject()) {
                return objectMapper.convertValue(payload, new TypeReference<Map<String, Object>>() {
                });
            }
        } catch (Exception error) {
            logger.warn("LIBRARY", "Failed to list Raven title cards.", error.getMessage());
        }

        return Map.of("titles", List.of(), "pageInfo", Map.of("hasMore", false, "total", 0));
    }

    private Map<String, Object> listCompactTitleCardPage(Map<String, String> query) {
        try {
            JsonNode payload = brokerClient.listLibraryTitleCards(query == null ? Map.of() : query);
            if (payload != null && payload.isObject()) {
                return objectMapper.convertValue(payload, new TypeReference<Map<String, Object>>() {
                });
            }
        } catch (Exception error) {
            logger.warn("LIBRARY", "Failed to list compact Raven title cards.", error.getMessage());
        }
        return Map.of("titles", List.of(), "pageInfo", Map.of("hasMore", false));
    }

    /**
     * List all compact title cards for background/admin work without loading
     * chapter arrays or filesystem roots.
     *
     * @param filters optional card filters such as library type
     * @return immutable compact card rows
     */
    public List<Map<String, Object>> listCompactTitleRows(Map<String, String> filters) {
        List<Map<String, Object>> rows = new ArrayList<>();
        String cursor = "";
        Map<String, String> baseFilters = filters == null ? Map.of() : filters;
        for (int guard = 0; guard < 100; guard += 1) {
            Map<String, String> query = new LinkedHashMap<>(baseFilters);
            query.put("pageSize", "100");
            if (!cursor.isBlank()) {
                query.put("cursor", cursor);
            }
            Map<String, Object> page = listCompactTitleCardPage(query);
            Object titles = page.get("titles");
            if (titles instanceof List<?> titleRows) {
                for (Object entry : titleRows) {
                    if (entry instanceof Map<?, ?> row) {
                        rows.add(normalizeMap(row));
                    }
                }
            }
            Map<String, Object> pageInfo = normalizeMap(page.get("pageInfo"));
            if (!Boolean.TRUE.equals(pageInfo.get("hasMore"))) {
                break;
            }
            String nextCursor = stringValue(pageInfo.get("nextCursor"));
            if (nextCursor.isBlank() || nextCursor.equals(cursor)) {
                break;
            }
            cursor = nextCursor;
        }
        return List.copyOf(rows);
    }

    private List<Map<String, Object>> listAllCompactTitleCards() {
        return listCompactTitleRows(Map.of());
    }

    /**
     * Find a single title by its stable Scriptarr id.
     *
     * @param id title id to resolve
     * @return matching title or {@code null} when it is unknown
     */
    public LibraryTitle findTitle(String id) {
        if (id == null || id.isBlank()) {
            return null;
        }

        try {
            LibraryTitle resolved = loadTitleById(id);
            if (resolved == null) {
                return null;
            }
            String identityKey = titleIdentityKey(resolved);
            if (identityKey.isBlank()) {
                return normalizeLibraryTitle(resolved);
            }
            JsonNode candidates = brokerClient.listLibraryTitleCards(Map.of("identityOf", resolved.id()));
            if (candidates == null || !candidates.path("candidateIds").isArray()) {
                throw new IllegalStateException("Title identity candidates are unavailable.");
            }
            List<LibraryTitle> scoped = new ArrayList<>();
            for (JsonNode candidateId : candidates.path("candidateIds")) {
                LibraryTitle candidate = resolved.id().equals(candidateId.asText()) ? resolved : loadTitleById(candidateId.asText());
                if (candidate == null) throw new IllegalStateException("Title identity candidate disappeared.");
                if (identityKey.equals(titleIdentityKey(candidate))) scoped.add(candidate);
            }
            return dedupeTitles(scoped).stream()
                .filter((candidate) -> identityKey.equals(titleIdentityKey(candidate)))
                .findFirst()
                .orElse(normalizeLibraryTitle(resolved));
        } catch (Exception error) {
            logger.warn("LIBRARY", "Failed to load Raven title.", error.getMessage());
            return null;
        }
    }

    /**
     * Load a title by its stable id without materializing the full catalog.
     *
     * @param id stable title id
     * @return matching title or {@code null} when it is unknown
     */
    public LibraryTitle findTitleById(String id) {
        return loadTitleById(id);
    }

    /** @param taskId durable repair @param titleId canonical title @param chapterId selected chapter @param candidate complete isolated CBZ @param sourceUrl frozen source URL @param chapterNumber frozen catalog number @param cancelled cancellation predicate @param progress conversion progress @return committed repaired chapter @throws Exception when publication cannot be verified */
    public LibraryChapter publishChapterRepair(String taskId, String titleId, String chapterId, Path candidate, String sourceUrl, String chapterNumber,
        BooleanSupplier cancelled, Consumer<IngestProgress> progress) throws Exception {
        return chapterRepairs.publish(taskId, titleId, chapterId, candidate, sourceUrl, chapterNumber, cancelled, progress);
    }

    /** @param taskId approved task @param titleId canonical title @param chapterId selected chapter @return whether its prior publication committed @throws Exception when a pending publication cannot recover */
    public boolean chapterRepairCompleted(String taskId, String titleId, String chapterId) throws Exception {
        return chapterRepairs.completed(taskId, titleId, chapterId);
    }

    /**
     * Retain verified page-gap evidence for an unavailable chapter without changing a readable version.
     * @param titleId canonical owner @param chapterId exact unavailable chapter @param sourceUrl frozen chapter URL
     * @param pages verified source-list length @param missing unavailable positions @param notes source failure facts
     */
    public void recordChapterRepairGap(String titleId, String chapterId, String sourceUrl, int pages, List<Integer> missing, List<String> notes) {
        try (var lease = titleOperationLocks.acquire(titleId)) {
            LibraryTitle title = loadTitleById(titleId);
            if (title == null) throw new IllegalStateException("Repair title is unavailable.");
            LibraryChapter old = title.chapters().stream().filter(c -> c.id().equals(chapterId)).findFirst().orElseThrow();
            if (!java.util.Objects.equals(old.sourceUrl(), sourceUrl)) throw new IllegalStateException("Repair chapter source changed.");
            if (old.available()) return;
            checkpointIngestChapter(titleId, new LibraryChapter(old.id(), old.label(), old.chapterNumber(), 0, old.releaseDate(), false,
                "", old.sourceUrl(), "missing_content", pages, missing.size(), missing, notes, "missing", "", 0, null, "", "", old.updatedAt()));
        }
    }

    /**
     * Restore explicit accepted source gaps without enqueueing work or changing sibling checkpoints.
     * @param titleId current canonical owner
     * @param source frozen source identity
     * @param expected accepted source chapter list
     * @return freshly persisted title, or null when its canonical owner no longer exists
     */
    public LibraryTitle restorePlannedChapterGaps(String titleId, String source, List<Map<String, String>> expected) {
        try (var maintenance = ContentMaintenance.enter("title:" + titleId); var lease = titleOperationLocks.acquire(titleId)) {
            LibraryTitle title = loadTitleById(titleId);
            if (title == null) return null;
            for (LibraryChapter missing : PlannedChapterGaps.absent(title, source, expected, number -> chapterId(title.id(), number))) {
                checkpointIngestChapter(title.id(), missing);
            }
            refreshChapterInventory(titleId);
            return loadTitleById(titleId);
        }
    }

    /** Refresh only summary fields after a source gap or repaired chapter is durably acknowledged. */
    private synchronized void refreshChapterInventory(String titleId) {
        LibraryTitle title = loadTitleById(titleId);
        if (title == null) throw new IllegalStateException("Repair title inventory is unavailable.");
        Map<String, Object> fields = LibraryInventorySummary.fields(title.chapters());
        var snapshot = objectMapper.valueToTree(title);
        if (fields.entrySet().stream().allMatch(e -> objectMapper.valueToTree(e.getValue()).equals(snapshot.path(e.getKey())))) return;
        Map<String, Object> payload = objectMapper.convertValue(title, new TypeReference<>() { }); payload.putAll(fields);
        LibraryTitle saved = upsertTitle(objectMapper.convertValue(payload, LibraryTitle.class));
        var acknowledged = objectMapper.valueToTree(saved);
        if (saved == null || !titleId.equals(saved.id()) || fields.entrySet().stream().anyMatch(e -> !objectMapper.valueToTree(e.getValue()).equals(acknowledged.path(e.getKey())))) {
            throw new IllegalStateException("Repair title inventory was not acknowledged.");
        }
    }

    private LibraryTitle loadTitleById(String id) {
        if (id == null || id.isBlank()) {
            return null;
        }
        try {
            JsonNode payload = brokerClient.getLibraryTitle(id);
            if (payload == null || payload.isMissingNode() || payload.path("error").isTextual()) {
                return null;
            }
            return normalizeLibraryTitle(objectMapper.treeToValue(payload, LibraryTitle.class));
        } catch (Exception error) {
            logger.warn("LIBRARY", "Failed to load Raven title.", error.getMessage());
            return null;
        }
    }

    /**
     * Upsert a title summary, retaining stored artwork when an older checkpoint has none.
     *
     * @param title title payload to store
     * @return updated title payload
     */
    public synchronized LibraryTitle upsertTitle(LibraryTitle title) {
        try {
            if (title.id() == null || title.id().isBlank() || title.id().contains(",")) {
                throw new IllegalArgumentException("One nonblank title identity is required for a title checkpoint.");
            }
            if (stringValue(title.coverUrl()).isBlank()) {
                title = LibraryCoverCheckpoint.preserve(title,
                    brokerClient.listLibraryTitleCards(Map.of("ids", title.id(), "pageSize", "1")));
            }
            Map<String, Object> titlePayload = objectMapper.convertValue(title, new TypeReference<>() {
            });
            titlePayload.remove("chapters");
            JsonNode payload = brokerClient.putLibraryTitle(title.id(), titlePayload);
            return objectMapper.treeToValue(payload, LibraryTitle.class);
        } catch (Exception error) {
            if (error instanceof InterruptedException) Thread.currentThread().interrupt();
            logger.warn("LIBRARY", "Failed to persist Raven title.", error.getMessage());
            throw new IllegalStateException("Failed to persist Raven title.", error);
        }
    }

    /**
     * Fill missing title artwork without replacing chapters or existing artwork.
     *
     * @param titleId existing catalog identity
     * @param coverUrl cover retained in a saved download request
     * @return current title, including its unchanged chapter and ingest state
     */
    public synchronized LibraryTitle retainCoverUrl(String titleId, String coverUrl) {
        LibraryTitle existing = findTitleById(titleId);
        if (existing == null || !stringValue(existing.coverUrl()).isBlank() || stringValue(coverUrl).isBlank()) {
            return existing;
        }
        LibraryTitle updated = existing.withCoverUrl(coverUrl.trim());
        upsertTitle(updated);
        LibraryTitle persisted = findTitleById(titleId);
        return persisted == null ? updated : persisted;
    }

    /**
     * Replace a title's stored chapter list.
     *
     * @param titleId stable title id
     * @param chapters chapter payloads to persist
     * @return persisted chapters
     */
    public synchronized List<LibraryChapter> replaceChapters(String titleId, List<LibraryChapter> chapters) {
        try {
            Map<String, LibraryChapter> previous = chapterCheckpointSnapshot(titleId, chapters);
            List<Map<String, Object>> rows = new ArrayList<>();
            for (LibraryChapter chapter : chapters) {
                Map<String, Object> row = objectMapper.convertValue(chapter, new TypeReference<>() { });
                row.putAll(LibraryChapterCatalogCheckpoint.fields(chapter, previous.get(chapter.id())));
                rows.add(row);
            }
            JsonNode payload = brokerClient.putLibraryChapters(titleId, Map.of("chapters", rows));
            if (payload == null || !payload.isArray()) {
                return chapters;
            }
            return objectMapper.convertValue(payload, CHAPTER_LIST_TYPE);
        } catch (Exception error) {
            logger.warn("LIBRARY", "Failed to persist Raven chapters.", error.getMessage());
            throw new IllegalStateException("Failed to persist Raven chapters.", error);
        }
    }

    /**
     * Persist one chapter checkpoint without replacing sibling chapters.
     *
     * @param titleId stable title id
     * @param chapter chapter checkpoint to persist
     * @return persisted chapter payload
     */
    private LibraryChapter upsertChapter(String titleId, LibraryChapter chapter) {
        try {
            Map<String, LibraryChapter> previous = chapterCheckpointSnapshot(titleId, List.of(chapter));
            Map<String, Object> row = objectMapper.convertValue(chapter, new TypeReference<>() { });
            row.putAll(LibraryChapterCatalogCheckpoint.fields(chapter, previous.get(chapter.id())));
            JsonNode payload = brokerClient.putLibraryChapter(titleId, chapter.id(), Map.of("chapter", row));
            if (payload == null || payload.isMissingNode() || payload.path("error").isTextual()) {
                return chapter;
            }
            return objectMapper.treeToValue(payload, LibraryChapter.class);
        } catch (Exception error) {
            if (error instanceof InterruptedException) {
                Thread.currentThread().interrupt();
            }
            logger.warn("LIBRARY", "Failed to persist Raven chapter checkpoint.", error.getMessage());
            throw new IllegalStateException("Could not save reader-page progress. Retry reader-page ingest from the admin queue.", error);
        }
    }

    /**
     * Read at most one durable chapter list for an ordinary write; non-ready quality checkpoints need no extra read.
     * @param titleId exact durable title identity
     * @param chapters requested ordinary writes
     * @return current durable chapters keyed by identity
     * @throws Exception when a required durable snapshot cannot be read or decoded
     */
    private Map<String, LibraryChapter> chapterCheckpointSnapshot(String titleId, List<LibraryChapter> chapters) throws Exception {
        Map<String, LibraryChapter> previous = new LinkedHashMap<>();
        if (chapters.stream().noneMatch(LibraryChapterCatalogCheckpoint::needsSnapshot)) return previous;
        JsonNode payload = brokerClient.getLibraryTitle(titleId);
        if (payload == null || payload.isMissingNode() || payload.path("error").isTextual()) return previous;
        JsonNode rows = payload.path("chapters");
        if (!rows.isArray()) throw new IOException("The durable chapter checkpoint snapshot is unavailable.");
        for (LibraryChapter chapter : objectMapper.convertValue(rows, CHAPTER_LIST_TYPE)) previous.put(chapter.id(), chapter);
        return previous;
    }

    /**
     * Persist an AVIF ingest checkpoint with bounded retry.
     *
     * @param titleId stable title id
     * @param chapter chapter checkpoint to persist
     * @return persisted chapter payload
     */
    private LibraryChapter checkpointIngestChapter(String titleId, LibraryChapter chapter) {
        RuntimeException lastError = null;
        for (int attempt = 1; attempt <= CHAPTER_CHECKPOINT_ATTEMPTS; attempt += 1) {
            try {
                return upsertChapter(titleId, chapter);
            } catch (RuntimeException error) {
                lastError = error;
                if (attempt >= CHAPTER_CHECKPOINT_ATTEMPTS) {
                    throw error;
                }
                logger.warn(
                    "LIBRARY",
                    "Retrying Raven chapter checkpoint.",
                    "titleId=" + titleId + " chapterId=" + chapter.id() + " attempt=" + attempt + "/" + CHAPTER_CHECKPOINT_ATTEMPTS
                );
                sleepBeforeCheckpointRetry(attempt);
            }
        }
        throw lastError == null
            ? new IllegalStateException("Could not save reader-page progress. Retry reader-page ingest from the admin queue.")
            : lastError;
    }

    /**
     * Back off briefly between checkpoint writes.
     *
     * @param attempt current attempt count
     */
    private void sleepBeforeCheckpointRetry(int attempt) {
        try {
            TimeUnit.MILLISECONDS.sleep(250L * Math.max(1, attempt));
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Could not save reader-page progress. Retry reader-page ingest from the admin queue.", error);
        }
    }

    /**
     * Persist the outcome of a completed Raven download so the reader catalog
     * reflects the promoted files under Raven's managed downloads root.
     *
     * @param titleName human-readable title name
     * @param requestedType requested type from the queue payload
     * @param sourceUrl upstream source URL
     * @param coverUrl optional upstream cover URL
     * @param details scraped title details
     * @param chapters chapter payloads discovered in the promoted folder
     * @param workingRoot temporary in-progress title folder
     * @param downloadRoot final promoted title folder
     * @return persisted title payload
     */
    public synchronized LibraryTitle recordDownloadedTitle(
        String titleName,
        String requestedType,
        String sourceUrl,
        String coverUrl,
        TitleDetails details,
        List<LibraryChapter> chapters,
        Path workingRoot,
        Path downloadRoot
    ) {
        String typeLabel = resolveTypeLabel(requestedType, details);
        String typeSlug = LibraryNaming.normalizeTypeSlug(typeLabel);
        LibraryTitle existing = findMatchingTitle(titleName, sourceUrl, typeSlug, downloadRoot);
        String titleId = existing != null && existing.id() != null && !existing.id().isBlank()
            ? existing.id()
            : UUID.randomUUID().toString();

        List<LibraryChapter> normalizedChapters = enrichAndNormalizeChapters(titleId, existing, chapters);
        TitleQuality titleQuality = summarizeTitleQuality(normalizedChapters);
        LibraryTitle nextTitle = new LibraryTitle(
            titleId,
            firstNonBlank(titleName, existing != null ? existing.title() : "Untitled"),
            LibraryNaming.normalizeMediaType(typeLabel),
            typeLabel,
            typeSlug,
            resolveStatus(existing, details),
            resolveLatestChapter(normalizedChapters),
            existing != null ? existing.coverAccent() : resolveCoverAccent(titleId),
            firstNonBlank(existing != null ? existing.summary() : "", details != null ? details.summary() : ""),
            firstNonBlank(existing != null ? existing.releaseLabel() : "", details != null ? details.released() : ""),
            normalizedChapters.size(),
            normalizedChapters.size(),
            firstNonBlank(existing != null ? existing.author() : "", ""),
            mergeTagLists(
                existing != null ? existing.tags() : List.of(),
                details != null ? details.tags() : List.of()
            ),
            mergeAliases(existing != null ? existing.aliases() : List.of(), details != null ? details.associatedNames() : List.of()),
            existing != null ? existing.metadataProvider() : "",
            existing != null ? existing.metadataMatchedAt() : null,
            details != null && details.relatedSeries() != null && !details.relatedSeries().isEmpty()
                ? details.relatedSeries()
                : (existing != null ? existing.relations() : List.of()),
            firstNonBlank(existing != null ? existing.sourceUrl() : "", sourceUrl),
            firstNonBlank(existing != null ? existing.coverUrl() : "", coverUrl),
            workingRoot != null ? workingRoot.toString() : (existing != null ? existing.workingRoot() : ""),
            downloadRoot != null ? downloadRoot.toString() : (existing != null ? existing.downloadRoot() : ""),
            List.copyOf(normalizedChapters),
            titleQuality.status(),
            titleQuality.cleanChapterCount(),
            titleQuality.partialChapterCount(),
            titleQuality.missingContentCount(),
            titleQuality.summary(),
            existing != null ? existing.updatedAt() : null
        );

        LibraryTitle persisted = upsertTitle(nextTitle);
        String persistedTitleId = persisted != null && persisted.id() != null && !persisted.id().isBlank()
            ? persisted.id()
            : titleId;
        List<LibraryChapter> chaptersToPersist = Objects.equals(persistedTitleId, titleId)
            ? normalizedChapters
            : rekeyChapters(persistedTitleId, enrichAndNormalizeChapters(persistedTitleId, persisted, chapters));
        List<LibraryChapter> persistedChapters = replaceChapters(persistedTitleId, chaptersToPersist);
        return persisted == null
            ? nextTitle
            : new LibraryTitle(
            persisted.id(),
            persisted.title(),
            persisted.mediaType(),
            persisted.libraryTypeLabel(),
            persisted.libraryTypeSlug(),
            persisted.status(),
            persisted.latestChapter(),
            persisted.coverAccent(),
            persisted.summary(),
            persisted.releaseLabel(),
            persisted.chapterCount(),
            persisted.chaptersDownloaded(),
            persisted.author(),
            persisted.tags(),
            persisted.aliases(),
            persisted.metadataProvider(),
            persisted.metadataMatchedAt(),
            persisted.relations(),
            persisted.sourceUrl(),
            persisted.coverUrl(),
            persisted.workingRoot(),
            persisted.downloadRoot(),
            List.copyOf(persistedChapters),
            persisted.qualityStatus(),
            persisted.cleanChapterCount(),
            persisted.partialChapterCount(),
            persisted.missingContentCount(),
            persisted.qualitySummary(),
            persisted.updatedAt()
        );
    }

    /**
     * Persist one downloaded chapter and merge it into an existing title.
     *
     * @param titleName human-readable title name
     * @param requestedType requested type from the queue payload
     * @param sourceUrl upstream source URL
     * @param coverUrl optional upstream cover URL
     * @param details scraped title details
     * @param chapter downloaded chapter payload
     * @param archivePath archive path on disk
     */
    public synchronized void recordDownloadedChapter(
        String titleName,
        String requestedType,
        String sourceUrl,
        String coverUrl,
        TitleDetails details,
        LibraryChapter chapter,
        Path archivePath
    ) {
        Path finalRoot = archivePath != null && archivePath.getParent() != null ? archivePath.getParent() : null;
        Path workingRoot = finalRoot;
        List<LibraryChapter> chapters = new ArrayList<>();
        LibraryTitle existing = findMatchingTitle(titleName, sourceUrl, LibraryNaming.normalizeTypeSlug(resolveTypeLabel(requestedType, details)), finalRoot);
        if (existing != null) {
            chapters.addAll(existing.chapters());
        }
        chapters.removeIf((entry) -> Objects.equals(entry.id(), chapter.id()));
        chapters.add(chapter);
        recordDownloadedTitle(titleName, requestedType, sourceUrl, coverUrl, details, chapters, workingRoot, finalRoot);
    }

    /**
     * Import Raven-visible CBZ files into the canonical downloaded library and
     * immediately run derived-page ingest before the title becomes readable.
     *
     * @param body admin import payload
     * @return import and ingest result payload
     */
    public Map<String, Object> importLibrary(Map<String, Object> body) {
        synchronized (importOperationLock) {
            PreparedImport prepared = prepareLibraryImport(body);
            // Never wait for a title lease while holding the catalog persistence monitor.
            LibraryTitle ingested = ingestTitle(prepared.title().id(), prepared.requestedBy());
            return Map.of("title", ingested, "importedChapters", prepared.chapterCount(), "ingestStatus", ingested.ingestStatus());
        }
    }

    private synchronized PreparedImport prepareLibraryImport(Map<String, Object> body) {
        Map<String, Object> payload = body == null ? Map.of() : body;
        String titleName = stringValue(payload.get("titleName"));
        String existingTitleId = stringValue(payload.get("existingTitleId"));
        String requestedBy = firstNonBlank(stringValue(payload.get("requestedBy")), "scriptarr-admin");
        LibraryTitle existing = existingTitleId.isBlank() ? null : findTitle(existingTitleId);
        if (titleName.isBlank() && existing != null) {
            titleName = existing.title();
        }
        if (titleName.isBlank()) {
            throw new IllegalArgumentException("titleName is required.");
        }

        String typeLabel = LibraryNaming.normalizeTypeLabel(firstNonBlank(
            stringValue(payload.get("libraryType")),
            existing != null ? existing.libraryTypeLabel() : "Manga"
        ));
        String typeSlug = LibraryNaming.normalizeTypeSlug(typeLabel);
        Path downloadsRoot = resolveDownloadsRoot();
        Path downloadRoot = existing != null && existing.downloadRoot() != null && !existing.downloadRoot().isBlank()
            ? Path.of(existing.downloadRoot())
            : downloadsRoot.resolve(DOWNLOADED_FOLDER_NAME).resolve(typeSlug).resolve(LibraryNaming.sanitizeTitleFolder(titleName));
        RavenNamingSettings namingSettings = settingsService.getNamingSettings();
        List<Map<String, Object>> importChapters = objectMapper.convertValue(
            payload.getOrDefault("chapters", List.of()),
            new TypeReference<List<Map<String, Object>>>() {
            }
        );
        if (importChapters.isEmpty()) {
            throw new IllegalArgumentException("At least one chapter sourcePath is required.");
        }

        try (var maintenance = ContentMaintenance.enter(ContentMaintenance.pathKey(downloadRoot))) {
            List<LibraryChapter> chapters = new ArrayList<>(existing != null ? Optional.ofNullable(existing.chapters()).orElse(List.of()) : List.of());
            FilesystemImportOutcome imported = copyImportArchives(titleName, typeLabel, downloadRoot, namingSettings, importChapters);
            chapters.removeIf((chapter) -> imported.chapterNumbers().contains(normalizeStoredChapterNumber(chapter.chapterNumber())));
            chapters.addAll(imported.chapters());

            LibraryTitle title = recordDownloadedTitle(
                titleName,
                typeLabel,
                existing != null ? existing.sourceUrl() : "",
                existing != null ? existing.coverUrl() : "",
                null,
                chapters,
                existing != null && existing.workingRoot() != null && !existing.workingRoot().isBlank() ? Path.of(existing.workingRoot()) : null,
                downloadRoot
            );
            return new PreparedImport(title, requestedBy, imported.chapters().size());
        }
    }

    private record PreparedImport(LibraryTitle title, String requestedBy, int chapterCount) { }

    /**
     * Run or retry AVIF ingest for every chapter in a title.
     *
     * @param titleId title id
     * @param requestedBy actor requesting ingest
     * @return updated title
     */
    public LibraryTitle ingestTitle(String titleId, String requestedBy) {
        return ingestTitle(titleId, requestedBy, () -> false);
    }

    /**
     * Run or retry AVIF ingest for every chapter in a title with cooperative
     * cancellation. Different titles may ingest concurrently, but a single
     * title id remains serialized so two callers cannot publish the same
     * chapter folder at once.
     *
     * @param titleId title id
     * @param requestedBy actor requesting ingest
     * @param cancelled cancellation predicate checked between units of work
     * @return updated title
     */
    public LibraryTitle ingestTitle(String titleId, String requestedBy, BooleanSupplier cancelled) {
        return ingestTitle(titleId, requestedBy, cancelled, progress -> { });
    }

    /**
     * Ingest a title with cancellation and real per-page progress.
     *
     * @param titleId catalog title id
     * @param requestedBy requesting actor
     * @param cancelled cancellation predicate
     * @param progress page and chapter completion callback
     * @return refreshed catalog title
     */
    public LibraryTitle ingestTitle(String titleId, String requestedBy, BooleanSupplier cancelled, Consumer<IngestProgress> progress) {
        return ingestTitle(titleId, requestedBy, cancelled, progress, false);
    }

    /** @param titleId owning title @param requestedBy actor @param cancelled cancellation predicate @param progress actual progress @param migrateToWebp replace valid AVIF only after new WebP succeeds @return preserved or migrated title */
    public LibraryTitle ingestTitle(String titleId, String requestedBy, BooleanSupplier cancelled, Consumer<IngestProgress> progress, boolean migrateToWebp) {
        return ingestTitlePass(titleId, requestedBy, cancelled, progress, migrateToWebp).title();
    }

    /** @param titleId owning title @param requestedBy actor @param cancelled cancellation predicate @param progress actual progress @return explicit chapter-fair outcome whose completion includes fresh final verification */
    MigrationPass ingestMigrationTitle(String titleId, String requestedBy, BooleanSupplier cancelled, Consumer<IngestProgress> progress) {
        return ingestTitlePass(titleId, requestedBy, cancelled, progress, true);
    }

    /** @param titleId owning title @param requestedBy actor @param cancelled cancellation predicate @param progress actual progress @param migrateToWebp migration-only proof reuse @return verified pass result */
    private MigrationPass ingestTitlePass(String titleId, String requestedBy, BooleanSupplier cancelled, Consumer<IngestProgress> progress, boolean migrateToWebp) {
        String normalizedTitleId = firstNonBlank(titleId, "").trim();
        LibraryTitle resolved = loadTitleById(normalizedTitleId); if (resolved != null) normalizedTitleId = resolved.id();
        try (var maintenance = ContentMaintenance.enter(cancelled, "title:" + normalizedTitleId); var lease = titleOperationLocks.acquire(normalizedTitleId)) {
            return ingestTitleLocked(normalizedTitleId, requestedBy, cancelled == null ? () -> false : cancelled, progress == null ? value -> { } : progress, migrateToWebp);
        } catch (java.util.concurrent.CancellationException cancelledWait) {
            migrationVerification.discard(IngestExecutionContext.current(), normalizedTitleId);
            throw new LibraryIngestException("ingest_cancelled", "Reader processing was cancelled while waiting for content maintenance.");
        }
    }

    private MigrationPass ingestTitleLocked(String titleId, String requestedBy, BooleanSupplier cancelled, Consumer<IngestProgress> progress, boolean migrateToWebp) {
        LibraryTitle title = loadTitleById(titleId);
        if (title == null) {
            throw new IllegalArgumentException("Raven title not found.");
        }
        List<LibraryChapter> chapters = new ArrayList<>(Optional.ofNullable(title.chapters()).orElse(List.of()));
        if (chapters.isEmpty()) {
            throw new LibraryIngestException("no_chapters", "Title has no chapters to ingest.");
        }
        String taskId = ingestTaskId(title.id());
        persistIngestTask(taskId, title, "running", "Converting CBZ chapters into reader pages.", 5, requestedBy, "");
        MigrationVerificationCursor.Pass migration = migrateToWebp ? migrationVerification.begin(IngestExecutionContext.current(), title.id(), chapters) : null;
        int completed = migration == null ? 0 : migration.start();
        List<LibraryChapter> updatedChapters = new ArrayList<>(chapters.subList(0, completed));
        int total = chapters.size();
        LibraryChapter finalVerificationFailure = null;
        int lastTaskPercent = 5;
        long lastTaskProgressAt = System.currentTimeMillis();
        try {
            for (int chapterIndex = completed; chapterIndex < chapters.size(); chapterIndex++) {
                LibraryChapter chapter = chapters.get(chapterIndex);
                throwIfIngestCancelled(cancelled);
                if (!chapter.available() || chapter.archivePath() == null || chapter.archivePath().isBlank()) {
                    LibraryChapter missingChapter = withIngestState(chapter, "missing", "", "", 0, null, "");
                    LibraryChapter persistedMissing = checkpointIngestChapter(title.id(), missingChapter);
                    updatedChapters.add(persistedMissing);
                    chapters = mergeChapterUpdate(chapters, persistedMissing);
                    if (migration != null) migration.record(chapterIndex, persistedMissing);
                    completed += 1;
                    continue;
                }
                if (ingestService.canReuseReadyChapter(chapter) && (!migrateToWebp || chapter.ingestRevision().startsWith("webp-"))) {
                    LibraryChapter reusable = reconcileReadyPageCount(chapter);
                    if (reusable != chapter) {
                        reusable = checkpointIngestChapter(title.id(), reusable);
                        chapters = mergeChapterUpdate(chapters, reusable);
                    }
                    updatedChapters.add(reusable);
                    if (migration != null) migration.record(chapterIndex, reusable);
                    completed += 1;
                    progress.accept(new IngestProgress("ingesting", reusable.pageCount(), reusable.pageCount(), completed, total, true));
                    int percent = 10 + (int) Math.floor((completed / (double) total) * 85);
                    if (shouldPersistIngestProgress(percent, lastTaskPercent, lastTaskProgressAt, completed, total)) {
                        persistIngestTask(taskId, title, "running", "Verified " + completed + " of " + total + " chapter(s).", percent, requestedBy, "");
                        lastTaskPercent = percent;
                        lastTaskProgressAt = System.currentTimeMillis();
                    }
                    continue;
                }
                updatedChapters.add(chapter);
                final int completedBeforeChapter = completed;
                LibraryIngestResult result = ingestService.ingestChapter(title, chapter, cancelled, page -> progress.accept(new IngestProgress(page.stage(), page.completedPages(), page.totalPages(), completedBeforeChapter, total, page.advanced(), page.completedSegments(), page.totalSegments())));
                throwIfIngestCancelled(cancelled);
                LibraryChapter readyChapter = withIngestState(
                    chapter,
                    "ready",
                    "",
                    result.revision(),
                    result.pageCount(),
                    result.ingestedAt(),
                    result.manifestPath()
                );
                LibraryChapter persistedReady = result.conversionJobId().isBlank() ? checkpointIngestChapter(title.id(), readyChapter)
                    : ingestService.commitRemoteChapter(title.id(), readyChapter, result);
                updatedChapters.set(updatedChapters.size() - 1, persistedReady);
                chapters = mergeChapterUpdate(chapters, persistedReady);
                if (migration != null) migration.record(chapterIndex, persistedReady);
                completed += 1;
                progress.accept(new IngestProgress("ingesting", result.pageCount(), result.pageCount(), completed, total, true));
                int percent = 10 + (int) Math.floor((completed / (double) total) * 85);
                if (shouldPersistIngestProgress(percent, lastTaskPercent, lastTaskProgressAt, completed, total)) {
                    persistIngestTask(taskId, title, "running", "Ingested " + completed + " of " + total + " chapter(s).", percent, requestedBy, "");
                    lastTaskPercent = percent;
                    lastTaskProgressAt = System.currentTimeMillis();
                }
                if (migrateToWebp) break;
            }
            throwIfIngestCancelled(cancelled);
            boolean pending = migrateToWebp && completed < total;
            if (migrateToWebp && !pending) {
                for (LibraryChapter chapter : chapters) {
                    throwIfIngestCancelled(cancelled);
                    if (!chapter.available() || chapter.archivePath() == null || chapter.archivePath().isBlank()) continue;
                    if (chapter.ingestRevision() == null || !chapter.ingestRevision().startsWith("webp-") || !ingestService.canReuseReadyChapter(chapter)) {
                        finalVerificationFailure = chapter;
                        throw new LibraryIngestException("migration_verification_failed", "Final WebP content verification failed; retry this title from its canonical archives.");
                    }
                }
                migration.discard();
            }
            LibraryTitle refreshed = persistIngestTitleState(title, chapters);
            persistIngestTask(taskId, refreshed, pending ? "queued" : "completed", pending ? "Yielded after a chapter checkpoint." : "Reader-page ingest completed.", pending ? Math.min(95, completed * 100 / total) : 100, requestedBy, "");
            return new MigrationPass(refreshed, pending);
        } catch (LibraryIngestException error) {
            if (migration != null) migration.discard();
            LibraryChapter failedChapter = finalVerificationFailure != null ? finalVerificationFailure : updatedChapters.isEmpty() ? chapters.get(0) : updatedChapters.get(updatedChapters.size() - 1);
            LibraryChapter failedState = withIngestState(
                failedChapter,
                "failed",
                sanitizeError(error.getMessage()),
                failedChapter.ingestRevision(),
                failedChapter.ingestedPageCount(),
                failedChapter.ingestedAt(),
                failedChapter.ingestManifestPath()
            );
            chapters = mergeChapterUpdate(chapters, failureCheckpoint(title.id(), failedChapter, failedState, migrateToWebp || ingestService.remoteRequired()));
            LibraryTitle refreshed = persistIngestTitleState(title, chapters);
            persistIngestTask(taskId, refreshed, "failed", userSafeIngestMessage(error.getMessage()), Math.max(10, completed * 100 / total), requestedBy, error.failureCode());
            throw error;
        } catch (RuntimeException error) {
            if (migration != null) migration.discard();
            LibraryChapter failedChapter = updatedChapters.isEmpty() ? chapters.get(0) : updatedChapters.get(updatedChapters.size() - 1);
            String message = sanitizeError(firstNonBlank(error.getMessage(), "Unexpected reader-page ingest failure."));
            LibraryChapter failedState = withIngestState(
                failedChapter,
                "failed",
                message,
                failedChapter.ingestRevision(),
                failedChapter.ingestedPageCount(),
                failedChapter.ingestedAt(),
                failedChapter.ingestManifestPath()
            );
            chapters = mergeChapterUpdate(chapters, failureCheckpoint(title.id(), failedChapter, failedState, migrateToWebp || ingestService.remoteRequired()));
            LibraryTitle refreshed = persistIngestTitleState(title, chapters);
            persistIngestTask(taskId, refreshed, "failed", userSafeIngestMessage(message), Math.max(10, completed * 100 / total), requestedBy, failureCodeFor(message));
            throw error;
        }
    }

    /** @param title acknowledged catalog snapshot @param pending whether another quantum or final strict sweep is required */
    record MigrationPass(LibraryTitle title, boolean pending) { }

    /**
     * Build the admin-facing ingest backlog payload.
     *
     * @return ingest summary and title rows
     */
    public Map<String, Object> listIngestBacklog() {
        List<Map<String, Object>> rows = listAllCompactTitleCards().stream()
            .map((title) -> {
                Map<String, Object> row = new LinkedHashMap<>();
                row.put("id", firstNonBlank(stringValue(title.get("id")), ""));
                row.put("title", firstNonBlank(stringValue(title.get("title")), "Untitled"));
                row.put("libraryTypeLabel", firstNonBlank(stringValue(title.get("libraryTypeLabel")), "Manga"));
                row.put("libraryTypeSlug", firstNonBlank(stringValue(title.get("libraryTypeSlug")), "manga"));
                row.put("status", firstNonBlank(stringValue(title.get("status")), "active"));
                row.put("ingestStatus", firstNonBlank(stringValue(title.get("ingestStatus")), "pending"));
                row.put("ingestedChapterCount", integerValue(title.get("ingestedChapterCount")));
                row.put("chapterCount", integerValue(title.get("chapterCount")));
                row.put("ingestError", firstNonBlank(stringValue(title.get("ingestError")), ""));
                row.put("updatedAt", firstNonBlank(stringValue(title.get("updatedAt")), ""));
                return Map.copyOf(row);
            })
            .toList();
        long ready = rows.stream().filter((row) -> "ready".equals(row.get("ingestStatus"))).count();
        long failed = rows.stream().filter((row) -> "failed".equals(row.get("ingestStatus"))).count();
        long pending = rows.stream().filter((row) -> !"ready".equals(row.get("ingestStatus")) && !"failed".equals(row.get("ingestStatus"))).count();
        return Map.of(
            "summary", Map.of(
                "totalTitles", rows.size(),
                "readyTitles", ready,
                "pendingTitles", pending,
                "failedTitles", failed,
                "hardware", ingestService.hardwareStatus()
            ),
            "titles", rows
        );
    }

    /**
     * Preserve a current valid reader checkpoint after remote failure or a lost atomic-completion response.
     * A failed strict lookup must never write an older snapshot over an uncertain newer commit.
     * @param titleId exact title
     * @param previous chapter before this conversion
     * @param failed proposed failure state
     * @param preserveReady whether saved-format migration/remote publication requires strict reconciliation
     * @return current ready state or acknowledged failed chapter
     */
    private LibraryChapter failureCheckpoint(String titleId, LibraryChapter previous, LibraryChapter failed, boolean preserveReady) {
        if (preserveReady) {
            try {
                JsonNode title = brokerClient.getLibraryTitle(titleId);
                if (title == null || !title.isObject() || !title.path("chapters").isArray()) throw new IOException("Current reader checkpoint is unavailable.");
                for (JsonNode row : title.path("chapters")) if (previous.id().equals(row.path("id").asText())) {
                    LibraryChapter current = objectMapper.treeToValue(row, LibraryChapter.class);
                    if (ingestService.canReuseReadyChapter(current)) return current;
                }
            } catch (Exception unavailable) { throw new IllegalStateException("Could not reconcile the current reader checkpoint; the older snapshot was not written.", unavailable); }
        }
        return persistFailedChapterCheckpoint(titleId, failed);
    }

    /**
     * Build a lightweight ingest overview for polling active durable type runs.
     * This intentionally avoids loading all compact title rows.
     *
     * @return hardware and stable summary placeholders
     */
    public Map<String, Object> listIngestOverview() {
        return Map.of(
            "summary", Map.of(
                "totalTitles", 0,
                "readyTitles", 0,
                "pendingTitles", 0,
                "failedTitles", 0,
                "hardware", ingestService.hardwareStatus()
            ),
            "titles", List.of()
        );
    }

    /**
     * Verify that a ready chapter still matches its archive and stored AVIF pages.
     *
     * @param chapter catalog chapter
     * @return whether the existing reader pages can be reused
     */
    public boolean isReaderReadyChapter(LibraryChapter chapter) {
        return ingestService.canReuseReadyChapter(chapter);
    }

    /** @return whether this deployment requires distributed WebP workers without local fallback */
    public boolean remoteIngestRequired() { return ingestService.remoteRequired(); }

    /**
     * Resolve reader ingest encoder status.
     *
     * @return current encoder status
     */
    public Map<String, Object> ingestHardwareStatus() {
        return ingestService.hardwareStatus();
    }

    /**
     * List durable Raven ingest task snapshots.
     *
     * @return task rows suitable for Moon queue merging
     */
    public List<Map<String, Object>> listIngestTasks() {
        try {
            JsonNode payload = brokerClient.listDownloadTasks();
            if (payload == null || !payload.isArray()) {
                return List.of();
            }
            List<Map<String, Object>> tasks = objectMapper.convertValue(payload, new TypeReference<List<Map<String, Object>>>() {
            });
            return tasks.stream()
                .filter((task) -> "raven-ingest".equals(stringValue(task.get("providerId")))
                    || "library-ingest".equals(stringValue(normalizeMap(task.get("details")).get("kind"))))
                .toList();
        } catch (Exception error) {
            logger.warn("LIBRARY", "Failed to list Raven ingest tasks.", error.getMessage());
            return List.of();
        }
    }

    /**
     * Apply selected metadata details to a stored Raven title.
     *
     * @param titleId stable title id
     * @param provider metadata provider id
     * @param matchedAt match timestamp
     * @param details metadata detail payload
     * @return updated Raven title
     */
    public synchronized LibraryTitle applyMetadata(String titleId, String provider, String matchedAt, Map<String, Object> details) {
        LibraryTitle existing = findTitle(titleId);
        if (existing == null) {
            return null;
        }

        LibraryTitle updated = new LibraryTitle(
            existing.id(),
            firstNonBlank(stringValue(details.get("title")), existing.title()),
            existing.mediaType(),
            existing.libraryTypeLabel(),
            existing.libraryTypeSlug(),
            firstNonBlank(SeriesLifecycle.normalizeStatus(stringValue(details.get("status"))), existing.status()),
            existing.latestChapter(),
            existing.coverAccent(),
            firstNonBlank(stringValue(details.get("summary")), existing.summary()),
            firstNonBlank(stringValue(details.get("releaseLabel")), existing.releaseLabel()),
            existing.chapterCount(),
            existing.chaptersDownloaded(),
            firstNonBlank(stringValue(details.get("author")), existing.author()),
            details.containsKey("sourceBinding")
                ? objectMapper.convertValue(details.getOrDefault("tags", List.of()), new TypeReference<List<String>>() { })
                : mergeTagLists(existing.tags(), objectMapper.convertValue(details.getOrDefault("tags", List.of()), new TypeReference<List<String>>() { })),
            mergeAliases(existing.aliases(), objectMapper.convertValue(details.getOrDefault("aliases", List.of()), new TypeReference<List<String>>() {
            })),
            provider,
            matchedAt,
            objectMapper.convertValue(details.getOrDefault("relations", existing.relations()), new TypeReference<List<Map<String, String>>>() {
            }),
            existing.sourceUrl(),
            details.containsKey("sourceBinding") ? firstNonBlank(stringValue(details.get("coverUrl")), existing.coverUrl())
                : firstNonBlank(existing.coverUrl(), stringValue(details.get("coverUrl"))),
            existing.workingRoot(),
            existing.downloadRoot(),
            Optional.ofNullable(existing.chapters()).orElse(List.of()),
            existing.qualityStatus(),
            existing.cleanChapterCount(),
            existing.partialChapterCount(),
            existing.missingContentCount(),
            existing.qualitySummary(),
            existing.updatedAt()
        );
        upsertTitle(updated);
        return updated;
    }

    /**
     * Build the reader manifest for a title's available chapters.
     *
     * @param titleId title id to resolve
     * @return reader manifest or {@code null} when the title is unknown
     */
    public ReaderManifest readerManifest(String titleId) {
        LibraryTitle title = findTitle(titleId);
        if (title == null) {
            return null;
        }

        List<LibraryChapter> chapters = Optional.ofNullable(title.chapters()).orElse(List.of()).stream()
            .filter(this::isChapterReadable)
            .sorted(Comparator.comparing((LibraryChapter entry) -> chapterSortKey(entry.chapterNumber())).reversed())
            .toList();
        return new ReaderManifest(title, chapters);
    }

    /**
     * Build the chapter payload used by Moon's native reader.
     *
     * @param titleId title id to resolve
     * @param chapterId chapter id to resolve
     * @return chapter payload or {@code null} when the title or chapter is unknown
     */
    public ReaderChapterPayload readerChapter(String titleId, String chapterId) {
        ReaderManifest manifest = readerManifest(titleId);
        if (manifest == null) {
            return null;
        }

        LibraryChapter chapter = manifest.chapters().stream().filter((entry) -> entry.id().equals(chapterId)).findFirst().orElse(null);
        if (chapter == null) {
            return null;
        }

        int chapterIndex = manifest.chapters().indexOf(chapter);
        int pageCount = resolvePageCount(manifest.title(), chapter);
        List<ReaderPage> pages = ReaderPageDescriptors.describe(chapter, pageCount, ingestService.readerPageMediaType(chapter));

        String previousChapterId = chapterIndex > 0 ? manifest.chapters().get(chapterIndex - 1).id() : null;
        String nextChapterId = chapterIndex + 1 < manifest.chapters().size() ? manifest.chapters().get(chapterIndex + 1).id() : null;
        List<LibraryChapter> readingOrderChapters = manifest.chapters().stream()
            .sorted(Comparator.comparing((LibraryChapter entry) -> chapterSortKey(entry.chapterNumber())))
            .toList();
        int readingOrderIndex = readingOrderChapters.indexOf(chapter);
        if (readingOrderIndex >= 0) {
            previousChapterId = readingOrderIndex > 0 ? readingOrderChapters.get(readingOrderIndex - 1).id() : null;
            nextChapterId = readingOrderIndex + 1 < readingOrderChapters.size() ? readingOrderChapters.get(readingOrderIndex + 1).id() : null;
        }

        return new ReaderChapterPayload(manifest.title(), chapter, pages, previousChapterId, nextChapterId);
    }

    /**
     * Probe a reader page and return redacted diagnostics suitable for Moon.
     *
     * @param titleId title id to resolve
     * @param chapterId chapter id to resolve
     * @param pageIndex zero-based page index to probe
     * @return redacted page probe payload
     */
    public ReaderPageProbe probeReaderPage(String titleId, String chapterId, int pageIndex) {
        ReaderChapterPayload payload = readerChapter(titleId, chapterId);
        if (payload == null || pageIndex < 0 || pageIndex >= (payload == null ? 0 : payload.pages().size())) {
            return new ReaderPageProbe(false, 404, pageIndex, "", 0, false, "missing_page", "ingested");
        }
        ReaderPageReadResult result = resolveReaderPageRead(payload, pageIndex);
        return result.probe();
    }

    /** @param titleId catalog title @param chapterId catalog chapter @param pageIndex logical index @param segment exact segment @param thumbnail complete logical thumbnail @return exact variant status */
    public ReaderPageProbe probeReaderPage(String titleId, String chapterId, int pageIndex, Integer segment, boolean thumbnail) {
        ReaderChapterPayload payload = readerChapter(titleId, chapterId); int selected = segment == null ? 0 : segment;
        if (payload == null || selected < 0) return new ReaderPageProbe(false, 404, pageIndex, "", 0, false, "missing_page", "ingested", selected, thumbnail);
        try {
            Path file = DerivedPageManifest.page(payload.chapter(), pageIndex, segment, thumbnail);
            return new ReaderPageProbe(true, 200, pageIndex, "image", Files.size(file), true, "", "ingested", selected, thumbnail);
        } catch (IOException unavailable) { return new ReaderPageProbe(false, 404, pageIndex, "image", 0, false, "missing_page", "ingested", selected, thumbnail); }
    }

    /** @param titleId catalog title @param chapterId catalog chapter @param pageIndex logical index @param segment exact segment @param thumbnail complete logical thumbnail @return selected saved encoded image or null */
    public RenderedPage renderReaderPage(String titleId, String chapterId, int pageIndex, Integer segment, boolean thumbnail) {
        ReaderChapterPayload payload = readerChapter(titleId, chapterId);
        if (!ReaderPageDescriptors.validSelector(payload, pageIndex, segment, thumbnail)) return null;
        try { return new RenderedPage(ingestService.readIngestedPage(payload.chapter(), pageIndex, segment, thumbnail), ingestService.readerPageMediaType(payload.chapter()), segment == null ? 0 : segment, thumbnail); }
        catch (IOException unavailable) { markReaderPageIssue(payload, pageIndex, "missing_page", segment, thumbnail); return null; }
    }

    /**
     * Render a real archive-backed page when available, or Raven's SVG fallback
     * when the chapter has no imported art yet.
     *
     * @param titleId title id to resolve
     * @param chapterId chapter id to resolve
     * @param pageIndex zero-based page index to render
     * @return binary page payload or {@code null} when the page is unavailable
     */
    public RenderedPage renderReaderPage(String titleId, String chapterId, int pageIndex) {
        ReaderChapterPayload payload = readerChapter(titleId, chapterId);
        if (payload == null || pageIndex < 0 || pageIndex >= payload.pages().size()) {
            return null;
        }

        ReaderPageReadResult result = resolveReaderPageRead(payload, pageIndex);
        if (result.probe().ok() && result.bytes() != null) {
            return new RenderedPage(result.bytes(), result.mediaType());
        }
        if (!result.probe().ok() && "ingested".equals(result.probe().source())) {
            markReaderPageIssue(payload, pageIndex, result.probe().failureCode());
        }

        return null;
    }

    private RenderedPage renderReaderFallbackPage(ReaderChapterPayload payload, int pageIndex, String reason) {
        String message = switch (Optional.ofNullable(reason).orElse("")) {
            case "missing_page" -> "Scriptarr could not find this imported page.";
            case "decode_or_corrupt" -> "Scriptarr found this page, but the image data did not pass validation.";
            default -> "Scriptarr could not load imported page art for this chapter yet.";
        };

        String svg = """
            <svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1700" viewBox="0 0 1200 1700">
              <defs>
                <linearGradient id="bg" x1="0" x2="1" y1="0" y2="1">
                  <stop offset="0%%" stop-color="%s"/>
                  <stop offset="100%%" stop-color="#11161c"/>
                </linearGradient>
              </defs>
              <rect width="1200" height="1700" fill="url(#bg)"/>
              <rect x="74" y="74" width="1052" height="1552" rx="34" fill="rgba(255,255,255,0.08)" stroke="rgba(255,255,255,0.18)"/>
              <text x="120" y="210" fill="rgba(255,255,255,0.72)" font-family="IBM Plex Sans, Arial, sans-serif" font-size="34" letter-spacing="6">SCRIPTARR READER</text>
              <text x="120" y="340" fill="#ffffff" font-family="Space Grotesk, Arial, sans-serif" font-size="96" font-weight="700">%s</text>
              <text x="120" y="430" fill="rgba(255,255,255,0.86)" font-family="IBM Plex Sans, Arial, sans-serif" font-size="44">%s</text>
              <text x="120" y="510" fill="rgba(255,255,255,0.64)" font-family="IBM Plex Sans, Arial, sans-serif" font-size="32">Page %d of %d</text>
              <text x="120" y="650" fill="rgba(255,255,255,0.92)" font-family="IBM Plex Sans, Arial, sans-serif" font-size="56" font-weight="700">Scriptarr reader fallback</text>
              <text x="120" y="740" fill="rgba(255,255,255,0.72)" font-family="IBM Plex Sans, Arial, sans-serif" font-size="34">%s</text>
              <circle cx="960" cy="430" r="150" fill="rgba(255,255,255,0.08)" />
              <circle cx="960" cy="430" r="94" fill="rgba(255,255,255,0.18)" />
              <text x="960" y="450" text-anchor="middle" fill="#ffffff" font-family="Space Grotesk, Arial, sans-serif" font-size="88" font-weight="700">%d</text>
              <text x="120" y="1460" fill="rgba(255,255,255,0.46)" font-family="IBM Plex Sans, Arial, sans-serif" font-size="28">Generated at %s</text>
            </svg>
            """.formatted(
            payload.title().coverAccent(),
            escapeSvg(payload.title().title()),
            escapeSvg(payload.chapter().label()),
            pageIndex + 1,
            payload.pages().size(),
            escapeSvg(message),
            pageIndex + 1,
            Instant.now().toString()
        );

        return new RenderedPage(svg.getBytes(StandardCharsets.UTF_8), "image/svg+xml");
    }

    /**
     * Rescan the downloads root and backfill any discovered CBZ files into
     * Raven's durable title and chapter catalog.
     */
    public void rescanDownloadedFiles() {
        Instant startedAt = Instant.now();
        persistRescanJob("running", "Scanning Raven downloads for imported titles.", startedAt, null, Map.of());
        Path downloadsRoot = logger.getDownloadsRoot();
        if (downloadsRoot == null || !Files.exists(downloadsRoot)) {
            persistRescanJob("completed", "Raven downloads root is empty.", startedAt, Instant.now(), Map.of("titles", 0));
            return;
        }

        try {
            ScanCatalogContext scanContext = buildScanCatalogContext();
            scanManagedDownloadedRoot(downloadsRoot.resolve(DOWNLOADED_FOLDER_NAME), scanContext);
            scanLegacyDownloadedRoot(downloadsRoot, scanContext);
            boolean needsRecovery = scanContext.ownership().hasFailures();
            persistRescanJob(needsRecovery ? "failed" : "completed", needsRecovery
                ? "Raven library rescan requires recovery; see the retained folder diagnostics."
                : "Raven library rescan completed.", startedAt, Instant.now(), scanContext.ownership().result());
        } catch (IOException error) {
            logger.warn("LIBRARY", "Raven import scan failed.", error.getMessage());
            persistRescanJob("failed", error.getMessage(), startedAt, Instant.now(), Map.of("error", error.getMessage(),
                "recoveryRequired", true, "recoveryAction", "retry-library-rescan"));
        }
    }

    /**
     * Convert a human title into a stable slug.
     * This is kept for backward compatibility, but Raven now uses opaque UUIDs
     * for new title records.
     *
     * @param titleName human-readable title
     * @return slugified title id
     */
    public String slugifyTitleId(String titleName) {
        return LibraryNaming.slugifySegment(titleName);
    }

    private FilesystemImportOutcome copyImportArchives(
        String titleName,
        String typeLabel,
        Path downloadRoot,
        RavenNamingSettings namingSettings,
        List<Map<String, Object>> importChapters
    ) {
        try {
            Files.createDirectories(downloadRoot);
            List<LibraryChapter> chapters = new ArrayList<>();
            Set<String> chapterNumbers = new LinkedHashSet<>();
            for (Map<String, Object> chapterPayload : importChapters) {
                String sourcePathValue = stringValue(chapterPayload.get("sourcePath"));
                if (sourcePathValue.isBlank()) {
                    throw new IllegalArgumentException("Each import chapter needs a sourcePath.");
                }
                Path sourcePath = Path.of(sourcePathValue).toAbsolutePath().normalize();
                validateImportSource(sourcePath);
                String chapterNumber = normalizeStoredChapterNumber(firstNonBlank(
                    stringValue(chapterPayload.get("chapterNumber")),
                    LibraryNaming.extractChapterNumber(sourcePath.getFileName().toString(), namingSettings, typeLabel)
                ));
                String archiveName = firstNonBlank(
                    stringValue(chapterPayload.get("fileName")),
                    LibraryNaming.buildChapterArchiveName(
                        namingSettings,
                        titleName,
                        typeLabel,
                        chapterNumber,
                        stringValue(chapterPayload.get("volumeNumber")),
                        countArchivePages(sourcePath),
                        "manual-import"
                    )
                );
                archiveName = archiveName.toLowerCase(Locale.ROOT).endsWith(".cbz") ? archiveName : archiveName + ".cbz";
                Path targetPath = downloadRoot.resolve(LibraryNaming.sanitizeFileName(archiveName)).toAbsolutePath().normalize();
                if (!targetPath.startsWith(downloadRoot.toAbsolutePath().normalize())) {
                    throw new IllegalArgumentException("Import target path escaped the downloaded library root.");
                }
                if (!sourcePath.equals(targetPath)) {
                    Files.copy(sourcePath, targetPath, StandardCopyOption.REPLACE_EXISTING);
                }
                chapterNumbers.add(chapterNumber);
                chapters.add(new LibraryChapter(
                    "",
                    firstNonBlank(stringValue(chapterPayload.get("label")), "Chapter " + chapterNumber),
                    chapterNumber,
                    countArchivePages(targetPath),
                    firstNonBlank(stringValue(chapterPayload.get("releaseDate")), resolveArchiveTimestamp(targetPath)),
                    true,
                    targetPath.toString(),
                    "",
                    null
                ));
            }
            return new FilesystemImportOutcome(List.copyOf(chapters), Set.copyOf(chapterNumbers));
        } catch (IOException error) {
            throw new IllegalStateException("Raven could not copy the imported CBZ files.", error);
        }
    }

    private void validateImportSource(Path sourcePath) {
        Path downloadsRoot = resolveDownloadsRoot();
        Path importRoot = downloadsRoot.resolve(IMPORT_STAGING_FOLDER_NAME).toAbsolutePath().normalize();
        Path downloadedRoot = downloadsRoot.resolve(DOWNLOADED_FOLDER_NAME).toAbsolutePath().normalize();
        if (!Files.exists(sourcePath) || !Files.isRegularFile(sourcePath)) {
            throw new IllegalArgumentException("Import source CBZ does not exist.");
        }
        if (!sourcePath.getFileName().toString().toLowerCase(Locale.ROOT).endsWith(".cbz")) {
            throw new IllegalArgumentException("Import source must be a CBZ file.");
        }
        if (!sourcePath.startsWith(importRoot) && !sourcePath.startsWith(downloadedRoot)) {
            throw new IllegalArgumentException("Import source must be under Raven import-staging or downloaded storage.");
        }
    }

    private Path resolveDownloadsRoot() {
        Path downloadsRoot = logger.getDownloadsRoot();
        return downloadsRoot == null ? Path.of("/downloads") : downloadsRoot.toAbsolutePath().normalize();
    }

    private List<LibraryChapter> mergeChapterUpdate(List<LibraryChapter> chapters, LibraryChapter updatedChapter) {
        return Optional.ofNullable(chapters).orElse(List.of()).stream()
            .map((chapter) -> Objects.equals(chapter.id(), updatedChapter.id()) ? updatedChapter : chapter)
            .toList();
    }

    /**
     * Build a title summary from the latest chapter list.
     *
     * @param title base title payload
     * @param chapters latest chapter payloads
     * @return title summary with aggregate quality and ingest state
     */
    private LibraryTitle buildTitleWithChapters(LibraryTitle title, List<LibraryChapter> chapters) {
        TitleQuality titleQuality = summarizeTitleQuality(chapters);
        return new LibraryTitle(
            title.id(),
            title.title(),
            title.mediaType(),
            title.libraryTypeLabel(),
            title.libraryTypeSlug(),
            title.status(),
            resolveLatestChapter(chapters),
            title.coverAccent(),
            title.summary(),
            title.releaseLabel(),
            chapters.size(),
            chapters.size(),
            title.author(),
            title.tags(),
            title.aliases(),
            title.metadataProvider(),
            title.metadataMatchedAt(),
            title.relations(),
            title.sourceUrl(),
            title.coverUrl(),
            title.workingRoot(),
            title.downloadRoot(),
            List.copyOf(chapters),
            titleQuality.status(),
            titleQuality.cleanChapterCount(),
            titleQuality.partialChapterCount(),
            titleQuality.missingContentCount(),
            titleQuality.summary(),
            Instant.now().toString()
        );
    }

    /**
     * Persist title-level ingest aggregates after per-chapter checkpoints.
     *
     * @param title base title payload
     * @param chapters latest chapter payloads
     * @return persisted title payload with latest chapters attached
     */
    private LibraryTitle persistIngestTitleState(LibraryTitle title, List<LibraryChapter> chapters) {
        LibraryTitle updatedTitle = buildTitleWithChapters(title, chapters);
        LibraryTitle persisted = upsertTitle(updatedTitle);
        return persisted == null ? updatedTitle : new LibraryTitle(
            persisted.id(),
            persisted.title(),
            persisted.mediaType(),
            persisted.libraryTypeLabel(),
            persisted.libraryTypeSlug(),
            persisted.status(),
            persisted.latestChapter(),
            persisted.coverAccent(),
            persisted.summary(),
            persisted.releaseLabel(),
            persisted.chapterCount(),
            persisted.chaptersDownloaded(),
            persisted.author(),
            persisted.tags(),
            persisted.aliases(),
            persisted.metadataProvider(),
            persisted.metadataMatchedAt(),
            persisted.relations(),
            persisted.sourceUrl(),
            persisted.coverUrl(),
            persisted.workingRoot(),
            persisted.downloadRoot(),
            List.copyOf(chapters),
            persisted.qualityStatus(),
            persisted.cleanChapterCount(),
            persisted.partialChapterCount(),
            persisted.missingContentCount(),
            persisted.qualitySummary(),
            persisted.updatedAt()
        );
    }

    private void throwIfIngestCancelled(BooleanSupplier cancelled) {
        if (cancelled != null && cancelled.getAsBoolean()) {
            throw new LibraryIngestException("ingest_cancelled", "AVIF ingest cancelled by admin.");
        }
    }

    /**
     * Best-effort failed checkpoint persistence used when ingest already failed.
     *
     * @param titleId stable title id
     * @param failedChapter failed chapter state
     * @return persisted or local failed chapter state
     */
    private LibraryChapter persistFailedChapterCheckpoint(String titleId, LibraryChapter failedChapter) {
        try {
            return checkpointIngestChapter(titleId, failedChapter);
        } catch (RuntimeException error) {
            logger.warn(
                "LIBRARY",
                "Failed to persist Raven failed-chapter checkpoint.",
                "titleId=" + titleId + " chapterId=" + failedChapter.id() + " reason=" + sanitizeError(error.getMessage())
            );
            return failedChapter;
        }
    }

    private LibraryTitle replaceTitleWithChapters(LibraryTitle title, List<LibraryChapter> chapters) {
        LibraryTitle updatedTitle = buildTitleWithChapters(title, chapters);
        LibraryTitle persisted = upsertTitle(updatedTitle);
        List<LibraryChapter> persistedChapters = replaceChapters(title.id(), chapters);
        return persisted == null ? updatedTitle : new LibraryTitle(
            persisted.id(),
            persisted.title(),
            persisted.mediaType(),
            persisted.libraryTypeLabel(),
            persisted.libraryTypeSlug(),
            persisted.status(),
            persisted.latestChapter(),
            persisted.coverAccent(),
            persisted.summary(),
            persisted.releaseLabel(),
            persisted.chapterCount(),
            persisted.chaptersDownloaded(),
            persisted.author(),
            persisted.tags(),
            persisted.aliases(),
            persisted.metadataProvider(),
            persisted.metadataMatchedAt(),
            persisted.relations(),
            persisted.sourceUrl(),
            persisted.coverUrl(),
            persisted.workingRoot(),
            persisted.downloadRoot(),
            List.copyOf(persistedChapters),
            persisted.qualityStatus(),
            persisted.cleanChapterCount(),
            persisted.partialChapterCount(),
            persisted.missingContentCount(),
            persisted.qualitySummary(),
            persisted.updatedAt()
        );
    }

    private LibraryChapter withIngestState(
        LibraryChapter chapter,
        String status,
        String error,
        String revision,
        int pageCount,
        String ingestedAt,
        String manifestPath
    ) {
        return new LibraryChapter(
            chapter.id(),
            chapter.label(),
            chapter.chapterNumber(),
            "ready".equals(status) ? Math.max(0, pageCount) : Math.max(chapter.pageCount(), pageCount),
            chapter.releaseDate(),
            chapter.available(),
            chapter.archivePath(),
            chapter.sourceUrl(),
            chapter.qualityStatus(),
            chapter.expectedPageCount(),
            chapter.missingPageCount(),
            chapter.missingPages(),
            chapter.qualityNotes(),
            status,
            firstNonBlank(revision, chapter.ingestRevision()),
            Math.max(0, pageCount),
            ingestedAt,
            error,
            firstNonBlank(manifestPath, chapter.ingestManifestPath()),
            Instant.now().toString()
        ).preserveSegmentCheckpointFrom(chapter);
    }

    private void persistIngestTask(
        String taskId,
        LibraryTitle title,
        String status,
        String message,
        int percent,
        String requestedBy,
        String failureCode
    ) {
        try {
            String normalizedStatus = firstNonBlank(status, "queued").toLowerCase(Locale.ROOT);
            String observedAt = Instant.now().toString();
            String startedAt = ingestTaskStartedAt.computeIfAbsent(taskId, (_key) -> observedAt);
            if (!"running".equals(normalizedStatus) && !ingestTaskStartedAt.containsKey(taskId)) {
                startedAt = observedAt;
            }
            Map<String, Object> task = new LinkedHashMap<>();
            task.put("taskId", taskId);
            task.put("titleId", title.id());
            task.put("titleName", title.title());
            task.put("titleUrl", title.sourceUrl() == null ? "" : title.sourceUrl());
            task.put("providerId", "raven-ingest");
            task.put("requestId", "");
            task.put("requestType", title.libraryTypeLabel());
            task.put("requestedBy", firstNonBlank(requestedBy, "scriptarr-raven"));
            task.put("status", status);
            task.put("message", message);
            task.put("percent", Math.max(0, Math.min(100, percent)));
            task.put("queuedAt", startedAt);
            task.put("startedAt", startedAt);
            task.put("updatedAt", observedAt);
            Map<String, Object> details = new LinkedHashMap<>();
            details.put("kind", "library-ingest");
            details.put("libraryTypeLabel", firstNonBlank(title.libraryTypeLabel(), "Manga"));
            details.put("libraryTypeSlug", firstNonBlank(title.libraryTypeSlug(), "manga"));
            details.put("failureCode", firstNonBlank(failureCode, ""));
            details.put("recoveryAction", "retry-ingest");
            details.put("startedAt", startedAt);
            task.put("details", details);
            brokerClient.putDownloadTask(taskId, task);
            if ("completed".equals(normalizedStatus) || "failed".equals(normalizedStatus) || "cancelled".equals(normalizedStatus)) {
                ingestTaskStartedAt.remove(taskId);
            }
        } catch (Exception error) {
            logger.warn("LIBRARY", "Failed to persist Raven ingest task.", error.getMessage());
        }
    }

    private String ingestTaskId(String titleId) {
        return "raven-ingest-" + LibraryNaming.slugifySegment(titleId);
    }

    private String sanitizeError(String value) {
        String normalized = Optional.ofNullable(value).orElse("Raven ingest failed.").replaceAll("[\\r\\n]+", " ").trim();
        return normalized.length() > 240 ? normalized.substring(0, 240) : normalized;
    }

    /**
     * Convert internal broker errors into an admin-actionable queue message.
     *
     * @param value raw failure message
     * @return user-safe failure message
     */
    private String userSafeIngestMessage(String value) {
        String normalized = sanitizeError(value);
        String lower = normalized.toLowerCase(Locale.ROOT);
        if (lower.contains("failed to persist raven chapters")
            || lower.contains("failed to persist raven chapter")
            || lower.contains("could not save reader-page progress")
            || lower.contains("request timed out")
            || lower.contains("sage request timed out")) {
            return "Could not save reader-page progress. Retry reader-page ingest from the admin queue.";
        }
        return normalized;
    }

    private boolean shouldPersistIngestProgress(
        int percent,
        int lastPercent,
        long lastProgressAt,
        int completed,
        int total
    ) {
        if (completed >= total) {
            return true;
        }
        int normalizedPercent = Math.max(0, Math.min(100, percent));
        if (normalizedPercent - lastPercent >= 3) {
            return true;
        }
        return System.currentTimeMillis() - lastProgressAt >= 60_000L;
    }

    /**
     * Classify unexpected AVIF ingest errors for admin recovery payloads.
     *
     * @param value raw failure message
     * @return stable failure code
     */
    private String failureCodeFor(String value) {
        String lower = sanitizeError(value).toLowerCase(Locale.ROOT);
        if (lower.contains("could not save reader-page progress")
            || lower.contains("failed to persist raven chapter")
            || lower.contains("request timed out")
            || lower.contains("sage request timed out")) {
            return "chapter_progress_persist_failed";
        }
        return "unexpected_error";
    }

    private void scanManagedDownloadedRoot(Path downloadedRoot, ScanCatalogContext scanContext) throws IOException {
        if (!Files.exists(downloadedRoot) || !Files.isDirectory(downloadedRoot)) {
            return;
        }

        try (var typeFolders = Files.list(downloadedRoot).filter(Files::isDirectory).sorted()) {
            for (Path typeFolder : typeFolders.toList()) {
                String typeSlug = typeFolder.getFileName().toString();
                try (var titleFolders = Files.list(typeFolder).filter(Files::isDirectory).sorted()) {
                    for (Path titleFolder : titleFolders.toList()) {
                        scanTitleFolder(titleFolder, typeSlug, resolveWorkingRoot(downloadedRoot.getParent(), typeSlug, titleFolder.getFileName().toString()), scanContext);
                    }
                }
            }
        }
    }

    private void scanLegacyDownloadedRoot(Path downloadsRoot, ScanCatalogContext scanContext) throws IOException {
        try (var typeFolders = Files.list(downloadsRoot).filter(Files::isDirectory).sorted()) {
            for (Path typeFolder : typeFolders.toList()) {
                String folderName = typeFolder.getFileName().toString();
                if (DOWNLOADING_FOLDER_NAME.equalsIgnoreCase(folderName)
                    || DOWNLOADED_FOLDER_NAME.equalsIgnoreCase(folderName)
                    || IMPORT_STAGING_FOLDER_NAME.equalsIgnoreCase(folderName)
                    || "logs".equalsIgnoreCase(folderName)) {
                    continue;
                }

                try (var titleFolders = Files.list(typeFolder).filter(Files::isDirectory).sorted()) {
                    for (Path titleFolder : titleFolders.toList()) {
                        scanTitleFolder(titleFolder, folderName, null, scanContext);
                    }
                }
            }
        }
    }

    private ScanCatalogContext buildScanCatalogContext() throws IOException {
        ScanCatalogOwnership ownership = ScanCatalogOwnership.load(brokerClient);
        return new ScanCatalogContext(settingsService.getNamingSettings(), ownership);
    }

    private void scanTitleFolder(Path folder, String rawType, Path workingRoot, ScanCatalogContext scanContext) {
        try (var maintenance = ContentMaintenance.enter(ContentMaintenance.pathKey(folder))) {
            scanTitleFolderUnfenced(folder, rawType, workingRoot, scanContext);
        }
    }

    /** Scan one title only while its actual path writer lease remains held. */
    private void scanTitleFolderUnfenced(Path folder, String rawType, Path workingRoot, ScanCatalogContext scanContext) {
        try {
            String titleName = LibraryNaming.titleFromFolder(folder.getFileName().toString());
            String typeLabel = LibraryNaming.normalizeTypeLabel(rawType);
            String typeSlug = LibraryNaming.normalizeTypeSlug(typeLabel);
            RavenNamingSettings namingSettings = scanContext.namingSettings();
            String existingId = scanContext.ownership().resolve(folder, typeSlug, titleName);
            scanOwnedTitleFolder(folder, workingRoot, scanContext, titleName, typeLabel, typeSlug, namingSettings, existingId);
        } catch (Exception error) {
            scanContext.ownership().recordFailure(folder, error);
            logger.warn("LIBRARY", "Raven import scan could not index a title folder.", error.getMessage());
        }
    }

    /**
     * Scan archives outside the creation monitor and reload late-created owners under their ingest lease.
     * @param folder canonical archive folder
     * @param workingRoot matching temporary download folder
     * @param scanContext complete ownership index and scan diagnostics
     * @param titleName observed folder label
     * @param typeLabel library display type
     * @param typeSlug canonical library type
     * @param namingSettings configured archive naming rules
     * @param existingId freshly resolved canonical owner, or null for serialized creation
     * @throws Exception when ownership, archive verification or persistence fails
     */
    private void scanOwnedTitleFolder(Path folder, Path workingRoot, ScanCatalogContext scanContext, String titleName,
                                     String typeLabel, String typeSlug, RavenNamingSettings namingSettings, String existingId) throws Exception {
        List<LibraryChapter> chapters = new ArrayList<>();
        String titleId = existingId == null || existingId.isBlank() ? UUID.randomUUID().toString() : existingId;

        try (var lease = titleOperationLocks.acquire(titleId)) {
            chapterRepairs.recover(titleId);
            List<Path> archives = listArchiveFiles(folder);
            if (archives.isEmpty() && (existingId == null || existingId.isBlank())) return;
            // A startup ingest may have committed newer chapter state while this scan waited.
            LibraryTitle existing = existingId == null || existingId.isBlank() ? null : loadScanTitle(titleId);
            if (existing != null) scanContext.ownership().assertReloadMatches(folder, titleId, existing.downloadRoot());
            Map<Path, LibraryChapter> knownArchives = new LinkedHashMap<>();
            if (existing != null) for (LibraryChapter chapter : Optional.ofNullable(existing.chapters()).orElse(List.of())) {
                try {
                    if (!stringValue(chapter.archivePath()).isBlank()) knownArchives.putIfAbsent(Path.of(chapter.archivePath()).toAbsolutePath().normalize(), chapter);
                } catch (RuntimeException ignored) { /* Invalid stored paths cannot identify a scanned archive. */ }
            }
            for (Path archive : archives) {
                LibraryChapter known = knownArchives.get(archive.toAbsolutePath().normalize());
                String chapterNumber = known != null && !stringValue(known.chapterNumber()).isBlank() ? known.chapterNumber()
                    : LibraryNaming.extractChapterNumber(archive.getFileName().toString(), namingSettings, typeLabel);
                int pages = countArchivePages(archive);
                ArchiveDownloadEvidence.Quality quality = ArchiveDownloadEvidence.read(archive,
                    known == null || stringValue(known.sourceUrl()).isBlank() ? null : known.sourceUrl(), pages);
                chapters.add(new LibraryChapter(
                    chapterId(titleId, chapterNumber),
                    "Chapter " + chapterNumber,
                    chapterNumber,
                    pages,
                    resolveArchiveTimestamp(archive),
                    true,
                    archive.toString(),
                    known == null ? null : known.sourceUrl(),
                    quality == null ? known == null ? "clean" : known.qualityStatus() : quality.status(),
                    quality == null ? known == null ? pages : known.expectedPageCount() : quality.pages(),
                    quality == null ? known == null ? 0 : known.missingPageCount() : quality.missing().size(),
                    quality == null ? known == null ? List.of() : known.missingPages() : quality.missing(),
                    quality == null ? known == null ? List.of() : known.qualityNotes() : quality.notes(),
                    null
                ));
            }
            chapters = preserveReadyScannedChapters(existing, normalizeChapters(titleId, chapters));
            if (existing != null && scannedTitleIsUnchanged(existing, chapters, folder, workingRoot)) {
                return;
            }
            if (existingId == null || existingId.isBlank()) {
                String currentId;
                // Archive reads must not block unrelated chapter checkpoints. Serialize only the
                // fresh ownership check and new-row write with download/import catalog creation.
                synchronized (this) {
                    currentId = ScanCatalogOwnership.load(brokerClient).resolve(folder, typeSlug, titleName);
                    if (currentId == null || currentId.isBlank()) {
                        persistScannedTitle(folder, workingRoot, scanContext, titleName, typeLabel, typeSlug, titleId, null, chapters);
                        return;
                    }
                    scanContext.ownership().register(folder, typeSlug, titleName, currentId);
                }
                // Discard observations made without the canonical owner's lease and reload it.
                scanOwnedTitleFolder(folder, workingRoot, scanContext, titleName, typeLabel, typeSlug, namingSettings, currentId);
                return;
            }
            persistScannedTitle(folder, workingRoot, scanContext, titleName, typeLabel, typeSlug, titleId, existing, chapters);
        }
    }

    /**
     * Persist one verified scan while its title lease and, for new owners, creation monitor remain held.
     * @param folder canonical archive folder
     * @param workingRoot matching temporary folder
     * @param scanContext ownership index and diagnostics
     * @param titleName observed folder label
     * @param typeLabel library display type
     * @param typeSlug canonical library type
     * @param titleId leased title identity
     * @param existing latest canonical title or null for serialized creation
     * @param chapters verified inventory loaded under the correct ownership scope
     * @throws IOException when canonical ownership changes during persistence
     */
    private void persistScannedTitle(Path folder, Path workingRoot, ScanCatalogContext scanContext, String titleName,
                                    String typeLabel, String typeSlug, String titleId, LibraryTitle existing, List<LibraryChapter> chapters) throws IOException {
        LibraryTitle title = new LibraryTitle(
            titleId,
            existing != null ? existing.title() : titleName,
            LibraryNaming.normalizeMediaType(typeLabel),
            typeLabel,
            typeSlug,
            existing != null ? existing.status() : "active",
            resolveLatestChapter(chapters),
            existing != null ? existing.coverAccent() : resolveCoverAccent(titleId),
            existing != null ? existing.summary() : "",
            existing != null ? existing.releaseLabel() : "",
            chapters.size(),
            (int) chapters.stream().filter(LibraryChapter::available).count(),
            existing != null ? existing.author() : "",
            existing != null ? existing.tags() : List.of(),
            existing != null ? existing.aliases() : List.of(),
            existing != null ? existing.metadataProvider() : "",
            existing != null ? existing.metadataMatchedAt() : null,
            existing != null ? existing.relations() : List.of(),
            existing != null ? existing.sourceUrl() : "",
            existing != null ? existing.coverUrl() : "",
            workingRoot != null ? workingRoot.toString() : (existing != null ? existing.workingRoot() : ""),
            folder.toString(),
            List.copyOf(chapters),
            existing != null ? existing.updatedAt() : null
        );
        LibraryTitle persisted = upsertTitle(title);
        String persistedTitleId = persisted != null && persisted.id() != null && !persisted.id().isBlank()
            ? persisted.id()
            : titleId;
        if (!Objects.equals(persistedTitleId, titleId)) throw new IOException("Canonical scan ownership changed during creation; retry the scan.");
        replaceChapters(persistedTitleId, chapters);
        scanContext.ownership().register(folder, typeSlug, titleName, persistedTitleId);
    }

    private List<LibraryChapter> preserveReadyScannedChapters(LibraryTitle existing, List<LibraryChapter> scanned) {
        return ScanChapterReconciler.merge(existing, scanned, ingestService::canReuseReadyChapter, this::reconcileReadyPageCount);
    }

    private LibraryChapter reconcileReadyPageCount(LibraryChapter chapter) {
        // Call only after validating its existing archive, manifest and reader pages; this never re-encodes.
        return chapter.pageCount() == chapter.ingestedPageCount() ? chapter : withIngestState(chapter, chapter.ingestStatus(),
            chapter.ingestError(), chapter.ingestRevision(), chapter.ingestedPageCount(), chapter.ingestedAt(), chapter.ingestManifestPath());
    }

    private boolean sameArchivePath(String stored, Path archive) {
        try { return !stringValue(stored).isBlank() && Path.of(stored).toAbsolutePath().normalize().equals(archive.toAbsolutePath().normalize()); }
        catch (RuntimeException error) { return false; }
    }

    /**
     * Reload the indexed canonical identity under its title lease; an unavailable owner is never absence.
     * @param titleId exact canonical owner selected by the scan index
     * @return current canonical title
     * @throws IOException when the owner is missing, changed or unavailable
     */
    private LibraryTitle loadScanTitle(String titleId) throws IOException {
        try {
            JsonNode payload = brokerClient.getLibraryTitle(titleId);
            if (payload == null || !payload.isObject() || payload.has("error") || !payload.path("chapters").isArray()
                || !payload.has("downloadRoot") || (!payload.path("downloadRoot").isTextual() && !payload.path("downloadRoot").isNull())
                || payload.path("title").asText("").isBlank() || !titleId.equals(payload.path("id").asText(""))) {
                throw new IOException("The indexed Raven catalog owner is unavailable.");
            }
            return normalizeLibraryTitle(objectMapper.treeToValue(payload, LibraryTitle.class));
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt(); throw new IOException("Raven catalog owner reload was interrupted.", interrupted);
        } catch (RuntimeException error) {
            throw new IOException("The indexed Raven catalog owner could not be loaded.", error);
        }
    }

    private boolean scannedTitleIsUnchanged(LibraryTitle existing, List<LibraryChapter> scannedChapters, Path folder, Path workingRoot) {
        if (existing == null || scannedChapters == null) {
            return false;
        }
        if (!sameArchivePath(existing.downloadRoot(), folder)) {
            return false;
        }
        if (workingRoot != null && !sameArchivePath(existing.workingRoot(), workingRoot)) {
            return false;
        }
        List<LibraryChapter> existingChapters = Optional.ofNullable(existing.chapters()).orElse(List.of());
        if (existingChapters.size() != scannedChapters.size()) {
            return false;
        }
        Map<String, String> archiveByChapterNumber = new LinkedHashMap<>();
        Map<String, Integer> pagesByChapterNumber = new LinkedHashMap<>();
        Map<String, LibraryChapter> qualityByChapterNumber = new LinkedHashMap<>();
        for (LibraryChapter chapter : existingChapters) {
            archiveByChapterNumber.put(normalizeStoredChapterNumber(chapter.chapterNumber()), stringValue(chapter.archivePath()));
            pagesByChapterNumber.put(normalizeStoredChapterNumber(chapter.chapterNumber()), chapter.pageCount());
            qualityByChapterNumber.put(normalizeStoredChapterNumber(chapter.chapterNumber()), chapter);
        }
        for (LibraryChapter chapter : scannedChapters) {
            String chapterNumber = normalizeStoredChapterNumber(chapter.chapterNumber());
            if (!Objects.equals(archiveByChapterNumber.get(chapterNumber), stringValue(chapter.archivePath()))
                || pagesByChapterNumber.getOrDefault(chapterNumber, -1) != chapter.pageCount()) {
                return false;
            }
            LibraryChapter previous = qualityByChapterNumber.get(chapterNumber);
            if (previous == null || !Objects.equals(previous.qualityStatus(), chapter.qualityStatus())
                || previous.expectedPageCount() != chapter.expectedPageCount() || !Objects.equals(previous.missingPages(), chapter.missingPages())
                || !Objects.equals(previous.qualityNotes(), chapter.qualityNotes())) return false;
        }
        return true;
    }

    private List<Path> listArchiveFiles(Path folder) throws IOException {
        try (var archives = Files.list(folder)) {
            return archives
                .filter(Files::isRegularFile)
                .filter((path) -> path.getFileName().toString().toLowerCase(Locale.ROOT).endsWith(".cbz"))
                .sorted()
                .toList();
        }
    }

    private String resolveArchiveTimestamp(Path archive) {
        if (archive == null) {
            return null;
        }

        try {
            return Files.getLastModifiedTime(archive).toInstant().toString();
        } catch (IOException ignored) {
            return null;
        }
    }

    private Path resolveWorkingRoot(Path downloadsRoot, String typeSlug, String titleFolder) {
        if (downloadsRoot == null) {
            return null;
        }
        return downloadsRoot.resolve(DOWNLOADING_FOLDER_NAME).resolve(typeSlug).resolve(titleFolder);
    }

    private List<LibraryTitle> dedupeTitles(List<LibraryTitle> titles) {
        Map<String, LibraryTitle> deduped = new LinkedHashMap<>();
        for (LibraryTitle candidate : Optional.ofNullable(titles).orElse(List.of())) {
            if (candidate == null) {
                continue;
            }
            String identityKey = titleIdentityKey(candidate);
            if (identityKey.isBlank()) {
                deduped.put("id:" + Optional.ofNullable(candidate.id()).orElse(UUID.randomUUID().toString()), candidate);
                continue;
            }
            LibraryTitle existing = deduped.get(identityKey);
            deduped.put(identityKey, existing == null ? candidate : mergeDuplicateTitles(existing, candidate));
        }
        return List.copyOf(deduped.values());
    }

    private String titleIdentityKey(LibraryTitle title) {
        if (title == null) {
            return "";
        }

        String normalizedType = Optional.ofNullable(title.libraryTypeSlug()).orElse("").trim();
        String normalizedTitle = LibraryNaming.slugifySegment(title.title());
        if (!normalizedTitle.isBlank() && !normalizedType.isBlank()) {
            return "title:" + normalizedType + ":" + normalizedTitle;
        }

        String normalizedSource = Optional.ofNullable(title.sourceUrl()).orElse("").trim();
        if (!normalizedSource.isBlank() && !normalizedType.isBlank()) {
            return "source:" + normalizedType + ":" + normalizedSource;
        }

        String normalizedRoot = Optional.ofNullable(title.downloadRoot()).orElse("").trim();
        if (!normalizedRoot.isBlank()) {
            return "root:" + normalizedRoot;
        }

        return "";
    }

    private LibraryTitle mergeDuplicateTitles(LibraryTitle left, LibraryTitle right) {
        LibraryTitle preferred = titleRichnessScore(right) > titleRichnessScore(left) ? right : left;
        LibraryTitle secondary = preferred == left ? right : left;
        List<LibraryChapter> mergedChapters = mergeChapterLists(
            preferred.id(),
            Optional.ofNullable(preferred.chapters()).orElse(List.of()),
            Optional.ofNullable(secondary.chapters()).orElse(List.of())
        );
        TitleQuality titleQuality = summarizeTitleQuality(mergedChapters);

        return new LibraryTitle(
            preferred.id(),
            firstNonBlank(preferred.title(), secondary.title()),
            firstNonBlank(preferred.mediaType(), secondary.mediaType()),
            firstNonBlank(preferred.libraryTypeLabel(), secondary.libraryTypeLabel()),
            firstNonBlank(preferred.libraryTypeSlug(), secondary.libraryTypeSlug()),
            firstNonBlank(
                SeriesLifecycle.normalizeStatus(preferred.status()),
                SeriesLifecycle.normalizeStatus(secondary.status())
            ),
            resolveLatestChapter(mergedChapters),
            firstNonBlank(preferred.coverAccent(), secondary.coverAccent()),
            preferLongerText(preferred.summary(), secondary.summary()),
            preferLongerText(preferred.releaseLabel(), secondary.releaseLabel()),
            maxInt(preferred.chapterCount(), secondary.chapterCount(), mergedChapters.size()),
            maxInt(preferred.chaptersDownloaded(), secondary.chaptersDownloaded(), mergedChapters.size()),
            preferLongerText(preferred.author(), secondary.author()),
            mergeTagLists(preferred.tags(), secondary.tags()),
            mergeAliases(preferred.aliases(), secondary.aliases()),
            firstNonBlank(preferred.metadataProvider(), secondary.metadataProvider()),
            firstNonBlank(preferred.metadataMatchedAt(), secondary.metadataMatchedAt()),
            chooseRelationList(preferred.relations(), secondary.relations()),
            firstNonBlank(preferred.sourceUrl(), secondary.sourceUrl()),
            firstNonBlank(preferred.coverUrl(), secondary.coverUrl()),
            firstNonBlank(preferred.workingRoot(), secondary.workingRoot()),
            firstNonBlank(preferred.downloadRoot(), secondary.downloadRoot()),
            List.copyOf(mergedChapters),
            titleQuality.status(),
            titleQuality.cleanChapterCount(),
            titleQuality.partialChapterCount(),
            titleQuality.missingContentCount(),
            titleQuality.summary(),
            firstNonBlank(preferred.updatedAt(), secondary.updatedAt())
        );
    }

    private LibraryTitle normalizeLibraryTitle(LibraryTitle title) {
        if (title == null) {
            return null;
        }

        return new LibraryTitle(
            title.id(),
            title.title(),
            title.mediaType(),
            title.libraryTypeLabel(),
            title.libraryTypeSlug(),
            SeriesLifecycle.normalizeStatus(title.status()),
            title.latestChapter(),
            title.coverAccent(),
            title.summary(),
            title.releaseLabel(),
            title.chapterCount(),
            title.chaptersDownloaded(),
            title.author(),
            title.tags(),
            title.aliases(),
            title.metadataProvider(),
            title.metadataMatchedAt(),
            title.relations(),
            title.sourceUrl(),
            title.coverUrl(),
            title.workingRoot(),
            title.downloadRoot(),
            title.chapters(),
            title.qualityStatus(),
            title.cleanChapterCount(),
            title.partialChapterCount(),
            title.missingContentCount(),
            title.qualitySummary(),
            title.updatedAt()
        );
    }

    private Map<String, Object> toTitleCard(LibraryTitle title) {
        Map<String, Object> card = new LinkedHashMap<>();
        card.put("id", firstNonBlank(title.id(), ""));
        card.put("title", firstNonBlank(title.title(), "Untitled"));
        card.put("mediaType", firstNonBlank(title.mediaType(), "manga"));
        card.put("libraryTypeLabel", firstNonBlank(title.libraryTypeLabel(), firstNonBlank(title.mediaType(), "Manga")));
        card.put("libraryTypeSlug", firstNonBlank(title.libraryTypeSlug(), LibraryNaming.normalizeTypeSlug(title.mediaType())));
        card.put("status", SeriesLifecycle.normalizeStatus(title.status()));
        card.put("latestChapter", firstNonBlank(title.latestChapter(), "Unknown"));
        card.put("coverAccent", firstNonBlank(title.coverAccent(), "#4f8f88"));
        card.put("coverUrl", firstNonBlank(title.coverUrl(), ""));
        card.put("coverThumbUrl", "");
        card.put("sourceUrl", firstNonBlank(title.sourceUrl(), ""));
        card.put("summary", compactText(title.summary(), 280));
        card.put("releaseLabel", firstNonBlank(title.releaseLabel(), ""));
        card.put("chapterCount", Math.max(0, title.chapterCount()));
        card.put("chaptersDownloaded", Math.max(0, title.chaptersDownloaded()));
        card.put("author", firstNonBlank(title.author(), ""));
        card.put("tags", compactStrings(title.tags(), 8));
        card.put("aliases", compactStrings(title.aliases(), 8));
        card.put("metadataProvider", firstNonBlank(title.metadataProvider(), ""));
        card.put("metadataMatchedAt", firstNonBlank(title.metadataMatchedAt(), ""));
        card.put("updatedAt", firstNonBlank(title.updatedAt(), ""));
        card.put("qualityStatus", firstNonBlank(title.qualityStatus(), "clean"));
        card.put("cleanChapterCount", Math.max(0, title.cleanChapterCount()));
        card.put("partialChapterCount", Math.max(0, title.partialChapterCount()));
        card.put("missingContentCount", Math.max(0, title.missingContentCount()));
        card.put("qualitySummary", compactText(title.qualitySummary(), 180));
        return Map.copyOf(card);
    }

    private List<String> compactStrings(List<String> values, int max) {
        List<String> normalized = new ArrayList<>();
        Set<String> seen = new LinkedHashSet<>();
        for (String value : Optional.ofNullable(values).orElse(List.of())) {
            String entry = firstNonBlank(value, "");
            if (entry.isBlank()) {
                continue;
            }
            String key = entry.toLowerCase(Locale.ROOT);
            if (seen.add(key)) {
                normalized.add(entry);
            }
            if (normalized.size() >= Math.max(0, max)) {
                break;
            }
        }
        return List.copyOf(normalized);
    }

    private String compactText(String value, int maxLength) {
        String normalized = firstNonBlank(value, "");
        int limit = Math.max(0, maxLength);
        if (limit == 0 || normalized.length() <= limit) {
            return normalized;
        }
        return normalized.substring(0, Math.max(0, limit - 3)).trim() + "...";
    }

    private int titleRichnessScore(LibraryTitle title) {
        if (title == null) {
            return 0;
        }

        int score = 0;
        if (title.coverUrl() != null && !title.coverUrl().isBlank()) {
            score += 8;
        }
        if (title.sourceUrl() != null && !title.sourceUrl().isBlank()) {
            score += 6;
        }
        if (title.summary() != null && !title.summary().isBlank()) {
            score += 4;
        }
        if (title.releaseLabel() != null && !title.releaseLabel().isBlank()) {
            score += 2;
        }
        if (title.author() != null && !title.author().isBlank()) {
            score += 2;
        }
        if (title.metadataProvider() != null && !title.metadataProvider().isBlank()) {
            score += 2;
        }
        score += Math.min(4, Optional.ofNullable(title.chapters()).orElse(List.of()).size());
        return score;
    }

    private List<LibraryChapter> mergeChapterLists(String titleId, List<LibraryChapter> primary, List<LibraryChapter> secondary) {
        Map<String, LibraryChapter> chaptersByNumber = new LinkedHashMap<>();
        for (LibraryChapter chapter : Optional.ofNullable(secondary).orElse(List.of())) {
            String chapterNumber = normalizeStoredChapterNumber(chapter == null ? "" : chapter.chapterNumber());
            if (!chapterNumber.isBlank()) {
                chaptersByNumber.put(chapterNumber, chapter);
            }
        }
        for (LibraryChapter chapter : Optional.ofNullable(primary).orElse(List.of())) {
            String chapterNumber = normalizeStoredChapterNumber(chapter == null ? "" : chapter.chapterNumber());
            if (chapterNumber.isBlank()) {
                continue;
            }
            LibraryChapter existing = chaptersByNumber.get(chapterNumber);
            chaptersByNumber.put(
                chapterNumber,
                existing == null ? chapter : mergeDuplicateChapter(titleId, existing, chapter)
            );
        }
        return normalizeChapters(titleId, new ArrayList<>(chaptersByNumber.values()));
    }

    private LibraryChapter mergeDuplicateChapter(String titleId, LibraryChapter left, LibraryChapter right) {
        LibraryChapter preferred = chapterRichnessScore(right) > chapterRichnessScore(left) ? right : left;
        LibraryChapter secondary = preferred == left ? right : left;
        String normalizedChapterNumber = firstNonBlank(preferred.chapterNumber(), secondary.chapterNumber());
        return new LibraryChapter(
            firstNonBlank(preferred.id(), firstNonBlank(secondary.id(), chapterId(titleId, normalizedChapterNumber))),
            firstNonBlank(preferred.label(), secondary.label()),
            normalizedChapterNumber,
            maxInt(preferred.pageCount(), secondary.pageCount()),
            firstNonBlank(preferred.releaseDate(), secondary.releaseDate()),
            preferred.available() || secondary.available(),
            firstNonBlank(preferred.archivePath(), secondary.archivePath()),
            firstNonBlank(preferred.sourceUrl(), secondary.sourceUrl()),
            worstChapterQuality(preferred.qualityStatus(), secondary.qualityStatus()),
            maxInt(preferred.expectedPageCount(), secondary.expectedPageCount()),
            maxInt(preferred.missingPageCount(), secondary.missingPageCount()),
            mergeMissingPages(preferred.missingPages(), secondary.missingPages()),
            mergeQualityNotes(preferred.qualityNotes(), secondary.qualityNotes()),
            firstNonBlank(preferred.ingestStatus(), secondary.ingestStatus()),
            firstNonBlank(preferred.ingestRevision(), secondary.ingestRevision()),
            maxInt(preferred.ingestedPageCount(), secondary.ingestedPageCount()),
            firstNonBlank(preferred.ingestedAt(), secondary.ingestedAt()),
            firstNonBlank(preferred.ingestError(), secondary.ingestError()),
            firstNonBlank(preferred.ingestManifestPath(), secondary.ingestManifestPath()),
            firstNonBlank(preferred.updatedAt(), secondary.updatedAt())
        ).preserveSegmentCheckpointFrom(preferred).preserveSegmentCheckpointFrom(secondary);
    }

    private int chapterRichnessScore(LibraryChapter chapter) {
        if (chapter == null) {
            return 0;
        }

        int score = 0;
        if (chapter.archivePath() != null && !chapter.archivePath().isBlank()) {
            score += 5;
        }
        if (chapter.sourceUrl() != null && !chapter.sourceUrl().isBlank()) {
            score += 4;
        }
        if (chapter.releaseDate() != null && !chapter.releaseDate().isBlank()) {
            score += 1;
        }
        score += Math.max(0, chapter.pageCount());
        return score;
    }

    private List<String> mergeTagLists(List<String> primaryValues, List<String> secondaryValues) {
        Map<String, String> merged = new LinkedHashMap<>();
        for (String value : Optional.ofNullable(primaryValues).orElse(List.of())) {
            String normalized = normalizeDisplayTag(value);
            if (!normalized.isBlank()) {
                merged.putIfAbsent(normalized.toLowerCase(Locale.ROOT), normalized);
            }
        }
        for (String value : Optional.ofNullable(secondaryValues).orElse(List.of())) {
            String normalized = normalizeDisplayTag(value);
            if (!normalized.isBlank()) {
                merged.putIfAbsent(normalized.toLowerCase(Locale.ROOT), normalized);
            }
        }
        return List.copyOf(merged.values());
    }

    private List<Map<String, String>> chooseRelationList(List<Map<String, String>> primaryRelations, List<Map<String, String>> secondaryRelations) {
        if (primaryRelations != null && !primaryRelations.isEmpty()) {
            return primaryRelations;
        }
        return Optional.ofNullable(secondaryRelations).orElse(List.of());
    }

    private int maxInt(int first, int second) {
        return Math.max(first, second);
    }

    private int maxInt(int first, int second, int third) {
        return Math.max(Math.max(first, second), third);
    }

    private LibraryTitle findMatchingTitle(String titleName, String sourceUrl, String typeSlug, Path downloadRoot) {
        String requestedSource = Optional.ofNullable(sourceUrl).orElse("").trim();
        String requestedType = Optional.ofNullable(typeSlug).orElse("").trim();
        String requestedTitleSlug = LibraryNaming.slugifySegment(titleName);
        String requestedDownloadRoot = downloadRoot == null ? "" : downloadRoot.toString();

        for (LibraryTitle candidate : listTitles()) {
            if (candidate == null) {
                continue;
            }
            if (!requestedDownloadRoot.isBlank() && requestedDownloadRoot.equals(candidate.downloadRoot())) {
                return candidate;
            }
            if (!requestedSource.isBlank()
                && requestedSource.equals(candidate.sourceUrl())
                && Objects.equals(Optional.ofNullable(candidate.libraryTypeSlug()).orElse(""), requestedType)) {
                return candidate;
            }
            if (LibraryNaming.slugifySegment(candidate.title()).equals(requestedTitleSlug)
                && Objects.equals(Optional.ofNullable(candidate.libraryTypeSlug()).orElse(""), requestedType)) {
                return candidate;
            }
        }
        return null;
    }

    private List<LibraryChapter> normalizeChapters(String titleId, List<LibraryChapter> chapters) {
        Map<String, LibraryChapter> chapterByNumber = new LinkedHashMap<>();
        for (LibraryChapter chapter : Optional.ofNullable(chapters).orElse(List.of())) {
            if (chapter == null) {
                continue;
            }
            String chapterNumber = normalizeStoredChapterNumber(chapter.chapterNumber());
            if (chapterNumber.isBlank()) {
                continue;
            }
            chapterByNumber.put(chapterNumber, new LibraryChapter(
                firstNonBlank(chapter.id(), chapterId(titleId, chapterNumber)),
                firstNonBlank(chapter.label(), "Chapter " + chapterNumber),
                chapterNumber,
                Math.max(0, chapter.pageCount()),
                chapter.releaseDate(),
                chapter.available(),
                chapter.archivePath(),
                chapter.sourceUrl(),
                normalizeChapterQuality(chapter.qualityStatus()),
                Math.max(0, chapter.expectedPageCount()),
                Math.max(0, chapter.missingPageCount()),
                Optional.ofNullable(chapter.missingPages()).orElse(List.of()),
                Optional.ofNullable(chapter.qualityNotes()).orElse(List.of()),
                chapter.ingestStatus(),
                chapter.ingestRevision(),
                chapter.ingestedPageCount(),
                chapter.ingestedAt(),
                chapter.ingestError(),
                chapter.ingestManifestPath(),
                chapter.updatedAt()
            ).preserveSegmentCheckpointFrom(chapter));
        }

        return chapterByNumber.values().stream()
            .sorted(Comparator.comparing((LibraryChapter entry) -> chapterSortKey(entry.chapterNumber())).reversed())
            .toList();
    }

    private List<LibraryChapter> rekeyChapters(String titleId, List<LibraryChapter> chapters) {
        return normalizeChapters(titleId, Optional.ofNullable(chapters).orElse(List.of()).stream()
            .map((chapter) -> new LibraryChapter(
                firstNonBlank(chapterId(titleId, chapter.chapterNumber()), chapter.id()),
                chapter.label(),
                chapter.chapterNumber(),
                chapter.pageCount(),
                chapter.releaseDate(),
                chapter.available(),
                chapter.archivePath(),
                chapter.sourceUrl(),
                chapter.qualityStatus(),
                chapter.expectedPageCount(),
                chapter.missingPageCount(),
                chapter.missingPages(),
                chapter.qualityNotes(),
                chapter.ingestStatus(),
                chapter.ingestRevision(),
                chapter.ingestedPageCount(),
                chapter.ingestedAt(),
                chapter.ingestError(),
                chapter.ingestManifestPath(),
                chapter.updatedAt()
            ).preserveSegmentCheckpointFrom(chapter))
            .toList());
    }

    private List<LibraryChapter> enrichAndNormalizeChapters(String titleId, LibraryTitle existing, List<LibraryChapter> chapters) {
        Map<String, LibraryChapter> existingByChapter = new LinkedHashMap<>();
        if (existing != null) {
            for (LibraryChapter chapter : Optional.ofNullable(existing.chapters()).orElse(List.of())) {
                if (chapter == null || chapter.chapterNumber() == null || chapter.chapterNumber().isBlank()) {
                    continue;
                }
                existingByChapter.put(normalizeStoredChapterNumber(chapter.chapterNumber()), chapter);
            }
        }

        List<LibraryChapter> merged = new ArrayList<>();
        for (LibraryChapter chapter : Optional.ofNullable(chapters).orElse(List.of())) {
            if (chapter == null) {
                continue;
            }
            String chapterNumber = normalizeStoredChapterNumber(chapter.chapterNumber());
            LibraryChapter persisted = existingByChapter.get(chapterNumber);
            LibraryChapter ingestSource = chapter.archivePath() != null && !chapter.archivePath().isBlank() ? chapter : persisted;
            merged.add(new LibraryChapter(
                firstNonBlank(chapter.id(), persisted != null ? persisted.id() : ""),
                firstNonBlank(chapter.label(), persisted != null ? persisted.label() : "Chapter " + chapterNumber),
                chapterNumber,
                chapter.pageCount() > 0 ? chapter.pageCount() : (persisted != null ? persisted.pageCount() : 1),
                firstNonBlank(chapter.releaseDate(), persisted != null ? persisted.releaseDate() : ""),
                chapter.available() || (persisted != null && persisted.available()),
                firstNonBlank(chapter.archivePath(), persisted != null ? persisted.archivePath() : ""),
                firstNonBlank(chapter.sourceUrl(), persisted != null ? persisted.sourceUrl() : ""),
                worstChapterQuality(chapter.qualityStatus(), persisted != null ? persisted.qualityStatus() : ""),
                Math.max(chapter.expectedPageCount(), persisted != null ? persisted.expectedPageCount() : 0),
                Math.max(chapter.missingPageCount(), persisted != null ? persisted.missingPageCount() : 0),
                mergeMissingPages(chapter.missingPages(), persisted != null ? persisted.missingPages() : List.of()),
                mergeQualityNotes(chapter.qualityNotes(), persisted != null ? persisted.qualityNotes() : List.of()),
                ingestSource != null ? ingestSource.ingestStatus() : "pending",
                ingestSource != null ? ingestSource.ingestRevision() : "",
                ingestSource != null ? ingestSource.ingestedPageCount() : 0,
                ingestSource != null ? ingestSource.ingestedAt() : null,
                ingestSource != null ? ingestSource.ingestError() : "",
                ingestSource != null ? ingestSource.ingestManifestPath() : "",
                firstNonBlank(chapter.updatedAt(), persisted != null ? persisted.updatedAt() : "")
            ).preserveSegmentCheckpointFrom(ingestSource));
        }
        return normalizeChapters(titleId, merged);
    }

    private String resolveTypeLabel(String requestedType, TitleDetails details) {
        if (details != null && details.type() != null && !details.type().isBlank()) {
            return LibraryNaming.normalizeTypeLabel(details.type());
        }
        return LibraryNaming.normalizeTypeLabel(requestedType);
    }

    private String resolveStatus(LibraryTitle existing, TitleDetails details) {
        if (details != null && details.status() != null && !details.status().isBlank()) {
            return firstNonBlank(
                SeriesLifecycle.normalizeStatus(details.status()),
                firstNonBlank(existing != null ? existing.status() : "", "active")
            );
        }
        return existing != null && existing.status() != null && !existing.status().isBlank() ? existing.status() : "active";
    }

    private boolean isChapterReadable(LibraryChapter chapter) {
        return chapter != null
            && chapter.available()
            && "ready".equals(Optional.ofNullable(chapter.ingestStatus()).orElse("").trim().toLowerCase(Locale.ROOT))
            && DerivedPageManifest.supported(chapter.ingestRevision())
            && chapter.ingestedPageCount() > 0
            && chapter.ingestManifestPath() != null
            && !chapter.ingestManifestPath().isBlank();
    }

    private int resolvePageCount(LibraryTitle title, LibraryChapter chapter) {
        if (isChapterReadable(chapter)) {
            return Math.max(0, chapter.ingestedPageCount());
        }
        return 0;
    }

    private int countArchivePages(Path archivePath) {
        try { return ArchiveImageEntries.count(archivePath); }
        catch (Exception error) { return 0; }
    }

    private ReaderPageReadResult resolveReaderPageRead(ReaderChapterPayload payload, int pageIndex) {
        LibraryChapter chapter = payload.chapter();
        String mediaType = ingestService.readerPageMediaType(chapter);

        try {
            byte[] bytes = ingestService.readIngestedPage(chapter, pageIndex);
            if (bytes == null || bytes.length == 0) {
                return failedReaderPageRead(pageIndex, mediaType, "missing_page", "ingested");
            }
            return new ReaderPageReadResult(
                bytes,
                mediaType,
                new ReaderPageProbe(true, 200, pageIndex, contentTypeFamily(mediaType), bytes.length, true, "", "ingested")
            );
        } catch (Exception error) {
            logger.warn("LIBRARY", "Failed to read ingested reader page.", error.getMessage());
            return failedReaderPageRead(pageIndex, mediaType, "unknown", "ingested");
        }
    }

    private ReaderPageReadResult failedReaderPageRead(int pageIndex, String mediaType, String failureCode, String source) {
        return new ReaderPageReadResult(
            null,
            mediaType == null || mediaType.isBlank() ? "application/octet-stream" : mediaType,
            new ReaderPageProbe(false, "missing_page".equals(failureCode) ? 404 : 422, pageIndex, contentTypeFamily(mediaType), 0, false, failureCode, source)
        );
    }

    private PageValidationResult validateReaderPageBytes(byte[] bytes, String mediaType) {
        if (bytes == null || bytes.length == 0) {
            return new PageValidationResult(false, "decode_or_corrupt");
        }
        String normalized = Optional.ofNullable(mediaType).orElse("").toLowerCase(Locale.ROOT);
        if (normalized.contains("svg")) {
            String sample = new String(bytes, 0, Math.min(bytes.length, 512), StandardCharsets.UTF_8).toLowerCase(Locale.ROOT);
            return sample.contains("<svg") ? new PageValidationResult(true, "") : new PageValidationResult(false, "decode_or_corrupt");
        }
        if (normalized.contains("jpeg") || normalized.contains("jpg") || normalized.contains("png") || normalized.contains("gif")) {
            try {
                return ImageIO.read(new ByteArrayInputStream(bytes)) == null
                    ? new PageValidationResult(false, "decode_or_corrupt")
                    : new PageValidationResult(true, "");
            } catch (IOException error) {
                return new PageValidationResult(false, "decode_or_corrupt");
            }
        }
        return new PageValidationResult(true, "");
    }

    private PageValidationResult validateReaderPageBytesCached(
        Path archivePath,
        int pageIndex,
        byte[] bytes,
        String mediaType
    ) throws IOException {
        String key = readerArchiveIndexKey(archivePath) + "#" + pageIndex;
        PageValidationResult cached = readerPageValidations.get(key);
        if (cached != null) {
            return cached;
        }
        PageValidationResult validation = validateReaderPageBytes(bytes, mediaType);
        if (readerPageValidations.size() > 4096) {
            readerPageValidations.clear();
        }
        readerPageValidations.put(key, validation);
        return validation;
    }

    private String contentTypeFamily(String mediaType) {
        String normalized = Optional.ofNullable(mediaType).orElse("").toLowerCase(Locale.ROOT);
        if (normalized.startsWith("image/")) {
            return "image";
        }
        return normalized.isBlank() ? "" : "binary";
    }

    private byte[] readArchivePage(LibraryTitle title, Path archivePath, int pageIndex) throws IOException {
        ReaderArchiveIndex index = readerArchiveIndex(title, archivePath);
        if (pageIndex < 0 || pageIndex >= index.entries().size()) {
            return null;
        }
        String entryName = index.entries().get(pageIndex).name();
        try (ZipFile zipFile = new ZipFile(archivePath.toFile())) {
            ZipEntry entry = zipFile.getEntry(entryName);
            if (entry == null) {
                return null;
            }
            try (InputStream stream = zipFile.getInputStream(entry)) {
                return stream.readAllBytes();
            }
        }
    }

    private String resolvePageMediaType(LibraryTitle title, LibraryChapter chapter, int pageIndex) {
        return ingestService.readerPageMediaType(chapter);
    }

    private void markReaderPageIssue(ReaderChapterPayload payload, int pageIndex, String failureCode) {
        markReaderPageIssue(payload, pageIndex, failureCode, null, false);
    }

    /** Recheck the exact failed variant after obtaining writer ownership, including same-revision repairs. */
    private void markReaderPageIssue(ReaderChapterPayload payload, int pageIndex, String failureCode, Integer segment, boolean thumbnail) {
        String titleId = payload.title().id();
        try (var maintenance = ContentMaintenance.enter("title:" + titleId); var lease = titleOperationLocks.acquire(titleId)) {
            synchronized (this) {
                LibraryTitle current = findTitleById(titleId);
                if (current == null) return;
                LibraryChapter chapter = Optional.ofNullable(current.chapters()).orElse(List.of()).stream()
                    .filter(value -> Objects.equals(value.id(), payload.chapter().id())).findFirst().orElse(null);
                if (chapter == null || !chapter.available() || !"ready".equals(chapter.ingestStatus())
                    || !Objects.equals(chapter.ingestRevision(), payload.chapter().ingestRevision())
                    || !Objects.equals(chapter.ingestManifestPath(), payload.chapter().ingestManifestPath())
                    || !Objects.equals(chapter.archivePath(), payload.chapter().archivePath())
                    || !Objects.equals(chapter.updatedAt(), payload.chapter().updatedAt())
                    || chapter.ingestedPageCount() != payload.chapter().ingestedPageCount()) return;
                try {
                    byte[] restored = ingestService.readIngestedPage(chapter, pageIndex, segment, thumbnail);
                    if (restored != null && restored.length > 0) return;
                } catch (IOException stillMissing) { /* The exact saved variant is still unavailable under the title lease. */ }
                markReaderPageIssueLocked(new ReaderChapterPayload(current, chapter, payload.pages(), null, null), pageIndex, failureCode);
            }
        } catch (Exception unavailable) {
            logger.warn("LIBRARY", "Reader quality checkpoint was fenced or unavailable.", unavailable.getMessage());
        }
    }

    /** Checkpoint only a fresh matching chapter while its actual writer and catalog leases remain held. */
    private void markReaderPageIssueLocked(ReaderChapterPayload payload, int pageIndex, String failureCode) {
        LibraryTitle title = payload.title();
        LibraryChapter chapter = payload.chapter();
        int pageNumber = pageIndex + 1;
        if (Optional.ofNullable(chapter.missingPages()).orElse(List.of()).contains(pageNumber)
            && !"clean".equals(normalizeChapterQuality(chapter.qualityStatus()))
            && !(chapter.ingestRevision().startsWith("webp-") && "ready".equals(chapter.ingestStatus()))) {
            return;
        }

        List<Integer> missingPages = mergeMissingPages(chapter.missingPages(), List.of(pageNumber));
        List<String> qualityNotes = mergeQualityNotes(
            chapter.qualityNotes(),
            List.of("Reader page " + pageNumber + " failed validation: " + firstNonBlank(failureCode, "unknown") + ".")
        );
        Instant checkpointTime = Instant.now();
        try {
            Instant nextStoredSecond = Instant.parse(Optional.ofNullable(chapter.updatedAt()).orElse(""))
                .truncatedTo(java.time.temporal.ChronoUnit.SECONDS).plusSeconds(1);
            if (checkpointTime.isBefore(nextStoredSecond)) checkpointTime = nextStoredSecond;
        } catch (java.time.DateTimeException legacyTimestamp) { /* Legacy rows may omit a parseable checkpoint time. */ }
        LibraryChapter updatedChapter = new LibraryChapter(
            chapter.id(),
            chapter.label(),
            chapter.chapterNumber(),
            chapter.pageCount(),
            chapter.releaseDate(),
            chapter.available(),
            chapter.archivePath(),
            chapter.sourceUrl(),
            "possible_missing_page",
            Math.max(Math.max(chapter.expectedPageCount(), chapter.pageCount()), payload.pages().size()),
            missingPages.size(),
            missingPages,
            qualityNotes,
            chapter.ingestRevision().startsWith("webp-") ? "failed" : chapter.ingestStatus(),
            chapter.ingestRevision(),
            chapter.ingestedPageCount(),
            chapter.ingestedAt(),
            chapter.ingestRevision().startsWith("webp-") ? "A saved reader page is missing; retry reader-page ingest from the canonical archive." : chapter.ingestError(),
            chapter.ingestManifestPath(),
            checkpointTime.toString()
        ).preserveSegmentCheckpointFrom(chapter);
        List<LibraryChapter> nextChapters = Optional.ofNullable(title.chapters()).orElse(List.of()).stream()
            .map((entry) -> Objects.equals(entry.id(), chapter.id()) ? updatedChapter : entry)
            .toList();
        TitleQuality titleQuality = summarizeTitleQuality(nextChapters);
        LibraryTitle updatedTitle = new LibraryTitle(
            title.id(),
            title.title(),
            title.mediaType(),
            title.libraryTypeLabel(),
            title.libraryTypeSlug(),
            title.status(),
            resolveLatestChapter(nextChapters),
            title.coverAccent(),
            title.summary(),
            title.releaseLabel(),
            nextChapters.size(),
            title.chaptersDownloaded(),
            title.author(),
            title.tags(),
            title.aliases(),
            title.metadataProvider(),
            title.metadataMatchedAt(),
            title.relations(),
            title.sourceUrl(),
            title.coverUrl(),
            title.workingRoot(),
            title.downloadRoot(),
            nextChapters,
            titleQuality.status(),
            titleQuality.cleanChapterCount(),
            titleQuality.partialChapterCount(),
            titleQuality.missingContentCount(),
            titleQuality.summary(),
            Instant.now().toString()
        );
        try {
            upsertTitle(updatedTitle);
            upsertChapter(title.id(), updatedChapter);
        } catch (Exception error) {
            logger.warn("LIBRARY", "Failed to persist reader page quality marker.", error.getMessage());
        }
    }

    private TitleQuality summarizeTitleQuality(List<LibraryChapter> chapters) {
        int total = Optional.ofNullable(chapters).orElse(List.of()).size();
        int clean = 0;
        int partial = 0;
        int missing = 0;
        for (LibraryChapter chapter : Optional.ofNullable(chapters).orElse(List.of())) {
            String quality = normalizeChapterQuality(chapter == null ? "" : chapter.qualityStatus());
            if (chapter == null || !chapter.available() || "missing_content".equals(quality)) {
                missing++;
            } else if ("possible_missing_page".equals(quality)) {
                partial++;
            } else {
                clean++;
            }
        }
        String status;
        if (total > 0 && clean / (double) total < 0.80d) {
            status = "bad_source";
        } else if (missing > 0) {
            status = "missing_content";
        } else if (partial > 0) {
            status = "possible_missing_page";
        } else {
            status = "clean";
        }
        String summary = total > 0 ? clean + "/" + total + " clean downloads" : "";
        return new TitleQuality(status, clean, partial, missing, summary);
    }

    private String normalizeChapterQuality(String value) {
        String normalized = Optional.ofNullable(value).orElse("").trim().toLowerCase(Locale.ROOT).replace('-', '_');
        return switch (normalized) {
            case "missing_content", "bad_source" -> "missing_content";
            case "possible_missing_page", "partial" -> "possible_missing_page";
            default -> "clean";
        };
    }

    private String worstChapterQuality(String first, String second) {
        String left = normalizeChapterQuality(first);
        String right = normalizeChapterQuality(second);
        if ("missing_content".equals(left) || "missing_content".equals(right)) {
            return "missing_content";
        }
        if ("possible_missing_page".equals(left) || "possible_missing_page".equals(right)) {
            return "possible_missing_page";
        }
        return "clean";
    }

    private List<Integer> mergeMissingPages(List<Integer> first, List<Integer> second) {
        Set<Integer> values = new LinkedHashSet<>();
        for (Integer value : Optional.ofNullable(first).orElse(List.of())) {
            if (value != null && value > 0) {
                values.add(value);
            }
        }
        for (Integer value : Optional.ofNullable(second).orElse(List.of())) {
            if (value != null && value > 0) {
                values.add(value);
            }
        }
        return List.copyOf(values);
    }

    private List<String> mergeQualityNotes(List<String> first, List<String> second) {
        Set<String> values = new LinkedHashSet<>();
        for (String value : Optional.ofNullable(first).orElse(List.of())) {
            if (value != null && !value.isBlank()) {
                values.add(value.trim());
            }
        }
        for (String value : Optional.ofNullable(second).orElse(List.of())) {
            if (value != null && !value.isBlank()) {
                values.add(value.trim());
            }
        }
        return List.copyOf(values);
    }

    private String resolveLatestChapter(List<LibraryChapter> chapters) {
        return chapters.stream()
            .map(LibraryChapter::chapterNumber)
            .filter(Objects::nonNull)
            .max(Comparator.comparing(this::chapterSortKey))
            .orElse("");
    }

    private String chapterSortKey(String value) {
        try {
            return String.format(Locale.ROOT, "%012.3f", Double.parseDouble(Optional.ofNullable(value).orElse("0")));
        } catch (NumberFormatException ignored) {
            return Optional.ofNullable(value).orElse("").trim();
        }
    }

    private String normalizeStoredChapterNumber(String value) {
        if (value == null || value.isBlank()) {
            return "";
        }
        try {
            return new java.math.BigDecimal(value.trim()).stripTrailingZeros().toPlainString();
        } catch (NumberFormatException ignored) {
            return value.trim();
        }
    }

    private String chapterId(String titleId, String chapterNumber) {
        return titleId + "-c" + Optional.ofNullable(chapterNumber).orElse("0").replace('.', '-');
    }

    private List<String> mergeAliases(List<String> existingAliases, List<String> incomingAliases) {
        List<String> merged = new ArrayList<>(Optional.ofNullable(existingAliases).orElse(List.of()));
        for (String alias : Optional.ofNullable(incomingAliases).orElse(List.of())) {
            if (alias != null && !alias.isBlank() && !merged.contains(alias)) {
                merged.add(alias);
            }
        }
        return List.copyOf(merged);
    }

    private String normalizeDisplayTag(String value) {
        if (value == null) {
            return "";
        }
        return value.trim()
            .replaceAll("[\\p{Punct}\\s]+", " ")
            .replaceAll("\\s+", " ")
            .trim();
    }

    private String resolveCoverAccent(String titleId) {
        int hash = Math.abs(Optional.ofNullable(titleId).orElse("scriptarr").hashCode());
        String[] accents = {"#4f8f88", "#de5d29", "#4a78d4", "#8d6bf0", "#f08a5b"};
        return accents[hash % accents.length];
    }

    private String stringValue(Object value) {
        return value == null ? "" : String.valueOf(value).trim();
    }

    private int integerValue(Object value) {
        if (value instanceof Number number) {
            return number.intValue();
        }
        try {
            return Integer.parseInt(stringValue(value));
        } catch (NumberFormatException error) {
            return 0;
        }
    }

    private Map<String, Object> normalizeMap(Object value) {
        if (value instanceof Map<?, ?> map) {
            Map<String, Object> normalized = new LinkedHashMap<>();
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                if (entry.getKey() != null) {
                    normalized.put(String.valueOf(entry.getKey()), entry.getValue());
                }
            }
            return normalized;
        }
        return Map.of();
    }

    private String preferLongerText(String primary, String fallback) {
        String left = Optional.ofNullable(primary).orElse("").trim();
        String right = Optional.ofNullable(fallback).orElse("").trim();
        if (left.isBlank()) {
            return right;
        }
        if (right.isBlank()) {
            return left;
        }
        return right.length() > left.length() ? right : left;
    }

    private String firstNonBlank(String primary, String fallback) {
        return primary != null && !primary.isBlank() ? primary : Optional.ofNullable(fallback).orElse("");
    }

    private String escapeSvg(String value) {
        return value
            .replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace("\"", "&quot;");
    }

    private void runInitialCatalogScan() {
        try {
            logger.info("LIBRARY", "Initial Raven library scan started.");
            rescanDownloadedFiles();
            logger.info("LIBRARY", "Initial Raven library scan finished.");
        } catch (Exception error) {
            logger.warn("LIBRARY", "Initial Raven library scan failed.", error.getMessage());
        }
    }

    private void persistRescanJob(String status, String message, Instant startedAt, Instant finishedAt, Map<String, Object> result) {
        try {
            Map<String, Object> payload = new LinkedHashMap<>();
            payload.put("jobId", RESCAN_JOB_ID);
            payload.put("kind", "library-rescan");
            payload.put("ownerService", "scriptarr-raven");
            payload.put("status", status);
            payload.put("label", "Raven library rescan");
            payload.put("requestedBy", "scriptarr-raven");
            payload.put("payload", Map.of("scope", "downloads-root"));
            payload.put("result", result);
            payload.put("createdAt", startedAt.toString());
            payload.put("startedAt", startedAt.toString());
            payload.put("finishedAt", finishedAt == null ? null : finishedAt.toString());
            payload.put("updatedAt", (finishedAt == null ? Instant.now() : finishedAt).toString());
            brokerClient.putJob(RESCAN_JOB_ID, payload);

            Map<String, Object> taskPayload = new LinkedHashMap<>();
            taskPayload.put("taskId", RESCAN_TASK_ID);
            taskPayload.put("jobId", RESCAN_JOB_ID);
            taskPayload.put("taskKey", "scan-downloads");
            taskPayload.put("label", "Scan downloaded titles");
            taskPayload.put("status", status);
            taskPayload.put("message", message);
            taskPayload.put("percent", "running".equals(status) ? 20 : 100);
            taskPayload.put("sortOrder", 0);
            taskPayload.put("payload", Map.of("scope", "downloads-root"));
            taskPayload.put("result", result);
            taskPayload.put("createdAt", startedAt.toString());
            taskPayload.put("startedAt", startedAt.toString());
            taskPayload.put("finishedAt", finishedAt == null ? null : finishedAt.toString());
            taskPayload.put("updatedAt", (finishedAt == null ? Instant.now() : finishedAt).toString());
            brokerClient.putJobTask(RESCAN_JOB_ID, RESCAN_TASK_ID, taskPayload);
        } catch (Exception error) {
            logger.warn("LIBRARY", "Failed to persist the Raven rescan job.", error.getMessage());
        }
    }

    /**
     * Return the number of cached reader archive indexes.
     *
     * @return reader archive index cache size
     */
    int readerArchiveIndexCacheSize() {
        return readerArchiveIndexes.size();
    }

    private ReaderArchiveIndex readerArchiveIndex(LibraryTitle title, Path archivePath) throws IOException {
        String key = readerArchiveIndexKey(archivePath);
        ReaderArchiveIndex cached = readerArchiveIndexes.get(key);
        if (cached != null) {
            return cached;
        }

        try (ZipFile zipFile = new ZipFile(archivePath.toFile())) {
            ReaderArchiveIndex index = new ReaderArchiveIndex(sortArchiveEntries(zipFile, title).stream()
                .map((entry) -> new ReaderArchiveEntry(entry.getName(), mediaTypeForArchiveEntry(entry.getName())))
                .toList());
            if (readerArchiveIndexes.size() > 256) {
                readerArchiveIndexes.clear();
            }
            readerArchiveIndexes.put(key, index);
            return index;
        }
    }

    private String readerArchiveIndexKey(Path archivePath) throws IOException {
        Path absolutePath = archivePath.toAbsolutePath().normalize();
        return absolutePath + "#" + Files.size(absolutePath) + "#" + Files.getLastModifiedTime(absolutePath).toMillis();
    }

    private String mediaTypeForArchiveEntry(String name) {
        String normalized = Optional.ofNullable(name).orElse("").toLowerCase(Locale.ROOT);
        if (normalized.endsWith(".png")) {
            return "image/png";
        }
        if (normalized.endsWith(".webp")) {
            return "image/webp";
        }
        if (normalized.endsWith(".avif")) {
            return "image/avif";
        }
        if (normalized.endsWith(".gif")) {
            return "image/gif";
        }
        if (normalized.endsWith(".svg")) {
            return "image/svg+xml";
        }
        return "image/jpeg";
    }

    private List<? extends ZipEntry> sortArchiveEntries(ZipFile zipFile, LibraryTitle title) {
        RavenNamingSettings namingSettings = settingsService.getNamingSettings();
        return zipFile.stream()
            .filter((entry) -> !entry.isDirectory() && ArchiveImageEntries.isImage(entry.getName()))
            .sorted(
                Comparator
                    .comparingInt((ZipEntry entry) -> LibraryNaming.extractPageOrder(
                        entry.getName(),
                        namingSettings,
                        title == null ? "manga" : title.libraryTypeSlug()
                    ))
                    .thenComparing(ZipEntry::getName)
            )
            .toList();
    }

    private record ReaderArchiveIndex(
        List<ReaderArchiveEntry> entries
    ) {
    }

    private record ReaderArchiveEntry(
        String name,
        String mediaType
    ) {
    }

    private record ReaderPageReadResult(
        byte[] bytes,
        String mediaType,
        ReaderPageProbe probe
    ) {
    }

    private record PageValidationResult(
        boolean ok,
        String failureCode
    ) {
    }

    private record TitleQuality(
        String status,
        int cleanChapterCount,
        int partialChapterCount,
        int missingContentCount,
        String summary
    ) {
    }

    private record FilesystemImportOutcome(
        List<LibraryChapter> chapters,
        Set<String> chapterNumbers
    ) {
    }

    private record ScanCatalogContext(
        RavenNamingSettings namingSettings,
        ScanCatalogOwnership ownership
    ) {
    }

    private static final class StartupScanThreadFactory implements ThreadFactory {
        @Override
        public Thread newThread(Runnable runnable) {
            Thread thread = new Thread(runnable, "raven-library-startup-scan");
            thread.setDaemon(true);
            return thread;
        }
    }

    private static final class PassthroughPageTranscoder implements PageTranscoder {
        @Override
        public String format() {
            return "avif";
        }

        @Override
        public String fileExtension() {
            return ".avif";
        }

        @Override
        public String mediaType() {
            return "image/avif";
        }

        @Override
        public String encoderName() {
            return "test/passthrough-avif";
        }

        @Override
        public PageTranscoder.Readiness readiness() {
            return PageTranscoder.Readiness.ok();
        }

        @Override
        public void transcode(byte[] inputBytes, String sourceMediaType, Path outputPath, int quality) throws IOException {
            Files.createDirectories(outputPath.getParent());
            Files.write(outputPath, inputBytes == null ? new byte[0] : inputBytes);
        }
    }
}
