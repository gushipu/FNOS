'use strict';

/**
 * 硬件身份探针：读取飞牛 NAS 的硬件 UUID，用于判定「这台内网设备是不是当前 FN ID 对应的那台机器」。
 *
 * 背景：TLS 证书里的设备标识只能证明「同一个 TLS 端点」，无法证明「同一台物理机」
 * （NAS 重装系统会换证），也无法在局域网存在多台飞牛时给出归属结论。
 * 3.6.0 起改为硬件指纹判据：设备侧匿名开放的 `appcgi.sysinfo.getHardwareInfo`
 * 同时能从 FN 通道与内网直连取到 `bios.system.uuid`，两条路径取值相等即判定同一台物理机。
 *
 * 约束：
 * 1. 只读、匿名：不携带任何会话凭据，不触发设备风控；
 * 2. 只取白名单接口：`getHardwareInfo` / `getHostName`，其余接口需要请求体签名（errno 65534）；
 * 3. 失败一律返回 ok:false，由调用方回退人工确认，绝不据此推断归属；
 * 4. 无第三方依赖：协议层自带最小 WebSocket 客户端（握手 + 文本帧收发）。
 */

const crypto = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');

/* 单次探测默认超时：两次请求（硬件信息 + 主机名）串行，实测单次约 1s */
const DEFAULT_TIMEOUT = 4000;
/* 结果缓存：同一地址的设备 UUID 不会频繁变化，避免每次绑定都重连 */
const CACHE_TTL = 10 * 60 * 1000;
const MAX_FRAME = 1024 * 1024;
/* 3.7.0 BUG-IPC-14：单帧有上限，但分片重组后的整条消息也必须有上限，否则连续分片可以耗尽内存 */
const MAX_MESSAGE = 4 * 1024 * 1024;

const cache = new Map();

function nowMs() {
  return Date.now();
}

/**
 * 把设备地址换算成 WebSocket 连接参数：https -> wss、http -> ws，
 * 端口沿用原地址（FlyOS 的 appcgi 与页面同端口）。
 * @param {string} input 设备地址，例如 https://192.168.1.20:5667 或 https://xxx.fnos.net
 * @returns {{host:string,port:number,secure:boolean,hostHeader:string,key:string}|null}
 */
function wsTarget(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  let parsed;
  try {
    parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch (err) {
    return null;
  }
  const host = String(parsed.hostname || '').replace(/^\[|\]$/g, '');
  if (!host) return null;
  const secure = parsed.protocol !== 'http:';
  const port = Number(parsed.port) || (secure ? 443 : 80);
  return {
    host,
    port,
    secure,
    hostHeader: parsed.port ? `${host}:${parsed.port}` : host,
    key: `${secure ? 'wss' : 'ws'}://${host}:${port}`
  };
}

/** 编码一个客户端文本帧（客户端发给服务端必须加掩码） */
function encodeTextFrame(text) {
  const payload = Buffer.from(String(text), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x81;
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len, 6);
  }
  const mask = crypto.randomBytes(4);
  mask.copy(header, header.length - 4);
  const masked = Buffer.allocUnsafe(len);
  for (let index = 0; index < len; index += 1) {
    masked[index] = payload[index] ^ mask[index % 4];
  }
  return Buffer.concat([header, masked]);
}

/** 编码控制帧（pong / close），payload 不超过 125 字节 */
function encodeControlFrame(opcode, payload) {
  const body = payload || Buffer.alloc(0);
  const header = Buffer.alloc(6);
  header[0] = 0x80 | opcode;
  header[1] = 0x80 | body.length;
  const mask = crypto.randomBytes(4);
  mask.copy(header, 2);
  const masked = Buffer.allocUnsafe(body.length);
  for (let index = 0; index < body.length; index += 1) {
    masked[index] = body[index] ^ mask[index % 4];
  }
  return Buffer.concat([header, masked]);
}

/**
 * 从字节流里切出完整帧。
 * @param {Buffer} buf 已收到的字节
 * @returns {{frames:Array<{fin:boolean,opcode:number,payload:Buffer}>,rest:Buffer}|null}
 */
function readFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const first = buf[offset];
    const second = buf[offset + 1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (cursor + 2 > buf.length) break;
      length = buf.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      if (cursor + 8 > buf.length) break;
      const high = buf.readUInt32BE(cursor);
      const low = buf.readUInt32BE(cursor + 4);
      if (high !== 0) return { error: 'frame-too-large' };
      length = low;
      cursor += 8;
    }
    if (length > MAX_FRAME) return { error: 'frame-too-large' };
    let maskKey = null;
    if (masked) {
      if (cursor + 4 > buf.length) break;
      maskKey = buf.subarray(cursor, cursor + 4);
      cursor += 4;
    }
    if (cursor + length > buf.length) break;
    let payload = Buffer.from(buf.subarray(cursor, cursor + length));
    if (maskKey) {
      for (let index = 0; index < payload.length; index += 1) {
        payload[index] ^= maskKey[index % 4];
      }
    }
    frames.push({ fin, opcode, payload });
    offset = cursor + length;
  }
  return { frames, rest: buf.subarray(offset) };
}

/**
 * 最小 WebSocket 客户端：完成握手后串行发送若干请求，收到同样数量的 JSON 文本帧即返回。
 * @param {{host:string,port:number,secure:boolean,hostHeader:string,key:string}} target
 * @param {string[]} messages 依次发送的请求体
 * @param {number} timeout 整体超时（毫秒）
 * @returns {Promise<{ok:boolean,resps:string[],error?:string}>}
 */
function wsExchange(target, messages, timeout) {
  return new Promise((resolve) => {
    let settled = false;
    let socket = null;
    let buffer = Buffer.alloc(0);
    /* 3.7.0 BUG-IPC-14：分片消息重组状态 */
    let pending = Buffer.alloc(0);
    let pendingText = false;
    let handshakeDone = false;
    let sent = 0;
    const resps = [];
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        if (socket && !socket.destroyed) {
          socket.write(encodeControlFrame(0x8));
          socket.destroy();
        }
      } catch (err) {
        /* 关闭失败不影响结论 */
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, resps, error: 'timeout' }), timeout);
    const clear = () => clearTimeout(timer);

    const sendNext = () => {
      if (sent >= messages.length) return;
      socket.write(encodeTextFrame(messages[sent]));
      sent += 1;
    };

    const onData = (chunk) => {
      try {
        buffer = Buffer.concat([buffer, chunk]);
        if (!handshakeDone) {
          const end = buffer.indexOf('\r\n\r\n');
          if (end < 0) {
            if (buffer.length > 8192) {
              clear();
              finish({ ok: false, resps, error: 'bad-handshake' });
            }
            return;
          }
          const head = buffer.subarray(0, end).toString('latin1');
          buffer = buffer.subarray(end + 4);
          if (!/^HTTP\/1\.[01]\s+101/i.test(head)) {
            clear();
            finish({ ok: false, resps, error: 'handshake-rejected' });
            return;
          }
          handshakeDone = true;
          sendNext();
        }
        const parsed = readFrames(buffer);
        if (!parsed || parsed.error) {
          clear();
          finish({ ok: false, resps, error: (parsed && parsed.error) || 'frame-error' });
          return;
        }
        buffer = parsed.rest;
        parsed.frames.forEach((frame) => {
          if (settled) return;
          if (frame.opcode === 0x9) {
            socket.write(encodeControlFrame(0xa, frame.payload));
            return;
          }
          /* 3.7.0 BUG-IPC-14：pong 无需处理；控制帧不能进入消息拼接 */
          if (frame.opcode === 0xa) return;
          if (frame.opcode === 0x8) {
            clear();
            finish({ ok: false, resps, error: 'closed' });
            return;
          }
          /* 3.7.0 BUG-IPC-14：按 RFC 6455 重组分片。
             原实现遇到 fin=false 的帧直接丢弃，服务端一旦把响应拆成多帧
             （或夹带 ping），这里就永远凑不满数量，最后以 timeout 判失败。 */
          if (frame.opcode === 0x1 || frame.opcode === 0x2) {
            /* 二进制帧不是我们要的 JSON，标记为非文本分片后整体忽略 */
            pendingText = frame.opcode === 0x1;
            pending = pendingText ? Buffer.from(frame.payload) : Buffer.alloc(0);
          } else if (frame.opcode === 0x0) {
            if (!pendingText) return;
            if (pending.length + frame.payload.length > MAX_MESSAGE) {
              clear();
              finish({ ok: false, resps, error: 'message-too-large' });
              return;
            }
            pending = Buffer.concat([pending, frame.payload]);
          } else {
            return;
          }
          if (!frame.fin) return;
          if (!pendingText) {
            pending = Buffer.alloc(0);
            return;
          }
          const text = pending.toString('utf8');
          pending = Buffer.alloc(0);
          pendingText = false;
          resps.push(text);
          if (resps.length >= messages.length) {
            clear();
            finish({ ok: true, resps });
            return;
          }
          sendNext();
        });
      } catch (err) {
        clear();
        finish({ ok: false, resps, error: (err && err.message) || 'read-error' });
      }
    };

    const onError = (err) => {
      clear();
      finish({ ok: false, resps, error: (err && (err.code || err.message)) || 'socket-error' });
    };

    try {
      /* IP 地址不能作为 SNI（RFC 6066），只在域名场景带上，避免无谓告警 */
      const isIp = net.isIP(target.host) !== 0;
      socket = target.secure
        ? tls.connect({
          host: target.host,
          port: target.port,
          servername: isIp ? undefined : target.host,
          rejectUnauthorized: false
        })
        : net.connect({ host: target.host, port: target.port });
      socket.setNoDelay(true);
      socket.on('error', onError);
      socket.on('close', () => {
        if (!settled) {
          clear();
          finish({ ok: false, resps, error: 'closed' });
        }
      });
      const start = () => {
        const key = crypto.randomBytes(16).toString('base64');
        socket.write(
          [
            'GET /websocket?type=main HTTP/1.1',
            `Host: ${target.hostHeader}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${key}`,
            'Sec-WebSocket-Version: 13',
            'User-Agent: FNOS-Desktop',
            '',
            ''
          ].join('\r\n')
        );
        socket.on('data', onData);
      };
      if (target.secure) socket.once('secureConnect', start);
      else socket.once('connect', start);
    } catch (err) {
      clear();
      finish({ ok: false, resps, error: (err && err.message) || 'connect-error' });
    }
  });
}

