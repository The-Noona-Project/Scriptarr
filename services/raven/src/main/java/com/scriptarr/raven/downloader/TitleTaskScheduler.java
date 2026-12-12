package com.scriptarr.raven.downloader;

import java.util.HashMap;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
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
    }

    /** Admission is ephemeral and rebuilt only after durable restoration and approval checks. */
    private record Admission(boolean onePerType, Set<String> batches) { }

    private final TreeSet<Task> pending = new TreeSet<>();
    private final Map<String, Admission> admissions = new HashMap<>();
    private final Map<String, Integer> activeTypes = new HashMap<>();
    private final ExecutorService workers = Executors.newCachedThreadPool();
    private int limit;
    private int active;
    private int perTypeLimit = 1;
    private boolean stopped;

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
    synchronized void close(String runId) { admissions.remove(runId); }

    /** @param limit new global bound; active work drains on reductions */
    synchronized void resize(int limit) { this.limit = limit; dispatch(); }

    /** Apply the bulk type cap live; reductions drain existing titles. @param value normalized type cap */
    synchronized void resizePerType(int value) { perTypeLimit = Math.max(1, Math.min(2, value)); dispatch(); }

    /** @param task queued execution @return whether it was removed before dispatch */
    synchronized boolean remove(Task task) { return pending.remove(task); }

    /** Interrupt active workers and discard only local dispatch entries. Durable tasks remain recoverable. */
    synchronized void shutdownNow() {
        stopped = true;
        pending.clear();
        admissions.clear();
        workers.shutdownNow();
    }

    /** Select by priority/order among eligible work; reserve capacity before handing it to any thread. */
    private void dispatch() {
        while (!stopped && active < limit) {
            Task next = null;
            for (Task task : pending) {
                Admission admission = admissions.get(task.runId());
                if (!task.runId().isBlank() && (admission == null || !admission.batches().contains(task.batchId()))) continue;
                if (admission != null && admission.onePerType() && activeTypes.getOrDefault(task.type(), 0) >= perTypeLimit) continue;
                next = task;
                break;
            }
            if (next == null) return;
            Task selected = next;
            pending.remove(selected);
            active++;
            activeTypes.merge(selected.type(), 1, Integer::sum);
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

    /** @param task execution whose full download/ingest/cleanup has returned */
    private synchronized void finished(Task task) { release(task); dispatch(); }

    /** @param task execution leaving the active set */
    private void release(Task task) {
        active--;
        activeTypes.compute(task.type(), (key, count) -> count == null || count <= 1 ? null : count - 1);
    }
}
