package com.audiograbber.app

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebSettings
import android.webkit.WebView
import android.widget.BaseAdapter
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.ListView
import android.widget.TextView
import android.widget.Toast
import org.json.JSONArray
import kotlin.concurrent.thread

class MainActivity : Activity() {

    private lateinit var urlEdit: EditText
    private lateinit var waitEdit: EditText
    private lateinit var webView: WebView
    private lateinit var listView: ListView
    private lateinit var logText: TextView
    private lateinit var hintText: TextView

    private val items = LinkedHashMap<String, MediaItem>()
    private val checked = HashSet<String>()
    private lateinit var adapter: MediaAdapter

    /** 下载成功后的音频（key = 媒体 URL），用于「剪辑音质」入口。 */
    private data class SavedAudio(val uri: Uri, val name: String)
    private val savedFiles = java.util.concurrent.ConcurrentHashMap<String, SavedAudio>()

    private var sniffer: MediaSniffer? = null
    private val handler = Handler(Looper.getMainLooper())
    private var nudgeRunner: Runnable? = null
    private var stopRunner: Runnable? = null

    private var currentUrl = ""
    private var shareTitle = ""      // 从分享文案里认出的歌名，用来给文件命名

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        urlEdit = findViewById(R.id.url_edit)
        waitEdit = findViewById(R.id.wait_edit)
        webView = findViewById(R.id.webview)
        listView = findViewById(R.id.list)
        logText = findViewById(R.id.log)
        hintText = findViewById(R.id.hint)

        adapter = MediaAdapter()
        listView.adapter = adapter
        logText.movementMethod = android.text.method.ScrollingMovementMethod.getInstance()

        setupWebView()
        bindButtons()

        urlEdit.setOnEditorActionListener { _, _, _ ->
            findViewById<Button>(R.id.btn_start).performClick()
            true
        }

        log("就绪：把网址或分享文案粘贴到上面，点【开始】；也可以直接在音乐 App 里分享到本应用。")
        handleIntent(intent)
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    // ---------------- 分享 / 外部链接 ----------------
    private fun handleIntent(intent: Intent?) {
        val text = intent?.getStringExtra(Intent.EXTRA_TEXT)
            ?: intent?.dataString
            ?: return
        val url = UrlUtil.extractUrl(text) ?: return
        shareTitle = UrlUtil.extractTitle(text, url)
        urlEdit.setText(url)
        log("[*] 识别到链接：$url")
        if (shareTitle.isNotBlank()) log("[*] 歌曲名：$shareTitle（下载时用它命名）")
        startFetch(url)
    }

    // ---------------- 界面 ----------------
    private fun bindButtons() {
        findViewById<Button>(R.id.btn_start).setOnClickListener {
            val raw = urlEdit.text.toString().trim()
            if (raw.isBlank()) {
                toast("先填网址")
                return@setOnClickListener
            }
            val url = UrlUtil.extractUrl(raw) ?: raw
            if (url != raw) {
                urlEdit.setText(url)
                shareTitle = UrlUtil.extractTitle(raw, url)
                if (shareTitle.isNotBlank()) log("[*] 歌曲名：$shareTitle")
            }
            startFetch(url)
        }
        findViewById<Button>(R.id.btn_clear).setOnClickListener {
            urlEdit.setText("")
            shareTitle = ""
            items.clear()
            checked.clear()
            refresh()
            log("[*] 已清空。")
        }
        findViewById<Button>(R.id.btn_all).setOnClickListener {
            checked.clear()
            items.keys.forEach { checked.add(it) }
            refresh()
        }
        findViewById<Button>(R.id.btn_download).setOnClickListener { downloadSelected() }
        findViewById<Button>(R.id.btn_stop).setOnClickListener { stopWaiting() }
    }

    private fun setupWebView() {
        val s = webView.settings
        s.javaScriptEnabled = true
        s.domStorageEnabled = true
        s.mediaPlaybackRequiresUserGesture = false      // 允许自动播放，才能逼出懒加载的音频
        s.mixedContentMode = 2                          // MIXED_CONTENT_COMPATIBILITY
        s.loadWithOverviewMode = true
        s.useWideViewPort = true
        s.userAgentString = Downloader.UA               // 用桌面 UA，和电脑端验证过的表现一致
        s.cacheMode = WebSettings.LOAD_DEFAULT

        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)

