# 更新日志 (`CHANGELOG.md`)

所有公开版本的重大功能与改进均记录于此文件。

## [1.1.0] - 2026-12-07

### 新增特性

- **Tampermonkey 油猴脚本版本与零依赖构建器**：
  - 新增零外部依赖的 [build_userscript.mjs](scripts/build_userscript.mjs)（`npm run build:userscript`），基于同一套原生 ESM 源码直接生成单文件 [ig-mass-downloader.user.js](dist/ig-mass-downloader.user.js)。
  - 内置 `@run-at document-start` 只读网络嗅探与局部 `GM_*` 运行时适配层（支持 `GM_xmlhttpRequest` 跨域拉取、`GM_getValue`/`GM_setValue` 配置持久化、`GM_addStyle` 样式注入与油猴扩展菜单快捷键）。
  - 支持通过 GitHub Raw 链接一键安装并自动检测更新。

### 改进

- 补充油猴产物的元数据检查与 `node:vm` 沙箱运行验证单元测试。

## [1.0.0] - 2026-12-07

### 新增特性

- **纯净 MV3 架构与零遥测设计**：全部代码采用原生 ES Module 编写，无打包混淆、无第三方 SDK、无外部统计与远程规则请求，最小权限声明（`webRequest`、`cookies`、`storage`、`downloads`）。
- **全场景媒体下载**：
  - 支持用户主页（全部帖子、`Reels` 选项卡、`被标记` 选项卡）、个人收藏夹、音频聚合页、单帖/单 Reel 详情页、快拍（单条与全部）以及精选集（Highlights）。
  - 支持 **一键下载全部帖子 / Reels**、**按顺序范围下载**、**按日期范围下载**（自动跳过 `timeline_pinned_user_ids` 与 `clips_tab_pinned_user_ids` 置顶帖）、**网格勾选下载** 与 **高清头像快捷下载**。
- **2026 版 Instagram Web API 适配**：
  - 通过 `webRequest` 动态嗅探页面 Polaris GraphQL `doc_id`，稳定支持帖子流与 `PolarisProfileReelsTabContentQuery` Reels 分页。
  - 新增薄节点自动详情补水机制（调用 `/api/v1/media/{pk}/info/` 补全视频流、时间戳、文案与联合创作者）以及 DOM 网格自动滚动兜底。
  - 内置 `HTTP 429` / `5xx` 指数退避重试与任务中断（`AbortController`）、部分失败项一键重试。
- **联合创作（Collab）智能目录与命名**：
  - 在任意参与者主页抓取其联合创作帖时，自动统一归入当前主页用户文件夹；默认文件名与单帖 ZIP 压缩包自动追加 `_collab_...` 标识，Markdown 元数据同步展示完整合创作者署名。
- **图文 Markdown 与结构化 JSON 归档**：
  - 支持同时保存用户简介（`profile.md` / `profile.json` + 本地 `avatar.jpg`）与帖子内容（`posts.md` / `posts.json`），全部引用压缩包内相对路径本地媒体。
  - 内置 Markdown 图片尺寸自适应引擎与 4 档可选显示尺寸（`280px` / `360px` / `480px` / 原始 `![]()` 语法），自动收缩竖屏长图并以并排网格展示多图轮播。
- **零依赖 ZIP 构建与友好 UI**：
  - 纯 JS `ZipBuilder`（IEEE CRC32 + UTF-8 文件名支持）+ 浏览器逐个直下双模式。
  - 自适应 Instagram 深浅色主题、右侧抽屉面板、可拖拽且自动对齐「消息」按钮上方的悬浮入口（官方帖子弹窗打开时自动退居背景遮罩之后），以及页面内无边框描边风格快捷下载按钮。
- **完善测试覆盖**：配备 `Node.js` 原生单元测试（12 项核心用例）与 `Python` 跨语言 ZIP 规范校验脚本。
