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
  - `real` 真实连接：内置 B 站直播弹幕二进制协议（token 认证、brotli/zlib 解包、心跳、命令映射、断线重连）；
  - `bridge` 外部推流：抖音、快手、视频号、虎牙、小红书等由外部采集器/插件/开放平台把事件 POST 到 `/api/ingest`，支持批量、令牌校验、2.5 秒窗口去重。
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
│   ├─ BilibiliConnector B 站弹幕协议（真实）                     │
│   └─ BridgeConnector   等待外部采集器推送                       │
└───────────────▲────────────────────────────────────────────────┘
                │ POST /api/ingest（外部采集器 / 浏览器插件 / 开放平台）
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
│  │  └─ hub.js               房间/连接/推流/广播/配置持久化
│  └─ connectors/
│     ├─ index.js             连接器工厂
│     ├─ demo.js              模拟弹幕
│     ├─ bridge.js            外部推流
│     └─ bilibili.js          B 站弹幕协议实现
├─ public/
│  ├─ index.html  overlay.html
│  └─ assets/ app.css app.js overlay.css overlay.js
├─ test/run-tests.js          15 项单元 + 端到端测试
├─ data/config.json           运行时生成：房间配置与推流令牌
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

| 平台 | 真实连接（real） | 模拟弹幕（demo） | 外部推流（bridge） |
| --- | --- | --- | --- |
| 哔哩哔哩 | ✅ 内置协议 | ✅ | ✅ |
| 抖音 / 快手 / 微信视频号 / 虎牙 / 小红书 | —（需签名与登录态，未内置） | ✅ | ✅ |
| 自定义接入 | — | — | ✅ |

**B 站真实连接**：流程为 `get_info` 查房号/标题/开播状态 → `getDanmuInfo` 取 token 与弹幕服务器 → WebSocket `/sub` 发送 `op=7` 认证 → 每 30 秒 `op=2` 心跳 → 解包 `op=5`（protover 2=zlib，3=brotli）→ 映射 `DANMU_MSG / SEND_GIFT / GUARD_BUY / INTERACT_WORD / LIKE_INFO_V3_UPDATE / SUPER_CHAT_MESSAGE`。

实测：房间信息接口可直连（能拿到标题、在线人数、开播状态）；`getDanmuInfo` 目前会返回 `-352` 风控码，**需要在添加房间时填写有效 Cookie（至少含 `buvid3`，建议带登录态）**，否则房间卡会明确提示风控原因并停在异常状态，不会静默失败。未开播、房间不存在、房间号非数字也都有对应提示。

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
- 若希望外部事件先落入系统再聚合，适配层只需把各平台 SDK 的输出转换成上文事件结构；新增内置真实平台时，在 `src/core/platforms.js` 登记并实现一个 `BaseConnector` 子类即可，其余链路（重连、统计、前端）自动生效。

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
| `platform` | string | 平台 id（`bilibili/douyin/kuaishou/weixin/huya/xiaohongshu/bridge`） |
| `roomId` | string | 房间标识，需与已有 bridge 房间一致 |
| `events[]` | array | 事件对象：`type`、`user{name, id?, avatar?, level?, medal?, guard?, member?}`、`content?`、`gift{name,count,unit}`、`count?`、`ts?` |
| `token?` | string | 房间令牌或全局 `ingestToken`（在 `data/config.json` 中配置） |
| `autoCreate?` / `label?` | bool / string | 未建房时自动创建 bridge 房间及备注名 |

---

## 七、HTTP & WebSocket 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 |
| GET | `/api/state` | 快照：房间、最近 160 条事件、完整统计、平台与接入方式 |
| GET | `/api/events?limit=200` | 最近事件与统计 |
| GET | `/api/platforms` | 平台与模式列表 |
| GET | `/api/settings` | 全局设置：浮层配置、平台别名，以及主题/类型/扩展项的可选项元数据 |
| PUT · PATCH | `/api/settings` | 更新全局设置，可只传部分字段（如 `{overlay:{theme:"neon"}}` 或 `{platformAliases:{douyin:"抖音直播"}}`），保存后通过 WS 广播 `settings` |
| POST | `/api/rooms` | 添加房间 `{platform, roomId, label?, mode, options?}` 并自动连接 |
| POST | `/api/rooms/:key/connect` · `/disconnect` | 连接 / 断开，`:key` 形如 `bilibili:9001001`（需 URL 编码） |
| PATCH | `/api/rooms/:key` | 修改备注名 |
| DELETE | `/api/rooms/:key` | 移除房间 |
| POST | `/api/ingest` | 外部推流写入（见上节） |
| POST | `/api/events/clear` | 清空服务端事件缓冲 |
| WS | `/ws` | 实时通道：`snapshot / event / room / roomRemoved / stats / settings / cleared`；支持 `{type:"ping"}` |

房间状态：`idle` 未连接、`connecting` 连接中、`live` 已连接、`reconnecting` 重连中、`error` 异常。

---

## 八、测试

`npm test` 共 15 项，全部通过：

- 单元：B 站协议包明文编解码、zlib/brotli 压缩多包粘连解码、6 类 B 站命令映射、事件模型字段收敛（含头像/舰长/会员等扩展字段）与金额计算、Store 去重/统计/礼物榜/热词/自适应分钟窗口、浮层配置与平台别名归一化（非法值回退、扩展项开关、别名长度与清理）。
- 端到端（临时端口 + 临时数据目录）：
  - 健康检查与初始快照；
  - WebSocket 握手、快照、`room/event/stats` 增量推送；
  - 模拟房间自动进入 `live` 并持续产出事件；
  - bridge 房间创建、批量推流、重复事件跳过、404/409/400 校验；
  - 断开后停止产出、重连恢复、移除房间写回配置；
  - 全局设置：浮层样式与扩展项持久化、别名归一化、快照携带、WS 广播；
  - B 站真实连接错误路径（非数字房间号、不存在房间/风控提示）、平台不支持的模式校验；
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

| 礼物筛选视图 | OBS 浮层（示意底色，实际透明） |
| --- | --- |
| ![礼物筛选](docs/screenshots/gift-filter.png) | ![OBS 浮层](docs/screenshots/overlay.png) |

---

## 十、已知边界与扩展方向

- 抖音、快手、视频号、虎牙、小红书的真实弹幕依赖平台签名、设备指纹与登录态且经常变化，本项目不内置绕过方案，统一通过 `bridge` 接入外部合规采集器（浏览器插件、开放平台或自建服务）。
- B 站真实连接受 `-352` 风控影响需要用户提供自己的 Cookie；Cookie 仅保存在本机 `data/config.json`，请勿使用主账号。
- 事件与统计为内存态（环形缓冲 4000 条），重启后清空；房间配置持久化。需要落库可在 `Hub.handleConnectorEvent` 后追加写入。
- 单进程单看板，无鉴权；默认仅监听 `127.0.0.1`，如需局域网访问请自行加反向代理与访问控制，并通过房间 `options.token` 或 `ingestToken` 保护推流入口。
- 后续可扩展：真实平台 Connector、音效/语音播报、敏感词过滤与禁言联动、抽奖/礼物统计组件、SQLite 落库与历史回放。
