'use strict';

const path = require('node:path');
const { app, BrowserWindow, Tray, Menu, nativeImage, screen, shell, nativeTheme, dialog } = require('electron');
const store = require('./store');
const tabs = require('./tabs');
const lock = require('./lock');
const log = require('./logger').create('windows');

const RENDERER_DIR = path.join(__dirname, '..', 'renderer');
const PRELOAD_DIR = path.join(__dirname, '..', 'preload');
const ASSETS_DIR = path.join(__dirname, '..', '..', 'assets');

let mainWin = null;
let connectWin = null;
let settingsWin = null;
let downloadsWin = null;
let updateWin = null;
let liveWin = null;
let logsWin = null;
let appsWin = null;
let tray = null;
let quitting = false;
let stateTimer = null;

function markQuitting() {
  quitting = true;
}

function isQuitting() {
  return quitting;
}

function iconPath() {
  return path.join(ASSETS_DIR, 'icon.png');
}

function allWindows() {
  return BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed());
}

/* 3.7.0 BUG-IPC-8：退出时被隐藏（托盘 / 关闭到托盘 / 老板键）的窗口不会被 close 流程带走，
   它们仍持有渲染进程与 webRequest 回调，进程因此可能迟迟退不掉。这里显式销毁。 */
function destroyAllWindows() {
  let count = 0;
  for (const win of allWindows()) {
    try {
      win.destroy();
      count += 1;
    } catch (err) { /* 已销毁或正在销毁，忽略 */ }
  }
  mainWin = null;
  connectWin = null;
  settingsWin = null;
  downloadsWin = null;
  updateWin = null;
  liveWin = null;
  logsWin = null;
  appsWin = null;
  return count;
}

