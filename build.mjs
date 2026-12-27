/**
 * 把 js/ 下的 ES module 合并内联进 index.html。
 *
 * 为什么需要内联:部分浏览器扩展会拦截本地页面的外部脚本请求
 * (控制台表现为 net::ERR_BLOCKED_BY_CLIENT),一旦 app.js 被拦,
 * 整个界面就只剩静态骨架。内联后页面不再发起 JS 请求,扩展无从拦截。
 *
 * 用法:node build.mjs
 * 源文件仍是 js/*.js,内联结果写回 index.html,替换 <script src> 标记。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(fileURLToPath(import.meta.url));
const ORDER = ['format.js', 'serial.js', 'logview.js', 'send.js', 'app.js'];
const START = '<!-- build:inline-js:start -->';
const END = '<!-- build:inline-js:end -->';

/** 把单个模块改写成 IIFE:去掉 import/export,依赖与产出统一走共享命名空间 SS。 */
function wrap(name, source) {
  const exported = [];
  const body = source
    .replace(/^import\s*\{([^}]+)\}\s*from\s*['"][^'"]+['"];?[ \t]*$/gm, (_, names) => `const {${names}} = SS;`)
    .replace(/^export\s+((?:async\s+)?function|class)\s+(\w+)/gm, (_, kind, id) => {
      exported.push(id);
      return `${kind} ${id}`;
    })
    .replace(/^export\s+const\s+(\w+)/gm, (_, id) => {
      exported.push(id);
      return `const ${id}`;
    });

  if (/^\s*(import|export)\s/m.test(body)) {
    throw new Error(`${name}: 仍有未处理的 import/export 语句,请检查模块写法`);
  }

  const tail = exported.map((id) => `  SS.${id} = ${id};`).join('\n');
  return `/* ===== ${name} ===== */\n(() => {\n  'use strict';\n${body.trim()}\n${tail ? `\n${tail}\n` : ''}})();\n`;
}

const parts = ORDER.map((file) => wrap(file, readFileSync(join(root, 'js', file), 'utf8')));
const banner = [
  '// 本段由 build.mjs 从 js/*.js 生成,请改源文件后重新执行 node build.mjs。',
  'const SS = {};',
  ...parts,
  'window.__appReady = true;',
  "document.documentElement.dataset.appReady = '1';",
].join('\n');

const htmlPath = join(root, 'index.html');
const html = readFileSync(htmlPath, 'utf8');
const block = `${START}\n<script>\n${banner}\n</script>\n${END}`;
const pattern = new RegExp(`${START}[\\s\\S]*?${END}`);
if (!pattern.test(html)) throw new Error('index.html 里找不到内联标记,先补上 build:inline-js 注释');

writeFileSync(htmlPath, html.replace(pattern, block), 'utf8');
console.log(`inlined ${ORDER.length} modules, ${(banner.length / 1024).toFixed(1)} KB`);
