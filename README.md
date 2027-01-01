# 弹幕聚合台 · Danmaku Hub

> 同时接入多个直播平台的直播间，把弹幕、礼物、醒目留言、进场、关注、点赞、分享等事件统一成一套模型，实时聚合成一条弹幕流展示，并可输出透明的 OBS 浮层。

本项目的设计参考了市面主流直播助手类桌面软件的通用形态与能力划分。实现完全原创，零第三方依赖，只需 Node.js ≥ 20，不包含任何第三方代码、资源或接口凭据。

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
- **OBS 透明浮层**：`/overlay` 页面透明背景，内置 5 套主题模板（玻璃 / 霓虹 / 气泡 / 极简 / 浅色），字号、背景透明度、圆角、行宽、对齐、位置、条数、停留时长、动画、平台角标均可调，可直接添加为 OBS 浏览器源。
- **所见即所得的浮层样式面板**：看板内点「浮层样式」即可选模板、拖滑块、勾选展示类型/平台、开关扩展信息，右侧 iframe 实时预览（按 OBS 画布比例缩小），一键复制 OBS 地址，保存后已打开的浮层即时生效。
- **扩展信息按需展示**：头像、粉丝团（含等级）、舰长/提督/总督、会员、财富等级 5 项可独立开关，默认全部关闭，浮层保持清爽。
- **平台别名**：每个平台可自定义展示名（如 `bilibili` → 小破站、`douyin` → 抖音直播），看板房间卡、弹幕流、浮层角标统一生效；浮层也可用 URL 参数临时覆盖，便于同一台 OBS 放多套风格。
- **接入方式灵活**：
  - `demo` 模拟弹幕：本地生成拟真事件（分平台话术、昵称、礼物目录、大额打赏用户），开箱即用；
  - `real` 真实连接：内置 B 站、抖音、虎牙、斗鱼四个平台的真实弹幕协议实现（从零自实现协议编解码，零第三方依赖）：
    - B 站：弹幕二进制协议（token 认证、brotli/zlib 解包、心跳、命令映射、断线重连）；
    - 抖音：页面取房号与 ttwid、本地 X-Bogus 签名、gzip + protobuf PushFrame、心跳与 ack；
    - 虎牙：Tars 协议订阅 `live:/chat:` 分组、命令 7/22 推送解析、人气与礼物（金豆换算）；
    - 斗鱼：STT 文本协议（689 包、loginreq/joingroup、45s 心跳、粘包拆分与 STT 转义）；
  - `bridge` 外部推流：快手、视频号、小红书等由外部采集器/插件/开放平台把事件 POST 到 `/api/ingest`，支持批量、令牌校验、2.5 秒窗口去重。
- **平台登录态自动管理**：
  - B 站支持**内置扫码登录**（弹出二维码，用哔哩哔哩 App 扫码确认即可），自动提取并保存 Cookie 与 `refresh_token`，后续按官方 Cookie 刷新流程**定时检查并自动续期**，续期后自动让在连房间用新凭据重连；
  - 手动粘贴的 Cookie 也会统一保存并在各房间复用，不再需要每个房间重复粘贴；
  - 登录态仅保存在本机 `data/accounts.json`，任何接口都只返回脱敏后的昵称/头像/状态，不回传凭据；
  - 抖音连接时自动获取 ttwid 并在每次重连时自动更换，无需登录即可使用；如需登录态可在弹窗中粘贴 Cookie 保存复用。
- **可靠性**：连接失败分类处理（致命错误直接提示、可恢复错误指数退避重连最多 4 次）、房间配置持久化、启动自动恢复上次连接、事件环形缓冲（4000 条）+ 短窗口去重、单房间单次推流上限保护、静态资源路径穿越防护、前端全部使用 `textContent` 渲染防 XSS。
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
│   └─ BridgeConnector   等待外部采集器推送                       │
└───────────────▲────────────────────────────────────────────────┘
                │ POST /api/ingest（外部采集器 / 浏览器插件 / 开放平台）
