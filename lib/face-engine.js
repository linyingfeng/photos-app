'use strict';
/**
 * 人脸识别引擎（独立 AI 工作进程，纯 GPU DirectML 批量加速，杜绝 GPU+CPU 混合推理）。
 * 使用本地 insightface 官方 antelopev2 三模型：
 *   det        —— SCRFD-10G 人脸检测（scrfd_10g_bnkps），输出 box + 5 点关键点 + 置信度
 *   rec        —— GLInt-R100 人脸特征（glintr100，249MB），对齐 112×112 → 512 维向量
 *   genderage  —— 性别/年龄，对齐 96×96 → 3 维输出
 *
 * 2026-12-04 纯 GPU 满血重构：
 *  - 当检测到 AMD / NVIDIA / Intel 独显或核显时，det + rec + genderage 全部 100% 跑在 DirectML GPU 上，
 *    不再把 genderage 留在 CPU 混合计算；三模型均通过 onnx-gpu-opt.js 开启原生动态 batch；
 *  - 支持外部传入已扫描好的 origW/origH 跳过重复 metadata() 读盘，加快高分辨率原图解码喂给 GPU；
 *  - 新增 releaseAll() 主动释放全部 GPU 会话，配合工作进程退出实现停止识别后显存立即归零。
 */
const path = require('path');
const fs = require('fs');
const perfLimit = require('./perf-limit');
const gpuAccel = require('./gpu-accel');
const onnxGpuOpt = require('./onnx-gpu-opt');
const { Recycler, envEvery } = require('./session-recycle');

let ort = null, sharp = null;
let detSession = null, recSession = null, genSession = null;
let detDynamicBatch = false, recDynamicBatch = false, genDynamicBatch = false;
let sessionMode = null;
let activeProvider = 'cpu';
let activeAdapter = '';
let loading = null;
let modelDir = null;

const rec = new Recycler('face');

async function releaseSessionsAsync(reason) {
  if (loading) { try { await loading; } catch (e) {} }
  const list = [detSession, recSession, genSession].filter(Boolean);
  detSession = recSession = genSession = null;
  detDynamicBatch = false; recDynamicBatch = false; genDynamicBatch = false;
  sessionMode = null;
  rec.reset();
  for (const s of list) {
    try { if (typeof s.release === 'function') await s.release(); } catch (e) {}
  }
  if (list.length) console.log('[face] 已释放推理会话（' + reason + '）');
  return list.length > 0;
}

function releaseSessions(reason) {
  if (loading) return false;
  const had = !!(detSession || recSession || genSession);
  perfLimit.release(detSession); perfLimit.release(recSession); perfLimit.release(genSession);
  detSession = recSession = genSession = null;
  detDynamicBatch = false; recDynamicBatch = false; genDynamicBatch = false;
  sessionMode = null;
  rec.reset();
  if (had) console.log('[face] 推理会话按批重建（' + reason + '），已进入第', rec.generation, '代');
  return had;
}

const DET_SIZE = (() => { const n = Number(process.env.FACE_DET_SIZE); return Number.isFinite(n) && n >= 128 && n <= 640 ? n : 640; })();
const DET_FLOATS = 3 * DET_SIZE * DET_SIZE;
const REC_FLOATS = 3 * 112 * 112;
const GEN_FLOATS = 3 * 96 * 96;
// 送入检测/对齐的解码上限。2026-12-06 实测（257 张真实照片 A/B）：提高到 1536 对召回几乎无增益
// （多检出 3 张、少检出 4 张），单张解码却慢约 30%，故保持 1024。
const SRC_MAX = 1024;
const STEPS = [8, 16, 32];
const ANCHORS_PER_CELL = 2;
// 2026-12-06 默认检测阈值 0.65 → 0.55：提高小脸/侧脸召回率（误检由聚类阶段
// embNorm/flipCos 质量门控与同照片互斥约束兜底，不会污染人物分组）
const DET_THRESHOLD = 0.55;
const NMS_IOU = 0.4;
const ARC_TPL = [
  [38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366],
  [41.5493, 92.3655], [70.7299, 92.2041]
];

