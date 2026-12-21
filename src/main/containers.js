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
 * 安全边界：本模块只负责「找端口」，是否允许直连由 lan.js 的身份校验决定。
 * https 容器端口同样纳入发现：明文探一次，对端回 400 或直接断连时再用 TLS 探标题。
 * 自签证书不在这里放宽，直连时由 ipc.js 的 certificate-error 按「已验证的容器端口」放行，
 * 没通过身份校验的 NAS 根本走不到这一步。
 */

const net = require('node:net');
const http = require('node:http');
const https = require('node:https');

const addr = require('./addr');

/* NAS 对未开放端口是 DROP 而不是 RST，每个端口都要等到超时，
   单次超时直接决定整轮扫描耗时（16384 个高位端口里只有一个是真的） */
const CONNECT_TIMEOUT = 300;
/* 不在单端口上重试（DROP 场景下重试等于把成本翻倍），改成整轮复核，
   成本一样但覆盖的是"整轮抖动"，而不是同一个端口的两次相邻尝试 */
const CONNECT_TRIES = 1;
const SNIFF_TIMEOUT = 1000;
/* 3.7.0 BUG-NET-16：原来是 1024，一秒钟内向 NAS 吐出上千个半开连接，
   家用路由器/AP 的 NAT 会话表当场就被打满，家里其它设备一起断网。
   按 300 收敛：单端口 300ms 超时下仍然能在 20 秒内扫完高位段。 */
const SCAN_CONCURRENCY = 300;
/* 复核轮（整表重扫一次）用更短的超时和更高并发：这一轮只为捞回被整轮丢包丢掉的端口，
   不需要给每个端口留足握手时间，越便宜越好。
   3.7.0 BUG-NET-16：原来是 1536，比首轮还猛，等于用更狠的洪峰去救洪峰打掉的结果，降到 400。 */
const FAST_TIMEOUT = 200;
const FAST_CONCURRENCY = 400;
const SNIFF_CONCURRENCY = 16;
/* 标题抓取失败（超时/连接被断）不代表端口不是容器，扫完对这些端口补探一次 */
const SNIFF_RETRY = 1;
const RESNIFF_CONCURRENCY = 8;
/* 补探是兜底动作，不能反客为主：数量、超时、总时长都压住，
   否则几十个「端口开着但不是 HTTP」的服务会把一次判定拖成半分钟 */
const RESNIFF_LIMIT = 32;
const RESNIFF_TIMEOUT = 600;
const RESNIFF_BUDGET = 4000;
const SCAN_DEADLINE = 20000;
/* 首轮没扫完时继续扫、扫完也没命中时整轮复核的预算与轮数上限 */
const SCAN_BUDGET = 25000;
const SCAN_ROUNDS = 2;
const TABLE_TTL = 10 * 60 * 1000;
/* 失败缓存只压 30 秒：端口没找到多半是这一轮扫描被本机网络抖动打掉，
   压 3 分钟会把「下一次打开就能直连」的窗口一起关掉 */
const MISS_TTL = 30 * 1000;
/* 「这一轮没扫完」的短缓存：既不让标签每次打开都干等二十几秒，
   也不把没扫完的结论当成「确实没有端口」保留整个 MISS_TTL */
const INCOMPLETE_TTL = 15 * 1000;
/* 两次全量扫描的最小间隔：连续猛扫会让本机内核把新连接丢在门口，
   结果就是"刚扫到过的端口，第二次扫反而扫不到"，白白回退 FN Connect。
   这只管节奏；多个标签同时开容器页时的并发，由下面的扫描队列串起来 */
const SCAN_GAP = 6000;
/* 复核轮的保底时间：前面的补探会吃掉一段预算，给复核轮留够，否则它会在半途被截断 */
const RESWEEP_BUDGET = 12000;
/* 已验证的容器端口信任窗口：端口是刚扫出来且校验过内容的，窗口内允许跳过自签证书拦截 */
const TRUST_TTL = 10 * 60 * 1000;
/* 扫描顺序：容器最常用的高位段在前，命中就能立刻停 */
const PORT_ORDER = [[49152, 65535], [3000, 10000], [49151, 10001], [2999, 1]];

/* 按 NAS 缓存的端口表：key = 内网主机名 */
const tables = new Map();
/* 按容器子域名缓存的命中结果：key = 容器 host */
const hits = new Map();
/* 已验证的容器直连端口：key = `<主机>:<端口>`，value = 信任到期时间 */
const trusted = new Map();
/* 上一次全量扫描的开始时间，用来压住连续扫描 */
let lastScanAt = 0;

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

