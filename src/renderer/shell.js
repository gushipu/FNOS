'use strict';

const state = {
  config: null,
  settings: {},
  server: null,
  baseUrl: '',
  servers: [],
  tabs: [],
  activeId: null,
  seq: 0,
  sessionTimer: null,
  draggingId: null
};

const dom = {
  tabs: document.getElementById('tabs'),
  views: document.getElementById('views'),
  newTab: document.getElementById('new-tab'),
  placeholder: document.getElementById('placeholder'),
  placeholderConnect: document.getElementById('placeholder-connect'),
  toasts: document.getElementById('toasts'),
  winMin: document.getElementById('win-min'),
  winMax: document.getElementById('win-max'),
  winClose: document.getElementById('win-close'),
  btnMenu: document.getElementById('btn-menu'),
  btnServer: document.getElementById('btn-server'),
  menuLayer: document.getElementById('menu-layer'),
  serverLabel: document.getElementById('server-label'),
  btnDownloads: document.getElementById('btn-downloads'),
  downloadBadge: document.getElementById('download-badge'),
  btnLock: document.getElementById('btn-lock'),
  mediaDrawer: document.getElementById('media-drawer'),
  mediaList: document.getElementById('media-list'),
  mediaClear: document.getElementById('media-clear'),
  mediaClose: document.getElementById('media-close'),
  mediaTip: document.getElementById('media-tip'),
  mpvStage: document.getElementById('mpv-stage'),
  mpvStageHead: document.querySelector('.mpv-stage-head'),
  mpvStageTitle: document.getElementById('mpv-stage-title'),
  mpvStageBody: document.getElementById('mpv-stage-body'),
  mpvStagePop: document.getElementById('mpv-stage-pop'),
  mpvStageClose: document.getElementById('mpv-stage-close'),
  lockScreen: document.getElementById('lock-screen'),
  lockForm: document.getElementById('lock-form'),
  lockPassword: document.getElementById('lock-password'),
  lockSub: document.getElementById('lock-sub'),
  lockError: document.getElementById('lock-error'),
  lockBoss: document.getElementById('lock-boss')
};

function activeTab() {
  return state.tabs.find((tab) => tab.id === state.activeId) || null;
}

function toast(message, options = {}) {
  const node = document.createElement('div');
  node.className = `toast${options.type ? ` ${options.type}` : ''}`;
  const text = document.createElement('span');
  text.textContent = message;
  node.appendChild(text);
  if (options.action && options.action.label) {
    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'toast-action';
    action.textContent = options.action.label;
    action.style.cssText = 'margin-left:10px;padding:2px 8px;border:1px solid currentColor;'
      + 'border-radius:6px;background:transparent;color:inherit;font:inherit;cursor:pointer;white-space:nowrap;';
    action.addEventListener('click', () => {
      try {
        options.action.onClick();
      } catch (err) {
        /* 忽略操作异常 */
      }
      node.classList.add('out');
      setTimeout(() => node.remove(), 280);
    });
    node.appendChild(action);
  }
  dom.toasts.appendChild(node);
  const duration = options.duration || 3200;
  setTimeout(() => {
    node.classList.add('out');
    setTimeout(() => node.remove(), 280);
  }, duration);
}

