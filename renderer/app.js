'use strict';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

const state = {
  media: [], mediaMap: new Map(), albums: [], people: [], tags: [], libs: [], settings: {}, rawSettings: {}, sceneCovers: {},
  modelPacks: { faceReady: false, sceneReady: false, faceZipName: '相册-人脸识别模型包.zip', sceneZipName: '相册-场景识别模型包.zip' },
  view: 'timeline', sort: 'date-desc', folderSort: 'date-desc', tagSort: 'date-desc', albumSort: 'date-desc',
  search: '', selected: new Set(),
  selecting: false, lightbox: { ids: [], idx: 0 }, slideshow: null,
  personSelecting: false, selectedPeople: new Set(),
  sceneSelecting: false, selectedScenes: new Set(),
  colSelecting: null, selectedCols: new Set(), // 'album' | 'tag' | 'folder' | 'city'
  infoOpen: false, folderPath: null, folderAlbumId: null, cardOwner: null, timelineLimit: 300,
  semanticSearch: null,  // 兼容字段（旧语义检索占位）
  searchResult: null,    // 混合自然语言检索结果 { query, ids, scores, sortMode, total, parsed, quickEntities, stats }
  searchLoading: false,
  searchSort: 'relevance', // 'relevance' | 'date'
  diskUsage: null,       // 主文件夹所在磁盘使用率 { libId, libName, driveLabel, total, used, free, percent }
  placesMode: 'city', // 'city' = 地级市分类, 'map' = 在线地图, 'footprint' = 高德风格足迹地图
  footprintScope: 'city', // 'city' = 中国城市点亮, 'world' = 世界国家点亮
  footprintPanelOpen: false,
  footprintActiveKey: null,
  mapToolsOpen: false // 在线地图左上角选择栏是否展开
};
let _activeGridPhotos = null; // 当前网格视图的完整照片数组，供无重建增量追加使用

const $viewRoot = $('#viewRoot');
const $content = $('#content');
let tlObserver = null;
// 灯箱原图缓存：只保留最近 2 张已解码 <img>。原图高达 12~50MP，
// 缓存太多会长期占用数百 MB 位图，是内存暴涨/卡顿的主因之一。
const lbFullCache = new Map();
const lbPending = new Set();
function isVideoItem(m) { return !!m && ((m.kinds || []).includes('video') || m.type === 'video'); }
function isHdrVideo(m) { return isVideoItem(m) && !!(m && m.hdr && m.hdr.isHdr); }
function hdrFormatLabel(m) {
  const fmt = m && m.hdr && m.hdr.format;
  if (fmt === 'dolby-vision') return 'Dolby Vision';
  if (fmt === 'hdr10') return 'HDR10';
  if (fmt === 'pq') return 'HDR PQ';
  if (fmt === 'hlg') return 'HDR HLG';
  return 'HDR';
}
/** 动态检测当前显示器是否支持 HDR（实时响应 Windows HDR 开关与多屏窗口拖动）。 */
function displaySupportsHdr() {
  try {
    if (window.matchMedia && window.matchMedia('(dynamic-range: high)').matches) return true;
    if (window.matchMedia && window.matchMedia('(video-dynamic-range: high)').matches) return true;
  } catch (e) {}
  return false;
}
const HIGHRES_PIXELS = 40000000;
function isLivePhotoItem(m) {
  return !!m && !isVideoItem(m) && ((m.kinds || []).includes('live') || !!m.liveVideoPath || (Number(m.liveVideoOffset) > 0 && Number(m.liveVideoLength) > 0));
}
function hasLiveVideo(m) {
  return !!m && !isVideoItem(m) && (!!m.liveVideoPath || (Number(m.liveVideoOffset) > 0 && Number(m.liveVideoLength) > 0));
}
function isHighResItem(m) {
  return !!m && (((Number(m.width) || 0) * (Number(m.height) || 0) >= HIGHRES_PIXELS) || (m.kinds || []).includes('highres'));
}
function matchesCategoryKey(m, key) {
  if (!m) return false;
  if (key === 'live') return isLivePhotoItem(m);
  if (key === 'highres') return isHighResItem(m);
  if (key === 'hdr') return isHdrVideo(m) || (m.kinds || []).includes('hdr');
  if (key === 'slowmo') return isVideoItem(m) && ((Number(m.fps) >= 100) || (m.kinds || []).includes('slowmo'));
  if (key === 'gif') return !isVideoItem(m) && ((m.kinds || []).includes('gif') || /\.gif$/i.test(String(m.name || m.path || '')));
  if (key === 'screenrec') return isVideoItem(m) && (m.kinds || []).includes('screenrec');
  return (m.kinds || []).includes(key) || m.type === key;
}
function liveVideoUrl(id) { return window.__WEB_MODE__ ? ('/media/live/' + id + '.mp4') : ('pappv://live/' + id + '.mp4'); }
const LIVE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="2.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="9.5" stroke-dasharray="2.4 2.4"/></svg>';

/* 缩略图与卡片缩放：5 档（存储层 1 最大 … 5 最小；顶部滑块映射为左小右大 1..5 -> 5..1）。
 * ideal=紧凑视图期望格子宽，cell=普通网格 --cell 宽，row=自由视图基准行高；
 * cardMin/cardGap/... 用于所有非详情卡片页（地点-城市/智能分类/人物/相册/文件夹），
 * tag* 用于标签页胶囊缩放，确保全部界面随拉动条实时缩放。 */
const DENSITY = {
  1: { ideal: 220, cell: 220, row: 220, cardMin: 260, cardGap: 18, cardPad: '10px 12px 11px', cardTitleFs: 14.5, cardSubFs: 12,   tagGap: 13, tagPad: '11px 19px',  tagFs: 16,   tagDot: 12, tagNFs: 13 },
  2: { ideal: 190, cell: 190, row: 190, cardMin: 225, cardGap: 17, cardPad: '9px 11px 10px',  cardTitleFs: 13.8, cardSubFs: 11.5, tagGap: 11, tagPad: '9.5px 16px', tagFs: 14.5, tagDot: 11, tagNFs: 12 },
  3: { ideal: 160, cell: 160, row: 160, cardMin: 190, cardGap: 16, cardPad: '8px 10px 9px',   cardTitleFs: 13,   cardSubFs: 11,   tagGap: 10, tagPad: '8px 14px',   tagFs: 13,   tagDot: 10, tagNFs: 11 },
  4: { ideal: 136, cell: 136, row: 136, cardMin: 160, cardGap: 13, cardPad: '7px 9px 8px',    cardTitleFs: 12.2, cardSubFs: 10.5, tagGap: 8,  tagPad: '6.5px 12px', tagFs: 12,   tagDot: 9,  tagNFs: 10.5 },
  5: { ideal: 112, cell: 112, row: 112, cardMin: 134, cardGap: 10, cardPad: '6px 8px 7px',    cardTitleFs: 11.5, cardSubFs: 10,   tagGap: 7,  tagPad: '5px 10px',   tagFs: 11,   tagDot: 8,  tagNFs: 10 }
};
/** 不同界面独立记忆「视图大小」（默认全部为 3 = 中）：
 *  总览页与具体详情页（如相册 vs 具体相册、文件夹 vs 具体文件夹）各自独立记忆，互不强行覆盖。 */
function currentDensityKey() {
  if (state.search && state.search.trim()) return 'search';
  const v = state.view || 'timeline';
  if (v === 'folder') return state.folderAlbumId ? 'folder-detail' : 'folder';
  if (v === 'album') return state.cardOwner ? 'album-detail' : 'album';
  if (v === 'people') return state.cardOwner ? 'people-detail' : 'people';
  if (v === 'places') return state.cardOwner ? 'places-detail' : 'places';
  if (v === 'category') return state.cardOwner ? 'category-detail' : 'category';
  if (v === 'tags') return state.cardOwner ? 'tags-detail' : 'tags';
  return v;
}
let _mobDensitySaveTimer = null;
function getMobileDensity() {
  const fromSrv = Number(state.settings && state.settings.mobileDensity);
  if (DENSITY[fromSrv]) return fromSrv;
  try {
    const raw = Number(localStorage.getItem('photos-mobile-density'));
    if (DENSITY[raw]) return raw;
  } catch (e) {}
  return 3;
}
function setMobileDensity(lvl, showHint = false, immediate = false) {
  const n = DENSITY[Number(lvl)] ? Number(lvl) : 3;
  if (state.settings) state.settings.mobileDensity = n;
  if (state.rawSettings && typeof state.rawSettings === 'object') {
    if (!state.rawSettings.webMobilePrefs || typeof state.rawSettings.webMobilePrefs !== 'object') state.rawSettings.webMobilePrefs = {};
    state.rawSettings.webMobilePrefs.mobileDensity = n;
  }
  try { localStorage.setItem('photos-mobile-density', String(n)); } catch (e) {}
  applyDensityVars(n);
  syncPhotoGridCellSize();
  refreshTimelineLayout(0);
  const sel = $('#setDensity');
  if (sel && isMobileWeb()) sel.value = String(n);
  if (window.__WEB_MODE__ && api.webPrefsSet) {
    clearTimeout(_mobDensitySaveTimer);
    if (immediate) {
      api.webPrefsSet('mobile', { mobileDensity: n }).catch(() => {});
    } else {
      _mobDensitySaveTimer = setTimeout(() => {
        api.webPrefsSet('mobile', { mobileDensity: n }).catch(() => {});
      }, 220);
    }
  }
  if (showHint) {
    const names = ['最大', '大', '中', '小', '最小'];
    toast(`视图大小：${names[n - 1] || '中'}`);
  }
}

/**
 * 网页端（PC 网页 / 移动网页）配置严格独立于桌面客户端：
 *  - 桌面客户端读写顶层 settings；
 *  - PC 网页端读写电脑后台持久化保存的 settings.webPcPrefs；
 *  - 移动网页端读写电脑后台持久化保存的 settings.webMobilePrefs（换任意新手机登录后直接恢复相同配置）。
 */
function hydrateSettingsFromBackend(rawSettings) {
  const raw = (rawSettings && typeof rawSettings === 'object') ? rawSettings : {};
  state.rawSettings = raw;
  if (!window.__WEB_MODE__) return Object.assign({}, raw);
  const scope = isMobileWeb() ? 'mobile' : 'pc';
  const profileRaw = scope === 'mobile' ? raw.webMobilePrefs : raw.webPcPrefs;
  const profile = (profileRaw && typeof profileRaw === 'object' && !Array.isArray(profileRaw)) ? profileRaw : {};
  const shared = {
    tmapKey: raw.tmapKey || '',
    amapKey: raw.amapKey || '',
    baiduKey: raw.baiduKey || '',
    primaryLibId: raw.primaryLibId || null,
    backupLibId: raw.backupLibId || null,
    faceConfidence: raw.faceConfidence,
    faceMinPhotos: raw.faceMinPhotos,
    faceSimilarity: raw.faceSimilarity,
    perfMode: raw.perfMode || 'performance'
  };
  const defaults = {
    theme: 'light',
    view: 'timeline',
    density: 3,
    defaultDensity: 3,
    viewDensities: {},
    sort: 'date-desc',
    viewSorts: {},
    sidebarCollapsed: false,
    showHidden: false,
    aiSearch: true,
    mapProvider: 'tencent',
    mapStyle: 'satellite',
    mapView: null,
    videoAutoplay: true,
    videoVolume: 1,
    videoMuted: false,
    slideshowInterval: 3,
    mobileDensity: 3,
    mobileTabs: DEFAULT_MOBILE_TABS.slice(),
    videoQuality: 'native'
  };
  const merged = Object.assign({}, shared, defaults, profile);
  merged.viewDensities = Object.assign({}, (profile.viewDensities && typeof profile.viewDensities === 'object') ? profile.viewDensities : {});
  merged.viewSorts = Object.assign({}, (profile.viewSorts && typeof profile.viewSorts === 'object') ? profile.viewSorts : {});
  if (scope === 'mobile') {
    try {
      if (DENSITY[Number(merged.mobileDensity)]) localStorage.setItem('photos-mobile-density', String(merged.mobileDensity));
      if (Array.isArray(merged.mobileTabs) && merged.mobileTabs.length) localStorage.setItem('photos-mobile-tabs', JSON.stringify(merged.mobileTabs));
    } catch (e) {}
  }
  return merged;
}
window.__syncWebPrefsFromServer = (scope, data) => {
  if (!state.rawSettings || typeof state.rawSettings !== 'object') state.rawSettings = {};
  const key = scope === 'mobile' ? 'webMobilePrefs' : 'webPcPrefs';
  if (data && typeof data === 'object') {
    state.rawSettings[key] = Object.assign({}, data);
  }
};
function densityLevel(key = currentDensityKey()) {
  if (isMobileWeb()) return getMobileDensity();
  const map = state.settings && state.settings.viewDensities;
  if (map && typeof map === 'object') {
    const saved = Number(map[key]);
    if (DENSITY[saved]) return saved;
  }
  const def = Number(state.settings && state.settings.defaultDensity);
  return DENSITY[def] ? def : 3;
}
function syncDensityForCurrentView() {
  const d = densityLevel();
  const slider = $('#densitySlider');
  if (slider) slider.value = String(6 - d); // 滑块左拉缩小（1->档5）、右拉放大（5->档1）
  applyDensityVars(d);
}
function isMobileWeb() { return !!window.__WEB_MODE__ && window.innerWidth <= 768; }
/**
 * 统一媒体显示尺寸计算：
 * 紧凑（timeline）与网格（grid）共用完全一致的 availW / cols / cellExpr，
 * 确保两种视图来回切换时照片左右位置与列宽像素级对齐、绝不偏移。
 */
function computeUnifiedMediaMetrics(withRail = false) {
  const lvl = densityLevel();
  const cfg = DENSITY[lvl] || DENSITY[3];
  const gap = isMobileWeb() ? 2 : 4;
  const boxW = ($viewRoot && $viewRoot.clientWidth) || ($content && $content.clientWidth) || (isMobileWeb() ? window.innerWidth - 12 : 1100);
  if (isMobileWeb()) {
    const availW = Math.max(240, Math.floor(boxW));
    const mobColsMap = { 1: 2, 2: 3, 3: 4, 4: 5, 5: 6 };
    const cols = mobColsMap[lvl] || 4;
    const cell = Math.max(48, Math.floor((availW - (cols - 1) * gap) / cols));
    const cellExpr = `calc((${availW}px - ${(cols - 1) * gap}px - 0.5px) / ${cols})`;
    return { lvl, cell, cellExpr, gap, cols, availW, boxW };
  }
  const availW = Math.max(320, Math.floor(boxW - (withRail ? 44 : 0)));
  const ideal = cfg.ideal;
  const cols = Math.max(1, Math.round((availW + gap) / (ideal + gap)));
  const cell = Math.max(72, Math.floor((availW - (cols - 1) * gap) / cols));
  // 亚像素精准列宽表达式：紧凑与网格共用，铺满右侧且 flex-wrap 永不因浮点溢出折行
  const cellExpr = `calc((${availW}px - ${(cols - 1) * gap}px - 0.5px) / ${cols})`;
  return { lvl, cell, cellExpr, gap, cols, availW, boxW };
}
function computeGridCols(availW, lvl = densityLevel()) {
  if (isMobileWeb()) {
    const mobColsMap = { 1: 2, 2: 3, 3: 4, 4: 5, 5: 6 };
    return mobColsMap[lvl] || 4;
  }
  const cfg = DENSITY[lvl] || DENSITY[3];
  const gap = 4;
  return Math.max(1, Math.round((Math.max(240, availW) + gap) / (cfg.ideal + gap)));
}
function syncPhotoGridCellSize() {
  const lvl = densityLevel();
  $$('.photo-grid', $viewRoot).forEach(g => {
    g.classList.remove('density-1', 'density-2', 'density-3', 'density-4', 'density-5');
    g.classList.add('density-' + lvl);
    const hasRail = g.classList.contains('with-year-rail');
    const m = computeUnifiedMediaMetrics(hasRail);
    const cols = Number(g.dataset.fixedCols) || m.cols;
    g.style.setProperty('--grid-cols', String(cols));
    g.style.setProperty('--cell', m.cell + 'px');
    if (g.dataset.fixedCols) {
      g.style.removeProperty('--grid-cell');
      g.style.removeProperty('--grid-w');
    } else {
      g.style.setProperty('--grid-cell', m.cellExpr);
      g.style.setProperty('--grid-w', m.availW + 'px');
    }
  });
}
function applyDensityVars(lvl) {
  const cfg = DENSITY[lvl] || DENSITY[3];
  const root = document.documentElement.style;
  const mobCardColsMap = { 1: 1, 2: 2, 3: 2, 4: 3, 5: 4 };
  root.setProperty('--mob-card-cols', String(mobCardColsMap[lvl] || 2));
  root.setProperty('--card-min', cfg.cardMin + 'px');
  root.setProperty('--card-gap', cfg.cardGap + 'px');
  root.setProperty('--card-pad', cfg.cardPad);
  root.setProperty('--card-title-fs', cfg.cardTitleFs + 'px');
  root.setProperty('--card-sub-fs', cfg.cardSubFs + 'px');
  root.setProperty('--tag-gap', cfg.tagGap + 'px');
  root.setProperty('--tag-pad', cfg.tagPad);
  root.setProperty('--tag-fs', cfg.tagFs + 'px');
  root.setProperty('--tag-dot', cfg.tagDot + 'px');
  root.setProperty('--tag-n-fs', cfg.tagNFs + 'px');
}
/** 悬停可播放的媒体：视频 → 静音单次播放；GIF/动态 WebP/APNG → 逐帧单次播放。
 *  均不循环、播完停在末帧。返回 'video' | 'live' | 'image' | null。 */
function hoverPlayKind(m) {
  if (!m) return null;
  if (isVideoItem(m)) return 'video';
  if (hasLiveVideo(m)) return 'live';
  const name = String(m.name || m.path || '').toLowerCase();
  if ((m.kinds || []).includes('gif') || /\.gif$/.test(name)) return 'image';
  return null;
}

/* ===== 预览图预热队列（让点开详情无感切换）=====
 * 预览图（长边 1920px）首次生成要走 OS 缩略图提供程序，较慢。
 * 提前生成：鼠标悬停海报墙即入队，打开灯箱高优先级插队，翻页预热相邻图。
 * 严格限制并发，避免扫过海报墙时触发大量并发生成拖慢主进程。 */
const previewReady = new Set();     // 已确认生成好的预览图 id
const previewQueue = [];            // 待生成项 {id, high, cbs:[]}
const previewPending = new Set();   // 队列中或生成中的 id（去重）
let previewRunning = 0;
const PREVIEW_CONCURRENCY = 2;
let hoverWarmTimer = null;

/* ===== 悬停预览播放（视频 / 动态图，静音，单次不循环、播完停末帧）=====
 * 鼠标停在视频或 GIF/动态 WebP 上时，在缩略图上叠加静音单次播放，移开即销毁。
 * 视频去掉 loop、ended 时 pause 停在末帧；动图用 ImageDecoder 逐帧绘制到 canvas，
 * 播到最后一帧即停止（原生 <img> 会无限循环，无法停帧，故改用解码播放）。
 * 同一时刻只保留一个播放节点，避免扫过海报墙时并发解码拖慢渲染。 */
let hoverPlayTimer = null, hoverPlayNode = null, hoverPlayToken = 0;
function stopHoverPlay() {
  clearTimeout(hoverPlayTimer); hoverPlayTimer = null;
  hoverPlayToken++; // 使进行中的异步解码回调失效
  const n = hoverPlayNode; hoverPlayNode = null;
  if (!n) return;
  try { if (typeof n._cleanup === 'function') n._cleanup(); } catch (e) {}
  try { if (n.tagName === 'VIDEO') { n.pause(); n.removeAttribute('src'); n.load(); } } catch (e) {}
  try { if (n._decoder) n._decoder.close(); } catch (e) {}
  n.remove();
}
function insertHoverNode(el, node) {
  const img = el.querySelector('img');
  if (img && img.parentNode) img.parentNode.insertBefore(node, img.nextSibling);
  else el.appendChild(node);
}
/** 动图逐帧单次播放：用 WebCodecs ImageDecoder 解码，画到 canvas，末帧停留不循环。 */
async function playAnimatedOnce(el, m, token) {
  try {
    const resp = await fetch(fileUrl(m.path)); // papp:// 支持 fetch（支持 fetchAPI 协议）
    if (!resp.ok) throw new Error('fetch failed');
    const blob = await resp.blob();
    if (token !== hoverPlayToken || !el.isConnected) return;
    if (typeof ImageDecoder === 'undefined') throw new Error('no ImageDecoder');
    const nm = String(m.name || m.path || '');
    const type = /\.webp$/i.test(nm) ? 'image/webp' : (/\.png$/i.test(nm) ? 'image/png' : 'image/gif');
    const decoder = new ImageDecoder({ data: blob, type });
    await decoder.tracks.ready;
    if (token !== hoverPlayToken || !el.isConnected) { try { decoder.close(); } catch (e) {} return; }

    const canvas = document.createElement('canvas');
    canvas.className = 'hover-play';
    canvas._decoder = decoder;
    hoverPlayNode = canvas;
    insertHoverNode(el, canvas);
    const ctx = canvas.getContext('2d');
    let i = 0;
    const drawNext = async () => {
      if (token !== hoverPlayToken || hoverPlayNode !== canvas) return;
      let res;
      try { res = await decoder.decode({ frameIndex: i }); } catch (e) { return; }
      if (token !== hoverPlayToken || hoverPlayNode !== canvas) return;
      const frame = res.image;
      if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
        canvas.width = frame.displayWidth; canvas.height = frame.displayHeight;
      }
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(frame, 0, 0, frame.displayWidth, frame.displayHeight);
      const delay = (frame.duration && frame.duration > 0) ? frame.duration / 1000 : 100;
      frame.close();
      i++;
      if (!res.complete) {
        hoverPlayTimer = setTimeout(drawNext, Math.max(16, delay));
      } // 末帧：停留，不循环、不重播
    };
    drawNext();
  } catch (e) {
    // 解码失败回退：静态首帧（缩略图），不循环
    if (token !== hoverPlayToken || !el.isConnected) return;
    const still = document.createElement('img');
    still.className = 'hover-play'; still.alt = '';
    still.src = thumbUrl(m.id);
    hoverPlayNode = still;
    insertHoverNode(el, still);
  }
}
function startHoverPlay(el, m, kind) {
  if (!el || !el.isConnected) return;
  stopHoverPlay();
  const token = hoverPlayToken;
  if (kind === 'video' || kind === 'live') {
    const node = document.createElement('video');
    node.className = 'hover-play';
    node.muted = true; node.defaultMuted = true;          // 关键：静音，不播放声音
    node.loop = false; node.playsInline = true;           // 不循环
    node.setAttribute('muted', ''); node.setAttribute('playsinline', ''); node.setAttribute('webkit-playsinline', '');
    node.preload = 'auto';
    node.poster = thumbUrl(m.id);
    node.src = kind === 'live' ? liveVideoUrl(m.id) : fileUrl(m.path, true); // 走 pappv 流式协议，支持范围请求与三厂 GPU 硬解
    node.addEventListener('ended', () => { try { node.pause(); } catch (e) {} }); // 播完停在末帧
    node.addEventListener('error', () => { if (hoverPlayNode === node) stopHoverPlay(); });
    hoverPlayNode = node;
    insertHoverNode(el, node);
    const pr = node.play(); if (pr && pr.catch) pr.catch(() => {});
  } else {
    playAnimatedOnce(el, m, token);
  }
}

function previewUrl(id) { return window.__WEB_MODE__ ? ('/media/preview/' + id + '.jpg') : ('papp://preview/' + id + '.jpg'); }
function unwrapPreview(resp) { return resp && typeof resp === 'object' && 'data' in resp ? resp.data : resp; }

function requestPreview(id, high = false, cb = null) {
  if (!id) return;
  if (previewReady.has(id)) { if (cb) cb(true); return; }
  const existing = previewQueue.find(q => q.id === id);
  if (existing) {
    if (high) existing.high = true;
    if (cb) existing.cbs.push(cb);
    return;
  }
  // 队列上限：防止快速扫过海报墙时堆积几百个生成任务拖慢应用。
  // 高优先级（点开详情）永远插入；低优先级（hover/相邻）超限时丢弃最早的。
  if (!high && previewQueue.length >= 6) {
    const dropIdx = previewQueue.findIndex(q => !q.high);
    if (dropIdx >= 0) {
      previewPending.delete(previewQueue[dropIdx].id);
      previewQueue.splice(dropIdx, 1);
    } else return;
  }
  const item = { id, high, cbs: cb ? [cb] : [] };
  if (high) previewQueue.unshift(item); else previewQueue.push(item);
  previewPending.add(id);
  pumpPreviews();
}

async function pumpPreviews() {
  while (previewRunning < PREVIEW_CONCURRENCY && previewQueue.length) {
    let idx = previewQueue.findIndex(q => q.high);
    if (idx < 0) idx = 0;
    const item = previewQueue.splice(idx, 1)[0];
    previewRunning++;
    let url = null;
    try { url = unwrapPreview(await window.api.previewEnsure(item.id)); } catch (e) { /* 生成失败 */ }
    previewRunning--;
    previewPending.delete(item.id);
    if (url) previewReady.add(item.id);
    for (const cb of item.cbs) { try { cb(!!url); } catch (e) {} }
    pumpPreviews();
  }
}

const NATIVE_IMG_EXT = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;
function isNativeBrowserImage(m) {
  if (!m || isVideoItem(m)) return false;
  const s = String(m.ext || m.name || m.path || '');
  return NATIVE_IMG_EXT.test(s);
}

// 翻页/打开时预热前后相邻项：浏览器原生支持的原图（JPG/PNG/WebP/GIF/BMP/AVIF）直接预加载原图，
// 仅对 HEIC/TIFF/RAW/视频走服务端预览图预热。
let _lbPreloadTimer = null;
function warmNeighbors() {
  preloadLbNeighbors(state.lightbox && state.lightbox._token);
}

function loadImageDecoded(src, alt) {
  const img = new Image();
  img.className = 'lb-progressive full';
  img.alt = alt || '';
  // 只设 decoding=async + CSS 限制显示尺寸，Chromium 自动按屏幕显示尺寸高效解码，不阻塞主线程
  img.decoding = 'async';
  const ready = new Promise((resolve, reject) => {
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image load failed'));
    img.src = src;
  });
  return { img, ready };
}

function lbCacheSet(id, img) {
  lbFullCache.delete(id);
  lbFullCache.set(id, img);
  while (lbFullCache.size > 5) lbFullCache.delete(lbFullCache.keys().next().value);
}

function preloadLbNeighbors(token) {
  clearTimeout(_lbPreloadTimer);
  const ids = state.lightbox && state.lightbox.ids;
  if (!ids || ids.length < 2) return;
  const cur = state.lightbox.idx;
  _lbPreloadTimer = setTimeout(() => {
    if (!state.lightbox || token !== state.lightbox._token) return;
    if (!$('#lightbox').classList.contains('show')) return;
    for (const step of [1, -1, 2]) {
      const id = ids[(cur + step + ids.length) % ids.length];
      if (!id || lbFullCache.has(id) || lbPending.has(id)) continue;
      const m = byId(id);
      if (!m || isVideoItem(m)) continue;
      if (isNativeBrowserImage(m)) {
        lbPending.add(id);
        const { img, ready } = loadImageDecoded(fileUrl(m.path), m.name);
        ready.then(() => {
          lbPending.delete(id);
          if ($('#lightbox').classList.contains('show')) lbCacheSet(id, img);
        }).catch(() => { lbPending.delete(id); });
      } else {
        requestPreview(id, false);
      }
    }
  }, 60);
}

/* ============================ utils ============================ */
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function fmtDate(iso) {
  if (!iso) return '未知';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? '未知' : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}
function fmtFull(iso) {
  if (!iso) return '未知';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? '未知' : d.toLocaleString('zh-CN', { hour12: false });
}
function fmtSize(n) {
  if (!n) return '—';
  return n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1024).toFixed(0) + ' KB';
}
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), 2200);
}

/* ===== 右键菜单（照片/视频通用操作）===== */
const CTX_ICONS = {
  cover: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
  album: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 15l-5-5L5 20"/></svg>',
  person: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 19.5c0-3.2 2.9-5.5 6.5-5.5s6.5 2.3 6.5 5.5"/><path d="M19 8v6M16 11h6"/></svg>',
  tag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82z"/><circle cx="7" cy="7" r="1.4" fill="currentColor" stroke="none"/></svg>',
  videoCover: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="M21 16l-4.5-4.5L9 19"/></svg>',
  quality: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4.5" width="19" height="15" rx="2.5"/><path d="M7 9.5v5M7 12h3.5M10.5 9.5v5M14 9.5h2a2 2 0 012 2v1a2 2 0 01-2 2h-2v-5z"/></svg>',
  slideshow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><polygon points="10 9 15 12 10 15 10 9" fill="currentColor" stroke="none"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/></svg>',
  editDate: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  editLocation: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-6.5-5.5-6.5-11a6.5 6.5 0 1113 0c0 5.5-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/></svg>',
  restore: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 109-9 9.75 9.75 0 00-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>',
  rename: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 113 3L7 19l-4 1 1-4 12.5-12.5z"/></svg>',
  hide: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0112 20c-7 0-11-8-11-8a18.45 18.45 0 015.06-5.94M9.9 4.24A9.12 9.12 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>',
  show: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>',
  multi: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="14" height="14" rx="2"/><path d="M7 10l2.2 2.2L13.5 8"/><path d="M7 21h12a2 2 0 002-2V7"/></svg>',
  del: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>'
};

let ctxTarget = null;
let _citiesCache = null;
const _overviewScrollMap = new Map(); // 记住六大集合总览页进入详情前的滚动位置（返回时还原）
let _pendingRestoreScroll = null;

function saveOverviewScroll(viewKey) {
  if (!$content || !viewKey) return;
  _overviewScrollMap.set(viewKey, $content.scrollTop || 0);
}
function applyPendingScrollRestore(viewKey) {
  if (!_pendingRestoreScroll || _pendingRestoreScroll.view !== viewKey) return;
  const top = _pendingRestoreScroll.top || 0;
  _pendingRestoreScroll = null;
  requestAnimationFrame(() => {
    if ($content && state.view === viewKey && !state.cardOwner && !state.folderAlbumId) {
      $content.scrollTop = top;
    }
  });
}

function hideCtxMenu() {
  const el = $('#ctxMenu');
  if (el) {
    el.classList.remove('show');
    el.dataset.anchor = '';
  }
  ctxTarget = null;
}

function positionCtxMenu(e, el) {
  const w = el.offsetWidth, h = el.offsetHeight;
  let left = e.clientX + 4;
  let top = e.clientY + 2;
  if (left + w + 8 > window.innerWidth) left = e.clientX - w - 4;
  left = Math.max(6, Math.min(left, Math.max(6, window.innerWidth - w - 8)));
  if (top + h + 8 > window.innerHeight) top = window.innerHeight - h - 8;
  top = Math.max(6, top);
  el.style.left = left + 'px';
  el.style.top = top + 'px';
}

function showAlbumCtxMenu(e, albumId) {
  const a = state.albums.find(x => x.id === albumId);
  if (!a) return;
  e.preventDefault(); e.stopPropagation();
  ctxTarget = { kind: 'album', albumId };
  const el = $('#ctxMenu'); if (!el) return;
  el.dataset.anchor = '';
  el.innerHTML = [
    `<button data-ctx="albumMulti">${CTX_ICONS.multi}<span>多选</span></button>`,
    `<button data-ctx="albumRename">${CTX_ICONS.rename}<span>重命名</span></button>`,
    '<div class="ctx-sep"></div>',
    `<button data-ctx="albumDelete" class="danger">${CTX_ICONS.del}<span>删除</span></button>`
  ].join('');
  el.classList.add('show');
  positionCtxMenu(e, el);
}

function showTagCtxMenu(e, tagId) {
  const t = state.tags.find(x => x.id === tagId);
  if (!t) return;
  e.preventDefault(); e.stopPropagation();
  ctxTarget = { kind: 'tag', tagId };
  const el = $('#ctxMenu'); if (!el) return;
  el.dataset.anchor = '';
  el.innerHTML = [
    `<button data-ctx="tagMulti">${CTX_ICONS.multi}<span>多选</span></button>`,
    `<button data-ctx="tagRename">${CTX_ICONS.rename}<span>重命名</span></button>`,
    '<div class="ctx-sep"></div>',
    `<button data-ctx="tagDelete" class="danger">${CTX_ICONS.del}<span>删除</span></button>`
  ].join('');
  el.classList.add('show');
  positionCtxMenu(e, el);
}

function showFolderCtxMenu(e, folderAlbumId) {
  e.preventDefault(); e.stopPropagation();
  ctxTarget = { kind: 'folder', folderAlbumId };
  const el = $('#ctxMenu'); if (!el) return;
  el.dataset.anchor = '';
  el.innerHTML = `<button data-ctx="folderMulti">${CTX_ICONS.multi}<span>多选</span></button>`;
  el.classList.add('show');
  positionCtxMenu(e, el);
}

function showCityCtxMenu(e, cityKey) {
  e.preventDefault(); e.stopPropagation();
  ctxTarget = { kind: 'city', cityKey };
  const el = $('#ctxMenu'); if (!el) return;
  el.dataset.anchor = '';
  el.innerHTML = `<button data-ctx="cityMulti">${CTX_ICONS.multi}<span>多选</span></button>`;
  el.classList.add('show');
  positionCtxMenu(e, el);
}

function showSceneCtxMenu(e, sceneLabel) {
  e.preventDefault(); e.stopPropagation();
  ctxTarget = { kind: 'scene', sceneLabel };
  const el = $('#ctxMenu'); if (!el) return;
  el.dataset.anchor = '';
  el.innerHTML = `<button data-ctx="sceneMulti">${CTX_ICONS.multi}<span>多选</span></button>`;
  el.classList.add('show');
  positionCtxMenu(e, el);
}

function showPersonCtxMenu(e, personId) {
  const p = state.people.find(x => x.id === personId);
  if (!p) return;
  e.preventDefault(); e.stopPropagation();
  ctxTarget = { kind: 'person', personId };
  const el = $('#ctxMenu'); if (!el) return;
  el.dataset.anchor = '';
  el.innerHTML = [
    `<button data-ctx="personMulti">${CTX_ICONS.multi}<span>多选</span></button>`,
    `<button data-ctx="personRename">${CTX_ICONS.rename}<span>重命名</span></button>`,
    `<button data-ctx="personToggleHide">${p.hidden ? CTX_ICONS.show : CTX_ICONS.hide}<span>${p.hidden ? '显示' : '隐藏'}</span></button>`,
    '<div class="ctx-sep"></div>',
    `<button data-ctx="personDelete" class="danger">${CTX_ICONS.del}<span>删除</span></button>`
  ].join('');
  el.classList.add('show');
  positionCtxMenu(e, el);
}

function currentCoverTarget() {
  if (!state.cardOwner) return null;
  if (state.view === 'places' && state.cardOwner.startsWith('city:')) {
    return { kind: 'city', key: state.cardOwner.slice(5) };
  }
  if (state.view === 'album') {
    return { kind: 'album', key: state.cardOwner };
  }
  if (state.view === 'people') {
    return { kind: 'person', key: state.cardOwner };
  }
  if (state.view === 'category' && state.cardOwner.startsWith('scene:')) {
    return { kind: 'scene', key: state.cardOwner.slice(6) };
  }
  if (state.view === 'tags') {
    return { kind: 'tag', key: state.cardOwner };
  }
  return null;
}

function showCtxMenu(e, mediaId, coverTarget = null, anchorRect = null, anchorId = '') {
  const m = mediaId ? byId(mediaId) : null;
  if (!m) return;
  if (e && e.preventDefault) e.preventDefault();
  if (e && e.stopPropagation) e.stopPropagation();
  const inTrash = state.view === 'trash' || !!m.trashed;
  const targetIds = (state.selected.size > 1 && state.selected.has(mediaId)) ? [...state.selected] : [mediaId];
  const normalizedCover = typeof coverTarget === 'string'
    ? (coverTarget ? { kind: 'city', key: coverTarget } : null)
    : (coverTarget && coverTarget.kind && coverTarget.key ? coverTarget : null);
  const inLb = $('#lightbox').classList.contains('show');
  const inFolderDetail = !inTrash && !inLb && state.view === 'folder' && !!state.folderAlbumId && targetIds.length >= 1 && targetIds.length <= 4;
  ctxTarget = { mediaId, targetIds, coverTarget: normalizedCover, inTrash };

  const el = $('#ctxMenu'); if (!el) return;
  el.dataset.anchor = anchorId || '';
  const items = [];
  if (inFolderDetail) {
    items.push(`<button data-ctx="setFolderCover">${CTX_ICONS.cover}<span>设置为封面</span></button>`);
    items.push('<div class="ctx-sep"></div>');
  } else if (normalizedCover && !inTrash) {
    items.push(`<button data-ctx="setCover">${CTX_ICONS.cover}<span>设置为封面</span></button>`);
    items.push('<div class="ctx-sep"></div>');
  }
  if (!inTrash) {
    items.push(`<button data-ctx="album">${CTX_ICONS.album}<span>添加到相册</span></button>`);
    items.push(`<button data-ctx="person">${CTX_ICONS.person}<span>添加到人物</span></button>`);
    items.push(`<button data-ctx="tag">${CTX_ICONS.tag}<span>添加到标签</span></button>`);
    if (inLb && isVideoItem(m)) {
      if (isMobileWeb() && api.videoTranscodeUrl) {
        const curQ = (state.lightbox && state.lightbox._videoQuality) || resolveEffectiveVideoQuality(m, getPreferredMobileVideoQuality());
        const qLbl = videoQualityLabel(curQ);
        items.push(`<button data-ctx="videoQuality">${CTX_ICONS.quality}<span>视频分辨率</span><em class="ctx-badge">${esc(qLbl)}</em></button>`);
      }
      items.push(`<button data-ctx="setVideoCover">${CTX_ICONS.videoCover}<span>设置视频封面</span></button>`);
    }
    items.push(`<button data-ctx="slideshow">${CTX_ICONS.slideshow}<span>播放幻灯片</span></button>`);
    items.push('<div class="ctx-sep"></div>');
    items.push(`<button data-ctx="info">${CTX_ICONS.info}<span>详情</span></button>`);
    items.push(`<button data-ctx="editDate">${CTX_ICONS.editDate}<span>调整拍摄时间</span></button>`);
    items.push(`<button data-ctx="editLocation">${CTX_ICONS.editLocation}<span>调整位置</span></button>`);
    items.push('<div class="ctx-sep"></div>');
    items.push(`<button data-ctx="delete" class="danger">${CTX_ICONS.del}<span>删除</span></button>`);
  } else {
    items.push(`<button data-ctx="info">${CTX_ICONS.info}<span>详情</span></button>`);
    items.push('<div class="ctx-sep"></div>');
    items.push(`<button data-ctx="restore">${CTX_ICONS.restore}<span>还原到相册</span></button>`);
    items.push(`<button data-ctx="deleteForever" class="danger">${CTX_ICONS.del}<span>永久删除</span></button>`);
  }
  el.innerHTML = items.join('');
  el.classList.add('show');

  // 若指定了锚点矩形（如灯箱右上角「更多」按钮），则贴右上角正下方对齐弹出；否则在光标右侧防裁切弹出
  const w = el.offsetWidth, h = el.offsetHeight;
  let left, top;
  if (anchorRect) {
    left = Math.max(6, Math.min(window.innerWidth - w - 8, anchorRect.right - w));
    top = Math.min(window.innerHeight - h - 8, anchorRect.bottom + 6);
  } else {
    left = e.clientX + 4;
    top = e.clientY + 2;
    if (left + w + 8 > window.innerWidth) left = Math.max(6, e.clientX - w - 4);
    if (top + h + 8 > window.innerHeight) top = Math.max(6, window.innerHeight - h - 8);
  }
  el.style.left = left + 'px';
  el.style.top = top + 'px';
}

function toDatetimeLocalValue(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (isNaN(d.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function showEditDateModal(ids, primaryId) {
  const m = byId(primaryId) || byId(ids[0]);
  if (!m) return;
  const initVal = toDatetimeLocalValue(m.date);
  const sub = ids.length > 1
    ? `将为已选中的 ${ids.length} 项统一设置拍摄时间`
    : `当前文件：${esc(m.name || '')}`;
  showModal('调整拍摄时间',
    `<div style="font-size:12px;color:var(--text-3);margin-bottom:12px">${sub}</div>
     <label>拍摄日期与时间</label>
     <input type="datetime-local" id="editDateInput" step="1" value="${esc(initVal)}">`,
    async () => {
      const raw = ($('#editDateInput').value || '').trim();
      if (!raw) { toast('请选择拍摄时间'); return false; }
      const d = new Date(raw);
      if (isNaN(d.getTime())) { toast('时间格式无效'); return false; }
      const iso = d.toISOString();
      for (const id of ids) await api.mediaUpdate(id, { date: iso });
      toast('拍摄时间已更新');
      await loadAll($('#lightbox').classList.contains('show'));
      if ($('#lightbox').classList.contains('show') && state.infoOpen) renderLbInfo();
    }, '保存');
}

let _locPickerInstance = null, _locPickerProvider = null, _locPickerCleanup = null;
function destroyLocPickerMap() {
  if (_locPickerCleanup) { try { _locPickerCleanup(); } catch (e) {} _locPickerCleanup = null; }
  if (_locPickerInstance && _locPickerProvider !== 'baidu') { try { _locPickerInstance.destroy(); } catch (e) {} }
  _locPickerInstance = null; _locPickerProvider = null;
}

const DT_ICONS = {
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/></svg>',
  time: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  camera: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 01-2 2H3a2 2 0 01-2-2V8a2 2 0 012-2h4l2-3h6l2 3h4a2 2 0 012 2z"/><circle cx="12" cy="13" r="4"/></svg>',
  person: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-3.5 3.6-6 8-6s8 2.5 8 6"/></svg>',
  tag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82z"/><circle cx="7" cy="7" r="1.2" fill="currentColor" stroke="none"/></svg>',
  scene: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/></svg>',
  star: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
  loc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-6.5-5.5-6.5-11a6.5 6.5 0 1113 0c0 5.5-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/></svg>'
};

const _geoLocNameCache = new Map();
async function resolveGeoDisplayName(lat, lon, mediaId = null) {
  const la = Number(lat), lo = Number(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return '';
  const key = `${la.toFixed(4)},${lo.toFixed(4)}`;
  if (_geoLocNameCache.has(key)) return _geoLocNameCache.get(key);
  try {
    if (api.geoResolve) {
      const r = await api.geoResolve(la, lo);
      const label = (r && r.ok && r.data && r.data.label) ? r.data.label : '';
      if (label) {
        if (r.data.exact) _geoLocNameCache.set(key, label);
        return label;
      }
    }
  } catch (e) {}
  if (mediaId && _placesData && Array.isArray(_placesData.groups)) {
    const hit = _placesData.groups.find(g => Array.isArray(g.ids) && g.ids.includes(mediaId));
    if (hit) {
      return (hit.province && hit.province !== hit.name.replace(/市$/, '')) ? `${hit.province} · ${hit.name}` : hit.name;
    }
  }
  return '';
}

function renderPhotoDetailCard(container, m, mapHostId, onRated, onJumpClose) {
  if (!container || !m) return;
  destroyInfoMap();
  const isVideo = isVideoItem(m);
  const metaParts = [];
  if (m.width && m.height) metaParts.push(`${m.width} × ${m.height}`);
  if (m.size) metaParts.push(fmtSize(m.size));
  if (m.ext) metaParts.push(String(m.ext).replace(/^\./, '').toUpperCase());

  const d = m.date ? new Date(m.date) : null;
  const validDate = d && !isNaN(d.getTime());
  const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const pad = n => String(n).padStart(2, '0');
  const dateTitle = validDate ? `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日` : '未知时间';
  const dateSub = validDate ? `${WEEK[d.getDay()]} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` : '—';

  const personIds = [];
  if (m.person) personIds.push(m.person);
  if (Array.isArray(m.aiPeople)) for (const pid of m.aiPeople) if (!personIds.includes(pid)) personIds.push(pid);
  if (m.aiPerson && !personIds.includes(m.aiPerson)) personIds.push(m.aiPerson);
  const matchedPeople = personIds.map(pid => state.people.find(p => p.id === pid)).filter(Boolean);
  const matchedTags = (m.tags || []).map(tid => state.tags.find(t => t.id === tid)).filter(Boolean);
  const scenes = Array.isArray(m.aiScenes) ? m.aiScenes.slice(0, 4) : [];
  const hasGeo = m.location && typeof m.location.lat === 'number' && typeof m.location.lon === 'number';
  const stars = [1, 2, 3, 4, 5].map(i => `<span class="${i <= (m.rating || 0) ? 'on' : ''}" data-r="${i}">★</span>`).join('');

  const blocks = [];
  // 1) 文件名 + 尺寸/大小/格式 + 路径（点击打开所在文件夹）
  blocks.push(`<div class="dt-item">
    <div class="dt-ic">${DT_ICONS.file}</div>
    <div class="dt-main">
      <div class="dt-title">${esc(m.name || '未命名')}</div>
      ${metaParts.length ? `<div class="dt-sub">${esc(metaParts.join('  ·  '))}</div>` : ''}
      ${m.rel ? `<button type="button" class="dt-link" id="dtOpenFolder" title="在资源管理器中显示">${esc(m.rel)}</button>` : ''}
    </div>
  </div>`);
  // 2) 拍摄时间
  blocks.push(`<div class="dt-item">
    <div class="dt-ic">${DT_ICONS.time}</div>
    <div class="dt-main">
      <div class="dt-title">${esc(dateTitle)}</div>
      <div class="dt-sub">${esc(dateSub)}</div>
    </div>
  </div>`);
  // 3) 相机与 EXIF 拍摄参数
  if (!isVideo || m.camera) {
    blocks.push(`<div class="dt-item">
      <div class="dt-ic">${DT_ICONS.camera}</div>
      <div class="dt-main">
        <div class="dt-title">${esc(m.camera || '拍摄参数')}</div>
        ${!isVideo ? `<div class="dt-sub" data-exif-summary>正在读取拍摄参数…</div>` : ''}
      </div>
    </div>`);
  }
  // 4) 人物
  if (matchedPeople.length) {
    blocks.push(`<div class="dt-item">
      <div class="dt-ic">${DT_ICONS.person}</div>
      <div class="dt-main">
        <div class="dt-title">人物</div>
        <div class="dt-chips">${matchedPeople.map(p => `<span class="dt-chip">${esc(p.name)}${p.aiGenerated ? '（AI）' : ''}</span>`).join('')}</div>
      </div>
    </div>`);
  }
  // 5) 标签
  if (matchedTags.length) {
    blocks.push(`<div class="dt-item">
      <div class="dt-ic">${DT_ICONS.tag}</div>
      <div class="dt-main">
        <div class="dt-title">标签</div>
        <div class="dt-chips">${matchedTags.map(t => `<span class="dt-chip"><i style="background:${t.color}"></i>${esc(t.name)}</span>`).join('')}</div>
      </div>
    </div>`);
  }
  // 6) AI 场景
  if (scenes.length) {
    blocks.push(`<div class="dt-item">
      <div class="dt-ic">${DT_ICONS.scene}</div>
      <div class="dt-main">
        <div class="dt-title">AI 场景</div>
        <div class="dt-chips">${scenes.map(s => `<span class="dt-chip ai">${esc(s)}</span>`).join('')}</div>
      </div>
    </div>`);
  }
  // 7) 评分
  blocks.push(`<div class="dt-item">
    <div class="dt-ic">${DT_ICONS.star}</div>
    <div class="dt-main">
      <div class="dt-title">评分</div>
      <div class="dt-stars">${stars}</div>
    </div>
  </div>`);
  // 8) 位置 + 交互式小地图
  if (hasGeo) {
    let cityText = '';
    if (_placesData && Array.isArray(_placesData.groups)) {
      const hit = _placesData.groups.find(g => Array.isArray(g.ids) && g.ids.includes(m.id));
      if (hit) cityText = (hit.province && hit.province !== hit.name.replace(/市$/, '')) ? `${hit.province} · ${hit.name}` : hit.name;
    }
    const coordText = `${m.location.lat.toFixed(5)}, ${m.location.lon.toFixed(5)}`;
    blocks.push(`<div class="dt-item">
      <div class="dt-ic">${DT_ICONS.loc}</div>
      <div class="dt-main">
        <div class="dt-title">位置</div>
        <div class="dt-sub" data-dt-loc>${esc(cityText ? `${cityText}  ·  ${coordText}` : coordText)}</div>
        <div class="dt-map-wrap"><div class="info-map" id="${mapHostId}"><div class="map-loading">正在加载地图…</div></div></div>
      </div>
    </div>`);
  }

  container.innerHTML = `<div class="dt-list">${blocks.join('')}</div>`;
  const openBtn = $('#dtOpenFolder', container);
  if (openBtn) {
    if (window.__WEB_MODE__) openBtn.style.display = 'none';
    else openBtn.onclick = () => api.showInFolder(m.id);
  }
  $$('.dt-stars span', container).forEach(s => s.onclick = async () => {
    await api.setRating(m.id, +s.dataset.r);
    await loadAll($('#lightbox').classList.contains('show'));
    if (typeof onRated === 'function') onRated();
  });
  if (!isVideo && api.mediaExif) {
    api.mediaExif(m.id).then(r => {
      if (!container.isConnected) return;
      const el = container.querySelector('[data-exif-summary]');
      if (!el) return;
      const dEx = r && r.ok && r.data ? r.data : null;
      const parts = dEx ? [dEx.aperture, dEx.exposure, dEx.focal, dEx.iso ? `ISO ${dEx.iso}` : ''].filter(Boolean) : [];
      el.textContent = parts.length ? parts.join('   ') : '暂无 EXIF 拍摄参数';
    }).catch(() => {});
  }
  if (hasGeo) {
    resolveGeoDisplayName(m.location.lat, m.location.lon, m.id).then(name => {
      if (!container.isConnected || !name) return;
      const el = container.querySelector('[data-dt-loc]');
      if (el) el.textContent = `${name}  ·  ${m.location.lat.toFixed(5)}, ${m.location.lon.toFixed(5)}`;
    }).catch(() => {});
    renderInfoMap(m.location.lat, m.location.lon, mapHostId, onJumpClose);
  }
}

function showPhotoDetailModal(mediaId) {
  const m = byId(mediaId);
  if (!m) return;
  destroyInfoMap();
  const close = showModal('详情', '<div id="detailModalBody"></div>', null, '', {
    modalClass: 'modal-detail',
    hideFoot: true,
    onClose: () => destroyInfoMap()
  });
  const refresh = () => {
    const fresh = byId(mediaId);
    const body = $('#detailModalBody');
    if (fresh && body) renderPhotoDetailCard(body, fresh, 'detailInfoMap', refresh, close);
  };
  refresh();
}

let _locPickerToolsOpen = false;
function initLocPickerMap(initWgsLat, initWgsLon, initZoom, onPickWgs) {
  destroyLocPickerMap();
  const host = document.getElementById('locPickerMap');
  if (!host) return { panToWgs: () => {}, getState: () => ({ lat: initWgsLat, lon: initWgsLon, zoom: initZoom }) };
  const p = curProvider(), style = curStyle(), key = providerKey(p);
  let curLat = initWgsLat, curLon = initWgsLon, curZoom = initZoom;
  let syncingFromInput = false;
  let panToWgs = () => {};

  const wrap = host.closest('.loc-picker-wrap');
  const mountTools = () => {
    if (!wrap) return;
    $$('#locPickerCtrlToggle,#locPickerCtrlPanel', wrap).forEach(el => el.remove());
    const gear = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.34 1.88l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.7 1.7 0 00-1.88-.34 1.7 1.7 0 00-1.03 1.56V21a2 2 0 11-4 0v-.09A1.7 1.7 0 008.9 19.4a1.7 1.7 0 00-1.88.34l-.06-.06a2 2 0 11-2.83-2.83l.06-.06A1.7 1.7 0 004.6 15a1.7 1.7 0 00-1.56-1.03H3a2 2 0 110-4h.09A1.7 1.7 0 004.6 8.9a1.7 1.7 0 00-.34-1.88l-.06-.06a2 2 0 112.83-2.83l.06.06A1.7 1.7 0 009 4.6a1.7 1.7 0 001.03-1.56V3a2 2 0 114 0v.09A1.7 1.7 0 0015.1 4.6a1.7 1.7 0 001.88-.34l.06-.06a2 2 0 112.83 2.83l-.06.06A1.7 1.7 0 0019.4 9v.09A1.7 1.7 0 0020.96 10H21a2 2 0 110 4h-.09a1.7 1.7 0 00-1.51 1z"/></svg>';
    const toolsHTML = `<button type="button" class="map-ctrl-toggle ${_locPickerToolsOpen ? 'on' : ''}" id="locPickerCtrlToggle" title="切换地图（服务商 / 样式）" aria-label="切换地图">${gear}</button>
      <div class="online-map-tools ${_locPickerToolsOpen ? 'open' : ''}" id="locPickerCtrlPanel">
        <div class="omt-row"><span>服务商</span>${Object.keys(MAP_PROVIDERS).map(k =>
          `<button type="button" data-lp-provider="${k}" class="${k === p ? 'on' : ''}">${MAP_PROVIDERS[k].name.replace('地图','')}</button>`).join('')}</div>
        <div class="omt-row"><span>样式</span>${Object.keys(MAP_STYLES).map(k =>
          `<button type="button" data-lp-style="${k}" class="${k === style ? 'on' : ''}">${MAP_STYLES[k]}</button>`).join('')}</div>
      </div>`;
    wrap.insertAdjacentHTML('beforeend', toolsHTML);
    const tBtn = $('#locPickerCtrlToggle', wrap);
    const tPanel = $('#locPickerCtrlPanel', wrap);
    if (tBtn) tBtn.onclick = ev => {
      ev.stopPropagation();
      _locPickerToolsOpen = !_locPickerToolsOpen;
      if (tPanel) tPanel.classList.toggle('open', _locPickerToolsOpen);
      tBtn.classList.toggle('on', _locPickerToolsOpen);
    };
    $$('[data-lp-provider]', wrap).forEach(b => b.onclick = async ev => {
      ev.stopPropagation();
      const np = b.dataset.lpProvider;
      if (!providerKey(np)) { toast(`请先在设置中填写${MAP_PROVIDERS[np].name} Key`); return; }
      await api.settingsSet({ mapProvider: np }); state.settings.mapProvider = np;
      const next = initLocPickerMap(curLat, curLon, curZoom, onPickWgs);
      if (wrap._onPickerRebuild) wrap._onPickerRebuild(next);
    });
    $$('[data-lp-style]', wrap).forEach(b => b.onclick = async ev => {
      ev.stopPropagation();
      const ns = b.dataset.lpStyle;
      await api.settingsSet({ mapStyle: ns }); state.settings.mapStyle = ns;
      const next = initLocPickerMap(curLat, curLon, curZoom, onPickWgs);
      if (wrap._onPickerRebuild) wrap._onPickerRebuild(next);
    });
  };
  mountTools();

  if (!key) {
    host.innerHTML = `<div class="map-fallback" style="height:100%;display:flex;align-items:center;justify-content:center;padding:16px;font-size:12px;color:#98a2b3;text-align:center">未配置 ${esc(MAP_PROVIDERS[p].name)} Key，请先在设置中填写 Key 或切换其他已配置地图</div>`;
    return { panToWgs: () => {}, getState: () => ({ lat: curLat, lon: curLon, zoom: curZoom }) };
  }
  const [pLat, pLon] = toProvider(initWgsLat, initWgsLon, p);

  loadMapSdk(p, key).then(ok => {
    const h = document.getElementById('locPickerMap');
    if (!ok || !h) return;
    h.innerHTML = '';
    try {
      const emitCenter = (cLat, cLon, z) => {
        if (typeof z === 'number' && Number.isFinite(z)) curZoom = z;
        if (syncingFromInput) return;
        const [wLat, wLon] = fromProvider(cLat, cLon, p);
        if (Number.isFinite(wLat) && Number.isFinite(wLon)) {
          curLat = wLat; curLon = wLon;
          onPickWgs(wLat, wLon);
        }
      };
      const isDark = isDarkThemeActive();
      if (p === 'tencent') {
        const tOpts = {
          center: new TMap.LatLng(pLat, pLon), zoom: initZoom, rotation: 0, pitch: 0,
          baseMap: tencentBaseMap(style),
          showControl: false
        };
        if (isDark && style !== 'satellite') tOpts.mapStyleId = 'DARK';
        const map = new TMap.Map(h, tOpts);
        const onMove = () => { const c = map.getCenter(); if (c) emitCenter(c.getLat(), c.getLng(), map.getZoom()); };
        map.on('center_changed', onMove);
        map.on('panend', onMove);
        map.on('moveend', onMove);
        map.on('zoomend', () => { curZoom = map.getZoom(); });
        map.on('click', ev => { if (ev && ev.latLng) { map.setCenter(ev.latLng); emitCenter(ev.latLng.getLat(), ev.latLng.getLng(), map.getZoom()); } });
        panToWgs = (wLat, wLon, zoom) => {
          const [tl, tlo] = toProvider(wLat, wLon, 'tencent');
          curLat = wLat; curLon = wLon;
          syncingFromInput = true;
          try {
            map.setCenter(new TMap.LatLng(tl, tlo));
            if (typeof zoom === 'number') { map.setZoom(zoom); curZoom = zoom; }
          } catch (e) {}
          setTimeout(() => { syncingFromInput = false; }, 140);
        };
        _locPickerInstance = map;
      } else if (p === 'amap') {
        const opts = { center: [pLon, pLat], zoom: initZoom, viewMode: '2D' };
        if (style === 'satellite') opts.layers = [new AMap.TileLayer.Satellite(), new AMap.TileLayer.RoadNet()];
        else opts.mapStyle = isDark ? 'amap://styles/dark' : 'amap://styles/normal';
        const map = new AMap.Map(h, opts);
        if (style === 'bus') { try { map.add(new AMap.TileLayer.Traffic({ autoRefresh: false })); } catch (e) {} }
        const onMove = () => { const c = map.getCenter(); if (c) emitCenter(c.getLat(), c.getLng(), map.getZoom()); };
        map.on('mapmove', onMove);
        map.on('moveend', onMove);
        map.on('zoomend', () => { curZoom = map.getZoom(); });
        map.on('click', ev => { if (ev && ev.lnglat) { map.setCenter([ev.lnglat.getLng(), ev.lnglat.getLat()]); emitCenter(ev.lnglat.getLat(), ev.lnglat.getLng(), map.getZoom()); } });
        panToWgs = (wLat, wLon, zoom) => {
          const [al, alo] = toProvider(wLat, wLon, 'amap');
          curLat = wLat; curLon = wLon;
          syncingFromInput = true;
          try {
            if (typeof zoom === 'number') { map.setZoomAndCenter(zoom, [alo, al]); curZoom = zoom; }
            else map.setCenter([alo, al]);
          } catch (e) {}
          setTimeout(() => { syncingFromInput = false; }, 140);
        };
        _locPickerInstance = map;
      } else {
        const map = new BMap.Map(h, { enableMapClick: false });
        map.centerAndZoom(new BMap.Point(pLon, pLat), initZoom);
        map.enableScrollWheelZoom(true);
        map.setMapType(style === 'satellite' ? BMAP_SATELLITE_MAP : BMAP_NORMAL_MAP);
        applyProviderMapTheme('baidu', map, style, isDark);
        if (style === 'bus') { try { map.addTileLayer(new BMap.TrafficLayer()); } catch (e) {} }
        const onMove = () => { const c = map.getCenter(); if (c) emitCenter(c.lat, c.lng, map.getZoom()); };
        map.addEventListener('moving', onMove);
        map.addEventListener('moveend', onMove);
        map.addEventListener('dragend', onMove);
        map.addEventListener('zoomend', () => { curZoom = map.getZoom(); });
        map.addEventListener('click', ev => { if (ev && ev.point) { map.panTo(ev.point); emitCenter(ev.point.lat, ev.point.lng, map.getZoom()); } });
        panToWgs = (wLat, wLon, zoom) => {
          const [bl, blo] = toProvider(wLat, wLon, 'baidu');
          curLat = wLat; curLon = wLon;
          syncingFromInput = true;
          try {
            if (typeof zoom === 'number') { map.centerAndZoom(new BMap.Point(blo, bl), zoom); curZoom = zoom; }
            else map.panTo(new BMap.Point(blo, bl));
          } catch (e) {}
          setTimeout(() => { syncingFromInput = false; }, 140);
        };
        _locPickerInstance = map;
      }
      _locPickerProvider = p;
      setTimeout(() => {
        try {
          if (_locPickerInstance && _locPickerProvider === 'baidu' && _locPickerInstance.checkResize) _locPickerInstance.checkResize();
          else if (_locPickerInstance && _locPickerInstance.resize) _locPickerInstance.resize();
        } catch (e) {}
      }, 180);
    } catch (e) {
      h.innerHTML = '<div class="map-fallback" style="height:100%;display:flex;align-items:center;justify-content:center;padding:16px;font-size:12px;color:#98a2b3">地图加载失败，请直接输入下方经纬度</div>';
    }
  }).catch(() => {
    const h = document.getElementById('locPickerMap');
    if (h) h.innerHTML = '<div class="map-fallback" style="height:100%;display:flex;align-items:center;justify-content:center;padding:16px;font-size:12px;color:#98a2b3">地图加载失败，请直接输入下方经纬度</div>';
  });

  return {
    panToWgs: (la, lo, z) => panToWgs(la, lo, z),
    getState: () => ({ lat: curLat, lon: curLon, zoom: curZoom })
  };
}

/** 获取当前设备所在经纬度（WGS-84）：先尝试浏览器定位，不可用时自动回退公开 IP 定位。 */
async function resolveCurrentGeoWgs() {
  if (navigator.geolocation) {
    try {
      const pos = await new Promise((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: false, timeout: 3500, maximumAge: 60000 });
      });
      if (pos && pos.coords && Number.isFinite(pos.coords.latitude) && Number.isFinite(pos.coords.longitude)) {
        return { lat: pos.coords.latitude, lon: pos.coords.longitude, zoom: 15 };
      }
    } catch (e) {}
  }
  const endpoints = [
    { url: 'https://ipwho.is/', parse: d => (d && d.success !== false && Number.isFinite(+d.latitude) && Number.isFinite(+d.longitude)) ? { lat: +d.latitude, lon: +d.longitude, zoom: 12 } : null },
    { url: 'https://api.ip.sb/geoip', parse: d => (d && Number.isFinite(+d.latitude) && Number.isFinite(+d.longitude)) ? { lat: +d.latitude, lon: +d.longitude, zoom: 12 } : null }
  ];
  for (const ep of endpoints) {
    try {
      const ctrl = new AbortController();
      const tm = setTimeout(() => ctrl.abort(), 4000);
      const resp = await fetch(ep.url, { signal: ctrl.signal });
      clearTimeout(tm);
      if (!resp.ok) continue;
      const res = ep.parse(await resp.json());
      if (res) return res;
    } catch (e) {}
  }
  return null;
}

function showEditLocationModal(ids, primaryId) {
  const m = byId(primaryId) || byId(ids[0]);
  if (!m) return;
  const hasLoc = m.location && typeof m.location.lat === 'number' && typeof m.location.lon === 'number';
  const initLat = hasLoc ? m.location.lat.toFixed(6) : '';
  const initLon = hasLoc ? m.location.lon.toFixed(6) : '';
  const fallbackView = state.settings.mapView;
  const mapLat = hasLoc ? m.location.lat : (fallbackView && typeof fallbackView.lat === 'number' ? fallbackView.lat : 35.5);
  const mapLon = hasLoc ? m.location.lon : (fallbackView && typeof fallbackView.lon === 'number' ? fallbackView.lon : 104.0);
  const mapZoom = hasLoc ? 14 : (fallbackView && fallbackView.zoom ? Math.min(12, fallbackView.zoom) : 5);
  const sub = ids.length > 1
    ? `将为已选中的 ${ids.length} 项统一设置拍摄位置`
    : `当前文件：${esc(m.name || '')}`;
  const pinSvg = '<svg width="30" height="38" viewBox="0 0 34 42"><path d="M17 1C8.7 1 2 7.7 2 16c0 10.5 15 25 15 25s15-14.5 15-25C32 7.7 25.3 1 17 1z" fill="#e53935" stroke="#fff" stroke-width="2.5"/><circle cx="17" cy="16" r="5.5" fill="#fff"/></svg>';
  const locateSvg = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="6.2"/><circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/></svg>';
  _locPickerToolsOpen = false;
  const close = showModal('调整位置',
    `<div class="loc-clear-row"><span>${sub}</span>${hasLoc ? '<button type="button" class="loc-clear-btn" id="clearLocBtn">清除位置</button>' : ''}</div>
     <div class="loc-picker-wrap">
       <div class="loc-picker-map" id="locPickerMap"><div class="map-loading">正在加载地图…</div></div>
       <div class="loc-picker-pin" aria-hidden="true">${pinSvg}</div>
       <button type="button" class="loc-locate-btn" id="locLocateBtn" title="定位到当前位置" aria-label="定位到当前位置">${locateSvg}</button>
       <div class="loc-picker-tip">拖动或点击地图选点，滚轮可缩放</div>
     </div>
     <div class="loc-row">
       <div><label>纬度（Lat）</label><input type="number" id="locLatInput" step="any" placeholder="-90 ~ 90" value="${esc(initLat)}"></div>
       <div><label>经度（Lon）</label><input type="number" id="locLonInput" step="any" placeholder="-180 ~ 180" value="${esc(initLon)}"></div>
     </div>`,
    async () => {
      const latStr = ($('#locLatInput').value || '').trim();
      const lonStr = ($('#locLonInput').value || '').trim();
      if (!latStr && !lonStr) {
        for (const id of ids) await api.mediaUpdate(id, { location: null });
        _placesData = null; _footprintData = null;
        toast('已清除位置信息');
        await loadAll($('#lightbox').classList.contains('show'));
        if ($('#lightbox').classList.contains('show') && state.infoOpen) renderLbInfo();
        return;
      }
      const lat = Number(latStr), lon = Number(lonStr);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
        toast('请输入有效的经纬度（纬度 -90~90，经度 -180~180）');
        return false;
      }
      for (const id of ids) await api.mediaUpdate(id, { location: { lat, lon } });
      _placesData = null; _footprintData = null;
      toast('位置已更新');
      await loadAll($('#lightbox').classList.contains('show'));
      if ($('#lightbox').classList.contains('show') && state.infoOpen) renderLbInfo();
    }, '保存', {
      modalClass: 'modal-wide',
      onClose: () => { _locPickerToolsOpen = false; destroyLocPickerMap(); }
    });

  const clearBtn = $('#clearLocBtn');
  if (clearBtn) {
    clearBtn.onclick = async () => {
      const msg = ids.length > 1 ? `确定清除已选中的 ${ids.length} 项位置信息吗？` : '确定清除该照片/视频的位置信息吗？';
      if (!confirm(msg)) return;
      for (const id of ids) await api.mediaUpdate(id, { location: null });
      _placesData = null; _footprintData = null;
      close();
      toast('已清除位置信息');
      await loadAll($('#lightbox').classList.contains('show'));
      if ($('#lightbox').classList.contains('show') && state.infoOpen) renderLbInfo();
    };
  }

  const latEl = $('#locLatInput'), lonEl = $('#locLonInput');
  const wrapEl = $('.loc-picker-wrap');
  let picker = initLocPickerMap(mapLat, mapLon, mapZoom, (wLat, wLon) => {
    if (latEl) latEl.value = wLat.toFixed(6);
    if (lonEl) lonEl.value = wLon.toFixed(6);
  });
  if (wrapEl) wrapEl._onPickerRebuild = nextPicker => { picker = nextPicker; };

  const locateBtn = $('#locLocateBtn');
  if (locateBtn) {
    locateBtn.onclick = async ev => {
      ev.stopPropagation();
      if (locateBtn.classList.contains('locating')) return;
      locateBtn.classList.add('locating');
      try {
        const cur = await resolveCurrentGeoWgs();
        if (!locateBtn.isConnected) return;
        if (cur) {
          picker.panToWgs(cur.lat, cur.lon, cur.zoom);
          if (latEl) latEl.value = cur.lat.toFixed(6);
          if (lonEl) lonEl.value = cur.lon.toFixed(6);
          toast('已定位到当前位置');
        } else if (hasLoc) {
          picker.panToWgs(m.location.lat, m.location.lon, 14);
          if (latEl) latEl.value = m.location.lat.toFixed(6);
          if (lonEl) lonEl.value = m.location.lon.toFixed(6);
          toast('无法获取当前位置，已回到照片原位置');
        } else {
          toast('无法获取当前位置，请检查网络或手动拖动选点');
        }
      } finally {
        if (locateBtn.isConnected) locateBtn.classList.remove('locating');
      }
    };
  }

  const syncMapFromInputs = () => {
    const la = Number((latEl && latEl.value || '').trim());
    const lo = Number((lonEl && lonEl.value || '').trim());
    if (Number.isFinite(la) && Number.isFinite(lo) && la >= -90 && la <= 90 && lo >= -180 && lo <= 180) {
      picker.panToWgs(la, lo);
    }
  };
  if (latEl) latEl.addEventListener('change', syncMapFromInputs);
  if (lonEl) lonEl.addEventListener('change', syncMapFromInputs);
}

async function handleCtxAction(act, target) {
  if (!act || !target) return;
  if (target.kind === 'album') {
    const a = state.albums.find(x => x.id === target.albumId);
    if (!a) return;
    if (act === 'albumMulti') {
      enterCollectionMulti('album', a.id);
    } else if (act === 'albumRename') {
      showPrompt('重命名相册', '相册名称', a.name, async name => {
        if (name && name.trim()) { await api.albumRename(a.id, name.trim()); toast('相册已重命名'); loadAll(); }
      });
    } else if (act === 'albumDelete') {
      showModal('删除相册',
        `<p style="font-size:13px;line-height:1.7;color:var(--text-2)">确定删除相册「${esc(a.name)}」吗？</p>
         <p style="font-size:12px;color:var(--text-3);margin-top:6px">仅删除相册映射关系，不会删除磁盘上的原始照片或视频文件。</p>`,
        async () => {
          await api.albumDelete(a.id);
          state.selectedCols.delete(a.id);
          toast('相册已删除');
          loadAll();
        }, '删除');
    }
    return;
  }
  if (target.kind === 'tag') {
    const t = state.tags.find(x => x.id === target.tagId);
    if (!t) return;
    if (act === 'tagMulti') {
      enterCollectionMulti('tag', t.id);
    } else if (act === 'tagRename') {
      showPrompt('重命名标签', '标签名称', t.name, async name => {
        const n = (name || '').trim();
        if (!n) return;
        const r = await api.tagRename(t.id, n);
        if (r && r.ok) { toast('标签已重命名'); loadAll(); }
        else toast((r && r.error) || '重命名标签失败');
      });
    } else if (act === 'tagDelete') {
      showModal('删除标签',
        `<p style="font-size:13px;line-height:1.7;color:var(--text-2)">确定删除标签「${esc(t.name)}」吗？</p>
         <p style="font-size:12px;color:var(--text-3);margin-top:6px">仅删除标签映射关系，不会删除磁盘上的原始照片或视频文件。</p>`,
        async () => {
          await api.tagDelete(t.id);
          state.selectedCols.delete(t.id);
          toast('标签已删除');
          loadAll();
        }, '删除');
    }
    return;
  }
  if (target.kind === 'folder') {
    if (act === 'folderMulti') enterCollectionMulti('folder', target.folderAlbumId);
    return;
  }
  if (target.kind === 'city') {
    if (act === 'cityMulti') enterCollectionMulti('city', target.cityKey);
    return;
  }
  if (target.kind === 'scene') {
    if (act === 'sceneMulti' && target.sceneLabel) {
      state.sceneSelecting = true;
      state.selectedScenes.add(target.sceneLabel);
      syncSceneMultiBar();
      renderCategoryView();
    }
    return;
  }
  if (target.kind === 'person') {
    const p = state.people.find(x => x.id === target.personId);
    if (!p) return;
    if (act === 'personMulti') {
      state.personSelecting = true;
      state.selectedPeople.add(p.id);
      syncPersonMultiBar();
      renderPeopleView();
    } else if (act === 'personRename') {
      showPrompt('重命名人物', '姓名', p.name, async n => {
        if (n && n.trim()) { await api.personRename(p.id, n.trim()); toast('人物已重命名'); loadAll(); }
      });
    } else if (act === 'personToggleHide') {
      const wasHidden = !!p.hidden;
      await api.personToggleHidden(p.id);
      toast(wasHidden ? `已显示「${p.name}」` : `已隐藏「${p.name}」`);
      loadAll();
    } else if (act === 'personDelete') {
      if (!confirm(`确定删除人物「${p.name}」吗？仅删除人物映射关系，不会删除磁盘上的原始照片/视频文件。`)) return;
      await api.personDelete(p.id);
      state.selectedPeople.delete(p.id);
      toast('人物已删除');
      loadAll();
    }
    return;
  }
  const { mediaId, targetIds, coverTarget } = target;
  const inLb = $('#lightbox').classList.contains('show');
  if (act === 'setFolderCover') {
    await setFolderCovers(state.folderAlbumId, targetIds);
  } else if (act === 'setCover') {
    await setItemCover(coverTarget, mediaId);
  } else if (act === 'album') {
    showAddToAlbum(targetIds);
  } else if (act === 'person') {
    showAddToPerson(targetIds);
  } else if (act === 'tag') {
    showTagPicker(targetIds);
  } else if (act === 'videoQuality') {
    openVideoQualityPicker(mediaId);
  } else if (act === 'setVideoCover') {
    openVideoCoverPickerModal(mediaId);
  } else if (act === 'slideshow') {
    if (!inLb) {
      const list = currentPhotos();
      const idx = list.findIndex(m => m.id === mediaId);
      if (idx >= 0) openLightbox(list.map(m => m.id), idx);
    }
    if ($('#lightbox').classList.contains('show') && !state.slideshow) startSlideshow();
  } else if (act === 'info') {
    if (inLb) {
      state.infoOpen = true;
      $('#lbInfoPanel').classList.add('show');
      renderLbInfo();
    } else {
      // 当前页面直接弹出居中详情卡片，不跳转进灯箱大图页
      showPhotoDetailModal(mediaId);
    }
  } else if (act === 'editDate') {
    showEditDateModal(targetIds, mediaId);
  } else if (act === 'editLocation') {
    showEditLocationModal(targetIds, mediaId);
  } else if (act === 'delete') {
    await api.trash(targetIds, true);
    toast(targetIds.length > 1 ? `已将 ${targetIds.length} 项移至回收站` : '已移至回收站');
    if (inLb) closeLightbox();
    resetSelection();
    loadAll();
  } else if (act === 'restore') {
    await api.trash(targetIds, false);
    toast('已还原到相册');
    if (inLb) closeLightbox();
    resetSelection();
    loadAll();
  } else if (act === 'deleteForever') {
    const r = await api.deleteForever(targetIds);
    if (r && r.ok && r.data !== false) {
      toast('已永久删除');
      if (inLb) closeLightbox();
      resetSelection();
      loadAll();
    }
  }
}

async function setFolderCovers(folderAlbumId, selectedIds) {
  if (!folderAlbumId || !Array.isArray(selectedIds) || !selectedIds.length) return;
  if (selectedIds.length > 4) { toast('最多选择 4 张照片或视频作为文件夹封面'); return; }
  const r = await api.folderSetCovers(folderAlbumId, selectedIds);
  if (r && r.ok && r.data) {
    const idx = state.albums.findIndex(a => a.id === folderAlbumId);
    if (idx >= 0) state.albums[idx] = r.data;
    toast('已更新文件夹封面');
    resetSelection();
    $$('.photo.selected', $viewRoot).forEach(el => el.classList.remove('selected'));
  } else {
    toast((r && r.error) || '设置文件夹封面失败');
  }
}

async function downloadMediaItems(payload, descLabel = '') {
  try {
    const r = await api.downloadMedia(payload);
    if (!r || !r.ok) {
      toast((r && r.error) || '下载失败');
      return false;
    }
    if (r.data && r.data.canceled) return false;
    const copied = (r.data && r.data.copied) || 0;
    const targetDir = (r.data && r.data.targetDir) || '';
    const prefix = descLabel ? `${descLabel}（共 ${copied} 个文件）` : `${copied} 个文件`;
    toast(`已下载 ${prefix}到「${targetDir}」`);
    return true;
  } catch (e) {
    toast('下载失败：' + ((e && e.message) || e));
    return false;
  }
}

function fmtSecClock(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return `${String(m).padStart(2, '0')}:${r.toFixed(1).padStart(4, '0')}`;
}

function openVideoCoverPickerModal(mediaId) {
  const m = byId(mediaId);
  if (!m || !isVideoItem(m)) return;
  const lbVid = $('#lbNativeVideo');
  const startTime = (lbVid && Number.isFinite(lbVid.currentTime) && lbVid.currentTime > 0) ? lbVid.currentTime : 0.5;
  const bodyHTML = `
    <div class="vc-stage">
      <video id="vcVideo" src="${fileUrl(m.path, true)}" muted playsinline preload="auto" crossorigin="anonymous"></video>
    </div>
    <div class="vc-controls">
      <button type="button" class="vc-btn" id="vcPlayBtn">播放</button>
      <button type="button" class="vc-btn" id="vcStepBack">-0.5s</button>
      <input type="range" class="vc-range" id="vcRange" min="0" max="10" step="0.05" value="0">
      <button type="button" class="vc-btn" id="vcStepFwd">+0.5s</button>
      <span class="vc-time" id="vcTime">00:00.0 / 00:00.0</span>
    </div>`;

  let cleanupFns = [];
  showModal('设置视频封面', bodyHTML, async () => {
    const vid = $('#vcVideo');
    if (!vid || !vid.videoWidth || !vid.videoHeight) {
      toast('视频画面尚未就绪，请稍候再试');
      return false;
    }
    try { vid.pause(); } catch (e) {}
    const vw = vid.videoWidth, vh = vid.videoHeight;
    const scale = Math.min(1, 960 / Math.max(vw, vh));
    const cw = Math.max(2, Math.round(vw * scale));
    const ch = Math.max(2, Math.round(vh * scale));
    const cvs = document.createElement('canvas');
    cvs.width = cw;
    cvs.height = ch;
    const ctx = cvs.getContext('2d', { colorSpace: 'srgb' });
    ctx.drawImage(vid, 0, 0, cw, ch);
    const dataUrl = cvs.toDataURL('image/jpeg', 0.9);
    const r = await api.setVideoCover(m.id, dataUrl);
    if (!r || !r.ok) {
      toast((r && r.error) || '设置视频封面失败');
      return false;
    }
    m.customVideoCover = true;
    previewReady.delete(m.id);
    const v = $('#lbNativeVideo');
    if (v && lbCurrent() && lbCurrent().id === m.id) {
      v.poster = thumbUrl(m.id) + '?v=' + Date.now();
    }
    toast('已将当前画面设为视频封面');
  }, '设为视频封面', {
    modalClass: 'modal-wide',
    onClose: () => {
      for (const fn of cleanupFns) { try { fn(); } catch (e) {} }
      cleanupFns = [];
    }
  });

  const vid = $('#vcVideo');
  const range = $('#vcRange');
  const timeEl = $('#vcTime');
  const playBtn = $('#vcPlayBtn');
  const backBtn = $('#vcStepBack');
  const fwdBtn = $('#vcStepFwd');
  if (!vid) return;

  const syncUi = () => {
    const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 0;
    const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
    if (range) {
      if (dur > 0) range.max = String(dur);
      range.value = String(cur);
    }
    if (timeEl) timeEl.textContent = `${fmtSecClock(cur)} / ${fmtSecClock(dur)}`;
    if (playBtn) playBtn.textContent = vid.paused ? '播放' : '暂停';
  };
  vid.addEventListener('loadedmetadata', () => {
    const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 0;
    const t = dur > 0 ? Math.min(Math.max(0, startTime), Math.max(0, dur - 0.05)) : 0;
    if (range && dur > 0) range.max = String(dur);
    try { vid.currentTime = t; } catch (e) {}
    syncUi();
  }, { once: true });
  vid.addEventListener('timeupdate', syncUi);
  vid.addEventListener('seeked', syncUi);
  vid.addEventListener('play', syncUi);
  vid.addEventListener('pause', syncUi);
  if (playBtn) playBtn.onclick = () => { if (vid.paused) vid.play().catch(() => {}); else vid.pause(); };
  const seekBy = delta => {
    vid.pause();
    const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 0;
    const next = Math.max(0, dur > 0 ? Math.min(dur - 0.02, (vid.currentTime || 0) + delta) : (vid.currentTime || 0) + delta);
    vid.currentTime = next;
    syncUi();
  };
  if (backBtn) backBtn.onclick = () => seekBy(-0.5);
  if (fwdBtn) fwdBtn.onclick = () => seekBy(0.5);
  if (range) range.oninput = e => { vid.pause(); vid.currentTime = Number(e.target.value) || 0; syncUi(); };
  cleanupFns.push(() => {
    try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch (e) {}
  });
}

async function setItemCover(coverTarget, mediaId) {
  if (!coverTarget || !coverTarget.kind || !coverTarget.key || !mediaId) return;
  let r = null;
  if (coverTarget.kind === 'city') {
    r = await api.geoSetCityCover(coverTarget.key, mediaId);
    if (r && r.ok) { _placesData = null; _footprintData = null; } // 让地点与足迹缓存失效，返回后读取新封面
  } else if (coverTarget.kind === 'album') {
    r = await api.albumSetCover(coverTarget.key, mediaId);
    if (r && r.ok) {
      const a = state.albums.find(x => x.id === coverTarget.key);
      if (a) { a.cover = mediaId; a.customCover = true; }
    }
  } else if (coverTarget.kind === 'person') {
    r = await api.personSetCover(coverTarget.key, mediaId);
    if (r && r.ok) {
      const p = state.people.find(x => x.id === coverTarget.key);
      if (p) p.cover = mediaId;
    }
  } else if (coverTarget.kind === 'scene') {
    r = await api.sceneSetCover(coverTarget.key, mediaId);
    if (r && r.ok) {
      if (!state.sceneCovers) state.sceneCovers = {};
      state.sceneCovers[coverTarget.key] = mediaId;
    }
  } else if (coverTarget.kind === 'tag') {
    r = await api.tagSetCover(coverTarget.key, mediaId);
    if (r && r.ok) {
      const t = state.tags.find(x => x.id === coverTarget.key);
      if (t) t.cover = mediaId;
    }
  }
  toast(r && r.ok ? '已设置为封面' : ((r && r.error) || '设置封面失败'));
}
const VIDEO_ICON = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>';
const FAV_ICON = '<svg viewBox="0 0 24 24"><path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/></svg>';
const FOLDER_ICON = '<svg viewBox="0 0 24 24"><path d="M10 4H4a2 2 0 00-2 2v12a2 2 0 002 2h16a2 2 0 002-2V8a2 2 0 00-2-2h-8l-2-2z"/></svg>';

// 缩略图 URL 不带扩展名：主进程按 id 自动解析（新缩略图 .jpg，历史 .png），迁移对渲染层透明
function thumbUrl(id) { return window.__WEB_MODE__ ? ('/media/thumb/' + id) : ('papp://thumb/' + id); }
// 人物居中头像封面 URL：主进程基于人脸识别框用 sharp 居中裁剪 4:3 肖像并磁盘缓存
function avatarUrl(personId, coverId) {
  const pathPart = `${encodeURIComponent(personId)}/${encodeURIComponent(coverId)}`;
  return window.__WEB_MODE__ ? `/media/avatar/${pathPart}` : `papp://avatar/${pathPart}`;
}
function fileUrl(p, streaming = false) {
  const encoded = encodeURIComponent(btoa(unescape(encodeURIComponent(p))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
  if (window.__WEB_MODE__) return '/media/file/' + encoded;
  const scheme = streaming ? 'pappv' : 'papp';
  return scheme + '://file/' + encoded;
}

function byId(id) { return state.mediaMap.get(id); }

/* ============================ loading ============================ */
let _bootHydrating = false;
let _bootTotalActive = 0;
let _bootYearRailCounts = null;

function getPrimaryLib() {
  if (!state.libs || !state.libs.length) return null;
  const pid = state.settings && state.settings.primaryLibId;
  return state.libs.find(l => l.id === pid) || state.libs[0];
}
function getBackupLib() {
  if (!state.libs || !state.libs.length) return null;
  const bid = state.settings && state.settings.backupLibId;
  return state.libs.find(l => l.id === bid) || getPrimaryLib();
}
function fmtDiskBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1099511627776) return (n / 1099511627776).toFixed(2) + ' TB';
  if (n >= 1073741824) return (n / 1073741824).toFixed(1) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(0) + ' MB';
  return n + ' B';
}
function renderDiskUsageBar() {
  const fill = $('#storageFill');
  const diskEl = $('#storageDisk');
  const box = $('#storageBox');
  if (!fill) return;
  const du = state.diskUsage;
  if (!state.libs.length || !du || !du.total) {
    fill.style.width = '0%';
    fill.classList.remove('warn', 'danger');
    if (diskEl) { diskEl.style.display = 'none'; diskEl.innerHTML = ''; }
    if (box) box.title = state.libs.length ? '正在读取主文件夹磁盘使用率…' : '尚未添加媒体库文件夹';
    return;
  }
  const pct = Math.max(0, Math.min(100, Number(du.percent) || 0));
  fill.style.width = pct.toFixed(1) + '%';
  fill.classList.toggle('danger', pct >= 90);
  fill.classList.toggle('warn', pct >= 75 && pct < 90);
  const drv = du.driveLabel || '';
  if (diskEl) {
    diskEl.style.display = '';
    diskEl.innerHTML = `<span>${esc(drv ? drv + ' 盘' : '主盘')}已用 ${pct.toFixed(1)}%</span><span>剩 ${fmtDiskBytes(du.free)}</span>`;
  }
  if (box) {
    box.title = `主文件夹：${du.libName || ''}\n${drv ? drv + ' 盘' : '所在磁盘'}：已用 ${fmtDiskBytes(du.used)} / 共 ${fmtDiskBytes(du.total)}（${pct.toFixed(1)}%）`;
  }
}
let _diskUsageSeq = 0;
async function refreshPrimaryDiskUsage() {
  if (!state.libs || !state.libs.length) {
    state.diskUsage = null;
    renderDiskUsageBar();
    return;
  }
  const seq = ++_diskUsageSeq;
  try {
    const r = await api.libraryDiskUsage();
    if (seq !== _diskUsageSeq) return;
    state.diskUsage = (r && r.ok && r.data) ? r.data : null;
  } catch (e) {
    if (seq !== _diskUsageSeq) return;
    state.diskUsage = null;
  }
  renderDiskUsageBar();
}

async function loadAll(skipRender = false) {
  _placesData = null; // 数据重载后让地点与足迹缓存失效
  _footprintData = null;
  _bootHydrating = false;
  _bootYearRailCounts = null;
  const [m, a, p, t, l, s, sc, mp] = await Promise.all([
    api.mediaAll(), api.albumList(), api.peopleList(), api.tagList(), api.libraryList(), api.settingsGet(),
    api.sceneCovers ? api.sceneCovers() : Promise.resolve({ ok: true, data: {} }),
    api.modelsStatus ? api.modelsStatus() : Promise.resolve({ ok: false })
  ]);
  state.media = m.ok ? m.data : [];
  state.mediaMap = new Map();
  for (let i = 0; i < state.media.length; i++) state.mediaMap.set(state.media[i].id, state.media[i]);
  state.albums = a.ok ? a.data : [];
  state.people = p.ok ? p.data : [];
  state.tags = t.ok ? t.data : [];
  state.libs = l.ok ? l.data : [];
  state.settings = hydrateSettingsFromBackend(s.ok ? s.data : {});
  state.sceneCovers = (sc && sc.ok && sc.data && typeof sc.data === 'object') ? sc.data : {};
  if (mp && mp.ok && mp.data) state.modelPacks = mp.data;
  applySettings();
  if (!skipRender) render();
  refreshPrimaryDiskUsage();
}

function isFaceModelReady() { return !!(state.modelPacks && state.modelPacks.faceReady); }
function isSceneModelReady() { return !!(state.modelPacks && state.modelPacks.sceneReady); }

function modelPackPromptHTML(type) {
  const isFace = type === 'face';
  const title = isFace ? '尚未导入人脸识别模型包' : '尚未导入场景识别模型包';
  const zipName = isFace ? '相册-人脸识别模型包.zip' : '相册-场景识别模型包.zip';
  const desc = isFace
    ? `请先导入「${zipName}」，导入后将解压至软件安装目录，即可自动识别并聚合人物。`
    : `请先导入「${zipName}」，导入后将解压至软件安装目录，即可自动识别 AI 场景分类与智能搜图。`;
  const btn = !isMobileWeb()
    ? `<button type="button" class="btn primary mp-import-btn" data-import-model="${type}">导入${isFace ? '人脸' : '场景'}识别模型包</button>`
    : `<div class="mp-mob-tip">请在电脑客户端或 PC 网页版中导入模型包</div>`;
  return `<div class="mp-prompt-card">
    <div class="mp-prompt-ic">${isFace ? '👤' : '✨'}</div>
    <div class="mp-prompt-body">
      <b>${title}</b>
      <p>${desc}</p>
      ${btn}
    </div>
  </div>`;
}

async function triggerImportModelPack(type) {
  if (isMobileWeb()) { toast('移动端不支持导入模型包，请在电脑端操作'); return; }
  if (!api.importModelPack) { toast('当前环境不支持导入模型包'); return; }
  const label = type === 'face' ? '人脸识别模型包' : '场景识别模型包';
  toast(`正在准备导入${label}…`);
  try {
    const r = await api.importModelPack(type);
    if (!r || !r.ok) {
      toast((r && r.error) || `导入${label}失败`);
      return;
    }
    if (r.data && r.data.canceled) return;
    if (r.data && r.data.status) state.modelPacks = r.data.status;
    toast(`${label}导入成功，原压缩包可安全删除`);
    if (window.__WEB_MODE__) renderMobileTabbar();
    if (state.view === 'settings') refreshAIStatus();
    else render();
  } catch (e) {
    toast(`导入${label}失败：` + (e && e.message || e));
  }
}

function bindModelImportButtons(root = $viewRoot) {
  $$('[data-import-model]', root).forEach(btn => {
    btn.onclick = () => triggerImportModelPack(btn.dataset.importModel);
  });
}

/** 2026-12-07 极速两阶段启动：
 *  阶段 1：通过 app:bootstrap 仅拉取前 150 张照片（~60KB）+ 完整年份轴计数 + 设置，毫秒级绘制首屏；
 *  阶段 2：首帧上屏后立即在后台静默补全全库媒体/相册/人物/标签，不闪烁、不重排已显示的缩略图。 */
async function bootFast() {
  const t0 = performance.now();
  try {
    if (!api.appBootstrap) { await loadAll(); return; }
    const res = await api.appBootstrap();
    if (!res || !res.ok || !res.data) { await loadAll(); return; }
    const d = res.data;
    state.media = Array.isArray(d.previewMedia) ? d.previewMedia : [];
    state.mediaMap = new Map();
    for (let i = 0; i < state.media.length; i++) state.mediaMap.set(state.media[i].id, state.media[i]);
    state.libs = d.libs || [];
    state.settings = hydrateSettingsFromBackend(d.settings || {});
    if (d.modelPacks && typeof d.modelPacks === 'object') state.modelPacks = d.modelPacks;
    _bootTotalActive = Number(d.totalActive) || state.media.length;
    _bootYearRailCounts = Array.isArray(d.yearRailCounts) ? d.yearRailCounts : null;
    _bootHydrating = (d.totalAll > state.media.length) || state.libs.length > 0;
    applySettings();
    render();
    refreshPrimaryDiskUsage();
    const tPaint = Math.round(performance.now() - t0);
    console.log(`[boot] 首屏数据渲染完成 ${tPaint}ms (首帧 ${state.media.length} 张 / 全库 ${_bootTotalActive} 张)`);

    // 阶段 2：让首帧完成绘制后，立即后台静默加载全库数据
    requestAnimationFrame(() => setTimeout(async () => {
      try {
        const [m, a, p, t, l, s, sc] = await Promise.all([
          api.mediaAll(), api.albumList(), api.peopleList(), api.tagList(), api.libraryList(), api.settingsGet(),
          api.sceneCovers ? api.sceneCovers() : Promise.resolve({ ok: true, data: {} })
        ]);
        state.media = m.ok ? m.data : [];
        state.mediaMap = new Map();
        for (let i = 0; i < state.media.length; i++) state.mediaMap.set(state.media[i].id, state.media[i]);
        state.albums = a.ok ? a.data : [];
        state.people = p.ok ? p.data : [];
        state.tags = t.ok ? t.data : [];
        state.libs = l.ok ? l.data : [];
        state.settings = hydrateSettingsFromBackend(s.ok ? s.data : {});
        state.sceneCovers = (sc && sc.ok && sc.data && typeof sc.data === 'object') ? sc.data : {};
        applySettings();
        _bootHydrating = false;
        _bootYearRailCounts = null;
        const activeCount = state.media.filter(x => !x.trashed).length;
        $('#mediaCount').textContent = `共 ${activeCount} 项`;
        $('#libCount').textContent = `${state.libs.length} 个文件夹`;
        // 若用户仍停留在默认时间轴首屏且未搜索，无需销毁重绘已显示的缩略图，只需挂载滚动续载哨兵
        if (state.view === 'timeline' && !state.search && !state.semanticSearch) {
          const allPhotos = currentPhotos();
          $('#pageSub').textContent = `${allPhotos.length} 项`;
          const mode = timelineView();
          if (mode === 'grid') {
            const gridEl = $('.photo-grid', $viewRoot);
            if (gridEl && allPhotos.length > (Number(gridEl.dataset.rendered) || 0)) {
              _activeGridPhotos = allPhotos;
              if (!$('#gridSentinel')) gridEl.insertAdjacentHTML('afterend', '<div id="gridSentinel" style="height:1px"></div>');
              if (tlObserver) { tlObserver.disconnect(); tlObserver = null; }
              bindTimelineMore();
            }
          } else {
            if (allPhotos.length > 150) {
              if (state.timelineLimit > 150) state.timelineLimit = 150;
              if (!$('#tlSentinel')) {
                const rail = $('#yearRail', $viewRoot);
                const sentinelHTML = '<div id="tlSentinel" style="height:1px"></div>';
                if (rail) rail.insertAdjacentHTML('beforebegin', sentinelHTML);
                else $viewRoot.insertAdjacentHTML('beforeend', sentinelHTML);
              }
              if (tlObserver) { tlObserver.disconnect(); tlObserver = null; }
              bindTimelineMore();
            }
          }
        } else {
          render();
        }
        console.log(`[boot] 全库后台补全完成 ${Math.round(performance.now() - t0)}ms (${state.media.length} 项)`);
      } catch (err) {
        _bootHydrating = false;
        _bootYearRailCounts = null;
      }
    }, 16));
  } catch (e) {
    await loadAll();
  }
}

/* 时间轴视图模式：首次进入默认「时间轴」，之后记住用户上次的选择（持久化在 settings.view）。
 * 只有这三种值有效；缺失或旧版遗留的非法值一律回退到 timeline，避免首次进入落到网格。 */
const TIMELINE_VIEWS = ['mosaic', 'timeline', 'grid'];
const DEFAULT_TIMELINE_VIEW = 'timeline';
function timelineView() {
  if (isMobileWeb()) return 'timeline';
  return TIMELINE_VIEWS.includes(state.settings.view) ? state.settings.view : DEFAULT_TIMELINE_VIEW;
}

/* 外观主题模式：亮白（light）/ 黑暗（dark）/ 跟随 Windows 系统（system） */
let _systemDark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
function normalizeThemeMode(mode) {
  return (mode === 'dark' || mode === 'system' || mode === 'light') ? mode : 'light';
}
function isDarkThemeActive() {
  return document.documentElement.dataset.theme === 'dark';
}
/** 腾讯 GL JS 底图配置：公交/路况通过 baseMap 数组叠加 traffic（GL JS 无 TMap.TrafficLayer 构造函数）。 */
function tencentBaseMap(style) {
  if (style === 'satellite') return { type: 'satellite' };
  if (style === 'bus') return [{ type: 'vector' }, { type: 'traffic', opacity: 0.9 }];
  return { type: 'vector' };
}
/** 统一为三家地图服务商同步浅色/深色底图（卫星地图始终保持原色，不受黑暗模式影响）。
 *  百度 BMap v3.0 浅色默认态绝不主动调 setMapStyle({style:'normal'})，避免强制走慢速 customimage/tile 通道。 */
function applyProviderMapTheme(provider, map, style, dark = isDarkThemeActive()) {
  if (!map || style === 'satellite') return;
  try {
    if (provider === 'amap' && typeof map.setMapStyle === 'function') {
      map.setMapStyle(dark ? 'amap://styles/dark' : 'amap://styles/normal');
    } else if (provider === 'tencent' && typeof map.setMapStyleId === 'function') {
      map.setMapStyleId(dark ? 'DARK' : 'DEFAULT');
    } else if (provider === 'baidu' && typeof map.setMapStyle === 'function') {
      if (dark) {
        map.setMapStyle({ style: 'dark' });
        map._appliedDarkStyle = true;
      } else if (map._appliedDarkStyle) {
        map.setMapStyle({ style: '' });
        map._appliedDarkStyle = false;
      }
    }
  } catch (e) {}
}
function syncActiveMapThemes(dark) {
  const st = curStyle();
  if (_mapInstance && _mapProvider) applyProviderMapTheme(_mapProvider, _mapInstance, st, dark);
  if (_infoMapInstance && _infoMapProvider) applyProviderMapTheme(_infoMapProvider, _infoMapInstance, st, dark);
  if (_locPickerInstance && _locPickerProvider) applyProviderMapTheme(_locPickerProvider, _locPickerInstance, st, dark);
}
function applyTheme(mode, explicitDark) {
  const m = normalizeThemeMode(mode);
  const isDark = m === 'dark' ? true : (m === 'light' ? false : (typeof explicitDark === 'boolean' ? explicitDark : _systemDark));
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
  document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
  try {
    const k = window.__WEB_MODE__ ? (isMobileWeb() ? 'photos-web-mobile-theme' : 'photos-web-pc-theme') : 'photos-theme';
    localStorage.setItem(k, m);
  } catch (e) {}
  try {
    if (window.AndroidBridge && typeof window.AndroidBridge.setSystemBarTheme === 'function') {
      window.AndroidBridge.setSystemBarTheme(isDark);
    }
  } catch (e) {}
  syncActiveMapThemes(isDark);
}

function applySidebarCollapsed(collapsed, persist = false) {
  const isCol = !!collapsed;
  document.documentElement.classList.toggle('sidebar-collapsed', isCol);
  const toggleBtn = $('#sidebarToggle');
  if (toggleBtn) toggleBtn.title = isCol ? '展开侧边栏' : '收起侧边栏';
  const toggleLbl = $('#sidebarToggleLabel');
  if (toggleLbl) toggleLbl.textContent = isCol ? '展开' : '收起';
  try {
    const k = window.__WEB_MODE__ ? 'photos-web-pc-sidebar-collapsed' : 'photos-sidebar-collapsed';
    if (!isMobileWeb()) localStorage.setItem(k, isCol ? '1' : '0');
  } catch (e) {}
  if (persist) {
    state.settings.sidebarCollapsed = isCol;
    api.settingsSet({ sidebarCollapsed: isCol });
    // 侧边栏过渡宽度 200ms 后重排网格/图库/地图以充分利用宽度变化
    setTimeout(() => {
      syncPhotoGridCellSize();
      refreshTimelineLayout(0);
      resizeMapNow();
    }, 220);
  }
}

const VALID_MEDIA_SORTS = new Set(['date-desc', 'date-asc', 'size-desc', 'size-asc', 'name-asc', 'name-desc']);
const VALID_FOLDER_SORTS = new Set(['date-desc', 'date-asc']);
const VALID_TAG_SORTS = new Set(['date-desc', 'date-asc', 'created-desc', 'created-asc']);

const SORT_MENU_SPECS = {
  media: [
    { key: 'date-desc', menu: '拍摄时间（最新优先）', label: '最新优先' },
    { key: 'date-asc',  menu: '拍摄时间（最早优先）', label: '最早优先' },
    { key: 'size-desc', menu: '文件大小（从大到小）', label: '文件大小 ↓' },
    { key: 'size-asc',  menu: '文件大小（从小到大）', label: '文件大小 ↑' },
    { key: 'name-asc',  menu: '文件名称（A → Z）',    label: '文件名称 ↑' },
    { key: 'name-desc', menu: '文件名称（Z → A）',    label: '文件名称 ↓' }
  ],
  folder: [
    { key: 'date-desc', menu: '拍摄时间（最新优先）', label: '最新优先' },
    { key: 'date-asc',  menu: '拍摄时间（最早优先）', label: '最早优先' }
  ],
  tags: [
    { key: 'date-desc',    menu: '拍摄时间（最新优先）', label: '最新优先' },
    { key: 'date-asc',     menu: '拍摄时间（最早优先）', label: '最早优先' },
    { key: 'created-desc', menu: '创建时间（最新优先）', label: '创建最新' },
    { key: 'created-asc',  menu: '创建时间（最早优先）', label: '创建最早' }
  ],
  album: [
    { key: 'date-desc',    menu: '拍摄时间（最新优先）', label: '最新优先' },
    { key: 'date-asc',     menu: '拍摄时间（最早优先）', label: '最早优先' },
    { key: 'created-desc', menu: '创建时间（最新优先）', label: '创建最新' },
    { key: 'created-asc',  menu: '创建时间（最早优先）', label: '创建最早' }
  ]
};

/** 各个界面的排序记忆键（与视图大小一样相互独立，互不影响）。 */
function currentSortKey() {
  if (state.search && state.search.trim()) return 'search';
  const v = state.view || 'timeline';
  if (v === 'folder') return state.folderAlbumId ? 'folder-detail' : 'folder';
  if (v === 'album') return state.cardOwner ? 'album-detail' : 'album';
  if (v === 'people') return state.cardOwner ? 'people-detail' : 'people';
  if (v === 'places') return state.cardOwner ? 'places-detail' : 'places';
  if (v === 'category') return state.cardOwner ? 'category-detail' : 'category';
  if (v === 'tags') return state.cardOwner ? 'tags-detail' : 'tags';
  return v;
}

function currentSortContext() {
  const v = state.view;
  const inSearch = !!state.search.trim();
  if (inSearch) return 'media';
  if (v === 'trash' || v === 'settings' || v === 'memories' || v === 'more') return 'none';
  if (v === 'folder') return state.folderAlbumId ? 'media' : 'folder';
  if (v === 'tags') return state.cardOwner ? 'media' : 'tags';
  if (v === 'album') return state.cardOwner ? 'media' : 'album';
  if (!state.cardOwner && (v === 'people' || v === 'places' || v === 'category')) return 'none';
  return 'media';
}

function activeSortForContext(ctx = currentSortContext(), key = currentSortKey()) {
  const map = state.settings && state.settings.viewSorts;
  const raw = (map && typeof map === 'object') ? map[key] : null;
  if (ctx === 'folder') return VALID_FOLDER_SORTS.has(raw) ? raw : 'date-desc';
  if (ctx === 'tags' || ctx === 'album') return VALID_TAG_SORTS.has(raw) ? raw : 'date-desc';
  return VALID_MEDIA_SORTS.has(raw) ? raw : 'date-desc';
}

function syncSortForCurrentView() {
  const ctx = currentSortContext();
  const key = currentSortKey();
  const mode = activeSortForContext(ctx, key);
  if (ctx === 'folder') state.folderSort = mode;
  else if (ctx === 'tags') state.tagSort = mode;
  else if (ctx === 'album') state.albumSort = mode;
  else if (ctx === 'media') state.sort = mode;
  syncSortMenuUI();
}

function syncSortMenuUI() {
  const ctx = currentSortContext();
  const sortWrap = $('#sortWrap');
  if (!sortWrap) return;
  if (ctx === 'none') {
    sortWrap.style.display = 'none';
    return;
  }
  sortWrap.style.display = '';
  const specs = SORT_MENU_SPECS[ctx] || SORT_MENU_SPECS.media;
  const cur = activeSortForContext(ctx);
  const menu = $('#sortMenu');
  if (menu) {
    menu.innerHTML = specs.map(it =>
      `<button data-sort="${it.key}" class="${it.key === cur ? 'sel' : ''}">${esc(it.menu)}</button>`
    ).join('');
  }
  const hit = specs.find(it => it.key === cur) || specs[0];
  const lbl = $('#sortLabel');
  if (lbl && hit) lbl.textContent = hit.label;
}

function applySettings() {
  syncDensityForCurrentView();
  applyTheme(state.settings.theme);
  applySidebarCollapsed(isMobileWeb() ? false : !!state.settings.sidebarCollapsed, false);
  syncSortForCurrentView();
  $('#searchInput').value = state.search || '';
  if (window.__WEB_MODE__) renderMobileTabbar();
  // 视图按钮 active 跟随持久化视图；首次/非法值回退到 timeline
  const savedView = timelineView();
  state.settings.view = savedView;
  $$('#viewMode .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === savedView));
}

/* ============================ filtering ============================ */
function currentPhotos() {
  let list = state.media.filter(m => state.view === 'trash' ? m.trashed : !m.trashed);
  const v = state.view;
  if (v === 'favorite') list = list.filter(m => m.favorite);
  else if (v === 'video') list = list.filter(m => ['video'].includes(m.type) || (m.kinds || []).includes('video'));
  else if (v === 'people' && state.cardOwner) {
    const per = state.people.find(x => x.id === state.cardOwner);
    const idSet = per && Array.isArray(per.photos) ? new Set(per.photos) : null;
    list = list.filter(m =>
      m.person === state.cardOwner ||
      m.aiPerson === state.cardOwner ||
      (Array.isArray(m.aiPeople) && m.aiPeople.includes(state.cardOwner)) ||
      (idSet && idSet.has(m.id)));
  }
  else if (v === 'tags' && state.cardOwner) list = list.filter(m => (m.tags || []).includes(state.cardOwner));
  else if (v === 'category' && state.cardOwner && state.cardOwner.startsWith('scene:')) {
    // AI 场景卡片：按细粒度场景标签精确匹配（top1~4），合照在海边等复合场景可同时归入多个对应分类
    const sceneLabel = state.cardOwner.slice(6);
    list = list.filter(m => (m.aiScenes || []).some(l => canonicalSceneLabel(l) === sceneLabel));
  }
  else if (v === 'category' && state.cardOwner) list = list.filter(m => matchesCategoryKey(m, state.cardOwner));
  else if (v === 'places' && state.cardOwner) {
    const key = state.cardOwner;
    if (key.startsWith('city:')) {
      const g = (_placesData && _placesData.groups || []).find(x => x.key === key.slice(5))
        || (_footprintData && _footprintData.cities || []).find(x => x.key === key.slice(5));
      const ids = g ? new Set(g.ids) : new Set();
      list = list.filter(m => ids.has(m.id));
    } else if (key.startsWith('country:')) {
      const cg = (_footprintData && _footprintData.countries || []).find(x => x.code === key.slice(8));
      const ids = cg ? new Set(cg.ids) : new Set();
      list = list.filter(m => ids.has(m.id));
    } else if (key.startsWith('cluster:')) {
      const cids = _mapClusterPhotos.get(key.slice(8));
      const ids = cids ? new Set(cids) : new Set();
      list = list.filter(m => ids.has(m.id));
    } else if (key.startsWith('pin:')) {
      const id = key.slice(4);
      list = list.filter(m => m.id === id);
    }
  }
  else if (v === 'album' && state.cardOwner) {
    const al = state.albums.find(a => a.id === state.cardOwner);
    list = list.filter(m => al && al.photos.includes(m.id));
  } else if (v === 'folder' && state.folderPath) {
    if (state.folderAlbumId) {
      const al = state.albums.find(a => a.id === state.folderAlbumId);
      const ids = al ? new Set(al.photos) : new Set();
      list = list.filter(m => ids.has(m.id));
    } else {
      list = list.filter(m => m.path.startsWith(state.folderPath) &&
        !m.path.slice(state.folderPath.length + 1).includes('/') &&
        !m.path.slice(state.folderPath.length + 1).includes('\\'));
    }
  }

  const qRaw = state.search.trim();
  const q = qRaw.toLowerCase();
  if (qRaw) {
    // 混合自然语言 + 多模态检索（主进程 search:query）：全局生效，支持按相关度或按时间排序
    const sr = state.searchResult;
    if (sr && sr.query === qRaw) {
      const matched = [];
      for (const id of (sr.ids || [])) {
        const m = byId(id);
        if (m && !m.trashed) matched.push(m);
      }
      if (sr.sortMode === 'relevance' && state.searchSort !== 'date') {
        return matched;
      }
      return sortPhotos(matched);
    }
    // 异步检索尚未返回时的轻量兜底（支持路径、标签、全人物名去空格、场景）
    const qNoSp = q.replace(/\s+/g, '');
    const activeAll = state.media.filter(m => !m.trashed);
    const hit = activeAll.filter(m => {
      const tags = (m.tags || []).map(id => (state.tags.find(t => t.id === id) || {}).name || '').join(' ');
      const pIds = new Set([m.person, m.aiPerson, ...(Array.isArray(m.aiPeople) ? m.aiPeople : [])].filter(Boolean));
      const pNames = state.people.filter(p => pIds.has(p.id) || (p.photos && p.photos.includes(m.id))).map(p => p.name).join(' ');
      const hay = [m.name, m.rel, m.camera, fmtDate(m.date), tags, pNames,
        (m.kinds || []).join(' '), (m.aiScenes || []).join(' ')].join(' ').toLowerCase();
      return hay.includes(q) || (qNoSp.length >= 2 && hay.replace(/\s+/g, '').includes(qNoSp));
    });
    return sortPhotos(hit);
  }
  // 全部图片列表统一遵循用户当前选择的排序设置（最新优先 / 最早优先 / 文件名升序 / 文件名降序）
  return sortPhotos(list);
}

function sortPhotos(list) {
  const arr = [...list];
  // 回收站固定按删除时间倒序（最新删除的排最前）
  if (state.view === 'trash' && !state.search.trim()) {
    arr.sort((a, b) => {
      const ta = a.trashTime || a.date || '';
      const tb = b.trashTime || b.date || '';
      return tb < ta ? -1 : tb > ta ? 1 : 0;
    });
    return arr;
  }
  switch (state.sort) {
    case 'date-asc':
      arr.sort((a, b) => { const da = a.date || '', db = b.date || ''; return da < db ? -1 : da > db ? 1 : 0; });
      break;
    case 'size-desc':
      arr.sort((a, b) => ((Number(b.size) || 0) - (Number(a.size) || 0)) || String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN', { numeric: true }));
      break;
    case 'size-asc':
      arr.sort((a, b) => ((Number(a.size) || 0) - (Number(b.size) || 0)) || String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN', { numeric: true }));
      break;
    case 'name-asc':
      arr.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN', { numeric: true }));
      break;
    case 'name-desc':
      arr.sort((a, b) => String(b.name || '').localeCompare(String(a.name || ''), 'zh-CN', { numeric: true }));
      break;
    default:
      arr.sort((a, b) => { const da = a.date || '', db = b.date || ''; return db < da ? -1 : db > da ? 1 : 0; });
  }
  return arr;
}

/* ============================ rendering ============================ */
const VIEW_TITLES = {
  timeline: '图库', memories: '回忆', folder: '文件夹', album: '相册', favorite: '收藏',
  people: '人物', places: '地点', category: '智能分类', tags: '标签',
  video: '视频', trash: '回收站', settings: '设置', more: '更多'
};

function currentRouteKey() {
  return `${state.view}|${state.cardOwner || ''}|${state.folderAlbumId || ''}|${state.view === 'places' ? state.placesMode : ''}|q:${state.search.trim()}`;
}
let _lastRouteKey = currentRouteKey();

function isPeopleOverviewView() {
  return !state.search.trim() && state.view === 'people' && !state.cardOwner;
}
function isCategoryOverviewView() {
  return !state.search.trim() && state.view === 'category' && !state.cardOwner;
}
function isAiSceneDetailView() {
  return !state.search.trim() && state.view === 'category' && !!state.cardOwner && state.cardOwner.startsWith('scene:');
}
function collectScenePhotoIds(labels) {
  const labelSet = new Set((labels || []).map(l => canonicalSceneLabel(l)).filter(Boolean));
  const ids = [];
  if (!labelSet.size) return ids;
  for (const m of state.media) {
    if (!m || m.trashed || !Array.isArray(m.aiScenes) || !m.aiScenes.length) continue;
    if (m.aiScenes.some(s => labelSet.has(canonicalSceneLabel(s)))) ids.push(m.id);
  }
  return ids;
}

function resetPersonSelection() {
  state.personSelecting = false;
  state.selectedPeople.clear();
  if (isPeopleOverviewView() || !state.selecting) {
    const btn = $('#selectBtn');
    if (btn) btn.textContent = '选择';
  }
  syncPersonMultiBar();
}

function syncPersonMultiBar() {
  const bar = $('#personSelectionBar');
  const cnt = $('#perSelCount');
  const onOverview = isPeopleOverviewView();
  const n = state.selectedPeople.size;
  if (cnt) cnt.textContent = `已选择 ${n} 位人物`;
  if (bar) bar.classList.toggle('show', onOverview && state.personSelecting);
  if (onOverview) {
    const btn = $('#selectBtn');
    if (btn) btn.textContent = state.personSelecting ? '完成' : '选择';
    const allIds = $$('[data-person]', $viewRoot).map(c => c.dataset.person);
    const allLbl = $('#perSelAllLabel');
    if (allLbl) allLbl.textContent = (allIds.length > 0 && n >= allIds.length) ? '取消全选' : '全选';
  }
}

function resetSceneSelection() {
  state.sceneSelecting = false;
  state.selectedScenes.clear();
  if (isCategoryOverviewView() || !state.selecting) {
    const btn = $('#selectBtn');
    if (btn) btn.textContent = '选择';
  }
  syncSceneMultiBar();
}

function syncSceneMultiBar() {
  const bar = $('#sceneSelectionBar');
  const cnt = $('#scnSelCount');
  const allLbl = $('#scnSelAllLabel');
  const onOverview = isCategoryOverviewView();
  const onDetail = isAiSceneDetailView();
  if (onOverview) {
    const n = state.selectedScenes.size;
    const photoCount = n ? collectScenePhotoIds([...state.selectedScenes]).length : 0;
    if (cnt) cnt.textContent = `已选择 ${n} 个场景（共 ${photoCount} 张照片）`;
    if (bar) bar.classList.toggle('show', state.sceneSelecting);
    const btn = $('#selectBtn');
    if (btn) btn.textContent = state.sceneSelecting ? '完成' : '选择';
    const totalScenes = $$('.card-scene[data-scene]', $viewRoot).length;
    if (allLbl) allLbl.textContent = (totalScenes > 0 && n >= totalScenes) ? '取消全选' : '全选';
  } else if (onDetail) {
    const n = state.selected.size;
    if (cnt) cnt.textContent = `已选择 ${n} 张照片`;
    if (bar) bar.classList.toggle('show', state.selecting || n > 0);
    const totalPhotos = currentPhotos().length;
    if (allLbl) allLbl.textContent = (totalPhotos > 0 && n >= totalPhotos) ? '取消全选' : '全选';
  } else {
    if (bar) bar.classList.remove('show');
  }
}

function currentCollectionOverviewKind() {
  if (state.search.trim()) return null;
  if (state.view === 'album' && !state.cardOwner) return 'album';
  if (state.view === 'tags' && !state.cardOwner) return 'tag';
  if (state.view === 'folder' && !state.folderAlbumId) return 'folder';
  if (state.view === 'places' && state.placesMode === 'city' && !state.cardOwner) return 'city';
  return null;
}

function enterCollectionMulti(kind, initialId = null) {
  if (!kind) return;
  if (state.colSelecting !== kind) state.selectedCols.clear();
  state.colSelecting = kind;
  if (initialId) state.selectedCols.add(initialId);
  syncCollectionMultiBar();
  if (kind === 'album') renderAlbumView();
  else if (kind === 'tag') renderTagsView();
  else if (kind === 'folder') renderFolderView();
  else if (kind === 'city') renderPlacesView();
}

function resetCollectionSelection() {
  state.colSelecting = null;
  state.selectedCols.clear();
  syncCollectionMultiBar();
}

function syncCollectionMultiBar() {
  const bar = $('#collectionSelectionBar');
  const cnt = $('#colSelCount');
  const allLbl = $('#colSelAllLabel');
  const delBtn = $('#colSelDelete');
  const curKind = currentCollectionOverviewKind();
  const active = !!curKind && state.colSelecting === curKind;
  if (bar) bar.classList.toggle('show', active);
  if (!active) return;
  const n = state.selectedCols.size;
  const nounMap = { album: '个相册', tag: '个标签', folder: '个文件夹', city: '个城市' };
  if (cnt) cnt.textContent = `已选择 ${n} ${nounMap[curKind] || '项'}`;
  if (delBtn) delBtn.style.display = (curKind === 'album' || curKind === 'tag') ? '' : 'none';
  const totalCards = $$('[data-col-id]', $viewRoot).length;
  if (allLbl) allLbl.textContent = (totalCards > 0 && n >= totalCards) ? '取消全选' : '全选';
}

function resetSelection() {
  state.selecting = false;
  state.selected.clear();
  state.personSelecting = false;
  state.selectedPeople.clear();
  state.sceneSelecting = false;
  state.selectedScenes.clear();
  state.colSelecting = null;
  state.selectedCols.clear();
  const btn = $('#selectBtn');
  if (btn) btn.textContent = '选择';
  updateSelection();
  syncPersonMultiBar();
  syncSceneMultiBar();
  syncCollectionMultiBar();
}

function syncToolbarControls() {
  const v = state.view;
  const inSearch = !!state.search.trim();
  // 视图模式切换按钮（自由/紧凑/网格）仅在「图库」显示，收藏与视频自动跟随图库保持一致
  const vmEl = $('#viewMode');
  if (vmEl) vmEl.style.display = (!inSearch && v === 'timeline') ? '' : 'none';
  // 地点总览页：「城市 / 地图 / 足迹」固定在顶部工具栏内，三标签来回切换位置纹丝不动
  const pmSeg = $('#placesModeSeg');
  const showPlacesSeg = !inSearch && v === 'places' && !state.cardOwner;
  if (pmSeg) {
    pmSeg.style.display = showPlacesSeg ? '' : 'none';
    if (showPlacesSeg) {
      $$('.place-seg-btn', pmSeg).forEach(b => b.classList.toggle('active', b.dataset.pm === state.placesMode));
    }
  }
  const flSel = $('#folderLibSel');
  if (flSel) {
    const showFl = !inSearch && v === 'folder' && !state.folderAlbumId && state.libs.length > 1;
    flSel.style.display = showFl ? '' : 'none';
  }
  // 地点-地图 / 足迹模式下隐藏上方缩放拉动条（对在线地图无效）
  const denEl = $('.density', $('#toolbar'));
  const hideDensity = !inSearch && v === 'places' && (state.placesMode === 'map' || state.placesMode === 'footprint') && !state.cardOwner;
  if (denEl) denEl.style.display = hideDensity ? 'none' : '';
  // 按当前视图上下文动态渲染排序选项（各页面排序独立），人物/地点/智能分类总览页及回收站隐藏排序按钮
  syncSortMenuUI();
  syncPersonMultiBar();
  syncSceneMultiBar();
  // 文件夹总览 / 相册总览 / 地点总览 / 回忆页隐藏右上角「选择」按钮
  const selectBtn = $('#selectBtn');
  const hideSelect = !inSearch && (
    v === 'memories' ||
    (v === 'folder' && !state.folderAlbumId) ||
    (v === 'album' && !state.cardOwner) ||
    (v === 'places' && !state.cardOwner)
  );
  if (selectBtn) selectBtn.style.display = hideSelect ? 'none' : '';
  // 回收站专属红色「清空回收站」按钮（二次确认）
  const emptyTrashBtn = $('#emptyTrashBtn');
  if (emptyTrashBtn) emptyTrashBtn.style.display = (!inSearch && v === 'trash') ? '' : 'none';
  // AI 识别与「重新扫描」仅保留在「图库」视图，其余页面统一隐藏
  const aiWrap = $('#aiWrap');
  if (aiWrap) aiWrap.style.display = (!inSearch && v === 'timeline') ? '' : 'none';
  const scanBtn = $('#scanBtn');
  if (scanBtn) scanBtn.style.display = (!inSearch && v === 'timeline') ? '' : 'none';
  // 右上角主按钮：回忆 / 文件夹 / 地点（总览与具体城市内）/ 视频 / 回收站 / 搜索页隐藏；
  // 图库显示「上传」（带上传文件/上传文件夹下拉），其余（相册/收藏/智能分类/人物/标签）统一显示「新增」
  const impWrap = $('#importWrap') || $('#importBtn');
  const hideImport = inSearch || v === 'memories' || v === 'folder' || v === 'places' || v === 'video' || v === 'trash';
  if (impWrap) impWrap.style.display = hideImport ? 'none' : '';
  const impMenu = $('#importMenu');
  if (impMenu && (hideImport || v !== 'timeline')) impMenu.classList.remove('show');
  const impLabel = $('#importLabel');
  if (impLabel) {
    if (!inSearch && v === 'timeline') impLabel.textContent = '上传';
    else if (!inSearch && (v === 'album' || v === 'favorite' || v === 'category' || v === 'people' || v === 'tags')) impLabel.textContent = '新增';
    else impLabel.textContent = '上传';
  }
}

function render() {
  const routeKey = currentRouteKey();
  let mobAnimDir = _pendingMobileAnim || null;
  _pendingMobileAnim = null;
  if (routeKey !== _lastRouteKey) {
    const prevRouteKey = _lastRouteKey;
    _lastRouteKey = routeKey;
    if (state.selecting || state.selected.size || state.personSelecting || state.selectedPeople.size || state.sceneSelecting || state.selectedScenes.size || state.colSelecting || state.selectedCols.size) resetSelection();
    if (isMobileWeb()) {
      document.documentElement.classList.remove('mob-search-hidden');
      if (!_mobilePopHandling) {
        const enteredDetail = (state.view === 'folder' && !!state.folderAlbumId)
          || ((state.view === 'places' || state.view === 'people' || state.view === 'category' || state.view === 'tags' || state.view === 'album') && !!state.cardOwner);
        const fromMore = prevRouteKey.startsWith('more|') && state.view !== 'more';
        if (enteredDetail || fromMore) {
          if (fromMore) _mobileBackTarget = 'more';
          pushMobileHistory(enteredDetail ? 'detail' : 'subpage');
          if (!mobAnimDir) mobAnimDir = 'forward';
        }
      }
    }
  }
  if (mobAnimDir && isMobileWeb()) triggerMobileViewTransition(mobAnimDir);
  syncDensityForCurrentView();
  syncSortForCurrentView();
  let v = state.view;
  if ($content) $content.classList.remove('map-fullbleed');
  stopHoverPlay(); // 重绘前停掉悬停预览，释放视频解码资源
  destroyTMap(); // 离开/重绘地点地图时释放 WebGL 实例，避免内存泄漏
  if (tlObserver) { tlObserver.disconnect(); tlObserver = null; }
  const inSearch = !!state.search.trim();
  // PC 端或桌面端不保留手机专属「更多」视图
  if (!isMobileWeb() && v === 'more') { state.view = 'timeline'; v = 'timeline'; }
  const curV = v;
  $('#pageTitle').textContent = inSearch ? '搜索结果' : (VIEW_TITLES[curV] || '相册');
  $('#pageTitle').title = '';
  const tbBack = $('#tbPlaceBack'); // 详情页（城市/人物/智能分类/标签/相册/文件夹）及回收站显示顶部返回按钮
  const inDetail = !inSearch && ((curV === 'folder' && state.folderPath && state.folderAlbumId)
    || ((curV === 'places' || curV === 'people' || curV === 'category' || curV === 'tags' || curV === 'album') && state.cardOwner));
  if (tbBack) tbBack.style.display = (!inSearch && (curV === 'trash' || inDetail)) ? '' : 'none';
  $$('.nav-item[data-view]').forEach(n => n.classList.toggle('active', !inSearch && n.dataset.view === curV));
  if (window.__WEB_MODE__) {
    syncMobileTabbarActive(curV, inSearch);
    syncMobileSearchUI();
  }

  const photos = currentPhotos();
  const isBootPreview = _bootHydrating && curV === 'timeline' && !state.search && !state.semanticSearch;
  $('#pageSub').textContent = (inSearch && state.searchLoading) ? '检索中…' : `${isBootPreview ? _bootTotalActive : photos.length} 项`;
  $('#libCount').textContent = `${state.libs.length} 个文件夹`;
  $('#mediaCount').textContent = `共 ${_bootHydrating ? _bootTotalActive : state.media.filter(m => !m.trashed).length} 项`;
  renderDiskUsageBar();

  // hide toolbar on settings (and mobile 'more' page) unless searching
  $('#toolbar').style.display = (!inSearch && (curV === 'settings' || curV === 'more')) ? 'none' : '';
  syncToolbarControls();

  if (state.media.length === 0 && curV !== 'more' && curV !== 'settings') {
    $('#emptyState').style.display = 'flex';
    $viewRoot.innerHTML = '';
    return;
  }
  $('#emptyState').style.display = 'none';

  // 全局搜索：无论当前在哪个页面，输入文字后一律展示统一的智能搜索结果视图
  if (inSearch) { renderSearchView(photos); return; }

  if (curV === 'more') { renderMobileMoreView(); return; }
  if (curV === 'settings') { renderSettings(); return; }
  if (v === 'trash') {
    // 回收站严格按删除时间倒序展示（最新删除在前），不使用拍摄日期分组以免打乱删除顺序
    $('#pageSub').textContent = `${photos.length} 项`;
    $viewRoot.innerHTML = `<div class="view-subbar">回收站 · ${photos.length} 项</div>${renderPhotoGrid(photos)}`;
    bindPhotos();
    bindTimelineMore();
    return;
  }
  if (v === 'memories') { renderMemoriesView(); return; }
  if (v === 'album') { renderAlbumView(); return; }
  if (v === 'folder') { renderFolderView(); return; }
  if (v === 'people') { renderPeopleView(); return; }
  if (v === 'tags') { renderTagsView(); return; }
  if (v === 'places') { renderPlacesView(); return; }
  if (v === 'category') { renderCategoryView(); return; }

  // default timeline(图库) / favorite / video：始终尊重用户选择的自由 / 紧凑 / 网格视图（按文件大小/名称排序时仅隐藏年份轴，绝不强制变网格）
  const isFlatSort = state.sort !== 'date-desc' && state.sort !== 'date-asc';
  const mode = timelineView();
  const hasTimelineRail = !isFlatSort && (v === 'timeline' || v === 'favorite' || v === 'video');
  if (mode === 'grid') {
    // 网格视图同样支持右侧年份轴，顶部放置与自由/紧凑首行日期等高的 18px 细条，切换三种视图时照片顶端严格齐平
    if (hasTimelineRail) buildYearRailData(photos);
    else yearRailData = null;
    const showRail = hasTimelineRail && yearRailData && yearRailData.years.length > 1;
    if (!showRail) yearRailData = null;
    let subText = `共 ${photos.length} 项`;
    if (photos.length) {
      const d0 = new Date(photos[0].date), d1 = new Date(photos[photos.length - 1].date);
      if (!isNaN(d0) && !isNaN(d1)) {
        const y0 = d0.getFullYear(), y1 = d1.getFullYear();
        subText = y0 === y1 ? `${y0}年 · 共 ${photos.length} 项` : `${Math.min(y0, y1)}年 – ${Math.max(y0, y1)}年 · 共 ${photos.length} 项`;
      }
    }
    const gridHTML = renderPhotoGrid(photos, false, 0, showRail);
    $viewRoot.innerHTML = `<div class="view-subbar">${subText}</div>${gridHTML}${yearRailData ? renderYearRailHTML() : ''}`;
  } else if (mode === 'mosaic') {
    // 图库时间轴（自由）：固定行高、横竖混排，支持按时间分组或按文件名连续混排
    $viewRoot.innerHTML = renderMosaicTimeline(photos);
  } else {
    $viewRoot.innerHTML = renderTimeline(photos);
  }
  bindPhotos();
  bindTimelineMore();
  if (yearRailData) { updateYearRailOnScroll(); }
}

/* ============================ global smart search view ============================ */
/** 移动网页端上下文优先搜索：在对应功能页搜索时，将当前页匹配的实体/范围置顶展示。 */
function buildMobileContextPriority(q, sr, photos) {
  if (!isMobileWeb() || !q) return { html: '', orderedPhotos: photos, hideQuickKind: '', hasAny: false };
  const ctx = state.view || 'timeline';
  const ql = q.toLowerCase();
  const tokens = ql.split(/\s+/).filter(Boolean);
  const matchText = text => {
    const t = String(text || '').toLowerCase();
    if (!t) return false;
    if (t.includes(ql)) return true;
    return tokens.length > 1 && tokens.every(tk => t.includes(tk));
  };
  const activeMedia = state.media.filter(m => !m.trashed);
  const mediaById = state.mediaMap;
  const qe = (sr && sr.quickEntities) || {};

  let sectionTitle = '';
  let hideQuickKind = '';
  const cards = [];
  let orderedPhotos = photos;
  let extraPhotoSectionHTML = '';

  const cardHTML = ({ type, id, title, sub, imgSrc, fallbackSrc, iconText, dotColor, isAvatar }) => {
    const thumb = imgSrc
      ? `<div class="mob-ctx-thumb${isAvatar ? ' is-avatar' : ''}"><img src="${imgSrc}" loading="lazy"${fallbackSrc ? ` onerror="this.onerror=null;this.src='${fallbackSrc}'"` : ''}></div>`
      : `<div class="mob-ctx-thumb is-ic">${dotColor ? `<span class="mob-ctx-dot" style="background:${esc(dotColor)}"></span>` : `<span>${esc(iconText || '📁')}</span>`}</div>`;
    return `<button type="button" class="mob-ctx-card" data-mob-ctx-type="${esc(type)}" data-mob-ctx-id="${esc(id)}">
      ${thumb}
      <div class="mob-ctx-meta">
        <div class="mob-ctx-name">${esc(title)}</div>
        <div class="mob-ctx-sub">${esc(sub)}</div>
      </div>
      <span class="mob-ctx-go">›</span>
    </button>`;
  };

  if (ctx === 'people') {
    sectionTitle = '优先结果 · 人物';
    hideQuickKind = 'person';
    const seen = new Set();
    const list = [];
    for (const p of (state.people || [])) {
      if (!state.settings.showHidden && p.hidden) continue;
      if (matchText(p.name)) {
        seen.add(p.id);
        list.push(p);
      }
    }
    for (const qp of (qe.people || [])) {
      if (seen.has(qp.id)) continue;
      const full = (state.people || []).find(x => x.id === qp.id);
      if (full && (state.settings.showHidden || !full.hidden)) {
        seen.add(full.id);
        list.push(full);
      }
    }
    list.sort((a, b) => {
      const ae = String(a.name || '').toLowerCase() === ql ? 1 : 0;
      const be = String(b.name || '').toLowerCase() === ql ? 1 : 0;
      if (ae !== be) return be - ae;
      return ((b.photos && b.photos.length) || 0) - ((a.photos && a.photos.length) || 0);
    });
    for (const p of list.slice(0, 12)) {
      const cnt = (p.photos || []).filter(id => { const m = mediaById.get(id); return m && !m.trashed; }).length;
      const cov = p.cover || ((p.photos || []).find(id => { const m = mediaById.get(id); return m && !m.trashed; }));
      cards.push(cardHTML({
        type: 'person', id: p.id, title: p.name || '未命名人物', sub: `${cnt} 张照片`,
        imgSrc: cov ? avatarUrl(p.id, cov) : '', fallbackSrc: cov ? thumbUrl(cov) : '', iconText: '👤', isAvatar: true
      }));
    }
    if (list.length && photos.length) {
      const hitSet = new Set(list.map(p => p.id));
      const inHit = [], rest = [];
      for (const m of photos) {
        const has = hitSet.has(m.person) || hitSet.has(m.aiPerson) || (Array.isArray(m.aiPeople) && m.aiPeople.some(pid => hitSet.has(pid)));
        (has ? inHit : rest).push(m);
      }
      if (inHit.length) orderedPhotos = [...inHit, ...rest];
    }
  } else if (ctx === 'album') {
    sectionTitle = '优先结果 · 相册';
    hideQuickKind = 'album';
    const userAlbums = (state.albums || []).filter(a => !a.rule || a.rule.type !== 'folder');
    const matched = userAlbums.filter(a => matchText(a.name));
    const matchedIds = new Set(matched.map(a => a.id));
    for (const qa of (qe.albums || [])) {
      if (!matchedIds.has(qa.id)) {
        const full = userAlbums.find(x => x.id === qa.id);
        if (full) { matched.push(full); matchedIds.add(full.id); }
      }
    }
    for (const a of matched.slice(0, 12)) {
      const validIds = (a.photos || []).filter(id => { const m = mediaById.get(id); return m && !m.trashed; });
      const cov = (a.cover && validIds.includes(a.cover)) ? a.cover : validIds[0];
      cards.push(cardHTML({
        type: 'album', id: a.id, title: a.name, sub: `${validIds.length} 项`,
        imgSrc: cov ? thumbUrl(cov) : '', iconText: '🖼️'
      }));
    }
    if (matched.length && photos.length) {
      const photoSet = new Set();
      for (const a of matched) for (const id of (a.photos || [])) photoSet.add(id);
      const inHit = [], rest = [];
      for (const m of photos) (photoSet.has(m.id) ? inHit : rest).push(m);
      if (inHit.length) orderedPhotos = [...inHit, ...rest];
    }
  } else if (ctx === 'places') {
    sectionTitle = '优先结果 · 地点';
    hideQuickKind = 'place';
    const seen = new Set();
    const list = [];
    if (_placesData && Array.isArray(_placesData.groups)) {
      for (const g of _placesData.groups) {
        if (matchText(g.name) || matchText(g.province) || matchText(`${g.province}${g.name}`)) {
          seen.add(g.key);
          list.push(g);
        }
      }
    } else if (!window._mobPlacesPrefetching) {
      window._mobPlacesPrefetching = true;
      getPlacesData().then(() => {
        window._mobPlacesPrefetching = false;
        if (state.view === 'places' && state.search && state.search.trim()) render();
      }).catch(() => { window._mobPlacesPrefetching = false; });
    }
    for (const qp of (qe.places || [])) {
      if (!seen.has(qp.key)) {
        seen.add(qp.key);
        list.push({ key: qp.key, name: qp.name, province: qp.province, ids: [], count: qp.count, cover: qp.cover });
      }
    }
    for (const g of list.slice(0, 12)) {
      const cov = g.cover || (g.ids && g.ids[0]) || '';
      const cnt = (g.ids && g.ids.length) || g.count || 0;
      cards.push(cardHTML({
        type: 'place', id: g.key, title: g.name, sub: `${g.province ? g.province + ' · ' : ''}${cnt} 张照片`,
        imgSrc: cov ? thumbUrl(cov) : '', iconText: '📍'
      }));
    }
  } else if (ctx === 'folder') {
    sectionTitle = '优先结果 · 文件夹';
    const folders = (state.albums || []).filter(a => a.rule && a.rule.type === 'folder');
    const matched = folders.filter(a => matchText(a.name) || matchText(a.rule && a.rule.sub));
    for (const a of matched.slice(0, 12)) {
      const validIds = (a.photos || []).filter(id => { const m = mediaById.get(id); return m && !m.trashed; });
      if (!validIds.length) continue;
      const cov = (Array.isArray(a.covers) && a.covers.find(id => validIds.includes(id))) || a.cover || validIds[0];
      const subPath = a.rule && a.rule.sub ? a.rule.sub : '';
      const disp = subPath ? subPath.split('/').pop() : a.name;
      cards.push(cardHTML({
        type: 'folder', id: a.id, title: disp || a.name, sub: `${validIds.length} 项${subPath && subPath.includes('/') ? ' · ' + subPath : ''}`,
        imgSrc: cov ? thumbUrl(cov) : '', iconText: '📁'
      }));
    }
    if (matched.length && photos.length) {
      const photoSet = new Set();
      for (const a of matched) for (const id of (a.photos || [])) photoSet.add(id);
      const inHit = [], rest = [];
      for (const m of photos) (photoSet.has(m.id) ? inHit : rest).push(m);
      if (inHit.length) orderedPhotos = [...inHit, ...rest];
    }
  } else if (ctx === 'category') {
    sectionTitle = '优先结果 · 智能分类';
    hideQuickKind = 'scene';
    for (const c of CATEGORIES) {
      if (!matchText(c.name) && !matchText(c.key)) continue;
      const list = activeMedia.filter(m => matchesCategoryKey(m, c.key));
      if (!list.length) continue;
      cards.push(cardHTML({
        type: 'cat-media', id: c.key, title: c.name, sub: `${list.length} 项`,
        imgSrc: list[0] ? thumbUrl(list[0].id) : '', iconText: '✨'
      }));
    }
    const sceneMap = new Map();
    for (const m of activeMedia) {
      if (!Array.isArray(m.aiScenes) || !m.aiScenes.length) continue;
      for (const rawL of m.aiScenes) {
        const label = canonicalSceneLabel(rawL);
        if (!label || !matchText(label)) continue;
        if (!sceneMap.has(label)) sceneMap.set(label, []);
        sceneMap.get(label).push(m);
      }
    }
    const sceneList = Array.from(sceneMap.entries()).sort((a, b) => b[1].length - a[1].length);
    for (const [label, list] of sceneList.slice(0, 10)) {
      const customId = state.sceneCovers && state.sceneCovers[label];
      const covId = (customId && list.some(x => x.id === customId)) ? customId : list[0].id;
      cards.push(cardHTML({
        type: 'scene', id: label, title: label, sub: `AI 场景 · ${list.length} 张`,
        imgSrc: covId ? thumbUrl(covId) : '', iconText: SCENE_ICONS[label] || '✨'
      }));
    }
  } else if (ctx === 'tags') {
    sectionTitle = '优先结果 · 标签';
    hideQuickKind = 'tag';
    const matched = (state.tags || []).filter(t => matchText(t.name));
    for (const t of matched.slice(0, 12)) {
      const list = activeMedia.filter(m => (m.tags || []).includes(t.id));
      const covId = (t.cover && list.some(x => x.id === t.cover)) ? t.cover : (list[0] ? list[0].id : '');
      cards.push(cardHTML({
        type: 'tag', id: t.id, title: t.name, sub: `${list.length} 项`,
        imgSrc: covId ? thumbUrl(covId) : '', dotColor: t.color || '#2f80ed'
      }));
    }
    if (matched.length && photos.length) {
      const tagIds = new Set(matched.map(t => t.id));
      const inHit = [], rest = [];
      for (const m of photos) ((m.tags || []).some(tid => tagIds.has(tid)) ? inHit : rest).push(m);
      if (inHit.length) orderedPhotos = [...inHit, ...rest];
    }
  } else if (ctx === 'memories') {
    sectionTitle = '优先结果 · 回忆';
    const mems = buildMemoriesList();
    mems.forEach((mem, idx) => {
      if (matchText(mem.title) || matchText(mem.sub) || matchText(String(mem.year || ''))) {
        const cov = mem.cover || (mem.photos && mem.photos[0]);
        cards.push(cardHTML({
          type: 'memory', id: String(idx), title: mem.title, sub: `${mem.sub || ''} · ${(mem.photos || []).length} 项`,
          imgSrc: cov ? thumbUrl(cov.id) : '', iconText: '🎞️'
        }));
      }
    });
  } else if (ctx === 'favorite' && photos.length) {
    const favs = photos.filter(m => m.favorite);
    const others = photos.filter(m => !m.favorite);
    if (favs.length) {
      orderedPhotos = [...favs, ...others];
      extraPhotoSectionHTML = `<div class="mob-ctx-scope-pill">⭐ 优先展示收藏中的 ${favs.length} 项</div>`;
    }
  } else if (ctx === 'video' && photos.length) {
    const vids = photos.filter(m => isVideoItem(m));
    const others = photos.filter(m => !isVideoItem(m));
    if (vids.length) {
      orderedPhotos = [...vids, ...others];
      extraPhotoSectionHTML = `<div class="mob-ctx-scope-pill">🎬 优先展示视频中的 ${vids.length} 项</div>`;
    }
  } else if (ctx === 'trash') {
    const trashedHits = state.media.filter(m => m.trashed && (matchText(m.name) || matchText(m.date) || matchText(m.rel)));
    if (trashedHits.length) {
      extraPhotoSectionHTML = `<div class="mob-ctx-scope-pill">🗑️ 回收站内匹配 ${trashedHits.length} 项</div>`;
      orderedPhotos = [...trashedHits, ...photos.filter(m => !m.trashed)];
    }
  }

  let html = '';
  if (cards.length) {
    html = `<div class="mob-ctx-priority">
      <div class="mob-ctx-head"><span>${esc(sectionTitle)}</span><small>${cards.length} 项</small></div>
      <div class="mob-ctx-list">${cards.join('')}</div>
    </div>`;
  }
  if (extraPhotoSectionHTML) html += extraPhotoSectionHTML;
  return { html, orderedPhotos, hideQuickKind, hasAny: cards.length > 0 || !!extraPhotoSectionHTML };
}

function renderSearchView(photos) {
  const q = state.search.trim();
  const sr = state.searchResult && state.searchResult.query === q ? state.searchResult : null;
  const CHIP_PREFIX = { time: '时间', tod: '时段', place: '地点', person: '人物', scene: '场景', visual: '画面', attr: '类型' };
  const mobCtx = buildMobileContextPriority(q, sr, photos);
  const displayPhotos = mobCtx.orderedPhotos || photos;

  const chips = (sr && sr.parsed && Array.isArray(sr.parsed.chips)) ? sr.parsed.chips : [];
  const chipsHTML = chips.length
    ? `<div class="search-chips">${chips.map(c =>
        `<span class="search-chip t-${esc(c.type || 'attr')}">${esc(CHIP_PREFIX[c.type] || '') ? esc(CHIP_PREFIX[c.type]) + '：' : ''}${esc(c.label)}</span>`
      ).join('')}</div>`
    : `<span class="search-chip t-attr">关键词：${esc(q)}</span>`;

  const showSortToggle = !!(sr && sr.sortMode === 'relevance' && displayPhotos.length > 1);
  const sortHTML = showSortToggle ? `<div class="search-sort-seg">
    <button type="button" data-ssort="relevance" class="${state.searchSort !== 'date' ? 'on' : ''}">按相关度</button>
    <button type="button" data-ssort="date" class="${state.searchSort === 'date' ? 'on' : ''}">按时间</button>
  </div>` : '';

  const headHTML = `<div class="search-head">
    <div class="search-head-left">
      <span class="search-head-label">已理解</span>
      ${chipsHTML}
    </div>
    <div class="search-head-right">
      ${sortHTML}
      <button type="button" class="tool-btn" id="searchClearBtn" style="height:26px;padding:0 10px;font-size:11px">清除搜索</button>
    </div>
  </div>`;

  // 快捷直达实体（人物 / 城市 / AI 场景 / 相册 / 标签）
  let entitiesHTML = '';
  const qe = sr && sr.quickEntities;
  if (qe) {
    const pills = [];
    if (mobCtx.hideQuickKind !== 'person') {
      for (const p of (qe.people || [])) {
        const av = p.cover ? `<img src="${avatarUrl(p.id, p.cover)}" onerror="this.onerror=null;this.src='${thumbUrl(p.cover)}'">` : '';
        pills.push(`<button type="button" class="search-ent-pill" data-ent-type="person" data-ent-id="${esc(p.id)}">${av}<span>${esc(p.name)}</span><span class="ent-tag">人物 · ${p.count}</span></button>`);
      }
    }
    if (mobCtx.hideQuickKind !== 'place') {
      for (const pl of (qe.places || [])) {
        pills.push(`<button type="button" class="search-ent-pill" data-ent-type="place" data-ent-id="${esc(pl.key)}"><span>📍 ${esc(pl.province)} · ${esc(pl.name)}</span><span class="ent-tag">地点 · ${pl.count}</span></button>`);
      }
    }
    if (mobCtx.hideQuickKind !== 'scene') {
      for (const sc of (qe.scenes || [])) {
        pills.push(`<button type="button" class="search-ent-pill" data-ent-type="scene" data-ent-id="${esc(sc.label)}"><span>✨ ${esc(sc.label)}</span><span class="ent-tag">场景 · ${sc.count}</span></button>`);
      }
    }
    if (mobCtx.hideQuickKind !== 'album') {
      for (const al of (qe.albums || [])) {
        pills.push(`<button type="button" class="search-ent-pill" data-ent-type="album" data-ent-id="${esc(al.id)}"><span>🖼 ${esc(al.name)}</span><span class="ent-tag">相册 · ${al.count}</span></button>`);
      }
    }
    if (mobCtx.hideQuickKind !== 'tag') {
      for (const tg of (qe.tags || [])) {
        pills.push(`<button type="button" class="search-ent-pill" data-ent-type="tag" data-ent-id="${esc(tg.id)}"><span>🏷 ${esc(tg.name)}</span><span class="ent-tag">标签</span></button>`);
      }
    }
    if (pills.length) entitiesHTML = `<div class="search-entities">${pills.join('')}</div>`;
  }

  // 若用户执行了画面自然语言检索，但当前候选范围内仍有照片未完成「AI 识别场景」，温和提示并给出一键入口
  let coverageHTML = '';
  if (sr && sr.parsed && sr.parsed.visualQuery && sr.stats && sr.stats.unvectorizedInScope > 0) {
    const unvec = sr.stats.unvectorizedInScope;
    const vec = sr.stats.vectorizedInScope;
    const msg = vec === 0
      ? `当前范围内的 ${unvec} 张照片尚未完成「AI 识别场景」，暂时只能按拍摄时间/地点/人脸元数据匹配；完成场景识别后即可按画面内容精准查找。`
      : `当前范围内还有 ${unvec} 张照片尚未完成「AI 识别场景」（已识别 ${vec} 张），补全识别后语义搜索结果会更完整。`;
    coverageHTML = `<div class="search-coverage-tip"><span>💡 ${msg}</span><button type="button" id="searchRunScenes">立即识别场景</button></div>`;
  }

  let bodyHTML = '';
  if (state.searchLoading && !sr) {
    bodyHTML = `<div class="search-loading">正在理解查询并检索相册…</div>`;
  } else if (displayPhotos.length) {
    const gridTitle = mobCtx.html ? `<div class="mob-ctx-photos-head">相关照片与视频（${displayPhotos.length}）</div>` : '';
    bodyHTML = gridTitle + renderPhotoGrid(displayPhotos);
  } else if (!mobCtx.hasAny) {
    bodyHTML = `<div class="search-empty">
      <b>未找到与「${esc(q)}」匹配的照片</b>
      <div>可以尝试组合时间、地点、人物或画面描述进行搜索，例如：</div>
      <div class="search-examples">
        <button type="button" data-sq="甘孜">甘孜</button>
        <button type="button" data-sq="小孩">小孩</button>
        <button type="button" data-sq="人物2">人物2</button>
        <button type="button" data-sq="2022年某个黄昏在海边散步的人">2022年某个黄昏在海边散步的人</button>
        <button type="button" data-sq="海边">海边</button>
        <button type="button" data-sq="夜景">夜景</button>
      </div>
    </div>`;
  }

  $viewRoot.innerHTML = mobCtx.html + headHTML + entitiesHTML + coverageHTML + bodyHTML;

  const clr = $('#searchClearBtn', $viewRoot);
  if (clr) clr.onclick = () => { if (window._clearGlobalSearch) window._clearGlobalSearch(); };
  $$('[data-ssort]', $viewRoot).forEach(b => b.onclick = () => {
    state.searchSort = b.dataset.ssort;
    render();
  });
  const runSc = $('#searchRunScenes', $viewRoot);
  if (runSc) runSc.onclick = () => { runAI('scenes'); };
  $$('[data-sq]', $viewRoot).forEach(b => b.onclick = () => {
    if (window._runQuickSearch) window._runQuickSearch(b.dataset.sq);
  });
  $$('.mob-ctx-card', $viewRoot).forEach(b => b.onclick = async () => {
    const t = b.dataset.mobCtxType, id = b.dataset.mobCtxId;
    if (window._clearGlobalSearch) window._clearGlobalSearch();
    if (t === 'person') { state.view = 'people'; state.cardOwner = id; pushMobileHistory('detail'); }
    else if (t === 'album') { state.view = 'album'; state.cardOwner = id; pushMobileHistory('detail'); }
    else if (t === 'place') { await getPlacesData(); state.view = 'places'; state.placesMode = 'city'; state.cardOwner = 'city:' + id; pushMobileHistory('detail'); }
    else if (t === 'folder') {
      const al = state.albums.find(x => x.id === id);
      const lib = al && al.rule ? state.libs.find(l => l.id === al.rule.libId) : null;
      state.view = 'folder';
      state.folderPath = (state.libs.length > 1) ? '__all__' : (lib ? lib.path : (state.libs[0] ? state.libs[0].path : null));
      state.folderAlbumId = id;
      pushMobileHistory('detail');
    }
    else if (t === 'cat-media') { state.view = 'category'; state.cardOwner = id; pushMobileHistory('detail'); }
    else if (t === 'scene') { state.view = 'category'; state.cardOwner = 'scene:' + id; pushMobileHistory('detail'); }
    else if (t === 'tag') { state.view = 'tags'; state.cardOwner = id; pushMobileHistory('detail'); }
    else if (t === 'memory') { state.view = 'memories'; render(); openMemoryViewer(Number(id) || 0, 0); return; }
    render();
    $content.scrollTop = 0;
  });
  $$('.search-ent-pill', $viewRoot).forEach(b => b.onclick = async () => {
    const t = b.dataset.entType, id = b.dataset.entId;
    if (window._clearGlobalSearch) window._clearGlobalSearch();
    if (t === 'person') { state.view = 'people'; state.cardOwner = id; }
    else if (t === 'place') {
      await getPlacesData();
      state.view = 'places'; state.placesMode = 'city'; state.cardOwner = 'city:' + id;
    }
    else if (t === 'scene') { state.view = 'category'; state.cardOwner = 'scene:' + id; }
    else if (t === 'album') { state.view = 'album'; state.cardOwner = id; }
    else if (t === 'tag') { state.view = 'tags'; state.cardOwner = id; }
    render();
    $content.scrollTop = 0;
  });

  if (displayPhotos.length) {
    bindPhotos();
    bindTimelineMore();
  }
}

/** 时间轴的格子尺寸(--cell)与每天列数(--cols)是按容器宽度算好后写死进 DOM 的。
 *  窗口全屏/缩放、缩略图密度变化后必须重新渲染才能按新宽度铺满；重渲染前后保持滚动位置，
 *  避免跳回顶部。仅当前正在显示时间轴(.tl-flow)时才处理，其余视图不受影响。 */
let tlRefreshTimer = null;
function refreshTimelineLayout(delay = 0) {
  clearTimeout(tlRefreshTimer);
  tlRefreshTimer = setTimeout(() => {
    if (!$('.tl-flow', $viewRoot)) return;
    const top = $content.scrollTop;
    render();
    $content.scrollTop = top;
  }, delay);
}

function bindTimelineMore() {
  const tlSentinel = $('#tlSentinel');
  const gridSentinel = $('#gridSentinel');
  if (typeof IntersectionObserver === 'undefined') return;
  if (tlSentinel) {
    tlObserver = new IntersectionObserver(entries => {
      if (!entries[0].isIntersecting) return;
      const all = currentPhotos().length;
      if (state.timelineLimit >= all) return;
      const top = $content.scrollTop;
      state.timelineLimit = Math.min(all, state.timelineLimit + 300);
      render();
      $content.scrollTop = top;
    }, { root: $content, rootMargin: '600px' });
    tlObserver.observe(tlSentinel);
  } else if (gridSentinel && Array.isArray(_activeGridPhotos)) {
    // 网格分页增量追加：直接向现有 .photo-grid 尾部插入节点，绝不销毁重绘已有缩略图
    tlObserver = new IntersectionObserver(entries => {
      if (!entries[0].isIntersecting) return;
      const gridEl = $('.photo-grid', $viewRoot);
      if (!gridEl || !Array.isArray(_activeGridPhotos)) return;
      const cur = Number(gridEl.dataset.rendered) || 0;
      if (cur >= _activeGridPhotos.length) {
        gridSentinel.remove();
        return;
      }
      const next = Math.min(_activeGridPhotos.length, cur + 300);
      const chunk = _activeGridPhotos.slice(cur, next).map(photoHTML).join('');
      gridEl.insertAdjacentHTML('beforeend', chunk);
      gridEl.dataset.rendered = String(next);
      if (next >= _activeGridPhotos.length) {
        gridSentinel.remove();
        if (tlObserver) { tlObserver.disconnect(); tlObserver = null; }
      }
    }, { root: $content, rootMargin: '800px' });
    tlObserver.observe(gridSentinel);
  }
}

function renderPhotoGrid(photos, natural = false, fixedCols = 0, withYearRail = false) {
  if (!photos.length) { _activeGridPhotos = null; return emptyInline(); }
  const m = computeUnifiedMediaMetrics(withYearRail);
  const cols = fixedCols || m.cols;
  const style = fixedCols
    ? `--grid-cols:${cols};--cell:${m.cell}px;`
    : `--grid-cols:${cols};--cell:${m.cell}px;--grid-cell:${m.cellExpr};--grid-w:${m.availW}px;`;
  const fixedAttr = fixedCols ? ` data-fixed-cols="${fixedCols}"` : '';
  // 大图库分页首屏只渲染前 300 张，滚动到底部由 IntersectionObserver 原地追加，彻底避免卡顿白屏
  const initialLimit = Math.max(300, state.timelineLimit || 300);
  const shown = photos.length > initialLimit ? photos.slice(0, initialLimit) : photos;
  _activeGridPhotos = photos.length > shown.length ? photos : null;
  const sentinel = _activeGridPhotos ? '<div id="gridSentinel" style="height:1px"></div>' : '';
  return `<div class="photo-grid density-${m.lvl}${withYearRail ? ' with-year-rail' : ''}${natural ? ' natural' : ''}" style="${style}" data-rendered="${shown.length}"${fixedAttr}>${shown.map(photoHTML).join('')}</div>${sentinel}`;
}

/* ============ 时间轴右侧年份导航条 ============
 * 年份/月份刻度按各月照片数在全部照片中的占比分布（照片多的月份间距更大）。
 * 滚动时游标显示当前年月；鼠标移到轴上显示指针位置对应的年月。 */
let yearRailData = null;   // { points:[{y,m,frac}], years:[{y,frac,labelFrac}], total }
let yearRailHover = false; // 鼠标是否悬停在年份轴上
let yearRailJumpLock = false; // 点击跳转后短暂锁定，避免滚动事件覆盖游标
const YR_MIN_GAP = 0.03;   // 相邻年份标签最小间距（frac 约等于轴高的 3%，避免数字重叠）

function buildYearRailData(photos) {
  // 阶段 1 首屏引导期间直接使用主进程预聚合的全库年月计数，首帧即呈现完整年份轴
  let entries;
  if (_bootHydrating && _bootYearRailCounts && state.view === 'timeline' && !state.search && !state.semanticSearch && state.sort !== 'date-asc') {
    entries = _bootYearRailCounts;
  } else {
    const ym = new Map(); // (year * 100 + month) -> count
    for (let i = 0; i < photos.length; i++) {
      const s = photos[i].date;
      if (typeof s === 'string' && s.length >= 7 && s.charCodeAt(4) === 45) {
        const y = (s.charCodeAt(0) - 48) * 1000 + (s.charCodeAt(1) - 48) * 100 + (s.charCodeAt(2) - 48) * 10 + (s.charCodeAt(3) - 48);
        const mo = (s.charCodeAt(5) - 48) * 10 + (s.charCodeAt(6) - 48);
        if (y >= 1970 && y <= 2100 && mo >= 1 && mo <= 12) {
          const key = y * 100 + mo;
          ym.set(key, (ym.get(key) || 0) + 1);
          continue;
        }
      }
      const d = new Date(s);
      if (isNaN(d)) continue;
      const key = d.getFullYear() * 100 + (d.getMonth() + 1);
      ym.set(key, (ym.get(key) || 0) + 1);
    }
    if (!ym.size) { yearRailData = null; return; }
    const asc = state.sort === 'date-asc';
    entries = Array.from(ym.entries())
      .sort((a, b) => asc ? (a[0] - b[0]) : (b[0] - a[0]))
      .map(([k, cnt]) => [Math.floor(k / 100), k % 100, cnt]);
  }
  if (!entries.length) { yearRailData = null; return; }
  let total = 0;
  for (let i = 0; i < entries.length; i++) total += entries[i][2];
  const points = [], years = [];
  let acc = 0, lastYear = null;
  for (let i = 0; i < entries.length; i++) {
    const [y, mo, count] = entries[i];
    const midFrac = (acc + count / 2) / total;   // 该月在轴上的中心位置
    points.push({ y, m: mo, frac: midFrac, start: acc / total, end: (acc + count) / total });
    if (y !== lastYear) { years.push({ y, frac: midFrac }); lastYear = y; }
    acc += count;
  }
  // 年份标签防重叠：按占比分布后，照片少的相邻年份会挤在一起。
  // 用 labelFrac 单独存标签显示位置：正向推开保证最小间距，超界再反向压回，
  // 整体仍尽量贴近原占比（points.frac 不变，游标/定位不受影响）。
  years.forEach(y => { y.labelFrac = y.frac; });
  if (years.length > 1) {
    for (let i = 1; i < years.length; i++) {
      const min = years[i - 1].labelFrac + YR_MIN_GAP;
      if (years[i].labelFrac < min) years[i].labelFrac = min;
    }
    // 若末尾被推出 1，从后往前压回，保证仍在轴内且不低于最小间距
    const over = years[years.length - 1].labelFrac - 1;
    if (over > 0) {
      for (let i = years.length - 1; i >= 0; i--) {
        years[i].labelFrac -= over;
        if (i > 0 && years[i].labelFrac - years[i - 1].labelFrac < YR_MIN_GAP) {
          years[i].labelFrac = years[i - 1].labelFrac + YR_MIN_GAP;
        }
      }
    }
    if (years[0].labelFrac < 0) {
      const shift = -years[0].labelFrac;
      years.forEach(y => { y.labelFrac += shift; });
    }
  }
  yearRailData = { points, years, total };
}

/** 生成年份轴 HTML（游标元素固定存在，位置由 JS 更新）。 */
function renderYearRailHTML() {
  const d = yearRailData;
  if (!d || !d.years.length) return '';
  const dots = d.points.map(p =>
    `<i class="yr-dot" style="top:${(p.frac * 100).toFixed(2)}%" data-frac="${p.frac.toFixed(4)}" data-y="${p.y}" data-m="${p.m}"></i>`).join('');
  const labels = d.years.map(y =>
    `<span class="yr-year" style="top:${((y.labelFrac != null ? y.labelFrac : y.frac) * 100).toFixed(2)}%" data-frac="${(y.labelFrac != null ? y.labelFrac : y.frac).toFixed(4)}" data-y="${y.y}">${y.y}</span>`).join('');
  return `<div class="year-rail" id="yearRail">
    <div class="yr-track">${dots}${labels}
      <div class="yr-cursor" id="yrCursor"><span class="yr-bubble" id="yrBubble"></span><span class="yr-line"></span></div>
    </div>
  </div>`;
}

/** 按轴上的比例 frac(0~1) 找最近的年月。 */
function yearAtFrac(frac) {
  const pts = yearRailData && yearRailData.points;
  if (!pts || !pts.length) return null;
  let best = pts[0], bd = Infinity;
  for (const p of pts) { const d = Math.abs(p.frac - frac); if (d < bd) { bd = d; best = p; } }
  return best;
}

/** 按年月精确找轴上位置；找不到该月时退回该年最近月。 */
function fracAtYM(year, month) {
  const pts = yearRailData && yearRailData.points;
  if (!pts || !pts.length) return null;
  let sameYear = pts.filter(p => p.y === year);
  if (!sameYear.length) return null;
  let hit = sameYear.find(p => p.m === month);
  if (hit) return hit;
  // 取该年内离目标月最近的
  return sameYear.reduce((a, b) => Math.abs(b.m - month) < Math.abs(a.m - month) ? b : a);
}

/** 点击年份轴：跳到目标年月对应的照片位置。
 *  目标年月可能尚未渲染（首屏只加载部分），先按需扩展 timelineLimit 再滚动定位。 */
function jumpToYearRailPoint(y, m) {
  if (!yearRailData) return;
  const pt = fracAtYM(y, m);
  if (!pt) return;
  const photos = currentPhotos();
  const doScroll = () => {
    // 定位到该年月的第一个锚点（时间轴=天组，网格=该月首张照片）；无精确匹配取更近的旧月
    const key = `${pt.y}-${pt.m}`;
    const anchors = yearRailAnchors();
    let target = anchors.find(a => a.ym === key);
    if (!target) target = anchors.find(a => a.ym < key) || anchors[anchors.length - 1];
    if (target) {
      const top = target.el.getBoundingClientRect().top - $content.getBoundingClientRect().top + $content.scrollTop;
      $content.scrollTop = Math.max(0, top - 6);
    }
    // 锁定游标在目标年月，短暂忽略滚动同步（scrollTop 变化会触发 update）
    yearRailHover = false;
    yearRailJumpLock = true;
    setYearRailCursor(pt.frac, pt.y, pt.m);
    setTimeout(() => { yearRailJumpLock = false; }, 250);
  };
  // 网格视图点击年份轴时，若目标年月尚未增量渲染，先按需扩展网格再滚动
  const gridEl = $('.photo-grid', $viewRoot);
  if (!gridEl) {
    const need = Math.ceil(pt.end * yearRailData.total) + 30;
    if (state.timelineLimit < need) {
      state.timelineLimit = Math.min(photos.length, need);
      yearRailHover = false;
      render();
    }
  } else if (Array.isArray(_activeGridPhotos)) {
    const need = Math.min(_activeGridPhotos.length, Math.ceil(pt.end * yearRailData.total) + 60);
    const cur = Number(gridEl.dataset.rendered) || 0;
    if (cur < need) {
      gridEl.insertAdjacentHTML('beforeend', _activeGridPhotos.slice(cur, need).map(photoHTML).join(''));
      gridEl.dataset.rendered = String(need);
      if (need >= _activeGridPhotos.length) { const gs = $('#gridSentinel'); if (gs) gs.remove(); }
    }
  }
  doScroll();
}

/** 年份轴定位锚点：返回 [{el, ym}]，按视觉先后顺序。
 *  时间轴用「天组」，网格用「照片」（每个年月取首张，避免同月大量照片拖慢滚动定位）。 */
function yearRailAnchors() {
  const dayGroups = $$('.tl-day-group[data-ym]', $viewRoot);
  if (dayGroups.length) return dayGroups.map(el => ({ el, ym: el.dataset.ym }));
  const photos = $$('.photo-grid .photo[data-ym]', $viewRoot);
  const seen = new Set(), out = [];
  for (const el of photos) {
    if (seen.has(el.dataset.ym)) continue;
    seen.add(el.dataset.ym);
    out.push({ el, ym: el.dataset.ym });
  }
  return out;
}

/** 更新游标位置与气泡文字。frac 为轴比例；year/m 为空时按 frac 推算。 */
function setYearRailCursor(frac, year, month) {
  const cur = $('#yrCursor'), bub = $('#yrBubble');
  if (!cur || !bub) return;
  const p = Math.max(0, Math.min(1, frac));
  cur.style.top = (p * 100).toFixed(2) + '%';
  // 游标贴近轴顶端（查看最新照片）时，气泡翻到游标下方，避免顶进工具栏被遮挡
  bub.classList.toggle('below', p < 0.06);
  bub.textContent = (year != null && month != null) ? `${year}年${month}月` : (() => {
    const hit = yearAtFrac(p); return hit ? `${hit.y}年${hit.m}月` : '';
  })();
}

/** 滚动时间轴时：找到视口顶部第一个可见的天组，按其日期把游标移到对应年月。
 *  这样不受「首屏只渲染300张」限制，滚动加载后也能准确定位到更早年份。 */
function updateYearRailOnScroll() {
  if (!yearRailData || yearRailHover || yearRailJumpLock) return;
  const anchors = yearRailAnchors();
  if (!anchors.length) return;
  const top = $content.getBoundingClientRect().top;
  let target = null;
  for (const a of anchors) {
    const r = a.el.getBoundingClientRect();
    if (r.bottom > top + 4) { target = a; break; } // 视口顶部第一个仍可见的锚点
  }
  if (!target) target = anchors[anchors.length - 1];
  const [y, m] = target.ym.split('-').map(Number);
  const hit = fracAtYM(y, m);
  if (hit) setYearRailCursor(hit.frac, hit.y, hit.m);
}

function renderTimeline(photos) {
  if (!photos.length) return emptyInline();
  const isFlatSort = state.sort !== 'date-desc' && state.sort !== 'date-asc';
  // 构建年份轴数据（按文件大小/名称排序时不按年份分组，隐藏年份轴）
  if (!isFlatSort) buildYearRailData(photos);
  else yearRailData = null;
  const showRail = !isFlatSort && (state.view === 'timeline' || state.view === 'favorite' || state.view === 'video') && yearRailData && yearRailData.years.length > 1;
  if (!showRail) yearRailData = null;
  // 大图库先渲染首屏，滚动到底部再继续加载，避免一次性创建上万个节点白屏。
  const shown = photos.slice(0, state.timelineLimit || 300);

  // 使用与网格视图完全一致的 availW / cols / cellExpr，切换紧凑↔网格时照片左右位置零偏移
  const { cellExpr, gap, cols: perRow, availW: flowW } = computeUnifiedMediaMetrics(!!yearRailData);
  const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  let html = '';
  if (isFlatSort) {
    html += `<div class="view-subbar">共 ${photos.length} 项</div>`;
  }
  html += `<div class="tl-flow" style="width:${flowW}px;--cell:${cellExpr};--gap:${gap}px">`;
  if (isFlatSort) {
    const cols = Math.min(shown.length, perRow);
    html += `<section class="tl-day-group tl-first-row" style="--cols:${cols}">
      <div class="tl-cells">${shown.map(photoHTML).join('')}</div>
    </section>`;
  } else {
    const dayMap = new Map();
    for (const m of shown) {
      const d = new Date(m.date);
      const key = isNaN(d) ? '未知日期' : `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
      if (!dayMap.has(key)) dayMap.set(key, []);
      dayMap.get(key).push(m);
    }
    let firstRow = true, rowUsedCols = 0;
    for (const [key, items] of dayMap) {
      const cols = Math.min(items.length, perRow);
      if (firstRow && rowUsedCols > 0 && rowUsedCols + cols > perRow) firstRow = false;
      const d = new Date(items[0].date);
      const label = isNaN(d) ? key : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${WEEK[d.getDay()]}`;
      const ymAttr = isNaN(d) ? '' : ` data-ym="${d.getFullYear()}-${d.getMonth() + 1}"`;
      html += `<section class="tl-day-group${firstRow ? ' tl-first-row' : ''}" style="--cols:${cols}"${ymAttr}>
        <div class="tl-day-label" title="${label}">${label}</div>
        <div class="tl-cells">${items.map(photoHTML).join('')}</div>
      </section>`;
      rowUsedCols += cols;
      if (items.length > perRow) firstRow = false;
    }
  }
  html += `</div>`;
  if (shown.length < photos.length) html += '<div id="tlSentinel" style="height:1px"></div>';
  if (yearRailData) html += renderYearRailHTML();
  return html;
}

/** 已按 EXIF 方向修正的原始宽高比（w/h），供图库固定行高布局使用。未知尺寸按 3:2 横图。 */
function photoRatio(m) {
  let w = Number(m.width) || 0, h = Number(m.height) || 0;
  if (w <= 0 || h <= 0) return 1.5;
  const o = Number(m.orientation) || 1;
  if (o >= 5 && o <= 8) { const t = w; w = h; h = t; }
  return w / h;
}

/**
 * 图库时间轴（自由）：按天分组，每天一个块、日期标签在块上方，多天 flex-wrap 共用一行
 * （恢复最初想要的观感）。为保证每行右边界严格对齐，先预演 flex-wrap 分行，把每行剩余
 * 宽度按组内比例分摊到该行各组，使每行总宽恰好铺满容器 —— 这是反复"右边不齐"的根因修复。
 * 组内仍按原始宽高比 justified 排版，同一行高度一致。
 */
function renderMosaicTimeline(photos) {
  if (!photos.length) return emptyInline();
  const isFlatSort = state.sort !== 'date-desc' && state.sort !== 'date-asc';
  if (!isFlatSort) buildYearRailData(photos);
  else yearRailData = null;
  const showRail = !isFlatSort && (state.view === 'timeline' || state.view === 'favorite' || state.view === 'video') && yearRailData && yearRailData.years.length > 1;
  if (!showRail) yearRailData = null;
  const shown = photos.slice(0, state.timelineLimit || 300);

  const { cell: rowH, gap, availW } = computeUnifiedMediaMetrics(!!yearRailData);
  const dayGap = 10;      // 同一行里不同日期（天组）之间的间距
  const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  // 1) 按天分组（按文件大小/名称排序时合并为连续的自由混排流，保留原图比例横竖混排且不打乱排序顺序）
  const groups = [];
  if (isFlatSort) {
    const ratios = shown.map(photoRatio);
    const sumAll = ratios.reduce((a, b) => a + b, 0);
    const naturalW = rowH * sumAll + gap * (shown.length - 1);
    groups.push({
      items: shown, ratios, sumAll, naturalW, w: Math.min(naturalW, availW),
      label: '', ym: '', noLabel: true
    });
  } else {
    const dayMap = new Map();
    for (const m of shown) {
      const d = new Date(m.date);
      const key = isNaN(d) ? '未知日期' : `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
      if (!dayMap.has(key)) dayMap.set(key, []);
      dayMap.get(key).push(m);
    }
    for (const [key, items] of dayMap) {
      const d = new Date(items[0].date);
      const ratios = items.map(photoRatio);
      const sumAll = ratios.reduce((a, b) => a + b, 0);
      const naturalW = rowH * sumAll + gap * (items.length - 1);
      groups.push({
        items, ratios, sumAll, naturalW, w: Math.min(naturalW, availW),
        label: isNaN(d) ? key : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${WEEK[d.getDay()]}`,
        ym: isNaN(d) ? '' : `${d.getFullYear()}-${d.getMonth() + 1}`
      });
    }
  }

  // 2) 预演 flex-wrap：把天组分行。
  //    关键修复（多天共用一行严格上下对齐 + 整数像素不溢出折行）：
  //    · 多天共用一行（line.length > 1）时，全行所有日期共用同一个统一行高 lineH（不再各自独立算 h），
  //      保证同一行上不同日期的照片/视频顶边与底边像素级完全齐平；
  //    · 满行（natural 总宽 >= availW * 5/6）采用整数像素余数分配，使 ΣgroupIntW + (n-1)*dayGap === availW，
  //      彻底杜绝 Math.round 累积 +1~3px 导致最后一天意外掉到下一行。
  const lines = [];
  let line = [], lineW = 0;
  const closeLine = () => {
    if (!line.length) return;
    const multi = line.length > 1;
    const full = lineW >= availW * 5 / 6;
    if (multi) {
      const totalDayGaps = dayGap * (line.length - 1);
      const totalInnerGaps = line.reduce((s, g) => s + gap * (g.items.length - 1), 0);
      const totalRatio = line.reduce((s, g) => s + g.sumAll, 0);
      const targetPhotoW = Math.max(1, availW - totalDayGaps - totalInnerGaps);
      const sharedH = full ? Math.min(rowH * 1.08, targetPhotoW / totalRatio) : rowH;
      const intH = Math.max(40, Math.round(sharedH));
      // 先按统一行高算每张图的浮点宽度，再整行统一取整并分配余数，保证总宽精确对齐且永不超 availW
      const allWidths = [];
      let sumInt = 0;
      for (const g of line) {
        const ws = g.ratios.map(ar => Math.max(24, Math.floor(sharedH * ar)));
        for (const w of ws) sumInt += w;
        allWidths.push(ws);
      }
      if (full) {
        let diff = targetPhotoW - sumInt;
        // 正余数从宽图到窄图顺次 +1px，负余数（极少数 min 夹紧时）顺次 -1px
        const flat = [];
        for (let gi = 0; gi < allWidths.length; gi++) {
          for (let pi = 0; pi < allWidths[gi].length; pi++) flat.push({ gi, pi, w: allWidths[gi][pi] });
        }
        flat.sort((a, b) => b.w - a.w);
        let idx = 0;
        while (diff !== 0 && flat.length) {
          const item = flat[idx % flat.length];
          if (diff > 0) { allWidths[item.gi][item.pi]++; diff--; }
          else if (allWidths[item.gi][item.pi] > 24) { allWidths[item.gi][item.pi]--; diff++; }
          else break;
          idx++;
        }
      } else {
        // 非满行也确保不会因取整超出 availW
        const maxPhotoW = Math.max(1, availW - totalDayGaps - totalInnerGaps);
        let over = sumInt - maxPhotoW;
        if (over > 0) {
          for (let gi = allWidths.length - 1; gi >= 0 && over > 0; gi--) {
            for (let pi = allWidths[gi].length - 1; pi >= 0 && over > 0; pi--) {
              if (allWidths[gi][pi] > 24) { allWidths[gi][pi]--; over--; }
            }
          }
        }
      }
      for (let gi = 0; gi < line.length; gi++) {
        const g = line[gi];
        const ws = allWidths[gi];
        g.multi = true;
        g.full = full;
        g.sharedH = intH;
        g.itemWidths = ws;
        g.intW = ws.reduce((a, b) => a + b, 0) + gap * (ws.length - 1);
      }
    } else {
      const g = line[0];
      g.multi = false;
      g.full = full;
      g.intW = full ? availW : Math.min(availW, Math.round(g.w));
    }
    lines.push(line); line = []; lineW = 0;
  };
  for (const g of groups) {
    if (line.length && lineW + dayGap + g.w > availW + 0.5) {
      closeLine(); line = [g]; lineW = g.w;
    } else {
      lineW += (line.length ? dayGap : 0) + g.w;
      line.push(g);
    }
  }
  closeLine();

  // 3) 渲染（容器宽度设为 availW，首行天组加 tl-first-row 保持与紧凑/网格照片顶端严格齐平）
  let html = isFlatSort ? `<div class="view-subbar">共 ${photos.length} 项</div>` : '';
  html += `<div class="tl-flow mosaic-flow" style="width:${availW}px;--mh:${rowH}px;--gap:${gap}px;--daygap:${dayGap}px">`;
  for (let li = 0; li < lines.length; li++) {
    for (const g of lines[li]) {
      const ymAttr = g.ym ? ` data-ym="${g.ym}"` : '';
      const groupW = g.intW;
      const labelHTML = g.noLabel ? '' : `<div class="tl-day-label" title="${esc(g.label)}">${esc(g.label)}</div>`;
      html += `<section class="tl-day-group mosaic-day${li === 0 ? ' tl-first-row' : ''}" style="width:${groupW}px"${ymAttr}>${labelHTML}<div class="mosaic-rows">`;

      if (g.multi && g.itemWidths) {
        html += `<div class="mosaic-row" style="height:${g.sharedH}px">` + g.items.map((m, i) =>
          `<div class="mosaic-item" style="width:${g.itemWidths[i]}px">${photoHTML(m)}</div>`).join('') + `</div>`;
        html += `</div></section>`;
        continue;
      }

      let cur = [], sumRatio = 0;
      const flush = isLast => {
        if (!cur.length) return;
        const gaps = gap * (cur.length - 1);
        let h = (groupW - gaps) / sumRatio;
        if (!g.full) {
          h = rowH;
        } else {
          if (isLast) h = Math.min(h, rowH);
          h = Math.min(h, rowH * 1.08);
        }
        const widths = cur.map(x => Math.max(24, Math.round(h * x.ar)));
        const used = widths.reduce((a, b) => a + b, 0) + gaps;
        const remain = groupW - used;
        const shouldFill = !!g.full && (!isLast || remain <= rowH * 1.5);
        if (shouldFill) {
          const k = Math.min(widths.length, 4);
          const each = Math.floor(remain / k);
          for (let j = 0; j < k; j++) widths[widths.length - 1 - j] += each;
          widths[widths.length - 1] += remain - each * k;
        } else if (remain < 0) {
          widths[widths.length - 1] = Math.max(24, widths[widths.length - 1] + remain);
        }
        html += `<div class="mosaic-row" style="height:${Math.round(h)}px">` + cur.map((x, i) =>
          `<div class="mosaic-item" style="width:${widths[i]}px">${photoHTML(x.m)}</div>`).join('') + `</div>`;
        cur = []; sumRatio = 0;
      };
      for (let i = 0; i < g.items.length; i++) {
        const ar = g.ratios[i];
        if (cur.length) {
          const nextH = (groupW - gap * cur.length) / (sumRatio + ar);
          const reached = (sumRatio + ar) * rowH + gap * cur.length >= groupW - 0.5;
          if (reached && nextH < rowH * 0.88) {
            flush(false); cur.push({ m: g.items[i], ar }); sumRatio = ar;
            continue;
          }
          cur.push({ m: g.items[i], ar }); sumRatio += ar;
          if (reached) flush(false);
        } else {
          cur.push({ m: g.items[i], ar }); sumRatio = ar;
        }
      }
      flush(true);
      html += `</div></section>`;
    }
  }
  html += `</div>`;
  if (shown.length < photos.length) html += '<div id="tlSentinel" style="height:1px"></div>';
  if (yearRailData) html += renderYearRailHTML();
  return html;
}

function emptyInline() {
  return `<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:50vh;color:var(--text-3);gap:10px">
    <svg viewBox="0 0 24 24" width="46" height="46" fill="currentColor" opacity=".3"><path d="M10 4H4a2 2 0 00-2 2v12a2 2 0 002 2h16a2 2 0 002-2V8a2 2 0 00-2-2h-8l-2-2z"/></svg>
    <span>这里没有照片</span></div>`;
}

function photoAspect(m) {
  let w = Number(m.width) || 0, h = Number(m.height) || 0;
  if (w <= 0 || h <= 0) return '1 / 1';
  const o = Number(m.orientation) || 1;
  if (o >= 5 && o <= 8) { const t = w; w = h; h = t; }
  return `${w} / ${h}`;
}

function fmtTrashMinute(iso) {
  if (!iso) return '未知时间';
  const d = new Date(iso);
  if (isNaN(d)) return String(iso);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function photoHTML(m) {
  const sel = state.selected.has(m.id);
  const badge = isVideoItem(m)
    ? (isHdrVideo(m)
      ? `<span class="badge badge-hdr" title="${esc(hdrFormatLabel(m))} 视频">${VIDEO_ICON}HDR</span>`
      : `<span class="badge">${VIDEO_ICON}</span>`)
    : (isLivePhotoItem(m) ? `<span class="badge badge-live" title="动态照片">${LIVE_ICON}LIVE</span>` : '');
  const fav = m.favorite ? `<span class="fav-mark">${FAV_ICON}</span>` : '';
  const dt = new Date(m.date);
  const inTrash = state.view === 'trash' && !state.search.trim();
  let overlay = !isNaN(dt) ? `<span class="date-overlay">${dt.getMonth() + 1}/${dt.getDate()}</span>` : '';
  let titleAttr = '';
  if (inTrash) {
    const trashStr = fmtTrashMinute(m.trashTime || m.date);
    titleAttr = ` title="删除时间：${esc(trashStr)}"`;
    overlay = `<span class="date-overlay trash-time-overlay">删除于 ${esc(trashStr)}</span>`;
  }
  const ymAttr = !isNaN(dt) ? ` data-ym="${dt.getFullYear()}-${dt.getMonth() + 1}"` : '';
  return `<div class="photo ${sel ? 'selected' : ''}" data-id="${m.id}"${ymAttr}${titleAttr} style="--ar:${photoAspect(m)}">
    <img loading="lazy" src="${thumbUrl(m.id)}" alt="${esc(m.name)}" onerror="this.style.opacity=0">
    <span class="check"></span>${fav}${badge}${overlay}
  </div>`;
}

// 2026-12-03 性能优化：照片交互改用 $viewRoot 事件委托（只绑一次，不再给上万个 .photo 各自绑 5 个监听器）
let _photoEventsDelegated = false;
let _hoveredPhotoEl = null;
function ensurePhotoEventDelegation() {
  if (_photoEventsDelegated || !$viewRoot) return;
  _photoEventsDelegated = true;
  $viewRoot.addEventListener('mouseover', e => {
    const el = e.target && e.target.closest ? e.target.closest('.photo') : null;
    if (el === _hoveredPhotoEl) return;
    clearTimeout(hoverWarmTimer);
    if (_hoveredPhotoEl) stopHoverPlay();
    _hoveredPhotoEl = el;
    if (!el) return;
    const id = el.dataset.id;
    hoverWarmTimer = setTimeout(() => {
      const m = byId(id);
      // 仅对视频与非浏览器原生格式（HEIC/TIFF/RAW）预热服务端预览图；普通照片详情直接读原图
      if (m && !isNativeBrowserImage(m)) requestPreview(m.id, false);
    }, 220);
    clearTimeout(hoverPlayTimer);
    const pm = byId(id), kind = hoverPlayKind(pm);
    if (kind) hoverPlayTimer = setTimeout(() => startHoverPlay(el, pm, kind), 300);
  });
  $viewRoot.addEventListener('mouseleave', () => {
    _hoveredPhotoEl = null;
    clearTimeout(hoverWarmTimer);
    stopHoverPlay();
  });
  $viewRoot.addEventListener('contextmenu', e => {
    const el = e.target && e.target.closest ? e.target.closest('.photo') : null;
    if (!el) return;
    showCtxMenu(e, el.dataset.id, currentCoverTarget());
  });
  $viewRoot.addEventListener('click', e => {
    const el = e.target && e.target.closest ? e.target.closest('.photo') : null;
    if (!el) return;
    stopHoverPlay();
    const id = el.dataset.id;
    const hitCheck = !!(e.target && e.target.closest && e.target.closest('.check'));
    if (hitCheck || state.selecting || e.metaKey || e.ctrlKey || e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      if (hitCheck && !state.selecting) {
        state.selecting = true;
        const sb = $('#selectBtn'); if (sb) sb.textContent = '完成';
      }
      toggleSelect(id);
      if (hitCheck && state.selected.size === 0) {
        resetSelection();
      }
    } else {
      const list = currentPhotos();
      openLightbox(list.map(m => m.id), list.findIndex(m => m.id === id));
    }
  });
  $viewRoot.addEventListener('dblclick', e => {
    if (e.target && e.target.closest && e.target.closest('.check')) return;
    if (state.selecting) return;
    const el = e.target && e.target.closest ? e.target.closest('.photo') : null;
    if (!el) return;
    const list = currentPhotos();
    openLightbox(list.map(m => m.id), list.findIndex(m => m.id === el.dataset.id));
  });
}

function bindPhotos() {
  ensurePhotoEventDelegation();
  if ($('#gridSentinel')) bindTimelineMore();
}

/* ============================ album view ============================ */
function renderAlbumView() {
  if (state.cardOwner) {
    const al = state.albums.find(a => a.id === state.cardOwner);
    const photos = currentPhotos();
    $('#pageTitle').textContent = (al && al.name) || '相册';
    const tbBack = $('#tbPlaceBack'); if (tbBack) tbBack.style.display = '';
    $viewRoot.innerHTML = `<div class="view-subbar">${photos.length} 张照片</div>${renderPhotoGrid(photos)}`;
    bindPhotos(); return;
  }
  // 相册只显示用户自定义创建的相册；排序规则与标签一致（拍摄时间最新/最早、创建时间最新/最早）
  const userAlbums = state.albums
    .filter(a => !a.rule || a.rule.type !== 'folder')
    .map((a, idx) => {
      const activePhotos = (a.photos || []).map(id => byId(id)).filter(m => m && !m.trashed);
      let latest = '', earliest = '';
      for (const m of activePhotos) {
        if (!m.date) continue;
        if (!latest || m.date > latest) latest = m.date;
        if (!earliest || m.date < earliest) earliest = m.date;
      }
      return { a, idx, activePhotos, latest, earliest, createdAt: a.createdAt || '' };
    })
    .sort((x, y) => {
      if (state.albumSort === 'date-asc') {
        if (x.earliest !== y.earliest) {
          if (!x.earliest) return 1;
          if (!y.earliest) return -1;
          return x.earliest < y.earliest ? -1 : 1;
        }
      } else if (state.albumSort === 'created-desc') {
        if (x.createdAt !== y.createdAt) return y.createdAt < x.createdAt ? -1 : 1;
        return y.idx - x.idx;
      } else if (state.albumSort === 'created-asc') {
        if (x.createdAt !== y.createdAt) {
          if (!x.createdAt) return 1;
          if (!y.createdAt) return -1;
          return x.createdAt < y.createdAt ? -1 : 1;
        }
        return x.idx - y.idx;
      } else {
        // 默认：按相册内最新一张照片拍摄时间降序
        if (x.latest !== y.latest) return y.latest < x.latest ? -1 : 1;
      }
      return String(x.a.name || '').localeCompare(String(y.a.name || ''), 'zh-CN');
    });
  const selectingAlb = state.colSelecting === 'album';
  const cards = userAlbums.map(({ a, activePhotos }) => {
    const customCover = (a.customCover && a.cover) ? byId(a.cover) : null;
    const hasCustomCover = !!(customCover && !customCover.trashed && activePhotos.some(x => x.id === customCover.id));
    const covers = activePhotos.slice(0, 4);
    let coverHTML = `<div class="ph-icon">${FOLDER_ICON}</div>`;
    if (hasCustomCover) coverHTML = `<img loading="lazy" src="${thumbUrl(customCover.id)}">`;
    else if (covers.length >= 4) coverHTML = `<div class="card-multi">${covers.map(m => `<div><img loading="lazy" src="${thumbUrl(m.id)}"></div>`).join('')}</div>`;
    else if (covers.length) coverHTML = `<img loading="lazy" src="${thumbUrl(covers[0].id)}">`;
    const isSel = selectingAlb && state.selectedCols.has(a.id);
    const chkHTML = selectingAlb ? `<span class="person-chk">${isSel ? '✓' : ''}</span>` : '';
    return `<div class="card card-album card-col${selectingAlb ? ' selecting' : ''}${isSel ? ' selected' : ''}" data-album="${a.id}" data-col-id="${a.id}">
      <div class="card-cover">${coverHTML}${chkHTML}</div>
      <div class="card-body">
        <div class="card-title">${esc(a.name)}</div>
        <div class="card-sub">${activePhotos.length} 张照片${a.smart ? ' · 智能相册' : ''}</div>
      </div>
    </div>`;
  }).join('');
  // 左上方计数改为实际的相册数量；去掉重复的「我的相册」标题与「新建相册」按钮，缩短顶部留白
  $('#pageSub').textContent = `${userAlbums.length} 项`;
  $viewRoot.innerHTML = `<div class="card-grid">${cards || '<div style="color:var(--text-3)">还没有相册，点击右上角“新增”开始创建。</div>'}</div>`;
  $$('[data-album]', $viewRoot).forEach(card => {
    const id = card.dataset.album;
    card.addEventListener('click', () => {
      if (state.colSelecting === 'album') {
        if (state.selectedCols.has(id)) state.selectedCols.delete(id);
        else state.selectedCols.add(id);
        syncCollectionMultiBar();
        renderAlbumView();
        return;
      }
      saveOverviewScroll('album');
      state.cardOwner = id;
      state.view = 'album';
      render();
      $content.scrollTop = 0;
    });
    card.addEventListener('contextmenu', e => showAlbumCtxMenu(e, id));
  });
  syncCollectionMultiBar();
  applyPendingScrollRestore('album');
}

/* ============================ folder view ============================ */
// 多级子文件夹扁平展示：无论目录嵌套多少层，只要该文件夹「直接」包含照片/视频，就并排展示在「文件夹」视图中；
// 仅含下级子文件夹、自身无直接媒体文件的目录不显示；每个文件夹只包含其自身的直接文件，不含子文件夹内容。
function folderAlbumsFor(libId) {
  return state.albums.filter(a => a.rule && a.rule.type === 'folder' && (!libId || libId === '__all__' || a.rule.libId === libId));
}
function renderFolderView() {
  // 文件夹详情：只显示该文件夹自身的直接照片/视频
  if (state.folderPath && state.folderAlbumId) {
    const al = state.albums.find(a => a.id === state.folderAlbumId);
    const photos = currentPhotos();
    const sub = al && al.rule ? al.rule.sub : '';
    const name = sub ? sub.split('/').pop() : ((al && al.name) || '根目录');
    $('#pageTitle').textContent = name;
    $('#pageTitle').title = sub || name;
    const tbBack = $('#tbPlaceBack'); if (tbBack) tbBack.style.display = '';
    $viewRoot.innerHTML = `<div class="view-subbar">${photos.length} 张照片${sub && sub.includes('/') ? ` · ${esc(sub)}` : ''}</div>${renderPhotoGrid(photos)}`;
    bindPhotos();
    return;
  }
  // 未选库：有多个媒体库时默认展示全部库下所有非空目录（也可在顶部切换单个库），单个库直接同步该库
  if (!state.folderPath) {
    if (!state.libs.length) { $viewRoot.innerHTML = `<p class="places-note">还没有添加媒体库文件夹。</p>${emptyInline()}`; return; }
    const multi = state.libs.length > 1;
    const primary = getPrimaryLib();
    state.folderPath = multi ? '__all__' : (primary ? primary.path : state.libs[0].path);
    state.folderAlbumId = null;
    const syncArg = multi ? '__all__' : (primary ? primary.id : state.libs[0].id);
    $viewRoot.innerHTML = `<div style="color:var(--text-3);padding:8px 0">正在按子文件夹整理…</div>`;
    api.folderSyncAlbums(syncArg).then(r => {
      if (r && r.ok) state.albums = r.data.albums || state.albums;
      if (state.view === 'folder') render();
    }).catch(() => { if (state.view === 'folder') render(); });
    return;
  }
  const isAllLibs = state.folderPath === '__all__' && state.libs.length > 1;
  const lib = isAllLibs ? null : (state.libs.find(l => l.path === state.folderPath) || getPrimaryLib());
  const libById = new Map(state.libs.map(l => [l.id, l]));
  const primary = getPrimaryLib();
  // 只保留含有效非回收站直接媒体文件的文件夹：
  // 默认最新优先=文件夹内最新一张照片/视频拍摄时间降序；最早优先=文件夹内最早一张照片/视频拍摄时间升序
  const mediaById = new Map();
  for (const m of state.media) { if (m && !m.trashed) mediaById.set(m.id, m); }
  const directPhotosOf = a => (a.photos || []).map(id => mediaById.get(id)).filter(Boolean);
  const albumsWithMeta = folderAlbumsFor(isAllLibs ? '__all__' : (lib ? lib.id : null))
    .map(a => {
      const items = directPhotosOf(a);
      if (!items.length) return null;
      let latest = '', earliest = '';
      for (const m of items) {
        if (!m.date) continue;
        if (!latest || m.date > latest) latest = m.date;
        if (!earliest || m.date < earliest) earliest = m.date;
      }
      return { a, items, latest, earliest };
    })
    .filter(Boolean)
    .sort((x, y) => {
      if (state.folderSort === 'date-asc') {
        if (x.earliest !== y.earliest) {
          if (!x.earliest) return 1;
          if (!y.earliest) return -1;
          return x.earliest < y.earliest ? -1 : 1; // 最早一张照片/视频时间升序
        }
      } else {
        if (x.latest !== y.latest) return y.latest.localeCompare(x.latest); // 最新一张照片/视频时间降序
      }
      const sa = (x.a.rule && x.a.rule.sub) || '', sb = (y.a.rule && y.a.rule.sub) || '';
      if (!sa && sb) return 1;
      if (sa && !sb) return -1;
      return sa.localeCompare(sb, 'zh-CN');
    });

  const selectingFolder = state.colSelecting === 'folder';
  const cards = albumsWithMeta.map(({ a, items }) => {
    const sortedDefault = items.slice().sort((x, y) => (y.date || '').localeCompare(x.date || ''));
    const maxSlots = Math.min(4, sortedDefault.length);
    const byFolderItem = new Map(sortedDefault.map(m => [m.id, m]));
    const covers = [];
    const seenCover = new Set();
    if (Array.isArray(a.customCovers)) {
      for (const cid of a.customCovers) {
        const hit = byFolderItem.get(cid);
        if (hit && !seenCover.has(hit.id)) {
          covers.push(hit);
          seenCover.add(hit.id);
        }
        if (covers.length >= maxSlots) break;
      }
    }
    for (const m of sortedDefault) {
      if (covers.length >= maxSlots) break;
      if (!seenCover.has(m.id)) { covers.push(m); seenCover.add(m.id); }
    }
    let coverHTML = `<div class="ph-icon">${FOLDER_ICON}</div>`;
    if (covers.length >= 4) {
      coverHTML = `<div class="card-multi cols-4">${covers.map(m => `<div><img loading="lazy" src="${thumbUrl(m.id)}"></div>`).join('')}</div>`;
    } else if (covers.length === 3) {
      // 3 张图：上方左右 2 张，下方横跨 2 格放第 3 张
      coverHTML = `<div class="card-multi cols-3">${covers.map(m => `<div><img loading="lazy" src="${thumbUrl(m.id)}"></div>`).join('')}</div>`;
    } else if (covers.length === 2) {
      // 2 张图：左右对称（左占 1/3 位，右占 2/4 位）
      coverHTML = `<div class="card-multi cols-2">${covers.map(m => `<div><img loading="lazy" src="${thumbUrl(m.id)}"></div>`).join('')}</div>`;
    } else if (covers.length === 1) {
      coverHTML = `<img loading="lazy" src="${thumbUrl(covers[0].id)}">`;
    }
    const sub = (a.rule && a.rule.sub) || '';
    const ownerLib = libById.get(a.rule && a.rule.libId);
    const name = sub ? sub.split('/').pop() : ((ownerLib && ownerLib.name) || a.name || '根目录');
    const fullTip = ownerLib ? (sub ? `${ownerLib.name}/${sub}` : ownerLib.path) : (sub || name);
    const isSel = selectingFolder && state.selectedCols.has(a.id);
    const chkHTML = selectingFolder ? `<span class="person-chk">${isSel ? '✓' : ''}</span>` : '';
    return `<div class="card card-col${selectingFolder ? ' selecting' : ''}${isSel ? ' selected' : ''}" data-folder-album="${a.id}" data-col-id="${a.id}" title="${esc(fullTip)}"><div class="card-cover">${coverHTML}${chkHTML}</div>
      <div class="card-body"><div class="card-title">${esc(name)}</div><div class="card-sub">${items.length} 张</div></div></div>`;
  }).join('');

  const sel = $('#folderLibSel');
  if (sel) {
    if (state.libs.length > 1) {
      sel.style.display = '';
      sel.innerHTML = `<option value="__all__" ${isAllLibs ? 'selected' : ''}>全部媒体库</option>` +
        state.libs.map(l => {
          const lbl = l.name || l.path.split(/[\\/]/).pop();
          return `<option value="${esc(l.path)}" ${!isAllLibs && l.path === state.folderPath ? 'selected' : ''}>${esc(lbl)}</option>`;
        }).join('');
      sel.onchange = () => {
        const val = sel.value;
        state.folderPath = val; state.folderAlbumId = null;
        const syncArg = val === '__all__' ? '__all__' : ((state.libs.find(l => l.path === val) || {}).id || '__all__');
        $viewRoot.innerHTML = `<div style="color:var(--text-3);padding:8px 0">正在按子文件夹整理…</div>`;
        api.folderSyncAlbums(syncArg).then(r => {
          if (r && r.ok) state.albums = r.data.albums || state.albums;
          if (state.view === 'folder') render();
        }).catch(() => { if (state.view === 'folder') render(); });
      };
    } else {
      sel.style.display = 'none';
    }
  }
  // 左上方「文件夹」右侧计数为实际下方显示的文件夹数量；卡片网格紧贴统一 14px 顶端基线，与相册/人物/地点/智能分类/标签严格齐平
  $('#pageSub').textContent = `${albumsWithMeta.length} 项`;
  $viewRoot.innerHTML = `<div class="card-grid">${cards || emptyInline()}</div>`;
  $$('[data-folder-album]', $viewRoot).forEach(c => {
    const id = c.dataset.folderAlbum;
    c.onclick = () => {
      if (state.colSelecting === 'folder') {
        if (state.selectedCols.has(id)) state.selectedCols.delete(id);
        else state.selectedCols.add(id);
        syncCollectionMultiBar();
        renderFolderView();
        return;
      }
      saveOverviewScroll('folder');
      state.folderAlbumId = id;
      render();
      $content.scrollTop = 0;
    };
    c.addEventListener('contextmenu', e => showFolderCtxMenu(e, id));
  });
  syncCollectionMultiBar();
  applyPendingScrollRestore('folder');
}

/* ============================ people view ============================ */
function buildActivePeoplePhotoMap() {
  const map = new Map();
  const add = (pid, m) => {
    if (!pid || !m) return;
    let mMap = map.get(pid);
    if (!mMap) { mMap = new Map(); map.set(pid, mMap); }
    if (!mMap.has(m.id)) mMap.set(m.id, m);
  };
  for (const p of state.people) {
    if (!p) continue;
    for (const mid of (p.photos || [])) {
      const m = byId(mid);
      if (m && !m.trashed) add(p.id, m);
    }
  }
  for (const m of state.media) {
    if (!m || m.trashed) continue;
    if (m.person) add(m.person, m);
    if (m.aiPerson) add(m.aiPerson, m);
    if (Array.isArray(m.aiPeople)) {
      for (const pid of m.aiPeople) add(pid, m);
    }
  }
  const out = new Map();
  for (const [pid, mMap] of map.entries()) out.set(pid, Array.from(mMap.values()));
  return out;
}
function pickActivePersonCover(p, activeList) {
  const saved = p && p.cover ? byId(p.cover) : null;
  if (saved && !saved.trashed && activeList.some(x => x.id === saved.id)) return saved;
  if (!activeList.length) return null;
  let best = activeList[0];
  for (const m of activeList) {
    if ((m.date || '') > (best.date || '')) best = m;
  }
  return best;
}
function renderPeopleView() {
  if (state.cardOwner) {
    const photos = currentPhotos();
    const p = state.people.find(x => x.id === state.cardOwner);
    $('#pageTitle').textContent = (p && p.name) || '人物';
    const tbBack = $('#tbPlaceBack'); if (tbBack) tbBack.style.display = '';
    $viewRoot.innerHTML = `<div class="view-subbar">${photos.length} 张照片</div>${renderPhotoGrid(photos)}`;
    bindPhotos(); return;
  }
  // 排除回收站照片：所有关联照片都在回收站中的人物不显示，直到还原
  const activeMap = buildActivePeoplePhotoMap();
  const visiblePeople = state.people
    .filter(p => !p.hidden || state.settings.showHidden)
    .map(p => ({ p, activeList: activeMap.get(p.id) || [] }))
    .filter(x => x.activeList.length > 0)
    .sort((a, b) =>
      (b.activeList.length - a.activeList.length) ||
      String(a.p.name || '').localeCompare(String(b.p.name || ''), 'zh'));
  const cards = visiblePeople.map(({ p, activeList }) => {
    const cover = pickActivePersonCover(p, activeList);
    const coverHTML = cover
      ? `<img loading="lazy" src="${avatarUrl(p.id, cover.id)}" style="object-position:center" onerror="this.onerror=null;this.src='${thumbUrl(cover.id)}'">`
      : `<div class="ph-icon"><svg viewBox="0 0 24 24"><path d="M12 12a5 5 0 100-10 5 5 0 000 10zm0 2c-4 0-8 2-8 5v2h16v-2c0-3-4-5-8-5z" fill="currentColor"/></svg></div>`;
    const isSel = state.personSelecting && state.selectedPeople.has(p.id);
    const chkHTML = state.personSelecting ? `<span class="person-chk">${isSel ? '✓' : ''}</span>` : '';
    return `<div class="card card-person${state.personSelecting ? ' selecting' : ''}${isSel ? ' selected' : ''}" data-person="${p.id}"><div class="card-cover">${coverHTML}${p.aiGenerated ? '<span style="position:absolute;top:8px;left:8px;background:rgba(123,75,214,.9);color:#fff;font-size:9px;padding:2px 7px;border-radius:10px">AI 识别</span>' : ''}${chkHTML}</div>
      <div class="card-body"><div class="card-title">${esc(p.name)}</div><div class="card-sub">${activeList.length} 张照片</div></div></div>`;
  }).join('');
  // 左上方计数改为实际显示出来的人物数量
  $('#pageSub').textContent = `${visiblePeople.length} 项`;
  const needFaceModelBanner = (!isFaceModelReady() && !isMobileWeb()) ? modelPackPromptHTML('face') : '';
  const emptyTip = isFaceModelReady()
    ? '还没有人物，点击右上角“新增”或运行 AI 人脸识别创建人物。'
    : '尚未导入人脸识别模型包。';
  $viewRoot.innerHTML = `${needFaceModelBanner}<div class="card-grid">${cards || (!needFaceModelBanner ? `<div style="color:var(--text-3)">${emptyTip}</div>` : '')}</div>`;
  bindModelImportButtons($viewRoot);
  $$('[data-person]', $viewRoot).forEach(card => {
    const id = card.dataset.person;
    card.onclick = () => {
      if (state.personSelecting) {
        if (state.selectedPeople.has(id)) state.selectedPeople.delete(id);
        else state.selectedPeople.add(id);
        syncPersonMultiBar();
        renderPeopleView();
      } else {
        saveOverviewScroll('people');
        state.cardOwner = id;
        render();
        $content.scrollTop = 0;
      }
    };
    card.addEventListener('contextmenu', e => showPersonCtxMenu(e, id));
  });
  syncPersonMultiBar();
  applyPendingScrollRestore('people');
}

/* ============================ places ============================ */
// 地点与足迹数据（离线逆地理编码结果）在首次进入时加载并缓存于内存。
let _placesData = null;
let _footprintData = null;
async function getPlacesData() {
  if (!_placesData) {
    try {
      const r = await window.api.geoPlaces();
      _placesData = (r && r.ok && r.data) ? r.data : { groups: [], points: [], validCount: 0, skippedCount: 0 };
    } catch (e) { _placesData = { groups: [], points: [], validCount: 0, skippedCount: 0 }; }
  }
  return _placesData;
}
async function getFootprintData() {
  if (!_footprintData) {
    try {
      const r = window.api.geoFootprint ? await window.api.geoFootprint() : null;
      _footprintData = (r && r.ok && r.data) ? r.data : {
        totalGeoPhotos: 0,
        cityStats: { litCities: 0, totalCities: 370, litProvinces: 0, totalProvinces: 34, photoCount: 0 },
        worldStats: { litCountries: 0, totalCountries: 197, litContinents: 0, photoCount: 0 },
        cities: [], countries: []
      };
    } catch (e) {
      _footprintData = {
        totalGeoPhotos: 0,
        cityStats: { litCities: 0, totalCities: 370, litProvinces: 0, totalProvinces: 34, photoCount: 0 },
        worldStats: { litCountries: 0, totalCountries: 197, litContinents: 0, photoCount: 0 },
        cities: [], countries: []
      };
    }
  }
  return _footprintData;
}

function renderPlacesView() {
  const routeKey = currentRouteKey();
  if (routeKey !== _lastRouteKey) {
    _lastRouteKey = routeKey;
    if (state.selecting || state.selected.size) resetSelection();
  }
  syncToolbarControls();
  if (state.cardOwner) {
    if ($content) $content.classList.remove('map-fullbleed');
    // 进入某个城市 / 国家 / 单张位置后显示该组照片
    const key = state.cardOwner;
    let photos = [];
    let title = '地点照片';
    let isRegion = false;
    let pageHeading = '地点';
    if (key.startsWith('city:')) {
      const g = (_placesData && _placesData.groups || []).find(x => x.key === key.slice(5))
        || (_footprintData && _footprintData.cities || []).find(x => x.key === key.slice(5));
      photos = currentPhotos();
      title = g ? `${g.province} · ${g.name}` : '城市照片';
      pageHeading = (g && g.name) || '城市';
      isRegion = true;
    } else if (key.startsWith('country:')) {
      const cg = (_footprintData && _footprintData.countries || []).find(x => x.code === key.slice(8));
      photos = currentPhotos();
      title = cg ? cg.name : '国家照片';
      pageHeading = (cg && cg.name) || '国家';
      isRegion = true;
    } else if (key.startsWith('cluster:')) {
      photos = currentPhotos();
      title = `该位置照片（${photos.length} 张）`;
      pageHeading = '地点照片';
      isRegion = true;
    } else if (key.startsWith('pin:')) {
      const id = key.slice(4); const m = byId(id);
      photos = m ? [m] : [];
      title = m ? (m.name || '照片') : '照片';
      pageHeading = title;
      isRegion = true;
    }
    $('#pageTitle').textContent = pageHeading;
    const tbBack = $('#tbPlaceBack'); if (tbBack) tbBack.style.display = '';
    $viewRoot.innerHTML = `<div class="view-subbar">${photos.length} 张照片</div>${renderPhotoGrid(photos)}`;
    bindPhotos(); return;
  }

  // 左上方计数显示实际城市数量（缓存命中时直接显示，未命中时异步更新）
  $('#pageSub').textContent = _placesData ? `${(_placesData.groups || []).length} 项` : '统计中…';
  $viewRoot.innerHTML = `<div style="color:var(--text-3);padding:8px 0">正在分析位置信息…</div>`;
  const needFp = state.placesMode === 'footprint';
  Promise.all([getPlacesData(), needFp ? getFootprintData() : Promise.resolve(null)]).then(([data, fp]) => {
    if (state.view !== 'places' || state.cardOwner) return;
    $('#pageSub').textContent = `${data.groups.length} 项`;
    const isMapLike = state.placesMode === 'map' || state.placesMode === 'footprint';
    const canFullBleed = isMapLike && !!providerKey(curProvider()) && (state.placesMode === 'footprint' || (data.points && data.points.length > 0));
    if ($content) $content.classList.toggle('map-fullbleed', canFullBleed);
    let statText = `${data.validCount} 张有位置 · ${data.groups.length} 个城市`;
    if (state.placesMode === 'footprint' && fp) {
      statText = state.footprintScope === 'world'
        ? `已点亮 ${fp.worldStats.litCountries} 个国家/地区 · ${fp.worldStats.litContinents} 大洲`
        : `已点亮 ${fp.cityStats.litCities} 座城市 · ${fp.cityStats.litProvinces} 个省/地区`;
    }
    let body = '';
    if (state.placesMode === 'map') body = renderPlacesMap(data, statText);
    else if (state.placesMode === 'footprint') body = renderPlacesFootprint(fp, statText);
    else body = renderPlacesCities(data);
    $viewRoot.innerHTML = body;
    bindPlacesCards();
    if (state.placesMode === 'map') bindPlacesMap(data);
    else if (state.placesMode === 'footprint') bindPlacesFootprint(fp);
  });
}

function renderPlacesCities(data) {
  if (!data.groups.length) return `<div style="color:var(--text-3);padding:20px 0">没有可用于分类的地点信息。</div>`;
  const selectingCity = state.colSelecting === 'city';
  const cards = data.groups.map(g => {
    const cover = byId(g.cover);
    const coverHTML = cover
      ? `<img loading="lazy" src="${thumbUrl(cover.id)}" alt="${esc(g.name)}">`
      : `<div style="text-align:center;color:#2f80ed"><svg viewBox="0 0 24 24" width="42" height="42" fill="currentColor"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 110-5 2.5 2.5 0 010 5z"/></svg></div>`;
    const isSel = selectingCity && state.selectedCols.has(g.key);
    const chkHTML = selectingCity ? `<span class="person-chk">${isSel ? '✓' : ''}</span>` : '';
    return `<div class="card card-col${selectingCity ? ' selecting' : ''}${isSel ? ' selected' : ''}" data-city="${esc(g.key)}" data-col-id="${esc(g.key)}"><div class="card-cover" style="background:linear-gradient(135deg,#eaf2ff,#cfe0ff)">${coverHTML}${chkHTML}</div>
      <div class="card-body"><div class="card-title">${esc(g.province)} · ${esc(g.name)}</div><div class="card-sub">${g.count} 张照片</div></div></div>`;
  }).join('');
  return `<div class="card-grid">${cards}</div>`;
}

/* -------- 在线地图（腾讯 / 高德 / 百度，用户自填 Key） --------
 * 合规：只用腾讯/高德/百度白名单厂商；key 不内置，全部由用户在设置里填写。
 * 坐标：照片 EXIF 是 WGS-84；腾讯/高德用 GCJ-02，百度用 BD-09，必须转换后叠加，
 *       否则点位偏移数百米。地图视图记忆统一存 WGS-84，切换服务商不漂移。 */
const COORD_PI = Math.PI, COORD_A = 6378245.0, COORD_EE = 0.00669342162296594323;
function coordOutOfChina(lat, lon) { return lon < 73.66 || lon > 135.05 || lat < 3.86 || lat > 53.55; }
function coordTransformLat(x, y) {
  let r = -100 + 2*x + 3*y + 0.2*y*y + 0.1*x*y + 0.2*Math.sqrt(Math.abs(x));
  r += (20*Math.sin(6*x*COORD_PI) + 20*Math.sin(2*x*COORD_PI)) * 2/3;
  r += (20*Math.sin(y*COORD_PI) + 40*Math.sin(y/3*COORD_PI)) * 2/3;
  r += (160*Math.sin(y/12*COORD_PI) + 320*Math.sin(y*COORD_PI/30)) * 2/3;
  return r;
}
function coordTransformLon(x, y) {
  let r = 300 + x + 2*y + 0.1*x*x + 0.1*x*y + 0.1*Math.sqrt(Math.abs(x));
  r += (20*Math.sin(6*x*COORD_PI) + 20*Math.sin(2*x*COORD_PI)) * 2/3;
  r += (20*Math.sin(x*COORD_PI) + 40*Math.sin(x/3*COORD_PI)) * 2/3;
  r += (150*Math.sin(x/12*COORD_PI) + 300*Math.sin(x/30*COORD_PI)) * 2/3;
  return r;
}
function wgs84ToGcj02(lat, lon) {
  if (coordOutOfChina(lat, lon)) return [lat, lon];
  let dLat = coordTransformLat(lon - 105, lat - 35), dLon = coordTransformLon(lon - 105, lat - 35);
  const rad = lat / 180 * COORD_PI;
  let magic = Math.sin(rad); magic = 1 - COORD_EE * magic * magic;
  const sq = Math.sqrt(magic);
  dLat = dLat * 180 / ((COORD_A * (1 - COORD_EE)) / (magic * sq) * COORD_PI);
  dLon = dLon * 180 / (COORD_A / sq * Math.cos(rad) * COORD_PI);
  return [lat + dLat, lon + dLon];
}
function gcj02ToWgs84(lat, lon) {
  if (coordOutOfChina(lat, lon)) return [lat, lon];
  let wLat = lat, wLon = lon;
  for (let i = 0; i < 5; i++) {
    const [gLat, gLon] = wgs84ToGcj02(wLat, wLon);
    wLat += lat - gLat; wLon += lon - gLon;
  }
  return [wLat, wLon];
}
function gcj02ToBd09(lat, lon) {
  const x = lon, y = lat;
  const z = Math.sqrt(x*x + y*y) + 0.00002*Math.sin(y * 3000 * COORD_PI / 180);
  const t = Math.atan2(y, x) + 0.000003*Math.cos(x * 3000 * COORD_PI / 180);
  return [z*Math.sin(t) + 0.006, z*Math.cos(t) + 0.0065];
}
function bd09ToGcj02(lat, lon) {
  const x = lon - 0.0065, y = lat - 0.006;
  const z = Math.sqrt(x*x + y*y) - 0.00002*Math.sin(y * 3000 * COORD_PI / 180);
  const t = Math.atan2(y, x) - 0.000003*Math.cos(x * 3000 * COORD_PI / 180);
  return [z*Math.sin(t), z*Math.cos(t)];
}
// [lat, lon] 在进入各厂商地图前转换；从厂商地图读回后转回 WGS-84 保存
function toProvider(lat, lon, provider) {
  if (provider === 'baidu') return wgs84ToBd09(lat, lon);
  return wgs84ToGcj02(lat, lon);
}
function fromProvider(lat, lon, provider) {
  if (provider === 'baidu') { const [gLa, gLo] = bd09ToGcj02(lat, lon); return gcj02ToWgs84(gLa, gLo); }
  return gcj02ToWgs84(lat, lon);
}
function wgs84ToBd09(lat, lon) { const [gLa, gLo] = wgs84ToGcj02(lat, lon); return gcj02ToBd09(gLa, gLo); }

const MAP_PROVIDERS = {
  tencent: { name: '腾讯地图', keyField: 'tmapKey', apply: 'https://lbs.qq.com/' },
  amap:    { name: '高德地图', keyField: 'amapKey', apply: 'https://console.amap.com/dev/key/app' },
  baidu:   { name: '百度地图', keyField: 'baiduKey', apply: 'https://lbsyun.baidu.com/apiconsole/key' }
};
const MAP_STYLES = { normal: '普通地图', satellite: '卫星地图', bus: '公交地图' };
function curProvider() { return MAP_PROVIDERS[state.settings.mapProvider] ? state.settings.mapProvider : 'tencent'; }
function curStyle() { return MAP_STYLES[state.settings.mapStyle] ? state.settings.mapStyle : 'satellite'; }
function providerKey(p) { return (state.settings[MAP_PROVIDERS[p].keyField] || '').trim(); }

let _mapInstance = null, _mapProvider = null, _mapCleanup = null;
const _mapSdkPromises = {}, _mapSdkKey = {};
let _mapResizeHandler = null, _mapResizeTimer = null, _mapResizeObserver = null;
/** 让在线地图按容器当前尺寸重算画布（三家 SDK 方法名不同）。 */
function resizeMapNow() {
  const map = _mapInstance;
  if (!map) return;
  try {
    if (_mapProvider === 'baidu') { if (map.checkResize) map.checkResize(); }
    else if (map.resize) map.resize();
  } catch (e) { /* ignore */ }
}
/** 窗口尺寸变化（全屏/最大化/还原/拉伸）时，让在线地图重新计算画布尺寸。
 *  同时用 ResizeObserver 监听地图容器：全屏切换时 window 的 resize 有时不明显，
 *  但容器宽高确实变了，两条路径都触发同一套 resize，保证左右/上下都跟随缩放。 */
function bindMapResize() {
  if (_mapResizeHandler) return;
  const schedule = () => { clearTimeout(_mapResizeTimer); _mapResizeTimer = setTimeout(resizeMapNow, 90); };
  _mapResizeHandler = schedule;
  window.addEventListener('resize', _mapResizeHandler);
  const host = $('#onlineMap');
  if (host && window.ResizeObserver) {
    _mapResizeObserver = new ResizeObserver(schedule);
    _mapResizeObserver.observe(host);
  }
  // 移动端浏览器地址栏/安全区稳定后补一次重算，避免地图画布裁切或比例失真
  setTimeout(resizeMapNow, 180);
}
function unbindMapResize() {
  if (_mapResizeHandler) { window.removeEventListener('resize', _mapResizeHandler); _mapResizeHandler = null; }
  if (_mapResizeObserver) { try { _mapResizeObserver.disconnect(); } catch (e) {} _mapResizeObserver = null; }
  clearTimeout(_mapResizeTimer); _mapResizeTimer = null;
}
function destroyTMap() {
  _mapRebuildToken++; // 让进行中的异步重建失效
  unbindMapResize();
  if (_mapCleanup) { try { _mapCleanup(); } catch (e) {} _mapCleanup = null; }
  if (_mapInstance) {
    try {
      if (_mapProvider === 'baidu' && typeof _mapInstance.clearOverlays === 'function') _mapInstance.clearOverlays();
      else if (_mapProvider !== 'baidu' && typeof _mapInstance.destroy === 'function') _mapInstance.destroy();
    } catch (e) {}
  }
  _mapMarkerObj = null;
  _mapInstance = null; _mapProvider = null;
}
function mapSdkReady(p) {
  return p === 'tencent' ? !!window.TMap : p === 'amap' ? !!window.AMap : !!window.BMap;
}
function loadMapSdk(p, key) {
  if (mapSdkReady(p) && _mapSdkKey[p] === key) return Promise.resolve(true);
  if (_mapSdkPromises[p]) return _mapSdkPromises[p];
  // 百度 api?v=3.0 端点内部用 document.write 注入真正的引擎脚本；动态 <script> 异步插入时
  // document.write 不会执行，导致 BMap 始终未定义（地图打不开）。改用 getscript 端点：
  // 它直接返回引擎脚本本身，加载完成即定义 window.BMap，无 document.write 依赖。
  const url = p === 'tencent' ? 'https://map.qq.com/api/gljs?v=1.exp&key=' + encodeURIComponent(key)
    : p === 'amap' ? 'https://webapi.amap.com/maps?v=2.0&key=' + encodeURIComponent(key) + '&plugin=AMap.ToolBar,AMap.ControlBar'
    : 'https://api.map.baidu.com/getscript?v=3.0&ak=' + encodeURIComponent(key);
  _mapSdkPromises[p] = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.charset = 'utf-8'; s.src = url;
    // getscript 脚本执行后 BMap 同步定义，但个别版本会延后挂载；短暂轮询兜底
    const ready = () => {
      if (mapSdkReady(p)) { _mapSdkKey[p] = key; resolve(true); return; }
      let tries = 0;
      const iv = setInterval(() => {
        if (mapSdkReady(p)) { clearInterval(iv); _mapSdkKey[p] = key; resolve(true); }
        else if (++tries > 40) { clearInterval(iv); resolve(false); }
      }, 100);
    };
    s.onload = ready;
    s.onerror = () => { _mapSdkPromises[p] = null; reject(new Error('地图脚本加载失败，请检查网络连接')); };
    document.head.appendChild(s);
  });
  return _mapSdkPromises[p];
}
// 照片/视频详情点击位置地图跳入「地点-地图模式」时使用的临时视野：
// 绝不写入 settings.mapView，避免覆盖用户上次通过「地点-地图模式」浏览的位置与比例尺。
let _ephemeralMapView = null;
let _mapViewEphemeralSession = false;

function getMapView(provider) {
  const v = (_mapViewEphemeralSession && _ephemeralMapView) ? _ephemeralMapView : state.settings.mapView;
  let lat = 35.5, lon = 104.0, zoom = 4; // 默认视野：全中国
  if (v && typeof v.lat === 'number' && typeof v.lon === 'number') { lat = v.lat; lon = v.lon; zoom = v.zoom || 4; }
  const [pLat, pLon] = toProvider(lat, lon, provider);
  return { lat: pLat, lon: pLon, zoom };
}
function saveMapView(view) {
  if (!view || typeof view.lat !== 'number' || typeof view.lon !== 'number') return;
  const v = { zoom: view.zoom || 4, lat: view.lat, lon: view.lon };
  if (_mapViewEphemeralSession) {
    // 仅记录在当前临时会话内存（切图源/图层时保持当前视野），绝不持久化覆盖 settings.mapView
    _ephemeralMapView = v;
    return;
  }
  state.settings.mapView = v;
  api.settingsSet({ mapView: v });
}
// 生成内联 SVG 圆角方形占位图标（不引用任何外部 demo 图片）
function satellitePinIcon() {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="52" height="52" viewBox="0 0 52 52">'
    + '<rect x="3" y="3" width="46" height="46" rx="9" fill="#2f80ed" stroke="#ffffff" stroke-width="2.5"/></svg>';
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

/* —— Web Mercator 屏幕像素投影 + 视口范围提取（供地图聚合与足迹文字避让复用） —— */
function mercatorPx(lat, lon, zoom) {
  const cLat = Math.max(-85.0511, Math.min(85.0511, lat));
  const scale = 256 * Math.pow(2, zoom);
  const x = ((lon + 180) / 360) * scale;
  const sin = Math.sin((cLat * Math.PI) / 180);
  const y = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale;
  return [x, y];
}
function normalizeMapZoom(provider, zoom) {
  const z = Number(zoom) || 4;
  // 百度地图缩放级比高德/腾讯约高 1 级，统一折算到标准 Web Mercator 缩放级
  return provider === 'baidu' ? Math.max(1, z - 1) : z;
}
function getMapBoundsWgs(provider, map, padFrac = 0.28) {
  try {
    const b = map && map.getBounds ? map.getBounds() : null;
    if (!b) return null;
    const sw = b.getSouthWest ? b.getSouthWest() : null;
    const ne = b.getNorthEast ? b.getNorthEast() : null;
    if (!sw || !ne) return null;
    const swLat = typeof sw.getLat === 'function' ? sw.getLat() : sw.lat;
    const swLon = typeof sw.getLng === 'function' ? sw.getLng() : sw.lng;
    const neLat = typeof ne.getLat === 'function' ? ne.getLat() : ne.lat;
    const neLon = typeof ne.getLng === 'function' ? ne.getLng() : ne.lng;
    if (![swLat, swLon, neLat, neLon].every(Number.isFinite)) return null;
    const [minLat, minLon] = fromProvider(swLat, swLon, provider);
    const [maxLat, maxLon] = fromProvider(neLat, neLon, provider);
    const dLat = Math.max(0.02, (maxLat - minLat) * padFrac);
    const dLon = Math.max(0.02, (maxLon - minLon) * padFrac);
    return { minLat: minLat - dLat, maxLat: maxLat + dLat, minLon: minLon - dLon, maxLon: maxLon + dLon };
  } catch (e) { return null; }
}

/* —— 在线地图：圆角方形照片卡片 + 右上角蓝底精准计数 + 屏幕像素级动态防重叠聚合 —— */
const MAP_CLUSTER_RADIUS_PX = 86; // 卡片 50px + 角标留白，保证任何比例尺下卡片互不重叠、大视野稀疏清爽
let _mapMarkerObj = null;         // 当前 marker 图层/数组引用，重建时先清除
let _mapRebuildToken = 0;         // 防止过期的异步重建覆盖新地图
const _mapClusterPhotos = new Map(); // clusterId -> photo id[]，点击聚合卡打开该区域全部照片

function clustersForViewport(points, provider, zoom, bounds) {
  const effZoom = normalizeMapZoom(provider, zoom);
  const cellPx = MAP_CLUSTER_RADIUS_PX;
  const useBounds = !!bounds && effZoom >= 5.2 && (bounds.maxLon - bounds.minLon) < 160;

  // 第一阶段：按屏幕像素网格极速分桶（O(N)，1.5 万张照片仅 ~2ms）
  const buckets = new Map();
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (useBounds && (p.lat < bounds.minLat || p.lat > bounds.maxLat || p.lon < bounds.minLon || p.lon > bounds.maxLon)) continue;
    const [px, py] = mercatorPx(p.lat, p.lon, effZoom);
    const k = Math.floor(px / cellPx) + '_' + Math.floor(py / cellPx);
    let b = buckets.get(k);
    if (!b) {
      b = { sumLat: 0, sumLon: 0, sumPx: 0, sumPy: 0, count: 0, ids: [], coverId: p.id };
      buckets.set(k, b);
    }
    b.sumLat += p.lat; b.sumLon += p.lon; b.sumPx += px; b.sumPy += py;
    b.count++; b.ids.push(p.id);
  }

  // 第二阶段：按数量降序做屏幕像素距离贪心合并，彻底消除相邻网格边界上的卡片重叠
  const arr = Array.from(buckets.values()).map(b => ({
    lat: b.sumLat / b.count,
    lon: b.sumLon / b.count,
    px: b.sumPx / b.count,
    py: b.sumPy / b.count,
    count: b.count,
    ids: b.ids,
    coverId: b.coverId
  }));
  arr.sort((a, b) => b.count - a.count);

  const minDistSq = cellPx * cellPx;
  const merged = [];
  for (let i = 0; i < arr.length; i++) {
    const cur = arr[i];
    let host = null;
    for (let j = 0; j < merged.length; j++) {
      const m = merged[j];
      const dx = cur.px - m.px, dy = cur.py - m.py;
      if (dx * dx + dy * dy < minDistSq) { host = m; break; }
    }
    if (host) {
      const total = host.count + cur.count;
      host.lat = (host.lat * host.count + cur.lat * cur.count) / total;
      host.lon = (host.lon * host.count + cur.lon * cur.count) / total;
      host.px = (host.px * host.count + cur.px * cur.count) / total;
      host.py = (host.py * host.count + cur.py * cur.count) / total;
      host.count = total;
      for (let t = 0; t < cur.ids.length; t++) host.ids.push(cur.ids[t]);
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

// 绘制圆角矩形路径
function drawRoundRectPath(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

// 地图圆角方形照片卡（50×50 白框投影 + 右上角高饱和蓝色精准数量胶囊，单张不显示角标）
const _photoImgCache = new Map();
const _photoCardCache = new Map();
async function loadThumbImageForMap(id) {
  if (_photoImgCache.has(id)) return _photoImgCache.get(id);
  try {
    const resp = await fetch(thumbUrl(id));
    if (!resp.ok) throw new Error('thumb fetch failed');
    const blob = await resp.blob();
    const dataUrl = await new Promise((res, rej) => {
      const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(blob);
    });
    const img = await new Promise((res, rej) => {
      const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = dataUrl;
    });
    if (_photoImgCache.size >= 600) _photoImgCache.delete(_photoImgCache.keys().next().value);
    _photoImgCache.set(id, img);
    return img;
  } catch (e) { return null; }
}
async function photoMarkerIcon(id, count) {
  const cnt = Number(count) || 1;
  const cacheKey = id + ':' + cnt;
  if (_photoCardCache.has(cacheKey)) return _photoCardCache.get(cacheKey);
  const img = await loadThumbImageForMap(id);
  if (!img) return { url: satellitePinIcon(), w: 52, h: 52, ax: 26, ay: 26 };

  const dpr = 2;
  const cardSize = 50, cardX = 8, cardY = 12, radius = 8;
  const badgeText = cnt > 1 ? String(cnt) : '';
  let badgeW = 0, badgeH = 20;
  if (badgeText) {
    const tmpC = document.createElement('canvas');
    const tmpCtx = tmpC.getContext('2d');
    tmpCtx.font = '700 11px "Segoe UI", "Microsoft YaHei", sans-serif';
    badgeW = Math.max(20, Math.ceil(tmpCtx.measureText(badgeText).width) + 12);
  }
  const W = Math.max(66, Math.ceil(cardX + cardSize + (badgeW ? badgeW * 0.55 : 0) + 6));
  const H = 70;
  const c = document.createElement('canvas');
  c.width = W * dpr; c.height = H * dpr;
  const x = c.getContext('2d');
  x.scale(dpr, dpr);

  // 卡片投影 + 纯白圆角外框
  x.save();
  x.shadowColor = 'rgba(15,23,42,0.28)';
  x.shadowBlur = 7;
  x.shadowOffsetY = 2;
  x.fillStyle = '#ffffff';
  drawRoundRectPath(x, cardX - 2, cardY - 2, cardSize + 4, cardSize + 4, radius + 1.5);
  x.fill();
  x.restore();

  // 居中裁切照片
  x.save();
  drawRoundRectPath(x, cardX, cardY, cardSize, cardSize, radius);
  x.clip();
  const side = Math.min(img.width, img.height) || cardSize;
  x.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, cardX, cardY, cardSize, cardSize);
  x.restore();

  // 右上角高饱和蓝色精准数量胶囊（单张不显示角标，多张显示真实精准总数）
  if (badgeText) {
    const bx = cardX + cardSize - Math.min(12, badgeW * 0.42);
    const by = cardY - 8;
    x.save();
    x.shadowColor = 'rgba(29,116,245,0.35)';
    x.shadowBlur = 4;
    x.shadowOffsetY = 1;
    x.fillStyle = '#1d74f5';
    drawRoundRectPath(x, bx, by, badgeW, badgeH, badgeH / 2);
    x.fill();
    x.restore();
    x.fillStyle = '#ffffff';
    x.font = '700 11px "Segoe UI", "Microsoft YaHei", sans-serif';
    x.textAlign = 'center';
    x.textBaseline = 'middle';
    x.fillText(badgeText, bx + badgeW / 2, by + badgeH / 2 + 0.5);
  }

  const res = { url: c.toDataURL('image/png'), w: W, h: H, ax: cardX + cardSize / 2, ay: cardY + cardSize / 2 };
  if (_photoCardCache.size >= 900) _photoCardCache.delete(_photoCardCache.keys().next().value);
  _photoCardCache.set(cacheKey, res);
  return res;
}

function clearMapMarkers(provider, map) {
  try {
    if (provider === 'tencent' && _mapMarkerObj) _mapMarkerObj.setMap(null);
    else if (provider === 'amap' && Array.isArray(_mapMarkerObj) && _mapMarkerObj.length) map.remove(_mapMarkerObj);
    else if (provider === 'baidu' && map) map.clearOverlays();
  } catch (e) {}
  _mapMarkerObj = null;
}

function openMapCluster(c, cid) {
  if (!c || !c.ids || !c.ids.length) return;
  if (c.ids.length === 1) {
    state.cardOwner = 'pin:' + c.ids[0];
  } else {
    _mapClusterPhotos.set(cid, c.ids);
    state.cardOwner = 'cluster:' + cid;
  }
  render();
}

// 重建 marker：按当前视口与缩放级做屏幕像素防重叠聚合 → 渲染圆角照片卡与精准蓝标
async function rebuildMapMarkers(provider, map, points, zoom) {
  const token = ++_mapRebuildToken;
  const bounds = getMapBoundsWgs(provider, map, 0.28);
  const clusters = clustersForViewport(points, provider, zoom, bounds);
  const icons = await Promise.all(clusters.map(c => photoMarkerIcon(c.coverId || c.ids[0], c.count)));
  if (token !== _mapRebuildToken || map !== _mapInstance) return;
  clearMapMarkers(provider, map);
  _mapClusterPhotos.clear();
  if (provider === 'tencent') {
    if (!window.TMap) return;
    const byIdCluster = new Map();
    const geoms = clusters.map((c, i) => {
      const cid = 'c' + i;
      byIdCluster.set(cid, c);
      const [la, lo] = toProvider(c.lat, c.lon, 'tencent');
      return { id: 'p' + i, styleId: cid, position: new TMap.LatLng(la, lo), properties: { cid } };
    });
    const styles = {};
    clusters.forEach((c, i) => {
      const ic = icons[i];
      styles['c' + i] = new TMap.MarkerStyle({ width: ic.w, height: ic.h, anchor: { x: ic.ax, y: ic.ay }, src: ic.url });
    });
    const layer = new TMap.MultiMarker({ map, styles, geometries: geoms });
    layer.on('click', e => {
      const cid = e && e.geometry && e.geometry.properties && e.geometry.properties.cid;
      if (cid && byIdCluster.has(cid)) openMapCluster(byIdCluster.get(cid), cid);
    });
    _mapMarkerObj = layer;
  } else if (provider === 'amap') {
    if (!window.AMap) return;
    const markers = clusters.map((c, i) => {
      const cid = 'c' + i;
      const ic = icons[i];
      const [la, lo] = toProvider(c.lat, c.lon, 'amap');
      const mk = new AMap.Marker({
        position: [lo, la],
        icon: new AMap.Icon({ image: ic.url, size: new AMap.Size(ic.w, ic.h), imageSize: new AMap.Size(ic.w, ic.h) }),
        offset: new AMap.Pixel(-ic.ax, -ic.ay),
        zIndex: 20 + Math.min(200, Math.round(Math.log1p(c.count) * 15)),
        title: c.count + ' 张照片'
      });
      mk.on('click', () => openMapCluster(c, cid));
      return mk;
    });
    if (markers.length) map.add(markers);
    _mapMarkerObj = markers;
  } else {
    if (!window.BMap) return;
    clusters.forEach((c, i) => {
      const cid = 'c' + i;
      const ic = icons[i];
      const [la, lo] = toProvider(c.lat, c.lon, 'baidu');
      const icon = new BMap.Icon(ic.url, new BMap.Size(ic.w, ic.h), { anchor: new BMap.Size(ic.ax, ic.ay) });
      const mk = new BMap.Marker(new BMap.Point(lo, la), { icon });
      mk.addEventListener('click', () => openMapCluster(c, cid));
      map.addOverlay(mk);
    });
    _mapMarkerObj = true;
  }
}

function bindZoomRefresh(provider, map, points) {
  let timer = null;
  const onRefresh = () => { clearTimeout(timer); timer = setTimeout(() => rebuildMapMarkers(provider, map, points, map.getZoom()), 180); };
  if (provider === 'baidu') {
    map.addEventListener('zoomend', onRefresh);
    map.addEventListener('moveend', onRefresh);
  } else {
    map.on('zoomend', onRefresh);
    map.on('moveend', onRefresh);
  }
}
function mapKeyGuideHTML(p) {
  const m = MAP_PROVIDERS[p];
  return `<div class="map-key-guide">
    <b>地图与足迹需要先添加地图服务商 API Key</b>
    <p>在线地图与足迹使用${esc(m.name)}（可切换腾讯 / 高德 / 百度）。请到 <a href="${m.apply}" target="_blank" rel="noreferrer">${esc(m.name)}开放平台</a> 免费申请 Key（勾选 Web 端 JavaScript API）→ 填入「设置 → 在线地图」。添加 Key 后即可正常显示地图与点亮足迹，此后不再提示。</p>
    <button class="btn ghost" id="mapKeyGotoSettings">去设置填写 Key</button>
  </div>`;
}
function mapCtrlToolbarHTML(p) {
  const gear = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.34 1.88l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.7 1.7 0 00-1.88-.34 1.7 1.7 0 00-1.03 1.56V21a2 2 0 11-4 0v-.09A1.7 1.7 0 008.9 19.4a1.7 1.7 0 00-1.88.34l-.06.06a2 2 0 11-2.83-2.83l.06-.06A1.7 1.7 0 004.6 15a1.7 1.7 0 00-1.56-1.03H3a2 2 0 110-4h.09A1.7 1.7 0 004.6 8.9a1.7 1.7 0 00-.34-1.88l-.06-.06a2 2 0 112.83-2.83l.06.06A1.7 1.7 0 009 4.6a1.7 1.7 0 001.03-1.56V3a2 2 0 114 0v.09A1.7 1.7 0 0015.1 4.6a1.7 1.7 0 001.88-.34l.06-.06a2 2 0 112.83 2.83l-.06.06A1.7 1.7 0 0019.4 9v.09A1.7 1.7 0 0020.96 10H21a2 2 0 110 4h-.09a1.7 1.7 0 00-1.51 1z"/></svg>';
  return `<button class="map-ctrl-toggle ${state.mapToolsOpen ? 'on' : ''}" id="mapCtrlToggle" title="地图设置（服务商 / 样式）" aria-label="地图设置">${gear}</button>
    <div class="online-map-tools ${state.mapToolsOpen ? 'open' : ''}" id="mapCtrlPanel">
      <div class="omt-row"><span>服务商</span>${Object.keys(MAP_PROVIDERS).map(k =>
        `<button data-provider="${k}" class="${k === p ? 'on' : ''}">${MAP_PROVIDERS[k].name.replace('地图','')}</button>`).join('')}</div>
      <div class="omt-row"><span>样式</span>${Object.keys(MAP_STYLES).map(k =>
        `<button data-style="${k}" class="${k === curStyle() ? 'on' : ''}">${MAP_STYLES[k]}</button>`).join('')}</div>
    </div>`;
}
function renderPlacesMap(data, statText = '') {
  const p = curProvider(), key = providerKey(p);
  if (!key) return `<div class="places-map-wrap">${mapKeyGuideHTML(p)}</div>`;
  if (!data.points.length) return `<div style="color:var(--text-3);padding:20px 0">没有可用于地图显示的坐标。</div>`;
  const statPill = statText ? `<div class="map-stat-pill">${esc(statText)}</div>` : '';
  return `<div class="places-map-wrap">
    <div class="online-map-stage">${mapCtrlToolbarHTML(p)}${statPill}<div class="online-map" id="onlineMap"><div class="map-loading">正在加载${esc(MAP_PROVIDERS[p].name)}…</div></div></div>
  </div>`;
}
function mapFail(msg) {
  const host = $('#onlineMap'); if (!host) return;
  host.innerHTML = `<div class="map-fallback"><b>在线地图未能加载</b><p>${esc(msg)}</p><button class="btn ghost" id="mapFailGotoSettings">去设置检查 Key</button></div>`;
  const b = $('#mapFailGotoSettings');
  if (b) b.onclick = () => { destroyTMap(); state.view = 'settings'; render(); };
}

/** 为三家在线地图在「地图 / 足迹」模式右下角挂载放大版统一 3D 方向盘（支持旋转 + 3D 俯仰角）+ 3D 切换 + 缩放控件。 */
function mountMapNavControls(provider, map) {
  if (!map) return () => {};
  const cleanups = [];
  if (provider === 'tencent' && window.TMap && TMap.constants) {
    const ids = TMap.constants.DEFAULT_CONTROL_ID || {};
    try { map.removeControl(ids.ZOOM || 'zoom'); } catch (e) {}
    try { map.removeControl(ids.ROTATION || 'rotation'); } catch (e) {}
  }

  let stage = null;
  try {
    const hostEl = (typeof map.getContainer === 'function' && map.getContainer()) || $('#onlineMap');
    stage = (hostEl && hostEl.closest && hostEl.closest('.online-map-stage')) || $('.online-map-stage');
  } catch (e) { stage = $('.online-map-stage'); }
  if (!stage) return () => {};

  $$('.map-nav-stack', stage).forEach(el => el.remove());
  const supports3D = provider === 'tencent' || provider === 'amap';
  const stack = document.createElement('div');
  stack.className = 'map-nav-stack';
  stack.innerHTML = `
    <div class="map-compass-btn" title="拖动调整旋转与 3D 倾角，点中心归正北方与 2D">
      <button type="button" class="map-wheel-arrow up" data-mwheel="pitchUp" title="增大 3D 倾角">▲</button>
      <button type="button" class="map-wheel-arrow down" data-mwheel="pitchDown" title="减小 3D 倾角">▼</button>
      <button type="button" class="map-wheel-arrow left" data-mwheel="rotLeft" title="逆时针旋转">◀</button>
      <button type="button" class="map-wheel-arrow right" data-mwheel="rotRight" title="顺时针旋转">▶</button>
      <div class="map-compass-center" title="点击归正北方与 2D 视角，按住拖动可自由旋转和调节 3D 倾角">
        <div class="map-compass-dial">
          <svg viewBox="0 0 32 32" width="26" height="26">
            <circle cx="16" cy="16" r="13.5" fill="none" stroke="currentColor" stroke-opacity="0.22" stroke-width="1.2"/>
            <polygon points="16,4.5 19.6,16 16,14.2 12.4,16" fill="#e5484d"/>
            <polygon points="16,27.5 19.6,16 16,17.8 12.4,16" fill="#94a3b8"/>
            <circle cx="16" cy="16" r="2" fill="#ffffff" stroke="#64748b" stroke-width="1"/>
          </svg>
        </div>
      </div>
    </div>
    <button type="button" class="map-3d-btn" data-m3d="toggle" title="切换 2D / 3D 视角">3D</button>
    <div class="map-zoom-stack">
      <button type="button" class="map-zoom-btn" data-mzoom="in" title="放大" aria-label="放大">+</button>
      <div class="map-zoom-sep"></div>
      <button type="button" class="map-zoom-btn" data-mzoom="out" title="缩小" aria-label="缩小">−</button>
    </div>`;
  stage.appendChild(stack);
  cleanups.push(() => { if (stack.parentNode) stack.remove(); });

  const stopBubble = e => e.stopPropagation();
  stack.addEventListener('mousedown', stopBubble);
  stack.addEventListener('touchstart', stopBubble, { passive: true });
  stack.addEventListener('click', stopBubble);
  stack.addEventListener('dblclick', stopBubble);

  const wheel = $('.map-compass-btn', stack);
  const centerEl = $('.map-compass-center', stack);
  const dial = $('.map-compass-dial', stack);
  const btn3d = $('[data-m3d="toggle"]', stack);

  const readRotation = () => {
    try {
      if (supports3D && typeof map.getRotation === 'function') return Number(map.getRotation()) || 0;
    } catch (e) {}
    return 0;
  };
  const readPitch = () => {
    try {
      if (supports3D && typeof map.getPitch === 'function') return Number(map.getPitch()) || 0;
    } catch (e) {}
    return 0;
  };
  const setRotPitch = (rot, pitch) => {
    if (!supports3D) {
      toast('当前百度 2D 图层不支持 3D/旋转视角，可切换高德或腾讯地图体验');
      return;
    }
    const clampedPitch = Math.max(0, Math.min(68, Number(pitch) || 0));
    try {
      if (typeof map.setRotation === 'function') map.setRotation(rot);
      if (typeof map.setPitch === 'function') map.setPitch(clampedPitch);
    } catch (e) {}
    syncDial();
  };
  const syncDial = () => {
    const deg = readRotation();
    const pit = readPitch();
    if (dial) {
      dial.style.transform = `perspective(120px) rotateX(${Math.min(48, pit * 0.65).toFixed(1)}deg) rotate(${-deg}deg)`;
    }
    if (btn3d) {
      const is3D = pit >= 8;
      btn3d.classList.toggle('on', is3D);
      btn3d.textContent = is3D ? '2D' : '3D';
    }
  };
  syncDial();

  try {
    if (provider === 'tencent' && typeof map.on === 'function') {
      map.on('rotate', syncDial);
      map.on('pitch', syncDial);
      if (typeof map.off === 'function') cleanups.push(() => { try { map.off('rotate', syncDial); map.off('pitch', syncDial); } catch (e) {} });
    } else if (provider === 'amap' && typeof map.on === 'function') {
      map.on('rotatechange', syncDial);
      map.on('pitchchange', syncDial);
      if (typeof map.off === 'function') cleanups.push(() => { try { map.off('rotatechange', syncDial); map.off('pitchchange', syncDial); } catch (e) {} });
    }
  } catch (e) {}

  $$('[data-mwheel]', stack).forEach(arrow => {
    arrow.onclick = e => {
      e.stopPropagation();
      const act = arrow.dataset.mwheel;
      const curR = readRotation(), curP = readPitch();
      if (act === 'pitchUp') setRotPitch(curR, curP + 18);
      else if (act === 'pitchDown') setRotPitch(curR, curP - 18);
      else if (act === 'rotLeft') setRotPitch(curR - 30, curP);
      else if (act === 'rotRight') setRotPitch(curR + 30, curP);
    };
  });

  if (btn3d) {
    btn3d.onclick = e => {
      e.stopPropagation();
      const curR = readRotation(), curP = readPitch();
      setRotPitch(curR, curP >= 8 ? 0 : 48);
    };
  }

  if (centerEl && wheel) {
    let dragging = false, moved = false, startX = 0, startY = 0, startRot = 0, startPitch = 0;
    const onDown = e => {
      if (e.button !== 0) return;
      e.stopPropagation();
      dragging = true;
      moved = false;
      startX = e.clientX;
      startY = e.clientY;
      startRot = readRotation();
      startPitch = readPitch();
      wheel.classList.add('dragging');
    };
    const onMove = e => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true;
      if (!moved || !supports3D) return;
      setRotPitch(startRot + dx * 0.9, startPitch - dy * 0.55);
    };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      wheel.classList.remove('dragging');
      if (!moved && supports3D) {
        setRotPitch(0, 0);
      }
    };
    centerEl.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    cleanups.push(() => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    });
  }

  $$('.map-zoom-btn', stack).forEach(btn => {
    btn.onclick = e => {
      e.stopPropagation();
      const dir = btn.dataset.mzoom === 'in' ? 1 : -1;
      try {
        if (provider === 'tencent') {
          const cur = typeof map.getZoom === 'function' ? Number(map.getZoom()) : 5;
          const next = Math.max(3, Math.min(20, Math.round((cur + dir) * 10) / 10));
          if (typeof map.easeTo === 'function') map.easeTo({ zoom: next }, { duration: 180 });
          else if (typeof map.setZoom === 'function') map.setZoom(next);
        } else if (provider === 'amap') {
          if (dir > 0 && typeof map.zoomIn === 'function') map.zoomIn();
          else if (dir < 0 && typeof map.zoomOut === 'function') map.zoomOut();
        } else if (provider === 'baidu') {
          if (dir > 0 && typeof map.zoomIn === 'function') map.zoomIn();
          else if (dir < 0 && typeof map.zoomOut === 'function') map.zoomOut();
        }
      } catch (err) {}
    };
  });

  return () => { for (const fn of cleanups) { try { fn(); } catch (e) {} } };
}

function initTencentMap(host, data, view, style) {
  const isDark = isDarkThemeActive();
  const opts = {
    center: new TMap.LatLng(view.lat, view.lon), zoom: view.zoom,
    pitch: 0, rotation: 0, pitchable: true, rotatable: true,
    baseMap: tencentBaseMap(style)
  };
  if (isDark && style !== 'satellite') opts.mapStyleId = 'DARK';
  const map = new TMap.Map(host, opts);
  _mapInstance = map; _mapProvider = 'tencent';
  _mapCleanup = mountMapNavControls('tencent', map);
  const persist = () => { const c = map.getCenter(); const [la, lo] = fromProvider(c.getLat(), c.getLng(), 'tencent'); saveMapView({ zoom: map.getZoom(), lat: la, lon: lo }); };
  map.on('moveend', persist); map.on('zoomend', persist);
  bindZoomRefresh('tencent', map, data.points);
  rebuildMapMarkers('tencent', map, data.points, map.getZoom());
}
function initAmap(host, data, view, style) {
  const isDark = isDarkThemeActive();
  const opts = { zoom: view.zoom, center: [view.lon, view.lat], viewMode: '3D', pitch: 0, pitchEnable: true, rotateEnable: true };
  if (style === 'satellite') opts.layers = [new AMap.TileLayer.Satellite(), new AMap.TileLayer.RoadNet()];
  else opts.mapStyle = isDark ? 'amap://styles/dark' : 'amap://styles/normal';
  const map = new AMap.Map(host, opts);
  _mapInstance = map; _mapProvider = 'amap';
  const cleanups = [mountMapNavControls('amap', map)];
  if (style === 'bus') { const t = new AMap.TileLayer.Traffic({ autoRefresh: true }); map.add(t); cleanups.push(() => { try { map.remove(t); } catch (e) {} }); }
  _mapCleanup = () => { for (const fn of cleanups) fn(); };
  const persist = () => { const c = map.getCenter(); const [la, lo] = fromProvider(c.getLat(), c.getLng(), 'amap'); saveMapView({ zoom: map.getZoom(), lat: la, lon: lo }); };
  map.on('moveend', persist); map.on('zoomend', persist);
  bindZoomRefresh('amap', map, data.points);
  rebuildMapMarkers('amap', map, data.points, map.getZoom());
}
function initBaiduMap(host, data, view, style) {
  const isDark = isDarkThemeActive();
  const map = new BMap.Map(host, { enableMapClick: false });
  map.centerAndZoom(new BMap.Point(view.lon, view.lat), view.zoom);
  map.enableScrollWheelZoom(true);
  map.setMapType(style === 'satellite' ? BMAP_SATELLITE_MAP : BMAP_NORMAL_MAP);
  applyProviderMapTheme('baidu', map, style, isDark);
  _mapInstance = map; _mapProvider = 'baidu';
  const cleanups = [mountMapNavControls('baidu', map)];
  if (style === 'bus') { const t = new BMap.TrafficLayer(); map.addTileLayer(t); cleanups.push(() => { try { map.removeTileLayer(t); } catch (e) {} }); }
  _mapCleanup = () => { for (const fn of cleanups) fn(); };
  const persist = () => { const c = map.getCenter(); const [la, lo] = fromProvider(c.lat, c.lng, 'baidu'); saveMapView({ zoom: map.getZoom(), lat: la, lon: lo }); };
  map.addEventListener('moveend', persist); map.addEventListener('zoomend', persist);
  bindZoomRefresh('baidu', map, data.points);
  rebuildMapMarkers('baidu', map, data.points, map.getZoom());
}
function initOnlineMap(data) {
  const host = $('#onlineMap'); if (!host) return;
  const p = curProvider(), style = curStyle(), key = providerKey(p);
  const view = getMapView(p);
  loadMapSdk(p, key).then(ok => {
    if (!ok || state.view !== 'places' || state.cardOwner || !$('#onlineMap')) return;
    host.innerHTML = '';
    try {
      if (p === 'tencent') initTencentMap(host, data, view, style);
      else if (p === 'amap') initAmap(host, data, view, style);
      else initBaiduMap(host, data, view, style);
      bindMapResize();
      // 首帧容器尺寸可能尚未稳定，延迟校正一次，避免白边/错位
      setTimeout(() => {
        const map = _mapInstance;
        if (!map) return;
        try {
          if (_mapProvider === 'baidu') { if (map.checkResize) map.checkResize(); }
          else if (map.resize) map.resize();
        } catch (e) {}
      }, 200);
    } catch (e) { console.warn('[map] init failed', e); mapFail('在线地图初始化失败，请检查 Key 是否已开通 Web 端 JavaScript 服务。'); }
  }).catch(err => mapFail((err && err.message) || '在线地图加载失败。'));
}

function bindPlacesCards() {
  $$('[data-city]', $viewRoot).forEach(c => {
    const key = c.dataset.city;
    c.onclick = () => {
      if (state.colSelecting === 'city') {
        if (state.selectedCols.has(key)) state.selectedCols.delete(key);
        else state.selectedCols.add(key);
        c.classList.toggle('selected', state.selectedCols.has(key));
        const chk = c.querySelector('.person-chk');
        if (chk) chk.textContent = state.selectedCols.has(key) ? '✓' : '';
        syncCollectionMultiBar();
        return;
      }
      saveOverviewScroll('places');
      state.cardOwner = 'city:' + key;
      render();
      $content.scrollTop = 0;
    };
    c.addEventListener('contextmenu', e => showCityCtxMenu(e, key));
  });
  syncCollectionMultiBar();
  if (state.placesMode === 'city') applyPendingScrollRestore('places');
}
function bindMapProviderTools() {
  const goSettings = $('#mapKeyGotoSettings');
  if (goSettings) goSettings.onclick = () => { destroyTMap(); state.view = 'settings'; render(); };
  const ctrlToggle = $('#mapCtrlToggle');
  if (ctrlToggle) ctrlToggle.onclick = e => {
    e.stopPropagation();
    state.mapToolsOpen = !state.mapToolsOpen;
    const panel = $('#mapCtrlPanel');
    if (panel) panel.classList.toggle('open', state.mapToolsOpen);
    ctrlToggle.classList.toggle('on', state.mapToolsOpen);
  };
  $$('[data-provider]', $viewRoot).forEach(b => b.onclick = async e => {
    e.stopPropagation();
    if (!providerKey(b.dataset.provider)) { toast(`请先在设置中填写${MAP_PROVIDERS[b.dataset.provider].name} Key`); state.view = 'settings'; render(); return; }
    destroyTMap(); state.mapToolsOpen = true;
    await api.settingsSet({ mapProvider: b.dataset.provider }); state.settings.mapProvider = b.dataset.provider; render();
  });
  $$('[data-style]', $viewRoot).forEach(b => b.onclick = async e => {
    e.stopPropagation();
    destroyTMap(); state.mapToolsOpen = true;
    await api.settingsSet({ mapStyle: b.dataset.style }); state.settings.mapStyle = b.dataset.style; render();
  });
}
function bindPlacesMap(data) {
  bindMapProviderTools();
  if (!providerKey(curProvider())) {
    if (!state.settings.mapKeyNoticeShown) {
      toast('地图需先添加地图服务商 API Key 才能使用，请在设置中填写');
      state.settings.mapKeyNoticeShown = true;
      api.settingsSet({ mapKeyNoticeShown: true });
    }
    return;
  }
  initOnlineMap(data);
}

/* ==================== 高德地图风格「足迹」（中国城市点亮 / 世界国家点亮） ==================== */
function fpItemKey(item, scope) { return scope === 'world' ? item.code : item.key; }
function fpShortName(item, scope) {
  if (scope === 'world') return item.name;
  return String(item.name || '').replace(/(?:市|地区|自治州|盟)$/, '') || item.name;
}
function fpDateSpan(firstIso, latestIso) {
  const f = iso => {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}`;
  };
  const a = f(firstIso), b = f(latestIso);
  if (!a && !b) return '';
  return a === b ? a : `${a} – ${b}`;
}
// 足迹点亮配色：低饱和柔和雾蓝/灰青渐变（与全站界面风格和谐统一，亮/暗模式分别微调透明度与描边）
function footprintTierStyle(count, maxCount, isDark = isDarkThemeActive()) {
  const ratio = maxCount > 1 ? Math.log1p(count) / Math.log1p(maxCount) : 1;
  if (isDark) {
    if (ratio >= 0.78) return { tier: 3, fill: '#63ADCE', rgba: 'rgba(99,173,206,0.40)', stroke: '#7CC0DD', opacity: 0.40 };
    if (ratio >= 0.48) return { tier: 2, fill: '#5399BA', rgba: 'rgba(83,153,186,0.35)', stroke: '#70B2CF', opacity: 0.35 };
    if (ratio >= 0.22) return { tier: 1, fill: '#4586A6', rgba: 'rgba(69,134,166,0.31)', stroke: '#62A3C2', opacity: 0.31 };
    return { tier: 0, fill: '#38728E', rgba: 'rgba(56,114,142,0.27)', stroke: '#5592B0', opacity: 0.27 };
  }
  if (ratio >= 0.78) return { tier: 3, fill: '#4E97C2', rgba: 'rgba(78,151,194,0.38)', stroke: '#4A89B0', opacity: 0.38 };
  if (ratio >= 0.48) return { tier: 2, fill: '#65A8CE', rgba: 'rgba(101,168,206,0.33)', stroke: '#5C99BE', opacity: 0.33 };
  if (ratio >= 0.22) return { tier: 1, fill: '#7EB9DA', rgba: 'rgba(126,185,218,0.29)', stroke: '#6EA8CA', opacity: 0.29 };
  return { tier: 0, fill: '#97CAE4', rgba: 'rgba(151,202,228,0.25)', stroke: '#7FB4D4', opacity: 0.25 };
}
// 离屏绘制高德足迹同款纯净白色地名（带深色描边，无数字、无背景框，在亮/暗/卫星底图上均清晰锐利）
const _fpLabelCache = new Map();
function footprintLabelIcon(label) {
  const txt = String(label || '').slice(0, 8);
  if (_fpLabelCache.has(txt)) return _fpLabelCache.get(txt);
  const dpr = 2;
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  ctx.font = `600 ${12 * dpr}px "Microsoft YaHei", "PingFang SC", sans-serif`;
  const textW = Math.ceil(ctx.measureText(txt).width / dpr);
  const w = Math.max(32, textW + 14);
  const h = 24;
  c.width = w * dpr; c.height = h * dpr;
  ctx.scale(dpr, dpr);
  ctx.font = '600 12px "Microsoft YaHei", "PingFang SC", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 3.6;
  ctx.strokeStyle = 'rgba(6, 22, 36, 0.92)';
  ctx.strokeText(txt, w / 2, h / 2);
  ctx.fillStyle = '#ffffff';
  ctx.fillText(txt, w / 2, h / 2);
  const res = { url: c.toDataURL('image/png'), w, h };
  if (_fpLabelCache.size < 400) _fpLabelCache.set(txt, res);
  return res;
}
// 按当前缩放级别做屏幕像素碰撞避让：大视野只展示放得下且互不重叠的部分城市/国家名，放大后逐步显出更多
function selectVisibleFootprintLabels(list, scope, provider, zoom, bounds) {
  const effZoom = normalizeMapZoom(provider, zoom);
  const useBounds = !!bounds && effZoom >= 5.2 && (bounds.maxLon - bounds.minLon) < 160;
  // 低缩放级保持清爽稀疏间距（参考高德足迹），放大后间距收紧让更多城市名自然显现
  const padX = effZoom <= 4.6 ? 16 : (effZoom <= 6.2 ? 12 : (effZoom <= 8 ? 8 : 5));
  const padY = effZoom <= 4.6 ? 10 : (effZoom <= 6.2 ? 7 : (effZoom <= 8 ? 5 : 3));
  const placed = [];
  const visible = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (typeof item.lat !== 'number' || typeof item.lon !== 'number') continue;
    if (useBounds && (item.lat < bounds.minLat || item.lat > bounds.maxLat || item.lon < bounds.minLon || item.lon > bounds.maxLon)) continue;
    const shortName = fpShortName(item, scope);
    const pin = footprintLabelIcon(shortName);
    const [px, py] = mercatorPx(item.lat, item.lon, effZoom);
    const halfW = pin.w / 2 + padX;
    const halfH = pin.h / 2 + padY;
    const x1 = px - halfW, x2 = px + halfW, y1 = py - halfH, y2 = py + halfH;
    let collide = false;
    for (let j = 0; j < placed.length; j++) {
      const b = placed[j];
      if (!(x2 < b[0] || x1 > b[2] || y2 < b[1] || y1 > b[3])) { collide = true; break; }
    }
    if (!collide) {
      placed.push([x1, y1, x2, y2]);
      visible.push({ item, pin });
    }
  }
  return visible;
}

function renderPlacesFootprint(fp, statText = '') {
  const p = curProvider(), key = providerKey(p);
  if (!key) return `<div class="places-map-wrap">${mapKeyGuideHTML(p)}</div>`;
  const scope = state.footprintScope === 'world' ? 'world' : 'city';
  const list = scope === 'world' ? (fp && fp.countries || []) : (fp && fp.cities || []);
  const cs = (fp && fp.cityStats) || { litCities: 0, totalCities: 370, litProvinces: 0, totalProvinces: 34, photoCount: 0 };
  const ws = (fp && fp.worldStats) || { litCountries: 0, totalCountries: 197, litContinents: 0, photoCount: 0 };
  const statPill = statText ? `<div class="map-stat-pill">${esc(statText)}</div>` : '';

  const scopeSwitch = `<div class="fp-scope-switch" role="tablist" aria-label="足迹范围">
    <button type="button" class="fp-scope-btn ${scope === 'city' ? 'on' : ''}" data-fp-scope="city">城市</button>
    <button type="button" class="fp-scope-btn ${scope === 'world' ? 'on' : ''}" data-fp-scope="world">世界</button>
  </div>`;

  const title = scope === 'world' ? '世界足迹' : '中国城市足迹';
  const m1v = scope === 'world' ? ws.litCountries : cs.litCities;
  const m1l = scope === 'world' ? '已点亮国家' : '已点亮城市';
  const m2v = scope === 'world' ? ws.litContinents : cs.litProvinces;
  const m2l = scope === 'world' ? '涉足大洲' : '涉足省/地区';
  const m3v = scope === 'world' ? ws.photoCount : cs.photoCount;
  const m3l = '足迹照片';
  const denom = scope === 'world' ? Math.max(1, ws.totalCountries) : Math.max(1, cs.totalCities);
  const pct = Math.min(100, (m1v / denom) * 100);
  const pctLabel = scope === 'world' ? `全球点亮进度 ${pct.toFixed(1)}%` : `全国点亮进度 ${pct.toFixed(1)}%`;
  const pillText = scope === 'world'
    ? `已点亮 ${ws.litCountries} 个国家 · ${ws.litContinents} 个大洲`
    : `已点亮 ${cs.litCities} 座城市 · ${cs.litProvinces} 个省/地区`;
  const doubleDownSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 6l5 5 5-5M7 13l5 5 5-5"/></svg>';

  const chipsHTML = list.length
    ? list.map(item => {
        const k = fpItemKey(item, scope);
        const on = state.footprintActiveKey === k ? ' on' : '';
        return `<button type="button" class="fp-chip${on}" data-fp-key="${esc(k)}">${esc(fpShortName(item, scope))}<small>${item.count}</small></button>`;
      }).join('')
    : `<div style="font-size:11.5px;color:var(--text-3);padding:4px 0">暂无含 GPS EXIF 位置信息的照片</div>`;

  const topRightPanel = `<div class="fp-topright-wrap">
    <button type="button" class="map-stat-pill fp-stat-trigger ${state.footprintPanelOpen ? 'open' : ''}" id="fpPanelToggle" title="点击展开/收起${title}详情">
      <span class="fp-stat-lead"><i class="fp-dot"></i></span>
      <span class="fp-stat-text">${esc(pillText)}</span>
      <span class="fp-chevron">${doubleDownSvg}</span>
    </button>
    <div class="fp-panel ${state.footprintPanelOpen ? '' : 'collapsed'}" id="fpPanel">
      <div class="fp-panel-body">
        <div class="fp-metrics">
          <div class="fp-metric"><b>${m1v}</b><span>${m1l}</span></div>
          <div class="fp-metric"><b>${m2v}</b><span>${m2l}</span></div>
          <div class="fp-metric"><b>${m3v}</b><span>${m3l}</span></div>
        </div>
        <div class="fp-progress-wrap">
          <div class="fp-progress-top"><span>${pctLabel}</span><span>${m1v} / ${denom}</span></div>
          <div class="fp-progress-bar"><div class="fp-progress-fill" style="width:${Math.max(m1v ? 2 : 0, pct).toFixed(1)}%"></div></div>
        </div>
        <div class="fp-chips">${chipsHTML}</div>
      </div>
    </div>
  </div>`;

  return `<div class="places-map-wrap">
    <div class="online-map-stage" id="footprintStage">
      ${mapCtrlToolbarHTML(p)}
      ${scopeSwitch}
      ${topRightPanel}
      <div id="fpDetailHost"></div>
      <div class="online-map" id="onlineMap"><div class="map-loading">正在点亮${esc(title)}…</div></div>
    </div>
  </div>`;
}

function renderFootprintDetailCard(item, scope) {
  const host = $('#fpDetailHost');
  if (!host) return;
  if (!item) { host.innerHTML = ''; return; }
  const sub = scope === 'world'
    ? [item.en && item.en !== item.name ? item.en : '', fpDateSpan(item.firstDate, item.latestDate)].filter(Boolean).join(' · ')
    : [item.province, fpDateSpan(item.firstDate, item.latestDate)].filter(Boolean).join(' · ');
  const coverHTML = item.cover ? `<img src="${thumbUrl(item.cover)}" alt="${esc(item.name)}">` : '';
  host.innerHTML = `<div class="fp-detail-card">
    <div class="fp-detail-thumb">${coverHTML}</div>
    <div class="fp-detail-info">
      <div class="fp-detail-head">
        <span class="fp-detail-name">${esc(item.name)}</span>
        <button type="button" class="fp-detail-close" id="fpDetailClose" title="关闭">✕</button>
      </div>
      <div class="fp-detail-meta">${esc(sub || 'EXIF 足迹点亮')} · ${item.count} 张</div>
      <button type="button" class="fp-detail-btn" id="fpDetailOpen">查看全部照片 →</button>
    </div>
  </div>`;
  const closeBtn = $('#fpDetailClose', host);
  if (closeBtn) closeBtn.onclick = e => {
    e.stopPropagation();
    state.footprintActiveKey = null;
    host.innerHTML = '';
    $$('.fp-chip.on', $viewRoot).forEach(el => el.classList.remove('on'));
  };
  const openBtn = $('#fpDetailOpen', host);
  if (openBtn) openBtn.onclick = e => {
    e.stopPropagation();
    destroyTMap();
    state.cardOwner = scope === 'world' ? ('country:' + item.code) : ('city:' + item.key);
    render();
  };
}

function flyToFootprintItem(item, scope) {
  if (!item) return;
  const k = fpItemKey(item, scope);
  state.footprintActiveKey = k;
  $$('.fp-chip', $viewRoot).forEach(el => el.classList.toggle('on', el.dataset.fpKey === k));
  renderFootprintDetailCard(item, scope);
  const map = _mapInstance, p = _mapProvider;
  if (!map || !p || typeof item.lat !== 'number' || typeof item.lon !== 'number') return;
  const [pLat, pLon] = toProvider(item.lat, item.lon, p);
  const targetZoom = scope === 'world' ? (p === 'baidu' ? 4 : 3.6) : (p === 'baidu' ? 8 : 7.2);
  try {
    if (p === 'amap') map.setZoomAndCenter(targetZoom, [pLon, pLat], false, 450);
    else if (p === 'tencent') {
      if (map.easeTo) map.easeTo({ center: new TMap.LatLng(pLat, pLon), zoom: targetZoom }, { duration: 450 });
      else { map.setCenter(new TMap.LatLng(pLat, pLon)); map.setZoom(targetZoom); }
    } else if (p === 'baidu') {
      map.centerAndZoom(new BMap.Point(pLon, pLat), targetZoom);
    }
  } catch (e) {}
}

function initFootprintMap(fp) {
  const host = $('#onlineMap'); if (!host) return;
  const p = curProvider(), style = curStyle(), key = providerKey(p);
  const scope = state.footprintScope === 'world' ? 'world' : 'city';
  const list = scope === 'world' ? (fp && fp.countries || []) : (fp && fp.cities || []);
  const maxCount = list.reduce((m, x) => Math.max(m, x.count || 0), 1);
  const byKey = new Map(list.map(x => [fpItemKey(x, scope), x]));
  const isDark = document.documentElement.dataset.theme === 'dark';

  // 默认视野：中国城市聚焦中国版图，世界足迹展开全球版图
  const defLat = scope === 'world' ? 24.0 : 35.6;
  const defLon = scope === 'world' ? 50.0 : 104.2;
  const defZoom = scope === 'world'
    ? (p === 'baidu' ? 3 : 2.3)
    : (p === 'baidu' ? 5 : 4.2);
  const [cLat, cLon] = toProvider(defLat, defLon, p);

  loadMapSdk(p, key).then(ok => {
    if (!ok || state.view !== 'places' || state.placesMode !== 'footprint' || state.cardOwner || !$('#onlineMap')) return;
    host.innerHTML = '';
    try {
      const cleanups = [];
      if (p === 'amap') {
        const opts = { zoom: defZoom, center: [cLon, cLat], viewMode: '3D', pitch: 0, pitchEnable: true, rotateEnable: true };
        if (style === 'satellite') opts.layers = [new AMap.TileLayer.Satellite(), new AMap.TileLayer.RoadNet()];
        else opts.mapStyle = isDark ? 'amap://styles/dark' : 'amap://styles/normal';
        const map = new AMap.Map(host, opts);
        _mapInstance = map; _mapProvider = 'amap';
        cleanups.push(mountMapNavControls('amap', map));
        if (style === 'bus') {
          const t = new AMap.TileLayer.Traffic({ autoRefresh: true });
          map.add(t);
          cleanups.push(() => { try { map.remove(t); } catch (e) {} });
        }
        const polyOverlays = [];
        for (const item of list) {
          const st = footprintTierStyle(item.count, maxCount, isDark);
          for (const ring of (item.rings || [])) {
            if (!ring || ring.length < 3) continue;
            const path = ring.map(([la, lo]) => { const [gla, glo] = toProvider(la, lo, 'amap'); return [glo, gla]; });
            const poly = new AMap.Polygon({
              path,
              fillColor: st.fill,
              fillOpacity: st.opacity,
              strokeColor: st.stroke,
              strokeWeight: 1.2,
              strokeOpacity: 0.65,
              zIndex: 10 + st.tier,
              cursor: 'pointer',
              bubble: false
            });
            poly.on('mouseover', () => poly.setOptions({ fillOpacity: Math.min(0.58, st.opacity + 0.14), strokeWeight: 1.8, strokeColor: '#2f80ed' }));
            poly.on('mouseout', () => poly.setOptions({ fillOpacity: st.opacity, strokeWeight: 1.2, strokeColor: st.stroke }));
            poly.on('click', () => flyToFootprintItem(item, scope));
            polyOverlays.push(poly);
          }
        }
        if (polyOverlays.length) map.add(polyOverlays);
        let labelOverlays = [];
        let labelTimer = null;
        const refreshLabels = () => {
          if (map !== _mapInstance) return;
          if (labelOverlays.length) { try { map.remove(labelOverlays); } catch (e) {} labelOverlays = []; }
          const visible = selectVisibleFootprintLabels(list, scope, 'amap', map.getZoom(), getMapBoundsWgs('amap', map, 0.15));
          labelOverlays = visible.map(({ item, pin }) => {
            const [mla, mlo] = toProvider(item.lat, item.lon, 'amap');
            const mk = new AMap.Marker({
              position: [mlo, mla],
              icon: new AMap.Icon({ image: pin.url, size: new AMap.Size(pin.w, pin.h), imageSize: new AMap.Size(pin.w, pin.h) }),
              offset: new AMap.Pixel(-pin.w / 2, -pin.h / 2),
              zIndex: 40,
              cursor: 'pointer',
              title: item.name
            });
            mk.on('click', () => flyToFootprintItem(item, scope));
            return mk;
          });
          if (labelOverlays.length) map.add(labelOverlays);
        };
        const schedLabels = () => { clearTimeout(labelTimer); labelTimer = setTimeout(refreshLabels, 140); };
        map.on('zoomend', schedLabels);
        map.on('moveend', schedLabels);
        refreshLabels();
        cleanups.push(() => {
          clearTimeout(labelTimer);
          try { if (labelOverlays.length) map.remove(labelOverlays); } catch (e) {}
          try { if (polyOverlays.length) map.remove(polyOverlays); } catch (e) {}
        });
      } else if (p === 'tencent') {
        const tOpts = {
          center: new TMap.LatLng(cLat, cLon),
          zoom: Math.max(3, defZoom),
          pitch: 0, rotation: 0, pitchable: true, rotatable: true,
          baseMap: tencentBaseMap(style)
        };
        if (isDark && style !== 'satellite') tOpts.mapStyleId = 'DARK';
        const map = new TMap.Map(host, tOpts);
        _mapInstance = map; _mapProvider = 'tencent';
        cleanups.push(mountMapNavControls('tencent', map));
        const polyStyles = {};
        const tiers = isDark ? [
          { id: 't0', color: 'rgba(56,114,142,0.27)', borderColor: '#5592B0' },
          { id: 't1', color: 'rgba(69,134,166,0.31)', borderColor: '#62A3C2' },
          { id: 't2', color: 'rgba(83,153,186,0.35)', borderColor: '#70B2CF' },
          { id: 't3', color: 'rgba(99,173,206,0.40)', borderColor: '#7CC0DD' }
        ] : [
          { id: 't0', color: 'rgba(151,202,228,0.25)', borderColor: '#7FB4D4' },
          { id: 't1', color: 'rgba(126,185,218,0.29)', borderColor: '#6EA8CA' },
          { id: 't2', color: 'rgba(101,168,206,0.33)', borderColor: '#5C99BE' },
          { id: 't3', color: 'rgba(78,151,194,0.38)', borderColor: '#4A89B0' }
        ];
        for (const t of tiers) {
          polyStyles[t.id] = new TMap.PolygonStyle({ color: t.color, showBorder: true, borderColor: t.borderColor, borderWidth: 1.2 });
        }
        const polyGeoms = [];
        let gi = 0;
        for (const item of list) {
          const k = fpItemKey(item, scope);
          const st = footprintTierStyle(item.count, maxCount);
          for (const ring of (item.rings || [])) {
            if (!ring || ring.length < 3) continue;
            const paths = ring.map(([la, lo]) => { const [gla, glo] = toProvider(la, lo, 'tencent'); return new TMap.LatLng(gla, glo); });
            polyGeoms.push({ id: 'fp_' + (gi++), styleId: 't' + st.tier, paths, properties: { fpKey: k } });
          }
        }
        if (polyGeoms.length) {
          const pl = new TMap.MultiPolygon({ map, styles: polyStyles, geometries: polyGeoms });
          pl.on('click', e => {
            const fk = e && e.geometry && e.geometry.properties && e.geometry.properties.fpKey;
            if (fk && byKey.has(fk)) flyToFootprintItem(byKey.get(fk), scope);
          });
          cleanups.push(() => { try { pl.setMap(null); } catch (e) {} });
        }
        let mlLayer = null;
        let labelTimer = null;
        const refreshLabels = () => {
          if (map !== _mapInstance) return;
          if (mlLayer) { try { mlLayer.setMap(null); } catch (e) {} mlLayer = null; }
          const visible = selectVisibleFootprintLabels(list, scope, 'tencent', map.getZoom(), getMapBoundsWgs('tencent', map, 0.15));
          if (!visible.length) return;
          const mkStyles = {}, mkGeoms = [];
          visible.forEach(({ item, pin }, idx) => {
            const k = fpItemKey(item, scope);
            const [mla, mlo] = toProvider(item.lat, item.lon, 'tencent');
            const sid = 'm_' + idx;
            mkStyles[sid] = new TMap.MarkerStyle({ width: pin.w, height: pin.h, anchor: { x: pin.w / 2, y: pin.h / 2 }, src: pin.url });
            mkGeoms.push({ id: 'fm_' + idx, styleId: sid, position: new TMap.LatLng(mla, mlo), properties: { fpKey: k } });
          });
          mlLayer = new TMap.MultiMarker({ map, styles: mkStyles, geometries: mkGeoms });
          mlLayer.on('click', e => {
            const fk = e && e.geometry && e.geometry.properties && e.geometry.properties.fpKey;
            if (fk && byKey.has(fk)) flyToFootprintItem(byKey.get(fk), scope);
          });
        };
        const schedLabels = () => { clearTimeout(labelTimer); labelTimer = setTimeout(refreshLabels, 140); };
        map.on('zoomend', schedLabels);
        map.on('moveend', schedLabels);
        refreshLabels();
        cleanups.push(() => {
          clearTimeout(labelTimer);
          if (mlLayer) { try { mlLayer.setMap(null); } catch (e) {} }
        });
      } else {
        const map = new BMap.Map(host, { enableMapClick: false });
        map.centerAndZoom(new BMap.Point(cLon, cLat), defZoom);
        map.enableScrollWheelZoom(true);
        map.setMapType(style === 'satellite' ? BMAP_SATELLITE_MAP : BMAP_NORMAL_MAP);
        applyProviderMapTheme('baidu', map, style, isDark);
        _mapInstance = map; _mapProvider = 'baidu';
        cleanups.push(mountMapNavControls('baidu', map));
        if (style === 'bus') {
          const t = new BMap.TrafficLayer();
          map.addTileLayer(t);
          cleanups.push(() => { try { map.removeTileLayer(t); } catch (e) {} });
        }
        // 百度 v3.0 基于 SVG/DOM 渲染多边形：适度抽稀超密顶点并按帧分批挂载，避免首帧阻塞底图瓦片加载
        const polyTasks = [];
        for (const item of list) {
          const st = footprintTierStyle(item.count, maxCount, isDark);
          for (const ring of (item.rings || [])) {
            if (!ring || ring.length < 3) continue;
            const step = ring.length > 64 ? Math.ceil(ring.length / 48) : 1;
            const pts = [];
            for (let ri = 0; ri < ring.length; ri += step) {
              const [bla, blo] = toProvider(ring[ri][0], ring[ri][1], 'baidu');
              pts.push(new BMap.Point(blo, bla));
            }
            if (pts.length >= 3) polyTasks.push({ item, st, pts });
          }
        }
        let polyRaf = 0;
        let polyIdx = 0;
        const pumpPolys = () => {
          if (map !== _mapInstance) return;
          const end = Math.min(polyTasks.length, polyIdx + 12);
          for (; polyIdx < end; polyIdx++) {
            const { item, st, pts } = polyTasks[polyIdx];
            const poly = new BMap.Polygon(pts, {
              fillColor: st.fill,
              fillOpacity: st.opacity,
              strokeColor: st.stroke,
              strokeWeight: 1.2,
              strokeOpacity: 0.65
            });
            poly.addEventListener('click', () => flyToFootprintItem(item, scope));
            map.addOverlay(poly);
          }
          if (polyIdx < polyTasks.length) polyRaf = requestAnimationFrame(pumpPolys);
        };
        if (polyTasks.length) polyRaf = requestAnimationFrame(pumpPolys);
        cleanups.push(() => { if (polyRaf) cancelAnimationFrame(polyRaf); });
        let labelMarkers = [];
        let labelTimer = null;
        const refreshLabels = () => {
          if (map !== _mapInstance) return;
          for (const mk of labelMarkers) { try { map.removeOverlay(mk); } catch (e) {} }
          labelMarkers = [];
          const visible = selectVisibleFootprintLabels(list, scope, 'baidu', map.getZoom(), getMapBoundsWgs('baidu', map, 0.15));
          for (const { item, pin } of visible) {
            const [mla, mlo] = toProvider(item.lat, item.lon, 'baidu');
            const icon = new BMap.Icon(pin.url, new BMap.Size(pin.w, pin.h), { anchor: new BMap.Size(pin.w / 2, pin.h / 2) });
            const mk = new BMap.Marker(new BMap.Point(mlo, mla), { icon });
            mk.addEventListener('click', () => flyToFootprintItem(item, scope));
            map.addOverlay(mk);
            labelMarkers.push(mk);
          }
        };
        const schedLabels = () => { clearTimeout(labelTimer); labelTimer = setTimeout(refreshLabels, 140); };
        map.addEventListener('zoomend', schedLabels);
        map.addEventListener('moveend', schedLabels);
        refreshLabels();
        cleanups.push(() => {
          clearTimeout(labelTimer);
          try { map.clearOverlays(); } catch (e) {}
        });
      }
      _mapCleanup = () => { for (const fn of cleanups) fn(); };
      bindMapResize();
      setTimeout(() => { resizeMapNow(); }, 200);
    } catch (e) {
      console.warn('[footprint] init failed', e);
      mapFail('足迹地图初始化失败，请检查 Key 是否已开通 Web 端 JavaScript 服务。');
    }
  }).catch(err => mapFail((err && err.message) || '足迹地图加载失败。'));
}

function bindPlacesFootprint(fp) {
  bindMapProviderTools();
  const scope = state.footprintScope === 'world' ? 'world' : 'city';
  const list = scope === 'world' ? (fp && fp.countries || []) : (fp && fp.cities || []);
  const byKey = new Map(list.map(x => [fpItemKey(x, scope), x]));

  $$('[data-fp-scope]', $viewRoot).forEach(b => b.onclick = e => {
    e.stopPropagation();
    const next = b.dataset.fpScope;
    if (next === state.footprintScope) return;
    destroyTMap();
    state.footprintScope = next;
    state.footprintActiveKey = null;
    renderPlacesView();
  });

  const tog = $('#fpPanelToggle');
  if (tog) tog.onclick = e => {
    e.stopPropagation();
    state.footprintPanelOpen = !state.footprintPanelOpen;
    const panel = $('#fpPanel');
    if (panel) panel.classList.toggle('collapsed', !state.footprintPanelOpen);
    tog.classList.toggle('open', state.footprintPanelOpen);
  };

  $$('[data-fp-key]', $viewRoot).forEach(ch => ch.onclick = e => {
    e.stopPropagation();
    const item = byKey.get(ch.dataset.fpKey);
    if (item) flyToFootprintItem(item, scope);
  });

  if (!providerKey(curProvider())) {
    if (!state.settings.mapKeyNoticeShown) {
      toast('足迹需先添加地图服务商 API Key 才能使用，请在设置中填写');
      state.settings.mapKeyNoticeShown = true;
      api.settingsSet({ mapKeyNoticeShown: true });
    }
    return;
  }
  initFootprintMap(fp);
  if (state.footprintActiveKey && byKey.has(state.footprintActiveKey)) {
    renderFootprintDetailCard(byKey.get(state.footprintActiveKey), scope);
  }
}

/* ============================ category ============================ */
const CATEGORIES = [
  { key: 'video', name: '视频' },
  { key: 'hdr', name: 'HDR 视频' },
  { key: 'slowmo', name: '慢动作' },
  { key: 'live', name: '动态照片' },
  { key: 'gif', name: '动图' },
  { key: 'raw', name: 'RAW' },
  { key: 'highres', name: '高像素' },
  { key: 'panorama', name: '全景照片' },
  { key: '360', name: '360° 照片' },
  { key: 'screenshot', name: '截图' },
  { key: 'screenrec', name: '屏幕录制' }
];
// AI 场景分类（2026-12-07 v5 升级）：
// 不再把 100+ 细粒度识别标签硬压进 35 个粗桶，直接按真实命中的场景标签逐一展示独立卡片
// （如烟花/星空/夜市/瀑布/樱花/油菜花/荷花/海鲜/火锅/蛋糕/咖啡/猫咪/狗狗/露营/飞机/火车/溶洞等全部独立呈现），
// 同时把历史版本旧标签名兼容归一，每张卡片优先选用主标签命中的最新照片作封面。
const LEGACY_SCENE_ALIAS = {
  '登山徒步': '登山', '天空云彩': '云彩', '日出日落': '霞光', '城市天际线': '天际线',
  '灯会夜市': '夜市', '野生动物': '动物', '屏幕截图': '截图', '运动健身': '运动',
  '演出舞台': '演出', '火车高铁': '火车', '地铁车站': '车站',
  '花': '花卉', '塔': '高塔', '桥': '桥梁', '猫': '猫咪', '狗': '狗狗', '鸟': '飞鸟', '鱼': '鱼类',
  '茶具': '茶饮', '日出': '霞光', '日落': '霞光', '晚霞': '霞光', '灯光': '夜景', '宠物': '狗狗'
};
const SCENE_ICONS = {
  '云海': '☁️', '山川': '🏔️', '雪山': '🏔️', '冰川': '🧊', '峡谷': '🏞️', '岩石': '🪨', '溶洞': '🕳️', '登山': '🥾', '雪景': '❄️', '沙漠': '🏜️', '草原': '🌿',
  '海边': '🌊', '沙滩': '🏖️', '海岸线': '🌊', '岛屿': '🏝️', '湖泊': '🏞️', '河流': '🌊', '溪流': '💧', '瀑布': '💦', '水库': '🏞️', '湿地': '🌾',
  '公园': '🌳', '森林': '🌲', '竹林': '🎋', '草地': '🌿', '田野': '🌾', '梯田': '🌾', '花卉': '💐', '樱花': '🌸', '油菜花': '🌼', '荷花': '🪷', '向日葵': '🌻', '银杏': '🍂', '红叶': '🍁', '树叶': '🍃', '植物': '🪴',
  '云彩': '⛅', '霞光': '🌅', '彩虹': '🌈', '月亮': '🌙', '星空': '✨', '烟花': '🎆', '雨景': '🌧️',
  '天际线': '🏙️', '高楼': '🏢', '街道': '🛣️', '广场': '🏛️', '夜景': '🌃', '夜市': '🏮', '古镇': '🏘️', '乡村': '🏡', '古建': '🏯', '亭台': '🏯', '牌坊': '⛩️', '寺庙': '🛕', '教堂': '⛪', '城墙': '🧱', '高塔': '🗼', '灯塔': '🗼', '桥梁': '🌉', '喷泉': '⛲', '雕塑': '🗿', '纪念碑': '🗿', '风车': '🌬️', '博物馆': '🏛️', '游乐园': '🎢', '摩天轮': '🎡',
  '猫咪': '🐱', '狗狗': '🐶', '熊猫': '🐼', '飞鸟': '🐦', '马匹': '🐎', '牛羊': '🐑', '昆虫': '🦋', '动物': '🦁', '鱼类': '🐟',
  '美食': '🍽️', '中餐': '🥢', '面食': '🍜', '西餐': '🥩', '日料': '🍣', '火锅': '🍲', '烧烤': '🍢', '海鲜': '🦞', '小吃': '🥟', '早餐': '🥐', '蛋糕': '🎂', '甜点': '🍰', '咖啡': '☕', '茶饮': '🍵', '酒水': '🍷', '水果': '🍓',
  '客厅': '🛋️', '卧室': '🛏️', '厨房': '🍳', '阳台': '🪴', '酒店': '🏨', '室内': '🏠', '餐厅': '🍴', '商场': '🛍️', '超市': '🛒', '书店': '📚', '影院': '🎬',
  '办公室': '💼', '会议室': '📊', '书桌': '🪑', '电脑': '💻', '图书馆': '📖', '教室': '🏫', '校园': '🎓', '画作': '🎨', '玩具': '🧸', '文档': '📄', '证件': '🪪', '截图': '📱',
  '运动': '🏃', '泳池': '🏊', '滑雪': '⛷️', '演出': '🎤', '乐器': '🎸', '露营': '⛺',
  '人像': '👤', '自拍': '🤳', '合影': '👥', '聚会': '🥂', '家庭': '🏠', '儿童': '🧒', '婴儿': '👶', '亲子': '👨‍👩‍👧', '婚礼': '💒', '生日': '🎂',
  '汽车': '🚗', '摩托': '🏍️', '自行车': '🚲', '高速': '🛣️', '火车': '🚄', '飞机': '✈️', '机场': '🛫', '船舶': '🚢', '车站': '🚉'
};
function canonicalSceneLabel(label) {
  if (!label || typeof label !== 'string') return '';
  return LEGACY_SCENE_ALIAS[label] || label;
}
// 返回某个 AI 场景标签下的全部高置信度匹配照片（含 top1~4，复合场景如「海边+合影」可同时命中）
function scenePhotos(sceneLabel) {
  return state.media.filter(m => !m.trashed && (m.aiScenes || []).some(l => canonicalSceneLabel(l) === sceneLabel));
}
function renderCategoryView() {
  if (state.cardOwner) {
    let catName = '分类';
    if (state.cardOwner.startsWith('scene:')) catName = state.cardOwner.slice(6);
    else {
      const cat = CATEGORIES.find(c => c.key === state.cardOwner);
      if (cat) catName = cat.name;
    }
    const photos = currentPhotos();
    $('#pageTitle').textContent = catName;
    const tbBack = $('#tbPlaceBack'); if (tbBack) tbBack.style.display = '';
    $viewRoot.innerHTML = `<div class="view-subbar">${photos.length} 张照片</div>${renderPhotoGrid(photos)}`;
    bindPhotos(); return;
  }
  // 只显示真正有内容的分类：0 项的不显示，避免误导
  const CAT_ICONS = {
    video: '<div style="font-size:30px">🎬</div>',
    hdr: '<div class="cat-hdr-icon">HDR</div>',
    slowmo: '<div class="cat-highres-icon">120fps+</div>',
    live: `<div style="width:40px;height:40px;color:#2f80ed">${LIVE_ICON}</div>`,
    gif: '<div class="cat-highres-icon">GIF</div>',
    raw: '<div style="font-size:30px">📷</div>',
    highres: '<div class="cat-highres-icon">40MP+</div>',
    panorama: '<div style="font-size:30px">🏞️</div>',
    '360': '<div style="font-size:30px">🌐</div>',
    screenshot: '<div style="font-size:30px">🖥️</div>',
    screenrec: '<div style="font-size:30px">⏺️</div>'
  };
  const fileCardList = CATEGORIES.map(c => {
    const count = state.media.filter(m => !m.trashed && matchesCategoryKey(m, c.key)).length;
    if (!count) return '';
    return `<div class="card" data-cat="${c.key}"><div class="card-cover cat-cover-media">
      ${CAT_ICONS[c.key] || '<div style="font-size:30px">📁</div>'}</div>
      <div class="card-body"><div class="card-title">${esc(c.name)}</div><div class="card-sub">${count} 项</div></div></div>`;
  }).filter(Boolean);
  const fileCards = fileCardList.join('');

  // AI 场景卡片：一次遍历统计所有真实命中的细粒度场景与最佳封面（优先主标签 aiScenes[0] 命中且最新的照片）
  const sceneMap = new Map();
  const scenePrimaryCover = new Map();
  for (const m of state.media) {
    if (m.trashed || !Array.isArray(m.aiScenes) || !m.aiScenes.length) continue;
    const seen = new Set();
    for (let idx = 0; idx < m.aiScenes.length; idx++) {
      const label = canonicalSceneLabel(m.aiScenes[idx]);
      if (!label || seen.has(label)) continue;
      seen.add(label);
      if (!sceneMap.has(label)) sceneMap.set(label, []);
      sceneMap.get(label).push(m);
      if (idx === 0) {
        const cur = scenePrimaryCover.get(label);
        if (!cur || (m.date || '') > (cur.date || '')) scenePrimaryCover.set(label, m);
      }
    }
  }
  const sceneReady = isSceneModelReady();
  const activeScenes = sceneReady
    ? Array.from(sceneMap.entries())
        .map(([label, list]) => ({ label, icon: SCENE_ICONS[label] || '🏷️', list }))
        .sort((a, b) => b.list.length - a.list.length)
    : [];

  const aiCards = sceneReady ? activeScenes.map(({ label, icon, list }) => {
    const customId = state.sceneCovers && state.sceneCovers[label];
    const customCover = customId ? byId(customId) : null;
    const cover = (customCover && !customCover.trashed && list.some(x => x.id === customCover.id))
      ? customCover
      : (scenePrimaryCover.get(label) || list[0]);
    const isSel = state.sceneSelecting && state.selectedScenes.has(label);
    const coverHTML = cover
      ? `<img src="${thumbUrl(cover.id)}" loading="lazy"><span style="position:absolute;top:8px;left:8px;background:rgba(123,75,214,.88);color:#fff;font-size:9px;padding:2px 7px;border-radius:10px;backdrop-filter:blur(4px)">${icon} AI</span>`
      : `<div style="font-size:30px">${icon}</div><span style="position:absolute;top:8px;left:8px;background:rgba(123,75,214,.9);color:#fff;font-size:9px;padding:2px 7px;border-radius:10px">AI</span>`;
    return `<div class="card card-scene${state.sceneSelecting ? ' selecting' : ''}${isSel ? ' selected' : ''}" data-cat="scene:${esc(label)}" data-scene="${esc(label)}"><div class="card-cover cat-cover-ai">
      ${coverHTML}${state.sceneSelecting ? `<span class="person-chk">${isSel ? '✓' : ''}</span>` : ''}</div>
      <div class="card-body"><div class="card-title">${esc(label)}</div><div class="card-sub">${list.length} 张</div></div></div>`;
  }).join('') : '';

  // 左上方计数改为实际的媒体类型数量 + AI 场景数量
  $('#pageSub').textContent = `${fileCardList.length + activeScenes.length} 项`;
  let html = '';
  if (!sceneReady && !isMobileWeb()) html += modelPackPromptHTML('scene');
  if (fileCards) html += `<div class="card-grid" style="margin-bottom:18px">${fileCards}</div>`;
  if (aiCards) html += `<div class="section-title">AI 场景分类 <span style="font-size:11px;color:var(--text-3);font-weight:400;margin-left:6px">共识别出 ${activeScenes.length} 个场景</span></div><div class="card-grid">${aiCards}</div>`;
  $viewRoot.innerHTML = html || `<div class="section-title">智能分类</div><div style="padding:40px;text-align:center;color:var(--text-3)">${sceneReady ? '暂无分类内容，运行 AI 识别后显示' : '尚未导入场景识别模型包'}</div>`;
  bindModelImportButtons($viewRoot);
  $$('[data-cat]', $viewRoot).forEach(c => {
    const cat = c.dataset.cat;
    c.onclick = () => {
      if (state.sceneSelecting) {
        if (!cat || !cat.startsWith('scene:')) {
          toast('仅支持选择 AI 场景分类');
          return;
        }
        const label = c.dataset.scene || cat.slice(6);
        if (state.selectedScenes.has(label)) state.selectedScenes.delete(label);
        else state.selectedScenes.add(label);
        const sel = state.selectedScenes.has(label);
        c.classList.toggle('selected', sel);
        const chk = c.querySelector('.person-chk');
        if (chk) chk.textContent = sel ? '✓' : '';
        syncSceneMultiBar();
        return;
      }
      saveOverviewScroll('category');
      state.cardOwner = cat;
      render();
      $content.scrollTop = 0;
    };
    if (cat && cat.startsWith('scene:')) {
      const label = c.dataset.scene || cat.slice(6);
      c.addEventListener('contextmenu', e => showSceneCtxMenu(e, label));
    }
  });
  syncSceneMultiBar();
  applyPendingScrollRestore('category');
}

/* ============================ tags ============================ */
function renderTagsView() {
  if (state.cardOwner) {
    const tag = state.tags.find(t => t.id === state.cardOwner);
    const photos = currentPhotos();
    $('#pageTitle').textContent = (tag && tag.name) || '标签';
    const tbBack = $('#tbPlaceBack'); if (tbBack) tbBack.style.display = '';
    $viewRoot.innerHTML = `<div class="view-subbar">${photos.length} 张照片</div>${renderPhotoGrid(photos)}`;
    bindPhotos(); return;
  }
  const tagsWithMeta = state.tags.map((t, idx) => {
    const list = state.media.filter(m => !m.trashed && (m.tags || []).includes(t.id));
    let latest = '', earliest = '';
    for (const m of list) {
      if (!m.date) continue;
      if (!latest || m.date > latest) latest = m.date;
      if (!earliest || m.date < earliest) earliest = m.date;
    }
    return { t, idx, list, latest, earliest, createdAt: t.createdAt || '' };
  }).sort((x, y) => {
    if (state.tagSort === 'date-asc') {
      if (x.earliest !== y.earliest) {
        if (!x.earliest) return 1;
        if (!y.earliest) return -1;
        return x.earliest < y.earliest ? -1 : 1;
      }
    } else if (state.tagSort === 'created-desc') {
      if (x.createdAt !== y.createdAt) return y.createdAt < x.createdAt ? -1 : 1;
      return y.idx - x.idx;
    } else if (state.tagSort === 'created-asc') {
      if (x.createdAt !== y.createdAt) {
        if (!x.createdAt) return 1;
        if (!y.createdAt) return -1;
        return x.createdAt < y.createdAt ? -1 : 1;
      }
      return x.idx - y.idx;
    } else {
      // 默认：按标签内最新一张照片拍摄时间降序
      if (x.latest !== y.latest) return y.latest < x.latest ? -1 : 1;
    }
    return String(x.t.name || '').localeCompare(String(y.t.name || ''), 'zh-CN');
  });

  const selectingTag = state.colSelecting === 'tag';
  const tagCards = tagsWithMeta.map(({ t, list }) => {
    const customCover = t.cover ? byId(t.cover) : null;
    let cover = (customCover && !customCover.trashed && list.some(x => x.id === customCover.id)) ? customCover : null;
    if (!cover) {
      for (const m of list) { if (!cover || (m.date || '') > (cover.date || '')) cover = m; }
    }
    const coverHTML = cover
      ? `<img loading="lazy" src="${thumbUrl(cover.id)}" alt="${esc(t.name)}"><span class="tag-cover-badge"><i style="background:${t.color}"></i>标签</span>`
      : `<div class="ph-icon" style="color:${t.color}"><svg viewBox="0 0 24 24"><path d="M21.41 11.58l-9-9A2 2 0 0012 2H4a2 2 0 00-2 2v8a2 2 0 00.59 1.42l9 9a2 2 0 002.82 0l7-7a2 2 0 000-2.84zM6.5 8A1.5 1.5 0 118 6.5 1.5 1.5 0 016.5 8z" fill="currentColor"/></svg></div>`;
    const isSel = selectingTag && state.selectedCols.has(t.id);
    const chkHTML = selectingTag ? `<span class="person-chk">${isSel ? '✓' : ''}</span>` : '';
    return `<div class="card card-col${selectingTag ? ' selecting' : ''}${isSel ? ' selected' : ''}" data-tag="${t.id}" data-col-id="${t.id}">
      <div class="card-cover tag-card-cover">${coverHTML}${chkHTML}</div>
      <div class="card-body">
        <div class="card-title"><span class="tag-inline-dot" style="background:${t.color}"></span>${esc(t.name)}</div>
        <div class="card-sub">${list.length} 张照片</div>
      </div>
    </div>`;
  }).join('');
  // 左上方计数改为实际显示出来的标签数量
  $('#pageSub').textContent = `${state.tags.length} 项`;
  $viewRoot.innerHTML = `<div class="card-grid">${tagCards || '<div style="color:var(--text-3)">还没有标签，点击右上角“新增”开始创建。</div>'}</div>`;
  $$('[data-tag]', $viewRoot).forEach(card => {
    const id = card.dataset.tag;
    card.onclick = () => {
      if (state.colSelecting === 'tag') {
        if (state.selectedCols.has(id)) state.selectedCols.delete(id);
        else state.selectedCols.add(id);
        syncCollectionMultiBar();
        renderTagsView();
        return;
      }
      saveOverviewScroll('tags');
      state.cardOwner = id;
      render();
      $content.scrollTop = 0;
    };
    card.addEventListener('contextmenu', e => showTagCtxMenu(e, id));
  });
  syncCollectionMultiBar();
  applyPendingScrollRestore('tags');
}

async function refreshAIStatus() {
  const box = $('#aiStatusBox');
  if (!box) return;
  try {
    const r = await api.aiStatus();
    if (!r.ok) return;
    const s = r.data;
    if (s.modelPacks && typeof s.modelPacks === 'object') {
      state.modelPacks = s.modelPacks;
    }
    const faceReady = isFaceModelReady();
    const sceneReady = isSceneModelReady();
    const runF = $('#aiRunFaces'), runS = $('#aiRunScenes');
    if (runF) { runF.disabled = !faceReady; runF.title = faceReady ? '' : '请先导入人脸识别模型包'; }
    if (runS) { runS.disabled = !sceneReady; runS.title = sceneReady ? '' : '请先导入场景识别模型包'; }
    const faceBadge = $('#mpFaceState'), sceneBadge = $('#mpSceneState');
    if (faceBadge) {
      faceBadge.textContent = faceReady ? '已导入' : '未导入';
      faceBadge.className = 'mp-badge ' + (faceReady ? 'ok' : 'miss');
    }
    if (sceneBadge) {
      sceneBadge.textContent = sceneReady ? '已导入' : '未导入';
      sceneBadge.className = 'mp-badge ' + (sceneReady ? 'ok' : 'miss');
    }
    if (isMobileWeb()) {
      const readyLine = (faceReady || sceneReady)
        ? `✅ ${[faceReady ? '人脸模型已就绪' : '', sceneReady ? '场景模型已就绪' : ''].filter(Boolean).join(' · ')}`
        : '⚠️ 尚未导入模型包（请在电脑端导入）';
      box.innerHTML = s.lastRun
        ? `${readyLine}<br>已分析 ${s.facesAnalyzed} 张人脸 · 聚合 ${s.people} 个人物 · ${s.scenes} 张场景`
        : `${readyLine}<br>⏳ 尚未运行 AI 识别，点击下方按钮开始。`;
      return;
    }
    const g = s.gpu || {};
    const vramTag = g.vramMB >= 1024 ? ` · ${Math.round(g.vramMB / 1024)}GB ${g.isDiscrete ? '独显' : '核显'}` : (g.available && !g.isDiscrete ? ' · 核显' : '');
    const accelText = (g.available && g.provider === 'dml')
      ? `🚀 显卡加速（DirectML · ${esc(g.adapterName || g.vendor || 'GPU')}${vramTag}）`
      : '💻 CPU 推理模式（未检测到可用 DirectX 12 显卡）';
    const modelLine = (faceReady && sceneReady)
      ? '✅ AI 模型已就绪'
      : `⚠️ 模型状态：人脸${faceReady ? '已导入' : '未导入'} · 场景${sceneReady ? '已导入' : '未导入'}`;
    box.innerHTML = s.lastRun
      ? `${modelLine}　·　${accelText}<br>上次识别：${fmtFull(s.lastRun)}　·　已分析 ${s.facesAnalyzed} 张人脸　·　聚合 ${s.people} 个人物　·　${s.scenes} 张场景`
      : `${modelLine}　·　${accelText}<br>⏳ 请先导入对应模型包，然后点击下方「识别人脸 / 识别场景」开始。`;
  } catch (e) { box.textContent = '无法读取 AI 状态'; }
}

/* ============================ settings ============================ */
/** 人脸识别参数取值：非法/越界时回落到默认值，保证 UI 与实际推理使用同一数值 */
function faceNum(v, min, max, def, integer = false) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  let out = Math.min(max, Math.max(min, n));
  if (integer) out = Math.round(out);
  else out = Math.round(out * 100) / 100;
  return out;
}
function faceClusterOpts() {
  const s = state.settings || {};
  return {
    threshold: faceNum(s.faceSimilarity, 0.1, 1, 0.5),
    minPhotos: faceNum(s.faceMinPhotos, 2, 100, 5, true)
  };
}
function shouldAutoplayVideo() {
  return !state.settings || state.settings.videoAutoplay !== false;
}
function renderSettings() {
  const s = state.settings;
  $viewRoot.innerHTML = `<div class="settings-wrap">
    <div class="set-card web-desktop-only"><h3>启动</h3>
      <div class="set-row"><div class="set-label"><b>开机自启动</b></div>
        <div class="switch ${s.autoLaunch ? 'on' : ''}" id="setAutoLaunch"></div></div>
      <div class="set-row"><div class="set-label"><b>启动最小化</b></div>
        <div class="switch ${s.startMinimized ? 'on' : ''}" id="setStartMinimized"></div></div>
    </div>
    <div class="set-card web-desktop-only" id="webModeCard">
      <div class="web-card-head"><h3>网页模式</h3><span class="web-status-pill" id="webStatusPill">读取中…</span></div>
      <div id="webModeBody"><p style="color:var(--text-3);font-size:12px;margin:4px 0">正在读取网页模式状态…</p></div>
    </div>
    <div class="set-card"><h3>显示</h3>
      <div class="set-row"><div class="set-label"><b>外观主题</b></div>
        <select id="setTheme">
          <option value="light" ${normalizeThemeMode(s.theme) === 'light' ? 'selected' : ''}>亮白</option>
          <option value="dark" ${normalizeThemeMode(s.theme) === 'dark' ? 'selected' : ''}>黑暗</option>
          <option value="system" ${normalizeThemeMode(s.theme) === 'system' ? 'selected' : ''}>跟随系统</option>
        </select></div>
      <div class="set-row set-row-mob-hide"><div class="set-label"><b>默认视图</b></div>
        <select id="setView"><option value="timeline" ${s.view === 'timeline' ? 'selected' : ''}>图库</option><option value="grid" ${s.view === 'grid' ? 'selected' : ''}>网格</option></select></div>
      <div class="set-row"><div class="set-label"><b>视图大小</b></div>
        <select id="setDensity">${[1,2,3,4,5].map(n => {
          const curDen = isMobileWeb() ? getMobileDensity() : (DENSITY[Number(s.defaultDensity)] ? Number(s.defaultDensity) : 3);
          return `<option value="${n}" ${curDen == n ? 'selected' : ''}>${['最大','大','中','小','最小'][n-1]}</option>`;
        }).join('')}</select></div>
      <div class="set-row"><div class="set-label"><b>显示隐藏的人物</b></div>
        <div class="switch ${s.showHidden ? 'on' : ''}" id="setHidden"></div></div>
    </div>
    ${isMobileWeb() ? `<div class="set-card mobile-only-set-card" id="mobileTabsCard">
      <div class="mob-tab-picker-head"><h3>底部导航栏</h3><span class="mob-tab-picker-count" id="mobTabsCount"></span></div>
      <div class="mob-tab-order-list" id="mobTabOrderList"></div>
      <div class="mob-tab-chips" id="mobTabChips"></div>
    </div>
    <div class="set-card mobile-only-set-card" id="mobileUploadCard">
      <h3>上传</h3>
      <div class="set-row"><div class="set-label"><b>上传文件</b></div>
        <button type="button" class="btn primary mob-set-btn" id="mobUploadFiles">上传文件</button></div>
      <div class="set-row"><div class="set-label"><b>上传文件夹</b></div>
        <button type="button" class="btn ghost mob-set-btn" id="mobUploadFolder">上传文件夹</button></div>
    </div>` : ''}
    <div class="set-card"><h3>性能模式</h3>
      <div class="set-row"><div class="set-label"><b>CPU 限制</b></div>
        <select id="setPerfMode">
          <option value="performance" ${(s.perfMode || 'performance') === 'performance' ? 'selected' : ''}>性能（100%）</option>
          <option value="balanced" ${s.perfMode === 'balanced' ? 'selected' : ''}>平衡（50%）</option>
          <option value="powersave" ${s.perfMode === 'powersave' ? 'selected' : ''}>省电（20%）</option>
        </select></div>
    </div>
    <div class="set-card"><h3>搜索</h3>
      <div class="set-row"><div class="set-label"><b>AI 智能搜索</b></div>
        <div class="switch ${s.aiSearch ? 'on' : ''}" id="setAI"></div></div>
    </div>
    <div class="set-card"><h3>在线地图</h3>
      <div class="set-row"><div class="set-label"><b>服务商</b></div>
        <select id="setMapProvider"><option value="tencent" ${curProvider() === 'tencent' ? 'selected' : ''}>腾讯地图</option><option value="amap" ${curProvider() === 'amap' ? 'selected' : ''}>高德地图</option><option value="baidu" ${curProvider() === 'baidu' ? 'selected' : ''}>百度地图</option></select></div>
      <div class="set-row"><div class="set-label"><b>默认样式</b></div>
        <select id="setMapStyle"><option value="normal" ${curStyle() === 'normal' ? 'selected' : ''}>普通地图</option><option value="satellite" ${curStyle() === 'satellite' ? 'selected' : ''}>卫星地图</option><option value="bus" ${curStyle() === 'bus' ? 'selected' : ''}>公交地图</option></select></div>
      <div class="set-row"><div class="set-label"><b>地图 Key / AK</b></div>
        <div class="map-key-row-btns">
          <button type="button" class="btn ghost" data-mapkey="tencent">腾讯地图 Key</button>
          <button type="button" class="btn ghost" data-mapkey="amap">高德地图 Key</button>
          <button type="button" class="btn ghost" data-mapkey="baidu">百度地图 AK</button>
        </div></div>
    </div>
    <div class="set-card"><h3>AI 智能识别</h3>
      <div id="aiStatusBox" style="font-size:12px;color:var(--text-2);line-height:1.85;margin-bottom:8px">正在读取状态…</div>
      ${!isMobileWeb() ? `<div class="set-row"><div class="set-label"><b>人脸识别模型包<span class="mp-badge ${isFaceModelReady() ? 'ok' : 'miss'}" id="mpFaceState">${isFaceModelReady() ? '已导入' : '未导入'}</span></b></div>
        <button type="button" class="btn ghost web-set-btn" data-import-model="face">导入模型包</button></div>
      <div class="set-row"><div class="set-label"><b>场景识别模型包<span class="mp-badge ${isSceneModelReady() ? 'ok' : 'miss'}" id="mpSceneState">${isSceneModelReady() ? '已导入' : '未导入'}</span></b></div>
        <button type="button" class="btn ghost web-set-btn" data-import-model="scene">导入模型包</button></div>` : ''}
      <div class="set-row"><div class="set-label"><b>人脸识别</b>
        <div class="ai-progress ai-set-progress" id="aiProgFaces" style="display:none"><div class="fill"></div></div>
        <div class="ai-prog-text" id="aiProgTextFaces" style="display:none"></div></div>
        <div class="ai-set-actions"><button class="btn ghost" id="aiRunFaces">识别人脸</button><button class="btn ghost" id="aiClearFaces">清除人脸数据</button></div></div>
      <div class="set-row"><div class="set-label"><b>场景识别</b>
        <div class="ai-progress ai-set-progress" id="aiProgScenes" style="display:none"><div class="fill"></div></div>
        <div class="ai-prog-text" id="aiProgTextScenes" style="display:none"></div></div>
        <div class="ai-set-actions"><button class="btn ghost" id="aiRunScenes">识别场景</button><button class="btn ghost" id="aiClearScenes">清除场景数据</button></div></div>
      <div class="set-row"><div class="set-label"><b>人脸识别高级设置</b></div>
        <button type="button" class="btn ghost web-set-btn" id="faceAdvBtn">打开设置</button></div>
    </div>
    <div class="set-card"><h3>媒体库</h3>
      ${(() => {
        const primary = getPrimaryLib();
        const backup = getBackupLib();
        return state.libs.map(l => {
          const isPrimary = primary && primary.id === l.id;
          const isBackup = backup && backup.id === l.id;
          return `<div class="set-row"><div class="set-label"><b>${esc(l.name)}${isPrimary ? '<span class="lib-primary-badge">主文件夹</span>' : ''}${isBackup ? '<span class="lib-backup-badge">上传文件夹</span>' : ''}</b><small>${esc(l.path)}</small></div><div class="lib-row-actions">${(!isPrimary && state.libs.length > 1) ? `<button class="btn ghost btn-role" data-setprimary="${l.id}">设为主文件夹</button>` : ''}${(!isBackup && state.libs.length > 1) ? `<button class="btn ghost btn-role" data-setbackup="${l.id}">设为上传文件夹</button>` : ''}<button class="btn ghost btn-rm" data-rmlib="${l.id}">移除</button></div></div>`;
        }).join('') || '<p style="color:var(--text-3);font-size:12px;margin-bottom:10px">尚未添加媒体库</p>';
      })()}
      <div class="lib-foot-actions">
        <button class="btn primary" id="setAddLib">+ 添加照片文件夹</button>
        <button class="btn ghost" id="setReveal">打开数据目录</button>
      </div>
    </div>
    <div class="set-card"><h3>播放</h3>
      <div class="set-row"><div class="set-label"><b>视频自动播放</b></div>
        <div class="switch ${shouldAutoplayVideo() ? 'on' : ''}" id="setVideoAutoplay"></div></div>
      ${isMobileWeb() ? `<div class="set-row"><div class="set-label"><b>默认视频分辨率</b></div>
        <select id="setMobileVideoQuality">
          <option value="native" ${getPreferredMobileVideoQuality() === 'native' ? 'selected' : ''}>原生</option>
          ${VIDEO_QUALITY_TIERS.map(t => `<option value="${t.id}" ${getPreferredMobileVideoQuality() === t.id ? 'selected' : ''}>${t.label}</option>`).join('')}
        </select></div>` : ''}
      <div class="set-row"><div class="set-label"><b>幻灯片播放间隔（秒）</b></div>
        <input type="number" id="setSlide" min="1" max="30" value="${s.slideshowInterval || 3}" style="width:80px"></div>
    </div>
  </div>`;

  // AI settings：人脸识别与场景识别分开执行、分开清除
  bindModelImportButtons($viewRoot);
  refreshAIStatus();
  renderAIProgress();
  // 保持在设置页执行识别，不跳回时间轴；进度在设置项内与工具栏同时显示
  $('#aiRunFaces').onclick = () => {
    if (!isFaceModelReady()) { toast('请先导入人脸识别模型包'); return; }
    runAI('faces');
  };
  $('#aiRunScenes').onclick = () => {
    if (!isSceneModelReady()) { toast('请先导入场景识别模型包'); return; }
    runAI('scenes');
  };
  // 性能模式：独立模块，切换后实时对整个相册进程树与 AI 加速引擎生效，无需重启
  $('#setPerfMode').onchange = async e => {
    const v = e.target.value;
    await api.settingsSet({ perfMode: v });
    state.settings.perfMode = v;
    toast(`性能模式已切换为「${{ performance: '性能（100%）', balanced: '平衡（50%）', powersave: '省电（20%）' }[v] || v}」，已实时生效`);
  };
  // 人脸识别高级设置：点击后弹窗配置置信度、最少照片数、相似度差异阈值，聚类参数变动时自动重新聚合
  const faceAdvBtn = $('#faceAdvBtn');
  if (faceAdvBtn) {
    faceAdvBtn.onclick = () => {
      const curS = state.settings || {};
      const curConf = faceNum(curS.faceConfidence, 0.5, 0.99, 0.55);
      const curMin = faceNum(curS.faceMinPhotos, 2, 100, 5, true);
      const curSim = faceNum(curS.faceSimilarity, 0.1, 1, 0.5);
      showModal('人脸识别高级设置', `
        <div class="face-adv-list">
          <div class="face-adv-item">
            <label>识别人脸的置信度阈值</label>
            <small>范围 0.5–0.99，默认 0.55。调高可提升检测准确度，但会过滤掉更多人脸照片；调低可能出现识别错误。</small>
            <input type="number" id="faceConfidence" min="0.5" max="0.99" step="0.01" value="${curConf}">
          </div>
          <div class="face-adv-item">
            <label>生成人物的最少照片数</label>
            <small>范围 2–100，默认 5。调高可避免为只出现一次的路人生成人物相册；修改后自动重新聚合人物。</small>
            <input type="number" id="faceMinPhotos" min="2" max="100" step="1" value="${curMin}">
          </div>
          <div class="face-adv-item">
            <label>生成人物的相似度差异阈值</label>
            <small>范围 0.1–1，默认 0.5。数值越高判定越严格、不同人越不会被合并，但同一人可能被拆开；越低越容易合并。</small>
            <input type="number" id="faceSimilarity" min="0.1" max="1" step="0.01" value="${curSim}">
          </div>
        </div>`,
        async () => {
          const nextConf = faceNum($('#faceConfidence')?.value, 0.5, 0.99, 0.55, false);
          const nextMin = faceNum($('#faceMinPhotos')?.value, 2, 100, 5, true);
          const nextSim = faceNum($('#faceSimilarity')?.value, 0.1, 1, 0.5, false);
          const needRecluster = nextMin !== curMin || nextSim !== curSim;
          await api.settingsSet({ faceConfidence: nextConf, faceMinPhotos: nextMin, faceSimilarity: nextSim });
          state.settings.faceConfidence = nextConf;
          state.settings.faceMinPhotos = nextMin;
          state.settings.faceSimilarity = nextSim;
          if (!needRecluster) {
            toast('人脸识别高级设置已保存');
            return;
          }
          try {
            const r = await api.aiSubmit([], { cluster: true, ...faceClusterOpts() });
            if (r && r.ok) {
              toast(`已保存并按新参数重新聚合人物（${(r.data && r.data.peopleCount) || 0} 个人物）`);
              loadAll(); refreshAIStatus();
            } else {
              toast('参数已保存');
            }
          } catch (e) { toast('重新聚合失败：' + e.message); }
        }, '保存', { modalClass: 'modal-wide' });
    };
  }
  $('#aiClearFaces').onclick = () => {
    showConfirmModal(
      '清除人脸数据',
      '确定清除人脸识别数据吗？人脸特征与 AI 人物分组将被清除，照片与场景数据不受影响。',
      async () => {
        const r = await api.aiClearFaces();
        if (r && r.ok) { toast('人脸数据已清除'); resetAIProgress('faces'); loadAll(); refreshAIStatus(); }
        else toast((r && r.error) || '清除人脸数据失败');
      },
      '确认清除'
    );
  };
  $('#aiClearScenes').onclick = () => {
    showConfirmModal(
      '清除场景数据',
      '确定清除场景识别数据吗？图像向量与场景标签将被清除，照片与人脸数据不受影响。',
      async () => {
        const r = await api.aiClearScenes();
        if (r && r.ok) { toast('场景数据已清除'); resetAIProgress('scenes'); loadAll(); refreshAIStatus(); }
        else toast((r && r.error) || '清除场景数据失败');
      },
      '确认清除'
    );
  };

  $('#setAutoLaunch').onclick = async e => {
    const on = !e.target.classList.contains('on');
    e.target.classList.toggle('on', on);
    await api.settingsSet({ autoLaunch: on });
    state.settings.autoLaunch = on;
    toast(on ? '开机自启动已开启' : '开机自启动已关闭');
  };
  $('#setStartMinimized').onclick = async e => {
    const on = !e.target.classList.contains('on');
    e.target.classList.toggle('on', on);
    await api.settingsSet({ startMinimized: on });
    state.settings.startMinimized = on;
    toast(on ? '已开启启动最小化（后台仅保留托盘图标）' : '已关闭启动最小化');
  };
  initWebModeSettingsCard();
  $('#setTheme').onchange = async e => {
    const v = normalizeThemeMode(e.target.value);
    state.settings.theme = v;
    applyTheme(v);
    await api.settingsSet({ theme: v });
    toast(`外观主题已切换为「${{ light: '亮白', dark: '黑暗', system: '跟随系统' }[v] || v}」`);
  };
  $('#setView').onchange = async e => { await api.settingsSet({ view: e.target.value }); state.settings.view = e.target.value; };
  $('#setDensity').onchange = async e => {
    const d = +e.target.value;
    if (isMobileWeb()) {
      setMobileDensity(d, true, true);
      return;
    }
    state.settings.defaultDensity = d;
    applySettings();
    await api.settingsSet({ defaultDensity: d });
    render();
  };
  if (isMobileWeb()) {
    initMobileTabsSettingsCard();
    const upFiles = $('#mobUploadFiles');
    if (upFiles) {
      upFiles.onclick = async () => {
        const r = await api.uploadFiles();
        if (r && r.ok && r.data && !r.data.canceled) {
          toast(`已上传 ${r.data.added || 0} 个文件到上传文件夹${r.data.libName ? `「${r.data.libName}」` : ''}`);
          await loadAll();
        } else if (r && !r.ok && r.error) {
          toast(r.error);
        }
      };
    }
    const upFolder = $('#mobUploadFolder');
    if (upFolder) {
      upFolder.onclick = async () => {
        const r = await api.uploadFolder();
        if (r && r.ok && r.data && !r.data.canceled) {
          toast(`已上传 ${r.data.folders || 0} 个文件夹（共 ${r.data.added || 0} 项）到上传文件夹${r.data.libName ? `「${r.data.libName}」` : ''}`);
          await loadAll();
        } else if (r && !r.ok && r.error) {
          toast(r.error);
        }
      };
    }
  }
  $('#setVideoAutoplay').onclick = async e => {
    const on = !e.target.classList.contains('on');
    e.target.classList.toggle('on', on);
    await api.settingsSet({ videoAutoplay: on });
    state.settings.videoAutoplay = on;
    toast(on ? '视频自动播放已开启' : '视频自动播放已关闭');
  };
  const setMobVQ = $('#setMobileVideoQuality');
  if (setMobVQ) {
    setMobVQ.onchange = e => {
      const q = e.target.value || 'native';
      setPreferredMobileVideoQuality(q);
      const lbl = videoQualityLabel(q);
      toast(q === 'native' ? '默认视频分辨率已设为「原生」' : `默认视频分辨率已设为 ${lbl}（低于或等于 ${lbl} 的视频将自动播放原生）`);
    };
  }
  $('#setSlide').onchange = async e => { await api.settingsSet({ slideshowInterval: +e.target.value }); state.settings.slideshowInterval = +e.target.value; };
  $('#setHidden').onclick = async e => { const on = !e.target.classList.contains('on'); e.target.classList.toggle('on', on); await api.settingsSet({ showHidden: on }); state.settings.showHidden = on; };
  $('#setAI').onclick = async e => { const on = !e.target.classList.contains('on'); e.target.classList.toggle('on', on); await api.settingsSet({ aiSearch: on }); state.settings.aiSearch = on; toast(on ? 'AI 智能搜索已开启' : 'AI 智能搜索已关闭'); };
  const MAP_KEY_META = {
    tencent: {
      title: '腾讯位置服务 Key', field: 'tmapKey', label: '腾讯地图 Key',
      url: 'https://lbs.qq.com/', tip: '创建应用 → 添加 Key，勾选 JavaScript GL',
      placeholder: '请输入腾讯位置服务 Key'
    },
    amap: {
      title: '高德开放平台 Key', field: 'amapKey', label: '高德地图 Key',
      url: 'https://console.amap.com/dev/key/app', tip: '创建应用 → 添加 Key，服务平台选 Web端(JS API)',
      placeholder: '请输入高德开放平台 Key'
    },
    baidu: {
      title: '百度地图开放平台 AK', field: 'baiduKey', label: '百度地图 AK',
      url: 'https://lbsyun.baidu.com/apiconsole/key', tip: '创建应用 → 选择浏览器端，获取 AK',
      placeholder: '请输入百度地图开放平台 AK'
    }
  };
  $$('[data-mapkey]', $viewRoot).forEach(btn => btn.onclick = () => {
    const p = btn.dataset.mapkey;
    const cfg = MAP_KEY_META[p];
    if (!cfg) return;
    const curVal = state.settings[cfg.field] || '';
    showModal(cfg.title,
      `<div class="map-key-modal-top">
         <span class="map-key-modal-tip">${esc(cfg.tip)}</span>
         <a class="map-key-official" href="${cfg.url}" target="_blank" rel="noreferrer">官方申请入口 ↗</a>
       </div>
       <label>${esc(cfg.label)}</label>
       <input type="text" id="mapKeyModalInput" placeholder="${esc(cfg.placeholder)}" value="${esc(curVal)}" autocomplete="off">`,
      async () => {
        const v = ($('#mapKeyModalInput')?.value || '').trim();
        await api.settingsSet({ [cfg.field]: v });
        state.settings[cfg.field] = v;
        _mapSdkPromises[p] = null;
        toast(v ? `${cfg.label} 已保存` : `已清除${cfg.label}`);
      }, '保存');
  });
  const providerSel = $('#setMapProvider');
  if (providerSel) providerSel.onchange = async e => {
    await api.settingsSet({ mapProvider: e.target.value }); state.settings.mapProvider = e.target.value;
  };
  const styleSel = $('#setMapStyle');
  if (styleSel) styleSel.onchange = async e => {
    await api.settingsSet({ mapStyle: e.target.value }); state.settings.mapStyle = e.target.value;
  };
  $('#setAddLib').onclick = addLibrary;
  $('#setReveal').onclick = () => api.revealData();
  $$('[data-setprimary]', $viewRoot).forEach(b => b.onclick = async () => {
    const id = b.dataset.setprimary;
    const r = await api.librarySetPrimary(id);
    if (r && r.ok && r.data) {
      state.settings.primaryLibId = r.data.primaryLibId;
      state.diskUsage = r.data.diskUsage || null;
      const lib = state.libs.find(l => l.id === id);
      toast(`已将「${lib ? lib.name : '所选文件夹'}」设为主文件夹`);
      renderDiskUsageBar();
      renderSettings();
    } else {
      toast((r && r.error) || '设置主文件夹失败');
    }
  });
  $$('[data-setbackup]', $viewRoot).forEach(b => b.onclick = async () => {
    const id = b.dataset.setbackup;
    const r = await api.librarySetBackup(id);
    if (r && r.ok && r.data) {
      state.settings.backupLibId = r.data.backupLibId;
      const lib = state.libs.find(l => l.id === id);
      toast(`已将「${lib ? lib.name : '所选文件夹'}」设为上传文件夹`);
      renderSettings();
    } else {
      toast((r && r.error) || '设置上传文件夹失败');
    }
  });
  $$('[data-rmlib]', $viewRoot).forEach(b => b.onclick = async () => {
    if (confirm('移除这个媒体库？照片记录也将被移除（不会删除磁盘文件）。')) { await api.libraryRemove(b.dataset.rmlib); loadAll(); }
  });
}

function showWebOneTimeQrModal(qrData, isReset = false) {
  const title = isReset ? '二次验证码已重置（仅显示一次）' : '二次验证码已开启（仅显示一次）';
  showModal(title, `
    <div class="web-qr-box">
      <div class="web-qr-warn">
        <b>重要提示：</b>此二维码仅在本次生成时显示一次，关闭弹窗后<b>无法再次查看</b>。请立即使用验证器 App（如 Microsoft Authenticator / Google Authenticator / Apple 密码 / 1Password）扫码绑定；如不慎遗失，需点击「重置二维码」重新生成。
      </div>
      <div class="web-qr-frame">${qrData.qrSvg || ''}</div>
      <div style="font-size:12px;color:var(--text-3)">账号：${esc(qrData.account || '')} · 发行方：${esc(qrData.issuer || '相册')}</div>
      <div class="web-qr-secret">
        <span>手动密钥：${esc(qrData.secret || '')}</span>
        <button type="button" class="btn ghost" id="webCopySecretBtn" style="flex-shrink:0;padding:4px 10px">复制</button>
      </div>
    </div>`,
    async () => {},
    '我已扫码保存',
    { modalClass: 'modal-wide' }
  );
  const cancelBtn = $('#modalCancel');
  if (cancelBtn) cancelBtn.style.display = 'none';
  const copyBtn = $('#webCopySecretBtn');
  if (copyBtn) {
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(qrData.secret || '');
        toast('密钥已复制到剪贴板');
      } catch (e) { toast('复制失败，请手动选中复制'); }
    };
  }
}

function evalStrongPassword(pwd) {
  const s = String(pwd || '');
  const lenOk = s.length >= 8;
  const hasUpper = /[A-Z]/.test(s);
  const hasLower = /[a-z]/.test(s);
  const hasDigit = /[0-9]/.test(s);
  const hasSymbol = /[^A-Za-z0-9]/.test(s);
  const kinds = (hasUpper ? 1 : 0) + (hasLower ? 1 : 0) + (hasDigit ? 1 : 0) + (hasSymbol ? 1 : 0);
  return { ok: lenOk && kinds >= 3, lenOk, hasUpper, hasLower, hasDigit, hasSymbol, kinds };
}

function openWebCredentialsModal(st, onSaved, forceForEnable = false) {
  const title = forceForEnable
    ? '开启网页模式前请先设置账号密码'
    : (st && st.hasCredentials ? '修改网页模式账号与密码' : '设置网页模式账号与密码');
  showModal(title, `
    <label>登录账号</label>
    <input type="text" id="webCredUser" placeholder="例如 admin" value="${esc((st && st.username) || '')}" autocomplete="off">
    <div class="web-pwd-field">
      <label style="margin-top:10px">登录密码</label>
      <div class="web-pwd-popover" id="webPwdTip" aria-live="polite"></div>
      <input type="password" id="webCredPass" placeholder="至少8位，含大小写字母、数字、符号中至少3种" autocomplete="new-password">
    </div>
    <label style="margin-top:10px">确认密码</label>
    <input type="password" id="webCredPass2" placeholder="请再次输入密码" autocomplete="new-password">`,
    async () => {
      const username = ($('#webCredUser')?.value || '').trim();
      const password = $('#webCredPass')?.value || '';
      const password2 = $('#webCredPass2')?.value || '';
      if (!username) { toast('请输入登录账号'); return false; }
      const chk = evalStrongPassword(password);
      if (!chk.ok) {
        toast('密码至少 8 位，且需包含大写字母、小写字母、数字、符号中的至少 3 种');
        return false;
      }
      if (password !== password2) { toast('两次输入的密码不一致'); return false; }
      const r = await api.webSetCredentials({ username, password });
      if (!r || !r.ok) { toast((r && r.error) || '保存账号密码失败'); return false; }
      if (forceForEnable) {
        const er = await api.webSetEnabled(true);
        if (!er || !er.ok) {
          toast((er && er.error) || '开启网页模式失败');
          if (onSaved) onSaved(r.data);
          return true;
        }
        toast(`网页模式已开启，HTTP ${er.data.port} / HTTPS ${er.data.httpsPort || 27183}`);
        if (onSaved) onSaved(er.data);
        return true;
      }
      toast('网页模式账号密码已保存');
      if (onSaved) onSaved(r.data);
      return true;
    },
    forceForEnable ? '保存并开启' : '保存'
  );
  const pwdInput = $('#webCredPass');
  const pwdTip = $('#webPwdTip');
  const updatePwdTip = () => {
    if (!pwdTip || !pwdInput) return;
    const chk = evalStrongPassword(pwdInput.value);
    pwdTip.innerHTML =
      `<span class="${chk.lenOk ? 'ok' : ''}">${chk.lenOk ? '✓' : '•'} 至少 8 位</span>` +
      `<span class="${chk.kinds >= 3 ? 'ok' : ''}">${chk.kinds >= 3 ? '✓' : '•'} 大小写/数字/符号至少 3 种（${chk.kinds}/4）</span>`;
  };
  if (pwdInput && pwdTip) {
    pwdInput.addEventListener('focus', () => { updatePwdTip(); pwdTip.classList.add('show'); });
    pwdInput.addEventListener('input', () => { updatePwdTip(); pwdTip.classList.add('show'); });
    pwdInput.addEventListener('blur', () => { pwdTip.classList.remove('show'); });
  }
  setTimeout(() => { $('#webCredUser')?.focus(); }, 30);
}

function openWebWhitelistModal(st, onSaved) {
  const curList = (st && Array.isArray(st.whitelist) ? st.whitelist : []).join('\n');
  const defList = (st && Array.isArray(st.defaultWhitelist) ? st.defaultWhitelist : ['127.0.0.1', '::1']).join('、');
  showModal('网页模式访问白名单', `
    <div style="font-size:12px;color:var(--text-3);margin-bottom:10px;line-height:1.6">
      仅白名单内的来源 IPv4 / IPv6、网段（如 <code>192.168.1.0/24</code>、<code>240e::/64</code>、<code>::/0</code>）或域名（如 <code>photos.example.com</code>、<code>*.example.com</code>）可访问网页版；未在白名单内的客户端连登录页也无法打开。每行填写一项：
    </div>
    <textarea class="web-wl-textarea" id="webWlInput" spellcheck="false" placeholder="127.0.0.1&#10;::1&#10;192.168.1.0/24&#10;fe80::/10">${esc(curList)}</textarea>
    <div class="web-wl-foot">
      <span class="web-wl-def">默认规则：${esc(defList)}</span>
      <button type="button" class="btn ghost web-wl-reset-btn" id="webWlResetDef">恢复默认</button>
    </div>`,
    async () => {
      const raw = $('#webWlInput')?.value || '';
      const list = raw.split(/[\r\n,;，；]+/).map(x => x.trim()).filter(Boolean);
      if (!list.length) { toast('白名单不能为空'); return false; }
      const r = await api.webSetWhitelist(list);
      if (!r || !r.ok) { toast((r && r.error) || '保存白名单失败'); return false; }
      toast('访问白名单已更新并立即生效');
      if (onSaved) onSaved(r.data);
      return true;
    },
    '保存白名单',
    { modalClass: 'modal-wide' }
  );
  const resetBtn = $('#webWlResetDef');
  if (resetBtn) {
    resetBtn.onclick = () => {
      const def = (st && Array.isArray(st.defaultWhitelist) ? st.defaultWhitelist : ['127.0.0.1']).join('\n');
      const ta = $('#webWlInput');
      if (ta) ta.value = def;
    };
  }
}

async function initWebModeSettingsCard() {
  if (window.__WEB_MODE__) return;
  const body = $('#webModeBody');
  const pill = $('#webStatusPill');
  if (!body || !pill) return;

  const renderCard = st => {
    if (!st) return;
    pill.textContent = st.running ? `运行中 · HTTP ${st.port} / HTTPS ${st.httpsPort || 27183}` : '未开启';
    pill.classList.toggle('on', !!st.running);
    body.innerHTML = `
      <div class="set-row">
        <div class="set-label"><b>开启网页模式</b></div>
        <div class="switch ${st.enabled ? 'on' : ''}" id="setWebEnabled"></div>
      </div>
      <div class="set-row">
        <div class="set-label"><b>允许公网访问</b></div>
        <div class="switch ${st.allowPublic ? 'on' : ''}" id="setWebAllowPublic"></div>
      </div>
      <div class="set-row">
        <div class="set-label"><b>HTTP 端口</b></div>
        <div class="web-inline-group">
          <input type="number" id="webPortInput" class="web-port-input" min="1024" max="65535" value="${Number(st.port) || 27182}">
          <button type="button" class="btn ghost web-set-btn" id="webPortSave">应用</button>
        </div>
      </div>
      <div class="set-row">
        <div class="set-label"><b>HTTPS 端口</b></div>
        <div class="web-inline-group">
          <input type="number" id="webHttpsPortInput" class="web-port-input" min="1024" max="65535" value="${Number(st.httpsPort) || 27183}">
          <button type="button" class="btn ghost web-set-btn" id="webHttpsPortSave">应用</button>
        </div>
      </div>
      <div class="set-row">
        <div class="set-label">
          <b>登录账号与密码${st.hasCredentials ? `<span class="web-tag-badge ok">${esc(st.username)}</span>` : '<span class="web-tag-badge warn">未设置</span>'}</b>
        </div>
        <button type="button" class="btn ghost web-set-btn" id="webCredBtn">${st.hasCredentials ? '修改账号密码' : '设置账号密码'}</button>
      </div>
      <div class="set-row">
        <div class="set-label">
          <b>二次验证码${st.totpEnabled ? '<span class="web-tag-badge ok">已开启</span>' : ''}</b>
        </div>
        <div class="web-inline-group">
          ${!st.totpEnabled
            ? `<button type="button" class="btn ghost web-set-btn" id="webSetup2faBtn">开启</button>`
            : `<button type="button" class="btn ghost web-set-btn" id="webReset2faBtn">重置二维码</button>
               ${st.trustedDevicesCount ? `<button type="button" class="btn ghost web-set-btn" id="webClearTdBtn">清除信任设备</button>` : ''}
               <button type="button" class="btn ghost web-set-btn" id="webDisable2faBtn">关闭</button>`}
        </div>
      </div>
      <div class="set-row">
        <div class="set-label"><b>访问白名单</b></div>
        <button type="button" class="btn ghost web-set-btn" id="webWhitelistBtn">管理白名单</button>
      </div>`;

    const sw = $('#setWebEnabled');
    if (sw) {
      sw.onclick = async () => {
        const want = !st.enabled;
        if (want && !st.hasCredentials) {
          openWebCredentialsModal(st, nextSt => renderCard(nextSt), true);
          return;
        }
        const r = await api.webSetEnabled(want);
        if (!r || !r.ok) {
          toast((r && r.error) || '操作失败');
          return;
        }
        toast(want ? `网页模式已开启（HTTP ${r.data.port} / HTTPS ${r.data.httpsPort || 27183}）` : '网页模式已关闭');
        renderCard(r.data);
      };
    }
    const pubSw = $('#setWebAllowPublic');
    if (pubSw) {
      pubSw.onclick = async () => {
        const want = !st.allowPublic;
        const r = await api.webSetAllowPublic(want);
        if (!r || !r.ok) {
          toast((r && r.error) || '操作失败');
          return;
        }
        toast(want ? '已允许公网访问' : '已关闭公网访问（仅限局域网）');
        renderCard(r.data);
      };
    }
    const portBtn = $('#webPortSave');
    if (portBtn) {
      portBtn.onclick = async () => {
        const p = Number($('#webPortInput')?.value);
        if (!Number.isInteger(p) || p < 1024 || p > 65535) {
          return toast('端口号需为 1024–65535 之间的整数');
        }
        const r = await api.webSetPort(p);
        if (!r || !r.ok) return toast((r && r.error) || '修改 HTTP 端口失败');
        toast(`HTTP 端口已更新为 ${r.data.port}`);
        renderCard(r.data);
      };
    }
    const httpsPortBtn = $('#webHttpsPortSave');
    if (httpsPortBtn) {
      httpsPortBtn.onclick = async () => {
        const p = Number($('#webHttpsPortInput')?.value);
        if (!Number.isInteger(p) || p < 1024 || p > 65535) {
          return toast('端口号需为 1024–65535 之间的整数');
        }
        const r = await api.webSetHttpsPort(p);
        if (!r || !r.ok) return toast((r && r.error) || '修改 HTTPS 端口失败');
        toast(`HTTPS 端口已更新为 ${r.data.httpsPort}`);
        renderCard(r.data);
      };
    }
    const credBtn = $('#webCredBtn');
    if (credBtn) credBtn.onclick = () => openWebCredentialsModal(st, nextSt => renderCard(nextSt), false);

    const setup2faBtn = $('#webSetup2faBtn');
    if (setup2faBtn) {
      setup2faBtn.onclick = async () => {
        if (!st.hasCredentials) return toast('请先设置网页版账号和密码');
        const r = await api.webSetup2fa();
        if (!r || !r.ok) return toast((r && r.error) || '生成二次验证码失败');
        renderCard(r.data.status);
        showWebOneTimeQrModal(r.data, false);
      };
    }
    const reset2faBtn = $('#webReset2faBtn');
    if (reset2faBtn) {
      reset2faBtn.onclick = () => {
        showConfirmModal('重置二次验证码', '重置后将生成全新二维码（仍仅显示一次），旧验证器失效，且所有已信任设备与网页登录会话将被强制注销。确定继续吗？', async () => {
          const r = await api.webReset2fa();
          if (!r || !r.ok) { toast((r && r.error) || '重置失败'); return; }
          renderCard(r.data.status);
          showWebOneTimeQrModal(r.data, true);
        }, '确认重置', true);
      };
    }
    const disable2faBtn = $('#webDisable2faBtn');
    if (disable2faBtn) {
      disable2faBtn.onclick = () => {
        showConfirmModal('关闭二次验证', '关闭后登录网页版将不再校验动态验证码，并清除已信任设备记录。确定关闭吗？', async () => {
          const r = await api.webDisable2fa();
          if (!r || !r.ok) { toast((r && r.error) || '关闭失败'); return; }
          toast('二次验证已关闭');
          renderCard(r.data);
        }, '确认关闭', true);
      };
    }
    const clearTdBtn = $('#webClearTdBtn');
    if (clearTdBtn) {
      clearTdBtn.onclick = () => {
        showConfirmModal('清除信任设备', '清除后所有浏览器下次登录时都需要重新输入二次验证码。确定清除吗？', async () => {
          const r = await api.webClearTrustedDevices();
          if (!r || !r.ok) { toast((r && r.error) || '清除失败'); return; }
          toast('已清除全部信任设备');
          renderCard(r.data);
        }, '确认清除', true);
      };
    }
    const wlBtn = $('#webWhitelistBtn');
    if (wlBtn) wlBtn.onclick = () => openWebWhitelistModal(st, nextSt => renderCard(nextSt));
  };

  try {
    const r = await api.webStatus();
    if (r && r.ok && r.data) renderCard(r.data);
    else body.innerHTML = `<p style="color:var(--text-3);font-size:12px;margin:4px 0">${esc((r && r.error) || '读取网页模式状态失败')}</p>`;
  } catch (e) {
    body.innerHTML = `<p style="color:var(--text-3);font-size:12px;margin:4px 0">读取网页模式状态失败</p>`;
  }
}

/* ============================ selection ============================ */
function toggleSelect(id) {
  if (state.selected.has(id)) state.selected.delete(id); else state.selected.add(id);
  updateSelection();
  $$('.photo', $viewRoot).forEach(el => el.classList.toggle('selected', state.selected.has(el.dataset.id)));
}
function updateSelection() {
  const n = state.selected.size;
  document.body.classList.toggle('selecting', state.selecting);
  // 具体 AI 场景分类详情页：进入选择或选中照片时顶部弹出「全选 / 重新识别 / 删除」操作条
  if (isAiSceneDetailView()) {
    $('#selectionBar').classList.remove('show');
    syncSceneMultiBar();
    return;
  }
  if (!isCategoryOverviewView()) {
    const scBar = $('#sceneSelectionBar');
    if (scBar) scBar.classList.remove('show');
  }
  $('#selCount').textContent = `已选择 ${n} 项`;
  $('#selectionBar').classList.toggle('show', state.selecting || n > 0);
  const allLbl = $('#selAllLabel');
  if (allLbl) {
    const total = currentPhotos().length;
    allLbl.textContent = (total > 0 && n >= total) ? '取消全选' : '全选';
  }
  const inTrash = state.view === 'trash';
  const showFolderCover = !inTrash && state.view === 'folder' && !!state.folderAlbumId && n >= 1 && n <= 4;
  const folderCoverBtn = $('#selFolderCover');
  if (folderCoverBtn) folderCoverBtn.style.display = showFolderCover ? '' : 'none';
  $('#selFavorite').style.display = inTrash ? 'none' : '';
  $('#selAlbum').style.display = inTrash ? 'none' : '';
  $('#selPerson').style.display = inTrash ? 'none' : '';
  $('#selTag').style.display = inTrash ? 'none' : '';
  $('#selDownload').style.display = inTrash ? 'none' : '';
  const delForeverBtn = $('#selDeleteForever');
  if (delForeverBtn) delForeverBtn.style.display = inTrash ? '' : 'none';
  // 回收站里把「移至回收站」改成「还原」，右侧额外提供「删除」执行永久删除
  const selTrashLabel = $('#selTrashLabel'), selTrashBtn = $('#selTrash');
  if (selTrashLabel) selTrashLabel.textContent = inTrash ? '还原' : '删除';
  if (selTrashBtn) {
    selTrashBtn.classList.toggle('danger', !inTrash);
    selTrashBtn.title = inTrash ? '还原到相册' : '移至回收站';
  }
}

/* ============================ modals ============================ */
let _activeModalClose = null;
function showModal(title, bodyHTML, onConfirm, confirmText = '确定', opts = {}) {
  if (_activeModalClose) { try { _activeModalClose(); } catch (e) {} }
  const bd = $('#modalBackdrop');
  const modalCls = opts && opts.modalClass ? `modal ${opts.modalClass}` : 'modal';
  const footHTML = (opts && opts.hideFoot) ? ''
    : `<div class="modal-foot"><button class="btn ghost" id="modalCancel">取消</button><button class="btn primary" id="modalOk">${esc(confirmText)}</button></div>`;
  bd.innerHTML = `<div class="${modalCls}"><div class="modal-head"><h3>${esc(title)}</h3><button id="modalX">✕</button></div>
    <div class="modal-body">${bodyHTML}</div>${footHTML}</div>`;
  bd.classList.add('show');
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (_activeModalClose === close) _activeModalClose = null;
    if (opts && typeof opts.onClose === 'function') { try { opts.onClose(); } catch (e) {} }
    bd.classList.remove('show');
    bd.innerHTML = '';
  };
  _activeModalClose = close;
  $('#modalX').onclick = close;
  const cancelBtn = $('#modalCancel'); if (cancelBtn) cancelBtn.onclick = close;
  bd.onclick = e => { if (e.target === bd) close(); };
  const okBtn = $('#modalOk');
  if (okBtn && typeof onConfirm === 'function') {
    okBtn.onclick = async () => { const val = await onConfirm(close); if (val !== false) close(); };
  }
  return close;
}
function showPrompt(title, label, def, cb) {
  return showModal(title, `<label>${esc(label)}</label><input type="text" id="promptInput" value="${esc(def)}" autofocus>`,
    async close => { const v = $('#promptInput')?.value.trim(); await cb(v); });
}
function showConfirmModal(title, message, onConfirm, confirmText = '确定', danger = false) {
  const close = showModal(title, `<p style="font-size:13px;line-height:1.65;color:var(--text-2);margin:4px 0 2px">${esc(message)}</p>`, onConfirm, confirmText);
  if (danger) {
    const okBtn = $('#modalOk');
    if (okBtn) { okBtn.style.background = 'var(--danger, #e5484d)'; okBtn.style.borderColor = 'var(--danger, #e5484d)'; }
  }
  return close;
}
function showAddToAlbum(ids) {
  const userAlbums = state.albums.filter(a => !a.rule || a.rule.type !== 'folder');
  const cards = userAlbums.map(a => {
    const activePhotos = (a.photos || []).map(id => byId(id)).filter(m => m && !m.trashed);
    const customCover = (a.customCover && a.cover) ? byId(a.cover) : null;
    const hasCustomCover = !!(customCover && !customCover.trashed && activePhotos.some(x => x.id === customCover.id));
    const covers = activePhotos.slice(0, 4);
    let coverHTML = `<div class="ph-icon">${FOLDER_ICON}</div>`;
    if (hasCustomCover) coverHTML = `<img loading="lazy" src="${thumbUrl(customCover.id)}">`;
    else if (covers.length >= 4) coverHTML = `<div class="card-multi">${covers.map(m => `<div><img loading="lazy" src="${thumbUrl(m.id)}"></div>`).join('')}</div>`;
    else if (covers.length) coverHTML = `<img loading="lazy" src="${thumbUrl(covers[0].id)}">`;
    return `<div class="pick-card" data-albumopt="${a.id}"><div class="pick-cover">${coverHTML}<span class="pick-check">✓</span></div><div class="pick-name">${esc(a.name)}</div></div>`;
  }).join('');
  showModal('添加到相册',
    `<label>选择相册</label>${cards ? `<div class="pick-grid">${cards}</div>` : '<div style="color:var(--text-3);font-size:12px;margin-bottom:12px">还没有相册，可在下方新建</div>'}
     <label style="margin-top:4px">或新建相册</label><input type="text" id="newAlbumName" placeholder="输入相册名称">`,
    async () => {
      let target = $('.pick-card.sel')?.dataset.albumopt;
      const newName = $('#newAlbumName').value.trim();
      if (newName) { const r = await api.albumCreate(newName); target = r.data.id; }
      if (!target) { toast('请选择或新建相册'); return false; }
      await api.albumAddPhotos(target, ids); toast('已添加到相册'); state.selected.clear(); updateSelection(); loadAll();
    }, '添加', { modalClass: 'modal-wide' });
  $$('.pick-card[data-albumopt]').forEach(o => o.onclick = () => {
    $$('.pick-card[data-albumopt]').forEach(x => x.classList.remove('sel'));
    o.classList.add('sel');
  });
}
function showAddToPerson(ids) {
  const activeMap = buildActivePeoplePhotoMap();
  const peopleSorted = state.people
    .map(p => ({ p, activeList: activeMap.get(p.id) || [] }))
    .filter(x => x.activeList.length > 0 || !(x.p.photos && x.p.photos.length))
    .sort((a, b) =>
      (b.activeList.length - a.activeList.length) ||
      String(a.p.name || '').localeCompare(String(b.p.name || ''), 'zh'));
  const cards = peopleSorted.map(({ p, activeList }) => {
    const cover = pickActivePersonCover(p, activeList);
    const coverHTML = cover
      ? `<img loading="lazy" src="${avatarUrl(p.id, cover.id)}" style="object-position:center" onerror="this.onerror=null;this.src='${thumbUrl(cover.id)}'">`
      : `<div class="ph-icon"><svg viewBox="0 0 24 24"><path d="M12 12a5 5 0 100-10 5 5 0 000 10zm0 2c-4 0-8 2-8 5v2h16v-2c0-3-4-5-8-5z" fill="currentColor"/></svg></div>`;
    return `<div class="pick-card" data-peropt="${p.id}"><div class="pick-cover">${coverHTML}<span class="pick-check">✓</span></div><div class="pick-name">${esc(p.name)}</div></div>`;
  }).join('');
  showModal('添加到人物',
    `<label>选择人物</label>${cards ? `<div class="pick-grid">${cards}</div>` : '<div style="color:var(--text-3);font-size:12px;margin-bottom:12px">还没有人物，可在下方新建</div>'}
     <label style="margin-top:4px">或新建人物</label><input type="text" id="newPersonName" placeholder="输入人物姓名">`,
    async () => {
      let target = $('.pick-card.sel')?.dataset.peropt;
      const newName = $('#newPersonName').value.trim();
      if (newName) { const r = await api.personCreate(newName, ids); target = r.data.id; }
      else if (target) { await api.personAddPhotos(target, ids); }
      else { toast('请选择或新建人物'); return false; }
      toast('已添加到人物'); state.selected.clear(); updateSelection(); loadAll();
    }, '添加', { modalClass: 'modal-wide' });
  $$('.pick-card[data-peropt]').forEach(o => o.onclick = () => {
    $$('.pick-card[data-peropt]').forEach(x => x.classList.remove('sel'));
    o.classList.add('sel');
  });
}
function showTagPicker(ids) {
  const opts = state.tags.map(t => `<div class="tag-opt ${ids.every(id => (byId(id).tags || []).includes(t.id)) ? 'sel' : ''}" data-tagopt="${t.id}">
    <span class="tag-dot" style="background:${t.color}"></span>${esc(t.name)}</div>`).join('');
  showModal('编辑标签', `<label>选择标签（可多选）</label><div class="tag-options">${opts}</div>
    <label style="margin-top:8px">新建标签</label><input type="text" id="newTagName" placeholder="输入标签名称">`,
    async close => {
      const selected = $$('.tag-opt.sel').map(o => o.dataset.tagopt);
      if ($('#newTagName').value.trim()) { const r = await api.tagCreate($('#newTagName').value.trim()); selected.push(r.data.id); }
      for (const id of ids) {
        const cur = byId(id).tags || [];
        for (const tid of new Set([...cur, ...selected])) if (!cur.includes(tid)) await api.toggleTag(id, tid);
        for (const tid of cur) if (!selected.includes(tid)) await api.toggleTag(id, tid);
      }
      toast('标签已更新'); state.selected.clear(); updateSelection(); loadAll();
    }, '保存');
  $$('.tag-opt').forEach(o => o.onclick = () => o.classList.toggle('sel'));
}

/* ============================ lightbox ============================ */
const _lbZoom = {
  scale: 1, tx: 0, ty: 0,
  dragging: false, moved: false,
  startX: 0, startY: 0, startTx: 0, startTy: 0,
  animTimer: null, swapTimer: null
};
function clearLbGhosts() {
  const stage = $('#lbStage');
  if (stage) $$('.lb-ghost', stage).forEach(g => g.remove());
}
function clampLbPan(scale, tx, ty) {
  const stage = $('#lbStage');
  const media = $('#lbMedia');
  const child = media && media.firstElementChild;
  if (!stage || !child || scale <= 1.01) return { tx: 0, ty: 0 };
  const sr = stage.getBoundingClientRect();
  const baseW = child.offsetWidth || (media.offsetWidth || sr.width);
  const baseH = child.offsetHeight || (media.offsetHeight || sr.height);
  const maxX = Math.max(0, (baseW * scale - sr.width) / 2 + 48);
  const maxY = Math.max(0, (baseH * scale - sr.height) / 2 + 48);
  return {
    tx: Math.max(-maxX, Math.min(maxX, tx)),
    ty: Math.max(-maxY, Math.min(maxY, ty))
  };
}
function applyLbZoom(animated = false) {
  const media = $('#lbMedia');
  const stage = $('#lbStage');
  if (!media) return;
  if (_lbZoom.swapTimer) { clearTimeout(_lbZoom.swapTimer); _lbZoom.swapTimer = null; }
  media.classList.remove('lb-swap-next', 'lb-swap-prev');
  if (_lbZoom.animTimer) { clearTimeout(_lbZoom.animTimer); _lbZoom.animTimer = null; }
  media.classList.toggle('lb-zoom-anim', !!animated);
  if (animated) {
    _lbZoom.animTimer = setTimeout(() => {
      _lbZoom.animTimer = null;
      const m = $('#lbMedia');
      if (m) m.classList.remove('lb-zoom-anim');
    }, 290);
  }
  if (_lbZoom.scale <= 1.001) {
    _lbZoom.scale = 1;
    _lbZoom.tx = 0;
    _lbZoom.ty = 0;
    media.style.transform = '';
    if (stage) stage.classList.remove('zoomed', 'dragging');
  } else {
    media.style.transform = `translate3d(${_lbZoom.tx.toFixed(1)}px, ${_lbZoom.ty.toFixed(1)}px, 0) scale(${_lbZoom.scale.toFixed(4)})`;
    if (stage) stage.classList.add('zoomed');
  }
}
function resetLbZoom() {
  _lbZoom.scale = 1;
  _lbZoom.tx = 0;
  _lbZoom.ty = 0;
  _lbZoom.dragging = false;
  _lbZoom.moved = false;
  if (_lbZoom.animTimer) { clearTimeout(_lbZoom.animTimer); _lbZoom.animTimer = null; }
  const media = $('#lbMedia');
  const stage = $('#lbStage');
  if (media) {
    media.classList.remove('lb-zoom-anim');
    media.style.transform = '';
  }
  if (stage) stage.classList.remove('zoomed', 'dragging');
}
function zoomLbAt(nextScale, clientX, clientY, animated = false) {
  const stage = $('#lbStage');
  if (!stage) return;
  const clampedScale = Math.max(1, Math.min(5, nextScale));
  if (clampedScale <= 1.02) {
    _lbZoom.scale = 1;
    _lbZoom.tx = 0;
    _lbZoom.ty = 0;
    applyLbZoom(animated);
    return;
  }
  const sr = stage.getBoundingClientRect();
  const cx = sr.left + sr.width / 2;
  const cy = sr.top + sr.height / 2;
  const px = (typeof clientX === 'number' ? clientX : cx) - cx;
  const py = (typeof clientY === 'number' ? clientY : cy) - cy;
  const prevScale = _lbZoom.scale || 1;
  const rawTx = px - ((px - _lbZoom.tx) / prevScale) * clampedScale;
  const rawTy = py - ((py - _lbZoom.ty) / prevScale) * clampedScale;
  const panned = clampLbPan(clampedScale, rawTx, rawTy);
  _lbZoom.scale = clampedScale;
  _lbZoom.tx = panned.tx;
  _lbZoom.ty = panned.ty;
  applyLbZoom(animated);
}
function spawnLbGhost(dir) {
  const stage = $('#lbStage');
  const media = $('#lbMedia');
  if (!stage || !media || !dir) return;
  clearLbGhosts();
  const curEl = media.firstElementChild;
  if (!curEl) return;
  let ghostContent = null;
  if (curEl.tagName === 'IMG' && curEl.complete && curEl.naturalWidth > 0) {
    const clone = curEl.cloneNode(false);
    clone.removeAttribute('id');
    clone.className = '';
    clone.draggable = false;
    ghostContent = clone;
  } else if (curEl.tagName === 'VIDEO') {
    const w = curEl.clientWidth || curEl.videoWidth || 0;
    const h = curEl.clientHeight || curEl.videoHeight || 0;
    if (curEl.readyState >= 2 && w > 0 && h > 0) {
      try {
        const cvs = document.createElement('canvas');
        cvs.width = Math.min(1280, Math.round(w));
        cvs.height = Math.max(1, Math.round(cvs.width * (h / w)));
        cvs.style.width = `${w}px`;
        cvs.style.height = `${h}px`;
        const ctx = cvs.getContext('2d');
        ctx.drawImage(curEl, 0, 0, cvs.width, cvs.height);
        ghostContent = cvs;
      } catch (e) {}
    }
    if (!ghostContent && curEl.poster) {
      const img = document.createElement('img');
      img.src = curEl.poster;
      img.draggable = false;
      ghostContent = img;
    }
  }
  if (!ghostContent) return;
  const ghost = document.createElement('div');
  ghost.className = `lb-ghost ${dir === 'next' ? 'lb-out-next' : 'lb-out-prev'}`;
  ghost.appendChild(ghostContent);
  stage.appendChild(ghost);
  const cleanup = () => { if (ghost.parentNode) ghost.remove(); };
  ghost.addEventListener('animationend', cleanup, { once: true });
  setTimeout(cleanup, 340);
}
function setLbInfoOpen(open) {
  state.infoOpen = !!open;
  $('#lightbox').classList.toggle('info-open', state.infoOpen);
  $('#lbInfoPanel').classList.toggle('show', state.infoOpen);
  const infoBtn = $('#lbInfo');
  if (infoBtn) infoBtn.classList.toggle('active', state.infoOpen);
  if (state.infoOpen) {
    try { renderLbInfo(); } catch (e) { console.error('[lbInfo]', e); }
  } else {
    destroyInfoMap();
  }
}

function openLightbox(ids, idx) {
  if (!ids.length) return;
  state.lightbox = { ids, idx, _thumbStart: -1, _thumbEnd: -1 };
  // 记录进入详情时的封面目标（地点城市 / 人物 / 智能分类AI场景 / 标签），便于在灯箱里设置为封面
  state.lightbox.coverTarget = currentCoverTarget();
  clearLbGhosts();
  resetLbZoom();
  const lb = $('#lightbox');
  lb.classList.remove('info-open', 'md3-lb-out', 'md3-lb-in');
  lb.classList.add('show');
  if (isMobileWeb()) {
    void lb.offsetWidth;
    lb.classList.add('md3-lb-in');
    setTimeout(() => lb.classList.remove('md3-lb-in'), 300);
  }
  $('#lbInfoPanel').classList.remove('show');
  const infoBtn = $('#lbInfo');
  if (infoBtn) infoBtn.classList.remove('active');
  state.infoOpen = false;
  stopSlideshow();
  renderLightbox();
  renderLbThumbs(true);
  pushMobileHistory('lightbox');
}
function closeLightbox(withMd3Anim = false) {
  const lb = $('#lightbox');
  const finalizeClose = () => {
    lb.classList.remove('show', 'info-open', 'md3-lb-out', 'md3-lb-in');
    stopSlideshow();
    destroyInfoMap();
    state.infoOpen = false;
    const infoBtn = $('#lbInfo');
    if (infoBtn) infoBtn.classList.remove('active');
    cancelLbThumbAnim();
    clearLbGhosts();
    resetLbZoom();
    // 使尚未完成的预览/原图异步加载失效，避免关闭后又把大图塞回隐藏灯箱。
    state.lightbox._token = (state.lightbox._token || 0) + 1;
    state.lightbox._thumbStart = -1;
    state.lightbox._thumbEnd = -1;
    $('#lbInfoPanel') && $('#lbInfoPanel').classList.remove('show');
    // 关闭即释放已解码大图与相邻预加载队列，避免位图常驻内存
    stopLightboxLive();
    stopLightboxHdr();
    clearTimeout(_lbPreloadTimer);
    lbFullCache.clear();
    lbPending.clear();
    const media = $('#lbMedia');
    if (media) media.replaceChildren();
  };
  if (withMd3Anim && isMobileWeb() && lb.classList.contains('show') && !lb.classList.contains('md3-lb-out')) {
    lb.classList.remove('md3-lb-in');
    void lb.offsetWidth;
    lb.classList.add('md3-lb-out');
    setTimeout(finalizeClose, 235);
    return;
  }
  finalizeClose();
}
function stopLightboxLive() {
  const oldBtn = $('#lbLiveBtn');
  if (oldBtn) oldBtn.remove();
  const oldVid = $('#lbLiveVideo');
  if (oldVid) {
    try { oldVid.pause(); oldVid.removeAttribute('src'); oldVid.load(); } catch (e) {}
    oldVid.remove();
  }
  const mEl = $('#lbMedia');
  if (mEl) mEl.classList.remove('lb-live-playing');
}
function mountLightboxLiveControl(mediaEl, m, token) {
  stopLightboxLive();
  const stage = $('#lbStage');
  if (!stage || !m || !hasLiveVideo(m)) return;
  const btn = document.createElement('button');
  btn.id = 'lbLiveBtn';
  btn.type = 'button';
  btn.className = 'lb-live-btn';
  btn.title = '点击播放动态照片';
  btn.innerHTML = `${LIVE_ICON}<span>LIVE</span>`;
  stage.appendChild(btn);

  let playing = false;
  let videoEl = null;
  const stopPlay = () => {
    playing = false;
    btn.classList.remove('playing');
    const sp = btn.querySelector('span'); if (sp) sp.textContent = 'LIVE';
    const mEl = $('#lbMedia'); if (mEl) mEl.classList.remove('lb-live-playing');
    if (videoEl) {
      const v = videoEl; videoEl = null;
      v.classList.remove('show');
      setTimeout(() => {
        try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) {}
        v.remove();
      }, 180);
    }
  };
  const startPlay = () => {
    if (token !== state.lightbox._token) return;
    if (playing) { stopPlay(); return; }
    playing = true;
    btn.classList.add('playing');
    const sp = btn.querySelector('span'); if (sp) sp.textContent = '播放中';
    const v = document.createElement('video');
    v.id = 'lbLiveVideo';
    v.className = 'lb-live-video';
    v.playsInline = true;
    const savedAudio = getSavedVideoAudio();
    v.volume = savedAudio.volume;
    v.muted = savedAudio.muted;
    v.loop = false;
    v.preload = 'auto';
    v.src = liveVideoUrl(m.id);
    v.addEventListener('playing', () => {
      if (videoEl === v) {
        v.classList.add('show');
        const mEl = $('#lbMedia'); if (mEl) mEl.classList.add('lb-live-playing');
      }
    });
    v.addEventListener('ended', () => { if (videoEl === v) stopPlay(); });
    v.addEventListener('error', () => {
      if (videoEl === v) {
        stopPlay();
        toast('动态照片视频解码失败');
      }
    });
    videoEl = v;
    // 挂载到 #lbStage 上，避免 HEIC 等异步预览图调用 mediaEl.replaceChildren() 时把正在播放的 Live 视频清掉
    stage.appendChild(v);
    const pr = v.play();
    if (pr && pr.catch) {
      pr.catch(() => {
        // 浏览器自动播放有声策略受限时自动静音重试，保证点开即自动播放
        v.muted = true;
        const pr2 = v.play();
        if (pr2 && pr2.catch) pr2.catch(() => stopPlay());
      });
    }
  };
  btn.onclick = e => { e.stopPropagation(); startPlay(); };
  // 点开/切换到动态照片时自动播放一遍，播完平滑回到清晰原图；随时可点击 LIVE 重播或停止
  startPlay();
}
function lbCurrent() { return byId(state.lightbox.ids[state.lightbox.idx]); }
function stopLightboxHdr() {
  const pill = $('#lbHdrPill');
  if (pill) pill.remove();
  const qPill = $('#lbQualityPill');
  if (qPill) qPill.remove();
  const cBtn = $('#lbVideoCenterBtn');
  if (cBtn) cBtn.remove();
  const v = $('#lbNativeVideo');
  if (v) {
    try { v.pause(); v.removeAttribute('src'); v.load(); v.remove(); } catch (e) {}
  }
}

/* ===== 移动网页端视频分辨率选择与后台硬解/软解转码流 ===== */
const VIDEO_QUALITY_TIERS = [
  { id: '4k',    label: '4K',    shortSide: 2160, maxLong: 3840, desc: '超高清 · 2160P' },
  { id: '2k',    label: '2K',    shortSide: 1440, maxLong: 2560, desc: '高清晰 · 1440P' },
  { id: '1080p', label: '1080P', shortSide: 1080, maxLong: 1920, desc: '全高清 · 省流' },
  { id: '720p',  label: '720P',  shortSide: 720,  maxLong: 1280, desc: '高清 · 省流推荐' },
  { id: '480p',  label: '480P',  shortSide: 480,  maxLong: 854,  desc: '标清 · 极速省流' },
  { id: '360p',  label: '360P',  shortSide: 360,  maxLong: 640,  desc: '流畅 · 最低带宽' }
];
let _videoTranscodeCapsCache = null;

function isIosSafariBrowser() {
  const ua = navigator.userAgent || '';
  const isIos = /iP(hone|od|ad)/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isSafari = /Safari/i.test(ua) && !/Chrome|CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);
  return isIos && isSafari;
}

function videoQualityLabel(q) {
  if (!q || q === 'native') return '原生';
  const hit = VIDEO_QUALITY_TIERS.find(t => t.id === q);
  return hit ? hit.label : '原生';
}

function getPreferredMobileVideoQuality() {
  const q = state.settings && state.settings.videoQuality;
  if (q === 'native' || VIDEO_QUALITY_TIERS.some(t => t.id === q)) return q;
  return 'native';
}

function setPreferredMobileVideoQuality(q) {
  const clean = (q === 'native' || VIDEO_QUALITY_TIERS.some(t => t.id === q)) ? q : 'native';
  if (state.settings) state.settings.videoQuality = clean;
  if (state.rawSettings && typeof state.rawSettings === 'object') {
    if (!state.rawSettings.webMobilePrefs || typeof state.rawSettings.webMobilePrefs !== 'object') state.rawSettings.webMobilePrefs = {};
    state.rawSettings.webMobilePrefs.videoQuality = clean;
  }
  if (window.__WEB_MODE__ && api.webPrefsSet) {
    api.webPrefsSet('mobile', { videoQuality: clean }).catch(() => {});
  }
}

function getAvailableVideoQualities(m, nativeDims = null) {
  const w = Math.max(0, Number((nativeDims && nativeDims.w) || (m && m.width)) || 0);
  const h = Math.max(0, Number((nativeDims && nativeDims.h) || (m && m.height)) || 0);
  const nativeDesc = (w && h) ? `${w} × ${h} · 原始码流` : '原始画质（不转码）';
  const list = [{ id: 'native', label: '原生', desc: nativeDesc, isNative: true }];
  if (!w || !h) {
    for (const t of VIDEO_QUALITY_TIERS) {
      if (t.shortSide <= 1080) list.push(t);
    }
    return list;
  }
  const srcShort = Math.min(w, h);
  const srcLong = Math.max(w, h);
  for (const t of VIDEO_QUALITY_TIERS) {
    if (srcShort > t.shortSide + 40 || srcLong > t.maxLong + 120) {
      list.push(t);
    }
  }
  return list;
}

function resolveEffectiveVideoQuality(m, preferredId, nativeDims = null) {
  if (!isMobileWeb() || !api.videoTranscodeUrl) return 'native';
  if (!preferredId || preferredId === 'native') return 'native';
  const list = getAvailableVideoQualities(m, nativeDims);
  return list.some(x => x.id === preferredId) ? preferredId : 'native';
}

function updateLightboxQualityBadge(qualityId, m) {
  const old = $('#lbQualityPill');
  if (old) old.remove();
  if (!isMobileWeb() || !qualityId || qualityId === 'native') return;
  const stage = $('#lbStage');
  if (!stage) return;
  const pill = document.createElement('button');
  pill.id = 'lbQualityPill';
  pill.type = 'button';
  pill.className = 'lb-quality-pill';
  const hwTxt = (_videoTranscodeCapsCache && _videoTranscodeCapsCache.hw) ? '硬解转码' : '后台转码';
  pill.innerHTML = `<span>${esc(videoQualityLabel(qualityId))}</span><small>· ${hwTxt}</small>`;
  if ($('#lbHdrPill')) pill.style.top = '48px';
  pill.onclick = e => { e.stopPropagation(); openVideoQualityPicker(m.id); };
  stage.appendChild(pill);
}

function openVideoQualityPicker(mediaId) {
  const m = byId(mediaId) || lbCurrent();
  if (!m || !isVideoItem(m)) return;
  if (!_videoTranscodeCapsCache && api.videoTranscodeCaps) {
    api.videoTranscodeCaps().then(r => {
      if (r && r.ok && r.data) _videoTranscodeCapsCache = r.data;
    }).catch(() => {});
  }
  const caps = _videoTranscodeCapsCache;
  const dims = (state.lightbox && state.lightbox._nativeDims && state.lightbox._nativeDims.id === m.id)
    ? state.lightbox._nativeDims
    : null;
  const tiers = getAvailableVideoQualities(m, dims);
  const prefQ = getPreferredMobileVideoQuality();
  const curQ = (state.lightbox && state.lightbox._videoQuality) || resolveEffectiveVideoQuality(m, prefQ, dims);

  const body = `<div class="vq-list">
      ${tiers.map(t => {
        const disabled = !t.isNative && caps && !caps.available;
        const on = t.id === curQ;
        return `<button type="button" class="vq-item${on ? ' on' : ''}" data-vq="${esc(t.id)}"${disabled ? ' disabled' : ''}>
          <span class="vq-item-main"><b>${esc(t.label)}</b><small>${esc(t.desc || '')}</small></span>
          <span class="vq-check">${on ? '✓' : ''}</span>
        </button>`;
      }).join('')}
    </div>`;

  showModal('视频分辨率', body, null, '', { hideFoot: true });
  const listEl = $('#modalBackdrop .vq-list');
  if (listEl) {
    $$('.vq-item', listEl).forEach(btn => {
      btn.onclick = () => {
        const chosen = btn.dataset.vq || 'native';
        if (_activeModalClose) _activeModalClose();
        setPreferredMobileVideoQuality(chosen);
        switchLightboxVideoQuality(m, chosen);
      };
    });
  }
}

function switchLightboxVideoQuality(m, qualityId) {
  const mediaEl = $('#lbMedia');
  const curVid = $('#lbNativeVideo', mediaEl);
  if (!mediaEl || !m || !isVideoItem(m)) return;
  const dims = (state.lightbox && state.lightbox._nativeDims && state.lightbox._nativeDims.id === m.id)
    ? state.lightbox._nativeDims
    : null;
  const effQ = resolveEffectiveVideoQuality(m, qualityId, dims);
  const prevOffset = Number((state.lightbox && state.lightbox._videoBaseOffset) || 0);
  const curPlayPos = curVid && Number.isFinite(curVid.currentTime) ? (prevOffset + curVid.currentTime) : 0;
  const wasPaused = curVid ? curVid.paused : false;
  const token = state.lightbox ? state.lightbox._token : 0;
  mountLightboxVideo(mediaEl, m, token, {
    qualityOverride: effQ,
    startSec: curPlayPos,
    autoPlayOverride: !wasPaused
  });
  const lbl = videoQualityLabel(effQ);
  if (effQ === 'native') {
    toast('已切换为「原生」视频流');
  } else {
    const modeTag = (_videoTranscodeCapsCache && _videoTranscodeCapsCache.hw) ? '硬解转码' : '后台转码';
    toast(`已切换为 ${lbl}（电脑${modeTag}）`);
  }
}

let _volSaveTimer = null;
function getSavedVideoAudio() {
  let vol = state.settings && state.settings.videoVolume;
  let muted = state.settings && state.settings.videoMuted;
  if (!window.__WEB_MODE__) {
    try {
      if (typeof vol !== 'number' || !Number.isFinite(vol)) {
        const lsV = localStorage.getItem('photos-video-volume');
        if (lsV !== null && lsV !== '' && Number.isFinite(Number(lsV))) vol = Number(lsV);
      }
      if (typeof muted !== 'boolean') {
        const lsM = localStorage.getItem('photos-video-muted');
        if (lsM === '1' || lsM === '0') muted = lsM === '1';
      }
    } catch (e) {}
  }
  vol = (typeof vol === 'number' && Number.isFinite(vol)) ? Math.max(0, Math.min(1, vol)) : 1;
  muted = !!muted;
  return { volume: vol, muted };
}
function saveVideoAudio(vol, muted) {
  const cleanVol = Math.round(Math.max(0, Math.min(1, Number(vol))) * 100) / 100;
  const cleanMuted = !!muted;
  if (!state.settings) state.settings = {};
  if (state.settings.videoVolume === cleanVol && state.settings.videoMuted === cleanMuted) return;
  state.settings.videoVolume = cleanVol;
  state.settings.videoMuted = cleanMuted;
  if (!window.__WEB_MODE__) {
    try {
      localStorage.setItem('photos-video-volume', String(cleanVol));
      localStorage.setItem('photos-video-muted', cleanMuted ? '1' : '0');
    } catch (e) {}
  }
  clearTimeout(_volSaveTimer);
  _volSaveTimer = setTimeout(() => {
    api.settingsSet({ videoVolume: cleanVol, videoMuted: cleanMuted }).catch(() => {});
  }, 180);
}
/**
 * 灯箱视频零拷贝 GPU 硬件解码播放器（支持 AMD VCN / Intel QSV / NVIDIA NVDEC）：
 *  - 显示器开启 HDR 时：Chromium Viz GPU 合成器原生输出 HDR10 / HLG / Dolby Vision 高动态范围画面；
 *  - 显示器为 SDR 时：Chromium Viz GPU 着色器自动完成零拷贝 HDR→SDR 色调映射（零 CPU/WebGL 帧拷贝开销，4K60 满帧丝滑）；
 *  - 播放前未解码状态：poster 封面使用服务端生成的精准 sRGB SDR 色彩预览帧，确保在任何显示器上未播放画面颜色准确；
 *  - 移动网页端支持按所选「视频分辨率」调用电脑端后台硬解/软解转码流以节省带宽；
 *  - 全局记忆音量与静音状态，下次打开任意视频自动按上次音量播放。
 */
function mountLightboxVideo(mediaEl, m, token, opts = {}) {
  stopLightboxHdr();
  const isHdr = isHdrVideo(m);
  const hdrCapable = displaySupportsHdr();
  const posterReady = previewReady.has(m.id);
  const posterSrc = posterReady ? previewUrl(m.id) : thumbUrl(m.id);

  const stage = $('#lbStage');
  if (isHdr && stage) {
    const pill = document.createElement('div');
    pill.id = 'lbHdrPill';
    pill.className = 'lb-hdr-pill';
    const fmtText = hdrFormatLabel(m);
    const modeDesc = hdrCapable ? 'HDR 原生显示' : 'SDR 色彩映射';
    pill.innerHTML = `<span>${esc(fmtText)}</span><small>· ${modeDesc}</small>`;
    pill.title = `${fmtText} 硬件解码（当前显示器：${hdrCapable ? '支持 HDR 原生输出' : 'SDR 显示器，GPU 自动色调映射'}）`;
    stage.appendChild(pill);
  }

  const nativeDims = (m.width && m.height)
    ? { id: m.id, w: Number(m.width), h: Number(m.height) }
    : ((state.lightbox && state.lightbox._nativeDims && state.lightbox._nativeDims.id === m.id) ? state.lightbox._nativeDims : null);
  if (state.lightbox && nativeDims) state.lightbox._nativeDims = nativeDims;

  const desiredQ = opts.qualityOverride !== undefined ? opts.qualityOverride : getPreferredMobileVideoQuality();
  const effQ = resolveEffectiveVideoQuality(m, desiredQ, nativeDims);
  const useTranscode = effQ !== 'native' && isMobileWeb() && !!api.videoTranscodeUrl;
  const startSec = Number(opts.startSec) > 0.2 ? Number(opts.startSec) : 0;

  if (state.lightbox) {
    state.lightbox._videoQuality = effQ;
    state.lightbox._videoBaseOffset = useTranscode ? startSec : 0;
  }

  if (useTranscode && !_videoTranscodeCapsCache && api.videoTranscodeCaps) {
    api.videoTranscodeCaps().then(r => {
      if (r && r.ok && r.data) {
        _videoTranscodeCapsCache = r.data;
        if (token === (state.lightbox && state.lightbox._token)) updateLightboxQualityBadge(effQ, m);
      }
    }).catch(() => {});
  }
  updateLightboxQualityBadge(effQ, m);

  const videoSrc = useTranscode
    ? api.videoTranscodeUrl(m.id, effQ, startSec, isIosSafariBrowser())
    : fileUrl(m.path, true);
  const autoPlay = opts.autoPlayOverride !== undefined ? !!opts.autoPlayOverride : shouldAutoplayVideo();
  mediaEl.innerHTML = `<video id="lbNativeVideo" src="${esc(videoSrc)}" poster="${posterSrc}" data-quality="${esc(effQ)}" controls playsinline preload="${useTranscode ? 'auto' : 'metadata'}"></video>`;
  const vidEl = $('#lbNativeVideo', mediaEl);
  if (vidEl) {
    // 视频详情页居中暂停/继续播放按钮：暂停时在画面正中显示，点击继续播放
    let centerBtn = null;
    if (stage) {
      centerBtn = document.createElement('button');
      centerBtn.id = 'lbVideoCenterBtn';
      centerBtn.type = 'button';
      centerBtn.className = 'lb-video-center-btn';
      centerBtn.title = '继续播放';
      centerBtn.setAttribute('aria-label', '继续播放');
      centerBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>';
      centerBtn.onclick = ev => {
        ev.preventDefault();
        ev.stopPropagation();
        if (vidEl.paused) {
          const p = vidEl.play();
          if (p && p.catch) p.catch(() => {});
        } else {
          vidEl.pause();
        }
      };
      stage.appendChild(centerBtn);
    }
    const syncCenterBtn = () => {
      if (!centerBtn || !centerBtn.isConnected) return;
      centerBtn.classList.toggle('show', !!vidEl.paused);
    };
    vidEl.addEventListener('play', syncCenterBtn);
    vidEl.addEventListener('playing', syncCenterBtn);
    vidEl.addEventListener('pause', syncCenterBtn);
    vidEl.addEventListener('ended', syncCenterBtn);
    syncCenterBtn();

    let applyingInit = true;
    const saved = getSavedVideoAudio();
    try {
      vidEl.volume = saved.volume;
      vidEl.muted = saved.muted;
    } catch (e) {}
    applyingInit = false;
    vidEl.addEventListener('volumechange', () => {
      if (applyingInit) return;
      saveVideoAudio(vidEl.volume, vidEl.muted);
    });
    if (!useTranscode) {
      vidEl.addEventListener('loadedmetadata', () => {
        if (vidEl.videoWidth && vidEl.videoHeight && state.lightbox) {
          const realDims = { id: m.id, w: vidEl.videoWidth, h: vidEl.videoHeight };
          state.lightbox._nativeDims = realDims;
          // 若扫描时未记录视频宽高，但视频真实分辨率高于后端记住的默认分辨率上限（如 4K/8K 视频记住 2K），自动无缝切入目标档位转码
          if (opts.qualityOverride === undefined && isMobileWeb() && api.videoTranscodeUrl && (!m.width || !m.height)) {
            const pref = getPreferredMobileVideoQuality();
            const resolved = resolveEffectiveVideoQuality(m, pref, realDims);
            if (resolved !== 'native' && token === state.lightbox._token) {
              mountLightboxVideo(mediaEl, m, token, {
                qualityOverride: resolved,
                startSec: vidEl.currentTime || startSec,
                autoPlayOverride: !vidEl.paused || autoPlay
              });
              return;
            }
          }
        }
        if (startSec > 0.2 && Number.isFinite(vidEl.duration) && startSec < vidEl.duration - 0.5) {
          try { vidEl.currentTime = startSec; } catch (e) {}
        }
      }, { once: true });
    } else {
      vidEl.addEventListener('error', () => {
        if (token !== (state.lightbox && state.lightbox._token)) return;
        if (vidEl.dataset.fallbackDone) return;
        vidEl.dataset.fallbackDone = '1';
        toast('后台转码流加载失败，已自动切回原生画质');
        mountLightboxVideo(mediaEl, m, token, { qualityOverride: 'native', startSec, autoPlayOverride: autoPlay });
      }, { once: true });
    }
    if (autoPlay) {
      const pr = vidEl.play();
      if (pr && pr.catch) pr.catch(() => { syncCenterBtn(); });
    }
  }
  if (!posterReady) {
    requestPreview(m.id, true, ok => {
      const v = $('#lbNativeVideo', mediaEl);
      if (ok && v && token === state.lightbox._token) v.poster = previewUrl(m.id);
    });
  }
}
/* ===== 灯箱人脸检测框：鼠标悬停人脸区域时展示 Immich 风格白框与人物姓名 ===== */
const lbFaceCache = new Map();
let _lbActiveFaces = null; // { mediaId, refW, refH, faces: [] }
let _lbFaceHoverBound = false;

function clearLbFaceOverlay() {
  _lbActiveFaces = null;
  const media = $('#lbMedia');
  if (media) {
    const old = media.querySelector('.lb-face-layer');
    if (old) old.remove();
  }
}

function layoutLbFaceOverlay() {
  const media = $('#lbMedia');
  if (!media || !_lbActiveFaces || !_lbActiveFaces.faces.length) return;
  const img = media.querySelector('img');
  if (!img || !img.complete || !img.naturalWidth || !img.naturalHeight) return;
  let layer = media.querySelector('.lb-face-layer');
  if (!layer) {
    layer = document.createElement('div');
    layer.className = 'lb-face-layer';
    media.appendChild(layer);
  }
  const mRect = media.getBoundingClientRect();
  const iRect = img.getBoundingClientRect();
  if (iRect.width < 16 || iRect.height < 16) return;
  // img 本身已使用 max-width/max-height 或 object-fit:contain，精确算出实际图像内容矩形
  const natRatio = img.naturalWidth / img.naturalHeight;
  const boxRatio = iRect.width / iRect.height;
  let drawW = iRect.width, drawH = iRect.height, offX = 0, offY = 0;
  if (natRatio > boxRatio) {
    drawH = iRect.width / natRatio;
    offY = (iRect.height - drawH) / 2;
  } else if (natRatio < boxRatio) {
    drawW = iRect.height * natRatio;
    offX = (iRect.width - drawW) / 2;
  }
  const scale = (_lbZoom && _lbZoom.scale) || 1;
  // layer 置于 #lbMedia 内，与 #lbMedia 共同参与 scale/translate，故用未缩放本地坐标定位
  const localLeft = (iRect.left - mRect.left) / scale + offX / scale;
  const localTop = (iRect.top - mRect.top) / scale + offY / scale;
  const localW = drawW / scale;
  const localH = drawH / scale;
  layer.style.left = `${localLeft}px`;
  layer.style.top = `${localTop}px`;
  layer.style.width = `${localW}px`;
  layer.style.height = `${localH}px`;

  if (layer.children.length !== _lbActiveFaces.faces.length) {
    layer.innerHTML = '';
    _lbActiveFaces.faces.forEach((f, idx) => {
      const box = document.createElement('div');
      box.className = 'lb-face-box';
      box.dataset.fi = String(idx);
      if (f.personName) {
        const lbl = document.createElement('span');
        lbl.className = 'lb-face-label';
        lbl.textContent = f.personName;
        box.appendChild(lbl);
      }
      layer.appendChild(box);
    });
  }
  _lbActiveFaces.faces.forEach((f, idx) => {
    const el = layer.children[idx];
    if (!el) return;
    // 适当外扩包裹整个头部与下巴，视觉与截图 2 一致
    const padX = f.nw * 0.10;
    const padTop = f.nh * 0.14;
    const padBot = f.nh * 0.08;
    const x0 = Math.max(0, f.nx - padX);
    const y0 = Math.max(0, f.ny - padTop);
    const x1 = Math.min(1, f.nx + f.nw + padX);
    const y1 = Math.min(1, f.ny + f.nh + padBot);
    el.style.left = `${(x0 * 100).toFixed(3)}%`;
    el.style.top = `${(y0 * 100).toFixed(3)}%`;
    el.style.width = `${((x1 - x0) * 100).toFixed(3)}%`;
    el.style.height = `${((y1 - y0) * 100).toFixed(3)}%`;
  });
}

function bindLbFaceHover() {
  if (_lbFaceHoverBound) return;
  _lbFaceHoverBound = true;
  const stage = $('#lbStage');
  if (!stage) return;
  stage.addEventListener('mousemove', e => {
    const layer = $('#lbMedia .lb-face-layer');
    if (!layer || !layer.children.length) return;
    const mx = e.clientX, my = e.clientY;
    for (let i = 0; i < layer.children.length; i++) {
      const box = layer.children[i];
      const r = box.getBoundingClientRect();
      const inside = mx >= r.left && mx <= r.right && my >= r.top && my <= r.bottom;
      box.classList.toggle('active', inside);
    }
  });
  stage.addEventListener('mouseleave', () => {
    const layer = $('#lbMedia .lb-face-layer');
    if (!layer) return;
    for (let i = 0; i < layer.children.length; i++) layer.children[i].classList.remove('active');
  });
  window.addEventListener('resize', () => {
    if (_lbActiveFaces) requestAnimationFrame(layoutLbFaceOverlay);
  });
}

async function mountLightboxFaces(mediaId, token) {
  clearLbFaceOverlay();
  bindLbFaceHover();
  if (!mediaId || !api.faceForPhoto) return;
  let data = lbFaceCache.get(mediaId);
  if (data === undefined) {
    try {
      const res = await api.faceForPhoto(mediaId);
      data = (res && res.ok && res.data) ? res.data : { refW: 0, refH: 0, faces: [] };
      if (lbFaceCache.size >= 60) {
        const firstKey = lbFaceCache.keys().next().value;
        if (firstKey !== undefined) lbFaceCache.delete(firstKey);
      }
      lbFaceCache.set(mediaId, data);
    } catch (e) {
      return;
    }
  }
  if (token !== state.lightbox._token || !data || !Array.isArray(data.faces) || !data.faces.length) return;
  _lbActiveFaces = { mediaId, refW: data.refW, refH: data.refH, faces: data.faces };
  const img = $('#lbMedia img');
  if (img) {
    if (img.complete && img.naturalWidth > 0) layoutLbFaceOverlay();
    else img.addEventListener('load', () => {
      if (token === state.lightbox._token) layoutLbFaceOverlay();
    }, { once: true });
  }
}

function renderLightbox() {
  const animDir = state.lightbox._anim || null;
  if (animDir) spawnLbGhost(animDir);
  resetLbZoom();
  clearLbFaceOverlay();
  stopLightboxLive();
  stopLightboxHdr();
  const m = lbCurrent(); if (!m) return;
  $('#lbName').textContent = m.name;
  $('#lbIndex').textContent = `${state.lightbox.idx + 1} / ${state.lightbox.ids.length}`;
  $('#lbFavorite').classList.toggle('faved', m.favorite);
  // 回收站里的照片显示「还原」而非「删除」，避免在回收站中重复删除
  const trashBtn = $('#lbTrash'), restoreBtn = $('#lbRestore');
  if (trashBtn) trashBtn.style.display = m.trashed ? 'none' : '';
  if (restoreBtn) restoreBtn.style.display = m.trashed ? '' : 'none';
  // 在地点城市 / 人物 / AI 场景 / 标签详情页中显示“设置为封面”
  const setCoverBtn = $('#lbSetCover');
  if (setCoverBtn) setCoverBtn.style.display = (state.lightbox.coverTarget && !m.trashed) ? '' : 'none';
  const media = $('#lbMedia');
  const token = (state.lightbox._token = (state.lightbox._token || 0) + 1);

  if (isVideoItem(m)) {
    mountLightboxVideo(media, m, token);
    warmNeighbors();
  } else {
    const cached = lbFullCache.get(m.id);
    if (cached) {
      cached.classList.add('full');
      media.replaceChildren(cached);
    } else if (isNativeBrowserImage(m)) {
      // 详细界面直接加载并显示原图（不先显示模糊缩略图，也不等待服务端生成预览图）
      const { img, ready } = loadImageDecoded(fileUrl(m.path), m.name);
      media.replaceChildren(img);
      ready.then(decoded => {
        if (token !== state.lightbox._token) return;
        lbCacheSet(m.id, decoded);
      }).catch(() => {
        // 原图异常/缺失时静默回退到预览图或缩略图，避免裂图
        if (token !== state.lightbox._token) return;
        requestPreview(m.id, true, ok => {
          if (token !== state.lightbox._token) return;
          const fb = loadImageDecoded(ok ? previewUrl(m.id) : thumbUrl(m.id), m.name);
          media.replaceChildren(fb.img);
        });
      });
    } else {
      // HEIC / TIFF / RAW 等浏览器无法直接解码的格式，走服务端高清预览图，失败再兜底缩略图
      requestPreview(m.id, true, async ok => {
        if (token !== state.lightbox._token) return;
        const src = ok ? previewUrl(m.id) : thumbUrl(m.id);
        const { img, ready } = loadImageDecoded(src, m.name);
        media.replaceChildren(img);
        try {
          const decoded = await ready;
          if (token === state.lightbox._token && ok) lbCacheSet(m.id, decoded);
        } catch (e) {
          if (token === state.lightbox._token && ok) {
            media.replaceChildren(loadImageDecoded(thumbUrl(m.id), m.name).img);
          }
        }
      });
    }
    preloadLbNeighbors(token);
    if (hasLiveVideo(m)) mountLightboxLiveControl(media, m, token);
    mountLightboxFaces(m.id, token);
  }
  $$('#lbThumbs img').forEach(img => img.classList.toggle('active', +img.dataset.i === state.lightbox.idx));
  if (animDir) {
    const mediaEl = $('#lbMedia');
    if (mediaEl) {
      if (_lbZoom.swapTimer) { clearTimeout(_lbZoom.swapTimer); _lbZoom.swapTimer = null; }
      mediaEl.classList.remove('lb-swap-next', 'lb-swap-prev');
      void mediaEl.offsetWidth;
      const cls = animDir === 'next' ? 'lb-swap-next' : 'lb-swap-prev';
      mediaEl.classList.add(cls);
      const clearSwap = () => {
        if (_lbZoom.swapTimer) { clearTimeout(_lbZoom.swapTimer); _lbZoom.swapTimer = null; }
        mediaEl.classList.remove('lb-swap-next', 'lb-swap-prev');
      };
      mediaEl.addEventListener('animationend', clearSwap, { once: true });
      _lbZoom.swapTimer = setTimeout(clearSwap, 320);
    }
    state.lightbox._anim = null;
  }
  if (state.infoOpen) renderLbInfo();
}
/* ===== 灯箱底部胶片条：左右严格对称滑动窗口 + 丝滑缓动居中 ===== */
const LB_THUMB_RADIUS = 16; // 左右各保留 16 张缩略图，保证 2K/4K 宽屏下两侧始终对称平衡
let _lbThumbAnimRaf = 0;
let _lbThumbTrimTimer = null;

function cancelLbThumbAnim() {
  if (_lbThumbAnimRaf) { cancelAnimationFrame(_lbThumbAnimRaf); _lbThumbAnimRaf = 0; }
  if (_lbThumbTrimTimer) { clearTimeout(_lbThumbTrimTimer); _lbThumbTrimTimer = null; }
}
function lbThumbStride(bar) {
  const imgs = bar ? bar.querySelectorAll('img') : null;
  if (imgs && imgs.length >= 2) {
    const step = imgs[1].offsetLeft - imgs[0].offsetLeft;
    if (step > 20) return step;
  }
  return 65; // 60px + 5px gap
}
function lbTargetScrollLeft(bar, active) {
  const barRect = bar.getBoundingClientRect();
  const aRect = active.getBoundingClientRect();
  const delta = (aRect.left + aRect.width / 2) - (barRect.left + barRect.width / 2);
  const maxScroll = Math.max(0, bar.scrollWidth - bar.clientWidth);
  return Math.max(0, Math.min(maxScroll, bar.scrollLeft + delta));
}
function centerLbThumb(instant = false, onDone = null) {
  const bar = $('#lbThumbs');
  if (!bar) { if (onDone) onDone(); return; }
  const active = bar.querySelector('img.active');
  if (!active) { if (onDone) onDone(); return; }
  if (_lbThumbAnimRaf) { cancelAnimationFrame(_lbThumbAnimRaf); _lbThumbAnimRaf = 0; }
  const startLeft = bar.scrollLeft;
  const targetLeft = lbTargetScrollLeft(bar, active);
  if (instant || Math.abs(targetLeft - startLeft) < 1) {
    bar.scrollLeft = targetLeft;
    if (onDone) onDone();
    return;
  }
  const duration = 260;
  const t0 = performance.now();
  const tick = now => {
    const p = Math.min(1, (now - t0) / duration);
    const ease = 1 - Math.pow(1 - p, 3); // cubic ease-out，起步干脆、落位顺滑
    bar.scrollLeft = startLeft + (targetLeft - startLeft) * ease;
    if (p < 1) {
      _lbThumbAnimRaf = requestAnimationFrame(tick);
    } else {
      _lbThumbAnimRaf = 0;
      bar.scrollLeft = targetLeft;
      if (onDone) onDone();
    }
  };
  _lbThumbAnimRaf = requestAnimationFrame(tick);
}
function createLbThumbImg(id, idx, isActive) {
  const img = document.createElement('img');
  img.src = thumbUrl(id);
  img.dataset.i = String(idx);
  if (isActive) img.className = 'active';
  img.onclick = () => lbJumpTo(idx);
  return img;
}
function lbJumpTo(i) {
  const ids = state.lightbox.ids;
  if (!ids || i < 0 || i >= ids.length || i === state.lightbox.idx) return;
  state.lightbox._anim = i > state.lightbox.idx ? 'next' : 'prev';
  state.lightbox.idx = i;
  renderLightbox();
  renderLbThumbs(false);
}
function trimLbThumbs(wantStart, wantEnd) {
  const bar = $('#lbThumbs');
  if (!bar) return;
  const stride = lbThumbStride(bar);
  let removedLeft = 0;
  while (bar.firstElementChild && Number(bar.firstElementChild.dataset.i) < wantStart) {
    bar.firstElementChild.remove();
    removedLeft++;
  }
  while (bar.lastElementChild && Number(bar.lastElementChild.dataset.i) >= wantEnd) {
    bar.lastElementChild.remove();
  }
  if (removedLeft > 0) {
    bar.scrollLeft = Math.max(0, bar.scrollLeft - removedLeft * stride);
  }
  state.lightbox._thumbStart = wantStart;
  state.lightbox._thumbEnd = wantEnd;
  // 裁剪后做一次无感精确校准，保证中心严丝合缝
  const active = bar.querySelector('img.active');
  if (active) bar.scrollLeft = lbTargetScrollLeft(bar, active);
}
function renderLbThumbs(instant = false) {
  const bar = $('#lbThumbs');
  if (!bar) return;
  const ids = state.lightbox.ids || [];
  const cur = state.lightbox.idx;
  if (!ids.length) { bar.innerHTML = ''; return; }

  cancelLbThumbAnim();
  const wantStart = Math.max(0, cur - LB_THUMB_RADIUS);
  const wantEnd = Math.min(ids.length, cur + LB_THUMB_RADIUS + 1);
  const oldStart = typeof state.lightbox._thumbStart === 'number' ? state.lightbox._thumbStart : -1;
  const oldEnd = typeof state.lightbox._thumbEnd === 'number' ? state.lightbox._thumbEnd : -1;
  const hasMounted = bar.children.length > 0 && oldStart >= 0 && oldEnd > oldStart;
  const overlaps = hasMounted && !(wantEnd <= oldStart || wantStart >= oldEnd);

  if (instant || !overlaps) {
    const frag = document.createDocumentFragment();
    for (let i = wantStart; i < wantEnd; i++) {
      frag.appendChild(createLbThumbImg(ids[i], i, i === cur));
    }
    bar.replaceChildren(frag);
    state.lightbox._thumbStart = wantStart;
    state.lightbox._thumbEnd = wantEnd;
    // 等一帧布局稳定后精准居中（首次打开直接落正中，不从左飞入）
    requestAnimationFrame(() => centerLbThumb(true));
    return;
  }

  // 1) 滑动前先补齐目标方向缺失的缩略图（不先删另一侧，保证滑动全程两侧都有图且无跳动）
  const stride = lbThumbStride(bar);
  if (wantStart < oldStart) {
    const frag = document.createDocumentFragment();
    for (let i = wantStart; i < oldStart; i++) {
      frag.appendChild(createLbThumbImg(ids[i], i, i === cur));
    }
    const addedLeft = oldStart - wantStart;
    bar.insertBefore(frag, bar.firstChild);
    bar.scrollLeft += addedLeft * stride;
    state.lightbox._thumbStart = wantStart;
  }
  if (wantEnd > oldEnd) {
    const frag = document.createDocumentFragment();
    for (let i = oldEnd; i < wantEnd; i++) {
      frag.appendChild(createLbThumbImg(ids[i], i, i === cur));
    }
    bar.appendChild(frag);
    state.lightbox._thumbEnd = wantEnd;
  }

  // 2) 更新高亮态并丝滑滚动到正中央
  for (const el of bar.children) {
    el.classList.toggle('active', Number(el.dataset.i) === cur);
  }
  // 3) 动画结束后再裁剪屏外多余节点，保持左右严格对称 [cur-16 .. cur+16]
  centerLbThumb(false, () => {
    _lbThumbTrimTimer = setTimeout(() => {
      _lbThumbTrimTimer = null;
      if (state.lightbox.idx === cur) trimLbThumbs(wantStart, wantEnd);
    }, 30);
  });
}
function lbNav(step) {
  const n = state.lightbox.ids.length;
  if (!n) return;
  state.lightbox._anim = step > 0 ? 'next' : 'prev';
  state.lightbox.idx = (state.lightbox.idx + step + n) % n;
  renderLightbox();
  renderLbThumbs(false);
}
function renderPhotoInfoInto(container, m, mapHostId, onRated, onJumpClose) {
  if (!container || !m) return;
  destroyInfoMap();
  const person = state.people.find(p => p.id === (m.person || m.aiPerson));
  const tagNames = (m.tags || []).map(id => (state.tags.find(t => t.id === id) || {}).name).filter(Boolean).join('、');
  const rows = [
    ['文件名', esc(m.name || '—')], ['拍摄时间', esc(fmtFull(m.date))], ['文件类型', esc((m.ext || '').toUpperCase() || '—')],
    ['尺寸', m.width && m.height ? `${m.width} × ${m.height}` : '—'], ['文件大小', esc(fmtSize(m.size))],
    ['相机', esc(m.camera || '—')], ['文件夹', esc(m.rel || '—')]
  ];
  const hasGeo = m.location && typeof m.location.lat === 'number' && typeof m.location.lon === 'number';
  const coordText = hasGeo ? `${m.location.lat.toFixed(5)}, ${m.location.lon.toFixed(5)}` : '';
  if (hasGeo) rows.push(['位置', `<span data-info-loc-row>${esc(coordText)}</span>`]);
  // EXIF 拍摄参数占位，异步从原图读取后填充（不要求重新扫描媒体库）
  const isVideo = isVideoItem(m);
  if (!isVideo) {
    rows.push(['光圈', '<span data-exif="aperture">—</span>']);
    rows.push(['曝光时间', '<span data-exif="exposure">—</span>']);
    rows.push(['ISO', '<span data-exif="iso">—</span>']);
    rows.push(['焦距', '<span data-exif="focal">—</span>']);
  }
  if (person) rows.push(['人物', esc(person.name) + (person.aiGenerated ? '（AI）' : '')]);
  if (tagNames) rows.push(['标签', esc(tagNames)]);
  if (m.aiScenes && m.aiScenes.length) rows.push(['AI 场景', esc(m.aiScenes.slice(0, 4).join('、'))]);
  const stars = [1, 2, 3, 4, 5].map(i => `<span class="${i <= (m.rating || 0) ? 'on' : ''}" data-r="${i}">★</span>`).join('');
  const locIconSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-6.5-5.5-6.5-11a6.5 6.5 0 1113 0c0 5.5-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/></svg>';
  container.innerHTML = rows.map(([k, v]) => `<div class="info-row"><span class="k">${esc(k)}</span><span class="v">${v}</span></div>`).join('') +
    `<div class="info-section">评分</div><div class="rating-stars">${stars}</div>` +
    (hasGeo ? `<div class="info-section">位置地图</div><div class="info-map-loc" data-info-loc>${locIconSvg}<span>正在解析位置…</span></div><div class="info-map" id="${mapHostId}"><div class="map-loading">正在加载地图…</div></div>` : '');
  $$('.rating-stars span', container).forEach(s => s.onclick = async () => {
    await api.setRating(m.id, +s.dataset.r);
    await loadAll($('#lightbox').classList.contains('show'));
    if (typeof onRated === 'function') onRated();
  });
  // 异步读取 EXIF 拍摄参数
  if (!isVideo && api.mediaExif) {
    api.mediaExif(m.id).then(r => {
      if (!r || !r.ok || !r.data || !container.isConnected) return;
      const d = r.data;
      ['aperture', 'exposure', 'iso', 'focal'].forEach(k => {
        const el = container.querySelector('[data-exif="' + k + '"]');
        if (el && d[k]) el.textContent = d[k];
      });
    }).catch(() => {});
  }
  // 异步离线解析并展示位置名称 + 加载位置小地图（独立实例，不影响地点-地图模式主地图）
  if (hasGeo) {
    resolveGeoDisplayName(m.location.lat, m.location.lon, m.id).then(name => {
      if (!container.isConnected) return;
      const rowEl = container.querySelector('[data-info-loc-row]');
      if (rowEl && name) rowEl.textContent = `${name} · ${coordText}`;
      const mapLocEl = container.querySelector('[data-info-loc] span');
      if (mapLocEl) mapLocEl.textContent = name || coordText;
    }).catch(() => {});
    renderInfoMap(m.location.lat, m.location.lon, mapHostId, onJumpClose);
  }
}

function renderLbInfo() {
  const m = lbCurrent(); if (!m) { destroyInfoMap(); return; }
  renderPhotoInfoInto($('#lbInfoBody'), m, 'lbInfoMap', () => renderLbInfo(), closeLightbox);
}
/** 灯箱信息面板内的位置小地图：
 *  - 服务商与图层（普通/卫星/公交）完全跟随「地点-地图模式」当前设置；
 *  - 地图中心固定为照片经纬度，禁止拖动，默认比例尺保持现状（zoom 15）；
 *  - 隐藏缩放按钮与方位/罗盘控件，默认上北下南；
 *  - 鼠标移到地图上滚动滚轮可缩放比例尺，中心始终是照片位置；
 *  - 位置用一个醒目的蓝色 pin 图标标注。独立于地点-地图模式主地图实例。 */
let _infoMapInstance = null, _infoMapProvider = null, _infoMapCleanup = null;
let _infoMapToolsOpen = false; // 信息面板地图的图层切换控件展开状态
let _infoMapZoom = 15;           // 信息面板地图当前缩放（滚轮缩放时记录，供跳转使用）
function destroyInfoMap() {
  if (_infoMapCleanup) { try { _infoMapCleanup(); } catch (e) {} _infoMapCleanup = null; }
  if (_infoMapInstance) {
    try {
      if (_infoMapProvider === 'baidu' && typeof _infoMapInstance.clearOverlays === 'function') _infoMapInstance.clearOverlays();
      else if (_infoMapProvider !== 'baidu' && typeof _infoMapInstance.destroy === 'function') _infoMapInstance.destroy();
    } catch (e) {}
  }
  _infoMapInstance = null; _infoMapProvider = null;
}
/** 位置标记图标（蓝色水滴 pin 的 SVG data URI） */
function infoPinIcon() {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="34" height="42" viewBox="0 0 34 42">'
    + '<path d="M17 1C8.7 1 2 7.7 2 16c0 10.5 15 25 15 25s15-14.5 15-25C32 7.7 25.3 1 17 1z" fill="#2f80ed" stroke="#fff" stroke-width="2.5"/>'
    + '<circle cx="17" cy="16" r="5.5" fill="#fff"/></svg>';
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}
function renderInfoMap(wgsLat, wgsLon, hostId = 'lbInfoMap', onJumpClose = null) {
  const host = document.getElementById(hostId); if (!host) return;
  const p = curProvider(), style = curStyle(), key = providerKey(p);
  if (!key) { host.innerHTML = '<div class="map-fallback" style="padding:16px;font-size:12px;color:#98a2b3">未配置 ' + MAP_PROVIDERS[p].name + ' Key，无法加载位置地图</div>'; return; }
  const [lat, lon] = toProvider(wgsLat, wgsLon, p); // WGS-84 → 当前厂商坐标系
  loadMapSdk(p, key).then(ok => {
    const h = document.getElementById(hostId);
    if (!ok || !h) return;
    h.innerHTML = '';
    try {
      let setZoomFn = null;
      const isDark = isDarkThemeActive();
      if (p === 'tencent') {
        const opts = {
          center: new TMap.LatLng(lat, lon), zoom: 15, rotation: 0, pitch: 0,
          baseMap: tencentBaseMap(style),
          draggable: false, scrollable: false, showControl: false
        };
        if (isDark && style !== 'satellite') opts.mapStyleId = 'DARK';
        const map = new TMap.Map(h, opts);
        try {
          new TMap.MultiMarker({
            map,
            styles: { pin: new TMap.MarkerStyle({ width: 34, height: 42, anchor: { x: 17, y: 42 }, src: infoPinIcon() }) },
            geometries: [{ id: 'loc', styleId: 'pin', position: new TMap.LatLng(lat, lon) }]
          });
        } catch (e) { try { new TMap.Marker({ position: new TMap.LatLng(lat, lon), map }); } catch (e2) {} }
        setZoomFn = d => { const z = Math.round(map.getZoom()) + d; map.setZoom(z); _infoMapZoom = z; map.setCenter(new TMap.LatLng(lat, lon)); };
        _infoMapInstance = map;
      } else if (p === 'amap') {
        const opts = { center: [lon, lat], zoom: 15, viewMode: '2D',
          dragEnable: false, rotateEnable: false, pitchEnable: false, scrollWheel: false, showLabel: true };
        if (style === 'satellite') opts.layers = [new AMap.TileLayer.Satellite(), new AMap.TileLayer.RoadNet()];
        else opts.mapStyle = isDark ? 'amap://styles/dark' : 'amap://styles/normal';
        const map = new AMap.Map(h, opts);
        if (style === 'bus') { try { map.add(new AMap.TileLayer.Traffic({ autoRefresh: false })); } catch (e) {} }
        try {
          // 显式指定 anchor:'bottom-center'，让水滴 pin 针尖严格落在经纬度中心点
          new AMap.Marker({
            position: [lon, lat],
            map,
            anchor: 'bottom-center',
            offset: new AMap.Pixel(0, 0),
            icon: new AMap.Icon({ size: new AMap.Size(34, 42), image: infoPinIcon(), imageSize: new AMap.Size(34, 42) })
          });
        } catch (e) { try { new AMap.Marker({ position: [lon, lat], map }); } catch (e2) {} }
        const recenterAmap = () => {
          if (_infoMapInstance !== map) return;
          try { map.resize(); map.setCenter([lon, lat], true); } catch (e) {}
        };
        map.on('complete', recenterAmap);
        setZoomFn = d => { const z = map.getZoom() + d; map.setZoom(z); _infoMapZoom = z; map.setCenter([lon, lat], true); };
        _infoMapInstance = map;
      } else {
        const map = new BMap.Map(h, { enableMapClick: false });
        map.centerAndZoom(new BMap.Point(lon, lat), 15);
        map.setMapType(style === 'satellite' ? BMAP_SATELLITE_MAP : BMAP_NORMAL_MAP);
        applyProviderMapTheme('baidu', map, style, isDark);
        map.disableDragging();
        map.disableScrollWheelZoom();
        try { map.disableDoubleClickZoom(); } catch (e) {}
        try { map.disablePinchToZoom(); } catch (e) {}
        if (style === 'bus') { try { map.addTileLayer(new BMap.TrafficLayer()); } catch (e) {} }
        try {
          const icon = new BMap.Icon(infoPinIcon(), new BMap.Size(34, 42), { anchor: new BMap.Size(17, 42) });
          map.addOverlay(new BMap.Marker(new BMap.Point(lon, lat), { icon }));
        } catch (e) { try { map.addOverlay(new BMap.Marker(new BMap.Point(lon, lat))); } catch (e2) {} }
        setZoomFn = d => { const z = map.getZoom() + d; map.centerAndZoom(new BMap.Point(lon, lat), z); _infoMapZoom = z; };
        _infoMapInstance = map;
      }
      _infoMapProvider = p;
      _infoMapZoom = 15; // 重建后回到默认比例尺
      // 右侧 EXIF 栏展开有 260ms 平移动画：动画落位后重算一次画布尺寸并强制回中，确保高德/腾讯/百度标记点严丝合缝位于正中央
      const activeMap = _infoMapInstance;
      setTimeout(() => {
        if (_infoMapInstance !== activeMap) return;
        try {
          if (p === 'amap') { activeMap.resize(); activeMap.setCenter([lon, lat], true); }
          else if (p === 'tencent') { if (activeMap.resize) activeMap.resize(); activeMap.setCenter(new TMap.LatLng(lat, lon)); }
          else if (p === 'baidu') { if (activeMap.checkResize) activeMap.checkResize(); activeMap.setCenter(new BMap.Point(lon, lat)); }
        } catch (e) {}
      }, 300);

      // —— 左上角图层切换控件（界面与地点-地图模式一致）——
      const gear = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.34 1.88l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.7 1.7 0 00-1.88-.34 1.7 1.7 0 00-1.03 1.56V21a2 2 0 11-4 0v-.09A1.7 1.7 0 008.9 19.4a1.7 1.7 0 00-1.88.34l-.06-.06a2 2 0 11-2.83-2.83l.06-.06A1.7 1.7 0 004.6 15a1.7 1.7 0 00-1.56-1.03H3a2 2 0 110-4h.09A1.7 1.7 0 004.6 8.9a1.7 1.7 0 00-.34-1.88l-.06-.06a2 2 0 112.83-2.83l.06.06A1.7 1.7 0 009 4.6a1.7 1.7 0 001.03-1.56V3a2 2 0 114 0v.09A1.7 1.7 0 0015.1 4.6a1.7 1.7 0 001.88-.34l.06-.06a2 2 0 112.83 2.83l-.06.06A1.7 1.7 0 0019.4 9v.09A1.7 1.7 0 0020.96 10H21a2 2 0 110 4h-.09a1.7 1.7 0 00-1.51 1z"/></svg>';
      const tools = `<button class="map-ctrl-toggle ${_infoMapToolsOpen ? 'on' : ''}" id="infoMapCtrlToggle" title="地图设置（服务商 / 样式）" aria-label="地图设置">${gear}</button>
        <div class="online-map-tools ${_infoMapToolsOpen ? 'open' : ''}" id="infoMapCtrlPanel">
          <div class="omt-row"><span>服务商</span>${Object.keys(MAP_PROVIDERS).map(k =>
            `<button data-info-provider="${k}" class="${k === p ? 'on' : ''}">${MAP_PROVIDERS[k].name.replace('地图','')}</button>`).join('')}</div>
          <div class="omt-row"><span>样式</span>${Object.keys(MAP_STYLES).map(k =>
            `<button data-info-style="${k}" class="${k === style ? 'on' : ''}">${MAP_STYLES[k]}</button>`).join('')}</div>
        </div>`;
      h.insertAdjacentHTML('beforeend', tools);
      const infoToggle = document.getElementById('infoMapCtrlToggle');
      const infoPanel = document.getElementById('infoMapCtrlPanel');
      if (infoToggle) infoToggle.onclick = ev => {
        ev.stopPropagation();
        _infoMapToolsOpen = !_infoMapToolsOpen;
        if (infoPanel) infoPanel.classList.toggle('open', _infoMapToolsOpen);
        infoToggle.classList.toggle('on', _infoMapToolsOpen);
      };
      // 切换服务商/样式：同步写入设置（地点-地图模式随之改变），再以新图层重建本地图
      $$('[data-info-provider]', h).forEach(b => b.onclick = async ev => {
        ev.stopPropagation();
        const np = b.dataset.infoProvider;
        if (!providerKey(np)) { toast(`请先在设置中填写${MAP_PROVIDERS[np].name} Key`); return; }
        await api.settingsSet({ mapProvider: np }); state.settings.mapProvider = np;
        renderInfoMap(wgsLat, wgsLon, hostId, onJumpClose);
      });
      $$('[data-info-style]', h).forEach(b => b.onclick = async ev => {
        ev.stopPropagation();
        const ns = b.dataset.infoStyle;
        await api.settingsSet({ mapStyle: ns }); state.settings.mapStyle = ns;
        renderInfoMap(wgsLat, wgsLon, hostId, onJumpClose);
      });
      // 点击地图画面：跳转到地点-地图模式，中心=照片位置、比例尺=当前缩放（临时视野，不缓存覆盖 settings.mapView）
      const onOpenPlaces = ev => {
        if (ev.target.closest('.map-ctrl-toggle') || ev.target.closest('.online-map-tools')) return;
        const zoom = _infoMapZoom || 15; // 用滚轮缩放时记录的当前缩放，避免 getZoom 时机偏差
        _ephemeralMapView = { zoom, lat: wgsLat, lon: wgsLon };
        _mapViewEphemeralSession = true;
        destroyInfoMap();
        if (typeof onJumpClose === 'function') onJumpClose();
        else closeLightbox();
        state.view = 'places'; state.placesMode = 'map'; state.cardOwner = null; state.mapToolsOpen = false;
        render();
      };
      h.addEventListener('click', onOpenPlaces);
      const prevCleanup = _infoMapCleanup;
      _infoMapCleanup = () => { if (prevCleanup) prevCleanup(); try { h.removeEventListener('click', onOpenPlaces); } catch (e) {} };

      // 滚轮缩放：只在地图区域内生效；缩放后重新锁定中心到照片位置
      let lastWheel = 0;
      const onWheel = e => {
        e.preventDefault();
        const now = Date.now();
        if (now - lastWheel < 120 || !setZoomFn) return;
        lastWheel = now;
        setZoomFn(e.deltaY < 0 ? 1 : -1);
      };
      h.addEventListener('wheel', onWheel, { passive: false });
      const prevCleanup2 = _infoMapCleanup;
      _infoMapCleanup = () => { if (prevCleanup2) prevCleanup2(); try { h.removeEventListener('wheel', onWheel); } catch (e) {} };
    } catch (e) { h.innerHTML = '<div class="map-fallback" style="padding:16px;font-size:12px;color:#98a2b3">位置地图加载失败</div>'; }
  }).catch(() => {
    const h = document.getElementById(hostId);
    if (h) h.innerHTML = '<div class="map-fallback" style="padding:16px;font-size:12px;color:#98a2b3">位置地图加载失败</div>';
  });
}
function stopSlideshow() {
  if (state.slideshow) { clearInterval(state.slideshow); state.slideshow = null; $('#lbSlideshow').classList.remove('active'); }
}
function startSlideshow() {
  if (state.slideshow) return stopSlideshow();
  if (state.lightbox.ids.length < 2) return toast('至少需要 2 张照片');
  $('#lbSlideshow').classList.add('active');
  state.slideshow = setInterval(() => lbNav(1), (state.settings.slideshowInterval || 3) * 1000);
  toast('幻灯片播放中');
}

/* ============================ AI ============================ */
// 2026-11-28：人脸识别与场景识别可同时运行，各自有独立的运行/取消状态。
const aiRunning = { faces: false, scenes: false };
function syncTrayAiRunning() {
  try {
    if (api && api.aiSyncRunning) {
      api.aiSyncRunning({ faces: !!aiRunning.faces, scenes: !!aiRunning.scenes });
    }
  } catch (e) {}
}
// 人脸识别 / 场景识别各自独立的进度（两项可并发，互不覆盖）。
// status: running | done | stopped | error；设置面板保留最终状态，工具栏仅运行中显示。
const aiProgress = {
  faces:  { done: 0, total: 0, pct: 0, status: '' },
  scenes: { done: 0, total: 0, pct: 0, status: '' }
};
let aiProgressLast = 'faces';
const AI_MODE_LABEL = { faces: '人脸识别', scenes: '场景识别' };
const AI_BTN_HTML = '<svg viewBox="0 0 24 24"><path d="M12 2l1.8 5.2L19 9l-5.2 1.8L12 16l-1.8-5.2L5 9l5.2-1.8L12 2zm7 11l.9 2.6L22.5 17l-2.6.9L19 20.5l-.9-2.6-2.6-.9 2.6-.9L19 13z" fill="currentColor"/></svg>AI 识别';
/** mode: 'faces' 人脸识别 | 'scenes' 场景识别。
 *  两项可并发：点同类型=切换该类型的启动/停止，不影响另一类型。 */
async function runAI(mode) {
  const doFaces = mode === 'faces';
  const doScenes = mode === 'scenes';
  const label = mode === 'faces' ? '人脸' : mode === 'scenes' ? '场景' : '';
  // 同类型正在运行 → 只停止该类型；否则启动该类型（两种可同时运行）
  if (aiRunning[mode]) { AI.cancel(mode); toast(`正在停止${label}识别…`); return; }
  const photos = state.media.filter(m => !m.trashed);
  if (!photos.length) { syncTrayAiRunning(); return toast('请先添加照片'); }
  // 查询已识别完成的照片，进度从实际进度起步（而非每次都从 0 开始）
  let doneIds = [];
  try { const r = await api.aiDoneIds(mode); if (r && r.ok) doneIds = r.data || []; } catch (e) {}
  const doneSet = new Set(doneIds);
  const baseline = doneIds.length;
  const pendingCount = photos.reduce((n, m) => n + (doneSet.has(m.id) ? 0 : 1), 0);
  if (!pendingCount) {
    startAIProgress(mode, photos.length, photos.length);
    finishAIProgress(mode, photos.length, photos.length, 'done');
    syncTrayAiRunning();
    toast(`${label}已全部识别（${photos.length}/${photos.length}），无需重复处理`);
    return;
  }
  aiRunning[mode] = true;
  syncTrayAiRunning();
  const btn = $('#aiBtn');
  btn.classList.add('running');
  btn.innerHTML = '识别中…';
  startAIProgress(mode, photos.length, baseline);
  toast(`AI 正在分析${label}照片${baseline ? `（已完成 ${baseline} 张，本次续识别 ${pendingCount} 张）` : ''}，请稍候`);
  try {
    const result = await AI.run(photos, {
      mode,
      doneIds, baseline,
      faces: doFaces, scenes: doScenes,
      faceConfidence: faceNum(state.settings.faceConfidence, 0.5, 0.99, 0.55),
      ...faceClusterOpts(),
      onProgress: (done, total) => {
        setAIProgress(mode, done, total);
        // 识别未完成时也把已落盘的场景标签/人脸分组实时显示出来（节流，避免拖慢识别）
        maybeLiveRefresh(mode, done, total);
      }
    });
    if (result.cancelled) {
      finishAIProgress(mode, result.doneTotal ?? result.processed ?? 0, photos.length, 'stopped');
      toast(`${label}识别已停止`);
      if (result.processed) await loadAll(); // 已识别的部分立即呈现，不因停止而丢失显示
    } else if (result.processed) {
      finishAIProgress(mode, result.doneTotal ?? result.processed, photos.length, 'done');
      const s = result.summary || {};
      const detail = doFaces ? `发现 ${s.facesFound || 0} 张人脸，聚合 ${s.peopleCount || 0} 个人物` : '已生成场景标签与图像语义向量';
      // 识别失败的照片不会落盘为结果，再次点击识别时会自动只补这些照片
      const failed = result.errored ? `，${result.errored} 张失败（重新识别可自动补齐）` : '';
      toast(`${label}识别完成：分析 ${result.processed} 张${failed}，${detail}`);
      await loadAll();
    } else {
      finishAIProgress(mode, baseline, photos.length, 'done');
      toast('AI 识别未产生结果（此前已完成 ' + baseline + ' 张）');
    }
  } catch (e) {
    finishAIProgress(mode, 0, photos.length, 'error');
    toast('AI 识别失败：' + e.message);
  } finally {
    aiRunning[mode] = false;
    syncTrayAiRunning();
    // 仅当两项都停止时才恢复按钮外观；UI 本身不变，只是避免一项还在跑就被重置
    if (!aiRunning.faces && !aiRunning.scenes) {
      btn.classList.remove('running');
      btn.innerHTML = AI_BTN_HTML;
    }
  }
}

/** 仅对选中人物涉及的照片组重新执行人脸检测与人物聚类（不重跑全库）。 */
async function reRecognizePeoplePhotos(personIds) {
  if (aiRunning.faces) return toast('人脸识别正在运行中，请先等待完成或停止后再试');
  const idSet = new Set(personIds || []);
  const photoIdSet = new Set();
  for (const p of state.people) {
    if (!idSet.has(p.id)) continue;
    for (const mid of (p.photos || [])) photoIdSet.add(mid);
  }
  for (const m of state.media) {
    if (!m || m.trashed) continue;
    if ((m.person && idSet.has(m.person)) || (m.aiPerson && idSet.has(m.aiPerson)) ||
        (Array.isArray(m.aiPeople) && m.aiPeople.some(pid => idSet.has(pid)))) {
      photoIdSet.add(m.id);
    }
  }
  const targetPhotos = state.media.filter(m => m && !m.trashed && photoIdSet.has(m.id));
  if (!targetPhotos.length) return toast('所选人物下没有可重新识别的照片');

  aiRunning.faces = true;
  syncTrayAiRunning();
  const btn = $('#aiBtn');
  btn.classList.add('running');
  btn.innerHTML = '识别中…';
  startAIProgress('faces', targetPhotos.length, 0);
  toast(`正在重新识别 ${targetPhotos.length} 张照片中的人脸…`);
  try {
    await api.aiClearFacesForIds(targetPhotos.map(m => m.id));
    const result = await AI.run(targetPhotos, {
      mode: 'faces',
      faces: true, scenes: false,
      faceConfidence: faceNum(state.settings.faceConfidence, 0.5, 0.99, 0.55),
      ...faceClusterOpts(),
      onProgress: (done, total) => setAIProgress('faces', done, total)
    });
    if (result.cancelled) {
      finishAIProgress('faces', result.processed || 0, targetPhotos.length, 'stopped');
      toast('人脸重新识别已停止');
    } else {
      finishAIProgress('faces', targetPhotos.length, targetPhotos.length, 'done');
      toast(`已完成 ${result.processed || targetPhotos.length} 张照片的人脸重新识别`);
    }
    resetPersonSelection();
    await loadAll();
  } catch (e) {
    finishAIProgress('faces', 0, targetPhotos.length, 'error');
    toast('重新识别失败：' + (e && e.message || e));
  } finally {
    aiRunning.faces = false;
    syncTrayAiRunning();
    if (!aiRunning.faces && !aiRunning.scenes) {
      btn.classList.remove('running');
      btn.innerHTML = AI_BTN_HTML;
    }
  }
}

/** 仅对选中场景或选中照片重新执行 AI 场景识别（不重跑全库，也不影响人脸数据）。 */
async function reRecognizeScenePhotos(mediaIds, sceneLabels = []) {
  if (aiRunning.scenes) return toast('场景识别正在运行中，请先等待完成或停止后再试');
  const idSet = new Set(mediaIds || []);
  const targetPhotos = state.media.filter(m => m && !m.trashed && idSet.has(m.id));
  if (!targetPhotos.length) return toast('没有可重新识别的照片');

  aiRunning.scenes = true;
  syncTrayAiRunning();
  const btn = $('#aiBtn');
  if (btn) {
    btn.classList.add('running');
    btn.innerHTML = '识别中…';
  }
  startAIProgress('scenes', targetPhotos.length, 0);
  toast(`正在重新识别 ${targetPhotos.length} 张照片的场景…`);
  try {
    await api.aiClearScenesForIds(targetPhotos.map(m => m.id), { sceneLabels });
    const result = await AI.run(targetPhotos, {
      mode: 'scenes',
      faces: false, scenes: true,
      onProgress: (done, total) => setAIProgress('scenes', done, total)
    });
    if (result.cancelled) {
      finishAIProgress('scenes', result.processed || 0, targetPhotos.length, 'stopped');
      toast('场景重新识别已停止');
    } else {
      finishAIProgress('scenes', targetPhotos.length, targetPhotos.length, 'done');
      toast(`已完成 ${result.processed || targetPhotos.length} 张照片的场景重新识别`);
    }
    resetSelection();
    await loadAll();
    if (isAiSceneDetailView() && currentPhotos().length === 0) {
      state.cardOwner = null;
      render();
    }
  } catch (e) {
    finishAIProgress('scenes', 0, targetPhotos.length, 'error');
    toast('重新识别失败：' + (e && e.message || e));
  } finally {
    aiRunning.scenes = false;
    syncTrayAiRunning();
    if (!aiRunning.faces && !aiRunning.scenes && btn) {
      btn.classList.remove('running');
      btn.innerHTML = AI_BTN_HTML;
    }
  }
}

function runSceneBatchAction(action) {
  const onOverview = isCategoryOverviewView();
  const onDetail = isAiSceneDetailView();
  if (!onOverview && !onDetail) return;

  let photoIds = [];
  let sceneLabels = [];
  let summaryDesc = '';

  if (onOverview) {
    sceneLabels = [...state.selectedScenes];
    if (!sceneLabels.length) return toast('请先选择至少一个 AI 场景分类');
    photoIds = collectScenePhotoIds(sceneLabels);
    const previewNames = sceneLabels.slice(0, 4).map(n => `「${esc(n)}」`).join('、') + (sceneLabels.length > 4 ? ` 等 ${sceneLabels.length} 个场景` : '');
    summaryDesc = `${previewNames}（共涉及 <b>${photoIds.length}</b> 张照片）`;
  } else {
    photoIds = [...state.selected];
    if (!photoIds.length) return toast('请先选择至少一张照片');
    const curLabel = state.cardOwner.slice(6);
    const remaining = currentPhotos().filter(m => !state.selected.has(m.id)).length;
    if (remaining === 0 && curLabel) sceneLabels = [curLabel];
    summaryDesc = `选中的 <b>${photoIds.length}</b> 张照片`;
  }

  if (action === 'delete') {
    showModal(
      onOverview ? '删除 AI 场景分类' : '删除场景识别结果',
      `<p style="font-size:13px;line-height:1.7;color:var(--text-2)">确定要删除 ${summaryDesc} 的 AI 场景识别结果吗？</p>
       <p style="font-size:12px;color:var(--text-3);margin-top:6px">仅清除场景识别标签与图像向量，并将这些照片设为<b>未扫描</b>状态；不会移至回收站，也不会删除原文件。</p>`,
      async () => {
        const r = await api.aiClearScenesForIds(photoIds, { sceneLabels });
        if (!r || !r.ok) {
          toast((r && r.error) || '删除场景识别结果失败');
          return false;
        }
        toast(onOverview
          ? `已删除 ${sceneLabels.length} 个场景，并将 ${photoIds.length} 张照片设为未扫描`
          : `已清除 ${photoIds.length} 张照片的场景识别并设为未扫描`);
        resetSelection();
        await loadAll();
        if (isAiSceneDetailView() && currentPhotos().length === 0) {
          state.cardOwner = null;
          render();
        }
      },
      '确认删除'
    );
    return;
  }

  if (action === 'rerec') {
    showModal(
      '重新识别场景',
      `<p style="font-size:13px;line-height:1.7;color:var(--text-2)">确定要对 ${summaryDesc} 重新执行 AI 场景识别吗？</p>
       <p style="font-size:12px;color:var(--text-3);margin-top:6px">将先清除这些照片原有的场景识别结果，再立即重新分析生成场景标签与语义向量。</p>`,
      () => {
        reRecognizeScenePhotos(photoIds, sceneLabels);
      },
      '重新识别'
    );
  }
}
// 识别过程中的低干扰实时刷新：
// 1) 若当前在「设置」页：只轻量化刷新状态文字，绝不重绘整页 DOM（避免打断用户操作）；
// 2) 若当前在浏览时间轴/地点/相册或打开灯箱：不打断用户滚动与看图；
// 3) 仅当用户正停留在「人物」（人脸识别）或「智能分类」（场景识别）时才按需节流刷新，
//    且人脸增量聚类运行在独立低优先级子进程中、每 15 秒最多一次，绝不卡界面。
let _lastLiveRefresh = 0;
let _liveRefreshing = false;
async function maybeLiveRefresh(mode, done, total) {
  if (!done || (total && done >= total)) return;
  const now = Date.now();
  const minGap = mode === 'faces' ? 15000 : 8000;
  if (now - _lastLiveRefresh < minGap || _liveRefreshing) return;
  _lastLiveRefresh = now;
  _liveRefreshing = true;
  try {
    if ($('#lightbox').classList.contains('show')) return;
    if (state.view === 'settings') {
      await refreshAIStatus();
      return;
    }
    if (mode === 'faces' && state.view === 'people' && !state.cardOwner) {
      try { await api.aiLiveRefresh({ faces: true, ...faceClusterOpts() }); } catch (e) { console.warn('[AI] 增量聚类失败', e); }
      await loadAll();
    } else if (mode === 'scenes' && state.view === 'category' && !state.cardOwner) {
      await loadAll();
    }
  } catch (e) {
    console.warn('[AI] 实时刷新失败', e);
  } finally {
    _liveRefreshing = false;
  }
}
function startAIProgress(mode, total, baseline = 0) {
  const st = aiProgress[mode]; if (!st) return;
  st.done = baseline || 0; st.total = total || 0;
  st.pct = st.total ? Math.min(100, st.done / st.total * 100) : 0;
  st.status = 'running';
  aiProgressLast = mode;
  renderAIProgress();
}
function setAIProgress(mode, done, total) {
  const st = aiProgress[mode]; if (!st) return;
  if (total != null) st.total = total;
  st.done = done || 0;
  st.pct = st.total ? Math.min(100, st.done / st.total * 100) : 0;
  st.status = 'running';
  aiProgressLast = mode;
  renderAIProgress();
}
function finishAIProgress(mode, done, total, status) {
  const st = aiProgress[mode]; if (!st) return;
  if (total != null) st.total = total;
  if (done != null) st.done = done;
  st.pct = status === 'done' ? 100 : (st.total ? Math.min(100, st.done / st.total * 100) : 0);
  st.status = status || 'done';
  aiProgressLast = mode;
  renderAIProgress();
}
function resetAIProgress(mode) {
  const st = aiProgress[mode]; if (!st) return;
  st.done = 0; st.total = 0; st.pct = 0; st.status = '';
  renderAIProgress();
}
function progressText(st) {
  if (st.status === 'running') return `${Math.round(st.pct)}% · 已识别 ${st.done}/${st.total}`;
  if (st.status === 'stopped') return `已停止 · ${st.done}/${st.total}`;
  if (st.status === 'error') return `失败 · ${st.done}/${st.total}`;
  if (st.status === 'done') return `已完成 · ${st.done}/${st.total}`;
  return '';
}
/** 同时刷新两处进度：设置面板内各自独立的进度条 + 时间轴右上角工具栏进度条。 */
function renderAIProgress() {
  // 设置面板：人脸识别 / 场景识别各自一条，保留最终状态供回看
  for (const mode of ['faces', 'scenes']) {
    const st = aiProgress[mode];
    const cap = mode === 'faces' ? 'Faces' : 'Scenes';
    const bar = $('#aiProg' + cap), txt = $('#aiProgText' + cap);
    const show = !!st.status;
    if (bar) {
      bar.style.display = show ? '' : 'none';
      $('.fill', bar).style.width = st.pct + '%';
    }
    if (txt) {
      txt.style.display = show ? '' : 'none';
      txt.textContent = progressText(st);
    }
  }
  // 时间轴右上角进度条：仅运行中显示；hover 显示百分比与已识别数/总数
  let bar = $('#aiProgress');
  const active = ['faces', 'scenes'].filter(m => aiProgress[m].status === 'running');
  if (!active.length) {
    if (bar && !bar._hideTimer) {
      bar._hideTimer = setTimeout(() => { const b = $('#aiProgress'); if (b) b.remove(); }, 1500);
    }
    return;
  }
  if (bar && bar._hideTimer) { clearTimeout(bar._hideTimer); bar._hideTimer = null; }
  if (!bar) {
    bar = document.createElement('div'); bar.id = 'aiProgress'; bar.className = 'ai-progress';
    $('.toolbar .tb-actions').appendChild(bar);
    bar.style.width = '70px';
    bar.innerHTML = '<div class="fill"></div>';
  }
  const last = aiProgress[aiProgressLast] && aiProgress[aiProgressLast].status === 'running'
    ? aiProgressLast : active[active.length - 1];
  $('.fill', bar).style.width = aiProgress[last].pct + '%';
  bar.title = active.map(m => `${AI_MODE_LABEL[m]}：${progressText(aiProgress[m])}`).join('\n');
}

/* ============================ events ============================ */
function bindEvents() {
  // titlebar
  $('#winMin').onclick = () => api.minimize();
  $('#winMax').onclick = () => api.maximize();
  $('#winClose').onclick = () => api.close();
  // 网页模式：隐藏顶部标题栏，将「退出登录」放到左下角侧边栏底部，并初始化手机端抽屉与底部导航
  if (window.__WEB_MODE__) {
    const foot = $('.sidebar-foot');
    if (foot && !$('#webLogoutBtn')) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'webLogoutBtn';
      btn.className = 'nav-item web-logout-nav';
      btn.title = '退出登录';
      btn.innerHTML = `<span class="ni-ic"><svg viewBox="0 0 24 24"><path d="M17 7l-1.41 1.41L18.17 11H8v2h10.17l-2.58 2.58L17 17l5-5-5-5zM4 5h8V3H4a2 2 0 00-2 2v14a2 2 0 002 2h8v-2H4V5z"/></svg></span><span class="ni-label">退出登录</span>`;
      const closeLogoutPop = () => {
        const pop = $('#webLogoutPopover');
        if (pop) pop.remove();
      };
      const openLogoutPop = () => {
        const existing = $('#webLogoutPopover');
        if (existing) { existing.remove(); return; }
        const pop = document.createElement('div');
        pop.id = 'webLogoutPopover';
        pop.className = 'web-logout-popover';
        pop.innerHTML = `
          <div class="web-logout-pop-title">确定退出登录吗？</div>
          <div class="web-logout-pop-actions">
            <button type="button" class="btn ghost" id="webLogoutCancel">取消</button>
            <button type="button" class="btn danger" id="webLogoutConfirm">退出</button>
          </div>`;
        document.body.appendChild(pop);
        const r = btn.getBoundingClientRect();
        const pw = pop.offsetWidth || 196;
        const ph = pop.offsetHeight || 86;
        const left = Math.max(8, Math.min(r.left, window.innerWidth - pw - 8));
        const top = Math.max(8, r.top - ph - 8);
        pop.style.left = left + 'px';
        pop.style.top = top + 'px';
        pop.onclick = ev => ev.stopPropagation();
        $('#webLogoutCancel', pop).onclick = closeLogoutPop;
        $('#webLogoutConfirm', pop).onclick = () => {
          closeLogoutPop();
          if (api.webLogout) api.webLogout();
        };
      };
      btn.onclick = ev => { ev.stopPropagation(); openLogoutPop(); };
      document.addEventListener('click', ev => {
        const pop = $('#webLogoutPopover');
        if (pop && !pop.contains(ev.target) && ev.target !== btn && !btn.contains(ev.target)) closeLogoutPop();
      });
      document.addEventListener('keydown', ev => { if (ev.key === 'Escape') closeLogoutPop(); });
      foot.appendChild(btn);
    }
    // 手机端顶部搜索框（仅网页模式窄屏显示，与 PC 搜索框完全共用逻辑）
    const toolbar = $('#toolbar');
    if (toolbar && !$('#mobileSearchBar')) {
      const sb = document.createElement('div');
      sb.id = 'mobileSearchBar';
      sb.className = 'mobile-search-bar';
      sb.innerHTML = `<svg class="ic" viewBox="0 0 24 24"><path d="M15.5 14h-.79l-.28-.27A6.47 6.47 0 0016 9.5 6.5 6.5 0 109.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>
        <input id="mobileSearchInput" type="search" placeholder="搜索人物、地点或标签等" autocomplete="off">
        <button id="mobileSearchClear" class="mobile-search-clear" type="button" title="清空搜索">✕</button>`;
      toolbar.insertBefore(sb, toolbar.firstChild);
      const mInp = $('#mobileSearchInput', sb);
      const mClr = $('#mobileSearchClear', sb);
      let mobSt = null, mobComp = false;
      mInp.addEventListener('compositionstart', () => { mobComp = true; });
      mInp.addEventListener('compositionend', () => {
        mobComp = false;
        const q = mInp.value.trim();
        state.search = q;
        $('#searchInput').value = mInp.value;
        syncSearchClearBtn();
        syncMobileSearchUI();
        clearTimeout(mobSt);
        mobSt = setTimeout(() => executeSearch(q), 120);
      });
      mInp.addEventListener('input', () => {
        const q = mInp.value.trim();
        state.search = q;
        $('#searchInput').value = mInp.value;
        syncSearchClearBtn();
        syncMobileSearchUI();
        if (mobComp) return;
        clearTimeout(mobSt);
        mobSt = setTimeout(() => executeSearch(q), q ? 220 : 0);
      });
      mInp.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !mobComp) {
          e.preventDefault();
          clearTimeout(mobSt);
          const q = mInp.value.trim();
          state.search = q;
          $('#searchInput').value = mInp.value;
          syncSearchClearBtn();
          syncMobileSearchUI();
          executeSearch(q);
          mInp.blur();
        }
      });
      mClr.onclick = () => {
        clearSearchState(true);
        syncMobileSearchUI();
      };
    }
    renderMobileTabbar();
    bindMobilePinchZoom();
    bindMobileBackGesture();
    bindMobileEdgeSwipeBack();
    bindMobileSearchScrollHide();

    // 手机端长按卡片/缩略图弹出右键菜单（替代鼠标右键）
    let lpTimer = null, lpStartX = 0, lpStartY = 0;
    const clearLp = () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } };
    $viewRoot.addEventListener('touchstart', e => {
      if (!isMobileWeb() || !e.touches || e.touches.length !== 1) return;
      const t = e.touches[0];
      const targetEl = e.target && e.target.closest && e.target.closest('.photo-tile, .m-item, [data-person], [data-album], [data-tag], [data-folder-album], [data-city]');
      if (!targetEl) return;
      lpStartX = t.clientX; lpStartY = t.clientY;
      clearLp();
      lpTimer = setTimeout(() => {
        lpTimer = null;
        try {
          targetEl.dispatchEvent(new MouseEvent('contextmenu', {
            bubbles: true, cancelable: true, clientX: lpStartX, clientY: lpStartY
          }));
        } catch (err) {}
      }, 520);
    }, { passive: true });
    $viewRoot.addEventListener('touchmove', e => {
      if (!lpTimer || !e.touches || !e.touches.length) return;
      const t = e.touches[0];
      if (Math.abs(t.clientX - lpStartX) > 12 || Math.abs(t.clientY - lpStartY) > 12) clearLp();
    }, { passive: true });
    $viewRoot.addEventListener('touchend', clearLp, { passive: true });
    $viewRoot.addEventListener('touchcancel', clearLp, { passive: true });
  }

  // 顶部返回按钮：固定位置与尺寸，覆盖城市 / 国家 / 地点点位 / 人物 / 智能分类 / 标签 / 相册 / 文件夹详情与回收站
  // 从 6 大集合详情点返回时恢复原总览页的滚动位置；从其他入口/回收站返回则回到顶部
  $('#tbPlaceBack').onclick = () => {
    const canRestoreOverview = (
      (state.view === 'folder' && !!state.folderAlbumId) ||
      ((state.view === 'album' || state.view === 'people' || state.view === 'category' || state.view === 'tags') && !!state.cardOwner) ||
      (state.view === 'places' && state.placesMode === 'city' && !!state.cardOwner)
    );
    const backView = state.view;
    if (state.view === 'trash') {
      const back = state.trashFrom && state.trashFrom !== 'trash' ? state.trashFrom : 'timeline';
      state.view = back; state.cardOwner = null; state.folderPath = null; state.folderAlbumId = null;
    } else if (state.view === 'folder') {
      state.folderAlbumId = null;
    } else {
      state.cardOwner = null;
    }
    _pendingRestoreScroll = canRestoreOverview
      ? { view: backView, top: _overviewScrollMap.get(backView) || 0 }
      : null;
    resetSelection();
    render();
    if (!_pendingRestoreScroll) $content.scrollTop = 0;
  };

  // 地点顶部固定切换栏（「城市 / 地图 / 足迹」固定在工具栏内，三标签切换按钮零位移）
  $$('#placesModeSeg .place-seg-btn').forEach(b => b.onclick = () => {
    if (state.view !== 'places' || state.cardOwner) return;
    const next = b.dataset.pm;
    if (state.placesMode === next) return;
    if (next === 'map' || next === 'footprint') {
      const hasAnyKey = Object.keys(MAP_PROVIDERS).some(k => !!providerKey(k));
      if (!providerKey(curProvider())) {
        if (!hasAnyKey) {
          showConfirmModal(
            '未配置地图 Key / AK',
            '使用地图和足迹功能前，请先在「设置 → 在线地图」中添加腾讯、高德或百度地图的 Key / AK。',
            () => {
              state.view = 'settings';
              render();
              setTimeout(() => {
                const el = $('#setMapProvider');
                const card = el && el.closest ? el.closest('.set-card') : null;
                if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
              }, 120);
            },
            '去设置添加'
          );
          return;
        }
        // 当前默认服务商未填 Key，但其他服务商已填 Key 时提示并保持在城市页，或让用户切到已填 Key 的服务商
        const avail = Object.keys(MAP_PROVIDERS).find(k => !!providerKey(k));
        if (avail) {
          state.settings.mapProvider = avail;
          api.settingsSet({ mapProvider: avail }).catch(() => {});
          toast(`已自动切换为已配置的${MAP_PROVIDERS[avail].name}`);
        }
      }
    }
    destroyTMap();
    state.mapToolsOpen = false;
    state.footprintActiveKey = null;
    state.placesMode = next;
    _ephemeralMapView = null;
    _mapViewEphemeralSession = false;
    renderPlacesView();
  });

  // nav（仅绑定带 data-view 的导航项，绝不覆盖收起/退出登录按钮）
  $$('.nav-item[data-view]').forEach(n => n.onclick = () => {
    if (window.__WEB_MODE__) document.documentElement.classList.remove('mobile-drawer-open');
    if (n.dataset.view === 'trash' && state.view !== 'trash') state.trashFrom = state.view; // 记住来源，供左上角返回
    _pendingRestoreScroll = null; // 从其他功能页跳转时始终回到最上方
    state.view = n.dataset.view; state.cardOwner = null; state.folderPath = null; state.folderAlbumId = null; state.mapToolsOpen = false; state.timelineLimit = 300;
    if (state.search) clearSearchState(false);
    _ephemeralMapView = null; _mapViewEphemeralSession = false;
    resetSelection();
    // 每次点进「地点」都回到最初状态：按城市分类 + 回到顶部
    if (state.view === 'places') { state.placesMode = 'city'; state.mapToolsOpen = false; destroyTMap(); }
    render();
    $content.scrollTop = 0;
  });

  // search：自然语言 + 多模态混合检索（支持 IME 中文输入防抖、回车直搜、ESC 清空）
  let st;
  let searchSeq = 0;
  let searchComposing = false;
  const $searchInput = $('#searchInput');
  const $searchClear = $('#searchClear');
  const $searchWrap = $('#searchWrap');
  const $sidebarEl = $('#sidebar');

  function openCollapsedSearchPop() {
    if (!document.documentElement.classList.contains('sidebar-collapsed')) {
      $searchInput && $searchInput.focus();
      return;
    }
    if ($searchWrap) $searchWrap.classList.add('pop-open');
    if ($sidebarEl) $sidebarEl.classList.add('search-pop-active');
    if ($searchInput) {
      $searchInput.focus();
      // 光标落至末尾，确保较长搜索词始终优先展示最后输入的内容
      const len = $searchInput.value.length;
      try { $searchInput.setSelectionRange(len, len); } catch (e) {}
      $searchInput.scrollLeft = $searchInput.scrollWidth;
    }
  }
  function closeCollapsedSearchPop() {
    if ($searchWrap) $searchWrap.classList.remove('pop-open');
    if ($sidebarEl) $sidebarEl.classList.remove('search-pop-active');
  }
  function syncSearchClearBtn() {
    const hasVal = !!($searchInput && $searchInput.value.trim());
    if ($searchClear) {
      $searchClear.style.display = hasVal ? '' : 'none';
      $searchClear.classList.toggle('visible', hasVal);
    }
    if ($searchWrap) {
      $searchWrap.classList.toggle('has-query', hasVal);
      $searchWrap.title = hasVal ? `当前搜索：${$searchInput.value.trim()}` : '搜索人物、地点或标签等';
    }
  }
  function clearSearchState(doRender = true) {
    clearTimeout(st);
    ++searchSeq;
    state.search = '';
    state.searchResult = null;
    state.semanticSearch = null;
    state.searchLoading = false;
    state.searchSort = 'relevance';
    if ($searchInput) $searchInput.value = '';
    syncSearchClearBtn();
    if (doRender) render();
  }
  async function executeSearch(q) {
    const query = String(q || '').trim();
    if (!query) { clearSearchState(true); return; }
    const seq = ++searchSeq;
    state.searchLoading = true;
    render();
    try {
      const r = await api.searchQuery(query, { aiSearch: state.settings.aiSearch !== false, limit: 500 });
      if (seq !== searchSeq || state.search.trim() !== query) return;
      state.searchLoading = false;
      if (r && r.ok && r.data) {
        state.searchResult = r.data;
        state.searchSort = r.data.sortMode === 'relevance' ? 'relevance' : 'date';
      } else {
        state.searchResult = null;
      }
      render();
      $content.scrollTop = 0;
    } catch (err) {
      if (seq !== searchSeq) return;
      state.searchLoading = false;
      state.searchResult = null;
      render();
    }
  }
  window._runQuickSearch = q => {
    $searchInput.value = q;
    state.search = q.trim();
    state.searchResult = null;
    syncSearchClearBtn();
    executeSearch(state.search);
  };
  window._clearGlobalSearch = () => clearSearchState(true);

  $searchInput.addEventListener('compositionstart', () => { searchComposing = true; });
  $searchInput.addEventListener('compositionend', () => {
    searchComposing = false;
    const q = $searchInput.value.trim();
    state.search = q;
    syncSearchClearBtn();
    clearTimeout(st);
    if (!q) { clearSearchState(true); return; }
    st = setTimeout(() => executeSearch(q), 180);
  });
  $searchInput.oninput = e => {
    syncSearchClearBtn();
    if (searchComposing) return;
    clearTimeout(st);
    const q = e.target.value.trim();
    state.search = q;
    if (!q) { clearSearchState(true); return; }
    state.searchLoading = true;
    render();
    st = setTimeout(() => executeSearch(q), 220);
  };
  $searchInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !searchComposing) {
      e.preventDefault();
      clearTimeout(st);
      const q = $searchInput.value.trim();
      state.search = q;
      syncSearchClearBtn();
      executeSearch(q);
      if (document.documentElement.classList.contains('sidebar-collapsed')) {
        $searchInput.blur();
        closeCollapsedSearchPop();
      }
      if (isMobileWeb()) {
        document.documentElement.classList.remove('mobile-drawer-open');
        $searchInput.blur();
      }
    } else if (e.key === 'Escape') {
      if ($searchInput.value) { e.preventDefault(); clearSearchState(true); }
      else { $searchInput.blur(); closeCollapsedSearchPop(); }
    }
  });
  if ($searchClear) $searchClear.onclick = e => { e.stopPropagation(); clearSearchState(true); $searchInput.focus(); };

  // 侧边栏「收起 / 展开」（仅保留图标，持久化记忆）
  const sidebarToggleBtn = $('#sidebarToggle');
  if (sidebarToggleBtn) {
    sidebarToggleBtn.onclick = () => {
      closeCollapsedSearchPop();
      const next = !document.documentElement.classList.contains('sidebar-collapsed');
      applySidebarCollapsed(next, true);
    };
  }
  // 收起态点击搜索：不展开侧边栏，仅原地浮出搜索输入框（焦点离开或回车后自动收回）
  if ($searchWrap) {
    $searchWrap.addEventListener('click', e => {
      if (!document.documentElement.classList.contains('sidebar-collapsed')) return;
      e.stopPropagation();
      if (!$searchWrap.classList.contains('pop-open')) openCollapsedSearchPop();
    });
  }
  document.addEventListener('mousedown', e => {
    if ($searchWrap && $searchWrap.classList.contains('pop-open')) {
      if (!e.target || !e.target.closest || !e.target.closest('#searchWrap')) {
        closeCollapsedSearchPop();
      }
    }
  });

  // density：右拉放大、左拉缩小（滑块 1..5 反向映射至档位 5..1），按当前界面独立记忆（默认全部为中）
  $('#densitySlider').oninput = e => {
    const d = 6 - (+e.target.value);
    if (!DENSITY[d]) return;
    const key = currentDensityKey();
    const map = Object.assign({}, state.settings.viewDensities || {});
    map[key] = d;
    state.settings.viewDensities = map;
    applyDensityVars(d);
    // 普通网格与全部详情页：统一使用 computeUnifiedMediaMetrics() 计算的精确像素尺寸
    syncPhotoGridCellSize();
    // 图库/自由/紧凑视图的格子尺寸与列数是 JS 按密度算好写死在 DOM 的，必须重渲染才立即生效
    refreshTimelineLayout(0);
    api.settingsSet({ viewDensities: map });
  };

  // sort（各个界面排序相互独立持久化：每个总览页与详情页各自记忆）
  $('#sortBtn').onclick = e => { e.stopPropagation(); $('#sortMenu').classList.toggle('show'); };
  $('#sortMenu').addEventListener('click', async e => {
    const btn = e.target && e.target.closest ? e.target.closest('button[data-sort]') : null;
    if (!btn) return;
    const nextSort = btn.dataset.sort;
    const ctx = currentSortContext();
    const key = currentSortKey();
    const map = Object.assign({}, state.settings.viewSorts || {});
    map[key] = nextSort;
    state.settings.viewSorts = map;
    if (ctx === 'folder') state.folderSort = nextSort;
    else if (ctx === 'tags') state.tagSort = nextSort;
    else if (ctx === 'album') state.albumSort = nextSort;
    else state.sort = nextSort;
    state.timelineLimit = 300;
    syncSortMenuUI();
    $('#sortMenu').classList.remove('show');
    render();
    $content.scrollTop = 0;
    await api.settingsSet({ viewSorts: map });
  });

  // 人物页顶部浮动多选操作条（与时间轴选择照片后上方弹出的样式一致：隐藏人物 / 合并人物 / 重新识别）
  async function runPersonBatchAction(act) {
    const ids = [...state.selectedPeople];
    if (!ids.length) return toast('请先点击选择人物');
    if (act === 'hide') {
      if (!confirm(`确定隐藏已选中的 ${ids.length} 位人物吗？隐藏后可在「设置 → 显示隐藏的人物」中查看。`)) return;
      const r = await api.personBatchHide(ids);
      if (r && r.ok) {
        toast(`已隐藏 ${ids.length} 位人物`);
        resetPersonSelection();
        await loadAll();
      } else toast((r && r.error) || '隐藏人物失败');
    } else if (act === 'merge') {
      if (ids.length < 2) return toast('合并人物请至少选择 2 位人物');
      const firstPerson = state.people.find(p => p.id === ids[0]);
      const defaultName = (firstPerson && firstPerson.name) || '未命名人物';
      const photoSet = new Set();
      for (const pid of ids) {
        const p = state.people.find(x => x.id === pid);
        if (p) (p.photos || []).forEach(mid => { const mm = byId(mid); if (mm && !mm.trashed) photoSet.add(mid); });
      }
      if (!confirm(`确定将选中的 ${ids.length} 位人物（共 ${photoSet.size} 张照片）合并为同一位人物吗？`)) return;
      showModal('修改人物名称',
        `<label>人物名称</label>
         <input type="text" id="mergePersonNameInput" value="${esc(defaultName)}" placeholder="请输入合并后的人物名称" autocomplete="off">`,
        async () => {
          const name = ($('#mergePersonNameInput')?.value || '').trim();
          if (!name) { toast('请输入人物名称'); return false; }
          const r = await api.personMerge(ids, name);
          if (r && r.ok) {
            toast(`已将 ${ids.length} 位人物合并为「${name}」`);
            resetPersonSelection();
            await loadAll();
          } else {
            toast((r && r.error) || '合并人物失败');
            return false;
          }
        }, '修改');
      setTimeout(() => {
        const inp = $('#mergePersonNameInput');
        if (inp) { inp.focus(); inp.select(); }
      }, 20);
    } else if (act === 'rerec') {
      const idSet = new Set(ids);
      const photoSet = new Set();
      for (const p of state.people) {
        if (idSet.has(p.id)) (p.photos || []).forEach(mid => { const mm = byId(mid); if (mm && !mm.trashed) photoSet.add(mid); });
      }
      for (const m of state.media) {
        if (!m || m.trashed) continue;
        if ((m.person && idSet.has(m.person)) || (m.aiPerson && idSet.has(m.aiPerson)) ||
            (Array.isArray(m.aiPeople) && m.aiPeople.some(pid => idSet.has(pid)))) {
          photoSet.add(m.id);
        }
      }
      if (!photoSet.size) return toast('所选人物下没有可重新识别的照片');
      if (!confirm(`确定对选中的 ${ids.length} 位人物涉及的 ${photoSet.size} 张照片重新执行人脸识别吗？`)) return;
      await reRecognizePeoplePhotos(ids);
    }
  }
  const perSelCancel = $('#perSelCancel');
  if (perSelCancel) perSelCancel.onclick = () => {
    resetPersonSelection();
    if (isPeopleOverviewView()) renderPeopleView();
  };
  const perSelAll = $('#perSelAll');
  if (perSelAll) perSelAll.onclick = () => {
    if (!isPeopleOverviewView()) return;
    const allIds = $$('[data-person]', $viewRoot).map(c => c.dataset.person);
    if (!allIds.length) return;
    if (state.selectedPeople.size >= allIds.length) state.selectedPeople.clear();
    else allIds.forEach(id => state.selectedPeople.add(id));
    syncPersonMultiBar();
    renderPeopleView();
  };
  const perSelDownload = $('#perSelDownload');
  if (perSelDownload) perSelDownload.onclick = async () => {
    const ids = [...state.selectedPeople];
    if (!ids.length) return toast('请先选择人物');
    const activeMap = buildActivePeoplePhotoMap();
    const groups = ids.map(pid => {
      const p = state.people.find(x => x.id === pid);
      const list = activeMap.get(pid) || [];
      return { name: (p && p.name) || '人物', ids: list.map(m => m.id) };
    }).filter(g => g.ids.length > 0);
    if (!groups.length) return toast('所选人物下没有可下载的照片或视频');
    const ok = await downloadMediaItems({ groups }, `所选 ${groups.length} 位人物`);
    if (ok) { resetPersonSelection(); renderPeopleView(); }
  };
  const perSelHide = $('#perSelHide'); if (perSelHide) perSelHide.onclick = () => runPersonBatchAction('hide');
  const perSelMerge = $('#perSelMerge'); if (perSelMerge) perSelMerge.onclick = () => runPersonBatchAction('merge');
  const perSelRerec = $('#perSelRerec'); if (perSelRerec) perSelRerec.onclick = () => runPersonBatchAction('rerec');

  // 通用集合多选顶栏（相册 / 标签 / 文件夹 / 城市）：全选 / 下载 / 删除（仅相册与标签）
  function renderCurrentCollectionView(kind) {
    if (kind === 'album') renderAlbumView();
    else if (kind === 'tag') renderTagsView();
    else if (kind === 'folder') renderFolderView();
    else if (kind === 'city') renderPlacesView();
  }
  const colSelCancel = $('#colSelCancel');
  if (colSelCancel) colSelCancel.onclick = () => {
    const k = state.colSelecting;
    resetCollectionSelection();
    renderCurrentCollectionView(k);
  };
  const colSelAll = $('#colSelAll');
  if (colSelAll) colSelAll.onclick = () => {
    const k = currentCollectionOverviewKind();
    if (!k) return;
    const cards = $$('[data-col-id]', $viewRoot);
    if (!cards.length) return;
    if (state.selectedCols.size >= cards.length) state.selectedCols.clear();
    else cards.forEach(c => state.selectedCols.add(c.dataset.colId));
    syncCollectionMultiBar();
    renderCurrentCollectionView(k);
  };
  const colSelDownload = $('#colSelDownload');
  if (colSelDownload) colSelDownload.onclick = async () => {
    const k = state.colSelecting;
    const selIds = [...state.selectedCols];
    if (!k || !selIds.length) return toast('请先选择项目');
    let groups = [];
    if (k === 'album') {
      groups = selIds.map(id => {
        const a = state.albums.find(x => x.id === id);
        if (!a) return null;
        const pids = (a.photos || []).filter(pid => { const m = byId(pid); return m && !m.trashed; });
        return { name: a.name || '相册', ids: pids };
      }).filter(g => g && g.ids.length);
    } else if (k === 'tag') {
      groups = selIds.map(id => {
        const t = state.tags.find(x => x.id === id);
        if (!t) return null;
        const pids = state.media.filter(m => !m.trashed && (m.tags || []).includes(id)).map(m => m.id);
        return { name: t.name || '标签', ids: pids };
      }).filter(g => g && g.ids.length);
    } else if (k === 'folder') {
      groups = selIds.map(id => {
        const a = state.albums.find(x => x.id === id && a.rule && a.rule.type === 'folder');
        if (!a) return null;
        const sub = (a.rule && a.rule.sub) || '';
        const name = sub ? sub.split('/').pop() : (a.name || '文件夹');
        const pids = (a.photos || []).filter(pid => { const m = byId(pid); return m && !m.trashed; });
        return { name, ids: pids };
      }).filter(g => g && g.ids.length);
    } else if (k === 'city') {
      const grpMap = new Map(((_placesData && _placesData.groups) || []).map(g => [g.key, g]));
      groups = selIds.map(key => {
        const g = grpMap.get(key);
        if (!g) return null;
        const label = (g.province && g.province !== g.name.replace(/市$/, '')) ? `${g.province}-${g.name}` : g.name;
        const pids = (g.ids || []).filter(pid => { const m = byId(pid); return m && !m.trashed; });
        return { name: label || '城市', ids: pids };
      }).filter(g => g && g.ids.length);
    }
    if (!groups.length) return toast('所选项目内没有可下载的照片或视频');
    const nounMap = { album: '个相册', tag: '个标签', folder: '个文件夹', city: '个城市' };
    const ok = await downloadMediaItems({ groups }, `所选 ${groups.length} ${nounMap[k] || '项'}`);
    if (ok) {
      resetCollectionSelection();
      renderCurrentCollectionView(k);
    }
  };
  const colSelDelete = $('#colSelDelete');
  if (colSelDelete) colSelDelete.onclick = () => {
    const k = state.colSelecting;
    const selIds = [...state.selectedCols];
    if ((k !== 'album' && k !== 'tag') || !selIds.length) return toast('请先选择项目');
    const title = k === 'album' ? '删除相册' : '删除标签';
    const what = k === 'album' ? '相册' : '标签';
    showModal(title,
      `<p style="font-size:13px;line-height:1.7;color:var(--text-2)">确定删除已选中的 ${selIds.length} 个${what}吗？</p>
       <p style="font-size:12px;color:var(--text-3);margin-top:6px">仅删除${what}映射关系，不会删除磁盘上的原始照片或视频文件。</p>`,
      async () => {
        for (const id of selIds) {
          if (k === 'album') await api.albumDelete(id);
          else await api.tagDelete(id);
        }
        toast(`已删除 ${selIds.length} 个${what}`);
        resetCollectionSelection();
        await loadAll();
      }, '删除');
  };
  const scnSelCancel = $('#scnSelCancel');
  if (scnSelCancel) scnSelCancel.onclick = () => {
    if (isCategoryOverviewView()) {
      resetSceneSelection();
      renderCategoryView();
    } else {
      resetSelection();
      render();
    }
  };
  const scnSelAll = $('#scnSelAll');
  if (scnSelAll) scnSelAll.onclick = () => {
    if (isCategoryOverviewView()) {
      const cards = $$('.card-scene[data-scene]', $viewRoot);
      if (!cards.length) return;
      if (state.selectedScenes.size >= cards.length) state.selectedScenes.clear();
      else cards.forEach(c => state.selectedScenes.add(c.dataset.scene));
      syncSceneMultiBar();
      renderCategoryView();
    } else if (isAiSceneDetailView()) {
      const all = currentPhotos();
      if (!all.length) return;
      if (state.selected.size >= all.length) state.selected.clear();
      else all.forEach(m => state.selected.add(m.id));
      $$('.photo', $viewRoot).forEach(el => el.classList.toggle('selected', state.selected.has(el.dataset.id)));
      updateSelection();
    }
  };
  const scnSelDownload = $('#scnSelDownload');
  if (scnSelDownload) scnSelDownload.onclick = async () => {
    if (isCategoryOverviewView()) {
      const labels = [...state.selectedScenes];
      if (!labels.length) return toast('请先选择 AI 场景分类');
      const groups = labels.map(label => ({
        name: label,
        ids: scenePhotos(label).map(m => m.id)
      })).filter(g => g.ids.length > 0);
      if (!groups.length) return toast('所选场景下没有可下载的照片或视频');
      const ok = await downloadMediaItems({ groups }, `所选 ${groups.length} 个场景`);
      if (ok) { resetSceneSelection(); renderCategoryView(); }
    } else if (isAiSceneDetailView()) {
      if (!state.selected.size) return toast('请先选择照片或视频');
      const ok = await downloadMediaItems({ ids: [...state.selected] });
      if (ok) { state.selected.clear(); updateSelection(); render(); }
    }
  };
  const scnSelRerec = $('#scnSelRerec'); if (scnSelRerec) scnSelRerec.onclick = () => runSceneBatchAction('rerec');
  const scnSelDelete = $('#scnSelDelete'); if (scnSelDelete) scnSelDelete.onclick = () => runSceneBatchAction('delete');
  document.addEventListener('click', () => {
    $('#sortMenu').classList.remove('show');
    const impMenu = $('#importMenu');
    if (impMenu) impMenu.classList.remove('show');
  });

  // view mode
  $$('#viewMode .seg-btn').forEach(b => b.onclick = async () => {
    $$('#viewMode .seg-btn').forEach(x => x.classList.remove('active')); b.classList.add('active');
    state.settings.view = b.dataset.mode; await api.settingsSet({ view: b.dataset.mode });
    if (state.view === 'timeline' || state.view === 'favorite' || state.view === 'video') render();
  });
  $$('#viewMode .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === timelineView()));

  // selection（人物总览页：多选人物；智能分类总览页：多选 AI 场景分类；其他页面：多选照片/视频）
  $('#selectBtn').onclick = () => {
    if (isPeopleOverviewView()) {
      if (state.personSelecting) {
        resetPersonSelection();
        renderPeopleView();
      } else {
        state.personSelecting = true;
        state.selectedPeople.clear();
        $('#selectBtn').textContent = '完成';
        syncPersonMultiBar();
        renderPeopleView();
      }
      return;
    }
    if (isCategoryOverviewView()) {
      if (state.sceneSelecting) {
        resetSceneSelection();
        renderCategoryView();
      } else {
        if (!$$('.card-scene', $viewRoot).length) {
          toast('暂无可选择的 AI 场景分类');
          return;
        }
        state.sceneSelecting = true;
        state.selectedScenes.clear();
        $('#selectBtn').textContent = '完成';
        syncSceneMultiBar();
        renderCategoryView();
      }
      return;
    }
    if (state.selecting) {
      resetSelection();
      $$('.photo.selected', $viewRoot).forEach(el => el.classList.remove('selected'));
    } else {
      state.selecting = true;
      $('#selectBtn').textContent = '完成';
      updateSelection();
    }
  };
  $('#selCancel').onclick = () => { resetSelection(); render(); };
  const selAllBtn = $('#selAll');
  if (selAllBtn) selAllBtn.onclick = () => {
    const all = currentPhotos();
    if (!all.length) return;
    if (state.selected.size >= all.length) state.selected.clear();
    else all.forEach(m => state.selected.add(m.id));
    $$('.photo', $viewRoot).forEach(el => el.classList.toggle('selected', state.selected.has(el.dataset.id)));
    updateSelection();
  };
  const selFolderCoverBtn = $('#selFolderCover');
  if (selFolderCoverBtn) selFolderCoverBtn.onclick = async () => {
    if (!state.selected.size) return toast('请先选择照片或视频');
    if (state.selected.size > 4) return toast('最多选择 4 张照片或视频作为文件夹封面');
    await setFolderCovers(state.folderAlbumId, [...state.selected]);
  };
  $('#selFavorite').onclick = async () => { if (!state.selected.size) return toast('请先选择照片或视频'); for (const id of state.selected) await api.toggleFavorite(id); toast('已更新收藏'); state.selected.clear(); updateSelection(); loadAll(); };
  $('#selAlbum').onclick = () => { if (!state.selected.size) return toast('请先选择照片或视频'); showAddToAlbum([...state.selected]); };
  $('#selPerson').onclick = () => { if (!state.selected.size) return toast('请先选择照片或视频'); showAddToPerson([...state.selected]); };
  $('#selTag').onclick = () => { if (!state.selected.size) return toast('请先选择照片或视频'); showTagPicker([...state.selected]); };
  $('#selDownload').onclick = async () => {
    if (!state.selected.size) return toast('请先选择照片或视频');
    const ok = await downloadMediaItems({ ids: [...state.selected] });
    if (ok) { resetSelection(); render(); }
  };
  $('#selTrash').onclick = async () => {
    if (!state.selected.size) return toast('请先选择照片或视频');
    const inTrash = state.view === 'trash';
    await api.trash([...state.selected], !inTrash);
    toast(inTrash ? '已还原到相册' : '已移至回收站');
    state.selected.clear(); updateSelection(); loadAll();
  };
  const selDeleteForeverBtn = $('#selDeleteForever');
  if (selDeleteForeverBtn) selDeleteForeverBtn.onclick = () => {
    const ids = [...state.selected];
    if (!ids.length) return toast('请先选择要永久删除的项目');
    showModal('永久删除',
      `<p style="font-size:13px;line-height:1.7;color:var(--text-2)">确定要从磁盘永久删除选中的 ${ids.length} 个项目吗？</p>
       <p style="font-size:12px;color:var(--danger);margin-top:6px">该操作将直接删除原文件夹中的原始图片/视频文件，无法恢复。</p>`,
      async () => {
        const r = await api.deleteForever(ids, { skipNativeConfirm: true });
        if (r && r.ok && r.data === true) {
          toast(`已永久删除 ${ids.length} 项`);
          resetSelection();
          await loadAll();
        } else {
          toast((r && r.error) || '删除失败');
        }
      }, '永久删除');
  };

  // AI：下拉菜单分别选择识别人脸 / 识别场景（不一起执行）
  $('#aiBtn').onclick = e => { e.stopPropagation(); $('#aiMenu').classList.toggle('show'); };
  $$('#aiMenu button').forEach(b => b.onclick = e => {
    e.stopPropagation();
    $('#aiMenu').classList.remove('show');
    runAI(b.dataset.ai);
  });
  document.addEventListener('click', () => $('#aiMenu').classList.remove('show'));

  // upload / import / scan / libs
  $('#importBtn').onclick = e => {
    if (!state.search.trim() && state.view === 'timeline') {
      e.stopPropagation();
      const menu = $('#importMenu');
      if (menu) menu.classList.toggle('show');
      return;
    }
    doImport();
  };
  $$('#importMenu button[data-upload]').forEach(b => b.onclick = async e => {
    e.stopPropagation();
    const menu = $('#importMenu');
    if (menu) menu.classList.remove('show');
    const kind = b.dataset.upload;
    if (kind === 'files') {
      const r = await api.uploadFiles();
      if (r && r.ok && r.data) {
        toast(`已上传 ${r.data.added || 0} 个文件到上传文件夹「${r.data.libName || ''}」`);
        await loadAll();
      } else if (r && !r.ok && r.error) {
        toast(r.error);
      }
    } else if (kind === 'folder') {
      const r = await api.uploadFolder();
      if (r && r.ok && r.data) {
        toast(`已上传 ${r.data.folders || 0} 个文件夹（共 ${r.data.added || 0} 项）到上传文件夹「${r.data.libName || ''}」`);
        await loadAll();
      } else if (r && !r.ok && r.error) {
        toast(r.error);
      }
    }
  });
  $('#emptyAddBtn').onclick = addLibrary;
  $('#addLibBtn').onclick = addLibrary;
  $('#scanBtn').onclick = async () => {
    if ($('#scanProgress').classList.contains('show')) return;
    $('#scanProgress').classList.add('show'); $('#scanText').textContent = '正在扫描媒体库…';
    const r = await api.scan();
    $('#scanProgress').classList.remove('show');
    if (r.ok) { toast(`扫描完成，共 ${r.data.total} 项`); loadAll(); }
  };
  api.onScanProgress(p => {
    if (p.total) $('#scanText').textContent = `正在扫描 ${p.done} / ${p.total}`;
  });
  // 监听 Windows 系统主题切换与主进程同步通知，跟随系统模式即时响应
  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onMq = e => {
      _systemDark = !!e.matches;
      if (normalizeThemeMode(state.settings.theme) === 'system') applyTheme('system', _systemDark);
    };
    if (mq.addEventListener) mq.addEventListener('change', onMq);
    else if (mq.addListener) mq.addListener(onMq);
  }
  if (api.onThemeChanged) {
    api.onThemeChanged(info => {
      if (!info) return;
      _systemDark = !!info.dark;
      if (info.mode) state.settings.theme = normalizeThemeMode(info.mode);
      const cur = normalizeThemeMode(state.settings.theme);
      applyTheme(cur, cur === 'system' ? _systemDark : undefined);
      const sel = $('#setTheme');
      if (sel && sel.value !== cur) sel.value = cur;
    });
  }
  if (api.onTraySettingsSync) {
    api.onTraySettingsSync(patch => {
      if (!patch || typeof patch !== 'object') return;
      Object.assign(state.settings, patch);
      if (patch.autoLaunch !== undefined) {
        const el = $('#setAutoLaunch');
        if (el) el.classList.toggle('on', !!patch.autoLaunch);
      }
      if (patch.startMinimized !== undefined) {
        const el = $('#setStartMinimized');
        if (el) el.classList.toggle('on', !!patch.startMinimized);
      }
    });
  }
  if (api.onTrayWebSync) {
    api.onTrayWebSync(info => {
      if (!info) return;
      if (info.enabled !== undefined) state.settings.webEnabled = !!info.enabled;
      if (info.openSettings && state.view !== 'settings') {
        const navBtn = document.querySelector('.nav-item[data-view="settings"]');
        if (navBtn) navBtn.click();
      } else if (state.view === 'settings') {
        initWebModeSettingsCard();
      }
      if (!info.ok && info.error) {
        toast(info.error);
      }
    });
  }
  if (api.onTrayToggleAi) {
    api.onTrayToggleAi(info => {
      if (!info || (info.mode !== 'faces' && info.mode !== 'scenes')) return;
      const mode = info.mode;
      const want = !!info.want;
      if (want && !aiRunning[mode]) {
        runAI(mode);
      } else if (!want && aiRunning[mode]) {
        runAI(mode);
      } else {
        syncTrayAiRunning();
      }
    });
  }
  if (api.themeGet) {
    api.themeGet().then(r => {
      if (r && r.ok && r.data) {
        _systemDark = !!r.data.dark;
        const cur = normalizeThemeMode(state.settings.theme || r.data.mode);
        applyTheme(cur, cur === 'system' ? _systemDark : undefined);
      }
    }).catch(() => {});
  }
  // 监听显示器 HDR 能力变化（例如将窗口从 SDR 屏拖到 HDR 屏，或在 Windows 设置里开关 HDR）
  if (window.matchMedia) {
    const onHdrDisplayChange = () => {
      if ($('#lightbox').classList.contains('show')) {
        const cur = lbCurrent();
        if (cur && isHdrVideo(cur)) renderLightbox();
      }
    };
    for (const q of ['(dynamic-range: high)', '(video-dynamic-range: high)']) {
      try {
        const mql = window.matchMedia(q);
        if (mql.addEventListener) mql.addEventListener('change', onHdrDisplayChange);
        else if (mql.addListener) mql.addListener(onHdrDisplayChange);
      } catch (e) {}
    }
  }
  // 后台异步迁移（如场景 v3 重分类 / 人脸后台重聚 / 全景与HDR补全）完成后平滑刷新内存数据
  if (api.onAiDataUpdated) {
    api.onAiDataUpdated(info => {
      if (info && info.type === 'model-imported' && api.modelsStatus) {
        api.modelsStatus().then(r => {
          if (r && r.ok && r.data) state.modelPacks = r.data;
          if (window.__WEB_MODE__) renderMobileTabbar();
          if (state.view === 'settings') refreshAIStatus();
          else render();
        }).catch(() => {});
        return;
      }
      const inLb = $('#lightbox').classList.contains('show');
      const skip = inLb || state.view === 'settings';
      loadAll(skip).then(() => { if (state.view === 'settings') refreshAIStatus(); }).catch(() => {});
    });
  }
  // 后台补齐的缩略图生成完成后，就地刷新对应格子/封面（加时间戳破缓存）
  api.onThumbReady(id => {
    const refresh = (img) => { img.src = thumbUrl(id) + '?v=' + Date.now(); img.style.opacity = ''; };
    const cell = $(`.photo[data-id="${id}"]`);
    if (cell) { const img = $('img', cell); if (img) refresh(img); }
    // 灯箱底部缩略图条里 data-i 对应的项
    const idx = state.lightbox.ids.indexOf(id);
    if (idx >= 0) {
      const t = $(`#lbThumbs img[data-i="${idx}"]`);
      if (t) refresh(t);
    }
  });
  // 后台历史动态照片与高像素补全完成后静默刷新视图
  if (api.onLiveUpdated) {
    api.onLiveUpdated(() => { loadAll($('#lightbox').classList.contains('show')); });
  }

  // lightbox
  $('#lbClose').onclick = closeLightbox;
  $('#lbPrev').onclick = () => lbNav(-1);
  $('#lbNext').onclick = () => lbNav(1);
  $('#lbInfo').addEventListener('click', () => {
    setLbInfoOpen(!state.infoOpen);
  });
  const lbMoreBtn = $('#lbMore');
  if (lbMoreBtn) {
    lbMoreBtn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      const menuEl = $('#ctxMenu');
      if (menuEl && menuEl.classList.contains('show') && menuEl.dataset.anchor === 'lbMore') {
        hideCtxMenu();
        return;
      }
      const m = lbCurrent();
      if (!m) return;
      showCtxMenu(e, m.id, state.lightbox.coverTarget || null, lbMoreBtn.getBoundingClientRect(), 'lbMore');
    });
  }
  $('#lbInfoClose').onclick = () => setLbInfoOpen(false);
  $('#lbSetCover').onclick = async () => {
    const target = state.lightbox.coverTarget, m = lbCurrent();
    if (!target || !m || m.trashed) return;
    await setItemCover(target, m.id);
  };
  $('#lbFavorite').addEventListener('click', async () => {
    const m = lbCurrent();
    if (!m) return;
    try {
      const r = await api.toggleFavorite(m.id);
      if (r && r.ok === false) { toast((r && r.error) || '收藏失败'); return; }
      m.favorite = !m.favorite;
      $('#lbFavorite').classList.toggle('faved', m.favorite);
      toast(m.favorite ? '已收藏' : '已取消收藏');
      loadAll();
    } catch (e) { console.error('[lbFavorite]', e); toast('收藏操作失败'); }
  });
  $('#lbDownload').onclick = async () => { const m = lbCurrent(); if (m) await downloadMediaItems({ ids: [m.id] }); };
  $('#lbFolder').onclick = () => { const m = lbCurrent(); if (m) api.showInFolder(m.id); };
  $('#lbSlideshow').onclick = startSlideshow;
  $('#lbTrash').onclick = () => {
    const m = lbCurrent();
    if (!m) return;
    showModal('移至回收站',
      `<p style="font-size:13px;line-height:1.7;color:var(--text-2)">确定要将「${esc(m.name)}」移到回收站吗？</p>
       <p style="font-size:12px;color:var(--text-3);margin-top:6px">移到回收站不会删除原文件，仅隐藏显示，可随时还原；清空回收站时才会删除原文件。</p>`,
      async () => {
        await api.trash([m.id], true);
        toast('已移至回收站');
        loadAll(); // 先刷新主界面数据，否则删掉最后一张时提前 return 会导致列表不更新
        const idx = state.lightbox.idx;
        state.lightbox.ids.splice(idx, 1);
        if (!state.lightbox.ids.length) return closeLightbox();
        state.lightbox.idx = Math.min(idx, state.lightbox.ids.length - 1);
        renderLightbox(); renderLbThumbs(true);
      }, '移至回收站');
  };
  $('#lbRestore').onclick = async () => {
    const m = lbCurrent();
    if (!m || !m.trashed) return;
    await api.trash([m.id], false);
    toast('已还原到相册');
    loadAll();
    const idx = state.lightbox.idx;
    state.lightbox.ids.splice(idx, 1);
    if (!state.lightbox.ids.length) return closeLightbox();
    state.lightbox.idx = Math.min(idx, state.lightbox.ids.length - 1);
    renderLightbox(); renderLbThumbs(true);
  };
  // 灯箱舞台交互（参考 Immich）：
  // 1) 滚轮缩放图片/视频（1x~5x 居中/鼠标锚点缩放），放大后支持拖拽平移
  // 2) 图片：整个显示区域（排除右侧展开的 EXIF 栏）左 1/3 单击上一张、右 1/3 单击下一张（均保留 EXIF 展开状态），中间 1/3-2/3 双击丝滑放大/还原
  // 3) 视频：仅点击视频画面区域（排除底部原生控制栏）切换暂停/播放，不误触发切图
  const lbStageEl = $('#lbStage');
  if (lbStageEl) {
    lbStageEl.addEventListener('wheel', e => {
      if (!$('#lightbox').classList.contains('show')) return;
      if (e.target.closest('.lb-nav, .lb-hdr-pill, .lb-live-btn')) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.18 : (1 / 1.18);
      const targetScale = _lbZoom.scale * factor;
      zoomLbAt(targetScale < 1.04 && e.deltaY > 0 ? 1 : targetScale, e.clientX, e.clientY, false);
    }, { passive: false });

    lbStageEl.addEventListener('pointerdown', e => {
      if (e.target && e.target.tagName === 'VIDEO') {
        e.target._lbDownPaused = e.target.paused;
        e.target._lbDownT = Date.now();
      }
    });

    const _lbPull = {
      armed: false, mode: null, canPullDown: false,
      startX: 0, startY: 0, startTime: 0,
      lastDy: 0, lastDx: 0, suppressClickUntil: 0, closing: false
    };
    const clearLbPullInlineStyles = () => {
      const lb = $('#lightbox');
      const media = $('#lbMedia');
      const topBar = $('#lightbox .lb-top');
      const thumbs = $('#lbThumbs');
      if (lb) { lb.style.transition = ''; lb.style.background = ''; lb.style.opacity = ''; }
      if (media) { media.style.transition = ''; media.style.transform = ''; media.style.opacity = ''; }
      if (topBar) { topBar.style.transition = ''; topBar.style.opacity = ''; }
      if (thumbs) { thumbs.style.transition = ''; thumbs.style.opacity = ''; }
    };
    const _origCloseLb = closeLightbox;
    // 确保每次关闭后内联手势样式已复位，下次打开详情页干净如初
    const finishPullClose = () => {
      _lbPull.closing = false;
      clearLbPullInlineStyles();
      _origCloseLb();
    };

    lbStageEl.addEventListener('mousedown', e => {
      if (e.button !== 0 || _lbPull.closing) return;
      if (e.target.closest('.lb-nav, .lb-hdr-pill, .lb-hdr-controls, .lb-live-btn')) return;
      if (e.target.tagName === 'VIDEO' && e.offsetY >= e.target.clientHeight - 54) return;
      if (_lbZoom.scale > 1.01) {
        _lbZoom.dragging = true;
        _lbZoom.moved = false;
        _lbZoom.startX = e.clientX;
        _lbZoom.startY = e.clientY;
        _lbZoom.startTx = _lbZoom.tx;
        _lbZoom.startTy = _lbZoom.ty;
        lbStageEl.classList.add('dragging');
        e.preventDefault();
        return;
      }
      // 未放大态：支持两类手势
      // 1) 在媒体高度范围内水平左→右拉（上一张） / 右→左拉（下一张）
      // 2) 在舞台中间 1/3~2/3（排除右侧 EXIF）且媒体高度内向下拉收起详情页
      const sr = lbStageEl.getBoundingClientRect();
      const child = $('#lbMedia img, #lbNativeVideo, #lbMedia video') || $('#lbMedia');
      if (!sr.width || !child) return;
      const mr = child.getBoundingClientRect();
      if (!mr.height) return;
      const inMediaY = e.clientY >= mr.top && e.clientY <= mr.bottom;
      if (!inMediaY) return;
      const fracX = (e.clientX - sr.left) / sr.width;
      _lbPull.armed = true;
      _lbPull.mode = null;
      _lbPull.canPullDown = (fracX >= 1 / 3 && fracX <= 2 / 3);
      _lbPull.startX = e.clientX;
      _lbPull.startY = e.clientY;
      _lbPull.startTime = Date.now();
      _lbPull.lastDy = 0;
      _lbPull.lastDx = 0;
    });

    window.addEventListener('mousemove', e => {
      if (_lbZoom.dragging) {
        const dx = e.clientX - _lbZoom.startX;
        const dy = e.clientY - _lbZoom.startY;
        if (Math.abs(dx) > 4 || Math.abs(dy) > 4) _lbZoom.moved = true;
        const panned = clampLbPan(_lbZoom.scale, _lbZoom.startTx + dx, _lbZoom.startTy + dy);
        _lbZoom.tx = panned.tx;
        _lbZoom.ty = panned.ty;
        applyLbZoom(false);
        return;
      }
      if (!_lbPull.armed || _lbPull.closing) return;
      const dx = e.clientX - _lbPull.startX;
      const dy = e.clientY - _lbPull.startY;
      _lbPull.lastDx = dx;
      _lbPull.lastDy = dy;
      if (!_lbPull.mode) {
        if (_lbPull.canPullDown && dy >= 14 && dy > Math.abs(dx) * 1.45) {
          _lbPull.mode = 'down';
          clearLbPullInlineStyles();
        } else if (Math.abs(dx) >= 16 && Math.abs(dx) > Math.abs(dy) * 1.45) {
          _lbPull.mode = 'horiz';
          clearLbPullInlineStyles();
        } else if (dy < -18) {
          _lbPull.armed = false;
          return;
        } else {
          return;
        }
      }
      const media = $('#lbMedia');
      if (_lbPull.mode === 'horiz') {
        const shift = dx * 0.65;
        const alpha = Math.max(0.55, 1 - Math.abs(dx) / 560);
        if (media) {
          media.style.transform = `translate3d(${shift.toFixed(1)}px, 0, 0)`;
          media.style.opacity = String(alpha.toFixed(3));
        }
        return;
      }
      const lb = $('#lightbox');
      const topBar = $('#lightbox .lb-top');
      const thumbs = $('#lbThumbs');
      const clampedDy = Math.max(0, dy);
      const scale = Math.max(0.84, 1 - clampedDy / 920);
      const bgAlpha = Math.max(0.14, 1 - clampedDy / 460);
      const chromeAlpha = Math.max(0, 1 - clampedDy / 220);
      if (media) media.style.transform = `translate3d(0, ${clampedDy.toFixed(1)}px, 0) scale(${scale.toFixed(4)})`;
      if (lb) lb.style.background = `rgba(16, 18, 22, ${bgAlpha.toFixed(3)})`;
      if (topBar) topBar.style.opacity = String(chromeAlpha.toFixed(3));
      if (thumbs) thumbs.style.opacity = String(chromeAlpha.toFixed(3));
    });

    const releaseLbDrag = () => {
      if (_lbZoom.dragging) {
        _lbZoom.dragging = false;
        lbStageEl.classList.remove('dragging');
        if (_lbZoom.moved) setTimeout(() => { _lbZoom.moved = false; }, 60);
      }
      if (!_lbPull.armed) return;
      const mode = _lbPull.mode;
      const dy = _lbPull.lastDy;
      const dx = _lbPull.lastDx;
      const dt = Math.max(1, Date.now() - _lbPull.startTime);
      _lbPull.armed = false;
      _lbPull.mode = null;
      if (!mode) return;

      _lbPull.suppressClickUntil = Date.now() + 140;
      const lb = $('#lightbox');
      const media = $('#lbMedia');
      const topBar = $('#lightbox .lb-top');
      const thumbs = $('#lbThumbs');

      if (mode === 'horiz') {
        const vx = Math.abs(dx) / dt;
        const triggerSwipe = (Math.abs(dx) >= 65 && Math.abs(dx) > Math.abs(dy) * 1.2) || (Math.abs(dx) >= 38 && Math.abs(dx) > Math.abs(dy) * 1.4 && vx > 0.35);
        if (triggerSwipe) {
          clearLbPullInlineStyles();
          // 左→右拉（dx > 0）切换上一张，右→左拉（dx < 0）切换下一张
          lbNav(dx > 0 ? -1 : 1);
        } else if (media) {
          media.style.transition = 'transform .18s cubic-bezier(.22,.61,.36,1), opacity .18s ease';
          media.style.transform = 'translate3d(0, 0, 0)';
          media.style.opacity = '1';
          setTimeout(() => { if (!_lbPull.closing && !_lbPull.mode) clearLbPullInlineStyles(); }, 190);
        }
        return;
      }

      const velocity = dy / dt;
      const shouldDismiss = (dy >= 90 && dy > Math.abs(dx) * 1.35) || (dy >= 52 && dy > Math.abs(dx) * 1.5 && velocity > 0.45);
      if (shouldDismiss) {
        _lbPull.closing = true;
        if (media) {
          media.style.transition = 'transform .22s cubic-bezier(.22,.61,.36,1), opacity .22s ease';
          media.style.transform = `translate3d(0, ${Math.round(dy + 96)}px, 0) scale(0.84)`;
          media.style.opacity = '0';
        }
        if (lb) {
          lb.style.transition = 'background .22s ease, opacity .22s ease';
          lb.style.background = 'rgba(16, 18, 22, 0)';
          lb.style.opacity = '0';
        }
        if (topBar) { topBar.style.transition = 'opacity .16s ease'; topBar.style.opacity = '0'; }
        if (thumbs) { thumbs.style.transition = 'opacity .16s ease'; thumbs.style.opacity = '0'; }
        setTimeout(finishPullClose, 220);
      } else {
        if (media) {
          media.style.transition = 'transform .2s cubic-bezier(.22,.61,.36,1)';
          media.style.transform = 'translate3d(0, 0, 0) scale(1)';
        }
        if (lb) {
          lb.style.transition = 'background .2s ease';
          lb.style.background = '';
        }
        if (topBar) { topBar.style.transition = 'opacity .18s ease'; topBar.style.opacity = ''; }
        if (thumbs) { thumbs.style.transition = 'opacity .18s ease'; thumbs.style.opacity = ''; }
        setTimeout(() => { if (!_lbPull.closing) clearLbPullInlineStyles(); }, 210);
      }
    };
    window.addEventListener('mouseup', releaseLbDrag);
    window.addEventListener('blur', releaseLbDrag);

    // 手机端触控手势（双指捏合缩放 / 放大后单指平移 / 左右滑切图 / 下拉收起 / 双击放大还原）
    const _lbTouch = {
      active: false, pinch: false, mode: null,
      startX: 0, startY: 0, lastDx: 0, lastDy: 0, startTime: 0,
      startDist: 0, startScale: 1, startTx: 0, startTy: 0,
      lastTapTime: 0, lastTapX: 0, lastTapY: 0
    };
    const touchDist = (t0, t1) => Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
    lbStageEl.addEventListener('touchstart', e => {
      if (!$('#lightbox').classList.contains('show') || _lbPull.closing) return;
      if (e.target.closest('.lb-nav, .lb-hdr-pill, .lb-hdr-controls, .lb-live-btn, .lb-video-center-btn, .lb-quality-pill')) return;
      if (e.touches.length === 2) {
        _lbTouch.active = true;
        _lbTouch.pinch = true;
        _lbTouch.mode = 'pinch';
        _lbTouch.startDist = Math.max(10, touchDist(e.touches[0], e.touches[1]));
        _lbTouch.startScale = _lbZoom.scale;
        return;
      }
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      // 手机端左右屏幕边缘 30px 预留给边缘返回手势，不与灯箱切图争抢触摸
      if (isMobileWeb() && (t.clientX <= 30 || t.clientX >= window.innerWidth - 30)) return;
      if (e.target.tagName === 'VIDEO') {
        const vr = e.target.getBoundingClientRect();
        if (t.clientY >= vr.bottom - 56) return;
      }
      _lbTouch.active = true;
      _lbTouch.pinch = false;
      _lbTouch.mode = _lbZoom.scale > 1.01 ? 'pan' : null;
      _lbTouch.startX = t.clientX;
      _lbTouch.startY = t.clientY;
      _lbTouch.lastDx = 0;
      _lbTouch.lastDy = 0;
      _lbTouch.startTime = Date.now();
      _lbTouch.startTx = _lbZoom.tx;
      _lbTouch.startTy = _lbZoom.ty;
    }, { passive: true });

    lbStageEl.addEventListener('touchmove', e => {
      if (!_lbTouch.active || _lbPull.closing) return;
      if (_lbTouch.pinch && e.touches.length === 2) {
        e.preventDefault();
        const dist = touchDist(e.touches[0], e.touches[1]);
        const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        const nextScale = Math.max(1, Math.min(5, _lbTouch.startScale * (dist / _lbTouch.startDist)));
        zoomLbAt(nextScale < 1.03 ? 1 : nextScale, cx, cy, false);
        return;
      }
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      const dx = t.clientX - _lbTouch.startX;
      const dy = t.clientY - _lbTouch.startY;
      _lbTouch.lastDx = dx;
      _lbTouch.lastDy = dy;

      if (_lbTouch.mode === 'pan') {
        e.preventDefault();
        const panned = clampLbPan(_lbZoom.scale, _lbTouch.startTx + dx, _lbTouch.startTy + dy);
        _lbZoom.tx = panned.tx;
        _lbZoom.ty = panned.ty;
        applyLbZoom(false);
        return;
      }
      if (!_lbTouch.mode) {
        if (dy >= 14 && dy > Math.abs(dx) * 1.35) {
          _lbTouch.mode = 'down';
          clearLbPullInlineStyles();
        } else if (Math.abs(dx) >= 12 && Math.abs(dx) > Math.abs(dy) * 1.25) {
          _lbTouch.mode = 'horiz';
          clearLbPullInlineStyles();
        } else {
          return;
        }
      }
      e.preventDefault();
      const media = $('#lbMedia');
      if (_lbTouch.mode === 'horiz') {
        const shift = dx * 0.72;
        const alpha = Math.max(0.55, 1 - Math.abs(dx) / 480);
        if (media) {
          media.style.transform = `translate3d(${shift.toFixed(1)}px, 0, 0)`;
          media.style.opacity = String(alpha.toFixed(3));
        }
        return;
      }
      const lb = $('#lightbox');
      const topBar = $('#lightbox .lb-top');
      const thumbs = $('#lbThumbs');
      const clampedDy = Math.max(0, dy);
      const scale = Math.max(0.84, 1 - clampedDy / 820);
      const bgAlpha = Math.max(0.14, 1 - clampedDy / 420);
      const chromeAlpha = Math.max(0, 1 - clampedDy / 200);
      if (media) media.style.transform = `translate3d(0, ${clampedDy.toFixed(1)}px, 0) scale(${scale.toFixed(4)})`;
      if (lb) lb.style.background = `rgba(16, 18, 22, ${bgAlpha.toFixed(3)})`;
      if (topBar) topBar.style.opacity = String(chromeAlpha.toFixed(3));
      if (thumbs) thumbs.style.opacity = String(chromeAlpha.toFixed(3));
    }, { passive: false });

    const finishLbTouch = e => {
      if (!_lbTouch.active) return;
      const mode = _lbTouch.mode;
      const dx = _lbTouch.lastDx;
      const dy = _lbTouch.lastDy;
      const dt = Math.max(1, Date.now() - _lbTouch.startTime);
      _lbTouch.active = false;
      _lbTouch.pinch = false;
      _lbTouch.mode = null;

      if (mode === 'pinch' || mode === 'pan') {
        _lbPull.suppressClickUntil = Date.now() + 260;
        return;
      }
      if (!mode) {
        // 检测双击照片丝滑放大/还原
        const now = Date.now();
        const isImgTarget = e && e.target && e.target.tagName === 'IMG';
        if (isImgTarget && (now - _lbTouch.lastTapTime) < 300 &&
            Math.hypot(_lbTouch.startX - _lbTouch.lastTapX, _lbTouch.startY - _lbTouch.lastTapY) < 40) {
          _lbTouch.lastTapTime = 0;
          _lbPull.suppressClickUntil = Date.now() + 320;
          if (_lbZoom.scale > 1.05) resetLbZoom(true);
          else zoomLbAt(2.4, _lbTouch.startX, _lbTouch.startY, true);
        } else {
          _lbTouch.lastTapTime = now;
          _lbTouch.lastTapX = _lbTouch.startX;
          _lbTouch.lastTapY = _lbTouch.startY;
        }
        return;
      }

      _lbPull.suppressClickUntil = Date.now() + 260;
      const lb = $('#lightbox');
      const media = $('#lbMedia');
      const topBar = $('#lightbox .lb-top');
      const thumbs = $('#lbThumbs');

      if (mode === 'horiz') {
        const vx = Math.abs(dx) / dt;
        const trigger = (Math.abs(dx) >= 52) || (Math.abs(dx) >= 28 && vx > 0.3);
        if (trigger) {
          clearLbPullInlineStyles();
          lbNav(dx > 0 ? -1 : 1);
        } else if (media) {
          media.style.transition = 'transform .18s cubic-bezier(.22,.61,.36,1), opacity .18s ease';
          media.style.transform = 'translate3d(0, 0, 0)';
          media.style.opacity = '1';
          setTimeout(() => { if (!_lbPull.closing && !_lbTouch.mode) clearLbPullInlineStyles(); }, 190);
        }
        return;
      }
      if (mode === 'down') {
        const vy = dy / dt;
        if (dy >= 85 || (dy >= 48 && vy > 0.42)) {
          _lbPull.closing = true;
          if (media) {
            media.style.transition = 'transform .22s cubic-bezier(.22,.61,.36,1), opacity .22s ease';
            media.style.transform = `translate3d(0, ${Math.round(dy + 96)}px, 0) scale(0.84)`;
            media.style.opacity = '0';
          }
          if (lb) { lb.style.transition = 'background .22s ease, opacity .22s ease'; lb.style.background = 'rgba(16,18,22,0)'; lb.style.opacity = '0'; }
          if (topBar) { topBar.style.transition = 'opacity .16s ease'; topBar.style.opacity = '0'; }
          if (thumbs) { thumbs.style.transition = 'opacity .16s ease'; thumbs.style.opacity = '0'; }
          setTimeout(finishPullClose, 220);
        } else {
          if (media) { media.style.transition = 'transform .2s cubic-bezier(.22,.61,.36,1)'; media.style.transform = 'translate3d(0,0,0) scale(1)'; }
          if (lb) { lb.style.transition = 'background .2s ease'; lb.style.background = ''; }
          if (topBar) { topBar.style.transition = 'opacity .18s ease'; topBar.style.opacity = ''; }
          if (thumbs) { thumbs.style.transition = 'opacity .18s ease'; thumbs.style.opacity = ''; }
          setTimeout(() => { if (!_lbPull.closing) clearLbPullInlineStyles(); }, 210);
        }
      }
    };
    lbStageEl.addEventListener('touchend', finishLbTouch);
    lbStageEl.addEventListener('touchcancel', finishLbTouch);

    lbStageEl.addEventListener('click', e => {
      if (e.target.closest('.lb-nav, .lb-hdr-pill, .lb-hdr-controls, .lb-live-btn, .lb-video-center-btn, .lb-quality-pill')) return;
      if (Date.now() < _lbPull.suppressClickUntil || _lbPull.closing) return;
      if (_lbZoom.moved) { _lbZoom.moved = false; return; }
      const cur = lbCurrent();
      if (!cur) return;
      if (isVideoItem(cur)) {
        const v = $('#lbNativeVideo') || $('#lbMedia video');
        if (v) {
          const vr = v.getBoundingClientRect();
          const sr = lbStageEl.getBoundingClientRect();
          if (vr.width > 0 && vr.height > 0) {
            const inVert = e.clientY >= vr.top && e.clientY <= vr.bottom;
            if (inVert) {
              // 视频左侧非视频区（与视频同高）切上一张，右侧非视频区（与视频同高）切下一张
              if (e.clientX < vr.left) { lbNav(-1); return; }
              if (e.clientX > vr.right) { lbNav(1); return; }
              // 点击视频画面本身（避开底部 54px 原生控制栏）：精准切换暂停/播放
              if (e.clientY < vr.bottom - 54) {
                e.preventDefault();
                e.stopPropagation();
                const unchanged = (typeof v._lbDownPaused === 'boolean') ? (v.paused === v._lbDownPaused) : true;
                if (unchanged) {
                  if (v.paused) v.play().catch(() => {});
                  else v.pause();
                }
                return;
              }
              return;
            }
          }
          // 手机端点击屏幕中间区域（含上下黑边居中区域）同样支持暂停/继续播放
          if (isMobileWeb() && sr.width > 0 && sr.height > 0) {
            const fx = (e.clientX - sr.left) / sr.width;
            const fy = (e.clientY - sr.top) / sr.height;
            if (fx >= 0.2 && fx <= 0.8 && fy >= 0.15 && fy <= 0.85) {
              e.preventDefault();
              e.stopPropagation();
              if (v.paused) v.play().catch(() => {});
              else v.pause();
            }
          }
        }
        return;
      }
      // 图片：放大态不误触左右切图；未放大按舞台宽度三段切换
      if (_lbZoom.scale > 1.05) return;
      const sr = lbStageEl.getBoundingClientRect();
      if (!sr.width) return;
      const frac = (e.clientX - sr.left) / sr.width;
      if (frac < 1 / 3) lbNav(-1);
      else if (frac > 2 / 3) lbNav(1);
    });

    lbStageEl.addEventListener('dblclick', e => {
      if (e.target.closest('.lb-nav, .lb-hdr-pill, .lb-hdr-controls, .lb-live-btn, .lb-video-center-btn, .lb-quality-pill')) return;
      if (Date.now() < _lbPull.suppressClickUntil || _lbPull.closing) return;
      const cur = lbCurrent();
      if (!cur) return;
      // 视频：双击视频显示区域切换全屏播放 / 退出全屏回到详情界面
      if (isVideoItem(cur)) {
        const v = $('#lbNativeVideo') || $('#lbMedia video');
        if (!v) return;
        const vr = v.getBoundingClientRect();
        const inVid = e.clientX >= vr.left && e.clientX <= vr.right && e.clientY >= vr.top && e.clientY <= vr.bottom - 54;
        if (!inVid) return;
        e.preventDefault();
        e.stopPropagation();
        if (document.fullscreenElement) {
          document.exitFullscreen().catch(() => {});
        } else if (v.requestFullscreen) {
          v.requestFullscreen().catch(() => {});
        }
        return;
      }
      const sr = lbStageEl.getBoundingClientRect();
      if (!sr.width) return;
      const frac = (e.clientX - sr.left) / sr.width;
      // 图片中间 1/3~2/3 区域（或图片处于放大态时任意双击图片）丝滑放大/还原
      const inMiddle = frac >= 1 / 3 && frac <= 2 / 3;
      const onImg = e.target && e.target.tagName === 'IMG';
      if (!inMiddle && !(_lbZoom.scale > 1.05 && onImg)) return;
      e.preventDefault();
      if (_lbZoom.scale > 1.05) {
        zoomLbAt(1, sr.left + sr.width / 2, sr.top + sr.height / 2, true);
      } else {
        zoomLbAt(2.2, e.clientX, e.clientY, true);
      }
    });
  }
  // 灯箱中右键：弹出与列表一致的照片/视频快捷菜单
  $('#lightbox').addEventListener('contextmenu', e => {
    const m = lbCurrent();
    if (!m) return;
    showCtxMenu(e, m.id, state.lightbox.coverTarget || null);
  });

  // 右键菜单项事件委托；点击菜单外 / 滚动 / Esc 关闭
  $('#ctxMenu').addEventListener('click', async e => {
    const btn = e.target && e.target.closest ? e.target.closest('button[data-ctx]') : null;
    if (!btn) return;
    const act = btn.dataset.ctx;
    const t = ctxTarget;
    hideCtxMenu();
    await handleCtxAction(act, t);
  });
  document.addEventListener('click', e => { if (!e.target.closest || !e.target.closest('#ctxMenu')) hideCtxMenu(); });
  $content.addEventListener('scroll', hideCtxMenu);

  // keyboard
  document.addEventListener('keydown', e => {
    if ($('#ctxMenu').classList.contains('show')) hideCtxMenu();
    const inModal = $('#modalBackdrop').classList.contains('show');
    const activeTag = document.activeElement && document.activeElement.tagName;
    const typing = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT';
    if (e.key === 'Escape') {
      if (inModal) { if (_activeModalClose) _activeModalClose(); else $('#modalX')?.click(); return; }
      if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
      if ($('#lightbox').classList.contains('show')) return closeLightbox();
      if ($('#memoryViewer') && $('#memoryViewer').classList.contains('show')) return closeMemoryViewer();
      if (state.personSelecting) { resetPersonSelection(); if (state.view === 'people' && !state.cardOwner) renderPeopleView(); return; }
      if (state.sceneSelecting) { resetSceneSelection(); if (state.view === 'category' && !state.cardOwner) renderCategoryView(); return; }
      if (state.colSelecting) {
        const k = state.colSelecting;
        resetCollectionSelection();
        if (k === 'album') renderAlbumView();
        else if (k === 'tag') renderTagsView();
        else if (k === 'folder') renderFolderView();
        else if (k === 'city') renderPlacesView();
        return;
      }
      if (state.selecting || state.selected.size) { $('#selCancel').click(); return; }
    }
    if ($('#lightbox').classList.contains('show') && !inModal && !typing) {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const cur = lbCurrent();
        if (cur && isVideoItem(cur)) {
          const lbVid = $('#lbNativeVideo') || $('#lbMedia video');
          if (lbVid) {
            const dur = Number.isFinite(lbVid.duration) ? lbVid.duration : 0;
            const t = Number.isFinite(lbVid.currentTime) ? lbVid.currentTime : 0;
            if (e.key === 'ArrowLeft') {
              lbVid.currentTime = t <= 5 ? 0 : (t - 5);
            } else {
              if (dur > 0 && dur - t <= 5) {
                lbVid.currentTime = dur;
                try { lbVid.pause(); } catch (err) {}
              } else {
                lbVid.currentTime = dur > 0 ? Math.min(dur, t + 5) : (t + 5);
              }
            }
          }
          return;
        }
        lbNav(e.key === 'ArrowLeft' ? -1 : 1);
        return;
      }
      if (e.key.toLowerCase() === 'f') $('#lbFavorite').click();
      if (e.key.toLowerCase() === 'i') $('#lbInfo').click();
      if (e.key === ' ') {
        e.preventDefault();
        const lbVid = $('#lbNativeVideo') || $('#lbMedia video');
        if (lbVid) { if (lbVid.paused) lbVid.play().catch(() => {}); else lbVid.pause(); }
        else startSlideshow();
      }
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openCollapsedSearchPop(); }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a' && !$('#lightbox').classList.contains('show') && !inModal && !typing) {
      e.preventDefault();
      if (isPeopleOverviewView()) {
        state.personSelecting = true;
        $$('[data-person]', $viewRoot).forEach(c => state.selectedPeople.add(c.dataset.person));
        syncPersonMultiBar();
        renderPeopleView();
      } else if (isCategoryOverviewView()) {
        const cards = $$('.card-scene[data-scene]', $viewRoot);
        if (cards.length) {
          state.sceneSelecting = true;
          cards.forEach(c => state.selectedScenes.add(c.dataset.scene));
          syncSceneMultiBar();
          renderCategoryView();
        }
      } else {
        currentPhotos().forEach(m => state.selected.add(m.id)); state.selecting = true; $('#selectBtn').textContent = '完成'; updateSelection(); render();
      }
    }
  });

  // 清空回收站（红色工具栏按钮，主进程弹出二次确认框，用户确认后才会删除原文件夹中的原始文件）
  const emptyTrashBtn = $('#emptyTrashBtn');
  if (emptyTrashBtn) {
    emptyTrashBtn.onclick = async () => {
      const ids = state.media.filter(m => m.trashed).map(m => m.id);
      if (!ids.length) { toast('回收站已经是空的'); return; }
      const r = await api.deleteForever(ids, { emptyTrash: true });
      if (r && r.ok && r.data === true) {
        toast('回收站已清空');
        loadAll();
      }
    };
  }
}

async function addLibrary() {
  const r = await api.libraryAdd();
  if (r.ok && r.data) { toast(`已添加 ${r.data.length} 个文件夹`); loadAll(); }
}
/** 复用照片选择器弹窗（供「相册 / 人物 / 智能分类 / 标签 / 收藏 → 新增」统一使用）：
 *  - 固定弹窗尺寸与上方控件位置，切换「图库照片 ↔ 按文件夹」及任意文件夹均不变形不抖动；
 *  - 「图库照片」：还原按日期分组的时间轴照片墙，最新在前，滚轮下滑自动无缝加载更多；
 *  - 「按文件夹」：仿 Windows 大缩略图文件夹浏览，点击媒体库/子文件夹图标逐层进入，直接照片/视频平铺展示。 */
function openTimelinePhotoPickerModal(opts = {}) {
  const exclude = opts.excludeIds || new Set();
  const allTimeline = state.media
    .filter(m => m && !m.trashed && !exclude.has(m.id))
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  if (!allTimeline.length) {
    toast(opts.emptyHint || '图库暂无可选照片');
    return;
  }

  // 构建 虚拟根(媒体库) -> 媒体库 -> 多级子文件夹树，并预收集每个文件夹的 1~2 张封面缩略图
  const makeNode = (name, rel, libId) => ({
    name, rel, libId,
    directItems: [],
    previewIds: [],
    totalCount: 0,
    latest: '',
    children: new Map()
  });
  const virtualRoot = makeNode('媒体库', '', '__root__');
  const libRootById = new Map();
  for (const lib of (state.libs || [])) {
    if (!lib || !lib.id) continue;
    const libName = lib.name || (lib.path || '').split(/[\\/]/).pop() || '媒体库';
    const rootNode = makeNode(libName, '', lib.id);
    virtualRoot.children.set(lib.id, rootNode);
    libRootById.set(lib.id, rootNode);
  }
  for (const m of allTimeline) {
    let root = libRootById.get(m.libId);
    if (!root) {
      const fid = m.libId || '__misc__';
      root = makeNode('媒体库', '', fid);
      virtualRoot.children.set(fid, root);
      libRootById.set(fid, root);
    }
    const relNorm = String(m.rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = relNorm.split('/').filter(Boolean);
    const dirParts = parts.length > 1 ? parts.slice(0, -1) : [];
    const dt = m.date || '';
    const chain = [virtualRoot, root];
    let cur = root;
    let curRel = '';
    for (const seg of dirParts) {
      curRel = curRel ? `${curRel}/${seg}` : seg;
      let child = cur.children.get(seg);
      if (!child) {
        child = makeNode(seg, curRel, root.libId);
        cur.children.set(seg, child);
      }
      chain.push(child);
      cur = child;
    }
    cur.directItems.push(m);
    for (const node of chain) {
      node.totalCount++;
      if (dt > node.latest) node.latest = dt;
      if (node.previewIds.length < 2) node.previewIds.push(m.id);
    }
  }
  // 去掉空媒体库子节点（无任何可选媒体）
  for (const [k, v] of [...virtualRoot.children.entries()]) {
    if (!v.totalCount) virtualRoot.children.delete(k);
  }

  const chosen = new Set();
  let sourceMode = 'gallery'; // 'gallery' | 'folder'
  // 文件夹浏览路径栈：[virtualRoot] 或 [virtualRoot, libNode, subNode1, ...]
  // 若仅 1 个媒体库，打开文件夹页时仍先在根层展示该媒体库的大图标（也可直接点击进入），满足先选媒体库再选子文件夹
  let navStack = [virtualRoot];
  let filterText = '';
  let pageLimit = 140;

  const nameField = opts.nameField || (opts.sceneInput ? {
    label: '自定义场景名称',
    placeholder: '例如：徒步露营、毕业典礼、家庭聚会',
    emptyToast: '请输入自定义场景名称'
  } : null);
  const nameFieldHTML = nameField
    ? `<div class="picker-top-field"><label>${esc(nameField.label)}</label><input type="text" id="pickerNameInput" placeholder="${esc(nameField.placeholder || '')}" autocomplete="off"></div>`
    : '';
  const bodyHTML = `${nameFieldHTML}
    <div class="picker-source-bar">
      <div class="picker-tabs" id="pickerTabs">
        <button type="button" class="picker-tab on" data-psrc="gallery">图库照片</button>
        <button type="button" class="picker-tab" data-psrc="folder">按文件夹</button>
      </div>
      <div class="picker-folder-bar is-hidden" id="pickerFolderBar">
        <button type="button" class="picker-up-btn" id="pickerUpBtn" title="返回上一级文件夹" disabled>↑ 上一级</button>
        <div class="picker-crumb-bar" id="pickerCrumbBar"></div>
        <button type="button" class="picker-folder-all" id="pickerFolderAll" disabled>全选本文件夹</button>
      </div>
    </div>
    <div class="picker-toolbar">
      <input type="text" class="picker-search" id="pickerSearch" placeholder="按文件名、路径或日期筛选照片/视频…" autocomplete="off">
      <div class="picker-stat">
        <span id="pickerCount">已选 0 项</span>
        <button type="button" id="pickerClear">清空</button>
      </div>
    </div>
    <div class="picker-scroll" id="pickerScroll"></div>`;

  showModal(opts.title || '选择图库照片', bodyHTML, async () => {
    const ids = [...chosen];
    let itemName = '';
    if (nameField) {
      itemName = ($('#pickerNameInput')?.value || '').trim();
      if (!itemName) { toast(nameField.emptyToast || '请输入名称'); return false; }
    }
    if (!ids.length) { toast('请至少选择一张照片或视频'); return false; }
    if (typeof opts.onConfirm === 'function') {
      const res = await opts.onConfirm(ids, itemName);
      if (res === false) return false;
    }
  }, opts.confirmText || '确定', { modalClass: 'modal-picker' });

  const scrollEl = $('#pickerScroll');
  const countEl = $('#pickerCount');
  const searchEl = $('#pickerSearch');
  const clearEl = $('#pickerClear');
  const folderBarEl = $('#pickerFolderBar');
  const upBtnEl = $('#pickerUpBtn');
  const crumbBarEl = $('#pickerCrumbBar');
  const folderAllEl = $('#pickerFolderAll');

  function currentNode() { return navStack[navStack.length - 1] || virtualRoot; }
  function sortedChildrenOf(node) {
    if (!node || !node.children.size) return [];
    return Array.from(node.children.values())
      .sort((a, b) => (b.latest || '').localeCompare(a.latest || '') || a.name.localeCompare(b.name, 'zh-CN'));
  }
  function filterMediaList(list) {
    const q = filterText.trim().toLowerCase();
    if (!q) return list;
    return list.filter(m =>
      `${m.name || ''} ${m.rel || ''} ${fmtDate(m.date)} ${(m.aiScenes || []).join(' ')}`.toLowerCase().includes(q)
    );
  }
  function getCurrentDirectFiltered() {
    const node = currentNode();
    return filterMediaList(node ? node.directItems : []);
  }
  function renderBreadcrumbs() {
    if (upBtnEl) upBtnEl.disabled = navStack.length <= 1;
    if (!crumbBarEl) return;
    crumbBarEl.innerHTML = navStack.map((n, idx) => {
      const isCur = idx === navStack.length - 1;
      const sep = idx > 0 ? '<span class="picker-crumb-sep">›</span>' : '';
      return `${sep}<button type="button" class="picker-crumb${isCur ? ' cur' : ''}" data-crumb="${idx}">${esc(n.name)}</button>`;
    }).join('');
    crumbBarEl.scrollLeft = crumbBarEl.scrollWidth;
  }
  function syncFolderAllBtn() {
    if (!folderAllEl || sourceMode !== 'folder') return;
    const list = getCurrentDirectFiltered();
    const allIn = list.length > 0 && list.every(m => chosen.has(m.id));
    folderAllEl.disabled = !list.length;
    folderAllEl.textContent = allIn ? '取消全选本文件夹' : '全选本文件夹';
  }
  function syncCount() {
    if (countEl) countEl.textContent = `已选 ${chosen.size} 项`;
    syncFolderAllBtn();
  }

  let _totalRenderable = 0;
  function renderContent(resetScroll = false) {
    if (!scrollEl) return;
    if (resetScroll) scrollEl.scrollTop = 0;

    if (sourceMode === 'gallery') {
      const list = filterMediaList(allTimeline);
      _totalRenderable = list.length;
      if (!list.length) {
        scrollEl.innerHTML = '<div class="picker-empty">没有匹配的照片或视频</div>';
        return;
      }
      const shown = list.slice(0, pageLimit);
      // 还原经典时间轴按日期分组视图（最新在前）
      const groups = new Map();
      for (const m of shown) {
        const dKey = fmtDate(m.date) || '未知日期';
        if (!groups.has(dKey)) groups.set(dKey, []);
        groups.get(dKey).push(m);
      }
      let html = '';
      for (const [dKey, items] of groups) {
        const cells = items.map(m => {
          const sel = chosen.has(m.id);
          const vid = isVideoItem(m) ? '<span class="pk-vid">视频</span>' : '';
          return `<div class="picker-item${sel ? ' sel' : ''}" data-pkid="${m.id}" title="${esc(m.name)} (${fmtDate(m.date)})">
            <img loading="lazy" src="${thumbUrl(m.id)}">
            <span class="pk-chk">${sel ? '✓' : ''}</span>${vid}
          </div>`;
        }).join('');
        html += `<div class="picker-tl-group">
          <div class="picker-tl-date"><span>${esc(dKey)}</span><small>${items.length} 项</small></div>
          <div class="picker-tl-grid">${cells}</div>
        </div>`;
      }
      if (list.length > shown.length) {
        html += `<div class="picker-more-hint">向下滚动自动加载更多（已显示 ${shown.length} / ${list.length} 项）…</div>`;
      }
      scrollEl.innerHTML = html;
      return;
    }

    // 仿 Windows 大缩略图文件夹浏览模式
    renderBreadcrumbs();
    const node = currentNode();
    const q = filterText.trim().toLowerCase();
    const childFolders = sortedChildrenOf(node).filter(f => !q || f.name.toLowerCase().includes(q));
    const directMedia = getCurrentDirectFiltered();
    _totalRenderable = directMedia.length;
    const shownMedia = directMedia.slice(0, pageLimit);

    if (!childFolders.length && !shownMedia.length) {
      scrollEl.innerHTML = '<div class="picker-empty">当前文件夹暂无匹配的子文件夹或照片/视频</div>';
      syncFolderAllBtn();
      return;
    }

    const folderTiles = childFolders.map((f, idx) => {
      const thumbs = f.previewIds.slice(0, 2);
      const thumbsHTML = thumbs.length
        ? `<div class="win-folder-thumbs${thumbs.length === 1 ? ' one' : ''}">${thumbs.map(id => `<img loading="lazy" src="${thumbUrl(id)}">`).join('')}</div>`
        : '';
      return `<div class="win-folder-tile" data-fidx="${idx}" title="${esc(f.name)}（共 ${f.totalCount} 项）">
        <div class="win-folder-icon">
          <div class="win-folder-back"></div>
          ${thumbsHTML}
          <div class="win-folder-front"></div>
          <span class="win-folder-cnt">${f.totalCount}</span>
        </div>
        <div class="win-folder-name">${esc(f.name)}</div>
      </div>`;
    }).join('');

    const mediaTiles = shownMedia.map(m => {
      const sel = chosen.has(m.id);
      const vid = isVideoItem(m) ? '<span class="pk-vid">视频</span>' : '';
      return `<div class="win-media-tile${sel ? ' sel' : ''}" data-pkid="${m.id}" title="${esc(m.name)} (${fmtDate(m.date)})">
        <div class="win-media-thumb">
          <img loading="lazy" src="${thumbUrl(m.id)}">
          <span class="pk-chk">${sel ? '✓' : ''}</span>${vid}
        </div>
        <div class="win-media-name">${esc(m.name)}</div>
      </div>`;
    }).join('');

    const moreHint = directMedia.length > shownMedia.length
      ? `<div class="picker-more-hint">向下滚动自动加载更多（已显示 ${shownMedia.length} / ${directMedia.length} 项）…</div>`
      : '';
    scrollEl.innerHTML = `<div class="picker-win-grid">${folderTiles}${mediaTiles}</div>${moreHint}`;
    scrollEl._childFolders = childFolders;
    syncFolderAllBtn();
  }

  // 下拉滑动自动无缝加载更多（时间轴与文件夹平铺均支持）
  if (scrollEl) {
    scrollEl.addEventListener('scroll', () => {
      if (pageLimit >= _totalRenderable) return;
      if (scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 260) {
        pageLimit += 150;
        renderContent(false);
      }
    });
    scrollEl.addEventListener('click', e => {
      const fTile = e.target.closest && e.target.closest('[data-fidx]');
      if (fTile) {
        const list = scrollEl._childFolders || [];
        const target = list[Number(fTile.dataset.fidx)];
        if (target) {
          navStack.push(target);
          pageLimit = 140;
          renderContent(true);
        }
        return;
      }
      const card = e.target.closest && e.target.closest('[data-pkid]');
      if (!card) return;
      const id = card.dataset.pkid;
      if (chosen.has(id)) chosen.delete(id); else chosen.add(id);
      const sel = chosen.has(id);
      card.classList.toggle('sel', sel);
      const chk = card.querySelector('.pk-chk');
      if (chk) chk.textContent = sel ? '✓' : '';
      syncCount();
    });
  }

  if (crumbBarEl) {
    crumbBarEl.addEventListener('click', e => {
      const btn = e.target.closest && e.target.closest('[data-crumb]');
      if (!btn) return;
      const idx = Number(btn.dataset.crumb);
      if (!Number.isFinite(idx) || idx < 0 || idx >= navStack.length) return;
      navStack = navStack.slice(0, idx + 1);
      pageLimit = 140;
      renderContent(true);
    });
  }
  if (upBtnEl) {
    upBtnEl.onclick = () => {
      if (navStack.length <= 1) return;
      navStack.pop();
      pageLimit = 140;
      renderContent(true);
    };
  }
  $$('#pickerTabs .picker-tab').forEach(btn => btn.onclick = () => {
    const next = btn.dataset.psrc;
    if (next === sourceMode) return;
    sourceMode = next;
    pageLimit = 140;
    $$('#pickerTabs .picker-tab').forEach(b => b.classList.toggle('on', b.dataset.psrc === sourceMode));
    if (folderBarEl) folderBarEl.classList.toggle('is-hidden', sourceMode !== 'folder');
    renderContent(true);
  });
  if (folderAllEl) folderAllEl.onclick = () => {
    const list = getCurrentDirectFiltered();
    if (!list.length) return;
    const allIn = list.every(m => chosen.has(m.id));
    if (allIn) list.forEach(m => chosen.delete(m.id));
    else list.forEach(m => chosen.add(m.id));
    syncCount();
    renderContent(false);
  };
  if (searchEl) searchEl.oninput = e => { filterText = e.target.value || ''; pageLimit = 140; renderContent(true); };
  if (clearEl) clearEl.onclick = () => { chosen.clear(); syncCount(); renderContent(false); };
  renderContent(true);
  if (nameField) setTimeout(() => { const inp = $('#pickerNameInput'); if (inp) inp.focus(); }, 20);
}

async function doImport() {
  // 1) 文件夹详情内点击「导入」：选择本机真实照片/视频并复制到当前文件夹目录
  if (state.view === 'folder' && state.folderAlbumId) {
    const r = await api.importToFolder(state.folderAlbumId);
    if (r && r.ok && r.data != null) {
      if (r.data.albums) state.albums = r.data.albums;
      toast(`已导入 ${r.data.added || 0} 项到当前文件夹`);
      await loadAll();
    } else if (r && !r.ok && r.error) {
      toast(r.error);
    }
    return;
  }
  // 2) 收藏页点击「新增」：选择时间轴照片新增到收藏（纯映射，不动原文件路径）
  if (state.view === 'favorite') {
    const alreadyFav = new Set(state.media.filter(m => m && !m.trashed && m.favorite).map(m => m.id));
    openTimelinePhotoPickerModal({
      title: '新增到收藏',
      confirmText: '添加到收藏',
      excludeIds: alreadyFav,
      emptyHint: '图库中的照片已全部在收藏中',
      onConfirm: async (ids) => {
        const r = await api.setFavoriteBatch(ids, true);
        if (r && r.ok) {
          toast(`已新增 ${ids.length} 项到收藏`);
          await loadAll();
        } else {
          toast((r && r.error) || '新增到收藏失败');
          return false;
        }
      }
    });
    return;
  }
  // 3) 智能分类页点击「新增」：选择时间轴照片并新增自定义场景分类
  if (state.view === 'category') {
    openTimelinePhotoPickerModal({
      title: '新增自定义场景',
      confirmText: '创建场景',
      nameField: {
        label: '自定义场景名称',
        placeholder: '例如：徒步露营、毕业典礼、家庭聚会',
        emptyToast: '请输入自定义场景名称'
      },
      onConfirm: async (ids, sceneName) => {
        const r = await api.sceneAddCustom(sceneName, ids);
        if (r && r.ok) {
          toast(`已创建自定义场景「${sceneName}」（${ids.length} 项）`);
          await loadAll();
        } else {
          toast((r && r.error) || '新增自定义场景失败');
          return false;
        }
      }
    });
    return;
  }
  // 4) 人物页点击「新增」：总览创建自定义人物，具体人物详情内追加照片/视频到该人物（纯映射，不动原文件）
  if (state.view === 'people') {
    if (state.cardOwner) {
      const p = state.people.find(x => x.id === state.cardOwner);
      const alreadyIn = new Set(currentPhotos().map(m => m.id));
      openTimelinePhotoPickerModal({
        title: `添加到人物「${(p && p.name) || '人物'}」`,
        confirmText: '添加到人物',
        excludeIds: alreadyIn,
        emptyHint: '图库中的照片/视频已全部在该人物中',
        onConfirm: async (ids) => {
          const r = await api.personAddPhotos(state.cardOwner, ids);
          if (r && r.ok) {
            toast(`已添加 ${ids.length} 项到人物「${(p && p.name) || ''}」`);
            await loadAll();
          } else {
            toast((r && r.error) || '添加到人物失败');
            return false;
          }
        }
      });
    } else {
      openTimelinePhotoPickerModal({
        title: '新增自定义人物',
        confirmText: '创建人物',
        nameField: {
          label: '人物名称',
          placeholder: '例如：爸爸、妈妈、小明',
          emptyToast: '请输入人物名称'
        },
        onConfirm: async (ids, personName) => {
          const r = await api.personCreate(personName, ids);
          if (r && r.ok) {
            toast(`已创建人物「${personName}」（${ids.length} 项）`);
            await loadAll();
          } else {
            toast((r && r.error) || '创建人物失败');
            return false;
          }
        }
      });
    }
    return;
  }
  // 5) 标签页点击「新增」：总览创建自定义标签并关联照片/视频，具体标签详情内追加照片/视频（纯映射，不动原文件）
  if (state.view === 'tags') {
    if (state.cardOwner) {
      const t = state.tags.find(x => x.id === state.cardOwner);
      const alreadyIn = new Set(currentPhotos().map(m => m.id));
      openTimelinePhotoPickerModal({
        title: `添加到标签「${(t && t.name) || '标签'}」`,
        confirmText: '添加到标签',
        excludeIds: alreadyIn,
        emptyHint: '图库中的照片/视频已全部带有该标签',
        onConfirm: async (ids) => {
          const r = await api.tagAddPhotos(state.cardOwner, ids);
          if (r && r.ok) {
            toast(`已添加 ${ids.length} 项到标签「${(t && t.name) || ''}」`);
            await loadAll();
          } else {
            toast((r && r.error) || '添加到标签失败');
            return false;
          }
        }
      });
    } else {
      openTimelinePhotoPickerModal({
        title: '新增自定义标签',
        confirmText: '创建标签',
        nameField: {
          label: '标签名称',
          placeholder: '例如：精选、旅行、工作素材',
          emptyToast: '请输入标签名称'
        },
        onConfirm: async (ids, tagName) => {
          const r = await api.tagCreate(tagName);
          if (!r || !r.ok || !r.data) {
            toast((r && r.error) || '创建标签失败');
            return false;
          }
          const r2 = await api.tagAddPhotos(r.data.id, ids);
          if (r2 && r2.ok) {
            toast(`已创建标签「${tagName}」（${ids.length} 项）`);
            await loadAll();
          } else {
            toast((r2 && r2.error) || '关联标签照片失败');
            return false;
          }
        }
      });
    }
    return;
  }
  // 6) 相册页点击「新增」：总览新增软件映射相册，具体相册详情内追加照片/视频（纯映射，不动原文件）
  if (state.view === 'album') {
    if (state.cardOwner) {
      const al = state.albums.find(x => x.id === state.cardOwner);
      const alreadyIn = new Set(currentPhotos().map(m => m.id));
      openTimelinePhotoPickerModal({
        title: `添加到相册「${(al && al.name) || '相册'}」`,
        confirmText: '添加到相册',
        excludeIds: alreadyIn,
        emptyHint: '图库中的照片/视频已全部在该相册中',
        onConfirm: async (ids) => {
          const r = await api.albumAddPhotos(state.cardOwner, ids);
          if (r && r.ok) {
            toast(`已添加 ${ids.length} 项到相册「${(al && al.name) || ''}」`);
            await loadAll();
          } else {
            toast((r && r.error) || '添加到相册失败');
            return false;
          }
        }
      });
    } else {
      openTimelinePhotoPickerModal({
        title: '新增相册',
        confirmText: '创建相册',
        nameField: {
          label: '相册名称',
          placeholder: '例如：2026 暑假旅行、家庭相册',
          emptyToast: '请输入相册名称'
        },
        onConfirm: async (ids, albumName) => {
          const r = await api.albumCreate(albumName);
          if (!r || !r.ok || !r.data) {
            toast((r && r.error) || '创建相册失败');
            return false;
          }
          const r2 = await api.albumAddPhotos(r.data.id, ids);
          if (r2 && r2.ok) {
            toast(`已创建相册「${albumName}」（${ids.length} 项）`);
            await loadAll();
          } else {
            toast((r2 && r2.error) || '添加照片到相册失败');
            return false;
          }
        }
      });
    }
    return;
  }
  // 7) 其他页面沿用默认导入
  const r = await api.importFiles();
  if (r.ok && r.data != null) { toast(`已导入 ${r.data} 张照片`); loadAll(); }
}

/* ============================ 回忆（那年今日） ============================ */
let _memoriesList = [];
const mvState = {
  open: false,
  memIdx: 0,
  photoIdx: 0,
  paused: false,
  autoPaused: false,
  elapsed: 0,
  lastTs: 0,
  rafId: null,
  token: 0,
  stripOpen: false
};
const MV_PAUSE_SVG = '<svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zm8 0h4v14h-4z" fill="currentColor"/></svg>';
const MV_PLAY_SVG  = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>';

function mvSlideDurationMs() {
  const sec = Number(state.settings && state.settings.slideshowInterval);
  return Math.max(1, Number.isFinite(sec) ? sec : 3) * 1000;
}

function buildMemoriesList() {
  const now = new Date();
  const nowY = now.getFullYear();
  const nowM = now.getMonth() + 1;
  const nowD = now.getDate();

  const byYmd = new Map();     // "Y-M-D" -> Media[]
  const yearsByMd = new Map(); // "M-D" -> Set<number>

  for (const m of state.media) {
    if (!m || m.trashed || !m.date) continue;
    const d = new Date(m.date);
    if (isNaN(d.getTime())) continue;
    const y = d.getFullYear(), mo = d.getMonth() + 1, da = d.getDate();
    if (y < 1970 || y > nowY) continue;
    const ymd = `${y}-${mo}-${da}`;
    const md = `${mo}-${da}`;
    let arr = byYmd.get(ymd);
    if (!arr) { arr = []; byYmd.set(ymd, arr); }
    arr.push(m);
    let ys = yearsByMd.get(md);
    if (!ys) { ys = new Set(); yearsByMd.set(md, ys); }
    ys.add(y);
  }

  // 回忆范围：从今天（N 号）往前至上个月的 N+1 号（含），正确兼容大小月、跨年与闰年 2 月 29 日：
  //  - 本月：nowD .. 1（参考年份 nowY）
  //  - 上月：prevMaxDay .. (nowD + 1)（参考年份 prevY；上月为 2 月时按 29 天纳入往年闰日 2/29，避免平年漏掉闰日回忆）
  //  - 若上月不存在 N+1 号（如 12月30/31日 对应 11月，或 3月29/30/31日 对应 2月），则止于本月 1 号
  const refDays = [];
  for (let d = nowD; d >= 1; d--) {
    refDays.push({ refY: nowY, refM: nowM, refD: d, isToday: d === nowD });
  }
  const prevY = nowM === 1 ? (nowY - 1) : nowY;
  const prevM = nowM === 1 ? 12 : (nowM - 1);
  const prevMaxDay = prevM === 2 ? 29 : new Date(prevY, prevM, 0).getDate();
  if (nowD + 1 <= prevMaxDay) {
    for (let d = prevMaxDay; d >= nowD + 1; d--) {
      refDays.push({ refY: prevY, refM: prevM, refD: d, isToday: false });
    }
  }

  const out = [];
  const seen = new Set();
  for (const slot of refDays) {
    const { refY, refM, refD, isToday } = slot;
    const md = `${refM}-${refD}`;
    const ys = yearsByMd.get(md);
    if (!ys || !ys.size) continue;

    // 只取严格早于对应日历年份的「那年今日」，按年份降序（最近几年在前，如 6年前 → 7年前；2025年 → 2023年 → 2021年）
    const pastYears = Array.from(ys).filter(y => y < refY).sort((a, b) => b - a);
    for (const y of pastYears) {
      const ymd = `${y}-${refM}-${refD}`;
      if (seen.has(ymd)) continue;
      seen.add(ymd);
      const items = (byYmd.get(ymd) || []).slice().sort((a, b) => {
        const da = new Date(a.date).getTime() || 0;
        const db = new Date(b.date).getTime() || 0;
        if (da !== db) return da - db;
        return String(a.name || '').localeCompare(String(b.name || ''));
      });
      if (!items.length) continue;
      const yearsAgo = nowY - y;
      const fullDate = `${y}年${refM}月${refD}日`;
      const title = (isToday && yearsAgo >= 1) ? `${yearsAgo}年前` : fullDate;
      // 优先选择收藏的横图作封面，其次横图，再次首张
      const cover = items.find(x => x.favorite && (x.width || 0) >= (x.height || 0))
        || items.find(x => (x.width || 0) >= (x.height || 0))
        || items[0];
      out.push({
        key: ymd,
        title,
        fullDate,
        year: y,
        month: refM,
        day: refD,
        isToday,
        coverId: cover.id,
        ids: items.map(x => x.id)
      });
    }
  }
  return out;
}

function renderMemoryCardHTML(mem, idx) {
  const src = previewReady.has(mem.coverId) ? previewUrl(mem.coverId) : thumbUrl(mem.coverId);
  return `<div class="memory-card" data-mem-idx="${idx}" title="${esc(mem.fullDate)}（${mem.ids.length} 项）">
    <img src="${src}" loading="lazy" decoding="async" onerror="this.onerror=null;this.src='${thumbUrl(mem.coverId)}'">
    <div class="memory-card-scrim"></div>
    <div class="memory-card-count">${mem.ids.length} 项</div>
    <div class="memory-card-label">${esc(mem.title)}</div>
  </div>`;
}

function renderMemoriesView() {
  _memoriesList = buildMemoriesList();
  $('#pageSub').textContent = `${_memoriesList.length} 项`;
  if (!_memoriesList.length) {
    $viewRoot.innerHTML = `<div class="memories-empty">
      <svg viewBox="0 0 24 24"><path d="M13 3a9 9 0 108.95 10h-2.02A7 7 0 1113 5v3l4-4-4-4v3zm-1 5v5l4.28 2.54.72-1.21-3.5-2.08V8H12z" fill="currentColor"/></svg>
      <b>暂无「那年今日」回忆</b>
      <span>当图库中包含往年同日或近期往年的照片与视频时，会自动在此呈现回忆卡片。</span>
    </div>`;
    return;
  }

  const PAGE = 48;
  let rendered = Math.min(PAGE, _memoriesList.length);
  $viewRoot.innerHTML = `<div class="memories-grid" id="memoriesGrid">${_memoriesList.slice(0, rendered).map((m, i) => renderMemoryCardHTML(m, i)).join('')}</div>${rendered < _memoriesList.length ? '<div class="tl-more" id="memSentinel"></div>' : ''}`;

  const grid = $('#memoriesGrid');
  if (grid) {
    grid.addEventListener('click', e => {
      const card = e.target.closest && e.target.closest('.memory-card');
      if (!card) return;
      const idx = Number(card.dataset.memIdx);
      if (Number.isFinite(idx) && _memoriesList[idx]) openMemoryViewer(idx, 0);
    });
  }

  const sentinel = $('#memSentinel');
  if (sentinel && grid) {
    tlObserver = new IntersectionObserver(entries => {
      if (!entries.some(en => en.isIntersecting)) return;
      if (rendered >= _memoriesList.length) {
        if (tlObserver) { tlObserver.disconnect(); tlObserver = null; }
        sentinel.remove();
        return;
      }
      const nextEnd = Math.min(rendered + PAGE, _memoriesList.length);
      const html = _memoriesList.slice(rendered, nextEnd).map((m, k) => renderMemoryCardHTML(m, rendered + k)).join('');
      rendered = nextEnd;
      grid.insertAdjacentHTML('beforeend', html);
      if (rendered >= _memoriesList.length) {
        if (tlObserver) { tlObserver.disconnect(); tlObserver = null; }
        sentinel.remove();
      }
    }, { root: $content, rootMargin: '320px' });
    tlObserver.observe(sentinel);
  }
}

function mvStopRaf() {
  if (mvState.rafId) {
    cancelAnimationFrame(mvState.rafId);
    mvState.rafId = null;
  }
}

function mvStopMedia() {
  const mediaEl = $('#mvMedia');
  if (!mediaEl) return;
  const vids = mediaEl.querySelectorAll('video');
  vids.forEach(v => {
    try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) {}
  });
}

function mvSyncPlayBtn() {
  const btn = $('#mvPlayPause');
  if (!btn) return;
  const isPaused = mvState.paused || mvState.autoPaused;
  btn.innerHTML = isPaused ? MV_PLAY_SVG : MV_PAUSE_SVG;
  btn.title = isPaused ? '继续播放（空格）' : '暂停播放（空格）';
}

function mvCurrentMemory() {
  return _memoriesList[mvState.memIdx] || null;
}

function mvCurrentMedia() {
  const mem = mvCurrentMemory();
  if (!mem) return null;
  return byId(mem.ids[mvState.photoIdx]) || null;
}

function mvSetSegmentFill(idx, pct) {
  const seg = $(`#mvSegments .mv-seg[data-idx="${idx}"] .mv-seg-fill`);
  if (seg) seg.style.width = `${Math.max(0, Math.min(100, pct))}%`;
}

function mvRenderSegments(mem) {
  const box = $('#mvSegments');
  if (!box) return;
  box.innerHTML = mem.ids.map((id, i) => {
    const cls = i < mvState.photoIdx ? 'mv-seg done' : (i === mvState.photoIdx ? 'mv-seg active' : 'mv-seg');
    return `<div class="${cls}" data-idx="${i}"><div class="mv-seg-track"><div class="mv-seg-fill" style="width:${i < mvState.photoIdx ? 100 : 0}%"></div></div></div>`;
  }).join('');
  $$('.mv-seg', box).forEach(el => {
    el.onclick = () => {
      const idx = Number(el.dataset.idx);
      if (Number.isFinite(idx)) mvGoTo(mvState.memIdx, idx, idx >= mvState.photoIdx ? 'next' : 'prev');
    };
  });
}

function mvRenderStrip(mem) {
  const strip = $('#mvStrip');
  if (!strip) return;
  strip.innerHTML = mem.ids.map((id, i) => {
    const cls = i === mvState.photoIdx ? 'mv-strip-item active' : 'mv-strip-item';
    return `<button type="button" class="${cls}" data-idx="${i}"><img src="${thumbUrl(id)}" loading="lazy"></button>`;
  }).join('');
  $$('.mv-strip-item', strip).forEach(el => {
    el.onclick = () => {
      const idx = Number(el.dataset.idx);
      if (Number.isFinite(idx)) mvGoTo(mvState.memIdx, idx, idx >= mvState.photoIdx ? 'next' : 'prev');
    };
  });
  const active = $('.mv-strip-item.active', strip);
  if (active && mvState.stripOpen) {
    try { active.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' }); } catch (e) {}
  }
}

function mvRenderPeeks() {
  const prevEl = $('#mvPeekPrev');
  const nextEl = $('#mvPeekNext');
  const prevMem = _memoriesList[mvState.memIdx - 1] || null;
  const nextMem = _memoriesList[mvState.memIdx + 1] || null;
  if (prevEl) {
    if (prevMem) {
      prevEl.classList.remove('hidden');
      prevEl.innerHTML = `<img src="${thumbUrl(prevMem.coverId)}"><div class="mv-peek-label">${esc(prevMem.title)}</div>`;
    } else {
      prevEl.classList.add('hidden');
      prevEl.innerHTML = '';
    }
  }
  if (nextEl) {
    if (nextMem) {
      nextEl.classList.remove('hidden');
      nextEl.innerHTML = `<img src="${thumbUrl(nextMem.coverId)}"><div class="mv-peek-label">${esc(nextMem.title)}</div>`;
    } else {
      nextEl.classList.add('hidden');
      nextEl.innerHTML = '';
    }
  }
}

function mvStartTimer() {
  mvStopRaf();
  const m = mvCurrentMedia();
  if (!mvState.open || !m || mvState.paused || mvState.autoPaused) return;
  // 普通视频由视频自身播放进度驱动进度条与自动切换
  if (isVideoItem(m)) return;

  const duration = mvSlideDurationMs();
  mvState.lastTs = performance.now();
  const step = now => {
    if (!mvState.open || mvState.paused || mvState.autoPaused) { mvState.rafId = null; return; }
    const dt = Math.max(0, now - mvState.lastTs);
    mvState.lastTs = now;
    mvState.elapsed += dt;
    const pct = Math.min(100, (mvState.elapsed / duration) * 100);
    mvSetSegmentFill(mvState.photoIdx, pct);
    if (mvState.elapsed >= duration) {
      mvState.rafId = null;
      mvAdvance(1, true);
      return;
    }
    mvState.rafId = requestAnimationFrame(step);
  };
  mvState.rafId = requestAnimationFrame(step);
}

function mvSetPaused(paused, isAuto = false) {
  if (isAuto) mvState.autoPaused = !!paused;
  else mvState.paused = !!paused;
  const effectivePaused = mvState.paused || mvState.autoPaused;
  mvSyncPlayBtn();
  const vid = $('#mvMedia video');
  if (vid) {
    try {
      if (effectivePaused) vid.pause();
      else {
        const pr = vid.play();
        if (pr && pr.catch) pr.catch(() => {});
      }
    } catch (e) {}
  }
  if (effectivePaused) mvStopRaf();
  else mvStartTimer();
}

function mvAdvance(delta, auto = false) {
  const mem = mvCurrentMemory();
  if (!mem) return closeMemoryViewer();
  const nextPhoto = mvState.photoIdx + delta;
  if (nextPhoto >= 0 && nextPhoto < mem.ids.length) {
    mvGoTo(mvState.memIdx, nextPhoto, delta > 0 ? 'next' : 'prev');
    return;
  }
  if (delta > 0) {
    if (mvState.memIdx + 1 < _memoriesList.length) {
      mvGoTo(mvState.memIdx + 1, 0, 'next');
    } else if (auto) {
      mvSetSegmentFill(mvState.photoIdx, 100);
      mvSetPaused(true, false);
    }
  } else if (delta < 0) {
    if (mvState.memIdx - 1 >= 0) {
      const prevMem = _memoriesList[mvState.memIdx - 1];
      mvGoTo(mvState.memIdx - 1, Math.max(0, prevMem.ids.length - 1), 'prev');
    }
  }
}

function mvPreloadNext() {
  const mem = mvCurrentMemory();
  if (!mem) return;
  const nextId = mem.ids[mvState.photoIdx + 1]
    || (_memoriesList[mvState.memIdx + 1] && _memoriesList[mvState.memIdx + 1].ids[0]);
  if (!nextId) return;
  const nm = byId(nextId);
  if (!nm || isVideoItem(nm)) return;
  const img = new Image();
  img.src = previewReady.has(nm.id) ? previewUrl(nm.id) : fileUrl(nm.path);
}

function mvGoTo(memIdx, photoIdx, dir = '') {
  if (!_memoriesList[memIdx]) return closeMemoryViewer();
  mvStopRaf();
  mvStopMedia();

  mvState.memIdx = memIdx;
  const mem = _memoriesList[memIdx];
  mvState.photoIdx = Math.max(0, Math.min(mem.ids.length - 1, photoIdx || 0));
  mvState.elapsed = 0;
  const token = ++mvState.token;

  const m = mvCurrentMedia();
  if (!m) return closeMemoryViewer();

  $('#mvTitle').textContent = mem.title;
  $('#mvCounter').textContent = `${mvState.photoIdx + 1}/${mem.ids.length}`;
  mvRenderSegments(mem);
  mvRenderPeeks();
  mvRenderStrip(mem);
  mvSyncPlayBtn();

  // 更新日期与地理位置
  const d = m.date ? new Date(m.date) : null;
  $('#mvDate').textContent = (d && !isNaN(d.getTime()))
    ? `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
    : mem.fullDate;
  const locEl = $('#mvLoc');
  locEl.textContent = '';
  if (m.location && typeof m.location.lat === 'number' && typeof m.location.lon === 'number') {
    if (_placesData && Array.isArray(_placesData.groups)) {
      const hit = _placesData.groups.find(g => Array.isArray(g.ids) && g.ids.includes(m.id));
      if (hit) locEl.textContent = `${hit.name} ${hit.country || '中国'}`.trim();
    }
    resolveGeoDisplayName(m.location.lat, m.location.lon, m.id).then(name => {
      if (token !== mvState.token || !mvState.open || !name) return;
      locEl.textContent = name;
    }).catch(() => {});
  }

  // 收藏按钮状态
  const favBtn = $('#mvFav');
  if (favBtn) favBtn.classList.toggle('fav-on', !!m.favorite);

  // 左右箭头可见性
  const hasPrev = mvState.photoIdx > 0 || mvState.memIdx > 0;
  const hasNext = mvState.photoIdx < mem.ids.length - 1 || mvState.memIdx < _memoriesList.length - 1;
  const prevBtn = $('#mvPrev'); if (prevBtn) prevBtn.style.display = hasPrev ? '' : 'none';
  const nextBtn = $('#mvNext'); if (nextBtn) nextBtn.style.display = hasNext ? '' : 'none';

  // 渲染主媒体
  const mediaEl = $('#mvMedia');
  mediaEl.classList.remove('mv-anim-next', 'mv-anim-prev');
  if (dir === 'next' || dir === 'prev') {
    void mediaEl.offsetWidth;
    mediaEl.classList.add(dir === 'next' ? 'mv-anim-next' : 'mv-anim-prev');
  }

  if (isVideoItem(m)) {
    const posterSrc = previewReady.has(m.id) ? previewUrl(m.id) : thumbUrl(m.id);
    mediaEl.innerHTML = `<video id="mvVideo" src="${fileUrl(m.path, true)}" poster="${posterSrc}" controls playsinline preload="auto"></video>`;
    const vid = $('#mvVideo', mediaEl);
    if (vid) {
      let applyingInit = true;
      const saved = getSavedVideoAudio();
      try { vid.volume = saved.volume; vid.muted = saved.muted; } catch (e) {}
      applyingInit = false;
      vid.addEventListener('volumechange', () => {
        if (applyingInit) return;
        saveVideoAudio(vid.volume, vid.muted);
      });
      vid.addEventListener('timeupdate', () => {
        if (token !== mvState.token || !mvState.open) return;
        if (vid.duration && Number.isFinite(vid.duration) && vid.duration > 0) {
          mvSetSegmentFill(mvState.photoIdx, (vid.currentTime / vid.duration) * 100);
        }
      });
      vid.addEventListener('ended', () => {
        if (token !== mvState.token || !mvState.open) return;
        mvSetSegmentFill(mvState.photoIdx, 100);
        if (!mvState.paused && !mvState.autoPaused) mvAdvance(1, true);
      });
      if (!mvState.paused && !mvState.autoPaused) {
        const pr = vid.play();
        if (pr && pr.catch) pr.catch(() => {});
      }
    }
  } else {
    const src = fileUrl(m.path);
    const fallback = previewReady.has(m.id) ? previewUrl(m.id) : thumbUrl(m.id);
    mediaEl.innerHTML = `<img src="${src}" decoding="async" onerror="this.onerror=null;this.src='${fallback}'">`;
    // 动态照片：在高清图上方自动叠播动态视频
    if (hasLiveVideo(m)) {
      const lv = document.createElement('video');
      lv.src = liveVideoUrl(m.id);
      lv.playsInline = true;
      lv.style.cssText = 'position:absolute;inset:0;margin:auto;max-width:100%;max-height:100%;object-fit:contain;pointer-events:none;';
      const saved = getSavedVideoAudio();
      try { lv.volume = saved.volume; lv.muted = saved.muted; } catch (e) {}
      lv.addEventListener('ended', () => { try { lv.remove(); } catch (e) {} });
      lv.addEventListener('error', () => { try { lv.remove(); } catch (e) {} });
      mediaEl.appendChild(lv);
      const pr = lv.play();
      if (pr && pr.catch) pr.catch(() => { try { lv.muted = true; lv.play().catch(() => {}); } catch (e) {} });
    }
    mvStartTimer();
  }
  mvPreloadNext();
}

function openMemoryViewer(memIdx, startPhotoIdx = 0) {
  if (!_memoriesList.length) _memoriesList = buildMemoriesList();
  if (!_memoriesList[memIdx]) return;
  const viewer = $('#memoryViewer');
  if (!viewer) return;
  mvState.open = true;
  mvState.paused = false;
  mvState.autoPaused = false;
  mvState.stripOpen = false;
  viewer.classList.remove('strip-open');
  viewer.classList.add('show');
  mvGoTo(memIdx, startPhotoIdx, '');
  pushMobileHistory('memory');
}

function closeMemoryViewer() {
  mvStopRaf();
  mvStopMedia();
  mvState.open = false;
  mvState.paused = false;
  mvState.autoPaused = false;
  mvState.stripOpen = false;
  const viewer = $('#memoryViewer');
  if (viewer) {
    viewer.classList.remove('show', 'strip-open');
  }
  if ($('#ctxMenu') && $('#ctxMenu').classList.contains('show')) hideCtxMenu();
}

function bindMemoryViewerEvents() {
  const viewer = $('#memoryViewer');
  if (!viewer || viewer.dataset.bound) return;
  viewer.dataset.bound = '1';

  $('#mvClose').onclick = () => closeMemoryViewer();
  $('#mvPlayPause').onclick = () => mvSetPaused(!mvState.paused, false);
  $('#mvPrev').onclick = e => { e.stopPropagation(); mvAdvance(-1, false); };
  $('#mvNext').onclick = e => { e.stopPropagation(); mvAdvance(1, false); };
  $('#mvPeekPrev').onclick = () => { if (mvState.memIdx > 0) mvGoTo(mvState.memIdx - 1, 0, 'prev'); };
  $('#mvPeekNext').onclick = () => { if (mvState.memIdx + 1 < _memoriesList.length) mvGoTo(mvState.memIdx + 1, 0, 'next'); };

  $('#mvFav').onclick = async e => {
    e.stopPropagation();
    const m = mvCurrentMedia();
    if (!m) return;
    await api.toggleFavorite(m.id);
    m.favorite = !m.favorite;
    $('#mvFav').classList.toggle('fav-on', !!m.favorite);
    toast(m.favorite ? '已添加到收藏' : '已取消收藏');
  };

  $('#mvMore').onclick = e => {
    e.stopPropagation();
    const m = mvCurrentMedia();
    if (!m) return;
    const menu = $('#ctxMenu');
    if (menu && menu.classList.contains('show') && menu.dataset.anchor === 'mvMore') {
      hideCtxMenu();
      mvSetPaused(false, true);
      return;
    }
    mvSetPaused(true, true);
    const rect = $('#mvMore').getBoundingClientRect();
    showCtxMenu(e, m.id, null, rect, 'mvMore');
  };

  $('#mvOpenLb').onclick = e => {
    e.stopPropagation();
    const mem = mvCurrentMemory();
    if (!mem) return;
    const ids = mem.ids.slice();
    const idx = mvState.photoIdx;
    closeMemoryViewer();
    openLightbox(ids, idx);
  };

  $('#mvDrawerToggle').onclick = () => {
    mvState.stripOpen = !mvState.stripOpen;
    viewer.classList.toggle('strip-open', mvState.stripOpen);
    if (mvState.stripOpen) {
      const active = $('#mvStrip .mv-strip-item.active');
      if (active) { try { active.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' }); } catch (e) {} }
    }
  };

  // 点击右键菜单或模态框关闭后，若之前是自动暂停则自动恢复回忆播放
  document.addEventListener('click', () => {
    if (!mvState.open || !mvState.autoPaused) return;
    setTimeout(() => {
      if (!mvState.open || !mvState.autoPaused) return;
      const inMenu = $('#ctxMenu') && $('#ctxMenu').classList.contains('show');
      const inModal = $('#modalBackdrop') && $('#modalBackdrop').classList.contains('show');
      if (!inMenu && !inModal) mvSetPaused(false, true);
    }, 60);
  });

  // 键盘快捷键（空格暂停/继续、左右切图、上下切回忆）
  document.addEventListener('keydown', e => {
    if (!mvState.open) return;
    if ($('#modalBackdrop').classList.contains('show') || $('#lightbox').classList.contains('show')) return;
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.key === ' ' || e.code === 'Space') {
      e.preventDefault();
      mvSetPaused(!mvState.paused, false);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      mvAdvance(1, false);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      mvAdvance(-1, false);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (mvState.memIdx + 1 < _memoriesList.length) mvGoTo(mvState.memIdx + 1, 0, 'next');
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (mvState.memIdx > 0) mvGoTo(mvState.memIdx - 1, 0, 'prev');
    }
  });

  // 手机/触屏手势：左右滑切张，下滑关闭
  let tx = 0, ty = 0, tracking = false;
  const stage = $('#mvStage');
  if (stage) {
    stage.addEventListener('touchstart', e => {
      if (!e.touches || e.touches.length !== 1) return;
      tx = e.touches[0].clientX;
      ty = e.touches[0].clientY;
      tracking = true;
    }, { passive: true });
    stage.addEventListener('touchend', e => {
      if (!tracking || !e.changedTouches || !e.changedTouches.length) return;
      tracking = false;
      const dx = e.changedTouches[0].clientX - tx;
      const dy = e.changedTouches[0].clientY - ty;
      if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        mvAdvance(dx < 0 ? 1 : -1, false);
      } else if (dy > 90 && Math.abs(dy) > Math.abs(dx) * 1.4) {
        closeMemoryViewer();
      }
    }, { passive: true });
  }
}

/* ==================== 手机网页端专属：更多页面 / 自定义底部栏 / 全局捏合缩放 / 返回手势 ==================== */
const MOBILE_TAB_CATALOG = [
  { v: 'timeline', label: '图库', bg: 'rgba(47,128,237,.12)', color: '#2f80ed', ic: '<path d="M22 16V4a2 2 0 00-2-2H8a2 2 0 00-2 2v12a2 2 0 002 2h12a2 2 0 002-2zm-11-4l2.03 2.71L16 11l4 5H8l3-4zM2 6v14a2 2 0 002 2h14v-2H4V6H2z"/>' },
  { v: 'memories', label: '回忆', bg: 'rgba(245,158,11,.13)', color: '#d97706', ic: '<path d="M13 3a9 9 0 108.95 10h-2.02A7 7 0 1113 5v3l4-4-4-4v3zm-1 5v5l4.28 2.54.72-1.21-3.5-2.08V8H12z"/>' },
  { v: 'folder',   label: '文件夹', bg: 'rgba(59,130,246,.12)', color: '#2563eb', ic: '<path d="M10 4H4a2 2 0 00-2 2v12a2 2 0 002 2h16a2 2 0 002-2V8a2 2 0 00-2-2h-8l-2-2z"/>' },
  { v: 'album',    label: '相册', bg: 'rgba(139,92,246,.13)', color: '#7c3aed', ic: '<path d="M4 6h16a2 2 0 012 2v11a2 2 0 01-2 2H4a2 2 0 01-2-2V8a2 2 0 012-2zm0 2v11h16V8H4zm3 9l4-6 3 4 2-2 3 4H7z"/>' },
  { v: 'favorite', label: '收藏', bg: 'rgba(234,179,8,.14)', color: '#ca8a04', ic: '<path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/>' },
  { v: 'people',   label: '人物', bg: 'rgba(236,72,153,.12)', color: '#db2777', ic: '<path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5C15 14.17 10.33 13 8 13zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/>' },
  { v: 'places',   label: '地点', bg: 'rgba(16,185,129,.12)', color: '#059669', ic: '<path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5a2.5 2.5 0 110-5 2.5 2.5 0 010 5z"/>' },
  { v: 'category', label: '智能分类', bg: 'rgba(99,102,241,.12)', color: '#4f46e5', ic: '<path d="M3 3h8v8H3zm10 0h8v8h-8zM3 13h8v8H3zm10 0h8v8h-8z"/>' },
  { v: 'tags',     label: '标签', bg: 'rgba(20,184,166,.12)', color: '#0d9488', ic: '<path d="M21.41 11.58l-9-9A2 2 0 0012 2H4a2 2 0 00-2 2v8a2 2 0 00.59 1.42l9 9a2 2 0 002.82 0l7-7a2 2 0 000-2.84zM6.5 8A1.5 1.5 0 118 6.5 1.5 1.5 0 016.5 8z"/>' },
  { v: 'video',    label: '视频', bg: 'rgba(239,68,68,.12)', color: '#dc2626', ic: '<path d="M18 4l2 4h-3l-2-4h-3l2 4h-3l-2-4H6l2 4H3v12h18V8h-3l2-4zM5 19V10h14v9H5z"/>' },
  { v: 'trash',    label: '回收站', bg: 'rgba(100,116,139,.13)', color: '#64748b', ic: '<path d="M6 19a2 2 0 002 2h8a2 2 0 002-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/>' }
];
const MOBILE_TAB_MAP = new Map(MOBILE_TAB_CATALOG.map(x => [x.v, x]));
const DEFAULT_MOBILE_TABS = ['timeline', 'album', 'people', 'places'];

function getAllowedMobileTabCatalog() {
  return MOBILE_TAB_CATALOG.filter(item => {
    // 若尚未导入人脸识别模型包，移动端不能将「人物」设为底部导航栏，直接从选项中移除
    if (item.v === 'people' && !isFaceModelReady()) return false;
    return true;
  });
}

function getMobilePinnedTabs() {
  const allowed = new Set(getAllowedMobileTabCatalog().map(x => x.v));
  const pickClean = raw => {
    const clean = [];
    for (const v of raw) {
      if (allowed.has(v) && !clean.includes(v)) clean.push(v);
      if (clean.length >= 4) break;
    }
    return clean;
  };
  const fromSrv = state.settings && state.settings.mobileTabs;
  if (Array.isArray(fromSrv) && fromSrv.length) {
    const clean = pickClean(fromSrv);
    if (clean.length >= 1) return clean;
  }
  try {
    const raw = JSON.parse(localStorage.getItem('photos-mobile-tabs') || 'null');
    if (Array.isArray(raw)) {
      const clean = pickClean(raw);
      if (clean.length >= 1) return clean;
    }
  } catch (e) {}
  const def = pickClean(DEFAULT_MOBILE_TABS);
  return def.length ? def : ['timeline'];
}

function setMobilePinnedTabs(list) {
  const clean = [];
  for (const v of (list || [])) {
    if (MOBILE_TAB_MAP.has(v) && !clean.includes(v)) clean.push(v);
    if (clean.length >= 4) break;
  }
  if (!clean.length) return false;
  if (state.settings) state.settings.mobileTabs = clean;
  if (state.rawSettings && typeof state.rawSettings === 'object') {
    if (!state.rawSettings.webMobilePrefs || typeof state.rawSettings.webMobilePrefs !== 'object') state.rawSettings.webMobilePrefs = {};
    state.rawSettings.webMobilePrefs.mobileTabs = clean;
  }
  try { localStorage.setItem('photos-mobile-tabs', JSON.stringify(clean)); } catch (e) {}
  if (window.__WEB_MODE__ && api.webPrefsSet) {
    api.webPrefsSet('mobile', { mobileTabs: clean }).catch(() => {});
  }
  renderMobileTabbar();
  return true;
}

function renderMobileTabbar() {
  if (!window.__WEB_MODE__) return;
  let bar = $('#mobileTabbar');
  if (!bar) {
    bar = document.createElement('nav');
    bar.id = 'mobileTabbar';
    bar.className = 'mobile-tabbar';
    document.body.appendChild(bar);
  }
  const pinned = getMobilePinnedTabs();
  const items = pinned.map(v => MOBILE_TAB_MAP.get(v)).filter(Boolean);
  items.push({ v: 'more', label: '更多', ic: '<path d="M4 6h16v2H4zm0 5h16v2H4zm0 5h16v2H4z"/>' });
  bar.innerHTML = items.map(item =>
    `<button type="button" class="mobile-tab-btn" data-mview="${item.v}"><svg viewBox="0 0 24 24">${item.ic}</svg><span>${item.label}</span></button>`
  ).join('');
  $$('.mobile-tab-btn', bar).forEach(tb => tb.onclick = () => {
    const mv = tb.dataset.mview;
    if (state.search) clearSearchState(false);
    _mobileBackTarget = null;
    if (mv === 'more') {
      state.view = 'more';
      state.cardOwner = null;
      state.folderPath = null;
      state.folderAlbumId = null;
      render();
      $content.scrollTop = 0;
      return;
    }
    const navBtn = $(`.nav-item[data-view="${mv}"]`);
    if (navBtn) navBtn.click();
  });
  syncMobileTabbarActive(state.view, !!state.search.trim());
}

function syncMobileTabbarActive(curView, inSearch) {
  const bar = $('#mobileTabbar');
  if (!bar) return;
  const pinned = new Set(getMobilePinnedTabs());
  $$('.mobile-tab-btn[data-mview]', bar).forEach(b => {
    const mv = b.dataset.mview;
    const active = mv === 'more'
      ? (!inSearch && (curView === 'more' || !pinned.has(curView)))
      : (!inSearch && mv === curView);
    b.classList.toggle('active', active);
  });
}

function syncMobileSearchUI() {
  const mInp = $('#mobileSearchInput');
  const mClr = $('#mobileSearchClear');
  if (mInp) {
    if (document.activeElement !== mInp) mInp.value = state.search || '';
    mInp.placeholder = '搜索人物、地点或标签等';
  }
  if (mClr) mClr.classList.toggle('show', !!(state.search && state.search.trim()));
}

function renderMobileMoreView() {
  const activeMedia = state.media.filter(m => !m.trashed);
  const trashCount = state.media.length - activeMedia.length;
  const memCount = buildMemoriesList().length;
  const favCount = activeMedia.filter(m => m.favorite).length;
  const videoCount = activeMedia.filter(m => isVideoItem(m)).length;
  const albumCount = (state.albums || []).filter(a => !a.rule || a.rule.type !== 'folder').length;
  const peopleCount = (state.people || []).filter(p => state.settings.showHidden ? true : !p.hidden).length;
  const tagCount = (state.tags || []).length;

  const du = state.diskUsage;
  const diskHTML = (du && du.total > 0) ? `<div class="mob-more-disk">
    <div class="mob-more-disk-bar"><div class="mob-more-disk-fill" style="width:${Math.min(100, Math.max(0, du.percent || 0))}%"></div></div>
    <div class="mob-more-disk-meta"><span>${esc(du.driveLabel || '媒体库')} 已用 ${Number(du.percent || 0).toFixed(1)}%</span><span>剩 ${fmtDiskBytes(du.free || 0)}</span></div>
  </div>` : '';

  const counts = {
    timeline: `${activeMedia.length} 项`,
    memories: memCount ? `${memCount} 组回忆` : '那年今日',
    folder: `${state.libs.length} 个媒体库`,
    album: `${albumCount} 个相册`,
    favorite: `${favCount} 项`,
    people: `${peopleCount} 位人物`,
    places: '城市与足迹',
    category: '场景与媒体',
    tags: `${tagCount} 个标签`,
    video: `${videoCount} 个视频`
  };

  const renderTiles = keys => keys.map(k => {
    const meta = MOBILE_TAB_MAP.get(k);
    if (!meta) return '';
    return `<button type="button" class="mob-more-tile" data-mob-nav="${meta.v}">
      <span class="mob-more-ic" style="background:${meta.bg};color:${meta.color}"><svg viewBox="0 0 24 24">${meta.ic}</svg></span>
      <span class="mob-more-tile-txt">
        <span class="mob-more-tile-name">${meta.label}</span>
        <span class="mob-more-tile-sub">${counts[k] || ''}</span>
      </span>
    </button>`;
  }).join('');

  $viewRoot.innerHTML = `<div class="mob-more-page">
    <div class="mob-more-hero">
      <div class="mob-more-hero-top">
        <div class="mob-more-logo">
          <svg viewBox="0 0 28 28" width="24" height="24">
            <rect x="2" y="5" width="24" height="18" rx="5" fill="#fff" opacity=".2"/>
            <circle cx="14" cy="14" r="5" fill="#fff"/>
            <circle cx="14" cy="14" r="2.3" fill="#2f80ed"/>
            <circle cx="21" cy="8.5" r="1.6" fill="#fff" opacity=".9"/>
          </svg>
        </div>
        <div class="mob-more-hero-info">
          <div class="mob-more-hero-title">相册</div>
          <div class="mob-more-hero-sub">共 ${activeMedia.length} 项照片与视频 · ${state.libs.length} 个文件夹</div>
        </div>
      </div>
      ${diskHTML}
    </div>

    <div class="mob-more-sec-title">浏览与整理</div>
    <div class="mob-more-grid">${renderTiles(['timeline', 'memories', 'folder', 'album', 'favorite', 'video'])}</div>

    <div class="mob-more-sec-title">智能整理</div>
    <div class="mob-more-grid">${renderTiles(['people', 'places', 'category', 'tags'])}</div>

    <div class="mob-more-sec-title">系统与管理</div>
    <div class="mob-more-list">
      <button type="button" class="mob-more-row" data-mob-nav="trash">
        <span class="mob-more-row-ic"><svg viewBox="0 0 24 24"><path d="M6 19a2 2 0 002 2h8a2 2 0 002-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg></span>
        <span class="mob-more-row-label">回收站</span>
        <span class="mob-more-row-extra">${trashCount} 项</span>
        <span class="mob-more-row-chev">›</span>
      </button>
      <button type="button" class="mob-more-row" data-mob-nav="settings">
        <span class="mob-more-row-ic"><svg viewBox="0 0 24 24"><path d="M19.14 12.94a7.07 7.07 0 000-1.88l2.03-1.58a.5.5 0 00.12-.64l-1.92-3.32a.5.5 0 00-.61-.22l-2.39.96a7.03 7.03 0 00-1.63-.94l-.36-2.54a.5.5 0 00-.5-.42h-3.84a.5.5 0 00-.5.42l-.36 2.54c-.59.24-1.13.56-1.63.94l-2.39-.96a.5.5 0 00-.61.22L2.7 8.84a.5.5 0 00.12.64l2.03 1.58a7.07 7.07 0 000 1.88l-2.03 1.58a.5.5 0 00-.12.64l1.92 3.32c.14.24.42.34.68.22l2.39-.96c.5.38 1.04.7 1.63.94l.36 2.54c.04.24.25.42.5.42h3.84c.25 0 .46-.18.5-.42l.36-2.54c.59-.24 1.13-.56 1.63-.94l2.39.96c.26.12.54.02.68-.22l1.92-3.32a.5.5 0 00-.12-.64l-2.03-1.58zM12 15.6A3.6 3.6 0 1112 8.4a3.6 3.6 0 010 7.2z"/></svg></span>
        <span class="mob-more-row-label">设置</span>
        <span class="mob-more-row-extra">外观 · 视图大小 · 底部栏</span>
        <span class="mob-more-row-chev">›</span>
      </button>
    </div>

    ${(window.__ANDROID_APP__ || (window.AndroidBridge && typeof window.AndroidBridge.openAccountSwitcher === 'function'))
      ? `<button type="button" class="mob-more-switch" id="mobMoreSwitchAccount">切换账号</button>`
      : ''}
    <button type="button" class="mob-more-logout" id="mobMoreLogout">退出登录</button>
  </div>`;

  $$('[data-mob-nav]', $viewRoot).forEach(btn => {
    btn.onclick = () => {
      const target = btn.dataset.mobNav;
      const navBtn = $(`.nav-item[data-view="${target}"]`);
      if (navBtn) navBtn.click();
    };
  });
  const switchAccBtn = $('#mobMoreSwitchAccount', $viewRoot);
  if (switchAccBtn) {
    switchAccBtn.onclick = () => {
      try {
        if (window.AndroidBridge && typeof window.AndroidBridge.openAccountSwitcher === 'function') {
          window.AndroidBridge.openAccountSwitcher();
        }
      } catch (e) {}
    };
  }
  const logoutBtn = $('#mobMoreLogout', $viewRoot);
  if (logoutBtn) {
    logoutBtn.onclick = () => {
      showModal('退出登录', '<p style="margin:4px 0;color:var(--text-2);font-size:13.5px">确定要退出当前登录状态吗？</p>', () => {
        if (window.AndroidBridge && typeof window.AndroidBridge.onLogout === 'function') {
          window.AndroidBridge.onLogout();
        } else if (api.webLogout) {
          api.webLogout();
        }
      }, '退出登录', { danger: true });
    };
  }
}

function initMobileTabsSettingsCard() {
  const orderBox = $('#mobTabOrderList');
  const box = $('#mobTabChips');
  const cnt = $('#mobTabsCount');
  if (!box || !cnt) return;
  const DRAG_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';

  const syncRowBadges = () => {
    if (!orderBox) return;
    $$('.mob-tab-order-row', orderBox).forEach((r, i) => {
      const idxEl = r.querySelector('.mob-tab-order-idx');
      if (idxEl) idxEl.textContent = String(i + 1);
    });
  };

  const bindRowDrag = (row, handle) => {
    if (!orderBox || !row || !handle) return;
    let dragging = false;
    let pointerId = null;
    let grabOffsetY = 0;

    const onMove = clientY => {
      if (!dragging) return;
      const boxRect = orderBox.getBoundingClientRect();
      const localY = clientY - boxRect.top - grabOffsetY;
      // 仅使用未受 transform 影响的布局属性 offsetTop / offsetHeight 计算交换中点，彻底杜绝漂移与空隙
      const siblings = $$('.mob-tab-order-row', orderBox);
      const curIdx = siblings.indexOf(row);
      if (curIdx > 0) {
        const prev = siblings[curIdx - 1];
        const prevMid = prev.offsetTop + prev.offsetHeight / 2;
        if (localY < prevMid) {
          orderBox.insertBefore(row, prev);
          syncRowBadges();
        }
      }
      const nextSibs = $$('.mob-tab-order-row', orderBox);
      const nextIdx = nextSibs.indexOf(row);
      if (nextIdx >= 0 && nextIdx < nextSibs.length - 1) {
        const next = nextSibs[nextIdx + 1];
        const nextMid = next.offsetTop + next.offsetHeight / 2;
        if (localY > nextMid) {
          orderBox.insertBefore(next, row);
          syncRowBadges();
        }
      }
      const anchorMid = row.offsetTop + row.offsetHeight / 2;
      const minTy = -row.offsetTop;
      const maxTy = Math.max(0, orderBox.clientHeight - (row.offsetTop + row.offsetHeight));
      const ty = Math.max(minTy, Math.min(maxTy, localY - anchorMid));
      row.style.transform = `translate3d(0, ${ty.toFixed(1)}px, 0)`;
    };

    const onWinMove = e => {
      if (!dragging) return;
      if (pointerId !== null && e.pointerId !== undefined && e.pointerId !== pointerId) return;
      if (e.cancelable) e.preventDefault();
      onMove(e.clientY);
    };

    const finishDrag = () => {
      if (!dragging) return;
      dragging = false;
      window.removeEventListener('pointermove', onWinMove, { capture: true });
      window.removeEventListener('pointerup', finishDrag, { capture: true });
      window.removeEventListener('pointercancel', finishDrag, { capture: true });
      window.removeEventListener('blur', finishDrag);
      row.classList.remove('dragging');
      row.style.transform = '';
      if (pointerId !== null) {
        try { handle.releasePointerCapture(pointerId); } catch (e) {}
        pointerId = null;
      }
      const nextOrder = $$('.mob-tab-order-row', orderBox).map(r => r.dataset.ordV).filter(Boolean);
      const prevOrder = getMobilePinnedTabs();
      if (nextOrder.length && JSON.stringify(nextOrder) !== JSON.stringify(prevOrder)) {
        setMobilePinnedTabs(nextOrder);
      }
      draw();
    };

    handle.addEventListener('pointerdown', e => {
      if (e.button && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      // 防止上一轮意外遗留任何未清理状态
      $$('.mob-tab-order-row.dragging', orderBox).forEach(r => { r.classList.remove('dragging'); r.style.transform = ''; });
      dragging = true;
      pointerId = e.pointerId;
      const boxRect = orderBox.getBoundingClientRect();
      const rowMid = row.offsetTop + row.offsetHeight / 2;
      grabOffsetY = (e.clientY - boxRect.top) - rowMid;
      row.classList.add('dragging');
      try { handle.setPointerCapture(e.pointerId); } catch (err) {}
      window.addEventListener('pointermove', onWinMove, { capture: true, passive: false });
      window.addEventListener('pointerup', finishDrag, { capture: true });
      window.addEventListener('pointercancel', finishDrag, { capture: true });
      window.addEventListener('blur', finishDrag);
    });
  };

  const draw = () => {
    const selected = getMobilePinnedTabs();
    cnt.textContent = `已选 ${selected.length} / 4`;
    if (orderBox) {
      orderBox.innerHTML = selected.map((v, idx) => {
        const item = MOBILE_TAB_MAP.get(v);
        if (!item) return '';
        const rmDis = selected.length <= 1 ? ' disabled' : '';
        return `<div class="mob-tab-order-row" data-ord-v="${item.v}">
          <span class="mob-tab-drag-handle" title="按住上下拖动排序" aria-label="拖动排序">${DRAG_SVG}</span>
          <span class="mob-tab-order-idx">${idx + 1}</span>
          <svg class="mob-tab-order-ic" viewBox="0 0 24 24">${item.ic}</svg>
          <span class="mob-tab-order-name">${item.label}</span>
          <button type="button" class="mob-tab-ord-btn rm" data-ord-rm="${item.v}" title="移除"${rmDis}>✕</button>
        </div>`;
      }).join('');
      $$('.mob-tab-order-row', orderBox).forEach(row => {
        const handle = row.querySelector('.mob-tab-drag-handle');
        bindRowDrag(row, handle);
        const rmBtn = row.querySelector('[data-ord-rm]');
        if (rmBtn) {
          rmBtn.onclick = () => {
            const cur = getMobilePinnedTabs();
            if (cur.length <= 1) { toast('底部导航栏至少保留 1 项'); return; }
            setMobilePinnedTabs(cur.filter(x => x !== rmBtn.dataset.ordRm));
            draw();
          };
        }
      });
    }
    box.innerHTML = getAllowedMobileTabCatalog().map(item => {
      const idx = selected.indexOf(item.v);
      const on = idx >= 0;
      const badge = on ? `<em class="mob-tab-chip-ord">${idx + 1}</em>` : '';
      return `<button type="button" class="mob-tab-chip${on ? ' on' : ''}" data-mtab="${item.v}">${badge}<svg viewBox="0 0 24 24">${item.ic}</svg><span>${item.label}</span></button>`;
    }).join('');
    $$('.mob-tab-chip', box).forEach(ch => {
      ch.onclick = () => {
        const v = ch.dataset.mtab;
        const cur = getMobilePinnedTabs();
        if (cur.includes(v)) {
          if (cur.length <= 1) { toast('底部导航栏至少保留 1 项'); return; }
          setMobilePinnedTabs(cur.filter(x => x !== v));
        } else {
          if (cur.length >= 4) { toast('底部导航栏最多选择 4 项'); return; }
          setMobilePinnedTabs([...cur, v]);
        }
        draw();
      };
    });
  };
  draw();
}

function bindMobilePinchZoom() {
  if (!window.__WEB_MODE__ || !$content || $content.dataset.mobPinchBound) return;
  $content.dataset.mobPinchBound = '1';
  let pinchActive = false;
  let startDist = 0;
  const distOf = (t0, t1) => Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY);
  const canPinchNow = () => {
    if (!isMobileWeb()) return false;
    if ($('#lightbox').classList.contains('show')) return false;
    if ($('#memoryViewer') && $('#memoryViewer').classList.contains('show')) return false;
    if ($('#modalBackdrop').classList.contains('show')) return false;
    if (state.view === 'settings' || state.view === 'more') return false;
    if (state.view === 'places' && (state.placesMode === 'map' || state.placesMode === 'footprint') && !state.cardOwner) return false;
    return true;
  };
  $content.addEventListener('touchstart', e => {
    if (!canPinchNow() || !e.touches || e.touches.length !== 2) { pinchActive = false; return; }
    startDist = distOf(e.touches[0], e.touches[1]);
    pinchActive = startDist > 20;
  }, { passive: true });
  $content.addEventListener('touchmove', e => {
    if (!pinchActive || !e.touches || e.touches.length !== 2) return;
    if (!canPinchNow()) { pinchActive = false; return; }
    const d = distOf(e.touches[0], e.touches[1]);
    if (!d || !startDist) return;
    const ratio = d / startDist;
    const cur = getMobileDensity();
    if (ratio >= 1.24) {
      if (e.cancelable) e.preventDefault();
      if (cur > 1) setMobileDensity(cur - 1, true);
      startDist = d;
    } else if (ratio <= 0.80) {
      if (e.cancelable) e.preventDefault();
      if (cur < 5) setMobileDensity(cur + 1, true);
      startDist = d;
    }
  }, { passive: false });
  const endPinch = e => {
    if (!e.touches || e.touches.length < 2) { pinchActive = false; startDist = 0; }
  };
  $content.addEventListener('touchend', endPinch, { passive: true });
  $content.addEventListener('touchcancel', endPinch, { passive: true });
}

let _mobilePopHandling = false;
let _mobileBackTarget = null;
let _pendingMobileAnim = null;
let _md3AnimTimer = null;

function triggerMobileViewTransition(dir) {
  if (!isMobileWeb() || !$viewRoot) return;
  clearTimeout(_md3AnimTimer);
  $viewRoot.classList.remove('md3-enter-forward', 'md3-enter-back');
  void $viewRoot.offsetWidth;
  const cls = dir === 'back' ? 'md3-enter-back' : 'md3-enter-forward';
  $viewRoot.classList.add(cls);
  _md3AnimTimer = setTimeout(() => {
    $viewRoot.classList.remove('md3-enter-forward', 'md3-enter-back');
  }, 320);
}

/** Material Design 3 返回离场快照：旧详情页平滑向右滑出（从进入的方向原路退回）。 */
function spawnMobileBackGhost() {
  if (!isMobileWeb() || !$content || !$viewRoot) return;
  try {
    $$('.md3-back-ghost').forEach(el => el.remove());
    const cr = $content.getBoundingClientRect();
    const ghost = document.createElement('div');
    ghost.className = 'md3-back-ghost';
    ghost.style.left = cr.left + 'px';
    ghost.style.top = cr.top + 'px';
    ghost.style.width = cr.width + 'px';
    ghost.style.height = cr.height + 'px';
    ghost.style.padding = getComputedStyle($content).padding;
    const inner = $viewRoot.cloneNode(true);
    inner.removeAttribute('id');
    inner.querySelectorAll('[id]').forEach(n => n.removeAttribute('id'));
    inner.style.transform = `translateY(-${$content.scrollTop || 0}px)`;
    ghost.appendChild(inner);
    document.body.appendChild(ghost);
    const cleanup = () => { try { ghost.remove(); } catch (e) {} };
    ghost.addEventListener('animationend', cleanup, { once: true });
    setTimeout(cleanup, 300);
  } catch (e) {}
}

function canMobileGoBack() {
  if (!isMobileWeb()) return false;
  if ($('#modalBackdrop').classList.contains('show')) return true;
  if ($('#lightbox').classList.contains('show')) return true;
  if ($('#memoryViewer') && $('#memoryViewer').classList.contains('show')) return true;
  const inDetail = (state.view === 'folder' && !!state.folderAlbumId)
    || ((state.view === 'places' || state.view === 'people' || state.view === 'category' || state.view === 'tags' || state.view === 'album') && !!state.cardOwner);
  if (inDetail) return true;
  if (state.search && state.search.trim()) return true;
  const pinned = new Set(getMobilePinnedTabs());
  if (_mobileBackTarget === 'more' || (state.view !== 'more' && !pinned.has(state.view))) return true;
  // 已处于一级菜单首页（底部固定 tab 或「更多」主页），不需要返回
  return false;
}

function performMobileBack() {
  if (!canMobileGoBack()) return false;
  if ($('#modalBackdrop').classList.contains('show')) {
    if (_activeModalClose) _activeModalClose();
    else $('#modalX')?.click();
    return true;
  }
  if ($('#lightbox').classList.contains('show')) {
    closeLightbox(true);
    return true;
  }
  if ($('#memoryViewer') && $('#memoryViewer').classList.contains('show')) {
    closeMemoryViewer();
    return true;
  }
  const inDetail = (state.view === 'folder' && !!state.folderAlbumId)
    || ((state.view === 'places' || state.view === 'people' || state.view === 'category' || state.view === 'tags' || state.view === 'album') && !!state.cardOwner);
  if (inDetail) {
    spawnMobileBackGhost();
    _pendingMobileAnim = 'back';
    $('#tbPlaceBack')?.click();
    return true;
  }
  if (state.search && state.search.trim()) {
    spawnMobileBackGhost();
    _pendingMobileAnim = 'back';
    clearSearchState(true);
    syncMobileSearchUI();
    return true;
  }
  const pinned = new Set(getMobilePinnedTabs());
  if (_mobileBackTarget === 'more' || (state.view !== 'more' && !pinned.has(state.view))) {
    spawnMobileBackGhost();
    _pendingMobileAnim = 'back';
    _mobileBackTarget = null;
    state.view = 'more';
    state.cardOwner = null;
    state.folderPath = null;
    state.folderAlbumId = null;
    render();
    return true;
  }
  return false;
}

function pushMobileHistory(layer) {
  if (!isMobileWeb()) return;
  try {
    history.pushState({ mobileLayer: layer, ts: Date.now() }, '');
  } catch (e) {}
}

function bindMobileBackGesture() {
  if (!window.__WEB_MODE__ || window._mobBackBound) return;
  window._mobBackBound = true;
  window.addEventListener('popstate', () => {
    if (!isMobileWeb()) return;
    _mobilePopHandling = true;
    try {
      performMobileBack();
    } finally {
      _mobilePopHandling = false;
    }
  });
  window.__androidBack = () => {
    if (!isMobileWeb()) return false;
    _mobilePopHandling = true;
    try { return performMobileBack(); } finally { _mobilePopHandling = false; }
  };
}
function bindMobileEdgeSwipeBack() {
  if (!window.__WEB_MODE__ || window._mobEdgeSwipeBound) return;
  window._mobEdgeSwipeBound = true;
  const oldInd = $('#mobEdgeBackInd');
  if (oldInd) oldInd.remove();

  const EDGE_ZONE = 30;
  const TRIGGER_DIST = 64;
  let active = false;
  let edge = null; // 'left' | 'right'
  let startX = 0, startY = 0;
  let locked = false;
  let lastDist = 0;

  document.addEventListener('touchstart', e => {
    if (!isMobileWeb() || !e.touches || e.touches.length !== 1) { active = false; return; }
    if (!canMobileGoBack()) { active = false; return; }
    const t = e.touches[0];
    if (e.target && e.target.closest && e.target.closest('.mob-tab-drag-handle')) { active = false; return; }
    const vw = window.innerWidth;
    if (t.clientX <= EDGE_ZONE) edge = 'left';
    else if (t.clientX >= vw - EDGE_ZONE) edge = 'right';
    else { active = false; return; }
    active = true;
    locked = false;
    startX = t.clientX;
    startY = t.clientY;
    lastDist = 0;
  }, { passive: true });

  document.addEventListener('touchmove', e => {
    if (!active || !e.touches || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - startX;
    const dy = t.clientY - startY;
    const inward = edge === 'left' ? dx : -dx;
    if (!locked) {
      if (Math.abs(dy) > 16 && Math.abs(dy) > Math.abs(dx) * 0.9) {
        active = false;
        return;
      }
      if (inward > 12 && inward > Math.abs(dy) * 1.25) {
        locked = true;
      } else {
        return;
      }
    }
    if (e.cancelable) e.preventDefault();
    lastDist = Math.max(0, inward);
  }, { passive: false });

  const endSwipe = () => {
    if (!active) return;
    const shouldBack = locked && lastDist >= TRIGGER_DIST;
    active = false;
    locked = false;
    lastDist = 0;
    if (shouldBack) {
      _mobilePopHandling = true;
      try { performMobileBack(); } finally { _mobilePopHandling = false; }
    }
  };
  document.addEventListener('touchend', endSwipe, { passive: true });
  document.addEventListener('touchcancel', endSwipe, { passive: true });
}

/** 手机端内容下拉隐藏顶部搜索框，上拉或回顶重新显示。 */
function bindMobileSearchScrollHide() {
  if (!window.__WEB_MODE__ || !$content || $content.dataset.mobScrollHideBound) return;
  $content.dataset.mobScrollHideBound = '1';
  let lastY = 0;
  let accum = 0;
  let lastDir = 0;
  const setHidden = hide => {
    const root = document.documentElement;
    if (hide) {
      const tb = $('#toolbar');
      if (tb && tb.offsetHeight > 0) root.style.setProperty('--mob-tb-h', tb.offsetHeight + 'px');
      root.classList.add('mob-search-hidden');
    } else {
      root.classList.remove('mob-search-hidden');
    }
  };
  $content.addEventListener('scroll', () => {
    if (!isMobileWeb()) return;
    const tb = $('#toolbar');
    if (!tb || tb.style.display === 'none' || $content.classList.contains('map-fullbleed')) {
      setHidden(false);
      lastY = 0; accum = 0;
      return;
    }
    const mInp = $('#mobileSearchInput');
    if ((state.search && state.search.trim()) || (mInp && document.activeElement === mInp)) {
      setHidden(false);
      return;
    }
    const y = $content.scrollTop || 0;
    const dy = y - lastY;
    lastY = y;
    if (y <= 16) {
      accum = 0; lastDir = 0;
      setHidden(false);
      return;
    }
    const dir = dy > 0 ? 1 : (dy < 0 ? -1 : 0);
    if (!dir) return;
    if (dir !== lastDir) { accum = 0; lastDir = dir; }
    accum += Math.abs(dy);
    if (dir > 0 && y > 44 && accum >= 24) {
      setHidden(true);
    } else if (dir < 0 && accum >= 12) {
      setHidden(false);
    }
  }, { passive: true });
}

/* ============================ boot ============================ */
bindEvents();
bindMemoryViewerEvents();
bootFast();

// 窗口全屏/最大化/缩放后，时间轴格子尺寸与列数需按新宽度重算（防抖）。
let _winResizeTimer = null;
let _lastIsMobileWeb = isMobileWeb();
window.addEventListener('resize', () => {
  clearTimeout(_winResizeTimer);
  _winResizeTimer = setTimeout(() => {
    const curMob = isMobileWeb();
    if (window.__WEB_MODE__ && curMob !== _lastIsMobileWeb) {
      _lastIsMobileWeb = curMob;
      state.settings = hydrateSettingsFromBackend(state.rawSettings);
      applySettings();
      render();
      return;
    }
    syncPhotoGridCellSize();
    refreshTimelineLayout(0);
    if ($('#lightbox').classList.contains('show')) centerLbThumb(true);
  }, 120);
});

/* 年份导航条交互：滚动更新游标；悬停显示指针位置对应的年月。
 * 用事件委托绑定到 #content，年份轴动态重建也无需重复绑定。 */
let _yrScrollRaf = null;
$content.addEventListener('scroll', () => {
  if (!yearRailData || !$('#yearRail')) return;
  if (_yrScrollRaf) return;
  _yrScrollRaf = requestAnimationFrame(() => { _yrScrollRaf = null; updateYearRailOnScroll(); });
}, { passive: true });

$content.addEventListener('mousemove', e => {
  const rail = e.target.closest && e.target.closest('#yearRail');
  if (!rail || !yearRailData) {
    if (yearRailHover) { yearRailHover = false; updateYearRailOnScroll(); }
    return;
  }
  yearRailHover = true;
  const track = rail.querySelector('.yr-track');
  const r = track.getBoundingClientRect();
  const frac = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
  const hit = yearAtFrac(frac);
  if (hit) setYearRailCursor(hit.frac, hit.y, hit.m);
}, { passive: true });
$content.addEventListener('mouseleave', () => {
  if (yearRailHover) { yearRailHover = false; updateYearRailOnScroll(); }
});
// 点击年份轴：跳到对应年月（年份标签跳到该年最新月，轴空白处按指针位置的年月）
$content.addEventListener('click', e => {
  const rail = e.target.closest && e.target.closest('#yearRail');
  if (!rail || !yearRailData) return;
  e.stopPropagation();
  const yr = e.target.closest && e.target.closest('.yr-year');
  if (yr) {
    const y = +yr.dataset.y;
    const sameYear = yearRailData.points.filter(p => p.y === y);
    if (sameYear.length) jumpToYearRailPoint(y, sameYear[0].m); // points 降序，首个即该年最新月
    return;
  }
  const track = rail.querySelector('.yr-track');
  const r = track.getBoundingClientRect();
  const frac = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
  const hit = yearAtFrac(frac);
  if (hit) jumpToYearRailPoint(hit.y, hit.m);
});
