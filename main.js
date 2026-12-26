'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, protocol, Menu, nativeImage, nativeTheme, Tray, powerSaveBlocker } = require('electron');

// 统一记录全部 ipcMain.handle 处理器，供网页模式 /api/rpc/:channel 透明复用
const _ipcHandlers = new Map();
const _origIpcHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => {
  _ipcHandlers.set(channel, listener);
  return _origIpcHandle(channel, listener);
};

// 2026-12-03 后台保活：禁用 Chromium 对被遮挡/最小化/托盘隐藏窗口的定时器节流与渲染进程降级，
// 确保相册切到后台或最小化到托盘后，AI 人脸/场景识别依然保持全速活跃。
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

// 2026-12-10 视频硬件解码（AMD VCN / Intel QSV / NVIDIA NVDEC）与 HDR/SDR 色彩管理：
// 启用 Chromium 原生 D3D11VideoDecoder + PlatformHEVCDecoderSupport，保留全部官方显卡驱动兼容补丁；
// 支持 HDR 显示器原生直出 HDR，SDR 显示器由 Chromium Viz GPU 着色器零开销色调映射到 SDR。
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-accelerated-video-decode');
app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport,D3D11VideoDecoder');
const { fork, execFile } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Store = require('./lib/store');
// 2026-12-07 启动加速：非首屏必需的重模块全部按需延迟加载（尤其是 geo 的全国边界多边形索引、
// exifr、scanner、AIServer、VectorStore、scene-labels、cpu-limiter、gpu-accel），
// 避免在创建主窗口前做任何同步 require / JSON 解析 / 空间网格构建。
let _exifr = null;
const getExifr = () => (_exifr || (_exifr = require('exifr')));
let _scanner = null;
const getScanner = () => (_scanner || (_scanner = require('./lib/scanner')));
let _AIServer = null;
const getAIServer = () => (_AIServer || (_AIServer = require('./lib/ai-server')));
let _perfLimit = null;
const getPerfLimit = () => (_perfLimit || (_perfLimit = require('./lib/perf-limit')));
let _cpuLimiter = null;
const getCpuLimiter = () => (_cpuLimiter || (_cpuLimiter = require('./lib/cpu-limiter')));
let _gpuAccel = null;
const getGpuAccel = () => (_gpuAccel || (_gpuAccel = require('./lib/gpu-accel')));
let _VectorStoreClass = null;
const getVectorStoreClass = () => (_VectorStoreClass || (_VectorStoreClass = require('./lib/vector-store').VectorStore));
let _sceneLabels = null;
const getSceneLabels = () => (_sceneLabels || (_sceneLabels = require('./lib/scene-labels')));
let _geo = null;
const getGeo = () => (_geo || (_geo = require('./lib/geo')));
let _argon2id = null;
const getArgon2id = () => (_argon2id || (_argon2id = require('./lib/argon2id')));
let _totpQr = null;
const getTotpQr = () => (_totpQr || (_totpQr = require('./lib/totp-qr')));
let _webServerMod = null;
const getWebServerMod = () => (_webServerMod || (_webServerMod = require('./lib/web-server')));
let webServer = null;
// 无缝迁移历史版本用户数据目录（同盘原子移动，毫秒级完成，历史图库/缩略图/向量/设置零丢失）
(function migrateLegacyUserData() {
  try {
    const curDir = app.getPath('userData');
    if (fs.existsSync(path.join(curDir, 'photos-library.json'))) return;
    const legacyDir = path.join(app.getPath('appData'), Buffer.from('666e6f732d70686f746f73', 'hex').toString('utf8'));
    if (!fs.existsSync(path.join(legacyDir, 'photos-library.json'))) return;
    fs.mkdirSync(curDir, { recursive: true });
    const known = new Set(['photos-library.json', 'face-descriptors.json', 'face-summary.json', 'thumbs', 'previews', 'live-cache', 'avatars', 'logs']);
    for (const entry of fs.readdirSync(legacyDir)) {
      if (known.has(entry) || /^image-vectors\./i.test(entry)) {
        const src = path.join(legacyDir, entry);
        const dst = path.join(curDir, entry);
        if (!fs.existsSync(dst)) {
          try { fs.renameSync(src, dst); } catch (e) {}
        }
      }
    }
  } catch (e) {}
})();

// 2026-12-07 持久化日志：打包后没有控制台，主进程/渲染层/AI 工作进程的输出全部写入
// userData/logs/app.log（自动轮转），线上问题可直接取证。
const appLog = require('./lib/app-log');
appLog.install(path.join(app.getPath('userData'), 'logs'));

// 2026-12-03 性能优化：
// 绝不把 Electron 主进程设为 PRIORITY_HIGH（此前在主进程内跑满 16 线程 HIGH 优先级 ONNX 推理
// 会同时拖卡整台电脑和软件自身界面）。主进程与渲染进程保持默认正常优先级，全部高 CPU 的
// AI 推理与聚类迁入独立子进程 lib/ai-worker.js（运行在 PRIORITY_BELOW_NORMAL + 独立 CPU 限速），
// 确保高 CPU 占用下电脑与界面依然丝滑流畅。

// papp is for images/thumbnails; marking it as streaming makes Chromium retain
// every image buffer and blows up memory on large libraries. Video uses a
// separate streaming scheme (pappv) so range requests still work there.
protocol.registerSchemesAsPrivileged([
  { scheme: 'papp', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  { scheme: 'pappv', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }
]);

let win = null;
let tray = null;
const trayAiState = { faces: false, scenes: false };
let isQuitting = false;
let store = null;
let scanning = false;
let aiServer = null;
let aiBusy = false;
let aiBusyCount = 0; // 并发识别任务计数（人脸/场景可同时进行）
let aiPowerBlockerId = null; // AI 运行期间防止系统挂起/休眠本应用

/* ==================== 独立多实例 GPU 工作进程池 + 即时显存释放 ==================== */
/**
 * 工作进程错误分类（err.code）：
 *   ABORTED            —— 用户主动停止/任务结束/清除数据时销毁进程，在途任务随之终止（正常行为）
 *   WORKER_CRASHED     —— 工作进程意外退出（原生层崩溃、被系统结束等）
 *   WORKER_HANG        —— 工作进程长时间无响应（看门狗超时后被重启）
 *   WORKER_INIT_FAILED —— 工作进程初始化失败（模型加载/GPU 会话创建失败等）
 * 后三类属于“可恢复错误”：由 callWithRecovery() 自动重拉进程并重试，绝不让识别任务静默中断。
 *
 * 2026-12-07 修复“识别任务自行中断”：工作进程在任务途中崩溃时，旧实现把在途批次一律当作“已停止”
 * 返回 aborted，渲染层随即结束整个任务并提示“识别完成”——实际上只处理了一小部分照片。
 * （当时的直接诱因是 sharp 0.35.5 的缺陷：并发打开 2 个及以上不存在的文件会让进程静默崩溃，
 *   视频没有原图、回退链指向不存在的预览图时必然触发；sharp 已升级到 0.35.6 修复该缺陷。）
 */
const RETRIABLE_WORKER_ERRORS = new Set(['WORKER_CRASHED', 'WORKER_HANG', 'WORKER_INIT_FAILED', 'WORKER_LOST']);
function workerError(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}
function isRetriableWorkerError(err) {
  return !!(err && (RETRIABLE_WORKER_ERRORS.has(err.code) || /not connected/i.test(String(err.message))));
}

/** 带自动恢复的工作进程调用：可恢复错误时自动重拉工作进程并重试；仅用户主动停止（ABORTED）才向上抛出。 */
async function callWithRecovery(pool, op, args, desiredCount, maxAttempts = 4) {
  const gen0 = pool.gen;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await pool.call(op, args, desiredCount);
      if (attempt > 1) pool.recovered++;
      pool.batchStreak = 0;
      return res;
    } catch (err) {
      lastErr = err;
      // 重试等待期间用户点了停止（releaseAll 使代次变化）→ 按“已停止”处理
      if ((err && err.code === 'ABORTED') || pool.gen !== gen0) throw workerError('ABORTED', 'AI 任务已停止');
      if (!isRetriableWorkerError(err)) throw err;
      console.warn(`[ai-${pool.role}] ${op} 第 ${attempt} 次尝试失败，自动恢复重试：${err && err.message}`);
      if (attempt < maxAttempts) await new Promise(r => setTimeout(r, 300 * attempt));
    }
  }
  pool.batchStreak = (pool.batchStreak || 0) + 1;
  throw lastErr;
}
let mainVectorStore = null;
function getVectorStore() {
  if (!mainVectorStore && store) {
    const VectorStore = getVectorStoreClass();
    mainVectorStore = new VectorStore(store.userData);
    mainVectorStore.setAiBusy(aiBusy);
  }
  return mainVectorStore;
}

class GpuWorkerPool {
  constructor(role, opts = {}) {
    this.role = role;
    this.idleMs = opts.idleMs || 0;
    this.entries = []; // [{ child, initPromise, pending: Map, busyCount, seq, dead }]
    this.idleTimer = null;
    this.gen = 0;                      // releaseAll 代次：区分“用户停止/任务结束”与“工作进程意外崩溃”
    this.recovered = 0;                // 本次运行中自动恢复（重试成功）的次数
    this.batchStreak = 0;              // 连续耗尽重试的调用次数（熔断用）
    // 看门狗：工作进程初始化/单次调用超过时限仍未返回即视为卡死，重启进程并按可恢复错误重试，
    // 避免某个进程卡死后整个识别任务永远停在某个进度（此前没有任何超时保护）。
    // 环境变量 FNO_AI_INIT_TIMEOUT_MS / FNO_AI_CALL_TIMEOUT_MS 仅供自动化测试缩短时限。
    const envMs = (name, dflt) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : dflt; };
    this.initTimeoutMs = opts.initTimeoutMs || envMs('FNO_AI_INIT_TIMEOUT_MS', 3 * 60 * 1000);
    this.callTimeoutMs = opts.callTimeoutMs || envMs('FNO_AI_CALL_TIMEOUT_MS', 90 * 1000);
  }

  pids() {
    return this.entries.filter(e => e.child && e.child.pid && !e.dead).map(e => e.child.pid);
  }

  hasAlive() {
    return this.entries.some(e => e.child && e.child.connected && !e.dead);
  }

  _clearIdleTimer() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  _touchIdleTimer() {
    if (!this.idleMs) return;
    this._clearIdleTimer();
    if (this.entries.some(e => e.busyCount > 0)) return;
    this.idleTimer = setTimeout(() => {
      if (!this.entries.some(e => e.busyCount > 0)) {
        this.releaseAll('idle-timeout').catch(() => {});
      }
    }, this.idleMs);
  }

  _spawnOne() {
    const workerPath = path.join(__dirname, 'lib', 'ai-worker.js');
    const uvThreads = String(Math.min(16, Math.max(8, os.cpus().length || 8)));
    const child = fork(workerPath, [], {
      env: Object.assign({}, process.env, {
        ELECTRON_RUN_AS_NODE: '1',
        UV_THREADPOOL_SIZE: uvThreads
      }),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true
    });
    const entry = { child, initPromise: null, pending: new Map(), busyCount: 0, seq: 0, dead: false };
    this.entries.push(entry);

    if (child.stdout) child.stdout.on('data', d => console.log(`[ai-${this.role}#${child.pid}]`, String(d).trimEnd()));
    if (child.stderr) child.stderr.on('data', d => console.error(`[ai-${this.role}#${child.pid}]`, String(d).trimEnd()));

    child.on('message', msg => {
      if (!msg || typeof msg.id === 'undefined') return;
      const job = entry.pending.get(msg.id);
      if (!job) return;
      entry.pending.delete(msg.id);
      if (msg.ok) job.resolve(msg.data);
      else job.reject(new Error(msg.error || 'AI worker error'));
    });

    const onDead = (reason) => {
      if (entry.dead) return; // _killEntry 主动销毁的在途任务已按 ABORTED 结算
      entry.dead = true;
      if (_cpuLimiter) _cpuLimiter.forgetPid(child.pid);
      this.entries = this.entries.filter(x => x !== entry);
      const crash = workerError('WORKER_CRASHED', 'AI 工作进程异常退出（' + reason + '）', { exit: String(reason) });
      const inflight = entry.pending.size;
      for (const [id, job] of entry.pending) {
        entry.pending.delete(id);
        job.reject(crash);
      }
      if (inflight) console.error(`[ai-${this.role}] 工作进程异常退出 pid=${child.pid} ${reason}，${inflight} 个在途任务将自动重试`);
    };
    child.on('exit', (code, sig) => onDead(`code=${code} sig=${sig || ''}`));
    child.on('error', err => onDead(err.message));

    const p = aiPaths();
    const perfLimit = getPerfLimit();
    const cpuLimiter = getCpuLimiter();
    const mode = (store && store.data && store.data.settings && store.data.settings.perfMode) || perfLimit.getMode() || 'performance';
    entry.initPromise = this._rawCall(entry, 'init', {
      role: this.role,
      modelsDir: p.models,
      userData: store ? store.userData : app.getPath('userData'),
      perfMode: mode
    }, this.initTimeoutMs, 'init-timeout').then(info => {
      const pids = getAllAppPids();
      cpuLimiter.applyAsync(perfLimit.getMode(), pids).then(cap => {
        if (cap && cap.skipped) cpuLimiter.disableEcoQosAsync(pids).catch(() => {});
      }).catch(() => {});
      console.log(`[ai-${this.role}] 就绪 pid=${child.pid} gpu=${info && info.gpu && info.gpu.adapterName || 'CPU'}`);
      return entry;
    });
    // init 失败（模型缺失/GPU 异常/无响应）时销毁实例并从池移除；调用方会按可恢复错误自动重拉重试，
    // 此前 initPromise 永久 rejected 且实例残留，之后每次调用都复用该坏实例，AI 功能彻底死掉只能重启软件。
    entry.initPromise.catch(err => {
      console.error(`[ai-${this.role}] 工作进程初始化失败，已销毁（下次调用将自动重建）:`, err && err.message || err);
      const i = this.entries.indexOf(entry);
      if (i >= 0) this.entries.splice(i, 1);
      this._killEntry(entry, 'init-failed').catch(() => {});
    });
    return entry;
  }

  /** 向工作进程发送一条指令并等待结果；timeoutMs > 0 时启动看门狗，超时即重启该进程并按可恢复错误拒绝。 */
  _rawCall(entry, op, args, timeoutMs = 0, hangReason = 'hang') {
    return new Promise((resolve, reject) => {
      if (!entry || entry.dead || !entry.child || !entry.child.connected) {
        return reject(workerError('WORKER_LOST', 'AI worker not connected'));
      }
      const id = ++entry.seq;
      let timer = null;
      const job = {
        resolve: v => { if (timer) clearTimeout(timer); resolve(v); },
        reject: e => { if (timer) clearTimeout(timer); reject(e); }
      };
      entry.pending.set(id, job);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          entry.pending.delete(id);
          console.error(`[ai-${this.role}] 工作进程无响应（${op} 超过 ${Math.round(timeoutMs / 1000)} 秒），pid=${entry.child && entry.child.pid} 正在重启`);
          job.reject(workerError('WORKER_HANG', `AI 工作进程无响应（${op}），已自动重启`));
          this._killEntry(entry, hangReason).catch(() => {});
        }, timeoutMs);
        if (timer.unref) timer.unref();
      }
      try {
        entry.child.send({ id, op, args });
      } catch (e) {
        entry.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(e);
      }
    });
  }

  async call(op, args, desiredCount = 1) {
    this._clearIdleTimer();
    const target = Math.max(1, desiredCount || 1);
    // 清理已死亡实例
    this.entries = this.entries.filter(e => !e.dead && e.child && e.child.connected);
    // 若当前已有空闲实例先复用，否则扩容至目标并发数（例如 8GB+ 独显开 2 个 GPU 进程吃满双队列）
    let picked = null;
    if (this.entries.length < target) {
      const idle = this.entries.find(e => e.busyCount === 0 && !e.retiring);
      picked = idle || this._spawnOne();
    } else {
      // retiring（待退休）实例只在全部忙碌时才被选中，优先把任务派给常驻实例
      const weight = e => (e.retiring ? 1e6 : 0) + e.busyCount;
      picked = this.entries.reduce((best, cur) => (weight(cur) < weight(best) ? cur : best), this.entries[0]);
    }
    picked.busyCount++;
    try {
      await picked.initPromise;
      return await this._rawCall(picked, op, args, this.callTimeoutMs);
    } finally {
      picked.busyCount = Math.max(0, picked.busyCount - 1);
      // 退休实例任务全部结束后立即销毁，释放显存/内存
      if (picked.retiring && picked.busyCount === 0 && !picked.dead) {
        const i = this.entries.indexOf(picked);
        if (i >= 0) this.entries.splice(i, 1);
        this._killEntry(picked, 'trim-done').catch(() => {});
      }
      this._touchIdleTimer();
    }
  }

  async broadcast(op, args) {
    const alive = this.entries.filter(e => !e.dead && e.child && e.child.connected);
    await Promise.all(alive.map(async e => {
      try { await e.initPromise; await this._rawCall(e, op, args); } catch (err) {}
    }));
  }

  /** 缩容多余工作进程（例如从性能模式 2 进程切到平衡/省电 1 进程时立即释放一半显存）。
   *  2026-12-06 修复：此前全部忙碌时会直接杀死最后一个忙碌进程、在途识别任务被中断报错；
   *  现在忙碌实例仅标记 retiring，任务结束后再销毁，绝不中断识别。 */
  async trimTo(maxCount) {
    const keep = Math.max(0, maxCount || 0);
    while (this.entries.length > keep) {
      // 优先销毁空闲进程
      let idx = this.entries.findIndex(e => e.busyCount === 0);
      if (idx < 0) {
        // 全部在忙：超出配额的实例标记退休，待其自然完成后由 call() 的 finally 销毁
        for (let i = keep; i < this.entries.length; i++) this.entries[i].retiring = true;
        break;
      }
      const [removed] = this.entries.splice(idx, 1);
      await this._killEntry(removed, 'trim');
    }
  }

  async _killEntry(entry, reason = 'release') {
    if (!entry) return;
    entry.dead = true;
    const child = entry.child;
    if (child && child.pid && _cpuLimiter) _cpuLimiter.forgetPid(child.pid);
    // 看门狗超时/初始化失败属于可恢复错误（同进程上其他在途任务也必须重试而不是被当作“已停止”）；
    // 其余原因（用户停止、任务结束、清除数据、退出）才是正常中止。
    const recoverable = reason === 'hang' || reason === 'init-timeout' || reason === 'init-failed';
    const err = recoverable
      ? workerError('WORKER_HANG', 'AI 工作进程已重启（' + reason + '）')
      : workerError('ABORTED', 'AI 任务已停止（' + reason + '）');
    for (const [id, job] of entry.pending) {
      entry.pending.delete(id);
      job.reject(err);
    }
    if (!child) return;
    // 先尝试快速释放 ONNX 会话（最多等 150ms），随后直接终止进程让 Windows/D3D12 100% 瞬间回收全部显存
    try {
      if (child.connected) {
        await Promise.race([
          new Promise(res => {
            const rid = ++entry.seq;
            entry.pending.set(rid, { resolve: res, reject: res });
            try { child.send({ id: rid, op: 'release', args: {} }); } catch (e) { res(); }
          }),
          new Promise(res => setTimeout(res, 150))
        ]);
      }
    } catch (e) {}
    try { if (child.connected) child.disconnect(); } catch (e) {}
    try { child.kill('SIGKILL'); } catch (e) { try { child.kill(); } catch (e2) {} }
  }

  /** 彻底销毁本池所有 GPU 工作进程，确保 D3D12 显存 100% 即时归零。 */
  async releaseAll(reason = 'stop') {
    this._clearIdleTimer();
    this.gen++; // 标记“这是主动销毁”：此后在途/重试中的任务按“已停止”结算，不再自动恢复
    const list = this.entries.splice(0, this.entries.length);
    if (!list.length) return false;
    await Promise.all(list.map(e => this._killEntry(e, reason)));
    console.log(`[ai-${this.role}] 已销毁 ${list.length} 个工作进程并彻底释放显存（${reason}）`);
    return true;
  }
}

const facePool = new GpuWorkerPool('face');
const scenePool = new GpuWorkerPool('scene');
const utilPool = new GpuWorkerPool('util', { idleMs: 30000, callTimeoutMs: 30 * 60 * 1000 }); // 文本搜索/聚类空闲 30s 自动释放显存

/** 收集整个相册软件的全部进程 PID（主进程 + 渲染/GPU/工具进程 + 全部 AI 工作子进程）。 */
function getAllAppPids() {
  const pids = new Set([process.pid]);
  try {
    for (const m of app.getAppMetrics()) {
      if (m && m.pid) pids.add(m.pid);
    }
  } catch (e) {}
  for (const pid of [...facePool.pids(), ...scenePool.pids(), ...utilPool.pids()]) pids.add(pid);
  return [...pids];
}

/** 对整个相册软件实时应用性能模式（全进程树 CPU 硬上限 + 全部 GPU 工作进程批大小/并发数/节流）。 */
async function applyAppPerfMode(mode) {
  const perfLimit = getPerfLimit();
  const gpuAccel = getGpuAccel();
  const cpuLimiter = getCpuLimiter();
  perfLimit.setMode(mode);
  const gpu = await gpuAccel.detectGpuAsync().catch(() => gpuAccel.getGpuInfo());
  const prof = gpuAccel.getBatchProfile(mode, gpu);
  const tasks = [
    facePool.broadcast('setPerfMode', { mode }),
    scenePool.broadcast('setPerfMode', { mode }),
    utilPool.broadcast('setPerfMode', { mode }),
    facePool.trimTo(prof.faceWorkers || 1),
    scenePool.trimTo(prof.sceneWorkers || 1)
  ];
  tasks.push(
    cpuLimiter.applyAsync(mode, getAllAppPids()).then(cap => {
      if (cap && !cap.skipped) console.log('[cpu-limit] 整机应用性能档位:', mode, JSON.stringify(cap));
      return cap;
    }).catch(() => null)
  );
  const results = await Promise.all(tasks);
  return results[results.length - 1];
}

function workerCall(op, args) {
  return utilPool.call(op, args, 1);
}

function shutdownAiWorker() {
  try { if (mainVectorStore) mainVectorStore.saveSync(); } catch (e) {}
  facePool.releaseAll('quit').catch(() => {});
  scenePool.releaseAll('quit').catch(() => {});
  utilPool.releaseAll('quit').catch(() => {});
  try { if (_cpuLimiter) _cpuLimiter.dispose(); } catch (e) {}
}

/** 将 AI 工作进程产出的聚类结果写回 store（支持合照多人物 aiPeople）。 */
function applyClusterResult(clustered) {
  if (!store.data.people) store.data.people = [];
  for (const m of Object.values(store.data.media)) {
    if (m.aiPerson) delete m.aiPerson;
    if (m.aiPeople) delete m.aiPeople;
  }
  const manual = store.data.people.filter(p => !p.aiGenerated);
  const aiPeople = Array.isArray(clustered && clustered.people) ? clustered.people : [];
  store.data.people = manual.concat(aiPeople);
  const mediaLinks = (clustered && clustered.mediaLinks) || {};
  for (const [pid, personIds] of Object.entries(mediaLinks)) {
    const m = store.data.media[pid];
    if (!m || !Array.isArray(personIds) || !personIds.length) continue;
    m.aiPerson = personIds[0];
    m.aiPeople = personIds;
  }
  const photoCount = p => (p && Array.isArray(p.photos) ? p.photos.length : 0);
  store.data.people.sort((a, b) =>
    photoCount(b) - photoCount(a) ||
    String(a.name || '').localeCompare(String(b.name || ''), 'zh'));
  if (!store.data.ai) store.data.ai = { model: 'arcface512', facesCount: 0, scenes: {}, lastRun: null };
  store.data.ai.lastRun = new Date().toISOString();
  clearAvatarCache();
}

async function clusterInWorker(threshold, minPhotos) {
  await store.flushFacesAsync();
  const res = await workerCall('ai:cluster', {
    facesPath: store.facesFile,
    threshold,
    minPhotos
  });
  applyClusterResult(res);
  return { facesFound: res.facesFound || 0, peopleCount: res.peopleCount || 0, elapsed: res.elapsed || 0 };
}

/** Resolve model & vendor directories for both dev and packaged runs. */
function aiPaths() {
  const packaged = app.isPackaged;
  const models = packaged
    ? path.join(process.resourcesPath, 'models')
    : path.join(__dirname, 'assets', 'models');
  // renderer/vendor is asarUnpack'ed, so in packaged mode it lives under app.asar.unpacked
  const vendor = packaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'renderer', 'vendor')
    : path.join(__dirname, 'renderer', 'vendor');
  return { models, vendor };
}

const APP_ICON = path.join(__dirname, 'build', 'icons', 'icon.png');
const APP_ICON_ICO = path.join(__dirname, 'build', 'icons', 'icon.ico');

function showMainWindow() {
  if (!win || win.isDestroyed()) {
    createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
}

function buildTrayMenu() {
  const s = (store && store.data && store.data.settings) ? store.data.settings : {};
  const theme = normalizeThemeMode(s.theme);
  return Menu.buildFromTemplate([
    { label: '显示主界面', click: () => showMainWindow() },
    { type: 'separator' },
    {
      label: '开机自启动',
      type: 'checkbox',
      checked: !!s.autoLaunch,
      click: (item) => { handleTrayStartupToggle('autoLaunch', !!item.checked); }
    },
    {
      label: '启动最小化',
      type: 'checkbox',
      checked: !!s.startMinimized,
      click: (item) => { handleTrayStartupToggle('startMinimized', !!item.checked); }
    },
    {
      label: '网页模式',
      type: 'checkbox',
      checked: !!s.webEnabled,
      click: (item) => { handleTrayWebToggle(!!item.checked); }
    },
    {
      label: '外观主题',
      submenu: [
        { label: '亮白', type: 'radio', checked: theme === 'light', click: () => handleTrayThemeChange('light') },
        { label: '黑暗', type: 'radio', checked: theme === 'dark', click: () => handleTrayThemeChange('dark') },
        { label: '跟随系统', type: 'radio', checked: theme === 'system', click: () => handleTrayThemeChange('system') }
      ]
    },
    { type: 'separator' },
    {
      label: '人脸识别',
      type: 'checkbox',
      checked: !!trayAiState.faces,
      click: (item) => { handleTrayAiToggle('faces', !!item.checked); }
    },
    {
      label: '场景识别',
      type: 'checkbox',
      checked: !!trayAiState.scenes,
      click: (item) => { handleTrayAiToggle('scenes', !!item.checked); }
    },
    { type: 'separator' },
    { label: '退出', click: () => { isQuitting = true; app.quit(); } }
  ]);
}

function updateTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  try {
    tray.setContextMenu(buildTrayMenu());
  } catch (e) {
    console.warn('[tray] updateTrayMenu failed:', e && e.message);
  }
}

async function handleTrayStartupToggle(key, val) {
  try {
    await store.ready;
    const next = !!val;
    store.data.settings[key] = next;
    store.syncSettingsYaml();
    store.save();
    applyStartupSettings(store.data.settings);
    updateTrayMenu();
    if (win && !win.isDestroyed()) {
      try { win.webContents.send('tray:settingsSync', { [key]: next }); } catch (e) {}
    }
  } catch (e) {
    console.warn('[tray] startup toggle failed:', e && e.message);
    updateTrayMenu();
  }
}

