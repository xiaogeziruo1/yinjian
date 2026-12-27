/* 折叠卡片专项测试：node tests/collapse-smoke.js
 * 覆盖默认状态、点击/键盘切换、摘要、状态记忆、收起时导出仍生效、波形重绘。
 * 用本地 http 服务（保证 localStorage 可用），并拦截 Service Worker。
 */
'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const { chromium } = require('playwright-core');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'tests', 'out');
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const SAMPLE = path.join(ROOT, 'tests', 'sample.wav');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS  ' + name + (detail ? '  ' + detail : '')); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? '  ' + detail : '')); }
}

function serve() {
  const srv = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/') p = '/index.html';
    const f = path.join(ROOT, p);
    if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ srv, base: 'http://127.0.0.1:' + srv.address().port + '/' })));
}

const state = () => {
  const get = id => {
    const card = document.getElementById(id + 'Card');
    const body = document.getElementById(id + 'Body');
    const head = document.getElementById(id + 'Head');
    return {
      collapsed: card.classList.contains('is-collapsed'),
      hidden: body.hidden,
      expanded: head.getAttribute('aria-expanded'),
      label: head.querySelector('.collapse-label').textContent,
      summary: document.getElementById(id + 'Summary').textContent
    };
  };
  return { edit: get('edit'), enhance: get('enhance') };
};

