package com.scriptarr.raven.library;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Map;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Prove catalog, ingest and completion share one supported archive-image definition. */
class ArchiveImageEntriesTest {
    private static final byte[] PNG = java.util.Base64.getDecoder().decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=");

    /** A believable header or a successful check on the old bytes must never validate damaged replacement bytes. */
    @Test void rejectsTruncatedAndUndecodableBodies(@TempDir Path root) throws IOException {
        Path file = Files.write(root.resolve("page.jpg"), PNG);
        assertTrue(SourcePageValidator.valid(file));
        for (int n : new int[]{34, PNG.length - 1}) {
            assertFalse(SourcePageValidator.valid(Files.write(file, Arrays.copyOf(PNG, n))));
        }
        byte[] broken = PNG.clone();
        Arrays.fill(broken, 41, 52, (byte) 0);
        assertTrue(ArchiveImageEntries.hasUsableHeader(broken));
        assertFalse(SourcePageValidator.valid(broken));
        assertEquals(-1, ArchiveImageEntries.verifiedCount(writeArchive(root.resolve("damaged.cbz"), Map.of("008.jpg", broken))));
    }

    /** Reject a successful HTTP error document even when stored with a valid ZIP checksum. */
    @Test void rejectsDisguisedErrorDocuments(@TempDir Path root) throws IOException {
        for (String reply : new String[]{"<!DOCTYPE html><title>Error 500 (Server Error)!!1</title>", "\ufeff  <html>challenge", "{\"error\":503}", "not a page"}) {
            byte[] body = reply.getBytes(StandardCharsets.UTF_8);
            assertFalse(ArchiveImageEntries.hasUsableHeader(body));
            assertFalse(ArchiveImageEntries.hasUsableHeader(Files.write(root.resolve("015.png"), body)));
            Path file = writeArchive(root.resolve("error.cbz"), Map.of("014.png", PNG, "015.png", body));
            assertEquals(-1, ArchiveImageEntries.verifiedCount(file));
        }
        for (int n = 0; n < 34; n++) assertFalse(ArchiveImageEntries.hasUsableHeader(Arrays.copyOf(PNG, n)));
        assertEquals(1, ArchiveImageEntries.verifiedCount(writeArchive(root.resolve("mismatch.cbz"), Map.of("001.jpg", PNG))));
    }

    /** Check supported binary signatures independently of filename and MIME. */
    @Test void recognizesSupportedSignatures() {
        for (String format : new String[]{"jpg", "gif", "png"}) {
            var data = new java.io.ByteArrayOutputStream();
            try {
                javax.imageio.ImageIO.write(new java.awt.image.BufferedImage(8, 8, 1), format, data);
            } catch (IOException e) { throw new AssertionError(e); }
            assertTrue(ArchiveImageEntries.hasUsableHeader(data.toByteArray()), format);
        }
        for (String header : new String[]{"5249464612000000574542505650384c060000002f0000000000", "00000014667479706d6966310000000061766966000000086d657461"}) {
            assertTrue(ArchiveImageEntries.hasUsableHeader(java.util.HexFormat.of().parseHex(header)));
        }
    }

    /** CRC-valid ZIPs with zero-filled image bytes are damaged and must be downloaded again. */
    @Test void rejectsZeroFilledImagesEvenWithValidZipCrc(@TempDir Path root) throws IOException {
        Path archive = writeArchive(root.resolve("zero-filled.cbz"), Map.of("001.png", new byte[134014]));
        assertEquals(1, ArchiveImageEntries.count(archive));
        assertEquals(-1, ArchiveImageEntries.verifiedCount(archive));
        Path staged = root.resolve("staged.png"); Files.write(staged, new byte[209649]);
        assertFalse(ArchiveImageEntries.hasUsableHeader(staged));
        assertFalse(ArchiveImageEntries.hasUsableHeader(new byte[0]));
        assertFalse(ArchiveImageEntries.hasUsableHeader(new byte[]{0, 0, 0, 20, 'f', 't', 'y', 'p'}));
    }
    /**
     * Ignore ComicInfo and directory entries while counting one readable PNG entry.
     *
     * @param root temporary fixture root
     * @throws IOException when fixture IO fails
     */
    @Test
    void ignoresMetadataAndDirectories(@TempDir Path root) throws IOException {
        Path archive = writeArchive(root.resolve("metadata.cbz"), Map.of(
            "ComicInfo.xml", "<ComicInfo/>".getBytes(StandardCharsets.UTF_8),
            "pages/", new byte[0],
            "pages/001.PNG", PNG
        ));
        assertEquals(1, ArchiveImageEntries.count(archive));
        assertEquals(1, ArchiveImageEntries.verifiedCount(archive));
    }