/**
 * 任一候选标题命中即算命中。
 * 标签标题可能被用户改过（自定义名称），此时会话里记录的原始标题才是对得上的那个，
 * 只拿一个标题去比会让端口页永远换不到内网地址，只能回退 FN Connect。
 */
function matchAny(hints, title) {
  const list = Array.isArray(hints) ? hints : [hints];
  return list.some((item) => titleMatches(item, title));
}

/* 归一化候选标题：去空、去重、限个数（每多一个候选只是多几次字符串比较） */
function normalizeHints(options) {
  const opts = options || {};
  const raw = Array.isArray(opts.hintTitles) ? opts.hintTitles.slice() : [];
  if (opts.hintTitle) raw.unshift(opts.hintTitle);
  const out = [];
  raw.forEach((item) => {
    const value = String(item || '').trim();
    if (!value) return;
    if (out.indexOf(value) >= 0) return;
    out.push(value);
  });
  return out.slice(0, 4);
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

/* 容器反代真正会落在的段：高位段（Docker 随机映射）+ 常用应用段。
   判定「有没有」先只扫这两段，扫不到再整表复核，省掉十几秒的空转。 */
function listPorts(coreOnly) {
  const out = [];
  (coreOnly ? PORT_ORDER.slice(0, 2) : PORT_ORDER).forEach((item) => {
    const from = Number(item[0]) || 0;
    const to = Number(item[1]) || 0;
    const step = from >= to ? -1 : 1;
    for (let port = from; step > 0 ? port <= to : port >= to; port += step) {
      if (port > 0 && port <= 65535) out.push(port);
    }
  });
  return out;
}

/** 单次 TCP 握手（成功即可达，不看证书/HTTP 状态） */
function probeOnce(host, port, timeout) {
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

/**
 * 端口是否可连：单次失败不再直接判关闭，同一端口补一次握手。
 * 高并发下内核丢 SYN 很常见，首次失败就丢掉会把活着的容器端口判成关闭，最终整条链路回退 FN Connect。
 */
async function probePort(host, port, timeout) {
  for (let attempt = 0; attempt < CONNECT_TRIES; attempt += 1) {
    if (await probeOnce(host, port, timeout)) return true;
  }
  return false;
}

/* 取一个端口上应用页面的标题：明文先探，对端只认 TLS 时再补一次 TLS 探测 */
function requestTitle(options) {
  const opts = options || {};
  const wait = Number(opts.timeout) > 0 ? Number(opts.timeout) : SNIFF_TIMEOUT;
  const client = opts.secure ? https : http;
  const protocol = opts.secure ? 'https' : 'http';
  const requestOptions = {
    host: opts.host,
    port: opts.port,
    path: '/',
    method: 'GET',
    timeout: wait,
    headers: { 'User-Agent': 'fnos-desktop/container-probe', Accept: 'text/html' }
  };
  /* 只为抓标题：容器反代的自签证书在这里不做信任判断，信任由直连时的 certificate-error 决定 */
  if (opts.secure) requestOptions.rejectUnauthorized = false;
  const pin = String(opts.pin || '').replace(/:/g, '').toLowerCase();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let request;
    let peerFingerprint = '';
    try {
      request = client.request(requestOptions, (res) => {
        const status = Number(res.statusCode) || 0;
        /* 明文打到 TLS 端口、TLS 打到明文端口，对端都直接回 400/426：不读正文，交给另一种协议再探 */
        if (status === 400 || status === 426) {
          res.resume();
          finish({ port: opts.port, protocol, rejected: true, status, title: '', fingerprint: peerFingerprint });
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          /* 3.7.0 BUG-NET-15：超限立刻断开，原来只停止拼接却把剩余 body 全收完，
             盲扫几十个端口时每个都在拖着一条长连接 */
          if (body.length >= 16384) {
            try { res.destroy(); } catch (err) { /* 忽略 */ }
            finish({ port: opts.port, protocol, rejected: false, status, title: titleOf(body), fingerprint: peerFingerprint });
            return;
          }
          body += chunk;
        });
        res.on('end', () => finish({
          port: opts.port, protocol, rejected: false, status, title: titleOf(body), fingerprint: peerFingerprint
        }));
        res.on('error', () => finish(null));
      });
    } catch (err) {
      finish(null);
      return;
    }
    /* 3.7.0 BUG-NET-4：容器 HTTPS 端口关掉了证书校验（自签必须关），
       但关掉校验不等于放弃身份核对：绑定过指纹的端口必须比对指纹，
       否则同网段任何一台机器抢注这个端口都能冒充容器入口。 */
    request.on('socket', (socket) => {
      if (!opts.secure || !socket || typeof socket.on !== 'function') return;
      socket.on('secureConnect', () => {
        try {
          const cert = socket.getPeerCertificate ? socket.getPeerCertificate() : null;
          const raw = (cert && (cert.fingerprint256 || cert.fingerprint)) || '';
          peerFingerprint = String(raw).replace(/:/g, '').toLowerCase();
        } catch (err) {
          peerFingerprint = '';
        }
        if (!pin) return;
        if (peerFingerprint === pin) return;
        try { request.destroy(); } catch (err) { /* 忽略 */ }
        finish({ port: opts.port, protocol, rejected: true, status: 0, title: '', fingerprint: peerFingerprint, identity: 'mismatch' });
      });
    });
    request.on('timeout', () => {
      try { request.destroy(); } catch (err) { /* 忽略 */ }
      finish(null);
    });
    request.on('error', () => finish(null));
    request.end();
  });
}

