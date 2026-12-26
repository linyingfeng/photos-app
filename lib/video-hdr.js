'use strict';
/**
 * 轻量高速视频容器元数据探测（纯 Node.js，零外部依赖，单文件 <2ms）：
 *  1) HDR 色彩空间探测：MP4/MOV colr(nclx/nclc) BT.2020 / PQ(ST.2084) / HLG(ARIB STD-B67)、
 *     Dolby Vision(dvcC/dvvC/dvwC)、HDR10(mdcv/clli)、10-bit 编码(hvcC/av1C/vpcC) 及 MKV/WebM Colour 元素；
 *  2) 视频帧率与时长探测：解析 MP4/MOV mdhd(timescale/duration) 与 stts(总帧数)，精准识别 ≥100fps 慢动作视频。
 */
const fs = require('fs');
const path = require('path');

const MP4_EXT = new Set(['.mp4', '.mov', '.m4v', '.3gp']);
const MKV_EXT = new Set(['.mkv', '.webm']);

const VIDEO_SAMPLE_TYPES = new Set([
  'hvc1', 'hev1', 'dvh1', 'dvhe', 'avc1', 'avc3', 'av01', 'vp09', 'vp08',
  'apch', 'apcn', 'apcs', 'apco', 'ap4h', 'ap4x', 'mp4v'
]);

function readUInt64BE(buf, off) {
  const hi = buf.readUInt32BE(off);
  const lo = buf.readUInt32BE(off + 4);
  return hi * 4294967296 + lo;
}

async function readMoovBuffer(fh, fileSize) {
  const hdr = Buffer.allocUnsafe(16);
  let pos = 0;
  let guard = 0;
  while (pos + 8 <= fileSize && guard++ < 64) {
    const { bytesRead } = await fh.read(hdr, 0, Math.min(16, fileSize - pos), pos);
    if (bytesRead < 8) break;
    let size = hdr.readUInt32BE(0);
    const type = hdr.toString('latin1', 4, 8);
    let headerSize = 8;
    if (size === 1) {
      if (bytesRead < 16) break;
      size = readUInt64BE(hdr, 8);
      headerSize = 16;
    } else if (size === 0) {
      size = fileSize - pos;
    }
    if (size < headerSize || pos + size > fileSize + 8) break;
    if (type === 'moov') {
      const readLen = Math.min(size - headerSize, 16 * 1024 * 1024);
      const out = Buffer.allocUnsafe(readLen);
      let got = 0;
      while (got < readLen) {
        const r = await fh.read(out, got, readLen - got, pos + headerSize + got);
        if (!r.bytesRead) break;
        got += r.bytesRead;
      }
      return got === readLen ? out : out.subarray(0, got);
    }
    pos += size;
  }
  return null;
}

