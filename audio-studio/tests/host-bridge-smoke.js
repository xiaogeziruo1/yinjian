/*!
 * host-bridge-smoke.js — 宿主接入层端到端测试
 *
 * 覆盖两种宿主：
 *   ① 桌面工作台：真实 127.0.0.1 HTTP 服务（GET 音频 / pending 轮询 / POST 导出）
 *   ② 合并版安卓 App：注入模拟 JavascriptInterface（分块读取 + 分块保存）
 * 另外验证独立版（无宿主注入）不出现联动状态条、行为不变。
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

const ROOT = path.resolve(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'AudioForge-offline.html'), 'utf8');
const SAMPLE = fs.readFileSync(path.join(__dirname, 'sample.wav'));
const OUT = path.join(__dirname, 'out');
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
fs.mkdirSync(OUT, { recursive: true });

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ───────────── 通用 mock 服务 ─────────────
function makeServer(opts) {
  const state = {
    token: 't1',
    audio: SAMPLE,
    name: '提取的音频.mp3',
    pending: { token: 't1', name: '提取的音频.mp3', size: SAMPLE.length },
    exports: [],
    saved: null
  };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/' || u.pathname === '/index.html') {
      let html = HTML;
      if (opts.desktop) {
        html = html.replace('<head>', '<head><script>window.__AF_DESKTOP__=' + JSON.stringify({
          audioUrl: '/__af/audio', pendingUrl: '/__af/pending', exportUrl: '/__af/export'
        }) + ';</script>');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (u.pathname === '/__af/audio') {
      if (!state.audio) { res.writeHead(204); res.end(); return; }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'X-AF-Name': encodeURIComponent(state.name),
        'X-AF-Mime': 'audio/wav',
        'X-AF-Token': state.token,
        'Content-Length': state.audio.length
      });
      res.end(state.audio);
      return;
    }
    if (u.pathname === '/__af/pending') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(state.pending));
      return;
    }
    if (u.pathname === '/__af/export' && req.method === 'POST') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const buf = Buffer.concat(chunks);
        state.exports.push({ name: decodeURIComponent(req.headers['x-af-name'] || ''), bytes: buf });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, path: 'C:/Users/Me/Downloads/视频提取/' + state.exports.at(-1).name }));
      });
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  return { server, state };
}
function listen(srv) {
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)));
}

async function run() {
  const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--no-sandbox'] });
  const errors = [];

  // ══════════════ ① 桌面工作台 ══════════════
  console.log('\n=== 01 桌面工作台（本地 HTTP 服务）===');
  {
    const { server, state } = makeServer({ desktop: true });
    const port = await listen(server);
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push('desktop: ' + e.message));
    const downloads = [];
    page.on('download', d => downloads.push(d.suggestedFilename()));
    await page.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'load' });
    await page.waitForFunction(() => !document.getElementById('fileBar').hidden, { timeout: 20000 });

    ok('联动状态条已出现', await page.locator('#afHostBar').count() === 1);
    ok('宿主类型识别为 desktop',
      await page.evaluate(() => window.AudioForgeHostInfo && window.AudioForgeHostInfo.kind) === 'desktop');
    ok('提取的音频被自动载入',
      (await page.locator('#fileName').textContent()).includes('提取的音频'),
      await page.locator('#fileName').textContent());
    const dur = await page.locator('#clipDuration').textContent();
    ok('波形与片段时长有效', dur && dur !== '00:00.000', dur);
    const barText = await page.locator('#afHostBar').innerText();
    ok('状态条显示已载入', /已载入/.test(barText), barText.slice(0, 80));
    ok('导出文件名自动带 _剪辑 后缀',
      (await page.locator('#nameInput').inputValue()).includes('_剪辑'),
      await page.locator('#nameInput').inputValue());

    // 开启增强 + 缩短片段，验证导出内容确实是处理后的
    await page.locator('.mode-card[data-mode="normalize"] [data-on="normalize"]').check();
    await page.locator('#startInput').fill('00:00.100');
    await page.locator('#startInput').press('Enter');
    await page.locator('#endInput').fill('00:00.900');
    await page.locator('#endInput').press('Enter');
    await page.waitForTimeout(500);
    await page.selectOption('#formatSelect', 'wav');
    await page.locator('#exportBtn').click();
    await page.waitForFunction(() => /已保存到|自动保存失败/.test(document.getElementById('downloadHint').textContent), { timeout: 30000 });
    await sleep(200);

    ok('导出结果回传到工作台', state.exports.length === 1, 'exports=' + state.exports.length);
    if (state.exports.length) {
      const b = state.exports[0].bytes;
      ok('回传的是合法 RIFF/WAVE',
        b.length > 44 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WAVE',
        'size=' + b.length + ' head=' + b.toString('ascii', 0, 4));
      ok('回传文件名带正确扩展名', /\.wav$/.test(state.exports[0].name), state.exports[0].name);
      const declared = b.readUInt32LE(40);
      ok('WAV 数据长度声明一致', declared === b.length - 44, declared + ' vs ' + (b.length - 44));
      const clipSec = (0.9 - 0.1);
      ok('导出的是剪辑后的短片段（非整段）', b.length < SAMPLE.length, b.length + ' < ' + SAMPLE.length);
    }
    const hint = await page.locator('#downloadHint').textContent();
    ok('界面显示保存路径', /已保存到.*视频提取/.test(hint), hint);
    ok('宿主模式不重复触发浏览器下载', downloads.length === 0, downloads.join(','));
    ok('导出按钮文案为「重新保存到目录…」',
      (await page.locator('#downloadLink').textContent()).includes('重新保存'));

    // pending：模拟提取器又产出了一个新 MP3
    state.token = 't2';
    state.pending = { token: 't2', name: '新提取的歌曲.mp3', size: SAMPLE.length };
    state.name = '新提取的歌曲.mp3';
    await page.waitForFunction(() => {
      const p = document.querySelector('#afHostBar button:last-child');
      return p && !p.hidden;
    }, { timeout: 10000 }).catch(() => { });
    const pendingBtn = page.locator('#afHostBar button').last();
    ok('检测到新音频时出现提示条', !(await pendingBtn.isHidden()), await pendingBtn.textContent().catch(() => ''));
    ok('提示条包含新文件名', /新提取的歌曲/.test((await pendingBtn.textContent()) || ''));
    await pendingBtn.click();
    await page.waitForFunction(() => document.getElementById('fileName').textContent.includes('新提取的歌曲'), { timeout: 20000 });
    ok('点提示条可载入新音频',
      (await page.locator('#fileName').textContent()).includes('新提取的歌曲'));

    await page.screenshot({ path: path.join(OUT, 'host-desktop.png'), fullPage: false });
    await ctx.close(); server.close();
  }

  // ══════════════ ② 合并版安卓 App ══════════════
  console.log('\n=== 02 合并版安卓 App（模拟原生桥）===');
  {
    const { server } = makeServer({ desktop: false });
    const port = await listen(server);
    const CH = 96 * 1024;
    const chunks = [];
    for (let i = 0; i < SAMPLE.length; i += CH) chunks.push(SAMPLE.subarray(i, Math.min(i + CH, SAMPLE.length)).toString('base64'));
    const meta = JSON.stringify({ name: '抓到的音频.m4a', mime: 'audio/mp4', size: SAMPLE.length, chunks: chunks.length, token: 'a1' });

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, acceptDownloads: true });
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push('android: ' + e.message));
    const downloads = [];
    page.on('download', d => downloads.push(d.suggestedFilename()));
    await page.addInitScript(({ meta, chunks }) => {
      window.__afSink = { begin: 0, parts: [], ended: 0, aborted: 0, name: '' };
      window.AudioForgeSource = {
        getMeta: () => meta,
        getChunk: i => chunks[i] || '',
        goBack: () => { window.__afSink.goBack = (window.__afSink.goBack || 0) + 1; },
        notify: m => { window.__afSink.notified = m; }
      };
      window.AudioForgeSink = {
        beginSave: n => { window.__afSink.begin++; window.__afSink.name = n; return true; },
        appendSave: b => { window.__afSink.parts.push(b); return true; },
        endSave: () => { window.__afSink.ended++; return true; },
        abortSave: () => { window.__afSink.aborted++; return true; }
      };
    }, { meta, chunks });
    await page.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'load' });
    await page.waitForFunction(() => !document.getElementById('fileBar').hidden, { timeout: 20000 });

    ok('宿主类型识别为 android',
      await page.evaluate(() => window.AudioForgeHostInfo && window.AudioForgeHostInfo.kind) === 'android');
    ok('状态条显示已连接音频提取器', /音频提取器/.test(await page.locator('#afHostBar').innerText()));
    ok('Java 分块音频被自动载入',
      (await page.locator('#fileName').textContent()).includes('抓到的音频'),
      await page.locator('#fileName').textContent());
    ok('载入后回调通知了原生层',
      (await page.evaluate(() => window.__afSink.notified || '')).startsWith('loaded:'));
    ok('提供「返回提取器」按钮',
      (await page.locator('#afHostBar').innerText()).includes('返回提取器'));

    await page.selectOption('#formatSelect', 'wav');
    await page.locator('#exportBtn').click();
    await page.waitForFunction(() => window.__afSink && window.__afSink.ended > 0, { timeout: 30000 });
    const sink = await page.evaluate(() => {
      const s = window.__afSink;
      return { begin: s.begin, ended: s.ended, aborted: s.aborted, name: s.name, count: s.parts.length, parts: s.parts };
    });
    ok('导出走 beginSave / endSave', sink.begin === 1 && sink.ended === 1, JSON.stringify({ begin: sink.begin, ended: sink.ended }));
    ok('导出数据按分块回传', sink.count >= 1, 'chunks=' + sink.count);
    ok('未触发 abortSave', sink.aborted === 0);
    const joined = Buffer.concat(sink.parts.map(p => Buffer.from(p, 'base64')));
    ok('拼回的字节是合法 RIFF/WAVE',
      joined.length > 44 && joined.toString('ascii', 0, 4) === 'RIFF' && joined.toString('ascii', 8, 12) === 'WAVE',
      'size=' + joined.length);
    ok('导出文件名扩展名正确', /\.wav$/.test(sink.name), sink.name);
    const hint = await page.locator('#downloadHint').textContent();
    ok('界面提示保存成功', /已保存到/.test(hint), hint);
    ok('安卓宿主模式不触发浏览器下载', downloads.length === 0, downloads.join(','));

    await page.locator('#afHostBar button').filter({ hasText: '返回提取器' }).click();
    ok('「返回提取器」可调起原生返回',
      (await page.evaluate(() => window.__afSink.goBack || 0)) === 1);

    await page.screenshot({ path: path.join(OUT, 'host-android.png'), fullPage: false });
    await ctx.close(); server.close();
  }

  // ══════════════ ③ 独立版不受影响 ══════════════
  console.log('\n=== 03 独立版（无宿主注入）===');
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push('standalone: ' + e.message));
    await page.goto('file:///' + path.join(ROOT, 'AudioForge-offline.html').replace(/\\/g, '/'), { waitUntil: 'load' });
    await page.waitForTimeout(400);
    ok('独立版不出现联动状态条', await page.locator('#afHostBar').count() === 0);
    ok('独立版未暴露宿主信息', await page.evaluate(() => !window.AudioForgeHostInfo));
    ok('独立版仍暴露通用 API（不影响原有逻辑）', await page.evaluate(() => !!window.AudioForgeAPI));
    ok('独立版导入区仍可用', await page.locator('#fileInput').count() === 1);
    await ctx.close();
  }

  console.log('\n=== 04 异常检查 ===');
  ok('全程无 JS 异常', errors.length === 0, errors.join(' | '));

  await browser.close();
  console.log('\n────────────────────────────');
  console.log('  通过 ' + pass + ' 项 / 失败 ' + fail + ' 项');
  console.log('────────────────────────────\n');
  if (fail) process.exit(1);
}

run().catch(e => { console.error('测试异常：', e); process.exit(1); });
