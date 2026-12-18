package com.scriptarr.raven.downloader;

import com.scriptarr.raven.downloader.providers.*;
import com.scriptarr.raven.library.*;
import java.awt.image.BufferedImage;
import java.io.*;
import java.nio.file.*;
import java.security.*;
import java.util.*;
import javax.imageio.ImageIO;
import javax.imageio.stream.MemoryCacheImageInputStream;

/** Find alternate editions without allowing a browser-supplied URL to become a download. */
final class AlternatePages {
    private AlternatePages() { }

    /** A recomputable identity binds approval to the exact chapter and ordered image list. */
    record Match(String id, String provider, String series, String chapter, List<String> images) { }

    /** @return only exact English title/chapter matches for an already classified non-adult original. */
    static List<Match> candidates(DownloadProviderRegistry registry, DownloadRequest request, String number) {
        var result = new ArrayList<Match>();
        if (registry == null) return result;
        var enabled = registry.enabledProviders();
        if (enabled.stream().noneMatch(p -> p instanceof HtmlSource && !p.id().equals(request.providerId()))) return result;
        var original = registry.resolve(request.providerId(), request.titleUrl()).orElse(null);
        if (original == null || !original.supportsUrl(request.titleUrl())) return result;
        TitleDetails source = original.getTitleDetails(request.titleUrl());
        if (source == null || !Boolean.FALSE.equals(source.adultContent()) || source.sourceTitle() == null
            || !key(source.sourceTitle()).equals(key(request.titleName()))) return result;
        for (var provider : enabled) {
            if (!(provider instanceof HtmlSource html) || provider.id().equals(original.id())) continue;
            if (Thread.currentThread().isInterrupted()) throw new java.util.concurrent.CancellationException();
            try {
                var titles = html.searchTitles(request.titleName()).stream().filter(row ->
                    key(row.get("title")).equals(key(source.sourceTitle()))).toList();
                if (titles.size() != 1) continue;
                String url = titles.getFirst().get("href");
                TitleDetails details = html.getTitleDetails(url);
                if (details == null || Boolean.TRUE.equals(details.adultContent()) || !key(source.sourceTitle()).equals(key(details.sourceTitle()))
                    || !details.type().isBlank() && !LibraryNaming.normalizeTypeSlug(details.type()).equals(LibraryNaming.normalizeTypeSlug(request.requestType()))) continue;
                var matches = html.getChapters(url).stream().filter(c -> DownloadCompletionVerifier.number(number)
                    .equals(DownloadCompletionVerifier.number(c.get("chapter_number")))).toList();
                if (matches.size() != 1) continue;
                String href = matches.getFirst().get("href");
                List<String> images = html.resolvePages(href);
                if (images.isEmpty()) continue;
                String id = ArchiveDownloadEvidence.pageListId(List.of(request.titleUrl(), number, url, href, ArchiveDownloadEvidence.pageListId(images)));
                result.add(new Match(id, html.id(), url, href, images));
            } catch (IllegalArgumentException error) { /* malformed result from just this source */ }
        }
        return result;
    }

    private static String key(String text) {
        return text == null ? "" : text.strip().replaceAll("\\s+", " ").toLowerCase(Locale.ROOT);
    }

    /** Transport uses the existing protected page downloader. */
    interface Read {
        /** Read and validate a single page. */
        byte[] page(String url, String referer) throws IOException, InterruptedException;
    }

    /** Require two exact decoded neighbors. Edge pages and unbounded rasters require human review. */
    static byte[] verified(Match match, int count, int n, Path before, Path after, Read read) throws IOException, InterruptedException {
        if (match.images().size() != count || n <= 1 || n >= count || before == null || after == null) return null;
        for (int index : new int[]{n-2, n}) {
            Path saved = index == n ? after : before;
            byte[] original;
            try (var in = Files.newInputStream(saved)) { original = pixels(SourcePageValidator.read(in)); }
            if (original == null || !Arrays.equals(original, pixels(read.page(match.images().get(index), match.chapter())))) return null;
        }
        byte[] replacement = read.page(match.images().get(n-1), match.chapter());
        return SourcePageValidator.valid(replacement) ? replacement : null;
    }

    private static synchronized byte[] pixels(byte[] bytes) throws IOException {
        try (var stream = new MemoryCacheImageInputStream(new ByteArrayInputStream(bytes))) {
            var readers = ImageIO.getImageReaders(stream);
            if (!readers.hasNext()) return null;
            var reader = readers.next();
            try {
                reader.setInput(stream);
                int w = reader.getWidth(0), h = reader.getHeight(0);
                if (w <= 0 || h <= 0 || (long) w*h > 12_000_000 || w > 32000 || h > 32000) return null;
                BufferedImage image = reader.read(0);
                var digest = MessageDigest.getInstance("SHA-256");
                digest.update(java.nio.ByteBuffer.allocate(8).putInt(w).putInt(h).array());
                var line = java.nio.ByteBuffer.allocate(w*4);
                for (int y=0; y<h; y++) {
                    line.clear();
                    line.asIntBuffer().put(image.getRGB(0, y, w, 1, null, 0, w));
                    digest.update(line.array());
                }
                return digest.digest();
            } catch (NoSuchAlgorithmException impossible) { throw new IllegalStateException(impossible); }
            finally { reader.dispose(); }
        }
    }
}
