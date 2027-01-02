'use strict';

/**
 * 聚合存储：环形事件缓冲、去重、按房间/平台/类型统计、分钟级时序。
 */
const MINUTE = 60000;
const MAX_MINUTES = 30;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

class Store {
  constructor({ max = 4000 } = {}) {
    this.max = max;
    this.events = [];
    this.seq = 0;
    this.seen = new Map();
    this.totals = { total: 0, danmaku: 0, gifts: 0, giftValue: 0, like: 0, enter: 0, follow: 0, share: 0, superchat: 0 };
    this.byPlatform = new Map(); // platform -> {total, danmaku, gift, giftValue}
    this.byRoom = new Map();     // roomKey -> {total, danmaku, gift, giftValue, like, enter, follow, share}
    this.minutes = new Map();    // minuteTs -> {total, byPlatform:{}}
    this.gifters = new Map();    // `${platform}|${name}` -> {name, platform, value, count, giftName}
    this.lastEventAt = 0;
    this.startedAt = Date.now();
    this.history = [];           // 供热词/回溯使用，保存最近弹幕文本
  }

  /** 去重：短时间窗口内相同来源、相同用户、相同内容视为重复（外部推送/重连回放常见） */
  isDuplicate(ev) {
    // 连击礼物由 Hub 按 comboId 合并（数量递增），不能按短窗口内容去重，否则连击次数会丢
    if (ev.type === 'gift' && ev.gift && ev.gift.comboId) return false;
    const key = [
      ev.platform, ev.roomId, ev.type, ev.user?.name || '',
      ev.type === 'gift' ? `${ev.gift?.name || ''}x${ev.gift?.count || 1}` : ev.content,
      ev.type === 'like' ? String(ev.count || 1) : '',
    ].join('|');
    const now = ev.ts || Date.now();
    const prev = this.seen.get(key);
    if (prev && now - prev < 2500) return true;
    this.seen.set(key, now);
    if (this.seen.size > 3000) {
      for (const [k, t] of this.seen) {
        if (now - t > 10000) this.seen.delete(k);
      }
    }
    return false;
  }

  push(ev) {
    if (this.isDuplicate(ev)) return false;
    ev.seq = ++this.seq;
    if (!ev.id) ev.id = `${ev.platform}-${ev.seq}`;
    this.events.push(ev);
    if (this.events.length > this.max) this.events.splice(0, this.events.length - this.max);
    this.lastEventAt = ev.ts;

    const t = this.totals;
    t.total += 1;
    const type = ev.type;
    if (type === 'danmaku') t.danmaku += 1;
    else if (type === 'gift') { t.gifts += 1; t.giftValue = round2(t.giftValue + (ev.gift?.value || 0)); }
    else if (type === 'like') t.like += 1;
    else if (type === 'enter') t.enter += 1;
    else if (type === 'follow') t.follow += 1;
    else if (type === 'share') t.share += 1;
    else if (type === 'superchat') t.superchat += 1;

    const plat = this.byPlatform.get(ev.platform) || { total: 0, danmaku: 0, gift: 0, giftValue: 0 };
    plat.total += 1;
    if (type === 'danmaku') plat.danmaku += 1;
    if (type === 'gift') { plat.gift += 1; plat.giftValue = round2(plat.giftValue + (ev.gift?.value || 0)); }
    this.byPlatform.set(ev.platform, plat);

    const rs = this.byRoom.get(ev.roomKey) || { total: 0, danmaku: 0, gift: 0, giftValue: 0, like: 0, enter: 0, follow: 0, share: 0 };
    rs.total += 1;
    if (type === 'danmaku') rs.danmaku += 1;
    if (type === 'gift') { rs.gift += 1; rs.giftValue = round2(rs.giftValue + (ev.gift?.value || 0)); }
    if (type in rs && type !== 'danmaku' && type !== 'gift') rs[type] += 1;
    this.byRoom.set(ev.roomKey, rs);

    const minuteTs = Math.floor(ev.ts / MINUTE) * MINUTE;
    const bucket = this.minutes.get(minuteTs) || { total: 0, byPlatform: {} };
    bucket.total += 1;
    bucket.byPlatform[ev.platform] = (bucket.byPlatform[ev.platform] || 0) + 1;
    this.minutes.set(minuteTs, bucket);
    if (this.minutes.size > MAX_MINUTES + 5) {
      const cutoff = minuteTs - MAX_MINUTES * MINUTE;
      for (const k of this.minutes.keys()) if (k < cutoff) this.minutes.delete(k);
    }

    if (type === 'gift' && ev.user?.name) {
      const gk = `${ev.platform}|${ev.user.name}`;
      const g = this.gifters.get(gk) || { name: ev.user.name, platform: ev.platform, value: 0, count: 0, topGift: '' };
      const val = round2(ev.gift?.value || 0);
      g.value = round2(g.value + val);
      g.count += 1;
      if (val > 0) g.topGift = ev.gift?.name || g.topGift;
      this.gifters.set(gk, g);
    }

    if (type === 'danmaku' && ev.content) {
      this.history.push(ev.content);
      if (this.history.length > 800) this.history.splice(0, this.history.length - 800);
    }
    return true;
  }

