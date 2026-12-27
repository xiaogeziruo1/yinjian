/* 布局回归：多种手机/平板宽度下检查播放控制区按钮是否重叠、文字是否溢出。
 * 用法：node tests/layout-check.js [要检查的 HTML 路径]
 * 默认检查 AudioForge-offline.html；重建 APK 后可传 android/build/assets/AudioForge.html
 */
'use strict';
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright-core');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'tests', 'out');
const TARGET = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(ROOT, 'AudioForge-offline.html');
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

const VIEWPORTS = [320, 360, 375, 390, 412, 430, 640, 1280];
let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name + (detail ? '  ' + detail : '')); }
  else { fail++; console.log('  ✗ ' + name + (detail ? '  ' + detail : '')); }
}

async function main() {
  if (!fs.existsSync(TARGET)) throw new Error('找不到页面：' + TARGET);
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ executablePath: EDGE, headless: true, args: ['--no-sandbox'] });
  console.log('播放控制区布局检查 → ' + path.relative(ROOT, TARGET) + '\n');

  try {
    for (const width of VIEWPORTS) {
      const mobile = width <= 640;
      const ctx = await browser.newContext({
        viewport: { width, height: 844 },
        deviceScaleFactor: 2,
        isMobile: mobile,
        hasTouch: mobile
      });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.goto('file:///' + TARGET.replace(/\\/g, '/'), { waitUntil: 'load' });
      await page.waitForTimeout(120);
      // 02 卡片在手机宽度下默认收起；本测试量的是播放控制区，先展开
      await page.evaluate(() => {
        const c = document.getElementById('editCard');
        if (c && c.classList.contains('is-collapsed')) document.getElementById('editHead').click();
      });
      await page.waitForTimeout(80);

      const r = await page.evaluate(() => {
        const ids = ['playOriginalBtn', 'stopBtn', 'setStartBtn', 'setEndBtn', 'selectAllBtn'];
        const btns = ids.map(id => {
          const el = document.getElementById(id);
          const b = el.getBoundingClientRect();
          return {
            id, text: el.textContent.trim(),
            x: b.x, y: b.y, w: b.width, h: b.height,
            overflow: el.scrollWidth - el.clientWidth,
            overflowY: el.scrollHeight - el.clientHeight
          };
        });
        const tools = document.querySelector('.transport-tools').getBoundingClientRect();
        return {
          btns,
          tools: { x: tools.x, y: tools.y, w: tools.width, h: tools.height },
          docW: document.documentElement.scrollWidth,
          winW: window.innerWidth
        };
      });

      console.log('[' + width + 'px]');
      // ① 任意两个按钮矩形不得相交（允许 0.5px 以内的边界接触）
      let overlap = null;
      for (let i = 0; i < r.btns.length && !overlap; i++) {
        for (let j = i + 1; j < r.btns.length; j++) {
          const a = r.btns[i], b = r.btns[j];
          const ix = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
          const iy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
          if (ix > 0.5 && iy > 0.5) { overlap = a.id + ' × ' + b.id; break; }
        }
      }
      ok('按钮无重叠', !overlap, overlap || '');

      // ② 文字不得溢出按钮框（这是截图里「设为起…设为终点…全选」糊成一团的根本原因）
      const spill = r.btns.filter(b => b.overflow > 1 || b.overflowY > 1)
        .map(b => b.id + '(' + b.text + ' +' + Math.max(b.overflow, b.overflowY) + 'px)');
      ok('按钮文字未溢出', spill.length === 0, spill.join(' '));

      // ③ 三个辅助按钮必须等宽、同一行
      const t = r.btns.filter(b => ['setStartBtn', 'setEndBtn', 'selectAllBtn'].includes(b.id));
      const sameRow = t.every(b => Math.abs(b.y - t[0].y) < 1);
      const equalW = Math.max(...t.map(b => b.w)) - Math.min(...t.map(b => b.w)) < 1;
      // 桌面端按钮按文字长度自适应（「全选」更窄）是正常设计；移动端才要求三等分
      ok(mobile ? '三个辅助按钮同一行且等宽' : '三个辅助按钮同一行',
        mobile ? (sameRow && equalW) : sameRow,
        '行=' + sameRow + ' 等宽=' + equalW + ' 宽度=' + t.map(b => b.w.toFixed(0)).join('/'));

      // ④ 移动端触摸目标 >= 44px，且辅助按钮独占一行
      if (mobile) {
        const small = r.btns.filter(b => b.h < 43.5).map(b => b.id + '=' + b.h.toFixed(0));
        ok('触摸目标 >=44px', small.length === 0, small.join(' '));
        const mainRow = r.btns.filter(b => ['playOriginalBtn', 'stopBtn'].includes(b.id));
        const separate = Math.abs(t[0].y - mainRow[0].y) > 20;
        ok('辅助按钮独占第二行', separate,
          '主行 y=' + mainRow[0].y.toFixed(0) + ' 辅助行 y=' + t[0].y.toFixed(0));
      }

      // ⑤ 页面不得横向溢出
      ok('无横向溢出', r.docW <= r.winW + 1, 'doc=' + r.docW + ' win=' + r.winW);
      ok('无 JS 异常', errors.length === 0, errors.join(' | '));

      if (width === 360 || width === 390) {
        await page.locator('#transportCard, .card').first().waitFor({ state: 'attached' }).catch(() => {});
        await page.locator('.transport').scrollIntoViewIfNeeded();
        await page.screenshot({
          path: path.join(OUT, 'transport-' + width + '.png'),
          clip: { x: 0, y: 0, width, height: 700 }
        });
      }
      await ctx.close();
    }
  } finally {
    await browser.close();
  }

  console.log('\n通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  if (fail) process.exitCode = 1;
}

main().catch(e => { console.error('测试异常：' + e.stack); process.exitCode = 1; });