function init(dir) { modelDir = dir; }

function filePresent(p) { try { return fs.statSync(p).isFile(); } catch (e) { return false; } }

function ensureDeps() {
  if (!ort) ort = require('onnxruntime-node');
  if (!sharp) sharp = require('sharp');
}

async function createDetSmart(detP, wantGpu) {
  if (wantGpu) {
    try {
      const opt = onnxGpuOpt.optimizeDetForGpu(detP);
      if (opt && opt.buffer) {
        const res = await gpuAccel.createSession(opt.buffer, perfLimit, {
          preferGpu: true, noFallbackCpu: true, label: 'det-dml-batch'
        });
        return { ...res, dynamicBatch: !!opt.dynamicBatch };
      }
    } catch (e) {
      console.warn('[face] det GPU 动态批优化回退原模型:', e.message);
    }
  }
  const res = await gpuAccel.createSession(detP, perfLimit, { preferGpu: wantGpu, label: 'det-orig' });
  return { ...res, dynamicBatch: false };
}

async function createRecSmart(recP, wantGpu) {
  if (wantGpu) {
    try {
      const opt = onnxGpuOpt.optimizeRecForGpu(recP);
      if (opt && opt.buffer) {
        const res = await gpuAccel.createSession(opt.buffer, perfLimit, {
          preferGpu: true, noFallbackCpu: true, label: 'rec-dml-batch'
        });
        return { ...res, dynamicBatch: !!opt.dynamicBatch };
      }
    } catch (e) {
      console.warn('[face] rec GPU 动态批优化回退原模型:', e.message);
    }
  }
  const res = await gpuAccel.createSession(recP, perfLimit, { preferGpu: wantGpu, label: 'rec-orig' });
  return { ...res, dynamicBatch: false };
}

async function createGenSmart(genP, wantGpu) {
  if (wantGpu) {
    try {
      const opt = onnxGpuOpt.optimizeGenderAgeForGpu(genP);
      if (opt && opt.buffer) {
        const res = await gpuAccel.createSession(opt.buffer, perfLimit, {
          preferGpu: true, noFallbackCpu: true, label: 'genderage-dml-batch'
        });
        return { ...res, dynamicBatch: !!opt.dynamicBatch };
      }
    } catch (e) {
      console.warn('[face] genderage GPU 动态批优化回退原模型:', e.message);
    }
  }
  const res = await gpuAccel.createSession(genP, perfLimit, { preferGpu: wantGpu, label: 'genderage-orig' });
  return { ...res, dynamicBatch: false };
}

async function ensureSessions() {
  ensureDeps();
  if (rec.due) releaseSessions('人脸三模型');
  const cur = perfLimit.getMode();
  if (detSession && recSession && genSession && (activeProvider === 'dml' || sessionMode === cur)) return;
  if (loading) return loading;
  const job = (async () => {
    if (detSession || recSession || genSession) {
      perfLimit.release(detSession); perfLimit.release(recSession); perfLimit.release(genSession);
      detSession = recSession = genSession = null;
    }
    const detP = path.join(modelDir, 'face', 'det.onnx');
    const recP = path.join(modelDir, 'face', 'rec.onnx');
    const genP = path.join(modelDir, 'face', 'genderage.onnx');
    for (const p of [detP, recP, genP]) if (!fs.existsSync(p)) throw new Error('人脸模型不存在：' + p);

    const gpuInfo = await gpuAccel.detectGpuAsync();
    const wantGpu = !!(gpuInfo.available && gpuInfo.provider === 'dml' && gpuAccel.canUseDml());

    // 有 GPU 时三模型（det + rec + genderage）100% 全部走纯 DirectML GPU，绝不做混合计算
    const dRes = await createDetSmart(detP, wantGpu);
    const rRes = await createRecSmart(recP, wantGpu);
    const gRes = await createGenSmart(genP, wantGpu);
    detSession = dRes.session;
    recSession = rRes.session;
    genSession = gRes.session;
    detDynamicBatch = !!dRes.dynamicBatch;
    recDynamicBatch = !!rRes.dynamicBatch;
    genDynamicBatch = !!gRes.dynamicBatch;
    activeProvider = (dRes.provider === 'dml' && rRes.provider === 'dml') ? 'dml' : 'cpu';
    activeAdapter = rRes.adapterName || dRes.adapterName || '';
    sessionMode = cur;
    rec.every = activeProvider === 'dml' ? 6000 : envEvery();
    console.log('[face] 三模型就绪 | 加速:',
      activeProvider === 'dml'
        ? (`纯 DirectML GPU (${activeAdapter}, det=${detDynamicBatch}, rec=${recDynamicBatch}, gen=${gRes.provider}/${genDynamicBatch})`)
        : ('CPU ' + perfLimit.threads() + '线程'),
      '| 档位:', cur);
  })();
  loading = job;
  try { return await job; } finally { if (loading === job) loading = null; }
}

