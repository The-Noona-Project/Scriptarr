package com.scriptarr.raven.downloader;

import com.fasterxml.jackson.databind.JsonNode;
import com.scriptarr.raven.settings.RavenBrokerClient;
import java.util.LinkedHashMap;
import java.util.Map;
import java.time.Instant;
import java.util.function.Consumer;
import java.util.function.Predicate;
import java.util.function.Supplier;
import java.util.function.BooleanSupplier;
import java.util.concurrent.CancellationException;

/** Durable whole-title archive handoff with independently bounded conversion admission. */
final class DownloadPipeline {
    private final RavenBrokerClient broker;
    private final Map<String, Map<String, Object>> tasks;
    private final Supplier<TitleTaskScheduler> scheduler;
    private final Consumer<String> checkpoint;
    private final Predicate<String> cancelled;
    private final BooleanSupplier remoteRequired;
    private JsonNode lastPool;
    private long poolReadAt;

    /** @param broker Sage transport @param tasks current executions @param scheduler current resource scheduler
     * @param checkpoint acknowledged task checkpoint @param cancelled cancellation fence */
    DownloadPipeline(RavenBrokerClient broker, Map<String, Map<String, Object>> tasks, Supplier<TitleTaskScheduler> scheduler,
                     Consumer<String> checkpoint, Predicate<String> cancelled) {
        this(broker, tasks, scheduler, checkpoint, cancelled, () -> true);
    }

    /** @param broker Sage transport @param tasks executions @param scheduler resource admissions
     * @param checkpoint acknowledged boundary @param cancelled cancellation fence @param remoteRequired configured processing mode */
    DownloadPipeline(RavenBrokerClient broker, Map<String, Map<String, Object>> tasks, Supplier<TitleTaskScheduler> scheduler,
                     Consumer<String> checkpoint, Predicate<String> cancelled, BooleanSupplier remoteRequired) {
        this.broker = broker; this.tasks = tasks; this.scheduler = scheduler; this.checkpoint = checkpoint; this.cancelled = cancelled;
        this.remoteRequired = remoteRequired;
    }

    /** @param task execution @return detached phase record */
    static Map<String, Object> state(Map<String, Object> task) {
        Object raw = task.get("pipeline");
        if (raw == null && task.get("details") instanceof Map<?, ?> details) raw = details.get("pipeline");
        Map<String, Object> result = new LinkedHashMap<>();
        if (raw instanceof Map<?, ?> values) values.forEach((key, value) -> result.put(String.valueOf(key), value));
        return result;
    }

    /** @param task execution @return whether its durable handoff can restore without a source permit */
    static boolean conversionReady(Map<String, Object> task) {
        Map<String, Object> value = state(task);
        return attempt(task).equals(value.get("attemptId"))
            && java.util.Set.of("awaiting-conversion", "converting", "verifying").contains(String.valueOf(value.get("phase")));
    }

    /** @param taskId execution whose source stage is beginning */
    void begin(String taskId) {
        Map<String, Object> task = tasks.get(taskId), value = state(task);
        if (value.isEmpty() || !attempt(task).equals(value.get("attemptId"))) {
            task.put("pipeline", Map.of());
            phase(taskId, "downloading", "");
        }
    }

    /** @return current effective pool, null only for embedded/local broker implementations
     * @throws Exception on unavailable authoritative admissions */
    synchronized JsonNode refresh() throws Exception {
        if (!remoteRequired.getAsBoolean()) return null;
        if (lastPool != null && System.currentTimeMillis() - poolReadAt < 2000) return lastPool;
        JsonNode pool = broker.getConversionPool();
        if (pool != null) {
            Map<String, Integer> limits = new LinkedHashMap<>();
            for (JsonNode worker : pool.path("workers")) {
                int capacity = worker.path("capacity").asInt();
                if (worker.path("processCapacity").isIntegralNumber()) capacity = Math.min(capacity, worker.path("processCapacity").asInt());
                limits.put(worker.path("workerId").asText(), worker.path("ready").asBoolean() ? capacity : 0);
            }
            scheduler.get().resizeConversions(pool.path("capacity").asInt(), limits, 12);
            lastPool = pool; poolReadAt = System.currentTimeMillis();
        }
        return pool;
    }