        sniffer = MediaSniffer(
            onMediaFound = { item ->
                runOnUiThread {
                    if (!items.containsKey(item.url)) {
                        items[item.url] = item
                        checked.add(item.url)           // 默认勾上，省一步
                        refresh()
                    }
                }
            },
            onLog = { msg -> runOnUiThread { log(msg) } }
        )
        webView.webViewClient = sniffer!!
    }

    // ---------------- 抓取 ----------------
    private fun startFetch(url: String) {
        stopWaiting()
        items.clear()
        checked.clear()
        sniffer?.reset()
        refresh()
        currentUrl = url
        log("[*] 开始抓取：$url")
        webView.loadUrl(url)
        startNudge()
    }

    private fun startNudge() {
        val seconds = waitEdit.text.toString().toIntOrNull() ?: 30
        val deadline = System.currentTimeMillis() + seconds * 1000L

        nudgeRunner?.let { handler.removeCallbacks(it) }
        stopRunner?.let { handler.removeCallbacks(it) }

        val runner = object : Runnable {
            override fun run() {
                if (System.currentTimeMillis() > deadline) {
                    stopWaiting()
                    return
                }
                nudge()
                handler.postDelayed(this, 2500)
            }
        }
        nudgeRunner = runner
        handler.postDelayed(runner, 1500)

        stopRunner = Runnable { finishRound() }
        handler.postDelayed(stopRunner!!, seconds * 1000L)
    }

    /** 触发页面里的音视频元素播放 + 滚动，把懒加载的音频“逼”出来。 */
    private fun nudge() {
        val js = ("(function(){var els=document.querySelectorAll('audio,video');var n=0;" +
                "els.forEach(function(e){try{if(e.preload==='none'){e.preload='auto';e.load();}" +
                "e.muted=true;var p=e.play();if(p&&p.catch){p.catch(function(){})}n++;}catch(err){}});" +
                "try{window.scrollTo(0,Math.min(window.scrollY+500,document.body.scrollHeight));}catch(err){}" +
                "return n;})()")
        webView.evaluateJavascript(js) { v ->
            val n = v?.trim('"')?.toIntOrNull()
            if (n != null && n > 0 && items.isEmpty()) {
                log("[*] 已触发 $n 个音视频元素播放")
            }
        }
    }

    private fun stopWaiting() {
        nudgeRunner?.let { handler.removeCallbacks(it) }
        stopRunner?.let { handler.removeCallbacks(it) }
        nudgeRunner = null
        stopRunner = null
    }

    /** 一轮结束：把 mp4 装纯音频的条目归回音频，并给个汇总。 */
    private fun finishRound() {
        stopWaiting()
        val infoJs = ("(function(){var out=[];" +
                "[].slice.call(document.querySelectorAll('audio,video')).forEach(function(e){" +
                "try{out.push({tag:e.tagName,src:(e.currentSrc||e.src||'').split('?')[0]," +
                "vw:(typeof e.videoWidth==='number'?e.videoWidth:-1)});}catch(err){}});" +
                "return JSON.stringify(out);})()")
        webView.evaluateJavascript(infoJs) { v ->
            val raw = v?.trim('"')?.replace("\\\"", "\"")?.replace("\\\\", "\\")
            if (!raw.isNullOrBlank()) {
                try {
                    val arr = JSONArray(raw)
                    for (i in 0 until arr.length()) {
                        val o = arr.getJSONObject(i)
                        val src = o.optString("src", "")
                        val tag = o.optString("tag", "")
                        val vw = o.optInt("vw", -1)
                        if (src.isBlank()) continue
                        for (item in items.values) {
                            if (item.url.split("?")[0] == src) {
                                val pure = tag.equals("AUDIO", true) || vw == 0
                                if (pure && item.kind == "video") {
                                    item.kind = "audio"
                                    item.audioOnly = true
                                    log("[*] 这条实际是纯音频（mp4 容器无画面），已归入音频")
                                }
                            }
                        }
                    }
                } catch (e: Exception) {
                    // 解析失败就算了，不影响主流程
                }
            }
            refresh()
            val n = items.size
            log(if (n == 0) {
                "[!] 这一轮没抓到媒体。可以调大等待秒数，或在上面的网页里手动点一下播放。"
            } else {
                "[√] 抓到 $n 个媒体，勾选后点【下载选中】。"
            })
        }
    }

    // ---------------- 下载 ----------------
    private fun downloadSelected() {
        val selected = items.values.filter { checked.contains(it.url) }
        if (selected.isEmpty()) {
            toast("先勾选要下载的文件")
            return
        }
        val page = currentUrl
        val title = shareTitle
        thread {
            var okCount = 0
            for (item in selected) {
                val name = fileNameFor(item, title)
                runOnUiThread { log("[*] 开始下载：$name") }
                val (ok, info) = Downloader.save(this@MainActivity, item, page, name) { uri ->
                    savedFiles[item.url] = SavedAudio(uri, name)
                }
                if (ok) okCount++
                runOnUiThread {
                    log(if (ok) "[√] 已保存：$info · 该条目现在可以点「剪辑音质」" else "[×] $info")
                    toast(if (ok) "已保存：$info" else "下载失败：$info")
                    refresh()
                }
            }
            runOnUiThread {
                log("[√] 完成 $okCount/${selected.size}" +
                    if (okCount > 0) " · 点列表里的「剪辑音质」即可剪切 / 调节音质" else "")
            }
        }
    }

    private fun fileNameFor(item: MediaItem, title: String): String {
        val baseName = item.name.substringBeforeLast('.')
        val base = if (UrlUtil.isGenericName(item.name) && title.isNotBlank()) {
            title
        } else if (baseName.isNotBlank()) {
            baseName
        } else {
            title.ifBlank { "media" }
        }
        val ext = UrlUtil.guessExt(item.url, item.mime, item.audioOnly)
        return base + ext
    }

    // ---------------- 列表 / 日志 ----------------
    private fun refresh() {
        adapter.notifyDataSetChanged()
        hintText.text = if (items.isEmpty()) "尚未捕获到媒体" else "已捕获 ${items.size} 个（勾选后下载）"
    }

    private fun log(msg: String) {
        runOnUiThread {
            val line = "[${android.text.format.DateFormat.format("HH:mm:ss", System.currentTimeMillis())}] $msg"
            logText.append("\n$line")
            android.util.Log.d("AudioGrabber", msg)
        }
    }

    private fun toast(msg: String) {
        runOnUiThread { Toast.makeText(this, msg, Toast.LENGTH_SHORT).show() }
    }

    override fun onDestroy() {
        stopWaiting()
        webView.destroy()
        super.onDestroy()
    }

    private inner class MediaAdapter : BaseAdapter() {
        override fun getCount(): Int = items.size
        override fun getItem(position: Int): MediaItem = items.values.elementAt(position)
        override fun getItemId(position: Int): Long = position.toLong()

        override fun getView(position: Int, convertView: View?, parent: ViewGroup?): View {
            val v = convertView ?: LayoutInflater.from(this@MainActivity)
                .inflate(R.layout.item_media, parent, false)
            val item = getItem(position)
            val cb = v.findViewById<CheckBox>(R.id.cb)
            val name = v.findViewById<TextView>(R.id.name)
            val meta = v.findViewById<TextView>(R.id.meta)
            val editBtn = v.findViewById<Button>(R.id.btn_edit)

            val saved = savedFiles[item.url]
            editBtn.visibility = if (saved != null) View.VISIBLE else View.GONE
            editBtn.setOnClickListener {
                val target = savedFiles[item.url] ?: return@setOnClickListener
                try {
                    val i = Intent(this@MainActivity, AudioEditorActivity::class.java)
                    i.putExtra("audio_uri", target.uri.toString())
                    i.putExtra("audio_name", target.name)
                    startActivity(i)
                } catch (e: Exception) {
                    toast("打开剪辑失败：" + (e.message ?: "未知错误"))
                }
            }

            cb.setOnCheckedChangeListener(null)
            cb.isChecked = checked.contains(item.url)
            cb.setOnCheckedChangeListener { _, isChecked ->
                if (isChecked) checked.add(item.url) else checked.remove(item.url)
            }
            name.text = item.name
            val kindLabel = when (item.kind) {
                "audio" -> "音频"
                "video" -> "视频"
                "hls" -> "流媒体"
                else -> "其他"
            }
            meta.text = "$kindLabel · ${item.sizeText()} · ${item.mime}"
            return v
        }
    }
}
