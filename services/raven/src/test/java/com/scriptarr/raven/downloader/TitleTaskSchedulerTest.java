package com.scriptarr.raven.downloader;

import java.util.List;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

/** Exercises admission with real competing threads and deterministic completion barriers. */
class TitleTaskSchedulerTest {
    /** All types get a slot despite an older Manga backlog; each holds it through final processing.
     * @throws Exception on missed execution */
    @Test void fourTypesProgressTogetherWithoutBorrowingOrWorkerStarvation() throws Exception {
        TitleTaskScheduler scheduler = new TitleTaskScheduler(6);
        CountDownLatch started = new CountDownLatch(4), release = new CountDownLatch(1), second = new CountDownLatch(1);
        AtomicInteger activeManga = new AtomicInteger(), maxManga = new AtomicInteger();
        try {
            for (int i = 0; i < 20; i++) {
                int index = i;
                scheduler.execute(new Work(i, "run", "manga", "manga", () -> {
                    maxManga.accumulateAndGet(activeManga.incrementAndGet(), Math::max);
                    if (index == 0) started.countDown(); else second.countDown();
                    await(release);
                    activeManga.decrementAndGet();
                }));
            }
            for (String type : List.of("manhwa", "manhua", "oel")) scheduler.execute(new Work(100 + type.length(), "run", type, type,
                () -> { started.countDown(); await(release); }));
            assertEquals(4, started.getCount(), "Restored bulk work waits for lifecycle admission");
            scheduler.admit("run", true, Set.of("manga", "manhwa", "manhua", "oel"));
            assertTrue(started.await(3, TimeUnit.SECONDS));
            assertFalse(second.await(100, TimeUnit.MILLISECONDS), "Unused capacity cannot start another Manga");
            release.countDown();
            assertTrue(second.await(3, TimeUnit.SECONDS));
            assertEquals(1, maxManga.get());
        } finally { release.countDown(); scheduler.shutdownNow(); }
    }

    /** Two lanes per type share eight global slots and a live decrease drains existing work.
     * @throws Exception on a missed execution barrier */
    @Test void twoPerTypeAcrossRunsNeverBorrowAThirdLane() throws Exception {
        TitleTaskScheduler scheduler = new TitleTaskScheduler(8);
        CountDownLatch started = new CountDownLatch(8), release = new CountDownLatch(1), third = new CountDownLatch(1);
        try {
            scheduler.resizePerType(2);
            for(String run : List.of("one","two")) scheduler.admit(run,true,Set.of("a"));
            for(String type : List.of("manga","manhwa","manhua","oel")) for(int i=0;i<2;i++) {
                scheduler.execute(new Work(i,"one","a",type,()->{started.countDown();await(release);}));
            }
            assertTrue(started.await(3,TimeUnit.SECONDS));
            scheduler.execute(new Work(99,"two","a","manga",third::countDown));
            scheduler.resizePerType(1);
            assertFalse(third.await(100,TimeUnit.MILLISECONDS));
            release.countDown();
            assertTrue(third.await(3,TimeUnit.SECONDS));
        } finally {release.countDown();scheduler.shutdownNow();}
    }

    /** Three type lanes never exceed eight global titles, and a reduction drains existing work.
     * @throws Exception if a scheduler barrier is missed */
    @Test void threePerTypeRetainsTheGlobalEightTitleBound() throws Exception {
        TitleTaskScheduler scheduler = new TitleTaskScheduler(8);
        CountDownLatch started = new CountDownLatch(8), release = new CountDownLatch(1), ninth = new CountDownLatch(1);
        try {
            scheduler.resizePerType(3); scheduler.admit("run", true, Set.of("a"));
            for (int index = 0; index < 8; index++) {
                String type = List.of("manga", "manhwa", "manhua").get(index / 3);
                scheduler.execute(new Work(index, "run", "a", type, () -> {started.countDown(); await(release);}));
            }
            assertTrue(started.await(3, TimeUnit.SECONDS));
            scheduler.execute(new Work(9, "run", "a", "manhua", ninth::countDown));
            assertFalse(ninth.await(100, TimeUnit.MILLISECONDS));
            scheduler.resizePerType(2); release.countDown(); assertTrue(ninth.await(3, TimeUnit.SECONDS));
        } finally {release.countDown(); scheduler.shutdownNow();}
    }

