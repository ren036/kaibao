package com.ren036.kaibao;

import android.app.Activity;
import android.app.ActivityManager;
import android.content.ClipData;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.AtomicFile;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;
import java.util.regex.Pattern;

@CapacitorPlugin(name = "KaibaoFiles")
public final class KaibaoFiles extends Plugin {
    private static final String PREFIX = "Application Support/Kaibao/objects";
    private static final Pattern ID = Pattern.compile("\\d{1,10}(-\\d{1,10}){3}(\\.(mp4|m4v|webm|mov|mp3|m4a|aac|wav|flac|ogg|opus))?");
    private static final Pattern SHARE = Pattern.compile("kaibao-\\d+(-\\d+){3}");
    private static final int STEP = 768 * 1024;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Map<String, Uri> selections = new HashMap<>();
    private volatile Stream active;
    private File objects, shares;
    private AtomicFile catalog;
    private ActivityManager manager;
    private VideoDialog video;

    @Override public void load() {
        File root = new File(getContext().getFilesDir(), "Kaibao");
        objects = new File(root, "objects");
        catalog = new AtomicFile(new File(root, "catalog.json"));
        shares = new File(getContext().getCacheDir(), "shares");
        manager = getContext().getSystemService(ActivityManager.class);
    }

    @Override protected void handleOnDestroy() {
        if (video != null) video.dismiss();
        Stream job = active;
        if (job != null) job.cancelled = true;
        io.shutdown();
    }

    @Override protected void handleOnPause() {
        if (video != null) video.pause();
    }

    @PluginMethod public void playVideo(PluginCall call) {
        JSONArray items = call.getArray("items");
        int index = call.getInt("index", -1);
        if (items == null || index < 0 || index >= items.length()) {
            call.reject("无效的播放列表。");
            return;
        }
        Activity activity = getActivity();
        activity.runOnUiThread(() -> {
            if (video != null || activity.isFinishing() || activity.isDestroyed()) {
                call.reject("无法打开播放器。");
                return;
            }
            try {
                video = new VideoDialog(activity, objects, items, index, call.getBoolean("autoplay", true),
                    event -> notifyListeners("videoProgress", event));
                video.setOnDismissListener(dialog -> {
                    video = null;
                    call.resolve();
                });
                video.show();
            } catch (RuntimeException error) {
                if (video != null) video.dismiss();
                video = null;
                call.reject("无法打开视频，请检查文件或用其他应用打开。");
            }
        });
    }

    private interface Task { JSObject run() throws Exception; }

    private void perform(PluginCall call, Task task) {
        io.execute(() -> {
            try {
                call.resolve(task.run());
            } catch (OutOfMemoryError e) {
                call.reject("out of memory");
            } catch (Exception e) {
                String reason = e.toString();
                call.reject(reason.contains("ENOSPC") || reason.contains("No space") || reason.contains("disk full")
                    ? "本机存储空间不足，请先释放空间。"
                    : "无法访问文件，请检查文件权限和可用空间。");
            }
        });
    }

    private static void ensureDir(File dir) throws IOException {
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException();
    }

    private File object(String path) throws IOException {
        if (path == null || !path.startsWith(PREFIX + "/")) throw new IOException();
        String id = path.substring(PREFIX.length() + 1);
        if (!ID.matcher(id).matches()) throw new IOException();
        return new File(objects, id);
    }

    private File shareDir(String name) throws IOException {
        if (name == null || !SHARE.matcher(name).matches()) throw new IOException();
        return new File(shares, name);
    }

    private File target(String directory, String path) throws IOException {
        if ("DATA".equals(directory)) return object(path);
        if (!"CACHE".equals(directory) || path == null) throw new IOException();
        int cut = path.indexOf('/');
        if (cut < 1) throw new IOException();
        String name = path.substring(cut + 1);
        if (name.isEmpty() || name.equals(".") || name.equals("..") || name.contains("/") ||
            name.contains("\\") || name.contains("\0")) throw new IOException();
        return new File(shareDir(path.substring(0, cut)), name);
    }

