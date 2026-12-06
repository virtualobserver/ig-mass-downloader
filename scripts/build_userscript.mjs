/**
 * 零依赖油猴（Tampermonkey）单文件构建脚本。
 * 将 src/lib/*、src/content/* 原生 ESM 模块与 content.css 自动内联打包为 dist/ig-mass-downloader.user.js，
 * 并内置 @run-at document-start 请求嗅探与 GM_* 运行时适配层，实现“一套源码同时支持 MV3 扩展与油猴脚本”。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

/** 按拓扑依赖顺序排列的源码模块列表 */
const MODULE_ORDER = [
  'src/lib/constants.js',
  'src/lib/shortcode.js',
  'src/lib/route.js',
  'src/lib/filename.js',
  'src/lib/profile-parser.js',
  'src/lib/media-parser.js',
  'src/lib/exporter.js',
  'src/lib/zip.js',
  'src/content/ig-client.js',
  'src/content/downloader.js',
  'src/content/ui.js',
  'src/content/main.js'
];

/**
 * 基于当前模块路径与相对引入路径解析工程内标准化模块 Key。
 *
 * @param {string} fromRelPath - 当前模块相对路径
 * @param {string} specifier - import 语句中的相对路径
 * @returns {string} 标准化相对路径
 */
function resolveModuleKey(fromRelPath, specifier) {
  const fromDir = path.posix.dirname(fromRelPath.replace(/\\/g, '/'));
  return path.posix.normalize(path.posix.join(fromDir, specifier));
}

/**
 * 将单个原生 ESM 模块转换为隔离作用域的 CommonJS-like 工厂函数体，并返回导出映射表。
 *
 * @param {string} relPath - 工程内相对路径
 * @param {string} source - 模块原始源码
 * @returns {string} 转换后的工厂函数代码块
 */
function transformEsmModule(relPath, source) {
  const exportMappings = [];
  let code = source.replace(/^\uFEFF/, '');

  // 1. 转换静态 import { ... } from '...' 语句为从模块注册表 __mods 解构
  code = code.replace(
    /^import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"];?\s*$/gm,
    (_full, rawNames, specifier) => {
      const targetKey = resolveModuleKey(relPath, specifier);
      const specifiers = rawNames
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => {
          const aliasMatch = s.match(/^([A-Za-z0-9_$]+)\s+as\s+([A-Za-z0-9_$]+)$/);
          return aliasMatch ? `${aliasMatch[1]}: ${aliasMatch[2]}` : s;
        });
      return `const { ${specifiers.join(', ')} } = __mods[${JSON.stringify(targetKey)}];`;
    }
  );

  // 2. 转换 export { ... }; 重新导出或汇总导出语句
  code = code.replace(/^export\s*\{([\s\S]*?)\}\s*;?\s*$/gm, (_full, rawNames) => {
    const items = rawNames
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const item of items) {
      const aliasMatch = item.match(/^([A-Za-z0-9_$]+)\s+as\s+([A-Za-z0-9_$]+)$/);
      if (aliasMatch) {
        exportMappings.push([aliasMatch[2], aliasMatch[1]]);
      } else {
        exportMappings.push([item, item]);
      }
    }
    return '';
  });

  // 3. 剥离顶层 export const/let/var 声明前缀并记录导出符号
  code = code.replace(/^export\s+(const|let|var)\s+([A-Za-z0-9_$]+)/gm, (_full, kind, name) => {
    exportMappings.push([name, name]);
    return `${kind} ${name}`;
  });

  // 4. 剥离顶层 export [async] function / export class 前缀并记录导出符号
  code = code.replace(/^export\s+(async\s+function|function|class)\s+([A-Za-z0-9_$]+)/gm, (_full, decl, name) => {
    exportMappings.push([name, name]);
    return `${decl} ${name}`;
  });

  // 生成唯一导出对象字面量
  const uniqueMap = new Map(exportMappings);
  const exportEntries = Array.from(uniqueMap.entries())
    .map(([expName, localName]) => (expName === localName ? expName : `${expName}: ${localName}`))
    .join(', ');

  return `  __mods[${JSON.stringify(relPath)}] = (function () {\n${code.trimEnd()}\n    return { ${exportEntries} };\n  })();`;
}

/**
 * 构建 dist/ig-mass-downloader.user.js。
 *
 * @returns {{ outPath: string, version: string, byteLength: number }}
 */
export function buildUserscript() {
  const pkgPath = path.join(ROOT_DIR, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const version = pkg.version || '1.0.0';

  const cssPath = path.join(ROOT_DIR, 'src/content/content.css');
  const cssContent = fs.readFileSync(cssPath, 'utf8').replace(/^\uFEFF/, '');

  const moduleBlocks = MODULE_ORDER.map((relPath) => {
    const absPath = path.join(ROOT_DIR, relPath);
    const src = fs.readFileSync(absPath, 'utf8');
    return transformEsmModule(relPath, src);
  });

  const repoRawUrl = 'https://raw.githubusercontent.com/virtualobserver/ig-mass-downloader/main/dist/ig-mass-downloader.user.js';

  const header = `// ==UserScript==
// @name         IG 批量下载助手 (IG Mass Downloader)
// @namespace    https://github.com/virtualobserver/ig-mass-downloader
// @version      ${version}
// @description  纯净零遥测的 Instagram 批量下载脚本：支持全部帖子/Reels/被标记/收藏夹/快拍/精选集/高清头像、联合创作智能命名与自适应图文 Markdown/JSON 归档
// @author       virtualobserver
// @license      MIT
// @homepageURL  https://github.com/virtualobserver/ig-mass-downloader
// @supportURL   https://github.com/virtualobserver/ig-mass-downloader/issues
// @downloadURL  ${repoRawUrl}
// @updateURL    ${repoRawUrl}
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
// ==/UserScript==`;

  const runtimePrelude = `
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
      .replace(/\\\\/g, '/')
      .replace(/^\\/+/, '')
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
                const flatName = safePath.replace(/\\//g, '_');
                try {
                  return await tryGmDownload(flatName);
                } catch {
                  // 若 GM_download 仍失败则回退到 GM_xmlhttpRequest + Blob 下载
                }
              }
            }
            const buf = await gmFetchArrayBuffer(payload.url);
            triggerTempBlobSave(new Blob([buf]), safePath.replace(/\\//g, '_'));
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
`;

  const output = `${header}
(function () {
${runtimePrelude}
  installPageNetworkSniffer();

  /** 局部作用域运行时适配器与内联模块表 */
  const chrome = createUserscriptChromeAdapter();
  const __mods = Object.create(null);

${moduleBlocks.join('\n\n')}

  const USERSCRIPT_CSS = ${JSON.stringify(cssContent)};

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
`;

  const distDir = path.join(ROOT_DIR, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  const outPath = path.join(distDir, 'ig-mass-downloader.user.js');
  fs.writeFileSync(outPath, output, 'utf8');

  return {
    outPath,
    version,
    byteLength: Buffer.byteLength(output, 'utf8')
  };
}

// 仅当通过命令行直接执行时触发构建打印
const isCliEntry = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isCliEntry) {
  const res = buildUserscript();
  console.log(`已生成油猴脚本：${res.outPath}（v${res.version}，${res.byteLength} 字节）`);
}
