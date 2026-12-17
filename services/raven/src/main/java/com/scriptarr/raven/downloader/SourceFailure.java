package com.scriptarr.raven.downloader;

import java.net.ConnectException;
import java.net.NoRouteToHostException;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.net.http.HttpTimeoutException;

/** Bounded source diagnostics without confusing transport failure with absent chapters. */
final class SourceFailure extends RuntimeException {
    private final String code;

    /** @param code stable classification @param message bounded explanation @param cause original failure */
    SourceFailure(String code, String message, Throwable cause) {
        super(message == null ? "Source lookup failed." : message.substring(0, Math.min(240, message.length())), cause);
        this.code = code;
    }

    /** @return stable diagnostic classification */
    String code() { return code; }

    /** @param error failure chain @return network classification or a source-specific failure */
    static String classify(Throwable error) {
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            if (cause instanceof SourceImageDataException) return "source_invalid_image";
            if (cause instanceof SourceFailure failure) return failure.code();
            if (cause instanceof UnknownHostException) return "network_dns";
            if (cause instanceof ConnectException || cause instanceof NoRouteToHostException) return "network_connection";
            if (cause instanceof SocketTimeoutException || cause instanceof HttpTimeoutException) return "network_timeout";
            if (cause instanceof org.jsoup.HttpStatusException status) return "source_http_" + status.getStatusCode();
        }
        return "source_lookup_failed";
    }

    /** @param error failure chain @return whether connectivity should be independently checked */
    static boolean network(Throwable error) { return classify(error).startsWith("network_"); }
}
