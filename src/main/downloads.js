'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, shell, session } = require('electron');

const log = require('./logger').create('downloads');
const store = require('./store');

const items = new Map();
const recentKeys = new Map();
let seq = 0;
let lastEmit = 0;

function downloadDir() {
  const dir = store.getSettings().downloadDir;
  if (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    } catch (err) { /* 回退到系统下载目录 */ }
  }
  return app.getPath('downloads');
}

/* 3.6.2 P3-3：唯一化不能只看磁盘。两个下载同时开始时，后者要写的文件还没落盘，
   existsSync 判不出来，于是拿到同一个名字，先完成的会被后完成的覆盖。
   isTaken 用于把「尚未落盘、但已被其它任务占用」的路径也算作占用。 */
function uniquePath(dir, filename, isTaken) {
  const base = String(filename || 'download').replace(/[\\/:*?"<>|]/g, '_');
  const ext = path.extname(base);
  const stem = path.basename(base, ext);
  const taken = typeof isTaken === 'function' ? isTaken : () => false;
  let candidate = path.join(dir, base);
  let index = 1;
  while (fs.existsSync(candidate) || taken(candidate)) {
    candidate = path.join(dir, `${stem} (${index})${ext}`);
    index += 1;
    if (index > 9999) break;
  }
  return candidate;
}

/* 活跃任务已占用的保存路径（含 .part 占位） */
function activeSavePath(p) {
  for (const item of items.values()) {
    if (item.savePath === p || item.partPath === p) return true;
  }
  return false;
}

function serialize(item) {
  const total = item.totalBytes || 0;
  const received = item.receivedBytes || 0;
  const percent = total > 0 ? Math.min(100, received / total * 100) : 0;
  return {
    id: item.id,
    filename: item.filename,
    url: item.url,
    savePath: item.savePath,
    partPath: item.partPath || '',
    totalBytes: total,
    receivedBytes: received,
    percent: Math.round(percent * 10) / 10,
    state: item.state,
    speed: item.speed || 0,
    /* 3.7.0 BUG-STO-14：partition 必须随记录一起持久化，否则重启后 retry() 一律退回
       默认会话，用独立会话（登录态）下载的资源重试必然 401 */
    partition: item.partition || '',
    startedAt: item.startedAt,
    updatedAt: item.updatedAt || Date.now()
  };
}

function persist() {
  const rows = [];
  for (const item of items.values()) {
    if (item.state === 'completed' || item.state === 'cancelled' || item.state === 'interrupted') {
      rows.push(serialize(item));
    }
  }
  const history = store.readDownloads().filter((row) => !items.has(row.id));
  store.saveDownloads(rows.concat(history).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)).slice(0, 500));
}

function broadcast(force) {
  const now = Date.now();
  if (!force && now - lastEmit < 400) return;
  lastEmit = now;
  const rows = list();
  for (const win of require('./windows').allWindows()) {
    if (!win.isDestroyed()) win.webContents.send('downloads:changed', rows);
  }
}

