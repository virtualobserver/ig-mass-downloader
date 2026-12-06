/**
 * Instagram 官方接口封装（仅访问 *.instagram.com）。
 * 内置请求间隔控制、429/5xx 指数退避重试与多端点自动回退逻辑。
 */

import { shortcodeToMediaId } from '../lib/shortcode.js';
import { getCapturedQueryHashes, getInstagramHeaders } from './headers.js';

/** 休眠辅助函数 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 带重试机制的 Instagram JSON 请求函数。
 *
 * @param {string} url - 目标 Instagram 接口地址
 * @param {object} [options={}] - fetch 选项（method、body、contentType 等）
 * @param {number} [maxRetries=3] - 遇到 429/5xx 时的最大重试次数
 * @returns {Promise<{ ok: boolean, status: number, data?: any, error?: string }>}
 */
async function igFetchJson(url, options = {}, maxRetries = 3) {
  const headers = await getInstagramHeaders();
  if (options.contentType) {
    headers['content-type'] = options.contentType;
  }

  const fetchInit = {
    method: options.method || 'GET',
    credentials: 'include',
    headers
  };
  if (options.body !== undefined) {
    fetchInit.body = options.body;
  }

  let delay = 1500;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const resp = await fetch(url, fetchInit);
      if (resp.status === 200) {
        const text = await resp.text();
        try {
          const json = JSON.parse(text);
          return { ok: true, status: 200, data: json };
        } catch {
          return { ok: false, status: 200, error: '响应体不是有效 JSON（可能需要重新登录）' };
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
        return { ok: false, status: 404, error: '目标内容不存在或无权限查看（404）' };
      }

      // 429 限流或 5xx 服务端抖动时按指数退避重试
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
 * 依次尝试多个候选端点直到某一个返回有效数据。
 *
 * @param {Array<() => Promise<{ ok: boolean, status: number, data?: any, error?: string }>>} runners - 请求工厂数组
 * @returns {Promise<{ ok: boolean, data?: any, error?: string }>}
 */
async function tryFallbackChain(runners) {
  let lastError = '未能获取到有效数据';
  for (const run of runners) {
    const res = await run();
    if (res.ok && res.data) {
      return res;
    }
    if (res.error) {
      lastError = res.error;
    }
  }
  return { ok: false, error: lastError };
}

/**
 * 获取用户基础资料与首页帖子第一页数据。
 *
 * @param {{ username: string }} params - 请求参数
 */
export async function getUserProfile({ username }) {
  if (!username) {
    return { ok: false, error: '缺少用户名' };
  }
  const encoded = encodeURIComponent(username);
  const res = await tryFallbackChain([
    () => igFetchJson(`https://www.instagram.com/api/v1/users/web_profile_info/?username=${encoded}`),
    () => igFetchJson(`https://i.instagram.com/api/v1/users/web_profile_info/?username=${encoded}`)
  ]);

  if (!res.ok) {
    return res;
  }

  const user = res.data?.data?.user;
  if (!user || !user.id) {
    return { ok: false, error: '未在响应中解析到用户信息，账号可能为私密或不存在' };
  }

  const timeline = user.edge_owner_to_timeline_media;
  return {
    ok: true,
    data: {
      userId: String(user.id),
      username: user.username || username,
      fullName: user.full_name || '',
      isPrivate: Boolean(user.is_private),
      postsCount: timeline?.count ?? null,
      endCursor: timeline?.page_info?.end_cursor || null,
      hasNextPage: Boolean(timeline?.page_info?.has_next_page),
      edges: Array.isArray(timeline?.edges) ? timeline.edges : []
    }
  };
}

/**
 * 分页拉取用户时间线帖子（REST v1 优先，失败时回退 GraphQL）。
 *
 * @param {{ username?: string, userId?: string, maxId?: string|null }} params - 请求参数
 */
export async function getUserPosts({ username, userId, maxId }) {
  if (!username && !userId) {
    return { ok: false, error: '缺少 username 或 userId' };
  }

  const qs = maxId ? `?count=12&max_id=${encodeURIComponent(maxId)}` : '?count=12';
  const runners = [];

  if (username) {
    const u = encodeURIComponent(username);
    runners.push(() => igFetchJson(`https://www.instagram.com/api/v1/feed/user/${u}/username/${qs}`));
    runners.push(() => igFetchJson(`https://i.instagram.com/api/v1/feed/user/${u}/username/${qs}`));
  }
  if (userId) {
    const id = encodeURIComponent(userId);
    runners.push(() => igFetchJson(`https://www.instagram.com/api/v1/feed/user/${id}/${qs}`));
    runners.push(() => igFetchJson(`https://i.instagram.com/api/v1/feed/user/${id}/${qs}`));
  }

  const res = await tryFallbackChain(runners);
  if (res.ok && Array.isArray(res.data?.items)) {
    return {
      ok: true,
      data: {
        items: res.data.items,
        nextMaxId: res.data.next_max_id || null,
        hasNextPage: Boolean(res.data.more_available && res.data.next_max_id)
      }
    };
  }

  // 若 REST v1 全部失败，尝试本地已嗅探到的 GraphQL timeline query_hash
  if (userId) {
    const hashes = await getCapturedQueryHashes();
    if (hashes.userTimelineHash) {
      const vars = encodeURIComponent(
        JSON.stringify({ id: String(userId), first: 12, after: maxId || undefined })
      );
      const gqlRes = await igFetchJson(
        `https://www.instagram.com/graphql/query/?query_hash=${hashes.userTimelineHash}&variables=${vars}`
      );
      const tl = gqlRes.data?.data?.user?.edge_owner_to_timeline_media;
      if (gqlRes.ok && Array.isArray(tl?.edges)) {
        return {
          ok: true,
          data: {
            items: tl.edges,
            nextMaxId: tl.page_info?.end_cursor || null,
            hasNextPage: Boolean(tl.page_info?.has_next_page && tl.page_info?.end_cursor)
          }
        };
      }
    }
  }

  return { ok: false, error: res.error || '拉取用户帖子列表失败' };
}

/**
 * 分页拉取用户的 Reels 视频列表。
 *
 * @param {{ userId: string, maxId?: string|null }} params - 请求参数
 */
export async function getUserReels({ userId, maxId }) {
  if (!userId) {
    return { ok: false, error: '缺少 userId' };
  }
  const params = new URLSearchParams({
    target_user_id: String(userId),
    page_size: '12',
    include_feed_video: 'true'
  });
  if (maxId) {
    params.set('max_id', maxId);
  }
  const body = params.toString();

  const res = await tryFallbackChain([
    () =>
      igFetchJson('https://www.instagram.com/api/v1/clips/user/', {
        method: 'POST',
        contentType: 'application/x-www-form-urlencoded',
        body
      }),
    () =>
      igFetchJson('https://i.instagram.com/api/v1/clips/user/', {
        method: 'POST',
        contentType: 'application/x-www-form-urlencoded',
        body
      })
  ]);

  if (!res.ok || !Array.isArray(res.data?.items)) {
    return { ok: false, error: res.error || '拉取 Reels 列表失败' };
  }

  const paging = res.data.paging_info || {};
  return {
    ok: true,
    data: {
      items: res.data.items,
      nextMaxId: paging.max_id || null,
      hasNextPage: Boolean(paging.more_available && paging.max_id)
    }
  };
}

/**
 * 分页拉取用户被标记（Tagged）的帖子列表。
 *
 * @param {{ userId: string, maxId?: string|null }} params - 请求参数
 */
export async function getUserTagged({ userId, maxId }) {
  if (!userId) {
    return { ok: false, error: '缺少 userId' };
  }
  const qs = maxId ? `?count=12&max_id=${encodeURIComponent(maxId)}` : '?count=12';

  const res = await tryFallbackChain([
    () => igFetchJson(`https://www.instagram.com/api/v1/usertags/${userId}/feed/${qs}`),
    () => igFetchJson(`https://i.instagram.com/api/v1/usertags/${userId}/feed/${qs}`)
  ]);

  if (!res.ok || !Array.isArray(res.data?.items)) {
    return { ok: false, error: res.error || '拉取被标记帖子失败' };
  }

  return {
    ok: true,
    data: {
      items: res.data.items,
      nextMaxId: res.data.next_max_id || null,
      hasNextPage: Boolean(res.data.more_available && res.data.next_max_id)
    }
  };
}

/**
 * 拉取指定用户的快拍（Stories）。
 *
 * @param {{ userId: string }} params - 请求参数
 */
export async function getUserStories({ userId }) {
  if (!userId) {
    return { ok: false, error: '缺少 userId' };
  }
  const id = encodeURIComponent(userId);
  const res = await tryFallbackChain([
    () => igFetchJson(`https://www.instagram.com/api/v1/feed/user/${id}/story/`),
    () => igFetchJson(`https://i.instagram.com/api/v1/feed/user/${id}/story/`),
    () => igFetchJson(`https://www.instagram.com/api/v1/feed/reels_media/?reel_ids=${id}`)
  ]);

  if (!res.ok) {
    return res;
  }

  const reel = res.data?.reel || (Array.isArray(res.data?.reels_media) ? res.data.reels_media[0] : null);
  const items = Array.isArray(reel?.items) ? reel.items : [];
  return {
    ok: true,
    data: {
      items,
      username: reel?.user?.username || null
    }
  };
}

/**
 * 拉取用户全部精选集（Highlights）列表元数据。
 *
 * @param {{ userId: string }} params - 请求参数
 */
export async function getHighlightsList({ userId }) {
  if (!userId) {
    return { ok: false, error: '缺少 userId' };
  }
  const id = encodeURIComponent(userId);

  // 优先使用 REST highlights_tray 接口
  const trayRes = await tryFallbackChain([
    () => igFetchJson(`https://www.instagram.com/api/v1/highlights/${id}/highlights_tray/`),
    () => igFetchJson(`https://i.instagram.com/api/v1/highlights/${id}/highlights_tray/`)
  ]);

  if (trayRes.ok && Array.isArray(trayRes.data?.tray)) {
    const list = trayRes.data.tray.map((h) => ({
      id: String(h.id || '').replace(/^highlight:/, ''),
      reelId: String(h.id || ''),
      title: h.title || 'Highlight'
    }));
    return { ok: true, data: { highlights: list } };
  }

  // 回退使用本地捕获的 GraphQL query_hash / query_id
  const hashes = await getCapturedQueryHashes();
  let gqlUrl = null;
  if (hashes.highlightsListQueryId) {
    gqlUrl =
      `https://www.instagram.com/graphql/query/?query_id=${hashes.highlightsListQueryId}` +
      `&user_id=${id}&include_chaining=false&include_reel=true&include_suggested_users=false` +
      `&include_logged_out_extras=false&include_live_status=false&include_highlight_reels=true`;
  } else if (hashes.highlightsListHash) {
    const vars = encodeURIComponent(
      JSON.stringify({
        user_id: String(userId),
        include_chaining: false,
        include_reel: true,
        include_suggested_users: false,
        include_logged_out_extras: false,
        include_highlight_reels: true,
        include_live_status: false
      })
    );
    gqlUrl = `https://www.instagram.com/graphql/query/?query_hash=${hashes.highlightsListHash}&variables=${vars}`;
  }

  if (gqlUrl) {
    const gqlRes = await igFetchJson(gqlUrl);
    const edges = gqlRes.data?.data?.user?.edge_highlight_reels?.edges;
    if (gqlRes.ok && Array.isArray(edges)) {
      const list = edges
        .map((e) => e?.node)
        .filter(Boolean)
        .map((n) => ({
          id: String(n.id),
          reelId: `highlight:${n.id}`,
          title: n.title || 'Highlight'
        }));
      return { ok: true, data: { highlights: list } };
    }
  }

  return { ok: false, error: trayRes.error || '拉取精选集列表失败' };
}

/**
 * 批量拉取一个或多个精选集（Highlight）内的全部媒体条目。
 *
 * @param {{ highlightIds: string[] }} params - 精选集 ID 数组（可带或不带 highlight: 前缀）
 */
export async function getHighlightItems({ highlightIds }) {
  if (!Array.isArray(highlightIds) || highlightIds.length === 0) {
    return { ok: false, error: '缺少 highlightIds' };
  }

  // 每次最多查询 5 个精选集，防止单次 URL 过长或触发接口限制
  const batchSize = 5;
  const allReels = [];

  for (let i = 0; i < highlightIds.length; i += batchSize) {
    const slice = highlightIds.slice(i, i + batchSize).map((raw) => {
      const s = String(raw);
      return s.startsWith('highlight:') ? s : `highlight:${s}`;
    });
    const qs = slice.map((id) => `reel_ids=${encodeURIComponent(id)}`).join('&');

    const res = await tryFallbackChain([
      () => igFetchJson(`https://www.instagram.com/api/v1/feed/reels_media/?${qs}`),
      () => igFetchJson(`https://i.instagram.com/api/v1/feed/reels_media/?${qs}`)
    ]);

    if (!res.ok) {
      return res;
    }

    if (Array.isArray(res.data?.reels_media)) {
      allReels.push(...res.data.reels_media);
    } else if (res.data?.reels && typeof res.data.reels === 'object') {
      allReels.push(...Object.values(res.data.reels));
    }
  }

  return {
    ok: true,
    data: {
      reels: allReels
    }
  };
}

/**
 * 根据帖子短码或媒体 PK 获取单个帖子的高清完整媒体信息。
 *
 * @param {{ shortcode?: string, pk?: string }} params - 请求参数
 */
export async function getMediaByShortcode({ shortcode, pk }) {
  const mediaPk = pk || (shortcode ? shortcodeToMediaId(shortcode) : null);
  const runners = [];

  if (mediaPk) {
    const encodedPk = encodeURIComponent(mediaPk);
    runners.push(() => igFetchJson(`https://www.instagram.com/api/v1/media/${encodedPk}/info/`));
    runners.push(() => igFetchJson(`https://i.instagram.com/api/v1/media/${encodedPk}/info/`));
  }
  if (shortcode) {
    const code = encodeURIComponent(shortcode);
    runners.push(() => igFetchJson(`https://www.instagram.com/p/${code}/?__a=1&__d=dis`));
  }

  if (runners.length === 0) {
    return { ok: false, error: '缺少帖子短码或 PK' };
  }

  const res = await tryFallbackChain(runners);
  if (!res.ok) {
    return res;
  }

  const items = res.data?.items || res.data?.graphql?.shortcode_media ? [res.data.graphql.shortcode_media] : null;
  const resolvedItems = Array.isArray(res.data?.items)
    ? res.data.items
    : items || [];

  if (resolvedItems.length === 0) {
    return { ok: false, error: '未能解析到帖子媒体数据' };
  }

  return {
    ok: true,
    data: {
      item: resolvedItems[0]
    }
  };
}

/**
 * 拉取当前登录用户的收藏夹列表。
 */
export async function getSavedCollections() {
  const qs = new URLSearchParams({
    collection_types: JSON.stringify(['ALL_MEDIA_AUTO_COLLECTION', 'MEDIA']),
    include_public_only: '0'
  }).toString();

  const res = await igFetchJson(`https://www.instagram.com/api/v1/collections/list/?${qs}`);
  if (!res.ok || !Array.isArray(res.data?.items)) {
    return { ok: false, error: res.error || '拉取收藏夹列表失败' };
  }

  return {
    ok: true,
    data: {
      collections: res.data.items.map((c) => ({
        id: String(c.collection_id),
        name: c.collection_name || 'Saved',
        count: c.collection_media_count ?? null
      }))
    }
  };
}

/**
 * 分页拉取全部已收藏帖子或指定收藏夹下的帖子。
 *
 * @param {{ collectionId?: string|null, maxId?: string|null }} params - 请求参数
 */
export async function getSavedPosts({ collectionId, maxId }) {
  const cursor = maxId ? encodeURIComponent(maxId) : '';
  const url = collectionId
    ? `https://www.instagram.com/api/v1/feed/collection/${encodeURIComponent(collectionId)}/posts/?max_id=${cursor}`
    : `https://www.instagram.com/api/v1/feed/saved/posts/?max_id=${cursor}`;

  const res = await igFetchJson(url);
  if (!res.ok || !Array.isArray(res.data?.items)) {
    return { ok: false, error: res.error || '拉取收藏内容失败' };
  }

  return {
    ok: true,
    data: {
      items: res.data.items,
      nextMaxId: res.data.next_max_id || null,
      hasNextPage: Boolean(res.data.more_available !== false && res.data.next_max_id)
    }
  };
}

/**
 * 分页拉取音频关联的 Reels 视频列表。
 *
 * @param {{ audioId: string, maxId?: string|null }} params - 请求参数
 */
export async function getAudioReels({ audioId, maxId }) {
  if (!audioId) {
    return { ok: false, error: '缺少 audioId' };
  }
  const params = new URLSearchParams({
    audio_cluster_id: String(audioId),
    original_sound_audio_asset_id: String(audioId)
  });
  if (maxId) {
    params.set('max_id', maxId);
  }
  const body = params.toString();

  const res = await tryFallbackChain([
    () =>
      igFetchJson('https://www.instagram.com/api/v1/clips/music/', {
        method: 'POST',
        contentType: 'application/x-www-form-urlencoded',
        body
      }),
    () =>
      igFetchJson('https://i.instagram.com/api/v1/clips/music/', {
        method: 'POST',
        contentType: 'application/x-www-form-urlencoded',
        body
      })
  ]);

  if (!res.ok || !Array.isArray(res.data?.items)) {
    return { ok: false, error: res.error || '拉取音频关联 Reels 失败' };
  }

  const paging = res.data.paging_info || {};
  return {
    ok: true,
    data: {
      items: res.data.items,
      nextMaxId: paging.max_id || null,
      hasNextPage: Boolean(paging.more_available && paging.max_id)
    }
  };
}
