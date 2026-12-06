# 技术架构说明 (`ARCHITECTURE.md`)

本文档说明 **IG 批量下载助手 (`ig-mass-downloader`)** 的 Manifest V3 模块分层、Instagram Web 接口自适应抓取管线、联合创作目录归属模型以及纯前端 ZIP/Markdown 导出实现。

---

## 一、整体模块分层

扩展严格按照 **无环境依赖纯核心库 (`src/lib/`)**、**前台同源抓取与 UI (`src/content/`)** 和 **后台特权代理 (`src/background/`)** 三层解耦：

```mermaid
flowchart TD
    UI["src/content/ui.js + content.css<br/>悬浮入口 / 操作面板 / 网格勾选 / 弹窗"] --> DL["src/content/downloader.js<br/>任务调度 / 进度控制 / 并发拉取 / 补水"]
    DL --> IGL["src/content/ig-client.js<br/>同源 GraphQL + REST + DOM 兜底"]
    DL --> LIB["src/lib/* 纯原生 JS 核心库<br/>route / media-parser / filename / zip / exporter / profile-parser"]
    IGL -->|"请求会话头与动态 doc_id / 跨域媒体代理"| SW["src/background/service-worker.js<br/>消息路由 / downloads API"]
    SW --> HDR["src/background/headers.js<br/>webRequest 嗅探请求头与 GraphQL doc_id"]
    SW --> API["src/background/ig-api.js<br/>后台 REST / GraphQL 探测回退"]
```

### 各层职责

- **`src/lib/`（纯 ESM，可直接在 Node.js 测试）**：
  - `constants.js`：全局默认配置、本地存储键名与命名模板变量表。
  - `route.js`：路由识别与短码提取（兼容 `/p/`、`/reel/`、`/tv/`、新版 `/{user}/p/`、`/{user}/reel/`、个人主页各子选项卡、收藏夹及音频页）。
  - `shortcode.js`：Base64 URL 短码与 64 位整数 `Media PK` 的高精度 `BigInt` 双向转换。
  - `media-parser.js`：兼容 REST v1 / GraphQL 结构提取最高分辨率原图与原视频，识别主页/Reels 置顶帖、联合创作作者以及识别缺少流媒体的薄节点（`needsMediaHydration`）。
  - `filename.js`：模板变量替换、Windows/ZIP 非法字符与保留设备名清洗、联合创作标签拼接、255 字符路径截断与大小写不敏感路径去重（`createDeduplicator`）。
  - `profile-parser.js`：从主页 DOM 头部结构提取发帖数/粉丝数/关注数/简介，并剥离 `l.instagram.com` 跳转追踪参数（如 `fbclid`）。
  - `exporter.js`：生成结构化 JSON 与跨阅读器自适应尺寸的图文 Markdown（含多图轮播 `flex-wrap` 并排排版）。
  - `zip.js`：纯 JS 零依赖 `ZipBuilder`，支持 STORE 打包、IEEE CRC32 校验与 UTF-8 文件名标记。
- **`src/content/`（运行在 `https://*.instagram.com/*` 同源上下文）**：
  - `loader.js` & `main.js`：动态加载 ESM 入口，通过 `popstate` 与轻量轮询响应 Instagram SPA 路由切换。
  - `ig-client.js`：借助同源 Cookie、`csrftoken`、`fb_dtsg`、`lsd` 与后台嗅探的 `Polaris*Query doc_id` 发起请求，避免跨域阻断。
  - `downloader.js`：统一编排全量、顺序、日期、网格勾选、单帖、快拍、精选集与高清头像下载，控制 3 路并发并在触发 CORS 时委托后台代理抓取二进制字节。
  - `ui.js` & `content.css`：构建面板、设置弹窗、进度弹窗与各类快捷下载按钮，严格使用 `createElement` + `textContent` 构建交互 DOM。
- **`src/background/`（MV3 Service Worker）**：
  - `headers.js`：通过 `chrome.webRequest.onBeforeSendHeaders` 只读嗅探页面正常访问 Instagram 产生的标准头部与新版 Polaris GraphQL `doc_id`（`x-fb-friendly-name` + `doc_id`），缓存在本地 `chrome.storage.local`。
  - `service-worker.js`：响应内容脚本媒体代理抓取（先校验 URL 必须属于 Instagram / Meta CDN 允许列表）、`chrome.downloads.download` 直下以及扩展图标点击切换面板。

---

## 二、2026 版 Instagram Web API 抓取与兜底链路

Instagram 网页端接口持续向 `Polaris*Query` Relay GraphQL 迁移（许多旧版 `/api/v1/users/web_profile_info/`、`/api/v1/clips/user/` 端点返回 404/400 或跳转 HTML）。本扩展采用分级自适应策略：

1. **动态捕获 GraphQL `doc_id`**：用户正常浏览或切换选项卡时，后台从同源请求表单中提取最新的 `PolarisProfilePostsTabContentQuery_connection`、`PolarisProfileReelsTabContentQuery`、`PolarisProfileTaggedTabContentQuery` 等 `doc_id`，配合内置默认值消除硬编码过期问题。
2. **上下文感知的用户 ID 解析 (`resolveRouteContext` / `resolveUserIdFallback`)**：
   - 仅 `profile_posts` 需要优先请求首页帖子流；`profile_reels` / `profile_tagged` 等子选项卡优先直接从页面内嵌脚本（且要求同一 `<script>` 中出现目标 `username` 才使用通用 `profile_id` 兜底，防止 SPA 残留串号）或扫描网格前几条帖子的主作者/合创列表精确匹配 `userId`。
