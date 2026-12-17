package com.scriptarr.raven.downloader;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

/** Owner-approved source-failure holds, fenced to the exact failed execution. Never completion evidence. */
final class BulkTaskDeferrals {
    private BulkTaskDeferrals() { }

    /** Normalize the continuation identity before claiming an approval token.
     * @param raw requested task IDs @param reason owner explanation @return canonical decision options */
    static Map<String, Object> options(Object raw, String reason) {
        if (raw != null && !(raw instanceof List<?>)) throw new IllegalArgumentException("deferTaskIds must be an array.");
        TreeSet<String> ids = new TreeSet<>();
        if (raw instanceof List<?> list) for (Object value : list) {
            if (!(value instanceof String id) || !id.matches("[A-Za-z0-9_-]{1,200}")) throw new IllegalArgumentException("Invalid deferred task identity.");
            ids.add(id);
        }
        if (ids.size() > 100) throw new IllegalArgumentException("At most 100 failed titles can be held per decision.");
        String text = reason == null ? "" : reason.trim();
        if (ids.isEmpty()) {
            if (!text.isEmpty()) throw new IllegalArgumentException("A deferral reason requires task IDs.");
            return Map.of();
        }
        if (text.isEmpty() || text.length() > 500 || text.chars().anyMatch(Character::isISOControl)) throw new IllegalArgumentException("A deferral reason of 1-500 characters is required.");
        return Map.of("deferTaskIds", List.copyOf(ids), "deferReason", text);
    }

    /** Retain audit and a failed execution signature before dispatch can open.
     * @param runId parent @param options canonical decision @param tasks complete owned snapshots
     * @param actor authenticated owner @param approval consumed token @param now timestamp @return holds by task ID */
    static Map<String, Object> capture(String runId, Map<String, Object> options, List<Map<String, Object>> tasks,
                                     String actor, String approval, String now) {
        Map<String, Object> holds = new LinkedHashMap<>();
        for (String id : ids(options.get("deferTaskIds"))) {
            Map<String, Object> task = tasks.stream().filter(row -> id.equals(row.get("taskId"))).findFirst()
                .orElseThrow(() -> new BulkRunConflictException("The deferred title is not owned by this run."));
            if (!runId.equals(text(value(task, "bulkRunId"))) || !"failed".equals(task.get("status"))
                || text(value(task, "bulkBatchId")).isBlank() || text(value(task, "bulkPlanId")).isBlank()
                || text(value(task, "checkpointSequence")).isBlank()
                || !text(value(task, "persistenceError")).isBlank()
                || !Set.of("source_lookup_failed", "source_unavailable", "source_http_404", "source_http_410").contains(text(value(task, "failureCode")))) {
                throw new BulkRunConflictException("Only an owned failed source title can be held; infrastructure failures require recovery.");
            }
            holds.put(id, Map.of("identity", identity(task), "reason", options.get("deferReason"),
                "actorId", actor, "approvalId", approval, "approvedAt", now));
        }
        return holds;
    }

    /** Fail closed if a held task has changed execution or lost its durable identity.
     * @param holds persisted holds @param task current owned snapshot @return whether this failure is explicitly held */
    static boolean held(Map<String, Object> holds, Map<String, Object> task) {
        Object hold = holds.get(text(task.get("taskId")));
        if (!(hold instanceof Map<?, ?> record)) return false;
        if (!identity(task).equals(record.get("identity"))) throw new BulkRunConflictException("A deferred execution changed; reconcile the title before continuing.");
        return true;
    }

    /** @param task owned terminal snapshot @return whether isolated image damage may wait for repair */
    static boolean invalidPage(Map<String, Object> task) {
        return "failed".equals(task.get("status")) && "source_invalid_image".equals(value(task, "failureCode"))
            && value(task, "imageRepair") instanceof Map<?, ?> repair && "source_invalid_image".equals(repair.get("code"))
            && repair.get("pageNumber") instanceof Number page && page.intValue() > 0
            && !text(value(task, "checkpointSequence")).isBlank() && !text(value(task, "bulkPlanId")).isBlank()
            && !text(value(task, "bulkBatchId")).isBlank() && !text(value(task, "bulkRunId")).isBlank()
            && text(value(task, "persistenceError")).isBlank();
    }

    /** Preserve exact source holds during transport recovery without allowing changed failures.
     * @param holds durable owner decisions @param task current snapshot @return safe nonterminal or exact held state */
    static boolean networkRecoverable(Map<String, Object> holds, Map<String, Object> task) {
        if (Set.of("queued", "running", "completed").contains(text(task.get("status")))) return true;
        if (!"failed".equals(task.get("status"))) return false;
        try { return held(holds, task) || invalidPage(task); }
        catch (BulkRunConflictException changed) { return false; }
    }

    /** An explicit continue releases holds only when they are the only remaining known work.
     * @param holds saved holds @param tasks complete current snapshots @return whether held failures alone remain */
    static boolean onlyHeldRemain(Map<String, Object> holds, List<Map<String, Object>> tasks) {
        boolean found = false;
        for (Map<String, Object> task : tasks) {
            if ("completed".equals(task.get("status"))) continue;
            if (!held(holds, task)) return false;
            found = true;
        }
        return found;
    }

    private static Map<String, Object> identity(Map<String, Object> task) {
        Map<String, Object> id = new LinkedHashMap<>();
        for (String key : List.of("taskId", "bulkRunId", "bulkBatchId", "bulkPlanId", "checkpointSequence", "status", "failureCode")) id.put(key, text(value(task, key)));
        Object receipt = value(task, "bulkRetryAttempt");
        id.put("attemptId", receipt instanceof Map<?, ?> map ? text(map.get("attemptId")) : "");
        return id;
    }

    private static Object value(Map<String, Object> task, String key) {
        if (task.containsKey(key)) return task.get(key);
        return task.get("details") instanceof Map<?, ?> details ? details.get(key) : null;
    }

    private static List<String> ids(Object raw) {
        List<String> values = new ArrayList<>();
        if (raw instanceof List<?> list) for (Object value : list) values.add(text(value));
        return values;
    }

    private static String text(Object value) { return value == null ? "" : String.valueOf(value); }
}
