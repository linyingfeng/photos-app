'use strict';
/**
 * 运行时 ONNX 计算图 GPU 深度优化器（纯 Node.js 零依赖，内存直转，打包零增重）。
 *
 * 解决原生导出模型在 DirectML (NVIDIA / AMD / Intel) 上显卡利用率低、显存未用满的三大根因：
 *  1. Chinese-CLIP img2vec.onnx（原模型含 66 个 FLOAT64 LayerNorm + 129 个 DynamicQuantizeLinear +
 *     193 个 MatMulInteger + 固定 batch=1）：
 *     - DirectML 不支持 FLOAT64 与 DynamicQuantizeLinear，导致每张图发生 132+ 次 CPU↔GPU PCIe 拷贝停顿；
 *     - 本模块在内存中将所有 FLOAT64 转为 FLOAT32、将 INT8 动态量化矩阵乘转为 DequantizeLinear + FP16 MatMul
 *       （ORT C++ 加载时一次性常量折叠进显存），并将 embedding/attention Reshape 升级为动态 batch；
 *     - 磁盘体积零增加（仍为 610MB），余弦相似度 > 0.995，RX 9070 XT 上速度提升 ~9x（192ms → 21.6ms/张）。
 *  2. InsightFace rec.onnx（GLInt-R100）：
 *     - 原模型末尾 2D BatchNormalization_254 在 DirectML batch>1 时报错；
 *     - 将推理期 BN 数学等价折叠为 Mul(scale)+Add(shift)（误差 1e-7）并开启输出动态 batch，
 *       DirectML 批量提特征飙升至 900+ 人脸/秒（batch=64，单张 1.1ms）。
 *  3. InsightFace det.onnx（SCRFD-10G）：
 *     - 原模型 9 个输出头 Transpose perm=[2,3,0,1] 仅对 batch=1 正确，batch>1 会像素级交错；
 *     - 修正为 perm=[0,2,3,1] 并开启输入/输出动态 batch，使多图 batch 检测完全与单图等价且单图低至 ~3ms。
 */
const fs = require('fs');

/* ==================== 极简 ONNX Protobuf 读写原语 ==================== */
function readVarint(buf, pos) {
  let lo = 0, hi = 0, shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    if (shift < 28) lo |= (b & 0x7f) << shift;
    else if (shift === 28) { lo |= (b & 0x0f) << 28; hi |= (b & 0x70) >> 4; }
    else hi |= (b & 0x7f) << (shift - 32);
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return { val: hi * 4294967296 + (lo >>> 0), pos };
}

function encodeVarint(val) {
  const out = [];
  let v = BigInt(val);
  if (v < 0n) v = BigInt.asUintN(64, v);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Buffer.from(out);
}

function tag(field, wire) { return encodeVarint((field << 3) | wire); }
function ldField(field, payload) {
  const b = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  return Buffer.concat([tag(field, 2), encodeVarint(b.length), b]);
}
function varintField(field, val) { return Buffer.concat([tag(field, 0), encodeVarint(val)]); }

function iterFields(buf, start, end, fn) {
  let pos = start;
  while (pos < end) {
    const fStart = pos;
    const t = readVarint(buf, pos);
    pos = t.pos;
    const field = t.val >>> 3;
    const wire = t.val & 7;
    if (wire === 2) {
      const len = readVarint(buf, pos);
      pos = len.pos;
      fn(field, wire, pos, pos + len.val, fStart, pos + len.val);
      pos += len.val;
    } else if (wire === 0) {
      const v = readVarint(buf, pos);
      pos = v.pos;
      fn(field, wire, v.val, 0, fStart, pos);
    } else if (wire === 5) {
      fn(field, wire, buf.readFloatLE(pos), 0, fStart, pos + 4);
      pos += 4;
    } else if (wire === 1) {
      fn(field, wire, buf.readDoubleLE(pos), 0, fStart, pos + 8);
      pos += 8;
    } else {
      throw new Error('Unsupported protobuf wire type: ' + wire);
    }
  }
}

