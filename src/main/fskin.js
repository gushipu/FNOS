'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, dialog } = require('electron');

const log = require('./logger').create('fskin');
const store = require('./store');

const TOKENS = ['bg', 'bgElev', 'bgSunken', 'fg', 'fgDim', 'accent', 'accentFg', 'border', 'shadow', 'radius', 'tabBg', 'tabActive', 'titlebar', 'danger'];

const BUILTIN = [
  {
    id: 'default',
    name: '默认',
    author: 'FNOS',
    builtin: true,
    tokens: {
      light: { bg: '#f6f7f9', bgElev: '#ffffff', bgSunken: '#eceef2', fg: '#16202b', fgDim: '#6b7684', accent: '#2f7cf6', accentFg: '#ffffff', border: 'rgba(15,23,32,.1)', shadow: '0 12px 32px rgba(15,23,32,.12)', radius: '12px', tabBg: 'rgba(15,23,32,.05)', tabActive: '#ffffff', titlebar: 'rgba(246,247,249,.86)', danger: '#e0453b' },
      dark: { bg: '#161a20', bgElev: '#1e242c', bgSunken: '#12161b', fg: '#e8edf3', fgDim: '#93a0af', accent: '#4b8ef7', accentFg: '#ffffff', border: 'rgba(255,255,255,.1)', shadow: '0 16px 40px rgba(0,0,0,.45)', radius: '12px', tabBg: 'rgba(255,255,255,.06)', tabActive: '#2a323c', titlebar: 'rgba(22,26,32,.86)', danger: '#ff6b60' }
    }
  },
  {
    id: 'glass',
    name: '磨砂玻璃',
    author: 'FNOS',
    builtin: true,
    blur: true,
    tokens: {
      light: { bg: 'rgba(243,246,250,.72)', bgElev: 'rgba(255,255,255,.66)', bgSunken: 'rgba(236,240,246,.6)', fg: '#101a24', fgDim: '#5f6b79', accent: '#3b82f6', accentFg: '#ffffff', border: 'rgba(15,23,32,.08)', shadow: '0 18px 46px rgba(15,23,32,.16)', radius: '16px', tabBg: 'rgba(15,23,32,.05)', tabActive: 'rgba(255,255,255,.78)', titlebar: 'rgba(243,246,250,.55)', danger: '#e0453b' },
      dark: { bg: 'rgba(18,22,28,.74)', bgElev: 'rgba(32,39,48,.68)', bgSunken: 'rgba(12,15,20,.6)', fg: '#eaf0f7', fgDim: '#94a1b0', accent: '#5b9bff', accentFg: '#ffffff', border: 'rgba(255,255,255,.12)', shadow: '0 22px 54px rgba(0,0,0,.5)', radius: '16px', tabBg: 'rgba(255,255,255,.07)', tabActive: 'rgba(255,255,255,.14)', titlebar: 'rgba(18,22,28,.55)', danger: '#ff6b60' }
    }
  },
  {
    id: 'midnight',
    name: '午夜深蓝',
    author: 'FNOS',
    builtin: true,
    tokens: {
      light: { bg: '#eef2fb', bgElev: '#ffffff', bgSunken: '#e3e9f7', fg: '#101a33', fgDim: '#5c6883', accent: '#3557d6', accentFg: '#ffffff', border: 'rgba(16,26,51,.1)', shadow: '0 12px 32px rgba(16,26,51,.14)', radius: '10px', tabBg: 'rgba(16,26,51,.05)', tabActive: '#ffffff', titlebar: 'rgba(238,242,251,.86)', danger: '#d9453c' },
      dark: { bg: '#0d1424', bgElev: '#152036', bgSunken: '#0a101c', fg: '#e6ecf9', fgDim: '#8f9db8', accent: '#6f8dff', accentFg: '#0b1020', border: 'rgba(255,255,255,.09)', shadow: '0 18px 44px rgba(0,0,0,.55)', radius: '10px', tabBg: 'rgba(255,255,255,.05)', tabActive: '#1d2b47', titlebar: 'rgba(13,20,36,.9)', danger: '#ff6b60' }
    }
  }
];

function skinsDir() {
  const dir = path.join(app.getPath('userData'), 'skins');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (err) { /* ignore */ }
  return dir;
}

/* 3.7.0 BUG-SEC-4：皮肤 id 直接参与拼路径，必须白名单化，并断言解析后的落点仍在皮肤目录内，
   否则 ../../config 之类的 id 可以越权删除任意可写文件 */
