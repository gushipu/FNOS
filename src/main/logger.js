'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app } = require('electron');

const MAX_FILES = 7;
/* 3.7.0 BUG-STO-3：日志读取只允许从尾部加载这么多字节，避免整文件同步读取 */
const MAX_READ_BYTES = 2 * 1024 * 1024;
let logDir = '';
let current = '';
let stream = null;
let fallbackUsed = false;

function pad(n) {
  return String(n).padStart(2, '0');
}

function stamp(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function time(d) {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function prune() {
  try {
    if (!logDir || !fs.existsSync(logDir)) return;
    const files = fs.readdirSync(logDir)
      .filter((name) => /^app-\d{4}-\d{2}-\d{2}\.log$/.test(name))
      .sort();
    while (files.length > MAX_FILES) {
      const name = files.shift();
      /* 3.7.0 BUG-STO-4：单条删除独立 try/catch，被占用时跳过，不能中断后续清理 */
      try {
        fs.unlinkSync(path.join(logDir, name));
      } catch (err) { /* 单个文件删除失败不影响其它轮转文件 */ }
    }
  } catch (err) { /* 清理失败不影响主流程 */ }
}

/* 3.7.0 BUG-STO-1：写日志的流必须自己吃掉 error 事件。
   Node 对没有 error 监听的流会直接抛出，磁盘满/目录被安全软件锁定都会把主进程打死，
   而"写日志"本身成了崩溃源，故障现场反而留不下证据。 */
function fallbackLogDir() {
  return path.join(os.tmpdir(), 'fnos-logs');
}

function openStream(dirPath, name) {
  const next = fs.createWriteStream(path.join(dirPath, name), { flags: 'a' });
  next.on('error', (err) => {
    if (stream === next) {
      current = '';
      stream = null;
    }
    /* 3.7.1 BUG-LOG-ERR：此前这里只把 current/stream 清空，既不告警也不重建，
       磁盘写满或日志目录被安全软件锁定后文件日志会静默丢失，故障现场什么都留不下。
       现在先打一条告警（此时只能走控制台，写流已经不可用），再尝试切到备用目录重建写流；
       备用目录同样失败时保留告警，绝不静默吞掉。 */
    const reason = (err && err.message) ? err.message : String(err || '未知错误');
    console.warn(`[logger] 日志写流异常（${dirPath}）：${reason}`);
    if (dirPath === fallbackLogDir()) {
      console.warn('[logger] 备用日志目录同样写入失败，后续日志仅输出到控制台');
      return;
    }
    try {
      const alt = fallbackLogDir();
      fs.mkdirSync(alt, { recursive: true });
      fs.accessSync(alt, fs.constants.W_OK);
      logDir = alt;
      current = name;
      stream = openStream(alt, name);
      console.warn(`[logger] 已切换到备用日志目录继续记录：${alt}`);
    } catch (err2) {
      current = '';
      stream = null;
      console.warn(`[logger] 备用日志目录不可写（${(err2 && err2.message) ? err2.message : String(err2)}），后续日志仅输出到控制台`);
    }
  });
  return next;
}

function ensure(date) {
  const name = `app-${stamp(date)}.log`;
  if (name === current && stream && !stream.destroyed) return;
  try {
    if (stream) stream.end();
    logDir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.accessSync(logDir, fs.constants.W_OK);
    current = name;
    stream = openStream(logDir, name);
    prune();
  } catch (err) {
    current = '';
    stream = null;
    /* 3.7.0 BUG-STO-1：日志目录不可写时降级到系统临时目录，保证还有留证能力 */
    if (fallbackUsed) return;
    fallbackUsed = true;
    try {
      logDir = fallbackLogDir();
      fs.mkdirSync(logDir, { recursive: true });
      current = name;
      stream = openStream(logDir, name);
    } catch (err2) {
      current = '';
      stream = null;
    }
  }
}

function write(level, scope, args) {
  const now = new Date();
  ensure(now);
  const body = args.map((item) => {
    if (item instanceof Error) return item.stack || item.message;
    if (typeof item === 'string') return item;
    try { return JSON.stringify(item); } catch (err) { return String(item); }
  }).join(' ');
  const line = `[${time(now)}] [${level}] [${scope}] ${body}`;
  if (level === 'ERROR') console.error(line);
  else if (level === 'WARN') console.warn(line);
  else console.log(line);
  if (stream && !stream.destroyed) {
    try { stream.write(line + '\n'); } catch (err) { /* 忽略写入失败 */ }
  }
}

function create(scope) {
  return {
    info: (...args) => write('INFO', scope, args),
    warn: (...args) => write('WARN', scope, args),
    error: (...args) => write('ERROR', scope, args)
  };
}

function dir() {
  return logDir || path.join(app.getPath('userData'), 'logs');
}

/* 3.7.0 BUG-STO-3：读日志前先 stat，超过上限只按尾部定长读取，
   否则几十 MB 的日志被 readFileSync 一次性读进内存，主进程会卡住数百毫秒 */
function readTextCapped(file) {
  const stat = fs.statSync(file);
  if (stat.size <= MAX_READ_BYTES) return fs.readFileSync(file, 'utf8');
  const fd = fs.openSync(file, 'r');
  try {
    const start = stat.size - MAX_READ_BYTES;
    const buf = Buffer.allocUnsafe(MAX_READ_BYTES);
    const read = fs.readSync(fd, buf, 0, MAX_READ_BYTES, start);
    /* 首行可能是被截断的半行，直接丢弃 */
    return buf.slice(0, read).toString('utf8').replace(/^[^\n]*\n/, '');
  } finally {
    fs.closeSync(fd);
  }
}

function tail(limit) {
  const max = Math.max(1, Number(limit) || 400);
  try {
    const file = path.join(dir(), `app-${stamp(new Date())}.log`);
    if (!fs.existsSync(file)) return '';
    const lines = readTextCapped(file).split('\n');
    return lines.slice(-max).join('\n');
  } catch (err) {
    return '';
  }
}

function listFiles() {
  try {
    const root = dir();
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root)
      .filter((name) => /\.log$/i.test(name))
      .map((name) => {
        const full = path.join(root, name);
        let stat = { size: 0, mtimeMs: 0 };
        try { stat = fs.statSync(full); } catch (err) { /* ignore */ }
        return { name, size: stat.size, at: stat.mtimeMs };
      })
      .sort((a, b) => b.at - a.at);
  } catch (err) {
    return [];
  }
}

function readFile(name, options) {
  const opts = options || {};
  const file = path.join(dir(), path.basename(String(name || '')));
  if (!/\.log$/i.test(file)) return { ok: false, error: '仅支持读取 .log 文件' };
  if (!fs.existsSync(file)) return { ok: false, error: '日志文件不存在' };
  try {
    const max = Math.max(50, Math.min(20000, Number(opts.limit) || 2000));
    const level = String(opts.level || '').trim().toUpperCase();
    const keyword = String(opts.keyword || '').trim().toLowerCase();
    const lines = readTextCapped(file).split('\n');
    const matched = lines.filter((line) => {
      if (!line) return false;
      if (level && level !== 'ALL' && line.indexOf('[' + level + ']') < 0) return false;
      if (keyword && line.toLowerCase().indexOf(keyword) < 0) return false;
      return true;
    });
    return {
      ok: true,
      name: path.basename(file),
      total: lines.length,
      matched: matched.length,
      truncated: matched.length > max,
      content: matched.slice(-max).join('\n')
    };
  } catch (err) {
    return { ok: false, error: (err && err.message) || '读取失败' };
  }
}

module.exports = { create, dir, tail, listFiles, readFile };
