/**
 * 应用装配层:DOM 绑定、连接状态机、统计采样、主题与持久化。
 */
import { SerialManager } from './serial.js';
import { LogView } from './logview.js';
import { SendPanel } from './send.js';
import { formatBytes, formatDuration } from './format.js';

const CFG_KEY = 'serial-studio:config';

/** 可选主题:sw 仅用于设置面板里的迷你预览,真实配色见 styles.css 的 html[data-theme=...] */
const THEMES = [
  { id: 'dark', name: '暗夜极光', sw: { bg: '#0a0d13', panel: '#10151e', accent: '#35d39a', accent2: '#4ea8ff', txt: '#e7edf6' } },
  { id: 'light', name: '极光白昼', sw: { bg: '#f2f5f9', panel: '#ffffff', accent: '#0f9f74', accent2: '#1a73e8', txt: '#131a24' } },
  { id: 'ocean', name: '深海蓝调', sw: { bg: '#070d1a', panel: '#0d1729', accent: '#38bdf8', accent2: '#a78bfa', txt: '#e6eefc' } },
  { id: 'violet', name: '星云紫', sw: { bg: '#0d0919', panel: '#161026', accent: '#c084fc', accent2: '#38bdf8', txt: '#f0ebff' } },
  { id: 'amber', name: '琥珀终端', sw: { bg: '#0f0b06', panel: '#19140d', accent: '#ffb454', accent2: '#6fd6ff', txt: '#f4e8d2' } },
  { id: 'rose', name: '樱粉晨光', sw: { bg: '#fbf1f5', panel: '#fffafd', accent: '#ad2a5c', accent2: '#604fe0', txt: '#2c1a25' } },
];
const SCALE_MIN = 80;
const SCALE_MAX = 200;
const SCALE_STEP = 5;

const $ = (id) => document.getElementById(id);

const el = {
  portPill: $('port-pill'),
  portLabel: $('port-label'),
  flowPill: $('flow-pill'),
  btnAppearance: $('btn-appearance'),
  appearancePop: $('appearance-pop'),
  themeGrid: $('theme-grid'),
  scaleRange: $('scale-range'),
  scaleValue: $('scale-value'),
  scalePresets: $('scale-presets'),
  btnHelp: $('btn-help'),
  btnHelpClose: $('btn-help-close'),
  helpModal: $('help-modal'),

  portSelect: $('port-select'),
  btnRefreshPorts: $('btn-refresh-ports'),
  baud: $('baud'),
  dataBits: $('data-bits'),
  parity: $('parity'),
  stopBits: $('stop-bits'),
  flow: $('flow'),
  dtr: $('dtr'),
  rts: $('rts'),
  btnConnect: $('btn-connect'),
  btnConnectText: $('btn-connect-text'),
  connHint: $('conn-hint'),
  connBadge: $('conn-badge'),

  mRx: $('m-rx'),
  mTx: $('m-tx'),
  mFrames: $('m-frames'),
  mUptime: $('m-uptime'),
  rateBadge: $('rate-badge'),
  rateChart: $('rate-chart'),

  btnMock: $('btn-mock'),
  btnMockText: $('btn-mock-text'),

  viewMode: $('view-mode'),
  search: $('search'),
  searchCount: $('search-count'),
  btnTs: $('btn-ts'),
  btnPause: $('btn-pause'),
  btnClear: $('btn-clear'),
  btnExport: $('btn-export'),

  logBody: $('log-body'),
  log: $('log'),
  logEmpty: $('log-empty'),
  jumpBottom: $('jump-bottom'),

  composerTabs: $('composer-tabs'),
  eol: $('eol'),
  repeat: $('repeat'),
  repeatMs: $('repeat-ms'),

  sendMode: $('send-mode'),
  input: $('input'),
  btnSend: $('btn-send'),
  inputInfo: $('input-info'),
  sendState: $('send-state'),
  sendChecksum: $('send-checksum'),

  quickList: $('quick-list'),
  quickName: $('quick-name'),
  quickBody: $('quick-body'),
  quickMode: $('quick-mode'),
  btnQuickAdd: $('btn-quick-add'),

  sbPort: $('sb-port'),
  sbCfg: $('sb-cfg'),
  sbMsg: $('sb-msg'),
  sbUa: $('sb-ua'),
};

