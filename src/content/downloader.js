/**
 * 批量与单帖下载调度器。
 * 负责分页抓取接口调用、AbortController 中断控制、并发媒体拉取及 ZIP/直下双模式落盘。
 */

import { DEFAULT_SETTINGS, STORAGE_KEYS } from '../lib/constants.js';
import {
  buildPostsJson,
  buildPostsMarkdown,
  buildProfileJson,
  buildProfileMarkdown
} from '../lib/exporter.js';
import { createDeduplicator, renderArchiveName, renderFilePath, sanitizeSegment } from '../lib/filename.js';
import {
  extractPostsAndMedia,
  filterItemsByDateRange,
  needsMediaHydration,
  unwrapItem
} from '../lib/media-parser.js';
import { extractShortcodeFromHref } from '../lib/route.js';
import { mediaIdToShortcode } from '../lib/shortcode.js';
import { ZipBuilder } from '../lib/zip.js';
import {
  extractUserIdFromPage,
  extractUserProfileFromDom,
  getAudioReels,
  getHighlightItems,
  getHighlightsList,
  getMediaByShortcode,
  getSavedPosts,
  getUserAvatarInfo,
  getUserPosts,
  getUserProfile,
  getUserReels,
  getUserStories,
  getUserTagged,
  resolveUserIdFallback,
  sendBgMessage
} from './ig-client.js';

export { sendBgMessage };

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
export async function loadSettings() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
  return { ...DEFAULT_SETTINGS, ...(stored[STORAGE_KEYS.SETTINGS] || {}) };
}

/** 保存本地用户配置 */
export async function saveSettings(settings) {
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
export async function executeMediaDownload(mediaList, meta, settings, onProgress, signal, postRecords = []) {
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
export async function downloadAllPosts({ route, settings, onProgress, signal }) {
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
export async function downloadBySequence({ route, from, to, settings, onProgress, signal }) {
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
export async function downloadByDateRange({ route, fromDate, toDate, settings, onProgress, signal }) {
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
export async function downloadSelectedShortcodes({ shortcodes, route, settings, onProgress, signal }) {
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
export async function downloadSinglePost({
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
export async function downloadStories({ route, onlyStoryId = null, settings, onProgress, signal }) {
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
export async function downloadHighlights({ route, all = false, settings, onProgress, signal }) {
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
export async function downloadUserAvatar({ route, onProgress, signal }) {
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
