/**
 * Content Script 主逻辑入口。
 * 负责挂载 UI、监听 Instagram SPA 路由切换以及响应工具栏图标点击消息。
 */

import { DownloaderUI } from './ui.js';

let initialized = false;

/**
 * 初始化扩展前台 UI 与路由监听（幂等，防止重复挂载）。
 */
export async function init() {
  if (initialized) {
    return;
  }
  initialized = true;

  const ui = new DownloaderUI();
  await ui.mount();

  let lastHref = location.href;
  const checkRouteChange = () => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      ui.syncTheme();
      ui.onRouteChange(location.pathname, location.search);
    }
  };

  // Instagram 为单页应用，结合 popstate 与低频轮询捕获 pushState 路由切换
  window.addEventListener('popstate', checkRouteChange);
  setInterval(checkRouteChange, 700);

  // 监听来自后台 Service Worker（点击扩展图标）的面板开关指令
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message && message.action === 'toggle_panel') {
      ui.toggleDrawer();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
}
