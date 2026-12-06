// ==UserScript==
// @name         IG 批量下载助手 (IG Mass Downloader)
// @namespace    https://github.com/virtualobserver/ig-mass-downloader
// @version      1.1.0
// @description  纯净零遥测的 Instagram 批量下载脚本：支持全部帖子/Reels/被标记/收藏夹/快拍/精选集/高清头像、联合创作智能命名与自适应图文 Markdown/JSON 归档
// @author       virtualobserver
// @license      MIT
// @homepageURL  https://github.com/virtualobserver/ig-mass-downloader
// @supportURL   https://github.com/virtualobserver/ig-mass-downloader/issues
// @downloadURL  https://raw.githubusercontent.com/virtualobserver/ig-mass-downloader/main/dist/ig-mass-downloader.user.js
// @updateURL    https://raw.githubusercontent.com/virtualobserver/ig-mass-downloader/main/dist/ig-mass-downloader.user.js
// @match        https://www.instagram.com/*
// @match        https://instagram.com/*
// @run-at       document-start
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      instagram.com
// @connect      www.instagram.com
// @connect      i.instagram.com
// @connect      cdninstagram.com
// @connect      fbcdn.net
// ==/UserScript==
(function () {

  'use strict';

  /** 油猴持久化存储前缀 */
  const GM_KEY_PREFIX = 'igmd_gm_';

  /** 允许跨域代理解析与下载的 Instagram / Meta 官方域名后缀 */
  const ALLOWED_MEDIA_HOST_SUFFIXES = ['cdninstagram.com', 'fbcdn.net', 'instagram.com'];

  /** 校验 URL 是否属于允许的官方 CDN */
  function isAllowedMediaUrl(rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (u.protocol !== 'https:') {
        return false;
      }
      const host = u.hostname.toLowerCase();
      return ALLOWED_MEDIA_HOST_SUFFIXES.some((s) => host === s || host.endsWith('.' + s));
    } catch {
      return false;
    }
  }

  /** 将 ArrayBuffer 编码为 Base64 字符串 */
  function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, i + chunkSize);
      binary += String.fromCharCode(...slice);
    }
    return btoa(binary);
  }

  /** 读取 GM 本地存储（异常时安全回退 localStorage） */
  function gmRead(key, fallback) {
    const fullKey = GM_KEY_PREFIX + key;
    try {
      if (typeof GM_getValue === 'function') {
        return GM_getValue(fullKey, fallback);
      }
    } catch {
      // 忽略 GM 读取异常并回退 localStorage
    }
    try {
      const raw = localStorage.getItem(fullKey);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  /** 写入 GM 本地存储（异常时安全回退 localStorage） */
  function gmWrite(key, value) {
    const fullKey = GM_KEY_PREFIX + key;
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(fullKey, value);
        return;
      }
    } catch {
      // 忽略 GM 写入异常并回退 localStorage
    }
    try {
      localStorage.setItem(fullKey, JSON.stringify(value));
    } catch {
      // 忽略存储空间受限异常
    }
  }

  /** 删除 GM 本地存储键 */
  function gmRemove(key) {
    const fullKey = GM_KEY_PREFIX + key;
    try {
      if (typeof GM_deleteValue === 'function') {
        GM_deleteValue(fullKey);
      }
    } catch {
      // 忽略删除异常
    }
    try {
      localStorage.removeItem(fullKey);
    } catch {
      // 忽略删除异常
    }
  }

  /** 内存缓存实时嗅探到的会话请求头与 GraphQL doc_id 映射 */
  const capturedHeaders = Object.assign({}, gmRead('igmd_captured_headers', {}));
  const capturedDocIds = Object.assign({}, (gmRead('igmd_captured_query_hashes', {}) || {}).docIds || {});
  const CAPTURE_HEADER_KEYS = ['x-ig-app-id', 'x-ig-www-claim', 'x-asbd-id', 'x-csrftoken', 'x-instagram-ajax', 'x-fb-lsd'];

  /** 保存从页面同源请求头嗅探到的关键鉴权字段 */
  function recordHeader(name, value) {
    if (!name || !value) {
      return;
    }
    const lower = String(name).toLowerCase();
    if (!CAPTURE_HEADER_KEYS.includes(lower)) {
      return;
    }
    if (capturedHeaders[lower] !== String(value)) {
      capturedHeaders[lower] = String(value);
      gmWrite('igmd_captured_headers', capturedHeaders);
    }
  }

  /** 从同源 GraphQL 表单请求体嗅探友好的 query 名称与动态 doc_id */
  function inspectGraphqlPayload(rawUrl, body) {
    try {
      if (!rawUrl || (!String(rawUrl).includes('/graphql') && !String(rawUrl).includes('/api/graphql'))) {
        return;
      }
      let text = '';
      if (typeof body === 'string') {
        text = body;
      } else if (body instanceof URLSearchParams) {
        text = body.toString();
      } else if (typeof FormData !== 'undefined' && body instanceof FormData) {
        const friendly = body.get('fb_api_req_friendly_name');
        const docId = body.get('doc_id');
        if (friendly && docId && capturedDocIds[String(friendly)] !== String(docId)) {
          capturedDocIds[String(friendly)] = String(docId);
          gmWrite('igmd_captured_query_hashes', { docIds: capturedDocIds });
        }
        return;
      }
      if (!text) {
        return;
      }
      const params = new URLSearchParams(text);
      const friendly = params.get('fb_api_req_friendly_name');
      const docId = params.get('doc_id');
      const fbDtsg = params.get('fb_dtsg');
      const lsd = params.get('lsd');
      let headerDirty = false;
      if (fbDtsg && capturedHeaders['x-fb-dtsg-cache'] !== fbDtsg) {
        capturedHeaders['x-fb-dtsg-cache'] = fbDtsg;
        headerDirty = true;
      }
      if (lsd && capturedHeaders['x-fb-lsd'] !== lsd) {
        capturedHeaders['x-fb-lsd'] = lsd;
        headerDirty = true;
      }
      if (headerDirty) {
        gmWrite('igmd_captured_headers', capturedHeaders);
      }
      if (friendly && docId && capturedDocIds[friendly] !== String(docId)) {
        capturedDocIds[friendly] = String(docId);
        gmWrite('igmd_captured_query_hashes', { docIds: capturedDocIds });
      }
    } catch {
      // 嗅探器异常绝不影响宿主页面正常网络请求
    }
  }

  /** 安装在 document-start 阶段的只读网络嗅探器，实时捕获页面同源请求参数 */
  function installPageNetworkSniffer() {
    const pageWin = typeof unsafeWindow !== 'undefined' && unsafeWindow ? unsafeWindow : window;
    if (!pageWin || pageWin.__igmdSnifferInstalled) {
      return;
    }
    pageWin.__igmdSnifferInstalled = true;

    try {
      const origFetch = pageWin.fetch;
      if (typeof origFetch === 'function') {
        pageWin.fetch = function (input, init) {
          try {
            const reqUrl = typeof input === 'string' ? input : input?.url || '';
            const rawHeaders = init?.headers || (typeof Request !== 'undefined' && input instanceof Request ? input.headers : null);
            if (rawHeaders) {
              if (typeof rawHeaders.forEach === 'function') {
                rawHeaders.forEach((v, k) => recordHeader(k, v));
              } else if (Array.isArray(rawHeaders)) {
                for (const pair of rawHeaders) {
                  if (Array.isArray(pair) && pair.length >= 2) {
                    recordHeader(pair[0], pair[1]);
                  }
                }
              } else if (typeof rawHeaders === 'object') {
                for (const [k, v] of Object.entries(rawHeaders)) {
                  recordHeader(k, v);
                }
              }
            }
            if (init?.body) {
              inspectGraphqlPayload(reqUrl, init.body);
            }
          } catch {
            // 忽略嗅探异常
          }
          return origFetch.apply(this, arguments);
        };
      }
    } catch {
      // 忽略 fetch 包装异常
    }

    try {
      const XhrProto = pageWin.XMLHttpRequest?.prototype;
      if (XhrProto && typeof XhrProto.open === 'function') {
        const origOpen = XhrProto.open;
        const origSetHeader = XhrProto.setRequestHeader;
        const origSend = XhrProto.send;

        XhrProto.open = function (_method, url) {
          try {
            this.__igmdUrl = String(url || '');
          } catch {
            // 忽略记录异常
          }
          return origOpen.apply(this, arguments);
        };
        XhrProto.setRequestHeader = function (name, value) {
          recordHeader(name, value);
          return origSetHeader.apply(this, arguments);
        };
        XhrProto.send = function (body) {
          try {
            if (body) {
              inspectGraphqlPayload(this.__igmdUrl || '', body);
            }
          } catch {
            // 忽略发送阶段嗅探异常
          }
          return origSend.apply(this, arguments);
        };
      }
    } catch {
      // 忽略 XHR 包装异常
    }
  }

  /** 通过 GM_xmlhttpRequest 跨域拉取官方 CDN 媒体二进制数据 */
  function gmFetchArrayBuffer(url) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        reject(new Error('当前油猴环境未启用 GM_xmlhttpRequest 权限'));
        return;
      }
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        responseType: 'arraybuffer',
        anonymous: true,
        onload(resp) {
          if (resp.status >= 200 && resp.status < 300 && resp.response) {
            resolve(resp.response);
          } else {
            reject(new Error('媒体下载失败（HTTP ' + resp.status + '）'));
          }
        },
        onerror() {
          reject(new Error('GM_xmlhttpRequest 网络请求失败'));
        },
        ontimeout() {
          reject(new Error('GM_xmlhttpRequest 下载超时'));
        }
      });
    });
  }

  /** 使用 Blob 触发浏览器下载（作为 GM_download 受限时的保底手段） */
  function triggerTempBlobSave(blob, filename) {
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(blobUrl);
      a.remove();
    }, 60000);
  }

  /** 规范化相对保存路径 */
  function sanitizeSavePath(filename) {
    const parts = String(filename || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .split('/')
      .filter((s) => s && s !== '.' && s !== '..');
    return parts.join('/') || 'ig_media.bin';
  }

  const menuToggleListeners = [];

  /** 创建局部作用域的 chrome.* 兼容适配器，避免改动业务模块代码或污染全局 window.chrome */
  function createUserscriptChromeAdapter() {
    return {
      storage: {
        local: {
          async get(keys) {
            if (typeof keys === 'string') {
              return { [keys]: gmRead(keys, undefined) };
            }
            if (Array.isArray(keys)) {
              const res = {};
              for (const k of keys) {
                res[k] = gmRead(k, undefined);
              }
              return res;
            }
            return {};
          },
          async set(obj) {
            if (obj && typeof obj === 'object') {
              for (const [k, v] of Object.entries(obj)) {
                gmWrite(k, v);
              }
            }
          },
          async remove(keys) {
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) {
              gmRemove(k);
            }
          }
        }
      },
      runtime: {
        onMessage: {
          addListener(fn) {
            if (typeof fn !== 'function') {
              return;
            }
            menuToggleListeners.push(fn);
            if (typeof GM_registerMenuCommand === 'function') {
              GM_registerMenuCommand('打开 / 收起 IG 下载面板', () => {
                fn({ action: 'toggle_panel' }, {}, () => {});
              });
            }
          }
        },
        async sendMessage(msg) {
          const action = msg?.action;
          const payload = msg?.payload || {};

          if (action === 'get_ig_headers') {
            return {
              ok: true,
              data: {
                headers: Object.assign({}, capturedHeaders),
                queryHashes: { docIds: Object.assign({}, capturedDocIds) }
              }
            };
          }

          if (action === 'fetch_media_base64') {
            if (!isAllowedMediaUrl(payload.url)) {
              return { ok: false, error: '拒绝访问非 Instagram 官方 CDN 域名' };
            }
            try {
              const buf = await gmFetchArrayBuffer(payload.url);
              return {
                ok: true,
                data: {
                  base64: arrayBufferToBase64(buf),
                  contentType: 'application/octet-stream'
                }
              };
            } catch (err) {
              return { ok: false, error: err?.message || '油猴跨域拉取失败' };
            }
          }

          if (action === 'download_file') {
            if (!isAllowedMediaUrl(payload.url)) {
              return { ok: false, error: '拒绝下载非 Instagram 官方 CDN 链接' };
            }
            const safePath = sanitizeSavePath(payload.filename);
            if (typeof GM_download === 'function') {
              const tryGmDownload = (name) =>
                new Promise((resolve, reject) => {
                  GM_download({
                    url: payload.url,
                    name,
                    saveAs: false,
                    onload: () => resolve({ ok: true, data: { name } }),
                    onerror: (e) => reject(new Error(e?.error || 'GM_download 失败'))
                  });
                });
              try {
                return await tryGmDownload(safePath);
              } catch {
                // 部分浏览器的 GM_download 不支持子文件夹斜杠，自动退化为下划线扁平文件名重试
                const flatName = safePath.replace(/\//g, '_');
                try {
                  return await tryGmDownload(flatName);
                } catch {
                  // 若 GM_download 仍失败则回退到 GM_xmlhttpRequest + Blob 下载
                }
              }
            }
            const buf = await gmFetchArrayBuffer(payload.url);
            triggerTempBlobSave(new Blob([buf]), safePath.replace(/\//g, '_'));
            return { ok: true, data: { fallbackBlob: true } };
          }

          // 油猴单脚本模式下页面直连接口已覆盖主要场景，其余扩展后台探测动作统一交回本地兜底链
          return { ok: false, error: '油猴模式下使用页面直连与 DOM 兜底' };
        }
      }
    };
  }

  /** 将内联样式文本注入宿主页面 */
  function injectUserscriptCss(cssText) {
    if (typeof GM_addStyle === 'function') {
      GM_addStyle(cssText);
      return;
    }
    const style = document.createElement('style');
    style.textContent = cssText;
    (document.head || document.documentElement).appendChild(style);
  }

  installPageNetworkSniffer();

  /** 局部作用域运行时适配器与内联模块表 */
  const chrome = createUserscriptChromeAdapter();
  const __mods = Object.create(null);

  __mods["src/lib/constants.js"] = (function () {
/**
 * 扩展全局常量、默认配置与命名模板变量元数据。
 */

/** Instagram 网页端公开通用 App ID */
const DEFAULT_IG_APP_ID = '936619743392459';

/** 存储键名常量（仅写入本地 chrome.storage.local） */
const STORAGE_KEYS = {
  SETTINGS: 'igmd_settings',
  HEADERS: 'igmd_captured_headers',
  QUERY_HASHES: 'igmd_captured_query_hashes',
  FAB_POS: 'igmd_fab_position'
};

/** 扩展默认用户配置 */
const DEFAULT_SETTINGS = {
  /** 下载落盘方式：'zip' 打包压缩下载，'direct' 调用浏览器逐个直下 */
  downloadMode: 'zip',
  /** 单文件命名模板（不含扩展名） */
  fileTemplate: '{username}/{date}_{shortcode}_{index}',
  /** ZIP 压缩包命名模板（不含 .zip 后缀） */
  archiveTemplate: 'IGMass_{username}_{type}_{date}',
  /** 下载视频时是否同时保存封面缩略图 */
  downloadVideoThumb: false,
  /** 翻页接口请求间隔（毫秒），用于防止触发限流 */
  requestDelayMs: 1200,
  /** 点击帖子内快捷下载按钮时，若为轮播帖是否下载全部媒体 */
  carouselDownloadAll: true,
  /** 是否在帖子卡片和快拍顶部显示快捷下载按钮 */
  showQuickButtons: true,
  /** 是否在下载媒体时同时导出帖子文案与元数据 */
  exportPostContent: false,
  /** 帖子内容导出格式：'md' | 'json' | 'both' */
  exportContentFormat: 'md',
  /** Markdown 导出图片基准显示宽度（像素）；0 表示保留原始 Markdown ![]() 语法 */
  markdownImageWidth: 360
};

/** 供设置弹窗快捷插入的命名模板变量列表 */
const TEMPLATE_VARIABLES = [
  { key: 'username', label: '用户名', token: '{username}' },
  { key: 'author', label: '主创作者', token: '{author}' },
  { key: 'collab', label: '联合创作', token: '{collab}' },
  { key: 'date', label: '发布日期', token: '{date}' },
  { key: 'datetime', label: '发布时间', token: '{datetime}' },
  { key: 'shortcode', label: '短码', token: '{shortcode}' },
  { key: 'id', label: '媒体ID', token: '{id}' },
  { key: 'index', label: '轮播序号', token: '{index}' },
  { key: 'type', label: '页面类型', token: '{type}' },
  { key: 'collection', label: '收藏夹名', token: '{collection}' }
];

/** 模板预览使用的示例数据 */
const PREVIEW_SAMPLE_ITEM = {
  username: 'instagram',
  shortcode: 'C8xExample1',
  id: '3391234567890123456',
  takenAt: 1733500800,
  index: 1,
  pageType: 'posts',
  collectionName: 'MySaved',
  ext: 'jpg'
};
    return { DEFAULT_IG_APP_ID, STORAGE_KEYS, DEFAULT_SETTINGS, TEMPLATE_VARIABLES, PREVIEW_SAMPLE_ITEM };
  })();

  __mods["src/lib/shortcode.js"] = (function () {
/**
 * Instagram 短码（Shortcode）与 64 位媒体主键（Media PK）双向转换工具。
 * 使用 BigInt 保证 64 位无符号整数精度不丢失。
 */

const IG_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const BASE = 64n;

/** 字符到 64 进制数值的快速查找表 */
const CHAR_INDEX_MAP = new Map();
for (let i = 0; i < IG_ALPHABET.length; i++) {
  CHAR_INDEX_MAP.set(IG_ALPHABET[i], BigInt(i));
}

/**
 * 将 Instagram 帖子短码转换为十进制媒体 PK 字符串。
 * 注意：Instagram 部分特殊或私人帖子的短码可能超过 11 位，通常前 11 位对应 64 位 PK。
 *
 * @param {string} shortcode - 帖子短码（例如 "C8xAbCd1234"）
 * @returns {string|null} 十进制数字字符串格式的 Media PK；非法输入返回 null
 */
function shortcodeToMediaId(shortcode) {
  if (typeof shortcode !== 'string') {
    return null;
  }
  const trimmed = shortcode.trim();
  if (!trimmed) {
    return null;
  }

  // 若带有超长后缀（部分私有媒体链接），截取标准 11 位主体编码
  const code = trimmed.length > 11 ? trimmed.slice(0, 11) : trimmed;

  let mediaId = 0n;
  for (let i = 0; i < code.length; i++) {
    const val = CHAR_INDEX_MAP.get(code[i]);
    if (val === undefined) {
      return null;
    }
    mediaId = mediaId * BASE + val;
  }
  return mediaId.toString(10);
}

/**
 * 将十进制媒体 PK（或纯数字部分）编码回 Instagram 短码。
 * 若传入形如 "3391234567890123456_12345" 的组合 ID，会自动提取下划线前的媒体 PK。
 *
 * @param {string|number|bigint} mediaId - 媒体 PK
 * @returns {string|null} 对应的 Instagram 短码；非法输入返回 null
 */
function mediaIdToShortcode(mediaId) {
  if (mediaId === null || mediaId === undefined) {
    return null;
  }
  const raw = String(mediaId).trim().split('_')[0];
  if (!/^\d+$/.test(raw)) {
    return null;
  }

  let num = BigInt(raw);
  if (num === 0n) {
    return IG_ALPHABET[0];
  }

  let result = '';
  while (num > 0n) {
    const rem = Number(num % BASE);
    result = IG_ALPHABET[rem] + result;
    num = num / BASE;
  }
  return result;
}
    return { shortcodeToMediaId, mediaIdToShortcode };
  })();

  __mods["src/lib/route.js"] = (function () {
/**
 * Instagram 页面 URL 路由解析器。
 * 同时兼容传统路径（/p/{code}/）与新版带用户名路径（/{username}/p/{code}/）。
 */

/** Instagram 系统保留的一级路径名集合，不应被当作用户名 */
const RESERVED_ROOT_SEGMENTS = new Set([
  'explore',
  'reels',
  'reel',
  'p',
  'tv',
  'stories',
  'direct',
  'accounts',
  'developer',
  'about',
  'legal',
  'session',
  'challenge',
  'oauth',
  'api',
  'graphql',
  'static',
  'privacy',
  'terms',
  'help',
  'lite',
  'nametag',
  'directory',
  'web',
  'your_activity',
  'notifications'
]);

/**
 * 规范化路径片段数组（去除首尾空段）。
 *
 * @param {string} pathname - URL pathname
 * @returns {string[]} 路径片段数组
 */
function splitSegments(pathname) {
  if (!pathname || typeof pathname !== 'string') {
    return [];
  }
  return pathname
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 从任意 Instagram 链接中提取帖子短码与媒体分类。
 *
 * @param {string} href - 相对路径或完整 URL
 * @returns {{ shortcode: string, kind: 'p'|'reel'|'tv', username: string|null }|null}
 */
function extractShortcodeFromHref(href) {
  if (!href || typeof href !== 'string') {
    return null;
  }
  let pathname = href;
  try {
    if (/^https?:\/\//i.test(href)) {
      const u = new URL(href);
      if (!u.hostname.endsWith('instagram.com')) {
        return null;
      }
      pathname = u.pathname;
    } else {
      // 去除可能附带的查询串或锚点
      pathname = href.split(/[?#]/)[0];
    }
  } catch {
    return null;
  }

  const segs = splitSegments(pathname);
  // 匹配 /p/{code}/、/reel/{code}/、/tv/{code}/
  if (segs.length >= 2 && (segs[0] === 'p' || segs[0] === 'reel' || segs[0] === 'tv')) {
    return {
      shortcode: segs[1],
      kind: segs[0],
      username: null
    };
  }
  // 匹配 /{username}/p/{code}/、/{username}/reel/{code}/、/{username}/tv/{code}/
  if (
    segs.length >= 3 &&
    !RESERVED_ROOT_SEGMENTS.has(segs[0].toLowerCase()) &&
    (segs[1] === 'p' || segs[1] === 'reel' || segs[1] === 'tv')
  ) {
    return {
      shortcode: segs[2],
      kind: segs[1],
      username: segs[0]
    };
  }
  return null;
}

/**
 * 解析当前 Instagram 页面路由，返回结构化上下文用于面板能力和接口路由判断。
 *
 * @param {string} pathname - location.pathname
 * @param {string} [search=''] - location.search
 * @returns {object} 路由描述对象
 */
function parseInstagramRoute(pathname, search = '') {
  const segs = splitSegments(pathname);

  if (segs.length === 0) {
    return {
      pageType: 'home',
      label: '首页动态流',
      username: null,
      supportsBatch: false,
      supportsSelect: false,
      supportsStories: true,
      supportsHighlights: false
    };
  }

  // 1. 快拍与精选集：/stories/highlights/{id}/ 或 /stories/{username}/{storyId?}
  if (segs[0] === 'stories') {
    if (segs[1] === 'highlights' && segs[2]) {
      return {
        pageType: 'highlight',
        label: '精选集 (Highlights)',
        highlightId: segs[2],
        username: null,
        supportsBatch: false,
        supportsSelect: false,
        supportsStories: false,
        supportsHighlights: true
      };
    }
    if (segs[1]) {
      return {
        pageType: 'stories',
        label: `@${segs[1]} 的快拍 (Stories)`,
        username: segs[1],
        storyId: segs[2] || null,
        supportsBatch: false,
        supportsSelect: false,
        supportsStories: true,
        supportsHighlights: true
      };
    }
  }

  // 2. 单帖 / 单个 Reel / IGTV（兼容旧版与新版 /{user}/p/{code}/）
  const postMatch = extractShortcodeFromHref(pathname);
  if (postMatch) {
    return {
      pageType: 'post',
      label: postMatch.kind === 'reel' ? '单个 Reel 视频' : '单个帖子',
      shortcode: postMatch.shortcode,
      kind: postMatch.kind,
      username: postMatch.username,
      supportsBatch: false,
      supportsSelect: false,
      supportsStories: Boolean(postMatch.username),
      supportsHighlights: Boolean(postMatch.username)
    };
  }

  // 3. 音频合集与 Reels 信息流：/reels/audio/{audioId}/ 或 /reels/
  if (segs[0] === 'reels') {
    if (segs[1] === 'audio' && segs[2]) {
      return {
        pageType: 'audio',
        label: '音频关联 Reels 合集',
        audioId: segs[2],
        username: null,
        supportsBatch: true,
        supportsSelect: true,
        supportsStories: false,
        supportsHighlights: false
      };
    }
    return {
      pageType: 'reels_feed',
      label: 'Reels 推荐流',
      username: null,
      supportsBatch: false,
      supportsSelect: false,
      supportsStories: false,
      supportsHighlights: false
    };
  }

  // 4. 发现页：/explore/...
  if (segs[0] === 'explore') {
    return {
      pageType: 'explore',
      label: '发现页 (Explore)',
      username: null,
      search,
      supportsBatch: false,
      supportsSelect: true,
      supportsStories: false,
      supportsHighlights: false
    };
  }

  // 5. 其他系统保留页不识别为用户主页
  if (RESERVED_ROOT_SEGMENTS.has(segs[0].toLowerCase())) {
    return {
      pageType: 'other',
      label: '其他页面',
      username: null,
      supportsBatch: false,
      supportsSelect: false,
      supportsStories: false,
      supportsHighlights: false
    };
  }

  // 6. 用户主页及其子标签页
  const username = segs[0];
  if (segs.length === 1) {
    return {
      pageType: 'profile_posts',
      label: `@${username} 的全部帖子`,
      username,
      supportsBatch: true,
      supportsSelect: true,
      supportsStories: true,
      supportsHighlights: true
    };
  }

  if (segs[1] === 'reels') {
    return {
      pageType: 'profile_reels',
      label: `@${username} 的 Reels`,
      username,
      supportsBatch: true,
      supportsSelect: true,
      supportsStories: true,
      supportsHighlights: true
    };
  }

  if (segs[1] === 'tagged') {
    return {
      pageType: 'profile_tagged',
      label: `@${username} 被标记的帖子`,
      username,
      supportsBatch: true,
      supportsSelect: true,
      supportsStories: true,
      supportsHighlights: true
    };
  }

  if (segs[1] === 'saved') {
    // /{username}/saved/{collectionSlug}/{collectionId}/
    if (segs.length >= 4 && /^\d+$/.test(segs[3])) {
      return {
        pageType: 'saved_collection',
        label: `收藏夹 (${decodeURIComponent(segs[2])})`,
        username,
        collectionSlug: decodeURIComponent(segs[2]),
        collectionId: segs[3],
        supportsBatch: true,
        supportsSelect: true,
        supportsStories: true,
        supportsHighlights: false
      };
    }
    return {
      pageType: 'saved_all',
      label: `@${username} 的全部收藏`,
      username,
      supportsBatch: true,
      supportsSelect: true,
      supportsStories: true,
      supportsHighlights: false
    };
  }

  return {
    pageType: 'profile_posts',
    label: `@${username} 的主页`,
    username,
    supportsBatch: true,
    supportsSelect: true,
    supportsStories: true,
    supportsHighlights: true
  };
}
    return { extractShortcodeFromHref, parseInstagramRoute };
  })();

  __mods["src/lib/filename.js"] = (function () {
/**
 * 文件路径模板渲染、Windows 安全路径清洗、255 字符截断与重名去重工具。
 */

/** Windows 下路径片段的非法字符正则与保留设备名 */
const INVALID_SEGMENT_CHARS = /[<>:"\\|?*\x00-\x1f]/g;
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'
]);

/**
 * 清洗单个路径片段（文件名或文件夹名），保证在 Windows 与 ZIP 中完全合法。
 *
 * @param {string} segment - 原始路径片段
 * @returns {string} 清洗后的安全片段
 */
function sanitizeSegment(segment) {
  if (segment === null || segment === undefined) {
    return '';
  }
  let s = String(segment)
    .replace(INVALID_SEGMENT_CHARS, '_')
    .replace(/\.\.+/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '');

  if (!s) {
    return '';
  }
  if (WINDOWS_RESERVED_NAMES.has(s.toUpperCase())) {
    s = `${s}_file`;
  }
  return s;
}

/**
 * 将秒级 Unix 时间戳格式化为日期与时间字符串（使用本地时区）。
 *
 * @param {number|null|undefined} takenAt - 秒级时间戳
 * @returns {{ date: string, datetime: string }}
 */
function formatTakenAt(takenAt) {
  if (takenAt === null || takenAt === undefined || Number.isNaN(Number(takenAt))) {
    return { date: '', datetime: '' };
  }
  const d = new Date(Number(takenAt) * 1000);
  if (Number.isNaN(d.getTime())) {
    return { date: '', datetime: '' };
  }
  const pad = (n) => String(n).padStart(2, '0');
  const y = d.getFullYear();
  const m = pad(d.getMonth() + 1);
  const day = pad(d.getDate());
  const hh = pad(d.getHours());
  const mm = pad(d.getMinutes());
  const ss = pad(d.getSeconds());
  return {
    date: `${y}-${m}-${day}`,
    datetime: `${y}-${m}-${day}_${hh}-${mm}-${ss}`
  };
}

/**
 * 清理因空变量留下的多余连续分隔符（如 "a__b"、"_b"、"a_"）。
 *
 * @param {string} seg - 待清理的单个路径段
 * @returns {string} 清理后的路径段
 */
function collapseEmptyDecorators(seg) {
  return seg
    .replace(/_{2,}/g, '_')
    .replace(/-{2,}/g, '-')
    .replace(/^[_\s-]+|[_\s-]+$/g, '');
}

/**
 * 格式化联合创作伙伴列表为紧凑的文件名标记片段（如 collab_creator_a-creator_b）。
 * 超过 2 位合创者时自动截断为前两位加总数标记（-etcN），防止文件路径过长。
 *
 * @param {Array<string>} collabPartners - 联合创作伙伴用户名列表
 * @returns {string} 格式化后的标记，无合创伙伴时返回空字符串
 */
function formatCollabSegment(collabPartners) {
  if (!Array.isArray(collabPartners) || collabPartners.length === 0) {
    return '';
  }
  const seen = new Set();
  const clean = [];
  for (const raw of collabPartners) {
    const safe = sanitizeSegment(raw);
    if (!safe) {
      continue;
    }
    const lower = safe.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      clean.push(safe);
    }
  }
  if (clean.length === 0) {
    return '';
  }
  if (clean.length <= 2) {
    return `collab_${clean.join('-')}`;
  }
  return `collab_${clean[0]}-${clean[1]}-etc${clean.length}`;
}

/**
 * 按模板与媒体元数据生成相对文件路径（含扩展名，支持 `/` 多级子目录，总长限制 255 字符）。
 *
 * @param {string} template - 用户设置的路径模板
 * @param {object} item - 标准化媒体元数据
 * @param {string} [fallbackBase='IGMedia'] - 全空时的保底文件名
 * @returns {string} 规范化后的安全相对路径
 */
function renderFilePath(template, item = {}, fallbackBase = 'IGMedia') {
  const tpl = (template && String(template).trim()) || '{username}/{date}_{shortcode}_{index}';
  const { date, datetime } = formatTakenAt(item.takenAt);
  const ext = sanitizeSegment(item.ext || '') || 'bin';
  const collabTag = formatCollabSegment(item.collabPartners);

  const values = {
    username: item.username || 'instagram',
    author: item.primaryAuthor || item.username || 'instagram',
    collab: collabTag,
    date,
    datetime,
    shortcode: item.shortcode || '',
    id: item.id || '',
    index: item.index !== null && item.index !== undefined ? String(item.index) : '',
    type: item.pageType || '',
    collection: item.collectionName || ''
  };

  // 将反斜杠统一视作路径分隔符，逐段替换变量并清洗
  const rawSegments = tpl.replace(/\\/g, '/').split('/');
  const cleanSegments = [];

  for (const rawSeg of rawSegments) {
    if (!rawSeg.trim()) {
      continue;
    }
    const replaced = rawSeg.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) => {
      return values[key] !== undefined ? String(values[key]) : '';
    });
    const sanitized = sanitizeSegment(collapseEmptyDecorators(replaced));
    if (sanitized) {
      cleanSegments.push(sanitized);
    }
  }

  if (cleanSegments.length === 0) {
    cleanSegments.push(sanitizeSegment(fallbackBase) || 'IGMedia');
  }

  // 若存在联合创作者且模板未显式占用 {collab} 变量，自动追加 _collab_xxx 标识（位于 _thumb 与扩展名之前）
  const lastIdx = cleanSegments.length - 1;
  if (collabTag && !/\{collab\}/i.test(tpl)) {
    cleanSegments[lastIdx] = `${cleanSegments[lastIdx]}_${collabTag}`;
  }

  // 若是视频封面缩略图，在最后一段文件名末尾追加 _thumb
  if (item.isThumb) {
    cleanSegments[lastIdx] = `${cleanSegments[lastIdx]}_thumb`;
  }

  // 控制单段长度与整体路径不超过 255 字符（保留扩展名）
  const suffix = item.noExt ? '' : `.${ext}`;
  const dirs = cleanSegments.slice(0, -1).map((d) => d.slice(0, 80));
  let baseName = cleanSegments[lastIdx];

  const dirPrefixLen = dirs.reduce((sum, d) => sum + d.length + 1, 0);
  const maxBaseLen = Math.max(12, 255 - dirPrefixLen - suffix.length);
  if (baseName.length > maxBaseLen) {
    baseName = sanitizeSegment(baseName.slice(0, maxBaseLen)) || 'file';
  }

  return [...dirs, `${baseName}${suffix}`].join('/');
}

/**
 * 渲染压缩包文件名（不含路径斜杠，自动补全 .zip 后缀）。
 *
 * @param {string} template - 压缩包命名模板
 * @param {object} meta - 上下文元数据（username, type, collectionName, takenAt）
 * @returns {string} 合法的 .zip 文件名
 */
function renderArchiveName(template, meta = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const rendered = renderFilePath(
    (template || 'IGMass_{username}_{type}_{date}').replace(/[\\/]/g, '_'),
    {
      username: meta.username || 'instagram',
      primaryAuthor: meta.primaryAuthor || meta.username || 'instagram',
      collabPartners: meta.collabPartners,
      pageType: meta.pageType || 'media',
      collectionName: meta.collectionName || '',
      takenAt: meta.takenAt || nowSec,
      shortcode: meta.shortcode || '',
      id: meta.id || '',
      noExt: true
    },
    'IGMass_Archive'
  );
  const safeBase = sanitizeSegment(rendered.replace(/\//g, '_')) || 'IGMass_Archive';
  return `${safeBase.slice(0, 240)}.zip`;
}

/**
 * 创建大小写不敏感的路径去重器，重名时自动追加 _2、_3 后缀（Windows NTFS 兼容）。
 *
 * @returns {{ allocate: (relativePath: string) => string }}
 */
function createDeduplicator() {
  const used = new Set();

  return {
    /**
     * 为候选路径分配唯一不冲突的路径。
     *
     * @param {string} relativePath - 候选相对路径
     * @returns {string} 唯一相对路径
     */
    allocate(relativePath) {
      const normalized = relativePath.replace(/^\/+/, '');
      const lower = normalized.toLowerCase();
      if (!used.has(lower)) {
        used.add(lower);
        return normalized;
      }

      const slashIdx = normalized.lastIndexOf('/');
      const dir = slashIdx >= 0 ? normalized.slice(0, slashIdx + 1) : '';
      const filePart = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
      const dotIdx = filePart.lastIndexOf('.');
      const stem = dotIdx > 0 ? filePart.slice(0, dotIdx) : filePart;
      const ext = dotIdx > 0 ? filePart.slice(dotIdx) : '';

      let counter = 2;
      while (true) {
        const candidate = `${dir}${stem}_${counter}${ext}`;
        const candidateLower = candidate.toLowerCase();
        if (!used.has(candidateLower)) {
          used.add(candidateLower);
          return candidate;
        }
        counter++;
      }
    }
  };
}
    return { sanitizeSegment, formatTakenAt, formatCollabSegment, renderFilePath, renderArchiveName, createDeduplicator };
  })();

  __mods["src/lib/profile-parser.js"] = (function () {
/**
 * Instagram 用户主页简介与统计信息解析器（纯函数、零 DOM 依赖）。
 * 兼容中文（简体/繁体）及英文界面下的数字缩写与跳转外链清洗。
 */

/** 不应被视作个人简介的页面导航与操作按钮文案（小写） */
const IGNORED_HEADER_LINES = new Set([
  '关注',
  '已关注',
  '互相关注',
  '发消息',
  '发送消息',
  '类似账户',
  '编辑主页',
  '查看存档',
  '广告工具',
  '分享主页',
  '选项',
  'follow',
  'following',
  'follow back',
  'requested',
  'message',
  'similar accounts',
  'edit profile',
  'view archive',
  'ad tools',
  'share profile',
  'more options',
  'threads'
]);

/**
 * 将中英文计数文本解析为整数（例如 "1,103" -> 1103、"1.2万" -> 12000、"12.5K" -> 12500）。
 *
 * @param {string} rawText - 原始数字或带单位的字符串
 * @returns {number|null} 解析后的整数，无法识别时返回 null
 */
function parseCountText(rawText) {
  if (rawText === null || rawText === undefined) {
    return null;
  }
  const s = String(rawText).replace(/[\s,，]/g, '').trim();
  if (!s) {
    return null;
  }

  const m = s.match(/^(\d+(?:\.\d+)?)([kKmMwW万萬亿億]?)$/);
  if (!m) {
    return null;
  }
  const num = Number(m[1]);
  if (Number.isNaN(num)) {
    return null;
  }
  const unit = m[2];
  let factor = 1;
  if (unit === 'k' || unit === 'K') {
    factor = 1e3;
  } else if (unit === 'm' || unit === 'M') {
    factor = 1e6;
  } else if (unit === 'w' || unit === 'W' || unit === '万' || unit === '萬') {
    factor = 1e4;
  } else if (unit === '亿' || unit === '億') {
    factor = 1e8;
  }
  return Math.round(num * factor);
}

/**
 * 清洗 Instagram 外链跳转地址（解码 l.instagram.com/?u=... 并剔除 fbclid 追踪参数）。
 *
 * @param {string} href - 原始链接
 * @returns {string} 清洗后的目标 URL
 */
function cleanInstagramRedirectUrl(href) {
  if (!href || typeof href !== 'string') {
    return '';
  }
  try {
    const u = new URL(href);
    let target = href;
    if (u.hostname === 'l.instagram.com' && u.searchParams.get('u')) {
      target = u.searchParams.get('u');
    }
    const clean = new URL(target);
    clean.searchParams.delete('fbclid');
    return clean.toString();
  } catch {
    return href;
  }
}

/**
 * 判断一行文本是否为外部链接展示文本（用于从纯文本简介中剔除重复的外链显示行）。
 *
 * @param {string} line - 单行文本
 * @param {string[]} externalLinks - 已提取的外部链接列表
 * @returns {boolean}
 */
function isExternalLinkLine(line, externalLinks) {
  const lower = line.toLowerCase();
  return externalLinks.some((url) => {
    try {
      const u = new URL(url);
      const hostAndPath = (u.hostname.replace(/^www\./, '') + u.pathname).replace(/\/$/, '').toLowerCase();
      return lower === hostAndPath || lower === url.toLowerCase() || url.toLowerCase().includes(lower);
    } catch {
      return false;
    }
  });
}

/**
 * 从用户主页 header 文本、链接列表与头像地址中提取结构化用户简介信息。
 *
 * @param {{ username: string, headerText: string, links?: Array<{ text?: string, href?: string }>, avatarUrl?: string }} input
 * @returns {object} 结构化用户简介对象
 */
function parseProfileHeaderText({ username, headerText, links = [], avatarUrl = '' }) {
  const rawText = String(headerText || '');
  const rawLines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let postsCountText = '';
  let postsCount = null;
  let followersCountText = '';
  let followersCount = null;
  let followingCountText = '';
  let followingCount = null;

  const statLineRegex =
    /^([\d.,]+\s*[kKmMwW万萬亿億]?)\s*(帖子|貼文|posts?|粉丝|粉絲|followers?|关注|追蹤中|following)$/i;

  // 提取帖子数、粉丝数、关注数（同时支持跨行与同行写法）
  for (const line of rawLines) {
    const m = line.match(statLineRegex);
    if (!m) {
      continue;
    }
    const numStr = m[1].trim();
    const label = m[2].toLowerCase();
    if (/帖子|貼文|post/.test(label)) {
      postsCountText = numStr;
      postsCount = parseCountText(numStr);
    } else if (/粉丝|粉絲|follower/.test(label)) {
      followersCountText = numStr;
      followersCount = parseCountText(numStr);
    } else if (/关注|追蹤中|following/.test(label)) {
      followingCountText = numStr;
      followingCount = parseCountText(numStr);
    }
  }

  // 提取并清洗外部链接
  const externalLinksSet = new Set();
  for (const lk of Array.isArray(links) ? links : []) {
    const href = lk?.href || '';
    if (!href || href.includes('/#')) {
      continue;
    }
    const cleaned = cleanInstagramRedirectUrl(href);
    if (!cleaned) {
      continue;
    }
    try {
      const u = new URL(cleaned);
      if (u.hostname.endsWith('instagram.com')) {
        continue;
      }
      externalLinksSet.add(cleaned);
    } catch {
      // 忽略无效链接
    }
  }
  const externalLinks = Array.from(externalLinksSet);

  // 过滤出纯净的个人简介文本行
  const bioLines = [];
  let skippedUsernameOnce = false;
  for (const line of rawLines) {
    const lower = line.toLowerCase();
    if (!skippedUsernameOnce && username && lower === username.toLowerCase()) {
      skippedUsernameOnce = true;
      continue;
    }
    if (statLineRegex.test(line)) {
      continue;
    }
    if (IGNORED_HEADER_LINES.has(lower)) {
      continue;
    }
    if (isExternalLinkLine(line, externalLinks)) {
      continue;
    }
    bioLines.push(line);
  }

  const resolvedUser = username || 'instagram';
  return {
    username: resolvedUser,
    profileUrl: `https://www.instagram.com/${resolvedUser}/`,
    postsCount,
    postsCountText,
    followersCount,
    followersCountText,
    followingCount,
    followingCountText,
    bio: bioLines.join('\n'),
    externalLinks,
    avatarUrl: avatarUrl || ''
  };
}
    return { parseCountText, cleanInstagramRedirectUrl, parseProfileHeaderText };
  })();

  __mods["src/lib/media-parser.js"] = (function () {
/**
 * 统一媒体提取与解析器。
 * 兼容 Instagram REST API v1、Reels/Saved 嵌套结构与 GraphQL node 结构。
 */

const { formatTakenAt } = __mods["src/lib/filename.js"];
const { mediaIdToShortcode } = __mods["src/lib/shortcode.js"];
/**
 * 从候选资源数组中挑选最高分辨率的一条（按面积降序，面积相同时按宽度降序）。
 *
 * @param {Array<object>} candidates - 含 width/height/url/src 的候选对象数组
 * @returns {object|null} 最优候选对象
 */
function pickBestCandidate(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return null;
  }
  const valid = candidates.filter((c) => c && (c.url || c.src));
  if (valid.length === 0) {
    return null;
  }

  const sorted = [...valid].sort((a, b) => {
    const wa = Number(a.width || a.config_width || 0);
    const ha = Number(a.height || a.config_height || 0);
    const wb = Number(b.width || b.config_width || 0);
    const hb = Number(b.height || b.config_height || 0);
    const areaA = wa * ha;
    const areaB = wb * hb;
    if (areaB !== areaA) {
      return areaB - areaA;
    }
    return wb - wa;
  });

  return sorted[0];
}

/**
 * 判断条目是否为已置顶帖子（用于按日期翻页时的容错）。
 *
 * @param {object} rawItem - 原始帖子或包装对象
 * @returns {boolean} 是否为置顶帖子
 */
function isPinnedItem(rawItem) {
  const item = unwrapItem(rawItem);
  if (!item || typeof item !== 'object') {
    return false;
  }
  if (Array.isArray(item.timeline_pinned_user_ids) && item.timeline_pinned_user_ids.length > 0) {
    return true;
  }
  if (Array.isArray(item.clips_tab_pinned_user_ids) && item.clips_tab_pinned_user_ids.length > 0) {
    return true;
  }
  return Boolean(item.is_pinned || item.pinned_for_users?.length);
}

/**
 * 判断条目是否为缺少核心下载字段的薄节点（如 Reels 选项卡 GraphQL 列表仅返回封面而无视频流与发布时间），
 * 若返回 true，下载前需调用单帖详情接口进行补水。
 *
 * @param {object} rawItem - 原始帖子或包装对象
 * @returns {boolean} 是否需要补充拉取详情
 */
function needsMediaHydration(rawItem) {
  const item = unwrapItem(rawItem);
  if (!item || typeof item !== 'object') {
    return false;
  }
  const isVideoLike =
    item.media_type === 2 ||
    item.product_type === 'clips' ||
    Boolean(item.is_video);
  const hasPlayableVideo =
    (Array.isArray(item.video_versions) && item.video_versions.length > 0) ||
    Boolean(item.video_url);

  if (isVideoLike && !hasPlayableVideo) {
    return true;
  }

  const takenAt = item.taken_at ?? item.taken_at_timestamp ?? null;
  if (takenAt === null || takenAt === undefined) {
    return true;
  }

  return false;
}

/**
 * 剥离 GraphQL edge（node）或 Reels/Saved 包装层（media）。
 *
 * @param {object} rawItem - 原始 API 条目
 * @returns {object|null} 解包后的帖子核心对象
 */
function unwrapItem(rawItem) {
  if (!rawItem || typeof rawItem !== 'object') {
    return null;
  }
  if (rawItem.node && typeof rawItem.node === 'object') {
    return unwrapItem(rawItem.node);
  }
  if (rawItem.media && typeof rawItem.media === 'object') {
    return rawItem.media;
  }
  return rawItem;
}

/**
 * 从原始帖子中提取联合创作者用户名列表（兼容 REST v1 coauthor_producers 与 GraphQL coauthors），
 * 自动按大小写不敏感去重并排除主创作者自身。
 *
 * @param {object} item - 已解包的帖子对象
 * @param {string} primaryAuthor - 主创作者用户名
 * @returns {Array<string>} 联合创作者用户名数组
 */
function extractCoauthors(item, primaryAuthor) {
  const candidates = [];
  if (Array.isArray(item?.coauthor_producers)) {
    for (const u of item.coauthor_producers) {
      if (u && typeof u === 'object' && u.username) {
        candidates.push(String(u.username).trim());
      } else if (typeof u === 'string' && u.trim()) {
        candidates.push(u.trim());
      }
    }
  }
  if (Array.isArray(item?.coauthors)) {
    for (const u of item.coauthors) {
      if (u && typeof u === 'object' && u.username) {
        candidates.push(String(u.username).trim());
      } else if (typeof u === 'string' && u.trim()) {
        candidates.push(u.trim());
      }
    }
  }

  const seen = new Set();
  if (primaryAuthor) {
    seen.add(String(primaryAuthor).trim().toLowerCase());
  }
  const result = [];
  for (const name of candidates) {
    if (!name) {
      continue;
    }
    const lower = name.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      result.push(name);
    }
  }
  return result;
}

/**
 * 解析帖子的创作者归属与联合创作上下文：
 * 当在某用户主页（contextUsername）抓取到其联合创作帖子时，保持归档目录为 contextUsername，
 * 并将其余合创作者记录到 collabPartners，避免目录突然散落到发起人文件夹下。
 *
 * @param {object} item - 已解包的帖子对象
 * @param {object} [options={}] - 上下文选项
 * @returns {{ username: string, primaryAuthor: string, coauthors: Array<string>, collabPartners: Array<string>, isCollab: boolean }}
 */
function resolveAuthorContext(item, options = {}) {
  const primaryAuthor =
    item.user?.username ||
    item.owner?.username ||
    options.fallbackUsername ||
    'instagram';

  const coauthors = extractCoauthors(item, primaryAuthor);
  const contextUsername = String(options.contextUsername || '').trim();
  const isProfileFeed = options.pageType === 'profile_posts' || options.pageType === 'profile_reels';

  // 若处于个人主页/Reels 流且遇到他人为主创的帖子，在 IG 语义上必为联合创作；若接口未携带则补全 contextUsername
  if (
    isProfileFeed &&
    contextUsername &&
    primaryAuthor.toLowerCase() !== contextUsername.toLowerCase() &&
    !coauthors.some((u) => u.toLowerCase() === contextUsername.toLowerCase())
  ) {
    coauthors.push(contextUsername);
  }

  const allAuthors = [primaryAuthor, ...coauthors];
  const hasMatchingContext =
    Boolean(contextUsername) &&
    allAuthors.some((u) => u.toLowerCase() === contextUsername.toLowerCase());

  if (hasMatchingContext) {
    const collabPartners = allAuthors.filter(
      (u) => u.toLowerCase() !== contextUsername.toLowerCase()
    );
    return {
      username: contextUsername,
      primaryAuthor,
      coauthors,
      collabPartners,
      isCollab: collabPartners.length > 0
    };
  }

  return {
    username: primaryAuthor,
    primaryAuthor,
    coauthors,
    collabPartners: [...coauthors],
    isCollab: coauthors.length > 0
  };
}

/**
 * 提取单条原始帖子记录中的所有可下载媒体项（支持单图、视频、轮播及视频封面）。
 *
 * @param {object} rawItem - REST v1 / GraphQL 帖子对象
 * @param {object} [options={}] - 解析选项
 * @param {string} [options.fallbackUsername] - 缺失用户名时的回退值
 * @param {string} [options.contextUsername=''] - 当前浏览主页用户名（用于统一联合创作归档目录）
 * @param {string} [options.pageType='posts'] - 所属页面类型标识
 * @param {string} [options.collectionName=''] - 所属收藏夹或精选集名称
 * @param {boolean} [options.downloadVideoThumb=false] - 是否额外导出视频封面缩略图
 * @param {number|null} [options.onlyCarouselIndex=null] - 仅导出指定 1-based 轮播序号
 * @returns {Array<object>} 标准化媒体项列表
 */
function extractMediaFromItem(rawItem, options = {}) {
  const item = unwrapItem(rawItem);
  if (!item || typeof item !== 'object') {
    return [];
  }

  const {
    pageType = 'posts',
    collectionName = '',
    downloadVideoThumb = false,
    onlyCarouselIndex = null
  } = options;

  const authorCtx = resolveAuthorContext(item, options);

  const id = String(item.pk || item.id || '').split('_')[0] || '';
  const shortcode = item.code || item.shortcode || mediaIdToShortcode(id) || id || 'media';
  const takenAtRaw = item.taken_at ?? item.taken_at_timestamp ?? null;
  const takenAt = takenAtRaw !== null && takenAtRaw !== undefined ? Number(takenAtRaw) : null;

  const baseMeta = {
    username: authorCtx.username,
    primaryAuthor: authorCtx.primaryAuthor,
    coauthors: authorCtx.coauthors,
    collabPartners: authorCtx.collabPartners,
    isCollab: authorCtx.isCollab,
    shortcode,
    id,
    takenAt,
    pageType,
    collectionName: collectionName || ''
  };

  const results = [];

  /**
   * 为单个图片/视频子项生成标准化结果并按需附带视频封面。
   *
   * @param {object} mediaObj - 单个媒体节点
   * @param {number|null} index - 轮播序号（非轮播传 null）
   */
  const pushSingleMedia = (mediaObj, index) => {
    if (!mediaObj || typeof mediaObj !== 'object') {
      return;
    }

    // REST v1 视频结构
    if (Array.isArray(mediaObj.video_versions) && mediaObj.video_versions.length > 0) {
      const bestVideo = pickBestCandidate(mediaObj.video_versions);
      if (bestVideo) {
        results.push({
          ...baseMeta,
          url: bestVideo.url || bestVideo.src,
          ext: 'mp4',
          width: Number(bestVideo.width || 0),
          height: Number(bestVideo.height || 0),
          index,
          isThumb: false
        });
      }
      if (downloadVideoThumb && mediaObj.image_versions2?.candidates) {
        const bestThumb = pickBestCandidate(mediaObj.image_versions2.candidates);
        if (bestThumb) {
          results.push({
            ...baseMeta,
            url: bestThumb.url || bestThumb.src,
            ext: 'jpg',
            width: Number(bestThumb.width || 0),
            height: Number(bestThumb.height || 0),
            index,
            isThumb: true
          });
        }
      }
      return;
    }

    // GraphQL 视频结构
    if (mediaObj.is_video && mediaObj.video_url) {
      results.push({
        ...baseMeta,
        url: mediaObj.video_url,
        ext: 'mp4',
        width: Number(mediaObj.dimensions?.width || 0),
        height: Number(mediaObj.dimensions?.height || 0),
        index,
        isThumb: false
      });
      if (downloadVideoThumb && (mediaObj.display_url || mediaObj.thumbnail_src)) {
        results.push({
          ...baseMeta,
          url: mediaObj.display_url || mediaObj.thumbnail_src,
          ext: 'jpg',
          width: Number(mediaObj.dimensions?.width || 0),
          height: Number(mediaObj.dimensions?.height || 0),
          index,
          isThumb: true
        });
      }
      return;
    }

    // REST v1 图片结构
    if (mediaObj.image_versions2?.candidates) {
      const bestImg = pickBestCandidate(mediaObj.image_versions2.candidates);
      if (bestImg) {
        results.push({
          ...baseMeta,
          url: bestImg.url || bestImg.src,
          ext: 'jpg',
          width: Number(bestImg.width || 0),
          height: Number(bestImg.height || 0),
          index,
          isThumb: false
        });
      }
      return;
    }

    // GraphQL 图片结构（包含 display_resources / display_url）
    if (Array.isArray(mediaObj.display_resources) && mediaObj.display_resources.length > 0) {
      const bestRes = pickBestCandidate(mediaObj.display_resources);
      if (bestRes) {
        results.push({
          ...baseMeta,
          url: bestRes.src || bestRes.url,
          ext: 'jpg',
          width: Number(bestRes.config_width || bestRes.width || 0),
          height: Number(bestRes.config_height || bestRes.height || 0),
          index,
          isThumb: false
        });
        return;
      }
    }

    if (mediaObj.display_url) {
      results.push({
        ...baseMeta,
        url: mediaObj.display_url,
        ext: 'jpg',
        width: Number(mediaObj.dimensions?.width || 0),
        height: Number(mediaObj.dimensions?.height || 0),
        index,
        isThumb: false
      });
    }
  };

  // 1. REST v1 轮播结构（carousel_media）
  if (Array.isArray(item.carousel_media) && item.carousel_media.length > 0) {
    item.carousel_media.forEach((child, idx) => {
      const seq = idx + 1;
      if (onlyCarouselIndex !== null && seq !== onlyCarouselIndex) {
        return;
      }
      pushSingleMedia(child, seq);
    });
    return results;
  }

  // 2. GraphQL 轮播结构（edge_sidecar_to_children）
  const sidecarEdges = item.edge_sidecar_to_children?.edges;
  if (Array.isArray(sidecarEdges) && sidecarEdges.length > 0) {
    sidecarEdges.forEach((edge, idx) => {
      const seq = idx + 1;
      if (onlyCarouselIndex !== null && seq !== onlyCarouselIndex) {
        return;
      }
      pushSingleMedia(edge.node || edge, seq);
    });
    return results;
  }

  // 3. 单图 / 单视频帖子
  pushSingleMedia(item, null);
  return results;
}

/**
 * 获取原始帖子条目的发布时间戳（秒级 Unix 时间戳）。
 *
 * @param {object} rawItem - 原始帖子或包装对象
 * @returns {number|null} 秒级时间戳
 */
function getItemTakenAt(rawItem) {
  const item = unwrapItem(rawItem);
  if (!item) {
    return null;
  }
  const ts = item.taken_at ?? item.taken_at_timestamp ?? null;
  return ts !== null && ts !== undefined ? Number(ts) : null;
}

/**
 * 按闭区间 [fromTs, toTs]（秒级 Unix 时间戳）过滤帖子列表，并判断是否应提前停止向下翻页。
 * 注意：用户主页前 3 条可能存在早期置顶帖，判断“已早于起始日期”时需跳过前 3 条（或已置顶项），避免漏抓。
 *
 * @param {Array<object>} rawItems - 本页原始帖子数组
 * @param {number} fromTs - 起始时间戳（秒，含当天 00:00:00）
 * @param {number} toTs - 结束时间戳（秒，含当天 23:59:59）
 * @param {number} [seenCountBefore=0] - 当前页之前已累计扫描的非置顶/总条目数
 * @returns {{ matched: Array<object>, shouldStopPaging: boolean }}
 */
function filterItemsByDateRange(rawItems, fromTs, toTs, seenCountBefore = 0) {
  const matched = [];
  let shouldStopPaging = false;

  if (!Array.isArray(rawItems)) {
    return { matched, shouldStopPaging };
  }

  rawItems.forEach((raw, idx) => {
    const globalIndex = seenCountBefore + idx;
    const takenAt = getItemTakenAt(raw);
    if (takenAt === null || Number.isNaN(takenAt)) {
      return;
    }

    if (takenAt >= fromTs && takenAt <= toTs) {
      matched.push(raw);
    }

    // 前 3 个槽位可能是置顶帖，或者条目自身带置顶标记，不可据此触发提前终止翻页
    const pinnedSlot = globalIndex < 3 || isPinnedItem(raw);
    if (!pinnedSlot && takenAt < fromTs) {
      shouldStopPaging = true;
    }
  });

  return { matched, shouldStopPaging };
}

/**
 * 将毫秒/秒级时间格式化为本地完整时间戳 YYYY-MM-DD HH:mm:ss。
 *
 * @param {number|null|undefined} takenAt - 秒级时间戳
 * @returns {string}
 */
function formatPublishedAt(takenAt) {
  if (takenAt === null || takenAt === undefined || Number.isNaN(Number(takenAt))) {
    return '';
  }
  const d = new Date(Number(takenAt) * 1000);
  if (Number.isNaN(d.getTime())) {
    return '';
  }
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * 从原始帖子条目中提取文案、互动数、发布时间与链接等元数据（兼容 REST v1 与 GraphQL）。
 *
 * @param {object} rawItem - 原始帖子或包装对象
 * @param {object} [options={}] - 上下文参数
 * @returns {object|null} 标准化帖子元数据记录
 */
function extractPostMetadata(rawItem, options = {}) {
  const item = unwrapItem(rawItem);
  if (!item || typeof item !== 'object') {
    return null;
  }

  const {
    pageType = 'posts',
    collectionName = ''
  } = options;

  const authorCtx = resolveAuthorContext(item, options);
  const id = String(item.pk || item.id || '').split('_')[0] || '';
  const shortcode = item.code || item.shortcode || mediaIdToShortcode(id) || id || 'media';
  const username = authorCtx.username;
  const fullName = item.user?.full_name || item.owner?.full_name || '';

  const takenAtRaw = item.taken_at ?? item.taken_at_timestamp ?? null;
  const takenAt = takenAtRaw !== null && takenAtRaw !== undefined ? Number(takenAtRaw) : null;
  const { date } = formatTakenAt(takenAt);
  const publishedAt = formatPublishedAt(takenAt);

  // 兼容 REST v1 caption.text 与 GraphQL edge_media_to_caption
  const caption =
    (typeof item.caption === 'string' ? item.caption : item.caption?.text) ??
    item.edge_media_to_caption?.edges?.[0]?.node?.text ??
    '';

  const hashtagMatches = caption ? caption.match(/#[\p{L}\p{N}_]+/gu) || [] : [];
  const hashtags = Array.from(new Set(hashtagMatches));

  const likeCount =
    item.like_count ??
    item.edge_liked_by?.count ??
    item.edge_media_preview_like?.count ??
    null;

  const commentCount =
    item.comment_count ??
    item.edge_media_to_comment?.count ??
    item.edge_media_to_parent_comment?.count ??
    null;

  const isCarousel =
    (Array.isArray(item.carousel_media) && item.carousel_media.length > 0) ||
    (Array.isArray(item.edge_sidecar_to_children?.edges) && item.edge_sidecar_to_children.edges.length > 0);
  const isVideo =
    Boolean(item.is_video) ||
    (Array.isArray(item.video_versions) && item.video_versions.length > 0) ||
    item.media_type === 2;
  const mediaType = isCarousel ? 'carousel' : isVideo ? 'video' : 'photo';

  const isReel = item.product_type === 'clips' || pageType === 'profile_reels' || pageType === 'audio';
  const postUrl = shortcode
    ? `https://www.instagram.com/${isReel ? 'reel' : 'p'}/${shortcode}/`
    : `https://www.instagram.com/${username}/`;

  return {
    id,
    shortcode,
    postUrl,
    username,
    primaryAuthor: authorCtx.primaryAuthor,
    coauthors: authorCtx.coauthors,
    collabPartners: authorCtx.collabPartners,
    isCollab: authorCtx.isCollab,
    fullName,
    takenAt,
    date,
    publishedAt,
    caption: String(caption || ''),
    hashtags,
    likeCount: likeCount !== null && likeCount !== undefined ? Number(likeCount) : null,
    commentCount: commentCount !== null && commentCount !== undefined ? Number(commentCount) : null,
    location: item.location?.name || null,
    mediaType,
    isPinned: isPinnedItem(item),
    pageType,
    collectionName: collectionName || '',
    media: []
  };
}

/**
 * 批量提取帖子元数据记录与关联的媒体列表，并通过内部 _postKey 精准关联以便后续回填实际落盘路径。
 *
 * @param {Array<object>} rawItems - 原始帖子列表
 * @param {object} [options={}] - 提取选项
 * @returns {{ postRecords: Array<object>, mediaList: Array<object> }}
 */
function extractPostsAndMedia(rawItems, options = {}) {
  const postRecords = [];
  const mediaList = [];

  if (!Array.isArray(rawItems)) {
    return { postRecords, mediaList };
  }

  rawItems.forEach((raw, idx) => {
    const postKey = `post_${idx}_${Date.now()}`;
    const meta = extractPostMetadata(raw, options);
    const items = extractMediaFromItem(raw, options);

    if (meta) {
      meta._postKey = postKey;
      postRecords.push(meta);
    }
    for (const m of items) {
      m._postKey = postKey;
      mediaList.push(m);
    }
  });

  return { postRecords, mediaList };
}
    return { pickBestCandidate, isPinnedItem, needsMediaHydration, unwrapItem, extractCoauthors, extractMediaFromItem, getItemTakenAt, filterItemsByDateRange, extractPostMetadata, extractPostsAndMedia };
  })();

  __mods["src/lib/exporter.js"] = (function () {
/**
 * 帖子内容与元数据导出器（支持导出 JSON 与引用本地相对路径媒体的 Markdown）。
 * 纯 JavaScript 零依赖实现，可直接运行于浏览器及 Node.js 测试环境。
 */

/**
 * 将相对文件路径转换为 Markdown 安全引用的相对 URL（形如 ./dir/file.jpg，逐段转义空格与特殊字符）。
 *
 * @param {string} localPath - 相对路径（使用 `/` 分隔）
 * @returns {string} Markdown 可直接渲染的相对路径 URL
 */
function toMarkdownRelativeUrl(localPath) {
  const clean = String(localPath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
  if (!clean) {
    return './';
  }
  const encoded = clean
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `./${encoded}`;
}

/**
 * 清洗并克隆可序列化的帖子记录（剔除内部 _postKey 字段）。
 *
 * @param {Array<object>} postRecords - 带 media 落盘结果的帖子记录列表
 * @returns {Array<object>}
 */
function sanitizePostRecords(postRecords) {
  return (Array.isArray(postRecords) ? postRecords : []).map((p, idx) => {
    const clean = { ...p };
    delete clean._postKey;
    return {
      order: idx + 1,
      ...clean,
      media: Array.isArray(clean.media) ? clean.media : []
    };
  });
}

/**
 * 生成结构化 UTF-8 JSON 字符串，记录所有帖子元数据与本地文件映射关系。
 *
 * @param {Array<object>} postRecords - 帖子记录数组
 * @param {object} [meta={}] - 归档源信息
 * @returns {string} 格式化的 JSON 字符串
 */
function buildPostsJson(postRecords, meta = {}) {
  const posts = sanitizePostRecords(postRecords);
  const totalMediaFiles = posts.reduce(
    (sum, p) => sum + p.media.filter((m) => m.downloaded).length,
    0
  );

  const payload = {
    exportedAt: new Date().toISOString(),
    source: {
      username: meta.username || posts[0]?.username || 'instagram',
      pageType: meta.pageType || posts[0]?.pageType || 'posts',
      collectionName: meta.collectionName || '',
      totalPosts: posts.length,
      totalMediaFiles
    },
    ...(meta.profileInfo ? { profile: meta.profileInfo } : {}),
    posts
  };

  return JSON.stringify(payload, null, 2);
}

/**
 * 生成独立的用户简介 JSON 字符串（profile.json）。
 *
 * @param {object} profileInfo - 用户简介对象
 * @param {string|null} [avatarLocalPath=null] - 本地头像相对路径
 * @returns {string} 美化 JSON 字符串
 */
function buildProfileJson(profileInfo, avatarLocalPath = null) {
  const info = profileInfo || {};
  const payload = {
    exportedAt: new Date().toISOString(),
    username: info.username || 'instagram',
    profileUrl: info.profileUrl || `https://www.instagram.com/${info.username || 'instagram'}/`,
    postsCount: info.postsCount ?? null,
    postsCountText: info.postsCountText || '',
    followersCount: info.followersCount ?? null,
    followersCountText: info.followersCountText || '',
    followingCount: info.followingCount ?? null,
    followingCountText: info.followingCountText || '',
    bio: info.bio || '',
    externalLinks: Array.isArray(info.externalLinks) ? info.externalLinks : [],
    avatarLocalPath: avatarLocalPath || null,
    avatarSourceUrl: info.avatarUrl || ''
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * 转义 HTML 属性文本中的特殊字符，防止破坏标签结构。
 *
 * @param {string} text - 原始文本
 * @returns {string} 转义后的安全属性字符串
 */
function escapeHtmlAttr(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** 默认 Markdown 图片基准显示宽度（像素） */
const DEFAULT_MARKDOWN_IMAGE_WIDTH = 360;

/**
 * 规范化 Markdown 导出图片基准宽度。
 * 传 0 或 '0' 时返回 0（启用原始 ![]() 语法）；未传入或非法值返回默认 360。
 *
 * @param {number|string|undefined|null} value - 用户设置的基准宽度
 * @returns {number}
 */
function normalizeMarkdownImageWidth(value) {
  if (value === 0 || value === '0') {
    return 0;
  }
  if (value === undefined || value === null || value === '') {
    return DEFAULT_MARKDOWN_IMAGE_WIDTH;
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    return DEFAULT_MARKDOWN_IMAGE_WIDTH;
  }
  return Math.min(1200, Math.max(120, Math.round(num)));
}

/**
 * 根据原图宽高与基准宽度，计算兼顾竖屏、横屏与多图轮播的合理展示尺寸。
 *
 * @param {object} params
 * @param {number} [params.width=0] - 原始媒体宽度
 * @param {number} [params.height=0] - 原始媒体高度
 * @param {number} params.baseWidth - 用户设置的基准宽度
 * @param {boolean} [params.isCarousel=false] - 是否处于多图轮播网格
 * @returns {{ displayWidth: number, maxHeight: number }}
 */
function computeMediaDisplaySize({ width = 0, height = 0, baseWidth, isCarousel = false }) {
  const safeBase = normalizeMarkdownImageWidth(baseWidth) || DEFAULT_MARKDOWN_IMAGE_WIDTH;
  const origW = Number(width) || 0;
  const origH = Number(height) || 0;

  let slotWidth = isCarousel ? Math.min(safeBase, 280) : safeBase;
  // 非轮播横图适当放宽展示宽度，避免宽屏图片过小
  if (!isCarousel && origW > 0 && origH > 0 && origW > origH * 1.2) {
    slotWidth = Math.round(safeBase * 1.25);
  }

  const maxHeight = Math.round(slotWidth * 1.35);
  let displayWidth = slotWidth;

  if (origW > 0 && origH > 0) {
    // 竖屏长图按最大高度约束等比收敛宽度，避免占满多屏
    const projectedHeight = Math.round(slotWidth * (origH / origW));
    if (projectedHeight > maxHeight) {
      displayWidth = Math.max(160, Math.round(maxHeight * (origW / origH)));
    }
    // 原图本身较小时保持原始宽度，不强行拉伸
    displayWidth = Math.min(displayWidth, origW);
  }

  return { displayWidth, maxHeight };
}

/**
 * 渲染 Markdown 中的用户头像。
 *
 * @param {string} avatarLocalPath - 本地头像相对路径
 * @param {string} username - 用户名
 * @param {number} imageWidth - 规范化后的基准宽度（0 表示原生 Markdown）
 * @returns {string}
 */
function renderMarkdownAvatar(avatarLocalPath, username, imageWidth) {
  const relUrl = toMarkdownRelativeUrl(avatarLocalPath);
  const alt = `@${username} 头像`;
  if (imageWidth === 0) {
    return `![${alt}](${relUrl})`;
  }
  return `<img src="${escapeHtmlAttr(relUrl)}" alt="${escapeHtmlAttr(alt)}" width="96" height="96" style="border-radius: 50%; object-fit: cover;" />`;
}

/**
 * 渲染 Markdown 中的帖子图片（支持自适应宽高约束与多图并排尺寸）。
 *
 * @param {object} mediaItem - 媒体项元数据
 * @param {string} label - 图片描述文本
 * @param {number} imageWidth - 规范化后的基准宽度（0 表示原生 Markdown）
 * @param {boolean} isCarousel - 是否属于连续多图轮播组
 * @returns {string}
 */
function renderMarkdownImage(mediaItem, label, imageWidth, isCarousel) {
  const relUrl = toMarkdownRelativeUrl(mediaItem.localPath);
  if (imageWidth === 0) {
    return `![${label}](${relUrl})`;
  }
  const { displayWidth, maxHeight } = computeMediaDisplaySize({
    width: mediaItem.width,
    height: mediaItem.height,
    baseWidth: imageWidth,
    isCarousel
  });
  return `<img src="${escapeHtmlAttr(relUrl)}" alt="${escapeHtmlAttr(label)}" width="${displayWidth}" style="max-width: 100%; max-height: ${maxHeight}px; height: auto; border-radius: 8px; object-fit: contain;" />`;
}

/**
 * 渲染 Markdown 中的本地视频播放器。
 *
 * @param {object} mediaItem - 媒体项元数据
 * @param {number} imageWidth - 规范化后的基准宽度（0 表示原生无尺寸约束）
 * @returns {string}
 */
function renderMarkdownVideo(mediaItem, imageWidth) {
  const relUrl = toMarkdownRelativeUrl(mediaItem.localPath);
  if (imageWidth === 0) {
    return `<video controls preload="metadata" src="${escapeHtmlAttr(relUrl)}"></video>`;
  }
  const { displayWidth, maxHeight } = computeMediaDisplaySize({
    width: mediaItem.width,
    height: mediaItem.height,
    baseWidth: imageWidth,
    isCarousel: false
  });
  return `<video controls preload="metadata" width="${displayWidth}" style="max-width: 100%; max-height: ${maxHeight}px; border-radius: 8px;" src="${escapeHtmlAttr(relUrl)}"></video>`;
}

/**
 * 生成用户简介 Markdown 文档（profile.md），支持直接引用本地头像。
 *
 * @param {object} profileInfo - 用户简介对象
 * @param {string|null} [avatarLocalPath=null] - 本地头像相对路径
 * @param {object} [options={}] - 渲染配置项
 * @param {number} [options.markdownImageWidth] - Markdown 图片基准宽度（0 为原生语法）
 * @returns {string} Markdown 文本
 */
function buildProfileMarkdown(profileInfo, avatarLocalPath = null, options = {}) {
  const info = profileInfo || {};
  const username = info.username || 'instagram';
  const profileUrl = info.profileUrl || `https://www.instagram.com/${username}/`;
  const imageWidth = normalizeMarkdownImageWidth(options.markdownImageWidth);
  const lines = [
    `# @${username} 用户简介`,
    ''
  ];

  if (avatarLocalPath) {
    lines.push(renderMarkdownAvatar(avatarLocalPath, username, imageWidth), '');
  }

  lines.push(`- **主页链接**：[${profileUrl}](${profileUrl})`);
  if (info.postsCountText || info.postsCount !== null && info.postsCount !== undefined) {
    lines.push(`- **帖子数**：${info.postsCountText || info.postsCount}`);
  }
  if (info.followersCountText || info.followersCount !== null && info.followersCount !== undefined) {
    lines.push(`- **粉丝数**：${info.followersCountText || info.followersCount}`);
  }
  if (info.followingCountText || info.followingCount !== null && info.followingCount !== undefined) {
    lines.push(`- **关注数**：${info.followingCountText || info.followingCount}`);
  }
  lines.push('');

  lines.push('## 个人简介', '');
  lines.push(formatCaptionBlock(info.bio || ''), '');

  if (Array.isArray(info.externalLinks) && info.externalLinks.length > 0) {
    lines.push('## 外部链接', '');
    for (const url of info.externalLinks) {
      lines.push(`- [${url}](${url})`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * 将多行正文文案格式化为 Markdown 引用块或段落文本，避免破坏标题层级。
 *
 * @param {string} caption - 原始帖子文案
 * @returns {string}
 */
function formatCaptionBlock(caption) {
  const trimmed = String(caption || '').trim();
  if (!trimmed) {
    return '_（无文案）_';
  }
  return trimmed
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
}

/**
 * 生成引用本地打包图片/视频的 Markdown 文档。
 *
 * @param {Array<object>} postRecords - 帖子记录数组（每条含回填后的 media[].localPath）
 * @param {object} [meta={}] - 归档源信息
 * @returns {string} 完整 Markdown 文本
 */
function buildPostsMarkdown(postRecords, meta = {}) {
  const posts = sanitizePostRecords(postRecords);
  const username = meta.username || posts[0]?.username || 'instagram';
  const imageWidth = normalizeMarkdownImageWidth(meta.markdownImageWidth);
  const totalMediaFiles = posts.reduce(
    (sum, p) => sum + p.media.filter((m) => m.downloaded).length,
    0
  );
  const nowStr = new Date().toISOString().replace('T', ' ').slice(0, 19);

  const pageType = meta.pageType || posts[0]?.pageType || 'posts';
  const archiveKindTitle = pageType === 'profile_reels' ? 'Reels ' : '帖子';
  const lines = [
    `# @${username} Instagram ${archiveKindTitle}归档`,
    '',
    `- **导出时间**：${nowStr} (UTC)`,
    `- **页面类型**：${pageType}`,
    `- **帖子总数**：${posts.length}`,
    `- **已保存媒体数**：${totalMediaFiles}`,
    ''
  ];

  // 若携带用户简介信息，则在归档文档头部一并展示
  if (meta.profileInfo) {
    const p = meta.profileInfo;
    lines.push('## 用户简介', '');
    if (meta.avatarLocalPath) {
      lines.push(renderMarkdownAvatar(meta.avatarLocalPath, username, imageWidth), '');
    }
    const statParts = [];
    if (p.postsCountText || (p.postsCount !== null && p.postsCount !== undefined)) {
      statParts.push(`帖子：${p.postsCountText || p.postsCount}`);
    }
    if (p.followersCountText || (p.followersCount !== null && p.followersCount !== undefined)) {
      statParts.push(`粉丝：${p.followersCountText || p.followersCount}`);
    }
    if (p.followingCountText || (p.followingCount !== null && p.followingCount !== undefined)) {
      statParts.push(`关注：${p.followingCountText || p.followingCount}`);
    }
    if (statParts.length > 0) {
      lines.push(`- **主页统计**：${statParts.join(' · ')}`);
    }
    if (p.bio) {
      lines.push('', formatCaptionBlock(p.bio));
    }
    if (Array.isArray(p.externalLinks) && p.externalLinks.length > 0) {
      lines.push('', ...p.externalLinks.map((u) => `- **外链**：[${u}](${u})`));
    }
    lines.push('');
  }

  for (const post of posts) {
    const timeLabel = post.publishedAt || post.date || '未知时间';
    lines.push('---', '');
    lines.push(`## ${post.order}. ${timeLabel} · ${post.shortcode}`);
    lines.push('');

    const infoParts = [`- **原帖链接**：[${post.shortcode}](${post.postUrl})`];
    if (post.isCollab) {
      // 展示去重后的联合创作者清单，并标注首位发起作者
      const primary = post.primaryAuthor || post.username;
      const seenAuthors = new Set();
      const allAuthors = [];
      for (const u of [primary, ...(post.coauthors || []), ...(post.collabPartners || [])]) {
        if (!u) {
          continue;
        }
        const lower = String(u).toLowerCase();
        if (!seenAuthors.has(lower)) {
          seenAuthors.add(lower);
          allAuthors.push(u);
        }
      }
      if (allAuthors.length > 0) {
        const formatted = allAuthors.map((u, idx) => (idx === 0 ? `@${u}（发起）` : `@${u}`));
        infoParts.push(`- **联合创作**：${formatted.join('、')}`);
      }
    }
    if (post.likeCount !== null && post.likeCount !== undefined) {
      infoParts.push(`- **点赞数**：${post.likeCount}`);
    }
    if (post.commentCount !== null && post.commentCount !== undefined) {
      infoParts.push(`- **评论数**：${post.commentCount}`);
    }
    if (post.location) {
      infoParts.push(`- **地点**：${post.location}`);
    }
    if (post.isPinned) {
      infoParts.push(`- **状态**：置顶帖`);
    }
    if (post.hashtags && post.hashtags.length > 0) {
      infoParts.push(`- **话题标签**：${post.hashtags.join(' ')}`);
    }
    lines.push(...infoParts, '');

    lines.push('### 帖子内容', '');
    lines.push(formatCaptionBlock(post.caption), '');

    lines.push('### 本地媒体', '');
    if (post.media.length === 0) {
      lines.push('_（无媒体附件）_', '');
      continue;
    }

    // 将连续已下载图片聚合成批次：多图使用自适应网格并排展示，避免竖屏长图连续霸屏
    let imageBatch = [];
    const flushImageBatch = () => {
      if (imageBatch.length === 0) {
        return;
      }
      if (imageWidth === 0) {
        for (const item of imageBatch) {
          lines.push(renderMarkdownImage(item.media, item.label, imageWidth, false), '');
        }
      } else if (imageBatch.length >= 2) {
        lines.push('<div style="display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-start;">');
        for (const item of imageBatch) {
          lines.push(`  ${renderMarkdownImage(item.media, item.label, imageWidth, true)}`);
        }
        lines.push('</div>', '');
      } else {
        const single = imageBatch[0];
        lines.push(renderMarkdownImage(single.media, single.label, imageWidth, false), '');
      }
      imageBatch = [];
    };

    post.media.forEach((m, mIdx) => {
      if (!m.downloaded || !m.localPath) {
        flushImageBatch();
        lines.push(`- ⚠️ 媒体 #${mIdx + 1} 下载失败（${m.error || '未知错误'}）`, '');
        return;
      }
      const relUrl = toMarkdownRelativeUrl(m.localPath);
      const fileName = m.localPath.split('/').pop() || m.localPath;
      if (m.ext === 'mp4') {
        flushImageBatch();
        lines.push(`- 🎬 本地视频：[${fileName}](${relUrl})`);
        lines.push('');
        lines.push(renderMarkdownVideo(m, imageWidth), '');
      } else {
        const label = m.isThumb ? `${post.shortcode}_${mIdx + 1}_封面` : `${post.shortcode}_${mIdx + 1}`;
        imageBatch.push({ media: m, label });
      }
    });
    flushImageBatch();
  }

  return lines.join('\n');
}
    return { toMarkdownRelativeUrl, buildPostsJson, buildProfileJson, normalizeMarkdownImageWidth, buildProfileMarkdown, buildPostsMarkdown };
  })();

  __mods["src/lib/zip.js"] = (function () {
/**
 * 纯 JavaScript 零依赖 UTF-8 STORE 模式 ZIP 打包器。
 * 遵循 PKZIP APPNOTE 规范（Method 0 无压缩存储 + IEEE 802.3 CRC32 + UTF-8 标志位 0x0800）。
 * 适用于图片（JPG）与视频（MP4）等已高度压缩媒体文件的极速低内存打包。
 */

const textEncoder = new TextEncoder();

/** 预计算标准 IEEE 802.3 CRC32 查找表（多项式 0xEDB88320） */
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

/**
 * 计算 Uint8Array 的标准 CRC32 校验和。
 *
 * @param {Uint8Array} bytes - 输入字节数组
 * @returns {number} 32 位无符号 CRC32 值
 */
function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 将 Date 对象转换为 MS-DOS 时间与日期字段（ZIP 规范要求）。
 *
 * @param {Date} date - 修改时间
 * @returns {{ dosTime: number, dosDate: number }}
 */
function toDosDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = Math.floor(d.getSeconds() / 2);

  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

/**
 * ZIP 归档增量构建器。
 */
class ZipBuilder {
  constructor() {
    /** 已打包的数据块列表（Local File Header + 文件字节），按写入顺序存放 */
    this._localChunks = [];
    /** 中央目录记录元数据 */
    this._entries = [];
    /** 当前累计偏移量（字节） */
    this._offset = 0;
  }

  /**
   * 获取当前已添加的文件数量。
   *
   * @returns {number}
   */
  get fileCount() {
    return this._entries.length;
  }

  /**
   * 向 ZIP 归档中添加一个文件。
   *
   * @param {string} relativePath - 归档内相对路径（使用 `/` 分隔，支持 UTF-8 中文）
   * @param {Uint8Array|ArrayBuffer} data - 文件二进制内容
   * @param {Date} [mtime=new Date()] - 文件修改时间
   */
  addFile(relativePath, data, mtime = new Date()) {
    const cleanPath = String(relativePath)
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');
    if (!cleanPath) {
      throw new Error('ZIP 文件路径不能为空');
    }

    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const nameBytes = textEncoder.encode(cleanPath);
    const fileCrc = crc32(bytes);
    const size = bytes.length;
    const { dosTime, dosDate } = toDosDateTime(mtime);

    // 构造 30 字节 Local File Header（签名 0x04034b50）
    const header = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x04034b50, true);  // Local file header signature
    view.setUint16(4, 20, true);          // 解压所需最低版本 2.0
    view.setUint16(6, 0x0800, true);      // Bit 11 = 1 表示文件名采用 UTF-8 编码
    view.setUint16(8, 0, true);           // Compression method = 0 (STORE 无压缩)
    view.setUint16(10, dosTime, true);    // 最后修改时间
    view.setUint16(12, dosDate, true);    // 最后修改日期
    view.setUint32(14, fileCrc, true);    // CRC-32
    view.setUint32(18, size, true);       // 压缩后大小（STORE 模式等于原始大小）
    view.setUint32(22, size, true);       // 未压缩大小
    view.setUint16(26, nameBytes.length, true); // 文件名长度
    view.setUint16(28, 0, true);          // Extra field 长度
    header.set(nameBytes, 30);

    const localHeaderOffset = this._offset;
    this._localChunks.push(header, bytes);
    this._offset += header.length + bytes.length;

    this._entries.push({
      nameBytes,
      fileCrc,
      size,
      dosTime,
      dosDate,
      localHeaderOffset
    });
  }

  /**
   * 构造中央目录与结束记录（EOCD），返回所有分片和总字节长度。
   *
   * @returns {{ parts: Uint8Array[], totalSize: number }}
   */
  _finalizeParts() {
    const centralChunks = [];
    let centralSize = 0;

    for (const entry of this._entries) {
      // 46 字节 Central Directory File Header（签名 0x02014b50）
      const cd = new Uint8Array(46 + entry.nameBytes.length);
      const view = new DataView(cd.buffer);
      view.setUint32(0, 0x02014b50, true);         // Central file header signature
      view.setUint16(4, 20, true);                 // Version made by (2.0)
      view.setUint16(6, 20, true);                 // Version needed to extract (2.0)
      view.setUint16(8, 0x0800, true);             // UTF-8 文件名标志位
      view.setUint16(10, 0, true);                 // Compression method = 0 (STORE)
      view.setUint16(12, entry.dosTime, true);     // 修改时间
      view.setUint16(14, entry.dosDate, true);     // 修改日期
      view.setUint32(16, entry.fileCrc, true);     // CRC-32
      view.setUint32(20, entry.size, true);        // 压缩后大小
      view.setUint32(24, entry.size, true);        // 未压缩大小
      view.setUint16(28, entry.nameBytes.length, true); // 文件名长度
      view.setUint16(30, 0, true);                 // Extra field 长度
      view.setUint16(32, 0, true);                 // File comment 长度
      view.setUint16(34, 0, true);                 // Disk number start
      view.setUint16(36, 0, true);                 // Internal file attributes
      view.setUint32(38, 0, true);                 // External file attributes
      view.setUint32(42, entry.localHeaderOffset, true); // Local header 相对偏移
      cd.set(entry.nameBytes, 46);

      centralChunks.push(cd);
      centralSize += cd.length;
    }

    // 22 字节 End of Central Directory Record（签名 0x06054b50）
    const eocd = new Uint8Array(22);
    const eocdView = new DataView(eocd.buffer);
    eocdView.setUint32(0, 0x06054b50, true);               // EOCD signature
    eocdView.setUint16(4, 0, true);                        // Number of this disk
    eocdView.setUint16(6, 0, true);                        // Disk where central directory starts
    eocdView.setUint16(8, this._entries.length, true);     // 本卷条目数
    eocdView.setUint16(10, this._entries.length, true);    // 总条目数
    eocdView.setUint32(12, centralSize, true);             // Central Directory 总字节数
    eocdView.setUint32(16, this._offset, true);            // Central Directory 起始偏移
    eocdView.setUint16(20, 0, true);                       // ZIP 注释长度

    const parts = [...this._localChunks, ...centralChunks, eocd];
    const totalSize = this._offset + centralSize + eocd.length;
    return { parts, totalSize };
  }

  /**
   * 打包为浏览器 Blob 对象（用于生成下载链接）。
   *
   * @returns {Blob}
   */
  buildBlob() {
    const { parts } = this._finalizeParts();
    return new Blob(parts, { type: 'application/zip' });
  }

  /**
   * 打包为单个连续 Uint8Array（用于 Node 测试或二进制写入）。
   *
   * @returns {Uint8Array}
   */
  buildUint8Array() {
    const { parts, totalSize } = this._finalizeParts();
    const out = new Uint8Array(totalSize);
    let pos = 0;
    for (const part of parts) {
      out.set(part, pos);
      pos += part.length;
    }
    return out;
  }
}
    return { crc32, ZipBuilder };
  })();

  __mods["src/content/ig-client.js"] = (function () {
/**
 * Instagram 同源接口客户端（运行在 https://www.instagram.com 内容脚本上下文中）。
 * 优先使用 2026 版 GraphQL 端点（/graphql/query & /api/graphql）与可用的 REST v1 端点，
 * 并内置页面脚本参数提取及基于 /api/v1/media/{pk}/info/ 的高可用兜底。
 */

const { DEFAULT_IG_APP_ID } = __mods["src/lib/constants.js"];
const { parseProfileHeaderText } = __mods["src/lib/profile-parser.js"];
const { extractShortcodeFromHref } = __mods["src/lib/route.js"];
const { shortcodeToMediaId } = __mods["src/lib/shortcode.js"];
/** 已知常用的 Polaris GraphQL 默认 doc_id（若后台已动态捕获新值则优先使用捕获值） */
const DEFAULT_POLARIS_DOC_IDS = {
  PolarisProfilePostsTabContentQuery_connection: '9310670392322965',
  PolarisProfileReelsTabContentQuery: '29460803340213850'
};

/** 休眠辅助函数 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 向后台 Service Worker 发送消息的 Promise 封装。
 *
 * @param {string} action - 消息动作名
 * @param {object} [payload={}] - 负载参数
 * @returns {Promise<any>} 后台返回 data 字段
 */
async function sendBgMessage(action, payload = {}) {
  const resp = await chrome.runtime.sendMessage({ action, payload });
  if (!resp) {
    throw new Error('后台服务无响应，请刷新页面后重试');
  }
  if (!resp.ok) {
    throw new Error(resp.error || '请求失败');
  }
  return resp.data;
}

/**
 * 从当前页面的 document.cookie 中读取 csrftoken。
 *
 * @returns {string}
 */
function readDocumentCsrfToken() {
  try {
    const match = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    return match ? decodeURIComponent(match[1]) : '';
  } catch {
    return '';
  }
}

/**
 * 从页面内嵌 <script> 标签提取 fb_dtsg、lsd 与可选的 userId。
 *
 * @param {string} [username] - 目标用户名
 * @returns {{ fbDtsg: string, lsd: string, userId: string|null }}
 */
function extractTokensFromPageScripts(username) {
  let fbDtsg = '';
  let lsd = '';
  let userId = null;

  try {
    const scripts = document.querySelectorAll('script');
    const escapedUser = username ? username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : null;
    const userMentionRe = escapedUser ? new RegExp(`"username"\\s*:\\s*"${escapedUser}"`, 'i') : null;
    const exactPatterns = [];
    if (escapedUser) {
      exactPatterns.push(new RegExp(`"id":"(\\d+)"[^}]{0,120}"username":"${escapedUser}"`, 'i'));
      exactPatterns.push(new RegExp(`"username":"${escapedUser}"[^}]{0,120}"(?:id|pk)":"(\\d+)"`, 'i'));
    }
    const genericIdPatterns = [/"profile_id":"(\d+)"/, /"target_id":"(\d+)"/];

    for (const sc of scripts) {
      const text = sc.textContent;
      if (!text || text.length < 20) {
        continue;
      }
      if (!fbDtsg) {
        const m = text.match(/"DTSGInitialData"[^}]*"token":"([^"]+)"/);
        if (m && m[1]) {
          fbDtsg = m[1];
        }
      }
      if (!lsd) {
        const m = text.match(/"LSD"[^}]*"token":"([^"]+)"/);
        if (m && m[1]) {
          lsd = m[1];
        }
      }
      if (!userId) {
        for (const re of exactPatterns) {
          const m = text.match(re);
          if (m && m[1]) {
            userId = m[1];
            break;
          }
        }
        // 仅当未传用户名，或脚本中确实提及了目标用户名时才允许使用通用 profile_id/target_id 兜底，防止 SPA 切换后读到旧用户
        if (!userId && (!userMentionRe || userMentionRe.test(text))) {
          for (const re of genericIdPatterns) {
            const m = text.match(re);
            if (m && m[1]) {
              userId = m[1];
              break;
            }
          }
        }
      }
    }
  } catch {
    // 忽略脚本提取异常
  }

  return { fbDtsg, lsd, userId };
}

/**
 * 组装同源请求头与缓存会话参数。
 *
 * @param {string} [username] - 目标用户名
 * @returns {Promise<{ headers: Record<string, string>, docIds: Record<string, string>, fbDtsg: string, lsd: string }>}
 */
async function getSessionContext(username) {
  let bgData = {};
  try {
    bgData = await sendBgMessage('get_ig_headers');
  } catch {
    bgData = {};
  }

  const bgHeaders = bgData?.headers || {};
  const pageTokens = extractTokensFromPageScripts(username);
  const csrf = readDocumentCsrfToken() || bgHeaders['x-csrftoken'] || '';

  const headers = {
    'x-ig-app-id': bgHeaders['x-ig-app-id'] || DEFAULT_IG_APP_ID,
    'x-requested-with': 'XMLHttpRequest'
  };

  if (bgHeaders['x-ig-www-claim']) {
    headers['x-ig-www-claim'] = bgHeaders['x-ig-www-claim'];
  }
  if (bgHeaders['x-asbd-id']) {
    headers['x-asbd-id'] = bgHeaders['x-asbd-id'];
  }
  if (bgHeaders['x-instagram-ajax']) {
    headers['x-instagram-ajax'] = bgHeaders['x-instagram-ajax'];
  }
  if (csrf) {
    headers['x-csrftoken'] = csrf;
  }

  const lsd = pageTokens.lsd || bgHeaders['x-fb-lsd'] || '';
  if (lsd) {
    headers['x-fb-lsd'] = lsd;
  }

  const fbDtsg = pageTokens.fbDtsg || bgHeaders['x-fb-dtsg-cache'] || '';
  const docIds = {
    ...DEFAULT_POLARIS_DOC_IDS,
    ...(bgData?.queryHashes?.docIds || {})
  };

  return { headers, docIds, fbDtsg, lsd };
}

/**
 * 在 Instagram 同源环境下发起带指数退避重试的 JSON 请求。
 *
 * @param {string} path - 相对路径（如 /api/v1/... 或 /graphql/query）
 * @param {object} [options={}] - fetch 选项（method、body、contentType、extraHeaders）
 * @param {number} [maxRetries=2] - 429/5xx 最大重试次数
 * @returns {Promise<{ ok: boolean, status: number, data?: any, error?: string }>}
 */
async function sameOriginFetchJson(path, options = {}, maxRetries = 2) {
  const { headers } = await getSessionContext();
  if (options.contentType) {
    headers['content-type'] = options.contentType;
  }
  if (options.extraHeaders) {
    Object.assign(headers, options.extraHeaders);
  }

  const init = {
    method: options.method || 'GET',
    credentials: 'include',
    headers
  };
  if (options.body !== undefined) {
    init.body = options.body;
  }

  let delay = 1200;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const resp = await fetch(path, init);
      if (resp.status === 200) {
        const ctype = (resp.headers.get('content-type') || '').toLowerCase();
        const text = await resp.text();
        if (ctype.includes('text/html') || text.trimStart().startsWith('<')) {
          return { ok: false, status: 200, error: '接口返回了 HTML 页面（可能未登录或触发跳转）' };
        }
        try {
          // 部分 Meta GraphQL 响应带有安全前缀 "for (;;);"
          const cleaned = text.startsWith('for (;;);') ? text.slice(9) : text;
          return { ok: true, status: 200, data: JSON.parse(cleaned) };
        } catch {
          return { ok: false, status: 200, error: '接口响应不是有效 JSON' };
        }
      }

      if (resp.status === 401 || resp.status === 403) {
        return {
          ok: false,
          status: resp.status,
          error: `访问受限（HTTP ${resp.status}），请确认已在当前浏览器登录 Instagram`
        };
      }

      if (resp.status === 404) {
        return { ok: false, status: 404, error: '目标内容不存在或接口返回 404' };
      }

      if ((resp.status === 429 || resp.status >= 500) && attempt < maxRetries) {
        await sleep(delay);
        delay *= 2;
        continue;
      }

      return { ok: false, status: resp.status, error: `Instagram 接口返回 HTTP ${resp.status}` };
    } catch (err) {
      if (attempt < maxRetries) {
        await sleep(delay);
        delay *= 2;
        continue;
      }
      return { ok: false, status: 0, error: err?.message || '网络请求异常' };
    }
  }

  return { ok: false, status: 0, error: '请求重试次数已耗尽' };
}

/**
 * 向 Instagram 2026 新版 GraphQL 端点（/graphql/query 优先，回退 /api/graphql）发送持久化查询。
 *
 * @param {{ friendlyName: string, docId: string, variables: object }} params
 * @returns {Promise<any|null>} 响应 JSON 中的 data 对象，失败返回 null
 */
async function postInstagramGraphql({ friendlyName, docId, variables }) {
  if (!docId) {
    return null;
  }
  const { fbDtsg, lsd } = await getSessionContext();
  const form = new URLSearchParams({
    fb_api_caller_class: 'RelayModern',
    fb_api_req_friendly_name: friendlyName,
    variables: JSON.stringify(variables),
    server_timestamps: 'true',
    doc_id: String(docId)
  });
  if (fbDtsg) {
    form.set('fb_dtsg', fbDtsg);
  }
  if (lsd) {
    form.set('lsd', lsd);
  }

  const body = form.toString();
  const extraHeaders = { 'x-fb-friendly-name': friendlyName };

  for (const endpoint of ['/graphql/query', '/api/graphql']) {
    const res = await sameOriginFetchJson(endpoint, {
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded',
      extraHeaders,
      body
    });
    if (res.ok && res.data?.data && !res.data?.errors?.length) {
      return res.data.data;
    }
  }
  return null;
}

/**
 * 从当前页面内嵌脚本中提取 userId。
 */
function extractUserIdFromPage(username) {
  return extractTokensFromPageScripts(username).userId;
}

/**
 * 从当前用户主页 DOM header 区域零请求提取用户简介、帖子数、粉丝/关注数、外部链接与头像地址。
 *
 * @param {string} [username] - 当前路由用户名
 * @returns {object|null}
 */
function extractUserProfileFromDom(username) {
  const header = document.querySelector('main header');
  if (!header) {
    return null;
  }

  const headerText = header.innerText || '';
  const links = Array.from(header.querySelectorAll('a')).map((a) => ({
    text: (a.innerText || '').trim(),
    href: a.href || ''
  }));

  // 优先查找头像图片（通常 alt 包含头像/profile picture 或尺寸为正方形）
  const imgs = Array.from(header.querySelectorAll('img')).filter((i) => i.src && !i.src.startsWith('data:'));
  const avatarImg =
    imgs.find((i) => /头像|頭貼|profile picture/i.test(i.alt || '')) ||
    imgs.find((i) => (i.naturalWidth || i.width || 0) >= 60) ||
    imgs[0];

  const resolvedUser = username || links.find((l) => l.text && !/粉丝|关注|帖子|followers|following/i.test(l.text))?.text || 'instagram';
  return parseProfileHeaderText({
    username: resolvedUser,
    headerText,
    links,
    avatarUrl: avatarImg?.src || ''
  });
}

/**
 * 获取目标用户的高清头像 URL 与可选用户资料（优先 DOM，其次单次低成本探测 API 与首帖回退）。
 *
 * @param {{ username?: string, userId?: string }} params
 * @returns {Promise<{ avatarUrl: string, username: string, biography?: string, postsCount?: number|null }>}
 */
async function getUserAvatarInfo({ username, userId }) {
  const domProfile = extractUserProfileFromDom(username);
  let avatarUrl = domProfile?.avatarUrl || '';
  let resolvedUser = domProfile?.username || username || 'instagram';
  let biography = domProfile?.bio || '';
  let postsCount = domProfile?.postsCount ?? null;

  let targetUserId = userId || extractUserIdFromPage(resolvedUser);
  if (!targetUserId && resolvedUser) {
    targetUserId = await resolveUserIdFallback(resolvedUser);
  }

  // 若拿到 userId，尝试单次（不重试 429）查询高清原图头像
  if (targetUserId) {
    const res = await sameOriginFetchJson(`/api/v1/users/${encodeURIComponent(targetUserId)}/info/`, {}, 0);
    const u = res.ok ? res.data?.user : null;
    if (u) {
      avatarUrl = u.hd_profile_pic_url_info?.url || u.profile_pic_url || avatarUrl;
      resolvedUser = u.username || resolvedUser;
      biography = u.biography || biography;
      if (typeof u.media_count === 'number') {
        postsCount = u.media_count;
      }
    }
  }

  // 若仍无头像，则通过网格首帖接口取 user.hd_profile_pic_url_info / profile_pic_url 兜底
  if (!avatarUrl) {
    const firstAnchor = document.querySelector('main a[href*="/p/"], main a[href*="/reel/"], main a[href*="/tv/"]');
    const parsed = firstAnchor ? extractShortcodeFromHref(firstAnchor.getAttribute('href') || '') : null;
    if (parsed?.shortcode) {
      try {
        const mediaRes = await getMediaByShortcode({ shortcode: parsed.shortcode });
        const owner = mediaRes?.item?.user || mediaRes?.item?.owner;
        if (owner) {
          avatarUrl = owner.hd_profile_pic_url_info?.url || owner.profile_pic_url || avatarUrl;
          resolvedUser = owner.username || resolvedUser;
        }
      } catch {
        // 忽略首帖反查异常
      }
    }
  }

  return { avatarUrl, username: resolvedUser, biography, postsCount };
}

/**
 * 在帖子对象中按用户名精准查找匹配的数字用户 ID（兼容主作者与 coauthor_producers 合创列表）。
 *
 * @param {object} rawNode - 帖子节点或包装对象
 * @param {string} [username] - 目标用户名
 * @returns {string|null} 匹配到的用户 ID
 */
function findUserIdByUsernameInItem(rawNode, username) {
  const item = rawNode?.media || rawNode?.node || rawNode;
  if (!item || typeof item !== 'object') {
    return null;
  }
  const target = username ? String(username).trim().toLowerCase() : '';
  const candidates = [];
  if (item.user) {
    candidates.push(item.user);
  }
  if (item.owner) {
    candidates.push(item.owner);
  }
  if (Array.isArray(item.coauthor_producers)) {
    candidates.push(...item.coauthor_producers);
  }

  if (target) {
    for (const u of candidates) {
      const uName = String(u?.username || '').trim().toLowerCase();
      const uid = u?.pk || u?.id;
      if (uName === target && uid) {
        return String(uid);
      }
    }
    return null;
  }

  const firstUid = item.user?.pk || item.user?.id || item.owner?.id;
  return firstUid ? String(firstUid) : null;
}

/**
 * 通过页面帖子网格前若干条短码调用 /api/v1/media/{pk}/info/ 反查目标用户的数字 userId。
 * 会优先校验主作者或合创列表中的用户名精确匹配，防止首帖为合创帖时取错他人 ID。
 *
 * @param {string} [username] - 用户名（用于精确校验）
 * @returns {Promise<string|null>}
 */
async function resolveUserIdFallback(username) {
  const fromScript = extractUserIdFromPage(username);
  if (fromScript) {
    return fromScript;
  }

  const anchors = Array.from(
    document.querySelectorAll('main a[href*="/p/"], main a[href*="/reel/"], main a[href*="/tv/"]')
  ).slice(0, 5);

  let anyUid = null;
  for (const a of anchors) {
    const parsed = extractShortcodeFromHref(a.getAttribute('href') || '');
    if (!parsed?.shortcode) {
      continue;
    }
    try {
      const res = await getMediaByShortcode({ shortcode: parsed.shortcode });
      const item = res?.item;
      if (!item) {
        continue;
      }
      const matchedUid = findUserIdByUsernameInItem(item, username);
      if (matchedUid) {
        return matchedUid;
      }
      if (!anyUid) {
        anyUid = findUserIdByUsernameInItem(item, '');
      }
    } catch {
      // 忽略单条反查异常，继续尝试下一条
    }
  }
  return username ? anyUid : anyUid;
}

/**
 * 获取用户基础资料与首页帖子第一页数据（若旧接口 404 则回退脚本/短码反查，不阻塞主流程）。
 *
 * @param {{ username: string }} params
 */
async function getUserProfile({ username }) {
  if (!username) {
    throw new Error('缺少用户名');
  }
  const encoded = encodeURIComponent(username);
  const res = await sameOriginFetchJson(`/api/v1/users/web_profile_info/?username=${encoded}`);
  if (res.ok && res.data?.data?.user?.id) {
    const user = res.data.data.user;
    const tl = user.edge_owner_to_timeline_media;
    return {
      userId: String(user.id),
      username: user.username || username,
      fullName: user.full_name || '',
      isPrivate: Boolean(user.is_private),
      postsCount: tl?.count ?? null,
      endCursor: tl?.page_info?.end_cursor || null,
      hasNextPage: Boolean(tl?.page_info?.has_next_page),
      edges: Array.isArray(tl?.edges) ? tl.edges : []
    };
  }

  // 尝试 GraphQL 获取第一页及用户信息
  const { docIds } = await getSessionContext(username);
  const gqlDocId =
    docIds.PolarisProfilePostsTabContentQuery_connection ||
    docIds.PolarisProfilePostsQuery;
  if (gqlDocId) {
    const gqlData = await postInstagramGraphql({
      friendlyName: 'PolarisProfilePostsTabContentQuery_connection',
      docId: gqlDocId,
      variables: {
        username,
        data: {
          count: 12,
          include_relationship_info: true,
          latest_besties_reel_media: true,
          latest_reel_media: true
        },
        __relay_internal__pv__PolarisFeedShareMenurelayprovider: false
      }
    });
    const conn = gqlData?.xdt_api__v1__feed__user_timeline_graphql_connection;
    if (conn && Array.isArray(conn.edges)) {
      let uid = null;
      for (const edge of conn.edges) {
        uid = findUserIdByUsernameInItem(edge?.node, username);
        if (uid) {
          break;
        }
      }
      return {
        userId: uid ? String(uid) : null,
        username,
        fullName: '',
        isPrivate: false,
        postsCount: null,
        endCursor: conn.page_info?.end_cursor || null,
        hasNextPage: Boolean(conn.page_info?.has_next_page && conn.page_info?.end_cursor),
        edges: conn.edges
      };
    }
  }

  // 再回退后台 Service Worker 试探，若依然不可用则交由调用方走网格兜底
  try {
    return await sendBgMessage('get_user_profile', { username });
  } catch {
    const fallbackId = await resolveUserIdFallback(username);
    return {
      userId: fallbackId,
      username,
      fullName: '',
      isPrivate: false,
      postsCount: null,
      endCursor: null,
      hasNextPage: false,
      edges: []
    };
  }
}

/**
 * 分页拉取用户时间线帖子（2026 Polaris GraphQL 优先 -> REST v1 -> 返回需要 DOM 网格兜底标识）。
 *
 * @param {{ username?: string, userId?: string, maxId?: string|null }} params
 */
async function getUserPosts({ username, userId, maxId }) {
  // 1. 优先尝试 Polaris GraphQL 端点
  if (username) {
    const { docIds } = await getSessionContext(username);
    const gqlDocId =
      docIds.PolarisProfilePostsTabContentQuery_connection ||
      docIds.PolarisProfilePostsQuery;

    if (gqlDocId) {
      const variables = {
        username,
        data: {
          count: 12,
          include_relationship_info: true,
          latest_besties_reel_media: true,
          latest_reel_media: true
        },
        __relay_internal__pv__PolarisFeedShareMenurelayprovider: false
      };
      if (maxId) {
        variables.after = maxId;
        variables.before = null;
        variables.first = 12;
        variables.last = null;
      }

      const gqlData = await postInstagramGraphql({
        friendlyName: 'PolarisProfilePostsTabContentQuery_connection',
        docId: gqlDocId,
        variables
      });
      const conn = gqlData?.xdt_api__v1__feed__user_timeline_graphql_connection;
      if (conn && Array.isArray(conn.edges)) {
        return {
          items: conn.edges,
          nextMaxId: conn.page_info?.end_cursor || null,
          hasNextPage: Boolean(conn.page_info?.has_next_page && conn.page_info?.end_cursor)
        };
      }
    }
  }

  // 2. 尝试 REST v1 同源接口
  const qs = maxId ? `?count=12&max_id=${encodeURIComponent(maxId)}` : '?count=12';
  if (username) {
    const res = await sameOriginFetchJson(`/api/v1/feed/user/${encodeURIComponent(username)}/username/${qs}`);
    if (res.ok && Array.isArray(res.data?.items)) {
      return {
        items: res.data.items,
        nextMaxId: res.data.next_max_id || null,
        hasNextPage: Boolean(res.data.more_available && res.data.next_max_id)
      };
    }
  }

  if (userId) {
    const res = await sameOriginFetchJson(`/api/v1/feed/user/${encodeURIComponent(userId)}/${qs}`);
    if (res.ok && Array.isArray(res.data?.items)) {
      return {
        items: res.data.items,
        nextMaxId: res.data.next_max_id || null,
        hasNextPage: Boolean(res.data.more_available && res.data.next_max_id)
      };
    }
  }

  // 3. 回退后台最后尝试，若仍失败则告知调度器启用 DOM 网格采集 + /api/v1/media/{pk}/info/
  try {
    return await sendBgMessage('get_user_posts', { username, userId, maxId });
  } catch {
    return { fallbackDomRequired: true, items: [], nextMaxId: null, hasNextPage: false };
  }
}

/**
 * 分页拉取用户的 Reels 视频列表（优先使用 2026 版 PolarisProfileReelsTabContentQuery GraphQL 分页）。
 *
 * @param {{ userId?: string|null, username?: string, maxId?: string|null }} params
 */
async function getUserReels({ userId, username, maxId }) {
  if (userId) {
    // 1. 优先尝试 PolarisProfileReelsTabContentQuery（返回含置顶顺序与完整分页游标的 Reels 列表）
    const { docIds } = await getSessionContext(username);
    const gqlDocId =
      docIds.PolarisProfileReelsTabContentQuery ||
      docIds.PolarisProfileReelsTabContentQuery_connection;

    if (gqlDocId) {
      const dataVars = {
        include_feed_video: true,
        page_size: 12,
        target_user_id: String(userId)
      };
      if (maxId) {
        dataVars.max_id = maxId;
      }
      const variables = {
        data: dataVars,
        user_id: String(userId),
        __relay_internal__pv__PolarisProductTagIndicatorEnabledrelayprovider: false,
        __relay_internal__pv__PolarisShortDramaEnabledrelayprovider: true
      };
      if (maxId) {
        variables.after = maxId;
        variables.before = null;
        variables.first = 12;
        variables.last = null;
      }

      const gqlData = await postInstagramGraphql({
        friendlyName: 'PolarisProfileReelsTabContentQuery',
        docId: gqlDocId,
        variables
      });
      const conn =
        gqlData?.fetch__XDTUserDict?.clips_connection ||
        gqlData?.xdt_api__v1__clips__user__connection_v2;
      if (conn && Array.isArray(conn.edges)) {
        return {
          items: conn.edges,
          nextMaxId: conn.page_info?.end_cursor || null,
          hasNextPage: Boolean(conn.page_info?.has_next_page && conn.page_info?.end_cursor),
          needsHydration: true
        };
      }
    }

    // 2. 回退旧版 POST /api/v1/clips/user/
    const params = new URLSearchParams({
      target_user_id: String(userId),
      page_size: '12',
      include_feed_video: 'true'
    });
    if (maxId) {
      params.set('max_id', maxId);
    }
    const res = await sameOriginFetchJson('/api/v1/clips/user/', {
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded',
      body: params.toString()
    });
    if (res.ok && Array.isArray(res.data?.items)) {
      const paging = res.data.paging_info || {};
      return {
        items: res.data.items,
        nextMaxId: paging.max_id || null,
        hasNextPage: Boolean(paging.more_available && paging.max_id),
        needsHydration: false
      };
    }
  }
  try {
    return await sendBgMessage('get_user_reels', { userId, maxId });
  } catch {
    return { fallbackDomRequired: true, items: [], nextMaxId: null, hasNextPage: false };
  }
}

/**
 * 分页拉取用户被标记（Tagged）的帖子列表。
 */
async function getUserTagged({ userId, maxId }) {
  if (userId) {
    const qs = maxId ? `?count=12&max_id=${encodeURIComponent(maxId)}` : '?count=12';
    const res = await sameOriginFetchJson(`/api/v1/usertags/${encodeURIComponent(userId)}/feed/${qs}`);
    if (res.ok && Array.isArray(res.data?.items)) {
      return {
        items: res.data.items,
        nextMaxId: res.data.next_max_id || null,
        hasNextPage: Boolean(res.data.more_available && res.data.next_max_id)
      };
    }
  }
  try {
    return await sendBgMessage('get_user_tagged', { userId, maxId });
  } catch {
    return { fallbackDomRequired: true, items: [], nextMaxId: null, hasNextPage: false };
  }
}

/**
 * 拉取指定用户的快拍（Stories），支持 Polaris GraphQL 优先及 REST 回退。
 */
async function getUserStories({ userId }) {
  if (userId) {
    const { docIds } = await getSessionContext();
    const storyDocId = docIds.PolarisStoriesV3ReelPageGalleryQuery;
    if (storyDocId) {
      const gqlData = await postInstagramGraphql({
        friendlyName: 'PolarisStoriesV3ReelPageGalleryQuery',
        docId: storyDocId,
        variables: { reel_ids_arr: [String(userId)] }
      });
      const edges = gqlData?.xdt_api__v1__feed__reels_media__connection?.edges;
      const reelNode = Array.isArray(edges) ? edges[0]?.node : gqlData?.xdt_api__v1__feed__reels_media?.reels_media?.[0];
      if (reelNode && Array.isArray(reelNode.items)) {
        return {
          items: reelNode.items,
          username: reelNode.user?.username || null
        };
      }
    }

    const id = encodeURIComponent(userId);
    let res = await sameOriginFetchJson(`/api/v1/feed/user/${id}/story/`);
    if (!res.ok) {
      res = await sameOriginFetchJson(`/api/v1/feed/reels_media/?reel_ids=${id}`);
    }
    if (res.ok && res.data) {
      const reel = res.data?.reel || (Array.isArray(res.data?.reels_media) ? res.data.reels_media[0] : null);
      if (reel) {
        return {
          items: Array.isArray(reel.items) ? reel.items : [],
          username: reel.user?.username || null
        };
      }
    }
  }
  return sendBgMessage('get_user_stories', { userId });
}

/**
 * 拉取用户全部精选集（Highlights）列表元数据。
 */
async function getHighlightsList({ userId }) {
  if (userId) {
    const res = await sameOriginFetchJson(`/api/v1/highlights/${encodeURIComponent(userId)}/highlights_tray/`);
    if (res.ok && Array.isArray(res.data?.tray)) {
      return {
        highlights: res.data.tray.map((h) => ({
          id: String(h.id || '').replace(/^highlight:/, ''),
          reelId: String(h.id || ''),
          title: h.title || 'Highlight'
        }))
      };
    }
  }
  return sendBgMessage('get_highlights_list', { userId });
}

/**
 * 批量拉取一个或多个精选集（Highlight）内的全部媒体条目。
 */
async function getHighlightItems({ highlightIds }) {
  if (Array.isArray(highlightIds) && highlightIds.length > 0) {
    const normalizedIds = highlightIds.map((raw) => {
      const s = String(raw);
      return s.startsWith('highlight:') ? s : `highlight:${s}`;
    });

    const { docIds } = await getSessionContext();
    const storyDocId = docIds.PolarisStoriesV3ReelPageGalleryQuery;
    if (storyDocId) {
      const gqlData = await postInstagramGraphql({
        friendlyName: 'PolarisStoriesV3ReelPageGalleryQuery',
        docId: storyDocId,
        variables: { reel_ids_arr: normalizedIds }
      });
      const edges = gqlData?.xdt_api__v1__feed__reels_media__connection?.edges;
      if (Array.isArray(edges) && edges.length > 0) {
        return { reels: edges.map((e) => e?.node).filter(Boolean) };
      }
    }

    const batchSize = 5;
    const allReels = [];
    let failed = false;
    for (let i = 0; i < normalizedIds.length; i += batchSize) {
      const slice = normalizedIds.slice(i, i + batchSize);
      const qs = slice.map((id) => `reel_ids=${encodeURIComponent(id)}`).join('&');
      const res = await sameOriginFetchJson(`/api/v1/feed/reels_media/?${qs}`);
      if (!res.ok || !res.data) {
        failed = true;
        break;
      }
      if (Array.isArray(res.data.reels_media)) {
        allReels.push(...res.data.reels_media);
      } else if (res.data.reels && typeof res.data.reels === 'object') {
        allReels.push(...Object.values(res.data.reels));
      }
    }

    if (!failed && allReels.length > 0) {
      return { reels: allReels };
    }
  }
  return sendBgMessage('get_highlight_items', { highlightIds });
}

/**
 * 根据帖子短码或媒体 PK 获取单个帖子的高清完整媒体信息。
 */
async function getMediaByShortcode({ shortcode, pk }) {
  const mediaPk = pk || (shortcode ? shortcodeToMediaId(shortcode) : null);

  if (mediaPk) {
    const res = await sameOriginFetchJson(`/api/v1/media/${encodeURIComponent(mediaPk)}/info/`);
    if (res.ok && Array.isArray(res.data?.items) && res.data.items.length > 0) {
      return { item: res.data.items[0] };
    }
  }

  if (shortcode) {
    const res = await sameOriginFetchJson(`/p/${encodeURIComponent(shortcode)}/?__a=1&__d=dis`);
    const item =
      (Array.isArray(res.data?.items) && res.data.items[0]) ||
      res.data?.graphql?.shortcode_media ||
      null;
    if (res.ok && item) {
      return { item };
    }
  }

  return sendBgMessage('get_media_by_shortcode', { shortcode, pk });
}

/**
 * 分页拉取全部已收藏帖子或指定收藏夹下的帖子。
 */
async function getSavedPosts({ collectionId, maxId }) {
  const cursor = maxId ? encodeURIComponent(maxId) : '';
  const path = collectionId
    ? `/api/v1/feed/collection/${encodeURIComponent(collectionId)}/posts/?max_id=${cursor}`
    : `/api/v1/feed/saved/posts/?max_id=${cursor}`;
  const res = await sameOriginFetchJson(path);
  if (res.ok && Array.isArray(res.data?.items)) {
    return {
      items: res.data.items,
      nextMaxId: res.data.next_max_id || null,
      hasNextPage: Boolean(res.data.more_available !== false && res.data.next_max_id)
    };
  }
  try {
    return await sendBgMessage('get_saved_posts', { collectionId, maxId });
  } catch {
    return { fallbackDomRequired: true, items: [], nextMaxId: null, hasNextPage: false };
  }
}

/**
 * 分页拉取音频关联的 Reels 视频列表。
 */
async function getAudioReels({ audioId, maxId }) {
  if (audioId) {
    const params = new URLSearchParams({
      audio_cluster_id: String(audioId),
      original_sound_audio_asset_id: String(audioId)
    });
    if (maxId) {
      params.set('max_id', maxId);
    }
    const res = await sameOriginFetchJson('/api/v1/clips/music/', {
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded',
      body: params.toString()
    });
    if (res.ok && Array.isArray(res.data?.items)) {
      const paging = res.data.paging_info || {};
      return {
        items: res.data.items,
        nextMaxId: paging.max_id || null,
        hasNextPage: Boolean(paging.more_available && paging.max_id)
      };
    }
  }
  try {
    return await sendBgMessage('get_audio_reels', { audioId, maxId });
  } catch {
    return { fallbackDomRequired: true, items: [], nextMaxId: null, hasNextPage: false };
  }
}
    return { sendBgMessage, extractUserIdFromPage, extractUserProfileFromDom, getUserAvatarInfo, resolveUserIdFallback, getUserProfile, getUserPosts, getUserReels, getUserTagged, getUserStories, getHighlightsList, getHighlightItems, getMediaByShortcode, getSavedPosts, getAudioReels };
  })();

  __mods["src/content/downloader.js"] = (function () {
/**
 * 批量与单帖下载调度器。
 * 负责分页抓取接口调用、AbortController 中断控制、并发媒体拉取及 ZIP/直下双模式落盘。
 */

const { DEFAULT_SETTINGS, STORAGE_KEYS } = __mods["src/lib/constants.js"];
const { buildPostsJson, buildPostsMarkdown, buildProfileJson, buildProfileMarkdown } = __mods["src/lib/exporter.js"];
const { createDeduplicator, renderArchiveName, renderFilePath, sanitizeSegment } = __mods["src/lib/filename.js"];
const { extractPostsAndMedia, filterItemsByDateRange, needsMediaHydration, unwrapItem } = __mods["src/lib/media-parser.js"];
const { extractShortcodeFromHref } = __mods["src/lib/route.js"];
const { mediaIdToShortcode } = __mods["src/lib/shortcode.js"];
const { ZipBuilder } = __mods["src/lib/zip.js"];
const { extractUserIdFromPage, extractUserProfileFromDom, getAudioReels, getHighlightItems, getHighlightsList, getMediaByShortcode, getSavedPosts, getUserAvatarInfo, getUserPosts, getUserProfile, getUserReels, getUserStories, getUserTagged, resolveUserIdFallback, sendBgMessage } = __mods["src/content/ig-client.js"];

/** 休眠辅助函数（支持 AbortSignal 立即中断） */
function sleepWithSignal(ms, signal) {
  if (!ms || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('任务已取消', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('任务已取消', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 抛出取消异常的统一检查函数 */
function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new DOMException('任务已取消', 'AbortError');
  }
}

/** 读取本地用户配置 */
async function loadSettings() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
  return { ...DEFAULT_SETTINGS, ...(stored[STORAGE_KEYS.SETTINGS] || {}) };
}

/** 保存本地用户配置 */
async function saveSettings(settings) {
  const merged = { ...DEFAULT_SETTINGS, ...settings };
  await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: merged });
  return merged;
}

/** 将 Base64 字符串解码为 Uint8Array */
function base64ToUint8Array(base64) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

/**
 * 下载单个媒体资源的二进制字节（优先直连 fetch，CORS 受限时自动回退到 Service Worker 代理）。
 *
 * @param {string} url - 媒体 CDN 链接
 * @param {AbortSignal} signal - 取消信号
 * @returns {Promise<Uint8Array>}
 */
async function fetchMediaBytes(url, signal) {
  throwIfAborted(signal);
  try {
    const resp = await fetch(url, { credentials: 'omit', signal });
    if (resp.ok) {
      const buf = await resp.arrayBuffer();
      return new Uint8Array(buf);
    }
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw err;
    }
    // 直连遇到跨域限制时继续尝试后台代理
  }

  throwIfAborted(signal);
  const proxyData = await sendBgMessage('fetch_media_base64', { url });
  return base64ToUint8Array(proxyData.base64);
}

/** 在页面中通过临时 <a download> 触发本地 Blob 归档保存 */
function triggerBlobDownload(blob, filename) {
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(blobUrl);
    a.remove();
  }, 60000);
}

/**
 * 根据路由对象准备并解析当前分页接口上下文（如自动查询 userId）。
 * 若 web_profile_info 受限或返回 404，自动从页面 DOM 脚本或首帖短码兜底提取 userId，
 * 不阻塞后续分页与 DOM 网格兜底流程。
 *
 * @param {object} route - parseInstagramRoute 返回的路由对象
 * @returns {Promise<object>} 包含 userId 等元数据的上下文
 */
async function resolveRouteContext(route) {
  const ctx = { ...route };
  if (ctx.username && !ctx.userId) {
    // 非主页帖子列表页（如 Reels / Tagged）优先本地或首帖反查 userId，避免无谓请求 404 的主页资料接口
    if (ctx.pageType !== 'profile_posts') {
      ctx.userId = extractUserIdFromPage(ctx.username);
      if (!ctx.userId) {
        ctx.userId = await resolveUserIdFallback(ctx.username);
      }
      if (ctx.userId) {
        return ctx;
      }
    }
    try {
      const profile = await getUserProfile({ username: ctx.username });
      ctx.userId = profile.userId;
      ctx.profile = profile;
    } catch {
      ctx.userId = null;
    }
    if (!ctx.userId) {
      ctx.userId = await resolveUserIdFallback(ctx.username);
    }
  }
  return ctx;
}

/**
 * 从当前可见页面帖子网格顺序采集短码（自动温和滚动以加载更多），用作接口受限或 doc_id 轮换时的万能兜底。
 * 当 targetCount 为 Infinity 时持续滚动采集全部可见帖子；若提供简介中的 expectedTotal，达到该总数即提前停止并上报真实进度。
 *
 * @param {{ targetCount?: number, expectedTotal?: number|null, onProgress?: (info: object) => void, signal?: AbortSignal }} params
 * @returns {Promise<string[]>} 按页面顺序排列的去重短码数组
 */
async function collectGridShortcodesFromDom({
  targetCount = Infinity,
  expectedTotal = null,
  pageType = '',
  onProgress,
  signal
}) {
  const seen = new Set();
  const ordered = [];
  const isReelsTab = pageType === 'profile_reels';

  const scanAnchors = (selector) => {
    let added = 0;
    const anchors = document.querySelectorAll(selector);
    for (const a of anchors) {
      const rect = a.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && (rect.width < 60 || rect.height < 60)) {
        continue;
      }
      const parsed = extractShortcodeFromHref(a.getAttribute('href') || '');
      if (parsed?.shortcode && !seen.has(parsed.shortcode)) {
        seen.add(parsed.shortcode);
        ordered.push(parsed.shortcode);
        added++;
      }
    }
    return added;
  };

  const scanCurrentDom = () => {
    if (isReelsTab) {
      // Reels 选项卡优先仅采集 /reel/ 网格卡片，若尚未命中再放宽到通用链接
      const reelsAdded = scanAnchors('main a[href*="/reel/"]');
      if (ordered.length > 0) {
        return reelsAdded;
      }
    }
    return scanAnchors('main a[href*="/p/"], main a[href*="/reel/"], main a[href*="/tv/"]');
  };

  const emitCollectProgress = () => {
    const unitLabel = isReelsTab ? 'Reels' : '帖子';
    const refTotal =
      targetCount !== Infinity
        ? targetCount
        : expectedTotal && expectedTotal > 0
          ? expectedTotal
          : 0;
    const msg = refTotal > 0
      ? `正在扫描页面网格：已发现 ${ordered.length} / 约 ${refTotal} 条${unitLabel}`
      : `正在扫描页面网格（已发现 ${ordered.length} 条${unitLabel}）...`;
    onProgress?.({
      phase: 'fetching',
      stageLabel: '步骤 1/3 · 采集列表',
      message: msg,
      completed: refTotal > 0 ? Math.min(ordered.length, refTotal) : 0,
      total: refTotal,
      indeterminate: refTotal === 0,
      succeeded: 0,
      failed: 0
    });
  };

  scanCurrentDom();
  emitCollectProgress();

  const stopTarget =
    targetCount !== Infinity
      ? targetCount
      : expectedTotal && expectedTotal > 0
        ? expectedTotal
        : Infinity;

  let noNewRounds = 0;
  const maxIdleRounds = targetCount === Infinity && expectedTotal ? 5 : 3;

  while (ordered.length < stopTarget && noNewRounds < maxIdleRounds) {
    throwIfAborted(signal);
    const prevHeight = document.documentElement.scrollHeight;
    window.scrollTo({ top: prevHeight, behavior: 'auto' });
    await sleepWithSignal(1350, signal);

    const added = scanCurrentDom();
    emitCollectProgress();

    if (added === 0 && document.documentElement.scrollHeight === prevHeight) {
      noNewRounds++;
    } else {
      noNewRounds = 0;
    }
  }

  return ordered;
}

/**
 * 在 DOM 网格兜底模式下，逐条通过 /api/v1/media/{pk}/info/ 获取完整帖子对象，并上报准确解析进度。
 *
 * @param {string[]} shortcodes - 待解析短码列表
 * @param {object} settings - 用户配置
 * @param {(info: object) => void} onProgress - 进度回调
 * @param {AbortSignal} signal - 取消信号
 * @returns {Promise<Array<object>>} 原始帖子对象数组
 */
async function fetchMediaItemsByShortcodes(shortcodes, settings, onProgress, signal) {
  const items = [];
  const total = shortcodes.length;
  for (let i = 0; i < total; i++) {
    throwIfAborted(signal);
    onProgress?.({
      phase: 'fetching',
      stageLabel: '步骤 2/3 · 解析帖子详情',
      message: `正在解析帖子详情 (${i + 1}/${total})：${shortcodes[i]}`,
      completed: i + 1,
      total,
      indeterminate: false,
      succeeded: 0,
      failed: 0
    });
    try {
      const detail = await getMediaByShortcode({ shortcode: shortcodes[i] });
      if (detail?.item) {
        items.push(detail.item);
      }
    } catch {
      // 单条失败不阻断整体批量采集
    }
    if (i < total - 1) {
      await sleepWithSignal(Math.min(450, settings.requestDelayMs), signal);
    }
  }
  return items;
}

/**
 * 为缺乏可播放视频流或时间戳的薄节点（如 PolarisProfileReelsTabContentQuery 网格节点）补充完整媒体详情。
 *
 * @param {Array<object>} rawItems - 原始条目数组
 * @param {object} settings - 用户配置
 * @param {(info: object) => void} [onProgress] - 进度回调
 * @param {AbortSignal} [signal] - 取消信号
 * @returns {Promise<Array<object>>} 补水后的原始条目数组
 */
async function hydrateThinMediaItems(rawItems, settings, onProgress, signal) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return [];
  }

  const thinIndices = [];
  rawItems.forEach((raw, idx) => {
    if (needsMediaHydration(raw)) {
      thinIndices.push(idx);
    }
  });

  if (thinIndices.length === 0) {
    return rawItems;
  }

  const output = [...rawItems];
  const total = thinIndices.length;
  for (let i = 0; i < total; i++) {
    throwIfAborted(signal);
    const targetIdx = thinIndices[i];
    const unwrapped = unwrapItem(output[targetIdx]) || {};
    const id = String(unwrapped.pk || unwrapped.id || '').split('_')[0] || '';
    const shortcode = unwrapped.code || unwrapped.shortcode || mediaIdToShortcode(id);

    onProgress?.({
      phase: 'fetching',
      stageLabel: '步骤 2/3 · 解析媒体详情',
      message: `正在获取完整视频与文案 (${i + 1}/${total})：${shortcode || id}`,
      completed: i + 1,
      total,
      indeterminate: false,
      succeeded: 0,
      failed: 0
    });

    if (shortcode) {
      try {
        const detail = await getMediaByShortcode({ shortcode });
        if (detail?.item) {
          output[targetIdx] = detail.item;
        }
      } catch {
        // 单条详情补水失败时保留原节点，尽量不阻断其余下载
      }
    }

    if (i < total - 1) {
      await sleepWithSignal(Math.min(450, settings.requestDelayMs), signal);
    }
  }

  return output;
}

