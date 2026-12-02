package com.scriptarr.raven.downloader;

import com.scriptarr.raven.library.LibraryNaming;
import com.scriptarr.raven.support.ScriptarrLogger;
import org.springframework.beans.factory.annotation.Autowired;
import org.jsoup.Connection;
import org.jsoup.Jsoup;
import org.jsoup.nodes.Document;
import org.jsoup.nodes.Element;
import org.jsoup.select.Elements;
import org.springframework.stereotype.Component;

import java.math.BigDecimal;
import java.net.URI;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CancellationException;
import java.util.function.BooleanSupplier;
import java.util.function.IntConsumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Search and chapter scraper for Raven's current source provider.
 */
@Component
public class TitleScraper {
    private static final String SOURCE_BASE_URL = "https://weebcentral.com";
    private static final int ADVANCED_SEARCH_PAGE_LIMIT = 32;
    private static final int SCRAPE_RETRY_ATTEMPTS = 3;
    private static final Duration SCRAPE_TIMEOUT = Duration.ofSeconds(30);
    private static final long RETRY_BACKOFF_MS = 1_500L;
    private static final String USER_AGENT =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

    private final ScriptarrLogger logger;
    private final String sourceBaseUrl;

    /**
     * Create the title scraper with Raven logging support.
     *
     * @param logger shared Raven logger
     */
    @Autowired
    public TitleScraper(ScriptarrLogger logger) {
        this(logger, SOURCE_BASE_URL);
    }

    /**
     * Create the title scraper with an overrideable source base URL for tests.
     *
     * @param logger shared Raven logger
     * @param sourceBaseUrl base URL for Raven source requests
     */
    TitleScraper(ScriptarrLogger logger, String sourceBaseUrl) {
        this.logger = logger;
        this.sourceBaseUrl = sourceBaseUrl == null || sourceBaseUrl.isBlank() ? SOURCE_BASE_URL : sourceBaseUrl.trim();
    }

    /**
     * Search the upstream source for candidate series.
     *
     * @param titleName search query supplied by the user
     * @return normalized title search results
     */
    public List<Map<String, String>> searchManga(String titleName) {
        if (titleName == null || titleName.isBlank()) {
            return List.of();
        }

        try {
            Document doc = fetchSearchData(Map.of(
                "text", titleName.trim(),
                "sort", "Best Match",
                "order", "Ascending",
                "official", "Any",
                "anime", "Any",
                "adult", "Any",
                "display_mode", "Full Display"
            ));
            return parseSearchResults(doc);
        } catch (Exception error) {
            logger.warn("SCRAPER", "Search request failed.", error.getMessage());
            return List.of();
        }
    }

    /**
     * Normalize a title so Raven can compare DM title prefixes consistently.
     *
     * @param rawTitle raw title text
     * @return normalized comparable title or {@code null}
     */
    public String normalizePrefixComparableTitle(String rawTitle) {
        if (rawTitle == null) {
            return null;
        }

        String trimmed = rawTitle.trim();
        if (trimmed.isBlank()) {
            return null;
        }

        int index = 0;
        while (index < trimmed.length()) {
            char candidate = trimmed.charAt(index);
            if (Character.isWhitespace(candidate) || !Character.isLetterOrDigit(candidate)) {
                index++;
                continue;
            }
            break;
        }

        String normalized = trimmed.substring(Math.min(index, trimmed.length())).trim();
        return normalized.isBlank() ? null : normalized;
    }

    /**
     * Browse alphabetized titles from WeebCentral's advanced search endpoint.
     *
     * @param type exact included content type
     * @param adultContent whether adult-only titles should be included
     * @param titlePrefix visible title prefix filter
     * @return collected bulk browse result
     */
    public BulkBrowseResult browseTitlesAlphabetically(String type, boolean adultContent, String titlePrefix) {
        return browseTitlesAlphabetically(type, adultContent, titlePrefix, () -> false, ignored -> { });
    }

