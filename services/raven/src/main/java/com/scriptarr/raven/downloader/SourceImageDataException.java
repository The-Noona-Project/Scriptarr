package com.scriptarr.raven.downloader;

import java.io.IOException;
import java.util.Map;

/** An image response failed validation after transport succeeded. */
public final class SourceImageDataException extends IOException {
    private final String chapter;
    private final int page;

    /** @param chapter source chapter number @param page one-based page, or zero before attribution */
    public SourceImageDataException(String chapter, int page) {
        super(page > 0 ? "Invalid source image in chapter " + chapter + ", page " + page + "." : "Invalid source image response.");
        this.chapter = chapter;
        this.page = page;
    }

    /** @return bounded diagnostic without source credentials or response bodies */
    Map<String, Object> diagnostic() {
        return Map.of("code", "source_invalid_image", "chapterNumber", chapter, "pageNumber", page, "message", getMessage());
    }
}