function pick(obj, path) {
  let cursor = obj;
  for (let index = 0; index < path.length; index += 1) {
    if (!cursor || typeof cursor !== 'object') return '';
    cursor = cursor[path[index]];
  }
  return typeof cursor === 'string' ? cursor : '';
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    return null;
  }
}

/**
 * 探测一台设备的硬件身份。
 * @param {string} input 设备地址（FN 域名或内网地址）
 * @param {{timeout?:number, force?:boolean}} [options]
 * @returns {Promise<{ok:boolean,uuid:string,serial:string,boardSerial:string,model:string,hostName:string,address:string,error?:string,matchKey:string}>}
 */
async function probe(input, options) {
  const opts = options || {};
  const target = wsTarget(input);
  const empty = { ok: false, uuid: '', serial: '', boardSerial: '', model: '', hostName: '', address: String(input || ''), error: 'bad-address', matchKey: '' };
  if (!target) return empty;
  const cached = cache.get(target.key);
  if (!opts.force && cached && nowMs() - cached.at < CACHE_TTL) return cached.value;

  const timeout = Math.max(800, Number(opts.timeout) || DEFAULT_TIMEOUT);
  const messages = [
    JSON.stringify({ req: 'appcgi.sysinfo.getHardwareInfo', reqid: 'fnos-hwid' }),
    JSON.stringify({ req: 'appcgi.sysinfo.getHostName', reqid: 'fnos-host' })
  ];
  const res = await wsExchange(target, messages, timeout);
  if (!res.ok || !res.resps.length) {
    return Object.assign({}, empty, { error: res.error || 'no-response' });
  }
  const info = safeJson(res.resps[0]);
  const host = res.resps[1] ? safeJson(res.resps[1]) : null;
  if (!info || !info.data) return Object.assign({}, empty, { error: 'bad-payload' });
  const data = info.data;
  const uuid = String(pick(data, ['bios', 'system', 'uuid']) || '').trim();
  const serial = String(pick(data, ['bios', 'system', 'serialNumber']) || '').trim();
  const boardSerial = String(pick(data, ['bios', 'baseboard', 'serialNumber']) || '').trim();
  const model = String(pick(data, ['bios', 'system', 'productName']) || '').trim();
  const hostName = String((host && host.data && host.data.hostName) || '').trim();
  /* 归属判据必须是硬件 UUID：序列号可能为空或被虚拟机填占位值，只作展示 */
  const value = {
    ok: Boolean(uuid),
    uuid,
    serial,
    boardSerial,
    model,
    hostName,
    address: String(input || ''),
    error: uuid ? '' : 'no-uuid',
    matchKey: uuid.toLowerCase()
  };
  cache.set(target.key, { at: nowMs(), value });
  return value;
}

/** 清掉某个地址的硬件身份缓存（设备换机器、或用户手动重新探测时用） */
function forget(input) {
  const target = wsTarget(input);
  if (target) cache.delete(target.key);
}

function clearCache() {
  cache.clear();
}

module.exports = { probe, forget, clearCache, wsTarget };
