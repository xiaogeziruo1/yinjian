/* Android APK 原生桥接测试：node tests/apk-bridge-smoke.js
 *
 * 在「APK 内置页面」里注入模拟的 window.AudioForge（等价于 WebView 的
 * addJavascriptInterface），验证：
 *   · 页面识别到原生环境、UI 切换为「保存到手机…」
 *   · 导出后由 JS 分块把完整字节交给原生层，可还原成合法 WAV
 *   · 可重复保存、失败时有明确提示、全程零网络请求、无 JS 异常
 * 用真实 Edge 跑，无需 Android 设备。
 */
'use strict';
const { chromium } = require('playwright-core');
const path = require('path');
const fs = require('fs');

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ROOT = path.resolve(__dirname, '..');
const APK_PAGE = path.join(ROOT, 'android/build/assets/AudioForge.html');
const WAV = path.join(__dirname, 'sample.wav');
const OUT = path.join(__dirname, 'out');

if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });
let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name + (extra ? '  ' + extra : '')); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  ' + extra : '')); }
}

const MOCK_BRIDGE = `
  window.__af = { chunks: [], name: '', begin: 0, end: 0, abort: 0, failBegin: false };
  window.AudioForge = {
    beginSave: function (name) {
      if (window.__af.failBegin) return false;
      window.__af.name = name; window.__af.chunks = []; window.__af.begin++; return true;
    },
    appendSave: function (b64) { window.__af.chunks.push(b64); return true; },
    endSave: function () { window.__af.end++; return true; },
    abortSave: function () { window.__af.abort++; }
  };
`;

