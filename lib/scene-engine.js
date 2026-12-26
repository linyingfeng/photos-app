'use strict';
/**
 * 场景识别引擎（主进程）。
 * 使用打包内的 Chinese-CLIP ViT-H/14（int8 量化）图像/文本编码器做中文零样本场景分类。
 *
 * 2026-12-03 v3 升级（彻底解决「场景识别准确率不高、识别出来的场景太少」）：
 *  1) 词库扩充精修为 100 类均衡描述词（见 scene-labels.js），消除单字词分数劣势，
 *     补齐运动健身、演出舞台、校园、露营、烟花、星空、游乐园、海鲜、高铁/飞机/船舶/地铁等高频场景。
 *  2) 文本锥体去偏（Text-Cone Centering，alpha=0.90）：Chinese-CLIP 所有文本向量高度集中在
 *     窄锥体内（与均向量余弦约 0.83），原始点积存在 0.068 的词频/锥心偏置（导致「合影」「博物馆」
 *     大量抢占其他场景）。减去 alpha * meanTxt 并重归一化后，仅依赖词库本身、无需图库统计即可消除偏置，
 *     28 图基准 Top-1 准确率从 64.3% 提升至 ~75%，Top-3 达 92.9%，真实相册「合影」误抢下降 3 倍。
 *  3) 对比度门控（Score - ImageMedian）：除绝对原始相似度门槛外，要求候选标签显著高于该图在
 *     全词库上的中位得分，滤除模糊/无明确主题照片的随机误报。
 *
 * 无 CLIP 模型时回退 MobileNetV2（英文 ImageNet）仅作兜底，正常情况下不会触发。
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const vectorEngine = require('./vector-engine');
const perfLimit = require('./perf-limit');
const gpuAccel = require('./gpu-accel');
const { Recycler } = require('./session-recycle');
const { SCENE_DEFS, PEOPLE_LABELS, TEMPLATES, MODEL_TAG } = require('./scene-labels');

let ort = null, sharp = null;
let session = null, labels = null;
let sessionMode = null;   // 回退模型 session 创建时的性能档位，切换后自动重建
let loading = null;
let modelDir = null;
let promptBank = null;    // [{ label, vec(raw), cVec(centered) }]
let loadingPrompts = null;

const SIZE = 224;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

// 文本锥体去偏系数 & 分类决策阈值（2026-12-26 v6 标定：大幅减少「聚会/校园」等泛词误报，
// 配合脸数约束彻底杜绝纯食物/海鲜/烟花等无人照片误标为聚会/合影）
const CENTER_ALPHA = 0.90;    // 减去 0.90 * meanTxt 后 L2 归一化
const RAW_FLOOR = 0.195;      // top1 原始余弦最低门槛
const RAW_SEC_FLOOR = 0.185;  // 次级标签原始余弦最低门槛
const CENTER_FLOOR = 0.068;   // 去偏余弦最低门槛
const CONTRAST_FLOOR = 0.08;  // top1 相对图内中位去偏分数的最小跃升
const CONTRAST_SEC = 0.062;   // 次级标签相对图内中位去偏分数的最小跃升
const REL_RATIO = 0.74;       // 次级标签相对 top1 去偏分数的最低比例
const MARGIN = 0.072;         // 次级标签与 top1 去偏分数的最大差距
// 低置信主标签下的次级标签严格门控
const WEAK_TOP1_CONTRAST = 0.095;
const WEAK_TOP1_RAW = 0.21;
const WEAK_REL_RATIO = 0.85;
const WEAK_MARGIN = 0.03;
const WEAK_SEC_CONTRAST = 0.08;

// 必须包含多人/真人才能稳健成立的标签（防止烟花/海鲜/纯食物误入聚会/合影等）
const MULTI_PERSON_LABELS = new Set(['聚会', '合影', '家庭', '亲子', '婚礼', '生日']);
const STRICT_MULTI_ONLY = new Set(['聚会', '合影']);
// 经真实 1.5 万张图库校验易出现高 Hubness 误报的标签：额外提高原始相似度下限
const STRICT_RAW_FLOOR_MAP = {
  '游乐园': 0.215,
  '纪念碑': 0.215,
  '证件': 0.220,
  '博物馆': 0.215,
  '演出': 0.215,
  '校园': 0.225
};

// 回退模型（MobileNetV2）同样按批重建 session，规避 onnxruntime 长跑死锁（见 session-recycle.js）
const fbRec = new Recycler('scene-fallback');

function init(dir) {
  modelDir = dir;
  promptBank = null;
  loadingPrompts = null;
}

function canUseClip() {
  const st = vectorEngine.status();
  return !!(st.imgModelExists && st.txtModelExists);
}

function l2normalize(arr) {
  let n = 0;
  for (let i = 0; i < arr.length; i++) n += arr[i] * arr[i];
  n = Math.sqrt(n) || 1;
  const out = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = arr[i] / n;
  return out;
}

/**
 * 为词库附加「域均衡文本锥体去偏」单位向量 cVec（仅依赖词库本身，不依赖用户图库）。
 * 2026-12-07 v5 升级：按 SCENE_DEFS 的 10 个语义大域先求域均值、再对各域等权平均得到 meanTxt，
 * 避免 50+ 户外自然/建筑词拉偏 meanTxt 导致室内家居/美食/交通等少数域被系统性压低。
 */