function basePrefs(extra) {
  return Object.assign({
    preload: path.join(PRELOAD_DIR, 'shell.js'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: false,
    spellcheck: false
  }, extra || {});
}

/* 3.7.0 BUG-IPC-6：窗口尺寸必须收敛到显示器工作区。
   原实现只对宽高做下限保护，保存值被改坏（超大、负数、NaN）时会原样交给 BrowserWindow，
   开出一个比屏幕还大的窗口，用户既看不到标题栏也无法拖回来。 */
function safeBounds(saved) {
  const source = saved || {};
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay() || { workArea: { x: 0, y: 0, width: 1280, height: 800 } };
  const hasPoint = Number.isFinite(source.x) && Number.isFinite(source.y);
  const target = hasPoint
    ? displays.find((display) => {
      const area = display.workArea;
      return source.x >= area.x - 40 && source.y >= area.y - 40
        && source.x < area.x + area.width - 80 && source.y < area.y + area.height - 80;
    })
    : null;
  const workArea = (target || primary).workArea;
  const width = Math.min(Math.max(960, Math.round(Number(source.width) || 1360)), Math.max(960, workArea.width));
  const height = Math.min(Math.max(600, Math.round(Number(source.height) || 860)), Math.max(600, workArea.height));
  const result = { width, height };
  if (target) {
    result.x = source.x;
    result.y = source.y;
  }
  return result;
}

/* 3.7.0 BUG-IPC-1：普通窗口同样需要崩溃与加载失败兜底。
   原实现只在主窗口上挂了业务逻辑，设置/下载/直播这些窗口的渲染进程挂掉后
   只会留下一个白屏窗口：不提示、不自愈、也退不出去。这里统一挂载：
   渲染进程异常 → 提示用户后重载；主框架加载失败 → 自动重试有限次数；
   连续失败超过阈值则只提示关闭，避免无限重载把 CPU 打满。 */
const GUARD_RETRY_LIMIT = 2;

function guardWindow(win, label) {
  if (!win || win.isDestroyed()) return win;
  const tag = label || 'window';
  let crashCount = 0;
  let failCount = 0;

  const askReload = (title, message, detail) => {
    if (win.isDestroyed()) return;
    try {
      dialog.showMessageBox(win, {
        type: 'warning',
        title,
        message,
        detail: detail || '',
        buttons: ['重新加载', '关闭窗口'],
        defaultId: 0,
        cancelId: 1
      }).then((res) => {
        if (win.isDestroyed()) return;
        if (res && res.response === 0) win.reload();
        else win.close();
      }).catch(() => { /* 用户直接关掉弹窗时保持现状 */ });
    } catch (err) { /* 无法弹窗时至少有日志 */ }
  };

  try {
    win.webContents.on('render-process-gone', (event, details) => {
      crashCount += 1;
      const reason = (details && details.reason) || 'unknown';
      log.error('渲染进程异常退出', { window: tag, reason, crashCount });
      if (win.isDestroyed()) return;
      if (crashCount > GUARD_RETRY_LIMIT) {
        try {
          dialog.showMessageBox(win, {
            type: 'error',
            title: '界面已停止运行',
            message: '该窗口界面连续异常退出，已停止自动重载。',
            detail: '原因：' + reason + '\n关闭该窗口后重新打开即可恢复。',
            buttons: ['关闭窗口']
          }).then(() => {
            if (!win.isDestroyed()) win.close();
          }).catch(() => { /* ignore */ });
        } catch (err) { /* ignore */ }
        return;
      }
      askReload('界面异常', '该窗口界面刚刚异常退出，是否重新加载？', '原因：' + reason);
    });
    win.webContents.on('did-fail-load', (event, code, desc, url, isMainFrame) => {
      /* -3 = ERR_ABORTED：用户或页面主动中止，属于正常流程 */
      if (!isMainFrame || code === -3) return;
      failCount += 1;
      log.error('页面加载失败', { window: tag, code, desc, url, failCount });
      if (win.isDestroyed()) return;
      if (failCount > GUARD_RETRY_LIMIT) {
        askReload('页面无法加载', '页面多次加载失败，是否重新加载？', (desc || '') + ' (' + code + ')');
        return;
      }
      setTimeout(() => {
        if (win.isDestroyed()) return;
        try { win.reload(); } catch (err) { /* ignore */ }
      }, 1500);
    });
  } catch (err) {
    log.warn('窗口兜底挂载失败', err && err.message);
  }
  return win;
}

function scheduleStateSave() {
  clearTimeout(stateTimer);
  stateTimer = setTimeout(() => {
    if (!mainWin || mainWin.isDestroyed()) return;
    if (mainWin.isMinimized() || mainWin.isFullScreen()) return;
    const bounds = mainWin.isMaximized() ? mainWin.getNormalBounds() : mainWin.getBounds();
    store.saveWindowState({ ...bounds, maximized: mainWin.isMaximized() });
  }, 400);
}

function broadcastWindowState() {
  if (!mainWin || mainWin.isDestroyed()) return;
  mainWin.webContents.send('window:state', {
    maximized: mainWin.isMaximized(),
    fullscreen: mainWin.isFullScreen()
  });
}

function appearanceOptions() {
  const settings = store.getSettings();
  const opts = {};
  /* 文字清晰度优先：Windows 窗口级 acrylic 会让整个窗口内容走透明合成，
     Chromium 因此在全窗关闭 ClearType 次像素抗锯齿，标签栏菜单这类小字号
     文字会明显发虚。毛玻璃观感改由渲染层 backdrop-filter 承担，主窗改用
     不透明底色，保证文字走 ClearType 渲染。 */
  if (settings.roundedCorners === false && process.platform === 'win32') {
    opts.roundedCorners = false;
  }
  return opts;
}

function createMain() {
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.show();
    mainWin.focus();
    return mainWin;
  }
  const isMac = process.platform === 'darwin';
  const saved = store.get().window || {};
  const bounds = safeBounds(saved);
  const appearance = appearanceOptions();

  mainWin = new BrowserWindow(Object.assign({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: '飞牛 NAS',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14171c' : '#f4f5f7',
    icon: iconPath(),
    frame: isMac,
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    trafficLightPosition: isMac ? { x: 18, y: 20 } : undefined,
    autoHideMenuBar: true,
    webPreferences: basePrefs({ webviewTag: true, backgroundThrottling: false })
  }, appearance));

  tabs.setMainWindow(mainWin);
  const win = mainWin;
  guardWindow(win, 'main');
  win.loadFile(path.join(RENDERER_DIR, 'shell.html'));

  /* 3.7.0 BUG-IPC-2：回调里只用本窗口的局部引用，不再读模块级 mainWin。
     主窗口关闭后重建、或连接窗口先登场再建主窗口时，mainWin 可能已指向别的实例，
     maximize()/show() 就会打到错误的窗口上。 */
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    if (saved.maximized) win.maximize();
    win.show();
    /* 主窗口一旦登场就收起连接窗口：避免任何入口（托盘单击、托盘菜单、快捷方式）把「连接界面 + 主界面」同时留在屏幕上 */
    const pending = getConnect();
    if (pending && !pending.isDestroyed()) {
      try { pending.close(); } catch (err) { /* 忽略：连接窗口已在关闭中 */ }
    }
  });

  ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen'].forEach((event) => {
    mainWin.on(event, broadcastWindowState);
  });
  ['resize', 'move', 'maximize', 'unmaximize'].forEach((event) => {
    mainWin.on(event, scheduleStateSave);
  });

  mainWin.on('close', (event) => {
    if (quitting) {
      store.saveWindowState({
        ...(mainWin.isMaximized() ? mainWin.getNormalBounds() : mainWin.getBounds()),
        maximized: mainWin.isMaximized()
      });
      return;
    }
    const action = store.getSettings().closeAction;
    if (action === 'tray' || action === 'minimize') {
      event.preventDefault();
      mainWin.hide();
      ensureTray();
      return;
    }
    store.saveWindowState({
      ...(mainWin.isMaximized() ? mainWin.getNormalBounds() : mainWin.getBounds()),
      maximized: mainWin.isMaximized()
    });
  });

  mainWin.on('closed', () => {
    mainWin = null;
  });

  mainWin.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    /* 挂载前必须校验：来源只允许 http(s)，preload 只允许内置 guest.js，否则直接拒绝挂载 */
    const src = String((params && params.src) || '');
    const rawPreload = String(webPreferences.preload || '');
    const norm = (value) => path.resolve(value).replace(/\\/g, '/').toLowerCase();
    /* 没带 preload 的 webview 允许挂载（只是拿不到 guest 能力）；带了就必须是内置 guest.js */
    let preloadOk = true;
    if (rawPreload) {
      try {
        const asPath = decodeURIComponent(rawPreload.replace(/^file:\/{1,3}/i, ''));
        preloadOk = norm(asPath) === norm(path.join(PRELOAD_DIR, 'guest.js'));
      } catch (err) {
        preloadOk = false;
      }
    }
    if (!preloadOk || (src && !/^https?:\/\//i.test(src))) {
      event.preventDefault();
      return;
    }
    webPreferences.contextIsolation = true;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.sandbox = false;
    webPreferences.webSecurity = true;
    webPreferences.allowRunningInsecureContent = false;
    webPreferences.experimentalFeatures = false;
  });

  return mainWin;
}