function parseVideoTrakBoxes(buf, start, end, trakInfo, depth = 0) {
  if (depth > 10) return;
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    let hdr = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = readUInt64BE(buf, pos + 8);
      hdr = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < hdr || pos + size > end) break;
    const bodyStart = pos + hdr;
    const bodyEnd = pos + size;

    if (type === 'mdia' || type === 'minf' || type === 'stbl') {
      parseVideoTrakBoxes(buf, bodyStart, bodyEnd, trakInfo, depth + 1);
    } else if (type === 'hdlr') {
      // FullBox(4) + pre_defined(4) + handler_type(4)
      if (bodyStart + 12 <= bodyEnd) {
        trakInfo.handler = buf.toString('latin1', bodyStart + 8, bodyStart + 12);
      }
    } else if (type === 'mdhd') {
      const ver = buf[bodyStart];
      if (ver === 1 && bodyStart + 32 <= bodyEnd) {
        trakInfo.timescale = buf.readUInt32BE(bodyStart + 20);
        trakInfo.durationTicks = readUInt64BE(bodyStart + 24);
      } else if (ver === 0 && bodyStart + 20 <= bodyEnd) {
        trakInfo.timescale = buf.readUInt32BE(bodyStart + 12);
        trakInfo.durationTicks = buf.readUInt32BE(bodyStart + 16);
      }
    } else if (type === 'stts') {
      // FullBox(4) + entry_count(4) + [sample_count(4), sample_delta(4)] * N
      if (bodyStart + 8 <= bodyEnd) {
        const count = buf.readUInt32BE(bodyStart + 4);
        let totalSamples = 0, totalDelta = 0;
        let p = bodyStart + 8;
        const limit = Math.min(count, 20000);
        for (let i = 0; i < limit && p + 8 <= bodyEnd; i++, p += 8) {
          const sc = buf.readUInt32BE(p);
          const sd = buf.readUInt32BE(p + 4);
          totalSamples += sc;
          totalDelta += sc * sd;
        }
        trakInfo.sampleCount = totalSamples;
        if (totalDelta > 0) trakInfo.sttsTicks = totalDelta;
      }
    } else if (type === 'stsd') {
      if (bodyStart + 8 <= bodyEnd) {
        parseVideoTrakBoxes(buf, bodyStart + 8, bodyEnd, trakInfo, depth + 1);
      }
    } else if (VIDEO_SAMPLE_TYPES.has(type)) {
      trakInfo.isVideo = true;
      if (!trakInfo.codec) {
        if (type === 'hvc1' || type === 'hev1' || type === 'dvh1' || type === 'dvhe') trakInfo.codec = 'hevc';
        else if (type === 'av01') trakInfo.codec = 'av1';
        else if (type === 'vp09') trakInfo.codec = 'vp9';
        else if (type === 'avc1' || type === 'avc3') trakInfo.codec = 'h264';
        else if (type.startsWith('ap')) trakInfo.codec = 'prores';
      }
      if (type === 'dvh1' || type === 'dvhe') trakInfo.hasDolbyVision = true;
      if (bodyStart + 78 <= bodyEnd) {
        const w = buf.readUInt16BE(bodyStart + 24);
        const h = buf.readUInt16BE(bodyStart + 26);
        if (w > 0 && h > 0 && !trakInfo.width) { trakInfo.width = w; trakInfo.height = h; }
        parseVideoTrakBoxes(buf, bodyStart + 78, bodyEnd, trakInfo, depth + 1);
      }
    } else if (type === 'colr') {
      if (bodyStart + 10 <= bodyEnd) {
        const ctype = buf.toString('latin1', bodyStart, bodyStart + 4);
        if (ctype === 'nclx' || ctype === 'nclc') {
          const primaries = buf.readUInt16BE(bodyStart + 4);
          const transfer = buf.readUInt16BE(bodyStart + 6);
          const matrix = buf.readUInt16BE(bodyStart + 8);
          if (primaries) trakInfo.primariesCode = primaries;
          if (transfer) trakInfo.transferCode = transfer;
          if (matrix) trakInfo.matrixCode = matrix;
        }
      }
    } else if (type === 'dvcC' || type === 'dvvC' || type === 'dvwC') {
      trakInfo.hasDolbyVision = true;
      if (bodyStart + 4 <= bodyEnd) {
        trakInfo.dvProfile = (buf[bodyStart + 2] >> 1) & 0x7f;
        if (bodyStart + 5 <= bodyEnd) trakInfo.dvCompatId = (buf[bodyStart + 4] >> 4) & 0x0f;
      }
    } else if (type === 'mdcv' || type === 'clli') {
      trakInfo.hasMasteringHdr = true;
    } else if (type === 'hvcC') {
      if (bodyStart + 18 <= bodyEnd) {
        const profileIdc = buf[bodyStart + 1] & 0x1f;
        const lumaDepth = (buf[bodyStart + 17] & 0x07) + 8;
        if (lumaDepth >= 10 || profileIdc === 2) trakInfo.bitDepth = Math.max(trakInfo.bitDepth || 8, 10);
      }
    } else if (type === 'av1C') {
      if (bodyStart + 3 <= bodyEnd) {
        const highBitDepth = (buf[bodyStart + 2] >> 6) & 1;
        const twelveBit = (buf[bodyStart + 2] >> 5) & 1;
        if (highBitDepth) trakInfo.bitDepth = Math.max(trakInfo.bitDepth || 8, twelveBit ? 12 : 10);
      }
    } else if (type === 'vpcC') {
      if (bodyStart + 7 <= bodyEnd) {
        const bd = (buf[bodyStart + 6] >> 4) & 0x0f;
        if (bd >= 10) trakInfo.bitDepth = Math.max(trakInfo.bitDepth || 8, bd);
      }
    }
    pos = bodyEnd;
  }
}

