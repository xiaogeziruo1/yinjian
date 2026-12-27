package com.audiograbber.app

import android.graphics.Bitmap
import android.net.Uri
import android.util.Log
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import okhttp3.OkHttpClient
import okhttp3.Request
import java.util.Locale
import java.util.concurrent.TimeUnit

data class MediaItem(
    val url: String,
    val mime: String,
    var size: Long = 0L,
    val headers: Map<String, String> = emptyMap(),
    var name: String = "",
    var kind: String = "audio",
    var audioOnly: Boolean = false
) {
    fun sizeText(): String = if (size > 0) {
        when {
            size >= 1024 * 1024 -> String.format(Locale.US, "%.1f MB", size / 1048576.0)
            else -> String.format(Locale.US, "%.0f KB", size / 1024.0)
        }
    } else "-"
}

/**
 * 接管 WebView 的每一个请求 —— 这就是手机版的「F12 → 网络 → 媒体」。
 *
 * 做法：凡是看着像媒体的请求，我们用自己的 OkHttp 发一遍，
 * 这样既拿到了响应头（Content-Type / 大小），也能把内容原样交还给 WebView 让它继续播放。
 */
class MediaSniffer(
    private val onMediaFound: (MediaItem) -> Unit,
    private val onLog: (String) -> Unit
) : WebViewClient() {

    private val client = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build()

    /** 已经记下来的媒体 URL，避免重复回调。 */
    private val seen = HashSet<String>()

    /** 换下一个链接时清掉记录。 */
    fun reset() {
        seen.clear()
    }

    override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
        val url = request?.url?.toString().orEmpty()
        val scheme = Uri.parse(url).scheme?.lowercase(Locale.US).orEmpty()
        // 拦住「唤起 App」这类跳转（intent://、douyin://、market://…），否则页面会被切走
        if (scheme != "http" && scheme != "https") {
            onLog("[!] 已拦截外部跳转：$url")
            return true
        }
        return false
    }

    override fun shouldInterceptRequest(
        view: WebView?,
        request: WebResourceRequest?
    ): WebResourceResponse? {
        val req = request ?: return null
        if (req.method != "GET") return null
        val url = req.url?.toString() ?: return null
        if (!UrlUtil.looksLikeMedia(url)) return null
        return proxy(req, url)
    }

    private fun proxy(req: WebResourceRequest, url: String): WebResourceResponse? {
        val reqHeaders = req.requestHeaders
        return try {
            val b = Request.Builder().url(url).get()
            for ((k, v) in reqHeaders) {
                // 不传 Accept-Encoding：交给 OkHttp 自己处理压缩，避免拿到压缩数据再解压一次
                if (k.equals("Accept-Encoding", ignoreCase = true)) continue
                b.header(k, v)
            }
            if (!reqHeaders.keys.any { it.equals("Cookie", ignoreCase = true) }) {
                val cookie = CookieManager.getInstance().getCookie(url)
                if (!cookie.isNullOrBlank()) b.header("Cookie", cookie)
            }
            val resp = client.newCall(b.build()).execute()
            val mime = resp.header("Content-Type")?.substringBefore(';')?.trim().orEmpty()
            val code = resp.code
            val isMedia = (code in 200..299) &&
                    (UrlUtil.isMediaMime(mime) || UrlUtil.looksLikeMedia(url))

            if (isMedia && !seen.contains(url)) {
                seen.add(url)
                val size = resp.header("Content-Length")?.toLongOrNull()
                    ?: resp.header("x-file-size")?.toLongOrNull() ?: 0L
                val kind = when {
                    mime.startsWith("audio/") -> "audio"
                    mime.startsWith("video/") -> "video"
                    UrlUtil.extOf(url) in listOf(".m3u8", ".m3u") -> "hls"
                    else -> "other"
                }
                val path = Uri.parse(url).path.orEmpty()
                val fileName = path.substringAfterLast('/').substringBefore('?').ifBlank { "media" }
                val item = MediaItem(
                    url = url,
                    mime = mime,
                    size = size,
                    headers = HashMap(reqHeaders),
                    name = fileName,
                    kind = kind
                )
                onLog("[+] 捕获媒体：$fileName ($mime)")
                onMediaFound(item)
            }

            // 把响应原样交还给 WebView（否则页面里的音频就播不了了）
            val headers = HashMap<String, String>()
            for (i in 0 until resp.headers.size) {
                val k = resp.headers.name(i)
                val v = resp.headers.value(i)
                if (k.equals("Content-Encoding", ignoreCase = true)) continue
                if (k.equals("Content-Length", ignoreCase = true)) continue
                headers[k] = v
            }
            val stream = resp.body?.byteStream()
            if (stream == null) {
                resp.close()
                return null
            }
            WebResourceResponse(
                mime.ifBlank { "application/octet-stream" },
                "utf-8",
                code,
                resp.message.ifBlank { "OK" },
                headers,
                stream
            )
        } catch (e: Exception) {
            Log.w(TAG, "代理请求失败 $url", e)
            onLog("[!] 请求失败（已交给浏览器重试）：${e.javaClass.simpleName}")
            null
        }
    }

    override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
        onLog("[*] 打开页面：$url")
    }

    override fun onPageFinished(view: WebView?, url: String?) {
        onLog("[*] 页面加载完成")
    }

    companion object {
        private const val TAG = "MediaSniffer"
    }
}
