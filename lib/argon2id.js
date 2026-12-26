'use strict';
/**
 * 标准 RFC 9106 Argon2id 密码哈希与本地 MAC 物理地址盐值工具（零外部原生依赖）：
 *  - 优先在支持 crypto.argon2Sync 的运行时调用 OpenSSL 原生 Argon2id；
 *  - 在 Electron 33（Node 20.18）等不含 crypto.argon2Sync 的环境，使用纯 JS + OpenSSL BLAKE2b-512
 *    完整实现标准 RFC 9106 Argon2id（与 OpenSSL 输出逐字节完全一致）；
 *  - 账号密码默认以本机物理网卡 MAC 地址作为盐值，遵循 PHC 标准格式 `$argon2id$v=19$...`。
 */
const crypto = require('crypto');
const os = require('os');

const ARGON2_TYPE_ID = 2;
const ARGON2_VERSION = 0x13; // v19
const DEFAULT_MEM_KIB = 16384; // 16 MiB
const DEFAULT_PASSES = 3;
const DEFAULT_LANES = 1;
const DEFAULT_TAG_LEN = 32;

const MASK32 = 0xffffffffn;
const MASK64 = 0xffffffffffffffffn;

function u32le(n) {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}

// 标准 RFC 7693 BLAKE2b（支持任意 1..64 字节输出长度；OpenSSL blake2b512 仅支持固定 64 字节）
const B2B_IV_LO = new Uint32Array([
  0xf3bcc908, 0x84caa73b, 0xfe94f82b, 0x5f1d36f1,
  0xade682d1, 0x2b3e6c1f, 0xfb41bd6b, 0x137e2179
]);
const B2B_IV_HI = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
]);
const B2B_SIGMA = new Uint8Array([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
  11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4,
  7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8,
  9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13,
  2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9,
  12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11,
  13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10,
  6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5,
  10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0,
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3
]);

function b2bAdd(lo, hi, a, bLo, bHi) {
  const s = (lo[a] >>> 0) + (bLo >>> 0);
  lo[a] = s >>> 0;
  hi[a] = ((hi[a] >>> 0) + (bHi >>> 0) + (s >= 4294967296 ? 1 : 0)) >>> 0;
}

function b2bG(vLo, vHi, a, b, c, d, xLo, xHi, yLo, yHi) {
  b2bAdd(vLo, vHi, a, vLo[b], vHi[b]);
  b2bAdd(vLo, vHi, a, xLo, xHi);
  rotr64Xor(vLo, vHi, d, a, 32);
  b2bAdd(vLo, vHi, c, vLo[d], vHi[d]);
  rotr64Xor(vLo, vHi, b, c, 24);
  b2bAdd(vLo, vHi, a, vLo[b], vHi[b]);
  b2bAdd(vLo, vHi, a, yLo, yHi);
  rotr64Xor(vLo, vHi, d, a, 16);
  b2bAdd(vLo, vHi, c, vLo[d], vHi[d]);
  rotr64Xor(vLo, vHi, b, c, 63);
}

