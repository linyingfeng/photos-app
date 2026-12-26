'use strict';
/**
 * Renderer-side AI pipeline (多队列纯 GPU 并发流式调度 + 停止/完成即时释放显存).
 *
 * 2026-12-04 优化：
 *  - 多并发流式泵（8GB+ 独显开双并发流对应主进程双 GPU 进程池）：
 *      · 消除批次间 IPC 与 aiSubmit 落盘等待空窗（提交异步流水线化，不阻塞下一批 GPU 计算），
 *        让显卡核心利用率持续保持满载高位；
 *  - 点击「停止识别」或任务自然完成时，立即调用 api.aiReleaseGpu(mode) 销毁对应任务的 GPU 进程池，
 *    让系统在百毫秒内 100% 回收全部显存，不再常驻占用。
 */
const AI = (() => {
  const readyMap = { faces: false, scenes: false };
  const loadingMap = { faces: null, scenes: null };
  const cancelling = { faces: false, scenes: false };

  function log(...a) { console.log('[AI]', ...a); }

  async function init(mode = 'faces') {
    const key = mode === 'scenes' ? 'scenes' : 'faces';
    if (readyMap[key]) return true;
    if (loadingMap[key]) return loadingMap[key];
    loadingMap[key] = (async () => {
      try {
        await window.api.aiBaseUrl();
        if (key === 'scenes') {
          const st = await window.api.sceneStatus();
          if (!st || !st.ok || !st.data || !st.data.exists) throw new Error('场景识别模型文件缺失');
          log('主进程场景模型就绪:', st.data.mode);
        } else {
          const st = await window.api.faceStatus();
          const models = (st && st.data && st.data.models) || [];
          if (models.some(m => !m.exists)) throw new Error('人脸识别模型文件缺失');
          log('主进程人脸模型就绪:', models.map(m => m.name).join('/'));
        }
        readyMap[key] = true;
        return true;
      } catch (e) {
        log('init failed:', e.message);
        loadingMap[key] = null;
        throw e;
      }
    })();
    return loadingMap[key];
  }

  /** 获取当前显卡对应的满血批大小与双缓冲并发流数量（每个 GPU 进程保持 2 条在途流，零空窗预取）。 */
  async function getDispatchConfig(doFaces, doScenes) {
    try {
      const resp = await window.api.aiBatchProfile();
      const prof = resp && resp.ok && resp.data && resp.data.profile;
      if (prof && prof.provider === 'dml') {
        if (doScenes && !doFaces) {
          const workers = Math.max(1, prof.sceneWorkers || 1);
          return {
            batchSize: Math.max(2, prof.imgBatch || 8),
            // 每个 GPU 工作进程保持 2 个在途批次：1 批在 GPU 满速推理，1 批同时在 CPU 预解码，零空窗衔接
            concurrency: workers * 2,
            isGpu: true
          };
        }
        if (doFaces && !doScenes) {
          const workers = Math.max(1, prof.faceWorkers || 1);
          return {
            batchSize: Math.max(2, prof.detBatch || 6),
            concurrency: workers * 2,
            isGpu: true
          };
        }
        const workers = Math.max(1, Math.min(prof.sceneWorkers || 1, prof.faceWorkers || 1));
        return {
          batchSize: Math.max(2, Math.min(prof.imgBatch || 8, prof.detBatch || 6)),
          concurrency: workers * 2,
          isGpu: true
        };
      }
    } catch (e) {}
    return { batchSize: 1, concurrency: 1, isGpu: false };
  }

  /** 单张人脸分析；失败返回 null——调用方必须把它标记为失败，绝不能当作“没有人脸”落盘
   *  （此前失败会被写成空人脸记录，该照片从此被当成“已识别、无人脸”而永久跳过）。 */
  async function analyzeFaces(mediaId, threshold) {
    const resp = await window.api.faceAnalyze(mediaId, threshold);
    if (!resp || !resp.ok) { log('face analyze failed:', resp && resp.error); return null; }
    return (resp.data && resp.data.faces) || [];
  }

  /** 单张场景分析；失败返回 null（同上，不得当作“无场景”落盘）。 */
  async function analyzeScenes(mediaId) {
    const resp = await window.api.sceneAnalyze(mediaId);
    if (!resp || !resp.ok) { log('scene analyze failed:', resp && resp.error); return null; }
    return {
      scenes: (resp.data && resp.data.scenes) || [],
      hasVector: !!(resp.data && resp.data.hasVector)
    };
  }

  async function analyzeOne(media, doFaces = true, doScenes = true, faceConfidence) {
    try {
      const result = { id: media.id };
      if (doFaces) {
        const faces = await analyzeFaces(media.id, faceConfidence);
        if (faces === null) result.error = '人脸识别失败';
        else result.faces = faces;
      }
      if (doScenes) {
        let vecDone = false;
        const sr = await analyzeScenes(media.id);
        if (sr) {
          result.scenes = sr.scenes;
          vecDone = sr.hasVector;
          if (vecDone) result.hasVector = true;
        }
        if (!vecDone) {
          try { await window.api.vectorImage(media.id); result.hasVector = true; }
          catch (e) { log('vector image failed:', e.message); result.hasVector = false; }
        }
        if (!sr) {
          result.scenes = [];
          // 向量也失败才算识别失败（下次识别自动补齐）；仅标签失败但向量已生成则照常保存
          if (!result.hasVector) result.error = result.error || '场景识别失败';
        }
      }
      return result;
    } catch (e) {
      return { id: media.id, error: e.message };
    }
  }

  /** 批量调用主进程 GPU 池处理一整批照片；若任务已取消则返回 null 不再回退单张。
   *  主进程判定识别环境整体异常（工作进程反复崩溃，熔断）时抛出错误，由 run() 以失败结束并提示原因。 */
  async function analyzeBatch(batch, doFaces, doScenes, faceConfidence, mode) {
    if (cancelling[mode]) return null;
    if (batch.length <= 1) {
      return Promise.all(batch.map(m => analyzeOne(m, doFaces, doScenes, faceConfidence)));
    }
    const ids = batch.map(m => m.id);
    const byId = new Map(ids.map(id => [id, { id }]));

    if (doFaces) {
      const resp = await window.api.faceAnalyzeBatch(ids, faceConfidence);
      if (resp && resp.fatal) throw new Error(resp.error || 'AI 识别失败');
      if (cancelling[mode] || (resp && resp.error === 'aborted')) return null;
      if (resp && resp.ok && resp.data && Array.isArray(resp.data.results)) {
        for (const r of resp.data.results) {
          const slot = byId.get(r.id);
          if (!slot) continue;
          if (r.error) slot.error = r.error;
          else slot.faces = r.faces || [];
        }
      } else {
        log('face batch failed, falling back single:', resp && resp.error);
        for (const m of batch) {
          if (cancelling[mode]) return null;
          const slot = byId.get(m.id);
          const faces = await analyzeFaces(m.id, faceConfidence);
          if (faces === null) slot.error = '人脸识别失败';
          else slot.faces = faces;
        }
      }
    }

    if (doScenes) {
      if (cancelling[mode]) return null;
      const resp = await window.api.sceneAnalyzeBatch(ids);
      if (resp && resp.fatal) throw new Error(resp.error || 'AI 识别失败');
      if (cancelling[mode] || (resp && resp.error === 'aborted')) return null;
      if (resp && resp.ok && resp.data && Array.isArray(resp.data.results)) {
        for (const r of resp.data.results) {
          const slot = byId.get(r.id);
          if (!slot) continue;
          if (r.error) {
            slot.error = slot.error || r.error;
            slot.scenes = [];
          } else {
            slot.scenes = r.scenes || [];
            if (r.hasVector) slot.hasVector = true;
          }
        }
      } else {
        log('scene batch failed, falling back single:', resp && resp.error);
        for (const m of batch) {
          if (cancelling[mode]) return null;
          const sr = await analyzeScenes(m.id);
          const slot = byId.get(m.id);
          if (!sr) slot.error = slot.error || '场景识别失败';
          else {
            slot.scenes = sr.scenes;
            if (sr.hasVector) slot.hasVector = true;
          }
        }
      }
    }

    return ids.map(id => byId.get(id));
  }

  /**
   * Run AI analysis on a list of media items with concurrent GPU streaming & pipelined submit.
   * opts.mode: 'faces' | 'scenes'
   */
  async function run(mediaList, opts = {}) {
    const mode = opts.mode === 'scenes' ? 'scenes' : 'faces';
    cancelling[mode] = false;
    await window.api.aiSetBusy(true);
    try {
      await init(mode);
      const doFaces = opts.faces !== false;
      const doScenes = opts.scenes !== false;
      const total = mediaList.length;
      const baseline = opts.baseline || 0;
      const doneIdSet = opts.doneIds ? new Set(opts.doneIds) : null;
      const pending = doneIdSet ? mediaList.filter(m => !doneIdSet.has(m.id)) : mediaList;
      let done = baseline;
      let errored = 0;

      let cfg = await getDispatchConfig(doFaces, doScenes);
      let cursor = 0;
      let completedBatches = 0;
      let fatalError = null;
      let submitChain = Promise.resolve();
      let submitInFlight = 0;
      let pendingSubmit = [];

      const flushSubmitAsync = async (force = false) => {
        const threshold = Math.max(10, cfg.batchSize);
        if (!pendingSubmit.length || (!force && pendingSubmit.length < threshold)) return;
        const toSend = pendingSubmit;
        pendingSubmit = [];
        // 背压保护：最多允许 2 个提交批次在途，防止万张连续识别时 IPC/落盘队列无限堆积导致卡死
        if (!force && submitInFlight >= 2) {
          await submitChain;
        }
        submitInFlight++;
        submitChain = submitChain.then(async () => {
          try { await window.api.aiSubmit(toSend, { cluster: false, faces: doFaces, scenes: doScenes }); }
          catch (e) { log('batch save failed:', e.message); }
          finally { submitInFlight = Math.max(0, submitInFlight - 1); }
        });
      };

      // 多并发流式泵：例如 8GB+ 独显起 2 条并发流持续喂饱主进程双 GPU 工作池
      const maxSlots = Math.max(1, cfg.concurrency || 1);
      const pump = async (slotIdx) => {
        while (!cancelling[mode]) {
          // 若运行中用户从性能模式(2 并发)切到平衡/省电(1 并发)，多余槽位自动休眠让出显卡
          if (slotIdx >= (cfg.concurrency || 1)) {
            if (cursor >= pending.length) break;
            await new Promise(r => setTimeout(r, 250));
            continue;
          }
          if (cursor >= pending.length) break;
          const sz = Math.max(1, cfg.batchSize || 1);
          const batch = pending.slice(cursor, cursor + sz);
          cursor += batch.length;
          if (!batch.length) break;

          let results;
          try {
            results = await analyzeBatch(batch, doFaces, doScenes, opts.faceConfidence, mode);
          } catch (e) {
            // 致命错误（主进程熔断：识别环境整体异常）：停止全部队列，已识别完成的部分照常落盘，
            // 随后以失败结束并提示原因——绝不静默“完成”。
            fatalError = fatalError || e;
            log('fatal error, stopping run:', e.message);
            cancelling[mode] = true;
            break;
          }
          if (!results || cancelling[mode]) break;

          for (const r of results) {
            if (r.error) errored++;
            pendingSubmit.push(r);
          }
          done += results.length;
          completedBatches++;
          await flushSubmitAsync(false);
          if (opts.onProgress) opts.onProgress(done, total);

          // 定期同步性能模式变化（实时调整批大小与并发流数）
          if (completedBatches % 2 === 0) {
            getDispatchConfig(doFaces, doScenes).then(next => { if (next) cfg = next; }).catch(() => {});
          }

          // GPU 批量模式零休眠直推下一批（仅在 CPU 单张模式或前台低负载时微让事件循环）
          if (!cfg.isGpu) {
            await new Promise(r => setTimeout(r, (typeof document !== 'undefined' && document.hidden) ? 0 : 16));
          } else if (typeof document !== 'undefined' && !document.hidden) {
            await new Promise(r => setTimeout(r, 0));
          }
        }
      };

      await Promise.all(Array.from({ length: maxSlots }, (_, idx) => pump(idx)));
      flushSubmitAsync(true);
      await submitChain;
      if (fatalError) throw fatalError;

      // 识别结束或已取消：先立即销毁本任务 GPU 工作进程池，瞬间释放全部显存（聚类在独立 util 进程执行，互不干扰）
      if (window.api && typeof window.api.aiReleaseGpu === 'function') {
        await window.api.aiReleaseGpu(mode).catch(() => {});
      }

      let summary = null;
      const newlyDone = done - baseline;
      if (newlyDone && doFaces) {
        const r = await window.api.aiSubmit([], {
          cluster: true,
          threshold: opts.threshold,
          minPhotos: opts.minPhotos,
          ...(opts.cluster || {})
        });
        if (r && r.ok) summary = r.data;
      }
      return { processed: newlyDone, doneTotal: done, errored, summary, cancelled: cancelling[mode], doFaces, doScenes };
    } finally {
      // 兜底再次确保显存释放（幂等操作，即使异常退出也绝不残留显存占用）
      try {
        if (window.api && typeof window.api.aiReleaseGpu === 'function') {
          await window.api.aiReleaseGpu(mode);
        }
      } catch (e) {}
      await window.api.aiSetBusy(false);
    }
  }

  /** 只取消指定类型的任务，并立刻释放该任务的 GPU 显存，不影响另一类型（faces / scenes）。 */
  function cancel(mode) {
    const m = mode === 'scenes' ? 'scenes' : 'faces';
    cancelling[m] = true;
    if (window.api && typeof window.api.aiReleaseGpu === 'function') {
      window.api.aiReleaseGpu(m).catch(() => {});
    }
  }

  return { init, run, analyzeOne, cancel, get ready() { return readyMap.faces || readyMap.scenes; } };
})();
