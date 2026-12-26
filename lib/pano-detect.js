'use strict';
/**
 * 高精度媒体类型特征识别引擎：
 *  1) 360° 球面全景照片（360）：XMP GPano 球面投影 + 覆盖比例 ≥88%×75%，或专业 360° 相机 + 精确 2:1，杜绝裸数字 360 误判；
 *  2) 全景照片（panorama）：XMP GPano 局部全景、iOS EXIF CustomRendered=6/Panorama、全景目录、或带真实相机 EXIF 的超宽幅拼接图，
 *     彻底排除无 EXIF 网络横幅/表情包/20:9~21:9 屏幕/2.39:1 电影裁切/手机聊天长截图；
 *  3) 截图（screenshot）：支持文件名、Screenshots/截屏目录、iOS/macOS EXIF/XMP UserComment=Screenshot（解决 IMG_xxxx.PNG 漏检）、
 *     无相机光学参数的 PNG 标准手机/电脑屏幕分辨率及手机滚动长截图；
 *  4) 动图（gif）：GIF + 真正包含多帧动画的动态 WebP（VP8X Animation flag）与 APNG（acTL chunk），单帧静态 WebP/PNG 绝不误判；
 *  5) 慢动作（slowmo）：≥100fps 高帧率视频或明确 Slo-Mo 命名；
 *  6) 屏幕录制（screenrec）：手机/电脑录屏视频（RPReplay / ScreenRecorder / 录屏等）。
 */
const fs = require('fs');
const path = require('path');

const XMP_READ_EXT = new Set(['.jpg', '.jpeg', '.heic', '.heif', '.tif', '.tiff', '.webp', '.png', '.dng']);
const SCREEN_LIKE_EXT = new Set(['.png', '.gif', '.bmp', '.webp']);

// 主流手机/平板/电脑标准屏幕精确像素（长边×短边），用于：1) 排除误判全景；2) 识别无相机 EXIF 的 PNG 原生截图
const STANDARD_SCREEN_DIMS = new Set([
  // iPhone / iPad
  '1334x750', '1792x828', '1920x1080', '2208x1242', '2436x1125', '2532x1170', '2556x1179',
  '2622x1206', '2688x1242', '2778x1284', '2796x1290', '2868x1320',
  '2048x1536', '2160x1620', '2224x1668', '2266x1488', '2360x1640', '2388x1668', '2420x1668', '2732x2048', '2752x2064',
  // Android 1080p / 1.5K / 2K
  '2160x1080', '2240x1080', '2280x1080', '2312x1080', '2340x1080', '2376x1080', '2400x1080', '2408x1080', '2412x1080', '2460x1080', '2520x1080',
  '2670x1200', '2712x1220', '2772x1240', '2780x1264', '2800x1260', '2844x1260',
  '2960x1440', '3040x1440', '3088x1440', '3120x1440', '3168x1440', '3200x1440', '3216x1440',
  // PC / Mac / Ultrawide Monitors
  '1366x768', '1440x900', '1600x900', '1680x1050', '1920x1200', '2560x1080', '2560x1440', '2560x1600',
  '2880x1800', '3024x1964', '3456x2234', '3440x1440', '3840x1600', '3840x2160', '5120x1440', '5120x2880'
]);

const MOBILE_SCREEN_WIDTHS = new Set([720, 750, 828, 1080, 1125, 1170, 1179, 1200, 1206, 1220, 1240, 1242, 1260, 1264, 1280, 1284, 1290, 1320, 1440]);

const CAMERA_360_RE = /ricoh\s*theta|\btheta\s*(?:s|sc|sc2|v|z1|x)\b|gopro\s*(?:max|fusion)|gear\s*360|qoocam|mi\s*sphere|mijia\s*360|virb\s*360|keymission\s*360|\bvuze\b|\bpanono\b|\btrisio\b|labpano|pilot\s*era|insta360\s*(?:one|x\d|pro|titan|air|nano|evo)/i;

const NAME_360_STRONG_RE = /(?:^|[\s_\-.])(?:equirectangular|photosphere|photo[\s_\-]?sphere|vr360|360vr|pano360|360pano|360deg|360度|360全景|球面全景)(?:$|[\s_\-.0-9])/i;
const NAME_360_CAM_RE = /(?:^|[\s_\-.])(?:insta360|theta360|ricoh[\s_\-]?theta)(?:$|[\s_\-.0-9])/i;
const NAME_PANO_RE = /(?:^|[\s_\-.])(?:pano|panorama|panoramic|全景)(?:$|[\s_\-.0-9])/i;

