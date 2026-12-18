package com.scriptarr.raven.downloader;

import java.util.HashMap;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.LinkedHashMap;
import java.util.concurrent.CancellationException;
import java.util.function.BooleanSupplier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

/** Dispatches eligible titles without occupying workers with work waiting for a type or approval. */
final class TitleTaskScheduler {
    /** Ordered execution with durable bulk ownership. */
    interface Task extends Runnable, Comparable<Task> {
        /** @return parent run, or empty for ordinary downloads */
        String runId();
        /** @return durable batch identity */
        String batchId();
        /** @return normalized library type */
        String type();
        /** @return stable execution identity, overridden by durable production tasks */
        default String taskId() { return Integer.toHexString(System.identityHashCode(this)); }
        /** @return priority before library-type fairness */
        default int priority() { return 0; }
        /** @return whether durable archive handoff already completed before restoration */
        default boolean conversionReady() { return false; }
        /** @return whether this source slot publishes directly without joining the title buffer */
        default boolean chapterRepair() { return false; }
    }

    /** Admission is ephemeral and rebuilt only after durable restoration and approval checks. */
    private record Admission(boolean onePerType, Set<String> batches) { }

    private final TreeSet<Task> pending = new TreeSet<>();
    private final Map<String, Admission> admissions = new HashMap<>();
    private final Map<String, Integer> activeTypes = new HashMap<>();
    private final Map<String, Execution> executions = new LinkedHashMap<>();
    private final Map<String, Long> servedTypes = new HashMap<>();
    private final Map<String, Integer> convertingWorkers = new HashMap<>();
    private Map<String, Integer> conversionLimits = Map.of("local", 8);
    private int conversionCapacity = 8;
    private int bufferLimit = 12;
    private long dispatchSequence;
    private final ExecutorService workers = Executors.newCachedThreadPool();
    private int limit;
    private int active;
    private int perTypeLimit = 1;
    private boolean stopped;

    /** Resource ownership survives source-slot release until the execution actually exits. */
    private static final class Execution {
        private final Task task;
        private boolean downloading;
        private String worker = "";
        private String title = "";
        private boolean converting;
        private Execution(Task task) { this.task = task; downloading = !task.conversionReady(); }
    }

    /** @param limit global active-title bound */
    TitleTaskScheduler(int limit) { this.limit = limit; }

    /** @param task accepted execution, retained outside the worker pool until eligible */
    synchronized void execute(Task task) {
        if (stopped) throw new RejectedExecutionException("Title scheduler is stopped.");
        pending.add(task);
        dispatch();
    }

    /** @param runId durable parent @param onePerType cap each type @param batches approved batch identities */
    synchronized void admit(String runId, boolean onePerType, Set<String> batches) {
        admissions.put(runId, new Admission(onePerType, Set.copyOf(batches)));
        dispatch();
    }

    /** Stop new work without interrupting active titles. @param runId parent */
    synchronized void close(String runId) { admissions.remove(runId); notifyAll(); }

    /** @param limit new global bound; active work drains on reductions */
    synchronized void resize(int limit) { this.limit = limit; dispatch(); }

    /** Apply the bulk type cap live; reductions drain existing titles. @param value normalized type cap */
    synchronized void resizePerType(int value) { perTypeLimit = Math.max(1, Math.min(4, value)); dispatch(); }

    /** Update effective conversion admissions without cancelling accepted work.
     * @param capacity global chapter/title lanes @param limits effective worker lanes @param waiting maximum reserved waiting titles */
    synchronized void resizeConversions(int capacity, Map<String, Integer> limits, int waiting) {
        conversionCapacity = Math.max(0, Math.min(8, capacity));
        conversionLimits = Map.copyOf(limits);
        bufferLimit = Math.max(1, Math.min(100, waiting));
        dispatch(); notifyAll();
    }

    /** Release a source permit only after its caller has acknowledged the durable handoff.
     * @param taskId execution @param titleId canonical title @param worker durable worker binding @param cancelled cancellation fence
     * @throws InterruptedException on shutdown */
    synchronized void awaitConversion(String taskId, String titleId, String worker, BooleanSupplier cancelled) throws InterruptedException {
        while (!tryConversion(taskId, titleId, worker, cancelled)) wait(500);
    }

    /** Nonblocking admission allows broker refresh outside the scheduler lock.
     * @param taskId execution @param titleId canonical title @param worker pinned worker @param cancelled cancellation fence
     * @return whether the title owns a conversion lane */
    synchronized boolean tryConversion(String taskId, String titleId, String worker, BooleanSupplier cancelled) {
        Execution execution = executions.get(taskId);
        if (execution == null) throw new IllegalStateException("Pipeline execution is unavailable.");
        if (stopped || cancelled.getAsBoolean()) throw new CancellationException("Pipeline execution cancelled.");
        if (execution.converting) return true;
        if (execution.downloading) { releaseDownload(execution); dispatch(); }
        execution.worker = worker;
        execution.title = titleId;
        int running = convertingWorkers.values().stream().mapToInt(Integer::intValue).sum();
        if (eligible(execution.task) && running < conversionCapacity
            && executions.values().stream().noneMatch(e -> e.converting && e.title.equals(titleId))
            && convertingWorkers.getOrDefault(worker, 0) < conversionLimits.getOrDefault(worker, 0)) {
            execution.converting = true;
            convertingWorkers.merge(worker, 1, Integer::sum);
            dispatch(); notifyAll();
            return true;
        }
        return false;
    }