/**
 * 取某个端口的页面标题。
 * 明文先探：拿到标题就是普通 http 容器；对端只认 TLS 时明文会回 400，或被直接断连，
 * 这两种情况再补一次 TLS 探测。3.4.5 之前 https 容器端口在这里就被丢掉了，
 * 结果这类容器永远只能回退 FN Connect。
 */
async function sniffPort(host, port, timeout, pin) {
  const plain = await requestTitle({ secure: false, host, port, timeout });
  if (plain && !plain.rejected && plain.title) return plain;
  const secure = await requestTitle({ secure: true, host, port, timeout, pin });
  /* 3.7.0 BUG-NET-4：指纹对不上就是明确拒绝，不再退回去用别的依据认领这个端口 */
  if (secure && secure.identity === 'mismatch') return secure;
  if (secure && !secure.rejected && secure.title) return secure;
  /* TLS 拿到响应但没有标题：仍记为 https 端口，交给内容校验兜底，别当它不存在 */
  if (secure && !secure.rejected) return secure;
  return plain;
}

/* 明显不是容器应用的页面：默认页、网关错误页、占位页。
   标题常带尾巴（「Welcome to nginx!」），所以结尾标点一律不挑；同类默认页统一收进来，
   否则唯一端口兜底会把标签送到这台 NAS 上占着端口的反代默认页。 */
const PLACEHOLDER_TITLE = /^(?:welcome to (?:nginx|openresty|tengine|apache)[!.]?|iis windows server|apache2.*default page|apache http server test page|test page|it works[!.]?|index of \/|400 bad request|401 unauthorized|403 forbidden|404 not found|500 internal server error|502 bad gateway|503 service unavailable|bad gateway|service unavailable|error)$/i;

/**
 * 唯一端口兜底前的内容校验。
 * 标题对不上时，至少要确认这个端口上跑的是「一个能打开的应用页面」，
 * 而不是路由器管理页、反代默认页或错误页 —— 端口被别的服务占用时，
 * 唯一兜底会把标签直接带到错误的服务上，比回退 FN Connect 更糟。
 * @returns {Promise<boolean>}
 */
async function verifyCandidate(lanHost, entry, hints) {
  if (!entry || !entry.port) return false;
  /* 3.7.0 BUG-NET-4：已记录指纹的 https 端口必须比中同一张证书才算它 */
  const info = await sniffPort(lanHost, entry.port, SNIFF_TIMEOUT, entry.protocol === 'https' ? entry.fingerprint : '');
  if (!info) return false;
  if (info.identity === 'mismatch') return false;
  if (entry.protocol === 'https' && entry.fingerprint && info.fingerprint && info.fingerprint !== entry.fingerprint) return false;
  const status = Number(info.status) || 0;
  if (status >= 500) return false;
  const title = String(info.title || '');
  if (title && isFnosMain(title)) return false;
  if (title && PLACEHOLDER_TITLE.test(title)) return false;
  /* 无标题的容器很常见（纯前端首页、登录跳转），状态码正常就放行 */
  if (!title) return status > 0;
  const list = Array.isArray(hints) ? hints : [];
  if (!list.length) return true;
  /* 有候选标题但对不上：这个端口八成是别的应用，不做唯一兜底 */
  return matchAny(list, title);
}

