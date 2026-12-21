'use strict';

const { globalShortcut } = require('electron');

const log = require('./logger').create('shortcut');
const store = require('./store');

const ACTIONS = ['newTab', 'closeTab', 'reload', 'reopenTab', 'downloads', 'lock', 'boss'];
const IS_MAC = process.platform === 'darwin';
const registered = new Map();
let handlers = {};

function normalize(accelerator) {
  const raw = String(accelerator || '').trim();
  if (!raw) return '';
  const parts = raw.split('+').map((item) => item.trim()).filter(Boolean);
  if (!parts.length) return '';
  const mods = new Set();
  let key = '';
  for (const part of parts) {
    const low = part.toLowerCase();
    if (low === 'ctrl' || low === 'control') mods.add('Control');
    else if (low === 'cmdorctrl' || low === 'commandorcontrol') mods.add(IS_MAC ? 'Command' : 'Control');
    else if (low === 'cmd' || low === 'command' || low === 'meta' || low === 'super') mods.add(process.platform === 'darwin' ? 'Command' : 'Super');
    else if (low === 'alt' || low === 'option') mods.add('Alt');
    else if (low === 'shift') mods.add('Shift');
    else key = part.length === 1 ? part.toUpperCase() : part;
  }
  if (!key) return '';
  const order = ['Control', 'Command', 'Super', 'Alt', 'Shift'];
  const list = order.filter((item) => mods.has(item)).concat([key]);
  return list.join('+');
}

/* 系统按键差异：macOS 用 Command(⌘)，Windows/Linux 用 Control。
   配置里可能残留旧版的 Control 组合，注册前统一换成当前平台的主修饰键 */
function toPlatform(accelerator) {
  if (!accelerator) return '';
  const parts = String(accelerator).split('+');
  if (IS_MAC) {
    if (parts.includes('Command')) return parts.filter((item) => item !== 'Control').join('+');
    return parts.map((item) => (item === 'Control' ? 'Command' : item)).join('+');
  }
  return parts.map((item) => (item === 'Command' || item === 'Super' ? 'Control' : item)).join('+');
}

/* 3.7.0 BUG-IPC-10：映射表必须覆盖所有可能出现的修饰键名。
   原表缺 Super/Command 的兜底，取不到值时拼进字符串就成了 "undefined+K"，
   macOS 用户录制 Cmd 组合后完全看不出实际绑定了什么。 */
const MAC_SYMBOLS = {
  Command: '⌘', Super: '⌘', Control: '⌃', Shift: '⇧', Alt: '⌥', Option: '⌥'
};
/* macOS 键帽顺序：⌃⌥⇧⌘；Windows 键盘上的修饰键写作 Ctrl/Win，不是 Control/Super */
const MAC_ORDER = ['Control', 'Alt', 'Shift', 'Command', 'Super'];
const WIN_LABELS = {
  Control: 'Ctrl', Super: 'Win', Command: 'Ctrl', Alt: 'Alt', Shift: 'Shift', Option: 'Alt'
};

/* 界面展示用：macOS 显示 ⌃⌥⇧⌘H 这类系统符号，Windows/Linux 显示 Ctrl+Shift+H */
function display(accelerator) {
  const value = toPlatform(normalize(accelerator));
  if (!value) return '';
  const parts = value.split('+');
  if (IS_MAC) {
    const key = parts.filter((item) => !MAC_ORDER.includes(item)).join('+');
    const mods = MAC_ORDER.filter((item) => parts.includes(item))
      .map((item) => MAC_SYMBOLS[item] || String(item))
      .join('');
    return mods + key;
  }
  return parts.map((item) => WIN_LABELS[item] || item).join('+');
}

function validate(accelerator) {
  const value = normalize(accelerator);
  if (!value) return { ok: false, error: '快捷键不能为空' };
  const parts = value.split('+');
  if (parts.length < 2 && !/^F\d{1,2}$/i.test(value)) {
    return { ok: false, error: '全局快捷键需包含修饰键（Ctrl/Alt/Shift）' };
  }
  return { ok: true, accelerator: value };
}

function unregisterAll() {
  for (const [id, accelerator] of registered) {
    try { globalShortcut.unregister(accelerator); } catch (err) { /* ignore */ }
    registered.delete(id);
  }
}

function conflictOf(accelerator) {
  const busy = [];
  for (const [id, value] of registered) {
    if (value === accelerator) busy.push(id);
  }
  if (globalShortcut.isRegistered(accelerator)) busy.push('system');
  return busy;
}

/* 当前设置下某个动作是否"功能上开启"：老板键与锁屏都有独立开关，
   关闭时即使配置里还留着组合键也不该显示成已启用 */