function list() {
  const active = Array.from(items.values()).map(serialize);
  const activeIds = new Set(active.map((row) => row.id));
  /* 中断的任务没有最终文件，也要留在列表里，否则用户既看不到也无法重试 */
  const history = store.readDownloads().filter((row) => !activeIds.has(row.id)
    && (row.state === 'interrupted' || fs.existsSync(row.savePath || '')));
  return active.concat(history).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

function send(contents, payload) {
  try {
    if (contents && !contents.isDestroyed()) contents.send('download:event', payload);
  } catch (err) { /* ignore */ }
}

function attach(ses) {
  if (!ses || ses.__fnosDownloadHooked) return;
  ses.__fnosDownloadHooked = true;
  /* 3.7.0 BUG-STO-14：记录这次下载来自哪个会话，重试时才能回到同一登录态 */
  let partition = '';
  try {
    partition = String(ses.getPartition ? ses.getPartition() : '') || '';
  } catch (err) { partition = ''; }
  ses.on('will-download', (event, item, contents) => {
    const settings = store.getSettings();
    const filename = item.getFilename();
    const dir = downloadDir();
    let savePath;
    let partPath = '';
    let usePart = true;
    if (settings.askDownloadPath) {
      /* 询问保存位置：必须交给 Chromium 弹原生保存框。这里一旦 setSavePath，
         弹框就被跳过，用户的选择永远不生效，所以只给默认路径提示。 */
      usePart = false;
      savePath = item.getSavePath() || path.join(dir, filename);
      try {
        item.setSaveDialogOptions({ defaultPath: savePath });
      } catch (err) {
        log.warn('设置保存框默认路径失败', err && err.message);
      }
    } else {
      savePath = uniquePath(dir, filename, activeSavePath);
      partPath = uniquePath(dir, path.basename(savePath) + '.part', activeSavePath);
    }
    /* 以 .part 占位：让未完成文件可续传；同名 .part 一律另取唯一名，绝不追加复用 */
    if (usePart) {
      try {
        fs.mkdirSync(path.dirname(partPath), { recursive: true });
        fs.closeSync(fs.openSync(partPath, 'wx'));
        item.setSavePath(partPath);
        /* 同步暂停：在 Chromium 弹原生保存框前接管，随即立刻恢复下载 */
        item.pause();
        setImmediate(() => {
          try { item.resume(); } catch (err) { /* ignore */ }
        });
      } catch (err) {
        log.warn('下载占位失败，回退默认保存', err && err.message);
        partPath = '';
        /* 3.6.2 P3-3：占位失败通常意味着同名 .part 已被另一个任务占住，
           沿用此前算好的 savePath 就会写到那份正在下载的文件上，必须重新取唯一名 */
        try { savePath = uniquePath(dir, filename, activeSavePath); } catch (e1) { /* ignore */ }
        try { item.setSavePath(savePath); } catch (e2) { /* ignore */ }
      }
    }
    /* 同一地址在极短时间内被双触发（网页自身 + 窗口拦截）时只保留首个任务 */
    const dedupeKey = [item.getURL(), filename, item.getTotalBytes()].join('|');
    const lastHit = recentKeys.get(dedupeKey) || 0;
    if (Date.now() - lastHit < 3000) {
      log.info('忽略重复下载', { file: filename });
      /* 3.5.2：占位 .part 已经建出来了，被丢弃的这次任务必须一并回收，
         否则每次重复触发都会在下载目录留下 0 字节残档，且再没有任何任务接管它 */
      if (usePart && partPath) {
        try { fs.unlinkSync(partPath); } catch (err) { /* ignore */ }
      }
      try {
        item.pause();
        setImmediate(() => { try { item.cancel(); } catch (err) { /* ignore */ } });
      } catch (err) { /* ignore */ }
      return;
    }
    recentKeys.set(dedupeKey, Date.now());
    if (recentKeys.size > 200) {
      const cutoff = Date.now() - 60000;
      for (const [k, v] of recentKeys) { if (v < cutoff) recentKeys.delete(k); }
    }

    seq += 1;
    const record = {
      id: 'dl-' + Date.now().toString(36) + '-' + seq,
      filename,
      url: item.getURL(),
      savePath,
      partPath,
      totalBytes: item.getTotalBytes(),
      receivedBytes: 0,
      state: 'progressing',
      speed: 0,
      partition,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      item
    };
    items.set(record.id, record);
    log.info('开始下载', { file: filename, savePath });
    send(contents, { id: record.id, state: 'started', filename, savePath });
    broadcast(true);

    let lastTick = Date.now();
    let lastBytes = 0;

    item.on('updated', (e, state) => {
      record.receivedBytes = item.getReceivedBytes();
      record.totalBytes = item.getTotalBytes();
      /* 3.5.2：取消之后 Electron 仍可能补发 updated，不能把已取消的任务回显成暂停或进行中 */
      if (record.state !== 'cancelled') {
        record.state = state === 'interrupted' ? 'interrupted' : (item.isPaused() ? 'paused' : 'progressing');
      }
      const now = Date.now();
      const span = now - lastTick;
      if (span >= 500) {
        record.speed = Math.max(0, Math.round((record.receivedBytes - lastBytes) / span * 1000));
        lastTick = now;
        lastBytes = record.receivedBytes;
      }
      record.updatedAt = now;
      send(contents, {
        id: record.id, state: record.state, percent: serialize(record).percent,
        receivedBytes: record.receivedBytes, totalBytes: record.totalBytes, speed: record.speed
      });
      broadcast(false);
    });

    item.once('done', (e, state) => {
      record.receivedBytes = item.getReceivedBytes();
      record.totalBytes = item.getTotalBytes();
      record.state = state === 'completed' ? 'completed' : (state === 'cancelled' ? 'cancelled' : 'interrupted');
      record.speed = 0;
      record.updatedAt = Date.now();
      record.item = null;
      /* 原生保存框的选择结果只有 done 时才拿得到；非 .part 流程直接采用用户所选路径 */
      if (!record.partPath) {
        try {
          const finalPath = item.getSavePath();
          if (finalPath) record.savePath = finalPath;
        } catch (err) { /* ignore */ }
      }
      if (record.state === 'completed') {
        /* 完成时把 .part 落成正式文件名；目标重名则另取唯一名，绝不覆盖已有文件 */
        try {
          if (record.partPath && fs.existsSync(record.partPath)) {
            let target = record.savePath;
            /* 3.7.0 BUG-STO-15：重命名前必须把其它活跃任务占用的路径也算进去，
               否则两个同名并发任务会挑到同一个目标，后者直接覆盖前者 */
            if (fs.existsSync(target)) target = uniquePath(path.dirname(target), path.basename(target), activeSavePath);
            fs.renameSync(record.partPath, target);
            record.savePath = target;
          }
        } catch (err) {
          /* 3.7.0 BUG-STO-11：改名失败说明文件还没落到正式路径上，此时绝不能报"下载完成"，
             更不能把 .part 删掉，否则用户既看不到成品又被清掉了唯一的数据副本 */
          log.error('落盘重命名失败，保留 .part 待重试', err && err.message);
          record.state = 'error';
          record.error = '文件保存失败：' + ((err && err.message) || '无法重命名临时文件');
        }
      } else if (record.state === 'cancelled') {
        try { if (fs.existsSync(record.partPath)) fs.unlinkSync(record.partPath); } catch (err) { /* ignore */ }
      } else if (record.state === 'interrupted') {
        /* 3.7.0 BUG-STO-13：中断的 0 字节占位没有任何续传价值，留在下载目录只会变成垃圾；
           有内容的 .part 则保留，交给 retry() 复用或由 sweepOrphanParts() 定期回收 */
        try {
          if (record.partPath && fs.existsSync(record.partPath) && fs.statSync(record.partPath).size === 0) {
            fs.unlinkSync(record.partPath);
          }
        } catch (err) { /* ignore */ }
      }
      log.info('下载结束', { file: filename, state: record.state, savePath: record.savePath });
      send(contents, { id: record.id, state: record.state, savePath: record.savePath, filename });
      persist();
      broadcast(true);
      if (record.state === 'completed' && store.getSettings().downloadNotify !== false) {
        try {
          const { Notification } = require('electron');
          if (Notification.isSupported()) {
            new Notification({ title: '下载完成', body: record.filename }).show();
          }
        } catch (err) { /* ignore */ }
      }
    });
  });
}

function attachAll() {
  try {
    attach(session.defaultSession);
  } catch (err) {
    log.error('挂载默认会话下载监听失败', err && err.message);
  }
  /* 3.7.0 BUG-STO-13：启动后回收上次异常退出遗留的 .part */
  try {
    sweepOrphanParts();
  } catch (err) { /* ignore */ }
}

function control(id, action) {
  const record = items.get(String(id || ''));
  if (!record) return { ok: false, error: '任务不存在或已结束' };
  const item = record.item;
  if (!item) return { ok: false, error: '任务已结束' };
  try {
    if (action === 'pause') {
      item.pause();
      record.state = 'paused';
    } else if (action === 'resume') {
      if (!item.canResume()) return { ok: false, error: '该任务不支持断点续传，请重新下载' };
      item.resume();
      record.state = 'progressing';
    } else if (action === 'cancel') {
      /* 先暂停再延迟取消：避免服务端把中断当成异常而清理临时资源 */
      try { item.pause(); } catch (err) { /* ignore */ }
      record.state = 'cancelled';
      broadcast(true);
      setTimeout(() => { try { item.cancel(); } catch (err) { /* ignore */ } }, 600);
      return { ok: true, state: record.state };
    } else {
      return { ok: false, error: '未知操作' };
    }
    broadcast(true);
    return { ok: true, state: record.state };
  } catch (err) {
    return { ok: false, error: (err && err.message) || '操作失败' };
  }
}

function pauseAll() {
  for (const record of items.values()) {
    if (record.item) {
      try { record.item.pause(); record.state = 'paused'; } catch (err) { /* ignore */ }
    }
  }
  broadcast(true);
  return { ok: true, rows: list() };
}

async function openFile(id) {
  const row = list().find((item) => item.id === id);
  if (!row) return { ok: false, error: '任务不存在' };
  if (!row.savePath || !fs.existsSync(row.savePath)) return { ok: false, error: '文件不存在或已被移动' };
  const err = await shell.openPath(row.savePath);
  return err ? { ok: false, error: err } : { ok: true };
}

function showInFolder(id) {
  const row = list().find((item) => item.id === id);
  if (!row) return { ok: false, error: '任务不存在' };
  const target = row.savePath || row.partPath || '';
  if (target && fs.existsSync(target)) {
    shell.showItemInFolder(target);
    return { ok: true };
  }
  /* 中断任务的成品文件本身不存在，退回到目录层面，别让用户以为条目坏了 */
  const dir = target ? path.dirname(target) : '';
  if (dir && fs.existsSync(dir)) {
    const err = shell.openPath(dir);
    return err ? { ok: false, error: err } : { ok: true };
  }
  return { ok: false, error: '文件不存在或已被移动' };
}

/* 回收磁盘上的 .part 占位：只处理记录中登记过、且确实以 .part(带序号) 结尾的路径 */
function cleanupPart(partPath) {
  const target = String(partPath || '');
  if (!target) return false;
  if (!/\.part(\s*\(\d+\))?$/i.test(target)) return false;
  try {
    if (fs.existsSync(target)) { fs.unlinkSync(target); return true; }
  } catch (err) {
    log.warn('清理下载占位文件失败', err && err.message);
  }
  return false;
}

/* 中断 / 取消的任务按原地址重新入队，省得用户回网页重新点一次 */
function retry(id) {
  const key = String(id || '');
  const row = store.readDownloads().find((item) => item && item.id === key);
  if (!row || !/^https?:\/\//i.test(row.url || '')) return { ok: false, error: '该任务没有可重试的下载地址' };
  for (const record of items.values()) {
    if (record && record.url === row.url) return { ok: false, error: '该地址正在下载中' };
  }
  try {
    let ses = null;
    if (row.partition) { try { ses = session.fromPartition(row.partition); } catch (err) { ses = null; } }
    /* 重试前先回收上一轮的 .part 占位，否则每重试一次就多堆积一个 xxx.part (n) */
    cleanupPart(row.partPath);
    /* 3.7.0 BUG-STO-12：重试会产生一条新记录，旧记录不删就会在列表里留下
       同一地址的多行失败历史，越试越多 */
    store.saveDownloads(store.readDownloads().filter((item) => !item || item.id !== key));
    (ses || session.defaultSession).downloadURL(row.url);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err && err.message) || '重新下载失败' };
  }
}

