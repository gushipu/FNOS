'use strict';

/**
 * 内网直连（FN ID 登录时自动判断本机是否与该 NAS 处于同一局域网）。
 *
 * 规则：
 * - 设备保存的地址永远是用户填写的地址（FN ID 设备保存 FN ID），本模块只在「运行时」决定真正加载的地址；
 * - FN ID 设备若绑定了内网地址，且该地址 TCP 可达（说明本机就在内网），则本次加载走内网 IP；
 * - 探测不通（不在内网 / NAS 关机 / 换到外网）时立即回退到 FN ID，不做任何地址改写；
 * - 未绑定内网地址时，可扫描本机所在网段自动发现飞牛设备，只发现唯一一台时自动绑定，多台则交给用户选择。
 */

const net = require('node:net');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');

const addr = require('./addr');

const PROBE_TIMEOUT = 1200;
const CACHE_TTL = 30 * 1000;
const SCAN_TIMEOUT = 400;
const SCAN_CONCURRENCY = 210;
const DISCOVER_COOLDOWN = 10 * 60 * 1000;
const FINGERPRINT_TTL = 30 * 60 * 1000;

/* 虚拟网卡前缀/关键字：这些网段扫了也连不到 NAS，白费时间 */
const VIRTUAL_IFACE = /(virtual|vmware|virtualbox|vethernet|hyper-v|docker|br-|veth|utun|tap|tun|tailscale|zerotier|loopback|wsl)/i;

const probeCache = new Map();
const fingerprintCache = new Map();
let lastDiscover = { at: 0, list: [] };

function hostOf(url) {
  try {
    return String(new URL(String(url || '')).hostname || '').toLowerCase();
  } catch (err) {
    return '';
  }
}

function isFnHost(host) {
  const value = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  if (!value) return false;
  return addr.FN_CONNECT_DOMAINS.some((domain) => value === domain || value.endsWith(`.${domain}`));
}

/** 该设备保存的地址是否为 FN Connect（FN ID / FN 域名）通道 */
function isFnServer(server) {
  if (!server || !server.url) return false;
  return isFnHost(hostOf(server.url));
}

/**
 * 规范化内网地址：只接受私网 IP 或 .local/.lan/.home.arpa 这类局域网主机名，
 * FN 域名与公网地址一律拒绝，避免把「内网直连」错误地指回公网通道。
 * @param {string} input
 * @returns {string} 规范化后的 URL，非法返回空串
 */
function normalizeLan(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  const target = addr.parseTarget(raw);
  if (!target || !target.url) return '';
  if (target.fnConnect || isFnHost(target.hostname)) return '';
  const host = String(target.hostname || '').toLowerCase();
  const domainLike = /\.(local|lan|home\.arpa|home)$/i.test(host);
  if (!addr.isPrivateHost(host) && !domainLike) {
    /* 明确是公网 IP 时也拒绝；域名形式（非 .local 类）无法可靠判定，同样拒绝 */
    return '';
  }
  return target.url;
}

/** 端口是否可达（TCP 握手成功即视为可达，不依赖证书/HTTP 状态码） */
function reachable(url, timeout) {
  const value = String(url || '');
  if (!value) return Promise.resolve(false);
  let parsed;
  try {
    parsed = new URL(value);
  } catch (err) {
    return Promise.resolve(false);
  }
  const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
  return addr.probePort(parsed.hostname, port, timeout || PROBE_TIMEOUT);
}

function localPrefixes() {
  const out = new Set();
  let ifaces = {};
  try {
    ifaces = os.networkInterfaces() || {};
  } catch (err) {
    return [];
  }
  Object.keys(ifaces).forEach((name) => {
    if (VIRTUAL_IFACE.test(String(name || ''))) return;
    (ifaces[name] || []).forEach((item) => {
      if (!item) return;
      if (item.family !== 'IPv4' && item.family !== 4) return;
      if (item.internal) return;
      const parts = String(item.address || '').split('.');
      if (parts.length !== 4) return;
      if (!addr.isPrivateHost(item.address)) return;
      out.add(parts.slice(0, 3).join('.'));
    });
  });
  return Array.from(out);
}

/** 抓一次登录页特征，确认对端确实是飞牛 NAS（用于自动绑定时避免连错设备） */
function fingerprint(url) {
  const hit = fingerprintCache.get(url);
  if (hit && Date.now() - hit.at < FINGERPRINT_TTL) return Promise.resolve(hit.verified);
  const value = String(url || '');
  let parsed;
  try {
    parsed = new URL(value);
  } catch (err) {
    return Promise.resolve(false);
  }
  const client = parsed.protocol === 'https:' ? https : http;
  const done = (verified) => {
    fingerprintCache.set(url, { verified, at: Date.now() });
    return verified;
  };
  return new Promise((resolve) => {
    let settled = false;
    const finish = (verified) => {
      if (settled) return;
      settled = true;
      resolve(done(!!verified));
    };
    let request;
    try {
      request = client.request({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80),
        path: '/',
        method: 'GET',
        timeout: PROBE_TIMEOUT,
        rejectUnauthorized: false,
        headers: { 'User-Agent': 'fnos-desktop/lan-probe' }
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length > 8192) return;
          body += chunk;
        });
        res.on('end', () => finish(/飞牛|fnos/i.test(body) || /飞牛|fnos/i.test(String(res.headers.server || ''))));
        res.on('error', () => finish(false));
      });
    } catch (err) {
      finish(false);
      return;
    }
    request.on('timeout', () => {
      try { request.destroy(); } catch (err) { /* 忽略 */ }
      finish(false);
    });
    request.on('error', () => finish(false));
    request.end();
  });
}