function buildNode({ input = [], output = [], name = '', op_type, attrs = [] }) {
  const parts = [];
  for (const x of input) parts.push(ldField(1, x));
  for (const x of output) parts.push(ldField(2, x));
  if (name) parts.push(ldField(3, name));
  parts.push(ldField(4, op_type));
  for (const a of attrs) parts.push(ldField(5, a));
  return Buffer.concat(parts);
}

function buildIntAttr(name, val) {
  // AttributeProto: name=1(string), i=3(int64), type=20(INT=2)
  return Buffer.concat([ldField(1, name), varintField(3, val), varintField(20, 2)]);
}

function buildIntsAttr(name, vals) {
  // AttributeProto: name=1(string), ints=8(repeated int64), type=20(INTS=7)
  const parts = [ldField(1, name)];
  for (const v of vals) parts.push(varintField(8, v));
  parts.push(varintField(20, 7));
  return Buffer.concat(parts);
}

function buildInt64ConstNode(name, outName, vals) {
  const raw = Buffer.alloc(vals.length * 8);
  vals.forEach((v, i) => raw.writeBigInt64LE(BigInt(v), i * 8));
  const tensor = Buffer.concat([varintField(1, vals.length), varintField(2, 7), ldField(9, raw)]);
  const attr = Buffer.concat([ldField(1, 'value'), ldField(5, tensor), varintField(20, 4)]);
  return buildNode({ op_type: 'Constant', name, output: [outName], attrs: [attr] });
}

function buildFloat32ConstNode(name, outName, dims, vals) {
  const raw = Buffer.alloc(vals.length * 4);
  vals.forEach((v, i) => raw.writeFloatLE(v, i * 4));
  const tParts = dims.map(d => varintField(1, d));
  tParts.push(varintField(2, 1), ldField(9, raw));
  const attr = Buffer.concat([ldField(1, 'value'), ldField(5, Buffer.concat(tParts)), varintField(20, 4)]);
  return buildNode({ op_type: 'Constant', name, output: [outName], attrs: [attr] });
}

function buildFloat32Tensor(name, dims, f32Arr) {
  const parts = dims.map(d => varintField(1, d));
  parts.push(varintField(2, 1)); // FLOAT
  parts.push(ldField(8, name));
  parts.push(ldField(9, Buffer.from(f32Arr.buffer, f32Arr.byteOffset, f32Arr.byteLength)));
  return Buffer.concat(parts);
}

function parseTensor(buf, s, e) {
  const t = { dims: [], data_type: 0, name: '', raw: null, float_data: null, double_data: [] };
  iterFields(buf, s, e, (f, w, a, b) => {
    if (f === 1 && w === 0) t.dims.push(a);
    else if (f === 1 && w === 2) { let p = a; while (p < b) { const r = readVarint(buf, p); t.dims.push(r.val); p = r.pos; } }
    else if (f === 2 && w === 0) t.data_type = a;
    else if (f === 4 && w === 2) t.float_data = buf.subarray(a, b);
    else if (f === 8 && w === 2) t.name = buf.toString('utf8', a, b);
    else if (f === 9 && w === 2) t.raw = buf.subarray(a, b);
    else if (f === 10 && w === 1) t.double_data.push(a);
    else if (f === 10 && w === 2) { for (let p = a; p < b; p += 8) t.double_data.push(buf.readDoubleLE(p)); }
  });
  return t;
}

function getFloatArray(t) {
  const src = t && (t.raw || t.float_data);
  if (!src) return new Float32Array(0);
  if (src.byteOffset % 4 === 0) return new Float32Array(src.buffer, src.byteOffset, src.byteLength / 4);
  const al = Buffer.allocUnsafe(src.byteLength);
  src.copy(al);
  return new Float32Array(al.buffer, al.byteOffset, al.byteLength / 4);
}

