/**
 * 核心模块单元测试套件（基于 Node.js 内置 node:test 与 node:assert）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

import { buildUserscript } from '../scripts/build_userscript.mjs';

import { DEFAULT_IG_APP_ID, DEFAULT_SETTINGS } from '../src/lib/constants.js';
import { shortcodeToMediaId, mediaIdToShortcode } from '../src/lib/shortcode.js';
import { extractShortcodeFromHref, parseInstagramRoute } from '../src/lib/route.js';
import {
  extractCoauthors,
  extractMediaFromItem,
  extractPostMetadata,
  extractPostsAndMedia,
  filterItemsByDateRange,
  isPinnedItem,
  needsMediaHydration,
  pickBestCandidate
} from '../src/lib/media-parser.js';
import {
  buildPostsJson,
  buildPostsMarkdown,
  buildProfileJson,
  buildProfileMarkdown,
  normalizeMarkdownImageWidth,
  toMarkdownRelativeUrl
} from '../src/lib/exporter.js';
import {
  cleanInstagramRedirectUrl,
  parseCountText,
  parseProfileHeaderText
} from '../src/lib/profile-parser.js';
import {
  createDeduplicator,
  formatCollabSegment,
  renderArchiveName,
  renderFilePath,
  sanitizeSegment
} from '../src/lib/filename.js';
import { ZipBuilder, crc32 } from '../src/lib/zip.js';

test('constants: 默认配置与 App ID 合法', () => {
  assert.equal(DEFAULT_IG_APP_ID, '936619743392459');
  assert.equal(DEFAULT_SETTINGS.downloadMode, 'zip');
  assert.ok(DEFAULT_SETTINGS.requestDelayMs >= 400);
});

test('shortcode: 短码与 64 位 Media PK 双向转换精确无误', () => {
  const sampleId = '3391234567890123456';
  const code = mediaIdToShortcode(sampleId);
  assert.ok(code && code.length > 0);
  assert.equal(shortcodeToMediaId(code), sampleId);

  // 含组合后缀的 ID（如 mediaId_userId）应自动剥离后半段
  assert.equal(mediaIdToShortcode(`${sampleId}_987654`), code);

  // 超长私有短码仅截取前 11 位进行转换
  const longCode = `${code}EXTRA123`;
  assert.equal(shortcodeToMediaId(longCode), shortcodeToMediaId(code.slice(0, 11)));

  // 非法输入返回 null
  assert.equal(shortcodeToMediaId('invalid!@#'), null);
  assert.equal(mediaIdToShortcode('abc'), null);
});

test('route: 兼容新旧单帖路径与各类主页页面识别', () => {
  const oldPost = extractShortcodeFromHref('/p/C8xAbCd1234/');
  assert.deepEqual(oldPost, { shortcode: 'C8xAbCd1234', kind: 'p', username: null });

  const newPost = extractShortcodeFromHref('https://www.instagram.com/nasa/reel/C9yEfGh5678/?igsh=123');
  assert.deepEqual(newPost, { shortcode: 'C9yEfGh5678', kind: 'reel', username: 'nasa' });

  const routeNewPost = parseInstagramRoute('/nasa/p/C8xAbCd1234/');
  assert.equal(routeNewPost.pageType, 'post');
  assert.equal(routeNewPost.username, 'nasa');
  assert.equal(routeNewPost.shortcode, 'C8xAbCd1234');

  const routeProfile = parseInstagramRoute('/natgeo/');
  assert.equal(routeProfile.pageType, 'profile_posts');
  assert.equal(routeProfile.username, 'natgeo');
  assert.equal(routeProfile.supportsBatch, true);

  const routeReels = parseInstagramRoute('/natgeo/reels/');
  assert.equal(routeReels.pageType, 'profile_reels');

  const routeCollection = parseInstagramRoute('/alice/saved/travel-pics/180123456789/');
  assert.equal(routeCollection.pageType, 'saved_collection');
  assert.equal(routeCollection.collectionId, '180123456789');
  assert.equal(routeCollection.collectionSlug, 'travel-pics');

  const routeExplore = parseInstagramRoute('/explore/');
  assert.equal(routeExplore.pageType, 'explore');
  assert.equal(routeExplore.supportsBatch, false);
  assert.equal(routeExplore.supportsSelect, true);

  const routeHighlight = parseInstagramRoute('/stories/highlights/17987654321/');
  assert.equal(routeHighlight.pageType, 'highlight');
  assert.equal(routeHighlight.highlightId, '17987654321');
});

test('media-parser: 挑选最高分辨率并解析 REST/GraphQL/轮播/封面缩略图', () => {
  const best = pickBestCandidate([
    { width: 640, height: 640, url: 'https://cdninstagram.com/low.jpg' },
    { width: 1080, height: 1350, url: 'https://cdninstagram.com/high.jpg' }
  ]);
  assert.equal(best.url, 'https://cdninstagram.com/high.jpg');

  // REST v1 轮播贴（含图片与视频，并开启封面缩略图导出）
  const restCarousel = {
    pk: '111222333',
    code: 'Carousel01',
    taken_at: 1733500800,
    user: { username: 'creator_a' },
    carousel_media: [
      {
        image_versions2: {
          candidates: [
            { width: 480, height: 480, url: 'https://cdninstagram.com/1_s.jpg' },
            { width: 1080, height: 1080, url: 'https://cdninstagram.com/1_hd.jpg' }
          ]
        }
      },
      {
        video_versions: [
          { width: 720, height: 1280, url: 'https://cdninstagram.com/2_hd.mp4' },
          { width: 360, height: 640, url: 'https://cdninstagram.com/2_sd.mp4' }
        ],
        image_versions2: {
          candidates: [{ width: 720, height: 1280, url: 'https://cdninstagram.com/2_thumb.jpg' }]
        }
      }
    ]
  };

  const extracted = extractMediaFromItem(restCarousel, { downloadVideoThumb: true });
  assert.equal(extracted.length, 3);
  assert.equal(extracted[0].url, 'https://cdninstagram.com/1_hd.jpg');
  assert.equal(extracted[0].index, 1);
  assert.equal(extracted[1].url, 'https://cdninstagram.com/2_hd.mp4');
  assert.equal(extracted[1].ext, 'mp4');
  assert.equal(extracted[1].isThumb, false);
  assert.equal(extracted[2].url, 'https://cdninstagram.com/2_thumb.jpg');
  assert.equal(extracted[2].isThumb, true);

  // GraphQL edge 包装节点测试
  const gqlEdge = {
    node: {
      id: '444555666',
      shortcode: 'GqlVideo01',
      taken_at_timestamp: 1733500900,
      owner: { username: 'creator_b' },
      is_video: true,
      video_url: 'https://fbcdn.net/v.mp4',
      display_url: 'https://fbcdn.net/thumb.jpg',
      dimensions: { width: 1080, height: 1920 }
    }
  };
  const gqlOut = extractMediaFromItem(gqlEdge, { downloadVideoThumb: false });
  assert.equal(gqlOut.length, 1);
  assert.equal(gqlOut[0].ext, 'mp4');
  assert.equal(gqlOut[0].username, 'creator_b');
});

test('media-parser: 按日期过滤时正确跳过前 3 个置顶帖槽位', () => {
  const fromTs = 1700000000;
  const toTs = 1700100000;
  const pageItems = [
    { pk: '1', taken_at: 1600000000 }, // 槽位 0：早期置顶帖，不应触发停止翻页
    { pk: '2', taken_at: 1700050000 }, // 槽位 1：命中
    { pk: '3', taken_at: 1700080000 }, // 槽位 2：命中
    { pk: '4', taken_at: 1700020000 }  // 槽位 3：命中，仍未早于 fromTs
  ];
  const r1 = filterItemsByDateRange(pageItems, fromTs, toTs, 0);
  assert.equal(r1.matched.length, 3);
  assert.equal(r1.shouldStopPaging, false);

  // 槽位 >= 3 且早于 fromTs 时才允许触发提前终止翻页
  const r2 = filterItemsByDateRange([{ pk: '5', taken_at: 1690000000 }], fromTs, toTs, 4);
  assert.equal(r2.matched.length, 0);
  assert.equal(r2.shouldStopPaging, true);
});

test('filename: 路径清洗、空变量收敛、255 字符截断与重名去重', () => {
  assert.equal(sanitizeSegment('bad<>:"|?*..name. '), 'bad________name');
  assert.equal(sanitizeSegment('CON'), 'CON_file');

  const path1 = renderFilePath('{username}/{date}_{shortcode}_{index}', {
    username: 'user.name',
    shortcode: 'ABC123',
    takenAt: 1733500800,
    index: null,
    ext: 'jpg'
  });
  assert.match(path1, /^user\.name\/\d{4}-\d{2}-\d{2}_ABC123\.jpg$/);

  // 超长文件名自动截断在 255 字符以内并保留扩展名
  const longPath = renderFilePath('{username}/{shortcode}', {
    username: 'a'.repeat(120),
    shortcode: 'b'.repeat(300),
    ext: 'mp4'
  });
  assert.ok(longPath.length <= 255);
  assert.ok(longPath.endsWith('.mp4'));

  // 压缩包名称不含路径斜杠且以 .zip 结尾
  const zipName = renderArchiveName('IGMass/{username}_{type}', {
    username: 'alice',
    pageType: 'stories'
  });
  assert.ok(!zipName.includes('/'));
  assert.ok(zipName.endsWith('.zip'));

  // 大小写不敏感重名去重
  const dedup = createDeduplicator();
  assert.equal(dedup.allocate('alice/photo.jpg'), 'alice/photo.jpg');
  assert.equal(dedup.allocate('Alice/Photo.JPG'), 'Alice/Photo_2.JPG');
  assert.equal(dedup.allocate('alice/photo.jpg'), 'alice/photo_3.jpg');
});

test('zip: CRC32 与 ZipBuilder 二进制签名校验', () => {
  const bytes = new TextEncoder().encode('123456789');
  // 标准 IEEE CRC32("123456789") = 0xcbf43926
  assert.equal(crc32(bytes), 0xcbf43926);

  const zip = new ZipBuilder();
  zip.addFile('folder/测试.txt', new TextEncoder().encode('你好 Instagram'));
  const archive = zip.buildUint8Array();
  // Local File Header 魔数 PK\x03\x04
  assert.equal(archive[0], 0x50);
  assert.equal(archive[1], 0x4b);
  assert.equal(archive[2], 0x03);
  assert.equal(archive[3], 0x04);
  assert.equal(zip.fileCount, 1);
});

test('exporter: 提取帖子元数据并生成 JSON 与引用本地图片的 Markdown', () => {
  const sampleRaw = {
    pk: '999888777',
    code: 'PostMeta01',
    taken_at: 1733500800,
    like_count: 420,
    comment_count: 15,
    user: { username: 'alice', full_name: 'Alice Wonder' },
    location: { name: 'Tokyo Tower' },
    caption: { text: '晴天散步\n#tokyo #travel' },
    carousel_media: [
      {
        image_versions2: {
          candidates: [{ width: 1080, height: 1080, url: 'https://cdninstagram.com/a.jpg' }]
        }
      },
      {
        video_versions: [{ width: 720, height: 1280, url: 'https://cdninstagram.com/b.mp4' }]
      }
    ]
  };

  const meta = extractPostMetadata(sampleRaw, { pageType: 'profile_posts' });
  assert.equal(meta.shortcode, 'PostMeta01');
  assert.equal(meta.likeCount, 420);
  assert.equal(meta.commentCount, 15);
  assert.equal(meta.location, 'Tokyo Tower');
  assert.deepEqual(meta.hashtags, ['#tokyo', '#travel']);
  assert.equal(meta.mediaType, 'carousel');

  const { postRecords, mediaList } = extractPostsAndMedia([sampleRaw], { pageType: 'profile_posts' });
  assert.equal(postRecords.length, 1);
  assert.equal(mediaList.length, 2);
  assert.equal(mediaList[0]._postKey, postRecords[0]._postKey);

  // 模拟落盘路径回填（含空格路径测试 URL 编码）
  postRecords[0].media = [
    { localPath: 'alice/2024-12-07_PostMeta01_1.jpg', type: 'photo', ext: 'jpg', width: 1080, height: 1080, isThumb: false, downloaded: true },
    { localPath: 'alice/my video 2.mp4', type: 'video', ext: 'mp4', width: 720, height: 1280, isThumb: false, downloaded: true }
  ];

  assert.equal(toMarkdownRelativeUrl('alice/my video 2.mp4'), './alice/my%20video%202.mp4');

  const jsonStr = buildPostsJson(postRecords, { username: 'alice', pageType: 'profile_posts' });
  const parsed = JSON.parse(jsonStr);
  assert.equal(parsed.source.totalPosts, 1);
  assert.equal(parsed.source.totalMediaFiles, 2);
  assert.equal(parsed.posts[0].caption, '晴天散步\n#tokyo #travel');
  assert.equal(parsed.posts[0].media[0].localPath, 'alice/2024-12-07_PostMeta01_1.jpg');

  assert.equal(DEFAULT_SETTINGS.markdownImageWidth, 360);
  assert.equal(normalizeMarkdownImageWidth(undefined), 360);
  assert.equal(normalizeMarkdownImageWidth(0), 0);
  assert.equal(normalizeMarkdownImageWidth('0'), 0);
  assert.equal(normalizeMarkdownImageWidth(480), 480);

  const mdStr = buildPostsMarkdown(postRecords, { username: 'alice', pageType: 'profile_posts' });
  assert.ok(mdStr.includes('# @alice Instagram 帖子归档'));
  assert.ok(
    mdStr.includes(
      '<img src="./alice/2024-12-07_PostMeta01_1.jpg" alt="PostMeta01_1" width="360" style="max-width: 100%; max-height: 486px; height: auto; border-radius: 8px; object-fit: contain;" />'
    )
  );
  assert.ok(mdStr.includes('<video controls preload="metadata" width="273"'));
  assert.ok(mdStr.includes('./alice/my%20video%202.mp4'));
  assert.ok(mdStr.includes('> 晴天散步'));

  // 当设置 markdownImageWidth 为 0 时，回退为原生 Markdown 图片语法与无宽限视频标签
  const rawMdStr = buildPostsMarkdown(postRecords, {
    username: 'alice',
    pageType: 'profile_posts',
    markdownImageWidth: 0
  });
  assert.ok(rawMdStr.includes('![PostMeta01_1](./alice/2024-12-07_PostMeta01_1.jpg)'));
  assert.ok(rawMdStr.includes('<video controls preload="metadata" src="./alice/my%20video%202.mp4"></video>'));
});

test('exporter: 竖屏大图等比缩放与多图轮播并排展示', () => {
  const carouselPost = [
    {
      order: 1,
      shortcode: 'TallSet01',
      postUrl: 'https://www.instagram.com/p/TallSet01/',
      caption: '多图轮播尺寸测试',
      hashtags: [],
      media: [
        { localPath: 'alice/1.jpg', type: 'photo', ext: 'jpg', width: 1080, height: 1920, isThumb: false, downloaded: true },
        { localPath: 'alice/2.jpg', type: 'photo', ext: 'jpg', width: 1080, height: 1350, isThumb: false, downloaded: true }
      ]
    },
    {
      order: 2,
      shortcode: 'SingleTall02',
      postUrl: 'https://www.instagram.com/p/SingleTall02/',
      caption: '单张竖图等比收缩测试',
      hashtags: [],
      media: [
        { localPath: 'alice/3.jpg', type: 'photo', ext: 'jpg', width: 1080, height: 1920, isThumb: false, downloaded: true }
      ]
    }
  ];

  const md = buildPostsMarkdown(carouselPost, { username: 'alice', pageType: 'profile_posts' });
  // 轮播组应使用 flex-wrap 容器包裹，且 1080x1920 在 280px 槽位最大高度 378px 下宽度收敛至 213px
  assert.ok(md.includes('<div style="display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-start;">'));
  assert.ok(md.includes('src="./alice/1.jpg" alt="TallSet01_1" width="213"'));
  assert.ok(md.includes('src="./alice/2.jpg" alt="TallSet01_2" width="280"'));
  // 单张 1080x1920 竖屏大图在 360px 基准最大高度 486px 下应等比缩小至 273px（< 360px）
  assert.ok(md.includes('src="./alice/3.jpg" alt="SingleTall02_1" width="273"'));
});

test('profile-parser & exporter: 解析用户简介统计、清洗外链并生成 profile.md/json', () => {
  assert.equal(parseCountText('1,103'), 1103);
  assert.equal(parseCountText('1.2万'), 12000);
  assert.equal(parseCountText('12.5K'), 12500);
  assert.equal(parseCountText('1.3M'), 1300000);
  assert.equal(parseCountText('abc'), null);

  const cleaned = cleanInstagramRedirectUrl(
    'https://l.instagram.com/?u=https%3A%2F%2Fexample.com%2Fdemo_creator%3Ffbclid%3DPAZX123&e=AUA4'
  );
  assert.equal(cleaned, 'https://example.com/demo_creator');

  const profile = parseProfileHeaderText({
    username: 'demo_creator',
    headerText: 'demo_creator\n1103帖子\n267粉丝\n344关注\nDigital creator & photographer\nexample.com/demo_creator\n关注\n发消息',
    links: [
      { text: 'demo_creator', href: 'https://www.instagram.com/demo_creator/#' },
      { text: 'example.com/demo_creator', href: 'https://l.instagram.com/?u=https%3A%2F%2Fexample.com%2Fdemo_creator%3Ffbclid%3DTEST123' }
    ],
    avatarUrl: 'https://cdninstagram.com/avatar.jpg'
  });

  assert.equal(profile.postsCount, 1103);
  assert.equal(profile.followersCount, 267);
  assert.equal(profile.followingCount, 344);
  assert.equal(profile.bio, 'Digital creator & photographer');
  assert.deepEqual(profile.externalLinks, ['https://example.com/demo_creator']);

  const pJson = JSON.parse(buildProfileJson(profile, 'demo_creator/avatar.jpg'));
  assert.equal(pJson.postsCount, 1103);
  assert.equal(pJson.avatarLocalPath, 'demo_creator/avatar.jpg');

  const pMd = buildProfileMarkdown(profile, 'demo_creator/avatar.jpg');
  assert.ok(
    pMd.includes(
      '<img src="./demo_creator/avatar.jpg" alt="@demo_creator 头像" width="96" height="96" style="border-radius: 50%; object-fit: cover;" />'
    )
  );
  assert.ok(pMd.includes('> Digital creator & photographer'));
  assert.ok(pMd.includes('https://example.com/demo_creator'));

  const pMdRaw = buildProfileMarkdown(profile, 'demo_creator/avatar.jpg', { markdownImageWidth: 0 });
  assert.ok(pMdRaw.includes('![@demo_creator 头像](./demo_creator/avatar.jpg)'));
});

test('collab: 联合创作帖子归档目录统一、文件名附加合创标记与 Markdown 联合创作字段', () => {
  const collabRaw = {
    pk: '367890123456',
    code: 'DemoCollab01',
    taken_at: 1752748800,
    user: { username: 'creator_a', full_name: 'Creator A' },
    coauthor_producers: [
      { username: 'creator_b' },
      { username: 'creator_c' }
    ],
    caption: { text: '联合创作测试 #collab' },
    video_versions: [{ width: 1080, height: 1920, url: 'https://cdninstagram.com/collab.mp4' }],
    image_versions2: {
      candidates: [{ width: 1080, height: 1920, url: 'https://cdninstagram.com/collab_thumb.jpg' }]
    }
  };

  assert.deepEqual(extractCoauthors(collabRaw, 'creator_a'), ['creator_b', 'creator_c']);
  assert.equal(formatCollabSegment(['creator_a', 'creator_b']), 'collab_creator_a-creator_b');
  assert.equal(formatCollabSegment(['a', 'b', 'c']), 'collab_a-b-etc3');

  // 1. 在 creator_c 主页上下文下载时：目录统一留在 creator_c/，文件名带 _collab_creator_a-creator_b
  const profileExtracted = extractPostsAndMedia([collabRaw], {
    fallbackUsername: 'creator_c',
    contextUsername: 'creator_c',
    pageType: 'profile_posts',
    downloadVideoThumb: true
  });
  assert.equal(profileExtracted.mediaList.length, 2);
  const videoPath = renderFilePath(DEFAULT_SETTINGS.fileTemplate, profileExtracted.mediaList[0]);
  const thumbPath = renderFilePath(DEFAULT_SETTINGS.fileTemplate, profileExtracted.mediaList[1]);
  assert.match(videoPath, /^creator_c\/\d{4}-\d{2}-\d{2}_DemoCollab01_collab_creator_a-creator_b\.mp4$/);
  assert.match(thumbPath, /^creator_c\/\d{4}-\d{2}-\d{2}_DemoCollab01_collab_creator_a-creator_b_thumb\.jpg$/);

  // Markdown 元数据正确记录全部联合创作者并标注发起人
  profileExtracted.postRecords[0].media = [
    { localPath: videoPath, type: 'video', ext: 'mp4', width: 1080, height: 1920, isThumb: false, downloaded: true }
  ];
  const md = buildPostsMarkdown(profileExtracted.postRecords, {
    username: 'creator_c',
    pageType: 'profile_posts'
  });
  assert.ok(md.includes('- **联合创作**：@creator_a（发起）、@creator_b、@creator_c'));

  // 2. 独立单帖上下文（无匹配主页上下文）：使用主创 creator_a 为目录，文件名与单帖 ZIP 均带合创伙伴
  const singleExtracted = extractPostsAndMedia([collabRaw], {
    fallbackUsername: 'instagram',
    pageType: 'post',
    downloadVideoThumb: false
  });
  const singlePath = renderFilePath(DEFAULT_SETTINGS.fileTemplate, singleExtracted.mediaList[0]);
  assert.match(singlePath, /^creator_a\/\d{4}-\d{2}-\d{2}_DemoCollab01_collab_creator_b-creator_c\.mp4$/);
  const singleZip = renderArchiveName(DEFAULT_SETTINGS.archiveTemplate, {
    username: singleExtracted.mediaList[0].username,
    collabPartners: singleExtracted.mediaList[0].collabPartners,
    pageType: 'post',
    takenAt: collabRaw.taken_at
  });
  assert.match(singleZip, /^IGMass_creator_a_post_\d{4}-\d{2}-\d{2}_collab_creator_b-creator_c\.zip$/);

  // 3. 自定义模板显式包含 {collab} 时不重复追加，且非联合创作无多余尾缀
  const customPath = renderFilePath('{author}/{collab}_{shortcode}', singleExtracted.mediaList[0]);
  assert.equal(customPath, 'creator_a/collab_creator_b-creator_c_DemoCollab01.mp4');

  const soloPath = renderFilePath(DEFAULT_SETTINGS.fileTemplate, {
    username: 'creator_a',
    collabPartners: [],
    shortcode: 'DemoSolo01',
    takenAt: 1752489600,
    ext: 'mp4'
  });
  assert.match(soloPath, /^creator_a\/\d{4}-\d{2}-\d{2}_DemoSolo01\.mp4$/);
});

test('reels: 识别 clips_tab_pinned_user_ids 置顶、薄节点补水判断与 Reels 归档标题', () => {
  // 1. PolarisProfileReelsTabContentQuery 返回的薄节点缺少 video_versions 与 taken_at，需触发补水
  const thinReelEdge = {
    node: {
      media: {
        pk: '3908801033078257542',
        code: 'DemoReel01',
        media_type: 2,
        product_type: 'clips',
        clips_tab_pinned_user_ids: ['1000000001'],
        image_versions2: {
          candidates: [{ width: 1080, height: 1920, url: 'https://cdninstagram.com/cover.jpg' }]
        }
      }
    }
  };
  assert.equal(needsMediaHydration(thinReelEdge), true);
  assert.equal(isPinnedItem(thinReelEdge), true);

  // 2. 完整 /api/v1/media/{pk}/info/ 返回包含 video_versions 与 taken_at，无需二次补水
  const fullReelItem = {
    pk: '3908801033078257542',
    code: 'DemoReel01',
    media_type: 2,
    product_type: 'clips',
    taken_at: 1780185490,
    clips_tab_pinned_user_ids: ['1000000001'],
    video_versions: [{ width: 1080, height: 1920, url: 'https://cdninstagram.com/reel.mp4' }]
  };
  assert.equal(needsMediaHydration(fullReelItem), false);

  // 即使超过第 3 槽位，带有 clips_tab_pinned_user_ids 的 Reels 置顶条目也不得触发按日期过滤提前停止
  const dateFilter = filterItemsByDateRange(
    [{ ...fullReelItem, taken_at: 1600000000 }],
    1700000000,
    1800000000,
    5
  );
  assert.equal(dateFilter.matched.length, 0);
  assert.equal(dateFilter.shouldStopPaging, false);

  // 3. Reels 选项卡导出的 Markdown 标题应为 "Instagram Reels 归档"
  const reelMd = buildPostsMarkdown([], { username: 'creator_c', pageType: 'profile_reels' });
  assert.ok(reelMd.includes('# @creator_c Instagram Reels 归档'));
});

test('userscript: 构建产物元数据安全完整且可在模拟油猴沙箱中注入样式、注册菜单并嗅探 GraphQL doc_id', async () => {
  const buildInfo = buildUserscript();
  const code = fs.readFileSync(buildInfo.outPath, 'utf8');

  // 1. 校验 UserScript 元数据头与域名白名单
  assert.ok(code.includes('// @name         IG 批量下载助手 (IG Mass Downloader)'));
  assert.ok(code.includes('// @downloadURL  https://raw.githubusercontent.com/virtualobserver/ig-mass-downloader/main/dist/ig-mass-downloader.user.js'));
  assert.ok(code.includes('// @grant        GM_xmlhttpRequest'));
  assert.ok(code.includes('// @grant        GM_addStyle'));
  assert.ok(code.includes('// @grant        GM_registerMenuCommand'));
  assert.ok(code.includes('// @connect      cdninstagram.com'));
  assert.ok(code.includes('// @connect      fbcdn.net'));
  // 确保打包产物里不再残留 ES Module 语法关键字
  assert.equal(/^import\s*\{/m.test(code), false);
  assert.equal(/^export\s+(?:async\s+function|function|class|const)/m.test(code), false);

  // 2. 在 node:vm 模拟的 Tampermonkey 沙箱中执行脚本并验证运行时行为
  const gmStore = new Map();
  const registeredMenus = [];
  const injectedStyles = [];
  const runtimeErrors = [];

  const createMockElement = (tag) => {
    const classSet = new Set();
    const elem = {
      tagName: String(tag || 'div').toUpperCase(),
      children: [],
      style: {},
      dataset: {},
      attributes: {},
      parentElement: null,
      textContent: '',
      value: '',
      type: '',
      title: '',
      checked: false,
      disabled: false,
      classList: {
        add: (...names) => names.forEach((n) => classSet.add(n)),
        remove: (...names) => names.forEach((n) => classSet.delete(n)),
        toggle: (name, force) => {
          const next = force === undefined ? !classSet.has(name) : Boolean(force);
          if (next) classSet.add(name);
          else classSet.delete(name);
          return next;
        },
        contains: (name) => classSet.has(name)
      },
      set className(val) {
        classSet.clear();
        String(val || '').split(/\s+/).filter(Boolean).forEach((n) => classSet.add(n));
      },
      get className() {
        return Array.from(classSet).join(' ');
      },
      appendChild(child) {
        if (child) {
          child.parentElement = this;
          this.children.push(child);
        }
        return child;
      },
      append(...nodes) {
        nodes.forEach((n) => this.appendChild(n));
      },
      prepend(child) {
        if (child) {
          child.parentElement = this;
          this.children.unshift(child);
        }
        return child;
      },
      setAttribute(k, v) {
        this.attributes[k] = String(v);
      },
      getAttribute(k) {
        return this.attributes[k] ?? null;
      },
      addEventListener() {},
      insertAdjacentElement() {},
      remove() {},
      closest: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 })
    };
    return elem;
  };

  const mockBody = createMockElement('body');
  const mockDoc = {
    readyState: 'complete',
    documentElement: { dataset: {}, clientWidth: 1280, clientHeight: 800, appendChild() {} },
    head: { appendChild() {} },
    body: mockBody,
    cookie: 'csrftoken=mock_csrf_123',
    createElement: (tag) => createMockElement(tag),
    createElementNS: (_ns, tag) => createMockElement(tag),
    addEventListener() {},
    querySelector: (sel) => (sel === '.igmd-root' ? null : null),
    querySelectorAll: () => []
  };

  let origFetchCalled = false;
  const mockPageWindow = {
    location: { pathname: '/creator_c/reels/', search: '', href: 'https://www.instagram.com/creator_c/reels/' },
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    matchMedia: () => ({ matches: false }),
    fetch: async () => {
      origFetchCalled = true;
      return { status: 200, text: async () => '{}' };
    }
  };
  mockPageWindow.window = mockPageWindow;

  const sandbox = {
    window: mockPageWindow,
    unsafeWindow: mockPageWindow,
    document: mockDoc,
    location: mockPageWindow.location,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    DOMException,
    getComputedStyle: () => ({ backgroundColor: 'rgb(255, 255, 255)', display: 'flex', position: 'relative', overflow: 'visible' }),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: () => 0,
    setTimeout: (fn) => {
      void fn;
      return 1;
    },
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    GM_addStyle: (css) => injectedStyles.push(css),
    GM_getValue: (k, def) => (gmStore.has(k) ? gmStore.get(k) : def),
    GM_setValue: (k, v) => gmStore.set(k, v),
    GM_deleteValue: (k) => gmStore.delete(k),
    GM_registerMenuCommand: (title, cb) => registeredMenus.push({ title, cb }),
    GM_xmlhttpRequest: () => {},
    GM_download: () => {},
    console: {
      log() {},
      warn() {},
      error: (...args) => runtimeErrors.push(args.map(String).join(' '))
    }
  };

  vm.runInNewContext(code, sandbox, { filename: 'ig-mass-downloader.user.js' });
  await new Promise((r) => setTimeout(r, 20));

  // 触发一次伪造的 PolarisProfileReelsTabContentQuery fetch 请求，验证嗅探器是否正确记录 doc_id
  await mockPageWindow.fetch('/api/graphql', {
    method: 'POST',
    headers: { 'x-ig-app-id': '936619743392459', 'x-asbd-id': '359341' },
    body: new URLSearchParams({
      fb_api_req_friendly_name: 'PolarisProfileReelsTabContentQuery',
      doc_id: '29460803340213850'
    }).toString()
  });

  assert.equal(runtimeErrors.length, 0);
  assert.equal(origFetchCalled, true);
  assert.equal(mockDoc.documentElement.dataset.igmdRuntime, 'userscript');
  assert.ok(injectedStyles.length === 1 && injectedStyles[0].includes('.igmd-fab'));
  assert.ok(registeredMenus.some((m) => m.title.includes('IG 下载面板')));
  assert.equal(
    gmStore.get('igmd_gm_igmd_captured_query_hashes')?.docIds?.PolarisProfileReelsTabContentQuery,
    '29460803340213850'
  );
  assert.equal(gmStore.get('igmd_gm_igmd_captured_headers')?.['x-asbd-id'], '359341');
});