    /** Persist the verified archive/catalogue handoff before releasing its source reservation.
     * @param taskId stable task @param titleId verified canonical catalogue identity
     * @throws Exception on cancellation or unacknowledged broker state */
    void handoff(String taskId, String titleId) throws Exception {
        handoff(taskId, titleId, "");
    }

    /** Persist the canonical root only after archive promotion and catalogue acknowledgement.
     * @param taskId stable execution @param titleId canonical identity @param archiveRoot acknowledged canonical root
     * @throws Exception on cancellation or unacknowledged handoff */
    void handoff(String taskId, String titleId, String archiveRoot) throws Exception {
        check(taskId);
        Map<String, Object> task = tasks.get(taskId);
        task.put("titleId", titleId);
        Map<String, Object> previous = state(task);
        previous.putIfAbsent("downloadCompletedAt", Instant.now().toString());
        if (archiveRoot != null && !archiveRoot.isBlank()) {
            previous.put("archiveRoot", archiveRoot);
            task.put("downloadRoot", archiveRoot);
        }
        task.put("pipeline", previous);
        phase(taskId, "awaiting-conversion", String.valueOf(previous.getOrDefault("workerId", "")));
        scheduler.get().releaseSource(taskId);
        String worker = "";
        long assignmentReadAt = 0;
        while (true) {
            check(taskId);
            JsonNode pool = refresh();
            if (pool == null) worker = "local";
            else if (System.currentTimeMillis() - assignmentReadAt >= 2000) {
                JsonNode assignment = broker.reserveConversionTitle(titleId, Map.of("owner", owner(taskId), "active", true));
                worker = assignment == null ? "" : assignment.path("workerId").asText();
                assignmentReadAt = System.currentTimeMillis();
            }
            if (!worker.isBlank()) {
                if (!worker.equals(state(task).get("workerId"))) phase(taskId, "awaiting-conversion", worker);
                if (scheduler.get().tryConversion(taskId, titleId, worker, () -> cancelled.test(taskId))) break;
            }
            Thread.sleep(500);
        }
        check(taskId);
        String admittedAt = Instant.now().toString();
        task.put("actualProgressAt", admittedAt);
        Map<String, Object> admitted = state(task); admitted.put("conversionAdmittedAt", admittedAt); task.put("pipeline", admitted);
        phase(taskId, "converting", worker);
    }

    /** @param taskId execution reaching final verification */
    void verifying(String taskId) { phase(taskId, "verifying", String.valueOf(state(tasks.get(taskId)).getOrDefault("workerId", ""))); }

    /** Release scheduling load only; sticky worker history and all media remain intact.
     * @param taskId execution that has actually stopped */
    void finished(String taskId) {
        Map<String, Object> task = tasks.get(taskId);
        if (task == null || String.valueOf(task.getOrDefault("titleId", "")).isBlank() || state(task).getOrDefault("workerId", "").equals("local")) return;
        try { broker.reserveConversionTitle(String.valueOf(task.get("titleId")), Map.of("owner", owner(taskId), "active", false)); }
        catch (Exception unavailable) { /* Terminal durable task state reconciles stale load reservations on the next assignment. */ }
    }

    /** @param taskId execution @param phase explicit stage @param worker frozen worker, or blank before assignment */
    private void phase(String taskId, String phase, String worker) {
        Map<String, Object> task = tasks.get(taskId), value = state(task);
        value.put("version", 1); value.put("taskId", taskId); value.put("phase", phase);
        value.put("attemptId", attempt(task));
        if (!worker.isBlank()) value.put("workerId", worker);
        task.put("pipeline", Map.copyOf(value));
        checkpoint.accept(taskId);
    }

    /** @param taskId execution @return stable owner identity, unchanged during retries of a stage */
    private Map<String, Object> owner(String taskId) {
        Map<String, Object> task = tasks.get(taskId);
        return Map.of("downloadTaskId", taskId, "runId", String.valueOf(task.getOrDefault("bulkRunId", "")), "attemptId", attempt(task));
    }

    /** @param task execution @return stable attempt identity */
    private static String attempt(Map<String, Object> task) {
        if (task.get("bulkRetryAttempt") instanceof Map<?, ?> receipt && receipt.get("attemptId") != null) return String.valueOf(receipt.get("attemptId"));
        return "initial";
    }

    /** @param taskId execution whose cancellation is checked before admission */
    private void check(String taskId) { if (cancelled.test(taskId)) throw new CancellationException("Pipeline task cancelled."); }
}
