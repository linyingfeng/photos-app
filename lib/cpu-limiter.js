'use strict';
/**
 * 进程树级 CPU 硬限制（Windows Job Object，异步非阻塞，实时作用于整个相册软件）。
 *
 *  - 支持一次传入整个相册进程树的所有 PID（主进程 + 渲染进程 + GPU 合成进程 + AI 工作子进程），
 *    统一加入同一个具名 Windows Job Object 并实时更新 JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP；
 *  - 三档：performance 不限速(100%) / balanced 50% / powersave 20%。
 *
 * 2026-12-06 重大修复：限速 Job 层层嵌套导致整个软件越用越卡
 *  旧实现每次调用都新开一个 PowerShell 进程，在其中 CreateJobObject / SetInformationJobObject 后立即退出。
 *  Job 的最后一个句柄随进程关闭，对象名随即失效；下一次调用 OpenJobObject 失败，于是又新建一个 Job，
 *  并把整个进程树（主进程 + 渲染 + AI 工作进程）再套进去一层。Windows 嵌套 Job 的 CPU 上限是相乘的：
 *  每拉起一次 AI 工作进程（每池 init 都会调用一次）或每切一次性能档位，上限就再乘一次档位系数。
 *  实测 balanced(50%) 档位下连续 4 次人脸识别阶段：8s → 14s → 24s → 55s，
 *  工作进程实际可用 CPU 为 16 核 × 50% 的逐次平方（8 核 → 4 → 2 → 1 → 0.5），呈指数级变慢；
 *  performance 档位因不建 Job 而完全正常。
 *  现改为单个常驻 PowerShell 守护进程：它在自己的生命周期内一直持有 Job 句柄（名称始终有效），
 *  所有限速/解除能效降频指令都发给它串行执行。既杜绝嵌套，也免去每次调用重复编译 C# 的 1~2 秒开销。
 *  守护进程异常退出后本次运行不再重建 Job（旧 Job 仍随进程树继承并保持最后一次的档位），避免再次嵌套。
 */
const { spawn } = require('child_process');

const JOB_NAME = 'photos-app-cap-' + (process.env.USERNAME || 'user') + '-' + process.pid;
const MODE_RATE = { performance: 10000, balanced: 5000, powersave: 2000 }; // 百分比×100
const CALL_TIMEOUT_MS = 15000;

let _daemon = null;        // { child, ready, buf, waiters }
let _broken = false;       // 守护进程异常退出后置位：本次运行不再尝试限速（防止嵌套）
let _queue = Promise.resolve();