function hostLabel(server) {
  if (!server) return '飞牛 NAS';
  if (server.name) return String(server.name);
  const url = typeof server.url === 'string' ? server.url : '';
  return url.replace(/^https?:\/\//, '') || '飞牛 NAS';
}

function updateServerLabel() {
  dom.serverLabel.textContent = hostLabel(state.server);
  dom.serverLabel.title = state.server && state.server.url ? String(state.server.url) : '';
}

function updateWindowTitle() {
  const tab = activeTab();
  document.title = tab && tab.title ? `${tab.title} - 飞牛 NAS` : '飞牛 NAS';
}

/* ---------------------------- 菜单 ---------------------------- */

function closeMenu() {
  dom.menuLayer.hidden = true;
  dom.menuLayer.innerHTML = '';
}

function openMenu(items, anchor) {
  dom.menuLayer.innerHTML = '';
  const menu = document.createElement('div');
  menu.className = 'menu';

  items.forEach((item) => {
    if (item.separator) {
      const sep = document.createElement('div');
      sep.className = 'menu-sep';
      menu.appendChild(sep);
      return;
    }
    const row = document.createElement('button');
    row.type = 'button';
    row.className = item.checked ? 'menu-item is-checked' : 'menu-item';
    row.setAttribute('role', item.checked ? 'menuitemradio' : 'menuitem');
    if (item.checked) row.setAttribute('aria-checked', 'true');
    /* 与托盘右键菜单同一个对勾：固定 14px 槽位 + 文本「✓」，
       未选中项留空槽位，保证整列文字左右对齐 */
    const check = document.createElement('span');
    check.className = 'menu-check';
    check.setAttribute('aria-hidden', 'true');
    check.textContent = item.checked ? '✓' : '';
    row.appendChild(check);
    const label = document.createElement('span');
    label.className = 'menu-label';
    label.textContent = item.label;
    row.appendChild(label);
    if (item.hint) {
      const hint = document.createElement('span');
      hint.className = 'hint';
      hint.textContent = item.hint;
      row.appendChild(hint);
    }
    if (item.disabled) row.disabled = true;
    row.addEventListener('click', () => {
      closeMenu();
      if (typeof item.action === 'function') item.action();
    });
    menu.appendChild(row);
  });

  dom.menuLayer.appendChild(menu);
  dom.menuLayer.hidden = false;

  /* anchor 可以是元素，也可以直接是 {left,bottom} 坐标（托盘唤起的菜单） */
  const rect = anchor && typeof anchor.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : (anchor || { left: 24, bottom: 48 });
  // 宽度与主进程 TRAY_MENU_WIDTH（268）保持一致，两处菜单视觉才对得上
  const width = 268;
  const height = menu.offsetHeight || 160;
  // 坐标必须取整：小数定位会让文字落在半像素处，导致菜单字体发虚
  const left = Math.round(Math.max(8, Math.min(window.innerWidth - width - 10, rect.left)));
  const top = Math.round(Math.max(8, Math.min(window.innerHeight - height - 10, rect.bottom + 6)));
  menu.style.width = `${width}px`;
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

// 只有点在菜单面板之外才关闭；菜单项自身的按下事件必须放行，否则 mousedown 会先清空面板导致 click 落空
dom.menuLayer.addEventListener('mousedown', (event) => {
  const target = event.target;
  if (target && typeof target.closest === 'function' && target.closest('.menu')) return;
  closeMenu();
});

/* 系统按键差异：macOS 的快捷键修饰键是 Command(⌘)，Windows 是 Ctrl，菜单提示跟随系统 */
const IS_MAC = /Mac/i.test((typeof navigator !== 'undefined' && (navigator.platform || navigator.userAgent)) || '');
function keyHint(key) { return IS_MAC ? `⌘${key}` : `Ctrl+${key}`; }
function keyHintAlt(key) { return IS_MAC ? `⌥⌘${key}` : `Ctrl+Alt+${key}`; }

/* 标签栏按钮的 title 在 HTML 里写死了 Ctrl，macOS 下按系统按键改写 */
function applyShortcutHints() {
  const set = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.setAttribute('title', text);
  };
  set('new-tab', `新建标签页 (${keyHint('T')})`);
  set('btn-downloads', `下载中心 (${keyHint('J')})`);
  set('btn-lock', `锁屏 (${keyHintAlt('L')})`);
}

function openMainMenu(anchor) {
  const items = [
    { label: '新建标签页', hint: keyHint('T'), action: () => runAction('new-tab') },
    { label: '重新加载', hint: keyHint('R'), action: () => runAction('reload') },
    { separator: true },
    { label: '切换设备', action: openServerMenu },
    { label: '设置…', action: () => window.fnos.app.openSettings() },
    { separator: true },
    { label: '清除页面缓存', action: clearCache },
    { label: '检查更新', action: checkUpdate },
    { separator: true },
    { label: '开发者工具', action: () => { const tab = activeTab(); if (tab && tab.view) tab.view.openDevTools(); } },
    { label: '退出', action: () => window.fnos.app.quit() }
  ];
  openMenu(items, anchor || dom.btnMenu);
}

function openServerMenu() {
  const items = (state.servers || []).map((server) => ({
    label: server.name,
    hint: server.url.replace(/^https?:\/\//, ''),
    checked: !!state.server && server.id === state.server.id,
    action: () => window.fnos.servers.activate(server.id)
  }));
  if (items.length) items.push({ separator: true });
  items.push({ label: '添加设备地址…', action: () => window.fnos.app.openConnect() });
  openMenu(items, dom.btnServer);
}

async function clearCache() {
  const result = await window.fnos.app.clearCache();
  if (result && result.ok) toast('页面缓存已清除', { type: 'success' });
  else toast('缓存清除失败', { type: 'error' });
}

/* 检查更新直接打开独立的更新界面：该窗口打开即自动执行一次检查，
   不再借道设置页（设置页不一定会跳到「关于」面板，用户会误以为没反应） */
async function checkUpdate() {
  closeMenu();
  toast('正在打开更新界面…', { duration: 1600 });
  await window.fnos.app.openUpdate();
}

/* ---------------------------- 标签 ---------------------------- */

let lastNetworkToast = 0;

/* FN Connect 中继只转发 443：指向 fnos.net / 5ddd.com 且带非 443 端口的地址必然加载失败 */
/* 一次都没打开成功过的标签用独立错误页兜底，避免只剩白屏 */
function errorPageUrl(tab, event) {
  const target = (tab && (tab.failUrl || tab.url)) || (event && event.validatedURL) || '';
  let host = '';
  try { host = new URL(target).host; } catch (err) { host = target; }
  const query = new URLSearchParams({
    url: target,
    code: String((event && event.errorCode) || ''),
    name: (event && event.errorDescription) || '',
    desc: (event && event.errorDescription) || '服务器没有响应，可能是 NAS 未开机、地址或端口有变动，也可能是当前网络无法访问。',
    host: host,
    mac: window.fnos && window.fnos.platform === 'darwin' ? '1' : '0'
  });
  try {
    /* 兜底页与宿主页面同目录，拼成绝对地址 app 打包后也能定位 */
    return new URL('error.html?' + query.toString(), location.href).toString();
  } catch (err) {
    return 'error.html?' + query.toString();
  }
}

function isFnPortUrl(value) {
  try {
    const url = value instanceof URL ? value : new URL(String(value || ''));
    if (!/(^|\.)(fnos\.net|5ddd\.com)$/i.test(url.hostname)) return false;
    const port = url.port;
    return Boolean(port) && port !== '443';
  } catch (err) {
    return false;
  }
}
const tabNodes = new Map();

/* 容器应用地址：<容器hash>.<FN ID>.fnos.net（比设备根地址多一段主机名） */
function isFnContainerUrl(value) {
  try {
    const host = String(new URL(String(value || '')).hostname || '').toLowerCase();
    if (!/\.(fnos\.net|5ddd\.com)$/.test(host)) return false;
    return host.split('.').filter(Boolean).length >= 4;
  } catch (err) {
    return false;
  }
}

/* 私网 / 局域网主机判定：这些地址统一按实测协议访问，
   避免把只有明文 http 的容器端口当成 https 打开（页面会直接打不开）。 */
const PRIVATE_HOST_RE = /^(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})$/;

function isPrivateUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value || ''));
  } catch (err) {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = String(parsed.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return false;
  if (PRIVATE_HOST_RE.test(host)) return true;
  return /\.(local|lan|home\.arpa|internal|localdomain)$/.test(host);
}

/* 向主进程要容器应用的内网地址：主进程会先校验设备身份，任何异常都回退 FN Connect */
/* 页面标题是认领内网端口的唯一线索，但标题可能被用户改过、也可能被页面中途改过，
   所以把「本次传入标题 + 标签历史标题」一起交给主进程，任一对得上就算命中 */
function containerHints(hint, extraHints) {
  const out = [];
  const push = (value) => {
    const text = String(value || '').trim();
    if (!text || text === '加载中…' || text === '桌面') return;
    if (out.indexOf(text) >= 0) return;
    if (out.length >= 4) return;
    out.push(text);
  };
  push(hint);
  (Array.isArray(extraHints) ? extraHints : []).forEach(push);
  return out;
}

function rememberTabTitle(tab, title) {
  if (!tab || !Array.isArray(tab.titles)) return;
  const text = String(title || '').trim();
  if (!text || text === '加载中…') return;
  if (tab.titles.indexOf(text) >= 0) return;
  tab.titles.unshift(text);
  if (tab.titles.length > 6) tab.titles.length = 6;
}

function resolveContainerUrl(url, hint, extraHints) {
  const api = window.fnos && window.fnos.net;
  if (!api || !api.resolveContainer) return Promise.resolve('');
  const server = state.server || {};
  return api.resolveContainer({ url, title: String(hint || ''), titles: containerHints(hint, extraHints), serverId: server.id || '' })
    .then((res) => (res && res.ok && res.url ? { url: String(res.url), origin: String(res.origin || '') } : ''))
    .catch(() => '');
}

function createTabNode(tab) {
  const node = document.createElement('div');
  node.setAttribute('role', 'tab');

  const icon = document.createElement('div');
  icon.className = 'tab-icon';

  const favicon = document.createElement('img');
  favicon.className = 'tab-favicon';
  favicon.alt = '';
  favicon.addEventListener('error', () => {
    favicon.style.display = 'none';
    icon.classList.add('fallback');
  });

  const spinner = document.createElement('span');
  spinner.className = 'spinner';
  spinner.style.display = 'none';

  icon.appendChild(favicon);
  icon.appendChild(spinner);

  const title = document.createElement('span');
  title.className = 'tab-title';

  node.appendChild(icon);
  node.appendChild(title);

  const refs = { node, icon, favicon, spinner, title, close: null, faviconUrl: null };

  if (tab.kind !== 'desktop') {
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'tab-close';
    close.title = '关闭标签页';
    close.textContent = '×';
    // 关闭动作绑定在 mousedown：即使标签栏在按下与抬起之间被重绘，也不会丢失这次点击
    close.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      event.stopPropagation();
      event.preventDefault();
      closeTab(tab.id);
    });
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!state.tabs.some((item) => item.id === tab.id)) return;
      closeTab(tab.id);
    });
    node.appendChild(close);
    refs.close = close;
  }

  node.addEventListener('mousedown', (event) => {
    if (event.button !== 0) return;
    if (event.target && event.target.closest && event.target.closest('.tab-close')) return;
    activateTab(tab.id);
  });

  node.addEventListener('auxclick', (event) => {
    if (event.button === 1) {
      event.preventDefault();
      closeTab(tab.id);
    }
  });

  node.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    activateTab(tab.id);
    window.fnos.tabs.menu({ tabId: tab.id, kind: tab.kind, url: tab.url });
  });

  if (tab.kind !== 'desktop') {
    node.draggable = true;
    node.addEventListener('dragstart', (event) => {
      state.draggingId = tab.id;
      event.dataTransfer.effectAllowed = 'move';
      try { event.dataTransfer.setData('text/plain', tab.id); } catch (err) { /* 忽略 */ }
    });
    node.addEventListener('dragend', () => {
      state.draggingId = null;
      node.classList.remove('drop-target');
    });
  }

  node.addEventListener('dragover', (event) => {
    if (!state.draggingId || state.draggingId === tab.id) return;
    event.preventDefault();
    node.classList.add('drop-target');
  });

  node.addEventListener('dragleave', () => node.classList.remove('drop-target'));

  node.addEventListener('drop', (event) => {
    event.preventDefault();
    node.classList.remove('drop-target');
    if (state.draggingId) moveTab(state.draggingId, tab.id);
  });

  return refs;
}

