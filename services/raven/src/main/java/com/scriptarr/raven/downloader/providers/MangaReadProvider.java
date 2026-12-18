package com.scriptarr.raven.downloader.providers;

import com.scriptarr.raven.vpn.VpnService;
import org.springframework.stereotype.Component;

/** English MangaRead catalogue and chapter adapter. */
@Component
public class MangaReadProvider extends HtmlSource {
    /** @param vpn protected transport guard */
    public MangaReadProvider(VpnService vpn) {
        super(vpn, "www.mangaread.org",
            "/?post_type=wp-manga&s=",
            "/manga/[-a-zA-Z0-9_]+/",
            "/manga/[-a-zA-Z0-9_]+/chapter-[-a-zA-Z0-9_.]+/",
            "www[.]mangaread[.]org",
            ".post-title h1",
            ".tab-summary .post-title a",
            "li.wp-manga-chapter a",
            "img.wp-manga-chapter-img");
    }

    @Override public String id() { return "mangaread"; }
    @Override public String name() { return "MangaRead"; }
}