/**
 * 根据当前页面类型拉取一页列表数据。
 *
 * @param {object} ctx - 已解析 userId 的路由上下文
 * @param {string|null} cursor - 上一页游标
 * @returns {Promise<{ items: any[], nextMaxId: string|null, hasNextPage: boolean, collectionName?: string }>}
 */
async function fetchFeedPage(ctx, cursor) {
  switch (ctx.pageType) {
    case 'profile_posts': {
      // 第一页优先复用 profile 接口已返回的 12 条数据，减少一次重复请求
      if (!cursor && ctx.profile && Array.isArray(ctx.profile.edges) && ctx.profile.edges.length > 0) {
        return {
          items: ctx.profile.edges,
          nextMaxId: ctx.profile.endCursor,
          hasNextPage: ctx.profile.hasNextPage
        };
      }
      return getUserPosts({
        username: ctx.username,
        userId: ctx.userId,
        maxId: cursor
      });
    }
    case 'profile_reels':
      return getUserReels({ userId: ctx.userId, username: ctx.username, maxId: cursor });
    case 'profile_tagged':
      return getUserTagged({ userId: ctx.userId, maxId: cursor });
    case 'saved_all':
      return getSavedPosts({ collectionId: null, maxId: cursor });
    case 'saved_collection':
      return getSavedPosts({ collectionId: ctx.collectionId, maxId: cursor });
    case 'audio':
      return getAudioReels({ audioId: ctx.audioId, maxId: cursor });
    default:
      throw new Error(`当前页面类型 (${ctx.pageType}) 不支持分页批量拉取`);
  }
}

