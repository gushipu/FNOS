'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { app } = require('electron');

const secure = require('./secure');
const addr = require('./addr');
const lan = require('./lan');
const log = require('./logger').create('store');

const DEFAULTS = {
  version: 2,
  servers: [],
  activeServerId: '',
  settings: {
    theme: 'system',
    restoreTabs: true,
    closeAction: 'quit',
    downloadDir: '',
    askDownloadPath: false,
    openLinkInTab: true,
    externalBrowserForLinks: false,

    /* 外观 */
    skinId: 'default',
    titlebarMode: 'off', /* P1-4 网页内标题栏接管：off / solid / frosted / clear */
    roundedCorners: true,
    blurTitlebar: true,
    accent: '',

    /* 性能兼容 */
    gpuCompatible: false,

    /* 启动行为 */
    autoStart: false,
    keepLogin: false,

    /* 内网直连：FN ID 设备在本机局域网可达时自动走内网 IP，保存的地址仍是 FN ID */
    lanPrefer: true,

    /* 播放内核 */
    mpvEnabled: true,
    alwaysUseMpv: false,
    mpvPath: '',
    mpvEmbed: true,
    mpvExtraArgs: '',
    mpvHwDecode: 'auto',
    mpvCache: 'smooth',
    mpvHelper: true,
    sniffMedia: true,
    sniffFallback: true, /* P1-3 点击后页面不给流时，用资源时序扫描兜底取流 */

    /* 直播 */
    liveEnabled: true,
    livePlaylist: '',
    liveLastChannel: '',
    liveEpgUrl: '',
    liveLine: '', /* P1-1 线路：'' = 自动，inner / ipv6 / frp = 锁定 */

    /* 下载中心 */
    downloadNotify: true,
    maxConcurrentDownloads: 3,

    /* 安全 */
    lockEnabled: false,
    lockOnStart: false,
    lockIdleMinutes: 0,
    lockPassword: null,
    /* 3.7.0 BUG-SEC-10：解锁失败计数与封禁截止时间需要跨重启保留，否则重启即清零 */
    lockFailCount: 0,
    lockFailBlockUntil: 0,
    bossKeyEnabled: true,
    bossKey: 'Control+Shift+H',

    /* 全局快捷键 */
    shortcuts: {
      newTab: 'CmdOrCtrl+T',
      closeTab: 'CmdOrCtrl+W',
      reload: 'CmdOrCtrl+R',
      reopenTab: 'CmdOrCtrl+Shift+T',
      downloads: 'CmdOrCtrl+J',
      lock: 'CmdOrCtrl+Alt+L',
      boss: 'CmdOrCtrl+Shift+H'
    },

    /* 应用快捷方式 */
    appShortcuts: true,

    /* 更新 */
    autoCheckUpdate: true,
    lastUpdateCheck: 0
  },
  window: { x: null, y: null, width: 1360, height: 860, maximized: false },
  session: { tabs: [] },
  downloads: [],
  live: { sources: [], favorites: [] },
  /* 容器应用「子域名 -> 内网端口」的已知映射：重启后复用，别因为标题对不上就回退 FN Connect */
  containerMap: {},
  portTables: {},
  vault: ''
};

let state = JSON.parse(JSON.stringify(DEFAULTS));
let configFile = '';
let vault = {};
/* 3.6.2 P2-2：密文存在但本次解不开时置位，此时禁止用内存里的空 vault 覆盖磁盘密文 */
let vaultBlocked = false;

function deepCopy(value) {
  return value === null || typeof value !== 'object' ? value : JSON.parse(JSON.stringify(value));
}

function merge(base, patch) {
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  if (!patch || typeof patch !== 'object') return out;
  for (const key of Object.keys(patch)) {
    const incoming = patch[key];
    const current = out[key];
    const bothPlain = incoming && typeof incoming === 'object' && !Array.isArray(incoming)
      && current && typeof current === 'object' && !Array.isArray(current);
    out[key] = bothPlain ? merge(current, incoming) : deepCopy(incoming);
  }
  return out;
}

