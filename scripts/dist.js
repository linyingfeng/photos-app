'use strict';
/**
 * Windows 发布构建编排脚本（npm run dist）：
 *  1) 先备份旧安装版到 dist/old-versions/（仅保留最近 3 份）；
 *  2) 若便携/解压目录版 dist/win-unpacked/resources/models 中已存在模型文件，
 *     构建前同盘原子移出暂存（1ms 零拷贝），既保持安装版轻量（不打入模型），
 *     又彻底避免 electron-builder 重建 win-unpacked 时误删便携版模型；
 *  3) 执行 electron-builder --win --x64，无论成功或失败均在 finally 中无损还原便携版模型目录。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const unpackedModels = path.join(distDir, 'win-unpacked', 'resources', 'models');
const preserveDir = path.join(distDir, '.win-unpacked-models-preserve');

function hasAnyFiles(dir) {
  try {
    if (!fs.existsSync(dir)) return false;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isFile()) return true;
      if (entry.isDirectory() && hasAnyFiles(full)) return true;
    }
  } catch (e) {}
  return false;
}

function runOrExit(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, Object.assign({ stdio: 'inherit', cwd: rootDir, shell: false }, opts));
  if (r.error) throw r.error;
  if (r.status !== 0) process.exit(r.status || 1);
}

// 1) 备份旧安装版
runOrExit(process.execPath, [path.join(__dirname, 'backup-dist.js')]);

// 2) 暂存便携版模型目录（防止 electron-builder 清空 dist/win-unpacked 时删除模型）
let preserved = false;
if (hasAnyFiles(unpackedModels)) {
  if (fs.existsSync(preserveDir)) {
    throw new Error(`发现残留暂存目录：${preserveDir}，请先人工确认后再重新打包`);
  }
  fs.mkdirSync(distDir, { recursive: true });
  fs.renameSync(unpackedModels, preserveDir);
  preserved = true;
  console.log('[dist] 已暂存便携版模型目录 -> dist/.win-unpacked-models-preserve');
} else if (fs.existsSync(preserveDir) && hasAnyFiles(preserveDir)) {
  // 若上次异常中断留下暂存目录，本次构建完成后自动还原
  preserved = true;
  console.log('[dist] 检测到上次残留模型暂存目录，将在构建完成后自动还原');
}

// 3) 执行 electron-builder，并在 finally 中无损还原便携版模型目录
let buildCode = 0;
try {
  const ebBin = path.join(rootDir, 'node_modules', '.bin', process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder');
  const r = spawnSync(ebBin, ['--win', '--x64'], {
    stdio: 'inherit',
    cwd: rootDir,
    shell: process.platform === 'win32'
  });
  if (r.error) throw r.error;
  buildCode = r.status || 0;
} finally {
  if (preserved && fs.existsSync(preserveDir)) {
    const parentRes = path.dirname(unpackedModels);
    try {
      fs.mkdirSync(parentRes, { recursive: true });
      if (fs.existsSync(unpackedModels) && !hasAnyFiles(unpackedModels)) {
        fs.rmSync(unpackedModels, { recursive: true, force: true });
      }
      if (!fs.existsSync(unpackedModels)) {
        fs.renameSync(preserveDir, unpackedModels);
        console.log('[dist] 已无损还原便携版模型目录 -> dist/win-unpacked/resources/models');
      } else {
        console.warn(`[dist] 目标目录已存在文件，暂存模型仍安全保留在 ${preserveDir}`);
      }
    } catch (e) {
      console.error(`[dist] 还原便携版模型目录失败（文件仍安全保存在 ${preserveDir}）:`, e.message);
    }
  } else {
    // 若便携版尚未放置模型，确保空目录结构存在，便于用户直接导入或放入模型
    try {
      for (const sub of ['face', 'clipcn', 'scene']) {
        fs.mkdirSync(path.join(unpackedModels, sub), { recursive: true });
      }
    } catch (e) {}
  }
}

if (buildCode !== 0) process.exit(buildCode);
