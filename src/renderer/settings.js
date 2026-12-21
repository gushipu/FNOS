'use strict';

const api = window.fnos;
if (/Mac/i.test(navigator.userAgent)) document.body.classList.add('mac');

/* 设置页自己的轻提示：这个页面只加载 settings.js / settings-ext.js / settings-tools.js，
   之前调用的 toast 从未定义，配合 typeof 守卫后所有提示都被静默吞掉。 */
function toastLayer() {
  let layer = document.getElementById('toast-layer');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'toast-layer';
    layer.style.cssText = 'position:fixed;left:50%;bottom:36px;transform:translateX(-50%);'
      + 'display:flex;flex-direction:column;gap:8px;align-items:center;z-index:9999;pointer-events:none;';
    document.body.appendChild(layer);
  }
  return layer;
}

function toast(message, options = {}) {
  const text = String(message == null ? '' : message);
  if (!text) return;
  const node = document.createElement('div');
  node.className = `toast${options.type ? ` ${options.type}` : ''}`;
  node.style.cssText = 'max-width:70vw;padding:8px 14px;border-radius:8px;font-size:13px;'
    + 'background:rgba(20,24,32,.92);color:#fff;box-shadow:0 6px 20px rgba(0,0,0,.28);'
    + 'opacity:1;transition:opacity .24s ease;white-space:pre-wrap;word-break:break-all;';
  if (options.type === 'error') node.style.background = 'rgba(180,40,40,.95)';
  if (options.type === 'success') node.style.background = 'rgba(32,120,72,.95)';
  node.textContent = text;
  toastLayer().appendChild(node);
  const duration = options.duration || 3200;
  setTimeout(() => {
    node.style.opacity = '0';
    setTimeout(() => node.remove(), 260);
  }, duration);
}

window.toast = toast;

let settings = {};

const dom = {
  restoreTabs: document.getElementById('restoreTabs'),
  closeAction: document.getElementById('closeAction'),
  linkMode: document.getElementById('linkMode'),
  downloadDir: document.getElementById('download-dir'),
  askDownloadPath: document.getElementById('askDownloadPath'),
  autoStart: document.getElementById('autoStart'),
  keepLogin: document.getElementById('keepLogin'),
  theme: document.getElementById('theme'),
  lanPrefer: document.getElementById('lanPrefer'),
  serverList: document.getElementById('server-list'),
  addServer: document.getElementById('add-server'),
  chooseDir: document.getElementById('choose-dir'),
  openDir: document.getElementById('open-dir'),
  version: document.getElementById('version'),
  updateStatus: document.getElementById('update-status'),
  checkUpdate: document.getElementById('check-update'),
  openRepo: document.getElementById('open-repo'),
  clearCache: document.getElementById('clear-cache'),
  clearLogin: document.getElementById('clear-login')
};

document.getElementById('win-min').addEventListener('click', () => api.window.minimize());
document.getElementById('win-close').addEventListener('click', () => api.window.close());

/* 面板切换：菜单/托盘/外部调用统一走这里，autoCheck 为 true 时顺带触发一次检查更新 */
function showSettingsPanel(name, autoCheck) {
  const panel = name || 'general';
  const target = document.querySelector(`.side-item[data-panel="${panel}"]`);
  if (!target) return false;
  document.querySelectorAll('.side-item').forEach((item) => item.classList.toggle('active', item === target));
  document.querySelectorAll('.panel').forEach((item) => item.classList.toggle('active', item.dataset.panel === panel));
  if (autoCheck && panel === 'about' && typeof checkUpdateNow === 'function') checkUpdateNow();
  return true;
}

window.showSettingsPanel = showSettingsPanel;

document.getElementById('side').addEventListener('click', (event) => {
  const button = event.target.closest('.side-item');
  if (!button) return;
  showSettingsPanel(button.dataset.panel);
});

