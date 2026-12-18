package com.scriptarr.raven.library;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import javax.imageio.ImageIO;
import javax.imageio.stream.MemoryCacheImageInputStream;

/** Validate source bytes independently of the extension. Cache successes only, never names or URLs. */
public final class SourcePageValidator {
    public static final int MAX_BYTES = 64 * 1024 * 1024;
    private static final LinkedHashMap<String, Boolean> verified = new LinkedHashMap<>(256, .75f, true);

    private SourcePageValidator() { }

    /** Bound the uncompressed input, including ZIP entries without a declared size. */
    public static synchronized byte[] read(InputStream in) throws IOException {
        byte[] data = in.readNBytes(MAX_BYTES + 1);
        if (data.length > MAX_BYTES) throw new IOException("Source page exceeds the image budget.");
        return data;
    }

    /** An existing staging file must satisfy the same checks as a fresh response. */
    public static boolean valid(Path file) throws IOException {
        try (InputStream in = Files.newInputStream(file)) { return valid(read(in)); }
    }

    /** Serialize cold probes so concurrent title checks do not multiply decoder memory. */
    public static synchronized boolean valid(byte[] data) throws IOException {
        if (data == null || data.length > MAX_BYTES || !ArchiveImageEntries.hasUsableHeader(data)) return false;
        String key;
        try { key = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(data)); }
        catch (NoSuchAlgorithmException impossible) { throw new IllegalStateException(impossible); }
        if (verified.get(key) != null) return true;
        if (!decode(data)) return false;
        if (verified.size() >= 65536) verified.pollFirstEntry();
        verified.put(key, true);
        return true;
    }

    private static boolean decode(byte[] data) throws IOException {
        if (data[0] == (byte) 0x89 && !hasPngEnd(data)) return false;
        if (data[0] == 'G' && data[data.length - 1] != 0x3b) return false;
        if (data[0] == (byte) 0xff && !hasJpegEnd(data)) return false;
        if (data[0] == 'R' || data[4] == 'f' && data[5] == 't') return nativeDecode(data);
        try (var stream = new MemoryCacheImageInputStream(new ByteArrayInputStream(data))) {
            var readers = ImageIO.getImageReaders(stream);
            if (!readers.hasNext()) return false;
            var reader = readers.next();
            try {
                reader.setInput(stream, true, true);
                int width = reader.getWidth(0), height = reader.getHeight(0);
                if (width <= 0 || height <= 0 || (long) width * height > 300_000_000L) return false;
                // Consume the compressed scanlines without retaining a full webtoon raster.
                int sample = Math.max(1, (Math.max(width, height) + 2047) / 2048);
                var params = reader.getDefaultReadParam();
                params.setSourceSubsampling(sample, sample, 0, 0);
                return reader.read(0, params) != null;
            } finally { reader.dispose(); }
        } catch (IOException | RuntimeException malformed) {
            if (Thread.currentThread().isInterrupted()) throw new java.io.InterruptedIOException();
            // Some otherwise valid JPEG color profiles are unsupported by the JDK.
            if (data[0] == (byte) 0xff) return nativeDecode(data);
            return false;
        }
    }

    private static boolean hasJpegEnd(byte[] data) {
        for (int i = data.length - 1; i > 1; i--) {
            if (data[i] == (byte) 0xd9 && data[i - 1] == (byte) 0xff) return true;
        }
        return false;
    }

    private static boolean hasPngEnd(byte[] data) {
        for (int offset = 8; offset <= data.length - 12;) {
            int length = java.nio.ByteBuffer.wrap(data, offset, 4).getInt();
            if (length < 0 || length > data.length - offset - 12) return false;
            if (length == 0 && java.nio.ByteBuffer.wrap(data, offset + 4, 4).getInt() == 0x49454e44) return true;
            offset += length + 12;
        }
        return false;
    }

    private static boolean nativeDecode(byte[] data) throws IOException {
        Path file = Files.createTempFile("raven-page-", ".img");
        try {
            Files.write(file, data);
            VipsImageSource.dimensions(file);
            MediaProcess.run(List.of("vips", "--vips-concurrency=1", "--vips-cache-max=0", "avg",
                file + "[access=sequential,fail-on=error]"), false);
            return true;
        } catch (InterruptedException stop) {
            Thread.currentThread().interrupt();
            throw new java.io.InterruptedIOException();
        } catch (IOException failure) {
            if (failure.getMessage() != null && failure.getMessage().startsWith("Media conversion failed")) return false;
            throw failure;
        } finally { Files.deleteIfExists(file); }
    }
}
