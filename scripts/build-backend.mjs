/**
 * 用 PyInstaller 把 serve.py + pyserial + bleak 打包成单文件后端 exe。
 * 输出到 backend-dist/，由 electron-builder 通过 extraResources 打进安装包。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const distPath = join(root, 'backend-dist');
const workPath = join(root, '.pyinstaller-work');
const exeName = process.platform === 'win32' ? 'serial-studio-backend.exe' : 'serial-studio-backend';

// 先同步内联脚本，保证打进后端的 index.html 与 js/ 一致
execFileSync(process.execPath, [join(root, 'build.mjs')], { cwd: root, stdio: 'inherit' });

const pythonCandidates = process.platform === 'win32'
  ? [['py', ['-3.12']], ['py', ['-3']], ['python', []]]
  : [['python3', []], ['python', []]];

let pyCmd = null;
for (const [cmd, prefix] of pythonCandidates) {
  try {
    execFileSync(cmd, [...prefix, '-c', 'import serial, bleak, PyInstaller'], {
      cwd: root,
      stdio: 'ignore',
    });
    pyCmd = [cmd, prefix];
    break;
  } catch {
    // 继续尝试下一个解释器
  }
}

if (!pyCmd) {
  console.error('未找到同时安装 pyserial、bleak、pyinstaller 的 Python，请先执行：py -3.12 -m pip install pyserial bleak pyinstaller');
  process.exit(1);
}

mkdirSync(distPath, { recursive: true });
const sep = process.platform === 'win32' ? ';' : ':';
const args = [
  ...pyCmd[1],
  '-m', 'PyInstaller',
  '--noconfirm',
  '--clean',
  '--onefile',
  '--name', 'serial-studio-backend',
  '--distpath', distPath,
  '--workpath', workPath,
  '--specpath', workPath,
  '--add-data', `${join(root, 'index.html')}${sep}.`,
  '--add-data', `${join(root, 'styles.css')}${sep}.`,
  '--add-data', `${join(root, 'js')}${sep}js`,
  '--collect-submodules', 'serial',
  '--collect-submodules', 'bleak',
  '--collect-submodules', 'winrt',
  'serve.py',
];

console.log(`PyInstaller: ${pyCmd[0]} ${args.join(' ')}`);
execFileSync(pyCmd[0], args, { cwd: root, stdio: 'inherit' });

const out = join(distPath, exeName);
if (!existsSync(out)) {
  console.error(`PyInstaller 未产出预期文件: ${out}`);
  process.exit(1);
}
console.log(`后端打包完成: ${out}`);
