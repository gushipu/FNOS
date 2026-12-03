'use strict';

/**
 * 内网直连（FN ID 登录时判断本机是否与该 NAS 处于同一局域网）。
 *
 * 3.4.0 起改为「身份锚定」模型，修复 3.3.x「扫到局域网里唯一一台飞牛就自动绑定」的误连问题：
 * 发现某台设备是飞牛，并不等于它就是用户填的那个 FN ID，两者必须分开。
 *
 * 1. 绑定只能由用户确认：扫描只产出候选，绝不自动写进设备记录；
 * 2. 绑定必须带设备身份：记录该地址的 TLS 证书指纹（SHA-256），运行时先校验指纹再走内网；
 * 3. 身份不符立即放弃：指纹不一致 / 无指纹却声称加密 / 绑定未确认，一律回退 FN Connect，绝不静默走错；
 * 4. 网络代际：本机网段变化（换 WiFi、换网络）时作废全部缓存，重新校验而不是盲信旧地址；
 * 5. 优先加密直连：扫描与绑定优先 https 端口，避免内网直连退化成明文。
 *
 * 设备记录里保存的地址永远是用户填写的地址（FN ID 设备保存 FN ID），本模块只决定本次运行时真正加载哪个地址。
 */

const net = require('node:net');
const os = require('node:os');
const tls = require('node:tls');

const containers = require('./containers');
const http = require('node:http');
const https = require('node:https');

const addr = require('./addr');

const PROBE_TIMEOUT = 1200;
const IDENTITY_TIMEOUT = 1500;
const CACHE_TTL = 30 * 1000;
const SCAN_TIMEOUT = 400;
const SCAN_CONCURRENCY = 210;
const DISCOVER_COOLDOWN = 10 * 60 * 1000;
const PAGE_SNIFF_TTL = 30 * 60 * 1000;
/* 私网地址协议自适应：局域网里大量容器服务只有明文 http，https 实测不通就按 http 访问 */
const PROTO_TIMEOUT = 1000;
const PROTO_TTL = 5 * 60 * 1000;

/* 虚拟网卡前缀/关键字：这些网段扫了也连不到 NAS，白费时间 */
const VIRTUAL_IFACE = /(virtual|vmware|virtualbox|vethernet|hyper-v|docker|br-|veth|utun|tap|tun|tailscale|zerotier|loopback|wsl)/i;

const probeCache = new Map();
const pageCache = new Map();
const protoCache = new Map();
let lastDiscover = { at: 0, list: [] };
let lastNetGen = '';

function hostOf(url) {
  try {
    return String(new URL(String(url || '')).hostname || '').toLowerCase();
  } catch (err) {
    return '';
  }
}

function protocolOf(url) {
  try {
    return new URL(String(url || '')).protocol === 'https:' ? 'https' : 'http';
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
  if (!addr.isPrivateHost(host) && !domainLike) return '';
  return target.url;
}

/** 本机物理网卡所在网段（不含虚拟网卡） */
function subnets() {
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
      if (!addr.isPrivateHost(item.address)) return;
      const parts = String(item.address || '').split('.');
      if (parts.length !== 4) return;
      out.add(parts.slice(0, 3).join('.'));
    });
  });
  return Array.from(out).sort();
}

/**
 * 网络代际：本机网段集合一旦变化（换 WiFi、切热点、插网线），
 * 之前记下的可达性与指纹结论全部作废，必须重新校验。
 * @returns {string}
 */
