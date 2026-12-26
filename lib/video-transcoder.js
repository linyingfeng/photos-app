'use strict';
/**
 * 视频后台硬件/软件实时转码流引擎（专为移动端网页版降低带宽设计）：
 *  - 自动探测并优先使用 GPU 硬件编码器（NVIDIA NVENC → AMD AMF → Intel QSV → Windows MF），
 *    不可用或遇异常编码格式时自动无感回退至 libx264 软解/软编；
 *  - 根据原视频分辨率动态生成可用画质档位（原生 / 4K / 2K / 1080P / 720P / 480P / 360P）；
 *  - 采用 Fragmented MP4 流式输出（零磁盘占用、秒开起播），支持从任意时间点（?start=秒）接续转码；
 *  - 客户端断开、切换视频、切换分辨率或停止服务时立即终止对应 ffmpeg 进程，杜绝 GPU/CPU 残留占用；
 *  - 全部参数严格白名单校验，使用 spawn 参数数组（无 shell 拼接），杜绝命令注入。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const QUALITY_TIERS = [
  { id: '4k',    label: '4K',    shortSide: 2160, maxLong: 3840, bitrate: '14000k', maxrate: '18000k', bufsize: '28000k', audioBitrate: '192k' },
  { id: '2k',    label: '2K',    shortSide: 1440, maxLong: 2560, bitrate: '8000k',  maxrate: '10500k', bufsize: '16000k', audioBitrate: '160k' },
  { id: '1080p', label: '1080P', shortSide: 1080, maxLong: 1920, bitrate: '4200k',  maxrate: '5600k',  bufsize: '8400k',  audioBitrate: '128k' },
  { id: '720p',  label: '720P',  shortSide: 720,  maxLong: 1280, bitrate: '2200k',  maxrate: '3000k',  bufsize: '4400k',  audioBitrate: '128k' },
  { id: '480p',  label: '480P',  shortSide: 480,  maxLong: 854,  bitrate: '1100k',  maxrate: '1500k',  bufsize: '2200k',  audioBitrate: '96k'  },
  { id: '360p',  label: '360P',  shortSide: 360,  maxLong: 640,  bitrate: '650k',   maxrate: '900k',   bufsize: '1300k',  audioBitrate: '96k'  }
];
const QUALITY_MAP = new Map(QUALITY_TIERS.map(t => [t.id, t]));

const HW_ENCODER_CANDIDATES = [
  { name: 'h264_nvenc', label: 'NVIDIA NVENC 硬编', hw: true },
  { name: 'h264_amf',   label: 'AMD AMF 硬编',      hw: true },
  { name: 'h264_qsv',   label: 'Intel QSV 硬编',    hw: true },
  { name: 'h264_mf',    label: 'Windows MF 硬编',   hw: true },
  { name: 'libx264',    label: 'CPU 软编 (x264)',   hw: false }
];

function resolveFfmpegPath() {
  try {
    let p = require('ffmpeg-static');
    if (p && p.includes('app.asar') && !p.includes('app.asar.unpacked')) {
      const unpacked = p.replace('app.asar', 'app.asar.unpacked');
      if (fs.existsSync(unpacked)) p = unpacked;
    }
    if (p && fs.existsSync(p)) return p;
  } catch (e) {}
  return null;
}

/** 根据原视频分辨率返回可选清晰度列表（始终以「原生」为首项，其余仅保留低于原生分辨率的档位）。 */
function getAvailableQualities(width, height) {
  const w = Math.max(0, Number(width) || 0);
  const h = Math.max(0, Number(height) || 0);
  const list = [{ id: 'native', label: '原生', isNative: true }];
  if (!w || !h) {
    // 缺少尺寸元数据时提供常用 1080P 及以下档位兜底
    for (const t of QUALITY_TIERS) {
      if (t.shortSide <= 1080) list.push({ id: t.id, label: t.label, shortSide: t.shortSide, maxLong: t.maxLong });
    }
    return list;
  }
  const srcShort = Math.min(w, h);
  const srcLong = Math.max(w, h);
  for (const t of QUALITY_TIERS) {
    // 原生视频必须明显高于该档位才提供降码率选项（留 40px / 120px 容差兼容非标准宽高比）
    if (srcShort > t.shortSide + 40 || srcLong > t.maxLong + 120) {
      list.push({ id: t.id, label: t.label, shortSide: t.shortSide, maxLong: t.maxLong });
    }
  }
  return list;
}

