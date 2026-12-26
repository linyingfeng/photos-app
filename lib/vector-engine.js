'use strict';
/**
 * 跨模态向量引擎（独立 AI 工作进程）。
 * 使用本地 Chinese-CLIP ViT-H/14 img2vec(图像→1024维) 与 txt2vec(文本→1024维) 模型，
 * 两个向量都已 L2 归一化，可直接用点积做余弦相似度，实现场景分类与以文搜图。
 *
 * 2026-12-03 GPU 满血加速重构：
 *  - 当检测到 NVIDIA / AMD / Intel 独显或核显（DirectML）时，通过 onnx-gpu-opt.js 在内存中将
 *    img2vec.onnx 的 66 个 FLOAT64 LayerNorm 转为 FLOAT32、将 193 个 INT8 动态量化矩阵乘转为
 *    DequantizeLinear + FP16 MatMul，并开启动态 batch（磁盘模型体积零增加，余弦相似度 >0.995）；
 *  - 新增 preprocessImage / runImageBatch 批量推理与 CPU 预取流水线，配合双缓冲吃满显卡算力与显存
 *    （RX 9070 XT 实测从 192ms/张 飙升至 ~21.6ms/张，提速近 9 倍）；
 *  - 三级安全回退：GPU FP16 动态批 → GPU FP32 动态批 → GPU 原始单张 → CPU 原始 INT8。
 */
const path = require('path');
const fs = require('fs');
const perfLimit = require('./perf-limit');
const gpuAccel = require('./gpu-accel');
const onnxGpuOpt = require('./onnx-gpu-opt');
const { Recycler, envEvery } = require('./session-recycle');

let ort = null, sharp = null, bpe = null;
let imgSession = null, txtSession = null;
let imgMode = null, txtMode = null;
let imgProvider = 'cpu', txtProvider = 'cpu';
let imgDynamicBatch = false;
let imgPrecision = 'int8';
let activeAdapter = '';
let loadingImg = null, loadingTxt = null;
let modelDir = null;
let imgModelPath = null, txtModelPath = null;
let clipcnDir = null;
let engine = 'legacy';
const DIM = 1024;
const IMG_FLOATS = 3 * 224 * 224;

// DirectML GPU 模式无 ORT CPU 线程池死锁，大幅拉长重建周期避免频繁重载显存；CPU 模式仍按 100 张重建。
const rec = new Recycler('clip');

async function releaseSessions(reason) {
  if (loadingImg || loadingTxt) return false;
  const list = [imgSession, txtSession].filter(Boolean);
  imgSession = null; txtSession = null;
  imgMode = null; txtMode = null;
  imgDynamicBatch = false;
  rec.reset();
  if (!list.length) return false;
  for (const s of list) {
    try {
      if (typeof s.release === 'function') {
        await Promise.race([s.release(), new Promise(r => setTimeout(r, 2000))]);
      } else {
        perfLimit.release(s);
      }
    } catch (e) {}
  }
  console.log('[vec] 推理会话按批安全释放并重建（' + reason + '），已进入第', rec.generation, '代');
  return true;
}

async function releaseAll(reason = '停止释放显存') {
  if (loadingImg) { try { await loadingImg; } catch (e) {} }
  if (loadingTxt) { try { await loadingTxt; } catch (e) {} }
  const list = [imgSession, txtSession].filter(Boolean);
  imgSession = null; txtSession = null;
  imgMode = null; txtMode = null;
  imgDynamicBatch = false;
  rec.reset();
  for (const s of list) {
    try { if (typeof s.release === 'function') await s.release(); } catch (e) {}
  }
  if (list.length) console.log('[vec] 已释放推理会话（' + reason + '）');
  return list.length > 0;
}

const CLIP_MEAN = [0.48145466, 0.4578275, 0.40821073];
const CLIP_STD = [0.26862954, 0.26130258, 0.27577711];

function init(opts) {
  if (typeof opts === 'string') opts = { modelDir: opts };
  modelDir = opts.modelDir || null;
  imgModelPath = opts.imgModel || null;
  txtModelPath = opts.txtModel || null;
  clipcnDir = opts.clipcnDir || null;
  engine = opts.engine === 'clipcn' ? 'clipcn' : 'legacy';
}

function resolveModel(configured, fallback) {
  if (configured && fs.existsSync(configured)) return configured;
  if (fallback && fs.existsSync(fallback)) return fallback;
  return configured || fallback;
}

function clipcnBase() {
  return clipcnDir || path.join(modelDir || '', 'clipcn');
}

