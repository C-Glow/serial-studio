import assert from 'node:assert/strict';
import { SerialManager } from '../js/serial.js';

const instances = [];

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;

  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.binaryType = 'blob';
    this.sent = [];
    this._listeners = new Map();
    instances.push(this);
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }

  _emit(type, event = {}) {
    for (const fn of this._listeners.get(type) || []) fn(event);
  }

  send(data) {
    this.sent.push(data);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }

  emitOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this._emit('open');
  }

  emitMessage(data) {
    this._emit('message', { data });
  }

  emitClose() {
    this.readyState = FakeWebSocket.CLOSED;
    this._emit('close');
  }
}

globalThis.location = { host: '127.0.0.1:8791' };
globalThis.WebSocket = FakeWebSocket;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
async function check(label, fn) {
  await fn();
  passed += 1;
  console.log(`  ok  ${label}`);
}

console.log('serial.js BLE');

await check('BLE 连接握手与状态回调携带 transport', async () => {
  const states = [];
  const errors = [];
  const manager = new SerialManager({ onState: (s, info) => states.push([s, info]), onError: (m) => errors.push(m) });
  const p = manager.connect({ transport: 'ble', address: 'AA', name: 'NUS Dev', bleService: '', bleRxChar: '', bleTxChar: '' });
  await sleep(0);
  const ws = instances.at(-1);
  assert.ok(ws.url.endsWith('/ws/ble'));
  ws.emitOpen();
  const sent0 = JSON.parse(ws.sent[0]);
  assert.equal(sent0.cmd, 'connect');
  assert.equal(sent0.address, 'AA');
  assert.equal(sent0.name, 'NUS Dev');
  ws.emitMessage(JSON.stringify({
    ev: 'opened', label: 'NUS Dev · BLE', address: 'AA', name: 'NUS Dev', mtu: 185,
    service: 's', rxChar: 'r', txChar: 't', services: [],
  }));
  await p;
  assert.equal(manager.state, 'open');
  assert.equal(manager.transport, 'ble');
  assert.equal(manager.ble.mtu, 185);
  assert.equal(states.at(-1)[0], 'open');
  assert.equal(states.at(-1)[1].transport, 'ble');
  assert.deepEqual(errors, []);
  manager._ws = ws;
  globalThis.__bleCtx = { manager, ws, states, errors };
});

await check('BLE 与串口 bridge 并存不串线且无 TX 保护', async () => {
  const { manager, ws, states } = globalThis.__bleCtx;
  const frames = [];
  manager.onFrame = (bytes, dir) => frames.push([Array.from(bytes), dir]);
  manager.backend = 'bridge';
  await manager.send(Uint8Array.from([1, 2, 3]));
  const binSent = ws.sent.filter((d) => d instanceof Uint8Array);
  assert.equal(binSent.length, 1);
  assert.deepEqual(Array.from(binSent[0]), [1, 2, 3]);
  assert.equal(manager.txBytes, 3);
  assert.deepEqual(frames, [[[1, 2, 3], 'tx']]);
  await manager.setSignals({ dtr: true, rts: true });
  assert.ok(!ws.sent.some((d) => typeof d === 'string' && JSON.parse(d).cmd === 'signals'));

  manager.ble.txChar = null;
  await assert.rejects(manager.send(Uint8Array.from([1])), /发送特征/);
  manager.ble.txChar = 't';
  assert.ok(states.length >= 2);
});

await check('configureBle 切换特征与错误回执 reject', async () => {
  const { manager, ws } = globalThis.__bleCtx;
  const p = manager.configureBle({ service: 's2', rxChar: 'r2', txChar: 't2' });
  const cfgMsg = JSON.parse(ws.sent.at(-1));
  assert.equal(cfgMsg.cmd, 'config');
  assert.equal(cfgMsg.rxChar, 'r2');
  ws.emitMessage(JSON.stringify({ ev: 'configured', service: 's2', rxChar: 'r2', txChar: 't2' }));
  await p;
  assert.equal(manager.ble.service, 's2');
  assert.equal(manager.ble.rxChar, 'r2');
  assert.equal(manager.ble.txChar, 't2');

  const p2 = manager.configureBle({ service: 's2', rxChar: 'bad', txChar: 't2' });
  ws.emitMessage(JSON.stringify({ ev: 'error', cmd: 'config', message: '接收特征不存在' }));
  await assert.rejects(p2, /接收特征不存在/);
  assert.equal(manager.ble.rxChar, 'r2');
});

