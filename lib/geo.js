'use strict';
/**
 * 超高精度离线城市逆地理判别引擎（全本地计算，零网络请求）：
 *  - 使用全国 370 个市级行政单元的独立超高精度 WGS-84 边界多边形库（45.3 万顶点，0.11m 坐标精度，
 *    已由 GCJ-02 精确反解至相机 EXIF 原生 WGS-84 坐标系）；
 *  - 第一优先级：精确 MultiPolygon 点在多边形内判定（支持外环 + 内孔飞地拓扑，多命中时取最小包围盒飞地优先）；
 *  - 第二优先级：近海/江河桥面/栈桥/离岸岛屿（距岸 ≤ 35km）精确到市界线段的最近测地距离匹配，
 *    彻底解决海边/游船/半岛照片落入水面后按市中心距离误判到邻市的问题；
 *  - 第三优先级：区县锚点与市中心兜底（≤ maxKm）。
 */
const fs = require('fs');
const path = require('path');

const CITIES = require('./cities.json');
const DISTRICT_ANCHORS = require('./district-anchors.json');
const HD_META = require('./city-boundaries-hd.meta.json');

// 零拷贝加载紧凑二进制顶点库：[lonMicro0, latMicro0, lonMicro1, latMicro1, ...]
const _rawBuf = fs.readFileSync(path.join(__dirname, 'city-boundaries-hd.bin'));
const COORDS = new Int32Array(_rawBuf.buffer, _rawBuf.byteOffset, Math.floor(_rawBuf.byteLength / 4));

// 预构建每个城市的环偏移索引与 0.5°×0.5° 空间网格
const CELL_MICRO = 500000; // 0.5° = 500,000 micro-degrees
const GRID = new Map();
const CITY_GEOMS = new Array(HD_META.length);

let _offset = 0;
for (let ci = 0; ci < HD_META.length; ci++) {
  const m = HD_META[ci];
  const bb = m.bb; // [minLo, minLa, maxLo, maxLa] in micro-degrees
  const polys = [];
  for (let pi = 0; pi < m.polys.length; pi++) {
    const ringLens = m.polys[pi];
    const rings = [];
    for (let ri = 0; ri < ringLens.length; ri++) {
      const nPts = ringLens[ri];
      let rMinLo = 180e6, rMaxLo = -180e6, rMinLa = 90e6, rMaxLa = -90e6;
      const start = _offset;
      const end = start + nPts * 2;
      for (let k = start; k < end; k += 2) {
        const x = COORDS[k], y = COORDS[k + 1];
        if (x < rMinLo) rMinLo = x; if (x > rMaxLo) rMaxLo = x;
        if (y < rMinLa) rMinLa = y; if (y > rMaxLa) rMaxLa = y;
      }
      rings.push({ start, nPts, bb: [rMinLo, rMinLa, rMaxLo, rMaxLa] });
      _offset = end;
    }
    polys.push(rings);
  }
  const bbArea = Math.max(1, (bb[2] - bb[0]) / 1e6) * Math.max(1, (bb[3] - bb[1]) / 1e6);
  CITY_GEOMS[ci] = { n: m.n, p: m.p, lat: m.lat, lon: m.lon, bb, bbArea, polys };

  const gx0 = Math.floor(bb[0] / CELL_MICRO), gx1 = Math.floor(bb[2] / CELL_MICRO);
  const gy0 = Math.floor(bb[1] / CELL_MICRO), gy1 = Math.floor(bb[3] / CELL_MICRO);
  for (let gx = gx0; gx <= gx1; gx++) {
    for (let gy = gy0; gy <= gy1; gy++) {
      const key = gx + ',' + gy;
      let arr = GRID.get(key);
      if (!arr) { arr = []; GRID.set(key, arr); }
      arr.push(ci);
    }
  }
}

