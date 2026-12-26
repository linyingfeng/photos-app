'use strict';
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const settingsYaml = require('./settings-yaml');

/**
 * Simple JSON-backed store with debounced async writes + lazy sidecar for heavy face descriptors.
 *
 * 2026-12-03 性能优化：
 *  - 人脸 512 维特征向量（万张人脸可达 140MB+）彻底从 photos-library.json 剥离至独立的
 *    face-descriptors.json，并按需延迟加载：
 *      · 软件启动时不再解析上百 MB 的人脸向量，photos-library.json 永久保持 ~10MB、启动加载 ~40ms；
 *      · 收藏/评分/建相册/改设置等日常写盘耗时从数秒降至 ~20ms，彻底消除点击卡顿；
 *      · 人脸聚类由独立低优先级 AI 工作进程直接读取 face-descriptors.json，不占用主进程内存与 CPU。
 */
class Store {
  constructor(opts = {}) {
    const userData = app.getPath('userData');
    this.userData = userData;
    this.file = path.join(userData, 'photos-library.json');
    this.mediaFile = path.join(userData, 'photos-media.ndjson');
    this.settingsYamlFile = path.join(userData, 'settings.yml');
    this._lastYamlText = '';
    this.facesFile = path.join(userData, 'face-descriptors.json');
    this.faceSummaryFile = path.join(userData, 'face-summary.json');
    this.thumbDir = path.join(userData, 'thumbs');
    // 灯箱预览图目录：长边约 1920px 的 JPEG，避免直接解码 12~50MP 原图卡死
    this.previewDir = path.join(userData, 'previews');
    // 动态照片内嵌 MP4 按需提取缓存目录（仅播放时提取）
    this.liveDir = path.join(userData, 'live-cache');
    this.data = this._default();
    this._faces = null;          // 延迟加载：{ photoId: Face[] }
    this._faceSummary = null;    // 轻量人脸属性摘要：{ photoId: [count, minAge, maxAge, genderBits, childStrong, infantStrong, elderStrong] }
    this._facesTimer = null;
    this._facesWriting = Promise.resolve();
    this._pendingFaceRemoval = new Set(); // 人脸池尚未加载时收到的删除请求，加载后统一应用
    this._aiBusy = false;        // AI 高速识别期间拉长落盘防抖间隔，避免每 350ms 阻塞主线程序列化大 JSON
    this._timer = null;
    this._writing = Promise.resolve();
    this._loaded = false;
    if (opts && opts.async) {
      // 极速启动模式：异步读盘与创建浏览器窗口并发执行，不阻塞首屏显示
      this.ready = this._loadAsync();
    } else {
      if (!fs.existsSync(this.thumbDir)) fs.mkdirSync(this.thumbDir, { recursive: true });
      if (!fs.existsSync(this.previewDir)) fs.mkdirSync(this.previewDir, { recursive: true });
      this._load();
      this._loaded = true;
      this.ready = Promise.resolve();
    }
    // 清理历史崩溃/强杀遗留的写盘临时文件（见 _sweepStaleTemp），延后执行不拖慢启动
    setTimeout(() => this._sweepStaleTemp(), 5000);
  }

  /** 清理遗留写盘临时文件：photos-library.json.tmp-<pid> / image-vectors.*.tmp-<pid> /
   *  face-descriptors.json.tmp-<pid>。save/flush 都是「写 tmp → rename」，进程被强杀或 OOM 时
   *  tmp 残留在 userData 且永不清除（实测单个 15k 张图库累积 400MB+）。应用有单实例锁，
   *  启动 5 秒后仍存在且不属于本进程的 tmp 必定是遗留垃圾。 */
  _sweepStaleTemp() {
    try {
      const re = /\.tmp-(\d+)$/;
      let count = 0, bytes = 0;
      for (const name of fs.readdirSync(this.userData)) {
        const m = re.exec(name);
        if (!m || Number(m[1]) === process.pid) continue;
        const full = path.join(this.userData, name);
        try {
          const st = fs.statSync(full);
          if (!st.isFile()) continue;
          fs.unlinkSync(full);
          count++; bytes += st.size;
        } catch (e) { /* 文件被占用或已消失，下次再清 */ }
      }
      if (count) console.log(`[store] 已清理遗留写盘临时文件 ${count} 个，释放 ${(bytes / 1048576).toFixed(0)}MB`);
    } catch (e) { /* userData 不可读时忽略 */ }
  }