function enabledOf(cfg, id) {
  if (id === 'boss') return Boolean(cfg.bossKeyEnabled && cfg.bossKey);
  if (id === 'lock') return cfg.lockEnabled !== false;
  return true;
}

function buildMap(cfg) {
  const map = Object.assign({}, cfg.shortcuts || {});
  if (cfg.bossKeyEnabled && cfg.bossKey) map.boss = cfg.bossKey;
  if (cfg.lockEnabled === false) delete map.lock;
  return map;
}

function apply(overrideMap) {
  unregisterAll();
  const cfg = store.getSettings();
  /* overrideMap 用于"先试注册、成功再落盘"：此时配置还没写进 store */
  const map = overrideMap ? Object.assign({}, overrideMap) : buildMap(cfg);
  const failed = [];
  const ok = [];
  for (const id of ACTIONS) {
    const accelerator = toPlatform(normalize(map[id]));
    if (!accelerator) continue;
    const handler = handlers[id];
    if (typeof handler !== 'function') continue;
    try {
      const done = globalShortcut.register(accelerator, () => {
        try { handler(); } catch (err) { log.error('快捷键执行失败', id, err && err.message); }
      });
      if (done) {
        registered.set(id, accelerator);
        ok.push({ id, accelerator });
      } else {
        failed.push({ id, accelerator, reason: '已被其它应用或系统占用' });
      }
    } catch (err) {
      failed.push({ id, accelerator, reason: (err && err.message) || '注册失败' });
    }
  }
  if (failed.length) log.warn('部分快捷键注册失败', failed);
  return { ok, failed };
}

function update(id, accelerator) {
  if (!ACTIONS.includes(id)) return { ok: false, error: '未知的快捷键标识' };
  const checked = validate(accelerator);
  if (!checked.ok) return checked;
  const busy = conflictOf(toPlatform(checked.accelerator));
  if (busy.length && busy.some((item) => item !== id)) {
    return { ok: false, error: '该组合已被其它应用占用，请更换' };
  }
  const cfg = store.getSettings();
  const next = Object.assign({}, cfg.shortcuts || {});
  next[id] = checked.accelerator;
  const patch = { shortcuts: next };
  if (id === 'boss') {
    patch.bossKey = checked.accelerator;
    patch.bossKeyEnabled = true;
  }

  /* 3.7.0 BUG-IPC-3：先把新组合键真正注册上，成功后才落盘。
     原实现先 patchSettings 再 apply()，注册失败只打日志：配置里写着"已设置"，
     实际不生效，下次启动仍按这份失效配置注册，用户只会觉得功能坏了。 */
  const trialMap = buildMap(Object.assign({}, cfg, patch));
  const result = apply(trialMap);
  const broken = result.failed.find((item) => item.id === id);
  if (broken) {
    /* 注册失败：把运行态回滚到原来的配置，配置文件保持原样 */
    apply(buildMap(cfg));
    return {
      ok: false,
      error: broken.reason === '已被其它应用或系统占用' ? '该组合已被其它应用占用，请更换' : ('快捷键注册失败：' + broken.reason),
      accelerator: checked.accelerator,
      display: display(checked.accelerator),
      registered: [],
      failed: result.failed
    };
  }
  store.patchSettings(patch);
  return {
    ok: true,
    accelerator: checked.accelerator,
    display: display(checked.accelerator),
    registered: result.ok,
    failed: result.failed
  };
}

function reset() {
  const defaults = store.DEFAULTS.settings.shortcuts;
  store.patchSettings({ shortcuts: Object.assign({}, defaults) });
  return apply();
}

function list() {
  const cfg = store.getSettings();
  const map = Object.assign({}, cfg.shortcuts || {});
  if (cfg.bossKey) map.boss = cfg.bossKey;
  /* 3.7.0 BUG-IPC-9：list() 必须反映真实状态。
     原实现只回配置里的字符串，既不看老板键/锁屏开关，也不看是否真的注册成功：
     用户关掉老板键后，列表里依然显示"老板键 Ctrl+Shift+H 已启用"，按下去却毫无反应。 */
  return ACTIONS.map((id) => {
    const accelerator = normalize(map[id]);
    const enabled = enabledOf(cfg, id);
    const isRegistered = registered.has(id);
    return {
      id,
      accelerator,
      display: display(accelerator),
      platform: toPlatform(accelerator),
      enabled,
      registered: isRegistered,
      /* active 保留旧语义，但现在同时要求"功能开启"且"运行中已注册" */
      active: enabled && isRegistered
    };
  });
}

function bind(map) {
  handlers = Object.assign({}, handlers, map || {});
}

function dispose() {
  unregisterAll();
  handlers = {};
}

module.exports = { ACTIONS, bind, apply, update, reset, list, validate, normalize, display, toPlatform, dispose, conflictOf };