async function handleTrayThemeChange(mode) {
  try {
    await store.ready;
    const m = normalizeThemeMode(mode);
    store.data.settings.theme = m;
    store.syncSettingsYaml();
    store.save();
    applyNativeTheme(m);
    updateTrayMenu();
  } catch (e) {
    console.warn('[tray] theme change failed:', e && e.message);
    updateTrayMenu();
  }
}

async function handleTrayWebToggle(want) {
  try {
    const res = await setWebModeEnabled(!!want);
    updateTrayMenu();
    if (!res.ok) {
      showMainWindow();
      if (win && !win.isDestroyed()) {
        try {
          win.webContents.send('tray:webSync', {
            ok: false,
            enabled: !!(store && store.data && store.data.settings && store.data.settings.webEnabled),
            error: res.error,
            openSettings: true
          });
        } catch (e) {}
      }
      return;
    }
    if (win && !win.isDestroyed()) {
      try { win.webContents.send('tray:webSync', { ok: true, enabled: !!want, status: res.data }); } catch (e) {}
    }
  } catch (e) {
    console.warn('[tray] web toggle failed:', e && e.message);
    updateTrayMenu();
  }
}

function handleTrayAiToggle(mode, want) {
  if (mode !== 'faces' && mode !== 'scenes') return;
  if (!win || win.isDestroyed()) createWindow();
  const sendToggle = () => {
    if (win && !win.isDestroyed()) {
      try { win.webContents.send('tray:toggleAi', { mode, want: !!want }); } catch (e) {}
    }
  };
  if (win && !win.isDestroyed() && win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', sendToggle);
  } else {
    sendToggle();
  }
  updateTrayMenu();
}

function createTray() {
  if (tray && !tray.isDestroyed()) return tray;
  const iconPath = fs.existsSync(APP_ICON) ? APP_ICON : APP_ICON_ICO;
  let trayIcon = nativeImage.createFromPath(iconPath);
  if (trayIcon.isEmpty() && fs.existsSync(APP_ICON_ICO)) {
    trayIcon = nativeImage.createFromPath(APP_ICON_ICO);
  }
  tray = new Tray(trayIcon);
  tray.setToolTip('相册');
  updateTrayMenu();
  tray.on('click', () => showMainWindow());
  tray.on('double-click', () => showMainWindow());
  return tray;
}

function normalizeThemeMode(mode) {
  return (mode === 'dark' || mode === 'system' || mode === 'light') ? mode : 'light';
}
function applyNativeTheme(mode) {
  const m = normalizeThemeMode(mode);
  try { nativeTheme.themeSource = m; } catch (e) {}
  const dark = !!nativeTheme.shouldUseDarkColors;
  if (win && !win.isDestroyed()) {
    try { win.setBackgroundColor(dark ? '#000000' : '#ffffff'); } catch (e) {}
    try { win.webContents.send('theme:changed', { mode: m, dark }); } catch (e) {}
  }
  return { mode: m, dark };
}
nativeTheme.on('updated', () => {
  const mode = normalizeThemeMode(store && store.data && store.data.settings && store.data.settings.theme);
  const dark = !!nativeTheme.shouldUseDarkColors;
  if (win && !win.isDestroyed()) {
    try { win.setBackgroundColor(dark ? '#000000' : '#ffffff'); } catch (e) {}
    try { win.webContents.send('theme:changed', { mode, dark }); } catch (e) {}
  }
});

function applyStartupSettings(settings) {
  if (!app.isPackaged) return;
  try {
    const openAtLogin = !!(settings && settings.autoLaunch);
    const startMinimized = !!(settings && settings.startMinimized);
    app.setLoginItemSettings({
      openAtLogin,
      path: process.execPath,
      args: (openAtLogin && startMinimized) ? ['--minimized'] : []
    });
  } catch (e) {
    console.warn('[boot] applyStartupSettings failed:', e && e.message);
  }
}

function createWindow() {
  const icon = fs.existsSync(APP_ICON) ? APP_ICON : undefined;
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 980, minHeight: 620,
    title: '相册',
    icon,
    frame: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#000000' : '#ffffff',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
      spellcheck: false,
      backgroundThrottling: false // 窗口切到后台/最小化/托盘隐藏时禁止节流，保持 AI 调度满速活跃
    }
  });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // 转发桌面端渲染事件到网页模式 SSE 订阅者（不含 theme:changed，确保桌面端与网页端主题严格独立）
  const WEB_SSE_EVENTS = new Set(['scan:progress', 'thumb:ready', 'live:updated', 'ai:dataUpdated']);
  const origWebSend = win.webContents.send.bind(win.webContents);
  win.webContents.send = (channel, ...args) => {
    if (webServer && WEB_SSE_EVENTS.has(channel)) {
      try { webServer.broadcast(channel, args.length <= 1 ? args[0] : args); } catch (e) {}
    }
    return origWebSend(channel, ...args);
  };
  win.webContents.on('console-message', (e, level, message, line, sourceId) => {
    // 渲染层的报错与 AI / 启动性能日志转发到主进程控制台，并随主进程日志落盘
    if (level >= 2 || /error|fail|uncaught/i.test(message) || /^\[(AI|boot)\]/.test(message)) {
      console.log('[renderer]', level, message, sourceId + ':' + line);
    }
  });
  win.webContents.on('did-fail-load', (e, code, desc, url) => console.error('[renderer] load failed', code, desc, url));
  win.webContents.on('render-process-gone', (e, details) => console.error('[renderer] process gone', details.reason, details.exitCode));
  win.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      createTray();
      win.hide();
    }
  });
  win.on('closed', () => { win = null; });

  // external links -> system browser; lock main window against arbitrary navigation
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(String(url || ''));
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') shell.openExternal(parsed.href);
    } catch (e) {}
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    const allowed = 'file://' + path.join(__dirname, 'renderer', 'index.html').replace(/\\/g, '/').toLowerCase();
    const normUrl = String(url || '').replace(/^file:\/\/\//i, 'file://').replace(/\\/g, '/').toLowerCase();
    if (!normUrl.startsWith(allowed)) e.preventDefault();
  });
}

/** Register custom protocol to safely serve thumbnails and original media files. */
/* 缩略图文件解析：新缩略图为 <id>.jpg，历史缩略图为 <id>.png（后台会逐步转成 jpg）。
 * 协议层按 id 自动选择：优先 jpg，其次 png。只缓存「已存在」的结果，所以新生成的缩略图
 * 无需失效缓存；png→jpg 替换时由迁移逻辑主动删除对应缓存项。 */
const _thumbFileCache = new Map(); // id -> absolute path
let _thumbIndexWarmed = false;
/** 2026-12-07 启动加速：异步一次遍历缩略图目录文件名（~4ms），把全库缩略图路径预热进内存 Map，
 *  彻底消除首屏渲染上百张缩略图时的同步 fs.existsSync 磁盘抖动。 */
function warmThumbIndexAsync() {
  if (!store || !store.thumbPath) return;
  const dir = store.thumbPath;
  fs.promises.readdir(dir).then(names => {
    for (let i = 0; i < names.length; i++) {
      const n = names[i];
      if (n.length !== 20) continue; // 16 hex + '.jpg' / '.png'
      const dot = n.charCodeAt(16);
      if (dot !== 46) continue;
      const id = n.slice(0, 16);
      const ext = n.slice(17);
      if (ext === 'jpg') {
        _thumbFileCache.set(id, path.join(dir, n));
      } else if (ext === 'png' && !_thumbFileCache.has(id)) {
        _thumbFileCache.set(id, path.join(dir, n));
      }
    }
    _thumbIndexWarmed = true;
  }).catch(() => {});
}
function thumbFileFor(id) {
  let f = _thumbFileCache.get(id);
  if (f) return f;
  const jpg = path.join(store.thumbPath, id + '.jpg');
  const png = path.join(store.thumbPath, id + '.png');
  f = null;
  try { if (fs.existsSync(jpg)) f = jpg; else if (fs.existsSync(png)) f = png; } catch (e) {}
  if (f) _thumbFileCache.set(id, f);
  return f;
}
function thumbExists(id) { return !!thumbFileFor(id); }
function forgetThumb(id) { _thumbFileCache.delete(id); }

/* 人物封面头像裁剪缓存：根据人脸识别模型产出的 box（合影中按质心余弦匹配该人物人脸），
 * 用 sharp 以人脸为中心居中裁剪 4:3 肖像并缓存至 userData/avatars/<personId>_<coverId>.jpg。 */
const _avatarCache = new Map();    // "<personId>_<coverId>" -> absolute path
const _avatarInflight = new Map(); // "<personId>_<coverId>" -> Promise<string|null>
let _avatarSharp = null;
function getAvatarSharp() {
  if (!_avatarSharp) {
    try {
      _avatarSharp = require('sharp');
      _avatarSharp.cache(false);
      _avatarSharp.concurrency(2);
    } catch (e) { _avatarSharp = null; }
  }
  return _avatarSharp;
}
function avatarDirPath() { return path.join(store.userData, 'avatars'); }
function clearAvatarCache() {
  _avatarCache.clear();
  try {
    const dir = avatarDirPath();
    if (fs.existsSync(dir)) {
      for (const n of fs.readdirSync(dir)) {
        try { fs.unlinkSync(path.join(dir, n)); } catch (e) {}
      }
    }
  } catch (e) {}
}
function cosineSim(a, b) {
  if (!a || !b || !a.length || a.length !== b.length) return -1;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  const d = Math.sqrt(na * nb);
  return d > 1e-8 ? dot / d : -1;
}
async function ensurePersonAvatar(personId, coverId) {
  const key = `${personId}_${coverId}`;
  const cached = _avatarCache.get(key);
  if (cached) return cached;
  const dir = avatarDirPath();
  const out = path.join(dir, key + '.jpg');
  try {
    if (fs.existsSync(out) && fs.statSync(out).size > 0) {
      _avatarCache.set(key, out);
      return out;
    }
  } catch (e) {}
  if (_avatarInflight.has(key)) return _avatarInflight.get(key);
  const job = (async () => {
    try {
      await store.ready;
      const sharp = getAvatarSharp();
      if (!sharp) return thumbFileFor(coverId);
      const person = (store.data.people || []).find(p => p.id === personId);
      const m = store.data.media && store.data.media[coverId];
      if (!person || !m) return thumbFileFor(coverId);
      const facesMap = store.loadFaces();
      const faces = facesMap && Array.isArray(facesMap[coverId]) ? facesMap[coverId] : [];
      const validFaces = faces.filter(f => f && f.box && f.box.width > 2 && f.box.height > 2);
      if (!validFaces.length) return thumbFileFor(coverId);

      // 若封面是多人合照，优先按人物质心向量匹配出属于该人物的人脸框
      let picked = validFaces[0];
      const centroid = (person.centroidV2 && person.centroidV2.length) ? person.centroidV2
        : ((person.centroid && person.centroid.length) ? person.centroid : null);
      if (validFaces.length > 1 && centroid) {
        let bestSim = -2;
        for (const f of validFaces) {
          const sim = cosineSim(f.descriptor, centroid);
          if (sim > bestSim) { bestSim = sim; picked = f; }
        }
      } else if (validFaces.length > 1) {
        picked = validFaces.reduce((a, b) => ((b.box.width * b.box.height) > (a.box.width * a.box.height) ? b : a), validFaces[0]);
      }

      const box = picked.box;
      const isVid = isVideoLike(m);
      let src = null;
      if (!isVid && m.path && fs.existsSync(m.path)) src = m.path;
      else src = thumbFileFor(coverId);
      if (!src) return thumbFileFor(coverId);

      const meta = await sharp(src).metadata();
      const orient = Number(meta.orientation) || 1;
      let imgW = Number(meta.width) || 0, imgH = Number(meta.height) || 0;
      if (orient >= 5 && orient <= 8) { const t = imgW; imgW = imgH; imgH = t; }
      if (imgW < 16 || imgH < 16) return thumbFileFor(coverId);

      // 计算以人脸为中心的 4:3 居中肖像裁剪区域（上下留出头发与肩颈空间，人脸居中清晰）
      let bx = Number(box.x) || 0, by = Number(box.y) || 0;
      let bw = Number(box.width) || 0, bh = Number(box.height) || 0;
      // box 坐标按扫描记录的旋转后原图尺寸（refW×refH）存储；若当前解码图（如回退缩略图或尺寸有变）
      // 尺寸与 refW×refH 不同，则等比例换算到当前图坐标系，保证合影也能精准居中裁剪出目标人物！
      let refW = Number(m.width) || 0, refH = Number(m.height) || 0;
      const mOrient = Number(m.orientation) || 1;
      if (mOrient >= 5 && mOrient <= 8) { const t = refW; refW = refH; refH = t; }
      if (refW > 0 && refH > 0 && (Math.abs(refW - imgW) > 2 || Math.abs(refH - imgH) > 2)) {
        const rx = imgW / refW, ry = imgH / refH;
        bx *= rx; by *= ry; bw *= rx; bh *= ry;
      }
      if (bx >= imgW || by >= imgH || bw <= 2 || bh <= 2) return thumbFileFor(coverId);
      const cx = Math.max(0, Math.min(imgW, bx + bw / 2));
      const cy = Math.max(0, Math.min(imgH, by + bh / 2));
      let cropH = Math.max(bh * 1.68, bw * 1.38);
      let cropW = cropH * (4 / 3);
      const fitScale = Math.min(1, imgW / cropW, imgH / cropH);
      cropW = Math.max(16, Math.min(imgW, Math.round(cropW * fitScale)));
      cropH = Math.max(16, Math.min(imgH, Math.round(cropH * fitScale)));
      const left = Math.max(0, Math.min(imgW - cropW, Math.round(cx - cropW / 2)));
      const top = Math.max(0, Math.min(imgH - cropH, Math.round(cy - cropH * 0.47)));

      await fs.promises.mkdir(dir, { recursive: true });
      const buf = await sharp(src)
        .rotate()
        .extract({ left, top, width: cropW, height: cropH })
        .resize(440, 330, { fit: 'cover' })
        .jpeg({ quality: 86, mozjpeg: true })
        .toBuffer();
      const tmp = out + '.tmp-' + process.pid;
      await fs.promises.writeFile(tmp, buf);
      await fs.promises.rename(tmp, out);
      _avatarCache.set(key, out);
      return out;
    } catch (e) {
      return thumbFileFor(coverId);
    } finally {
      _avatarInflight.delete(key);
    }
  })();
  _avatarInflight.set(key, job);
  return job;
}

const MEDIA_MIME_MAP = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.avif': 'image/avif',
  '.heic': 'image/heic', '.heif': 'image/heif', '.tif': 'image/tiff', '.tiff': 'image/tiff',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
  '.webm': 'video/webm', '.avi': 'video/x-msvideo', '.mkv': 'video/x-matroska'
};

/**
 * 统一文件访问安全边界（同时防护路径穿越、NTFS 符号链接/联接点逃逸、以及媒体库目录内非照片隐私文档读取）：
 *  1) 通过 realpath 解析符号链接与相对路径，校验真实路径位于已注册媒体库真实根目录内，或精确命中已索引媒体记录；
 *  2) 强制校验扩展名必须为受支持的图片或视频类型，杜绝读取目录内夹杂的 .txt/.docx/.key/.json 等私人文档。
 */
function isAllowedMediaFilePath(targetPath) {
  try {
    if (!targetPath || typeof targetPath !== 'string') return null;
    if (!fs.existsSync(targetPath)) return null;
    const realTarget = fs.realpathSync(targetPath);
    const st = fs.statSync(realTarget);
    if (!st.isFile()) return null;
    const scanner = getScanner();
    if (!scanner.isMedia(realTarget)) return null;
    const normReal = realTarget.replace(/\\/g, '/').toLowerCase();
    const inLib = (store && store.data && store.data.libraries || []).some(l => {
      if (!l || !l.path) return false;
      try {
        const realRoot = fs.realpathSync(l.path).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        return normReal === realRoot || normReal.startsWith(realRoot + '/');
      } catch (e) { return false; }
    });
    if (inLib) return realTarget;
    const rec = store && store.data && store.data.media && store.data.media[scanner.idFor(path.normalize(targetPath))];
    if (rec && rec.path) {
      try {
        if (fs.realpathSync(rec.path).replace(/\\/g, '/').toLowerCase() === normReal) return realTarget;
      } catch (e) {}
    }
    return null;
  } catch (e) {
    return null;
  }
}

