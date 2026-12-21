'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const {
  app, ipcMain, dialog, shell, session, nativeTheme, BrowserWindow, Menu, clipboard, webContents
} = require('electron');

const store = require('./store');
const addr = require('./addr');
const lan = require('./lan');
const hwid = require('./hwid');
const containers = require('./containers');
const windows = require('./windows');
const tabs = require('./tabs');
const downloads = require('./downloads');
const update = require('./update');
const lock = require('./lock');
const skins = require('./fskin');
const mpv = require('./mpv');
const live = require('./live');
const media = require('./media');
const shortcuts = require('./shortcuts');
const applink = require('./applink');
const logger = require('./logger');

const log = logger.create('ipc');

/* 3.6.2 P3-1：统一 IPC 来源校验。
   远程页面（webview 里的 NAS 页面）与本地界面共用同一套通道，此前没有任何一处校验来源，
   远程页面一旦被注入，写盘、起进程、读凭据、开安装包这些能力就全部可达。
   逐个通道手写校验既容易漏、又会随新增通道失效，这里在注册层统一拦截：
   本地打包页面（file://）放行；webview 只放行它自己该用的 guest:* 与 vault:active。 */
const GUEST_SHARED_CHANNELS = new Set(['vault:active']);

function senderUrlOf(event) {
  try {
    const frame = event && event.senderFrame;
    if (frame && frame.url) return String(frame.url);
  } catch (err) { /* ignore */ }
  try {
    const wc = event && event.sender;
    if (wc && typeof wc.getURL === 'function' && !(wc.isDestroyed && wc.isDestroyed())) {
      return String(wc.getURL() || '');
    }
  } catch (err) { /* ignore */ }
  return '';
}

function isTrustedIpcSender(channel, event) {
  const url = senderUrlOf(event);
  if (!url) return false;
  if (url.indexOf('file://') === 0) return true;
  if (!/^https?:\/\//i.test(url)) return false;
  const name = String(channel || '');
  return name.indexOf('guest:') === 0 || GUEST_SHARED_CHANNELS.has(name);
}

let ipcGuardsInstalled = false;

function installIpcGuards() {
  if (ipcGuardsInstalled) return;
  ipcGuardsInstalled = true;
  const rawHandle = ipcMain.handle.bind(ipcMain);
  const rawOn = ipcMain.on.bind(ipcMain);
  ipcMain.handle = (channel, listener) => rawHandle(channel, function guardedHandle(event) {
    if (!isTrustedIpcSender(channel, event)) {
      log.warn('拒绝不可信来源的 IPC 调用', { channel, url: senderUrlOf(event) });
      return { ok: false, error: '来源校验未通过' };
    }
    return listener.apply(this, arguments);
  });
  ipcMain.on = (channel, listener) => rawOn(channel, function guardedOn(event) {
    if (!isTrustedIpcSender(channel, event)) {
      log.warn('丢弃不可信来源的 IPC 消息', { channel, url: senderUrlOf(event) });
      return;
    }
    listener.apply(this, arguments);
  });
}

/* 3.6.2 P3-2：外链白名单，只对官方与已知来源自动放行 */
const EXTERNAL_HOST_ALLOW = [
  'github.com', 'githubusercontent.com', 'githubassets.com', 'github.io',
  'fnos.net', 'fnnas.com', 'fnnas.net',
  'bilibili.com', 'b23.tv', 'assrt.net'
];

function isTrustedExternalHost(host) {
  const name = String(host || '').toLowerCase();
  if (!name) return false;
  for (const base of EXTERNAL_HOST_ALLOW) {
    if (name === base || name.slice(-(base.length + 1)) === '.' + base) return true;
  }
  return false;
}

/* settings:patch 只接受已知设置项：渲染层若传入任意键，会顺着深合并写进配置文件，
   既可能污染其它模块的状态，也能绕过密码/路径这类专用流程。 */
const SETTINGS_PATCH_KEYS = new Set([
  'theme', 'restoreTabs', 'closeAction', 'downloadDir', 'askDownloadPath', 'downloadNotify',
  'openLinkInTab', 'externalBrowserForLinks', 'skinId', 'titlebarMode', 'titlebarHeight',
  'roundedCorners', 'blurTitlebar', 'accent', 'gpuCompatible',
  'autoStart', 'keepLogin', 'lanPrefer',
  'mpvEnabled', 'alwaysUseMpv', 'mpvPath', 'mpvEmbed', 'mpvExtraArgs', 'mpvHwDecode',
  'mpvCache', 'mpvHelper', 'sniffMedia', 'sniffFallback',
  'liveEnabled', 'livePlaylist', 'liveLastChannel', 'liveEpgUrl', 'liveLine',
  'maxConcurrentDownloads', 'lockEnabled', 'lockOnStart', 'lockIdleMinutes',
  'bossKeyEnabled', 'bossKey', 'shortcuts', 'appShortcuts', 'autoCheckUpdate', 'lastUpdateCheck'
]);
/* 启动密码只走 lock 的专用流程（散列+校验），不允许随设置项直接写入 */
const SETTINGS_PATCH_BLOCKED = new Set(['lockPassword', '__proto__', 'constructor', 'prototype']);

function pickSettingsPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return {};
  const out = {};
  for (const key of Object.keys(patch)) {
    if (!SETTINGS_PATCH_KEYS.has(key) || SETTINGS_PATCH_BLOCKED.has(key)) continue;
    out[key] = patch[key];
  }
  return out;
}

function senderWindow(event) {
  try {
    return BrowserWindow.fromWebContents(event.sender);
  } catch (err) {
    return null;
  }
}

function broadcast(channel, payload) {
  [windows.getMain(), windows.getConnect(), windows.getSettings(), windows.getDownloads(), windows.getLive()]
    .forEach((win) => {
      if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
    });
}

function activePartition() {
  const server = store.activeServer();
  if (!server) return 'persist:fnos';
  return store.partitionOf(server.id);
}

function sessionOf(partition) {
  try {
    return session.fromPartition(partition);
  } catch (err) {
    return session.defaultSession;
  }
}

/* store 的服务器方法统一返回 { ok, server, ... } 包装，
   这里统一取出真正的服务器对象，避免把包装当服务器用（id/url 为 undefined）。 */
function unpackServer(result) {
  if (!result || typeof result !== 'object') return null;
  const inner = result.server;
  return inner && typeof inner === 'object' ? inner : result;
}

function ensureSession(partition) {
  const ses = sessionOf(partition);
  try {
    downloads.attach(ses);
    media.attach(ses);
  } catch (err) {
    log.error('挂载分区能力失败', err && err.message);
  }
  return ses;
}

/* 运行时线路：设备保存的地址不变（FN ID 仍是 FN ID），只有本次加载的目标地址可能改成内网 IP。
   本机就在内网 -> 走内网 IP；不在内网（探测不通）-> 继续用 FN ID。 */
async function runtimeServer(server) {
  if (!server || !server.id) return server;
  try {
    const settings = store.getSettings();
    return await lan.resolve(server, { lanPrefer: settings.lanPrefer !== false });
  } catch (err) {
    log.error('内网直连判定失败，回退保存的地址', err && err.message);
    return server;
  }
}

let lanProbeBusy = false;

/* FN ID 设备尚未绑定内网地址时，后台扫一遍本机网段。
   3.4.0 起只广播候选、不写设备记录：扫到「一台飞牛」不等于它就是用户填的那个 FN ID，
   自动绑定会把用户静默连到邻居的 NAS 上。是否直连、连哪台，必须由用户在设置页确认。 */
async function probeLan(server, options) {
  const opts = options || {};
  if (lanProbeBusy) return null;
  if (!server || !server.id || !lan.isFnServer(server)) return null;
  if (server.lanUrl) return null;
  const settings = store.getSettings();
  if (settings.lanPrefer === false) return null;
  lanProbeBusy = true;
  try {
    const list = await lan.discover();
    /* 3.7.0 BUG-NET-7：这里只是提示"网段里有像飞牛的机器"，用 suspect；
       verified 必须建立在与已记录锚点比对之上，不能靠对端自称 */
    const picks = list.filter((item) => item.suspect);
    if (!picks.length) return null;
    log.info(`内网发现 ${picks.length} 台飞牛设备，等待用户在设置页确认后再直连`);
    if (!opts.silent) {
      broadcast('lan:candidate', {
        serverId: server.id,
        serverName: server.name || server.url,
        list: picks.map((item) => ({
          url: item.url,
          label: item.label,
          protocol: item.protocol,
          encrypted: item.protocol === 'https',
          fingerprint: item.fingerprint || '',
          deviceId: item.deviceId || ''
        }))
      });
    }
    return picks;
  } catch (err) {
    log.error('内网自动发现失败', err && err.message);
    return null;
  } finally {
    lanProbeBusy = false;
  }
}

/* 绑定内网地址前先确认这个地址到底是什么设备，并取回它的身份指纹 */
/* ── 内网绑定归属守卫（3.5.4）─────────────────────────────────
   绑定记录里的设备标识（或证书指纹）就是「这台 FN ID 属于哪台 NAS」的唯一基准。
   3.5.3 只做到「首次不自动写锚点」，用户手动绑定时仍然是「谁在线就绑谁」，
   于是换个地址再绑一次照样能绑到局域网里另一台飞牛。3.5.4 起：
   - 已绑定设备时，新地址必须对上已有锚点，对不上一律拒绝，绝不改写锚点；
   - 确需更换 NAS，只能先显式解绑（lanUrl 置空）再绑定，让「换机器」这件事暴露给用户；
   - 没有锚点时的首次绑定必须带用户显式确认，程序化路径无法落盘。 */
function shortIdent(value) {
  const text = String(value || '');
  return text ? `${text.slice(0, 8)}…` : '无身份记录';
}

/* ── 硬件归属基准（3.6.1）────────────────────────────────────────────
   3.6.0 只用硬件 UUID 支撑「自动绑定」的自动确认，手动绑定路径（设置页「绑定这台」、
   主窗「直连这台」）完全没走这个判据：只要该设备没有锚点（新设备、或刚点了「解除绑定」），
   点哪个候选就能绑哪台，于是照样能把 A 的 FN ID 绑到内网的 B。
   3.6.1 把硬件身份升级为「归属基准」，并下移到唯一写盘入口 bindLan()：
   基准取「该设备已记录的 lanUuid」或「FN 通道匿名读到的 bios.system.uuid」，
   与候选地址读到的 UUID 不一致即拒绝，且不受 confirm / replace 影响。 */
const HWID_TIMEOUT = 3500;
const HWID_CONCURRENCY = 3;
const ownerUuidCache = new Map();

/**
 * 取该设备「应该属于哪台物理机」的硬件 UUID 基准。
 * @param {object} server store 中的设备记录
 * @returns {Promise<{ok:boolean,matchKey:string,uuid:string,hostName:string,source:string,error:string}>}
 */
async function ownerHwid(server) {
  const saved = String((server && server.lanUuid) || '').toLowerCase();
  if (saved) return { ok: true, matchKey: saved, uuid: saved, hostName: '', source: 'record', error: '' };
  const url = String((server && server.url) || '');
  if (!url) return { ok: false, matchKey: '', uuid: '', hostName: '', source: 'none', error: 'no-url' };
  const cached = ownerUuidCache.get(url);
  if (cached && cached.ok) return cached;
  const res = await hwid.probe(url, { timeout: HWID_TIMEOUT });
  const out = {
    ok: Boolean(res && res.ok && res.matchKey),
    matchKey: String((res && res.matchKey) || ''),
    uuid: String((res && res.uuid) || ''),
    hostName: String((res && res.hostName) || ''),
    source: 'fn',
    error: String((res && res.error) || '')
  };
  /* 只缓存成功结果：FN 通道偶发不可达不能被固化成长期结论 */
  if (out.ok) {
    /* 3.6.2：缓存必须封顶。切换设备、地址变化都会产生新 key，只增不删会持续占内存 */
    if (ownerUuidCache.size >= 200 && !ownerUuidCache.has(url)) {
      const oldest = ownerUuidCache.keys().next();
      if (!oldest.done) ownerUuidCache.delete(oldest.value);
    }
    ownerUuidCache.set(url, out);
  }
  return out;
}