const NAME_SCREENSHOT_RE = /screenshot|screen[\s_\-]?shot|截图|截屏|屏幕快照|屏幕截图|snipaste|pixpin|sharex|greenshot|flameshot|xbox\s*game\s*bar|qq截图|微信截图/i;
const DIR_SCREENSHOT_RE = /(?:^|[\\/])(?:screenshots?|截屏|截图|屏幕截图|snipaste)(?:$|[\\/])/i;
const DIR_PANO_RE = /(?:^|[\\/])(?:panoramas?|全景)(?:$|[\\/])/i;

const NAME_SCREENREC_RE = /screen[\s_\-]?record(?:er|ing)?|rpreplay[\s_\-]|录屏|屏幕录制|bandicam|obs[\s_\-]\d/i;
const DIR_SCREENREC_RE = /(?:^|[\\/])(?:screen\s*record(?:er|ings?)|录屏|屏幕录制|captures)(?:$|[\\/])/i;
const NAME_SLOWMO_RE = /(?:^|[\s_\-.])(?:slo[\s_\-]?mo|slow[\s_\-]?mo|slowmotion|慢动作|hsr[\s_\-]?(?:120|240|480|960))(?:$|[\s_\-.0-9])/i;

function parseXmpTag(str, tag) {
  const attrRe = new RegExp(`GPano:${tag}\\s*=\\s*["']([^"']+)["']`, 'i');
  const m1 = attrRe.exec(str);
  if (m1) return m1[1].trim();
  const elemRe = new RegExp(`<GPano:${tag}[^>]*>([^<]+)</GPano:${tag}>`, 'i');
  const m2 = elemRe.exec(str);
  return m2 ? m2[1].trim() : '';
}

/**
 * 一次文件头读取（≤128KB）同时提取：
 *  - XMP GPano 全景/球面元数据
 *  - XMP UserComment / Apple Screenshot 截图标记
 *  - WebP / PNG / GIF 真实多帧动画标记（isAnimated）
 */