    /**
     * Browse with cancellation and explicit failures rather than partial success.
     *
     * @param type exact requested type
     * @param adultContent whether adult content is allowed
     * @param titlePrefix visible title group
     * @param cancelled cancellation predicate checked at every page and retry
     * @param progress completed-page callback
     * @return complete, locally filtered discovery
     */
    public BulkBrowseResult browseTitlesAlphabetically(String type, boolean adultContent, String titlePrefix,
        BooleanSupplier cancelled, IntConsumer progress) {
        String normalizedType = BulkTitleSelection.type(type);
        if (normalizedType == null || titlePrefix == null || titlePrefix.isBlank()) {
            throw new BulkDiscoveryException("invalid_filters", "Bulk discovery requires a supported type and prefix.", 0, null);
        }
        BooleanSupplier stop = cancelled == null ? () -> false : cancelled;
        IntConsumer notify = progress == null ? ignored -> { } : progress;
        List<Map<String, String>> collected = new ArrayList<>();
        Set<String> seenHrefs = new HashSet<>();
        Set<String> pageFingerprints = new HashSet<>();
        int pagesScanned = 0;
        try {
            for (int offset = 0; offset < 320_000; offset += ADVANCED_SEARCH_PAGE_LIMIT) {
                checkBulkCancelled(stop);
                Map<String, String> query = Map.ofEntries(
                    Map.entry("text", ""), Map.entry("sort", "Alphabet"), Map.entry("order", "Ascending"),
                    Map.entry("official", "Any"), Map.entry("anime", "Any"),
                    Map.entry("adult", adultContent ? "Any" : "False"), Map.entry("included_type", normalizedType),
                    Map.entry("display_mode", "Full Display"), Map.entry("limit", String.valueOf(ADVANCED_SEARCH_PAGE_LIMIT)),
                    Map.entry("offset", String.valueOf(offset)));
                Document doc = executeWithRetries("bulk search request", () -> {
                    checkBulkCancelled(stop);
                    Connection connection = connect(sourceBaseUrl + "/search/data").followRedirects(false);
                    query.forEach(connection::data);
                    Document page = fetch(connection, stop);
                    checkBulkCancelled(stop);
                    return page;
                });
                checkBulkCancelled(stop);
                String body = doc.text().toLowerCase(Locale.ROOT);
                List<Map<String, String>> parsed = parseSearchResults(doc);
                if (doc.selectFirst("#challenge-running, #challenge-form, .cf-challenge, [name=cf-turnstile-response]") != null
                    || (parsed.isEmpty() && (body.contains("verify you are human") || body.contains("just a moment") || body.contains("access denied")
                    || body.contains("checking your browser") || body.contains("captcha")))) {
                    throw new BulkDiscoveryException("upstream_challenge", "The provider returned an access challenge instead of title results.", pagesScanned, null);
                }
                boolean more = hasMoreResults(doc);
                if (parsed.isEmpty()) {
                    if (more || (!body.contains("no results") && !body.contains("no series") && doc.selectFirst(".no-results, [data-no-results]") == null)) {
                        throw new BulkDiscoveryException("malformed_results", "The provider did not return a verifiable title results page.", pagesScanned, null);
                    }
                    pagesScanned++;
                    notify.accept(pagesScanned);
                    return new BulkBrowseResult(List.copyOf(collected), pagesScanned);
                }
                String fingerprint = parsed.stream().map(row -> row.get("href")).sorted().reduce("", (a,b) -> a + "\n" + b);
                if (!pageFingerprints.add(fingerprint)) {
                    throw new BulkDiscoveryException("repeated_pagination", "The provider repeated a browse page; discovery was not completed.", pagesScanned, null);
                }
                int newLinks = 0;
                for (Map<String, String> entry : parsed) {
                    if (!seenHrefs.add(entry.get("href"))) continue;
                    newLinks++;
                    String cardType = BulkTitleSelection.type(entry.get("type"));
                    if ((cardType == null || normalizedType.equals(cardType))
                        && BulkTitleSelection.matchesPrefix(entry.get("title"), titlePrefix)) collected.add(new LinkedHashMap<>(entry));
                }
                if (newLinks == 0) throw new BulkDiscoveryException("repeated_pagination", "The provider browse did not advance.", pagesScanned, null);
                pagesScanned++;
                notify.accept(pagesScanned);
                checkBulkCancelled(stop);
                if (!more) return new BulkBrowseResult(List.copyOf(collected), pagesScanned);
            }
            throw new BulkDiscoveryException("pagination_limit", "The provider exceeded the bounded browse limit.", pagesScanned, null);
        } catch (CancellationException error) { throw error;
        } catch (BulkDiscoveryException error) { throw error;
        } catch (Exception error) {
            if (Thread.currentThread().isInterrupted() || stop.getAsBoolean()) throw new CancellationException("Bulk discovery cancelled.");
            throw new BulkDiscoveryException("upstream_failure", "Provider discovery failed before all pages were verified.", pagesScanned, error);
        }
    }