function iou(a, b) {
  const x1 = Math.max(a.x1, b.x1), y1 = Math.max(a.y1, b.y1);
  const x2 = Math.min(a.x2, b.x2), y2 = Math.min(a.y2, b.y2);
  const i = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const u = (a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - i;
  return u > 0 ? i / u : 0;
}

function decodeDetArrays(cls, bbox, lmk, threshold) {
  const boxes = [];
  for (let k = 0; k < 3; k++) {
    const stride = STEPS[k];
    const fm = DET_SIZE / stride;
    const clsK = cls[k], bK = bbox[k], LK = lmk[k];
    for (let i = 0; i < clsK.length; i++) {
      const score = clsK[i];
      if (score < threshold) continue;
      const cell = Math.floor(i / ANCHORS_PER_CELL);
      const gr = Math.floor(cell / fm), gc = cell % fm;
      const ax = gc * stride;
      const ay = gr * stride;
      const b = i * 4, l = i * 10;
      const x1 = ax - bK[b] * stride, y1 = ay - bK[b + 1] * stride;
      const x2 = ax + bK[b + 2] * stride, y2 = ay + bK[b + 3] * stride;
      const pts = [];
      for (let j = 0; j < 5; j++) {
        pts.push([ax + LK[l + j * 2] * stride, ay + LK[l + j * 2 + 1] * stride]);
      }
      boxes.push({ score, x1, y1, x2, y2, points: pts });
    }
  }
  boxes.sort((a, b) => b.score - a.score);
  const picked = [];
  for (const bx of boxes) {
    if (picked.some(p => iou(bx, p) > NMS_IOU)) continue;
    picked.push(bx);
  }
  return picked;
}

function decodeDet(out, names, threshold, batchIdx = 0, batchSize = 1) {
  const slice = (idx) => {
    const arr = out[names[idx]].data;
    if (batchSize <= 1) return arr;
    const per = arr.length / batchSize;
    return arr.subarray(batchIdx * per, (batchIdx + 1) * per);
  };
  return decodeDetArrays(
    [slice(0), slice(1), slice(2)],
    [slice(3), slice(4), slice(5)],
    [slice(6), slice(7), slice(8)],
    threshold
  );
}

function alignFace(rgb, imgW, imgH, points, size) {
  let mx = 0, my = 0, tx = 0, ty = 0;
  const scale = size / 112;
  for (let i = 0; i < 5; i++) { mx += points[i][0]; my += points[i][1]; tx += ARC_TPL[i][0] * scale; ty += ARC_TPL[i][1] * scale; }
  mx /= 5; my /= 5; tx /= 5; ty /= 5;
  let numA = 0, numB = 0, den = 0;
  for (let i = 0; i < 5; i++) {
    const x = points[i][0] - mx, y = points[i][1] - my;
    const u = ARC_TPL[i][0] * scale - tx, v = ARC_TPL[i][1] * scale - ty;
    numA += x * u + y * v; numB += x * v - y * u; den += x * x + y * y;
  }
  if (!den) return null;
  const a = numA / den, b = numB / den;
  const e = tx - a * mx + b * my;
  const f = ty - b * mx - a * my;
  const out = new Uint8Array(size * size * 3);
  const scale2 = a * a + b * b;
  if (!scale2) return null;
  for (let qy = 0; qy < size; qy++) for (let qx = 0; qx < size; qx++) {
    const px = (a * (qx - e) + b * (qy - f)) / scale2;
    const py = (-b * (qx - e) + a * (qy - f)) / scale2;
    const x0 = Math.floor(px), y0 = Math.floor(py), fx = px - x0, fy = py - y0;
    if (x0 < 0 || y0 < 0 || x0 >= imgW - 1 || y0 >= imgH - 1) continue;
    for (let c = 0; c < 3; c++) {
      const v = rgb[(y0 * imgW + x0) * 3 + c] * (1 - fx) * (1 - fy)
        + rgb[(y0 * imgW + x0 + 1) * 3 + c] * fx * (1 - fy)
        + rgb[((y0 + 1) * imgW + x0) * 3 + c] * (1 - fx) * fy
        + rgb[((y0 + 1) * imgW + x0 + 1) * 3 + c] * fx * fy;
      out[(qy * size + qx) * 3 + c] = v;
    }
  }
  return out;
}

function flipH(rgb, size) {
  const out = new Uint8Array(rgb.length);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const src = (y * size + (size - 1 - x)) * 3;
      const dst = (y * size + x) * 3;
      out[dst] = rgb[src];
      out[dst + 1] = rgb[src + 1];
      out[dst + 2] = rgb[src + 2];
    }
  }
  return out;
}

