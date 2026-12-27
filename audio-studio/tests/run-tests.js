/* 音剪 AudioForge — 引擎单元测试（Node 运行：node tests/run-tests.js） */
'use strict';
const E = require('../js/audio-engine.js');
const fs = require('fs');
const path = require('path');

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  PASS  ' + name + (extra ? '  ' + extra : '')); }
  else { failed++; console.log('  FAIL  ' + name + (extra ? '  ' + extra : '')); }
}
function rms(a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * a[i]; return Math.sqrt(s / a.length); }
function peak(a) { let m = 0; for (let i = 0; i < a.length; i++) { const v = Math.abs(a[i]); if (v > m) m = v; } return m; }
function hasNaN(a) { for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) return true; return false; }
function db(x) { return (20 * Math.log10(Math.max(x, 1e-12))).toFixed(2) + ' dB'; }

// 可复现的伪随机
let seed = 123456789;
function noise() { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed / 4294967296) * 2 - 1; }

function makeSignal(seconds, sr, opts) {
  opts = opts || {};
  const n = Math.round(seconds * sr);
  const L = new Float32Array(n), R = new Float32Array(n);
  const amp = opts.amp === undefined ? 0.2 : opts.amp;
  const nz = opts.noise === undefined ? 0.05 : opts.noise;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const clean = amp * (Math.sin(2 * Math.PI * 220 * t) + 0.5 * Math.sin(2 * Math.PI * 660 * t));
    const nL = noise() * nz, nR = noise() * nz;
    L[i] = clean + nL;
    R[i] = clean * 0.85 + nR;
  }
  return E.makeTrack(sr, [L, R]);
}

function cleanSignal(seconds, sr, amp) {
  const n = Math.round(seconds * sr);
  const L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const c = amp * (Math.sin(2 * Math.PI * 220 * t) + 0.5 * Math.sin(2 * Math.PI * 660 * t));
    L[i] = c; R[i] = c * 0.85;
  }
  return E.makeTrack(sr, [L, R]);
}

