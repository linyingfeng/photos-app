'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const exifr = require('exifr');
const { nativeImage } = require('electron'); // 仅用于 OS 缩略图提供程序（异步、系统侧解码），不再用于读尺寸
const { readPanoXmpAsync, detectPanoAnd360, detectScreenshot, detectVideoSubtypes } = require('./pano-detect');
const { probeVideoHdrAsync } = require('./video-hdr');

// sharp 用于：流式读取图片文件头拿宽高（绝不整图解码）、生成缩略图/预览图的兜底路径，
// 以及把历史 PNG 缩略图转成 JPEG。
// 取代旧版 nativeImage.createFromPath 整图解码（一张 50MP 原图解码出 ~200MB 位图进主进程，
// 扫描上万张新照片时直接推高内存直至 OOM）。
let _sharp = null;
/** 文件存在性检查（同步 stat，仅用于把路径交给 sharp 之前）。 */
function fileExists(p) {
  try { return !!p && fs.statSync(p).isFile(); } catch (e) { return false; }
}

function getSharp() {
  if (!_sharp) {
    try {
      _sharp = require('sharp');
      _sharp.cache(false);
      _sharp.concurrency(2); // 主进程内的 sharp 只做兜底缩略图/读尺寸：限制线程数，避免抢占界面与 AI 调度
    } catch (e) { _sharp = null; }
  }
  return _sharp;
}

// 缩略图统一存 JPEG：460px 照片缩略图 JPEG(q85) 约 25KB，而 PNG 约 210KB（实测 8 倍）。
// 缩略图目录从 3.2GB 降到约 0.4GB，渲染层滚动时为每个 <img> 保留的编码字节同比例缩小。
const THUMB_JPEG_QUALITY = 85;
const PREVIEW_JPEG_QUALITY = 88;

/** 原子写：先写 .tmp-<pid> 再 rename，协议层永远不会读到写了一半的文件。 */
async function writeFileAtomic(out, buf) {
  const tmp = out + '.tmp-' + process.pid;
  await fs.promises.writeFile(tmp, buf);
  await fs.promises.rename(tmp, out);
}

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.heic', '.heif', '.tif', '.tiff', '.avif']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.avi', '.mkv', '.webm', '.3gp', '.wmv', '.flv', '.mts', '.m2ts']);
const RAW_EXT = new Set(['.cr2', '.cr3', '.nef', '.arw', '.dng', '.orf', '.rw2', '.raf', '.srw', '.pef']);
const LIVE_EXT = new Set(['.heic', '.heif', '.jpg', '.jpeg']);
const ALL_EXT = new Set([...IMAGE_EXT, ...VIDEO_EXT, ...RAW_EXT]);

function idFor(filePath) {
  return crypto.createHash('sha1').update(filePath.toLowerCase().replace(/\\/g, '/')).digest('hex').slice(0, 16);
}

function extOf(p) { return path.extname(p).toLowerCase(); }
function isMedia(p) { return ALL_EXT.has(extOf(p)); }
function typeOf(p) {
  const ext = extOf(p);
  if (VIDEO_EXT.has(ext)) return 'video';
  if (RAW_EXT.has(ext)) return 'raw';
  if (IMAGE_EXT.has(ext)) return 'image';
  return null;
}

/** Walk a directory recursively and return all media file paths. */
function walk(root, cb) {
  let count = 0;
  function rec(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name === 'Thumbs.db' || ent.name === 'desktop.ini') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        rec(full);
      } else if (ent.isFile() && isMedia(full)) {
        count++; cb(full);
      }
    }
  }
  rec(root);
  return count;
}

/** 异步递归遍历：分批让出事件循环，10 万级文件的大媒体库扫描不再卡死主线程与界面。 */
async function walkAsync(root, cb) {
  let count = 0, sinceYield = 0;
  async function rec(dir) {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name === 'Thumbs.db' || ent.name === 'desktop.ini') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await rec(full);
      } else if (ent.isFile() && isMedia(full)) {
        count++; cb(full);
        if (++sinceYield % 400 === 0) await new Promise(r => setImmediate(r));
      }
    }
  }
  await rec(root);
  return count;
}