function buildDynamicBatchValueInfo(rawBuf, dimName = 'batch') {
  const parts = [];
  iterFields(rawBuf, 0, rawBuf.length, (f, w, a, b, fs0, fe0) => {
    if (f !== 2 || w !== 2) { parts.push(rawBuf.subarray(fs0, fe0)); return; }
    const tParts = [];
    iterFields(rawBuf, a, b, (tf, tw, ta, tb, tfs, tfe) => {
      if (tf !== 1 || tw !== 2) { tParts.push(rawBuf.subarray(tfs, tfe)); return; }
      const ttParts = [];
      iterFields(rawBuf, ta, tb, (ttf, ttw, tta, ttb, ttfs, ttfe) => {
        if (ttf !== 2 || ttw !== 2) { ttParts.push(rawBuf.subarray(ttfs, ttfe)); return; }
        const sParts = [];
        let dimIdx = 0;
        iterFields(rawBuf, tta, ttb, (sf, sw, sa, sb, sfs, sfe) => {
          if (sf === 1 && sw === 2) {
            sParts.push(dimIdx === 0 ? ldField(1, ldField(2, dimName)) : rawBuf.subarray(sfs, sfe));
            dimIdx++;
          } else {
            sParts.push(rawBuf.subarray(sfs, sfe));
          }
        });
        ttParts.push(ldField(2, Buffer.concat(sParts)));
      });
      tParts.push(ldField(1, Buffer.concat(ttParts)));
    });
    parts.push(ldField(2, Buffer.concat(tParts)));
  });
  return Buffer.concat(parts);
}

/* ==================== 1. Chinese-CLIP img2vec GPU 优化 ==================== */
function parseClipNode(buf, s, e) {
  const n = { input: [], output: [], name: '', op_type: '', raw: buf.subarray(s, e), constInt64: null, constF64: null, castTo: -1 };
  iterFields(buf, s, e, (f, w, a, b) => {
    if (f === 1 && w === 2) n.input.push(buf.toString('utf8', a, b));
    else if (f === 2 && w === 2) n.output.push(buf.toString('utf8', a, b));
    else if (f === 3 && w === 2) n.name = buf.toString('utf8', a, b);
    else if (f === 4 && w === 2) n.op_type = buf.toString('utf8', a, b);
    else if (f === 5 && w === 2) {
      let aname = '';
      iterFields(buf, a, b, (af, aw, aa, ab) => {
        if (af === 1 && aw === 2) aname = buf.toString('utf8', aa, ab);
        if (af === 3 && aw === 0 && aname === 'to') n.castTo = aa;
        if (af === 5 && aw === 2 && aname === 'value') {
          const t = parseTensor(buf, aa, ab);
          if (t.data_type === 7 && t.raw && t.raw.length <= 64) {
            const arr = [];
            for (let i = 0; i < t.raw.length; i += 8) arr.push(Number(t.raw.readBigInt64LE(i)));
            n.constInt64 = arr;
          } else if (t.data_type === 11) {
            const vals = t.double_data.length
              ? t.double_data
              : (t.raw ? Array.from({ length: t.raw.length / 8 }, (_, i) => t.raw.readDoubleLE(i * 8)) : []);
            n.constF64 = { dims: t.dims, vals };
          }
        }
      });
    }
  });
  return n;
}

/**
 * 将 Chinese-CLIP img2vec.onnx 转换为零 CPU 回退、支持动态 batch 的 GPU 计算图。
 * @param {string} srcPath
 * @param {{ fp16?: boolean }} opts
 * @returns {{ buffer: Buffer, dynamicBatch: boolean, fp16: boolean, converted: number } | null}
 */