async function readPanoXmpAsync(filePath) {
  if (!filePath) return null;
  const ext = path.extname(filePath).toLowerCase();
  if (!XMP_READ_EXT.has(ext) && ext !== '.gif') return null;
  let fh = null;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const st = await fh.stat();
    if (!st.isFile() || st.size < 16) return null;
    const len = Math.min(st.size, 131072);
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, 0);
    const slice = buf.subarray(0, bytesRead);

    // 1) 真实多帧动图检测（GIF / Animated WebP / APNG）
    let isAnimated = false;
    if (ext === '.gif') {
      isAnimated = bytesRead >= 6 && slice.toString('latin1', 0, 4) === 'GIF8';
    } else if (ext === '.webp' && bytesRead >= 30) {
      if (slice.toString('latin1', 0, 4) === 'RIFF' && slice.toString('latin1', 8, 12) === 'WEBP') {
        const chunk = slice.toString('latin1', 12, 16);
        if (chunk === 'VP8X' && (slice[20] & 0x02) !== 0) isAnimated = true;
        else if (slice.subarray(0, Math.min(bytesRead, 256)).includes(Buffer.from('ANIM'))) isAnimated = true;
      }
    } else if (ext === '.png' && bytesRead >= 64) {
      // APNG 在 IDAT 之前必有 acTL 动画控制块
      const idatPos = slice.indexOf(Buffer.from('IDAT'));
      const searchEnd = idatPos > 0 ? idatPos : Math.min(bytesRead, 4096);
      if (slice.subarray(0, searchEnd).includes(Buffer.from('acTL'))) isAnimated = true;
    }

    if (ext === '.gif') return { isAnimated, hasGPano: false };

    const str = slice.toString('latin1');
    // 2) iOS / macOS XMP 截图标记（如 <exif:UserComment>...Screenshot...</exif:UserComment>）
    const xmpScreenshot = /UserComment[^>]*>(?:\s*<rdf:Alt>\s*<rdf:li[^>]*>)?\s*Screenshot\s*</i.test(str) ||
      /exif:UserComment\s*=\s*["']Screenshot["']/i.test(str);

    // 3) GPano / 厂商显式全景标记
    const hasGPano = str.includes('GPano:') || str.includes('ns.google.com/photos/1.0/panorama');
    if (!hasGPano) {
      const explicitPano = /CaptureMode\s*=\s*["']Panorama["']|PanoramaMode\s*=\s*["'](?:1|true|panorama)["']|drone-dji:PanoMode|IsPanorama\s*=\s*["'](?:1|true)["']/i.test(str);
      if (!explicitPano && !xmpScreenshot && !isAnimated) return null;
      return { hasGPano: false, explicitPano, xmpScreenshot, isAnimated };
    }

    const projectionType = parseXmpTag(str, 'ProjectionType').toLowerCase();
    const useViewerRaw = parseXmpTag(str, 'UsePanoramaViewer').toLowerCase();
    const useViewer = useViewerRaw === 'true' || useViewerRaw === '1';
    const fullW = Number(parseXmpTag(str, 'FullPanoWidthPixels')) || 0;
    const fullH = Number(parseXmpTag(str, 'FullPanoHeightPixels')) || 0;
    const cropW = Number(parseXmpTag(str, 'CroppedAreaImageWidthPixels')) || 0;
    const cropH = Number(parseXmpTag(str, 'CroppedAreaImageHeightPixels')) || 0;
    const stitcher = parseXmpTag(str, 'StitchingSoftware') || parseXmpTag(str, 'CaptureSoftware') || '';

    return {
      hasGPano: true,
      projectionType,
      useViewer,
      fullW, fullH, cropW, cropH,
      stitcher,
      xmpScreenshot,
      isAnimated
    };
  } catch (e) {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

function displayDimensions(meta) {
  let w = Number(meta && meta.width) || 0;
  let h = Number(meta && meta.height) || 0;
  const o = Number(meta && meta.orientation) || 1;
  if (o >= 5 && o <= 8) { const t = w; w = h; h = t; }
  return { w, h };
}

/** 精准判定静态图片是否为「截图（Screenshot）」。 */
function detectScreenshot(name, meta, type, xmp) {
  if (type !== 'image') return false;
  const fullPath = String((meta && meta.path) || name || '');
  const baseName = String(name || path.basename(fullPath)).toLowerCase();
  const ext = path.extname(baseName);

  // 1) EXIF / XMP 显式标记为 Screenshot（iPhone / iPad / macOS 原生截图）
  if ((meta && meta.exifScreenshot) || (xmp && xmp.xmpScreenshot)) return true;

  // 若带有真实相机光学曝光参数（如快门/焦距/光圈，或非截图的相机型号且不在 Screenshots 目录），排除误判
  const camera = String((meta && meta.camera) || '').trim();
  const hasOpticalExif = !!(meta && meta.hasOpticalExif);

  // 2) 文件名或所属目录明确为截图（如 Screenshots/、截屏、Snipaste_...）
  if (NAME_SCREENSHOT_RE.test(baseName)) return true;
  if (fullPath && DIR_SCREENSHOT_RE.test(fullPath) && !hasOpticalExif) return true;

  if (camera || hasOpticalExif) return false;

  const { w, h } = displayDimensions(meta);
  if (w <= 0 || h <= 0) return false;
  const longEdge = Math.max(w, h);
  const shortEdge = Math.min(w, h);
  const dimKey = `${longEdge}x${shortEdge}`;

  // 3) 无相机型号的 PNG 图像且精确匹配手机/平板/电脑标准屏幕分辨率
  if (ext === '.png' && STANDARD_SCREEN_DIMS.has(dimKey)) return true;

  // 4) 无相机型号的手机滚动长截图（宽度精确命中手机屏幕物理宽度，且高宽比 ≥ 2.35、高度 ≥ 2400）
  if ((ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp') &&
      MOBILE_SCREEN_WIDTHS.has(w) && (h / w) >= 2.35 && h >= 2400) {
    return true;
  }

  return false;
}

/** 精准判定「360° 照片」与「全景照片」（两者互斥，视频与截图均返回 false）。 */
function detectPanoAnd360(name, meta, type, xmp) {
  if (type === 'video') return { is360: false, isPanorama: false, reason: 'video' };
  if (detectScreenshot(name, meta, type, xmp)) {
    return { is360: false, isPanorama: false, reason: 'excluded-screenshot' };
  }

  const fullPath = String((meta && meta.path) || name || '');
  const lowerName = String(name || '').toLowerCase();
  const ext = path.extname(lowerName);
  const camera = String((meta && meta.camera) || '').trim();
  const hasCamera = camera.length >= 2;
  const { w, h } = displayDimensions(meta);
  const hasDims = w > 0 && h > 0;
  const ratio = hasDims ? (w / h) : 0;
  const invRatio = hasDims ? (h / w) : 0;
  const longEdge = Math.max(w, h);
  const shortEdge = Math.min(w, h);
  const isCommonScreen = hasDims && STANDARD_SCREEN_DIMS.has(`${longEdge}x${shortEdge}`);

  // ==================== 1) 判定 360° 球面全景照片 ====================
  if (xmp && xmp.hasGPano) {
    const isSphericalProj = xmp.projectionType === 'equirectangular' || xmp.projectionType === 'spherical' || xmp.projectionType === 'cubemap';
    if (isSphericalProj) {
      if (xmp.fullW > 0 && xmp.cropW > 0) {
        const hCov = xmp.cropW / xmp.fullW;
        const vCov = (xmp.fullH > 0 && xmp.cropH > 0) ? (xmp.cropH / xmp.fullH) : 1;
        if (hCov >= 0.88 && vCov >= 0.75) {
          return { is360: true, isPanorama: false, reason: 'xmp-gpano-360' };
        }
        return { is360: false, isPanorama: true, reason: 'xmp-gpano-partial-pano' };
      }
      if (!hasDims || (ratio >= 1.94 && ratio <= 2.06)) {
        return { is360: true, isPanorama: false, reason: 'xmp-equirectangular' };
      }
      return { is360: false, isPanorama: true, reason: 'xmp-pano-wide' };
    }
    if (xmp.useViewer || xmp.fullW > 0 || xmp.projectionType) {
      return { is360: false, isPanorama: true, reason: 'xmp-gpano-pano' };
    }
  }

  if (hasCamera && CAMERA_360_RE.test(camera) && hasDims && ratio >= 1.97 && ratio <= 2.03 && w >= 2000) {
    return { is360: true, isPanorama: false, reason: 'camera-360-2to1' };
  }

  if (NAME_360_STRONG_RE.test(lowerName) && (!hasDims || (ratio >= 1.85 && ratio <= 2.15))) {
    return { is360: true, isPanorama: false, reason: 'name-360-strong' };
  }
  if (NAME_360_CAM_RE.test(lowerName) && hasDims && ratio >= 1.96 && ratio <= 2.04 && w >= 1800) {
    return { is360: true, isPanorama: false, reason: 'name-360-camera' };
  }

  // ==================== 2) 判定普通全景照片（Panorama） ====================
  // iOS EXIF CustomRendered = 6 / Panorama 或厂商 XMP 显式全景标记
  if ((meta && meta.exifPanorama) || (xmp && xmp.explicitPano)) {
    return { is360: false, isPanorama: true, reason: 'exif-or-xmp-pano' };
  }

  // 严格词边界文件名标记（如 PANO_20240501.jpg、全景_01.jpg）或位于 Panoramas/全景 文件夹内
  if (NAME_PANO_RE.test(lowerName)) {
    if (!hasDims || Math.max(ratio, invRatio) >= 1.75) {
      return { is360: false, isPanorama: true, reason: 'name-pano' };
    }
  }
  if (fullPath && DIR_PANO_RE.test(fullPath) && hasDims && Math.max(ratio, invRatio) >= 2.0) {
    return { is360: false, isPanorama: true, reason: 'dir-pano' };
  }

  // 几何比例兜底：要求必须具备真实相机 EXIF（彻底杜绝无 EXIF 的网页横幅/台词拼接长图/表情包误判！）
  if (hasCamera && hasDims && !isCommonScreen && !SCREEN_LIKE_EXT.has(ext)) {
    if (ratio >= 2.48 && w >= 2400 && h >= 600) {
      return { is360: false, isPanorama: true, reason: 'geom-camera-horiz' };
    }
    if (invRatio >= 2.6 && h >= 3000 && w >= 800) {
      return { is360: false, isPanorama: true, reason: 'geom-camera-vert' };
    }
  }

  return { is360: false, isPanorama: false, reason: 'normal' };
}

/** 识别视频细分媒体类型：屏幕录制（screenrec）、慢动作（slowmo）、HDR 视频（hdr）。 */
function detectVideoSubtypes(name, meta) {
  const out = [];
  const fullPath = String((meta && meta.path) || name || '');
  const baseName = String(name || path.basename(fullPath));
  const fps = Number((meta && meta.fps) || (meta && meta.hdr && meta.hdr.fps)) || 0;
  const isHdr = !!(meta && meta.hdr && meta.hdr.isHdr);
  if (isHdr) out.push('hdr');
  if (fps >= 100 || NAME_SLOWMO_RE.test(baseName)) out.push('slowmo');
  if (NAME_SCREENREC_RE.test(baseName) || (fullPath && DIR_SCREENREC_RE.test(fullPath))) out.push('screenrec');
  return out;
}

module.exports = {
  readPanoXmpAsync,
  detectPanoAnd360,
  detectScreenshot,
  detectVideoSubtypes,
  displayDimensions,
  CAMERA_360_RE
};