/**
 * 给扫描结果补上硬件身份：标出哪些候选和当前 FN 设备是同一台物理机。
 * @param {object|null} server 当前设备
 * @param {Array} list discover 出的候选
 */
async function annotateHwid(server, list) {
  const owner = server ? await ownerHwid(server) : { ok: false, matchKey: '', uuid: '', source: 'none', error: '' };
  const probes = new Map();
  const targets = list.filter((item) => item && item.protocol === 'https');
  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      const item = targets[cursor];
      cursor += 1;
      probes.set(item.url, await hwid.probe(item.url, { timeout: HWID_TIMEOUT }));
    }
  };
  const workers = [];
  for (let index = 0; index < Math.min(HWID_CONCURRENCY, targets.length); index += 1) workers.push(worker());
  await Promise.all(workers);
  return {
    owner,
    decorate(item) {
      const probe = probes.get(item.url) || null;
      const key = String((probe && probe.matchKey) || '');
      return {
        /* matched：确认同一台；mismatch：确认是另一台；unknown：读不到硬件身份 */
        hwidState: owner.ok && key ? (key === owner.matchKey ? 'matched' : 'mismatch') : 'unknown',
        hostName: String((probe && probe.hostName) || '')
      };
    }
  };
}

async function bindLan(server, lanUrl, options) {
  const opts = options || {};
  const normalized = lan.normalizeLan(lanUrl);
  if (!normalized) return { ok: false, error: '内网地址无效：请填写局域网 IP，例如 192.168.1.20:5667' };
  const identity = await lan.identify(normalized);
  if (!identity || !identity.ok) {
    if (identity && identity.reason === 'protocol-mismatch') return { ok: false, error: '该端口没有 HTTP 明文服务：请填写 https:// 地址或正确端口' };
    return { ok: false, error: '该地址当前不可达，请确认设备在线并处于同一局域网' };
  }
  const certIdentity = identity.encrypted ? await lan.tlsIdentity(normalized) : { fingerprint: '', deviceId: '', sign: '' };
  const fingerprint = String((certIdentity && certIdentity.fingerprint) || identity.fingerprint || '').toLowerCase();
  const deviceId = String((certIdentity && certIdentity.deviceId) || '').toLowerCase();
  if (identity.encrypted && !fingerprint && !deviceId) return { ok: false, error: '无法读取该地址的 TLS 证书，不能完成身份绑定：请确认端口是 NAS 的 HTTPS 入口，或改用 FN ID' };

  const boundDevice = String(server.lanDeviceId || '').toLowerCase();
  const boundFingerprint = String(server.lanFingerprint || '').toLowerCase();
  const boundUrl = String(server.lanUrl || '');
  const hasAnchor = Boolean(boundDevice || boundFingerprint);
  const sameDevice = boundDevice
    ? Boolean(deviceId) && deviceId === boundDevice
    : (boundFingerprint ? Boolean(fingerprint) && fingerprint === boundFingerprint : false);
  if (hasAnchor && !sameDevice && opts.replace !== true) {
    log.warn(`拒绝把内网绑定改写到另一台设备：${boundUrl || '（未记录）'} -> ${normalized}`);
    return {
      ok: false,
      reason: 'device-mismatch',
      error: `该地址不是已绑定的设备：当前绑定 ${boundUrl || '（未记录）'}（设备 ${shortIdent(boundDevice || boundFingerprint)}），本次地址属于另一台设备（设备 ${shortIdent(deviceId || fingerprint)}）。如确实更换了 NAS，请先「解除绑定」再绑定新地址`,
      bound: { url: boundUrl, deviceId: boundDevice, fingerprint: boundFingerprint },
      candidate: { url: normalized, deviceId, fingerprint }
    };
  }

  /* 3.6.1：硬件归属校验。锚点已对上，说明就是同一台，直接放行；
     其余情况（首次绑定、刚解除绑定、显式 replace 换机器）一律拿物理机 UUID 复核：
     对不上就是另一台飞牛，confirm 与 replace 都不能放行。 */
  let hwidKey = '';
  let hwidState = sameDevice ? 'matched' : 'unknown';
  let ownerKey = '';
  let ownerName = '';
  let candidateName = '';
  if (!sameDevice && identity.encrypted) {
    const [owner, probe] = await Promise.all([
      ownerHwid(server),
      hwid.probe(normalized, { timeout: HWID_TIMEOUT })
    ]);
    ownerKey = String((owner && owner.matchKey) || '');
    ownerName = String((owner && owner.hostName) || '');
    hwidKey = String((probe && probe.matchKey) || '');
    candidateName = String((probe && probe.hostName) || '');
    if (ownerKey && hwidKey) {
      hwidState = ownerKey === hwidKey ? 'matched' : 'mismatch';
    } else {
      /* 读不到基准或读不到候选身份：维持 unknown，交由 confirm 决定是否落盘 */
      hwidState = 'unknown';
    }
    if (hwidState === 'mismatch') {
      log.warn(`拒绝把内网直连绑到另一台设备（硬件身份不一致）：${server.url} -> ${normalized}`);
      return {
        ok: false,
        reason: 'hwid-mismatch',
        error: `该地址是另一台飞牛：当前设备（${ownerName || '主机名未知'}）与 ${normalized}（${candidateName || '主机名未知'}）的硬件身份不一致。内网直连只能绑定当前设备本身，如需连接另一台请先新增设备`,
        bound: { url: boundUrl || '', deviceId: boundDevice, fingerprint: boundFingerprint, uuid: ownerKey },
        candidate: { url: normalized, deviceId, fingerprint, uuid: hwidKey }
      };
    }
  }
  if (!hasAnchor && opts.confirm !== true) {
    return {
      ok: false,
      reason: 'needs-confirm',
      error: '首次绑定内网地址需要用户确认：请从扫描结果里选定这台设备后再绑定',
      candidate: { url: normalized, deviceId, fingerprint }
    };
  }

  const updated = store.updateServer(server.id, {
    lanUrl: normalized,
    lanFingerprint: fingerprint,
    lanDeviceId: deviceId,
    lanCertSign: (certIdentity && certIdentity.sign) || '',
    /* 3.6.1：硬件 UUID 一并落盘，之后即使 FN 通道不可达也能继续按物理机判归属 */
    lanUuid: hwidKey || String(server.lanUuid || '').toLowerCase()
  });
  if (!updated || updated.ok === false) return { ok: false, error: (updated && updated.error) || '记录内网地址失败' };
  const anchor = deviceId ? '设备标识已校验' : (fingerprint ? 'TLS 指纹已校验' : '明文');
  log.info(`已绑定内网直连「${server.name || server.url}」-> ${normalized}（${anchor}，硬件身份 ${hwidState}）`);
  return {
    ok: true,
    server: unpackServer(updated),
    lanUrl: normalized,
    lanFingerprint: fingerprint,
    lanDeviceId: deviceId,
    lanUuid: hwidKey || '',
    lanAnchor: deviceId ? 'device' : (fingerprint ? 'fingerprint' : 'plaintext'),
    hwidState,
    encrypted: !!identity.encrypted
  };
}

async function activateServer(server) {
  const win = windows.createMain();
  const connect = windows.getConnect();
  if (connect && !connect.isDestroyed()) {
    setTimeout(() => {
      if (connect && !connect.isDestroyed()) connect.close();
    }, 80);
  }
  if (!server || !server.id || !server.url) {
    log.error('切换设备失败：设备信息不完整', JSON.stringify(server && { id: server.id, url: server.url }));
    return win;
  }
  /* 内网可达就加载内网 IP，否则留在 FN ID；设备保存的地址不受影响 */
  const runtime = await runtimeServer(server);
  if (win && !win.isDestroyed()) {
    const payload = {
      ...runtime,
      partition: store.partitionOf(server.id)
    };
    /* 主窗可能是本轮才创建（从连接窗/设置窗切换设备）：
       渲染层尚未加载完时直接 send 会丢事件，导致“切换设备没反应”。
       先判断是否仍在加载，加载完再补发，并做一次短轮询兜底。 */
    const deliver = () => {
      if (win.isDestroyed()) return;
      win.webContents.send('server:changed', payload);
    };
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', deliver);
    } else {
      deliver();
    }
  }
  /* 尚未记录内网地址的 FN ID 设备，切到前台后在后台探测一次局域网，只提示候选 */
  probeLan(store.findServer(server.id) || server).catch(() => {});
  return win;
}

function showTabMenu(event, payload) {
  const win = senderWindow(event);
  if (!win) return { ok: false };
  const tabId = payload && payload.tabId;
  const url = (payload && payload.url) || '';
  const isDesktop = payload && payload.kind === 'desktop';
  const send = (action) => win.webContents.send('tabs:command', { tabId, action });

  const mediaRows = media.list().slice(0, 5);
  const template = [
    { label: '刷新', accelerator: 'F5', click: () => send('reload') },
    { label: '复制页面地址', enabled: !!url, click: () => clipboard.writeText(url) },
    {
      label: '在系统浏览器中打开',
      enabled: /^https?:\/\//i.test(url),
      click: () => shell.openExternal(url).catch(() => {})
    },
    {
      label: '用 MPV 播放当前页媒体',
      enabled: mpv.status().available && mediaRows.length > 0,
      click: async () => {
        const first = mediaRows[0];
        const cookie = await media.cookieFor(win.webContents.session, first.url);
        mpv.play({ url: first.url, cookie, title: '标签页媒体' });
      }
    },
    { type: 'separator' },
    { label: '关闭标签页', enabled: !isDesktop, click: () => send('close') },
    { label: '关闭其他标签页', enabled: !isDesktop, click: () => send('close-others') },
    { label: '复制标签页地址到剪贴板', enabled: !!url, click: () => clipboard.writeText(url) },
    { type: 'separator' },
    { label: '下载中心', click: () => windows.createDownloads(win) },
    { label: '电视直播', click: () => windows.createLive(win) },
    { label: '应用中心', click: () => windows.createApps(win) },
    { label: '日志查看器', click: () => windows.createLogs(win) }
  ];
  Menu.buildFromTemplate(template).popup({ window: win });
  return { ok: true };
}

/** 从 PEM 证书算 SHA-256 十六进制指纹（与 tls.getPeerCertificate().fingerprint256 同口径） */
function fingerprintFromPem(pem) {
  const body = String(pem || '')
    .replace(/-----BEGIN CERTIFICATE-----/g, '')
    .replace(/-----END CERTIFICATE-----/g, '')
    .replace(/\s+/g, '');
  if (!body) return '';
  try {
    return crypto.createHash('sha256').update(Buffer.from(body, 'base64')).digest('hex');
  } catch (err) {
    return '';
  }
}

/** 从 PEM 证书取出 DER 原始字节（用于解析厂商设备身份扩展） */
function derFromPem(pem) {
  const body = String(pem || '')
    .replace(/-----BEGIN CERTIFICATE-----/g, '')
    .replace(/-----END CERTIFICATE-----/g, '')
    .replace(/\s+/g, '');
  if (!body) return null;
  try {
    return Buffer.from(body, 'base64');
  } catch (err) {
    return null;
  }
}