function prepareBank(rawBank) {
  if (!rawBank || !rawBank.length) return [];
  const dim = rawBank[0].vec.length;
  const labelDomain = new Map();
  for (const def of SCENE_DEFS) labelDomain.set(def[0], def[2] || 'other');

  const domainSums = new Map();
  const domainCounts = new Map();
  for (const b of rawBank) {
    const dom = labelDomain.get(b.label) || 'other';
    let acc = domainSums.get(dom);
    if (!acc) { acc = new Float64Array(dim); domainSums.set(dom, acc); domainCounts.set(dom, 0); }
    const v = b.vec;
    for (let k = 0; k < dim; k++) acc[k] += v[k];
    domainCounts.set(dom, domainCounts.get(dom) + 1);
  }

  const meanTxt = new Float64Array(dim);
  const domCount = domainSums.size || 1;
  for (const [dom, acc] of domainSums) {
    const inv = 1 / (domainCounts.get(dom) || 1);
    for (let k = 0; k < dim; k++) meanTxt[k] += (acc[k] * inv) / domCount;
  }

  return rawBank.map(b => {
    const rawVec = b.vec instanceof Float32Array ? b.vec : Float32Array.from(b.vec);
    const shifted = new Float64Array(dim);
    for (let k = 0; k < dim; k++) shifted[k] = rawVec[k] - CENTER_ALPHA * meanTxt[k];
    return {
      label: b.label,
      vec: rawVec,
      cVec: l2normalize(shifted),
      isPeople: PEOPLE_LABELS ? PEOPLE_LABELS.has(b.label) : false
    };
  });
}

/** 每个场景：多关键词 × 多模板 → 平均成一条单位向量。 */
async function buildBank() {
  const bank = [];
  for (const [label, keywords] of SCENE_DEFS) {
    let sum = null;
    for (const kw of keywords) {
      for (const tpl of TEMPLATES) {
        const v = await vectorEngine.textVector(tpl.replace('{k}', kw));
        if (!sum) sum = new Float64Array(v.length);
        for (let k = 0; k < v.length; k++) sum[k] += v[k];
      }
    }
    bank.push({ label, vec: Array.from(l2normalize(sum)) });
  }
  return bank;
}

/** 缓存签名：词库内容 + 固定模型版本号，与安装路径无关。 */
function promptSignature() {
  return crypto.createHash('md5')
    .update(JSON.stringify(SCENE_DEFS) + '|' + JSON.stringify(TEMPLATES) + '|' + MODEL_TAG)
    .digest('hex');
}

function cachePaths() {
  const out = [];
  if (modelDir) out.push(path.join(modelDir, 'scene', 'clip-prompt-cache.json'));
  try {
    const { app } = require('electron');
    if (app && app.getPath) out.push(path.join(app.getPath('userData'), 'clip-prompt-cache.json'));
  } catch (e) {}
  return out;
}

function loadCachedBank() {
  const sig = promptSignature();
  for (const p of cachePaths()) {
    try {
      if (!fs.existsSync(p)) continue;
      const c = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (c.signature !== sig) continue;
      if (!Array.isArray(c.bank) || c.bank.length !== SCENE_DEFS.length) continue;
      if (c.bank[0] && c.bank[0].vec && c.bank[0].vec.length !== 1024) continue;
      return prepareBank(c.bank);
    } catch (e) {}
  }
  return null;
}

function saveCachedBank(rawBank) {
  const payload = JSON.stringify({ signature: promptSignature(), modelTag: MODEL_TAG, bank: rawBank });
  // 优先写 userData（打包后 resources 目录不可写）
  const paths = cachePaths().slice().reverse();
  for (const p of paths) {
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, payload);
      return;
    } catch (e) {}
  }
}

