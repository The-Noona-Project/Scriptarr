package com.scriptarr.raven.downloader;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.scriptarr.raven.support.FakeRavenBrokerClient;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

/** Verify acknowledged stage boundaries and restart/cancellation fences. */
class DownloadPipelineTest {
    /** A failed handoff write cannot release its download reservation or enter conversion.
     * @throws Exception on a missed execution barrier */
    @Test void unacknowledgedHandoffDoesNotReleaseSource() throws Exception {
        TitleTaskScheduler scheduler = new TitleTaskScheduler(1);
        Map<String, Map<String, Object>> tasks = new ConcurrentHashMap<>(); tasks.put("task", new ConcurrentHashMap<>());
        CountDownLatch rejected = new CountDownLatch(1), release = new CountDownLatch(1);
        AtomicReference<Throwable> error = new AtomicReference<>();
        DownloadPipeline pipeline = new DownloadPipeline(new FakeRavenBrokerClient(), tasks, () -> scheduler, id -> {
            if ("awaiting-conversion".equals(DownloadPipeline.state(tasks.get(id)).get("phase"))) throw new IllegalStateException("lost acknowledgement");
        }, id -> false);
        try {
            scheduler.execute(new Work(() -> {
                try {pipeline.begin("task"); pipeline.handoff("task", "canonical");}
                catch (Exception failure) {error.set(failure); rejected.countDown(); await(release);}
            }));
            assertTrue(rejected.await(3, TimeUnit.SECONDS));
            assertEquals("lost acknowledgement", error.get().getMessage());
            assertEquals(1, scheduler.pipeline().get("downloading"));
            assertEquals(0, scheduler.pipeline().get("converting"));
        } finally {release.countDown(); scheduler.shutdownNow();}
    }

    /** An unavailable worker holds durable waiting work without source occupation and remains cancellable.
     * @throws Exception on a missed execution barrier */
    @Test void waitingAssignmentReleasesOnlyAcknowledgedSourceAndHonorsCancellation() throws Exception {
        TitleTaskScheduler scheduler = new TitleTaskScheduler(1);
        Map<String, Map<String, Object>> tasks = new ConcurrentHashMap<>(); tasks.put("task", new ConcurrentHashMap<>());
        AtomicBoolean cancelled = new AtomicBoolean(); CountDownLatch assigned = new CountDownLatch(1), exited = new CountDownLatch(1);
        AtomicReference<Throwable> error = new AtomicReference<>();
        FakeRavenBrokerClient broker = new FakeRavenBrokerClient() {
            @Override public JsonNode getConversionPool() {return new ObjectMapper().valueToTree(Map.of("capacity", 0, "workers", java.util.List.of()));}
            @Override public JsonNode reserveConversionTitle(String title, Map<String, Object> body) {assigned.countDown(); return null;}
        };
        DownloadPipeline pipeline = new DownloadPipeline(broker, tasks, () -> scheduler, id -> {}, id -> cancelled.get());
        try {
            scheduler.execute(new Work(() -> {
                try {pipeline.begin("task"); pipeline.handoff("task", "canonical");}
                catch (Exception failure) {error.set(failure);} finally {exited.countDown();}
            }));
            assertTrue(assigned.await(3, TimeUnit.SECONDS));
            assertEquals(0, scheduler.pipeline().get("downloading"));
            assertEquals("awaiting-conversion", DownloadPipeline.state(tasks.get("task")).get("phase"));
            cancelled.set(true); assertTrue(exited.await(4, TimeUnit.SECONDS));
            assertInstanceOf(java.util.concurrent.CancellationException.class, error.get());
        } finally {scheduler.shutdownNow();}
    }

    /** A restored same-attempt handoff can bypass source slots; a new approved attempt cannot. */
    @Test void restoreEligibilityRequiresTheSameAttempt() {
        Map<String, Object> task = new ConcurrentHashMap<>();
        task.put("pipeline", Map.of("phase", "awaiting-conversion", "attemptId", "one"));
        task.put("bulkRetryAttempt", Map.of("attemptId", "one")); assertTrue(DownloadPipeline.conversionReady(task));
        task.put("bulkRetryAttempt", Map.of("attemptId", "two")); assertFalse(DownloadPipeline.conversionReady(task));
    }