```

登录态子系统：

```
AccountStore（data/accounts.json，权限 0600）
  ├─ 扫码登录  qrcode/generate → qrcode/poll → Set-Cookie + refresh_token
  ├─ 校验     x/web-interface/nav
  └─ 续期     cookie/info → correspondPath(RSA-OAEP) → cookie/refresh → confirm/refresh
             每 6 小时检查；需要刷新才调用，失败静默保留旧 Cookie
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
│  │  ├─ bilibili-auth.js     B 站扫码登录、Cookie 校验与续期协议
│  │  └─ accounts.js          登录态仓库（持久化、定时检查、续期调度）
│  └─ connectors/
│     ├─ index.js             连接器工厂（REAL_CONNECTORS）
│     ├─ demo.js              模拟弹幕
│     ├─ bridge.js            外部推流
│     ├─ bilibili.js          B 站弹幕协议实现
│     ├─ douyin.js            抖音弹幕协议实现（X-Bogus / protobuf）
│     ├─ huya.js              虎牙弹幕协议实现（Tars）
│     ├─ douyu.js             斗鱼弹幕协议实现（STT）
│     ├─ proto.js             极简 protobuf 读写器
│     └─ tars.js              极简 Tars(JCE) 读写器
├─ public/
│  ├─ index.html  overlay.html
│  └─ assets/ app.css app.js overlay.css overlay.js vendor/qrcode.js（MIT）
├─ test/run-tests.js          22 项单元 + 端到端测试
├─ data/config.json           运行时生成：房间配置与推流令牌
├─ data/accounts.json         运行时生成：平台登录态（仅本机，权限 0600）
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

### OBS 浮层

浏览器打开 `http://127.0.0.1:8787/overlay`，或在主界面点「OBS 浮层」「浮层样式」。在 OBS 中添加「浏览器源」，URL 填该地址，宽高建议 1920×1080，背景默认透明。

**推荐流程**：看板右上角「浮层样式」→ 选模板 → 拖动滑块 / 勾选内容 → 右侧实时预览满意后点「保存并应用」→ 复制弹窗里的 OBS 地址填入浏览器源。不带任何参数的 `/overlay` 会自动继承已保存的全局设置。

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `theme` | `glass` | 主题模板：`glass` 玻璃 / `neon` 霓虹 / `bubble` 气泡 / `minimal` 极简 / `light` 浅色 |
| `size` | 22 | 字号像素（12–56） |
| `bg` | 0.66 | 背景不透明度（0–1），`0` 为仅文字无底色 |
| `radius` | 12 | 圆角像素（0–28） |
| `width` | 640 | 弹幕行最大宽度（260–1200），超出自动换行 |
| `align` | `left` | 文本对齐：`left` / `center` / `right` |
| `pos` | `bottom` | 贴靠位置：`bottom` 底部堆叠 / `top` 顶部堆叠 |
| `max` | 7 | 最多同时显示的条数（1–20） |
| `ttl` | 16000 | 每条停留毫秒数（3000–120000） |
| `anim` | `slide` | 入场动画：`slide` 滑入 / `fade` 淡入 / `none` 无 |
| `badge` | 1 | 是否显示平台角标，`0` 关闭 |
| `platforms` | 全部 | 逗号分隔平台 id，如 `bilibili,douyin`；留空为全部 |
| `types` | `danmaku,gift,superchat` | 展示的事件类型，可加 `enter,follow,like,share` |
| `keyword` | 无 | 仅显示内容或昵称包含该关键词的事件 |
| `extras` | 全部关闭 | 扩展信息开关，逗号分隔，取值 `avatar,medal,guard,member,wealth`；如 `extras=avatar,medal,guard` |
| `aliases` | 用已保存别名 | 临时覆盖平台角标文案，形如 `bilibili=小破站,douyin=抖音`；`id=` 留空表示回退默认简称 |
| `demo` | 0 | `demo=1` 时不连服务端，循环播放演示弹幕，便于调样式 |

例：`/overlay?theme=glass&size=22&align=left&max=7&extras=avatar,medal,guard`

扩展信息说明：`avatar` 显示观众头像（无头像或加载失败时回退为首字母色块）；`medal` 显示粉丝团名称与等级；`guard` 显示舰长/提督/总督身份（按等级配色）；`member` 显示会员身份（如大会员、VIP）；`wealth` 显示财富等级 `LV.n`（取事件 `user.level`）。这些字段来自事件 `user` 对象，外部推流时可按需带上。

平台别名保存在全局设置中，看板房间卡、弹幕流标签、浮层角标共用同一套映射；浮层的 `aliases` 参数只影响当前这个浏览器源。

---

## 五、平台接入说明

| 平台 | 真实连接（real） | 模拟弹幕（demo） | 外部推流（bridge） | 登录态 |
| --- | --- | --- | --- | --- |
| 哔哩哔哩 | ✅ 内置协议 | ✅ | ✅ | 扫码登录（自动保存 + 自动续期），也可手动粘贴 |
| 抖音 | ✅ 内置协议 | ✅ | ✅ | 免登录（自动获取并更换 ttwid），可选粘贴 Cookie |
| 虎牙 | ✅ 内置协议 | ✅ | ✅ | 免登录 |
| 斗鱼 | ✅ 内置协议 | ✅ | ✅ | 免登录 |
| 快手 / 微信视频号 / 小红书 | —（匿名取不到流地址/需签名，未内置） | ✅ | ✅ | — |
| 自定义接入 | — | — | ✅ | — |

