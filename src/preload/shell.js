'use strict';

const path = require('node:path');
const { contextBridge, ipcRenderer } = require('electron');
const { pathToFileURL } = require('node:url');

const GUEST_PRELOAD = pathToFileURL(path.join(__dirname, 'guest.js')).toString();

function subscribe(channel, handler) {
  if (typeof handler !== 'function') return () => {};
  const listener = (event, payload) => {
    try {
      handler(payload);
    } catch (err) {
      console.error(`[preload] 处理 ${channel} 失败:`, err && err.message);
    }
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('fnos', {
  guestPreload: GUEST_PRELOAD,
  platform: process.platform,

  boot: () => invoke('app:boot'),
  version: () => invoke('app:version'),

  app: {
    openSettings: (payload) => invoke('app:open-settings', payload),
    openConnect: () => invoke('app:open-connect'),
  openUpdate: () => invoke('app:open-update'),
  openInstaller: (file) => invoke('app:open-installer', file),
  onUpdateProgress: (handler) => {
    const channel = 'update:progress';
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
    openDownloads: () => invoke('app:open-downloads'),
    openLive: () => invoke('app:open-live'),
    openExternal: (url) => invoke('app:open-external', url),
    openPath: (target) => invoke('app:open-path', target),
    openLogDir: () => invoke('app:open-log-dir'),
    logTail: (lines) => invoke('app:log-tail', lines),
    quit: () => invoke('app:quit'),
    restart: () => invoke('app:restart'),
    checkUpdate: (silent) => invoke('app:check-update', silent),
    downloadUpdate: (url, name) => invoke('update:download', url, name),
    openRelease: (url) => invoke('app:open-release', url),
    openUpdateFolder: (file) => invoke('update:open-folder', file),
    clearCache: () => invoke('app:clear-cache'),
    clearLogin: () => invoke('app:clear-login')
  },

  net: {
    diagnose: (payload) => invoke('net:diagnose', payload),
    openLocalNetwork: () => invoke('net:open-local-network'),
    /* 内网直连：扫描本机网段 / 绑定内网地址 / 复核已绑定身份 / 查看当前线路 */
    lanScan: (payload) => invoke('net:lan-scan', payload),
    lanBind: (payload) => invoke('net:lan-bind', payload),
    lanVerify: (payload) => invoke('net:lan-verify', payload),
    /* 自动探测绑定：登录后不必手动扫描，本网段只有一台飞牛时自动绑定 */
    lanAuto: (payload) => invoke('net:lan-auto', payload),
    /* 私网地址协议自适应：容器内页面统一走实测可用的协议（内网多为明文 http） */
    adaptProtocol: (payload) => invoke('net:local-adapt', payload),
    /* 容器应用（<容器hash>.<FN ID>.fnos.net）在内网是独立端口，加载前先换取内网地址 */
    resolveContainer: (payload) => invoke('net:container-resolve', payload),
    forgetContainer: (payload) => invoke('net:container-forget', payload),
    route: (id) => invoke('server:route', id)
  },

  trayMenu: {
    items: () => invoke('tray-menu:items'),
    ready: (payload) => invoke('tray-menu:ready', payload),
    action: (payload) => invoke('tray-menu:action', payload),
    close: () => invoke('tray-menu:close')
  },

  servers: {
    list: () => invoke('server:list'),
    add: (payload) => invoke('server:add', payload),
    update: (id, patch) => (patch === undefined
      ? invoke('server:update', id)
      : invoke('server:update', id, patch)),
    remove: (id) => invoke('server:remove', id),
    activate: (id) => invoke('server:activate', id),
    status: (id) => invoke('server:status', id)
  },

  vault: {
    status: () => invoke('vault:status'),
    get: (key) => invoke('vault:get', key),
    set: (key, value) => invoke('vault:set', key, value),
    active: () => invoke('vault:active'),
    clear: (key) => invoke('vault:clear', key)
  },

  settings: {
    get: () => invoke('settings:get'),
    patch: (patch) => invoke('settings:patch', patch),
    chooseDownloadDir: () => invoke('settings:choose-download-dir'),
    openDownloadDir: () => invoke('settings:open-download-dir'),
    getAutostart: () => invoke('settings:get-autostart'),
    setAutostart: (enabled) => invoke('settings:set-autostart', enabled),
    setKeepLogin: (enabled) => invoke('settings:set-keep-login', enabled)
  },

  window: {
    minimize: () => invoke('window:minimize'),
    toggleMaximize: () => invoke('window:toggle-maximize-state'),
    close: () => invoke('window:close'),
    state: () => invoke('window:state')
  },

  tabs: {
    register: (payload) => invoke('tab:register', payload),
    unregister: (webContentsId) => invoke('tab:unregister', webContentsId),
    open: (payload) => invoke('tab:open', payload),
    menu: (payload) => invoke('tab:menu', payload)
  },

  session: {
    save: (list) => invoke('session:save', list),
    read: () => invoke('session:read')
  },

  connect: {
    submit: (payload) => invoke('connect:submit', payload),
    preview: (payload) => invoke('connect:preview', payload)
  },

  downloads: {
    list: () => invoke('downloads:list'),
    control: (id, action) => invoke('downloads:control', id, action),
    pauseAll: () => invoke('downloads:pause-all'),
    open: (id) => invoke('downloads:open', id),
    folder: (id) => invoke('downloads:folder', id),
    retry: (id) => invoke('downloads:retry', id),
    remove: (id) => invoke('downloads:remove', id),
    clear: () => invoke('downloads:clear'),
    chooseDir: () => invoke('downloads:choose-dir')
  },

  media: {
    list: () => invoke('media:list'),
    clear: () => invoke('media:clear')
  },

  mpv: {
    status: () => invoke('mpv:status'),
    info: () => invoke('mpv:info'),
    rescan: () => invoke('mpv:rescan'),
    helper: () => invoke('mpv:helper'),
    pick: () => invoke('mpv:pick'),
    play: (payload) => invoke('mpv:play', payload),
    playMedia: (id) => invoke('mpv:play-media', id),
    embed: (payload) => invoke('mpv:embed', payload),
    embedMedia: (payload) => invoke('mpv:embed-media', payload),
    embedRect: (rect, viewOffset) => invoke('mpv:embed-rect', rect, viewOffset),
    embedControl: (action, value) => invoke('mpv:embed-control', action, value),
    embedTitle: (title) => invoke('mpv:embed-title', title),
    embedClose: () => invoke('mpv:embed-close'),
    holdGuest: (guestId, hold) => invoke('mpv:hold-guest', guestId, !!hold)
  },

  live: {
    state: () => invoke('live:state'),
    addSource: (payload) => invoke('live:add-source', payload),
    removeSource: (id) => invoke('live:remove-source', id),
    load: (sourceId) => invoke('live:load', sourceId),
    favorite: (channel) => invoke('live:favorite', channel),
    epg: (url) => invoke('live:epg', url),
    saveRecording: (name, base64) => invoke('live:save-recording', name, base64),
    playMpv: (channel) => invoke('live:play-mpv', channel),
    probeLines: (baseUrl) => invoke('live:probe-lines', baseUrl),
    clearLineCache: (baseUrl) => invoke('live:clear-line-cache', baseUrl),
    setLine: (line) => invoke('live:set-line', line),
    catchup: (payload) => invoke('live:catchup', payload)
  },

  skin: {
    list: () => invoke('skin:list'),
    apply: (id) => invoke('skin:apply', id),
    importPack: () => invoke('skin:import'),
    exportPack: (id) => invoke('skin:export', id),
    remove: (id) => invoke('skin:remove', id)
  },

  lock: {
    status: () => invoke('lock:status'),
    setPassword: (password) => invoke('lock:set-password', password),
    changePassword: (oldPassword, newPassword) => invoke('lock:change-password', oldPassword, newPassword),
    clearPassword: (password) => invoke('lock:clear-password', password),
    enable: (options) => invoke('lock:enable', options),
    verify: (password) => invoke('lock:verify', password),
    unlock: (password) => invoke('lock:unlock', password),
    lock: () => invoke('lock:lock'),
    bossToggle: () => invoke('lock:boss-toggle')
  },

  shortcuts: {
    list: () => invoke('shortcut:list'),
    validate: (accelerator) => invoke('shortcut:validate', accelerator),
    update: (id, accelerator) => invoke('shortcut:update', id, accelerator),
    reset: () => invoke('shortcut:reset')
  },

  logs: {
    files: () => invoke('log:list-files'),
    read: (name, options) => invoke('log:read', name, options),
    open: () => invoke('app:open-logs'),
    dir: () => invoke('app:open-log-dir'),
    tail: (lines) => invoke('app:log-tail', lines)
  },

  apps: {
    list: () => invoke('apps:list'),
    record: (payload) => invoke('apps:record', payload),
    saveIcon: (appId, dataUrl) => invoke('apps:save-icon', appId, dataUrl),
    /* 3.7.0 BUG-STO-8：图标按需单取，避免 list 一次性搬运全部 base64 */
    icon: (appId) => invoke('apps:icon', appId),
    pickIcon: (appId) => invoke('apps:pick-icon', appId),
    remove: (appId) => invoke('apps:remove', appId),
    open: () => invoke('apps:open'),
    launch: (payload) => invoke('apps:launch', payload)
  },

  titlebar: {
    apply: (mode) => invoke('app:apply-titlebar', mode)
  },

  applink: {
    info: () => invoke('applink:info'),
    pickDir: () => invoke('applink:pick-dir'),
    create: (payload) => invoke('applink:create', payload)
  },

  on: subscribe
});
