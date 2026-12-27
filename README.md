[源码说明.txt](https://github.com/user-attachments/files/36886601/default.txt)
音剪 AudioForge · 最后一版源码
导出日期：2026-11-13 19:00
────────────────────────────────────────────────────────
版本（本包即最终发布版对应的源码）
  · 安卓独立版：1.0.3 / versionCode 4 / com.audioforge.app
  · Web 核心：2.1.0
  · 已包含最后两次改动：手机上「设为起点/设为终点/全选」按钮排版修复、
    「02 剪辑」「03 音质增强」卡片折叠，以及宿主接入层 host-bridge.js。
  · 与本日 18:50 交付的《音剪AudioForge_软件与源码_20261113.zip》中的源码
    逐字节一致，本包只是把源码单独拆出，不含任何 exe / apk 成品。

目录结构（audio-studio/ 保持原工程结构，可直接重建）
  【音剪本体】
    index.html / styles.css / sw.js / manifest.webmanifest   页面与 PWA 离线
    js/audio-engine.js      解码、降噪、清晰度/低音/人声 EQ、归一化、WAV/MP3/M4A 编码
    js/app.js               交互、波形、剪辑、折叠、试听对比、导出
    js/host-bridge.js       宿主接入层（桌面本地 HTTP / 安卓 Java 分块桥）
    vendor/lame.min.js      MP3 编码器（含 LICENSE）
    icons/                  PWA / 安卓图标
    android/                独立版 APK 壳：Java + res + AndroidManifest + 自签 keystore
    serve.py / start.bat    本地预览与直接打开
    tools/build-offline.js  内联单文件离线版
    tools/build-apk.js      aapt2 → javac → d8 → zipalign → apksigner 出独立 APK
    tools/make-icons.js     图标生成
    tests/                  自动化测试（含 sample.mp3 / sample.wav 测试素材）
  【扩展部分（与短视频提取器 / 桌面工作台合并时新增，可按需删除）】
    android-merged/         合并版 Gradle + Kotlin 工程
    desktop-bridge/         桌面工作台 Python + PyInstaller spec
    tools/build-merged-*.js、tools/build-workbench.js
    tests/host-bridge-smoke.js、desktop-bridge-smoke.js、
    tests/workbench-exe-smoke.js、merged-apk-smoke.js
  node_modules/ 已随包保留，便于离线执行测试；想要纯净源码可直接删除。
  已排除全部构建中间产物：build/、.gradle/、_build/、_dist/、
  __pycache__/、tests/out/、dist/，以及顶层所有成品文件。

重建（在 audio-studio/ 目录下）
  npm run build:offline    生成 AudioForge-offline.html（单文件离线版）
  npm run build:apk        生成 AudioForge.apk（独立版，含上一步）
  npm run test:all         全套测试；单项见 package.json 的 scripts
  npm run build:all        额外重建合并版 APK 与桌面工作台 exe
  构建 APK 需本机 AndroidEnv（JDK 17 + SDK 34 + Gradle 8.7，默认路径
  C:/Users/Administrator/AndroidEnv，可用环境变量 ANDROID_ENV 覆盖）；
  构建 exe 需带 tkinter + PyInstaller 的 Python（可用 AF_PYTHON 指定）。
  换电脑签名注意：独立版用 android/audioforge.keystore 自签证书，
  保留该文件才能覆盖安装升级；合并版用的是本机 debug.keystore。

所有音频处理均在本机完成，不上传任何文件。
