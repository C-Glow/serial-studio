/**
 * 发送面板:ASCII/HEX 构造、校验和、历史、循环发送、快捷指令。
 */
import { textToBytes, hexToBytes, appendChecksum, bytesToHex } from './format.js';

const HISTORY_KEY = 'serial-studio:history';
const QUICK_KEY = 'serial-studio:quick';
const MAX_HISTORY = 60;

const DEFAULT_QUICKS = [
  { name: 'AT 测试', body: 'AT', mode: 'ascii' },
  { name: '设备信息', body: 'ATI', mode: 'ascii' },
  { name: '运行状态', body: 'STAT', mode: 'ascii' },
  { name: '软复位', body: 'RESET', mode: 'ascii' },
];

function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 隐私模式下写入失败不影响使用 */
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export class SendPanel {
  /**
   * @param {object} opts
   * @param {Record<string, HTMLElement>} opts.dom
   * @param {(bytes: Uint8Array) => Promise<void>} opts.onSend
   */
  constructor({ dom, onSend }) {
    this.dom = dom;
    this.onSend = onSend;
    this.mode = 'ascii';
    this.history = load(HISTORY_KEY, []);
    this.historyIndex = -1;
    this.quicks = load(QUICK_KEY, DEFAULT_QUICKS);
    this.repeatOn = false;
    this.repeatTimer = 0;
    this.connected = false;
    this._flashTimer = 0;
    this._bind();
    this._renderQuicks();
    this.updatePreview();
  }

  /* ---------------- 构造 ---------------- */

  checksumKind() {
    return this.dom.checksum?.value || 'none';
  }

  buildPayload() {
    const raw = this.dom.input.value;
    if (this.mode === 'hex') {
      // HEX 模式按字节精确发送,不追加行尾,避免误加 0x0D 0x0A。
      return appendChecksum(hexToBytes(raw), this.checksumKind());
    }
    // 空输入不发送纯行尾,避免误触发设备的空命令帧。
    if (raw === '') return new Uint8Array(0);
    const text = raw + (this.dom.eol.value || '');
    return appendChecksum(textToBytes(text), this.checksumKind());
  }

  updatePreview() {
    const info = this.dom.inputInfo;
    if (!info) return;
    try {
      const bytes = this.buildPayload();
      info.textContent = `${bytes.length} B`;
      info.classList.remove('invalid');
    } catch (err) {
      info.textContent = err.message;
      info.classList.add('invalid');
    }
  }

  /* ---------------- 发送 ---------------- */

  async sendCurrent(opts = {}) {
    let bytes;
    try {
      bytes = this.buildPayload();
    } catch (err) {
      this.flash(err.message, true);
      return false;
    }
    if (!bytes.length) {
      if (!opts.silent) this.flash('内容为空', true);
      return false;
    }
    if (!this.connected) {
      this.flash('串口未连接', true);
      this.setRepeat(false);
      return false;
    }
    try {
      await this.onSend(bytes);
      if (this.mode === 'ascii' && this.dom.input.value.trim()) {
        this.pushHistory(this.dom.input.value);
      }
      if (!opts.silent) this.flash(`已发送 ${bytes.length} B`);
      return true;
    } catch (err) {
      this.flash(err?.message || '发送失败', true);
      this.setRepeat(false);
      return false;
    }
  }

  flash(text, isError = false) {
    const el = this.dom.sendState;
    if (!el) return;
    clearTimeout(this._flashTimer);
    el.textContent = text;
    el.classList.toggle('is-error', isError);
    this._flashTimer = setTimeout(() => {
      el.textContent = '就绪';
      el.classList.remove('is-error');
    }, 2200);
  }

  pushHistory(value) {
    const v = value.trim();
    if (!v) return;
    this.history = [v, ...this.history.filter((h) => h !== v)].slice(0, MAX_HISTORY);
    this.historyIndex = -1;
    save(HISTORY_KEY, this.history);
  }

  cycleHistory(dir) {
    if (!this.history.length) return;
    if (this.historyIndex === -1) {
      this.historyIndex = dir < 0 ? this.history.length - 1 : 0;
    } else {
      this.historyIndex += dir;
    }
    if (this.historyIndex < 0) this.historyIndex = 0;
    if (this.historyIndex >= this.history.length) {
      this.historyIndex = -1;
      this.dom.input.value = '';
    } else {
      this.dom.input.value = this.history[this.historyIndex];
    }
    this.autoGrow();
    this.updatePreview();
  }

  /* ---------------- 循环发送 ---------------- */

  setRepeat(on) {
    const want = Boolean(on) && this.connected;
    if (this.dom.repeat) this.dom.repeat.checked = want;
    if (!want) {
      this.repeatOn = false;
      clearTimeout(this.repeatTimer);
      this.repeatTimer = 0;
      return;
    }
    if (this.repeatOn) return;
    this.repeatOn = true;
    this._loop();
  }

  async _loop() {
    if (!this.repeatOn) return;
    await this.sendCurrent({ silent: true });
    if (!this.repeatOn) return;
    const ms = Math.max(10, Number(this.dom.repeatMs?.value) || 1000);
    this.repeatTimer = setTimeout(() => this._loop(), ms);
  }

  setConnected(connected) {
    this.connected = Boolean(connected);
    if (this.dom.btnSend) this.dom.btnSend.disabled = !this.connected;
    if (!this.connected) this.setRepeat(false);
  }

  /* ---------------- 快捷指令 ---------------- */

  _renderQuicks() {
    const list = this.dom.quickList;
    if (!list) return;
    if (!this.quicks.length) {
      list.innerHTML = '<p class="hint">还没有快捷指令,在下方添加常用命令。</p>';
      return;
    }
    list.innerHTML = this.quicks
      .map((q, i) => {
        const preview = q.mode === 'hex'
          ? `HEX · ${bytesToHex(hexToBytesSafe(q.body), { limit: 12 })}`
          : q.body.replace(/\n/g, '⏎');
        return `<div class="quick-item" data-index="${i}">
          <button class="quick-send" data-action="send" title="点击发送">
            <span class="qn">${escapeHtml(q.name)}</span>
            <span class="qb">${escapeHtml(preview)}</span>
          </button>
          <button class="quick-del" data-action="del" title="删除" aria-label="删除">
            <svg class="icon" viewBox="0 0 24 24" style="width:12px;height:12px">
              <use href="#i-close"/>
            </svg>
          </button>
        </div>`;
      })
      .join('');
  }

  addQuick() {
    const name = this.dom.quickName.value.trim();
    const body = this.dom.quickBody.value;
    const mode = this.dom.quickMode.value;
    if (!name) return this.flash('请填写指令名称', true);
    if (!body.trim()) return this.flash('请填写指令内容', true);
    if (mode === 'hex') {
      try {
        hexToBytes(body);
      } catch (err) {
        return this.flash(err.message, true);
      }
    }
    this.quicks.push({ name, body, mode });
    save(QUICK_KEY, this.quicks);
    this.dom.quickName.value = '';
    this.dom.quickBody.value = '';
    this._renderQuicks();
    this.flash(`已添加快捷指令「${name}」`);
  }

  async sendQuick(index) {
    const q = this.quicks[index];
    if (!q) return;
    let bytes;
    try {
      bytes = q.mode === 'hex' ? hexToBytes(q.body) : textToBytes(q.body + (this.dom.eol.value || ''));
    } catch (err) {
      return this.flash(err.message, true);
    }
    if (!bytes.length) return this.flash('指令内容为空', true);
    if (!this.connected) return this.flash('串口未连接', true);
    try {
      await this.onSend(bytes);
      this.flash(`已发送「${q.name}」`);
    } catch (err) {
      this.flash(err?.message || '发送失败', true);
    }
  }

  removeQuick(index) {
    this.quicks.splice(index, 1);
    save(QUICK_KEY, this.quicks);
    this._renderQuicks();
  }

  /* ---------------- 事件 ---------------- */

  autoGrow() {
    const el = this.dom.input;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 38), 148)}px`;
  }

  _bind() {
    const d = this.dom;

    d.input.addEventListener('input', () => {
      this.autoGrow();
      this.updatePreview();
    });

    d.input.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      const plain = !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
      if (event.key === 'ArrowUp' && plain && !d.input.value.includes('\n')) {
        event.preventDefault();
        this.cycleHistory(-1);
      } else if (event.key === 'ArrowDown' && plain && !d.input.value.includes('\n')) {
        event.preventDefault();
        this.cycleHistory(1);
      } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        this.sendCurrent();
      }
    });

    d.btnSend.addEventListener('click', () => this.sendCurrent());

    d.sendMode.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-send-mode]');
      if (!btn) return;
      this.mode = btn.dataset.sendMode;
      for (const b of d.sendMode.querySelectorAll('[data-send-mode]')) {
        b.classList.toggle('active', b === btn);
      }
      if (d.eol) d.eol.disabled = this.mode === 'hex';
      this.updatePreview();
    });

    d.eol.addEventListener('change', () => this.updatePreview());
    d.checksum?.addEventListener('change', () => this.updatePreview());

    d.repeat.addEventListener('change', () => this.setRepeat(d.repeat.checked));

    d.btnQuickAdd.addEventListener('click', () => this.addQuick());
    d.quickBody?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.addQuick();
      }
    });

    d.quickList.addEventListener('click', (event) => {
      const item = event.target.closest('.quick-item');
      if (!item) return;
      const index = Number(item.dataset.index);
      const action = event.target.closest('[data-action]')?.dataset.action;
      if (action === 'del') this.removeQuick(index);
      else this.sendQuick(index);
    });

    this.autoGrow();
  }
}

function hexToBytesSafe(body) {
  try {
    return hexToBytes(body);
  } catch {
    return new Uint8Array(0);
  }
}
