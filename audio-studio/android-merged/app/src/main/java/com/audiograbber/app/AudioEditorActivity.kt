package com.audiograbber.app

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream
import kotlin.concurrent.thread

/**
 * 音频剪辑 / 音质增强页面。
 *
 * 由 MainActivity 在「下载选中」成功之后启动，把刚保存的音频通过
 * AudioForgeSource 分块交给内嵌的 AudioForge 页面自动载入；导出结果通过
 * AudioForgeSink 写进私有缓存，再用系统「保存到」(SAF) 写到用户选的目录。
 *
 * 这个页面本身不发任何网络请求：WebViewClient 会拦掉所有 http/https 加载。
 * 联网权限只属于提取器模块（抓网页媒体需要），编辑模块完全本地计算。
 */
class AudioEditorActivity : Activity() {

    companion object {
        private const val REQ_SAVE = 7102
        private const val REQ_PICK = 7103
        private const val CHUNK = 96 * 1024
        private const val MAX_BYTES = 80 * 1024 * 1024
    }

    private lateinit var webView: WebView
    private var sourceName = "提取的音频.mp3"
    private var sourceMime = "audio/mpeg"
    private var sourceSize = 0
    private var chunks: List<String> = emptyList()
    private var pickCallback: ValueCallback<Array<Uri>>? = null

    private var cacheFile: File? = null
    private var saveName = "音频片段.wav"
    private var outStream: FileOutputStream? = null
    private val sinkLock = Any()

    // ───────────────────────── 生命周期 ─────────────────────────
    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        sourceName = intent.getStringExtra("audio_name") ?: sourceName
        sourceMime = mimeOf(sourceName)

        val root = FrameLayout(this)
        webView = WebView(this)
        root.addView(webView, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        setContentView(root)

        val s = webView.settings
        s.javaScriptEnabled = true
        s.domStorageEnabled = true
        s.allowFileAccess = true
        s.allowContentAccess = true
        s.cacheMode = WebSettings.LOAD_NO_CACHE
        s.mediaPlaybackRequiresUserGesture = false

        webView.addJavascriptInterface(SourceBridge(), "AudioForgeSource")
        webView.addJavascriptInterface(SinkBridge(), "AudioForgeSink")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, req: WebResourceRequest): Boolean {
                val scheme = req.url?.scheme ?: return true
                return scheme != "file" && scheme != "data" && scheme != "blob"
            }