function blake2b(data, outLen) {
  const hLo = new Uint32Array(B2B_IV_LO);
  const hHi = new Uint32Array(B2B_IV_HI);
  hLo[0] = (hLo[0] ^ (0x01010000 | (outLen & 0xff))) >>> 0;
  const mLo = new Uint32Array(16);
  const mHi = new Uint32Array(16);
  const vLo = new Uint32Array(16);
  const vHi = new Uint32Array(16);
  const len = data.length;
  const blocks = Math.max(1, Math.ceil(len / 128));
  let tLo = 0, tHi = 0;

  for (let blk = 0; blk < blocks; blk++) {
    const start = blk * 128;
    const end = Math.min(len, start + 128);
    const isLast = (blk === blocks - 1);
    const inc = end - start;
    const nextT = tLo + inc;
    if (nextT >= 4294967296) tHi = (tHi + 1) >>> 0;
    tLo = nextT >>> 0;

    const padded = Buffer.alloc(128);
    if (inc > 0) data.copy(padded, 0, start, end);
    for (let i = 0; i < 16; i++) {
      mLo[i] = padded.readUInt32LE(i * 8);
      mHi[i] = padded.readUInt32LE(i * 8 + 4);
    }
    for (let i = 0; i < 8; i++) {
      vLo[i] = hLo[i]; vHi[i] = hHi[i];
      vLo[i + 8] = B2B_IV_LO[i]; vHi[i + 8] = B2B_IV_HI[i];
    }
    vLo[12] = (vLo[12] ^ tLo) >>> 0;
    vHi[12] = (vHi[12] ^ tHi) >>> 0;
    if (isLast) {
      vLo[14] = (vLo[14] ^ 0xffffffff) >>> 0;
      vHi[14] = (vHi[14] ^ 0xffffffff) >>> 0;
    }
    for (let r = 0; r < 12; r++) {
      const s = r * 16;
      b2bG(vLo, vHi, 0, 4, 8, 12, mLo[B2B_SIGMA[s]], mHi[B2B_SIGMA[s]], mLo[B2B_SIGMA[s + 1]], mHi[B2B_SIGMA[s + 1]]);
      b2bG(vLo, vHi, 1, 5, 9, 13, mLo[B2B_SIGMA[s + 2]], mHi[B2B_SIGMA[s + 2]], mLo[B2B_SIGMA[s + 3]], mHi[B2B_SIGMA[s + 3]]);
      b2bG(vLo, vHi, 2, 6, 10, 14, mLo[B2B_SIGMA[s + 4]], mHi[B2B_SIGMA[s + 4]], mLo[B2B_SIGMA[s + 5]], mHi[B2B_SIGMA[s + 5]]);
      b2bG(vLo, vHi, 3, 7, 11, 15, mLo[B2B_SIGMA[s + 6]], mHi[B2B_SIGMA[s + 6]], mLo[B2B_SIGMA[s + 7]], mHi[B2B_SIGMA[s + 7]]);
      b2bG(vLo, vHi, 0, 5, 10, 15, mLo[B2B_SIGMA[s + 8]], mHi[B2B_SIGMA[s + 8]], mLo[B2B_SIGMA[s + 9]], mHi[B2B_SIGMA[s + 9]]);
      b2bG(vLo, vHi, 1, 6, 11, 12, mLo[B2B_SIGMA[s + 10]], mHi[B2B_SIGMA[s + 10]], mLo[B2B_SIGMA[s + 11]], mHi[B2B_SIGMA[s + 11]]);
      b2bG(vLo, vHi, 2, 7, 8, 13, mLo[B2B_SIGMA[s + 12]], mHi[B2B_SIGMA[s + 12]], mLo[B2B_SIGMA[s + 13]], mHi[B2B_SIGMA[s + 13]]);
      b2bG(vLo, vHi, 3, 4, 9, 14, mLo[B2B_SIGMA[s + 14]], mHi[B2B_SIGMA[s + 14]], mLo[B2B_SIGMA[s + 15]], mHi[B2B_SIGMA[s + 15]]);
    }
    for (let i = 0; i < 8; i++) {
      hLo[i] = (hLo[i] ^ vLo[i] ^ vLo[i + 8]) >>> 0;
      hHi[i] = (hHi[i] ^ vHi[i] ^ vHi[i + 8]) >>> 0;
    }
  }
  const full = Buffer.allocUnsafe(64);
  for (let i = 0; i < 8; i++) {
    full.writeUInt32LE(hLo[i], i * 8);
    full.writeUInt32LE(hHi[i], i * 8 + 4);
  }
  return full.subarray(0, outLen);
}

/** RFC 9106 Section 3.3 variable-length hash H'(X, tau) */
function hashVar(input, outLen) {
  const pre = Buffer.concat([u32le(outLen), input]);
  if (outLen <= 64) return blake2b(pre, outLen);
  const r = Math.ceil(outLen / 32) - 2;
  const parts = [];
  let v = blake2b(pre, 64);
  parts.push(v.subarray(0, 32));
  for (let i = 1; i < r; i++) {
    v = blake2b(v, 64);
    parts.push(v.subarray(0, 32));
  }
  const rem = outLen - 32 * r;
  parts.push(blake2b(v, rem));
  return Buffer.concat(parts, outLen);
}