/** 网页模式复用：与 papp:// / pappv:// 完全一致的媒体路径解析与媒体库越界防护。 */
async function resolveMediaResource(kind, tail) {
  try {
    if (!store) return null;
    await store.ready;
    if (kind === 'avatar') {
      const parts = decodeURIComponent(String(tail || '').replace(/^\//, '')).split('/');
      const pid = parts[0] || '', cid = parts[1] || '';
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(pid) || !/^[a-f0-9]{16}$/.test(cid)) return null;
      const p = await ensurePersonAvatar(pid, cid);
      if (!p) return null;
      return { filePath: p, mimeType: MEDIA_MIME_MAP[path.extname(p).toLowerCase()] || 'image/jpeg' };
    }
    if (kind === 'thumb') {
      const name = decodeURIComponent(String(tail || '').replace(/^\//, ''));
      const m = /^([a-f0-9]{16})(?:\.(?:png|jpg))?$/.exec(name);
      if (!m) return null;
      const target = thumbFileFor(m[1]);
      if (!target) return null;
      return { filePath: target, mimeType: MEDIA_MIME_MAP[path.extname(target).toLowerCase()] || 'image/jpeg' };
    }
    if (kind === 'live') {
      const name = decodeURIComponent(String(tail || '').replace(/^\//, ''));
      const mm = /^([a-f0-9]{16})(?:\.(?:mp4|mov))?$/.exec(name);
      if (!mm) return null;
      const rec = store.data.media && store.data.media[mm[1]];
      if (!rec) return null;
      if (rec.liveVideoPath) {
        const safeLive = isAllowedMediaFilePath(rec.liveVideoPath);
        if (safeLive) {
          return { filePath: safeLive, mimeType: MEDIA_MIME_MAP[path.extname(safeLive).toLowerCase()] || 'video/quicktime' };
        }
      }
      if (rec.liveVideoOffset > 0 && rec.liveVideoLength > 0 && rec.path) {
        const safeSrc = isAllowedMediaFilePath(rec.path);
        if (!safeSrc) return null;
        const outPath = path.join(store.livePath, rec.id + '.mp4');
        const p = await getScanner().extractEmbeddedLiveVideo(safeSrc, rec.liveVideoOffset, rec.liveVideoLength, outPath);
        if (!p) return null;
        return { filePath: p, mimeType: 'video/mp4' };
      }
      return null;
    }
    if (kind === 'preview') {
      const name = decodeURIComponent(String(tail || '').replace(/^\//, ''));
      if (!/^[a-f0-9]{16}\.jpg$/.test(name)) return null;
      const target = path.join(store.previewPath, name);
      if (!fs.existsSync(target)) return null;
      return { filePath: target, mimeType: 'image/jpeg' };
    }
    if (kind === 'file') {
      const encoded = String(tail || '').replace(/^\//, '');
      const rawTarget = Buffer.from(decodeURIComponent(encoded), 'base64url').toString('utf8');
      const safeReal = isAllowedMediaFilePath(rawTarget);
      if (!safeReal) return null;
      return { filePath: safeReal, mimeType: MEDIA_MIME_MAP[path.extname(safeReal).toLowerCase()] || 'application/octet-stream' };
    }
    return null;
  } catch (e) {
    return null;
  }
}

function registerProtocols() {
  const mime = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
    '.webp': 'image/webp', '.bmp': 'image/bmp', '.avif': 'image/avif',
    '.heic': 'image/heic', '.heif': 'image/heif', '.tif': 'image/tiff', '.tiff': 'image/tiff',
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime',
    '.webm': 'video/webm', '.avi': 'video/x-msvideo', '.mkv': 'video/x-matroska'
  };
  const handler = (request, cb) => {
    try {
      const url = new URL(request.url);
      const kind = url.hostname; // 'thumb' | 'preview' | 'file'
      let target;
      let skipExistsCheck = false;
      if (kind === 'avatar') {
        const parts = decodeURIComponent(url.pathname.replace(/^\//, '')).split('/');
        const pid = parts[0] || '', cid = parts[1] || '';
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(pid) || !/^[a-f0-9]{16}$/.test(cid)) return cb({ error: -6 });
        ensurePersonAvatar(pid, cid).then(p => {
          if (!p) return cb({ error: -6 });
          const type = mime[path.extname(p).toLowerCase()] || 'image/jpeg';
          cb({ path: p, mimeType: type });
        }).catch(() => cb({ error: -6 }));
        return;
      } else if (kind === 'thumb') {
        const name = decodeURIComponent(url.pathname.replace(/^\//, ''));
        const m = /^([a-f0-9]{16})(?:\.(?:png|jpg))?$/.exec(name);
        if (!m) return cb({ error: -6 });
        target = thumbFileFor(m[1]);
        if (!target) return cb({ error: -6 });
        skipExistsCheck = true; // thumbFileFor 已校验或命中内存目录索引，无需重复同步 stat
      } else if (kind === 'live') {
        const name = decodeURIComponent(url.pathname.replace(/^\//, ''));
        const mm = /^([a-f0-9]{16})(?:\.(?:mp4|mov))?$/.exec(name);
        if (!mm) return cb({ error: -6 });
        const rec = store.data.media && store.data.media[mm[1]];
        if (!rec) return cb({ error: -6 });
        if (rec.liveVideoPath && fs.existsSync(rec.liveVideoPath)) {
          const type = mime[path.extname(rec.liveVideoPath).toLowerCase()] || 'video/quicktime';
          return cb({ path: rec.liveVideoPath, mimeType: type });
        }
        if (rec.liveVideoOffset > 0 && rec.liveVideoLength > 0 && rec.path && fs.existsSync(rec.path)) {
          const outPath = path.join(store.livePath, rec.id + '.mp4');
          getScanner().extractEmbeddedLiveVideo(rec.path, rec.liveVideoOffset, rec.liveVideoLength, outPath)
            .then(p => {
              if (!p) return cb({ error: -6 });
              cb({ path: p, mimeType: 'video/mp4' });
            })
            .catch(() => cb({ error: -6 }));
          return;
        }
        return cb({ error: -6 });
      } else if (kind === 'preview') {
        const name = decodeURIComponent(url.pathname.replace(/^\//, ''));
        if (!/^[a-f0-9]{16}\.jpg$/.test(name)) return cb({ error: -6 });
        target = path.join(store.previewPath, name);
      } else if (kind === 'file') {
        const encoded = url.pathname.replace(/^\//, '');
        const rawTarget = Buffer.from(decodeURIComponent(encoded), 'base64url').toString('utf8');
        target = isAllowedMediaFilePath(rawTarget);
        if (!target) return cb({ error: -6 });
        skipExistsCheck = true;
      } else {
        return cb({ error: -6 });
      }
      if (!skipExistsCheck && !fs.existsSync(target)) return cb({ error: -6 });
      const type = mime[path.extname(target).toLowerCase()] || 'application/octet-stream';
      cb({ path: target, mimeType: type });
    } catch (e) {
      cb({ error: -6 });
    }
  };
  protocol.registerFileProtocol('papp', handler);
  protocol.registerFileProtocol('pappv', handler);
}

function mediaAspect(m) {
  let w = Number(m.width) || 0, h = Number(m.height) || 0;
  if (w <= 0 || h <= 0) return null;
  const o = Number(m.orientation) || 1;
  if (o >= 5 && o <= 8) { const t = w; w = h; h = t; }
  return w / h;
}

/** Backfill missing/empty thumbnails and repair old square-stretched ones.
 *  Runs after window creation, never blocks UI. */
function backfillThumbs() {
  // 大图库有一万多条记录：延后到窗口首屏渲染完成后再跑，且与模型预热错峰，
  // 避免启动时同时做「1.1GB 模型加载 + 1.5 万次同步磁盘 stat」抢占主线程导致卡顿。
  setTimeout(async () => {
    try {
      if (!store || !win || win.isDestroyed()) return;
      await store.ready;
      const media = Object.values(store.data.media || {});
      const pending = [];
      // 用异步 stat 检查，不阻塞主线程；分批让出
      for (let i = 0; i < media.length; i++) {
        const m = media[i];
        if (m.path) {
          const t = path.join(store.thumbPath, m.id + '.png');
          try {
            const st = await fs.promises.stat(t);
            if (st.size === 0) pending.push(m);
          } catch (e) {
            // 缩略图不存在（jpg/png 都没有）：仅当原图存在时才需要补
            try { await fs.promises.access(path.join(store.thumbPath, m.id + '.jpg')); } catch (e1) {
              try { await fs.promises.access(m.path); pending.push(m); } catch (e2) {}
            }
          }
        }
        if (i % 200 === 0) await new Promise(resolve => setImmediate(resolve));
      }
      console.log('[thumb] backfill: 待补', pending.length, '张');
      // 串行 + 批次让出，避免一次性占满磁盘/CPU；生成完通知渲染层刷新（对系统无法解码的 HEVC 等视频自动走 Chromium GPU 抽帧兜底）。
      for (let i = 0; i < pending.length; i++) {
        if (!win || win.isDestroyed() || isQuitting) break;
        const m = pending[i];
        await makeMediaThumbAsync(m.path, store.thumbPath, 460, m.hdr || null, true);
        if (win && !win.isDestroyed()) { forgetThumb(m.id); win.webContents.send('thumb:ready', m.id); }
        if (i % 5 === 0) await new Promise(resolve => setTimeout(resolve, 20));
      }
    } catch (e) { console.error('[thumb] backfill failed:', e); }
  }, 6000);
}

/** 2026-12-06 一次性把历史 PNG 缩略图转为 JPEG（体积约为 PNG 的 1/8，15.8k 张约 3.2GB → 0.4GB）。
 *  启动 15 秒后在后台低速分批执行：每张先编码出新文件、rename 成功后再删旧 PNG，任何一步失败都
 *  保留原图不动；中途退出不丢数据，下次启动续跑（已有 jpg 的自动跳过）。全部成功后写
 *  settings.thumbJpegVer，之后不再扫描目录。 */
function migrateThumbsToJpeg() {
  setTimeout(async () => {
    try {
      if (!store || !win || win.isDestroyed()) return;
      await store.ready;
      if (store.data.settings.thumbJpegVer === 1) return;
      const names = fs.readdirSync(store.thumbPath).filter(n => /^[a-f0-9]{16}\.png$/.test(n));
      if (!names.length) { store.data.settings.thumbJpegVer = 1; store.save(); return; }
      const t0 = Date.now();
      let done = 0, freed = 0, failed = 0;
      for (let i = 0; i < names.length; i++) {
        if (isQuitting) return; // 退出中断：已完成的部分已落盘，下次启动续跑
        const id = names[i].slice(0, 16);
        const png = path.join(store.thumbPath, names[i]);
        const jpg = path.join(store.thumbPath, id + '.jpg');
        try {
          let jpgOk = false;
          try { jpgOk = fs.statSync(jpg).size > 0; } catch (e) {}
          if (!jpgOk) {
            const buf = await getScanner().reencodeThumbJpeg(png);
            if (!buf) throw new Error('reencode failed');
            const tmp = jpg + '.tmp-' + process.pid;
            await fs.promises.writeFile(tmp, buf);
            await fs.promises.rename(tmp, jpg);
          }
          forgetThumb(id);
          const st = fs.statSync(png);
          fs.unlinkSync(png);
          freed += st.size; done++;
        } catch (e) { failed++; }
        // 低速分批：每 8 张歇一会儿；AI 识别进行中进一步放慢，优先保障识别吞吐与界面响应
        if (i % 8 === 7) await new Promise(r => setTimeout(r, aiBusy ? 800 : 150));
      }
      if (!failed) store.data.settings.thumbJpegVer = 1;
      store.save();
      console.log(`[thumb] PNG→JPEG 迁移: 转换 ${done} 张，失败 ${failed} 张，释放 ${(freed / 1048576).toFixed(0)}MB，耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    } catch (e) { console.error('[thumb] migrate failed:', e); }
  }, 15000);
}

/** 一次性后台补全历史图库的「动态照片（Apple Live / Android MotionPhoto）」与「高像素（≥4000万像素）」标记。
 *  延后 1.2s 执行，不影响冷启动速度；仅读 64KB XMP 头与精确偏移校验，1 万张图约 1~2 秒完成且不阻塞界面。 */
function backfillLivePhotos() {
  setTimeout(async () => {
    try {
      if (!store || isQuitting) return;
      await store.ready;
      if (store.data.settings && store.data.settings.liveScanVer >= 1) return;
      const t0 = Date.now();
      const scanner = getScanner();
      const allMedia = Object.values(store.data.media || {});

      // 1) 立即标记 ≥4000 万像素「高像素」+ 关联所有同名伴生 Apple Live Photo（<15ms）
      let highresCount = 0;
      for (const m of allMedia) {
        if (!m || m.trashed) continue;
        if (!Array.isArray(m.kinds)) m.kinds = [];
        const px = (Number(m.width) || 0) * (Number(m.height) || 0);
        if (px >= scanner.HIGHRES_PIXELS && !m.kinds.includes('highres')) {
          m.kinds.push('highres');
          highresCount++;
        }
      }
      const pairedCount = scanner.linkPairedLivePhotos(store.data.media);
      if (pairedCount > 0 || highresCount > 0) {
        store.save();
        if (win && !win.isDestroyed()) {
          win.webContents.send('live:updated', { paired: pairedCount, embedded: 0, highres: highresCount });
        }
      }

      // 2) 分批异步检测内嵌 MP4 的安卓/微信/小米/vivo/OPPO/华为/三星动态照片
      const candidates = allMedia.filter(m =>
        m && !m.trashed && m.type === 'image' && m.path &&
        scanner.LIVE_EXT.has(scanner.extOf(m.path)) &&
        !m.liveVideoPath && !(m.liveVideoOffset > 0 && m.liveVideoLength > 0) &&
        (Number(m.size) || 0) >= 120000
      );
      let embeddedCount = 0;
      const BATCH = 12;
      for (let i = 0; i < candidates.length; i += BATCH) {
        if (isQuitting) return;
        const chunk = candidates.slice(i, i + BATCH);
        await Promise.all(chunk.map(async m => {
          const info = await scanner.detectEmbeddedMotionPhotoAsync(m.path, m.size || 0);
          if (info) {
            m.liveVideoOffset = info.offset;
            m.liveVideoLength = info.length;
            if (!Array.isArray(m.kinds)) m.kinds = [];
            if (!m.kinds.includes('live')) m.kinds.push('live');
            embeddedCount++;
          }
        }));
        if (i % 48 === 0) await new Promise(r => setImmediate(r));
      }

      store.data.settings.liveScanVer = 1;
      store.save();
      console.log(`[live] 历史动态照片与高像素补全完成：伴生 Live ${pairedCount} 张，内嵌动态照片 ${embeddedCount} 张，高像素 ${highresCount} 张，耗时 ${Date.now() - t0}ms`);
      if (embeddedCount > 0 && win && !win.isDestroyed()) {
        win.webContents.send('live:updated', { paired: pairedCount, embedded: embeddedCount, highres: highresCount });
      }
    } catch (e) {
      console.error('[live] backfillLivePhotos failed:', e);
    }
  }, 1200);
}

/* ==================== 顶层作用域：HDR 视频 SDR 缩略图抽帧器与历史媒体分类回填 ==================== */
let _hdrFrameWin = null;
let _hdrFrameReady = null;
let _hdrFrameIdleTimer = null;
let _hdrFrameSeq = 0;
let _hdrFrameQueue = Promise.resolve();
const _hdrFramePending = new Map();

ipcMain.on('hdr-frame:ready', () => {
  if (_hdrFrameReady && _hdrFrameReady.resolve) {
    _hdrFrameReady.resolve();
    _hdrFrameReady.resolve = null;
  }
});
ipcMain.on('hdr-frame:res', (e, payload) => {
  if (!payload || !payload.id) return;
  const p = _hdrFramePending.get(payload.id);
  if (p) {
    _hdrFramePending.delete(payload.id);
    p.resolve(payload);
  }
});

function destroyHdrFrameWin() {
  if (_hdrFrameIdleTimer) { clearTimeout(_hdrFrameIdleTimer); _hdrFrameIdleTimer = null; }
  const w = _hdrFrameWin;
  _hdrFrameWin = null;
  _hdrFrameReady = null;
  for (const [, p] of _hdrFramePending) {
    try { p.resolve({ ok: false, error: 'closed' }); } catch (e) {}
  }
  _hdrFramePending.clear();
  if (w) {
    try { if (!w.isDestroyed()) w.destroy(); } catch (e) {}
  }
}

async function ensureHdrFrameWin() {
  if (isQuitting) return null;
  if (_hdrFrameWin && !_hdrFrameWin.isDestroyed() && _hdrFrameReady && _hdrFrameReady.promise) {
    await _hdrFrameReady.promise;
    return _hdrFrameWin;
  }
  destroyHdrFrameWin();
  if (isQuitting) return null;
  let resolveReady;
  const promise = new Promise((resolve, reject) => {
    resolveReady = resolve;
    setTimeout(() => reject(new Error('hdr-frame-win-timeout')), 8000);
  });
  _hdrFrameReady = { promise, resolve: resolveReady };
  _hdrFrameWin = new BrowserWindow({
    width: 320, height: 180, show: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webSecurity: true,
      backgroundThrottling: false
    }
  });
  _hdrFrameWin.on('closed', () => { _hdrFrameWin = null; _hdrFrameReady = null; });
  await _hdrFrameWin.loadFile(path.join(__dirname, 'renderer', 'hdr-frame-extractor.html'));
  await promise;
  return _hdrFrameWin;
}

/** 用 Chromium GPU 硬解 + Skia sRGB 色彩管理为 HDR 视频抽取准确 SDR 色彩 JPEG（单任务串行，空闲 20s 自动释放）。 */
function extractHdrVideoFrameSdr(filePath, maxSize = 460, quality = 0.86) {
  const task = async () => {
    if (isQuitting || !filePath || !fs.existsSync(filePath)) return null;
    if (_hdrFrameIdleTimer) { clearTimeout(_hdrFrameIdleTimer); _hdrFrameIdleTimer = null; }
    try {
      const w = await ensureHdrFrameWin();
      if (!w || isQuitting || w.isDestroyed()) return null;
      const reqId = ++_hdrFrameSeq;
      const res = await new Promise((resolve) => {
        const timer = setTimeout(() => { _hdrFramePending.delete(reqId); resolve({ ok: false, error: 'ipc-timeout' }); }, 10000);
        _hdrFramePending.set(reqId, { resolve: (v) => { clearTimeout(timer); resolve(v); } });
        try {
          w.webContents.send('hdr-frame:req', { id: reqId, filePath, maxSize, quality, scheme: 'pappv' });
        } catch (err) {
          clearTimeout(timer);
          _hdrFramePending.delete(reqId);
          resolve({ ok: false, error: 'send-failed' });
        }
      });
      if (res && res.ok && res.jpeg) {
        return { buf: Buffer.from(res.jpeg, 'base64'), width: res.width || 0, height: res.height || 0 };
      }
      return null;
    } catch (e) {
      return null;
    } finally {
      if (_hdrFrameIdleTimer) clearTimeout(_hdrFrameIdleTimer);
      if (!isQuitting) _hdrFrameIdleTimer = setTimeout(destroyHdrFrameWin, 20000);
    }
  };
  const next = _hdrFrameQueue.then(task, task);
  _hdrFrameQueue = next.catch(() => null);
  return next;
}

/** 统一生成缩略图：对 HDR 视频走 Chromium GPU 硬解 + SDR 色彩转换；
 *  对普通视频先走系统缩略图提供程序，若系统缺失解码器（如 8-bit SDR HEVC .mp4/.mov）导致失败，
 *  则自动兜底使用 Chromium GPU 硬件解码抽帧生成清晰 JPEG，彻底解决无缩略图及 AI 识别失败问题。 */
async function makeMediaThumbAsync(filePath, thumbPath, size = 460, hdrInfo = null, force = false) {
  const scanner = getScanner();
  const id = scanner.idFor(filePath);
  const out = path.join(thumbPath, id + '.jpg');
  if (!force && fs.existsSync(out)) {
    try { if (fs.statSync(out).size > 0) return out; } catch (e) {}
  }
  if (hdrInfo && hdrInfo.isHdr && !isQuitting) {
    const res = await extractHdrVideoFrameSdr(filePath, size, 0.86);
    if (res && res.buf && res.buf.length) {
      await scanner.writeFileAtomic(out, res.buf);
      return out;
    }
  }
  const p = await scanner.makeThumbAsync(filePath, thumbPath, size, force);
  if (p) return p;
  if (!isQuitting && scanner.typeOf(filePath) === 'video') {
    const res = await extractHdrVideoFrameSdr(filePath, size, 0.86);
    if (res && res.buf && res.buf.length) {
      await scanner.writeFileAtomic(out, res.buf);
      try {
        const legacyPng = path.join(thumbPath, id + '.png');
        if (fs.existsSync(legacyPng)) fs.unlinkSync(legacyPng);
      } catch (e) {}
      forgetThumb(id);
      return out;
    }
  }
  return null;
}

/** 一次性后台为历史视频补全容器内携带的 GPS 位置信息（videoGeoScanVer = 1）。 */
function backfillVideoLocations() {
  setTimeout(async () => {
    try {
      if (!store || isQuitting) return;
      await store.ready;
      if (store.data.settings && store.data.settings.videoGeoScanVer >= 1) return;
      const t0 = Date.now();
      const scanner = getScanner();
      const targets = Object.values(store.data.media || {}).filter(m => m && !m.trashed && m.type === 'video' && !m.location && m.path);
      let updated = 0;
      const BATCH = 10;
      for (let i = 0; i < targets.length; i += BATCH) {
        if (isQuitting) return;
        const chunk = targets.slice(i, i + BATCH);
        await Promise.all(chunk.map(async m => {
          if (!fs.existsSync(m.path)) return;
          const info = await scanner.probeVideoHdrAsync(m.path);
          if (info && info.location) {
            m.location = info.location;
            updated++;
          }
        }));
        if (i % 50 === 0) await new Promise(r => setImmediate(r));
      }
      if (!isQuitting) {
        store.data.settings.videoGeoScanVer = 1;
        store.save();
        if (updated > 0) {
          invalidateGeoCache();
          if (win && !win.isDestroyed()) win.webContents.send('ai:dataUpdated', { type: 'video-geo', count: updated });
        }
        console.log(`[geo] 历史视频位置补全完成：检查 ${targets.length} 个视频，新增位置 ${updated} 个，耗时 ${Date.now() - t0}ms`);
      }
    } catch (e) {
      console.error('[geo] backfillVideoLocations failed:', e);
    }
  }, 5200);
}

/** 一次性后台高精度重算历史图库的「全景照片 / 360° 照片 / 截图 / 动图」分类（panoScanVer = 3）。 */
function backfillMediaCategories() {
  setTimeout(async () => {
    try {
      if (!store || isQuitting) return;
      await store.ready;
      if (store.data.settings && store.data.settings.panoScanVer >= 3) return;
      const t0 = Date.now();
      const scanner = getScanner();
      const allMedia = Object.values(store.data.media || {});
      let changed = 0, panoCount = 0, s360Count = 0, shotCount = 0, gifCount = 0;

      const candidates = allMedia.filter(m => {
        if (!m || m.trashed) return false;
        const kinds = Array.isArray(m.kinds) ? m.kinds : [];
        if (m.type === 'video') return kinds.includes('panorama') || kinds.includes('360') || kinds.includes('screenshot') || kinds.includes('gif');
        if (m.type !== 'image') return false;
        const ext = String(m.ext || path.extname(m.path || '')).toLowerCase();
        if (kinds.includes('panorama') || kinds.includes('360') || kinds.includes('screenshot') || kinds.includes('gif')) return true;
        if (ext === '.png' || ext === '.gif' || ext === '.webp') return true;
        const w = Number(m.width) || 0, h = Number(m.height) || 0;
        const ratio = (w && h) ? Math.max(w / h, h / w) : 0;
        if (ratio >= 1.85) return true;
        if (/insta360|theta|gopro|dji|qoocam|gear\s*360|sphere|virb|panono/i.test(String(m.camera || ''))) return true;
        if (/pano|全景|360|equirectangular|photosphere|theta|screen|截图|截屏|snipaste|pixpin|sharex/i.test(String(m.path || m.name || ''))) return true;
        return false;
      });

      const BATCH = 16;
      for (let i = 0; i < candidates.length; i += BATCH) {
        if (isQuitting) return;
        const chunk = candidates.slice(i, i + BATCH);
        await Promise.all(chunk.map(async m => {
          if (!Array.isArray(m.kinds)) m.kinds = [];
          if (m.type === 'video') {
            const cleaned = m.kinds.filter(k => k !== 'panorama' && k !== '360' && k !== 'screenshot' && k !== 'gif');
            if (cleaned.length !== m.kinds.length) { m.kinds = cleaned; changed++; }
            return;
          }
          const xmp = (m.path && fs.existsSync(m.path)) ? await scanner.readPanoXmpAsync(m.path) : null;
          const isShot = scanner.detectScreenshot(m.name, m, m.type, xmp);
          const panoRes = isShot ? { is360: false, isPanorama: false } : scanner.detectPanoAnd360(m.name, m, m.type, xmp);
          const isGif = !!((xmp && xmp.isAnimated) || /\.gif$/i.test(m.name || m.path || ''));

          const prevKey = ['panorama', '360', 'screenshot', 'gif'].filter(k => m.kinds.includes(k)).join(',');
          const next = m.kinds.filter(k => k !== 'panorama' && k !== '360' && k !== 'screenshot' && k !== 'gif');
          if (isShot) { next.push('screenshot'); shotCount++; }
          if (panoRes.is360) { next.push('360'); s360Count++; }
          else if (panoRes.isPanorama) { next.push('panorama'); panoCount++; }
          if (isGif) { next.push('gif'); gifCount++; }

          const nextKey = ['panorama', '360', 'screenshot', 'gif'].filter(k => next.includes(k)).join(',');
          if (prevKey !== nextKey) {
            m.kinds = next;
            changed++;
          }
        }));
        if (i % 64 === 0) await new Promise(r => setImmediate(r));
      }

      store.data.settings.panoScanVer = 3;
      store.save();
      console.log(`[classify] 历史图片分类重算完成：检查 ${candidates.length} 张，修正 ${changed} 张（全景 ${panoCount} / 360° ${s360Count} / 截图 ${shotCount} / 动图 ${gifCount}），耗时 ${Date.now() - t0}ms`);
      if (changed > 0 && win && !win.isDestroyed()) {
        win.webContents.send('ai:dataUpdated', { type: 'classify', changed });
      }
    } catch (e) {
      console.error('[classify] backfillMediaCategories failed:', e);
    }
  }, 1600);
}

/** 一次性后台探测历史视频的 HDR / 慢动作 / 录屏元数据，并在空闲时低优先级逐个重建 HDR 视频的 SDR 缩略图。 */
function backfillHdrVideos() {
  setTimeout(async () => {
    try {
      if (!store || isQuitting) return;
      await store.ready;
      if (store.data.settings && store.data.settings.hdrScanVer >= 2) return;
      const t0 = Date.now();
      const scanner = getScanner();
      const videos = Object.values(store.data.media || {}).filter(m => m && !m.trashed && m.type === 'video' && m.path);
      const hdrVideos = [];
      let metaChanged = 0;

      // 阶段 1：仅解析 32KB moov 二进制头（不解码视频帧、零卡顿）
      const BATCH = 12;
      for (let i = 0; i < videos.length; i += BATCH) {
        if (isQuitting) return;
        const chunk = videos.slice(i, i + BATCH);
        await Promise.all(chunk.map(async m => {
          if (!fs.existsSync(m.path)) return;
          const info = await scanner.probeVideoHdrAsync(m.path);
          if (info) {
            if ((!m.width || !m.height) && info.width && info.height) {
              m.width = info.width; m.height = info.height; metaChanged++;
            }
            if (info.duration > 0 && !m.duration) { m.duration = info.duration; metaChanged++; }
            if (info.fps > 0 && m.fps !== info.fps) { m.fps = info.fps; metaChanged++; }
            if (info.isHdr) {
              m.hdr = info;
              hdrVideos.push(m);
              metaChanged++;
            }
          }
          if (!Array.isArray(m.kinds)) m.kinds = ['video'];
          const subs = scanner.detectVideoSubtypes(m.name, m);
          const cleaned = m.kinds.filter(k => k !== 'hdr' && k !== 'slowmo' && k !== 'screenrec');
          for (const sub of subs) if (!cleaned.includes(sub)) cleaned.push(sub);
          if (cleaned.length !== m.kinds.length || cleaned.some((k, idx) => k !== m.kinds[idx])) {
            m.kinds = cleaned;
            metaChanged++;
          }
        }));
        if (i % 48 === 0) await new Promise(r => setImmediate(r));
      }

      if (metaChanged > 0) {
        store.save();
        if (win && !win.isDestroyed()) win.webContents.send('ai:dataUpdated', { type: 'hdr', count: hdrVideos.length });
      }

      // 阶段 2：延后在空闲时串行低频重建 HDR 视频的 SDR 缩略图（每张间隔 350ms，扫描或 AI 运行时自动避让，彻底消除卡顿）
      let rebuilt = 0;
      for (const m of hdrVideos) {
        if (isQuitting) return;
        if (m.customVideoCover) continue;
        while ((scanning || aiBusy) && !isQuitting) {
          await new Promise(r => setTimeout(r, 1000));
        }
        if (isQuitting) return;
        try {
          const oldPrev = path.join(store.previewPath, m.id + '.jpg');
          if (fs.existsSync(oldPrev)) { try { fs.unlinkSync(oldPrev); } catch (e) {} }
          const p = await makeMediaThumbAsync(m.path, store.thumbPath, 460, m.hdr, true);
          if (p) {
            rebuilt++;
            forgetThumb(m.id);
            if (!isQuitting && win && !win.isDestroyed()) win.webContents.send('thumb:ready', m.id);
          }
        } catch (e) {}
        await new Promise(r => setTimeout(r, 350));
      }

      destroyHdrFrameWin();
      if (!isQuitting) {
        store.data.settings.hdrScanVer = 2;
        store.save();
        console.log(`[hdr] 历史视频探测完成：共 ${videos.length} 个视频，HDR ${hdrVideos.length} 个，重建 SDR 缩略图 ${rebuilt} 张，耗时 ${Date.now() - t0}ms`);
      }
    } catch (e) {
      console.error('[hdr] backfillHdrVideos failed:', e);
    }
  }, 6000);
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  let aiServerPromise = null;
  function ensureAiServer() {
    if (aiServer && aiServer.base) return Promise.resolve(aiServer.base);
    if (!aiServerPromise) {
      aiServerPromise = (async () => {
        const p = aiPaths();
        const AIServer = getAIServer();
        aiServer = new AIServer({ '/models': p.models, '/vendor': p.vendor });
        await aiServer.start();
        console.log('[ai] asset server on', aiServer.base, 'models=', p.models);
        return aiServer.base;
      })().catch(e => {
        console.error('[ai] server failed:', e);
        aiServerPromise = null;
        return null;
      });
    }
    return aiServerPromise;
  }
  global._ensureAiServer = ensureAiServer;

  app.whenReady().then(async () => {
  const tBoot = Date.now();
  // 打包运行（含安装版与便携版）时确保本地 <exeDir>\resources\models 目录结构存在，便于直接放置或导入模型
  if (app.isPackaged) {
    const modelsRoot = aiPaths().models;
    for (const sub of ['face', 'clipcn', 'scene']) {
      fs.promises.mkdir(path.join(modelsRoot, sub), { recursive: true }).catch(() => {});
    }
  }
  // 2026-12-07 极速冷启动：异步读取 photos-library.json，与创建浏览器窗口/拉起渲染进程完全并行！
  store = new Store({ async: true });
  registerProtocols();

  const launchedMinimizedArg = process.argv.includes('--minimized');
  createWindow();
  Menu.setApplicationMenu(null);
  console.log('[boot] 首屏窗口已创建，耗时', (Date.now() - tBoot) + 'ms');

  // 非阻塞异步预热全库缩略图内存索引（~4ms），消除首屏加载缩略图时的同步磁盘 stat
  warmThumbIndexAsync();
  // 托盘图标延迟到下一个 tick 创建，不阻塞窗口弹出
  setImmediate(() => { if (!isQuitting) createTray(); });

  // 媒体库异步就绪后按启动设置决定弹出主窗口或保持最小化到托盘，并延后应用性能档位与 GPU 探测
  store.ready.then(() => {
    const s = store.data.settings || {};
    applyStartupSettings(s);
    const startMinimized = launchedMinimizedArg || !!s.startMinimized;
    if (startMinimized) {
      createTray();
      console.log('[boot] 已按启动设置最小化保留在系统右下角托盘');
    } else if (win && !win.isDestroyed()) {
      win.show();
    }
    const bootMode = s.perfMode || 'performance';
    getPerfLimit().setMode(bootMode);
    applyNativeTheme(s.theme || 'light');
    // 若用户已开启网页模式且已设置账号密码，自动在后台启动网页模式 HTTP + HTTPS 服务
    if (s.webEnabled) {
      const wa = ensureWebAuthState();
      if (wa.username && wa.passwordHash) {
        const port = Number(s.webPort) || 27182;
        const httpsPort = Number(s.webHttpsPort) || 27183;
        ensureWebServer().start(port, httpsPort).then(() => {
          updateTrayMenu();
        }).catch(err => {
          console.error('[web] 启动网页模式失败:', err && err.message || err);
          updateTrayMenu();
        });
      }
    }
    updateTrayMenu();
    console.log('[boot] 媒体库异步就绪，累计', (Date.now() - tBoot) + 'ms，照片', Object.keys(store.data.media || {}).length);
    setTimeout(() => { applyAppPerfMode(bootMode).catch(() => {}); }, 600);
    setTimeout(() => {
      getGpuAccel().detectGpuAsync().then(g => {
        console.log('[gpu] 探测结果:', g.provider, g.vendor, g.adapterName || 'CPU');
      }).catch(() => {});
    }, 800);
  });

  backfillThumbs();
  migrateThumbsToJpeg();
  backfillLivePhotos();
  backfillMediaCategories();
  backfillHdrVideos();
  backfillVideoLocations();

  // 延后在独立低优先级 AI 工作进程中执行一次性后台迁移（若需要）
  setTimeout(async () => {
    try {
      if (!store || isQuitting) return;
      await store.ready;
      let updated = false;
      const legacyVecJson = path.join(store.userData, 'image-vectors.json');
      // v7：全面重写高误报场景提示词（游乐园/纪念碑/博物馆/演出/证件/岩石/家庭/合影）+ 经验 Hubness 去偏 + 无人严禁落入人物标签
      const mpStatus = require('./lib/model-packs').getModelPackStatus(aiPaths().models);
      const needSceneV7 = store.data.settings.sceneLabelVer !== 'v7';
      const needVecMigrate = fs.existsSync(legacyVecJson);

      if (needSceneV7 && mpStatus.sceneReady) {
        const res = await utilPool.call('scene:reclassifyAll', { userData: store.userData }, 1);
        if (res && res.scenesMap) {
          if (!store.data.ai) store.data.ai = { model: 'arcface512', facesCount: 0, scenes: {}, lastRun: null };
          if (!store.data.ai.scenes) store.data.ai.scenes = {};
          for (const [id, sc] of Object.entries(res.scenesMap)) {
            store.data.ai.scenes[id] = sc;
            const m = store.data.media[id];
            if (m) {
              if (sc && sc.length) m.aiScenes = sc.map(s => s.label);
              else delete m.aiScenes;
            }
          }
          store.data.settings.sceneLabelVer = 'v7';
          console.log('[scene] v7 后台重分类完成:', res.count, '张向量 →', res.matched, '张命中场景，耗时', res.elapsed + 'ms');
          updated = true;
        } else if (res && res.count === 0 && res.available !== false) {
          store.data.settings.sceneLabelVer = 'v7';
        } else {
          console.warn('[scene] v7 迁移暂未完成，将在下次启动重试');
        }
        // 没有图像向量的老照片：就地换名并丢弃不在 v7 词库内的无效标签
        {
          const sceneLabels = getSceneLabels();
          const v6Labels = new Set(sceneLabels.SCENE_DEFS.map(d => d[0]));
          const RENAME = sceneLabels.LEGACY_LABEL_RENAME;
          let renamed = 0;
          for (const [id, m] of Object.entries(store.data.media || {})) {
            const old = m.aiScenes;
            if (!Array.isArray(old) || !old.length) continue;
            const next = Array.from(new Set(old.map(l => RENAME[l] || l).filter(l => v6Labels.has(l))));
            if (next.length !== old.length || next.some((l, i) => l !== old[i])) {
              renamed++;
              if (next.length) m.aiScenes = next;
              else { delete m.aiScenes; if (store.data.ai && store.data.ai.scenes) delete store.data.ai.scenes[id]; }
            }
          }
          if (renamed) console.log('[scene] v6 旧标签名就地换名:', renamed, '张');
        }
        store.save();
      }
      if (needVecMigrate) {
        // 后台一次性把 342MB 旧 image-vectors.json 转为 64MB 紧凑二进制格式（不卡首屏）
        const vs = getVectorStore();
        if (vs) vs.load();
      }

      if (store.data.settings.faceClusterV6 !== true) {
        store.data.settings.faceClusterV6 = true;
        store.data.settings.faceClusterV5 = true;
        store.data.settings.faceClusterV4 = true;
        if (store.hasFacesData()) store.data.settings.faceReclusterPending = true;
        store.save();
      }
      if (store.data.settings.faceReclusterPending && store.hasFacesData()) {
        try {
          const st = store.data.settings;
          const tr = Number(st.faceSimilarity ?? 0.5);
          const mp = Number(st.faceMinPhotos ?? 5);
          const r = await clusterInWorker(Number.isFinite(tr) ? tr : 0.5, Number.isFinite(mp) ? mp : 5);
          console.log('[ai] 后台新算法重聚类完成：', r.peopleCount, '个人物，耗时', r.elapsed + 'ms');
          updated = true;
        } catch (e) { console.error('[ai] recluster failed:', e.message); }
        finally { delete store.data.settings.faceReclusterPending; store.save(); }
      } else if (store.data.settings.faceReclusterPending) {
        delete store.data.settings.faceReclusterPending;
        store.save();
      }

      if (updated && win && !win.isDestroyed()) {
        win.webContents.send('ai:dataUpdated', { source: 'migration' });
      }
    } catch (e) {
      console.error('[boot] 后台迁移失败:', e.message);
    }
  }, 2500);

  app.on('activate', () => { showMainWindow(); });
  });
}

app.on('before-quit', () => {
  isQuitting = true;
  destroyHdrFrameWin();
  if (_videoTranscoder) { try { _videoTranscoder.stopAll(); } catch (e) {} }
  if (webServer) webServer.stop().catch(() => {});
  shutdownAiWorker();
});

app.on('window-all-closed', () => {
  if (webServer) webServer.stop().catch(() => {});
  shutdownAiWorker();
  if (store) store.flush();
  if (aiServer) aiServer.close();
  if (tray && !tray.isDestroyed()) { tray.destroy(); tray = null; }
  if (process.platform !== 'darwin') app.quit();
});

/* ----------------------------- helpers ----------------------------- */
function ok(data) { return { ok: true, data }; }
function fail(msg) { return { ok: false, error: String(msg) }; }
function uid(prefix) { return prefix + '_' + crypto.randomBytes(6).toString('hex'); }

function getMedia() { return Object.values(store.data.media); }

function emitProgress(done, total, current) {
  const payload = { done, total, current };
  if (win && !win.isDestroyed()) win.webContents.send('scan:progress', payload);
  else if (webServer) webServer.broadcast('scan:progress', payload);
}

/* --------------------------- window controls ------------------------ */
ipcMain.on('window:minimize', () => win && win.minimize());
ipcMain.on('window:maximize', () => { if (!win) return; win.isMaximized() ? win.unmaximize() : win.maximize(); });
ipcMain.on('window:close', () => win && win.close());
ipcMain.handle('window:isMaximized', () => win ? win.isMaximized() : false);

/* ------------------------------ library ----------------------------- */
/** 2026-12-06 修复：媒体被删除或媒体库被移除时，统一清理其全部派生数据——
 *  缩略图/预览图文件、人脸特征、场景标签、语义向量、人物与相册中的引用。
 *  此前仅删 media 记录，缩略图与 512 维人脸特征等全部残留在磁盘与内存中。 */
function cleanupMediaArtifacts(ids) {
  if (!ids || !ids.length) return;
  const idSet = new Set(ids);
  for (const id of ids) {
    forgetThumb(id);
    for (const f of [id + '.png', id + '.jpg']) {
      try { const t = path.join(store.thumbPath, f); if (fs.existsSync(t)) fs.unlinkSync(t); } catch (e) {}
    }
    try { const p = path.join(store.previewPath, id + '.jpg'); if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) {}
    try { const lv = path.join(store.livePath, id + '.mp4'); if (fs.existsSync(lv)) fs.unlinkSync(lv); } catch (e) {}
    if (store.data.ai && store.data.ai.scenes && store.data.ai.scenes[id]) delete store.data.ai.scenes[id];
  }
  try { store.removeFaces(ids); } catch (e) {}
  try { const vs = getVectorStore(); if (vs) for (const id of ids) vs.delete(id); } catch (e) {}
  for (const p of (store.data.people || [])) {
    if (Array.isArray(p.photos)) p.photos = p.photos.filter(x => !idSet.has(x));
    if (p.cover && idSet.has(p.cover)) p.cover = p.photos[0] || null;
  }
  for (const a of (store.data.albums || [])) {
    if (Array.isArray(a.photos)) a.photos = a.photos.filter(x => !idSet.has(x));
    if (a.cover && idSet.has(a.cover)) { a.cover = a.photos[0] || null; a.customCover = false; }
  }
  if (store.data.cityCovers) {
    for (const [k, v] of Object.entries(store.data.cityCovers)) if (idSet.has(v)) delete store.data.cityCovers[k];
  }
  if (store.data.sceneCovers) {
    for (const [k, v] of Object.entries(store.data.sceneCovers)) if (idSet.has(v)) delete store.data.sceneCovers[k];
  }
  for (const t of (store.data.tags || [])) {
    if (t && t.cover && idSet.has(t.cover)) delete t.cover;
  }
}

/* ---------------------------- fast bootstrap ------------------------ */
// 2026-12-07 极速首屏引导：首帧仅传输按当前排序排好的前 150 张照片（~60KB）+ 年份轴聚合计数 +
// 媒体库列表与设置，避免启动瞬间通过 IPC 拷贝 15,800+ 条完整对象阻塞首屏绘制；
// 首屏缩略图渲染完成后，渲染层在后台静默补全全库数据。
function sanitizeSettingsForClient(settings, isWebRpc) {
  const out = Object.assign({}, settings || {});
  if (isWebRpc) {
    delete out.webEnabled;
    delete out.webPort;
    delete out.webHttpsPort;
    delete out.webAllowPublic;
    delete out.webWhitelist;
    delete out.autoLaunch;
    delete out.startMinimized;
  }
  return out;
}

ipcMain.handle('app:bootstrap', async (e) => {
  await store.ready;
  const settings = sanitizeSettingsForClient(store.data.settings, !!(e && e.isWebRpc));
  const sortMode = settings.sort || 'date-desc';
  const allObj = store.data.media || {};
  const active = [];
  const ymCounts = new Map();
  let totalAll = 0;
  for (const k in allObj) {
    totalAll++;
    const m = allObj[k];
    if (m.trashed) continue;
    active.push(m);
    const s = m.date;
    if (typeof s === 'string' && s.length >= 7 && s.charCodeAt(4) === 45) {
      const y = (s.charCodeAt(0) - 48) * 1000 + (s.charCodeAt(1) - 48) * 100 + (s.charCodeAt(2) - 48) * 10 + (s.charCodeAt(3) - 48);
      const mo = (s.charCodeAt(5) - 48) * 10 + (s.charCodeAt(6) - 48);
      if (y >= 1970 && y <= 2100 && mo >= 1 && mo <= 12) {
        const key = y * 100 + mo;
        ymCounts.set(key, (ymCounts.get(key) || 0) + 1);
      }
    }
  }
  if (sortMode === 'date-asc') {
    active.sort((a, b) => { const da = a.date || '', db = b.date || ''; return da < db ? -1 : da > db ? 1 : 0; });
  } else if (sortMode === 'name-asc') {
    active.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'zh-CN'));
  } else if (sortMode === 'name-desc') {
    active.sort((a, b) => (b.name || '').localeCompare(a.name || '', 'zh-CN'));
  } else {
    active.sort((a, b) => { const da = a.date || '', db = b.date || ''; return db < da ? -1 : db > da ? 1 : 0; });
  }
  const yearRailCounts = Array.from(ymCounts.entries())
    .sort((a, b) => b[0] - a[0])
    .map(([ym, cnt]) => [Math.floor(ym / 100), ym % 100, cnt]);
  const modelPacks = require('./lib/model-packs').getModelPackStatus(aiPaths().models);
  return ok({
    previewMedia: active.slice(0, 150),
    totalActive: active.length,
    totalAll,
    libs: store.data.libraries || [],
    settings,
    yearRailCounts,
    modelPacks
  });
});

function getPrimaryLibrary() {
  const libs = (store && store.data && store.data.libraries) || [];
  if (!libs.length) return null;
  const pid = store.data.settings && store.data.settings.primaryLibId;
  return libs.find(l => l.id === pid) || libs[0];
}
function getBackupLibrary() {
  const libs = (store && store.data && store.data.libraries) || [];
  if (!libs.length) return null;
  const bid = store.data.settings && store.data.settings.backupLibId;
  return libs.find(l => l.id === bid) || getPrimaryLibrary();
}

async function getDiskUsageForLib(lib) {
  if (!lib || !lib.path) return null;
  const target = String(lib.path);
  let st = null;
  try {
    st = await fs.promises.statfs(target);
  } catch (e) {
    try {
      const rootDir = path.parse(target).root;
      if (rootDir) st = await fs.promises.statfs(rootDir);
    } catch (e2) { st = null; }
  }
  if (!st) return null;
  const bsize = Number(st.bsize) || 0;
  const total = Number(st.blocks) * bsize;
  const free = Number(st.bavail != null ? st.bavail : st.bfree) * bsize;
  const used = Math.max(0, total - free);
  const percent = total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : 0;
  const parsedRoot = path.parse(target).root || target;
  const driveLabel = /^[A-Za-z]:[\\/]?$/.test(parsedRoot) ? parsedRoot.slice(0, 2).toUpperCase() : parsedRoot.replace(/[\\/]+$/, '');
  return {
    libId: lib.id,
    libName: lib.name || path.basename(target) || target,
    libPath: target,
    root: parsedRoot,
    driveLabel,
    total,
    used,
    free,
    percent: Math.round(percent * 10) / 10
  };
}

ipcMain.handle('library:list', async () => { await store.ready; return ok(store.data.libraries); });
ipcMain.handle('library:add', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: '选择照片文件夹', properties: ['openDirectory', 'multiSelections']
  });
  if (res.canceled || !res.filePaths.length) return ok(null);
  const added = [];
  for (const p of res.filePaths) {
    const id = uid('lib');
    store.data.libraries.push({ id, path: p, name: path.basename(p) || p });
    added.push({ id, path: p, name: path.basename(p) || p });
  }
  if (!store.data.settings.primaryLibId && added.length) {
    store.data.settings.primaryLibId = added[0].id;
  }
  store.save();
  return ok(added);
});
ipcMain.handle('library:remove', (e, id) => {
  store.data.libraries = store.data.libraries.filter(l => l.id !== id);
  if (store.data.settings && store.data.settings.primaryLibId === id) {
    store.data.settings.primaryLibId = store.data.libraries[0] ? store.data.libraries[0].id : null;
  }
  if (store.data.settings && store.data.settings.backupLibId === id) {
    store.data.settings.backupLibId = store.data.settings.primaryLibId || (store.data.libraries[0] ? store.data.libraries[0].id : null);
  }
  // 清理该媒体库对应的文件夹自动相册
  const removedFolderAlbumIds = new Set();
  store.data.albums = (store.data.albums || []).filter(a => {
    if (a.rule && a.rule.type === 'folder' && a.rule.libId === id) {
      removedFolderAlbumIds.add(a.id);
      return false;
    }
    return true;
  });
  // remove media belonging to this library + 全部派生数据（缩略图/预览/人脸/场景/向量）
  const removedIds = [];
  for (const [key, m] of Object.entries(store.data.media)) {
    if (m.libId === id) { removedIds.push(key); delete store.data.media[key]; }
    else if (removedFolderAlbumIds.size && Array.isArray(m.albums)) {
      m.albums = m.albums.filter(aid => !removedFolderAlbumIds.has(aid));
    }
  }
  cleanupMediaArtifacts(removedIds);
  store.save();
  invalidateGeoCache();
  return ok(true);
});
ipcMain.handle('library:setPrimary', async (e, id) => {
  await store.ready;
  const lib = (store.data.libraries || []).find(l => l.id === id);
  if (!lib) return fail('媒体库不存在');
  store.data.settings.primaryLibId = lib.id;
  store.syncSettingsYaml();
  store.save();
  const diskUsage = await getDiskUsageForLib(lib);
  return ok({ primaryLibId: lib.id, diskUsage });
});
ipcMain.handle('library:setBackup', async (e, id) => {
  await store.ready;
  const lib = (store.data.libraries || []).find(l => l.id === id);
  if (!lib) return fail('媒体库不存在');
  store.data.settings.backupLibId = lib.id;
  store.syncSettingsYaml();
  store.save();
  return ok({ backupLibId: lib.id, libName: lib.name || path.basename(lib.path) });
});
ipcMain.handle('library:diskUsage', async (e, libId) => {
  await store.ready;
  const lib = libId
    ? (store.data.libraries || []).find(l => l.id === libId)
    : getPrimaryLibrary();
  if (!lib) return ok(null);
  const diskUsage = await getDiskUsageForLib(lib);
  return ok(diskUsage);
});

/* ------------------------------- scan ------------------------------- */
ipcMain.handle('scan:run', async () => {
  if (scanning) return ok({ scanning: true });
  scanning = true;
  const started = Date.now();
  try {
    const scanner = getScanner();
    const allFiles = [];
    for (const lib of store.data.libraries) {
      if (!fs.existsSync(lib.path)) continue;
      const found = [];
      // 2026-12-06 改为异步遍历：原同步递归 readdir 在 10 万级文件媒体库上卡死主线程数十秒
      await scanner.walkAsync(lib.path, f => found.push(f));
      for (const f of found) allFiles.push({ file: f, libId: lib.id });
    }
    // de-duplicate
    const seen = new Set();
    const files = allFiles.filter(o => {
      const id = scanner.idFor(o.file);
      if (seen.has(id)) return false;
      seen.add(id); return true;
    });

    let done = 0;
    const total = files.length;
    const thumbQueue = [];
    for (const { file, libId } of files) {
      const id = scanner.idFor(file);
      let st;
      // 异步 stat + 定期让出事件循环，扫描期间界面保持丝滑响应
      try { st = await fs.promises.stat(file); } catch (e) { done++; continue; }
      if (done % 300 === 0) await new Promise(r => setImmediate(r));
      const existing = store.data.media[id];
      if (existing && existing.size === st.size && existing.mtime === st.mtime.toISOString()) {
        done++; emitProgress(done, total, file); continue;
      }
      const meta = await scanner.readMeta(file);
      const ext = scanner.extOf(file);
      const type = scanner.typeOf(file);
      const tags = scanner.classify(path.basename(file), meta, type);
      let liveInfo = null;
      if (type === 'image' && scanner.LIVE_EXT.has(ext) && st.size >= 120000) {
        liveInfo = await scanner.detectEmbeddedMotionPhotoAsync(file, st.size);
        if (liveInfo && !tags.includes('live')) tags.push('live');
      }
      const rel = store.data.libraries.find(l => l.id === libId)
        ? path.relative(store.data.libraries.find(l => l.id === libId).path, file) : path.basename(file);

      store.data.media[id] = {
        id, path: file, rel, name: path.basename(file), ext, size: st.size,
        mtime: st.mtime.toISOString(), width: meta.width, height: meta.height,
        date: meta.date || st.mtime.toISOString(), type, orientation: meta.orientation,
        camera: meta.camera, location: meta.location, duration: meta.duration,
        ...(meta.fps > 0 ? { fps: meta.fps } : {}),
        rating: existing ? existing.rating : meta.rating,
        favorite: existing ? existing.favorite : false,
        tags: existing ? existing.tags : [],
        albums: existing ? existing.albums : [],
        person: existing ? existing.person : null,
        trashed: existing ? existing.trashed : false,
        trashTime: existing ? existing.trashTime : null,
        libId, kinds: tags,
        ...(meta.hdr && meta.hdr.isHdr ? { hdr: meta.hdr } : {}),
        ...(liveInfo ? { liveVideoOffset: liveInfo.offset, liveVideoLength: liveInfo.length } : {}),
        addedAt: existing ? existing.addedAt : new Date().toISOString()
      };
      // 缩略图不阻塞索引：先让扫描完成、照片立即可见，再后台补缩略图。
      thumbQueue.push({ file, hdr: meta.hdr && meta.hdr.isHdr ? meta.hdr : null });
      done++;
      emitProgress(done, total, file);
      if (done % 10 === 0) store.save();
    }
    scanner.linkPairedLivePhotos(store.data.media);
    store.data.stats.scans++;
    store.data.stats.lastScan = new Date().toISOString();
    store.save();
    invalidateGeoCache();
    emitProgress(total, total, '');
    // 后台分批生成缩略图，不占用索引阶段；每批让出主线程，界面保持响应。
    (async () => {
      // 每批 2 张：PNG/TIFF 大图无 shrink-on-load，单张 50MP 解码峰值约 200MB，
      // 4 张并发在 12GB 机器上会瞬时吃到近 1GB。
      for (let i = 0; i < thumbQueue.length; i += 2) {
        await Promise.all(thumbQueue.slice(i, i + 2).map(async item => {
          try {
            const f = typeof item === 'string' ? item : item.file;
            const hdr = typeof item === 'string' ? null : item.hdr;
            const p = await makeMediaThumbAsync(f, store.thumbPath, 460, hdr);
            if (p && win && !win.isDestroyed()) { forgetThumb(scanner.idFor(f)); win.webContents.send('thumb:ready', scanner.idFor(f)); }
          } catch (e) { /* keep indexing resilient */ }
        }));
        await new Promise(resolve => setImmediate(resolve));
      }
    })();
    return ok({ total, added: files.length, elapsed: Date.now() - started });
  } catch (e) {
    return fail(e.message);
  } finally {
    scanning = false;
  }
});
ipcMain.handle('scan:status', () => ok({ scanning }));

/* ------------------------------- media ------------------------------ */
ipcMain.handle('media:all', async () => { await store.ready; return ok(getMedia()); });
/** 百万级大图库分页查询接口：按指定排序返回 [offset, offset+limit)，避免一次性克隆百万对象跨 IPC 阻塞。 */
ipcMain.handle('media:page', async (e, opts = {}) => {
  await store.ready;
  const sortMode = String(opts.sort || 'date-desc');
  const offset = Math.max(0, Math.floor(Number(opts.offset) || 0));
  const limit = Math.max(1, Math.min(2000, Math.floor(Number(opts.limit) || 300)));
  const includeTrashed = !!opts.includeTrashed;
  const allObj = store.data.media || {};
  const list = [];
  for (const k in allObj) {
    const m = allObj[k];
    if (!m) continue;
    if (!includeTrashed && m.trashed) continue;
    list.push(m);
  }
  if (sortMode === 'date-asc') list.sort((a, b) => { const da = a.date || '', db = b.date || ''; return da < db ? -1 : da > db ? 1 : 0; });
  else if (sortMode === 'name-asc') list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  else if (sortMode === 'name-desc') list.sort((a, b) => String(b.name || '').localeCompare(String(a.name || '')));
  else if (sortMode === 'size-desc') list.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));
  else if (sortMode === 'size-asc') list.sort((a, b) => (Number(a.size) || 0) - (Number(b.size) || 0));
  else list.sort((a, b) => { const da = a.date || '', db = b.date || ''; return da > db ? -1 : da < db ? 1 : 0; });
  return ok({ total: list.length, offset, limit, items: list.slice(offset, offset + limit) });
});
ipcMain.handle('media:update', (e, id, patch) => {
  const m = store.data.media[id];
  if (!m) return fail('照片不存在');
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return fail('无效的更新参数');
  // 严格白名单：绝不允许客户端修改 path / liveVideoPath / id / libId 等底层文件路径字段，防止任意文件读写或删除
  if (Object.prototype.hasOwnProperty.call(patch, 'date')) {
    if (typeof patch.date === 'string' && patch.date.length <= 64) m.date = patch.date;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'location')) {
    if (!patch.location) {
      delete m.location;
    } else if (typeof patch.location === 'object') {
      const lat = Number(patch.location.lat);
      const lon = Number(patch.location.lon);
      if (Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
        m.location = { lat, lon };
      } else {
        return fail('无效的经纬度坐标');
      }
    }
    invalidateGeoCache();
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'rating')) {
    const r = Math.round(Number(patch.rating));
    if (Number.isFinite(r) && r >= 0 && r <= 5) m.rating = r;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'favorite')) {
    m.favorite = !!patch.favorite;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'tags') && Array.isArray(patch.tags)) {
    const validTagIds = new Set((store.data.tags || []).map(t => t.id));
    m.tags = [...new Set(patch.tags.filter(tid => typeof tid === 'string' && validTagIds.has(tid)))];
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'note') && typeof patch.note === 'string') {
    m.note = patch.note.slice(0, 2000);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'description') && typeof patch.description === 'string') {
    m.description = patch.description.slice(0, 2000);
  }
  store.save();
  return ok(m);
});
ipcMain.handle('media:toggleFavorite', (e, id) => {
  const m = store.data.media[id]; if (!m) return fail('照片不存在');
  m.favorite = !m.favorite; store.save(); return ok(m.favorite);
});
ipcMain.handle('media:rating', (e, id, rating) => {
  const m = store.data.media[id]; if (!m) return fail('照片不存在');
  m.rating = rating; store.save(); return ok(rating);
});
ipcMain.handle('media:trash', (e, ids, trashed) => {
  const affectedLibIds = new Set();
  for (const id of (Array.isArray(ids) ? ids : [])) {
    const m = store.data.media[id]; if (!m) continue;
    // 回收站仅建立软件映射标记，绝不删除磁盘原文件
    m.trashed = trashed !== false;
    m.trashTime = m.trashed ? new Date().toISOString() : null;
    if (m.libId) affectedLibIds.add(m.libId);
  }
  // 同步受影响媒体库的文件夹映射，确保移入回收站后文件夹立即隐藏、还原后立即恢复
  for (const libId of affectedLibIds) {
    const lib = (store.data.libraries || []).find(l => l.id === libId);
    if (lib) { try { syncFolderAlbumsForLib(lib); } catch (err) {} }
  }
  store.save(); invalidateGeoCache(); return ok(true);
});
ipcMain.handle('media:deleteForever', async (e, ids, opts = {}) => {
  const list = Array.isArray(ids) ? ids.filter(Boolean) : [];
  if (!list.length) return ok(false);
  const isWeb = !!(e && e.isWebRpc);
  const isEmptyTrash = !!(opts && opts.emptyTrash);
  const skipNativeConfirm = isWeb || !!(opts && opts.skipNativeConfirm);
  if (!skipNativeConfirm) {
    const res = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['取消', isEmptyTrash ? '确认清空' : '永久删除'],
      defaultId: 0, cancelId: 0,
      title: isEmptyTrash ? '清空回收站' : '永久删除',
      message: isEmptyTrash
        ? `确定要清空回收站并永久删除 ${list.length} 个项目吗？`
        : `确定要永久删除 ${list.length} 个项目吗？`,
      detail: '将直接删除原文件夹中的原始图片/视频文件，此操作不可恢复。'
    });
    if (res.response !== 1) return ok(false);
  }
  const removedIds = [];
  const affectedLibIds = new Set();
  for (const id of list) {
    const m = store.data.media[id]; if (!m) continue;
    // 网页端强制仅允许永久删除已在回收站中的项目，防止误删或绕过回收站直接删原文件
    if (isWeb && !m.trashed) continue;
    if (m.libId) affectedLibIds.add(m.libId);
    try {
      const safeMain = m.path ? isAllowedMediaFilePath(m.path) : null;
      if (safeMain) fs.unlinkSync(safeMain);
      if (m.liveVideoPath && m.liveVideoPath !== m.path) {
        const safeLive = isAllowedMediaFilePath(m.liveVideoPath);
        if (safeLive) fs.unlinkSync(safeLive);
      }
    } catch (err) { console.error('delete failed', err); }
    delete store.data.media[id];
    removedIds.push(id);
  }
  // 统一清理缩略图/预览图/动态缓存/人脸特征/场景标签/语义向量/封面映射
  cleanupMediaArtifacts(removedIds);
  for (const libId of affectedLibIds) {
    const lib = (store.data.libraries || []).find(l => l.id === libId);
    if (lib) { try { syncFolderAlbumsForLib(lib); } catch (err) {} }
  }
  store.save(); invalidateGeoCache(); return ok(true);
});
ipcMain.handle('media:showInFolder', (e, id) => {
  const m = store.data.media[id]; if (!m) return fail('照片不存在');
  shell.showItemInFolder(m.path); return ok(true);
});
ipcMain.handle('media:open', (e, id) => {
  const m = store.data.media[id]; if (!m) return fail('照片不存在');
  shell.openPath(m.path); return ok(true);
});
/** 清洗 Windows 非法目录/文件名字符，避免批量下载建子目录时失败。 */
function sanitizeWinName(name, fallback = '未命名') {
  const cleaned = String(name || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim();
  return cleaned || fallback;
}
/** 分配不冲突的本地下载目标路径（同名自动追加 `(1)`、`(2)`）。 */
function allocateDownloadPath(destDir, baseName) {
  const parsed = path.parse(baseName || 'file');
  let candidate = path.join(destDir, (parsed.name || 'file') + parsed.ext);
  let idx = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(destDir, `${parsed.name || 'file'} (${idx++})${parsed.ext}`);
  }
  return candidate;
}
/** 下载选定照片/视频，或按多个集合分别创建子目录复制到用户选择的本地目录（原文件不动）。 */
ipcMain.handle('media:download', async (e, payload = {}) => {
  try {
    await store.ready;
    const rawGroups = Array.isArray(payload.groups) ? payload.groups : null;
    const rawIds = Array.isArray(payload.ids) ? payload.ids : [];
    const groups = rawGroups
      ? rawGroups
          .map(g => ({
            name: sanitizeWinName(g && g.name, '未命名'),
            ids: [...new Set(Array.isArray(g && g.ids) ? g.ids : [])].filter(Boolean)
          }))
          .filter(g => g.ids.length > 0)
      : [];
    const flatIds = groups.length ? [] : [...new Set(rawIds)].filter(Boolean);
    if (!groups.length && !flatIds.length) return fail('没有可下载的照片或视频');

    const res = await dialog.showOpenDialog(win, {
      title: '选择下载保存目录',
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) return ok({ canceled: true });
    const targetDir = res.filePaths[0];
    await fs.promises.mkdir(targetDir, { recursive: true });

    let copied = 0, skipped = 0;
    const copyListInto = async (ids, dir) => {
      await fs.promises.mkdir(dir, { recursive: true });
      for (const id of ids) {
        const m = store.data.media && store.data.media[id];
        if (!m || !m.path || !fs.existsSync(m.path)) { skipped++; continue; }
        const dest = allocateDownloadPath(dir, m.name || path.basename(m.path));
        await fs.promises.copyFile(m.path, dest);
        try {
          const st = await fs.promises.stat(m.path);
          await fs.promises.utimes(dest, st.atime, st.mtime);
        } catch (err) {}
        copied++;
      }
    };

    if (groups.length) {
      const usedDirs = new Set();
      for (const g of groups) {
        let dirName = g.name;
        let idx = 2;
        while (usedDirs.has(dirName.toLowerCase())) dirName = `${g.name} (${idx++})`;
        usedDirs.add(dirName.toLowerCase());
        await copyListInto(g.ids, path.join(targetDir, dirName));
      }
    } else {
      await copyListInto(flatIds, targetDir);
    }
    return ok({ copied, skipped, targetDir, groupCount: groups.length });
  } catch (err) {
    console.error('[media:download] failed:', err);
    return fail((err && err.message) || '下载失败');
  }
});
/** 手动截取视频任意一帧设为视频封面（写入缩略图、清旧预览与人物头像缓存并置标志避免后台重覆盖）。 */
ipcMain.handle('media:setVideoCover', async (e, mediaId, jpegBase64) => {
  try {
    await store.ready;
    if (typeof mediaId !== 'string' || !/^[a-f0-9]{16}$/.test(mediaId)) return fail('无效的媒体 ID');
    const m = store.data.media && store.data.media[mediaId];
    if (!m) return fail('视频不存在');
    const b64 = String(jpegBase64 || '').replace(/^data:image\/\w+;base64,/, '');
    if (b64.length > 7 * 1024 * 1024) return fail('封面图片体积过大');
    const buf = Buffer.from(b64, 'base64');
    if (!buf || buf.length < 64 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
      return fail('截取封面画面无效（需为有效 JPEG 图片）');
    }

    const out = path.join(store.thumbPath, mediaId + '.jpg');
    await getScanner().writeFileAtomic(out, buf);
    try {
      const legacyPng = path.join(store.thumbPath, mediaId + '.png');
      if (fs.existsSync(legacyPng)) fs.unlinkSync(legacyPng);
    } catch (err) {}
    try {
      const prev = path.join(store.previewPath, mediaId + '.jpg');
      if (fs.existsSync(prev)) fs.unlinkSync(prev);
    } catch (err) {}
    try {
      const avDir = avatarDirPath();
      for (const k of [..._avatarCache.keys()]) {
        if (k.endsWith('_' + mediaId)) _avatarCache.delete(k);
      }
      if (fs.existsSync(avDir)) {
        for (const fn of fs.readdirSync(avDir)) {
          if (fn.endsWith('_' + mediaId + '.jpg')) {
            try { fs.unlinkSync(path.join(avDir, fn)); } catch (err) {}
          }
        }
      }
    } catch (err) {}

    forgetThumb(mediaId);
    m.customVideoCover = true;
    store.save();
    if (win && !win.isDestroyed()) win.webContents.send('thumb:ready', mediaId);
    return ok({ id: mediaId });
  } catch (err) {
    console.error('[media:setVideoCover] failed:', err);
    return fail((err && err.message) || '设置视频封面失败');
  }
});
/** 按需读取单张照片的完整拍摄参数（光圈/曝光/ISO/焦距），供灯箱信息面板显示。
 *  实时读原图，不需用户重新扫描媒体库。 */
ipcMain.handle('media:exif', async (e, id) => {
  const m = store.data.media[id];
  if (!m || !m.path || !fs.existsSync(m.path)) return ok(null);
  try {
    const ex = await getExifr().parse(m.path, {
      tiff: true, exif: true, translateValues: true,
      pick: ['FNumber', 'ApertureValue', 'ExposureTime', 'ISOSpeedRatings', 'ISO',
             'PhotographicSensitivity', 'FocalLength', 'FocalLengthIn35mmFormat']
    }) || {};
    const fn = Number(ex.FNumber ?? ex.ApertureValue) || 0;
    const et = Number(ex.ExposureTime) || 0;
    const iso = Number(ex.ISOSpeedRatings ?? ex.ISO ?? ex.PhotographicSensitivity) || 0;
    const fl = Number(ex.FocalLength) || 0;
    // 曝光时间格式化：>=1 秒显示「x s」，否则显示 1/N s
    let exposure = '';
    if (et > 0) exposure = et >= 1 ? `${(+et.toFixed(2))} s` : `1/${Math.round(1 / et)} s`;
    return ok({
      aperture: fn > 0 ? 'f/' + (+fn.toFixed(1)) : '',
      exposure,
      iso: iso > 0 ? String(iso) : '',
      focal: fl > 0 ? `${(+fl.toFixed(1))} mm` : ''
    });
  } catch (err) { return ok(null); }
});
// 按需生成灯箱预览图（长边 ~1920px）。用 OS 异步缩略图提供程序，
// 绝不在主进程同步解码整张 12~50MP 原图。
// 去重：hover 预热与点击详情可能同时请求同一张，合并为一次生成，避免重复开销。
const _previewInflight = new Map();
ipcMain.handle('preview:ensure', async (e, id) => {
  try {
    const m = store.data.media[id];
    if (!m || !m.path || !fs.existsSync(m.path)) return ok(null);
    const out = path.join(store.previewPath, id + '.jpg');
    // 已存在直接返回（磁盘缓存命中，最快路径）
    try { if (fs.existsSync(out) && fs.statSync(out).size > 0) return ok('papp://preview/' + id + '.jpg'); }
    catch (e) { /* fall through */ }
    // 视频也生成一帧预览图，用作灯箱高清 poster，点开即清晰首帧。
    // 若同一张正在生成中，复用同一个 Promise，不重复解码。
    let job = _previewInflight.get(id);
    if (!job) {
      job = (async () => {
        if (m.type === 'video' && m.hdr && m.hdr.isHdr && !isQuitting) {
          const res = await extractHdrVideoFrameSdr(m.path, 1920, 0.88);
          if (res && res.buf && res.buf.length) {
            await getScanner().writeFileAtomic(out, res.buf);
            return out;
          }
        }
        const pOut = await getScanner().makePreviewAsync(m.path, store.previewPath, id, 1920);
        if (pOut) return pOut;
        if (m.type === 'video' && !isQuitting) {
          const res = await extractHdrVideoFrameSdr(m.path, 1920, 0.88);
          if (res && res.buf && res.buf.length) {
            await getScanner().writeFileAtomic(out, res.buf);
            return out;
          }
        }
        return null;
      })()
        .catch(() => null)
        .finally(() => _previewInflight.delete(id));
      _previewInflight.set(id, job);
    }
    await job;
    if (fs.existsSync(out) && fs.statSync(out).size > 0) return ok('papp://preview/' + id + '.jpg');
    return ok(null);
  } catch (err) { return ok(null); }
});
function isVideoLike(m) { return (m.kinds || []).includes('video') || m.type === 'video'; }
// 离线地点分析：过滤无效坐标 + 按地级市聚类，供地点页两个模式使用。
// 全在内置坐标库上计算，不联网。结果按 id 缓存，扫描/导入后失效。
let _geoCache = null;
let _footprintCache = null;
ipcMain.handle('geo:places', () => {
  try {
    if (!_geoCache) {
      const media = Object.values(store.data.media || {}).filter(m => !m.trashed);
      _geoCache = getGeo().groupByCity(media);
      // 应用用户手动设置的城市首图（必须仍属于该城市，避免失效数据）
      const covers = store.data.cityCovers || {};
      for (const g of _geoCache.groups) {
        const custom = covers[g.key];
        if (custom && g.ids.includes(custom)) g.cover = custom;
      }
    }
    return ok(_geoCache);
  } catch (e) { return fail('地点分析失败'); }
});
// 设置某城市的封面：保存映射并更新地点缓存
ipcMain.handle('geo:setCityCover', (e, cityKey, mediaId) => {
  try {
    if (!_geoCache) {
      const media = Object.values(store.data.media || {}).filter(m => !m.trashed);
      _geoCache = getGeo().groupByCity(media);
    }
    const g = (_geoCache ? _geoCache.groups : []).find(x => x.key === cityKey);
    if (!g || !g.ids.includes(mediaId)) return fail('该照片不属于此城市');
    if (!store.data.cityCovers) store.data.cityCovers = {};
    store.data.cityCovers[cityKey] = mediaId;
    store.save();
    g.cover = mediaId;
    _footprintCache = null;
    return ok(mediaId);
  } catch (e) { return fail('设置封面失败'); }
});
ipcMain.handle('scene:covers', async () => {
  await store.ready;
  return ok(store.data.sceneCovers || {});
});
ipcMain.handle('scene:setCover', (e, sceneLabel, mediaId) => {
  const label = String(sceneLabel || '').trim();
  const m = store.data.media && store.data.media[mediaId];
  if (!label || !m || m.trashed) return fail('照片不存在');
  if (!store.data.sceneCovers) store.data.sceneCovers = {};
  store.data.sceneCovers[label] = mediaId;
  store.save();
  return ok({ label, mediaId });
});
ipcMain.handle('geo:footprint', () => {
  try {
    if (!_footprintCache) {
      const media = Object.values(store.data.media || {}).filter(m => !m.trashed);
      _footprintCache = getGeo().buildFootprintData(media, store.data.cityCovers || {});
    }
    return ok(_footprintCache);
  } catch (e) {
    appLog.warn('[geo:footprint]', e && e.message);
    return fail('足迹分析失败');
  }
});
ipcMain.handle('geo:cities', () => {
  try { return ok(require('./lib/cities.json')); }
  catch (e) { return ok([]); }
});
/** 离线/在线精确中文地址逆地理缓存（落盘 userData/geo-address-cache.json，同类坐标 0ms 秒出）。 */
let _geoAddrCache = null;
let _geoAddrSaveTimer = null;
function geoAddrCacheFile() { return path.join(store.userData, 'geo-address-cache.json'); }
function loadGeoAddrCache() {
  if (_geoAddrCache) return _geoAddrCache;
  _geoAddrCache = new Map();
  try {
    const f = geoAddrCacheFile();
    if (fs.existsSync(f)) {
      const obj = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (obj && typeof obj === 'object') {
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v === 'string' && v.trim()) _geoAddrCache.set(k, v.trim());
        }
      }
    }
  } catch (e) {}
  return _geoAddrCache;
}
function saveGeoAddrCacheDebounced() {
  if (_geoAddrSaveTimer) clearTimeout(_geoAddrSaveTimer);
  _geoAddrSaveTimer = setTimeout(() => {
    _geoAddrSaveTimer = null;
    try {
      if (!_geoAddrCache || !store) return;
      const obj = Object.fromEntries(_geoAddrCache.entries());
      const f = geoAddrCacheFile();
      const tmp = f + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
      fs.renameSync(tmp, f);
    } catch (e) {}
  }, 800);
}
function mainWgs84ToGcj02(lat, lon) {
  if (lon < 73.66 || lon > 135.05 || lat < 3.86 || lat > 53.55) return [lat, lon];
  const PI = Math.PI, A = 6378245.0, EE = 0.00669342162296594323;
  const x = lon - 105, y = lat - 35;
  let dLat = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  dLat += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
  dLat += (20 * Math.sin(y * PI) + 40 * Math.sin(y / 3 * PI)) * 2 / 3;
  dLat += (160 * Math.sin(y / 12 * PI) + 320 * Math.sin(y * PI / 30)) * 2 / 3;
  let dLon = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  dLon += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
  dLon += (20 * Math.sin(x * PI) + 40 * Math.sin(x / 3 * PI)) * 2 / 3;
  dLon += (150 * Math.sin(x / 12 * PI) + 300 * Math.sin(x / 30 * PI)) * 2 / 3;
  const rad = lat / 180 * PI;
  let magic = Math.sin(rad); magic = 1 - EE * magic * magic;
  const sq = Math.sqrt(magic);
  dLat = (dLat * 180) / ((A * (1 - EE)) / (magic * sq) * PI);
  dLon = (dLon * 180) / (A / sq * Math.cos(rad) * PI);
  return [lat + dLat, lon + dLon];
}
async function fetchJsonTimeout(url, headers = {}, timeoutMs = 4200) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; }
  finally { clearTimeout(t); }
}
/** 根据单张照片/视频的 WGS-84 经纬度精确解析中文详细地址（优先在线街道/区县/地标并本地持久化缓存，离线回退省市区县/国家）。 */
ipcMain.handle('geo:resolve', async (e, lat, lon) => {
  try {
    await store.ready;
    const la = Number(lat), lo = Number(lon);
    if (!Number.isFinite(la) || !Number.isFinite(lo)) return ok(null);
    const key = `${la.toFixed(4)},${lo.toFixed(4)}`;
    const cache = loadGeoAddrCache();
    if (cache.has(key)) {
      return ok({ label: cache.get(key), exact: true });
    }

    const s = (store.data && store.data.settings) || {};
    const [gLat, gLon] = mainWgs84ToGcj02(la, lo);
    let exactLabel = '';

    // 1) 腾讯位置服务逆地理编码（最精准的国内省市区街道+推荐地标）
    if (!exactLabel && s.tmapKey) {
      const j = await fetchJsonTimeout(
        `https://apis.map.qq.com/ws/geocoder/v1/?location=${gLat.toFixed(6)},${gLon.toFixed(6)}&key=${encodeURIComponent(s.tmapKey.trim())}&get_poi=0`
      );
      if (j && j.status === 0 && j.result) {
        const addr = String(j.result.address || '').trim();
        const rec = String((j.result.formatted_addresses && (j.result.formatted_addresses.recommend || j.result.formatted_addresses.standard_address)) || '').trim();
        if (addr && rec && !addr.includes(rec) && !rec.includes(addr)) {
          exactLabel = `${addr}（${rec}）`;
        } else {
          exactLabel = rec.length > addr.length ? rec : (addr || rec);
        }
      }
    }

    // 2) 高德 Web 服务逆地理编码兜底
    if (!exactLabel && s.amapKey) {
      const j = await fetchJsonTimeout(
        `https://restapi.amap.com/v3/geocode/regeo?key=${encodeURIComponent(s.amapKey.trim())}&location=${gLon.toFixed(6)},${gLat.toFixed(6)}&extensions=base`
      );
      if (j && j.status === '1' && j.regeocode && typeof j.regeocode.formatted_address === 'string' && j.regeocode.formatted_address.trim()) {
        exactLabel = j.regeocode.formatted_address.trim();
      }
    }

    // 3) 百度逆地理编码兜底
    if (!exactLabel && s.baiduKey) {
      const j = await fetchJsonTimeout(
        `https://api.map.baidu.com/reverse_geocoding/v3/?ak=${encodeURIComponent(s.baiduKey.trim())}&output=json&coordtype=wgs84ll&location=${la.toFixed(6)},${lo.toFixed(6)}`
      );
      if (j && j.status === 0 && j.result && j.result.formatted_address) {
        exactLabel = String(j.result.formatted_address).trim();
      }
    }

    // 4) OpenStreetMap Nominatim 中文精确地址兜底（覆盖海外及未开通 Web 服务的 Key）
    if (!exactLabel) {
      const j = await fetchJsonTimeout(
        `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${la.toFixed(6)}&lon=${lo.toFixed(6)}&accept-language=zh-CN&zoom=18`,
        { 'User-Agent': 'PhotosApp/1.0 (LocalDesktopPhotoManager)' }
      );
      if (j && j.address) {
        const a = j.address;
        const parts = [];
        const pushUnique = v => {
          const t = String(v || '').trim();
          if (t && !parts.some(p => p === t || p.includes(t))) parts.push(t);
        };
        if (a.country && a.country !== '中国' && a.country !== '中华人民共和国') pushUnique(a.country);
        pushUnique(a.state || a.province || a.region);
        pushUnique(a.city || a.prefecture || a.state_district);
        pushUnique(a.county || a.city_district || a.district);
        pushUnique(a.town || a.suburb || a.neighbourhood || a.village);
        pushUnique(a.road || a.pedestrian);
        pushUnique(a.house_number);
        const poi = String(j.name || a.tourism || a.amenity || a.leisure || '').trim();
        const joined = parts.join('');
        if (joined) {
          exactLabel = (poi && !joined.includes(poi)) ? `${joined}（${poi}）` : joined;
        } else if (j.display_name) {
          exactLabel = String(j.display_name).split(',').map(x => x.trim()).filter(Boolean).reverse().join('');
        }
      }
    }

    if (exactLabel) {
      if (cache.size >= 8000) cache.delete(cache.keys().next().value);
      cache.set(key, exactLabel);
      saveGeoAddrCacheDebounced();
      return ok({ label: exactLabel, exact: true });
    }

    // 5) 离线兜底：高精度省/市 + 区县锚点或国家
    const geo = getGeo();
    if (typeof geo.nearestCity === 'function') {
      const c = geo.nearestCity(la, lo, 250);
      if (c && c.n) {
        const label = (c.p && c.p !== c.n.replace(/市$/, '')) ? `${c.p} · ${c.n}` : c.n;
        return ok({ country: '中国', province: c.p || '', city: c.n, label, exact: false });
      }
    }
    if (typeof geo.countryAt === 'function') {
      const ct = geo.countryAt(la, lo);
      if (ct && (ct.n || ct.en)) return ok({ country: ct.n || ct.en, province: '', city: '', label: ct.n || ct.en, exact: false });
    }
    return ok(null);
  } catch (e) { return ok(null); }
});
function invalidateGeoCache() { _geoCache = null; _footprintCache = null; }
ipcMain.handle('media:import', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: '导入照片和视频',
    filters: [{
      name: '图片和视频',
      extensions: ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'heic', 'heif', 'tif', 'tiff',
        'mp4', 'mov', 'm4v', 'avi', 'mkv', 'webm', 'cr2', 'cr3', 'nef', 'arw', 'dng']
    }],
    properties: ['openFile', 'multiSelections']
  });
  if (res.canceled || !res.filePaths.length) return ok(null);
  // ensure an import library exists
  let lib = store.data.libraries.find(l => l.name === '导入的照片');
  if (!lib) { lib = { id: uid('lib'), path: path.dirname(res.filePaths[0]), name: '导入的照片' }; store.data.libraries.push(lib); }
  const scanner = getScanner();
  let added = 0;
  for (const file of res.filePaths) {
    const id = scanner.idFor(file);
    if (store.data.media[id]) continue;
    let st; try { st = fs.statSync(file); } catch (e) { continue; }
    const meta = await scanner.readMeta(file);
    const type = scanner.typeOf(file);
    const ext = scanner.extOf(file);
    const kinds = scanner.classify(path.basename(file), meta, type);
    let liveInfo = null;
    if (type === 'image' && scanner.LIVE_EXT.has(ext) && st.size >= 120000) {
      liveInfo = await scanner.detectEmbeddedMotionPhotoAsync(file, st.size);
      if (liveInfo && !kinds.includes('live')) kinds.push('live');
    }
    store.data.media[id] = {
      id, path: file, rel: path.basename(file), name: path.basename(file),
      ext, size: st.size, mtime: st.mtime.toISOString(),
      width: meta.width, height: meta.height, date: meta.date || st.mtime.toISOString(),
      type, orientation: meta.orientation, camera: meta.camera, location: meta.location,
      duration: meta.duration || 0, ...(meta.fps > 0 ? { fps: meta.fps } : {}), rating: meta.rating, favorite: false, tags: [], albums: [], person: null,
      trashed: false, trashTime: null, libId: lib.id, kinds,
      ...(meta.hdr && meta.hdr.isHdr ? { hdr: meta.hdr } : {}),
      ...(liveInfo ? { liveVideoOffset: liveInfo.offset, liveVideoLength: liveInfo.length } : {}),
      addedAt: new Date().toISOString()
    };
    await makeMediaThumbAsync(file, store.thumbPath, 460, meta.hdr && meta.hdr.isHdr ? meta.hdr : null);
    added++;
  }
  scanner.linkPairedLivePhotos(store.data.media);
  store.save();
  invalidateGeoCache();
  return ok(added);
});

async function copyAndIndexToLibrary(src, targetDir, lib, scanner) {
  if (!src || !fs.existsSync(src)) return 0;
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
  let dest = src;
  const targetDirNorm = path.resolve(targetDir).toLowerCase();
  const srcDirNorm = path.resolve(path.dirname(src)).toLowerCase();
  if (srcDirNorm !== targetDirNorm) {
    const parsed = path.parse(src);
    dest = path.join(targetDir, parsed.base);
    let idx = 1;
    while (fs.existsSync(dest)) {
      dest = path.join(targetDir, `${parsed.name}_${idx++}${parsed.ext}`);
    }
    await fs.promises.copyFile(src, dest);
    try {
      const srcSt = await fs.promises.stat(src);
      await fs.promises.utimes(dest, srcSt.atime, srcSt.mtime);
    } catch (err) {}
  }
  const id = scanner.idFor(dest);
  let st; try { st = fs.statSync(dest); } catch (err) { return 0; }
  if (!store.data.media[id]) {
    const meta = await scanner.readMeta(dest);
    const type = scanner.typeOf(dest);
    if (!type) return 0;
    const ext = scanner.extOf(dest);
    const kinds = scanner.classify(path.basename(dest), meta, type);
    let liveInfo = null;
    if (type === 'image' && scanner.LIVE_EXT.has(ext) && st.size >= 120000) {
      liveInfo = await scanner.detectEmbeddedMotionPhotoAsync(dest, st.size);
      if (liveInfo && !kinds.includes('live')) kinds.push('live');
    }
    store.data.media[id] = {
      id, path: dest, rel: path.relative(lib.path, dest), name: path.basename(dest),
      ext, size: st.size, mtime: st.mtime.toISOString(),
      width: meta.width, height: meta.height, date: meta.date || st.mtime.toISOString(),
      type, orientation: meta.orientation, camera: meta.camera, location: meta.location,
      duration: meta.duration || 0, ...(meta.fps > 0 ? { fps: meta.fps } : {}), rating: meta.rating, favorite: false, tags: [], albums: [], person: null,
      trashed: false, trashTime: null, libId: lib.id, kinds,
      ...(meta.hdr && meta.hdr.isHdr ? { hdr: meta.hdr } : {}),
      ...(liveInfo ? { liveVideoOffset: liveInfo.offset, liveVideoLength: liveInfo.length } : {}),
      addedAt: new Date().toISOString()
    };
    await makeMediaThumbAsync(dest, store.thumbPath, 460, meta.hdr && meta.hdr.isHdr ? meta.hdr : null);
    return 1;
  }
  if (store.data.media[id].trashed) {
    store.data.media[id].trashed = false;
    store.data.media[id].trashTime = null;
    return 1;
  }
  return 0;
}

/** 上传文件到配置的上传文件夹（默认回退主文件夹）并立即入库与同步文件夹映射。 */
ipcMain.handle('media:uploadFiles', async () => {
  try {
    await store.ready;
    const lib = getBackupLibrary();
    if (!lib || !lib.path) return fail('请先在「设置 → 媒体库」添加照片文件夹并设置上传文件夹');
    if (!fs.existsSync(lib.path)) fs.mkdirSync(lib.path, { recursive: true });
    const res = await dialog.showOpenDialog(win, {
      title: `上传文件到上传文件夹「${lib.name || path.basename(lib.path)}」`,
      filters: [{
        name: '图片和视频',
        extensions: ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'heic', 'heif', 'tif', 'tiff',
          'mp4', 'mov', 'm4v', 'avi', 'mkv', 'webm', 'cr2', 'cr3', 'nef', 'arw', 'dng']
      }],
      properties: ['openFile', 'multiSelections']
    });
    if (res.canceled || !res.filePaths.length) return ok(null);
    const scanner = getScanner();
    let added = 0;
    for (const src of res.filePaths) {
      added += await copyAndIndexToLibrary(src, lib.path, lib, scanner);
    }
    scanner.linkPairedLivePhotos(store.data.media);
    syncFolderAlbumsForLib(lib);
    store.save();
    invalidateGeoCache();
    return ok({ added, targetDir: lib.path, libName: lib.name || path.basename(lib.path) });
  } catch (err) {
    console.error('[media:uploadFiles] failed:', err);
    return fail(err && err.message || '上传文件失败');
  }
});

/** 上传文件夹（含子目录内所有照片/视频）到配置的上传文件夹并立即入库与同步文件夹映射。 */
ipcMain.handle('media:uploadFolder', async () => {
  try {
    await store.ready;
    const lib = getBackupLibrary();
    if (!lib || !lib.path) return fail('请先在「设置 → 媒体库」添加照片文件夹并设置上传文件夹');
    if (!fs.existsSync(lib.path)) fs.mkdirSync(lib.path, { recursive: true });
    const res = await dialog.showOpenDialog(win, {
      title: `上传文件夹到上传文件夹「${lib.name || path.basename(lib.path)}」`,
      properties: ['openDirectory', 'multiSelections']
    });
    if (res.canceled || !res.filePaths.length) return ok(null);
    const scanner = getScanner();
    const libNorm = path.resolve(lib.path).toLowerCase();
    let added = 0, folders = 0;

    for (const srcRoot of res.filePaths) {
      if (!fs.existsSync(srcRoot)) continue;
      const srcNorm = path.resolve(srcRoot).toLowerCase();
      // 防止将上传文件夹本身或其父目录递归复制到自身内部
      if (srcNorm === libNorm || libNorm.startsWith(srcNorm + path.sep)) {
        continue;
      }
      const rootName = path.basename(srcRoot) || '上传文件夹';
      const files = [];
      await scanner.walkAsync(srcRoot, f => files.push(f));
      if (!files.length) continue;
      folders++;
      for (const f of files) {
        const relDir = path.dirname(path.relative(srcRoot, f));
        const destDir = relDir && relDir !== '.'
          ? path.join(lib.path, rootName, relDir)
          : path.join(lib.path, rootName);
        added += await copyAndIndexToLibrary(f, destDir, lib, scanner);
      }
    }
    scanner.linkPairedLivePhotos(store.data.media);
    syncFolderAlbumsForLib(lib);
    store.save();
    invalidateGeoCache();
    return ok({ added, folders, targetDir: lib.path, libName: lib.name || path.basename(lib.path) });
  } catch (err) {
    console.error('[media:uploadFolder] failed:', err);
    return fail(err && err.message || '上传文件夹失败');
  }
});

/** 导入本机照片/视频到指定文件夹相册对应的真实磁盘目录下，并立即入库与同步该文件夹相册。 */
ipcMain.handle('media:importToFolder', async (e, folderAlbumId) => {
  try {
    const al = (store.data.albums || []).find(a => a.id === folderAlbumId && a.rule && a.rule.type === 'folder');
    if (!al) return fail('目标文件夹不存在');
    const lib = (store.data.libraries || []).find(l => l.id === al.rule.libId);
    if (!lib || !lib.path) return fail('所属媒体库不存在');
    const sub = al.rule.sub || '';
    const targetDir = sub ? path.join(lib.path, ...sub.split('/')) : lib.path;
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });

    const res = await dialog.showOpenDialog(win, {
      title: `导入照片/视频到「${sub ? sub.split('/').pop() : (lib.name || '根目录')}」`,
      filters: [{
        name: '图片和视频',
        extensions: ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'heic', 'heif', 'tif', 'tiff',
          'mp4', 'mov', 'm4v', 'avi', 'mkv', 'webm', 'cr2', 'cr3', 'nef', 'arw', 'dng']
      }],
      properties: ['openFile', 'multiSelections']
    });
    if (res.canceled || !res.filePaths.length) return ok(null);

    const scanner = getScanner();
    const targetDirNorm = path.resolve(targetDir).toLowerCase();
    let added = 0;

    for (const src of res.filePaths) {
      if (!fs.existsSync(src)) continue;
      let dest = src;
      const srcDirNorm = path.resolve(path.dirname(src)).toLowerCase();
      if (srcDirNorm !== targetDirNorm) {
        const parsed = path.parse(src);
        dest = path.join(targetDir, parsed.base);
        let idx = 1;
        while (fs.existsSync(dest)) {
          dest = path.join(targetDir, `${parsed.name}_${idx++}${parsed.ext}`);
        }
        await fs.promises.copyFile(src, dest);
        try {
          const srcSt = await fs.promises.stat(src);
          await fs.promises.utimes(dest, srcSt.atime, srcSt.mtime);
        } catch (err) {}
      }

      const id = scanner.idFor(dest);
      let st; try { st = fs.statSync(dest); } catch (err) { continue; }
      if (!store.data.media[id]) {
        const meta = await scanner.readMeta(dest);
        const type = scanner.typeOf(dest);
        const ext = scanner.extOf(dest);
        const kinds = scanner.classify(path.basename(dest), meta, type);
        let liveInfo = null;
        if (type === 'image' && scanner.LIVE_EXT.has(ext) && st.size >= 120000) {
          liveInfo = await scanner.detectEmbeddedMotionPhotoAsync(dest, st.size);
          if (liveInfo && !kinds.includes('live')) kinds.push('live');
        }
        store.data.media[id] = {
          id, path: dest, rel: path.relative(lib.path, dest), name: path.basename(dest),
          ext, size: st.size, mtime: st.mtime.toISOString(),
          width: meta.width, height: meta.height, date: meta.date || st.mtime.toISOString(),
          type, orientation: meta.orientation, camera: meta.camera, location: meta.location,
          duration: meta.duration || 0, ...(meta.fps > 0 ? { fps: meta.fps } : {}), rating: meta.rating, favorite: false, tags: [], albums: [], person: null,
          trashed: false, trashTime: null, libId: lib.id, kinds,
          ...(meta.hdr && meta.hdr.isHdr ? { hdr: meta.hdr } : {}),
          ...(liveInfo ? { liveVideoOffset: liveInfo.offset, liveVideoLength: liveInfo.length } : {}),
          addedAt: new Date().toISOString()
        };
        await makeMediaThumbAsync(dest, store.thumbPath, 460, meta.hdr && meta.hdr.isHdr ? meta.hdr : null);
        added++;
      } else if (store.data.media[id].trashed) {
        store.data.media[id].trashed = false;
        store.data.media[id].trashTime = null;
        added++;
      }
    }

    scanner.linkPairedLivePhotos(store.data.media);
    syncFolderAlbumsForLib(lib);
    store.save();
    invalidateGeoCache();
    return ok({ added, albums: store.data.albums, targetDir });
  } catch (err) {
    console.error('[media:importToFolder] failed:', err);
    return fail(err && err.message || '导入到文件夹失败');
  }
});

/** 批量设置收藏映射（不改动磁盘原始文件路径）。 */
ipcMain.handle('media:setFavoriteBatch', (e, ids, fav = true) => {
  const list = Array.isArray(ids) ? ids : [];
  let changed = 0;
  for (const id of list) {
    const m = store.data.media[id];
    if (m && !m.trashed) {
      if (!!m.favorite !== !!fav) changed++;
      m.favorite = !!fav;
    }
  }
  store.save();
  return ok({ changed, total: list.length });
});

/** 新增自定义场景分类：把场景名映射到所选时间轴照片（不改动原文件）。 */
ipcMain.handle('scene:addCustom', (e, sceneName, ids) => {
  const name = String(sceneName || '').trim();
  if (!name) return fail('请输入场景名称');
  const list = Array.isArray(ids) ? ids : [];
  if (!list.length) return fail('请至少选择一张照片或视频');
  let added = 0;
  for (const id of list) {
    const m = store.data.media[id];
    if (!m || m.trashed) continue;
    if (!Array.isArray(m.aiScenes)) m.aiScenes = [];
    if (!m.aiScenes.includes(name)) {
      m.aiScenes.push(name);
      added++;
    }
  }
  store.save();
  return ok({ name, added, total: list.length });
});

/* -------- 文件夹 → 按实际直接包含照片/视频的各级目录同步相册（幂等同步） --------
 * 规则：
 *  1) 无论目录嵌套多少层（根目录 / 子文件夹 / 多级子文件夹），只要该文件夹「直接」包含照片或视频，
 *     就并排展示在「文件夹」视图中；仅含下级子文件夹、自身无直接媒体文件的中间层目录不显示。
 *  2) 每个文件夹相册只包含该目录自身的直接媒体，不包含其子文件夹的内容。
 *  3) 相册 rule={type:'folder', libId, sub}，sub 为相对根的目录路径（'' = 根目录直属文件）。
 *  4) 支持传入单个 libId，或传 null/'__all__' 一次同步全部媒体库。 */
function syncFolderAlbumsForLib(lib) {
  const libId = lib.id;
  const norm = p => String(p).replace(/\\/g, '/');
  const root = norm(lib.path).replace(/\/+$/, '');
  const rootPrefixLow = (root + '/').toLowerCase();
  const all = Object.values(store.data.media).filter(m => {
    if (!m || m.trashed || !m.path) return false;
    if (m.libId === libId) return true;
    return norm(m.path).toLowerCase().startsWith(rootPrefixLow);
  });

  // 按「文件直接所在的目录（含多层嵌套）」精确归组，绝不把子文件夹内容并入上级目录
  const groups = new Map();
  for (const m of all) {
    const mp = norm(m.path);
    const mpLow = mp.toLowerCase();
    if (!mpLow.startsWith(rootPrefixLow)) continue;
    const rest = mp.slice(root.length + 1);
    const lastSlash = rest.lastIndexOf('/');
    const sub = lastSlash >= 0 ? rest.slice(0, lastSlash) : ''; // '' = 根目录直属文件
    if (!groups.has(sub)) groups.set(sub, []);
    groups.get(sub).push(m);
  }

  let created = 0, updated = 0;
  const keepAlbumIds = new Set();

  for (const [sub, items] of groups) {
    if (!items.length) continue;
    // 文件夹内部照片按拍摄时间倒序，封面四宫格自然展示该文件夹最新的照片
    items.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    const ids = items.map(m => m.id);
    const idSet = new Set(ids);

    let a = store.data.albums.find(x => x.rule && x.rule.type === 'folder' && x.rule.libId === libId && x.rule.sub === sub);
    const displayName = sub ? sub.split('/').pop() : (lib.name || path.basename(lib.path) || '根目录');
    if (!a) {
      a = {
        id: uid('alb'),
        name: displayName,
        cover: ids[0] || null,
        photos: ids,
        smart: true,
        rule: { type: 'folder', libId, sub },
        createdAt: new Date().toISOString()
      };
      store.data.albums.push(a);
      created++;
    } else {
      // 精确替换（而非旧版累加合并），确保不包含已移走或下级子文件夹的内容
      const prevIds = Array.isArray(a.photos) ? a.photos : [];
      for (const oldId of prevIds) {
        if (!idSet.has(oldId)) {
          const om = store.data.media[oldId];
          if (om && Array.isArray(om.albums)) om.albums = om.albums.filter(aid => aid !== a.id);
        }
      }
      a.name = displayName;
      a.photos = ids;
      if (Array.isArray(a.customCovers)) {
        a.customCovers = a.customCovers.filter(id => idSet.has(id)).slice(0, 4);
      }
      if (!a.cover || !idSet.has(a.cover)) {
        a.cover = (Array.isArray(a.customCovers) && a.customCovers[0]) || ids[0] || null;
      }
    }
    keepAlbumIds.add(a.id);
    for (const id of ids) {
      const m = store.data.media[id];
      if (m) {
        if (!Array.isArray(m.albums)) m.albums = [];
        if (!m.albums.includes(a.id)) m.albums.push(a.id);
      }
    }
    updated++;
  }

  // 清除该库下不再直接包含任何照片/视频的空目录/纯父级目录相册
  const staleIds = new Set();
  store.data.albums = (store.data.albums || []).filter(a => {
    if (a.rule && a.rule.type === 'folder' && a.rule.libId === libId && !keepAlbumIds.has(a.id)) {
      staleIds.add(a.id);
      return false;
    }
    return true;
  });
  if (staleIds.size) {
    for (const m of Object.values(store.data.media)) {
      if (m && Array.isArray(m.albums)) m.albums = m.albums.filter(aid => !staleIds.has(aid));
    }
  }
  return { created, updated };
}

ipcMain.handle('folder:syncAlbums', (e, libId) => {
  try {
    const libs = store.data.libraries || [];
    const targets = (!libId || libId === '__all__')
      ? libs
      : libs.filter(l => l.id === libId);
    if (!targets.length) return fail('媒体库不存在');
    let created = 0, updated = 0;
    for (const lib of targets) {
      const r = syncFolderAlbumsForLib(lib);
      created += r.created;
      updated += r.updated;
    }
    store.save();
    return ok({ created, updated, albums: store.data.albums });
  } catch (e) { return fail('按文件夹创建相册失败'); }
});

/* ------------------------------- albums ----------------------------- */
ipcMain.handle('album:list', async () => {
  await store.ready;
  let dirty = false;
  const list = store.data.albums || [];
  const baseTs = Date.now() - (list.length * 1000);
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a && !a.createdAt) {
      a.createdAt = new Date(baseTs + i * 1000).toISOString();
      dirty = true;
    }
  }
  if (dirty) store.save();
  return ok(list);
});
ipcMain.handle('album:create', (e, name, smart, rule) => {
  // 禁止外部通过 album:create 伪造 folder 类型规则指向任意磁盘目录
  const safeRule = (rule && typeof rule === 'object' && rule.type !== 'folder') ? rule : null;
  const album = {
    id: uid('alb'),
    name: String(name || '新建相册').trim().slice(0, 120) || '新建相册',
    cover: null,
    photos: [],
    smart: !!(smart && safeRule),
    rule: safeRule,
    createdAt: new Date().toISOString()
  };
  store.data.albums.push(album); store.save(); return ok(album);
});
ipcMain.handle('album:rename', (e, id, name) => {
  const a = store.data.albums.find(x => x.id === id); if (!a) return fail('相册不存在');
  a.name = name; store.save(); return ok(a);
});
ipcMain.handle('album:delete', (e, id) => {
  store.data.albums = store.data.albums.filter(a => a.id !== id);
  for (const m of Object.values(store.data.media)) m.albums = m.albums.filter(x => x !== id);
  store.save(); return ok(true);
});
ipcMain.handle('album:addPhotos', (e, albumId, ids) => {
  const a = store.data.albums.find(x => x.id === albumId); if (!a) return fail('相册不存在');
  for (const id of ids) {
    if (!a.photos.includes(id)) a.photos.push(id);
    const m = store.data.media[id]; if (m && !m.albums.includes(albumId)) m.albums.push(albumId);
  }
  if (!a.cover && ids.length) a.cover = ids[0];
  store.save(); return ok(a);
});
ipcMain.handle('album:removePhotos', (e, albumId, ids) => {
  const a = store.data.albums.find(x => x.id === albumId); if (!a) return fail('相册不存在');
  a.photos = a.photos.filter(id => !ids.includes(id));
  for (const id of ids) { const m = store.data.media[id]; if (m) m.albums = m.albums.filter(x => x !== albumId); }
  if (a.cover && ids.includes(a.cover)) { a.cover = a.photos[0] || null; a.customCover = false; }
  store.save(); return ok(a);
});
ipcMain.handle('album:setCover', (e, albumId, photoId) => {
  const a = store.data.albums.find(x => x.id === albumId); if (!a) return fail('相册不存在');
  const m = store.data.media && store.data.media[photoId];
  if (!m || m.trashed) return fail('照片不存在');
  a.cover = photoId;
  a.customCover = true;
  store.save(); return ok(a);
});
/** 文件夹-具体文件夹设置多格封面（1~4 张，按选择顺序排在最前并滚动顶掉旧封面尾部）：
 *  - folderAlbumId: 文件夹相册 ID
 *  - selectedIds: 按用户选择先后顺序排列的 1~4 个媒体 ID（照片或视频均可） */
ipcMain.handle('folder:setCovers', (e, folderAlbumId, selectedIds) => {
  const a = (store.data.albums || []).find(x => x.id === folderAlbumId && x.rule && x.rule.type === 'folder');
  if (!a) return fail('文件夹不存在');
  const activeMedia = (a.photos || [])
    .map(id => store.data.media && store.data.media[id])
    .filter(m => m && !m.trashed)
    .sort((x, y) => (y.date || '').localeCompare(x.date || ''));
  const defaultIds = activeMedia.map(m => m.id);
  const activeSet = new Set(defaultIds);
  const maxSlots = Math.min(4, defaultIds.length);
  if (maxSlots === 0) return fail('文件夹内没有可用照片或视频');

  const picked = [];
  for (const id of (Array.isArray(selectedIds) ? selectedIds : [])) {
    if (activeSet.has(id) && !picked.includes(id)) {
      picked.push(id);
      if (picked.length >= 4) break;
    }
  }
  if (!picked.length) return fail('请先选择该文件夹内的照片或视频');

  // 当前展示的封面序列（优先已存 customCovers，不足部分按默认拍摄时间倒序补齐到 maxSlots 个）
  const curCovers = [];
  if (Array.isArray(a.customCovers)) {
    for (const id of a.customCovers) {
      if (activeSet.has(id) && !curCovers.includes(id)) curCovers.push(id);
    }
  }
  for (const id of defaultIds) {
    if (curCovers.length >= maxSlots) break;
    if (!curCovers.includes(id)) curCovers.push(id);
  }

  // 新选择的按选择顺序排在最前，原来未在本次重选内的依次顺延滚动、超出 maxSlots 部分淘汰
  const nextCovers = [...picked, ...curCovers.filter(id => !picked.includes(id))].slice(0, maxSlots);
  a.customCovers = nextCovers;
  a.cover = nextCovers[0] || a.cover;
  store.save();
  return ok(a);
});

/* ------------------------------- people ----------------------------- */
// 渲染层不需要 512 维质心向量，过滤掉 centroid/centroidV2 以减少 IPC 序列化开销
ipcMain.handle('people:list', async () => {
  await store.ready;
  return ok((store.data.people || []).map(p => ({
    id: p.id, name: p.name, cover: p.cover, photos: p.photos,
    hidden: p.hidden, aiGenerated: p.aiGenerated, createdAt: p.createdAt
  })));
});
ipcMain.handle('person:create', (e, name, ids) => {
  const p = { id: uid('per'), name: name || '未命名人物', cover: ids && ids[0] ? ids[0] : null, photos: ids || [], hidden: false, createdAt: new Date().toISOString() };
  store.data.people.push(p);
  for (const id of p.photos) { const m = store.data.media[id]; if (m) m.person = p.id; }
  store.save(); return ok(p);
});
ipcMain.handle('person:rename', (e, id, name) => {
  const p = store.data.people.find(x => x.id === id); if (!p) return fail('人物不存在');
  p.name = name; store.save(); return ok(p);
});
ipcMain.handle('person:delete', (e, id) => {
  store.data.people = store.data.people.filter(p => p.id !== id);
  for (const m of Object.values(store.data.media)) {
    if (m.person === id) m.person = null;
    if (m.aiPerson === id) delete m.aiPerson;
    if (Array.isArray(m.aiPeople) && m.aiPeople.includes(id)) {
      m.aiPeople = m.aiPeople.filter(pid => pid !== id);
      if (!m.aiPeople.length) delete m.aiPeople;
    }
  }
  clearAvatarCache();
  store.save(); return ok(true);
});
ipcMain.handle('person:toggleHidden', (e, id) => {
  const p = store.data.people.find(x => x.id === id); if (!p) return fail('人物不存在');
  p.hidden = !p.hidden; store.save(); return ok(p);
});
ipcMain.handle('person:batchHide', (e, ids) => {
  const set = new Set(Array.isArray(ids) ? ids : []);
  let count = 0;
  for (const p of (store.data.people || [])) {
    if (set.has(p.id)) { p.hidden = true; count++; }
  }
  store.save();
  return ok({ count });
});
ipcMain.handle('person:merge', (e, ids, newName) => {
  const ordered = [...new Set((Array.isArray(ids) ? ids : []).filter(Boolean))];
  if (ordered.length < 2) return fail('至少选择 2 位人物才能合并');
  const targets = ordered.map(id => (store.data.people || []).find(p => p.id === id)).filter(Boolean);
  if (targets.length < 2) return fail('所选人物不存在');
  const keep = targets[0];
  const dropSet = new Set(targets.slice(1).map(p => p.id));
  const mergedPhotos = new Set(Array.isArray(keep.photos) ? keep.photos : []);
  for (const other of targets.slice(1)) {
    for (const pid of (other.photos || [])) mergedPhotos.add(pid);
  }
  for (const m of Object.values(store.data.media || {})) {
    if (!m) continue;
    let touched = false;
    if (m.person && dropSet.has(m.person)) { m.person = keep.id; touched = true; }
    if (m.aiPerson && dropSet.has(m.aiPerson)) { m.aiPerson = keep.id; touched = true; }
    if (Array.isArray(m.aiPeople)) {
      let changed = false;
      const next = [];
      for (const pid of m.aiPeople) {
        const mapped = dropSet.has(pid) ? keep.id : pid;
        if (mapped !== pid) changed = true;
        if (!next.includes(mapped)) next.push(mapped);
      }
      if (changed) { m.aiPeople = next; touched = true; }
    }
    if (touched) mergedPhotos.add(m.id);
  }
  keep.name = String(newName || '').trim() || keep.name;
  keep.photos = Array.from(mergedPhotos);
  if (!keep.cover || !mergedPhotos.has(keep.cover)) keep.cover = keep.photos[0] || null;
  store.data.people = (store.data.people || []).filter(p => !dropSet.has(p.id));
  clearAvatarCache();
  store.save();
  return ok({ person: keep, mergedCount: targets.length });
});
ipcMain.handle('person:addPhotos', (e, id, ids) => {
  const p = store.data.people.find(x => x.id === id); if (!p) return fail('人物不存在');
  for (const mid of ids) {
    if (!p.photos.includes(mid)) p.photos.push(mid);
    const m = store.data.media[mid]; if (m) m.person = id;
  }
  if (!p.cover && ids.length) p.cover = ids[0];
  store.save(); return ok(p);
});
ipcMain.handle('person:removePhotos', (e, id, ids) => {
  const p = store.data.people.find(x => x.id === id); if (!p) return fail('人物不存在');
  p.photos = p.photos.filter(x => !ids.includes(x));
  for (const mid of ids) { const m = store.data.media[mid]; if (m && m.person === id) m.person = null; }
  if (p.cover && ids.includes(p.cover)) p.cover = p.photos[0] || null;
  store.save(); return ok(p);
});
ipcMain.handle('person:setCover', (e, id, mediaId) => {
  const p = (store.data.people || []).find(x => x.id === id);
  const m = store.data.media && store.data.media[mediaId];
  if (!p) return fail('人物不存在');
  if (!m || m.trashed) return fail('照片不存在');
  p.cover = mediaId;
  clearAvatarCache();
  store.save();
  return ok(p);
});

/* -------------------------------- tags ------------------------------ */
ipcMain.handle('tag:list', async () => {
  await store.ready;
  let dirty = false;
  const baseTs = Date.now() - (store.data.tags.length * 1000);
  for (let i = 0; i < store.data.tags.length; i++) {
    const t = store.data.tags[i];
    if (t && !t.createdAt) {
      t.createdAt = new Date(baseTs + i * 1000).toISOString();
      dirty = true;
    }
  }
  if (dirty) store.save();
  return ok(store.data.tags);
});
ipcMain.handle('tag:create', (e, name) => {
  const existing = store.data.tags.find(t => t.name === name);
  if (existing) return ok(existing);
  const palette = ['#5B8FF9', '#61DDAA', '#F6BD16', '#7262FD', '#F08BB4', '#65789B'];
  const tag = {
    id: uid('tag'),
    name,
    color: palette[store.data.tags.length % palette.length],
    createdAt: new Date().toISOString()
  };
  store.data.tags.push(tag); store.save(); return ok(tag);
});
ipcMain.handle('tag:rename', (e, id, name) => {
  const n = String(name || '').trim();
  if (!n) return fail('标签名称不能为空');
  const t = (store.data.tags || []).find(x => x.id === id);
  if (!t) return fail('标签不存在');
  const dup = (store.data.tags || []).find(x => x.id !== id && x.name === n);
  if (dup) return fail('已存在同名标签');
  t.name = n;
  store.save();
  return ok(t);
});
ipcMain.handle('tag:delete', (e, id) => {
  store.data.tags = store.data.tags.filter(t => t.id !== id);
  for (const m of Object.values(store.data.media)) m.tags = m.tags.filter(x => x !== id);
  store.save(); return ok(true);
});
ipcMain.handle('tag:setCover', (e, id, mediaId) => {
  const t = (store.data.tags || []).find(x => x.id === id);
  const m = store.data.media && store.data.media[mediaId];
  if (!t) return fail('标签不存在');
  if (!m || m.trashed) return fail('照片不存在');
  t.cover = mediaId;
  store.save();
  return ok(t);
});
ipcMain.handle('tag:addPhotos', (e, tagId, ids) => {
  const t = (store.data.tags || []).find(x => x.id === tagId);
  if (!t) return fail('标签不存在');
  let added = 0;
  for (const id of (Array.isArray(ids) ? ids : [])) {
    const m = store.data.media && store.data.media[id];
    if (!m || m.trashed) continue;
    if (!Array.isArray(m.tags)) m.tags = [];
    if (!m.tags.includes(tagId)) {
      m.tags.push(tagId);
      added++;
    }
  }
  store.save();
  return ok({ tagId, added });
});
ipcMain.handle('media:toggleTag', (e, id, tagId) => {
  const m = store.data.media[id]; if (!m) return fail('照片不存在');
  m.tags = m.tags.includes(tagId) ? m.tags.filter(t => t !== tagId) : [...m.tags, tagId];
  store.save(); return ok(m.tags);
});

/* ------------------------------ settings ---------------------------- */
ipcMain.handle('theme:get', async () => {
  await store.ready;
  const mode = normalizeThemeMode(store.data.settings && store.data.settings.theme);
  return ok({ mode, dark: !!nativeTheme.shouldUseDarkColors });
});
const ALLOWED_SETTINGS_KEYS = new Set([
  'density', 'defaultDensity', 'viewDensities', 'sort', 'viewSorts', 'theme', 'view',
  'sidebarCollapsed',
  'autoScan', 'autoLaunch', 'startMinimized', 'slideshowInterval', 'videoAutoplay',
  'videoVolume', 'videoMuted', 'aiSearch', 'showHidden', 'perfMode',
  'faceConfidence', 'faceMinPhotos', 'faceSimilarity',
  'tmapKey', 'amapKey', 'baiduKey', 'mapProvider', 'mapStyle', 'mapView', 'mapKeyNoticeShown'
]);
const WEB_FORBIDDEN_SETTINGS_KEYS = new Set([
  'webEnabled', 'webPort', 'webHttpsPort', 'webAllowPublic', 'webWhitelist',
  'autoLaunch', 'startMinimized', 'perfMode', 'tmapKey', 'amapKey', 'baiduKey',
  'primaryLibId', 'backupLibId',
  // 以下全部为端侧独立界面配置：网页端必须走 webPrefs:set 写入独立的 webPcPrefs / webMobilePrefs，严禁覆盖桌面客户端设置
  'density', 'defaultDensity', 'viewDensities', 'sort', 'viewSorts', 'theme', 'view',
  'sidebarCollapsed', 'slideshowInterval', 'videoAutoplay', 'videoVolume', 'videoMuted',
  'aiSearch', 'showHidden', 'mapProvider', 'mapStyle', 'mapView', 'mapKeyNoticeShown'
]);

const VALID_WEB_MOBILE_TABS = new Set([
  'timeline', 'memories', 'folder', 'album', 'favorite', 'people', 'places', 'category', 'tags', 'video', 'trash'
]);
const VALID_WEB_VIDEO_QUALITIES = new Set(['native', '4k', '2k', '1080p', '720p', '480p', '360p']);
const VALID_WEB_SORTS = new Set([
  'date-desc', 'date-asc', 'size-desc', 'size-asc', 'name-asc', 'name-desc', 'created-desc', 'created-asc'
]);

function sanitizeWebPrefsPatch(patch) {
  const out = {};
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return out;
  if (typeof patch.theme === 'string' && ['light', 'dark', 'system'].includes(patch.theme)) out.theme = patch.theme;
  if (typeof patch.view === 'string' && ['timeline', 'grid'].includes(patch.view)) out.view = patch.view;
  for (const dk of ['density', 'defaultDensity', 'mobileDensity']) {
    if (patch[dk] !== undefined) {
      const n = Math.round(Number(patch[dk]));
      if (Number.isInteger(n) && n >= 1 && n <= 5) out[dk] = n;
    }
  }
  if (typeof patch.sort === 'string' && VALID_WEB_SORTS.has(patch.sort)) out.sort = patch.sort;
  if (patch.viewDensities && typeof patch.viewDensities === 'object' && !Array.isArray(patch.viewDensities)) {
    const clean = {};
    let cnt = 0;
    for (const [k, v] of Object.entries(patch.viewDensities)) {
      if (cnt >= 40) break;
      if (!/^[a-z0-9_-]{1,32}$/i.test(k)) continue;
      const n = Math.round(Number(v));
      if (Number.isInteger(n) && n >= 1 && n <= 5) { clean[k] = n; cnt++; }
    }
    out.viewDensities = clean;
  }
  if (patch.viewSorts && typeof patch.viewSorts === 'object' && !Array.isArray(patch.viewSorts)) {
    const clean = {};
    let cnt = 0;
    for (const [k, v] of Object.entries(patch.viewSorts)) {
      if (cnt >= 40) break;
      if (!/^[a-z0-9_-]{1,32}$/i.test(k)) continue;
      if (typeof v === 'string' && VALID_WEB_SORTS.has(v)) { clean[k] = v; cnt++; }
    }
    out.viewSorts = clean;
  }
  if (Array.isArray(patch.mobileTabs)) {
    const clean = [];
    for (const v of patch.mobileTabs) {
      if (typeof v === 'string' && VALID_WEB_MOBILE_TABS.has(v) && !clean.includes(v)) clean.push(v);
      if (clean.length >= 4) break;
    }
    if (clean.length >= 1) out.mobileTabs = clean;
  }
  if (typeof patch.videoQuality === 'string' && VALID_WEB_VIDEO_QUALITIES.has(patch.videoQuality)) {
    out.videoQuality = patch.videoQuality;
  }
  for (const bk of ['sidebarCollapsed', 'showHidden', 'aiSearch', 'videoAutoplay', 'videoMuted', 'mapKeyNoticeShown']) {
    if (patch[bk] !== undefined) out[bk] = !!patch[bk];
  }
  if (patch.videoVolume !== undefined && Number.isFinite(Number(patch.videoVolume))) {
    out.videoVolume = Math.round(Math.max(0, Math.min(1, Number(patch.videoVolume))) * 100) / 100;
  }
  if (patch.slideshowInterval !== undefined && Number.isFinite(Number(patch.slideshowInterval))) {
    out.slideshowInterval = Math.max(1, Math.min(30, Math.round(Number(patch.slideshowInterval))));
  }
  if (typeof patch.mapProvider === 'string' && ['tencent', 'amap', 'baidu'].includes(patch.mapProvider)) {
    out.mapProvider = patch.mapProvider;
  }
  if (typeof patch.mapStyle === 'string' && ['normal', 'satellite', 'bus'].includes(patch.mapStyle)) {
    out.mapStyle = patch.mapStyle;
  }
  if (patch.mapView === null) {
    out.mapView = null;
  } else if (patch.mapView && typeof patch.mapView === 'object' && !Array.isArray(patch.mapView)) {
    const lat = Number(patch.mapView.lat), lng = Number(patch.mapView.lng), zoom = Number(patch.mapView.zoom);
    if (Number.isFinite(lat) && Number.isFinite(lng) && Number.isFinite(zoom)) {
      out.mapView = { lat, lng, zoom };
    }
  }
  return out;
}

ipcMain.handle('webPrefs:set', async (e, scope, patch) => {
  await store.ready;
  const key = scope === 'mobile' ? 'webMobilePrefs' : (scope === 'pc' ? 'webPcPrefs' : null);
  if (!key) return fail('无效的网页配置作用域');
  const clean = sanitizeWebPrefsPatch(patch);
  if (!store.data.settings[key] || typeof store.data.settings[key] !== 'object' || Array.isArray(store.data.settings[key])) {
    store.data.settings[key] = {};
  }
  const target = store.data.settings[key];
  for (const [k, v] of Object.entries(clean)) {
    if ((k === 'viewDensities' || k === 'viewSorts') && v && typeof v === 'object') {
      target[k] = Object.assign({}, (target[k] && typeof target[k] === 'object') ? target[k] : {}, v);
    } else {
      target[k] = v;
    }
  }
  store.save();
  return ok(target);
});

let _videoTranscoder = null;
function getVideoTranscoder() {
  if (!_videoTranscoder) {
    const { VideoTranscoder } = require('./lib/video-transcoder');
    _videoTranscoder = new VideoTranscoder();
  }
  return _videoTranscoder;
}
ipcMain.handle('video:transcodeCaps', async () => {
  try {
    const caps = await getVideoTranscoder().getCapabilities();
    return ok(caps);
  } catch (err) {
    return ok({ available: false, encoder: null, label: '不可用', hw: false, tiers: [] });
  }
});

ipcMain.handle('settings:get', async (e) => {
  await store.ready;
  return ok(sanitizeSettingsForClient(store.data.settings, !!(e && e.isWebRpc)));
});
ipcMain.handle('settings:set', async (e, patch) => {
  const isWeb = !!(e && e.isWebRpc);
  const safePatch = {};
  if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
    for (const key of Object.keys(patch)) {
      if (!ALLOWED_SETTINGS_KEYS.has(key)) continue;
      if (isWeb && WEB_FORBIDDEN_SETTINGS_KEYS.has(key)) continue;
      safePatch[key] = patch[key];
    }
  }
  Object.assign(store.data.settings, safePatch);
  store.syncSettingsYaml();
  store.save();
  // 外观主题切换实时同步 Electron 原生主题与窗口底色（亮白 / 黑暗 / 跟随 Windows 系统）
  if (safePatch.theme !== undefined) {
    applyNativeTheme(safePatch.theme);
  }
  // 性能模式实时作用于整个相册软件（全部进程树 + AI 工作子进程），立即生效无需重启
  if (safePatch.perfMode !== undefined) {
    await applyAppPerfMode(safePatch.perfMode);
  }
  // 开机自启动 / 启动最小化开关即时写入 Windows 登录项
  if (safePatch.autoLaunch !== undefined || safePatch.startMinimized !== undefined) {
    applyStartupSettings(store.data.settings);
  }
  if (safePatch.autoLaunch !== undefined || safePatch.startMinimized !== undefined || safePatch.theme !== undefined) {
    updateTrayMenu();
  }
  return ok(sanitizeSettingsForClient(store.data.settings, isWeb));
});
ipcMain.on('ai:runningState', (e, st) => {
  if (!st || typeof st !== 'object') return;
  const nextFaces = !!st.faces;
  const nextScenes = !!st.scenes;
  if (trayAiState.faces !== nextFaces || trayAiState.scenes !== nextScenes) {
    trayAiState.faces = nextFaces;
    trayAiState.scenes = nextScenes;
    updateTrayMenu();
  }
});
ipcMain.handle('ai:perfMode', () => { const pl = getPerfLimit(); return ok({ mode: pl.getMode(), threads: pl.threads() }); });
ipcMain.handle('ai:batchProfile', async () => {
  try {
    const gpuAccel = getGpuAccel();
    const perfLimit = getPerfLimit();
    const gpu = await gpuAccel.detectGpuAsync().catch(() => gpuAccel.getGpuInfo());
    return ok({
      mode: perfLimit.getMode(),
      gpu,
      profile: gpuAccel.getBatchProfile(perfLimit.getMode(), gpu)
    });
  } catch (err) { return fail(err.message); }
});
ipcMain.handle('stats:get', () => ok(store.data.stats));
ipcMain.handle('app:revealData', () => { shell.showItemInFolder(store.file); return ok(true); });

/* -------------------- 跨模态向量（主进程统一持有 VectorStore，GPU 池纯算力无状态） -------------------- */
ipcMain.handle('vector:status', async () => {
  try {
    const p = aiPaths();
    const imgP = path.join(p.models, 'clipcn', 'img2vec.onnx');
    const txtP = path.join(p.models, 'clipcn', 'txt2vec.onnx');
    const vs = getVectorStore();
    return ok({
      engine: 'clipcn',
      imgLoaded: scenePool.hasAlive(),
      txtLoaded: utilPool.hasAlive(),
      dim: 1024,
      imgModel: imgP, imgModelExists: fs.existsSync(imgP),
      txtModel: txtP, txtModelExists: fs.existsSync(txtP),
      count: vs ? vs.count : 0
    });
  } catch (err) { return fail(err.message); }
});

/** 为一张图片生成图像向量并保存（优先直接读取原图，无法解码/视频时兜底回退）。 */
ipcMain.handle('vector:image', async (e, mediaId) => {
  try {
    const m = store.data.media[mediaId];
    const { target, fallbacks } = resolveAiImageTarget(m, mediaId);
    if (!target) return fail('原图与缩略图均不存在');
    const res = await callWithRecovery(scenePool, 'vector:image', { mediaId, target, fallbackPath: fallbacks }, 1);
    const vs = getVectorStore();
    if (vs && res && res.vec) vs.set(mediaId, res.vec);
    if (m) m.hasVector = true;
    return ok({ id: mediaId, dim: (res && res.dim) || 1024 });
  } catch (err) { return fail(err.message); }
});

/** 文本语义搜索：utilPool 按需提取文本向量（空闲 30s 自动释放显存），主进程毫秒级检索二进制向量库。 */
ipcMain.handle('vector:search', async (e, query, limit) => {
  try {
    const activeIds = new Set();
    for (const [id, m] of Object.entries(store.data.media)) {
      if (m && !m.trashed) activeIds.add(id);
    }
    const q = String(query || '');
    const tRes = await utilPool.call('vector:textOnly', { query: q }, 1);
    const vs = getVectorStore();
    if (!vs || !tRes || !tRes.vec) return ok({ query: q, results: [], total: 0 });
    const res = vs.search(tRes.vec, limit || 200, activeIds);
    return ok({ query: q, ...res });
  } catch (err) { return fail(err.message); }
});

/** 混合自然语言与多模态检索引擎（按需延迟加载，保持启动零开销）。 */
let _searchEngine = null;
function getSearchEngine() {
  if (!_searchEngine) {
    const { SearchEngine } = require('./lib/search-engine');
    _searchEngine = new SearchEngine();
  }
  return _searchEngine;
}

ipcMain.handle('search:query', async (e, query, opts = {}) => {
  try {
    const engine = getSearchEngine();
    const vs = getVectorStore();
    const aiSearch = opts && typeof opts.aiSearch === 'boolean'
      ? opts.aiSearch
      : (store.data.settings ? store.data.settings.aiSearch !== false : true);
    const encodeBatch = async (texts) => {
      const res = await utilPool.call('vector:textBatch', { texts }, 1);
      return (res && Array.isArray(res.vecs)) ? res.vecs : [];
    };
    const result = await engine.search(String(query || ''), {
      store,
      vectorStore: vs,
      encodeBatch,
      getFaceSummary: () => store.getFaceSummary(),
      scopeIds: Array.isArray(opts && opts.scopeIds) ? opts.scopeIds : null,
      aiSearch,
      limit: (opts && opts.limit) || 500
    });
    return ok(result);
  } catch (err) {
    console.error('[search:query] failed:', err);
    return fail(err && err.message || String(err));
  }
});

ipcMain.handle('vector:clear', async () => {
  try {
    const vs = getVectorStore();
    if (vs) vs.clear();
    for (const f of ['image-vectors.bin', 'image-vectors.idx.json', 'image-vectors.json']) {
      const fp = path.join(store.userData, f);
      try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch (e) {}
    }
    for (const m of Object.values(store.data.media)) delete m.hasVector;
    store.flush();
    return ok(true);
  } catch (err) { return fail(err.message); }
});

/* ------------------------------- AI ------------------------------- */
/** 统一解析 AI 识别输入路径：所有图片 AI 识别（人脸、场景、向量）一律直接读取原图；
 *  仅当媒体为视频（无图片原图）或原图不存在/解码异常时才兜底回退预览图/缩略图。
 *  2026-12-06 优化：本函数不再做 fs.existsSync 同步磁盘探测（批量识别时每张照片
 *  3 次同步 stat 会卡住主线程），文件存在性检查全部下沉到 AI 工作进程执行。 */
function resolveAiImageTarget(m, mediaId) {
  if (!m) return { target: null, fallbacks: [] };
  const thumbJpg = path.join(store.thumbPath, mediaId + '.jpg');
  const thumbPng = path.join(store.thumbPath, mediaId + '.png');
  const previewPath = path.join(store.previewPath, mediaId + '.jpg');
  const hasOrigImage = !!(m.type === 'image' && m.path);
  // 原图 → 预览图 → 缩略图（jpg/png）多级回退；视频/RAW 从预览图开始。
  // 不把“预览图不存在”误判为彻底失败，后台生成的缩略图仍可完成识别。
  // HEIC 原图 sharp 无法解码（HEVC 插件缺失），同样靠预览图/缩略图兜底完成识别。
  return hasOrigImage
    ? { target: m.path, fallbacks: [previewPath, thumbJpg, thumbPng] }
    : { target: previewPath, fallbacks: [thumbJpg, thumbPng] };
}

/** 对 AI 识别批次中缺少缩略图与预览图的视频（如 Windows 缺 HEVC 解码器的 .mp4/.mov），
 *  即时通过 Chromium GPU 硬件解码抽取一帧 JPEG 并写入缩略图缓存，确保 AI 识别不再因无帧可算而失败。 */
async function ensureAiVideoFramesAsync(mediaIds) {
  const list = Array.isArray(mediaIds) ? mediaIds : [];
  for (const mediaId of list) {
    if (isQuitting) break;
    const m = store && store.data && store.data.media && store.data.media[mediaId];
    if (!m || m.type !== 'video' || !m.path) continue;
    // 已有内存缩略图缓存命中则 O(1) 跳过（1.5 万正常照片/视频零磁盘开销）
    if (_thumbFileCache.has(mediaId)) continue;
    const previewPath = path.join(store.previewPath, mediaId + '.jpg');
    const thumbJpg = path.join(store.thumbPath, mediaId + '.jpg');
    const thumbPng = path.join(store.thumbPath, mediaId + '.png');
    const hasAnyFrame =
      (fs.existsSync(thumbJpg) && fs.statSync(thumbJpg).size > 0) ||
      (fs.existsSync(thumbPng) && fs.statSync(thumbPng).size > 0) ||
      (fs.existsSync(previewPath) && fs.statSync(previewPath).size > 0);
    if (hasAnyFrame) continue;
    try {
      let vt = null;
      const p = await Promise.race([
        makeMediaThumbAsync(m.path, store.thumbPath, 960, m.hdr || null, true),
        new Promise((_, reject) => {
          vt = setTimeout(() => reject(new Error('video frame timeout')), 15000);
          if (vt.unref) vt.unref();
        })
      ]).finally(() => { if (vt) clearTimeout(vt); });
      if (p) {
        forgetThumb(mediaId);
        if (win && !win.isDestroyed()) win.webContents.send('thumb:ready', mediaId);
      }
    } catch (e) {}
  }
}

/** 批量识别重试耗尽后的收尾：
 *  - 用户停止 → 按 aborted 返回；
 *  - 连续多批都耗尽重试（说明显卡/模型环境整体异常，而不是个别照片的问题）→ 熔断，返回 fatal 让任务以失败结束并提示；
 *  - 否则仅把这一批标记为逐张失败（下次识别自动补齐），任务继续处理后面的照片，绝不静默中断。 */
function aiBatchFailure(pool, err, items) {
  const msg = String(err && err.message || err);
  if (err && err.code === 'ABORTED') return fail('aborted');
  console.error(`[ai-${pool.role}] 批次识别失败（已重试 ${pool.batchStreak} 批）:`, msg);
  if (pool.batchStreak >= 3) return { ok: false, error: 'AI 识别环境异常（工作进程反复失败），已停止：' + msg, fatal: true };
  return ok({ results: (items || []).map(it => ({ id: it.id, error: '识别进程异常：' + msg })) });
}

/** 模型包状态与安全导入（人脸 / 场景独立分离为 zip 模型包，解压到自定义安装目录下的 resources/models/）。 */
ipcMain.handle('models:status', () => {
  try {
    return ok(require('./lib/model-packs').getModelPackStatus(aiPaths().models));
  } catch (err) { return fail(err.message); }
});

async function runModelZipImport(zipPath, type) {
  const mp = require('./lib/model-packs');
  const modelsRoot = aiPaths().models;
  const st = await mp.importModelZip(zipPath, type, modelsRoot);
  // 释放旧工作进程以便立刻加载刚导入的新模型
  try {
    if (type === 'face') await facePool.releaseAll('model-imported');
    else if (type === 'scene') {
      await scenePool.releaseAll('model-imported');
      await utilPool.releaseAll('model-imported');
    }
  } catch (e) {}
  try { if (win && !win.isDestroyed()) win.webContents.send('ai:dataUpdated', { type: 'model-imported', pack: type }); } catch (e) {}
  if (webServer) {
    try { webServer.broadcast('ai:dataUpdated', { type: 'model-imported', pack: type }); } catch (e) {}
  }
  return st;
}

ipcMain.handle('models:importDialog', async (e, type) => {
  if (e && e.isWebRpc) return fail('网页端请使用上传导入接口');
  if (type !== 'face' && type !== 'scene') return fail('无效的模型包类型');
  const title = type === 'face' ? '选择人脸识别模型包（相册-人脸识别模型包.zip）' : '选择场景识别模型包（相册-场景识别模型包.zip）';
  const res = await dialog.showOpenDialog(win, {
    title,
    properties: ['openFile'],
    filters: [{ name: '模型包 ZIP', extensions: ['zip'] }]
  });
  if (res.canceled || !res.filePaths || !res.filePaths.length) return ok({ canceled: true });
  try {
    const st = await runModelZipImport(res.filePaths[0], type);
    return ok({ canceled: false, status: st });
  } catch (err) {
    return fail(err.message || '导入模型包失败');
  }
});

/** 单张人脸分析（直接读取原图，仅原图不可解码/视频时回退）。 */
ipcMain.handle('face:analyze', async (e, mediaId, threshold) => {
  try {
    const st = require('./lib/model-packs').getModelPackStatus(aiPaths().models);
    if (!st.faceReady) return fail('尚未导入人脸识别模型包，请先在「设置 → AI 智能识别」中导入');
    await ensureAiVideoFramesAsync([mediaId]);
    const m = store.data.media[mediaId];
    const { target, fallbacks } = resolveAiImageTarget(m, mediaId);
    if (!target) return fail('照片原图与缩略图均不存在');
    const raw = Number(threshold);
    const conf = Number.isFinite(raw) ? Math.min(0.99, Math.max(0.5, raw)) : 0.55;
    const res = await callWithRecovery(facePool, 'face:analyze', {
      target, threshold: conf, fallbackPath: fallbacks,
      origW: m && m.width, origH: m && m.height
    }, 1);
    return ok({ id: mediaId, faces: (res && res.faces) || [] });
  } catch (err) {
    console.error('[face] analyze failed:', err);
    return fail(err.message);
  }
});

/** 批量人脸分析：直接读取原图 + 多实例纯 GPU 并发池 + 双缓冲零空窗预取。
 *  工作进程意外崩溃/无响应时自动重拉进程重试，不会让整个任务中断。 */
ipcMain.handle('face:analyzeBatch', async (e, mediaIds, threshold) => {
  try {
    const st = require('./lib/model-packs').getModelPackStatus(aiPaths().models);
    if (!st.faceReady) return fail('尚未导入人脸识别模型包，请先在「设置 → AI 智能识别」中导入');
    const ids = Array.isArray(mediaIds) ? mediaIds : [];
    await ensureAiVideoFramesAsync(ids);
    const raw = Number(threshold);
    const conf = Number.isFinite(raw) ? Math.min(0.99, Math.max(0.5, raw)) : 0.55;
    const gpuAccel = getGpuAccel();
    const perfLimit = getPerfLimit();
    const gpu = await gpuAccel.detectGpuAsync().catch(() => gpuAccel.getGpuInfo());
    const prof = gpuAccel.getBatchProfile(perfLimit.getMode(), gpu);
    const items = ids.map(mediaId => {
      const m = store.data.media[mediaId];
      const { target, fallbacks } = resolveAiImageTarget(m, mediaId);
      return { id: mediaId, target, fallbackPath: fallbacks, origW: m && m.width, origH: m && m.height };
    });
    try {
      const res = await callWithRecovery(facePool, 'face:analyzeBatch', { items, threshold: conf }, prof.faceWorkers || 1);
      return ok(res);
    } catch (err) { return aiBatchFailure(facePool, err, items); }
  } catch (err) {
    console.error('[face] analyzeBatch failed:', err);
    return fail(err.message);
  }
});
ipcMain.handle('face:status', async () => {
  try {
    const p = aiPaths();
    const files = ['det', 'rec', 'genderage'].map(n => {
      const fp = path.join(p.models, 'face', n + '.onnx');
      return { name: n, path: fp, exists: fs.existsSync(fp) };
    });
    return ok({ loaded: facePool.hasAlive(), dim: 512, models: files });
  } catch (err) { return fail(err.message); }
});

/** 单张照片的人脸框与对应人物信息（供灯箱鼠标悬停人脸区域时展示白框与姓名）。 */
ipcMain.handle('face:forPhoto', async (e, mediaId) => {
  try {
    await store.ready;
    if (!mediaId || typeof mediaId !== 'string') return ok({ refW: 0, refH: 0, faces: [] });
    const m = store.data.media && store.data.media[mediaId];
    if (!m) return ok({ refW: 0, refH: 0, faces: [] });
    const facesMap = store.loadFaces();
    const rawFaces = facesMap && Array.isArray(facesMap[mediaId]) ? facesMap[mediaId] : [];
    const valid = rawFaces.filter(f => f && f.box && Number(f.box.width) > 2 && Number(f.box.height) > 2);
    if (!valid.length) return ok({ refW: 0, refH: 0, faces: [] });

    let refW = Number(m.width) || 0, refH = Number(m.height) || 0;
    const orient = Number(m.orientation) || 1;
    if (orient >= 5 && orient <= 8) { const t = refW; refW = refH; refH = t; }
    if (refW < 1 || refH < 1) return ok({ refW: 0, refH: 0, faces: [] });

    const candPeople = (store.data.people || []).filter(p => p && !p.hidden && Array.isArray(p.photos) && p.photos.includes(mediaId));
    const usedPeople = new Set();
    const out = valid.map(f => {
      const bx = Number(f.box.x) || 0, by = Number(f.box.y) || 0;
      const bw = Number(f.box.width) || 0, bh = Number(f.box.height) || 0;
      let personId = null, personName = '';
      if (candPeople.length === 1 && valid.length === 1) {
        personId = candPeople[0].id;
        personName = candPeople[0].name || '';
      } else if (candPeople.length && Array.isArray(f.descriptor) && f.descriptor.length) {
        let best = null, bestSim = 0.25;
        for (const p of candPeople) {
          if (usedPeople.has(p.id)) continue;
          const c = (p.centroidV2 && p.centroidV2.length) ? p.centroidV2 : ((p.centroid && p.centroid.length) ? p.centroid : null);
          if (!c) continue;
          const sim = cosineSim(f.descriptor, c);
          if (sim > bestSim) { bestSim = sim; best = p; }
        }
        if (best) { usedPeople.add(best.id); personId = best.id; personName = best.name || ''; }
      }
      return {
        x: bx, y: by, w: bw, h: bh,
        nx: bx / refW, ny: by / refH, nw: bw / refW, nh: bh / refH,
        personId, personName
      };
    });
    return ok({ refW, refH, faces: out });
  } catch (err) {
    return ok({ refW: 0, refH: 0, faces: [] });
  }
});

/** 识别单张照片的场景标签（直接读取原图，仅视频/原图不可解码时回退）。 */
ipcMain.handle('scene:analyze', async (e, mediaId) => {
  try {
    const st = require('./lib/model-packs').getModelPackStatus(aiPaths().models);
    if (!st.sceneReady) return fail('尚未导入场景识别模型包，请先在「设置 → AI 智能识别」中导入');
    await ensureAiVideoFramesAsync([mediaId]);
    const m = store.data.media[mediaId];
    const { target, fallbacks } = resolveAiImageTarget(m, mediaId);
    if (!target) return fail('照片原图与缩略图均不存在');
    const faceSum = store.getFaceSummary();
    const fcArr = faceSum && Object.prototype.hasOwnProperty.call(faceSum, mediaId) ? faceSum[mediaId] : null;
    const faceCount = Array.isArray(fcArr) ? Number(fcArr[0]) : null;
    const res = await callWithRecovery(scenePool, 'scene:analyze', { mediaId, target, fallbackPath: fallbacks, faceCount }, 1);
    const vs = getVectorStore();
    if (res && res.vec && vs) {
      vs.set(mediaId, res.vec);
      delete res.vec;
    }
    if (res && res.hasVector && m) m.hasVector = true;
    return ok(res);
  } catch (err) {
    console.error('[scene] analyze failed:', err);
    return fail(err.message);
  }
});

/** 批量场景识别 + 图像向量生成：直接读取原图 + 多实例纯 GPU 并发池满速执行。
 *  工作进程意外崩溃/无响应时自动重拉进程重试，不会让整个任务中断。 */
ipcMain.handle('scene:analyzeBatch', async (e, mediaIds) => {
  try {
    const st = require('./lib/model-packs').getModelPackStatus(aiPaths().models);
    if (!st.sceneReady) return fail('尚未导入场景识别模型包，请先在「设置 → AI 智能识别」中导入');
    const ids = Array.isArray(mediaIds) ? mediaIds : [];
    await ensureAiVideoFramesAsync(ids);
    const gpuAccel = getGpuAccel();
    const perfLimit = getPerfLimit();
    const gpu = await gpuAccel.detectGpuAsync().catch(() => gpuAccel.getGpuInfo());
    const prof = gpuAccel.getBatchProfile(perfLimit.getMode(), gpu);
    const faceSum = store.getFaceSummary();
    const items = ids.map(mediaId => {
      const m = store.data.media[mediaId];
      const { target, fallbacks } = resolveAiImageTarget(m, mediaId);
      const fcArr = faceSum && Object.prototype.hasOwnProperty.call(faceSum, mediaId) ? faceSum[mediaId] : null;
      const faceCount = Array.isArray(fcArr) ? Number(fcArr[0]) : null;
      return { id: mediaId, target, fallbackPath: fallbacks, faceCount };
    });
    let res;
    try {
      res = await callWithRecovery(scenePool, 'scene:analyzeBatch', { items }, prof.sceneWorkers || 1);
    } catch (err) { return aiBatchFailure(scenePool, err, items); }
    const vs = getVectorStore();
    if (res && Array.isArray(res.results)) {
      for (const r of res.results) {
        if (r && r.vec && vs) {
          vs.set(r.id, r.vec);
          delete r.vec;
        }
        if (r && r.hasVector) {
          const m = store.data.media[r.id];
          if (m) m.hasVector = true;
        }
      }
    }
    return ok(res);
  } catch (err) {
    console.error('[scene] analyzeBatch failed:', err);
    return fail(err.message);
  }
});
ipcMain.handle('scene:status', async () => {
  try {
    const p = aiPaths();
    const clipImg = path.join(p.models, 'clipcn', 'img2vec.onnx');
    const clipTxt = path.join(p.models, 'clipcn', 'txt2vec.onnx');
    const hasClip = fs.existsSync(clipImg) && fs.existsSync(clipTxt);
    return ok({ mode: hasClip ? 'clip' : 'mobilenetv2', exists: hasClip, loaded: scenePool.hasAlive(), path: clipImg });
  } catch (err) { return fail(err.message); }
});

ipcMain.handle('ai:baseUrl', async () => {
  await store.ready;
  try {
    if (store.data.ai && store.data.ai.model && store.data.ai.model !== 'arcface512') {
      store.clearFaces();
      store.data.ai = { model: 'arcface512', facesCount: 0, scenes: {}, lastRun: null };
      store.data.people = (store.data.people || []).filter(p => !p.aiGenerated);
      for (const m of Object.values(store.data.media)) { delete m.aiPerson; delete m.aiPeople; delete m.aiScenes; }
      store.flush();
    } else if (store.data.ai && !store.data.ai.model) {
      store.data.ai.model = 'arcface512';
    }
  } catch (e) { console.error('[ai] migrate failed:', e); }
  const base = global._ensureAiServer ? await global._ensureAiServer() : (aiServer ? aiServer.base : null);
  return ok(base);
});
ipcMain.handle('ai:busy', () => ok(aiBusy));
ipcMain.handle('ai:status', async () => {
  await store.ready;
  const gpuAccel = getGpuAccel();
  const gpu = await gpuAccel.detectGpuAsync().catch(() => gpuAccel.getGpuInfo());
  const modelPacks = require('./lib/model-packs').getModelPackStatus(aiPaths().models);
  return ok({
    lastRun: store.data.ai?.lastRun || null,
    facesAnalyzed: store.getFacesCount(),
    people: (store.data.people || []).filter(p => p.aiGenerated).length,
    scenes: store.data.ai ? Object.keys(store.data.ai.scenes || {}).length : 0,
    gpu,
    modelPacks
  });
});

/** 接收渲染进程提交的批量 AI 结果并异步落盘；cluster=true 时在独立低优先级子进程聚类。 */
ipcMain.handle('ai:submit', async (e, results, clusterOpts) => {
  try {
    if (!store.data.ai) store.data.ai = { model: 'arcface512', facesCount: 0, scenes: {}, lastRun: null };
    const opts = clusterOpts || {};
    const list = Array.isArray(results) ? results : [];
    if (list.length) {
      const valid = list.filter(r => !r.error);
      if (opts.faces !== false) store.putFaces(valid);
      if (opts.scenes !== false) {
        if (!store.data.ai.scenes) store.data.ai.scenes = {};
        for (const r of valid) {
          if (!Array.isArray(r.scenes)) continue;
          store.data.ai.scenes[r.id] = r.scenes.map(s => ({ label: s.label, score: s.score }));
          const m = store.data.media[r.id];
          if (m) {
            if (r.scenes.length) m.aiScenes = r.scenes.slice(0, 5).map(s => s.label);
            else delete m.aiScenes;
          }
        }
      }
    }
    if (opts.cluster === false) {
      store.save();
      return ok({ submitted: list.length, clustered: false });
    }
    const st = store.data.settings || {};
    const tr = Number(opts.threshold ?? st.faceSimilarity ?? 0.5);
    const mp = Number(opts.minPhotos ?? st.faceMinPhotos ?? 5);
    const threshold = Number.isFinite(tr) ? Math.min(1, Math.max(0.1, tr)) : 0.5;
    const minPhotos = Number.isFinite(mp) ? Math.min(100, Math.max(2, Math.round(mp))) : 5;
    const clustered = await clusterInWorker(threshold, minPhotos);
    store.save();
    return ok({ ...clustered, submitted: list.length });
  } catch (err) {
    console.error('[ai] submit failed:', err);
    return fail(err.message);
  }
});

/** 返回某项已识别完成的照片 ID，供进度条从实际进度起步并跳过已完成照片，避免重复识别。 */
ipcMain.handle('ai:doneIds', (e, mode) => {
  const ai = store.data.ai || {};
  const ids = [];
  if (mode === 'scenes') {
    for (const [id, m] of Object.entries(store.data.media || {})) {
      if ((m.aiScenes || []).length || m.hasVector || (ai.scenes && Object.prototype.hasOwnProperty.call(ai.scenes, id))) ids.push(id);
    }
  } else {
    const faces = store.loadFaces();
    for (const [id, arr] of Object.entries(faces)) {
      if (Array.isArray(arr)) ids.push(id);
    }
  }
  return ok(ids);
});

/** 识别过程中的实时增量刷新：在独立低优先级子进程聚类，绝不卡主线程与界面。 */
let _liveClusterInflight = false;
ipcMain.handle('ai:liveRefresh', async (e, clusterOpts) => {
  if (_liveClusterInflight) return ok({ skipped: true });
  _liveClusterInflight = true;
  try {
    const opts = clusterOpts || {};
    if (opts.faces === false) return ok({ clustered: false });
    const st = store.data.settings || {};
    const tr = Number(opts.threshold ?? st.faceSimilarity ?? 0.5);
    const mp = Number(opts.faceMinPhotos ?? 5);
    const threshold = Number.isFinite(tr) ? Math.min(1, Math.max(0.1, tr)) : 0.5;
    const minPhotos = Number.isFinite(mp) ? Math.min(100, Math.max(2, Math.round(mp))) : 5;
    const clustered = await clusterInWorker(threshold, minPhotos);
    store.save();
    return ok({ peopleCount: clustered.peopleCount, facesFound: clustered.facesFound });
  } catch (err) {
    console.error('[ai] liveRefresh failed:', err);
    return fail(err.message);
  } finally {
    _liveClusterInflight = false;
  }
});

/** Save scene results without re-clustering faces. */
ipcMain.handle('ai:saveScenes', (e, results) => {
  try {
    if (!store.data.ai) store.data.ai = { model: 'arcface512', facesCount: 0, scenes: {}, lastRun: null };
    if (!store.data.ai.scenes) store.data.ai.scenes = {};
    for (const r of results) {
      if (r.error) continue;
      store.data.ai.scenes[r.id] = (r.scenes || []).map(s => ({ label: s.label, score: s.score }));
      const m = store.data.media[r.id];
      if (m) m.aiScenes = (r.scenes || []).slice(0, 5).map(s => s.label);
    }
    store.save();
    return ok(true);
  } catch (err) { return fail(err.message); }
});

// 引用计数：人脸/场景识别可并发，任一项在跑即为 busy，避免一项结束误清另一项状态。
// AI 运行期间开启 prevent-app-suspension 防系统挂起，并关闭后台 EcoQoS 降频，确保切后台持续活跃。
function setAiBusyState(v) {
  if (v === true) aiBusyCount++;
  else aiBusyCount = Math.max(0, aiBusyCount - 1);
  aiBusy = aiBusyCount > 0;
  console.log(`[ai] 识别任务${aiBusy ? '开始' : '全部结束/停止'}（进行中 ${aiBusyCount} 项）`);
  if (store) store.setAiBusy(aiBusy);
  if (mainVectorStore) mainVectorStore.setAiBusy(aiBusy);
  if (aiBusy) {
    if (aiPowerBlockerId === null || !powerSaveBlocker.isStarted(aiPowerBlockerId)) {
      aiPowerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    }
    getCpuLimiter().disableEcoQosAsync(getAllAppPids()).catch(() => {});
  } else {
    if (aiPowerBlockerId !== null) {
      try { if (powerSaveBlocker.isStarted(aiPowerBlockerId)) powerSaveBlocker.stop(aiPowerBlockerId); } catch (err) {}
      aiPowerBlockerId = null;
    }
    if (store) store.save();
    if (mainVectorStore && mainVectorStore.dirty) mainVectorStore.save(true);
  }
  return aiBusy;
}
ipcMain.on('ai:setBusy', (e, v) => { setAiBusyState(v); });
ipcMain.handle('ai:setBusy', (e, v) => ok(setAiBusyState(v)));

/** 停止或完成人脸/场景识别后立即销毁对应 GPU 工作进程池，确保系统 100% 瞬间回收全部显存。 */
ipcMain.handle('ai:releaseGpu', async (e, mode) => {
  try {
    const m = String(mode || 'all');
    if (m === 'faces' || m === 'all') {
      await facePool.releaseAll(m === 'all' ? 'release-all' : 'faces-stopped');
    }
    if (m === 'scenes' || m === 'all') {
      try { if (mainVectorStore) mainVectorStore.saveSync(); } catch (err) {}
      await scenePool.releaseAll(m === 'all' ? 'release-all' : 'scenes-stopped');
    }
    if (m === 'all') {
      await utilPool.releaseAll('release-all');
    }
    return ok(true);
  } catch (err) { return fail(err.message); }
});

/** Remove all AI-generated people & analysis data. */
ipcMain.handle('ai:reset', async () => {
  await facePool.releaseAll('reset');
  await scenePool.releaseAll('reset');
  store.data.people = (store.data.people || []).filter(p => !p.aiGenerated);
  for (const m of Object.values(store.data.media)) { delete m.aiPerson; delete m.aiPeople; delete m.aiScenes; delete m.hasVector; }
  store.clearFaces();
  if (!store.data.ai) store.data.ai = {};
  store.data.ai.scenes = {}; store.data.ai.lastRun = null;
  const vs = getVectorStore();
  if (vs) vs.clear();
  for (const f of ['image-vectors.bin', 'image-vectors.idx.json', 'image-vectors.json']) {
    const fp = path.join(store.userData, f);
    try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch (e) {}
  }
  store.flush();
  return ok(true);
});

/** 只清除人脸识别数据（人脸特征、AI 人物分组），不动场景向量。 */
ipcMain.handle('ai:clearFaces', async () => {
  await facePool.releaseAll('clearFaces');
  store.data.people = (store.data.people || []).filter(p => !p.aiGenerated);
  for (const m of Object.values(store.data.media)) { delete m.aiPerson; delete m.aiPeople; }
  store.clearFaces();
  store.flush();
  return ok(true);
});

/** 仅清除指定照片 ID 的旧人脸特征，供「人物 → 重新识别」局部重跑。 */
ipcMain.handle('ai:clearFacesForIds', async (e, ids) => {
  const list = Array.isArray(ids) ? ids.filter(Boolean) : [];
  if (list.length) {
    store.removeFaces(list);
    await store.flushFacesAsync();
  }
  return ok({ cleared: list.length });
});

/** 只清除指定照片列表的场景识别数据（图像向量、场景标签、已扫描状态），重置为未扫描；绝不删原文件也不进回收站。 */
ipcMain.handle('ai:clearScenesForIds', async (e, ids, opts = {}) => {
  const list = Array.isArray(ids) ? [...new Set(ids.filter(Boolean))] : [];
  if (!list.length) return ok({ cleared: 0 });
  const vs = getVectorStore();
  if (!store.data.ai) store.data.ai = { model: 'arcface512', facesCount: 0, scenes: {} };
  if (!store.data.ai.scenes) store.data.ai.scenes = {};
  let cleared = 0;
  for (const id of list) {
    const m = store.data.media && store.data.media[id];
    if (m) {
      delete m.hasVector;
      delete m.aiScenes;
      cleared++;
    }
    delete store.data.ai.scenes[id];
    if (vs) vs.delete(id);
  }
  const labels = Array.isArray(opts && opts.sceneLabels) ? opts.sceneLabels : [];
  if (labels.length && store.data.sceneCovers) {
    for (const lb of labels) delete store.data.sceneCovers[lb];
  }
  if (vs && vs.loaded && vs.dirty) vs.save(false);
  store.flush();
  return ok({ cleared });
});

/** 只清除场景识别数据（图像向量、场景标签），不动人脸与人物。 */
ipcMain.handle('ai:clearScenes', async () => {
  await scenePool.releaseAll('clearScenes');
  for (const m of Object.values(store.data.media)) { delete m.hasVector; delete m.aiScenes; }
  if (!store.data.ai) store.data.ai = { model: 'arcface512', facesCount: 0 };
  store.data.ai.scenes = {};
  const vs = getVectorStore();
  if (vs) vs.clear();
  for (const f of ['image-vectors.bin', 'image-vectors.idx.json', 'image-vectors.json']) {
    const fp = path.join(store.userData, f);
    try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch (e) {}
  }
  store.flush();
  return ok(true);
});

/* ========================== 网页模式（Web Mode）服务与安全管理 ========================== */

function ensureWebAuthState() {
  if (!store.data.webAuth || typeof store.data.webAuth !== 'object') {
    store.data.webAuth = {
      username: '',
      passwordHash: '',
      macSalt: '',
      totpEnabled: false,
      totpSecret: '',
      totpQrShown: false,
      trustedDevices: [],
      persistentSessions: []
    };
  }
  const wa = store.data.webAuth;
  if (!Array.isArray(wa.trustedDevices)) wa.trustedDevices = [];
  if (!Array.isArray(wa.persistentSessions)) wa.persistentSessions = [];
  return wa;
}

function getEffectiveWebWhitelist() {
  const s = (store && store.data && store.data.settings) || {};
  const defaults = getWebServerMod().getDefaultWhitelist();
  if (Array.isArray(s.webWhitelist) && s.webWhitelist.length) return s.webWhitelist;
  return defaults;
}

function buildWebStatusPayload() {
  const s = (store && store.data && store.data.settings) || {};
  const wa = ensureWebAuthState();
  const port = Number(s.webPort) || 27182;
  const httpsPort = Number(s.webHttpsPort) || 27183;
  const lan = getArgon2id().getLocalLanInfo();
  const defaultWhitelist = getWebServerMod().getDefaultWhitelist();
  const whitelist = getEffectiveWebWhitelist();
  const urls = [`http://127.0.0.1:${port}`];
  const httpsUrls = [`https://127.0.0.1:${httpsPort}`];
  for (const item of (lan.ips || [])) {
    if (!item.isVirt && item.ip) {
      urls.push(`http://${item.ip}:${port}`);
      httpsUrls.push(`https://${item.ip}:${httpsPort}`);
    }
  }
  for (const item6 of (lan.ipv6s || [])) {
    if (!item6.isVirt && !item6.isLinkLocal && item6.ip) {
      urls.push(`http://[${item6.ip}]:${port}`);
      httpsUrls.push(`https://[${item6.ip}]:${httpsPort}`);
    }
  }
  return {
    enabled: !!s.webEnabled,
    running: !!(webServer && webServer.running),
    httpsRunning: !!(webServer && webServer.httpsRunning),
    port,
    httpsPort,
    allowPublic: !!s.webAllowPublic,
    hasCredentials: !!(wa.username && wa.passwordHash),
    username: wa.username || '',
    totpEnabled: !!wa.totpEnabled,
    totpQrShown: !!wa.totpQrShown,
    trustedDevicesCount: (wa.trustedDevices || []).length,
    whitelist,
    defaultWhitelist,
    urls,
    httpsUrls,
    localIps: (lan.ips || []).filter(x => !x.isVirt).map(x => x.ip)
  };
}

async function handleWebUploadFile({ req, fileName, relPath, folderAlbumId, lastModified }) {
  try {
    await store.ready;
    const scanner = getScanner();
    let lib = null;
    let baseDir = '';
    if (folderAlbumId) {
      const al = (store.data.albums || []).find(a => a.id === folderAlbumId && a.rule && a.rule.type === 'folder');
      if (!al) return fail('目标文件夹不存在');
      lib = (store.data.libraries || []).find(l => l.id === al.rule.libId);
      if (!lib || !lib.path) return fail('所属媒体库不存在');
      const subSegs = String(al.rule.sub || '').replace(/\\/g, '/').split('/').filter(Boolean);
      if (subSegs.some(seg => seg === '.' || seg === '..')) return fail('非法的目标目录');
      baseDir = subSegs.length ? path.join(lib.path, ...subSegs) : lib.path;
    } else {
      lib = getBackupLibrary();
      if (!lib || !lib.path) return fail('请先在「设置 → 媒体库」添加照片文件夹并设置上传文件夹');
      baseDir = lib.path;
    }
    const cleanFile = sanitizeWinName(path.basename(String(fileName || 'upload.bin')), 'upload.bin');
    if (!scanner.typeOf(cleanFile)) return ok({ added: 0, skipped: true });

    let destDir = baseDir;
    if (relPath && !folderAlbumId) {
      const segs = String(relPath).replace(/\\/g, '/').split('/').filter(Boolean);
      segs.pop(); // 末尾为文件名
      const safeSegs = segs.filter(seg => seg !== '.' && seg !== '..').map(seg => sanitizeWinName(seg, '_'));
      if (safeSegs.length) destDir = path.join(baseDir, ...safeSegs);
    }
    const realLibRoot = fs.realpathSync(lib.path).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const resolvedDest = path.resolve(destDir).replace(/\\/g, '/').toLowerCase();
    if (resolvedDest !== realLibRoot && !resolvedDest.startsWith(realLibRoot + '/')) {
      return fail('非法的上传路径');
    }
    await fs.promises.mkdir(destDir, { recursive: true });
    const parsed = path.parse(cleanFile);
    let dest = path.join(destDir, parsed.base);
    let idx = 1;
    while (fs.existsSync(dest)) dest = path.join(destDir, `${parsed.name}_${idx++}${parsed.ext}`);

    try {
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(dest);
        let settled = false;
        const done = err => {
          if (settled) return;
          settled = true;
          if (err) {
            try { ws.destroy(); } catch (e) {}
            reject(err);
          } else {
            resolve();
          }
        };
        req.pipe(ws);
        ws.on('finish', () => done(null));
        ws.on('error', done);
        req.on('error', done);
        req.on('aborted', () => done(new Error('上传已中断')));
      });
    } catch (streamErr) {
      try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch (e) {}
      throw streamErr;
    }
    if (lastModified > 0) {
      try { const d = new Date(lastModified); await fs.promises.utimes(dest, d, d); } catch (e) {}
    }
    const added = await copyAndIndexToLibrary(dest, destDir, lib, scanner);
    scanner.linkPairedLivePhotos(store.data.media);
    syncFolderAlbumsForLib(lib);
    store.save();
    invalidateGeoCache();
    return ok({ added, targetDir: destDir });
  } catch (err) {
    console.error('[web:upload] failed:', err);
    return fail((err && err.message) || '上传失败');
  }
}

function ensureWebServer() {
  if (!webServer) {
    const { PhotoWebServer } = getWebServerMod();
    webServer = new PhotoWebServer({
      store,
      rendererDir: path.join(__dirname, 'renderer'),
      invokeRpc: async (channel, args) => {
        const fn = _ipcHandlers.get(channel);
        if (typeof fn !== 'function') return fail(`未知接口：${channel}`);
        return await fn({ sender: null, isWebRpc: true }, ...(Array.isArray(args) ? args : []));
      },
      resolveMedia: resolveMediaResource,
      isAllowedMediaFile: isAllowedMediaFilePath,
      handleUploadFile: handleWebUploadFile,
      handleImportModelZip: async (zipPath, type) => await runModelZipImport(zipPath, type),
      sanitizeWinName,
      videoTranscoder: getVideoTranscoder()
    });
  }
  return webServer;
}

ipcMain.handle('web:status', async () => {
  await store.ready;
  return ok(buildWebStatusPayload());
});

function validateStrongPassword(password) {
  const s = String(password || '');
  if (s.length < 8) return { ok: false, error: '密码长度至少为 8 位，且需包含大写字母、小写字母、数字、符号中的至少 3 种' };
  let kinds = 0;
  if (/[A-Z]/.test(s)) kinds++;
  if (/[a-z]/.test(s)) kinds++;
  if (/[0-9]/.test(s)) kinds++;
  if (/[^A-Za-z0-9]/.test(s)) kinds++;
  if (kinds < 3) return { ok: false, error: '密码需包含大写字母、小写字母、数字、符号中的至少 3 种' };
  return { ok: true, kinds };
}

ipcMain.handle('web:setCredentials', async (e, payload = {}) => {
  await store.ready;
  const username = String(payload.username || '').trim();
  const password = String(payload.password || '');
  if (!username || username.length > 64) return fail('账号长度需在 1–64 个字符之间');
  const pwCheck = validateStrongPassword(password);
  if (!pwCheck.ok) return fail(pwCheck.error);
  const wa = ensureWebAuthState();
  const mac = getArgon2id().getLocalMacAddress();
  const { phc } = getArgon2id().hashPassword(password, { mac });
  wa.username = username;
  wa.passwordHash = phc;
  wa.macSalt = mac;
  if (webServer) webServer.revokeAllSessions(false);
  // 若尚未保存过自定义白名单，则初始化写入默认白名单（127.0.0.1 + 本机 IPv4 C 类网段）
  if (!Array.isArray(store.data.settings.webWhitelist) || !store.data.settings.webWhitelist.length) {
    store.data.settings.webWhitelist = getWebServerMod().getDefaultWhitelist();
  }
  store.flush();
  return ok(buildWebStatusPayload());
});

const FIREWALL_RULE_NAME = 'PhotosApp-Inbound';

/**
 * 检查 Windows 防火墙是否已将当前程序加入入站白名单；
 *  - 安装版在安装阶段已通过 NSIS 自动放行，此处只做无弹窗只读核验（~40ms）；
 *  - 解压目录版或用户移动目录后首次开启网页模式时，自动申请提权补充白名单，使外部设备可直接访问。
 */
function ensureWindowsFirewallRule() {
  if (process.platform !== 'win32' || !app.isPackaged) return Promise.resolve({ skipped: true });
  const exePath = process.execPath;
  if (!exePath || !fs.existsSync(exePath)) return Promise.resolve({ skipped: true });
  const normExe = path.resolve(exePath).toLowerCase();

  return new Promise(resolve => {
    execFile('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${FIREWALL_RULE_NAME}`, 'verbose'], {
      windowsHide: true,
      timeout: 5000
    }, (err, stdout) => {
      const out = String(stdout || '').toLowerCase();
      if (!err && out.includes(normExe)) {
        return resolve({ ok: true, already: true });
      }
      // 未放行当前程序路径：通过 PowerShell 提权调用 netsh 写入程序入站白名单（支持 IPv4/IPv6 与任意自定义端口）
      const escapedExe = exePath.replace(/'/g, "''");
      const psScript = [
        `$exe = '${escapedExe}'`,
        `$cmd = '/c netsh advfirewall firewall delete rule name="${FIREWALL_RULE_NAME}" >nul 2>&1 & netsh advfirewall firewall add rule name="${FIREWALL_RULE_NAME}" dir=in action=allow program="' + $exe + '" enable=yes profile=any protocol=TCP'`,
        `Start-Process -FilePath 'cmd.exe' -ArgumentList $cmd -Verb RunAs -WindowStyle Hidden -Wait`
      ].join('; ');
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript], {
        windowsHide: true,
        timeout: 30000
      }, err2 => {
        if (err2) {
          console.warn('[firewall] 自动配置 Windows 防火墙白名单未完成（用户可能取消了权限确认）:', err2.message);
          return resolve({ ok: false, error: err2.message });
        }
        console.log('[firewall] 已自动将相册程序加入 Windows 防火墙入站白名单:', exePath);
        resolve({ ok: true, added: true });
      });
    });
  });
}

