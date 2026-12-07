package com.aguenatv.app;

import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.net.ConnectivityManager;
import android.net.NetworkInfo;
import android.net.Uri;
import android.os.Build;
import android.view.View;
import android.view.ViewParent;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.ViewGroup;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.WebViewListener;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.PushbackInputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Date;
import java.util.HashMap;
import java.util.IdentityHashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private static final String DEFAULT_SERVER_URL = "http://163.176.207.140";
    private SwipeRefreshLayout swipeRefreshLayout;

    private boolean isCutoutFullscreenActive = false;
    private boolean lastAppliedFullscreen = false;
    private volatile boolean pullToRefreshBlockedByJs = false;

    private static final int SYSTEM_BAR_COLOR_DARK = Color.parseColor("#0b0c10");

    // Servidor HTTP local em 127.0.0.1 para streaming de vídeo local com suporte real a HTTP 206 Range / Seek
    private ServerSocket localVideoServerSocket;
    private int localVideoServerPort = 0;
    private final ExecutorService videoServerExecutor = Executors.newCachedThreadPool();

    // Controle estrito de sessão única para proxy nativo de TV Ao Vivo (/_native_live_proxy_)
    private static final Pattern M3U8_URI_ATTR_PATTERN = Pattern.compile("URI=\"([^\"]+)\"");
    private final Object liveProxyLock = new Object();
    private volatile String activeLiveProxySid = null;
    private final Set<HttpURLConnection> activeLiveConnections =
        Collections.newSetFromMap(new IdentityHashMap<>());
    private final Set<String> supersededLiveSids = new java.util.LinkedHashSet<>();
    private final Map<String, String> pinnedLiveRedirects = new HashMap<>();
    private final Map<String, String> pinnedLiveCookies = new HashMap<>();

    private void disconnectAllAsync(List<HttpURLConnection> toClose) {
        if (toClose == null || toClose.isEmpty()) return;
        videoServerExecutor.execute(() -> {
            for (HttpURLConnection conn : toClose) {
                try {
                    conn.disconnect();
                } catch (Exception ignored) {}
            }
        });
    }

    private boolean switchOrEnsureLiveSession(String sid) {
        String normalizedSid = (sid != null && !sid.trim().isEmpty()) ? sid.trim() : "default";
        List<HttpURLConnection> toClose = null;
        synchronized (liveProxyLock) {
            if (supersededLiveSids.contains(normalizedSid)) {
                return false;
            }
            if (activeLiveProxySid != null && !activeLiveProxySid.equals(normalizedSid)) {
                toClose = new ArrayList<>(activeLiveConnections);
                activeLiveConnections.clear();
                supersededLiveSids.add(activeLiveProxySid);
                if (supersededLiveSids.size() > 50) {
                    Iterator<String> it = supersededLiveSids.iterator();
                    if (it.hasNext()) {
                        it.next();
                        it.remove();
                    }
                }
                pinnedLiveRedirects.clear();
                pinnedLiveCookies.clear();
            }
            activeLiveProxySid = normalizedSid;
        }
        disconnectAllAsync(toClose);
        return true;
    }

    private boolean registerLiveConnection(String sid, HttpURLConnection conn) {
        String normalizedSid = (sid != null && !sid.trim().isEmpty()) ? sid.trim() : "default";
        synchronized (liveProxyLock) {
            if (activeLiveProxySid != null && !activeLiveProxySid.equals(normalizedSid)) {
                return false;
            }
            activeLiveProxySid = normalizedSid;
            activeLiveConnections.add(conn);
            return true;
        }
    }

    private void unregisterLiveConnection(HttpURLConnection conn) {
        if (conn == null) return;
        synchronized (liveProxyLock) {
            activeLiveConnections.remove(conn);
        }
    }

    private void stopLiveProxyInternal(String targetSid) {
        String cleanSid = targetSid != null ? targetSid.trim() : "";
        List<HttpURLConnection> toClose = null;
        synchronized (liveProxyLock) {
            if (!cleanSid.isEmpty() && activeLiveProxySid != null && !activeLiveProxySid.equals(cleanSid)) {
                supersededLiveSids.add(cleanSid);
                return;
            }
            toClose = new ArrayList<>(activeLiveConnections);
            activeLiveConnections.clear();
            pinnedLiveRedirects.clear();
            pinnedLiveCookies.clear();
            if (activeLiveProxySid != null && !activeLiveProxySid.isEmpty()) {
                supersededLiveSids.add(activeLiveProxySid);
            }
            if (cleanSid.isEmpty() || cleanSid.equals(activeLiveProxySid)) {
                activeLiveProxySid = null;
            }
        }
        disconnectAllAsync(toClose);
    }

    private synchronized void startLocalVideoServer() {
        if (localVideoServerSocket != null && !localVideoServerSocket.isClosed() && localVideoServerPort > 0) {
            return;
        }
        try {
            localVideoServerSocket = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
            localVideoServerPort = localVideoServerSocket.getLocalPort();
            videoServerExecutor.execute(() -> {
                while (localVideoServerSocket != null && !localVideoServerSocket.isClosed()) {
                    try {
                        Socket client = localVideoServerSocket.accept();
                        videoServerExecutor.execute(() -> handleLocalVideoSocket(client));
                    } catch (Exception ignored) {
                        break;
                    }
                }
            });
        } catch (Exception e) {
            e.printStackTrace();
        }
    }

    private void handleLocalVideoSocket(Socket socket) {
        try (Socket client = socket) {
            client.setSoTimeout(30000);
            client.setTcpNoDelay(true);
            InputStream in = client.getInputStream();
            OutputStream out = client.getOutputStream();

            BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8));
            String requestLine = reader.readLine();
            if (requestLine == null || requestLine.isEmpty()) return;

            String[] reqParts = requestLine.split(" ");
            if (reqParts.length < 2) return;
            String method = reqParts[0].toUpperCase(Locale.ROOT);
            String rawPath = reqParts[1];

            String rangeHeader = null;
            String line;
            while ((line = reader.readLine()) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon != -1) {
                    String hName = line.substring(0, colon).trim();
                    String hVal = line.substring(colon + 1).trim();
                    if ("Range".equalsIgnoreCase(hName)) {
                        rangeHeader = hVal;
                    }
                }
            }

            if ("OPTIONS".equals(method)) {
                String resp = "HTTP/1.1 204 No Content\r\n"
                    + "Access-Control-Allow-Origin: *\r\n"
                    + "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n"
                    + "Access-Control-Allow-Headers: *\r\n"
                    + "Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\n"
                    + "Accept-Ranges: bytes\r\n"
                    + "Connection: close\r\n\r\n";
                out.write(resp.getBytes(StandardCharsets.UTF_8));
                out.flush();
                return;
            }

            int qIdx = rawPath.indexOf('?');
            String cleanPath = qIdx != -1 ? rawPath.substring(0, qIdx) : rawPath;
            String fileName = cleanPath.substring(cleanPath.lastIndexOf('/') + 1);
            try {
                fileName = java.net.URLDecoder.decode(fileName, "UTF-8");
            } catch (Exception ignored) {}

            File videosDir = new File(getFilesDir(), "videos");
            File videoFile = new File(videosDir, fileName);
            if (!videoFile.exists()) {
                int dot = fileName.lastIndexOf('.');
                String base = dot != -1 ? fileName.substring(0, dot) : fileName;
                File[] candidates = videosDir.listFiles((dir, fName) ->
                    fName.startsWith(base) && !fName.endsWith(".tmp") && !fName.endsWith(".json")
                );
                if (candidates != null && candidates.length > 0) {
                    videoFile = candidates[0];
                }
            }

            if (!videoFile.exists() || !videoFile.isFile() || videoFile.length() <= 0) {
                String notFound = "HTTP/1.1 404 Not Found\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n";
                out.write(notFound.getBytes(StandardCharsets.UTF_8));
                out.flush();
                return;
            }

            long fileLength = videoFile.length();
            String mimeType = "video/mp4";
            String lowerName = videoFile.getName().toLowerCase(Locale.ROOT);
            if (lowerName.endsWith(".webm")) {
                mimeType = "video/webm";
            } else if (lowerName.endsWith(".mkv")) {
                mimeType = "video/x-matroska";
            }

            long start = 0;
            long end = fileLength - 1;
            boolean isRange = false;

            if (rangeHeader != null && rangeHeader.startsWith("bytes=")) {
                String rangeVal = rangeHeader.substring(6).trim();
                int comma = rangeVal.indexOf(',');
                if (comma != -1) {
                    rangeVal = rangeVal.substring(0, comma).trim();
                }
                int dash = rangeVal.indexOf('-');
                if (dash != -1) {
                    String startStr = rangeVal.substring(0, dash).trim();
                    String endStr = rangeVal.substring(dash + 1).trim();
                    try {
                        if (!startStr.isEmpty() && !endStr.isEmpty()) {
                            start = Long.parseLong(startStr);
                            end = Long.parseLong(endStr);
                            isRange = true;
                        } else if (!startStr.isEmpty()) {
                            start = Long.parseLong(startStr);
                            end = fileLength - 1;
                            isRange = true;
                        } else if (!endStr.isEmpty()) {
                            long suffix = Long.parseLong(endStr);
                            start = Math.max(0, fileLength - suffix);
                            end = fileLength - 1;
                            isRange = true;
                        }
                    } catch (Exception ignored) {}
                }
            }

            if (end >= fileLength) end = fileLength - 1;
            if (start < 0) start = 0;

            if (start > end || start >= fileLength) {
                String invalidRange = "HTTP/1.1 416 Range Not Satisfiable\r\n"
                    + "Content-Range: bytes */" + fileLength + "\r\n"
                    + "Access-Control-Allow-Origin: *\r\n"
                    + "Connection: close\r\n\r\n";
                out.write(invalidRange.getBytes(StandardCharsets.UTF_8));
                out.flush();
                return;
            }

            long contentLength = end - start + 1;
            StringBuilder headerSb = new StringBuilder();
            if (isRange) {
                headerSb.append("HTTP/1.1 206 Partial Content\r\n");
                headerSb.append("Content-Range: bytes ").append(start).append("-").append(end).append("/").append(fileLength).append("\r\n");
            } else {
                headerSb.append("HTTP/1.1 200 OK\r\n");
            }
            headerSb.append("Content-Type: ").append(mimeType).append("\r\n");
            headerSb.append("Content-Length: ").append(contentLength).append("\r\n");
            headerSb.append("Accept-Ranges: bytes\r\n");
            headerSb.append("Access-Control-Allow-Origin: *\r\n");
            headerSb.append("Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n");
            headerSb.append("Access-Control-Allow-Headers: *\r\n");
            headerSb.append("Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\n");
            headerSb.append("Cache-Control: no-cache\r\n");
            headerSb.append("Connection: close\r\n\r\n");

            out.write(headerSb.toString().getBytes(StandardCharsets.UTF_8));
            out.flush();

            if ("HEAD".equals(method)) {
                return;
            }

            try (RandomAccessFile raf = new RandomAccessFile(videoFile, "r")) {
                raf.seek(start);
                byte[] buffer = new byte[64 * 1024];
                long remaining = contentLength;
                while (remaining > 0) {
                    int toRead = (int) Math.min(buffer.length, remaining);
                    int read = raf.read(buffer, 0, toRead);
                    if (read == -1) break;
                    out.write(buffer, 0, read);
                    remaining -= read;
                }
                out.flush();
            }
        } catch (Exception ignored) {
            // Conexão fechada pelo player durante seek rápido é comportamento normal do HTML5 video
        }
    }

    private void reapplyFullscreenBarsOnly() {
        try {
            Window window = getWindow();
            if (window == null) return;
            View decorView = window.getDecorView();
            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decorView);
            if (controller != null) {
                controller.hide(WindowInsetsCompat.Type.systemBars());
                controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
                decorView.setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                );
            }
        } catch (Exception ignored) {}
    }

    public void applyCutoutFullscreen(boolean enable) {
        runOnUiThread(() -> {
            try {
                Window window = getWindow();
                if (window == null) return;
                View decorView = window.getDecorView();
                View contentView = findViewById(android.R.id.content);

                if (enable) {
                    if (swipeRefreshLayout != null) {
                        swipeRefreshLayout.setRefreshing(false);
                        swipeRefreshLayout.setEnabled(false);
                    }

                    // 1. Sobrepor o notch / entalhe da câmera em qualquer orientação (API 30+ ALWAYS, API 28-29 SHORT_EDGES)
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        WindowManager.LayoutParams params = window.getAttributes();
                        if (params.layoutInDisplayCutoutMode != WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS) {
                            params.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
                            window.setAttributes(params);
                        }
                    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                        WindowManager.LayoutParams params = window.getAttributes();
                        if (params.layoutInDisplayCutoutMode != WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES) {
                            params.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
                            window.setAttributes(params);
                        }
                    }

                    // 2. Zera o padding do container raiz para que a WebView cubra 100% inclusive o notch (780x360 no S23)
                    if (contentView != null) {
                        contentView.setBackgroundColor(Color.BLACK);
                        contentView.setPadding(0, 0, 0, 0);
                    }

                    if (!lastAppliedFullscreen) {
                        window.setBackgroundDrawable(new ColorDrawable(Color.BLACK));
                        decorView.setBackgroundColor(Color.BLACK);
                        try {
                            WebView wv = getBridge().getWebView();
                            if (wv != null) {
                                wv.setBackgroundColor(Color.BLACK);
                                wv.setPadding(0, 0, 0, 0);
                            }
                            if (swipeRefreshLayout != null) {
                                swipeRefreshLayout.setBackgroundColor(Color.BLACK);
                                swipeRefreshLayout.setPadding(0, 0, 0, 0);
                            }
                        } catch (Exception ignored) {}

                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                            window.setStatusBarColor(Color.TRANSPARENT);
                            window.setNavigationBarColor(Color.TRANSPARENT);
                        }
                    }

                    // 3. Oculta barras com overlay transiente ao deslizar (sem gerar layout shift)
                    reapplyFullscreenBarsOnly();
                    if (contentView != null && !lastAppliedFullscreen) {
                        ViewCompat.requestApplyInsets(contentView);
                    }
                    lastAppliedFullscreen = true;
                } else {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                        WindowManager.LayoutParams params = window.getAttributes();
                        if (params.layoutInDisplayCutoutMode != WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT) {
                            params.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT;
                            window.setAttributes(params);
                        }
                    }

                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                        window.setStatusBarColor(SYSTEM_BAR_COLOR_DARK);
                        window.setNavigationBarColor(SYSTEM_BAR_COLOR_DARK);
                    }

                    if (contentView != null) {
                        contentView.setBackgroundColor(SYSTEM_BAR_COLOR_DARK);
                    }
                    window.setBackgroundDrawable(new ColorDrawable(SYSTEM_BAR_COLOR_DARK));
                    decorView.setBackgroundColor(SYSTEM_BAR_COLOR_DARK);
                    try {
                        WebView wv = getBridge().getWebView();
                        if (wv != null) wv.setBackgroundColor(SYSTEM_BAR_COLOR_DARK);
                        if (swipeRefreshLayout != null) swipeRefreshLayout.setBackgroundColor(SYSTEM_BAR_COLOR_DARK);
                    } catch (Exception ignored) {}

                    WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decorView);
                    if (controller != null) {
                        controller.show(WindowInsetsCompat.Type.systemBars());
                        controller.setAppearanceLightStatusBars(false);
                        controller.setAppearanceLightNavigationBars(false);
                    }

                    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
                        decorView.setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
                    }

                    if (contentView != null && lastAppliedFullscreen) {
                        ViewCompat.requestApplyInsets(contentView);
                    }
                    lastAppliedFullscreen = false;

                    if (swipeRefreshLayout != null && !isTvApp() && !pullToRefreshBlockedByJs) {
                        try {
                            WebView wv = getBridge().getWebView();
                            String url = wv != null ? wv.getUrl() : null;
                            swipeRefreshLayout.setEnabled(url == null || !url.contains("/watch"));
                        } catch (Exception ignored) {}
                    }
                }
            } catch (Exception e) {
                e.printStackTrace();
            }
        });
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        if (isCutoutFullscreenActive) {
            reapplyFullscreenBarsOnly();
        }
    }

    public class AndroidBridge {
        @JavascriptInterface
        public void setCutoutFullscreen(boolean enable) {
            isCutoutFullscreenActive = enable;
            applyCutoutFullscreen(enable);
        }

        @JavascriptInterface
        public void setPullToRefreshEnabled(boolean enabled) {
            pullToRefreshBlockedByJs = !enabled;
            runOnUiThread(() -> {
                if (swipeRefreshLayout != null) {
                    if (!enabled || isCutoutFullscreenActive || isTvApp()) {
                        swipeRefreshLayout.setRefreshing(false);
                        swipeRefreshLayout.setEnabled(false);
                    } else {
                        swipeRefreshLayout.setEnabled(true);
                    }
                }
            });
        }

        @JavascriptInterface
        public boolean isNetworkConnected() {
            return MainActivity.this.isNetworkConnected();
        }

        @JavascriptInterface
        public void loadOfflinePortal() {
            try {
                WebView wv = getBridge().getWebView();
                MainActivity.this.loadOfflinePortal(wv);
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public String getOfflineDownloadsJson() {
            try {
                File videosDir = new File(getFilesDir(), "videos");
                if (!videosDir.exists()) {
                    videosDir.mkdirs();
                }

                JSONObject oldManifestObj = new JSONObject();
                File manifestFile = new File(videosDir, "downloads_manifest.json");
                if (manifestFile.exists()) {
                    try {
                        String manifestContent = readFileToString(manifestFile);
                        if (manifestContent != null && !manifestContent.trim().isEmpty()) {
                            oldManifestObj = new JSONObject(manifestContent);
                        }
                    } catch (Exception ignored) {}
                }

                // A fonte de verdade são APENAS os arquivos de vídeo físicos completos (> 0 bytes)
                JSONObject validManifestObj = new JSONObject();

                File[] files = videosDir.listFiles();
                if (files != null) {
                    for (File file : files) {
                        String name = file.getName();
                        if (name.startsWith("offline_") && !name.endsWith(".tmp") && !name.endsWith(".json")) {
                            if (file.length() <= 0) {
                                continue;
                            }
                            String withoutPrefix = name.substring("offline_".length());
                            int lastDot = withoutPrefix.lastIndexOf('.');
                            String cleanId = (lastDot != -1) ? withoutPrefix.substring(0, lastDot) : withoutPrefix;
                            String ext = (lastDot != -1) ? withoutPrefix.substring(lastDot + 1) : "mp4";

                            JSONObject item = null;

                            // 1. Tenta carregar do companion JSON individual (offline_{id}.json)
                            File companionJson = new File(videosDir, "offline_" + cleanId + ".json");
                            if (companionJson.exists()) {
                                try {
                                    String cContent = readFileToString(companionJson);
                                    if (cContent != null && !cContent.trim().isEmpty()) {
                                        item = new JSONObject(cContent);
                                    }
                                } catch (Exception ignored) {}
                            }

                            // 2. Se não encontrou, busca no manifesto anterior
                            if (item == null && oldManifestObj.has(cleanId)) {
                                try {
                                    item = oldManifestObj.getJSONObject(cleanId);
                                } catch (Exception ignored) {}
                            }

                            // 3. Se ainda não possui metadados, sintetiza com base no nome do arquivo físico
                            if (item == null) {
                                item = new JSONObject();
                                boolean isMovie = cleanId.startsWith("movie_");
                                String streamId = cleanId;
                                Integer sNum = null;
                                Integer eNum = null;

                                if (isMovie) {
                                    streamId = cleanId.replace("movie_", "");
                                    item.put("stream_type", "movie");
                                    item.put("title", "Filme " + streamId);
                                } else {
                                    item.put("stream_type", "series");
                                    String[] parts = cleanId.split("_");
                                    if (parts.length > 1) streamId = parts[1];
                                    if (parts.length > 2 && parts[2].startsWith("s")) {
                                        try { sNum = Integer.parseInt(parts[2].substring(1)); } catch (Exception ignored) {}
                                    }
                                    if (parts.length > 3 && parts[3].startsWith("e")) {
                                        try { eNum = Integer.parseInt(parts[3].substring(1)); } catch (Exception ignored) {}
                                    }
                                    String epLabel = (sNum != null && eNum != null) ? " (T" + sNum + ":E" + eNum + ")" : "";
                                    item.put("title", "Série " + streamId + epLabel);
                                    item.put("series_title", "Série " + streamId);
                                    if (sNum != null) item.put("season_num", sNum);
                                    if (eNum != null) {
                                        item.put("episode_num", eNum);
                                        item.put("episode_id", eNum);
                                    }
                                }

                                item.put("id", cleanId);
                                item.put("stream_id", streamId);
                                item.put("container_extension", ext);
                                item.put("downloaded_at", new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).format(new Date(file.lastModified())));
                            }

                            item.put("file_path", "videos/" + name);
                            item.put("file_size", file.length());
                            if (!item.has("id")) item.put("id", cleanId);

                            validManifestObj.put(cleanId, item);

                            if (!companionJson.exists()) {
                                try {
                                    writeStringToFile(companionJson, item.toString(2));
                                } catch (Exception ignored) {}
                            }
                        }
                    }
                }

                try {
                    writeStringToFile(manifestFile, validManifestObj.toString(2));
                } catch (Exception ignored) {}

                JSONArray array = new JSONArray();
                Iterator<String> keys = validManifestObj.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    array.put(validManifestObj.getJSONObject(k));
                }
                return array.toString();
            } catch (Exception e) {
                e.printStackTrace();
                return "[]";
            }
        }

        @JavascriptInterface
        public boolean saveOfflineMetadata(String id, String jsonString) {
            try {
                if (id == null || jsonString == null) return false;
                File videosDir = new File(getFilesDir(), "videos");
                if (!videosDir.exists()) videosDir.mkdirs();

                File companionJson = new File(videosDir, "offline_" + id + ".json");
                writeStringToFile(companionJson, jsonString);

                File manifestFile = new File(videosDir, "downloads_manifest.json");
                JSONObject manifestObj = new JSONObject();
                if (manifestFile.exists()) {
                    try {
                        String content = readFileToString(manifestFile);
                        if (content != null && !content.trim().isEmpty()) {
                            manifestObj = new JSONObject(content);
                        }
                    } catch (Exception ignored) {}
                }
                manifestObj.put(id, new JSONObject(jsonString));
                writeStringToFile(manifestFile, manifestObj.toString(2));

                return true;
            } catch (Exception e) {
                e.printStackTrace();
                return false;
            }
        }

        @JavascriptInterface
        public boolean deleteOfflineVideo(String id, String filePath) {
            try {
                File videosDir = new File(getFilesDir(), "videos");

                if (id != null) {
                    File cJson = new File(videosDir, "offline_" + id + ".json");
                    if (cJson.exists()) cJson.delete();
                }

                if (filePath != null) {
                    String fileName = filePath.contains("/") ? filePath.substring(filePath.lastIndexOf('/') + 1) : filePath;
                    File vFile = new File(videosDir, fileName);
                    if (vFile.exists()) vFile.delete();
                } else if (id != null) {
                    File[] list = videosDir.listFiles();
                    if (list != null) {
                        for (File f : list) {
                            if (f.getName().startsWith("offline_" + id + ".")) {
                                f.delete();
                            }
                        }
                    }
                }

                File manifestFile = new File(videosDir, "downloads_manifest.json");
                if (manifestFile.exists() && id != null) {
                    try {
                        String content = readFileToString(manifestFile);
                        if (content != null && !content.trim().isEmpty()) {
                            JSONObject manifestObj = new JSONObject(content);
                            manifestObj.remove(id);
                            writeStringToFile(manifestFile, manifestObj.toString(2));
                        }
                    } catch (Exception ignored) {}
                }

                return true;
            } catch (Exception e) {
                e.printStackTrace();
                return false;
            }
        }

        @JavascriptInterface
        public boolean hasNativeLiveProxy() {
            return true;
        }

        @JavascriptInterface
        public void stopLiveProxy(String sid) {
            stopLiveProxyInternal(sid);
        }

        @JavascriptInterface
        public String getOfflineVideoUrl(String fileName) {
            if (fileName == null) return "";
            if (fileName.contains("/")) {
                fileName = fileName.substring(fileName.lastIndexOf('/') + 1);
            }
            startLocalVideoServer();
            String encodedName = fileName;
            try {
                encodedName = java.net.URLEncoder.encode(fileName, "UTF-8").replace("+", "%20");
            } catch (Exception ignored) {}
            if (localVideoServerPort > 0) {
                return "http://127.0.0.1:" + localVideoServerPort + "/_local_video_/" + encodedName;
            }
            return DEFAULT_SERVER_URL + "/_local_video_/" + encodedName;
        }
    }

    public boolean isTvApp() {
        return "com.aguenatv.tv".equals(getPackageName());
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(BackgroundDownloadPlugin.class);
        super.onCreate(savedInstanceState);
        startLocalVideoServer();

        try {
            Window window = getWindow();
            if (window != null) {
                // Edge-to-Edge fixo uma única vez no ciclo de vida (evita layout shift ao puxar barras do sistema)
                WindowCompat.setDecorFitsSystemWindows(window, false);
                window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
                window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS | WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    window.setStatusBarColor(SYSTEM_BAR_COLOR_DARK);
                    window.setNavigationBarColor(SYSTEM_BAR_COLOR_DARK);
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    window.setNavigationBarContrastEnforced(false);
                    window.setStatusBarContrastEnforced(false);
                }
                window.setBackgroundDrawable(new ColorDrawable(SYSTEM_BAR_COLOR_DARK));
                View decorView = window.getDecorView();
                decorView.setBackgroundColor(SYSTEM_BAR_COLOR_DARK);
                WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decorView);
                if (controller != null) {
                    controller.setAppearanceLightStatusBars(false);
                    controller.setAppearanceLightNavigationBars(false);
                }

                View contentView = findViewById(android.R.id.content);
                if (contentView != null) {
                    contentView.setBackgroundColor(SYSTEM_BAR_COLOR_DARK);
                    ViewCompat.setOnApplyWindowInsetsListener(contentView, (v, insets) -> {
                        if (isCutoutFullscreenActive) {
                            v.setPadding(0, 0, 0, 0);
                            return insets;
                        }
                        Insets sysBars = insets.getInsets(
                            WindowInsetsCompat.Type.systemBars()
                            | WindowInsetsCompat.Type.displayCutout()
                        );
                        Insets imeInsets = insets.getInsets(WindowInsetsCompat.Type.ime());

                        // Desconta qualquer padding já aplicado em ancestrais (ex: plugins/OEM/adjustResize)
                        // para impedir encolhimento duplicado da WebView ao abrir o teclado
                        int ancestorLeft = 0;
                        int ancestorTop = 0;
                        int ancestorRight = 0;
                        int ancestorBottom = 0;
                        for (ViewParent parent = v.getParent(); parent instanceof View; parent = parent.getParent()) {
                            View p = (View) parent;
                            ancestorLeft += Math.max(0, p.getPaddingLeft());
                            ancestorTop += Math.max(0, p.getPaddingTop());
                            ancestorRight += Math.max(0, p.getPaddingRight());
                            ancestorBottom += Math.max(0, p.getPaddingBottom());
                        }

                        int desiredBottom = Math.max(sysBars.bottom, imeInsets.bottom);
                        int padLeft = Math.max(0, sysBars.left - ancestorLeft);
                        int padTop = Math.max(0, sysBars.top - ancestorTop);
                        int padRight = Math.max(0, sysBars.right - ancestorRight);
                        int padBottom = Math.max(0, desiredBottom - ancestorBottom);

                        // Trava de segurança: em retrato com teclado aberto, impede que inset anômalo esmague a WebView
                        View root = v.getRootView();
                        int rootHeight = root != null ? root.getHeight() : 0;
                        int rootWidth = root != null ? root.getWidth() : 0;
                        if (rootHeight > rootWidth && rootHeight > 0 && imeInsets.bottom > 0) {
                            float density = v.getResources().getDisplayMetrics().density;
                            int minUsefulHeightPx = Math.max((int) (260 * density), (int) (rootHeight * 0.35f));
                            int maxAllowedBottom = Math.max(0, rootHeight - ancestorTop - padTop - ancestorBottom - minUsefulHeightPx);
                            if (padBottom > maxAllowedBottom) {
                                padBottom = maxAllowedBottom;
                            }
                        }

                        v.setPadding(padLeft, padTop, padRight, padBottom);
                        return WindowInsetsCompat.CONSUMED;
                    });
                    ViewCompat.requestApplyInsets(contentView);
                }
            }
        } catch (Exception ignored) {}

        try {
            WebView webView = getBridge().getWebView();
            if (webView != null) {
                webView.setBackgroundColor(SYSTEM_BAR_COLOR_DARK);
                webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");
                WebSettings settings = webView.getSettings();
                settings.setDomStorageEnabled(true);
                settings.setDatabaseEnabled(true);
                settings.setAllowFileAccess(true);
                settings.setAllowContentAccess(true);

                if (isTvApp()) {
                    // Configurações exclusivas para Android TV e Tablet
                    webView.setFocusable(true);
                    webView.setFocusableInTouchMode(true);
                    webView.requestFocus();
                    webView.post(() -> {
                        String currentUrl = webView.getUrl();
                        if (currentUrl == null || currentUrl.endsWith("/80") || currentUrl.endsWith(":80/") || currentUrl.equals("http://163.176.207.140") || currentUrl.equals("http://163.176.207.140/")) {
                            webView.loadUrl("http://163.176.207.140/tv");
                        }
                    });
                }

                // Configura cliente customizado para recursos locais sem interceptar navegação normal
                setupCustomWebViewClient(webView);

                // Configura Pull-to-Refresh nativo com SwipeRefreshLayout
                setupSwipeRefresh(webView);
                if (isTvApp() && swipeRefreshLayout != null) {
                    swipeRefreshLayout.setEnabled(false);
                }

                // Listener para eventos de carregamento e desativação do spinner
                getBridge().addWebViewListener(new WebViewListener() {
                    @Override
                    public void onPageLoaded(WebView view) {
                        if (swipeRefreshLayout != null) {
                            swipeRefreshLayout.setRefreshing(false);
                            if (isTvApp()) {
                                swipeRefreshLayout.setEnabled(false);
                            } else {
                                String url = view.getUrl();
                                if (url != null && url.contains("/watch")) {
                                    swipeRefreshLayout.setEnabled(false);
                                } else {
                                    swipeRefreshLayout.setEnabled(true);
                                }
                            }
                        }
                    }

                    @Override
                    public void onReceivedError(WebView view) {
                        if (swipeRefreshLayout != null) {
                            swipeRefreshLayout.setRefreshing(false);
                        }
                        // NUNCA redireciona automaticamente para portal offline em erros durante a navegação
                    }

                    @Override
                    public void onReceivedHttpError(WebView view) {
                        if (swipeRefreshLayout != null) {
                            swipeRefreshLayout.setRefreshing(false);
                        }
                    }
                });

                settings.setCacheMode(WebSettings.LOAD_DEFAULT);
            }
        } catch (Exception e) {
            e.printStackTrace();
        }
    }

    private void setupCustomWebViewClient(WebView webView) {
        getBridge().setWebViewClient(new BridgeWebViewClient(getBridge()) {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (url != null) {
                    String host = url.getHost();
                    // Permite que requisições ao servidor de vídeo local (127.0.0.1) sigam diretamente via TCP socket com suporte nativo a HTTP 206 Range
                    if ("127.0.0.1".equals(host) || "localhost".equals(host)) {
                        return null;
                    }

                    String path = url.getPath();

                    // Proxy nativo on-device para TV ao Vivo (HLS): usa o IP real do aparelho, resolve redirects HTTP<->HTTPS,
                    // reescreve playlists M3U8 relativas/absolutas e evita corrupção de responseURL do CapacitorHttp
                    if (path != null && path.startsWith("/_native_live_proxy_")) {
                        return handleNativeLiveProxyRequest(request);
                    }

                    // Intercepta arquivos de vídeo offline (local) para reprodução offline instantânea com busca/range
                    if (path != null && (path.contains("/_local_video_/") || path.contains("/videos/offline_"))) {
                        String fileName = path.substring(path.lastIndexOf('/') + 1);
                        try {
                            fileName = java.net.URLDecoder.decode(fileName, "UTF-8");
                        } catch (Exception ignored) {}
                        File videoFile = new File(new File(getFilesDir(), "videos"), fileName);
                        if (!videoFile.exists()) {
                            int dot = fileName.lastIndexOf('.');
                            String base = dot != -1 ? fileName.substring(0, dot) : fileName;
                            File[] candidates = new File(getFilesDir(), "videos").listFiles((dir, fName) ->
                                fName.startsWith(base) && !fName.endsWith(".tmp") && !fName.endsWith(".json")
                            );
                            if (candidates != null && candidates.length > 0) {
                                videoFile = candidates[0];
                            }
                        }
                        if (videoFile.exists() && videoFile.isFile()) {
                            return serveLocalVideoFile(request, videoFile);
                        }
                    }

                    if ("163.176.207.140".equals(host)) {
                        // Serve recursos estáticos locais (svg, png) quando sem rede
                        if (!isNetworkConnected()) {
                            if (path != null && (path.endsWith(".svg") || path.endsWith(".png") || path.endsWith(".ico"))) {
                                try {
                                    String assetPath = "public" + path;
                                    InputStream is = getAssets().open(assetPath);
                                    String mime = path.endsWith(".svg") ? "image/svg+xml" : "image/png";
                                    return new WebResourceResponse(mime, "UTF-8", is);
                                } catch (Exception ignored) {}
                            }
                        }
                    }
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request != null && request.isForMainFrame() && !isNetworkConnected()) {
                    loadOfflinePortal(view);
                }
            }

            @Override
            public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
                // Não faz nada em APIs antigas para evitar sobrescrever a página ativa por falha em sub-recursos
            }
        });
    }

    private static boolean nativeBytesStartWithExtM3u(byte[] buf, int len) {
        int offset = 0;
        if (len >= 3 && (buf[0] & 0xFF) == 0xEF && (buf[1] & 0xFF) == 0xBB && (buf[2] & 0xFF) == 0xBF) {
            offset = 3;
        }
        while (offset < len && (buf[offset] == ' ' || buf[offset] == '\t' || buf[offset] == '\n' || buf[offset] == '\r')) {
            offset++;
        }
        byte[] magic = "#EXTM3U".getBytes(StandardCharsets.US_ASCII);
        if (len - offset < magic.length) return false;
        for (int i = 0; i < magic.length; i++) {
            if (buf[offset + i] != magic[i]) return false;
        }
        return true;
    }

    private static boolean nativeBytesStartWithHtml(byte[] buf, int len) {
        int offset = 0;
        if (len >= 3 && (buf[0] & 0xFF) == 0xEF && (buf[1] & 0xFF) == 0xBB && (buf[2] & 0xFF) == 0xBF) {
            offset = 3;
        }
        while (offset < len && (buf[offset] == ' ' || buf[offset] == '\t' || buf[offset] == '\n' || buf[offset] == '\r')) {
            offset++;
        }
        return offset < len && buf[offset] == '<';
    }

    private static String buildNativeLiveProxyHref(String rawRef, URL baseUrl, String sid) {
        String trimmed = rawRef != null ? rawRef.trim() : "";
        if (trimmed.isEmpty() || trimmed.startsWith("data:") || trimmed.startsWith("blob:")) {
            return trimmed;
        }
        try {
            URL resolved = new URL(baseUrl, trimmed);
            String proto = resolved.getProtocol().toLowerCase(Locale.ROOT);
            if (!"http".equals(proto) && !"https".equals(proto)) {
                return trimmed;
            }
            String encUrl = java.net.URLEncoder.encode(resolved.toString(), "UTF-8");
            String encSid = java.net.URLEncoder.encode(sid != null ? sid : "default", "UTF-8");
            return "/_native_live_proxy_?u=" + encUrl + "&sid=" + encSid;
        } catch (Exception ignored) {
            return trimmed;
        }
    }

    private static String rewriteNativeM3u8Playlist(String content, URL finalBaseUrl, String sid) {
        String[] lines = content.split("\\r?\\n");
        StringBuilder sb = new StringBuilder(content.length() + 512);
        for (int i = 0; i < lines.length; i++) {
            String line = lines[i];
            String trimmed = line.trim();
            if (trimmed.isEmpty()) {
                sb.append(line);
            } else if (trimmed.startsWith("#")) {
                if (trimmed.contains("URI=\"")) {
                    Matcher m = M3U8_URI_ATTR_PATTERN.matcher(line);
                    StringBuffer lineBuf = new StringBuffer();
                    while (m.find()) {
                        String proxied = buildNativeLiveProxyHref(m.group(1), finalBaseUrl, sid);
                        m.appendReplacement(lineBuf, Matcher.quoteReplacement("URI=\"" + proxied + "\""));
                    }
                    m.appendTail(lineBuf);
                    sb.append(lineBuf);
                } else {
                    sb.append(line);
                }
            } else {
                sb.append(buildNativeLiveProxyHref(trimmed, finalBaseUrl, sid));
            }
            if (i < lines.length - 1) {
                sb.append('\n');
            }
        }
        return sb.toString();
    }

    private static boolean isLikelyNativeSegmentUrl(String rawUrl) {
        if (rawUrl == null) return false;
        try {
            String path = new URL(rawUrl).getPath().toLowerCase(Locale.ROOT);
            return path.endsWith(".ts") || path.endsWith(".m4s") || path.endsWith(".mp4") || path.endsWith(".aac") || path.endsWith(".key");
        } catch (Exception ignored) {
            return false;
        }
    }

    private static boolean isLikelyNativePlaylistUrl(String rawUrl) {
        if (rawUrl == null) return false;
        try {
            String path = new URL(rawUrl).getPath().toLowerCase(Locale.ROOT);
            return path.endsWith(".m3u8") || path.endsWith(".m3u") || path.contains("/live/");
        } catch (Exception ignored) {
            return rawUrl.toLowerCase(Locale.ROOT).contains(".m3u8");
        }
    }

    private WebResourceResponse buildLiveProxyErrorResponse(int statusCode, String reason, String errorCode, int upstreamStatus) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store, no-cache, must-revalidate");
        headers.put("Access-Control-Allow-Origin", "*");
        headers.put("Access-Control-Expose-Headers", "X-Live-Proxy-Error, X-Live-Proxy-Upstream-Status");
        headers.put("X-Live-Proxy-Error", errorCode);
        if (upstreamStatus > 0) {
            headers.put("X-Live-Proxy-Upstream-Status", String.valueOf(upstreamStatus));
        }
        String json = "{\"error\":\"" + errorCode + "\",\"upstreamStatus\":" + upstreamStatus + "}";
        return new WebResourceResponse(
            "application/json",
            "UTF-8",
            statusCode,
            reason,
            headers,
            new ByteArrayInputStream(json.getBytes(StandardCharsets.UTF_8))
        );
    }

    private WebResourceResponse handleNativeLiveProxyRequest(WebResourceRequest request) {
        Map<String, String> baseHeaders = new HashMap<>();
        baseHeaders.put("Cache-Control", "no-store, no-cache, must-revalidate");
        baseHeaders.put("Access-Control-Allow-Origin", "*");
        baseHeaders.put("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
        baseHeaders.put("Access-Control-Allow-Headers", "*");
        baseHeaders.put("Access-Control-Expose-Headers", "X-Live-Proxy-Error, X-Live-Proxy-Upstream-Status");

        if (request == null || request.getUrl() == null) {
            return buildLiveProxyErrorResponse(400, "Bad Request", "invalid_url", 0);
        }

        if ("OPTIONS".equalsIgnoreCase(request.getMethod())) {
            return new WebResourceResponse("text/plain", "UTF-8", 204, "No Content", baseHeaders, new ByteArrayInputStream(new byte[0]));
        }

        Uri reqUri = request.getUrl();
        String targetUrlStr = reqUri.getQueryParameter("u");
        String sid = reqUri.getQueryParameter("sid");
        if (sid == null || sid.trim().isEmpty()) {
            sid = "default";
        } else {
            sid = sid.trim();
        }

        if (targetUrlStr == null || (!targetUrlStr.startsWith("http://") && !targetUrlStr.startsWith("https://"))) {
            return buildLiveProxyErrorResponse(400, "Bad Request", "invalid_url", 0);
        }

        if (!switchOrEnsureLiveSession(sid)) {
            return buildLiveProxyErrorResponse(409, "Conflict", "session_superseded", 0);
        }

        boolean isSegment = isLikelyNativeSegmentUrl(targetUrlStr);
        String pinnedUrl = null;
        String pinnedCookie = null;
        if (!isSegment) {
            synchronized (liveProxyLock) {
                if (sid.equals(activeLiveProxySid)) {
                    pinnedUrl = pinnedLiveRedirects.get(targetUrlStr);
                    pinnedCookie = pinnedLiveCookies.get(targetUrlStr);
                }
            }
        }
        boolean usedPinned = pinnedUrl != null && !pinnedUrl.isEmpty();
        String effectiveTargetUrlStr = usedPinned ? pinnedUrl : targetUrlStr;

        String[] userAgents = isSegment
            ? new String[] { "IPTVSmarters/1.0" }
            : new String[] {
                "IPTVSmarters/1.0",
                "VLC/3.0.18 LibVLC/3.0.18",
                "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36"
            };

        HttpURLConnection finalConn = null;
        URL finalUrl = null;
        int finalStatus = 502;
        boolean sawCloudflareBlock = false;

        try {
            for (int uaIdx = 0; uaIdx < userAgents.length; uaIdx++) {
                String ua = userAgents[uaIdx];
                URL currentUrl = new URL(effectiveTargetUrlStr);
                Map<String, String> cookieJar = new HashMap<>();
                if (usedPinned && pinnedCookie != null && !pinnedCookie.isEmpty()) {
                    for (String part : pinnedCookie.split(";")) {
                        int eq = part.indexOf('=');
                        if (eq > 0) {
                            cookieJar.put(part.substring(0, eq).trim(), part.substring(eq + 1).trim());
                        }
                    }
                }
                HttpURLConnection attemptConn = null;
                int status = 502;

                for (int hop = 0; hop <= 5; hop++) {
                    if (activeLiveProxySid != null && !activeLiveProxySid.equals(sid)) {
                        return buildLiveProxyErrorResponse(499, "Client Closed Request", "aborted", 0);
                    }

                    attemptConn = (HttpURLConnection) currentUrl.openConnection();
                    finalConn = attemptConn;
                    attemptConn.setInstanceFollowRedirects(false);
                    attemptConn.setRequestMethod("GET");
                    attemptConn.setConnectTimeout(12000);
                    attemptConn.setReadTimeout(isSegment ? 25000 : 18000);
                    attemptConn.setUseCaches(false);
                    attemptConn.setRequestProperty("User-Agent", ua);
                    attemptConn.setRequestProperty("Accept", "*/*");
                    if (!cookieJar.isEmpty()) {
                        StringBuilder cookieHeader = new StringBuilder();
                        for (Map.Entry<String, String> entry : cookieJar.entrySet()) {
                            if (cookieHeader.length() > 0) cookieHeader.append("; ");
                            cookieHeader.append(entry.getKey()).append("=").append(entry.getValue());
                        }
                        attemptConn.setRequestProperty("Cookie", cookieHeader.toString());
                    }

                    if (!registerLiveConnection(sid, attemptConn)) {
                        try {
                            attemptConn.disconnect();
                        } catch (Exception ignored) {}
                        finalConn = null;
                        return buildLiveProxyErrorResponse(499, "Client Closed Request", "aborted", 0);
                    }
                    status = attemptConn.getResponseCode();

                    Map<String, List<String>> respHeaders = attemptConn.getHeaderFields();
                    if (respHeaders != null) {
                        for (Map.Entry<String, List<String>> hEntry : respHeaders.entrySet()) {
                            if ("Set-Cookie".equalsIgnoreCase(hEntry.getKey()) && hEntry.getValue() != null) {
                                for (String rawCookie : hEntry.getValue()) {
                                    String pair = rawCookie.split(";")[0].trim();
                                    int eq = pair.indexOf('=');
                                    if (eq > 0) {
                                        cookieJar.put(pair.substring(0, eq).trim(), pair.substring(eq + 1).trim());
                                    }
                                }
                            }
                        }
                    }

                    if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                        String location = attemptConn.getHeaderField("Location");
                        unregisterLiveConnection(attemptConn);
                        try {
                            attemptConn.disconnect();
                        } catch (Exception ignored) {}
                        attemptConn = null;
                        finalConn = null;
                        if (location == null || location.trim().isEmpty()) {
                            break;
                        }
                        currentUrl = new URL(currentUrl, location.trim());
                        continue;
                    }

                    break;
                }

                finalConn = attemptConn;
                finalUrl = currentUrl;
                finalStatus = status;

                if (finalConn != null && status >= 200 && status < 300) {
                    if (!isSegment && !currentUrl.toString().equals(targetUrlStr)) {
                        StringBuilder cookieOut = new StringBuilder();
                        for (Map.Entry<String, String> entry : cookieJar.entrySet()) {
                            if (cookieOut.length() > 0) cookieOut.append("; ");
                            cookieOut.append(entry.getKey()).append("=").append(entry.getValue());
                        }
                        synchronized (liveProxyLock) {
                            if (sid.equals(activeLiveProxySid)) {
                                pinnedLiveRedirects.put(targetUrlStr, currentUrl.toString());
                                if (cookieOut.length() > 0) {
                                    pinnedLiveCookies.put(targetUrlStr, cookieOut.toString());
                                }
                            }
                        }
                    }
                    break;
                }

                // Se o edge fixado expirou (401/403/404/410), limpa fixação e resolve a URL original uma vez
                if (usedPinned && (status == 401 || status == 403 || status == 404 || status == 410)) {
                    if (finalConn != null) {
                        unregisterLiveConnection(finalConn);
                        try {
                            finalConn.disconnect();
                        } catch (Exception ignored) {}
                        finalConn = null;
                    }
                    synchronized (liveProxyLock) {
                        pinnedLiveRedirects.remove(targetUrlStr);
                        pinnedLiveCookies.remove(targetUrlStr);
                    }
                    usedPinned = false;
                    effectiveTargetUrlStr = targetUrlStr;
                    pinnedCookie = null;
                    uaIdx--;
                    continue;
                }

                boolean hasCfRay = finalConn != null && finalConn.getHeaderField("cf-ray") != null;
                String ct = finalConn != null && finalConn.getContentType() != null
                    ? finalConn.getContentType().toLowerCase(Locale.ROOT)
                    : "";

                if (status == 403 && (hasCfRay || ct.contains("text/html"))) {
                    sawCloudflareBlock = true;
                    if (finalConn != null) {
                        unregisterLiveConnection(finalConn);
                        try {
                            finalConn.disconnect();
                        } catch (Exception ignored) {}
                        finalConn = null;
                    }
                    if (uaIdx < userAgents.length - 1) {
                        continue;
                    }
                    break;
                }

                break;
            }

            if (finalConn == null || finalUrl == null) {
                return buildLiveProxyErrorResponse(
                    sawCloudflareBlock ? 403 : 502,
                    sawCloudflareBlock ? "Forbidden" : "Bad Gateway",
                    sawCloudflareBlock ? "cloudflare_blocked" : "upstream_unreachable",
                    finalStatus
                );
            }

            if (finalStatus < 200 || finalStatus >= 300) {
                unregisterLiveConnection(finalConn);
                try {
                    finalConn.disconnect();
                } catch (Exception ignored) {}

                String errCode = "upstream_error";
                int outStatus = 502;
                if (sawCloudflareBlock) {
                    errCode = "cloudflare_blocked";
                    outStatus = 403;
                } else if (finalStatus == 401 || finalStatus == 403 || finalStatus == 429 || finalStatus == 509) {
                    errCode = "upstream_auth";
                    outStatus = finalStatus == 401 ? 401 : (finalStatus == 429 ? 429 : 403);
                } else if (finalStatus == 404 || finalStatus == 410) {
                    errCode = "upstream_not_found";
                    outStatus = 404;
                } else if (finalStatus >= 520 && finalStatus <= 526) {
                    errCode = "cloudflare_origin";
                    outStatus = 502;
                } else {
                    errCode = "upstream_unreachable";
                    outStatus = 502;
                }
                return buildLiveProxyErrorResponse(outStatus, "Upstream Error", errCode, finalStatus);
            }

            String rawContentType = finalConn.getContentType();
            String lowerCt = rawContentType != null ? rawContentType.toLowerCase(Locale.ROOT) : "";
            boolean ctSaysPlaylist = lowerCt.contains("mpegurl") || lowerCt.contains("x-mpegurl");

            PushbackInputStream pbIn = new PushbackInputStream(finalConn.getInputStream(), 64);
            byte[] peekBuf = new byte[32];
            int peekLen = 0;
            while (peekLen < 16) {
                int r = pbIn.read(peekBuf, peekLen, peekBuf.length - peekLen);
                if (r == -1) break;
                peekLen += r;
            }

            if (peekLen <= 0) {
                unregisterLiveConnection(finalConn);
                try {
                    pbIn.close();
                } catch (Exception ignored) {}
                try {
                    finalConn.disconnect();
                } catch (Exception ignored) {}
                return buildLiveProxyErrorResponse(502, "Bad Gateway", "upstream_empty", 200);
            }

            pbIn.unread(peekBuf, 0, peekLen);

            boolean isPlaylist = ctSaysPlaylist || (!isSegment && nativeBytesStartWithExtM3u(peekBuf, peekLen));

            if (!isPlaylist && !isSegment && isLikelyNativePlaylistUrl(targetUrlStr)
                && (lowerCt.contains("text/html") || nativeBytesStartWithHtml(peekBuf, peekLen))) {
                boolean hasCfRay = finalConn.getHeaderField("cf-ray") != null;
                unregisterLiveConnection(finalConn);
                try {
                    pbIn.close();
                } catch (Exception ignored) {}
                try {
                    finalConn.disconnect();
                } catch (Exception ignored) {}
                return buildLiveProxyErrorResponse(
                    hasCfRay ? 403 : 502,
                    hasCfRay ? "Forbidden" : "Bad Gateway",
                    hasCfRay ? "cloudflare_blocked" : "upstream_html",
                    200
                );
            }

            if (isPlaylist) {
                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int read;
                int maxBytes = 2 * 1024 * 1024;
                try {
                    while ((read = pbIn.read(buf)) != -1) {
                        baos.write(buf, 0, read);
                        if (baos.size() >= maxBytes) break;
                    }
                } finally {
                    unregisterLiveConnection(finalConn);
                    try {
                        pbIn.close();
                    } catch (Exception ignored) {}
                    try {
                        finalConn.disconnect();
                    } catch (Exception ignored) {}
                }

                String rawPlaylist = new String(baos.toByteArray(), StandardCharsets.UTF_8);
                String rewritten = rewriteNativeM3u8Playlist(rawPlaylist, finalUrl, sid);
                byte[] outBytes = rewritten.getBytes(StandardCharsets.UTF_8);
                baseHeaders.put("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
                baseHeaders.put("Content-Length", String.valueOf(outBytes.length));
                return new WebResourceResponse(
                    "application/vnd.apple.mpegurl",
                    "UTF-8",
                    200,
                    "OK",
                    baseHeaders,
                    new ByteArrayInputStream(outBytes)
                );
            }

            // Streaming binário direto para segmentos (.ts, .m4s, chaves AES) sem bufferizar em RAM
            String mimeType = "video/mp2t";
            if (rawContentType != null && !rawContentType.trim().isEmpty() && !lowerCt.contains("text/html")) {
                mimeType = rawContentType.split(";")[0].trim();
            }
            String contentLength = finalConn.getHeaderField("Content-Length");
            String contentEncoding = finalConn.getHeaderField("Content-Encoding");
            if (contentLength != null && (contentEncoding == null || contentEncoding.trim().isEmpty())) {
                baseHeaders.put("Content-Length", contentLength.trim());
            }
            baseHeaders.put("Content-Type", mimeType);

            final HttpURLConnection connToClose = finalConn;
            InputStream streamingBody = new InputStream() {
                private volatile boolean closed = false;

                @Override
                public int read() throws IOException {
                    return pbIn.read();
                }

                @Override
                public int read(byte[] b, int off, int len) throws IOException {
                    return pbIn.read(b, off, len);
                }

                @Override
                public void close() throws IOException {
                    if (closed) return;
                    closed = true;
                    unregisterLiveConnection(connToClose);
                    try {
                        pbIn.close();
                    } catch (Exception ignored) {}
                    try {
                        connToClose.disconnect();
                    } catch (Exception ignored) {}
                }
            };

            return new WebResourceResponse(mimeType, null, 200, "OK", baseHeaders, streamingBody);
        } catch (Exception e) {
            if (finalConn != null) {
                unregisterLiveConnection(finalConn);
                try {
                    finalConn.disconnect();
                } catch (Exception ignored) {}
            }
            if (activeLiveProxySid != null && !activeLiveProxySid.equals(sid)) {
                return buildLiveProxyErrorResponse(499, "Client Closed Request", "aborted", 0);
            }
            return buildLiveProxyErrorResponse(502, "Bad Gateway", "upstream_unreachable", finalStatus);
        }
    }

    private WebResourceResponse serveLocalVideoFile(WebResourceRequest request, File videoFile) {
        try {
            long fileLength = videoFile.length();
            if (fileLength <= 0) {
                return null;
            }

            String mimeType = "video/mp4";
            String lowerName = videoFile.getName().toLowerCase(Locale.ROOT);
            if (lowerName.endsWith(".webm")) {
                mimeType = "video/webm";
            }

            Map<String, String> headers = new HashMap<>();
            headers.put("Accept-Ranges", "bytes");
            headers.put("Access-Control-Allow-Origin", "*");
            headers.put("Access-Control-Allow-Headers", "*");
            headers.put("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges");
            headers.put("Content-Type", mimeType);
            headers.put("Cache-Control", "no-cache, no-store, must-revalidate");

            // Resposta para requisição HEAD (verificação preliminar do player sem consumir dados)
            if (request != null && "HEAD".equalsIgnoreCase(request.getMethod())) {
                headers.put("Content-Length", String.valueOf(fileLength));
                return new WebResourceResponse(mimeType, null, 200, "OK", headers, new java.io.ByteArrayInputStream(new byte[0]));
            }

            String rangeHeader = null;
            if (request != null && request.getRequestHeaders() != null) {
                rangeHeader = request.getRequestHeaders().get("Range");
                if (rangeHeader == null) {
                    rangeHeader = request.getRequestHeaders().get("range");
                }
            }

            long start = 0;
            long end = fileLength - 1;
            boolean isRange = false;

            if (rangeHeader != null && rangeHeader.startsWith("bytes=")) {
                String rangeVal = rangeHeader.substring(6).trim();
                int comma = rangeVal.indexOf(',');
                if (comma != -1) {
                    rangeVal = rangeVal.substring(0, comma).trim();
                }

                int dash = rangeVal.indexOf('-');
                if (dash != -1) {
                    String startStr = rangeVal.substring(0, dash).trim();
                    String endStr = rangeVal.substring(dash + 1).trim();

                    if (!startStr.isEmpty() && !endStr.isEmpty()) {
                        // Ex: bytes=1000-2000
                        try {
                            start = Long.parseLong(startStr);
                            end = Long.parseLong(endStr);
                            isRange = true;
                        } catch (Exception ignored) {}
                    } else if (!startStr.isEmpty()) {
                        // Ex: bytes=1000- (até o final do arquivo)
                        try {
                            start = Long.parseLong(startStr);
                            end = fileLength - 1;
                            isRange = true;
                        } catch (Exception ignored) {}
                    } else if (!endStr.isEmpty()) {
                        // Ex: bytes=-1048576 (sufixo: últimos N bytes do arquivo, ex: atom moov do MP4!)
                        try {
                            long suffix = Long.parseLong(endStr);
                            start = Math.max(0, fileLength - suffix);
                            end = fileLength - 1;
                            isRange = true;
                        } catch (Exception ignored) {}
                    }
                }
            }

            if (end >= fileLength) {
                end = fileLength - 1;
            }
            if (start < 0) {
                start = 0;
            }
            if (start > end) {
                start = end;
            }

            long contentLength = end - start + 1;
            int statusCode = isRange ? 206 : 200;
            String statusMsg = isRange ? "Partial Content" : "OK";

            if (isRange) {
                headers.put("Content-Range", "bytes " + start + "-" + end + "/" + fileLength);
            }
            headers.put("Content-Length", String.valueOf(contentLength));

            // Stream inteligente com suporte nativo a seek/skip aleatório sem duplo pulo do Chromium
            InputStream stream = new SmartVideoInputStream(videoFile, start, end);
            return new WebResourceResponse(mimeType, null, statusCode, statusMsg, headers, stream);
        } catch (Exception e) {
            e.printStackTrace();
            return null;
        }
    }

    private static class SmartVideoInputStream extends InputStream {
        private final RandomAccessFile raf;
        private final long fileLength;
        private final long intendedStart;
        private final long intendedEnd;
        private long position = 0;
        private boolean initialSeekHandled = false;

        SmartVideoInputStream(File file, long start, long end) throws IOException {
            this.raf = new RandomAccessFile(file, "r");
            this.fileLength = file.length();
            this.intendedStart = Math.max(0, Math.min(start, fileLength - 1));
            this.intendedEnd = Math.max(this.intendedStart, Math.min(end, fileLength - 1));
            this.position = 0;
            if (this.intendedStart == 0) {
                this.initialSeekHandled = true;
            }
        }

        private void ensurePositioned() throws IOException {
            if (!initialSeekHandled) {
                initialSeekHandled = true;
                position = intendedStart;
                raf.seek(position);
            }
        }

        @Override
        public int read() throws IOException {
            ensurePositioned();
            if (position > intendedEnd) {
                return -1;
            }
            int b = raf.read();
            if (b != -1) {
                position++;
            }
            return b;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            ensurePositioned();
            if (position > intendedEnd) {
                return -1;
            }
            long maxToRead = intendedEnd - position + 1;
            int toRead = (int) Math.min((long) len, maxToRead);
            if (toRead <= 0) {
                return -1;
            }
            int bytesRead = raf.read(b, off, toRead);
            if (bytesRead != -1) {
                position += bytesRead;
            }
            return bytesRead;
        }

        @Override
        public long skip(long n) throws IOException {
            if (n <= 0) return 0;

            if (!initialSeekHandled) {
                initialSeekHandled = true;
                // Se o Chromium está tentando pular para intendedStart (comportamento do AndroidStreamReaderURLLoader)
                if (n == intendedStart) {
                    position = intendedStart;
                    raf.seek(position);
                    return n;
                } else {
                    long target = Math.min(intendedStart + n, intendedEnd + 1);
                    position = target;
                    raf.seek(position);
                    return n;
                }
            }

            long target = Math.min(position + n, intendedEnd + 1);
            long skipped = target - position;
            position = target;
            raf.seek(position);
            return skipped;
        }

        @Override
        public int available() throws IOException {
            long currentPos = initialSeekHandled ? position : intendedStart;
            long rem = (intendedEnd >= currentPos) ? (intendedEnd - currentPos + 1) : 0;
            return rem > Integer.MAX_VALUE ? Integer.MAX_VALUE : (int) rem;
        }

        @Override
        public void close() throws IOException {
            try {
                raf.close();
            } catch (Exception ignored) {}
        }
    }

    private static String readFileToString(File file) throws Exception {
        try (InputStream is = new FileInputStream(file);
             BufferedReader reader = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) {
                sb.append(line).append("\n");
            }
            return sb.toString();
        }
    }

    private static void writeStringToFile(File file, String content) throws Exception {
        File parent = file.getParentFile();
        if (parent != null && !parent.exists()) parent.mkdirs();
        try (FileOutputStream fos = new FileOutputStream(file)) {
            fos.write(content.getBytes(StandardCharsets.UTF_8));
            fos.flush();
        }
    }

    private void setupSwipeRefresh(WebView webView) {
        try {
            ViewGroup parent = (ViewGroup) webView.getParent();
            if (parent != null) {
                int index = parent.indexOfChild(webView);
                ViewGroup.LayoutParams params = webView.getLayoutParams();
                parent.removeView(webView);

                swipeRefreshLayout = new SwipeRefreshLayout(this);
                swipeRefreshLayout.setLayoutParams(params);
                swipeRefreshLayout.addView(webView, new ViewGroup.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                ));
                parent.addView(swipeRefreshLayout, index);

                // Cores do tema AGUENATV (Violeta / Indigo)
                swipeRefreshLayout.setColorSchemeColors(
                        Color.parseColor("#8b5cf6"),
                        Color.parseColor("#6366f1")
                );
                swipeRefreshLayout.setProgressBackgroundColorSchemeColor(Color.parseColor("#181924"));

                swipeRefreshLayout.setOnRefreshListener(() -> {
                    if (isCutoutFullscreenActive || pullToRefreshBlockedByJs) {
                        swipeRefreshLayout.setRefreshing(false);
                        return;
                    }
                    if (isNetworkConnected()) {
                        String currentUrl = webView.getUrl();
                        if (currentUrl == null || currentUrl.contains("data:text/html") || currentUrl.contains("localhost")) {
                            webView.loadUrl(DEFAULT_SERVER_URL);
                        } else {
                            webView.reload();
                        }
                    } else {
                        // Quando sem internet, apenas desliga o spinner sem sobrescrever a página
                        swipeRefreshLayout.setRefreshing(false);
                    }
                });

                // Dispara o refresh somente quando estiver exatamente no topo da página e fora de fullscreen/watch
                swipeRefreshLayout.setOnChildScrollUpCallback((parentLayout, child) -> {
                    if (isCutoutFullscreenActive || pullToRefreshBlockedByJs) {
                        return true;
                    }
                    String url = webView.getUrl();
                    if (url != null && url.contains("/watch")) {
                        return true;
                    }
                    return webView.getScrollY() > 0;
                });
            }
        } catch (Exception e) {
            e.printStackTrace();
        }
    }

    public void loadOfflinePortal(WebView webView) {
        if (webView == null) return;
        webView.post(() -> {
            try {
                String current = webView.getUrl();
                if (current != null && current.contains("offline_portal")) return;
                webView.stopLoading();
                String html = readAssetString("public/index.html");
                webView.loadDataWithBaseURL(DEFAULT_SERVER_URL + "/offline_portal", html, "text/html", "UTF-8", DEFAULT_SERVER_URL + "/offline_portal");
            } catch (Exception e) {
                e.printStackTrace();
            }
        });
    }

    private String readAssetString(String assetPath) {
        try (InputStream is = getAssets().open(assetPath);
             BufferedReader reader = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) {
                sb.append(line).append("\n");
            }
            return sb.toString();
        } catch (Exception e) {
            try (InputStream is2 = getAssets().open("index.html");
                 BufferedReader reader2 = new BufferedReader(new InputStreamReader(is2, StandardCharsets.UTF_8))) {
                StringBuilder sb2 = new StringBuilder();
                String line2;
                while ((line2 = reader2.readLine()) != null) {
                    sb2.append(line2).append("\n");
                }
                return sb2.toString();
            } catch (Exception e2) {
                return "<!DOCTYPE html><html><body style='background:#0b0c10;color:#fff;padding:24px;font-family:sans-serif;'><h2>AGUENATV - Modo Offline</h2><p>Sem conexão de rede no momento.</p></body></html>";
            }
        }
    }

    @Override
    public void onDestroy() {
        stopLiveProxyInternal(null);
        super.onDestroy();
        try {
            applyCutoutFullscreen(false);
        } catch (Exception ignored) {}
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && isCutoutFullscreenActive) {
            reapplyFullscreenBarsOnly();
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        startLocalVideoServer();
        if (isCutoutFullscreenActive) {
            reapplyFullscreenBarsOnly();
        }
        try {
            WebView webView = getBridge().getWebView();
            if (webView != null) {
                WebSettings settings = webView.getSettings();
                if (!isNetworkConnected()) {
                    settings.setCacheMode(WebSettings.LOAD_CACHE_ELSE_NETWORK);
                } else {
                    settings.setCacheMode(WebSettings.LOAD_DEFAULT);
                }
            }
        } catch (Exception ignored) {}
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (isTvApp()) {
            int keyCode = event.getKeyCode();
            if (keyCode == KeyEvent.KEYCODE_DPAD_CENTER ||
                keyCode == KeyEvent.KEYCODE_DPAD_UP ||
                keyCode == KeyEvent.KEYCODE_DPAD_DOWN ||
                keyCode == KeyEvent.KEYCODE_DPAD_LEFT ||
                keyCode == KeyEvent.KEYCODE_DPAD_RIGHT ||
                keyCode == KeyEvent.KEYCODE_ENTER ||
                keyCode == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE ||
                keyCode == KeyEvent.KEYCODE_MEDIA_PLAY ||
                keyCode == KeyEvent.KEYCODE_MEDIA_PAUSE ||
                keyCode == KeyEvent.KEYCODE_MEDIA_FAST_FORWARD ||
                keyCode == KeyEvent.KEYCODE_MEDIA_REWIND) {
                WebView webView = getBridge().getWebView();
                if (webView != null && !webView.hasFocus()) {
                    webView.requestFocus();
                }
            }
        }
        return super.dispatchKeyEvent(event);
    }

    private boolean isNetworkConnected() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return true;

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                android.net.Network activeNetwork = cm.getActiveNetwork();
                if (activeNetwork != null) {
                    android.net.NetworkCapabilities capabilities = cm.getNetworkCapabilities(activeNetwork);
                    if (capabilities != null) {
                        return capabilities.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET);
                    }
                }
                return false;
            } else {
                NetworkInfo activeNetworkInfo = cm.getActiveNetworkInfo();
                return activeNetworkInfo != null && activeNetworkInfo.isConnected();
            }
        } catch (Exception ignored) {}
        return true;
    }
}
