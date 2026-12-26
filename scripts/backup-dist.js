'use strict';
/**
 * 打包前自动备份与回收站清理脚本（npm run dist 会通过 predist 钩子自动调用）：
 *  1) 仅构建安装版（nsis）与解压目录版（win-unpacked），不生成便携版。
 *  2) 安装版：将 dist/ 下现有旧安装版移动到 dist/old-versions/（附加时间戳后缀），
 *     并在 dist/old-versions/ 中仅保留最新 3 个版本的安装版备份，更老的安装版移入系统回收站。
 *  3) 历史便携版：若 dist/ 或 dist/old-versions/ 中仍有遗留便携版，自动移入系统回收站。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const backupDir = path.join(distDir, 'old-versions');
const MAX_INSTALLER_BACKUPS = 3;

function fmtTimestamp(d) {
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function sendToRecycleBin(filePaths) {
  const existing = filePaths.filter(p => p && fs.existsSync(p));
  if (!existing.length) return [];
  const payloadB64 = Buffer.from(JSON.stringify(existing), 'utf8').toString('base64');
  const psScript = [
    'Add-Type -AssemblyName Microsoft.VisualBasic',
    `$json = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${payloadB64}'))`,
    '$files = ConvertFrom-Json $json',
    'if ($files -is [string]) { $files = @($files) }',
    'foreach ($f in $files) {',
    '  if (Test-Path -LiteralPath $f) {',
    '    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($f, "OnlyErrorDialogs", "SendToRecycleBin")',
    '  }',
    '}'
  ].join('; ');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    encoding: 'utf8',
    windowsHide: true
  });
  if (r.status !== 0) {
    const errMsg = (r.stderr || r.stdout || '').trim();
    throw new Error(`移入回收站失败：${errMsg || ('exit ' + r.status)}`);
  }
  return existing;
}

const toRecycle = [];

if (fs.existsSync(distDir)) {
  const rootFiles = fs.readdirSync(distDir);
  // 1) 备份 dist/ 下所有现存旧安装版到 dist/old-versions/
  const curInstallers = rootFiles.filter(n => /-安装版-.*\.exe$/i.test(n));
  if (curInstallers.length) {
    if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
    for (const installerName of curInstallers) {
      const installerSrc = path.join(distDir, installerName);
      let ts;
      try { ts = fmtTimestamp(fs.statSync(installerSrc).mtime); } catch (e) { ts = fmtTimestamp(new Date()); }
      const ext = path.extname(installerName);
      const base = installerName.slice(0, -ext.length);
      let dst = path.join(backupDir, `${base}_${ts}${ext}`);
      let seq = 1;
      while (fs.existsSync(dst)) {
        dst = path.join(backupDir, `${base}_${ts}-${seq}${ext}`);
        seq++;
      }
      try {
        fs.renameSync(installerSrc, dst);
      } catch (e) {
        if (e && (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES')) {
          console.error(`[backup] 无法备份 ${installerName}：文件正在被系统占用（请先关闭正在运行的相册程序，再重新打包）。`);
          process.exit(1);
        }
        fs.copyFileSync(installerSrc, dst);
        fs.unlinkSync(installerSrc);
      }
      const bm = installerSrc + '.blockmap';
      if (fs.existsSync(bm)) { try { fs.unlinkSync(bm); } catch (e) {} }
      console.log(`[backup] 已备份旧安装版: ${installerName} -> old-versions/${path.basename(dst)}`);
    }
  } else {
    console.log('[backup] dist 目录暂无旧安装版需要备份');
  }

  // 2) 清理 dist/ 下任何遗留便携版
  for (const name of rootFiles) {
    if (/-便携版-.*\.exe$/i.test(name)) toRecycle.push(path.join(distDir, name));
  }
}

if (fs.existsSync(backupDir)) {
  const entries = fs.readdirSync(backupDir).map(name => {
    const full = path.join(backupDir, name);
    let mtimeMs = 0, isFile = false;
    try {
      const st = fs.statSync(full);
      isFile = st.isFile();
      mtimeMs = st.mtimeMs;
    } catch (e) {}
    return { name, full, mtimeMs, isFile };
  }).filter(x => x.isFile);

  for (const p of entries.filter(x => /-便携版-.*\.exe$/i.test(x.name))) {
    toRecycle.push(p.full);
  }

  const oldInstallers = entries
    .filter(x => /-安装版-.*\.exe$/i.test(x.name))
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  for (const inst of oldInstallers.slice(MAX_INSTALLER_BACKUPS)) {
    toRecycle.push(inst.full);
  }
}

if (toRecycle.length) {
  try {
    const recycled = sendToRecycleBin(toRecycle);
    for (const p of recycled) {
      console.log(`[backup] 已移入系统回收站: ${path.relative(distDir, p)}`);
    }
  } catch (e) {
    console.error('[backup]', e.message);
    process.exit(1);
  }
}