async function main() {
  if (!fs.existsSync(SAMPLE)) throw new Error('缺少 tests/sample.wav');
  fs.mkdirSync(OUT, { recursive: true });
  const { srv, base } = await serve();
  const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--no-sandbox'] });

  // 手机：默认折叠
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2,
    isMobile: true, hasTouch: true, acceptDownloads: true, serviceWorkers: 'block',
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36'
  });
  let page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  try {
    console.log('=== 01 手机默认折叠 / 桌面默认展开 ===');
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(150);
    let s = await page.evaluate(state);
    ok('手机：02 默认收起', s.edit.collapsed && s.edit.hidden && s.edit.expanded === 'false');
    ok('手机：03 默认收起', s.enhance.collapsed && s.enhance.hidden && s.enhance.expanded === 'false');
    ok('收起时按钮显示「展开」', s.edit.label === '展开' && s.enhance.label === '展开', s.edit.label + '/' + s.enhance.label);
    ok('收起时摘要有占位说明', /导入音频/.test(s.edit.summary) && /未启用增强/.test(s.enhance.summary), s.edit.summary);
    ok('未导入（禁用态）也能点折叠', await page.locator('#editHead').isEnabled());
    await page.screenshot({ path: path.join(OUT, 'collapse-mobile-closed.png'), clip: { x: 0, y: 0, width: 390, height: 760 } });

    const desk = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
    const dp = await desk.newPage();
    await dp.goto(base, { waitUntil: 'load' });
    await dp.waitForTimeout(120);
    const ds = await dp.evaluate(state);
    ok('桌面：02 默认展开', !ds.edit.collapsed && !ds.edit.hidden && ds.edit.expanded === 'true');
    ok('桌面：03 默认展开', !ds.enhance.collapsed && !ds.enhance.hidden && ds.enhance.expanded === 'true');
    await desk.close();

    console.log('\n=== 02 点击 / 键盘切换 ===');
    await page.locator('#editHead').click();
    s = await page.evaluate(state);
    ok('点标题行展开 02', !s.edit.collapsed && !s.edit.hidden && s.edit.label === '收起');
    ok('展开后 aria-expanded=true', s.edit.expanded === 'true');
    await page.locator('#editHead').click();
    s = await page.evaluate(state);
    ok('再点一次收起 02', s.edit.collapsed && s.edit.hidden);

    await page.locator('#enhanceHead').focus();
    await page.keyboard.press('Enter');
    ok('Enter 可展开 03', !(await page.evaluate(state)).enhance.collapsed);
    await page.keyboard.press('Space');
    ok('Space 可收起 03', (await page.evaluate(state)).enhance.collapsed);
    await page.locator('#enhanceHead').blur();

    console.log('\n=== 03 导入后摘要与波形重绘 ===');
    await page.locator('#fileInput').setInputFiles(SAMPLE);
    await page.waitForFunction(() => !document.getElementById('fileBar').hidden);
    await page.waitForTimeout(250);
    s = await page.evaluate(state);
    ok('导入不会自动展开卡片', s.edit.collapsed && s.enhance.collapsed);
    ok('02 摘要显示实际范围', /→/.test(s.edit.summary) && /时长/.test(s.edit.summary), s.edit.summary);

    await page.locator('#editHead').click();
    await page.waitForTimeout(220);
    const cw = await page.locator('#waveCanvas').evaluate(el => el.clientWidth);
    ok('展开后波形画布恢复实际宽度', cw > 200, 'clientWidth=' + cw);
    const ruler = await page.locator('#timeRuler').evaluate(el => el.children.length);
    ok('展开后时间尺已重绘', ruler > 0, '刻度数=' + ruler);

    console.log('\n=== 04 增强摘要 & 收起时导出仍生效 ===');
    await page.locator('#enhanceHead').click(); // 展开 03
    ok('展开 03 后模式卡片可见', await page.locator('.mode-card[data-mode="denoise"] label.switch').isVisible());
    await page.locator('.mode-card[data-mode="denoise"] label.switch').click();
    await page.waitForTimeout(120);
    ok('降噪开关已开启', await page.locator('.mode-card.is-on').count() === 1);
    await page.locator('#enhanceHead').click(); // 再收起
    s = await page.evaluate(state);
    ok('03 摘要反映已开启模式', /已开启 1 项增强/.test(s.enhance.summary), s.enhance.summary);

    // 收起 02/03 后，导出仍按「当前范围 + 1 项增强」执行
    await page.locator('#editHead').click(); // 02 也收起
    s = await page.evaluate(state);
    ok('导出前两张卡片均已收起', s.edit.collapsed && s.enhance.collapsed);
    await page.selectOption('#formatSelect', 'wav');
    const dl = page.waitForEvent('download', { timeout: 30000 });
    await page.locator('#exportBtn').click();
    const d = await dl;
    const saved = path.join(OUT, 'collapse-export.wav');
    await d.saveAs(saved);
    const buf = fs.readFileSync(saved);
    ok('两张卡片都收起时导出成功', buf.length > 44 && buf.toString('ascii', 0, 4) === 'RIFF', d.suggestedFilename() + ' ' + buf.length + 'B');
    const noticeText = await page.locator('#exportNotice').innerText();
    ok('导出提示含增强项数（设置未被收起重置）', /1 项增强/.test(noticeText), noticeText.replace(/\s+/g, ' ').slice(0, 100));
    ok('导出后卡片仍保持收起', (await page.evaluate(state)).edit.collapsed);

    console.log('\n=== 05 状态记忆 ===');
    // 把 02 展开（与手机默认收起相反），再刷新，确认记住的是用户选择而非默认值
    await page.locator('#editHead').click();
    ok('刷新前 02 为展开', !(await page.evaluate(state)).edit.collapsed);
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(180);
    s = await page.evaluate(state);
    ok('刷新后 02 仍是展开', !s.edit.collapsed, 'collapsed=' + s.edit.collapsed);
    ok('刷新后 03 仍是收起', s.enhance.collapsed);
    const stored = await page.evaluate(() => localStorage.getItem('audioforge.collapse.v1'));
    ok('偏好已写入 localStorage', !!stored && /"edit":false/.test(stored), stored || '');

    console.log('\n=== 06 无异常 ===');
    ok('全程无 JS 异常', errors.length === 0, errors.join(' | '));

    await page.screenshot({ path: path.join(OUT, 'collapse-mobile-open.png'), clip: { x: 0, y: 0, width: 390, height: 760 } });

    console.log('\n=== 07 APK 内嵌页面（用户手机实际加载的那份）===');
    const apkHtml = path.join(ROOT, 'android', 'build', 'assets', 'AudioForge.html');
    if (!fs.existsSync(apkHtml)) {
      console.log('  SKIP  尚未构建 APK，跳过（先跑 npm run build:apk）');
    } else {
      const ap = await ctx.newPage();
      const apErr = [];
      ap.on('pageerror', e => apErr.push(e.message));
      await ap.goto('file:///' + apkHtml.replace(/\\/g, '/'), { waitUntil: 'load' });
      await ap.waitForTimeout(150);
      const a = await ap.evaluate(state);
      ok('APK 页面在安卓 UA 下 02 默认收起', a.edit.collapsed && a.edit.hidden);
      ok('APK 页面在安卓 UA 下 03 默认收起', a.enhance.collapsed && a.enhance.hidden);
      ok('APK 页面摘要文案正常', /导入音频/.test(a.edit.summary) && /未启用增强/.test(a.enhance.summary));
      await ap.locator('#editHead').click();
      ok('APK 页面可展开 02', !(await ap.evaluate(state)).edit.collapsed);
      ok('APK 页面无 JS 异常', apErr.length === 0, apErr.join(' | '));
      await ap.close();
    }
  } finally {
    await browser.close();
    srv.close();
  }
  console.log('\n通过 ' + pass + ' 项 / 失败 ' + fail + ' 项');
  if (fail) process.exitCode = 1;
}

main().catch(e => { console.error('测试异常：' + e.stack); process.exitCode = 1; });
