'use strict';
/**
 * 通用显卡 GPU 加速管理（DirectML / DXGI，跨厂商原生支持 NVIDIA / AMD / Intel 独显与核显）。
 *
 * 2026-12-03 深度优化：
 *  - 使用 DXGI `IDXGIFactory1::EnumAdapters1` 枚举真实硬件适配器索引（deviceId）、厂商 ID 与显存容量，
 *    彻底解决双显卡（核显+独显）电脑上固定 deviceId=0 误选核显的问题：
 *      · 独显优先（NVIDIA RTX/GTX/Quadro、AMD Radeon RX/PRO、Intel Arc）；
 *      · 无独显时自动调用 AMD Radeon 核显 / Intel Iris Xe / UHD 核显；
 *      · 自动过滤 Microsoft Basic Render Driver 等软件渲染器（DXGI_ADAPTER_FLAG_SOFTWARE）。
 *  - 根据实际显存（独显专用显存 / 核显共享显存）与当前「性能模式」自动匹配最佳 GPU 批处理规模：
 *      · 性能（100%）：满血大 Batch + 双缓冲零等待，充分吃满显卡算力与显存；
 *      · 平衡（50%）：中等 Batch + 50% 占空比动态节流，同步降低显卡与 CPU 占用；
 *      · 省电（20%）：小 Batch + 20% 占空比动态节流，整机静音低功耗。
 *  - 安全回退机制：任一模型 DirectML 会话失败均自动回退 CPU，绝不中断识别流程。
 */
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

let _ort = null;
let _gpuInfo = null;      // { available, provider, deviceId, adapterName, vendor, vramMB, sharedMB, isDiscrete, adapters }
let _probePromise = null;
let _dmlBroken = false;

function getOrt() {
  if (!_ort) _ort = require('onnxruntime-node');
  return _ort;
}

/** 检测 onnxruntime-node 目录中是否包含 DirectML.dll（仅 Windows x64/arm64）。 */
function hasDirectMlBinary() {
  if (process.platform !== 'win32') return false;
  try {
    const pkgDir = path.dirname(require.resolve('onnxruntime-node/package.json'));
    const dll = path.join(pkgDir, 'bin', 'napi-v3', 'win32', process.arch, 'DirectML.dll');
    return fs.existsSync(dll);
  } catch (e) {
    return false;
  }
}

function classifyVendor(name, vendorIdHex) {
  const vid = String(vendorIdHex || '').toUpperCase();
  if (vid === '10DE') return 'NVIDIA';
  if (vid === '1002') return 'AMD';
  if (vid === '8086') return 'Intel';
  if (vid === '1414') return 'Software';
  const s = String(name || '').toLowerCase();
  if (/nvidia|geforce|rtx|gtx|quadro|tesla/.test(s)) return 'NVIDIA';
  if (/amd|radeon|rx\s?\d|firepro/.test(s)) return 'AMD';
  if (/intel|arc|iris|uhd|hd graphics/.test(s)) return 'Intel';
  if (/microsoft basic|virtual|vmware|parallels|remote|parsec|idd/.test(s)) return 'Software';
  return 'GPU';
}

function scoreAdapter(a) {
  // DXGI_ADAPTER_FLAG_SOFTWARE = 2
  if (a.isSoftware) return -1000;
  const s = String(a.name || '').toLowerCase();
  if (/microsoft basic|virtual|vmware|parallels|remote|parsec|idd|citrix/.test(s)) return -1000;

  let base = 100;
  if (a.vendor === 'NVIDIA') base = 500;
  else if (a.vendor === 'AMD') base = a.isDiscrete ? 480 : 260;
  else if (a.vendor === 'Intel') base = (/arc/.test(s) || a.isDiscrete) ? 450 : 220;
  else base = a.isDiscrete ? 300 : 150;

  // 专用显存越大权重越高（例如 16GB 独显 > 8GB 独显 > 4GB 独显 > 核显）
  return base + Math.min(400, Math.round((a.vramMB || 0) / 64));
}