/**
 * 通用媒体落盘执行器（支持 ZIP 打包模式、逐个直下模式，以及附加导出帖子 MD/JSON 内容）。
 *
 * @param {Array<object>} mediaList - 标准化媒体列表
 * @param {object} meta - 归档上下文元数据
 * @param {object} settings - 用户配置
 * @param {(info: object) => void} onProgress - 进度回调
 * @param {AbortSignal} signal - 取消信号
 * @param {Array<object>} [postRecords=[]] - 可选的帖子元数据列表（用于导出 MD/JSON）
 * @returns {Promise<{ succeeded: number, failedItems: Array<{ media: object, error: string }>, archiveName?: string }>}
 */
async function executeMediaDownload(mediaList, meta, settings, onProgress, signal, postRecords = []) {
  if (!Array.isArray(mediaList) || mediaList.length === 0) {
    throw new Error('未找到可下载的媒体文件');
  }

  const dedup = createDeduplicator();
  const tasks = mediaList.map((media) => ({
    media,
    path: dedup.allocate(renderFilePath(settings.fileTemplate, media))
  }));

  const postMap = new Map();
  for (const post of postRecords) {
    if (post && post._postKey) {
      post.media = [];
      postMap.set(post._postKey, post);
    }
  }

  const total = tasks.length;
  let completed = 0;
  let succeeded = 0;
  const failedItems = [];
  const zip = settings.downloadMode === 'zip' ? new ZipBuilder() : null;
  const taskResults = new Array(tasks.length);

  onProgress?.({
    phase: 'downloading',
    stageLabel: '步骤 3/3 · 下载媒体文件',
    message: `准备下载 ${total} 个媒体文件...`,
    completed: 0,
    total,
    indeterminate: false,
    succeeded: 0,
    failed: 0
  });

  // 控制并发度为 3，兼顾速度与浏览器/CDN 稳定性
  const concurrency = 3;
  let cursorIdx = 0;

  const worker = async () => {
    while (cursorIdx < tasks.length) {
      throwIfAborted(signal);
      const taskIdx = cursorIdx++;
      const current = tasks[taskIdx];
      try {
        if (settings.downloadMode === 'zip') {
          const bytes = await fetchMediaBytes(current.media.url, signal);
          const mtime = current.media.takenAt ? new Date(current.media.takenAt * 1000) : new Date();
          zip.addFile(current.path, bytes, mtime);
        } else {
          await sendBgMessage('download_file', {
            url: current.media.url,
            filename: current.path
          });
        }
        succeeded++;
        taskResults[taskIdx] = { downloaded: true, localPath: current.path, media: current.media };
      } catch (err) {
        if (err?.name === 'AbortError') {
          throw err;
        }
        const errMsg = err?.message || '下载失败';
        failedItems.push({
          media: current.media,
          error: errMsg
        });
        taskResults[taskIdx] = { downloaded: false, localPath: current.path, error: errMsg, media: current.media };
      } finally {
        completed++;
        onProgress?.({
          phase: 'downloading',
          stageLabel: '步骤 3/3 · 下载媒体文件',
          message: `正在下载 (${completed}/${total})：${current.path}`,
          completed,
          total,
          indeterminate: false,
          succeeded,
          failed: failedItems.length
        });
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  throwIfAborted(signal);

  // 按原始任务顺序将已去重后的真实落盘路径回填到对应的 postRecord.media
  for (const r of taskResults) {
    if (!r || !r.media?._postKey) {
      continue;
    }
    const post = postMap.get(r.media._postKey);
    if (post) {
      post.media.push({
        localPath: r.localPath,
        type: r.media.ext === 'mp4' ? 'video' : 'photo',
        ext: r.media.ext,
        width: r.media.width || 0,
        height: r.media.height || 0,
        isThumb: Boolean(r.media.isThumb),
        downloaded: r.downloaded,
        ...(r.error ? { error: r.error } : {})
      });
    }
  }

  const textEncoder = new TextEncoder();
  const exportFiles = [];
  let avatarLocalPath = null;

  // 若是“下载全部帖子”且存在用户简介，则一并保存用户头像与 profile.md / profile.json
  if (meta.includeProfileFiles && meta.profileInfo) {
    const safeUser = sanitizeSegment(meta.profileInfo.username || meta.username || 'instagram') || 'instagram';
    if (meta.profileInfo.avatarUrl) {
      try {
        const candidatePath = dedup.allocate(`${safeUser}/avatar.jpg`);
        if (settings.downloadMode === 'zip') {
          const avatarBytes = await fetchMediaBytes(meta.profileInfo.avatarUrl, signal);
          zip.addFile(candidatePath, avatarBytes, new Date());
          avatarLocalPath = candidatePath;
        } else {
          await sendBgMessage('download_file', {
            url: meta.profileInfo.avatarUrl,
            filename: candidatePath
          });
          avatarLocalPath = candidatePath;
        }
      } catch {
        // 头像拉取失败时不阻断主归档保存
      }
    }

    const fmt = settings.exportContentFormat || 'md';
    if (fmt === 'md' || fmt === 'both' || !settings.exportPostContent) {
      exportFiles.push({
        name: 'profile.md',
        mime: 'text/markdown;charset=utf-8',
        content: buildProfileMarkdown(meta.profileInfo, avatarLocalPath, {
          markdownImageWidth: settings.markdownImageWidth
        })
      });
    }
    if (fmt === 'json' || fmt === 'both') {
      exportFiles.push({
        name: 'profile.json',
        mime: 'application/json;charset=utf-8',
        content: buildProfileJson(meta.profileInfo, avatarLocalPath)
      });
    }
  }

  // 若开启“保存帖子内容”，生成 Markdown / JSON 文档
  const shouldExportContent = Boolean(settings.exportPostContent) && postRecords.length > 0;
  const exportFormat = settings.exportContentFormat || 'md';
  const enrichedMeta = {
    ...meta,
    avatarLocalPath,
    markdownImageWidth: settings.markdownImageWidth
  };

  if (shouldExportContent) {
    if (exportFormat === 'md' || exportFormat === 'both') {
      exportFiles.push({
        name: 'posts.md',
        mime: 'text/markdown;charset=utf-8',
        content: buildPostsMarkdown(postRecords, enrichedMeta)
      });
    }
    if (exportFormat === 'json' || exportFormat === 'both') {
      exportFiles.push({
        name: 'posts.json',
        mime: 'application/json;charset=utf-8',
        content: buildPostsJson(postRecords, enrichedMeta)
      });
    }
  }

  if (settings.downloadMode === 'zip') {
    if (zip.fileCount === 0) {
      throw new Error('所有文件均下载失败，未能生成 ZIP 压缩包');
    }
    for (const ef of exportFiles) {
      zip.addFile(ef.name, textEncoder.encode(ef.content), new Date());
    }
    onProgress?.({
      phase: 'packing',
      stageLabel: '打包归档中',
      message: `正在生成 ZIP 压缩包（共 ${zip.fileCount} 个文件）...`,
      completed: total,
      total,
      indeterminate: false,
      succeeded,
      failed: failedItems.length
    });
    const archiveName = renderArchiveName(settings.archiveTemplate, meta);
    const blob = zip.buildBlob();
    triggerBlobDownload(blob, archiveName);
    return { succeeded, failedItems, archiveName };
  }

  // 逐个直下模式下将导出内容一并触发保存
  if (exportFiles.length > 0) {
    const archiveStem = renderArchiveName(settings.archiveTemplate, meta).replace(/\.zip$/i, '');
    for (const ef of exportFiles) {
      const blob = new Blob([ef.content], { type: ef.mime });
      triggerBlobDownload(blob, `${archiveStem}_${ef.name}`);
    }
  }

  return { succeeded, failedItems };
}

/**
 * 模式零：一键下载当前页全部帖子（读取主页简介帖子数作为参考，同时保存用户简介与头像）。
 */
async function downloadAllPosts({ route, settings, onProgress, signal }) {
  const ctx = await resolveRouteContext(route);
  const domProfile = extractUserProfileFromDom(ctx.username);
  // 主页简介显示的是全账号总帖子数，仅适用于 posts 主流；Reels/Tagged 等子选项卡独立计数，不能套用
  const expectedTotal =
    ctx.pageType === 'profile_posts' ? domProfile?.postsCount || ctx.profile?.postsCount || null : null;
  const itemLabel = ctx.pageType === 'profile_reels' ? 'Reels' : '帖子';

  onProgress?.({
    phase: 'fetching',
    stageLabel: `步骤 1/3 · 采集${itemLabel}列表`,
    message: expectedTotal
      ? `正在检索全部${itemLabel}（简介标注约 ${expectedTotal} 条）...`
      : `正在检索全部${itemLabel}列表...`,
    completed: 0,
    total: expectedTotal || 0,
    indeterminate: !expectedTotal,
    succeeded: 0,
    failed: 0
  });

  let collectedRaw = [];
  let cursor = null;
  let hasNext = true;
  let useDomFallback = false;

  while (hasNext) {
    throwIfAborted(signal);
    const page = await fetchFeedPage(ctx, cursor);
    if (page.fallbackDomRequired && collectedRaw.length === 0) {
      useDomFallback = true;
      break;
    }
    if (!Array.isArray(page.items) || page.items.length === 0) {
      break;
    }
    collectedRaw.push(...page.items);
    onProgress?.({
      phase: 'fetching',
      stageLabel: `步骤 1/3 · 采集${itemLabel}列表`,
      message: expectedTotal
        ? `已获取 ${collectedRaw.length} / 约 ${expectedTotal} 条${itemLabel}...`
        : `已检索 ${collectedRaw.length} 条${itemLabel}，正在继续拉取...`,
      completed: expectedTotal ? Math.min(collectedRaw.length, expectedTotal) : 0,
      total: expectedTotal || 0,
      indeterminate: !expectedTotal,
      succeeded: 0,
      failed: 0
    });

    cursor = page.nextMaxId;
    hasNext = Boolean(page.hasNextPage && cursor);
    if (hasNext) {
      await sleepWithSignal(settings.requestDelayMs, signal);
    }
  }

  if (useDomFallback) {
    const domCodes = await collectGridShortcodesFromDom({
      targetCount: Infinity,
      expectedTotal,
      pageType: ctx.pageType,
      onProgress,
      signal
    });
    collectedRaw = await fetchMediaItemsByShortcodes(domCodes, settings, onProgress, signal);
  } else {
    collectedRaw = await hydrateThinMediaItems(collectedRaw, settings, onProgress, signal);
  }

  const { postRecords, mediaList } = extractPostsAndMedia(collectedRaw, {
    fallbackUsername: ctx.username || 'instagram',
    contextUsername: ctx.username || '',
    pageType: ctx.pageType,
    collectionName: ctx.collectionSlug || '',
    downloadVideoThumb: settings.downloadVideoThumb
  });

  // 补充用户简介头像 URL（尽量尝试获取高清原图）
  let profileInfo = domProfile;
  if (profileInfo && !profileInfo.avatarUrl) {
    try {
      const avatarData = await getUserAvatarInfo({ username: ctx.username, userId: ctx.userId });
      profileInfo = { ...profileInfo, avatarUrl: avatarData.avatarUrl || '' };
    } catch {
      // 忽略头像补充异常
    }
  }

  return executeMediaDownload(
    mediaList,
    {
      username: ctx.username || 'instagram',
      pageType: ctx.pageType,
      collectionName: ctx.collectionSlug || '',
      profileInfo,
      includeProfileFiles: Boolean(profileInfo)
    },
    settings,
    onProgress,
    signal,
    postRecords
  );
}

/**
 * 模式一：按顺序区间 [from, to]（1-based）批量下载。
 */
async function downloadBySequence({ route, from, to, settings, onProgress, signal }) {
  const start = Math.max(1, Number(from) || 1);
  const end = Math.max(start, Number(to) || start);
  const ctx = await resolveRouteContext(route);

  onProgress?.({ phase: 'fetching', message: '正在拉取帖子列表...', completed: 0, total: 0, succeeded: 0, failed: 0 });

  let collectedRaw = [];
  let cursor = null;
  let hasNext = true;
  let useDomFallback = false;

  while (hasNext && collectedRaw.length < end) {
    throwIfAborted(signal);
    const page = await fetchFeedPage(ctx, cursor);
    if (page.fallbackDomRequired && collectedRaw.length === 0) {
      useDomFallback = true;
      break;
    }
    if (!Array.isArray(page.items) || page.items.length === 0) {
      break;
    }
    collectedRaw.push(...page.items);
    onProgress?.({
      phase: 'fetching',
      message: `已获取 ${collectedRaw.length} 条帖子记录，目标范围 ${start}-${end}...`,
      completed: 0,
      total: 0,
      succeeded: 0,
      failed: 0
    });

    cursor = page.nextMaxId;
    hasNext = Boolean(page.hasNextPage && cursor);
    if (hasNext && collectedRaw.length < end) {
      await sleepWithSignal(settings.requestDelayMs, signal);
    }
  }

  // 若列表 API 全部受限或 doc_id 失效，则通过页面网格顺序采集短码并用 200 OK 的 /api/v1/media/{pk}/info/ 获取原图/原视频
  if (useDomFallback) {
    const domCodes = await collectGridShortcodesFromDom({
      targetCount: end,
      pageType: ctx.pageType,
      onProgress,
      signal
    });
    const slicedCodes = domCodes.slice(start - 1, end);
    collectedRaw = await fetchMediaItemsByShortcodes(slicedCodes, settings, onProgress, signal);
  } else {
    collectedRaw = collectedRaw.slice(start - 1, end);
    collectedRaw = await hydrateThinMediaItems(collectedRaw, settings, onProgress, signal);
  }

  const { postRecords, mediaList } = extractPostsAndMedia(collectedRaw, {
    fallbackUsername: ctx.username || 'instagram',
    contextUsername: ctx.username || '',
    pageType: ctx.pageType,
    collectionName: ctx.collectionSlug || '',
    downloadVideoThumb: settings.downloadVideoThumb
  });

  const profileInfo = ctx.username ? extractUserProfileFromDom(ctx.username) : null;
  return executeMediaDownload(
    mediaList,
    { username: ctx.username || 'instagram', pageType: ctx.pageType, collectionName: ctx.collectionSlug || '', profileInfo },
    settings,
    onProgress,
    signal,
    postRecords
  );
}

/**
 * 模式二：按日期区间 [fromDate, toDate]（YYYY-MM-DD）批量下载。
 */
async function downloadByDateRange({ route, fromDate, toDate, settings, onProgress, signal }) {
  const fromTs = Math.floor(new Date(`${fromDate}T00:00:00`).getTime() / 1000);
  const toTs = Math.floor(new Date(`${toDate}T23:59:59`).getTime() / 1000);
  if (Number.isNaN(fromTs) || Number.isNaN(toTs) || fromTs > toTs) {
    throw new Error('请选择有效的起止日期范围');
  }

  const ctx = await resolveRouteContext(route);
  onProgress?.({ phase: 'fetching', message: '正在按时间线检索帖子...', completed: 0, total: 0, succeeded: 0, failed: 0 });

  const matchedRaw = [];
  let cursor = null;
  let hasNext = true;
  let seenTotal = 0;
  let useDomFallback = false;

  while (hasNext) {
    throwIfAborted(signal);
    const page = await fetchFeedPage(ctx, cursor);
    if (page.fallbackDomRequired && seenTotal === 0) {
      useDomFallback = true;
      break;
    }
    if (!Array.isArray(page.items) || page.items.length === 0) {
      break;
    }

    // 若本页条目缺少发布时间或视频流（例如 Reels 选项卡 GraphQL 列表），先补水再按日期过滤
    const pageItems =
      page.needsHydration || page.items.some((it) => needsMediaHydration(it))
        ? await hydrateThinMediaItems(page.items, settings, onProgress, signal)
        : page.items;

    const { matched, shouldStopPaging } = filterItemsByDateRange(pageItems, fromTs, toTs, seenTotal);
    seenTotal += pageItems.length;
    matchedRaw.push(...matched);

    onProgress?.({
      phase: 'fetching',
      message: `已扫描 ${seenTotal} 条帖子，命中 ${matchedRaw.length} 条...`,
      completed: 0,
      total: 0,
      succeeded: 0,
      failed: 0
    });

    if (shouldStopPaging) {
      break;
    }

    cursor = page.nextMaxId;
    hasNext = Boolean(page.hasNextPage && cursor);
    if (hasNext) {
      await sleepWithSignal(settings.requestDelayMs, signal);
    }
  }

  if (useDomFallback) {
    const domCodes = await collectGridShortcodesFromDom({
      targetCount: 120,
      pageType: ctx.pageType,
      onProgress,
      signal
    });
    for (let i = 0; i < domCodes.length; i++) {
      throwIfAborted(signal);
      let detail = null;
      try {
        detail = await getMediaByShortcode({ shortcode: domCodes[i] });
      } catch {
        detail = null;
      }
      if (!detail?.item) {
        continue;
      }
      const { matched, shouldStopPaging } = filterItemsByDateRange([detail.item], fromTs, toTs, i);
      matchedRaw.push(...matched);
      onProgress?.({
        phase: 'fetching',
        message: `正在按日期核对帖子 (${i + 1}/${domCodes.length})，命中 ${matchedRaw.length} 条...`,
        completed: 0,
        total: 0,
        succeeded: 0,
        failed: 0
      });
      if (shouldStopPaging) {
        break;
      }
      if (i < domCodes.length - 1) {
        await sleepWithSignal(Math.min(500, settings.requestDelayMs), signal);
      }
    }
  }

  const { postRecords, mediaList } = extractPostsAndMedia(matchedRaw, {
    fallbackUsername: ctx.username || 'instagram',
    contextUsername: ctx.username || '',
    pageType: ctx.pageType,
    collectionName: ctx.collectionSlug || '',
    downloadVideoThumb: settings.downloadVideoThumb
  });

  const profileInfo = ctx.username ? extractUserProfileFromDom(ctx.username) : null;
  return executeMediaDownload(
    mediaList,
    { username: ctx.username || 'instagram', pageType: ctx.pageType, collectionName: ctx.collectionSlug || '', profileInfo },
    settings,
    onProgress,
    signal,
    postRecords
  );
}

/**
 * 模式三：下载用户在网格中勾选的多个帖子短码。
 */
async function downloadSelectedShortcodes({ shortcodes, route, settings, onProgress, signal }) {
  if (!Array.isArray(shortcodes) || shortcodes.length === 0) {
    throw new Error('请先在网格中至少勾选 1 个帖子');
  }

  const rawItems = [];
  for (let i = 0; i < shortcodes.length; i++) {
    throwIfAborted(signal);
    const code = shortcodes[i];
    onProgress?.({
      phase: 'fetching',
      message: `正在解析勾选帖子 (${i + 1}/${shortcodes.length}): ${code}`,
      completed: 0,
      total: 0,
      succeeded: 0,
      failed: 0
    });
    const res = await getMediaByShortcode({ shortcode: code });
    if (res?.item) {
      rawItems.push(res.item);
    }
    if (i < shortcodes.length - 1) {
      await sleepWithSignal(Math.min(600, settings.requestDelayMs), signal);
    }
  }

  const { postRecords, mediaList } = extractPostsAndMedia(rawItems, {
    fallbackUsername: route.username || 'instagram',
    contextUsername: route.username || '',
    pageType: route.pageType || 'selected',
    collectionName: route.collectionSlug || '',
    downloadVideoThumb: settings.downloadVideoThumb
  });

  const profileInfo = route.username ? extractUserProfileFromDom(route.username) : null;
  return executeMediaDownload(
    mediaList,
    { username: route.username || 'selected', pageType: 'selected', profileInfo },
    settings,
    onProgress,
    signal,
    postRecords
  );
}

/**
 * 从当前可见 DOM 节点做单帖媒体兜底提取（仅当后台接口返回受限时启用）。
 *
 * @param {HTMLElement|null} container - 帖子容器节点
 * @param {string} shortcode - 帖子短码
 * @returns {Array<object>}
 */
function fallbackExtractFromDom(container, shortcode) {
  const scope = container || document;
  const mediaList = [];
  const videos = Array.from(scope.querySelectorAll('video'));
  for (const v of videos) {
    const src = v.currentSrc || v.src;
    if (src && !src.startsWith('blob:')) {
      mediaList.push({
        url: src,
        ext: 'mp4',
        username: 'instagram',
        shortcode: shortcode || 'post',
        id: shortcode || 'post',
        takenAt: Math.floor(Date.now() / 1000),
        index: null,
        pageType: 'post',
        collectionName: '',
        isThumb: false
      });
    }
  }
  if (mediaList.length > 0) {
    return mediaList;
  }

  const imgs = Array.from(scope.querySelectorAll('img')).filter((img) => {
    const w = img.naturalWidth || img.width || 0;
    const alt = (img.alt || '').toLowerCase();
    return w >= 200 && !alt.includes('profile picture') && !alt.includes('头像');
  });

  if (imgs.length > 0) {
    // 选择尺寸最大的一张图
    imgs.sort((a, b) => (b.naturalWidth || 0) - (a.naturalWidth || 0));
    const best = imgs[0];
    if (best.src) {
      mediaList.push({
        url: best.src,
        ext: 'jpg',
        username: 'instagram',
        shortcode: shortcode || 'post',
        id: shortcode || 'post',
        takenAt: Math.floor(Date.now() / 1000),
        index: null,
        pageType: 'post',
        collectionName: '',
        isThumb: false
      });
    }
  }
  return mediaList;
}

/**
 * 模式四：下载单条帖子或当前页面帖子（支持 DOM 兜底）。
 */
async function downloadSinglePost({
  shortcode,
  route,
  settings,
  onProgress,
  signal,
  onlyCarouselIndex = null,
  domContainer = null
}) {
  onProgress?.({ phase: 'fetching', message: `正在解析帖子 ${shortcode}...`, completed: 0, total: 0, succeeded: 0, failed: 0 });
  let postRecords = [];
  let mediaList = [];
  try {
    const res = await getMediaByShortcode({ shortcode });
    const extracted = extractPostsAndMedia([res.item], {
      fallbackUsername: route?.username || 'instagram',
      contextUsername: route?.username || '',
      pageType: 'post',
      downloadVideoThumb: settings.downloadVideoThumb,
      onlyCarouselIndex
    });
    postRecords = extracted.postRecords;
    mediaList = extracted.mediaList;
  } catch (err) {
    mediaList = fallbackExtractFromDom(domContainer, shortcode);
    if (mediaList.length === 0) {
      throw err;
    }
  }

  const firstItem = mediaList[0] || {};
  const firstUser = firstItem.username || route?.username || 'instagram';
  return executeMediaDownload(
    mediaList,
    {
      username: firstUser,
      primaryAuthor: firstItem.primaryAuthor || firstUser,
      collabPartners: firstItem.collabPartners || [],
      pageType: 'post',
      shortcode
    },
    settings,
    onProgress,
    signal,
    postRecords
  );
}

/**
 * 模式五：下载当前用户全部快拍（Stories）或指定单条快拍。
 */
async function downloadStories({ route, onlyStoryId = null, settings, onProgress, signal }) {
  const ctx = await resolveRouteContext(route);
  if (!ctx.userId) {
    throw new Error('未能获取到目标用户 ID，请打开具体用户主页或快拍页面');
  }

  onProgress?.({ phase: 'fetching', message: `正在获取 @${ctx.username} 的快拍...`, completed: 0, total: 0, succeeded: 0, failed: 0 });
  const res = await getUserStories({ userId: ctx.userId });
  let items = res.items || [];

  if (onlyStoryId) {
    const filtered = items.filter((it) => String(it.pk || it.id || '').split('_')[0] === String(onlyStoryId));
    if (filtered.length > 0) {
      items = filtered;
    }
  }

  if (items.length === 0) {
    throw new Error('该用户当前没有可下载的快拍');
  }

  const { postRecords, mediaList } = extractPostsAndMedia(items, {
    fallbackUsername: ctx.username || res.username || 'instagram',
    contextUsername: ctx.username || '',
    pageType: 'stories',
    downloadVideoThumb: settings.downloadVideoThumb
  });

  return executeMediaDownload(
    mediaList,
    { username: ctx.username || res.username || 'stories', pageType: 'stories' },
    settings,
    onProgress,
    signal,
    postRecords
  );
}

/**
 * 模式六：下载单个精选集（Highlight）或用户全部精选集。
 */
async function downloadHighlights({ route, all = false, settings, onProgress, signal }) {
  const ctx = await resolveRouteContext(route);
  let targetList = [];

  if (!all && route.highlightId) {
    targetList = [{ id: route.highlightId, title: `Highlight_${route.highlightId}` }];
  } else {
    if (!ctx.userId) {
      throw new Error('请先打开某位用户的主页后再下载全部精选集');
    }
    onProgress?.({ phase: 'fetching', message: `正在读取 @${ctx.username} 的精选集列表...`, completed: 0, total: 0, succeeded: 0, failed: 0 });
    const listRes = await getHighlightsList({ userId: ctx.userId });
    targetList = listRes.highlights || [];
  }

  if (targetList.length === 0) {
    throw new Error('未找到可下载的精选集');
  }

  onProgress?.({
    phase: 'fetching',
    message: `正在拉取 ${targetList.length} 个精选集的媒体内容...`,
    completed: 0,
    total: 0,
    succeeded: 0,
    failed: 0
  });

  const titleById = new Map(targetList.map((h) => [String(h.id), h.title]));
  const itemsRes = await getHighlightItems({
    highlightIds: targetList.map((h) => h.id)
  });

  const postRecords = [];
  const mediaList = [];
  for (const reel of itemsRes.reels || []) {
    const cleanId = String(reel.id || '').replace(/^highlight:/, '');
    const title = reel.title || titleById.get(cleanId) || cleanId || 'Highlight';
    const ownerUsername = reel.user?.username || ctx.username || 'instagram';
    const extracted = extractPostsAndMedia(reel.items || [], {
      fallbackUsername: ownerUsername,
      contextUsername: ctx.username || '',
      pageType: 'highlights',
      collectionName: title,
      downloadVideoThumb: settings.downloadVideoThumb
    });
    postRecords.push(...extracted.postRecords);
    mediaList.push(...extracted.mediaList);
  }

  return executeMediaDownload(
    mediaList,
    { username: ctx.username || 'highlights', pageType: 'highlights' },
    settings,
    onProgress,
    signal,
    postRecords
  );
}

/**
 * 模式七：单独下载当前用户的高清头像图片。
 */
async function downloadUserAvatar({ route, onProgress, signal }) {
  if (!route?.username) {
    throw new Error('当前页面未识别到用户名，请在用户主页或快拍页使用');
  }
  onProgress?.({
    phase: 'fetching',
    stageLabel: '获取用户头像',
    message: `正在获取 @${route.username} 的高清头像...`,
    completed: 0,
    total: 1,
    indeterminate: true,
    succeeded: 0,
    failed: 0
  });

  const info = await getUserAvatarInfo({ username: route.username, userId: route.userId });
  if (!info.avatarUrl) {
    throw new Error('未能获取到该用户的头像地址');
  }
  throwIfAborted(signal);

  const safeUser = sanitizeSegment(info.username || route.username) || 'instagram';
  const filename = `${safeUser}/${safeUser}_avatar.jpg`;

  onProgress?.({
    phase: 'downloading',
    stageLabel: '保存头像文件',
    message: `正在保存头像：${filename}`,
    completed: 0,
    total: 1,
    indeterminate: false,
    succeeded: 0,
    failed: 0
  });

  try {
    await sendBgMessage('download_file', {
      url: info.avatarUrl,
      filename
    });
  } catch {
    const bytes = await fetchMediaBytes(info.avatarUrl, signal);
    const blob = new Blob([bytes], { type: 'image/jpeg' });
    triggerBlobDownload(blob, `${safeUser}_avatar.jpg`);
  }

  onProgress?.({
    phase: 'downloading',
    stageLabel: '已完成',
    message: `已保存 @${safeUser} 的头像：${filename}`,
    completed: 1,
    total: 1,
    indeterminate: false,
    succeeded: 1,
    failed: 0
  });

  return { succeeded: 1, failedItems: [] };
}
    return { sendBgMessage, loadSettings, saveSettings, executeMediaDownload, downloadAllPosts, downloadBySequence, downloadByDateRange, downloadSelectedShortcodes, downloadSinglePost, downloadStories, downloadHighlights, downloadUserAvatar };
  })();

  __mods["src/content/ui.js"] = (function () {
/**
 * 前台交互 UI 模块：悬浮触发按钮、主操作抽屉、设置弹窗、进度弹窗与网格勾选模式。
 * 所有 DOM 操作均使用安全的 textContent 与 createElement，不拼接危险 HTML。
 */

const { DEFAULT_SETTINGS, PREVIEW_SAMPLE_ITEM, STORAGE_KEYS, TEMPLATE_VARIABLES } = __mods["src/lib/constants.js"];
const { renderArchiveName, renderFilePath } = __mods["src/lib/filename.js"];
const { extractShortcodeFromHref, parseInstagramRoute } = __mods["src/lib/route.js"];
const { downloadAllPosts, downloadByDateRange, downloadBySequence, downloadHighlights, downloadSelectedShortcodes, downloadSinglePost, downloadStories, downloadUserAvatar, executeMediaDownload, loadSettings, saveSettings } = __mods["src/content/downloader.js"];
const { extractUserProfileFromDom } = __mods["src/content/ig-client.js"];
const SVG_NS = 'http://www.w3.org/2000/svg';

/** Markdown 导出图片显示尺寸可选挡位（与设置弹窗、面板快捷区共享） */
const MARKDOWN_IMAGE_WIDTH_OPTIONS = [
  { value: '280', label: 'Markdown 图片尺寸：紧凑小图 (280px)' },
  { value: '360', label: 'Markdown 图片尺寸：适中 (360px，推荐)' },
  { value: '480', label: 'Markdown 图片尺寸：较大预览 (480px)' },
  { value: '0', label: 'Markdown 图片尺寸：原始大小 (![]() 语法)' }
];

/** 构建 Markdown 图片显示尺寸下拉选择框 */
function createMarkdownWidthSelect() {
  const select = el('select', 'igmd-input');
  for (const optDef of MARKDOWN_IMAGE_WIDTH_OPTIONS) {
    const opt = el('option', '', optDef.label);
    opt.value = optDef.value;
    select.appendChild(opt);
  }
  return select;
}

/** 构建简洁描边风格的下载 SVG 图标（2px 描边，继承 currentColor） */
function createDownloadSvg(size = 24) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M12 3v12m0 0l-4.5-4.5M12 15l4.5-4.5M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2');
  svg.appendChild(path);
  return svg;
}

/** 创建带类名与文本内容的 DOM 辅助函数 */
function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== '') {
    node.textContent = text;
  }
  return node;
}

