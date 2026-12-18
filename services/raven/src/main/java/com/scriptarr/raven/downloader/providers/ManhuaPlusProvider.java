package com.scriptarr.raven.downloader.providers;

import com.scriptarr.raven.vpn.VpnService;
import org.springframework.stereotype.Component;

/** English ManhuaPlus catalogue and chapter adapter. */
@Component
public class ManhuaPlusProvider extends HtmlSource {
    /** @param vpn protected transport guard */
    public ManhuaPlusProvider(VpnService vpn) {
        super(vpn, "manhuaplus.top",
            "/search?keyword=",
            "/manga/[-a-zA-Z0-9_]+",
            "/manga/[-a-zA-Z0-9_]+/chapter-[-a-zA-Z0-9_.]+",
            "cdn[.]manhuaplus[.](?:cc|org)",
            "h1.title-detail",
            "a.jtip",
            "#nt_listchapter .chapter a",
            "#image_container .page-chapter img");
    }

    @Override public String id() { return "manhuaplus"; }
    @Override public String name() { return "ManhuaPlus"; }
}