async function setWebModeEnabled(enabled) {
  await store.ready;
  const want = !!enabled;
  const wa = ensureWebAuthState();
  if (want) {
    if (!wa.username || !wa.passwordHash) {
      return fail('开启网页模式前，请先设置账号和密码');
    }
    if (!Array.isArray(store.data.settings.webWhitelist) || !store.data.settings.webWhitelist.length) {
      store.data.settings.webWhitelist = getWebServerMod().getDefaultWhitelist();
    }
    const port = Number(store.data.settings.webPort) || 27182;
    const httpsPort = Number(store.data.settings.webHttpsPort) || 27183;
    if (port === httpsPort) {
      return fail('HTTP 端口与 HTTPS 端口不能相同，请先修改其中一个端口');
    }
    try {
      await ensureWebServer().start(port, httpsPort);
    } catch (err) {
      const badPort = err && err.isHttpsPort ? httpsPort : port;
      const msg = err && err.code === 'EADDRINUSE'
        ? `端口 ${badPort} 已被其他程序占用，请更换端口后重试`
        : ((err && err.message) || '启动网页服务失败');
      return fail(msg);
    }
    store.data.settings.webEnabled = true;
    store.flush();
    // 确保 Windows 防火墙已放行当前程序入站流量（安装版已放行时静默通过，解压版首次开启自动补加）
    ensureWindowsFirewallRule().catch(() => {});
  } else {
    store.data.settings.webEnabled = false;
    if (webServer) await webServer.stop();
    store.flush();
  }
  updateTrayMenu();
  return ok(buildWebStatusPayload());
}

