package com.scriptarr.raven.downloader;

import com.scriptarr.raven.library.SourcePageValidator;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.util.List;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Flow;

/** Cap even chunked responses before materializing a page, preserving the HTTP exchange deadline. */
public final class PageBodySubscriber implements HttpResponse.BodySubscriber<byte[]> {
    private final HttpResponse.BodySubscriber<byte[]> body = HttpResponse.BodySubscribers.ofByteArray();
    private Flow.Subscription subscription;
    private long remaining;

    PageBodySubscriber() { this(SourcePageValidator.MAX_BYTES); }

    /** Bound the complete exchange for discovery documents as well as images. */
    public PageBodySubscriber(long limit) { remaining = limit; }

    @Override public CompletionStage<byte[]> getBody() { return body.getBody(); }
    @Override public void onSubscribe(Flow.Subscription incoming) {
        subscription = incoming;
        body.onSubscribe(incoming);
    }
    @Override public void onNext(List<ByteBuffer> chunks) {
        for (ByteBuffer chunk : chunks) {
            remaining -= chunk.remaining();
            if (remaining < 0) {
                subscription.cancel();
                body.onError(new SourceImageDataException("", 0));
                return;
            }
        }
        body.onNext(chunks);
    }
    @Override public void onError(Throwable failure) { body.onError(failure); }
    @Override public void onComplete() { body.onComplete(); }
}
