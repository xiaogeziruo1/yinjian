/*!
 * build-workbench.js — 一键重建桌面工作台 exe
 *
 * 自动挑一个同时带 tkinter 与 PyInstaller 的 Python，调用 desktop-bridge/build.py。
 * 全程只用本机已有的解释器与依赖，不联网。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BUILD_PY = path.join(ROOT, 'desktop-bridge', 'build.py');
const OUT = path.join(ROOT, 'dist', 'AudioWorkbench.exe');

function probe(py) {
  if (!py) return false;
  try {
    // 注意别用 shell:true：Windows cmd 会把 -c 后面的 "import tkinter, PyInstaller" 拆成多个参数
    const r = cp.spawnSync(py, ['-c', 'import tkinter, PyInstaller'], {
      encoding: 'utf8', timeout: 20000, stdio: 'ignore'
    });
    return r.status === 0;
  } catch (_) { return false; }
}

function main() {
  const candidates = [
    process.env.AF_PYTHON,
    path.join(os.homedir(), '.workbuddy', 'binaries', 'python', 'envs', 'shutdown_tk', 'Scripts', 'python.exe'),
    path.join(os.homedir(), '.workbuddy', 'binaries', 'python', 'envs', 'default', 'Scripts', 'python.exe'),
    'python',
    'py'
  ].filter(Boolean);
  const py = candidates.find(probe);
  if (!py) {
    throw new Error('找不到同时带 tkinter 与 PyInstaller 的 Python。\n' +
      '可设置环境变量 AF_PYTHON 指向该解释器，例如：\n' +
      '  AF_PYTHON=C:/path/to/python.exe node tools/build-workbench.js');
  }
  console.log('使用 Python：' + py);
  const r = cp.spawnSync(py, [BUILD_PY], { cwd: ROOT, stdio: 'inherit', shell: false });
  if (r.status !== 0) throw new Error('打包失败，exit=' + r.status);
  if (!fs.existsSync(OUT)) throw new Error('未产出 exe：' + OUT);
  console.log('完成：' + OUT + '  (' + (fs.statSync(OUT).size / 1048576).toFixed(1) + ' MB)');
}

main();