const R = 6371;
function haversine(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** 坐标是否在全球有效 WGS-84 范围内（排除 NaN 与 0,0 无效点）。 */
function isValidLocation(loc) {
  if (!loc || typeof loc.lat !== 'number' || typeof loc.lon !== 'number') return false;
  if (!isFinite(loc.lat) || !isFinite(loc.lon)) return false;
  if (Math.abs(loc.lat) < 0.0001 && Math.abs(loc.lon) < 0.0001) return false;
  if (loc.lat < -90 || loc.lat > 90 || loc.lon < -180 || loc.lon > 180) return false;
  return true;
}

/** 坐标是否位于中国及周边海域范围（用于中国地级市判别，防止海外照片误吸到中国边境城市）。 */
function isInChinaBox(lat, lon) {
  return lat >= 3 && lat <= 54 && lon >= 73 && lon <= 136;
}

/** 射线法判断点 (xMicro, yMicro) 是否在单个环内。 */
function pointInRing(x, y, ring) {
  const rbb = ring.bb;
  if (x < rbb[0] || x > rbb[2] || y < rbb[1] || y > rbb[3]) return false;
  let inside = false;
  const start = ring.start;
  const n = ring.nPts;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = COORDS[start + i * 2], yi = COORDS[start + i * 2 + 1];
    const xj = COORDS[start + j * 2], yj = COORDS[start + j * 2 + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/** MultiPolygon 点包含测试：在外环 (ring 0) 内且不在任何内孔 (ring 1..k) 内。 */
function pointInCity(x, y, cg) {
  const bb = cg.bb;
  if (x < bb[0] || x > bb[2] || y < bb[1] || y > bb[3]) return false;
  for (let pi = 0; pi < cg.polys.length; pi++) {
    const rings = cg.polys[pi];
    if (!rings.length || !pointInRing(x, y, rings[0])) continue;
    let inHole = false;
    for (let ri = 1; ri < rings.length; ri++) {
      if (pointInRing(x, y, rings[ri])) { inHole = true; break; }
    }
    if (!inHole) return true;
  }
  return false;
}

/** 用超高精度市界做精准匹配：若存在嵌套飞地则最小包围盒城市优先。 */
function cityByBoundary(lat, lon) {
  const x = lon * 1e6;
  const y = lat * 1e6;
  const key = Math.floor(x / CELL_MICRO) + ',' + Math.floor(y / CELL_MICRO);
  const cand = GRID.get(key);
  if (!cand) return null;
  let best = null;
  for (let i = 0; i < cand.length; i++) {
    const cg = CITY_GEOMS[cand[i]];
    if (pointInCity(x, y, cg)) {
      if (!best || cg.bbArea < best.bbArea) best = cg;
    }
  }
  return best;
}

/** 计算点到超高精度边界折线段的最短近似测地距离（km），用于海边/栈桥/近岸岛屿精准归属（≤ maxSearchKm）。 */
function nearestCityByBoundaryEdge(lat, lon, maxSearchKm = 35) {
  const x = lon * 1e6, y = lat * 1e6;
  const cosLat = Math.cos((lat * Math.PI) / 180);
  const kmPerMicroLat = 111.32 / 1e6;
  const kmPerMicroLon = (111.32 * cosLat) / 1e6;
  const padLat = Math.ceil((maxSearchKm / 111.32) * 1e6);
  const padLon = Math.ceil((maxSearchKm / Math.max(20, 111.32 * cosLat)) * 1e6);

  const gx0 = Math.floor((x - padLon) / CELL_MICRO), gx1 = Math.floor((x + padLon) / CELL_MICRO);
  const gy0 = Math.floor((y - padLat) / CELL_MICRO), gy1 = Math.floor((y + padLat) / CELL_MICRO);
  const seen = new Set();
  let bestCity = null;
  let bestDistSq = maxSearchKm * maxSearchKm;

  for (let gx = gx0; gx <= gx1; gx++) {
    for (let gy = gy0; gy <= gy1; gy++) {
      const arr = GRID.get(gx + ',' + gy);
      if (!arr) continue;
      for (let idx = 0; idx < arr.length; idx++) {
        const ci = arr[idx];
        if (seen.has(ci)) continue;
        seen.add(ci);
        const cg = CITY_GEOMS[ci];
        const bb = cg.bb;
        if (x < bb[0] - padLon || x > bb[2] + padLon || y < bb[1] - padLat || y > bb[3] + padLat) continue;

        for (let pi = 0; pi < cg.polys.length; pi++) {
          const ring = cg.polys[pi][0]; // 外环边界线
          if (!ring) continue;
          const rbb = ring.bb;
          if (x < rbb[0] - padLon || x > rbb[2] + padLon || y < rbb[1] - padLat || y > rbb[3] + padLat) continue;
          const start = ring.start, n = ring.nPts;
          for (let i = 0, j = n - 1; i < n; j = i++) {
            const ax = (COORDS[start + j * 2] - x) * kmPerMicroLon;
            const ay = (COORDS[start + j * 2 + 1] - y) * kmPerMicroLat;
            const bx = (COORDS[start + i * 2] - x) * kmPerMicroLon;
            const by = (COORDS[start + i * 2 + 1] - y) * kmPerMicroLat;
            const dx = bx - ax, dy = by - ay;
            const lenSq = dx * dx + dy * dy;
            let t = 0;
            if (lenSq > 1e-12) {
              t = -(ax * dx + ay * dy) / lenSq;
              if (t < 0) t = 0; else if (t > 1) t = 1;
            }
            const px = ax + t * dx, py = ay + t * dy;
            const dSq = px * px + py * py;
            if (dSq < bestDistSq) {
              bestDistSq = dSq;
              bestCity = cg;
            }
          }
        }
      }
    }
  }
  return bestCity ? { city: bestCity, distKm: Math.sqrt(bestDistSq) } : null;
}

function centerOf(n, p) {
  for (let i = 0; i < CITIES.length; i++) {
    if (CITIES[i].n === n && CITIES[i].p === p) return CITIES[i];
  }
  return null;
}

/** 台湾省内细分到具体城市（台北市/台中市/台南市/高雄市）。 */
function refineTaiwanCity(lat, lon) {
  let best = null, bestD = Infinity;
  for (let i = 0; i < CITIES.length; i++) {
    const c = CITIES[i];
    if (c.p !== '台湾') continue;
    const d = haversine(lat, lon, c.lat, c.lon);
    if (d < bestD) { bestD = d; best = c; }
  }
  return best ? { n: best.n, p: '台湾', lat: best.lat, lon: best.lon, dist: Math.round(bestD) } : null;
}

/** 超高精度城市定位：
 *  1) 超高精度 WGS-84 市界多边形包含判断（绝对优先，亚米级边界精度）；
 *  2) 近岸水面/边界桥面（35km 内）精确市界线段最近距离匹配；
 *  3) 远海/偏远未命中回退区县锚点与市中心（≤ maxKm）。 */
function nearestCity(lat, lon, maxKm = 350) {
  if (!isInChinaBox(lat, lon)) return null;
  const byBorder = cityByBoundary(lat, lon);
  if (byBorder) {
    if (byBorder.p === '台湾' && byBorder.n === '台湾') {
      const tw = refineTaiwanCity(lat, lon);
      if (tw) return tw;
    }
    const center = centerOf(byBorder.n, byBorder.p);
    return {
      n: byBorder.n,
      p: byBorder.p,
      lat: center ? center.lat : (byBorder.lat || lat),
      lon: center ? center.lon : (byBorder.lon || lon),
      dist: 0
    };
  }

  // 近海/海滩/游船/界河：找距离最近的市级真实边界线段（≤ 35km）
  const byEdge = nearestCityByBoundaryEdge(lat, lon, 35);
  if (byEdge) {
    const cg = byEdge.city;
    if (cg.p === '台湾' && cg.n === '台湾') {
      const tw = refineTaiwanCity(lat, lon);
      if (tw) return tw;
    }
    const center = centerOf(cg.n, cg.p);
    return {
      n: cg.n,
      p: cg.p,
      lat: center ? center.lat : (cg.lat || lat),
      lon: center ? center.lon : (cg.lon || lon),
      dist: Math.round(byEdge.distKm)
    };
  }

  // 远海岛礁等兜底：区县锚点 -> 地级市中心
  let best = null, bestD = Infinity;
  for (let i = 0; i < DISTRICT_ANCHORS.length; i++) {
    const a = DISTRICT_ANCHORS[i];
    const d = haversine(lat, lon, a.lat, a.lon);
    if (d < bestD) { bestD = d; best = a; }
  }
  if (!best || bestD > 80) {
    best = null; bestD = Infinity;
    for (let i = 0; i < CITIES.length; i++) {
      const c = CITIES[i];
      const d = haversine(lat, lon, c.lat, c.lon);
      if (d < bestD) { bestD = d; best = c; }
    }
  }
  if (!best || bestD > maxKm) return null;
  const center = centerOf(best.n, best.p) || best;
  return { n: best.n, p: best.p, lat: center.lat, lon: center.lon, dist: Math.round(bestD) };
}

/** 按城市聚合媒体（同时保留全部有效全球坐标供地图与世界足迹使用）。 */
function groupByCity(media) {
  const groups = new Map();
  const points = [];
  let skipped = 0;
  for (const m of media) {
    if (!m.location || !isValidLocation(m.location)) { skipped++; continue; }
    const { lat, lon } = m.location;
    points.push({ id: m.id, lat, lon });
    const city = nearestCity(lat, lon);
    if (!city) continue;
    const key = city.p + '|' + city.n;
    let g = groups.get(key);
    if (!g) {
      g = { key, name: city.n, province: city.p, lat: city.lat, lon: city.lon, count: 0, cover: m.id, ids: [] };
      groups.set(key, g);
    }
    g.count++;
    g.ids.push(m.id);
  }
  const arr = Array.from(groups.values()).sort((a, b) => b.count - a.count);
  return { groups: arr, points, validCount: points.length, skippedCount: skipped };
}

/* ==================== 离线世界国家边界引擎（按国家点亮世界足迹） ==================== */
let _worldLoaded = false;
let WORLD_COORDS = null;
let WORLD_GEOMS = [];
let WORLD_BY_CODE = new Map();
let WORLD_GRID = new Map();
const WORLD_CELL_MICRO = 2000000; // 2.0° 空间网格

function ensureWorldLoaded() {
  if (_worldLoaded) return;
  _worldLoaded = true;
  try {
    const meta = require('./world-countries.meta.json');
    const buf = fs.readFileSync(path.join(__dirname, 'world-countries.bin'));
    WORLD_COORDS = new Int32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
    WORLD_GEOMS = new Array(meta.length);
    WORLD_BY_CODE = new Map();
    WORLD_GRID = new Map();
    let off = 0;
    for (let ci = 0; ci < meta.length; ci++) {
      const m = meta[ci];
      const polys = [];
      for (let pi = 0; pi < m.polys.length; pi++) {
        const ringLens = m.polys[pi];
        const rings = [];
        for (let ri = 0; ri < ringLens.length; ri++) {
          const nPts = ringLens[ri];
          let rMinLo = 180e6, rMaxLo = -180e6, rMinLa = 90e6, rMaxLa = -90e6;
          const start = off;
          const end = start + nPts * 2;
          for (let k = start; k < end; k += 2) {
            const x = WORLD_COORDS[k], y = WORLD_COORDS[k + 1];
            if (x < rMinLo) rMinLo = x; if (x > rMaxLo) rMaxLo = x;
            if (y < rMinLa) rMinLa = y; if (y > rMaxLa) rMaxLa = y;
          }
          rings.push({ start, nPts, bb: [rMinLo, rMinLa, rMaxLo, rMaxLa] });
          off = end;
        }
        polys.push(rings);
      }
      const bb = m.bb;
      const bbArea = Math.max(1e-4, (bb[2] - bb[0]) / 1e6) * Math.max(1e-4, (bb[3] - bb[1]) / 1e6);
      const wg = { c: m.c, n: m.n, en: m.en, ct: m.ct || '', lat: m.lat, lon: m.lon, bb, bbArea, polys };
      WORLD_GEOMS[ci] = wg;
      WORLD_BY_CODE.set(m.c, wg);
      // 跨 180° 经线国家避免铺满全图，按各自外环 bbox 写入网格
      for (let pi = 0; pi < polys.length; pi++) {
        const rbb = polys[pi][0].bb;
        const gx0 = Math.floor(rbb[0] / WORLD_CELL_MICRO), gx1 = Math.floor(rbb[2] / WORLD_CELL_MICRO);
        const gy0 = Math.floor(rbb[1] / WORLD_CELL_MICRO), gy1 = Math.floor(rbb[3] / WORLD_CELL_MICRO);
        for (let gx = gx0; gx <= gx1; gx++) {
          for (let gy = gy0; gy <= gy1; gy++) {
            const key = gx + ',' + gy;
            let arr = WORLD_GRID.get(key);
            if (!arr) { arr = []; WORLD_GRID.set(key, arr); }
            if (arr[arr.length - 1] !== ci) arr.push(ci);
          }
        }
      }
    }
  } catch (e) {
    WORLD_GEOMS = [];
  }
}

function pointInRingArr(x, y, ring, arr) {
  const rbb = ring.bb;
  if (x < rbb[0] || x > rbb[2] || y < rbb[1] || y > rbb[3]) return false;
  let inside = false;
  const start = ring.start, n = ring.nPts;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = arr[start + i * 2], yi = arr[start + i * 2 + 1];
    const xj = arr[start + j * 2], yj = arr[start + j * 2 + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function pointInWorldCountry(x, y, wg) {
  for (let pi = 0; pi < wg.polys.length; pi++) {
    const rings = wg.polys[pi];
    if (!rings.length || !pointInRingArr(x, y, rings[0], WORLD_COORDS)) continue;
    let inHole = false;
    for (let ri = 1; ri < rings.length; ri++) {
      if (pointInRingArr(x, y, rings[ri], WORLD_COORDS)) { inHole = true; break; }
    }
    if (!inHole) return true;
  }
  return false;
}

/** 根据 WGS-84 经纬度离线判别所属国家（中国含港澳台统一归入 CHN/中国，与世界足迹口径一致）。 */
function countryAt(lat, lon) {
  ensureWorldLoaded();
  if (!WORLD_GEOMS.length) return null;
  // 先校验超高精度中国市界（含近海 35km 与港澳台），确保中国境内照片在「世界/城市」双足迹中严格一致
  if (isInChinaBox(lat, lon)) {
    const cnHit = cityByBoundary(lat, lon) || (nearestCityByBoundaryEdge(lat, lon, 35) || {}).city;
    if (cnHit) {
      const chn = WORLD_BY_CODE.get('CHN');
      if (chn) return chn;
    }
  }
  const x = lon * 1e6, y = lat * 1e6;
  const key = Math.floor(x / WORLD_CELL_MICRO) + ',' + Math.floor(y / WORLD_CELL_MICRO);
  const cand = WORLD_GRID.get(key);
  if (cand) {
    let best = null;
    for (let i = 0; i < cand.length; i++) {
      const wg = WORLD_GEOMS[cand[i]];
      if (pointInWorldCountry(x, y, wg)) {
        if (!best || wg.bbArea < best.bbArea) best = wg;
      }
    }
    if (best) return best;
  }
  // 近岸海滩/小岛/游轮兜底：距海岸线 45km 内最近国家边界
  const maxKm = 45;
  const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180));
  const kmPerMicroLat = 111.32 / 1e6;
  const kmPerMicroLon = (111.32 * cosLat) / 1e6;
  const padLat = Math.ceil((maxKm / 111.32) * 1e6);
  const padLon = Math.ceil((maxKm / Math.max(15, 111.32 * cosLat)) * 1e6);
  const gx0 = Math.floor((x - padLon) / WORLD_CELL_MICRO), gx1 = Math.floor((x + padLon) / WORLD_CELL_MICRO);
  const gy0 = Math.floor((y - padLat) / WORLD_CELL_MICRO), gy1 = Math.floor((y + padLat) / WORLD_CELL_MICRO);
  const seen = new Set();
  let bestC = null, bestDistSq = maxKm * maxKm;
  for (let gx = gx0; gx <= gx1; gx++) {
    for (let gy = gy0; gy <= gy1; gy++) {
      const arr = WORLD_GRID.get(gx + ',' + gy);
      if (!arr) continue;
      for (let idx = 0; idx < arr.length; idx++) {
        const ci = arr[idx];
        if (seen.has(ci)) continue;
        seen.add(ci);
        const wg = WORLD_GEOMS[ci];
        for (let pi = 0; pi < wg.polys.length; pi++) {
          const ring = wg.polys[pi][0];
          const rbb = ring.bb;
          if (x < rbb[0] - padLon || x > rbb[2] + padLon || y < rbb[1] - padLat || y > rbb[3] + padLat) continue;
          const start = ring.start, n = ring.nPts;
          for (let i = 0, j = n - 1; i < n; j = i++) {
            const ax = (WORLD_COORDS[start + j * 2] - x) * kmPerMicroLon;
            const ay = (WORLD_COORDS[start + j * 2 + 1] - y) * kmPerMicroLat;
            const bx = (WORLD_COORDS[start + i * 2] - x) * kmPerMicroLon;
            const by = (WORLD_COORDS[start + i * 2 + 1] - y) * kmPerMicroLat;
            const dx = bx - ax, dy = by - ay;
            const lenSq = dx * dx + dy * dy;
            let t = 0;
            if (lenSq > 1e-12) {
              t = -(ax * dx + ay * dy) / lenSq;
              if (t < 0) t = 0; else if (t > 1) t = 1;
            }
            const px = ax + t * dx, py = ay + t * dy;
            const dSq = px * px + py * py;
            if (dSq < bestDistSq) { bestDistSq = dSq; bestC = wg; }
          }
        }
      }
    }
  }
  return bestC;
}

/* ==================== 多边形抽稀与足迹渲染几何导出 ==================== */
function dpSimplify(pts, tolSq) {
  const n = pts.length;
  if (n <= 4) return pts;
  const keep = new Uint8Array(n);
  keep[0] = 1; keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let maxD = 0, idx = -1;
    const ax = pts[a][0], ay = pts[a][1];
    const dx = pts[b][0] - ax, dy = pts[b][1] - ay;
    const lenSq = dx * dx + dy * dy;
    for (let i = a + 1; i < b; i++) {
      let d;
      if (lenSq < 1e-14) {
        const ex = pts[i][0] - ax, ey = pts[i][1] - ay;
        d = ex * ex + ey * ey;
      } else {
        const t = Math.max(0, Math.min(1, ((pts[i][0] - ax) * dx + (pts[i][1] - ay) * dy) / lenSq));
        const ex = pts[i][0] - (ax + t * dx), ey = pts[i][1] - (ay + t * dy);
        d = ex * ex + ey * ey;
      }
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tolSq && idx > 0) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i]);
  return out;
}

function extractSimplifiedRings(geom, coordArr, tolDeg, minAreaDegSq, maxRings = 28) {
  if (!geom || !geom.polys || !geom.polys.length) return [];
  const scored = [];
  for (let pi = 0; pi < geom.polys.length; pi++) {
    const ring = geom.polys[pi][0];
    if (!ring || ring.nPts < 3) continue;
    const rbb = ring.bb;
    const area = ((rbb[2] - rbb[0]) / 1e6) * ((rbb[3] - rbb[1]) / 1e6);
    scored.push({ ring, area });
  }
  scored.sort((a, b) => b.area - a.area);
  const tolSq = tolDeg * tolDeg;
  const out = [];
  for (let i = 0; i < scored.length && out.length < maxRings; i++) {
    if (i > 0 && scored[i].area < minAreaDegSq) break;
    const r = scored[i].ring;
    const pts = new Array(r.nPts);
    for (let k = 0; k < r.nPts; k++) {
      // 输出 [lat, lon]（WGS-84，前端按地图厂商转换坐标）
      pts[k] = [
        Number((coordArr[r.start + k * 2 + 1] / 1e6).toFixed(4)),
        Number((coordArr[r.start + k * 2] / 1e6).toFixed(4))
      ];
    }
    const simp = dpSimplify(pts, tolSq);
    if (simp.length >= 3) out.push(simp);
  }
  return out;
}

function findCityGeom(province, name) {
  for (let i = 0; i < CITY_GEOMS.length; i++) {
    if (CITY_GEOMS[i].p === province && CITY_GEOMS[i].n === name) return CITY_GEOMS[i];
  }
  // 台湾细化城市（台北市等）映射到台湾多边形
  if (province === '台湾') {
    for (let i = 0; i < CITY_GEOMS.length; i++) {
      if (CITY_GEOMS[i].p === '台湾') return CITY_GEOMS[i];
    }
  }
  for (let i = 0; i < CITY_GEOMS.length; i++) {
    if (CITY_GEOMS[i].n === name) return CITY_GEOMS[i];
  }
  return null;
}

/**
 * 构建「地点 → 足迹」完整数据（支持「城市」按中国城市点亮 + 「世界」按国家点亮）：
 *  - 全部由照片 EXIF GPS 经纬度离线高精度多边形判别；
 *  - 返回每个点亮城市/国家的统计、代表封面与抽稀后的真实行政区边界多边形（WGS-84）。
 */
function buildFootprintData(media, cityCovers = {}) {
  ensureWorldLoaded();
  const cityMap = new Map();
  const countryMap = new Map();
  const provinceSet = new Set();
  const continentSet = new Set();
  let totalGeoPhotos = 0;

  for (const m of media) {
    if (!m.location || !isValidLocation(m.location)) continue;
    totalGeoPhotos++;
    const { lat, lon } = m.location;
    const dt = m.date || '';

    // 1) 中国城市足迹
    const city = nearestCity(lat, lon);
    if (city) {
      const key = city.p + '|' + city.n;
      provinceSet.add(city.p);
      let g = cityMap.get(key);
      if (!g) {
        g = {
          key, name: city.n, province: city.p,
          lat: city.lat, lon: city.lon,
          count: 0, cover: m.id, firstDate: dt, latestDate: dt, ids: []
        };
        cityMap.set(key, g);
      }
      g.count++;
      g.ids.push(m.id);
      if (dt && (!g.firstDate || dt < g.firstDate)) g.firstDate = dt;
      if (dt && (!g.latestDate || dt > g.latestDate)) g.latestDate = dt;
    }

    // 2) 世界国家足迹
    const country = countryAt(lat, lon);
    if (country) {
      if (country.ct) continentSet.add(country.ct);
      let cg = countryMap.get(country.c);
      if (!cg) {
        cg = {
          code: country.c, name: country.n, en: country.en, continent: country.ct,
          lat: country.lat, lon: country.lon,
          count: 0, cover: m.id, firstDate: dt, latestDate: dt, ids: []
        };
        countryMap.set(country.c, cg);
      }
      cg.count++;
      cg.ids.push(m.id);
      if (dt && (!cg.firstDate || dt < cg.firstDate)) cg.firstDate = dt;
      if (dt && (!cg.latestDate || dt > cg.latestDate)) cg.latestDate = dt;
    }
  }

  const cities = Array.from(cityMap.values())
    .sort((a, b) => b.count - a.count)
    .map(g => {
      const custom = cityCovers && cityCovers[g.key];
      if (custom && g.ids.includes(custom)) g.cover = custom;
      const geom = findCityGeom(g.province, g.name);
      return {
        ...g,
        rings: geom ? extractSimplifiedRings(geom, COORDS, 0.006, 0.0012, 16) : []
      };
    });

  const countries = Array.from(countryMap.values())
    .sort((a, b) => b.count - a.count)
    .map(cg => {
      const geom = WORLD_BY_CODE.get(cg.code);
      return {
        ...cg,
        rings: geom ? extractSimplifiedRings(geom, WORLD_COORDS, 0.035, 0.015, 28) : []
      };
    });

  return {
    totalGeoPhotos,
    cityStats: {
      litCities: cities.length,
      totalCities: CITY_GEOMS.length,
      litProvinces: provinceSet.size,
      totalProvinces: 34,
      photoCount: cities.reduce((s, x) => s + x.count, 0)
    },
    worldStats: {
      litCountries: countries.length,
      totalCountries: 197,
      litContinents: continentSet.size,
      photoCount: countries.reduce((s, x) => s + x.count, 0)
    },
    cities,
    countries
  };
}

module.exports = {
  CITIES,
  isValidLocation,
  isInChinaBox,
  nearestCity,
  cityByBoundary,
  countryAt,
  groupByCity,
  buildFootprintData,
  haversine
};
