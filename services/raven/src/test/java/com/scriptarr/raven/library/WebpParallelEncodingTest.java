package com.scriptarr.raven.library;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import java.awt.image.BufferedImage;
import javax.imageio.ImageIO;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import static org.junit.jupiter.api.Assertions.*;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

/** Actual bounded WebP encoding must preserve page order and output across chapter lanes. */
class WebpParallelEncodingTest {
    /** @param root isolated archives and worker scratch @throws Exception when encoding or validation fails */
    @Test void parallelChapterOutputMatchesSequentialAndRetainsSources(@TempDir Path root) throws Exception {
        assumeTrue(new WebpChapterEncoder().selfTest(root.resolve("probe")), "Native WebP tools are required.");
        List<Path> pages = new ArrayList<>();
        String samples = System.getenv("SCRIPTARR_WEBP_BENCHMARK_SAMPLES");
        if (samples != null) {
            try (var stream = Files.list(Path.of(samples))) { pages.addAll(stream.filter(Files::isRegularFile).sorted().toList()); }
        } else {
            for (int[] size : List.of(new int[]{257, 513}, new int[]{33, 16400}, new int[]{16400, 17})) {
                Path page = root.resolve("source-" + pages.size() + ".png");
                BufferedImage image = new BufferedImage(size[0], size[1], BufferedImage.TYPE_INT_RGB);
                for (int y = 0; y < size[1]; y++) for (int x = 0; x < size[0]; x++) image.setRGB(x, y, (x * 7 + y * 31) & 0xffffff);
                ImageIO.write(image, "PNG", page.toFile()); pages.add(page);
            }
        }
        assertFalse(pages.isEmpty());
        Path archive = root.resolve("chapter.cbz"); List<String> names = new ArrayList<>();
        try (ZipOutputStream zip = new ZipOutputStream(Files.newOutputStream(archive))) {
            for (int i = 0; i < pages.size(); i++) {
                String name = String.format("%04d.png", i); names.add(name);
                zip.putNextEntry(new ZipEntry(name)); Files.copy(pages.get(i), zip); zip.closeEntry();
            }
        }
        String sourceHash = WebpChapterEncoder.sha256(archive);
        var json = new ObjectMapper(); var spec = json.valueToTree(Map.of("profile", RemoteChapterProcessor.PROFILE,
            "input", Map.of("sourcePageCount", names.size(), "entries", names,
                "sourceFingerprint", Map.of("sha256", sourceHash, "size", Files.size(archive)))));
        List<com.fasterxml.jackson.databind.JsonNode> baseline = new ArrayList<>();
        long sequentialStart = System.nanoTime();
        for (int i = 0; i < 2; i++) {
            Path output = root.resolve("sequential-" + i);
            new WebpChapterEncoder().encode(archive, spec, output, count -> {});
            baseline.add(json.readTree(output.resolve("bundle.json").toFile()));
        }
        long sequentialNanos = System.nanoTime() - sequentialStart;
        var lanes = Executors.newFixedThreadPool(2); long parallelStart = System.nanoTime();
        try {
            var jobs = new ArrayList<java.util.concurrent.Future<com.fasterxml.jackson.databind.JsonNode>>();
            for (int i = 0; i < 2; i++) {
                final Path output = root.resolve("parallel-" + i);
                jobs.add(lanes.submit(() -> { new WebpChapterEncoder().encode(archive, spec, output, count -> {}); return json.readTree(output.resolve("bundle.json").toFile()); }));
            }
            for (int i = 0; i < 2; i++) assertEquals(baseline.get(i), jobs.get(i).get(120, TimeUnit.SECONDS));
        } finally { lanes.shutdownNow(); assertTrue(lanes.awaitTermination(10, TimeUnit.SECONDS)); }
        assertEquals(sourceHash, WebpChapterEncoder.sha256(archive));
        System.out.println("WebP benchmark: " + json.writeValueAsString(Map.of("logicalPagesPerChapter", pages.size(),
            "chapters", 2, "sequentialSeconds", sequentialNanos / 1e9, "parallelSeconds", (System.nanoTime() - parallelStart) / 1e9,
            "sameOutput", true, "sourcePreserved", true)));
    }
}