    /**
     * Keep every existing ingest format case-insensitive and consistently exclude BMP.
     *
     * @param root temporary fixture root
     * @throws IOException when fixture IO fails
     */
    @Test
    void supportsExistingIngestFormatsOnly(@TempDir Path root) throws IOException {
        for (String extension : new String[]{"JPG", "JPEG", "PNG", "GIF", "WEBP", "AVIF"}) {
            assertTrue(ArchiveImageEntries.isImage("nested/001." + extension));
        }
        assertFalse(ArchiveImageEntries.isImage("001.BMP"));
        assertFalse(ArchiveImageEntries.isImage("ComicInfo.xml"));
        assertFalse(ArchiveImageEntries.isImage(null));
        Path archive = writeArchive(root.resolve("formats.cbz"), Map.of(
            "1.JPG", PNG, "2.JPEG", PNG, "3.PNG", PNG,
            "4.GIF", PNG, "5.WEBP", PNG, "6.AVIF", PNG,
            "7.BMP", new byte[]{7}
        ));
        assertEquals(6, ArchiveImageEntries.count(archive));
        assertEquals(6, ArchiveImageEntries.verifiedCount(archive));
    }

    /**
     * Reject an empty supported image even when the ZIP directory lists it.
     *
     * @param root temporary fixture root
     * @throws IOException when fixture IO fails
     */
    @Test
    void rejectsEmptyImage(@TempDir Path root) throws IOException {
        Path archive = writeArchive(root.resolve("empty-image.cbz"), Map.of("001.png", new byte[0]));
        assertEquals(1, ArchiveImageEntries.count(archive));
        assertEquals(-1, ArchiveImageEntries.verifiedCount(archive));
    }

    /**
     * Read image data fully so a stored ZIP entry with a corrupt CRC cannot pass.
     *
     * @param root temporary fixture root
     * @throws IOException when fixture IO fails
     */
    @Test
    void rejectsCorruptImagePayload(@TempDir Path root) throws IOException {
        Path archive = root.resolve("corrupt-image.cbz");
        byte[] payload = "unique-image-payload-for-crc".getBytes(StandardCharsets.UTF_8);
        CRC32 crc = new CRC32();
        crc.update(payload);
        try (ZipOutputStream zip = new ZipOutputStream(Files.newOutputStream(archive))) {
            ZipEntry entry = new ZipEntry("001.png");
            entry.setMethod(ZipEntry.STORED);
            entry.setSize(payload.length);
            entry.setCompressedSize(payload.length);
            entry.setCrc(crc.getValue());
            zip.putNextEntry(entry);
            zip.write(payload);
            zip.closeEntry();
        }
        byte[] damaged = Files.readAllBytes(archive);
        // A stored local header occupies 30 bytes followed by its ASCII filename.
        damaged[30 + "001.png".length()] ^= 1;
        Files.write(archive, damaged);
        assertEquals(1, ArchiveImageEntries.count(archive));
        assertEquals(-1, ArchiveImageEntries.verifiedCount(archive));
    }

    /**
     * Reject a truncated central directory even when local image data is complete.
     *
     * @param root temporary fixture root
     * @throws IOException when fixture IO fails
     */
    @Test
    void rejectsTruncatedArchive(@TempDir Path root) throws IOException {
        Path archive = writeArchive(root.resolve("truncated.cbz"), Map.of("001.png", new byte[]{1, 2, 3}));
        byte[] bytes = Files.readAllBytes(archive);
        Files.write(archive, Arrays.copyOf(bytes, bytes.length - 12));
        assertEquals(-1, ArchiveImageEntries.verifiedCount(archive));
        Path invalid = root.resolve("invalid.cbz");
        Files.writeString(invalid, "not a ZIP archive");
        assertEquals(-1, ArchiveImageEntries.verifiedCount(invalid));
        assertEquals(-1, ArchiveImageEntries.verifiedCount(root.resolve("absent.cbz")));
    }

    /**
     * Metadata-only archives have zero supported pages and cannot establish completion.
     *
     * @param root temporary fixture root
     * @throws IOException when fixture IO fails
     */
    @Test
    void rejectsMetadataOnlyArchives(@TempDir Path root) throws IOException {
        Path archive = writeArchive(root.resolve("metadata-only.cbz"), Map.of(
            "ComicInfo.xml", "<ComicInfo/>".getBytes(StandardCharsets.UTF_8),
            "cover.bmp", new byte[]{1, 2, 3}
        ));
        assertEquals(0, ArchiveImageEntries.count(archive));
        assertEquals(-1, ArchiveImageEntries.verifiedCount(archive));
    }

    /**
     * Write small deterministic ZIP entry contents without requiring image decoding.
     *
     * @param archive destination fixture archive
     * @param entries names and contents to store
     * @return written archive path
     * @throws IOException when fixture IO fails
     */
    private static Path writeArchive(Path archive, Map<String, byte[]> entries) throws IOException {
        try (ZipOutputStream zip = new ZipOutputStream(Files.newOutputStream(archive))) {
            for (Map.Entry<String, byte[]> value : entries.entrySet()) {
                zip.putNextEntry(new ZipEntry(value.getKey()));
                zip.write(value.getValue());
                zip.closeEntry();
            }
        }
        return archive;
    }
}
