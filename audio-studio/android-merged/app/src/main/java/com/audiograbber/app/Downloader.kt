package com.audiograbber.app

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.util.concurrent.TimeUnit

object Downloader {

    private val client = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .followRedirects(true)
        .build()

    /** 下载并保存到「音乐/AudioGrabber」，返回 (是否成功, 说明/路径)。 */
    fun save(
        context: Context,
        item: MediaItem,
        pageUrl: String,
        displayName: String,
        onProgress: (Long, Long) -> Unit = { _, _ -> },
        onSaved: (Uri) -> Unit = {}
    ): Pair<Boolean, String> {
        val req = Request.Builder().url(item.url).get()
            .header("User-Agent", UA)
            .header("Referer", pageUrl.ifBlank { item.url })
            .header("Accept", "*/*")
        val cookie = item.headers.entries.firstOrNull {
            it.key.equals("Cookie", ignoreCase = true)
        }?.value
        if (!cookie.isNullOrBlank()) req.header("Cookie", cookie)

        val resp = try {
            client.newCall(req.build()).execute()
        } catch (e: Exception) {
            return false to "下载失败：${e.message}"
        }
        if (!resp.isSuccessful) {
            resp.close()
            return false to "服务器返回 ${resp.code}"
        }
        val body = resp.body
        if (body == null) {
            resp.close()
            return false to "响应为空"
        }
        val total = body.contentLength()

        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                saveViaMediaStore(context, displayName, item, body.byteStream(), total, onProgress, onSaved)
            } else {
                saveLegacy(context, displayName, body.byteStream(), total, onProgress, onSaved)
            }
        } catch (e: Exception) {
            false to "保存失败：${e.message}"
        } finally {
            resp.close()
        }
    }

    private fun saveViaMediaStore(
        context: Context,
        displayName: String,
        item: MediaItem,
        input: java.io.InputStream,
        total: Long,
        onProgress: (Long, Long) -> Unit,
        onSaved: (Uri) -> Unit = {}
    ): Pair<Boolean, String> {
        val values = ContentValues().apply {
            put(MediaStore.Audio.Media.DISPLAY_NAME, displayName)
            put(MediaStore.Audio.Media.MIME_TYPE,
                if (item.audioOnly) "audio/mp4" else item.mime.ifBlank { "audio/mpeg" })
            put(MediaStore.Audio.Media.RELATIVE_PATH,
                Environment.DIRECTORY_MUSIC + File.separator + "AudioGrabber")
            put(MediaStore.Audio.Media.IS_PENDING, 1)
        }
        val resolver = context.contentResolver
        val uri = resolver.insert(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, values)
            ?: return false to "无法创建文件"
        try {
            resolver.openOutputStream(uri)?.use { out ->
                val buf = ByteArray(1 shl 16)
                var got = 0L
                while (true) {
                    val n = input.read(buf)
                    if (n <= 0) break
                    out.write(buf, 0, n)
                    got += n
                    onProgress(got, total)
                }
            } ?: return false to "无法写入文件"
        } catch (e: Exception) {
            resolver.delete(uri, null, null)
            throw e
        }
        values.clear()
        values.put(MediaStore.Audio.Media.IS_PENDING, 0)
        resolver.update(uri, values, null, null)
        try { onSaved(uri) } catch (_: Exception) { }
        return true to "音乐/AudioGrabber/$displayName"
    }

    private fun saveLegacy(
        context: Context,
        displayName: String,
        input: java.io.InputStream,
        total: Long,
        onProgress: (Long, Long) -> Unit,
        onSaved: (Uri) -> Unit = {}
    ): Pair<Boolean, String> {
        val dir = context.getExternalFilesDir(Environment.DIRECTORY_MUSIC)
            ?: return false to "存储不可用"
        val target = File(dir, displayName)
        target.outputStream().use { out ->
            val buf = ByteArray(1 shl 16)
            var got = 0L
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                out.write(buf, 0, n)
                got += n
                onProgress(got, total)
            }
        }
        try { onSaved(Uri.fromFile(target)) } catch (_: Exception) { }
        return true to target.absolutePath
    }

    const val UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"
}
