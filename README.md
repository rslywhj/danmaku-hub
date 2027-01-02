# 弹幕聚合台 · Danmaku Hub

[![CI](https://github.com/rslywhj/danmaku-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/rslywhj/danmaku-hub/actions/workflows/ci.yml)
[![Release](https://github.com/rslywhj/danmaku-hub/actions/workflows/release.yml/badge.svg)](https://github.com/rslywhj/danmaku-hub/actions/workflows/release.yml)
[![Latest release](https://img.shields.io/github/v/release/rslywhj/danmaku-hub)](https://github.com/rslywhj/danmaku-hub/releases/latest)

> 同时接入多个直播平台的直播间，把弹幕、礼物、醒目留言、进场、关注、点赞、分享等事件统一成一套模型，实时聚合成一条弹幕流展示，并可输出透明的 OBS 浮层。

实现完全原创，运行时零第三方依赖（仅打包工具 `@yao-pkg/pkg` 作为开发依赖），可用 Node.js ≥ 20 直接运行，也可直接下载 **Windows 便携版 exe** 双击使用（见「Windows 便携版」）。

![主界面](docs/screenshots/dashboard.png)

---

## 一、设计背景

直播助手类桌面产品通常由四层构成：桌面壳（Electron 等）、自建云端长连（账号、房间与插件协同）、带登录态的平台采集层，以及组件化的主播工具层（弹幕列表、礼物统计、抽奖、倒计时、歌单、音效、投票、榜单等）。对「多平台弹幕聚合展示」这一核心需求，可以得到几点工程结论：

1. **核心底座是「统一事件模型 + 平台适配器」**：各平台字段差异极大，但观众侧真正关心的只有弹幕、礼物、醒目留言、进场、关注、点赞、分享这几类，先统一模型再谈展示。
2. **采集与聚合展示应解耦**：真实平台接入依赖登录态、签名与风控，易变且合规敏感；采集端可以是内置连接器、开放平台，也可以是外部采集器/浏览器插件，通过标准入口推送事件，展示层保持稳定。
3. **多房间并行时的可靠性是体验关键**：断线重连、重复消息去重、高频事件节流、页面不卡顿缺一不可。
4. **展示层需要两种形态**：主看板用于运营监控，透明浮层用于直播画面叠加（OBS 浏览器源）。

因此 Danmaku Hub 聚焦弹幕聚合展示这一核心，采用可插拔适配器 + 外部推流桥接的架构，而不是堆叠整套主播工具。

---

## 二、功能特性

- **多房间并行**：同一看板同时接入多个平台、多个直播间，每张房间卡独立显示连接状态、标题、弹幕数、礼物价值。
- **统一事件模型**：`danmaku / gift / superchat / like / enter / follow / share / system` 八类事件，字段统一、金额统一换算为人民币。
- **聚合弹幕流**：所有房间事件按时间合并滚动，支持按类型（弹幕/礼物/互动/系统）、平台多选、关键词/昵称搜索过滤，支持暂停暂存、回到底部、清屏。
- **数据洞察**：每分钟事件趋势堆叠柱状图（自适应 12→30 分钟窗口）、礼物贡献榜、平台占比、高频热词、在线房间数、滚动 60 秒事件速率、礼物总价值。
- **实时推送**：基于自实现的 RFC 6455 WebSocket 服务，新页面秒开快照，事件增量推送，统计 700ms 节流。
- **OBS 透明浮层**：`/overlay` 页面透明背景，内置 5 套主题模板（玻璃 / 霓虹 / 气泡 / 极简 / 浅色），字号、背景透明度、圆角、最大宽度、单行/双行布局、对齐、位置、条数、停留时长（可选「永久」不自动消失；醒目留言 SC 独立卡片并按金额自动延长停留）、动画、平台角标均可调，可直接添加为 OBS 浏览器源；双行布局把「头像/平台角标/舰长/粉丝团/会员/昵称」放在第一行、弹幕正文放在第二行，信息多也不拥挤。
- **所见即所得的浮层样式面板**：看板内点「浮层样式」即可选模板、拖滑块、勾选展示类型/平台、开关扩展信息，右侧 iframe 实时预览（按 OBS 画布比例缩小），一键复制 OBS 地址，保存后已打开的浮层即时生效。
- **扩展信息按需展示**：头像、粉丝团（含等级）、舰长/提督/总督、会员、财富等级 5 项可独立开关，默认全部关闭，浮层保持清爽；头像由各平台消息直接解析（B 站弹幕包不含头像，会按 uid 匿名查询名片接口并缓存），加载失败时回退首字母色块。
- **礼物连击合并**：同一连击批次的礼物只保留一条消息，数量与金额随连击累计递增（如 `×2`、`×3` … `×5`），看板与浮层按事件 id 原地更新，不会逐条刷屏，也不会因短窗口去重丢掉后续连击；重复的累计推送会被忽略，礼物总额按最终连击数统计。
- **舰长 / 提督 / 总督高亮**：B 站弹幕、礼物、醒目留言与进房/关注消息会识别大航海身份（`DANMU_MSG` 的 `info[7]`、`SEND_GIFT_V2` 的 sender `guard_level`、SC 的 `user_info.guard_level`），看板弹幕流与 OBS 浮层都会给整行加上对应配色的边框（舰长蓝 / 提督紫 / 总督金）并显示身份徽章，舰长发言在弹幕海里一眼可见。
- **平台别名**：每个平台可自定义展示名（如 `bilibili` → 小破站、`douyin` → 抖音直播），看板房间卡、弹幕流、浮层角标统一生效；浮层也可用 URL 参数临时覆盖，便于同一台 OBS 放多套风格。
- **接入方式灵活**：
  - `demo` 模拟弹幕：本地生成拟真事件（分平台话术、昵称、礼物目录、大额打赏用户），开箱即用；
  - `real` 真实连接：内置 7 个平台的真实弹幕协议实现（协议编解码全部自实现，零第三方依赖）：
    - B 站：弹幕二进制协议（WBI 签名、token 认证、brotli/zlib 解包、心跳、命令映射、断线重连）；弹幕解析用户等级、粉丝团与 `info[7]` 大航海身份，按 uid 匿名查询名片接口补全头像并缓存；礼物同时兼容旧版 JSON `SEND_GIFT` 与新版 `SEND_GIFT_V2`（`data.pb` base64 protobuf，含多礼物、舰长身份、粉丝团、实付金额），连击按 `batch_combo_id` 合并计数；
    - 抖音：页面取房号与 ttwid、本地 X-Bogus 签名、gzip + protobuf PushFrame、心跳与 ack；
    - 虎牙：Tars 协议订阅 `live:/chat:` 分组、命令 7/22 推送解析、人气与礼物（金豆换算）；
    - 斗鱼：STT 文本协议（689 包、loginreq/joingroup、45s 心跳、粘包拆分与 STT 转义）；
    - 小红书：edith `x-s / x-s-common` 签名（`a1` / `webId` / 自定义 base64 与指纹）、游客会话激活（`login/activate` → `web_session` → `celestial/lt` 令牌）或登录 Cookie、RWP WebSocket 帧协议（认证 / 订阅 / 入房 / 心跳 / 推送解包），支持弹幕、进场、点赞、礼物、关注、分享；
    - 快手：直播页内嵌 `__INITIAL_STATE__` 取 `liveStreamId` 与主播信息；已登录时走 protobuf WebSocket 通道（进房 / 心跳 / 解压 `SCWebFeedPush`：弹幕、点赞、礼物、分享、公告、在线人数）；匿名或取不到 token 时自动降级到移动端实时评论流轮询（弹幕 + 在线人数）；
    - 微信视频号（实验性）：复用「视频号助手」登录态，用本机无头浏览器旁听直播管理页的 `live/msg` 消息通道，解析弹幕、进场、礼物（微信豆换算）、点赞与在线人数。
  - `app` APP 旁听（实验性，抖音 / 快手）：不依赖采集器，直接旁听本机「抖音直播伴侣」「快手直播伴侣」自身的弹幕通道——直播伴侣是 Chromium / Electron 内核，可用 `--remote-debugging-port` 启动；本工具探测其调试端口（抖音默认 9334、快手默认 9335），未运行则自动带调试参数拉起，再通过 DevTools 协议（CDP）连接其页面、监听弹幕 WebSocket 的二进制帧，复用抖音 / 快手的现有解码器还原事件；
  - `bridge` 外部推流：任意平台都可由外部采集器/插件/开放平台把事件 POST 到 `/api/ingest`，支持批量、令牌校验、2.5 秒窗口去重（连击礼物按 `gift.comboId` 合并计数，不参与同内容去重）。
- **多平台登录态自动管理**：
  - B 站支持**内置扫码登录**（弹出二维码，用哔哩哔哩 App 扫码确认即可），自动提取并保存 Cookie 与 `refresh_token`，后续按官方 Cookie 刷新流程**定时检查并自动续期**，续期后自动让在连房间用新凭据重连；
  - 需要登录态或登录后更稳的平台（抖音、快手、小红书、视频号）支持**浏览器陪看式登录**：点「浏览器登录」自动打开本机 Chrome / Edge 的原平台官方登录页，扫码或账号登录后自动检测并提取 Cookie 与账号资料，保存后关闭浏览器，并自动重连该平台房间；
  - 支持**从本机直播 APP 导入登录态**：登录区对 B 站 / 抖音 / 快手额外提供「从直播姬导入 / 从直播伴侣导入 / 从快手伴侣导入」按钮，读取本机对应 APP（哔哩哔哩直播姬、抖音直播伴侣、快手直播伴侣）的 Cookie 罐，过滤域名并校验后保存（`source: "app"`，不自动续期）；其中直播姬的弹幕由原生进程直接接收、无法经调试端口旁听，导入登录态后改用「真实连接」即可；
  - 也可随时手动粘贴 Cookie（B 站 / 快手 / 小红书会先校验有效性再保存），统一在房间间复用，不再需要每个房间重复粘贴；
  - 登录态仅保存在本机 `data/accounts.json`，任何接口都只返回脱敏后的昵称/头像/状态，不回传凭据；浏览器登录的本地配置目录位于 `data/browser-profiles/`；
  - 抖音连接时自动获取 ttwid 并在每次重连时自动更换，无需登录即可使用；快手无需登录也能通过匿名评论流看弹幕。
- **跨平台同时发送弹幕**：看板顶栏「发送弹幕」打开弹窗，输入一条内容、勾选多个已添加的房间，一次 `POST /api/send` 并行发到所有目标并逐行返回结果：
  - **真实发送**（需先在账号区登录对应平台，或给房间单独填 Cookie）：**B 站**（`/msg/send` 表单，需 `SESSDATA` + `bili_jct`，短号自动换真实房号，单条 ≤ 20 字）、**斗鱼**（`wsproxy.douyu.com` 网页网关，STT `loginreq`（带 `vk` 签名）→ `joingroup` → `chatmessage` → `chatres` 回执，最多 40 字）、**快手**（直播间页取 `liveStreamId` 后 `live_graphql` 的 `SendLiveComment`，最多 40 字）；
  - **本地回显**：`demo` 模拟房间与 `bridge` 外部推流房间不经过任何外部接口，直接把内容写进聚合台事件流并广播（看板与浮层立即可见，适合彩排 / 测试弹幕样式）；
  - **明确不支持的平台**：抖音、虎牙、小红书、视频号以及 `app` 旁听房间在弹窗中标记「暂不支持」并可一键「打开直播间」，接口返回对应原因（如设备指纹 / 签名风控、无可用的网页发送接口），**不做假成功**；
  - 弹窗里标注每个房间的「在线 / 离线」「可发送 / 需登录 / 本地回显 / 暂不支持」，支持「全选可用」「仅选在线」「清空」，记住上次勾选；文本清洗（换行 / 制表转空格、压缩连续空白、按码点截断 200 字），选中真实 B 站房间且超过 20 字时会提前提示「仅 B 站会失败」；同一内容 2.5 秒内重复回显会被本地去重并在结果里标记 `DROPPED`；单次最多 50 个目标；`Ctrl/Cmd + Enter` 可直接发送。
- **可靠性**：连接失败分类处理（致命错误直接提示、可恢复错误指数退避重连最多 4 次）、房间配置持久化、启动自动恢复上次连接、事件环形缓冲（4000 条）+ 短窗口去重（连击礼物按批次合并计数）、单房间单次推流上限保护、静态资源路径穿越防护、前端全部使用 `textContent` 渲染防 XSS。
- **会话导出**：一键导出当前房间、统计与事件为 JSON。

---

## 三、架构

```
┌──────────────────────────── 浏览器 ────────────────────────────┐
│  index.html 聚合看板（原生 JS，无构建）   overlay.html OBS 浮层  │
└───────────────▲───────────────────────────────▲────────────────┘
                │ WebSocket /ws（快照 + 增量）    │  REST /api/*
┌───────────────┴───────────────────────────────┴────────────────┐
│                        server.js（http + ws）                  │
│  ┌──────────────┐   ┌─────────────┐   ┌────────────────────┐   │
│  │ Hub 房间管理  │──▶│ Store 聚合存储│◀──│ 统计 / 去重 / 热词  │   │
│  └──────┬───────┘   └─────────────┘   └────────────────────┘   │
│         │ Room（状态机：idle/connecting/live/reconnecting/error）│
│         ▼                                                      │
│  Connector 适配器层                                             │
│   ├─ DemoConnector     模拟事件生成                             │
│   ├─ BilibiliConnector B 站弹幕协议（真实，支持登录态/续期）     │
│   ├─ DouyinConnector   抖音弹幕协议（真实，X-Bogus + protobuf）  │
│   ├─ HuyaConnector     虎牙弹幕协议（真实，Tars）                │
│   ├─ DouyuConnector    斗鱼弹幕协议（真实，STT）                 │
│   ├─ XiaohongshuConnector 小红书 RWP（真实，edith 签名 + 游客会话）│
│   ├─ KuaishouConnector 快手（真实，WebSocket / 匿名评论流）       │
│   ├─ WeixinConnector   视频号（实验性，浏览器旁听 live/msg）      │
│   ├─ AppConnector      APP 旁听（实验性，直播伴侣调试端口旁听）    │
│   └─ BridgeConnector   等待外部采集器推送                       │
└───────────────▲────────────────────────────────────────────────┘
                │ POST /api/ingest（外部采集器 / 浏览器插件 / 开放平台）
```

登录态子系统：

```
AccountStore（data/accounts.json，权限 0600）
  ├─ 扫码登录（B 站）  qrcode/generate → qrcode/poll → Set-Cookie + refresh_token
  ├─ 浏览器登录        Chrome/Edge + CDP → 轮询 Cookie → 校验就绪 → 自动提取并保存
  │                    （bilibili / douyin / kuaishou / xiaohongshu / weixin）
  ├─ APP 导入登录态    探测本机直播 APP 调试端口（直播姬 9333 / 直播伴侣 9334 / 快手伴侣 9335）
  │                    → CDP 读 Cookie 罐 → 按域名过滤 → 校验 → 保存（source: "app"）
  ├─ 校验              B 站 nav；快手 userinfo；小红书 user/me
  └─ 续期              B 站 cookie/info → correspondPath(RSA-OAEP) → cookie/refresh → confirm/refresh
                       每 6 小时检查；需要刷新才调用，失败静默保留旧 Cookie
```

跨平台发送子系统（`src/core/sender.js`）：

```
Hub.sendDanmaku（POST /api/send：一条内容 → 多个目标并行，汇总为逐目标结果）
  ├─ 本地房间（demo / bridge） → 本地回显：写入事件流并 WS 广播（仅看板与浮层可见）
  ├─ 真实房间 bilibili → POST api.live.bilibili.com/msg/send（SESSDATA + bili_jct；短号先换真实房号；≤20 字）
  ├─ 真实房间 douyu    → wss://wsproxy.douyu.com（STT loginreq(vk) → joingroup → chatmessage → chatres=391）
  ├─ 真实房间 kuaishou → 直播间页取 liveStreamId → POST live_graphql（SendLiveComment）
  └─ 其他平台 / APP 旁听房间 → UNSUPPORTED + 原因（前端展示「暂不支持」与「打开直播间」）
```

目录结构：

```
danmaku-hub/
├─ server.js                  HTTP + WebSocket 入口、路由、种子数据
├─ src/
│  ├─ static.js               静态资源服务（防路径穿越）
│  ├─ ws/ws-server.js         极简 RFC 6455 WebSocket 服务端
│  ├─ core/
│  │  ├─ platforms.js         平台与接入方式注册表
│  │  ├─ store.js             事件缓冲、去重、统计、热词、分钟序列
│  │  ├─ overlay.js           浮层样式/扩展项/平台别名的默认值与归一化
│  │  ├─ room.js              房间状态机、事件规范化、重连策略
│  │  ├─ hub.js               房间/连接/推流/广播/配置持久化
│  │  ├─ sender.js            跨平台发送弹幕（B 站 / 斗鱼 / 快手真实发送 + 平台能力表）
│  │  ├─ bilibili-auth.js     B 站扫码登录、Cookie 校验与续期协议
│  │  ├─ xiaohongshu-auth.js  小红书 edith 会话（游客激活 / 令牌 / 用户信息）
│  │  ├─ browser.js           本机 Chrome / Edge 探测、启动与 CDP 客户端
│  │  ├─ browser-login.js     原平台登录页陪看式登录（轮询 Cookie 自动提取）
│  │  ├─ app-bridge.js        本机直播 APP 探测、调试端口拉起、CDP 会话与 Cookie 罐提取
│  │  └─ accounts.js          登录态仓库（持久化、定时检查、续期调度）
│  └─ connectors/
│     ├─ index.js             连接器工厂（REAL_CONNECTORS）
│     ├─ demo.js              模拟弹幕
│     ├─ bridge.js            外部推流
│     ├─ bilibili.js          B 站弹幕协议实现
│     ├─ douyin.js            抖音弹幕协议实现（X-Bogus / protobuf）
│     ├─ huya.js              虎牙弹幕协议实现（Tars）
│     ├─ douyu.js             斗鱼弹幕协议实现（STT）
│     ├─ xiaohongshu.js       小红书 RWP 弹幕协议实现
│     ├─ xhs-sign.js          小红书 edith 签名（a1 / x-s / x-s-common）
│     ├─ kuaishou.js          快手弹幕实现（protobuf WebSocket / 评论流）
│     ├─ weixin.js            视频号连接器（浏览器旁听 live/msg）
│     ├─ app.js               APP 旁听连接器（复用抖音 / 快手 / B 站解码器）
│     ├─ proto.js             极简 protobuf 读写器
│     └─ tars.js              极简 Tars(JCE) 读写器
├─ public/
│  ├─ index.html  overlay.html
│  └─ assets/ app.css app.js overlay.css overlay.js vendor/qrcode.js（MIT）
├─ test/run-tests.js          46 项单元 + 端到端测试
├─ .github/workflows/         CI（双平台测试）与 Release（构建 Windows exe 并发布）
├─ dist/                      构建产物（已忽略）：danmaku-hub.exe
├─ data/config.json           运行时生成：房间配置与推流令牌
├─ data/accounts.json         运行时生成：平台登录态（仅本机，权限 0600）
├─ data/browser-profiles/     运行时生成：浏览器登录使用过的本地配置目录
└─ docs/screenshots/          界面截图
```

---

## 四、快速开始

```bash
cd danmaku-hub
npm start            # 等价于 node server.js，默认 http://127.0.0.1:8787
npm test             # 运行测试（独立临时端口与数据目录，不影响正式数据）
```

- 首次启动会自动写入 4 个演示房间（B 站 / 抖音 / 快手 / 小红书，均为模拟弹幕）并自动连接，打开页面即可看到聚合效果；删除 `data/config.json` 可恢复首次启动状态。
- 可用环境变量：`PORT`（默认 8787）、`HOST`（默认 127.0.0.1）、`DANMAKU_DATA_DIR`（数据目录）。
- 运行环境：Node.js ≥ 20（依赖内建 `fetch`、`WebSocket`、`zlib.brotliDecompressSync`），无需 `npm install`。

### Windows 便携版（免安装 Node）

到 [Releases](https://github.com/rslywhj/danmaku-hub/releases/latest) 下载 `danmaku-hub-win-x64.zip`（或单文件 `danmaku-hub.exe`），解压后双击 `danmaku-hub.exe` 即可：

- 启动后自动打开浏览器进入看板（`--no-open` 或环境变量 `DANMAKU_OPEN=0` 可关闭）；数据目录固定在 exe 同目录的 `data/`（房间配置、登录态、浏览器配置都在其中，整个文件夹可直接拷走）；
- 默认监听 `127.0.0.1:8787`。端口被占用时：若检测到已有实例在运行则直接打开浏览器，否则提示用 `--port` 换端口；
- 命令行参数：`--port 8790` / `--port=8790` 换端口、`--no-open` 不自动打开浏览器（`--open` 在源码运行时强制打开）；环境变量 `PORT` / `HOST` / `DANMAKU_DATA_DIR` / `DANMAKU_NO_SEED` 同样有效；
- 单文件约 58 MB（内嵌 Node.js 22 运行时与全部静态页面）；Windows 本机的 Chrome / Edge、「浏览器登录」「从直播姬导入」等功能照常可用；
- 自行构建：`npm install`（仅安装打包工具 `@yao-pkg/pkg`）后执行 `npm run build:win`，产物在 `dist/danmaku-hub.exe`；
- CI / 发布：`CI` 工作流在 Windows 与 Ubuntu 上运行全部测试；推送 `v*` 标签（或手动触发 `Release` 工作流并填写标签）会自动跑测试、构建 Windows exe、打包 zip 与 SHA256 校验和并发布到 GitHub Releases。

### OBS 浮层

浏览器打开 `http://127.0.0.1:8787/overlay`，或在主界面点「OBS 浮层」「浮层样式」。在 OBS 中添加「浏览器源」，URL 填该地址，宽高建议 1920×1080，背景默认透明。

**推荐流程**：看板右上角「浮层样式」→ 选模板 → 拖动滑块 / 勾选内容 → 右侧实时预览满意后点「保存并应用」→ 复制弹窗里的 OBS 地址填入浏览器源。不带任何参数的 `/overlay` 会自动继承已保存的全局设置。

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `theme` | `glass` | 主题模板：`glass` 玻璃 / `neon` 霓虹 / `bubble` 气泡 / `minimal` 极简 / `light` 浅色 |
| `size` | 22 | 字号像素（12–56） |
| `bg` | 0.66 | 背景不透明度（0–1），`0` 为仅文字无底色 |
| `radius` | 12 | 圆角像素（0–28） |
| `width` | 640 | 弹幕行最大宽度（240–1600），超出自动换行；单行/双行布局都生效 |
| `layout` | `stack` | 行布局：`stack` 双行（用户信息在上、弹幕正文在下）/ `line` 单行 |
| `align` | `left` | 文本对齐：`left` / `center` / `right` |
| `pos` | `bottom` | 贴靠位置：`bottom` 底部堆叠 / `top` 顶部堆叠 |
| `max` | 7 | 最多同时显示的条数（1–20） |
| `ttl` | 16000 | 每条停留毫秒数（3000–120000）；`0`（或 `forever`）表示永久停留，不自动消失，仅在超过同屏条数时挤出最旧的一条 |
| `anim` | `slide` | 入场动画：`slide` 滑入 / `fade` 淡入 / `none` 无 |
| `badge` | 1 | 是否显示平台角标，`0` 关闭 |
| `platforms` | 全部 | 逗号分隔平台 id，如 `bilibili,douyin`；留空为全部 |
| `types` | `danmaku,gift,superchat` | 展示的事件类型，可加 `enter,follow,like,share` |
| `keyword` | 无 | 仅显示内容或昵称包含该关键词的事件 |
| `extras` | 全部关闭 | 扩展信息开关，逗号分隔，取值 `avatar,medal,guard,member,wealth`；如 `extras=avatar,medal,guard` |
| `aliases` | 用已保存别名 | 临时覆盖平台角标文案，形如 `bilibili=小破站,douyin=抖音`；`id=` 留空表示回退默认简称 |
| `demo` | 0 | `demo=1` 时不连服务端，循环播放演示弹幕，便于调样式 |

例：`/overlay?theme=glass&size=22&layout=stack&width=760&align=left&max=7&extras=avatar,medal,guard`

扩展信息说明：`avatar` 显示观众头像（无头像或加载失败时回退为首字母色块）；`medal` 显示粉丝团名称与等级；`guard` 显示舰长/提督/总督身份（按等级配色）；`member` 显示会员身份（如大会员、VIP）；`wealth` 显示财富等级 `LV.n`（取事件 `user.level`）。这些字段来自事件 `user` 对象，外部推流时可按需带上。

只要事件带 `user.guard`，无论扩展开关是否打开，浮层与看板都会给该行加舰长配色描边（舰长蓝 / 提督紫 / 总督金），作为醒目提示；身份徽章文字则由 `guard` 扩展开关控制。

平台别名保存在全局设置中，看板房间卡、弹幕流标签、浮层角标共用同一套映射；浮层的 `aliases` 参数只影响当前这个浏览器源。

醒目留言（SC）在浮层中与普通弹幕明显区分：始终以独立卡片展示（带「醒目留言」标签、大号金额徽标、按金额分为粉 / 橙 / 金 / 亮金四档描边与光晕，在极简与浅色主题下也保持卡片形态），并且停留时间自动比普通弹幕更长、金额越大保留越久：
`SC 停留 = min(15 分钟, max(ttl × 2, ttl + 5 秒 + 金额(元) × 0.3 秒))`。例如默认 `ttl=16` 秒时，¥30 的 SC 停留 32 秒、¥100 停留 51 秒、¥500 停留 171 秒；`ttl=0`（永久）时 SC 同样永久停留。看板消息流里的 SC 也使用粉色卡片、`SC` 标识与高亮金额。

---

## 五、平台接入说明

| 平台 | 真实连接（real） | 模拟弹幕（demo） | 外部推流（bridge） | 登录态 |
| --- | --- | --- | --- | --- |
| 哔哩哔哩 | ✅ 内置协议 | ✅ | ✅ | 扫码登录（自动保存 + 自动续期）、浏览器登录或从直播姬导入，也可手动粘贴 |
| 抖音 | ✅ 内置协议；另有 APP 旁听（实验性，直播伴侣） | ✅ | ✅ | 免登录（自动获取并更换 ttwid）；可选浏览器登录 / 从直播伴侣导入 / 粘贴 Cookie 提升握手通过率 |
| 快手 | ✅ 内置协议（匿名评论流 / 登录后 WebSocket）；另有 APP 旁听（实验性，快手直播伴侣） | ✅ | ✅ | 可选：浏览器登录 / 从快手伴侣导入（登录后走 WebSocket，多出点赞/礼物/分享） |
| 小红书 | ✅ 内置协议（游客可听，风控时需登录） | ✅ | ✅ | 可选：浏览器登录 / 粘贴 Cookie（游客被风控时推荐） |
| 微信视频号 | ✅ 实验性（浏览器旁听 live/msg） | ✅ | ✅ | 需浏览器登录「视频号助手」并正在开播 |
| 虎牙 | ✅ 内置协议 | ✅ | ✅ | 免登录 |
| 斗鱼 | ✅ 内置协议 | ✅ | ✅ | 免登录 |
| 自定义接入 | — | — | ✅ | — |

### 登录态管理（浏览器登录 / 扫码登录 / APP 导入 / 持久化 / 自动续期）

在「添加直播源」弹窗里选择平台 + 真实连接后，需要登录态才会显示登录区；顶部是账号区（已登录时显示头像、昵称与状态，可「检查登录态 / 立即续期 / 重新登录 / 退出登录」），下方仍保留「手动粘贴 Cookie」入口。

**浏览器登录（陪看式，适用于 bilibili / douyin / kuaishou / xiaohongshu / weixin）**

1. 点「浏览器登录」→ 服务端用本机 Chrome / Edge 打开该平台的**官方登录页**（独立配置目录 `data/browser-profiles/<platform>`），在浏览器窗口中扫码或账号登录即可；
2. 服务端每秒通过 DevTools 协议读取该页面的 Cookie，按平台判定登录就绪（如 B 站需有 `SESSDATA` 并通过 `nav` 校验；抖音需有 `sessionid`；快手需有 `kuaishou.server.web_st` + `userId` 并通过 `userinfo` 校验；小红书需有 `a1` + `web_session` 并通过 `user/me` 校验；视频号助手需已跳转到 `/platform` 管理页）；
3. 就绪后自动提取整串 Cookie 写入本机 `data/accounts.json`（`source: "browser"`），关闭浏览器窗口；页面提示登录成功并自动让该平台在连房间用新凭据重连；
4. 中途可点「取消登录」或关闭弹窗（会关闭浏览器并结束本次登录）；90 秒无操作自动关闭（页面提示超时）。若本机未安装 Chrome / Edge，会明确提示（也可用环境变量 `DANMAKU_BROWSER` 指定浏览器可执行文件）。

**从本机直播 APP 导入（适用于 bilibili / douyin / kuaishou）**

1. 先在本机对应 APP（哔哩哔哩直播姬 / 抖音直播伴侣 / 快手直播伴侣）里完成登录（并保持登录状态）；
2. 在登录区点「从直播姬导入 / 从直播伴侣导入 / 从快手伴侣导入」→ 服务端探测该 APP 的 DevTools 调试端口（默认依次为 9333 / 9334 / 9335），若 APP 未运行会自动带 `--remote-debugging-port=<端口>` 拉起它（导入完成后不会关闭 APP）；
3. 通过 DevTools 协议读取该 APP 的 Cookie 罐（`Network.getAllCookies`，失败时退路 `Storage.getCookies`），按域名过滤（B 站必须有 `SESSDATA`，抖音取 `douyin.com`、快手取 `kuaishou.com` 范围）后拼成 Cookie；B 站走 `nav` 校验、快手走 `userinfo` 校验，通过后写入 `data/accounts.json`（`source: "app"`），并自动让该平台在连房间用新凭据重连；
4. 从 APP 导入的登录态**不会自动续期**（由 APP 自己维护登录），失效后重新导入即可；若目标 APP 已经在运行且启动时没带调试端口，请先完全退出它再点导入；未检测到安装目录或登录态时页面会给出明确原因。

**B 站扫码登录（免开浏览器）**

1. 点「扫码登录」→ 服务端调用 B 站官方扫码接口生成二维码，页面内直接展示，用**哔哩哔哩 App** 扫码并在手机上确认；
2. 登录成功后服务端从响应头 `Set-Cookie` 自动提取 `SESSDATA / bili_jct / DedeUserID / DedeUserID__ckMd5 / sid` 等 Cookie，同时保存 `refresh_token`，写入 `data/accounts.json`（权限 0600）；
3. 后台每 6 小时检查一次（也可点「立即续期」）：先请求 `cookie/info` 判断是否需要刷新，只有返回需要刷新时才执行 `cookie/refresh`（`correspondPath` 由内置公钥 RSA-OAEP-SHA256 加密生成，`refresh_csrf` 从 `correspond` 页面解析），再用新 `bili_jct` + 旧 `refresh_token` 调用 `confirm/refresh` 作废旧凭据；网络异常时静默保留旧 Cookie。

**手动粘贴 Cookie 与通用规则**

- 手动粘贴的 Cookie 会先校验再保存：B 站走 `nav`、快手走 `userinfo`、小红书走 `user/me`（至少含 `a1` 与已登录的 `web_session`）；抖音只保存。校验通过后同样跨房间复用；手动 Cookie 没有 `refresh_token`，无法自动续期。
- 凭据仅存在本机，所有 `/api/accounts*` 接口只返回 `{loggedIn, uname, avatar, source, status, refreshable, updatedAt, checkedAt}` 等脱敏信息，不会把 Cookie 或 `refresh_token` 回传给浏览器，也不会写入日志。
- `refresh_token` 只能由一个客户端持有续期，多个工具同时刷新同一账号会互相顶掉；如同时使用其他 B 站工具，建议只在这里或其他工具其中一处开启续期。
- 账号状态：`valid` 已校验有效、`saved` 已保存（免登录校验平台）、`expired` 已失效需重新登录；「检查登录态」对快手 / 小红书 / B 站可手动触发一次校验。
- 抖音无需登录态：连接时会自动请求直播页拿 `ttwid`，每次重连都会换新；如遇握手被拒绝，可浏览器登录或粘贴浏览器访问 `live.douyin.com` 时的 Cookie。
- 视频号的登录配置目录同时被连接器复用（`data/browser-profiles/weixin`），登录一次后添加视频号真实房间即可直接旁听，无需重复登录；登录过期时房间会提示重新登录。

### 各平台内置连接器

- **B 站**：`get_info` 查房号/标题/开播状态 → `nav` 取 WBI 密钥（`wbi_img`，缓存 30 分钟）对 `getDanmuInfo` 做 WBI 签名（`wts` + `w_rid = md5(query + mixinKey)`，带 `web_location=444.8`，避免被风控 `-352`）→ 取 token 与弹幕服务器 → WebSocket `/sub` 发送 `op=7` 认证（已登录时 `uid` 取 Cookie 里的 `DedeUserID`，`buvid` 取 `buvid3`，否则会被服务器直接断开）→ 每 30 秒 `op=2` 心跳 → 解包 `op=5`（protover 2=zlib，3=brotli）→ 映射 `DANMU_MSG / SEND_GIFT / SEND_GIFT_V2 / GUARD_BUY / INTERACT_WORD / LIKE_INFO_V3_UPDATE / SUPER_CHAT_MESSAGE`。
  - `DANMU_MSG`：用户等级取 `info[4][0]`，粉丝团取 `info[3]`，大航海身份取 `info[7]`（B 站 `guard_level`：3 舰长 / 2 提督 / 1 总督，统一映射为内部 1/2/3）；
  - 头像：弹幕包不含头像，连接器用匿名请求 `https://api.bilibili.com/x/web-interface/card?mid=<uid>`（不带登录 Cookie，避免触发 412 风控）按 uid 查询 `data.card.face`，并发 6、结果缓存（上限 1500，失败 uid 冷却 10 分钟，遇到 `-799/-412/HTTP 412/429` 全局退避 30 秒）；事件按到达顺序排队发出，未命中缓存的弹幕最多等待 1.5 秒，避免异步补头像打乱弹幕顺序；浮层渲染头像时设置 `referrerpolicy="no-referrer"`，避免 `hdslb.com` CDN 因本地页面 Referer 返回 403 导致头像不显示；
  - 礼物：平台已逐步把礼物改为 `SEND_GIFT_V2`（`data.pb` 为 base64 protobuf），连接器内置极简 protobuf 读取器解析发送者/头像/大航海/粉丝团与礼物条目（支持一条消息多个礼物、`num`、`price`、`total_coin`、`coin_type`、`timestamp`、`icon`），并保留旧版 JSON `SEND_GIFT` 兼容；
  - 礼物连击：`SEND_GIFT_V2` 礼物条目还解析字段 `11`（累计连击数 `combo_num`）、`12`（`batch_combo_id`）与 `14`（连击累计金瓜子 `combo_total_coin`）。连击时同一条礼物会反复推送同一个 `batch_combo_id`，数量按 `combo_total_coin / 单次单价` 换算（如累计 300 金瓜子、单价 100 → `×3`）并携带 `gift.comboId`；Hub 把同一批次的多次推送合并到第一条事件上原地递增，重复的累计值直接忽略，看板与浮层的礼物行随之更新为 `×N` 与最新金额，避免逐条刷屏或被去重丢掉连击；
  - `SUPER_CHAT_MESSAGE` 同时带上 `user_info.face` 头像与 `guard_level`/`medal_info` 身份信息。
- **抖音**：`live.douyin.com/<房间号>` 页面取真实 `roomId`、`ttwid`、开播状态 → 本地生成 `X-Bogus` 签名（13 段 k=v 取 md5 → 自定义字符表 + RC4）→ 连接 `webcast/im/push/v2` WebSocket（gzip + protobuf `PushFrame`）→ 每 10 秒 `hb` 心跳、按 `logId` 回 `ack` → 解析 `WebcastChatMessage / GiftMessage / MemberMessage / LikeMessage / SocialMessage / RoomUserSeqMessage`，礼物价格按 1 抖币 = 0.1 元换算；用户信息按真实协议字段取值——**财富等级**取 `User.PayGrade`（字段 23）的 `level`（字段 6），缺失时退回荣誉等级徽章 `BadgeImageList`（字段 21 → 8 → 3）或旧版 `User.Level`（字段 6）；**粉丝团**取 `User.FansClub`（字段 24）的 `data.level`（字段 2），并兼容 `preferData`（`data` 与 `preferData` 中取等级最高的一条）。实测新版本 `FansClubData` 常不再下发 `clubName`（只带 `level / status / badge / anchorId`），此时粉丝团显示为「粉丝团 + 等级」，旧结构带 `clubName` 时仍显示原名称。
- **虎牙**：`mp.huya.com` 取主播 `uid` 与开播状态 → 连接 `wsapi.huya.com`（Tars 编码的 `baseinfo`）→ 命令 16 订阅 `live:<uid>` / `chat:<uid>` → 解析命令 7（单条）与命令 22（分组批量）推送，`uri`：1400 弹幕、8006 人气、6501 礼物（金豆，1 元 = 1000 金豆）、6111 进房 → 每 30 秒命令 33 心跳。Tars 编解码由项目内 `tars.js` 自实现。
- **斗鱼**：`open.douyucdn.cn` 取标题/开播状态/人气 → 连接 `wss://danmuproxy.douyu.com:8506`（689 类型 STT 包，`loginreq` + `joingroup gid=-9999`）→ 每 45 秒 `mrkl` 心跳 → 拆分粘包并解析 STT（`@S` → `/`、`@A` → `@`）→ `chatmsg / uenter / dgb / rss / oni`（人气支持「1.4万」换算），弹幕用户带等级、粉丝牌与头像。
- **小红书**：解析直播间 ID（`xiaohongshu.com/livestream/<数字>` 或纯数字）→ 有登录 Cookie 时用 `a1 + web_session`，否则申请游客会话（本地生成 `a1 / webId`，`POST login/activate` 换 `web_session`，`GET celestial/lt` 带头 `c_device_id` 换弹幕令牌 `a_lt`）→ 所有 edith 请求带本地实现的 `x-s`（`XYS_` + 自定义 base64，含 a1、时间戳、md5 摘要与 CRC 校验）与 `x-s-common` 指纹头 → 连接 `wss://apppush-rws.xiaohongshu.com/rwp`，依次发送 auth / register / join 帧（每步等待 `code=0` 回执）→ 每 8 秒链路 ping、每 30 秒直播心跳 → 解 `t=4` 推送帧（base64 → JSON `roomMsg` → `customData`）映射弹幕 / 进场 / 点赞（含连击数）/ 礼物（薯币按 1 薯币 ≈ 0.1 元）/ 关注 / 分享。若激活接口返回风控（`code=-1` 或「当前网络存在风险」），错误提示会明确建议更换网络或在浏览器登录后使用登录态重试。
- **快手**：请求 `live.kuaishou.com/u/<快手号>` 页面，从内嵌 `window.__INITIAL_STATE__`（含 `undefined`，沙箱求值）取 `liveStreamId`、主播昵称/头像、开播状态与在线人数；未开播/不存在会直接报错。已登录（或页面状态自带 token）时调用 `websocketinfo` 换 token 并连接弹幕 WebSocket：`CSWebEnterRoom` 进房、每 20 秒 `CSWebHeartbeat` 心跳，解析 `SCWebFeedPush`（gzip 或明文 protobuf：弹幕、点赞、礼物、分享、系统公告、在线人数）。匿名或取不到 token 时自动降级为**移动端实时评论流轮询**（`livev.m.chenzhongtech.com/wap/live/feed`，响应需二次 JSON 解析），匿名即可收到真实弹幕与在线人数。
- **微信视频号（实验性）**：视频号没有可直接连接的公开弹幕通道，弹幕来自「视频号助手」直播管理页自身的轮询接口 `mmfinderassistant-bin/live/msg`。连接器复用登录时保存的 `data/browser-profiles/weixin` 配置目录启动**无头** Chrome / Edge 打开 `channels.weixin.qq.com/platform/live/liveBuild`，通过 DevTools 协议旁听该接口的 JSON 响应（`msgList`：评论 / 进场；`appMsgList`：礼物 / 连击礼物 / 点赞，礼物按 10 微信豆 = 1 元换算）并转成标准事件，同时更新在线人数。未登录（被重定向到登录页）会明确提示先扫码登录；已登录但未开播时提示确认正在开播。
- **APP 旁听（实验性，抖音 / 快手，模式 `app`）**：不依赖公开弹幕协议，直接旁听本机直播伴侣自己的弹幕通道——先探测 DevTools 调试端口（抖音直播伴侣默认 9334、快手直播伴侣默认 9335；可用房间 `options.appPort` 或环境变量 `DANMAKU_APP_PORT` 覆盖），端口不存在时自动以 `--remote-debugging-port=<端口> --remote-allow-origins=*` 拉起 APP（可用 `options.appExe` 或环境变量 `DANMAKU_DOUYIN_APP_EXE` / `DANMAKU_KUAISHOU_APP_EXE` 指定可执行文件；`options.autoLaunch: false` 表示只探测不拉起）；随后用 CDP 连接它的每个页面 target，`Network.enable` 后监听 `Network.webSocketFrameReceived` 的二进制帧（base64 → Buffer），复用抖音 `PushFrame`（gzip + protobuf）与快手 `SCWebFeedPush` 解码器还原弹幕 / 礼物 / 点赞 / 进场 / 在线人数；房间号可填任意标识（旁听的是 APP 当前所在直播间）；15 秒内未收到可解析帧会提示确认 APP 已登录并进入直播间。哔哩哔哩直播姬的弹幕由原生进程（`bililive.dll`）直接接收，不走页面 WebSocket，无法用此方式旁听，选用 `app` 模式会直接提示改用「从直播姬导入」登录态 + `real` 真实连接。
- 公共约定：B 站 / 抖音 / 虎牙 / 斗鱼房间号必须为纯数字，小红书填直播间 ID 或直播链接，快手填快手号或直播间链接，视频号与 APP 旁听模式填任意标识（用于区分房间，实际采集当前登录账号 / APP 当前所在的直播间）；主播未开播、房间不存在、格式错误会以明确原因停在异常状态（不盲目重连）；网络类错误按指数退避最多重连 4 次；单条消息解析异常不影响整条连接。

**外部推流（bridge）**：如果某个平台协议变动或你想接入第三方采集器 / 浏览器插件 / 开放平台，都可以走独立于内置连接器的外部推流：先在界面添加一个 `bridge` 房间（房间标识自定义，可选填推流令牌 `token` 存在房间 `options.token`），再由采集器推送：

```bash
curl -X POST http://127.0.0.1:8787/api/ingest \
  -H "Content-Type: application/json" \
  -d '{
    "platform": "douyin",
    "roomId": "live-666",
    "events": [
      { "type": "danmaku", "user": { "name": "观众A", "level": 12 }, "content": "主播好！" },
      { "type": "gift", "user": { "name": "观众B" }, "gift": { "name": "小心心", "count": 3, "unit": 0.1 } }
    ]
  }'
```

- 单次最多 200 条；返回 `{ accepted, skipped, room }`，`skipped` 为格式无效、命中 2.5 秒去重窗口或连击批次里重复累计值的事件；连击合并更新（带 `gift.comboId` 且数量递增）同样计入 `accepted`。
- 未提前建房时可传 `"autoCreate": true`（仅当未配置全局推流令牌时生效）；`"label"` 可同时指定备注名。
- 新增内置真实平台时，在 `src/core/platforms.js` 登记 `modes` 并在 `src/connectors/index.js` 的 `REAL_CONNECTORS` 里注册一个 `BaseConnector` 子类即可，其余链路（登录态、重连、统计、前端）自动生效。

---

## 六、统一事件模型

```json
{
  "id": "douyin-1024",
  "platform": "douyin",
  "roomId": "live-666",
  "roomKey": "douyin:live-666",
  "roomLabel": "带货专场",
  "type": "gift",
  "user": {
    "id": "u1", "name": "观众B", "avatar": "https://.../face.jpg", "level": 12,
    "medal": { "name": "粉丝团", "level": 6 },
    "guard": { "level": 1, "name": "舰长" },
    "member": "大会员"
  },
  "content": "送出 小心心 ×3",
  "gift": { "name": "小心心", "count": 3, "unit": 0.1, "value": 0.3 },
  "count": 3,
  "ts": 1767276000000
}
```

- `type`：`danmaku` 弹幕、`gift` 礼物、`superchat` 醒目留言、`like` 点赞、`enter` 进场、`follow` 关注、`share` 分享、`system` 系统提示（仅实时广播，不计入统计与回放）。
- 礼物 `unit` 为单价（元），`value = round2(unit × count)`，统计中的礼物价值均以元为单位并保留两位小数。
- 弹幕内容最长 300 字，昵称最长 40 字；事件由服务端统一打上 `id`、`ts`。
- `user` 扩展字段（全部可选，供浮层按开关展示）：`avatar` 头像地址（仅接受 `http(s)` 或常见位图/SVG 的 `data:` URI，其余丢弃）、`level` 财富等级、`medal` 粉丝团、`guard` 舰长/提督/总督（支持 `1/2/3`、名称或 `{level,name}`）、`member` 会员标识（`true` → 会员，或字符串）。

### 推流请求字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `platform` | string | 平台 id（`bilibili/douyin/kuaishou/weixin/huya/douyu/xiaohongshu/bridge`） |
| `roomId` | string | 房间标识，需与已有 bridge 房间一致 |
| `events[]` | array | 事件对象：`type`、`user{name, id?, avatar?, level?, medal?, guard?, member?}`、`content?`、`gift{name,count,unit}`、`count?`、`ts?` |
| `token?` | string | 房间令牌或全局 `ingestToken`（在 `data/config.json` 中配置） |
| `autoCreate?` / `label?` | bool / string | 未建房时自动创建 bridge 房间及备注名 |

---

## 七、HTTP & WebSocket 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 |
| GET | `/api/state` | 快照：房间、最近 160 条事件、完整统计、平台与接入方式、脱敏登录态，以及发送能力表 `sendCapabilities` 与内容上限 `sendLimit`（200） |
| GET | `/api/events?limit=200` | 最近事件与统计 |
| GET | `/api/platforms` | 平台与模式列表，每个平台附带 `send` 字段（是否支持发送、字数上限、限制说明 / 不支持原因） |
| GET | `/api/settings` | 全局设置：浮层配置、平台别名，以及主题/类型/扩展项的可选项元数据 |
| PUT · PATCH | `/api/settings` | 更新全局设置，可只传部分字段（如 `{overlay:{theme:"neon"}}` 或 `{platformAliases:{douyin:"抖音直播"}}`），保存后通过 WS 广播 `settings` |
| GET | `/api/accounts` | 各平台登录态（脱敏视图）与各平台浏览器登录状态 `browserLogin` |
| POST | `/api/accounts/bilibili/qrcode` | 生成 B 站扫码登录二维码 `{key, url}`（前端把 `url` 渲染成二维码） |
| GET | `/api/accounts/bilibili/qrcode?key=...` | 轮询扫码状态：`waiting / scanned / expired / success / error`，成功后自动保存登录态 |
| POST | `/api/accounts/:platform/browser-login` | 启动浏览器陪看式登录（打开原平台登录页），返回 `{state}`；不支持平台 400、未找到浏览器 400 |
| GET | `/api/accounts/:platform/browser-login` | 查询登录状态 `{state:{status,message}, account}`；`status`：`idle / waiting / success / error / cancelled` |
| DELETE | `/api/accounts/:platform/browser-login` | 取消本次浏览器登录并关闭浏览器窗口 |
| POST | `/api/accounts/:platform/app-import` | 从本机直播 APP 的调试端口导入登录态（bilibili 直播姬 / douyin 直播伴侣 / kuaishou 快手伴侣），返回 `{account, app:{name, launched}}`；不支持平台 400、未找到 APP 400、未登录 400、端口超时 504 |
| POST | `/api/accounts/:platform/cookie` | 手动保存 Cookie `{cookie}`；B 站走 `nav`、快手走 `userinfo`、小红书走 `user/me` 校验，抖音只保存 |
| POST | `/api/accounts/:platform/refresh` | 立即检查并续期（B 站续期；快手 / 小红书校验）；返回 `{account, result}` |
| DELETE | `/api/accounts/:platform` | 清除该平台登录态（退出登录） |
| POST | `/api/rooms` | 添加房间 `{platform, roomId, label?, mode, options?}` 并自动连接；真实模式下传入的 `options.cookie` 会转存登录态仓库，不落房间配置；`app` 模式支持 `options.appPort`（1024–65535）/ `appExe` / `autoLaunch: false` |
| POST | `/api/rooms/:key/connect` · `/disconnect` | 连接 / 断开，`:key` 形如 `bilibili:9001001`（需 URL 编码） |
| PATCH | `/api/rooms/:key` | 修改备注名 |
| DELETE | `/api/rooms/:key` | 移除房间 |
| POST | `/api/ingest` | 外部推流写入（见上节） |
| POST | `/api/send` | 跨平台发送弹幕：`{text, targets:["bilibili:10001","douyin:dy-888"]}`，或 `{text, all:true}`（所有可发送房间）；`text` 清洗后为空 400、目标为空 400、超过 50 个目标 400；其余情况一律 200 并逐个返回结果（见下） |
| POST | `/api/events/clear` | 清空服务端事件缓冲 |
| WS | `/ws` | 实时通道：`snapshot / event / room / roomRemoved / stats / settings / accounts / cleared`；支持 `{type:"ping"}` |

房间状态：`idle` 未连接、`connecting` 连接中、`live` 已连接、`reconnecting` 重连中、`error` 异常。

`POST /api/send` 返回示例（一条内容同时发到本地模拟房与一个真实平台）：

```json
{
  "ok": false,
  "text": "感谢关注，今晚 8 点抽奖～",
  "total": 2,
  "sent": 1,
  "failed": 1,
  "results": [
    { "key": "bilibili:10001", "platform": "bilibili", "roomId": "10001", "label": "测试B站房", "ok": true, "local": true, "message": "已回显到聚合台（本地房间，不会发送到外部平台）" },
    { "key": "bilibili:1846968", "platform": "bilibili", "roomId": "1846968", "label": "B站真实房", "ok": false, "code": "NO_LOGIN", "message": "B 站未登录或登录态不完整（缺少 SESSDATA / bili_jct），请先在账号页扫码登录或从直播姬导入" }
  ]
}
```

失败码 `code`：`NOT_FOUND`（房间不存在）、`UNSUPPORTED`（平台/APP 旁听房间不支持发送）、`DROPPED`（本地回显被 2.5 秒同内容去重忽略）、`NO_LOGIN`（未登录或登录态过期）、`TOO_LONG`（超过该平台字数上限，如 B 站 20 字）、`BAD_ROOM`（房间号格式不符）、`NOT_LIVE`（直播间未开播）、`RISK`（平台风控验证）、`PLATFORM`（平台业务拒绝，`message` 为可读原因，B 站附带 `platformCode`）、`NETWORK` / `TIMEOUT` / `HTTP`（网络、超时或响应异常）。房间发送优先使用该房间自己保存的 Cookie（`options.cookie`，创建房间时传入的真实模式 Cookie 会转存到登录态仓库复用），否则使用账号区该平台的登录态。

---

## 八、测试

`npm test` 共 46 项，全部通过：

- 单元：
  - B 站协议包明文编解码、zlib/brotli 压缩多包粘连解码、6 类 B 站命令映射、WBI 签名（mixin key / 参数排序与过滤 / `w_rid` 计算）；
  - B 站大航海身份识别（`info[7]` 3/2/1 → 舰长/提督/总督、对象形式 `guard_level`、用户等级与 `SEND_GIFT` / SC / `GUARD_BUY` 身份）、弹幕头像补全（匿名名片接口、顺序发出、命中缓存不重复请求、失败冷却与限流退避）；
  - B 站 `SEND_GIFT_V2`：protobuf 字段解析（多送礼条目、数量、单价/实付总额、金币类型、礼物图标、发送者头像/大航海/粉丝团、连击字段 11/12/14）与事件映射；
  - B 站礼物连击：按累计连击金额换算数量（`num=1` / `combo_total_coin=300` / 单价 100 → `×3`）并保留 `gift.comboId`；
  - 事件模型字段收敛（含头像/舰长/会员等扩展字段）与金额计算、Store 去重/统计/礼物榜/热词/自适应分钟窗口、浮层配置（含 `layout` 双行/单行、240–1600 宽度夹取与 `ttl=0` 永久停留）与平台别名归一化；
  - 平台注册表与连接器工厂（B 站 / 抖音 / 虎牙 / 斗鱼 / 小红书 / 快手 / 视频号 共 7 个平台支持 real，登录提示齐全；`app` 模式仅对抖音 / 快手开放，B 站选 `app` 会提示改用「从直播姬导入」+ 真实连接）；
  - 虎牙协议：baseinfo Tars 编码、订阅/心跳帧、命令 17 回执、命令 7 推送、弹幕/礼物/进房/人气解析（含金豆换算）；
  - 抖音协议：X-Bogus 稳定输出与字符表、64 位 `logId` 的 BigInt varint 不截断、心跳/ack 帧、页面解析（忽略导航 title / `$undefined`）、用户/粉丝团/礼物消息（财富等级取 `PayGrade(23).level(6)`、粉丝团取 `FansClub(24).data.level` 且无 `clubName` 时以「粉丝团」兜底、荣誉等级/旧版 Level 兜底、`preferData` 取最高等级）、gzip + PushFrame 拆帧；
  - 斗鱼协议：STT 封包、粘包拆分、字段解析与 `@S/@A` 转义、人数「万」换算；
  - B 站登录态：Set-Cookie 解析（SESSDATA 含逗号不截断）、`data.url` 兜底、`correspondPath` 256 位 hex、扫码状态机、完整续期链路（`cookie/info → correspond → cookie/refresh → confirm/refresh`，校验新 `bili_jct` 与旧 `refresh_token` 的使用）；
  - AccountStore：持久化到 `data/accounts.json`、脱敏视图不含凭据、重新加载恢复、无效手动 Cookie 拒绝、有效 Cookie 补全资料、失效标记 expired、可选平台只存不校验、清除；浏览器登录保存（`source: "browser"`、缺资料沿用旧昵称头像）与快手 / 小红书登录态校验分支；
  - 小红书签名：`a1` 长度与时间戳前缀、`webId = md5(a1)`、签名原文拼接（GET 参数排序且保留逗号 / POST 拼 body）、`x-s` 解码结构（`xhs-pc-web`、`mns0301_` 前缀）、`x-s-common` 含 a1 与 b1 指纹、缺失 a1 报错；
  - 小红书会话：游客激活（`login/activate` → `web_session` → `celestial/lt`、半寿期缓存、`code=-1` 透传）、Cookie 会话缺 `web_session` 报错、令牌未登录 `needsLogin`、`user/me` 资料解析；
  - 小红书连接器：房间号/链接解析、auth/register/join/heartbeat/ping 帧结构、ack 解析、`customData` 各类事件映射（弹幕/进场/点赞/礼物/关注/分享/忽略心跳）、`t=4` 推送帧解析；
  - 快手连接器：快手号/链接解析、内含 `undefined` 的 `__INITIAL_STATE__` 沙箱求值与房间信息提取、人数文本换算、双层 JSON 评论流解析与评论映射、protobuf 进房/心跳往返、`SCWebFeedPush` 各字段解析；
  - 视频号连接器：`live/msg` 响应解析（弹幕 / 进场 / 普通礼物 / 连击礼物 / 点赞，微信豆换算与默认礼物名）；
  - BrowserLoginManager（注入假浏览器与假 CDP 客户端）：打开原平台登录页、Cookie 未就绪保持等待、就绪后提取 Cookie 回调并关闭浏览器、取消、超时、不支持平台与无浏览器报错；
  - APP 桥接（`app-bridge.js`）：DevTools 探测与目标解析（过滤 Service Worker / 无调试地址）、`buildCookieHeader` 域名过滤与同名去重、安装路径候选（环境变量优先、`Program Files` / `Program Files (x86)`、版本子目录）与 `findAppExe`、`ensureAppDebugPort` 三种路径（端口已开 / 自动拉起 / 超时报错）、`AppSession` 的 `Network.enable` 与 base64 二进制帧 / utf8 帧派发、`extractAppCookies` 成功与「未登录」错误；
  - APP 旁听帧解码：抖音 gzip `PushFrame`（弹幕 / 礼物）与快手 `SCWebFeedPush` 复用现有解码器并映射为统一事件；
  - AccountStore：从 APP 导入登录态（`source: "app"`）持久化、脱敏视图与重新加载恢复；
  - 跨平台发送：文本清洗（换行/制表转空格、压缩空白、按码点截断 200 字不切坏 emoji）、Cookie 解析、平台发送能力表覆盖全部平台且不支持项均带原因；B 站发送表单构造、短号换真实房号、错误码映射（`-352` 风控等）与 mock 发送（成功 / 未登录 / 超 20 字 / 非数字房号 / 平台拒绝 / 网络异常）；斗鱼 STT 转义与还原、登录包字段与 `vk = md5(rt+salt+devid)` 签名、进房包、弹幕包（反斜杠转全角、`@`/`/` 转义）及未登录 / 房号校验；快手 `SendLiveComment` 返回映射（成功 / 401 / 109 未登录 / 400002 风控 / `errors[]` / 空结果 / 非 JSON）与 mock 发送流程（直播间页取 `liveStreamId`、`kww` 头、未开播 `NOT_LIVE`、页面 404）。
- 端到端（临时端口 + 临时数据目录）：
  - 健康检查与初始快照；
  - WebSocket 握手、快照、`room/event/stats` 增量推送；
  - 模拟房间自动进入 `live` 并持续产出事件；
  - bridge 房间创建、批量推流、重复事件跳过、404/409/400 校验；
  - 礼物连击合并：同一 `comboId` 依次递增 1→2→3 只保留一条事件，重复累计值忽略，礼物金额按最终连击数统计，WS 广播 `update: true` 的递增数量并沿用同一事件 id；
  - 跨平台发送弹幕：快照与 `/api/platforms` 携带发送能力；空内容 / 空目标 / 超过 50 个目标返回 400；一条内容同时发到 `demo` 与 `bridge` 两个本地房间，逐目标结果标记 `local`，WS 实时广播与 `/api/events` 均能查到两条同内容事件（作者「聚合台」）；2.5 秒内重复发送返回 `DROPPED`；不存在的房间返回 `NOT_FOUND`；APP 旁听房间返回 `UNSUPPORTED` 并说明原因；`all: true` 只选中可发送房间；
  - 断开后停止产出、重连恢复、移除房间写回配置；
  - 全局设置：浮层样式与扩展项持久化、别名归一化、快照携带、WS 广播；
  - B 站真实连接错误路径（非数字房间号、不存在房间/风控提示）、平台不支持的模式校验；
  - 登录态接口：保存可选 Cookie、脱敏返回、写盘、不支持的平台/空 Cookie 校验、浏览器登录状态查询/取消/不支持平台、`app-import` 对不支持平台返回 400、清除；
  - APP 旁听端到端：启动无头 Chrome 打开本地页面，页面用 `new WebSocket` 连到测试 WS 服务，服务端每 180ms 推送 gzip 二进制 `PushFrame`，`AppConnector`（`appPort` 指向浏览器调试端口、`autoLaunch: false`）经真实 CDP 旁听并还原出弹幕；
  - APP 旁听房间：`POST /api/rooms`（`mode: "app"`）创建成功，调试端口缺失时房间停在 `error` 并给出「直播伴侣 / 调试端口」提示；
  - 参数校验、静态资源 MIME、路径穿越防护、未知接口 404 JSON。

---

## 九、界面截图

| 主看板（平台别名已生效） |
| --- |
| ![主看板](docs/screenshots/dashboard-alias.png) |

| 浮层样式面板（模板 / 滑块 / 单行双行布局 / 类型与平台 / 别名 / 实时预览） | 扩展信息全开 + 双行布局（头像 · 粉丝团 · 舰长 · 会员 · 财富等级，舰长蓝框 / 提督紫框 / 总督金框） |
| --- | --- |
| ![浮层样式](docs/screenshots/style-editor.png) | ![扩展信息](docs/screenshots/style-extras.png) |

| OBS 浮层（扩展信息实况，示意底色，实际透明） | 浅色主题浮层 |
| --- | --- |
| ![浮层扩展信息](docs/screenshots/overlay-extras.png) | ![浅色浮层](docs/screenshots/overlay-light.png) |

| 醒目留言（SC）独立卡片，与普通弹幕 / 礼物区分 | 礼物连击合并：同一批次原地递增为 ×5 |
| --- | --- |
| ![醒目留言样式](docs/screenshots/overlay-sc.png) | ![礼物连击](docs/screenshots/overlay-combo.png) |

| 添加直播源 | 外部推流提示 |
| --- | --- |
| ![添加直播源](docs/screenshots/modal.png) | ![外部推流提示](docs/screenshots/modal-bridge.png) |

| 跨平台发送弹幕（一条内容勾选多个房间，标注在线 / 本地回显 / 需登录 / 暂不支持） | 发送结果逐房间回执（成功 2、失败 2，失败给出具体原因） |
| --- | --- |
| ![跨平台发送](docs/screenshots/send-modal.png) | ![发送结果](docs/screenshots/send-results.png) |

| B 站扫码登录（自动保存登录态并定时续期） | 多平台登录区（扫码登录 / 浏览器登录 / 从直播姬导入 / 手动 Cookie） |
| --- | --- |
| ![扫码登录](docs/screenshots/login-qr.png) | ![B 站登录区](docs/screenshots/login-bilibili.png) |

| 快手真实连接登录区（匿名可听，登录后可听评论流外更多事件） | 视频号真实连接登录区（视频号助手登录后旁听） |
| --- | --- |
| ![快手登录区](docs/screenshots/login-kuaishou.png) | ![视频号登录区](docs/screenshots/login-weixin.png) |

| APP 旁听 · 抖音（自动探测直播伴侣 9334 端口） | APP 旁听 · 快手（自动探测快手直播伴侣 9335 端口） |
| --- | --- |
| ![抖音 APP 旁听](docs/screenshots/app-douyin.png) | ![快手 APP 旁听](docs/screenshots/app-kuaishou.png) |

| 礼物筛选视图 | OBS 浮层（示意底色，实际透明） |
| --- | --- |
| ![礼物筛选](docs/screenshots/gift-filter.png) | ![OBS 浮层](docs/screenshots/overlay.png) |

---

## 十、已知边界与扩展方向

- 真实连接协议（抖音 X-Bogus、虎牙 Tars、斗鱼 STT、快手 protobuf、小红书 RWP 与 edith 签名、B 站弹幕与 Cookie 续期）均来自对各平台 Web 端公开行为的逆向整理，非官方开放接口，平台随时可能调整；如遇握手被拒或字段变化，请优先使用 `bridge` 外部推流。
- **小红书风控**：游客会话激活（`login/activate`）与令牌接口带 IP / 环境风控，部分网络会直接返回 `code=-1` 或跳转「当前网络存在风险（300012）」；此时连接器会提示更换网络，或在弹窗中「浏览器登录」小红书后带着登录态 Cookie 重连。游客/登录态令牌均按半寿期缓存并自动重取。
- **快手通道差异**：匿名只能走移动端评论流（弹幕 + 在线人数，约 3 秒一轮），点赞 / 礼物 / 分享需要在弹窗中登录快手（登录态下走 WebSocket 通道，`websocketinfo` 换取 token）；匿名通道下礼物名称只能显示为 `快手礼物#<id>`。
- **跨平台发送弹幕的边界**：真实发送只接入了 **B 站 / 斗鱼 / 快手**，且都依赖已登录的网页账号（Cookie 过期或触发风控时会返回 `NO_LOGIN` / `RISK` / `PLATFORM` 并给出原因）；B 站单条上限 20 字、斗鱼 / 快手 40 字，发送频率受平台限制（`10030` / `10031` 等限流码会原样提示），直播未开播、被禁言或需要验证码时会失败。**抖音、虎牙、小红书、视频号** 网页端发送受设备指纹（`a_bogus`、`__NS_hxfalcon`）、登录态 RPC 或根本没有网页发送接口限制，本工具明确标记不支持、不做假成功。**B 站的发送接口已用真实登录态实测通过**（对未开播房间也返回 `code: 0`）；**斗鱼（wsproxy 网关 + vk 签名）与快手（网页 GraphQL `SendLiveComment`）的发送实现来自对公开协议资料的整理，尚未用真实账号抓包实测**，若平台调整协议或拦截，请在对应直播间手动发送，或改用 `bridge` + 平台官方工具；`demo` / `bridge` 房间的「本地回显」只进聚合台，不会发到任何外部平台。发送入口没有鉴权，默认仅监听 `127.0.0.1`，不要直接暴露到公网。
- **视频号（实验性）**：依赖本机 Chrome / Edge 与「视频号助手」登录态，只能在账号正在开播时采集，且采集的是账号维度的直播消息（房间号仅用于区分）；建议专用小号并保持登录。弹幕延迟取决于管理页自身轮询频率。无浏览器环境会直接报错提示。
- **APP 旁听 / 从 APP 导入（实验性）**：直播伴侣类 APP 没有官方本地弹幕接口，本工具走的是「Chromium / Electron 调试端口 + CDP」旁听思路——只监听 `127.0.0.1` 上的调试端口、不修改任何 APP 文件、不关闭 APP；副作用是连接时该 APP 会以带 `--remote-debugging-port` 参数启动（若它已在运行且没带调试端口，需先完全退出，或在 APP 启动参数里自带该参数）。直播伴侣是单实例应用，若你不想让本工具拉起它，可自行带调试参数启动后把房间 `options.autoLaunch` 设为 `false`。各平台安装路径 / 可执行文件名（如抖音 `StreamingTool.exe` / `webcast_mate.exe`）为常见候选，找不到时请用 `options.appExe` 或环境变量 `DANMAKU_DOUYIN_APP_EXE` / `DANMAKU_KUAISHOU_APP_EXE` 显式指定；抖音直播伴侣 / 快手直播伴侣的真实 APP 旁听需在本机安装后实测（本仓库已用无头 Chrome 端到端验证过完整 CDP 二进制帧旁听链路）。哔哩哔哩直播姬的弹幕由原生进程直接接收、日志中也没有弹幕正文，**无法旁听**，仅支持「从直播姬导入」登录态后走 `real` 真实连接；从 APP 导入的登录态（`source: "app"`）不会自动续期，失效后重新导入。
- **浏览器登录**：会真实启动一个本机 Chrome / Edge 窗口（独立配置目录 `data/browser-profiles/<platform>`，保留在该目录的登录态请按账号凭据同等对待，已在 `.gitignore` 中随 `data/` 排除）。取消登录或关闭弹窗会关闭该窗口；若你手动关闭了窗口，登录会在下一次轮询时以「登录窗口已关闭」结束。B 站浏览器登录不会拿到 `refresh_token`（仅扫码登录支持自动续期）。
- B 站 `SEND_GIFT_V2` 的 `total_coin`/`price` 按旧版口径换算为人民币（1000 金瓜子 = 1 元，如粉丝团灯牌 100 → ¥0.1），盲盒按盲盒本体价格计；银瓜子礼物与旧版 `SEND_GIFT` 保持同一换算口径，未单独区分免费银瓜子。
- 斗鱼礼物（`dgb` 消息）不含单价，礼物价值记为 0；抖音、虎牙、小红书、视频号礼物单价按公开换算（1 抖币 = 0.1 元、1000 金豆 = 1 元、1 薯币 ≈ 0.1 元、10 微信豆 = 1 元）估算，可能与实际活动价存在偏差。
- B 站真实连接受 `-352` 风控影响：连接器已内置 WBI 签名（`getDanmuInfo` 带 `w_rid/wts`）并用登录 Cookie 的 `DedeUserID` 作为 WebSocket 认证 `uid`，登录后即可正常连接；仍建议使用扫码登录 / 浏览器登录 / 从直播姬导入的完整登录态（至少含 `buvid3`）。手动粘贴的 Cookie 无法自动续期。`refresh_token` 同一账号只应在一个客户端续期，避免多客户端互踢。
- 登录态（Cookie / `refresh_token`）与浏览器配置目录仅保存在本机 `data/accounts.json`（权限 0600）与 `data/browser-profiles/`，等同账号凭据：请勿提交到版本库（已在 `.gitignore` 中排除）、不要使用主账号、不要把本服务直接暴露到公网。
- 事件与统计为内存态（环形缓冲 4000 条），重启后清空；房间配置与登录态持久化。需要落库可在 `Hub.handleConnectorEvent` 后追加写入。
- 单进程单看板，无鉴权；默认仅监听 `127.0.0.1`，如需局域网访问请自行加反向代理与访问控制，并通过房间 `options.token` 或 `ingestToken` 保护推流入口。
- 后续可扩展：直播伴侣原生弹幕通道的直连协议（摆脱调试端口）、更多 APP 旁听预设（如 OBS / 其他直播工具）、快手扫码登录（`id.kuaishou.com` 的 QR 接口需 sig4/hxfalcon 签名，目前统一走浏览器陪看式登录）、视频号不再依赖浏览器的纯协议采集、音效/语音播报、敏感词过滤与禁言联动、抽奖/礼物统计组件、SQLite 落库与历史回放。