/* 找到「该主机:端口」在设备记录里被确认绑定的身份锚点（设备标识优先，指纹兜底）；没有绑定返回 null */
function lanTrustAnchor(hostname, port) {
  const host = String(hostname || '').toLowerCase();
  const targetPort = Number(port) || 443;
  const servers = store.listServers();
  for (let index = 0; index < servers.length; index += 1) {
    const item = servers[index];
    const lanUrl = lan.normalizeLan(item.lanUrl);
    if (!lanUrl || (!item.lanFingerprint && !item.lanDeviceId)) continue;
    let parsed;
    try {
      parsed = new URL(lanUrl);
    } catch (err) {
      continue;
    }
    if (parsed.protocol !== 'https:') continue;
    if (String(parsed.hostname || '').toLowerCase() !== host) continue;
    if ((Number(parsed.port) || 443) !== targetPort) continue;
    return {
      fingerprint: String(item.lanFingerprint || '').toLowerCase(),
      deviceId: String(item.lanDeviceId || '').toLowerCase()
    };
  }
  return null;
}

function originOf(url) {
  try {
    return new URL(String(url || '')).origin;
  } catch (err) {
    return '';
  }
}

/* 内网直连加载失败（证书指纹不符、端口变化、设备已换人）时：
   解绑该设备的直连地址并立刻回退 FN 通道，绝不停在一个连错来的页面上。 */
function fallbackFromLan(contents, failedUrl) {
  const origin = originOf(failedUrl);
  if (!origin) return false;
  const servers = store.listServers();
  const hit = servers.find((item) => item.lanUrl && originOf(lan.normalizeLan(item.lanUrl)) === origin);
  if (!hit || !lan.isFnServer(hit)) return false;
  log.warn(`内网直连加载失败，已解绑并回退 FN 通道：${hit.lanUrl}`);
  store.updateServer(hit.id, { lanUrl: '' });
  broadcast('server:list-changed', store.listServers());
  broadcast('lan:fallback', {
    serverId: hit.id,
    serverName: hit.name || hit.url,
    failedUrl: hit.lanUrl,
    reason: 'load-failed'
  });
  if (contents && !contents.isDestroyed()) {
    contents.loadURL(hit.url).catch(() => {});
  }
  return true;
}

/* ── 内网直连探测（3.5.3 修正归属判定）─────────────────────────
   3.4.3 的做法是「网段里只有一台飞牛就自动绑定」，这在公司网、合租房里会把别人的 NAS
   绑成当前设备，而且绑定后 resolve() 用自己写下的锚点复核，永远判「身份一致」，报不出来。
   3.5.3 起：未绑定时只探测、只回传候选，绝不写锚点；唯一自动绑定发生在「已绑定设备的旧
   地址失效、新地址设备标识与绑定记录一致」的改绑场景（那是同一台机器换 IP，有据可依）。 */
const AUTO_BIND_COOLDOWN = 5 * 60 * 1000;
let autoBindBusy = null;
let autoBindAt = 0;

async function applyAutoBind(server, probe, rebind, options) {
  const opts = options || {};
  /* 自动改绑只允许在同一台设备上发生：bindLan 的归属守卫会再校验一次锚点，
     对不上就按身份不符处理，绝不把绑定改写成语义上的「另一台机器」。
     3.6.0：硬件 UUID 判据成立时（opts.hwid），说明候选与 FN 通道是同一台物理机，
     此时允许替换旧锚点（换 IP / 重装系统换证场景），confirm 也一并带上。 */
  const bound = await bindLan(server, probe.lanUrl, {
    replace: opts.replace === true,
    confirm: opts.confirm === true || opts.hwid === true
  });
  if (!bound || bound.ok === false) {
    let reason = (bound && bound.error) || 'bind-failed';
    if (bound && bound.reason === 'device-mismatch') reason = 'identity-mismatch';
    else if (bound && bound.reason === 'needs-confirm') reason = 'needs-confirm';
    return { ok: false, reason, candidates: probe.candidates, detail: probe.detail || [] };
  }
  const updated = unpackServer(bound);
  broadcast('server:list-changed', store.listServers());
  const lanUrl = (updated && updated.lanUrl) || probe.lanUrl;
  const via = opts.hwid ? '硬件身份一致，已自动确认归属' : '自动绑定内网地址';
  log.info(`${rebind ? '内网地址已变更并自动改绑' : via}：${lanUrl}`);
  return {
    ok: true,
    bound: true,
    auto: true,
    rebind: !!rebind,
    hwid: opts.hwid === true,
    matchedBy: probe.matchedBy || '',
    hostName: probe.hostName || '',
    lanUrl,
    lanFingerprint: (updated && updated.lanFingerprint) || probe.fingerprint || '',
    lanDeviceId: (updated && updated.lanDeviceId) || probe.deviceId || '',
    lanAnchor: (updated && updated.lanDeviceId) ? 'device' : 'fingerprint',
    candidates: probe.candidates
  };
}

async function autoBindRun(input) {
  const server = (input.serverId && store.findServer(input.serverId)) || store.activeServer();
  if (!server) return { ok: false, reason: 'no-server' };
  const bound = String(server.lanUrl || '');
  if (bound && !input.force) {
    /* 已绑定：旧地址还通就不动；旧地址不通（换网络 / 换 IP）才重新探测，
       而且新地址的设备身份指纹必须与绑定记录一致，否则一律不改绑 */
    const alive = await lan.reachable(bound, 900);
    if (alive) return { ok: true, bound: true, skipped: true, lanUrl: bound };
    const probe = await lan.autoBind(server, { force: true });
    if (!probe.ok) return { ok: false, reason: probe.reason, candidates: probe.candidates, list: probe.list, detail: probe.detail || [] };
    /* 新地址必须还是「同一台设备」：有设备标识就按标识比，只有旧指纹的绑定才退回比指纹 */
    const expectedDevice = String(server.lanDeviceId || '').toLowerCase();
    const expectedFingerprint = String(server.lanFingerprint || '').toLowerCase();
    const probeDevice = String(probe.deviceId || '').toLowerCase();
    const probeFingerprint = String(probe.fingerprint || '').toLowerCase();
    const sameDevice = expectedDevice
      ? Boolean(probeDevice) && probeDevice === expectedDevice
      : Boolean(expectedFingerprint) && probeFingerprint === expectedFingerprint;
    if (!sameDevice) {
      /* 3.6.0：旧地址失效、新地址证书标识也变了（重装系统 / 换证书）时，
         只有硬件 UUID 与 FN 通道一致才允许改绑——证明是同一台物理机的新入口 */
      if (probe.matchedBy === 'hwid') return applyAutoBind(server, probe, true, { hwid: true, replace: true });
      return { ok: false, reason: 'identity-mismatch', candidates: probe.candidates, detail: probe.detail || [] };
    }
    return applyAutoBind(server, probe, true, probe.matchedBy === 'hwid' ? { hwid: true } : {});
  }
  /* 3.5.3：未绑定内网地址时一律不写身份锚点。
     「本网段只有一台飞牛」只说明局域网上跑着一台飞牛，完全不说明它属于这个 FN ID：
     公司网 / 合租房里扫到的唯一一台大概率是别人的机器，写进锚点后还会被 resolve() 当成
     「身份已确认」自我印证，复核永远不会报警。首次绑定必须由用户看到设备标识后确认。 */
  const probe = await lan.autoBind(server, { force: Boolean(input.force) });
  if (!probe.ok) {
    return {
      ok: false,
      reason: probe.reason,
      candidates: probe.candidates,
      list: probe.list,
      detail: probe.detail || []
    };
  }
  /* 3.6.0：硬件 UUID 与 FN 通道一致时，归属已经可以确定，不必再让用户点确认。
     判据不成立（UUID 读不到、FN 通道不可达、候选都没取到 UUID）时照旧回退人工确认。 */
  if (probe.matchedBy === 'hwid') {
    return applyAutoBind(server, probe, false, { hwid: true });
  }
  return {
    ok: false,
    reason: 'needs-confirm',
    candidates: probe.candidates,
    list: probe.list,
    detail: probe.detail || [],
    candidate: {
      url: probe.lanUrl,
      deviceId: probe.deviceId || '',
      fingerprint: probe.fingerprint || '',
      label: (probe.detail && probe.detail[0] && probe.detail[0].label) || ''
    }
  };
}

/** 自动绑定入口：并发去重 + 冷却，避免反复全段扫描 */
function autoBindOnce(payload) {
  const input = payload || {};
  if (autoBindBusy) return autoBindBusy;
  if (!input.force && Date.now() - autoBindAt < AUTO_BIND_COOLDOWN) {
    const server = (input.serverId && store.findServer(input.serverId)) || store.activeServer();
    if (server && server.lanUrl) return Promise.resolve({ ok: true, bound: true, skipped: true, lanUrl: server.lanUrl });
    return Promise.resolve({ ok: false, reason: 'cooldown' });
  }
  autoBindAt = Date.now();
  autoBindBusy = autoBindRun(input).then(
    (res) => {
      autoBindBusy = null;
      return res;
    },
    (err) => {
      autoBindBusy = null;
      return { ok: false, reason: (err && err.message) || 'error' };
    }
  );
  return autoBindBusy;
}

