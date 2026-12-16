package com.scriptarr.raven.downloader;

import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

/** Real execution barriers prove independent resource limits, bounded buffering and cancellation. */
class DownloadPipelineSchedulerTest {
    /** Six converters coexist with four source titles, without spreading a canonical title.
     * @throws Exception on a missed barrier */
    @Test void sixConvertersDoNotOccupyFourSourceSlots() throws Exception {
        TitleTaskScheduler scheduler = new TitleTaskScheduler(4);
        CountDownLatch converted = new CountDownLatch(6), sources = new CountDownLatch(4), release = new CountDownLatch(1);
        try {
            scheduler.resizeConversions(6, Map.of("ai", 3, "pc", 3), 12);
            for (int i = 0; i < 6; i++) {
                int n = i;
                scheduler.execute(new Work(n, true, "manga", () -> {
                    try { scheduler.awaitConversion("t" + n, "canonical" + n, n < 3 ? "ai" : "pc", () -> false); converted.countDown(); await(release); }
                    catch (InterruptedException error) { Thread.currentThread().interrupt(); }
                }));
            }
            assertTrue(converted.await(3, TimeUnit.SECONDS));
            for (int i = 6; i < 10; i++) scheduler.execute(new Work(i, false, "manga", () -> {sources.countDown(); await(release);}));
            assertTrue(sources.await(3, TimeUnit.SECONDS));
            assertEquals(4, scheduler.pipeline().get("downloading"));
            assertEquals(6, scheduler.pipeline().get("converting"));
            scheduler.resizeConversions(4, Map.of("ai", 2, "pc", 2), 12);
            assertEquals(6, scheduler.pipeline().get("converting"), "Reductions preserve accepted work");
        } finally {release.countDown(); scheduler.shutdownNow();}
    }

    /** Every in-flight download reserves buffer room, and a blocked converter releases its source slot.
     * @throws Exception on a missed barrier */
    @Test void twelveReservationsApplyBackpressureBeforeStartingTheThirteenth() throws Exception {
        TitleTaskScheduler scheduler = new TitleTaskScheduler(4);
        CountDownLatch waiting = new CountDownLatch(12), release = new CountDownLatch(1), thirteenth = new CountDownLatch(1);
        try {
            scheduler.resizeConversions(0, Map.of(), 12);
            for (int i = 0; i < 12; i++) {
                int n = i;
                scheduler.execute(new Work(n, false, "manga", () -> {scheduler.releaseSource("t" + n); waiting.countDown(); await(release);}));
            }
            assertTrue(waiting.await(3, TimeUnit.SECONDS));
            scheduler.execute(new Work(12, false, "manga", thirteenth::countDown));
            assertFalse(thirteenth.await(100, TimeUnit.MILLISECONDS));
            assertEquals(12L, scheduler.pipeline().get("waiting"));
            release.countDown(); assertTrue(thirteenth.await(3, TimeUnit.SECONDS));
        } finally {release.countDown(); scheduler.shutdownNow();}
    }

    /** Owner closure holds waiting conversions; cancellation and same-title overlap cannot gain lanes.
     * @throws Exception on a missed barrier */
    @Test void ownerPauseAndCanonicalTitleFenceRemainEffective() throws Exception {
        TitleTaskScheduler scheduler = new TitleTaskScheduler(4);
        CountDownLatch started = new CountDownLatch(2), release = new CountDownLatch(1);
        AtomicInteger accepted = new AtomicInteger();
        try {
            scheduler.admit("run", true, Set.of("batch")); scheduler.resizePerType(4);
            scheduler.resizeConversions(6, Map.of("ai", 3, "pc", 3), 12);
            for (int i = 0; i < 2; i++) {
                int n = i;
                scheduler.execute(new Work(n, false, "manga", () -> {started.countDown(); await(release);}) {
                    @Override public String runId() {return "run";}
                    @Override public String batchId() {return "batch";}
                });
            }
            assertTrue(started.await(3, TimeUnit.SECONDS));
            scheduler.close("run");
            assertFalse(scheduler.tryConversion("t0", "same", "ai", () -> false));
            scheduler.admit("run", true, Set.of("batch"));
            if (scheduler.tryConversion("t0", "same", "ai", () -> false)) accepted.incrementAndGet();
            if (scheduler.tryConversion("t1", "same", "pc", () -> false)) accepted.incrementAndGet();
            assertEquals(1, accepted.get());
            assertThrows(java.util.concurrent.CancellationException.class, () -> scheduler.tryConversion("t1", "same", "pc", () -> true));
        } finally {release.countDown(); scheduler.shutdownNow();}
    }

    /** @param barrier independent controlled execution lifetime */
    private static void await(CountDownLatch barrier) {
        try {barrier.await();} catch (InterruptedException error) {Thread.currentThread().interrupt();}
    }

    /** Minimal production-shaped scheduler identity, independent of thread identity. */
    private static class Work implements TitleTaskScheduler.Task {
        private final int n;
        private final boolean ready;
        private final String type;
        private final Runnable action;
        /** @param n stable order @param ready restored verified handoff @param type library type @param action execution */
        Work(int n, boolean ready, String type, Runnable action) {this.n = n; this.ready = ready; this.type = type; this.action = action;}
        @Override public String taskId() {return "t" + n;}
        @Override public String runId() {return "";}
        @Override public String batchId() {return "";}
        @Override public String type() {return type;}
        @Override public boolean conversionReady() {return ready;}
        @Override public void run() {action.run();}
        @Override public int compareTo(TitleTaskScheduler.Task other) {return Integer.compare(n, ((Work) other).n);}
    }
}