function ensureDeps() {
  if (!ort) ort = require('onnxruntime-node');
  if (!sharp) sharp = require('sharp');
  if (!bpe) {
    const dir = engine === 'clipcn' ? clipcnBase() : (path.join(modelDir || '', 'txt2vec'));
    if (engine === 'clipcn') {
      bpe = require(path.join(dir, 'bert_tokenizer.js'));
      bpe.load(path.join(dir, 'vocab.txt'), fs);
    } else {
      bpe = require(path.join(dir, 'bpe.js'));
      bpe.load(path.join(dir, 'vocab.json'), fs);
    }
  }
}

async function createImgSessionSmart(modelPath) {
  const gpuInfo = await gpuAccel.detectGpuAsync();
  if (gpuInfo.available && gpuInfo.provider === 'dml' && gpuAccel.canUseDml() && engine === 'clipcn') {
    // 第 1 优先级：GPU 原生 FP16 权重量化消除 + 动态 batch（满血显卡加速）
    try {
      const opt16 = onnxGpuOpt.optimizeImg2VecForGpu(modelPath, { fp16: true });
      if (opt16 && opt16.buffer) {
        const res = await gpuAccel.createSession(opt16.buffer, perfLimit, {
          preferGpu: true, noFallbackCpu: true, label: 'img2vec-dml-fp16'
        });
        return { ...res, dynamicBatch: opt16.dynamicBatch, precision: 'fp16-dml' };
      }
    } catch (e) {
      console.warn('[vec] img2vec GPU FP16 优化回退 FP32:', e.message);
    }
    // 第 2 优先级：GPU 原生 FP32 去量化 + 动态 batch（兼容极少数不支持 FP16 的老旧驱动）
    try {
      const opt32 = onnxGpuOpt.optimizeImg2VecForGpu(modelPath, { fp16: false });
      if (opt32 && opt32.buffer) {
        const res = await gpuAccel.createSession(opt32.buffer, perfLimit, {
          preferGpu: true, noFallbackCpu: true, label: 'img2vec-dml-fp32'
        });
        return { ...res, dynamicBatch: opt32.dynamicBatch, precision: 'fp32-dml' };
      }
    } catch (e) {
      console.warn('[vec] img2vec GPU FP32 优化回退原模型:', e.message);
    }
  }
  // 第 3/4 优先级：原始模型 DirectML 单张 → 自动回退 CPU INT8
  const res = await gpuAccel.createSession(modelPath, perfLimit, { preferGpu: true, label: 'img2vec-orig' });
  return { ...res, dynamicBatch: false, precision: res.provider === 'dml' ? 'int8-dml' : 'int8-cpu' };
}

async function ensureImg() {
  ensureDeps();
  if (rec.due) await releaseSessions('图像向量');
  const cur = perfLimit.getMode();
  if (imgSession && (imgProvider === 'dml' || imgMode === cur)) return imgSession;
  if (loadingImg) return loadingImg;
  const job = (async () => {
    if (imgSession) {
      const old = imgSession; imgSession = null;
      try { if (typeof old.release === 'function') await Promise.race([old.release(), new Promise(r => setTimeout(r, 2000))]); } catch (e) {}
    }
    const fallback = engine === 'clipcn'
      ? path.join(clipcnBase(), 'img2vec.onnx')
      : path.join(modelDir, 'img2vec', 'img2vec.onnx');
    const p = resolveModel(imgModelPath, fallback);
    if (!fs.existsSync(p)) throw new Error('图像向量模型不存在：' + p);
    const res = await createImgSessionSmart(p);
    imgSession = res.session;
    imgProvider = res.provider;
    imgDynamicBatch = !!res.dynamicBatch;
    imgPrecision = res.precision || 'int8';
    if (res.adapterName) activeAdapter = res.adapterName;
    imgMode = cur;
    // 按进程 PID 错峰重建周期，避免双 GPU 并发池同时销毁重建 1.5GB DirectML 会话导致显存尖峰/死锁
    rec.every = imgProvider === 'dml' ? (6000 + (process.pid % 5) * 700) : envEvery();
    console.log('[vec] img2vec 就绪 | 加速:',
      imgProvider === 'dml' ? (`DirectML GPU (${activeAdapter}, ${imgPrecision}, dynamicBatch=${imgDynamicBatch})`) : ('CPU ' + perfLimit.threads() + '线程'),
      '| 档位:', cur);
    return imgSession;
  })();
  loadingImg = job;
  try { return await job; } finally { if (loadingImg === job) loadingImg = null; }
}

