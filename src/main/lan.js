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
const hwid = require('./hwid');

const PROBE_TIMEOUT = 1200;
const IDENTITY_TIMEOUT = 1500;
const CACHE_TTL = 30 * 1000;
/* 3.7.0 BUG-NET-8：失败/未确认结论不能和成功结论用同一个 TTL，
   否则一次弱网抖动会让线路在半分钟内持续不可用 */
const FAIL_CACHE_TTL = 8 * 1000;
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
    /* 3.7.0 BUG-NET-6：页面特征缓存保存的是「这个地址像不像飞牛」，
       换网后同一个 IP 很可能是另一台设备（家里 192.168.1.10 → 公司 192.168.1.10），
       不清就等于拿旧判定给新设备背书。 */
    pageCache.clear();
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
/* 飞牛 NAS 自签证书带一个厂商扩展（OID 1.9.8.8.1.0.2.3），值是
   {"payload":"<设备GUID>-<版本>","sign":"<厂商签名>","version":"x.y.z"}。
   设备 GUID 是这台 NAS 的唯一标识：证书续期、重签、换端口都不变，
   比证书指纹更适合当绑定锚点——指纹一换就得重新绑定，设备标识不会。 */
const FN_IDENTITY_OID = Buffer.from([0x06, 0x07, 0x31, 0x08, 0x08, 0x01, 0x00, 0x02, 0x03]);
const DEVICE_GUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

/**
 * 从证书 DER 中解析飞牛设备身份（设备唯一 GUID + 厂商签名 + 版本）。
 * @param {Buffer} der
 * @returns {{deviceId:string,sign:string,version:string,payload:string}|null}
 */
function parseDeviceIdentity(der) {
  if (!der || !Buffer.isBuffer(der) || !der.length) return null;
  const at = der.indexOf(FN_IDENTITY_OID);
  if (at < 0) return null;
  let cursor = at + FN_IDENTITY_OID.length;
  if (der[cursor] !== 0x04) return null;
  cursor += 1;
  let length = der[cursor];
  cursor += 1;
  if (length & 0x80) {
    const bytes = length & 0x7f;
    if (!bytes || bytes > 4) return null;
    length = 0;
    for (let index = 0; index < bytes; index += 1) {
      length = (length << 8) | der[cursor];
      cursor += 1;
    }
  }
  if (!length || cursor + length > der.length) return null;
  let body;
  try {
    body = JSON.parse(der.slice(cursor, cursor + length).toString('utf8'));
  } catch (err) {
    return null;
  }
  const payload = String((body && body.payload) || '');
  const match = DEVICE_GUID_RE.exec(payload);
  if (!match) return null;
  return {
    deviceId: match[1].toLowerCase(),
    sign: String((body && body.sign) || '').toLowerCase(),
    version: String((body && body.version) || '').trim(),
    payload
  };
}

/**
 * 一次 TLS 握手取回对端身份：证书指纹 + 设备唯一标识。
 * 设备标识用于判断「是不是同一台 NAS」，指纹留作旧绑定与容器端口的兜底。
 * @param {string} url
 * @param {number} [timeout]
 * @returns {Promise<{fingerprint:string,deviceId:string,sign:string,version:string}>}
 */
function tlsIdentity(url, timeout) {
  const empty = { fingerprint: '', deviceId: '', sign: '', version: '' };
  const value = String(url || '');
  if (!value) return Promise.resolve(empty);
  let parsed;
  try {
    parsed = new URL(value);
  } catch (err) {
    return Promise.resolve(empty);
  }
  if (parsed.protocol !== 'https:') return Promise.resolve(empty);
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
        rejectUnauthorized: false,   /* 只取身份，不做信任判断；信任判断在 verifyIdentity 里按记录比对 */
        timeout: timeout || IDENTITY_TIMEOUT
      }, () => {
        try {
          const cert = socket.getPeerCertificate() || {};
          const fingerprint = String(cert.fingerprint256 || cert.fingerprint || '').replace(/:/g, '').toLowerCase();
          const identity = parseDeviceIdentity(cert.raw) || {};
          finish({
            fingerprint,
            deviceId: identity.deviceId || '',
            sign: identity.sign || '',
            version: identity.version || ''
          });
        } catch (err) {
          finish(empty);
        }
        try { socket.end(); } catch (err) { /* 忽略 */ }
      });
    } catch (err) {
      finish(empty);
      return;
    }
    socket.on('timeout', () => {
      try { socket.destroy(); } catch (err) { /* 忽略 */ }
      finish(empty);
    });
    socket.on('error', () => finish(empty));
  });
}

