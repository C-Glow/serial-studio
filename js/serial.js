/**
 * Web Serial 会话管理:打开/关闭端口、读循环、写队列、帧聚合,
 * 以及不依赖硬件的内置模拟设备。
 */
import { concatBytes, textToBytes, bytesToText, bytesToHex, formatDuration } from './format.js';

/** 串口空闲多久视为一帧结束。 */
export const FRAME_GAP_MS = 24;

export class SerialManager {
  constructor(handlers = {}) {
    this.onFrame = handlers.onFrame || (() => {});
    this.onState = handlers.onState || (() => {});
    this.onError = handlers.onError || (() => {});
    this.onDeviceChange = handlers.onDeviceChange || (() => {});

    this.state = 'idle'; // idle | connecting | open | closing
    this.mock = false;
    this.transport = 'serial'; // serial | ble
    this.ble = null; // { address, name, mtu, service, rxChar, txChar, services }
    this._bleConfigWaiter = null;
    this.port = null;
    this.backend = ''; // '' 未探测 | webserial | bridge | none
    this._ws = null;
    this.granted = [];
    this.label = '';

    this.rxBytes = 0;
    this.txBytes = 0;
    this.rxFrames = 0;
    this.txFrames = 0;
    this.startedAt = 0;

    this._reader = null;
    this._writer = null;
    this._pumpPromise = null;
    this._frameChunks = [];
    this._frameTimer = 0;
    this._txQueue = Promise.resolve();
    this._closing = false;
    this._mockTimer = 0;
    this._mockTimers = new Set();

    this._bindHotplug();
  }

  static get supported() {
    return typeof navigator !== 'undefined' && Boolean(navigator.serial);
  }

  /** 本地桥接(/api/ports)可用时返回 { ok, ports },否则 null。 */
  static async probeBridge() {
    try {
      const res = await fetch('/api/ports', { cache: 'no-store' });
      if (!res.ok) return null;
      const data = await res.json();
      return data && typeof data.ok === 'boolean' ? data : null;
    } catch {
      return null;
    }
  }

  /** 探测服务端 bleak 是否可用;不可达时返回 null。 */
  static async probeBle() {
    try {
      const res = await fetch('/api/ble', { cache: 'no-store' });
      if (!res.ok) return null;
      const data = await res.json();
      return data && typeof data.ok === 'boolean' ? data : null;
    } catch {
      return null;
    }
  }