function parseIsoBmffBoxes(buf, start, end, result) {
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    let hdr = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = readUInt64BE(buf, pos + 8);
      hdr = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < hdr || pos + size > end) break;
    const bodyStart = pos + hdr;
    const bodyEnd = pos + size;

    if (type === 'trak') {
      const trak = {
        handler: '', isVideo: false, codec: '', bitDepth: 8, width: 0, height: 0,
        primariesCode: 0, transferCode: 0, matrixCode: 0,
        hasDolbyVision: false, dvProfile: 0, dvCompatId: 0, hasMasteringHdr: false,
        timescale: 0, durationTicks: 0, sampleCount: 0, sttsTicks: 0
      };
      parseVideoTrakBoxes(buf, bodyStart, bodyEnd, trak, 0);
      if (trak.isVideo || trak.handler === 'vide') {
        Object.assign(result, {
          codec: trak.codec || result.codec,
          bitDepth: Math.max(result.bitDepth || 8, trak.bitDepth || 8),
          width: trak.width || result.width,
          height: trak.height || result.height,
          primariesCode: trak.primariesCode || result.primariesCode,
          transferCode: trak.transferCode || result.transferCode,
          matrixCode: trak.matrixCode || result.matrixCode,
          hasDolbyVision: result.hasDolbyVision || trak.hasDolbyVision,
          dvProfile: trak.dvProfile || result.dvProfile,
          dvCompatId: trak.dvCompatId || result.dvCompatId,
          hasMasteringHdr: result.hasMasteringHdr || trak.hasMasteringHdr
        });
        const ticks = trak.sttsTicks || trak.durationTicks;
        if (trak.timescale > 0 && ticks > 0) {
          const dur = ticks / trak.timescale;
          result.duration = Math.round(dur * 100) / 100;
          if (trak.sampleCount > 4 && dur > 0.1) {
            result.fps = Math.round((trak.sampleCount / dur) * 10) / 10;
          }
        }
      }
    }
    pos = bodyEnd;
  }
}

function parseMkvHead(buf, result) {
  const idx = buf.indexOf(Buffer.from([0x55, 0xb0]));
  if (idx < 0) return;
  const end = Math.min(buf.length, idx + 512);
  for (let p = idx + 2; p + 3 < end; p++) {
    if (buf[p] === 0x55 && buf[p + 1] === 0xba && buf[p + 2] === 0x81) {
      result.transferCode = buf[p + 3];
    } else if (buf[p] === 0x55 && buf[p + 1] === 0xbb && buf[p + 2] === 0x81) {
      result.primariesCode = buf[p + 3];
    } else if (buf[p] === 0x55 && buf[p + 1] === 0xb1 && buf[p + 2] === 0x81) {
      result.matrixCode = buf[p + 3];
    } else if (buf[p] === 0x55 && buf[p + 1] === 0xd0) {
      result.hasMasteringHdr = true;
    }
  }
}

function parseIso6709(str) {
  if (!str) return null;
  const re = /([+-]\d{1,2}(?:\.\d{2,10})?)([+-]\d{1,3}(?:\.\d{2,10})?)(?:[+-]\d+(?:\.\d+)?)?\/?/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    // 要求至少带小数点（排除二进制 ASCII 偶然拼接出的整数串）
    if (!m[1].includes('.') || !m[2].includes('.')) continue;
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    if (Math.abs(lat) < 0.001 && Math.abs(lon) < 0.001) continue;
    return { lat, lon };
  }
  return null;
}

/** 从 MP4 / QuickTime `moov` 盒体提取视频拍摄 GPS 经纬度：
 *  1) 兼容 Android/Windows/Camera MP4 的 `©xyz` (`\xa9xyz`)、3GPP `loci`；
 *  2) 兼容 iPhone / Apple QuickTime MOV 的 `meta -> keys(com.apple.quicktime.location.ISO6709) + ilst`。 */