/* 3.7.0 BUG-STO-13：进程崩溃/断电时不会走 done 分支，.part 会永远留在下载目录。
   启动时回收「无活跃任务引用、且已过期」的占位文件 */
const ORPHAN_PART_MAX_AGE = 7 * 24 * 3600 * 1000;

function sweepOrphanParts() {
  let removed = 0;
  try {
    const dir = downloadDir();
    if (!dir || !fs.existsSync(dir)) return 0;
    const referenced = new Set();
    for (const record of items.values()) {
      if (record.partPath) referenced.add(path.resolve(record.partPath));
    }
    for (const row of store.readDownloads()) {
      if (row && row.partPath && row.state !== 'completed' && row.state !== 'cancelled') {
        referenced.add(path.resolve(row.partPath));
      }
    }
    const cutoff = Date.now() - ORPHAN_PART_MAX_AGE;
    for (const name of fs.readdirSync(dir)) {
      if (!/\.part(\s*\(\d+\))?$/i.test(name)) continue;
      const file = path.join(dir, name);
      if (referenced.has(path.resolve(file))) continue;
      try {
        if (fs.statSync(file).mtimeMs > cutoff) continue;
        fs.unlinkSync(file);
        removed += 1;
      } catch (err) { /* 单个文件失败不影响整体回收 */ }
    }
    if (removed) log.info('已回收过期的下载占位文件', removed);
  } catch (err) {
    log.warn('回收下载占位文件失败', err && err.message);
  }
  return removed;
}