function buildDxgiProbeScript() {
  return `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class FnDxgiProbe {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct DESC1 {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=128)] public string Description;
    public uint VendorId; public uint DeviceId; public uint SubSysId; public uint Revision;
    public UIntPtr DedicatedVideoMemory; public UIntPtr DedicatedSystemMemory; public UIntPtr SharedSystemMemory;
    public long AdapterLuid; public uint Flags;
  }
  [DllImport("dxgi.dll")] public static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr ppFactory);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] public delegate int EnumAd(IntPtr f, uint i, out IntPtr a);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] public delegate int GetD(IntPtr a, out DESC1 d);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] public delegate uint Rel(IntPtr o);
  public static void Run() {
    Guid g = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
    IntPtr fac;
    if (CreateDXGIFactory1(ref g, out fac) != 0) return;
    IntPtr vt = Marshal.ReadIntPtr(fac);
    var en = Marshal.GetDelegateForFunctionPointer<EnumAd>(Marshal.ReadIntPtr(vt, 12 * IntPtr.Size));
    for (uint i = 0; i < 16; i++) {
      IntPtr ad;
      if (en(fac, i, out ad) != 0) break;
      IntPtr avt = Marshal.ReadIntPtr(ad);
      var gd = Marshal.GetDelegateForFunctionPointer<GetD>(Marshal.ReadIntPtr(avt, 10 * IntPtr.Size));
      DESC1 d;
      if (gd(ad, out d) == 0) {
        Console.WriteLine(i + "|" + d.Description.Trim() + "|" + d.VendorId.ToString("X4") + "|" + ((long)d.DedicatedVideoMemory / 1048576) + "|" + ((long)d.SharedSystemMemory / 1048576) + "|" + d.Flags);
      }
      Marshal.GetDelegateForFunctionPointer<Rel>(Marshal.ReadIntPtr(avt, 2 * IntPtr.Size))(ad);
    }
    Marshal.GetDelegateForFunctionPointer<Rel>(Marshal.ReadIntPtr(vt, 2 * IntPtr.Size))(fac);
  }
}
"@
[FnDxgiProbe]::Run()
`;
}

/** 异步通过 DXGI 枚举本机全部显卡（获取真实 deviceId、厂商、独立/核显与显存容量）。 */
function detectGpuAsync() {
  if (_gpuInfo) return Promise.resolve(_gpuInfo);
  if (_probePromise) return _probePromise;

  _probePromise = new Promise(resolve => {
    const dmlBin = hasDirectMlBinary();
    if (!dmlBin || process.platform !== 'win32') {
      _gpuInfo = { available: false, provider: 'cpu', deviceId: -1, adapterName: '', vendor: 'CPU', vramMB: 0, sharedMB: 0, isDiscrete: false, adapters: [] };
      return resolve(_gpuInfo);
    }
    execFile('powershell', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', buildDxgiProbeScript()
    ], { encoding: 'utf8', timeout: 8000, windowsHide: true }, (err, stdout) => {
      const parsed = [];
      if (!err && stdout) {
        for (const rawLine of String(stdout).split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || !line.includes('|')) continue;
          const [idStr, name, vendorHex, vramStr, sharedStr, flagsStr] = line.split('|');
          const id = Number(idStr);
          const vramMB = Math.max(0, Number(vramStr) || 0);
          const sharedMB = Math.max(0, Number(sharedStr) || 0);
          const flags = Number(flagsStr) || 0;
          const isSoftware = (flags & 2) !== 0;
          const vendor = classifyVendor(name, vendorHex);
          // 专用显存 >= 1024MB 视为独立显卡，否则多为核显（Intel UHD/Iris Xe、AMD APU）
          const isDiscrete = !isSoftware && vramMB >= 1024 && !/uhd|iris|hd graphics/i.test(name);
          const item = { id, name: String(name || '').trim(), vendor, vendorHex, vramMB, sharedMB, isDiscrete, isSoftware };
          item.score = scoreAdapter(item);
          parsed.push(item);
        }
      }

      const hw = parsed.filter(a => a.score > 0);
      const best = hw.slice().sort((a, b) => b.score - a.score)[0] || null;
      if (best) {
        _gpuInfo = {
          available: true,
          provider: 'dml',
          deviceId: best.id,
          adapterName: best.name,
          vendor: best.vendor,
          vramMB: best.vramMB,
          sharedMB: best.sharedMB,
          isDiscrete: best.isDiscrete,
          adapters: hw.map(a => ({ id: a.id, name: a.name, vendor: a.vendor, vramMB: a.vramMB, isDiscrete: a.isDiscrete }))
        };
      } else if (parsed.length > 0 && hw.length === 0) {
        // 仅检测到软件渲染器（无硬件核显/独显），直接走 CPU
        _gpuInfo = { available: false, provider: 'cpu', deviceId: -1, adapterName: '', vendor: 'CPU', vramMB: 0, sharedMB: 0, isDiscrete: false, adapters: [] };
      } else {
        // DXGI 探测异常时保守尝试 deviceId=0
        _gpuInfo = { available: dmlBin, provider: dmlBin ? 'dml' : 'cpu', deviceId: 0, adapterName: 'DirectML GPU', vendor: 'GPU', vramMB: 4096, sharedMB: 4096, isDiscrete: false, adapters: [] };
      }
      resolve(_gpuInfo);
    });
  });
  return _probePromise;
}