  roomStats(roomKey) {
    return this.byRoom.get(roomKey) || { total: 0, danmaku: 0, gift: 0, giftValue: 0, like: 0, enter: 0, follow: 0, share: 0 };
  }

  /** 礼物连击合并后按金额差额调整统计：礼物事件次数不变，只增加价值与送礼人贡献 */
  updateGiftValue(ev, delta) {
    const d = round2(delta);
    if (!d) return;
    this.totals.giftValue = round2(this.totals.giftValue + d);
    const plat = this.byPlatform.get(ev.platform);
    if (plat) plat.giftValue = round2(plat.giftValue + d);
    const rs = this.byRoom.get(ev.roomKey);
    if (rs) rs.giftValue = round2(rs.giftValue + d);
    if (ev.user?.name) {
      const g = this.gifters.get(`${ev.platform}|${ev.user.name}`);
      if (g) {
        g.value = round2(g.value + d);
        if ((ev.gift?.value || 0) > 0) g.topGift = ev.gift?.name || g.topGift;
      }
    }
  }

  resetRoom(roomKey) {
    this.byRoom.delete(roomKey);
  }

  stats() {
    const now = Date.now();
    const curMinute = Math.floor(now / MINUTE) * MINUTE;
    // 刚启动时用较短窗口，避免图表大面积空白；运行满 30 分钟后固定展示近 30 分钟
    const elapsed = Math.max(0, Math.floor((now - this.startedAt) / MINUTE));
    const windowMinutes = Math.min(MAX_MINUTES, Math.max(12, elapsed + 1));
    const series = [];
    for (let i = windowMinutes - 1; i >= 0; i--) {
      const ts = curMinute - i * MINUTE;
      const b = this.minutes.get(ts) || { total: 0, byPlatform: {} };
      series.push({ t: ts, total: b.total, byPlatform: b.byPlatform });
    }

    const platformShare = [];
    for (const [platform, v] of this.byPlatform) {
      platformShare.push({ platform, total: v.total, danmaku: v.danmaku, giftValue: v.giftValue });
    }
    platformShare.sort((a, b) => b.total - a.total);

    const topGifters = Array.from(this.gifters.values())
      .sort((a, b) => b.value - a.value || b.count - a.count)
      .slice(0, 6);

    // 热词：高频完整弹幕短语
    const freq = new Map();
    for (const text of this.history) {
      const key = text.trim();
      if (key.length < 2 || key.length > 16) continue;
      freq.set(key, (freq.get(key) || 0) + 1);
    }
    const hotWords = Array.from(freq.entries())
      .filter(([, n]) => n >= 2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([word, count]) => ({ word, count }));

    // 滚动 60 秒事件数（避免整分钟切换时速率瞬间归零）
    let lastMinute = 0;
    const cutoff60 = now - 60000;
    for (let i = this.events.length - 1; i >= 0; i--) {
      if (this.events[i].ts >= cutoff60) lastMinute += 1;
      else break;
    }

    const byRoom = {};
    for (const [key, v] of this.byRoom) byRoom[key] = { ...v };

    return {
      totals: { ...this.totals },
      series,
      platformShare,
      topGifters,
      hotWords,
      byRoom,
      windowMinutes,
      ratePerMinute: lastMinute,
      buffered: this.events.length,
      lastEventAt: this.lastEventAt,
      serverTime: now,
    };
  }

  recent(n = 150) {
    return this.events.slice(-n);
  }
}

module.exports = { Store };