    /** Closing admission holds accepted work; a new window cannot start an unapproved letter.
     * @throws Exception on missed execution */
    @Test void pauseAndWindowBoundariesHoldQueuedWork() throws Exception {
        TitleTaskScheduler scheduler = new TitleTaskScheduler(1);
        CountDownLatch running = new CountDownLatch(1), release = new CountDownLatch(1), next = new CountDownLatch(1), later = new CountDownLatch(1);
        try {
            scheduler.admit("run", true, Set.of("a"));
            scheduler.execute(new Work(0, "run", "a", "manga", () -> { running.countDown(); await(release); }));
            assertTrue(running.await(3, TimeUnit.SECONDS));
            scheduler.execute(new Work(1, "run", "a", "manga", next::countDown));
            scheduler.execute(new Work(2, "run", "b", "manhwa", later::countDown));
            scheduler.close("run");
            release.countDown();
            assertFalse(next.await(100, TimeUnit.MILLISECONDS));
            scheduler.admit("run", true, Set.of("a"));
            assertTrue(next.await(3, TimeUnit.SECONDS));
            assertFalse(later.await(100, TimeUnit.MILLISECONDS));
            scheduler.admit("run", true, Set.of("b"));
            assertTrue(later.await(3, TimeUnit.SECONDS));
        } finally { release.countDown(); scheduler.shutdownNow(); }
    }

    /** Ordinary work retains its ordering and single-type policy can use multiple global slots.
     * @throws Exception on missed execution */
    @Test void singleTypeRunsAndOrdinaryDownloadsKeepTheirCapacity() throws Exception {
        TitleTaskScheduler scheduler = new TitleTaskScheduler(1);
        CountDownLatch first = new CountDownLatch(1), release = new CountDownLatch(1), both = new CountDownLatch(2);
        try {
            scheduler.execute(new Work(0, "", "", "oel", () -> { first.countDown(); await(release); }));
            assertTrue(first.await(3, TimeUnit.SECONDS));
            scheduler.admit("run", false, Set.of("a"));
            scheduler.execute(new Work(1, "run", "a", "manga", () -> { both.countDown(); await(release); }));
            scheduler.execute(new Work(2, "run", "a", "manga", () -> { both.countDown(); await(release); }));
            scheduler.resize(3);
            assertTrue(both.await(3, TimeUnit.SECONDS));
            scheduler.resize(1);
            CountDownLatch ordinary = new CountDownLatch(1);
            scheduler.execute(new Work(-1, "", "", "manga", ordinary::countDown));
            assertFalse(ordinary.await(100, TimeUnit.MILLISECONDS));
            release.countDown();
            assertTrue(ordinary.await(3, TimeUnit.SECONDS));
        } finally { release.countDown(); scheduler.shutdownNow(); }
    }

    /** @param latch controlled execution barrier */
    private static void await(CountDownLatch latch) {
        try { latch.await(); } catch (InterruptedException error) { Thread.currentThread().interrupt(); }
    }

    /** Small execution fixture ordered independently of its type. */
    private record Work(int order, String runId, String batchId, String type, Runnable action) implements TitleTaskScheduler.Task {
        @Override public void run() { action.run(); }
        @Override public int compareTo(TitleTaskScheduler.Task other) {
            Work work = (Work) other;
            int orderComparison = Integer.compare(order, work.order);
            return orderComparison != 0 ? orderComparison : type.compareTo(work.type);
        }
    }
}
