'use strict';
/**
 * 相册 网页模式 HTTP 服务（零外部依赖）：
 *  - IP / CIDR / 域名访问白名单守卫（不在白名单直接 403，无法打开任何页面或登录页）；
 *  - Argon2id（本机 MAC 物理地址盐值）账号密码校验 + 防爆破速率限制；
 *  - RFC 6238 TOTP 二次验证码 + 可选「信任当前设备」HttpOnly Cookie；
 *  - 默认 30 分钟无操作自动失效 + 登录页「保持登录」长会话选项；
 *  - 完整复用桌面端渲染界面与 IPC 能力（/api/rpc/:channel + /api/events SSE + /media/* Range 流媒体 + 上传/ZIP 下载）。
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const argon2id = require('./argon2id');
const totpQr = require('./totp-qr');
const tlsCert = require('./tls-cert');

const IDLE_TIMEOUT_MS = 30 * 60 * 1000;        // 默认 30 分钟无操作自动过期
const CHALLENGE_TTL_MS = 5 * 60 * 1000;        // 二次验证挑战有效期 5 分钟
const TRUSTED_DEVICE_MAX_AGE = 180 * 24 * 3600; // 信任设备有效期 180 天（秒）
const KEEP_LOGIN_MAX_AGE = 30 * 24 * 3600;      // 保持登录 Cookie 有效期 30 天（秒）

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska'
};

// 网页端禁止通过通用 RPC 直接调用的本地特权或桌面弹窗接口
const BLOCKED_RPC_CHANNELS = new Set([
  'web:status', 'web:setEnabled', 'web:setPort', 'web:setHttpsPort', 'web:setAllowPublic', 'web:setCredentials',
  'web:setup2fa', 'web:reset2fa', 'web:disable2fa', 'web:setWhitelist',
  'web:clearTrustedDevices',
  'app:revealData', 'library:add', 'library:remove', 'library:setPrimary', 'library:setBackup',
  'ai:baseUrl', 'ai:reset', 'vector:clear',
  'window:isMaximized', 'media:open', 'media:showInFolder',
  'media:import', 'media:uploadFiles', 'media:uploadFolder',
  'media:importToFolder', 'media:download',
  'models:importDialog'
]);

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin'
};

// 用户名不存在时用于常量时间校验的伪造 Argon2id 哈希，防止攻击者通过响应耗时枚举有效账号
const DUMMY_ARGON2_PHC = '$argon2id$v=19$m=16384,t=3,p=1$cGhvdG9zLWR1bW15LXNhbHQ$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/* ==================== IP / CIDR / 域名 白名单匹配 ==================== */

function normalizeRemoteIp(addr) {
  let ip = String(addr || '').trim();
  if (!ip) return '';
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const pct = ip.indexOf('%');
  if (pct >= 0) ip = ip.slice(0, pct);
  const low = ip.toLowerCase();
  if (low.startsWith('::ffff:')) {
    const tail = low.slice(7);
    if (parseIpv4Int(tail) !== null) return tail;
  }
  return low;
}

function parseIpv4Int(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || '').trim());
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2]), c = Number(m[3]), d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return null;
  return (((a << 24) >>> 0) | (b << 16) | (c << 8) | d) >>> 0;
}

function parseIpv6BigInt(ip) {
  let s = normalizeRemoteIp(ip);
  if (!s || !s.includes(':')) return null;
  const lastColon = s.lastIndexOf(':');
  if (lastColon >= 0 && s.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Int(s.slice(lastColon + 1));
    if (v4 === null) return null;
    s = s.slice(0, lastColon + 1) + ((v4 >>> 16) & 0xffff).toString(16) + ':' + (v4 & 0xffff).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? (8 - left.length - right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...new Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  let val = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    val = (val << 16n) | BigInt(parseInt(g, 16));
  }
  return val;
}

function isLoopbackIp(ipStr) {
  const ip = normalizeRemoteIp(ipStr);
  if (ip === '127.0.0.1' || ip === '::1') return true;
  const v4 = parseIpv4Int(ip);
  if (v4 !== null) return ((v4 >>> 24) & 0xff) === 127;
  const v6 = parseIpv6BigInt(ip);
  return v6 === 1n;
}

function matchCidr(ipStr, cidrStr) {
  const slash = cidrStr.indexOf('/');
  if (slash < 0) return false;
  const baseStr = cidrStr.slice(0, slash).trim();
  const prefix = Number(cidrStr.slice(slash + 1).trim());
  if (!Number.isInteger(prefix) || prefix < 0) return false;

  // IPv6 CIDR (0..128)
  if (baseStr.includes(':')) {
    if (prefix > 128) return false;
    const base6 = parseIpv6BigInt(baseStr);
    const ip6 = parseIpv6BigInt(ipStr);
    if (base6 === null || ip6 === null) return false;
    if (prefix === 0) return true;
    const shift = BigInt(128 - prefix);
    return (ip6 >> shift) === (base6 >> shift);
  }

  // IPv4 CIDR (0..32)
  if (prefix > 32) return false;
  const baseInt = parseIpv4Int(baseStr);
  const ipInt = parseIpv4Int(ipStr);
  if (baseInt === null || ipInt === null) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return ((ipInt & mask) >>> 0) === ((baseInt & mask) >>> 0);
}

function extractHostName(hostHeader) {
  let h = String(hostHeader || '').trim().toLowerCase();
  if (!h) return '';
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end >= 0 ? h.slice(1, end) : h;
  }
  const colon = h.lastIndexOf(':');
  if (colon >= 0) h = h.slice(0, colon);
  return h;
}

let _localV6Cache = { at: 0, cidrs6: [] };
function getLocalIpv6LanCidrs() {
  const now = Date.now();
  if (now - _localV6Cache.at > 30000) {
    try {
      const info = argon2id.getLocalLanInfo();
      _localV6Cache = { at: now, cidrs6: info.cidrs6 || [] };
    } catch (e) {
      _localV6Cache = { at: now, cidrs6: [] };
    }
  }
  return _localV6Cache.cidrs6;
}

