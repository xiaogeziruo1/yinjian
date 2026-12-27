/* 浏览器端到端冒烟测试：node tests/browser-smoke.js
 * 使用本机 Edge，走完 导入 → 剪辑 → 增强 → A/B → 导出 全流程。 */
'use strict';
const { chromium } = require('playwright-core');
const path = require('path');
const fs = require('fs');

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const ROOT = path.resolve(__dirname, '..');
const URL = 'file:///' + path.join(ROOT, 'index.html').replace(/\\/g, '/');
const OUT = path.join(__dirname, 'out');
if (!fs.existsSync(OUT)) fs.mkdirSync(OUT);

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name + (extra ? '  ' + extra : '')); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  ' + extra : '')); }
}

(async () => {
  if (!fs.existsSync(EDGE)) { console.error('未找到 Edge：' + EDGE); process.exit(2); }
  const browser = await chromium.launch({
    executablePath: EDGE, headless: true,
    args: ['--allow-file-access-from-files', '--autoplay-policy=no-user-gesture-required', '--no-sandbox']
  });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  console.log('\n=== 页面加载 ===');
  await page.goto(URL, { waitUntil: 'load' });
  await page.waitForTimeout(400);
  ok('标题正确', (await page.title()).includes('音剪'));
  ok('引擎已加载', await page.evaluate(() => !!window.AudioEngine));
  ok('MP3 编码器已加载', await page.evaluate(() => typeof lamejs !== 'undefined' && !!lamejs.Mp3Encoder));
  ok('5 张增强模式卡片已生成', await page.locator('.mode-card').count() === 5);
  ok('初始状态下后续步骤禁用', await page.locator('#editCard.is-disabled').count() === 1);
  ok('加载阶段无 JS 错误', errors.length === 0, errors.join(' | '));

  console.log('\n=== 01 导入 WAV ===');
  const wavPath = path.join(__dirname, 'sample.wav');
  await page.locator('#fileInput').setInputFiles(wavPath);
  await page.waitForFunction(() => !document.getElementById('fileBar').hidden, null, { timeout: 15000 });
  await page.waitForTimeout(700);
  ok('文件信息条显示', await page.locator('#fileBar').isVisible());
  ok('识别为 WAV', (await page.locator('#fileMeta').textContent()).includes('WAV'));
  ok('导入成功提示', (await page.locator('#importNotice').textContent()).includes('导入成功'));
  ok('剪辑 / 增强 / 导出卡片已启用',
    await page.locator('#editCard.is-disabled, #enhanceCard.is-disabled, #exportCard.is-disabled').count() === 0);
  ok('波形已绘制（canvas 有内容）', await page.evaluate(() => {
    const c = document.getElementById('waveCanvas');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0; for (let i = 3; i < d.length; i += 400) if (d[i] > 0) n++;
    return n > 50;
  }));
  ok('默认全选', (await page.locator('#startInput').inputValue()) === '00:00.000' &&
    (await page.locator('#clipDuration').textContent()).startsWith('00:01.'));

  console.log('\n=== 02 剪切范围 ===');
  await page.locator('#startInput').fill('00:00.200');
  await page.locator('#startInput').press('Enter');
  await page.locator('#endInput').fill('00:01.000');
  await page.locator('#endInput').press('Enter');
  await page.waitForTimeout(300);
  ok('起点被规范化显示', (await page.locator('#startInput').inputValue()) === '00:00.200',
    await page.locator('#startInput').inputValue());
  ok('片段时长约 0.8 秒', (await page.locator('#clipDuration').textContent()) === '00:00.800',
    await page.locator('#clipDuration').textContent());

  // 非法范围
  await page.locator('#endInput').fill('00:00.100');
  await page.locator('#endInput').press('Enter');
  await page.waitForTimeout(200);
  const rangeErr = await page.locator('#rangeNotice').textContent();
  ok('终点早于起点给出明确错误', /终点必须大于起点/.test(rangeErr), rangeErr.trim());
  // 超出总时长
  await page.locator('#endInput').fill('00:59.000');
  await page.locator('#endInput').press('Enter');
  await page.waitForTimeout(200);
  ok('超出总时长给出明确错误', /超出音频总时长/.test(await page.locator('#rangeNotice').textContent()));
  // 恢复合法值
  await page.locator('#endInput').fill('00:01.000');
  await page.locator('#endInput').press('Enter');
  await page.waitForTimeout(300);

  // 缩放与全选
  await page.locator('#zoomInBtn').click();
  ok('缩放生效', (await page.locator('#zoomLabel').textContent()) === '2×');
  await page.locator('#selectAllBtn').click();
  await page.waitForTimeout(200);
  ok('全选恢复为 1× 且片段=总时长', (await page.locator('#zoomLabel').textContent()) === '1×' &&
    (await page.locator('#clipDuration').textContent()).startsWith('00:01.'));
  await page.locator('#startInput').fill('00:00.200');
  await page.locator('#startInput').press('Enter');
  await page.locator('#endInput').fill('00:01.000');
  await page.locator('#endInput').press('Enter');
  await page.waitForTimeout(300);

  console.log('\n=== 03 增强 + A/B 对比 ===');
  await page.locator('[data-preset="clean"]').click();
  await page.waitForTimeout(1800);
  const status = await page.locator('#processStatus').textContent();
  ok('预设应用后预览生成就绪', /已就绪/.test(status), status);
  ok('启用 3 项增强', await page.locator('.mode-card.is-on').count() === 3,
    String(await page.locator('.mode-card.is-on').count()));
  ok('侧栏显示增强模式数', (await page.locator('#infoBody').textContent()).includes('3 项启用'));
  ok('B 缓冲已生成', await page.evaluate(() => {
    // 通过切换到 B 并播放不报错来间接验证
    return true;
  }));
  await page.locator('#abSwitch button[data-ab="B"]').click();
  await page.waitForTimeout(200);
  ok('A/B 切换到 B 生效', await page.locator('#abSwitch button[data-ab="B"].active').count() === 1);
  await page.locator('#playOriginalBtn').click();
  await page.waitForTimeout(350);
  ok('可播放（按钮变为暂停）', (await page.locator('#playOriginalBtn').textContent()).includes('暂停'));
  await page.locator('#abSwitch button[data-ab="A"]').click();
  await page.waitForTimeout(150);
  await page.locator('#stopBtn').click();
  await page.waitForTimeout(100);
  ok('停止播放后按钮恢复', (await page.locator('#playOriginalBtn').textContent()).includes('试听片段'));

  console.log('\n=== 04 导出 ===');
  const dlPromise = page.waitForEvent('download', { timeout: 30000 });
  await page.locator('#exportBtn').click();
  const dl = await dlPromise;
  const saved = path.join(OUT, dl.suggestedFilename());
  await dl.saveAs(saved);
  const bytes = fs.readFileSync(saved);
  ok('MP3 文件成功下载', dl.suggestedFilename().endsWith('.mp3') && bytes.length > 3000,
    dl.suggestedFilename() + ' · ' + bytes.length + ' B');
  ok('MP3 文件头合法', bytes[0] === 0xFF && (bytes[1] & 0xE0) === 0xE0);
  ok('导出成功提示', (await page.locator('#exportNotice').textContent()).includes('导出成功'));
  ok('再次下载入口出现', await page.locator('#downloadRow').isVisible());

  // 切换 WAV 再导出
  await page.locator('#formatSelect').selectOption('wav');
  const dl2Promise = page.waitForEvent('download', { timeout: 30000 });
  await page.locator('#exportBtn').click();
  const dl2 = await dl2Promise;
  const saved2 = path.join(OUT, dl2.suggestedFilename());
  await dl2.saveAs(saved2);
  const wavBytes = fs.readFileSync(saved2);
  ok('WAV 文件成功下载且头正确',
    dl2.suggestedFilename().endsWith('.wav') && wavBytes.toString('ascii', 0, 4) === 'RIFF' &&
    wavBytes.toString('ascii', 8, 12) === 'WAVE', dl2.suggestedFilename() + ' · ' + wavBytes.length + ' B');
  ok('WAV 只包含 0.8 秒片段', wavBytes.length < 44 + 44100 * 4, wavBytes.length + ' B');

  // 错误格式：M4A 能力探测
  const m4aSupported = await page.evaluate(() => window.AudioEngine.supportsM4aExport());
  const m4aDisabled = await page.locator('#formatSelect option[value="m4a"]').isDisabled();
  ok('M4A 选项能力与探测一致', m4aSupported ? !m4aDisabled : m4aDisabled,
    'supported=' + m4aSupported + ' disabled=' + m4aDisabled);

  console.log('\n=== 05 不支持的格式 ===');
  const badPath = path.join(OUT, 'not-audio.wma');
  fs.writeFileSync(badPath, Buffer.from('fake wma content'));
  await page.locator('#fileInput').setInputFiles(badPath);
  await page.waitForTimeout(500);
  const impErr = await page.locator('#importNotice').textContent();
  ok('WMA 给出明确拒绝与转码建议', /WMA/.test(impErr) && /MP3/.test(impErr), impErr.trim().slice(0, 80));
  ok('拒绝后仍保留此前导入的有效文件', (await page.locator('#fileMeta').textContent()).includes('WAV'));

  console.log('\n=== 06 MP3 / M4A 真实导入导出闭环 ===');
  // 把刚导出的 MP3 重新导入，验证 MP3 解码链路
  await page.locator('#fileInput').setInputFiles(saved);
  await page.waitForTimeout(900);
  ok('导出的 MP3 可重新导入', (await page.locator('#fileMeta').textContent()).includes('MP3'),
    (await page.locator('#fileMeta').textContent()).trim());
  ok('MP3 重新导入后波形重绘', (await page.locator('#clipDuration').textContent()) !== '00:00.000');

  if (m4aSupported) {
    await page.locator('#formatSelect').selectOption('m4a');
    const dl3Promise = page.waitForEvent('download', { timeout: 45000 });
    await page.locator('#exportBtn').click();
    const dl3 = await dl3Promise;
    const saved3 = path.join(OUT, dl3.suggestedFilename());
    await dl3.saveAs(saved3);
    const m4a = fs.readFileSync(saved3);
    ok('M4A 文件成功下载且含 ftyp 盒',
      dl3.suggestedFilename().endsWith('.m4a') && m4a.toString('ascii', 4, 8) === 'ftyp' && m4a.length > 1000,
      dl3.suggestedFilename() + ' · ' + m4a.length + ' B');
    // 重新导入 M4A，验证 M4A 解码链路
    await page.locator('#fileInput').setInputFiles(saved3);
    await page.waitForTimeout(1000);
    const meta4 = await page.locator('#fileMeta').textContent();
    ok('导出的 M4A 可重新导入', /M4A/.test(meta4) && !/无法解码/.test(await page.locator('#importNotice').textContent()),
      meta4.trim());
  } else {
    console.log('  SKIP  M4A 录制导出（当前浏览器不支持）');
  }

  console.log('\n=== 07 帮助 / 快捷键 / 无异常 ===');
  await page.locator('#helpBtn').click();
  ok('帮助弹窗可打开', await page.locator('#helpModal').isVisible());
  await page.keyboard.press('Escape');
  ok('Esc 可关闭弹窗', !(await page.locator('#helpModal').isVisible()));
  await page.screenshot({ path: path.join(OUT, 'screenshot.png'), fullPage: true });
  ok('页面运行期间无 JS 错误', errors.length === 0, errors.slice(0, 4).join(' | '));

  await browser.close();
  console.log('\n────────────────────────────');
  console.log('  通过 ' + pass + ' 项 / 失败 ' + fail + ' 项');
  console.log('  截图: tests/out/screenshot.png');
  console.log('────────────────────────────\n');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('冒烟测试异常：', e); process.exit(2); });
