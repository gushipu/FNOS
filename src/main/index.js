'use strict';

const { app, Menu, nativeTheme, shell, session, dialog } = require('electron');

const gpu = require('./gpu');
const logger = require('./logger').create('app');

/* GPU 兼容模式必须在 ready 之前生效 */
gpu.apply(app);

const store = require('./store');
const windows = require('./windows');
const tabs = require('./tabs');
const downloads = require('./downloads');
const media = require('./media');
const menu = require('./menu');
const ipc = require('./ipc');
const lock = require('./lock');
const shortcuts = require('./shortcuts');
const desktopShortcut = require('./desktopshortcut');
const applink = require('./applink');
const headers = require('./headers');
const update = require('./update');
const mpv = require('./mpv');

app.setAppUserModelId('com.gushipu.fnos');

/* 3.7.0 BUG-IPC-5：未捕获异常后不能只写一行日志就继续跑。
   此时 store 里可能残留半写状态，窗口与 webRequest 回调也可能处于不一致状态，
   继续运行会把这些脏数据一路写进配置文件。策略：
   ① 首次致命异常：立即把内存状态同步落盘一次，并提示用户可以重启；
   ② 同一进程内再次出现致命异常：先落盘，再主动退出，不再带脏状态继续运行。 */
const FATAL_LIMIT = 1;
let fatalCount = 0;

function persistBeforeExit(tag) {
  try {
    store.flushPersist();
    return true;
  } catch (err) {
    try { logger.error('异常兜底落盘失败', tag + ': ' + ((err && err.message) || err)); } catch (e) { /* ignore */ }
    return false;
  }
}

function handleFatal(kind, payload) {
  fatalCount += 1;
  const detail = (payload && (payload.stack || payload.message)) || String(payload);
  try { logger.error(kind, detail); } catch (e) { /* ignore */ }
  persistBeforeExit(kind);
  if (fatalCount > FATAL_LIMIT) {
    try { logger.error('致命异常重复出现，落盘后退出', { count: fatalCount }); } catch (e) { /* ignore */ }
    try { app.exit(1); } catch (e) { /* ignore */ }
    return;
  }
  if (!app.isReady()) return;
  try {
    dialog.showMessageBox({
      type: 'error',
      title: '程序遇到异常',
      message: '程序刚遇到一个未预期的异常，当前配置已保存。',
      detail: '如果界面表现异常，建议重启应用。\n\n' + detail.slice(0, 600),
      buttons: ['继续使用', '重启应用'],
      defaultId: 0,
      cancelId: 0
    }).then((res) => {
      if (!res || res.response !== 1) return;
      persistBeforeExit('restart');
      try { app.relaunch(); } catch (e) { /* ignore */ }
      try { app.exit(0); } catch (e) { /* ignore */ }
    }).catch(() => { /* 弹窗失败不影响主流程 */ });
  } catch (err) { /* 无法弹窗时至少已有日志与落盘 */ }
}

process.on('uncaughtException', (err) => {
  handleFatal('未捕获异常', err);
});
process.on('unhandledRejection', (reason) => {
  /* Promise 拒绝多数是局部疏漏，先落盘并记录，不直接触发退出 */
  try {
    logger.error('未处理的 Promise 拒绝', (reason && (reason.stack || reason.message)) || String(reason));
  } catch (e) { /* ignore */ }
  persistBeforeExit('unhandledRejection');
});

const singleInstance = app.requestSingleInstanceLock();
let pendingLink = applink.parseArgv(process.argv);

function focusMain() {
  const win = windows.getMain() || windows.getConnect();
  if (!win) return null;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  return win;
}