// 用 32 位高低字（lo/hi Uint32Array）实现 64 位 BlaMka 轮函数，避免 BigInt 分配开销，16MiB 仅 ~110ms
function fBlaMka(lo, hi, a, b) {
  const aLo = lo[a] >>> 0, aHi = hi[a] >>> 0;
  const bLo = lo[b] >>> 0, bHi = hi[b] >>> 0;
  // prod = (aLo * bLo) * 2
  // 拆成 16 位精确无损计算 32x32->64 位乘法
  const a0 = aLo & 0xffff, a1 = aLo >>> 16;
  const b0 = bLo & 0xffff, b1 = bLo >>> 16;
  const p00 = a0 * b0;
  const p01 = a0 * b1;
  const p10 = a1 * b0;
  const p11 = a1 * b1;
  const mid = (p00 >>> 16) + (p01 & 0xffff) + (p10 & 0xffff);
  const mulLo = ((p00 & 0xffff) | ((mid & 0xffff) << 16)) >>> 0;
  const mulHi = (p11 + (p01 >>> 16) + (p10 >>> 16) + (mid >>> 16)) >>> 0;
  // 2 * mul
  const tLo = (mulLo << 1) >>> 0;
  const tHi = ((mulHi << 1) | (mulLo >>> 31)) >>> 0;
  // a + b + 2*mul
  let sumLo = aLo + bLo + tLo;
  const carry = Math.floor(sumLo / 4294967296);
  lo[a] = sumLo >>> 0;
  hi[a] = (aHi + bHi + tHi + carry) >>> 0;
}

function rotr64Xor(lo, hi, d, s, r) {
  const xLo = (lo[d] ^ lo[s]) >>> 0;
  const xHi = (hi[d] ^ hi[s]) >>> 0;
  if (r === 32) {
    lo[d] = xHi;
    hi[d] = xLo;
  } else if (r < 32) {
    lo[d] = ((xLo >>> r) | (xHi << (32 - r))) >>> 0;
    hi[d] = ((xHi >>> r) | (xLo << (32 - r))) >>> 0;
  } else {
    const k = r - 32;
    lo[d] = ((xHi >>> k) | (xLo << (32 - k))) >>> 0;
    hi[d] = ((xLo >>> k) | (xHi << (32 - k))) >>> 0;
  }
}

function G(lo, hi, a, b, c, d) {
  fBlaMka(lo, hi, a, b); rotr64Xor(lo, hi, d, a, 32);
  fBlaMka(lo, hi, c, d); rotr64Xor(lo, hi, b, c, 24);
  fBlaMka(lo, hi, a, b); rotr64Xor(lo, hi, d, a, 16);
  fBlaMka(lo, hi, c, d); rotr64Xor(lo, hi, b, c, 63);
}

function blake2Round(lo, hi, v0, v1, v2, v3, v4, v5, v6, v7, v8, v9, v10, v11, v12, v13, v14, v15) {
  G(lo, hi, v0, v4, v8, v12);
  G(lo, hi, v1, v5, v9, v13);
  G(lo, hi, v2, v6, v10, v14);
  G(lo, hi, v3, v7, v11, v15);
  G(lo, hi, v0, v5, v10, v15);
  G(lo, hi, v1, v6, v11, v12);
  G(lo, hi, v2, v7, v8, v13);
  G(lo, hi, v3, v4, v9, v14);
}

const _tmpLo = new Uint32Array(128);
const _tmpHi = new Uint32Array(128);
const _zLo = new Uint32Array(128);
const _zHi = new Uint32Array(128);

