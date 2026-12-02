package com.scriptarr.raven.downloader;

import java.net.UnknownHostException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

/** Isolated WAN failure injection without touching production networking. */
class DownloadConnectivityTest {
    /** Offline probes pace reconnects and require two fresh good observations before recovery. */
    @Test void recoversOnlyAfterTwoStableChecksAndPacesReconnects() {
        AtomicLong time = new AtomicLong(); AtomicBoolean online = new AtomicBoolean(); AtomicInteger reconnects = new AtomicInteger();
        DownloadConnectivity c = new DownloadConnectivity(new DownloadConnectivity.Probe() {
            @Override public boolean online() { return online.get(); }
            @Override public void reconnect() { reconnects.incrementAndGet(); }
        }, time::get);
        try {
            c.snapshot(); assertEquals(0, reconnects.get());
            c.requestRecovery(); c.tick(); assertEquals(1, reconnects.get()); assertFalse(c.stableOnline());
            time.set(30000); c.tick(); assertEquals(1, reconnects.get());
            time.set(300000); c.tick(); assertEquals(2, reconnects.get());
            online.set(true); time.set(330000); c.tick(); assertFalse(c.stableOnline());
            time.set(359999); c.tick(); assertFalse(c.stableOnline());
            time.set(360000); c.tick(); assertTrue(c.stableOnline());
            assertEquals(false, c.snapshot().get("recovering"));
            assertTrue(c.confirmOutage() == false); assertEquals(2, reconnects.get());
        } finally { c.shutdown(); }
    }

    /** DNS and transport failures are distinct from challenge, certificate, and HTTP failures. */
    @Test void classifiesTransportWithoutTreatingHttpAccessDenialsAsOutages() {
        assertEquals("network_dns", SourceFailure.classify(new IllegalStateException(new UnknownHostException("fixture"))));
        assertEquals("source_http_403", SourceFailure.classify(new org.jsoup.HttpStatusException("denied", 403, "https://example.test")));
        assertFalse(SourceFailure.network(new javax.net.ssl.SSLHandshakeException("certificate rejected")));
        assertFalse(SourceFailure.network(new SourceFailure("source_challenge", "Challenge", null)));
        assertTrue(SourceFailure.network(new java.net.ConnectException("offline")));
    }
}