    private void checkBulkCancelled(BooleanSupplier cancelled) {
        if (cancelled.getAsBoolean() || Thread.currentThread().isInterrupted()) throw new CancellationException("Bulk discovery cancelled.");
    }

    private boolean matchesVisiblePrefix(String rawTitle, String normalizedSearchPrefix) {
        if (normalizedSearchPrefix == null || normalizedSearchPrefix.isBlank()) {
            return true;
        }

        String comparableTitle = normalizePrefixComparableTitle(rawTitle);
        if (comparableTitle == null || comparableTitle.isBlank()) {
            return false;
        }

        return comparableTitle.toLowerCase(Locale.ROOT).startsWith(normalizedSearchPrefix);
    }

    /**
     * Fetch and normalize the chapter list for a title source page.
     *
     * @param titleUrl source series URL
     * @return normalized chapters ordered by the upstream source
     */
    public List<Map<String, String>> getChapters(String titleUrl) {
        return discoverChapters(titleUrl, true, () -> false).chapters();
    }

    /** @param titleUrl exact source series @return complete chapters, verified unavailability, or recoverable failure */
    public ChapterDiscoveryResult discoverChapters(String titleUrl) {
        return discoverChapters(titleUrl, false, () -> false);
    }

    /** @param titleUrl exact source series @param cancelled owner cancellation @return explicit chapter discovery outcome */
    public ChapterDiscoveryResult discoverChapters(String titleUrl, BooleanSupplier cancelled) {
        return discoverChapters(titleUrl, false, cancelled);
    }

    private ChapterDiscoveryResult discoverChapters(String titleUrl, boolean legacyFallback, BooleanSupplier cancelled) {
        if (titleUrl == null || titleUrl.isBlank()) {
            return ChapterDiscoveryResult.fromChapters(List.of());
        }

        try {
            Document titleDocument;
            try { titleDocument = executeWithRetries("title chapter list preflight", () -> fetch(connect(titleUrl.trim()).followRedirects(false), cancelled)); }
            catch (org.jsoup.HttpStatusException missing) {
                if (!legacyFallback || missing.getStatusCode() != 404) throw missing;
                titleDocument = Document.createShell(titleUrl);
            }
            if (verifiedUnavailable(titleUrl, titleDocument)) return new ChapterDiscoveryResult(List.of(), true, "");
            requireChapterHtml(titleDocument);
            ChapterListRequest chapterListRequest = resolveChapterListRequest(titleUrl, titleDocument);
            String listUrl = chapterListRequest.url();
            if (listUrl == null || listUrl.isBlank()) {
                return ChapterDiscoveryResult.fromChapters(List.of());
            }

            Document doc = executeWithRetries(
                "chapter list request",
                () -> {
                    Connection connection = connect(listUrl).referrer(titleUrl.trim());
                    if (chapterListRequest.hxRequest()) {
                        connection.header("HX-Request", "true");
                    }
                    if (chapterListRequest.hxTarget() != null && !chapterListRequest.hxTarget().isBlank()) {
                        connection.header("HX-Target", chapterListRequest.hxTarget());
                    }
                    return fetch(connection, cancelled);
                }
            );

            requireChapterHtml(doc);

            List<Map<String, String>> rawChapters = new ArrayList<>();
            Elements chapterLinks = doc.select("a[href^=https://weebcentral.com/chapters/], a[href^=/chapters/]");
            for (int index = 0; index < chapterLinks.size(); index++) {
                checkBulkCancelled(cancelled);
                Element chapter = chapterLinks.get(index);
                String chapterTitle = chapter.text();
                String href = chapter.absUrl("href");
                String chapterNumber = normalizeChapterNumber(extractChapterNumberFull(chapterTitle));
                String releaseDate = extractChapterReleaseDate(chapter);

                Map<String, String> data = new HashMap<>();
                data.put("chapter_number", chapterNumber.isEmpty() ? String.valueOf(index + 1) : chapterNumber);
                data.put("chapter_title", chapterTitle);
                data.put("href", href);
                if (!releaseDate.isBlank()) {
                    data.put("release_date", releaseDate);
                }
                rawChapters.add(data);
            }

            return ChapterDiscoveryResult.fromChapters(dedupeExactChapters(rawChapters));
        } catch (Exception error) {
            if (error instanceof CancellationException || Thread.currentThread().isInterrupted()) throw new CancellationException("Chapter discovery cancelled.");
            logger.warn("SCRAPER", "Chapter list request failed.", error.getMessage());
            return new ChapterDiscoveryResult(List.of(), false, "Chapter discovery failed: " + sanitizeError(error), SourceFailure.classify(error));
        }
    }