/**
 * 3.7.0 BUG-NET-4：https 端口把对端证书指纹一起记下来。
 * 容器反代用的是自签证书，没法走系统信任链，唯一能核对的锚点就是"上次见到的那张证书"。
 */
function entryOf(port, info) {
  return {
    port,
    title: String((info && info.title) || ''),
    protocol: info && info.protocol === 'https' ? 'https' : 'http',
    fingerprint: String((info && info.fingerprint) || '')
  };
}

/**
 * 3.7.0 BUG-NET-2：缓存命中不能只做 TCP 探测。
 * TCP 能连上只说明"有个东西在 listen"，容器重建、端口被别的服务占用都会连着；
 * 必须再确认它真的还在回这个应用的页面（https 还要比中同一张证书）。
 */
async function confirmCached(lanHost, entry) {
  if (!entry || !entry.port) return false;
  const pin = entry.protocol === 'https' ? entry.fingerprint : '';
  const info = await sniffPort(lanHost, entry.port, SNIFF_TIMEOUT, pin);
  if (!info || info.rejected || info.identity === 'mismatch') return false;
  if (!(Number(info.status) > 0)) return false;
  if (entry.protocol === 'https' && entry.fingerprint && info.fingerprint && info.fingerprint !== entry.fingerprint) return false;
  if (info.protocol !== entry.protocol) return false;
  const title = String(info.title || '');
  const saved = String(entry.title || '');
  if (!saved) return true;
  if (!title) return true;
  return titleMatches(saved, title) || titleMatches(title, saved);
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

function hitOf(table, hints) {
  if (!table || !table.entries.length) return null;
  const matched = table.entries.filter((item) => matchAny(hints, item.title));
  if (!matched.length) return null;
  /* 多个同标题端口时取端口最大的，容器反代条目落在高位段 */
  matched.sort((left, right) => right.port - left.port);
  return matched[0];
}

/* 扫描队列：多个标签同时打开容器应用时，各自守着一个「最小间隔」仍会并发猛扫，
   把本机内核的 SYN 队列打满，结果两边都扫不到、整片回退 FN Connect。
   这里改成进程内单队列：同一时刻只跑一个扫描，后来的排在前一个后面，按节奏依次开始。 */
const scanQueue = [];
let scanBusy = false;

function scanDelay(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

function pumpScanQueue() {
  if (scanBusy) return;
  scanBusy = true;
  (async () => {
    try {
      while (scanQueue.length) {
        const item = scanQueue.shift();
        try {
          item.resolve(await item.task());
        } catch (err) {
          item.reject(err);
        }
      }
    } finally {
      scanBusy = false;
    }
  })();
}

/* 排队拿一个扫描位：task 内部完成真正的扫描，队列保证同一时刻只有一个扫描在跑 */
function withScanSlot(task) {
  return new Promise((resolve, reject) => {
    scanQueue.push({ task, resolve, reject });
    pumpScanQueue();
  });
}

/* 真正开扫前压一次节奏，只等一次不叠加 */
async function waitScanGap() {
  const wait = SCAN_GAP - (Date.now() - lastScanAt);
  if (wait > 0) await scanDelay(wait);
  lastScanAt = Date.now();
}

/**
 * 首轮扫描（容器常驻段）。
 * 进队列后先看一眼端口表：排队期间别的标签可能已经把这台 NAS 扫出来，命中就不必再扫一遍。
 * 扫完后立刻并入共享端口表，后面的标签直接复用，不必把同一台 NAS 从零再扫一遍。
 */
function scanHost(lanHost, hints) {
  return withScanSlot(async () => {
    const reuse = freshTable(lanHost);
    const ready = hitOf(reuse, hints);
    if (ready) return { entries: reuse.entries.slice(), complete: Boolean(reuse.complete), cursor: 0, hit: ready };
    await waitScanGap();
    const scanned = await scanHostNow(lanHost, hints, { core: true });
    const base = tables.get(lanHost);
    const entries = base && Array.isArray(base.entries) ? base.entries.slice() : [];
    (scanned.entries || []).forEach((item) => {
      if (!entries.some((exist) => exist.port === item.port)) entries.push(item);
    });
    /* 只并端口，不改 complete：首轮只扫常驻段，扫完不等于整表看过 */
    tables.set(lanHost, {
      at: Date.now(),
      entries,
      complete: Boolean(base && base.complete)
    });
    return scanned;
  });
}

/**
 * 对「端口活着但第一轮没抓到标题」的端口补探标题。
 * 标题抓取是整条发现链路最脆的一环：反代还没热起来、连接被对端提前断开，
 * 都会让一个正常的容器端口在被扫到之后又被丢掉，最后整条链路回退 FN Connect。
 */
async function resniffPorts(lanHost, ports, hints) {
  const entries = [];
  let hit = null;
  let cursor = 0;
  const deadline = Date.now() + RESNIFF_BUDGET;

  const worker = async () => {
    while (!hit && cursor < ports.length && Date.now() < deadline) {
      const port = ports[cursor];
      cursor += 1;
      let info = null;
      for (let attempt = 0; attempt <= SNIFF_RETRY; attempt += 1) {
        info = await sniffPort(lanHost, port, RESNIFF_TIMEOUT);
        if (info && info.title) break;
      }
      if (!info || !info.title || isFnosMain(info.title) || info.identity === 'mismatch') continue;
      const entry = entryOf(port, info);
      entries.push(entry);
      if (matchAny(hints, info.title)) {
        hit = entry;
        return;
      }
    }
  };

  const workers = [];
  const count = Math.min(RESNIFF_CONCURRENCY, ports.length);
  for (let index = 0; index < count; index += 1) workers.push(worker());
  await Promise.all(workers);
  return { entries, hit };
}

/**
 * 扫描端口表。
 * @param {string} lanHost 内网地址
 * @param {Array<string>} hints 候选标题
 * @param {{startCursor?:number, seedEntries?:Array, budget?:number}} [options]
 *   startCursor：从上一轮停下的位置继续（续扫）；seedEntries：继承上一轮已确认端口；
 *   budget：本轮时间预算，默认 SCAN_DEADLINE
 * @returns {Promise<{entries:Array, complete:boolean, cursor:number, hit:object|null}>}
 *   complete=false 表示这一轮被预算打断、还有端口没扫过，此时不能据此判定「端口不存在」
 */
function scanHostNow(lanHost, hints, options) {
  const opts = options || {};
  const ports = listPorts(Boolean(opts.core));
  const state = { stop: false };
  const entries = Array.isArray(opts.seedEntries) ? opts.seedEntries.slice() : [];
  const unreadable = [];
  const budget = Number(opts.budget) > 0 ? Number(opts.budget) : SCAN_DEADLINE;
  const deadline = Date.now() + budget;
  const timeout = opts.fast ? FAST_TIMEOUT : CONNECT_TIMEOUT;
  const pressure = opts.fast ? FAST_CONCURRENCY : SCAN_CONCURRENCY;
  let cursor = Math.max(0, Math.floor(Number(opts.startCursor) || 0));
  let hit = null;

  const keep = (item) => {
    if (!entries.some((exist) => exist.port === item.port)) entries.push(item);
  };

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
      const open = await probePort(lanHost, port, timeout);
      if (!open || state.stop) continue;
      const info = await sniffPort(lanHost, port);
      if (!info) {
        /* 端口活着但这一轮没拿到响应：记下来等扫完补探，别当它不存在 */
        if (unreadable.length < RESNIFF_LIMIT) unreadable.push(port);
        continue;
      }
      if (!info.title || isFnosMain(info.title) || info.identity === 'mismatch') continue;
      const entry = entryOf(port, info);
      keep(entry);
      if (matchAny(hints, info.title)) {
        hit = entry;
        state.stop = true;
        return;
      }
    }
  };

  const count = Math.min(pressure, ports.length);
  const workers = [];
  for (let index = 0; index < count; index += 1) workers.push(worker());

  return Promise.all(workers).then(async () => {
    const done = cursor >= ports.length;
    if (!hit && unreadable.length) {
      const again = await resniffPorts(lanHost, unreadable, hints);
      again.entries.forEach(keep);
      if (again.hit) hit = again.hit;
    }
    return { entries, complete: done, cursor, hit };
  });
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
  const build = (item) => {
    /* 端口上跑的是 http 还是 https 由探测结果决定：写死 http 会让 https 容器打开后只看到 400 页 */
    const protocol = item && item.protocol === 'https' ? 'https' : 'http';
    const origin = `${protocol}://${lanHost}:${item.port}`;
    trust(lanHost, item.port);
    return {
      ok: true,
      origin,
      url: `${origin}${suffix}`,
      port: item.port,
      title: item.title,
      protocol
    };
  };

  const cached = hits.get(containerHost);
  if (!opts.force && cached && cached.lanHost === lanHost && Date.now() - cached.at < (cached.ok ? TABLE_TTL : (cached.ttl || MISS_TTL))) {
    if (!cached.ok) return { ok: false, reason: cached.reason || 'port-not-found' };
    /* 命中缓存也要确认端口还活着：容器重建后端口会变，别把标签带到已经废弃的端口上。
       3.7.0 BUG-NET-2：只做 TCP 探测不够——端口通只说明有服务在 listen，
       容器重建后端口被别的应用占用时照样通，必须再验一次页面身份（https 还要比中证书指纹） */
    if (await confirmCached(lanHost, cached.entry)) return build(cached.entry);
    hits.delete(containerHost);
  }

  const hints = normalizeHints(opts);
  let table = opts.force ? null : freshTable(lanHost);

  /* 表里已有该应用就不必再扫 */
  let matched = hitOf(table, hints);
  if (!matched && !hints.length) {
    /* 没有标题就没有认领端口的依据：全量扫完也分不清哪个端口是这个容器，
       白等二十秒再回退 FN Connect 不如直接回退；端口表里只有一个端口时，
       仍要先做内容校验，别把标签带到占了这个端口的别的服务上 */
    if (table && table.entries.length === 1 && (await verifyCandidate(lanHost, table.entries[0], hints))) {
      matched = table.entries[0];
    }
  } else if (!matched) {
    const budget = Date.now() + SCAN_BUDGET;
    let scanned = await scanHost(lanHost, hints);
    /* 排队期间别的标签可能已经把结果写进共享端口表：先按共享表判一次，命中就不必再复核一轮 */
    if (!scanned.hit) {
      const shared = freshTable(lanHost);
      const sharedHit = hitOf(shared, hints);
      if (sharedHit) {
        scanned = {
          entries: Array.isArray(shared.entries) ? shared.entries.slice() : [],
          complete: Boolean(shared.complete),
          cursor: 0,
          hit: sharedHit
        };
      }
    }
    const merged = table ? table.entries.slice() : [];
    const mergeIn = (source) => {
      (source || []).forEach((item) => {
        if (!merged.some((exist) => exist.port === item.port)) merged.push(item);
      });
    };
    mergeIn(scanned.entries);
    /* 判定层修复 + 链路层兜底：
       ① 扫描被限速/超时打断时 complete=false，「没扫到」不等于「没有」，从断点接着扫；
       ② 扫完了也没命中，说明这一轮握手被整轮丢包影响，再整轮复核一次取并集。
       两件事都不做就下结论，一次抖动就会让容器页整体回退 FN Connect。 */
    let rounds = 0;
    /* 首轮只扫容器常驻段，扫完不代表整表都看过：swept 只由全表复核轮置位 */
    let swept = false;
    while (!scanned.hit && rounds < SCAN_ROUNDS && Date.now() < budget) {
      rounds += 1;
      /* 等队列位的这段时间里，前面那个标签可能已经扫出来了：命中就不必再复核 */
      const shared = freshTable(lanHost);
      const sharedHit = !scanned.hit ? hitOf(shared, hints) : null;
      if (sharedHit) {
        scanned = {
          entries: Array.isArray(shared.entries) ? shared.entries.slice() : [],
          complete: Boolean(shared.complete),
          cursor: 0,
          hit: sharedHit
        };
        break;
      }
      scanned = await withScanSlot(async () => {
        /* 排队等掉的时间要从本轮预算里扣：复核轮最多花剩余预算（且不超过 12 秒），
           不能反过来抬高超时承诺 */
        await waitScanGap();
        /* 3.7.0 BUG-NET-3：复核轮只能花"总预算剩余"的时间，原来用 Math.max 保底 12 秒，
           等于把整体耗时往上顶到 25 秒承诺之外；剩余预算已经用光就直接收工 */
        const left = Math.min(RESWEEP_BUDGET, budget - Date.now());
        if (left <= 0) {
          return { entries: [], complete: false, cursor: 0, hit: null };
        }
        const sweptNow = await scanHostNow(lanHost, hints, {
          /* 整表快扫复核：捞回被整轮丢包丢掉的端口，同时把「确实没有」的依据凑齐 */
          seedEntries: merged,
          fast: true,
          budget: left
        });
        /* 复核结果也立刻并入共享端口表，排队等着的其它标签可以直接复用 */
        const base = tables.get(lanHost);
        const entries = base && Array.isArray(base.entries) ? base.entries.slice() : [];
        (sweptNow.entries || []).forEach((item) => {
          if (!entries.some((exist) => exist.port === item.port)) entries.push(item);
        });
        tables.set(lanHost, {
          at: Date.now(),
          entries,
          complete: Boolean(base && base.complete) || Boolean(sweptNow.complete)
        });
        return sweptNow;
      });
      if (scanned.complete) swept = true;
      mergeIn(scanned.entries);
    }
    table = {
      at: Date.now(),
      entries: merged,
      complete: swept || Boolean(table && table.complete)
    };
    tables.set(lanHost, table);
    matched = scanned.hit || hitOf(table, hints);
    /* 标题对不上但整台 NAS 只有一个非主站端口时，也要先验内容再认领：
       这个端口被路由器、反代默认页或别的服务占着，唯一兜底就会把标签带错门 */
    if (!matched && table.entries.length === 1 && (!hints.length || table.complete)) {
      const only = table.entries[0];
      if (await verifyCandidate(lanHost, only, hints)) matched = only;
    }
    /* 还有端口没扫完就不写「确实没有」的失败缓存：把「没来得及扫」当成「不存在」，
       会让接下来 3 分钟内的打开直接走 FN Connect。
       但也不能不记：同一台机器刚扫完二十五秒还是没扫完时，紧接着再打开一次，
       重来一轮完整扫描只会让用户再干等一遍。这里单独记一条 15 秒的「没扫完」短缓存，
       过期后自动重新完整扫描，既不吃掉可用窗口，也不让重复打开白等。 */
    if (!matched && !swept) {
      hits.set(containerHost, {
        at: Date.now(),
        lanHost,
        ok: false,
        entry: null,
        reason: 'port-scan-incomplete',
        ttl: INCOMPLETE_TTL
      });
      return { ok: false, reason: 'port-scan-incomplete' };
    }
  }

  if (!matched) {
    hits.set(containerHost, { at: Date.now(), lanHost, ok: false, entry: null });
    return { ok: false, reason: 'port-not-found' };
  }

  hits.set(containerHost, {
    at: Date.now(),
    lanHost,
    ok: true,
    /* 3.7.0 BUG-NET-4：把 https 端口的证书指纹一起记住，下次命中缓存时才有可比对的锚点 */
    entry: {
      port: matched.port,
      title: matched.title,
      protocol: matched.protocol === 'https' ? 'https' : 'http',
      fingerprint: String(matched.fingerprint || '')
    }
  });
  return build(matched);
}

