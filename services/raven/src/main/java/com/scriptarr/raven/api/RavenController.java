package com.scriptarr.raven.api;

import com.scriptarr.raven.downloader.DownloadRequest;
import com.scriptarr.raven.downloader.BulkQueueDownloadResult;
import com.scriptarr.raven.downloader.BulkRunService;
import com.scriptarr.raven.downloader.BulkRunConflictException;
import com.scriptarr.raven.downloader.DownloadIntakeService;
import com.scriptarr.raven.downloader.DownloaderService;
import com.scriptarr.raven.library.LibraryIngestRunService;
import com.scriptarr.raven.library.ReaderChapterPayload;
import com.scriptarr.raven.library.ReaderManifest;
import com.scriptarr.raven.library.LibraryService;
import com.scriptarr.raven.library.ReaderPageProbe;
import com.scriptarr.raven.library.RenderedPage;
import com.scriptarr.raven.metadata.MetadataService;
import com.scriptarr.raven.settings.RavenSettingsService;
import com.scriptarr.raven.vpn.VpnService;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * HTTP API controller for Raven library, downloader, metadata, and reader endpoints.
 */
@RestController
@RequestMapping
public class RavenController {
    private final MetadataService metadataService;
    private final DownloadIntakeService downloadIntakeService;
    private final DownloaderService downloaderService;
    private final BulkRunService bulkRunService;
    private final VpnService vpnService;
    private final RavenSettingsService settingsService;
    private final LibraryService libraryService;
    private final LibraryIngestRunService ingestRunService;

    /**
     * Create the Raven controller.
     *
     * @param metadataService metadata service
     * @param downloadIntakeService intake orchestration service
     * @param downloaderService download queue service
     * @param bulkRunService durable bulk-run orchestration service
     * @param vpnService VPN status service
     * @param settingsService Raven settings service
     * @param libraryService library projection service
     * @param ingestRunService durable reader-page rebuild run service
     */
    public RavenController(
        MetadataService metadataService,
        DownloadIntakeService downloadIntakeService,
        DownloaderService downloaderService,
        BulkRunService bulkRunService,
        VpnService vpnService,
        RavenSettingsService settingsService,
        LibraryService libraryService,
        LibraryIngestRunService ingestRunService
    ) {
        this.metadataService = metadataService;
        this.downloadIntakeService = downloadIntakeService;
        this.downloaderService = downloaderService;
        this.bulkRunService = bulkRunService;
        this.vpnService = vpnService;
        this.settingsService = settingsService;
        this.libraryService = libraryService;
        this.ingestRunService = ingestRunService;
    }

    /**
     * Expose the Raven health payload.
     *
     * @return health payload with download, VPN, and provider state
     */
    @GetMapping("/health")
    public Map<String, Object> health() {
        return Map.of(
            "ok", true,
            "service", "scriptarr-raven",
            "downloads", downloaderService.stats(),
            "storage", downloaderService.storageStatus(),
            "network", downloaderService.connectivityStatus(),
            "vpn", vpnService.status(),
            "ingest", Map.of("hardware", libraryService.ingestHardwareStatus()),
            "metadataProviders", settingsService.getMetadataProviderSettings(),
            "downloadProviders", settingsService.getDownloadProviderSettings()
        );
    }

    /**
     * Test Raven's configured VPN path through the same guard used by download
     * tasks. A successful enabled test leaves the tunnel connected.
     *
     * @return VPN test payload
     */
    @PostMapping("/v1/vpn/test")
    public ResponseEntity<Map<String, Object>> testVpn() {
        Map<String, Object> vpn = vpnService.testConnection();
        boolean ok = Boolean.TRUE.equals(vpn.get("ok"))
            || Boolean.TRUE.equals(vpn.get("protected"))
            || "disabled".equals(String.valueOf(vpn.getOrDefault("state", "")));
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("ok", ok);
        payload.put("vpn", vpn);
        if (!ok) {
            payload.put("error", String.valueOf(vpn.getOrDefault("lastError", "Raven VPN test failed.")));
        }
        return ResponseEntity.status(ok ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE).body(payload);
    }

