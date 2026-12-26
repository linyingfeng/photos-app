'use strict';
/**
 * ONNX Runtime 推理会话「分批重建」守卫。
 *
 * 背景（2026-12-01 全量验证时定位）：
 *   onnxruntime-node 1.19.2 的 CPU ExecutionProvider 在单进程、单 session 长时间连续推理后
 *   （实测约 2000~2500 次 session.run 后）会偶发在 run 内部死锁。这是原生层阻塞，
 *   JS 的事件循环会一起停住，Promise 超时/看门狗都无法自救，只能杀进程。
 *   换 fp16 模型、换 int8 模型、单独跑可疑图片都能复现/或都能正常，说明与图片无关，
 *   而是「单个 session 的累计推理次数」相关。
 *
 * 对策：
 *   每完成 N 次推理（默认 100，可用环境变量 FNO_ORT_RECYCLE_EVERY 覆盖）就标记为「待重建」，
 *   并在「当前没有任何推理在跑」的安全点（每张图片开始处理时）释放并重建 session，
 *   把单个 session 的生命周期压到远低于触发阈值，从而规避死锁。
 *
 * 为什么必须卡「安全点」：
 *   session.release() 会销毁原生 session，如果此时还有 run 在途，会导致读取已释放内存。
 *   因此本模块用 inflight 计数保证只在 0 时才允许重建；不满足条件就推迟到下一次进入，
 *   绝不阻塞、绝不丢任务。
 */

const DEFAULT_EVERY = 100;
const DEFAULT_SLOW_MS = 3000;

function envEvery() {
  const n = Number(process.env.FNO_ORT_RECYCLE_EVERY);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_EVERY;
}

class Recycler {
  constructor(name, every) {
    this.name = String(name || 'ort');
    this.every = Number.isFinite(every) && every > 0 ? Math.floor(every) : envEvery();
    this.slowMs = (() => {
      const n = Number(process.env.FNO_ORT_SLOW_MS);
      return Number.isFinite(n) && n > 0 ? n : DEFAULT_SLOW_MS;
    })();
    this.runs = 0;        // 本轮 session 已完成的推理次数
    this.inflight = 0;    // 正在执行的推理数
    this.pending = false; // 已达到阈值，等待安全点重建
    this.generation = 0;  // 重建代次，便于日志排查
    this.slowHits = 0;    // 触发过「异常慢」的次数
  }

  enter() { this.inflight++; }
  leave() { if (this.inflight > 0) this.inflight--; }

  /** 记录一次推理完成；ms 为该次耗时。
   *  除了「每 N 次重建」，这里还有一条自适应规则：单次推理明显异常（默认 >3s，
   *  正常约 0.2s）说明 session/线程池已进入退化状态，立刻把它标记为待重建，
   *  下一个安全点就会换一个全新 session，避免一路劣化到完全卡死。 */
  note(ms) {
    this.runs++;
    // 连续变慢时不要每次都重建（反而更慢）：至少累计 5 次推理后才允许被「异常慢」提前触发。
    if (ms && ms > this.slowMs && this.runs >= 5) {
      this.slowHits++;
      this.runs = this.every;
    }
    if (this.runs >= this.every) this.pending = true;
  }

  /** 是否为「可以安全重建」的时刻：已到阈值且没有推理在跑。 */
  get due() { return this.pending && this.inflight === 0; }

  /** 重建完成后调用，清零计数。 */
  reset() {
    this.runs = 0;
    this.pending = false;
    this.generation++;
  }

  stats() {
    return {
      name: this.name, every: this.every, runs: this.runs,
      inflight: this.inflight, pending: this.pending, generation: this.generation,
      slowHits: this.slowHits, slowMs: this.slowMs
    };
  }
}

module.exports = { Recycler, DEFAULT_EVERY, envEvery };
