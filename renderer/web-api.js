'use strict';
/**
 * 网页模式浏览器端 window.api 适配层：
 * 完整实现与 Electron preload.js 一致的接口签名，将调用透明映射到 /api/rpc、/api/events、
 * /media/*、/api/upload 与 /api/download，使网页版拥有与桌面客户端一致的界面与功能。
 */
(function () {
  if (window.api) return; // 桌面客户端已有 preload.js 注入的 window.api
  window.__WEB_MODE__ = true;
  document.documentElement.classList.add('web-mode');

  function utf8ToBase64Url(str) {
    const bytes = new TextEncoder().encode(String(str || ''));
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  let redirecting = false;
  function redirectToLogin() {
    if (redirecting) return;
    redirecting = true;
    location.replace('/login');
  }

  async function rpc(channel, ...args) {
    const res = await fetch('/api/rpc/' + encodeURIComponent(channel), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ args })
    });
    if (res.status === 401) {
      redirectToLogin();
      return { ok: false, error: '登录已过期，请重新登录' };
    }
    const data = await res.json().catch(() => ({ ok: false, error: '响应解析失败' }));
    return data;
  }

  // SSE 实时事件分发
  const listeners = new Map();
  function onEvent(name, cb) {
    if (typeof cb !== 'function') return;
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name).add(cb);
  }
  function emitEvent(name, payload) {
    const set = listeners.get(name);
    if (!set) return;
    for (const cb of set) {
      try { cb(payload); } catch (e) {}
    }
  }

  let es = null;
  function connectSse() {
    if (typeof EventSource === 'undefined') return;
    try {
      es = new EventSource('/api/events');
      for (const evName of ['scan:progress', 'thumb:ready', 'live:updated', 'ai:dataUpdated', 'theme:changed']) {
        es.addEventListener(evName, ev => {
          try { emitEvent(evName, JSON.parse(ev.data)); } catch (e) {}
        });
      }
      es.onerror = () => {
        // 被动检查会话是否已过期（不刷新 30 分钟空闲计时器）
        fetch('/api/auth/me?passive=1', { credentials: 'same-origin' })
          .then(r => { if (r.status === 401) redirectToLogin(); })
          .catch(() => {});
      };
    } catch (e) {}
  }
  connectSse();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (!es || es.readyState === 2) connectSse();
    }
  });

  // 查询当前会话信息：仅当用户勾选「保持登录」时定时保活；未勾选时绝不主动保活，确保 30 分钟无操作准确失效
  let keepLoginTimer = null;
  window.__WEB_SESSION__ = null;
  fetch('/api/auth/me', { credentials: 'same-origin' })
    .then(r => {
      if (r.status === 401) { redirectToLogin(); return null; }
      return r.json();
    })
    .then(res => {
      if (!res || !res.ok || !res.data) return;
      window.__WEB_SESSION__ = res.data;
      if (res.data.keepLoggedIn) {
        keepLoginTimer = setInterval(() => {
          fetch('/api/auth/ping', { method: 'POST', credentials: 'same-origin' })
            .then(r => { if (r.status === 401) redirectToLogin(); })
            .catch(() => {});
        }, 5 * 60 * 1000);
      }
    })
    .catch(() => {});

  // 浏览器端文件/文件夹选择并逐个流式上传
  function pickBrowserFiles({ directory = false } = {}) {
    return new Promise(resolve => {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.multiple = true;
      if (directory) {
        inp.setAttribute('webkitdirectory', '');
        inp.setAttribute('directory', '');
      } else {
        inp.accept = 'image/*,video/*,.heic,.heif,.raw,.dng,.cr2,.cr3,.nef,.arw';
      }
      inp.style.display = 'none';
      document.body.appendChild(inp);
      let done = false;
      const finish = files => {
        if (done) return;
        done = true;
        try { inp.remove(); } catch (e) {}
        resolve(files || []);
      };
      inp.addEventListener('change', () => finish(Array.from(inp.files || [])));
      inp.addEventListener('cancel', () => finish([]));
      inp.click();
    });
  }

  async function uploadBrowserFiles({ directory = false, folderAlbumId = '' } = {}) {
    const files = await pickBrowserFiles({ directory });
    if (!files.length) return { ok: true, data: { canceled: true } };
    let added = 0;
    let targetDir = '';
    for (const file of files) {
      const rel = directory ? (file.webkitRelativePath || file.name) : '';
      const res = await fetch('/api/upload', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-File-Name': encodeURIComponent(file.name || 'file'),
          'X-Rel-Path': encodeURIComponent(rel),
          'X-Folder-Album-Id': encodeURIComponent(folderAlbumId || ''),
          'X-Last-Modified': String(file.lastModified || 0)
        },
        body: file
      });
      if (res.status === 401) { redirectToLogin(); return { ok: false, error: '登录已过期' }; }
      const j = await res.json().catch(() => null);
      if (j && j.ok && j.data) {
        added += Number(j.data.added || 0);
        if (j.data.targetDir) targetDir = j.data.targetDir;
      } else if (j && !j.ok && !added && files.length === 1) {
        return j;
      }
    }
    return { ok: true, data: { added, total: files.length, targetDir } };
  }

  async function downloadBrowserMedia(payload = {}) {
    const res = await fetch('/api/download', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {})
    });
    if (res.status === 401) { redirectToLogin(); return { ok: false, error: '登录已过期' }; }
    if (!res.ok) {
      const j = await res.json().catch(() => null);
      return { ok: false, error: (j && j.error) || '下载失败' };
    }
    const cd = res.headers.get('content-disposition') || '';
    let filename = 'download';
    const utf8m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
    const stdm = /filename="([^"]+)"/i.exec(cd);
    if (utf8m) filename = decodeURIComponent(utf8m[1]);
    else if (stdm) filename = stdm[1];
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      try { a.remove(); } catch (e) {}
      URL.revokeObjectURL(url);
    }, 1000);
    const count = Array.isArray(payload.groups)
      ? payload.groups.reduce((s, g) => s + ((g && g.ids && g.ids.length) || 0), 0)
      : (Array.isArray(payload.ids) ? payload.ids.length : 1);
    return { ok: true, data: { copied: count, skipped: 0, targetDir: '浏览器下载目录', groupCount: (payload.groups || []).length } };
  }

  window.api = {
    isWebMode: true,
    webLogout: async () => {
      try { await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }); } catch (e) {}
      if (keepLoginTimer) clearInterval(keepLoginTimer);
      redirectToLogin();
    },

    // window (no-op in browser)
    minimize: () => {},
    maximize: () => {},
    close: () => {},
    isMaximized: async () => false,

    // library & scan
    appBootstrap: () => rpc('app:bootstrap'),
    libraryList: () => rpc('library:list'),
    libraryAdd: async () => ({ ok: false, error: '请在桌面客户端中添加媒体库文件夹' }),
    libraryRemove: (id) => rpc('library:remove', id),
    librarySetPrimary: (id) => rpc('library:setPrimary', id),
    librarySetBackup: (id) => rpc('library:setBackup', id),
    libraryDiskUsage: (libId) => rpc('library:diskUsage', libId),
    scan: () => rpc('scan:run'),
    scanStatus: () => rpc('scan:status'),
    onScanProgress: (cb) => onEvent('scan:progress', cb),
    onThumbReady: (cb) => onEvent('thumb:ready', cb),
    onLiveUpdated: (cb) => onEvent('live:updated', cb),
    onAiDataUpdated: (cb) => onEvent('ai:dataUpdated', cb),

    // media
    mediaAll: () => rpc('media:all'),
    mediaUpdate: (id, patch) => rpc('media:update', id, patch),
    toggleFavorite: (id) => rpc('media:toggleFavorite', id),
    setRating: (id, r) => rpc('media:rating', id, r),
    trash: (ids, yes = true) => rpc('media:trash', ids, yes),
    deleteForever: (ids, opts) => rpc('media:deleteForever', ids, opts),
    showInFolder: async () => ({ ok: false, error: '网页端不支持打开本地资源管理器' }),
    openFile: async () => ({ ok: false, error: '网页端不支持调用本地程序打开' }),
    downloadMedia: (payload) => downloadBrowserMedia(payload),
    setVideoCover: (mediaId, jpegBase64) => rpc('media:setVideoCover', mediaId, jpegBase64),
    mediaExif: (id) => rpc('media:exif', id),
    importFiles: async () => {
      const r = await uploadBrowserFiles({ directory: false });
      if (!r || !r.ok) return r;
      if (r.data && r.data.canceled) return { ok: true, data: null };
      return { ok: true, data: Number((r.data && r.data.added) || 0) };
    },
    uploadFiles: () => uploadBrowserFiles({ directory: false }),
    uploadFolder: () => uploadBrowserFiles({ directory: true }),
    importToFolder: (folderAlbumId) => uploadBrowserFiles({ directory: false, folderAlbumId }),
    setFavoriteBatch: (ids, fav = true) => rpc('media:setFavoriteBatch', ids, fav),
    sceneAddCustom: (name, ids) => rpc('scene:addCustom', name, ids),

    // albums
    albumList: () => rpc('album:list'),
    albumCreate: (name, smart, rule) => rpc('album:create', name, smart, rule),
    albumRename: (id, name) => rpc('album:rename', id, name),
    albumDelete: (id) => rpc('album:delete', id),
    albumAddPhotos: (id, ids) => rpc('album:addPhotos', id, ids),
    albumRemovePhotos: (id, ids) => rpc('album:removePhotos', id, ids),
    albumSetCover: (id, pid) => rpc('album:setCover', id, pid),
    folderSetCovers: (folderAlbumId, selectedIds) => rpc('folder:setCovers', folderAlbumId, selectedIds),
    folderSyncAlbums: (libId) => rpc('folder:syncAlbums', libId),

    // people
    peopleList: () => rpc('people:list'),
    personCreate: (name, ids) => rpc('person:create', name, ids),
    personRename: (id, name) => rpc('person:rename', id, name),
    personDelete: (id) => rpc('person:delete', id),
    personToggleHidden: (id) => rpc('person:toggleHidden', id),
    personBatchHide: (ids) => rpc('person:batchHide', ids),
    personMerge: (ids, newName) => rpc('person:merge', ids, newName),
    personAddPhotos: (id, ids) => rpc('person:addPhotos', id, ids),
    personRemovePhotos: (id, ids) => rpc('person:removePhotos', id, ids),
    personSetCover: (id, mediaId) => rpc('person:setCover', id, mediaId),

    // tags
    tagList: () => rpc('tag:list'),
    tagCreate: (name) => rpc('tag:create', name),
    tagRename: (id, name) => rpc('tag:rename', id, name),
    tagDelete: (id) => rpc('tag:delete', id),
    tagSetCover: (id, mediaId) => rpc('tag:setCover', id, mediaId),
    tagAddPhotos: (tagId, ids) => rpc('tag:addPhotos', tagId, ids),
    toggleTag: (id, tagId) => rpc('media:toggleTag', id, tagId),

    // settings（网页端 UI/视图/大小/页面配置严格独立，按 PC 网页 / 移动网页分别持久化到电脑端后台）
    themeGet: async () => {
      const dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      return { ok: true, data: { mode: null, dark: !!dark } };
    },
    onThemeChanged: () => {},
    settingsGet: () => rpc('settings:get'),
    webPrefsSet: async (scope, patch) => {
      const r = await rpc('webPrefs:set', scope, patch);
      if (r && r.ok && r.data && typeof window.__syncWebPrefsFromServer === 'function') {
        try { window.__syncWebPrefsFromServer(scope, r.data); } catch (e) {}
      }
      return r;
    },
    settingsSet: async (patch) => {
      if (!patch || typeof patch !== 'object') return { ok: true, data: null };
      const WEB_UI_KEYS = new Set([
        'theme', 'view', 'density', 'defaultDensity', 'viewDensities', 'sort', 'viewSorts',
        'sidebarCollapsed', 'mobileDensity', 'mobileTabs', 'videoQuality',
        'showHidden', 'aiSearch', 'mapProvider', 'mapStyle', 'mapView', 'mapKeyNoticeShown',
        'videoAutoplay', 'videoVolume', 'videoMuted', 'slideshowInterval'
      ]);
      const uiPatch = {};
      const srvPatch = {};
      for (const [k, v] of Object.entries(patch)) {
        if (WEB_UI_KEYS.has(k)) uiPatch[k] = v;
        else srvPatch[k] = v;
      }
      const scope = window.innerWidth <= 768 ? 'mobile' : 'pc';
      let lastRes = { ok: true, data: null };
      if (Object.keys(uiPatch).length) {
        lastRes = await rpc('webPrefs:set', scope, uiPatch);
        if (lastRes && lastRes.ok && lastRes.data && typeof window.__syncWebPrefsFromServer === 'function') {
          try { window.__syncWebPrefsFromServer(scope, lastRes.data); } catch (e) {}
        }
      }
      if (Object.keys(srvPatch).length) {
        lastRes = await rpc('settings:set', srvPatch);
      }
      return lastRes;
    },
    videoTranscodeCaps: () => rpc('video:transcodeCaps'),
    videoTranscodeUrl: (id, quality, startSec = 0, useHls = false) => {
      const s = (Number.isFinite(Number(startSec)) && Number(startSec) > 0.2) ? Number(startSec).toFixed(2) : '';
      const q = encodeURIComponent(String(quality || '720p'));
      const mid = encodeURIComponent(String(id || ''));
      if (useHls) {
        return `/media/transcode-hls/${mid}/${q}/index.m3u8${s ? `?start=${s}` : ''}`;
      }
      const cid = window.__WEB_TAB_CID__ || (window.__WEB_TAB_CID__ = Math.random().toString(36).slice(2, 10));
      return `/media/transcode/${mid}/${q}?cid=${cid}${s ? `&start=${s}` : ''}`;
    },
    statsGet: () => rpc('stats:get'),
    revealData: async () => ({ ok: false, error: '网页端不支持打开本地数据目录' }),

    // helpers（网页模式走同源 /media/* 路由）
    thumbUrl: (id) => `/media/thumb/${id}`,
    fileUrl: (p) => '/media/file/' + encodeURIComponent(utf8ToBase64Url(p)),
    previewUrl: (id) => `/media/preview/${id}.jpg`,
    previewEnsure: async (id) => {
      const r = await rpc('preview:ensure', id);
      if (r && r.ok && r.data) return { ok: true, data: `/media/preview/${id}.jpg` };
      return r;
    },
    geoPlaces: () => rpc('geo:places'),
    geoFootprint: () => rpc('geo:footprint'),
    geoResolve: (lat, lon) => rpc('geo:resolve', lat, lon),
    geoSetCityCover: (cityKey, mediaId) => rpc('geo:setCityCover', cityKey, mediaId),
    geoCities: () => rpc('geo:cities'),
    sceneCovers: () => rpc('scene:covers'),
    sceneSetCover: (sceneLabel, mediaId) => rpc('scene:setCover', sceneLabel, mediaId),

    // AI（不暴露桌面端内部静态服务端口）
    aiBaseUrl: async () => ({ ok: true, data: null }),
    aiStatus: () => rpc('ai:status'),
    modelsStatus: () => rpc('models:status'),
    importModelPack: async (type) => {
      if (window.innerWidth <= 768) {
        return { ok: false, error: '移动端不支持导入模型包，请在电脑客户端或 PC 网页版中操作' };
      }
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = '.zip,application/zip';
      inp.style.display = 'none';
      document.body.appendChild(inp);
      const file = await new Promise(resolve => {
        let done = false;
        const finish = f => {
          if (done) return;
          done = true;
          try { inp.remove(); } catch (e) {}
          resolve(f || null);
        };
        inp.addEventListener('change', () => finish(inp.files && inp.files[0]));
        inp.addEventListener('cancel', () => finish(null));
        inp.click();
      });
      if (!file) return { ok: true, data: { canceled: true } };
      const res = await fetch('/api/models/import?type=' + encodeURIComponent(String(type || '')), {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Client-Scope': 'pc'
        },
        body: file
      });
      if (res.status === 401) { redirectToLogin(); return { ok: false, error: '登录已过期' }; }
      const j = await res.json().catch(() => ({ ok: false, error: '响应解析失败' }));
      if (!j || !j.ok) return j || { ok: false, error: '导入失败' };
      return { ok: true, data: { canceled: false, status: j.data && j.data.status } };
    },
    aiBusy: () => rpc('ai:busy'),
    aiSubmit: (results, opts) => rpc('ai:submit', results, opts),
    aiLiveRefresh: (opts) => rpc('ai:liveRefresh', opts),
    aiDoneIds: (mode) => rpc('ai:doneIds', mode),
    aiSaveScenes: (results) => rpc('ai:saveScenes', results),
    aiSetBusy: (v) => rpc('ai:setBusy', !!v),
    aiReleaseGpu: (mode) => rpc('ai:releaseGpu', mode),
    aiReset: () => rpc('ai:reset'),
    aiClearFaces: () => rpc('ai:clearFaces'),
    aiClearFacesForIds: (ids) => rpc('ai:clearFacesForIds', ids),
    aiClearScenes: () => rpc('ai:clearScenes'),
    aiClearScenesForIds: (ids, opts) => rpc('ai:clearScenesForIds', ids, opts),
    faceForPhoto: (mediaId) => rpc('face:forPhoto', mediaId),
    mediaPage: (opts) => rpc('media:page', opts),
    faceAnalyze: (mediaId, threshold) => rpc('face:analyze', mediaId, threshold),
    faceAnalyzeBatch: (mediaIds, threshold) => rpc('face:analyzeBatch', mediaIds, threshold),
    faceStatus: () => rpc('face:status'),
    sceneAnalyze: (mediaId) => rpc('scene:analyze', mediaId),
    sceneAnalyzeBatch: (mediaIds) => rpc('scene:analyzeBatch', mediaIds),
    sceneStatus: () => rpc('scene:status'),
    aiPerfMode: () => rpc('ai:perfMode'),
    aiBatchProfile: () => rpc('ai:batchProfile'),
    vectorStatus: () => rpc('vector:status'),
    vectorImage: (mediaId) => rpc('vector:image', mediaId),
    vectorSearch: (query, limit) => rpc('vector:search', query, limit),
    vectorClear: () => rpc('vector:clear'),
    searchQuery: (query, opts) => rpc('search:query', query, opts),

    // 网页模式配置仅允许在桌面客户端修改
    webStatus: async () => ({ ok: false, error: '网页模式配置请在桌面客户端中管理' }),
    webSetEnabled: async () => ({ ok: false, error: '网页模式配置请在桌面客户端中管理' }),
    webSetPort: async () => ({ ok: false, error: '网页模式配置请在桌面客户端中管理' }),
    webSetHttpsPort: async () => ({ ok: false, error: '网页模式配置请在桌面客户端中管理' }),
    webSetAllowPublic: async () => ({ ok: false, error: '网页模式配置请在桌面客户端中管理' }),
    webSetCredentials: async () => ({ ok: false, error: '网页模式账号请在桌面客户端中管理' }),
    webSetup2fa: async () => ({ ok: false, error: '二次验证二维码仅可在桌面客户端生成' }),
    webReset2fa: async () => ({ ok: false, error: '二次验证二维码仅可在桌面客户端重置' }),
    webDisable2fa: async () => ({ ok: false, error: '二次验证仅可在桌面客户端管理' }),
    webSetWhitelist: async () => ({ ok: false, error: '访问白名单仅可在桌面客户端修改' }),
    webClearTrustedDevices: async () => ({ ok: false, error: '信任设备仅可在桌面客户端管理' })
  };
})();