/** Extract EXIF / XMP(GPano) / HDR video metadata with graceful fallback. */
async function readMeta(filePath) {
  const meta = {
    path: filePath, width: 0, height: 0, date: null, camera: '', orientation: 1,
    location: null, duration: 0, fps: 0, rating: 0, panoXmp: null, hdr: null,
    hasOpticalExif: false, exifScreenshot: false, exifPanorama: false
  };
  const fType = typeOf(filePath);
  if (fType === 'video') {
    try {
      const st = fs.statSync(filePath);
      meta.date = st.mtime.toISOString();
    } catch (e) {}
    try {
      const hdr = await probeVideoHdrAsync(filePath);
      if (hdr) {
        if (hdr.width && hdr.height) { meta.width = hdr.width; meta.height = hdr.height; }
        if (hdr.duration > 0) meta.duration = hdr.duration;
        if (hdr.fps > 0) meta.fps = hdr.fps;
        if (hdr.location) meta.location = hdr.location;
        if (hdr.isHdr) meta.hdr = hdr;
      }
    } catch (e) {}
    return meta;
  }
  try {
    const ex = await exifr.parse(filePath, {
      tiff: true, exif: true, gps: true, ifd0: true,
      translateValues: true, pick: [
        'DateTimeOriginal', 'CreateDate', 'Make', 'Model', 'Orientation',
        'ExifImageWidth', 'ExifImageHeight', 'ImageWidth', 'ImageHeight',
        'PixelXDimension', 'PixelYDimension', 'latitude', 'longitude',
        'GPSLatitude', 'GPSLongitude', 'Rating', 'StarRating',
        'CustomRendered', 'UserComment', 'FocalLength', 'ExposureTime', 'FNumber'
      ]
    });
    if (ex) {
      const dt = ex.DateTimeOriginal || ex.CreateDate;
      if (dt instanceof Date && !isNaN(dt.getTime())) meta.date = dt.toISOString();
      if (ex.Make) meta.camera = [ex.Make, ex.Model].filter(Boolean).join(' ').trim();
      if (ex.Orientation) meta.orientation = Number(ex.Orientation) || 1;
      const w = ex.ExifImageWidth || ex.ImageWidth || ex.PixelXDimension;
      const h = ex.ExifImageHeight || ex.ImageHeight || ex.PixelYDimension;
      if (w && h) { meta.width = w; meta.height = h; }
      const lat = ex.latitude ?? ex.GPSLatitude;
      const lon = ex.longitude ?? ex.GPSLongitude;
      if (typeof lat === 'number' && typeof lon === 'number') meta.location = { lat, lon };
      if (ex.Rating) meta.rating = Math.min(5, Math.max(0, Number(ex.Rating)));
      if (ex.FocalLength || ex.ExposureTime || ex.FNumber) meta.hasOpticalExif = true;
      const cr = String(ex.CustomRendered ?? '').toLowerCase();
      if (cr === '6' || cr.includes('panorama')) meta.exifPanorama = true;
      const uc = String(ex.UserComment ?? '');
      if (/\bscreenshot\b|屏幕快照|截图|截屏/i.test(uc)) meta.exifScreenshot = true;
    }
  } catch (e) { /* many formats have no EXIF */ }

  if (!meta.date) {
    try { const st = fs.statSync(filePath); meta.date = st.mtime.toISOString(); } catch (e) {}
  }
  if (!meta.width || !meta.height) {
    // 用 sharp 流式读取文件头拿宽高（几 KB 内存、毫秒级），绝不再整图解码。
    // heic/raw 等 sharp 不支持的格式读取失败时保持 0，由前端按比例占位显示。
    const sharp = getSharp();
    if (sharp && fileExists(filePath)) {
      try {
        const st = await sharp(filePath, { failOn: 'none' }).metadata();
        if (st.width && st.height) { meta.width = st.width; meta.height = st.height; }
      } catch (e) {}
    }
  }
  // 读取 XMP GPano 元数据（<0.2ms 仅读前 128KB），供精准识别全景与 360° 照片
  try {
    meta.panoXmp = await readPanoXmpAsync(filePath);
  } catch (e) {}
  return meta;
}

/** Generate a thumbnail JPEG file in the store thumb directory. Returns absolute path or null.
 *  nativeImage.createThumbnailFromPath is ASYNC since Electron 30 (works for images AND videos
 *  via the OS thumbnail provider); formats without an OS handler fall back to a streaming sharp
 *  resize (never a full-resolution nativeImage decode of the main process). */