function createConnect(parent) {
  if (connectWin && !connectWin.isDestroyed()) {
    connectWin.show();
    connectWin.focus();
    return connectWin;
  }
  const isMacFrame = process.platform === 'darwin';
  connectWin = new BrowserWindow({
    width: 660,
    height: 660,
    minWidth: 620,
    minHeight: 580,
    show: false,
    resizable: true,
    minimizable: false,
    maximizable: false,
    title: '连接飞牛 NAS',
    frame: isMacFrame,
    titleBarStyle: isMacFrame ? 'hiddenInset' : 'default',
    trafficLightPosition: isMacFrame ? { x: 18, y: 20 } : undefined,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14171c' : '#f4f5f7',
    icon: iconPath(),
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    webPreferences: basePrefs()
  });
  guardWindow(connectWin, 'connect');
  connectWin.loadFile(path.join(RENDERER_DIR, 'connect.html'));
  connectWin.once('ready-to-show', () => {
    connectWin.show();
    /* 连接界面登场时收起无父子关系的主界面：保证屏幕上只保留一个顶层界面 */
    const main = getMain();
    if (main && !main.isDestroyed() && main.isVisible()) {
      const parent = connectWin.getParentWindow ? connectWin.getParentWindow() : null;
      /* 有父窗口说明是用户主动从某个界面点开的（例如主界面的「添加设备」），属于有意叠加，不处理 */
      if (!parent || parent.isDestroyed()) {
        try { main.hide(); } catch (err) { /* 忽略：主窗口已在隐藏中 */ }
      }
    }
  });
  connectWin.on('closed', () => {
    connectWin = null;
    if (!mainWin && !quitting) {
      app.quit();
    }
  });
  return connectWin;
}