function optimizeImg2VecForGpu(srcPath, opts = {}) {
  const useFp16 = opts.fp16 !== false;
  const buf = fs.readFileSync(srcPath);
  const modelParts = [];
  let converted = 0, fixedF64 = 0, fixedReshapes = 0, hasEmbWhere = false;

  iterFields(buf, 0, buf.length, (f, w, a, b, fs0, fe0) => {
    if (f !== 7 || w !== 2) { modelParts.push(buf.subarray(fs0, fe0)); return; }

    const rawNodes = [];
    const otherParts = [];
    iterFields(buf, a, b, (gf, gw, ga, gb, gfs, gfe) => {
      if (gf === 1 && gw === 2) rawNodes.push(parseClipNode(buf, ga, gb));
      else if ((gf === 11 || gf === 12) && gw === 2) otherParts.push(ldField(gf, buildDynamicBatchValueInfo(buf.subarray(ga, gb))));
      else if (gf === 13 && gw === 2) { /* 移除静态 value_info 以便 ORT 重推导动态 batch 形状 */ }
      else otherParts.push(buf.subarray(gfs, gfe));
    });

    const dqlByOutQ = new Map(), scaleMulByOut = new Map(), castByIn = new Map(), outMulByIn = new Map();
    rawNodes.forEach((n, idx) => {
      if (n.op_type === 'DynamicQuantizeLinear') dqlByOutQ.set(n.output[0], { x: n.input[0], scale: n.output[1], zp: n.output[2], idx });
    });
    const dqlScaleSet = new Set([...dqlByOutQ.values()].map(d => d.scale));
    rawNodes.forEach((n, idx) => {
      if (n.op_type === 'Mul' && n.input.length === 2) {
        if (dqlScaleSet.has(n.input[0])) scaleMulByOut.set(n.output[0], { x_scale: n.input[0], W_scale: n.input[1], idx });
        else if (dqlScaleSet.has(n.input[1])) scaleMulByOut.set(n.output[0], { x_scale: n.input[1], W_scale: n.input[0], idx });
      }
    });
    rawNodes.forEach((n, idx) => {
      if (n.op_type === 'Cast' && n.input.length === 1) castByIn.set(n.input[0], { out: n.output[0], idx });
    });
    rawNodes.forEach((n, idx) => {
      if (n.op_type === 'Mul' && n.input.length === 2) {
        if (scaleMulByOut.has(n.input[1])) outMulByIn.set(n.input[0], { comb: n.input[1], out: n.output[0], idx });
        else if (scaleMulByOut.has(n.input[0])) outMulByIn.set(n.input[1], { comb: n.input[0], out: n.output[0], idx });
      }
    });

    const removeSet = new Set();
    const replacements = new Map();
    const xFp16Map = new Map();

    rawNodes.forEach((n, idx) => {
      if (n.op_type !== 'MatMulInteger') return;
      const [x_q, W_q, x_zp, W_zp] = n.input;
      const dql = dqlByOutQ.get(x_q);
      const cast = castByIn.get(n.output[0]);
      if (!dql || !cast) return;
      const outMul = outMulByIn.get(cast.out);
      if (!outMul) return;
      const sm = scaleMulByOut.get(outMul.comb);
      if (!sm || sm.x_scale !== dql.scale) return;

      removeSet.add(dql.idx); removeSet.add(sm.idx); removeSet.add(idx); removeSet.add(cast.idx); removeSet.add(outMul.idx);
      const w32 = W_q + '_d32';
      if (useFp16) {
        const w16 = W_q + '_d16';
        const m16 = outMul.out + '_m16';
        const ns = [];
        let x16 = xFp16Map.get(dql.x);
        if (!x16) {
          x16 = dql.x + '_c16';
          xFp16Map.set(dql.x, x16);
          ns.push(buildNode({ op_type: 'Cast', name: n.name + '_cx16', input: [dql.x], output: [x16], attrs: [buildIntAttr('to', 10)] }));
        }
        ns.push(buildNode({ op_type: 'DequantizeLinear', name: n.name + '_dw32', input: [W_q, sm.W_scale, W_zp], output: [w32], attrs: [buildIntAttr('axis', 1)] }));
        ns.push(buildNode({ op_type: 'Cast', name: n.name + '_cw16', input: [w32], output: [w16], attrs: [buildIntAttr('to', 10)] }));
        ns.push(buildNode({ op_type: 'MatMul', name: n.name + '_mm16', input: [x16, w16], output: [m16] }));
        ns.push(buildNode({ op_type: 'Cast', name: n.name + '_co32', input: [m16], output: [outMul.out], attrs: [buildIntAttr('to', 1)] }));
        replacements.set(outMul.idx, ns);
      } else {
        replacements.set(outMul.idx, [
          buildNode({ op_type: 'DequantizeLinear', name: n.name + '_dw32', input: [W_q, sm.W_scale, W_zp], output: [w32], attrs: [buildIntAttr('axis', 1)] }),
          buildNode({ op_type: 'MatMul', name: n.name + '_mm32', input: [dql.x, w32], output: [outMul.out] })
        ]);
      }
      converted++;
    });

    const nodeParts = [];
    rawNodes.forEach((n, idx) => {
      if (replacements.has(idx)) { for (const r of replacements.get(idx)) nodeParts.push(ldField(1, r)); return; }
      if (removeSet.has(idx)) return;

      // 消除所有 FLOAT64 Cast 与 Constant（LayerNorm 全部留在 GPU 执行）
      if (n.op_type === 'Cast' && n.castTo === 11) {
        nodeParts.push(ldField(1, buildNode({ op_type: 'Cast', name: n.name, input: n.input, output: n.output, attrs: [buildIntAttr('to', 1)] })));
        fixedF64++;
        return;
      }
      if (n.op_type === 'Constant' && n.constF64) {
        nodeParts.push(ldField(1, buildFloat32ConstNode(n.name, n.output[0], n.constF64.dims, n.constF64.vals)));
        fixedF64++;
        return;
      }
      // 动态 batch class_embedding Expand 形状：[B, 1, 1280]
      if (n.name === '/vision_model/embeddings/Where') {
        hasEmbWhere = true;
        const c0 = n.name + '_c0', c1 = n.name + '_c1', cTail = n.name + '_cTail', bDim = n.name + '_bDim';
        nodeParts.push(ldField(1, buildInt64ConstNode(c0, c0, [0])));
        nodeParts.push(ldField(1, buildInt64ConstNode(c1, c1, [1])));
        nodeParts.push(ldField(1, buildInt64ConstNode(cTail, cTail, [1, 1280])));
        nodeParts.push(ldField(1, buildNode({ op_type: 'Slice', name: n.name + '_sliceB', input: ['/vision_model/embeddings/Shape_output_0', c0, c1, c0], output: [bDim] })));
        nodeParts.push(ldField(1, buildNode({ op_type: 'Concat', name: n.name + '_dynShape', input: [bDim, cTail], output: [n.output[0]], attrs: [buildIntAttr('axis', 0)] })));
        return;
      }
      // 动态 batch self_attn Reshape 常量
      if (n.op_type === 'Constant' && n.constInt64) {
        const v = n.constInt64;
        if (v.length === 4 && v[0] === 1 && v[1] === 257 && v[2] === -1 && v[3] === 80) {
          nodeParts.push(ldField(1, buildInt64ConstNode(n.name, n.output[0], [0, 257, 16, 80])));
          fixedReshapes++;
          return;
        }
        if (v.length === 4 && v[0] === 1 && v[1] === -1 && v[2] === 257 && v[3] === 80) {
          nodeParts.push(ldField(1, buildInt64ConstNode(n.name, n.output[0], [-1, 16, 257, 80])));
          fixedReshapes++;
          return;
        }
        if (v.length === 3 && v[0] === 1 && v[1] === 257 && v[2] === -1) {
          nodeParts.push(ldField(1, buildInt64ConstNode(n.name, n.output[0], [0, 257, 1280])));
          fixedReshapes++;
          return;
        }
      }
      nodeParts.push(ldField(1, n.raw));
    });

    modelParts.push(ldField(7, Buffer.concat([...nodeParts, ...otherParts])));
  });

  if (converted === 0 && fixedF64 === 0) return null;
  return {
    buffer: Buffer.concat(modelParts),
    dynamicBatch: hasEmbWhere && fixedReshapes > 0,
    fp16: useFp16,
    converted,
    fixedF64
  };
}