  /** 临时建一条 /ws/ble 会话执行 5 秒扫描,拿到设备列表后关闭。 */
  static scanBle(timeoutSec = 5) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://${location.host}/ws/ble`);
      ws.binaryType = 'arraybuffer';
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { ws.close(); } catch { /* 已关闭 */ }
        fn(value);
      };
      const timer = setTimeout(() => finish(reject, new Error('蓝牙扫描超时,请确认桥接服务正常')), (timeoutSec + 8) * 1000);
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ cmd: 'scan', timeout: timeoutSec }));
      });
      ws.addEventListener('message', (event) => {
        if (typeof event.data !== 'string') return;
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (msg.ev === 'devices') finish(resolve, msg.devices || []);
        else if (msg.ev === 'error') finish(reject, new Error(msg.message || '蓝牙扫描失败'));
      });
      ws.addEventListener('close', () => finish(reject, new Error('蓝牙桥接连接中断')));
      ws.addEventListener('error', () => finish(reject, new Error('无法连接蓝牙桥接服务')));
    });
  }

  /**
   * 后端只探测一次:有本地桥接就用它(能列出系统全部串口),
   * 否则退回 Web Serial;两者都没有时界面只能玩模拟设备。
   */
  async ensureBackend() {
    if (this.backend) return this.backend;
    const probe = await SerialManager.probeBridge();
    if (probe && probe.ok) {
      this.backend = 'bridge';
    } else if (SerialManager.supported) {
      this.backend = 'webserial';
    } else {
      this.backend = 'none';
    }
    return this.backend;
  }

  _bindHotplug() {
    if (!SerialManager.supported) return;
    const onPlug = () => {
      this.refreshPorts().then(() => this.onDeviceChange());
    };
    navigator.serial.addEventListener('connect', onPlug);
    navigator.serial.addEventListener('disconnect', (event) => {
      if (!this.mock && event.target === this.port) {
        this.onError('设备已拔出,串口连接已断开');
        this.disconnect();
      }
      this.refreshPorts().then(() => this.onDeviceChange());
    });
  }

  async refreshPorts() {
    this.granted = [];
    await this.ensureBackend();
    if (this.backend === 'bridge') {
      const probe = await SerialManager.probeBridge();
      this.granted = (probe?.ports || []).map((item) => {
        // 系统的 description 往往自带 "(COM4)",和 device 重复,拼起来会撑爆下拉框
        const desc = String(item.description || '').replace(/\(\s*COM\d+\s*\)/i, '').trim();
        return {
          device: item.device,
          label: desc && desc !== item.device ? `${item.device} · ${desc}` : item.device,
        };
      });
      return this.granted;
    }
    if (!SerialManager.supported) return this.granted;
    // getPorts 在个别环境下会长时间不返回,超时按"无已授权端口"处理,避免界面卡在检测中。
    let timer;
    try {
      this.granted = await Promise.race([
        navigator.serial.getPorts(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('读取端口超时')), 2000);
        }),
      ]);
    } catch {
      this.granted = [];
    } finally {
      clearTimeout(timer);
    }
    return this.granted;
  }

  static describePort(port, index) {
    if (port && port.label) return port.label;
    const info = typeof port.getInfo === 'function' ? port.getInfo() : {};
    const vid = info.usbVendorId;
    const pid = info.usbProductId;
    if (vid != null && pid != null) {
      const hex = (v) => v.toString(16).toUpperCase().padStart(4, '0');
      return `USB 设备 ${hex(vid)}:${hex(pid)}`;
    }
    return `串口设备 ${index + 1}`;
  }

  /**
   * @param {object} options
   * @param {number} options.baudRate
   * @param {7|8} options.dataBits
   * @param {1|2} options.stopBits
   * @param {'none'|'even'|'odd'} options.parity
   * @param {'none'|'hardware'} options.flowControl
   * @param {SerialPort|null} [options.port] 已授权端口;为空时弹出选择框
   * @param {boolean} [options.mock]
   */
  async connect(options) {
    if (this.state === 'open' || this.state === 'connecting') return;
    this._closing = false;
    this.transport = options.transport === 'ble' ? 'ble' : 'serial';
    this._setState('connecting', { label: options.mock ? '模拟设备' : '' });

    try {
      if (options.mock) {
        this._openMock();
      } else if (this.transport === 'ble') {
        await this._openBle(options);
      } else {
        await this._openHardware(options);
      }
      this.rxBytes = 0;
      this.txBytes = 0;
      this.rxFrames = 0;
      this.txFrames = 0;
      this.startedAt = Date.now();
      this._setState('open', { mock: this.mock, label: this.label });
    } catch (err) {
      this._closing = true;
      await this._teardown();
      this._closing = false;
      this._setState('idle');
      throw err;
    }
  }

  async _openHardware(options) {
    await this.ensureBackend();
    if (this.backend === 'bridge') {
      await this._openBridge(options);
      return;
    }
    if (!SerialManager.supported) {
      throw new Error('当前浏览器不支持 Web Serial,请改用 Chrome / Edge 或启动模拟设备');
    }
    let port = options.port || null;
    if (!port) {
      port = await navigator.serial.requestPort();
      await this.refreshPorts();
    }
    this.port = port;
    this.label = SerialManager.describePort(port, 0);
    await port.open({
      baudRate: options.baudRate,
      dataBits: options.dataBits,
      stopBits: options.stopBits,
      parity: options.parity,
      flowControl: options.flowControl,
      bufferSize: 65536,
    });
    this._pumpPromise = this._pump();
  }

  /** 通过本地桥接打开串口:握手后由服务端独占该 COM 口。 */
  async _openBridge(options) {
    const item = options.port;
    if (!item || !item.device) throw new Error('请先选择串口设备');
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://${location.host}/ws`);
      ws.binaryType = 'arraybuffer';
      this._ws = ws;
      let settled = false;

      const fail = (message) => {
        if (settled) return;
        settled = true;
        this._ws = null;
        try { ws.close(); } catch { /* 已关闭 */ }
        reject(new Error(message));
      };

      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({
          cmd: 'open',
          port: item.device,
          baudRate: options.baudRate,
          dataBits: options.dataBits,
          parity: options.parity,
          stopBits: options.stopBits,
        }));
      });
      ws.addEventListener('message', (event) => {
        if (typeof event.data === 'string') {
          let msg;
          try { msg = JSON.parse(event.data); } catch { return; }
          if (msg.ev === 'opened') {
            if (settled) return;
            settled = true;
            this.label = msg.label || item.label;
            resolve();
          } else if (msg.ev === 'error') {
            fail(msg.message || '串口打开失败');
          } else if (msg.ev === 'closed' && this.state === 'open') {
            this._onBridgeClosed();
          }
          return;
        }
        this._ingest(new Uint8Array(event.data));
      });
      ws.addEventListener('close', () => {
        if (!settled) fail('本地桥接连接中断');
        else if (this.state === 'open' && !this._closing) this._onBridgeClosed();
      });
      ws.addEventListener('error', () => fail('无法连接本地桥接服务'));
    });
    this.label = this.label || item.label;
  }

  /** 通过 /ws/ble 桥接连接 BLE GATT 并订阅 RX 特征。 */
  async _openBle(options) {
    if (!options.address) throw new Error('请先扫描并选择蓝牙设备');
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://${location.host}/ws/ble`);
      ws.binaryType = 'arraybuffer';
      this._ws = ws;
      let settled = false;
      const timer = setTimeout(() => fail('蓝牙连接超时'), 35000);

      const fail = (message) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this._ws === ws) this._ws = null;
        try { ws.close(); } catch { /* 已关闭 */ }
        reject(new Error(message));
      };

      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({
          cmd: 'connect',
          address: options.address,
          name: options.name || '',
          service: options.bleService || '',
          rxChar: options.bleRxChar || '',
          txChar: options.bleTxChar || '',
        }));
      });
      ws.addEventListener('message', (event) => {
        if (this._ws !== ws) return;
        if (typeof event.data !== 'string') {
          this._ingest(new Uint8Array(event.data));
          return;
        }
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (msg.ev === 'opened') {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.ble = {
            address: msg.address || options.address,
            name: msg.name || options.name || '',
            mtu: msg.mtu || 23,
            service: msg.service || null,
            rxChar: msg.rxChar || null,
            txChar: msg.txChar || null,
            services: Array.isArray(msg.services) ? msg.services : [],
          };
          this.label = msg.label || `${this.ble.name || options.address} · BLE`;
          resolve();
        } else if (msg.ev === 'configured') {
          const waiter = this._bleConfigWaiter;
          // 超时或并发 error 后后端仍可能完成切换，始终以服务端回执同步本地状态
          if (this.ble) {
            Object.assign(this.ble, { service: msg.service, rxChar: msg.rxChar, txChar: msg.txChar });
          }
          if (waiter) {
            clearTimeout(waiter.timer);
            this._bleConfigWaiter = null;
            waiter.resolve();
          }
        } else if (msg.ev === 'error') {
          if (!settled) {
            fail(msg.message || '蓝牙连接失败');
          } else if (this._bleConfigWaiter && msg.cmd === 'config') {
            const waiter = this._bleConfigWaiter;
            clearTimeout(waiter.timer);
            this._bleConfigWaiter = null;
            waiter.reject(new Error(msg.message || '切换 BLE 特征失败'));
          } else {
            this.onError(msg.message || '蓝牙操作失败');
          }
        } else if (msg.ev === 'closed') {
          if (!settled) fail('蓝牙连接已关闭');
          else if (this.state === 'open' && !this._closing) this._onBridgeClosed('蓝牙连接已断开');
        }
      });
      ws.addEventListener('close', () => {
        if (!settled) { fail('蓝牙桥接连接中断'); return; }
        if (this._ws !== ws) return;
        if (this.state === 'open' && !this._closing) this._onBridgeClosed('蓝牙连接已断开');
      });
      ws.addEventListener('error', () => fail('无法连接蓝牙桥接服务'));
    });
    this.label = this.label || `${options.name || options.address} · BLE`;
  }

  /** 已连接时切换 GATT 订阅与写特征,不重连 GATT。 */
  configureBle({ service, rxChar, txChar } = {}) {
    if (this.state !== 'open' || this.transport !== 'ble') {
      return Promise.reject(new Error('蓝牙未连接'));
    }
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('蓝牙未连接'));
    }
    if (this._bleConfigWaiter) {
      const prev = this._bleConfigWaiter;
      clearTimeout(prev.timer);
      this._bleConfigWaiter = null;
      prev.reject(new Error('已被新的切换取代'));
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: 0 };
      waiter.timer = setTimeout(() => {
        if (this._bleConfigWaiter === waiter) {
          this._bleConfigWaiter = null;
          reject(new Error('切换 BLE 特征超时'));
        }
      }, 8000);
      this._bleConfigWaiter = waiter;
      try {
        this._ws.send(JSON.stringify({
          cmd: 'config', service: service || '', rxChar: rxChar || '', txChar: txChar || '',
        }));
      } catch (err) {
        clearTimeout(waiter.timer);
        this._bleConfigWaiter = null;
        reject(err);
      }
    });
  }

  _onBridgeClosed(message = '串口连接已断开') {
    if (this.state !== 'open') return;
    this._ws = null;
    this._closing = true;
    this._teardown().then(() => {
      this._closing = false;
      this._setState('idle');
      this.onError(message);
    });
  }

  async _pump() {
    const port = this.port;
    if (!port || !port.readable) return;
    const reader = port.readable.getReader();
    this._reader = reader;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length) this._ingest(value);
      }
    } catch (err) {
      if (!this._closing) this.onError(`读取失败:${this._describe(err)}`);
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* 已被取消时忽略 */
      }
      if (this._reader === reader) this._reader = null;
    }
  }

  async disconnect() {
    if (this.state === 'idle') return;
    this._closing = true;
    this._setState('closing');
    this._flushFrame();
    await this._teardown();
    this._closing = false;
    this._setState('idle');
  }

  async _teardown() {
    if (this._bleConfigWaiter) {
      const waiter = this._bleConfigWaiter;
      clearTimeout(waiter.timer);
      this._bleConfigWaiter = null;
      waiter.reject(new Error('蓝牙连接已断开'));
    }
    if (this._ws) {
      const ws = this._ws;
      this._ws = null;
      try { ws.send(JSON.stringify({ cmd: 'close' })); } catch { /* 已关闭 */ }
      try { ws.close(); } catch { /* 已关闭 */ }
    }
    if (this._mockTimer) {
      clearInterval(this._mockTimer);
      this._mockTimer = 0;
    }
    for (const t of this._mockTimers) clearTimeout(t);
    this._mockTimers.clear();
    if (this._frameTimer) {
      clearTimeout(this._frameTimer);
      this._frameTimer = 0;
    }

    if (this._reader) {
      try {
        await this._reader.cancel();
      } catch {
        /* 忽略 */
      }
    }
    if (this._pumpPromise) {
      try {
        await this._pumpPromise;
      } catch {
        /* 忽略 */
      }
      this._pumpPromise = null;
    }
    if (this._writer) {
      try {
        this._writer.releaseLock();
      } catch {
        /* 忽略 */
      }
      this._writer = null;
    }
    if (this.port) {
      try {
        await this.port.close();
      } catch {
        /* 端口可能已被系统回收 */
      }
      this.port = null;
    }
    this.mock = false;
    this.ble = null;
    this.transport = 'serial';
    this.label = '';
    this._frameChunks = [];
  }

  /**
   * 发送字节,内部排队以保证顺序。
   * @param {Uint8Array} bytes
   */
  send(bytes) {
    if (!bytes || bytes.length === 0) return Promise.resolve();
    if (this.state !== 'open') return Promise.reject(new Error('串口未连接'));
    const task = () => this._writeNow(bytes);
    this._txQueue = this._txQueue.then(task, task);
    return this._txQueue;
  }

  async _writeNow(bytes) {
    if (this.state !== 'open') throw new Error('串口未连接');
    if (!this.mock && this.transport === 'ble') {
      if (!this._ws || this._ws.readyState !== WebSocket.OPEN) throw new Error('蓝牙未连接');
      if (!this.ble || !this.ble.txChar) throw new Error('未选择 BLE 发送特征');
      this._ws.send(bytes);
      this._accountTx(bytes);
      return;
    }
    if (this.mock) {
      this._accountTx(bytes);
      this._mockReceive(bytes);
      return;
    }
    if (this.backend === 'bridge') {
      if (!this._ws || this._ws.readyState !== WebSocket.OPEN) throw new Error('串口未连接');
      this._ws.send(bytes);
      this._accountTx(bytes);
      return;
    }
    if (!this._writer) this._writer = this.port.writable.getWriter();
    await this._writer.write(bytes);
    this._accountTx(bytes);
  }

  _accountTx(bytes) {
    this.txBytes += bytes.length;
    this.txFrames += 1;
    this.onFrame(bytes, 'tx');
  }

  async setSignals(signals) {
    if (this.state !== 'open' || this.mock || this.transport === 'ble') return;
    if (this.backend === 'bridge') {
      if (this._ws && this._ws.readyState === WebSocket.OPEN) {
        this._ws.send(JSON.stringify({ cmd: 'signals', dtr: signals.dtr, rts: signals.rts }));
      }
      return;
    }
    if (!this.port) return;
    const payload = {};
    if (typeof signals.dtr === 'boolean') payload.dataTerminalReady = signals.dtr;
    if (typeof signals.rts === 'boolean') payload.requestToSend = signals.rts;
    if (!Object.keys(payload).length) return;
    try {
      await this.port.setSignals(payload);
    } catch (err) {
      this.onError(`控制线设置失败:${this._describe(err)}`);
    }
  }

  _ingest(chunk) {
    this.rxBytes += chunk.length;
    this._frameChunks.push(chunk);
    if (this._frameTimer) clearTimeout(this._frameTimer);
    this._frameTimer = setTimeout(() => {
      this._frameTimer = 0;
      this._flushFrame();
    }, FRAME_GAP_MS);
  }

  _flushFrame() {
    if (!this._frameChunks.length) return;
    const frame = concatBytes(this._frameChunks);
    this._frameChunks = [];
    this.rxFrames += 1;
    this.onFrame(frame, 'rx');
  }

  _setState(state, extra = {}) {
    this.state = state;
    this.onState(state, { mock: this.mock, label: this.label, transport: this.transport, ...extra });
  }

  _describe(err) {
    const name = err?.name || '';
    const map = {
      NotFoundError: '未选择串口设备',
      InvalidStateError: '串口状态无效,可能已被其他页面占用',
      NetworkError: '串口打开失败,设备可能被其他程序占用',
      SecurityError: '串口访问被拒绝,请检查浏览器站点权限',
      AbortError: '操作已取消',
      NotReadableError: '串口不可读,请重新插拔设备',
    };
    return map[name] || err?.message || String(err);
  }

  /* ---------------- 模拟设备 ---------------- */

  _openMock() {
    this.mock = true;
    this.label = '模拟设备 · ESP32-S3';
    this._mockTimer = setInterval(() => this._mockTelemetry(), 3000);
    this._mockLater(() => {
      this._mockEmit('Serial-Studio Mock v1.0.0\r\n');
      this._mockLater(() => this._mockEmit('DEVICE READY  baud=115200  mode=demo\r\n'), 220);
    }, 160);
  }

  _mockLater(fn, delay) {
    const id = setTimeout(() => {
      this._mockTimers.delete(id);
      fn();
    }, delay);
    this._mockTimers.add(id);
    return id;
  }

  _mockEmit(text) {
    if (!this.mock) return;
    this._ingest(textToBytes(text));
  }

  _mockTelemetry() {
    if (!this.mock) return;
    const t = (24 + Math.sin(Date.now() / 9000) * 1.6 + Math.random() * 0.3).toFixed(1);
    const v = (3.31 + Math.random() * 0.04).toFixed(2);
    const rssi = -62 + Math.round(Math.random() * 6 - 3);
    this._mockEmit(`[T] ${t}°C  [V] ${v}V  [RSSI] ${rssi}dBm\r\n`);
  }

  _mockReceive(bytes) {
    const text = bytesToText(bytes).replace(/\s+$/, '').trim();
    const noisy = /[^\x20-\x7e]/.test(text);
    const reply = noisy ? this._mockReplyHex(bytes) : this._mockReply(text);
    const delay = 30 + Math.random() * 55;
    this._mockLater(() => this._mockEmit(reply), delay);
  }

  _mockReplyHex(bytes) {
    return `HEX> ${bytesToHex(bytes).slice(0, 96)}\r\n`;
  }

  _mockReply(cmd) {
    const upper = cmd.toUpperCase();
    if (!cmd) return 'OK\r\n';
    if (upper === 'AT') return 'OK\r\n';
    if (upper === 'ATI' || upper === 'VER') {
      return 'Serial-Studio Mock v1.0.0\r\nMCU: ESP32-S3 (emulated)  115200 8-N-1\r\n';
    }
    if (upper === 'HELP') {
      return 'CMD: AT | ATI | VER | STAT | RESET | LED <0|1> | HELP\r\n';
    }
    if (upper === 'STAT') {
      const up = formatDuration(Date.now() - this.startedAt);
      return `uptime=${up} rx=${this.rxBytes}B tx=${this.txBytes}B frames=${this.rxFrames}/${this.txFrames}\r\n`;
    }
    if (upper === 'RESET') {
      this._mockLater(() => this._mockEmit('DEVICE READY  baud=115200  mode=demo\r\n'), 400);
      return 'OK, rebooting...\r\n';
    }
    if (upper.startsWith('LED')) {
      const arg = upper.split(/\s+/)[1] || '?';
      return arg === '0' || arg === '1' ? `OK, LED ${arg === '1' ? 'ON' : 'OFF'}\r\n` : 'ERR, usage: LED 0|1\r\n';
    }
    return `echo> ${cmd}\r\n`;
  }
}
