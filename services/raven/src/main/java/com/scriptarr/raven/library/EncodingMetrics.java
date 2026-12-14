package com.scriptarr.raven.library;

import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.LongAdder;

/** Per-lease, content-free stage timings; never changes the immutable output identity. */
final class EncodingMetrics {
    private final ConcurrentHashMap<String, LongAdder> elapsed = new ConcurrentHashMap<>();

    /** @param stage fixed operation name @return a monotonic timing scope */
    Span measure(String stage) { return new Span(stage); }

    /** @return completed stage time in milliseconds, safe for the heartbeat thread */
    Map<String, Long> snapshot() {
        Map<String, Long> result = new TreeMap<>();
        elapsed.forEach((key, value) -> result.put(key, value.sum() / 1_000_000));
        return Map.copyOf(result);
    }

    /** A single native operation or transfer timed without retaining paths or content. */
    final class Span implements AutoCloseable {
        private final String stage;
        private final long started = System.nanoTime();

        /** @param stage fixed operation name */
        private Span(String stage) { this.stage = stage; }

        /** Record elapsed time when the operation ends, including exceptional completion. */
        @Override public void close() { elapsed.computeIfAbsent(stage, key -> new LongAdder()).add(System.nanoTime() - started); }
    }
}
