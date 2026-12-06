# IG 批量下载助手 (`ig-mass-downloader`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Manifest V3](https://img.shields.io/badge/Manifest-V3-4f46e5.svg)
![Tampermonkey](https://img.shields.io/badge/Userscript-Tampermonkey-00485b.svg)
![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-10b981.svg)

纯净、零遥测的 Microsoft Edge / Chrome 浏览器端 Instagram 批量下载工具，**同一套零依赖源码同时支持「Tampermonkey 油猴脚本」与「Manifest V3 浏览器扩展」两种运行形态**。全部核心代码采用原生 ES Module 编写，**无打包混淆、无第三方 SDK、无外部遥测与远端规则下发**，在本地完成图片/视频/Reels/头像/快拍/精选集采集与 ZIP 打包，并支持导出排版友好的 **Markdown (`posts.md` / `profile.md`)** 与 **JSON (`posts.json` / `profile.json`)** 归档。

> 📖 技术实现与模块说明请参阅 [架构设计文档](docs/ARCHITECTURE.md)，版本变更请参阅 [更新日志](CHANGELOG.md)。

---

## 核心特性

- **安全与隐私优先**
  - 仅申请最小必要权限：`webRequest`、`cookies`、`storage`、`downloads`。
  - Host 白名单严格限定于 `*.instagram.com`、`*.cdninstagram.com`、`*.fbcdn.net`，不向任何第三方域名上报统计或下载数据。
  - 无远程配置下发、无 `eval`，下载状态与 UI 偏好仅保存在浏览器本地 `chrome.storage.local`。
- **全场景批量与单帖采集**
  - **一键全部下载**：自动遍历用户全部帖子、Reels、被标记帖子或收藏夹，并在下载主页内容时一并保存高清头像与用户简介（`profile.md` / `profile.json`）。
  - **按顺序区间下载**：按时间线从新到旧抓取指定序号范围（如 `1 ~ 20`）。
  - **按日期范围下载**：自动识别主页前排置顶帖（`timeline_pinned_user_ids`）与 Reels 置顶（`clips_tab_pinned_user_ids`），不会因旧置顶帖提前中断翻页。
  - **网格勾选模式**：直接在页面帖子/Reels 网格上勾选任意多条内容一键打包。
  - **快捷按钮与头像保存**：Feed 卡片、单帖弹窗、快拍页工具栏以及用户主页大头像右下角均提供原生描边风格的快捷下载按钮。
  - **快拍与精选集**：支持当前单条快拍、用户全部快拍（Stories）、当前精选集与全部精选集（Highlights）。
- **联合创作（Collab）智能归档**
  - 在某个用户主页下载其参与的联合创作帖（`coauthor_producers`）时，文件统一归入当前主页用户文件夹，避免陌生发起人目录突然分散顶层结构。
  - 文件名与单帖 ZIP 自动追加 `_collab_伙伴1-伙伴2` 标记（超过 2 人自动收敛为 `-etcN` 防路径超长），Markdown 元数据同步标注 `联合创作：@发起人（发起）、@合作者`。
- **图文 Markdown 与结构化 JSON 导出**
  - 支持同时保存文案、发布时间、点赞/评论数、地点、话题标签、外链与本地相对路径媒体引用。
  - **Markdown 图片尺寸自适应**：默认采用兼顾 Typora、Obsidian、VS Code 与 GitHub 的 `<img>` / `<video>` 尺寸约束（默认基准 `360px`），竖屏长图自动等比收窄不撑爆屏幕，多图轮播自动使用自适应网格并排展示；面板与设置中均支持切换 `280px` / `360px` / `480px` / `原始 ![]() 语法`。
- **双落盘模式与自适应交互界面**
  - 支持 **单 ZIP 压缩包**（纯原生零依赖 `ZipBuilder`，内置 IEEE CRC32 与 UTF-8 文件名支持）和 **浏览器逐个直下** 两种模式。
  - 右下角悬浮按钮自动对齐原生「消息」胶囊栏上方，支持拖拽与坐标记忆；打开官方帖子遮罩时自然退居背景；支持深浅色主题跟随。

---

## 安装与加载

### 方式一（推荐）：Tampermonkey 油猴脚本一键安装

无需开启浏览器开发人员模式，支持 Edge / Chrome / Firefox 上的 Tampermonkey 或 Violentmonkey，安装后自动通过 GitHub Raw 获取更新：

1. 确保浏览器已安装 **Tampermonkey** 扩展。
2. 点击下方一键安装链接（Tampermonkey 会自动拦截 `.user.js` 并弹出安装界面）：
   - **[点击一键安装 `ig-mass-downloader.user.js`](https://raw.githubusercontent.com/virtualobserver/ig-mass-downloader/main/dist/ig-mass-downloader.user.js)**
3. 点击面板中的 **「安装」**。
4. 打开或刷新 [Instagram](https://www.instagram.com/)（确认已登录），页面右下角即会出现 **「IG 下载」** 悬浮入口（也可在 Tampermonkey 扩展菜单中点击 **「打开 / 收起 IG 下载面板」**）。

> 💡 如果你想自行审查并从源码重新生成单文件脚本，只需在仓库根目录执行 `npm run build:userscript`，即可输出最新的 [ig-mass-downloader.user.js](dist/ig-mass-downloader.user.js)。

### 方式二：作为原生 MV3 扩展加载（无需 Tampermonkey）

1. 通过 Git 克隆或下载 Release / ZIP 解压到本地：
   ```bash
   git clone https://github.com/virtualobserver/ig-mass-downloader.git
   ```
2. 打开 Microsoft Edge（访问 `edge://extensions/`）或 Google Chrome（访问 `chrome://extensions/`）。
3. 打开 **开发人员模式（Developer mode）**。
4. 点击 **加载解压缩的扩展（Load unpacked）**，选择 `ig-mass-downloader` 文件夹（包含 `manifest.json` 的目录）。
5. 打开或刷新 [Instagram](https://www.instagram.com/)（确认已登录）即可使用；浏览器右上角扩展栏也可切换面板。

> **提示**：如已改用油猴脚本，请在 `edge://extensions/` 中关闭或移除 MV3 扩展版本，避免页面上重复运行。

---

## 使用说明

### 1. 主页帖子 / Reels / 被标记 / 收藏夹

- 打开任意用户主页（`/{username}/`、`/{username}/reels/`、`/{username}/tagged/`）或收藏夹页面（`/{username}/saved/...`）：
  - 点击面板 **一键下载全部帖子 / Reels** 可拉取完整时间线与用户简介。
  - 在 **按顺序批量下载** 输入起止序号（如 `1` 到 `20`）即可只抓取最新指定区间。
  - 在 **按日期范围下载** 选择起止日期，程序会自动跳过主页置顶条目后精确过滤区间内的发布内容。
  - 点击 **开启网格勾选模式** 后，可在页面缩略图左上角直接勾选任意多个帖子打包下载。

### 2. Markdown 导出与图片尺寸调节

在主面板顶部或右上角 **⚙ 设置** 中开启「**同时保存帖子内容（文案 / 元数据）**」：

- **导出格式**：可选 `Markdown (.md)`、`JSON (.json)` 或 `MD + JSON`。
- **Markdown 图片尺寸**：
  - `紧凑小图 (280px)`：适合多图密集归档与窄屏阅读；
  - `适中 (360px，推荐)`：兼顾单图清晰度与竖屏阅读舒适度，多图轮播自动并排；
  - `较大预览 (480px)`：适合高清横图与细节浏览；
  - `原始大小 (![]() 语法)`：回退标准无宽高约束的原生 Markdown 图片语法。

### 3. 联合创作（Collab）命名效果示例

- 在 `@creator_c` 主页批量下载其与 `@creator_a`（发起）、`@creator_b` 联合创作的视频 `DemoCollab01`：
  - 媒体路径：`creator_c/2025-07-17_DemoCollab01_collab_creator_a-creator_b.mp4`
- 单独打开该帖子链接并单帖下载：
  - 媒体路径：`creator_a/2025-07-17_DemoCollab01_collab_creator_b-creator_c.mp4`
  - ZIP 文件名：`IGMass_creator_a_post_2026-12-07_collab_creator_b-creator_c.zip`

---

## 命名模板变量

在 **⚙ 设置** 中可自由组合单文件模板（默认 `{username}/{date}_{shortcode}_{index}`）与 ZIP 压缩包模板（默认 `IGMass_{username}_{type}_{date}`），使用 `/` 可创建多级子文件夹：

| 变量 | 说明 | 示例值 |
| --- | --- | --- |
| `{username}` | 归档上下文用户名（主页下载时自动统一到当前主页用户） | `instagram` |
| `{author}` | 帖子主创作者（发起人）用户名 | `creator_a` |
| `{collab}` | 联合创作伙伴标识（无合创伙伴时自动省略） | `collab_creator_a-creator_b` |
| `{date}` | 发布日期（本地时区 `YYYY-MM-DD`） | `2026-12-07` |
| `{datetime}` | 发布精确时间（`YYYY-MM-DD_HH-MM-SS`） | `2026-12-07_10-30-00` |
| `{shortcode}` | 帖子短码 | `C8xExample1` |
| `{id}` | 媒体数字主键 ID | `3391234567890123456` |
| `{index}` | 轮播贴 1-based 序号（非轮播自动省略） | `1` |
| `{type}` | 页面类型标识 | `profile_posts` / `profile_reels` / `stories` |
| `{collection}` | 收藏夹或精选集名称 | `MySaved` |

程序会自动清洗 Windows/ZIP 非法字符（`<>:"\|?*`）与保留设备名，自动折叠空变量产生的多余分隔符，限制单条路径不超过 `255` 字符，并在文件名冲突时自动追加 `_2`、`_3`。

---

## 目录结构

```text
ig-mass-downloader/
├── manifest.json                 # MV3 扩展清单（最小权限 + 严格域名白名单）
├── package.json                  # Node ESM 元数据、油猴构建与测试脚本入口
├── README.md                     # 项目说明与使用指南
├── CHANGELOG.md                  # 版本更新日志
├── LICENSE                       # MIT 开源许可证
├── dist/
│   └── ig-mass-downloader.user.js # 一键安装的 Tampermonkey 单文件油猴脚本
├── docs/
│   └── ARCHITECTURE.md           # 技术架构与抓取链路设计文档
├── _locales/                     # 国际化文案（zh_CN / en）
├── icons/                        # 扩展图标（16 / 48 / 128 px）
├── scripts/
│   ├── build_userscript.mjs      # 零依赖油猴单文件构建脚本
│   └── generate_icons.py         # PNG 图标生成脚本
├── src/
│   ├── background/               # Service Worker、请求头捕获与媒体代理下载
│   ├── content/                  # 页面注入 UI、同源 GraphQL/REST 客户端、下载调度器
│   └── lib/                      # 无环境依赖的核心解析、命名、ZIP、Markdown/JSON 导出库
└── tests/
    ├── unit.test.mjs             # Node.js 原生单元测试
    └── verify_zip.py             # Python zipfile 跨语言 ZIP 二进制一致性校验
```

---

## 本地测试

需要 Node.js (>= 20) 与 Python 3：

```powershell
# 运行核心库与油猴产物单元测试
npm test
# 或：node --test tests/unit.test.mjs

# 从源码重新构建油猴单文件脚本
npm run build:userscript

# 校验纯 JS ZipBuilder 与标准库 zipfile 兼容性
python tests/verify_zip.py
```

---

## 常见问题

1. **提示 401 / 403 或无法获取用户信息怎么办？**
   请确认当前浏览器已经登录 Instagram；浏览私密账号时需先在页面上处于已关注状态。
2. **批量抓取大量帖子如何避免被 Instagram 限流？**
   可在 **⚙ 设置** 中调大「翻页请求间隔」（默认 `1200 ms`）。如遇到 `HTTP 429` 或短时网络波动，请求层内置指数退避重试，任务结束也可一键「重试失败项」。
3. **为什么不直接上传已压缩的打包版本？**
   采用无打包的原生 ES Module 可以让任何使用者直接审查每一行源码，零构建步骤即可在浏览器“加载解压缩的扩展”中运行与调试。

---

## 免责声明

- 本项目仅用于个人合法浏览与个人内容备份学习，请严格遵守目标平台的服务条款及著作权规范。
- 本项目与 Instagram 或 Meta Platforms, Inc. 没有任何隶属、授权或合作关系。
