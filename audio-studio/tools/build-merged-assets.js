/*!
 * build-merged-assets.js — 生成「音频提取器合并版」APK 内置页面
 *
 * 从 AudioForge-offline.html 出发（已内联全部 CSS/JS/MP3 编码器），
 * 把帮助文案换成「从提取器进入」的说明，写入 android-merged 的 assets。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'AudioForge-offline.html');
const OUT = path.join(ROOT, 'android-merged', 'app', 'src', 'main', 'assets', 'AudioForge.html');

let html = fs.readFileSync(SRC, 'utf8');
const before = html.length;

html = html.replace(/<!-- 音剪 AudioForge · 自包含离线单文件版[\s\S]*?-->/,
  '<!-- 音剪 AudioForge · 音频提取器合并版内置页面（编辑功能纯本地，零网络请求） -->');
html = html.replace(/<h4>手机上怎么用<\/h4>/, '<h4>在音频提取器里</h4>');
html = html.replace(/<li><b>安装<\/b>：[\s\S]*?<\/li>/,
  '<li><b>从提取器进入</b>：在「音频提取器」里勾选并下载一条音频后，该条目会出现「剪辑音质」按钮，' +
  '点它就会自动载入刚保存的音频，不用再手动找文件。也可以在本页导入区选其他音频。</li>');
html = html.replace(/<li><b>离线<\/b>：[\s\S]*?<\/li>/,
  '<li><b>本地处理</b>：页面的解码、剪切、降噪与编码全部在手机本地完成，' +
  '<b>编辑页不会发起任何网络请求</b>；提取器抓网页时才需要联网。音频始终只在本机。</li>');
html = html.replace(/<h4>快捷键（电脑端）<\/h4>[\s\S]*?<p>[\s\S]*?<\/p>/,
  '<h4>操作提示</h4><p>点顶部「返回提取器」可回到列表；波形支持双指缩放、两端手柄拖动，' +
  '时间输入框下方有 ±0.1s / ±1s 微调按钮。导出后会自动弹出系统「保存到」对话框。</p>');
html = html.replace(/若当前浏览器不支持，该选项会自动禁用/g, '若当前设备的 WebView 不支持，该选项会自动禁用');

html = html.replace(/<li><b>保存结果<\/b>：[\s\S]*?<\/li>/,
  '<li><b>保存结果</b>：点「导出」后会直接弹出系统「保存到」对话框，选「下载 / 音乐」等目录即可；' +
  '可重复保存。剪辑结果是新文件，原来的音频保持不变。</li>');

for (const marker of ['AudioForgeAPI', 'AudioForgeSource', 'AudioForgeSink', '__AF_DESKTOP__', 'Mp3Encoder']) {
  if (!html.includes(marker)) throw new Error('内置页面缺少关键代码：' + marker);
}
if (/<script src=|<link rel="stylesheet"|rel="manifest"/.test(html)) {
  throw new Error('内置页面仍有外部资源引用');
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, html, 'utf8');
console.log('合并版 assets 页面：' + path.relative(ROOT, OUT));
console.log('  大小 ' + (Buffer.byteLength(html) / 1024).toFixed(1) + ' KB' +
  '（源 ' + (before / 1024).toFixed(1) + ' KB）· 零外部引用');
