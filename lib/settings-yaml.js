'use strict';
/**
 * 零外部依赖 settings.yml 读写模块：
 *  - 将界面「设置」中的所有用户配置以清晰、带中文注释的 YAML 格式持久化到 userData/settings.yml；
 *  - 启动时优先加载 settings.yml 覆盖配置，修改 yml 后重启与界面修改效果完全一致；
 *  - 界面中修改设置时实时生效（无需重启），同时自动同步写回 settings.yml。
 */
const fs = require('fs');

function stripInlineComment(line) {
  let inSingle = false, inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && inDouble) { i++; continue; }
    if (ch === "'" && !inDouble) {
      if (inSingle && line[i + 1] === "'") { i++; continue; }
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
    if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) return line.slice(0, i);
    }
  }
  return line;
}

function parseScalar(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return JSON.parse(s); } catch (e) { return s.slice(1, -1); }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  const low = s.toLowerCase();
  if (low === 'null' || low === '~') return null;
  if (low === 'true') return true;
  if (low === 'false') return false;
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let cur = '', inS = false, inD = false;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === '\\' && inD) { cur += ch + (inner[++i] || ''); continue; }
      if (ch === "'" && !inD) inS = !inS;
      else if (ch === '"' && !inS) inD = !inD;
      if (ch === ',' && !inS && !inD) {
        items.push(parseScalar(cur));
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) items.push(parseScalar(cur));
    return items;
  }
  return s;
}

/** 轻量标准 YAML 解析器（支持两级嵌套对象、块级/行内数组、注释与引号转义）。 */
function parseSimpleYaml(text) {
  const out = {};
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  let curSection = null;
  let curListTarget = null;

  for (const rawLine of lines) {
    const cleaned = stripInlineComment(rawLine).replace(/\s+$/, '');
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    const trimmed = cleaned.trim();

    // 块级数组元素：- value
    if (trimmed.startsWith('- ') || trimmed === '-') {
      if (curListTarget) {
        const val = trimmed === '-' ? '' : parseScalar(trimmed.slice(2));
        curListTarget.push(val);
      }
      continue;
    }

    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    const rest = trimmed.slice(colonIdx + 1).trim();

    if (indent === 0) {
      curListTarget = null;
      if (!rest) {
        out[key] = {};
        curSection = key;
      } else {
        out[key] = parseScalar(rest);
        curSection = null;
      }
    } else if (curSection && out[curSection] && typeof out[curSection] === 'object' && !Array.isArray(out[curSection])) {
      if (!rest) {
        out[curSection][key] = [];
        curListTarget = out[curSection][key];
      } else {
        out[curSection][key] = parseScalar(rest);
        curListTarget = null;
      }
    }
  }
  return out;
}

function fmtYamlStr(v) {
  if (v === null || v === undefined) return 'null';
  const s = String(v);
  if (!s) return '""';
  if (/^[a-zA-Z0-9_./:*@-]+$/.test(s) && !/^(?:true|false|null|yes|no|~|[+-]?\d+(?:\.\d+)?)$/i.test(s)) {
    return s;
  }
  return JSON.stringify(s);
}

function clampNum(v, min, max, fallback, isInt = false) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  const c = Math.min(max, Math.max(min, n));
  return isInt ? Math.round(c) : Number(c.toFixed(4));
}