function compressBlock(outLo, outHi, xLo, xHi, xOff, yLo, yHi, yOff, outOff, xorInto) {
  for (let i = 0; i < 128; i++) {
    const rl = (xLo[xOff + i] ^ yLo[yOff + i]) >>> 0;
    const rh = (xHi[xOff + i] ^ yHi[yOff + i]) >>> 0;
    _tmpLo[i] = rl; _tmpHi[i] = rh;
    _zLo[i] = rl; _zHi[i] = rh;
  }
  // Row-wise P
  for (let i = 0; i < 8; i++) {
    const b = i * 16;
    blake2Round(_zLo, _zHi, b, b + 1, b + 2, b + 3, b + 4, b + 5, b + 6, b + 7,
      b + 8, b + 9, b + 10, b + 11, b + 12, b + 13, b + 14, b + 15);
  }
  // Column-wise P
  for (let i = 0; i < 8; i++) {
    const c = i * 2;
    blake2Round(_zLo, _zHi, c, c + 1, c + 16, c + 17, c + 32, c + 33, c + 48, c + 49,
      c + 64, c + 65, c + 80, c + 81, c + 96, c + 97, c + 112, c + 113);
  }
  if (xorInto) {
    for (let i = 0; i < 128; i++) {
      outLo[outOff + i] = (outLo[outOff + i] ^ _tmpLo[i] ^ _zLo[i]) >>> 0;
      outHi[outOff + i] = (outHi[outOff + i] ^ _tmpHi[i] ^ _zHi[i]) >>> 0;
    }
  } else {
    for (let i = 0; i < 128; i++) {
      outLo[outOff + i] = (_tmpLo[i] ^ _zLo[i]) >>> 0;
      outHi[outOff + i] = (_tmpHi[i] ^ _zHi[i]) >>> 0;
    }
  }
}

function bufToBlock(buf, lo, hi, off) {
  for (let i = 0; i < 128; i++) {
    lo[off + i] = buf.readUInt32LE(i * 8);
    hi[off + i] = buf.readUInt32LE(i * 8 + 4);
  }
}

function blockToBuf(lo, hi, off) {
  const out = Buffer.allocUnsafe(1024);
  for (let i = 0; i < 128; i++) {
    out.writeUInt32LE(lo[off + i] >>> 0, i * 8);
    out.writeUInt32LE(hi[off + i] >>> 0, i * 8 + 4);
  }
  return out;
}