function buildDaemonScript(name) {
  return `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class FnCpuJob {
  [StructLayout(LayoutKind.Sequential)]
  public struct CPU_RATE_INFO { public uint ControlFlags; public uint CpuRate; }
  [StructLayout(LayoutKind.Sequential)]
  public struct POWER_THROTTLING { public uint Version; public uint ControlMask; public uint StateMask; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern IntPtr CreateJobObject(IntPtr a, string n);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern IntPtr OpenJobObject(uint a, bool i, string n);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool SetInformationJobObject(IntPtr h, int c, IntPtr p, uint s);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool AssignProcessToJobObject(IntPtr h, IntPtr p);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool SetProcessInformation(IntPtr h, int c, IntPtr p, uint s);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr OpenProcess(uint a, bool i, uint p);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool IsProcessInJob(IntPtr p, IntPtr j, out bool r);
  public const uint ENABLE=0x1; public const uint HARD_CAP=0x4; public const int INFO=15;
  public const int POWER_THROTTLING_INFO=4;
}
"@
$job = [IntPtr]::Zero
$jobName = '${name}'
$pt = New-Object FnCpuJob+POWER_THROTTLING
$pt.Version = 1
$pt.ControlMask = 1
$pt.StateMask = 0
$ptPtr = [Runtime.InteropServices.Marshal]::AllocHGlobal(12)
[Runtime.InteropServices.Marshal]::StructureToPtr($pt, $ptPtr, $false)
[Console]::Out.WriteLine('OK ready')
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $parts = $line.Trim().Split('|')
  $cmd = $parts[0]
  if ($cmd -eq 'exit') { break }
  if ($cmd -ne 'rate' -and $cmd -ne 'qos') { continue }
  $rate = 0
  $pids = @()
  if ($cmd -eq 'rate') {
    $rate = [int]$parts[1]
    if ($parts.Length -gt 2 -and $parts[2] -ne '') { $pids = $parts[2].Split(',') }
  } elseif ($parts.Length -gt 1 -and $parts[1] -ne '') { $pids = $parts[1].Split(',') }
  try {
    $assigned = 0
    $qos = 0
    $setOk = $false
    # Job 句柄只在守护进程内打开一次并一直持有（对象名因此始终有效，后续不会新建嵌套 Job）
    if ($cmd -eq 'rate' -and $job -eq [IntPtr]::Zero) {
      $job = [FnCpuJob]::OpenJobObject(0x1F001F, $false, $jobName)
      if ($job -eq [IntPtr]::Zero) { $job = [FnCpuJob]::CreateJobObject([IntPtr]::Zero, $jobName) }
    }
    foreach ($targetPid in $pids) {
      try {
        $hProc = [FnCpuJob]::OpenProcess(0x1F0FFF, $false, [uint32]$targetPid)
        if ($hProc -ne [IntPtr]::Zero) {
          if ([FnCpuJob]::SetProcessInformation($hProc, [FnCpuJob]::POWER_THROTTLING_INFO, $ptPtr, 12)) { $qos++ }
          if ($cmd -eq 'rate') {
            $inJob = $false
            [FnCpuJob]::IsProcessInJob($hProc, $job, [ref]$inJob) | Out-Null
            if ($inJob) { $assigned++ }
            elseif ([FnCpuJob]::AssignProcessToJobObject($job, $hProc)) { $assigned++ }
          }
          [FnCpuJob]::CloseHandle($hProc) | Out-Null
        }
      } catch {}
    }
    if ($cmd -eq 'rate') {
      $info = New-Object FnCpuJob+CPU_RATE_INFO
      if ($rate -le 0) {
        $info.ControlFlags = 0
        $info.CpuRate = 0
      } else {
        $info.ControlFlags = [FnCpuJob]::ENABLE -bor [FnCpuJob]::HARD_CAP
        $info.CpuRate = [uint32]$rate
      }
      $ptr = [Runtime.InteropServices.Marshal]::AllocHGlobal(8)
      [Runtime.InteropServices.Marshal]::StructureToPtr($info, $ptr, $false)
      $setOk = [FnCpuJob]::SetInformationJobObject($job, [FnCpuJob]::INFO, $ptr, 8)
      [Runtime.InteropServices.Marshal]::FreeHGlobal($ptr)
      [Console]::Out.WriteLine('OK job=' + $job.ToInt64() + ' assigned=' + $assigned + '/' + $pids.Length + ' noEcoQos=' + $qos + ' rate=' + $rate + ' set=' + $setOk)
    } else {
      [Console]::Out.WriteLine('OK noEcoQos=' + $qos + '/' + $pids.Length)
    }
  } catch {
    [Console]::Out.WriteLine('ERR ' + $_.Exception.Message)
  }
  [Console]::Out.Flush()
}
`;
}

/** 启动（或复用）常驻守护进程，返回其句柄描述；ready 在守护进程输出 "OK ready"（C# 类型编译完成）后 resolve。 */
function startDaemon() {
  if (_daemon) return _daemon;
  const d = { child: null, ready: null, buf: '', waiters: [], readyDone: false };
  _daemon = d;
  d.ready = new Promise((resolve, reject) => {
    const fail = err => {
      if (_daemon === d) _daemon = null;
      _broken = true;
      for (const w of d.waiters.splice(0)) w.reject(err);
      reject(err);
    };
    d.fail = fail;
    d.child = spawn('powershell', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', buildDaemonScript(JOB_NAME)
    ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    // PowerShell 的报错使用系统代码页（中文 Windows 为 GBK），按 GBK 解码保证日志可读
    const gbk = (() => { try { return new TextDecoder('gbk'); } catch (e) { return null; } })();
    d.child.stderr.on('data', chunk => {
      // 仅保留末尾 2KB：守护进程异常退出时把 PowerShell 的报错带进失败原因，便于排障
      const s = gbk ? gbk.decode(chunk) : chunk.toString('utf8');
      d.errText = String(d.errText || '') + s;
      if (d.errText.length > 2048) d.errText = d.errText.slice(-2048);
    });
    d.child.stdout.on('data', chunk => {
      d.buf += gbk ? gbk.decode(chunk) : chunk.toString('utf8');
      let i;
      while ((i = d.buf.indexOf('\n')) >= 0) {
        const line = d.buf.slice(0, i).trim();
        d.buf = d.buf.slice(i + 1);
        if (!line) continue;
        if (!d.readyDone) { d.readyDone = true; resolve(d); continue; }
        const w = d.waiters.shift();
        if (w) w.resolve(line);
      }
    });
    d.child.on('error', err => fail(new Error('cpu-limiter daemon spawn failed: ' + err.message)));
    d.child.on('exit', code => fail(new Error('cpu-limiter daemon exited: code=' + code + (d.errText ? ' | ' + d.errText.replace(/\s+/g, ' ').trim().slice(0, 600) : ''))));
  });
  return d;
}

/** 向守护进程发送一条指令并等待一行结果（_queue 串行化，保证连续切换档位按最终顺序生效）。 */
function daemonCall(line) {
  const run = async () => {
    if (_broken) return 'ERR disabled';
    const d = startDaemon();
    await d.ready;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = d.waiters.indexOf(w);
        if (idx >= 0) d.waiters.splice(idx, 1);
        try { d.child.kill(); } catch (e) {}
        reject(new Error('cpu-limiter daemon timeout'));
      }, CALL_TIMEOUT_MS);
      const w = {
        resolve: v => { clearTimeout(timer); resolve(v); },
        reject: e => { clearTimeout(timer); reject(e); }
      };
      d.waiters.push(w);
      try { d.child.stdin.write(line + '\n'); } catch (e) { clearTimeout(timer); reject(e); }
    });
  };
  _queue = _queue.then(run, run);
  return _queue;
}

