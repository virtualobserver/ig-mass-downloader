/**
 * Instagram 同源接口客户端（运行在 https://www.instagram.com 内容脚本上下文中）。
 * 优先使用 2026 版 GraphQL 端点（/graphql/query & /api/graphql）与可用的 REST v1 端点，
 * 并内置页面脚本参数提取及基于 /api/v1/media/{pk}/info/ 的高可用兜底。
 */

import { DEFAULT_IG_APP_ID } from '../lib/constants.js';
import { parseProfileHeaderText } from '../lib/profile-parser.js';
import { extractShortcodeFromHref } from '../lib/route.js';
import { shortcodeToMediaId } from '../lib/shortcode.js';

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
export async function sendBgMessage(action, payload = {}) {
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
export function extractUserIdFromPage(username) {
  return extractTokensFromPageScripts(username).userId;
}

/**
 * 从当前用户主页 DOM header 区域零请求提取用户简介、帖子数、粉丝/关注数、外部链接与头像地址。
 *
 * @param {string} [username] - 当前路由用户名
 * @returns {object|null}
 */
export function extractUserProfileFromDom(username) {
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
export async function getUserAvatarInfo({ username, userId }) {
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
export async function resolveUserIdFallback(username) {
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
export async function getUserProfile({ username }) {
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
export async function getUserPosts({ username, userId, maxId }) {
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
export async function getUserReels({ userId, username, maxId }) {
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
export async function getUserTagged({ userId, maxId }) {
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
export async function getUserStories({ userId }) {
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
export async function getHighlightsList({ userId }) {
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
export async function getHighlightItems({ highlightIds }) {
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
export async function getMediaByShortcode({ shortcode, pk }) {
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
export async function getSavedPosts({ collectionId, maxId }) {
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
export async function getAudioReels({ audioId, maxId }) {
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
