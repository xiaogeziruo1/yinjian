/*!
 * 音剪 AudioForge — Service Worker
 * 预缓存全部程序资源，安装后断网也能完整使用（音频文件始终由用户在本机选择）。
 * 版本升级时改 CACHE 名即可让旧缓存自动清理。
 */
'use strict';
const CACHE = 'audioforge-v3';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './js/app.js',
  './js/host-bridge.js',
  './js/audio-engine.js',
  './vendor/lame.min.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => cache.addAll(ASSETS))
      .then(() => self.skipWaiting())
      .catch(err => {
        // 单个资源失败不应导致整个 SW 安装失败
        console.warn('[AudioForge] 部分资源预缓存失败：', err);
        return self.skipWaiting();
      })
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (_) { return; }
  if (url.origin !== self.location.origin) return; // 不碰任何外部请求

  // 页面导航：网络优先，断网时回落缓存的首页
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put('./index.html', copy)).catch(() => { });
        return res;
      }).catch(() => caches.match('./index.html').then(r => r || caches.match('./')))
    );
    return;
  }

  // 静态资源：缓存优先（这些文件不会变，版本化 CACHE 负责更新）
  event.respondWith(
    caches.match(req).then(hit => {
      if (hit) return hit;
      return fetch(req).then(res => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy)).catch(() => { });
        }
        return res;
      });
    })
  );
});