function extractLocationFromMoov(moov) {
  if (!moov || moov.length < 16) return null;
  const str = moov.toString('latin1');
  // 1) 优先在 ©xyz 盒体附近精确匹配
  const xyzIdx = str.indexOf('\xa9xyz');
  if (xyzIdx >= 0) {
    const hit = parseIso6709(str.slice(xyzIdx, Math.min(str.length, xyzIdx + 96)));
    if (hit) return hit;
  }
  // 2) 全 moov 扫描标准带结尾斜杠 `/` 的 ISO-6709 坐标（QuickTime ilst 常把坐标和 keys 分开存放）
  const strictRe = /([+-]\d{1,2}\.\d{3,10})([+-]\d{1,3}\.\d{3,10})(?:[+-]\d+(?:\.\d+)?)?\//g;
  let m;
  while ((m = strictRe.exec(str)) !== null) {
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    if (Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 && (Math.abs(lat) > 0.001 || Math.abs(lon) > 0.001)) {
      return { lat, lon };
    }
  }
  // 3) 兼容无斜杠的 location.ISO6709 文本负载
  const isoKeyIdx = str.indexOf('location.ISO6709');
  if (isoKeyIdx >= 0) {
    const hit = parseIso6709(str.slice(isoKeyIdx, Math.min(str.length, isoKeyIdx + 2048)));
    if (hit) return hit;
  }
  // 4) 兼容 3GPP `loci` 盒体：4B size + 'loci' + 4B ver/flags + 2B lang + UTF8 name\0 + 1B role + int32 lon(16.16) + int32 lat(16.16)
  let pos = 0;
  while ((pos = str.indexOf('loci', pos)) >= 4) {
    if (pos + 24 <= moov.length) {
      const boxSize = moov.readUInt32BE(pos - 4);
      if (boxSize >= 24 && boxSize <= 512 && (pos - 4 + boxSize) <= moov.length) {
        const start = pos + 4;
        const end = pos - 4 + boxSize;
        // 若负载是 ISO6709 文本
        const textHit = parseIso6709(moov.subarray(start, end).toString('latin1'));
        if (textHit) return textHit;
        // 3GPP 定点 Binary 格式：skip 4(ver/flags)+2(lang)=6，找 name 结束的 \0
        const nul = moov.indexOf(0, start + 6);
        if (nul >= start + 6 && nul + 1 + 1 + 8 <= end) {
          const lon = moov.readInt32BE(nul + 2) / 65536;
          const lat = moov.readInt32BE(nul + 6) / 65536;
          if (Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 && (Math.abs(lat) > 0.001 || Math.abs(lon) > 0.001)) {
            return { lat, lon };
          }
        }
      }
    }
    pos += 4;
  }
  return null;
}

function finalizeHdrInfo(raw) {
  const tc = raw.transferCode || 0;
  const pc = raw.primariesCode || 0;
  const mc = raw.matrixCode || 0;
  const isPQ = tc === 16;
  const isHLG = tc === 18;
  const isBt2020 = pc === 9 || mc === 9 || mc === 10;
  const isDV = !!raw.hasDolbyVision;
  const hasHdr10Meta = !!raw.hasMasteringHdr;

  const isHdr = isPQ || isHLG || isDV || hasHdr10Meta || (isBt2020 && (raw.bitDepth || 8) >= 10);
  const base = {
    isHdr,
    codec: raw.codec || '',
    bitDepth: raw.bitDepth || (isHdr ? 10 : 8),
    width: raw.width || 0,
    height: raw.height || 0,
    fps: raw.fps || 0,
    duration: raw.duration || 0,
    location: raw.location || null
  };
  if (!isHdr) return base;

  let transfer = 'sdr';
  if (isPQ) transfer = 'pq';
  else if (isHLG) transfer = 'hlg';
  else if (isDV) transfer = (raw.dvCompatId === 4) ? 'hlg' : 'pq';
  else if (hasHdr10Meta) transfer = 'pq';
  else if (isBt2020) transfer = 'hlg';

  let format = 'hdr';
  if (isDV) format = 'dolby-vision';
  else if (isPQ && hasHdr10Meta) format = 'hdr10';
  else if (isPQ) format = 'pq';
  else if (isHLG) format = 'hlg';
  else if (hasHdr10Meta) format = 'hdr10';
  else if (isBt2020) format = 'bt2020';

  const primaries = pc === 9 ? 'bt2020' : (pc === 12 || pc === 11 ? 'p3' : 'bt709');
  return Object.assign(base, {
    format,
    transfer,
    primaries,
    dvProfile: raw.dvProfile || 0
  });
}

async function probeVideoHdrAsync(filePath) {
  if (!filePath) return null;
  const ext = path.extname(filePath).toLowerCase();
  if (!MP4_EXT.has(ext) && !MKV_EXT.has(ext)) return null;
  let fh = null;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const st = await fh.stat();
    if (!st.isFile() || st.size < 64) return null;
    const raw = {
      codec: '', bitDepth: 8, width: 0, height: 0, fps: 0, duration: 0,
      primariesCode: 0, transferCode: 0, matrixCode: 0,
      hasDolbyVision: false, dvProfile: 0, dvCompatId: 0, hasMasteringHdr: false,
      location: null
    };
    if (MP4_EXT.has(ext)) {
      const moov = await readMoovBuffer(fh, st.size);
      if (moov && moov.length) {
        parseIsoBmffBoxes(moov, 0, moov.length, raw);
        raw.location = extractLocationFromMoov(moov);
      }
    } else {
      const len = Math.min(st.size, 262144);
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, 0);
      parseMkvHead(buf.subarray(0, bytesRead), raw);
    }
    return finalizeHdrInfo(raw);
  } catch (e) {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

module.exports = { probeVideoHdrAsync, parseIsoBmffBoxes, finalizeHdrInfo, extractLocationFromMoov, parseIso6709 };
