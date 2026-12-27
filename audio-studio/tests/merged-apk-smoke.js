/*!
 * merged-apk-smoke.js — 「音频提取器 × 音剪」合并版 APK 验证
 *
 * ① 页面链路：用 file:// 打开 APK 内置 assets 页面，注入模拟 Java 桥，
 *    验证自动载入 → 剪辑增强 → 分块导出 → 零网络请求。
 * ② 产物检查：签名证书（能否覆盖安装）、版本号、Activity、权限、
 *    assets 完整性、DEX 中的 @JavascriptInterface 与网络拦截代码。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { chromium } = require('playwright-core');

const ROOT = path.resolve(__dirname, '..');
const PAGE = path.join(ROOT, 'android-merged', 'app', 'src', 'main', 'assets', 'AudioForge.html');
const APK = path.join(ROOT, 'AudioGrabber-合并版.apk');
const SAMPLE = fs.readFileSync(path.join(__dirname, 'sample.wav'));
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ENV = 'C:/Users/Administrator/AndroidEnv';
const AAPT2 = ENV + '/sdk/build-tools/34.0.0/aapt2.exe';
const JAVA = ENV + '/jdk/jdk-17/bin/java.exe';
const APKSIGNER = ENV + '/sdk/build-tools/34.0.0/lib/apksigner.jar';
const ORIGINAL_APK = 'C:/Users/Administrator/WorkBuddy/2026-10-28-17-03-10/AudioGrabber/dist/AudioGrabber.apk';

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x ? '  → ' + x : '')); } };

function sh(cmd, args) {
  try { return cp.execFileSync(cmd, args, { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (e) { return (e.stdout || '') + (e.stderr || ''); }
}
const ZIP_PY = "import zipfile,sys;z=zipfile.ZipFile(sys.argv[1]);[sys.stdout.write(n+'\\n') for n in z.namelist() if n.endswith('.dex')]";
function zipRead(entry) {
  const py = [
    'import zipfile,sys',
    'z=zipfile.ZipFile(sys.argv[1])',
    'sys.stdout.buffer.write(z.read(sys.argv[2]))'
  ].join('\n');
  try { return cp.execFileSync('python', ['-c', py, APK, entry], { timeout: 60000, maxBuffer: 40 * 1024 * 1024 }); }
  catch (e) { return Buffer.alloc(0); }
}
function allDex() {
  const names = cp.execFileSync('python', ['-c', ZIP_PY, APK], { encoding: 'utf8', timeout: 60000 })
    .trim().split(/\r?\n/).filter(Boolean);
  return { names, bytes: Buffer.concat(names.map(n => zipRead(n))) };
}

async function run() {
  const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--no-sandbox'] });
  const errors = [];
  const external = [];

  console.log('\n=== 01 内置页面（file:// + 模拟原生桥）===');
  {
    const CH = 96 * 1024;
    const chunks = [];
    for (let i = 0; i < SAMPLE.length; i += CH) {
      chunks.push(SAMPLE.subarray(i, Math.min(i + CH, SAMPLE.length)).toString('base64'));
    }
    const meta = JSON.stringify({
      name: '保存的音频.m4a', mime: 'audio/mp4',
      size: SAMPLE.length, chunks: chunks.length, token: 'src1'
    });
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, acceptDownloads: true });
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => { if (/^https?:/i.test(r.url())) external.push(r.url()); });
    const downloads = [];
    page.on('download', d => downloads.push(d.suggestedFilename()));
    await page.addInitScript(({ meta, chunks }) => {
      window.__sink = { begin: 0, parts: [], end: 0, abort: 0, name: '', back: 0 };
      window.AudioForgeSource = {
        getMeta: () => meta,
        getChunk: i => chunks[i] || '',
        goBack: () => { window.__sink.back++; },
        notify: () => { }
      };
      window.AudioForgeSink = {
        beginSave: n => { window.__sink.begin++; window.__sink.name = n; return true; },
        appendSave: b => { window.__sink.parts.push(b); return true; },
        endSave: () => { window.__sink.end++; return true; },
        abortSave: () => { window.__sink.abort++; return true; }
      };
    }, { meta, chunks });

    await page.goto('file:///' + PAGE.replace(/\\/g, '/'), { waitUntil: 'load' });
    await page.waitForFunction(() => !document.getElementById('fileBar').hidden, { timeout: 25000 });

    ok('自动载入提取器保存的音频',
      (await page.locator('#fileName').textContent()).includes('保存的音频'));
    ok('联动状态条标明来自音频提取器',
      /音频提取器/.test(await page.locator('#afHostBar').innerText()));
    ok('提供「返回提取器」按钮',
      (await page.locator('#afHostBar').innerText()).includes('返回提取器'));
    ok('页面标题/帮助已改为合并版文案',
      (await page.locator('#helpModal').innerText()).includes('从提取器进入') &&
      !(await page.locator('#helpModal').innerText()).includes('添加到主屏幕'));

    await page.locator('#enhanceHead').click().catch(() => { });
    await page.locator('.mode-card[data-mode="denoise"] [data-on="denoise"]').check().catch(() => { });
    await page.selectOption('#formatSelect', 'wav');
    await page.locator('#exportBtn').click();
    await page.waitForFunction(() => window.__sink && window.__sink.end > 0, { timeout: 40000 });
    const sink = await page.evaluate(() => ({
      begin: window.__sink.begin, end: window.__sink.end, abort: window.__sink.abort,
      name: window.__sink.name, parts: window.__sink.parts
    }));
    ok('导出自动调起系统保存（无需二次点击）', sink.begin === 1 && sink.end === 1);
    ok('导出数据按分块回传原生层', sink.parts.length >= 1, 'chunks=' + sink.parts.length);
    ok('未触发 abortSave', sink.abort === 0);
    const joined = Buffer.concat(sink.parts.map(p => Buffer.from(p, 'base64')));
    ok('拼回合法 RIFF/WAVE',
      joined.length > 44 && joined.toString('ascii', 0, 4) === 'RIFF' &&
      joined.toString('ascii', 8, 12) === 'WAVE', 'size=' + joined.length);
    ok('导出文件名带正确扩展名', /\.wav$/.test(sink.name), sink.name);
    ok('未触发浏览器下载（走 SAF）', downloads.length === 0, downloads.join(','));
    ok('界面提示保存结果', /已保存到/.test(await page.locator('#downloadHint').textContent()));
    ok('全程零外部网络请求', external.length === 0, external.join(','));
    await page.screenshot({ path: path.join(ROOT, 'tests', 'out', 'merged-apk-ui.png') });
    await ctx.close();
  }

  console.log('\n=== 02 APK 产物 ===');
  ok('合并版 APK 已生成', fs.existsSync(APK));
  if (!fs.existsSync(APK)) { await browser.close(); return finish(); }
  const size = fs.statSync(APK).size;
  ok('APK 体积包含内嵌页面', size > 1.5 * 1048576, (size / 1048576).toFixed(1) + ' MB');

  const badging = sh(AAPT2, ['dump', 'badging', APK]);
  ok('版本号升级为 versionCode 2 / 1.1', /versionCode='2'/.test(badging) && /versionName='1\.1'/.test(badging),
    (badging.match(/^package:.*$/m) || [''])[0]);
  ok('包名保持 com.audiograbber.app（可覆盖安装）', /name='com\.audiograbber\.app'/.test(badging));
  ok('保留 INTERNET 权限（提取器抓取需要）', /name='android\.permission\.INTERNET'/.test(badging));
  ok('minSdk 26 / targetSdk 34', /sdkVersion:'26'/.test(badging) && /targetSdkVersion:'34'/.test(badging));

  const xmltree = sh(AAPT2, ['dump', 'xmltree', '--file', 'AndroidManifest.xml', APK]);
  ok('清单注册了 AudioEditorActivity', /AudioEditorActivity/.test(xmltree));
  ok('编辑器 Activity 不对外部暴露', /AudioEditorActivity[\s\S]{0,400}?exported[\s\S]{0,80}?false/.test(xmltree) ||
    !/AudioEditorActivity[\s\S]{0,400}?exported[\s\S]{0,80}?true/.test(xmltree));

  const verify = sh(JAVA, ['-jar', APKSIGNER, 'verify', '--verbose', APK]);
  ok('APK 签名有效', /Verifies/.test(verify), verify.split('\n').slice(0, 2).join(' '));
  const certNew = sh(JAVA, ['-jar', APKSIGNER, 'verify', '--print-certs', APK]);
  const certOld = sh(JAVA, ['-jar', APKSIGNER, 'verify', '--print-certs', ORIGINAL_APK]);
  const fp = s => (s.match(/SHA-256 digest:\s*([0-9a-f]+)/i) || [])[1];
  ok('与原「音频提取器」同一把签名密钥（可直接覆盖安装）',
    !!fp(certNew) && fp(certNew) === fp(certOld), fp(certNew) + ' vs ' + fp(certOld));

  const html = zipRead('assets/AudioForge.html');
  const hs = html.toString('utf8');
  ok('APK 内嵌完整页面', html.length > 250000, (html.length / 1024).toFixed(0) + ' KB');
  ok('内嵌页面含宿主桥接层', hs.includes('AudioForgeSource') && hs.includes('AudioForgeSink'));
  ok('内嵌页面无外部资源引用', !/<script src=|<link rel="stylesheet"|rel="manifest"/.test(hs));
  ok('内嵌页面说明为合并版', hs.includes('从提取器进入') && hs.includes('剪辑音质'));

  const { names: dexNames, bytes: dex } = allDex();
  ok('DEX 存在且非空（含 multidex）', dex.length > 100000 && dexNames.length >= 1,
    dexNames.length + ' 个 / ' + (dex.length / 1024).toFixed(0) + ' KB');
  for (const s of ['Landroid/webkit/JavascriptInterface;', 'AudioForgeSource', 'AudioForgeSink',
    'android.intent.action.CREATE_DOCUMENT', 'AudioEditorActivity', 'onShowFileChooser']) {
    ok('DEX 含 ' + s, dex.includes(Buffer.from(s)));
  }
  // JS 桥必须保留 RUNTIME 注解，否则真机上 addJavascriptInterface 会完全失效
  const appDex = dexNames.find(n => zipRead(n).includes(Buffer.from('AudioEditorActivity'))) || dexNames[0];
  const tmp = path.join(ROOT, 'tests', 'out', '_check.dex');
  fs.writeFileSync(tmp, zipRead(appDex));
  const dump = sh(ENV + '/sdk/build-tools/34.0.0/dexdump.exe', ['-a', tmp]);
  fs.unlinkSync(tmp);
  const annoCount = (dump.match(/VISIBILITY_RUNTIME Landroid\/webkit\/JavascriptInterface;/g) || []).length;
  ok('@JavascriptInterface 以 RUNTIME 注解保留（真机桥接可用）', annoCount >= 8,
    'runtime annotations=' + annoCount);

  console.log('\n=== 03 异常检查 ===');
  ok('全程无 JS 异常', errors.length === 0, errors.join(' | '));
  await browser.close();
  return finish();
}

function finish() {
  console.log('\n────────────────────────────');
  console.log('  通过 ' + pass + ' 项 / 失败 ' + fail + ' 项');
  console.log('────────────────────────────\n');
  if (fail) process.exit(1);
}

run().catch(e => { console.error('测试异常：', e); process.exit(1); });
