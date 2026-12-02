package com.scriptarr.raven.downloader;

import com.scriptarr.raven.support.ScriptarrLogger;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.mock;

/** Local source fixtures keep access failures distinct from empty successful discovery. */
class ChapterDiscoveryFailureTest {
    /** Structural challenges remain explicit source errors.
     * @throws Exception on fixture failure */
    @Test void challengeIsNotAnEmptySuccess() throws Exception {
        ChapterDiscoveryResult result = discover("<html><title>Just a moment</title><form id='challenge-form'></form></html>");
        assertEquals("source_challenge", result.failureCode()); assertFalse(result.error().isBlank()); assertFalse(result.unavailable());
    }

    /** An HTMX attribute cannot redirect a lookup outside the exact series.
     * @throws Exception on fixture failure */
    @Test void rejectsCrossOriginAndWrongSeriesChapterEndpoints() throws Exception {
        for (String url : new String[]{"https://untrusted.invalid/series/demo/full-chapter-list", "/series/other/full-chapter-list"}) {
            ChapterDiscoveryResult result = discover("<button hx-get='" + url + "'>Show All Chapters</button>");
            assertEquals("source_invalid_endpoint", result.failureCode()); assertFalse(result.unavailable());
        }
    }

    /** @param html source document @return typed outcome @throws Exception on fixture failure */
    private ChapterDiscoveryResult discover(String html) throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress(0), 0);
        server.createContext("/series/demo", exchange -> {
            byte[] data = html.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "text/html; charset=utf-8");
            exchange.sendResponseHeaders(200, data.length); exchange.getResponseBody().write(data); exchange.close();
        });
        server.start();
        try { return new TitleScraper(mock(ScriptarrLogger.class)).discoverChapters("http://127.0.0.1:" + server.getAddress().getPort() + "/series/demo/Title"); }
        finally { server.stop(0); }
    }
}
