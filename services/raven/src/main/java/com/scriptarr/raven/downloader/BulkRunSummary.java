package com.scriptarr.raven.downloader;
import java.util.*;

/** Pure bulk progress projection shared by status and durable lifecycle checkpoints. */
final class BulkRunSummary {
    private BulkRunSummary() { }
    private static final String STATUS_COMPLETED = "completed";
    private static Map<String,Object> normalizeMap(Object value) {
        Map<String,Object> map = new LinkedHashMap<>();
        if(value instanceof Map<?,?> raw) raw.forEach((k,v)->map.put(String.valueOf(k),v));
        return map;
    }
    private static List<String> stringList(Object value) { return value instanceof List<?> list ? list.stream().map(String::valueOf).toList() : List.of(); }
    private static String stringValue(Object value) { return value == null ? "" : String.valueOf(value).trim(); }
    private static int toInt(Object value,int fallback) { try {return Integer.parseInt(String.valueOf(value));} catch(NumberFormatException e){return fallback;} }
    private static boolean isBatchTerminal(String status) { return Set.of("completed","cancelled","failed").contains(status); }
    /** @param totalBatches planned batches @return empty bounded summary */
    static Map<String, Object> emptyRunSummary(int totalBatches) {
        Map<String, Object> summary = new LinkedHashMap<>();
        summary.put("totalBatches", totalBatches);
        summary.put("completedBatches", 0);
        summary.put("remainingBatches", totalBatches);
        summary.put("runningBatches", 0);
        summary.put("pausedBatches", 0);
        summary.put("queuedBatches", 0);
        summary.put("failedBatches", 0);
        summary.put("cancelledBatches", 0);
        summary.put("pagesScanned", 0);
        summary.put("matchedCount", 0);
        summary.put("queuedCount", 0);
        summary.put("selectedCount", 0);
        summary.put("deferredByLimitCount", 0);
        summary.put("skippedActiveCount", 0);
        summary.put("skippedAdultContentCount", 0);
        summary.put("skippedNoMetadataCount", 0);
        summary.put("skippedAmbiguousMetadataCount", 0);
        summary.put("skippedCompletedCount", 0);
        summary.put("skippedCurrentCount", 0);
        summary.put("appendedCount", 0);
        summary.put("invalidSourceCount", 0);
        summary.put("failedCount", 0);
        summary.put("completedTitleTaskCount", 0);
        summary.put("failedTitleTaskCount", 0);
        summary.put("deferredTitleTaskCount", 0);
        summary.put("removedFailedTaskCount", 0);
        summary.put("staleTitleTaskCount", 0);
        summary.put("runningTitleTaskCount", 0);
        summary.put("pipelineCounts", new LinkedHashMap<String, Integer>());
        summary.put("queuedTitleTaskCount", 0);
        summary.put("missingTitleTaskCount", 0);
        summary.put("skippedUnavailableCount", 0);
        summary.put("recoveryActions", List.of());
        summary.put("completionProblems", List.of());
        summary.put("lastCompletedBatch", Map.of());
        summary.put("nextBatch", Map.of());
        summary.put("queuedTaskIds", List.of());
        return summary;
    }