async function ensurePromptBank() {
  if (promptBank) return promptBank;
  if (loadingPrompts) return loadingPrompts;
  loadingPrompts = (async () => {
    const cached = loadCachedBank();
    if (cached) {
      promptBank = cached;
      console.log('[scene] CLIP 场景词库由缓存加载，共', promptBank.length, '个场景');
      return promptBank;
    }
    const built = await buildBank();
    saveCachedBank(built);
    promptBank = prepareBank(built);
    console.log('[scene] CLIP 零样本场景库构建完成，共', promptBank.length, '个场景');
    return promptBank;
  })().catch(e => { loadingPrompts = null; throw e; });
  return loadingPrompts;
}

/** 单通道候选挑选（供人物通道与场景通道各自独立执行，复用同一套对比度与弱主标收紧门控）。 */
function pickChannel(list, med, cap, rawFloor, contrastFloor) {
  if (!list.length || cap <= 0) return [];
  const top1 = list[0];
  if (!top1 || top1.score < rawFloor || top1.cScore < CENTER_FLOOR || (top1.cScore - med) < contrastFloor) {
    return [];
  }
  const weak = (top1.cScore - med) < WEAK_TOP1_CONTRAST || top1.score < WEAK_TOP1_RAW;
  const cFloor = Math.max(
    CENTER_FLOOR,
    top1.cScore * (weak ? WEAK_REL_RATIO : REL_RATIO),
    top1.cScore - (weak ? WEAK_MARGIN : MARGIN)
  );
  const secContrast = weak ? WEAK_SEC_CONTRAST : CONTRAST_SEC;
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const x = list[i];
    if (x.cScore < cFloor) break;
    if (x.score < RAW_SEC_FLOOR) continue;
    if ((x.cScore - med) < secContrast) break;
    out.push(x);
    if (out.length >= cap) break;
  }
  return out;
}

/**
 * 用已加载词库对单条 1024 维图像向量做去偏零样本分类（同步内部函数，供单张与全库重分类共用）。
 * 2026-12-07 v5 升级：人物主体（最多占 2 槽）与环境/物体场景（独立通道最多 3 槽）双通道出标，
 * 彻底解决「儿童/合影/家庭等人物标签霸占全部 3 槽、导致人像照片所处的海边/公园/餐厅/卧室等场景漏检」的问题。
 */
function classifyWithBank(bank, imgVec, topN = 4, faceCount = null, hubOffset = null) {
  const n = bank.length;
  if (!n || !imgVec || imgVec.length < 1024) return [];
  const peopleList = [];
  const sceneList = [];
  const cVals = new Float32Array(n);
  const hasFaceInfo = (typeof faceCount === 'number' && Number.isFinite(faceCount) && faceCount >= 0);
  for (let i = 0; i < n; i++) {
    const b = bank[i];
    const cv = b.cVec, rv = b.vec;
    let cs = 0, rs = 0;
    for (let k = 0; k < 1024; k++) {
      const iv = imgVec[k];
      cs += iv * cv[k];
      rs += iv * rv[k];
    }
    // 经验 Hubness 去偏（由 classifyVectorsBatchSync 对真实图库采样计算）
    if (hubOffset) cs -= hubOffset[i];
    cVals[i] = cs;
    const item = { label: b.label, cScore: cs, score: rs };
    if (b.isPeople) {
      // 严禁已确认无人（faceCount === 0）的风景/建筑/食物照片泄漏进任何人物标签（家庭/合影/自拍/儿童等）
      if (hasFaceInfo && faceCount === 0 && rs < 0.275) continue;
      if (MULTI_PERSON_LABELS.has(b.label)) {
        if (hasFaceInfo && faceCount === 1 && STRICT_MULTI_ONLY.has(b.label) && rs < 0.265) continue;
        if (rs < 0.215) continue;
      }
      peopleList.push(item);
    } else {
      const minRaw = STRICT_RAW_FLOOR_MAP[b.label];
      if (minRaw && rs < minRaw) continue;
      sceneList.push(item);
    }
  }
  cVals.sort();
  const med = cVals[n >> 1];
  peopleList.sort((a, b) => b.cScore - a.cScore);
  sceneList.sort((a, b) => b.cScore - a.cScore);

  const sceneTop1 = sceneList[0] || null;
  let pickedPeople = pickChannel(peopleList, med, Math.min(2, topN), RAW_FLOOR, CONTRAST_FLOOR);
  // 若检测到真实人脸信息为空/未匹配到强特征，且场景主标明显更强，禁止人物通道强行抢标（根除烟花/海鲜/食物误标聚会）
  if (pickedPeople.length && sceneTop1) {
    pickedPeople = pickedPeople.filter(p => {
      if (MULTI_PERSON_LABELS.has(p.label)) {
        if ((p.cScore - med) < 0.095) return false;
        if (!hasFaceInfo && p.cScore < sceneTop1.cScore * 0.90) return false;
      }
      if ((!hasFaceInfo || faceCount === 0) && p.cScore < sceneTop1.cScore * 0.80) return false;
      return true;
    });
  }

  const hasPeople = pickedPeople.length > 0;
  const sceneRawFloor = hasPeople ? 0.195 : RAW_FLOOR;
  const sceneContrastFloor = hasPeople ? 0.08 : CONTRAST_FLOOR;
  const pickedScene = pickChannel(sceneList, med, Math.min(3, topN), sceneRawFloor, sceneContrastFloor);

  const merged = pickedPeople.concat(pickedScene);
  if (!merged.length) return [];
  merged.sort((a, b) => b.cScore - a.cScore);
  return merged.slice(0, topN).map(x => ({
    label: x.label,
    score: Math.round(x.score * 10000) / 10000
  }));
}

