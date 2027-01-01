/**
 * WebView2 单文件 exe 与 NSIS 安装包的端到端验证：
 *  - 任意 cwd 启动后，通过 CDP 确认 WebView2 真实渲染页面、HTTP API 与 WebSocket 桥可用
 *  - 配置写入落在 %APPDATA%\Serial Studio\config.json，localStorage 跨重启保留
 *  - 原生关窗后干净退出（退出码 0、端口释放），无需强杀
 *  - NSIS /S 静默安装到临时目录、运行安装后的 SerialStudio.exe、/S 卸载清空目录
 *
 * 前置：npm run dist:webview
 * 运行：node test/webview2_desktop_test.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const portableExe = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(root, 'dist-webview2', `SerialStudio-WebView2-${version}.exe`);
const setupExe = path.join(root, 'dist-webview2', `SerialStudio-WebView2-Setup-${version}.exe`);
const appDataDir = path.join(process.env.APPDATA, 'Serial Studio');
const configFile = path.join(appDataDir, 'config.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.setTimeout(2000, () => req.destroy(new Error('timeout')));
  });
}

async function portClosed(port) {
  try {
    await httpGet(`http://127.0.0.1:${port}/api/ports`);
    return false;
  } catch {
    return true;
  }
}

function closeMainWindow() {
  // PyInstaller onefile 的外层 bootloader 不持有窗口句柄，按窗口标题/进程名关闭实际窗体
  try {
    execFileSync('powershell.exe', [
      '-NoProfile', '-Command',
      "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.ProcessName -like 'SerialStudio*' } | ForEach-Object { $_.CloseMainWindow() | Out-Null }",
    ], { stdio: 'ignore', timeout: 15000 });
  } catch { /* 进程已退出 */ }
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = reject;
    });
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    };
  }

  async evaluate(expression, awaitPromise = false) {
    await this.ready;
    const id = this.nextId++;
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP evaluate 超时: ${expression.slice(0, 80)}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({
        id,
        method: 'Runtime.evaluate',
        params: { expression, awaitPromise, returnByValue: true },
      }));
    });
    if (result.exceptionDetails) {
      throw new Error(`页面脚本异常: ${JSON.stringify(result.exceptionDetails)}`);
    }
    return result.result.value;
  }

  close() {
    try { this.ws.close(); } catch { /* 忽略 */ }
  }
}

async function launchAndCheck(exePath, label) {
  const cdpPort = await freePort();
  const env = {
    ...process.env,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort}`,
  };
  // 故意放到非项目目录启动，证明不依赖 cwd
  const child = spawn(exePath, [], {
    cwd: os.tmpdir(),
    env,
    stdio: 'ignore',
    windowsHide: false,
  });
  let exitCode = null;
  child.on('exit', (code) => { exitCode = code; });

  let pageInfo = null;
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline && exitCode === null) {
    try {
      const res = await httpGet(`http://127.0.0.1:${cdpPort}/json`);
      const targets = JSON.parse(res.body);
      const hit = targets.find((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(t.url));
      if (hit) {
        const appPort = Number(new URL(hit.url).port);
        try {
          const probe = await httpGet(`http://127.0.0.1:${appPort}/api/ports`);
          if (probe.status === 200) {
            pageInfo = { appPort, url: hit.url, wsUrl: hit.webSocketDebuggerUrl };
            break;
          }
        } catch { /* 后端还在启动 */ }
      }
    } catch { /* CDP 端口尚未就绪 */ }
    await sleep(400);
  }
  assert.ok(pageInfo, `${label}: 60s 内未找到可用的 WebView2 页面目标（exitCode=${exitCode}）`);

  const cdp = new CdpClient(pageInfo.wsUrl);
  try {
    await cdp.ready;
    const dom = await cdp.evaluate(`({
      title: document.title,
      readyState: document.readyState,
      hasTransportMode: !!document.querySelector('#transport-mode'),
      hasPortSelect: !!document.querySelector('#port-select'),
      href: location.href,
    })`);
    assert.ok(dom.title.startsWith('Serial Studio'), `${label}: 页面标题不符（${dom.title}）`);
    assert.equal(dom.hasTransportMode, true, `${label}: #transport-mode 未渲染`);
    assert.equal(dom.hasPortSelect, true, `${label}: #port-select 未渲染`);

    const apiStatus = await cdp.evaluate(`(async () => {
      const [ports, ble] = await Promise.all([fetch('/api/ports'), fetch('/api/ble')]);
      const bleJson = await ble.json();
      return { ports: ports.status, ble: ble.status, bleOk: bleJson.ok };
    })()`, true);
    assert.deepEqual(apiStatus, { ports: 200, ble: 200, bleOk: true }, `${label}: API 异常`);

    // 验证本地 WebSocket 桥握手（前端收发串口数据的核心通道）
    const wsOpen = await cdp.evaluate(`new Promise((resolve) => {
      const ws = new WebSocket('ws://' + location.host + '/ws');
      const timer = setTimeout(() => resolve(false), 5000);
      ws.onopen = () => { clearTimeout(timer); ws.close(); resolve(true); };
      ws.onerror = () => { clearTimeout(timer); resolve(false); };
    })`, true);
    assert.equal(wsOpen, true, `${label}: WebSocket /ws 桥握手失败`);

    // 写入配置并验证落盘位置为 %APPDATA%\Serial Studio\config.json
    const stamp = `wv-${Date.now()}`;
    const writeOk = await cdp.evaluate(`fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ e2eMarker: '${stamp}', baudRate: 115200 })
    }).then(r => r.status)`, true);
    assert.equal(writeOk, 200, `${label}: POST /api/config 失败`);
    assert.ok(fs.existsSync(configFile), `${label}: 未在 %APPDATA% 生成 config.json`);
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).e2eMarker, stamp, `${label}: config.json 内容不符`);
    await cdp.evaluate(`localStorage.setItem('wv-e2e-marker', '${stamp}'); true`);

    cdp.close();
    closeMainWindow();
    const closeDeadline = Date.now() + 20000;
    while (Date.now() < closeDeadline && exitCode === null) await sleep(200);
    assert.equal(exitCode, 0, `${label}: 原生关窗后未以 0 退出（exitCode=${exitCode}）`);
    assert.equal(await portClosed(pageInfo.appPort), true, `${label}: 退出后本地 HTTP 端口仍被占用`);
    console.log(`PASS ${label}: 页面渲染、API、WebSocket、%APPDATA% 配置落盘、关窗退出全部通过`);
    return { stamp };
  } catch (err) {
    cdp.close();
    if (exitCode === null) {
      try { execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 忽略 */ }
    }
    throw err;
  }
}