  setAiBusy(busy) {
    this._aiBusy = !!busy;
  }

  _default() {
    return {
      version: 1,
      libraries: [],          // [{ id, path, name }]
      media: {},              // id -> { id, path, rel, name, ext, size, mtime, width, height, ... }
      albums: [],             // [{ id, name, cover, photos:[ids], smart, rule, createdAt }]
      people: [],             // [{ id, name, cover, photos:[ids], hidden, createdAt }]
      cityCovers: {},         // 地点-城市分类：用户手动指定的封面 { cityKey: mediaId }
      sceneCovers: {},        // 智能分类-AI场景分类：用户手动指定的封面 { sceneLabel: mediaId }
      tags: [],               // [{ id, name, color, cover }]
      settings: {
        density: 3,           // 1..5 缩略图大小档位：1 最大 … 5 最小（3 为原中档）
        sort: 'date-desc',    // date-desc / date-asc / name-asc / name-desc
        theme: 'light',
        view: 'timeline',     // timeline / grid / mosaic
        autoScan: true,
        autoLaunch: false,    // 开机自启动
        startMinimized: false,// 启动时最小化到系统右下角托盘
        slideshowInterval: 3,
        videoVolume: 1,
        videoMuted: false,
        aiSearch: true,
        showHidden: false,
        primaryLibId: null,
        // 人脸识别三参数（det / rec 聚类）
        faceConfidence: 0.55,  // 识别人脸的置信度阈值：SCRFD det 输出 score 下限（0.5~0.99，默认 0.55 兼顾小脸召回）
        faceMinPhotos: 5,      // 生成人物的最少照片数：同一人物至少出现几张不同照片才建相册（2~100）
        faceSimilarity: 0.5,   // 生成人物的相似度差异阈值：UI 0.1~1，默认 0.5
        faceClusterV2: false,
        faceClusterV3: false,
        faceClusterV5: false,
        faceClusterV6: false,
        faceModelVer: 'glintr100-scrfd2',
        sceneLabelVer: 'v7',
        thumbJpegVer: 0,       // 1 = 历史 PNG 缩略图已全部转为 JPEG（见 main.js migrateThumbsToJpeg）
        liveScanVer: 0,        // 1 = 历史照片已完成动态照片(Live/MotionPhoto)与高像素标记补全
        panoScanVer: 0,        // 2 = 历史照片已完成高精度 XMP GPano + 几何全景/360° 分类重算
        hdrScanVer: 0,         // 1 = 历史视频已完成 HDR 元数据探测与 SDR 准确色彩缩略图重建
        videoGeoScanVer: 0,    // 1 = 历史视频已完成容器内 GPS 位置信息补全解析
        tmapKey: '',
        amapKey: '',
        baiduKey: '',
        mapProvider: 'tencent',
        mapStyle: 'satellite',
        mapView: null,
        mapKeyNoticeShown: false,
        vectorPreprocessVer: 'raw1',
        vectorModelVer: 'clipcn-vith14',
        webEnabled: false,
        webPort: 27182,
        webHttpsPort: 27183,
        webAllowPublic: false,
        webWhitelist: null,
        webPcPrefs: {},
        webMobilePrefs: {}
      },
      webAuth: {
        username: '',
        passwordHash: '',
        macSalt: '',
        totpEnabled: false,
        totpSecret: '',
        totpQrShown: false,
        trustedDevices: [],
        persistentSessions: []
      },
      stats: { scans: 0, lastScan: null }
    };
  }