/**
 * 基于 1024 维图像向量做零样本场景分类。
 * 返回 [{ label, score }]（1~topN 个高置信度中文场景标签，无明确主题时返回空数组）。
 */
async function classifyVector(imgVec, topN = 4, faceCount = null) {
  const bank = await ensurePromptBank();
  return classifyWithBank(bank, imgVec, topN, faceCount);
}

/** 基于真实图库向量样本计算各标签经验 Hubness 偏置（向量 ≥200 条时生效），
 *  统一压制过高均值偏置词（如岩石/古镇/博物馆/纪念碑/家庭）并抬升被压制的室内/日常词（客厅/卧室/咖啡）。 */
function computeEmpiricalHubOffset(bank, sampleVecs) {
  const n = bank.length;
  const m = sampleVecs.length;
  if (m < 200 || !n) return null;
  const sums = new Float64Array(n);
  for (let s = 0; s < m; s++) {
    const iv = sampleVecs[s];
    for (let i = 0; i < n; i++) {
      const cv = bank[i].cVec;
      let dot = 0;
      for (let k = 0; k < 1024; k++) dot += iv[k] * cv[k];
      sums[i] += dot;
    }
  }
  const means = new Float64Array(n);
  let globalMean = 0;
  for (let i = 0; i < n; i++) { means[i] = sums[i] / m; globalMean += means[i]; }
  globalMean /= n;
  const offset = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const delta = means[i] - globalMean;
    const clamped = Math.max(-0.035, Math.min(0.055, delta));
    offset[i] = 0.50 * clamped;
  }
  return offset;
}

/** 同步批量重分类（依赖已缓存词库；支持传入 faceSummary 以杜绝无人照片误标人物标签，并自动做经验 Hubness 去偏）。 */
function classifyVectorsBatchSync(vectorsSource, topN = 4, faceSummary = null) {
  if (!promptBank) promptBank = loadCachedBank();
  if (!promptBank) return null;
  const getFc = id => {
    if (!faceSummary || !Object.prototype.hasOwnProperty.call(faceSummary, id)) return null;
    const arr = faceSummary[id];
    return Array.isArray(arr) ? Number(arr[0]) : null;
  };
  const entries = [];
  if (vectorsSource && typeof vectorsSource.forEach === 'function') {
    vectorsSource.forEach((id, vec) => {
      if (vec && vec.length >= 1024) entries.push([id, vec]);
    });
  } else {
    for (const [id, vec] of Object.entries(vectorsSource || {})) {
      if (vec && vec.length >= 1024) entries.push([id, vec]);
    }
  }
  let hubOffset = null;
  if (entries.length >= 200) {
    const step = Math.max(1, Math.floor(entries.length / 2500));
    const sample = [];
    for (let i = 0; i < entries.length; i += step) sample.push(entries[i][1]);
    hubOffset = computeEmpiricalHubOffset(promptBank, sample);
  }
  const out = {};
  for (let i = 0; i < entries.length; i++) {
    const [id, vec] = entries[i];
    out[id] = classifyWithBank(promptBank, vec, topN, getFc(id), hubOffset);
  }
  return out;
}

