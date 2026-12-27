/* 手机端 / PWA 离线端到端测试：node tests/mobile-smoke.js
 * 模拟 390×844 触屏手机，验证：布局、触摸目标、Service Worker 断网可用、
 * 单文件版在完全断网下零网络请求运行。 */
'use strict';
const { chromium } = require('playwright-core');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(__dirname, 'out');
const PORT = 8791;   // 避开常见的 8765（本机可能被其他程序占用）
const BASE = 'http://127.0.0.1:' + PORT + '/';
const SINGLE = 'file:///' + path.join(ROOT, 'AudioForge-offline.html').replace(/\\/g, '/');
const WAV = path.join(__dirname, 'sample.wav');
if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name + (extra ? '  ' + extra : '')); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  ' + extra : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* 02/03 现在在手机上默认收起。本套测试验证的是卡片内部原有功能与布局，
   所以每次页面加载后显式展开；折叠行为由 tests/collapse-smoke.js 专项覆盖。 */
async function ensureExpanded(page) {
  await page.evaluate(() => {
    ['edit', 'enhance'].forEach(k => {
      const card = document.getElementById(k + 'Card');
      if (card && card.classList.contains('is-collapsed')) {
        document.getElementById(k + 'Head').click();
      }
    });
  });
  await sleep(90);
}

async function reachable(url) {
  try { const r = await fetch(url, { signal: AbortSignal.timeout(1200) }); return r.ok; }
  catch (_) { return false; }
}

const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
function mobileOptions(extra) {
  return Object.assign({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    userAgent: MOBILE_UA,
    acceptDownloads: true,
    serviceWorkers: 'allow'
  }, extra || {});
}

