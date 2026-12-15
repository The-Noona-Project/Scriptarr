package com.scriptarr.raven.support;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.scriptarr.raven.library.LibraryTitle;
import com.scriptarr.raven.settings.RavenBrokerClient;

import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * In-memory Raven broker test double used by Raven unit tests.
 */
public class FakeRavenBrokerClient implements RavenBrokerClient {
    /** Atomically acknowledge the task and job projections in this isolated fake.
     * @param taskId owned task identity @param payload checkpoint envelope @return durable acknowledgement
     */
    @Override
    @SuppressWarnings("unchecked")
    public synchronized JsonNode checkpointOwnedDownload(String taskId, Map<String,Object> payload) {
        Map<String,JsonNode> oldJobs = new LinkedHashMap<>(jobs), oldDownloads = new LinkedHashMap<>(downloadTasks);
        Map<String,Map<String,JsonNode>> oldTasks = new LinkedHashMap<>();
        jobTasks.forEach((key,value) -> oldTasks.put(key,new LinkedHashMap<>(value)));
        try {
            Map<String,Object> job = (Map<String,Object>)payload.get("job"), task = (Map<String,Object>)payload.get("jobTask");
            putJob(String.valueOf(job.get("jobId")),job);
            putJobTask(String.valueOf(job.get("jobId")),String.valueOf(task.get("taskId")),task);
            putDownloadTask(taskId,(Map<String,Object>)payload.get("task"));
            return objectMapper.valueToTree(Map.of("committed",true,"sequence",payload.get("sequence"),"taskId",taskId));
        } catch(RuntimeException error) {
            jobs.clear(); jobs.putAll(oldJobs); downloadTasks.clear(); downloadTasks.putAll(oldDownloads);
            jobTasks.clear(); jobTasks.putAll(oldTasks); throw error;
        }
    }
    private final ObjectMapper objectMapper = new ObjectMapper();
    private final Map<String, JsonNode> settings = new LinkedHashMap<>();
    private final Map<String, JsonNode> secrets = new LinkedHashMap<>();
    private final Map<String, JsonNode> titles = new LinkedHashMap<>();
    private final Map<String, JsonNode> titleChapters = new LinkedHashMap<>();
    private final Map<String, JsonNode> downloadTasks = new LinkedHashMap<>();
    private final Map<String, JsonNode> metadataMatches = new LinkedHashMap<>();
    private final Map<String, JsonNode> jobs = new LinkedHashMap<>();
    private final Map<String, Map<String, JsonNode>> jobTasks = new LinkedHashMap<>();
    private int listLibraryTitlesCalls;
    private int listLibraryTitleCardsCalls;
    private int replaceChapterListWrites;
    private int singleChapterWrites;
    private int remainingLibraryChapterWriteFailures;
    private boolean failNextJobTaskWrite;
    private boolean failNextJobTaskListAfterWriteFailure;
    private int remainingJobListFailures;
    private int remainingJobTaskListFailures;

    /**
     * Seed a setting value in the fake broker.
     *
     * @param key setting key
     * @param value setting value
     */
    public void setSetting(String key, Object value) {
        settings.put(key, objectMapper.valueToTree(Map.of("key", key, "value", value)));
    }

    /**
     * Seed a secret value in the fake broker.
     *
     * @param key secret key
     * @param value secret value
     */
    public void setSecret(String key, Object value) {
        secrets.put(key, objectMapper.valueToTree(Map.of("key", key, "value", value)));
    }

    /**
     * Seed a Raven title directly in the fake broker.
     *
     * @param title title payload to store
     */
    public void setLibraryTitle(LibraryTitle title) {
        titles.put(title.id(), objectMapper.valueToTree(title));
        titleChapters.put(title.id(), objectMapper.valueToTree(title.chapters()));
    }

    @Override
    public JsonNode getSetting(String key) {
        return settings.getOrDefault(key, objectMapper.valueToTree(Map.of("error", "Setting not found.")));
    }