const SKIN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function safeSkinFile(id) {
  const key = String(id == null ? '' : id);
  if (!SKIN_ID_RE.test(key)) return '';
  const dir = path.resolve(skinsDir());
  const file = path.resolve(dir, key + '.fskin');
  if (path.dirname(file) !== dir) return '';
  return file;
}

function sanitize(source) {
  const out = {};
  for (const key of TOKENS) {
    const value = source && source[key];
    if (typeof value !== 'string') continue;
    if (value.length > 400) continue;
    if (/[;{}<>]/.test(value)) continue;
    /* 3.7.0 BUG-SEC-8：url() 只允许 data: 与包内相对路径，禁止一切带协议的远程外链，
       避免皮肤变成"打开即上报"的追踪信标 */
    const urls = value.match(/url\([^)]*\)/gi) || [];
    let external = false;
    for (const item of urls) {
      const inner = item.slice(4, -1).trim().replace(/^['"]/, '').replace(/['"]$/, '').trim();
      if (!inner) continue;
      if (/^data:/i.test(inner)) continue;
      if (/^[a-z][a-z0-9+.-]*:/i.test(inner) || /^\/\//.test(inner)) { external = true; break; }
    }
    if (external) continue;
    out[key] = value;
  }
  return out;
}

function normalize(raw, fallbackId) {
  const pack = raw && typeof raw === 'object' ? raw : {};
  const tokens = pack.tokens && typeof pack.tokens === 'object' ? pack.tokens : pack;
  const light = sanitize(tokens.light || tokens);
  const dark = sanitize(tokens.dark || tokens);
  if (!Object.keys(light).length && !Object.keys(dark).length) return null;
  return {
    id: String(pack.id || fallbackId || ('skin-' + Date.now().toString(36))).replace(/[^A-Za-z0-9_-]/g, ''),
    name: String(pack.name || '自定义皮肤').slice(0, 40),
    author: String(pack.author || '未知').slice(0, 40),
    version: String(pack.version || '1.0').slice(0, 16),
    blur: !!pack.blur,
    /* 3.7.0 BUG-SEC-8：壁纸只接受内嵌 data: 图片或包内相对路径，禁止 http(s) 与 // 外链 */
    wallpaper: (() => {
      const value = typeof pack.wallpaper === 'string' ? pack.wallpaper.trim() : '';
      if (!value || value.length > 400) return '';
      if (/[;{}<>]/.test(value)) return '';
      if (/^data:image\//i.test(value)) return value;
      if (/^[a-z][a-z0-9+.-]*:/i.test(value) || /^\/\//.test(value) || /^\//.test(value)) return '';
      return value;
    })(),
    tokens: { light, dark }
  };
}

function readPackFile(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return normalize(raw, path.basename(file, '.fskin'));
  } catch (err) {
    return null;
  }
}

/* 3.7.0 BUG-STO-6：皮肤文件解析结果按 mtime+size 缓存，避免每次打开设置页/重建托盘
   都把全部 .fskin 同步读一遍、解析一遍 */
const packCache = new Map();

function loadPack(file) {
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    packCache.delete(file);
    return null;
  }
  const hit = packCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.pack;
  const pack = readPackFile(file);
  if (!pack) {
    packCache.delete(file);
    return null;
  }
  packCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, pack });
  return pack;
}

function skinFiles() {
  try {
    return fs.readdirSync(skinsDir()).filter((name) => /\.fskin$/i.test(name));
  } catch (err) {
    return [];
  }
}

function list() {
  const rows = BUILTIN.map((item) => ({ id: item.id, name: item.name, author: item.author, builtin: true }));
  const dir = skinsDir();
  for (const name of skinFiles()) {
    const file = path.join(dir, name);
    const pack = loadPack(file);
    if (pack) rows.push({ id: pack.id, name: pack.name, author: pack.author, builtin: false, file });
  }
  const current = store.getSettings().skinId || 'default';
  return { skins: rows, current };
}

function resolve(id) {
  const key = String(id || 'default');
  const builtin = BUILTIN.find((item) => item.id === key);
  if (builtin) return builtin;
  const dir = skinsDir();
  for (const name of skinFiles()) {
    const pack = loadPack(path.join(dir, name));
    if (pack && pack.id === key) return pack;
  }
  return BUILTIN[0];
}

