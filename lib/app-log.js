'use strict';
/**
 * 主进程持久化日志（userData/logs/app.log）。
 *
 * 背景（2026-12-07 排查“识别任务自行中断”）：打包后的程序没有控制台，主进程、渲染层与 AI 工作进程的
 * 全部输出都直接丢弃，线上问题无从取证——这次只能靠隔离沙盒完整复现才定位到工作进程静默崩溃。
 * 现在把 console.log/info/warn/error、渲染层转发的报错、AI 工作进程的退出码统一带时间戳写入日志文件，
 * 超过 8MB 自动轮转（只保留 app.log 与 app.1.log），不会无限增长。
 */
const fs = require('fs');
const path = require('path');

const MAX_BYTES = 8 * 1024 * 1024;
let dir = null;
let file = null;
let bytes = 0;
let enabled = false;
let writes = 0;
let queue = Promise.resolve();

function fmt(x) {
  if (x instanceof Error) return (x && x.stack) || String(x);
  if (typeof x === 'string') return x;
  if (x === undefined) return 'undefined';
  let s;
  try { s = JSON.stringify(x); } catch (e) { s = String(x); }
  return s.length > 4000 ? s.slice(0, 4000) + '…' : s;
}

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function rotateIfNeeded() {
  if (bytes < MAX_BYTES) return;
  try {
    const oldest = path.join(dir, 'app.1.log');
    const prev = path.join(dir, 'app.0.log');
    try { if (fs.existsSync(oldest)) fs.unlinkSync(oldest); } catch (e) {}
    try { if (fs.existsSync(prev)) fs.renameSync(prev, oldest); } catch (e) {}
    // 当前文件改名为 app.0.log，后续写入重新从 app.log 开始
    fs.renameSync(file, prev);
    bytes = 0;
  } catch (e) { /* 轮转失败不影响功能 */ }
}

function write(level, args) {
  if (!enabled) return;
  const line = `[${stamp()}] [${level}] ${args.map(fmt).join(' ')}\n`;
  bytes += Buffer.byteLength(line);
  queue = queue.then(() => fs.promises.appendFile(file, line)).catch(() => {});
  if (++writes % 200 === 0) rotateIfNeeded();
}

/** 初始化日志目录与文件（幂等）。 */
function init(logDir) {
  try {
    dir = logDir;
    file = path.join(dir, 'app.log');
    fs.mkdirSync(dir, { recursive: true });
    bytes = fs.existsSync(file) ? fs.statSync(file).size : 0;
    enabled = true;
    rotateIfNeeded();
    return file;
  } catch (e) {
    enabled = false;
    return null;
  }
}

/**
 * 接管 console.log/info/warn/error：原样输出到控制台（开发模式可见），同时写入日志文件。
 * 只应调用一次。
 */
function install(logDir) {
  const target = init(logDir);
  for (const [name, level] of [['log', 'INFO'], ['info', 'INFO'], ['warn', 'WARN'], ['error', 'ERROR']]) {
    const orig = console[name].bind(console);
    console[name] = (...a) => {
      try { orig(...a); } catch (e) {}
      write(level, a);
    };
  }
  if (target) write('INFO', [`[log] 日志文件: ${target}`]);
  return target;
}

module.exports = { init, install, write };