function paintTabNode(tab, refs) {
  const className = `tab${tab.id === state.activeId ? ' active' : ''}${tab.loading ? ' loading' : ''}`;
  if (refs.node.className !== className) refs.node.className = className;
  if (refs.node.dataset.id !== tab.id) refs.node.dataset.id = tab.id;

  const faviconUrl = tab.favicon || '';
  if (refs.faviconUrl !== faviconUrl) {
    refs.faviconUrl = faviconUrl;
    if (faviconUrl) {
      refs.favicon.src = faviconUrl;
      refs.favicon.style.display = '';
      refs.icon.classList.remove('fallback');
    } else {
      refs.favicon.removeAttribute('src');
      refs.favicon.style.display = 'none';
      refs.icon.classList.add('fallback');
    }
  }

  refs.spinner.style.display = tab.loading ? '' : 'none';

  const label = tab.title || '新标签页';
  if (refs.title.textContent !== label) refs.title.textContent = label;
  const tip = tab.title || '';
  if (refs.title.title !== tip) refs.title.title = tip;
}

/** 增量渲染：复用既有节点，避免整栏重建导致点击/拖拽被吞 */
function renderTabs() {
  let cursor = dom.tabs.firstElementChild;
  state.tabs.forEach((tab) => {
    let refs = tabNodes.get(tab.id);
    if (!refs) {
      refs = createTabNode(tab);
      tabNodes.set(tab.id, refs);
    }
    paintTabNode(tab, refs);
    const node = refs.node;
    if (node === cursor) {
      cursor = cursor.nextElementSibling;
    } else {
      dom.tabs.insertBefore(node, cursor || null);
      cursor = node.nextElementSibling;
    }
  });

  const alive = new Set(state.tabs.map((tab) => tab.id));
  tabNodes.forEach((refs, id) => {
    if (alive.has(id)) return;
    refs.node.remove();
    tabNodes.delete(id);
  });
}

function moveTab(fromId, toId) {
  const fromIndex = state.tabs.findIndex((tab) => tab.id === fromId);
  const toIndex = state.tabs.findIndex((tab) => tab.id === toId);
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return;
  if (state.tabs[fromIndex].kind === 'desktop') return;
  const [moved] = state.tabs.splice(fromIndex, 1);
  const insertAt = Math.max(1, toIndex);
  state.tabs.splice(insertAt, 0, moved);
  renderTabs();
  saveSession();
}

function registerTab(tab) {
  if (!tab.view || !tab.view.getWebContentsId) return;
  let id = null;
  try {
    id = tab.view.getWebContentsId();
  } catch (err) {
    return;
  }
  if (!id) return;
  tab.webContentsId = id;
  window.fnos.tabs.register({
    webContentsId: id,
    tabId: tab.id,
    kind: tab.kind,
    baseUrl: tab.kind === 'desktop' ? tab.baseUrl : ''
  });
}

// 每台设备对应独立持久化分区，切换设备后必须使用自己的分区
function partitionOf(server) {
  if (server && server.partition) return server.partition;
  if (server && server.id) return `persist:fnos-${server.id}`;
  return (state.config && state.config.partition) || 'persist:fnos';
}