function getTier(qualityId) {
  return QUALITY_MAP.get(String(qualityId || '').toLowerCase()) || null;
}

function buildEncoderArgs(encoderName, tier) {
  if (encoderName === 'h264_nvenc') {
    return [
      '-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'll', '-rc', 'vbr',
      '-b:v', tier.bitrate, '-maxrate', tier.maxrate, '-bufsize', tier.bufsize,
      '-g', '48', '-bf', '0'
    ];
  }
  if (encoderName === 'h264_amf') {
    return [
      '-c:v', 'h264_amf', '-usage', 'lowlatency', '-quality', 'speed', '-rc', 'vbr_latency',
      '-b:v', tier.bitrate, '-maxrate', tier.maxrate, '-bufsize', tier.bufsize,
      '-g', '48'
    ];
  }
  if (encoderName === 'h264_qsv') {
    return [
      '-c:v', 'h264_qsv', '-preset', 'veryfast',
      '-b:v', tier.bitrate, '-maxrate', tier.maxrate, '-bufsize', tier.bufsize,
      '-g', '48'
    ];
  }
  if (encoderName === 'h264_mf') {
    return [
      '-c:v', 'h264_mf', '-rate_control', 'cbr',
      '-b:v', tier.bitrate, '-g', '48'
    ];
  }
  return [
    '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'high', '-level', '4.1',
    '-b:v', tier.bitrate, '-maxrate', tier.maxrate, '-bufsize', tier.bufsize,
    '-g', '48'
  ];
}

function buildScaleFilter(tier) {
  // 横竖屏通用等比缩放，不放大原视频，强制偶数宽高 + yuv420p（兼容全部手机与 10-bit HDR 转 8-bit）
  const maxL = tier.maxLong;
  return `scale='if(gte(iw,ih),min(iw,${maxL}),-2)':'if(gte(iw,ih),-2,min(ih,${maxL}))':flags=fast_bilinear,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p`;
}

function probeSingleEncoder(ffmpegPath, encoderName) {
  return new Promise(resolve => {
    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=black:s=256x256:d=0.08:r=25',
      '-frames:v', '2',
      '-pix_fmt', 'yuv420p',
      '-c:v', encoderName,
      '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      'pipe:1'
    ];
    let bytes = 0;
    let settled = false;
    const done = ok => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (e) {}
      done(false);
    }, 4500);
    child.stdout.on('data', chunk => { bytes += chunk.length; });
    child.on('error', () => { clearTimeout(timer); done(false); });
    child.on('close', code => {
      clearTimeout(timer);
      done(code === 0 && bytes > 64);
    });
  });
}

function listAvailableEncoderNames(ffmpegPath) {
  return new Promise(resolve => {
    execFile(ffmpegPath, ['-hide_banner', '-encoders'], { windowsHide: true, timeout: 4000 }, (err, stdout) => {
      if (err || !stdout) return resolve(new Set(['libx264']));
      const set = new Set();
      for (const line of String(stdout).split(/\r?\n/)) {
        const m = /^\s*V\S*\s+(\S+)/.exec(line);
        if (m) set.add(m[1]);
      }
      resolve(set);
    });
  });
}

class VideoTranscoder {
  constructor() {
    this.ffmpegPath = resolveFfmpegPath();
    this._capsPromise = null;
    this._caps = null;
    // 追踪运行中的转码进程：按客户端 sessionKey 单槽替换 + 全局集合兜底清理
    this._activeProcs = new Set();
    this._sessionProcs = new Map();
    this._hlsJobs = new Map(); // sessionKey -> { key, dir, child, lastAccess, readyPromise, done }
    this._hlsSweepTimer = setInterval(() => this._sweepIdleHls(), 60 * 1000);
    if (this._hlsSweepTimer.unref) this._hlsSweepTimer.unref();
  }

  isAvailable() {
    return !!(this.ffmpegPath && fs.existsSync(this.ffmpegPath));
  }

