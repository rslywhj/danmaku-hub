'use strict';

const { BaseConnector } = require('./base');

/** 模拟弹幕连接器：在没有平台凭据/采集器的情况下生成本地事件，用于演示与联调。 */

const NAMES_A = ['夜航', '雾里', '咸鱼', '芝士', '月下', '一只', '快乐', '摸鱼', '白桃', '晚风', '小熊', '橘子', '北岛', '星河', '可乐', '半糖', '阿柴', '木木', '云朵', '南风', '不加糖', '熬夜', '爱吃的', '路过的', '慢半拍', '三尺', '银河', '柠檬', '半夏', '深水', '脆皮', '野生', '佛系', '元气', '失眠', '蛋黄', '奶盖', '山茶', '荔枝', '蓝莓'];
const NAMES_B = ['星', '鲸', '猫', '船长', '小透明', '观测员', '旅人', '汽水', '诗人', '打工人', '菜鸟', '大魔王', '向日葵', '邮差', '风筝', '松鼠', '水母', '企鹅', '鹿', '少年', '同学', '酱', '丸子', '同学', '甲', '乙', '丙', '不困', '在忙', '起飞'];

const COMMON_PHRASES = ['主播好！', '666666', '这波操作可以', '来了来了', '哈哈哈哈哈哈', '太强了吧', '前排围观', '晚上好呀', '这也能赢？', '泪目了', '有没有回放', '弹幕护体', '刚来，发生了什么', '主播声音好听', '求个歌单', '这个我会', '稳得一批', '下一把加油', '打卡', '已三连', '好活当赏', '别急，慢慢来', '这思路绝了', '蹲一个教程', '笑死', '真的假的', '冲冲冲', '有点东西', '再看亿遍', '果然是高手', '关注了关注了', '刚下班就赶上了', '今天状态真好', '这波不亏', '给主播点个赞', '弹幕都刷起来了', '名场面预定', '我先搬个板凳', '熟悉的配方', '居然赶上了直播'];

