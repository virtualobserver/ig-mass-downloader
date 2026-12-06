/**
 * 前台交互 UI 模块：悬浮触发按钮、主操作抽屉、设置弹窗、进度弹窗与网格勾选模式。
 * 所有 DOM 操作均使用安全的 textContent 与 createElement，不拼接危险 HTML。
 */

import { DEFAULT_SETTINGS, PREVIEW_SAMPLE_ITEM, STORAGE_KEYS, TEMPLATE_VARIABLES } from '../lib/constants.js';
import { renderArchiveName, renderFilePath } from '../lib/filename.js';
import { extractShortcodeFromHref, parseInstagramRoute } from '../lib/route.js';
import {
  downloadAllPosts,
  downloadByDateRange,
  downloadBySequence,
  downloadHighlights,
  downloadSelectedShortcodes,
  downloadSinglePost,
  downloadStories,
  downloadUserAvatar,
  executeMediaDownload,
  loadSettings,
  saveSettings
} from './downloader.js';
import { extractUserProfileFromDom } from './ig-client.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Markdown 导出图片显示尺寸可选挡位（与设置弹窗、面板快捷区共享） */
const MARKDOWN_IMAGE_WIDTH_OPTIONS = [
  { value: '280', label: 'Markdown 图片尺寸：紧凑小图 (280px)' },
  { value: '360', label: 'Markdown 图片尺寸：适中 (360px，推荐)' },
  { value: '480', label: 'Markdown 图片尺寸：较大预览 (480px)' },
  { value: '0', label: 'Markdown 图片尺寸：原始大小 (![]() 语法)' }
];

/** 构建 Markdown 图片显示尺寸下拉选择框 */
function createMarkdownWidthSelect() {
  const select = el('select', 'igmd-input');
  for (const optDef of MARKDOWN_IMAGE_WIDTH_OPTIONS) {
    const opt = el('option', '', optDef.label);
    opt.value = optDef.value;
    select.appendChild(opt);
  }
  return select;
}

/** 构建简洁描边风格的下载 SVG 图标（2px 描边，继承 currentColor） */
function createDownloadSvg(size = 24) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M12 3v12m0 0l-4.5-4.5M12 15l4.5-4.5M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2');
  svg.appendChild(path);
  return svg;
}

/** 创建带类名与文本内容的 DOM 辅助函数 */
function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== '') {
    node.textContent = text;
  }
  return node;
}

