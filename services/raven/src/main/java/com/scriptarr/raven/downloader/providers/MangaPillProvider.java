package com.scriptarr.raven.downloader.providers;

import com.scriptarr.raven.vpn.VpnService;
import org.springframework.stereotype.Component;

/** English MangaPill catalogue and chapter adapter. */
@Component
public class MangaPillProvider extends HtmlSource {
    /** @param vpn protected transport guard */
    public MangaPillProvider(VpnService vpn) {
        super(vpn, "mangapill.com",
            "/search?q=",
            "/manga/[0-9]+/[-a-zA-Z0-9_]+",
            "/chapters/[0-9]+-[0-9]+/[-a-zA-Z0-9_.]+",
            "cdn[.]readdetectiveconan[.]com",
            "h1",
            "a[href^=/manga/]:has(.font-black)",
            "#chapters [data-filter-list] a",
            "img.js-page");
    }

    @Override public String id() { return "mangapill"; }
    @Override public String name() { return "MangaPill"; }
    @Override protected boolean belongs(String url, String href) {
        return href.startsWith("https://mangapill.com/chapters/" + url.split("/")[4] + "-");
    }
}