function getGpuInfo() {
  if (_gpuInfo) return _gpuInfo;
  const dmlBin = hasDirectMlBinary();
  return {
    available: dmlBin && !_dmlBroken,
    provider: (dmlBin && !_dmlBroken) ? 'dml' : 'cpu',
    deviceId: 0,
    adapterName: dmlBin ? 'DirectML GPU' : '',
    vendor: dmlBin ? 'GPU' : 'CPU',
    vramMB: 0,
    sharedMB: 0,
    isDiscrete: false,
    adapters: []
  };
}

function canUseDml() {
  if (_dmlBroken || process.env.FNO_DISABLE_GPU === '1') return false;
  if (_gpuInfo) return _gpuInfo.available && _gpuInfo.provider === 'dml';
  return hasDirectMlBinary();
}

/**
 * 按真实显存计算满血 GPU 批处理与多队列并发参数：
 *  - 「设置 - 性能模式（100% / 50% / 20%）」仅限制 CPU 占用上限；
 *  - 只要存在可用的 AMD / NVIDIA / Intel 独显或核显，无论 CPU 性能模式处于哪一档，
 *    显卡始终保持 100% 满血并发与大 Batch（绝不对 GPU 人为休眠降速）！
 */
function getBatchProfile(perfMode = 'performance', infoOverride = null) {
  const info = infoOverride || getGpuInfo();
  if (!info.available || info.provider !== 'dml' || _dmlBroken) {
    return {
      provider: 'cpu',
      sceneWorkers: 1,
      faceWorkers: 1,
      imgBatch: 1,
      detBatch: 1,
      recBatch: 1,
      decodeConcurrency: perfMode === 'powersave' ? 1 : 2,
      dutyRatio: 1.0
    };
  }
  // 独显看专用显存；核显看专用+部分共享内存（上限按 4GB 档位保守保护）
  const effVram = info.isDiscrete
    ? (info.vramMB || 4096)
    : Math.min(4096, (info.vramMB || 0) + Math.floor((info.sharedMB || 4096) * 0.4));

  // 四档显存满血基线（任何 CPU 性能档位下 GPU 均全速运行，不降批、不降进程、不插休眠）：
  // 8GB+ 独显启用双 GPU 并发进程（双 D3D12 硬件队列）+ 每进程双缓冲预取，吃满显卡核心与显存。
  let base;
  if (effVram >= 11000) {
    // 12GB ~ 24GB+ 旗舰独显（RX 9070 XT 16G / RTX 4070 Ti / 4080 / 4090 / Arc A770 16G）
    base = { sceneWorkers: 2, faceWorkers: 2, imgBatch: 16, detBatch: 16, recBatch: 64, decodeConcurrency: 12 };
  } else if (effVram >= 7500) {
    // 8GB 主流独显（RTX 3070 / 4060 / RX 6600 XT / 7600 / Arc A750）：兼顾双任务防爆 8GB 显存
    base = { sceneWorkers: 2, faceWorkers: 1, imgBatch: 12, detBatch: 12, recBatch: 64, decodeConcurrency: 10 };
  } else if (effVram >= 3500) {
    // 4GB ~ 6GB 独显或大内存核显（RTX 3050 / GTX 1650 / Iris Xe / RDNA APU）
    if (!info.isDiscrete) {
      // 无独显核显（如 i5-12100 UHD 730 / Iris Xe）：保守批大小避免挤占共享系统内存引起卡顿
      base = { sceneWorkers: 1, faceWorkers: 1, imgBatch: 4, detBatch: 4, recBatch: 16, decodeConcurrency: 4 };
    } else {
      base = { sceneWorkers: 1, faceWorkers: 1, imgBatch: 12, detBatch: 8, recBatch: 40, decodeConcurrency: 8 };
    }
  } else {
    // 2GB ~ 3GB 轻薄本核显 / 入门独显（Intel UHD 等）
    base = { sceneWorkers: 1, faceWorkers: 1, imgBatch: 4, detBatch: 4, recBatch: 16, decodeConcurrency: 4 };
  }

  // 2026-12-06 物理内存保护：AI 工作进程（人脸 rec 249MB + CLIP ViT-H/14 + onnxruntime +
  // 解码缓冲）单个常驻约 1~1.5GB，12GB 内存机器若按显存开满 2+2 个工作进程极易 OOM。
  // 按整机内存封顶工作进程数与解码并发，显存再大也不突破内存安全线。
  const totalMemGB = Math.floor((os.totalmem() || 16 * 1073741824) / 1073741824);
  if (totalMemGB <= 14) {
    // ≤12~14GB：人脸/场景各 1 个工作进程，解码并发收紧，批大小减半
    base = {
      sceneWorkers: 1, faceWorkers: 1,
      imgBatch: Math.min(base.imgBatch, 8), detBatch: Math.min(base.detBatch, 8),
      recBatch: Math.min(base.recBatch, 32), decodeConcurrency: Math.min(base.decodeConcurrency, 6)
    };
  } else if (totalMemGB <= 20) {
    // 16~20GB：不开双进程池，保留较大批大小
    base = {
      sceneWorkers: Math.min(base.sceneWorkers, 1), faceWorkers: Math.min(base.faceWorkers, 1),
      imgBatch: base.imgBatch, detBatch: base.detBatch,
      recBatch: Math.min(base.recBatch, 48), decodeConcurrency: Math.min(base.decodeConcurrency, 8)
    };
  }

  return {
    provider: 'dml',
    sceneWorkers: base.sceneWorkers,
    faceWorkers: base.faceWorkers,
    imgBatch: base.imgBatch,
    detBatch: base.detBatch,
    recBatch: base.recBatch,
    decodeConcurrency: base.decodeConcurrency,
    dutyRatio: 1.0
  };
}