/* 唤起/启动统一入口：有在用设备走主窗口，没有设备走连接窗口。
   收敛入口后，托盘单击、托盘菜单等位置不会在「尚未配置设备」时凭空多开一个空白主界面，
   从根上消除「连接界面 + 主界面」两个顶层窗口并存的情况 */
function createPrimary() {
  let server = null;
  try { server = store.activeServer(); } catch (err) { server = null; }
  if (!server) return createConnect();
  return createMain();
}

/* 让已打开的设置窗口切到指定面板；autoCheck 时顺带触发一次检查更新 */
function focusSettingsPanel(win, panel, autoCheck) {
  if (!win || win.isDestroyed() || !panel) return;
  const run = () => {
    const script = `window.showSettingsPanel && window.showSettingsPanel(${JSON.stringify(panel)}, ${autoCheck ? 'true' : 'false'})`;
    try {
      const result = win.webContents.executeJavaScript(script, true);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (err) { /* ignore */ }
  };
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', run);
  else run();
}

function createSettings(parent, panel, autoCheck) {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show();
    settingsWin.focus();
    focusSettingsPanel(settingsWin, panel, autoCheck);
    return settingsWin;
  }
  const isMacFrame = process.platform === 'darwin';
  settingsWin = new BrowserWindow({
    width: 880,
    height: 760,
    minWidth: 760,
    minHeight: 600,
    show: false,
    title: '设置',
    frame: isMacFrame,
    titleBarStyle: isMacFrame ? 'hiddenInset' : 'default',
    trafficLightPosition: isMacFrame ? { x: 18, y: 20 } : undefined,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14171c' : '#f4f5f7',
    icon: iconPath(),
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    autoHideMenuBar: true,
    webPreferences: basePrefs()
  });
  guardWindow(settingsWin, 'settings');
  if (panel) settingsWin.loadFile(path.join(RENDERER_DIR, 'settings.html'), { hash: panel });
  else settingsWin.loadFile(path.join(RENDERER_DIR, 'settings.html'));
  focusSettingsPanel(settingsWin, panel, autoCheck);
  settingsWin.once('ready-to-show', () => settingsWin.show());
  settingsWin.on('closed', () => {
    settingsWin = null;
  });
  return settingsWin;
}

function createUpdate(parent) {
  if (updateWin && !updateWin.isDestroyed()) {
    updateWin.show();
    updateWin.focus();
    return updateWin;
  }
  const isMacFrame = process.platform === 'darwin';
  updateWin = new BrowserWindow({
    width: 640,
    height: 620,
    minWidth: 560,
    minHeight: 520,
    show: false,
    resizable: true,
    minimizable: true,
    maximizable: false,
    title: '软件更新',
    frame: isMacFrame,
    titleBarStyle: isMacFrame ? 'hiddenInset' : 'default',
    trafficLightPosition: isMacFrame ? { x: 18, y: 20 } : undefined,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14171c' : '#f4f5f7',
    icon: iconPath(),
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    autoHideMenuBar: true,
    webPreferences: basePrefs()
  });
  guardWindow(updateWin, 'update');
  updateWin.loadFile(path.join(RENDERER_DIR, 'update.html'));
  updateWin.once('ready-to-show', () => updateWin.show());
  updateWin.on('closed', () => {
    updateWin = null;
  });
  return updateWin;
}

