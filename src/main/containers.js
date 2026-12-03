'use strict';

/**
 * 容器应用内网直连：把「<容器hash>.<FN ID>.fnos.net」这类容器子域名，在内网换成
 * 「http://<NAS 内网 IP>:<容器端口>」。
 *
 * 为什么不能只替换域名：容器应用在内网不是 NAS 主站的 vhost，而是独立端口上的反代条目。
 * 实测把容器子域名当 Host / SNI 打 NAS 的 443 / 5667，返回的都是 fnOS 主界面，
 * 所以想直连容器页面，只能做「子域名 -> 内网端口」的端口映射。
 *
 * 端口不在设备记录里（Docker 随机高位端口，重建容器就可能变），因此这里做端口发现：
 *   1. 扫 NAS 内网 IP 的 TCP 端口（高位段优先、倒序，容器端口多落在 49152-65535）；
 *   2. 对开放端口取页面标题，排除 fnOS 主站；
 *   3. 用标签标题（应用名）匹配页面标题，命中即停；
 *   4. 结果按 NAS 缓存成「端口表」，同一台 NAS 上的多个容器共用一次扫描。
 *
 * 安全边界：本模块只负责「找端口」，是否允许直连由 lan.js 的身份校验决定；
 * 不对 https 自签端口放宽证书校验（那需要用户确认过的指纹），这类端口直接排除。
 */

const net = require('node:net');
const http = require('node:http');

const addr = require('./addr');

const CONNECT_TIMEOUT = 350;
const SNIFF_TIMEOUT = 900;
const SCAN_CONCURRENCY = 1200;
const SNIFF_CONCURRENCY = 16;
const SCAN_DEADLINE = 20000;
const TABLE_TTL = 10 * 60 * 1000;
const MISS_TTL = 3 * 60 * 1000;
/* 扫描顺序：容器最常用的高位段在前，命中就能立刻停 */
const PORT_ORDER = [[49152, 65535], [3000, 10000], [49151, 10001], [2999, 1]];

/* 按 NAS 缓存的端口表：key = 内网主机名 */
const tables = new Map();
/* 按容器子域名缓存的命中结果：key = 容器 host */
const hits = new Map();

/** 是否为 FN Connect 域下的容器子域名（如 1e0fa0406073-0.yq0102.fnos.net） */
function isFnContainerHost(host) {
  const value = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  if (!value) return false;
  const domains = Array.isArray(addr.FN_CONNECT_DOMAINS) ? addr.FN_CONNECT_DOMAINS : [];
  const domain = domains.find((item) => value.endsWith(`.${String(item).toLowerCase()}`));
  if (!domain) return false;
  /* 去掉 FN 域名后还剩至少两段（容器 hash + FN ID），才是容器子域名 */
  const rest = value.slice(0, -(String(domain).length + 1));
  if (!rest) return false;
  return rest.split('.').filter(Boolean).length >= 2;
}

/** 归一化标题：去掉空白、标点与大小写差异，避免「Song Loft」「songloft」匹配不上 */
function normalizeLabel(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[^0-9a-z\u4e00-\u9fa5]+/g, '');
}

function titleMatches(hint, title) {
  const left = normalizeLabel(hint);
  const right = normalizeLabel(title);
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.length >= 4 && right.indexOf(left) >= 0) return true;
  if (right.length >= 4 && left.indexOf(right) >= 0) return true;
  return false;
}

/* fnOS 主站页面：同一个 NAS 的主入口，不是容器应用 */
function isFnosMain(title) {
  return /飞牛|fnos/i.test(String(title || ''));
}

function titleOf(html) {
  const hit = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html || ''));
  if (!hit) return '';
  return String(hit[1] || '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function listPorts() {
  const out = [];
  PORT_ORDER.forEach((item) => {
    const from = Number(item[0]) || 0;
    const to = Number(item[1]) || 0;
    const step = from >= to ? -1 : 1;
    for (let port = from; step > 0 ? port <= to : port >= to; port += step) {
      if (port > 0 && port <= 65535) out.push(port);
    }
  });
  return out;
}

/** 单个 TCP 端口是否可连（握手成功即可达，不看证书/HTTP 状态） */
function probePort(host, port, timeout) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch (err) { /* 忽略 */ }
      resolve(!!ok);
    };
    socket.setTimeout(timeout || CONNECT_TIMEOUT);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    try {
      socket.connect(port, host);
    } catch (err) {
      finish(false);
    }
  });
}

/** 取某个端口的页面标题；明文打到 https 端口时 nginx 会回 400，这类端口不参与直连 */
function sniffPort(host, port) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let request;
    try {
      request = http.request({
        host,
        port,
        path: '/',
        method: 'GET',
        timeout: SNIFF_TIMEOUT,
        headers: { 'User-Agent': 'fnos-desktop/container-probe', Accept: 'text/html' }
      }, (res) => {
        const status = Number(res.statusCode) || 0;
        if (status === 400) {
          res.resume();
          finish({ port, protocol: 'https', status, title: '' });
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 16384) body += chunk;
        });
        res.on('end', () => finish({ port, protocol: 'http', status, title: titleOf(body) }));
        res.on('error', () => finish(null));
      });
    } catch (err) {
      finish(null);
      return;
    }
    request.on('timeout', () => {
      try { request.destroy(); } catch (err) { /* 忽略 */ }
      finish(null);
    });
    request.on('error', () => finish(null));
    request.end();
  });
}