/** 格式化当天 YYYY-MM-DD 字符串 */
function todayDateStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 检测 Instagram 当前界面是否为深色背景 */
function detectInstagramDarkTheme() {
  const bg = getComputedStyle(document.body).backgroundColor;
  const match = bg && bg.match(/\d+/g);
  if (match && match.length >= 3) {
    const [r, g, b] = match.map(Number);
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return luminance < 0.45;
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches || false;
}

/**
 * IG 下载助手 UI 控制器。
 */
class DownloaderUI {
  constructor() {
    this.root = null;
    this.fab = null;
    this.fabBadge = null;
    this.drawer = null;
    this.drawerBody = null;
    this.selectBar = null;
    this.selectCountEl = null;

    this.settingsModal = null;
    this.progressModal = null;

    this.isDrawerOpen = false;
    this.isSelectMode = false;
    this.selectedShortcodes = new Set();
    this.currentRoute = parseInstagramRoute(location.pathname, location.search);
    this.settings = { ...DEFAULT_SETTINGS };

    this.activeAbortController = null;
    this.lastFailedState = null;
    this.gridObserver = null;
    this.quickBtnObserver = null;
  }

  /** 初始化根节点、主题同步与交互组件 */
  async mount() {
    if (this.root) {
      return;
    }
    this.settings = await loadSettings();

    this.root = el('div', 'igmd-root');
    this.syncTheme();

    await this.buildFab();
    this.buildDrawer();
    this.buildSelectBar();
    this.buildSettingsModal();
    this.buildProgressModal();

    // 挂载到 body 头部，使低层级的悬浮按钮在官方弹窗弹出时自然退居遮罩下方
    document.body.prepend(this.root);
    this.refreshRouteUI();
    this.startQuickButtonObserver();
  }

  /** 根据 Instagram 页面亮度同步深浅色变量 */
  syncTheme() {
    if (!this.root) {
      return;
    }
    this.root.classList.toggle('igmd-dark', detectInstagramDarkTheme());
  }

  /** 创建右下角悬浮触发按钮（仿“消息”胶囊造型且颜色区分，支持自动对齐原生“消息”上方与拖拽记忆） */
  async buildFab() {
    this.fab = el('button', 'igmd-fab');
    this.fab.type = 'button';
    this.fab.title = '点击展开下载面板；按住可拖拽位置';

    const iconWrap = el('span', 'igmd-fab-icon');
    iconWrap.appendChild(createDownloadSvg(20));
    const labelEl = el('span', 'igmd-fab-label', 'IG 下载');
    this.fabBadge = el('span', 'igmd-fab-badge', '就绪');
    this.fab.append(iconWrap, labelEl, this.fabBadge);

    let hasCustomPos = false;
    try {
      const saved = await chrome.storage.local.get(STORAGE_KEYS.FAB_POS);
      const pos = saved[STORAGE_KEYS.FAB_POS];
      if (pos && typeof pos.bottom === 'number' && typeof pos.right === 'number') {
        hasCustomPos = true;
        this.fab.style.bottom = `${Math.max(12, pos.bottom)}px`;
        this.fab.style.right = `${Math.max(12, pos.right)}px`;
      }
    } catch {
      // 忽略本地坐标读取异常
    }

    this.hasCustomFabPos = hasCustomPos;

    let dragging = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let startRight = 47;
    let startBottom = 100;

    this.fab.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) {
        return;
      }
      dragging = true;
      moved = false;
      startX = e.clientX;
      startY = e.clientY;
      const rect = this.fab.getBoundingClientRect();
      startRight = window.innerWidth - rect.right;
      startBottom = window.innerHeight - rect.bottom;
      this.fab.setPointerCapture?.(e.pointerId);
    });

    this.fab.addEventListener('pointermove', (e) => {
      if (!dragging) {
        return;
      }
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!moved && Math.hypot(dx, dy) > 5) {
        moved = true;
        this.fab.classList.add('igmd-dragging');
      }
      if (!moved) {
        return;
      }
      const maxRight = Math.max(12, window.innerWidth - this.fab.offsetWidth - 12);
      const maxBottom = Math.max(12, window.innerHeight - this.fab.offsetHeight - 12);
      const nextRight = Math.min(maxRight, Math.max(12, startRight - dx));
      const nextBottom = Math.min(maxBottom, Math.max(12, startBottom - dy));
      this.fab.style.right = `${Math.round(nextRight)}px`;
      this.fab.style.bottom = `${Math.round(nextBottom)}px`;
    });

    const endDrag = async () => {
      if (!dragging) {
        return;
      }
      dragging = false;
      this.fab.classList.remove('igmd-dragging');
      if (moved) {
        this.hasCustomFabPos = true;
        const right = parseFloat(this.fab.style.right) || 47;
        const bottom = parseFloat(this.fab.style.bottom) || 100;
        try {
          await chrome.storage.local.set({ [STORAGE_KEYS.FAB_POS]: { right, bottom } });
        } catch {
          // 忽略位置写入异常
        }
      }
    };

    this.fab.addEventListener('pointerup', endDrag);
    this.fab.addEventListener('pointercancel', endDrag);
    this.fab.addEventListener('click', (e) => {
      if (moved) {
        e.preventDefault();
        e.stopPropagation();
        moved = false;
        return;
      }
      this.toggleDrawer();
    });

    this.root.appendChild(this.fab);
    if (!hasCustomPos) {
      // 延迟对齐，等待 Instagram 页面“消息”按钮渲染到位
      setTimeout(() => this.alignFabAboveMessages(), 500);
    }
  }

  /** 若用户未手动拖动位置，自动将悬浮按钮对齐到页面右下角原生“消息”按钮正上方 */
  alignFabAboveMessages() {
    if (!this.fab || this.hasCustomFabPos) {
      return;
    }
    const candidates = document.querySelectorAll('div[role="button"], button, a');
    for (const node of candidates) {
      const text = (node.innerText || '').trim();
      if (text !== '消息' && text !== 'Messages') {
        continue;
      }
      const r = node.getBoundingClientRect();
      if (r.width >= 120 && r.bottom > window.innerHeight - 140) {
        // 使用 documentElement.clientWidth 计算不含垂直滚动条的可视区宽度，实现右边缘严丝合缝对齐
        const viewportW = document.documentElement.clientWidth || window.innerWidth;
        const viewportH = document.documentElement.clientHeight || window.innerHeight;
        const right = Math.max(16, Math.round(viewportW - r.right));
        const bottom = Math.max(92, Math.round(viewportH - r.top + 12));
        this.fab.style.right = `${right}px`;
        this.fab.style.bottom = `${bottom}px`;
        return;
      }
    }
  }

  /** 创建右侧滑出主操作面板 */
  buildDrawer() {
    this.drawer = el('div', 'igmd-drawer igmd-hidden');

    const header = el('div', 'igmd-drawer-header');
    const brand = el('div', 'igmd-brand');
    brand.appendChild(el('span', 'igmd-brand-dot'));
    brand.appendChild(el('span', '', 'IG 批量下载助手'));

    const actions = el('div', 'igmd-header-actions');
    const settingsBtn = el('button', 'igmd-icon-btn', '⚙');
    settingsBtn.type = 'button';
    settingsBtn.title = '下载设置与命名模板';
    settingsBtn.addEventListener('click', () => this.openSettingsModal());

    const closeBtn = el('button', 'igmd-icon-btn', '✕');
    closeBtn.type = 'button';
    closeBtn.title = '收起面板';
    closeBtn.addEventListener('click', () => this.toggleDrawer(false));

    actions.append(settingsBtn, closeBtn);
    header.append(brand, actions);

    this.drawerBody = el('div', 'igmd-drawer-body');
    this.drawer.append(header, this.drawerBody);
    this.root.appendChild(this.drawer);
  }

  /** 创建网格勾选模式下的底部浮动操作条 */
  buildSelectBar() {
    this.selectBar = el('div', 'igmd-select-bar igmd-hidden');
    this.selectCountEl = el('span', '', '已选 0 个帖子');
    this.selectCountEl.style.fontWeight = '600';

    const selectVisibleBtn = el('button', 'igmd-btn igmd-btn-secondary', '全选当前可见');
    selectVisibleBtn.type = 'button';
    selectVisibleBtn.addEventListener('click', () => this.selectAllVisibleGridPosts());

    const clearBtn = el('button', 'igmd-btn igmd-btn-secondary', '清空');
    clearBtn.type = 'button';
    clearBtn.addEventListener('click', () => this.clearSelectedPosts());

    const dlBtn = el('button', 'igmd-btn igmd-btn-primary', '下载所选');
    dlBtn.type = 'button';
    dlBtn.addEventListener('click', () => {
      this.runTask('下载已勾选帖子', (onProgress, signal) =>
        downloadSelectedShortcodes({
          shortcodes: Array.from(this.selectedShortcodes),
          route: this.currentRoute,
          settings: this.settings,
          onProgress,
          signal
        })
      );
    });

    const exitBtn = el('button', 'igmd-btn igmd-btn-secondary', '退出勾选');
    exitBtn.type = 'button';
    exitBtn.addEventListener('click', () => {
      this.setSelectMode(false);
      this.refreshRouteUI();
    });

    this.selectBar.append(this.selectCountEl, selectVisibleBtn, clearBtn, dlBtn, exitBtn);
    this.root.appendChild(this.selectBar);
  }

  /** 创建设置弹窗 */
  buildSettingsModal() {
    const backdrop = el('div', 'igmd-modal-backdrop igmd-hidden');
    const modal = el('div', 'igmd-modal');

    const header = el('div', 'igmd-modal-header');
    header.appendChild(el('span', '', '下载设置与命名模板'));
    const closeBtn = el('button', 'igmd-icon-btn', '✕');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => backdrop.classList.add('igmd-hidden'));
    header.appendChild(closeBtn);

    const body = el('div', 'igmd-modal-body');

    // 1. 下载模式选择
    const modeField = el('div');
    modeField.appendChild(el('label', 'igmd-field-label', '下载保存模式'));
    const modeSelect = el('select', 'igmd-input');
    const optZip = el('option', '', '打包为单个 ZIP 压缩包（推荐批量下载）');
    optZip.value = 'zip';
    const optDirect = el('option', '', '调用浏览器逐个直接保存');
    optDirect.value = 'direct';
    modeSelect.append(optZip, optDirect);
    modeField.appendChild(modeSelect);

    // 2. 文件命名模板 + 变量芯片 + 实时预览
    const fileField = el('div');
    fileField.appendChild(el('label', 'igmd-field-label', '单文件命名模板（使用 / 可分文件夹）'));
    const fileInput = el('input', 'igmd-input');
    const filePreview = el('div', 'igmd-preview-box');
    const chipsBox = el('div', 'igmd-chips');
    for (const v of TEMPLATE_VARIABLES) {
      const chip = el('button', 'igmd-chip', `${v.label} ${v.token}`);
      chip.type = 'button';
      chip.addEventListener('click', () => {
        fileInput.value = `${fileInput.value}${fileInput.value.endsWith('/') || fileInput.value.endsWith('_') || !fileInput.value ? '' : '_'}${v.token}`;
        updatePreviews();
      });
      chipsBox.appendChild(chip);
    }
    fileField.append(fileInput, chipsBox, filePreview);

    // 3. 压缩包命名模板 + 实时预览
    const archiveField = el('div');
    archiveField.appendChild(el('label', 'igmd-field-label', 'ZIP 压缩包命名模板'));
    const archiveInput = el('input', 'igmd-input');
    const archivePreview = el('div', 'igmd-preview-box');
    archiveField.append(archiveInput, archivePreview);

    // 4. 开关选项与请求间隔
    const optsField = el('div');
    const thumbRow = el('label', 'igmd-row');
    const thumbChk = el('input');
    thumbChk.type = 'checkbox';
    thumbRow.append(thumbChk, el('span', '', '下载视频时同时保存封面图 (.jpg)'));

    const carouselRow = el('label', 'igmd-row');
    const carouselChk = el('input');
    carouselChk.type = 'checkbox';
    carouselRow.append(carouselChk, el('span', '', '帖子内快捷下载按钮自动下载轮播全部媒体'));

    const quickRow = el('label', 'igmd-row');
    const quickChk = el('input');
    quickChk.type = 'checkbox';
    quickRow.append(quickChk, el('span', '', '在帖子与快拍页面显示快捷下载按钮'));

    // 导出帖子文案与元数据选项
    const exportRow = el('label', 'igmd-row');
    const exportChk = el('input');
    exportChk.type = 'checkbox';
    exportRow.append(exportChk, el('span', '', '同时保存帖子内容（文案/发布时间/链接）'));

    const exportFmtLabel = el('label', 'igmd-field-label', '帖子内容导出格式');
    exportFmtLabel.style.marginTop = '6px';
    const exportFmtSelect = el('select', 'igmd-input');
    const fmtMd = el('option', '', 'Markdown (.md，自动引用打包的本地图片/视频)');
    fmtMd.value = 'md';
    const fmtJson = el('option', '', 'JSON (.json，结构化元数据与本地文件路径)');
    fmtJson.value = 'json';
    const fmtBoth = el('option', '', '同时导出 Markdown + JSON');
    fmtBoth.value = 'both';
    exportFmtSelect.append(fmtMd, fmtJson, fmtBoth);

    const mdWidthLabel = el('label', 'igmd-field-label', 'Markdown 图片显示尺寸');
    mdWidthLabel.style.marginTop = '6px';
    const mdImgWidthSelect = createMarkdownWidthSelect();

    const delayLabel = el('label', 'igmd-field-label');
    delayLabel.style.marginTop = '8px';
    const delayInput = el('input', 'igmd-input');
    delayInput.type = 'range';
    delayInput.min = '400';
    delayInput.max = '4000';
    delayInput.step = '200';
    const syncDelayLabel = () => {
      delayLabel.textContent = `翻页请求间隔：${delayInput.value} ms（适当调大可避免被限流）`;
    };
    delayInput.addEventListener('input', syncDelayLabel);

    optsField.append(
      thumbRow,
      carouselRow,
      quickRow,
      exportRow,
      exportFmtLabel,
      exportFmtSelect,
      mdWidthLabel,
      mdImgWidthSelect,
      delayLabel,
      delayInput
    );
    body.append(modeField, fileField, archiveField, optsField);

    const updatePreviews = () => {
      filePreview.textContent = `示例路径：${renderFilePath(fileInput.value, PREVIEW_SAMPLE_ITEM)}`;
      archivePreview.textContent = `示例压缩包：${renderArchiveName(archiveInput.value, PREVIEW_SAMPLE_ITEM)}`;
    };
    fileInput.addEventListener('input', updatePreviews);
    archiveInput.addEventListener('input', updatePreviews);

    const footer = el('div', 'igmd-modal-footer');
    const resetBtn = el('button', 'igmd-btn igmd-btn-secondary', '恢复默认');
    resetBtn.type = 'button';
    resetBtn.style.width = 'auto';
    resetBtn.addEventListener('click', async () => {
      fillValues(DEFAULT_SETTINGS);
      this.hasCustomFabPos = false;
      if (this.fab) {
        this.fab.style.right = '47px';
        this.fab.style.bottom = '100px';
      }
      try {
        await chrome.storage.local.remove(STORAGE_KEYS.FAB_POS);
      } catch {
        // 忽略重置坐标异常
      }
      this.alignFabAboveMessages();
    });

    const cancelBtn = el('button', 'igmd-btn igmd-btn-secondary', '取消');
    cancelBtn.type = 'button';
    cancelBtn.style.width = 'auto';
    cancelBtn.addEventListener('click', () => backdrop.classList.add('igmd-hidden'));

    const saveBtn = el('button', 'igmd-btn igmd-btn-primary', '保存设置');
    saveBtn.type = 'button';
    saveBtn.style.width = 'auto';
    saveBtn.addEventListener('click', async () => {
      const parsedWidth = Number(mdImgWidthSelect.value);
      this.settings = await saveSettings({
        downloadMode: modeSelect.value,
        fileTemplate: fileInput.value.trim() || DEFAULT_SETTINGS.fileTemplate,
        archiveTemplate: archiveInput.value.trim() || DEFAULT_SETTINGS.archiveTemplate,
        downloadVideoThumb: thumbChk.checked,
        carouselDownloadAll: carouselChk.checked,
        showQuickButtons: quickChk.checked,
        exportPostContent: exportChk.checked,
        exportContentFormat: exportFmtSelect.value,
        markdownImageWidth: Number.isFinite(parsedWidth) ? parsedWidth : DEFAULT_SETTINGS.markdownImageWidth,
        requestDelayMs: Number(delayInput.value) || DEFAULT_SETTINGS.requestDelayMs
      });
      backdrop.classList.add('igmd-hidden');
      this.refreshRouteUI();
      if (!this.settings.showQuickButtons) {
        document.querySelectorAll('.igmd-quick-btn, .igmd-story-quick-btn').forEach((n) => n.remove());
      }
    });

    footer.append(resetBtn, cancelBtn, saveBtn);
    modal.append(header, body, footer);
    backdrop.appendChild(modal);
    this.root.appendChild(backdrop);

    const fillValues = (cfg) => {
      modeSelect.value = cfg.downloadMode;
      fileInput.value = cfg.fileTemplate;
      archiveInput.value = cfg.archiveTemplate;
      thumbChk.checked = Boolean(cfg.downloadVideoThumb);
      carouselChk.checked = Boolean(cfg.carouselDownloadAll);
      quickChk.checked = Boolean(cfg.showQuickButtons);
      exportChk.checked = Boolean(cfg.exportPostContent);
      exportFmtSelect.value = cfg.exportContentFormat || 'md';
      mdImgWidthSelect.value = String(cfg.markdownImageWidth ?? DEFAULT_SETTINGS.markdownImageWidth);
      delayInput.value = String(cfg.requestDelayMs);
      syncDelayLabel();
      updatePreviews();
    };

    this.settingsModal = {
      backdrop,
      fillValues
    };
  }

  /** 创建下载进度弹窗 */
  buildProgressModal() {
    const backdrop = el('div', 'igmd-modal-backdrop igmd-hidden');
    const modal = el('div', 'igmd-modal');

    const header = el('div', 'igmd-modal-header');
    const titleEl = el('span', '', '下载任务');
    header.appendChild(titleEl);

    const body = el('div', 'igmd-modal-body');

    const stageRow = el('div', 'igmd-stage-row');
    const stageBadge = el('span', 'igmd-stage-badge', '准备中');
    const pctEl = el('span', 'igmd-progress-pct', '0%');
    stageRow.append(stageBadge, pctEl);

    const msgEl = el('div', 'igmd-progress-msg', '准备中...');
    const track = el('div', 'igmd-progress-track');
    const bar = el('div', 'igmd-progress-bar');
    track.appendChild(bar);

    const statsEl = el('div', 'igmd-stats-row');
    const countText = el('span', '', '0 / 0');
    const failText = el('span', '', '成功 0 · 失败 0');
    statsEl.append(countText, failText);

    const errorBox = el('div', 'igmd-error-box igmd-hidden');
    body.append(stageRow, msgEl, track, statsEl, errorBox);

    const footer = el('div', 'igmd-modal-footer');
    const retryBtn = el('button', 'igmd-btn igmd-btn-primary igmd-hidden', '重试失败项');
    retryBtn.type = 'button';
    retryBtn.style.width = 'auto';

    const cancelBtn = el('button', 'igmd-btn igmd-btn-danger', '取消任务');
    cancelBtn.type = 'button';
    cancelBtn.style.width = 'auto';

    const closeBtn = el('button', 'igmd-btn igmd-btn-secondary igmd-hidden', '关闭');
    closeBtn.type = 'button';
    closeBtn.style.width = 'auto';

    cancelBtn.addEventListener('click', () => {
      this.activeAbortController?.abort();
    });
    closeBtn.addEventListener('click', () => {
      backdrop.classList.add('igmd-hidden');
    });
    retryBtn.addEventListener('click', () => {
      if (!this.lastFailedState || this.lastFailedState.mediaList.length === 0) {
        return;
      }
      const { mediaList, meta } = this.lastFailedState;
      this.runTask('重试失败项', (onProgress, signal) =>
        executeMediaDownload(mediaList, meta, this.settings, onProgress, signal)
      );
    });

    footer.append(retryBtn, cancelBtn, closeBtn);
    modal.append(header, body, footer);
    backdrop.appendChild(modal);
    this.root.appendChild(backdrop);

    this.progressModal = {
      backdrop,
      titleEl,
      stageBadge,
      pctEl,
      msgEl,
      bar,
      countText,
      failText,
      errorBox,
      retryBtn,
      cancelBtn,
      closeBtn
    };
  }

  /** 打开设置弹窗并回填当前配置 */
  openSettingsModal() {
    this.settingsModal.fillValues(this.settings);
    this.settingsModal.backdrop.classList.remove('igmd-hidden');
  }

  /** 切换主操作抽屉展开/收起 */
  toggleDrawer(forceState) {
    this.isDrawerOpen = typeof forceState === 'boolean' ? forceState : !this.isDrawerOpen;
    this.drawer.classList.toggle('igmd-hidden', !this.isDrawerOpen);
    if (this.isDrawerOpen) {
      this.syncTheme();
      this.refreshRouteUI();
    }
  }

  /** 路由变更时更新上下文信息及面板可用选项 */
  onRouteChange(pathname, search) {
    this.currentRoute = parseInstagramRoute(pathname, search);
    if (this.isSelectMode && !this.currentRoute.supportsSelect) {
      this.setSelectMode(false);
    }
    this.refreshRouteUI();
    this.injectProfileAvatarButton();
  }

  /** 重新渲染面板主体内容 */
  refreshRouteUI() {
    if (!this.drawerBody) {
      return;
    }
    const r = this.currentRoute;
    this.fabBadge.textContent = r.username ? `@${r.username}` : r.label.slice(0, 6);

    this.drawerBody.innerHTML = '';

    // 1. 当前页面上下文卡片
    const ctxCard = el('div', 'igmd-context-card');
    ctxCard.appendChild(el('div', 'igmd-context-title', `当前识别：${r.label}`));
    const modeName = this.settings.downloadMode === 'zip' ? 'ZIP 打包下载' : '逐个直下';
    ctxCard.appendChild(el('div', 'igmd-context-sub', `保存模式：${modeName} · 纯本地处理，无任何外部追踪`));
    this.drawerBody.appendChild(ctxCard);

    // 1.2 抽屉首屏快捷工具行（无需滚动即可点击下载高清头像与快拍）
    if (r.username) {
      const quickBar = el('div', 'igmd-row');
      const avatarQuickBtn = el('button', 'igmd-btn igmd-btn-secondary', '下载高清头像');
      avatarQuickBtn.type = 'button';
      avatarQuickBtn.title = `下载 @${r.username} 高清头像`;
      avatarQuickBtn.addEventListener('click', () => {
        this.runTask('下载用户头像', (onProgress, signal) =>
          downloadUserAvatar({
            route: r,
            onProgress,
            signal
          })
        );
      });
      quickBar.appendChild(avatarQuickBtn);

      if (r.supportsStories) {
        const storyQuickBtn = el('button', 'igmd-btn igmd-btn-secondary', '下载快拍');
        storyQuickBtn.type = 'button';
        storyQuickBtn.title = `下载 @${r.username} 的全部快拍`;
        storyQuickBtn.addEventListener('click', () => {
          this.runTask('下载快拍', (onProgress, signal) =>
            downloadStories({
              route: r,
              settings: this.settings,
              onProgress,
              signal
            })
          );
        });
        quickBar.appendChild(storyQuickBtn);
      }

      this.drawerBody.appendChild(quickBar);
    }

    // 1.5 面板内快捷“同时保存帖子内容”开关与导出格式选择
    const contentOptCard = el('div', 'igmd-inline-option');
    const contentRow = el('label', 'igmd-row');
    contentRow.style.cursor = 'pointer';
    const contentChk = el('input');
    contentChk.type = 'checkbox';
    contentChk.checked = Boolean(this.settings.exportPostContent);
    contentRow.append(contentChk, el('span', '', '同时保存帖子内容（文案 / 元数据）'));

    const formatSelect = el('select', 'igmd-input');
    const fMd = el('option', '', 'Markdown (posts.md，引用本地图片)');
    fMd.value = 'md';
    const fJson = el('option', '', 'JSON (posts.json，结构化数据)');
    fJson.value = 'json';
    const fBoth = el('option', '', '同时导出 MD + JSON');
    fBoth.value = 'both';
    formatSelect.append(fMd, fJson, fBoth);
    formatSelect.value = this.settings.exportContentFormat || 'md';
    formatSelect.disabled = !contentChk.checked;

    const imgWidthSelect = createMarkdownWidthSelect();
    imgWidthSelect.value = String(this.settings.markdownImageWidth ?? DEFAULT_SETTINGS.markdownImageWidth);
    const syncContentSelectStates = () => {
      formatSelect.disabled = !contentChk.checked;
      imgWidthSelect.disabled = !contentChk.checked || formatSelect.value === 'json';
    };
    syncContentSelectStates();

    contentChk.addEventListener('change', async () => {
      syncContentSelectStates();
      this.settings = await saveSettings({
        ...this.settings,
        exportPostContent: contentChk.checked
      });
    });
    formatSelect.addEventListener('change', async () => {
      syncContentSelectStates();
      this.settings = await saveSettings({
        ...this.settings,
        exportContentFormat: formatSelect.value
      });
    });
    imgWidthSelect.addEventListener('change', async () => {
      const parsedWidth = Number(imgWidthSelect.value);
      this.settings = await saveSettings({
        ...this.settings,
        markdownImageWidth: Number.isFinite(parsedWidth) ? parsedWidth : DEFAULT_SETTINGS.markdownImageWidth
      });
    });

    contentOptCard.append(contentRow, formatSelect, imgWidthSelect);
    this.drawerBody.appendChild(contentOptCard);

    // 2. 一键下载全部帖子/Reels区（在主页、Reels、被标记、收藏夹等支持批量的页面展示）
    if (r.supportsBatch) {
      const domProfile = r.username ? extractUserProfileFromDom(r.username) : null;
      const isReelsTab = r.pageType === 'profile_reels';
      const isTaggedTab = r.pageType === 'profile_tagged';
      const isSavedTab = r.pageType === 'saved_all' || r.pageType === 'saved_collection';
      // 仅帖子主栏显示全账号总帖子数参考，避免 Reels/Tagged 选项卡误把帖子总数当成 Reels 数量
      const countHint =
        r.pageType === 'profile_posts' && domProfile?.postsCount ? `（简介标注约 ${domProfile.postsCount} 条）` : '';

      const batchTitle = isReelsTab
        ? '一键下载全部 Reels'
        : isTaggedTab
          ? '一键下载全部被标记帖子'
          : isSavedTab
            ? '一键下载全部收藏'
            : `一键下载全部帖子${countHint}`;
      const batchBtnText = isReelsTab
        ? '下载当前页全部 Reels'
        : isTaggedTab
          ? '下载当前页全部被标记帖子'
          : isSavedTab
            ? '下载当前页全部收藏'
            : '下载当前页全部帖子';
      const batchDesc = isReelsTab
        ? '自动拉取全部历史 Reels 视频与封面，并一并保存用户简介 (profile.md/json) 与头像'
        : r.username
          ? '自动拉取全部历史帖子，并一并保存用户简介 (profile.md/json) 与头像'
          : '自动遍历完整时间线或页面全部网格，下载全部历史帖子媒体';

      const allSec = el('div', 'igmd-section');
      allSec.appendChild(el('div', 'igmd-section-title', batchTitle));
      allSec.appendChild(el('div', 'igmd-section-desc', batchDesc));
      const allBtn = el('button', 'igmd-btn igmd-btn-primary', batchBtnText);
      allBtn.type = 'button';
      allBtn.addEventListener('click', () => {
        this.runTask(isReelsTab ? '下载全部 Reels' : '下载全部帖子', (onProgress, signal) =>
          downloadAllPosts({
            route: r,
            settings: this.settings,
            onProgress,
            signal
          })
        );
      });
      allSec.appendChild(allBtn);
      this.drawerBody.appendChild(allSec);
    }

    // 2.5 单帖快捷下载区（在帖子/Reel详情页展示）
    if (r.pageType === 'post' && r.shortcode) {
      const postSec = el('div', 'igmd-section');
      postSec.appendChild(el('div', 'igmd-section-title', '当前帖子下载'));
      postSec.appendChild(el('div', 'igmd-section-desc', `短码：${r.shortcode}（自动提取最高分辨率原图/视频）`));
      const btn = el('button', 'igmd-btn igmd-btn-primary', '下载此帖子全部媒体');
      btn.type = 'button';
      btn.addEventListener('click', () => {
        this.runTask('下载当前帖子', (onProgress, signal) =>
          downloadSinglePost({
            shortcode: r.shortcode,
            route: r,
            settings: this.settings,
            onProgress,
            signal
          })
        );
      });
      postSec.appendChild(btn);
      this.drawerBody.appendChild(postSec);
    }

    // 3. 按顺序范围批量下载
    const seqSec = el('div', 'igmd-section');
    seqSec.appendChild(el('div', 'igmd-section-title', '按顺序批量下载'));
    seqSec.appendChild(el('div', 'igmd-section-desc', '按时间线从新到旧抓取指定序号区间的帖子或 Reels'));
    const seqInputs = el('div', 'igmd-row');
    const fromInput = el('input', 'igmd-input');
    fromInput.type = 'number';
    fromInput.min = '1';
    fromInput.value = '1';
    const toInput = el('input', 'igmd-input');
    toInput.type = 'number';
    toInput.min = '1';
    toInput.value = '20';
    seqInputs.append(el('span', '', '从'), fromInput, el('span', '', '到'), toInput);
    const seqBtn = el('button', 'igmd-btn igmd-btn-primary', r.supportsBatch ? '开始按顺序下载' : '当前页面不支持按顺序批量');
    seqBtn.type = 'button';
    seqBtn.disabled = !r.supportsBatch;
    seqBtn.addEventListener('click', () => {
      this.runTask('按顺序批量下载', (onProgress, signal) =>
        downloadBySequence({
          route: r,
          from: fromInput.value,
          to: toInput.value,
          settings: this.settings,
          onProgress,
          signal
        })
      );
    });
    seqSec.append(seqInputs, seqBtn);
    this.drawerBody.appendChild(seqSec);

    // 4. 按日期范围批量下载
    const dateSec = el('div', 'igmd-section');
    dateSec.appendChild(el('div', 'igmd-section-title', '按日期范围下载'));
    dateSec.appendChild(el('div', 'igmd-section-desc', '自动跳过主页前排置顶帖误判，精确筛选发布日期区间'));
    const dateInputs = el('div', 'igmd-row');
    const startDate = el('input', 'igmd-input');
    startDate.type = 'date';
    startDate.value = todayDateStr();
    const endDate = el('input', 'igmd-input');
    endDate.type = 'date';
    endDate.value = todayDateStr();
    dateInputs.append(startDate, el('span', '', '至'), endDate);
    const dateBtn = el('button', 'igmd-btn igmd-btn-primary', r.supportsBatch ? '开始按日期下载' : '当前页面不支持按日期批量');
    dateBtn.type = 'button';
    dateBtn.disabled = !r.supportsBatch;
    dateBtn.addEventListener('click', () => {
      this.runTask('按日期范围下载', (onProgress, signal) =>
        downloadByDateRange({
          route: r,
          fromDate: startDate.value,
          toDate: endDate.value,
          settings: this.settings,
          onProgress,
          signal
        })
      );
    });
    dateSec.append(dateInputs, dateBtn);
    this.drawerBody.appendChild(dateSec);

    // 5. 网格勾选模式
    const selSec = el('div', 'igmd-section');
    selSec.appendChild(el('div', 'igmd-section-title', '手动勾选下载'));
    selSec.appendChild(el('div', 'igmd-section-desc', '在页面帖子网格上显示复选框，点选任意几个帖子打包下载'));
    const selBtn = el(
      'button',
      `igmd-btn ${this.isSelectMode ? 'igmd-btn-danger' : 'igmd-btn-secondary'}`,
      !r.supportsSelect ? '当前页面无帖子网格' : this.isSelectMode ? '关闭勾选模式' : '开启网格勾选模式'
    );
    selBtn.type = 'button';
    selBtn.disabled = !r.supportsSelect;
    selBtn.addEventListener('click', () => {
      this.setSelectMode(!this.isSelectMode);
      this.refreshRouteUI();
    });
    selSec.appendChild(selBtn);
    this.drawerBody.appendChild(selSec);

    // 6. 头像、快拍与精选集区块
    if (r.username || r.supportsStories || r.supportsHighlights) {
      const shSec = el('div', 'igmd-section');
      shSec.appendChild(el('div', 'igmd-section-title', '头像、快拍与精选集'));

      if (r.username) {
        const avatarBtn = el('button', 'igmd-btn igmd-btn-secondary', `下载 @${r.username} 高清头像`);
        avatarBtn.type = 'button';
        avatarBtn.addEventListener('click', () => {
          this.runTask('下载用户头像', (onProgress, signal) =>
            downloadUserAvatar({
              route: r,
              onProgress,
              signal
            })
          );
        });
        shSec.appendChild(avatarBtn);
      }

      if (r.supportsStories && r.username) {
        const storyBtn = el('button', 'igmd-btn igmd-btn-secondary', `下载 @${r.username} 的全部快拍 (Stories)`);
        storyBtn.type = 'button';
        storyBtn.addEventListener('click', () => {
          this.runTask('下载快拍', (onProgress, signal) =>
            downloadStories({
              route: r,
              settings: this.settings,
              onProgress,
              signal
            })
          );
        });
        shSec.appendChild(storyBtn);
      }

      if (r.pageType === 'highlight' && r.highlightId) {
        const curHlBtn = el('button', 'igmd-btn igmd-btn-primary', '下载当前精选集');
        curHlBtn.type = 'button';
        curHlBtn.addEventListener('click', () => {
          this.runTask('下载当前精选集', (onProgress, signal) =>
            downloadHighlights({ route: r, all: false, settings: this.settings, onProgress, signal })
          );
        });
        shSec.appendChild(curHlBtn);
      } else if (r.supportsHighlights && r.username) {
        const allHlBtn = el('button', 'igmd-btn igmd-btn-secondary', `下载 @${r.username} 全部精选集 (Highlights)`);
        allHlBtn.type = 'button';
        allHlBtn.addEventListener('click', () => {
          this.runTask('下载全部精选集', (onProgress, signal) =>
            downloadHighlights({ route: r, all: true, settings: this.settings, onProgress, signal })
          );
        });
        shSec.appendChild(allHlBtn);
      }

      this.drawerBody.appendChild(shSec);
    }
  }

  /** 统一执行异步下载任务并驱动进度弹窗状态 */
  async runTask(title, runner) {
    if (this.activeAbortController) {
      return;
    }
    const ac = new AbortController();
    this.activeAbortController = ac;
    this.lastFailedState = null;

    const pm = this.progressModal;
    pm.titleEl.textContent = title;
    pm.stageBadge.textContent = '准备中';
    pm.pctEl.textContent = '...';
    pm.msgEl.textContent = '正在初始化任务...';
    pm.msgEl.title = '';
    pm.bar.classList.add('igmd-indeterminate');
    pm.bar.style.width = '30%';
    pm.countText.textContent = '0 / 0';
    pm.failText.textContent = '成功 0 · 失败 0';
    pm.errorBox.classList.add('igmd-hidden');
    pm.errorBox.textContent = '';
    pm.retryBtn.classList.add('igmd-hidden');
    pm.closeBtn.classList.add('igmd-hidden');
    pm.cancelBtn.classList.remove('igmd-hidden');
    pm.backdrop.classList.remove('igmd-hidden');

    try {
      const result = await runner((info) => {
        pm.stageBadge.textContent = info.stageLabel || '处理中';
        pm.msgEl.textContent = info.message || '';
        pm.msgEl.title = info.message || '';

        const hasTotal = Number(info.total) > 0;
        const isIndeterminate = Boolean(info.indeterminate) || !hasTotal;
        if (isIndeterminate) {
          pm.bar.classList.add('igmd-indeterminate');
          pm.pctEl.textContent = '检索中';
          pm.countText.textContent = '正在检索列表...';
        } else {
          pm.bar.classList.remove('igmd-indeterminate');
          const pct = Math.min(100, Math.max(0, Math.round((info.completed / info.total) * 100)));
          pm.bar.style.width = `${pct}%`;
          pm.pctEl.textContent = `${pct}%`;
          pm.countText.textContent = `进度：${info.completed} / ${info.total}`;
        }
        pm.failText.textContent = `成功 ${info.succeeded || 0} · 失败 ${info.failed || 0}`;
      }, ac.signal);

      pm.bar.classList.remove('igmd-indeterminate');
      pm.bar.style.width = '100%';
      pm.pctEl.textContent = '100%';
      const failCount = result.failedItems?.length || 0;
      if (failCount === 0) {
        pm.stageBadge.textContent = '已完成';
        pm.msgEl.textContent = result.archiveName
          ? `下载完成！已保存压缩包：${result.archiveName}（共 ${result.succeeded} 个文件）`
          : `下载完成！共保存 ${result.succeeded} 个文件。`;
      } else {
        pm.stageBadge.textContent = '部分失败';
        pm.msgEl.textContent = `任务结束：成功 ${result.succeeded} 个，失败 ${failCount} 个。`;
        pm.errorBox.textContent = result.failedItems
          .slice(0, 8)
          .map((f) => `${f.media.shortcode || 'file'}: ${f.error}`)
          .join('\n');
        pm.errorBox.classList.remove('igmd-hidden');
        this.lastFailedState = {
          mediaList: result.failedItems.map((f) => f.media),
          meta: { username: this.currentRoute.username || 'retry', pageType: 'retry' }
        };
        pm.retryBtn.classList.remove('igmd-hidden');
      }
      pm.msgEl.title = pm.msgEl.textContent;
    } catch (err) {
      pm.bar.classList.remove('igmd-indeterminate');
      if (err?.name === 'AbortError') {
        pm.stageBadge.textContent = '已取消';
        pm.pctEl.textContent = '--';
        pm.msgEl.textContent = '已由用户取消当前下载任务。';
      } else {
        pm.stageBadge.textContent = '执行出错';
        pm.pctEl.textContent = '!';
        pm.msgEl.textContent = '任务执行出错';
        pm.errorBox.textContent = err?.message || String(err);
        pm.errorBox.classList.remove('igmd-hidden');
      }
    } finally {
      this.activeAbortController = null;
      pm.cancelBtn.classList.add('igmd-hidden');
      pm.closeBtn.classList.remove('igmd-hidden');
    }
  }

  /** 开启或关闭网格勾选模式 */
  setSelectMode(enabled) {
    this.isSelectMode = Boolean(enabled);
    this.selectBar.classList.toggle('igmd-hidden', !this.isSelectMode);

    if (this.isSelectMode) {
      this.annotateGridCheckboxes();
      if (!this.gridObserver) {
        this.gridObserver = new MutationObserver(() => {
          if (this.isSelectMode) {
            this.annotateGridCheckboxes();
          }
        });
        this.gridObserver.observe(document.body, { childList: true, subtree: true });
      }
    } else {
      if (this.gridObserver) {
        this.gridObserver.disconnect();
        this.gridObserver = null;
      }
      this.clearSelectedPosts();
      document.querySelectorAll('.igmd-grid-checkbox').forEach((n) => n.remove());
      document.querySelectorAll('.igmd-grid-selected-ring').forEach((n) => n.classList.remove('igmd-grid-selected-ring'));
    }
    this.updateSelectCount();
  }

  /** 扫描页面帖子网格链接并注入复选框 */
  annotateGridCheckboxes() {
    const anchors = document.querySelectorAll('main a[href*="/p/"], main a[href*="/reel/"], main a[href*="/tv/"]');
    for (const anchor of anchors) {
      // 跳过导航头像链接、小尺寸链接或已经注入过的链接
      if (anchor.querySelector('.igmd-grid-checkbox')) {
        continue;
      }
      const parsed = extractShortcodeFromHref(anchor.getAttribute('href') || '');
      if (!parsed || !parsed.shortcode) {
        continue;
      }
      const rect = anchor.getBoundingClientRect();
      if (rect.width < 90 || rect.height < 90) {
        continue;
      }

      if (getComputedStyle(anchor).position === 'static') {
        anchor.style.position = 'relative';
      }

      const code = parsed.shortcode;
      const box = el('div', 'igmd-grid-checkbox');
      box.dataset.shortcode = code;
      const syncBox = () => {
        const checked = this.selectedShortcodes.has(code);
        box.classList.toggle('igmd-checked', checked);
        box.textContent = checked ? '✓' : '';
        anchor.classList.toggle('igmd-grid-selected-ring', checked);
      };
      syncBox();

      box.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (this.selectedShortcodes.has(code)) {
          this.selectedShortcodes.delete(code);
        } else {
          this.selectedShortcodes.add(code);
        }
        syncBox();
        this.updateSelectCount();
      });

      anchor.appendChild(box);
    }
  }

  /** 全选当前页面可见的所有帖子网格项 */
  selectAllVisibleGridPosts() {
    document.querySelectorAll('.igmd-grid-checkbox').forEach((box) => {
      const code = box.dataset.shortcode;
      if (code) {
        this.selectedShortcodes.add(code);
        box.classList.add('igmd-checked');
        box.textContent = '✓';
        box.parentElement?.classList.add('igmd-grid-selected-ring');
      }
    });
    this.updateSelectCount();
  }

  /** 清空已勾选帖子 */
  clearSelectedPosts() {
    this.selectedShortcodes.clear();
    document.querySelectorAll('.igmd-grid-checkbox').forEach((box) => {
      box.classList.remove('igmd-checked');
      box.textContent = '';
      box.parentElement?.classList.remove('igmd-grid-selected-ring');
    });
    this.updateSelectCount();
  }

  /** 更新底部勾选数量显示 */
  updateSelectCount() {
    if (this.selectCountEl) {
      this.selectCountEl.textContent = `已选 ${this.selectedShortcodes.size} 个帖子`;
    }
  }

  /** 启动帖子内与快拍内快捷下载按钮注入观察器 */
  startQuickButtonObserver() {
    let scheduled = false;
    const scan = () => {
      scheduled = false;
      if (!this.settings.showQuickButtons) {
        return;
      }
      this.injectArticleQuickButtons();
      this.injectStoryQuickButton();
      this.injectProfileAvatarButton();
    };

    this.quickBtnObserver = new MutationObserver(() => {
      if (!scheduled) {
        scheduled = true;
        requestAnimationFrame(scan);
      }
    });
    this.quickBtnObserver.observe(document.body, { childList: true, subtree: true });
    scan();
  }

  /** 为 Feed 卡片和单帖弹窗注入快捷下载按钮 */
  injectArticleQuickButtons() {
    const articles = document.querySelectorAll('article');
    for (const article of articles) {
      if (article.dataset.igmdInjected === '1') {
        continue;
      }

      // 寻找帖子短码链接（或当前就是单帖 URL）
      let shortcode = null;
      const link = article.querySelector('a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]');
      if (link) {
        shortcode = extractShortcodeFromHref(link.getAttribute('href') || '')?.shortcode || null;
      } else if (this.currentRoute.pageType === 'post') {
        shortcode = this.currentRoute.shortcode;
      }
      if (!shortcode) {
        continue;
      }

      // 寻找收藏图标或分享图标所在的交互工具栏区域
      const saveBtn = article.querySelector('svg[aria-label="Save"], svg[aria-label="保存"], svg[aria-label="Remove"], svg[aria-label="取消保存"]')?.closest('button, div[role="button"]');
      const bar = saveBtn?.parentElement || article.querySelector('section');
      if (!bar) {
        continue;
      }

      article.dataset.igmdInjected = '1';
      const qBtn = el('button', 'igmd-quick-btn');
      qBtn.type = 'button';
      qBtn.title = '下载此帖子全部媒体';
      qBtn.setAttribute('aria-label', '下载此帖子');
      qBtn.appendChild(createDownloadSvg(24));
      qBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.runTask(`下载帖子 ${shortcode}`, (onProgress, signal) =>
          downloadSinglePost({
            shortcode,
            route: this.currentRoute,
            settings: this.settings,
            onProgress,
            signal,
            domContainer: article
          })
        );
      });
      // 确保放在书签按钮紧邻同级位置并水平居中对齐
      if (saveBtn && saveBtn.parentElement === bar) {
        if (getComputedStyle(bar).display !== 'flex') {
          bar.style.display = 'inline-flex';
          bar.style.alignItems = 'center';
        }
        saveBtn.insertAdjacentElement('afterend', qBtn);
      } else {
        bar.appendChild(qBtn);
      }
    }
  }

  /** 在快拍或精选集播放页注入快捷下载按钮 */
  injectStoryQuickButton() {
    const r = this.currentRoute;
    const isStoryView = r.pageType === 'stories' || r.pageType === 'highlight';
    const existing = document.querySelector('.igmd-story-quick-btn');
    if (!isStoryView) {
      existing?.remove();
      return;
    }
    if (existing) {
      return;
    }

    const btn = el('button', 'igmd-story-quick-btn', r.pageType === 'highlight' ? '↓ 下载当前精选集' : '↓ 下载当前快拍');
    btn.type = 'button';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (r.pageType === 'highlight') {
        this.runTask('下载精选集', (onProgress, signal) =>
          downloadHighlights({ route: r, all: false, settings: this.settings, onProgress, signal })
        );
      } else {
        this.runTask('下载快拍', (onProgress, signal) =>
          downloadStories({
            route: r,
            onlyStoryId: r.storyId,
            settings: this.settings,
            onProgress,
            signal
          })
        );
      }
    });
    this.root.appendChild(btn);
  }

  /** 在用户主页大头像右下角注入高清头像快捷下载按钮 */
  injectProfileAvatarButton() {
    if (!this.settings.showQuickButtons || !this.currentRoute.username) {
      document.querySelectorAll('.igmd-avatar-quick-btn').forEach((n) => n.remove());
      return;
    }

    const header = document.querySelector('main header');
    if (!header) {
      return;
    }

    const imgs = Array.from(header.querySelectorAll('img')).filter((i) => i.src && !i.src.startsWith('data:'));
    const avatarImg =
      imgs.find((i) => /头像|頭貼|profile picture/i.test(i.alt || '')) ||
      imgs.find((i) => {
        const r = i.getBoundingClientRect();
        return r.width >= 80 && r.height >= 80;
      });
    if (!avatarImg) {
      return;
    }

    // 向上寻找 overflow 不裁剪且尺寸在头像合理区间 (80..260px) 的定位容器
    let host = avatarImg.parentElement;
    while (host && host !== header) {
      const cs = getComputedStyle(host);
      const rect = host.getBoundingClientRect();
      if (
        cs.overflow !== 'hidden' &&
        cs.overflow !== 'clip' &&
        rect.width >= 80 &&
        rect.width <= 260 &&
        rect.height >= 80 &&
        rect.height <= 260
      ) {
        break;
      }
      host = host.parentElement;
    }
    if (!host || host === header) {
      return;
    }

    if (getComputedStyle(host).position === 'static') {
      host.style.position = 'relative';
    }

    const existing = host.querySelector('.igmd-avatar-quick-btn');
    const isDark = detectInstagramDarkTheme();
    if (existing) {
      existing.dataset.username = this.currentRoute.username;
      existing.title = `下载 @${this.currentRoute.username} 高清头像`;
      existing.classList.toggle('igmd-dark', isDark);
      return;
    }

    const btn = el('button', 'igmd-avatar-quick-btn');
    btn.type = 'button';
    btn.dataset.username = this.currentRoute.username;
    btn.title = `下载 @${this.currentRoute.username} 高清头像`;
    btn.setAttribute('aria-label', '下载高清头像');
    btn.classList.toggle('igmd-dark', isDark);
    btn.appendChild(createDownloadSvg(18));

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const targetUser = btn.dataset.username || this.currentRoute.username;
      this.runTask('下载用户头像', (onProgress, signal) =>
        downloadUserAvatar({
          route: { ...this.currentRoute, username: targetUser },
          onProgress,
          signal
        })
      );
    });

    host.appendChild(btn);
  }
}
    return { DownloaderUI };
  })();

  __mods["src/content/main.js"] = (function () {
/**
 * Content Script 主逻辑入口。
 * 负责挂载 UI、监听 Instagram SPA 路由切换以及响应工具栏图标点击消息。
 */

const { DownloaderUI } = __mods["src/content/ui.js"];
let initialized = false;

/**
 * 初始化扩展前台 UI 与路由监听（幂等，防止重复挂载）。
 */
async function init() {
  if (initialized) {
    return;
  }
  initialized = true;

  const ui = new DownloaderUI();
  await ui.mount();

  let lastHref = location.href;
  const checkRouteChange = () => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      ui.syncTheme();
      ui.onRouteChange(location.pathname, location.search);
    }
  };

  // Instagram 为单页应用，结合 popstate 与低频轮询捕获 pushState 路由切换
  window.addEventListener('popstate', checkRouteChange);
  setInterval(checkRouteChange, 700);

  // 监听来自后台 Service Worker（点击扩展图标）的面板开关指令
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message && message.action === 'toggle_panel') {
      ui.toggleDrawer();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
}
    return { init };
  })();

  const USERSCRIPT_CSS = "/* IG 批量下载助手独立命名空间样式（统一使用 igmd- 前缀，避免污染 Instagram 原生样式） */\n\n:root {\n  --igmd-bg: #ffffff;\n  --igmd-bg-soft: #f5f6f8;\n  --igmd-bg-card: #fafafa;\n  --igmd-text: #111827;\n  --igmd-text-muted: #6b7280;\n  --igmd-border: #e5e7eb;\n  --igmd-accent: #e1306c;\n  --igmd-accent-gradient: linear-gradient(135deg, #f59e0b 0%, #e1306c 52%, #7c3aed 100%);\n  --igmd-shadow: 0 12px 36px rgba(15, 23, 42, 0.16);\n  --igmd-success: #10b981;\n  --igmd-danger: #ef4444;\n}\n\n@media (prefers-color-scheme: dark) {\n  .igmd-root {\n    --igmd-bg: #18181b;\n    --igmd-bg-soft: #27272a;\n    --igmd-bg-card: #202024;\n    --igmd-text: #f4f4f5;\n    --igmd-text-muted: #a1a1aa;\n    --igmd-border: #3f3f46;\n    --igmd-shadow: 0 16px 40px rgba(0, 0, 0, 0.52);\n  }\n}\n\n/* 跟随 Instagram 页面自身的深色类或深色背景强制覆盖 */\n.igmd-root.igmd-dark {\n  --igmd-bg: #18181b;\n  --igmd-bg-soft: #27272a;\n  --igmd-bg-card: #202024;\n  --igmd-text: #f4f4f5;\n  --igmd-text-muted: #a1a1aa;\n  --igmd-border: #3f3f46;\n  --igmd-shadow: 0 16px 40px rgba(0, 0, 0, 0.52);\n}\n\n.igmd-root {\n  font-family: -apple-system, BlinkMacSystemFont, \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", sans-serif;\n  color: var(--igmd-text);\n  font-size: 13px;\n  line-height: 1.45;\n  box-sizing: border-box;\n}\n\n.igmd-root *,\n.igmd-root *::before,\n.igmd-root *::after {\n  box-sizing: border-box;\n}\n\n/* 通用隐藏类（优先级高于内部组件显隐规则，避免按钮或错误框在隐藏状态下仍占用显示） */\n.igmd-root .igmd-hidden {\n  display: none !important;\n}\n\n/* 右下角悬浮触发胶囊按钮（仿原生“消息”胶囊造型与阴影，采用深靛蓝配色清晰区分并停靠其正上方） */\n.igmd-fab {\n  position: fixed;\n  right: 47px;\n  bottom: 100px;\n  min-width: 251px;\n  height: 56px;\n  padding: 0 18px;\n  /* 使用低层级 z-index，保证主页浮于网格上方，打开单帖弹窗时与原生“消息”按钮一致退居遮罩下方 */\n  z-index: 1;\n  display: inline-flex;\n  align-items: center;\n  gap: 10px;\n  border: none;\n  border-radius: 44px;\n  background: #4f46e5;\n  color: #ffffff;\n  font-weight: 600;\n  font-size: 15px;\n  cursor: pointer;\n  touch-action: none;\n  user-select: none;\n  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.22);\n  transition: transform 0.16s ease, background-color 0.16s ease, box-shadow 0.16s ease;\n}\n\n.igmd-fab:hover {\n  background: #4338ca;\n  transform: translateY(-1px);\n  box-shadow: 0 6px 18px rgba(67, 56, 202, 0.36);\n}\n\n.igmd-root.igmd-dark .igmd-fab {\n  background: #4338ca;\n}\n\n.igmd-root.igmd-dark .igmd-fab:hover {\n  background: #4f46e5;\n}\n\n.igmd-fab.igmd-dragging {\n  transition: none;\n  cursor: grabbing;\n  transform: none;\n}\n\n.igmd-fab-icon {\n  flex: 0 0 auto;\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n}\n\n.igmd-fab-label {\n  white-space: nowrap;\n}\n\n.igmd-fab-badge {\n  margin-left: auto;\n  max-width: 112px;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n  background: rgba(255, 255, 255, 0.18);\n  padding: 4px 10px;\n  border-radius: 999px;\n  font-size: 12px;\n  font-weight: 500;\n}\n\n.igmd-inline-option {\n  padding: 10px 12px;\n  border-radius: 10px;\n  background: var(--igmd-bg-card);\n  border: 1px solid var(--igmd-border);\n  display: flex;\n  flex-direction: column;\n  gap: 7px;\n}\n\n/* 右侧滑出主操作面板 */\n.igmd-drawer {\n  position: fixed;\n  top: 16px;\n  right: 16px;\n  width: 360px;\n  max-width: calc(100vw - 32px);\n  max-height: calc(100vh - 32px);\n  z-index: 2147483001;\n  background: var(--igmd-bg);\n  color: var(--igmd-text);\n  border: 1px solid var(--igmd-border);\n  border-radius: 16px;\n  box-shadow: var(--igmd-shadow);\n  display: flex;\n  flex-direction: column;\n  overflow: hidden;\n  transition: opacity 0.18s ease, transform 0.18s ease;\n}\n\n.igmd-drawer.igmd-hidden {\n  opacity: 0;\n  pointer-events: none;\n  transform: translateX(18px) scale(0.98);\n}\n\n.igmd-drawer-header {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  padding: 14px 16px;\n  border-bottom: 1px solid var(--igmd-border);\n  background: var(--igmd-bg-card);\n}\n\n.igmd-brand {\n  display: flex;\n  align-items: center;\n  gap: 8px;\n  font-weight: 700;\n  font-size: 14px;\n}\n\n.igmd-brand-dot {\n  width: 10px;\n  height: 10px;\n  border-radius: 50%;\n  background: var(--igmd-accent-gradient);\n}\n\n.igmd-header-actions {\n  display: flex;\n  align-items: center;\n  gap: 6px;\n}\n\n.igmd-icon-btn {\n  width: 30px;\n  height: 30px;\n  border-radius: 8px;\n  border: 1px solid var(--igmd-border);\n  background: var(--igmd-bg);\n  color: var(--igmd-text);\n  cursor: pointer;\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  font-size: 14px;\n}\n\n.igmd-icon-btn:hover {\n  background: var(--igmd-bg-soft);\n}\n\n.igmd-drawer-body {\n  padding: 14px 16px;\n  overflow-y: auto;\n  display: flex;\n  flex-direction: column;\n  gap: 12px;\n}\n\n/* 当前页面上下文信息卡片 */\n.igmd-context-card {\n  padding: 10px 12px;\n  border-radius: 10px;\n  background: var(--igmd-bg-soft);\n  border: 1px solid var(--igmd-border);\n  display: flex;\n  flex-direction: column;\n  gap: 4px;\n}\n\n.igmd-context-title {\n  font-weight: 600;\n  font-size: 13px;\n}\n\n.igmd-context-sub {\n  font-size: 11px;\n  color: var(--igmd-text-muted);\n}\n\n/* 功能卡片区块 */\n.igmd-section {\n  padding: 12px;\n  border-radius: 12px;\n  border: 1px solid var(--igmd-border);\n  background: var(--igmd-bg-card);\n  display: flex;\n  flex-direction: column;\n  gap: 8px;\n}\n\n.igmd-section-title {\n  font-weight: 600;\n  font-size: 13px;\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n}\n\n.igmd-section-desc {\n  font-size: 11.5px;\n  color: var(--igmd-text-muted);\n}\n\n.igmd-row {\n  display: flex;\n  align-items: center;\n  gap: 8px;\n}\n\n.igmd-input {\n  width: 100%;\n  padding: 7px 10px;\n  border-radius: 8px;\n  border: 1px solid var(--igmd-border);\n  background: var(--igmd-bg);\n  color: var(--igmd-text);\n  font-size: 12.5px;\n  outline: none;\n}\n\n.igmd-input:focus {\n  border-color: var(--igmd-accent);\n}\n\n.igmd-btn {\n  width: 100%;\n  padding: 8px 12px;\n  border-radius: 8px;\n  border: none;\n  font-size: 12.5px;\n  font-weight: 600;\n  cursor: pointer;\n  transition: opacity 0.15s ease;\n}\n\n.igmd-btn:disabled {\n  opacity: 0.45;\n  cursor: not-allowed;\n}\n\n.igmd-btn-primary {\n  background: var(--igmd-accent-gradient);\n  color: #ffffff;\n}\n\n.igmd-btn-secondary {\n  background: var(--igmd-bg-soft);\n  color: var(--igmd-text);\n  border: 1px solid var(--igmd-border);\n}\n\n.igmd-btn-danger {\n  background: var(--igmd-danger);\n  color: #ffffff;\n}\n\n/* 居中模态弹窗（设置与进度） */\n.igmd-modal-backdrop {\n  position: fixed;\n  inset: 0;\n  z-index: 2147483010;\n  background: rgba(0, 0, 0, 0.52);\n  backdrop-filter: blur(2px);\n  display: flex;\n  align-items: center;\n  justify-content: center;\n  padding: 16px;\n}\n\n.igmd-modal-backdrop.igmd-hidden {\n  display: none;\n}\n\n.igmd-modal {\n  width: 460px;\n  max-width: 100%;\n  max-height: 90vh;\n  background: var(--igmd-bg);\n  color: var(--igmd-text);\n  border: 1px solid var(--igmd-border);\n  border-radius: 16px;\n  box-shadow: var(--igmd-shadow);\n  display: flex;\n  flex-direction: column;\n  overflow: hidden;\n}\n\n.igmd-modal-header {\n  padding: 14px 18px;\n  border-bottom: 1px solid var(--igmd-border);\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  font-weight: 700;\n  font-size: 14px;\n}\n\n.igmd-modal-body {\n  padding: 16px 18px;\n  overflow-y: auto;\n  display: flex;\n  flex-direction: column;\n  gap: 14px;\n}\n\n.igmd-modal-footer {\n  padding: 12px 18px;\n  border-top: 1px solid var(--igmd-border);\n  display: flex;\n  justify-content: flex-end;\n  gap: 8px;\n}\n\n.igmd-field-label {\n  font-weight: 600;\n  font-size: 12px;\n  margin-bottom: 4px;\n  display: block;\n}\n\n.igmd-preview-box {\n  padding: 7px 10px;\n  border-radius: 6px;\n  background: var(--igmd-bg-soft);\n  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;\n  font-size: 11px;\n  word-break: break-all;\n  color: var(--igmd-text-muted);\n}\n\n.igmd-chips {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 6px;\n  margin-top: 6px;\n}\n\n.igmd-chip {\n  padding: 3px 8px;\n  border-radius: 6px;\n  border: 1px solid var(--igmd-border);\n  background: var(--igmd-bg-soft);\n  color: var(--igmd-text);\n  font-size: 11px;\n  cursor: pointer;\n}\n\n.igmd-chip:hover {\n  border-color: var(--igmd-accent);\n  color: var(--igmd-accent);\n}\n\n/* 进度弹窗阶段徽标、百分比与流动进度条样式 */\n.igmd-stage-row {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 8px;\n}\n\n.igmd-stage-badge {\n  display: inline-flex;\n  align-items: center;\n  padding: 3px 9px;\n  border-radius: 999px;\n  background: rgba(79, 70, 229, 0.12);\n  color: #4f46e5;\n  font-size: 11.5px;\n  font-weight: 600;\n}\n\n.igmd-root.igmd-dark .igmd-stage-badge {\n  background: rgba(129, 140, 248, 0.18);\n  color: #a5b4fc;\n}\n\n.igmd-progress-pct {\n  font-size: 13px;\n  font-weight: 700;\n  color: var(--igmd-text);\n  font-variant-numeric: tabular-nums;\n}\n\n.igmd-progress-msg {\n  font-size: 12.5px;\n  color: var(--igmd-text);\n  white-space: nowrap;\n  overflow: hidden;\n  text-overflow: ellipsis;\n}\n\n.igmd-progress-track {\n  position: relative;\n  width: 100%;\n  height: 10px;\n  border-radius: 999px;\n  background: var(--igmd-bg-soft);\n  overflow: hidden;\n}\n\n.igmd-progress-bar {\n  height: 100%;\n  width: 0%;\n  border-radius: 999px;\n  background: linear-gradient(90deg, #4f46e5 0%, #e1306c 100%);\n  transition: width 0.22s ease;\n}\n\n@keyframes igmd-indeterminate-slide {\n  0% {\n    transform: translateX(-100%);\n  }\n  100% {\n    transform: translateX(350%);\n  }\n}\n\n.igmd-progress-bar.igmd-indeterminate {\n  width: 30% !important;\n  transition: none;\n  animation: igmd-indeterminate-slide 1.25s ease-in-out infinite;\n}\n\n.igmd-stats-row {\n  display: flex;\n  justify-content: space-between;\n  font-size: 12px;\n  color: var(--igmd-text-muted);\n}\n\n.igmd-error-box {\n  padding: 8px 10px;\n  border-radius: 8px;\n  background: rgba(239, 68, 68, 0.12);\n  color: var(--igmd-danger);\n  font-size: 12px;\n  max-height: 120px;\n  overflow-y: auto;\n}\n\n/* 网格勾选模式复选框与底部浮动操作条 */\n.igmd-grid-checkbox {\n  position: absolute;\n  top: 8px;\n  left: 8px;\n  z-index: 30;\n  width: 24px;\n  height: 24px;\n  border-radius: 6px;\n  border: 2px solid #ffffff;\n  background: rgba(17, 24, 39, 0.65);\n  color: #ffffff;\n  display: flex;\n  align-items: center;\n  justify-content: center;\n  font-size: 14px;\n  font-weight: 700;\n  cursor: pointer;\n  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);\n  user-select: none;\n}\n\n.igmd-grid-checkbox.igmd-checked {\n  background: var(--igmd-accent);\n  border-color: #ffffff;\n}\n\n.igmd-grid-selected-ring {\n  outline: 3px solid #e1306c !important;\n  outline-offset: -3px;\n}\n\n.igmd-select-bar {\n  position: fixed;\n  left: 50%;\n  bottom: 22px;\n  transform: translateX(-50%);\n  z-index: 2147483002;\n  background: var(--igmd-bg);\n  color: var(--igmd-text);\n  border: 1px solid var(--igmd-border);\n  border-radius: 999px;\n  padding: 8px 14px;\n  box-shadow: var(--igmd-shadow);\n  display: flex;\n  align-items: center;\n  gap: 10px;\n}\n\n.igmd-select-bar.igmd-hidden {\n  display: none;\n}\n\n.igmd-select-bar .igmd-btn {\n  width: auto;\n  padding: 6px 12px;\n}\n\n/* 单帖 / Feed 卡片内嵌极简原生风快捷下载图标按钮（悬浮态与原生点赞/收藏按钮一致：无灰圆底、仅降低不透明度） */\n.igmd-quick-btn {\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  width: 40px;\n  height: 40px;\n  padding: 0;\n  margin-left: 2px;\n  border-radius: 0;\n  border: none;\n  background: transparent;\n  color: inherit;\n  cursor: pointer;\n  vertical-align: middle;\n  transition: opacity 0.12s ease;\n}\n\n.igmd-quick-btn:hover {\n  background: transparent;\n  opacity: 0.5;\n}\n\n.igmd-quick-btn:active {\n  opacity: 0.35;\n}\n\n.igmd-quick-btn svg {\n  display: block;\n  width: 24px;\n  height: 24px;\n}\n\n.igmd-story-quick-btn {\n  position: fixed;\n  top: 16px;\n  right: 72px;\n  z-index: 2147482999;\n  padding: 7px 12px;\n  border-radius: 999px;\n  border: 1px solid rgba(255, 255, 255, 0.35);\n  background: rgba(17, 24, 39, 0.78);\n  color: #ffffff;\n  font-size: 12px;\n  font-weight: 600;\n  cursor: pointer;\n  backdrop-filter: blur(6px);\n}\n\n.igmd-story-quick-btn:hover {\n  background: #e1306c;\n}\n\n/* 主页大头像右下角高清头像快捷下载按钮 */\n.igmd-avatar-quick-btn {\n  position: absolute;\n  right: 4px;\n  bottom: 4px;\n  z-index: 2;\n  width: 34px;\n  height: 34px;\n  padding: 0;\n  border-radius: 50%;\n  border: 1px solid rgba(0, 0, 0, 0.08);\n  background: #ffffff;\n  color: #111827;\n  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.16);\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  cursor: pointer;\n  transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease, transform 0.15s ease;\n}\n\n.igmd-avatar-quick-btn:hover {\n  background: #4f46e5;\n  color: #ffffff;\n  border-color: #4f46e5;\n  transform: scale(1.06);\n}\n\n.igmd-avatar-quick-btn.igmd-dark {\n  background: #27272a;\n  color: #f4f4f5;\n  border-color: rgba(255, 255, 255, 0.14);\n}\n\n.igmd-avatar-quick-btn.igmd-dark:hover {\n  background: #4f46e5;\n  color: #ffffff;\n  border-color: #4f46e5;\n}\n\n@media (prefers-color-scheme: dark) {\n  .igmd-avatar-quick-btn {\n    background: #27272a;\n    color: #f4f4f5;\n    border-color: rgba(255, 255, 255, 0.14);\n  }\n}\n";

  /** 等待 document.body 就绪后注入样式并挂载面板 UI */
  function bootstrap() {
    if (document.querySelector('.igmd-root')) {
      return;
    }
    injectUserscriptCss(USERSCRIPT_CSS);
    document.documentElement.dataset.igmdRuntime = 'userscript';
    const mainMod = __mods['src/content/main.js'];
    mainMod.init().catch((err) => {
      console.error('[IG 批量下载助手][Userscript] 初始化失败:', err);
    });
  }

  function waitForBodyAndStart() {
    if (document.body) {
      bootstrap();
      return;
    }
    const onReady = () => {
      if (document.body) {
        bootstrap();
      } else {
        setTimeout(waitForBodyAndStart, 50);
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', onReady, { once: true });
    } else {
      setTimeout(onReady, 50);
    }
  }

  waitForBodyAndStart();
})();