function getUpdate() {
  return updateWin && !updateWin.isDestroyed() ? updateWin : null;
}

function createDownloads(parent) {
  if (downloadsWin && !downloadsWin.isDestroyed()) {
    downloadsWin.show();
    downloadsWin.focus();
    return downloadsWin;
  }
  downloadsWin = new BrowserWindow({
    width: 820,
    height: 600,
    minWidth: 680,
    minHeight: 460,
    show: false,
    title: '下载中心',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14171c' : '#f4f5f7',
    icon: iconPath(),
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    autoHideMenuBar: true,
    webPreferences: basePrefs()
  });
  guardWindow(downloadsWin, 'downloads');
  downloadsWin.loadFile(path.join(RENDERER_DIR, 'downloads.html'));
  downloadsWin.once('ready-to-show', () => downloadsWin.show());
  downloadsWin.on('closed', () => {
    downloadsWin = null;
  });
  return downloadsWin;
}

function createLive(parent) {
  if (liveWin && !liveWin.isDestroyed()) {
    liveWin.show();
    liveWin.focus();
    return liveWin;
  }
  liveWin = new BrowserWindow({
    width: 1120,
    height: 720,
    minWidth: 860,
    minHeight: 540,
    show: false,
    title: '电视直播',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14171c' : '#f4f5f7',
    icon: iconPath(),
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    autoHideMenuBar: true,
    webPreferences: basePrefs({ backgroundThrottling: false })
  });
  guardWindow(liveWin, 'live');
  liveWin.loadFile(path.join(RENDERER_DIR, 'live.html'));
  liveWin.once('ready-to-show', () => liveWin.show());
  liveWin.on('closed', () => {
    liveWin = null;
  });
  return liveWin;
}

function createLogs(parent) {
  if (logsWin && !logsWin.isDestroyed()) {
    logsWin.show();
    logsWin.focus();
    return logsWin;
  }
  logsWin = new BrowserWindow({
    width: 1040,
    height: 700,
    minWidth: 780,
    minHeight: 480,
    show: false,
    title: '日志查看器',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14171c' : '#f4f5f7',
    icon: iconPath(),
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    autoHideMenuBar: true,
    webPreferences: basePrefs({ backgroundThrottling: false })
  });
  guardWindow(logsWin, 'logs');
  logsWin.loadFile(path.join(RENDERER_DIR, 'logs.html'));
  logsWin.once('ready-to-show', () => logsWin.show());
  logsWin.on('closed', () => {
    logsWin = null;
  });
  return logsWin;
}

function createApps(parent) {
  if (appsWin && !appsWin.isDestroyed()) {
    appsWin.show();
    appsWin.focus();
    return appsWin;
  }
  appsWin = new BrowserWindow({
    width: 1040,
    height: 720,
    minWidth: 780,
    minHeight: 500,
    show: false,
    title: '应用中心',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14171c' : '#f4f5f7',
    icon: iconPath(),
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    autoHideMenuBar: true,
    webPreferences: basePrefs({ backgroundThrottling: false })
  });
  guardWindow(appsWin, 'apps');
  appsWin.loadFile(path.join(RENDERER_DIR, 'apps.html'));
  appsWin.once('ready-to-show', () => appsWin.show());
  appsWin.on('closed', () => {
    appsWin = null;
  });
  return appsWin;
}

/* ---------- 老板键：隐藏 / 恢复 ---------- */

function hideAll() {
  for (const win of allWindows()) {
    try { win.hide(); } catch (err) { /* ignore */ }
  }
}

function showAll() {
  const main = getMain();
  const connect = getConnect();
  /* 锁屏/隐藏期间窗口可能已被销毁：按当前是否已配置设备还原唯一顶层窗口，
     不再无条件新建主窗口（新安装尚未配置设备时会因此多出一个空白界面） */
  if (!main && !connect) {
    const seed = createPrimary();
    if (seed && !seed.isDestroyed()) {
      seed.show();
      seed.focus();
    }
    return;
  }
  for (const win of allWindows()) {
    try { win.show(); } catch (err) { /* ignore */ }
  }
  const front = main || connect;
  if (front && !front.isDestroyed()) {
    front.show();
    front.focus();
  }
}

