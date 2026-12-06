/**
 * 纯 JavaScript 零依赖 UTF-8 STORE 模式 ZIP 打包器。
 * 遵循 PKZIP APPNOTE 规范（Method 0 无压缩存储 + IEEE 802.3 CRC32 + UTF-8 标志位 0x0800）。
 * 适用于图片（JPG）与视频（MP4）等已高度压缩媒体文件的极速低内存打包。
 */

const textEncoder = new TextEncoder();

/** 预计算标准 IEEE 802.3 CRC32 查找表（多项式 0xEDB88320） */
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

/**
 * 计算 Uint8Array 的标准 CRC32 校验和。
 *
 * @param {Uint8Array} bytes - 输入字节数组
 * @returns {number} 32 位无符号 CRC32 值
 */
export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 将 Date 对象转换为 MS-DOS 时间与日期字段（ZIP 规范要求）。
 *
 * @param {Date} date - 修改时间
 * @returns {{ dosTime: number, dosDate: number }}
 */
function toDosDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = Math.floor(d.getSeconds() / 2);

  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

/**
 * ZIP 归档增量构建器。
 */
export class ZipBuilder {
  constructor() {
    /** 已打包的数据块列表（Local File Header + 文件字节），按写入顺序存放 */
    this._localChunks = [];
    /** 中央目录记录元数据 */
    this._entries = [];
    /** 当前累计偏移量（字节） */
    this._offset = 0;
  }

  /**
   * 获取当前已添加的文件数量。
   *
   * @returns {number}
   */
  get fileCount() {
    return this._entries.length;
  }

  /**
   * 向 ZIP 归档中添加一个文件。
   *
   * @param {string} relativePath - 归档内相对路径（使用 `/` 分隔，支持 UTF-8 中文）
   * @param {Uint8Array|ArrayBuffer} data - 文件二进制内容
   * @param {Date} [mtime=new Date()] - 文件修改时间
   */
  addFile(relativePath, data, mtime = new Date()) {
    const cleanPath = String(relativePath)
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');
    if (!cleanPath) {
      throw new Error('ZIP 文件路径不能为空');
    }

    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const nameBytes = textEncoder.encode(cleanPath);
    const fileCrc = crc32(bytes);
    const size = bytes.length;
    const { dosTime, dosDate } = toDosDateTime(mtime);

    // 构造 30 字节 Local File Header（签名 0x04034b50）
    const header = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x04034b50, true);  // Local file header signature
    view.setUint16(4, 20, true);          // 解压所需最低版本 2.0
    view.setUint16(6, 0x0800, true);      // Bit 11 = 1 表示文件名采用 UTF-8 编码
    view.setUint16(8, 0, true);           // Compression method = 0 (STORE 无压缩)
    view.setUint16(10, dosTime, true);    // 最后修改时间
    view.setUint16(12, dosDate, true);    // 最后修改日期
    view.setUint32(14, fileCrc, true);    // CRC-32
    view.setUint32(18, size, true);       // 压缩后大小（STORE 模式等于原始大小）
    view.setUint32(22, size, true);       // 未压缩大小
    view.setUint16(26, nameBytes.length, true); // 文件名长度
    view.setUint16(28, 0, true);          // Extra field 长度
    header.set(nameBytes, 30);

    const localHeaderOffset = this._offset;
    this._localChunks.push(header, bytes);
    this._offset += header.length + bytes.length;

    this._entries.push({
      nameBytes,
      fileCrc,
      size,
      dosTime,
      dosDate,
      localHeaderOffset
    });
  }

  /**
   * 构造中央目录与结束记录（EOCD），返回所有分片和总字节长度。
   *
   * @returns {{ parts: Uint8Array[], totalSize: number }}
   */
  _finalizeParts() {
    const centralChunks = [];
    let centralSize = 0;

    for (const entry of this._entries) {
      // 46 字节 Central Directory File Header（签名 0x02014b50）
      const cd = new Uint8Array(46 + entry.nameBytes.length);
      const view = new DataView(cd.buffer);
      view.setUint32(0, 0x02014b50, true);         // Central file header signature
      view.setUint16(4, 20, true);                 // Version made by (2.0)
      view.setUint16(6, 20, true);                 // Version needed to extract (2.0)
      view.setUint16(8, 0x0800, true);             // UTF-8 文件名标志位
      view.setUint16(10, 0, true);                 // Compression method = 0 (STORE)
      view.setUint16(12, entry.dosTime, true);     // 修改时间
      view.setUint16(14, entry.dosDate, true);     // 修改日期
      view.setUint32(16, entry.fileCrc, true);     // CRC-32
      view.setUint32(20, entry.size, true);        // 压缩后大小
      view.setUint32(24, entry.size, true);        // 未压缩大小
      view.setUint16(28, entry.nameBytes.length, true); // 文件名长度
      view.setUint16(30, 0, true);                 // Extra field 长度
      view.setUint16(32, 0, true);                 // File comment 长度
      view.setUint16(34, 0, true);                 // Disk number start
      view.setUint16(36, 0, true);                 // Internal file attributes
      view.setUint32(38, 0, true);                 // External file attributes
      view.setUint32(42, entry.localHeaderOffset, true); // Local header 相对偏移
      cd.set(entry.nameBytes, 46);

      centralChunks.push(cd);
      centralSize += cd.length;
    }

    // 22 字节 End of Central Directory Record（签名 0x06054b50）
    const eocd = new Uint8Array(22);
    const eocdView = new DataView(eocd.buffer);
    eocdView.setUint32(0, 0x06054b50, true);               // EOCD signature
    eocdView.setUint16(4, 0, true);                        // Number of this disk
    eocdView.setUint16(6, 0, true);                        // Disk where central directory starts
    eocdView.setUint16(8, this._entries.length, true);     // 本卷条目数
    eocdView.setUint16(10, this._entries.length, true);    // 总条目数
    eocdView.setUint32(12, centralSize, true);             // Central Directory 总字节数
    eocdView.setUint32(16, this._offset, true);            // Central Directory 起始偏移
    eocdView.setUint16(20, 0, true);                       // ZIP 注释长度

    const parts = [...this._localChunks, ...centralChunks, eocd];
    const totalSize = this._offset + centralSize + eocd.length;
    return { parts, totalSize };
  }

  /**
   * 打包为浏览器 Blob 对象（用于生成下载链接）。
   *
   * @returns {Blob}
   */
  buildBlob() {
    const { parts } = this._finalizeParts();
    return new Blob(parts, { type: 'application/zip' });
  }

  /**
   * 打包为单个连续 Uint8Array（用于 Node 测试或二进制写入）。
   *
   * @returns {Uint8Array}
   */
  buildUint8Array() {
    const { parts, totalSize } = this._finalizeParts();
    const out = new Uint8Array(totalSize);
    let pos = 0;
    for (const part of parts) {
      out.set(part, pos);
      pos += part.length;
    }
    return out;
  }
}
