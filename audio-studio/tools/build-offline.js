/* 生成自包含单文件离线版：node tools/build-offline.js
 * 把 CSS / JS / MP3 编码器全部内联进一个 HTML，可直接拷到手机用浏览器打开。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'AudioForge-offline.html');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

let html = read('index.html');
const css = read('styles.css');
const libs = ['vendor/lame.min.js', 'js/audio-engine.js', 'js/app.js', 'js/host-bridge.js'];

// 内联时避免脚本内容提前闭合 <script>
function safeInline(code) {
  return code.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
}

// 用函数式替换：内容里若出现 $& / $' 等，字符串替换会误当成占位符
const cssBlock = '<style>\n/* styles.css (inlined) */\n' + css + '\n</style>';
html = html.replace(/<link rel="stylesheet" href="styles\.css">/, () => cssBlock);

// file:// 下这些外链会 404，单文件版不需要
html = html.replace(/^\s*<link rel="manifest"[^>]*>\s*\n/m, '\n');
html = html.replace(/^\s*<link rel="apple-touch-icon"[^>]*>\s*\n/m, '\n');
html = html.replace(/^\s*<link rel="icon"[^>]*>\s*\n/m, '\n');

for (const lib of libs) {
  const tag = new RegExp('<script src="' + lib.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"><\\/script>');
  if (!tag.test(html)) throw new Error('未找到脚本引用：' + lib);
  const block = '<script>\n/* ' + lib + ' (inlined) */\n' + safeInline(read(lib)) + '\n</script>';
  html = html.replace(tag, () => block);
}

const leftovers = html.match(/<script src=[^>]*>|<link rel="stylesheet"[^>]*>/g) || [];
if (leftovers.length) {
  console.error('未内联的外部引用：', leftovers);
  throw new Error('仍有未内联的外部资源引用，构建中止');
}

const banner = '<!-- 音剪 AudioForge · 自包含离线单文件版。' +
  '无需服务器、无需联网；直接把这个文件传到手机用浏览器打开即可。' +
  '音频文件始终只在本机读取，不会被上传。 -->\n';
fs.writeFileSync(OUT, banner + html, 'utf8');
const kb = (fs.statSync(OUT).size / 1024).toFixed(1);
console.log('已生成：' + OUT + '  (' + kb + ' KB)');
console.log('内联资源：styles.css, ' + libs.join(', '));