/* 已验证容器端口的信任键：同一台主机上容器端口各不相同，按 host:port 记 */
function trustKey(host, port) {
  return `${String(host || '').toLowerCase().trim()}:${Number(port) || 0}`;
}

/**
 * 记住「这个内网主机:端口」是刚扫出来并确认过内容的容器入口。
 * ipc.js 的 certificate-error 只对这里记过的端口跳过自签证书拦截；
 * 端口没被本模块认领过，仍按原来的设备标识/指纹校验走。
 */
function trust(host, port) {
  const key = trustKey(host, port);
  if (!host || !Number(port)) return;
  const now = Date.now();
  trusted.forEach((expireAt, exist) => {
    if (expireAt <= now) trusted.delete(exist);
  });
  trusted.set(key, now + TRUST_TTL);
}

function isTrusted(host, port) {
  const key = trustKey(host, port);
  const expireAt = trusted.get(key) || 0;
  if (!expireAt) return false;
  if (expireAt <= Date.now()) {
    trusted.delete(key);
    return false;
  }
  return true;
}

/**
 * 导出「容器子域名 -> 内网端口」的成功命中记录，交给上层持久化。
 * 端口只认已经确认过的，失败记录不导出：下一次仍可重新发现。
 */
function hitsSnapshot() {
  const out = {};
  hits.forEach((value, key) => {
    if (!value || !value.ok || !value.entry) return;
    out[key] = {
      lanHost: String(value.lanHost || ''),
      port: Number(value.entry.port) || 0,
      title: String(value.entry.title || '').slice(0, 120),
      protocol: value.entry.protocol === 'https' ? 'https' : 'http',
      /* 3.7.0 BUG-NET-4：指纹要跟着落盘，否则重启后 https 容器端口没有可比对的锚点 */
      fingerprint: String(value.entry.fingerprint || '')
    };
  });
  return out;
}

