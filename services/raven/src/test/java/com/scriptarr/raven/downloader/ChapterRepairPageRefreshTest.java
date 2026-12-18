package com.scriptarr.raven.downloader;

import com.scriptarr.raven.downloader.providers.DownloadProvider;
import com.scriptarr.raven.downloader.providers.DownloadProviderRegistry;
import com.scriptarr.raven.library.ArchiveDownloadEvidence;
import com.scriptarr.raven.library.LibraryService;
import com.scriptarr.raven.metadata.MetadataService;
import com.scriptarr.raven.settings.RavenSettingsService;
import com.scriptarr.raven.support.FakeRavenBrokerClient;
import com.scriptarr.raven.support.ScriptarrLogger;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.test.util.ReflectionTestUtils;
import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/** Real image HTTP requests prove expired repair page lists refresh without discarding partial evidence. */
class ChapterRepairPageRefreshTest {
    /** Exercise the 21-page failure with a valid JPEG named PNG and HTML in slot eight. */
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(booleans = {false,true})
    void repairsOnlyBadPage(boolean alternate, @TempDir Path root) throws Exception {
        var picture = new java.io.ByteArrayOutputStream();
        javax.imageio.ImageIO.write(new java.awt.image.BufferedImage(8, 8, 1), "jpg", picture);
        byte[] good = picture.toByteArray();
        var damaged = root.resolve("old.cbz");
        try (var zip = new java.util.zip.ZipOutputStream(Files.newOutputStream(damaged))) {
            for (int i = 1; i <= 21; i++) {
                zip.putNextEntry(new java.util.zip.ZipEntry("%03d.png".formatted(i)));
                zip.write(i == 8 ? "<!DOCTYPE html><title>Error</title>".getBytes(java.nio.charset.StandardCharsets.UTF_8) : good);
            }
        }
        byte[] original = Files.readAllBytes(damaged);
        String source = "https://weebcentral.com/chapters/ABC";
        var title = mock(com.scriptarr.raven.library.LibraryTitle.class);
        when(title.sourceUrl()).thenReturn("https://weebcentral.com/series/ABC/QA");
        var chapter = new com.scriptarr.raven.library.LibraryChapter("c5", "Chapter 5", "5", 21, "", true,
            damaged.toString(), source, "clean", 21, 0, List.of(), List.of(), null);
        when(title.chapters()).thenReturn(List.of(chapter));
        assertEquals(true, ChapterRepairSelection.freeze(title, List.of("c5")).getFirst().get("reuseValidPages"));
        var requests = new java.util.concurrent.ConcurrentLinkedQueue<String>();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            requests.add(exchange.getRequestURI().getPath());
            byte[] body = alternate && "/008.png".equals(exchange.getRequestURI().getPath()) ? "<html>error</html>".getBytes() : good;
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.start();
        var broker = new FakeRavenBrokerClient();
        var logger = mock(ScriptarrLogger.class);
        when(logger.getDownloadsRoot()).thenReturn(root);
        var settings = new RavenSettingsService(broker, logger, List.of());
        var registry = mock(DownloadProviderRegistry.class);
        var service = new DownloaderService(registry, null, mock(LibraryService.class),
            mock(DownloadIntakeService.class), mock(MetadataService.class), broker, settings, logger);
        try {
            DownloadProvider provider = mock(DownloadProvider.class);
            String base = "http://127.0.0.1:" + server.getAddress().getPort();
            when(provider.resolvePages(source)).thenReturn(java.util.stream.IntStream.rangeClosed(1, 21)
                .mapToObj(i -> base + "/%03d.png".formatted(i)).toList());
            var secondary = mock(com.scriptarr.raven.downloader.providers.MangaPillProvider.class);
            TitleDetails facts = new TitleDetails("", "manga", List.of(),"","",false,null,null,List.of(),List.of(),"QA",List.of(),"");
            when(registry.enabledProviders()).thenReturn(List.of(provider, secondary));
            when(registry.resolve("weebcentral",title.sourceUrl())).thenReturn(java.util.Optional.of(provider));
            when(provider.id()).thenReturn("weebcentral");
            when(provider.supportsUrl(title.sourceUrl())).thenReturn(true);
            when(provider.getTitleDetails(title.sourceUrl())).thenReturn(facts);
            when(secondary.id()).thenReturn("mangapill");
            when(secondary.searchTitles("QA")).thenReturn(List.of(Map.of("title","QA","href","alt")));
            when(secondary.getTitleDetails("alt")).thenReturn(facts);
            when(secondary.getChapters("alt")).thenReturn(List.of(Map.of("chapter_number","5","href","alt5")));
            when(secondary.resolvePages("alt5")).thenReturn(java.util.stream.IntStream.rangeClosed(1,21)
                .mapToObj(i->base+"/alt"+i+".jpg").toList());
            var request = new DownloadRequest("QA", title.sourceUrl(), "Manga", "owner", "weebcentral", "", Map.of(), Map.of(), "", "normal");
            DownloaderService.ChapterDownloadResult result = ReflectionTestUtils.invokeMethod(service, "downloadRepairCandidate", provider,
                request, Map.of("chapter_number", "5", "chapter_title", "Chapter 5", "href", source, "expectedPageCount", 21,
                    "reuseArchive", damaged), root.resolve("private"));
            assertNotNull(result);
            if (alternate) assertEquals(List.of("/alt7.jpg","/alt9.jpg","/alt8.jpg"),requests.stream().filter(p->!p.equals("/008.png")).toList());
            else assertEquals(List.of("/008.png"), List.copyOf(requests));
            assertArrayEquals(original, Files.readAllBytes(damaged));
            try (var zip = new java.util.zip.ZipFile(result.archivePath().toFile())) {
                assertEquals(alternate ? 22 : 21, zip.size());
                if (alternate) assertNotNull(zip.getEntry("scriptarr-page-repair.json"));
                for (var e : zip.stream().filter(entry->!entry.getName().endsWith(".json")).toList()) assertArrayEquals(good, zip.getInputStream(e).readAllBytes());
            }
        } finally { service.shutdown(); server.stop(0); }
    }