const PROFILES = {
  bilibili: {
    phrases: ['下次一定', '一键三连', '233333', 'awsl', '芝士就是力量', '二刷打卡', 'B站观光团', '前方高能', '名场面', '投币了', '小电视保佑', '干杯~', '这很B站'],
    medals: ['小电视', '元气', '魔法', '星光', '舰长'],
    titles: ['【直播】今天也要好好打游戏', '深夜杂谈：随便聊聊', '挑战全成就！第 3 天', '歌回：点歌请发弹幕', '新版本开荒，来围观'],
    gifts: [['辣条', 0.1, 42], ['人气票', 0.1, 26], ['小花花', 0.5, 16], ['冰阔落', 3, 8], ['节奏风暴', 10, 4], ['小电视', 100, 2.4], ['摩天大楼', 888, 0.4]],
    intensity: 0.95,
  },
  douyin: {
    phrases: ['家人们谁懂啊', '抖音来的', '上热门', '这bgm绝了', '已关注', '主播上才艺', '点点赞', '流量密码', '评论区告诉我', '这波安排上了', '路转粉了', '主播是懂直播的', '刷到就是缘分'],
    medals: ['粉丝团', '家人', '守护', '挚爱'],
    titles: ['欢迎来到直播间，点点关注不迷路', '今日份快乐已送达', '带货专场：好物分享', '才艺主播上线啦', '聊天局，随便唠唠'],
    gifts: [['小心心', 0.1, 40], ['玫瑰', 1, 22], ['啤酒', 2, 12], ['爱的纸鹤', 2, 10], ['棒棒糖', 9, 6], ['抖音1号', 1000, 0.5], ['嘉年华', 3000, 0.25]],
    intensity: 1.15,
  },
  kuaishou: {
    phrases: ['老铁双击666', '快手老铁', '给老铁点赞', '上热门', '真实', '必须是精品', '这手艺绝了', '关注走一波', '整挺好', '老铁没毛病', '666老铁', '安排！', '就爱看这个'],
    medals: ['老铁', '铁粉', '家人', '守护'],
    titles: ['老铁们进来唠唠', '手艺人的日常', '记录真实生活', '今天整点硬菜', '赶集直播中'],
    gifts: [['小心心', 0.1, 38], ['鲜花', 1, 22], ['棒棒糖', 0.9, 14], ['魔术帽', 99, 3], ['快艇', 520, 0.8], ['快手一号', 888, 0.4]],
    intensity: 0.95,
  },
  weixin: {
    phrases: ['视频号来的', '朋友推荐', '点赞支持', '转发了', '这个分享太值了', '家人群里看到的', '学到了', '主播辛苦', '关注了', '支持支持', '讲得真好', '已点赞', '分享给朋友了'],
    medals: ['观众', '点亮', '同行', '常读'],
    titles: ['视频号直播间 · 与你分享', '晨间读书会', '干货分享：十分钟入门', '茶余饭后聊聊天', '生活小技巧'],
    gifts: [['小心心', 0.1, 40], ['玫瑰花', 1, 24], ['掌声', 0.5, 16], ['热气球', 520, 0.8], ['跑车', 1200, 0.3]],
    intensity: 0.7,
  },
  huya: {
    phrases: ['虎粮准备好了', '虎牙一号安排', '这操作666', '主播开麦', '上分上分', '国服第一', '这意识可以', '来把排位', '安排上', '老观众了', '下饭操作', '稳了稳了', '这波单杀'],
    medals: ['虎粮', '骑士', '公爵', '王者'],
    titles: ['冲分上王者，稳定上分中', '职业选手第一视角', '娱乐局，来聊天', '新赛季上分计划', '深夜吃鸡'],
    gifts: [['虎粮', 0.1, 40], ['赞', 0.1, 26], ['荧光棒', 0.5, 16], ['跑车', 500, 1.6], ['虎牙一号', 1000, 0.6]],
    intensity: 0.85,
  },
  xiaohongshu: {
    phrases: ['薯宝报道', '姐妹我来了', '求同款链接', '已收藏', '笔记来啦', '种草了', '博主好会', '拍照姿势学到了', '评论区蹲一个', '妈妈问我为什么看直播', '这也太好看了', '求教程', '已关注'],
    medals: ['薯宝', '小红薯', '探店员'],
    titles: ['今日穿搭分享', '跟我一起整理房间', '护肤流程大公开', '周末探店直播', '手作时间'],
    gifts: [['薯条', 0.1, 38], ['小红花', 0.5, 28], ['爱心', 1, 16], ['火箭', 666, 0.8], ['城堡', 888, 0.4]],
    intensity: 0.65,
  },
  bridge: {
    phrases: COMMON_PHRASES,
    medals: ['常客', '观众'],
    titles: ['自定义接入房间'],
    gifts: [['礼物', 1, 20], ['小花', 0.5, 30], ['小心心', 0.1, 30]],
    intensity: 0.8,
  },
};

const BASE_WEIGHTS = [
  ['danmaku', 0.66],
  ['enter', 0.15],
  ['like', 0.07],
  ['gift', 0.075],
  ['follow', 0.025],
  ['share', 0.015],
];

const MEMBER_LABELS = {
  bilibili: '大会员',
  douyin: '蓝V会员',
  kuaishou: '快手会员',
  weixin: '视频号会员',
  huya: '虎牙会员',
  xiaohongshu: '小红薯会员',
  bridge: '会员',
};