ipcMain.handle('web:setEnabled', async (e, enabled) => {
  return setWebModeEnabled(enabled);
});

ipcMain.handle('web:setAllowPublic', async (e, allow) => {
  await store.ready;
  store.data.settings.webAllowPublic = !!allow;
  store.flush();
  return ok(buildWebStatusPayload());
});

ipcMain.handle('web:setPort', async (e, rawPort) => {
  await store.ready;
  const port = Math.floor(Number(rawPort));
  if (!Number.isFinite(port) || port < 1024 || port > 65535) {
    return fail('端口号需为 1024–65535 之间的整数');
  }
  const httpsPort = Number(store.data.settings.webHttpsPort) || 27183;
  if (port === httpsPort) {
    return fail('HTTP 端口不能与 HTTPS 端口相同');
  }
  const prevPort = Number(store.data.settings.webPort) || 27182;
  if (port === prevPort) return ok(buildWebStatusPayload());
  store.data.settings.webPort = port;
  if (store.data.settings.webEnabled) {
    try {
      await ensureWebServer().start(port, httpsPort);
    } catch (err) {
      store.data.settings.webPort = prevPort;
      try { await ensureWebServer().start(prevPort, httpsPort); } catch (e2) {}
      const msg = err && err.code === 'EADDRINUSE'
        ? `端口 ${port} 已被占用，已恢复为 ${prevPort}`
        : ((err && err.message) || '切换 HTTP 端口失败');
      return fail(msg);
    }
  }
  store.flush();
  return ok(buildWebStatusPayload());
});