    /** Legacy local processing stays behind its existing encoder limits and never waits for a remote worker.
     * @throws Exception if the local mode attempts a remote pool read */
    @Test void legacyLocalModeDoesNotRequireARemotePool() throws Exception {
        TitleTaskScheduler scheduler = new TitleTaskScheduler(1);
        FakeRavenBrokerClient broker = new FakeRavenBrokerClient() {
            @Override public JsonNode getConversionPool() {throw new AssertionError("Local mode must not query remote admission");}
        };
        try {
            DownloadPipeline pipeline = new DownloadPipeline(broker, new ConcurrentHashMap<>(), () -> scheduler, id -> {}, id -> false, () -> false);
            assertNull(pipeline.refresh());
        } finally {scheduler.shutdownNow();}
    }

    /** A staff-approved handoff during a worker outage updates the waiting execution's durable target.
     * @throws Exception on a missed handoff barrier */
    @Test void waitingTitleNoticesAnExplicitWorkerHandoff() throws Exception {
        TitleTaskScheduler scheduler = new TitleTaskScheduler(1);
        Map<String, Map<String, Object>> tasks = new ConcurrentHashMap<>(); tasks.put("task", new ConcurrentHashMap<>());
        tasks.get("task").put("actualProgressAt", "2020-01-01T00:00:00Z");
        AtomicBoolean moved = new AtomicBoolean(); CountDownLatch oldAssigned = new CountDownLatch(1), done = new CountDownLatch(1);
        AtomicReference<Throwable> error = new AtomicReference<>();
        FakeRavenBrokerClient broker = new FakeRavenBrokerClient() {
            @Override public JsonNode getConversionPool() {return new ObjectMapper().valueToTree(Map.of("capacity", 1, "workers", java.util.List.of(
                Map.of("workerId", "old", "capacity", 1, "ready", false), Map.of("workerId", "new", "capacity", 1, "ready", true))));}
            @Override public JsonNode reserveConversionTitle(String title, Map<String, Object> body) {
                oldAssigned.countDown(); return new ObjectMapper().valueToTree(Map.of("workerId", moved.get() ? "new" : "old"));
            }
        };
        DownloadPipeline pipeline = new DownloadPipeline(broker, tasks, () -> scheduler, id -> {}, id -> false);
        try {
            scheduler.execute(new Work(() -> {try {pipeline.begin("task"); pipeline.handoff("task", "canonical");} catch (Exception e) {error.set(e);} finally {done.countDown();}}));
            assertTrue(oldAssigned.await(3, TimeUnit.SECONDS));
            assertEquals("2020-01-01T00:00:00Z", tasks.get("task").get("actualProgressAt"), "Waiting is not fabricated progress");
            moved.set(true);
            assertTrue(done.await(5, TimeUnit.SECONDS)); assertNull(error.get());
            assertEquals("new", DownloadPipeline.state(tasks.get("task")).get("workerId"));
            assertEquals("converting", DownloadPipeline.state(tasks.get("task")).get("phase"));
            assertEquals(tasks.get("task").get("actualProgressAt"), DownloadPipeline.state(tasks.get("task")).get("conversionAdmittedAt"));
            assertTrue(java.time.Instant.parse(String.valueOf(tasks.get("task").get("actualProgressAt"))).isAfter(java.time.Instant.parse("2020-01-01T00:00:00Z")));
        } finally {scheduler.shutdownNow();}
    }

    /** @param latch lifetime controlled by the test */
    private static void await(CountDownLatch latch) {try {latch.await();} catch (InterruptedException e) {Thread.currentThread().interrupt();}}
    /** Ordinary execution fixture with a stable durable identity. */
    private record Work(Runnable action) implements TitleTaskScheduler.Task {
        @Override public String taskId() {return "task";}
        @Override public String runId() {return "";}
        @Override public String batchId() {return "";}
        @Override public String type() {return "manga";}
        @Override public void run() {action.run();}
        @Override public int compareTo(TitleTaskScheduler.Task other) {return taskId().compareTo(other.taskId());}
    }
}