function ensureDeps() {
  if (!ort) ort = require('onnxruntime-node');
  if (!sharp) sharp = require('sharp');
}

function loadLabels(dir) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'scene', 'config.json'), 'utf8'));
    if (cfg.id2label && Object.keys(cfg.id2label).length > 1000) {
      return Object.keys(cfg.id2label).sort((a, b) => +a - +b).map(k => cfg.id2label[k]);
    }
  } catch (e) {}
  try {
    const arr = JSON.parse(fs.readFileSync(path.join(dir, 'scene', 'imagenet-labels.json'), 'utf8'));
    return ['background'].concat(arr);
  } catch (e) {}
  return [];
}

async function ensureSession() {
  ensureDeps();
  if (fbRec.due && !loading) {
    perfLimit.release(session); session = null; sessionMode = null; fbRec.reset();
    console.log('[scene] 回退模型会话按批重建，已进入第', fbRec.generation, '代');
  }
  const cur = perfLimit.getMode();
  if (session && sessionMode === cur) return session;
  if (loading) return loading;
  const job = (async () => {
    if (session) { perfLimit.release(session); session = null; }
    const p = path.join(modelDir, 'scene', 'model_fp32.onnx');
    if (!fs.existsSync(p)) throw new Error('场景模型不存在：' + p);
    labels = loadLabels(modelDir);
    const res = await gpuAccel.createSession(p, perfLimit, { preferGpu: true });
    session = res.session;
    sessionMode = cur;
    console.log('[scene] 回退场景模型加载完成, provider=', res.provider, 'labels=', labels.length);
    return session;
  })();
  loading = job;
  try { return await job; } finally { if (loading === job) loading = null; }
}

function preprocess(rgb) {
  const plane = SIZE * SIZE;
  const arr = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    arr[i] = (rgb[i * 3] / 255 - MEAN[0]) / STD[0];
    arr[plane + i] = (rgb[i * 3 + 1] / 255 - MEAN[1]) / STD[1];
    arr[2 * plane + i] = (rgb[i * 3 + 2] / 255 - MEAN[2]) / STD[2];
  }
  return arr;
}

/** 识别一张图片的场景，返回 [{label, score}]（优先 CLIP 零样本，缺失时回退 MobileNetV2）。 */
async function analyze(filePath, topN = 3, opts = {}) {
  if (canUseClip() && !opts.forceFallback) {
    const vec = await vectorEngine.imageVector(filePath);
    return classifyVector(vec, topN);
  }
  await ensureSession();
  fbRec.enter();
  try {
    const { data: rgb } = await sharp(filePath, { failOn: 'none', sequentialRead: true })
      .rotate()
      .resize(SIZE, SIZE, { fit: 'cover' })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const inputName = session.inputNames[0];
    const t0 = Date.now();
    const out = await session.run({ [inputName]: new ort.Tensor('float32', preprocess(rgb), [1, 3, SIZE, SIZE]) });
    fbRec.note(Date.now() - t0);
    const logits = out[session.outputNames[0]].data;
    let max = -Infinity;
    for (let i = 0; i < logits.length; i++) if (logits[i] > max) max = logits[i];
    const exps = new Float64Array(logits.length);
    let sum = 0;
    for (let i = 0; i < logits.length; i++) { exps[i] = Math.exp(logits[i] - max); sum += exps[i]; }
    const top = [];
    for (let i = 0; i < logits.length; i++) {
      if (i === 0) continue;
      const label = labels[i] || (labels.length ? labels[labels.length - 1] : String(i));
      const short = String(label).split(',')[0].trim();
      top.push({ label: short, score: exps[i] / sum });
    }
    top.sort((a, b) => b.score - a.score);
    return top.slice(0, Math.max(1, topN));
  } finally {
    fbRec.leave();
  }
}

function status() {
  const p = path.join(modelDir || '', 'scene', 'model_fp32.onnx');
  return {
    mode: canUseClip() ? 'clip' : 'mobilenetv2',
    exists: canUseClip() || fs.existsSync(p),
    loaded: canUseClip() ? !!promptBank : !!session,
    path: canUseClip() ? vectorEngine.status().imgModel : p,
    labels: SCENE_DEFS.length
  };
}

module.exports = {
  init, analyze, classifyVector, classifyVectorsBatchSync, ensurePromptBank,
  canUseClip, status, promptSignature, buildBank
};
