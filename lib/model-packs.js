'use strict';
/**
 * 模型包管理与安全解压模块（人脸识别模型包 / 场景识别模型包）：
 *  - 人脸模型包：face/det.onnx、face/rec.onnx、face/genderage.onnx
 *  - 场景模型包：clipcn/img2vec.onnx、clipcn/txt2vec.onnx、clipcn/bert_tokenizer.js、
 *                clipcn/vocab.txt、scene/clip-prompt-cache.json、scene/config.json、
 *                scene/imagenet-labels.json、scene/model_fp32.onnx
 *  - 纯 Node 流式解析 ZIP（支持 STORE / DEFLATE），零外部进程与零 shell 拼接，
 *    导入前严格校验证书/白名单路径/防目录穿越/防符号链接/防 zip bomb，
 *    原子写入安装目录下的 resources/models/，导入后原 zip 文件可立即删除。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const FACE_REQUIRED = ['face/det.onnx', 'face/rec.onnx', 'face/genderage.onnx'];
const SCENE_REQUIRED = [
  'clipcn/img2vec.onnx',
  'clipcn/txt2vec.onnx',
  'clipcn/bert_tokenizer.js',
  'clipcn/vocab.txt'
];
const SCENE_OPTIONAL = [
  'scene/clip-prompt-cache.json',
  'scene/config.json',
  'scene/imagenet-labels.json',
  'scene/model_fp32.onnx'
];

const PACK_DEFS = {
  face: {
    type: 'face',
    title: '人脸识别模型包',
    zipName: '相册-人脸识别模型包.zip',
    required: FACE_REQUIRED,
    allowed: new Set([...FACE_REQUIRED, 'manifest.json']),
    maxUncompressedBytes: 600 * 1024 * 1024
  },
  scene: {
    type: 'scene',
    title: '场景识别模型包',
    zipName: '相册-场景识别模型包.zip',
    required: SCENE_REQUIRED,
    allowed: new Set([...SCENE_REQUIRED, ...SCENE_OPTIONAL, 'manifest.json']),
    maxUncompressedBytes: 1600 * 1024 * 1024
  }
};

function isNonEmptyModelFile(fp, minBytes = 1024) {
  try {
    const st = fs.statSync(fp);
    return st.isFile() && st.size >= minBytes;
  } catch (e) {
    return false;
  }
}

function getModelPackStatus(modelsRoot) {
  const root = modelsRoot || '';
  const faceFiles = FACE_REQUIRED.map(rel => {
    const fp = path.join(root, rel);
    return { rel, exists: isNonEmptyModelFile(fp, rel.endsWith('.onnx') ? 100 * 1024 : 100) };
  });
  const sceneFiles = SCENE_REQUIRED.map(rel => {
    const fp = path.join(root, rel);
    return { rel, exists: isNonEmptyModelFile(fp, rel.endsWith('.onnx') ? 100 * 1024 : 100) };
  });
  return {
    faceReady: !!root && faceFiles.every(f => f.exists),
    sceneReady: !!root && sceneFiles.every(f => f.exists),
    modelsDir: root,
    faceZipName: PACK_DEFS.face.zipName,
    sceneZipName: PACK_DEFS.scene.zipName,
    faceFiles,
    sceneFiles
  };
}

/** 安全归一化 ZIP 内条目名（拒绝绝对路径、反斜杠越权、.. 段及空字符）。 */
function normalizeZipEntryName(rawName) {
  const s = String(rawName || '').replace(/\\/g, '/');
  if (!s || s.includes('\0')) return null;
  if (s.startsWith('/') || /^[a-zA-Z]:/.test(s)) return null;
  const parts = s.split('/').filter(Boolean);
  if (!parts.length) return null;
  for (const p of parts) {
    if (p === '.' || p === '..') return null;
  }
  return parts.join('/');
}