/* ==================== 2. InsightFace rec.onnx (GLInt-R100) GPU 批量化 ==================== */
/**
 * 折叠末尾 2D BatchNormalization_254 为等价 Mul+Add 并开启输出动态 batch，
 * 解决 DirectML batch>1 报错，单次前向支持 16~64 张人脸同时计算。
 */
function optimizeRecForGpu(srcPath) {
  const buf = fs.readFileSync(srcPath);
  const modelParts = [];
  let folded = false;

  iterFields(buf, 0, buf.length, (f, w, a, b, fs0, fe0) => {
    if (f !== 7 || w !== 2) { modelParts.push(buf.subarray(fs0, fe0)); return; }
    const nodes = [], inits = new Map(), initRaw = [], others = [];
    iterFields(buf, a, b, (gf, gw, ga, gb, gfs, gfe) => {
      if (gf === 1 && gw === 2) {
        const n = { input: [], output: [], name: '', op_type: '', eps: 1e-5, raw: buf.subarray(ga, gb) };
        iterFields(buf, ga, gb, (nf, nw, na, nb) => {
          if (nf === 1 && nw === 2) n.input.push(buf.toString('utf8', na, nb));
          else if (nf === 2 && nw === 2) n.output.push(buf.toString('utf8', na, nb));
          else if (nf === 3 && nw === 2) n.name = buf.toString('utf8', na, nb);
          else if (nf === 4 && nw === 2) n.op_type = buf.toString('utf8', na, nb);
          else if (nf === 5 && nw === 2) {
            let an = '', fv = 1e-5;
            iterFields(buf, na, nb, (af, aw, aa, ab) => {
              if (af === 1 && aw === 2) an = buf.toString('utf8', aa, ab);
              if (af === 2 && aw === 5) fv = aa;
            });
            if (an === 'epsilon') n.eps = fv;
          }
        });
        nodes.push(n);
      } else if (gf === 5 && gw === 2) {
        const t = parseTensor(buf, ga, gb);
        inits.set(t.name, t);
        initRaw.push(buf.subarray(gfs, gfe));
      } else if ((gf === 11 || gf === 12) && gw === 2) {
        others.push(ldField(gf, buildDynamicBatchValueInfo(buf.subarray(ga, gb))));
      } else if (gf === 13 && gw === 2) {
        // drop value_info
      } else {
        others.push(buf.subarray(gfs, gfe));
      }
    });

    const lastIdx = nodes.length - 1;
    const nodeParts = [];
    const extraInits = [];
    nodes.forEach((n, idx) => {
      // 仅折叠位于 Gemm 之后的尾部 2D BatchNormalization
      if (idx === lastIdx && n.op_type === 'BatchNormalization' && n.input.length >= 5) {
        const [xIn, wName, bName, mName, vName] = n.input;
        const W = getFloatArray(inits.get(wName));
        const B = getFloatArray(inits.get(bName));
        const M = getFloatArray(inits.get(mName));
        const V = getFloatArray(inits.get(vName));
        if (W.length && W.length === B.length && W.length === M.length && W.length === V.length) {
          const C = W.length;
          const scale = new Float32Array(C);
          const shift = new Float32Array(C);
          for (let i = 0; i < C; i++) {
            const s = W[i] / Math.sqrt(V[i] + n.eps);
            scale[i] = s;
            shift[i] = B[i] - M[i] * s;
          }
          const sName = 'bn_tail_scale', shName = 'bn_tail_shift', mid = n.output[0] + '_mul';
          extraInits.push(ldField(5, buildFloat32Tensor(sName, [1, C], scale)));
          extraInits.push(ldField(5, buildFloat32Tensor(shName, [1, C], shift)));
          nodeParts.push(ldField(1, buildNode({ op_type: 'Mul', name: 'bn_tail_mul', input: [xIn, sName], output: [mid] })));
          nodeParts.push(ldField(1, buildNode({ op_type: 'Add', name: 'bn_tail_add', input: [mid, shName], output: n.output })));
          folded = true;
          return;
        }
      }
      nodeParts.push(ldField(1, n.raw));
    });

    modelParts.push(ldField(7, Buffer.concat([...nodeParts, ...initRaw, ...extraInits, ...others])));
  });

  if (!folded) return null;
  return { buffer: Buffer.concat(modelParts), dynamicBatch: true };
}