3. **薄节点按需补水 (`hydrateThinMediaItems`)**：
   - 如 `PolarisProfileReelsTabContentQuery` 返回的列表节点仅包含封面图与短码，但缺少 `video_versions` 和发布时间 `taken_at`。
   - 调度器通过 `needsMediaHydration` 识别这些节点，按序（或按日期/序号切片后）请求仍稳定可用（HTTP 200）的 `/api/v1/media/{pk}/info/` 补全原视频、精确时间戳、文案与联合创作字段。
4. **DOM 网格滚动兜底 (`collectGridShortcodesFromDom`)**：
   - 若所有分页接口因风控或 `doc_id` 变更受阻，自动平滑滚动当前页面（`profile_reels` 优先只采集 `/reel/` 网格卡片）收集短码，再经详情接口完成补水下载。
5. **置顶帖容错 (`isPinnedItem`)**：
   - 同时检查主页置顶字段 `timeline_pinned_user_ids` 与 Reels 选项卡置顶字段 `clips_tab_pinned_user_ids`，防止按日期区间翻页时因前排旧置顶视频提前终止。

---

## 三、联合创作（Collab）目录归属与命名规则

Instagram 联合创作帖的 `item.user` 为发起人，其余受邀创作者位于 `coauthor_producers`。当用户在某一参与者（例如 `creator_c`）的主页批量下载时，直接用 `item.user.username` 命名文件夹会导致包内出现其他发起人的顶层目录。

本扩展通过 `resolveAuthorContext(item, options)` 统一处理：

- 将 `[primaryAuthor, ...coauthors]` 视作该帖的全部作者集合（在 `profile_posts` / `profile_reels` 流中遇到他人发起的帖子也会自动确保 `contextUsername` 被纳入作者集合）。
- 若传入的 `contextUsername` 命中全部作者集合，则归档目录归属 `username = contextUsername`，并把其余作者写入 `collabPartners`。
- 未匹配主页上下文时（如直接访问单帖 `/p/.../`），以发起人 `primaryAuthor` 作为主目录，`collabPartners = coauthors`。
- 默认模板下若 `collabPartners` 非空且模板未显式包含 `{collab}`，自动在文件基名末尾追加 `_collab_伙伴1-伙伴2`（大于 2 人时截断为 `_collab_伙伴1-伙伴2-etcN`）。

---

## 四、纯 JS ZIP 构建与 Markdown 自适应渲染

- **零依赖 ZIP (`src/lib/zip.js`)**：使用 `STORE`（压缩方法 0）写入文件数据，计算标准 IEEE 802.3 CRC32，并置位通用位标记 bit 11 (`0x0800`) 声明 UTF-8 文件名编码，经 Python `zipfile.ZipFile.testzip()` 实测验证零报错。
- **跨阅读器 Markdown 排版 (`src/lib/exporter.js`)**：
  - 主流 Markdown 查看器（Typora、Obsidian、VS Code、GitHub）中原生 `![]()` 无法限制竖屏 1080×1920 照片的渲染高度；
  - `exporter.js` 默认根据设置项 `markdownImageWidth`（默认 `360px`）与媒体原图尺寸计算合理的 HTML `width` 与 `max-height` 内联样式：竖屏大图等比收缩宽度，横屏大图适度放宽，连续多张图片自动合入 `display: flex; flex-wrap: wrap` 容器并排展示，且保留标准 `./` 相对路径保证本地离线即开即看；若设置 `markdownImageWidth = 0`，仍可完整输出原生 Markdown `![]()` 语法。

---

## 五、安全边界

- Service Worker 在代理解析下载链接前会校验 `URL` 协议必须为 `https:` 且域名后缀严格匹配 `instagram.com`、`cdninstagram.com` 或 `fbcdn.net`。
- 用户界面的文本全部通过 `textContent` 写入或经过 `escapeHtmlAttr` 转义处理，杜绝将帖子文案当作可执行 HTML 注入主页面 DOM。

---

## 六、双端同源构建：Tampermonkey 油猴单文件适配 (`scripts/build_userscript.mjs`)

为保证零外部构建依赖并同时维护「MV3 扩展」与「油猴脚本」两套交付物，项目通过 `node scripts/build_userscript.mjs` 将 `src/lib/*` 与 `src/content/*` 12 个原生 ES Module 以及 `src/content/content.css` 按拓扑顺序包装为作用域隔离的模块工厂并输出单文件 `dist/ig-mass-downloader.user.js`：

- **`@run-at document-start` 只读嗅探器**：轻量包装宿主 `unsafeWindow.fetch` 与 `XMLHttpRequest.prototype.{open, setRequestHeader, send}`，实时收集 `x-ig-*` 请求头、`fb_dtsg`、`lsd` 与 Polaris GraphQL `doc_id`，取代 MV3 后台的 `chrome.webRequest`。
- **局部作用域 `chrome.*` 适配器**（不修改全局 `window.chrome`）：
  - `chrome.storage.local` -> `GM_getValue` / `GM_setValue` / `GM_deleteValue`（异常时回退 `localStorage`）；
  - `chrome.runtime.onMessage` -> `GM_registerMenuCommand('打开 / 收起 IG 下载面板', ...)`；
  - `fetch_media_base64` -> `GM_xmlhttpRequest({ responseType: 'arraybuffer', anonymous: true })`，受严格的 `@connect` 与 `isAllowedMediaUrl` 双重域名白名单约束；
  - `download_file` -> `GM_download`（若浏览器不支持子目录 `/` 自动扁平化重试，仍受限则回退 Blob 下载）；
  - `content.css` -> `GM_addStyle`（并在 `document.body` 就绪且无重复实例时设置 `document.documentElement.dataset.igmdRuntime = 'userscript'`）。
