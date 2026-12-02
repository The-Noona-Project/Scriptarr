package com.scriptarr.raven.downloader;

import java.util.List;
import java.util.Map;

/** Explicit separation of available chapters, verified unavailable source rows, and retrieval failures. */
public record ChapterDiscoveryResult(List<Map<String, String>> chapters, boolean unavailable, String error, String failureCode) {
    /** Preserve legacy provider and fixture construction. @param chapters rows @param unavailable confirmed absence @param error retrieval failure */
    public ChapterDiscoveryResult(List<Map<String, String>> chapters, boolean unavailable, String error) {
        this(chapters, unavailable, error, error == null || error.isBlank() ? "" : "source_lookup_failed");
    }
    /** @param chapters source rows @param unavailable explicit source unavailability @param error bounded retrieval failure @param failureCode stable transport or source classification */
    public ChapterDiscoveryResult {
        chapters = chapters == null ? List.of() : List.copyOf(chapters);
        error = error == null ? "" : error;
        failureCode = failureCode == null ? "" : failureCode;
        if (unavailable && (!chapters.isEmpty() || !error.isBlank())) throw new IllegalArgumentException("Conflicting chapter discovery evidence.");
    }

    /** @param chapters legacy provider rows @return complete nonempty result or an unresolved discovery failure */
    public static ChapterDiscoveryResult fromChapters(List<Map<String, String>> chapters) {
        return new ChapterDiscoveryResult(chapters, false, chapters == null || chapters.isEmpty() ? "The provider did not return a verifiable chapter list." : "");
    }
}