await check('无关写入 error 不抢 config waiter，迟到 configured 仍同步 this.ble', async () => {
  const errors = [];
  const manager = new SerialManager({ onError: (m) => errors.push(m) });
  const p = manager.connect({ transport: 'ble', address: 'CC' });
  await sleep(0);
  const ws = instances.at(-1);
  ws.emitOpen();
  ws.emitMessage(JSON.stringify({ ev: 'opened', label: 'CC', address: 'CC', mtu: 23, service: 's', rxChar: 'r1', txChar: 't1', services: [] }));
  await p;

  const cfgP = manager.configureBle({ service: 's', rxChar: 'r2', txChar: 't2' });
  ws.emitMessage(JSON.stringify({ ev: 'error', message: 'BLE 写入失败:device busy' }));
  ws.emitMessage(JSON.stringify({ ev: 'configured', service: 's', rxChar: 'r2', txChar: 't2' }));
  await cfgP;
  assert.equal(manager.ble.rxChar, 'r2');
  assert.equal(manager.ble.txChar, 't2');
  assert.ok(errors.some((m) => m.includes('BLE 写入失败')));

  ws.emitMessage(JSON.stringify({ ev: 'configured', service: 's', rxChar: 'r3', txChar: 't3' }));
  assert.equal(manager.ble.rxChar, 'r3');
  assert.equal(manager.ble.txChar, 't3');

  await manager.disconnect();
  const p2 = manager.connect({ transport: 'ble', address: 'DD' });
  await sleep(0);
  const ws2 = instances.at(-1);
  ws2.emitOpen();
  ws2.emitMessage(JSON.stringify({ ev: 'opened', label: 'DD', address: 'DD', mtu: 23, service: 's', rxChar: 'r1', txChar: 't1', services: [] }));
  await p2;
  // 旧 socket 延迟 close 不影响当前新连接
  ws.emitClose();
  assert.equal(manager.state, 'open');
  await manager.disconnect();
});

await check('BLE 通知帧切帧与被动断开只提示一次', async () => {
  const { manager, ws, errors } = globalThis.__bleCtx;
  const frames = [];
  manager.onFrame = (bytes, dir) => frames.push([Array.from(bytes), dir]);
  ws.emitMessage(Uint8Array.from([9, 8]).buffer);
  ws.emitMessage(Uint8Array.from([7]).buffer);
  await sleep(40);
  assert.deepEqual(frames, [[[9, 8, 7], 'rx']]);

  ws.emitMessage(JSON.stringify({ ev: 'closed' }));
  ws.emitClose();
  await sleep(10);
  assert.equal(manager.state, 'idle');
  assert.equal(manager.transport, 'serial');
  assert.equal(manager.ble, null);
  assert.equal(errors.filter((m) => m.includes('蓝牙连接已断开')).length, 1);
  void ws;
});

await check('主动 disconnect 不重复报断开错误', async () => {
  const errors = [];
  const manager = new SerialManager({ onError: (m) => errors.push(m) });
  const p = manager.connect({ transport: 'ble', address: 'BB' });
  await sleep(0);
  const ws = instances.at(-1);
  ws.emitOpen();
  ws.emitMessage(JSON.stringify({ ev: 'opened', label: 'BB · BLE', address: 'BB', mtu: 23, service: 's', rxChar: null, txChar: 't', services: [] }));
  await p;
  assert.equal(manager.ble.txChar, 't');
  assert.equal(manager.ble.rxChar, null);
  await manager.disconnect();
  ws.emitClose();
  await sleep(10);
  assert.equal(manager.state, 'idle');
  assert.equal(manager.transport, 'serial');
  assert.deepEqual(errors, []);
});

await check('probeBle 与 scanBle 探测/扫描流程', async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: false, error: 'bleak 未安装' }) });
    const info = await SerialManager.probeBle();
    assert.equal(info.ok, false);
    globalThis.fetch = async () => { throw new Error('network'); };
    assert.equal(await SerialManager.probeBle(), null);
  } finally {
    globalThis.fetch = origFetch;
  }

  const scanP = SerialManager.scanBle(5);
  await sleep(0);
  const ws = instances.at(-1);
  ws.emitOpen();
  assert.equal(JSON.parse(ws.sent[0]).cmd, 'scan');
  ws.emitMessage(JSON.stringify({ ev: 'devices', devices: [{ address: 'AA', name: 'D', rssi: -50 }] }));
  const list = await scanP;
  assert.equal(list.length, 1);
  assert.equal(ws.readyState, FakeWebSocket.CLOSED);

  const failP = SerialManager.scanBle(5);
  await sleep(0);
  const ws2 = instances.at(-1);
  ws2.emitOpen();
  ws2.emitMessage(JSON.stringify({ ev: 'error', message: '蓝牙扫描失败:权限不足' }));
  await assert.rejects(failP, /权限不足/);
});

await check('mock 串口回归且 teardown 归位 transport', async () => {
  const manager = new SerialManager({});
  await manager.connect({ mock: true });
  assert.equal(manager.state, 'open');
  assert.equal(manager.transport, 'serial');
  assert.equal(manager.mock, true);
  await manager.disconnect();
  assert.equal(manager.state, 'idle');
  assert.equal(manager.transport, 'serial');
});

console.log(`\n${passed} 项 BLE 检查全部通过。`);
