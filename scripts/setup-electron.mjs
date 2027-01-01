/**
 * 手动安装/补齐 Electron 二进制。
 * 适用场景：npm install 时 postinstall 下载 GitHub Release 超时或被跳过，
 * 导致 node_modules/electron/dist/electron.exe 缺失。
 * 默认使用 npmmirror 镜像，可用环境变量 ELECTRON_MIRROR 覆盖。
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const electronDir = join(root, 'node_modules', 'electron');
const installJs = join(electronDir, 'install.js');

if (!existsSync(installJs)) {
  console.error('未找到 node_modules/electron，请先执行 npm install');
  process.exit(1);
}

const mirror = process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/';
const env = { ...process.env, ELECTRON_MIRROR: mirror };
delete env.ELECTRON_RUN_AS_NODE;

console.log(`使用镜像下载 Electron: ${mirror}`);
execFileSync(process.execPath, [installJs], { cwd: electronDir, env, stdio: 'inherit' });

const exe = join(electronDir, 'dist', process.platform === 'win32' ? 'electron.exe' : 'Electron.app');
if (!existsSync(exe)) {
  console.error(`Electron 二进制仍不存在: ${exe}`);
  process.exit(1);
}
console.log(`Electron 二进制就绪: ${exe}`);