    /** Reject structural access challenges without treating ordinary title/synopsis words as a challenge.
     * @param document source response */
    private void requireChapterHtml(Document document) {
        if (document.selectFirst("#challenge-running, #challenge-form, .cf-challenge, [name=cf-turnstile-response]") != null
            || (document.select("a[href*=/chapters/], [hx-get*=/full-chapter-list]").isEmpty()
                && document.title().matches("(?is).*(just a moment|access denied|verify you are human).*"))) {
            throw new SourceFailure("source_challenge", "The source returned an access challenge instead of chapters.", null);
        }
    }

    private boolean verifiedUnavailable(String titleUrl, Document document) {
        String marker = "This series is currently unavailable. Subscribe to get notified when a new chapter is released!";
        return BulkTitleSelection.validSeriesUrl(titleUrl, URI.create(sourceBaseUrl))
            && document.select("h1").stream().anyMatch(element -> !element.text().isBlank())
            && !extractLabeledValue(document, "Type").isBlank()
            && document.select("a[href*=/chapters/], [hx-get*=/full-chapter-list]").isEmpty()
            && document.getAllElements().stream().anyMatch(element -> marker.equals(element.ownText()));
    }

    private Document fetchSearchData(Map<String, String> queryParameters) throws Exception {
        return executeWithRetries("search request", () -> {
            Connection connection = connect(sourceBaseUrl + "/search/data");
            for (Map.Entry<String, String> entry : queryParameters.entrySet()) {
                connection.data(entry.getKey(), entry.getValue());
            }
            return fetch(connection);
        });
    }

    private List<Map<String, String>> parseSearchResults(Document doc) {
        if (doc == null) {
            return List.of();
        }

        Elements resultCards = doc.select("article.bg-base-300");
        if (resultCards.isEmpty()) {
            Elements titleAnchors = doc.select("a.line-clamp-1.link.link-hover");
            for (Element anchor : titleAnchors) {
                Element parent = anchor.parent();
                if (parent != null) {
                    resultCards.add(parent);
                }
            }
        }

        Set<String> seen = new HashSet<>();
        List<Map<String, String>> parsed = new ArrayList<>();
        for (Element card : resultCards) {
            Element link = card.selectFirst("a[href*=/series/], a[href^=https://weebcentral.com/series/]");
            if (link == null) {
                continue;
            }

            String href = link.absUrl("href");
            if (href == null || href.isBlank() || !BulkTitleSelection.validSeriesUrl(href, URI.create(sourceBaseUrl)) || !seen.add(href)) {
                continue;
            }

            String title = href;
            Element titleAnchor = card.selectFirst("a.line-clamp-1.link.link-hover");
            if (titleAnchor != null && !titleAnchor.text().isBlank()) {
                title = titleAnchor.text();
            }

            Map<String, String> entry = new HashMap<>();
            entry.put("title", title);
            entry.put("href", href);

            Element image = card.selectFirst("img[src]");
            if (image != null) {
                String coverUrl = image.absUrl("src");
                if (!coverUrl.isBlank()) {
                    entry.put("coverUrl", coverUrl);
                }
            }

            String mediaType = extractMediaTypeFromCard(card);
            if (mediaType != null) {
                entry.put("type", mediaType);
            }

            parsed.add(entry);
        }
        return parsed.isEmpty() ? List.of() : List.copyOf(parsed);
    }

