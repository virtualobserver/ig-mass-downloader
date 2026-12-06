/**
 * Instagram 请求头与 GraphQL query_hash 本地被动捕获器。
 * 仅在本地存储必要的会话请求头，绝不向任何第三方域名发送数据。
 */

import { DEFAULT_IG_APP_ID, STORAGE_KEYS } from '../lib/constants.js';

/** 需要从 Instagram 自身 XHR/Fetch 请求中同步的关键请求头名（小写） */
const CAPTURED_HEADER_NAMES = new Set([
  'x-ig-app-id',
  'x-ig-www-claim',
  'x-asbd-id',
  'x-instagram-ajax'
]);

/** 简单的内存写串行队列，避免并发 storage 读写互相覆盖 */
let storageWriteChain = Promise.resolve();

function enqueueStorageUpdate(updater) {
  storageWriteChain = storageWriteChain
    .then(updater)
    .catch(() => {
      // 忽略偶发存储读写异常，避免阻断后续监听
    });
  return storageWriteChain;
}

/**
 * 从 chrome.cookies 中读取 Instagram 当前登录态的 csrftoken。
 *
 * @returns {Promise<string>} csrftoken 字符串（未登录或无值时返回空串）
 */
export async function readCsrfToken() {
  const candidateUrls = ['https://www.instagram.com', 'https://instagram.com'];
  for (const url of candidateUrls) {
    try {
      const cookie = await chrome.cookies.get({ url, name: 'csrftoken' });
      if (cookie && cookie.value) {
        return cookie.value;
      }
    } catch {
      // 若某一域名读取失败则继续尝试下一候选域名
    }
  }
  return '';
}

/**
 * 处理 webRequest.onBeforeSendHeaders 事件，被动记录请求头与 GraphQL query_hash。
 *
 * @param {object} details - Chrome webRequest 回调详情对象
 */
export function handleBeforeSendHeaders(details) {
  if (!details || !details.url) {
    return;
  }

  // 1. 被动捕获 Instagram 关键请求头
  if (Array.isArray(details.requestHeaders) && details.requestHeaders.length > 0) {
    const picked = {};
    for (const h of details.requestHeaders) {
      if (!h || !h.name || !h.value) {
        continue;
      }
      const lower = h.name.toLowerCase();
      if (CAPTURED_HEADER_NAMES.has(lower)) {
        picked[lower] = h.value;
      }
    }

    if (Object.keys(picked).length > 0) {
      enqueueStorageUpdate(async () => {
        const res = await chrome.storage.local.get(STORAGE_KEYS.HEADERS);
        const current = res[STORAGE_KEYS.HEADERS] || {};
        await chrome.storage.local.set({
          [STORAGE_KEYS.HEADERS]: { ...current, ...picked }
        });
      });
    }
  }

  // 2. 若是 GraphQL 请求，记录 query_hash / query_id 作为备用回退参数
  if (details.url.includes('/graphql/query')) {
    try {
      const u = new URL(details.url);
      const queryHash = u.searchParams.get('query_hash');
      const docId = u.searchParams.get('doc_id');
      const varsRaw = u.searchParams.get('variables');
      const vars = varsRaw ? JSON.parse(varsRaw) : null;

      if (vars && (queryHash || docId || vars.query_id)) {
        enqueueStorageUpdate(async () => {
          const res = await chrome.storage.local.get(STORAGE_KEYS.QUERY_HASHES);
          const hashes = res[STORAGE_KEYS.QUERY_HASHES] || {};
          let changed = false;

          if (vars.user_id !== undefined && vars.include_highlight_reels !== undefined) {
            if (queryHash) {
              hashes.highlightsListHash = queryHash;
              changed = true;
            }
            if (vars.query_id) {
              hashes.highlightsListQueryId = vars.query_id;
              changed = true;
            }
          } else if (vars.id !== undefined && vars.first !== undefined && queryHash) {
            hashes.userTimelineHash = queryHash;
            changed = true;
          }

          if (changed) {
            await chrome.storage.local.set({
              [STORAGE_KEYS.QUERY_HASHES]: hashes
            });
          }
        });
      }
    } catch {
      // 忽略非标准 GraphQL URL 参数解析错误
    }
  }
}

