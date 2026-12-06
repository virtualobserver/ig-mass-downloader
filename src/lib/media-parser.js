/**
 * 统一媒体提取与解析器。
 * 兼容 Instagram REST API v1、Reels/Saved 嵌套结构与 GraphQL node 结构。
 */

import { formatTakenAt } from './filename.js';
import { mediaIdToShortcode } from './shortcode.js';

/**
 * 从候选资源数组中挑选最高分辨率的一条（按面积降序，面积相同时按宽度降序）。
 *
 * @param {Array<object>} candidates - 含 width/height/url/src 的候选对象数组
 * @returns {object|null} 最优候选对象
 */
export function pickBestCandidate(candidates) {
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
export function isPinnedItem(rawItem) {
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
export function needsMediaHydration(rawItem) {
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
export function unwrapItem(rawItem) {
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
export function extractCoauthors(item, primaryAuthor) {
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
export function extractMediaFromItem(rawItem, options = {}) {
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
export function getItemTakenAt(rawItem) {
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
export function filterItemsByDateRange(rawItems, fromTs, toTs, seenCountBefore = 0) {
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
export function extractPostMetadata(rawItem, options = {}) {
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
export function extractPostsAndMedia(rawItems, options = {}) {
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