    /** A refreshed source list replaces expired URLs while the failed private CBZ stays retained. */
    @Test void expiredUrlsRefreshToCompleteCandidate(@TempDir Path root) throws Exception {
        var image = new java.io.ByteArrayOutputStream(); javax.imageio.ImageIO.write(new java.awt.image.BufferedImage(8,8,java.awt.image.BufferedImage.TYPE_INT_RGB), "png", image);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
        server.createContext("/", exchange -> {boolean expired = exchange.getRequestURI().getPath().contains("expired"); byte[] bytes = expired ? new byte[0] : image.toByteArray();
            exchange.sendResponseHeaders(expired ? 404 : 200, expired ? -1 : bytes.length); if (!expired) exchange.getResponseBody().write(bytes); exchange.close();}); server.start();
        FakeRavenBrokerClient broker = new FakeRavenBrokerClient(); ScriptarrLogger logger = mock(ScriptarrLogger.class); when(logger.getDownloadsRoot()).thenReturn(root);
        RavenSettingsService settings = new RavenSettingsService(broker,logger,List.of());
        DownloaderService service = new DownloaderService(new DownloadProviderRegistry(List.of(),settings),null,mock(LibraryService.class),mock(DownloadIntakeService.class),mock(MetadataService.class),broker,settings,logger);
        try {
            String base = "http://127.0.0.1:"+server.getAddress().getPort(), source = "https://weebcentral.com/chapters/ABC";
            DownloadProvider provider = mock(DownloadProvider.class);
            when(provider.resolvePages(source)).thenReturn(List.of(base+"/001.png",base+"/expired.png"),List.of(base+"/001.png",base+"/fresh.png"));
            DownloadRequest request = new DownloadRequest("QA","https://weebcentral.com/series/ABC/QA","Manhua","owner","weebcentral","",Map.of(),Map.of(),"","normal");
            DownloaderService.ChapterDownloadResult result = ReflectionTestUtils.invokeMethod(service,"downloadRepairCandidate",provider,request,
                Map.of("chapter_number","1","chapter_title","Chapter 1","href",source,"expectedPageCount",2),root.resolve("private"));
            assertNotNull(result); assertEquals("clean",result.qualityStatus()); assertEquals(0,result.missingPageCount()); verify(provider,times(2)).resolvePages(source);
            try (var paths = Files.walk(root.resolve("private"))) {
                var archives = paths.filter(p -> p.toString().endsWith(".cbz")).toList(); assertEquals(2,archives.size());
                Path retained = archives.stream().filter(p -> !p.equals(result.archivePath())).findFirst().orElseThrow();
                assertEquals(List.of(2),ArchiveDownloadEvidence.read(retained,source,2).missing());
            }
        } finally {service.shutdown();server.stop(0);}
    }
}
