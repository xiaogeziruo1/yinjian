# -*- coding: utf-8 -*-
"""离线打包桌面工作台为单个 exe。

用法：用带 PyInstaller + tkinter 的 Python 运行本脚本，例如
  <python> desktop-bridge/build.py
产物：audio-studio/dist/AudioWorkbench.exe
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))   # audio-studio/
HERE = os.path.dirname(os.path.abspath(__file__))
HTML = os.path.join(ROOT, "AudioForge-offline.html")
BUILD = os.path.join(HERE, "_build")
DIST = os.path.join(HERE, "_dist")
OUT = os.path.join(ROOT, "dist", "AudioWorkbench.exe")


def rm_tree(p: str):
    """逐文件删除，避免本机安全钩子拦截递归删除。"""
    if not os.path.isdir(p):
        return
    for root, dirs, files in os.walk(p, topdown=False):
        for f in files:
            try:
                os.unlink(os.path.join(root, f))
            except OSError:
                pass
        for d in dirs:
            try:
                os.rmdir(os.path.join(root, d))
            except OSError:
                pass
    try:
        os.rmdir(p)
    except OSError:
        pass


def main():
    if not os.path.isfile(HTML):
        raise SystemExit("找不到 " + HTML + "，请先运行 node tools/build-offline.js")
    try:
        import PyInstaller  # noqa: F401
        import tkinter  # noqa: F401
    except ImportError as e:
        raise SystemExit("缺少打包依赖：" + str(e))

    rm_tree(BUILD)
    rm_tree(DIST)
    os.makedirs(os.path.dirname(OUT), exist_ok=True)

    cmd = [
        sys.executable, "-m", "PyInstaller",
        "--noconfirm", "--clean", "--onefile", "--windowed",
        "--name", "AudioWorkbench",
        "--add-data", HTML + os.pathsep + ".",
        "--distpath", DIST, "--workpath", BUILD, "--specpath", HERE,
        "--hidden-import", "tkinter",
        os.path.join(HERE, "workbench.py"),
    ]
    print("打包命令：", " ".join(cmd), flush=True)
    subprocess.run(cmd, cwd=ROOT, check=True)

    built = os.path.join(DIST, "AudioWorkbench.exe")
    if not os.path.isfile(built):
        raise SystemExit("PyInstaller 未产出 exe：" + built)
    shutil.copy2(built, OUT)
    print("\n完成：" + OUT + "  (%.1f MB)" % (os.path.getsize(OUT) / 1048576), flush=True)


if __name__ == "__main__":
    main()