function init() {
  configFile = path.join(app.getPath('userData'), 'config.json');
  state = deepCopy(DEFAULTS);
  try {
    if (fs.existsSync(configFile)) {
      const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      state = merge(DEFAULTS, raw);
    }
  } catch (err) {
    log.error('读取配置失败，使用默认配置', err && err.message);
    /* 3.5.2 P2：坏配置必须留证。此前只回落默认值、原文件不动，
       而紧接着的第一次落盘就会用默认值覆盖 config.json，
       服务器列表、下载历史、会话标签会在用户毫无察觉的情况下永久丢失 */
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backup = configFile + '.bad-' + stamp;
      fs.copyFileSync(configFile, backup);
      log.error('损坏的配置文件已备份，可在核对后人工恢复', backup);
      pruneBadBackups();
    } catch (e2) {
      log.error('损坏配置备份失败', e2 && e2.message);
    }
  }
  if (!Array.isArray(state.servers)) state.servers = [];
  if (!state.settings || typeof state.settings !== 'object') state.settings = deepCopy(DEFAULTS.settings);
  if (!Array.isArray(state.downloads)) state.downloads = [];
  if (!state.live || typeof state.live !== 'object') state.live = { sources: [], favorites: [] };
  if (!Array.isArray(state.live.sources)) state.live.sources = [];
  if (!Array.isArray(state.live.favorites)) state.live.favorites = [];
  if (!state.containerMap || typeof state.containerMap !== 'object' || Array.isArray(state.containerMap)) state.containerMap = {};
  if (!state.portTables || typeof state.portTables !== 'object' || Array.isArray(state.portTables)) state.portTables = {};
  /* 3.6.2 P2-2：解不开原密文时进入保护状态，本次运行不再回写 vault 字段。
     此前这里读成空对象，随后任意一次 persist() 都会把完整凭据库覆盖成空 */
  const vaultInfo = secure.readBlobEx(state.vault);
  vault = vaultInfo.data;
  vaultBlocked = !vaultInfo.ok;
  if (vaultBlocked) {
    log.error('凭据库本次无法解密，已进入保护状态，原密文保持不变', vaultInfo.reason);
    /* 3.7.0 BUG-SEC-9：解不开/安全存储不可用时先把整份配置另存一份，
       否则后续任何一次迁移或用户手动清理都可能把仍有价值的旧密文彻底覆盖掉 */
    backupVault();
  } else if (!secure.canEncrypt()) {
    /* 3.7.0 BUG-SEC-6：安全存储不可用时不再退化为明文落盘，只提示重新登录保存 */
    log.warn('系统安全存储不可用，登录凭据本次不会被保存');
  }
  return state;
}

/* 3.7.0 BUG-SEC-9：密文异常时留一份带时间戳的配置备份，供后续人工/工具恢复 */
function backupVault() {
  try {
    if (!configFile || !fs.existsSync(configFile)) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = configFile + '.vault-bak-' + stamp;
    fs.copyFileSync(configFile, backup);
    log.error('凭据密文存在异常，配置文件已备份', backup);
  } catch (err) {
    log.error('凭据密文备份失败', err && err.message);
  }
}

/* 3.6.2 P3-4：一份持续损坏的配置会在每次启动时新增一份备份，userData 会无限膨胀。
   只保留最近 3 份，够核对即可。 */
