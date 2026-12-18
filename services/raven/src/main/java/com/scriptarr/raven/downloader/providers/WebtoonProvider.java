package com.scriptarr.raven.downloader.providers;

import com.scriptarr.raven.vpn.VpnService;
import org.springframework.stereotype.Component;

/** English WEBTOON catalogue and chapter adapter. */
@Component
public class WebtoonProvider extends HtmlSource {
    /** @param vpn protected transport guard */
    public WebtoonProvider(VpnService vpn) {
        super(vpn, "www.webtoons.com",
            "/en/search?keyword=",
            "/en/[-a-z0-9]+/[-a-z0-9]+/list[?]title_no=[0-9]+",
            "/en/[-a-z0-9]+/[-a-z0-9]+/[-a-z0-9]+/viewer[?]title_no=[0-9]+&episode_no=[0-9]+",
            "s?webtoon-phinf[.]pstatic[.]net",
            "h1.subj",
            "a._card_item",
            "li._episodeItem > a",
            "#_imageList img._images");
    }

    @Override public com.scriptarr.raven.downloader.ChapterDiscoveryResult discoverChapters(String url, java.util.function.BooleanSupplier cancelled) {
        if (!supportsUrl(url)) return super.discoverChapters(url,cancelled);
        String kind = url.contains("/en/canvas/") ? "canvas" : "webtoon";
        String titleId = url.substring(url.indexOf('=')+1);
        var rows = new java.util.LinkedHashMap<String,java.util.Map<String,String>>();
        var seen = new java.util.HashSet<Long>();
        long cursor = 0;
        try {
            do {
                if (cancelled.getAsBoolean() || Thread.currentThread().isInterrupted()) throw new java.util.concurrent.CancellationException();
                if (!seen.add(cursor) || seen.size()>12) throw new IllegalArgumentException();
                var payload = load("https://m.webtoons.com/api/v1/"+kind+"/"+titleId+"/episodes?pageSize=1000&cursor="+cursor);
                var root = new com.fasterxml.jackson.databind.ObjectMapper().readTree(payload.text());
                var list = root.path("result").path("episodeList");
                if (!root.path("success").asBoolean() || !list.isArray() || list.isEmpty()) throw new IllegalArgumentException();
                for (var entry:list) {
                    if (entry.path("locked").asBoolean() || entry.path("isPaid").asBoolean()) continue;
                    String href = "https://www.webtoons.com"+entry.path("viewerLink").asText("");
                    if (!supportsChapter(href) || !belongs(url,href)) throw new IllegalArgumentException();
                    String n = href.substring(href.lastIndexOf('=')+1);
                    if (entry.path("episodeNo").asLong(-1)!=Long.parseLong(n) || rows.containsKey(n)) throw new IllegalArgumentException();
                    rows.put(n,java.util.Map.of("href",href,"chapter_number",n,"chapter_title",entry.path("episodeTitle").asText("Episode "+n)));
                }
                cursor=root.path("result").path("nextCursor").asLong(-1);
                if (cursor<0) throw new IllegalArgumentException();
            } while (cursor!=0);
            return com.scriptarr.raven.downloader.ChapterDiscoveryResult.fromChapters(java.util.List.copyOf(rows.values()));
        } catch (java.util.concurrent.CancellationException stop) { throw stop; }
        catch (Exception unavailable) { return super.discoverChapters(url,cancelled); }
    }

    @Override public String id() { return "webtoons"; }
    @Override public String name() { return "WEBTOON"; }
    @Override protected boolean belongs(String url, String href) {
        return href.startsWith(url.substring(0, url.indexOf("/list?")) + "/")
            && href.contains("/viewer?" + url.split("[?]")[1] + "&episode_no=");
    }
}