    /** @param batches observed durable batches @return pure progress projection */
    static Map<String, Object> buildRunSummary(List<Map<String, Object>> batches) {
        Map<String, Object> summary = emptyRunSummary(batches.size());
        List<String> queuedTaskIds = new ArrayList<>();
        List<Map<String, Object>> recoveryActions = new ArrayList<>();
        List<Map<String, Object>> completionProblems = new ArrayList<>();
        Map<String, Object> lastCompletedBatch = Map.of();
        Map<String, Object> nextBatch = Map.of();
        for (Map<String, Object> batch : batches) {
            String status = stringValue(batch.get("status")).toLowerCase(Locale.ROOT);
            increment(summary, status + "Batches", 1);
            if (STATUS_COMPLETED.equals(status)) {
                lastCompletedBatch = compactBatchWindow(batch);
            } else if (nextBatch.isEmpty() && !isBatchTerminal(status)) {
                nextBatch = compactBatchWindow(batch);
            }
            Map<String, Object> result = normalizeMap(batch.get("result"));
            Object rawProblems = result.get("completionProblems");
            if (rawProblems instanceof List<?> problems) for (Object value : problems) {
                if (completionProblems.size() < 50) completionProblems.add(normalizeMap(value));
            }
            increment(summary, "pagesScanned", toInt(result.get("pagesScanned"), 0));
            increment(summary, "matchedCount", toInt(result.get("matchedCount"), 0));
            increment(summary, "queuedCount", toInt(result.get("queuedCount"), 0));
            increment(summary, "selectedCount", toInt(result.get("selectedCount"), 0));
            increment(summary, "deferredByLimitCount", toInt(result.get("deferredByLimitCount"), 0));
            increment(summary, "skippedActiveCount", toInt(result.get("skippedActiveCount"), 0));
            increment(summary, "skippedAdultContentCount", toInt(result.get("skippedAdultContentCount"), 0));
            increment(summary, "skippedNoMetadataCount", toInt(result.get("skippedNoMetadataCount"), 0));
            increment(summary, "skippedAmbiguousMetadataCount", toInt(result.get("skippedAmbiguousMetadataCount"), 0));
            increment(summary, "skippedCompletedCount", toInt(result.get("skippedCompletedCount"), 0));
            increment(summary, "skippedCurrentCount", toInt(result.get("skippedCurrentCount"), 0));
            increment(summary, "appendedCount", toInt(result.get("appendedCount"), 0));
            increment(summary, "invalidSourceCount", toInt(result.get("invalidSourceCount"), 0));
            increment(summary, "failedCount", toInt(result.get("failedCount"), 0));
            increment(summary, "completedTitleTaskCount", stringList(result.get("completedTaskIds")).size());
            increment(summary, "failedTitleTaskCount", stringList(result.get("failedTaskIds")).size());
            increment(summary, "deferredTitleTaskCount", toInt(result.get("deferredTitleTaskCount"), 0));
            increment(summary, "removedFailedTaskCount", stringList(result.get("removedTaskIds")).size());
            increment(summary, "staleTitleTaskCount", stringList(result.get("staleTaskIds")).size());
            increment(summary, "runningTitleTaskCount", toInt(result.get("runningTitleTaskCount"), 0));
            Map<String, Object> phases = (Map<String, Object>) summary.get("pipelineCounts");
            if (result.get("pipelineCounts") instanceof Map<?, ?> values) values.forEach((key, value) -> increment(phases, String.valueOf(key), toInt(value, 0)));
            increment(summary, "queuedTitleTaskCount", toInt(result.get("queuedTitleTaskCount"), 0));
            increment(summary, "missingTitleTaskCount", stringList(result.get("missingTaskIds")).size());
            increment(summary, "skippedUnavailableCount", toInt(result.get("skippedUnavailableCount"), 0));
            Map<String, Object> recoveryAction = normalizeMap(result.get("recoveryAction"));
            if (!recoveryAction.isEmpty()) {
                recoveryActions.add(recoveryAction);
            }
            queuedTaskIds.addAll(stringList(result.get("taskIds")));
        }
        int completedBatches = toInt(summary.get("completedBatches"), 0);
        summary.put("remainingBatches", Math.max(0, batches.size() - completedBatches));
        summary.put("lastCompletedBatch", lastCompletedBatch);
        summary.put("nextBatch", nextBatch);
        summary.put("queuedTaskIds", List.copyOf(queuedTaskIds));
        summary.put("recoveryActions", List.copyOf(recoveryActions));
        summary.put("completionProblems", List.copyOf(completionProblems));
        return summary;
    }

    private static Map<String, Object> compactBatchWindow(Map<String, Object> batch) {
        Map<String, Object> filters = normalizeMap(batch.get("payload"));
        return Map.of(
            "batchId", stringValue(batch.get("taskId")),
            "label", stringValue(batch.get("label")),
            "status", stringValue(batch.get("status")),
            "type", stringValue(filters.get("type")),
            "titlegroup", stringValue(filters.get("titleGroup")),
            "sortOrder", toInt(batch.get("sortOrder"), 0)
        );
    }

    private static void increment(Map<String, Object> values, String key, int amount) {
        values.put(key, toInt(values.get(key), 0) + amount);
    }

}