function createTab(options) {
  const settings = typeof options === 'string' ? { url: options } : (options || {});
  const url = settings.url;
  if (!url) return null;
  const kind = settings.kind === 'desktop' || settings.kind === 'app' ? settings.kind : 'web';

  if (kind !== 'desktop') {
    const existing = state.tabs.find((tab) => tab.url === url && tab.kind !== 'desktop');
    if (existing) {
      if (settings.activate !== false) activateTab(existing.id);
      return existing;
    }
  }

  const tab = {
    id: `tab-${++state.seq}`,
    url,
    kind,
    baseUrl: kind === 'desktop' ? url : '',
    title: settings.title || (kind === 'desktop' ? '桌面' : '加载中…'),
    /* 这个标签用过的标题：容器应用的内网端口靠页面标题认领，标题被改过时还得靠旧标题兜底 */
    titles: Array.isArray(settings.titles) ? settings.titles.filter((item) => typeof item === 'string' && item).slice(0, 6) : [],
    favicon: '',
    loading: true,
    /* 标签记住自己属于哪台设备，重启恢复时才不会全部串到当前活动设备 */
    serverId: settings.serverId || (state.server && state.server.id) || '',
    zoom: 1,
    view: null,
    webContentsId: null
  };

  const view = document.createElement('webview');
  view.className = 'view';
  view.setAttribute('partition', settings.partition || partitionOf(state.server));
  view.setAttribute('preload', window.fnos.guestPreload);
  view.setAttribute('allowpopups', 'true');
  view.setAttribute('webpreferences', 'contextIsolation=yes,nodeIntegration=no,javascript=yes,backgroundThrottling=no');

  tab.view = view;

  const clearLoadTimer = () => {
    if (tab.loadTimer) {
      clearTimeout(tab.loadTimer);
      tab.loadTimer = null;
    }
  };

  view.addEventListener('dom-ready', () => {
    registerTab(tab);
    try {
      view.setZoomFactor(tab.zoom || 1);
    } catch (err) { /* 忽略 */ }
  });

  view.addEventListener('did-start-loading', () => {
    tab.loading = true;
    renderTabs();
    clearLoadTimer();
    // 连接不上 NAS 时 Chromium 可能长时间挂起，超时兜底避免标签一直转圈
    tab.loadTimer = setTimeout(() => {
      tab.loadTimer = null;
      if (!tab.loading) return;
      tab.loading = false;
      renderTabs();
      toast('连接超时：无法连接到服务器，请确认 NAS 已开机、地址与端口正确', { type: 'error', duration: 6000 });
    }, 25000);
  });

  view.addEventListener('did-stop-loading', () => {
    clearLoadTimer();
    tab.loading = false;
    try {
      const current = view.getURL();
      if (current && !/error\.html(\?|$)/.test(current)) {
        /* 容器应用走内网直连时，标签里仍保留 FN 地址：会话文件存的是外网地址，换网络后还能打开 */
        if (!tab.lanOrigin || current.indexOf(tab.lanOrigin) !== 0) tab.url = current;
        tab.hasLoaded = true;
        tab.failUrl = '';
      }
    } catch (err) { /* 忽略 */ }
    renderTabs();
    saveSession();
  });

  view.addEventListener('page-title-updated', (event) => {
    if (event && event.title) {
      tab.title = event.title;
      rememberTabTitle(tab, event.title);
      renderTabs();
      updateWindowTitle();
      saveSession();
    }
  });

  view.addEventListener('page-favicon-updated', (event) => {
    const icons = (event && event.favicons) || [];
    if (icons.length) {
      tab.favicon = icons[0];
      renderTabs();
    }
  });

  view.addEventListener('did-fail-load', (event) => {
    if (!event || event.errorCode === -3 || event.errorCode === 0) return;
    if (event.isMainFrame === false) return;
    /* 容器应用内网直连失败（容器重建导致端口变了、或换了设备）：丢掉这次映射，退回 FN Connect 重试一次，
       绝不把「内网地址打不开」变成错误页 */
    if (tab.lanOrigin) {
      const failedUrl = String((event && event.validatedURL) || '');
      if (!failedUrl || failedUrl.indexOf(tab.lanOrigin) === 0) {
        const retryUrl = tab.lanRetryUrl || tab.url;
        tab.lanOrigin = '';
        tab.lanRetryUrl = '';
        try {
          if (window.fnos.net && window.fnos.net.forgetContainer) window.fnos.net.forgetContainer({ url: retryUrl });
        } catch (err) { /* 忽略 */ }
        try {
          view.setAttribute('src', retryUrl);
          return;
        } catch (err) { /* 重试也失败时继续走下面的提示 */ }
      }
    }
    const wasLoading = tab.loading;
    clearLoadTimer();
    tab.loading = false;
    if (!tab.title || tab.title === '加载中…') {
      try { tab.title = new URL(tab.url || event.validatedURL).host; } catch (err) { /* 忽略 */ }
    }
    renderTabs();
    const now = Date.now();
    if (tab.lastError && now - tab.lastError < 8000) return;
    tab.lastError = now;
    /* 一次都没成功打开过的标签，直接换成独立错误页，比留在白屏更有用 */
    if (!tab.hasLoaded) {
      tab.failUrl = (event && event.validatedURL) || tab.url || '';
      try {
        view.loadURL(errorPageUrl(tab, event));
        renderTabs();
        return;
      } catch (err) { /* 兜底页打不开时继续走下面的提示 */ }
    }
    const NETWORK_ERRORS = [-7, -21, -100, -101, -102, -103, -104, -105, -106, -107, -108, -109, -110, -118, -137, -324, -501, -502];
    if (NETWORK_ERRORS.includes(event.errorCode)) {
      // 多个标签同时连不上时只提示一次，避免提示刷屏
      if (Date.now() - lastNetworkToast < 4000) return;
      lastNetworkToast = Date.now();
      // FN Connect 带端口的地址：中继不转发非 443 端口，给出准确原因而不是笼统的“连不上”
      const failUrl = (() => {
        try {
          return new URL(tab.url || event.validatedURL);
        } catch (err) {
          return null;
        }
      })();
      if (isFnPortUrl(failUrl)) {
        toast(`${failUrl.host} 无法经 FN Connect 直达，请改用容器应用的外网访问地址`, { type: 'error', duration: 6000 });
        return;
      }
      // macOS 首次访问局域网会被系统拦截，提示里带上授权入口，避免用户不知道去哪放行
      const isMac = window.fnos && window.fnos.platform === 'darwin';
      const macHint = isMac
        ? '；若持续失败，请在「系统设置 › 隐私与安全性 › 本地网络」中允许 FNOS 访问'
        : '';
      const action = isMac
        ? {
            label: '打开本地网络设置',
            onClick: () => window.fnos.net && window.fnos.net.openLocalNetwork()
          }
        : undefined;
      toast(`无法连接服务器：${event.errorDescription || event.errorCode}，请确认 NAS 已开机、地址与端口正确${macHint}`, { type: 'error', duration: 8000, action });
    } else {
      toast(`页面加载失败：${event.errorDescription || event.errorCode}`, { type: 'error', duration: 4200 });
    }
  });

  view.addEventListener('render-process-gone', () => {
    toast('页面进程异常退出，可刷新重试', { type: 'error' });
  });

  view.addEventListener('enter-html-full-screen', () => {
    document.body.classList.add('html-fullscreen');
  });
  view.addEventListener('leave-html-full-screen', () => {
    document.body.classList.remove('html-fullscreen');
  });

  state.tabs.push(tab);
  dom.views.appendChild(view);

  // webview 必须先落入 DOM 才能创建 webContents；用 src 属性驱动首次加载，
  // 不依赖 dom-ready（该事件本身要等加载开始后才触发，会形成死锁）。
  const startLoad = (target) => {
    try {
      view.setAttribute('src', target);
    } catch (err) {
      tab.loading = false;
      renderTabs();
      toast(`页面加载失败：${(err && err.message) || '未知错误'}`, { type: 'error', duration: 4200 });
    }
  };

  // 内网地址（含容器应用的独立端口、会话里恢复的历史地址）统一按实测协议加载：
  // 局域网里的容器服务多数只有明文 http，被写成 https 时页面会直接打不开。
  const loadLocal = (target) => {
    const netApi = window.fnos && window.fnos.net;
    if (!isPrivateUrl(target) || !netApi || !netApi.adaptProtocol) {
      startLoad(target);
      return;
    }
    netApi.adaptProtocol({ url: target }).then((hit) => {
      if (state.tabs.indexOf(tab) < 0) return;
      if (hit && hit.ok && hit.url && hit.url !== target) {
        startLoad(hit.url);
        return;
      }
      startLoad(target);
    }).catch(() => {
      if (state.tabs.indexOf(tab) >= 0) startLoad(target);
    });
  };

  // 容器应用（<容器hash>.<FN ID>.fnos.net）在内网是 NAS 上的独立端口，加载前先向主进程换取内网地址；
  // 换不到（设备没绑内网 / 身份不符 / 端口没找到）就照旧走 FN Connect，行为与之前一致。
  if (isFnContainerUrl(url) && window.fnos.net && window.fnos.net.resolveContainer) {
    resolveContainerUrl(url, settings.title || tab.title, [tab.title].concat(tab.titles || [])).then((target) => {
      if (state.tabs.indexOf(tab) < 0) return;
      if (target && target.url) {
        tab.lanOrigin = target.origin || '';
        tab.lanRetryUrl = url;
        startLoad(target.url);
        return;
      }
      startLoad(url);
    }).catch(() => {
      if (state.tabs.indexOf(tab) >= 0) startLoad(url);
    });
  } else {
    loadLocal(url);
  }

  if (settings.activate !== false) activateTab(tab.id);
  else renderTabs();

  return tab;
}

function activateTab(id) {
  const tab = state.tabs.find((item) => item.id === id);
  if (!tab) return;
  state.activeId = id;
  state.tabs.forEach((item) => {
    if (item.view) item.view.classList.toggle('active', item.id === id);
  });
  renderTabs();
  updateWindowTitle();
}

function closeTab(id) {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return;
  const tab = state.tabs[index];
  if (tab.kind === 'desktop') {
    toast('桌面标签页常驻，不可关闭');
    return;
  }
  try {
    if (tab.webContentsId) window.fnos.tabs.unregister(tab.webContentsId);
  } catch (err) { /* 忽略 */ }
  const wasActive = state.activeId === id;
  /* 3.7.0 BUG-REN-3：关标签前先清掉该标签的加载超时定时器，
     否则标签已经没了，25 秒后仍会弹"连接超时"的错误提示 */
  if (tab.loadTimer) { clearTimeout(tab.loadTimer); tab.loadTimer = null; }
  if (tab.view) tab.view.remove();
  state.tabs.splice(index, 1);
  /* 内嵌播放舞台独立于标签存在，标签关掉后播放器不会跟着销毁，必须显式收掉 */
  if (wasActive && mpvStageLive) {
    try { closeMpvStage(); } catch (err) { /* 忽略 */ }
  }
  if (state.activeId === id) {
    const next = state.tabs[Math.min(index, state.tabs.length - 1)];
    if (next) activateTab(next.id);
    else {
      state.activeId = null;
      renderTabs();
    }
  } else {
    renderTabs();
  }
  saveSession();
}

function saveSession() {
  clearTimeout(state.sessionTimer);
  state.sessionTimer = setTimeout(() => {
    const list = state.tabs
      .filter((tab) => tab.kind !== 'desktop')
      .map((tab) => ({
        url: tab.url,
        title: tab.title,
        titles: tab.titles || [],
        kind: tab.kind === 'app' ? 'app' : 'web',
        serverId: tab.serverId || ''
      }));
    window.fnos.session.save(list);
  }, 700);
}

/* ---------------------------- 快捷操作 ---------------------------- */

