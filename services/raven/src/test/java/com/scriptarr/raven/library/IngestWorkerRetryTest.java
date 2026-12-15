package com.scriptarr.raven.library;

import org.junit.jupiter.api.Test;
import java.net.ConnectException;
import java.time.Duration;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import static org.junit.jupiter.api.Assertions.*;

/** Retry windows never start another binary transfer after expiry or lease loss. */
class IngestWorkerRetryTest {
    /** Untyped HTTP response loss replays the same operation instead of failing a title immediately.
     * @throws Exception if the bounded retry does not recover */
    @Test void plainUploadIOExceptionRetriesWithoutChangingIdentity() throws Exception {
        AtomicInteger calls = new AtomicInteger();
        IngestWorkerRuntime.retryTransfer(() -> {
            if (calls.incrementAndGet() == 1) throw new java.io.IOException("HTTP/1.1 response ended without a typed socket cause");
        }, new AtomicLong(System.currentTimeMillis() + 10000), Duration.ofSeconds(3));
        assertEquals(2, calls.get());
    }

    /** Certificate and filesystem failures remain permanent, even inside an IOException wrapper. */
    @Test void permanentFailuresAreNeverRetriedAsTransportLoss() {
        assertFalse(IngestBrokerClient.transientFailure(new java.io.IOException("wrapper", new javax.net.ssl.SSLHandshakeException("untrusted certificate"))));
        assertFalse(IngestBrokerClient.transientFailure(new java.nio.file.NoSuchFileException("isolated-missing-artifact")));
        assertTrue(IngestBrokerClient.transientFailure(new java.net.UnknownHostException("isolated.invalid")));
    }
    /** A backoff reaching the recovery deadline must retain the failure without another transfer. */
    @Test void recoveryDeadlineStopsBeforeAnotherTransfer() {
        AtomicInteger calls = new AtomicInteger();
        ConnectException failure = new ConnectException("isolated outage");
        assertSame(failure, assertThrows(ConnectException.class, () -> IngestWorkerRuntime.retryTransfer(() -> {
            calls.incrementAndGet(); throw failure;
        }, new AtomicLong(System.currentTimeMillis() + 10000), Duration.ofMillis(25))));
        assertEquals(1, calls.get());
    }

    /** An expired lease prevents even the first attempt. */
    @Test void expiredLeaseStopsBeforeAnyTransfer() {
        AtomicInteger calls = new AtomicInteger();
        assertThrows(InterruptedException.class, () -> IngestWorkerRuntime.retryTransfer(calls::incrementAndGet,
            new AtomicLong(System.currentTimeMillis() - 1), Duration.ofMillis(25)));
        assertEquals(0, calls.get());
    }
}
