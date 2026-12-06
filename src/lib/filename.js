/**
 * 文件路径模板渲染、Windows 安全路径清洗、255 字符截断与重名去重工具。
 */

/** Windows 下路径片段的非法字符正则与保留设备名 */
const INVALID_SEGMENT_CHARS = /[<>:"\\|?*\x00-\x1f]/g;
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'
]);

/**
 * 清洗单个路径片段（文件名或文件夹名），保证在 Windows 与 ZIP 中完全合法。
 *
 * @param {string} segment - 原始路径片段
 * @returns {string} 清洗后的安全片段
 */
export function sanitizeSegment(segment) {
  if (segment === null || segment === undefined) {
    return '';
  }
  let s = String(segment)
    .replace(INVALID_SEGMENT_CHARS, '_')
    .replace(/\.\.+/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '');

  if (!s) {
    return '';
  }
  if (WINDOWS_RESERVED_NAMES.has(s.toUpperCase())) {
    s = `${s}_file`;
  }
  return s;
}

/**
 * 将秒级 Unix 时间戳格式化为日期与时间字符串（使用本地时区）。
 *
 * @param {number|null|undefined} takenAt - 秒级时间戳
 * @returns {{ date: string, datetime: string }}
 */
export function formatTakenAt(takenAt) {
  if (takenAt === null || takenAt === undefined || Number.isNaN(Number(takenAt))) {
    return { date: '', datetime: '' };
  }
  const d = new Date(Number(takenAt) * 1000);
  if (Number.isNaN(d.getTime())) {
    return { date: '', datetime: '' };
  }
  const pad = (n) => String(n).padStart(2, '0');
  const y = d.getFullYear();
  const m = pad(d.getMonth() + 1);
  const day = pad(d.getDate());
  const hh = pad(d.getHours());
  const mm = pad(d.getMinutes());
  const ss = pad(d.getSeconds());
  return {
    date: `${y}-${m}-${day}`,
    datetime: `${y}-${m}-${day}_${hh}-${mm}-${ss}`
  };
}

/**
 * 清理因空变量留下的多余连续分隔符（如 "a__b"、"_b"、"a_"）。
 *
 * @param {string} seg - 待清理的单个路径段
 * @returns {string} 清理后的路径段
 */
function collapseEmptyDecorators(seg) {
  return seg
    .replace(/_{2,}/g, '_')
    .replace(/-{2,}/g, '-')
    .replace(/^[_\s-]+|[_\s-]+$/g, '');
}

/**
 * 格式化联合创作伙伴列表为紧凑的文件名标记片段（如 collab_creator_a-creator_b）。
 * 超过 2 位合创者时自动截断为前两位加总数标记（-etcN），防止文件路径过长。
 *
 * @param {Array<string>} collabPartners - 联合创作伙伴用户名列表
 * @returns {string} 格式化后的标记，无合创伙伴时返回空字符串
 */
export function formatCollabSegment(collabPartners) {
  if (!Array.isArray(collabPartners) || collabPartners.length === 0) {
    return '';
  }
  const seen = new Set();
  const clean = [];
  for (const raw of collabPartners) {
    const safe = sanitizeSegment(raw);
    if (!safe) {
      continue;
    }
    const lower = safe.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      clean.push(safe);
    }
  }
  if (clean.length === 0) {
    return '';
  }
  if (clean.length <= 2) {
    return `collab_${clean.join('-')}`;
  }
  return `collab_${clean[0]}-${clean[1]}-etc${clean.length}`;
}

/**
 * 按模板与媒体元数据生成相对文件路径（含扩展名，支持 `/` 多级子目录，总长限制 255 字符）。
 *
 * @param {string} template - 用户设置的路径模板
 * @param {object} item - 标准化媒体元数据
 * @param {string} [fallbackBase='IGMedia'] - 全空时的保底文件名
 * @returns {string} 规范化后的安全相对路径
 */