    private boolean hasMoreResults(Document doc) {
        if (doc == null) {
            return false;
        }

        return doc.selectFirst("button[hx-get*=\"/search/data\"][hx-get*=\"offset=\"]") != null;
    }

    /**
     * Fetch rich title details from the upstream source page.
     *
     * @param titleUrl source series URL
     * @return normalized title detail payload, or {@code null} on failure
     */
    public TitleDetails getTitleDetails(String titleUrl) {
        return getTitleDetails(titleUrl, () -> false);
    }

    /** @param titleUrl source series @param cancelled owner cancellation predicate @return source metadata or null on source failure */
    public TitleDetails getTitleDetails(String titleUrl, BooleanSupplier cancelled) {
        if (titleUrl == null || titleUrl.isBlank()) {
            return null;
        }

        try {
            Document doc = executeWithRetries("title details request", () -> fetch(connect(titleUrl.trim()), cancelled));

            return new TitleDetails(
                extractSummary(doc),
                extractLabeledValue(doc, "Type"),
                extractLabeledList(doc, "Associated Name(s)"),
                extractLabeledValue(doc, "Status"),
                extractLabeledValue(doc, "Released"),
                parseBooleanFlag(extractLabeledValue(doc, "Adult Content")),
                parseBooleanFlag(extractLabeledValue(doc, "Official Translation")),
                parseBooleanFlag(extractLabeledValue(doc, "Anime Adaptation")),
                extractTags(doc),
                extractRelatedSeries(doc),
                doc.select("h1").stream().map(Element::text).filter(text -> !text.isBlank()).findFirst().orElse(""),
                extractLabeledList(doc, "Author(s)"),
                doc.select("img[alt$=cover]").stream().map(image -> image.absUrl("src")).findFirst().orElse("")
            );
        } catch (CancellationException cancelledRequest) {
            throw cancelledRequest;
        } catch (Exception error) {
            logger.warn("SCRAPER", "Title details request failed.", error.getMessage());
            return null;
        }
    }

    private Connection connect(String url) {
        return Jsoup.connect(url)
            .userAgent(USER_AGENT)
            .maxBodySize(0)
            .timeout((int) SCRAPE_TIMEOUT.toMillis());
    }

    /** @param connection validated source request @return parsed successful HTML @throws Exception on a rejected source response */
    private Document fetch(Connection connection) throws Exception {
        return fetch(connection, () -> false);
    }

    /** @param connection validated request @param cancelled durable cancellation @return source HTML @throws Exception on source failure */
    private Document fetch(Connection connection, BooleanSupplier cancelled) throws Exception {
        return SourceRequests.fetch(connection, cancelled);
    }

    private Document executeWithRetries(String label, DocumentSupplier supplier) throws Exception {
        Exception lastError = null;
        for (int attempt = 1; attempt <= SCRAPE_RETRY_ATTEMPTS; attempt++) {
            try {
                return supplier.get();
            } catch (CancellationException error) {
                throw error;
            } catch (Exception error) {
                if (Thread.currentThread().isInterrupted()) throw new CancellationException("Scraper request interrupted.");
                lastError = error;
                if (attempt >= SCRAPE_RETRY_ATTEMPTS || !sleepBeforeRetry(label, attempt, error)) {
                    throw error;
                }
            }
        }
        throw lastError == null ? new IllegalStateException("Unknown Raven scraper failure.") : lastError;
    }

