package com.ren036.kaibao;

import java.io.File;
import java.nio.charset.StandardCharsets;

// One synchronous JNI call on the plugin's worker thread. Cancellation does
// not queue behind extraction. The Rust job owns all partial outputs.
final class Stream {
    static { System.loadLibrary("kaibao"); }

    interface Progress { long tick(long done, long total); }
    private final Progress progress;
    final String token;
    volatile boolean cancelled;

    Stream(String token, Progress progress) {
        this.token = token;
        this.progress = progress;
    }

    private long tick(long done, long total) {
        return cancelled ? -1 : progress.tick(done, total);
    }

    private native byte[] extract(byte[] root, byte[] json);

    String run(File root, String request) {
        byte[] result = extract(root.getAbsolutePath().getBytes(StandardCharsets.UTF_8),
                                request.getBytes(StandardCharsets.UTF_8));
        if (result == null) throw new OutOfMemoryError();
        return new String(result, StandardCharsets.UTF_8);
    }
}