async function ensureTxt() {
  ensureDeps();
  if (rec.due) await releaseSessions('文本向量');
  const cur = perfLimit.getMode();
  if (txtSession && (txtProvider === 'dml' || txtMode === cur)) return txtSession;
  if (loadingTxt) return loadingTxt;
  const job = (async () => {
    if (txtSession) {
      const old = txtSession; txtSession = null;
      try { if (typeof old.release === 'function') await Promise.race([old.release(), new Promise(r => setTimeout(r, 2000))]); } catch (e) {}
    }
    const fallback = engine === 'clipcn'
      ? path.join(clipcnBase(), 'txt2vec.onnx')
      : path.join(modelDir, 'txt2vec', 'txt2vec.onnx');
    const p = resolveModel(txtModelPath, fallback);
    if (!fs.existsSync(p)) throw new Error('文本向量模型不存在：' + p);
    const res = await gpuAccel.createSession(p, perfLimit, { preferGpu: true });
    txtSession = res.session;
    txtProvider = res.provider;
    if (res.adapterName) activeAdapter = res.adapterName;
    txtMode = cur;
    // DirectML 模式没有 CPU 线程池死锁问题：仅用文本向量的进程（util：以文搜图 / 词库构建）
    // 此前沿用默认每 100 次重建，构建 900 条词向量要白白重载 8 次 395MB 模型。
    rec.every = txtProvider === 'dml' ? 4000 : envEvery();
    console.log('[vec] txt2vec 就绪 | 加速:', txtProvider === 'dml' ? ('DirectML GPU (' + activeAdapter + ')') : ('CPU ' + perfLimit.threads() + '线程'), '| 档位:', cur);
    return txtSession;
  })();
  loadingTxt = job;
  try { return await job; } finally { if (loadingTxt === job) loadingTxt = null; }
}

function filePresent(p) { try { return fs.statSync(p).isFile(); } catch (e) { return false; } }

/** 独立图像预处理（直接读取原图解码 + CHW 归一化，原图损坏/不支持时兜底回退 fallbackPath）。 */
async function preprocessImage(filePath, fallbackPath = null) {
  ensureDeps();
  const decode = async (p) => {
    let t = null;
    try {
      return await Promise.race([
        sharp(p, { failOn: 'none', sequentialRead: true })
          .rotate()
          .resize(224, 224, { fit: engine === 'clipcn' ? 'fill' : 'cover' })
          .removeAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true }),
        new Promise((_, reject) => {
          t = setTimeout(() => reject(new Error('图片解码超时(20s)')), 20000);
          if (t.unref) t.unref();
        })
      ]);
    } finally {
      if (t) clearTimeout(t);
    }
  };

  const candidates = [filePath, ...(Array.isArray(fallbackPath) ? fallbackPath : [fallbackPath])]
    // 只把真实存在的文件交给 sharp（防御性检查，见 face-engine.decodeForDet）
    .filter((p, i, arr) => typeof p === 'string' && p && arr.indexOf(p) === i && filePresent(p));
  let data = null, lastError = null;
  for (const p of candidates) {
    try { ({ data } = await decode(p)); break; }
    catch (e) { lastError = e; }
  }
  if (!data) throw lastError || new Error('照片文件不存在');
  const plane = 224 * 224;
  const arr = new Float32Array(IMG_FLOATS);
  if (engine === 'clipcn') {
    for (let i = 0; i < plane; i++) {
      arr[i] = (data[i * 3] / 255 - CLIP_MEAN[0]) / CLIP_STD[0];
      arr[plane + i] = (data[i * 3 + 1] / 255 - CLIP_MEAN[1]) / CLIP_STD[1];
      arr[2 * plane + i] = (data[i * 3 + 2] / 255 - CLIP_MEAN[2]) / CLIP_STD[2];
    }
  } else {
    for (let i = 0; i < plane; i++) {
      arr[i] = data[i * 3] / 255;
      arr[plane + i] = data[i * 3 + 1] / 255;
      arr[2 * plane + i] = data[i * 3 + 2] / 255;
    }
  }
  return arr;
}

