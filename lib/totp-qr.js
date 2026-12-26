'use strict';
/**
 * 零外部依赖 RFC 6238 TOTP 二次验证码 + 离线本地 QR 二维码 SVG 生成器：
 *  - 兼容 Google Authenticator / Microsoft Authenticator / Apple 密码 / Authy / 1Password 等全部标准验证器；
 *  - 二维码 100% 在本地离线生成 SVG，密钥绝不经过任何第三方网站。
 */
const crypto = require('crypto');

const B32_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0, val = 0, out = '';
  for (let i = 0; i < buf.length; i++) {
    val = (val << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHA[(val >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHA[(val << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, val = 0;
  const bytes = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = B32_ALPHA.indexOf(clean[i]);
    if (idx < 0) continue;
    val = (val << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((val >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateTotpSecret(numBytes = 20) {
  return base32Encode(crypto.randomBytes(numBytes));
}

function hotp(secretBase32, counter, digits = 6) {
  const key = base32Decode(secretBase32);
  const msg = Buffer.alloc(8);
  msg.writeUInt32BE(Math.floor(counter / 4294967296), 0);
  msg.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(msg).digest();
  const off = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac[off] & 0x7f) << 24) | ((hmac[off + 1] & 0xff) << 16) |
               ((hmac[off + 2] & 0xff) << 8) | (hmac[off + 3] & 0xff);
  return String(code % (10 ** digits)).padStart(digits, '0');
}

function verifyTotp(secretBase32, token, windowSteps = 1, nowMs = Date.now()) {
  const clean = String(token || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean) || !secretBase32) return { valid: false, step: -1 };
  const curStep = Math.floor(nowMs / 1000 / 30);
  for (let delta = -windowSteps; delta <= windowSteps; delta++) {
    const step = curStep + delta;
    if (step < 0) continue;
    const expected = hotp(secretBase32, step, 6);
    if (crypto.timingSafeEqual(Buffer.from(clean), Buffer.from(expected))) {
      return { valid: true, step };
    }
  }
  return { valid: false, step: -1 };
}

function buildOtpAuthUri(username, secretBase32, issuer = '相册') {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(username || 'admin')}`;
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secretBase32)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

/* ==================== 本地离线 QR Code 生成器（Byte Mode, ECC Level M, Versions 1..12） ==================== */
// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();
function gfMul(a, b) { return (a === 0 || b === 0) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]; }
function rsGeneratorPoly(ecCount) {
  let poly = [1];
  for (let i = 0; i < ecCount; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}
function rsRemainder(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    for (let j = 0; j < ecCount - 1; j++) res[j] = res[j + 1] ^ gfMul(gen[j + 1], factor);
    res[ecCount - 1] = gfMul(gen[ecCount], factor);
  }
  return res;
}

// Level M 表（Versions 1..12）：[totalDataCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data, alignPos[]]
const QR_M_SPECS = [
  null,
  [16,  10, 1, 16, 0, 0,  []],
  [28,  16, 1, 28, 0, 0,  [6, 18]],
  [44,  26, 1, 44, 0, 0,  [6, 22]],
  [64,  18, 2, 32, 0, 0,  [6, 26]],
  [86,  24, 2, 43, 0, 0,  [6, 30]],
  [108, 16, 4, 27, 0, 0,  [6, 34]],
  [124, 18, 4, 31, 0, 0,  [6, 22, 38]],
  [154, 22, 2, 38, 2, 39, [6, 24, 42]],
  [182, 22, 3, 36, 2, 37, [6, 26, 46]],
  [216, 26, 4, 43, 1, 44, [6, 28, 50]],
  [254, 30, 1, 50, 4, 51, [6, 30, 54]],
  [290, 22, 6, 36, 2, 37, [6, 32, 58]]
];

function bchFormatBits(data5) {
  let d = data5 << 10;
  for (let i = 4; i >= 0; i--) {
    if ((d >>> (i + 10)) & 1) d ^= (0x537 << i);
  }
  return ((data5 << 10) | d) ^ 0x5412;
}
function bchVersionBits(ver) {
  let d = ver << 12;
  for (let i = 5; i >= 0; i--) {
    if ((d >>> (i + 12)) & 1) d ^= (0x1f25 << i);
  }
  return (ver << 12) | d;
}

function encodeQrMatrix(text) {
  const payload = Buffer.from(String(text), 'utf8');
  let ver = 1;
  for (; ver < QR_M_SPECS.length; ver++) {
    const capBytes = QR_M_SPECS[ver][0] - (ver <= 9 ? 2 : 3);
    if (payload.length <= capBytes) break;
  }
  if (ver >= QR_M_SPECS.length) throw new Error('QR payload too long');

  const [totalData, ecPerBlock, g1B, g1D, g2B, g2D, alignPos] = QR_M_SPECS[ver];
  // 1) 构建数据位流（Byte mode 0100）
  const bits = [];
  const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  pushBits(0b0100, 4);
  pushBits(payload.length, ver <= 9 ? 8 : 16);
  for (let i = 0; i < payload.length; i++) pushBits(payload[i], 8);
  const maxBits = totalData * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    codewords.push(b);
  }
  const padBytes = [0xec, 0x11];
  let pi = 0;
  while (codewords.length < totalData) codewords.push(padBytes[(pi++) & 1]);

  // 2) 分块计算 RS 纠错码并交织
  const blocks = [];
  let off = 0;
  for (let i = 0; i < g1B; i++) { const d = codewords.slice(off, off + g1D); off += g1D; blocks.push({ d, e: rsRemainder(d, ecPerBlock) }); }
  for (let i = 0; i < g2B; i++) { const d = codewords.slice(off, off + g2D); off += g2D; blocks.push({ d, e: rsRemainder(d, ecPerBlock) }); }

  const stream = [];
  const maxD = Math.max(g1D, g2D);
  for (let i = 0; i < maxD; i++) for (const b of blocks) if (i < b.d.length) stream.push(b.d[i]);
  for (let i = 0; i < ecPerBlock; i++) for (const b of blocks) stream.push(b.e[i]);

  // 3) 绘制功能图案
  const size = ver * 4 + 17;
  const mat = Array.from({ length: size }, () => new Uint8Array(size));
  const isFn = Array.from({ length: size }, () => new Uint8Array(size));
  const setFn = (r, c, v) => { if (r >= 0 && r < size && c >= 0 && c < size) { mat[r][c] = v ? 1 : 0; isFn[r][c] = 1; } };

  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr, c = c0 + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inOuter && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        );
        setFn(r, c, dark ? 1 : 0);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, (i & 1) === 0 ? 1 : 0);
    setFn(i, 6, (i & 1) === 0 ? 1 : 0);
  }
  setFn(size - 8, 8, 1); // dark module

  for (const r of alignPos) {
    for (const c of alignPos) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFn(r + dr, c + dc, dark ? 1 : 0);
        }
      }
    }
  }

  // 预留格式信息区
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) { setFn(8, i, 0); setFn(i, 8, 0); }
  }
  for (let i = 0; i < 8; i++) setFn(8, size - 1 - i, 0);
  for (let i = 0; i < 7; i++) setFn(size - 1 - i, 8, 0);

  // Version >= 7 写入版本信息
  if (ver >= 7) {
    const vb = bchVersionBits(ver);
    for (let i = 0; i < 18; i++) {
      const bit = (vb >>> i) & 1;
      const a = Math.floor(i / 3), b = size - 11 + (i % 3);
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  // 4) 蛇形填充数据比特
  let bitIdx = 0;
  const totalStreamBits = stream.length * 8;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const r = upward ? (size - 1 - step) : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (isFn[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalStreamBits) {
          bit = (stream[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        mat[r][c] = bit;
      }
    }
    upward = !upward;
  }

  // 5) 评估 8 种掩码，择优应用（Level M 格式位前缀为 00）
  const maskFns = [
    (r, c) => (r + c) % 2 === 0,
    (r, c) => r % 2 === 0,
    (r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  ];
  const penalty = grid => {
    let score = 0;
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (grid[r][c] === grid[r][c - 1]) run++;
        else { if (run >= 5) score += 3 + (run - 5); run = 1; }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (grid[r][c] === grid[r - 1][c]) run++;
        else { if (run >= 5) score += 3 + (run - 5); run = 1; }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = grid[r][c];
        if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) score += 3;
      }
    }
    let dark = 0;
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (grid[r][c]) dark++;
    score += Math.floor(Math.abs(dark * 100 / (size * size) - 50) / 5) * 10;
    return score;
  };

  let bestMask = 0, bestScore = Infinity, bestGrid = null;
  for (let m = 0; m < 8; m++) {
    const g = mat.map((row, r) => {
      const nr = Uint8Array.from(row);
      for (let c = 0; c < size; c++) {
        if (!isFn[r][c] && maskFns[m](r, c)) nr[c] ^= 1;
      }
      return nr;
    });
    const sc = penalty(g);
    if (sc < bestScore) { bestScore = sc; bestMask = m; bestGrid = g; }
  }

  // 写入格式信息（ECC M = 00，后接 3 位掩码编号）
  const fmt = bchFormatBits((0b00 << 3) | bestMask);
  const fbit = i => (fmt >>> i) & 1;
  for (let i = 0; i <= 5; i++) bestGrid[8][i] = fbit(14 - i);
  bestGrid[8][7] = fbit(8);
  bestGrid[8][8] = fbit(7);
  bestGrid[7][8] = fbit(6);
  for (let i = 0; i <= 5; i++) bestGrid[5 - i][8] = fbit(5 - i);
  for (let i = 0; i < 8; i++) bestGrid[8][size - 1 - i] = fbit(i);
  for (let i = 0; i < 7; i++) bestGrid[size - 1 - i][8] = fbit(14 - i);

  return bestGrid;
}

function renderQrSvg(text, pxSize = 216) {
  const grid = encodeQrMatrix(text);
  const n = grid.length;
  const quiet = 3;
  const total = n + quiet * 2;
  let d = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (grid[r][c]) d += `M${c + quiet},${r + quiet}h1v1h-1z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${pxSize}" height="${pxSize}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${d}" fill="#111827"/></svg>`;
}

module.exports = {
  generateTotpSecret,
  hotp,
  verifyTotp,
  buildOtpAuthUri,
  encodeQrMatrix,
  renderQrSvg
};
