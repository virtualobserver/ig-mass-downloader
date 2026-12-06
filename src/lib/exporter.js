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
export function toMarkdownRelativeUrl(localPath) {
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
export function buildPostsJson(postRecords, meta = {}) {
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
export function buildProfileJson(profileInfo, avatarLocalPath = null) {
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
export function normalizeMarkdownImageWidth(value) {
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
export function buildProfileMarkdown(profileInfo, avatarLocalPath = null, options = {}) {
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
export function buildPostsMarkdown(postRecords, meta = {}) {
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