function broadcastLock(locked) {
  for (const win of allWindows()) {
    try { win.webContents.send('lock:changed', { locked }); } catch (err) { /* ignore */ }
  }
}

function ensureTray() {
  if (tray) return tray;
  const image = nativeImage.createFromPath(iconPath());
  const scaled = image.isEmpty() ? image : image.resize({ width: 20, height: 20 });
  tray = new Tray(scaled);
  tray.setToolTip('飞牛 NAS');
  /* 托盘不用系统原生菜单，也不再借主窗口的菜单层：
     菜单放在独立的无边框透明窗口里，按托盘图标在屏幕上的真实位置定位；
     图标被折叠进任务栏溢出区（隐藏区域）时 getBounds 会返回无效值，此时退化为按鼠标位置定位，
     两种情况都能贴着图标弹出，不再依赖主窗口是否显示、也不再把主窗口强行拉到前面 */
  const openTrayMenu = () => {
    let bounds = null;
    try { bounds = tray.getBounds(); } catch (err) { bounds = null; }
    openTrayMenuWindow(bounds);
  };
  /* 左键点图标回到主窗口：先收起可能还开着的菜单，再从最小化状态还原并聚焦 */
  const showMainFromTray = () => {
    closeTrayMenu();
    const win = createPrimary();
    if (win.isMinimized && win.isMinimized()) win.restore();
    win.show();
    /* macOS 上 Dock 图标隐藏后应用不是前台应用，需要主动抢一次焦点，窗口才会出现在最前 */
    if (process.platform === 'darwin') app.focus({ steal: true });
    win.focus();
  };
  tray.on('click', showMainFromTray);
  tray.on('right-click', openTrayMenu);
  tray.on('double-click', showMainFromTray);
  return tray;
}

function refreshTray() {
  if (!tray) return;
  try { tray.destroy(); } catch (err) { /* ignore */ }
  tray = null;
  ensureTray();
}

/* ---------------- 托盘菜单弹层 ----------------
   独立无边框透明窗口承载菜单，位置按托盘图标的屏幕坐标计算。
   图标被折叠进任务栏溢出区时 tray.getBounds() 会返回全零/过期值，此时改用鼠标位置作为锚点，
   这样无论图标可见与否，菜单都会贴着图标（或点出溢出面板的那个图标）弹出。 */
const TRAY_MENU_WIDTH = 268;
let trayMenuWin = null;
let trayMenuAnchor = null;
let trayMenuReady = false;

function validAnchor(bounds) {
  return !!bounds && Number.isFinite(bounds.x) && Number.isFinite(bounds.y)
    && Number.isFinite(bounds.width) && Number.isFinite(bounds.height)
    && bounds.width > 0 && bounds.height > 0;
}

function openTrayMenuWindow(anchor) {
  closeTrayMenu();
  trayMenuAnchor = validAnchor(anchor) ? anchor : null;
  trayMenuReady = false;
  const win = new BrowserWindow({
    width: TRAY_MENU_WIDTH,
    height: 240,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    title: '飞牛 NAS 菜单',
    webPreferences: basePrefs()
  });
  trayMenuWin = win;
  try { win.setAlwaysOnTop(true, 'pop-up-menu'); } catch (err) { /* ignore */ }
  win.on('blur', () => {
    /* 只有仍是当前这一层菜单时才关闭：再次点托盘会先建新窗口，旧窗口的 blur 不能误关新菜单 */
    if (trayMenuReady && trayMenuWin === win) closeTrayMenu();
  });
  win.on('closed', () => {
    if (trayMenuWin === win) {
      trayMenuWin = null;
      trayMenuReady = false;
    }
  });
  win.loadFile(path.join(RENDERER_DIR, 'tray-menu.html'));
  return win;
}