function applySettings(next) {
  settings = Object.assign({}, settings, next || {});
  dom.restoreTabs.checked = settings.restoreTabs !== false;
  dom.closeAction.value = settings.closeAction === 'tray' ? 'tray' : 'quit';
  dom.linkMode.value = settings.externalBrowserForLinks ? 'browser' : 'tab';
  dom.askDownloadPath.checked = !!settings.askDownloadPath;

  /* 开机自启：以系统登录项的真实状态为准，切换失败即回滚开关 */
  if (dom.autoStart) {
    dom.autoStart.disabled = true;
    api.settings.getAutostart().then((res) => {
      dom.autoStart.checked = !!(res && res.enabled);
      dom.autoStart.disabled = false;
    }).catch(() => { dom.autoStart.disabled = false; });
    dom.autoStart.addEventListener('change', async () => {
      const want = dom.autoStart.checked;
      const res = await api.settings.setAutostart(want);
      if (!res || !res.ok) {
        dom.autoStart.checked = !want;
        if (typeof toast === 'function') toast((res && res.error) || '开机自启设置失败', { type: 'error' });
        return;
      }
      dom.autoStart.checked = !!res.enabled;
    });
  }

  /* 保持登录：关闭时当场清掉本机登录态，避免开关与实际状态不一致 */
  if (dom.keepLogin) {
    dom.keepLogin.checked = settings.keepLogin === true;
    dom.keepLogin.addEventListener('change', async () => {
      const want = dom.keepLogin.checked;
      if (!want && !window.confirm('关闭后本机保存的登录状态会立即清除，需要重新登录。确定关闭吗？')) {
        dom.keepLogin.checked = true;
        return;
      }
      const res = await api.settings.setKeepLogin(want);
      if (!res || !res.ok) {
        dom.keepLogin.checked = !want;
        if (typeof toast === 'function') toast('保持登录设置失败', { type: 'error' });
        return;
      }
      if (!want && typeof toast === 'function') toast('已清除本机登录状态');
    });
  }
  dom.theme.value = settings.theme || 'system';
  /* 内网直连开关：默认开启，关闭后 FN ID 设备只走 FN Connect */
  if (dom.lanPrefer) dom.lanPrefer.checked = settings.lanPrefer !== false;
  dom.downloadDir.textContent = settings.downloadDir || '系统默认下载目录';
}

function patch(payload) {
  api.settings.patch(payload).then((next) => applySettings(next)).catch(() => {});
}

dom.restoreTabs.addEventListener('change', () => patch({ restoreTabs: dom.restoreTabs.checked }));
dom.closeAction.addEventListener('change', () => patch({ closeAction: dom.closeAction.value }));
dom.linkMode.addEventListener('change', () => patch({ externalBrowserForLinks: dom.linkMode.value === 'browser' }));
dom.askDownloadPath.addEventListener('change', () => patch({ askDownloadPath: dom.askDownloadPath.checked }));
dom.theme.addEventListener('change', () => patch({ theme: dom.theme.value }));
if (dom.lanPrefer) dom.lanPrefer.addEventListener('change', () => patch({ lanPrefer: dom.lanPrefer.checked }));

dom.chooseDir.addEventListener('click', async () => {
  const result = await api.settings.chooseDownloadDir();
  if (result && result.ok) {
    const next = await api.settings.get();
    applySettings(next);
  }
});

dom.openDir.addEventListener('click', async () => {
  const result = await api.settings.openDownloadDir();
  if (result && !result.ok) dom.openDir.textContent = '无法打开';
});

function makeButton(label, className, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `ghost${className ? ` ${className}` : ''}`;
  button.textContent = label;
  button.addEventListener('click', onClick);
  return button;
}

/* 只有 FN ID / FN Connect 域名形式的设备才有内网直连这一层，纯 IP 地址无需处理 */
function isFnUrl(url) {
  try {
    const host = new URL(String(url || '')).hostname.toLowerCase();
    return host === 'fnos.net' || host.endsWith('.fnos.net')
      || host === '5ddd.com' || host.endsWith('.5ddd.com');
  } catch (err) {
    return false;
  }
}