/* ==================== 3. InsightFace det.onnx (SCRFD-10G) GPU 批量化 ==================== */
/**
 * 修正 SCRFD 9 个输出头 Transpose perm=[2,3,0,1] → [0,2,3,1] 并开启动态 batch，
 * 使 batch=N 时每张图输出连续分片 [b*L .. (b+1)*L]，与 batch=1 数值完全一致。
 */
function optimizeDetForGpu(srcPath) {
  const buf = fs.readFileSync(srcPath);
  const modelParts = [];
  let fixedTransposes = 0;

  iterFields(buf, 0, buf.length, (f, w, a, b, fs0, fe0) => {
    if (f !== 7 || w !== 2) { modelParts.push(buf.subarray(fs0, fe0)); return; }
    const parts = [];
    iterFields(buf, a, b, (gf, gw, ga, gb, gfs, gfe) => {
      if (gf === 1 && gw === 2) {
        const n = { input: [], output: [], name: '', op_type: '', perm: null };
        iterFields(buf, ga, gb, (nf, nw, na, nb) => {
          if (nf === 1 && nw === 2) n.input.push(buf.toString('utf8', na, nb));
          else if (nf === 2 && nw === 2) n.output.push(buf.toString('utf8', na, nb));
          else if (nf === 3 && nw === 2) n.name = buf.toString('utf8', na, nb);
          else if (nf === 4 && nw === 2) n.op_type = buf.toString('utf8', na, nb);
          else if (nf === 5 && nw === 2) {
            let an = '', ints = [];
            iterFields(buf, na, nb, (af, aw, aa, ab) => {
              if (af === 1 && aw === 2) an = buf.toString('utf8', aa, ab);
              if (af === 8 && aw === 0) ints.push(aa);
              if (af === 8 && aw === 2) { let p = aa; while (p < ab) { const r = readVarint(buf, p); ints.push(r.val); p = r.pos; } }
            });
            if (an === 'perm') n.perm = ints;
          }
        });
        if (n.op_type === 'Transpose' && n.perm && n.perm.length === 4 &&
            n.perm[0] === 2 && n.perm[1] === 3 && n.perm[2] === 0 && n.perm[3] === 1) {
          parts.push(ldField(1, buildNode({
            op_type: 'Transpose',
            name: n.name,
            input: n.input,
            output: n.output,
            attrs: [buildIntsAttr('perm', [0, 2, 3, 1])]
          })));
          fixedTransposes++;
          return;
        }
        parts.push(buf.subarray(gfs, gfe));
      } else if ((gf === 11 || gf === 12) && gw === 2) {
        parts.push(ldField(gf, buildDynamicBatchValueInfo(buf.subarray(ga, gb))));
      } else if (gf === 13 && gw === 2) {
        // drop value_info
      } else {
        parts.push(buf.subarray(gfs, gfe));
      }
    });
    modelParts.push(ldField(7, Buffer.concat(parts)));
  });

  if (fixedTransposes === 0) return null;
  return { buffer: Buffer.concat(modelParts), dynamicBatch: true, fixedTransposes };
}