(async () => {
  if (!fs.existsSync(EDGE)) { console.error('未找到 Edge'); process.exit(2); }
  const pageFile = fs.existsSync(APK_PAGE) ? APK_PAGE : path.join(ROOT, 'AudioForge-offline.html');
  if (!fs.existsSync(WAV)) { console.error('缺少 sample.wav，请先跑 node tests/run-tests.js'); process.exit(2); }
  console.log('测试页面：' + path.relative(ROOT, pageFile));

  const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2,
    isMobile: true, hasTouch: true, acceptDownloads: true
  });
  const page = await ctx.newPage();
  const jsErrors = [], external = [];
  page.on('pageerror', e => jsErrors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') jsErrors.push(m.text()); });
  page.on('request', r => { if (/^https?:/i.test(r.url())) external.push(r.url()); });
  await page.addInitScript(MOCK_BRIDGE);

  try {
    await page.goto('file:///' + pageFile.replace(/\\/g, '/'), { waitUntil: 'load' });

    console.log('\n=== 01 原生环境识别 ===');
    const badge = await page.locator('#netBadge').textContent();
    ok('离线徽标显示「无网络权限」', /无网络权限/.test(badge), badge.trim());
    ok('桥接对象被识别为原生', await page.evaluate(() => !!(window.AudioForge && window.AudioForge.beginSave)));
    const help = await page.locator('#helpModal').textContent();
    ok('帮助文案已换成 APK 版（无 PWA 安装说明）',
      /没有联网权限/.test(help) && !/Safari|安装应用|下载到浏览器/.test(help));
    const html = fs.readFileSync(pageFile, 'utf8');
    ok('内置页面含原生分块保存代码', html.includes('AudioForge.appendSave') && html.includes('nativeSave'));

    console.log('\n=== 02 导入与导出 ===');
    await page.locator('#fileInput').setInputFiles(WAV);
    await page.waitForFunction(() => !document.getElementById('fileBar').hidden, null, { timeout: 20000 });
    ok('音频导入成功', await page.locator('#fileBar').isVisible());
    await page.locator('#formatSelect').selectOption('wav');
    await page.locator('#exportBtn').click();
    await page.waitForFunction(() => /导出成功/.test(document.getElementById('exportNotice').textContent), null, { timeout: 40000 });
    ok('导出成功提示出现', true);

    const linkText = (await page.locator('#downloadLink').textContent()).trim();
    ok('下载入口改为「保存到手机…」', /保存到手机/.test(linkText), linkText);
    ok('不再使用 <a download>', await page.locator('#downloadLink').getAttribute('download') === null);
    ok('Web Share 按钮已隐藏', await page.locator('#shareBtn').isHidden());
    const notice = await page.locator('#exportNotice').textContent();
    ok('提示引导用户点保存按钮', /保存到手机/.test(notice));
    const before = await page.evaluate(() => window.__af.begin);
    ok('导出本身不自动弹保存框（交给用户点击）', before === 0, 'beginSave=' + before);
    await page.locator('#downloadRow').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(OUT, 'apk-ui.png'), fullPage: false });

    console.log('\n=== 03 原生分块保存 ===');
    await page.locator('#downloadLink').click();
    await page.waitForFunction(() => window.__af.end === 1, null, { timeout: 20000 });
    const saved = await page.evaluate(() => {
      const st = window.__af;
      let total = 0;
      const arrays = st.chunks.map(c => {
        const s = atob(c), u = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
        total += u.length; return u;
      });
      const all = new Uint8Array(total);
      let o = 0; arrays.forEach(a => { all.set(a, o); o += a.length; });
      return {
        name: st.name, chunks: st.chunks.length, len: total, abort: st.abort,
        riff: String.fromCharCode.apply(null, all.subarray(0, 4)),
        wave: String.fromCharCode.apply(null, all.subarray(8, 12)),
        declared: new DataView(all.buffer).getUint32(4, true),
        fmt: String.fromCharCode.apply(null, all.subarray(12, 16))
      };
    });
    ok('保存文件名带 .wav', /\.wav$/i.test(saved.name), saved.name);
    ok('数据被分块传输（>1 块）', saved.chunks > 1, saved.chunks + ' 块');
    ok('还原后的字节是合法 RIFF/WAVE', saved.riff === 'RIFF' && saved.wave === 'WAVE' && saved.fmt === 'fmt ',
      saved.riff + '/' + saved.wave + '/' + saved.fmt);
    ok('WAV 长度声明与实际一致', saved.declared + 8 === saved.len,
      saved.declared + ' + 8 vs ' + saved.len);
    ok('保存流程正常结束（未 abort）', saved.abort === 0 && saved.len > 44, saved.len + ' B');

    console.log('\n=== 04 重复保存与失败提示 ===');
    await page.locator('#downloadLink').click();
    await page.waitForFunction(() => window.__af.end === 2, null, { timeout: 20000 });
    const again = await page.evaluate(() => ({ begin: window.__af.begin, chunks: window.__af.chunks.length }));
    ok('可重复保存且每轮重新分块', again.begin === 2 && again.chunks === saved.chunks,
      'begin=' + again.begin + ' chunks=' + again.chunks);

    await page.evaluate(() => { window.__af.failBegin = true; });
    await page.locator('#downloadLink').click();
    await page.waitForTimeout(300);
    const toastText = await page.locator('#toastHost').textContent();
    ok('原生返回失败时给出中文提示', /无法开始保存|存储空间/.test(toastText), (toastText || '').trim().slice(0, 60));
    ok('失败后没有产生半成品数据', await page.evaluate(() => window.__af.end) === 2);

    console.log('\n=== 05 无异常 / 无网络 ===');
    ok('全程无 JS 异常', jsErrors.length === 0, jsErrors.slice(0, 2).join(' | '));
    ok('全程零外部网络请求', external.length === 0, external.slice(0, 2).join(' | '));

    await page.screenshot({ path: path.join(OUT, 'apk-bridge.png'), fullPage: false });
  } catch (e) {
    fail++;
    console.log('  FAIL  测试中断：' + (e && e.message ? e.message : e));
  } finally {
    await browser.close();
  }

  console.log('\n────────────────────────────');
  console.log('  通过 ' + pass + ' 项 / 失败 ' + fail + ' 项');
  console.log('────────────────────────────');
  process.exit(fail ? 1 : 0);
})();