function netGeneration() {
  const current = subnets().join(',');
  if (lastNetGen && current !== lastNetGen) {
    probeCache.clear();
    protoCache.clear();
  }
  lastNetGen = current;
  return current;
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

/**
 * 取对端 TLS 证书指纹（SHA-256，去掉分隔符的小写十六进制）。
 * 这是内网直连的设备身份：每台飞牛自签证书独立，指纹即设备指纹；IP 被别的设备复用时指纹必然变化。
 * @param {string} url
 * @param {number} [timeout]
 * @returns {Promise<string>} 取不到返回空串
 */
function tlsFingerprint(url, timeout) {
  const value = String(url || '');
  if (!value) return Promise.resolve('');
  let parsed;
  try {
    parsed = new URL(value);
  } catch (err) {
    return Promise.resolve('');
  }
  if (parsed.protocol !== 'https:') return Promise.resolve('');
  const host = parsed.hostname;
  const port = Number(parsed.port) || 443;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let socket;
    try {
      socket = tls.connect({
        host,
        port,
        servername: addr.isIpHost(host) ? undefined : host,
        rejectUnauthorized: false,   /* 只取指纹，不做信任判断；信任判断在 verifyIdentity 里按已记录指纹比对 */
        timeout: timeout || IDENTITY_TIMEOUT
      }, () => {
        try {
          const cert = socket.getPeerCertificate() || {};
          const raw = String(cert.fingerprint256 || cert.fingerprint || '');
          finish(raw.replace(/:/g, '').toLowerCase());
        } catch (err) {
          finish('');
        }
        try { socket.end(); } catch (err) { /* 忽略 */ }
      });
    } catch (err) {
      finish('');
      return;
    }
    socket.on('timeout', () => {
      try { socket.destroy(); } catch (err) { /* 忽略 */ }
      finish('');
    });
    socket.on('error', () => finish(''));
  });
}