function current() {
  const id = store.getSettings().skinId || 'default';
  const pack = resolve(id);
  return {
    id: pack.id,
    name: pack.name,
    blur: !!pack.blur,
    wallpaper: pack.wallpaper || '',
    tokens: pack.tokens || { light: {}, dark: {} }
  };
}

function apply(id) {
  const pack = resolve(id);
  if (!pack) return { ok: false, error: '皮肤不存在' };
  store.patchSettings({ skinId: pack.id });
  log.info('皮肤已切换', pack.id);
  return { ok: true, skin: current() };
}

async function importPack(win) {
  const target = win || null;
  const result = await dialog.showOpenDialog(target, {
    title: '导入皮肤包',
    filters: [{ name: 'FNOS 皮肤包', extensions: ['fskin', 'json'] }],
    properties: ['openFile']
  });
  if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
  const file = result.filePaths[0];
  const pack = readPackFile(file);
  if (!pack) return { ok: false, error: '皮肤包格式无效，需为包含 tokens 的 .fskin(JSON) 文件' };
  const originalId = pack.id;
  let dest = safeSkinFile(pack.id);
  if (!dest) return { ok: false, error: '皮肤包 id 非法，仅允许字母、数字、下划线与短横线' };
  /* 3.7.0 BUG-STO-5：同名皮肤不再静默覆盖，自动加序号另存，原皮肤保持可用 */
  let renamed = false;
  if (fs.existsSync(dest)) {
    for (let index = 2; index < 100; index += 1) {
      const candidate = safeSkinFile(`${originalId}-${index}`);
      if (candidate && !fs.existsSync(candidate)) {
        pack.id = `${originalId}-${index}`;
        dest = candidate;
        renamed = true;
        break;
      }
    }
    if (!renamed) return { ok: false, error: '同名皮肤过多，请先删除旧皮肤再导入' };
  }
  try {
    /* id 可能被改写，落盘内容以改写后的 id 为准，避免文件名与包内 id 不一致 */
    if (renamed) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      raw.id = pack.id;
      fs.writeFileSync(dest, JSON.stringify(raw, null, 2), 'utf8');
    } else {
      fs.copyFileSync(file, dest);
    }
    packCache.delete(dest);
  } catch (err) {
    return { ok: false, error: '写入皮肤目录失败：' + ((err && err.message) || '') };
  }
  log.info('皮肤已导入', dest);
  return { ok: true, skin: { id: pack.id, name: pack.name, author: pack.author }, renamed, list: list() };
}

async function exportPack(win) {
  const target = win || null;
  const pack = resolve(store.getSettings().skinId || 'default');
  const result = await dialog.showSaveDialog(target, {
    title: '导出当前皮肤',
    defaultPath: (pack.name || 'skin') + '.fskin',
    filters: [{ name: 'FNOS 皮肤包', extensions: ['fskin'] }]
  });
  if (result.canceled || !result.filePath) return { ok: false, canceled: true };
  try {
    fs.writeFileSync(result.filePath, JSON.stringify({
      id: pack.id, name: pack.name, author: pack.author, version: pack.version || '1.0',
      blur: !!pack.blur, wallpaper: pack.wallpaper || '', tokens: pack.tokens
    }, null, 2), 'utf8');
    return { ok: true, file: result.filePath };
  } catch (err) {
    return { ok: false, error: '导出失败：' + ((err && err.message) || '') };
  }
}

function remove(id) {
  const key = String(id || '');
  if (!key) return { ok: false, error: '缺少皮肤标识' };
  if (BUILTIN.some((item) => item.id === key)) return { ok: false, error: '内置皮肤不可删除' };
  /* 3.7.0 BUG-SEC-4：id 先过白名单并断言落点在皮肤目录内，且必须确实是已导入的皮肤，
     否则渲染层被注入后可用 ../ 删掉任意可写文件 */
  const file = safeSkinFile(key);
  if (!file) {
    log.warn('拒绝删除非法皮肤标识', key);
    return { ok: false, error: '皮肤标识非法' };
  }
  const known = list().skins.some((item) => !item.builtin && item.id === key);
  if (!known) return { ok: false, error: '皮肤不存在' };
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    packCache.delete(file);
  } catch (err) {
    return { ok: false, error: '删除失败：' + ((err && err.message) || '') };
  }
  if (store.getSettings().skinId === key) store.patchSettings({ skinId: 'default' });
  return { ok: true, list: list(), skin: current() };
}

module.exports = { list, current, apply, importPack, exportPack, remove, TOKENS };
