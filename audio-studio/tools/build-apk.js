/* 离线构建 Android 安装包：node tools/build-apk.js
 *
 * 只调用本机 C:/Users/Administrator/AndroidEnv 里的 JDK 17 + Android SDK 34，
 * 不使用 Gradle / Maven / androidx，不发起任何网络请求。
 * 链路：aapt2 compile → aapt2 link → javac → d8 → 写入 classes.dex
 *       → zipalign → 自签名 keystore → apksigner(v1+v2) → 校验。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const AND = path.join(ROOT, 'android');
const BUILD = path.join(AND, 'build');
const ENV = process.env.ANDROID_ENV || 'C:/Users/Administrator/AndroidEnv';
const JDK = path.join(ENV, 'jdk/jdk-17');
const SDK = path.join(ENV, 'sdk');
const BT = path.join(SDK, 'build-tools/34.0.0');
const ANDROID_JAR = path.join(SDK, 'platforms/android-34/android.jar');
const JAVA = path.join(JDK, 'bin/java.exe');
const JAVAC = path.join(JDK, 'bin/javac.exe');
const KEYTOOL = path.join(JDK, 'bin/keytool.exe');
const AAPT2 = path.join(BT, 'aapt2.exe');
const ZIPALIGN = path.join(BT, 'zipalign.exe');
const D8_JAR = path.join(BT, 'lib/d8.jar');
const APKSIGNER_JAR = path.join(BT, 'lib/apksigner.jar');
const KEYSTORE = path.join(AND, 'audioforge.keystore');
const STORE_PASS = 'audioforge2026';
const ALIAS = 'audioforge';
const OUT = path.join(ROOT, 'AudioForge.apk');

function run(label, exe, args) {
  process.stdout.write('  ' + label + ' ... ');
  try {
    const out = execFileSync(exe, args, {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024
    });
    console.log('OK');
    return out || '';
  } catch (e) {
    console.log('FAIL');
    const detail = ((e.stdout || '') + '\n' + (e.stderr || '')).trim();
    throw new Error(label + ' 失败：\n' + (detail || e.message));
  }
}

function python(code, args) {
  const r = spawnSync('python', ['-c', code].concat(args || []), { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('Python 步骤失败：' + ((r.stderr || '') + (r.stdout || '')).trim());
  return (r.stdout || '').trim();
}

function walk(dir, out) {
  out = out || [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.class')) out.push(p);
  }
  return out;
}

/* 逐文件清理构建目录。不用 fs.rmSync(recursive)——某些环境会把它代理到
   系统回收站，目录内容多时容易超时导致构建中断。 */
function cleanDir(dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) cleanDir(p);
    else fs.unlinkSync(p);
  }
  fs.rmdirSync(dir);
}

const PY_ADD_DEX = [
  'import sys, zipfile',
  'apk, dex = sys.argv[1], sys.argv[2]',
  "data = open(dex, 'rb').read()",
  "with zipfile.ZipFile(apk, 'a', zipfile.ZIP_DEFLATED) as z:",
  "    zi = zipfile.ZipInfo('classes.dex', (1981, 1, 1, 1, 1, 0))",
  '    zi.compress_type = zipfile.ZIP_STORED',
  '    zi.external_attr = 0o644 << 16',
  '    z.writestr(zi, data)',
  "print('classes.dex %d bytes (stored)' % len(data))"
].join('\n');

const PY_CHECK_DEX = [
  'import sys, zipfile, hashlib, zlib, struct',
  "d = zipfile.ZipFile(sys.argv[1]).read('classes.dex')",
  "assert d[:4] == b'dex\\n', 'DEX magic 错误'",
  'ck = struct.unpack("<I", d[8:12])[0]',
  'sig = d[12:32]',
  'ok_ck = (zlib.adler32(d[12:]) & 0xffffffff) == ck',
  'ok_sig = hashlib.sha1(d[32:]).digest() == sig',
  'size = struct.unpack("<I", d[32:36])[0]',
  "print('DEX %s  adler32=%s sha1=%s size=%d/%d' % (d[:7].decode(errors='replace').strip(), ok_ck, ok_sig, size, len(d)))",
  'sys.exit(0 if (ok_ck and ok_sig and size == len(d)) else 1)'
].join('\n');

