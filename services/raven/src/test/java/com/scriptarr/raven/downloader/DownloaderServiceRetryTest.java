package com.scriptarr.raven.downloader;

import com.scriptarr.raven.downloader.providers.DownloadProvider;
import com.scriptarr.raven.downloader.providers.DownloadProviderRegistry;
import com.scriptarr.raven.library.LibraryChapter;
import com.scriptarr.raven.library.LibraryService;
import com.scriptarr.raven.library.LibraryTitle;
import com.scriptarr.raven.metadata.MetadataService;
import com.scriptarr.raven.settings.RavenSettingsService;
import com.scriptarr.raven.support.FakeRavenBrokerClient;
import com.scriptarr.raven.support.ScriptarrLogger;
import com.scriptarr.raven.vpn.VpnService;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Function;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Integration-style coverage for Raven's retrying download worker behavior.
 */
class DownloaderServiceRetryTest {
    @TempDir
    Path tempDir;

    private DownloaderService service;
    private HttpServer server;

    private static byte[] imageBytes(String label) throws IOException {
        var bytes = new java.io.ByteArrayOutputStream();
        var image = new java.awt.image.BufferedImage(8, 8, 1);
        image.setRGB(0, 0, label.hashCode());
        javax.imageio.ImageIO.write(image, "png", bytes);
        return bytes.toByteArray();
    }