function isPrivateOrLanIp(ipStr) {
  const ip = normalizeRemoteIp(ipStr);
  if (!ip) return false;
  if (isLoopbackIp(ip)) return true;
  if (ip.includes(':')) {
    const v6 = parseIpv6BigInt(ip);
    if (v6 === null) return false;
    const top16 = Number(v6 >> 112n);
    if ((top16 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA 内网
    if ((top16 & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
    // 同一路由器分配的本机局域网 /64 IPv6 前缀视为内网（异地公网 IPv6 仍视为公网）
    for (const c6 of getLocalIpv6LanCidrs()) {
      if (matchCidr(ip, c6)) return true;
    }
    return false;
  }
  const n = parseIpv4Int(ip);
  if (n === null) return false;
  const a = (n >>> 24) & 0xff;
  const b = (n >>> 16) & 0xff;
  if (a === 127) return true;                          // 127.0.0.0/8 回环
  if (a === 10) return true;                           // 10.0.0.0/8 私网
  if (a === 172 && b >= 16 && b <= 31) return true;    // 172.16.0.0/12 私网
  if (a === 192 && b === 168) return true;             // 192.168.0.0/16 私网
  if (a === 169 && b === 254) return true;             // 169.254.0.0/16 链路本地
  if (a === 100 && b >= 64 && b <= 127) return true;   // 100.64.0.0/10 共享内网/Tailscale
  return false;
}

function hasPublicClientOrigin(req) {
  const remoteIp = normalizeRemoteIp(req && req.socket && req.socket.remoteAddress);
  if (!isPrivateOrLanIp(remoteIp)) return true;
  // 若部署在反代/内网穿透之后且透传了客户端公网 IP（支持 IPv4 与 IPv6），同样识别为公网来源
  const headers = (req && req.headers) || {};
  const candidates = [];
  for (const hName of ['cf-connecting-ip', 'x-real-ip', 'x-forwarded-for']) {
    const val = headers[hName];
    if (!val) continue;
    for (const part of String(val).split(',')) {
      const cleaned = normalizeRemoteIp(part);
      if (cleaned) candidates.push(cleaned);
    }
  }
  for (const ip of candidates) {
    if ((parseIpv4Int(ip) !== null || parseIpv6BigInt(ip) !== null) && !isPrivateOrLanIp(ip)) return true;
  }
  return false;
}

function isRequestAllowed(req, whitelist, opts = {}) {
  const allowPublic = !!(opts && opts.allowPublic);
  if (!allowPublic && hasPublicClientOrigin(req)) return false;

  const list = Array.isArray(whitelist) ? whitelist : [];
  if (!list.length) return false;
  const remoteIp = normalizeRemoteIp(req.socket && req.socket.remoteAddress);
  const remoteV6 = parseIpv6BigInt(remoteIp);
  const hostName = extractHostName(req.headers && req.headers.host);
  const hostIsIp = parseIpv4Int(hostName) !== null || parseIpv6BigInt(hostName) !== null;

  for (const rawRule of list) {
    const rule = String(rawRule || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!rule) continue;
    // 1) IPv4 / IPv6 CIDR
    if (rule.includes('/')) {
      if (matchCidr(remoteIp, rule)) return true;
      continue;
    }
    // 2) 回环别名（localhost / 127.0.0.1 / ::1 互通本地回环）
    if (rule === 'localhost' || rule === '::1' || rule === '127.0.0.1') {
      if (isLoopbackIp(remoteIp)) return true;
      continue;
    }
    // 3) 精确 IPv4
    if (parseIpv4Int(rule) !== null) {
      if (remoteIp === rule) return true;
      continue;
    }
    // 4) 精确 IPv6（128 位数值等价匹配，兼容任意缩写格式）
    const ruleV6 = parseIpv6BigInt(rule);
    if (ruleV6 !== null) {
      if (remoteV6 !== null && remoteV6 === ruleV6) return true;
      continue;
    }
    // 5) 域名白名单（精确或 *.example.com 通配，且要求 Host 请求头匹配）
    if (hostName && !hostIsIp) {
      if (rule.startsWith('*.')) {
        const suffix = rule.slice(1); // .example.com
        if (hostName.endsWith(suffix) && hostName.length > suffix.length) return true;
      } else if (hostName === rule) {
        return true;
      }
    }
  }
  return false;
}

function getDefaultWhitelist() {
  const lan = argon2id.getLocalLanInfo();
  const out = ['127.0.0.1', '::1'];
  for (const c of (lan.cidrs || [])) {
    if (c && !out.includes(c)) out.push(c);
  }
  for (const c6 of ['fe80::/10', 'fc00::/7', ...(lan.cidrs6 || [])]) {
    if (c6 && !out.includes(c6)) out.push(c6);
  }
  return out;
}

/* ==================== Cookie / JSON / CRC32 / ZIP 工具 ==================== */

function parseCookies(req) {
  const raw = String((req.headers && req.headers.cookie) || '');
  const out = {};
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function buildCookie(name, value, opts = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (opts.secure) parts.push('Secure');
  if (typeof opts.maxAge === 'number') parts.push(`Max-Age=${Math.floor(opts.maxAge)}`);
  return parts.join('; ');
}

function rateLimitKeyForIp(ipStr) {
  const ip = normalizeRemoteIp(ipStr);
  if (ip.includes(':')) {
    const v6 = parseIpv6BigInt(ip);
    if (v6 !== null) return 'v6:' + (v6 >> 64n).toString(16);
  }
  return 'v4:' + ip;
}

function isSameOriginPost(req) {
  const headers = (req && req.headers) || {};
  const secFetchSite = String(headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') return false;
  const origin = String(headers.origin || '').trim();
  if (!origin) return true; // 非浏览器客户端或同源无 Origin
  try {
    const o = new URL(origin);
    const reqHost = String(headers.host || '').trim().toLowerCase();
    if (!reqHost) return false;
    return o.host.toLowerCase() === reqHost;
  } catch (e) {
    return false;
  }
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('请求体过大'));
        try { req.destroy(); } catch (e) {}
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(new Error('无效的 JSON 请求体'));
      }
    });
    req.on('error', reject);
  });
}

// 标准 IEEE 802.3 CRC-32 表（用于纯 Node Store ZIP 打包下载）
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32Stream(filePath) {
  return new Promise((resolve, reject) => {
    let crc = 0xffffffff;
    let size = 0;
    const rs = fs.createReadStream(filePath);
    rs.on('data', buf => {
      size += buf.length;
      for (let i = 0; i < buf.length; i++) {
        crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
      }
    });
    rs.on('end', () => resolve({ crc: (crc ^ 0xffffffff) >>> 0, size }));
    rs.on('error', reject);
  });
}