    /** Release the source lane while assignment/worker recovery waits durably.
     * @param taskId acknowledged handoff */
    synchronized void releaseSource(String taskId) {
        Execution execution = executions.get(taskId);
        if (execution != null && execution.downloading) { releaseDownload(execution); dispatch(); notifyAll(); }
    }

    /** @return observational stage counters; this method never dispatches work */
    synchronized Map<String, Object> pipeline() {
        long waiting = executions.values().stream().filter(e -> !e.downloading && !e.converting).count();
        return Map.of("downloading", active, "downloadCapacity", limit, "waiting", waiting,
            "reserved", active + waiting, "waitingLimit", bufferLimit, "conversionCapacity", conversionCapacity,
            "converting", convertingWorkers.values().stream().mapToInt(Integer::intValue).sum(),
            "workers", Map.copyOf(convertingWorkers));
    }

    /** @param task queued execution @return whether it was removed before dispatch */
    synchronized boolean remove(Task task) { return pending.remove(task); }

    /** Interrupt active workers and discard only local dispatch entries. Durable tasks remain recoverable. */
    synchronized void shutdownNow() {
        stopped = true;
        pending.clear();
        admissions.clear();
        workers.shutdownNow();
        notifyAll();
    }

    /** Select by priority/order among eligible work; reserve capacity before handing it to any thread. */
    private void dispatch() {
        while (!stopped) {
            Task next = null;
            long reserved = active + executions.values().stream().filter(e -> !e.downloading && !e.converting).count()
                + pending.stream().filter(Task::conversionReady).count();
            for (Task task : pending) {
                if (!eligible(task)) continue;
                if (task.conversionReady()) {
                    if (executions.size() >= bufferLimit + conversionCapacity) continue;
                } else if (active >= limit || (reserved >= bufferLimit && !task.chapterRepair()) || !typeAvailable(task)) continue;
                if (next == null || fairer(task, next)) next = task;
            }
            if (next == null) return;
            Task selected = next;
            pending.remove(selected);
            Execution execution = new Execution(selected);
            executions.put(selected.taskId(), execution);
            if (execution.downloading) {
                active++;
                activeTypes.merge(selected.type(), 1, Integer::sum);
                servedTypes.put(selected.type(), ++dispatchSequence);
            }
            try {
                workers.execute(() -> {
                    try { selected.run(); }
                    finally { finished(selected); }
                });
            } catch (RuntimeException error) {
                release(selected);
                pending.add(selected);
                throw error;
            }
        }
    }

    /** @param task candidate @return whether its owner window remains admitted */
    private boolean eligible(Task task) {
        Admission admission = admissions.get(task.runId());
        return task.runId().isBlank() || admission != null && admission.batches().contains(task.batchId());
    }

    /** @param task candidate @return whether its source type has room */
    private boolean typeAvailable(Task task) {
        Admission admission = admissions.get(task.runId());
        return admission == null || !admission.onePerType() || activeTypes.getOrDefault(task.type(), 0) < perTypeLimit;
    }

    /** Preserve priority, then give eligible types a fair share before borrowing spare source lanes.
     * @param task candidate @param chosen current choice @return whether candidate precedes choice */
    private boolean fairer(Task task, Task chosen) {
        if (task.conversionReady() != chosen.conversionReady()) return task.conversionReady();
        if (task.priority() != chosen.priority()) return task.priority() < chosen.priority();
        int compare = Integer.compare(activeTypes.getOrDefault(task.type(), 0), activeTypes.getOrDefault(chosen.type(), 0));
        if (compare != 0) return compare < 0;
        return servedTypes.getOrDefault(task.type(), 0L) < servedTypes.getOrDefault(chosen.type(), 0L);
    }

    /** @param task execution whose full download/ingest/cleanup has returned */
    private synchronized void finished(Task task) { release(task); dispatch(); notifyAll(); }

    /** @param task execution leaving the active set */
    private void release(Task task) {
        Execution execution = executions.remove(task.taskId());
        if (execution == null) return;
        if (execution.downloading) releaseDownload(execution);
        if (execution.converting) convertingWorkers.compute(execution.worker, (key, count) -> count == null || count <= 1 ? null : count - 1);
    }

    /** @param execution source work whose durable handoff or cleanup has completed */
    private void releaseDownload(Execution execution) {
        execution.downloading = false;
        active--;
        activeTypes.compute(execution.task.type(), (key, count) -> count == null || count <= 1 ? null : count - 1);
    }
}
