package com.scriptarr.raven.downloader;

import com.scriptarr.raven.vpn.VpnService;
import jakarta.annotation.PreDestroy;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.LongSupplier;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.event.EventListener;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.stereotype.Component;

/** Cached protected connectivity, separate from application liveness and source content availability. */
@Component
public class DownloadConnectivity {
    /** One bounded probe or protected reconnect. */
    interface Probe {
        /** @return DNS/TLS/HTTP reachability; HTTP access denials are not internet outages */
        boolean online();
        /** Re-establish the configured tunnel without sending unprotected source requests. */
        void reconnect();
    }

    private final Probe probe;
    private final LongSupplier clock;
    private final AtomicBoolean probing = new AtomicBoolean();
    private final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread thread = new Thread(r, "raven-network-recovery"); thread.setDaemon(true); return thread;
    });
    private volatile long checkedAt = -30000, firstSuccess = -1, lastReconnect = -300000;
    private volatile int successes;
    private volatile boolean known, online, demanded;

    /** @param vpn owner of protected provider egress */
    @Autowired public DownloadConnectivity(VpnService vpn) {
        this(new Probe() {
            private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3))
                .followRedirects(HttpClient.Redirect.NEVER).build();
            @Override public boolean online() {
                try {
                    if (!vpn.prepareNetworkProbe(false)) return false;
                    var request = HttpRequest.newBuilder(URI.create("https://weebcentral.com/"))
                        .timeout(Duration.ofSeconds(5)).method("HEAD", HttpRequest.BodyPublishers.noBody()).build();
                    var future = client.sendAsync(request, HttpResponse.BodyHandlers.discarding());
                    try { return future.get(6, TimeUnit.SECONDS).statusCode() >= 100; }
                    finally { if (!future.isDone()) future.cancel(true); }
                } catch (Exception error) {
                    for (Throwable cause = error; cause != null; cause = cause.getCause()) {
                        if (cause instanceof javax.net.ssl.SSLHandshakeException) return true;
                    }
                    return false;
                }
            }
            @Override public void reconnect() { vpn.prepareNetworkProbe(true); }
        }, System::currentTimeMillis);
    }

    /** @param probe deterministic transport @param clock monotonic wall-clock fixture */
    DownloadConnectivity(Probe probe, LongSupplier clock) { this.probe = probe; this.clock = clock; }

    /** Start recovery only from lifecycle demand, never from observational status calls. */
    @EventListener(ApplicationReadyEvent.class)
    public void start() { worker.scheduleWithFixedDelay(this::tick, 0, 30, TimeUnit.SECONDS); }

    /** Signal durable network-wait work. */
    public void requestRecovery() { demanded = true; }

    /** @return bounded cached readiness for a title execution; no forced reconnect on this thread */
    public boolean check() {
        long now = clock.getAsLong();
        if (known && now - checkedAt < 30000) return online;
        if (!probing.compareAndSet(false, true)) return known && online;
        try {
            boolean result = probe.online();
            long finished = clock.getAsLong();
            if (result) { if (!online || firstSuccess < 0) { firstSuccess = finished; successes = 0; } successes++; }
            else { successes = 0; firstSuccess = -1; demanded = true; }
            online = result; checkedAt = finished; known = true;
            return result;
        } finally { probing.set(false); }
    }

    /** @return an independent transport check after an actual source transport failure */
    boolean confirmOutage() {
        checkedAt = -30000;
        return !check();
    }

    /** @return two successful protected checks separated by at least thirty seconds */
    public boolean stableOnline() {
        return known && online && successes >= 2 && clock.getAsLong() - firstSuccess >= 30000
            && clock.getAsLong() - checkedAt < 60000;
    }

    /** Bounded reconnect pacing; a source HTTP denial never triggers tunnel rotation. */
    void tick() {
        if (!demanded) return;
        try {
            if (!check() && clock.getAsLong() - lastReconnect >= 300000) {
                lastReconnect = clock.getAsLong();
                probe.reconnect();
            }
            if (stableOnline()) demanded = false;
        } catch (Exception ignored) { /* Retain offline state and retry only on the lifecycle clock. */ }
    }

    /** @return cached diagnostics without network calls or durable writes */
    public Map<String, Object> snapshot() {
        return Map.of("state", !known ? "unknown" : online ? "online" : "offline", "checkedAt", known ? checkedAt : 0,
            "stable", stableOnline(), "recovering", demanded, "probing", probing.get());
    }

    /** Stop background probes. */
    @PreDestroy public void shutdown() { worker.shutdownNow(); }
}
