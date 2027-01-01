/**
 * 启动 Electron 开发窗口。
 * 清掉宿主可能注入的 ELECTRON_RUN_AS_NODE，避免 electron.exe 退化成纯 Node。
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const electronExe = require('electron');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronExe, ['.'], { cwd: root, env, stdio: 'inherit' });
child.on('error', (err) => {
  console.error(`无法启动 Electron: ${err.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
