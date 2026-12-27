# -*- coding: utf-8 -*-
"""
音频工作台 —— 短视频提取器 v1.5 × 音剪 AudioForge 的本地联动入口。

原理（全部在本机，不联网）：
  1. 启动一个只绑定 127.0.0.1 的 HTTP 服务，把内嵌的 AudioForge 页面送给浏览器；
  2. 服务同时提供「最近提取的音频」和「导出结果回存」两个端点；
  3. 监听 v1.5 的默认保存目录（~/Downloads/视频提取），一旦出现新 MP3 就更新 token，
     页面轮询到变化后提示载入；也可以勾选「自动打开剪辑窗口」直接一步到位；
  4. 编辑器用 Edge/Chrome 的 --app 独立窗口打开，看起来就是一个独立应用。

原「短视频提取器 v1.5.exe」完全不被修改，点工作台里的按钮照常启动它。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import mimetypes
import os
import re
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

APP_TITLE = "音频工作台 · 短视频提取 + 剪辑增强"
DEFAULT_WATCH = os.path.join(os.path.expanduser("~"), "Downloads", "视频提取")
EXTRACTOR_CANDIDATES = [
    os.path.join(os.path.expanduser("~"), "Desktop", "短视频提取器v1.5.exe"),
    os.path.join(os.path.expanduser("~"), "Desktop", "短视频提取器 v1.5.exe"),
    os.path.join(os.path.expanduser("~"), "Downloads", "短视频提取器v1.5.exe"),
]
AUDIO_EXTS = {".mp3", ".m4a", ".aac", ".wav", ".flac", ".ogg", ".oga", ".opus", ".m4b", ".aiff", ".aif"}
MAX_EXPORT = 300 * 1024 * 1024
CHUNK = 64 * 1024


def resource_path(rel: str) -> str:
    base = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
    return os.path.join(base, rel)


def safe_filename(name: str) -> str:
    name = os.path.basename(name.replace("\\", "/"))
    name = re.sub(r'[\x00-\x1f<>:"|?*]', "_", name).strip(" .")
    if not name:
        name = "音频片段.wav"
    if len(name) > 120:
        stem, ext = os.path.splitext(name)
        name = stem[:120 - len(ext)] + ext
    return name


class WorkbenchState:
    def __init__(self, watch_dir: str):
        self.watch_dir = os.path.abspath(watch_dir)
        self.lock = threading.Lock()
        self.current: dict | None = None      # {path,name,size,mtime}
        self.token = ""
        self.pending: dict = {"token": "", "name": "", "size": 0}
        self.logs: list[str] = []
        self.on_change = None                 # UI 回调
        self.editor_open = False
        # 工作台自己导出的结果不能被当成「提取器新产出的音频」，否则自动衔接会自激
        self.exported: set[str] = set()

    @property
    def export_dir(self) -> str:
        return os.path.join(self.watch_dir, "剪辑结果")

    def mark_exported(self, p: str):
        with self.lock:
            self.exported.add(os.path.abspath(p))

    def log(self, msg: str):
        line = time.strftime("%H:%M:%S") + "  " + msg
        with self.lock:
            self.logs.append(line)
            if len(self.logs) > 200:
                self.logs.pop(0)
        try:
            print("[工作台] " + msg, flush=True)
        except Exception:
            pass  # --windowed 打包后没有控制台，stdout 可能为 None
        if self.on_change:
            try:
                self.on_change("log", msg)
            except Exception:
                pass

    @staticmethod
    def file_token(p: str, st) -> str:
        # 路径 + 纳秒时间戳 + 大小：同名同大小、同一秒内产生的两个文件也不会撞 token
        raw = "%s|%d|%d" % (os.path.abspath(p), getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9)), st.st_size)
        return hashlib.md5(raw.encode("utf-8")).hexdigest()[:16]

    def list_audio(self) -> list[dict]:
        if not os.path.isdir(self.watch_dir):
            return []
        out = []
        try:
            for n in os.listdir(self.watch_dir):
                p = os.path.join(self.watch_dir, n)
                if not os.path.isfile(p) or os.path.splitext(n)[1].lower() not in AUDIO_EXTS:
                    continue
                if os.path.abspath(p) in self.exported:
                    continue
                try:
                    st = os.stat(p)
                except OSError:
                    continue
                out.append({
                    "path": p, "name": n, "size": st.st_size,
                    "mtime": st.st_mtime,
                    "mtime_ns": getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9)),
                    "token": self.file_token(p, st),
                })
        except OSError:
            return []
        out.sort(key=lambda x: (x["mtime_ns"], x["name"]), reverse=True)
        return out[:60]

    def scan(self, initial: bool = False) -> bool:
        """返回是否发现了一个新的（运行期间产生的）音频文件。"""
        files = self.list_audio()
        if not files:
            return False
        newest = files[0]
        with self.lock:
            prev = self.current
            same = prev and prev["path"] == newest["path"] and prev.get("token") == newest["token"]
            self.current = newest
            self.token = newest["token"]
            self.pending = {"token": self.token, "name": newest["name"], "size": newest["size"]}
        if same:
            return False
        if prev is not None and not initial:
            self.log("检测到新提取的音频：" + newest["name"])
        if self.on_change:
            try:
                self.on_change("files", files)
            except Exception:
                pass
        return (not initial) and (prev is not None)

    def select(self, p: str):
        if not os.path.isfile(p):
            return False
        st = os.stat(p)
        with self.lock:
            self.current = {
                "path": p, "name": os.path.basename(p), "size": st.st_size,
                "mtime": st.st_mtime, "token": self.file_token(p, st),
            }
            self.token = self.current["token"]
            self.pending = {"token": self.token, "name": self.current["name"], "size": st.st_size}
        self.log("已选择音频：" + self.current["name"])
        if self.on_change:
            try:
                self.on_change("files", self.list_audio())
            except Exception:
                pass
        return True

    def snapshot(self):
        with self.lock:
            return dict(self.current) if self.current else None, dict(self.pending)


STATE: WorkbenchState
PORT: int = 0


def read_html() -> bytes:
    p = resource_path("AudioForge-offline.html")
    if not os.path.isfile(p):
        # 开发目录：向上找 audio-studio 根目录
        alt = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "AudioForge-offline.html")
        if os.path.isfile(alt):
            p = alt
    with open(p, "rb") as f:
        html = f.read()
    inject = (
        "<script>window.__AF_DESKTOP__=" + json.dumps({
            "audioUrl": "/__af/audio",
            "pendingUrl": "/__af/pending",
            "exportUrl": "/__af/export",
        }) + ";</script>"
    ).encode("utf-8")
    m = re.search(br"<head[^>]*>", html, re.I)
    if m:
        html = html[:m.end()] + inject + html[m.end():]
    else:
        html = inject + html
    return html


class Handler(BaseHTTPRequestHandler):
    server_version = "AudioWorkbench/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass  # 本地服务不刷屏

    def _guard(self) -> bool:
        host = (self.headers.get("Host") or "").split(":")[0].lower()
        if host not in ("127.0.0.1", "localhost", "::1"):
            self._json(403, {"error": "仅允许本机访问"})
            return False
        return True

    def _json(self, code, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if not self._guard():
            return
        path = urllib.parse.urlparse(self.path).path
        if path in ("/", "/index.html"):
            data = read_html()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)
            return
        if path == "/__af/audio":
            cur, _ = STATE.snapshot()
            if not cur or not os.path.isfile(cur["path"]):
                self.send_response(204)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            size = os.path.getsize(cur["path"])
            mime = mimetypes.guess_type(cur["name"])[0] or "application/octet-stream"
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("X-AF-Name", urllib.parse.quote(cur["name"]))
            self.send_header("X-AF-Mime", mime)
            self.send_header("X-AF-Token", STATE.token)
            self.send_header("Content-Length", str(size))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                with open(cur["path"], "rb") as f:
                    while True:
                        b = f.read(CHUNK)
                        if not b:
                            break
                        self.wfile.write(b)
            except (BrokenPipeError, ConnectionResetError):
                pass
            return
        if path == "/__af/pending":
            _, pending = STATE.snapshot()
            self._json(200, pending)
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        if not self._guard():
            return
        path = urllib.parse.urlparse(self.path).path
        if path != "/__af/export":
            self._json(404, {"ok": False, "error": "未知端点"})
            return
        try:
            n = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            n = 0
        if n <= 0 or n > MAX_EXPORT:
            # 必须把请求体读完，否则连接会错乱
            if n > 0:
                self.rfile.read(min(n, MAX_EXPORT))
            self._json(400, {"ok": False, "error": "导出数据大小不合法（空文件或超过 300 MB）"})
            return
        name = safe_filename(urllib.parse.unquote(self.headers.get("X-AF-Name") or "音频片段.wav"))
        outdir = STATE.export_dir
        os.makedirs(outdir, exist_ok=True)
        target = os.path.join(outdir, name)
        stem, ext = os.path.splitext(name)
        i = 2
        while os.path.exists(target):
            target = os.path.join(outdir, "%s_%d%s" % (stem, i, ext))
            i += 1
        tmp = target + ".part"
        try:
            remaining = n
            with open(tmp, "wb") as f:
                while remaining > 0:
                    b = self.rfile.read(min(CHUNK, remaining))
                    if not b:
                        break
                    f.write(b)
                    remaining -= len(b)
            if remaining > 0:
                raise IOError("数据接收不完整")
            os.replace(tmp, target)
        except Exception as e:
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except OSError:
                pass
            self._json(500, {"ok": False, "error": "保存失败：" + str(e)})
            return
        STATE.mark_exported(target)
        STATE.log("已保存剪辑结果：" + target)
        self._json(200, {"ok": True, "path": target})


def find_browser() -> str | None:
    cands = [
        os.path.join(os.environ.get("ProgramFiles(x86)", ""), "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(os.environ.get("ProgramFiles", ""), "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(os.environ.get("ProgramFiles", ""), "Google", "Chrome", "Application", "chrome.exe"),
        os.path.join(os.environ.get("ProgramFiles(x86)", ""), "Google", "Chrome", "Application", "chrome.exe"),
    ]
    for c in cands:
        if c and os.path.isfile(c):
            return c
    return None


def find_extractor() -> str | None:
    for c in EXTRACTOR_CANDIDATES:
        if os.path.isfile(c):
            return c
    return None


def open_editor(holder: dict):
    """用 --app 独立窗口打开编辑器；返回进程对象（失败返回 None）。"""
    url = "http://127.0.0.1:%d/" % PORT
    exe = find_browser()
    if not exe:
        webbrowser.open(url)
        STATE.log("未找到 Edge/Chrome，已用默认浏览器打开")
        holder["proc"] = None
        return None
    profile = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"),
                           "AudioWorkbench", "BrowserProfile")
    try:
        os.makedirs(profile, exist_ok=True)
    except OSError:
        profile = ""
    args = [exe, "--app=" + url, "--window-size=1180,900", "--no-first-run",
            "--no-default-browser-check", "--disable-features=msEdgeIdentityFRE"]
    if profile:
        args.append("--user-data-dir=" + profile)
    try:
        proc = subprocess.Popen(args, creationflags=getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))
        holder["proc"] = proc
        STATE.editor_open = True
        STATE.log("已打开音频剪辑窗口")
        return proc
    except Exception as e:
        STATE.log("打开剪辑窗口失败：" + str(e))
        webbrowser.open(url)
        return None


def close_editor(holder: dict):
    proc = holder.get("proc")
    holder["proc"] = None
    STATE.editor_open = False
    if not proc:
        return
    try:
        if proc.poll() is None:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            else:
                proc.terminate()
    except Exception:
        pass


# ───────────────────────── 图形界面 ─────────────────────────
def run_gui(args, httpd: ThreadingHTTPServer, holder: dict):
    import tkinter as tk
    from tkinter import filedialog, messagebox, ttk

    root = tk.Tk()
    root.title(APP_TITLE)
    root.geometry("660x700")
    root.minsize(620, 660)
    root.configure(bg="#f7f8fc")

    holder["extractor"] = find_extractor()
    holder["auto_open"] = tk.BooleanVar(value=True)
    holder["root"] = root

    def sty_label(parent, text, size=10, bold=False, color="#334155", **kw):
        return tk.Label(parent, text=text, bg="#f7f8fc", fg=color,
                        font=("Microsoft YaHei UI", size, "bold" if bold else "normal"),
                        justify="left", wraplength=590, **kw)

    head = tk.Frame(root, bg="#eef2ff", padx=16, pady=12)
    head.pack(fill="x")
    tk.Label(head, text="音频工作台", bg="#eef2ff", fg="#3730a3",
             font=("Microsoft YaHei UI", 16, "bold")).pack(anchor="w")
    tk.Label(head, text="短视频提取 → 转 MP3 → 剪辑 / 调节音质 → 另存新文件，全程在本机完成",
             bg="#eef2ff", fg="#4f46a8", font=("Microsoft YaHei UI", 9)).pack(anchor="w", pady=(2, 0))

    body = tk.Frame(root, bg="#f7f8fc", padx=16, pady=12)
    body.pack(fill="both", expand=True)

    # ① 提取
    f1 = tk.LabelFrame(body, text=" ① 提取音频 ", bg="#f7f8fc", fg="#334155",
                       font=("Microsoft YaHei UI", 10, "bold"), padx=12, pady=9)
    f1.pack(fill="x")
    btn_row = tk.Frame(f1, bg="#f7f8fc")
    btn_row.pack(fill="x")
    tk.Button(btn_row, text="打开短视频提取器 v1.5", height=1, width=24,
              bg="#4f46e5", fg="white", activebackground="#4338ca",
              font=("Microsoft YaHei UI", 10, "bold"), relief="flat",
              command=lambda: launch_extractor(holder)).pack(side="left")
    tk.Button(btn_row, text="更改程序位置…", font=("Microsoft YaHei UI", 9),
              relief="flat", bg="#e8ebf5", command=lambda: choose_extractor(holder, lbl_exe)).pack(side="left", padx=8)
    lbl_exe = sty_label(f1, "", 9, color="#64748b")
    lbl_exe.pack(anchor="w", pady=(6, 0))

    # ② 剪辑
    f2 = tk.LabelFrame(body, text=" ② 剪辑 / 调节音质 ", bg="#f7f8fc", fg="#334155",
                       font=("Microsoft YaHei UI", 10, "bold"), padx=12, pady=9)
    f2.pack(fill="x", pady=(10, 0))
    row2 = tk.Frame(f2, bg="#f7f8fc")
    row2.pack(fill="x")
    tk.Button(row2, text="打开音频剪辑窗口", height=1, width=24,
              bg="#0f766e", fg="white", activebackground="#115e59",
              font=("Microsoft YaHei UI", 10, "bold"), relief="flat",
              command=lambda: open_editor(holder)).pack(side="left")
    tk.Checkbutton(row2, text="提取完成后自动打开", variable=holder["auto_open"],
                   bg="#f7f8fc", font=("Microsoft YaHei UI", 9)).pack(side="left", padx=10)
    sty_label(f2, "打开后会自动载入下面选中的音频；剪辑结果保存在该目录下的「剪辑结果」子文件夹，原文件不会被修改。",
              9, color="#64748b").pack(anchor="w", pady=(6, 0))

    # ③ 最近音频
    f3 = tk.LabelFrame(body, text=" 最近提取的音频 ", bg="#f7f8fc", fg="#334155",
                       font=("Microsoft YaHei UI", 10, "bold"), padx=12, pady=9)
    f3.pack(fill="both", expand=True, pady=(10, 0))
    list_frame = tk.Frame(f3, bg="#f7f8fc")
    list_frame.pack(fill="both", expand=True)
    scroll = tk.Scrollbar(list_frame)
    scroll.pack(side="right", fill="y")
    lst = tk.Listbox(list_frame, height=5, yscrollcommand=scroll.set,
                     font=("Microsoft YaHei UI", 9), activestyle="dotbox",
                     bg="white", fg="#1e293b", relief="solid", borderwidth=1)
    lst.pack(side="left", fill="both", expand=True)
    scroll.config(command=lst.yview)
    holder["list"] = lst
    holder["list_paths"] = []

    def on_select(_ev=None):
        sel = lst.curselection()
        if not sel or sel[0] >= len(holder["list_paths"]):
            return
        p = holder["list_paths"][sel[0]]
        STATE.select(p)
        refresh_status()

    def on_double(_ev=None):
        on_select()
        open_editor(holder)

    lst.bind("<<ListboxSelect>>", on_select)
    lst.bind("<Double-Button-1>", on_double)

    row3 = tk.Frame(f3, bg="#f7f8fc")
    row3.pack(fill="x", pady=(7, 0))
    tk.Button(row3, text="刷新列表", font=("Microsoft YaHei UI", 9), relief="flat",
              bg="#e8ebf5", command=lambda: STATE.scan(False)).pack(side="left")
    tk.Button(row3, text="选择其他音频文件…", font=("Microsoft YaHei UI", 9), relief="flat",
              bg="#e8ebf5", command=lambda: choose_audio(holder)).pack(side="left", padx=8)

    # ④ 保存目录
    f4 = tk.Frame(body, bg="#f7f8fc")
    f4.pack(fill="x", pady=(10, 0))
    lbl_dir = sty_label(f4, "", 9, color="#64748b")
    lbl_dir.pack(anchor="w")
    tk.Button(f4, text="更改保存 / 监听目录…", font=("Microsoft YaHei UI", 9), relief="flat",
              bg="#e8ebf5", command=lambda: choose_dir(holder)).pack(anchor="w", pady=(4, 0))

    status = sty_label(root, "", 9, color="#475569")
    status.pack(fill="x", padx=16, pady=(2, 12))

    def refresh_status():
        cur, _ = STATE.snapshot()
        name = cur["name"] if cur else "（暂无）"
        lbl_exe.config(text="程序位置：" + (holder.get("extractor") or "未找到，点右侧按钮手动选择"))
        lbl_dir.config(text="监听 / 保存目录：" + STATE.watch_dir)
        status.config(text="当前音频：" + name + "　|　本地服务 127.0.0.1:%d　|　不联网" % PORT)

    def refresh_list(files):
        lst.delete(0, "end")
        holder["list_paths"] = []
        if not files:
            lst.insert("end", "  （还没有提取过音频）先点上方「打开短视频提取器 v1.5」，转出 MP3 后这里会自动出现")
            lst.itemconfig(0, fg="#94a3b8")
        for f in files:
            mb = f["size"] / 1048576
            ts = time.strftime("%m-%d %H:%M", time.localtime(f["mtime"]))
            lst.insert("end", "  %s   ·  %.1f MB   ·  %s" % (f["name"], mb, ts))
            holder["list_paths"].append(f["path"])
        cur, _ = STATE.snapshot()
        if cur:
            for i, p in enumerate(holder["list_paths"]):
                if os.path.abspath(p) == os.path.abspath(cur["path"]):
                    lst.selection_set(i)
                    break

    def on_change(kind, payload):
        if kind == "files":
            root.after(0, lambda: (refresh_list(payload), refresh_status()))
        elif kind == "log":
            root.after(0, refresh_status)

    STATE.on_change = on_change

    def launch_extractor(holder):
        exe = holder.get("extractor")
        if not exe or not os.path.isfile(exe):
            messagebox.showwarning(APP_TITLE, "没找到「短视频提取器v1.5.exe」。\n请点「更改程序位置…」手动选择。")
            return
        try:
            subprocess.Popen([exe])
            STATE.log("已启动短视频提取器")
        except Exception as e:
            messagebox.showerror(APP_TITLE, "启动失败：" + str(e))

    def choose_extractor(holder, lbl):
        p = filedialog.askopenfilename(title="选择短视频提取器程序",
                                       filetypes=[("可执行程序", "*.exe"), ("所有文件", "*.*")])
        if p:
            holder["extractor"] = p
            lbl.config(text="程序位置：" + p)

    def choose_audio(holder):
        p = filedialog.askopenfilename(title="选择要剪辑的音频",
                                       filetypes=[("音频文件", "*.mp3 *.m4a *.aac *.wav *.flac *.ogg *.opus"),
                                                  ("所有文件", "*.*")])
        if p:
            STATE.select(p)
            STATE.scan(False)
            messagebox.showinfo(APP_TITLE, "已选中：\n" + os.path.basename(p) +
                                "\n\n若剪辑窗口已经打开，点页面顶部的「载入提取的音频」即可切换。")

    def choose_dir(holder):
        p = filedialog.askdirectory(title="选择提取器保存音频的目录", initialdir=STATE.watch_dir)
        if not p:
            return
        STATE.watch_dir = os.path.abspath(p)
        STATE.scan(True)
        refresh_status()
        refresh_list(STATE.list_audio())
        STATE.log("已切换目录：" + STATE.watch_dir)

    def tick():
        is_new = STATE.scan(False)
        if is_new and holder["auto_open"].get() and not STATE.editor_open:
            root.after(300, lambda: open_editor(holder))
        root.after(1500, tick)

    def on_close():
        if STATE.editor_open:
            if not messagebox.askokcancel(APP_TITLE, "剪辑窗口仍在打开。\n关闭工作台会同时关闭它，确定吗？"):
                return
        close_editor(holder)
        try:
            httpd.shutdown()
        except Exception:
            pass
        root.destroy()

    root.protocol("WM_DELETE_WINDOW", on_close)
    STATE.scan(True)
    refresh_list(STATE.list_audio())
    refresh_status()
    STATE.log("工作台已就绪 · " + APP_TITLE)
    root.after(1500, tick)
    root.mainloop()


def main():
    global STATE, PORT
    ap = argparse.ArgumentParser(description="音频工作台：短视频提取器 × 音剪 AudioForge")
    ap.add_argument("--headless", action="store_true", help="只跑本地服务，不显示控制面板（用于测试 / 后台）")
    ap.add_argument("--port", type=int, default=0, help="本地端口，0 = 自动分配")
    ap.add_argument("--watch", default=DEFAULT_WATCH, help="监听 / 保存目录")
    ap.add_argument("--no-browser", action="store_true", help="不自动打开剪辑窗口")
    args = ap.parse_args()

    STATE = WorkbenchState(args.watch)
    STATE.scan(True)
    httpd = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    httpd.daemon_threads = True
    PORT = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    try:
        print("AUDIO_WORKBENCH_PORT=%d" % PORT, flush=True)
    except Exception:
        pass

    holder = {"proc": None}
    if args.headless:
        try:
            while True:
                time.sleep(1)
                STATE.scan(False)
        except KeyboardInterrupt:
            pass
        finally:
            httpd.shutdown()
        return

    if not args.no_browser:
        # 先起界面，避免用户还没看到工作台就弹出浏览器
        pass
    run_gui(args, httpd, holder)
    close_editor(holder)


if __name__ == "__main__":
    main()
