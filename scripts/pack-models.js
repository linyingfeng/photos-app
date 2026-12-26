'use strict';
/**
 * 将本地 assets/models 分离打包为两个独立的标准模型压缩包：
 *   1) dist/models-packs/相册-人脸识别模型包.zip
 *   2) dist/models-packs/相册-场景识别模型包.zip
 * 采用零外部依赖流式 ZIP (STORE) 格式写入：ONNX 权重已高熵几乎不可压缩，STORE 打包/解压速度提升 10 倍且兼容全部解压工具。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MODELS_DIR = path.join(ROOT, 'assets', 'models');
const OUT_DIR = path.join(ROOT, 'dist', 'models-packs');

// 预计算 CRC32 表
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}
function crc32Update(crc, buf) {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function writeZip(outPath, items) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpPath = outPath + '.tmp';
  const outFd = fs.openSync(tmpPath, 'w');
  let offset = 0;
  const central = [];
  const buf = Buffer.allocUnsafe(4 * 1024 * 1024);

  try {
    for (const item of items) {
      const nameBuf = Buffer.from(item.rel.replace(/\\/g, '/'), 'utf8');
      const localOff = offset;
      const dataBuf = item.buffer || null;
      const fileSize = dataBuf ? dataBuf.length : fs.statSync(item.abs).size;

      // 先写占位本地文件头（CRC 在写入完成后回填）
      const lfh = Buffer.alloc(30);
      lfh.writeUInt32LE(0x04034b50, 0);
      lfh.writeUInt16LE(20, 4);      // version needed
      lfh.writeUInt16LE(0x0800, 6);  // UTF-8 flag
      lfh.writeUInt16LE(0, 8);       // STORE
      lfh.writeUInt16LE(0, 10);      // mod time
      lfh.writeUInt16LE(0x5d9a, 12); // mod date
      lfh.writeUInt32LE(0, 14);      // crc placeholder
      lfh.writeUInt32LE(fileSize, 18);
      lfh.writeUInt32LE(fileSize, 22);
      lfh.writeUInt16LE(nameBuf.length, 26);
      lfh.writeUInt16LE(0, 28);
      fs.writeSync(outFd, lfh, 0, 30, offset); offset += 30;
      fs.writeSync(outFd, nameBuf, 0, nameBuf.length, offset); offset += nameBuf.length;

      let crc = 0;
      if (dataBuf) {
        crc = crc32Update(crc, dataBuf);
        fs.writeSync(outFd, dataBuf, 0, dataBuf.length, offset);
        offset += dataBuf.length;
      } else {
        const inFd = fs.openSync(item.abs, 'r');
        try {
          let readPos = 0;
          while (readPos < fileSize) {
            const n = fs.readSync(inFd, buf, 0, Math.min(buf.length, fileSize - readPos), readPos);
            if (n <= 0) break;
            const slice = buf.subarray(0, n);
            crc = crc32Update(crc, slice);
            fs.writeSync(outFd, slice, 0, n, offset);
            offset += n;
            readPos += n;
          }
        } finally {
          fs.closeSync(inFd);
        }
      }

      // 回填 CRC32
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32LE(crc >>> 0, 0);
      fs.writeSync(outFd, crcBuf, 0, 4, localOff + 14);

      const cdh = Buffer.alloc(46);
      cdh.writeUInt32LE(0x02014b50, 0);
      cdh.writeUInt16LE(20, 4);      // version made by
      cdh.writeUInt16LE(20, 6);      // version needed
      cdh.writeUInt16LE(0x0800, 8);  // UTF-8 flag
      cdh.writeUInt16LE(0, 10);      // STORE
      cdh.writeUInt16LE(0, 12);
      cdh.writeUInt16LE(0x5d9a, 14);
      cdh.writeUInt32LE(crc >>> 0, 16);
      cdh.writeUInt32LE(fileSize, 20);
      cdh.writeUInt32LE(fileSize, 24);
      cdh.writeUInt16LE(nameBuf.length, 28);
      cdh.writeUInt16LE(0, 30);
      cdh.writeUInt16LE(0, 32);
      cdh.writeUInt16LE(0, 34);
      cdh.writeUInt16LE(0, 36);
      cdh.writeUInt32LE(0, 38);
      cdh.writeUInt32LE(localOff, 42);
      central.push(cdh, nameBuf);
    }

    const cdStart = offset;
    for (const part of central) {
      fs.writeSync(outFd, part, 0, part.length, offset);
      offset += part.length;
    }
    const cdSize = offset - cdStart;

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(items.length, 8);
    eocd.writeUInt16LE(items.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdStart, 16);
    eocd.writeUInt16LE(0, 20);
    fs.writeSync(outFd, eocd, 0, 22, offset);
    offset += 22;
  } finally {
    fs.closeSync(outFd);
  }
  if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
  fs.renameSync(tmpPath, outPath);
  return offset;
}

function packOne(type, outFile, relFiles, version) {
  const items = [
    {
      rel: 'manifest.json',
      buffer: Buffer.from(JSON.stringify({
        app: '相册',
        type,
        version,
        createdAt: new Date().toISOString(),
        files: relFiles
      }, null, 2), 'utf8')
    }
  ];
  for (const rel of relFiles) {
    const abs = path.join(MODELS_DIR, rel);
    if (!fs.existsSync(abs)) throw new Error(`缺少模型文件：${abs}`);
    items.push({ rel, abs });
  }
  const dest = path.join(OUT_DIR, outFile);
  const bytes = writeZip(dest, items);
  console.log(`[pack-models] 已生成 ${dest} (${(bytes / 1048576).toFixed(1)} MB)`);
}

packOne('face', '相册-人脸识别模型包.zip', [
  'face/det.onnx',
  'face/rec.onnx',
  'face/genderage.onnx'
], 'v6');

packOne('scene', '相册-场景识别模型包.zip', [
  'clipcn/img2vec.onnx',
  'clipcn/txt2vec.onnx',
  'clipcn/bert_tokenizer.js',
  'clipcn/vocab.txt',
  'scene/clip-prompt-cache.json',
  'scene/config.json',
  'scene/imagenet-labels.json',
  'scene/model_fp32.onnx'
], 'v6');