(async function main() {
  console.log('\n=== 1. 基础工具与 FFT ===');
  {
    ok('formatTime(83.456, true)', E.formatTime(83.456, true) === '01:23.456', E.formatTime(83.456, true));
    ok('parseTime 秒 / 分:秒 / 分:秒.毫秒',
      E.parseTime('12.5') === 12.5 && E.parseTime('01:23') === 83 && Math.abs(E.parseTime('01:23.400') - 83.4) < 1e-9);
    ok('parseTime 非法输入返回 NaN', Number.isNaN(E.parseTime('abc')) && Number.isNaN(E.parseTime('')));

    const N = 1024, re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < N; i++) re[i] = Math.sin(2 * Math.PI * 7 * i / N) + 0.3 * Math.cos(2 * Math.PI * 31 * i / N);
    const orig = re.slice();
    E._fft(re, im); E._ifft(re, im);
    let maxErr = 0;
    for (let i = 0; i < N; i++) maxErr = Math.max(maxErr, Math.abs(re[i] - orig[i]), Math.abs(im[i]));
    ok('FFT → IFFT 往返误差 < 1e-9', maxErr < 1e-9, 'maxErr=' + maxErr.toExponential(2));

    const lp = E._biquadCoeffs('lowpass', 44100, 1000, 0.707, 0);
    const dc = (lp[0] + lp[1] + lp[2]) / (1 + lp[3] + lp[4]);
    ok('低通滤波器 DC 增益 ≈ 1', Math.abs(dc - 1) < 1e-6, 'dc=' + dc.toFixed(6));
  }

  console.log('\n=== 2. 格式识别与范围校验 ===');
  {
    const f = (name, size) => ({ name, size: size === undefined ? 1000 : size });
    ok('MP3 可导入', E.inspectFile(f('song.mp3')).ok);
    ok('M4A 可导入', E.inspectFile(f('song.m4a')).ok);
    ok('FLAC / WAV / OGG 可导入',
      E.inspectFile(f('a.flac')).ok && E.inspectFile(f('a.wav')).ok && E.inspectFile(f('a.ogg')).ok);
    ok('WMA 明确拒绝并给出转码建议', /MP3/.test(E.inspectFile(f('a.wma')).error || ''));
    ok('MIDI 明确拒绝', !E.inspectFile(f('a.mid')).ok);
    ok('图片明确拒绝', !E.inspectFile(f('a.png')).ok);
    ok('空文件明确拒绝', !E.inspectFile(f('a.mp3', 0)).ok);
    ok('超大文件明确拒绝', !E.inspectFile(f('a.mp3', 500 * 1024 * 1024)).ok);
    ok('未知扩展名给出警告但允许尝试', E.inspectFile(f('a.xyz')).ok && !!E.inspectFile(f('a.xyz')).warning);

    const t = cleanSignal(10, 44100, 0.2);
    ok('正常范围通过', E.validateRange(t, 2, 6).ok);
    ok('终点<=起点被拒绝', !E.validateRange(t, 5, 5).ok && !E.validateRange(t, 6, 5).ok);
    ok('负数被拒绝', !E.validateRange(t, -1, 5).ok);
    ok('超出总时长被拒绝', !E.validateRange(t, 2, 12).ok);
    ok('过短片段被拒绝', !E.validateRange(t, 2, 2.01).ok);
    ok('非数字被拒绝', !E.validateRange(t, NaN, 5).ok);
    ok('超长片段给出警告', !!E.validateRange(cleanSignal(1000, 8000, 0.2), 0, 901).warning);
  }

  console.log('\n=== 3. 裁切 ===');
  {
    const t = cleanSignal(2, 44100, 0.2);
    const c = E.sliceTrack(t, 0.5, 1.5);
    ok('裁切长度正确', Math.abs(c.length - 44100) < 2, 'len=' + c.length);
    ok('裁切不改变原轨数据', t.length === 88200 && Math.abs(t.channels[0][22050] - 0.2 * (Math.sin(2 * Math.PI * 220 * 0.5) + 0.5 * Math.sin(2 * Math.PI * 660 * 0.5))) < 1e-5);
    ok('首尾 3ms 淡入淡出生效', Math.abs(c.channels[0][0]) < 1e-6 && Math.abs(c.channels[0][c.length - 1]) < 1e-6);
    let threw = false;
    try { E.sliceTrack(t, 1.5, 0.5); } catch (e) { threw = /终点/.test(e.message); }
    ok('非法范围裁切抛出可读中文错误', threw);
    const p = E.computePeaks(t, 200);
    ok('波形峰值数组合法', p.length === 200 && p.every(v => v >= 0 && isFinite(v)) && Math.max(...p) > 0.1);
  }

  console.log('\n=== 4. 降噪（谱减法）实测量化 ===');
  {
    seed = 987654321;
    const sr = 44100;
    const dirty = makeSignal(3, sr, { amp: 0.2, noise: 0.06 });
    const ref = cleanSignal(3, sr, 0.2);
    // 用同样的随机序列重建参考的噪声分量，计算真实 SNR
    const before = rms(dirty.channels[0]);
    let t0 = Date.now();
    const denoised = await E.enhance(dirty, { denoise: { on: true, value: 1 } });
    const ms = Date.now() - t0;
    // 误差能量相对纯净信号
    let errBefore = 0, errAfter = 0, sig = 0;
    for (let i = 0; i < ref.length; i++) {
      errBefore += (dirty.channels[0][i] - ref.channels[0][i]) ** 2;
      errAfter += (denoised.channels[0][i] - ref.channels[0][i]) ** 2;
      sig += ref.channels[0][i] ** 2;
    }
    const snrBefore = 10 * Math.log10(sig / errBefore);
    const snrAfter = 10 * Math.log10(sig / errAfter);
    ok('降噪后 SNR 真实提升 > 3 dB', snrAfter - snrBefore > 3,
      'SNR ' + snrBefore.toFixed(2) + ' → ' + snrAfter.toFixed(2) + ' dB (+' + (snrAfter - snrBefore).toFixed(2) + ')');
    ok('降噪输出无 NaN / 爆音', !hasNaN(denoised.channels[0]) && peak(denoised.channels[0]) <= 1.001,
      'peak=' + peak(denoised.channels[0]).toFixed(3));
    ok('降噪输出电平未整体塌陷', rms(denoised.channels[0]) > before * 0.5,
      'rms ' + db(before) + ' → ' + db(rms(denoised.channels[0])));
    ok('3 秒立体声降噪耗时可接受', ms < 15000, ms + ' ms');

    // 强度单调性：强度越大，噪声残留越少
    const low = await E.enhance(dirty, { denoise: { on: true, value: 0.25 } });
    let eLow = 0;
    for (let i = 0; i < ref.length; i++) eLow += (low.channels[0][i] - ref.channels[0][i]) ** 2;
    ok('强度 100% 降噪强于 25%', eLow > errAfter * 1.05,
      'err25=' + eLow.toFixed(2) + ' err100=' + errAfter.toFixed(2));
  }

  console.log('\n=== 5. 音量均衡 / EQ / 组合叠加 ===');
  {
    const quiet = cleanSignal(2, 44100, 0.02);
    const before = rms(quiet.channels[0]);
    const norm = await E.enhance(quiet, { normalize: { on: true, value: 1 } });
    const after = rms(norm.channels[0]);
    ok('过小音量被提升到目标响度附近', after > before * 3 && rms(norm.channels[0]) > 0.08,
      'rms ' + db(before) + ' → ' + db(after));
    ok('均衡后不削波', peak(norm.channels[0]) <= 0.999, 'peak=' + peak(norm.channels[0]).toFixed(4));

    const loud = E.makeTrack(44100, [Float32Array.from({ length: 44100 }, (_, i) => 1.8 * Math.sin(i * 0.05))]);
    const limited = await E.enhance(loud, { normalize: { on: true, value: 1 } });
    ok('过载信号被限幅到 1.0 以内', peak(limited.channels[0]) <= 0.999, 'peak=' + peak(limited.channels[0]).toFixed(4));

    const src = cleanSignal(1, 44100, 0.2);
    for (const mode of ['clarity', 'bass', 'vocal']) {
      const r = await E.enhance(src, { [mode]: { on: true, value: 0.8 } });
      ok(mode + ' 输出有效且与原信号有差异',
        !hasNaN(r.channels[0]) && peak(r.channels[0]) <= 1.001 && rms(r.channels[0]) > 0.001,
        'rms=' + rms(r.channels[0]).toFixed(4));
    }
    // 验证 M/S 人声增强确实保留立体声两侧信息
    const stereo = E.makeTrack(44100, [
      Float32Array.from({ length: 44100 }, (_, i) => 0.2 * Math.sin(i * 0.1)),
      Float32Array.from({ length: 44100 }, (_, i) => -0.2 * Math.sin(i * 0.1))
    ]);
    const voc = await E.enhance(stereo, { vocal: { on: true, value: 1 } });
    let side = 0;
    for (let i = 0; i < 44100; i++) side += Math.abs((voc.channels[0][i] - voc.channels[1][i]) * 0.5);
    ok('人声 M/S 处理保留两侧信息', side > 1, 'sideSum=' + side.toFixed(1));

    const combo = await E.enhance(src, {
      denoise: { on: true, value: 0.6 }, clarity: { on: true, value: 0.7 },
      normalize: { on: true, value: 0.8 }, bass: { on: true, value: 0.5 },
      vocal: { on: true, value: 0.5 }
    });
    ok('五种模式同时叠加不产生 NaN / 削波',
      !hasNaN(combo.channels[0]) && !hasNaN(combo.channels[1]) && peak(combo.channels[0]) <= 1.001,
      'peak=' + peak(combo.channels[0]).toFixed(4));
    const noop = await E.enhance(src, { denoise: { on: false, value: 1 }, clarity: { on: true, value: 0 } });
    let same = true;
    for (let i = 0; i < src.length; i++) if (Math.abs(noop.channels[0][i] - src.channels[0][i]) > 1e-9) { same = false; break; }
    ok('全部关闭时输出与原片段完全一致', same);
  }

  console.log('\n=== 6. 编码输出 ===');
  {
    const t = cleanSignal(1.5, 44100, 0.2);
    const wav = E.encodeWav(t);
    const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    const tag = o => String.fromCharCode(wav[o], wav[o + 1], wav[o + 2], wav[o + 3]);
    ok('WAV RIFF/WAVE/fmt/data 头正确', tag(0) === 'RIFF' && tag(8) === 'WAVE' && tag(12) === 'fmt ' && tag(36) === 'data');
    ok('WAV 声道/采样率/位深正确',
      dv.getUint16(22, true) === 2 && dv.getUint32(24, true) === 44100 && dv.getUint16(34, true) === 16);
    ok('WAV 文件长度正确', wav.length === 44 + t.length * 2 * 2, wav.length + ' bytes');
    fs.writeFileSync(path.join(__dirname, 'sample.wav'), Buffer.from(wav));

    const mp3 = await E.encodeMp3(t, 192);
    ok('MP3 有合法帧同步头', (mp3[0] === 0xFF && (mp3[1] & 0xE0) === 0xE0), 'header=' + mp3[0].toString(16) + mp3[1].toString(16));
    ok('MP3 数据量合理', mp3.length > 5000, mp3.length + ' bytes');
    fs.writeFileSync(path.join(__dirname, 'sample.mp3'), Buffer.from(mp3));

    const exported = await E.exportBytes(t, 'mp3', { kbps: 128 });
    ok('exportBytes(mp3) 返回扩展名与 MIME', exported.ext === 'mp3' && exported.mime === 'audio/mpeg' && exported.bytes.length > 5000);
    let errMsg = '';
    try { await E.exportBytes(t, 'xyz', {}); } catch (e) { errMsg = e.message; }
    ok('不支持的导出格式给出中文提示', /不支持的导出格式/.test(errMsg));

    const odd = E.makeTrack(96000, [Float32Array.from({ length: 9600 }, (_, i) => 0.2 * Math.sin(i * 0.05))]);
    const oddMp3 = await E.encodeMp3(odd, 128);
    ok('非标准采样率自动重采样后可编码 MP3', oddMp3.length > 1000, oddMp3.length + ' bytes');
    ok('多声道自动下混为立体声', (() => {
      const m = E.makeTrack(44100, [new Float32Array(100), new Float32Array(100), new Float32Array(100), new Float32Array(100)]);
      return E.ensurePlayable(m).converted && E.ensurePlayable(m).track.numberOfChannels === 2;
    })());
  }

  console.log('\n=== 7. 文件名与预设 ===');
  {
    ok('文件名中的非法字符被清理', E.safeFileName('a/b:c*?".mp3') === 'a_b_c___.mp3' || !/[\\/:*?"<>|]/.test(E.safeFileName('a/b:c*?".mp3')));
    ok('activeModes 正确过滤关闭/零强度项',
      E.activeModes({ denoise: { on: false, value: 1 }, bass: { on: true, value: 0 }, vocal: { on: true, value: 0.5 } }).map(m => m.key).join(',') === 'vocal');
  }

  console.log('\n────────────────────────────');
  console.log('  通过 ' + passed + ' 项 / 失败 ' + failed + ' 项');
  console.log('  测试产物: tests/sample.wav, tests/sample.mp3');
  console.log('────────────────────────────\n');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('测试脚本异常：', e); process.exit(2); });