  async getCapabilities() {
    if (this._caps) return this._caps;
    if (this._capsPromise) return this._capsPromise;
    this._capsPromise = (async () => {
      if (!this.isAvailable()) {
        this._caps = { available: false, encoder: null, label: '不可用', hw: false, tiers: QUALITY_TIERS.map(t => ({ id: t.id, label: t.label })) };
        return this._caps;
      }
      const listed = await listAvailableEncoderNames(this.ffmpegPath);
      let chosen = { name: 'libx264', label: 'CPU 软编 (x264)', hw: false };
      for (const cand of HW_ENCODER_CANDIDATES) {
        if (!listed.has(cand.name)) continue;
        if (cand.name === 'libx264') {
          chosen = cand;
          break;
        }
        const works = await probeSingleEncoder(this.ffmpegPath, cand.name);
        if (works) {
          chosen = cand;
          break;
        }
      }
      this._caps = {
        available: true,
        encoder: chosen.name,
        label: chosen.label,
        hw: chosen.hw,
        tiers: QUALITY_TIERS.map(t => ({ id: t.id, label: t.label, shortSide: t.shortSide, maxLong: t.maxLong }))
      };
      console.log(`[transcode] 就绪：${chosen.label} (${chosen.name})`);
      return this._caps;
    })();
    return this._capsPromise;
  }

  _killProc(child) {
    if (!child || child.killed) return;
    try { child.kill('SIGKILL'); } catch (e) {}
  }

  _registerProc(sessionKey, child) {
    this._activeProcs.add(child);
    if (sessionKey) {
      const prev = this._sessionProcs.get(sessionKey);
      if (prev && prev !== child) this._killProc(prev);
      this._sessionProcs.set(sessionKey, child);
    }
  }

  _unregisterProc(sessionKey, child) {
    this._activeProcs.delete(child);
    if (sessionKey && this._sessionProcs.get(sessionKey) === child) {
      this._sessionProcs.delete(sessionKey);
    }
  }

  _cleanupHlsJob(job) {
    if (!job) return;
    if (job.child) this._killProc(job.child);
    if (job.dir) {
      try { fs.rmSync(job.dir, { recursive: true, force: true }); } catch (e) {}
    }
  }

  _sweepIdleHls() {
    const now = Date.now();
    for (const [sk, job] of this._hlsJobs.entries()) {
      if (now - job.lastAccess > 5 * 60 * 1000) {
        this._hlsJobs.delete(sk);
        this._cleanupHlsJob(job);
      }
    }
  }

  stopAll() {
    for (const child of Array.from(this._activeProcs)) {
      this._killProc(child);
    }
    this._activeProcs.clear();
    this._sessionProcs.clear();
    for (const job of this._hlsJobs.values()) {
      this._cleanupHlsJob(job);
    }
    this._hlsJobs.clear();
  }

