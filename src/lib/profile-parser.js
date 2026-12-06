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
export function parseCountText(rawText) {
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
export function cleanInstagramRedirectUrl(href) {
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
export function parseProfileHeaderText({ username, headerText, links = [], avatarUrl = '' }) {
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
