package com.scriptarr.raven.downloader;

import java.util.*;

/** Coverage is advisory. Never synthesize chapter identities from gaps. */
final class SourceCoverage {
    private SourceCoverage() { }

    private static final java.util.concurrent.ThreadPoolExecutor SEARCH = new java.util.concurrent.ThreadPoolExecutor(
        6, 6, 30, java.util.concurrent.TimeUnit.SECONDS, new java.util.concurrent.ArrayBlockingQueue<>(24),
        Thread.ofPlatform().daemon().name("source-search-",0).factory());

    /** Run one bounded lookup per provider. A slow source cannot suppress successful matches elsewhere. */
    static List<Map<String,Object>> lookup(List<com.scriptarr.raven.downloader.providers.DownloadProvider> providers,
            java.util.function.BiFunction<com.scriptarr.raven.downloader.providers.DownloadProvider,Integer,List<Map<String,Object>>> action) {
        var pending = new ArrayList<java.util.concurrent.Future<List<Map<String,Object>>>>();
        long deadline = System.nanoTime() + java.util.concurrent.TimeUnit.SECONDS.toNanos(12);
        var results = new ArrayList<Map<String,Object>>();
        try {
            for (int i=0; i<providers.size(); i++) {
                final int rank = i;
                try { pending.add(SEARCH.submit(() -> action.apply(providers.get(rank),rank))); }
                catch (java.util.concurrent.RejectedExecutionException busy) { break; }
            }
            for (var job:pending) {
                try { results.addAll(job.get(Math.max(0,deadline-System.nanoTime()),java.util.concurrent.TimeUnit.NANOSECONDS)); }
                catch (java.util.concurrent.ExecutionException | java.util.concurrent.TimeoutException unavailable) { job.cancel(true); }
            }
            return results;
        } catch (InterruptedException stop) {
            Thread.currentThread().interrupt();
            throw new java.util.concurrent.CancellationException();
        } finally { for (var job:pending) if (!job.isDone()) job.cancel(true); }
    }

    /** Sample missing integer chapter numbers, including a pruned beginning. */
    static List<Integer> gaps(List<String> numbers) {
        List<Integer> gaps = new ArrayList<>();
        int previous = 0;
        for (String value : numbers) {
            if (!value.matches("[0-9]{1,7}")) continue;
            int n = Integer.parseInt(value);
            for (int i=previous+1; i<n && gaps.size()<10; i++) gaps.add(i);
            previous = n;
        }
        return List.copyOf(gaps);
    }

    /** Verified exact matches outrank unconfirmed sources. */
    static int compare(Map<String,Object> left, Map<String,Object> right) {
        boolean a = Boolean.TRUE.equals(left.get("verifiedCoverage")), b = Boolean.TRUE.equals(right.get("verifiedCoverage"));
        if (a != b) return a ? -1 : 1;
        if (!a) return 0;
        return Integer.compare((int)right.get("chapterCount"),(int)left.get("chapterCount"));
    }
}