function register() {
  /* 必须先装守卫：后面所有 ipcMain.handle / on 都要经过它 */
  installIpcGuards();
  /* 回灌上次记住的「容器子域名 -> 内网端口」，端口发现靠页面标题匹配，
     标题拿不到时容易白扫一轮再回退 FN Connect，有历史映射就能直接复用。 */
  try {
    const known = store.readContainerMap();
    const count = containers.hydrate(known);
    if (count) log.info(`已载入 ${count} 个容器应用内网端口映射`);
    /* 端口表也一起回灌：盲扫是最不可靠的一环，扫过一遍的端口表不该随程序重启就丢 */
    const tableCount = containers.hydrateTables(store.readPortTables());
    if (tableCount) log.info(`已载入 ${tableCount} 台 NAS 的端口表`);
  } catch (err) {
    log.warn('载入容器端口映射失败', err && err.message);
  }

  /* 内网直连用的是 NAS 自签证书，Chromium 默认会拦下。
     这里只放行「用户确认绑定、且证书指纹与记录一致」的内网地址；指纹对不上一律不信任，
     所以同一个 IP 后面换了另一台设备时，连接会直接失败并回退 FN 通道，不会静默连到别人的 NAS。 */
  app.on('web-contents-created', (event, contents) => {
    contents.on('certificate-error', (evt, url, error, certificate, callback) => {
      try {
        const parsed = new URL(url);
        const anchor = lanTrustAnchor(parsed.hostname, parsed.port || 443);
        if (anchor) {
          /* 设备标识优先：认可的是「这台 NAS」，不是「这张证书」。
             证书续期换了指纹但设备标识没变时，内网直连不该被打回 FN 通道。 */
          const pem = certificate && certificate.data;
          const liveIdentity = lan.parseDeviceIdentity(derFromPem(pem));
          const liveDevice = String((liveIdentity && liveIdentity.deviceId) || '').toLowerCase();
          const actual = fingerprintFromPem(pem);
          if (anchor.deviceId && liveDevice && liveDevice === anchor.deviceId) {
            log.info(`内网直连证书设备标识校验通过：${parsed.host}`);
            evt.preventDefault();
            callback(true);
            return;
          }
          if (!anchor.deviceId && anchor.fingerprint && actual && actual === anchor.fingerprint) {
            log.info(`内网直连证书指纹校验通过：${parsed.host}`);
            evt.preventDefault();
            callback(true);
            return;
          }
          log.warn(`内网直连证书身份不符，已拒绝：${parsed.host}（${error}）`);
        } else if (containers.isTrusted(parsed.hostname, parsed.port || 443)) {
          /* 容器独立端口：容器反代挂的是它自己的自签证书，里面没有 NAS 的设备标识，
             用不了上面那套身份校验。这里只放行「刚被本模块扫出来并校验过内容」的端口——
             能走到这一步说明这台 NAS 的主站身份已经在 lan.js 校验通过，否则根本不会有直连请求。 */
          log.info(`容器端口自签证书放行：${parsed.host}`);
          evt.preventDefault();
          callback(true);
          return;
        }
      } catch (err) {
        log.error('证书身份校验异常', err && err.message);
      }
      callback(false);
    });

    /* 内网直连最终没加载成功（证书被拒、端口关闭、设备已换成别人）：
       解绑并回退 FN 通道，避免停在一个来路不明的页面上。 */
    contents.on('did-fail-load', (evt, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return;
      if (errorCode === -3) return; /* 用户主动中断，不算失败 */
      try {
        fallbackFromLan(contents, validatedURL);
      } catch (err) {
        log.error('内网直连回退失败', err && err.message);
      }
    });
  });

  /* ---------------- 启动与全局 ---------------- */
  ipcMain.handle('app:boot', async () => {
    const stored = store.activeServer();
    let current = stored ? (store.findServer(stored.id) || stored) : stored;
    /* 3.6.1：FN ID 设备还没绑定内网地址时，先在启动阶段试一次自动绑定，再决定首个标签的地址。
       3.3.x 曾无条件阻塞 4 秒等自动扫描，被判成启动慢；现在只在「本网段确实有候选、
       且硬件 UUID 与 FN 通道一致」时才会落盘（归属判据见 autoBindRun），
       所以这里最多等 3.5 秒，超时就先按 FN ID 打开，绑定结果交给渲染层的运行时切换兜底。 */
    if (current && !current.lanUrl && store.getSettings().lanPrefer !== false && lan.isFnServer(current)) {
      try {
        const raced = await Promise.race([
          autoBindRun({}),
          new Promise((resolve) => setTimeout(() => resolve({ ok: false, reason: 'boot-timeout' }), 3500))
        ]);
        if (raced && raced.ok && raced.lanUrl) {
          log.info(`启动阶段完成内网绑定：${raced.lanUrl}，首个标签直接走内网`);
          current = store.findServer(current.id) || current;
        }
      } catch (err) {
        log.warn(`启动阶段自动绑定失败：${(err && err.message) || err}`);
      }
    }
    /* 启动时判定线路：只有身份校验通过的内网绑定才直连，其余继续用 FN ID。 */
    const server = current ? await runtimeServer(current) : current;
    const partition = server ? store.partitionOf(server.id) : 'persist:fnos';
    ensureSession(partition);
    /* 未绑定的 FN ID 设备：后台探测，仅提示候选，不自动绑定 */
    if (current) probeLan(current).catch(() => {});
    return {
      platform: process.platform,
      appName: app.getName(),
      version: app.getVersion(),
      partition,
      settings: store.getSettings(),
      servers: store.listServers(),
      activeServer: server,
      sessionTabs: store.readSessionTabs(),
      lock: lock.status(),
      skin: skins.current(),
      skins: skins.list(),
      mpv: mpv.status(),
      shortcuts: shortcuts.list(),
      downloads: downloads.list(),
      media: media.list(),
      userData: app.getPath('userData'),
      downloadsDir: downloads.downloadDir()
    };
  });

  ipcMain.handle('app:version', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform
  }));

  /* 设置窗口支持带面板定位：传 { panel, check } 时直接跳转到对应面板，
     check 为真则在该面板内立即执行一次检查（例如「关于 → 检查更新」） */
  ipcMain.handle('app:open-settings', (event, payload) => {
    const input = payload || {};
    windows.createSettings(windows.getMain(), input.panel || '', input.check === true);
    return { ok: true };
  });

  ipcMain.handle('app:open-connect', () => {
    windows.createConnect(windows.getMain());
    return { ok: true };
  });

  ipcMain.handle('app:open-update', () => {
    windows.createUpdate(windows.getMain());
    return { ok: true };
  });

  ipcMain.handle('app:open-installer', (event, file) => {
    const result = update.openInstaller(file);
    return result || { ok: false };
  });

  ipcMain.handle('app:open-downloads', () => {
    windows.createDownloads(windows.getMain());
    return { ok: true };
  });

  ipcMain.handle('app:open-live', () => {
    windows.createLive(windows.getMain());
    return { ok: true };
  });

  /* 3.6.2 P3-2：此前只校验 http(s)，等于渲染层给出任何链接都能直接丢给系统浏览器。
     官方来源直接放行；其它域名先让用户确认，避免界面被注入后静默拉起钓鱼页 */
  ipcMain.handle('app:open-external', async (event, url) => {
    const target = String(url || '').trim();
    if (!/^https?:\/\//i.test(target)) return { ok: false };
    let host = '';
    try {
      host = new URL(target).hostname || '';
    } catch (err) {
      return { ok: false, error: '地址无效' };
    }
    if (!isTrustedExternalHost(host)) {
      const parent = BrowserWindow.fromWebContents(event.sender) || windows.getMain();
      const options = {
        type: 'question',
        buttons: ['在浏览器中打开', '取消'],
        defaultId: 1,
        cancelId: 1,
        title: '打开外部链接',
        message: '即将用系统浏览器打开一个外部链接',
        detail: target
      };
      const answer = parent
        ? await dialog.showMessageBox(parent, options).catch(() => null)
        : await dialog.showMessageBox(options).catch(() => null);
      if (!answer || answer.response !== 0) return { ok: false, error: '已取消' };
    }
    return shell.openExternal(target).then(() => ({ ok: true })).catch((err) => ({ ok: false, error: err.message }));
  });

  /* P2-3 打开本地路径的闸门：只放行已存在的本地绝对路径，并拒绝可执行与脚本类文件，
     避免渲染层一旦被注入就把任意路径交给系统默认程序去执行 */
  const BLOCKED_OPEN_EXT = new Set([
    '.exe', '.msi', '.msix', '.appx', '.appxbundle', '.bat', '.cmd', '.btm', '.com',
    '.scr', '.pif', '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh',
    '.hta', '.reg', '.lnk', '.url', '.jar', '.application', '.dll', '.cpl',
    /* 3.5.2：屏幕保护、安装应答脚本、编译帮助、微软控制台、SettingContent 等
       都能被系统默认程序直接执行；带宏的 Office 文档打开即可能触发宏，一并拦掉 */
    '.shs', '.scf', '.inf', '.chm', '.msc', '.settingcontent-ms',
    '.py', '.pyw', '.sh', '.rb', '.pl',
    '.docm', '.xlsm', '.pptm'
  ]);
  ipcMain.handle('app:open-path', (event, target) => {
    const raw = String(target || '');
    if (!raw) return { ok: false, error: '缺少目标路径' };
    if (raw.startsWith('\\\\') || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      return { ok: false, error: '不支持打开该路径' };
    }
    /* path.resolve 的返回值必然绝对，原来的 isAbsolute 校验恒真、等于没做；
       改为在解析前就要求原始输入本身是绝对路径，相对串一律拒绝 */
    if (!path.isAbsolute(raw)) return { ok: false, error: '不支持打开该路径' };
    const resolved = path.resolve(raw);
    if (BLOCKED_OPEN_EXT.has(path.extname(resolved).toLowerCase())) {
      return { ok: false, error: '出于安全考虑，不允许直接运行该类型文件' };
    }
    try {
      if (!fs.existsSync(resolved)) return { ok: false, error: '文件不存在或已被移动' };
    } catch (err) {
      return { ok: false, error: (err && err.message) || '路径校验失败' };
    }
    return shell.openPath(resolved).then((msg) => ({ ok: !msg, error: msg })).catch((err) => ({ ok: false, error: err.message }));
  });

  ipcMain.handle('app:quit', () => {
    windows.markQuitting();
    app.quit();
    return { ok: true };
  });

  ipcMain.handle('app:restart', () => {
    windows.markQuitting();
    app.relaunch();
    /* 3.7.0 BUG-STO-16：app.exit(0) 不会触发 before-quit/will-quit，节流窗口内的配置会直接丢，
       重启前必须同步落盘一次 */
    try { store.flushPersist(); } catch (err) { logger.warn('重启前落盘失败', err && err.message); }
    app.exit(0);
    return { ok: true };
  });

  ipcMain.handle('app:open-log-dir', () => shell.openPath(logger.dir()));

  ipcMain.handle('app:log-tail', (event, lines) => logger.tail(Number(lines) || 200));

  /* P1-4 标题栏模式变更后，立即通知所有承载页重渲染 */
  ipcMain.handle('app:apply-titlebar', (event, mode) => {
    const value = ['off', 'solid', 'frosted', 'clear'].indexOf(String(mode || '')) >= 0 ? String(mode || 'off') : 'off';
    store.patchSettings({ titlebarMode: value });
    windows.allWindows().forEach((win) => {
      try { win.webContents.send('app:titlebar-changed', value); } catch (err) { /* ignore */ }
    });
    return { ok: true, mode: value };
  });

  ipcMain.handle('app:clear-cache', async () => {
    try {
      await ensureSession(activePartition()).clearCache();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /* ---------------- 托盘菜单弹层（独立窗口） ---------------- */
  const TRAY_UI_ACTIONS = new Set(['new-tab', 'reload', 'devtools', 'activate-server']);

  function trayMenuItems() {
    const servers = store.listServers() || [];
    const active = store.activeServer();
    const main = windows.getMain();
    const visible = !!(main && !main.isDestroyed() && main.isVisible() && !main.isMinimized());
    const mac = process.platform === 'darwin';
    const items = [
      { key: 'toggle-window', label: visible ? '隐藏主窗口' : '显示主窗口' },
      { separator: true },
      { key: 'new-tab', label: '新建标签页', hint: mac ? '⌘T' : 'Ctrl+T' },
      { key: 'reload', label: '重新加载', hint: mac ? '⌘R' : 'Ctrl+R' },
      { separator: true }
    ];
    servers.forEach((server) => {
      items.push({
        key: 'activate-server',
        id: server.id,
        label: server.name || '未命名设备',
        hint: String(server.url || '').replace(/^https?:\/\//, ''),
        checked: !!(active && active.id === server.id)
      });
    });
    if (servers.length) items.push({ separator: true });
    items.push({ key: 'add-server', label: '添加设备地址…' });
    items.push({ key: 'settings', label: '打开设置…' });
    items.push({ separator: true });
    items.push({ key: 'clear-cache', label: '清除页面缓存' });
    items.push({ key: 'check-update', label: '检查更新' });
    items.push({ key: 'devtools', label: '开发者工具' });
    items.push({ separator: true });
    items.push({ key: 'quit', label: '退出' });
    return { items, version: app.getVersion(), platform: process.platform };
  }

  ipcMain.handle('tray-menu:items', (event) => {
    if (!windows.isTrayMenu(senderWindow(event))) return { items: [] };
    return trayMenuItems();
  });

  /* 渲染层量完内容高度再报告，主进程据此定位并显示，避免菜单先以占位高度闪一下 */
  ipcMain.handle('tray-menu:ready', (event, payload) => {
    if (!windows.isTrayMenu(senderWindow(event))) return { ok: false };
    windows.placeTrayMenu(payload && payload.height);
    return { ok: true };
  });

  ipcMain.handle('tray-menu:close', () => {
    windows.closeTrayMenu();
    return { ok: true };
  });

  ipcMain.handle('tray-menu:action', async (event, payload) => {
    const name = payload && payload.name ? String(payload.name) : '';
    const id = payload && payload.id;
    const menuWin = senderWindow(event);
    if (menuWin && !menuWin.isDestroyed()) {
      try { menuWin.hide(); } catch (err) { /* ignore */ }
    }
    setTimeout(() => windows.closeTrayMenu(), 50);
    switch (name) {
      case 'toggle-window': {
        const win = windows.createPrimary();
        if (!win) return { ok: false, error: '主窗口不可用' };
        /* 还没配置设备时主界面就是连接界面：此时只负责把它唤到前台，不能把唯一的界面藏起来 */
        if (!win.isDestroyed() && win === windows.getConnect()) {
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
          return { ok: true };
        }
        if (win.isVisible() && !win.isMinimized()) {
          win.hide();
        } else {
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
        }
        return { ok: true };
      }
      case 'settings':
        windows.createSettings(windows.getMain());
        return { ok: true };
      case 'add-server':
        windows.createConnect(windows.getMain());
        return { ok: true };
      case 'clear-cache':
        try {
          await ensureSession(activePartition()).clearCache();
          return { ok: true };
        } catch (err) {
          return { ok: false, error: err.message };
        }
      case 'check-update':
        /* 检查更新进独立更新界面：与标签栏菜单保持同一入口，不再绕到设置页 */
        windows.createUpdate(windows.getMain());
        return { ok: true };
      case 'quit':
        windows.markQuitting();
        app.quit();
        return { ok: true };
      default: {
        if (!TRAY_UI_ACTIONS.has(name)) return { ok: false, error: '未知动作' };
        const win = windows.createPrimary();
        if (!win) return { ok: false, error: '主窗口不可用' };
        if (win.isMinimized()) win.restore();
        if (!win.isVisible()) win.show();
        win.focus();
        const deliver = () => {
          try { win.webContents.send('tray:do', { action: name, id }); } catch (err) { /* ignore */ }
        };
        if (win.webContents.isLoading()) win.webContents.once('did-finish-load', deliver);
        else deliver();
        return { ok: true };
      }
    }
  });

  ipcMain.handle('app:clear-login', async () => {
    try {
      await ensureSession(activePartition()).clearStorageData();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /* ---------------- 服务器 ---------------- */
  ipcMain.handle('server:list', () => {
    const servers = store.listServers().map((server) => ({
      ...server,
      partition: store.partitionOf(server.id)
    }));
    return { servers, activeId: (store.activeServer() || {}).id || '' };
  });

  ipcMain.handle('server:add', (event, input) => {
    try {
      const result = store.addServer(input);
      if (!result || result.ok === false) return result || { ok: false, error: '添加失败' };
      const server = unpackServer(result);
      ensureSession(store.partitionOf(server.id));
      broadcast('server:list-changed', store.listServers());
      return { ok: true, server };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('server:update', async (event, id, patch) => {
    try {
      const payload = id && typeof id === 'object' ? id : { id, patch };
      const targetId = id && typeof id === 'object' ? payload.id : id;
      const rawPatch = (id && typeof id === 'object' ? payload.patch : patch) || {};
      /* 内网绑定只能经 net:lan-bind 的归属校验写入；这里把 lan* 字段全部剥掉，
         避免任何「改名 / 改设置」的顺手调用把绑定记录改到别的设备上 */
      const safePatch = { ...rawPatch };
      ['lanUrl', 'lanFingerprint', 'lanDeviceId', 'lanCertSign', 'lanUuid', 'lanBoundAt', 'lanBoundNet'].forEach((key) => { delete safePatch[key]; });
      const result = store.updateServer(targetId, safePatch);
      if (!result || result.ok === false) return result || { ok: false, error: '更新失败' };
      const server = unpackServer(result);
      broadcast('server:list-changed', store.listServers());
      // 改的若是当前正在使用的设备，必须让界面按新地址重建，否则会停在旧地址上无响应
      const active = store.activeServer();
      if (active && server && server.id && active.id === server.id) {
        const runtime = await runtimeServer(active);
        broadcast('server:changed', { ...runtime, partition: store.partitionOf(server.id) });
      }
      return { ok: true, server };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('server:remove', (event, id) => {
    try {
      store.removeServer(id);
      broadcast('server:list-changed', store.listServers());
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('server:activate', (event, id) => {
    try {
      const result = store.setActiveServer(id);
      if (!result || result.ok === false) return result || { ok: false, error: '切换失败' };
      const server = unpackServer(result);
      if (!server || !server.id) return { ok: false, error: '设备记录无效' };
      const partition = store.partitionOf(server.id);
      ensureSession(partition);
      store.saveSessionTabs([]);
      activateServer(server);
      broadcast('server:list-changed', store.listServers());
      return { ok: true, server, partition };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('server:status', (event, id) => {
    const server = store.findServer(id);
    if (!server) return { ok: false };
    return { ok: true, server, partition: store.partitionOf(id) };
  });

  /* ---------------- 内网直连（FN ID 登录时判断本机是否在内网） ---------------- */
  ipcMain.handle('server:route', async (event, id) => {
    const server = id ? store.findServer(id) : store.activeServer();
    if (!server) return { ok: false, error: '设备不存在' };
    const runtime = await runtimeServer(server);
    const settings = store.getSettings();
    return {
      ok: true,
      lanPrefer: settings.lanPrefer !== false,
      fnUrl: runtime.fnUrl || '',
      lanUrl: server.lanUrl || '',
      runtimeUrl: runtime.url || server.url,
      lanVia: !!runtime.lanVia,
      lanVerified: !!runtime.lanVerified,
      lanEncrypted: !!runtime.lanEncrypted,
      lanFingerprint: server.lanFingerprint || '',
      lanDeviceId: server.lanDeviceId || '',
      lanDeviceSeen: runtime.lanDeviceSeen || '',
      lanMatchedBy: runtime.lanMatchedBy || '',
      lanProblem: runtime.lanProblem || '',
      routeReason: runtime.routeReason || ''
    };
  });

  /* 扫描本机所在网段，供设置页手动选择内网地址。扫描结果只是候选，绑定必须由用户确认。 */
  ipcMain.handle('net:lan-scan', async (event, payload) => {
    try {
      const input = payload || {};
      const server = input.serverId ? store.findServer(input.serverId) : (store.activeServer() || null);
      const list = await lan.discover({ force: true });
      /* 3.6.1：把「这台候选到底是不是当前设备」直接算给用户看，
         不再让用户凭设备标识盲选 */
      const tagged = await annotateHwid(server, list);
      return {
        ok: true,
        owner: {
          ok: !!tagged.owner.ok,
          hostName: tagged.owner.hostName || '',
          uuid: tagged.owner.uuid || '',
          source: tagged.owner.source || ''
        },
        list: list.map((item) => {
          const hw = tagged.decorate(item);
          return {
            url: item.url,
            label: item.label,
            protocol: item.protocol,
            encrypted: item.protocol === 'https',
            fingerprint: item.fingerprint || '',
            /* 3.5.3：同型号 NAS 的页面、证书 Subject 都可能完全一样，只有设备标识能区分，
               设置页要把它显示出来，用户才分得清哪台是自己的 */
            deviceId: item.deviceId || '',
            /* 3.7.0 BUG-NET-7：verified 只在命中已记录锚点时为真；
               仅凭证书自称的候选只是 suspect，界面不能显示成"已验证" */
            verified: !!item.verified,
            suspect: !!item.suspect,
            hostName: hw.hostName,
            hwidState: hw.hwidState
          };
        })
      };
    } catch (err) {
      return { ok: false, error: err.message, list: [] };
    }
  });

  /* 绑定/解绑设备的内网地址；保存的地址（FN ID）保持不变。
     绑定时现取该地址的设备身份（TLS 证书指纹）并写入记录；运行时按指纹复核，指纹不符就不直连。 */
  ipcMain.handle('net:lan-bind', async (event, payload) => {
    try {
      const input = payload || {};
      const server = store.findServer(input.serverId);
      if (!server) return { ok: false, error: '设备不存在' };
      /* confirm：渲染层由用户点了「绑定这台」才为 true；replace：用户已显式解绑后再绑定新设备 */
      const bound = input.lanUrl
        ? await bindLan(server, input.lanUrl, { confirm: input.confirm === true, replace: input.replace === true })
        : store.updateServer(server.id, { lanUrl: '' });
      if (!bound || bound.ok === false) {
        const fail = bound || { ok: false, error: '设置内网地址失败' };
        return { ok: false, error: fail.error || '设置内网地址失败', reason: fail.reason || '', bound: fail.bound || null, candidate: fail.candidate || null };
      }
      const updated = unpackServer(bound);
      broadcast('server:list-changed', store.listServers());
      let runtime = null;
      const active = store.activeServer();
      if (active && active.id === server.id) {
        runtime = await runtimeServer(active);
        broadcast('server:changed', { ...runtime, partition: store.partitionOf(active.id) });
      }
      return {
        ok: true,
        server: updated,
        lanUrl: (updated && updated.lanUrl) || '',
        lanFingerprint: (updated && updated.lanFingerprint) || '',
        lanDeviceId: (updated && updated.lanDeviceId) || '',
        lanAnchor: bound.lanAnchor || '',
        encrypted: !!bound.encrypted,
        lanVia: !!(runtime && runtime.lanVia),
        runtimeUrl: (runtime && runtime.url) || (updated && updated.url) || ''
      };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /* 重新校验已绑定的内网地址：指纹是否仍与绑定时一致，不一致要立刻解绑并回退 FN 通道 */
  ipcMain.handle('net:lan-verify', async (event, payload) => {
    try {
      const input = payload || {};
      const server = store.findServer(input.serverId);
      if (!server) return { ok: false, error: '设备不存在' };
      if (!server.lanUrl) return { ok: true, bound: false, match: false };
      lan.clearCache(server.id);
      const expected = String(server.lanFingerprint || '').toLowerCase();
      const expectedDevice = String(server.lanDeviceId || '').toLowerCase();
      if (!expected && !expectedDevice) {
        /* 明文绑定没有证书可校验：这不等于身份不符，绝不能因为「没法复核」就把用户的绑定清掉 */
        return {
          ok: true,
          bound: true,
          match: false,
          plaintext: true,
          lanUrl: server.lanUrl,
          protocol: 'http',
          fingerprint: '',
          message: '明文内网地址没有证书可用于身份复核'
        };
      }
      const identity = await lan.identify(server.lanUrl);
      const certIdentity = await lan.tlsIdentity(server.lanUrl);
      const liveDevice = String((certIdentity && certIdentity.deviceId) || '').toLowerCase();
      const liveFingerprint = String((certIdentity && certIdentity.fingerprint) || (identity && identity.fingerprint) || '').toLowerCase();
      let matchedBy = '';
      if (expectedDevice && liveDevice) matchedBy = liveDevice === expectedDevice ? 'device' : '';
      else if (expected && liveFingerprint) matchedBy = liveFingerprint === expected ? 'fingerprint' : '';
      return {
        ok: true,
        bound: true,
        match: Boolean(matchedBy),
        matchedBy,
        plaintext: false,
        lanUrl: server.lanUrl,
        protocol: (identity && identity.protocol) || '',
        fingerprint: liveFingerprint,
        deviceId: liveDevice
      };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /* 内网探测：识别本网段内的飞牛并回传候选。未绑定时只回传候选（reason=needs-confirm /
     ambiguous），由渲染层展示设备身份、用户点确认后再走 net:lan-bind 落锚点。
     关闭内网直连开关、或设备本身就不是 FN ID（已是纯 IP）时直接跳过。 */
  ipcMain.handle('net:lan-auto', async (event, payload) => {
    const input = payload || {};
    if (store.getSettings().lanPrefer === false) return { ok: false, reason: 'lan-disabled' };
    const server = (input.serverId && store.findServer(input.serverId)) || store.activeServer();
    if (!server) return { ok: false, reason: 'no-server' };
    if (!lan.isFnServer(server)) return { ok: false, reason: 'not-fn' };
    return autoBindOnce(input);
  });

  /* 私网地址协议自适应：容器内页面、第三方服务在内网多为明文 http，
     地址被写成 https 时统一纠正为实测可用的协议（优先 http） */
  ipcMain.handle('net:local-adapt', async (event, payload) => {
    const input = payload || {};
    const url = String(input.url || '');
    if (!url) return { ok: false, url: '', switched: false, reason: 'empty' };
    try {
      return await lan.adaptProtocol(url);
    } catch (err) {
      return { ok: false, url, switched: false, reason: (err && err.message) || 'error' };
    }
  });

  /* 容器应用（<容器hash>.<FN ID>.fnos.net）在内网是独立端口，打开标签前先向主进程换取内网地址。
     只有设备已绑定内网地址、且身份校验通过才会改写；取不到就返回 ok:false，渲染层继续用 FN Connect。 */
  ipcMain.handle('net:container-resolve', async (event, payload) => {
    try {
      const input = payload || {};
      const url = String(input.url || '');
      if (!url) return { ok: false, reason: 'empty' };
      if (!containers.isFnContainerHost(input.host || url.replace(/^[a-z]+:\/\//i, '').split(/[/:?#]/)[0])) {
        return { ok: false, reason: 'not-container' };
      }
      const settings = store.getSettings();
      if (settings.lanPrefer === false) return { ok: false, reason: 'lan-disabled' };
      const server = (input.serverId && store.findServer(input.serverId)) || store.activeServer();
      if (!server) return { ok: false, reason: 'no-server' };
      const startedAt = Date.now();
      const hit = await lan.resolveContainer(server, url, {
        hintTitle: input.title,
        hintTitles: Array.isArray(input.titles) ? input.titles : [],
        lanPrefer: settings.lanPrefer,
        force: Boolean(input.force)
      });
      if (!hit || !hit.url) {
        const reason = (hit && hit.routeReason) || 'miss';
        /* 回退 FN Connect 时把现场写进日志：端口页换不出去，到底是没绑定、身份不符，还是标题没对上 */
        log.warn(`容器应用未改走内网直连：${url} reason=${reason} title=${String(input.title || '')} cost=${Date.now() - startedAt}ms`);
        /* 还没绑定内网地址时，顺手在后台把探测做掉（不阻塞这次打开），下次打开就直连了 */
        if (reason === 'lan-unbound' || reason === 'lan-container-miss') {
          autoBindOnce({ serverId: server.id }).catch(() => {});
        }
        return { ok: false, reason };
      }
      log.info(`容器应用改走内网直连：${url} -> ${hit.url}（${Date.now() - startedAt}ms）`);
      try {
        store.saveContainerMap(containers.hitsSnapshot());
        store.savePortTables(containers.tableSnapshot());
      } catch (err) {
        log.warn('保存容器端口映射失败', err && err.message);
      }
      return { ok: true, url: hit.url, origin: hit.origin, port: hit.port || 0 };
    } catch (err) {
      log.error('容器应用内网直连解析失败', err && err.message);
      return { ok: false, reason: 'error' };
    }
  });

  /* 容器直连失败（容器重建导致端口变了、或换了设备）时丢弃缓存，下次重新发现 */
  ipcMain.handle('net:container-forget', (event, payload) => {
    const input = payload || {};
    return { ok: lan.forgetContainer(String(input.url || '')) };
  });

  /* ---------------- 凭据保险箱 ---------------- */
  ipcMain.handle('vault:status', () => store.vaultStatus());

  ipcMain.handle('vault:get', (event, key) => {
    const value = store.vaultGet(key);
    return { ok: true, value };
  });

  ipcMain.handle('vault:set', (event, key, value) => {
    try {
      const result = store.vaultSet(key, value);
      return { ok: true, encrypted: !!(result && result.encrypted) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('vault:clear', (event, key) => {
    try {
      store.vaultClear(key);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // 当前活动设备的凭据，供客页登录表单自动填充
  /* 3.7.0 BUG-SEC-1：凭据只回给「活动服务器自己」的页面。此前无条件返回，
     任何在访客页里被加载的第三方 http(s) 页面都能通过 vault:active 拿到 NAS 账号密码 */
  const originOf = (raw) => {
    try {
      const parsed = new URL(String(raw || ''));
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : '';
    } catch (err) {
      return '';
    }
  };
  const serverOrigin = (server) => {
    if (!server) return '';
    for (const raw of [server.url, server.lanUrl, server.activeUrl]) {
      const origin = originOf(raw);
      if (origin) return origin;
    }
    return '';
  };
  const senderOrigin = (event) => {
    try {
      if (event && event.senderFrame && event.senderFrame.url) return originOf(event.senderFrame.url);
      if (event && event.sender && event.sender.getURL) return originOf(event.sender.getURL());
    } catch (err) { /* ignore */ }
    return '';
  };
  /* 3.7.0 BUG-SEC-1：同一台设备可能同时配置公网 url 与内网 lanUrl，
     自动填充要认这组 origin 中的任意一个，而不是只认第一个 */
  const serverOrigins = (server) => {
    const out = [];
    if (!server) return out;
    for (const raw of [server.url, server.lanUrl, server.activeUrl]) {
      const origin = originOf(raw);
      if (origin && out.indexOf(origin) < 0) out.push(origin);
    }
    return out;
  };
  ipcMain.handle('vault:active', (event) => {
    const active = store.activeServer();
    if (!active || !active.id) return { ok: true, serverId: '', value: { username: '', password: '' } };
    const expected = serverOrigin(active);
    const allowed = serverOrigins(active);
    const actual = senderOrigin(event);
    if (!allowed.length || !actual || allowed.indexOf(actual) < 0) {
      return { ok: false, error: '来源页面不是当前服务器，已拒绝提供登录凭据', serverId: '', value: { username: '', password: '' } };
    }
    return { ok: true, serverId: active.id, origin: expected, origins: allowed, value: store.vaultGet(active.id) };
  });

  /* ---------------- 设置 ---------------- */
  ipcMain.handle('settings:get', () => store.getSettings());

  /* 设置变更后把播放相关开关同步给所有已打开的页面，免去重载 */
  /* 3.7.0 BUG-REN-4：播放设置载荷抽成公共函数，供"推送"和"页面异步拉取"两处复用 */
  const guestConfigPayload = () => {
    const cfg = store.getSettings();
    return {
      alwaysUseMpv: cfg.alwaysUseMpv === true,
      mpvEnabled: cfg.mpvEnabled !== false,
      titlebarMode: cfg.titlebarMode || 'off',
      titlebarHeight: Number(cfg.titlebarHeight) || 36,
      sniffFallback: cfg.sniffFallback !== false
    };
  };
  const pushGuestConfig = () => {
    const payload = guestConfigPayload();
    try {
      for (const guest of webContents.getAllWebContents()) {
        if (guest.isDestroyed()) continue;
        try { guest.send('guest:mpv-config', payload); } catch (err) { /* ignore */ }
      }
    } catch (err) { /* ignore */ }
  };

  ipcMain.handle('settings:patch', (event, patch) => {
    const safe = pickSettingsPatch(patch);
    const next = store.patchSettings(safe);
    /* 3.7.0 BUG-STO-2：节流窗口内立即同步落盘并把结果带回渲染层，
       否则磁盘只读/写满时用户看到的仍是"已保存"，实际配置一条都没写进去 */
    const saved = store.flushPersist();
    if (!saved) logger.error('设置写入磁盘失败，已回落为未保存状态', Object.keys(safe).join(','));
    if (safe.theme) nativeTheme.themeSource = safe.theme;
    broadcast('settings:changed', next);
    /* 内网直连开关变化：丢掉旧的探测结果，让当前设备按新策略重新选路 */
    if (safe.lanPrefer !== undefined) {
      lan.clearCache();
      const active = store.activeServer();
      if (active && active.id) {
        runtimeServer(active).then((runtime) => {
          broadcast('server:changed', { ...runtime, partition: store.partitionOf(active.id) });
        }).catch(() => {});
      }
    }
    if (safe.alwaysUseMpv !== undefined || safe.mpvEnabled !== undefined
      || safe.titlebarMode !== undefined || safe.titlebarHeight !== undefined
      || safe.sniffFallback !== undefined) pushGuestConfig();
    if (safe.bossKey !== undefined || safe.bossKeyEnabled !== undefined
      || safe.shortcuts !== undefined || safe.lockEnabled !== undefined) {
      shortcuts.apply();
      lock.restartIdleWatch();
      windows.refreshTray();
    }
    /* 3.7.0 BUG-STO-2：saved 字段回传落盘结果，渲染层据此提示"未保存" */
    if (!saved) return { ...next, saved: false };
    return next;
  });

  ipcMain.handle('settings:choose-download-dir', async (event) => {
    const win = senderWindow(event);
    const result = await dialog.showOpenDialog(win || undefined, {
      title: '选择下载目录',
      properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || !result.filePaths.length) return { ok: false };
    store.patchSettings({ downloadDir: result.filePaths[0] });
    broadcast('settings:changed', store.getSettings());
    return { ok: true, dir: result.filePaths[0] };
  });

  ipcMain.handle('settings:open-download-dir', () => shell.openPath(downloads.downloadDir()));

  /* 开机自启：跟随系统登录项，不写注册表，卸载即随应用一并清理 */
  ipcMain.handle('settings:get-autostart', () => {
    try {
      const cfg = store.getSettings();
      if (process.platform === 'linux') return { ok: true, enabled: cfg.autoStart === true, supported: false };
      const actual = app.getLoginItemSettings().openAtLogin;
      return { ok: true, enabled: actual, supported: true };
    } catch (err) {
      return { ok: false, enabled: false, error: (err && err.message) || '读取失败' };
    }
  });

  ipcMain.handle('settings:set-autostart', (event, enabled) => {
    if (process.platform === 'linux') return { ok: false, error: '当前系统请通过自启动目录配置' };
    try {
      const on = !!enabled;
      const opts = { openAtLogin: on, openAsHidden: false };
      if (process.platform === 'darwin') opts.path = app.getPath('exe');
      app.setLoginItemSettings(opts);
      store.patchSettings({ autoStart: on });
      const actual = app.getLoginItemSettings().openAtLogin;
      broadcast('settings:changed', store.getSettings());
      return { ok: actual === on, enabled: actual };
    } catch (err) {
      return { ok: false, error: (err && err.message) || '设置失败' };
    }
  });

  /* 保持登录：关闭时立刻清掉所有设备分区里的登录态并重载页面，等效于当场退出登录 */
  ipcMain.handle('settings:set-keep-login', async (event, enabled) => {
    const on = !!enabled;
    store.patchSettings({ keepLogin: on });
    broadcast('settings:changed', store.getSettings());
    if (on) return { ok: true, enabled: true, cleared: 0 };
    let cleared = 0;
    let servers = [];
    try { servers = store.listServers(); } catch (err) { servers = []; }
    for (const server of servers) {
      try {
        const part = server.partition || store.partitionOf(server.id);
        const ses = sessionOf(part);
        await ses.clearStorageData({
          storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage', 'shadercache']
        });
        try { await ses.clearAuthCache(); } catch (err) { /* ignore */ }
        cleared += 1;
      } catch (err) { /* 单个设备清理失败不影响其他设备 */ }
    }
    /* 正在浏览的页面统一重载，让登录态立刻失效 */
    try {
      for (const wc of webContents.getAllWebContents()) {
        if (wc.isDestroyed()) continue;
        const url = wc.getURL ? wc.getURL() : '';
        if (!/^https?:/i.test(url)) continue;
        try { wc.reload(); } catch (err) { /* ignore */ }
      }
    } catch (err) { /* ignore */ }
    return { ok: true, enabled: false, cleared };
  });

  /* ---------------- 窗口 ---------------- */
  ipcMain.handle('window:minimize', (event) => {
    const win = senderWindow(event);
    if (win) win.minimize();
    return { ok: true };
  });

  ipcMain.on('window:toggle-maximize', (event) => {
    const win = senderWindow(event);
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });

  ipcMain.handle('window:toggle-maximize-state', (event) => {
    const win = senderWindow(event);
    if (!win) return { ok: false };
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return { ok: true, maximized: win.isMaximized() };
  });

  ipcMain.handle('window:close', (event) => {
    const win = senderWindow(event);
    if (win) win.close();
    return { ok: true };
  });

  ipcMain.handle('window:state', (event) => {
    const win = senderWindow(event);
    if (!win) return { maximized: false, fullscreen: false };
    return { maximized: win.isMaximized(), fullscreen: win.isFullScreen() };
  });

  /* ---------------- 标签页 ---------------- */
  ipcMain.handle('tab:register', (event, payload) => {
    tabs.registerTab(event.sender, payload || {});
    try {
      downloads.attach(event.sender.session);
      media.attach(event.sender.session);
    } catch (err) { /* ignore */ }
    return { ok: true };
  });

  ipcMain.handle('tab:unregister', (event) => {
    tabs.unregisterTab(event.sender.id);
    return { ok: true };
  });

  ipcMain.handle('tab:open', (event, payload, options) => {
    const input = typeof payload === 'string' ? { url: payload } : (payload || {});
    const target = input.url || input.href || '';
    const opened = tabs.openTab(target, {
      win: senderWindow(event), kind: input.kind || 'app', source: 'ipc', ...(options || {})
    });
    return { ok: !!opened };
  });

  ipcMain.handle('tab:menu', (event, payload) => showTabMenu(event, payload));

  ipcMain.handle('session:save', (event, tabsList) => {
    store.saveSessionTabs(Array.isArray(tabsList) ? tabsList : []);
    return { ok: true };
  });

  ipcMain.handle('session:read', () => store.readSessionTabs());

  /* ---------------- 连接 ---------------- */
  ipcMain.handle('connect:preview', (event, input) => {
    const target = store.parseTarget(input && input.url);
    if (!target) return { ok: false, error: '地址无效' };
    return {
      ok: true,
      url: target.url,
      hostKind: target.hostKind,
      localHost: target.localHost,
      privateHost: !!target.privateHost,
      explicitPort: target.explicitPort,
      defaultPort: target.defaultPort,
      fnConnect: target.fnConnect,
      fnPortBlocked: !!target.fnPortBlocked,
      port: target.port || ''
    };
  });

  ipcMain.handle('connect:submit', async (event, input) => {
    try {
      const resolved = await store.resolveServerInput(input);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const server = store.addServer({ ...(input || {}), url: resolved.url });
      if (!server || !server.ok) return { ok: false, error: (server && server.error) || '连接失败' };
      const record = store.findServer(server.server.id) || server.server;
      /* FN ID 登录：只有「用户确认过 + 身份校验通过」的绑定才走内网 IP，其余一律保持 FN ID。
         3.3.x 会在这里阻塞最多 4 秒并顺手自动绑定扫到的设备，这正是误连的来源，现已移除。 */
      const runtime = await runtimeServer(record);
      const partition = store.partitionOf(record.id);
      ensureSession(partition);
      store.setActiveServer(record.id);
      await activateServer(record);
      return {
        ok: true,
        server: record,
        partition,
        hostKind: resolved.hostKind || '',
        explicitPort: !!resolved.explicitPort,
        defaultPort: !!resolved.defaultPort,
        fnConnect: !!resolved.fnConnect,
        fnPortBlocked: !!resolved.fnPortBlocked,
        lanVia: !!runtime.lanVia,
        lanUrl: runtime.lanUrl || ''
      };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /* ---------------- 局域网连接诊断（macOS 本地网络授权） ---------------- */
  ipcMain.handle('net:diagnose', async (event, input) => {
    try {
      const target = store.parseTarget(input && input.url);
      if (!target) return { ok: false, error: '地址无效' };
      if (target.fnConnect) {
        // FN Connect 中继只转发 443；显式非 443 端口必然连不通，直接给出明确结论
        if (target.fnPortBlocked) {
          return {
            ok: true,
            fnConnect: true,
            privateHost: false,
            hostKind: 'fn',
            host: target.hostname,
            port: Number(target.port) || Number(addr.FN_STANDARD_PORT),
            protocol: 'https',
            status: 'fn-port-blocked',
            detail: 'FN Connect 中继不支持端口直达'
          };
        }
        return { ok: true, fnConnect: true, status: 'skipped', privateHost: false };
      }
      const protocol = target.protocol === 'https:' ? 'https' : 'http';
      const defaultPort = protocol === 'https' ? addr.HTTPS_DEFAULT_PORT : addr.HTTP_DEFAULT_PORT;
      let port = defaultPort;
      try {
        port = Number(new URL(target.url).port) || defaultPort;
      } catch (err) {
        port = defaultPort;
      }
      const result = await addr.diagnose(target.hostname, port);
      const payload = {
        ok: true,
        host: target.hostname,
        port,
        protocol,
        hostKind: target.hostKind,
        privateHost: !!target.privateHost,
        status: result.status,
        elapsed: result.elapsed,
        detail: result.detail
      };
      // 端口不通时换另一个默认端口再探，能连上就提示改写协议
      if (result.status !== 'ok' && payload.privateHost) {
        const altPort = Number(port) === Number(addr.HTTP_DEFAULT_PORT)
          ? Number(addr.HTTPS_DEFAULT_PORT)
          : Number(addr.HTTP_DEFAULT_PORT);
        const altResult = await addr.diagnose(target.hostname, altPort, 1500);
        if (altResult.status === 'ok') payload.suggestPort = altPort;
      }
      return payload;
    } catch (err) {
      return { ok: false, error: (err && err.message) || '诊断失败' };
    }
  });

  // 直接跳到 macOS「隐私与安全性 › 本地网络」面板
  ipcMain.handle('net:open-local-network', async () => {
    if (process.platform !== 'darwin') return { ok: false, error: '仅 macOS 需要该项授权' };
    const version = String(process.getSystemVersion() || '0').split('.');
    const major = Number(version[0]) || 0;
    const urls = major >= 13
      ? ['x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_LocalNetwork',
        'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork']
      : ['x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork'];
    for (const url of urls) {
      try {
        await shell.openExternal(url);
        return { ok: true, url };
      } catch (err) {
        /* 换下一个入口 */
      }
    }
    return { ok: false, error: '未能打开系统设置，请手动前往「系统设置 › 隐私与安全性 › 本地网络」勾选 FNOS' };
  });

  /* ---------------- 下载中心 ---------------- */
  ipcMain.handle('downloads:list', () => ({
    items: downloads.list(),
    stats: downloads.stats(),
    dir: downloads.downloadDir(),
    settings: {
      notify: store.getSettings().downloadNotify,
      maxConcurrent: store.getSettings().maxConcurrentDownloads
    }
  }));

  ipcMain.handle('downloads:control', (event, id, action) => {
    try {
      return downloads.control(id, action);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('downloads:pause-all', () => downloads.pauseAll());

  ipcMain.handle('downloads:open', (event, id) => downloads.openFile(id));

  ipcMain.handle('downloads:folder', (event, id) => downloads.showInFolder(id));
  ipcMain.handle('downloads:retry', (event, id) => downloads.retry(id));

  ipcMain.handle('downloads:remove', (event, id) => downloads.remove(id));

  ipcMain.handle('downloads:clear', () => downloads.clearCompleted());

  ipcMain.handle('downloads:choose-dir', async (event) => {
    const win = senderWindow(event);
    const result = await dialog.showOpenDialog(win || undefined, {
      title: '选择下载目录',
      properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || !result.filePaths.length) return { ok: false };
    store.patchSettings({ downloadDir: result.filePaths[0] });
    downloads.broadcast(true);
    return { ok: true, dir: result.filePaths[0] };
  });

  /* ---------------- 媒体嗅探 / MPV ---------------- */
  ipcMain.handle('media:list', () => media.list());
  ipcMain.handle('media:clear', () => media.clear());

  ipcMain.handle('mpv:status', () => mpv.status());
  ipcMain.handle('mpv:pick', async (event) => {
    const win = senderWindow(event);
    const result = await dialog.showOpenDialog(win || undefined, {
      title: '选择 mpv 可执行文件',
      properties: ['openFile'],
      filters: process.platform === 'win32' ? [{ name: 'mpv', extensions: ['exe'] }] : []
    });
    if (result.canceled || !result.filePaths.length) return { ok: false };
    store.patchSettings({ mpvPath: result.filePaths[0] });
    return { ok: true, status: mpv.status() };
  });

  ipcMain.handle('mpv:play', async (event, payload) => {
    const input = payload || {};
    const ses = event.sender ? event.sender.session : null;
    const cookie = input.url ? await media.cookieFor(ses, input.url) : '';
    return mpv.play({ ...input, cookie: input.cookie || cookie });
  });

  ipcMain.handle('mpv:play-media', async (event, id) => {
    const row = media.find(id);
    if (!row) return { ok: false, error: '媒体地址已失效' };
    const cookie = await media.cookieFor(event.sender ? event.sender.session : null, row.url);
    return mpv.play({ url: row.url, cookie, title: row.mime });
  });

  // 嗅探到的媒体直接在宿主窗口内嵌播放
  ipcMain.handle('mpv:embed-media', async (event, payload) => {
    const win = senderWindow(event);
    if (!win) return { ok: false, error: '宿主窗口不可用' };
    const input = payload || {};
    const row = media.find(input.id);
    if (!row) return { ok: false, error: '媒体地址已失效' };
    const cookie = await media.cookieFor(event.sender ? event.sender.session : null, row.url);
    return mpv.embed(win, {
      url: row.url,
      cookie,
      title: input.title || row.title || row.mime,
      rect: input.rect,
      titlebarHeight: input.titlebarHeight,
      viewOffset: input.viewOffset
    });
  });

  /* ---------------- MPV 内核信息 / 应用内嵌入 ---------------- */
  ipcMain.handle('mpv:info', () => mpv.info());
  ipcMain.handle('mpv:rescan', () => mpv.rescan());
  ipcMain.handle('mpv:helper', () => mpv.startHelper());

  // 在宿主窗口的视频区嵌入 mpv：cookie 由当前会话按目标地址自动补齐
  ipcMain.handle('mpv:embed', async (event, payload) => {
    const win = senderWindow(event);
    if (!win) return { ok: false, error: '宿主窗口不可用' };
    const input = payload || {};
    let cookie = input.cookie || '';
    if (!cookie && input.url) cookie = await media.cookieFor(event.sender ? event.sender.session : null, input.url);
    return mpv.embed(win, { ...input, cookie });
  });
  ipcMain.handle('mpv:embed-rect', (event, rect, viewOffset) => mpv.embedRect(rect, viewOffset));
  ipcMain.handle('mpv:embed-control', (event, action, value) => mpv.embedControl(action, value));
  ipcMain.handle('mpv:embed-title', (event, title) => mpv.embedTitle(title));
  ipcMain.handle('mpv:embed-close', () => mpv.closeEmbed());

  /* ---------------- 电视直播 ---------------- */
  ipcMain.handle('live:state', async () => ({
    sources: live.listSources(),
    favorites: store.readLive().favorites || [],
    settings: {
      enabled: store.getSettings().liveEnabled,
      playlist: store.getSettings().livePlaylist,
      lastChannel: store.getSettings().liveLastChannel,
      epgUrl: store.getSettings().liveEpgUrl
    }
  }));

  ipcMain.handle('live:add-source', (event, input) => {
    try {
      const source = live.addSource(input || {});
      return { ok: true, source, sources: live.listSources() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('live:remove-source', (event, id) => {
    live.removeSource(id);
    return { ok: true, sources: live.listSources() };
  });

  ipcMain.handle('live:load', async (event, sourceId) => {
    try {
      return await live.load(sourceId);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('live:favorite', (event, channel) => {
    try {
      return { ok: true, favorites: live.toggleFavorite(channel || {}) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('live:epg', async (event, url) => {
    try {
      return await live.epg(url || store.getSettings().liveEpgUrl);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('live:save-recording', (event, name, base64) => {
    try {
      return live.saveRecording(name, base64);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('live:play-mpv', async (event, channel) => {
    const target = channel && channel.url;
    if (!target) return { ok: false, error: '频道地址为空' };
    store.patchSettings({ liveLastChannel: (channel && channel.name) || '' });
    return mpv.play({ url: target, title: (channel && channel.name) || '电视直播' });
  });

  /* ---------------- 皮肤包 ---------------- */
  ipcMain.handle('skin:list', () => ({ skins: skins.list(), current: skins.current(), tokens: skins.TOKENS }));

  ipcMain.handle('skin:apply', (event, id) => {
    try {
      const skin = skins.apply(id);
      broadcast('skin:changed', skin);
      return { ok: true, skin };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('skin:import', async (event) => {
    const result = await skins.importPack(senderWindow(event));
    if (result && result.ok) broadcast('skin:changed', skins.current());
    return result || { ok: false };
  });

  ipcMain.handle('skin:export', async (event, id) => skins.exportPack(senderWindow(event), id));

  ipcMain.handle('skin:remove', (event, id) => {
    try {
      skins.remove(id);
      broadcast('skin:changed', skins.current());
      return { ok: true, skins: skins.list() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /* ---------------- 锁屏 / 老板键 ---------------- */
  ipcMain.handle('lock:status', () => lock.status());

  ipcMain.handle('lock:set-password', (event, password) => {
    try {
      lock.setPassword(password || '');
      return { ok: true, status: lock.status() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('lock:change-password', (event, oldPassword, newPassword) => {
    const result = lock.changePassword(oldPassword || '', newPassword || '');
    return result && result.ok !== false ? { ok: true, status: lock.status() } : (result || { ok: true });
  });

  ipcMain.handle('lock:clear-password', (event, password) => {
    const result = lock.clearPassword(password || '');
    return result && result.ok !== false ? { ok: true, status: lock.status() } : (result || { ok: true });
  });

  ipcMain.handle('lock:enable', (event, options) => {
    const status = lock.enable(options || {});
    return { ok: true, status };
  });

  ipcMain.handle('lock:verify', (event, password) => lock.verify(password || ''));
  ipcMain.handle('lock:unlock', (event, password) => lock.unlock(password || ''));
  ipcMain.handle('lock:lock', () => {
    lock.lock('manual');
    return { ok: true };
  });

  ipcMain.handle('lock:boss-toggle', () => {
    lock.bossToggle();
    return { ok: true };
  });

  /* ---------------- 快捷键 ---------------- */
  ipcMain.handle('shortcut:list', () => shortcuts.list());

  ipcMain.handle('shortcut:validate', (event, accelerator) => ({
    valid: shortcuts.validate(accelerator),
    normalized: shortcuts.normalize(accelerator),
    conflict: shortcuts.conflictOf(accelerator)
  }));

  ipcMain.handle('shortcut:update', (event, id, accelerator) => {
    const result = shortcuts.update(id, accelerator);
    return result && result.ok !== undefined ? result : { ok: true, list: shortcuts.list() };
  });

  ipcMain.handle('shortcut:reset', () => {
    shortcuts.reset();
    return { ok: true, list: shortcuts.list() };
  });

  /* ---------------- 应用快捷方式 ---------------- */
  /* ---------------- P1-1 直播线路探测 / P1-2 回看 ---------------- */
  ipcMain.handle('live:probe-lines', async (event, baseUrl) => live.probeLines(baseUrl || ''));

  ipcMain.handle('live:clear-line-cache', (event, baseUrl) => live.clearLineCache(baseUrl || ''));

  ipcMain.handle('live:set-line', (event, line) => {
    const value = ['', 'inner', 'ipv6', 'frp'].indexOf(String(line || '')) >= 0 ? String(line || '') : '';
    store.patchSettings({ liveLine: value });
    live.clearLineCache('');
    return { ok: true, line: value };
  });

  ipcMain.handle('live:catchup', (event, payload) => {
    const data = payload || {};
    return live.buildCatchupUrl(data.channel || {}, data.start, data.end);
  });

  /* ---------------- P1-5 日志查看器 ---------------- */
  ipcMain.handle('log:list-files', () => ({ ok: true, dir: logger.dir(), files: logger.listFiles() }));

  ipcMain.handle('log:read', (event, name, options) => logger.readFile(name, options || {}));

  ipcMain.handle('app:open-logs', () => {
    windows.createLogs(windows.getMain());
    return { ok: true };
  });

  /* ---------------- P1-6 应用清单 + 图标离线缓存 ---------------- */
  ipcMain.handle('apps:list', () => ({ ok: true, apps: applink.listApps() }));

  ipcMain.handle('apps:record', (event, payload) => applink.record(payload || {}));

  ipcMain.handle('apps:save-icon', (event, appId, dataUrl) => applink.saveIcon(appId, dataUrl));

  /* 3.7.0 BUG-STO-8：图标改为按应用单独取，列表里不再内联 base64 */
  ipcMain.handle('apps:icon', (event, appId) => applink.readIcon(appId));

  ipcMain.handle('apps:remove', (event, appId) => applink.removeApp(appId));

  ipcMain.handle('apps:pick-icon', async (event, appId) => {
    const win = senderWindow(event);
    const result = await dialog.showOpenDialog(win, {
      title: '选择应用图标',
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'svg'] }]
    });
    if (!result || result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
    try {
      const file = result.filePaths[0];
      const buf = fs.readFileSync(file);
      if (buf.length > 2 * 1024 * 1024) return { ok: false, error: '图标不能超过 2MB' };
      const ext = path.extname(file).slice(1).toLowerCase();
      const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
        : ext === 'svg' ? 'image/svg+xml' : ext === 'webp' ? 'image/webp' : 'image/png';
      return applink.saveIcon(appId, 'data:' + mime + ';base64,' + buf.toString('base64'));
    } catch (err) {
      return { ok: false, error: (err && err.message) || '图标读取失败' };
    }
  });

  ipcMain.handle('apps:open', () => {
    windows.createApps(windows.getMain());
    return { ok: true };
  });

  /* 从应用中心点开某个应用：交给主窗口按标签打开 */
  ipcMain.handle('apps:launch', (event, payload) => {
    const data = payload || {};
    const url = String(data.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: '应用地址无效' };
    const win = windows.getMain();
    if (!win || win.isDestroyed()) return { ok: false, error: '主窗口未打开，请先连接 NAS' };
    win.webContents.send('applink:open', { url, name: String(data.name || '') });
    return { ok: true };
  });

  ipcMain.handle('applink:info', () => applink.info());

  ipcMain.handle('applink:pick-dir', async (event) => {
    const dir = await applink.pickDir(senderWindow(event));
    return dir ? { ok: true, dir } : { ok: false };
  });

  ipcMain.handle('applink:create', (event, input) => {
    try {
      const result = applink.create(input || {});
      return { ok: true, ...result };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /* ---------------- 更新 ---------------- */
  ipcMain.handle('app:check-update', (event, silent) => update.check({ silent: !!silent }));

  ipcMain.handle('update:download', (event, assetUrl, filename) => update.downloadAsset(assetUrl, filename));

  ipcMain.handle('app:open-release', (event, url) => update.openReleasePage(url).then(() => ({ ok: true })).catch(() => ({ ok: false })));

  ipcMain.handle('update:open-folder', (event, file) => update.openFolder(file));

  /* ---------------- 来自 guest 的转发 ---------------- */
  /* 页面内视频开播：转给宿主窗口渲染层，由内置 mpv 在当前页面接管播放 */
  ipcMain.on('guest:video-play', (event, info) => {
    const sender = event.sender;
    if (!sender || !info || !info.url) return;
    /* 设置里关掉内置播放器时硬拒绝，避免页面视频被静默接管后无画面 */
    if (store.getSettings().mpvEnabled === false) return;
    /* 用户刚在本窗口关掉同一媒体的播放窗，180 秒内不再自动接管 */
    if (mpv.shouldSuppress(info.url)) return;
    let win = null;
    try {
      const hostContents = sender.hostWebContents;
      if (hostContents) win = BrowserWindow.fromWebContents(hostContents);
    } catch (err) { win = null; }
    if (!win) win = senderWindow(event);
    if (!win) return;
    try { win.webContents.send('mpv:auto-video', Object.assign({}, info, { guestId: sender.id })); } catch (err) { /* 忽略 */ }
  });

  /* 内置播放器接管/释放时，让页面自己的 <video> 暂停或恢复，避免两份声音 */
  /* guest 预加载脚本启动时同步一次播放设置，之后随设置变更实时下发 */
  /* 3.7.0 BUG-REN-4：改为异步拉取（invoke）。原同步 sendSync 会让渲染进程阻塞等主进程返回，
     主进程繁忙（扫描/探测/落盘）时页面首帧被卡住。保留旧 sync 通道以兼容热更新的旧 preload */
  ipcMain.handle('guest:config-get', () => guestConfigPayload());
  ipcMain.on('guest:config-sync', (event) => {
    event.returnValue = guestConfigPayload();
  });

  ipcMain.handle('mpv:hold-guest', (event, guestId, hold) => {
    try {
      const guest = webContents.fromId(Number(guestId));
      if (!guest || guest.isDestroyed()) return { ok: false, error: '页面已关闭' };
      guest.send(hold ? 'guest:video-hold' : 'guest:video-resume');
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err && err.message) || '发送失败' };
    }
  });

  ipcMain.on('guest:route', (event, payload) => {
    const href = typeof payload === 'string' ? payload : (payload && payload.href);
    if (href) tabs.handleRouteChange(event.sender, href);
  });

  ipcMain.on('guest:shortcut', (event, action) => {
    broadcast('shortcut:run', { action });
  });

  ipcMain.on('guest:fullscreen', (event, payload) => {
    const win = senderWindow(event);
    if (!win || win.isDestroyed()) return;
    const active = payload ? (payload.fullscreen !== undefined ? payload.fullscreen : payload.active) : false;
    if (active) win.setFullScreen(true);
    else win.setFullScreen(false);
    broadcast('tab:fullscreen', { fullscreen: !!active });
  });

  /* 启动后静默探测一次：只把本网段发现的飞牛候选广播给渲染层，由用户决定是否直连。
     3.5.3 起不再在这里自动写绑定记录——扫到唯一一台不等于那台就是当前 FN ID 对应的设备。 */
  setTimeout(() => {
    try {
      const settings = store.getSettings();
      if (settings.lanPrefer === false) return;
      const server = store.activeServer();
      if (!server || server.lanUrl) return;
      probeLan(server).catch(() => {});
    } catch (err) {
      /* 探测失败不影响启动，用户仍可在设置页手动检测内网 */
    }
  }, 2500);

  log.info('IPC 通道注册完成');
  return { ok: true };
}

module.exports = { register, activePartition, ensureSession };