function runAction(action) {
  const name = String(action || '');
  const tab = activeTab();
  switch (name) {
    case 'new-tab':
    case 'newTab':
      createTab({ url: state.baseUrl, kind: 'web', title: '新标签页' });
      break;
    case 'close-tab':
    case 'closeTab':
      if (tab) closeTab(tab.id);
      break;
    case 'next-tab':
    case 'nextTab': {
      const index = state.tabs.findIndex((item) => item.id === state.activeId);
      const next = state.tabs[(index + 1) % state.tabs.length];
      if (next) activateTab(next.id);
      break;
    }
    case 'prev-tab':
    case 'prevTab': {
      const index = state.tabs.findIndex((item) => item.id === state.activeId);
      const prev = state.tabs[(index - 1 + state.tabs.length) % state.tabs.length];
      if (prev) activateTab(prev.id);
      break;
    }
    case 'reload':
      if (tab && tab.view) tab.view.reload();
      break;
    case 'reload-hard':
    case 'forceReload':
      if (tab && tab.view) tab.view.reloadIgnoringCache();
      break;
    case 'zoom-in':
    case 'zoomIn':
    case 'zoom-out':
    case 'zoomOut':
    case 'zoom-reset':
    case 'zoomReset': {
      if (!tab) break;
      const reset = name === 'zoom-reset' || name === 'zoomReset';
      const plus = name === 'zoom-in' || name === 'zoomIn';
      const current = tab.zoom || 1;
      const next = reset ? 1 : (plus ? current + 0.1 : current - 0.1);
      tab.zoom = Math.min(2.5, Math.max(0.5, Math.round(next * 100) / 100));
      try {
        tab.view.setZoomFactor(tab.zoom);
      } catch (err) { /* 忽略 */ }
      toast(`缩放 ${Math.round(tab.zoom * 100)}%`);
      break;
    }
    case 'print':
      if (tab && tab.view) tab.view.print();
      break;
    case 'toggleDevTools':
      if (tab && tab.view) tab.view.openDevTools({ mode: 'detach' });
      break;
    case 'home':
    case 'goHome':
      if (state.baseUrl) createTab({ url: state.baseUrl, kind: 'desktop', title: '桌面' });
      break;
    case 'downloads':
    case 'openDownloads':
      window.fnos.app.openDownloads();
      break;
    case 'live':
    case 'openLive':
      window.fnos.app.openLive();
      break;
    case 'settings':
    case 'openSettings':
      window.fnos.app.openSettings();
      break;
    case 'lock':
    case 'lockScreen':
      window.fnos.lock.lock();
      break;
    case 'boss':
    case 'bossKey':
      window.fnos.lock.bossToggle();
      break;
    case 'media':
    case 'toggleMedia':
      toggleMediaDrawer();
      break;
    default: {
      const match = /^switch-([1-9])$/.exec(name);
      if (match) {
        const target = state.tabs[Number(match[1]) - 1];
        if (target) activateTab(target.id);
      }
    }
  }
}

/* ------------------------- 下载 / 媒体 / 锁屏 / 皮肤 ------------------------- */
function updateDownloadBadge(rows) {
  if (!dom.downloadBadge) return;
  const list = Array.isArray(rows) ? rows : [];
  const active = list.filter((row) => row && (row.state === 'progressing' || row.state === 'paused')).length;
  if (active > 0) {
    dom.downloadBadge.hidden = false;
    dom.downloadBadge.textContent = active > 99 ? '99+' : String(active);
  } else {
    dom.downloadBadge.hidden = true;
    dom.downloadBadge.textContent = '0';
  }
}

async function refreshDownloadBadge() {
  try {
    updateDownloadBadge(await window.fnos.downloads.list());
  } catch (err) {
    /* 忽略 */
  }
}