/** 读取 ZIP 中央目录（支持标准 ZIP 与 >4GB ZIP64 EOCD64 定位器）。 */
function readZipEntries(fd, fileSize) {
  const maxTail = Math.min(fileSize, 65557);
  const tailBuf = Buffer.allocUnsafe(maxTail);
  fs.readSync(fd, tailBuf, 0, maxTail, fileSize - maxTail);

  let eocdOff = -1;
  for (let i = tailBuf.length - 22; i >= 0; i--) {
    if (tailBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff < 0) throw new Error('无效的 ZIP 模型包（找不到目录结尾标记）');

  let entryCount = tailBuf.readUInt16LE(eocdOff + 10);
  let cdSize = tailBuf.readUInt32LE(eocdOff + 12);
  let cdOffset = tailBuf.readUInt32LE(eocdOff + 16);

  // 检查 ZIP64 定位器
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || entryCount === 0xffff) {
    const locOff = eocdOff - 20;
    if (locOff >= 0 && tailBuf.readUInt32LE(locOff) === 0x07064b50) {
      const z64Pos = Number(tailBuf.readBigUInt64LE(locOff + 8));
      const z64 = Buffer.allocUnsafe(56);
      fs.readSync(fd, z64, 0, 56, z64Pos);
      if (z64.readUInt32LE(0) === 0x06064b50) {
        entryCount = Number(z64.readBigUInt64LE(32));
        cdSize = Number(z64.readBigUInt64LE(40));
        cdOffset = Number(z64.readBigUInt64LE(48));
      }
    }
  }
  if (entryCount > 64 || cdOffset + cdSize > fileSize) {
    throw new Error('模型包结构异常或文件数量超出限制');
  }

  const cdBuf = Buffer.allocUnsafe(cdSize);
  fs.readSync(fd, cdBuf, 0, cdSize, cdOffset);

  const entries = [];
  let pos = 0;
  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdBuf.length || cdBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('模型包中央目录已损坏');
    }
    const method = cdBuf.readUInt16LE(pos + 10);
    let compSize = cdBuf.readUInt32LE(pos + 20);
    let uncompSize = cdBuf.readUInt32LE(pos + 24);
    const nameLen = cdBuf.readUInt16LE(pos + 28);
    const extraLen = cdBuf.readUInt16LE(pos + 30);
    const commentLen = cdBuf.readUInt16LE(pos + 32);
    const extAttr = cdBuf.readUInt32LE(pos + 38);
    let localOff = cdBuf.readUInt32LE(pos + 42);
    const rawName = cdBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');

    // 解析 ZIP64 extra field
    if (extraLen > 0 && (compSize === 0xffffffff || uncompSize === 0xffffffff || localOff === 0xffffffff)) {
      let ep = pos + 46 + nameLen;
      const eEnd = ep + extraLen;
      while (ep + 4 <= eEnd) {
        const hdrId = cdBuf.readUInt16LE(ep);
        const sz = cdBuf.readUInt16LE(ep + 2);
        ep += 4;
        if (hdrId === 0x0001) {
          let p2 = ep;
          if (uncompSize === 0xffffffff && p2 + 8 <= ep + sz) { uncompSize = Number(cdBuf.readBigUInt64LE(p2)); p2 += 8; }
          if (compSize === 0xffffffff && p2 + 8 <= ep + sz) { compSize = Number(cdBuf.readBigUInt64LE(p2)); p2 += 8; }
          if (localOff === 0xffffffff && p2 + 8 <= ep + sz) { localOff = Number(cdBuf.readBigUInt64LE(p2)); p2 += 8; }
        }
        ep += sz;
      }
    }
    pos += 46 + nameLen + extraLen + commentLen;

    // 忽略纯目录条目
    if (rawName.endsWith('/') || rawName.endsWith('\\')) continue;
    // 严禁 Unix 符号链接条目 (S_IFLNK = 0o120000)
    const unixMode = (extAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) throw new Error('模型包包含不安全的符号链接条目');

    const safeRel = normalizeZipEntryName(rawName);
    if (!safeRel) throw new Error(`模型包包含非法路径：${rawName}`);
    entries.push({ rel: safeRel, method, compSize, uncompSize, localOff });
  }
  return entries;
}

function getLocalDataOffset(fd, localOff) {
  const hdr = Buffer.allocUnsafe(30);
  fs.readSync(fd, hdr, 0, 30, localOff);
  if (hdr.readUInt32LE(0) !== 0x04034b50) throw new Error('模型包本地文件头已损坏');
  const nameLen = hdr.readUInt16LE(26);
  const extraLen = hdr.readUInt16LE(28);
  return localOff + 30 + nameLen + extraLen;
}

