/**
 * 打包 WebView2 桌面版（系统自带 Edge WebView2 内核，无需随包携带 Chromium）：
 *  1) PyInstaller --onefile --windowed 把 desktop.py + 本地后端 + 前端静态资源打成单文件 exe
 *  2) 若本机有 makensis.exe，额外产出 NSIS 安装包（--no-nsis 可跳过）
 *
 * 依赖（Python 3.12）：py -3.12 -m pip install pyserial bleak pyinstaller pywebview
 * 运行：npm run dist:webview
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const distPath = join(root, 'dist-webview2');
const workPath = join(root, '.pyinstaller-webview2-work');
const exeName = `SerialStudio-WebView2-${version}.exe`;
const setupName = `SerialStudio-WebView2-Setup-${version}.exe`;
const withNsis = !process.argv.includes('--no-nsis');

if (process.platform !== 'win32') {
  console.error('WebView2 打包仅支持 Windows');
  process.exit(1);
}

execFileSync(process.execPath, [join(root, 'build.mjs')], { cwd: root, stdio: 'inherit' });

const pythonCandidates = [['py', ['-3.12']], ['py', ['-3']], ['python', []]];
let pyCmd = null;
for (const [cmd, prefix] of pythonCandidates) {
  try {
    execFileSync(cmd, [...prefix, '-c', 'import serial, bleak, PyInstaller, webview, clr'], {
      cwd: root,
      stdio: 'ignore',
    });
    pyCmd = [cmd, prefix];
    break;
  } catch {
    // 尝试下一个解释器
  }
}

if (!pyCmd) {
  console.error('未找到同时安装 pyserial、bleak、pyinstaller、pywebview 的 Python，请先执行：py -3.12 -m pip install pyserial bleak pyinstaller pywebview');
  process.exit(1);
}

mkdirSync(distPath, { recursive: true });
const args = [
  ...pyCmd[1],
  '-m', 'PyInstaller',
  '--noconfirm',
  '--clean',
  '--onefile',
  '--windowed',
  '--name', `SerialStudio-WebView2-${version}`,
  '--icon', join(root, 'build', 'icon.ico'),
  '--distpath', distPath,
  '--workpath', workPath,
  '--specpath', workPath,
  '--add-data', `${join(root, 'index.html')};.`,
  '--add-data', `${join(root, 'styles.css')};.`,
  '--add-data', `${join(root, 'js')};js`,
  '--add-data', `${join(root, 'build', 'icon.ico')};.`,
  '--collect-submodules', 'serial',
  '--collect-submodules', 'bleak',
  '--collect-submodules', 'winrt',
  '--hidden-import', 'clr',
  '--hidden-import', 'webview.platforms.winforms',
  '--hidden-import', 'webview.platforms.edgechromium',
  'desktop.py',
];

console.log(`PyInstaller: ${pyCmd[0]} ${args.join(' ')}`);
execFileSync(pyCmd[0], args, { cwd: root, stdio: 'inherit' });

const portableExe = join(distPath, exeName);
if (!existsSync(portableExe)) {
  console.error(`PyInstaller 未产出预期文件: ${portableExe}`);
  process.exit(1);
}
console.log(`单文件 exe 打包完成: ${portableExe}`);

function findMakensis() {
  if (process.env.MAKENSIS && existsSync(process.env.MAKENSIS)) return process.env.MAKENSIS;
  try {
    const out = execFileSync('where.exe', ['makensis.exe'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().split(/\r?\n/)[0];
    if (out && existsSync(out)) return out;
  } catch { /* PATH 中无 makensis */ }
  // 复用 electron-builder 下载过的 NSIS（无需联网）
  const cacheRoot = join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache');
  const candidates = [];
  const walk = (dir, depth) => {
    if (depth > 4 || !existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === 'makensis.exe') candidates.push(full);
      else if (entry.isDirectory()) walk(full, depth + 1);
    }
  };
  walk(cacheRoot, 0);
  return candidates.find((p) => existsSync(join(dirname(p), 'Include'))) || candidates[0] || null;
}

if (withNsis) {
  const makensis = findMakensis();
  if (!makensis) {
    console.warn('未找到 makensis.exe，已跳过 NSIS 安装包（单文件 exe 已生成，可直接分发）');
  } else {
    const setupExe = join(distPath, setupName);
    const nsisArgs = [
      '/INPUTCHARSET', 'UTF8',
      '/V2',
      `/DAPP_EXE=${portableExe}`,
      `/DOUT_FILE=${setupExe}`,
      `/DICON_FILE=${join(root, 'build', 'icon.ico')}`,
      `/DVERSION=${version}`,
      join(root, 'scripts', 'installer-webview2.nsi'),
    ];
    console.log(`makensis: ${makensis}`);
    execFileSync(makensis, nsisArgs, { cwd: root, stdio: 'inherit' });
    console.log(`NSIS 安装包打包完成: ${setupExe}`);
  }
}
