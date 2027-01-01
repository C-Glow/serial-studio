'use strict';

const { app, BrowserWindow, dialog, shell } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const EXE_SUFFIX = process.platform === 'win32' ? '.exe' : '';
const BACKEND_NAME = `serial-studio-backend${EXE_SUFFIX}`;
const STARTUP_TIMEOUT_MS = 45000;
const HTTP_READY_TIMEOUT_MS = 10000;

let mainWindow = null;
let backendProcess = null;
let backendUrl = null;
let isQuitting = false;

function findDevPython() {
  const root = path.resolve(__dirname, '..');
  const venvParts = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'];
  const candidates = [];
  if (process.env.VIRTUAL_ENV) candidates.push([path.join(process.env.VIRTUAL_ENV, ...venvParts), []]);
  candidates.push([path.join(root, '.venv', ...venvParts), []]);
  if (process.platform === 'win32') candidates.push(['py', ['-3.12']], ['py', ['-3']]);
  candidates.push(['python3', []], ['python', []]);

  const unique = [];
  for (const c of candidates) {
    if (path.isAbsolute(c[0]) && !fs.existsSync(c[0])) continue;
    if (!unique.some((u) => u[0] === c[0] && u[1].join(' ') === c[1].join(' '))) unique.push(c);
  }
  // 优先选同时装有 pyserial/bleak 的解释器，找不到再退回仅可运行 Python 的候选
  for (const check of ['import serial, bleak', 'import sys']) {
    for (const [cmd, prefix] of unique) {
      const probe = spawnSync(cmd, [...prefix, '-c', check], { windowsHide: true });
      if (probe.status === 0) return { cmd, prefix };
    }
  }
  return null;
}

function resolveBackendCommand() {
  if (app.isPackaged) {
    const exe = path.join(process.resourcesPath, 'backend', BACKEND_NAME);
    if (!fs.existsSync(exe)) throw new Error(`找不到内嵌后端程序: ${exe}`);
    return { cmd: exe, args: [], cwd: path.dirname(exe) };
  }

  const root = path.resolve(__dirname, '..');
  // 开发期自定义后端命令（仅未打包时生效），用于故障注入测试或指定后端
  if (process.env.SERIAL_STUDIO_BACKEND_EXE) {
    const extraArgs = process.env.SERIAL_STUDIO_BACKEND_ARGS
      ? JSON.parse(process.env.SERIAL_STUDIO_BACKEND_ARGS)
      : [];
    if (!Array.isArray(extraArgs)) throw new Error('SERIAL_STUDIO_BACKEND_ARGS 必须是 JSON 数组');
    return { cmd: process.env.SERIAL_STUDIO_BACKEND_EXE, args: extraArgs, cwd: root };
  }
  // 仅显式要求时才跑预打包后端；默认跑 Python 源码，避免改完代码被旧 exe 静默遮蔽
  const prebuilt = path.join(root, 'backend-dist', BACKEND_NAME);
  if (process.env.SERIAL_STUDIO_DEV_PREBUILT === '1' && fs.existsSync(prebuilt)) {
    return { cmd: prebuilt, args: [], cwd: path.dirname(prebuilt) };
  }
  const py = findDevPython();
  if (!py) throw new Error('未找到可用的 Python（尝试过 venv / py -3.12 / py -3 / python）');
  return { cmd: py.cmd, args: [...py.prefix, path.join(root, 'serve.py')], cwd: root };
}

function httpGetOk(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 3000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

async function waitForHttp(baseUrl, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await httpGetOk(baseUrl)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`后端 HTTP 服务未就绪: ${baseUrl}`);
}

function startBackend() {
  const { cmd, args, cwd } = resolveBackendCommand();
  const configFile = path.join(app.getPath('userData'), 'config.json');
  const child = spawn(cmd, [...args, '--no-browser', '--port', '0'], {
    cwd,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      SERIAL_STUDIO_CONFIG: configFile,
      PYTHONUNBUFFERED: '1',
      PYTHONIOENCODING: 'utf-8',
    },
  });
  backendProcess = child;

  return new Promise((resolve, reject) => {
    let buffer = '';
    let stderrTail = '';
    let finished = false;
    let urlMatched = false;

    const succeed = (url) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(url);
    };
    const fail = (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(err);
    };

    const timer = setTimeout(() => {
      fail(new Error(`后端启动超时。输出：\n${buffer.slice(-2000)}\n${stderrTail.slice(-2000)}`));
    }, STARTUP_TIMEOUT_MS);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 32768) buffer = buffer.slice(-16384);
      if (urlMatched) return;
      const match = buffer.match(/Serial Studio 已启动:\s*(http:\/\/127\.0\.0\.1:\d+\/)/);
      if (match) {
        urlMatched = true;
        waitForHttp(match[1], HTTP_READY_TIMEOUT_MS).then(() => succeed(match[1]), fail);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-16384);
    });
    child.on('error', (err) => fail(new Error(`无法启动后端进程: ${err.message}`)));
    child.on('exit', (code) => {
      const wasCurrent = backendProcess === child;
      if (wasCurrent) backendProcess = null;
      if (finished) {
        if (wasCurrent && !isQuitting) {
          dialog.showErrorBox('Serial Studio 后端已退出', `本地桥接进程意外退出 (code=${code})，应用即将关闭。`);
          app.exit(1);
        }
        return;
      }
      fail(new Error(`后端提前退出 (code=${code})。\n${buffer.slice(-2000)}\n${stderrTail.slice(-2000)}`));
    });
  });
}

function stopBackend() {
  const proc = backendProcess;
  backendProcess = null;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  if (process.platform === 'win32') {
    // PyInstaller onefile 为父子双进程，需按进程树结束以避免残留占用 COM 口
    spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5000,
    });
  } else {
    try { proc.kill('SIGKILL'); } catch { /* 已退出 */ }
  }
}

async function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#0a0d13',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  mainWindow.once('ready-to-show', () => {
    if (mainWindow) mainWindow.show();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  const allowedOrigin = new URL(url).origin;
  mainWindow.webContents.on('will-navigate', (event, target) => {
    let origin = '';
    try { origin = new URL(target).origin; } catch { /* 非法 URL 一律拦截 */ }
    if (origin !== allowedOrigin) {
      event.preventDefault();
      if (target.startsWith('https:')) shell.openExternal(target).catch(() => {});
    }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (target.startsWith('https:')) shell.openExternal(target).catch(() => {});
    return { action: 'deny' };
  });
  await mainWindow.loadURL(url);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  app.on('before-quit', () => { isQuitting = true; });
  app.on('will-quit', stopBackend);
  process.on('SIGINT', () => { isQuitting = true; app.quit(); });
  process.on('SIGTERM', () => { isQuitting = true; app.quit(); });
  app.on('window-all-closed', () => app.quit());

  app.whenReady().then(async () => {
    try {
      const url = await startBackend();
      if (isQuitting) { app.exit(0); return; }
      backendUrl = url;
      await createWindow(url);
    } catch (err) {
      const msg = String((err && err.message) || err);
      console.error(msg);
      stopBackend();
      // 非阻塞错误框；用户关闭或超时后退出，并保证后端进程树已清理
      const timer = setTimeout(() => app.exit(1), 60000);
      dialog.showMessageBox({
        type: 'error',
        title: 'Serial Studio 启动失败',
        message: msg.slice(0, 1800),
        buttons: ['退出'],
        defaultId: 0,
        noLink: true,
      }).finally(() => {
        clearTimeout(timer);
        app.exit(1);
      });
    }
  });
}
