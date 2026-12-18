package com.scriptarr.raven.downloader;

import com.scriptarr.raven.library.ArchiveImageEntries;
import com.scriptarr.raven.library.LibraryChapter;
import com.scriptarr.raven.library.LibraryNaming;
import com.scriptarr.raven.library.SourcePageValidator;
import com.scriptarr.raven.settings.RavenNamingSettings;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.HashSet;
import java.util.function.IntFunction;
import java.util.zip.ZipFile;

/** Recover good logical pages from a source-bound archive without trusting ZIP paths or suffixes. */
final class ArchivePageRepair {
    private ArchivePageRepair() { }

    /** Only confirmed invalid image data permits repairing an otherwise clean chapter. */
    static boolean damaged(LibraryChapter chapter) {
        if (chapter.archivePath() == null || chapter.archivePath().isBlank()) return false;
        try (ZipFile zip = new ZipFile(chapter.archivePath())) {
            var entries = zip.entries();
            while (entries.hasMoreElements()) {
                var entry = entries.nextElement();
                if (!entry.isDirectory() && ArchiveImageEntries.isImage(entry.getName())
                    && !ArchiveImageEntries.validPage(zip, entry.getName())) return true;
            }
        } catch (IOException unavailable) {
            throw new IllegalStateException("Cannot verify the stored chapter for repair.", unavailable);
        }
        return false;
    }

    /** Optionally seed a private stage. The result is the first invalid one-based position or zero. */
    static int inspect(Path archive, int count, RavenNamingSettings naming, String type,
                       Path stage, IntFunction<String> fileName) throws IOException {
        var seen = new HashSet<Integer>();
        int firstInvalid = 0;
        try (ZipFile zip = new ZipFile(archive.toFile())) {
            var entries = zip.entries();
            while (entries.hasMoreElements()) {
                if (Thread.currentThread().isInterrupted()) throw new java.io.InterruptedIOException();
                var entry = entries.nextElement();
                if (entry.isDirectory() || !ArchiveImageEntries.isImage(entry.getName())) continue;
                int n = LibraryNaming.extractPageOrder(entry.getName(), naming, type);
                if (n < 1 || n > count || !seen.add(n)) throw new IOException("Ambiguous source page order.");
                try (var in = zip.getInputStream(entry)) {
                    byte[] bytes = SourcePageValidator.read(in);
                    var crc = new java.util.zip.CRC32();
                    crc.update(bytes);
                    if (crc.getValue() != entry.getCrc()) throw new IOException("Archive page checksum differs.");
                    if (!SourcePageValidator.valid(bytes)) {
                        if (firstInvalid == 0) firstInvalid = n;
                    } else if (stage != null) {
                        Path page = stage.resolve(fileName.apply(n)).normalize();
                        if (!stage.equals(page.getParent())) throw new IOException("Page is outside the repair stage.");
                        Files.write(page, bytes, StandardOpenOption.CREATE_NEW);
                    }
                }
            }
        }
        if (seen.size() != count) throw new IOException("Stored and current source page counts differ.");
        return firstInvalid;
    }
}