    @Override
    public JsonNode getSecret(String key) {
        return secrets.getOrDefault(key, objectMapper.valueToTree(Map.of("error", "Secret not found.")));
    }

    @Override
    public JsonNode getRequest(String requestId) {
        return objectMapper.valueToTree(Map.of("error", "Request not found."));
    }

    @Override
    public JsonNode patchRequest(String requestId, Map<String, Object> payload) {
        return objectMapper.valueToTree(payload);
    }

    @Override
    public JsonNode listLibraryTitles() {
        listLibraryTitlesCalls += 1;
        List<JsonNode> payload = new ArrayList<>();
        for (String titleId : titles.keySet()) {
            payload.add(withChapters(titleId));
        }
        return objectMapper.valueToTree(payload);
    }

    @Override
    public JsonNode listLibraryTitleCards(Map<String, String> query) {
        listLibraryTitleCardsCalls += 1;
        if (query.containsKey("identityOf")) {
            JsonNode requested = titles.get(query.get("identityOf"));
            List<String> ids = requested == null ? List.of() : titles.values().stream()
                .filter(title -> title.path("libraryTypeSlug").asText().equals(requested.path("libraryTypeSlug").asText())
                    && com.scriptarr.raven.library.LibraryNaming.slugifySegment(title.path("title").asText())
                        .equals(com.scriptarr.raven.library.LibraryNaming.slugifySegment(requested.path("title").asText())))
                .map(title -> title.path("id").asText()).toList();
            return objectMapper.valueToTree(Map.of("candidateIds", ids));
        }
        int pageSize = 60;
        try {
            pageSize = Integer.parseInt(query.getOrDefault("pageSize", "60"));
        } catch (NumberFormatException ignored) {
            pageSize = 60;
        }
        pageSize = Math.min(100, Math.max(1, pageSize));
        int cursor = 0;
        try {
            cursor = Math.max(0, Integer.parseInt(query.getOrDefault("cursor", "0")));
        } catch (NumberFormatException ignored) {
            cursor = 0;
        }
        String type = query.getOrDefault("type", "").trim().toLowerCase();
        List<String> exactIds = List.of(query.getOrDefault("ids", "").split(",")).stream()
            .map(String::trim)
            .filter((entry) -> !entry.isBlank())
            .distinct()
            .toList();
        List<Map<String, Object>> cards = titles.values().stream()
            .map((title) -> {
                Map<String, Object> card = new LinkedHashMap<>();
                card.put("id", title.path("id").asText(""));
                card.put("title", title.path("title").asText("Untitled"));
                card.put("mediaType", title.path("mediaType").asText("manga"));
                card.put("libraryTypeLabel", title.path("libraryTypeLabel").asText(title.path("mediaType").asText("Manga")));
                card.put("libraryTypeSlug", title.path("libraryTypeSlug").asText(title.path("mediaType").asText("manga")));
                card.put("status", title.path("status").asText("active"));
                card.put("latestChapter", title.path("latestChapter").asText("Unknown"));
                card.put("coverUrl", title.path("coverUrl").asText(""));
                card.put("sourceUrl", title.path("sourceUrl").asText(""));
                card.put("chapterCount", title.path("chapterCount").asInt(0));
                card.put("chaptersDownloaded", title.path("chaptersDownloaded").asInt(0));
                card.put("ingestStatus", title.path("ingestStatus").asText("pending"));
                card.put("ingestedChapterCount", title.path("ingestedChapterCount").asInt(0));
                card.put("ingestError", title.path("ingestError").asText(""));
                card.put("updatedAt", title.path("updatedAt").asText(""));
                return card;
            })
            .filter((card) -> exactIds.isEmpty() || exactIds.contains(String.valueOf(card.get("id"))))
            .filter((card) -> type.isBlank() || type.equals(String.valueOf(card.get("libraryTypeSlug")).toLowerCase()))
            .sorted((left, right) -> {
                if (exactIds.isEmpty()) {
                    return 0;
                }
                return Integer.compare(
                    exactIds.indexOf(String.valueOf(left.get("id"))),
                    exactIds.indexOf(String.valueOf(right.get("id")))
                );
            })
            .toList();
        List<Map<String, Object>> page = cards.stream()
            .skip(cursor)
            .limit(pageSize)
            .toList();
        return objectMapper.valueToTree(Map.of(
            "titles", page,
            "filters", Map.of("ids", exactIds),
            "counts", Map.of("total", titles.size(), "byLetter", Map.of(), "byType", Map.of()),
            "pageInfo", Map.of(
                "cursor", String.valueOf(cursor),
                "nextCursor", cards.size() > cursor + page.size() ? String.valueOf(cursor + page.size()) : "",
                "hasMore", cards.size() > cursor + page.size(),
                "pageSize", pageSize,
                "total", cards.size()
            )
        ));
    }

