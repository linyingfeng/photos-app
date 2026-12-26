'use strict';
/**
 * 相册全局性能模式控制（CPU 进程树上限 + 显卡 GPU 批大小与占空比节流）。
 *
 * 三档（对 CPU 与 GPU 同时实时生效，无需重启）：
 *   performance 性能（100%）—— CPU 不限速 + 全并发解码；GPU 满血大 Batch 零等待，尽量吃满显卡算力与显存
 *   balanced    平衡（50%） —— 全进程树 CPU 硬上限 50%；GPU 批大小减半 + 50% 动态占空比节流
 *   powersave   省电（20%） —— 全进程树 CPU 硬上限 20%；GPU 小 Batch + 20% 动态占空比节流，低功耗静音
 */
const os = require('os');

const MODES = ['performance', 'balanced', 'powersave'];
let mode = 'performance';

function setMode(m) {
  if (MODES.includes(m)) mode = m;
}
function getMode() { return mode; }

/** CPU 推理线程数（仅在无可用显卡回退 CPU 或轻量 CPU 子模型生效）。 */
function threads() {
  const envN = Number(process.env.FACE_THREADS);
  if (Number.isFinite(envN) && envN > 0) return Math.floor(envN);
  const cores = os.cpus().length || 4;
  if (mode === 'balanced') return Math.min(6, Math.max(1, Math.floor(cores * 0.375)));
  if (mode === 'powersave') return Math.max(1, Math.floor(cores * 0.2));
  return Math.min(8, Math.max(1, Math.floor(cores * 0.5)));
}

/** 兼容旧调用接口（实际 GPU 节流已由 gpu-accel.js 按批执行耗时做动态占空比控制）。 */
function gpuYieldMs() {
  if (mode === 'powersave') return 60;
  if (mode === 'balanced') return 15;
  return 0;
}

/** 生成 ONNX Runtime CPU session 基础选项；始终写入显式线程数。 */
function sessionOptions(extra) {
  const opt = Object.assign({ executionProviders: ['cpu'], graphOptimizationLevel: 'all' }, extra || {});
  const n = threads();
  if (n > 0) {
    opt.intraOpNumThreads = n;
    opt.interOpNumThreads = 1;
  }
  return opt;
}

/** 释放 session（模式切换或分批重建时调用）。 */
function release(session) {
  try {
    if (session && typeof session.release === 'function') {
      const r = session.release();
      if (r && typeof r.catch === 'function') r.catch(() => {});
    }
  } catch (e) {}
}

module.exports = { MODES, setMode, getMode, threads, gpuYieldMs, sessionOptions, release };
