'use strict';

/*
 * P1-7 请求头 / 跨域统一收敛
 * 统一在一个 onBeforeSendHeaders 里做 UA 兜底与媒体请求头规整：
 * - Electron 的 ses.webRequest 同一事件只保留最后一个回调，因此必须集中挂载（WeakSet 防重复）；
 * - onHeadersReceived 由 media.js 独占（媒体嗅探），本模块不重复挂载，避免互相覆盖；
 * - 页面已带的自定义业务头（例如 NAS 的鉴权头、防盗链头）原样保留，不删除、不改名。
 */
const log = require('./logger').create('headers');
const store = require('./store');

/* 3.7.0 BUG-NET-11：UA 里写死 Chrome/124.0 会随 Electron 升级越来越假，
   部分网关按 UA 版本走兼容分支，这里直接带出真实内核版本 */
const CHROME_MAJOR = String((process.versions && process.versions.chrome) || '124').split('.')[0];
const UA = 'Mozilla/5.0 (FNOS Desktop) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + CHROME_MAJOR + ' Safari/537.36';
const MEDIA_RE = /\.(m3u8|flv|mp4|mkv|mpd|aac|flac|mp3)(\?|#|$)/i;
/* 3.7.0 BUG-NET-11：.ts 单独判定。源码文件、TypeScript 模块也叫 xxx.ts，
   只有分片形态（文件名带序号 + 媒体类资源）才当作 HLS 分片 */
const SEGMENT_TS_RE = /(?:^|\/)[^/?#]*\d+\.ts(\?|#|$)/i;
const hooked = new WeakSet();

/* 3.7.0 BUG-NET-11：缓存头规整只对我们自己的服务器/容器生效。
   原来对所有站点一视同仁，等于顺手改写了第三方站点的缓存语义 */
const NATIVE_HOSTS_TTL = 5000;
let nativeHosts = { at: 0, set: new Set() };

function hostOf(url) {
  try {
    return String(new URL(url).hostname || '').toLowerCase();
  } catch (err) {
    return '';
  }
}

function nativeHostSet() {
  const now = Date.now();
  if (now - nativeHosts.at < NATIVE_HOSTS_TTL) return nativeHosts.set;
  const set = new Set();
  try {
    (store.listServers() || []).forEach((server) => {
      if (!server) return;
      ['url', 'lanUrl'].forEach((key) => {
        const host = hostOf(server[key]);
        if (host) set.add(host);
      });
    });
  } catch (err) { /* ignore */ }
  nativeHosts = { at: now, set };
  return set;
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch (err) {
    return '';
  }
}

function attach(ses) {
  if (!ses || hooked.has(ses)) return false;
  try {
    ses.webRequest.onBeforeSendHeaders({ urls: ['*://*/*'] }, (details, callback) => {
      const headers = Object.assign({}, details.requestHeaders || {});
      const url = String(details.url || '');
      if (!headers['User-Agent'] && !headers['user-agent']) headers['User-Agent'] = UA;
      /* 3.7.0 BUG-NET-11：不是自己的服务器就直接放行，别去动别人的请求头 */
      if (!nativeHostSet().has(hostOf(url))) {
        callback({ requestHeaders: headers });
        return;
      }
      const accept = String(headers['Accept'] || headers['accept'] || '');
      const resourceType = String((details && details.resourceType) || '');
      /* 3.7.0 BUG-NET-11：媒体判定同时看 URL、资源类型和 Accept，单看扩展名会误伤普通 .ts 文件 */
      const mediaType = /mpegurl|octet-stream|dash\+xml|^(video|audio)\//i.test(accept);
      const typeIsMedia = resourceType === 'media' || resourceType === 'xhr' || resourceType === 'other';
      const isMedia = MEDIA_RE.test(url) || (typeIsMedia && SEGMENT_TS_RE.test(url)) || mediaType;
      if (isMedia) {
        const origin = originOf(url);
        if (origin) {
          if (!headers['Referer'] && !headers['referer']) headers['Referer'] = origin + '/';
          if (!headers['Origin'] && !headers['origin']) headers['Origin'] = origin;
        }
        /* 关掉缓存重校验头，避免部分 NAS 网关对 If-Range / If-None-Match 回 JSON */
        delete headers['If-None-Match'];
        delete headers['If-Modified-Since'];
      }
      callback({ requestHeaders: headers });
    });
    /* 3.7.0 BUG-NET-14：挂载成功后才登记。
       原来在 try 之前 add，一次挂载失败就把会话永久标记成"已处理"，之后再也不会重试 */
    hooked.add(ses);
  } catch (err) {
    log.error('请求头收敛挂载失败', err && err.message);
    return false;
  }
  return true;
}

function attachContents(contents) {
  try {
    if (!contents || contents.isDestroyed()) return false;
    return attach(contents.session);
  } catch (err) {
    return false;
  }
}

module.exports = { attach, attachContents, UA };