function toCHW(rgb, size, raw = false, denom = 127.5) {
  const plane = size * size;
  const arr = new Float32Array(3 * plane);
  if (raw) {
    for (let i = 0; i < plane; i++) {
      arr[i] = rgb[i * 3];
      arr[plane + i] = rgb[i * 3 + 1];
      arr[2 * plane + i] = rgb[i * 3 + 2];
    }
  } else {
    const inv = 1 / denom;
    for (let i = 0; i < plane; i++) {
      arr[i] = (rgb[i * 3] - 127.5) * inv;
      arr[plane + i] = (rgb[i * 3 + 1] - 127.5) * inv;
      arr[2 * plane + i] = (rgb[i * 3 + 2] - 127.5) * inv;
    }
  }
  return arr;
}

function l2norm(arr) {
  let norm = 0;
  for (let i = 0; i < arr.length; i++) norm += arr[i] * arr[i];
  return Math.sqrt(norm);
}

function l2normalize(arr) {
  const norm = l2norm(arr) || 1;
  const out = new Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = arr[i] / norm;
  return out;
}

function faceGeometry(pts) {
  const le = pts[0], re = pts[1], nose = pts[2], lm = pts[3], rm = pts[4];
  const ex = re[0] - le[0], ey = re[1] - le[1];
  const eyeDist2 = ex * ex + ey * ey;
  const eyeDist = Math.sqrt(eyeDist2);
  const mx = (lm[0] + rm[0]) / 2 - (le[0] + re[0]) / 2;
  const my = (lm[1] + rm[1]) / 2 - (le[1] + re[1]) / 2;
  const emDist = Math.hypot(mx, my);
  if (eyeDist < 3 || emDist < 3) return { valid: false, frontal: 0 };
  const proj = ((nose[0] - le[0]) * ex + (nose[1] - le[1]) * ey) / eyeDist2;
  const frontal = Math.max(0, Math.min(1, 1 - Math.abs(proj - 0.5) * 2));
  return { valid: true, frontal };
}