/**
 * 启动时回灌历史命中：端口发现依赖页面标题，标题拿不到时会白扫一轮再回退 FN Connect。
 * 回灌的端口仍要过两道关才用：容器域名合法、端口可达（resolve 里每次现探）。
 */
function hydrate(map) {
  if (!map || typeof map !== 'object') return 0;
  let count = 0;
  Object.keys(map).forEach((key) => {
    if (count >= 200) return;
    const item = map[key] || {};
    const lanHost = String(item.lanHost || '').trim();
    const port = Number(item.port) || 0;
    if (!lanHost || !port) return;
    /* 3.7.0 BUG-NET-5：回灌的记录来自配置文件，不能原样信任。
       主机必须是合法 IP、端口必须在合法区间，否则一条被改坏的记录会把容器标签带到任意地址 */
    if (!/^[0-9a-fA-F:.]{3,45}$/.test(lanHost)) return;
    if (port <= 0 || port > 65535) return;
    if (!isFnContainerHost(key)) return;
    if (hits.has(key)) return;
    hits.set(key, {
      at: Date.now(),
      lanHost,
      ok: true,
      entry: {
        port,
        /* 标题只是展示与复核用的提示，裁剪长度避免脏数据占满 UI */
        title: String(item.title || '').trim().slice(0, 120),
        protocol: item.protocol === 'https' ? 'https' : 'http',
        /* 3.7.0 BUG-NET-4：https 端口的证书指纹跟着回灌，缺指纹时下次统计按"未绑定"处理 */
        fingerprint: String(item.fingerprint || '').replace(/:/g, '').toLowerCase().slice(0, 128)
      }
    });
    count += 1;
  });
  return count;
}

