'use strict';

const { powerMonitor } = require('electron');

const log = require('./logger').create('lock');
const store = require('./store');
const secure = require('./secure');

let locked = false;
let hooks = { hideAll: null, showAll: null, broadcast: null, isHidden: false };
let idleTimer = null;
let lastActivityLock = 0;
/* 3.6.2 P3-6：解锁失败必须退避。此前密码可以无限次尝试，本机脚本可对 6 位口令做穷举 */
let failCount = 0;
let failBlockUntil = 0;

/* 3.7.0 BUG-SEC-10：失败次数与封禁截止时间原先只存在内存里，
   结束进程再启动就清零，退避形同虚设。改为随配置持久化，冷启动后继续生效 */
function loadFailures() {
  const cfg = store.getSettings();
  failCount = Math.max(0, Number(cfg.lockFailCount) || 0);
  failBlockUntil = Math.max(0, Number(cfg.lockFailBlockUntil) || 0);
  return { failCount, failBlockUntil };
}

function saveFailures() {
  store.patchSettings({ lockFailCount: failCount, lockFailBlockUntil: failBlockUntil });
}

function throttleError() {
  loadFailures();
  const now = Date.now();
  if (now >= failBlockUntil) return '';
  return `密码错误次数过多，请 ${Math.ceil((failBlockUntil - now) / 1000)} 秒后再试`;
}

function registerFailure() {
  loadFailures();
  failCount += 1;
  if (failCount >= 5) {
    const seconds = Math.min(300, 5 * Math.pow(2, failCount - 5));
    failBlockUntil = Date.now() + seconds * 1000;
    log.warn('解锁失败次数过多，已临时限制尝试', failCount, seconds);
  }
  saveFailures();
}

function resetFailures() {
  failCount = 0;
  failBlockUntil = 0;
  saveFailures();
}

function setHooks(next) {
  hooks = Object.assign({}, hooks, next || {});
}

function isEnabled() {
  const cfg = store.getSettings();
  return !!(cfg.lockEnabled && cfg.lockPassword);
}

function isLocked() {
  return locked;
}

function broadcast() {
  if (typeof hooks.broadcast === 'function') {
    try {
      hooks.broadcast({ locked, enabled: isEnabled(), hidden: !!hooks.isHidden });
    } catch (err) { /* ignore */ }
  }
}

function notifyRenderer() {
  if (typeof hooks.onLockChange === 'function') {
    try { hooks.onLockChange(locked); } catch (err) { /* ignore */ }
  }
}

/* 3.6.2 P3-6：4 位纯数字在几分钟内即可穷举。提高下限并挡掉最常见弱口令，
   同时给出具体原因，避免用户以为程序出错 */
function passwordProblem(pass) {
  const raw = String(pass || '');
  if (raw.length < 6) return '密码至少 6 位';
  if (/^\d+$/.test(raw)) return '密码不能是纯数字';
  const weak = ['123456', '12345678', '654321', '000000', '111111', '888888', '666666',
    '123123', '520520', 'abc123', 'abcdef', 'qwerty', 'password', 'admin123', 'fnos123'];
  if (weak.indexOf(raw.toLowerCase()) >= 0) return '密码过于简单，请更换';
  if (/^(.)\1+$/.test(raw)) return '密码不能是同一字符重复';
  return '';
}

function setPassword(password) {
  const pass = String(password || '');
  const problem = passwordProblem(pass);
  if (problem) return { ok: false, error: problem };
  const record = secure.hashPassword(pass);
  if (!record) return { ok: false, error: '密码不能为空' };
  store.patchSettings({ lockPassword: record, lockEnabled: true });
  log.info('已设置启动密码');
  broadcast();
  return { ok: true };
}

function changePassword(oldPassword, newPassword) {
  const cfg = store.getSettings();
  if (!cfg.lockPassword) return setPassword(newPassword);
  if (!secure.verifyPassword(oldPassword, cfg.lockPassword)) {
    registerFailure();
    return { ok: false, error: throttleError() || '原密码不正确' };
  }
  return setPassword(newPassword);
}

function clearPassword(password) {
  /* 清除密码等同于解锁，必须同样受退避约束，否则可以绕过限制直接抹掉口令 */
  const blocked = throttleError();
  if (blocked) return { ok: false, error: blocked };
  const cfg = store.getSettings();
  if (cfg.lockPassword && !secure.verifyPassword(password, cfg.lockPassword)) {
    registerFailure();
    const limited = throttleError();
    return { ok: false, error: limited || '密码不正确' };
  }
  resetFailures();
  store.patchSettings({ lockPassword: null, lockEnabled: false, lockOnStart: false });
  locked = false;
  broadcast();
  return { ok: true };
}