  /** iOS Safari 原生 HLS 实时转码（.m3u8 + .ts 分片，兼容 iOS 禁止无 Content-Length fMP4 播放的限制）。 */
  async serveHls(req, res, filePath, { mediaId, quality, fileName, startSec = 0, sessionKey = '', headers = {} } = {}) {
    if (!this.isAvailable()) {
      res.writeHead(503, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers));
      return res.end(JSON.stringify({ ok: false, error: '后台转码引擎未就绪' }));
    }
    const tier = getTier(quality);
    if (!tier) {
      res.writeHead(400, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers));
      return res.end(JSON.stringify({ ok: false, error: '不支持的视频分辨率档位' }));
    }
    const safeStart = (Number.isFinite(Number(startSec)) && Number(startSec) > 0.2) ? Math.floor(Number(startSec)) : 0;
    const sk = String(sessionKey || 'anon');
    const jobKey = `${mediaId}|${tier.id}|${safeStart}`;

    // 请求分片：只允许严格的 seg_NNNNN.ts 文件名，绝不接受路径遍历
    if (fileName !== 'index.m3u8') {
      if (!/^seg_\d{5}\.ts$/.test(String(fileName || ''))) {
        res.writeHead(404);
        return res.end('Not Found');
      }
      const existing = this._hlsJobs.get(sk);
      if (!existing || existing.key !== jobKey) {
        res.writeHead(404);
        return res.end('Not Found');
      }
      existing.lastAccess = Date.now();
      const segPath = path.join(existing.dir, fileName);
      if (!fs.existsSync(segPath)) {
        res.writeHead(404);
        return res.end('Not Found');
      }
      const buf = await fs.promises.readFile(segPath);
      res.writeHead(200, Object.assign({
        'Content-Type': 'video/mp2t',
        'Content-Length': buf.length,
        'Cache-Control': 'no-store'
      }, headers));
      return res.end(req.method === 'HEAD' ? undefined : buf);
    }

    let job = this._hlsJobs.get(sk);
    if (!job || job.key !== jobKey || !fs.existsSync(job.dir)) {
      if (job) {
        this._hlsJobs.delete(sk);
        this._cleanupHlsJob(job);
      }
      const caps = await this.getCapabilities();
      const dir = path.join(os.tmpdir(), 'photos-hls-' + crypto.randomBytes(8).toString('hex'));
      fs.mkdirSync(dir, { recursive: true });
      const m3u8Path = path.join(dir, 'index.m3u8');
      const segPattern = path.join(dir, 'seg_%05d.ts');

      const spawnHls = (useHw) => {
        const encName = (useHw && caps.hw && caps.encoder) ? caps.encoder : 'libx264';
        const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
        if (useHw) args.push('-hwaccel', 'auto');
        if (safeStart > 0) args.push('-ss', String(safeStart));
        args.push(
          '-i', filePath,
          '-map', '0:v:0',
          '-map', '0:a:0?',
          '-vf', buildScaleFilter(tier),
          ...buildEncoderArgs(encName, tier),
          '-c:a', 'aac', '-b:a', tier.audioBitrate, '-ac', '2', '-ar', '48000',
          '-sn', '-dn',
          '-f', 'hls',
          '-hls_time', '2',
          '-hls_list_size', '0',
          '-hls_playlist_type', 'event',
          '-hls_flags', 'independent_segments',
          '-hls_segment_filename', segPattern,
          m3u8Path
        );
        const child = spawn(this.ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        this._activeProcs.add(child);
        return child;
      };

      job = { key: jobKey, dir, m3u8Path, child: null, lastAccess: Date.now(), done: false, failed: false };
      this._hlsJobs.set(sk, job);

      const startChild = (useHw) => {
        const child = spawnHls(useHw);
        job.child = child;
        child.on('close', code => {
          this._activeProcs.delete(child);
          if (job.child !== child) return;
          const hasM3u8 = fs.existsSync(m3u8Path);
          if (useHw && code !== 0 && !hasM3u8 && this._hlsJobs.get(sk) === job) {
            startChild(false);
          } else {
            job.done = true;
            if (code !== 0 && !hasM3u8) job.failed = true;
          }
        });
      };
      startChild(true);
    }
    job.lastAccess = Date.now();

    // 等待首片 .ts 与 index.m3u8 生成（最长 8 秒）
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (job.failed) break;
      if (fs.existsSync(job.m3u8Path)) {
        const txt = await fs.promises.readFile(job.m3u8Path, 'utf8').catch(() => '');
        if (txt.includes('.ts')) {
          // 把分片路径附带同一 start 查询参数以便稳定命中会话
          const patched = safeStart > 0
            ? txt.replace(/^(seg_\d{5}\.ts)$/gm, `$1?start=${safeStart}`)
            : txt;
          const buf = Buffer.from(patched, 'utf8');
          res.writeHead(200, Object.assign({
            'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
            'Content-Length': buf.length,
            'Cache-Control': 'no-store'
          }, headers));
          return res.end(req.method === 'HEAD' ? undefined : buf);
        }
      }
      if (job.done) break;
      await new Promise(r => setTimeout(r, 120));
    }
    res.writeHead(500, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers));
    return res.end(JSON.stringify({ ok: false, error: 'HLS 转码启动超时' }));
  }

  /**
   * 实时转码并流式写入 HTTP 响应（Fragmented MP4）。
   * 若硬件加速解码/编码在首字节前失败，自动回退一次至纯软件解码 + libx264 保障 100% 可播。
   */
  async streamTranscode(req, res, filePath, { quality, startSec = 0, sessionKey = '', headers = {} } = {}) {
    if (!this.isAvailable()) {
      res.writeHead(503, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers));
      return res.end(JSON.stringify({ ok: false, error: '后台转码引擎未就绪' }));
    }
    const tier = getTier(quality);
    if (!tier) {
      res.writeHead(400, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers));
      return res.end(JSON.stringify({ ok: false, error: '不支持的视频分辨率档位' }));
    }
    const caps = await this.getCapabilities();
    const safeStart = (Number.isFinite(Number(startSec)) && Number(startSec) > 0.2) ? Number(startSec) : 0;

    // 针对 HEAD 请求快速返回响应头（不启动转码进程）
    if (req.method === 'HEAD') {
      res.writeHead(200, Object.assign({
        'Content-Type': 'video/mp4',
        'Cache-Control': 'no-store',
        'X-Transcode-Quality': tier.id,
        'X-Transcode-Encoder': caps.encoder || 'libx264'
      }, headers));
      return res.end();
    }

    let clientClosed = false;
    let activeChild = null;
    const onClose = () => {
      clientClosed = true;
      if (activeChild) this._killProc(activeChild);
    };
    req.on('close', onClose);
    res.on('close', onClose);

    const runAttempt = (useHw) => new Promise(resolve => {
      if (clientClosed || res.writableEnded) return resolve({ done: true, bytes: 0 });
      const encName = (useHw && caps.hw && caps.encoder) ? caps.encoder : 'libx264';
      const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
      // 输入端硬解（auto 在 Windows 上自动尝试 D3D11VA/DXVA2，不支持时平滑回退）
      if (useHw) {
        args.push('-hwaccel', 'auto');
      }
      if (safeStart > 0) {
        args.push('-ss', safeStart.toFixed(3));
      }
      args.push(
        '-i', filePath,
        '-map', '0:v:0',
        '-map', '0:a:0?',
        '-vf', buildScaleFilter(tier),
        ...buildEncoderArgs(encName, tier),
        '-c:a', 'aac', '-b:a', tier.audioBitrate, '-ac', '2', '-ar', '48000',
        '-sn', '-dn',
        '-f', 'mp4',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
        'pipe:1'
      );

      let bytesSent = 0;
      let headersSent = false;
      let errText = '';
      const child = spawn(this.ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      activeChild = child;
      this._registerProc(sessionKey, child);

      child.stderr.on('data', d => {
        if (errText.length < 1200) errText += d.toString('utf8');
      });

      child.stdout.on('data', chunk => {
        if (clientClosed || res.writableEnded) {
          this._killProc(child);
          return;
        }
        if (!headersSent) {
          headersSent = true;
          res.writeHead(200, Object.assign({
            'Content-Type': 'video/mp4',
            'Cache-Control': 'no-store',
            'X-Transcode-Quality': tier.id,
            'X-Transcode-Encoder': encName
          }, headers));
        }
        bytesSent += chunk.length;
        const canContinue = res.write(chunk);
        if (!canContinue) {
          child.stdout.pause();
          res.once('drain', () => {
            if (!clientClosed && !child.killed) child.stdout.resume();
          });
        }
      });

      child.on('error', err => {
        this._unregisterProc(sessionKey, child);
        if (activeChild === child) activeChild = null;
        resolve({ done: false, bytes: bytesSent, code: -1, error: err && err.message });
      });

      child.on('close', code => {
        this._unregisterProc(sessionKey, child);
        if (activeChild === child) activeChild = null;
        resolve({ done: code === 0, bytes: bytesSent, code, error: errText.trim() });
      });
    });

    try {
      const first = await runAttempt(true);
      if (!clientClosed && first.bytes === 0 && !first.done && !res.headersSent) {
        console.warn(`[transcode] 硬解/硬编尝试失败，回退至 CPU 软编 (${tier.id}):`, first.error || first.code);
        const second = await runAttempt(false);
        if (!clientClosed && second.bytes === 0 && !res.headersSent) {
          res.writeHead(500, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers));
          res.end(JSON.stringify({ ok: false, error: '视频转码失败' }));
          return;
        }
      }
      if (!res.writableEnded) res.end();
    } finally {
      req.off('close', onClose);
      res.off('close', onClose);
    }
  }
}

module.exports = {
  VideoTranscoder,
  QUALITY_TIERS,
  getAvailableQualities,
  getTier,
  resolveFfmpegPath
};
