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
export function extractShortcodeFromHref(href) {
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
export function parseInstagramRoute(pathname, search = '') {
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