const config = {
  baud: '115200',
  dataBits: '8',
  parity: 'none',
  stopBits: '1',
  flow: 'none',
  eol: '\r\n',
  repeatMs: '1000',
  theme: 'dark',
  uiScale: 100,
  showTs: true,
  viewMode: 'hex',
};

let currentTheme = 'dark';
let currentScale = 100;
let paused = false;
let wasOpen = false;

function escapeHtml(str) {
  return String(str).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function setStatus(message, isError = false) {
  el.sbMsg.textContent = message;
  el.sbMsg.style.color = isError ? 'var(--danger)' : '';
}

/* ---------------- 日志与串口 ---------------- */

const logview = new LogView({ list: el.log, body: el.logBody, empty: el.logEmpty });

const manager = new SerialManager({
  onFrame: (bytes, dir) => logview.add(dir, bytes, new Date()),
  onState: (state, info) => handleState(state, info),
  onError: (message) => {
    setStatus(message, true);
    logview.addSystem(message);
  },
  onDeviceChange: () => refreshPortList(),
});

const sender = new SendPanel({
  dom: {
    input: el.input,
    btnSend: el.btnSend,
    sendMode: el.sendMode,
    eol: el.eol,
    repeat: el.repeat,
    repeatMs: el.repeatMs,
    checksum: el.sendChecksum,
    inputInfo: el.inputInfo,
    sendState: el.sendState,
    quickList: el.quickList,
    quickName: el.quickName,
    quickBody: el.quickBody,
    quickMode: el.quickMode,
    btnQuickAdd: el.btnQuickAdd,
  },
  onSend: (bytes) => manager.send(bytes),
});

/* ---------------- 连接状态 ---------------- */

function parityLetter(p) {
  return ({ none: 'N', even: 'E', odd: 'O' }[p] || 'N');
}

function cfgLabel() {
  const cfg = readConfig();
  return `${cfg.baudRate} ${cfg.dataBits}-${parityLetter(cfg.parity)}-${cfg.stopBits}`;
}

function readConfig() {
  const baud = Number(el.baud.value);
  return {
    baudRate: Number.isFinite(baud) && baud >= 300 ? Math.round(baud) : 115200,
    dataBits: Number(el.dataBits.value) === 7 ? 7 : 8,
    stopBits: Number(el.stopBits.value) === 2 ? 2 : 1,
    parity: ['none', 'even', 'odd'].includes(el.parity.value) ? el.parity.value : 'none',
    flowControl: el.flow.value === 'hardware' ? 'hardware' : 'none',
  };
}

function setConnectButton(mode) {
  const use = el.btnConnect.querySelector('use');
  if (mode === 'open') {
    el.btnConnect.className = 'btn danger wide';
    el.btnConnectText.textContent = '断开连接';
    use.setAttribute('href', '#i-unplug');
    el.btnConnect.disabled = false;
  } else if (mode === 'connecting') {
    el.btnConnect.className = 'btn primary wide';
    el.btnConnectText.textContent = '连接中…';
    use.setAttribute('href', '#i-plug');
    el.btnConnect.disabled = true;
  } else if (mode === 'closing') {
    el.btnConnect.className = 'btn danger wide';
    el.btnConnectText.textContent = '断开中…';
    use.setAttribute('href', '#i-unplug');
    el.btnConnect.disabled = true;
  } else {
    el.btnConnect.className = 'btn primary wide';
    el.btnConnectText.textContent = '连接串口';
    use.setAttribute('href', '#i-plug');
    el.btnConnect.disabled = manager.backend === 'none';
  }
}

function handleState(state, info = {}) {
  const open = state === 'open';

  el.portPill.dataset.state = open ? (info.mock ? 'mock' : 'open') : state === 'connecting' ? 'connecting' : 'idle';
  el.portLabel.textContent = open ? (info.mock ? '模拟设备' : '已连接') : state === 'connecting' ? '连接中…' : '未连接';
  el.connBadge.textContent = open ? (info.mock ? '模拟中' : '已连接') : state === 'connecting' ? '连接中' : '未连接';
  el.connBadge.classList.toggle('live', open);
  el.flowPill.textContent = cfgLabel();
  el.sbCfg.textContent = cfgLabel();
  el.sbPort.textContent = `串口:${open ? info.label || manager.label : '未连接'}`;

  setConnectButton(open ? 'open' : state);
  el.portSelect.disabled = open || state === 'connecting';
  el.btnRefreshPorts.disabled = open || state === 'connecting';
  el.dtr.disabled = !(open && !info.mock);
  el.rts.disabled = !(open && !info.mock);
  if (!open) {
    el.dtr.checked = false;
    el.rts.checked = false;
  }

  sender.setConnected(open);
  el.btnMock.disabled = open && !info.mock;
  el.btnMockText.textContent = open && info.mock ? '停止模拟' : open ? '真实串口占用中' : '启动模拟设备';
  el.btnMock.classList.toggle('danger', open && Boolean(info.mock));

  if (open) {
    wasOpen = true;
    logview.addSystem(`已连接 · ${info.label || manager.label} · ${cfgLabel()}`);
    setStatus(`已连接 ${info.label || manager.label}`);
    if (!info.mock) el.input.focus();
  } else if (state === 'idle' && wasOpen) {
    wasOpen = false;
    logview.addSystem('连接已断开');
    setStatus('连接已断开');
  }

  if (open && info.mock) setStatus('模拟设备已启动,发送 AT / HELP 试试');
}

async function refreshPortList() {
  let ports = [];
  try {
    ports = await manager.refreshPorts();
  } catch {
    el.connHint.textContent = '读取已授权端口失败,点「连接串口」重试。';
  }
  const prev = el.portSelect.value;
  const bridge = manager.backend === 'bridge';
  const opts = [];

  if (bridge) {
    // 本地桥接直接列出系统串口,点选即连,不需要授权弹框
    if (!ports.length) opts.push('<option value="none">未发现串口设备</option>');
    ports.forEach((port, i) => {
      opts.push(`<option value="${i}">${escapeHtml(SerialManager.describePort(port, i))}</option>`);
    });
  } else {
    opts.push(ports.length
      ? '<option value="new">选择新串口设备…</option>'
      : '<option value="new">点此选择设备…</option>');
    ports.forEach((port, i) => {
      opts.push(`<option value="${i}">${escapeHtml(SerialManager.describePort(port, i))}</option>`);
    });
  }
  el.portSelect.innerHTML = opts.join('');

  const keepable = [...el.portSelect.options].some((o) => o.value === prev);
  if (ports.length && keepable) el.portSelect.value = prev;
  else if (ports.length) el.portSelect.value = '0';

  el.btnConnect.disabled = manager.backend === 'none';

  if (manager.backend === 'none') {
    el.connHint.textContent = '当前浏览器不支持 Web Serial,可先用模拟设备体验。';
  } else if (bridge) {
    el.connHint.textContent = ports.length
      ? `本地桥接已列出 ${ports.length} 个系统串口,选好后点「连接串口」。`
      : '未发现串口设备,检查 USB 连接与驱动后点右上角刷新。';
  } else if (ports.length) {
    el.connHint.textContent = `发现 ${ports.length} 个已授权端口,可直接连接。`;
  } else {
    el.connHint.textContent = '尚未授权端口,点「连接串口」在弹出的选择框里勾选设备。';
  }
}

/** 把 Web Serial 的异常翻译成可执行的提示:多数失败是权限、占用或未选设备。 */
function describeConnectError(err) {
  switch (err?.name) {
    case 'NotFoundError':
      return '未选择设备(选择框已关闭)';
    case 'SecurityError':
      return '浏览器拦截了串口权限:请用 http://127.0.0.1 或 https 打开本页';
    case 'NetworkError':
      return '串口打开失败:设备可能已被其他程序占用';
    case 'InvalidStateError':
      return '串口已处于打开状态,请先关闭占用它的程序';
    case 'NotAllowedError':
      return '需要用户点击才能申请串口权限';
    default:
      return err?.message || '连接失败';
  }
}

async function toggleConnect() {
  if (manager.state === 'open') {
    await manager.disconnect();
    return;
  }
  if (manager.state !== 'idle') return;

  const cfg = readConfig();
  let port = null;
  const choice = el.portSelect.value;
  if (choice === 'none') {
    setStatus('没有可用的串口设备', true);
    return;
  }
  if (choice !== 'new') {
    await manager.refreshPorts();
    port = manager.granted[Number(choice)] || null;
    if (!port) {
      setStatus('端口已失效,请重新选择', true);
      return;
    }
  }

  try {
    await manager.connect({ ...cfg, port });
  } catch (err) {
    const msg = describeConnectError(err);
    setStatus(msg, true);
    logview.addSystem(msg);
  }
}

async function toggleMock() {
  if (manager.state === 'open') {
    await manager.disconnect();
    return;
  }
  if (manager.state !== 'idle') return;
  try {
    await manager.connect({ mock: true });
  } catch (err) {
    setStatus(err?.message || '模拟设备启动失败', true);
  }
}

/* ---------------- 统计与速率图 ---------------- */

const chart = {
  rx: new Array(64).fill(0),
  tx: new Array(64).fill(0),
  lastRx: 0,
  lastTx: 0,
};

function drawChart() {
  const canvas = el.rateChart;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = rect.width;
  const h = rect.height;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const css = getComputedStyle(document.documentElement);
  const cRx = css.getPropertyValue('--accent').trim() || '#35d39a';
  const cTx = css.getPropertyValue('--accent-2').trim() || '#4ea8ff';
  const cGrid = css.getPropertyValue('--line-soft').trim() || '#171e29';
  const cRxTop = css.getPropertyValue('--chart-rx-top').trim() || 'rgba(53,211,154,.20)';
  const cRxBottom = css.getPropertyValue('--chart-rx-bottom').trim() || 'rgba(53,211,154,0)';
  const cTxTop = css.getPropertyValue('--chart-tx-top').trim() || 'rgba(78,168,255,.18)';
  const cTxBottom = css.getPropertyValue('--chart-tx-bottom').trim() || 'rgba(78,168,255,0)';

  ctx.strokeStyle = cGrid;
  ctx.lineWidth = 1;
  for (let i = 1; i <= 2; i += 1) {
    const y = 4 + (h - 8) * (i / 3);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  const peak = Math.max(32, ...chart.rx, ...chart.tx);
  const n = chart.rx.length;

  const plot = (values, color, top, bottom) => {
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let i = 0; i < n; i += 1) {
      ctx.lineTo((i / (n - 1)) * w, h - 4 - (values[i] / peak) * (h - 12));
    }
    ctx.lineTo(w, h);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, top);
    grad.addColorStop(1, bottom);
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    for (let i = 0; i < n; i += 1) {
      const x = (i / (n - 1)) * w;
      const y = h - 4 - (values[i] / peak) * (h - 12);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  };

  plot(chart.rx, cRx, cRxTop, cRxBottom);
  plot(chart.tx, cTx, cTxTop, cTxBottom);
}

setInterval(() => {
  const drx = Math.max(0, manager.rxBytes - chart.lastRx);
  const dtx = Math.max(0, manager.txBytes - chart.lastTx);
  chart.lastRx = manager.rxBytes;
  chart.lastTx = manager.txBytes;
  chart.rx.push(drx);
  chart.rx.shift();
  chart.tx.push(dtx);
  chart.tx.shift();
  drawChart();
  el.rateBadge.textContent = `${formatBytes(drx + dtx)}/s`;
}, 1000);

setInterval(() => {
  el.mRx.textContent = formatBytes(manager.rxBytes);
  el.mTx.textContent = formatBytes(manager.txBytes);
  el.mFrames.textContent = String(manager.rxFrames);
  el.mUptime.textContent = formatDuration(manager.startedAt ? Date.now() - manager.startedAt : 0);
}, 400);

/* ---------------- 日志工具条 ---------------- */

el.viewMode.addEventListener('click', (event) => {
  const btn = event.target.closest('[data-mode]');
  if (!btn) return;
  for (const b of el.viewMode.querySelectorAll('[data-mode]')) b.classList.toggle('active', b === btn);
  logview.setMode(btn.dataset.mode);
  saveForm();
});

el.search.addEventListener('input', () => {
  const { matched, total } = logview.filter(el.search.value);
  el.searchCount.textContent = el.search.value.trim() ? `${matched}/${total}` : '';
});

el.btnTs.addEventListener('click', () => {
  const on = el.btnTs.classList.toggle('active');
  logview.setShowTs(on);
  saveForm();
});

function togglePause() {
  paused = !paused;
  logview.setPaused(paused);
  el.btnPause.dataset.on = String(paused);
  el.btnPause.querySelector('use').setAttribute('href', paused ? '#i-play' : '#i-pause');
  el.btnPause.querySelector('span').textContent = paused ? '继续' : '暂停';
  setStatus(paused ? '已暂停刷新' : '已恢复刷新');
}

el.btnPause.addEventListener('click', togglePause);
el.btnClear.addEventListener('click', () => {
  logview.clear();
  setStatus('日志已清空');
});

el.btnExport.addEventListener('click', () => {
  const text = logview.exportText({ port: manager.label || '未连接', config: cfgLabel() });
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const d = new Date();
  const pad = (v) => String(v).padStart(2, '0');
  a.href = url;
  a.download = `serial-log-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-`
    + `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.txt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  setStatus(`已导出 ${logview.entries.length} 帧日志`);
});

el.logBody.addEventListener('scroll', () => {
  const far = el.logBody.scrollHeight - el.logBody.scrollTop - el.logBody.clientHeight > 120;
  el.jumpBottom.classList.toggle('hidden', !far);
}, { passive: true });

el.jumpBottom.addEventListener('click', () => {
  logview.scrollToBottom();
  el.jumpBottom.classList.add('hidden');
});

/* ---------------- 表单与连接 ---------------- */

el.btnConnect.addEventListener('click', toggleConnect);
el.btnMock.addEventListener('click', toggleMock);
el.btnRefreshPorts.addEventListener('click', () => {
  refreshPortList();
  setStatus('端口列表已刷新');
});

for (const node of [el.baud, el.dataBits, el.parity, el.stopBits, el.flow]) {
  node.addEventListener('change', () => {
    el.flowPill.textContent = cfgLabel();
    el.sbCfg.textContent = cfgLabel();
    saveForm();
  });
}

el.baud.addEventListener('blur', () => {
  const cfg = readConfig();
  el.baud.value = String(cfg.baudRate);
  saveForm();
});

el.dtr.addEventListener('change', () => manager.setSignals({ dtr: el.dtr.checked }));
el.rts.addEventListener('change', () => manager.setSignals({ rts: el.rts.checked }));

el.portSelect.addEventListener('change', () => {
  if (el.portSelect.value === 'new') {
    // 选中占位项等同于“选择设备”,直接进入授权流程,省掉再点一次连接
    toggleConnect();
  } else {
    setStatus('端口已选择,点「连接串口」');
  }
});

/* ---------------- 发送区标签 ---------------- */

el.composerTabs.addEventListener('click', (event) => {
  const tab = event.target.closest('[data-tab]');
  if (!tab) return;
  const name = tab.dataset.tab;
  for (const t of el.composerTabs.querySelectorAll('[data-tab]')) t.classList.toggle('active', t === tab);
  for (const panel of document.querySelectorAll('.panel[data-panel]')) {
    panel.classList.toggle('hidden', panel.dataset.panel !== name);
  }
  if (name === 'quick') el.quickName.focus();
});

/* ---------------- 外观:主题与显示大小 ---------------- */

function normalizeTheme(theme) {
  return THEMES.some((item) => item.id === theme) ? theme : 'dark';
}

function normalizeScale(value) {
  if (value === null || value === undefined || value === '') return 100;
  const n = Number(value);
  if (!Number.isFinite(n)) return 100;
  const clamped = Math.min(SCALE_MAX, Math.max(SCALE_MIN, n));
  return Math.round(clamped / SCALE_STEP) * SCALE_STEP;
}

function renderThemeOptions() {
  el.themeGrid.innerHTML = THEMES.map((theme) => {
    const { bg, panel, accent, accent2, txt } = theme.sw;
    const swatch = `--sw-bg:${bg};--sw-panel:${panel};--sw-accent:${accent};--sw-accent2:${accent2};--sw-txt:${txt}`;
    return `<button type="button" class="theme-card" data-theme-id="${theme.id}" aria-pressed="false" title="切换到${theme.name}" style="${swatch}">`
      + '<span class="theme-prev" aria-hidden="true"><i class="tp-side"></i><i class="tp-main"><b class="tp-line"></b><b class="tp-line tp-short"></b><span class="tp-foot"><b class="f1"></b><b class="f2"></b></span></i></span>'
      + `<span class="theme-name">${theme.name}</span></button>`;
  }).join('');
}

function markActiveTheme(theme) {
  for (const card of el.themeGrid.querySelectorAll('[data-theme-id]')) {
    const active = card.dataset.themeId === theme;
    card.classList.toggle('active', active);
    card.setAttribute('aria-pressed', String(active));
  }
}

function applyTheme(theme, persist = true) {
  currentTheme = normalizeTheme(theme);
  document.documentElement.dataset.theme = currentTheme;
  markActiveTheme(currentTheme);
  drawChart();
  if (persist) saveForm();
}

// CSS zoom 只改视觉尺寸,媒体查询仍按未缩放视口判断;用等效布局宽度自己打标记驱动紧凑布局。
function updateResponsiveLayout() {
  const root = document.documentElement;
  const zoom = currentScale / 100;
  const layoutWidth = window.innerWidth / zoom;
  const layoutHeight = window.innerHeight / zoom;
  // 视口单位不感知 CSS zoom,把等效布局尺寸交给 CSS,弹层/侧栏高度才不会被二次放大
  root.style.setProperty('--layout-w', `${layoutWidth}px`);
  root.style.setProperty('--layout-h', `${layoutHeight}px`);
  root.toggleAttribute('data-compact', layoutWidth <= 980);
  root.toggleAttribute('data-xs', layoutWidth <= 620);
  root.toggleAttribute('data-tight', layoutWidth <= 340);
  root.toggleAttribute('data-tiny', layoutWidth <= 300);
  root.toggleAttribute('data-nano', layoutWidth <= 220);
}

function applyScale(value, persist = true) {
  currentScale = normalizeScale(value);
  document.documentElement.style.zoom = String(currentScale / 100);
  el.scaleRange.value = String(currentScale);
  el.scaleRange.setAttribute('aria-valuetext', `${currentScale}%`);
  el.scaleValue.textContent = `${currentScale}%`;
  for (const btn of el.scalePresets.querySelectorAll('[data-scale]')) {
    const active = Number(btn.dataset.scale) === currentScale;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
  updateResponsiveLayout();
  drawChart();
  if (persist) saveForm();
}

function setAppearanceOpen(open) {
  const hadFocus = !el.appearancePop.classList.contains('hidden') && el.appearancePop.contains(document.activeElement);
  el.appearancePop.classList.toggle('hidden', !open);
  el.btnAppearance.setAttribute('aria-expanded', String(open));
  if (!open && hadFocus) el.btnAppearance.focus();
}

el.btnAppearance.addEventListener('click', () => {
  setAppearanceOpen(el.appearancePop.classList.contains('hidden'));
});
el.themeGrid.addEventListener('click', (event) => {
  const card = event.target.closest('[data-theme-id]');
  if (card) applyTheme(card.dataset.themeId);
});
el.scaleRange.addEventListener('input', () => applyScale(el.scaleRange.value));
el.scalePresets.addEventListener('click', (event) => {
  const btn = event.target.closest('[data-scale]');
  if (btn) applyScale(Number(btn.dataset.scale));
});
// 点面板外部任意位置收起;面板内的点击由上面各自的处理器负责
document.addEventListener('click', (event) => {
  if (!event.target.closest('.appearance-wrap')) setAppearanceOpen(false);
});
window.addEventListener('resize', updateResponsiveLayout);

/* ---------------- 弹层 ---------------- */

function openHelp() {
  el.helpModal.classList.remove('hidden');
}
function closeHelp() {
  el.helpModal.classList.add('hidden');
}
el.btnHelp.addEventListener('click', openHelp);
el.btnHelpClose.addEventListener('click', closeHelp);
el.helpModal.addEventListener('click', (event) => {
  if (event.target === el.helpModal) closeHelp();
});

/* ---------------- 持久化 ---------------- */

function saveForm() {
  try {
    localStorage.setItem(CFG_KEY, JSON.stringify({
      baud: el.baud.value,
      dataBits: el.dataBits.value,
      parity: el.parity.value,
      stopBits: el.stopBits.value,
      flow: el.flow.value,
      eol: el.eol.value,
      repeatMs: el.repeatMs.value,
      theme: currentTheme,
      uiScale: currentScale,
      showTs: el.btnTs.classList.contains('active'),
      viewMode: logview.mode,
    }));
  } catch {
    /* 存储不可用时忽略 */
  }
}

function restoreForm() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(CFG_KEY) || '{}') || {};
  } catch {
    saved = {};
  }
  Object.assign(config, saved);

  el.baud.value = config.baud || '115200';
  el.dataBits.value = String(config.dataBits) === '7' ? '7' : '8';
  el.parity.value = ['none', 'even', 'odd'].includes(config.parity) ? config.parity : 'none';
  el.stopBits.value = String(config.stopBits) === '2' ? '2' : '1';
  el.flow.value = config.flow === 'hardware' ? 'hardware' : 'none';
  el.repeatMs.value = config.repeatMs || '1000';

  if (config.eol !== undefined) el.eol.value = config.eol;
  if (!el.eol.value && config.eol !== '') el.eol.value = '\r\n';

  const savedTheme = THEMES.some((item) => item.id === config.theme) ? config.theme : null;
  const theme = savedTheme || (window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  // 恢复阶段不写回,避免用尚未还原完成的表单值覆盖已保存配置
  applyTheme(theme, false);
  applyScale(config.uiScale, false);

  const showTs = config.showTs !== false;
  el.btnTs.classList.toggle('active', showTs);
  logview.setShowTs(showTs);

  const mode = config.viewMode === 'ascii' ? 'ascii' : 'hex';
  logview.setMode(mode);
  for (const b of el.viewMode.querySelectorAll('[data-mode]')) b.classList.toggle('active', b.dataset.mode === mode);
}

/* ---------------- 快捷键 ---------------- */

document.addEventListener('keydown', (event) => {
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  if (mod && key === 'k') {
    event.preventDefault();
    logview.clear();
    setStatus('日志已清空');
  } else if (mod && key === 'p') {
    event.preventDefault();
    togglePause();
  } else if (event.key === 'Escape') {
    if (!el.appearancePop.classList.contains('hidden')) setAppearanceOpen(false);
    else if (!el.helpModal.classList.contains('hidden')) closeHelp();
    else if (manager.state === 'open') manager.disconnect();
  }
});

/* ---------------- 初始化 ---------------- */

const ua = navigator.userAgent.match(/(Edg|Chrome|Firefox|Safari)\/(\d+)/);
el.sbUa.textContent = ua ? `${ua[1]} ${ua[2]}` : 'Chromium';

renderThemeOptions();
restoreForm();
setConnectButton('idle');
// 后端要探测过才知道能不能连:本地桥接可用时,没有 navigator.serial 也不算不可用
refreshPortList().then(() => {
  el.portSelect.disabled = manager.backend === 'none';
  setStatus('就绪');
});

if (window.ResizeObserver) {
  new ResizeObserver(() => drawChart()).observe(el.rateChart);
}
drawChart();

// 主脚本跑到这里说明模块加载与初始化都正常,内联诊断据此判断是否需要报错。
window.__appReady = true;
document.documentElement.dataset.appReady = '1';

// ?demo=1 直接进入模拟设备,便于分享演示或做 UI 自检。
if (new URLSearchParams(location.search).get('demo') === '1') {
  manager.connect({ mock: true }).catch(() => {});
}
