/*!
 * build-merged-apk.js — 一键重建「音频提取器 × 音剪」合并版 APK（全程离线）
 *
 *   node tools/build-offline.js          内联页面
 * → node tools/build-merged-assets.js   生成 assets
 * → gradle --offline assembleDebug      用本机 AndroidEnv + Gradle 缓存编译
 * → 复制为 AudioGrabber-合并版.apk 并核对签名 / 版本号 / 权限
 */
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PROJECT = path.join(ROOT, 'android-merged');
const BUILT = path.join(PROJECT, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
const OUT = path.join(ROOT, 'AudioGrabber-合并版.apk');
const ENV = 'C:/Users/Administrator/AndroidEnv';
const GRADLE = ENV + '/gradle-8.7/bin/gradle.bat';
const AAPT2 = ENV + '/sdk/build-tools/34.0.0/aapt2.exe';
const JAVA = ENV + '/jdk/jdk-17/bin/java.exe';
const APKSIGNER = ENV + '/sdk/build-tools/34.0.0/lib/apksigner.jar';

function run(cmd, args, opts) {
  console.log('\n$ ' + path.basename(cmd) + ' ' + args.join(' '));
  const r = cp.spawnSync(cmd, args, Object.assign({
    cwd: ROOT, encoding: 'utf8', stdio: 'inherit', shell: process.platform === 'win32'
  }, opts || {}));
  if (r.status !== 0) throw new Error('命令失败（exit ' + r.status + '）：' + cmd);
  return r;
}

function check(label, cond, extra) {
  console.log((cond ? '  ✓ ' : '  ✗ ') + label + (extra ? '  ' + extra : ''));
  if (!cond) throw new Error('校验失败：' + label);
}

function main() {
  if (!fs.existsSync(GRADLE)) throw new Error('找不到 Gradle：' + GRADLE);
  if (!fs.existsSync(AAPT2)) throw new Error('找不到 aapt2：' + AAPT2);

  run(process.execPath, [path.join(ROOT, 'tools', 'build-offline.js')]);
  run(process.execPath, [path.join(ROOT, 'tools', 'build-merged-assets.js')]);

  const env = Object.assign({}, process.env, {
    JAVA_HOME: ENV + '/jdk/jdk-17',
    ANDROID_HOME: ENV + '/sdk',
    ANDROID_SDK_ROOT: ENV + '/sdk'
  });
  run(GRADLE, ['--offline', '--no-daemon', 'assembleDebug'], { cwd: PROJECT, env });
  if (!fs.existsSync(BUILT)) throw new Error('Gradle 未产出 APK：' + BUILT);
  fs.copyFileSync(BUILT, OUT);

  console.log('\n[校验]');
  const size = fs.statSync(OUT).size;
  check('APK 已生成', size > 1.5 * 1048576, (size / 1048576).toFixed(2) + ' MB');
  const badging = cp.execFileSync(AAPT2, ['dump', 'badging', OUT], { encoding: 'utf8' });
  check('包名 / 版本正确', /name='com\.audiograbber\.app'/.test(badging) && /versionCode='2'/.test(badging));
  const verify = cp.execFileSync(JAVA, ['-jar', APKSIGNER, 'verify', '--verbose', OUT], { encoding: 'utf8' });
  check('签名有效', /Verifies/.test(verify));
  const py = "import zipfile,sys;z=zipfile.ZipFile(sys.argv[1]);h=z.read('assets/AudioForge.html').decode('utf-8');print(len(h), 'AudioForgeSource' in h, '<script src=' in h)";
  const asset = cp.execFileSync('python', ['-c', py, OUT], { encoding: 'utf8' }).trim();
  check('内嵌页面完整且无外部引用', /^\d+ True False$/.test(asset), asset);

  const sha = require('crypto').createHash('sha256').update(fs.readFileSync(OUT)).digest('hex');
  console.log('\n完成：' + OUT);
  console.log('SHA-256 ' + sha);
}

main();