function remove(id) {
  const key = String(id || '');
  const record = items.get(key);
  const history = store.readDownloads();
  const row = history.find((item) => item && item.id === key);
  if (record && record.item) {
    try { record.item.cancel(); } catch (err) { /* ignore */ }
  }
  if (record) items.delete(key);
  /* 删除未完成任务时，磁盘上的 .part 占位必须一并回收，否则残留文件再无人清理 */
  if (record && record.state !== 'completed') cleanupPart(record.partPath);
  if (row && row.state !== 'completed') cleanupPart(row.partPath);
  store.saveDownloads(history.filter((item) => item.id !== key));
  broadcast(true);
  return { ok: true, rows: list() };
}

function clearCompleted() {
  const history = store.readDownloads().filter((row) => row.state !== 'completed');
  store.saveDownloads(history);
  for (const [id, record] of Array.from(items)) {
    if (record.state === 'completed') items.delete(id);
  }
  broadcast(true);
  return { ok: true, rows: list() };
}

function stats() {
  const rows = list();
  return {
    total: rows.length,
    active: rows.filter((row) => row.state === 'progressing' || row.state === 'paused').length,
    completed: rows.filter((row) => row.state === 'completed').length,
    dir: downloadDir()
  };
}

module.exports = {
  downloadDir, uniquePath, attach, attachAll, list, control, pauseAll,
  openFile, showInFolder, retry, remove, clearCompleted, stats, broadcast,
  sweepOrphanParts
};
