'use strict';
/**
 * 零外部依赖 X.509 v3 自签名 TLS 证书生成器（RSA-2048 + SHA-256 + SAN）：
 *  - 完全基于 Node.js 内置 crypto，无需系统安装 OpenSSL；
 *  - 自动将 localhost、127.0.0.1、本机所有局域网 IPv4 及白名单域名写入 SAN（subjectAltName），
 *    满足现代 Chrome / Edge / Safari / iOS / Android 对 HTTPS 证书的严格要求；
 *  - 证书持久化保存在 userData/web-tls/（若用户放入 custom-cert.pem + custom-key.pem 则优先使用自定义证书）。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/* -------------------- 极简 DER (ASN.1) 编码工具 -------------------- */

function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) { bytes.unshift(n & 0xff); n >>>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derWrap(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLen(buf.length), buf]);
}

function derSeq(items) { return derWrap(0x30, items); }
function derSet(items) { return derWrap(0x31, items); }
function derCtx(num, content, constructed = true) {
  return derWrap((constructed ? 0xa0 : 0x80) | (num & 0x1f), content);
}

function derInt(val) {
  let buf;
  if (Buffer.isBuffer(val)) {
    buf = val;
  } else {
    let n = BigInt(val);
    if (n === 0n) return derWrap(0x02, Buffer.from([0]));
    const bytes = [];
    while (n > 0n) { bytes.unshift(Number(n & 0xffn)); n >>= 8n; }
    buf = Buffer.from(bytes);
  }
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0 && (buf[start + 1] & 0x80) === 0) start++;
  buf = buf.subarray(start);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return derWrap(0x02, buf);
}

function derOid(oidStr) {
  const parts = oidStr.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    if (v === 0) { out.push(0); continue; }
    const enc = [];
    while (v > 0) { enc.unshift(v & 0x7f); v >>>= 7; }
    for (let j = 0; j < enc.length - 1; j++) enc[j] |= 0x80;
    out.push(...enc);
  }
  return derWrap(0x06, Buffer.from(out));
}

function derNull() { return Buffer.from([0x05, 0x00]); }
function derBool(v) { return Buffer.from([0x01, 0x01, v ? 0xff : 0x00]); }
function derUtf8(str) { return derWrap(0x0c, Buffer.from(String(str), 'utf8')); }
function derOctet(buf) { return derWrap(0x04, buf); }
function derBitString(buf, unusedBits = 0) {
  return derWrap(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
}

function derTime(date) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const yr = d.getUTCFullYear();
  const base = pad(d.getUTCMonth() + 1) + pad(d.getUTCDate()) +
    pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds()) + 'Z';
  if (yr >= 1950 && yr <= 2049) {
    return derWrap(0x17, Buffer.from(pad(yr % 100) + base, 'ascii')); // UTCTime
  }
  return derWrap(0x18, Buffer.from(pad(yr, 4) + base, 'ascii'));      // GeneralizedTime
}

function derName(cn) {
  return derSeq([
    derSet([derSeq([derOid('2.5.4.3'), derUtf8(cn)])]),
    derSet([derSeq([derOid('2.5.4.10'), derUtf8('Photos App Local')])])
  ]);
}

function derExt(oid, critical, valueBuf) {
  const items = [derOid(oid)];
  if (critical) items.push(derBool(true));
  items.push(derOctet(valueBuf));
  return derSeq(items);
}

function parseIpv4Bytes(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || '').trim());
  if (!m) return null;
  const arr = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (arr.some(x => x > 255)) return null;
  return Buffer.from(arr);
}