function serializeSettingsYaml(settings = {}, defaultWhitelist = ['127.0.0.1']) {
  const s = settings || {};
  const wl = (Array.isArray(s.webWhitelist) && s.webWhitelist.length)
    ? s.webWhitelist
    : (Array.isArray(defaultWhitelist) && defaultWhitelist.length ? defaultWhitelist : ['127.0.0.1']);
  const wlLines = wl.map(item => `    - ${fmtYamlStr(item)}`).join('\n');

  const theme = ['light', 'dark', 'system'].includes(s.theme) ? s.theme : 'light';
  const view = ['timeline', 'grid', 'mosaic'].includes(s.view) ? s.view : 'timeline';
  const defaultDensity = clampNum(s.defaultDensity ?? s.density ?? 3, 1, 5, 3, true);
  const perfMode = ['performance', 'balanced', 'powersave'].includes(s.perfMode) ? s.perfMode : 'performance';
  const mapProvider = ['tencent', 'amap', 'baidu'].includes(s.mapProvider) ? s.mapProvider : 'tencent';
  const mapStyle = ['normal', 'satellite', 'bus'].includes(s.mapStyle) ? s.mapStyle : 'satellite';
  const faceConfidence = clampNum(s.faceConfidence, 0.5, 0.99, 0.55, false);
  const faceMinPhotos = clampNum(s.faceMinPhotos, 2, 100, 5, true);
  const faceSimilarity = clampNum(s.faceSimilarity, 0.1, 1, 0.5, false);
  const slideshowInterval = clampNum(s.slideshowInterval, 1, 30, 3, true);
  const videoVolume = clampNum(s.videoVolume ?? 1, 0, 1, 1, false);
  const webPort = clampNum(s.webPort, 1024, 65535, 27182, true);
  const webHttpsPort = clampNum(s.webHttpsPort, 1024, 65535, 27183, true);

  return [
    '# 相册配置文件（修改保存后重启应用生效；在软件界面修改会实时生效并自动同步到此文件）',
    '',
    '# 启动',
    'startup:',
    `  autoLaunch: ${Boolean(s.autoLaunch)}             # 开机自启动`,
    `  startMinimized: ${Boolean(s.startMinimized)}         # 启动最小化到系统托盘`,
    '',
    '# 网页模式',
    'web:',
    `  enabled: ${Boolean(s.webEnabled)}                # 开启网页模式`,
    `  port: ${webPort}                    # HTTP 服务端口（1024-65535）`,
    `  httpsPort: ${webHttpsPort}               # HTTPS 服务端口（1024-65535）`,
    `  allowPublic: ${Boolean(s.webAllowPublic)}            # 允许公网访问`,
    '  whitelist:                    # 访问白名单（IP / IPv4 网段 / 域名）',
    wlLines,
    '',
    '# 显示',
    'display:',
    `  theme: ${fmtYamlStr(theme)}                  # 外观主题：light / dark / system`,
    `  view: ${fmtYamlStr(view)}                # 默认视图：timeline / grid`,
    `  defaultDensity: ${defaultDensity}             # 视图大小：1（最大）~ 5（最小）`,
    `  showHidden: ${Boolean(s.showHidden)}             # 显示隐藏的人物`,
    '',
    '# 性能模式',
    'performance:',
    `  perfMode: ${fmtYamlStr(perfMode)}         # CPU 限制：performance / balanced / powersave`,
    '',
    '# 搜索',
    'search:',
    `  aiSearch: ${s.aiSearch !== false}                # AI 智能搜索`,
    '',
    '# 在线地图',
    'map:',
    `  provider: ${fmtYamlStr(mapProvider)}             # 服务商：tencent / amap / baidu`,
    `  style: ${fmtYamlStr(mapStyle)}              # 默认样式：normal / satellite / bus`,
    `  tmapKey: ${fmtYamlStr(s.tmapKey || '')}                   # 腾讯地图 Key`,
    `  amapKey: ${fmtYamlStr(s.amapKey || '')}                   # 高德地图 Key`,
    `  baiduKey: ${fmtYamlStr(s.baiduKey || '')}                  # 百度地图 AK`,
    '',
    '# 人脸识别高级设置',
    'face:',
    `  confidence: ${faceConfidence}              # 识别人脸的置信度阈值（0.5-0.99）`,
    `  minPhotos: ${faceMinPhotos}                  # 生成人物的最少照片数（2-100）`,
    `  similarity: ${faceSimilarity}               # 生成人物的相似度差异阈值（0.1-1）`,
    '',
    '# 播放',
    'playback:',
    `  videoAutoplay: ${s.videoAutoplay !== false}           # 视频自动播放`,
    `  videoVolume: ${videoVolume}               # 全局视频音量（0-1）`,
    `  videoMuted: ${Boolean(s.videoMuted)}              # 全局视频静音状态`,
    `  slideshowInterval: ${slideshowInterval}          # 幻灯片播放间隔（秒，1-30）`,
    '',
    '# 媒体库',
    'library:',
    `  primaryLibId: ${fmtYamlStr(s.primaryLibId || null)}            # 主文件夹 ID`,
    `  backupLibId: ${fmtYamlStr(s.backupLibId || null)}             # 上传文件夹 ID`,
    ''
  ].join('\r\n');
}

