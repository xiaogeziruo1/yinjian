/*!
 * desktop-bridge-smoke.js — 桌面工作台真实链路测试
 *
 * 启动 workbench.py --headless（真实 Python 本地服务），模拟提取器往监听目录写 MP3，
 * 再用真实浏览器验证：自动载入 → 剪辑增强 → 导出回存到提取目录 → 新音频提示。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const http = require('http');
const { chromium } = require('playwright-core');

const ROOT = path.resolve(__dirname, '..');
const WORKBENCH = path.join(ROOT, 'desktop-bridge', 'workbench.py');
const SAMPLE = fs.readFileSync(path.join(__dirname, 'sample.wav'));
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const WATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'af-watch-'));
const EXPORT_DIR = path.join(WATCH, '剪辑结果');
const PYTHON = process.env.AF_PYTHON || 'python';

function rawGet(port, hostHeader, urlPath) {
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET',
      headers: { Host: hostHeader } }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function startServer() {
  return new Promise((resolve, reject) => {
    const proc = spawn(PYTHON, [WORKBENCH, '--headless', '--port', '0', '--watch', WATCH],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '', err = '';
    const timer = setTimeout(() => reject(new Error('服务启动超时：' + buf + err)), 20000);
    proc.stdout.on('data', d => {
      buf += d.toString();
      const m = buf.match(/AUDIO_WORKBENCH_PORT=(\d+)/);
      if (m) { clearTimeout(timer); resolve({ proc, port: +m[1] }); }
    });
    proc.stderr.on('data', d => { err += d.toString(); });
    proc.on('exit', c => { if (c !== 0 && c !== null) clearTimeout(timer); });
  });
}

async function run() {
  fs.copyFileSync(path.join(__dirname, 'sample.wav'), path.join(WATCH, '刚提取的歌曲.mp3'));
  const { proc, port } = await startServer();
  console.log('\n=== 00 本地服务 ===');
  ok('服务绑定到 127.0.0.1 且端口有效', port > 0, 'port=' + port);

  const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--no-sandbox'] });
  const errors = [];
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));
  const downloads = [];
  page.on('download', d => downloads.push(d.suggestedFilename()));

  console.log('\n=== 01 自动载入提取出的音频 ===');
  const resp = await page.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'load' });
  ok('首页返回 200', resp.status() === 200);
  ok('页面已注入桌面宿主配置',
    await page.evaluate(() => !!window.__AF_DESKTOP__));
  await page.waitForFunction(() => !document.getElementById('fileBar').hidden, { timeout: 20000 });
  const fileName = await page.locator('#fileName').textContent();
  ok('自动载入中文名音频', fileName.includes('刚提取的歌曲'), fileName);
  ok('联动状态条显示来源', /短视频提取器/.test(await page.locator('#afHostBar').innerText()));
  ok('片段时长有效', (await page.locator('#clipDuration').textContent()) !== '00:00.000');

  console.log('\n=== 02 端点协议 ===');
  const pending = await (await fetch('http://127.0.0.1:' + port + '/__af/pending')).json();
  ok('pending 返回 token 与文件名', !!pending.token && pending.name.includes('刚提取的歌曲'), JSON.stringify(pending));
  const audioResp = await fetch('http://127.0.0.1:' + port + '/__af/audio');
  ok('audio 端点返回音频字节', audioResp.status === 200 && (await audioResp.arrayBuffer()).byteLength === SAMPLE.length);
  ok('audio 端点带中文文件名响应头',
    decodeURIComponent(audioResp.headers.get('x-af-name') || '').includes('刚提取的歌曲'));
  const denied = await rawGet(port, 'evil.example.com', '/__af/pending');
  const allowed = await rawGet(port, '127.0.0.1:' + port, '/__af/pending');
  ok('非本机 Host 被拒绝', denied === 403, 'status=' + denied);
  ok('本机 Host 正常放行', allowed === 200, 'status=' + allowed);

  console.log('\n=== 03 剪辑 + 增强 + 导出回存 ===');
  await page.locator('.mode-card[data-mode="normalize"] [data-on="normalize"]').check();
  await page.locator('#startInput').fill('00:00.100');
  await page.locator('#startInput').press('Enter');
  await page.locator('#endInput').fill('00:00.900');
  await page.locator('#endInput').press('Enter');
  await page.waitForTimeout(400);
  await page.selectOption('#formatSelect', 'wav');
  await page.locator('#exportBtn').click();
  await page.waitForFunction(() => /已保存到|自动保存失败/.test(document.getElementById('downloadHint').textContent), { timeout: 30000 });
  await sleep(300);

  const exported = fs.existsSync(EXPORT_DIR) ? fs.readdirSync(EXPORT_DIR).filter(n => n.endsWith('.wav')) : [];
  ok('导出结果写回提取目录的「剪辑结果」子文件夹', exported.length === 1, exported.join(','));
  if (exported.length) {
    const b = fs.readFileSync(path.join(EXPORT_DIR, exported[0]));
    ok('导出文件是合法 RIFF/WAVE',
      b.length > 44 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WAVE',
      'size=' + b.length);
    ok('WAV 数据长度声明一致', b.readUInt32LE(40) === b.length - 44);
    ok('导出的是剪辑后的短片段', b.length < SAMPLE.length, b.length + ' < ' + SAMPLE.length);
  }
  ok('导出文件名带 _剪辑', exported[0] && exported[0].includes('_剪辑'), exported[0]);
  const hint = await page.locator('#downloadHint').textContent();
  ok('界面显示保存路径', /已保存到.*视频提取|已保存到.*af-watch/.test(hint), hint);
  ok('原始提取文件未被修改', fs.readFileSync(path.join(WATCH, '刚提取的歌曲.mp3')).equals(SAMPLE));
  ok('没有触发浏览器重复下载', downloads.length === 0, downloads.join(','));

  console.log('\n=== 04 再次导出不覆盖 ===');
  await page.locator('#exportBtn').click();
  await page.waitForFunction(() => /已保存到|自动保存失败/.test(document.getElementById('downloadHint').textContent), { timeout: 30000 });
  await sleep(300);
  const exported2 = fs.readdirSync(EXPORT_DIR).filter(n => n.endsWith('.wav'));
  ok('重复导出生成新文件而非覆盖', exported2.length === 2, exported2.join(','));

  console.log('\n=== 05 提取器产出新音频 ===');
  fs.copyFileSync(path.join(__dirname, 'sample.wav'), path.join(WATCH, '第二首提取.mp3'));
  await page.waitForFunction(() => {
    const p = document.querySelector('#afHostBar button:last-child');
    return p && !p.hidden;
  }, { timeout: 12000 }).catch(() => { });
  const pendingBtn = page.locator('#afHostBar button').last();
  ok('页面检测到新提取音频', !(await pendingBtn.isHidden()));
  ok('提示包含新文件名', /第二首提取/.test((await pendingBtn.textContent()) || ''));
  await pendingBtn.click();
  await page.waitForFunction(() => document.getElementById('fileName').textContent.includes('第二首提取'), { timeout: 20000 });
  ok('点提示即可切换到新音频',
    (await page.locator('#fileName').textContent()).includes('第二首提取'));

  console.log('\n=== 06 异常检查 ===');
  ok('全程无 JS 异常', errors.length === 0, errors.join(' | '));

  await page.screenshot({ path: path.join(ROOT, 'tests', 'out', 'desktop-workbench.png') });
  await ctx.close();
  await browser.close();
  proc.kill();

  console.log('\n────────────────────────────');
  console.log('  通过 ' + pass + ' 项 / 失败 ' + fail + ' 项');
  console.log('────────────────────────────\n');
  if (fail) process.exit(1);
}

run().catch(e => { console.error('测试异常：', e); process.exit(1); });