function freshTable(lanHost) {
  const table = tables.get(lanHost);
  if (!table) return null;
  if (Date.now() - table.at > TABLE_TTL) {
    tables.delete(lanHost);
    return null;
  }
  return table;
}

function hitOf(table, hint) {
  if (!table || !table.entries.length) return null;
  const matched = table.entries.filter((item) => titleMatches(hint, item.title));
  if (!matched.length) return null;
  /* 多个同标题端口时取端口最大的，容器反代条目落在高位段 */
  matched.sort((left, right) => right.port - left.port);
  return matched[0];
}

/**
 * 扫描一台 NAS 的端口表。带 hint 时命中即停（表标记为不完整），不带 hint 时扫完全量。
 * @returns {Promise<{entries:Array, complete:boolean}>}
 */
function scanHost(lanHost, hint) {
  const ports = listPorts();
  const state = { stop: false };
  const entries = [];
  const deadline = Date.now() + SCAN_DEADLINE;
  let cursor = 0;
  let hit = null;

  const take = () => {
    if (state.stop || cursor >= ports.length) return null;
    const port = ports[cursor];
    cursor += 1;
    return port;
  };

  const worker = async () => {
    while (!state.stop) {
      if (Date.now() > deadline) {
        state.stop = true;
        return;
      }
      const port = take();
      if (port === null) return;
      const open = await probePort(lanHost, port, CONNECT_TIMEOUT);
      if (!open || state.stop) continue;
      const info = await sniffPort(lanHost, port);
      if (!info || info.protocol !== 'http' || !info.title || isFnosMain(info.title)) continue;
      entries.push({ port, title: info.title });
      if (hint && titleMatches(hint, info.title)) {
        hit = { port, title: info.title };
        state.stop = true;
        return;
      }
    }
  };

  const count = Math.min(SCAN_CONCURRENCY, ports.length);
  const workers = [];
  for (let index = 0; index < count; index += 1) workers.push(worker());

  return Promise.all(workers).then(() => ({
    entries,
    complete: cursor >= ports.length,
    hit
  }));
}

/**
 * 发现容器应用的内网入口。
 * @param {{lanUrl:string, containerUrl:string, hintTitle?:string, force?:boolean}} options
 * @returns {Promise<{ok:boolean, url?:string, origin?:string, port?:number, title?:string, reason?:string}>}
 */
async function resolve(options) {
  const opts = options || {};
  let target;
  try {
    target = new URL(String(opts.containerUrl || ''));
  } catch (err) {
    return { ok: false, reason: 'bad-url' };
  }
  const containerHost = String(target.hostname || '').toLowerCase();
  if (!isFnContainerHost(containerHost)) return { ok: false, reason: 'not-container' };

  let lanHost = '';
  try {
    lanHost = String(new URL(String(opts.lanUrl || '')).hostname || '');
  } catch (err) {
    return { ok: false, reason: 'bad-lan' };
  }
  if (!lanHost) return { ok: false, reason: 'bad-lan' };

  const suffix = `${target.pathname || '/'}${target.search || ''}`;
  const build = (item) => ({
    ok: true,
    origin: `http://${lanHost}:${item.port}`,
    url: `http://${lanHost}:${item.port}${suffix}`,
    port: item.port,
    title: item.title,
    protocol: 'http'
  });

  const cached = hits.get(containerHost);
  if (!opts.force && cached && cached.lanHost === lanHost && Date.now() - cached.at < (cached.ok ? TABLE_TTL : MISS_TTL)) {
    return cached.ok ? build(cached.entry) : { ok: false, reason: 'port-not-found' };
  }

  const hint = String(opts.hintTitle || '').trim();
  let table = opts.force ? null : freshTable(lanHost);

  /* 表里已有该应用就不必再扫 */
  let matched = hitOf(table, hint);
  if (!matched) {
    const scanned = await scanHost(lanHost, hint);
    const merged = table ? table.entries.slice() : [];
    scanned.entries.forEach((item) => {
      if (!merged.some((exist) => exist.port === item.port)) merged.push(item);
    });
    table = {
      at: Date.now(),
      entries: merged,
      complete: scanned.complete || Boolean(table && table.complete)
    };
    tables.set(lanHost, table);
    matched = scanned.hit || hitOf(table, hint);
    /* 标题对不上但只有唯一一个非主站端口时，认为它就是该容器应用 */
    if (!matched && !hint && table.entries.length === 1) matched = table.entries[0];
    if (!matched && hint && table.complete && table.entries.length === 1) matched = table.entries[0];
  }

  if (!matched) {
    hits.set(containerHost, { at: Date.now(), lanHost, ok: false, entry: null });
    return { ok: false, reason: 'port-not-found' };
  }

  hits.set(containerHost, { at: Date.now(), lanHost, ok: true, entry: { port: matched.port, title: matched.title } });
  return build(matched);
}

/** 清掉某个容器标签的缓存（直连失败时调用，下次重新发现） */
function forget(containerUrl) {
  let host = '';
  try {
    host = String(new URL(String(containerUrl || '')).hostname || '').toLowerCase();
  } catch (err) {
    return false;
  }
  if (!host) return false;
  hits.delete(host);
  /* 端口可能变了（容器重建），连端口表一起作废 */
  tables.clear();
  return true;
}

function clear() {
  hits.clear();
  tables.clear();
}

module.exports = {
  isFnContainerHost,
  normalizeLabel,
  titleMatches,
  resolve,
  forget,
  clear,
  CONNECT_TIMEOUT,
  TABLE_TTL,
  MISS_TTL
};