/** 将解析后的 YAML 对象转换为合法的 settings 补丁对象（兼容嵌套键与顶层扁平键）。 */
function yamlToSettingsPatch(parsed) {
  if (!parsed || typeof parsed !== 'object') return {};
  const patch = {};
  const pick = (sec, key, flatKey) => {
    if (parsed[sec] && typeof parsed[sec] === 'object' && Object.prototype.hasOwnProperty.call(parsed[sec], key)) {
      return parsed[sec][key];
    }
    if (flatKey && Object.prototype.hasOwnProperty.call(parsed, flatKey)) {
      return parsed[flatKey];
    }
    return undefined;
  };
  const toBool = v => (typeof v === 'boolean' ? v : (v === 'true' ? true : (v === 'false' ? false : undefined)));

  const autoLaunch = toBool(pick('startup', 'autoLaunch', 'autoLaunch'));
  if (autoLaunch !== undefined) patch.autoLaunch = autoLaunch;
  const startMinimized = toBool(pick('startup', 'startMinimized', 'startMinimized'));
  if (startMinimized !== undefined) patch.startMinimized = startMinimized;

  const webEnabled = toBool(pick('web', 'enabled', 'webEnabled'));
  if (webEnabled !== undefined) patch.webEnabled = webEnabled;
  const webPortRaw = pick('web', 'port', 'webPort');
  if (webPortRaw !== undefined && webPortRaw !== null && webPortRaw !== '') {
    const p = Math.floor(Number(webPortRaw));
    if (Number.isInteger(p) && p >= 1024 && p <= 65535) patch.webPort = p;
  }
  const webHttpsPortRaw = pick('web', 'httpsPort', 'webHttpsPort');
  if (webHttpsPortRaw !== undefined && webHttpsPortRaw !== null && webHttpsPortRaw !== '') {
    const hp = Math.floor(Number(webHttpsPortRaw));
    if (Number.isInteger(hp) && hp >= 1024 && hp <= 65535) patch.webHttpsPort = hp;
  }
  const webAllowPublic = toBool(pick('web', 'allowPublic', 'webAllowPublic'));
  if (webAllowPublic !== undefined) patch.webAllowPublic = webAllowPublic;
  const webWlRaw = pick('web', 'whitelist', 'webWhitelist');
  if (Array.isArray(webWlRaw)) {
    const list = [...new Set(webWlRaw.map(x => String(x == null ? '' : x).trim()).filter(Boolean))];
    if (list.length) patch.webWhitelist = list;
  }

  const theme = pick('display', 'theme', 'theme');
  if (typeof theme === 'string' && ['light', 'dark', 'system'].includes(theme.trim())) patch.theme = theme.trim();
  const view = pick('display', 'view', 'view');
  if (typeof view === 'string' && ['timeline', 'grid', 'mosaic'].includes(view.trim())) patch.view = view.trim();
  const defDens = pick('display', 'defaultDensity', 'defaultDensity');
  if (defDens !== undefined && defDens !== null && defDens !== '') {
    const d = Math.round(Number(defDens));
    if (Number.isInteger(d) && d >= 1 && d <= 5) patch.defaultDensity = d;
  }
  const showHidden = toBool(pick('display', 'showHidden', 'showHidden'));
  if (showHidden !== undefined) patch.showHidden = showHidden;

  const perfMode = pick('performance', 'perfMode', 'perfMode');
  if (typeof perfMode === 'string' && ['performance', 'balanced', 'powersave'].includes(perfMode.trim())) patch.perfMode = perfMode.trim();

  const aiSearch = toBool(pick('search', 'aiSearch', 'aiSearch'));
  if (aiSearch !== undefined) patch.aiSearch = aiSearch;

  const mapProvider = pick('map', 'provider', 'mapProvider');
  if (typeof mapProvider === 'string' && ['tencent', 'amap', 'baidu'].includes(mapProvider.trim())) patch.mapProvider = mapProvider.trim();
  const mapStyle = pick('map', 'style', 'mapStyle');
  if (typeof mapStyle === 'string' && ['normal', 'satellite', 'bus'].includes(mapStyle.trim())) patch.mapStyle = mapStyle.trim();
  for (const k of ['tmapKey', 'amapKey', 'baiduKey']) {
    const v = pick('map', k, k);
    if (typeof v === 'string') patch[k] = v.trim();
    else if (v === null) patch[k] = '';
  }

  const fc = pick('face', 'confidence', 'faceConfidence');
  if (fc !== undefined && fc !== null && fc !== '' && Number.isFinite(Number(fc))) {
    patch.faceConfidence = clampNum(fc, 0.5, 0.99, 0.55, false);
  }
  const fmp = pick('face', 'minPhotos', 'faceMinPhotos');
  if (fmp !== undefined && fmp !== null && fmp !== '' && Number.isFinite(Number(fmp))) {
    patch.faceMinPhotos = clampNum(fmp, 2, 100, 5, true);
  }
  const fsSim = pick('face', 'similarity', 'faceSimilarity');
  if (fsSim !== undefined && fsSim !== null && fsSim !== '' && Number.isFinite(Number(fsSim))) {
    patch.faceSimilarity = clampNum(fsSim, 0.1, 1, 0.5, false);
  }

  const videoAutoplay = toBool(pick('playback', 'videoAutoplay', 'videoAutoplay'));
  if (videoAutoplay !== undefined) patch.videoAutoplay = videoAutoplay;
  const videoVol = pick('playback', 'videoVolume', 'videoVolume');
  if (videoVol !== undefined && videoVol !== null && videoVol !== '' && Number.isFinite(Number(videoVol))) {
    patch.videoVolume = clampNum(videoVol, 0, 1, 1, false);
  }
  const videoMuted = toBool(pick('playback', 'videoMuted', 'videoMuted'));
  if (videoMuted !== undefined) patch.videoMuted = videoMuted;
  const slideInt = pick('playback', 'slideshowInterval', 'slideshowInterval');
  if (slideInt !== undefined && slideInt !== null && slideInt !== '' && Number.isFinite(Number(slideInt))) {
    patch.slideshowInterval = clampNum(slideInt, 1, 30, 3, true);
  }

  const primaryLibId = pick('library', 'primaryLibId', 'primaryLibId');
  if (primaryLibId === null || typeof primaryLibId === 'string') patch.primaryLibId = primaryLibId || null;
  const backupLibId = pick('library', 'backupLibId', 'backupLibId');
  if (backupLibId === null || typeof backupLibId === 'string') patch.backupLibId = backupLibId || null;

  return patch;
}

function readSettingsYamlSync(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const text = fs.readFileSync(filePath, 'utf8');
    return yamlToSettingsPatch(parseSimpleYaml(text));
  } catch (e) {
    console.error('[settings-yaml] 读取失败:', e && e.message);
    return null;
  }
}

function writeSettingsYamlSync(filePath, settings, defaultWhitelist) {
  const content = serializeSettingsYaml(settings, defaultWhitelist);
  const tmp = filePath + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
  return content;
}

module.exports = {
  parseSimpleYaml,
  serializeSettingsYaml,
  yamlToSettingsPatch,
  readSettingsYamlSync,
  writeSettingsYamlSync
};
