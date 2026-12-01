package com.scriptarr.raven.downloader;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.function.Predicate;

/** Selects an approved, same-letter window without letting a later letter overtake unfinished work. */
final class BulkBatchWindow {
    private BulkBatchWindow() { }

    /** @param batches manifest order @param remaining approval capacity @param parallel all-type policy
     * @param unresolved unfinished predicate @return next window, at most one batch per type */
    static List<Map<String, Object>> select(List<Map<String, Object>> batches, int remaining, boolean parallel,
                                           Predicate<Map<String, Object>> unresolved) {
        List<Map<String, Object>> selected = new ArrayList<>();
        String letter = null;
        for (Map<String, Object> batch : batches) {
            if (!unresolved.test(batch)) continue;
            Map<?, ?> payload = (Map<?, ?>) batch.get("payload");
            String group = String.valueOf(payload.get("titleGroup"));
            if (selected.size() >= remaining || (!selected.isEmpty() && (!parallel || !group.equals(letter)))) break;
            letter = group;
            selected.add(batch);
        }
        return List.copyOf(selected);
    }
}