function formatSize(bytes) {
  const size = Number(bytes) || 0;
  if (size <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0;
  let value = size;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(value < 10 && index > 0 ? 1 : 0)} ${units[index]}`;
}

async function renderMedia() {
  if (!dom.mediaList) return;
  let rows = [];
  try {
    rows = await window.fnos.media.list();
  } catch (err) {
    rows = [];
  }
  dom.mediaList.textContent = '';
  dom.mediaTip.hidden = rows.length > 0;
  rows.slice(0, 60).forEach((row) => {
    const item = document.createElement('li');
    item.className = 'media-item';

    const info = document.createElement('div');
    info.className = 'media-info';
    const name = document.createElement('strong');
    name.textContent = row.title || (row.mime || '媒体流');
    const meta = document.createElement('span');
    meta.textContent = `${row.platform === 'hls' ? 'HLS' : (row.mime || '媒体')} · ${formatSize(row.size)}`;
    info.appendChild(name);
    info.appendChild(meta);

    const play = document.createElement('button');
    play.className = 'mini primary';
    play.type = 'button';
    play.textContent = 'MPV';
    play.addEventListener('click', async () => {
      // 内嵌模式：画面贴在主窗口播放；否则交给独立 mpv 窗口
      if (state.settings && state.settings.mpvEmbed) {
        const ok = await openMpvStage(row);
        if (ok) dom.mediaDrawer.hidden = true;
        return;
      }
      const result = await window.fnos.mpv.playMedia(row.id);
      if (!result || !result.ok) toast('MPV 播放失败，请检查设置中的播放器路径', { type: 'error' });
    });

    item.appendChild(info);
    item.appendChild(play);
    dom.mediaList.appendChild(item);
  });
}

async function toggleMediaDrawer() {
  if (!dom.mediaDrawer) return;
  const nextHidden = !dom.mediaDrawer.hidden;
  dom.mediaDrawer.hidden = nextHidden;
  if (!nextHidden) await renderMedia();
}

/* ---------------- 内置播放器舞台（MPV 画面贴在主窗口内） ---------------- */
let mpvStageBound = false;
let mpvStageLive = false;
let mpvStageRow = null;
let mpvStageTimer = null;
/* 3.7.0 BUG-REN-1：舞台代际号——每次打开/关闭都递增，异步返回时若代际已变就丢弃结果，
   避免"先点开 A、马上关掉"之后 A 的 embedMedia 才返回，把已关闭的舞台又标成 live（关不掉的播放器） */
let mpvStageSeq = 0;

function bindMpvStage() {
  if (mpvStageBound) return;
  mpvStageBound = true;
  if (dom.mpvStageClose) dom.mpvStageClose.addEventListener('click', () => closeMpvStage());
  if (dom.mpvStagePop) dom.mpvStagePop.addEventListener('click', () => popOutMpvStage());
  window.addEventListener('resize', () => {
    if (!mpvStageLive) return;
    clearTimeout(mpvStageTimer);
    mpvStageTimer = setTimeout(() => syncMpvStageRect(), 120);
  });
  // 侧栏折叠、窗口布局变化等不会触发 resize，用观察器补齐
  if (dom.mpvStageBody && typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(() => {
      if (!mpvStageLive) return;
      clearTimeout(mpvStageTimer);
      mpvStageTimer = setTimeout(() => syncMpvStageRect(), 120);
    });
    observer.observe(dom.mpvStageBody);
  }
}

// 返回 { rect, titlebarHeight }；rect 为相对窗口内容区（DIP）的遮罩矩形
function mpvStageGeometry() {
  const body = dom.mpvStageBody;
  const stage = dom.mpvStage;
  if (!body || !stage) return null;
  const b = body.getBoundingClientRect();
  return {
    rect: {
      x: Math.round(b.left),
      y: Math.round(b.top),
      width: Math.round(b.width),
      height: Math.round(b.height),
    },
    // 播放窗口顶边需对齐到 body 顶（标题栏 + 工具条下方），避免遮住工具条按钮
    titlebarHeight: Math.round(b.top),
  };
}

async function syncMpvStageRect() {
  if (!mpvStageLive) return;
  const geo = mpvStageGeometry();
  if (!geo || geo.rect.width < 40 || geo.rect.height < 40) return;
  try {
    await window.fnos.mpv.embedRect(geo.rect, { x: 0, y: 0 });
  } catch (err) {
    /* 窗口尺寸同步失败不影响播放 */
  }
}

async function openMpvStage(row) {
  if (!dom.mpvStage) return false;
  bindMpvStage();
  if (mpvStageLive) closeMpvStage();
  /* 3.7.0 BUG-REN-1：关掉旧舞台之后再取本次打开的代际 */
  const mySeq = ++mpvStageSeq;
  const title = row.title || row.mime || '媒体流';
  dom.mpvStageTitle.textContent = title;
  dom.mpvStageBody.textContent = '正在启动内置播放器…';
  dom.mpvStage.hidden = false;
  const geo = mpvStageGeometry();
  const result = await window.fnos.mpv.embedMedia({
    id: row.id,
    title,
    rect: geo && geo.rect,
    titlebarHeight: geo && geo.titlebarHeight,
  });
  /* 3.7.0 BUG-REN-1：等待期间已被关闭或被新的打开请求取代，本次结果作废并回收刚起的实例 */
  if (mySeq !== mpvStageSeq) {
    if (result && result.ok) { try { await window.fnos.mpv.embedClose(); } catch (err) { /* 忽略 */ } }
    return false;
  }
  if (!result || !result.ok) {
    dom.mpvStageBody.textContent = '';
    dom.mpvStage.hidden = true;
    toast((result && result.error) || '内置播放器启动失败，可在设置中关闭内嵌播放', { type: 'error' });
    return false;
  }
  mpvStageLive = true;
  mpvStageRow = row;
  dom.mpvStageBody.textContent = '';
  return true;
}

function closeMpvStage() {
  /* 3.7.0 BUG-REN-1：关闭即作废所有在途的打开请求（代际 +1），
     否则在途的 openMpvStage 返回后会把 mpvStageLive 又置回 true */
  mpvStageSeq += 1;
  clearTimeout(mpvStageTimer);
  if (mpvStageLive) {
    window.fnos.mpv.embedClose().catch(() => {});
    mpvStageLive = false;
  }
  mpvStageRow = null;
  /* 内嵌接管结束：恢复页面自身的播放 */
  if (autoEmbedGuest) { window.fnos.mpv.holdGuest(autoEmbedGuest, false).catch(() => {}); autoEmbedGuest = null; }
  if (dom.mpvStageBody) dom.mpvStageBody.textContent = '';
  if (dom.mpvStage) dom.mpvStage.hidden = true;
}

// 转为独立播放窗口
/* 页面里点开视频后，用内置 mpv 在当前页面播放（标签栏的嗅探/直播按钮已取消） */
let autoEmbedGuest = null;
let autoEmbedUrl = '';
async function autoEmbedVideo(info) {
  if (!info || !info.url) return false;
  if (!dom.mpvStage) return false;
  if (!state.settings || state.settings.mpvEnabled === false || state.settings.mpvEmbed === false) return false;
  if (mpvStageLive && autoEmbedUrl === info.url) return true;
  bindMpvStage();
  if (mpvStageLive) { try { await window.fnos.mpv.embedClose(); } catch (err) { /* 忽略 */ } mpvStageLive = false; }
  if (autoEmbedGuest) { window.fnos.mpv.holdGuest(autoEmbedGuest, false).catch(() => {}); autoEmbedGuest = null; }
  /* 3.7.0 BUG-REN-1：自动接管同样要带代际，等待期间被关闭/被新请求覆盖则丢弃结果 */
  const mySeq = ++mpvStageSeq;
  const geo = mpvStageGeometry();
  const rect = geo && geo.rect;
  if (!rect || rect.width < 80 || rect.height < 60) return false;
  autoEmbedUrl = info.url;
  dom.mpvStageTitle.textContent = info.title || '内置播放器';
  dom.mpvStageBody.textContent = '正在用内置播放器播放…';
  dom.mpvStage.hidden = false;
  let result = null;
  try {
    result = await window.fnos.mpv.embed({ url: info.url, title: info.title || '', rect, titlebarHeight: geo.titlebarHeight, viewOffset: { x: 0, y: 0 } });
  } catch (err) {
    result = { ok: false, error: (err && err.message) || '启动失败' };
  }
  /* 3.7.0 BUG-REN-1：等待期间已被关闭或被新请求取代，回收本次启动的实例 */
  if (mySeq !== mpvStageSeq) {
    if (result && result.ok) { try { await window.fnos.mpv.embedClose(); } catch (err) { /* 忽略 */ } }
    return false;
  }
  if (!result || !result.ok) {
    autoEmbedUrl = '';
    dom.mpvStageBody.textContent = '';
    dom.mpvStage.hidden = true;
    return false;
  }
  mpvStageLive = true;
  mpvStageRow = null;
  dom.mpvStageBody.textContent = '';
  if (info.guestId) {
    autoEmbedGuest = info.guestId;
    window.fnos.mpv.holdGuest(info.guestId, true).catch(() => {});
  }
  return true;
}

window.fnos.on('mpv:auto-video', (info) => { autoEmbedVideo(info).catch(() => {}); });

/* 托盘菜单改在独立弹层窗口内渲染，涉及标签/设备状态的动作回到主窗口执行 */
window.fnos.on('tray:do', (info) => {
  const action = info && info.action;
  if (action === 'new-tab') {
    runAction('new-tab');
  } else if (action === 'reload') {
    runAction('reload');
  } else if (action === 'devtools') {
    const tab = activeTab();
    if (tab && tab.view) tab.view.openDevTools();
  } else if (action === 'activate-server' && info.id) {
    window.fnos.servers.activate(info.id);
  }
});

async function popOutMpvStage() {
  const row = mpvStageRow;
  closeMpvStage();
  if (!row) return;
  const result = await window.fnos.mpv.playMedia(row.id);
  if (!result || !result.ok) toast('MPV 播放失败，请检查设置中的播放器路径', { type: 'error' });
}

function applyLockState(payload) {
  const locked = !!(payload && payload.locked);
  if (locked) closeMpvStage();
  document.body.classList.toggle('locked', locked);
  if (dom.lockScreen) dom.lockScreen.hidden = !locked;
  if (locked) {
    if (dom.lockSub && payload && payload.reason === 'idle') dom.lockSub.textContent = '长时间未操作，已自动锁定';
    setTimeout(() => {
      if (dom.lockPassword) dom.lockPassword.focus();
    }, 80);
  } else {
    if (dom.lockPassword) dom.lockPassword.value = '';
    if (dom.lockError) dom.lockError.hidden = true;
  }
}

async function syncLockState() {
  try {
    const status = await window.fnos.lock.status();
    const locked = !!(status && status.locked);
    const enabled = !!(status && status.enabled);
    if (locked && !enabled) {
      /* 未设置锁屏密码却处于锁定态：自动解除，避免出现无法解锁的死锁界面 */
      try { await window.fnos.lock.unlock(''); } catch (err) { /* 忽略 */ }
      applyLockState({ locked: false, reason: 'boot' });
      return;
    }
    applyLockState({ locked, reason: 'boot' });
  } catch (err) {
    /* 忽略 */
  }
}

const SKIN_TOKEN_MAP = {
  bg: '--bg',
  bgElev: '--surface',
  bgSunken: '--surface-2',
  bgHover: '--surface-3',
  surface: '--surface',
  surface2: '--surface-2',
  fg: '--text',
  fgDim: '--text-dim',
  text: '--text',
  textDim: '--text-dim',
  accent: '--accent',
  accentFg: '--accent-dim',
  accentDim: '--accent-dim',
  border: '--border',
  danger: '--danger',
  shadow: '--shadow',
  radius: '--radius',
  tabBg: '--surface-2',
  titlebar: '--surface'
};

function applySkin(payload) {
  const root = document.documentElement;
  if (!root) return;
  const raw = payload && payload.tokens ? payload.tokens : null;
  const tokens = raw && (raw.dark || raw.light) ? Object.assign({}, raw.light || {}, raw.dark || {}) : raw;
  const keys = tokens ? Object.keys(tokens) : [];
  if (!keys.length) {
    ['--bg', '--surface', '--surface-2', '--surface-3', '--border', '--text', '--text-dim',
      '--accent', '--accent-dim', '--danger'].forEach((name) => root.style.removeProperty(name));
    return;
  }
  Object.keys(tokens).forEach((key) => {
    const value = tokens[key];
    if (value === undefined || value === null || value === '') return;
    const name = key.startsWith('--') ? key : (SKIN_TOKEN_MAP[key] || `--${key}`);
    root.style.setProperty(name, String(value));
  });
}

async function syncSkin() {
  try {
    const data = await window.fnos.skin.list();
    const current = data && data.current ? data.current : null;
    applySkin(current ? { tokens: current.tokens } : null);
  } catch (err) {
    /* 忽略 */
  }
}

function bindFeatureButtons() {
  applyShortcutHints();
  if (dom.btnDownloads) dom.btnDownloads.addEventListener('click', () => window.fnos.app.openDownloads());
  if (dom.btnLock) dom.btnLock.addEventListener('click', () => window.fnos.lock.lock());
  if (dom.mediaClose) dom.mediaClose.addEventListener('click', () => { dom.mediaDrawer.hidden = true; });
  if (dom.mediaClear) dom.mediaClear.addEventListener('click', async () => {
    await window.fnos.media.clear();
    renderMedia();
  });

  if (dom.lockForm) {
    dom.lockForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const password = dom.lockPassword ? dom.lockPassword.value : '';
      if (!password) return;
      const result = await window.fnos.lock.unlock(password);
      if (result && result.ok) {
        applyLockState({ locked: false });
      } else {
        if (dom.lockError) {
          dom.lockError.hidden = false;
          dom.lockError.textContent = '密码不正确，请重试';
        }
        if (dom.lockPassword) {
          dom.lockPassword.value = '';
          dom.lockPassword.focus();
        }
      }
    });
  }
  if (dom.lockBoss) {
    dom.lockBoss.addEventListener('click', () => window.fnos.lock.bossToggle());
  }

  refreshDownloadBadge();
  syncSkin();
  syncLockState();
}

function handleTabCommand(payload) {
  if (!payload) return;
  const tab = state.tabs.find((item) => item.id === payload.tabId);
  switch (payload.action) {
    case 'reload':
      if (tab && tab.view) tab.view.reload();
      break;
    case 'close':
      closeTab(payload.tabId);
      break;
    case 'close-others':
      state.tabs.filter((item) => item.id !== payload.tabId && item.kind !== 'desktop')
        .forEach((item) => closeTab(item.id));
      break;
    case 'devtools':
      if (tab && tab.view) tab.view.openDevTools({ mode: 'detach' });
      break;
    default:
      break;
  }
}

/* ---------------------------- 服务器切换 ---------------------------- */

function handleServerChanged(server) {
  if (!server || !server.id || !server.url) {
    console.error('[shell] 忽略无效的设备切换事件', server);
    toast('切换设备失败：设备信息不完整', { type: 'error' });
    return;
  }
  state.server = server;
  state.baseUrl = server.url;
  state.servers = state.servers.map((item) => (item.id === server.id ? server : item));
  if (!state.servers.some((item) => item.id === server.id)) state.servers.push(server);
  updateServerLabel();
  hidePlaceholder();

  // 切换设备必须换到该设备独立的持久化分区，否则 webview 仍带着上一台设备的登录态
  const activePartition = partitionOf(state.server);
  state.config = { ...(state.config || {}), partition: activePartition, activeServer: server };
  state.tabs.slice().forEach((tab) => {
    try { if (tab.webContentsId) window.fnos.tabs.unregister(tab.webContentsId); } catch (err) { /* 忽略 */ }
    /* 3.7.0 BUG-REN-3：切换服务器会整体销毁旧标签，必须先清各自加载超时定时器，
       否则新设备已经连上，25 秒后仍会冒出旧标签的"连接超时"误报 */
    if (tab.loadTimer) { clearTimeout(tab.loadTimer); tab.loadTimer = null; }
    if (tab.view) {
      try { tab.view.remove(); } catch (err) { /* 忽略 */ }
    }
    const index = state.tabs.indexOf(tab);
    if (index >= 0) state.tabs.splice(index, 1);
  });
  state.activeId = null;
  createTab({ url: server.url, kind: 'desktop', title: '桌面', activate: true, partition: activePartition });
  saveSession();
  toast(`已切换到 ${server.name || server.url}`, { type: 'success' });
}

function showPlaceholder() {
  dom.placeholder.hidden = false;
}

function hidePlaceholder() {
  dom.placeholder.hidden = true;
}

/* ---------------------------- 初始化 ---------------------------- */

function bindWindowControls() {
  dom.winMin.addEventListener('click', () => window.fnos.window.minimize());
  dom.winMax.addEventListener('click', async () => {
    const result = await window.fnos.window.toggleMaximize();
    state.maximized = !!(result && result.maximized);
    document.body.classList.toggle('maximized', state.maximized);
  });
  dom.winClose.addEventListener('click', () => window.fnos.window.close());
  dom.newTab.addEventListener('click', () => runAction('new-tab'));
  dom.btnMenu.addEventListener('click', (event) => {
    event.stopPropagation();
    openMainMenu();
  });
  dom.btnServer.addEventListener('click', (event) => {
    event.stopPropagation();
    openServerMenu();
  });
  dom.placeholderConnect.addEventListener('click', () => window.fnos.app.openConnect());
}

function bindIpc() {
  window.fnos.on('tabs:open', (payload) => {
    if (!payload || !payload.url) return;
    hidePlaceholder();
    createTab({
      url: payload.url,
      title: payload.title || '',
      kind: 'app',
      activate: payload.activate !== false
    });
  });

  window.fnos.on('tabs:command', handleTabCommand);
  window.fnos.on('shortcuts:run', runAction);

  window.fnos.on('server:changed', handleServerChanged);

  window.fnos.on('settings:changed', (settings) => {
    state.settings = Object.assign({}, state.settings, settings || {});
  });

  window.fnos.on('window:state', (payload) => {
    state.maximized = !!(payload && payload.maximized);
    document.body.classList.toggle('maximized', state.maximized);
  });

  window.fnos.on('download:event', (payload) => {
    if (!payload) return;
    if (payload.state === 'started' || payload.phase === 'start') toast(`开始下载：${payload.filename}`);
    else if (payload.state === 'completed' || payload.phase === 'done') toast(`下载完成：${payload.filename}`, { type: 'success', duration: 4600 });
    else if (payload.state === 'interrupted' || payload.state === 'failed' || payload.phase === 'failed') toast(`下载中断：${payload.filename}`, { type: 'error', duration: 4600 });
  });

  window.fnos.on('shortcut:run', runAction);
  window.fnos.on('lock:state', applyLockState);
  window.fnos.on('lock:changed', applyLockState);
  window.fnos.on('downloads:changed', (rows) => updateDownloadBadge(rows));
  window.fnos.on('media:sniffed', () => {
    if (dom.mediaDrawer && !dom.mediaDrawer.hidden) renderMedia();
  });
  window.fnos.on('skin:changed', applySkin);
  window.fnos.on('tab:crashed', () => toast('页面异常退出，请刷新重试', { type: 'error' }));
}

/* 内网直连探测（3.5.3）：
   未绑定内网地址时，主进程只回传候选，不写绑定记录。这里把候选设备摆给用户看
   （地址 + 设备标识），用户点「直连」才真正绑定——本网段扫到的唯一一台飞牛，
   完全可能是隔壁的 NAS，不能替用户认领。 */
let lanConfirmPending = '';

function lanDeviceLabel(item) {
  const device = String((item && item.deviceId) || '').slice(0, 8);
  const fingerprint = String((item && item.fingerprint) || '').slice(0, 12);
  if (device) return `设备标识 ${device}…`;
  if (fingerprint) return `证书指纹 ${fingerprint}…`;
  return '无身份记录';
}

function confirmLanBind(url) {
  const netApi = window.fnos && window.fnos.net;
  if (!netApi || !netApi.lanBind) return;
  const server = state.server || {};
  if (!server.id || !url) return;
  netApi.lanBind({ serverId: server.id, lanUrl: url, confirm: true }).then((res) => {
    if (!res || !res.ok) {
      toast(`直连该地址失败：${(res && (res.error || res.reason)) || '未知原因'}`, { type: 'error', duration: 6000 });
      return;
    }
    state.server = {
      ...state.server,
      lanUrl: res.lanUrl || url,
      lanFingerprint: res.lanFingerprint || '',
      lanDeviceId: res.lanDeviceId || ''
    };
    /* 页面还停在登录页时立刻换到内网地址，省掉「退出应用重开」这一步 */
    if (switchDesktopToLan(res.lanUrl || url)) return;
    toast(`已绑定内网直连 ${res.lanUrl || url}，下次打开将直接走内网`, { type: 'success', duration: 6000 });
  }).catch((err) => {
    toast(`绑定内网地址失败：${(err && err.message) || '未知错误'}`, { type: 'error', duration: 6000 });
  });
}

/* 地址是否属于登录相关页面（路径或哈希路由） */
function isLoginUrl(url) {
  try {
    const parsed = new URL(url);
    const p = (parsed.pathname || '/').replace(/\/+$/, '') || '/';
    const h = (parsed.hash || '').replace(/^#/, '').split('?')[0];
    const hit = (value) => /^\/(login|signin|sign-in|auth|authz|redirect|welcome)(\/|$)/i.test(value || '');
    return hit(p) || hit(h);
  } catch (err) {
    return false;
  }
}

/* 绑定内网地址后，如果桌面标签还停在登录页（这次登录还没完成），
   就地把标签换到内网地址：第一次登录本身就走内网，不必退出应用重开。
   已经登录完成的页面不换，避免跨域会话失效把人踢回登录页。 */
function switchDesktopToLan(lanUrl) {
  if (!lanUrl) return false;
  const desk = state.tabs.find((tab) => tab.kind === 'desktop');
  if (!desk || !desk.view || !desk.view.loadURL) return false;
  let current = '';
  try {
    current = desk.view.getURL();
  } catch (err) {
    return false;
  }
  if (!current || !isLoginUrl(current)) return false;
  let sameOrigin = false;
  try {
    sameOrigin = new URL(current).origin === new URL(lanUrl).origin;
  } catch (err) {
    return false;
  }
  if (sameOrigin) return false;
  desk.url = lanUrl;
  desk.baseUrl = lanUrl;
  state.baseUrl = lanUrl;
  try {
    desk.view.loadURL(lanUrl);
  } catch (err) {
    return false;
  }
  /* 主进程侧桌面标签的 baseUrl 同步更新，后续登录跳转才按新地址判定 */
  registerTab(desk);
  saveSession();
  toast(`已启用内网直连 ${lanUrl}，本次登录直接走内网`, { type: 'success', duration: 6000 });
  return true;
}

function autoBindLan() {
  const netApi = window.fnos && window.fnos.net;
  if (!netApi || !netApi.lanAuto) return;
  const server = state.server || {};
  const host = String(server.url || '').replace(/^[a-z]+:\/\//i, '').split(/[/:?#]/)[0].toLowerCase();
  if (!/(^|\.)(fnos\.net|5ddd\.com)$/.test(host)) return;
  if (state.settings && state.settings.lanPrefer === false) return;
  /* 已绑定也会问一次：旧地址不通（换网 / 换 IP）时主进程只在「设备标识仍是同一台」时才改绑 */
  netApi.lanAuto({}).then((res) => {
    if (!res) return;
    if (res.ok && res.lanUrl) {
      state.server = {
        ...state.server,
        lanUrl: res.lanUrl,
        lanFingerprint: res.lanFingerprint || (state.server && state.server.lanFingerprint) || '',
        lanDeviceId: res.lanDeviceId || (state.server && state.server.lanDeviceId) || ''
      };
      /* 本次启动是首次登录（页面还在登录页）：直接换到内网地址，登录本身就走内网 */
      if (switchDesktopToLan(res.lanUrl)) return;
      if (res.auto) {
        toast(`内网地址已自动更新为 ${res.lanUrl}（设备标识未变）`, { duration: 6000 });
      }
      return;
    }
    const all = Array.isArray(res.detail) ? res.detail.filter((item) => item && item.url) : [];
    /* 3.6.1：硬件身份命中的候选优先——命中项才是「这台设备」；
       一台都没命中时不主动推荐别的机器，只说明情况 */
    const hits = all.filter((item) => item.hwidMatched);
    if (all.length && !hits.length && res.matchedBy !== 'hwid') {
      if (all.length >= 1) {
        toast('本网段发现飞牛设备，但硬件身份无法确认是当前设备，请到设置页「检测内网」里核对后手动绑定', { duration: 10000 });
      }
      return;
    }
    const detail = hits.length ? hits : all;
    if (!detail.length) return;
    if (res.reason === 'ambiguous' || detail.length > 1) {
      toast(`本网段发现 ${detail.length} 台飞牛设备，请到设置页确认要直连哪一台`, { duration: 8000 });
      return;
    }
    const only = detail[0];
    if (lanConfirmPending === only.url) return;
    const key = only.url;
    toast(`发现内网设备 ${only.url}（${lanDeviceLabel(only)}），不是这台请忽略`, {
      duration: 12000,
      action: {
        label: '直连这台',
        onClick: () => confirmLanBind(key)
      }
    });
    lanConfirmPending = key;
  }).catch(() => {});
}

async function boot() {
  const config = await window.fnos.boot();
  state.config = config;
  state.settings = config.settings || {};
  state.servers = config.servers || [];
  document.body.classList.add(`platform-${config.platform}`);
  if (config.platform === 'darwin') document.body.classList.add('mac');

  bindWindowControls();
  bindFeatureButtons();
  bindIpc();

  const winState = await window.fnos.window.state();
  state.maximized = !!(winState && winState.maximized);
  document.body.classList.toggle('maximized', state.maximized);

  if (!config.activeServer) {
    updateServerLabel();
    showPlaceholder();
    return;
  }

  state.server = config.partition ? { ...config.activeServer, partition: config.partition } : config.activeServer;
  state.baseUrl = config.activeServer.url;
  updateServerLabel();

  createTab({ url: state.baseUrl, kind: 'desktop', title: '桌面', activate: true });

  if (state.settings.restoreTabs !== false && Array.isArray(config.sessionTabs)) {
    const servers = Array.isArray(config.servers) ? config.servers : [];
    config.sessionTabs.forEach((item) => {
      if (!item || !item.url) return;
      /* 标签按自己记录的设备重建，不能一律套用当前设备，否则多设备的标签会串到一起 */
      const owner = item.serverId
        ? servers.find((one) => one && String(one.id) === String(item.serverId))
        : null;
      const ownDesktop = item.url === state.baseUrl
        && (!owner || String(owner.id) === String(state.server.id));
      if (ownDesktop) return;
      createTab({
        url: item.url,
        title: item.title || '',
        titles: Array.isArray(item.titles) ? item.titles : [],
        kind: item.kind === 'app' ? 'app' : 'web',
        serverId: item.serverId || (state.server && state.server.id) || '',
        partition: owner ? (owner.partition || `persist:fnos-${owner.id}`) : undefined,
        activate: false
      });
    });
  }

  if (state.tabs.length) activateTab(state.tabs[0].id);

  /* 启动后静默探测内网设备：未绑定内网地址时自动识别并绑定，不再要求用户手动操作 */
  autoBindLan();
}

boot().catch((err) => {
  console.error('[shell] 初始化失败:', err);
  toast('界面初始化失败，请重启应用', { type: 'error', duration: 6000 });
});


/* ---------------- 浮层 Esc 关闭（对齐上游：菜单/媒体抽屉/播放舞台可随时退出） ---------------- */
document.addEventListener('keydown', (event) => {
  if (!event || event.key !== 'Escape') return;
  if (dom.menuLayer && !dom.menuLayer.hidden) {
    closeMenu();
    return;
  }
  if (dom.mediaDrawer && !dom.mediaDrawer.hidden) {
    dom.mediaDrawer.hidden = true;
    return;
  }
  if (dom.mpvStage && !dom.mpvStage.hidden) {
    closeMpvStage();
  }
});
