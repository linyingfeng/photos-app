'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);
const send = (channel, ...args) => ipcRenderer.send(channel, ...args);

contextBridge.exposeInMainWorld('api', {
  // window
  minimize: () => send('window:minimize'),
  maximize: () => send('window:maximize'),
  close: () => send('window:close'),
  isMaximized: () => invoke('window:isMaximized'),

  // library & scan
  appBootstrap: () => invoke('app:bootstrap'),
  libraryList: () => invoke('library:list'),
  libraryAdd: () => invoke('library:add'),
  libraryRemove: (id) => invoke('library:remove', id),
  librarySetPrimary: (id) => invoke('library:setPrimary', id),
  librarySetBackup: (id) => invoke('library:setBackup', id),
  libraryDiskUsage: (libId) => invoke('library:diskUsage', libId),
  scan: () => invoke('scan:run'),
  scanStatus: () => invoke('scan:status'),
  onScanProgress: (cb) => ipcRenderer.on('scan:progress', (e, p) => cb(p)),
  onThumbReady: (cb) => ipcRenderer.on('thumb:ready', (e, id) => cb(id)),
  onLiveUpdated: (cb) => ipcRenderer.on('live:updated', (e, d) => cb(d)),
  onAiDataUpdated: (cb) => ipcRenderer.on('ai:dataUpdated', (e, info) => cb(info)),

  // media
  mediaAll: () => invoke('media:all'),
  mediaPage: (opts) => invoke('media:page', opts),
  mediaUpdate: (id, patch) => invoke('media:update', id, patch),
  toggleFavorite: (id) => invoke('media:toggleFavorite', id),
  setRating: (id, r) => invoke('media:rating', id, r),
  trash: (ids, yes = true) => invoke('media:trash', ids, yes),
  deleteForever: (ids, opts) => invoke('media:deleteForever', ids, opts),
  showInFolder: (id) => invoke('media:showInFolder', id),
  openFile: (id) => invoke('media:open', id),
  downloadMedia: (payload) => invoke('media:download', payload),
  setVideoCover: (mediaId, jpegBase64) => invoke('media:setVideoCover', mediaId, jpegBase64),
  mediaExif: (id) => invoke('media:exif', id),
  importFiles: () => invoke('media:import'),
  uploadFiles: () => invoke('media:uploadFiles'),
  uploadFolder: () => invoke('media:uploadFolder'),
  importToFolder: (folderAlbumId) => invoke('media:importToFolder', folderAlbumId),
  setFavoriteBatch: (ids, fav = true) => invoke('media:setFavoriteBatch', ids, fav),
  sceneAddCustom: (name, ids) => invoke('scene:addCustom', name, ids),

  // albums
  albumList: () => invoke('album:list'),
  albumCreate: (name, smart, rule) => invoke('album:create', name, smart, rule),
  albumRename: (id, name) => invoke('album:rename', id, name),
  albumDelete: (id) => invoke('album:delete', id),
  albumAddPhotos: (id, ids) => invoke('album:addPhotos', id, ids),
  albumRemovePhotos: (id, ids) => invoke('album:removePhotos', id, ids),
  albumSetCover: (id, pid) => invoke('album:setCover', id, pid),
  folderSetCovers: (folderAlbumId, selectedIds) => invoke('folder:setCovers', folderAlbumId, selectedIds),
  folderSyncAlbums: (libId) => invoke('folder:syncAlbums', libId),

  // people
  peopleList: () => invoke('people:list'),
  personCreate: (name, ids) => invoke('person:create', name, ids),
  personRename: (id, name) => invoke('person:rename', id, name),
  personDelete: (id) => invoke('person:delete', id),
  personToggleHidden: (id) => invoke('person:toggleHidden', id),
  personBatchHide: (ids) => invoke('person:batchHide', ids),
  personMerge: (ids, newName) => invoke('person:merge', ids, newName),
  personAddPhotos: (id, ids) => invoke('person:addPhotos', id, ids),
  personRemovePhotos: (id, ids) => invoke('person:removePhotos', id, ids),
  personSetCover: (id, mediaId) => invoke('person:setCover', id, mediaId),

  // tags
  tagList: () => invoke('tag:list'),
  tagCreate: (name) => invoke('tag:create', name),
  tagRename: (id, name) => invoke('tag:rename', id, name),
  tagDelete: (id) => invoke('tag:delete', id),
  tagSetCover: (id, mediaId) => invoke('tag:setCover', id, mediaId),
  tagAddPhotos: (tagId, ids) => invoke('tag:addPhotos', tagId, ids),
  toggleTag: (id, tagId) => invoke('media:toggleTag', id, tagId),

  // settings
  themeGet: () => invoke('theme:get'),
  onThemeChanged: (cb) => ipcRenderer.on('theme:changed', (e, info) => cb(info)),
  settingsGet: () => invoke('settings:get'),
  settingsSet: (patch) => invoke('settings:set', patch),
  statsGet: () => invoke('stats:get'),
  revealData: () => invoke('app:revealData'),

  // helpers
  thumbUrl: (id) => `papp://thumb/${id}`,
  fileUrl: (p) => 'papp://file/' + encodeURIComponent(Buffer.from(p, 'utf8').toString('base64url')),
  previewUrl: (id) => `papp://preview/${id}.jpg`,
  previewEnsure: (id) => invoke('preview:ensure', id),
  geoPlaces: () => invoke('geo:places'),
  geoFootprint: () => invoke('geo:footprint'),
  geoResolve: (lat, lon) => invoke('geo:resolve', lat, lon),
  geoSetCityCover: (cityKey, mediaId) => invoke('geo:setCityCover', cityKey, mediaId),
  geoCities: () => invoke('geo:cities'),
  sceneCovers: () => invoke('scene:covers'),
  sceneSetCover: (sceneLabel, mediaId) => invoke('scene:setCover', sceneLabel, mediaId),

  // AI
  aiBaseUrl: () => invoke('ai:baseUrl'),
  aiStatus: () => invoke('ai:status'),
  modelsStatus: () => invoke('models:status'),
  importModelPack: (type) => invoke('models:importDialog', type),
  aiBusy: () => invoke('ai:busy'),
  aiSubmit: (results, opts) => invoke('ai:submit', results, opts),
  aiLiveRefresh: (opts) => invoke('ai:liveRefresh', opts),
  aiDoneIds: (mode) => invoke('ai:doneIds', mode),
  aiSaveScenes: (results) => invoke('ai:saveScenes', results),
  aiSetBusy: (v) => send('ai:setBusy', v),
  aiSyncRunning: (st) => send('ai:runningState', st),
  aiReleaseGpu: (mode) => invoke('ai:releaseGpu', mode),
  aiReset: () => invoke('ai:reset'),
  aiClearFaces: () => invoke('ai:clearFaces'),
  aiClearFacesForIds: (ids) => invoke('ai:clearFacesForIds', ids),
  aiClearScenes: () => invoke('ai:clearScenes'),
  aiClearScenesForIds: (ids, opts) => invoke('ai:clearScenesForIds', ids, opts),

  // 本地人脸识别三模型（det/rec/genderage，支持 GPU 批量流水线）
  faceAnalyze: (mediaId, threshold) => invoke('face:analyze', mediaId, threshold),
  faceAnalyzeBatch: (mediaIds, threshold) => invoke('face:analyzeBatch', mediaIds, threshold),
  faceForPhoto: (mediaId) => invoke('face:forPhoto', mediaId),
  faceStatus: () => invoke('face:status'),

  // 本地场景分类（Chinese-CLIP ViT-H/14，支持 GPU 批量流水线）
  sceneAnalyze: (mediaId) => invoke('scene:analyze', mediaId),
  sceneAnalyzeBatch: (mediaIds) => invoke('scene:analyzeBatch', mediaIds),
  sceneStatus: () => invoke('scene:status'),
  aiPerfMode: () => invoke('ai:perfMode'),
  aiBatchProfile: () => invoke('ai:batchProfile'),

  // 跨模态向量检索与自然语言智能搜索
  vectorStatus: () => invoke('vector:status'),
  vectorImage: (mediaId) => invoke('vector:image', mediaId),
  vectorSearch: (query, limit) => invoke('vector:search', query, limit),
  vectorClear: () => invoke('vector:clear'),
  searchQuery: (query, opts) => invoke('search:query', query, opts),

  // 网页模式（仅桌面客户端可配置与生成/重置一次性二次验证二维码）
  webStatus: () => invoke('web:status'),
  webSetEnabled: (enabled) => invoke('web:setEnabled', enabled),
  webSetPort: (port) => invoke('web:setPort', port),
  webSetHttpsPort: (port) => invoke('web:setHttpsPort', port),
  webSetAllowPublic: (allow) => invoke('web:setAllowPublic', allow),
  webSetCredentials: (payload) => invoke('web:setCredentials', payload),
  webSetup2fa: () => invoke('web:setup2fa'),
  webReset2fa: () => invoke('web:reset2fa'),
  webDisable2fa: () => invoke('web:disable2fa'),
  webSetWhitelist: (list) => invoke('web:setWhitelist', list),
  webClearTrustedDevices: () => invoke('web:clearTrustedDevices'),

  // 系统托盘右键菜单双向同步（仅桌面客户端）
  onTraySettingsSync: (cb) => ipcRenderer.on('tray:settingsSync', (e, patch) => cb(patch)),
  onTrayWebSync: (cb) => ipcRenderer.on('tray:webSync', (e, info) => cb(info)),
  onTrayToggleAi: (cb) => ipcRenderer.on('tray:toggleAi', (e, info) => cb(info))
});
