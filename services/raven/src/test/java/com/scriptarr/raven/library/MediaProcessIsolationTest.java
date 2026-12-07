package com.scriptarr.raven.library;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;
import static org.junit.jupiter.api.Assertions.*;

/** Real subprocess cancellation must remain local to its owning chapter lane. */
class MediaProcessIsolationTest {
    /** Interrupt one live media process while the other finishes successfully. */
    @Test void cancellingOneLaneDoesNotKillTheOther(@TempDir Path root) throws Exception {
        AtomicReference<Throwable> firstError = new AtomicReference<>(), secondError = new AtomicReference<>();
        Thread first = lane(root.resolve("one"), firstError), second = lane(root.resolve("two"), secondError);
        first.start(); second.start();
        try {
            assertTimeoutPreemptively(Duration.ofSeconds(15), () -> {
                while (!Files.exists(root.resolve("one.started")) || !Files.exists(root.resolve("two.started"))) Thread.sleep(10);
            });
            first.interrupt(); first.join(10000);
            assertFalse(first.isAlive()); assertInstanceOf(InterruptedException.class, firstError.get());
            assertTrue(second.isAlive(), "An unrelated chapter's process must survive cancellation.");
            Files.writeString(root.resolve("two.release"), "finish"); second.join(10000);
            assertFalse(second.isAlive()); assertNull(secondError.get());
        } finally { first.interrupt(); second.interrupt(); first.join(10000); second.join(10000); }
    }

    /** @param marker private synchronization file prefix @param failure captured process outcome @return independent chapter execution thread */
    private static Thread lane(Path marker, AtomicReference<Throwable> failure) {
        return new Thread(() -> {
            try { MediaProcess.run(List.of(Path.of(System.getProperty("java.home"), "bin", "java").toString(), "-cp",
                Path.of(Child.class.getProtectionDomain().getCodeSource().getLocation().toURI()).toString(), Child.class.getName(), marker.toString()), false); }
            catch (Throwable error) { failure.set(error); }
        });
    }

    /** Isolated child whose lifetime is controlled by private test files. */
    public static final class Child {
        /** @param args exact private marker prefix @throws Exception when synchronization fails */
        public static void main(String[] args) throws Exception {
            Files.writeString(Path.of(args[0] + ".started"), "ready");
            while (!Files.exists(Path.of(args[0] + ".release"))) Thread.sleep(10);
        }
    }
}
