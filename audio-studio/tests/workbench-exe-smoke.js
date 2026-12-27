/*!
 * workbench-exe-smoke.js — 验证打包后的 AudioWorkbench.exe 自身可运行
 *
 * 用 --headless 启动 exe（不弹控制面板），确认内嵌 HTML 资源、本地服务端点、
 * 浏览器自动载入与导出回存在真正的打包产物里都正常。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { chromium } = require('playwright-core');

const ROOT = path.resolve(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'AudioWorkbench.exe');
const SAMPLE = fs.readFileSync(path.join(__dirname, 'sample.wav'));
const WATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'af-exe-'));
const EXPORT_DIR = path.join(WATCH, '剪辑结果');
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x ? '  → ' + x : '')); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function freePort() {
  return new Promise(resolve => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function waitReady(port, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/', { signal: AbortSignal.timeout(1500) });
      if (r.ok) return true;
    } catch (_) { }
    await sleep(300);
  }
  return false;
}

async function run() {
  console.log('\n=== 00 打包产物 ===');
  ok('AudioWorkbench.exe 存在', fs.existsSync(EXE));
  if (!fs.existsSync(EXE)) throw new Error('缺少 exe');
  const size = fs.statSync(EXE).size;
  ok('体积合理（含内嵌页面与 Python 运行时）', size > 5 * 1048576, (size / 1048576).toFixed(1) + ' MB');

  fs.copyFileSync(path.join(__dirname, 'sample.wav'), path.join(WATCH, '提取测试.mp3'));
  const port = await freePort();
  const proc = spawn(EXE, ['--headless', '--port', String(port), '--watch', WATCH],
    { cwd: ROOT, stdio: 'ignore', windowsHide: true });
  const ready = await waitReady(port);
  console.log('\n=== 01 exe 本地服务 ===');
  ok('exe 启动后本地服务可访问', ready, 'port=' + port);
  if (!ready) { proc.kill(); throw new Error('exe 服务未就绪'); }

  const html = await (await fetch('http://127.0.0.1:' + port + '/')).text();
  ok('内嵌页面已打进 exe', html.includes('音剪') && html.length > 200000, html.length + ' chars');
  ok('页面注入了桌面宿主配置', html.includes('window.__AF_DESKTOP__'));
  ok('页面包含音频引擎与 MP3 编码器', html.includes('AudioEngine') && html.includes('Mp3Encoder'));
  ok('页面包含宿主桥接层', html.includes('AudioForgeSource') && html.includes('setExportHook'));
  ok('页面无外部资源引用', !/<script src=|<link rel="stylesheet"/.test(html));

  console.log('\n=== 02 浏览器全链路 ===');
  const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'load' });
  await page.waitForFunction(() => !document.getElementById('fileBar').hidden, { timeout: 20000 });
  ok('exe 提供的页面能自动载入提取音频',
    (await page.locator('#fileName').textContent()).includes('提取测试'));
  await page.selectOption('#formatSelect', 'wav');
  await page.locator('#exportBtn').click();
  await page.waitForFunction(() => /已保存到|自动保存失败/.test(document.getElementById('downloadHint').textContent), { timeout: 30000 });
  await sleep(300);
  const files = fs.existsSync(EXPORT_DIR) ? fs.readdirSync(EXPORT_DIR).filter(n => n.endsWith('.wav')) : [];
  ok('exe 能把剪辑结果写回提取目录', files.length === 1, files.join(','));
  if (files.length) {
    const b = fs.readFileSync(path.join(EXPORT_DIR, files[0]));
    ok('导出文件是合法 WAV', b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WAVE');
  }
  ok('原提取文件保持不变', fs.readFileSync(path.join(WATCH, '提取测试.mp3')).equals(SAMPLE));
  ok('全程无 JS 异常', errors.length === 0, errors.join(' | '));

  await ctx.close();
  await browser.close();
  proc.kill();
  console.log('\n────────────────────────────');
  console.log('  通过 ' + pass + ' 项 / 失败 ' + fail + ' 项');
  console.log('────────────────────────────\n');
  if (fail) process.exit(1);
}

run().catch(e => { console.error('测试异常：', e); process.exit(1); });