/** 只要指纹时用这个（保留 3.4.0 起的调用面貌） */
function tlsFingerprint(url, timeout) {
  return tlsIdentity(url, timeout).then((item) => (item && item.fingerprint) || '');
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
    /* 3.6.2：探测缓存的 key 是完整 URL，多设备多端口会持续增长，封顶后清空重学 */
  if (pageCache.size >= 300) pageCache.clear();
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
          /* 3.7.0 BUG-NET-15：超限就断开连接，原来只是"不再拼接"却把剩下的 body 全收完，
             扫网时几十个候选各拖着一条长连接不放 */
          if (body.length > 8192) {
            try { res.destroy(); } catch (err) { /* 忽略 */ }
            finish(/飞牛|fnos|fnOS/i.test(body));
            return;
          }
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
        /* 3xx 仍算可用（说明明文端口活着），但这里绝不跟随 Location，避免被导去任意目标；
           响应体统一 resume 丢弃，不做累积，因此不受响应体大小影响 */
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
  const protocol = protocolOf(lanUrl);
  const expect = typeof expected === 'string'
    ? { fingerprint: expected, deviceId: '' }
    : (expected || {});
  const wantFingerprint = String(expect.fingerprint || '').toLowerCase();
  const wantDeviceId = String(expect.deviceId || '').toLowerCase();
  /* 3.7.0 BUG-NET-1：有没有身份锚点决定结论的性质，必须显式参与判定 */
  const hasAnchor = Boolean(wantDeviceId || wantFingerprint);
  /* 缓存键必须带上身份锚：同一地址在不同调用方可能锚定设备标识或证书指纹，
     共用一份缓存会变成“谁先探测谁说了算”，端口页与主站结论互相打架 */
  const key = `${(server && server.id) || ''}|${lanUrl}|${wantDeviceId}|${wantFingerprint}`;
  const cached = probeCache.get(key);
  if (cached && cached.gen === gen && Date.now() - cached.at < (cached.ttl || CACHE_TTL)) return cached;
  const alive = await reachable(lanUrl, PROBE_TIMEOUT);
  let fingerprint = '';
  let deviceId = '';
  let matchedBy = '';
  let identityOk = false;
  let reason = alive ? 'unconfirmed' : 'offline';
  if (alive) {
    if (protocol === 'https') {
      const identity = await tlsIdentity(lanUrl);
      fingerprint = (identity && identity.fingerprint) || '';
      deviceId = (identity && identity.deviceId) || '';
      /* 3.7.0 BUG-NET-7：证书里"有 deviceId"只说明对端自称是飞牛，
         任何主机都能签一张带该字段的自签证书，必须与绑定锚点比对后才算通过。 */
      if (!hasAnchor) {
        identityOk = false;
        matchedBy = '';
        reason = 'unconfirmed';
      } else if (wantDeviceId && deviceId) {
        /* 设备标识优先：证书续期只会让指纹变，设备标识不变，
           不能因为换了张证书就把自己的 NAS 判成「别人的设备」 */
        identityOk = deviceId === wantDeviceId;
        matchedBy = identityOk ? 'device' : '';
        reason = identityOk ? 'verified' : 'mismatch';
      } else if (wantFingerprint) {
        identityOk = fingerprint === wantFingerprint;
        matchedBy = identityOk ? 'fingerprint' : '';
        reason = identityOk ? 'verified' : 'mismatch';
      } else {
        reason = 'mismatch';
      }
    } else {
      /* 3.7.0 BUG-NET-1：明文直连没有证书可校验，原来写成"没有锚点就判定可信"，
         等于把「谁都没验过」当成「验过并可信」。现在一律不通过，
         首次绑定必须由用户在看到设备标识后显式确认（服务端只返回 unconfirmed）。 */
      identityOk = false;
      matchedBy = '';
      reason = 'unconfirmed';
    }
  }
  /* 3.7.0 BUG-NET-8：失败结论用更短的 TTL，避免一次弱网抖动把线路锁死半分钟以上 */
  const ttl = identityOk ? CACHE_TTL : Math.min(CACHE_TTL, FAIL_CACHE_TTL);
  const result = {
    alive, identityOk, fingerprint, deviceId, matchedBy, reason, anchor: hasAnchor, protocol, gen, ttl, at: Date.now()
  };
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
    const identity = item.scheme === 'https'
      ? await tlsIdentity(item.url)
      : { fingerprint: '', deviceId: '', sign: '', version: '' };
    /* 3.7.0 BUG-NET-7：证书里的 deviceId 只能说明对端"自称"是飞牛，
       任何主机都能自签一张塞了这个字段的证书，所以：
       - suspect：看起来像飞牛（有设备标识 / 页面特征），仅用于"提示用户有候选"；
       - verified：只有与本机已记录的绑定锚点（deviceId / 指纹）比对一致才为真。
       没有锚点就是没有锚点，绝不返回 verified=true。 */
    const seenDevice = String(identity.deviceId || '').toLowerCase();
    const seenFingerprint = String(identity.fingerprint || '').toLowerCase();
    const anchorDevice = String((opts.anchor && opts.anchor.deviceId) || '').toLowerCase();
    const anchorFingerprint = String((opts.anchor && opts.anchor.fingerprint) || '').toLowerCase();
    const verified = Boolean(
      (anchorDevice && seenDevice && anchorDevice === seenDevice)
      || (anchorFingerprint && seenFingerprint && anchorFingerprint === seenFingerprint)
    );
    const suspect = Boolean(seenDevice) || await looksLikeFnas(item.url);
    list.push({
      url: item.url,
      host: item.host,
      port: item.port,
      protocol: item.scheme,
      label: `${item.host}:${item.port}`,
      verified,
      suspect,
      fingerprint: identity.fingerprint || '',
      deviceId: identity.deviceId || '',
      deviceSign: identity.sign || '',
      deviceVersion: identity.version || ''
    });
  }

  list.sort((left, right) => {
    if (left.verified !== right.verified) return left.verified ? -1 : 1;
    if (left.suspect !== right.suspect) return left.suspect ? -1 : 1;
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
   3.6.0 起用硬件身份判据替代「唯一设备」判据：
   设备侧匿名开放的 appcgi.sysinfo.getHardwareInfo 同时能从 FN 通道与内网直连
   取到 bios.system.uuid，两条路径取值相等即可确定「这台内网设备就是当前 FN ID
   对应的那台物理机」，局域网里同时存在别人的 NAS 也不会误绑。
   唯一设备判据仍然保留，作为硬件判据不可用时的兜底（UUID 读不到、FN 通道不可达、
   设备离线）。两种情况都只产出候选，真正写盘仍由 ipc 层的 bindLan() 单一入口完成。 */

/** 硬件身份探测超时：FN 通道要过中继，比内网普通探测给得宽松 */
const HWID_TIMEOUT = 3500;
const HWID_CONCURRENCY = 3;

/**
 * 用硬件 UUID 找出「属于这台 FN 设备」的内网候选。
 * @param {object} server store 中的设备记录（url 为 FN 地址）
 * @param {Array} candidates discover 出的飞牛候选
 * @returns {Promise<{base:object,hits:Array,probes:Map<string,object>}>}
 */
async function matchByHardware(server, candidates) {
  const empty = { ok: false, uuid: '', hostName: '', error: 'skip' };
  const probes = new Map();
  if (!candidates.length) return { base: empty, hits: [], probes };
  const fnUrl = String((server && server.url) || '');
  const base = fnUrl ? await hwid.probe(fnUrl, { timeout: HWID_TIMEOUT }) : empty;
  if (!base.ok || !base.matchKey) return { base, hits: [], probes };
  let cursor = 0;
  const worker = async () => {
    while (cursor < candidates.length) {
      const item = candidates[cursor];
      cursor += 1;
      const res = await hwid.probe(item.url, { timeout: HWID_TIMEOUT });
      probes.set(item.url, res);
    }
  };
  const workers = [];
  for (let index = 0; index < Math.min(HWID_CONCURRENCY, candidates.length); index += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);
  /* 按候选原顺序回填命中项，保证结果稳定可解释 */
  const hits = candidates.filter((item) => {
    const res = probes.get(item.url);
    return Boolean(res && res.ok && res.matchKey && res.matchKey === base.matchKey);
  });
  return { base, hits, probes };
}

async function autoBind(server, options) {
  const opts = options || {};
  const out = { ok: false, reason: '', candidates: 0, lanUrl: '', fingerprint: '', list: [], detail: [], matchedBy: '' };
  if (!server || !isFnServer(server)) {
    out.reason = 'not-fn';
    return out;
  }
  const list = await discover({ force: Boolean(opts.force) });
  /* 3.7.0 BUG-NET-7：这里只是"把可能是飞牛的机器列出来"，用 suspect 而不是 verified，
     是否属于本用户由后面的硬件 UUID / 用户确认决定 */
  const fnas = list.filter((item) => item && item.suspect && item.protocol === 'https' && (item.deviceId || item.fingerprint));
  /* 同一台 NAS 可能开了不止一个 HTTPS 入口：按设备标识合并，避免把一台机器算成两台 */
  const seenDevice = new Set();
  const unique = [];
  fnas.forEach((item) => {
    const key = item.deviceId || item.fingerprint || item.url;
    if (seenDevice.has(key)) return;
    seenDevice.add(key);
    unique.push(item);
  });
  out.candidates = unique.length;
  out.list = unique.map((item) => item.url);
  if (!unique.length) {
    out.reason = 'not-found';
    return out;
  }

  /* 硬件身份判定：FN 通道取基线 UUID，再与每个候选比对，命中即为同一台物理机 */
  const matched = await matchByHardware(server, unique);
  out.fnUuid = matched.base.uuid || '';
  out.fnHostName = matched.base.hostName || '';
  out.fnHwidError = matched.base.ok ? '' : matched.base.error || '';
  const hits = matched.hits;
  const hitUrls = new Set(hits.map((item) => item.url));

  /* 3.5.3：连候选的设备身份一起带出去。只给 url 时渲染层无法展示「这是哪台机器」，
     用户确认时看不到设备标识就只能盲选。3.6.0 追加硬件身份（主机名与是否命中）。 */
  out.detail = unique.map((item) => {
    const probe = matched.probes.get(item.url);
    return {
      url: item.url,
      label: item.label || '',
      protocol: item.protocol || '',
      encrypted: item.protocol === 'https',
      deviceId: item.deviceId || '',
      fingerprint: item.fingerprint || '',
      hostName: (probe && probe.hostName) || '',
      hwidMatched: hitUrls.has(item.url)
    };
  });

  let chosen = hits.length ? hits[0] : null;
  if (chosen) {
    out.matchedBy = 'hwid';
  } else {
    /* 硬件判据失效（UUID 读不到 / FN 通道不可达）时，原来「本网段只有一台飞牛」
       就直接自动绑定，等于把用户的 NAS 归属交给邻居家的设备猜——公司网、合租房里
       扫到的唯一一台基本都是别人的机器。3.7.0 BUG-NET-1：这里只把候选交出去，
       由用户在看到设备标识/指纹后显式确认，绝不自动写盘。 */
    if (unique.length > 1) {
      out.reason = 'ambiguous';
      return out;
    }
    out.reason = 'needs-confirm';
    out.lanUrl = unique[0].url;
    out.fingerprint = unique[0].fingerprint || '';
    out.deviceId = unique[0].deviceId || '';
    out.deviceSign = unique[0].deviceSign || '';
    out.matchedBy = 'none';
    return out;
  }
  out.ok = true;
  out.reason = 'auto';
  out.lanUrl = chosen.url;
  out.fingerprint = chosen.fingerprint || '';
  out.deviceId = chosen.deviceId || '';
  out.deviceSign = chosen.deviceSign || '';
  out.hostName = (matched.probes.get(chosen.url) || {}).hostName || '';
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

  /* 绑定锚点：设备唯一标识优先（证书续期不影响），没有标识的旧绑定退回证书指纹 */
  const expected = {
    fingerprint: String(server.lanFingerprint || '').toLowerCase(),
    deviceId: String(server.lanDeviceId || '').toLowerCase()
  };
  const hasAnchor = Boolean(expected.deviceId || expected.fingerprint);
  const result = await verifyIdentity(server, base.lanUrl, expected);
  base.lanFingerprint = expected.fingerprint;
  base.lanDeviceId = expected.deviceId;
  /* 现场读到的设备标识只做展示/升级提示，不静默写回绑定：锚点是否升级必须由用户重新绑定决定 */
  base.lanDeviceSeen = result.deviceId || '';
  base.lanMatchedBy = result.matchedBy || '';
  if (!result.alive) {
    base.routeReason = 'lan-offline';
    return base;
  }
  if (!result.identityOk) {
    /* 身份不符 / 绑定未经确认：宁可走 FN 通道，也不静默连到别人的 NAS */
    base.routeReason = hasAnchor ? 'lan-identity-mismatch' : 'lan-unconfirmed';
    base.lanProblem = hasAnchor ? 'identity' : 'unconfirmed';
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
  /* 身份锚必须与主站路由一致：设备标识优先、证书指纹兜底。
     只拿指纹去比，会让“证书换过、设备没换”的 NAS 在端口页被判成身份不符而回退 FN ID */
  const expectedFingerprint = String(server.lanFingerprint || '').toLowerCase();
  const expectedDeviceId = String(server.lanDeviceId || '').toLowerCase();
  const hasAnchor = Boolean(expectedDeviceId || expectedFingerprint);
  const identity = await verifyIdentity(server, lanUrl, {
    fingerprint: expectedFingerprint,
    deviceId: expectedDeviceId
  });
  if (!identity.alive) {
    base.routeReason = 'lan-offline';
    return base;
  }
  if (!identity.identityOk) {
    base.routeReason = hasAnchor ? 'lan-identity-mismatch' : 'lan-unconfirmed';
    return base;
  }
  const hit = await containers.resolve({
    lanUrl,
    containerUrl,
    hintTitle: opts.hintTitle,
    hintTitles: opts.hintTitles,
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
  /* 容器端口可能只有 https：协议要跟着结果一起上去，前端才能直接按 url 加载 */
  base.protocol = hit.protocol === 'https' ? 'https' : 'http';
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
  tlsIdentity,
  parseDeviceIdentity,
  identify,
  verifyIdentity,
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