/**
 * 处理 webRequest.onBeforeRequest 事件，被动捕获 POST /api/graphql 的 doc_id、friendlyName、fb_dtsg 与 lsd。
 *
 * @param {object} details - Chrome webRequest.onBeforeRequest 回调详情对象
 */
export function handleBeforeGraphqlRequest(details) {
  if (!details || !details.requestBody) {
    return;
  }

  let params = null;
  if (details.requestBody.formData) {
    params = new Map();
    for (const [k, vals] of Object.entries(details.requestBody.formData)) {
      if (Array.isArray(vals) && vals.length > 0) {
        params.set(k, vals[0]);
      }
    }
  } else if (Array.isArray(details.requestBody.raw) && details.requestBody.raw.length > 0) {
    try {
      const decoder = new TextDecoder();
      const bodyStr = details.requestBody.raw
        .map((chunk) => (chunk.bytes ? decoder.decode(chunk.bytes) : ''))
        .join('');
      const usp = new URLSearchParams(bodyStr);
      params = new Map(usp.entries());
    } catch {
      params = null;
    }
  }

  if (!params) {
    return;
  }

  const friendlyName = params.get('fb_api_req_friendly_name');
  const docId = params.get('doc_id');
  const fbDtsg = params.get('fb_dtsg');
  const lsd = params.get('lsd');

  if (friendlyName && docId) {
    enqueueStorageUpdate(async () => {
      const res = await chrome.storage.local.get(STORAGE_KEYS.QUERY_HASHES);
      const current = res[STORAGE_KEYS.QUERY_HASHES] || {};
      const docIds = current.docIds || {};
      if (docIds[friendlyName] !== docId) {
        docIds[friendlyName] = docId;
        await chrome.storage.local.set({
          [STORAGE_KEYS.QUERY_HASHES]: { ...current, docIds }
        });
      }
    });
  }

  if (fbDtsg || lsd) {
    enqueueStorageUpdate(async () => {
      const res = await chrome.storage.local.get(STORAGE_KEYS.HEADERS);
      const current = res[STORAGE_KEYS.HEADERS] || {};
      const patch = {};
      if (fbDtsg) {
        patch.fb_dtsg = fbDtsg;
      }
      if (lsd) {
        patch.lsd = lsd;
      }
      await chrome.storage.local.set({
        [STORAGE_KEYS.HEADERS]: { ...current, ...patch }
      });
    });
  }
}

/**
 * 组装用于向 Instagram 发起请求的请求头对象。
 * 即使尚未被动嗅探到请求头，也会自动使用默认 App ID 与 Cookie 兜底。
 *
 * @returns {Promise<Record<string, string>>} 请求头字典
 */
export async function getInstagramHeaders() {
  const [stored, csrfToken] = await Promise.all([
    chrome.storage.local.get(STORAGE_KEYS.HEADERS),
    readCsrfToken()
  ]);

  const captured = stored[STORAGE_KEYS.HEADERS] || {};
  const headers = {
    'x-ig-app-id': captured['x-ig-app-id'] || DEFAULT_IG_APP_ID,
    'x-requested-with': 'XMLHttpRequest'
  };

  if (captured['x-ig-www-claim']) {
    headers['x-ig-www-claim'] = captured['x-ig-www-claim'];
  }
  if (captured['x-asbd-id']) {
    headers['x-asbd-id'] = captured['x-asbd-id'];
  }
  if (captured['x-instagram-ajax']) {
    headers['x-instagram-ajax'] = captured['x-instagram-ajax'];
  }
  if (captured.fb_dtsg) {
    headers['x-fb-dtsg-cache'] = captured.fb_dtsg;
  }
  if (captured.lsd) {
    headers['x-fb-lsd'] = captured.lsd;
  }
  if (csrfToken) {
    headers['x-csrftoken'] = csrfToken;
  }

  return headers;
}

/**
 * 读取本地缓存的 GraphQL query_hash 字典。
 *
 * @returns {Promise<Record<string, string>>}
 */
export async function getCapturedQueryHashes() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.QUERY_HASHES);
  return stored[STORAGE_KEYS.QUERY_HASHES] || {};
}