function sendToMain(channel, payload) {
  const win = windows.getMain();
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function openAppLink(link) {
  if (!link || link.type !== 'app') return false;
  const servers = store.listServers();
  const server = link.server ? store.findServer(link.server) || servers.find((item) => item.name === link.server) : null;
  if (server && server.id !== (store.activeServer() || {}).id) {
    store.setActiveServer(server.id);
  }
  const target = server || store.activeServer() || servers[0];
  if (!target) return false;
  const base = (target.url || '').replace(/\/+$/, '');
  if (!base) return false;
  const url = base + (link.path || '/v');
  const win = windows.getMain() || windows.createPrimary();
  if (!win || win.isDestroyed()) return false;
  const fire = () => setTimeout(() => sendToMain('applink:open', { url, name: link.name || '' }), 600);
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', fire);
  else fire();
  return true;
}

if (!singleInstance) {
  app.quit();
} else {
  app.on('second-instance', (event, argv) => {
    focusMain();
    const link = applink.parseArgv(argv);
    if (link && link.type === 'app') openAppLink(link);
  });

  app.on('open-url', (event, url) => {
    event.preventDefault();
    const link = applink.parseArgv([url]);
    if (link && link.type === 'app') openAppLink(link);
  });

  /* P2-4 权限收敛：网页权限默认拒绝，只放行不影响隐私的基础能力，并统一留痕 */
  const PERMISSION_ALLOW = new Set([
    'clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'pointerLock',
    'media', 'speaker-selection', 'storage-access', 'top-level-storage-access', 'background-sync'
  ]);
  const guardedSessions = new WeakSet();
  /* 3.7.0 BUG-SEC-5：原实现把所有 http(s)/file 来源都当可信，等于给访客页里任意
     第三方站点开放剪贴板读取与摄像头麦克风。现在只认「已记录的服务器」和「应用自带页面」 */
  const urlOrigin = (raw) => {
    try {
      const parsed = new URL(String(raw || ''));
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin;
      return '';
    } catch (err) {
      return '';
    }
  };
  const isServerOrigin = (raw) => {
    const origin = urlOrigin(raw);
    if (!origin) return false;
    try {
      return store.listServers().some((server) => {
        return [server && server.url, server && server.lanUrl, server && server.activeUrl]
          .some((candidate) => urlOrigin(candidate) === origin);
      });
    } catch (err) {
      return false;
    }
  };
  const isAppPage = (raw) => {
    const value = String(raw || '');
    if (!/^file:/i.test(value)) return false;
    try {
      const file = require('node:url').fileURLToPath(value);
      const root = app.getAppPath();
      return file === root || file.startsWith(root + require('node:path').sep);
    } catch (err) {
      return false;
    }
  };
  const trustedOrigin = (value) => {
    const origin = String(value || '');
    /* 没有 origin 的情况（主进程发起 / about:blank 初始帧）保持原有放行语义 */
    if (!origin) return true;
    if (isAppPage(origin)) return true;
    if (isServerOrigin(origin)) return true;
    return false;
  };
  const guardSessionPermissions = (ses) => {
    if (!ses || guardedSessions.has(ses)) return;
    guardedSessions.add(ses);
    try {
      ses.setPermissionRequestHandler((contents, permission, callback) => {
        const origin = (contents && contents.getURL && contents.getURL()) || '';
        const allow = trustedOrigin(origin) && PERMISSION_ALLOW.has(permission);
        if (!allow) logger.warn('拒绝网页权限申请', { permission, origin });
        callback(allow);
      });
      ses.setPermissionCheckHandler((contents, permission, requestingOrigin) => {
        const origin = (contents && contents.getURL && contents.getURL()) || requestingOrigin;
        return trustedOrigin(origin) && PERMISSION_ALLOW.has(permission);
      });
    } catch (err) {
      logger.warn('权限处理器挂载失败', err && err.message);
    }
  };

  app.on('web-contents-created', (event, contents) => {
    tabs.attachContents(contents);
    /* P1-7 所有承载页 session 统一挂载请求头收敛（与 media.js 的 onHeadersReceived 分工不同） */
    headers.attachContents(contents);
    guardSessionPermissions(contents.session);
    if (contents.getType() !== 'webview') {
      contents.setWindowOpenHandler(({ url }) => {
        if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
        return { action: 'deny' };
      });
    }
  });

  app.whenReady().then(() => {
    store.init();
    logger.info('应用启动', { version: app.getVersion(), platform: process.platform, gpuCompat: gpu.rawEnabled() });
    nativeTheme.themeSource = store.getSettings().theme || 'system';

    if (process.platform === 'darwin') {
      Menu.setApplicationMenu(menu.buildAppMenu());
      // Dock 栏不驻留图标，只保留菜单栏图标；窗口仍可正常显示与聚焦
      app.dock.hide();
    } else {
      Menu.setApplicationMenu(null);
    }

    ipc.register();
    headers.attach(session.defaultSession);
    guardSessionPermissions(session.defaultSession);
    // 内置 MPV：拉起本地助手服务（字幕选择/画中画），失败不阻塞启动
    Promise.resolve().then(() => mpv.startHelper()).catch(() => {});
    downloads.attachAll();
    windows.bindLockHooks();
    windows.ensureTray();
    // 覆盖安装后修正桌面快捷方式：去重（已有则不再建）、覆盖公共桌面、同步图标
    try {
      const shortcut = desktopShortcut.ensureDesktopShortcut();
      if (shortcut && shortcut.ok) {
        console.log('[desktop-shortcut]', JSON.stringify({
          icon: shortcut.iconPath,
          user: shortcut.user,
          publicDesktop: shortcut.public,
          actions: shortcut.actions,
          duplicates: shortcut.duplicates
        }));
      }
    } catch (err) {
      console.warn('[desktop-shortcut] failed', err && err.message);
    }

    media.setListener((row) => sendToMain('media:sniffed', row));

    shortcuts.bind({
      newTab: () => sendToMain('shortcut:run', { action: 'newTab' }),
      closeTab: () => sendToMain('shortcut:run', { action: 'closeTab' }),
      reload: () => sendToMain('shortcut:run', { action: 'reload' }),
      reopenTab: () => sendToMain('shortcut:run', { action: 'reopenTab' }),
      downloads: () => windows.createDownloads(windows.getMain()),
      live: () => windows.createLive(windows.getMain()),
      lock: () => lock.lock('shortcut'),
      boss: () => lock.bossToggle()
    });
    shortcuts.apply();
    lock.restartIdleWatch();

    const server = store.activeServer();
    if (server) {
      ipc.ensureSession(store.partitionOf(server.id));
      const win = windows.createMain();
      if (store.getSettings().lockEnabled && store.getSettings().lockOnStart) {
        win.webContents.once('did-finish-load', () => lock.lock('startup'));
      }
    } else {
      windows.createConnect();
    }

    if (pendingLink && pendingLink.type === 'app') {
      const link = pendingLink;
      pendingLink = null;
      setTimeout(() => openAppLink(link), 400);
    }

    /* 上一个版本用过的安装包，新版本启动即清掉 */
  try { update.cleanupInstallerPackages(); } catch (err) { /* 忽略 */ }

  update.scheduleAutoCheck(9000);
  });

  app.on('activate', () => {
    if (windows.getMain() || windows.getConnect()) return;
    windows.createPrimary();
  });

  app.on('before-quit', () => {
    windows.markQuitting();
    try { shortcuts.dispose(); } catch (err) { /* ignore */ }
    /* 配置写盘是合并写入的，退出前必须同步落盘，否则最后一次改动会丢 */
    try { store.flushPersist(); } catch (err) { /* ignore */ }
  });

  app.on('will-quit', () => {
    try { shortcuts.dispose(); } catch (err) { /* ignore */ }
    try { store.flushPersist(); } catch (err) { /* ignore */ }
    /* 3.7.0 BUG-IPC-8：被托盘/老板键隐藏、或关闭到托盘的窗口不会自己走关闭流程，
       它们仍持有渲染进程和 webRequest 回调，进程因此可能迟迟退不掉。这里显式销毁。 */
    try { windows.destroyAllWindows(); } catch (err) { /* ignore */ }
  });

  app.on('window-all-closed', () => {
    if (process.platform === 'darwin') return;
    windows.markQuitting();
    app.quit();
  });
}