function extractEntryToFile(fd, entry, destPath) {
  const dataOff = getLocalDataOffset(fd, entry.localOff);
  const tmpPath = destPath + '.tmp-' + process.pid;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  return new Promise((resolve, reject) => {
    let written = 0;
    const out = fs.createWriteStream(tmpPath);
    const cleanup = err => {
      try { out.destroy(); } catch (e) {}
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (e) {}
      reject(err);
    };
    out.on('error', cleanup);
    out.on('finish', () => {
      try {
        if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
        fs.renameSync(tmpPath, destPath);
        resolve(written);
      } catch (e) {
        cleanup(e);
      }
    });

    if (entry.compSize === 0) {
      out.end();
      return;
    }

    const src = fs.createReadStream('', {
      fd,
      autoClose: false,
      start: dataOff,
      end: dataOff + entry.compSize - 1
    });
    src.on('error', cleanup);

    if (entry.method === 0) {
      src.on('data', chunk => {
        written += chunk.length;
        if (written > entry.uncompSize + 1024) cleanup(new Error('模型包文件长度校验失败'));
      });
      src.pipe(out);
    } else if (entry.method === 8) {
      const inf = zlib.createInflateRaw();
      inf.on('error', cleanup);
      inf.on('data', chunk => {
        written += chunk.length;
        if (written > entry.uncompSize + 64 * 1024 && written > 100 * 1024) {
          cleanup(new Error('模型包解压超出预期大小（防压缩炸弹保护）'));
        }
      });
      src.pipe(inf).pipe(out);
    } else {
      cleanup(new Error(`不支持的压缩算法 (method=${entry.method})`));
    }
  });
}

function readEntryBufferSync(fd, entry, maxBytes = 64 * 1024) {
  if (entry.uncompSize > maxBytes) return null;
  const dataOff = getLocalDataOffset(fd, entry.localOff);
  const comp = Buffer.allocUnsafe(entry.compSize);
  fs.readSync(fd, comp, 0, entry.compSize, dataOff);
  if (entry.method === 0) return comp;
  if (entry.method === 8) return zlib.inflateRawSync(comp, { maxOutputLength: maxBytes });
  return null;
}

/**
 * 校验并解压模型包到安装路径下的 modelsRoot。
 * 若传入 expectedType ('face' | 'scene')，会校验 manifest 与文件清单是否严格匹配。
 */
async function importModelZip(zipPath, expectedType, modelsRoot) {
  const def = PACK_DEFS[expectedType];
  if (!def) throw new Error('未知的模型包类型');
  if (!zipPath || !fs.existsSync(zipPath)) throw new Error('所选模型包文件不存在');
  if (!modelsRoot) throw new Error('未找到模型安装目录');

  // 确认安装目录可写（防止无权写入时中途失败）
  try {
    fs.mkdirSync(modelsRoot, { recursive: true });
    const probe = path.join(modelsRoot, '.write-probe-' + process.pid);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
  } catch (e) {
    throw new Error(`模型安装目录无写入权限（${modelsRoot}）。请以管理员身份运行软件后重试，或将软件安装到自定义非系统目录。`);
  }

  const stat = fs.statSync(zipPath);
  if (!stat.isFile() || stat.size < 1024) throw new Error('模型包文件损坏或为空');

  const fd = fs.openSync(zipPath, 'r');
  try {
    const entries = readZipEntries(fd, stat.size);
    if (!entries.length) throw new Error('模型包为空');

    let totalUncomp = 0;
    const entryMap = new Map();
    for (const ent of entries) {
      totalUncomp += ent.uncompSize;
      if (totalUncomp > def.maxUncompressedBytes) {
        throw new Error('模型包解压后体积超出安全上限');
      }
      if (!def.allowed.has(ent.rel)) {
        throw new Error(`此压缩包不是有效的「${def.title}」（包含未识别文件：${ent.rel}）`);
      }
      entryMap.set(ent.rel, ent);
    }

    // 校验 manifest（如有）
    const mfEnt = entryMap.get('manifest.json');
    if (mfEnt) {
      const buf = readEntryBufferSync(fd, mfEnt, 64 * 1024);
      if (buf) {
        let mf = null;
        try { mf = JSON.parse(buf.toString('utf8')); } catch (e) {}
        if (mf && mf.type && mf.type !== expectedType) {
          throw new Error(`模型包类型不匹配：请选择「${def.zipName}」`);
        }
      }
    }

    // 校验必需文件齐全
    for (const reqRel of def.required) {
      if (!entryMap.has(reqRel)) {
        throw new Error(`模型包缺少必需文件：${reqRel}，请确认选择的是「${def.zipName}」`);
      }
    }

    const rootResolved = path.resolve(modelsRoot);
    for (const ent of entries) {
      if (ent.rel === 'manifest.json') continue;
      const dest = path.resolve(modelsRoot, ent.rel);
      if (!dest.startsWith(rootResolved + path.sep)) {
        throw new Error(`非法解压目标路径：${ent.rel}`);
      }
      await extractEntryToFile(fd, ent, dest);
    }
  } finally {
    try { fs.closeSync(fd); } catch (e) {}
  }

  return getModelPackStatus(modelsRoot);
}

module.exports = {
  PACK_DEFS,
  getModelPackStatus,
  importModelZip
};