function parseIpv6Bytes(ip) {
  let s = String(ip || '').trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const pct = s.indexOf('%');
  if (pct >= 0) s = s.slice(0, pct);
  if (!s.includes(':')) return null;
  const lastColon = s.lastIndexOf(':');
  if (lastColon >= 0 && s.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Bytes(s.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    s = s.slice(0, lastColon + 1) + hi + ':' + lo;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? (8 - left.length - right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...new Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return null;
    buf.writeUInt16BE(parseInt(groups[i], 16), i * 2);
  }
  return buf;
}

function parseIpBytes(ip) {
  return parseIpv4Bytes(ip) || parseIpv6Bytes(ip);
}

function toPem(derBuf, label) {
  const b64 = derBuf.toString('base64').replace(/(.{64})/g, '$1\n').trim();
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

/** 生成标准 X.509 v3 自签名证书（RSA-2048 + SHA-256 + SAN），有效期 10 年。 */
function generateSelfSignedCert({ ips = [], dnsNames = [], commonName = 'Photos Local HTTPS' } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });

  // 随机正数 16 字节序列号（清最高位确保正整数）
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const sigAlg = derSeq([derOid('1.2.840.113549.1.1.11'), derNull()]); // sha256WithRSAEncryption
  const now = new Date();
  const notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
  const notAfter = new Date(now.getTime() + 10 * 365 * 24 * 3600 * 1000);

  // SAN 列表（DNS: dNSName [2], IP: iPAddress [7]）
  const uniqDns = [...new Set(['localhost', ...dnsNames.map(d => String(d || '').trim().toLowerCase()).filter(d => d && !d.includes('/') && !parseIpBytes(d))])];
  const uniqIps = [...new Set(['127.0.0.1', '::1', ...ips.map(i => String(i || '').trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase()).filter(i => parseIpBytes(i))])];

  const sanItems = [];
  for (const d of uniqDns) sanItems.push(derCtx(2, Buffer.from(d, 'ascii'), false));
  for (const ip of uniqIps) {
    const b = parseIpBytes(ip);
    if (b) sanItems.push(derCtx(7, b, false));
  }

  const extensions = [
    // basicConstraints: CA=FALSE
    derExt('2.5.29.19', true, derSeq([])),
    // keyUsage: digitalSignature (0), keyEncipherment (2) -> 0b10100000 = 0xa0 (5 unused bits)
    derExt('2.5.29.15', true, derBitString(Buffer.from([0xa0]), 5)),
    // extKeyUsage: serverAuth (1.3.6.1.5.5.7.3.1)
    derExt('2.5.29.37', false, derSeq([derOid('1.3.6.1.5.5.7.3.1')])),
    // subjectAltName
    derExt('2.5.29.17', false, derSeq(sanItems))
  ];

  const name = derName(commonName);
  const tbs = derSeq([
    derCtx(0, derInt(2), true),              // version v3 (2)
    derInt(serial),                          // serialNumber
    sigAlg,                                  // signature algorithm
    name,                                    // issuer
    derSeq([derTime(notBefore), derTime(notAfter)]), // validity
    name,                                    // subject
    publicKey,                               // subjectPublicKeyInfo (already DER SEQUENCE)
    derCtx(3, derSeq(extensions), true)      // extensions
  ]);

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(tbs);
  const signature = signer.sign(privateKey);

  const certDer = derSeq([tbs, sigAlg, derBitString(signature, 0)]);
  return {
    cert: toPem(certDer, 'CERTIFICATE'),
    key: privateKey,
    sanKey: uniqIps.sort().join(',') + '|' + uniqDns.sort().join(',')
  };
}

/** 读取或按需生成持久化 TLS 证书（优先使用用户放入的 custom-cert.pem / custom-key.pem）。 */
function ensureTlsCredentials(userDataDir, { ips = [], dnsNames = [] } = {}) {
  const tlsDir = path.join(userDataDir, 'web-tls');
  fs.mkdirSync(tlsDir, { recursive: true });

  const customCert = path.join(tlsDir, 'custom-cert.pem');
  const customKey = path.join(tlsDir, 'custom-key.pem');
  if (fs.existsSync(customCert) && fs.existsSync(customKey)) {
    return {
      cert: fs.readFileSync(customCert, 'utf8'),
      key: fs.readFileSync(customKey, 'utf8'),
      custom: true
    };
  }

  const certFile = path.join(tlsDir, 'cert.pem');
  const keyFile = path.join(tlsDir, 'key.pem');
  const metaFile = path.join(tlsDir, 'meta.json');

  const uniqDns = [...new Set(['localhost', ...dnsNames.map(d => String(d || '').trim().toLowerCase()).filter(d => d && !d.includes('/') && !parseIpBytes(d))])];
  const uniqIps = [...new Set(['127.0.0.1', '::1', ...ips.map(i => String(i || '').trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase()).filter(i => parseIpBytes(i))])];
  const desiredSanKey = uniqIps.sort().join(',') + '|' + uniqDns.sort().join(',');

  if (fs.existsSync(certFile) && fs.existsSync(keyFile) && fs.existsSync(metaFile)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      const certPem = fs.readFileSync(certFile, 'utf8');
      const keyPem = fs.readFileSync(keyFile, 'utf8');
      if (meta && meta.sanKey === desiredSanKey && certPem.includes('BEGIN CERTIFICATE') && keyPem.includes('BEGIN')) {
        // 校验未过期（至少剩余 30 天）
        if (typeof crypto.X509Certificate === 'function') {
          const x509 = new crypto.X509Certificate(certPem);
          if (new Date(x509.validTo).getTime() > Date.now() + 30 * 24 * 3600 * 1000) {
            return { cert: certPem, key: keyPem, custom: false };
          }
        } else {
          return { cert: certPem, key: keyPem, custom: false };
        }
      }
    } catch (e) {}
  }

  const generated = generateSelfSignedCert({ ips: uniqIps, dnsNames: uniqDns });
  fs.writeFileSync(certFile, generated.cert, 'utf8');
  fs.writeFileSync(keyFile, generated.key, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(metaFile, JSON.stringify({ sanKey: generated.sanKey, createdAt: new Date().toISOString() }, null, 2), 'utf8');
  return { cert: generated.cert, key: generated.key, custom: false };
}

module.exports = {
  generateSelfSignedCert,
  ensureTlsCredentials
};