(async () => {
  if (!fs.existsSync(EDGE)) { console.error('未找到 Edge：' + EDGE); process.exit(2); }

  let server = null;
  if (!(await reachable(BASE))) {
    server = spawn('python', ['serve.py'], {
      cwd: ROOT,
      env: Object.assign({}, process.env, {
        AUDIOFORGE_NO_BROWSER: '1', AUDIOFORGE_PORT: String(PORT)
      }),
      stdio: 'ignore'
    });
    let up = false;
    for (let i = 0; i < 40; i++) { if (await reachable(BASE)) { up = true; break; } await sleep(250); }
    if (!up) { console.error('本地服务启动失败'); process.exit(2); }
  }

  const browser = await chromium.launch({
    executablePath: EDGE, headless: true,
    args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox']
  });

  try {
    // ══════════════════════════════════════════════════
    console.log('\n=== A. PWA 安装能力 / manifest / 图标 ===');
    const ctx = await browser.newContext(mobileOptions());
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

    const resp = await page.goto(BASE + 'index.html', { waitUntil: 'load' });
    ok('首页 HTTP 200', resp && resp.status() === 200);
    await page.waitForTimeout(700);
    await ensureExpanded(page);

    const manifest = await (await page.request.get(BASE + 'manifest.webmanifest')).json();
    ok('manifest 名称与独立显示模式', manifest.short_name === '音剪' && manifest.display === 'standalone');
    ok('manifest 含 any + maskable 图标',
      manifest.icons.some(i => i.purpose === 'any') && manifest.icons.some(i => i.purpose === 'maskable'));
    let iconsOK = true;
    for (const i of manifest.icons.concat([{ src: 'icons/apple-touch-icon.png' }])) {
      const r = await page.request.get(BASE + i.src);
      if (!r.ok() || (r.headers()['content-type'] || '').indexOf('image/png') < 0) iconsOK = false;
    }
    ok('全部图标可访问且 MIME 正确', iconsOK);

    const swReady = await page.waitForFunction(async () => {
      if (!('serviceWorker' in navigator)) return false;
      try { const r = await navigator.serviceWorker.ready; return !!r.active; } catch (_) { return false; }
    }, null, { timeout: 20000 }).then(() => true).catch(() => false);
    ok('Service Worker 已激活', swReady);
    const cacheInfo = await page.evaluate(async () => {
      const keys = await caches.keys();
      const all = [];
      for (const k of keys) { const c = await caches.open(k); for (const r of await c.keys()) all.push(new URL(r.url).pathname); }
      return { keys, all };
    });
    const need = ['/index.html', '/styles.css', '/js/app.js', '/js/audio-engine.js',
      '/vendor/lame.min.js', '/manifest.webmanifest', '/icons/icon-192.png'];
    ok('关键资源全部预缓存', need.every(p => cacheInfo.all.includes(p)),
      '缓存 ' + cacheInfo.all.length + ' 项');

    // ══════════════════════════════════════════════════
    console.log('\n=== B. 手机布局与触摸目标 ===');
    const layout = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      iw: window.innerWidth,
      nudgeVisible: getComputedStyle(document.querySelector('.nudge-row')).display !== 'none',
      modeXs: [...document.querySelectorAll('.mode-card')].map(e => Math.round(e.getBoundingClientRect().x)),
      sizes: ['exportBtn', 'playOriginalBtn', 'helpBtn', 'zoomInBtn', 'previewBtn', 'installBtn']
        .map(id => { const r = document.getElementById(id).getBoundingClientRect(); return { id, h: Math.round(r.height) }; }),
      netBadge: document.getElementById('netBadge').textContent.trim(),
      fontOfInput: getComputedStyle(document.getElementById('startInput')).fontSize
    }));
    ok('无横向溢出', layout.sw <= layout.iw + 1, layout.sw + ' / ' + layout.iw);
    ok('时间微调按钮在手机上可见', layout.nudgeVisible);
    ok('增强卡片单列排列', new Set(layout.modeXs).size === 1, 'x=' + layout.modeXs.join(','));
    ok('主要按钮触摸高度 ≥ 36px', layout.sizes.filter(s => s.id !== 'installBtn').every(s => s.h >= 36),
      layout.sizes.map(s => s.id + ':' + s.h).join(' '));
    ok('输入框字号 16px（防 iOS 聚焦缩放）', layout.fontOfInput === '16px', layout.fontOfInput);
    ok('离线状态徽标可见', /离线/.test(layout.netBadge), layout.netBadge);
    ok('页面加载无 JS 错误', errors.length === 0, errors.slice(0, 3).join(' | '));

    // ══════════════════════════════════════════════════
    console.log('\n=== C. 手机交互（触摸 / 微调 / 增强 / 导出）===');
    await page.locator('#fileInput').setInputFiles(WAV);
    await page.waitForFunction(() => !document.getElementById('fileBar').hidden, null, { timeout: 15000 });
    await page.waitForTimeout(500);
    ok('手机上成功导入 WAV', (await page.locator('#fileMeta').textContent()).includes('WAV'));
    ok('波形已绘制', await page.evaluate(() => {
      const c = document.getElementById('waveCanvas');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let n = 0; for (let i = 3; i < d.length; i += 400) if (d[i] > 0) n++;
      return n > 30;
    }));

    await page.locator('[data-nudge="start:0.1"]').tap();
    await page.waitForTimeout(220);
    ok('触摸 +0.1s 微调生效', (await page.locator('#startInput').inputValue()) === '00:00.100',
      await page.locator('#startInput').inputValue());
    await page.locator('[data-nudge="end:-0.1"]').tap();
    await page.waitForTimeout(220);
    ok('触摸 −0.1s 微调生效', (await page.locator('#endInput').inputValue()) === '00:01.400',
      await page.locator('#endInput').inputValue());

    await page.locator('[data-preset="vocal"]').tap();
    await page.waitForTimeout(1600);
    ok('触摸应用预设并生成预览', /已就绪/.test(await page.locator('#processStatus').textContent()),
      await page.locator('#processStatus').textContent());
    await page.locator('#abSwitch button[data-ab="B"]').tap();
    ok('触摸切换 A/B', (await page.locator('#abSwitch button[data-ab="B"].active').count()) === 1);
    await page.locator('#playOriginalBtn').tap();
    await page.waitForTimeout(250);
    ok('手机上可播放', (await page.locator('#playOriginalBtn').textContent()).includes('暂停'));
    await page.locator('#stopBtn').tap();

    const dl = page.waitForEvent('download', { timeout: 30000 });
    await page.locator('#exportBtn').tap();
    const d = await dl;
    const saved = path.join(OUT, 'mobile-' + d.suggestedFilename());
    await d.saveAs(saved);
    const mp3 = fs.readFileSync(saved);
    ok('手机上导出 MP3 成功', mp3.length > 3000 && mp3[0] === 0xFF, d.suggestedFilename() + ' · ' + mp3.length + ' B');
    const shareState = await page.evaluate(() => ({
      hidden: document.getElementById('shareBtn').hidden,
      capability: !!(navigator.share && navigator.canShare)
    }));
    ok('保存/分享按钮按能力正确显示', shareState.hidden === !shareState.capability || !shareState.capability,
      'hidden=' + shareState.hidden + ' canShare=' + shareState.capability);

    // 触摸拖动手柄放在最后：CDP 手工触摸序列会干扰浏览器后续的 click 合成
    await page.locator('#waveCanvas').scrollIntoViewIfNeeded();
    await page.waitForTimeout(180);
    const waveBox = await page.locator('#waveCanvas').boundingBox();
    const durSec = 1.5;
    const startX = waveBox.x + (0.1 / durSec) * waveBox.width;
    const y = waveBox.y + waveBox.height / 2;
    const targetX = waveBox.x + (0.3 / durSec) * waveBox.width;
    const before = await page.locator('#startInput').inputValue();
    const cdp = await ctx.newCDPSession(page);
    try {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: startX, y, id: 0 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: targetX, y, id: 0 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(350);
      const after = await page.locator('#startInput').inputValue();
      ok('触摸拖动波形手柄生效', after !== before && /00:00\.2|00:00\.3/.test(after), before + ' → ' + after);
    } catch (e) {
      ok('触摸拖动波形手柄生效', false, 'CDP 触摸事件失败：' + e.message);
    }

    await page.screenshot({ path: path.join(OUT, 'mobile-pwa.png'), fullPage: true });

    // ══════════════════════════════════════════════════
    console.log('\n=== D. 断网后重载：完整离线可用 ===');
    await ctx.setOffline(true);
    await page.reload({ waitUntil: 'load', timeout: 20000 });
    await page.waitForTimeout(400);
    await ensureExpanded(page);
    ok('飞行模式下页面仍从缓存加载', await page.evaluate(() => !!window.AudioEngine));
    ok('离线状态提示正确', /离线/.test(await page.locator('#netBadge').textContent()),
      (await page.locator('#netBadge').textContent()).trim());
    ok('离线时样式仍在', await page.evaluate(() => getComputedStyle(document.querySelector('.card')).backgroundColor !== 'rgba(0, 0, 0, 0)'));

    await page.locator('#fileInput').setInputFiles(WAV);
    await page.waitForFunction(() => !document.getElementById('fileBar').hidden, null, { timeout: 15000 });
    await page.waitForTimeout(400);
    ok('断网时仍可导入并解码音频', (await page.locator('#fileMeta').textContent()).includes('WAV'));
    await page.locator('[data-preset="clean"]').tap();
    await page.waitForTimeout(1500);
    ok('断网时音质增强仍可用', /已就绪/.test(await page.locator('#processStatus').textContent()));
    await page.locator('#formatSelect').selectOption('wav');
    const dl2 = page.waitForEvent('download', { timeout: 30000 });
    await page.locator('#exportBtn').tap();
    const d2 = await dl2;
    const saved2 = path.join(OUT, 'mobile-offline-' + d2.suggestedFilename());
    await d2.saveAs(saved2);
    const wav = fs.readFileSync(saved2);
    ok('断网时仍可导出 WAV', wav.toString('ascii', 0, 4) === 'RIFF' && wav.length > 5000,
      d2.suggestedFilename() + ' · ' + wav.length + ' B');
    ok('离线流程无 JS 错误', errors.length === 0, errors.slice(0, 3).join(' | '));
    await ctx.setOffline(false);
    await ctx.close();

    // ══════════════════════════════════════════════════
    console.log('\n=== E. 单文件离线版（file:// + 断网 + 零外部请求）===');
    const ctx2 = await browser.newContext(mobileOptions());
    await ctx2.setOffline(true);
    const p2 = await ctx2.newPage();
    const err2 = [];
    const reqs = [];
    p2.on('pageerror', e => err2.push(e.message));
    p2.on('console', m => { if (m.type() === 'error') err2.push(m.text()); });
    p2.on('request', r => reqs.push(r.url()));
    await p2.goto(SINGLE, { waitUntil: 'load' });
    await p2.waitForTimeout(500);
    await ensureExpanded(p2);
    ok('单文件版在 file:// 断网下加载成功', await p2.evaluate(() => !!window.AudioEngine && !!window.lamejs));
    const external = reqs.filter(u => !/^(file:|blob:|data:)/.test(u));
    ok('零外部网络请求', external.length === 0, external.slice(0, 3).join(' | '));
    ok('单文件版无横向溢出', await p2.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await p2.locator('#fileInput').setInputFiles(WAV);
    await p2.waitForFunction(() => !document.getElementById('fileBar').hidden, null, { timeout: 15000 });
    await p2.waitForTimeout(400);
    ok('单文件版可导入音频', (await p2.locator('#fileMeta').textContent()).includes('WAV'));
    const dl3 = p2.waitForEvent('download', { timeout: 30000 });
    await p2.locator('#exportBtn').tap();
    const d3 = await dl3;
    const saved3 = path.join(OUT, 'single-' + d3.suggestedFilename());
    await d3.saveAs(saved3);
    const singleMp3 = fs.readFileSync(saved3);
    ok('单文件版断网可导出 MP3', singleMp3.length > 3000 && singleMp3[0] === 0xFF,
      d3.suggestedFilename() + ' · ' + singleMp3.length + ' B');
    ok('单文件版无 JS 错误', err2.length === 0, err2.slice(0, 3).join(' | '));
    await p2.screenshot({ path: path.join(OUT, 'mobile-single-file.png'), fullPage: true });
    await ctx2.close();
  } finally {
    await browser.close();
    if (server) server.kill();
  }

  console.log('\n────────────────────────────');
  console.log('  通过 ' + pass + ' 项 / 失败 ' + fail + ' 项');
  console.log('  截图: tests/out/mobile-pwa.png, mobile-single-file.png');
  console.log('────────────────────────────\n');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('手机端测试异常：', e); process.exit(2); });
