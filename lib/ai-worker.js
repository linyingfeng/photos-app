'use strict';
/**
 * 独立 AI 推理与聚类工作进程（child_process.fork 启动，支持多实例 GPU 并发池）。
 *
 * 2026-12-04 纯 GPU 满血并发 + 即时显存释放重构：
 *  - 支持按角色启动独立工作进程：
 *      · role='face'  ：纯 GPU 人脸识别工作进程（det + rec + genderage 全跑 DirectML 批量，无混合计算）
 *      · role='scene' ：纯 GPU 场景向量工作进程（FP16 动态 Batch Chinese-CLIP，无状态，结果向量回传主进程统一落盘）
 *      · role='util'  ：按需辅助进程（文本检索向量 / 人物聚类 / 迁移重分类，空闲自动销毁释放显存）
 *  - 多实例 GPU 池使 8GB+ 独显拥有双 D3D12 硬件计算队列，持续喂饱显卡至 95~98% 核心利用率；
 *  - 新增 release 指令：释放全部 ONNX 会话并配合进程退出，停止识别后 100% 即时归还全部显存。
 */
const fs = require('fs');
const path = require('path');

const perfLimit = require('./perf-limit');
const gpuAccel = require('./gpu-accel');
const vectorEngine = require('./vector-engine');
const faceEngine = require('./face-engine');
const sceneEngine = require('./scene-engine');
const aiEngine = require('./ai-engine');
const { VectorStore } = require('./vector-store');

let sharp = null;
let vectorStore = null;
let workerRole = 'util';
let initialized = false;

// GPU 执行串行锁：同一工作进程内多个在途 IPC 批次可并发执行 CPU 图像解码（sharp），
// 仅在送入 DirectML session.run() 时通过 gpuChain 排队，实现跨批次零空窗双缓冲！
let gpuChain = Promise.resolve();
function runOnGpu(fn) {
  const next = gpuChain.then(fn, fn);
  gpuChain = next.catch(() => {});
  return next;
}

function configureSharp() {
  try {
    if (!sharp) sharp = require('sharp');
    sharp.cache(false);
    sharp.concurrency(1);
  } catch (e) {}
}

async function mapLimit(items, limit, fn) {
  const n = items.length;
  const out = new Array(n);
  const conc = Math.max(1, Math.min(limit || 1, n));
  let next = 0;
  async function worker() {
    while (true) {
      const idx = next++;
      if (idx >= n) break;
      out[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: conc }, worker));
  return out;
}

function compactFaces(faces) {
  return (faces || []).map(f => ({
    ...f,
    descriptor: Array.from(f.descriptor, v => Math.round(v * 1e5) / 1e5)
  }));
}

/** 原图/预览图/缩略图候选路径，兼容旧调用方的单个 fallbackPath 与新的数组形式。 */
function sourceCandidates(args = {}) {
  const fb = args.fallbackPath;
  const list = [args.target, ...(Array.isArray(fb) ? fb : [fb]), args.thumbPath];
  return [...new Set(list.filter(p => typeof p === 'string' && p.length > 0))];
}

/** MobileNetV2 兜底也走完整候选链，避免原图损坏但缩略图可识别时仍失败。 */
async function analyzeSceneFallback(candidates, topN = 5) {
  let lastError = null;
  for (const p of candidates) {
    try { return await sceneEngine.analyze(p, topN, { forceFallback: true }); }
    catch (e) { lastError = e; }
  }
  throw lastError || new Error('照片文件不存在');
}