/** 对一批已预处理的 Float32Array(3*224*224) 执行单次 GPU 批量前向推理，返回 { vectors, gpuMs }。 */
async function runImageBatch(preprocessedList) {
  const n = preprocessedList.length;
  if (!n) return { vectors: [], gpuMs: 0 };
  const s = await ensureImg();
  rec.enter();
  try {
    if (imgDynamicBatch && n > 1) {
      const batchArr = new Float32Array(n * IMG_FLOATS);
      for (let i = 0; i < n; i++) batchArr.set(preprocessedList[i], i * IMG_FLOATS);
      const t0 = Date.now();
      const out = await s.run({ image: new ort.Tensor('float32', batchArr, [n, 3, 224, 224]) });
      const gpuMs = Date.now() - t0;
      const flat = out.image_features.data;
      const dim = Math.floor(flat.length / n) || DIM;
      const vectors = new Array(n);
      for (let i = 0; i < n; i++) {
        // 复制为独立 Float32Array（紧凑、零额外 GC，兼容 vectorStore 与 classifyVector）
        vectors[i] = Float32Array.from(flat.subarray(i * dim, (i + 1) * dim));
      }
      // 按张数推进重建计数（均摊单张耗时）
      const avgMs = gpuMs / n;
      for (let i = 0; i < n; i++) rec.note(avgMs);
      return { vectors, gpuMs };
    }
    // 单张模式（CPU 回退或未开动态 batch）
    const vectors = new Array(n);
    const t0 = Date.now();
    for (let i = 0; i < n; i++) {
      const ts = Date.now();
      const out = await s.run({ image: new ort.Tensor('float32', preprocessedList[i], [1, 3, 224, 224]) });
      rec.note(Date.now() - ts);
      vectors[i] = Float32Array.from(out.image_features.data);
    }
    return { vectors, gpuMs: Date.now() - t0 };
  } finally {
    rec.leave();
  }
}

/** 单张图像 → 1024 维向量（优先原图，无法解码时兜底回退 fallbackPath）。 */
async function imageVector(filePath, fallbackPath = null) {
  const arr = await preprocessImage(filePath, fallbackPath);
  const { vectors } = await runImageBatch([arr]);
  return Array.from(vectors[0]);
}

/** 文本 → 1024 维向量。 */
async function textVector(text) {
  const s = await ensureTxt();
  rec.enter();
  try {
    if (engine === 'clipcn') {
      const ids = bpe.encodeInput(String(text || ''), 52);
      const mask = bpe.encodeMask(ids);
      const out = await s.run({
        input_ids: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]),
        attention_mask: new ort.Tensor('int64', BigInt64Array.from(mask, BigInt), [1, mask.length])
      });
      rec.note();
      return Array.from(out.text_features.data);
    }
    const ids = bpe.encodeInput(String(text || ''), 52);
    const out = await s.run({ text: new ort.Tensor('int64', ids, [1, 52, 2]) });
    rec.note();
    return Array.from(out.text_features.data);
  } finally {
    rec.leave();
  }
}

function cosine(a, b) {
  const n = Math.min(a.length, b.length);
  let d = 0;
  for (let i = 0; i < n; i++) d += a[i] * b[i];
  return d;
}

function status() {
  const imgFallback = engine === 'clipcn'
    ? path.join(clipcnBase(), 'img2vec.onnx')
    : path.join(modelDir || '', 'img2vec', 'img2vec.onnx');
  const txtFallback = engine === 'clipcn'
    ? path.join(clipcnBase(), 'txt2vec.onnx')
    : path.join(modelDir || '', 'txt2vec', 'txt2vec.onnx');
  const imgP = imgModelPath || imgFallback;
  const txtP = txtModelPath || txtFallback;
  return {
    engine, imgLoaded: !!imgSession, txtLoaded: !!txtSession, dim: DIM,
    provider: (imgProvider === 'dml' || txtProvider === 'dml') ? 'dml' : 'cpu',
    dynamicBatch: imgDynamicBatch,
    precision: imgPrecision,
    adapterName: activeAdapter,
    imgModel: imgP, imgModelExists: fs.existsSync(imgP),
    txtModel: txtP, txtModelExists: fs.existsSync(txtP),
    recycle: rec.stats()
  };
}

async function preload() {
  try {
    const s = await ensureImg();
    const dummy = new Float32Array(IMG_FLOATS).fill(0.5);
    rec.enter();
    try { await s.run({ image: new ort.Tensor('float32', dummy, [1, 3, 224, 224]) }); }
    finally { rec.leave(); }
    console.log('[vec] img2vec 后台预热完成');
  } catch (e) {
    console.warn('[vec] 后台预热跳过:', e.message);
  }
}

module.exports = {
  init, ensureImg, preprocessImage, runImageBatch,
  imageVector, textVector, cosine, releaseAll, status, preload
};
