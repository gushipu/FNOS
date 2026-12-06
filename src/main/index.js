'use strict';

const { app, Menu, nativeTheme, shell, session } = require('electron');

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

/* 主进程兜底：未捕获异常与未处理的 Promise 拒绝必须留下日志并继续运行，
   否则一处小疏漏会让整个应用静默退出，用户看不到任何原因。 */
process.on('uncaughtException', (err) => {
  try { logger.error('未捕获异常', (err && (err.stack || err.message)) || String(err)); } catch (e) { /* ignore */ }
});
process.on('unhandledRejection', (reason) => {
  try {
    logger.error('未处理的 Promise 拒绝', (reason && (reason.stack || reason.message)) || String(reason));
  } catch (e) { /* ignore */ }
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
  const trustedOrigin = (value) => {
    const origin = String(value || '');
    return !origin || /^(https?|file):/i.test(origin);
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
  });

  app.on('window-all-closed', () => {
    if (process.platform === 'darwin') return;
    windows.markQuitting();
    app.quit();
  });
}
