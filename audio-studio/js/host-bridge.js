/*!
 * host-bridge.js — 让音剪 AudioForge 嵌入其他应用时的接入层
 *
 * 独立版 / PWA / 原 AudioForge.apk 不会注入下面两个对象，本文件直接退出，
 * 页面行为与以前完全一致。宿主有两种：
 *
 *  ① 桌面工作台（本地 127.0.0.1 服务）：window.__AF_DESKTOP__
 *       GET  audioUrl   → 音频字节，响应头 X-AF-Name / X-AF-Mime
 *       GET  pendingUrl → { token, name, size }，token 变化表示提取器产出了新音频
 *       POST exportUrl  → 请求头 X-AF-Name，body 为导出字节；返回 { ok, path, error }
 *
 *  ② 合并版安卓 App（Java JavascriptInterface）：
 *       window.AudioForgeSource.getMeta() / getChunk(i) / goBack() / notify(msg)
 *       window.AudioForgeSink.beginSave(name) / appendSave(b64) / endSave() / abortSave()
 *
 * 两端都通过 app.js 暴露的 window.AudioForgeAPI 完成「自动载入」和「导出回存」。
 */
(function () {
  'use strict';
  const SRC = window.AudioForgeSource || null;   // 安卓：待编辑音频来源
  const SINK = window.AudioForgeSink || null;    // 安卓：导出保存通道
  const DESKTOP = window.__AF_DESKTOP__ || null; // 桌面：本地服务端点
  if (!SRC && !DESKTOP) return;
  const API = window.AudioForgeAPI;
  if (!API) { console.warn('[AFHost] AudioForgeAPI 未就绪'); return; }

  const KIND = SRC ? 'android' : 'desktop';
  let busy = false, lastToken = '', loadedToken = '', pendingInfo = null;

  // ───────────────────────── 工具 ─────────────────────────
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function bytesToB64(bytes) {
    let bin = '';
    for (let j = 0; j < bytes.length; j += 8192) {
      bin += String.fromCharCode.apply(null, bytes.subarray(j, Math.min(j + 8192, bytes.length)));
    }
    return btoa(bin);
  }
  async function blobBytes(blob) {
    if (blob.arrayBuffer) return new Uint8Array(await blob.arrayBuffer());
    return await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(new Uint8Array(fr.result));
      fr.onerror = () => reject(new Error('读取导出数据失败'));
      fr.readAsArrayBuffer(blob);
    });
  }
  function safeName(s, fallback) {
    try { return decodeURIComponent(s || '') || fallback; }
    catch (_) { return s || fallback; }
  }

  // ───────────────────────── 载入音频 ─────────────────────────
  async function loadFromAndroid() {
    if (!SRC || typeof SRC.getMeta !== 'function') return null;
    const raw = SRC.getMeta();
    if (!raw) return null;
    const meta = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!meta || !meta.chunks || !meta.size) return null;
    const all = new Uint8Array(meta.size);
    let off = 0;
    for (let i = 0; i < meta.chunks; i++) {
      const b64 = SRC.getChunk(i);
      if (typeof b64 !== 'string' || !b64) throw new Error('读取音频分块失败（第 ' + (i + 1) + ' 块）');
      const part = b64ToBytes(b64);
      all.set(part, off); off += part.length;
      if ((i & 7) === 7) await new Promise(r => setTimeout(r, 0));
    }
    return { name: meta.name || '提取音频.mp3', mime: meta.mime || '', bytes: all, token: meta.token || '' };
  }

  async function loadFromDesktop() {
    const r = await fetch(DESKTOP.audioUrl, { cache: 'no-store' });
    if (r.status === 204 || r.status === 404) return null;
    if (!r.ok) throw new Error('读取音频失败：HTTP ' + r.status);
    const name = safeName(r.headers.get('X-AF-Name'), '提取音频.mp3');
    const mime = r.headers.get('X-AF-Mime') || '';
    const token = r.headers.get('X-AF-Token') || '';
    return { name, mime, bytes: new Uint8Array(await r.arrayBuffer()), token };
  }

  async function pollPending() {
    if (!DESKTOP || !DESKTOP.pendingUrl) return;
    try {
      const r = await fetch(DESKTOP.pendingUrl, { cache: 'no-store' });
      if (!r.ok) return;
      const j = await r.json();
      const token = String(j.token || '');
      if (!token || token === lastToken) return;
      lastToken = token;
      if (token === loadedToken) return;
      pendingInfo = j;
      showPending(j.name || '新音频', j.size || 0);
    } catch (_) { /* 本地服务暂时不可用，下一轮再试 */ }
  }

  async function doLoad(force) {
    if (busy) return;
    busy = true;
    try {
      const f = KIND === 'android' ? await loadFromAndroid() : await loadFromDesktop();
      if (!f || !f.bytes || !f.bytes.length) {
        if (force) setBar('暂时没有可载入的音频');
        return;
      }
      loadedToken = f.token || '';
      if (f.token) lastToken = f.token;
      hidePending();
      await API.importBytes(f.name, f.bytes, f.mime);
      setBar('已载入 «' + f.name + '» · 来自' +
        (KIND === 'android' ? '音频提取器' : '短视频提取器') + ' · 可直接剪辑 / 调节音质');
      if (SRC && typeof SRC.notify === 'function') {
        try { SRC.notify('loaded:' + f.name); } catch (_) { }
      }
    } catch (e) {
      setBar('自动载入失败：' + ((e && e.message) || '未知错误'), true);
      console.warn('[AFHost] load failed', e);
    } finally { busy = false; }
  }

  // ───────────────────────── 导出回存 ─────────────────────────
  function desktopHook() {
    return async function (blob, name) {
      try {
        const r = await fetch(DESKTOP.exportUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-AF-Name': encodeURIComponent(name)
          },
          body: blob
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.ok) return { handled: false, error: j.error || ('HTTP ' + r.status) };
        return { handled: true, path: j.path || '提取目录' };
      } catch (e) {
        return { handled: false, error: (e && e.message) || '无法连接本地服务' };
      }
    };
  }

  function androidHook() {
    return async function (blob, name) {
      if (!SINK || typeof SINK.beginSave !== 'function') {
        return { handled: false, error: '保存通道不可用' };
      }
      if (!SINK.beginSave(name)) return { handled: false, error: '无法开始保存，请检查存储空间' };
      try {
        const bytes = await blobBytes(blob);
        const CH = 192 * 1024;
        for (let i = 0; i < bytes.length; i += CH) {
          if (!SINK.appendSave(bytesToB64(bytes.subarray(i, Math.min(i + CH, bytes.length))))) {
            throw new Error('写入数据分块失败');
          }
        }
        if (!SINK.endSave()) throw new Error('无法打开保存对话框');
        return { handled: true, path: '系统「保存到」对话框' };
      } catch (e) {
        try { SINK.abortSave(); } catch (_) { }
        return { handled: false, error: (e && e.message) || '未知错误' };
      }
    };
  }

  // ───────────────────────── 顶部联动状态条 ─────────────────────────
  let bar = null, label = null, pending = null;
  function buildBar() {
    const shell = document.querySelector('.app-shell');
    if (!shell) return;
    bar = document.createElement('div');
    bar.id = 'afHostBar';
    bar.setAttribute('style', [
      'display:flex', 'align-items:center', 'gap:10px', 'flex-wrap:wrap',
      'background:#eef2ff', 'border:1px solid #c7d2fe', 'color:#3730a3',
      'border-radius:12px', 'padding:9px 12px', 'margin-bottom:14px',
      'font-size:13px', 'line-height:1.5'
    ].join(';'));
    const icon = document.createElement('span');
    icon.textContent = '⇄';
    icon.setAttribute('style', 'font-size:17px;font-weight:700;flex:none');
    label = document.createElement('span');
    label.setAttribute('style', 'flex:1 1 180px;min-width:0');
    label.textContent = KIND === 'android' ? '已连接音频提取器' : '已连接短视频提取器工作台';
    bar.appendChild(icon); bar.appendChild(label);

    const reload = document.createElement('button');
    reload.type = 'button';
    reload.textContent = '载入提取的音频';
    reload.setAttribute('style', [
      'flex:none', 'background:#fff', 'color:#4338ca', 'border:1px solid #c7d2fe',
      'border-radius:8px', 'padding:6px 11px', 'font-size:12px',
      'font-weight:600', 'cursor:pointer', 'min-height:34px'
    ].join(';'));
    reload.addEventListener('click', () => doLoad(true));
    bar.appendChild(reload);

    if (KIND === 'android' && SRC && typeof SRC.goBack === 'function') {
      const back = document.createElement('button');
      back.type = 'button';
      back.textContent = '返回提取器';
      back.setAttribute('style', [
        'flex:none', 'background:#fff', 'color:#4338ca', 'border:1px solid #c7d2fe',
        'border-radius:8px', 'padding:6px 11px', 'font-size:12px',
        'font-weight:600', 'cursor:pointer', 'min-height:34px'
      ].join(';'));
      back.addEventListener('click', () => { try { SRC.goBack(); } catch (_) { } });
      bar.appendChild(back);
    }

    pending = document.createElement('button');
    pending.type = 'button';
    pending.hidden = true;
    pending.setAttribute('style', [
      'flex:1 1 100%', 'text-align:left', 'background:#fff7ed', 'color:#9a3412',
      'border:1px dashed #fdba74', 'border-radius:8px', 'padding:7px 10px',
      'font-size:12px', 'cursor:pointer', 'min-height:34px'
    ].join(';'));
    pending.addEventListener('click', () => doLoad(true));
    bar.appendChild(pending);

    shell.insertBefore(bar, shell.firstChild);
  }
  function setBar(text, isError) {
    if (!label) return;
    label.textContent = text;
    if (bar) bar.style.background = isError ? '#fef2f2' : '#eef2ff';
  }
  function showPending(name, size) {
    if (!pending) return;
    pending.hidden = false;
    pending.textContent = '● 检测到提取器新产出的音频 «' + name + '»' +
      (size ? '（' + (size / 1048576).toFixed(1) + ' MB）' : '') + ' · 点此载入剪辑（不会打断当前编辑）';
  }
  function hidePending() { if (pending) pending.hidden = true; }

  // ───────────────────────── 启动 ─────────────────────────
  function start() {
    buildBar();
    API.setExportHook(KIND === 'android' ? androidHook() : desktopHook());
    // 首次打开自动载入「刚提取出来的那个音频」——这就是合并的入口。
    // 轮询要等首次载入完成再开始，否则 loadedToken 还没设置会误报一次「新音频」。
    Promise.resolve(doLoad(false)).then(() => {
      if (KIND === 'desktop') {
        pollPending();
        setInterval(pollPending, 2000);
      }
    });
    window.AudioForgeHostInfo = { kind: KIND, reload: () => doLoad(true) };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
