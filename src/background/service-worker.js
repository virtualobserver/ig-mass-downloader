/**
 * MV3 后台 Service Worker 主入口。
 * 所有浏览器事件监听器均在顶层同步注册，保证休眠唤醒后不丢失事件。
 */

import {
  getCapturedQueryHashes,
  getInstagramHeaders,
  handleBeforeGraphqlRequest,
  handleBeforeSendHeaders
} from './headers.js';
import {
  getAudioReels,
  getHighlightItems,
  getHighlightsList,
  getMediaByShortcode,
  getSavedCollections,
  getSavedPosts,
  getUserPosts,
  getUserProfile,
  getUserReels,
  getUserStories,
  getUserTagged
} from './ig-api.js';

/** 允许通过后台代理拉取二进制数据的媒体域名白名单 */
const ALLOWED_MEDIA_HOST_SUFFIXES = ['cdninstagram.com', 'fbcdn.net', 'instagram.com'];

/**
 * 校验外部媒体 URL 是否属于允许的 Instagram / Meta CDN 域名。
 *
 * @param {string} rawUrl - 待检查的 URL
 * @returns {boolean}
 */
function isAllowedMediaUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') {
      return false;
    }
    const host = u.hostname.toLowerCase();
    return ALLOWED_MEDIA_HOST_SUFFIXES.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`)
    );
  } catch {
    return false;
  }
}

/**
 * 校验并规范化 chrome.downloads.download 的相对路径，防止路径穿越或绝对路径。
 *
 * @param {string} filename - 目标相对路径
 * @returns {string|null} 安全路径，非法时返回 null
 */
function sanitizeDownloadFilename(filename) {
  if (!filename || typeof filename !== 'string') {
    return null;
  }
  const normalized = filename.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || /^[a-zA-Z]:/.test(normalized)) {
    return null;
  }
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) {
    return null;
  }
  return parts.join('/');
}

/**
 * 将 ArrayBuffer 编码为 Base64 字符串，用于跨域媒体回退代理传输。
 *
 * @param {ArrayBuffer} buffer - 二进制缓冲
 * @returns {string} Base64 字符串
 */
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

// 1. 顶层同步注册：被动捕获 Instagram 页面发出的关键请求头与 GraphQL 参数
chrome.webRequest.onBeforeSendHeaders.addListener(
  handleBeforeSendHeaders,
  {
    urls: ['*://*.instagram.com/*'],
    types: ['xmlhttprequest']
  },
  ['requestHeaders', 'extraHeaders']
);

chrome.webRequest.onBeforeRequest.addListener(
  handleBeforeGraphqlRequest,
  {
    urls: ['*://*.instagram.com/api/graphql*', '*://*.instagram.com/graphql/query*'],
    types: ['xmlhttprequest']
  },
  ['requestBody']
);

// 2. 顶层同步注册：点击扩展工具栏图标时切换当前 Instagram 页面上的操作面板
chrome.action.onClicked.addListener((tab) => {
  if (!tab || !tab.id) {
    return;
  }
  chrome.tabs.sendMessage(tab.id, { action: 'toggle_panel' }).catch(() => {
    // 若用户当前不在 Instagram 标签页则自动打开 Instagram 首页
    if (!tab.url || !tab.url.includes('instagram.com')) {
      chrome.tabs.create({ url: 'https://www.instagram.com/' });
    }
  });
});

/** 消息动作映射表 */
const MESSAGE_HANDLERS = {
  /** 返回本地被动捕获的请求头与 GraphQL 参数，供内容脚本发起同源请求 */
  async get_ig_headers() {
    const [headers, queryHashes] = await Promise.all([
      getInstagramHeaders(),
      getCapturedQueryHashes()
    ]);
    return { ok: true, data: { headers, queryHashes } };
  },
  get_user_profile: (payload) => getUserProfile(payload),
  get_user_posts: (payload) => getUserPosts(payload),
  get_user_reels: (payload) => getUserReels(payload),
  get_user_tagged: (payload) => getUserTagged(payload),
  get_user_stories: (payload) => getUserStories(payload),
  get_highlights_list: (payload) => getHighlightsList(payload),
  get_highlight_items: (payload) => getHighlightItems(payload),
  get_media_by_shortcode: (payload) => getMediaByShortcode(payload),
  get_saved_collections: () => getSavedCollections(),
  get_saved_posts: (payload) => getSavedPosts(payload),
  get_audio_reels: (payload) => getAudioReels(payload),

  /** 代理拉取 CDN 媒体字节（仅当页面侧 fetch 因 CORS 被拒时使用） */
  async fetch_media_base64({ url }) {
    if (!isAllowedMediaUrl(url)) {
      return { ok: false, error: '拒绝访问非 Instagram 官方 CDN 域名' };
    }
    const resp = await fetch(url, { credentials: 'omit' });
    if (!resp.ok) {
      return { ok: false, error: `媒体下载失败（HTTP ${resp.status}）` };
    }
    const buf = await resp.arrayBuffer();
    return {
      ok: true,
      data: {
        base64: arrayBufferToBase64(buf),
        contentType: resp.headers.get('content-type') || 'application/octet-stream'
      }
    };
  },

  /** 调用浏览器原生下载器逐个保存文件 */
  async download_file({ url, filename }) {
    if (!isAllowedMediaUrl(url)) {
      return { ok: false, error: '拒绝下载非 Instagram 官方 CDN 链接' };
    }
    const safePath = sanitizeDownloadFilename(filename);
    if (!safePath) {
      return { ok: false, error: '非法的保存文件名' };
    }
    const downloadId = await chrome.downloads.download({
      url,
      filename: safePath,
      conflictAction: 'uniquify',
      saveAs: false
    });
    return { ok: true, data: { downloadId } };
  }
};

// 3. 顶层同步注册：分发来自内容脚本的消息请求
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.action !== 'string') {
    return false;
  }
  const handler = MESSAGE_HANDLERS[message.action];
  if (!handler) {
    return false;
  }

  Promise.resolve(handler(message.payload || {}))
    .then((res) => sendResponse(res))
    .catch((err) => {
      sendResponse({ ok: false, error: err?.message || '后台处理异常' });
    });

  // 返回 true 告知 Chromium 保持消息通道直到异步 sendResponse 完成
  return true;
});