async function makeThumbAsync(filePath, thumbPath, size = 420, force = false) {
  const id = idFor(filePath);
  const out = path.join(thumbPath, id + '.jpg');
  if (!force && fileExists(out) && fs.statSync(out).size > 0) return out;
  if (!fileExists(filePath)) return null; // 原图已不存在：不把缺失路径交给 sharp

  let buf = null;
  try {
    let t = null;
    try { t = await nativeImage.createThumbnailFromPath(filePath, { width: size, height: size }); }
    catch (e) { /* some formats have no OS thumbnail handler */ }
    if (t && !t.isEmpty()) buf = t.toJPEG(THUMB_JPEG_QUALITY);
  } catch (e) { /* fall through */ }
  // OS 提供程序不支持时使用 sharp 流式缩小；JPEG 可在解码阶段降采样，
  // 不再把整张 50MP 位图读进主进程。
  if (!buf || !buf.length) {
    buf = null;
    try {
      const sharp = getSharp();
      if (!sharp) return null;
      buf = await sharp(filePath, { failOn: 'none', sequentialRead: true, limitInputPixels: 100000000 })
        .rotate()
        .flatten({ background: '#ffffff' })
        .resize(size, size, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: THUMB_JPEG_QUALITY })
        .toBuffer();
    } catch (e) { return null; }
  }
  if (!buf || !buf.length) return null;
  try { await writeFileAtomic(out, buf); return out; } catch (e) { return null; }
}

/** 把历史 PNG 缩略图重新编码为 JPEG 缓冲区（原文件不动，由调用方校验后再替换）。 */
async function reencodeThumbJpeg(srcPath, quality = THUMB_JPEG_QUALITY) {
  const sharp = getSharp();
  if (!sharp || !fileExists(srcPath)) return null;
  const buf = await sharp(srcPath).flatten({ background: '#ffffff' }).jpeg({ quality }).toBuffer();
  return buf && buf.length ? buf : null;
}

/** Generate a medium-size lightbox preview (long edge ~1920px) as JPEG.
 *  Uses the OS thumbnail provider (async, downscaled) so we never decode a full
 *  12~50MP original into a giant native bitmap on the main process. */
async function makePreviewAsync(filePath, previewDir, id, size = 1920) {
  const out = path.join(previewDir, id + '.jpg');
  try { if (fs.existsSync(out) && fs.statSync(out).size > 0) return out; } catch (e) {}
  if (!fileExists(filePath)) return null; // 原图已不存在：不把缺失路径交给 sharp

  let buf = null;
  try {
    let p = null;
    try { p = await nativeImage.createThumbnailFromPath(filePath, { width: size, height: size }); }
    catch (e) { /* no OS handler */ }
    if (p && !p.isEmpty()) buf = p.toJPEG(PREVIEW_JPEG_QUALITY);
  } catch (e) { /* fall through */ }
  // OS 提供程序不支持（heic/部分 png/视频等）时用 sharp 生成预览：JPEG 走
  // shrink-on-load，绝不在主进程解码整张 50MP 位图。
  if (!buf || !buf.length) {
    buf = null;
    try {
      const sharp = getSharp();
      if (!sharp) return null;
      buf = await sharp(filePath, { failOn: 'none', sequentialRead: true, limitInputPixels: 100000000 })
        .rotate()
        .flatten({ background: '#ffffff' })
        .resize(size, size, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: PREVIEW_JPEG_QUALITY })
        .toBuffer();
    } catch (e) { return null; }
  }
  if (!buf || !buf.length) return null;
  try { await writeFileAtomic(out, buf); return out; } catch (e) { return null; }
}

const HIGHRES_PIXELS = 40000000; // ≥ 4000 万像素判定为「高像素」

/** 校验缓冲区指定偏移处是否为合法的 MP4 / QuickTime ftyp 盒头（排除 HEIC 图像自身头）。 */
function isValidVideoFtyp(buf, pos) {
  if (!buf || pos < 0 || pos + 12 > buf.length) return false;
  if (buf[pos + 4] !== 0x66 || buf[pos + 5] !== 0x74 || buf[pos + 6] !== 0x79 || buf[pos + 7] !== 0x70) return false; // 'ftyp'
  const boxSize = buf.readUInt32BE(pos);
  if (boxSize < 16 || boxSize > 128) return false;
  const brand = buf.toString('latin1', pos + 8, pos + 12);
  return /^(mp4|isom|iso2|m4v |qt  |avc1|3gp|msnv|mp71)/i.test(brand);
}

/**
 * 快速检测 Android / 微信 / 小米 / vivo / OPPO / 华为 / 三星 等内嵌 MP4 的动态照片（Motion Photo）。
 * 优先只读前 64KB XMP 头部 + 精确偏移处 32 字节校验（O(1) 磁盘 I/O，不读整张大图）；
 * 仅在 XMP 声明了动态照片但偏移存在 padding 差异时才做精确 ftyp 扫描。
 * 返回 { offset, length, mime: 'video/mp4' } 或 null。
 */