function enable(options) {
  const cfg = store.getSettings();
  const opts = options || {};
  const patch = {};
  if (typeof opts.enabled === 'boolean') patch.lockEnabled = opts.enabled;
  if (typeof opts.lockOnStart === 'boolean') patch.lockOnStart = opts.lockOnStart;
  if (Number.isFinite(Number(opts.idleMinutes))) patch.lockIdleMinutes = Math.max(0, Math.min(240, Number(opts.idleMinutes)));
  if (patch.lockEnabled && !cfg.lockPassword) {
    return { ok: false, error: '请先设置启动密码' };
  }
  store.patchSettings(patch);
  restartIdleWatch();
  broadcast();
  return { ok: true, settings: status() };
}

function verify(password) {
  const blocked = throttleError();
  if (blocked) return { ok: false, error: blocked };
  const cfg = store.getSettings();
  const ok = secure.verifyPassword(password, cfg.lockPassword);
  if (!ok) {
    registerFailure();
    log.warn('解锁失败：密码错误');
    const limited = throttleError();
    return limited ? { ok: false, error: limited } : { ok };
  }
  resetFailures();
  return { ok };
}

function lock(reason) {
  if (!isEnabled()) return { ok: false, error: '未启用启动密码' };
  if (locked) return { ok: true, locked };
  locked = true;
  log.info('已锁定', reason || '');
  notifyRenderer();
  broadcast();
  return { ok: true, locked };
}

function unlock(password) {
  if (!isEnabled()) {
    locked = false;
    notifyRenderer();
    broadcast();
    return { ok: true, locked: false };
  }
  const blocked = throttleError();
  if (blocked) return { ok: false, error: blocked };
  if (!secure.verifyPassword(password, store.getSettings().lockPassword)) {
    registerFailure();
    const limited = throttleError();
    return { ok: false, error: limited || '密码不正确' };
  }
  resetFailures();
  locked = false;
  lastActivityLock = Date.now();
  log.info('已解锁');
  notifyRenderer();
  broadcast();
  return { ok: true, locked: false };
}

/* ---------- 老板键：隐藏 / 恢复全部窗口 ---------- */

function bossToggle() {
  const cfg = store.getSettings();
  if (!cfg.bossKeyEnabled) return { ok: false, error: '老板键未启用' };
  const hidden = !hooks.isHidden;
  try {
    if (hidden && typeof hooks.hideAll === 'function') hooks.hideAll();
    if (!hidden && typeof hooks.showAll === 'function') hooks.showAll();
  } catch (err) {
    log.error('老板键切换失败', err && err.message);
    return { ok: false, error: '切换失败' };
  }
  hooks.isHidden = hidden;
  log.info(hidden ? '老板键：已隐藏' : '老板键：已恢复');
  broadcast();
  return { ok: true, hidden };
}

/* ---------- 空闲自动锁定 ---------- */

function restartIdleWatch() {
  if (idleTimer) {
    clearInterval(idleTimer);
    idleTimer = null;
  }
  const minutes = Number(store.getSettings().lockIdleMinutes) || 0;
  if (!minutes || !isEnabled()) return;
  idleTimer = setInterval(() => {
    try {
      const idle = powerMonitor.getSystemIdleTime();
      if (idle >= minutes * 60 && !locked) lock('idle');
    } catch (err) { /* ignore */ }
  }, 20000);
  if (idleTimer.unref) idleTimer.unref();
}

function status() {
  const cfg = store.getSettings();
  return {
    enabled: !!(cfg.lockEnabled && cfg.lockPassword),
    hasPassword: !!cfg.lockPassword,
    lockOnStart: !!cfg.lockOnStart,
    idleMinutes: Number(cfg.lockIdleMinutes) || 0,
    bossKeyEnabled: !!cfg.bossKeyEnabled,
    bossKey: cfg.bossKey || '',
    locked,
    hidden: !!hooks.isHidden
  };
}

module.exports = {
  setHooks, status, isEnabled, isLocked, setPassword, changePassword, clearPassword,
  enable, verify, lock, unlock, bossToggle, restartIdleWatch
};
