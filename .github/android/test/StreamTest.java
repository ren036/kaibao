package com.ren036.kaibao;

import java.io.*;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.zip.*;

// Run the same JNI entry point and callback on the build host, without a WebView.
public final class StreamTest {
    private static final String INPUT = "1-2-3-4";
    private static final String REQUEST = "{\"ids\":[\"" + INPUT + "\"],\"format\":\"ZIP\",\"split\":\"\",\"name\":\"视频\",\"password\":\"\"}";
    private static final long SPACE = 16L << 30;

    public static void main(String[] args) throws Exception {
        File dir = Files.createTempDirectory("kaibao-jni").toFile();
        try {
            byte[] block = new byte[1024 * 1024];
            int count = 200;
            long size = (long) block.length * count;
            CRC32 crc = new CRC32();
            for (int i = 0; i < count; i++) crc.update(block);
            try (ZipOutputStream out = new ZipOutputStream(new FileOutputStream(new File(dir, INPUT)))) {
                ZipEntry entry = new ZipEntry("目录/测试🎬.mp4");
                entry.setMethod(ZipEntry.STORED);
                entry.setSize(size);
                entry.setCrc(crc.getValue());
                out.putNextEntry(entry);
                for (int i = 0; i < count; i++) out.write(block);
            }
            for (String error : new String[]{"Memory", "Storage", "Cancel"}) {
                Stream stop = new Stream("test", (done, total) -> switch (error) {
                    case "Memory" -> -2;
                    case "Storage" -> 1024;
                    default -> done > 0 ? -1 : SPACE;
                });
                String result = stop.run(dir, REQUEST);
                if (!result.contains("\"error\":\"" + error + "\"") || dir.list().length != 1)
                    throw new AssertionError(result);
            }
            long[] completed = {0};
            Stream job = new Stream("test", (done, total) -> {
                if (done < completed[0] || done > total) throw new AssertionError("Bad progress");
                completed[0] = done;
                return SPACE;
            });
            String result = job.run(dir, REQUEST);
            if (!result.contains("目录/测试🎬.mp4") || completed[0] != size || dir.list().length != 2 ||
                Arrays.stream(dir.listFiles()).noneMatch(f -> f.getName().endsWith(".mp4") && f.length() == size))
                throw new AssertionError(result);
            System.out.println("JNI: 200 MiB ZIP, UTF-8, progress, memory, disk space, cancellation and rollback OK");
        } finally {
            for (File file : dir.listFiles()) Files.delete(file.toPath());
            Files.delete(dir.toPath());
        }
    }
}