    private static void clearShare(File folder) {
        File[] entries = folder.listFiles();
        if (entries != null) for (File f : entries) if (f.isFile()) f.delete();
        folder.delete();
    }

    private void expireShares() {
        File[] dirs = shares.listFiles();
        long limit = System.currentTimeMillis() - 24 * 60 * 60 * 1000L;
        if (dirs != null) for (File dir : dirs) {
            if (SHARE.matcher(dir.getName()).matches() && dir.lastModified() < limit) clearShare(dir);
        }
    }

    @PluginMethod public void catalog(PluginCall call) {
        perform(call, () -> {
            ensureDir(objects);
            expireShares();
            try {
                return new JSObject().put("data", new String(catalog.readFully(), StandardCharsets.UTF_8));
            } catch (FileNotFoundException missing) {
                if (catalog.getBaseFile().exists() || new File(catalog.getBaseFile() + ".bak").exists()) throw missing;
                return new JSObject();
            }
        });
    }

    @PluginMethod public void commit(PluginCall call) {
        perform(call, () -> {
            byte[] data = call.getString("data").getBytes(StandardCharsets.UTF_8);
            FileOutputStream out = catalog.startWrite();
            try {
                out.write(data);
                out.getFD().sync();
                catalog.finishWrite(out);
            } catch (IOException e) {
                catalog.failWrite(out);
                throw e;
            }
            return new JSObject();
        });
    }

    @PluginMethod public void readdir(PluginCall call) {
        perform(call, () -> {
            JSONArray files = new JSONArray();
            String[] names = objects.list();
            if (names == null) throw new IOException();
            for (String name : names) if (ID.matcher(name).matches()) files.put(new JSObject().put("name", name));
            return new JSObject().put("files", files);
        });
    }

    @PluginMethod public void readFile(PluginCall call) {
        perform(call, () -> {
            long offset = call.getData().getLong("offset");
            int length = call.getData().getInt("length");
            if (offset < 0 || length < 0 || length > STEP) throw new IOException();
            byte[] bytes = new byte[length];
            try (RandomAccessFile in = new RandomAccessFile(object(call.getString("path")), "r")) {
                in.seek(offset);
                in.readFully(bytes);
            }
            return new JSObject().put("data", Base64.encodeToString(bytes, Base64.NO_WRAP));
        });
    }

    private static JSObject uri(File file) throws IOException {
        if (!file.isFile()) throw new IOException();
        return new JSObject().put("uri", Uri.fromFile(file).toString()).put("size", file.length());
    }

    @PluginMethod public void stat(PluginCall call) {
        perform(call, () -> uri(object(call.getString("path"))));
    }

    @PluginMethod public void getUri(PluginCall call) { stat(call); }