/** 保留兼容导出：有 GPU 时不再对显卡做人为休眠降速，始终零等待满速运行。 */
async function paceGpuBatch() {
  return;
}

/**
 * 创建支持 DirectML GPU 加速并带自动 CPU 回退的 ONNX Runtime InferenceSession。
 *  - modelSource 可为文件路径（string）或内存优化后的 Buffer/Uint8Array；
 *  - fallbackPath：当 modelSource 为 Buffer 且 DirectML 失败时，回退 CPU 使用原始文件路径；
 *  - 自动选用 DXGI 探测到的最佳硬件显卡 deviceId（支持 NVIDIA / AMD / Intel 独显与核显）。
 */
async function createSession(modelSource, perfLimit, opts = {}) {
  const ort = getOrt();
  const preferGpu = opts.preferGpu !== false && canUseDml();
  const baseCpu = perfLimit.sessionOptions({ logSeverityLevel: 3 });
  const label = opts.label || (typeof modelSource === 'string' ? path.basename(modelSource) : 'buffer-model');

  if (preferGpu) {
    const info = await detectGpuAsync();
    if (info.available && info.provider === 'dml' && !_dmlBroken) {
      // 有可用硬件显卡时只挂 DirectML 执行提供器，不做 GPU+CPU 混合计算；
      // 仅当整张模型无法在 DirectML 上初始化或本机无可用显卡时才整体回退 CPU。
      const dmlOpts = {
        executionProviders: [{ name: 'dml', deviceId: info.deviceId || 0 }],
        executionMode: 'sequential',
        enableMemPattern: false,
        graphOptimizationLevel: 'all',
        intraOpNumThreads: 1,
        interOpNumThreads: 1,
        logSeverityLevel: 3
      };
      try {
        const session = await ort.InferenceSession.create(modelSource, dmlOpts);
        return {
          session,
          provider: 'dml',
          deviceId: info.deviceId || 0,
          adapterName: info.adapterName,
          vendor: info.vendor,
          vramMB: info.vramMB,
          isDiscrete: info.isDiscrete
        };
      } catch (e) {
        console.warn('[gpu] DirectML 加载失败:', label, e.message);
        if (opts.noFallbackCpu) throw e;
        if (/directml|d3d12|dxgi|device|driver/i.test(String(e.message))) _dmlBroken = true;
      }
    }
  }

  if (opts.noFallbackCpu) throw new Error('DirectML unavailable');
  const cpuSource = opts.fallbackPath || modelSource;
  const session = await ort.InferenceSession.create(cpuSource, baseCpu);
  return { session, provider: 'cpu', deviceId: -1, adapterName: '', vendor: 'CPU', vramMB: 0, isDiscrete: false };
}

module.exports = {
  detectGpuAsync,
  getGpuInfo,
  canUseDml,
  getBatchProfile,
  paceGpuBatch,
  createSession
};
