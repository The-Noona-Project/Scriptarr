package com.scriptarr.raven.downloader;

import com.scriptarr.raven.library.SourcePageValidator;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.util.List;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Flow;

/** Cap even chunked responses before materializing a page, preserving the HTTP exchange deadline. */
final class PageBodySubscriber implements HttpResponse.BodySubscriber<byte[]> {
    private final HttpResponse.BodySubscriber<byte[]> body = HttpResponse.BodySubscribers.ofByteArray();
    private Flow.Subscription subscription;
    private long remaining = SourcePageValidator.MAX_BYTES;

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
