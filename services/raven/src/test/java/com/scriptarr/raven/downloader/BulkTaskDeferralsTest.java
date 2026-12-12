package com.scriptarr.raven.downloader;
import java.util.*;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

/** Deferrals preserve the exact failed source identity and reject infrastructure or stale decisions. */
class BulkTaskDeferralsTest {
    /** Canonical options and holds are fenced independently of mutable display labels. */
    @Test void canonicalOptionsAndExactExecutionFences() {
        Map<String,Object> options=BulkTaskDeferrals.options(List.of("task","task")," Missing chapter ");
        Map<String,Object> task=new LinkedHashMap<>(Map.of("taskId","task","status","failed","bulkRunId","run",
            "failureCode","source_lookup_failed","checkpointSequence",4,"bulkBatchId","batch","bulkPlanId","plan"));
        Map<String,Object> holds=BulkTaskDeferrals.capture("run",options,List.of(task),"owner","approval","now");
        assertTrue(BulkTaskDeferrals.held(holds,task));assertTrue(BulkTaskDeferrals.onlyHeldRemain(holds,List.of(task)));
        assertTrue(BulkTaskDeferrals.networkRecoverable(holds,task));
        assertFalse(BulkTaskDeferrals.networkRecoverable(Map.of(),task));
        task.put("checkpointSequence",5);assertThrows(BulkRunConflictException.class,()->BulkTaskDeferrals.held(holds,task));
        assertFalse(BulkTaskDeferrals.networkRecoverable(holds,task));
        task.put("failureCode","network_timeout");assertThrows(BulkRunConflictException.class,
            ()->BulkTaskDeferrals.capture("run",options,List.of(task),"owner","approval","now"));
        assertThrows(IllegalArgumentException.class,()->BulkTaskDeferrals.options(List.of("task"),""));
        assertThrows(BulkRunConflictException.class,()->BulkTaskDeferrals.capture("other",options,List.of(task),"owner","approval","now"));
    }
}