            override fun shouldInterceptRequest(view: WebView, req: WebResourceRequest): WebResourceResponse? {
                val scheme = req.url?.scheme ?: return null
                if (scheme == "http" || scheme == "https") {
                    // 编辑页零网络：任何外部请求都直接拦掉，返回空响应
                    return WebResourceResponse(
                        "text/plain", "utf-8", 403, "blocked",
                        mutableMapOf("Access-Control-Allow-Origin" to "*"),
                        ByteArrayInputStream(ByteArray(0))
                    )
                }
                return null
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams
            ): Boolean {
                pickCallback?.onReceiveValue(null)
                pickCallback = callback
                return try {
                    val i = Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "audio/*"
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, false)
                    }
                    startActivityForResult(Intent.createChooser(i, "选择音频文件"), REQ_PICK)
                    true
                } catch (e: Exception) {
                    pickCallback = null
                    false
                }
            }
        }

        val uriStr = intent.getStringExtra("audio_uri")
        if (uriStr.isNullOrBlank()) {
            toast("没有收到要剪辑的音频，请先下载选中一条音频。")
            // 仍然打开页面，允许用户自己选文件
            webView.loadUrl("file:///android_asset/AudioForge.html")
            return
        }
        toast("正在载入音频…")
        thread { loadSource(Uri.parse(uriStr)) }
    }

    private fun loadSource(uri: Uri) {
        try {
            val bytes = contentResolver.openInputStream(uri)?.use { it.readBytes() }
                ?: throw IllegalStateException("无法读取音频内容")
            if (bytes.isEmpty()) throw IllegalStateException("音频文件为空")
            if (bytes.size > MAX_BYTES) throw IllegalStateException("音频超过 80 MB，建议先在电脑上剪辑")

            val list = ArrayList<String>((bytes.size + CHUNK - 1) / CHUNK)
            var off = 0
            while (off < bytes.size) {
                val end = minOf(off + CHUNK, bytes.size)
                list.add(android.util.Base64.encodeToString(bytes.copyOfRange(off, end), android.util.Base64.NO_WRAP))
                off = end
            }
            chunks = list
            sourceSize = bytes.size
            runOnUiThread { webView.loadUrl("file:///android_asset/AudioForge.html") }
        } catch (e: Exception) {
            runOnUiThread {
                toast("读取音频失败：" + (e.message ?: "未知错误"))
                webView.loadUrl("file:///android_asset/AudioForge.html")
            }
        }
    }

    // ───────────────────────── JS 桥：音频来源 ─────────────────────────
    private inner class SourceBridge {
        @JavascriptInterface
        fun getMeta(): String = JSONObject().apply {
            put("name", sourceName)
            put("mime", sourceMime)
            put("size", sourceSize)
            put("chunks", chunks.size)
            put("token", "src-" + sourceSize + "-" + chunks.size)
        }.toString()

        @JavascriptInterface
        fun getChunk(index: Int): String =
            if (index in 0 until chunks.size) chunks[index] else ""

        @JavascriptInterface
        fun goBack() = runOnUiThread { finish() }

        @JavascriptInterface
        fun notify(msg: String) {
            android.util.Log.d("AudioEditor", "host: $msg")
        }
    }

    // ───────────────────────── JS 桥：导出保存 ─────────────────────────
    private inner class SinkBridge {
        @JavascriptInterface
        fun beginSave(name: String): Boolean = try {
            synchronized(sinkLock) {
                outStream?.close()
                cacheFile?.delete()
                saveName = name
                val f = File(cacheDir, "af_export_" + System.currentTimeMillis() + ".bin")
                cacheFile = f
                outStream = FileOutputStream(f)
            }
            true
        } catch (e: Exception) {
            android.util.Log.e("AudioEditor", "beginSave", e)
            false
        }

        @JavascriptInterface
        fun appendSave(b64: String): Boolean = try {
            val bytes = android.util.Base64.decode(b64, android.util.Base64.NO_WRAP)
            synchronized(sinkLock) {
                val o = outStream ?: return false
                o.write(bytes)
            }
            true
        } catch (e: Exception) {
            false
        }

        @JavascriptInterface
        fun endSave(): Boolean = try {
            synchronized(sinkLock) {
                outStream?.flush()
                outStream?.close()
                outStream = null
            }
            runOnUiThread { openSaveDialog() }
            true
        } catch (e: Exception) {
            false
        }

        @JavascriptInterface
        fun abortSave(): Boolean = try {
            synchronized(sinkLock) {
                outStream?.close()
                outStream = null
                cacheFile?.delete()
            }
            true
        } catch (e: Exception) {
            false
        }
    }

    private fun openSaveDialog() {
        try {
            val i = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = mimeOf(saveName)
                putExtra(Intent.EXTRA_TITLE, saveName)
            }
            @Suppress("DEPRECATION")
            startActivityForResult(i, REQ_SAVE)
        } catch (e: Exception) {
            toast("无法打开保存对话框：" + (e.message ?: "未知错误"))
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_PICK) {
            val cb = pickCallback
            pickCallback = null
            val uri = data?.data
            cb?.onReceiveValue(if (resultCode == RESULT_OK && uri != null) arrayOf(uri) else null)
            return
        }
        if (requestCode != REQ_SAVE) return
        val target = data?.data
        if (resultCode != RESULT_OK || target == null) {
            toast("已取消保存")
            return
        }
        val name = saveName
        thread {
            val ok = try {
                val src = cacheFile
                if (src == null || !src.exists()) false
                else contentResolver.openOutputStream(target)?.use { o ->
                    src.inputStream().use { i -> i.copyTo(o) }
                    true
                } ?: false
            } catch (e: Exception) {
                android.util.Log.e("AudioEditor", "save", e)
                false
            }
            runOnUiThread {
                toast(if (ok) "已保存：$name（原文件保留不变）" else "保存失败，可点页面里的按钮重试")
            }
        }
    }

    override fun onDestroy() {
        try { synchronized(sinkLock) { outStream?.close() } } catch (_: Exception) { }
        webView.destroy()
        super.onDestroy()
    }

    private fun mimeOf(name: String): String {
        val ext = name.substringAfterLast('.', "").lowercase()
        return when (ext) {
            "mp3" -> "audio/mpeg"
            "m4a", "mp4", "aac" -> "audio/mp4"
            "wav" -> "audio/wav"
            "flac" -> "audio/flac"
            "ogg", "opus" -> "audio/ogg"
            else -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
        }
    }

    private fun toast(msg: String) {
        runOnUiThread { Toast.makeText(this, msg, Toast.LENGTH_SHORT).show() }
    }
}