/** 生成本地 SVG 头像（data URI），用于模拟用户的头像展示 */
function avatarDataUri(name, hue) {
  const initial = String(name || '?').slice(0, 1);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},72%,58%)"/><stop offset="1" stop-color="hsl(${(hue + 48) % 360},68%,40%)"/></linearGradient></defs><rect width="64" height="64" rx="32" fill="url(#g)"/><text x="32" y="45" font-size="32" font-family="sans-serif" font-weight="700" fill="#fff" text-anchor="middle">${initial}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function rand(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
function weighted(entries) {
  const total = entries.reduce((s, [, w]) => s + w, 0);
  let r = Math.random() * total;
  for (const [v, w] of entries) { r -= w; if (r <= 0) return v; }
  return entries[entries.length - 1][0];
}

class DemoConnector extends BaseConnector {
  constructor(room, ctx) {
    super(room, ctx);
    this.profile = PROFILES[room.platform] || PROFILES.bridge;
    this.memberLabel = MEMBER_LABELS[room.platform] || '会员';
    this.timer = null;
    this.burstTimer = null;
    this.acc = 0;
    this.users = this._buildUsers();
    this.seq = 0;
  }

  _buildUsers() {
    const users = [];
    const used = new Set();
    const count = 72;
    let guard = 0;
    while (users.length < count && guard++ < 5000) {
      let name = pick(NAMES_A) + pick(NAMES_B);
      if (Math.random() < 0.35) name += rand(1, 99);
      if (used.has(name)) continue;
      used.add(name);
      const level = Math.random() < 0.15 ? rand(25, 60) : rand(1, 40);
      const hasMedal = Math.random() < 0.48;
      const guildRoll = Math.random();
      const guardLevel = guildRoll < 0.015 ? 3 : guildRoll < 0.05 ? 2 : guildRoll < 0.16 ? 1 : 0;
      users.push({
        id: `${this.room.platform}_${100000 + users.length * 37}`,
        name,
        avatar: avatarDataUri(name, rand(0, 359)),
        level,
        medal: hasMedal ? { name: pick(this.profile.medals), level: rand(1, 28) } : null,
        guard: guardLevel ? { level: guardLevel } : null,
        member: Math.random() < 0.32 ? this.memberLabel : '',
        whale: Math.random() < 0.07,
      });
    }
    return users;
  }

  _pickUser() {
    const u = this.users[rand(0, this.users.length - 1)];
    return {
      id: u.id, name: u.name, avatar: u.avatar, level: u.level,
      medal: u.medal, guard: u.guard, member: u.member,
    };
  }

  _makeEvent() {
    const type = weighted(BASE_WEIGHTS);
    const user = this._pickUser();
    const ev = { type, user, ts: Date.now() };
    if (type === 'danmaku') {
      ev.content = Math.random() < 0.5 ? pick(COMMON_PHRASES) : pick(this.profile.phrases);
    } else if (type === 'enter') {
      ev.content = '进入直播间';
    } else if (type === 'like') {
      ev.count = rand(3, 24);
      ev.content = `为主播点赞 ×${ev.count}`;
    } else if (type === 'follow') {
      ev.content = '关注了主播';
    } else if (type === 'share') {
      ev.content = '分享了直播间';
    } else if (type === 'gift') {
      const gifts = this.profile.gifts;
      const entries = gifts.map((g) => [g, g[2]]);
      let gift = weighted(entries);
      if (user.whale && Math.random() < 0.5) {
        // 鲸鱼用户更偏爱中高价位礼物
        gift = gifts[Math.min(gifts.length - 1, rand(2, gifts.length - 1))];
      }
      let count = 1;
      if (gift[1] < 1) count = rand(1, 10);
      else if (gift[1] < 10) count = rand(1, 3);
      ev.gift = { name: gift[0], count, unit: gift[1], value: Math.round(gift[1] * count * 100) / 100 };
      ev.count = count;
      ev.content = `送出 ${gift[0]} ×${count}`;
    }
    return ev;
  }

  _emitOne() {
    try {
      this.emitEvent(this._makeEvent());
    } catch (_) { /* noop */ }
  }

  _burst() {
    const n = rand(4, 8);
    for (let i = 0; i < n; i++) {
      setTimeout(() => { if (!this.closed) this._emitOne(); }, i * rand(60, 180));
    }
  }

  _tick() {
    if (this.closed) return;
    this.acc += this.profile.intensity * 0.6;
    while (this.acc >= 1) {
      this.acc -= 1;
      this._emitOne();
    }
  }

  async connect() {
    const title = pick(this.profile.titles);
    this.emitMeta({ title, online: rand(600, 24000), uid: String(rand(10000, 999999)) });
    this.timer = setInterval(() => this._tick(), 420);
    this.burstTimer = setInterval(() => this._burst(), rand(7000, 12000));
    setTimeout(() => { if (!this.closed) this._burst(); }, 400);
  }

  disconnect() {
    this.closed = true;
    clearInterval(this.timer);
    clearInterval(this.burstTimer);
  }
}

module.exports = { DemoConnector };