/** 异步为指定 PID 列表关闭 Windows 11 后台 EcoQoS（能效降频），保持正常优先级且后台不降速。 */
async function disableEcoQosAsync(targetPids) {
  if (process.platform !== 'win32') return { ok: false, reason: 'not-windows' };
  const rawList = Array.isArray(targetPids) ? targetPids : [targetPids || process.pid];
  const pids = [...new Set(rawList.map(Number).filter(p => Number.isFinite(p) && p > 0))];
  if (!pids.length) return { ok: false, reason: 'empty' };
  try {
    const out = await daemonCall('qos|' + pids.join(','));
    if (!/^OK /.test(out)) return { ok: false, reason: out.slice(0, 700) };
    return { ok: true, output: out.slice(3) };
  } catch (err) {
    return { ok: false, reason: String(err && err.message || err).slice(0, 700) };
  }
}

/**
 * 异步对整个相册进程树（传入 PID 数组或单个 PID）实时应用 CPU 档位，绝不阻塞主线程。
 * Job 句柄由守护进程长期持有：多次调用始终作用于同一个 Job，绝不再嵌套叠加。
 */
async function applyAsync(mode, targetPids) {
  if (process.platform !== 'win32') return { ok: false, reason: 'not-windows' };
  const rate = MODE_RATE[mode];
  if (rate == null) return { ok: false, reason: 'bad-mode' };
  const rawList = Array.isArray(targetPids) ? targetPids : [targetPids || process.pid];
  const pids = [...new Set(rawList.map(Number).filter(p => Number.isFinite(p) && p > 0))];
  if (!pids.length) pids.push(process.pid);

  // 性能档（无上限）且守护进程尚未启动（从未建过 Job）：零开销跳过 PowerShell
  if (rate >= 10000 && !_daemon) {
    return { ok: true, mode, rate, skipped: true };
  }
  try {
    const out = await daemonCall('rate|' + rate + '|' + pids.join(','));
    if (!/^OK /.test(out)) return { ok: false, mode, reason: out.slice(0, 700) };
    return { ok: true, mode, rate, output: out.slice(3) };
  } catch (err) {
    return { ok: false, mode, reason: String(err && err.message || err).slice(0, 700) };
  }
}

function forgetPid() { /* 兼容旧接口：守护进程按 PID 实时处理，无需维护已分配列表 */ }

function apply(mode, targetPids) {
  applyAsync(mode, targetPids).catch(() => {});
  return { ok: true, mode, async: true };
}

/** 应用退出时结束守护进程（它随后释放 Job 句柄）。 */
function dispose() {
  const d = _daemon;
  if (!d) return;
  _daemon = null;
  try { d.child.stdin.write('exit\n'); } catch (e) {}
  setTimeout(() => { try { d.child.kill(); } catch (e) {} }, 800).unref();
}

module.exports = { apply, applyAsync, disableEcoQosAsync, forgetPid, dispose, JOB_NAME, MODE_RATE };