/** 抓一次登录页特征，确认对端确实是飞牛 NAS。仅用于界面展示候选，不作为绑定依据。 */
function looksLikeFnas(url) {
  const hit = pageCache.get(url);
  if (hit && Date.now() - hit.at < PAGE_SNIFF_TTL) return Promise.resolve(hit.verified);
  const value = String(url || '');
  let parsed;
  try {
    parsed = new URL(value);
  } catch (err) {
    return Promise.resolve(false);
  }
  const client = parsed.protocol === 'https:' ? https : http;
  const done = (verified) => {
    pageCache.set(url, { verified, at: Date.now() });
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
        res.on('end', () => finish(/飞牛|fnos|fnOS/i.test(body) || /飞牛|fnos/i.test(String(res.headers.server || ''))));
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
 * 明文 HTTP 通道探测：只有真正收到 HTTP 响应才算「这个端口说 http」。
 * TCP 能连上不等于协议对得上——把 https 端口当明文用，运行时握手会失败并反复回退。
 * @param {string} input
 * @returns {Promise<boolean>}
 */
function httpReachable(input) {
  const url = normalizeLan(input) || String(input || '');
  if (protocolOf(url) !== 'http') return Promise.resolve(false);
  let parsed;
  try {
    parsed = new URL(url);
  } catch (err) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    let request;
    try {
      request = http.request({
        protocol: 'http:',
        hostname: parsed.hostname,
        port: Number(parsed.port) || 80,
        path: '/',
        method: 'GET',
        timeout: PROBE_TIMEOUT,
        headers: { 'User-Agent': 'fnos-desktop/lan-probe' }
      }, (res) => {
        /* nginx 对「明文请求打到 ssl 端口」会回 400：这不是可用的明文入口 */
        const status = Number(res.statusCode) || 0;
        const usable = (status >= 200 && status < 400) || status === 401 || status === 403;
        res.resume();
        finish(usable);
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
 * 识别一个内网地址到底连着什么设备。
 * @param {string} input
 * @returns {Promise<{ok:boolean,url:string,protocol:string,fingerprint:string,encrypted:boolean,error?:string,reason?:string}>}
 */
async function identify(input) {
  const url = normalizeLan(input);
  if (!url) return { ok: false, url: '', protocol: '', fingerprint: '', encrypted: false, error: '不是有效的局域网地址' };
  const protocol = protocolOf(url);
  const alive = await reachable(url, PROBE_TIMEOUT);
  if (!alive) return { ok: false, url, protocol, fingerprint: '', encrypted: protocol === 'https', reason: 'unreachable' };
  if (protocol === 'http' && !(await httpReachable(url))) {
    /* TCP 通但不说 HTTP：多半是 https 端口被当成明文用，必须拒绝绑定 */
    return { ok: false, url, protocol, fingerprint: '', encrypted: false, reason: 'protocol-mismatch' };
  }
  const fingerprint = protocol === 'https' ? await tlsFingerprint(url) : '';
  return { ok: true, url, protocol, fingerprint, encrypted: protocol === 'https' };
}

/* ── 私网地址协议自适应 ──────────────────────────────────────────
   局域网里的容器应用、第三方服务多数只有明文 http；用户手动输入或旧会话里存下的
   地址常被写成 https://192.168.x.x:58091，加载必然失败。这里对私网地址实测两种协议，
   用真正能用的那种访问。只对私网主机生效，FN 域名与公网地址原样返回，不做改写。 */

/** 按指定协议重建地址，保留端口 / 路径 / 查询串 */
function protoUrlOf(parsed, protocol) {
  const explicit = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
  const defPort = protocol === 'https' ? 443 : 80;
  const rawHost = String(parsed.hostname || '');
  const host = rawHost.indexOf(':') >= 0 ? `[${rawHost}]` : rawHost;
  const auth = parsed.username ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@` : '';
  const port = explicit === defPort ? '' : `:${explicit}`;
  return `${protocol}://${auth}${host}${port}${parsed.pathname || '/'}${parsed.search || ''}${parsed.hash || ''}`;
}

/** 这个 https 端口能不能真的完成 TLS 握手（能拿到证书即算可用） */
function httpsUsable(host, port, timeout) {
  return tlsFingerprint(`https://${host}:${port}/`, timeout || PROTO_TIMEOUT).then((fp) => !!fp);
}

/**
 * 内网地址统一按「实测可用协议」访问。
 * @param {string} input
 * @returns {Promise<{ok:boolean,url:string,switched:boolean,protocol:string,reason:string}>}
 */
async function adaptProtocol(input) {
  const raw = String(input || '');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (err) {
    return { ok: false, url: raw, switched: false, protocol: '', reason: 'bad-url' };
  }
  const host = String(parsed.hostname || '');
  if (!host || !addr.isPrivateHost(host)) {
    return { ok: true, url: raw, switched: false, protocol: protocolOf(raw), reason: 'not-private' };
  }
  const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
  const key = `${host}:${port}`;
  const now = Date.now();
  const cached = protoCache.get(key);
  if (cached && now - cached.at < PROTO_TTL) {
    const url = protoUrlOf(parsed, cached.protocol);
    return { ok: true, url, switched: url !== raw, protocol: cached.protocol, reason: 'cache' };
  }
  if (!(await reachable(`http://${host}:${port}/`, 800))) {
    return { ok: false, url: raw, switched: false, protocol: protocolOf(raw), reason: 'unreachable' };
  }
  const first = protocolOf(raw) === 'https' ? 'https' : 'http';
  const second = first === 'https' ? 'http' : 'https';
  const probe = (proto) => (proto === 'https'
    ? httpsUsable(host, port)
    : httpReachable(protoUrlOf(parsed, 'http')));
  let winner = '';
  if (await probe(first)) winner = first;
  else if (await probe(second)) winner = second;
  if (!winner) {
    return { ok: false, url: raw, switched: false, protocol: first, reason: 'no-protocol' };
  }
  protoCache.set(key, { protocol: winner, at: now });
  const url = protoUrlOf(parsed, winner);
  return { ok: true, url, switched: url !== raw, protocol: winner, reason: winner === first ? 'same' : 'switched' };
}

/**
 * 校验某个内网地址是否仍是当初绑定的那台设备。
 * @param {object} server 设备记录
 * @param {string} lanUrl 规范化后的内网地址
 * @param {string} expected 绑定时记录下来的指纹
 */
async function verifyIdentity(server, lanUrl, expected) {
  const gen = netGeneration();
  const key = `${(server && server.id) || ''}|${lanUrl}`;
  const cached = probeCache.get(key);
  if (cached && cached.gen === gen && Date.now() - cached.at < CACHE_TTL) return cached;

  const protocol = protocolOf(lanUrl);
  const alive = await reachable(lanUrl, PROBE_TIMEOUT);
  let fingerprint = '';
  let identityOk = false;
  if (alive) {
    if (protocol === 'https') {
      fingerprint = await tlsFingerprint(lanUrl);
      identityOk = !!expected && fingerprint === expected;
    } else {
      /* 明文直连没有证书可校验：只有用户确认过的绑定才允许，且不视为「已验证身份」 */
      identityOk = !expected;
    }
  }
  const result = { alive, identityOk, fingerprint, protocol, gen, at: Date.now() };
  probeCache.set(key, result);
  return result;
}

/**
 * 扫描本机所在网段，发现可能的内网 NAS。结果只作候选，绝不自动绑定。
 * 端口优先 https，同一台设备两个端口都开时取加密的那个。
 * @param {{force?:boolean}} [options]
 * @returns {Promise<Array<{url:string,host:string,port:number,label:string,verified:boolean,protocol:string,fingerprint:string}>>}
 */
async function discover(options) {
  const opts = options || {};
  const now = Date.now();
  if (!opts.force && now - lastDiscover.at < DISCOVER_COOLDOWN) return lastDiscover.list.slice();

  const prefixes = subnets();
  if (!prefixes.length) {
    lastDiscover = { at: now, list: [] };
    return [];
  }

  const hosts = [];
  prefixes.forEach((prefix) => {
    for (let index = 1; index <= 254; index += 1) hosts.push(`${prefix}.${index}`);
  });

  const ports = [
    { port: Number(addr.HTTPS_DEFAULT_PORT), scheme: 'https' },
    { port: Number(addr.HTTP_DEFAULT_PORT), scheme: 'http' }
  ].filter((item) => Number.isFinite(item.port) && item.port > 0);

  const found = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < hosts.length) {
      const host = hosts[cursor];
      cursor += 1;
      for (let index = 0; index < ports.length; index += 1) {
        const item = ports[index];
        const ok = await addr.probePort(host, item.port, SCAN_TIMEOUT);
        if (!ok) continue;
        found.push({ host, port: item.port, scheme: item.scheme, url: `${item.scheme}://${host}:${item.port}` });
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
    const verified = await looksLikeFnas(item.url);
    const fingerprint = item.scheme === 'https' ? await tlsFingerprint(item.url) : '';
    list.push({
      url: item.url,
      host: item.host,
      port: item.port,
      protocol: item.scheme,
      label: `${item.host}:${item.port}`,
      verified,
      fingerprint
    });
  }

  list.sort((left, right) => {
    if (left.verified !== right.verified) return left.verified ? -1 : 1;
    if (left.protocol !== right.protocol) return left.protocol === 'https' ? -1 : 1;
    return left.host.localeCompare(right.host, undefined, { numeric: true });
  });

  lastDiscover = { at: Date.now(), list };
  return list.slice();
}

function lastDiscoverResult() {
  return lastDiscover.list.slice();
}

function clearCache(serverId) {
  if (!serverId) {
    probeCache.clear();
    return;
  }
  const prefix = `${String(serverId)}|`;
  Array.from(probeCache.keys()).forEach((key) => {
    if (key.indexOf(prefix) === 0) probeCache.delete(key);
  });
}

/** 记一次「这台设备在内网可达/不可达」，供界面展示线路状态 */
function markProbe(serverId, alive) {
  if (!serverId) return;
  probeCache.set(`${String(serverId)}|`, { alive: !!alive, at: Date.now(), gen: lastNetGen, identityOk: false, protocol: '' });
}

/* ── 自动探测绑定 ───────────────────────────────────────────────
   FN ID 登录后不必再手动点「扫描并绑定」：本机网段里若只有一台飞牛，直接把它记为
   内网地址（绑定仍要带 TLS 指纹，运行时按指纹复核）；扫到多台时不自动选，交回设置页
   由用户确认，避免把局域网里别人的 NAS 绑成自己的。 */
async function autoBind(server, options) {
  const opts = options || {};
  const out = { ok: false, reason: '', candidates: 0, lanUrl: '', fingerprint: '', list: [] };
  if (!server || !isFnServer(server)) {
    out.reason = 'not-fn';
    return out;
  }
  const list = await discover({ force: Boolean(opts.force) });
  const fnas = list.filter((item) => item && item.verified && item.protocol === 'https' && item.fingerprint);
  out.candidates = fnas.length;
  out.list = fnas.map((item) => item.url);
  if (!fnas.length) {
    out.reason = 'not-found';
    return out;
  }
  if (fnas.length > 1) {
    out.reason = 'ambiguous';
    return out;
  }
  out.ok = true;
  out.reason = 'auto';
  out.lanUrl = fnas[0].url;
  out.fingerprint = fnas[0].fingerprint;
  return out;
}

/**
 * 决定本次真正加载的地址。
 * 返回值始终包含保存的地址 `sourceUrl` / FN 地址 `fnUrl`，渲染层看到的 `url` 才是运行时目标。
 * 只有身份校验通过才返回内网地址，否则回退 FN 通道并给出 routeReason。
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
  base.lanVerified = false;
  base.lanEncrypted = false;
  base.routeReason = fnMode ? 'fnid' : 'direct';

  if (!fnMode) return base;
  if (opts.lanPrefer === false) {
    base.routeReason = 'lan-disabled';
    return base;
  }
  if (!base.lanUrl) {
    base.routeReason = 'lan-unbound';
    return base;
  }

  const expected = String(server.lanFingerprint || '').toLowerCase();
  const result = await verifyIdentity(server, base.lanUrl, expected);
  base.lanFingerprint = expected;
  if (!result.alive) {
    base.routeReason = 'lan-offline';
    return base;
  }
  if (!result.identityOk) {
    /* 身份不符 / 绑定未经确认：宁可走 FN 通道，也不静默连到别人的 NAS */
    base.routeReason = expected ? 'lan-identity-mismatch' : 'lan-unconfirmed';
    base.lanProblem = expected ? 'identity' : 'unconfirmed';
    return base;
  }

  base.url = base.lanUrl;
  base.lanVia = true;
  base.lanVerified = result.protocol === 'https';
  base.lanEncrypted = result.protocol === 'https';
  base.routeReason = 'lan';
  return base;
}

/* 容器应用（<容器hash>.<FN ID>.fnos.net）在内网是 NAS 上的独立端口，不是主站 vhost。
   这里只做「地址改写」：设备必须已绑定内网地址且身份校验通过，端口由 containers 发现。
   任何一步不成立都返回空，调用方继续用 FN Connect，行为与 3.4.1 保持一致。 */
async function resolveContainer(server, containerUrl, options) {
  const opts = options || {};
  const base = { url: '', sourceUrl: String(containerUrl || ''), routeReason: '' };
  if (!server || !isFnServer(server)) {
    base.routeReason = 'not-fn';
    return base;
  }
  if (opts.lanPrefer === false) {
    base.routeReason = 'lan-disabled';
    return base;
  }
  let targetHost = '';
  try {
    targetHost = String(new URL(String(containerUrl || '')).hostname || '');
  } catch (err) {
    base.routeReason = 'bad-url';
    return base;
  }
  if (!containers.isFnContainerHost(targetHost)) {
    base.routeReason = 'not-container';
    return base;
  }
  const lanUrl = normalizeLan(server.lanUrl);
  if (!lanUrl) {
    base.routeReason = 'lan-unbound';
    return base;
  }
  const expected = String(server.lanFingerprint || '').toLowerCase();
  const identity = await verifyIdentity(server, lanUrl, expected);
  if (!identity.alive) {
    base.routeReason = 'lan-offline';
    return base;
  }
  if (!identity.identityOk) {
    base.routeReason = expected ? 'lan-identity-mismatch' : 'lan-unconfirmed';
    return base;
  }
  const hit = await containers.resolve({
    lanUrl,
    containerUrl,
    hintTitle: opts.hintTitle,
    force: opts.force
  });
  if (!hit || !hit.ok) {
    base.routeReason = 'lan-container-miss';
    return base;
  }
  base.url = hit.url;
  base.origin = hit.origin;
  base.port = hit.port;
  base.title = hit.title;
  base.routeReason = 'lan-container';
  return base;
}

/* 容器直连失败时丢弃端口缓存（容器重建后端口会变），下次打开重新发现 */
function forgetContainer(containerUrl) {
  return containers.forget(containerUrl);
}

module.exports = {
  isFnHost,
  isFnServer,
  normalizeLan,
  reachable,
  httpReachable,
  subnets,
  netGeneration,
  tlsFingerprint,
  identify,
  adaptProtocol,
  autoBind,
  discover,
  lastDiscoverResult,
  clearCache,
  markProbe,
  resolve,
  resolveContainer,
  forgetContainer,
  PROBE_TIMEOUT,
  CACHE_TTL
};
