/**
 * 日志视图:环形保留、HEX/ASCII 切换、过滤高亮、导出。
 * 只操作传入的 DOM 节点,不依赖具体页面结构。
 */
import { bytesToHex, bytesToText, formatClock } from './format.js';

const MAX_ENTRIES = 2000;

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function highlight(text, query) {
  if (!query) return escapeHtml(text);
  const lower = text.toLowerCase();
  let out = '';
  let from = 0;
  for (;;) {
    const idx = lower.indexOf(query, from);
    if (idx === -1) {
      out += escapeHtml(text.slice(from));
      return out;
    }
    out += escapeHtml(text.slice(from, idx));
    out += `<mark>${escapeHtml(text.slice(idx, idx + query.length))}</mark>`;
    from = idx + query.length;
  }
}

export class LogView {
  constructor({ list, body, empty, max = MAX_ENTRIES }) {
    this.list = list;
    this.body = body;
    this.empty = empty;
    this.max = max;

    this.entries = [];
    this.mode = 'hex';
    this.showTs = true;
    this.query = '';
    this.paused = false;
    this.follow = true;

    this._onScroll = () => this._detectFollow();
    this.body.addEventListener('scroll', this._onScroll, { passive: true });
    this._syncEmpty();
  }

  _detectFollow() {
    const { scrollTop, scrollHeight, clientHeight } = this.body;
    this.follow = scrollHeight - scrollTop - clientHeight < 36;
    if (this.follow) this.hideJump?.();
  }

  setJumpHandler(fn) {
    this.hideJump = fn;
  }

  add(dir, bytes, ts = new Date()) {
    const text = bytesToText(bytes);
    const entry = {
      dir,
      bytes,
      clock: formatClock(ts),
      hex: bytesToHex(bytes),
      text,
      hexLower: null,
      textLower: null,
      srcHex: '',
      srcText: '',
    };
    entry.srcHex = entry.hex;
    entry.srcText = text;
    entry.hexLower = entry.hex.toLowerCase();
    entry.textLower = text.toLowerCase();

    this.entries.push(entry);
    this._trim();

    if (!this.paused && this._match(entry)) {
      this._appendHtml(this._rowHtml(entry));
    }
    this._syncEmpty();
    if (this.follow && !this.paused) this.scrollToBottom();
  }

  addSystem(text, tone = 'sys') {
    const entry = {
      dir: tone,
      bytes: null,
      clock: formatClock(new Date()),
      hex: '',
      text,
      hexLower: '',
      textLower: text.toLowerCase(),
      srcHex: '',
      srcText: text,
    };
    this.entries.push(entry);
    this._trim();
    if (!this.paused && this._match(entry)) this._appendHtml(this._rowHtml(entry));
    this._syncEmpty();
    if (this.follow && !this.paused) this.scrollToBottom();
  }

  _appendHtml(html) {
    this.list.insertAdjacentHTML('beforeend', html);
  }

  _trim() {
    const overflow = this.entries.length - this.max;
    if (overflow <= 0) return;
    this.entries.splice(0, overflow);
    if (!this.paused) {
      for (let i = 0; i < overflow; i += 1) {
        const first = this.list.firstElementChild;
        if (!first) break;
        first.remove();
      }
    }
  }

  _match(entry) {
    if (!this.query) return true;
    return entry.hexLower.includes(this.query) || entry.textLower.includes(this.query);
  }

  _rowHtml(entry) {
    if (entry.dir === 'sys') {
      const body = highlight(entry.text, this.query);
      return `<div class="log-row sys${this.showTs ? '' : ' no-ts'}">`
        + `<span class="ts">${entry.clock}</span>`
        + `<span class="dir">SYS</span>`
        + `<span class="body">${body}</span></div>`;
    }

    const hex = highlight(entry.hex, this.query);
    let asciiText = entry.text;
    let tail = '';
    const trail = asciiText.match(/\n+$/);
    if (trail) {
      asciiText = asciiText.slice(0, -trail[0].length);
      tail = '<span class="nl">↵</span>';
    }
    const asc = highlight(asciiText, this.query) + tail;

    return `<div class="log-row ${entry.dir}${this.showTs ? '' : ' no-ts'}">`
      + `<span class="ts">${entry.clock}</span>`
      + `<span class="dir">${entry.dir.toUpperCase()}</span>`
      + `<span class="body"><span class="hex">${hex}</span><span class="asc">${asc}</span>`
      + `<span class="len">${entry.bytes.length}B</span></span></div>`;
  }

  _syncEmpty() {
    const isEmpty = this.entries.length === 0;
    this.empty?.classList.toggle('hidden', !isEmpty);
  }

  scrollToBottom() {
    this.body.scrollTop = this.body.scrollHeight;
    this.follow = true;
  }

  setMode(mode) {
    if (mode !== 'hex' && mode !== 'ascii') return;
    this.mode = mode;
    this.list.dataset.mode = mode;
  }

  setShowTs(show) {
    this.showTs = Boolean(show);
    this._renderAll();
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
    if (!this.paused) this._renderAll();
  }

  /** @returns {{matched:number, total:number}} */
  filter(query) {
    this.query = String(query || '').trim().toLowerCase();
    this._renderAll();
    let matched = 0;
    for (const e of this.entries) if (this._match(e)) matched += 1;
    return { matched, total: this.entries.length };
  }

  _renderAll() {
    const parts = [];
    for (const entry of this.entries) {
      if (!this._match(entry)) continue;
      parts.push(this._rowHtml(entry));
    }
    this.list.innerHTML = parts.join('');
    this._syncEmpty();
    if (this.follow) this.scrollToBottom();
  }

  clear() {
    this.entries = [];
    this.list.innerHTML = '';
    this._syncEmpty();
    this.follow = true;
  }

  /** 生成可下载文本,按当前显示模式与过滤条件。 */
  exportText(meta = {}) {
    const stamp = new Date();
    const lines = [
      '# Serial Studio 串口日志',
      `# 导出时间: ${stamp.toLocaleString('zh-CN')}`,
      `# 端口: ${meta.port || '未连接'}   参数: ${meta.config || ''}   格式: ${this.mode.toUpperCase()}`,
      `# 记录: ${this.entries.length} 帧${this.query ? `(过滤: ${this.query})` : ''}`,
      '',
    ];
    for (const e of this.entries) {
      if (!this._match(e)) continue;
      if (e.dir === 'sys') {
        lines.push(`[${e.clock}] SYS           ${e.text.replace(/\n/g, '\\n')}`);
        continue;
      }
      const body = this.mode === 'hex' ? e.hex : e.text.replace(/\n/g, '\\n').replace(/\r/g, '');
      lines.push(`[${e.clock}] ${e.dir.toUpperCase()} ${String(e.bytes.length).padStart(5)}B  ${body}`);
    }
    return `${lines.join('\n')}\n`;
  }
}