    /** Bad pages stay repairable while other validated downloads survive retries and list refreshes. */
    @Test void exhaustedHtmlRetainsGoodPages() throws Exception {
        AtomicInteger good = new AtomicInteger(), bad = new AtomicInteger(), refreshes = new AtomicInteger();
        server = HttpServer.create(new InetSocketAddress(0), 0);
        server.createContext("/good.jpg", exchange -> { good.incrementAndGet(); respond(exchange, 200, "kept"); });
        server.createContext("/bad.png", exchange -> {
            bad.incrementAndGet();
            byte[] body = "<!DOCTYPE html><title>Error 500</title>".getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, body.length);
            try (var output = exchange.getResponseBody()) { output.write(body); }
        });
        server.start();
        String host = "http://127.0.0.1:" + server.getAddress().getPort();
        TestContext context = createContext(new FakeDownloadProvider(() -> {
            refreshes.incrementAndGet();
            return List.of(host + "/good.jpg", host + "/bad.png");
        }));
        service.queueDownload(new DownloadRequest("Page repair", "https://weebcentral.com/series/9F5B016A9C17CF7B9ED4E6B5D6", "Manga", "tester", "weebcentral", "", Map.of(), Map.of(), "", "normal"));
        Map<String, Object> result = awaitTerminalTask(service);
        assertEquals("failed", result.get("status"));
        assertEquals("source_invalid_image", result.get("failureCode"));
        assertTrue(String.valueOf(result.get("message")).contains("page 2"));
        assertEquals(1, good.get());
        assertEquals(9, bad.get());
        assertEquals(3, refreshes.get());
        assertTrue(context.libraryService().listTitles().isEmpty());
    }

    /** HTTP 200 and an image MIME must not admit a server error into the archive. */
    @Test void retriesHtmlMasqueradingAsPng() throws Exception {
        AtomicInteger calls = new AtomicInteger();
        server = HttpServer.create(new InetSocketAddress(0), 0);
        server.createContext("/015.png", exchange -> {
            byte[] bytes = calls.incrementAndGet() == 1 ? "<!DOCTYPE html><title>Error 500</title>".getBytes(StandardCharsets.UTF_8) : imageBytes("valid");
            exchange.getResponseHeaders().set("Content-Type", "image/png");
            exchange.sendResponseHeaders(200, bytes.length);
            try (var output = exchange.getResponseBody()) { output.write(bytes); }
        });
        server.start();
        String url = "http://127.0.0.1:" + server.getAddress().getPort() + "/015.png";
        createContext(new FakeDownloadProvider(() -> List.of(url)));
        service.queueDownload(new DownloadRequest("Disguised error", "https://weebcentral.com/series/9F5B016A9C17CF7B9ED4E6B5D6", "Manga", "tester", "weebcentral", "", Map.of(), Map.of(), "", "normal"));
        assertEquals("completed", awaitTerminalTask(service).get("status"));
        assertEquals(2, calls.get());
    }

    /** A later chapter failure cannot erase an earlier retained archive's placeholder quality on retry. */
    @Test
    void retainedPlaceholderArchiveKeepsQualityAfterLaterChapterFailure() throws Exception {
        AtomicInteger goodRequests = new AtomicInteger();
        server = HttpServer.create(new InetSocketAddress(0), 0);
        server.createContext("/good.jpg", exchange -> { goodRequests.incrementAndGet(); respond(exchange, 200, "healthy-source-image"); });
        server.createContext("/damaged.jpg", exchange -> {
            respond(exchange, 404, "missing");
        });
        server.start();
        String root = "http://127.0.0.1:" + server.getAddress().getPort();
        AtomicBoolean failLater = new AtomicBoolean(true);
        FakeDownloadProvider provider = new FakeDownloadProvider(chapter -> {
            if (chapter.endsWith("second")) {
                if (failLater.getAndSet(false)) throw new SourcePageLookupException("Temporary later chapter outage.", null);
                return List.of(root + "/good.jpg");
            }
            List<String> pages = new java.util.ArrayList<>();
            for (int page = 1; page < 20; page++) pages.add(root + "/good.jpg?page=" + page);
            pages.add(root + "/damaged.jpg");
            return pages;
        });
        provider.chapters = List.of(Map.of("chapter_number", "1", "chapter_title", "Chapter 1", "href", "https://weebcentral.com/chapters/first"),
            Map.of("chapter_number", "2", "chapter_title", "Chapter 2", "href", "https://weebcentral.com/chapters/second"));
        TestContext context = createContext(provider);
        service.queueDownload(new DownloadRequest("Retained Quality", "https://weebcentral.com/series/9F5B016A9C17CF7B9ED4E6B5D6", "Manga", "tester",
            "weebcentral", "", Map.of(), Map.of(), "", "normal"));
        Map<String, Object> failed = awaitTerminalTask(service);
        assertEquals("failed", failed.get("status"));
        int beforeRetry = goodRequests.get();
        service.retryTask(String.valueOf(failed.get("taskId")));
        assertEquals("completed", awaitTerminalTask(service).get("status"));
        LibraryChapter first = context.libraryService().listTitles().getFirst().chapters().stream()
            .filter(chapter -> chapter.chapterNumber().equals("1")).findFirst().orElseThrow();
        assertEquals(List.of(20), first.missingPages());
        assertEquals(1, first.missingPageCount());
        assertFalse(first.qualityNotes().isEmpty());
        assertEquals("possible_missing_page", first.qualityStatus());
        assertEquals(beforeRetry + 1, goodRequests.get());
    }

    /** A refreshed page list must not reuse an older source image at the same positional filename. */
    @Test
    void refreshedPageListSeparatesStagedImageIdentity() throws Exception {
        AtomicInteger badRequests = new AtomicInteger(), resolves = new AtomicInteger(), replacementRequests = new AtomicInteger();
        server = HttpServer.create(new InetSocketAddress(0), 0);
        server.createContext("/old.jpg", exchange -> respond(exchange, 200, "old-source-image"));
        server.createContext("/new.jpg", exchange -> { replacementRequests.incrementAndGet(); respond(exchange, 200, "new-source-image"); });
        server.createContext("/retry.jpg", exchange -> respond(exchange, badRequests.incrementAndGet() <= 3 ? 503 : 200, "other-source-image"));
        server.start();
        String root = "http://127.0.0.1:" + server.getAddress().getPort();
        TestContext context = createContext(new FakeDownloadProvider(() -> List.of(
            root + (resolves.incrementAndGet() == 1 ? "/old.jpg" : "/new.jpg"), root + "/retry.jpg")));
        service.queueDownload(new DownloadRequest("Refreshed Pages", "https://weebcentral.com/series/9F5B016A9C17CF7B9ED4E6B5D6", "Manga", "tester",
            "weebcentral", "", Map.of(), Map.of(), "", "normal"));
        assertEquals("completed", awaitTerminalTask(service).get("status"));
        assertEquals(1, replacementRequests.get());
        Path archive = Path.of(context.libraryService().listTitles().getFirst().chapters().getFirst().archivePath());
        try (var zip = new java.util.zip.ZipFile(archive.toFile())) {
            var entry = zip.stream().filter(value -> value.getName().endsWith(".jpg")).findFirst().orElseThrow();
            try (var input = zip.getInputStream(entry)) { org.junit.jupiter.api.Assertions.assertArrayEquals(imageBytes("new-source-image"), input.readAllBytes()); }
        }
    }

    /** A failed page index leaves a retryable task and cannot persist invented missing-content rows. */
    @Test
    void exhaustedPageLookupFailsWithoutCatalogMutation() throws Exception {
        AtomicInteger lookups = new AtomicInteger();
        TestContext context = createContext(new FakeDownloadProvider(() -> {
            lookups.incrementAndGet();
            throw new SourcePageLookupException("Source read timed out.", new java.net.SocketTimeoutException());
        }));
        service.queueDownload(new DownloadRequest("Lookup Outage", "https://weebcentral.com/series/9F5B016A9C17CF7B9ED4E6B5D6", "Manga", "tester",
            "weebcentral", "", Map.of(), Map.of(), "", "normal"));
        Map<String, Object> task = awaitTerminalTask(service);
        assertEquals("failed", task.get("status"));
        assertEquals(1, lookups.get());
        assertTrue(String.valueOf(task.get("message")).contains("Source read timed out"));
        assertTrue(context.libraryService().listTitles().isEmpty());
    }

    /** Exhausted image transport/server failures preserve a retryable task instead of generating placeholders. */
    @Test
    void exhaustedImageServerFailureFailsWithoutCatalogMutation() throws Exception {
        AtomicInteger goodRequests = new AtomicInteger();
        server = HttpServer.create(new InetSocketAddress(0), 0);
        server.createContext("/page.jpg", exchange -> respond(exchange, 503, "temporary outage"));
        server.createContext("/good.jpg", exchange -> {
            goodRequests.incrementAndGet();
            respond(exchange, 200, "healthy-source-image");
        });
        server.start();
        String image = "http://127.0.0.1:" + server.getAddress().getPort() + "/page.jpg";
        String goodImage = "http://127.0.0.1:" + server.getAddress().getPort() + "/good.jpg";
        TestContext context = createContext(new FakeDownloadProvider(() -> List.of(goodImage, image)));
        service.queueDownload(new DownloadRequest("Image Outage", "https://weebcentral.com/series/9F5B016A9C17CF7B9ED4E6B5D6", "Manga", "tester",
            "weebcentral", "", Map.of(), Map.of(), "", "normal"));
        Map<String, Object> task = awaitTerminalTask(service);
        assertEquals("failed", task.get("status"));
        assertTrue(String.valueOf(task.get("message")).contains("503"));
        assertTrue(context.libraryService().listTitles().isEmpty());
        assertEquals(1, goodRequests.get());
        try (Stream<Path> staged = Files.walk(context.logger().getDownloadsRoot())) {
            assertTrue(staged.filter(Files::isRegularFile).anyMatch(path -> {
                try { return java.util.Arrays.equals(Files.readAllBytes(path), imageBytes("healthy-source-image")); }
                catch (IOException ignored) { return false; }
            }));
        }
    }

    /** A successful HTTP response with zero-filled image data is retried instead of archived as healthy. */
    @Test void retriesZeroFilledSourceImage() throws Exception {
        AtomicInteger requests = new AtomicInteger();
        server = HttpServer.create(new InetSocketAddress(0), 0);
        server.createContext("/page.jpg", exchange -> {
            byte[] bytes = requests.incrementAndGet() == 1 ? new byte[1024] : imageBytes("valid-test-image");
            exchange.sendResponseHeaders(200, bytes.length);
            try (var output = exchange.getResponseBody()) { output.write(bytes); }
        });
        server.start();
        String image = "http://127.0.0.1:" + server.getAddress().getPort() + "/page.jpg";
        createContext(new FakeDownloadProvider(() -> List.of(image)));
        service.queueDownload(new DownloadRequest("Zero Header Repair", "https://weebcentral.com/series/9F5B016A9C17CF7B9ED4E6B5D6", "Manga", "tester", "weebcentral", "", Map.of(), Map.of(), "", "normal"));
        Map<String, Object> finished = awaitTerminalTask(service);
        assertEquals("completed", finished.get("status"), String.valueOf(finished.get("message")));
        assertEquals(2, requests.get());
    }

    /**
     * Stop test resources after each case.
     */
    @AfterEach
    void tearDown() {
        if (service != null) {
            service.shutdown();
            service = null;
        }
        if (server != null) {
            server.stop(0);
            server = null;
        }
    }

    /**
     * Verify Raven retries chapter page lookup when a provider initially
     * returns no page URLs.
     *
     * @throws Exception when the local test server cannot be used
     */
    @Test
    void queueDownloadRetriesTransientEmptyPageLookup() throws Exception {
        server = startImageServer(new AtomicInteger(), false);
        String imageUrl = "http://127.0.0.1:" + server.getAddress().getPort() + "/images/page-1.jpg";
        AtomicInteger resolveAttempts = new AtomicInteger();

        TestContext context = createContext(new FakeDownloadProvider(
            () -> {
                if (resolveAttempts.incrementAndGet() == 1) {
                    return List.of();
                }
                return List.of(imageUrl);
            }
        ));

        service.queueDownload(new DownloadRequest(
            "Retry Series",
            "https://weebcentral.com/series/9F5B016A9C17CF7B9ED4E6B5D6",
            "Manga",
            "tester",
            "weebcentral",
            "",
            Map.of(),
            Map.of(),
            "",
            "normal"
        ));

        Map<String, Object> task = awaitTerminalTask(service);

        assertEquals("completed", task.get("status"));
        assertEquals(2, resolveAttempts.get());
        assertEquals(1, context.libraryService().listTitles().size());
    }

    /**
     * Verify Raven retries image downloads after a transient upstream rate
     * limit and still promotes the completed title.
     *
     * @throws Exception when the local test server cannot be used
     */
    @Test
    void queueDownloadRetriesRateLimitedImageFetches() throws Exception {
        AtomicInteger imageRequests = new AtomicInteger();
        server = startImageServer(imageRequests, true);
        String imageUrl = "http://127.0.0.1:" + server.getAddress().getPort() + "/images/page-1.jpg";

        TestContext context = createContext(new FakeDownloadProvider(() -> List.of(imageUrl)));

        service.queueDownload(new DownloadRequest(
            "Rate Limit Series",
            "https://weebcentral.com/series/77C832CD5F464257F045D4051B",
            "Manga",
            "tester",
            "weebcentral",
            "",
            Map.of(),
            Map.of(),
            "",
            "normal"
        ));

        Map<String, Object> task = awaitTerminalTask(service);

        assertEquals("completed", task.get("status"));
        assertEquals(2, imageRequests.get());
        Path downloadedRoot = context.logger().getDownloadsRoot().resolve("downloaded").resolve("manga").resolve("Rate_Limit_Series");
        try (Stream<Path> files = Files.list(downloadedRoot)) {
            assertFalse(files.toList().isEmpty());
        }
    }

    /**
     * Verify Raven refreshes chapter page URLs after a source image returns
     * 404 instead of retrying only the stale image URL.
     *
     * @throws Exception when the local test server cannot be used
     */
    @Test
    void queueDownloadRefreshesChapterPagesAfterImageNotFound() throws Exception {
        server = HttpServer.create(new InetSocketAddress(0), 0);
        server.createContext("/images/stale.jpg", (exchange) -> respond(exchange, 404, "missing"));
        server.createContext("/images/fresh.jpg", (exchange) -> {
            exchange.getResponseHeaders().add("Content-Type", "image/jpeg");
            respond(exchange, 200, "fresh-image");
        });
        server.start();
        AtomicInteger resolveAttempts = new AtomicInteger();
        int port = server.getAddress().getPort();

        TestContext context = createContext(new FakeDownloadProvider(
            () -> resolveAttempts.incrementAndGet() == 1
                ? List.of("http://127.0.0.1:" + port + "/images/stale.jpg")
                : List.of("http://127.0.0.1:" + port + "/images/fresh.jpg")
        ));

        service.queueDownload(new DownloadRequest(
            "Refresh Series",
            "https://weebcentral.com/series/6347263A6BE04C0445C93CE25F",
            "Manga",
            "tester",
            "weebcentral",
            "",
            Map.of(),
            Map.of(),
            "",
            "normal"
        ));

        Map<String, Object> task = awaitTerminalTask(service);

        assertEquals("completed", task.get("status"));
        assertEquals(2, resolveAttempts.get());
        assertEquals(1, context.libraryService().listTitles().size());
    }

    /**
     * Verify a chapter with no usable source pages is cataloged as missing
     * content instead of failing the whole title task.
     *
     * @throws Exception when the local test server cannot be used
     */
    @Test
    void queueDownloadMarksUnusableChapterMissingContent() throws Exception {
        server = HttpServer.create(new InetSocketAddress(0), 0);
        server.createContext("/images/missing.jpg", (exchange) -> respond(exchange, 404, "missing"));
        server.start();
        String imageUrl = "http://127.0.0.1:" + server.getAddress().getPort() + "/images/missing.jpg";

        TestContext context = createContext(new FakeDownloadProvider(() -> List.of(imageUrl)));

        service.queueDownload(new DownloadRequest(
            "Broken Series",
            "https://weebcentral.com/series/3094FC766F7BD8698221F95901",
            "Manga",
            "tester",
            "weebcentral",
            "",
            Map.of(),
            Map.of(),
            "",
            "normal"
        ));

        Map<String, Object> task = awaitTerminalTask(service);

        assertEquals("completed", task.get("status"));
        assertEquals(1, context.libraryService().listTitles().size());
        LibraryTitle title = context.libraryService().listTitles().getFirst();
        assertEquals("bad_source", title.qualityStatus());
        assertEquals(1, title.missingContentCount());
        assertEquals("0/1 clean downloads", title.qualitySummary());
        LibraryChapter chapter = title.chapters().getFirst();
        assertEquals("missing_content", chapter.qualityStatus());
        assertEquals(1, chapter.expectedPageCount());
        assertEquals(1, chapter.missingPageCount());
        assertEquals(List.of(1), chapter.missingPages());
        assertFalse(chapter.available());
    }

    /**
     * Verify a queued Raven title can persist its selected metadata snapshot
     * into the durable library projection after download completion.
     *
     * @throws Exception when the local test server cannot be used
     */
    @Test
    void queueDownloadPersistsSelectedMetadataAfterCompletion() throws Exception {
        server = startImageServer(new AtomicInteger(), false);
        String imageUrl = "http://127.0.0.1:" + server.getAddress().getPort() + "/images/page-1.jpg";

        TestContext context = createContext(new FakeDownloadProvider(() -> List.of(imageUrl)));

        service.queueDownload(new DownloadRequest(
            "Metadata Series",
            "https://weebcentral.com/series/AD88A45392A3E17573B8859A2B",
            "Manga",
            "tester",
            "weebcentral",
            "",
            Map.of(
                "provider", "mangadex",
                "providerSeriesId", "metadata-md",
                "title", "Metadata Series",
                "type", "Manga",
                "details", Map.of(
                    "title", "Metadata Series",
                    "summary", "Metadata summary",
                    "aliases", List.of("Metadata Series"),
                    "type", "Manga"
                )
            ),
            Map.of(),
            "",
            "normal"
        ));

        Map<String, Object> task = awaitTerminalTask(service);

        assertEquals("completed", task.get("status"));
        assertEquals(1, context.libraryService().listTitles().size());
        assertEquals("mangadex", context.libraryService().listTitles().getFirst().metadataProvider());
        assertFalse(context.libraryService().listTitles().getFirst().metadataMatchedAt().isBlank());
        assertFalse(context.brokerClient().getMetadataMatch(context.libraryService().listTitles().getFirst().id()).path("error").isTextual());
    }

    /**
     * Verify an unverified folder cannot turn a failed persistence task into
     * a completed download or an invented catalog title.
     *
     * @throws Exception when the temporary downloads root cannot be staged
     */
    @Test
    void restoreDoesNotCompleteFromAnUnverifiedFolder() throws Exception {
        FakeRavenBrokerClient brokerClient = new FakeRavenBrokerClient();
        brokerClient.setSetting("raven.download.providers", Map.of(
            "providers", List.of(Map.of(
                "id", "weebcentral",
                "enabled", true,
                "priority", 10
            ))
        ));
        TestLogger logger = new TestLogger(tempDir.resolve("downloads"), tempDir.resolve("logs"));
        RavenSettingsService settingsService = new RavenSettingsService(brokerClient, logger, List.of());
        DownloadProvider provider = new FakeDownloadProvider(() -> List.of());
        DownloadProviderRegistry providerRegistry = new DownloadProviderRegistry(List.of(provider), settingsService);
        LibraryService libraryService = new LibraryService(brokerClient, settingsService, logger);
        MetadataService metadataService = new MetadataService(List.of(), settingsService, brokerClient, libraryService, logger);
        DownloadIntakeService downloadIntakeService = new DownloadIntakeService(metadataService, providerRegistry);
        VpnService vpnService = new VpnService(settingsService, logger);

        Path completedRoot = logger.getDownloadsRoot()
            .resolve("downloaded")
            .resolve("manhwa")
            .resolve("A_Common_Story_of_a_Lady_s_New_Life");
        Files.createDirectories(completedRoot);
        Files.writeString(
            completedRoot.resolve("A Common Story of a Lady's New Life c001 [Scriptarr].cbz"),
            "fake-archive",
            StandardCharsets.UTF_8
        );

        brokerClient.putDownloadTask("failed-task", Map.ofEntries(
            Map.entry("taskId", "failed-task"),
            Map.entry("jobId", "failed-task"),
            Map.entry("titleId", ""),
            Map.entry("titleName", "A Common Story of a Lady's New Life"),
            Map.entry("titleUrl", "https://weebcentral.com/series/32AE423410A6CBC71506DB5248"),
            Map.entry("requestType", "Manhwa"),
            Map.entry("requestedBy", "tester"),
            Map.entry("status", "failed"),
            Map.entry("message", "Failed to persist Raven title."),
            Map.entry("percent", 90),
            Map.entry("queuedAt", "2026-04-24T00:00:00Z"),
            Map.entry("updatedAt", "2026-04-24T00:00:00Z")
        ));

        service = new DownloaderService(
            providerRegistry,
            vpnService,
            libraryService,
            downloadIntakeService,
            metadataService,
            brokerClient,
            settingsService,
            logger
        );

        service.restorePersistedTasks();

        Map<String, Object> task = service.snapshot().getFirst();
        assertEquals("failed", task.get("status"));
        assertTrue(((Number) task.get("percent")).intValue() < 100);
        assertTrue(libraryService.listTitles().isEmpty());
    }

    /**
     * Build a DownloaderService with in-memory broker state and a temporary
     * downloads root.
     *
     * @param provider fake provider under test
     * @return assembled test context
     */
    private TestContext createContext(DownloadProvider provider) {
        FakeRavenBrokerClient brokerClient = new FakeRavenBrokerClient();
        brokerClient.setSetting("raven.download.providers", Map.of(
            "providers", List.of(Map.of(
                "id", "weebcentral",
                "enabled", true,
                "priority", 10
            ))
        ));
        TestLogger logger = new TestLogger(tempDir.resolve("downloads"), tempDir.resolve("logs"));
        RavenSettingsService settingsService = new RavenSettingsService(brokerClient, logger, List.of());
        DownloadProviderRegistry providerRegistry = new DownloadProviderRegistry(List.of(provider), settingsService);
        LibraryService libraryService = new LibraryService(brokerClient, settingsService, logger);
        MetadataService metadataService = new MetadataService(List.of(), settingsService, brokerClient, libraryService, logger);
        DownloadIntakeService downloadIntakeService = new DownloadIntakeService(metadataService, providerRegistry);
        VpnService vpnService = new VpnService(settingsService, logger);
        service = new DownloaderService(
            providerRegistry,
            vpnService,
            libraryService,
            downloadIntakeService,
            metadataService,
            brokerClient,
            settingsService,
            logger
        );
        return new TestContext(service, libraryService, brokerClient, logger);
    }

    /**
     * Await the first terminal task Raven records for the queued download.
     *
     * @param downloaderService service under test
     * @return terminal task snapshot
     * @throws Exception when the task never finishes
     */
    private Map<String, Object> awaitTerminalTask(DownloaderService downloaderService) throws Exception {
        long deadline = System.nanoTime() + Duration.ofSeconds(20).toNanos();
        while (System.nanoTime() < deadline) {
            List<Map<String, Object>> tasks = downloaderService.snapshot();
            if (!tasks.isEmpty()) {
                Map<String, Object> task = tasks.getFirst();
                String status = String.valueOf(task.getOrDefault("status", ""));
                if ("completed".equals(status) || "failed".equals(status)) {
                    return task;
                }
            }
            Thread.sleep(50L);
        }
        throw new IllegalStateException("Raven task did not reach a terminal state in time.");
    }

    /**
     * Start a tiny local image server for retrying downloader tests.
     *
     * @param requestCount counter for image requests
     * @param rateLimitFirst whether the first request should return HTTP 429
     * @return started local HTTP server
     * @throws IOException when the server cannot start
     */
    private HttpServer startImageServer(AtomicInteger requestCount, boolean rateLimitFirst) throws IOException {
        HttpServer localServer = HttpServer.create(new InetSocketAddress(0), 0);
        localServer.createContext("/images/page-1.jpg", (exchange) -> {
            int attempt = requestCount.incrementAndGet();
            if (rateLimitFirst && attempt == 1) {
                respond(exchange, 429, "slow down");
                return;
            }
            exchange.getResponseHeaders().add("Content-Type", "image/jpeg");
            respond(exchange, 200, "fake-image");
        });
        localServer.start();
        return localServer;
    }

    /**
     * Send a fixed HTTP response for the lightweight local server.
     *
     * @param exchange active HTTP exchange
     * @param status response status code
     * @param body response body
     * @throws IOException when the response cannot be written
     */
    private void respond(HttpExchange exchange, int status, String body) throws IOException {
        byte[] payload = status == 200 ? imageBytes(body) : body.getBytes(StandardCharsets.UTF_8);
        exchange.sendResponseHeaders(status, payload.length);
        exchange.getResponseBody().write(payload);
        exchange.close();
    }

    /**
     * Shared test context for the downloader retry tests.
     *
     * @param downloaderService service under test
     * @param libraryService library projection used by the service
     * @param brokerClient in-memory Raven broker used by the service
     * @param logger temporary filesystem logger
     */
    private record TestContext(
        DownloaderService downloaderService,
        LibraryService libraryService,
        FakeRavenBrokerClient brokerClient,
        TestLogger logger
    ) {
    }

    /**
     * Fake provider that exposes one chapter and caller-controlled page
     * resolution behavior.
     */
    private static final class FakeDownloadProvider implements DownloadProvider {
        private final Function<String, List<String>> pageSupplier;
        private List<Map<String, String>> chapters = List.of(Map.of(
            "chapter_number", "1", "chapter_title", "Chapter 1", "href", "https://weebcentral.com/chapters/retry-demo-1"));

        private FakeDownloadProvider(PageSupplier pageSupplier) {
            this.pageSupplier = ignored -> pageSupplier.pages();
        }

        private FakeDownloadProvider(Function<String, List<String>> pageSupplier) {
            this.pageSupplier = pageSupplier;
        }

        @Override
        public String id() {
            return "weebcentral";
        }

        @Override
        public String name() {
            return "WeebCentral";
        }

        @Override
        public boolean supportsUrl(String titleUrl) {
            return titleUrl != null && titleUrl.contains("weebcentral");
        }

        @Override
        public List<Map<String, String>> searchTitles(String query) {
            return List.of();
        }

        @Override
        public BulkBrowseResult browseTitlesAlphabetically(String type, boolean adultContent, String titlePrefix) {
            return new BulkBrowseResult(List.of(), 0);
        }

        @Override
        public TitleDetails getTitleDetails(String titleUrl) {
            return new TitleDetails(
                "Retryable test title.",
                "Manga",
                List.of(),
                "ongoing",
                "2026",
                false,
                true,
                false,
                List.of(),
                List.of()
            );
        }

        @Override
        public List<Map<String, String>> getChapters(String titleUrl) {
            return chapters;
        }

        @Override
        public List<String> resolvePages(String chapterUrl) {
            return pageSupplier.apply(chapterUrl);
        }
    }

    /**
     * Minimal logger that keeps downloader tests inside the temporary test
     * workspace.
     */
    private static final class TestLogger extends ScriptarrLogger {
        private final Path downloadsRoot;
        private final Path logsRoot;

        private TestLogger(Path downloadsRoot, Path logsRoot) {
            this.downloadsRoot = downloadsRoot;
            this.logsRoot = logsRoot;
            // Production logger initialization establishes the mounted root before downloader admission.
            try { Files.createDirectories(downloadsRoot); Files.createDirectories(logsRoot); }
            catch (IOException unavailable) { throw new java.io.UncheckedIOException(unavailable); }
        }

        @Override
        public Path getDownloadsRoot() {
            return downloadsRoot;
        }

        @Override
        public Path getLogsRoot() {
            return logsRoot;
        }

        @Override
        public void info(String tag, String message) {
        }

        @Override
        public void info(String tag, String message, String detail) {
        }

        @Override
        public void warn(String tag, String message) {
        }

        @Override
        public void warn(String tag, String message, String detail) {
        }

        @Override
        public void error(String tag, String message, Throwable error) {
        }
    }

    /**
     * Functional interface for fake provider page resolution.
     */
    @FunctionalInterface
    private interface PageSupplier {
        List<String> pages();
    }
}