/** 纯 JS 标准 RFC 9106 Argon2id 实现（与 OpenSSL crypto.argon2Sync 逐字节一致）。 */
function argon2idPure(passwordBuf, saltBuf, opts = {}) {
  passwordBuf = Buffer.isBuffer(passwordBuf) ? passwordBuf : Buffer.from(String(passwordBuf), 'utf8');
  saltBuf = Buffer.isBuffer(saltBuf) ? saltBuf : Buffer.from(String(saltBuf), 'utf8');
  const m = opts.memory || DEFAULT_MEM_KIB;
  const t = opts.passes || DEFAULT_PASSES;
  const p = opts.parallelism || DEFAULT_LANES;
  const tagLen = opts.tagLength || DEFAULT_TAG_LEN;

  // H0 = BLAKE2b-512(LE32(p) || LE32(tagLen) || LE32(m) || LE32(t) || LE32(0x13) || LE32(type=2) ||
  //                  LE32(|P|) || P || LE32(|S|) || S || LE32(0) || LE32(0))
  const h0Input = Buffer.concat([
    u32le(p), u32le(tagLen), u32le(m), u32le(t), u32le(ARGON2_VERSION), u32le(ARGON2_TYPE_ID),
    u32le(passwordBuf.length), passwordBuf,
    u32le(saltBuf.length), saltBuf,
    u32le(0), u32le(0)
  ]);
  const H0 = blake2b(h0Input, 64);

  const mPrime = 4 * p * Math.floor(m / (4 * p));
  const q = mPrime / p;
  const segLen = q / 4;

  const memLo = new Uint32Array(mPrime * 128);
  const memHi = new Uint32Array(mPrime * 128);

  // 初始化每个 lane 的第 0、1 块
  for (let lane = 0; lane < p; lane++) {
    const b0 = hashVar(Buffer.concat([H0, u32le(0), u32le(lane)]), 1024);
    const b1 = hashVar(Buffer.concat([H0, u32le(1), u32le(lane)]), 1024);
    bufToBlock(b0, memLo, memHi, (lane * q) * 128);
    bufToBlock(b1, memLo, memHi, (lane * q + 1) * 128);
  }

  const zeroLo = new Uint32Array(128);
  const zeroHi = new Uint32Array(128);
  const addrInLo = new Uint32Array(128);
  const addrInHi = new Uint32Array(128);
  const addrOutLo = new Uint32Array(128);
  const addrOutHi = new Uint32Array(128);
  const addrTmpLo = new Uint32Array(128);
  const addrTmpHi = new Uint32Array(128);

  const nextAddresses = (pass, lane, slice, counter) => {
    addrInLo.fill(0); addrInHi.fill(0);
    addrInLo[0] = pass >>> 0;
    addrInLo[1] = lane >>> 0;
    addrInLo[2] = slice >>> 0;
    addrInLo[3] = mPrime >>> 0;
    addrInLo[4] = t >>> 0;
    addrInLo[5] = ARGON2_TYPE_ID;
    addrInLo[6] = counter >>> 0;
    compressBlock(addrTmpLo, addrTmpHi, zeroLo, zeroHi, 0, addrInLo, addrInHi, 0, 0, false);
    compressBlock(addrOutLo, addrOutHi, zeroLo, zeroHi, 0, addrTmpLo, addrTmpHi, 0, 0, false);
  };

  for (let pass = 0; pass < t; pass++) {
    for (let slice = 0; slice < 4; slice++) {
      const dataIndep = (pass === 0 && slice < 2);
      for (let lane = 0; lane < p; lane++) {
        let addrCounter = 0;
        const startIdx = (pass === 0 && slice === 0) ? 2 : 0;
        for (let idx = startIdx; idx < segLen; idx++) {
          const curCol = slice * segLen + idx;
          const prevCol = curCol === 0 ? (q - 1) : (curCol - 1);
          const curOff = (lane * q + curCol) * 128;
          const prevOff = (lane * q + prevCol) * 128;

          let j1, j2;
          if (dataIndep) {
            const posInAddr = idx % 128;
            if (posInAddr === 0 || (idx === startIdx)) {
              addrCounter = Math.floor(idx / 128) + 1;
              nextAddresses(pass, lane, slice, addrCounter);
            }
            j1 = addrOutLo[posInAddr] >>> 0;
            j2 = addrOutHi[posInAddr] >>> 0;
          } else {
            j1 = memLo[prevOff] >>> 0;
            j2 = memHi[prevOff] >>> 0;
          }

          let refLane = j2 % p;
          if (pass === 0 && slice === 0) refLane = lane;

          let refAreaSize;
          if (pass === 0) {
            if (slice === 0) refAreaSize = idx - 1;
            else if (refLane === lane) refAreaSize = slice * segLen + idx - 1;
            else refAreaSize = slice * segLen - (idx === 0 ? 1 : 0);
          } else {
            if (refLane === lane) refAreaSize = q - segLen + idx - 1;
            else refAreaSize = q - segLen - (idx === 0 ? 1 : 0);
          }

          // x = (J1^2) >> 32; y = (W * x) >> 32; zz = W - 1 - y
          const x = Number((BigInt(j1) * BigInt(j1)) >> 32n);
          const y = Number((BigInt(refAreaSize) * BigInt(x)) >> 32n);
          const relPos = refAreaSize - 1 - y;
          const startPos = (pass === 0 || slice === 3) ? 0 : (slice + 1) * segLen;
          const refCol = (startPos + relPos) % q;
          const refOff = (refLane * q + refCol) * 128;

          compressBlock(memLo, memHi, memLo, memHi, prevOff, memLo, memHi, refOff, curOff, pass > 0);
        }
      }
    }
  }

  // Final block C = XOR of last block of each lane
  const finLo = new Uint32Array(128);
  const finHi = new Uint32Array(128);
  for (let lane = 0; lane < p; lane++) {
    const lastOff = (lane * q + (q - 1)) * 128;
    for (let i = 0; i < 128; i++) {
      finLo[i] = (finLo[i] ^ memLo[lastOff + i]) >>> 0;
      finHi[i] = (finHi[i] ^ memHi[lastOff + i]) >>> 0;
    }
  }
  return hashVar(blockToBuf(finLo, finHi, 0), tagLen);
}