function dosDateTime(dateObj) {
  const d = dateObj instanceof Date ? dateObj : new Date();
  const yr = Math.max(1980, d.getFullYear());
  const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const dosDate = (((yr - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { dosTime, dosDate };
}

/** 将多个本地文件以零压缩 Store ZIP 流式写入 HTTP 响应（支持 UTF-8 中文目录与文件名）。 */
async function streamStoreZip(res, entries, zipFilename = 'photos.zip') {
  const encodedName = encodeURIComponent(zipFilename);
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="photos.zip"; filename*=UTF-8''${encodedName}`,
    'Cache-Control': 'no-store'
  });

  const centralRecords = [];
  let offset = 0;

  for (const entry of entries) {
    if (res.destroyed || res.writableEnded) return;
    let st;
    try { st = await fs.promises.stat(entry.filePath); } catch (e) { continue; }
    if (!st.isFile() || st.size > 0xffffffff) continue;
    const { crc, size } = await crc32Stream(entry.filePath);
    if (res.destroyed || res.writableEnded) return;
    const nameBuf = Buffer.from(entry.zipPath.replace(/\\/g, '/'), 'utf8');
    const { dosTime, dosDate } = dosDateTime(st.mtime);

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);         // version needed
    lfh.writeUInt16LE(0x0800, 6);     // UTF-8 filename flag
    lfh.writeUInt16LE(0, 8);          // method 0 = Store
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(size >>> 0, 18);
    lfh.writeUInt32LE(size >>> 0, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    nameBuf.copy(lfh, 30);

    res.write(lfh);
    await new Promise((resolve, reject) => {
      const rs = fs.createReadStream(entry.filePath);
      const onClose = () => { try { rs.destroy(); } catch (e) {} resolve(); };
      res.once('close', onClose);
      rs.on('data', chunk => {
        if (res.destroyed || res.writableEnded) { try { rs.destroy(); } catch (e) {} return; }
        if (!res.write(chunk)) {
          rs.pause();
          res.once('drain', () => { if (!res.destroyed) rs.resume(); });
        }
      });
      rs.on('end', () => { res.removeListener('close', onClose); resolve(); });
      rs.on('error', err => { res.removeListener('close', onClose); reject(err); });
    });

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(size >>> 0, 20);
    cdh.writeUInt32LE(size >>> 0, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset >>> 0, 42);
    nameBuf.copy(cdh, 46);
    centralRecords.push(cdh);

    offset += lfh.length + size;
  }

  const cdStart = offset;
  let cdSize = 0;
  for (const rec of centralRecords) {
    res.write(rec);
    cdSize += rec.length;
  }

  // End of Central Directory (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centralRecords.length, 8);
  eocd.writeUInt16LE(centralRecords.length, 10);
  eocd.writeUInt32LE(cdSize >>> 0, 12);
  eocd.writeUInt32LE(cdStart >>> 0, 16);
  eocd.writeUInt16LE(0, 20);
  res.end(eocd);
}

/* ==================== 登录页 HTML ==================== */

function renderLoginHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
  <title>登录 - 相册</title>
  <script>
    (function(){
      try {
        var t = localStorage.getItem('photos-theme') || 'system';
        var dark = t === 'dark' || (t === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
        document.documentElement.dataset.theme = dark ? 'dark' : 'light';
      } catch(e){}
    })();
  </script>
  <style>
    :root {
      --bg: #f3f5f8; --card: #ffffff; --border: rgba(15,23,42,.08);
      --text: #111827; --sub: #6b7280; --input-bg: #f8fafc; --input-bd: #d8dee9;
      --accent: #2f80ed; --accent-h: #256bd1; --err-bg: #fef2f2; --err-fg: #dc2626;
      --shadow: 0 20px 60px rgba(15,23,42,.10);
    }
    html[data-theme="dark"] {
      --bg: #000000; --card: #0c0d10; --border: rgba(255,255,255,.10);
      --text: #f3f4f6; --sub: #9ca3af; --input-bg: #14161b; --input-bd: rgba(255,255,255,.14);
      --accent: #3b82f6; --accent-h: #2563eb; --err-bg: rgba(220,38,38,.16); --err-fg: #f87171;
      --shadow: 0 24px 70px rgba(0,0,0,.65);
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0; padding: 0; height: 100%; font-family: "Microsoft YaHei UI", "Segoe UI", system-ui, sans-serif;
      background: var(--bg); color: var(--text); display: flex; align-items: center; justify-content: center;
    }
    .login-card {
      width: min(400px, 92vw); background: var(--card); border: 1px solid var(--border);
      border-radius: 18px; padding: 34px 30px 30px; box-shadow: var(--shadow);
    }
    .brand { display: flex; align-items: center; justify-content: center; gap: 10px; margin-bottom: 8px; }
    .brand-title { font-size: 22px; font-weight: 700; letter-spacing: .5px; }
    .sub { text-align: center; font-size: 13px; color: var(--sub); margin-bottom: 24px; }
    .field { margin-bottom: 14px; }
    .field label { display: block; font-size: 13px; font-weight: 500; margin-bottom: 6px; color: var(--text); }
    .field input[type="text"], .field input[type="password"] {
      width: 100%; height: 42px; padding: 0 13px; border-radius: 10px;
      border: 1px solid var(--input-bd); background: var(--input-bg); color: var(--text);
      font-size: 14px; outline: none; transition: border-color .15s, box-shadow .15s;
    }
    .field input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(47,128,237,.16); }
    @media (max-width: 768px) {
      .login-card { padding: 28px 22px 24px; border-radius: 16px; }
      .field input[type="text"], .field input[type="password"] { font-size: 16px; height: 44px; }
      .btn { height: 44px; font-size: 15px; }
    }
    .totp-input { text-align: center; letter-spacing: 8px; font-size: 20px !important; font-weight: 700; font-family: ui-monospace, monospace; }
    .check-row {
      display: flex; align-items: center; justify-content: space-between; margin: 6px 0 18px;
      font-size: 13px; color: var(--sub); user-select: none;
    }
    .check-label { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; color: var(--text); }
    .check-label input { width: 16px; height: 16px; accent-color: var(--accent); cursor: pointer; }
    .btn {
      width: 100%; height: 42px; border: 0; border-radius: 10px; background: var(--accent);
      color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; transition: background .15s, opacity .15s;
    }
    .btn:hover { background: var(--accent-h); }
    .btn:disabled { opacity: .6; cursor: not-allowed; }
    .btn-link {
      display: block; width: 100%; margin-top: 12px; background: transparent; border: 0;
      color: var(--sub); font-size: 13px; cursor: pointer; padding: 6px;
    }
    .btn-link:hover { color: var(--text); }
    .err {
      display: none; margin-bottom: 14px; padding: 10px 12px; border-radius: 10px;
      background: var(--err-bg); color: var(--err-fg); font-size: 13px; line-height: 1.45;
    }
    .err.show { display: block; }
    .hint { font-size: 12px; color: var(--sub); text-align: center; margin-top: 16px; line-height: 1.5; }
    .step { display: none; }
    .step.active { display: block; }
  </style>
</head>
<body>
  <div class="login-card">
    <div class="brand">
      <svg viewBox="24 24 60 60" width="34" height="34">
        <defs>
          <linearGradient id="wl0" x1="54" y1="24" x2="54" y2="54" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#FF9A8B"/><stop offset="1" stop-color="#FFB8A3"/></linearGradient>
          <linearGradient id="wl1" x1="54" y1="24" x2="54" y2="54" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#FFD17A"/><stop offset="1" stop-color="#FFE2A6"/></linearGradient>
          <linearGradient id="wl2" x1="54" y1="24" x2="54" y2="54" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#8EE2B8"/><stop offset="1" stop-color="#B2EDD0"/></linearGradient>
          <linearGradient id="wl3" x1="54" y1="24" x2="54" y2="54" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#7ED4F7"/><stop offset="1" stop-color="#A8E4FA"/></linearGradient>
          <linearGradient id="wl4" x1="54" y1="24" x2="54" y2="54" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#8EB3FF"/><stop offset="1" stop-color="#B5CEFF"/></linearGradient>
          <linearGradient id="wl5" x1="54" y1="24" x2="54" y2="54" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#C4A6FF"/><stop offset="1" stop-color="#DAC5FF"/></linearGradient>
        </defs>
        <g transform="rotate(0 54 54)"><path fill="url(#wl0)" fill-opacity="0.88" d="M54,24 A12.6,12.6 0 0,1 66.6,36.6 L66.6,41.4 A12.6,12.6 0 0,1 41.4,41.4 L41.4,36.6 A12.6,12.6 0 0,1 54,24 Z"/></g>
        <g transform="rotate(60 54 54)"><path fill="url(#wl1)" fill-opacity="0.88" d="M54,24 A12.6,12.6 0 0,1 66.6,36.6 L66.6,41.4 A12.6,12.6 0 0,1 41.4,41.4 L41.4,36.6 A12.6,12.6 0 0,1 54,24 Z"/></g>
        <g transform="rotate(120 54 54)"><path fill="url(#wl2)" fill-opacity="0.88" d="M54,24 A12.6,12.6 0 0,1 66.6,36.6 L66.6,41.4 A12.6,12.6 0 0,1 41.4,41.4 L41.4,36.6 A12.6,12.6 0 0,1 54,24 Z"/></g>
        <g transform="rotate(180 54 54)"><path fill="url(#wl3)" fill-opacity="0.88" d="M54,24 A12.6,12.6 0 0,1 66.6,36.6 L66.6,41.4 A12.6,12.6 0 0,1 41.4,41.4 L41.4,36.6 A12.6,12.6 0 0,1 54,24 Z"/></g>
        <g transform="rotate(240 54 54)"><path fill="url(#wl4)" fill-opacity="0.88" d="M54,24 A12.6,12.6 0 0,1 66.6,36.6 L66.6,41.4 A12.6,12.6 0 0,1 41.4,41.4 L41.4,36.6 A12.6,12.6 0 0,1 54,24 Z"/></g>
        <g transform="rotate(300 54 54)"><path fill="url(#wl5)" fill-opacity="0.88" d="M54,24 A12.6,12.6 0 0,1 66.6,36.6 L66.6,41.4 A12.6,12.6 0 0,1 41.4,41.4 L41.4,36.6 A12.6,12.6 0 0,1 54,24 Z"/></g>
        <circle cx="54" cy="54" r="5.8" fill="#FFFFFF" fill-opacity="0.92"/>
      </svg>
      <span class="brand-title">相册</span>
    </div>
    <div class="sub" id="subTitle">网页模式安全登录</div>
    <div class="err" id="errBox"></div>

    <form id="step1" class="step active" autocomplete="on">
      <div class="field">
        <label for="u">账号</label>
        <input id="u" name="username" type="text" placeholder="请输入账号" autocomplete="username" required autofocus>
      </div>
      <div class="field">
        <label for="p">密码</label>
        <input id="p" name="password" type="password" placeholder="请输入密码" autocomplete="current-password" required>
      </div>
      <div class="check-row">
        <label class="check-label"><input type="checkbox" id="keepLogin"><span>保持登录</span></label>
        <span>默认 30 分钟无操作失效</span>
      </div>
      <button class="btn" type="submit" id="btnLogin">登录</button>
    </form>

    <form id="step2" class="step" autocomplete="off">
      <div class="field">
        <label for="code">二次验证码（6 位动态码）</label>
        <input id="code" class="totp-input" type="text" inputmode="numeric" maxlength="6" placeholder="000000" required>
      </div>
      <div class="check-row">
        <label class="check-label"><input type="checkbox" id="trustDevice"><span>信任当前设备（下次免输验证码）</span></label>
      </div>
      <button class="btn" type="submit" id="btnVerify">验证并登录</button>
      <button class="btn-link" type="button" id="btnBack">← 返回账号密码登录</button>
    </form>
  </div>

  <script>
    (function(){
      var errBox = document.getElementById('errBox');
      var step1 = document.getElementById('step1');
      var step2 = document.getElementById('step2');
      var subTitle = document.getElementById('subTitle');
      var challengeToken = '';

      function showErr(msg) {
        if (!msg) { errBox.classList.remove('show'); errBox.textContent = ''; return; }
        errBox.textContent = msg;
        errBox.classList.add('show');
      }

      step1.addEventListener('submit', async function(e) {
        e.preventDefault();
        showErr('');
        var btn = document.getElementById('btnLogin');
        btn.disabled = true; btn.textContent = '验证中...';
        try {
          var res = await fetch('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              username: document.getElementById('u').value.trim(),
              password: document.getElementById('p').value,
              keepLoggedIn: document.getElementById('keepLogin').checked
            })
          });
          var data = await res.json().catch(function(){ return { ok: false, error: '请求失败' }; });
          if (!data || !data.ok) {
            showErr((data && data.error) || '账号或密码错误');
            return;
          }
          if (data.require2fa) {
            challengeToken = data.challengeToken || '';
            step1.classList.remove('active');
            step2.classList.add('active');
            subTitle.textContent = '请输入验证器 App 中的 6 位动态码';
            var codeEl = document.getElementById('code');
            codeEl.value = '';
            setTimeout(function(){ codeEl.focus(); }, 30);
            return;
          }
          location.replace('/');
        } catch (err) {
          showErr('网络连接失败，请稍后重试');
        } finally {
          btn.disabled = false; btn.textContent = '登录';
        }
      });

      step2.addEventListener('submit', async function(e) {
        e.preventDefault();
        showErr('');
        var btn = document.getElementById('btnVerify');
        btn.disabled = true; btn.textContent = '校验中...';
        try {
          var res = await fetch('/api/auth/verify-2fa', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              challengeToken: challengeToken,
              code: document.getElementById('code').value.trim(),
              trustDevice: document.getElementById('trustDevice').checked
            })
          });
          var data = await res.json().catch(function(){ return { ok: false, error: '验证失败' }; });
          if (!data || !data.ok) {
            showErr((data && data.error) || '二次验证码错误或已过期');
            return;
          }
          location.replace('/');
        } catch (err) {
          showErr('网络连接失败，请稍后重试');
        } finally {
          btn.disabled = false; btn.textContent = '验证并登录';
        }
      });

      document.getElementById('btnBack').addEventListener('click', function() {
        challengeToken = '';
        showErr('');
        step2.classList.remove('active');
        step1.classList.add('active');
        subTitle.textContent = '网页模式安全登录';
      });
    })();
  </script>
</body>
</html>`;
}

/* ==================== WebServer 主类 ==================== */

class PhotoWebServer {
  constructor(deps) {
    this.store = deps.store;
    this.rendererDir = deps.rendererDir;
    this.invokeRpc = deps.invokeRpc;             // async (channel, args) => result
    this.resolveMedia = deps.resolveMedia;       // async (kind, tail) => { filePath, mimeType } | null
    this.isAllowedMediaFile = deps.isAllowedMediaFile || (p => (p && fs.existsSync(p) ? p : null));
    this.handleUploadFile = deps.handleUploadFile; // async (fileInfo) => { added }
    this.handleImportModelZip = deps.handleImportModelZip || null; // async (zipPath, type) => status
    this.sanitizeWinName = deps.sanitizeWinName || (s => String(s || 'file').replace(/[<>:"/\\|?*]/g, '_'));
    this.videoTranscoder = deps.videoTranscoder || null;
    this.server = null;
    this.httpsServer = null;
    this.port = 27182;
    this.httpsPort = 27183;
    this.running = false;
    this.httpsRunning = false;
    this.userDataDir = deps.userDataDir || (deps.store && deps.store.userData) || null;
    this.sessions = new Map();     // sid -> { username, keepLoggedIn, createdAt, lastActivity }
    this.challenges = new Map();   // token -> { username, keepLoggedIn, expiresAt, ip }
    this.sseClients = new Set();   // Set<http.ServerResponse>
    this.rateLimits = new Map();   // ip -> { count, resetAt }
    this.usedTotpSteps = new Map();// step -> expiresAt（防同时间窗重放）
    this._sweepTimer = null;
  }

  _getWebAuth() {
    if (!this.store.data.webAuth || typeof this.store.data.webAuth !== 'object') {
      this.store.data.webAuth = {
        username: '',
        passwordHash: '',
        macSalt: '',
        totpEnabled: false,
        totpSecret: '',
        totpQrShown: false,
        trustedDevices: [],
        persistentSessions: []
      };
    }
    const wa = this.store.data.webAuth;
    if (!Array.isArray(wa.trustedDevices)) wa.trustedDevices = [];
    if (!Array.isArray(wa.persistentSessions)) wa.persistentSessions = [];
    return wa;
  }

  _getAllowPublic() {
    const s = (this.store && this.store.data && this.store.data.settings) || {};
    return !!s.webAllowPublic;
  }

  _getWhitelist() {
    const s = (this.store && this.store.data && this.store.data.settings) || {};
    if (Array.isArray(s.webWhitelist) && s.webWhitelist.length) return s.webWhitelist;
    return getDefaultWhitelist();
  }

  /** 将桌面端实时事件广播给所有已认证的网页端 SSE 连接。 */
  broadcast(eventName, payload) {
    if (!this.sseClients.size) return;
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload === undefined ? null : payload)}\n\n`;
    for (const res of [...this.sseClients]) {
      try { res.write(msg); } catch (e) { this.sseClients.delete(res); }
    }
  }

  /** 密码修改或 2FA 重置时立即吊销所有网页端会话（可选同时清除信任设备）。 */
  revokeAllSessions(clearTrusted = false) {
    this.sessions.clear();
    this.challenges.clear();
    const wa = this._getWebAuth();
    wa.persistentSessions = [];
    if (clearTrusted) wa.trustedDevices = [];
    for (const res of [...this.sseClients]) {
      try { res.end(); } catch (e) {}
      this.sseClients.delete(res);
    }
  }

  _createSession(username, keepLoggedIn) {
    if (this.sessions.size >= 200) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey) this.sessions.delete(oldestKey);
    }
    const sid = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    const sess = { username, keepLoggedIn: !!keepLoggedIn, createdAt: now, lastActivity: now };
    this.sessions.set(sid, sess);
    if (keepLoggedIn) {
      const wa = this._getWebAuth();
      const hash = sha256Hex(sid);
      wa.persistentSessions.push({ hash, username, createdAt: now });
      if (wa.persistentSessions.length > 20) wa.persistentSessions = wa.persistentSessions.slice(-20);
      this.store.save();
    }
    return { sid, sess };
  }

  _getSession(req, { touch = true } = {}) {
    const cookies = parseCookies(req);
    const sid = cookies.papp_sid;
    if (!sid) return null;
    const now = Date.now();
    let sess = this.sessions.get(sid);
    if (!sess) {
      // 尝试从持久化「保持登录」会话恢复（桌面端重启后浏览器依然无需重登）
      const wa = this._getWebAuth();
      const hash = sha256Hex(sid);
      const found = wa.persistentSessions.find(x => x && x.hash === hash && x.username === wa.username);
      if (found) {
        sess = { username: found.username, keepLoggedIn: true, createdAt: found.createdAt || now, lastActivity: now };
        this.sessions.set(sid, sess);
      }
    }
    if (!sess) return null;
    if (!sess.keepLoggedIn && (now - sess.lastActivity) > IDLE_TIMEOUT_MS) {
      this.sessions.delete(sid);
      return null;
    }
    if (touch) sess.lastActivity = now;
    return { sid, sess };
  }

  _isTrustedDevice(req) {
    const cookies = parseCookies(req);
    const td = cookies.papp_td;
    if (!td) return false;
    const hash = sha256Hex(td);
    const wa = this._getWebAuth();
    const hit = wa.trustedDevices.find(d => d && d.hash === hash);
    if (!hit) return false;
    hit.lastUsedAt = new Date().toISOString();
    return true;
  }

  _issueTrustedDeviceCookie(req) {
    const raw = crypto.randomBytes(32).toString('hex');
    const hash = sha256Hex(raw);
    const wa = this._getWebAuth();
    wa.trustedDevices.push({
      id: 'td_' + crypto.randomBytes(4).toString('hex'),
      hash,
      ua: String((req.headers && req.headers['user-agent']) || '').slice(0, 120),
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString()
    });
    if (wa.trustedDevices.length > 30) wa.trustedDevices = wa.trustedDevices.slice(-30);
    this.store.save();
    const isSecure = !!(req && req.socket && req.socket.encrypted);
    return buildCookie('papp_td', raw, { maxAge: TRUSTED_DEVICE_MAX_AGE, secure: isSecure });
  }

  _checkRateLimit(ip) {
    const key = rateLimitKeyForIp(ip);
    const now = Date.now();
    const rec = this.rateLimits.get(key);
    if (!rec || now > rec.resetAt) return true;
    return rec.count < 15;
  }

  _recordAuthFailure(ip) {
    const key = rateLimitKeyForIp(ip);
    const now = Date.now();
    if (this.rateLimits.size >= 5000 && !this.rateLimits.has(key)) {
      const first = this.rateLimits.keys().next().value;
      if (first) this.rateLimits.delete(first);
    }
    const rec = this.rateLimits.get(key);
    if (!rec || now > rec.resetAt) {
      this.rateLimits.set(key, { count: 1, resetAt: now + 5 * 60 * 1000 });
    } else {
      rec.count++;
    }
  }

  _sendJson(res, status, obj, extraHeaders = {}) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(status, Object.assign({}, SEC_HEADERS, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store'
    }, extraHeaders));
    res.end(body);
  }

  _streamFileWithRange(req, res, filePath, mimeType, extraHeaders = {}) {
    fs.stat(filePath, (err, st) => {
      if (err || !st || !st.isFile()) {
        res.writeHead(404);
        return res.end('Not Found');
      }
      const total = st.size;
      const range = req.headers && req.headers.range;
      const baseHeaders = Object.assign({}, SEC_HEADERS, {
        'Content-Type': mimeType || 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=300'
      }, extraHeaders);

      const isHead = String(req.method || 'GET').toUpperCase() === 'HEAD';
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
        if (!m) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          return res.end();
        }
        let start = m[1] ? parseInt(m[1], 10) : 0;
        let end = m[2] ? parseInt(m[2], 10) : (total - 1);
        if (!m[1] && m[2]) {
          start = Math.max(0, total - parseInt(m[2], 10));
          end = total - 1;
        }
        if (start >= total || end < start) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          return res.end();
        }
        end = Math.min(end, total - 1);
        res.writeHead(206, Object.assign(baseHeaders, {
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': end - start + 1
        }));
        if (isHead) return res.end();
        const rs = fs.createReadStream(filePath, { start, end });
        rs.on('error', () => { try { res.destroy(); } catch (e) {} });
        rs.pipe(res);
      } else {
        res.writeHead(200, Object.assign(baseHeaders, { 'Content-Length': total }));
        if (isHead) return res.end();
        const rs = fs.createReadStream(filePath);
        rs.on('error', () => { try { res.destroy(); } catch (e) {} });
        rs.pipe(res);
      }
    });
  }

  async _handleRequest(req, res) {
    try {
      // 1) 公网访问开关 + 白名单最高优先级守卫：未开启公网访问或不在白名单一律拒绝，连登录页也不能打开
      const whitelist = this._getWhitelist();
      const allowPublic = this._getAllowPublic();
      if (!isRequestAllowed(req, whitelist, { allowPublic })) {
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end('<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>403 禁止访问</title></head><body style="font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#111;color:#e5e7eb"><div style="text-align:center"><h2 style="margin:0 0 8px">403 拒绝访问</h2><p style="color:#9ca3af;margin:0;font-size:14px">当前来源未获允许访问此相册服务。</p></div></body></html>');
      }

      const urlObj = new URL(req.url || '/', 'http://localhost');
      const pathname = urlObj.pathname;
      const method = (req.method || 'GET').toUpperCase();
      const remoteIp = normalizeRemoteIp(req.socket && req.socket.remoteAddress);
      const isSecure = !!(req.socket && req.socket.encrypted);

      // 1.5) 所有 POST 写/鉴权接口强制同源检查，防范跨站请求伪造（CSRF）
      if (method === 'POST' && !isSameOriginPost(req)) {
        return this._sendJson(res, 403, { ok: false, error: '禁止跨站请求' });
      }

      // 2) 登录页 & 鉴权 API（白名单放行后免登录访问）
      if (pathname === '/login' && (method === 'GET' || method === 'HEAD')) {
        if (this._getSession(req, { touch: false })) {
          res.writeHead(302, Object.assign({}, SEC_HEADERS, { Location: '/' }));
          return res.end();
        }
        const html = Buffer.from(renderLoginHtml(), 'utf8');
        res.writeHead(200, Object.assign({}, SEC_HEADERS, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': html.length, 'Cache-Control': 'no-store' }));
        return res.end(method === 'HEAD' ? undefined : html);
      }

      if (pathname === '/api/auth/login' && method === 'POST') {
        if (!this._checkRateLimit(remoteIp)) {
          return this._sendJson(res, 429, { ok: false, error: '尝试次数过多，请 5 分钟后再试' });
        }
        const body = await readJsonBody(req, 64 * 1024);
        const wa = this._getWebAuth();
        if (!wa.username || !wa.passwordHash) {
          return this._sendJson(res, 403, { ok: false, error: '客户端尚未配置网页版账号密码' });
        }
        if (typeof body.username !== 'string' || typeof body.password !== 'string') {
          this._recordAuthFailure(remoteIp);
          return this._sendJson(res, 400, { ok: false, error: '无效的登录参数' });
        }
        const inUser = body.username.trim();
        const inPass = body.password;
        const keepLoggedIn = !!body.keepLoggedIn;
        const userBufA = Buffer.from(inUser, 'utf8');
        const userBufB = Buffer.from(wa.username, 'utf8');
        const userOk = userBufA.length === userBufB.length && crypto.timingSafeEqual(userBufA, userBufB);
        // 无论账号是否命中均执行 Argon2id 计算，杜绝耗时侧信道枚举账号
        const passOk = argon2id.verifyPassword(inPass, userOk ? wa.passwordHash : DUMMY_ARGON2_PHC) && userOk;
        if (!passOk) {
          this._recordAuthFailure(remoteIp);
          return this._sendJson(res, 401, { ok: false, error: '账号或密码错误' });
        }

        // 若开启了二次验证，先检查是否已信任当前设备
        if (wa.totpEnabled && wa.totpSecret && !this._isTrustedDevice(req)) {
          if (this.challenges.size >= 500) {
            const firstTok = this.challenges.keys().next().value;
            if (firstTok) this.challenges.delete(firstTok);
          }
          const challengeToken = crypto.randomBytes(24).toString('hex');
          this.challenges.set(challengeToken, {
            username: wa.username,
            keepLoggedIn,
            expiresAt: Date.now() + CHALLENGE_TTL_MS,
            ip: remoteIp,
            attempts: 0
          });
          return this._sendJson(res, 200, { ok: true, require2fa: true, challengeToken });
        }

        const { sid } = this._createSession(wa.username, keepLoggedIn);
        const cookie = buildCookie('papp_sid', sid, Object.assign({ secure: isSecure }, keepLoggedIn ? { maxAge: KEEP_LOGIN_MAX_AGE } : {}));
        return this._sendJson(res, 200, { ok: true, username: wa.username, keepLoggedIn }, { 'Set-Cookie': cookie });
      }

      if (pathname === '/api/auth/verify-2fa' && method === 'POST') {
        if (!this._checkRateLimit(remoteIp)) {
          return this._sendJson(res, 429, { ok: false, error: '尝试次数过多，请 5 分钟后再试' });
        }
        const body = await readJsonBody(req, 64 * 1024);
        if (typeof body.challengeToken !== 'string' || typeof body.code !== 'string') {
          this._recordAuthFailure(remoteIp);
          return this._sendJson(res, 400, { ok: false, error: '无效的验证参数' });
        }
        const token = body.challengeToken;
        const code = body.code.trim();
        const trustDevice = !!body.trustDevice;
        const ch = this.challenges.get(token);
        if (!ch || Date.now() > ch.expiresAt) {
          this.challenges.delete(token);
          return this._sendJson(res, 401, { ok: false, error: '登录会话已过期，请重新输入账号密码' });
        }
        const wa = this._getWebAuth();
        const vr = totpQr.verifyTotp(wa.totpSecret, code, 1);
        if (!vr.valid) {
          this._recordAuthFailure(remoteIp);
          ch.attempts = (ch.attempts || 0) + 1;
          if (ch.attempts >= 5) {
            this.challenges.delete(token);
            return this._sendJson(res, 401, { ok: false, error: '验证码错误次数过多，请重新登录' });
          }
          return this._sendJson(res, 401, { ok: false, error: '二次验证码错误，请重试' });
        }
        const stepKey = `${wa.totpSecret.slice(0, 8)}:${vr.step}`;
        if (this.usedTotpSteps.has(stepKey)) {
          return this._sendJson(res, 401, { ok: false, error: '该动态验证码已被使用，请等待下一次刷新' });
        }
        this.usedTotpSteps.set(stepKey, Date.now() + 90 * 1000);
        this.challenges.delete(token);

        const { sid } = this._createSession(ch.username, ch.keepLoggedIn);
        const cookies = [buildCookie('papp_sid', sid, Object.assign({ secure: isSecure }, ch.keepLoggedIn ? { maxAge: KEEP_LOGIN_MAX_AGE } : {}))];
        if (trustDevice) cookies.push(this._issueTrustedDeviceCookie(req));
        return this._sendJson(res, 200, { ok: true, username: ch.username, keepLoggedIn: ch.keepLoggedIn }, { 'Set-Cookie': cookies });
      }

      if (pathname === '/api/auth/logout' && method === 'POST') {
        const cur = this._getSession(req, { touch: false });
        if (cur) {
          this.sessions.delete(cur.sid);
          const wa = this._getWebAuth();
          const hash = sha256Hex(cur.sid);
          const prevLen = wa.persistentSessions.length;
          wa.persistentSessions = wa.persistentSessions.filter(x => x && x.hash !== hash);
          if (wa.persistentSessions.length !== prevLen) this.store.save();
        }
        return this._sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildCookie('papp_sid', '', { maxAge: 0, secure: isSecure }) });
      }

      // 3) 其余全部路径均要求已登录有效会话（?passive=1 的静默探活不刷新 30 分钟空闲计时器）
      const isPassiveCheck = pathname === '/api/auth/me' && urlObj.searchParams.get('passive') === '1';
      const auth = this._getSession(req, { touch: !isPassiveCheck });
      if (!auth) {
        if (pathname.startsWith('/api/') || pathname.startsWith('/media/')) {
          return this._sendJson(res, 401, { ok: false, error: '登录已过期，请重新登录', code: 'UNAUTHORIZED' });
        }
        res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
        return res.end();
      }

      if ((pathname === '/api/auth/me' && method === 'GET') || (pathname === '/api/auth/ping' && method === 'POST')) {
        const wa = this._getWebAuth();
        return this._sendJson(res, 200, {
          ok: true,
          data: {
            username: auth.sess.username,
            keepLoggedIn: auth.sess.keepLoggedIn,
            idleTimeoutMs: IDLE_TIMEOUT_MS,
            totpEnabled: !!wa.totpEnabled
          }
        });
      }

      // 4) SSE 实时事件流
      if (pathname === '/api/events' && method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no'
        });
        res.write(': connected\n\n');
        this.sseClients.add(res);
        const hb = setInterval(() => {
          try { res.write(': ping\n\n'); } catch (e) { clearInterval(hb); this.sseClients.delete(res); }
        }, 25000);
        if (hb.unref) hb.unref();
        req.on('close', () => {
          clearInterval(hb);
          this.sseClients.delete(res);
        });
        return;
      }

      // 5) 通用 IPC RPC 桥接
      if (pathname.startsWith('/api/rpc/') && method === 'POST') {
        const channel = decodeURIComponent(pathname.slice('/api/rpc/'.length));
        if (!channel || BLOCKED_RPC_CHANNELS.has(channel) || channel.startsWith('web:')) {
          return this._sendJson(res, 403, { ok: false, error: '网页端不支持此操作' });
        }
        const body = await readJsonBody(req, 16 * 1024 * 1024);
        const args = Array.isArray(body && body.args) ? body.args : [];
        const result = await this.invokeRpc(channel, args);
        return this._sendJson(res, 200, result === undefined ? { ok: true, data: null } : result);
      }

      // 6) 网页端上传（单文件流式接收，支持文件与文件夹相对路径上传）
      if (pathname === '/api/upload' && method === 'POST') {
        const safeDec = v => { try { return decodeURIComponent(String(v || '')); } catch (e) { return String(v || ''); } };
        const rawName = safeDec(req.headers['x-file-name'] || 'upload.bin') || 'upload.bin';
        const relPath = safeDec(req.headers['x-rel-path'] || '');
        const folderAlbumId = safeDec(req.headers['x-folder-album-id'] || '');
        const lastMod = Number(req.headers['x-last-modified'] || 0) || 0;
        const result = await this.handleUploadFile({ req, fileName: rawName, relPath, folderAlbumId, lastModified: lastMod });
        return this._sendJson(res, result && result.ok ? 200 : 400, result || { ok: false, error: '上传失败' });
      }

      // 6b) 网页端导入 AI 模型包（仅限 PC 网页版，严格禁止移动端导入）
      if (pathname === '/api/models/import' && method === 'POST') {
        const ua = String(req.headers['user-agent'] || '');
        const scopeHdr = String(req.headers['x-client-scope'] || '').toLowerCase();
        if (scopeHdr === 'mobile' || /Android|iPhone|iPad|iPod|Mobile/i.test(ua)) {
          return this._sendJson(res, 403, { ok: false, error: '移动端不支持导入模型包，请在电脑客户端或 PC 网页版中操作' });
        }
        const type = String(urlObj.searchParams.get('type') || '').toLowerCase();
        if (type !== 'face' && type !== 'scene') {
          return this._sendJson(res, 400, { ok: false, error: '无效的模型包类型' });
        }
        if (!this.handleImportModelZip) {
          return this._sendJson(res, 503, { ok: false, error: '模型导入服务未就绪' });
        }
        const os = require('os');
        const tmpZip = path.join(os.tmpdir(), `photos-model-${type}-${crypto.randomBytes(8).toString('hex')}.zip`);
        const MAX_ZIP_BYTES = 1700 * 1024 * 1024;
        try {
          await new Promise((resolve, reject) => {
            let received = 0;
            const out = fs.createWriteStream(tmpZip);
            const fail = err => {
              try { out.destroy(); } catch (e) {}
              reject(err);
            };
            req.on('data', chunk => {
              received += chunk.length;
              if (received > MAX_ZIP_BYTES) {
                req.destroy();
                fail(new Error('模型包文件过大，超出允许上限'));
              }
            });
            req.on('error', fail);
            req.on('aborted', () => fail(new Error('上传已中断')));
            out.on('error', fail);
            out.on('finish', resolve);
            req.pipe(out);
          });
          const status = await this.handleImportModelZip(tmpZip, type);
          return this._sendJson(res, 200, { ok: true, data: { status } });
        } catch (err) {
          return this._sendJson(res, 400, { ok: false, error: (err && err.message) || '模型包导入失败' });
        } finally {
          try { if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip); } catch (e) {}
        }
      }

      // 7) 网页端下载（单文件直下，多文件/分组自动流式 Store ZIP）
      if (pathname === '/api/download' && method === 'POST') {
        const payload = await readJsonBody(req, 4 * 1024 * 1024);
        await this.store.ready;
        const mediaMap = this.store.data.media || {};
        const rawGroups = Array.isArray(payload.groups) ? payload.groups : null;
        const rawIds = Array.isArray(payload.ids) ? payload.ids : [];
        const entries = [];
        const usedZipPaths = new Set();
        const allocZipPath = (dir, name) => {
          const cleanName = this.sanitizeWinName(name, 'file');
          const parsed = path.parse(cleanName);
          let cand = dir ? `${dir}/${parsed.name}${parsed.ext}` : `${parsed.name}${parsed.ext}`;
          let idx = 1;
          while (usedZipPaths.has(cand.toLowerCase())) {
            const alt = `${parsed.name} (${idx++})${parsed.ext}`;
            cand = dir ? `${dir}/${alt}` : alt;
          }
          usedZipPaths.add(cand.toLowerCase());
          return cand;
        };

        if (rawGroups && rawGroups.length) {
          for (const g of rawGroups) {
            const gDir = this.sanitizeWinName(g && g.name, '未命名');
            for (const id of [...new Set(Array.isArray(g && g.ids) ? g.ids : [])]) {
              const m = mediaMap[id];
              const safePath = m && m.path ? this.isAllowedMediaFile(m.path) : null;
              if (!safePath) continue;
              entries.push({ filePath: safePath, fileName: m.name || path.basename(safePath), zipPath: allocZipPath(gDir, m.name || path.basename(safePath)) });
            }
          }
        } else {
          for (const id of [...new Set(rawIds)]) {
            const m = mediaMap[id];
            const safePath = m && m.path ? this.isAllowedMediaFile(m.path) : null;
            if (!safePath) continue;
            entries.push({ filePath: safePath, fileName: m.name || path.basename(safePath), zipPath: allocZipPath('', m.name || path.basename(safePath)) });
          }
        }
        if (!entries.length) {
          return this._sendJson(res, 404, { ok: false, error: '没有可下载的照片或视频' });
        }
        if (entries.length === 1 && (!rawGroups || !rawGroups.length)) {
          const one = entries[0];
          const ext = path.extname(one.filePath).toLowerCase();
          const mime = MIME_MAP[ext] || 'application/octet-stream';
          const enc = encodeURIComponent(one.fileName);
          return this._streamFileWithRange(req, res, one.filePath, mime, {
            'Content-Disposition': `attachment; filename="download${ext || ''}"; filename*=UTF-8''${enc}`,
            'Cache-Control': 'no-store'
          });
        }
        const zipName = (rawGroups && rawGroups.length === 1 && rawGroups[0].name)
          ? `${this.sanitizeWinName(rawGroups[0].name, '相册下载')}.zip`
          : `相册下载_${entries.length}项.zip`;
        await streamStoreZip(res, entries, zipName);
        return;
      }

      // 8) 视频实时转码流式接口（移动端网页版降分辨率省带宽：支持硬解/硬编与自动软解兜底）
      if (pathname.startsWith('/media/transcode/') && (method === 'GET' || method === 'HEAD')) {
        if (!this.videoTranscoder) {
          res.writeHead(503);
          return res.end('Transcoder Unavailable');
        }
        const parts = pathname.slice('/media/transcode/'.length).split('/').filter(Boolean);
        if (parts.length !== 2) { res.writeHead(404); return res.end('Not Found'); }
        const [mediaId, quality] = parts;
        if (!/^[a-f0-9]{16}$/i.test(mediaId)) { res.writeHead(400); return res.end('Bad Request'); }
        await this.store.ready;
        const m = this.store.data.media && this.store.data.media[mediaId];
        const safePath = m && m.path ? this.isAllowedMediaFile(m.path) : null;
        if (!safePath) { res.writeHead(404); return res.end('Not Found'); }
        const startSec = Number(urlObj.searchParams.get('start') || 0) || 0;
        const cid = String(urlObj.searchParams.get('cid') || '').slice(0, 24);
        const sessionKey = `${auth.sid}:${cid || 'main'}`;
        return await this.videoTranscoder.streamTranscode(req, res, safePath, {
          quality,
          startSec,
          sessionKey,
          headers: SEC_HEADERS
        });
      }

      // 8b) iOS Safari 原生 HLS 实时转码接口（index.m3u8 与 seg_NNNNN.ts）
      if (pathname.startsWith('/media/transcode-hls/') && (method === 'GET' || method === 'HEAD')) {
        if (!this.videoTranscoder) {
          res.writeHead(503);
          return res.end('Transcoder Unavailable');
        }
        const parts = pathname.slice('/media/transcode-hls/'.length).split('/').filter(Boolean);
        if (parts.length !== 3) { res.writeHead(404); return res.end('Not Found'); }
        const [mediaId, quality, fileName] = parts;
        if (!/^[a-f0-9]{16}$/i.test(mediaId)) { res.writeHead(400); return res.end('Bad Request'); }
        await this.store.ready;
        const m = this.store.data.media && this.store.data.media[mediaId];
        const safePath = m && m.path ? this.isAllowedMediaFile(m.path) : null;
        if (!safePath) { res.writeHead(404); return res.end('Not Found'); }
        const startSec = Number(urlObj.searchParams.get('start') || 0) || 0;
        const sessionKey = `hls:${auth.sid}`;
        return await this.videoTranscoder.serveHls(req, res, safePath, {
          mediaId,
          quality,
          fileName,
          startSec,
          sessionKey,
          headers: SEC_HEADERS
        });
      }

      // 8c) 媒体流式接口（复用主进程协议解析与安全边界，支持 HTTP 206 Range 视频拖拽）
      if (pathname.startsWith('/media/') && (method === 'GET' || method === 'HEAD')) {
        const rest = pathname.slice('/media/'.length);
        const slash = rest.indexOf('/');
        if (slash <= 0) { res.writeHead(404); return res.end(); }
        const kind = rest.slice(0, slash);
        const tail = rest.slice(slash + 1);
        const resolved = await this.resolveMedia(kind, tail);
        if (!resolved || !resolved.filePath) {
          res.writeHead(404);
          return res.end('Not Found');
        }
        return this._streamFileWithRange(req, res, resolved.filePath, resolved.mimeType);
      }

      // 9) 前端入口与静态资源
      if ((pathname === '/' || pathname === '/index.html') && (method === 'GET' || method === 'HEAD')) {
        let html = await fs.promises.readFile(path.join(this.rendererDir, 'index.html'), 'utf8');
        // 网页模式补齐 viewport-fit=cover 适配刘海屏与底部手势条，并在 app.js 前注入 web-api.js
        html = html.replace(
          'content="width=device-width, initial-scale=1.0"',
          'content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover"'
        );
        html = html.replace('<script src="app.js"></script>', '<script src="/web-api.js"></script>\n  <script src="app.js"></script>');
        const buf = Buffer.from(html, 'utf8');
        res.writeHead(200, Object.assign({}, SEC_HEADERS, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store' }));
        return res.end(method === 'HEAD' ? undefined : buf);
      }

      if (method === 'GET' && /^\/(?:styles\.css|app\.js|ai\.js|web-api\.js)$/.test(pathname)) {
        const fp = path.join(this.rendererDir, pathname.slice(1));
        if (!fs.existsSync(fp)) { res.writeHead(404); return res.end('Not Found'); }
        const ext = path.extname(fp).toLowerCase();
        const buf = await fs.promises.readFile(fp);
        res.writeHead(200, Object.assign({}, SEC_HEADERS, { 'Content-Type': MIME_MAP[ext] || 'application/octet-stream', 'Content-Length': buf.length, 'Cache-Control': 'no-cache' }));
        return res.end(buf);
      }

      if (pathname === '/favicon.ico') {
        const icoPath = path.join(__dirname, '..', 'build', 'icons', 'icon.ico');
        try {
          if (fs.existsSync(icoPath)) {
            const buf = await fs.promises.readFile(icoPath);
            res.writeHead(200, Object.assign({}, SEC_HEADERS, { 'Content-Type': 'image/x-icon', 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=86400' }));
            return res.end(method === 'HEAD' ? undefined : buf);
          }
        } catch (e) {}
        res.writeHead(204);
        return res.end();
      }

      res.writeHead(404);
      res.end('Not Found');
    } catch (err) {
      console.error('[web] request error:', err && err.message || err);
      if (!res.headersSent) {
        this._sendJson(res, 500, { ok: false, error: (err && err.message) || '服务器内部错误' });
      } else {
        try { res.end(); } catch (e) {}
      }
    }
  }

  _buildTlsOptions() {
    const lan = argon2id.getLocalLanInfo();
    const ips = [
      '127.0.0.1',
      '::1',
      ...(lan.ips || []).map(x => x.ip).filter(Boolean),
      ...(lan.ipv6s || []).filter(x => !x.isLinkLocal).map(x => x.ip).filter(Boolean)
    ];
    const wl = this._getWhitelist();
    const dnsNames = ['localhost'];
    for (const rule of wl) {
      const r = String(rule || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
      if (!r || r.includes('/') || parseIpv4Int(r) !== null || parseIpv6BigInt(r) !== null) continue;
      dnsNames.push(r);
    }
    if (this.userDataDir) {
      return tlsCert.ensureTlsCredentials(this.userDataDir, { ips, dnsNames });
    }
    return tlsCert.generateSelfSignedCert({ ips, dnsNames });
  }

  async start(port = 27182, httpsPort = 27183) {
    const targetHttp = Number(port) || 27182;
    const targetHttps = Number(httpsPort) || 27183;
    if (targetHttp === targetHttps) {
      throw new Error('HTTP 端口与 HTTPS 端口不能相同');
    }
    if (this.server && this.httpsServer && this.running && this.httpsRunning &&
        this.port === targetHttp && this.httpsPort === targetHttps) {
      return { port: this.port, httpsPort: this.httpsPort, running: true, httpsRunning: true };
    }
    if (this.server || this.httpsServer) {
      await this.stop();
    }

    // 优先使用双栈监听（:: + ipv6Only:false），同时接管 IPv4 与 IPv6（内网/外网）；若系统禁用 IPv6 则自动回退 0.0.0.0
    const listenDualStack = (srv, p) => new Promise((resolve, reject) => {
      const tryBind = (opts, allowFallback) => {
        const onErr = err => {
          srv.removeListener('listening', onOk);
          if (allowFallback && err && (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL' || err.code === 'EINVAL')) {
            return tryBind({ port: p, host: '0.0.0.0' }, false);
          }
          reject(err);
        };
        const onOk = () => {
          srv.removeListener('error', onErr);
          resolve();
        };
        srv.once('error', onErr);
        srv.once('listening', onOk);
        srv.listen(opts);
      };
      tryBind({ port: p, host: '::', ipv6Only: false }, true);
    });

    const httpSrv = http.createServer((req, res) => {
      this._handleRequest(req, res).catch(() => {});
    });
    await listenDualStack(httpSrv, targetHttp);
    httpSrv.on('error', err => console.error('[web-http] server error:', err && err.message || err));

    let httpsSrv = null;
    try {
      const creds = this._buildTlsOptions();
      httpsSrv = https.createServer({ key: creds.key, cert: creds.cert }, (req, res) => {
        this._handleRequest(req, res).catch(() => {});
      });
      await listenDualStack(httpsSrv, targetHttps);
      httpsSrv.on('error', err => console.error('[web-https] server error:', err && err.message || err));
    } catch (err) {
      // HTTPS 端口绑定失败时回滚已启动的 HTTP 服务，避免半启动状态
      try { if (typeof httpSrv.closeAllConnections === 'function') httpSrv.closeAllConnections(); } catch (e) {}
      await new Promise(r => httpSrv.close(() => r()));
      err.isHttpsPort = true;
      throw err;
    }

    this.server = httpSrv;
    this.httpsServer = httpsSrv;
    this.port = targetHttp;
    this.httpsPort = targetHttps;
    this.running = true;
    this.httpsRunning = true;
    this._startSweeper();
    console.log(`[web] 网页模式双栈服务已启动（IPv4+IPv6），HTTP [::]:${targetHttp} / HTTPS [::]:${targetHttps}`);
    return { port: targetHttp, httpsPort: targetHttps, running: true, httpsRunning: true };
  }

  _startSweeper() {
    if (this._sweepTimer) clearInterval(this._sweepTimer);
    this._sweepTimer = setInterval(() => {
      const now = Date.now();
      for (const [sid, s] of this.sessions) {
        if (!s.keepLoggedIn && (now - s.lastActivity) > IDLE_TIMEOUT_MS) this.sessions.delete(sid);
      }
      for (const [tok, ch] of this.challenges) {
        if (now > ch.expiresAt) this.challenges.delete(tok);
      }
      for (const [k, exp] of this.usedTotpSteps) {
        if (now > exp) this.usedTotpSteps.delete(k);
      }
      for (const [ip, rl] of this.rateLimits) {
        if (now > rl.resetAt) this.rateLimits.delete(ip);
      }
    }, 60 * 1000);
    if (this._sweepTimer.unref) this._sweepTimer.unref();
  }

  async stop() {
    if (this._sweepTimer) { clearInterval(this._sweepTimer); this._sweepTimer = null; }
    if (this.videoTranscoder) {
      try { this.videoTranscoder.stopAll(); } catch (e) {}
    }
    for (const res of [...this.sseClients]) {
      try { res.end(); } catch (e) {}
      this.sseClients.delete(res);
    }
    const closeOne = srv => new Promise(resolve => {
      if (!srv) return resolve();
      try { if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections(); } catch (e) {}
      srv.close(() => resolve());
    });
    const s1 = this.server;
    const s2 = this.httpsServer;
    this.server = null;
    this.httpsServer = null;
    this.running = false;
    this.httpsRunning = false;
    if (s1 || s2) {
      await Promise.all([closeOne(s1), closeOne(s2)]);
      console.log('[web] 网页模式服务已停止');
    }
  }
}

module.exports = {
  PhotoWebServer,
  isRequestAllowed,
  isPrivateOrLanIp,
  hasPublicClientOrigin,
  parseIpv6BigInt,
  matchCidr,
  getDefaultWhitelist,
  normalizeRemoteIp,
  IDLE_TIMEOUT_MS
};
