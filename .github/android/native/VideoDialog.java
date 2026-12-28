package com.ren036.kaibao;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Dialog;
import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.widget.*;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.media3.common.*;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.ui.AspectRatioFrameLayout;
import androidx.media3.ui.PlayerView;
import com.getcapacitor.JSObject;

import org.json.JSONArray;
import org.json.JSONObject;
import java.io.File;
import java.util.function.Consumer;
import java.util.regex.Pattern;

@UnstableApi
final class VideoDialog extends Dialog implements Player.Listener {
    private static final Pattern VIDEO = Pattern.compile("[0-9]{1,10}(-[0-9]{1,10}){3}(\\.(mp4|m4v|webm|mov))?");
    private final Activity activity;
    private final int originalOrientation;
    private final File objects;
    private final JSONArray items;
    private final Consumer<JSObject> progress;
    private final long[] positions;
    private int index;
    private boolean autoplay;
    private ExoPlayer player;
    private PlayerView screen;
    private TextView title;
    private AlertDialog list;

    VideoDialog(Activity activity, File objects, JSONArray items, int index, boolean autoplay,
                Consumer<JSObject> progress) {
        super(activity, android.R.style.Theme_Material_NoActionBar_Fullscreen);
        this.activity = activity;
        originalOrientation = activity.getRequestedOrientation();
        this.objects = objects;
        this.items = items;
        this.index = index;
        this.autoplay = autoplay;
        this.progress = progress;
        positions = new long[items.length()];
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            if (item == null || !VIDEO.matcher(item.optString("file")).matches()) {
                throw new IllegalArgumentException("Invalid video ID");
            }
            positions[i] = Math.max(0, Math.round(item.optDouble("start", 0) * 1000));
        }
    }

    private TextView label(String text) {
        TextView view = new TextView(getContext());
        view.setText(text);
        view.setSingleLine();
        view.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        view.setGravity(Gravity.CENTER);
        view.setTextSize(16);
        view.setTextColor(Color.WHITE);
        return view;
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        Window window = getWindow();
        WindowCompat.setDecorFitsSystemWindows(window, false);
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
        bars.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        bars.hide(WindowInsetsCompat.Type.systemBars());

        FrameLayout root = new FrameLayout(getContext());
        root.setBackgroundColor(Color.BLACK);
        screen = new PlayerView(getContext());
        root.addView(screen);
        screen.setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING);
        screen.setShowNextButton(false);
        screen.setShowPreviousButton(false);
        screen.setFullscreenButtonClickListener(ignored -> {
            boolean landscape = getContext().getResources().getConfiguration().orientation == Configuration.ORIENTATION_LANDSCAPE;
            activity.setRequestedOrientation(landscape ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT
                                                       : ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
        });
        int height = Math.round(52 * getContext().getResources().getDisplayMetrics().density);
        LinearLayout top = new LinearLayout(getContext());
        top.setBackgroundColor(0x77000000);
        TextView back = label("返回");
        back.setOnClickListener(v -> dismiss());
        top.addView(back, height, height);
        title = label("");
        top.addView(title, new LinearLayout.LayoutParams(0, height, 1));
        TextView zoom = label("铺满");
        zoom.setOnClickListener(v -> {
            boolean fill = screen.getResizeMode() == AspectRatioFrameLayout.RESIZE_MODE_FIT;
            screen.setResizeMode(fill ? AspectRatioFrameLayout.RESIZE_MODE_ZOOM : AspectRatioFrameLayout.RESIZE_MODE_FIT);
            zoom.setText(fill ? "适应" : "铺满");
        });
        top.addView(zoom, height, height);
        TextView queue = label("选集");
        queue.setOnClickListener(v -> showPlaylist());
        if (items.length() > 1) top.addView(queue, height, height);
        root.addView(top, -1, height);
        screen.setControllerVisibilityListener((PlayerView.ControllerVisibilityListener) top::setVisibility);
        setContentView(root);

        player = new ExoPlayer.Builder(getContext()).build();
        player.setAudioAttributes(AudioAttributes.DEFAULT, true);
        player.setHandleAudioBecomingNoisy(true);
        screen.setPlayer(player);
        player.addListener(this);
        play(index);
    }

    private void play(int next) {
        index = next;
        JSONObject item = items.optJSONObject(index);
        title.setText(item.optString("title"));
        screen.setCustomErrorMessage(null);
        File file = new File(objects, item.optString("file"));
        // Only a validated private object can become a media source, never a title or URL.
        player.setMediaItem(MediaItem.fromUri(Uri.fromFile(file)), positions[index]);
        player.prepare();
        player.play();
    }

    private void showPlaylist() {
        String[] names = new String[items.length()];
        for (int i = 0; i < names.length; i++) names[i] = items.optJSONObject(i).optString("title");
        list = new AlertDialog.Builder(getContext()).setTitle("同目录视频")
            .setSingleChoiceItems(names, index, (dialog, next) -> {
                dialog.dismiss();
                save();
                play(next);
            })
            .setNeutralButton(autoplay ? "关闭连播" : "开启连播", (dialog, which) -> {
                autoplay = !autoplay;
                save();
            })
            .setNegativeButton("关闭", null).show();
    }

    private void save() {
        if (player == null) return;
        long duration = player.getDuration();
        long time = player.getCurrentPosition();
        if (duration > 0) {
            positions[index] = duration - time <= Math.min(5000, duration / 20) ? 0 : time;
        }
        progress.accept(new JSObject().put("index", index).put("time", time / 1000.0)
            .put("duration", duration / 1000.0).put("autoplay", autoplay));
    }

    private final Runnable checkpoint = new Runnable() {
        @Override public void run() {
            if (player == null || !player.isPlaying()) return;
            save();
            screen.postDelayed(this, 5000);
        }
    };

    @Override public void onIsPlayingChanged(boolean playing) {
        screen.setKeepScreenOn(playing);
        screen.removeCallbacks(checkpoint);
        if (playing) screen.postDelayed(checkpoint, 5000);
        else save();
    }

    @Override public void onPlaybackStateChanged(int state) {
        if (state != Player.STATE_ENDED) return;
        save();
        if (autoplay && index + 1 < items.length()) play(index + 1);
    }

    @Override public void onPlayerError(PlaybackException error) {
        screen.setCustomErrorMessage("无法播放此视频，请返回文件列表，点「···」用其他应用打开。");
        screen.showController();
    }

    void pause() {
        if (player != null) player.pause();
    }

    @Override protected void onStop() {
        if (list != null) list.dismiss();
        if (player != null) {
            save();
            screen.removeCallbacks(checkpoint);
            player.removeListener(this);
            screen.setPlayer(null);
            player.release();
            player = null;
        }
        if (activity.getRequestedOrientation() != originalOrientation) {
            activity.setRequestedOrientation(originalOrientation);
        }
        super.onStop();
    }
}
