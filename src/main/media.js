'use strict';

const log = require('./logger').create('media');

const MAX_ROWS = 60;
const rows = [];
let seq = 0;
const hooked = new WeakSet();
let listener = null;

const MEDIA_TYPES = [
  { test: /^video\//i, kind: 'video' },
  { test: /^audio\//i, kind: 'audio' },
  { test: /mpegurl|x-mpegurl/i, kind: 'hls' },
  { test: /dash\+xml/i, kind: 'dash' },
  { test: /^application\/octet-stream$/i, kind: 'binary' }
];

const MEDIA_EXT = /\.(mp4|mkv|webm|flv|mov|m4v|ts|m3u8|mpd|mp3|aac|flac|wav|ogg|m4a|avi|wmv)(\?|#|$)/i;

function looksLikeMedia(details, headers) {
  const type = String(headers['content-type'] || headers['Content-Type'] || '').split(';')[0].trim();
  const url = String(details.url || '');
  for (const rule of MEDIA_TYPES) {
    if (rule.test.test(type)) {
      if (rule.kind === 'binary' && !MEDIA_EXT.test(url)) continue;
      return { kind: rule.kind, type };
    }
  }
  if (MEDIA_EXT.test(url) && /^media$/i.test(String(details.resourceType || ''))) {
    return { kind: 'media', type: type || 'unknown' };
  }
  return null;
}

/* 3.7.0 BUG-NET-12：去重键原来就是完整 URL，HLS 每个分片都是不同的 URL，
   几十个分片能把整个列表挤满，真正想看的 m3u8/mp4 直接被顶掉。
   分片按"目录 + 扩展名"归一，序号与签名参数都丢掉。 */
/* 只有"带序号的 HLS 分片"才归一，像 a.mp4 和 b.mp4 这种正经视频不能合并 */
const SEGMENT_RE = /(?:^|\/)[^/?#]*?\d+\.(ts|m4s|m4v|aac|cmfv|mp4)$/i;

function dedupeKey(url) {
  let parsed = null;
  try {
    parsed = new URL(String(url || ''));
  } catch (err) {
    return String(url || '').split('#')[0];
  }
  const path = parsed.pathname || '';
  const seg = path.match(SEGMENT_RE);
  if (seg) {
    const dir = path.replace(/[^/]*$/, '');
    return 'seg:' + parsed.origin + dir + '.' + seg[1].toLowerCase();
  }
  return 'url:' + parsed.origin + path + parsed.search;
}

/* 3.7.0 BUG-NET-13：嗅探列表没有任何老化机制，一次会话跑久了会一直挂着早就播完的地址。
   这里按创建时间淘汰，最久也留 ROW_TTL */
const ROW_TTL = 30 * 60 * 1000;

function prune() {
  const deadline = Date.now() - ROW_TTL;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (Number(rows[i].at) < deadline) rows.splice(i, 1);
  }
}

function pushOnce(row) {
  prune();
  const key = dedupeKey(row.url);
  const exists = rows.find((item) => dedupeKey(item.url) === key);
  if (exists) {
    /* 3.7.0 BUG-NET-12：命中重复时要把新拿到的字段补上，
       原来只刷新时间，mime/size 永远停在第一次采到的空值 */
    exists.at = Date.now();
    if (row.url && row.url !== exists.url) exists.url = row.url;
    if (row.mime && row.mime !== 'unknown') exists.mime = row.mime;
    if (row.kind) exists.kind = row.kind;
    if (row.size) exists.size = row.size;
    return exists;
  }
  rows.unshift(row);
  if (rows.length > MAX_ROWS) rows.length = MAX_ROWS;
  return row;
}

function setListener(fn) {
  listener = typeof fn === 'function' ? fn : null;
}

function emit(row) {
  if (!listener) return;
  try { listener(row); } catch (err) { /* ignore */ }
}

function attach(ses) {
  if (!ses || hooked.has(ses)) return false;
  try {
    ses.webRequest.onHeadersReceived({ urls: ['*://*/*'] }, (details, callback) => {
      const headers = details.responseHeaders || {};
      const hit = looksLikeMedia(details, headers);
      if (hit) {
        seq += 1;
        const length = Number(headers['content-length'] || headers['Content-Length'] || 0) || 0;
        const row = pushOnce({
          id: 'm-' + seq,
          url: details.url,
          kind: hit.kind,
          mime: hit.type,
          size: length,
          at: Date.now()
        });
        emit(row);
      }
      callback({ cancel: false, responseHeaders: headers });
    });
    /* 3.7.0 BUG-NET-14：挂载成功后登记，失败时保留"未挂载"状态，下次还能重试 */
    hooked.add(ses);
  } catch (err) {
    log.error('媒体嗅探挂载失败', err && err.message);
    return false;
  }
  return true;
}

function list() {
  /* 3.7.0 BUG-NET-13：列表对外输出前先做一次老化 */
  prune();
  return rows.slice();
}

function find(id) {
  return rows.find((row) => row.id === id) || null;
}

function clear() {
  rows.length = 0;
  return { ok: true };
}

/* 3.7.0 BUG-SEC-3：cookieFor() 曾经对任意 URL 生效，等于给渲染进程开了一条
   "任意域名换 Cookie" 的通道（配合 ssrf 或恶意页面就能把登录态外送）。
   现在只允许两类目标：
   1) 活动服务器本身及其同域子域（NAS 的 url / lanUrl）；
   2) 显式登记的已知媒体域（官方 CDN 等），由设置项 mediaCookieHosts 维护（3.7.1 BUG-SEC-3A 起可配置）。 */
/* 3.7.1 BUG-SEC-3A：白名单此前是空 Set 且没有任何填充点，导致第三方 CDN 播放一律取不到 Cookie。
   现改为从设置项 mediaCookieHosts 读取（逗号或换行分隔的域名字符串）。 */
function normalizeMediaHost(raw) {
  let text = String(raw || '').trim().toLowerCase();
  if (!text) return '';
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, ''); /* 剥协议 */
  text = text.split('/')[0].split('?')[0].split('#')[0]; /* 剥路径、查询、锚点 */
  text = text.replace(/:\d+$/, ''); /* 剥端口 */
  text = text.replace(/^\.+/, '').replace(/\.+$/, ''); /* 剥首尾点 */
  if (!text) return '';
  /* 只保留形如域名或 IP 的合法值，避免任意字符串进入白名单比较 */
  if (!/^[a-z0-9][a-z0-9._-]*\.[a-z0-9._-]+$/.test(text)) return '';
  return text;
}

/* 每次调用现读设置：条目数量极少，省掉缓存失效逻辑，设置改完即生效 */
function mediaCookieHosts() {
  let raw = '';
  try {
    const settings = require('./store').getSettings() || {};
    raw = settings.mediaCookieHosts;
  } catch (err) { /* store 不可用时按"空白名单"处理 */ }
  const out = new Set();
  for (const piece of String(raw || '').split(/[,\n;]/)) {
    const host = normalizeMediaHost(piece);
    if (host) out.add(host);
  }
  return out;
}

function hostOf(url) {
  try {
    return new URL(String(url || '')).hostname.toLowerCase();
  } catch (err) {
    return '';
  }
}

/* 3.7.0 BUG-SEC-3：IP 字面量没有"可注册域"，拿最后两段比较会让 192.168.1.5 与任意 x.1.5 互通，
   因此 IP 目标只允许精确相等，也不再参与任何子域/注册域放宽 */
function isIpLiteral(host) {
  const raw = String(host || '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(raw)) return true;
  return raw.includes(':');
}

function activeHosts() {
  const out = new Set();
  try {
    const server = require('./store').activeServer();
    for (const raw of [server && server.url, server && server.lanUrl]) {
      const host = hostOf(raw);
      if (host) out.add(host);
    }
  } catch (err) { /* store 不可用时按"无活动服务器"处理 */ }
  return out;
}

function cookieAllowed(url) {
  const host = hostOf(url);
  if (!host) return false;
  /* 3.7.1 BUG-SEC-3A：显式登记的媒体域改为读设置项，改完设置无需重启即生效 */
  if (mediaCookieHosts().has(host)) return true;
  const hosts = activeHosts();
  if (!hosts.size) return false;
  for (const target of hosts) {
    if (host === target) return true;
    if (isIpLiteral(target) || isIpLiteral(host)) continue;
    if (host.endsWith('.' + target)) return true;
    /* 3.7.1 BUG-SEC-3B：删除"同注册域即放行"的 apex 放宽。
       此前 host 与活动服务器最后两段相同（共享 DDNS 后缀）就放行，
       同后缀下的第三方主机也能拿到 NAS 的 Cookie；现在只认精确相等与子域。 */
  }
  return false;
}

async function cookieFor(ses, url) {
  if (!ses) return '';
  if (!cookieAllowed(url)) {
    log.warn('拒绝为非活动服务器域读取 Cookie', { host: hostOf(url) });
    return '';
  }
  try {
    const cookies = await ses.cookies.get({ url });
    /* 即便域匹配，也只回传真正属于该主机的 Cookie，避免把父域 Cookie 一并带出 */
    return cookies
      .filter((item) => {
        const domain = String(item.domain || '').replace(/^\./, '').toLowerCase();
        if (!domain) return true;
        const host = hostOf(url);
        return host === domain || host.endsWith('.' + domain);
      })
      .map((item) => `${item.name}=${item.value}`).join('; ');
  } catch (err) {
    return '';
  }
}

/* 3.7.0 BUG-SEC-3：cookieAllowed 一并导出，供 IPC 层在取 Cookie 前先做来源判定 */
module.exports = { attach, setListener, list, find, clear, cookieFor, cookieAllowed };