ipcMain.handle('web:setHttpsPort', async (e, rawPort) => {
  await store.ready;
  const httpsPort = Math.floor(Number(rawPort));
  if (!Number.isFinite(httpsPort) || httpsPort < 1024 || httpsPort > 65535) {
    return fail('端口号需为 1024–65535 之间的整数');
  }
  const httpPort = Number(store.data.settings.webPort) || 27182;
  if (httpsPort === httpPort) {
    return fail('HTTPS 端口不能与 HTTP 端口相同');
  }
  const prevHttpsPort = Number(store.data.settings.webHttpsPort) || 27183;
  if (httpsPort === prevHttpsPort) return ok(buildWebStatusPayload());
  store.data.settings.webHttpsPort = httpsPort;
  if (store.data.settings.webEnabled) {
    try {
      await ensureWebServer().start(httpPort, httpsPort);
    } catch (err) {
      store.data.settings.webHttpsPort = prevHttpsPort;
      try { await ensureWebServer().start(httpPort, prevHttpsPort); } catch (e2) {}
      const msg = err && err.code === 'EADDRINUSE'
        ? `端口 ${httpsPort} 已被占用，已恢复为 ${prevHttpsPort}`
        : ((err && err.message) || '切换 HTTPS 端口失败');
      return fail(msg);
    }
  }
  store.flush();
  return ok(buildWebStatusPayload());
});

