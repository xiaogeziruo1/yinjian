package com.audiograbber.app

import java.util.Locale

/** 从分享文案里挑链接、猜名字、判断是不是媒体资源。 */
object UrlUtil {

    private val URL_RE = Regex("""https?://[^\s，,、；;"'）)】\]《]+""")
    private val TITLE_RE = Regex("""[《【]([^》】]{1,40})[】》]""")

    private val AUDIO_EXT = listOf(
        ".mp3", ".m4a", ".aac", ".wav", ".ogg", ".oga", ".opus", ".flac",
        ".wma", ".aiff", ".aif", ".m4b", ".mka", ".amr", ".ape", ".weba"
    )
    private val VIDEO_EXT = listOf(
        ".mp4", ".webm", ".mkv", ".mov", ".m4v", ".ts", ".flv", ".avi",
        ".mpeg", ".mpg", ".3gp", ".ogv", ".f4v"
    )
    private val HLS_EXT = listOf(".m3u8", ".m3u")

    /** 从任意文本里取出第一个 http(s) 链接。 */
    fun extractUrl(text: String?): String? {
        if (text.isNullOrBlank()) return null
        val m = URL_RE.find(text) ?: return null
        return m.value.trimEnd('.', ',', ';', ':', '!', '?', '，', '。', '、', ')', '）')
    }

    /** 从分享文案里取出歌曲名（优先《》内的文字）。 */
    fun extractTitle(text: String?, url: String? = null): String {
        var t = text.orEmpty()
        if (!url.isNullOrBlank()) t = t.replace(url, "")
        t = t.replace(Regex("""https?://\S+"""), "")
        t = t.replace(Regex("""[@＠]\S*"""), "")
        val m = TITLE_RE.find(t)
        var name = if (m != null) {
            m.groupValues[1]
        } else {
            t.replace(Regex("""[《》【】\[\]()（）“”"'’‘]"""), "")
        }
        name = name.trim().trim('-', '—', '·', '|', '.', ' ', '\n', '\t')
        name = Regex("""[<>:"/\\|?*]""").replace(name, "_")
        return name.take(60)
    }

    /** 路径里的扩展名（小写，带点）。 */
    fun extOf(url: String): String {
        val path = url.substringBefore('?').substringBefore('#')
        val i = path.lastIndexOf('.')
        if (i < 0) return ""
        val ext = path.substring(i).lowercase(Locale.US)
        return if (ext.length in 3..5) ext else ""
    }

    /** 光看 URL 像不像媒体（用来决定要不要代理这个请求）。 */
    fun looksLikeMedia(url: String): Boolean {
        val ext = extOf(url)
        if (ext in AUDIO_EXT || ext in VIDEO_EXT || ext in HLS_EXT) return true
        val p = url.lowercase(Locale.US)
        // 抖音/汽水音乐的 CDN 常见路径特征（扩展名常常不在末尾）
        return p.contains("/video/tos/") || p.contains("/audio/") ||
                p.contains("douyinvod") || p.contains("byteimg") && p.contains("music") ||
                p.contains(".m4a") || p.contains(".mp3") || p.contains(".mp4")
    }

    fun isMediaMime(mime: String?): Boolean {
        val m = mime?.substringBefore(';')?.trim()?.lowercase(Locale.US) ?: return false
        return m.startsWith("audio/") || m.startsWith("video/") ||
                m == "application/octet-stream" || m == "binary/octet-stream"
    }

    /** 按 MIME / URL 推断该存成什么扩展名。 */
    fun guessExt(url: String, mime: String?, audioOnly: Boolean = false): String {
        val ext = extOf(url)
        if (ext.isNotEmpty() && ext !in HLS_EXT) {
            // 纯音频的 mp4 容器改存成 .m4a，播放器更好认
            return if (audioOnly && ext in listOf(".mp4", ".mkv", ".mov", ".webm")) ".m4a" else ext
        }
        val m = mime?.substringBefore(';')?.trim()?.lowercase(Locale.US).orEmpty()
        return when {
            m == "audio/mpeg" || m == "audio/mp3" -> ".mp3"
            m == "audio/mp4" || m == "audio/x-m4a" -> ".m4a"
            m == "audio/aac" -> ".aac"
            m == "audio/wav" || m == "audio/x-wav" -> ".wav"
            m == "audio/ogg" || m == "audio/opus" -> ".ogg"
            m == "audio/flac" || m == "audio/x-flac" -> ".flac"
            m == "video/mp4" -> if (audioOnly) ".m4a" else ".mp4"
            m == "video/webm" -> if (audioOnly) ".m4a" else ".webm"
            m.startsWith("audio/") -> ".m4a"
            else -> ".mp3"
        }
    }

    /** 是不是 media.m4a 这种没信息量的名字。 */
    fun isGenericName(name: String): Boolean {
        val base = name.substringBeforeLast('.').lowercase(Locale.US)
        if (base.isBlank()) return true
        val generic = listOf(
            "media", "audio", "track", "stream", "play", "song", "file",
            "download", "index", "music", "sound", "voice", "bgm"
        )
        for (g in generic) {
            if (base == g || (base.startsWith(g) && base.length <= g.length + 3)) return true
        }
        return base.length <= 3 && base.all { it.isLetterOrDigit() }
    }
}
