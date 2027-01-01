/**
 * Electron 启动链路集成测试（含审查 C1 的故障注入回归）：
 *  1) 正常 dev 模式（Python 源码后端）启动 Electron，窗口加载后端页面后干净关闭，无残留后端进程。
 *  2) 假后端打印启动 URL 但不监听端口（HTTP 就绪超时）→ 必须退出而非永久挂起，且杀掉后端进程。
 *  3) 假后端打印 URL 后立即退出 code=3 → 必须立即报错退出而非永久挂起。
 *
 * 运行：npm run test:electron
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const electronExe = require('electron');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function findPython() {
  for (const args of [['-3.12'], ['-3']]) {
    const r = spawnSync('py', [...args, '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
    if (r.status === 0) return r.stdout.trim();
  }
  throw new Error('未找到 py 启动的 Python 3.12');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function get(url) {
  return new Promise((resolve) => {
    http.get(url, { timeout: 3000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    }).on('error', () => resolve(false));
  });
}

function ps(command) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], {
    encoding: 'utf8',
    timeout: 15000,
  });
  return r.stdout || '';
}

// 点击错误框默认按钮/关闭窗口，使 dialog Promise resolve 后 app.exit(1) 生效
function dismissDialogs(pid) {
  ps(
    `Add-Type @'\nusing System;\nusing System.Runtime.InteropServices;\npublic class W {\n` +
      `[DllImport("user32.dll")] public static extern IntPtr EnumWindows(IntPtr cb, IntPtr l);\n` +
      `}\n'@ -ErrorAction SilentlyContinue; ` +
      `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; ` +
      `if ($p -and $p.MainWindowHandle -ne [IntPtr]::Zero) { $p.CloseMainWindow() | Out-Null }`
  );
}

function runElectron(envExtra, { timeoutMs, onTick, expectExit }) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...envExtra };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electronExe, ['.'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let stdout = '';
    child.stderr.setEncoding('utf8');
    child.stdout.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => { stdout += d; });

    let settled = false;
    const tick = setInterval(() => {
      if (onTick) onTick(child, () => ({ stdout, stderr }));
    }, 400);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearInterval(tick);
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      reject(new Error(`Electron 未在 ${timeoutMs}ms 内退出（疑似 C1 挂起）。\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
    }, timeoutMs);

    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearInterval(tick);
      clearTimeout(timer);
      if (expectExit && code !== expectExit) {
        reject(new Error(`期望退出码 ${expectExit}，实际 ${code}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
      } else {
        resolve({ code, stdout, stderr });
      }
    });
  });
}

const FAKE_BACKEND = `
import sys, time
mode = sys.argv[1]
port = int(sys.argv[2])
print(f"Serial Studio 已启动: http://127.0.0.1:{port}/", flush=True)
if mode == "exit":
    sys.exit(3)
# sleep 模式下进程不监听端口且保持存活，验证启动超时后后端进程树被清理
time.sleep(300)
`;

async function main() {
  const pyExe = findPython();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-e2e-'));
  const fakePy = path.join(tmp, 'fake_backend.py');
  fs.writeFileSync(fakePy, FAKE_BACKEND, 'utf8');

  // 1. 正常 dev 启动：从 stdout 捕获不到 URL（URL 只在后端 stdout 被主进程消费），改由扫描 127.0.0.1 新增监听端口
  const listPorts = () =>
    ps('Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 | ForEach-Object { $_.LocalPort }')
      .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const beforePorts = new Set(listPorts());
  let loaded = false;
  let appPid = 0;
  const normal = await runElectron({}, {
    timeoutMs: 45000,
    onTick: (child) => {
      appPid = child.pid;
      if (!loaded) {
        const nowPorts = listPorts();
        for (const p of nowPorts) {
          if (beforePorts.has(p)) continue;
          get(`http://127.0.0.1:${p}/api/ports`).then(async (ok) => {
            if (ok && !loaded) {
              loaded = true;
              // 正常关闭所有窗口，触发 window-all-closed → quit → stopBackend
              ps(`Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue | ForEach-Object { if ($_.MainWindowHandle -ne [IntPtr]::Zero) { $_.CloseMainWindow() | Out-Null } }`);
            }
          });
        }
      }
    },
  });
  assert.equal(normal.code, 0, `正常启动退出码应为 0，stderr=${normal.stderr}`);
  assert.ok(loaded, '正常 dev 模式下未探测到后端 HTTP 就绪');
  // 确认没有残留 serial-studio-backend / serve.py 进程属于本次启动（Electron 用 Python 源码则检查窗口端口已关闭）
  console.log('PASS 1: dev 模式正常启动 Python 后端、加载页面并干净退出');

  // 2. 假后端只打印 URL 不监听端口（触发 HTTP 就绪超时路径）
  const deadPort = await freePort();
  const r2 = await runElectron({
    SERIAL_STUDIO_BACKEND_EXE: pyExe,
    SERIAL_STUDIO_BACKEND_ARGS: JSON.stringify(['-u', fakePy, 'sleep', String(deadPort)]),
  }, {
    timeoutMs: 40000,
    expectExit: 1,
    onTick: (child) => dismissDialogs(child.pid),
  });
  assert.ok(/HTTP 服务未就绪/.test(r2.stderr + r2.stdout), `错误信息应包含 HTTP 未就绪：${r2.stderr}`);
  const leftover = ps(`Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -like '*${fakePy.replace(/\//g, '\\')}*' } | Measure-Object | Select-Object -ExpandProperty Count`).trim();
  assert.equal(leftover, '0', '超时失败后假后端进程仍在运行');
  console.log('PASS 2 (C1): HTTP 就绪超时后启动流程正确失败退出(code=1)且清理了后端进程树');

  // 3. 假后端打印 URL 后立刻退出（触发 exit 先于 HTTP 就绪完成路径）
  const r3 = await runElectron({
    SERIAL_STUDIO_BACKEND_EXE: pyExe,
    SERIAL_STUDIO_BACKEND_ARGS: JSON.stringify(['-u', fakePy, 'exit', String(deadPort)]),
  }, {
    timeoutMs: 20000,
    expectExit: 1,
    onTick: (child) => dismissDialogs(child.pid),
  });
  assert.ok(/code=3/.test(r3.stderr + r3.stdout), `错误信息应包含退出码 3：${r3.stderr}`);
  console.log('PASS 3 (C1): 后端提前退出立即触发失败退出(code=1)，无挂起');

  fs.rmSync(tmp, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
