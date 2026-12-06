/**
 * Instagram 短码（Shortcode）与 64 位媒体主键（Media PK）双向转换工具。
 * 使用 BigInt 保证 64 位无符号整数精度不丢失。
 */

const IG_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const BASE = 64n;

/** 字符到 64 进制数值的快速查找表 */
const CHAR_INDEX_MAP = new Map();
for (let i = 0; i < IG_ALPHABET.length; i++) {
  CHAR_INDEX_MAP.set(IG_ALPHABET[i], BigInt(i));
}

/**
 * 将 Instagram 帖子短码转换为十进制媒体 PK 字符串。
 * 注意：Instagram 部分特殊或私人帖子的短码可能超过 11 位，通常前 11 位对应 64 位 PK。
 *
 * @param {string} shortcode - 帖子短码（例如 "C8xAbCd1234"）
 * @returns {string|null} 十进制数字字符串格式的 Media PK；非法输入返回 null
 */
export function shortcodeToMediaId(shortcode) {
  if (typeof shortcode !== 'string') {
    return null;
  }
  const trimmed = shortcode.trim();
  if (!trimmed) {
    return null;
  }

  // 若带有超长后缀（部分私有媒体链接），截取标准 11 位主体编码
  const code = trimmed.length > 11 ? trimmed.slice(0, 11) : trimmed;

  let mediaId = 0n;
  for (let i = 0; i < code.length; i++) {
    const val = CHAR_INDEX_MAP.get(code[i]);
    if (val === undefined) {
      return null;
    }
    mediaId = mediaId * BASE + val;
  }
  return mediaId.toString(10);
}

/**
 * 将十进制媒体 PK（或纯数字部分）编码回 Instagram 短码。
 * 若传入形如 "3391234567890123456_12345" 的组合 ID，会自动提取下划线前的媒体 PK。
 *
 * @param {string|number|bigint} mediaId - 媒体 PK
 * @returns {string|null} 对应的 Instagram 短码；非法输入返回 null
 */
export function mediaIdToShortcode(mediaId) {
  if (mediaId === null || mediaId === undefined) {
    return null;
  }
  const raw = String(mediaId).trim().split('_')[0];
  if (!/^\d+$/.test(raw)) {
    return null;
  }

  let num = BigInt(raw);
  if (num === 0n) {
    return IG_ALPHABET[0];
  }

  let result = '';
  while (num > 0n) {
    const rem = Number(num % BASE);
    result = IG_ALPHABET[rem] + result;
    num = num / BASE;
  }
  return result;
}
