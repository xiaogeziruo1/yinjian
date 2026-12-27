package com.audioforge.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.DialogInterface;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.util.Base64;
import android.util.Log;
import android.webkit.ConsoleMessage;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.Toast;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * 音剪 AudioForge — 完全离线的 Android WebView 壳。
 *
 * · AndroidManifest 故意不声明 INTERNET 权限：系统层面无法访问网络。
 * · 页面、CSS、全部 JS 与 MP3 编码器都打包在 assets 里，运行时零外部请求。
 * · 导入：系统文件选择器 -> WebView 的 input[type=file]。
 * · 导出：JS 分块把字节交给 NativeBridge -> 私有缓存 ->
 *   ACTION_CREATE_DOCUMENT 让用户挑目录 -> 后台线程写入，零存储权限。
 */
public class MainActivity extends Activity {
    private static final String TAG = "AudioForge";
    private static final int REQ_FILE = 1001;
    private static final int REQ_SAVE = 1002;

    private WebView web;
    private ValueCallback<Uri[]> filePathCallback;
    private long lastBack = 0L;

    // 原生保存的中间状态
    private File pendingFile;
    private String pendingName;
    private String pendingMime;
    private FileOutputStream pendingOut;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        web = new WebView(this);
        web.setBackgroundColor(Color.WHITE);
        web.setOverScrollMode(WebView.OVER_SCROLL_NEVER);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setAllowFileAccessFromFileURLs(true);
        s.setAllowUniversalAccessFromFileURLs(true);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setSupportMultipleWindows(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setDefaultTextEncodingName("UTF-8");

        web.addJavascriptInterface(new NativeBridge(), "AudioForge");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !isLocalUrl(request == null ? null : String.valueOf(request.getUrl()));
            }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return !isLocalUrl(url);
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             WebChromeClient.FileChooserParams params) {
                if (filePathCallback != null) filePathCallback.onReceiveValue(null);
                filePathCallback = callback;
                // 用 */* 是为了让 M4A / FLAC / OGG 等在任何文件管理器里都能被选中
                Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, false);
                try {
                    startActivityForResult(Intent.createChooser(intent, "选择音频文件"), REQ_FILE);
                    return true;
                } catch (ActivityNotFoundException e) {
                    filePathCallback = null;
                    toastOnUi("找不到文件管理器，无法导入音频");
                    return false;
                }
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("音剪")
                        .setMessage(message)
                        .setPositiveButton("确定", new DialogInterface.OnClickListener() {
                            public void onClick(DialogInterface d, int w) { result.confirm(); }
                        })
                        .setOnCancelListener(new DialogInterface.OnCancelListener() {
                            public void onCancel(DialogInterface d) { result.cancel(); }
                        })
                        .show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, final JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("音剪")
                        .setMessage(message)
                        .setPositiveButton("确定", new DialogInterface.OnClickListener() {
                            public void onClick(DialogInterface d, int w) { result.confirm(); }
                        })
                        .setNegativeButton("取消", new DialogInterface.OnClickListener() {
                            public void onClick(DialogInterface d, int w) { result.cancel(); }
                        })
                        .setOnCancelListener(new DialogInterface.OnCancelListener() {
                            public void onCancel(DialogInterface d) { result.cancel(); }
                        })
                        .show();
                return true;
            }

            @Override
            public boolean onJsPrompt(WebView view, String url, String message, String defaultValue,
                                      final JsPromptResult result) {
                final EditText input = new EditText(MainActivity.this);
                input.setText(defaultValue == null ? "" : defaultValue);
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("音剪")
                        .setMessage(message)
                        .setView(input)
                        .setPositiveButton("确定", new DialogInterface.OnClickListener() {
                            public void onClick(DialogInterface d, int w) {
                                result.confirm(input.getText().toString());
                            }
                        })
                        .setNegativeButton("取消", new DialogInterface.OnClickListener() {
                            public void onClick(DialogInterface d, int w) { result.cancel(); }
                        })
                        .setOnCancelListener(new DialogInterface.OnCancelListener() {
                            public void onCancel(DialogInterface d) { result.cancel(); }
                        })
                        .show();
                return true;
            }

            @Override
            public boolean onConsoleMessage(ConsoleMessage cm) {
                Log.d(TAG, "JS: " + cm.message() + " (" + cm.sourceId() + ":" + cm.lineNumber() + ")");
                return true;
            }
        });

        web.setDownloadListener(new DownloadListener() {
            public void onDownloadStart(String url, String userAgent, String contentDisposition,
                                        String mimeType, long contentLength) {
                toastOnUi("请点「保存到手机」按钮保存导出文件");
            }
        });

        web.loadUrl("file:///android_asset/AudioForge.html");
    }

    /** 只允许本地资源；任何 http/https 等外部地址一律拦下（本应用也没有联网权限）。 */
    private boolean isLocalUrl(String url) {
        if (url == null) return true;
        String u = url.toLowerCase();
        if (u.startsWith("file:") || u.startsWith("data:") || u.startsWith("blob:") ||
                u.startsWith("javascript:") || u.startsWith("about:") ||
                u.startsWith("content:")) return true;
        toastOnUi("本应用完全离线，不会打开外部链接");
        return false;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);

        if (requestCode == REQ_FILE) {
            if (filePathCallback == null) return;
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                String ds = data.getDataString();
                if (ds != null) {
                    results = new Uri[]{Uri.parse(ds)};
                } else if (data.getClipData() != null) {
                    int n = data.getClipData().getItemCount();
                    results = new Uri[n];
                    for (int i = 0; i < n; i++) {
                        results[i] = data.getClipData().getItemAt(i).getUri();
                    }
                }
            }
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
            return;
        }

        if (requestCode == REQ_SAVE) {
            final Uri target = (resultCode == RESULT_OK && data != null) ? data.getData() : null;
            if (target == null) {
                abortSaveInternal();
                toastOnUi("已取消保存");
                return;
            }
            final File src = pendingFile;
            final String savedName = pendingName;
            if (src == null || !src.exists()) {
                abortSaveInternal();
                toastOnUi("保存数据已失效，请重新导出");
                return;
            }
            final long savedSize = src.length();
            pendingFile = null;   // 交给后台线程，避免被后续的 abort 误删
            pendingName = null;
            pendingMime = null;

            new Thread(new Runnable() {
                public void run() {
                    boolean ok = false;
                    InputStream is = null;
                    OutputStream os = null;
                    try {
                        ContentResolver cr = getContentResolver();
                        os = cr.openOutputStream(target);
                        if (os == null) throw new Exception("无法写入所选位置");
                        is = new FileInputStream(src);
                        byte[] buf = new byte[64 * 1024];
                        int n;
                        while ((n = is.read(buf)) > 0) os.write(buf, 0, n);
                        os.flush();
                        ok = true;
                    } catch (Exception e) {
                        Log.e(TAG, "保存失败", e);
                    } finally {
                        if (is != null) try { is.close(); } catch (Exception e) { }
                        if (os != null) try { os.close(); } catch (Exception e) { }
                        try { src.delete(); } catch (Exception e) { }
                    }
                    final boolean success = ok;
                    runOnUiThread(new Runnable() {
                        public void run() {
                            if (success) {
                                toastOnUi("已保存：" + savedName + "（" + (savedSize / 1024) + " KB）");
                            } else {
                                toastOnUi("保存失败，请重试或换一个目录");
                            }
                        }
                    });
                }
            }, "af-save").start();
        }
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) { web.goBack(); return; }
        long now = System.currentTimeMillis();
        if (now - lastBack < 2000) super.onBackPressed();
        else { lastBack = now; toastOnUi("再按一次返回键退出音剪"); }
    }

    @Override
    protected void onDestroy() {
        abortSaveInternal();
        if (web != null) {
            try { web.destroy(); } catch (Exception e) { }
            web = null;
        }
        super.onDestroy();
    }

    private void toastOnUi(final String msg) {
        runOnUiThread(new Runnable() {
            public void run() {
                Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show();
            }
        });
    }

    private static String sanitizeName(String name) {
        if (name == null || name.trim().length() == 0) return "音频片段.wav";
        String n = name.replaceAll("[\\\\/:*?\"<>|\r\n]", "_").trim();
        if (n.length() > 120) n = n.substring(0, 120);
        return n;
    }

    private static String mimeOf(String name) {
        String n = name.toLowerCase();
        if (n.endsWith(".mp3")) return "audio/mpeg";
        if (n.endsWith(".m4a") || n.endsWith(".aac") || n.endsWith(".mp4")) return "audio/mp4";
        if (n.endsWith(".wav")) return "audio/wav";
        if (n.endsWith(".ogg")) return "audio/ogg";
        if (n.endsWith(".flac")) return "audio/flac";
        return "application/octet-stream";
    }

    private synchronized void abortSaveInternal() {
        if (pendingOut != null) {
            try { pendingOut.close(); } catch (Exception e) { }
            pendingOut = null;
        }
        if (pendingFile != null) {
            try { pendingFile.delete(); } catch (Exception e) { }
            pendingFile = null;
        }
        pendingName = null;
        pendingMime = null;
    }

    /** 暴露给页面 JS 的原生能力；对象名固定为 window.AudioForge。 */
    private final class NativeBridge {

        @JavascriptInterface
        public boolean isNative() { return true; }

        @JavascriptInterface
        public synchronized boolean beginSave(String name) {
            abortSaveInternal();
            try {
                pendingName = sanitizeName(name);
                pendingMime = mimeOf(pendingName);
                pendingFile = File.createTempFile("af_export_", ".bin", getCacheDir());
                pendingOut = new FileOutputStream(pendingFile);
                return true;
            } catch (Exception e) {
                Log.e(TAG, "beginSave 失败", e);
                abortSaveInternal();
                return false;
            }
        }

        @JavascriptInterface
        public synchronized boolean appendSave(String b64) {
            if (pendingOut == null) return false;
            try {
                byte[] data = Base64.decode(b64, Base64.NO_WRAP);
                pendingOut.write(data);
                return true;
            } catch (Exception e) {
                Log.e(TAG, "appendSave 失败", e);
                abortSaveInternal();
                return false;
            }
        }

        @JavascriptInterface
        public synchronized boolean endSave() {
            if (pendingOut == null) return false;
            try { pendingOut.flush(); pendingOut.close(); } catch (Exception e) { }
            pendingOut = null;
            if (pendingFile == null || pendingFile.length() == 0) {
                abortSaveInternal();
                return false;
            }
            final String name = pendingName;
            final String mime = pendingMime;
            runOnUiThread(new Runnable() {
                public void run() {
                    try {
                        Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                        i.addCategory(Intent.CATEGORY_OPENABLE);
                        i.setType(mime);
                        i.putExtra(Intent.EXTRA_TITLE, name);
                        startActivityForResult(i, REQ_SAVE);
                    } catch (Exception e) {
                        try {
                            Intent i2 = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                            i2.addCategory(Intent.CATEGORY_OPENABLE);
                            i2.setType("application/octet-stream");
                            i2.putExtra(Intent.EXTRA_TITLE, name);
                            startActivityForResult(i2, REQ_SAVE);
                        } catch (Exception e2) {
                            abortSaveInternal();
                            toastOnUi("无法打开保存对话框：" + e2.getMessage());
                        }
                    }
                }
            });
            return true;
        }

        @JavascriptInterface
        public synchronized void abortSave() { abortSaveInternal(); }
    }
}
