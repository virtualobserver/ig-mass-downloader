/**
 * MV3 内容脚本经典入口加载器。
 * 通过 chrome.runtime.getURL 动态导入 ESM 主模块，避免额外打包构建步骤。
 */
(async () => {
  try {
    const mainUrl = chrome.runtime.getURL('src/content/main.js');
    const mod = await import(mainUrl);
    if (typeof mod.init === 'function') {
      mod.init();
    }
  } catch (err) {
    console.error('[IG 批量下载助手] 初始化失败:', err);
  }
})();