### 登录态管理（扫码登录 / 持久化 / 自动续期）

在「添加直播源」弹窗里选择平台 + 真实连接后，需要登录态的平台（目前为 B 站）会显示登录区：

1. 点「扫码登录」→ 服务端调用 B 站官方扫码接口生成二维码，页面内直接展示，用**哔哩哔哩 App** 扫码并在手机上确认；
2. 登录成功后服务端从响应头 `Set-Cookie` 自动提取 `SESSDATA / bili_jct / DedeUserID / DedeUserID__ckMd5 / sid` 等 Cookie，同时保存 `refresh_token`，写入本机 `data/accounts.json`（权限 0600）；页面显示已登录账号的昵称与头像；
3. 之后每次添加 B 站真实房间都自动复用这份登录态，无需重复填写；续期成功后，正在连接中的 B 站房间会自动用新 Cookie 重连；
4. 后台每 6 小时检查一次（也可点「立即续期」）：先请求 `cookie/info` 判断是否需要刷新，只有返回需要刷新时才执行 `cookie/refresh`（`correspondPath` 由内置公钥 RSA-OAEP-SHA256 加密生成，`refresh_csrf` 从 `correspond` 页面解析），再用新 `bili_jct` + 旧 `refresh_token` 调用 `confirm/refresh` 作废旧凭据；网络异常时静默保留旧 Cookie；
5. 登录态失效时卡片提示「已过期」，重新扫码即可；「退出登录」清除本机保存的凭据。

补充说明：

- 手动粘贴的 Cookie 会先经 `nav` 接口校验，通过后同样保存到 `data/accounts.json` 并跨房间复用；但手动 Cookie 没有 `refresh_token`，无法自动续期，到期后需重新登录。
- 凭据仅存在本机，所有 `/api/accounts*` 接口只返回 `{loggedIn, uname, avatar, status, refreshable, updatedAt, checkedAt}` 等脱敏信息，不会把 Cookie 或 `refresh_token` 回传给浏览器，也不会写入日志。
- `refresh_token` 只能由一个客户端持有续期，多个工具同时刷新同一账号会互相顶掉；如同时使用其他 B 站工具，建议只在这里或其他工具其中一处开启续期。
- 抖音无需登录态：连接时会自动请求直播页拿 `ttwid`，每次重连都会换新；如遇握手被拒绝，可在弹窗里粘贴浏览器访问 `live.douyin.com` 时的 Cookie，保存后同样跨房间复用。

### 各平台内置连接器

- **B 站**：`get_info` 查房号/标题/开播状态 → `getDanmuInfo` 取 token 与弹幕服务器（风控较严，需要有效 Cookie，至少含 `buvid3`，推荐直接扫码登录）→ WebSocket `/sub` 发送 `op=7` 认证 → 每 30 秒 `op=2` 心跳 → 解包 `op=5`（protover 2=zlib，3=brotli）→ 映射 `DANMU_MSG / SEND_GIFT / GUARD_BUY / INTERACT_WORD / LIKE_INFO_V3_UPDATE / SUPER_CHAT_MESSAGE`。
- **抖音**：`live.douyin.com/<房间号>` 页面取真实 `roomId`、`ttwid`、开播状态 → 本地生成 `X-Bogus` 签名（13 段 k=v 取 md5 → 自定义字符表 + RC4）→ 连接 `webcast/im/push/v2` WebSocket（gzip + protobuf `PushFrame`）→ 每 10 秒 `hb` 心跳、按 `logId` 回 `ack` → 解析 `WebcastChatMessage / GiftMessage / MemberMessage / LikeMessage / SocialMessage / RoomUserSeqMessage`，礼物价格按 1 抖币 = 0.1 元换算，含粉丝团与财富等级。
- **虎牙**：`mp.huya.com` 取主播 `uid` 与开播状态 → 连接 `wsapi.huya.com`（Tars 编码的 `baseinfo`）→ 命令 16 订阅 `live:<uid>` / `chat:<uid>` → 解析命令 7（单条）与命令 22（分组批量）推送，`uri`：1400 弹幕、8006 人气、6501 礼物（金豆，1 元 = 1000 金豆）、6111 进房 → 每 30 秒命令 33 心跳。Tars 编解码由项目内 `tars.js` 自实现。
- **斗鱼**：`open.douyucdn.cn` 取标题/开播状态/人气 → 连接 `wss://danmuproxy.douyu.com:8506`（689 类型 STT 包，`loginreq` + `joingroup gid=-9999`）→ 每 45 秒 `mrkl` 心跳 → 拆分粘包并解析 STT（`@S` → `/`、`@A` → `@`）→ `chatmsg / uenter / dgb / rss / oni`（人气支持「1.4万」换算），弹幕用户带等级、粉丝牌与头像。
- 公共约定：房间号必须为纯数字；主播未开播、房间不存在、房间号格式错误会以明确原因停在异常状态（不盲目重连）；网络类错误按指数退避最多重连 4 次；单条消息解析异常不影响整条连接。