function confirmButton(button, label, action) {
  if (button.dataset.armed === '1') {
    clearTimeout(Number(button.dataset.timer || 0));
    button.dataset.armed = '';
    button.classList.remove('confirming');
    action();
    return;
  }
  button.dataset.armed = '1';
  const original = label;
  button.textContent = '确认删除';
  button.classList.add('confirming');
  const timer = setTimeout(() => {
    button.dataset.armed = '';
    button.textContent = original;
    button.classList.remove('confirming');
  }, 3600);
  button.dataset.timer = String(timer);
}

async function loadServers() {
  const result = await api.servers.list();
  const servers = (result && result.servers) || [];
  const activeId = result && result.activeId;
  dom.serverList.innerHTML = '';

  if (!servers.length) {
    const empty = document.createElement('p');
    empty.className = 'panel-desc';
    empty.textContent = '尚未添加任何设备。';
    dom.serverList.appendChild(empty);
    return;
  }

  servers.forEach((server) => {
    const card = document.createElement('div');
    card.className = 'server-card';

    const main = document.createElement('div');
    main.className = 'server-main';

    const name = document.createElement('input');
    name.className = 'server-name';
    name.value = server.name;
    name.spellcheck = false;
    name.addEventListener('change', () => {
      const value = name.value.trim();
      if (!value) {
        name.value = server.name;
        return;
      }
      api.servers.update({ id: server.id, name: value }).then(loadServers);
    });

    const url = document.createElement('div');
    url.className = 'server-url';
    url.textContent = server.url;

    main.appendChild(name);
    main.appendChild(url);
    card.appendChild(main);

    /* FN ID 设备：显示内网直连状态。扫描结果只作候选，绑定时记录该地址的设备身份——
       优先记证书里的设备唯一标识（证书续期不变），拿不到才退回 TLS 证书指纹。
       之后每次直连都按这个锚点复核；一旦对不上就解绑回退 FN 通道，绝不静默连到局域网里的其他设备。 */
    if (isFnUrl(server.url)) {
      const lanRow = document.createElement('div');
      lanRow.className = 'server-lan';

      const lanText = document.createElement('div');
      lanText.className = 'server-lan-text';
      const deviceIdShort = (server.lanDeviceId || '').slice(0, 8);
      const fingerprintShort = (server.lanFingerprint || '').slice(0, 12);
      const anchorShort = deviceIdShort || fingerprintShort;
      const anchorLabel = deviceIdShort ? '设备标识' : '证书指纹';
      lanText.textContent = server.lanUrl
        ? `内网直连：${server.lanUrl}${anchorShort ? `（${anchorLabel} ${anchorShort}…）` : '（明文，无身份记录）'}｜保存地址仍是 FN ID｜容器应用走内网端口`
        : '内网直连：未绑定。启动时自动探测本网段，硬件身份一致的设备自动绑定，无法确认时交由你选择';

      const statusRow = document.createElement('div');
      statusRow.className = 'server-lan-status';

      const candidates = document.createElement('div');
      candidates.className = 'server-lan-candidates';

      const routeText = (reason, lanVia) => {
        if (lanVia) {
          if (deviceIdShort) return '当前线路：内网直连（设备标识已校验）';
          return fingerprintShort
            ? '当前线路：内网直连（证书指纹已校验）'
            : '当前线路：内网直连（明文，未校验设备身份）';
        }
        if (reason === 'lan-disabled') return '当前线路：FN ID（已关闭内网直连）';
        if (reason === 'lan-offline') return '当前线路：FN ID（内网地址当前不可达）';
        if (reason === 'lan-identity-mismatch') return '当前线路：FN ID（该地址的设备身份已变化，直连被阻止）';
        if (reason === 'lan-unconfirmed') return '当前线路：FN ID（绑定缺少身份记录，请重新绑定）';
        if (reason === 'lan-unbound') return '当前线路：FN ID（未绑定内网地址）';
        return '当前线路：FN ID';
      };

      const refreshRoute = async () => {
        const route = await api.net.route(server.id).catch(() => null);
        statusRow.textContent = route && route.ok ? routeText(route.routeReason, route.lanVia) : '';
      };

      const scanBtn = makeButton('检测内网', '', async () => {
        scanBtn.disabled = true;
        scanBtn.textContent = '检测中…';
        candidates.innerHTML = '';
        const res = await api.net.lanScan({ serverId: server.id });
        /* 3.7.0 BUG-NET-7：候选只需"看起来像飞牛"（suspect），
           是否属于本设备由硬件身份标注与用户确认决定，不能用对端自称的 verified */
        const list = ((res && res.list) || []).filter((item) => item.suspect || item.verified);
        scanBtn.disabled = false;
        scanBtn.textContent = '检测内网';
        if (!list.length) {
          candidates.textContent = '本机网段未发现飞牛设备';
          return;
        }
        candidates.textContent = '';
        /* 3.6.1：能读到当前设备的硬件身份时，候选直接标出「是不是这台」；
           读不到就说明后面的绑定只能靠用户自己确认 */
        const owner = (res && res.owner) || {};
        if (!owner.ok) {
          const warn = document.createElement('div');
          warn.className = 'server-lan-tip';
          warn.textContent = '读不到当前设备的硬件身份（FN 通道不可达），下面的候选无法自动辨认，绑定前请自行确认。';
          candidates.appendChild(warn);
        }
        if (list.length > 1) {
          const tip = document.createElement('div');
          tip.className = 'server-lan-tip';
          tip.textContent = '发现多台飞牛设备，请确认哪一台是当前设备，不要随手绑定。';
          candidates.appendChild(tip);
        }
        list.forEach((item) => {
          const row = document.createElement('div');
          row.className = 'server-lan-candidate';
          const text = document.createElement('span');
          const fp = (item.fingerprint || '').slice(0, 12);
          const dev = (item.deviceId || '').slice(0, 8);
          const foreign = item.hwidState === 'mismatch';
          const tag = item.hwidState === 'matched' ? '【当前设备】' : (foreign ? '【另一台设备】' : '');
          const name = item.hostName ? `${item.hostName} · ` : '';
          /* 3.5.3：优先显示设备标识——同一网段里同型号机器证书指纹各不相同，
             但只有设备标识能在绑定后用于区分「换了 IP 还是换了机器」 */
          text.textContent = `${tag}${name}` + (!item.encrypted
            ? `${item.url}（明文，无法校验身份）`
            : (dev
              ? `${item.url}（加密，设备标识 ${dev}…，指纹 ${fp}…）`
              : `${item.url}（加密，证书指纹 ${fp}…，无设备标识）`));
          /* confirm：用户亲手点了这台设备才算确认。主进程会用已保存的设备标识复核，
             对不上就拒绝；3.6.1 起还会核对硬件 UUID，是另一台物理机就直接拒绝，
             confirm 与「解除绑定后再绑」都绕不过去。 */
          const use = makeButton(foreign ? '另一台设备' : '绑定这台', '', async () => {
            if (foreign) {
              if (typeof toast === 'function') {
                toast('该地址是另一台飞牛：内网直连只能绑定当前设备；要连它请在设备列表里新增设备', { type: 'error', duration: 8000 });
              }
              return;
            }
            use.disabled = true;
            const bind = await api.net.lanBind({ serverId: server.id, lanUrl: item.url, confirm: true });
            if (bind && bind.ok) {
              if (typeof toast === 'function') toast(`已绑定内网地址 ${item.url}`);
              loadServers();
              return;
            }
            use.disabled = false;
            use.textContent = bind && bind.reason === 'hwid-mismatch'
              ? '另一台设备'
              : (bind && bind.reason === 'device-mismatch' ? '不是这台' : '绑定失败');
            if (typeof toast === 'function') {
              toast((bind && bind.error) || '绑定失败：该地址不可用', { type: 'error', duration: 8000 });
            }
            setTimeout(() => { use.textContent = '绑定这台'; }, 2600);
            loadServers();
          });
          row.appendChild(text);
          row.appendChild(use);
          candidates.appendChild(row);
        });
      });

      lanRow.appendChild(lanText);
      lanRow.appendChild(statusRow);
      lanRow.appendChild(scanBtn);
      if (server.lanUrl) {
        const plaintext = /^http:\/\//i.test(String(server.lanUrl)) || !(server.lanDeviceId || server.lanFingerprint);
        if (plaintext) {
          /* 明文地址没有证书，复核必然失败；直接说明原因，避免用户点出「绑定被清除」 */
          const plainTip = document.createElement('div');
          plainTip.className = 'server-lan-tip';
          plainTip.textContent = '当前为明文内网地址，没有证书可用于身份复核；需要校验设备身份请绑定 https:// 地址';
          lanRow.appendChild(plainTip);
        } else {
          if (!deviceIdShort && server.lanFingerprint) {
            /* 3.4.3 及更早的绑定只有证书指纹：验证仍有效，但证书续期后会判「身份变化」，提示升级锚点 */
            const upgradeTip = document.createElement('div');
            upgradeTip.className = 'server-lan-tip';
            upgradeTip.textContent = '当前按证书指纹校验；重新绑定一次即可升级为设备标识校验，之后 NAS 证书续期不用再重绑';
            lanRow.appendChild(upgradeTip);
          }
          lanRow.appendChild(makeButton('复核身份', '', async () => {
            const res = await api.net.lanVerify({ serverId: server.id });
            if (res && res.ok && res.plaintext) {
              if (typeof toast === 'function') toast(res.message || '明文内网地址不支持身份复核');
              return;
            }
            const ok = !!(res && res.ok && res.match);
            const via = (res && res.matchedBy) === 'device' ? '设备标识' : '证书指纹';
            if (typeof toast === 'function') {
              toast(ok ? `${via}核验通过` : '设备身份与绑定记录不符，已清除绑定并回退 FN 通道');
            }
            if (!ok) await api.net.lanBind({ serverId: server.id, lanUrl: '' });
            loadServers();
          }));
        }
        const unbind = makeButton('解除绑定', '', async () => {
          const res = await api.net.lanBind({ serverId: server.id, lanUrl: '' });
          if (typeof toast === 'function') {
            toast(res && res.ok ? '已解除内网直连绑定，FN 通道不受影响；换设备请重新检测并绑定' : '解除绑定失败');
          }
          loadServers();
        });
        lanRow.appendChild(unbind);
      }
      lanRow.appendChild(candidates);
      card.appendChild(lanRow);
      refreshRoute();
    }

    // NAS 登录账号密码：加密保存在本机，登录页自动填充
    const cred = document.createElement('div');
    cred.className = 'server-cred';

    const userInput = document.createElement('input');
    userInput.className = 'server-cred-input';
    userInput.placeholder = 'NAS 用户名';
    userInput.spellcheck = false;
    userInput.autocomplete = 'off';

    const passInput = document.createElement('input');
    passInput.className = 'server-cred-input';
    passInput.type = 'password';
    passInput.placeholder = 'NAS 密码';
    passInput.autocomplete = 'new-password';

    let savedValue = { username: '', password: '' };
    const saveCred = makeButton('保存账号', '', async () => {
      const password = passInput.value || savedValue.password || '';
      if (!userInput.value.trim() && !password) {
        saveCred.textContent = '请填写账号';
        setTimeout(() => { saveCred.textContent = '保存账号'; }, 1600);
        return;
      }
      const res = await api.vault.set(server.id, { username: userInput.value.trim(), password });
      if (res && res.ok) {
        savedValue = { username: userInput.value.trim(), password };
        passInput.value = '';
        passInput.placeholder = '已保存，留空则保持不变';
        saveCred.textContent = '已保存';
      } else {
        saveCred.textContent = '保存失败';
      }
      setTimeout(() => { if (saveCred.textContent !== '保存账号') saveCred.textContent = '保存账号'; }, 1800);
    });

    cred.appendChild(userInput);
    cred.appendChild(passInput);
    cred.appendChild(saveCred);
    card.appendChild(cred);

    api.vault.get(server.id).then((res) => {
      const value = (res && res.value) || {};
      savedValue = { username: value.username || '', password: value.password || '' };
      if (savedValue.username) userInput.value = savedValue.username;
      if (savedValue.password) passInput.placeholder = '已保存，留空则保持不变';
    }).catch(() => {});

    const actions = document.createElement('div');
    actions.className = 'server-actions';

    if (server.id === activeId) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = '默认';
      actions.appendChild(badge);
    } else {
      actions.appendChild(makeButton('设为默认', '', async () => {
        await api.servers.activate(server.id);
        loadServers();
      }));
    }

    const remove = makeButton('删除', 'danger', () => {});
    remove.addEventListener('click', () => {
      confirmButton(remove, '删除', async () => {
        await api.servers.remove(server.id);
        loadServers();
      });
    });
    actions.appendChild(remove);

    card.appendChild(actions);
    dom.serverList.appendChild(card);
  });
}

