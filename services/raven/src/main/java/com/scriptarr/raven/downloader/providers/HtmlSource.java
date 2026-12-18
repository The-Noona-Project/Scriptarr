package com.scriptarr.raven.downloader.providers;

import com.scriptarr.raven.downloader.*;
import com.scriptarr.raven.vpn.VpnService;
import java.io.*;
import java.net.*;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.time.*;
import java.util.*;
import java.util.function.BooleanSupplier;
import java.util.regex.*;
import org.jsoup.Jsoup;
import org.jsoup.nodes.*;

/** HTTPS-only server-rendered sources. Never execute page scripts or follow arbitrary links. */
public abstract class HtmlSource implements DownloadProvider {
    private static final HttpClient HTTP = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(4)).build();
    private static final Pattern NUMBER = Pattern.compile("(?i)^(?:ch(?:apter)?\\.?\\s*)?(\\d+(?:\\.\\d+)?)(?:\\s.*|[:\\-].*)?$");
    private final VpnService vpn;
    private final String origin, search, series, chapter, imageHost, title, link, rows, images;
    private final Map<String, Document> cache = new LinkedHashMap<>();
    private long cacheUntil;
    private volatile long cooldown;
    private int failures;
    private final Map<String, Boolean> ratings = Collections.synchronizedMap(new LinkedHashMap<>());

    /** Define a source's exact origin, permitted URL shapes and document structure. */
    protected HtmlSource(VpnService vpn, String host, String search, String series, String chapter, String imageHost,
                         String title, String link, String rows, String images) {
        this.vpn = vpn;
        this.origin = "https://" + host;
        this.search = origin + search;
        this.series = series;
        this.chapter = chapter;
        this.imageHost = imageHost;
        this.title = title;
        this.link = link;
        this.rows = rows;
        this.images = images;
    }

    private boolean owns(String url, String shape) {
        return url != null && url.startsWith(origin + "/") && url.substring(origin.length()).matches(shape)
            && !url.contains("..") && !url.contains("/./");
    }

    @Override public boolean supportsUrl(String url) { return owns(url, series); }
    @Override public boolean supportsChapter(String url) { return owns(url, chapter); }

    /** Accept only the site's known image hosts. Redirects are disabled at transport level. */
    public boolean permitsImage(String url) {
        try {
            URI u = URI.create(url);
            return "https".equals(u.getScheme()) && u.getRawAuthority() != null && u.getRawAuthority().matches(imageHost)
                && u.getFragment() == null && u.getPath().startsWith("/") && !u.getPath().contains("..");
        } catch (RuntimeException bad) { return false; }
    }

    /** Transport boundary for offline fixtures. */
    protected Document fetch(String url) throws Exception {
        vpn.ensureConnectedIfEnabled();
        var request = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(9))
            .header("User-Agent", "Mozilla/5.0").header("Accept", "text/html").GET().build();
        var response = HTTP.send(request, info -> new PageBodySubscriber(6_000_000));
        if (response.statusCode() != 200) throw new IOException("Provider HTTP " + response.statusCode());
        byte[] bytes = response.body();
        if (url.startsWith("https://m.webtoons.com/api/")) {
            var json = new Document(url);
            json.text(new String(bytes,StandardCharsets.UTF_8));
            return json;
        }
        Document doc = Jsoup.parse(new String(bytes, StandardCharsets.UTF_8), url);
        if (doc.selectFirst("#challenge-form, #cf-challenge-running") != null
            || doc.title().matches("(?i).*(just a moment|access denied|captcha|server error).*")) throw new IOException("Provider unavailable");
        return doc;
    }

    /** Cache bounded discovery documents. Never cache a page list or an error. */
    protected synchronized Document load(String url) {
        long now = System.currentTimeMillis();
        if (Thread.currentThread().isInterrupted() || now < cooldown) throw new IllegalStateException("Source temporarily unavailable");
        if (now >= cacheUntil) { cache.clear(); ratings.clear(); cacheUntil = now + 60000; }
        if (cache.containsKey(url)) return cache.get(url);
        try {
            Document doc = fetch(url);
            if (!supportsChapter(url) && !url.contains("&page=")) {
                if (cache.size() >= 6) cache.remove(cache.keySet().iterator().next());
                cache.put(url, doc);
            }
            failures = 0;
            return doc;
        } catch (Exception error) {
            if (error instanceof InterruptedException) Thread.currentThread().interrupt();
            if (++failures >= 2) { cooldown = now + 60000; failures = 0; }
            throw new IllegalStateException("Could not verify source response", error);
        }
    }

    /** @return Remaining cooldown in seconds. */
    public long cooldownSeconds() { return Math.max(0, (cooldown - System.currentTimeMillis()) / 1000); }

    @Override public List<Map<String,String>> searchTitles(String query) {
        if (query == null || query.isBlank() || query.length() > 180) return List.of();
        try {
            var doc = load(search + URLEncoder.encode(query, StandardCharsets.UTF_8));
            Map<String,Map<String,String>> out = new LinkedHashMap<>();
            for (var a : doc.select(link)) {
                String url = a.absUrl("href");
                if (!supportsUrl(url)) continue;
                var name = a.selectFirst(".title, .font-black");
                String text = name == null ? a.text() : name.text();
                if (text.isBlank()) continue;
                var rating = a.selectFirst("[data-title-unsuitable-for-children]");
                if (rating != null && ratings.size() < 160 && rating.attr("data-title-unsuitable-for-children").matches("true|false"))
                    ratings.put(url, Boolean.valueOf(rating.attr("data-title-unsuitable-for-children")));
                out.putIfAbsent(url, Map.of("title", text, "href", url));
                if (out.size() >= 20) break;
            }
            return List.copyOf(out.values());
        } catch (IllegalStateException unavailable) { return List.of(); }
    }

    @Override public TitleDetails getTitleDetails(String url) {
        if (!supportsUrl(url)) return null;
        try {
            var doc = load(url);
            Element heading = doc.selectFirst(title);
            if (heading == null) return null;
            var tags = doc.select("a[rel=tag], .kind a, a[href*='search?genre='], .genre.g_genre, .detail_info .genre").eachText();
            String type = doc.select("label:matchesOwn(^Type$) + div").text();
            if (type.isBlank()) type = tags.stream().filter(t -> t.matches("(?i)manga|manhwa|manhua|oel")).findFirst().orElse("");
            Boolean adult = ratings.get(url);
            if (tags.stream().anyMatch(t -> t.matches("(?i).*(adult|mature|smut|hentai|erotica|pornographic).*"))
                || doc.selectFirst(".adult, .age-gate, .detail_info > [data-title-unsuitable-for-children=true]") != null) adult = true;
            return new TitleDetails(doc.select("meta[property=og:description]").attr("content"), type, List.of(), "", "", adult,
                null, null, tags, List.of(), heading.text(), doc.select(".author-content a, .author a, .author_area .author").eachText(),
                doc.select("meta[property=og:image]").attr("content"));
        } catch (IllegalStateException unavailable) { return null; }
    }

    @Override public List<Map<String,String>> getChapters(String url) { return discoverChapters(url, () -> false).chapters(); }
    @Override public ChapterDiscoveryResult discoverChapters(String url) { return discoverChapters(url, () -> false); }

    /** Reject links for other series shown in sidebars. */
    protected boolean belongs(String url, String href) {
        return href.startsWith(url.replaceFirst("/$", "") + "/chapter-");
    }

    @Override public ChapterDiscoveryResult discoverChapters(String url, BooleanSupplier cancelled) {
        if (!supportsUrl(url)) return new ChapterDiscoveryResult(List.of(), false, "Invalid series");
        Map<String,Map<String,String>> chapters = new LinkedHashMap<>();
        try {
            for (int page = 1; page <= 300; page++) {
                if (cancelled.getAsBoolean() || Thread.currentThread().isInterrupted()) throw new java.util.concurrent.CancellationException();
                Document doc = load(page == 1 ? url : url + "&page=" + page);
                int before = chapters.size();
                for (var a : doc.select(rows)) {
                    if (a.selectFirst(".locked,.ico_lock,.premium") != null || a.hasClass("locked")) continue;
                    String href = a.absUrl("href");
                    if (!supportsChapter(href) || !belongs(url, href)) throw new IllegalStateException();
                    Matcher match = NUMBER.matcher(a.text());
                    String n = id().equals("webtoons") ? href.substring(href.lastIndexOf('=') + 1)
                        : match.matches() ? match.group(1) : "";
                    if (n.isEmpty()) throw new IllegalStateException();
                    String label = id().equals("webtoons") ? a.select(".subj").text() : a.text();
                    var row = Map.of("href", href, "chapter_number", n, "chapter_title", label);
                    var old = chapters.putIfAbsent(new java.math.BigDecimal(n).stripTrailingZeros().toPlainString(), row);
                    if (old != null && !old.equals(row)) throw new IllegalStateException();
                }
                if (chapters.size() == before) throw new IllegalStateException();
                String next = url + "&page=" + (page+1);
                if (!id().equals("webtoons") || doc.select(".paginate a").stream().noneMatch(a -> a.absUrl("href").equals(next))) {
                    if (id().equals("webtoons") && doc.selectFirst(".paginate a.pg_next") != null) throw new IllegalStateException();
                    return ChapterDiscoveryResult.fromChapters(List.copyOf(chapters.values()));
                }
            }
        } catch (java.util.concurrent.CancellationException stop) { throw stop; }
        catch (IllegalStateException | IllegalArgumentException error) {
            if (Thread.currentThread().isInterrupted()) throw new java.util.concurrent.CancellationException();
        }
        return new ChapterDiscoveryResult(List.of(), false, "Incomplete chapter discovery");
    }

    @Override public List<String> resolvePages(String url) {
        if (!supportsChapter(url)) return List.of();
        List<String> result = new ArrayList<>();
        try {
            var doc = load(url);
            for (Element image : doc.select(images)) {
                String attr = image.hasAttr("data-url") ? "data-url" : image.hasAttr("data-src") ? "data-src" : "src";
                String page = image.absUrl(attr).strip();
                if (!permitsImage(page) || result.contains(page)) return List.of();
                String index = image.hasAttr("data-index") ? image.attr("data-index") :
                    image.attr("alt").replaceFirst("^.* Page (\\d+)$", "$1");
                if (index.matches("\\d+") && Integer.parseInt(index) != result.size()+1) return List.of();
                result.add(page);
            }
        } catch (IllegalStateException | IllegalArgumentException error) { return List.of(); }
        return List.copyOf(result);
    }
}