ipcMain.handle('web:setup2fa', async () => {
  await store.ready;
  const wa = ensureWebAuthState();
  if (!wa.username || !wa.passwordHash) return fail('请先设置网页版账号和密码');
  if (wa.totpEnabled && wa.totpQrShown) {
    return fail('二次验证二维码已生成且不可重复查看，如需重新绑定请点击「重置二维码」');
  }
  const tq = getTotpQr();
  const secret = tq.generateTotpSecret(20);
  const uri = tq.buildOtpAuthUri(wa.username, secret, '相册');
  const qrSvg = tq.renderQrSvg(uri, 224);
  wa.totpEnabled = true;
  wa.totpSecret = secret;
  wa.totpQrShown = true;
  store.flush();
  return ok({ qrSvg, secret, issuer: '相册', account: wa.username, status: buildWebStatusPayload() });
});

ipcMain.handle('web:reset2fa', async () => {
  await store.ready;
  const wa = ensureWebAuthState();
  if (!wa.username || !wa.passwordHash) return fail('请先设置网页版账号和密码');
  const tq = getTotpQr();
  const secret = tq.generateTotpSecret(20);
  const uri = tq.buildOtpAuthUri(wa.username, secret, '相册');
  const qrSvg = tq.renderQrSvg(uri, 224);
  wa.totpEnabled = true;
  wa.totpSecret = secret;
  wa.totpQrShown = true;
  wa.trustedDevices = [];
  if (webServer) webServer.revokeAllSessions(true);
  store.flush();
  return ok({ qrSvg, secret, issuer: '相册', account: wa.username, status: buildWebStatusPayload() });
});

