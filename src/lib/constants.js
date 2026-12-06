/**
 * 扩展全局常量、默认配置与命名模板变量元数据。
 */

/** Instagram 网页端公开通用 App ID */
export const DEFAULT_IG_APP_ID = '936619743392459';

/** 存储键名常量（仅写入本地 chrome.storage.local） */
export const STORAGE_KEYS = {
  SETTINGS: 'igmd_settings',
  HEADERS: 'igmd_captured_headers',
  QUERY_HASHES: 'igmd_captured_query_hashes',
  FAB_POS: 'igmd_fab_position'
};

/** 扩展默认用户配置 */
export const DEFAULT_SETTINGS = {
  /** 下载落盘方式：'zip' 打包压缩下载，'direct' 调用浏览器逐个直下 */
  downloadMode: 'zip',
  /** 单文件命名模板（不含扩展名） */
  fileTemplate: '{username}/{date}_{shortcode}_{index}',
  /** ZIP 压缩包命名模板（不含 .zip 后缀） */
  archiveTemplate: 'IGMass_{username}_{type}_{date}',
  /** 下载视频时是否同时保存封面缩略图 */
  downloadVideoThumb: false,
  /** 翻页接口请求间隔（毫秒），用于防止触发限流 */
  requestDelayMs: 1200,
  /** 点击帖子内快捷下载按钮时，若为轮播帖是否下载全部媒体 */
  carouselDownloadAll: true,
  /** 是否在帖子卡片和快拍顶部显示快捷下载按钮 */
  showQuickButtons: true,
  /** 是否在下载媒体时同时导出帖子文案与元数据 */
  exportPostContent: false,
  /** 帖子内容导出格式：'md' | 'json' | 'both' */
  exportContentFormat: 'md',
  /** Markdown 导出图片基准显示宽度（像素）；0 表示保留原始 Markdown ![]() 语法 */
  markdownImageWidth: 360
};

/** 供设置弹窗快捷插入的命名模板变量列表 */
export const TEMPLATE_VARIABLES = [
  { key: 'username', label: '用户名', token: '{username}' },
  { key: 'author', label: '主创作者', token: '{author}' },
  { key: 'collab', label: '联合创作', token: '{collab}' },
  { key: 'date', label: '发布日期', token: '{date}' },
  { key: 'datetime', label: '发布时间', token: '{datetime}' },
  { key: 'shortcode', label: '短码', token: '{shortcode}' },
  { key: 'id', label: '媒体ID', token: '{id}' },
  { key: 'index', label: '轮播序号', token: '{index}' },
  { key: 'type', label: '页面类型', token: '{type}' },
  { key: 'collection', label: '收藏夹名', token: '{collection}' }
];

/** 模板预览使用的示例数据 */
export const PREVIEW_SAMPLE_ITEM = {
  username: 'instagram',
  shortcode: 'C8xExample1',
  id: '3391234567890123456',
  takenAt: 1733500800,
  index: 1,
  pageType: 'posts',
  collectionName: 'MySaved',
  ext: 'jpg'
};