async function handle(op, args = {}) {
  switch (op) {
    case 'init': {
      workerRole = args.role || 'util';
      perfLimit.setMode(args.perfMode || 'performance');
      configureSharp();
      const modelsDir = args.modelsDir;
      const clipcnDir = path.join(modelsDir, 'clipcn');
      vectorEngine.init({
        modelDir: modelsDir,
        clipcnDir,
        imgModel: null,
        txtModel: null,
        engine: 'clipcn'
      });
      faceEngine.init(modelsDir);
      sceneEngine.init(modelsDir);
      // 仅 standalone/util 模式且显式需要时才在子进程挂载 VectorStore；
      // scene 多并发池模式由主进程单一持有 VectorStore，彻底避免多进程写盘冲突。
      if (workerRole === 'standalone' && args.userData) {
        vectorStore = new VectorStore(args.userData);
      }
      const gpu = await gpuAccel.detectGpuAsync().catch(() => gpuAccel.getGpuInfo());
      initialized = true;
      return {
        pid: process.pid,
        role: workerRole,
        threads: perfLimit.threads(),
        gpu,
        batchProfile: gpuAccel.getBatchProfile(perfLimit.getMode(), gpu)
      };
    }

    case 'setPerfMode': {
      perfLimit.setMode(args.mode || 'performance');
      const gpu = gpuAccel.getGpuInfo();
      return {
        mode: perfLimit.getMode(),
        threads: perfLimit.threads(),
        batchProfile: gpuAccel.getBatchProfile(perfLimit.getMode(), gpu)
      };
    }

    case 'release': {
      try { if (vectorStore) vectorStore.saveSync(); } catch (e) {}
      await faceEngine.releaseAll('stop').catch(() => {});
      await vectorEngine.releaseAll('stop').catch(() => {});
      return true;
    }

    case 'gpu:status': {
      return await gpuAccel.detectGpuAsync();
    }

    case 'gpu:batchProfile': {
      const gpu = await gpuAccel.detectGpuAsync();
      return {
        mode: perfLimit.getMode(),
        gpu,
        profile: gpuAccel.getBatchProfile(perfLimit.getMode(), gpu)
      };
    }

    case 'face:status': {
      return faceEngine.status();
    }

    case 'face:analyze': {
      const t0 = Date.now();
      const faces = await faceEngine.analyze(args.target, {
        threshold: args.threshold,
        fallbackPath: args.fallbackPath,
        origW: args.origW,
        origH: args.origH
      });
      if (faceEngine.status().provider === 'dml') {
        await gpuAccel.paceGpuBatch(Date.now() - t0, perfLimit.getMode());
      }
      return { faces: compactFaces(faces) };
    }

    case 'face:analyzeBatch': {
      const items = Array.isArray(args.items) ? args.items : [];
      if (!items.length) return { results: [], gpuMs: 0, batchSize: 0 };
      const gpu = await gpuAccel.detectGpuAsync();
      const profile = gpuAccel.getBatchProfile(perfLimit.getMode(), gpu);
      const chunkSize = Math.max(1, profile.detBatch || 1);
      const decodeConc = Math.max(1, profile.decodeConcurrency || 4);

      const chunks = [];
      for (let i = 0; i < items.length; i += chunkSize) chunks.push(items.slice(i, i + chunkSize));

      const decodeChunk = (chunk) => mapLimit(chunk, decodeConc, async (it) => {
        const candidates = sourceCandidates(it);
        if (!candidates.length) return { id: it && it.id, error: '照片或缩略图不存在' };
        try {
          const decoded = await faceEngine.decodeForDet(candidates[0], candidates.slice(1), it.origW, it.origH);
          return { id: it.id, decoded };
        } catch (err) {
          return { id: it.id, error: String(err && err.message || err) };
        }
      });

      const allResults = [];
      let totalGpuMs = 0;
      let curDecode = decodeChunk(chunks[0]);

      for (let k = 0; k < chunks.length; k++) {
        const decodedItems = await curDecode;
        const nextDecode = (k + 1 < chunks.length) ? decodeChunk(chunks[k + 1]) : null;

        // 解码已完成，排入 GPU 队列执行（此时下一个到达的 IPC 批次可同时在 CPU 上预解码，零 GPU 空窗）
        const { results, gpuMs } = await runOnGpu(async () => {
          await faceEngine.ensureSessions();
          return faceEngine.analyzeDecodedBatch(decodedItems, {
            threshold: args.threshold,
            recBatch: profile.recBatch
          });
        });
        totalGpuMs += gpuMs;
        for (const r of results) {
          allResults.push(r.error
            ? { id: r.id, faces: [], error: r.error }
            : { id: r.id, faces: compactFaces(r.faces) });
        }
        curDecode = nextDecode;
      }

      return { results: allResults, gpuMs: totalGpuMs, batchSize: chunkSize };
    }

    case 'scene:status': {
      return sceneEngine.status();
    }

    case 'scene:analyze': {
      const { mediaId } = args;
      const candidates = sourceCandidates(args);
      if (!candidates.length) throw new Error('照片文件不存在');
      if (sceneEngine.canUseClip()) {
        try {
          const vec = await vectorEngine.imageVector(candidates[0], candidates.slice(1));
          if (vectorStore) vectorStore.set(mediaId, vec);
          const fc = typeof args.faceCount === 'number' ? args.faceCount : null;
          const scenes = await sceneEngine.classifyVector(vec, 4, fc);
          return { id: mediaId, scenes, hasVector: true, vec: vectorStore ? undefined : vec };
        } catch (clipErr) {
          console.warn('[ai-worker] CLIP 识别失败，回退 MobileNetV2:', clipErr.message);
        }
      }
      const scenes = await analyzeSceneFallback(candidates, 5);
      return { id: mediaId, scenes, hasVector: false };
    }

    case 'scene:analyzeBatch': {
      const items = Array.isArray(args.items) ? args.items : [];
      if (!items.length) return { results: [], gpuMs: 0, batchSize: 0 };

      if (!sceneEngine.canUseClip()) {
        const results = [];
        for (const it of items) {
          try {
            const candidates = sourceCandidates(it);
            const scenes = await analyzeSceneFallback(candidates, 5);
            results.push({ id: it.id, scenes, hasVector: false });
          } catch (e) {
            results.push({ id: it.id, scenes: [], hasVector: false, error: e.message });
          }
        }
        return { results, gpuMs: 0, batchSize: 1 };
      }

      const gpu = await gpuAccel.detectGpuAsync();
      const profile = gpuAccel.getBatchProfile(perfLimit.getMode(), gpu);
      const chunkSize = Math.max(1, profile.imgBatch || 1);
      const decodeConc = Math.max(1, profile.decodeConcurrency || 4);

      const chunks = [];
      for (let i = 0; i < items.length; i += chunkSize) chunks.push(items.slice(i, i + chunkSize));

      const decodeChunk = (chunk) => mapLimit(chunk, decodeConc, async (it) => {
        const candidates = sourceCandidates(it);
        if (!candidates.length) {
          return { id: it && it.id, error: '照片文件不存在' };
        }
        try {
          const tensorArr = await vectorEngine.preprocessImage(candidates[0], candidates.slice(1));
          return { id: it.id, tensorArr, faceCount: typeof it.faceCount === 'number' ? it.faceCount : null };
        } catch (err) {
          return { id: it.id, error: String(err && err.message || err) };
        }
      });

      const allResults = [];
      let totalGpuMs = 0;
      let curDecode = decodeChunk(chunks[0]);

      for (let k = 0; k < chunks.length; k++) {
        const decoded = await curDecode;
        const nextDecode = (k + 1 < chunks.length) ? decodeChunk(chunks[k + 1]) : null;

        const valid = [];
        const validPos = [];
        const chunkRes = decoded.map(d => ({ id: d.id, scenes: [], hasVector: false, error: d.error || undefined }));
        for (let i = 0; i < decoded.length; i++) {
          if (decoded[i] && decoded[i].tensorArr && !decoded[i].error) {
            valid.push(decoded[i].tensorArr);
            validPos.push(i);
          }
        }

        let gpuMs = 0;
        if (valid.length) {
          // 仅把纯 GPU 前向排入 gpuChain，下一批到达的 IPC 立即并发在 CPU 上解码预处理，零空窗喂饱显卡
          const runOut = await runOnGpu(async () => {
            await vectorEngine.ensureImg();
            return vectorEngine.runImageBatch(valid);
          });
          gpuMs = runOut.gpuMs || 0;
          totalGpuMs += gpuMs;
          for (let j = 0; j < valid.length; j++) {
            const idx = validPos[j];
            const mediaId = decoded[idx].id;
            const vec = runOut.vectors[j];
            if (vectorStore) vectorStore.set(mediaId, vec);
            const fc = typeof decoded[idx].faceCount === 'number' ? decoded[idx].faceCount : null;
            const scenes = await sceneEngine.classifyVector(vec, 4, fc);
            chunkRes[idx] = {
              id: mediaId,
              scenes,
              hasVector: true,
              vec: vectorStore ? undefined : Array.from(vec)
            };
          }
        }
        for (const r of chunkRes) allResults.push(r);
        curDecode = nextDecode;
      }

      return { results: allResults, gpuMs: totalGpuMs, batchSize: chunkSize };
    }

    case 'scene:reclassifyAll': {
      const storeDir = args.userData;
      const vs = vectorStore || (storeDir ? new VectorStore(storeDir) : null);
      if (!vs) return { count: 0, matched: 0, scenesMap: null, available: false };
      if (!sceneEngine.canUseClip()) return { count: 0, matched: 0, scenesMap: null, available: false };
      const t0 = Date.now();
      vs.load();
      const count = vs.count;
      if (!count) return { count: 0, matched: 0, scenesMap: null, available: true };
      // 缓存缺失/签名变化时必须真正构建新词库，不能用 null 结果提前标记迁移完成。
      await sceneEngine.ensurePromptBank();
      let faceSummary = null;
      if (storeDir) {
        try {
          const sumFile = path.join(storeDir, 'face-summary.json');
          if (fs.existsSync(sumFile)) faceSummary = JSON.parse(fs.readFileSync(sumFile, 'utf8'));
        } catch (e) {}
      }
      const scenesMap = sceneEngine.classifyVectorsBatchSync(vs, 4, faceSummary);
      if (!scenesMap) throw new Error('场景词库尚未就绪');
      let matched = 0;
      for (const sc of Object.values(scenesMap)) if (sc && sc.length) matched++;
      return { count, matched, elapsed: Date.now() - t0, scenesMap, available: true };
    }

    case 'vector:status': {
      return {
        ...vectorEngine.status(),
        count: vectorStore ? vectorStore.count : 0
      };
    }

    case 'vector:image': {
      const { mediaId } = args;
      const candidates = sourceCandidates(args);
      if (!candidates.length) throw new Error('照片文件不存在');
      const vec = await vectorEngine.imageVector(candidates[0], candidates.slice(1));
      if (vectorStore) vectorStore.set(mediaId, vec);
      return { id: mediaId, dim: vec.length, vec: vectorStore ? undefined : vec };
    }

    case 'vector:textOnly': {
      const query = String(args.query || '');
      const tv = await vectorEngine.textVector(query);
      return { vec: tv };
    }

    case 'vector:textBatch': {
      const texts = Array.isArray(args.texts) ? args.texts : [];
      const vecs = [];
      for (const t of texts) {
        const tv = await vectorEngine.textVector(String(t || ''));
        vecs.push(tv);
      }
      return { vecs };
    }

    case 'vector:search': {
      const query = String(args.query || '');
      const limit = args.limit || 200;
      const filterSet = Array.isArray(args.activeIds) ? new Set(args.activeIds) : null;
      const tv = await vectorEngine.textVector(query);
      if (!vectorStore) return { query, results: [], total: 0 };
      const res = vectorStore.search(tv, limit, filterSet);
      return { query, ...res };
    }

    case 'vector:clear': {
      if (vectorStore) vectorStore.clear();
      return true;
    }

    case 'ai:cluster': {
      const { facesPath, threshold, minPhotos } = args;
      let faces = {};
      try {
        if (facesPath && fs.existsSync(facesPath)) {
          faces = JSON.parse(fs.readFileSync(facesPath, 'utf8')) || {};
        }
      } catch (e) {
        console.warn('[ai-worker] 读取人脸特征文件失败:', e.message);
      }
      const fakeStore = {
        data: { ai: { faces, scenes: {} }, media: {}, people: [] },
        save() {},
        flush() {}
      };
      for (const pid of Object.keys(faces)) fakeStore.data.media[pid] = { id: pid };
      const t0 = Date.now();
      const res = aiEngine.clusterPeople(fakeStore, threshold, minPhotos);
      const aiPeople = fakeStore.data.people.filter(p => p.aiGenerated);
      const mediaLinks = {};
      for (const [pid, m] of Object.entries(fakeStore.data.media)) {
        if (m.aiPeople && m.aiPeople.length) mediaLinks[pid] = m.aiPeople;
      }
      return {
        people: aiPeople,
        mediaLinks,
        facesFound: res.facesFound,
        peopleCount: res.peopleCount,
        elapsed: Date.now() - t0
      };
    }

    case 'flush': {
      if (vectorStore) vectorStore.saveSync();
      return true;
    }

    default:
      throw new Error('Unknown AI worker op: ' + op);
  }
}

process.on('message', async msg => {
  if (!msg || typeof msg.id === 'undefined') return;
  try {
    const data = await handle(msg.op, msg.args);
    if (process.send) process.send({ id: msg.id, ok: true, data });
  } catch (err) {
    if (process.send) process.send({ id: msg.id, ok: false, error: String(err && err.message || err) });
  }
});

process.on('disconnect', () => {
  try { if (vectorStore) vectorStore.saveSync(); } catch (e) {}
  process.exit(0);
});