export function renderFilePath(template, item = {}, fallbackBase = 'IGMedia') {
  const tpl = (template && String(template).trim()) || '{username}/{date}_{shortcode}_{index}';
  const { date, datetime } = formatTakenAt(item.takenAt);
  const ext = sanitizeSegment(item.ext || '') || 'bin';
  const collabTag = formatCollabSegment(item.collabPartners);

  const values = {
    username: item.username || 'instagram',
    author: item.primaryAuthor || item.username || 'instagram',
    collab: collabTag,
    date,
    datetime,
    shortcode: item.shortcode || '',
    id: item.id || '',
    index: item.index !== null && item.index !== undefined ? String(item.index) : '',
    type: item.pageType || '',
    collection: item.collectionName || ''
  };

  // 将反斜杠统一视作路径分隔符，逐段替换变量并清洗
  const rawSegments = tpl.replace(/\\/g, '/').split('/');
  const cleanSegments = [];

  for (const rawSeg of rawSegments) {
    if (!rawSeg.trim()) {
      continue;
    }
    const replaced = rawSeg.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) => {
      return values[key] !== undefined ? String(values[key]) : '';
    });
    const sanitized = sanitizeSegment(collapseEmptyDecorators(replaced));
    if (sanitized) {
      cleanSegments.push(sanitized);
    }
  }

  if (cleanSegments.length === 0) {
    cleanSegments.push(sanitizeSegment(fallbackBase) || 'IGMedia');
  }

  // 若存在联合创作者且模板未显式占用 {collab} 变量，自动追加 _collab_xxx 标识（位于 _thumb 与扩展名之前）
  const lastIdx = cleanSegments.length - 1;
  if (collabTag && !/\{collab\}/i.test(tpl)) {
    cleanSegments[lastIdx] = `${cleanSegments[lastIdx]}_${collabTag}`;
  }

  // 若是视频封面缩略图，在最后一段文件名末尾追加 _thumb
  if (item.isThumb) {
    cleanSegments[lastIdx] = `${cleanSegments[lastIdx]}_thumb`;
  }

  // 控制单段长度与整体路径不超过 255 字符（保留扩展名）
  const suffix = item.noExt ? '' : `.${ext}`;
  const dirs = cleanSegments.slice(0, -1).map((d) => d.slice(0, 80));
  let baseName = cleanSegments[lastIdx];

  const dirPrefixLen = dirs.reduce((sum, d) => sum + d.length + 1, 0);
  const maxBaseLen = Math.max(12, 255 - dirPrefixLen - suffix.length);
  if (baseName.length > maxBaseLen) {
    baseName = sanitizeSegment(baseName.slice(0, maxBaseLen)) || 'file';
  }

  return [...dirs, `${baseName}${suffix}`].join('/');
}

/**
 * 渲染压缩包文件名（不含路径斜杠，自动补全 .zip 后缀）。
 *
 * @param {string} template - 压缩包命名模板
 * @param {object} meta - 上下文元数据（username, type, collectionName, takenAt）
 * @returns {string} 合法的 .zip 文件名
 */
export function renderArchiveName(template, meta = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const rendered = renderFilePath(
    (template || 'IGMass_{username}_{type}_{date}').replace(/[\\/]/g, '_'),
    {
      username: meta.username || 'instagram',
      primaryAuthor: meta.primaryAuthor || meta.username || 'instagram',
      collabPartners: meta.collabPartners,
      pageType: meta.pageType || 'media',
      collectionName: meta.collectionName || '',
      takenAt: meta.takenAt || nowSec,
      shortcode: meta.shortcode || '',
      id: meta.id || '',
      noExt: true
    },
    'IGMass_Archive'
  );
  const safeBase = sanitizeSegment(rendered.replace(/\//g, '_')) || 'IGMass_Archive';
  return `${safeBase.slice(0, 240)}.zip`;
}

/**
 * 创建大小写不敏感的路径去重器，重名时自动追加 _2、_3 后缀（Windows NTFS 兼容）。
 *
 * @returns {{ allocate: (relativePath: string) => string }}
 */
export function createDeduplicator() {
  const used = new Set();

  return {
    /**
     * 为候选路径分配唯一不冲突的路径。
     *
     * @param {string} relativePath - 候选相对路径
     * @returns {string} 唯一相对路径
     */
    allocate(relativePath) {
      const normalized = relativePath.replace(/^\/+/, '');
      const lower = normalized.toLowerCase();
      if (!used.has(lower)) {
        used.add(lower);
        return normalized;
      }

      const slashIdx = normalized.lastIndexOf('/');
      const dir = slashIdx >= 0 ? normalized.slice(0, slashIdx + 1) : '';
      const filePart = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
      const dotIdx = filePart.lastIndexOf('.');
      const stem = dotIdx > 0 ? filePart.slice(0, dotIdx) : filePart;
      const ext = dotIdx > 0 ? filePart.slice(dotIdx) : '';

      let counter = 2;
      while (true) {
        const candidate = `${dir}${stem}_${counter}${ext}`;
        const candidateLower = candidate.toLowerCase();
        if (!used.has(candidateLower)) {
          used.add(candidateLower);
          return candidate;
        }
        counter++;
      }
    }
  };
}