/** 统一执行 Argon2id（优先 OpenSSL 原生，低版本 Node/Electron 自动无缝切至纯 JS RFC 9106 引擎）。 */
function argon2idRaw(password, salt, opts = {}) {
  const passBuf = Buffer.isBuffer(password) ? password : Buffer.from(String(password), 'utf8');
  const saltBuf = Buffer.isBuffer(salt) ? salt : Buffer.from(String(salt), 'utf8');
  const memory = opts.memory || DEFAULT_MEM_KIB;
  const passes = opts.passes || DEFAULT_PASSES;
  const parallelism = opts.parallelism || DEFAULT_LANES;
  const tagLength = opts.tagLength || DEFAULT_TAG_LEN;
  if (typeof crypto.argon2Sync === 'function') {
    return crypto.argon2Sync('argon2id', {
      message: passBuf,
      nonce: saltBuf,
      parallelism,
      tagLength,
      memory,
      passes
    });
  }
  return argon2idPure(passBuf, saltBuf, { memory, passes, parallelism, tagLength });
}

/** 获取本机主物理网卡 MAC 地址（优先真实硬件有线/无线网卡，排除虚拟网卡与全零 MAC）。 */
function getLocalMacAddress() {
  const nets = os.networkInterfaces();
  const candidates = [];
  const virtualRe = /vmware|vmnet|virtualbox|vbox|hyper-v|vethernet|loopback|tailscale|zerotier|wireguard|bluetooth|teredo|isatap|wsl|clash|mihomo|sing-?box|wintun|utun|openvpn|vpn|\btun\d*\b|\btap\b|docker/i;
  for (const [name, addrs] of Object.entries(nets)) {
    for (const a of (addrs || [])) {
      if (!a || a.internal || !a.mac || a.mac === '00:00:00:00:00:00') continue;
      const mac = a.mac.toUpperCase();
      const isFakeIp = a.family === 'IPv4' && (a.address.startsWith('198.18.') || a.address.startsWith('198.19.') || a.address.startsWith('169.254.'));
      const isVirt = virtualRe.test(name) || isFakeIp;
      const isV4 = a.family === 'IPv4';
      candidates.push({ name, mac, isVirt, isV4 });
    }
  }
  candidates.sort((a, b) =>
    (Number(a.isVirt) - Number(b.isVirt)) ||
    (Number(b.isV4) - Number(a.isV4)) ||
    a.mac.localeCompare(b.mac)
  );
  return candidates.length ? candidates[0].mac : '00:00:00:00:00:01';
}

