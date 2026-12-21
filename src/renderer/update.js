'use strict';

const api = window.fnos;

const dom = {
  version: document.getElementById('version'),
  versionCurrent: document.getElementById('version-current'),
  versionLatest: document.getElementById('version-latest'),
  status: document.getElementById('status'),
  notes: document.getElementById('notes'),
  progressCard: document.getElementById('progress-card'),
  progressBar: document.getElementById('progress-bar'),
  progressText: document.getElementById('progress-text'),
  recheck: document.getElementById('recheck'),
  later: document.getElementById('later'),
  download: document.getElementById('download')
};

let pending = null;
let busy = false;
let installer = '';

document.getElementById('win-min').addEventListener('click', () => api.window.minimize());
document.getElementById('win-close').addEventListener('click', () => api.window.close());
dom.later.addEventListener('click', () => api.window.close());

function setStatus(text) {
  dom.status.textContent = text;
}

function renderNotes(text) {
  const body = String(text || '').trim();
  if (!body) {
    dom.notes.hidden = true;
    return;
  }
  dom.notes.hidden = false;
  dom.notes.textContent = body;
}

function setProgress(percent, text) {
  dom.progressCard.hidden = false;
  const value = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  dom.progressBar.style.width = `${value}%`;
  dom.progressText.textContent = text || `${value}%`;
}

async function loadVersion() {
  try {
    const info = await api.version();
    const ver = info && typeof info === 'object' ? info.version : info;
    const text = ver ? `当前版本 ${ver}` : '当前版本 -';
    dom.version.textContent = text;
    dom.versionCurrent.textContent = ver ? String(ver) : '-';
  } catch (err) {
    dom.version.textContent = '当前版本 -';
  }
}

async function runCheck() {
  if (busy) return;
  busy = true;
  dom.download.disabled = true;
  dom.recheck.disabled = true;
  dom.progressCard.hidden = true;
  dom.progressBar.style.width = '0%';
  setStatus('正在检查更新…');
  renderNotes('');
  try {
    const result = await api.app.checkUpdate(true);
    if (!result || !result.ok) {
      setStatus(`检查失败：${(result && result.error) || '网络异常，请稍后重试'}`);
      return;
    }
    if (result.current) dom.versionCurrent.textContent = String(result.current);
    if (result.latest) dom.versionLatest.textContent = String(result.latest);
    if (!result.hasUpdate) {
      setStatus(`已是最新版本 ${result.current || ''}`.trim());
      return;
    }
    pending = result.asset && result.asset.url ? result.asset : null;
    setStatus(`发现新版本 ${result.latest}（当前 ${result.current}），即将在此窗口内下载安装`);
    renderNotes(result.notes);
    dom.download.disabled = !pending;
    dom.download.textContent = pending ? '下载并安装' : '前往发布页下载';
    // 检测到新版本后直接在应用内开始下载（带进度条，完成后自动打开安装包）
    if (pending) setTimeout(() => { startDownload(); }, 450);
  } catch (err) {
    setStatus(`检查失败：${(err && err.message) || '网络异常'}`);
  } finally {
    busy = false;
    dom.recheck.disabled = false;
  }
}

dom.recheck.addEventListener('click', runCheck);

async function startDownload() {
  if (busy) return;
  if (installer) {
    await api.app.openInstaller(installer);
    return;
  }
  if (!pending) {
    const result = await api.app.checkUpdate(true);
    if (result && result.ok && result.url) await api.app.openExternal(result.url);
    return;
  }
  busy = true;
  dom.download.disabled = true;
  dom.download.textContent = '下载中…';
  setProgress(0, '正在连接下载服务器…');
  setStatus(`正在下载 ${pending.name || '安装包'}，下载完成后会打开安装向导`);
  try {
    const result = await api.app.downloadUpdate(pending.url, pending.name);
    if (result && result.ok && result.file) {
      /* 3.7.0 BUG-BLD-1：没有官方摘要时主进程只下载不执行，界面不能再说"正在打开安装程序" */
      if (result.manualInstall || result.verified === false) {
        installer = '';
        setProgress(100, '已下载（未自动安装）');
        setStatus(`安装包已保存到：${result.file}\n官方未提供该安装包的摘要，为避免执行来源不明的程序，不会自动运行；确认来源无误后请手动双击安装。`);
        dom.download.textContent = '重新下载';
        dom.download.disabled = false;
        return;
      }
      installer = result.file;
      setProgress(100, '下载完成，正在打开安装程序…');
      setStatus('安装包已下载完成，安装向导会随即出现，按向导提示完成安装即可');
      dom.download.textContent = '重新打开安装程序';
      dom.download.disabled = false;
    } else {
      setStatus(`下载失败：${(result && result.error) || '网络异常'}`);
      dom.download.textContent = '重试下载';
      dom.download.disabled = false;
      setProgress(0, '下载失败');
    }
  } catch (err) {
    setStatus(`下载失败：${(err && err.message) || '网络异常'}`);
    dom.download.textContent = '重试下载';
    dom.download.disabled = false;
  } finally {
    busy = false;
  }
}

dom.download.addEventListener('click', () => { startDownload(); });

if (typeof api.app.onUpdateProgress === 'function') {
  api.app.onUpdateProgress((payload) => {
    if (!payload) return;
    if (payload.failed) {
      /* 主进程没能拉起安装程序：给出可操作提示，别让用户以为已经装上了 */
      busy = false;
      if (payload.file) installer = payload.file;
      setProgress(100, '安装程序未能启动');
      setStatus(`启动安装程序失败：${payload.error || '请手动运行安装包'}`);
      dom.download.textContent = '重新打开安装程序';
      dom.download.disabled = false;
      return;
    }
    if (payload.applying) {
      setProgress(100, '正在打开安装程序…');
      setStatus('安装向导即将出现，按向导提示即可完成安装（安装时可能提示关闭应用）');
      return;
    }
    if (payload.done) {
      /* 3.7.0 BUG-BLD-1：done 也可能代表"下载完成但按策略不自动安装"，此时必须给出人工安装指引 */
      if (payload.manualInstall || payload.verified === false) {
        installer = '';
        setProgress(100, '已下载（未自动安装）');
        setStatus(`安装包已保存到：${payload.file || '下载目录'}\n官方未提供该安装包的摘要，为避免执行来源不明的程序，不会自动运行；确认来源无误后请手动双击安装。`);
        dom.download.textContent = '重新下载';
        dom.download.disabled = false;
        return;
      }
      setProgress(100, '下载完成');
      return;
    }
    const total = Number(payload.total) || 0;
    const received = Number(payload.received) || 0;
    const percent = total > 0 ? (received / total) * 100 : Number(payload.percent) || 0;
    const size = total > 0 ? `${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB` : `${(received / 1048576).toFixed(1)} MB`;
    setProgress(percent, `${percent.toFixed(0)}% · ${size}`);
  });
}

loadVersion();
runCheck();