    /**
     * Reload live Raven download runtime settings from the broker.
     *
     * @return refreshed runtime and queue slot snapshot
     */
    @PostMapping("/v1/downloads/runtime/reload")
    public ResponseEntity<Map<String, Object>> reloadDownloadRuntime() {
        try {
            return ResponseEntity.ok(downloaderService.reloadDownloadRuntimeSettings());
        } catch (IllegalStateException error) {
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).body(Map.of("error", "Download settings refresh is pending; current limits are retained."));
        }
    }

    /**
     * Search enabled metadata providers and resolve download availability.
     *
     * @param query intake search query
     * @return normalized intake candidates
     */
    @GetMapping("/v1/intake/search")
    public Map<String, Object> searchIntake(@RequestParam("query") String query) {
        return Map.of(
            "query", query == null ? "" : query.trim(),
            "results", downloadIntakeService.search(query)
        );
    }

    /**
     * Resolve explicit download-provider options from a selected metadata row.
     *
     * @param body intake resolution payload
     * @return normalized metadata snapshot and concrete download targets
     */
    @PostMapping("/v1/intake/download-options")
    public ResponseEntity<Map<String, Object>> intakeDownloadOptions(@RequestBody Map<String, Object> body) {
        Map<String, Object> selectedMetadata = body.get("selectedMetadata") instanceof Map<?, ?> metadata
            ? (Map<String, Object>) metadata
            : Map.of();
        if (String.valueOf(selectedMetadata.getOrDefault("provider", "")).trim().isBlank()
            || String.valueOf(selectedMetadata.getOrDefault("providerSeriesId", "")).trim().isBlank()) {
            return ResponseEntity.badRequest().body(Map.of(
                "error", "selectedMetadata with provider and providerSeriesId is required."
            ));
        }

        return ResponseEntity.ok(downloadIntakeService.resolveDownloadOptions(
            String.valueOf(body.getOrDefault("query", "")).trim(),
            selectedMetadata
        ));
    }

    /**
     * List the current Raven library titles.
     *
     * @return library payload
     */
    @GetMapping("/v1/library")
    public Map<String, Object> library(
        @RequestParam(name = "view", required = false) String view,
        @RequestParam Map<String, String> query
    ) {
        if ("card".equalsIgnoreCase(view == null ? "" : view.trim())) {
            return libraryService.listTitleCardPage(query);
        }
        return Map.of("titles", libraryService.listTitles());
    }

    /**
     * Load a single Raven library title.
     *
     * @param titleId title id to resolve
     * @return matching title or a not-found payload
     */
    @GetMapping("/v1/library/{titleId}")
    public ResponseEntity<?> libraryTitle(@PathVariable("titleId") String titleId) {
        var title = libraryService.findTitle(titleId);
        if (title == null) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).body(Map.of("error", "Title not found."));
        }
        return ResponseEntity.ok(title);
    }

    /**
     * List reader-page ingest backlog, failures, and hardware readiness.
     *
     * @return ingest admin payload
     */
    @GetMapping("/v1/ingest")
    public Map<String, Object> ingestBacklog() {
        Map<String, Object> payload = new LinkedHashMap<>(libraryService.listIngestBacklog());
        payload.put("runs", ingestRunService.groupedRunSummaries());
        return payload;
    }

    /**
     * Poll-friendly ingest overview that avoids loading every backlog row.
     *
     * @return ingest hardware and durable run summaries
     */
    @GetMapping("/v1/ingest/overview")
    public Map<String, Object> ingestOverview() {
        Map<String, Object> payload = new LinkedHashMap<>(libraryService.listIngestOverview());
        payload.put("runs", ingestRunService.groupedRunSummaries());
        return payload;
    }

    /**
     * List durable ingest task snapshots for Moon's Needs attention queue.
     *
     * @return ingest tasks
     */
    @GetMapping("/v1/ingest/tasks")
    public List<Map<String, Object>> ingestTasks() {
        return libraryService.listIngestTasks();
    }

    /**
     * List durable AVIF rebuild run summaries without child title tasks.
     *
     * @param status active, recent, all, or an exact run status
     * @return bounded durable run summaries
     */
    @GetMapping("/v1/ingest/runs")
    public List<Map<String, Object>> ingestRuns(@RequestParam(name = "status", required = false) String status) {
        return ingestRunService.listRunSummaries(status);
    }

    /**
     * Load a durable AVIF rebuild run with child title-task details. This is
     * intended for internal diagnostics; Moon admin list views use the bounded
     * summary endpoint above.
     *
     * @param runId durable run id
     * @return durable run payload
     */
    @GetMapping("/v1/ingest/runs/{runId}")
    public ResponseEntity<?> ingestRunStatus(@PathVariable("runId") String runId) {
        try {
            return ResponseEntity.ok(ingestRunService.status(runId));
        } catch (IllegalArgumentException error) {
            return ResponseEntity.badRequest().body(Map.of("error", error.getMessage()));
        } catch (IllegalStateException error) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).body(Map.of("error", error.getMessage()));
        }
    }

    /**
     * Start a durable AVIF rebuild from existing canonical CBZ archives
     * for one library type slug.
     *
     * @param body run payload with libraryTypeSlug/type and requestedBy
     * @return accepted durable run payload or validation error
     */
    @PostMapping("/v1/ingest/runs")
    public ResponseEntity<?> createIngestRun(@RequestBody(required = false) Map<String, Object> body) {
        try {
            return ResponseEntity.accepted().body(ingestRunService.createRun(body));
        } catch (IllegalArgumentException error) {
            return ResponseEntity.badRequest().body(Map.of("error", error.getMessage()));
        } catch (IllegalStateException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        }
    }

    /**
     * Supersede active AVIF rebuild runs and start fresh fair-scheduler runs
     * across every type that has pending or failed reader-page work.
     *
     * @param body optional restart payload
     * @return restart summary
     */
    @PostMapping("/v1/ingest/runs/restart-active")
    public ResponseEntity<?> restartActiveIngestRuns(@RequestBody(required = false) Map<String, Object> body) {
        try {
            return ResponseEntity.accepted().body(ingestRunService.restartActiveRuns(body));
        } catch (IllegalArgumentException error) {
            return ResponseEntity.badRequest().body(Map.of("error", error.getMessage()));
        } catch (IllegalStateException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        }
    }

    /**
     * Non-destructively supersede active AVIF runs, compact superseded run
     * noise, and start fresh library-type rebuilds in Scriptarr's preferred
     * OEL-first order.
     *
     * @param body optional restart payload
     * @return cleanup and restart summary
     */
    @PostMapping("/v1/ingest/runs/clean-restart")
    public ResponseEntity<?> cleanRestartIngestRuns(@RequestBody(required = false) Map<String, Object> body) {
        try {
            return ResponseEntity.accepted().body(ingestRunService.cleanRestartRuns(body));
        } catch (IllegalArgumentException error) {
            return ResponseEntity.badRequest().body(Map.of("error", error.getMessage()));
        } catch (IllegalStateException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        }
    }

    /**
     * Resume a queued, waiting, or detached durable AVIF rebuild run.
     *
     * @param runId durable run id
     * @return refreshed run payload
     */
    @PostMapping("/v1/ingest/runs/{runId}/resume")
    public ResponseEntity<?> resumeIngestRun(@PathVariable("runId") String runId) {
        try {
            return ResponseEntity.accepted().body(ingestRunService.resumeRun(runId));
        } catch (IllegalArgumentException error) {
            return ResponseEntity.badRequest().body(Map.of("error", error.getMessage()));
        } catch (IllegalStateException error) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).body(Map.of("error", error.getMessage()));
        }
    }

    /**
     * Continue alias for operators used to downloadall wording.
     *
     * @param runId durable run id
     * @return refreshed run payload
     */
    @PostMapping("/v1/ingest/runs/{runId}/continue")
    public ResponseEntity<?> continueIngestRun(@PathVariable("runId") String runId) {
        return resumeIngestRun(runId);
    }

    /**
     * Cancel a queued, waiting, or running durable AVIF rebuild run.
     *
     * @param runId durable run id
     * @return refreshed run payload
     */
    @PostMapping("/v1/ingest/runs/{runId}/cancel")
    public ResponseEntity<?> cancelIngestRun(@PathVariable("runId") String runId) {
        try {
            return ResponseEntity.ok(ingestRunService.cancelRun(runId));
        } catch (IllegalArgumentException error) {
            return ResponseEntity.badRequest().body(Map.of("error", error.getMessage()));
        } catch (IllegalStateException error) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).body(Map.of("error", error.getMessage()));
        }
    }

    /**
     * Retry AVIF ingest for an existing title.
     *
     * @param titleId title id to retry
     * @param body retry payload
     * @return updated title or validation error
     */
    @PostMapping("/v1/ingest/{titleId}/retry")
    public ResponseEntity<?> retryIngest(
        @PathVariable("titleId") String titleId,
        @RequestBody(required = false) Map<String, Object> body
    ) {
        try {
            return ResponseEntity.accepted().body(libraryService.ingestTitle(
                titleId,
                String.valueOf((body == null ? Map.of() : body).getOrDefault("requestedBy", "scriptarr-admin")).trim()
            ));
        } catch (IllegalArgumentException error) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).body(Map.of("error", error.getMessage()));
        } catch (IllegalStateException | com.scriptarr.raven.library.LibraryIngestException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        }
    }

    /**
     * Import Raven-visible CBZ files into a library and queue AVIF ingest.
     *
     * @param body import payload
     * @return imported title or validation error
     */
    @PostMapping("/v1/imports")
    public ResponseEntity<?> importLibrary(@RequestBody Map<String, Object> body) {
        try {
            return ResponseEntity.accepted().body(libraryService.importLibrary(body));
        } catch (IllegalArgumentException error) {
            return ResponseEntity.badRequest().body(Map.of("error", error.getMessage()));
        } catch (IllegalStateException | com.scriptarr.raven.library.LibraryIngestException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        }
    }

    /** Return prior provider checks without contacting any sites. */
    @GetMapping("/v1/providers/checks")
    public Object sourceChecks() { return downloaderService.sourceChecks(); }

    /** Test the provider search response. */
    @PostMapping("/v1/providers/{id}/test")
    public Object probeSource(@PathVariable("id") String id) { return downloaderService.probeSource(id); }

    /** Compare chapters before an owner approves an alternate. */
    @GetMapping("/v1/library/{titleId}/repair-chapters/{chapterId}/candidates")
    public Object compareChapter(@PathVariable("titleId") String titleId, @PathVariable("chapterId") String chapterId) {
        return Map.of("candidates",downloaderService.compareRepair(titleId, chapterId));
    }

    /**
     * Queue selected chapter repairs through the existing durable download task path.
     * @param titleId canonical title @param body owner, selected chapter IDs and stable request key
     * @return accepted task or bounded validation/conflict response
     */
    @PostMapping("/v1/library/{titleId}/repair-chapters")
    public ResponseEntity<Map<String, Object>> repairLibraryChapters(@PathVariable("titleId") String titleId, @RequestBody Map<String, Object> body) {
        try { return ResponseEntity.accepted().body(downloaderService.queueChapterRepair(titleId, body)); }
        catch (IllegalArgumentException invalid) { return ResponseEntity.badRequest().body(Map.of("error", invalid.getMessage())); }
        catch (IllegalStateException conflict) { return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", conflict.getMessage())); }
    }

    /**
     * Load alternate repair candidates for an existing Raven library title.
     *
     * @param titleId title id to inspect
     * @return one row per concrete provider target
     */
    @GetMapping("/v1/library/{titleId}/repair-options")
    public ResponseEntity<?> libraryRepairOptions(@PathVariable("titleId") String titleId) {
        var title = libraryService.findTitle(titleId);
        if (title == null) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).body(Map.of("error", "Title not found."));
        }
        return ResponseEntity.ok(Map.of(
            "titleId", title.id(),
            "currentSourceUrl", title.sourceUrl(),
            "options", downloadIntakeService.repairOptions(title)
        ));
    }

    /**
     * Queue a safe replacement download for an existing Raven library title.
     *
     * @param titleId title id to replace
     * @param body selected provider target payload
     * @return accepted replacement task payload or a validation error
     */
    @PostMapping("/v1/library/{titleId}/replace-source")
    public ResponseEntity<Map<String, Object>> replaceLibrarySource(
        @PathVariable("titleId") String titleId,
        @RequestBody Map<String, Object> body
    ) {
        var title = libraryService.findTitle(titleId);
        if (title == null) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).body(Map.of("error", "Title not found."));
        }

        String providerId = String.valueOf(body.getOrDefault("providerId", "")).trim();
        String titleUrl = String.valueOf(body.getOrDefault("titleUrl", "")).trim();
        if (providerId.isBlank() || titleUrl.isBlank()) {
            return ResponseEntity.badRequest().body(Map.of("error", "providerId and titleUrl are required."));
        }

        Map<String, Object> selectedDownload = new java.util.LinkedHashMap<>();
        selectedDownload.put("providerId", providerId);
        selectedDownload.put("providerName", String.valueOf(body.getOrDefault("providerName", providerId)).trim());
        selectedDownload.put("titleName", String.valueOf(body.getOrDefault("titleName", title.title())).trim());
        selectedDownload.put("titleUrl", titleUrl);
        selectedDownload.put("requestType", String.valueOf(body.getOrDefault("requestType", title.libraryTypeLabel())).trim());
        selectedDownload.put("libraryTypeLabel", String.valueOf(body.getOrDefault("libraryTypeLabel", title.libraryTypeLabel())).trim());
        selectedDownload.put("libraryTypeSlug", String.valueOf(body.getOrDefault("libraryTypeSlug", title.libraryTypeSlug())).trim());
        selectedDownload.put("coverUrl", String.valueOf(body.getOrDefault("coverUrl", title.coverUrl())).trim());

        Map<String, Object> selectedMetadata = new java.util.LinkedHashMap<>();
        selectedMetadata.put("provider", title.metadataProvider() == null ? "" : title.metadataProvider());
        selectedMetadata.put("providerSeriesId", title.id());
        selectedMetadata.put("title", title.title());
        selectedMetadata.put("summary", title.summary() == null ? "" : title.summary());
        selectedMetadata.put("coverUrl", title.coverUrl() == null ? "" : title.coverUrl());
        selectedMetadata.put("aliases", title.aliases() == null ? List.of() : title.aliases());
        selectedMetadata.put("type", title.libraryTypeLabel() == null ? "manga" : title.libraryTypeLabel());

        try {
            return ResponseEntity.status(HttpStatus.ACCEPTED).body(downloaderService.queueDownload(new DownloadRequest(
                title.title(),
                titleUrl,
                title.libraryTypeLabel() == null ? "manga" : title.libraryTypeLabel(),
                String.valueOf(body.getOrDefault("requestedBy", "scriptarr-admin")).trim(),
                providerId,
                "",
                selectedMetadata,
                selectedDownload,
                title.id(),
                "high"
            )));
        } catch (IllegalStateException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        }
    }

    /**
     * Load the reader manifest for a title.
     *
     * @param titleId title id to resolve
     * @return reader manifest or a not-found payload
     */
    @GetMapping("/v1/reader/{titleId}")
    public ResponseEntity<?> readerManifest(@PathVariable("titleId") String titleId) {
        ReaderManifest payload = libraryService.readerManifest(titleId);
        if (payload == null) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).body(Map.of("error", "Reader manifest not found."));
        }
        return ResponseEntity.ok(payload);
    }

    /**
     * Load the reader payload for a specific chapter.
     *
     * @param titleId title id to resolve
     * @param chapterId chapter id to resolve
     * @return chapter payload or a not-found payload
     */
    @GetMapping("/v1/reader/{titleId}/{chapterId}")
    public ResponseEntity<?> readerChapter(
        @PathVariable("titleId") String titleId,
        @PathVariable("chapterId") String chapterId
    ) {
        ReaderChapterPayload payload = libraryService.readerChapter(titleId, chapterId);
        if (payload == null) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).body(Map.of("error", "Reader chapter not found."));
        }
        return ResponseEntity.ok(payload);
    }

    /**
     * Probe a single reader page without exposing archive paths or source URLs.
     *
     * @param titleId title id to resolve
     * @param chapterId chapter id to resolve
     * @param pageIndex zero-based page index
     * @return redacted page diagnostic payload
     */
    @GetMapping("/v1/reader/{titleId}/{chapterId}/page/{pageIndex}/status")
    public ResponseEntity<ReaderPageProbe> readerPageStatus(
        @PathVariable("titleId") String titleId,
        @PathVariable("chapterId") String chapterId,
        @PathVariable("pageIndex") int pageIndex,
        @RequestParam(value = "segment", required = false) Integer segment,
        @RequestParam(value = "thumbnail", defaultValue = "false") boolean thumbnail
    ) {
        return ResponseEntity.ok(libraryService.probeReaderPage(titleId, chapterId, pageIndex, segment, thumbnail));
    }

    /** @param titleId title @param chapterId chapter @param pageIndex logical index @return legacy default page probe */
    public ResponseEntity<ReaderPageProbe> readerPageStatus(String titleId, String chapterId, int pageIndex) { return ResponseEntity.ok(libraryService.probeReaderPage(titleId, chapterId, pageIndex)); }

    /**
     * Render a single reader page as SVG.
     *
     * @param titleId title id to resolve
     * @param chapterId chapter id to resolve
     * @param pageIndex zero-based page index
     * @return SVG bytes or a not-found payload
     */
    @GetMapping("/v1/reader/{titleId}/{chapterId}/page/{pageIndex}")
    public ResponseEntity<?> readerPage(
        @PathVariable("titleId") String titleId,
        @PathVariable("chapterId") String chapterId,
        @PathVariable("pageIndex") int pageIndex,
        @RequestParam(value = "segment", required = false) Integer segment,
        @RequestParam(value = "thumbnail", defaultValue = "false") boolean thumbnail
    ) {
        RenderedPage payload = libraryService.renderReaderPage(titleId, chapterId, pageIndex, segment, thumbnail);
        if (payload == null) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).build();
        }
        return ResponseEntity.ok()
            .contentType(MediaType.parseMediaType(payload.mediaType()))
            .header("X-Scriptarr-Segment-Index", Integer.toString(payload.segmentIndex()))
            .header("X-Scriptarr-Thumbnail", Boolean.toString(payload.thumbnail()))
            .body(payload.bytes());
    }

    /** @param titleId title @param chapterId chapter @param pageIndex logical index @return legacy default page bytes */
    public ResponseEntity<?> readerPage(String titleId, String chapterId, int pageIndex) {
        RenderedPage payload = libraryService.renderReaderPage(titleId, chapterId, pageIndex);
        return payload == null ? ResponseEntity.notFound().build() : ResponseEntity.ok().contentType(MediaType.parseMediaType(payload.mediaType())).body(payload.bytes());
    }

    /**
     * Search upstream download sources for a title.
     *
     * @param query title query to search
     * @return candidate source titles
     */
    @GetMapping("/v1/downloads/search")
    public List<Map<String, String>> searchDownloads(@RequestParam("query") String query) {
        return downloaderService.searchTitles(query);
    }

    /**
     * Queue a new Raven download task.
     *
     * @param body request payload from Moon or Sage
     * @return accepted task payload or a validation error
     */
    @PostMapping("/v1/downloads/queue")
    public ResponseEntity<Map<String, Object>> queueDownload(@RequestBody Map<String, Object> body) {
        String titleName = String.valueOf(body.getOrDefault("titleName", "")).trim();
        String titleUrl = String.valueOf(body.getOrDefault("titleUrl", "")).trim();
        if (titleName.isBlank() || titleUrl.isBlank()) {
            return ResponseEntity.badRequest().body(Map.of("error", "titleName and titleUrl are required."));
        }

        DownloadRequest request = new DownloadRequest(
            titleName,
            titleUrl,
            String.valueOf(body.getOrDefault("requestType", "manga")).trim(),
            String.valueOf(body.getOrDefault("requestedBy", "scriptarr")).trim(),
            String.valueOf(body.getOrDefault("providerId", "")).trim(),
            String.valueOf(body.getOrDefault("requestId", "")).trim(),
            body.get("selectedMetadata") instanceof Map<?, ?> selectedMetadata ? (Map<String, Object>) selectedMetadata : Map.of(),
            body.get("selectedDownload") instanceof Map<?, ?> selectedDownload ? (Map<String, Object>) selectedDownload : Map.of(),
            String.valueOf(body.getOrDefault("replacementTitleId", "")).trim(),
            String.valueOf(body.getOrDefault("priority", "normal")).trim()
        );
        try {
            return ResponseEntity.status(HttpStatus.ACCEPTED).body(downloaderService.queueDownload(request));
        } catch (IllegalArgumentException error) {
            return ResponseEntity.badRequest().body(Map.of("error", error.getMessage()));
        } catch (IllegalStateException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        }
    }

    /**
     * Queue every provider title matching the supplied DM bulk queue filters.
     *
     * @param body bulk queue request payload
     * @return bulk queue summary payload
     */
    @PostMapping("/v1/downloads/bulk-queue")
    public ResponseEntity<BulkQueueDownloadResult> bulkQueueDownloads(@RequestBody Map<String, Object> body) {
        BulkQueueDownloadResult result = downloaderService.bulkQueueDownload(
            String.valueOf(body.getOrDefault("providerId", "")).trim(),
            String.valueOf(body.getOrDefault("type", "")).trim(),
            body.get("nsfw") instanceof Boolean nsfw ? nsfw : null,
            String.valueOf(body.getOrDefault("titlePrefix", "")).trim(),
            String.valueOf(body.getOrDefault("requestedBy", "scriptarr-portal")).trim()
        );
        if (BulkQueueDownloadResult.STATUS_INVALID_REQUEST.equals(result.status())) {
            return ResponseEntity.badRequest().body(result);
        }
        return ResponseEntity.status(HttpStatus.ACCEPTED).body(result);
    }

    /**
     * Create and optionally start a durable Raven mega downloadall run.
     *
     * @param body bulk-run request payload
     * @return durable run status payload
     */
    @PostMapping("/v1/downloads/bulk-runs")
    public ResponseEntity<Map<String, Object>> createBulkRun(@RequestBody Map<String, Object> body) {
        try {
            return ResponseEntity.status(HttpStatus.ACCEPTED).body(bulkRunService.createRun(body));
        } catch (IllegalArgumentException error) {
            return ResponseEntity.badRequest().body(Map.of("error", error.getMessage()));
        } catch (BulkRunConflictException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        } catch (IllegalStateException error) {
            return bulkStateError(error);
        }
    }

    /**
     * Load a durable Raven mega downloadall run.
     *
     * @param runId durable run id
     * @return durable run status payload
     */
    @GetMapping("/v1/downloads/bulk-runs/{runId}")
    public ResponseEntity<Map<String, Object>> bulkRunStatus(@PathVariable("runId") String runId) {
        try {
            return ResponseEntity.ok(bulkRunService.status(runId));
        } catch (IllegalArgumentException error) {
            return ResponseEntity.badRequest().body(Map.of("error", error.getMessage()));
        } catch (IllegalStateException error) {
            return bulkStateError(error);
        }
    }

    /**
     * Start a queued durable Raven mega downloadall run.
     *
     * @param runId durable run id
     * @return durable run status payload
     */
    @PostMapping("/v1/downloads/bulk-runs/{runId}/start")
    public ResponseEntity<Map<String, Object>> startBulkRun(@PathVariable("runId") String runId) {
        try {
            return ResponseEntity.status(HttpStatus.ACCEPTED).body(bulkRunService.startRun(runId));
        } catch (IllegalArgumentException error) {
            return ResponseEntity.badRequest().body(Map.of("error", error.getMessage()));
        } catch (IllegalStateException error) {
            return bulkStateError(error);
        }
    }

    /**
     * Resume a durable Raven mega downloadall run after a pause or restart.
     *
     * @param runId durable run id
     * @param body optional captured approval and stable decision request ids
     * @return durable run status payload
     */
    @PostMapping("/v1/downloads/bulk-runs/{runId}/resume")
    public ResponseEntity<Map<String, Object>> resumeBulkRun(@PathVariable("runId") String runId,
                                                           @RequestBody(required = false) Map<String, Object> body) {
        try {
            Map<String, Object> request = body == null ? Map.of() : body;
            if (!request.containsKey("deferTaskIds") && !request.containsKey("deferReason")) {
                return ResponseEntity.status(HttpStatus.ACCEPTED).body(bulkRunService.resumeRun(runId,
                    String.valueOf(request.getOrDefault("approvalId", "")), String.valueOf(request.getOrDefault("requestId", ""))));
            }
            return ResponseEntity.status(HttpStatus.ACCEPTED).body(bulkRunService.resumeRun(runId,
                String.valueOf(request.getOrDefault("approvalId", "")), String.valueOf(request.getOrDefault("requestId", "")),
                request.get("deferTaskIds"), String.valueOf(request.getOrDefault("deferReason", ""))));
        } catch (IllegalArgumentException error) {
            return ResponseEntity.badRequest().body(Map.of("error", error.getMessage()));
        } catch (BulkRunConflictException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        } catch (IllegalStateException error) {
            return bulkStateError(error);
        }
    }

    /**
     * Continue a durable Raven mega downloadall run after a pause or restart.
     *
     * @param runId durable run id
     * @param body optional captured approval and stable decision request ids
     * @return durable run status payload
     */
    @PostMapping("/v1/downloads/bulk-runs/{runId}/continue")
    public ResponseEntity<Map<String, Object>> continueBulkRun(@PathVariable("runId") String runId,
                                                             @RequestBody(required = false) Map<String, Object> body) {
        return resumeBulkRun(runId, body);
    }

    /** Pause the current window without cancelling active titles.
     * @param runId run identity
     * @param body decision identity
     * @return acceptance or a stale decision conflict
     */
    @PostMapping("/v1/downloads/bulk-runs/{runId}/pause")
    public ResponseEntity<Map<String, Object>> pauseBulkRun(@PathVariable("runId") String runId, @RequestBody Map<String, Object> body) {
        try {
            return ResponseEntity.ok(bulkRunService.pauseRun(runId,
                String.valueOf(body.getOrDefault("approvalId", "")), String.valueOf(body.getOrDefault("requestId", ""))));
        } catch (IllegalArgumentException error) {
            return ResponseEntity.badRequest().body(Map.of("error", error.getMessage()));
        } catch (BulkRunConflictException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        } catch (IllegalStateException error) {
            return bulkStateError(error);
        }
    }

    /** Recheck captured metadata skips without advancing the paused approval window. */
    @PostMapping("/v1/downloads/bulk-runs/{runId}/recheck-metadata")
    public ResponseEntity<Map<String, Object>> recheckBulkMetadata(@PathVariable("runId") String runId, @RequestBody Map<String, Object> body) {
        try {
            return ResponseEntity.ok(bulkRunService.recheckMetadata(runId,
                String.valueOf(body.getOrDefault("approvalId", "")), String.valueOf(body.getOrDefault("requestId", ""))));
        } catch (IllegalArgumentException error) {
            return ResponseEntity.badRequest().body(Map.of("error", error.getMessage()));
        } catch (BulkRunConflictException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        } catch (IllegalStateException error) { return bulkStateError(error); }
    }

    /**
     * Cancel a durable Raven mega downloadall run.
     *
     * @param runId durable run id
     * @param body optional captured approval and stable decision request ids
     * @return durable run status payload
     */
    @PostMapping("/v1/downloads/bulk-runs/{runId}/cancel")
    public ResponseEntity<Map<String, Object>> cancelBulkRun(@PathVariable("runId") String runId,
                                                           @RequestBody(required = false) Map<String, Object> body) {
        try {
            Map<String, Object> request = body == null ? Map.of() : body;
            return ResponseEntity.ok(bulkRunService.cancelRun(runId,
                String.valueOf(request.getOrDefault("approvalId", "")), String.valueOf(request.getOrDefault("requestId", ""))));
        } catch (IllegalArgumentException error) {
            return ResponseEntity.badRequest().body(Map.of("error", error.getMessage()));
        } catch (BulkRunConflictException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        } catch (IllegalStateException error) {
            return bulkStateError(error);
        }
    }

    /**
     * Keep missing run identities distinct from retryable durable-storage failures.
     *
     * @param error bulk storage or lookup failure
     * @return an operator-safe error response
     */
    private ResponseEntity<Map<String, Object>> bulkStateError(IllegalStateException error) {
        HttpStatus status = "Bulk run not found.".equals(error.getMessage()) ? HttpStatus.NOT_FOUND : HttpStatus.SERVICE_UNAVAILABLE;
        return ResponseEntity.status(status).body(Map.of("error", String.valueOf(error.getMessage())));
    }

    /**
     * Snapshot the Raven download task list.
     *
     * @return task history
     */
    @GetMapping("/v1/downloads/tasks")
    public List<Map<String, Object>> tasks() {
        return downloaderService.snapshot();
    }

    /**
     * Cancel a queued or running Raven download task.
     *
     * @param taskId task id to cancel
     * @return updated task payload or a validation error
     */
    @PostMapping("/v1/downloads/tasks/{taskId}/cancel")
    public ResponseEntity<Map<String, Object>> cancelTask(@PathVariable("taskId") String taskId) {
        try {
            return ResponseEntity.ok(downloaderService.cancelTask(taskId));
        } catch (IllegalStateException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        }
    }

    /**
     * Retry a failed Raven download task.
     *
     * @param taskId task id to retry
     * @return updated task payload or a validation error
     */
    @PostMapping("/v1/downloads/tasks/{taskId}/retry")
    public ResponseEntity<Map<String, Object>> retryTask(@PathVariable("taskId") String taskId) {
        try {
            return ResponseEntity.ok(downloaderService.retryTask(taskId));
        } catch (IllegalStateException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        }
    }

    /**
     * Remove a failed or stale queued Raven download task and its incomplete working files.
     *
     * @param taskId task id to remove
     * @return removal summary or a validation error
     */
    @PostMapping("/v1/downloads/tasks/{taskId}/remove")
    public ResponseEntity<Map<String, Object>> removeTask(@PathVariable("taskId") String taskId) {
        try {
            return ResponseEntity.ok(downloaderService.removeTask(taskId));
        } catch (IllegalStateException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        }
    }

    /**
     * Reprioritize a queued Raven download task.
     *
     * @param taskId task id to update
     * @param body priority payload
     * @return updated task payload or a validation error
     */
    @PostMapping("/v1/downloads/tasks/{taskId}/priority")
    public ResponseEntity<Map<String, Object>> updateTaskPriority(
        @PathVariable("taskId") String taskId,
        @RequestBody Map<String, Object> body
    ) {
        try {
            return ResponseEntity.ok(downloaderService.updateTaskPriority(
                taskId,
                String.valueOf(body.getOrDefault("priority", "normal")).trim()
            ));
        } catch (IllegalStateException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        }
    }

    /**
     * Move a queued Raven download task inside its priority band.
     *
     * @param taskId task id to move
     * @param body move payload
     * @return updated task payload or a validation error
     */
    @PostMapping("/v1/downloads/tasks/{taskId}/move")
    public ResponseEntity<Map<String, Object>> moveTask(
        @PathVariable("taskId") String taskId,
        @RequestBody Map<String, Object> body
    ) {
        try {
            return ResponseEntity.ok(downloaderService.moveQueuedTask(
                taskId,
                String.valueOf(body.getOrDefault("direction", "")).trim()
            ));
        } catch (IllegalStateException error) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body(Map.of("error", error.getMessage()));
        }
    }

    /**
     * Preview the Raven-managed portion of a content reset.
     *
     * @return managed task and storage counts
     */
    @GetMapping("/v1/system/content-reset/preview")
    public Map<String, Object> previewContentReset() {
        return downloaderService.previewManagedContentReset();
    }

    /**
     * Execute the Raven-managed portion of a content reset.
     *
     * @return reset result payload
     */
    @PostMapping("/v1/system/content-reset")
    public Map<String, Object> executeContentReset() {
        return downloaderService.executeManagedContentReset();
    }

    /**
     * Describe Raven's metadata providers.
     *
     * @return metadata provider payload
     */
    @GetMapping("/v1/metadata/providers")
    public Map<String, Object> providers() {
        return Map.of("providers", metadataService.describeProviders());
    }

    /**
     * Search metadata providers for a series.
     *
     * @param name series name to search
     * @param provider optional provider filter
     * @param libraryId optional Raven library id used for type-aware filtering
     * @return aggregated metadata matches
     */
    @GetMapping("/v1/metadata/search")
    public List<Map<String, Object>> searchMetadata(
        @RequestParam("name") String name,
        @RequestParam(value = "provider", required = false) String provider,
        @RequestParam(value = "libraryId", required = false) String libraryId
    ) {
        return metadataService.search(name, provider, libraryId);
    }

    /**
     * Record a metadata identification match.
     *
     * @param body identification payload from Moon admin
     * @return confirmation payload
     */
    @PostMapping("/v1/metadata/identify")
    public Map<String, Object> identify(@RequestBody Map<String, Object> body) {
        return metadataService.identify(
            String.valueOf(body.getOrDefault("provider", "")),
            String.valueOf(body.getOrDefault("providerSeriesId", "")),
            String.valueOf(body.getOrDefault("seriesId", "")),
            String.valueOf(body.getOrDefault("libraryId", ""))
        );
    }

    /** Inspect live source facts without applying an identification or changing a run. */
    @GetMapping("/v1/metadata/source-evidence/{titleId}")
    public Map<String, Object> sourceMetadataEvidence(@PathVariable("titleId") String titleId) {
        return metadataService.sourceEvidence(titleId);
    }

    /**
     * Load details for a specific provider series.
     *
     * @param provider provider id to query
     * @param providerSeriesId provider-specific series id
     * @return provider detail payload
     */
    @GetMapping("/v1/metadata/series-details")
    public Map<String, Object> seriesDetails(
        @RequestParam("provider") String provider,
        @RequestParam("providerSeriesId") String providerSeriesId
    ) {
        return metadataService.seriesDetails(provider, providerSeriesId);
    }
}