    private boolean sleepBeforeRetry(String label, int attempt, Exception error) {
        logger.warn(
            "SCRAPER",
            label + " failed, retrying.",
            "attempt=" + attempt + "/" + SCRAPE_RETRY_ATTEMPTS + " reason=" + sanitizeError(error)
        );
        long delay = isRateLimited(error) ? RETRY_BACKOFF_MS * (attempt + 1L) : RETRY_BACKOFF_MS;
        try {
            Thread.sleep(delay);
            return true;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    private boolean isRateLimited(Exception error) {
        String message = sanitizeError(error).toLowerCase(Locale.ROOT);
        return message.contains("429") || message.contains("too many requests") || message.contains("timed out");
    }

    private String sanitizeError(Exception error) {
        return error == null || error.getMessage() == null || error.getMessage().isBlank()
            ? "unknown"
            : error.getMessage().trim();
    }

    private ChapterListRequest resolveChapterListRequest(String titleUrl, Document titleDocument) {
            Element showAllButton = titleDocument.selectFirst("button[hx-get*=\"/full-chapter-list\"], [hx-get*=\"/full-chapter-list\"]");
            if (showAllButton != null) {
                String hxUrl = normalizeChapterListUrl(titleUrl, showAllButton.attr("hx-get"));
                if (!hxUrl.isBlank()) {
                    URI series = URI.create(titleUrl), target = URI.create(hxUrl);
                    String expected = URI.create(resolveFullChapterListUrl(titleUrl)).getPath();
                    if (!java.util.Objects.equals(series.getScheme(), target.getScheme())
                        || !java.util.Objects.equals(series.getAuthority(), target.getAuthority())
                        || !expected.equals(target.getPath()) || target.getUserInfo() != null || target.getFragment() != null) {
                        throw new SourceFailure("source_invalid_endpoint", "The source chapter-list endpoint changed identity.", null);
                    }
                    return new ChapterListRequest(
                        hxUrl,
                        true,
                        showAllButton.attr("hx-target")
                    );
                }
            }

        String fallbackUrl = resolveFullChapterListUrl(titleUrl);
        return new ChapterListRequest(fallbackUrl, false, "");
    }

    private String resolveFullChapterListUrl(String titleUrl) {
        try {
            URI uri = URI.create(titleUrl.trim());
            String[] parts = uri.getPath().split("/");
            String seriesId = null;
            for (int index = 0; index < parts.length; index++) {
                if ("series".equals(parts[index]) && index + 1 < parts.length) {
                    seriesId = parts[index + 1];
                    break;
                }
            }
            if (seriesId == null || seriesId.isBlank()) {
                return null;
            }

            String scheme = uri.getScheme() != null ? uri.getScheme() : "https";
            String host = uri.getHost() != null ? uri.getHost() : "weebcentral.com";
            String authority = host;
            if (uri.getPort() >= 0) {
                authority = authority + ":" + uri.getPort();
            }
            return scheme + "://" + authority + "/series/" + seriesId + "/full-chapter-list";
        } catch (Exception ignored) {
            return null;
        }
    }

    private String normalizeChapterListUrl(String titleUrl, String value) {
        String normalized = value == null ? "" : value.trim();
        if (normalized.isBlank()) {
            return "";
        }
        if (normalized.startsWith("http://") || normalized.startsWith("https://")) {
            return normalized;
        }
        try {
            return URI.create(titleUrl.trim()).resolve(normalized).toString();
        } catch (Exception ignored) {
            return "";
        }
    }

    @FunctionalInterface
    private interface DocumentSupplier {
        Document get() throws Exception;
    }

    private record ChapterListRequest(String url, boolean hxRequest, String hxTarget) {
    }

    private List<Map<String, String>> dedupeExactChapters(List<Map<String, String>> chapters) {
        Set<String> seenHrefs = new HashSet<>();
        List<Map<String, String>> selected = new ArrayList<>();
        for (Map<String, String> chapter : chapters) {
            String href = chapter.get("href");
            if (href == null || href.isBlank() || !seenHrefs.add(href)) {
                continue;
            }
            selected.add(chapter);
        }
        return selected.isEmpty() ? List.of() : List.copyOf(selected);
    }

    private String extractChapterNumberFull(String text) {
        Matcher chapterMatcher = Pattern.compile("Chapter\\s*(\\d+(\\.\\d+)?)", Pattern.CASE_INSENSITIVE).matcher(text == null ? "" : text);
        if (chapterMatcher.find()) {
            return chapterMatcher.group(1);
        }

        Matcher fallback = Pattern.compile("(\\d+(\\.\\d+)?)").matcher(text == null ? "" : text);
        if (fallback.find()) {
            return fallback.group(1);
        }
        return "";
    }

    private String normalizeChapterNumber(String value) {
        if (value == null || value.isBlank()) {
            return "";
        }
        try {
            return new BigDecimal(value).stripTrailingZeros().toPlainString();
        } catch (NumberFormatException ignored) {
            return value.trim();
        }
    }

    private String extractChapterReleaseDate(Element chapterLink) {
        if (chapterLink == null) {
            return "";
        }

        Element current = chapterLink;
        for (int depth = 0; current != null && depth < 6; depth++) {
            Element time = current.selectFirst("time[datetime]");
            if (time != null) {
                String normalized = normalizeReleaseDate(time.attr("datetime"));
                if (!normalized.isBlank()) {
                    return normalized;
                }
            }
            current = current.parent();
        }

        return "";
    }

    private String normalizeReleaseDate(String value) {
        String normalized = value == null ? "" : value.trim();
        if (normalized.isBlank()) {
            return "";
        }
        try {
            return Instant.parse(normalized).toString();
        } catch (Exception ignored) {
        }
        try {
            return OffsetDateTime.parse(normalized).toInstant().toString();
        } catch (Exception ignored) {
        }
        return "";
    }

    private String normalizeMediaType(String raw) {
        if (raw == null) {
            return null;
        }

        String trimmed = raw.trim();
        if (trimmed.isBlank()) {
            return null;
        }

        String cleaned = trimmed.replaceFirst("(?i)^Type:?\\s*", "").replaceAll("\\s+", " ").trim();
        return cleaned.isBlank() ? null : LibraryNaming.normalizeTypeLabel(cleaned);
    }

    private String extractSummary(Document doc) {
        Element description = doc.selectFirst("strong:matchesOwn((?i)Description) + p");
        if (description == null) {
            return null;
        }
        String summary = description.text();
        return summary == null || summary.isBlank() ? null : summary.trim();
    }

    private String extractLabeledValue(Document doc, String label) {
        Element section = findLabeledSection(doc, label);
        if (section == null) {
            return null;
        }

        Element labelElement = section.selectFirst("strong");
        Element sibling = labelElement != null ? labelElement.nextElementSibling() : null;
        while (sibling != null) {
            String siblingText = sibling.text();
            if (siblingText != null && !siblingText.isBlank()) {
                return siblingText.trim();
            }
            sibling = sibling.nextElementSibling();
        }

        String sectionText = section.text();
        if (sectionText == null || sectionText.isBlank()) {
            return null;
        }

        String cleaned = sectionText
            .replaceFirst("(?i)^\\s*" + Pattern.quote(label) + "\\s*:?\\s*", "")
            .trim();
        return cleaned.isBlank() ? null : cleaned;
    }

    private List<String> extractLabeledList(Document doc, String label) {
        Element section = findLabeledSection(doc, label);
        if (section == null) {
            return List.of();
        }

        Elements items = section.select("> ul > li");
        if (items.isEmpty()) {
            items = section.select("ul > li");
        }

        List<String> values = new ArrayList<>();
        for (Element item : items) {
            String text = cleanExtractedValue(item.text());
            if (text != null && !text.isBlank()) {
                values.add(text);
            }
        }
        if (values.isEmpty()) {
            for (Element link : section.select("a")) {
                String text = cleanExtractedValue(link.text());
                if (text != null && !values.contains(text)) values.add(text);
            }
        }
        return values.isEmpty() ? List.of() : List.copyOf(values);
    }

    private List<String> extractTags(Document doc) {
        Set<String> tags = new HashSet<>();
        tags.addAll(extractLabeledList(doc, "Tags"));
        tags.addAll(extractLabeledList(doc, "Tags(s)"));
        tags.addAll(extractLabeledList(doc, "Genres"));
        tags.addAll(extractLabeledList(doc, "Genre(s)"));
        return tags.stream()
            .map(String::trim)
            .filter((value) -> !value.isBlank())
            .sorted(String::compareToIgnoreCase)
            .toList();
    }

    private List<Map<String, String>> extractRelatedSeries(Document doc) {
        Element section = findLabeledSection(doc, "Related Series(s)");
        if (section == null) {
            return List.of();
        }

        Elements items = section.select("> ul > li");
        if (items.isEmpty()) {
            items = section.select("ul > li");
        }

        List<Map<String, String>> values = new ArrayList<>();
        for (Element item : items) {
            Element link = item.selectFirst("a[href]");
            String title = cleanExtractedValue(link != null ? link.text() : item.ownText());
            String sourceUrl = link != null ? cleanExtractedValue(link.absUrl("href")) : null;
            String relation = null;
            Element relationElement = item.selectFirst("span");
            if (relationElement != null) {
                relation = cleanRelationValue(relationElement.text());
            }

            Map<String, String> entry = new LinkedHashMap<>();
            if (title != null && !title.isBlank()) {
                entry.put("title", title);
            }
            if (sourceUrl != null && !sourceUrl.isBlank()) {
                entry.put("sourceUrl", sourceUrl);
            }
            if (relation != null && !relation.isBlank()) {
                entry.put("relation", relation);
            }
            if (!entry.isEmpty()) {
                values.add(entry);
            }
        }

        return values.isEmpty() ? List.of() : List.copyOf(values);
    }

    private Element findLabeledSection(Document doc, String label) {
        String normalizedTarget = normalizeLabelText(label);
        for (Element strong : doc.select("strong")) {
            String ownText = strong.ownText();
            if (ownText == null || ownText.isBlank()) {
                continue;
            }
            if (!normalizedTarget.equals(normalizeLabelText(ownText))) {
                continue;
            }
            Element parent = strong.parent();
            if (parent != null) {
                return parent;
            }
        }
        return null;
    }

    private String normalizeLabelText(String value) {
        return value == null ? "" : value.replace(":", "").trim().toLowerCase(Locale.ROOT);
    }

    private String cleanExtractedValue(String value) {
        if (value == null) {
            return null;
        }
        String trimmed = value.trim();
        return trimmed.isBlank() ? null : trimmed;
    }

    private String cleanRelationValue(String value) {
        String cleaned = cleanExtractedValue(value);
        if (cleaned == null) {
            return null;
        }
        return cleaned
            .replaceFirst("^[\\(\\[]\\s*", "")
            .replaceFirst("\\s*[\\)\\]]$", "")
            .trim();
    }

    private Boolean parseBooleanFlag(String value) {
        if (value == null || value.isBlank()) {
            return null;
        }
        String normalized = value.trim().toLowerCase(Locale.ROOT);
        return switch (normalized) {
            case "yes", "true", "1", "adult", "explicit", "nsfw" -> true;
            case "no", "false", "0", "safe", "clean" -> false;
            default -> null;
        };
    }

    private String extractMediaTypeFromCard(Element card) {
        Element typeLabel = card.selectFirst("strong:matchesOwn((?i)^Type:?)");
        if (typeLabel != null) {
            Element parent = typeLabel.parent();
            if (parent != null) {
                Element typeValue = parent.selectFirst("span");
                if (typeValue != null && !typeValue.text().isBlank()) {
                    return normalizeMediaType(typeValue.text());
                }
                String raw = parent.text();
                if (raw != null && !raw.isBlank()) {
                    return normalizeMediaType(raw.replaceFirst("(?i)^Type:?\\s*", ""));
                }
            }
        }

        for (Element tooltip : card.select("span.tooltip[data-tip]")) {
            String normalized = normalizeMediaType(tooltip.attr("data-tip"));
            if (normalized != null) {
                return normalized;
            }
        }

        return null;
    }
}