dom.addServer.addEventListener('click', () => api.app.openConnect());

async function checkUpdateNow() {
  if (!dom.checkUpdate || dom.checkUpdate.disabled) return;
  dom.checkUpdate.disabled = true;
  dom.updateStatus.textContent = '正在检查…';
  try {
    const result = await api.app.checkUpdate(true);
    if (!result || !result.ok) {
      dom.updateStatus.textContent = `检查失败：${(result && result.error) || '网络异常'}`;
      return;
    }
    if (!result.hasUpdate) {
      dom.updateStatus.textContent = `已是最新版本 ${result.current || ''}`.trim();
      return;
    }
    dom.updateStatus.textContent = `发现新版本 ${result.latest}（当前 ${result.current}），已打开更新窗口`;
    await api.app.openUpdate();
  } finally {
    dom.checkUpdate.disabled = false;
  }
}

dom.checkUpdate.addEventListener('click', () => { checkUpdateNow(); });

dom.openRepo.addEventListener('click', () => api.app.openExternal('https://github.com/gushipu/FNOS'));

dom.clearCache.addEventListener('click', async () => {
  const result = await api.app.clearCache();
  dom.clearCache.textContent = result && result.ok ? '已清除' : '失败';
  setTimeout(() => { dom.clearCache.textContent = '清除'; }, 2200);
});

dom.clearLogin.addEventListener('click', () => {
  confirmButton(dom.clearLogin, '清除', async () => {
    const result = await api.app.clearLogin();
    dom.clearLogin.textContent = result && result.ok ? '已清除' : '失败';
    setTimeout(() => { dom.clearLogin.textContent = '清除'; }, 2200);
  });
});

async function boot() {
  const [current, info] = await Promise.all([api.settings.get(), api.version()]);
  applySettings(current);
  // app:version 返回 { version, electron, chrome, node } 对象，不能直接塞进 textContent，
  // 否则会渲染成 "[object Object]"。
  const ver = info && typeof info === 'object' ? info.version : info;
  const extra = info && info.electron ? ` · Electron ${info.electron}` : '';
  dom.version.textContent = ver ? `${ver}${extra}` : '-';
  await loadServers();
  const hashPanel = (location.hash || '').replace(/^#/, '').split('?')[0];
  if (hashPanel) showSettingsPanel(hashPanel, /[?&]check=1/.test(location.hash || ''));
}

boot().catch((err) => {
  console.error('[settings] 初始化失败:', err);
});