function pruneBadBackups() {
  const KEEP = 3;
  try {
    const dir = path.dirname(configFile);
    const prefix = path.basename(configFile) + '.bad-';
    const rows = fs.readdirSync(dir)
      .filter((name) => name.indexOf(prefix) === 0)
      .map((name) => ({ name, at: fs.statSync(path.join(dir, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    for (const row of rows.slice(KEEP)) {
      try { fs.unlinkSync(path.join(dir, row.name)); } catch (err) { /* ignore */ }
    }
  } catch (err) {
    log.warn('清理历史损坏配置备份失败', err && err.message);
  }
}

/* 3.7.0 BUG-STO-2：写盘结果必须回传，调用方此前收到的一律是"保存成功"，
   磁盘满、目录只读、被安全软件拦截时用户的设置其实一条都没落盘 */
function writeNow() {
  if (!configFile) return false;
  const tmp = configFile + '.tmp';
  try {
    /* 保护状态下原密文字段整段保留：内存 vault 此刻是空的，写回去等于清库 */
    if (!vaultBlocked) {
      /* 3.7.0 BUG-SEC-6：加密失败时保留磁盘上的旧密文，绝不写成明文 */
      const secured = secure.writeBlobEx(vault);
      if (secured.ok) state.vault = secured.token;
      else log.error('凭据库无法加密，保留原密文不覆盖', secured.error);
    }
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, configFile);
    lastSavedAt = Date.now();
    return true;
  } catch (err) {
    log.error('保存配置失败', err && err.message);
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
    return false;
  }
}

/* 合并短时间内的连续写入：会话标签、端口表、设置项常常成串变化，
   逐次落盘会把整份 JSON 重复写很多遍，既慢又伤盘。 */
let persistTimer = null;
let persistDirty = false;
/* 3.7.0 BUG-STO-2：记录最近一次成功落盘时间，写失败时 UI 与日志都能给出可核对的时间点 */
let lastSavedAt = 0;

function persist() {
  persistDirty = true;
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (!persistDirty) return;
    persistDirty = false;
    writeNow();
  }, 120);
}

/* 退出前把未落盘的变更同步刷掉，避免节流窗口内的最后一次修改丢失。
   3.7.0 BUG-STO-16：返回是否落盘成功，退出流程据此决定能否直接 exit */
function flushPersist() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (!persistDirty) return true;
  persistDirty = false;
  return writeNow();
}

function get() {
  return state;
}

function getSettings() {
  return state.settings;
}

function patchSettings(patch) {
  state.settings = merge(state.settings, patch || {});
  persist();
  return state.settings;
}

function normalizeUrl(input) {
  return addr.normalizeUrl(input);
}

function listServers() {
  return state.servers.slice();
}

function findServer(id) {
  return state.servers.find((item) => item.id === id) || null;
}

function partitionOf(id) {
  const key = String(id || '').replace(/[^A-Za-z0-9_-]/g, '');
  return key ? `persist:fnos-${key}` : 'persist:fnos-guest';
}

function addServer(input) {
  const url = normalizeUrl(input && input.url);
  if (!url) return { ok: false, error: '地址无效：请填写局域网 IP、带端口 IP、域名、完整 URL 或 FN ID' };
  const existing = state.servers.find((item) => item.url === url);
  if (existing) {
    setActiveServer(existing.id);
    return { ok: true, server: existing, existed: true };
  }
  let host = url;
  try {
    host = new URL(url).host;
  } catch (err) { /* 保留原值 */ }
  const name = String((input && input.name) || '').trim() || host;
  const server = {
    id: crypto.randomUUID(),
    name,
    url,
    createdAt: Date.now(),
    lastUsedAt: Date.now()
  };
  state.servers.unshift(server);
  state.activeServerId = server.id;
  persist();
  return { ok: true, server, existed: false };
}

function updateServer(id, patch) {
  const server = findServer(id);
  if (!server) return { ok: false, error: '记录不存在' };
  if (patch && patch.name) server.name = String(patch.name).trim() || server.name;
  if (patch && patch.url) {
    const url = normalizeUrl(patch.url);
    if (!url) return { ok: false, error: '地址无效' };
    if (url !== server.url) {
      /* 设备地址被改写说明对象变了：旧的设备身份不再可信，解绑内网地址，等用户重新确认 */
      delete server.lanUrl;
      delete server.lanFingerprint;
      delete server.lanDeviceId;
      delete server.lanCertSign;
      delete server.lanUuid;
      delete server.lanBoundAt;
      delete server.lanBoundNet;
      lan.clearCache(server.id);
    }
    server.url = url;
  }
  /* 内网直连地址：只允许私网地址，空串表示解除绑定；保存的 url（FN ID）不受影响。
     3.4.0 起绑定必须带身份；3.4.4 起身份锚点升级为 lanDeviceId：飞牛自签证书厂商扩展里的
     设备唯一标识，证书续期/重签都不变。lanFingerprint 退为兜底（旧绑定与拿不到标识的环境）。
     两个锚点都没有的绑定视为「未验证」，运行时不会拿去直连，因此不会误连局域网里别的飞牛。 */
  if (patch && patch.lanUrl !== undefined) {
    const lanUrl = patch.lanUrl ? lan.normalizeLan(patch.lanUrl) : '';
    if (patch.lanUrl && !lanUrl) return { ok: false, error: '内网地址无效：请填写局域网 IP，例如 192.168.1.20:5666' };
    if (lanUrl) {
      /* 同一个内网地址不能同时绑给两个 FN ID 设备，否则必然串台 */
      const conflict = state.servers.find((item) => item.id !== server.id && lan.normalizeLan(item.lanUrl) === lanUrl);
      if (conflict) {
        return { ok: false, error: `该内网地址已绑定到「${conflict.name || conflict.url}」，不能重复绑定` };
      }
      server.lanUrl = lanUrl;
      server.lanFingerprint = String((patch && patch.lanFingerprint) || '').toLowerCase();
      server.lanDeviceId = String((patch && patch.lanDeviceId) || '').toLowerCase();
      server.lanCertSign = String((patch && patch.lanCertSign) || '').toLowerCase();
      /* 3.6.1：硬件 UUID 只在拿到时覆盖，拿不到就沿用旧值（不清空归属基准） */
      const boundUuid = String((patch && patch.lanUuid) || '').toLowerCase();
      if (boundUuid) server.lanUuid = boundUuid;
      server.lanBoundAt = Date.now();
      server.lanBoundNet = lan.netGeneration();
    } else {
      /* 3.6.1：解除内网绑定只清「内网直连」这件事本身；
         lanUuid 是「这台 FN ID 属于哪台物理机」的归属事实，不随解绑丢失，
         否则解绑后就没有基准去拦「把 A 绑到 B 的内网口」 */
      delete server.lanUrl;
      delete server.lanFingerprint;
      delete server.lanDeviceId;
      delete server.lanCertSign;
      delete server.lanBoundAt;
      delete server.lanBoundNet;
    }
    lan.clearCache(server.id);
  }
  persist();
  return { ok: true, server };
}

function removeServer(id) {
  const before = state.servers.length;
  state.servers = state.servers.filter((item) => item.id !== id);
  if (state.activeServerId === id) {
    state.activeServerId = state.servers.length ? state.servers[0].id : '';
  }
  if (vault[id]) {
    delete vault[id];
    persist();
  }
  const changed = before !== state.servers.length;
  if (changed) persist();
  return { ok: changed, servers: state.servers };
}

function setActiveServer(id) {
  const server = findServer(id);
  if (!server) return { ok: false, error: '记录不存在' };
  server.lastUsedAt = Date.now();
  state.activeServerId = server.id;
  persist();
  return { ok: true, server };
}

function activeServer() {
  if (!state.activeServerId) return null;
  return findServer(state.activeServerId);
}

/* ---------- 凭据保险箱（safeStorage 加密） ---------- */

function vaultGet(id) {
  /* 安全存储可能稍后才可用（系统钥匙串解锁、桌面会话就绪），读的时候顺带重试一次 */
  refreshVault();
  const row = vault[id];
  if (!row || typeof row !== 'object') return { username: '', password: '' };
  return { username: String(row.username || ''), password: String(row.password || '') };
}

function vaultSet(id, data) {
  /* 保护状态下写入会被丢弃，必须显式报错，不能让用户以为已经保存 */
  if (vaultBlocked) throw new Error('系统安全存储暂不可用，凭据已受保护，本次修改未保存，请重启应用后重试');
  if (!id) return { ok: false, error: '缺少服务器标识' };
  const username = String((data && data.username) || '');
  const password = String((data && data.password) || '');
  /* 3.7.0 BUG-SEC-6：安全存储不可用时不再把凭据明文写进 config.json，
     宁可明确告知"本次未保存"，也不留下一份永远删不掉的明文口令 */
  if (!secure.canEncrypt() && (username || password)) {
    log.warn('系统安全存储不可用，拒绝以明文保存凭据', id);
    return { ok: false, encrypted: false, error: '系统安全存储不可用，登录凭据未保存，请检查系统钥匙串/凭据管理器后重试' };
  }
  if (!username && !password) {
    delete vault[id];
  } else {
    vault[id] = { username, password, at: Date.now() };
  }
  persist();
  return { ok: true, encrypted: secure.canEncrypt() };
}

function vaultClear(id) {
  if (vaultBlocked) throw new Error('系统安全存储暂不可用，凭据已受保护，本次修改未保存，请重启应用后重试');
  if (!id) {
    vault = {};
  } else {
    delete vault[id];
  }
  persist();
  return { ok: true };
}

/* 安全存储恢复可读后解除保护并回填内存，避免整次运行都停在只读状态 */
function refreshVault() {
  if (!vaultBlocked) return false;
  const info = secure.readBlobEx(state.vault);
  if (!info.ok) return false;
  vault = info.data;
  vaultBlocked = false;
  log.info('凭据库已恢复可读，解除保护状态');
  return true;
}

function isVaultBlocked() {
  return vaultBlocked;
}

function vaultStatus() {
  return { supported: secure.canEncrypt(), count: Object.keys(vault).length, blocked: vaultBlocked };
}

/* ---------- 会话 / 窗口 ---------- */

function saveSessionTabs(list) {
  const rows = Array.isArray(list) ? list : [];
  state.session = {
    tabs: rows.filter((row) => row && typeof row.url === 'string' && /^https?:\/\//i.test(row.url))
      .slice(0, 40)
      .map((row) => ({
        url: row.url,
        title: String(row.title || ''),
        /* 标签用过的标题也存下来：容器应用重启后靠这些旧标题才能再一次认领内网端口 */
        titles: Array.isArray(row.titles) ? row.titles.filter((item) => typeof item === 'string' && item).slice(0, 6) : [],
        kind: row.kind === 'app' ? 'app' : 'web',
        /* 存真实设备：回退到当前活动设备会让多设备的标签在重启后串到同一台机器上 */
        serverId: String(row.serverId || '')
      }))
  };
  persist();
}

function readSessionTabs() {
  return Array.isArray(state.session && state.session.tabs) ? state.session.tabs.slice() : [];
}

function saveWindowState(bounds) {
  if (!bounds) return;
  state.window = {
    x: typeof bounds.x === 'number' ? bounds.x : null,
    y: typeof bounds.y === 'number' ? bounds.y : null,
    width: Math.max(940, Math.round(bounds.width || 1360)),
    height: Math.max(560, Math.round(bounds.height || 860)),
    maximized: !!bounds.maximized
  };
  persist();
}

/* ---------- 下载历史 ---------- */

function saveDownloads(list) {
  state.downloads = (Array.isArray(list) ? list : []).slice(0, 500);
  persist();
}

function readDownloads() {
  return Array.isArray(state.downloads) ? state.downloads.slice() : [];
}

/* ---------- 直播 ---------- */

function readLive() {
  return deepCopy(state.live);
}

function saveLive(patch) {
  state.live = merge(state.live, patch || {});
  persist();
  return deepCopy(state.live);
}

/* 容器应用内网端口映射：只存已验证过的成功结果，条数封顶防止配置无限膨胀 */
function readPortTables() {
  return deepCopy(state.portTables || {});
}

/* 端口表落盘：端口发现是盲扫，重启后重扫既慢又容易被打回 FN Connect，能复用就复用 */
function savePortTables(map) {
  if (!map || typeof map !== 'object') return readPortTables();
  const out = {};
  let count = 0;
  Object.keys(map).forEach((lanHost) => {
    if (count >= 20) return;
    const table = map[lanHost];
    if (!lanHost || !table || !Array.isArray(table.entries)) return;
    const entries = table.entries
      .slice(0, 200)
      .map((item) => ({
        port: Number(item && item.port) || 0,
        title: String((item && item.title) || ''),
        /* 端口上的协议要跟着落盘：https 容器端口回灌成 http 会直接打开失败 */
        protocol: item && item.protocol === 'https' ? 'https' : 'http'
      }))
      .filter((item) => item.port > 0 && item.title);
    if (!entries.length) return;
    out[lanHost] = { complete: Boolean(table.complete), entries };
    count += 1;
  });
  state.portTables = out;
  persist();
  return out;
}

function readContainerMap() {
  return deepCopy(state.containerMap || {});
}

function saveContainerMap(map) {
  if (!map || typeof map !== 'object') return readContainerMap();
  const out = {};
  let count = 0;
  Object.keys(map).forEach((key) => {
    if (count >= 200) return;
    const item = map[key] || {};
    const lanHost = String(item.lanHost || '').trim();
    const port = Number(item.port) || 0;
    if (!lanHost || !port) return;
    out[key] = {
      lanHost,
      port,
      title: String(item.title || '').slice(0, 120),
      /* 命中缓存的协议也要落盘，否则重启后 https 容器会被按 http 打开 */
      protocol: item.protocol === 'https' ? 'https' : 'http'
    };
    count += 1;
  });
  state.containerMap = out;
  persist();
  return deepCopy(out);
}

module.exports = {
  init, persist, flushPersist, get, getSettings, patchSettings,
  normalizeUrl, parseTarget: addr.parseTarget, resolveServerInput: addr.resolveServerInput,
  listServers, findServer, partitionOf,
  addServer, updateServer, removeServer, setActiveServer, activeServer,
  vaultGet, vaultSet, vaultClear, vaultStatus, refreshVault, isVaultBlocked,
  saveSessionTabs, readSessionTabs, saveWindowState,
  saveDownloads, readDownloads, readLive, saveLive,
  readContainerMap, saveContainerMap, readPortTables, savePortTables,
  DEFAULTS
};