/**
 * 导出 NAS 端口表：端口发现本质是盲扫，重启后重扫一遍既慢又容易被本机网络限速打掉，
 * 把「这台 NAS 上开过哪些 http 端口、标题是什么」存下来，下次直接匹配。
 */
function tableSnapshot() {
  const out = {};
  let count = 0;
  tables.forEach((table, lanHost) => {
    if (count >= 20) return;
    if (!table || !Array.isArray(table.entries) || !table.entries.length) return;
    out[lanHost] = {
      complete: Boolean(table.complete),
      entries: table.entries.slice(0, 200).map((item) => ({
        port: Number(item.port) || 0,
        title: String(item.title || '').slice(0, 120),
        protocol: item.protocol === 'https' ? 'https' : 'http',
        /* 3.7.0 BUG-NET-4：https 端口的证书指纹随端口表一起持久化 */
        fingerprint: String(item.fingerprint || '')
      }))
    };
    count += 1;
  });
  return out;
}

/** 回灌端口表：端口是否还活着仍由 resolve 现探一次，这里只负责少扫一遍 */
function hydrateTables(map) {
  if (!map || typeof map !== 'object') return 0;
  let count = 0;
  Object.keys(map).forEach((lanHost) => {
    if (count >= 20) return;
    const table = map[lanHost];
    if (!lanHost || !table || !Array.isArray(table.entries)) return;
    /* 3.7.0 BUG-NET-5：端口表同样来自配置文件，主机名与端口必须合法，标题要裁剪 */
    if (!/^[0-9a-fA-F:.]{3,45}$/.test(String(lanHost).trim())) return;
    if (tables.has(lanHost)) return;
    const entries = table.entries
      .map((item) => ({
        port: Number(item && item.port) || 0,
        title: String((item && item.title) || '').trim().slice(0, 120),
        protocol: item && item.protocol === 'https' ? 'https' : 'http',
        fingerprint: String((item && item.fingerprint) || '').replace(/:/g, '').toLowerCase().slice(0, 128)
      }))
      .filter((item) => item.port > 0 && item.port <= 65535 && item.title);
    if (!entries.length) return;
    tables.set(lanHost, { at: Date.now(), entries, complete: Boolean(table.complete) });
    count += 1;
  });
  return count;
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
  trusted.clear();
}

module.exports = {
  isFnContainerHost,
  normalizeLabel,
  titleMatches,
  matchAny,
  resolve,
  forget,
  clear,
  trust,
  isTrusted,
  hitsSnapshot,
  hydrate,
  tableSnapshot,
  hydrateTables,
  CONNECT_TIMEOUT,
  TABLE_TTL,
  MISS_TTL
};
