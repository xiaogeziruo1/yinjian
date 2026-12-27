/*!
 * app.js — 音剪 AudioForge 界面与交互
 * 依赖：window.AudioEngine (js/audio-engine.js)
 */
(function () {
  'use strict';
  const E = window.AudioEngine;
  const $ = id => document.getElementById(id);
  const clamp = (v, a, b) => v < a ? a : (v > b ? b : v);

  const MODES = [
    { key: 'denoise', name: '智能降噪', icon: '∿', desc: '消除嘶声、底噪与持续环境噪声' },
    { key: 'clarity', name: '清晰度提升', icon: '✦', desc: '去浑浊，增强临场感与高频细节' },
    { key: 'normalize', name: '音量均衡', icon: '▥', desc: '整体归一化 + 动态拉平 + 防削波' },
    { key: 'bass', name: '低音增强', icon: '◖', desc: '强化低频冲击，同时滤除次声' },
    { key: 'vocal', name: '人声增强', icon: '◎', desc: '中置声道提亮，突出人声与咬字' }
  ];

  const PRESETS = {
    clean: { denoise: [1, .75], clarity: [1, .55], normalize: [1, .70], bass: [0, .6], vocal: [0, .6] },
    vocal: { denoise: [1, .30], clarity: [1, .40], normalize: [1, .65], bass: [0, .6], vocal: [1, .75] },
    bass: { denoise: [0, .5], clarity: [1, .20], normalize: [1, .60], bass: [1, .85], vocal: [0, .6] },
    podcast: { denoise: [1, .65], clarity: [1, .30], normalize: [1, .85], bass: [0, .6], vocal: [1, .65] },
    off: { denoise: [0, .5], clarity: [0, .5], normalize: [0, .6], bass: [0, .6], vocal: [0, .6] }
  };

  const ZOOMS = [1, 2, 4, 8, 16];
  const COARSE = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  const IS_MOBILE = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
    (COARSE && Math.min(screen.width, screen.height) < 500);
  const IS_IOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  // Android APK 的 WebView 会注入这个原生对象；浏览器 / PWA 里不存在，行为完全不变。
  const NATIVE = !!(window.AudioForge &&
    typeof window.AudioForge.beginSave === 'function' &&
    typeof window.AudioForge.appendSave === 'function' &&
    typeof window.AudioForge.endSave === 'function');

  const S = {
    file: null, info: null, track: null, peaks: null,
    start: 0, end: 0, viewStart: 0, viewEnd: 0, zoomIdx: 0, playhead: 0,
    clip: null, bufferA: null, bufferB: null, enhancedTrack: null, builtSignature: null,
    ab: 'A', ctx: null, source: null, playing: false, playStartCtx: 0, playOffset: 0,
    raf: 0, lastDraw: 0, drag: null, regenTimer: null, buildPromise: null,
    exporting: false, downloadUrl: null, activePreset: 'off',
    lastBlob: null, lastName: '',
    exportHook: null, hostSaveInfo: null,
    settings: {}
  };
  MODES.forEach(m => S.settings[m.key] = { on: false, value: 0.6 });

  // ───────────────────────── 通用 UI ─────────────────────────
  function notice(el, type, text) {
    if (!el) return;
    if (!text) { el.hidden = true; el.textContent = ''; return; }
    el.className = 'notice ' + type;
    el.textContent = text;
    el.hidden = false;
  }
  function toast(type, text, ms) {
    const host = $('toastHost');
    const d = document.createElement('div');
    d.className = 'toast ' + type;
    d.textContent = text;
    host.appendChild(d);
    setTimeout(() => { d.style.opacity = '0'; d.style.transform = 'translateX(14px)'; d.style.transition = 'all .2s'; setTimeout(() => d.remove(), 220); }, ms || (type === 'error' ? 7000 : 3800));
  }
  function log(level, msg) {
    const body = $('logBody');
    if (body.querySelector('.log-line.muted')) body.innerHTML = '';
    const line = document.createElement('div');
    line.className = 'log-line ' + level;
    const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    line.innerHTML = '<span class="t">' + t + '</span><span class="m"></span>';
    line.querySelector('.m').textContent = msg;
    body.appendChild(line);
    body.scrollTop = body.scrollHeight;
  }
  function progress(which, value) {
    const track = $(which === 'process' ? 'processProgress' : 'exportProgress');
    const bar = $(which === 'process' ? 'processBar' : 'exportBar');
    if (value === null) { track.classList.remove('is-active'); bar.style.width = '0%'; return; }
    track.classList.add('is-active');
    bar.style.width = Math.round(clamp(value, 0, 1) * 100) + '%';
  }
  function humanSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  }
  function enableCards(on) {
    ['editCard', 'enhanceCard', 'exportCard'].forEach(id => $(id).classList.toggle('is-disabled', !on));
  }

  // ───────────────────────── 卡片折叠 ─────────────────────────
  // 手机上「02 剪切」「03 增强」默认收起，桌面默认展开；手动切换后记住选择。
  // 收起只隐藏界面，不改变任何设置：导出仍按当前范围与增强参数执行。
  const COLLAPSE_KEY = 'audioforge.collapse.v1';
  const COLLAPSE_CARDS = {
    edit: { card: 'editCard', head: 'editHead', body: 'editBody', summary: 'editSummary' },
    enhance: { card: 'enhanceCard', head: 'enhanceHead', body: 'enhanceBody', summary: 'enhanceSummary' }
  };
  const COLLAPSE_DEFAULT = IS_MOBILE ||
    !!(window.matchMedia && window.matchMedia('(max-width: 640px)').matches);

  function readCollapsePrefs() {
    try {
      const raw = localStorage.getItem(COLLAPSE_KEY);
      if (raw) {
        const p = JSON.parse(raw);
        return { edit: !!p.edit, enhance: !!p.enhance };
      }
    } catch (_) { /* 隐私模式 / file:// 下 localStorage 可能不可用 */ }
    return { edit: COLLAPSE_DEFAULT, enhance: COLLAPSE_DEFAULT };
  }
  let collapsePrefs = readCollapsePrefs();

  function setCollapsed(key, collapsed, remember) {
    const ids = COLLAPSE_CARDS[key];
    if (!ids) return;
    const card = $(ids.card), head = $(ids.head);
    if (!card || !head) return;
    card.classList.toggle('is-collapsed', !!collapsed);
    head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    bodyHidden($(ids.body), !!collapsed);
    const label = head.querySelector('.collapse-label');
    if (label) label.textContent = collapsed ? '展开' : '收起';
    if (remember) {
      collapsePrefs[key] = !!collapsed;
      try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(collapsePrefs)); } catch (_) { }
    }
    if (!collapsed && key === 'edit' && S.track) {
      // 折叠时 canvas 宽度为 0，展开后必须重绘波形 / 缩略图 / 时间尺
      requestAnimationFrame(() => { try { drawAll(); } catch (_) { } });
    }
  }
  function bodyHidden(body, hidden) {
    if (!body) return;
    body.hidden = hidden;
    body.setAttribute('aria-hidden', hidden ? 'true' : 'false');
  }
  function updateCollapseSummaries() {
    const e = $('editSummary'), h = $('enhanceSummary');
    if (e) e.textContent = S.track
      ? E.formatTime(S.start, true) + ' → ' + E.formatTime(S.end, true) +
        ' · 时长 ' + E.formatTime(Math.max(0, S.end - S.start), true)
      : '导入音频后可设置剪切范围';
    if (h) {
      const n = E.activeModes(S.settings).length;
      h.textContent = n ? '已开启 ' + n + ' 项增强' : '未启用增强（导出原声）';
    }
  }
  function bindCollapse() {
    Object.keys(COLLAPSE_CARDS).forEach(key => {
      const ids = COLLAPSE_CARDS[key];
      setCollapsed(key, !!collapsePrefs[key], false);
      const head = $(ids.head);
      if (!head) return;
      const toggle = () => setCollapsed(key, !$(ids.card).classList.contains('is-collapsed'), true);
      head.addEventListener('click', toggle);
      head.addEventListener('keydown', ev => {
        if (ev.key === 'Enter' || ev.key === ' ' || ev.code === 'Space') {
          ev.preventDefault(); ev.stopPropagation(); toggle();
        }
      });
    });
    updateCollapseSummaries();
  }

  // ───────────────────────── 音频上下文 ─────────────────────────
  function ensureCtx() {
    if (S.ctx) return S.ctx;
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) throw new Error('当前浏览器不支持 Web Audio API，请使用 Chrome / Edge / Firefox / Safari 新版。');
    S.ctx = new Ctor();
    return S.ctx;
  }
  function resumeCtx() {
    const c = ensureCtx();
    if (c.state === 'suspended' && c.resume) c.resume().catch(() => { });
    return c;
  }
  function makeBuffer(track) {
    if (!track) return null;
    try { return E.toAudioBuffer(ensureCtx(), track); }
    catch (e) { throw new Error('无法创建播放缓冲：' + e.message); }
  }
  /** iOS / 移动端：在首次用户手势中解锁 AudioContext（播放一段空白缓冲） */
  function unlockAudio() {
    try {
      const c = resumeCtx();
      const b = c.createBuffer(1, 1, 22050);
      const s = c.createBufferSource();
      s.buffer = b; s.connect(c.destination); s.start(0);
      log('info', '音频引擎已解锁');
    } catch (e) { /* 不支持时静默忽略，后续操作会给出明确错误 */ }
  }
  function bindAudioUnlock() {
    let done = false;
    const once = () => {
      if (done) return;
      done = true;
      unlockAudio();
      document.removeEventListener('touchend', once, true);
      document.removeEventListener('click', once, true);
    };
    document.addEventListener('touchend', once, true);
    document.addEventListener('click', once, true);
  }

  // ───────────────────────── 模式卡片 ─────────────────────────
  function buildModeCards() {
    const grid = $('modeGrid');
    grid.innerHTML = MODES.map(m => `
      <div class="mode-card" data-mode="${m.key}">
        <div class="mode-top">
          <div class="mode-icon" aria-hidden="true">${m.icon}</div>
          <div class="mode-text"><h3>${m.name}</h3><p>${m.desc}</p></div>
          <label class="switch" title="启用 / 关闭 ${m.name}">
            <input type="checkbox" data-on="${m.key}" aria-label="启用${m.name}">
            <span></span>
          </label>
        </div>
        <div class="mode-bottom">
          <span>强度</span>
          <input type="range" min="0" max="100" step="5" value="60" data-val="${m.key}" aria-label="${m.name}强度">
          <strong data-valtext="${m.key}">60%</strong>
        </div>
      </div>`).join('');

    grid.querySelectorAll('[data-on]').forEach(el => {
      el.addEventListener('change', () => {
        const k = el.dataset.on;
        S.settings[k].on = el.checked;
        grid.querySelector(`[data-mode="${k}"]`).classList.toggle('is-on', el.checked);
        S.activePreset = null; updatePresetChips();
        onSettingsChanged();
      });
    });
    grid.querySelectorAll('[data-val]').forEach(el => {
      el.addEventListener('input', () => {
        const k = el.dataset.val, v = +el.value;
        S.settings[k].value = v / 100;
        grid.querySelector(`[data-valtext="${k}"]`).textContent = v + '%';
      });
      el.addEventListener('change', () => { S.activePreset = null; updatePresetChips(); onSettingsChanged(); });
    });
  }

  function syncModeUI() {
    MODES.forEach(m => {
      const st = S.settings[m.key];
      const card = document.querySelector(`.mode-card[data-mode="${m.key}"]`);
      const on = card.querySelector(`[data-on="${m.key}"]`);
      const val = card.querySelector(`[data-val="${m.key}"]`);
      on.checked = st.on;
      val.value = Math.round(st.value * 100);
      card.querySelector(`[data-valtext="${m.key}"]`).textContent = Math.round(st.value * 100) + '%';
      card.classList.toggle('is-on', st.on);
    });
  }
  function updatePresetChips() {
    document.querySelectorAll('[data-preset]').forEach(b => b.classList.toggle('active', b.dataset.preset === S.activePreset));
  }
  function applyPreset(key) {
    const p = PRESETS[key];
    if (!p) return;
    Object.keys(p).forEach(k => { S.settings[k].on = !!p[k][0]; S.settings[k].value = p[k][1]; });
    S.activePreset = key;
    syncModeUI(); updatePresetChips();
    log('info', '应用预设：' + (key === 'off' ? '全部关闭' : document.querySelector(`[data-preset="${key}"]`).textContent));
    onSettingsChanged(120);
  }

  // ───────────────────────── 增强结果生成 ─────────────────────────
  function signature() {
    return [S.start.toFixed(5), S.end.toFixed(5)].join('#') + '#' +
      E.MODE_ORDER.map(k => k + ':' + (S.settings[k].on ? 1 : 0) + ':' + Math.round(S.settings[k].value * 100)).join('|');
  }
  function isFresh() { return !!S.enhancedTrack && S.builtSignature === signature(); }
  function anyModeOn() { return E.activeModes(S.settings).length > 0; }

  function setStatus(kind, text) {
    const el = $('processStatus');
    el.className = 'status-pill ' + (kind || '');
    el.textContent = text;
  }
  function refreshStatus() {
    if (S.buildPromise) { setStatus('working', '正在处理…'); return; }
    if (!anyModeOn()) { setStatus(isFresh() ? 'ready' : '', '未启用增强（A/B 相同）'); return; }
    if (isFresh()) setStatus('ready', '已就绪 · 可 A/B 对比');
    else setStatus('stale', '参数已变，需要更新');
  }

  function updateProcessHint() {
    const dur = S.clip ? S.clip.duration : 0;
    const dn = S.settings.denoise;
    const rate = IS_MOBILE ? 0.16 : 0.06; // 手机 CPU 明显更慢，给更保守的预估
    const threshold = IS_MOBILE ? 20 : 45;
    if (dur > threshold && dn.on && dn.value > 0) {
      $('processHint').textContent = '当前片段 ' + E.formatTime(dur) +
        '，启用降噪预计需约 ' + Math.max(1, Math.round(dur * rate)) +
        ' 秒' + (IS_MOBILE ? '（手机较慢）' : '') + '。想更快试听可先缩短片段或暂时关闭降噪。';
    } else {
      $('processHint').textContent = IS_MOBILE
        ? '手机上建议先剪出较短片段再开启增强，处理会快很多。'
        : '启用并调节模式后会自动生成；长片段处理需要几秒。';
    }
  }

  function onSettingsChanged(delay) {
    refreshStatus();
    updateInfo();
    updateProcessHint();
    updateCollapseSummaries();
    clearTimeout(S.regenTimer);
    S.regenTimer = setTimeout(() => { buildEnhanced().catch(() => { }); }, delay === undefined ? 380 : delay);
  }

  /** 串行构建：循环直到结果与当前参数一致，避免处理途中的参数变更造成过期结果 */
  function buildEnhanced() {
    if (isFresh()) { refreshStatus(); return Promise.resolve(S.enhancedTrack); }
    if (S.buildPromise) return S.buildPromise;
    S.buildPromise = (async () => {
      let guard = 0;
      while (!isFresh() && guard++ < 6) {
        if (!S.clip) return null;
        const sig = signature();
        const snapshot = JSON.parse(JSON.stringify(S.settings));
        const clip = S.clip;
        setStatus('working', '正在处理…');
        progress('process', 0);
        const t0 = performance.now();
        let result;
        try {
          result = await E.enhance(clip, snapshot, p => progress('process', p * 0.98));
        } catch (e) {
          setStatus('', '处理失败');
          notice($('compareNotice'), 'error', e.message);
          toast('error', e.message);
          log('err', e.message);
          throw e;
        }
        S.enhancedTrack = result;
        S.bufferB = makeBuffer(result);
        S.builtSignature = sig;
        progress('process', 1);
        notice($('compareNotice'), '');
        log('ok', '增强预览生成完成 · ' + Math.round(performance.now() - t0) + ' ms');
      }
      refreshStatus();
      if (S.playing && S.ab === 'B') {
        const off = currentOffset();
        playFrom(off, 'B');
      }
      return S.enhancedTrack;
    })().finally(() => {
      S.buildPromise = null;
      progress('process', null);
      refreshStatus();
    });
    return S.buildPromise;
  }

  // ───────────────────────── 播放 ─────────────────────────
  function currentOffset() {
    if (!S.ctx) return S.playOffset;
    return clamp(S.playing ? S.ctx.currentTime - S.playStartCtx : S.playOffset, 0, S.clip ? S.clip.duration : 0);
  }
  function stopSource(keepPosition) {
    const off = currentOffset();
    if (S.source) {
      const src = S.source;
      S.source = null;
      src.onended = null;
      try { src.stop(); } catch (_) { }
      try { src.disconnect(); } catch (_) { }
    }
    S.playing = false;
    cancelAnimationFrame(S.raf);
    if (keepPosition) { S.playOffset = off; S.playhead = S.start + off; }
    else { S.playOffset = 0; S.playhead = S.start; }
    updateTransportUI();
    drawWave();
  }
  function playFrom(offset, ab) {
    if (!S.clip) return;
    const ctx = resumeCtx();
    stopSource(true);
    const buf = ab === 'B' ? (S.bufferB || S.bufferA) : S.bufferA;
    if (!buf) { toast('error', '还没有可播放的片段，请先导入音频并选择剪切范围。'); return; }
    const off = clamp(offset === undefined ? S.playOffset : offset, 0, Math.max(0, buf.duration - 0.002));
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const gain = ctx.createGain();
    gain.gain.value = 1;
    src.connect(gain); gain.connect(ctx.destination);
    src.onended = () => {
      if (S.source === src) { S.source = null; stopSource(false); }
    };
    try { src.start(0, off); }
    catch (e) { toast('error', '播放启动失败：' + e.message); return; }
    S.source = src; S.playing = true; S.playStartCtx = ctx.currentTime - off; S.playOffset = off; S.ab = ab;
    updateABButtons(); updateTransportUI();
    S.lastDraw = 0;
    S.raf = requestAnimationFrame(tick);
  }
  function tick() {
    if (!S.playing) return;
    const off = S.ctx.currentTime - S.playStartCtx;
    const dur = S.clip ? S.clip.duration : 0;
    S.playhead = S.start + Math.min(off, dur);
    const now = performance.now();
    if (now - S.lastDraw > 32) { S.lastDraw = now; drawWave(); $('playClock').textContent = E.formatTime(S.playhead, true); }
    if (off >= dur - 0.005) { stopSource(false); return; }
    S.raf = requestAnimationFrame(tick);
  }
  function togglePlay() {
    if (!S.clip) return;
    if (S.playing) { const off = currentOffset(); S.playOffset = off; S.playhead = S.start + off; stopSource(true); }
    else playFrom(S.playOffset, S.ab);
  }
  function updateTransportUI() {
    const b = $('playOriginalBtn');
    b.textContent = S.playing ? '⏸ 暂停试听' : '▶ 试听片段';
    $('playClock').textContent = E.formatTime(S.playhead, true);
  }
  function updateABButtons() {
    document.querySelectorAll('#abSwitch button').forEach(b => b.classList.toggle('active', b.dataset.ab === S.ab));
  }
  function switchAB(ab) {
    if (ab === S.ab) return;
    const off = S.playing ? currentOffset() : S.playOffset;
    S.ab = ab;
    updateABButtons();
    if (ab === 'B') buildEnhanced().catch(() => { });
    if (S.playing) playFrom(off, ab);
    log('info', '试听音源切换为 ' + (ab === 'A' ? 'A · 原声' : 'B · 处理后'));
  }

  // ───────────────────────── 画布 ─────────────────────────
  function fitCanvas(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w: canvas.clientWidth, h: canvas.clientHeight };
  }
  function timeToX(t, w) { return (t - S.viewStart) / Math.max(1e-9, S.viewEnd - S.viewStart) * w; }
  function xToTime(x, w) { return clamp(S.viewStart + x / w * (S.viewEnd - S.viewStart), 0, S.track ? S.track.duration : 0); }
  function peakAt(t0, t1) {
    if (!S.peaks || !S.track) return 0;
    const n = S.peaks.length, d = S.track.duration;
    let a = clamp(Math.floor(t0 / d * n), 0, n - 1);
    let b = clamp(Math.ceil(t1 / d * n), a + 1, n);
    let m = 0;
    for (let i = a; i < b; i++) if (S.peaks[i] > m) m = S.peaks[i];
    return m;
  }

  function drawWave() {
    const cv = $('waveCanvas');
    const { ctx, w, h } = fitCanvas(cv);
    ctx.clearRect(0, 0, w, h);
    if (!S.track || !S.peaks) return;
    const cy = h / 2, maxH = h * 0.42;
    // 中线
    ctx.strokeStyle = '#e3e8f2'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, cy + .5); ctx.lineTo(w, cy + .5); ctx.stroke();

    const span = S.viewEnd - S.viewStart;
    const bw = 2, gap = 1;
    for (let x = 0; x < w; x += bw + gap) {
      const t0 = S.viewStart + (x / w) * span;
      const t1 = S.viewStart + ((x + bw) / w) * span;
      const amp = peakAt(t0, t1);
      const bh = Math.max(1, amp * maxH);
      const sel = (t0 + t1) / 2 >= S.start && (t0 + t1) / 2 <= S.end;
      ctx.fillStyle = sel ? '#6a61ef' : '#c8d1e4';
      ctx.fillRect(x, cy - bh, bw, bh * 2);
    }
    // 选区外的浅色遮罩，突出选中片段
    const x1 = timeToX(S.start, w), x2 = timeToX(S.end, w);
    ctx.fillStyle = 'rgba(255,255,255,0.34)';
    if (x1 > 0) ctx.fillRect(0, 0, x1, h);
    if (x2 < w) ctx.fillRect(x2, 0, w - x2, h);
    // 选区上下边线
    ctx.strokeStyle = 'rgba(79,70,229,.35)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x1, 0); ctx.lineTo(x2, 0); ctx.moveTo(x1, h); ctx.lineTo(x2, h); ctx.stroke();

    // 手柄
    [x1, x2].forEach((x, i) => {
      if (x < -14 || x > w + 14) return;
      ctx.strokeStyle = '#4338ca'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
      const hw = COARSE ? 20 : 13, hh = COARSE ? 32 : 22;
      const hx = clamp(x - hw / 2, 0, w - hw), hy = h / 2 - hh / 2;
      if (COARSE) { // 触屏：先画一圈半透明的大热区提示
        ctx.fillStyle = 'rgba(79,70,229,.13)';
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(hx - 6, hy - 6, hw + 12, hh + 12, 9); else ctx.rect(hx - 6, hy - 6, hw + 12, hh + 12);
        ctx.fill();
      }
      ctx.fillStyle = '#4f46e5';
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(hx, hy, hw, hh, 5); else ctx.rect(hx, hy, hw, hh);
      ctx.fill();
      ctx.fillStyle = '#fff';
      for (let d = -1; d <= 1; d++) ctx.fillRect(hx + hw / 2 - .5, hy + hh / 2 + d * (COARSE ? 5 : 4) - .5, 1.5, 3);
      // 时间标签
      const label = E.formatTime(i === 0 ? S.start : S.end, true);
      ctx.font = '10px ui-monospace, Consolas, monospace';
      const tw = ctx.measureText(label).width;
      const lx = clamp(x - tw / 2 - 5, 2, w - tw - 10);
      ctx.fillStyle = 'rgba(255,255,255,.92)';
      ctx.fillRect(lx, 3, tw + 10, 15);
      ctx.fillStyle = '#4338ca';
      ctx.fillText(label, lx + 5, 14);
    });

    // 播放头
    const px = timeToX(S.playhead, w);
    if (px >= 0 && px <= w) {
      ctx.strokeStyle = '#e5484d'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, h); ctx.stroke();
      ctx.fillStyle = '#e5484d';
      ctx.beginPath(); ctx.moveTo(px - 5, 0); ctx.lineTo(px + 5, 0); ctx.lineTo(px, 7); ctx.closePath(); ctx.fill();
    }
  }

  function drawOverview() {
    const cv = $('overviewCanvas');
    const { ctx, w, h } = fitCanvas(cv);
    ctx.clearRect(0, 0, w, h);
    if (!S.track || !S.peaks) return;
    const d = S.track.duration, cy = h / 2;
    for (let x = 0; x < w; x += 2) {
      const amp = peakAt(x / w * d, (x + 2) / w * d);
      const bh = Math.max(1, amp * (h * 0.42));
      ctx.fillStyle = '#b9c3d8';
      ctx.fillRect(x, cy - bh, 2, bh * 2);
    }
    const sx = S.start / d * w, ex = S.end / d * w;
    ctx.fillStyle = 'rgba(79,70,229,.16)';
    ctx.fillRect(sx, 0, ex - sx, h);
    const vx = S.viewStart / d * w, vw = (S.viewEnd - S.viewStart) / d * w;
    ctx.fillStyle = 'rgba(79,70,229,.10)';
    ctx.fillRect(vx, 0, vw, h);
    ctx.strokeStyle = '#4f46e5'; ctx.lineWidth = 1.5;
    ctx.strokeRect(vx + .75, .75, Math.max(2, vw - 1.5), h - 1.5);
  }

  function drawRuler() {
    const el = $('timeRuler');
    if (!S.track) { el.innerHTML = '<span>00:00</span><span>00:00</span>'; return; }
    const n = 5, parts = [];
    for (let i = 0; i < n; i++) {
      const t = S.viewStart + (S.viewEnd - S.viewStart) * i / (n - 1);
      parts.push('<span>' + E.formatTime(t, true) + '</span>');
    }
    el.innerHTML = parts.join('');
  }
  function drawAll() { drawWave(); drawOverview(); drawRuler(); }

  // ───────────────────────── 视图缩放 / 平移 ─────────────────────────
  function setZoom(idx, center) {
    if (!S.track) return;
    S.zoomIdx = clamp(idx, 0, ZOOMS.length - 1);
    const z = ZOOMS[S.zoomIdx], d = S.track.duration;
    const span = d / z;
    const c = center === undefined ? (S.viewStart + S.viewEnd) / 2 : center;
    S.viewStart = clamp(c - span / 2, 0, Math.max(0, d - span));
    S.viewEnd = Math.min(d, S.viewStart + span);
    S.viewStart = Math.max(0, S.viewEnd - span);
    $('zoomLabel').textContent = z + '×';
    drawAll();
  }
  function panTo(center) {
    if (!S.track) return;
    const span = S.viewEnd - S.viewStart;
    S.viewStart = clamp(center - span / 2, 0, Math.max(0, S.track.duration - span));
    S.viewEnd = Math.min(S.track.duration, S.viewStart + span);
    S.viewStart = Math.max(0, S.viewEnd - span);
    drawAll();
  }

  // ───────────────────────── 选区 ─────────────────────────
  function updateRangeUI() {
    $('startInput').value = E.formatTime(S.start, true);
    $('endInput').value = E.formatTime(S.end, true);
    $('clipDuration').textContent = E.formatTime(Math.max(0, S.end - S.start), true);
    $('startInput').classList.remove('invalid');
    $('endInput').classList.remove('invalid');
    updateCollapseSummaries();
  }
  function setRangeVisual(start, end) {
    S.start = clamp(start, 0, S.track.duration);
    S.end = clamp(end, 0, S.track.duration);
    updateRangeUI();
    refreshStatus();
    drawAll();
  }
  /** 提交新的选区：重建片段与播放缓冲，并让增强预览过期 */
  function commitRange() {
    if (!S.track) return;
    const v = E.validateRange(S.track, S.start, S.end);
    if (!v.ok) {
      notice($('rangeNotice'), 'error', v.message);
      return false;
    }
    notice($('rangeNotice'), v.warning ? 'warn' : '', v.warning || '');
    try {
      S.clip = E.sliceTrack(S.track, S.start, S.end);
      S.bufferA = makeBuffer(S.clip);
    } catch (e) {
      notice($('rangeNotice'), 'error', e.message);
      log('err', e.message);
      return false;
    }
    stopSource(false);
    updateRangeUI();
    updateInfo();
    updateProcessHint();
    refreshStatus();
    clearTimeout(S.regenTimer);
    S.regenTimer = setTimeout(() => buildEnhanced().catch(() => { }), 350);
    drawAll();
    return true;
  }
  function applyTypedRange() {
    if (!S.track) return;
    const s = E.parseTime($('startInput').value), e = E.parseTime($('endInput').value);
    $('startInput').classList.toggle('invalid', !isFinite(s));
    $('endInput').classList.toggle('invalid', !isFinite(e));
    const v = E.validateRange(S.track, s, e);
    if (!v.ok) { notice($('rangeNotice'), 'error', v.message); toast('error', v.message); return; }
    S.start = v.start; S.end = v.end;
    setZoom(S.zoomIdx, (S.start + S.end) / 2);
    commitRange();
  }

  function bindWaveInteraction() {
    const cv = $('waveCanvas');
    const relX = ev => ev.clientX - cv.getBoundingClientRect().left;
    cv.addEventListener('pointerdown', ev => {
      if (!S.track) return;
      ev.preventDefault();
      cv.setPointerCapture(ev.pointerId);
      const x = relX(ev), w = cv.clientWidth, t = xToTime(x, w);
      const d1 = Math.abs(x - timeToX(S.start, w)), d2 = Math.abs(x - timeToX(S.end, w));
      const hit = ev.pointerType === 'touch' ? 28 : (COARSE ? 20 : 11);
      let type = 'new';
      if (d1 < hit && d1 <= d2) type = 'start';
      else if (d2 < hit) type = 'end';
      S.drag = { type, anchor: t, x0: x, moved: false, snapshot: [S.start, S.end] };
      if (type === 'new') {
        S.playhead = t;
        $('playClock').textContent = E.formatTime(t, true);
        drawWave();
      }
    });
    cv.addEventListener('pointermove', ev => {
      const x = relX(ev), w = cv.clientWidth;
      if (!S.drag) {
        const t = xToTime(x, w);
        const near = Math.abs(x - timeToX(S.start, w)) < 11 || Math.abs(x - timeToX(S.end, w)) < 11;
        cv.style.cursor = near ? 'ew-resize' : 'crosshair';
        return;
      }
      const t = xToTime(x, w), d = S.drag;
      if (Math.abs(x - d.x0) > 2) d.moved = true;
      if (d.type === 'start') setRangeVisual(Math.min(t, S.end - E.MIN_CLIP), S.end);
      else if (d.type === 'end') setRangeVisual(S.start, Math.max(t, S.start + E.MIN_CLIP));
      else {
        const a = Math.min(d.anchor, t), b = Math.max(d.anchor, t);
        // 框选过短时不改动终点，避免产生非法范围
        if (b - a >= E.MIN_CLIP) setRangeVisual(a, b);
      }
    });
    const finish = ev => {
      if (!S.drag) return;
      const d = S.drag; S.drag = null;
      try { cv.releasePointerCapture(ev.pointerId); } catch (_) { }
      if (d.type === 'new' && !d.moved) {
        S.start = d.snapshot[0]; S.end = d.snapshot[1];
        S.playhead = xToTime(relX(ev), cv.clientWidth);
        updateRangeUI(); drawAll();
        return; // 仅定位播放头
      }
      commitRange();
    };
    cv.addEventListener('pointerup', finish);
    cv.addEventListener('pointercancel', finish);
    cv.addEventListener('dblclick', ev => {
      if (!S.track) return;
      S.playhead = xToTime(relX(ev), cv.clientWidth);
      $('playClock').textContent = E.formatTime(S.playhead, true);
      S.playOffset = clamp(S.playhead - S.start, 0, S.clip ? S.clip.duration : 0);
      drawWave();
    });
    cv.addEventListener('wheel', ev => {
      if (!S.track) return;
      const dir = ev.deltaY < 0 ? 1 : -1;
      if (dir < 0 && S.zoomIdx === 0) return; // 已适应窗口，把滚动交还页面
      ev.preventDefault();
      setZoom(S.zoomIdx + dir, xToTime(relX(ev), cv.clientWidth));
    }, { passive: false });

    // 缩略图：点击定位 / 拖动可视窗口
    const ov = $('overviewCanvas');
    const ovX = ev => ev.clientX - ov.getBoundingClientRect().left;
    let ovDrag = null;
    ov.addEventListener('pointerdown', ev => {
      if (!S.track) return;
      ev.preventDefault(); ov.setPointerCapture(ev.pointerId);
      const x = ovX(ev), w = ov.clientWidth, d = S.track.duration;
      const vx = S.viewStart / d * w, vw = (S.viewEnd - S.viewStart) / d * w;
      const inside = x >= vx && x <= vx + vw;
      ovDrag = { inside, offset: inside ? x - vx : vw / 2 };
      if (!inside) panTo(x / w * d);
      else drawAll();
    });
    ov.addEventListener('pointermove', ev => {
      if (!ovDrag || !S.track) return;
      const w = ov.clientWidth, d = S.track.duration;
      panTo((ovX(ev) - ovDrag.offset + (S.viewEnd - S.viewStart) / d * w / 2) / w * d);
    });
    const ovEnd = ev => { if (ovDrag) { ovDrag = null; try { ov.releasePointerCapture(ev.pointerId); } catch (_) { } } };
    ov.addEventListener('pointerup', ovEnd);
    ov.addEventListener('pointercancel', ovEnd);

    // 手机上系统手势 / 来电可能中断触摸序列，兜底清理拖拽状态
    document.addEventListener('pointercancel', () => { S.drag = null; ovDrag = null; }, true);
  }

  // ───────────────────────── 侧栏信息 ─────────────────────────
  function updateInfo() {
    updateCollapseSummaries();
    const body = $('infoBody');
    if (!S.track) { body.innerHTML = '<div><dt>状态</dt><dd>尚未导入</dd></div>'; return; }
    const t = S.track, i = S.info;
    const rows = [
      ['文件名', i.name],
      ['格式', i.label],
      ['总时长', E.formatTime(t.duration, true)],
      ['采样率', (t.sampleRate / 1000).toFixed(1) + ' kHz'],
      ['声道', t.numberOfChannels === 1 ? '单声道' : '立体声'],
      ['文件大小', humanSize(S.file.size)],
      ['剪切范围', E.formatTime(S.start, true).slice(0, 8) + ' → ' + E.formatTime(S.end, true).slice(0, 8)],
      ['片段时长', E.formatTime(S.end - S.start, true)],
      ['增强模式', String(E.activeModes(S.settings).length) + ' 项启用']
    ];
    body.innerHTML = rows.map(r => `<div><dt>${r[0]}</dt><dd title="${String(r[1]).replace(/"/g, '&quot;')}">${r[1]}</dd></div>`).join('');
  }

  // ───────────────────────── 导入 ─────────────────────────
  async function handleFile(file) {
    if (!file) return;
    notice($('importNotice'), 'info', '正在读取并解码「' + file.name + '」…');
    log('info', '导入：' + file.name + '（' + humanSize(file.size) + '）');
    try {
      // 复用同一个 AudioContext：iOS 对同时存在的上下文数量有限制
      const out = await E.decodeFile(file, null, { audioContext: ensureCtx() });
      // 重置状态
      stopSource(false);
      if (S.downloadUrl) { URL.revokeObjectURL(S.downloadUrl); S.downloadUrl = null; }
      S.sharedFile = null;
      $('shareBtn').hidden = true;
      $('downloadRow').hidden = true;
      S.lastBlob = null; S.lastName = '';
      S.file = file; S.info = out.info; S.track = out.track;
      S.start = 0; S.end = out.track.duration; S.playhead = 0; S.playOffset = 0;
      S.zoomIdx = 0; S.viewStart = 0; S.viewEnd = out.track.duration;
      S.enhancedTrack = null; S.bufferB = null; S.builtSignature = null;
      S.ab = 'A'; updateABButtons();
      $('zoomLabel').textContent = '1×';

      S.peaks = E.computePeaks(S.track, 8000);
      S.clip = E.sliceTrack(S.track, 0, S.track.duration);
      S.bufferA = makeBuffer(S.clip);

      $('fileBar').hidden = false;
      $('fileName').textContent = out.info.name;
      $('fileMeta').textContent = out.info.label + ' · ' + E.formatTime(S.track.duration, true) +
        ' · ' + (S.track.sampleRate / 1000).toFixed(1) + ' kHz · ' + humanSize(file.size);
      const base = file.name.replace(/\.[^.]+$/, '');
      $('nameInput').value = E.safeFileName(base) + '_剪辑';

      enableCards(true);
      updateRangeUI(); updateInfo(); updateProcessHint(); refreshStatus(); drawAll();
      notice($('importNotice'), out.info.warning ? 'warn' : 'success',
        out.info.warning || '导入成功：' + out.info.label + '，时长 ' + E.formatTime(S.track.duration, true) +
        '。原文件不会被修改。');
      if (out.info.warning) toast('warn', out.info.warning);
      if (out.downmixed) log('warn', '多声道音频已自动下混为立体声');
      log('ok', '解码完成 · ' + E.formatTime(S.track.duration, true) + ' · ' + S.track.numberOfChannels + ' 声道');
      clearTimeout(S.regenTimer);
      S.regenTimer = setTimeout(() => buildEnhanced().catch(() => { }), 120);
    } catch (e) {
      const msg = e && e.message ? e.message : '未知错误';
      notice($('importNotice'), 'error', msg);
      toast('error', msg);
      log('err', msg);
    }
  }

  function removeFile() {
    stopSource(false);
    S.file = null; S.info = null; S.track = null; S.peaks = null; S.clip = null;
    S.bufferA = null; S.bufferB = null; S.enhancedTrack = null; S.builtSignature = null;
    S.start = 0; S.end = 0; S.playhead = 0; S.viewStart = 0; S.viewEnd = 0;
    S.ab = 'A'; updateABButtons();
    if (S.downloadUrl) { URL.revokeObjectURL(S.downloadUrl); S.downloadUrl = null; }
    S.sharedFile = null;
    $('shareBtn').hidden = true;
    $('downloadRow').hidden = true;
    S.lastBlob = null; S.lastName = '';
    $('fileBar').hidden = true;
    $('fileInput').value = '';
    $('playClock').textContent = '00:00.000';
    $('clipDuration').textContent = '00:00.000';
    $('startInput').value = '00:00.000'; $('endInput').value = '00:00.000';
    enableCards(false);
    notice($('importNotice'), '');
    notice($('rangeNotice'), '');
    notice($('compareNotice'), '');
    notice($('exportNotice'), '');
    updateInfo(); refreshStatus(); drawAll();
    progress('process', null); progress('export', null);
    log('info', '已移除文件');
  }

  // ───────────────────────── 导出 ─────────────────────────
  function checkFormatUI() {
    const fmt = $('formatSelect').value;
    $('bitrateRow').style.display = fmt === 'mp3' ? '' : 'none';
    if (fmt === 'm4a') {
      if (!E.supportsM4aExport()) {
        notice($('exportNotice'), 'warn', '当前浏览器不支持 M4A/AAC 录制导出，请改用 MP3 或 WAV。');
      } else {
        const d = S.clip ? S.clip.duration : 0;
        notice($('exportNotice'), 'info',
          'M4A 导出采用浏览器实时录制，需要约 ' + E.formatTime(d) + '（与片段等长），期间请保持页面在前台。追求速度建议用 MP3。');
      }
    } else notice($('exportNotice'), '');
  }

  // ───────── Android 原生保存（浏览器 / PWA 不进入这条路径） ─────────
  // WebView 里 <a download> 与 Web Share 都不可靠，改为分块把字节交给
  // NativeBridge 写入私有缓存，再由系统「保存到」对话框写到用户选的目录。
  async function blobArrayBuffer(blob) {
    if (blob.arrayBuffer) return await blob.arrayBuffer();
    return await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(new Error('读取导出数据失败'));
      fr.readAsArrayBuffer(blob);
    });
  }

  async function nativeSave(blob, name) {
    const B = window.AudioForge;
    if (!B) { toast('error', '原生保存通道不可用，请重新打开应用。'); return; }
    if (!B.beginSave(name)) { toast('error', '无法开始保存，请检查手机剩余存储空间。'); return; }
    try {
      const bytes = new Uint8Array(await blobArrayBuffer(blob));
      const CH = 192 * 1024;   // 每块 192KB → base64 约 256KB，避免一次性占用几十 MB 内存
      for (let i = 0; i < bytes.length; i += CH) {
        const sub = bytes.subarray(i, Math.min(i + CH, bytes.length));
        let bin = '';
        for (let j = 0; j < sub.length; j += 8192) {
          bin += String.fromCharCode.apply(null, sub.subarray(j, Math.min(j + 8192, sub.length)));
        }
        if (!B.appendSave(btoa(bin))) throw new Error('写入数据分块失败');
      }
      if (!B.endSave()) throw new Error('无法打开保存对话框');
      log('ok', '已调起系统「保存到」对话框 · ' + name);
      toast('info', '在弹窗里选择保存位置即可存到手机');
    } catch (e) {
      try { B.abortSave(); } catch (_) { }
      const msg = e && e.message ? e.message : '未知错误';
      toast('error', '保存失败：' + msg);
      log('err', '原生保存失败：' + msg);
    }
  }

  async function handleExport() {
    if (S.exporting) return;
    if (!S.track || !S.clip) { toast('error', '请先导入音频并选择剪切范围。'); return; }
    const v = E.validateRange(S.track, S.start, S.end);
    if (!v.ok) { notice($('rangeNotice'), 'error', v.message); toast('error', v.message); return; }
    const fmt = $('formatSelect').value;
    if (fmt === 'm4a' && !E.supportsM4aExport()) {
      toast('error', '当前浏览器不支持 M4A/AAC 导出，请改用 MP3 或 WAV。'); return;
    }
    S.exporting = true;
    const btn = $('exportBtn');
    btn.disabled = true; btn.textContent = '正在导出…';
    notice($('exportNotice'), '');
    progress('export', 0);
    $('exportSize').textContent = '';
    log('info', '开始导出 · ' + fmt.toUpperCase());
    try {
      await buildEnhanced();
      if (fmt === 'm4a') resumeCtx();
      const target = S.enhancedTrack || S.clip;
      const res = await E.exportBytes(target, fmt, {
        kbps: +$('bitrateSelect').value,
        audioContext: ensureCtx()
      }, p => progress('export', fmt === 'm4a' ? p : 0.15 + p * 0.85));
      const blob = new Blob([res.bytes], { type: res.mime });
      const name = E.safeFileName($('nameInput').value || '音频片段') + '.' + res.ext;
      S.lastBlob = blob;
      S.lastName = name;
      if (S.downloadUrl) URL.revokeObjectURL(S.downloadUrl);
      const url = URL.createObjectURL(blob);
      S.downloadUrl = url;

      // 宿主模式（桌面工作台 / 合并版安卓 App）：把导出结果交给宿主写到指定目录。
      // hook 返回 { handled:true } 时不再触发浏览器下载，避免同一次导出存成两份。
      let hostSave = null;
      if (S.exportHook) {
        try { hostSave = await S.exportHook(blob, name); }
        catch (e) { hostSave = { handled: false, error: (e && e.message) || '宿主保存失败' }; }
      }
      S.hostSaveInfo = hostSave;
      const hostHandled = !!(hostSave && hostSave.handled);

      // 手机端优先用系统分享面板保存（iOS PWA 里 <a download> 常只会预览）。
      // share() 必须在新的用户手势里调用，所以这里只准备文件，由用户点按钮触发。
      // Android APK 里改走原生 SAF 保存，Web Share 与 <a download> 都不可用。
      let fileObj = null;
      if (!NATIVE && !hostHandled) {
        try { fileObj = new File([blob], name, { type: res.mime }); } catch (_) { }
      }
      const canShare = !!(fileObj && navigator.share && navigator.canShare && navigator.canShare({ files: [fileObj] }));
      S.sharedFile = canShare ? fileObj : null;
      $('shareBtn').hidden = !canShare;
      const iOSPrefersShare = IS_IOS && canShare;

      if (!NATIVE && !iOSPrefersShare && !hostHandled) {
        const a = document.createElement('a');
        a.href = url; a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
      }
      $('exportSize').textContent = humanSize(blob.size);
      $('downloadRow').hidden = false;
      if (NATIVE) {
        $('downloadLink').href = '#';
        $('downloadLink').removeAttribute('download');
        $('downloadLink').textContent = '保存到手机…';
      } else if (hostHandled || (hostSave && hostSave.error)) {
        $('downloadLink').href = '#';
        $('downloadLink').removeAttribute('download');
        $('downloadLink').textContent = '重新保存到目录…';
      } else {
        $('downloadLink').href = url;
        $('downloadLink').download = name;
        $('downloadLink').textContent = '下载到浏览器';
      }
      $('downloadHint').textContent = NATIVE
        ? '点上方按钮 → 在弹窗里选「下载 / 音乐」等目录 · ' + humanSize(blob.size) + ' · 原文件保留不变'
        : (hostHandled
          ? '已保存到 ' + (hostSave.path || '默认目录') + ' · ' + humanSize(blob.size) + ' · 原文件保留不变'
          : (hostSave && hostSave.error
            ? '自动保存失败：' + hostSave.error + ' · 可点下方按钮重试'
            : (iOSPrefersShare
              ? '点「保存到文件 / 分享」→ 选「存储到文件」即可存进「文件」App · ' + humanSize(blob.size)
              : '已生成 ' + humanSize(blob.size) + ' · 原文件保留不变')));
      notice($('exportNotice'), hostSave && hostSave.error ? 'warn' : 'success',
        '导出成功：' + name + '（' + humanSize(blob.size) + '）\n' +
        '内容 = 选中片段 ' + E.formatTime(S.start, true) + ' → ' + E.formatTime(S.end, true) +
        ' + ' + (anyModeOn() ? E.activeModes(S.settings).length + ' 项增强' : '无增强') + '。原文件未被修改。' +
        (hostHandled ? '\n已保存到：' + (hostSave.path || '默认目录')
          : (hostSave && hostSave.error ? '\n自动保存失败：' + hostSave.error + '，可点下方按钮重试。'
            : (NATIVE ? '\n请点下方「保存到手机…」把文件存到本机。'
              : (iOSPrefersShare ? '\n请点下方「保存到文件 / 分享」把文件存到手机。' : '')))));
      toast(hostSave && hostSave.error ? 'warn' : 'success',
        NATIVE ? '导出完成，点「保存到手机…」存到本机'
          : (hostHandled ? '已保存到 ' + (hostSave.path || '默认目录') : '已导出 ' + name));
      log('ok', '导出完成 · ' + name + ' · ' + humanSize(blob.size));
      progress('export', 1);
      setTimeout(() => progress('export', null), 900);
    } catch (e) {
      const msg = e && e.message ? e.message : '未知错误';
      notice($('exportNotice'), 'error', msg);
      toast('error', msg);
      log('err', msg);
      progress('export', null);
    } finally {
      S.exporting = false;
      btn.disabled = false; btn.textContent = '导出音频文件';
    }
  }

  // ───────────────────────── 事件绑定 ─────────────────────────
  function bindEvents() {
    const dz = $('dropzone'), fi = $('fileInput');
    dz.addEventListener('click', () => fi.click());
    dz.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); fi.click(); } });
    fi.addEventListener('change', () => { if (fi.files && fi.files[0]) handleFile(fi.files[0]); });
    ['dragenter', 'dragover'].forEach(t => dz.addEventListener(t, ev => { ev.preventDefault(); dz.classList.add('is-dragover'); }));
    ['dragleave', 'drop'].forEach(t => dz.addEventListener(t, ev => { ev.preventDefault(); dz.classList.remove('is-dragover'); }));
    dz.addEventListener('drop', ev => {
      const f = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
      if (f) handleFile(f);
    });
    window.addEventListener('dragover', ev => ev.preventDefault());
    window.addEventListener('drop', ev => ev.preventDefault());
    $('removeFileBtn').addEventListener('click', removeFile);

    $('startInput').addEventListener('change', applyTypedRange);
    $('endInput').addEventListener('change', applyTypedRange);
    ['startInput', 'endInput'].forEach(id => $(id).addEventListener('keydown', ev => {
      if (ev.key === 'Enter') { ev.preventDefault(); ev.target.blur(); }
    }));
    document.querySelectorAll('[data-nudge]').forEach(b => b.addEventListener('click', () => {
      if (!S.track) return;
      const parts = b.dataset.nudge.split(':');
      const key = parts[0], delta = parseFloat(parts[1]);
      const d = S.track.duration;
      const rms = v => Math.round(v * 1000) / 1000; // 统一到毫秒，避免 1.5-0.1=1.399…
      let s = S.start, e = S.end;
      if (key === 'start') s = rms(clamp(s + delta, 0, e - E.MIN_CLIP));
      else e = rms(clamp(e + delta, s + E.MIN_CLIP, d));
      const v = E.validateRange(S.track, s, e);
      if (!v.ok) { toast('warn', v.message); return; }
      S.start = v.start; S.end = v.end;
      updateRangeUI(); commitRange();
    }));

    $('zoomInBtn').addEventListener('click', () => setZoom(S.zoomIdx + 1, S.playhead || (S.start + S.end) / 2));
    $('zoomOutBtn').addEventListener('click', () => setZoom(S.zoomIdx - 1));
    $('zoomFitBtn').addEventListener('click', () => setZoom(0));

    $('setStartBtn').addEventListener('click', () => {
      if (!S.track) return;
      if (S.playhead >= S.end - E.MIN_CLIP) { toast('warn', '起点必须早于终点，请先移动播放头。'); return; }
      S.start = S.playhead; updateRangeUI(); commitRange();
    });
    $('setEndBtn').addEventListener('click', () => {
      if (!S.track) return;
      if (S.playhead <= S.start + E.MIN_CLIP) { toast('warn', '终点必须晚于起点，请先移动播放头。'); return; }
      S.end = S.playhead; updateRangeUI(); commitRange();
    });
    $('selectAllBtn').addEventListener('click', () => {
      if (!S.track) return;
      S.start = 0; S.end = S.track.duration; updateRangeUI(); setZoom(0); commitRange();
    });
    $('playOriginalBtn').addEventListener('click', togglePlay);
    $('stopBtn').addEventListener('click', () => stopSource(false));

    document.querySelectorAll('[data-preset]').forEach(b => b.addEventListener('click', () => applyPreset(b.dataset.preset)));
    document.querySelectorAll('#abSwitch button').forEach(b => b.addEventListener('click', () => switchAB(b.dataset.ab)));
    $('abPlayBtn').addEventListener('click', () => playFrom(S.playOffset, S.ab));
    $('previewBtn').addEventListener('click', () => {
      if (!S.clip) { toast('warn', '请先导入音频。'); return; }
      S.builtSignature = null;
      buildEnhanced().then(() => toast('success', '处理后试听已更新，可切换 B 对比')).catch(() => { });
    });

    $('formatSelect').addEventListener('change', checkFormatUI);
    $('exportBtn').addEventListener('click', handleExport);
    $('downloadLink').addEventListener('click', async ev => {
      if (S.exportHook && !NATIVE) {             // 宿主模式：重新保存到指定目录
        ev.preventDefault();
        if (!S.lastBlob) { toast('warn', '请先导出一次音频。'); return; }
        try {
          const r = await S.exportHook(S.lastBlob, S.lastName);
          if (r && r.handled) toast('success', '已保存到 ' + (r.path || '默认目录'));
          else toast('error', '保存失败：' + ((r && r.error) || '未知错误'));
        } catch (e) { toast('error', '保存失败：' + ((e && e.message) || '未知错误')); }
        return;
      }
      if (!NATIVE) return;                       // 浏览器版保持原生 <a download>
      ev.preventDefault();
      if (!S.lastBlob) { toast('warn', '请先导出一次音频。'); return; }
      nativeSave(S.lastBlob, S.lastName);
    });
    $('shareBtn').addEventListener('click', async () => {
      if (!S.sharedFile) { toast('warn', '请先导出一次音频。'); return; }
      try {
        await navigator.share({ files: [S.sharedFile], title: '音剪 · 剪辑片段', text: S.sharedFile.name });
        log('ok', '已调起系统保存 / 分享');
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        toast('error', '保存 / 分享失败：' + ((e && e.message) || '未知错误') + '。请改用「下载到浏览器」。');
        log('err', '分享失败：' + ((e && e.message) || '未知错误'));
      }
    });
    $('clearLogBtn').addEventListener('click', () => { $('logBody').innerHTML = '<div class="log-line muted">日志已清空</div>'; });

    const modal = $('helpModal');
    $('helpBtn').addEventListener('click', () => { modal.hidden = false; });
    $('closeHelpBtn').addEventListener('click', () => { modal.hidden = true; });
    modal.addEventListener('click', ev => { if (ev.target === modal) modal.hidden = true; });

    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape') { modal.hidden = true; return; }
      if (modal.hidden === false) return;
      const tag = (ev.target && ev.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
      // 折叠标题自己处理回车/空格，别让全局空格快捷键顺带触发播放
      if (ev.target && ev.target.closest && ev.target.closest('.card-head-toggle')) return;
      if (ev.code === 'Space') { ev.preventDefault(); togglePlay(); }
      else if (ev.key === 's' || ev.key === 'S') $('setStartBtn').click();
      else if (ev.key === 'e' || ev.key === 'E') $('setEndBtn').click();
      else if (ev.key === 'b' || ev.key === 'B') switchAB(S.ab === 'A' ? 'B' : 'A');
    });

    window.addEventListener('resize', () => drawAll());
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => drawAll());
      ro.observe($('waveFrame'));
      ro.observe($('overviewCanvas').parentElement);
    }
  }

  // ───────────────────────── PWA / 离线 ─────────────────────────
  function initPWA() {
    const badge = $('netBadge');
    const updateNet = () => {
      badge.hidden = false;
      badge.className = 'net-badge' + (navigator.onLine ? '' : ' is-offline');
      badge.innerHTML = '<span class="dot"></span>' +
        (NATIVE ? '无网络权限 · 完全离线' : (navigator.onLine ? '离线可用' : '已离线 · 正常使用'));
    };
    updateNet();
    window.addEventListener('online', updateNet);
    window.addEventListener('offline', updateNet);

    let deferred = null;
    const installBtn = $('installBtn');
    window.addEventListener('beforeinstallprompt', e => {
      e.preventDefault(); deferred = e; installBtn.hidden = false;
    });
    installBtn.addEventListener('click', async () => {
      if (!deferred) return;
      deferred.prompt();
      try { await deferred.userChoice; } catch (_) { }
      deferred = null; installBtn.hidden = true;
    });
    window.addEventListener('appinstalled', () => {
      installBtn.hidden = true;
      toast('success', '已添加到主屏幕，之后可完全离线使用');
    });

    // Service Worker 只在安全上下文可用；file:// 单文件版本本身就已离线
    const secure = location.protocol === 'https:' ||
      /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
    if ('serviceWorker' in navigator && secure) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').then(reg => {
          log('ok', '离线缓存已启用（断网可用）');
          reg.addEventListener('updatefound', () => {
            const nw = reg.installing;
            if (!nw) return;
            nw.addEventListener('statechange', () => {
              if (nw.state === 'installed' && navigator.serviceWorker.controller) {
                toast('info', '发现新版本，下次打开时自动更新');
              }
            });
          });
        }).catch(e => log('warn', '离线缓存未启用：' + ((e && e.message) || '未知原因')));
      });
    } else if (location.protocol === 'file:') {
      log('ok', '单文件本地模式：已完全离线');
    } else {
      log('warn', '当前地址不是 HTTPS / localhost，PWA 离线缓存不可用');
    }
    if (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) {
      log('ok', '已从主屏幕启动（独立窗口）');
    }
  }

  // ───── 宿主接入 API ─────
  // 独立版 / PWA / 原 AudioForge.apk 不会调用下面任何方法，行为与以前完全一致。
  // 宿主（桌面工作台、合并版安卓 App）通过 js/host-bridge.js 使用这个受控接口。
  window.AudioForgeAPI = {
    importBytes(name, bytes, mime) {
      let f;
      try { f = new File([bytes], name, { type: mime || '' }); }
      catch (_) {
        f = new Blob([bytes], { type: mime || '' });
        try { f.name = name; } catch (__) { Object.defineProperty(f, 'name', { value: name }); }
      }
      return handleFile(f);
    },
    importFile(file) { return handleFile(file); },
    getLastExport() { return S.lastBlob ? { blob: S.lastBlob, name: S.lastName } : null; },
    setExportHook(fn) { S.exportHook = typeof fn === 'function' ? fn : null; },
    hasFile() { return !!S.track; },
    state() {
      return {
        file: (S.info && S.info.name) || '',
        start: S.start, end: S.end,
        modes: E.activeModes(S.settings).length,
        exporting: S.exporting
      };
    }
  };

  // ───────────────────────── 启动 ─────────────────────────
  function init() {
    if (!E) {
      document.body.innerHTML = '<div style="padding:40px;font-family:system-ui;color:#912018">音频引擎加载失败：请确认 js/audio-engine.js 存在，并重新打开本页。</div>';
      return;
    }
    buildModeCards();
    bindEvents();
    bindWaveInteraction();
    bindAudioUnlock();
    initPWA();
    updatePresetChips();
    refreshStatus();
    updateInfo();
    bindCollapse();
    drawRuler();

    const m4aOption = document.querySelector('#formatSelect option[value="m4a"]');
    if (!E.supportsM4aExport()) {
      m4aOption.disabled = true;
      m4aOption.textContent = 'M4A · AAC（当前浏览器不支持）';
    } else {
      m4aOption.textContent = 'M4A · AAC（实时录制）';
    }
    checkFormatUI();
    log('info', '音剪 AudioForge 已就绪');
    if (location.protocol === 'file:') log('info', '本地文件模式运行');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
