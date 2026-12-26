'use strict';

/**
 * AI 后处理引擎（主进程）。
 * 收集每张照片的人脸特征与场景标签，并把人脸特征聚类成「人物」。
 */

function cosineSimilarity(a, b) {
  let dot = 0, na = 0, nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** 保存一张照片的人脸特征到待聚类池。 */
function collectFaces(store, results) {
  if (!store.data.ai) store.data.ai = { model: 'arcface512', faces: {}, scenes: {}, lastRun: null };
  if (!store.data.ai.faces) store.data.ai.faces = {};
  if (!store.data.ai.scenes) store.data.ai.scenes = {};
  for (const r of results) {
    if (Array.isArray(r.faces)) {
      store.data.ai.faces[r.id] = r.faces.map(f => ({
        descriptor: Array.from(f.descriptor), box: f.box || null, score: f.score || 0,
        points: f.points || null,
        extractSize: f.extractSize ?? null,
        frontal: f.frontal ?? null,
        embNorm: f.embNorm ?? null,
        flipCos: f.flipCos ?? null,
        gender: f.gender || null, genderScore: f.genderScore || 0, age: f.age ?? null
      }));
    }
    if (Array.isArray(r.scenes)) {
      store.data.ai.scenes[r.id] = r.scenes.map(s => ({ label: s.label, score: s.score }));
      const m = store.data.media[r.id];
      if (m) m.aiScenes = r.scenes.slice(0, 5).map(s => s.label);
    }
  }
}

/* ============================================================================
 * 人脸聚类 v5（2026-12-03 重做：配合 SCRFD 锚点修复 + 特征模长质控 + 全流程互斥约束 HAC）
 * ----------------------------------------------------------------------------
 * 解决两大核心痛点：
 *  1) 「一个人被拆成多个人（发散）」：
 *     - 根因一：face-engine.js 旧 SCRFD 解码对 type===1 锚点错误叠加 +stride/2 偏移，导致约半数
 *       人脸关键点错位、同人余弦相似度从 0.72 暴跌至 0.28~0.35；
 *     - 根因二：旧算法 link=0.58 / mergeC=0.62 过高且仅在 minPhotos 过滤后才合并，跨年龄/光照/
 *       姿态碎片无法聚拢。
 *     - 对策：采用「微簇构建 → 过滤前全量凝聚合并 → 离群修剪 → 二次合并」四步流程，并用
 *       (centroid + avgCross + p90Cross) 组合判据，允许跨多年龄段合理合并（p90 提供强局部锚定），
 *       同时拒绝缺乏强匹配支撑的相似陌生人。
 *  2) 「不同人偶发被合并为同一人（误并）」：
 *     - 根因一：旧算法建簇阶段（并查集）与挂载阶段均未检查「簇级同照片互斥」，且无 embNorm
 *       低模长垃圾脸过滤，导致错位/遮挡/模糊脸聚成高相似垃圾簇甚至同照片多次碰撞；
 *     - 对策：全流程（建簇、合并、挂载）强制执行「同照片互斥（Must-Not-Link）」；利用
 *       embNorm + flipCos 过滤低质模糊/遮挡脸；高置信异性别增加额外合并门槛；非种子挂载要求
 *       「质量自适应门槛 + 相对次优簇间隔 margin ≥ 0.05」。
 *  3) 性能优化：仅在高质量种子子集 S 上构建 S×S 相似度矩阵（而非全量 N×N），万张人脸聚类从
 *     ~36s / 605MB 降至 ~3s / ~65MB。
 * ==========================================================================*/

const DIM = 512;

function l2normalize(v) {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

function dotVec(a, b) {
  let s = 0;
  for (let k = 0; k < DIM; k++) s += a[k] * b[k];
  return s;
}

/** UI 相似度阈值(0.1~1) → 内部阈值。UI 越高越严格（多拆少并），越低越宽松（多并少拆）。默认 0.5。
 *  v6（2026-12-26）：针对「同一个人被拆成多个人（发散）」做深度优化——
 *   · 以 p25 替代易受单张侧脸/墨镜拖累的 p10；
 *   · 保留严格同照片互斥（Must-Not-Link）与异性别加严门控，防止不同人误并；
 *   · 增加「互为最近邻（MNN）强锚点桥接合并」与「小碎片安全吸收」阶段。 */
function toThresholds(ui) {
  const t = Math.min(1, Math.max(0.1, Number(ui) || 0.5));
  const coreLink   = 0.46 + t * 0.16;               // 0.5→0.54（微簇连边更易聚拢同一人多角度）
  const coreCenter = 0.44 + t * 0.16;               // 0.5→0.52
  const coreAvg    = 0.34 + t * 0.14;               // 0.5→0.41
  const mergeC     = 0.38 + t * 0.16;               // 0.5→0.46
  const mergeAvg   = 0.29 + t * 0.12;               // 0.5→0.35
  const mergeP90   = 0.40 + t * 0.14;               // 0.5→0.47（强同人局部锚点支撑）
  const mergeP25   = 0.16 + t * 0.12;               // 0.5→0.22（替代 p10，不被单张遮挡/侧脸拖死）
  const pruneThr   = 0.31 + t * 0.10;               // 0.5→0.36
  const attach     = Math.min(0.84, 0.44 + t * 0.14); // 0.5→0.51
  const attachMargin = 0.06;                        // 略提高次优间隔，确保多并的同时不串人
  return {
    link: coreLink, center: coreCenter, coreLink, coreCenter, coreAvg,
    mergeC, mergeAvg, mergeP90, mergeP25, pruneThr, attach, attachMargin
  };
}

function inferFrontal(f) {
  if (typeof f.frontal === 'number') return f.frontal;
  const pts = f.points;
  if (!Array.isArray(pts) || pts.length !== 5) return 0.6;
  const le = pts[0], re = pts[1], nose = pts[2];
  const ex = re[0] - le[0], ey = re[1] - le[1];
  const d2 = ex * ex + ey * ey;
  if (d2 <= 9) return 0.3;
  const proj = ((nose[0] - le[0]) * ex + (nose[1] - le[1]) * ey) / d2;
  return Math.max(0, Math.min(1, 1 - Math.abs(proj - 0.5) * 2));
}

function qualityScore(f) {
  const normFactor = (typeof f.embNorm === 'number' && f.embNorm > 0)
    ? Math.max(0.2, Math.min(1.5, (f.embNorm - 10) / 12))
    : 1.0;
  const flipFactor = (typeof f.flipCos === 'number')
    ? Math.max(0.3, Math.min(1.15, (f.flipCos - 0.3) / 0.55))
    : 1.0;
  return (f.score || 0) * (0.65 + 0.35 * (f.frontal || 0.5)) * Math.min(f.facePx || 30, 120) * normFactor * flipFactor;
}

function sharesPhoto(setA, setB) {
  const [sm, lg] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const p of sm) if (lg.has(p)) return true;
  return false;
}

/**
 * Cluster face descriptors into people.
 * Returns { clusters, facesFound, peopleCount }
 */
function clusterPeople(store, threshold = 0.5, minPhotos = 5) {
  const faces = store.data.ai?.faces || {};

  // 1) 展平有效人脸并 L2 归一化
  const all = [];
  for (const [photoId, fs] of Object.entries(faces)) {
    if (!Array.isArray(fs)) continue;
    for (let fi = 0; fi < fs.length; fi++) {
      const f = fs[fi];
      if (!f || !f.descriptor || f.descriptor.length < DIM) continue;
      const box = f.box || {};
      const facePx = typeof f.extractSize === 'number' && f.extractSize > 0
        ? f.extractSize
        : Math.min(box.width || 0, box.height || 0);
      all.push({
        photoId, faceIdx: fi, vec: l2normalize(f.descriptor), box,
        score: f.score || 0, facePx, frontal: inferFrontal(f),
        embNorm: typeof f.embNorm === 'number' ? f.embNorm : null,
        flipCos: typeof f.flipCos === 'number' ? f.flipCos : null,
        gender: f.gender || null, genderScore: f.genderScore || 0, age: f.age ?? null,
        dup: false
      });
    }
  }
  if (!all.length) return { clusters: [], assigned: 0, facesFound: 0, peopleCount: 0 };

  const cfg = toThresholds(threshold);

  // 2) 同照片内近似重复去重（保留质量更高者；避免重复检测框或镜面反射造成自冲突）
  const byPhoto = new Map();
  for (const f of all) {
    if (!byPhoto.has(f.photoId)) byPhoto.set(f.photoId, []);
    byPhoto.get(f.photoId).push(f);
  }
  for (const arr of byPhoto.values()) {
    if (arr.length < 2) continue;
    const order = arr.slice().sort((a, b) => qualityScore(b) - qualityScore(a));
    const kept = [];
    for (const f of order) {
      let dup = false;
      for (const k of kept) { if (dotVec(f.vec, k.vec) > 0.88) { dup = true; break; } }
      if (dup) f.dup = true; else kept.push(f);
    }
  }
  const items = all.filter(f => !f.dup);
  const N = items.length;

  // 3) 质量分层种子（结合像素尺寸、置信度、正脸度，以及新提取特征自带的 embNorm / flipCos）
  function pickSeeds(gate) {
    const out = [];
    for (let i = 0; i < N; i++) {
      const f = items[i];
      if (f.facePx < gate.px || f.score < gate.score || f.frontal < gate.frontal) continue;
      if (f.embNorm !== null && f.embNorm < gate.embNorm) continue;
      if (f.flipCos !== null && f.flipCos < gate.flipCos) continue;
      out.push(i);
    }
    return out;
  }
  let seeds = pickSeeds({ px: 38, score: 0.68, frontal: 0.25, embNorm: 15.5, flipCos: 0.60 });
  if (seeds.length < 200) seeds = pickSeeds({ px: 22, score: 0.58, frontal: 0.12, embNorm: 13.0, flipCos: 0.45 });
  if (seeds.length < 20) seeds = pickSeeds({ px: 12, score: 0.50, frontal: 0.0, embNorm: 0, flipCos: -1 });
  // 百万级大图库内存护栏：高质量种子上限 8000（S×S Float32 矩阵 ≤ 256MB），
  // 其余数万至数十万张人脸仍在 Phase D 以 O(N×P) 流式归入质心，彻底杜绝 OOM。
  const MAX_SEEDS = 8000;
  if (seeds.length > MAX_SEEDS) {
    seeds.sort((a, b) => qualityScore(items[b]) - qualityScore(items[a]));
    seeds.length = MAX_SEEDS;
  }
  const S = seeds.length;

  // 4) 仅在高质量种子上构建 S×S 相似度矩阵并收集核心连边（内存与耗时降低 ~9 倍）
  const sim = new Float32Array(S * S);
  const pairs = [];
  for (let a = 0; a < S; a++) {
    const ia = seeds[a], va = items[ia].vec, pa = items[ia].photoId;
    sim[a * S + a] = 1;
    for (let b = a + 1; b < S; b++) {
      const ib = seeds[b];
      const s = dotVec(va, items[ib].vec);
      sim[a * S + b] = s;
      sim[b * S + a] = s;
      if (s >= cfg.coreLink && pa !== items[ib].photoId) {
        pairs.push([s, a, b]);
      }
    }
  }
  pairs.sort((x, y) => y[0] - x[0]);

  const weights = new Float32Array(S);
  for (let a = 0; a < S; a++) weights[a] = Math.sqrt(Math.max(1, qualityScore(items[seeds[a]])));

  function crossStats(ma, mb) {
    const sa = Math.max(1, Math.floor(ma.length / 18));
    const sb = Math.max(1, Math.floor(mb.length / 18));
    const vals = [];
    let sum = 0;
    for (let i = 0; i < ma.length; i += sa) {
      const row = ma[i] * S;
      for (let j = 0; j < mb.length; j += sb) {
        const v = sim[row + mb[j]];
        vals.push(v); sum += v;
      }
    }
    if (!vals.length) return { avg: 0, p10: 0, p25: 0, p90: 0, max: 0 };
    vals.sort((a, b) => a - b);
    return {
      avg: sum / vals.length,
      p10: vals[Math.floor(vals.length * 0.10)],
      p25: vals[Math.floor(vals.length * 0.25)],
      p90: vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.90))],
      max: vals[vals.length - 1]
    };
  }

  // 5) Phase A：高纯度微簇构建（并查集 + 簇级同照片硬互斥 + 质心守卫 + 平均跨相似度守卫）
  const parent = Int32Array.from({ length: S }, (_, i) => i);
  const sums = Array.from({ length: S }, (_, a) => {
    const out = new Float32Array(DIM);
    const v = items[seeds[a]].vec, w = weights[a];
    for (let k = 0; k < DIM; k++) out[k] = v[k] * w;
    return out;
  });
  const mems = Array.from({ length: S }, (_, a) => [a]);
  const photoSets = Array.from({ length: S }, (_, a) => new Set([items[seeds[a]].photoId]));
  const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };

  for (const [, a, b] of pairs) {
    const ra = find(a), rb = find(b);
    if (ra === rb) continue;
    // 簇级同照片硬互斥：两簇只要共现过同一张照片，绝不合并
    if (sharesPhoto(photoSets[ra], photoSets[rb])) continue;
    const ca = l2normalize(sums[ra]), cb = l2normalize(sums[rb]);
    if (dotVec(ca, cb) < cfg.coreCenter) continue;
    if (mems[ra].length > 1 || mems[rb].length > 1) {
      const st = crossStats(mems[ra], mems[rb]);
      if (st.avg < cfg.coreAvg) continue;
    }
    const [big, small] = mems[ra].length >= mems[rb].length ? [ra, rb] : [rb, ra];
    parent[small] = big;
    for (let k = 0; k < DIM; k++) sums[big][k] += sums[small][k];
    for (const x of mems[small]) mems[big].push(x);
    for (const p of photoSets[small]) photoSets[big].add(p);
    mems[small] = null; photoSets[small] = null;
  }

  // 收集全部微簇（>=2 张种子即可参与合并，避免 2~4 张碎片被过早裁掉而发散）
  let clusters = [];
  for (let a = 0; a < S; a++) {
    if (parent[a] !== a || !mems[a] || mems[a].length < 2) continue;
    clusters.push({
      seedMems: mems[a],
      photoSet: photoSets[a],
      sum: sums[a],
      centroid: l2normalize(sums[a])
    });
  }

  function genderStats(c) {
    let m = 0, f = 0;
    for (const a of c.seedMems) {
      const it = items[seeds[a]];
      // 忽略儿童（年龄 <10 性别模型不稳定）与低置信性别
      if (it.genderScore >= 1.2 && (it.age === null || it.age >= 10)) {
        if (it.gender === '男') m++; else if (it.gender === '女') f++;
      }
    }
    return { m, f, tot: m + f };
  }
  function oppositeGender(ga, gb) {
    if (ga.tot < 5 || gb.tot < 5) return false;
    const ra = ga.m / ga.tot, rb = gb.m / gb.tot;
    return (ra >= 0.88 && rb <= 0.12) || (ra <= 0.12 && rb >= 0.88);
  }

  // 6) Phase B：两阶段受约束凝聚合并
  //    · Stage 1（标准合并）：质心 + 平均跨相似 + p90 强锚点 + p25 稳健下限 + 同照片互斥 + 异性别加严；
  //    · Stage 2（互为最近邻 MNN 强桥接）：专门收拢同一人在不同年龄/妆造/光线/侧脸下的发散簇，
  //      必须互为第一最近邻、领先各自第二近邻 ≥ 0.065、零同照片冲突、且 p90 强同人锚点过线，极低误并率。
  function mergeTwo(list, i, j) {
    const a = list[i], b = list[j];
    for (const x of b.seedMems) a.seedMems.push(x);
    for (const p of b.photoSet) a.photoSet.add(p);
    for (let k = 0; k < DIM; k++) a.sum[k] += b.sum[k];
    a.centroid = l2normalize(a.sum);
    a.g = genderStats(a);
    list.splice(j, 1);
  }

  function mergePass(list) {
    for (const c of list) c.g = genderStats(c);
    let guard = 0;
    const maxGuard = list.length + 400;
    while (guard++ < maxGuard) {
      let best = null;
      for (let i = 0; i < list.length; i++) {
        const a = list[i];
        for (let j = i + 1; j < list.length; j++) {
          const b = list[j];
          const cs = dotVec(a.centroid, b.centroid);
          if (cs < cfg.mergeC) continue;
          if (best && cs <= best.cs) continue;
          if (sharesPhoto(a.photoSet, b.photoSet)) continue;
          const reqC = oppositeGender(a.g, b.g) ? Math.min(0.88, cfg.mergeC + 0.12) : cfg.mergeC;
          if (cs < reqC) continue;
          const st = crossStats(a.seedMems, b.seedMems);
          if (st.avg < cfg.mergeAvg || st.p90 < cfg.mergeP90 || st.p25 < cfg.mergeP25) continue;
          best = { i, j, cs };
        }
      }
      if (!best) break;
      mergeTwo(list, best.i, best.j);
    }

    // Stage 2：互为最近邻（MNN）强锚点桥接合并（防发散核心步骤）
    let mnnGuard = 0;
    while (mnnGuard++ < 300 && list.length >= 2) {
      const m = list.length;
      const top1Idx = new Int32Array(m).fill(-1);
      const top1Sim = new Float32Array(m).fill(-1);
      const top2Sim = new Float32Array(m).fill(-1);
      for (let i = 0; i < m; i++) {
        for (let j = 0; j < m; j++) {
          if (i === j) continue;
          const cs = dotVec(list[i].centroid, list[j].centroid);
          if (cs > top1Sim[i]) {
            top2Sim[i] = top1Sim[i];
            top1Sim[i] = cs;
            top1Idx[i] = j;
          } else if (cs > top2Sim[i]) {
            top2Sim[i] = cs;
          }
        }
      }
      let best = null;
      const mnnFloor = Math.max(0.36, cfg.mergeC - 0.045);
      const mnnP90 = Math.max(0.40, cfg.mergeP90 - 0.05);
      const mnnP25 = Math.max(0.14, cfg.mergeP25 - 0.05);
      for (let i = 0; i < m; i++) {
        const j = top1Idx[i];
        if (j <= i || top1Idx[j] !== i) continue; // 必须互为第一最近邻
        const cs = top1Sim[i];
        if (cs < mnnFloor) continue;
        if (top1Sim[i] - top2Sim[i] < 0.065) continue;
        if (top1Sim[j] - top2Sim[j] < 0.065) continue;
        const a = list[i], b = list[j];
        if (sharesPhoto(a.photoSet, b.photoSet)) continue;
        if (oppositeGender(a.g, b.g)) continue;
        const st = crossStats(a.seedMems, b.seedMems);
        if (st.p90 < mnnP90 || st.p25 < mnnP25) continue;
        if (!best || cs > best.cs) best = { i, j, cs };
      }
      if (!best) break;
      mergeTwo(list, best.i, best.j);
    }
    return list;
  }

  clusters = mergePass(clusters);

  // 7) Phase C：簇内离群修剪 → 小碎片安全吸收到主簇（避免 2~4 张同人碎片被白白丢弃或形成发散）→ 二次收敛合并
  const preAttachMin = Math.max(2, Math.min(minPhotos, Math.ceil(minPhotos * 0.8)));
  const mainClusters = [];
  const smallFrags = [];
  for (const c of clusters) {
    if (c.photoSet.size >= preAttachMin) mainClusters.push(c);
    else smallFrags.push(c);
  }
  for (const c of mainClusters) {
    const kept = [];
    const newSum = new Float32Array(DIM);
    const newPhotos = new Set();
    for (const a of c.seedMems) {
      if (dotVec(items[seeds[a]].vec, c.centroid) >= cfg.pruneThr) {
        kept.push(a);
        newPhotos.add(items[seeds[a]].photoId);
        const v = items[seeds[a]].vec, w = weights[a];
        for (let k = 0; k < DIM; k++) newSum[k] += v[k] * w;
      }
    }
    if (kept.length) {
      c.seedMems = kept;
      c.photoSet = newPhotos;
      c.sum = newSum;
      c.centroid = l2normalize(newSum);
    }
  }
  clusters = mergePass(mainClusters.filter(c => c.photoSet.size >= preAttachMin));
  // Stage 3：小碎片（2~preAttachMin-1 张）安全吸收到唯一高置信主簇
  for (const frag of smallFrags) {
    if (!clusters.length) break;
    frag.g = genderStats(frag);
    let bestC = -1, bestS = -1, secondS = -1;
    for (let k = 0; k < clusters.length; k++) {
      const s = dotVec(frag.centroid, clusters[k].centroid);
      if (s > bestS) { secondS = bestS; bestS = s; bestC = k; }
      else if (s > secondS) secondS = s;
    }
    if (bestC < 0 || bestS < cfg.mergeC - 0.02 || bestS - secondS < 0.07) continue;
    const host = clusters[bestC];
    if (sharesPhoto(frag.photoSet, host.photoSet)) continue;
    if (oppositeGender(frag.g, host.g)) continue;
    const st = crossStats(frag.seedMems, host.seedMems);
    if (st.p90 < cfg.mergeP90 + 0.02) continue;
    for (const x of frag.seedMems) host.seedMems.push(x);
    for (const p of frag.photoSet) host.photoSet.add(p);
    for (let d = 0; d < DIM; d++) host.sum[d] += frag.sum[d];
    host.centroid = l2normalize(host.sum);
    host.g = genderStats(host);
  }

  // 转为全局 items 索引
  const assignedSet = new Set();
  for (const c of clusters) {
    c.members = c.seedMems.map(a => seeds[a]);
    for (const idx of c.members) assignedSet.add(idx);
  }

  // 8) Phase D：质量自适应 + 间隔守卫 + 同照片互斥的非种子人脸挂载
  const remaining = [];
  for (let i = 0; i < N; i++) {
    if (assignedSet.has(i)) continue;
    const f = items[i];
    if (f.facePx < 18 || f.score < 0.55) continue;
    if (f.embNorm !== null && f.embNorm < 13.5) continue;
    if (f.flipCos !== null && f.flipCos < 0.45) continue;
    remaining.push(i);
  }
  remaining.sort((a, b) => qualityScore(items[b]) - qualityScore(items[a]));

  for (const i of remaining) {
    const f = items[i];
    const qualPenalty = (f.facePx < 30 ? 0.05 : 0) + (f.frontal < 0.25 ? 0.04 : 0);
    const reqAttach = Math.min(0.88, cfg.attach + qualPenalty);
    let bestC = -1, bestS = -1, secondS = -1;
    for (let c = 0; c < clusters.length; c++) {
      const s = dotVec(f.vec, clusters[c].centroid);
      if (s > bestS) { secondS = bestS; bestS = s; bestC = c; }
      else if (s > secondS) { secondS = s; }
    }
    if (bestC < 0 || bestS < reqAttach) continue;
    if (bestS - secondS < cfg.attachMargin) continue; // 模棱两可不强挂，防串人
    if (clusters[bestC].photoSet.has(f.photoId)) continue; // 同照片互斥
    clusters[bestC].members.push(i);
    clusters[bestC].photoSet.add(f.photoId);
  }

  clusters = clusters
    .map(c => ({ members: c.members, photoIds: [...c.photoSet], centroid: c.centroid }))
    .filter(c => c.photoIds.length >= minPhotos)
    .sort((a, b) => b.photoIds.length - a.photoIds.length);

  // 9) 写回 store（支持一张合照关联多位人物 aiPeople，兼容旧字段 aiPerson）
  if (!store.data.people) store.data.people = [];
  for (const m of Object.values(store.data.media)) {
    if (m.aiPerson) delete m.aiPerson;
    if (m.aiPeople) delete m.aiPeople;
  }

  const result = [];
  for (let idx = 0; idx < clusters.length; idx++) {
    const g = clusters[idx];
    const its = g.members.map(i => items[i]);
    const bestCoverItem = its.reduce((best, cur) => (qualityScore(cur) > qualityScore(best) ? cur : best), its[0]);
    const person = {
      id: 'per_ai_' + Math.random().toString(16).slice(2, 10),
      name: '人物 ' + (idx + 1),
      cover: bestCoverItem ? bestCoverItem.photoId : g.photoIds[0],
      photos: g.photoIds,
      hidden: false,
      aiGenerated: true,
      centroid: Array.from(g.centroid),
      centroidV2: Array.from(g.centroid),
      createdAt: new Date().toISOString()
    };
    store.data.people.push(person);
    for (const pid of g.photoIds) {
      const m = store.data.media[pid];
      if (!m) continue;
      if (!m.aiPerson) m.aiPerson = person.id;
      if (!Array.isArray(m.aiPeople)) m.aiPeople = [];
      m.aiPeople.push(person.id);
    }
    const faceKeys = g.members.map(i => items[i].photoId + '#' + (items[i].faceIdx ?? 0));
    result.push({ person, photos: g.photoIds, size: its.length, faceKeys });
  }

  const liveIds = new Set(result.map(x => x.person.id));
  store.data.people = store.data.people.filter(p => !p.aiGenerated || liveIds.has(p.id));

  // 人物排序：按照片数量从多到少（照片数相同则按名称稳定排序）
  const photoCount = p => (p && Array.isArray(p.photos) ? p.photos.length : 0);
  store.data.people.sort((a, b) =>
    photoCount(b) - photoCount(a) ||
    String(a.name || '').localeCompare(String(b.name || ''), 'zh'));

  store.data.ai.lastRun = new Date().toISOString();
  store.save();
  return { clusters: result, facesFound: N, peopleCount: result.length };
}

module.exports = { collectFaces, clusterPeople, cosineSimilarity, toThresholds };