    @PluginMethod public void openWith(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            try {
                File staged = target("CACHE", call.getString("path"));
                if (!staged.isFile()) throw new IOException();
                Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", staged);
                String type = getContext().getContentResolver().getType(uri);
                Intent view = new Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, type == null ? "application/octet-stream" : type)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                view.setClipData(ClipData.newRawUri(staged.getName(), uri));
                getActivity().startActivity(Intent.createChooser(view, "用其他应用打开"));
                call.resolve(new JSObject().put("available", true));
            } catch (ActivityNotFoundException e) {
                call.resolve(new JSObject().put("available", false));
            } catch (IOException | IllegalArgumentException | SecurityException e) {
                call.reject("无法打开这个文件，请尝试分享或保存到设备。");
            }
        });
    }

    @PluginMethod public void deleteFile(PluginCall call) {
        perform(call, () -> {
            File file = object(call.getString("path"));
            if (file.exists() && !file.delete()) throw new IOException();
            return new JSObject();
        });
    }

    @PluginMethod public void mkdir(PluginCall call) {
        perform(call, () -> {
            expireShares();
            ensureDir(shareDir(call.getString("path")));
            return new JSObject();
        });
    }

    @PluginMethod public void rmdir(PluginCall call) {
        perform(call, () -> {
            clearShare(shareDir(call.getString("path")));
            return new JSObject();
        });
    }

    private void write(PluginCall call, boolean append) {
        perform(call, () -> {
            File file = target(call.getString("directory"), call.getString("path"));
            String data = call.getString("data");
            if (data.length() > STEP * 4 / 3 || (append ? !file.isFile() : !file.createNewFile())) throw new IOException();
            try (FileOutputStream out = new FileOutputStream(file, append)) {
                out.write(Base64.decode(data, Base64.DEFAULT));
            }
            return uri(file);
        });
    }

    @PluginMethod public void writeFile(PluginCall call) { write(call, false); }
    @PluginMethod public void appendFile(PluginCall call) { write(call, true); }

    // Only the system picker grants access. JS receives opaque one-use IDs,
    // never permission to resolve arbitrary content:// or filesystem paths.
    @PluginMethod public void pickFiles(PluginCall call) {
        Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        startActivityForResult(call, picker, "picked");
    }

    @ActivityCallback private void picked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        perform(call, () -> {
            selections.clear();
            Set<Uri> sources = new LinkedHashSet<>();
            Intent data = result.getData();
            if (result.getResultCode() == Activity.RESULT_OK && data != null) {
                ClipData clip = data.getClipData();
                if (clip != null) {
                    for (int i = 0; i < clip.getItemCount(); i++) sources.add(clip.getItemAt(i).getUri());
                } else sources.add(data.getData());
            }
            JSONArray files = new JSONArray();
            String[] fields = {OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
            for (Uri source : sources) {
                if (source == null || !ContentResolver.SCHEME_CONTENT.equals(source.getScheme())) throw new IOException();
                String key = UUID.randomUUID().toString();
                String name = null;
                long size = -1;
                try (Cursor c = getContext().getContentResolver().query(source, fields, null, null, null)) {
                    if (c != null && c.moveToFirst()) {
                        int n = c.getColumnIndex(fields[0]), s = c.getColumnIndex(fields[1]);
                        if (n >= 0) name = c.getString(n);
                        if (s >= 0 && !c.isNull(s)) size = c.getLong(s);
                    }
                }
                if (name == null || name.isEmpty() || name.equals(".") || name.equals("..")) name = "文件";
                name = name.replaceAll("[/\\\\\\p{Cntrl}]", "_");
                selections.put(key, source);
                files.put(new JSObject().put("name", name).put("uri", key).put("size", size < 0 ? JSONObject.NULL : size));
            }
            return new JSObject().put("files", files);
        });
    }

    @PluginMethod public void copy(PluginCall call) {
        perform(call, () -> {
            String from = call.getString("from");
            File file = target(call.getString("toDirectory"), call.getString("to"));
            Uri selected = selections.remove(from);
            try (InputStream in = selected == null ? new FileInputStream(object(from))
                    : getContext().getContentResolver().openInputStream(selected)) {
                if (in == null || !file.createNewFile()) throw new IOException();
                try (FileOutputStream out = new FileOutputStream(file)) {
                    byte[] buffer = new byte[128 * 1024];
                    for (int n; (n = in.read(buffer)) != -1;) out.write(buffer, 0, n);
                }
            }
            return uri(file);
        });
    }

    @PluginMethod public synchronized void extract(PluginCall call) {
        String token = call.getString("token"), request = call.getString("request");
        if (active != null || token == null || request == null) {
            call.reject("解压任务无效或正在运行。");
            return;
        }
        ActivityManager.MemoryInfo info = new ActivityManager.MemoryInfo();
        Stream job = new Stream(token, (done, total) -> {
            manager.getMemoryInfo(info);
            if (info.lowMemory) return -2;
            notifyListeners("extractionProgress", new JSObject().put("token", token).put("done", done).put("total", total));
            return objects.getUsableSpace();
        });
        active = job;
        perform(call, () -> {
            try {
                return new JSObject().put("data", job.run(objects, request));
            } finally {
                active = null;
            }
        });
    }

    @PluginMethod public void stopExtraction(PluginCall call) {
        Stream job = active;
        if (job != null && job.token.equals(call.getString("token"))) job.cancelled = true;
        call.resolve();
    }
}