async function detectEmbeddedMotionPhotoAsync(filePath, knownSize = 0) {
  const ext = extOf(filePath);
  if (!LIVE_EXT.has(ext)) return null;
  let fh = null;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const size = knownSize || (await fh.stat()).size;
    if (size < 120000) return null; // 正常动态照片含视频，至少 >120KB

    const headLen = Math.min(65536, size);
    const headBuf = Buffer.allocUnsafe(headLen);
    const { bytesRead } = await fh.read(headBuf, 0, headLen, 0);
    const headStr = headBuf.subarray(0, bytesRead).toString('latin1');

    // 1) 解析 XMP 中的 MotionPhoto v2 (Item:Length) 或 MicroVideo v1 (MicroVideoOffset)
    const hasMotionFlag = /MotionPhoto\s*=\s*["']1["']|GCamera:MotionPhoto\s*=\s*["']1["']/i.test(headStr);
    const hasMicroFlag = /MicroVideo\s*=\s*["']1["']|MicroVideoVersion\s*=\s*["']\d+["']/i.test(headStr);

    const candidateLens = [];
    const mvOffMatch = headStr.match(/MicroVideoOffset\s*=\s*["'](\d+)["']/i);
    if (mvOffMatch) candidateLens.push(Number(mvOffMatch[1]));

    // Container:Directory 中的视频 Item:Length（兼容属性顺序互换）
    const itemRe1 = /Item:Mime\s*=\s*["']video\/(?:mp4|quicktime)["'][^>]{0,200}?Item:Length\s*=\s*["'](\d+)["']/ig;
    const itemRe2 = /Item:Length\s*=\s*["'](\d+)["'][^>]{0,200}?Item:Mime\s*=\s*["']video\/(?:mp4|quicktime)["']/ig;
    for (const re of [itemRe1, itemRe2]) {
      let m;
      while ((m = re.exec(headStr)) !== null) candidateLens.push(Number(m[1]));
    }

    // 快速校验候选偏移处的 ftyp 盒头
    const probeBuf = Buffer.allocUnsafe(64);
    for (const len of candidateLens) {
      if (!Number.isFinite(len) || len < 16384 || len >= size - 1024) continue;
      const off = size - len;
      const r = await fh.read(probeBuf, 0, Math.min(64, size - off), off);
      if (r.bytesRead >= 12 && isValidVideoFtyp(probeBuf, 0)) {
        return { offset: off, length: len, mime: 'video/mp4' };
      }
      // 某些厂商在长度前后带 4~32 字节 padding，在附近小范围搜一下 ftyp
      const winStart = Math.max(1024, off - 256);
      const winLen = Math.min(512, size - winStart);
      const winBuf = Buffer.allocUnsafe(winLen);
      const wr = await fh.read(winBuf, 0, winLen, winStart);
      const fIdx = winBuf.subarray(0, wr.bytesRead).indexOf(Buffer.from('ftyp'));
      if (fIdx >= 4 && isValidVideoFtyp(winBuf, fIdx - 4)) {
        const realOff = winStart + fIdx - 4;
        return { offset: realOff, length: size - realOff, mime: 'video/mp4' };
      }
    }

    // 2) 若 XMP 明确声明了 MotionPhoto/MicroVideo，但未给出标准 Length，则扫描文件内嵌的 MP4 ftyp
    let needFullScan = hasMotionFlag || hasMicroFlag;
    // 也兼容三星 SEF（末尾带 MotionPhoto_Data / SEFT 标记）
    if (!needFullScan && (ext === '.jpg' || ext === '.jpeg')) {
      const tailLen = Math.min(512, size);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const tr = await fh.read(tailBuf, 0, tailLen, size - tailLen);
      const tailStr = tailBuf.subarray(0, tr.bytesRead).toString('latin1');
      if (tailStr.includes('MotionPhoto_Data') || tailStr.includes('SEFT')) needFullScan = true;
    }

    if (needFullScan && size <= 80 * 1024 * 1024) {
      const full = Buffer.allocUnsafe(size);
      await fh.read(full, 0, size, 0);
      // 从 MotionPhoto_Data 之后或 1KB 之后查找有效视频 ftyp
      let startAt = 1024;
      const samIdx = full.indexOf(Buffer.from('MotionPhoto_Data'));
      if (samIdx > 0) startAt = samIdx + 16;
      let cursor = startAt;
      while (cursor < size - 12) {
        const idx = full.indexOf(Buffer.from('ftyp'), cursor);
        if (idx < 4) break;
        if (isValidVideoFtyp(full, idx - 4)) {
          const off = idx - 4;
          const len = size - off;
          if (len >= 16384) return { offset: off, length: len, mime: 'video/mp4' };
        }
        cursor = idx + 4;
      }
    }
    return null;
  } catch (e) {
    return null;
  } finally {
    if (fh) { try { await fh.close(); } catch (e) {} }
  }
}

/** 将内嵌动态照片的 MP4 视频片段原子提取到缓存文件（仅在首次播放时按需触发，耗时 <3ms）。 */
async function extractEmbeddedLiveVideo(srcPath, offset, length, outPath) {
  if (!srcPath || !(offset > 0) || !(length > 0)) return null;
  try {
    if (fs.existsSync(outPath) && fs.statSync(outPath).size === length) return outPath;
  } catch (e) {}
  await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
  const fh = await fs.promises.open(srcPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let readTotal = 0;
    while (readTotal < length) {
      const r = await fh.read(buf, readTotal, length - readTotal, offset + readTotal);
      if (!r.bytesRead) break;
      readTotal += r.bytesRead;
    }
    if (readTotal < 16384) return null;
    await writeFileAtomic(outPath, readTotal === length ? buf : buf.subarray(0, readTotal));
    return outPath;
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * 关联同目录同名的 Apple Live Photo / 伴生实况照片（如 IMG_2362.JPG/HEIC + IMG_2362.MOV）。
 * 仅对非回收站媒体生效；返回本次新关联的数量。
 */
function linkPairedLivePhotos(mediaMap) {
  const byDirStem = new Map();
  for (const m of Object.values(mediaMap || {})) {
    if (!m || m.trashed || !m.path) continue;
    const p = path.parse(m.path);
    const key = (p.dir + '/' + p.name).replace(/\\/g, '/').toLowerCase();
    let arr = byDirStem.get(key);
    if (!arr) { arr = []; byDirStem.set(key, arr); }
    arr.push(m);
  }
  let linked = 0;
  for (const arr of byDirStem.values()) {
    if (arr.length < 2) continue;
    const imgs = arr.filter(m => m.type === 'image' && LIVE_EXT.has(extOf(m.path)));
    // Apple Live Photo 伴生文件通常是 .mov，部分导出工具为短 .mp4（限制 ≤40MB 避免把同名长电影误判为 Live）
    const vid = arr.find(m => m.type === 'video' && (extOf(m.path) === '.mov' || (extOf(m.path) === '.mp4' && (m.size || 0) <= 40 * 1024 * 1024)));
    if (!imgs.length || !vid) continue;
    for (const img of imgs) {
      if (!Array.isArray(img.kinds)) img.kinds = [];
      const changed = img.liveVideoPath !== vid.path || !img.kinds.includes('live');
      img.liveVideoPath = vid.path;
      img.liveVideoId = vid.id;
      if (!img.kinds.includes('live')) img.kinds.push('live');
      if (changed) linked++;
    }
  }
  return linked;
}

/** Detect pano / 360 / screenshot / gif / live / highres / hdr / slowmo / screenrec. */
function classify(name, meta, type, xmpOverride = null) {
  const lower = String(name || '').toLowerCase();
  const tags = [];
  const w = Number(meta && meta.width) || 0;
  const h = Number(meta && meta.height) || 0;
  const xmp = xmpOverride !== null ? xmpOverride : (meta && meta.panoXmp) || null;
  if (type === 'video') {
    tags.push('video');
    for (const sub of detectVideoSubtypes(name, meta)) {
      if (!tags.includes(sub)) tags.push(sub);
    }
  } else {
    const isShot = detectScreenshot(name, meta, type, xmp);
    if (isShot) tags.push('screenshot');
    const panoRes = isShot ? { is360: false, isPanorama: false } : detectPanoAnd360(name, meta, type, xmp);
    if (panoRes.is360) tags.push('360');
    else if (panoRes.isPanorama) tags.push('panorama');
    if ((xmp && xmp.isAnimated) || /\.gif$/i.test(lower)) tags.push('gif');
    if (/(?:^|[\s_\-.])(live|mvimg|实况)(?:$|[\s_\-.0-9])/.test(lower)) tags.push('live');
  }
  if (w * h >= HIGHRES_PIXELS) tags.push('highres');
  if (type === 'raw') tags.push('raw');
  return tags;
}

module.exports = {
  walk, walkAsync, readMeta, makeThumbAsync, makePreviewAsync, reencodeThumbJpeg,
  classify, detectEmbeddedMotionPhotoAsync, extractEmbeddedLiveVideo, linkPairedLivePhotos,
  readPanoXmpAsync, detectPanoAnd360, detectScreenshot, detectVideoSubtypes, probeVideoHdrAsync, writeFileAtomic,
  idFor, typeOf, isMedia, extOf, IMAGE_EXT, VIDEO_EXT, RAW_EXT, LIVE_EXT, HIGHRES_PIXELS
};