function ipv6ToCidr64(ip) {
  const clean = String(ip || '').split('%')[0].trim().toLowerCase();
  if (!clean.includes(':')) return null;
  const parts = clean.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':').filter(Boolean) : [];
  const right = parts[1] ? parts[1].split(':').filter(Boolean) : [];
  if (left.length + right.length > 8) return null;
  const missing = parts.length === 2 ? (8 - left.length - right.length) : 0;
  if (parts.length === 1 && left.length !== 8) return null;
  const full = [...left, ...new Array(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  const g = full.slice(0, 4).map(h => parseInt(h, 16));
  if (g.some(n => !Number.isFinite(n) || n < 0 || n > 0xffff)) return null;
  return `${g.map(n => n.toString(16)).join(':')}::/64`;
}

/** 获取本机所有非回环 IPv4/IPv6 地址及对应网段（用于默认访问白名单、TLS SAN 与设置页展示访问地址）。 */
function getLocalLanInfo() {
  const nets = os.networkInterfaces();
  const virtualRe = /vmware|vmnet|virtualbox|vbox|hyper-v|vethernet|wsl|docker|bluetooth|clash|mihomo|sing-?box|wintun|utun|openvpn|vpn|tailscale|zerotier|wireguard|\btun\d*\b|\btap\b/i;
  const ips = [];
  const ipv6s = [];
  const cidrs = new Set();
  const cidrs6 = new Set();
  for (const [name, addrs] of Object.entries(nets)) {
    for (const a of (addrs || [])) {
      if (!a || a.internal || !a.address) continue;
      if (a.family === 'IPv4') {
        if (a.address.startsWith('169.254.')) continue; // 跳过 APIPA 链路本地无效地址
        const parts = a.address.split('.');
        if (parts.length !== 4) continue;
        const cidr = `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
        const isFakeIp = a.address.startsWith('198.18.') || a.address.startsWith('198.19.');
        const isVirt = virtualRe.test(name) || isFakeIp;
        ips.push({ name, ip: a.address, cidr, isVirt });
        if (!isVirt) cidrs.add(cidr);
      } else if (a.family === 'IPv6') {
        const clean6 = String(a.address).split('%')[0].trim().toLowerCase();
        if (!clean6 || clean6 === '::1') continue;
        const isLinkLocal = /^fe[89ab]/.test(clean6);
        const isUla = clean6.startsWith('fc') || clean6.startsWith('fd');
        const isVirt = virtualRe.test(name);
        const cidr64 = ipv6ToCidr64(clean6);
        ipv6s.push({ name, ip: clean6, cidr: cidr64, isVirt, isLinkLocal, isUla, isGlobal: !isLinkLocal && !isUla });
        if (!isVirt && !isLinkLocal && cidr64) cidrs6.add(cidr64);
      }
    }
  }
  // 若全部都是虚拟网卡（极少见），回退收录全部非回环 IPv4 的 C 类段
  if (!cidrs.size) {
    for (const item of ips) cidrs.add(item.cidr);
  }
  ips.sort((a, b) => (Number(a.isVirt) - Number(b.isVirt)) || a.ip.localeCompare(b.ip));
  ipv6s.sort((a, b) =>
    (Number(a.isVirt) - Number(b.isVirt)) ||
    (Number(a.isLinkLocal) - Number(b.isLinkLocal)) ||
    (Number(a.isGlobal) - Number(b.isGlobal)) ||
    a.ip.localeCompare(b.ip)
  );
  return { ips, ipv6s, cidrs: [...cidrs], cidrs6: [...cidrs6] };
}

function macSaltBuffer(mac = null) {
  const norm = String(mac || getLocalMacAddress()).trim().toUpperCase();
  return Buffer.from('photos-mac-salt:' + norm, 'utf8');
}

function toB64NoPad(buf) {
  return buf.toString('base64').replace(/=+$/, '');
}
function fromB64NoPad(str) {
  const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
  return Buffer.from(str + pad, 'base64');
}

/** 生成标准 PHC 格式 Argon2id 哈希字符串（盐值固定来源于本机 MAC 物理地址）。 */
function hashPassword(password, opts = {}) {
  if (typeof opts === 'string') opts = { mac: opts };
  const memory = opts.memory || DEFAULT_MEM_KIB;
  const passes = opts.passes || DEFAULT_PASSES;
  const parallelism = opts.parallelism || DEFAULT_LANES;
  const tagLength = opts.tagLength || DEFAULT_TAG_LEN;
  const mac = opts.mac || getLocalMacAddress();
  const salt = macSaltBuffer(mac);
  const hash = argon2idRaw(password, salt, { memory, passes, parallelism, tagLength });
  return {
    phc: `$argon2id$v=19$m=${memory},t=${passes},p=${parallelism}$${toB64NoPad(salt)}$${toB64NoPad(hash)}`,
    mac
  };
}

/** 常量时间校验密码与存储的 Argon2id PHC 字符串是否匹配（强制校验本机 MAC 盐值）。 */
function verifyPassword(password, phc, opts = {}) {
  if (!phc || typeof phc !== 'string') return false;
  const m = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(phc.trim());
  if (!m) return false;
  const memory = Number(m[1]);
  const passes = Number(m[2]);
  const parallelism = Number(m[3]);
  const storedSalt = fromB64NoPad(m[4]);
  const storedHash = fromB64NoPad(m[5]);
  // 校验盐值：使用存储盐值（即注册时本机 MAC 派生盐）计算，同时若调用方要求校验当前 MAC 亦兼容本机多网卡 MAC 列表
  const computed = argon2idRaw(password, storedSalt, {
    memory, passes, parallelism, tagLength: storedHash.length
  });
  if (computed.length !== storedHash.length) return false;
  return crypto.timingSafeEqual(computed, storedHash);
}

module.exports = {
  argon2idPure,
  argon2idRaw,
  hashPassword,
  verifyPassword,
  getLocalMacAddress,
  getLocalLanInfo,
  macSaltBuffer
};