async function main() {
  assert.ok(fs.existsSync(portableExe), `找不到单文件 exe: ${portableExe}，请先运行 npm run dist:webview`);
  const backupConfig = fs.existsSync(configFile) ? fs.readFileSync(configFile) : null;
  try {
    const { stamp } = await launchAndCheck(portableExe, '便携单文件 exe');
    // 重启验证 localStorage 持久化（private_mode=False 生效）
    const checkScript = `(async () => {
      for (let i = 0; i < 50; i++) {
        if (localStorage.getItem('wv-e2e-marker') === '${stamp}') {
          localStorage.removeItem('wv-e2e-marker');
          return true;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return false;
    })()`;
    // 复用同一流程但插入持久化检查：直接用 CDP 再跑一遍窗口
    const cdpPort = await freePort();
    const child = spawn(portableExe, [], {
      cwd: os.tmpdir(),
      env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort}` },
      stdio: 'ignore',
    });
    let exitCode = null;
    child.on('exit', (code) => { exitCode = code; });
    let wsUrl = null;
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline && exitCode === null && !wsUrl) {
      try {
        const targets = JSON.parse((await httpGet(`http://127.0.0.1:${cdpPort}/json`)).body);
        const hit = targets.find((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(t.url));
        if (hit) wsUrl = hit.webSocketDebuggerUrl;
      } catch { /* 等待中 */ }
      if (!wsUrl) await sleep(400);
    }
    const cdp = new CdpClient(wsUrl);
    try {
      assert.equal(await cdp.evaluate(checkScript, true), true, '重启后 localStorage 未保留');
    } finally {
      cdp.close();
      closeMainWindow();
      const d = Date.now() + 20000;
      while (Date.now() < d && exitCode === null) await sleep(200);
      if (exitCode === null) {
        try { execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 忽略 */ }
      }
      assert.equal(exitCode, 0, '持久化复验关窗退出码非 0');
    }
    console.log('PASS localStorage 跨重启持久化');

    if (fs.existsSync(setupExe)) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-wv-nsis-'));
      const installDir = path.join(tmpDir, 'app');
      execFileSync(setupExe, ['/S', `/D=${installDir}`], { stdio: 'ignore', timeout: 120000 });
      const installedExe = path.join(installDir, 'SerialStudio.exe');
      assert.ok(fs.existsSync(installedExe), 'NSIS 静默安装未生成 SerialStudio.exe');
      await launchAndCheck(installedExe, 'NSIS 安装后 exe');

      spawn(path.join(installDir, 'Uninstall.exe'), ['/S'], { detached: true, stdio: 'ignore' }).unref();
      const unDeadline = Date.now() + 45000;
      while (Date.now() < unDeadline && fs.existsSync(installedExe)) await sleep(500);
      assert.equal(fs.existsSync(installedExe), false, 'NSIS 卸载后 SerialStudio.exe 仍存在');
      fs.rmSync(tmpDir, { recursive: true, force: true });
      console.log('PASS NSIS 静默安装、运行、卸载清理');
    } else {
      console.log('SKIP 未找到 NSIS 安装包:', setupExe);
    }
  } finally {
    if (backupConfig) fs.writeFileSync(configFile, backupConfig);
    else if (fs.existsSync(configFile)) fs.rmSync(configFile, { force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