ipcMain.handle('web:disable2fa', async () => {
  await store.ready;
  const wa = ensureWebAuthState();
  wa.totpEnabled = false;
  wa.totpSecret = '';
  wa.totpQrShown = false;
  wa.trustedDevices = [];
  store.flush();
  return ok(buildWebStatusPayload());
});

ipcMain.handle('web:setWhitelist', async (e, list) => {
  await store.ready;
  const prevWl = getEffectiveWebWhitelist();
  if (list === null) {
    store.data.settings.webWhitelist = getWebServerMod().getDefaultWhitelist();
  } else {
    const cleaned = [...new Set(
      (Array.isArray(list) ? list : String(list || '').split(/[\r\n,;，；]+/))
        .map(x => String(x || '').trim())
        .filter(Boolean)
    )];
    if (!cleaned.length) return fail('白名单不能为空（至少保留一项 IP、网段或域名）');
    store.data.settings.webWhitelist = cleaned;
  }
  store.flush();
  // 若新增或修改了域名白名单且网页服务正在运行，自动刷新 HTTPS 证书 SAN 并平滑重载监听
  const nextWl = getEffectiveWebWhitelist();
  const domainSig = arr => arr.filter(x => x && !x.includes('/') && !x.includes(':') && !/^\d+\.\d+\.\d+\.\d+$/.test(x)).sort().join(',');
  if (store.data.settings.webEnabled && webServer && webServer.running && domainSig(prevWl) !== domainSig(nextWl)) {
    const httpPort = Number(store.data.settings.webPort) || 27182;
    const httpsPort = Number(store.data.settings.webHttpsPort) || 27183;
    try {
      await webServer.stop();
      await webServer.start(httpPort, httpsPort);
    } catch (err) {
      console.error('[web] reload TLS cert after whitelist update failed:', err && err.message);
    }
  }
  return ok(buildWebStatusPayload());
});

ipcMain.handle('web:clearTrustedDevices', async () => {
  await store.ready;
  const wa = ensureWebAuthState();
  wa.trustedDevices = [];
  store.flush();
  return ok(buildWebStatusPayload());
});