    /**
     * Count full-library list calls for projection tests.
     *
     * @return number of full-title list calls
     */
    public int listLibraryTitlesCalls() {
        return listLibraryTitlesCalls;
    }

    /**
     * Count compact-card list calls for projection tests.
     *
     * @return number of card-list calls
     */
    public int listLibraryTitleCardsCalls() {
        return listLibraryTitleCardsCalls;
    }

    /**
     * Count full chapter-list replacement writes.
     *
     * @return replacement write count
     */
    public int replaceChapterListWrites() {
        return replaceChapterListWrites;
    }

    /**
     * Count single-chapter writes.
     *
     * @return single-chapter write count
     */
    public int singleChapterWrites() {
        return singleChapterWrites;
    }

    /**
     * Simulate a transient single-chapter write failure.
     */
    public void failNextLibraryChapterWrite() {
        remainingLibraryChapterWriteFailures += 1;
    }

    /**
     * Simulate a transient durable job-task write failure followed by a failed
     * job-task list reload.
     */
    public void failNextJobTaskWriteAndFollowingList() {
        failNextJobTaskWrite = true;
        failNextJobTaskListAfterWriteFailure = true;
    }

    /**
     * Simulate a transient durable job list failure.
     */
    public void failNextJobList() {
        remainingJobListFailures += 1;
    }

    @Override
    public JsonNode getLibraryTitle(String titleId) {
        if (!titles.containsKey(titleId)) {
            return objectMapper.valueToTree(Map.of("error", "Title not found."));
        }
        return withChapters(titleId);
    }

    @Override
    public JsonNode putLibraryTitle(String titleId, Map<String, Object> payload) {
        titles.put(titleId, objectMapper.valueToTree(payload));
        return withChapters(titleId);
    }

    @Override
    public JsonNode putLibraryChapters(String titleId, Map<String, Object> payload) {
        replaceChapterListWrites += 1;
        titleChapters.put(titleId, objectMapper.valueToTree(payload.getOrDefault("chapters", List.of())));
        return titleChapters.get(titleId);
    }

    @Override
    public JsonNode putLibraryChapter(String titleId, String chapterId, Map<String, Object> payload) throws IOException {
        singleChapterWrites += 1;
        if (remainingLibraryChapterWriteFailures > 0) {
            remainingLibraryChapterWriteFailures -= 1;
            throw new IOException("Simulated single-chapter write timeout.");
        }
        JsonNode existing = titleChapters.get(titleId);
        List<Map<String, Object>> chapters = new ArrayList<>();
        if (existing != null && existing.isArray()) {
            for (JsonNode chapter : existing) {
                if (!chapterId.equals(chapter.path("id").asText(""))) {
                    chapters.add(objectMapper.convertValue(chapter, Map.class));
                }
            }
        }
        Object chapterPayload = payload.getOrDefault("chapter", payload);
        Map<String, Object> chapter = objectMapper.convertValue(chapterPayload, Map.class);
        chapter.put("id", chapterId);
        chapters.add(chapter);
        titleChapters.put(titleId, objectMapper.valueToTree(chapters));
        return objectMapper.valueToTree(chapter);
    }