const PY_CHECK_ZIP = [
  'import sys, zipfile',
  'z = zipfile.ZipFile(sys.argv[1])',
  'names = z.namelist()',
  "req = ['classes.dex', 'AndroidManifest.xml', 'resources.arsc', 'assets/AudioForge.html']",
  'missing = [n for n in req if n not in names]',
  "print('ZIP 条目 %d 个；必需条目缺失：%s' % (len(names), missing or '无'))",
  "print('CRC 校验：%s' % ('OK' if z.testzip() is None else 'FAIL'))",
  'sys.exit(1 if missing or z.testzip() is not None else 0)'
].join('\n');

function main() {
  console.log('音剪 AudioForge · 离线 APK 构建');
  console.log('工具目录：' + ENV);

  // 0. 前置检查
  const tools = { JAVA, JAVAC, KEYTOOL, AAPT2, ZIPALIGN, D8_JAR, APKSIGNER_JAR, ANDROID_JAR };
  for (const k of Object.keys(tools)) {
    if (!fs.existsSync(tools[k])) throw new Error('缺少 ' + k + '：' + tools[k]);
  }
  const offlineHtml = path.join(ROOT, 'AudioForge-offline.html');
  if (!fs.existsSync(offlineHtml)) throw new Error('找不到 AudioForge-offline.html，请先运行 node tools/build-offline.js');

  cleanDir(BUILD);
  const compiled = path.join(BUILD, 'compiled');
  const classes = path.join(BUILD, 'classes');
  const dexDir = path.join(BUILD, 'dex');
  const assets = path.join(BUILD, 'assets');
  for (const d of [compiled, classes, dexDir, assets]) fs.mkdirSync(d, { recursive: true });
  const baseApk = path.join(BUILD, 'base.apk');
  const alignedApk = path.join(BUILD, 'aligned.apk');

  console.log('\n[1/9] 生成各密度启动图标');
  run('make-icons --android', process.execPath, [path.join(ROOT, 'tools/make-icons.js'), '--android']);

  console.log('\n[2/9] 准备 assets 页面（替换成 APK 专属说明）');
  let html = fs.readFileSync(offlineHtml, 'utf8');
  html = html.replace(/<!-- 音剪 AudioForge · 自包含离线单文件版[\s\S]*?-->/,
    '<!-- 音剪 AudioForge · Android APK 内置页面（完全离线，无网络权限） -->');
  html = html.replace(/<h4>手机上怎么用<\/h4>/, '<h4>在这台安卓手机上</h4>');
  html = html.replace(/<li><b>安装<\/b>：[\s\S]*?<\/li>/,
    '<li><b>安装</b>：这是已安装到手机的 Android 应用，直接点桌面图标打开即可，不需要浏览器，也不需要再做任何安装动作。</li>');
  html = html.replace(/<li><b>离线<\/b>：[\s\S]*?<\/li>/,
    '<li><b>离线</b>：本应用在系统里<b>没有联网权限</b>，程序、解码器与音质增强算法全部打包在 APK 内，飞行模式下也能剪辑、增强、导出；音频始终只在本机，不会被上传。导入用系统文件选择器，导出后点「保存到手机…」选目录即可。</li>');
  html = html.replace(/<li><b>保存结果<\/b>：[\s\S]*?<\/li>/,
    '<li><b>保存结果</b>：导出后点「保存到手机…」，在系统弹出的「保存到」对话框里选「下载」或「音乐」目录即可；可再次点击重复保存。原文件始终保留不变。</li>');
  html = html.replace(/<h4>快捷键（电脑端）<\/h4>[\s\S]*?<p>[\s\S]*?<\/p>/,
    '<h4>操作提示</h4><p>连续按两次返回键退出应用。波形支持双指缩放、两端手柄拖动；时间输入框下方有 ±0.1s / ±1s 微调按钮。</p>');
  html = html.replace(/若当前浏览器不支持，该选项会自动禁用/g, '若当前设备的 WebView 不支持，该选项会自动禁用');
  if (!html.includes('nativeSave') || !html.includes('AudioForge.appendSave')) {
    throw new Error('assets 页面里没有检测到原生桥接代码，请确认 app.js 已更新并重建单文件版');
  }
  fs.writeFileSync(path.join(assets, 'AudioForge.html'), html, 'utf8');
  console.log('  assets/AudioForge.html  ' + (Buffer.byteLength(html) / 1024).toFixed(1) + ' KB');

  console.log('\n[3/9] 编译资源（aapt2 compile）');
  run('aapt2 compile', AAPT2, ['compile', '--dir', path.join(AND, 'res'), '-o', path.join(compiled, 'res.zip')]);

  console.log('\n[4/9] 链接 APK 骨架与 assets（aapt2 link）');
  run('aapt2 link', AAPT2, ['link',
    '-o', baseApk,
    '-I', ANDROID_JAR,
    '--manifest', path.join(AND, 'AndroidManifest.xml'),
    '-R', path.join(compiled, 'res.zip'),
    '-A', assets,
    '--min-sdk-version', '26',
    '--target-sdk-version', '34',
    '--auto-add-overlay'
  ]);

  console.log('\n[5/9] 编译 Java 源码（javac）');
  run('javac', JAVAC, ['-encoding', 'UTF-8', '-source', '8', '-target', '8',
    '-Xlint:-options', '-nowarn', '-cp', ANDROID_JAR, '-d', classes,
    path.join(AND, 'java/com/audioforge/app/MainActivity.java')]);

  console.log('\n[6/9] 转换为 DEX（d8）');
  const classFiles = walk(classes);
  console.log('  class 文件：' + classFiles.length + ' 个');
  run('d8', JAVA, ['-Xmx1024m', '-cp', D8_JAR, 'com.android.tools.r8.D8',
    '--lib', ANDROID_JAR, '--min-api', '26', '--output', dexDir].concat(classFiles));
  const dexFile = path.join(dexDir, 'classes.dex');
  if (!fs.existsSync(dexFile)) throw new Error('d8 没有生成 classes.dex');
  console.log('  ' + python(PY_ADD_DEX, [baseApk, dexFile]));

  console.log('\n[7/9] 对齐（zipalign）');
  run('zipalign', ZIPALIGN, ['-f', '-p', '4', baseApk, alignedApk]);

  console.log('\n[8/9] 签名（自签证书 + apksigner v1/v2）');
  if (!fs.existsSync(KEYSTORE)) {
    run('keytool 生成证书（30 年）', KEYTOOL, ['-genkeypair',
      '-keystore', KEYSTORE, '-alias', ALIAS, '-keyalg', 'RSA', '-keysize', '2048',
      '-validity', '10950', '-storetype', 'PKCS12',
      '-storepass', STORE_PASS, '-keypass', STORE_PASS,
      '-dname', 'CN=AudioForge, OU=Local, O=AudioForge, L=Beijing, ST=Beijing, C=CN']);
  } else {
    console.log('  复用已有签名密钥（保证后续版本可直接覆盖安装）');
  }
  if (fs.existsSync(OUT)) fs.unlinkSync(OUT);
  run('apksigner sign', JAVA, ['-jar', APKSIGNER_JAR, 'sign',
    '--ks', KEYSTORE, '--ks-key-alias', ALIAS,
    '--ks-pass', 'pass:' + STORE_PASS, '--key-pass', 'pass:' + STORE_PASS,
    '--v1-signing-enabled', 'true', '--v2-signing-enabled', 'true',
    '--out', OUT, alignedApk]);

  console.log('\n[9/9] 校验产物');
  const verify = run('apksigner verify', JAVA, ['-jar', APKSIGNER_JAR, 'verify', '--verbose', OUT]);
  const lines = verify.split('\n').filter(l => /Verifies|Scheme|signature/i.test(l));
  lines.forEach(l => console.log('    ' + l.trim()));
  const badging = run('aapt2 dump badging', AAPT2, ['dump', 'badging', OUT]);
  if (/android\.permission\.INTERNET/.test(badging)) {
    throw new Error('检测到 INTERNET 权限！本 APK 必须零网络权限，构建中止');
  }
  if (!/package: name='com\.audioforge\.app'/.test(badging)) throw new Error('包名异常');
  const key = badging.split('\n').filter(l =>
    /^(package|sdkVersion|targetSdkVersion|application-label|uses-permission|launchable-activity)/.test(l));
  key.forEach(l => console.log('    ' + l.trim()));
  console.log('    uses-permission: 无（系统层面不可联网）');
  console.log('  ' + python(PY_CHECK_DEX, [OUT]));
  console.log('  ' + python(PY_CHECK_ZIP, [OUT]));

  const kb = (fs.statSync(OUT).size / 1024).toFixed(1);
  console.log('\n完成 → ' + OUT + '  (' + kb + ' KB)');
  console.log('签名密钥：' + KEYSTORE + '（请保留，升级版本要用同一把）');
}

try {
  main();
} catch (e) {
  console.error('\n构建失败：' + (e && e.message ? e.message : e));
  process.exit(1);
}