  async _loadMediaSidecarAsync() {
    if (!fs.existsSync(this.mediaFile)) return false;
    const readline = require('readline');
    const rl = readline.createInterface({
      input: fs.createReadStream(this.mediaFile, { encoding: 'utf8', highWaterMark: 1024 * 1024 }),
      crlfDelay: Infinity
    });
    const map = {};
    for await (const line of rl) {
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && obj.id) map[obj.id] = obj;
      } catch (e) {}
    }
    this.data.media = map;
    return true;
  }

  _loadMediaSidecarSync() {
    if (!fs.existsSync(this.mediaFile)) return false;
    const fd = fs.openSync(this.mediaFile, 'r');
    const map = {};
    const chunkBuf = Buffer.allocUnsafe(4 * 1024 * 1024);
    let leftover = '';
    try {
      while (true) {
        const n = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, null);
        if (n <= 0) break;
        const text = leftover + chunkBuf.toString('utf8', 0, n);
        const lines = text.split('\n');
        leftover = lines.pop() || '';
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (!line) continue;
          try { const obj = JSON.parse(line); if (obj && obj.id) map[obj.id] = obj; } catch (e) {}
        }
      }
      if (leftover.trim()) {
        try { const obj = JSON.parse(leftover); if (obj && obj.id) map[obj.id] = obj; } catch (e) {}
      }
    } finally {
      fs.closeSync(fd);
    }
    this.data.media = map;
    return true;
  }

  async _writeMediaSidecarAsync() {
    const tmp = this.mediaFile + '.tmp-' + process.pid;
    const ws = fs.createWriteStream(tmp, { encoding: 'utf8', highWaterMark: 1024 * 1024 });
    const media = this.data.media || {};
    const keys = Object.keys(media);
    let buf = [];
    try {
      for (let i = 0; i < keys.length; i++) {
        buf.push(JSON.stringify(media[keys[i]]));
        if (buf.length >= 2000) {
          const chunk = buf.join('\n') + '\n';
          buf = [];
          if (!ws.write(chunk)) {
            await new Promise(res => ws.once('drain', res));
          }
        }
      }
      if (buf.length) ws.write(buf.join('\n') + '\n');
      await new Promise((resolve, reject) => {
        ws.on('finish', resolve);
        ws.on('error', reject);
        ws.end();
      });
      await fs.promises.rename(tmp, this.mediaFile);
    } catch (e) {
      try { ws.destroy(); } catch (e2) {}
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e3) {}
      throw e;
    }
  }

  _writeMediaSidecarSync() {
    const tmp = this.mediaFile + '.tmp-' + process.pid;
    const fd = fs.openSync(tmp, 'w');
    const media = this.data.media || {};
    const keys = Object.keys(media);
    let buf = [];
    try {
      for (let i = 0; i < keys.length; i++) {
        buf.push(JSON.stringify(media[keys[i]]));
        if (buf.length >= 2000) {
          fs.writeSync(fd, buf.join('\n') + '\n', undefined, 'utf8');
          buf = [];
        }
      }
      if (buf.length) fs.writeSync(fd, buf.join('\n') + '\n', undefined, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.mediaFile);
  }

  async _loadAsync() {
    try {
      const [rawText, yamlText] = await Promise.all([
        fs.promises.readFile(this.file, 'utf8').catch(e => (e && e.code === 'ENOENT' ? null : Promise.reject(e))),
        fs.promises.readFile(this.settingsYamlFile, 'utf8').catch(e => (e && e.code === 'ENOENT' ? null : null)),
        fs.promises.mkdir(this.thumbDir, { recursive: true }).catch(() => {}),
        fs.promises.mkdir(this.previewDir, { recursive: true }).catch(() => {})
      ]);
      const parsed = rawText ? JSON.parse(rawText) : null;
      if (parsed) this._applyRaw(parsed);
      // 百万级大图库流式加载外部 media NDJSON，避免单文件 JSON.parse 超过 V8 字符串上限
      if ((parsed && parsed.mediaExternal) || fs.existsSync(this.mediaFile)) {
        await this._loadMediaSidecarAsync();
      }
      this._applySettingsYaml(yamlText);
    } catch (e) {
      console.error('[store] async load failed:', e);
    } finally {
      this._loaded = true;
    }
  }

  _load() {
    try {
      let parsed = null;
      if (fs.existsSync(this.file)) {
        parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        this._applyRaw(parsed);
      }
      if ((parsed && parsed.mediaExternal) || fs.existsSync(this.mediaFile)) {
        this._loadMediaSidecarSync();
      }
      const yamlText = fs.existsSync(this.settingsYamlFile)
        ? fs.readFileSync(this.settingsYamlFile, 'utf8')
        : null;
      this._applySettingsYaml(yamlText);
    } catch (e) {
      console.error('[store] load failed:', e);
    }
  }

  _getDefaultWebWhitelist() {
    try {
      return require('./web-server').getDefaultWhitelist();
    } catch (e) {
      return ['127.0.0.1'];
    }
  }

  /** 启动时加载 settings.yml 覆盖设置（若不存在则按当前设置首次生成），实现改 yml 重启与界面修改效果一致。 */
  _applySettingsYaml(yamlText) {
    try {
      if (typeof yamlText === 'string' && yamlText.trim()) {
        const prevMin = Number(this.data.settings.faceMinPhotos);
        const prevSim = Number(this.data.settings.faceSimilarity);
        const patch = settingsYaml.yamlToSettingsPatch(settingsYaml.parseSimpleYaml(yamlText));
        if (patch && Object.keys(patch).length) {
          Object.assign(this.data.settings, patch);
          if (
            (patch.faceMinPhotos !== undefined && Number(patch.faceMinPhotos) !== prevMin) ||
            (patch.faceSimilarity !== undefined && Number(patch.faceSimilarity) !== prevSim)
          ) {
            if (this.hasFacesData()) this.data.settings.faceReclusterPending = true;
          }
        }
        this._lastYamlText = settingsYaml.serializeSettingsYaml(this.data.settings, this._getDefaultWebWhitelist());
      } else {
        this.syncSettingsYaml(true);
      }
    } catch (e) {
      console.error('[store] apply settings.yml failed:', e && e.message);
    }
  }

  /** 将当前 settings 原子写回 userData/settings.yml（仅内容有变动时写盘，零额外开销）。 */
  syncSettingsYaml(force = false) {
    try {
      const content = settingsYaml.serializeSettingsYaml(this.data.settings, this._getDefaultWebWhitelist());
      if (!force && content === this._lastYamlText && fs.existsSync(this.settingsYamlFile)) return;
      const dir = path.dirname(this.settingsYamlFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = this.settingsYamlFile + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, content, 'utf8');
      fs.renameSync(tmp, this.settingsYamlFile);
      this._lastYamlText = content;
    } catch (e) {
      console.error('[store] sync settings.yml failed:', e && e.message);
    }
  }

  _applyRaw(raw) {
    if (!raw || typeof raw !== 'object') return;
    this.data = Object.assign(this._default(), raw);
    this.data.settings = Object.assign(this._default().settings, raw.settings || {});
    if (!this.data.settings.webPcPrefs || typeof this.data.settings.webPcPrefs !== 'object' || Array.isArray(this.data.settings.webPcPrefs)) {
      this.data.settings.webPcPrefs = {};
    }
    if (!this.data.settings.webMobilePrefs || typeof this.data.settings.webMobilePrefs !== 'object' || Array.isArray(this.data.settings.webMobilePrefs)) {
      this.data.settings.webMobilePrefs = {};
    }
    this.data.webAuth = Object.assign(this._default().webAuth, raw.webAuth || {});
    if (raw.settings && raw.settings.aiThreshold != null && raw.settings.faceSimilarity == null) {
      const t = Number(raw.settings.aiThreshold);
      if (Number.isFinite(t) && t >= 0.1 && t <= 1) this.data.settings.faceSimilarity = t;
    }
    if (!this.data.settings.faceClusterV2) {
      this.data.settings.faceSimilarity = 0.5;
      this.data.settings.faceClusterV2 = true;
      this.data.settings.faceReclusterPending = true;
    }
    if (!this.data.settings.faceClusterV3) {
      this.data.settings.faceClusterV3 = true;
      this.data.settings.faceReclusterPending = true;
    }

    let needWriteMain = false;

    // 2026-12-06 人脸检测阈值默认值 0.65 → 0.55（提高小脸/侧脸/远景人脸召回）。
    // 已有配置里存的是旧默认值时（用户未手动调整过），一次性跟随新默认值；
    // 用户手动设成过其他数值的保持不变。
    if (!this.data.settings.faceDetV2) {
      this.data.settings.faceDetV2 = true;
      if (Number(this.data.settings.faceConfidence) === 0.65) this.data.settings.faceConfidence = 0.55;
      needWriteMain = true;
    }

    // 2026-12-03 SCRFD 锚点解码修复 + 特征模长质控迁移
    if (this.data.settings.faceModelVer !== 'glintr100-scrfd2') {
      this.data.settings.faceModelVer = 'glintr100-scrfd2';
      this.data.settings.faceSimilarity = 0.5;
      if (this.data.ai) {
        delete this.data.ai.faces;
        this.data.ai.facesCount = 0;
        this.data.ai.lastRun = null;
      }
      try { if (fs.existsSync(this.facesFile)) fs.unlinkSync(this.facesFile); } catch (e) {}
      this._faces = {};
      this.data.people = (this.data.people || []).filter(p => !p.aiGenerated);
      for (const m of Object.values(this.data.media || {})) { delete m.aiPerson; delete m.aiPeople; }
      delete this.data.settings.faceReclusterPending;
      needWriteMain = true;
    }

    // 2026-12-03 将旧版内嵌在 photos-library.json 中的 ai.faces 剥离到独立 face-descriptors.json
    if (this.data.ai && this.data.ai.faces && typeof this.data.ai.faces === 'object') {
      const legacyFaces = this.data.ai.faces;
      const cnt = Object.keys(legacyFaces).length;
      if (cnt > 0 && !fs.existsSync(this.facesFile)) {
        try {
          const tmp = this.facesFile + '.tmp-' + process.pid;
          fs.writeFileSync(tmp, JSON.stringify(legacyFaces), 'utf8');
          fs.renameSync(tmp, this.facesFile);
        } catch (e) { console.error('[store] migrate faces sidecar failed:', e.message); }
      }
      this.data.ai.facesCount = cnt || this.data.ai.facesCount || 0;
      delete this.data.ai.faces;
      needWriteMain = true;
    }

    // 场景/语义向量模型升级
    if (this.data.settings.vectorModelVer !== 'clipcn-vith14') {
      this.data.settings.vectorModelVer = 'clipcn-vith14';
      if (this.data.ai) { this.data.ai.scenes = {}; this.data.ai.lastRun = null; }
      for (const m of Object.values(this.data.media || {})) delete m.aiScenes;
      needWriteMain = true;
    }

    if (needWriteMain) {
      try { fs.writeFileSync(this.file, JSON.stringify(this.data), 'utf8'); } catch (e) {}
    }
  }

  /** 按需延迟加载独立人脸特征池（启动与日常浏览永不触发）。 */
  loadFaces() {
    if (this._faces) return this._faces;
    this._faces = {};
    try {
      if (fs.existsSync(this.facesFile)) {
        this._faces = JSON.parse(fs.readFileSync(this.facesFile, 'utf8')) || {};
      }
    } catch (e) {
      console.error('[store] loadFaces failed:', e.message);
      this._faces = {};
    }
    if (!this.data.ai) this.data.ai = { model: 'arcface512', facesCount: 0, scenes: {}, lastRun: null };
    // 应用加载前累积的删除请求（媒体删除时人脸池尚未加载，避免仅为删几条而解析上百 MB JSON）
    if (this._pendingFaceRemoval.size) {
      for (const id of this._pendingFaceRemoval) delete this._faces[id];
      this._pendingFaceRemoval.clear();
      this.saveFaces();
    }
    this.data.ai.facesCount = Object.keys(this._faces).length;
    return this._faces;
  }

  getFacesCount() {
    if (this._faces) return Object.keys(this._faces).length;
    if (this.data.ai && typeof this.data.ai.facesCount === 'number') return this.data.ai.facesCount;
    return fs.existsSync(this.facesFile) ? Object.keys(this.loadFaces()).length : 0;
  }

  hasFacesData() {
    if (this._faces) return Object.keys(this._faces).length > 0;
    if (this.data.ai && this.data.ai.facesCount > 0) return true;
    try { return fs.existsSync(this.facesFile) && fs.statSync(this.facesFile).size > 2; } catch (e) { return false; }
  }

  /** 汇总单张照片的人脸属性：[count, minAge, maxAge, genderBits(1=M,2=F), childStrong, infantStrong, elderStrong]。 */
  _summarizeFaces(arr) {
    if (!Array.isArray(arr) || !arr.length) return null;
    let minAge = 999, maxAge = -1, gBits = 0;
    let childStrong = 0, infantStrong = 0, elderStrong = 0;
    for (let i = 0; i < arr.length; i++) {
      const f = arr[i];
      if (!f) continue;
      const sc = Number(f.score) || 0;
      const sz = Number(f.extractSize) || 0;
      const reliable = sc >= 0.68 && (sz === 0 || sz >= 24);
      if (f.gender === '男' && (Number(f.genderScore) || 0) >= 0.6 && reliable) gBits |= 1;
      else if (f.gender === '女' && (Number(f.genderScore) || 0) >= 0.6 && reliable) gBits |= 2;
      if (typeof f.age === 'number' && Number.isFinite(f.age)) {
        if (f.age < minAge) minAge = f.age;
        if (f.age > maxAge) maxAge = f.age;
        if (reliable) {
          if (f.age <= 12) childStrong = 1;
          if (f.age <= 4) infantStrong = 1;
          if (f.age >= 55) elderStrong = 1;
        }
      }
    }
    return [arr.length, minAge === 999 ? -1 : Math.round(minAge), maxAge < 0 ? -1 : Math.round(maxAge), gBits, childStrong, infantStrong, elderStrong];
  }

  /** 按需读取轻量人脸属性摘要（~150KB，约 2ms），供自然语言搜索「小孩/老人/多人/男生/女生」零卡顿使用。 */
  getFaceSummary() {
    if (this._faceSummary) return this._faceSummary;
    try {
      const hasFaces = fs.existsSync(this.facesFile);
      if (fs.existsSync(this.faceSummaryFile)) {
        const sumStat = fs.statSync(this.faceSummaryFile);
        const facesStat = hasFaces ? fs.statSync(this.facesFile) : null;
        if (!facesStat || sumStat.mtimeMs >= facesStat.mtimeMs - 1000) {
          const parsed = JSON.parse(fs.readFileSync(this.faceSummaryFile, 'utf8'));
          if (parsed && parsed.v === 1 && parsed.map) {
            this._faceSummary = parsed.map;
            return this._faceSummary;
          }
        }
      }
    } catch (e) {}

    // 摘要不存在或落后于 face-descriptors.json：从当前人脸池重建一次并落盘
    const map = {};
    try {
      let src = this._faces;
      if (!src && fs.existsSync(this.facesFile)) {
        src = JSON.parse(fs.readFileSync(this.facesFile, 'utf8')) || {};
      }
      if (src) {
        for (const [id, arr] of Object.entries(src)) {
          const s = this._summarizeFaces(arr);
          if (s) map[id] = s;
        }
      }
      this._faceSummary = map;
      this._saveFaceSummaryAsync();
    } catch (e) {
      this._faceSummary = {};
    }
    return this._faceSummary;
  }

  _saveFaceSummaryAsync() {
    if (!this._faceSummary) return;
    const snap = JSON.stringify({ v: 1, map: this._faceSummary });
    const tmp = this.faceSummaryFile + '.tmp-' + process.pid;
    fs.promises.writeFile(tmp, snap, 'utf8')
      .then(() => fs.promises.rename(tmp, this.faceSummaryFile))
      .catch(() => {});
  }

  /** 批量写入人脸特征到独立池并异步防抖落盘。 */
  putFaces(results) {
    const map = this.loadFaces();
    let changed = false;
    for (const r of results) {
      if (!r || !Array.isArray(r.faces)) continue;
      const normFaces = r.faces.map(f => ({
        descriptor: Array.from(f.descriptor, v => Math.round(v * 1e5) / 1e5),
        box: f.box || null, score: f.score || 0,
        points: f.points || null,
        extractSize: f.extractSize ?? null,
        frontal: f.frontal ?? null,
        embNorm: f.embNorm ?? null,
        flipCos: f.flipCos ?? null,
        gender: f.gender || null, genderScore: f.genderScore || 0, age: f.age ?? null
      }));
      map[r.id] = normFaces;
      if (this._faceSummary) {
        const s = this._summarizeFaces(normFaces);
        if (s) this._faceSummary[r.id] = s; else delete this._faceSummary[r.id];
      }
      changed = true;
    }
    if (changed) {
      if (!this.data.ai) this.data.ai = { model: 'arcface512', facesCount: 0, scenes: {}, lastRun: null };
      this.data.ai.facesCount = Object.keys(map).length;
      this.saveFaces();
    }
  }

  /** 删除指定照片的全部人脸特征（媒体删除/媒体库移除时清理，防数据泄漏）。 */
  removeFaces(ids) {
    if (!ids || !ids.length) return;
    if (this._faceSummary) {
      let sc = false;
      for (const id of ids) { if (this._faceSummary[id]) { delete this._faceSummary[id]; sc = true; } }
      if (sc) this._saveFaceSummaryAsync();
    }
    // 人脸池尚未加载时不为删几条记录而解析整个 face-descriptors.json（可达上百 MB），
    // 先记下，等真正加载时再统一删除。
    if (!this._faces) {
      for (const id of ids) this._pendingFaceRemoval.add(id);
      return;
    }
    let changed = false;
    const map = this._faces;
    for (const id of ids) {
      if (map[id] !== undefined) { delete map[id]; changed = true; }
    }
    if (changed) {
      if (this.data.ai) this.data.ai.facesCount = Object.keys(map).length;
      this.saveFaces();
    }
  }

  _enqueueFacesWrite() {
    this._facesWriting = this._facesWriting.then(async () => {
      if (!this._faces) return;
      try {
        const dir = path.dirname(this.facesFile);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const tmp = this.facesFile + '.tmp-' + process.pid;
        const snapshot = JSON.stringify(this._faces);
        await fs.promises.writeFile(tmp, snapshot, 'utf8');
        await fs.promises.rename(tmp, this.facesFile);
        if (this._faceSummary) this._saveFaceSummaryAsync();
      } catch (e) {
        console.error('[store] saveFaces failed:', e.message);
      }
    });
    return this._facesWriting;
  }

  saveFaces() {
    clearTimeout(this._facesTimer);
    // AI 高速识别期间每 6 秒聚合落盘一次（停止/完成时立即 flush），避免每 1.2 秒在主线程 stringify 数十 MB 人脸向量
    this._facesTimer = setTimeout(() => this._enqueueFacesWrite(), this._aiBusy ? 6000 : 1200);
  }

  async flushFacesAsync() {
    clearTimeout(this._facesTimer);
    this._facesTimer = null;
    if (this._faces) await this._enqueueFacesWrite();
  }

  flushFaces() {
    clearTimeout(this._facesTimer);
    this._facesTimer = null;
    if (!this._faces) return;
    try {
      const tmp = this.facesFile + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, JSON.stringify(this._faces), 'utf8');
      fs.renameSync(tmp, this.facesFile);
    } catch (e) { console.error('[store] flushFaces failed:', e.message); }
  }

  clearFaces() {
    clearTimeout(this._facesTimer);
    this._facesTimer = null;
    this._faces = {};
    this._faceSummary = {};
    if (this.data.ai) { delete this.data.ai.faces; this.data.ai.facesCount = 0; }
    try { if (fs.existsSync(this.facesFile)) fs.unlinkSync(this.facesFile); } catch (e) {}
    try { if (fs.existsSync(this.faceSummaryFile)) fs.unlinkSync(this.faceSummaryFile); } catch (e) {}
  }

  // 主库写入队列：≤25,000 项保持单文件 JSON；>25,000 项（含百万级大图库）自动流式写入
  // photos-media.ndjson 侧边文件（每 2,000 条一批，峰值内存 < 40MB），彻底绕过 V8 512MB 字符串上限！
  _shouldUseExternalMedia() {
    const keys = Object.keys(this.data.media || {});
    return keys.length > 25000 || fs.existsSync(this.mediaFile);
  }

  _enqueueWrite() {
    this._writing = this._writing.then(async () => {
      try {
        const dir = path.dirname(this.file);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const tmp = this.file + '.tmp-' + process.pid;
        if (this.data.ai && this.data.ai.faces) delete this.data.ai.faces;
        let snapshot;
        if (this._shouldUseExternalMedia()) {
          await this._writeMediaSidecarAsync();
          const metaOnly = Object.assign({}, this.data, { media: {}, mediaExternal: true });
          snapshot = JSON.stringify(metaOnly);
        } else {
          if (this.data.mediaExternal) delete this.data.mediaExternal;
          snapshot = JSON.stringify(this.data);
        }
        await fs.promises.writeFile(tmp, snapshot, 'utf8');
        await fs.promises.rename(tmp, this.file);
        this.syncSettingsYaml();
      } catch (e) {
        console.error('[store] save failed:', e);
      }
    });
    return this._writing;
  }

  save() {
    clearTimeout(this._timer);
    // AI 高速识别期间每 5 秒聚合落盘一次，防止高频 JSON.stringify 拖慢向 GPU 池投递批次
    this._timer = setTimeout(() => this._enqueueWrite(), this._aiBusy ? 5000 : 350);
  }

  flush() {
    clearTimeout(this._timer);
    this._timer = null;
    if (!this._loaded) return; // 尚未完成加载时不落盘，避免空默认对象覆盖磁盘库
    this.syncSettingsYaml();
    try {
      if (this.data.ai && this.data.ai.faces) delete this.data.ai.faces;
      const tmp = this.file + '.tmp-' + process.pid;
      let snapshot;
      if (this._shouldUseExternalMedia()) {
        this._writeMediaSidecarSync();
        const metaOnly = Object.assign({}, this.data, { media: {}, mediaExternal: true });
        snapshot = JSON.stringify(metaOnly);
      } else {
        if (this.data.mediaExternal) delete this.data.mediaExternal;
        snapshot = JSON.stringify(this.data);
      }
      fs.writeFileSync(tmp, snapshot, 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (e) { console.error('[store] flush failed:', e); }
    this.flushFaces();
  }

  get thumbPath() { return this.thumbDir; }
  get previewPath() { return this.previewDir; }
  get livePath() { return this.liveDir; }
}

module.exports = Store;