    @Override
    public JsonNode listDownloadTasks() {
        return objectMapper.valueToTree(downloadTasks.values());
    }

    @Override
    public JsonNode listDownloadTasks(String taskId) {
        JsonNode task = downloadTasks.get(taskId);
        return objectMapper.valueToTree(task == null ? List.of() : List.of(task));
    }

    @Override
    public JsonNode putDownloadTask(String taskId, Map<String, Object> payload) {
        downloadTasks.put(taskId, objectMapper.valueToTree(payload));
        return downloadTasks.get(taskId);
    }

    @Override
    public JsonNode deleteDownloadTask(String taskId) {
        boolean removed = downloadTasks.remove(taskId) != null;
        return objectMapper.valueToTree(Map.of("removed", removed ? 1 : 0));
    }

    @Override
    public JsonNode getMetadataMatch(String titleId) {
        return metadataMatches.getOrDefault(titleId, objectMapper.valueToTree(Map.of("error", "Metadata match not found.")));
    }

    @Override
    public JsonNode putMetadataMatch(String titleId, Map<String, Object> payload) {
        metadataMatches.put(titleId, objectMapper.valueToTree(payload));
        return metadataMatches.get(titleId);
    }

    @Override
    public JsonNode listJobs(String ownerService, String kind, String status) {
        if (remainingJobListFailures > 0) {
            remainingJobListFailures -= 1;
            throw new IllegalStateException("Simulated durable job list failure.");
        }
        return objectMapper.valueToTree(jobs.values().stream().filter((job) -> {
            String jobOwner = job.path("ownerService").asText("");
            String jobKind = job.path("kind").asText("");
            String jobStatus = job.path("status").asText("");
            return (ownerService == null || ownerService.isBlank() || ownerService.equals(jobOwner))
                && (kind == null || kind.isBlank() || kind.equals(jobKind))
                && (status == null || status.isBlank() || status.equals(jobStatus));
        }).toList());
    }

    @Override
    public JsonNode putJob(String jobId, Map<String, Object> payload) {
        jobs.put(jobId, objectMapper.valueToTree(payload));
        return jobs.get(jobId);
    }

    @Override
    public JsonNode listJobTasks(String jobId, String status) {
        if (remainingJobTaskListFailures > 0) {
            remainingJobTaskListFailures -= 1;
            throw new IllegalStateException("Simulated durable job-task list failure.");
        }
        Map<String, JsonNode> tasks = jobTasks.getOrDefault(jobId, Map.of());
        return objectMapper.valueToTree(tasks.values().stream().filter((task) ->
            status == null || status.isBlank() || status.equals(task.path("status").asText(""))
        ).toList());
    }

    @Override
    public JsonNode putJobTask(String jobId, String taskId, Map<String, Object> payload) {
        if (failNextJobTaskWrite) {
            failNextJobTaskWrite = false;
            if (failNextJobTaskListAfterWriteFailure) {
                failNextJobTaskListAfterWriteFailure = false;
                remainingJobTaskListFailures += 1;
            }
            throw new IllegalStateException("Simulated durable job-task write failure.");
        }
        jobTasks.computeIfAbsent(jobId, (ignored) -> new LinkedHashMap<>()).put(taskId, objectMapper.valueToTree(payload));
        return jobTasks.get(jobId).get(taskId);
    }

    private JsonNode withChapters(String titleId) {
        Map<String, Object> payload = objectMapper.convertValue(titles.get(titleId), Map.class);
        payload.put("chapters", objectMapper.convertValue(titleChapters.getOrDefault(titleId, objectMapper.valueToTree(List.of())), List.class));
        return objectMapper.valueToTree(payload);
    }
}