/** 格式化当天 YYYY-MM-DD 字符串 */
function todayDateStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 检测 Instagram 当前界面是否为深色背景 */
function detectInstagramDarkTheme() {
  const bg = getComputedStyle(document.body).backgroundColor;
  const match = bg && bg.match(/\d+/g);
  if (match && match.length >= 3) {
    const [r, g, b] = match.map(Number);
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return luminance < 0.45;
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches || false;
}

/**
 * IG 下载助手 UI 控制器。
 */
export class DownloaderUI {
  constructor() {
    this.root = null;
    this.fab = null;
    this.fabBadge = null;
    this.drawer = null;
    this.drawerBody = null;
    this.selectBar = null;
    this.selectCountEl = null;

    this.settingsModal = null;
    this.progressModal = null;

    this.isDrawerOpen = false;
    this.isSelectMode = false;
    this.selectedShortcodes = new Set();
    this.currentRoute = parseInstagramRoute(location.pathname, location.search);
    this.settings = { ...DEFAULT_SETTINGS };

    this.activeAbortController = null;
    this.lastFailedState = null;
    this.gridObserver = null;
    this.quickBtnObserver = null;
  }

  /** 初始化根节点、主题同步与交互组件 */
  async mount() {
    if (this.root) {
      return;
    }
    this.settings = await loadSettings();

    this.root = el('div', 'igmd-root');
    this.syncTheme();

    await this.buildFab();
    this.buildDrawer();
    this.buildSelectBar();
    this.buildSettingsModal();
    this.buildProgressModal();

    // 挂载到 body 头部，使低层级的悬浮按钮在官方弹窗弹出时自然退居遮罩下方
    document.body.prepend(this.root);
    this.refreshRouteUI();
    this.startQuickButtonObserver();
  }

  /** 根据 Instagram 页面亮度同步深浅色变量 */
  syncTheme() {
    if (!this.root) {
      return;
    }
    this.root.classList.toggle('igmd-dark', detectInstagramDarkTheme());
  }

  /** 创建右下角悬浮触发按钮（仿“消息”胶囊造型且颜色区分，支持自动对齐原生“消息”上方与拖拽记忆） */
  async buildFab() {
    this.fab = el('button', 'igmd-fab');
    this.fab.type = 'button';
    this.fab.title = '点击展开下载面板；按住可拖拽位置';

    const iconWrap = el('span', 'igmd-fab-icon');
    iconWrap.appendChild(createDownloadSvg(20));
    const labelEl = el('span', 'igmd-fab-label', 'IG 下载');
    this.fabBadge = el('span', 'igmd-fab-badge', '就绪');
    this.fab.append(iconWrap, labelEl, this.fabBadge);

    let hasCustomPos = false;
    try {
      const saved = await chrome.storage.local.get(STORAGE_KEYS.FAB_POS);
      const pos = saved[STORAGE_KEYS.FAB_POS];
      if (pos && typeof pos.bottom === 'number' && typeof pos.right === 'number') {
        hasCustomPos = true;
        this.fab.style.bottom = `${Math.max(12, pos.bottom)}px`;
        this.fab.style.right = `${Math.max(12, pos.right)}px`;
      }
    } catch {
      // 忽略本地坐标读取异常
    }

    this.hasCustomFabPos = hasCustomPos;

    let dragging = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let startRight = 47;
    let startBottom = 100;

    this.fab.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) {
        return;
      }
      dragging = true;
      moved = false;
      startX = e.clientX;
      startY = e.clientY;
      const rect = this.fab.getBoundingClientRect();
      startRight = window.innerWidth - rect.right;
      startBottom = window.innerHeight - rect.bottom;
      this.fab.setPointerCapture?.(e.pointerId);
    });

    this.fab.addEventListener('pointermove', (e) => {
      if (!dragging) {
        return;
      }
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!moved && Math.hypot(dx, dy) > 5) {
        moved = true;
        this.fab.classList.add('igmd-dragging');
      }
      if (!moved) {
        return;
      }
      const maxRight = Math.max(12, window.innerWidth - this.fab.offsetWidth - 12);
      const maxBottom = Math.max(12, window.innerHeight - this.fab.offsetHeight - 12);
      const nextRight = Math.min(maxRight, Math.max(12, startRight - dx));
      const nextBottom = Math.min(maxBottom, Math.max(12, startBottom - dy));
      this.fab.style.right = `${Math.round(nextRight)}px`;
      this.fab.style.bottom = `${Math.round(nextBottom)}px`;
    });

    const endDrag = async () => {
      if (!dragging) {
        return;
      }
      dragging = false;
      this.fab.classList.remove('igmd-dragging');
      if (moved) {
        this.hasCustomFabPos = true;
        const right = parseFloat(this.fab.style.right) || 47;
        const bottom = parseFloat(this.fab.style.bottom) || 100;
        try {
          await chrome.storage.local.set({ [STORAGE_KEYS.FAB_POS]: { right, bottom } });
        } catch {
          // 忽略位置写入异常
        }
      }
    };

    this.fab.addEventListener('pointerup', endDrag);
    this.fab.addEventListener('pointercancel', endDrag);
    this.fab.addEventListener('click', (e) => {
      if (moved) {
        e.preventDefault();
        e.stopPropagation();
        moved = false;
        return;
      }
      this.toggleDrawer();
    });

    this.root.appendChild(this.fab);
    if (!hasCustomPos) {
      // 延迟对齐，等待 Instagram 页面“消息”按钮渲染到位
      setTimeout(() => this.alignFabAboveMessages(), 500);
    }
  }

  /** 若用户未手动拖动位置，自动将悬浮按钮对齐到页面右下角原生“消息”按钮正上方 */
  alignFabAboveMessages() {
    if (!this.fab || this.hasCustomFabPos) {
      return;
    }
    const candidates = document.querySelectorAll('div[role="button"], button, a');
    for (const node of candidates) {
      const text = (node.innerText || '').trim();
      if (text !== '消息' && text !== 'Messages') {
        continue;
      }
      const r = node.getBoundingClientRect();
      if (r.width >= 120 && r.bottom > window.innerHeight - 140) {
        // 使用 documentElement.clientWidth 计算不含垂直滚动条的可视区宽度，实现右边缘严丝合缝对齐
        const viewportW = document.documentElement.clientWidth || window.innerWidth;
        const viewportH = document.documentElement.clientHeight || window.innerHeight;
        const right = Math.max(16, Math.round(viewportW - r.right));
        const bottom = Math.max(92, Math.round(viewportH - r.top + 12));
        this.fab.style.right = `${right}px`;
        this.fab.style.bottom = `${bottom}px`;
        return;
      }
    }
  }

  /** 创建右侧滑出主操作面板 */
  buildDrawer() {
    this.drawer = el('div', 'igmd-drawer igmd-hidden');

    const header = el('div', 'igmd-drawer-header');
    const brand = el('div', 'igmd-brand');
    brand.appendChild(el('span', 'igmd-brand-dot'));
    brand.appendChild(el('span', '', 'IG 批量下载助手'));

    const actions = el('div', 'igmd-header-actions');
    const settingsBtn = el('button', 'igmd-icon-btn', '⚙');
    settingsBtn.type = 'button';
    settingsBtn.title = '下载设置与命名模板';
    settingsBtn.addEventListener('click', () => this.openSettingsModal());

    const closeBtn = el('button', 'igmd-icon-btn', '✕');
    closeBtn.type = 'button';
    closeBtn.title = '收起面板';
    closeBtn.addEventListener('click', () => this.toggleDrawer(false));

    actions.append(settingsBtn, closeBtn);
    header.append(brand, actions);

    this.drawerBody = el('div', 'igmd-drawer-body');
    this.drawer.append(header, this.drawerBody);
    this.root.appendChild(this.drawer);
  }

  /** 创建网格勾选模式下的底部浮动操作条 */
  buildSelectBar() {
    this.selectBar = el('div', 'igmd-select-bar igmd-hidden');
    this.selectCountEl = el('span', '', '已选 0 个帖子');
    this.selectCountEl.style.fontWeight = '600';

    const selectVisibleBtn = el('button', 'igmd-btn igmd-btn-secondary', '全选当前可见');
    selectVisibleBtn.type = 'button';
    selectVisibleBtn.addEventListener('click', () => this.selectAllVisibleGridPosts());

    const clearBtn = el('button', 'igmd-btn igmd-btn-secondary', '清空');
    clearBtn.type = 'button';
    clearBtn.addEventListener('click', () => this.clearSelectedPosts());

    const dlBtn = el('button', 'igmd-btn igmd-btn-primary', '下载所选');
    dlBtn.type = 'button';
    dlBtn.addEventListener('click', () => {
      this.runTask('下载已勾选帖子', (onProgress, signal) =>
        downloadSelectedShortcodes({
          shortcodes: Array.from(this.selectedShortcodes),
          route: this.currentRoute,
          settings: this.settings,
          onProgress,
          signal
        })
      );
    });

    const exitBtn = el('button', 'igmd-btn igmd-btn-secondary', '退出勾选');
    exitBtn.type = 'button';
    exitBtn.addEventListener('click', () => {
      this.setSelectMode(false);
      this.refreshRouteUI();
    });

    this.selectBar.append(this.selectCountEl, selectVisibleBtn, clearBtn, dlBtn, exitBtn);
    this.root.appendChild(this.selectBar);
  }

  /** 创建设置弹窗 */
  buildSettingsModal() {
    const backdrop = el('div', 'igmd-modal-backdrop igmd-hidden');
    const modal = el('div', 'igmd-modal');

    const header = el('div', 'igmd-modal-header');
    header.appendChild(el('span', '', '下载设置与命名模板'));
    const closeBtn = el('button', 'igmd-icon-btn', '✕');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => backdrop.classList.add('igmd-hidden'));
    header.appendChild(closeBtn);

    const body = el('div', 'igmd-modal-body');

    // 1. 下载模式选择
    const modeField = el('div');
    modeField.appendChild(el('label', 'igmd-field-label', '下载保存模式'));
    const modeSelect = el('select', 'igmd-input');
    const optZip = el('option', '', '打包为单个 ZIP 压缩包（推荐批量下载）');
    optZip.value = 'zip';
    const optDirect = el('option', '', '调用浏览器逐个直接保存');
    optDirect.value = 'direct';
    modeSelect.append(optZip, optDirect);
    modeField.appendChild(modeSelect);

    // 2. 文件命名模板 + 变量芯片 + 实时预览
    const fileField = el('div');
    fileField.appendChild(el('label', 'igmd-field-label', '单文件命名模板（使用 / 可分文件夹）'));
    const fileInput = el('input', 'igmd-input');
    const filePreview = el('div', 'igmd-preview-box');
    const chipsBox = el('div', 'igmd-chips');
    for (const v of TEMPLATE_VARIABLES) {
      const chip = el('button', 'igmd-chip', `${v.label} ${v.token}`);
      chip.type = 'button';
      chip.addEventListener('click', () => {
        fileInput.value = `${fileInput.value}${fileInput.value.endsWith('/') || fileInput.value.endsWith('_') || !fileInput.value ? '' : '_'}${v.token}`;
        updatePreviews();
      });
      chipsBox.appendChild(chip);
    }
    fileField.append(fileInput, chipsBox, filePreview);

    // 3. 压缩包命名模板 + 实时预览
    const archiveField = el('div');
    archiveField.appendChild(el('label', 'igmd-field-label', 'ZIP 压缩包命名模板'));
    const archiveInput = el('input', 'igmd-input');
    const archivePreview = el('div', 'igmd-preview-box');
    archiveField.append(archiveInput, archivePreview);

    // 4. 开关选项与请求间隔
    const optsField = el('div');
    const thumbRow = el('label', 'igmd-row');
    const thumbChk = el('input');
    thumbChk.type = 'checkbox';
    thumbRow.append(thumbChk, el('span', '', '下载视频时同时保存封面图 (.jpg)'));

    const carouselRow = el('label', 'igmd-row');
    const carouselChk = el('input');
    carouselChk.type = 'checkbox';
    carouselRow.append(carouselChk, el('span', '', '帖子内快捷下载按钮自动下载轮播全部媒体'));

    const quickRow = el('label', 'igmd-row');
    const quickChk = el('input');
    quickChk.type = 'checkbox';
    quickRow.append(quickChk, el('span', '', '在帖子与快拍页面显示快捷下载按钮'));

    // 导出帖子文案与元数据选项
    const exportRow = el('label', 'igmd-row');
    const exportChk = el('input');
    exportChk.type = 'checkbox';
    exportRow.append(exportChk, el('span', '', '同时保存帖子内容（文案/发布时间/链接）'));

    const exportFmtLabel = el('label', 'igmd-field-label', '帖子内容导出格式');
    exportFmtLabel.style.marginTop = '6px';
    const exportFmtSelect = el('select', 'igmd-input');
    const fmtMd = el('option', '', 'Markdown (.md，自动引用打包的本地图片/视频)');
    fmtMd.value = 'md';
    const fmtJson = el('option', '', 'JSON (.json，结构化元数据与本地文件路径)');
    fmtJson.value = 'json';
    const fmtBoth = el('option', '', '同时导出 Markdown + JSON');
    fmtBoth.value = 'both';
    exportFmtSelect.append(fmtMd, fmtJson, fmtBoth);

    const mdWidthLabel = el('label', 'igmd-field-label', 'Markdown 图片显示尺寸');
    mdWidthLabel.style.marginTop = '6px';
    const mdImgWidthSelect = createMarkdownWidthSelect();

    const delayLabel = el('label', 'igmd-field-label');
    delayLabel.style.marginTop = '8px';
    const delayInput = el('input', 'igmd-input');
    delayInput.type = 'range';
    delayInput.min = '400';
    delayInput.max = '4000';
    delayInput.step = '200';
    const syncDelayLabel = () => {
      delayLabel.textContent = `翻页请求间隔：${delayInput.value} ms（适当调大可避免被限流）`;
    };
    delayInput.addEventListener('input', syncDelayLabel);

    optsField.append(
      thumbRow,
      carouselRow,
      quickRow,
      exportRow,
      exportFmtLabel,
      exportFmtSelect,
      mdWidthLabel,
      mdImgWidthSelect,
      delayLabel,
      delayInput
    );
    body.append(modeField, fileField, archiveField, optsField);

    const updatePreviews = () => {
      filePreview.textContent = `示例路径：${renderFilePath(fileInput.value, PREVIEW_SAMPLE_ITEM)}`;
      archivePreview.textContent = `示例压缩包：${renderArchiveName(archiveInput.value, PREVIEW_SAMPLE_ITEM)}`;
    };
    fileInput.addEventListener('input', updatePreviews);
    archiveInput.addEventListener('input', updatePreviews);

    const footer = el('div', 'igmd-modal-footer');
    const resetBtn = el('button', 'igmd-btn igmd-btn-secondary', '恢复默认');
    resetBtn.type = 'button';
    resetBtn.style.width = 'auto';
    resetBtn.addEventListener('click', async () => {
      fillValues(DEFAULT_SETTINGS);
      this.hasCustomFabPos = false;
      if (this.fab) {
        this.fab.style.right = '47px';
        this.fab.style.bottom = '100px';
      }
      try {
        await chrome.storage.local.remove(STORAGE_KEYS.FAB_POS);
      } catch {
        // 忽略重置坐标异常
      }
      this.alignFabAboveMessages();
    });

    const cancelBtn = el('button', 'igmd-btn igmd-btn-secondary', '取消');
    cancelBtn.type = 'button';
    cancelBtn.style.width = 'auto';
    cancelBtn.addEventListener('click', () => backdrop.classList.add('igmd-hidden'));

    const saveBtn = el('button', 'igmd-btn igmd-btn-primary', '保存设置');
    saveBtn.type = 'button';
    saveBtn.style.width = 'auto';
    saveBtn.addEventListener('click', async () => {
      const parsedWidth = Number(mdImgWidthSelect.value);
      this.settings = await saveSettings({
        downloadMode: modeSelect.value,
        fileTemplate: fileInput.value.trim() || DEFAULT_SETTINGS.fileTemplate,
        archiveTemplate: archiveInput.value.trim() || DEFAULT_SETTINGS.archiveTemplate,
        downloadVideoThumb: thumbChk.checked,
        carouselDownloadAll: carouselChk.checked,
        showQuickButtons: quickChk.checked,
        exportPostContent: exportChk.checked,
        exportContentFormat: exportFmtSelect.value,
        markdownImageWidth: Number.isFinite(parsedWidth) ? parsedWidth : DEFAULT_SETTINGS.markdownImageWidth,
        requestDelayMs: Number(delayInput.value) || DEFAULT_SETTINGS.requestDelayMs
      });
      backdrop.classList.add('igmd-hidden');
      this.refreshRouteUI();
      if (!this.settings.showQuickButtons) {
        document.querySelectorAll('.igmd-quick-btn, .igmd-story-quick-btn').forEach((n) => n.remove());
      }
    });

    footer.append(resetBtn, cancelBtn, saveBtn);
    modal.append(header, body, footer);
    backdrop.appendChild(modal);
    this.root.appendChild(backdrop);

    const fillValues = (cfg) => {
      modeSelect.value = cfg.downloadMode;
      fileInput.value = cfg.fileTemplate;
      archiveInput.value = cfg.archiveTemplate;
      thumbChk.checked = Boolean(cfg.downloadVideoThumb);
      carouselChk.checked = Boolean(cfg.carouselDownloadAll);
      quickChk.checked = Boolean(cfg.showQuickButtons);
      exportChk.checked = Boolean(cfg.exportPostContent);
      exportFmtSelect.value = cfg.exportContentFormat || 'md';
      mdImgWidthSelect.value = String(cfg.markdownImageWidth ?? DEFAULT_SETTINGS.markdownImageWidth);
      delayInput.value = String(cfg.requestDelayMs);
      syncDelayLabel();
      updatePreviews();
    };

    this.settingsModal = {
      backdrop,
      fillValues
    };
  }

  /** 创建下载进度弹窗 */
  buildProgressModal() {
    const backdrop = el('div', 'igmd-modal-backdrop igmd-hidden');
    const modal = el('div', 'igmd-modal');

    const header = el('div', 'igmd-modal-header');
    const titleEl = el('span', '', '下载任务');
    header.appendChild(titleEl);

    const body = el('div', 'igmd-modal-body');

    const stageRow = el('div', 'igmd-stage-row');
    const stageBadge = el('span', 'igmd-stage-badge', '准备中');
    const pctEl = el('span', 'igmd-progress-pct', '0%');
    stageRow.append(stageBadge, pctEl);

    const msgEl = el('div', 'igmd-progress-msg', '准备中...');
    const track = el('div', 'igmd-progress-track');
    const bar = el('div', 'igmd-progress-bar');
    track.appendChild(bar);

    const statsEl = el('div', 'igmd-stats-row');
    const countText = el('span', '', '0 / 0');
    const failText = el('span', '', '成功 0 · 失败 0');
    statsEl.append(countText, failText);

    const errorBox = el('div', 'igmd-error-box igmd-hidden');
    body.append(stageRow, msgEl, track, statsEl, errorBox);

    const footer = el('div', 'igmd-modal-footer');
    const retryBtn = el('button', 'igmd-btn igmd-btn-primary igmd-hidden', '重试失败项');
    retryBtn.type = 'button';
    retryBtn.style.width = 'auto';

    const cancelBtn = el('button', 'igmd-btn igmd-btn-danger', '取消任务');
    cancelBtn.type = 'button';
    cancelBtn.style.width = 'auto';

    const closeBtn = el('button', 'igmd-btn igmd-btn-secondary igmd-hidden', '关闭');
    closeBtn.type = 'button';
    closeBtn.style.width = 'auto';

    cancelBtn.addEventListener('click', () => {
      this.activeAbortController?.abort();
    });
    closeBtn.addEventListener('click', () => {
      backdrop.classList.add('igmd-hidden');
    });
    retryBtn.addEventListener('click', () => {
      if (!this.lastFailedState || this.lastFailedState.mediaList.length === 0) {
        return;
      }
      const { mediaList, meta } = this.lastFailedState;
      this.runTask('重试失败项', (onProgress, signal) =>
        executeMediaDownload(mediaList, meta, this.settings, onProgress, signal)
      );
    });

    footer.append(retryBtn, cancelBtn, closeBtn);
    modal.append(header, body, footer);
    backdrop.appendChild(modal);
    this.root.appendChild(backdrop);

    this.progressModal = {
      backdrop,
      titleEl,
      stageBadge,
      pctEl,
      msgEl,
      bar,
      countText,
      failText,
      errorBox,
      retryBtn,
      cancelBtn,
      closeBtn
    };
  }

  /** 打开设置弹窗并回填当前配置 */
  openSettingsModal() {
    this.settingsModal.fillValues(this.settings);
    this.settingsModal.backdrop.classList.remove('igmd-hidden');
  }

  /** 切换主操作抽屉展开/收起 */
  toggleDrawer(forceState) {
    this.isDrawerOpen = typeof forceState === 'boolean' ? forceState : !this.isDrawerOpen;
    this.drawer.classList.toggle('igmd-hidden', !this.isDrawerOpen);
    if (this.isDrawerOpen) {
      this.syncTheme();
      this.refreshRouteUI();
    }
  }

  /** 路由变更时更新上下文信息及面板可用选项 */
  onRouteChange(pathname, search) {
    this.currentRoute = parseInstagramRoute(pathname, search);
    if (this.isSelectMode && !this.currentRoute.supportsSelect) {
      this.setSelectMode(false);
    }
    this.refreshRouteUI();
    this.injectProfileAvatarButton();
  }

  /** 重新渲染面板主体内容 */
  refreshRouteUI() {
    if (!this.drawerBody) {
      return;
    }
    const r = this.currentRoute;
    this.fabBadge.textContent = r.username ? `@${r.username}` : r.label.slice(0, 6);

    this.drawerBody.innerHTML = '';

    // 1. 当前页面上下文卡片
    const ctxCard = el('div', 'igmd-context-card');
    ctxCard.appendChild(el('div', 'igmd-context-title', `当前识别：${r.label}`));
    const modeName = this.settings.downloadMode === 'zip' ? 'ZIP 打包下载' : '逐个直下';
    ctxCard.appendChild(el('div', 'igmd-context-sub', `保存模式：${modeName} · 纯本地处理，无任何外部追踪`));
    this.drawerBody.appendChild(ctxCard);

    // 1.2 抽屉首屏快捷工具行（无需滚动即可点击下载高清头像与快拍）
    if (r.username) {
      const quickBar = el('div', 'igmd-row');
      const avatarQuickBtn = el('button', 'igmd-btn igmd-btn-secondary', '下载高清头像');
      avatarQuickBtn.type = 'button';
      avatarQuickBtn.title = `下载 @${r.username} 高清头像`;
      avatarQuickBtn.addEventListener('click', () => {
        this.runTask('下载用户头像', (onProgress, signal) =>
          downloadUserAvatar({
            route: r,
            onProgress,
            signal
          })
        );
      });
      quickBar.appendChild(avatarQuickBtn);

      if (r.supportsStories) {
        const storyQuickBtn = el('button', 'igmd-btn igmd-btn-secondary', '下载快拍');
        storyQuickBtn.type = 'button';
        storyQuickBtn.title = `下载 @${r.username} 的全部快拍`;
        storyQuickBtn.addEventListener('click', () => {
          this.runTask('下载快拍', (onProgress, signal) =>
            downloadStories({
              route: r,
              settings: this.settings,
              onProgress,
              signal
            })
          );
        });
        quickBar.appendChild(storyQuickBtn);
      }

      this.drawerBody.appendChild(quickBar);
    }

    // 1.5 面板内快捷“同时保存帖子内容”开关与导出格式选择
    const contentOptCard = el('div', 'igmd-inline-option');
    const contentRow = el('label', 'igmd-row');
    contentRow.style.cursor = 'pointer';
    const contentChk = el('input');
    contentChk.type = 'checkbox';
    contentChk.checked = Boolean(this.settings.exportPostContent);
    contentRow.append(contentChk, el('span', '', '同时保存帖子内容（文案 / 元数据）'));

    const formatSelect = el('select', 'igmd-input');
    const fMd = el('option', '', 'Markdown (posts.md，引用本地图片)');
    fMd.value = 'md';
    const fJson = el('option', '', 'JSON (posts.json，结构化数据)');
    fJson.value = 'json';
    const fBoth = el('option', '', '同时导出 MD + JSON');
    fBoth.value = 'both';
    formatSelect.append(fMd, fJson, fBoth);
    formatSelect.value = this.settings.exportContentFormat || 'md';
    formatSelect.disabled = !contentChk.checked;

    const imgWidthSelect = createMarkdownWidthSelect();
    imgWidthSelect.value = String(this.settings.markdownImageWidth ?? DEFAULT_SETTINGS.markdownImageWidth);
    const syncContentSelectStates = () => {
      formatSelect.disabled = !contentChk.checked;
      imgWidthSelect.disabled = !contentChk.checked || formatSelect.value === 'json';
    };
    syncContentSelectStates();

    contentChk.addEventListener('change', async () => {
      syncContentSelectStates();
      this.settings = await saveSettings({
        ...this.settings,
        exportPostContent: contentChk.checked
      });
    });
    formatSelect.addEventListener('change', async () => {
      syncContentSelectStates();
      this.settings = await saveSettings({
        ...this.settings,
        exportContentFormat: formatSelect.value
      });
    });
    imgWidthSelect.addEventListener('change', async () => {
      const parsedWidth = Number(imgWidthSelect.value);
      this.settings = await saveSettings({
        ...this.settings,
        markdownImageWidth: Number.isFinite(parsedWidth) ? parsedWidth : DEFAULT_SETTINGS.markdownImageWidth
      });
    });

    contentOptCard.append(contentRow, formatSelect, imgWidthSelect);
    this.drawerBody.appendChild(contentOptCard);

    // 2. 一键下载全部帖子/Reels区（在主页、Reels、被标记、收藏夹等支持批量的页面展示）
    if (r.supportsBatch) {
      const domProfile = r.username ? extractUserProfileFromDom(r.username) : null;
      const isReelsTab = r.pageType === 'profile_reels';
      const isTaggedTab = r.pageType === 'profile_tagged';
      const isSavedTab = r.pageType === 'saved_all' || r.pageType === 'saved_collection';
      // 仅帖子主栏显示全账号总帖子数参考，避免 Reels/Tagged 选项卡误把帖子总数当成 Reels 数量
      const countHint =
        r.pageType === 'profile_posts' && domProfile?.postsCount ? `（简介标注约 ${domProfile.postsCount} 条）` : '';

      const batchTitle = isReelsTab
        ? '一键下载全部 Reels'
        : isTaggedTab
          ? '一键下载全部被标记帖子'
          : isSavedTab
            ? '一键下载全部收藏'
            : `一键下载全部帖子${countHint}`;
      const batchBtnText = isReelsTab
        ? '下载当前页全部 Reels'
        : isTaggedTab
          ? '下载当前页全部被标记帖子'
          : isSavedTab
            ? '下载当前页全部收藏'
            : '下载当前页全部帖子';
      const batchDesc = isReelsTab
        ? '自动拉取全部历史 Reels 视频与封面，并一并保存用户简介 (profile.md/json) 与头像'
        : r.username
          ? '自动拉取全部历史帖子，并一并保存用户简介 (profile.md/json) 与头像'
          : '自动遍历完整时间线或页面全部网格，下载全部历史帖子媒体';

      const allSec = el('div', 'igmd-section');
      allSec.appendChild(el('div', 'igmd-section-title', batchTitle));
      allSec.appendChild(el('div', 'igmd-section-desc', batchDesc));
      const allBtn = el('button', 'igmd-btn igmd-btn-primary', batchBtnText);
      allBtn.type = 'button';
      allBtn.addEventListener('click', () => {
        this.runTask(isReelsTab ? '下载全部 Reels' : '下载全部帖子', (onProgress, signal) =>
          downloadAllPosts({
            route: r,
            settings: this.settings,
            onProgress,
            signal
          })
        );
      });
      allSec.appendChild(allBtn);
      this.drawerBody.appendChild(allSec);
    }

    // 2.5 单帖快捷下载区（在帖子/Reel详情页展示）
    if (r.pageType === 'post' && r.shortcode) {
      const postSec = el('div', 'igmd-section');
      postSec.appendChild(el('div', 'igmd-section-title', '当前帖子下载'));
      postSec.appendChild(el('div', 'igmd-section-desc', `短码：${r.shortcode}（自动提取最高分辨率原图/视频）`));
      const btn = el('button', 'igmd-btn igmd-btn-primary', '下载此帖子全部媒体');
      btn.type = 'button';
      btn.addEventListener('click', () => {
        this.runTask('下载当前帖子', (onProgress, signal) =>
          downloadSinglePost({
            shortcode: r.shortcode,
            route: r,
            settings: this.settings,
            onProgress,
            signal
          })
        );
      });
      postSec.appendChild(btn);
      this.drawerBody.appendChild(postSec);
    }

    // 3. 按顺序范围批量下载
    const seqSec = el('div', 'igmd-section');
    seqSec.appendChild(el('div', 'igmd-section-title', '按顺序批量下载'));
    seqSec.appendChild(el('div', 'igmd-section-desc', '按时间线从新到旧抓取指定序号区间的帖子或 Reels'));
    const seqInputs = el('div', 'igmd-row');
    const fromInput = el('input', 'igmd-input');
    fromInput.type = 'number';
    fromInput.min = '1';
    fromInput.value = '1';
    const toInput = el('input', 'igmd-input');
    toInput.type = 'number';
    toInput.min = '1';
    toInput.value = '20';
    seqInputs.append(el('span', '', '从'), fromInput, el('span', '', '到'), toInput);
    const seqBtn = el('button', 'igmd-btn igmd-btn-primary', r.supportsBatch ? '开始按顺序下载' : '当前页面不支持按顺序批量');
    seqBtn.type = 'button';
    seqBtn.disabled = !r.supportsBatch;
    seqBtn.addEventListener('click', () => {
      this.runTask('按顺序批量下载', (onProgress, signal) =>
        downloadBySequence({
          route: r,
          from: fromInput.value,
          to: toInput.value,
          settings: this.settings,
          onProgress,
          signal
        })
      );
    });
    seqSec.append(seqInputs, seqBtn);
    this.drawerBody.appendChild(seqSec);

    // 4. 按日期范围批量下载
    const dateSec = el('div', 'igmd-section');
    dateSec.appendChild(el('div', 'igmd-section-title', '按日期范围下载'));
    dateSec.appendChild(el('div', 'igmd-section-desc', '自动跳过主页前排置顶帖误判，精确筛选发布日期区间'));
    const dateInputs = el('div', 'igmd-row');
    const startDate = el('input', 'igmd-input');
    startDate.type = 'date';
    startDate.value = todayDateStr();
    const endDate = el('input', 'igmd-input');
    endDate.type = 'date';
    endDate.value = todayDateStr();
    dateInputs.append(startDate, el('span', '', '至'), endDate);
    const dateBtn = el('button', 'igmd-btn igmd-btn-primary', r.supportsBatch ? '开始按日期下载' : '当前页面不支持按日期批量');
    dateBtn.type = 'button';
    dateBtn.disabled = !r.supportsBatch;
    dateBtn.addEventListener('click', () => {
      this.runTask('按日期范围下载', (onProgress, signal) =>
        downloadByDateRange({
          route: r,
          fromDate: startDate.value,
          toDate: endDate.value,
          settings: this.settings,
          onProgress,
          signal
        })
      );
    });
    dateSec.append(dateInputs, dateBtn);
    this.drawerBody.appendChild(dateSec);

    // 5. 网格勾选模式
    const selSec = el('div', 'igmd-section');
    selSec.appendChild(el('div', 'igmd-section-title', '手动勾选下载'));
    selSec.appendChild(el('div', 'igmd-section-desc', '在页面帖子网格上显示复选框，点选任意几个帖子打包下载'));
    const selBtn = el(
      'button',
      `igmd-btn ${this.isSelectMode ? 'igmd-btn-danger' : 'igmd-btn-secondary'}`,
      !r.supportsSelect ? '当前页面无帖子网格' : this.isSelectMode ? '关闭勾选模式' : '开启网格勾选模式'
    );
    selBtn.type = 'button';
    selBtn.disabled = !r.supportsSelect;
    selBtn.addEventListener('click', () => {
      this.setSelectMode(!this.isSelectMode);
      this.refreshRouteUI();
    });
    selSec.appendChild(selBtn);
    this.drawerBody.appendChild(selSec);

    // 6. 头像、快拍与精选集区块
    if (r.username || r.supportsStories || r.supportsHighlights) {
      const shSec = el('div', 'igmd-section');
      shSec.appendChild(el('div', 'igmd-section-title', '头像、快拍与精选集'));

      if (r.username) {
        const avatarBtn = el('button', 'igmd-btn igmd-btn-secondary', `下载 @${r.username} 高清头像`);
        avatarBtn.type = 'button';
        avatarBtn.addEventListener('click', () => {
          this.runTask('下载用户头像', (onProgress, signal) =>
            downloadUserAvatar({
              route: r,
              onProgress,
              signal
            })
          );
        });
        shSec.appendChild(avatarBtn);
      }

      if (r.supportsStories && r.username) {
        const storyBtn = el('button', 'igmd-btn igmd-btn-secondary', `下载 @${r.username} 的全部快拍 (Stories)`);
        storyBtn.type = 'button';
        storyBtn.addEventListener('click', () => {
          this.runTask('下载快拍', (onProgress, signal) =>
            downloadStories({
              route: r,
              settings: this.settings,
              onProgress,
              signal
            })
          );
        });
        shSec.appendChild(storyBtn);
      }

      if (r.pageType === 'highlight' && r.highlightId) {
        const curHlBtn = el('button', 'igmd-btn igmd-btn-primary', '下载当前精选集');
        curHlBtn.type = 'button';
        curHlBtn.addEventListener('click', () => {
          this.runTask('下载当前精选集', (onProgress, signal) =>
            downloadHighlights({ route: r, all: false, settings: this.settings, onProgress, signal })
          );
        });
        shSec.appendChild(curHlBtn);
      } else if (r.supportsHighlights && r.username) {
        const allHlBtn = el('button', 'igmd-btn igmd-btn-secondary', `下载 @${r.username} 全部精选集 (Highlights)`);
        allHlBtn.type = 'button';
        allHlBtn.addEventListener('click', () => {
          this.runTask('下载全部精选集', (onProgress, signal) =>
            downloadHighlights({ route: r, all: true, settings: this.settings, onProgress, signal })
          );
        });
        shSec.appendChild(allHlBtn);
      }

      this.drawerBody.appendChild(shSec);
    }
  }

  /** 统一执行异步下载任务并驱动进度弹窗状态 */
  async runTask(title, runner) {
    if (this.activeAbortController) {
      return;
    }
    const ac = new AbortController();
    this.activeAbortController = ac;
    this.lastFailedState = null;

    const pm = this.progressModal;
    pm.titleEl.textContent = title;
    pm.stageBadge.textContent = '准备中';
    pm.pctEl.textContent = '...';
    pm.msgEl.textContent = '正在初始化任务...';
    pm.msgEl.title = '';
    pm.bar.classList.add('igmd-indeterminate');
    pm.bar.style.width = '30%';
    pm.countText.textContent = '0 / 0';
    pm.failText.textContent = '成功 0 · 失败 0';
    pm.errorBox.classList.add('igmd-hidden');
    pm.errorBox.textContent = '';
    pm.retryBtn.classList.add('igmd-hidden');
    pm.closeBtn.classList.add('igmd-hidden');
    pm.cancelBtn.classList.remove('igmd-hidden');
    pm.backdrop.classList.remove('igmd-hidden');

    try {
      const result = await runner((info) => {
        pm.stageBadge.textContent = info.stageLabel || '处理中';
        pm.msgEl.textContent = info.message || '';
        pm.msgEl.title = info.message || '';

        const hasTotal = Number(info.total) > 0;
        const isIndeterminate = Boolean(info.indeterminate) || !hasTotal;
        if (isIndeterminate) {
          pm.bar.classList.add('igmd-indeterminate');
          pm.pctEl.textContent = '检索中';
          pm.countText.textContent = '正在检索列表...';
        } else {
          pm.bar.classList.remove('igmd-indeterminate');
          const pct = Math.min(100, Math.max(0, Math.round((info.completed / info.total) * 100)));
          pm.bar.style.width = `${pct}%`;
          pm.pctEl.textContent = `${pct}%`;
          pm.countText.textContent = `进度：${info.completed} / ${info.total}`;
        }
        pm.failText.textContent = `成功 ${info.succeeded || 0} · 失败 ${info.failed || 0}`;
      }, ac.signal);

      pm.bar.classList.remove('igmd-indeterminate');
      pm.bar.style.width = '100%';
      pm.pctEl.textContent = '100%';
      const failCount = result.failedItems?.length || 0;
      if (failCount === 0) {
        pm.stageBadge.textContent = '已完成';
        pm.msgEl.textContent = result.archiveName
          ? `下载完成！已保存压缩包：${result.archiveName}（共 ${result.succeeded} 个文件）`
          : `下载完成！共保存 ${result.succeeded} 个文件。`;
      } else {
        pm.stageBadge.textContent = '部分失败';
        pm.msgEl.textContent = `任务结束：成功 ${result.succeeded} 个，失败 ${failCount} 个。`;
        pm.errorBox.textContent = result.failedItems
          .slice(0, 8)
          .map((f) => `${f.media.shortcode || 'file'}: ${f.error}`)
          .join('\n');
        pm.errorBox.classList.remove('igmd-hidden');
        this.lastFailedState = {
          mediaList: result.failedItems.map((f) => f.media),
          meta: { username: this.currentRoute.username || 'retry', pageType: 'retry' }
        };
        pm.retryBtn.classList.remove('igmd-hidden');
      }
      pm.msgEl.title = pm.msgEl.textContent;
    } catch (err) {
      pm.bar.classList.remove('igmd-indeterminate');
      if (err?.name === 'AbortError') {
        pm.stageBadge.textContent = '已取消';
        pm.pctEl.textContent = '--';
        pm.msgEl.textContent = '已由用户取消当前下载任务。';
      } else {
        pm.stageBadge.textContent = '执行出错';
        pm.pctEl.textContent = '!';
        pm.msgEl.textContent = '任务执行出错';
        pm.errorBox.textContent = err?.message || String(err);
        pm.errorBox.classList.remove('igmd-hidden');
      }
    } finally {
      this.activeAbortController = null;
      pm.cancelBtn.classList.add('igmd-hidden');
      pm.closeBtn.classList.remove('igmd-hidden');
    }
  }

  /** 开启或关闭网格勾选模式 */
  setSelectMode(enabled) {
    this.isSelectMode = Boolean(enabled);
    this.selectBar.classList.toggle('igmd-hidden', !this.isSelectMode);

    if (this.isSelectMode) {
      this.annotateGridCheckboxes();
      if (!this.gridObserver) {
        this.gridObserver = new MutationObserver(() => {
          if (this.isSelectMode) {
            this.annotateGridCheckboxes();
          }
        });
        this.gridObserver.observe(document.body, { childList: true, subtree: true });
      }
    } else {
      if (this.gridObserver) {
        this.gridObserver.disconnect();
        this.gridObserver = null;
      }
      this.clearSelectedPosts();
      document.querySelectorAll('.igmd-grid-checkbox').forEach((n) => n.remove());
      document.querySelectorAll('.igmd-grid-selected-ring').forEach((n) => n.classList.remove('igmd-grid-selected-ring'));
    }
    this.updateSelectCount();
  }

  /** 扫描页面帖子网格链接并注入复选框 */
  annotateGridCheckboxes() {
    const anchors = document.querySelectorAll('main a[href*="/p/"], main a[href*="/reel/"], main a[href*="/tv/"]');
    for (const anchor of anchors) {
      // 跳过导航头像链接、小尺寸链接或已经注入过的链接
      if (anchor.querySelector('.igmd-grid-checkbox')) {
        continue;
      }
      const parsed = extractShortcodeFromHref(anchor.getAttribute('href') || '');
      if (!parsed || !parsed.shortcode) {
        continue;
      }
      const rect = anchor.getBoundingClientRect();
      if (rect.width < 90 || rect.height < 90) {
        continue;
      }

      if (getComputedStyle(anchor).position === 'static') {
        anchor.style.position = 'relative';
      }

      const code = parsed.shortcode;
      const box = el('div', 'igmd-grid-checkbox');
      box.dataset.shortcode = code;
      const syncBox = () => {
        const checked = this.selectedShortcodes.has(code);
        box.classList.toggle('igmd-checked', checked);
        box.textContent = checked ? '✓' : '';
        anchor.classList.toggle('igmd-grid-selected-ring', checked);
      };
      syncBox();

      box.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (this.selectedShortcodes.has(code)) {
          this.selectedShortcodes.delete(code);
        } else {
          this.selectedShortcodes.add(code);
        }
        syncBox();
        this.updateSelectCount();
      });

      anchor.appendChild(box);
    }
  }

  /** 全选当前页面可见的所有帖子网格项 */
  selectAllVisibleGridPosts() {
    document.querySelectorAll('.igmd-grid-checkbox').forEach((box) => {
      const code = box.dataset.shortcode;
      if (code) {
        this.selectedShortcodes.add(code);
        box.classList.add('igmd-checked');
        box.textContent = '✓';
        box.parentElement?.classList.add('igmd-grid-selected-ring');
      }
    });
    this.updateSelectCount();
  }

  /** 清空已勾选帖子 */
  clearSelectedPosts() {
    this.selectedShortcodes.clear();
    document.querySelectorAll('.igmd-grid-checkbox').forEach((box) => {
      box.classList.remove('igmd-checked');
      box.textContent = '';
      box.parentElement?.classList.remove('igmd-grid-selected-ring');
    });
    this.updateSelectCount();
  }

  /** 更新底部勾选数量显示 */
  updateSelectCount() {
    if (this.selectCountEl) {
      this.selectCountEl.textContent = `已选 ${this.selectedShortcodes.size} 个帖子`;
    }
  }

  /** 启动帖子内与快拍内快捷下载按钮注入观察器 */
  startQuickButtonObserver() {
    let scheduled = false;
    const scan = () => {
      scheduled = false;
      if (!this.settings.showQuickButtons) {
        return;
      }
      this.injectArticleQuickButtons();
      this.injectStoryQuickButton();
      this.injectProfileAvatarButton();
    };

    this.quickBtnObserver = new MutationObserver(() => {
      if (!scheduled) {
        scheduled = true;
        requestAnimationFrame(scan);
      }
    });
    this.quickBtnObserver.observe(document.body, { childList: true, subtree: true });
    scan();
  }

  /** 为 Feed 卡片和单帖弹窗注入快捷下载按钮 */
  injectArticleQuickButtons() {
    const articles = document.querySelectorAll('article');
    for (const article of articles) {
      if (article.dataset.igmdInjected === '1') {
        continue;
      }

      // 寻找帖子短码链接（或当前就是单帖 URL）
      let shortcode = null;
      const link = article.querySelector('a[href*="/p/"], a[href*="/reel/"], a[href*="/tv/"]');
      if (link) {
        shortcode = extractShortcodeFromHref(link.getAttribute('href') || '')?.shortcode || null;
      } else if (this.currentRoute.pageType === 'post') {
        shortcode = this.currentRoute.shortcode;
      }
      if (!shortcode) {
        continue;
      }

      // 寻找收藏图标或分享图标所在的交互工具栏区域
      const saveBtn = article.querySelector('svg[aria-label="Save"], svg[aria-label="保存"], svg[aria-label="Remove"], svg[aria-label="取消保存"]')?.closest('button, div[role="button"]');
      const bar = saveBtn?.parentElement || article.querySelector('section');
      if (!bar) {
        continue;
      }

      article.dataset.igmdInjected = '1';
      const qBtn = el('button', 'igmd-quick-btn');
      qBtn.type = 'button';
      qBtn.title = '下载此帖子全部媒体';
      qBtn.setAttribute('aria-label', '下载此帖子');
      qBtn.appendChild(createDownloadSvg(24));
      qBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.runTask(`下载帖子 ${shortcode}`, (onProgress, signal) =>
          downloadSinglePost({
            shortcode,
            route: this.currentRoute,
            settings: this.settings,
            onProgress,
            signal,
            domContainer: article
          })
        );
      });
      // 确保放在书签按钮紧邻同级位置并水平居中对齐
      if (saveBtn && saveBtn.parentElement === bar) {
        if (getComputedStyle(bar).display !== 'flex') {
          bar.style.display = 'inline-flex';
          bar.style.alignItems = 'center';
        }
        saveBtn.insertAdjacentElement('afterend', qBtn);
      } else {
        bar.appendChild(qBtn);
      }
    }
  }

  /** 在快拍或精选集播放页注入快捷下载按钮 */
  injectStoryQuickButton() {
    const r = this.currentRoute;
    const isStoryView = r.pageType === 'stories' || r.pageType === 'highlight';
    const existing = document.querySelector('.igmd-story-quick-btn');
    if (!isStoryView) {
      existing?.remove();
      return;
    }
    if (existing) {
      return;
    }

    const btn = el('button', 'igmd-story-quick-btn', r.pageType === 'highlight' ? '↓ 下载当前精选集' : '↓ 下载当前快拍');
    btn.type = 'button';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (r.pageType === 'highlight') {
        this.runTask('下载精选集', (onProgress, signal) =>
          downloadHighlights({ route: r, all: false, settings: this.settings, onProgress, signal })
        );
      } else {
        this.runTask('下载快拍', (onProgress, signal) =>
          downloadStories({
            route: r,
            onlyStoryId: r.storyId,
            settings: this.settings,
            onProgress,
            signal
          })
        );
      }
    });
    this.root.appendChild(btn);
  }

  /** 在用户主页大头像右下角注入高清头像快捷下载按钮 */
  injectProfileAvatarButton() {
    if (!this.settings.showQuickButtons || !this.currentRoute.username) {
      document.querySelectorAll('.igmd-avatar-quick-btn').forEach((n) => n.remove());
      return;
    }

    const header = document.querySelector('main header');
    if (!header) {
      return;
    }

    const imgs = Array.from(header.querySelectorAll('img')).filter((i) => i.src && !i.src.startsWith('data:'));
    const avatarImg =
      imgs.find((i) => /头像|頭貼|profile picture/i.test(i.alt || '')) ||
      imgs.find((i) => {
        const r = i.getBoundingClientRect();
        return r.width >= 80 && r.height >= 80;
      });
    if (!avatarImg) {
      return;
    }

    // 向上寻找 overflow 不裁剪且尺寸在头像合理区间 (80..260px) 的定位容器
    let host = avatarImg.parentElement;
    while (host && host !== header) {
      const cs = getComputedStyle(host);
      const rect = host.getBoundingClientRect();
      if (
        cs.overflow !== 'hidden' &&
        cs.overflow !== 'clip' &&
        rect.width >= 80 &&
        rect.width <= 260 &&
        rect.height >= 80 &&
        rect.height <= 260
      ) {
        break;
      }
      host = host.parentElement;
    }
    if (!host || host === header) {
      return;
    }

    if (getComputedStyle(host).position === 'static') {
      host.style.position = 'relative';
    }

    const existing = host.querySelector('.igmd-avatar-quick-btn');
    const isDark = detectInstagramDarkTheme();
    if (existing) {
      existing.dataset.username = this.currentRoute.username;
      existing.title = `下载 @${this.currentRoute.username} 高清头像`;
      existing.classList.toggle('igmd-dark', isDark);
      return;
    }

    const btn = el('button', 'igmd-avatar-quick-btn');
    btn.type = 'button';
    btn.dataset.username = this.currentRoute.username;
    btn.title = `下载 @${this.currentRoute.username} 高清头像`;
    btn.setAttribute('aria-label', '下载高清头像');
    btn.classList.toggle('igmd-dark', isDark);
    btn.appendChild(createDownloadSvg(18));

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const targetUser = btn.dataset.username || this.currentRoute.username;
      this.runTask('下载用户头像', (onProgress, signal) =>
        downloadUserAvatar({
          route: { ...this.currentRoute, username: targetUser },
          onProgress,
          signal
        })
      );
    });

    host.appendChild(btn);
  }
}
