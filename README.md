# 音剪 AudioForge

> 离线音频剪辑与音质增强工具 · 最终发布版对应源码
>
> 支持 **Web / PWA 离线**、**单文件离线 HTML**、**独立安卓 APK**、**合并版安卓 APK** 与 **桌面工作台**。

- **源码导出日期**：2026-11-13 19:00
- **工程说明**：`audio-studio/` 保持原工程结构，可直接重建。

---

## 版本信息

本包即最终发布版对应的源码：

| 项目 | 版本 / 标识 |
| :--- | :--- |
| 安卓独立版 | `1.0.3`（versionCode `4`，包名 `com.audioforge.app`） |
| Web 核心 | `2.1.0` |

### 最后包含的改动

- 手机上「设为起点 / 设为终点 / 全选」按钮排版修复
- 「02 剪辑」「03 音质增强」卡片折叠
- 宿主接入层 `host-bridge.js`

> [!NOTE]
> `audio-studio/` 源码与本日 18:50 交付的《音剪AudioForge_软件与源码_20261113.zip》中的源码**逐字节一致**，此处为单独拆出的源码部分。

---

## 目录结构

### 音剪本体

| 文件 / 目录 | 说明 |
| :--- | :--- |
| `index.html` / `styles.css` / `sw.js` / `manifest.webmanifest` | 页面与 PWA 离线支持 |
| `js/audio-engine.js` | 解码、降噪、清晰度/低音/人声 EQ、归一化、WAV/MP3/M4A 编码 |
| `js/app.js` | 交互、波形、剪辑、折叠、试听对比、导出 |
| `js/host-bridge.js` | 宿主接入层（桌面本地 HTTP / 安卓 Java 分块桥） |
| `vendor/lame.min.js` | MP3 编码器（含 LICENSE） |
| `icons/` | PWA / 安卓图标 |
| `android/` | 独立版 APK 壳：Java + res + AndroidManifest + 自签 keystore |
| `serve.py` / `start.bat` | 本地预览与直接打开 |
| `tools/build-offline.js` | 内联单文件离线版构建脚本 |
| `tools/build-apk.js` | `aapt2 → javac → d8 → zipalign → apksigner` 出独立 APK |
| `tools/make-icons.js` | 图标生成 |
| `tests/` | 自动化测试（含 `sample.mp3` / `sample.wav` 测试素材） |

### 扩展部分（与短视频提取器 / 桌面工作台合并时新增，可按需删除）

- `android-merged/`：合并版 Gradle + Kotlin 工程
- `desktop-bridge/`：桌面工作台 Python + PyInstaller spec
- `tools/build-merged-*.js`、`tools/build-workbench.js`：合并版与桌面端构建脚本
- 扩展测试：
  - `tests/host-bridge-smoke.js`
  - `tests/desktop-bridge-smoke.js`
  - `tests/workbench-exe-smoke.js`
  - `tests/merged-apk-smoke.js`

> [!TIP]
> - `node_modules/` 已随包保留，便于离线执行测试；想要纯净源码可直接删除。
> - 已排除全部构建中间产物：`build/`、`.gradle/`、`_build/`、`_dist/`、`__pycache__/`、`tests/out/`、`dist/`，以及顶层所有成品文件。

---

## 重建与测试

以下命令均在 **`audio-studio/` 目录下**执行：

```bash
cd audio-studio

# 生成 AudioForge-offline.html（单文件离线版）
npm run build:offline

# 生成 AudioForge.apk（独立版，含上一步）
npm run build:apk

# 全套测试（单项测试见 package.json 的 scripts）
npm run test:all

# 额外重建合并版 APK 与桌面工作台 exe
npm run build:all
```

### 本地预览

```bash
npm run serve
# 或直接运行 serve.py / start.bat
```

---

## 构建环境依赖

- **构建 APK**：需本机 Android 环境（JDK 17 + SDK 34 + Gradle 8.7）
  - 可通过环境变量 `ANDROID_ENV` 覆盖
- **构建 exe**：需带 `tkinter` + `PyInstaller` 的 Python
  - 可通过环境变量 `AF_PYTHON` 指定 Python 解释器路径

---

## 签名与覆盖安装注意

> [!WARNING]
> - **独立版**：使用 `android/audioforge.keystore` 自签证书签名。**保留该文件才能覆盖安装升级**（换电脑构建时尤其注意）。
> - **合并版**：使用本机 `debug.keystore` 签名，更换电脑后证书不同，无法直接覆盖安装。

---

## 隐私说明

所有音频处理均在本机完成，**不上传任何文件**。

