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

/* NAS 对未开放端口是 DROP 而不是 RST，每个端口都要等到超时，
   单次超时直接决定整轮扫描耗时（16384 个高位端口里只有一个是真的） */
const CONNECT_TIMEOUT = 300;
/* 不在单端口上重试（DROP 场景下重试等于把成本翻倍），改成整轮复核，
   成本一样但覆盖的是"整轮抖动"，而不是同一个端口的两次相邻尝试 */
const CONNECT_TRIES = 1;
const SNIFF_TIMEOUT = 1000;
const SCAN_CONCURRENCY = 1024;
/* 复核轮（整表重扫一次）用更短的超时和更高并发：这一轮只为捞回被整轮丢包丢掉的端口，
   不需要给每个端口留足握手时间，越便宜越好 */
const FAST_TIMEOUT = 200;
const FAST_CONCURRENCY = 1536;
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
const MISS_TTL = 3 * 60 * 1000;
/* 两次全量扫描的最小间隔：连续猛扫会让本机内核把新连接丢在门口，
   结果就是"刚扫到过的端口，第二次扫反而扫不到"，白白回退 FN Connect */
const SCAN_GAP = 6000;
/* 扫描顺序：容器最常用的高位段在前，命中就能立刻停 */
const PORT_ORDER = [[49152, 65535], [3000, 10000], [49151, 10001], [2999, 1]];

/* 按 NAS 缓存的端口表：key = 内网主机名 */
const tables = new Map();
/* 按容器子域名缓存的命中结果：key = 容器 host */
const hits = new Map();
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

/** 取某个端口的页面标题；明文打到 https 端口时 nginx 会回 400，这类端口不参与直连 */
function sniffPort(host, port, timeout) {
  const wait = Number(timeout) > 0 ? Number(timeout) : SNIFF_TIMEOUT;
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
        timeout: wait,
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

function hitOf(table, hints) {
  if (!table || !table.entries.length) return null;
  const matched = table.entries.filter((item) => matchAny(hints, item.title));
  if (!matched.length) return null;
  /* 多个同标题端口时取端口最大的，容器反代条目落在高位段 */
  matched.sort((left, right) => right.port - left.port);
  return matched[0];
}

/**
 * 扫描一台 NAS 的端口表。带 hint 时命中即停（表标记为不完整），不带 hint 时扫完全量。
 * 首轮只扫容器常驻段（core），判「有没有」够用；要判「确实没有」时由调用方补全表复核。
 * @returns {Promise<{entries:Array, complete:boolean, cursor:number, hit:object|null}>}
 */
function waitScanSlot() {
  const wait = SCAN_GAP - (Date.now() - lastScanAt);
  if (wait > 0) return new Promise((done) => setTimeout(done, wait)).then(() => { lastScanAt = Date.now(); });
  lastScanAt = Date.now();
  return Promise.resolve();
}

function scanHost(lanHost, hints) {
  return waitScanSlot().then(() => scanHostNow(lanHost, hints, { core: true }));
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
        if (info && info.protocol === 'http' && info.title) break;
      }
      if (!info || info.protocol !== 'http' || !info.title || isFnosMain(info.title)) continue;
      entries.push({ port, title: info.title });
      if (matchAny(hints, info.title)) {
        hit = { port, title: info.title };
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
      if (info.protocol !== 'http' || !info.title || isFnosMain(info.title)) continue;
      keep({ port, title: info.title });
      if (matchAny(hints, info.title)) {
        hit = { port, title: info.title };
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
    if (!cached.ok) return { ok: false, reason: 'port-not-found' };
    /* 命中缓存也要确认端口还活着：容器重建后端口会变，别把标签带到已经废弃的端口上 */
    if (await probePort(lanHost, cached.entry.port, CONNECT_TIMEOUT)) return build(cached.entry);
    hits.delete(containerHost);
  }

  const hints = normalizeHints(opts);
  let table = opts.force ? null : freshTable(lanHost);

  /* 表里已有该应用就不必再扫 */
  let matched = hitOf(table, hints);
  if (!matched && !hints.length) {
    /* 没有标题就没有认领端口的依据：全量扫完也分不清哪个端口是这个容器，
       白等二十秒再回退 FN Connect 不如直接回退，端口表里只有一个端口时才认它 */
    if (table && table.entries.length === 1) matched = table.entries[0];
  } else if (!matched) {
    const budget = Date.now() + SCAN_BUDGET;
    let scanned = await scanHost(lanHost, hints);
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
      /* 复核轮的时间下限要单独保底：前面的补探已经吃掉一段预算，
         如果直接按剩余预算收紧，复核轮会走到一半被截断，结果又是「没扫完」 */
      const left = Math.max(12000, budget - Date.now());
      scanned = await scanHostNow(lanHost, hints, {
        /* 整表快扫复核：捞回被整轮丢包丢掉的端口，同时把「确实没有」的依据凑齐 */
        seedEntries: merged,
        fast: true,
        budget: left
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
    /* 标题对不上但只有唯一一个非主站端口时，认为它就是该容器应用 */
    if (!matched && !hints.length && table.entries.length === 1) matched = table.entries[0];
    if (!matched && hints.length && table.complete && table.entries.length === 1) matched = table.entries[0];
    /* 还有端口没扫完就不写失败缓存：把「没来得及扫」当成「不存在」，
       会让接下来 3 分钟内的打开直接走 FN Connect */
    if (!matched && !swept) {
      return { ok: false, reason: 'port-scan-incomplete' };
    }
  }

  if (!matched) {
    hits.set(containerHost, { at: Date.now(), lanHost, ok: false, entry: null });
    return { ok: false, reason: 'port-not-found' };
  }

  hits.set(containerHost, { at: Date.now(), lanHost, ok: true, entry: { port: matched.port, title: matched.title } });
  return build(matched);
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
      title: String(value.entry.title || '')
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
    if (!isFnContainerHost(key)) return;
    if (hits.has(key)) return;
    hits.set(key, { at: Date.now(), lanHost, ok: true, entry: { port, title: String(item.title || '') } });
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
        title: String(item.title || '').slice(0, 120)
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
    if (tables.has(lanHost)) return;
    const entries = table.entries
      .map((item) => ({ port: Number(item && item.port) || 0, title: String((item && item.title) || '') }))
      .filter((item) => item.port > 0 && item.title);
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
}

module.exports = {
  isFnContainerHost,
  normalizeLabel,
  titleMatches,
  matchAny,
  resolve,
  forget,
  clear,
  hitsSnapshot,
  hydrate,
  tableSnapshot,
  hydrateTables,
  CONNECT_TIMEOUT,
  TABLE_TTL,
  MISS_TTL
};