**其他平台走外部推流**：先在界面添加一个 `bridge` 房间（房间标识自定义，可选填推流令牌 `token` 存在房间 `options.token`），再由采集器推送：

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

- 单次最多 200 条；返回 `{ accepted, skipped, room }`，`skipped` 为格式无效或命中 2.5 秒去重窗口的事件。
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
| GET | `/api/state` | 快照：房间、最近 160 条事件、完整统计、平台与接入方式、脱敏登录态 |
| GET | `/api/events?limit=200` | 最近事件与统计 |
| GET | `/api/platforms` | 平台与模式列表 |
| GET | `/api/settings` | 全局设置：浮层配置、平台别名，以及主题/类型/扩展项的可选项元数据 |
| PUT · PATCH | `/api/settings` | 更新全局设置，可只传部分字段（如 `{overlay:{theme:"neon"}}` 或 `{platformAliases:{douyin:"抖音直播"}}`），保存后通过 WS 广播 `settings` |
| GET | `/api/accounts` | 各平台登录态（脱敏视图） |
| POST | `/api/accounts/bilibili/qrcode` | 生成 B 站扫码登录二维码 `{key, url}`（前端把 `url` 渲染成二维码） |
| GET | `/api/accounts/bilibili/qrcode?key=...` | 轮询扫码状态：`waiting / scanned / expired / success / error`，成功后自动保存登录态 |
| POST | `/api/accounts/:platform/cookie` | 手动保存 Cookie `{cookie}`；B 站会先请求 `nav` 校验，抖音只保存 |
| POST | `/api/accounts/:platform/refresh` | 立即检查并续期；返回检查结果 `{account, result}` |
| DELETE | `/api/accounts/:platform` | 清除该平台登录态（退出登录） |
| POST | `/api/rooms` | 添加房间 `{platform, roomId, label?, mode, options?}` 并自动连接；真实模式下传入的 `options.cookie` 会转存登录态仓库，不落房间配置 |
| POST | `/api/rooms/:key/connect` · `/disconnect` | 连接 / 断开，`:key` 形如 `bilibili:9001001`（需 URL 编码） |
| PATCH | `/api/rooms/:key` | 修改备注名 |
| DELETE | `/api/rooms/:key` | 移除房间 |
| POST | `/api/ingest` | 外部推流写入（见上节） |
| POST | `/api/events/clear` | 清空服务端事件缓冲 |
| WS | `/ws` | 实时通道：`snapshot / event / room / roomRemoved / stats / settings / accounts / cleared`；支持 `{type:"ping"}` |

房间状态：`idle` 未连接、`connecting` 连接中、`live` 已连接、`reconnecting` 重连中、`error` 异常。

---

## 八、测试

`npm test` 共 22 项，全部通过：

- 单元：
  - B 站协议包明文编解码、zlib/brotli 压缩多包粘连解码、6 类 B 站命令映射；
  - 事件模型字段收敛（含头像/舰长/会员等扩展字段）与金额计算、Store 去重/统计/礼物榜/热词/自适应分钟窗口、浮层配置与平台别名归一化；
  - 平台注册表与连接器工厂（抖音/虎牙/斗鱼支持 real，快手仍拒绝 real）；
  - 虎牙协议：baseinfo Tars 编码、订阅/心跳帧、命令 17 回执、命令 7 推送、弹幕/礼物/进房/人气解析（含金豆换算）；
  - 抖音协议：X-Bogus 稳定输出与字符表、64 位 `logId` 的 BigInt varint 不截断、心跳/ack 帧、页面解析（忽略导航 title / `$undefined`）、用户/粉丝团/礼物消息、gzip + PushFrame 拆帧；
  - 斗鱼协议：STT 封包、粘包拆分、字段解析与 `@S/@A` 转义、人数「万」换算；
  - B 站登录态：Set-Cookie 解析（SESSDATA 含逗号不截断）、`data.url` 兜底、`correspondPath` 256 位 hex、扫码状态机、完整续期链路（`cookie/info → correspond → cookie/refresh → confirm/refresh`，校验新 `bili_jct` 与旧 `refresh_token` 的使用）；
  - AccountStore：持久化到 `data/accounts.json`、脱敏视图不含凭据、重新加载恢复、无效手动 Cookie 拒绝、有效 Cookie 补全资料、失效标记 expired、可选平台只存不校验、清除。