function placeTrayMenu(contentHeight) {
  const win = trayMenuWin;
  if (!win || win.isDestroyed()) return;
  const height = Math.max(72, Math.min(Math.round(contentHeight || 240), 640));
  const anchor = trayMenuAnchor;
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(anchor ? { x: anchor.x, y: anchor.y } : cursor);
  const area = display.workArea;
  const centerX = anchor ? anchor.x + anchor.width / 2 : cursor.x;
  const iconTop = anchor ? anchor.y : cursor.y - 10;
  const iconBottom = anchor ? anchor.y + anchor.height : cursor.y + 10;
  const upward = (iconTop + iconBottom) / 2 > area.y + area.height / 2;
  let x = Math.round(centerX - TRAY_MENU_WIDTH / 2);
  let y = Math.round(upward ? iconTop - height - 8 : iconBottom + 8);
  x = Math.max(area.x + 4, Math.min(area.x + area.width - TRAY_MENU_WIDTH - 4, x));
  y = Math.max(area.y + 4, Math.min(area.y + area.height - height - 4, y));
  win.setBounds({ x, y, width: TRAY_MENU_WIDTH, height });
  try { win.setAlwaysOnTop(true, 'pop-up-menu'); } catch (err) { /* ignore */ }
  win.show();
  win.focus();
  trayMenuReady = true;
}

function closeTrayMenu() {
  const win = trayMenuWin;
  trayMenuWin = null;
  trayMenuReady = false;
  trayMenuAnchor = null;
  if (win && !win.isDestroyed()) {
    try { win.destroy(); } catch (err) { /* ignore */ }
  }
}

function isTrayMenu(win) {
  return !!trayMenuWin && win === trayMenuWin;
}

/* 其它窗口（主窗口、设置页等）拿到焦点时收起托盘菜单；
   托管这个判断是因为菜单窗口若抢不到焦点，就不会触发自身的 blur */
/* 3.7.0 BUG-IPC-7：模块级 app.on 必须去重。
   模块被重复加载（热重载、测试里清缓存重 require）时，同一个事件会叠加多份监听，
   每多一份就多一次 closeTrayMenu / 事件广播。用挂在 app 上的 Symbol 标记保证只挂一次。 */
const FOCUS_HOOK_FLAG = Symbol.for('fnos.windows.focusHook');
if (!app[FOCUS_HOOK_FLAG]) {
  app[FOCUS_HOOK_FLAG] = true;
  app.on('browser-window-focus', (event, win) => {
    if (trayMenuReady && trayMenuWin && win !== trayMenuWin) closeTrayMenu();
  });
}

function getMain() {
  return mainWin && !mainWin.isDestroyed() ? mainWin : null;
}

function getConnect() {
  return connectWin && !connectWin.isDestroyed() ? connectWin : null;
}

function getSettings() {
  return settingsWin && !settingsWin.isDestroyed() ? settingsWin : null;
}

function getDownloads() {
  return downloadsWin && !downloadsWin.isDestroyed() ? downloadsWin : null;
}

function getLive() {
  return liveWin && !liveWin.isDestroyed() ? liveWin : null;
}

function bindLockHooks() {
  lock.setHooks({
    hideAll,
    showAll,
    broadcast: (payload) => {
      for (const win of allWindows()) {
        try { win.webContents.send('lock:state', payload); } catch (err) { /* ignore */ }
      }
      refreshTray();
    },
    onLockChange: broadcastLock
  });
}

module.exports = {
  createMain, createConnect, createPrimary, createSettings, createDownloads, createUpdate, createLive,
  createLogs, createApps,
  ensureTray, refreshTray, bindLockHooks, hideAll, showAll,
  openTrayMenuWindow, placeTrayMenu, closeTrayMenu, isTrayMenu,
  allWindows, destroyAllWindows, getMain, getConnect, getSettings, getDownloads, getUpdate, getLive,
  getLogs: () => logsWin, getApps: () => appsWin,
  markQuitting, isQuitting, iconPath, safeBounds
};