async function decodeSource(filePath, knownW, knownH) {
  ensureDeps();
  const img = sharp(filePath, { failOn: 'none', sequentialRead: true });
  let origW = Number(knownW) || 0;
  let origH = Number(knownH) || 0;
  if (origW <= 0 || origH <= 0) {
    const meta = await img.metadata();
    const rotated = (meta.orientation || 1) >= 5 && (meta.orientation || 1) <= 8;
    origW = (rotated ? meta.height : meta.width) || SRC_MAX;
    origH = (rotated ? meta.width : meta.height) || SRC_MAX;
  }
  const src = await img
    .rotate()
    .resize(SRC_MAX, SRC_MAX, { fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data: src.data, srcW: src.info.width, srcH: src.info.height, origW, origH };
}

/** 独立解码 + 生成 640×640 det CHW 输入（传入已知原图宽高时跳过重复读盘 metadata）。 */
async function decodeForDet(filePath, fallbackPath, knownW, knownH) {
  // 只把真实存在的文件交给 sharp：视频等没有原图时 target（预览图）多半不存在，
  // 并发打开缺失文件曾触发 sharp 0.35.5 的原生崩溃（已升级修复，这里再做一层防御）。
  const candidates = [filePath, ...(Array.isArray(fallbackPath) ? fallbackPath : [fallbackPath])]
    .filter((p, i, arr) => typeof p === 'string' && p && arr.indexOf(p) === i && filePresent(p));
  let decoded = null, lastError = null;
  for (const p of candidates) {
    try { decoded = await decodeSource(p, knownW, knownH); break; }
    catch (e) { lastError = e; }
  }
  if (!decoded) throw lastError || new Error('照片文件不存在');
  const { data: srcBuf, srcW, srcH, origW, origH } = decoded;
  const detScale = Math.min(DET_SIZE / srcW, DET_SIZE / srcH);
  const rw = Math.max(1, Math.round(srcW * detScale));
  const rh = Math.max(1, Math.round(srcH * detScale));
  const detBuf = await sharp(srcBuf, { raw: { width: srcW, height: srcH, channels: 3 } })
    .resize(rw, rh, { fit: 'fill' })
    .extend({ top: 0, left: 0, bottom: DET_SIZE - rh, right: DET_SIZE - rw, background: { r: 0, g: 0, b: 0 } })
    .raw()
    .toBuffer();
  const detCHW = toCHW(detBuf, DET_SIZE, false, 128.0);
  return { srcBuf, srcW, srcH, origW, origH, detScale, detCHW };
}

/**
 * 对一批已解码照片执行纯 GPU 批量人脸检测 + 批量特征提取 + 批量性别年龄推理。
 */
async function analyzeDecodedBatch(decodedItems, opts = {}) {
  await ensureSessions();
  const threshold = opts.threshold || DET_THRESHOLD;
  const recBatchMax = Math.max(2, opts.recBatch || 64);

  const validIdx = [];
  const results = decodedItems.map(it => ({ id: it.id, faces: [], error: it.error || undefined }));
  for (let i = 0; i < decodedItems.length; i++) {
    if (decodedItems[i] && decodedItems[i].decoded && !decodedItems[i].error) validIdx.push(i);
  }
  if (!validIdx.length) return { results, gpuMs: 0 };

  rec.enter();
  const tWall = Date.now();
  let gpuMs = 0;
  try {
    const B = validIdx.length;
    const perPhotoFaces = new Array(B);

    // 1) 批量 SCRFD 人脸检测（GPU 一次前向）
    if (detDynamicBatch && B > 1) {
      const batchIn = new Float32Array(B * DET_FLOATS);
      for (let b = 0; b < B; b++) batchIn.set(decodedItems[validIdx[b]].decoded.detCHW, b * DET_FLOATS);
      const tDet = Date.now();
      const detOut = await detSession.run({ 'input.1': new ort.Tensor('float32', batchIn, [B, 3, DET_SIZE, DET_SIZE]) });
      gpuMs += Date.now() - tDet;
      for (let b = 0; b < B; b++) {
        perPhotoFaces[b] = decodeDet(detOut, detSession.outputNames, threshold, b, B);
      }
    } else {
      for (let b = 0; b < B; b++) {
        const d = decodedItems[validIdx[b]].decoded;
        const tDet = Date.now();
        const detOut = await detSession.run({ 'input.1': new ort.Tensor('float32', d.detCHW, [1, 3, DET_SIZE, DET_SIZE]) });
        gpuMs += Date.now() - tDet;
        perPhotoFaces[b] = decodeDet(detOut, detSession.outputNames, threshold, 0, 1);
      }
    }

    // 2) 收集整批所有人脸，对齐 112×112（正+翻转 TTA）与 96×96（genderage）
    const faceJobs = [];
    for (let b = 0; b < B; b++) {
      const outIdx = validIdx[b];
      const d = decodedItems[outIdx].decoded;
      const sx = d.origW / d.srcW, sy = d.origH / d.srcH;
      for (const face of perPhotoFaces[b]) {
        const ptsSrc = face.points.map(pt => [pt[0] / d.detScale, pt[1] / d.detScale]);
        const geom = faceGeometry(ptsSrc);
        if (!geom.valid) continue;
        const aligned112 = alignFace(d.srcBuf, d.srcW, d.srcH, ptsSrc, 112);
        if (!aligned112) continue;
        const flipped112 = flipH(aligned112, 112);
        const aligned96 = opts.skipGenderAge ? null : alignFace(d.srcBuf, d.srcW, d.srcH, ptsSrc, 96);
        faceJobs.push({
          outIdx, face, ptsSrc, geom,
          detScale: d.detScale, sx, sy,
          origCHW: toCHW(aligned112, 112),
          flipCHW: toCHW(flipped112, 112),
          genCHW: aligned96 ? toCHW(aligned96, 96, true) : null
        });
      }
    }

    const totalFaces = faceJobs.length;
    const raw1List = new Array(totalFaces);
    const raw2List = new Array(totalFaces);
    const genOutList = new Array(totalFaces).fill(null);

    if (totalFaces > 0) {
      // 3) 批量 GLInt-R100 提取 512 维特征（整批打包最高 batch=64 送入 GPU）
      const recOutName = recSession.outputNames[0];
      if (recDynamicBatch) {
        const facesPerChunk = Math.max(1, Math.floor(recBatchMax / 2));
        for (let start = 0; start < totalFaces; start += facesPerChunk) {
          const end = Math.min(totalFaces, start + facesPerChunk);
          const count = end - start;
          const nInputs = count * 2;
          const batchArr = new Float32Array(nInputs * REC_FLOATS);
          for (let j = 0; j < count; j++) {
            const job = faceJobs[start + j];
            batchArr.set(job.origCHW, (j * 2) * REC_FLOATS);
            batchArr.set(job.flipCHW, (j * 2 + 1) * REC_FLOATS);
          }
          const tRec = Date.now();
          const recOut = await recSession.run({ 'input.1': new ort.Tensor('float32', batchArr, [nInputs, 3, 112, 112]) });
          gpuMs += Date.now() - tRec;
          const flat = recOut[recOutName].data;
          const dim = Math.floor(flat.length / nInputs) || 512;
          for (let j = 0; j < count; j++) {
            raw1List[start + j] = flat.subarray((j * 2) * dim, (j * 2 + 1) * dim);
            raw2List[start + j] = flat.subarray((j * 2 + 1) * dim, (j * 2 + 2) * dim);
          }
        }
      } else {
        for (let i = 0; i < totalFaces; i++) {
          const job = faceJobs[i];
          const tRec = Date.now();
          const o1 = await recSession.run({ 'input.1': new ort.Tensor('float32', job.origCHW, [1, 3, 112, 112]) });
          const o2 = await recSession.run({ 'input.1': new ort.Tensor('float32', job.flipCHW, [1, 3, 112, 112]) });
          gpuMs += Date.now() - tRec;
          raw1List[i] = o1[recOutName].data;
          raw2List[i] = o2[recOutName].data;
        }
      }

      // 4) 批量 genderage 性别年龄推理（全 GPU 批量一次前向，不再在 CPU 混合计算）
      if (!opts.skipGenderAge && genSession) {
        try {
          const genIndices = [];
          for (let i = 0; i < totalFaces; i++) if (faceJobs[i].genCHW) genIndices.push(i);
          if (genIndices.length) {
            const genOutName = genSession.outputNames[0];
            if (genDynamicBatch && genIndices.length > 1) {
              const gChunk = Math.max(1, recBatchMax);
              for (let start = 0; start < genIndices.length; start += gChunk) {
                const end = Math.min(genIndices.length, start + gChunk);
                const count = end - start;
                const gBatch = new Float32Array(count * GEN_FLOATS);
                for (let j = 0; j < count; j++) gBatch.set(faceJobs[genIndices[start + j]].genCHW, j * GEN_FLOATS);
                const tGen = Date.now();
                const gOut = await genSession.run({ data: new ort.Tensor('float32', gBatch, [count, 3, 96, 96]) });
                gpuMs += Date.now() - tGen;
                const flat = gOut[genOutName].data;
                const stride = Math.floor(flat.length / count) || 3;
                for (let j = 0; j < count; j++) {
                  genOutList[genIndices[start + j]] = flat.subarray(j * stride, (j + 1) * stride);
                }
              }
            } else {
              for (const idx of genIndices) {
                const tGen = Date.now();
                const gOut = await genSession.run({ data: new ort.Tensor('float32', faceJobs[idx].genCHW, [1, 3, 96, 96]) });
                gpuMs += Date.now() - tGen;
                genOutList[idx] = gOut[genOutName].data;
              }
            }
          }
        } catch (e) { console.warn('[face] genderage batch failed:', e.message); }
      }
    }

    // 5) TTA 融合特征并封装每张人脸结果
    for (let i = 0; i < totalFaces; i++) {
      const job = faceJobs[i];
      const raw1 = raw1List[i], raw2 = raw2List[i];
      const n1 = l2norm(raw1), v1 = l2normalize(raw1);
      const n2 = l2norm(raw2), v2 = l2normalize(raw2);
      let flipCos = 0;
      const fused = new Float32Array(v1.length);
      for (let k = 0; k < v1.length; k++) {
        flipCos += v1[k] * v2[k];
        fused[k] = v1[k] + v2[k];
      }
      const descriptor = l2normalize(fused);
      const embNorm = Math.round(((n1 + n2) / 2) * 100) / 100;
      flipCos = Math.round(flipCos * 1000) / 1000;

      let gender = null, genderScore = 0, age = null;
      const gd = genOutList[i];
      if (gd && gd.length >= 3) {
        const female = gd[0] || 0, male = gd[1] || 0;
        gender = male > female ? '男' : '女';
        genderScore = Math.abs(male - female);
        age = Math.max(0, Math.min(100, Math.round((gd[2] || 0) * 100)));
      }

      const bx1 = job.face.x1 / job.detScale, by1 = job.face.y1 / job.detScale;
      const bx2 = job.face.x2 / job.detScale, by2 = job.face.y2 / job.detScale;
      const extractSize = Math.round(Math.min(bx2 - bx1, by2 - by1));

      results[job.outIdx].faces.push({
        descriptor,
        score: job.face.score,
        extractSize,
        frontal: Math.round(job.geom.frontal * 1000) / 1000,
        embNorm,
        flipCos,
        box: { x: bx1 * job.sx, y: by1 * job.sy, width: (bx2 - bx1) * job.sx, height: (by2 - by1) * job.sy },
        points: job.ptsSrc.map(pt => [pt[0] * job.sx, pt[1] * job.sy]),
        gender, genderScore, age
      });
    }

    const avgPhotoMs = (Date.now() - tWall) / Math.max(1, B);
    for (let b = 0; b < B; b++) rec.note(avgPhotoMs / Math.max(1, results[validIdx[b]].faces.length));
    return { results, gpuMs };
  } finally {
    rec.leave();
  }
}

async function analyze(filePath, opts = {}) {
  const decoded = await decodeForDet(filePath, opts.fallbackPath, opts.origW, opts.origH);
  const { results } = await analyzeDecodedBatch([{ decoded }], opts);
  return results[0].faces || [];
}

function status() {
  const dir = modelDir || '';
  const files = ['det', 'rec', 'genderage'].map(n => {
    const p = path.join(dir, 'face', n + '.onnx');
    return { name: n, path: p, exists: fs.existsSync(p) };
  });
  return {
    loaded: !!(detSession && recSession && genSession),
    dim: 512,
    provider: activeProvider,
    detDynamicBatch,
    recDynamicBatch,
    genDynamicBatch,
    adapterName: activeAdapter,
    models: files,
    recycle: rec.stats()
  };
}

module.exports = {
  init, ensureSessions, decodeForDet, analyzeDecodedBatch, analyze,
  releaseAll: releaseSessionsAsync, status
};