/**
 * 扫描本机所在网段，发现可能的内网 NAS。
 * @param {{force?:boolean}} [options]
 * @returns {Promise<Array<{url:string,host:string,port:number,label:string,verified:boolean}>>}
 */
async function discover(options) {
  const opts = options || {};
  const now = Date.now();
  if (!opts.force && now - lastDiscover.at < DISCOVER_COOLDOWN) return lastDiscover.list.slice();

  const prefixes = localPrefixes();
  if (!prefixes.length) {
    lastDiscover = { at: now, list: [] };
    return [];
  }

  const hosts = [];
  prefixes.forEach((prefix) => {
    for (let index = 1; index <= 254; index += 1) hosts.push(`${prefix}.${index}`);
  });

  const found = [];
  let cursor = 0;
  const ports = [Number(addr.HTTP_DEFAULT_PORT), Number(addr.HTTPS_DEFAULT_PORT)]
    .filter((port) => Number.isFinite(port) && port > 0);

  const worker = async () => {
    while (cursor < hosts.length) {
      const host = hosts[cursor];
      cursor += 1;
      for (let index = 0; index < ports.length; index += 1) {
        const port = ports[index];
        const ok = await addr.probePort(host, port, SCAN_TIMEOUT);
        if (!ok) continue;
        const scheme = port === Number(addr.HTTPS_DEFAULT_PORT) ? 'https' : 'http';
        found.push({ host, port, url: `${scheme}://${host}:${port}` });
        break;
      }
    }
  };

  const workers = [];
  for (let index = 0; index < Math.min(SCAN_CONCURRENCY, hosts.length); index += 1) workers.push(worker());
  await Promise.all(workers);

  const list = [];
  for (let index = 0; index < found.length; index += 1) {
    const item = found[index];
    const verified = await fingerprint(item.url);
    list.push({
      url: item.url,
      host: item.host,
      port: item.port,
      label: `${item.host}:${item.port}`,
      verified
    });
  }

  list.sort((left, right) => {
    if (left.verified !== right.verified) return left.verified ? -1 : 1;
    return left.host.localeCompare(right.host, undefined, { numeric: true });
  });

  lastDiscover = { at: Date.now(), list };
  return list.slice();
}

function lastDiscoverResult() {
  return lastDiscover.list.slice();
}

function clearCache(serverId) {
  if (serverId) {
    probeCache.delete(String(serverId));
    return;
  }
  probeCache.clear();
}

/** 记一次「这台设备在内网可达/不可达」，供界面展示线路状态 */
function markProbe(serverId, alive) {
  if (!serverId) return;
  probeCache.set(String(serverId), { alive: !!alive, at: Date.now() });
}

/**
 * 决定本次真正加载的地址。
 * 返回值始终包含保存的地址 `sourceUrl` / FN 地址 `fnUrl`，渲染层看到的 `url` 才是运行时目标。
 * @param {object} server store 中的设备记录
 * @param {{lanPrefer?:boolean, timeout?:number}} [options]
 */
async function resolve(server, options) {
  const opts = options || {};
  const base = Object.assign({}, server);
  if (!server || !server.url) return base;

  const fnMode = isFnServer(server);
  base.sourceUrl = String(server.url);
  base.fnUrl = fnMode ? String(server.url) : '';
  base.lanUrl = normalizeLan(server.lanUrl);
  base.lanVia = false;
  base.routeReason = fnMode ? 'fnid' : 'direct';

  if (!fnMode) return base;               /* 本来就是 IP / 局域网域名，直接用 */
  if (opts.lanPrefer === false) return base;
  if (!base.lanUrl) return base;

  const key = String(server.id || base.lanUrl);
  const cached = probeCache.get(key);
  let alive;
  if (cached && Date.now() - cached.at < CACHE_TTL) {
    alive = cached.alive;
  } else {
    alive = await reachable(base.lanUrl, opts.timeout || PROBE_TIMEOUT);
    probeCache.set(key, { alive, at: Date.now() });
  }
  if (!alive) return base;

  base.url = base.lanUrl;
  base.lanVia = true;
  base.routeReason = 'lan';
  return base;
}

module.exports = {
  isFnHost,
  isFnServer,
  normalizeLan,
  reachable,
  discover,
  lastDiscoverResult,
  clearCache,
  markProbe,
  resolve,
  PROBE_TIMEOUT,
  CACHE_TTL
};