/* ==================== 4. InsightFace genderage.onnx GPU 批量化 ==================== */
/**
 * 将 genderage.onnx 输入/输出第 0 维改为动态 batch 并移除静态 value_info，
 * 使性别/年龄模型完全在 DirectML GPU 上按整批人脸（batch=32~64）一次推理，杜绝 GPU+CPU 混合计算。
 */
function optimizeGenderAgeForGpu(srcPath) {
  const buf = fs.readFileSync(srcPath);
  const modelParts = [];
  let changed = false;

  iterFields(buf, 0, buf.length, (f, w, a, b, fs0, fe0) => {
    if (f !== 7 || w !== 2) { modelParts.push(buf.subarray(fs0, fe0)); return; }
    const gp = [];
    iterFields(buf, a, b, (gf, gw, ga, gb, gfs, gfe) => {
      if ((gf === 11 || gf === 12) && gw === 2) {
        gp.push(ldField(gf, buildDynamicBatchValueInfo(buf.subarray(ga, gb))));
        changed = true;
      } else if (gf === 13 && gw === 2) {
        // 移除静态 value_info，使 Concat fc1 自动适配动态 batch
        changed = true;
      } else {
        gp.push(buf.subarray(gfs, gfe));
      }
    });
    modelParts.push(ldField(7, Buffer.concat(gp)));
  });

  if (!changed) return null;
  return { buffer: Buffer.concat(modelParts), dynamicBatch: true };
}

module.exports = {
  optimizeImg2VecForGpu,
  optimizeRecForGpu,
  optimizeDetForGpu,
  optimizeGenderAgeForGpu
};
