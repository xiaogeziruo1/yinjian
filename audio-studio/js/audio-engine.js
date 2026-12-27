/*!
 * audio-engine.js — 音剪 AudioForge 音频引擎
 * 纯前端实现：格式识别 / WebAudio 解码 / 片段裁切 / 音质增强 DSP / WAV & MP3 编码
 * 同时支持浏览器 (window.AudioEngine) 与 Node (require)，便于单元测试。
 * 依赖：浏览器端 Web Audio API；MP3 编码依赖 vendor/lame.min.js（可选加载）。
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.AudioEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function () {
  'use strict';

  // ────────────────────────────────────────────────────────────────────────
  // 基础工具
  // ────────────────────────────────────────────────────────────────────────
  const clamp = (v, lo, hi) => v < lo ? lo : (v > hi ? hi : v);
  const breathe = () => new Promise(r => setTimeout(r, 0));

  function formatTime(sec, withMs) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    // 先整体换算成整数毫秒再拆分，避免 (1.4 % 1)*1000 = 399.999… 的浮点误差丢 1ms，
    // 也让 59.9996 这类值正确进位到 01:00.000。
    const totalMs = withMs ? Math.round(sec * 1000) : Math.round(sec) * 1000;
    const totalSec = Math.floor(totalMs / 1000);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    const base = String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    if (!withMs) return base;
    return base + '.' + String(totalMs % 1000).padStart(3, '0');
  }

  function parseTime(str) {
    if (typeof str === 'number') return isFinite(str) ? str : NaN;
    if (typeof str !== 'string') return NaN;
    const t = str.trim().replace(/,/g, '.');
    if (!t) return NaN;
    if (/^\d+(\.\d+)?$/.test(t)) return parseFloat(t);
    const m = t.match(/^(\d+):(\d{1,2})(?:[.:](\d{1,3}))?$/);
    if (!m) return NaN;
    const ms = m[3] ? parseInt(m[3].padEnd(3, '0'), 10) / 1000 : 0;
    return parseInt(m[1], 10) * 60 + parseInt(m[2], 10) + ms;
  }

  function makeTrack(sampleRate, channels) {
    channels = channels.map(c => c instanceof Float32Array ? c : new Float32Array(c));
    const length = channels.length ? channels[0].length : 0;
    return {
      sampleRate,
      numberOfChannels: channels.length,
      length,
      duration: sampleRate ? length / sampleRate : 0,
      channels
    };
  }

  function cloneTrack(t) {
    return makeTrack(t.sampleRate, t.channels.map(c => c.slice()));
  }

  function fromAudioBuffer(buf) {
    const out = [];
    for (let i = 0; i < buf.numberOfChannels; i++) out.push(buf.getChannelData(i).slice());
    return makeTrack(buf.sampleRate, out);
  }

  function toAudioBuffer(ctx, track) {
    const buf = ctx.createBuffer(track.numberOfChannels, track.length, track.sampleRate);
    for (let i = 0; i < track.numberOfChannels; i++) {
      const src = track.channels[i];
      const dst = buf.getChannelData(i);
      dst.set(src.subarray(0, Math.min(src.length, dst.length)));
    }
    return buf;
  }

  /** 统一收敛为 1~2 声道，避免 5.1 等布局在编码/播放时出问题。返回 {track, converted} */
  function ensurePlayable(track) {
    if (track.numberOfChannels <= 2) return { track, converted: false };
    const len = track.length, n = track.numberOfChannels;
    const L = new Float32Array(len), R = new Float32Array(len);
    const extraW = n > 2 ? 0.35 / (n - 2) : 0;
    for (let c = 0; c < n; c++) {
      const d = track.channels[c];
      if (c === 0) { for (let i = 0; i < len; i++) L[i] += d[i]; }
      else if (c === 1) { for (let i = 0; i < len; i++) R[i] += d[i]; }
      else { for (let i = 0; i < len; i++) { L[i] += d[i] * extraW; R[i] += d[i] * extraW; } }
    }
    return { track: makeTrack(track.sampleRate, [L, R]), converted: true };
  }

  // ────────────────────────────────────────────────────────────────────────
  // 格式识别
  // ────────────────────────────────────────────────────────────────────────
  const DECODABLE = {
    mp3: 'MP3', m4a: 'M4A / AAC', m4b: 'M4B 有声书', m4r: 'M4R 铃声',
    aac: 'AAC', adts: 'AAC ADTS', mp4: 'MP4 音频', m4v: 'MP4 音视频',
    mov: 'QuickTime', '3gp': '3GP', wav: 'WAV', wave: 'WAV',
    flac: 'FLAC', ogg: 'Ogg Vorbis', oga: 'Ogg Audio', opus: 'Opus',
    webm: 'WebM Audio', aiff: 'AIFF', aif: 'AIFF', aifc: 'AIFF-C', caf: 'CAF'
  };

  const BLOCKED = {
    wma: 'WMA 是微软专有格式，浏览器无法解码',
    ape: 'Monkey’s Audio (APE) 浏览器无法解码',
    wv: 'WavPack 浏览器无法解码',
    mpc: 'Musepack 浏览器无法解码',
    tta: 'TTA 浏览器无法解码',
    ac3: 'AC-3 / Dolby 音轨浏览器无法解码',
    dts: 'DTS 音轨浏览器无法解码',
    amr: 'AMR 语音格式浏览器无法解码',
    mid: 'MIDI 不是音频波形文件，无法剪辑',
    midi: 'MIDI 不是音频波形文件，无法剪辑',
    flv: 'FLV 是视频容器，请先提取其中的音频',
    rm: 'RealMedia 格式浏览器无法解码',
    ram: 'RealMedia 格式浏览器无法解码',
    jpg: '这不是音频文件', jpeg: '这不是音频文件', png: '这不是音频文件',
    gif: '这不是音频文件', bmp: '这不是音频文件', webp: '这不是音频文件',
    pdf: '这不是音频文件', txt: '这不是音频文件', doc: '这不是音频文件',
    docx: '这不是音频文件', xls: '这不是音频文件', xlsx: '这不是音频文件',
    ppt: '这不是音频文件', pptx: '这不是音频文件', zip: '这是压缩包，请先解压出音频文件',
    rar: '这是压缩包，请先解压出音频文件', '7z': '这是压缩包，请先解压出音频文件'
  };

  const ACCEPT_ATTR = '.mp3,.m4a,.m4b,.m4r,.aac,.adts,.mp4,.m4v,.mov,.3gp,.wav,.wave,.flac,.ogg,.oga,.opus,.webm,.aiff,.aif,.aifc,.caf,audio/*';

  function inspectFile(file) {
    const name = file && file.name ? file.name : '未命名文件';
    const ext = (name.lastIndexOf('.') >= 0 ? name.slice(name.lastIndexOf('.') + 1) : '').toLowerCase();
    if (!file || typeof file.size !== 'number' || file.size === 0) {
      return { ok: false, name, ext, error: '文件为空或无法读取，请换一个音频文件。' };
    }
    if (file.size > 400 * 1024 * 1024) {
      return { ok: false, name, ext, error: '文件超过 400 MB，浏览器解码可能失败或卡死。建议先转换/压缩后再导入。' };
    }
    if (BLOCKED[ext]) {
      return { ok: false, name, ext, error: BLOCKED[ext] + '。请先用转码工具把它转成 MP3 或 WAV 后再导入。' };
    }
    if (DECODABLE[ext]) return { ok: true, name, ext, label: DECODABLE[ext] };
    return {
      ok: true, name, ext, label: ext ? ext.toUpperCase() : '未知格式',
      warning: '未识别的扩展名，将尝试解码。若失败请转成 MP3 / WAV 后再试。'
    };
  }

  function decodeAudioDataCompat(ctx, arrayBuffer) {
    return new Promise((resolve, reject) => {
      let ret;
      try {
        ret = ctx.decodeAudioData(arrayBuffer, resolve, reject);
      } catch (e) { reject(e); return; }
      if (ret && typeof ret.then === 'function') ret.then(resolve, reject);
    });
  }

  /**
   * 读取 + 解码为 Track。任何失败都抛出带中文说明的 Error。
   * options.audioContext 可传入已存在的 AudioContext（移动端推荐）：
   * iOS 对同时存在的 AudioContext 数量有限制，复用一个可避免反复创建/关闭。
   * 复用时不会调用 close()。
   */
  async function decodeFile(file, AudioContextCtor, options) {
    options = options || {};
    const info = inspectFile(file);
    if (!info.ok) throw new Error(info.error);
    let ab;
    try { ab = await file.arrayBuffer(); }
    catch (e) { throw new Error('无法读取文件内容：' + (e && e.message ? e.message : '未知错误')); }
    let ctx, ownsCtx = false;
    if (options.audioContext) {
      ctx = options.audioContext;
    } else {
      const Ctor = AudioContextCtor || (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext));
      if (!Ctor) throw new Error('当前浏览器不支持 Web Audio API，请使用 Chrome / Edge / Safari 新版。');
      try { ctx = new Ctor(); ownsCtx = true; }
      catch (e) { throw new Error('无法初始化音频解码器：' + (e && e.message ? e.message : '未知错误')); }
    }
    const maybeClose = () => { if (ownsCtx) { try { ctx.close(); } catch (_) { } } };
    let buf;
    try { buf = await decodeAudioDataCompat(ctx, ab); }
    catch (e) {
      maybeClose();
      throw new Error(
        '无法解码「' + info.name + '」。常见原因：文件损坏、编码不受浏览器支持（如 ALAC / DRM 保护的音乐）、或扩展名与实际内容不符。\n' +
        '建议：用转码工具另存为 MP3 或 WAV 后再导入；若是从流媒体下载的文件，请确认没有加密。'
      );
    }
    let track;
    try { track = fromAudioBuffer(buf); }
    catch (e) {
      maybeClose();
      throw new Error('读取音频数据失败：' + (e && e.message ? e.message : '未知错误'));
    }
    if (!track.length || !isFinite(track.duration) || track.duration <= 0) {
      maybeClose();
      throw new Error('这个文件的音频时长为 0，可能不是有效的音频内容。');
    }
    maybeClose();
    const playable = ensurePlayable(track);
    return { track: playable.track, info, downmixed: playable.converted };
  }

  // ────────────────────────────────────────────────────────────────────────
  // 裁切与范围校验
  // ────────────────────────────────────────────────────────────────────────
  const MIN_CLIP = 0.05; // 50 ms

  function validateRange(track, start, end) {
    const duration = track.duration;
    if (!isFinite(start) || !isFinite(end)) {
      return { ok: false, message: '起点 / 终点必须是有效时间（如 12.5 或 01:23.400）。' };
    }
    if (start < 0 || end < 0) {
      return { ok: false, message: '剪切时间不能为负数。' };
    }
    if (start > duration || end > duration + 1e-6) {
      return { ok: false, message: '剪切范围超出音频总时长（' + formatTime(duration, true) + '）。' };
    }
    if (end <= start) {
      return { ok: false, message: '终点必须大于起点，请重新选择剪切范围。' };
    }
    if (end - start < MIN_CLIP) {
      return { ok: false, message: '片段太短了，至少需要 ' + Math.round(MIN_CLIP * 1000) + ' 毫秒。' };
    }
    return {
      ok: true,
      start,
      end: Math.min(end, duration),
      message: '',
      warning: (end - start) > 900 ? '片段超过 15 分钟，处理与导出可能需要较长时间。' : ''
    };
  }

  function applyEdgeFades(channels, sampleRate, ms) {
    const n = Math.min(Math.round(sampleRate * ms / 1000), Math.floor(channels[0].length / 2));
    if (n < 2) return;
    for (const c of channels) {
      for (let i = 0; i < n; i++) {
        const g = i / n;
        c[i] *= g;
        c[c.length - 1 - i] *= g;
      }
    }
  }

  function sliceTrack(track, start, end) {
    const check = validateRange(track, start, end);
    if (!check.ok) throw new Error(check.message);
    const s = Math.max(0, Math.floor(check.start * track.sampleRate));
    const e = Math.min(track.length, Math.ceil(check.end * track.sampleRate));
    const len = Math.max(1, e - s);
    const channels = track.channels.map(c => c.slice(s, s + len));
    applyEdgeFades(channels, track.sampleRate, 3); // 3ms 淡入淡出，消除接点爆音
    return makeTrack(track.sampleRate, channels);
  }

  function computePeaks(track, buckets) {
    buckets = Math.max(1, buckets | 0);
    const out = new Float32Array(buckets);
    const len = track.length;
    const step = len / buckets;
    for (let b = 0; b < buckets; b++) {
      const s = Math.floor(b * step);
      const e = Math.min(len, Math.max(s + 1, Math.floor((b + 1) * step)));
      let mx = 0;
      for (let ch = 0; ch < track.channels.length; ch++) {
        const d = track.channels[ch];
        for (let i = s; i < e; i++) {
          const a = d[i] < 0 ? -d[i] : d[i];
          if (a > mx) mx = a;
        }
      }
      out[b] = mx;
    }
    return out;
  }

  // ────────────────────────────────────────────────────────────────────────
  // FFT（基 2 迭代，按 N 缓存旋转因子）
  // ────────────────────────────────────────────────────────────────────────
  const fftCache = new Map();
  function fftTables(n) {
    if (fftCache.has(n)) return fftCache.get(n);
    const bits = Math.round(Math.log2(n));
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let x = i, r = 0;
      for (let b = 0; b < bits; b++) { r = (r << 1) | (x & 1); x >>= 1; }
      rev[i] = r;
    }
    const cos = new Float64Array(n >> 1), sin = new Float64Array(n >> 1);
    for (let i = 0; i < (n >> 1); i++) {
      cos[i] = Math.cos(-2 * Math.PI * i / n);
      sin[i] = Math.sin(-2 * Math.PI * i / n);
    }
    const t = { rev, cos, sin, bits };
    fftCache.set(n, t);
    return t;
  }

  function fft(re, im) {
    const n = re.length;
    const { rev, cos, sin } = fftTables(n);
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const c = cos[k], s = sin[k];
          const p = i + j, q = p + half;
          const tr = re[q] * c - im[q] * s;
          const ti = re[q] * s + im[q] * c;
          re[q] = re[p] - tr; im[q] = im[p] - ti;
          re[p] += tr; im[p] += ti;
        }
      }
    }
  }

  function ifft(re, im) {
    const n = re.length;
    for (let i = 0; i < n; i++) im[i] = -im[i];
    fft(re, im);
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] = -im[i] / n; }
  }

  // ────────────────────────────────────────────────────────────────────────
  // 降噪：谱减法（sqrt-Hann 分析/综合，50% 重叠，噪声底噪估计 + 时频平滑增益）
  // ────────────────────────────────────────────────────────────────────────
  const FFT_N = 1024, FFT_H = 512;

  function buildWindow() {
    const w = new Float64Array(FFT_N);
    for (let i = 0; i < FFT_N; i++) w[i] = Math.sqrt(0.5 - 0.5 * Math.cos(2 * Math.PI * i / FFT_N));
    return w;
  }
  const WIN = buildWindow();

  function fillFrame(xp, start, re, im) {
    for (let i = 0; i < FFT_N; i++) {
      re[i] = xp[start + i] * WIN[i];
      im[i] = 0;
    }
    fft(re, im);
  }

  /** 频域中值滤波：抹掉窄带音调峰，只保留宽带底噪轮廓 */
  function medianFilter(arr, width) {
    const n = arr.length, halfW = width >> 1, out = new Float64Array(n);
    const win = new Float64Array(width);
    for (let i = 0; i < n; i++) {
      for (let k = -halfW; k <= halfW; k++) {
        const j = clamp(i + k, 0, n - 1);
        win[k + halfW] = arr[j];
      }
      for (let a = 1; a < width; a++) { // 小规模插入排序
        const v = win[a]; let b = a - 1;
        while (b >= 0 && win[b] > v) { win[b + 1] = win[b]; b--; }
        win[b + 1] = v;
      }
      out[i] = win[halfW];
    }
    return out;
  }

  /**
   * 噪声底噪估计（最小值统计 + 频域中值）：
   *  1) 均匀采样若干帧，对每个频点取时间上的低分位数（利用语音/音乐间隙）；
   *  2) 再做频域中值滤波，去掉稳态音调造成的窄带峰；
   * 这样即便整段都是持续音调，也不会把乐音误判成噪声而整体削掉。
   */
  function estimateNoiseFloor(xp, frames, sampleCount, half) {
    const mags = [];
    const re = new Float64Array(FFT_N), im = new Float64Array(FFT_N);
    for (let s = 0; s < sampleCount; s++) {
      const f = Math.floor(s * (frames - 1) / Math.max(1, sampleCount - 1));
      fillFrame(xp, f * FFT_H, re, im);
      const row = new Float64Array(half + 1);
      for (let b = 0; b <= half; b++) row[b] = Math.sqrt(re[b] * re[b] + im[b] * im[b]);
      mags.push(row);
    }
    const q = new Float64Array(half + 1);
    const col = new Float64Array(sampleCount);
    const idx = Math.min(sampleCount - 1, Math.max(0, Math.floor(sampleCount * 0.2)));
    for (let b = 0; b <= half; b++) {
      for (let s = 0; s < sampleCount; s++) col[s] = mags[s][b];
      const sorted = Array.prototype.slice.call(col).sort((a, c) => a - c);
      q[b] = sorted[idx] * 1.25; // 低分位偏低，做一点偏置补偿
    }
    const median = medianFilter(q, 17);
    const out = new Float64Array(half + 1);
    for (let b = 0; b <= half; b++) {
      const a = median[Math.max(0, b - 1)], c = median[Math.min(half, b + 1)];
      out[b] = 0.25 * a + 0.5 * median[b] + 0.25 * c;
    }
    return out;
  }

  async function spectralDenoise(channels, strength, onProgress) {
    const result = channels.map(c => new Float32Array(c.length));
    const over = 1 + 2.0 * strength;        // 功率域过减因子
    const floor = 0.30 - 0.20 * strength;   // 增益下限，抑制音乐噪声
    const mix = strength;
    const half = FFT_N >> 1;

    for (let ch = 0; ch < channels.length; ch++) {
      const x = channels[ch], len = x.length;
      const pad = FFT_H;
      const xp = new Float64Array(len + 2 * pad);
      for (let i = 0; i < len; i++) xp[pad + i] = x[i];
      const frames = Math.floor((xp.length - FFT_N) / FFT_H) + 1;
      const probe = new Float64Array(FFT_N), probeIm = new Float64Array(FFT_N);

      // ① 估计噪声底噪
      const noise = estimateNoiseFloor(xp, frames, Math.min(96, frames), half);

      // ② 逐帧：功率谱减（Wiener 型增益）→ 时频平滑 → IFFT → 重叠相加
      const out = new Float64Array(xp.length);
      const prevG = new Float64Array(half + 1).fill(1);
      const g = new Float64Array(half + 1);
      const gSmooth = new Float64Array(half + 1);
      const floor2 = floor * floor;
      for (let f = 0; f < frames; f++) {
        fillFrame(xp, f * FFT_H, probe, probeIm);
        for (let b = 0; b <= half; b++) {
          const p = probe[b] * probe[b] + probeIm[b] * probeIm[b];
          const np = noise[b] * noise[b];
          let G = Math.sqrt(clamp((p - over * np) / (p + 1e-14), floor2, 1));
          const coef = G < prevG[b] ? 0.72 : 0.26; // 快攻击 / 慢释放
          G = prevG[b] + coef * (G - prevG[b]);
          prevG[b] = G;
          g[b] = G;
        }
        for (let b = 1; b < half; b++) gSmooth[b] = 0.25 * g[b - 1] + 0.5 * g[b] + 0.25 * g[b + 1];
        gSmooth[0] = g[0]; gSmooth[half] = g[half];
        for (let b = 0; b <= half; b++) {
          probe[b] *= gSmooth[b]; probeIm[b] *= gSmooth[b];
        }
        for (let b = 1; b < half; b++) {
          const m = FFT_N - b;
          probe[m] *= gSmooth[b]; probeIm[m] *= gSmooth[b];
        }
        ifft(probe, probeIm);
        const off = f * FFT_H;
        for (let i = 0; i < FFT_N; i++) out[off + i] += probe[i] * WIN[i];
        if ((f & 127) === 0) {
          if (onProgress) onProgress(clamp((ch + f / frames) / channels.length, 0, 1));
          await breathe();
        }
      }
      // 兜底保护：若噪声估计异常导致整体电平塌陷，自动回退更多干声
      let dryE = 0, wetE = 0;
      for (let i = 0; i < len; i++) { dryE += x[i] * x[i]; wetE += out[pad + i] * out[pad + i]; }
      const ratio = Math.sqrt(wetE / (dryE + 1e-14));
      const effectiveMix = mix * clamp(ratio / 0.25, 0.1, 1);
      for (let i = 0; i < len; i++) {
        const wet = out[pad + i];
        result[ch][i] = x[i] + (wet - x[i]) * effectiveMix;
      }
    }
    return result;
  }

  // ────────────────────────────────────────────────────────────────────────
  // 双二阶滤波器（RBJ Audio EQ Cookbook）
  // ────────────────────────────────────────────────────────────────────────
  function biquadCoeffs(type, sr, f0, Q, gainDb) {
    const A = Math.pow(10, gainDb / 40);
    const w0 = 2 * Math.PI * clamp(f0, 10, sr * 0.49) / sr;
    const cw = Math.cos(w0), sw = Math.sin(w0);
    const alpha = sw / (2 * Math.max(0.05, Q));
    let b0, b1, b2, a0, a1, a2;
    switch (type) {
      case 'lowpass':
        b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = (1 - cw) / 2;
        a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'highpass':
        b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2;
        a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'peaking':
        b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A;
        a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A; break;
      case 'lowshelf': {
        const sq = 2 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1) - (A - 1) * cw + sq);
        b1 = 2 * A * ((A - 1) - (A + 1) * cw);
        b2 = A * ((A + 1) - (A - 1) * cw - sq);
        a0 = (A + 1) + (A - 1) * cw + sq;
        a1 = -2 * ((A - 1) + (A + 1) * cw);
        a2 = (A + 1) + (A - 1) * cw - sq; break;
      }
      case 'highshelf': {
        const sq = 2 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1) + (A - 1) * cw + sq);
        b1 = -2 * A * ((A - 1) + (A + 1) * cw);
        b2 = A * ((A + 1) + (A - 1) * cw - sq);
        a0 = (A + 1) - (A - 1) * cw + sq;
        a1 = 2 * ((A - 1) - (A + 1) * cw);
        a2 = (A + 1) - (A - 1) * cw - sq; break;
      }
      default: throw new Error('未知的滤波器类型：' + type);
    }
    return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
  }

  function biquadProcess(data, c) {
    const b0 = c[0], b1 = c[1], b2 = c[2], a1 = c[3], a2 = c[4];
    let z1 = 0, z2 = 0;
    for (let i = 0; i < data.length; i++) {
      const x = data[i];
      const y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      data[i] = y;
    }
  }

  function chain(data, sr, specs) {
    const y = new Float32Array(data);
    for (const s of specs) biquadProcess(y, biquadCoeffs(s[0], sr, s[1], s[2], s[3]));
    return y;
  }

  function wetMix(dst, dry, wet, amount) {
    for (let i = 0; i < dst.length; i++) dst[i] = dry[i] + (wet[i] - dry[i]) * amount;
  }

  // 各增强模式的滤波器组：增益随强度缩放
  function eqSpecs(mode, sr, s) {
    const k = 0.4 + 0.6 * s;
    if (mode === 'clarity') return [
      ['highpass', Math.min(80, sr * 0.02), 0.7, 0],
      ['peaking', 300, 1.0, -3.0 * k],       // 去浑浊
      ['peaking', 2800, 1.2, 3.5 * k],      // 临场感
      ['highshelf', 6500, 0.7, 4.5 * k]     // 空气感
    ];
    if (mode === 'bass') return [
      ['highpass', 25, 0.7, 0],             // 滤除次声，保护扬声器
      ['lowshelf', 110, 0.7, 8.0 * k],
      ['peaking', 65, 1.0, 3.0 * k]
    ];
    if (mode === 'vocal') return [
      ['highpass', 85, 0.7, 0],             // 去低频隆隆声
      ['peaking', 200, 1.2, -2.5 * k],      // 去箱体声
      ['peaking', 900, 1.0, 2.0 * k],       // 厚度
      ['peaking', 3000, 0.9, 5.0 * k],      // 咬字清晰度
      ['highshelf', 8000, 0.7, 2.0 * k]     // 齿音空气感
    ];
    return [];
  }

  // ────────────────────────────────────────────────────────────────────────
  // 音量均衡：整体归一化 + 短时动态拉平 + 峰值限幅
  // ────────────────────────────────────────────────────────────────────────
  function normalizeLevel(channels, sr, strength) {
    const len = channels[0].length, nch = channels.length;
    let sum = 0;
    for (let c = 0; c < nch; c++) {
      const d = channels[c];
      for (let i = 0; i < len; i++) sum += d[i] * d[i];
    }
    const rms = Math.sqrt(sum / (len * nch));
    if (rms < 1e-7) return channels.map(c => c.slice()); // 静音，不做增益
    const target = Math.pow(10, -16 / 20); // 目标 RMS ≈ -16 dBFS
    const staticGain = clamp(target / rms, 0.25, 8.0); // 最大 +18 dB，兼顾很轻的录音

    // 短时包络（取各声道绝对值的最大值，保证左右增益一致、声像不漂移）
    const winN = Math.max(64, Math.round(sr * 0.3));
    const env = new Float32Array(len);
    let acc = 0;
    for (let i = 0; i < len; i++) {
      let a = 0;
      for (let c = 0; c < nch; c++) { const v = Math.abs(channels[c][i]); if (v > a) a = v; }
      acc += a * a;
      if (i >= winN) {
        let old = 0;
        for (let c = 0; c < nch; c++) { const v = Math.abs(channels[c][i - winN]); if (v > old) old = v; }
        acc -= old * old;
      }
      env[i] = Math.sqrt(Math.max(acc, 0) / Math.min(i + 1, winN));
    }

    const gainAtk = Math.exp(-1 / (sr * 0.02));
    const gainRel = Math.exp(-1 / (sr * 0.25));
    let g = staticGain;
    const out = channels.map(c => new Float32Array(len));
    for (let i = 0; i < len; i++) {
      const dyn = clamp(Math.pow(target / (env[i] + 1e-6), 0.45), 0.5, 2.0);
      const want = staticGain * (0.45 + 0.55 * dyn);
      const coef = want < g ? gainAtk : gainRel;
      g = g * coef + want * (1 - coef);
      for (let c = 0; c < nch; c++) out[c][i] = channels[c][i] * g;
    }
    for (let c = 0; c < nch; c++) wetMix(out[c], channels[c], out[c], strength);
    return out;
  }

  function peakLimit(channels, sr, ceiling) {
    const len = channels[0].length, nch = channels.length;
    const atk = Math.exp(-1 / (sr * 0.001));
    const rel = Math.exp(-1 / (sr * 0.08));
    let env = 0;
    const gains = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      let a = 0;
      for (let c = 0; c < nch; c++) { const v = Math.abs(channels[c][i]); if (v > a) a = v; }
      env = a > env ? atk * env + (1 - atk) * a : rel * env + (1 - rel) * a;
      gains[i] = env > ceiling ? ceiling / env : 1;
    }
    // 增益恢复要慢，避免抽吸感
    const rec = Math.exp(-1 / (sr * 0.05));
    let g = 1;
    for (let i = 0; i < len; i++) {
      g = gains[i] < g ? gains[i] : g * rec + gains[i] * (1 - rec);
      for (let c = 0; c < nch; c++) channels[c][i] *= g;
    }
    // 最终硬保护
    let peak = 0;
    for (let c = 0; c < nch; c++) for (let i = 0; i < len; i++) { const v = Math.abs(channels[c][i]); if (v > peak) peak = v; }
    if (peak > 0.999) {
      const k = 0.999 / peak;
      for (let c = 0; c < nch; c++) for (let i = 0; i < len; i++) channels[c][i] *= k;
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  // 主处理入口
  // settings = { denoise: {on, value}, clarity: {...}, normalize: {...}, bass: {...}, vocal: {...} }
  // value ∈ [0,1]
  // ────────────────────────────────────────────────────────────────────────
  const MODE_ORDER = ['denoise', 'bass', 'vocal', 'clarity', 'normalize'];

  function activeModes(settings) {
    return MODE_ORDER.filter(k => settings && settings[k] && settings[k].on && settings[k].value > 0.001)
      .map(k => ({ key: k, value: clamp(settings[k].value, 0, 1) }));
  }

  async function enhance(track, settings, onProgress) {
    const report = typeof onProgress === 'function' ? onProgress : () => { };
    const active = activeModes(settings);
    if (!active.length) { report(1); return cloneTrack(track); }
    const sr = track.sampleRate;
    const byKey = Object.fromEntries(active.map(m => [m.key, m.value]));
    let channels = track.channels.map(c => c.slice());
    const hasDenoise = !!byKey.denoise;
    const eqModes = active.filter(m => m.key !== 'denoise' && m.key !== 'normalize');
    const hasNorm = !!byKey.normalize;
    const total = (hasDenoise ? 0.62 : 0) + (eqModes.length ? 0.24 : 0) + (hasNorm ? 0.14 : 0);
    let done = 0;
    const bump = w => { done += w; report(clamp(done / total, 0, 1)); };

    try {
      if (hasDenoise) {
        channels = await spectralDenoise(channels, byKey.denoise, (p) => {
          report(clamp((done + 0.62 * p) / total, 0, 1));
        });
        bump(0.62);
      }

      for (const m of eqModes) {
        const s = m.value;
        // 每种模式都以「当前处理结果」为干声基准，保证多模式可正确叠加
        const before = channels.map(c => c.slice());
        if (m.key === 'vocal' && channels.length === 2) {
          // 人声通常在中央：M/S 变换后只提升中置声道，保留两侧环境声
          const len = channels[0].length;
          const M = new Float32Array(len), S = new Float32Array(len);
          for (let i = 0; i < len; i++) {
            M[i] = (channels[0][i] + channels[1][i]) * 0.5;
            S[i] = (channels[0][i] - channels[1][i]) * 0.5;
          }
          const wet = chain(M, sr, eqSpecs('vocal', sr, s));
          const L = new Float32Array(len), R = new Float32Array(len);
          for (let i = 0; i < len; i++) {
            L[i] = wet[i] + S[i]; R[i] = wet[i] - S[i];
          }
          wetMix(channels[0], before[0], L, s);
          wetMix(channels[1], before[1], R, s);
        } else {
          for (let c = 0; c < channels.length; c++) {
            const wet = chain(channels[c], sr, eqSpecs(m.key, sr, s));
            wetMix(channels[c], before[c], wet, s);
          }
        }
        bump(0.24 / eqModes.length);
        await breathe();
      }

      if (hasNorm) {
        channels = normalizeLevel(channels, sr, byKey.normalize);
        bump(0.10);
      }
      // 任何增强都可能抬高电平，统一做一次峰值限幅防爆音
      peakLimit(channels, sr, 0.97);
      if (!hasNorm) { /* 限幅权重已包含在 EQ 阶段 */ }
      bump(0.04);
      report(1);
      return makeTrack(sr, channels);
    } catch (e) {
      const err = new Error('音质处理失败：' + (e && e.message ? e.message : '未知错误') +
        '。建议：缩短片段、降低强度或先关闭部分增强模式后重试。');
      err.cause = e;
      throw err;
    }
  }

  // ────────────────────────────────────────────────────────────────────────
  // 编码
  // ────────────────────────────────────────────────────────────────────────
  function writeStr(view, off, str) {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  }

  function toInt16(v) {
    const s = clamp(v, -1, 1);
    return s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7FFF);
  }

  function encodeWav(track) {
    const nch = track.numberOfChannels, len = track.length, sr = track.sampleRate;
    const dataBytes = len * nch * 2;
    const buf = new ArrayBuffer(44 + dataBytes);
    const v = new DataView(buf);
    writeStr(v, 0, 'RIFF'); v.setUint32(4, 36 + dataBytes, true); writeStr(v, 8, 'WAVE');
    writeStr(v, 12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
    v.setUint16(22, nch, true); v.setUint32(24, sr, true);
    v.setUint32(28, sr * nch * 2, true); v.setUint16(32, nch * 2, true);
    v.setUint16(34, 16, true); writeStr(v, 36, 'data'); v.setUint32(40, dataBytes, true);
    let off = 44;
    for (let i = 0; i < len; i++) {
      for (let c = 0; c < nch; c++) { v.setInt16(off, toInt16(track.channels[c][i]), true); off += 2; }
    }
    return new Uint8Array(buf);
  }

  const MP3_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];

  function resample(track, newSr) {
    const ratio = newSr / track.sampleRate;
    const len = Math.max(1, Math.round(track.length * ratio));
    const channels = track.channels.map(src => {
      const out = new Float32Array(len);
      for (let i = 0; i < len; i++) {
        const pos = i / ratio;
        const i0 = Math.floor(pos), i1 = Math.min(src.length - 1, i0 + 1), t = pos - i0;
        out[i] = src[i0] * (1 - t) + src[i1] * t;
      }
      return out;
    });
    return makeTrack(newSr, channels);
  }

  function getLame() {
    let l = null;
    try { if (typeof lamejs !== 'undefined') l = lamejs; } catch (_) { }
    if (!l && typeof require === 'function') {
      try { l = require('../vendor/lame.min.js'); } catch (_) { }
    }
    if (!l || !l.Mp3Encoder) throw new Error('MP3 编码器未加载（vendor/lame.min.js 缺失）。请改用 WAV 导出。');
    return l;
  }

  async function encodeMp3(track, kbps, onProgress) {
    const lame = getLame();
    let sr = track.sampleRate, t = track;
    if (!MP3_RATES.includes(sr)) {
      sr = MP3_RATES.reduce((a, b) => Math.abs(b - sr) < Math.abs(a - sr) ? b : a);
      t = resample(track, sr);
    }
    const nch = t.numberOfChannels, len = t.length;
    const enc = new lame.Mp3Encoder(nch, sr, clamp(kbps | 0, 32, 320));
    const ints = t.channels.map(c => {
      const a = new Int16Array(len);
      for (let i = 0; i < len; i++) a[i] = toInt16(c[i]);
      return a;
    });
    const chunks = [];
    const BS = 1152;
    const totalBlocks = Math.ceil(len / BS);
    let block = 0;
    for (let off = 0; off < len; off += BS) {
      const size = Math.min(BS, len - off);
      const L = new Int16Array(BS), R = nch > 1 ? new Int16Array(BS) : null;
      L.set(ints[0].subarray(off, off + size));
      if (R) R.set(ints[1].subarray(off, off + size));
      const data = R ? enc.encodeBuffer(L, R) : enc.encodeBuffer(L);
      if (data && data.length) chunks.push(new Uint8Array(data));
      block++;
      if ((block & 63) === 0) {
        if (onProgress) onProgress(block / totalBlocks);
        await breathe();
      }
    }
    const tail = enc.flush();
    if (tail && tail.length) chunks.push(new Uint8Array(tail));
    let bytes = 0;
    for (const c of chunks) bytes += c.length;
    const out = new Uint8Array(bytes);
    let p = 0;
    for (const c of chunks) { out.set(c, p); p += c.length; }
    if (bytes < 1024) throw new Error('MP3 编码结果异常（数据过短），请改用 WAV 导出或缩短片段后重试。');
    if (onProgress) onProgress(1);
    return out;
  }

  /** 浏览器是否支持录制 M4A/AAC */
  function supportsM4aExport() {
    if (typeof MediaRecorder === 'undefined' || typeof MediaStreamAudioDestinationNode === 'undefined') return false;
    return MediaRecorder.isTypeSupported('audio/mp4;codecs=mp4a.40.2') ||
      MediaRecorder.isTypeSupported('audio/mp4');
  }

  /** 实时录制方式导出 M4A/AAC（耗时≈片段时长） */
  function recordM4a(ctx, track, onProgress) {
    return new Promise((resolve, reject) => {
      if (!supportsM4aExport()) { reject(new Error('当前浏览器不支持 M4A/AAC 导出，请改用 MP3 或 WAV。')); return; }
      const mime = MediaRecorder.isTypeSupported('audio/mp4;codecs=mp4a.40.2')
        ? 'audio/mp4;codecs=mp4a.40.2' : 'audio/mp4';
      const dest = ctx.createMediaStreamDestination();
      const src = ctx.createBufferSource();
      src.buffer = toAudioBuffer(ctx, track);
      src.connect(dest);
      const chunks = [];
      let rec;
      try { rec = new MediaRecorder(dest.stream, { mimeType: mime, audioBitsPerSecond: 192000 }); }
      catch (e) { reject(new Error('M4A 录制器初始化失败：' + e.message)); return; }
      const started = performance.now();
      let timer = null;
      const finish = () => {
        if (timer) clearInterval(timer);
        try { src.stop(); } catch (_) { }
        src.disconnect(); dest.disconnect();
      };
      rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
      rec.onerror = e => { finish(); reject(new Error('M4A 录制失败：' + ((e.error && e.error.message) || '未知错误'))); };
      rec.onstop = async () => {
        finish();
        if (!chunks.length) { reject(new Error('M4A 录制未产生数据，请改用 MP3 或 WAV。')); return; }
        const blob = new Blob(chunks, { type: mime });
        const ab = await blob.arrayBuffer();
        if (onProgress) onProgress(1);
        resolve(new Uint8Array(ab));
      };
      const dur = track.duration;
      timer = setInterval(() => {
        if (onProgress) onProgress(clamp((performance.now() - started) / 1000 / dur, 0, 0.99));
      }, 200);
      src.onended = () => { if (rec.state !== 'inactive') rec.stop(); };
      try {
        src.start(0);
        rec.start(100);
        // 超时保护
        setTimeout(() => { if (rec.state !== 'inactive') rec.stop(); }, (dur + 3) * 1000);
      } catch (e) { finish(); reject(new Error('M4A 录制启动失败：' + e.message)); }
    });
  }

  // ────────────────────────────────────────────────────────────────────────
  // 导出
  // ────────────────────────────────────────────────────────────────────────
  const EXPORT_FORMATS = {
    wav: { ext: 'wav', mime: 'audio/wav', label: 'WAV · 无损 PCM' },
    mp3: { ext: 'mp3', mime: 'audio/mpeg', label: 'MP3 · 通用有损' },
    m4a: { ext: 'm4a', mime: 'audio/mp4', label: 'M4A · AAC（实时录制）' }
  };

  async function exportBytes(track, format, opts, onProgress) {
    opts = opts || {};
    const report = typeof onProgress === 'function' ? onProgress : () => { };
    if (!EXPORT_FORMATS[format]) throw new Error('不支持的导出格式：' + format);
    if (!track || !track.length) throw new Error('没有可导出的音频数据，请先选择有效的剪切范围。');
    try {
      let bytes;
      if (format === 'wav') { report(0.3); bytes = encodeWav(track); report(1); }
      else if (format === 'mp3') bytes = await encodeMp3(track, opts.kbps || 192, report);
      else bytes = await recordM4a(opts.audioContext, track, report);
      if (!bytes || !bytes.length) throw new Error('编码结果为空');
      return { bytes, ...EXPORT_FORMATS[format] };
    } catch (e) {
      if (e && e.__friendly) throw e;
      const err = new Error('导出失败：' + (e && e.message ? e.message : '未知错误') +
        '。建议改用 WAV 格式、缩短片段，或关闭部分增强模式后重试。');
      err.__friendly = true;
      throw err;
    }
  }

  function safeFileName(name) {
    return String(name || '音频片段').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 120) || '音频片段';
  }

  // ────────────────────────────────────────────────────────────────────────
  return {
    // 常量
    DECODABLE, BLOCKED, ACCEPT_ATTR, MIN_CLIP, EXPORT_FORMATS, MP3_RATES, MODE_ORDER,
    // 工具
    clamp, formatTime, parseTime, makeTrack, cloneTrack, fromAudioBuffer, toAudioBuffer,
    ensurePlayable, inspectFile, decodeFile, validateRange, sliceTrack, computePeaks,
    applyEdgeFades, safeFileName, supportsM4aExport,
    // DSP（暴露以便测试）
    _fft: fft, _ifft: ifft, _biquadCoeffs: biquadCoeffs, _biquadProcess: biquadProcess,
    _spectralDenoise: spectralDenoise, _normalizeLevel: normalizeLevel, _peakLimit: peakLimit,
    _resample: resample,
    // 主流程
    activeModes, enhance, encodeWav, encodeMp3, recordM4a, exportBytes
  };
});
