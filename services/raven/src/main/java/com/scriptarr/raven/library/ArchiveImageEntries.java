package com.scriptarr.raven.library;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Locale;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipInputStream;

/** Shared source-image selection and integrity checks for canonical CBZ archives. */
public final class ArchiveImageEntries {
    private static final Set<String> EXTENSIONS = Set.of("jpg", "jpeg", "png", "gif", "webp", "avif");

    /** Prevent construction of this stateless archive helper. */
    private ArchiveImageEntries() {
    }

    /**
     * Identify a file name supported by the reader-page ingest pipeline.
     *
     * @param name archive entry name, or null
     * @return true for a supported image extension, independent of case
     */
    public static boolean isImage(String name) {
        if (name == null) {
            return false;
        }
        int dot = name.lastIndexOf('.');
        return dot >= 0 && EXTENSIONS.contains(name.substring(dot + 1).toLowerCase(Locale.ROOT));
    }

    private static final int HEADER_BYTES = 64;

    /** @param header file prefix or full HTTP body @return whether the bytes identify a supported page format */
    public static boolean hasUsableHeader(byte[] header) {
        return header != null && supported(header, header.length);
    }

    private static boolean supported(byte[] h, long length) {
        if (h.length < 12) return false;
        if (matches(h, 0, "\377\330\377")) {
            int marker = h[3] & 255;
            int size = (h[4] & 255) * 256 + (h[5] & 255);
            return marker >= 0xc0 && marker < 0xff && marker != 0xd9 && size >= 2 && size + 4L < length;
        }
        if (matches(h, 0, "\211PNG\r\n\032\n")) {
            return h.length >= 33 && uint(h, 8) == 13 && matches(h, 12, "IHDR")
                && uint(h, 16) > 0 && uint(h, 20) > 0 && length > 33;
        }
        if (matches(h, 0, "GIF87a") || matches(h, 0, "GIF89a")) {
            return length > 13 && (h[6] | h[7]) != 0 && (h[8] | h[9]) != 0;
        }
        if (matches(h, 0, "RIFF") && matches(h, 8, "WEBP")) {
            long size = Integer.reverseBytes((int) uint(h, 4)) & 0xffffffffL;
            return size >= 18 && size + 8 <= length && (matches(h, 12, "VP8 ") || matches(h, 12, "VP8L") || matches(h, 12, "VP8X"));
        }
        if (!matches(h, 4, "ftyp")) return false;
        long box = uint(h, 0);
        if (box < 16 || box % 4 != 0 || box >= length) return false;
        for (int i = 8; i + 4 <= Math.min(box, Math.min(h.length, HEADER_BYTES)); i += 4) {
            if (i != 12 && (matches(h, i, "avif") || matches(h, i, "avis"))) return true;
        }
        return false;
    }

    private static long uint(byte[] h, int offset) {
        return Integer.toUnsignedLong(java.nio.ByteBuffer.wrap(h, offset, 4).getInt());
    }

    private static boolean matches(byte[] h, int offset, String signature) {
        if (offset + signature.length() > h.length) return false;
        for (int i = 0; i < signature.length(); i++) {
            if ((h[offset + i] & 255) != signature.charAt(i)) return false;
        }
        return true;
    }

    /** @param image staged page @return whether the file identifies a supported image */
    public static boolean hasUsableHeader(Path image) {
        try (var input = Files.newInputStream(image)) { return supported(input.readNBytes(HEADER_BYTES), Files.size(image)); }
        catch (IOException error) { return false; }
    }

    /** Validate an existing input before assigning a conversion job.
     * @param zip open canonical archive @param name selected image entry
     * @return true for a supported image prefix @throws IOException on unreadable input */
    public static boolean validPage(ZipFile zip, String name) throws IOException {
        ZipEntry entry = zip.getEntry(name);
        try (var input = zip.getInputStream(entry)) {
            return supported(input.readNBytes(HEADER_BYTES), entry.getSize());
        }
    }

    /**
     * Count supported, non-directory image entries without decoding their data.
     *
     * @param archive canonical CBZ archive
     * @return supported image-entry count, including zero for metadata-only archives
     * @throws IOException when the archive directory cannot be read
     */
    public static int count(Path archive) throws IOException {
        try (ZipFile zip = new ZipFile(archive.toFile())) {
            long count = zip.stream().filter(entry -> !entry.isDirectory() && isImage(entry.getName())).count();
            if (count > Integer.MAX_VALUE) {
                throw new IOException("CBZ image count exceeds the supported range.");
            }
            return (int) count;
        }
    }

    /**
     * Verify the ZIP directory and stream every entry to validate its CRC and size.
     * Metadata entries do not count as pages, and supported images must be nonempty.
     * This checks archive integrity rather than decoding image contents.
     *
     * @param archive canonical CBZ archive
     * @return positive supported image count, or -1 for invalid or image-free archives
     */
    public static int verifiedCount(Path archive) {
        try {
            if (!Files.isRegularFile(archive) || Files.size(archive) == 0L) {
                return -1;
            }
            // ZipInputStream alone accepts a ZIP whose central directory was truncated.
            int expectedCount = count(archive);
            if (expectedCount <= 0) {
                return -1;
            }
            int count = 0;
            try (ZipInputStream zip = new ZipInputStream(Files.newInputStream(archive))) {
                ZipEntry entry;
                while ((entry = zip.getNextEntry()) != null) {
                    boolean image = !entry.isDirectory() && isImage(entry.getName());
                    byte[] header = image ? zip.readNBytes(HEADER_BYTES) : new byte[0];
                    long bytes = header.length + zip.transferTo(OutputStream.nullOutputStream());
                    zip.closeEntry();
                    if (image) {
                        if (bytes == 0L || !supported(header, bytes)) {
                            return -1;
                        }
                        count += 1;
                    }
                }
            }
            return count == expectedCount ? count : -1;
        } catch (IOException | RuntimeException error) {
            return -1;
        }
    }
}