- 端到端（临时端口 + 临时数据目录）：
  - 健康检查与初始快照；
  - WebSocket 握手、快照、`room/event/stats` 增量推送；
  - 模拟房间自动进入 `live` 并持续产出事件；
  - bridge 房间创建、批量推流、重复事件跳过、404/409/400 校验；
  - 断开后停止产出、重连恢复、移除房间写回配置；
  - 全局设置：浮层样式与扩展项持久化、别名归一化、快照携带、WS 广播；
  - B 站真实连接错误路径（非数字房间号、不存在房间/风控提示）、平台不支持的模式校验；
  - 登录态接口：保存可选 Cookie、脱敏返回、写盘、不支持的平台/空 Cookie 校验、清除；
  - 参数校验、静态资源 MIME、路径穿越防护、未知接口 404 JSON。

---

## 九、界面截图

| 主看板（平台别名已生效） |
| --- |
| ![主看板](docs/screenshots/dashboard-alias.png) |

| 浮层样式面板（模板 / 滑块 / 类型与平台 / 别名 / 实时预览） | 扩展信息全开（头像 · 粉丝团 · 舰长 · 会员 · 财富等级） |
| --- | --- |
| ![浮层样式](docs/screenshots/style-editor.png) | ![扩展信息](docs/screenshots/style-extras.png) |

| OBS 浮层（扩展信息实况，示意底色，实际透明） | 浅色主题浮层 |
| --- | --- |
| ![浮层扩展信息](docs/screenshots/overlay-extras.png) | ![浅色浮层](docs/screenshots/overlay-light.png) |

| 添加直播源 | 外部推流提示 |
| --- | --- |
| ![添加直播源](docs/screenshots/modal.png) | ![外部推流提示](docs/screenshots/modal-bridge.png) |

| B 站扫码登录（自动保存登录态并定时续期） |
| --- |
| ![扫码登录](docs/screenshots/login-qr.png) |

| 礼物筛选视图 | OBS 浮层（示意底色，实际透明） |
| --- | --- |
| ![礼物筛选](docs/screenshots/gift-filter.png) | ![OBS 浮层](docs/screenshots/overlay.png) |

---

## 十、已知边界与扩展方向

- 真实连接协议（抖音 X-Bogus、虎牙 Tars、斗鱼 STT、B 站弹幕与 Cookie 续期）均来自对各平台 Web 端公开行为的逆向整理，非官方开放接口，平台随时可能调整；如遇握手被拒或字段变化，请优先使用 `bridge` 外部推流。
- 快手/视频号/小红书暂未内置真实连接：匿名页面无法拿到直播流/签名参数，或依赖登录与风控，统一走 `bridge`。
- 斗鱼礼物（`dgb` 消息）不含单价，礼物价值记为 0；抖音、虎牙礼物单价按公开换算（1 抖币 = 0.1 元、1000 金豆 = 1 元）估算，可能与实际活动价存在偏差。
- B 站真实连接受 `-352` 风控影响，需要登录态（推荐扫码登录，至少也要有 `buvid3` 的 Cookie）；手动粘贴的 Cookie 无法自动续期。`refresh_token` 同一账号只应在一个客户端续期，避免多客户端互踢。
- 登录态（Cookie / `refresh_token`）仅保存在本机 `data/accounts.json`（权限 0600），等同账号凭据：请勿把该文件提交到版本库（已在 `.gitignore` 中排除）、不要使用主账号、不要把本服务直接暴露到公网。
- 事件与统计为内存态（环形缓冲 4000 条），重启后清空；房间配置与登录态持久化。需要落库可在 `Hub.handleConnectorEvent` 后追加写入。
- 单进程单看板，无鉴权；默认仅监听 `127.0.0.1`，如需局域网访问请自行加反向代理与访问控制，并通过房间 `options.token` 或 `ingestToken` 保护推流入口。
- 后续可扩展：快手/视频号真实 Connector（需处理签名与风控）、音效/语音播报、敏感词过滤与禁言联动、抽奖/礼物统计组件、SQLite 落库与历史回放。
