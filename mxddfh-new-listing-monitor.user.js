// ==UserScript==
// @name         大富豪 新上架监控
// @namespace    https://github.com/refanbanzhang/mesos-userscript
// @version      0.3.0
// @description  在 mxddfh.com 物品页监控在售挂单：多物品单标签页抓取、多标签页共享清单与同步卡片，发现新上架响铃 + 浏览器通知，支持价格上限过滤
// @match        https://mxddfh.com/item/*
// @match        https://www.mxddfh.com/item/*
// @updateURL    https://raw.githubusercontent.com/refanbanzhang/mesos-userscript/main/mxddfh-new-listing-monitor.user.js
// @downloadURL  https://raw.githubusercontent.com/refanbanzhang/mesos-userscript/main/mxddfh-new-listing-monitor.user.js
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const VERSION = '0.3.0';
  const LS_SETTINGS = 'mdh-nm-settings-v1';
  const LS_HISTORY = 'mdh-nm-history-v1';
  const LS_SHARED = 'mdh-nm-shared-v1';      // 跨标签页共享的运行状态与通知卡片
  const LS_LEADER = 'mdh-nm-leader-v1';      // 负责定时抓取的主标签页心跳
  const LS_STOP_ALARM = 'mdh-nm-stop-alarm'; // 任一标签页停止响铃时广播
  const LEADER_TTL = 8000;
  const TAB_ID = 'tab-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const MAX_HISTORY = 100;
  const MAX_CARDS = 30;
  const MAX_ROUNDS = 5;
  const ROUND_GAP_MS = 6000;

  const DEFAULT_SETTINGS = {
    interval: 30,          // 秒
    pmax: '',              // 价格上限原始输入，空 = 不限
    onlyConfirmed: false,  // 只提醒「确认还在」的挂单
    notify: true,          // 桌面通知
    sound: true,           // 提示音
    enabled: false,        // 监控开关（刷新后恢复）
    minimized: false,
    geom: null,            // { right, bottom }
    items: [],             // 监控的物品清单（所有标签页共享）：[{ id, name, pmax }]
  };

  // ---------------------------------------------------------------- 工具

  const clean = (s) => String(s == null ? '' : s)
    .replace(/[\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const pad2 = (n) => String(n).padStart(2, '0');
  const fmtTime = (ts) => {
    if (!ts) return '—';
    const d = new Date(ts);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  };
  const fmtDateTime = (ts) => {
    if (!ts) return '—';
    const d = new Date(ts);
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${fmtTime(ts)}`;
  };
  const fmtMoney = (n) => (Number.isFinite(n) ? Number(n).toLocaleString('en-US') : '—');

  // 金额解析："14,999" / "16000" / "16k" / "1.6万" / "1.5m" / "1亿" → 数字；无法识别返回 NaN
  function parseMoney(raw) {
    if (raw == null) return NaN;
    let s = String(raw)
      .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/．/g, '.')
      .replace(/[,\s，]/g, '');
    if (!s) return NaN;
    const m = s.match(/^(\d+(?:\.\d+)?)(k|千|w|万|m|百万|亿)?$/i);
    if (!m) return NaN;
    const unit = (m[2] || '').toLowerCase();
    const mul = unit === 'k' || unit === '千' ? 1e3
      : unit === 'w' || unit === '万' ? 1e4
      : unit === 'm' || unit === '百万' ? 1e6
      : unit === '亿' ? 1e8 : 1;
    const v = Math.round(parseFloat(m[1]) * mul);
    return Number.isFinite(v) ? v : NaN;
  }

  // ---------------------------------------------------------------- 解析

  // 解析一条挂单行（div[data-seller]）
  function parseRowEl(row) {
    if (!row || !row.querySelector) return null;
    const priceText = clean(row.querySelector('.num.font-semibold')?.textContent);
    const price = parseMoney(priceText);
    if (!Number.isFinite(price) || price <= 0) return null;

    const sellerLink = row.querySelector('a[href*="/seller/"]');
    const seller = clean(row.getAttribute('data-seller') || sellerLink?.textContent || '');
    const store = clean(row.querySelector('.text-paper-dim')?.textContent || '');

    // 位置：span.block.text-paper 里的纯文本节点（去掉嵌套的「X 分钟前看到…」）
    let location = '';
    const locEl = row.querySelector('span.block.text-paper');
    if (locEl) {
      const clone = locEl.cloneNode(true);
      clone.querySelectorAll('time').forEach((t) => {
        const wrap = t.closest('span.ml-2') || t;
        wrap.remove();
      });
      location = clean(clone.textContent);
      if (!location) location = clean(locEl.textContent);
    }

    // 上架时间（相对）：span.text-right 里的「上架 1 小时前」
    let listedAgo = '';
    const agoEl = row.querySelector('.text-right');
    const agoText = agoEl ? clean(agoEl.textContent) : '';
    if (/^上架/.test(agoText)) listedAgo = agoText.replace(/^上架\s*/, '');
    if (!listedAgo) {
      for (const s of row.querySelectorAll('span')) {
        if (s.querySelector('time')) continue;
        const t = clean(s.textContent);
        if (/^上架\s*\S/.test(t) && t.length <= 24) { listedAgo = t.replace(/^上架\s*/, ''); break; }
      }
    }

    // 状态：time[data-ago] 的文案 + 颜色类
    const tm = row.querySelector('time[data-ago]');
    let status = 'unknown';
    let statusText = '';
    let agoAt = null;
    if (tm) {
      statusText = clean(tm.textContent);
      const ago = Number(tm.getAttribute('data-ago'));
      if (Number.isFinite(ago) && ago > 0) agoAt = ago * 1000;
      if (tm.closest('.text-up')) status = 'confirmed';
      else if (tm.closest('.text-sold')) status = 'stale';
    }

    const key = [seller, price, store, location].join('|');
    if (!seller && !location) return null;

    return {
      key, price, priceText,
      seller, store, location,
      listedAgo, listedText: listedAgo ? `上架 ${listedAgo}` : '',
      status, statusText, agoAt,
      sellerUrl: sellerLink ? sellerLink.href : '',
    };
  }

  // 从文档里找「在售」区块
  function findOnSaleRoot(doc) {
    const h = doc.getElementById('on-sale');
    if (h) {
      const fold = h.closest('[data-fold="item.on-sale"]');
      if (fold) return fold;
      return h.parentElement ? h.parentElement.parentElement || doc : doc;
    }
    return doc;
  }

  function parseListingsFromDoc(doc) {
    if (!doc || !doc.querySelectorAll) return [];
    const root = findOnSaleRoot(doc);
    const rows = [...root.querySelectorAll('div[data-seller]')];
    const out = [];
    const seen = new Set();
    for (const r of rows) {
      const item = parseRowEl(r);
      if (!item) continue;
      if (seen.has(item.key)) continue;
      seen.add(item.key);
      out.push(item);
    }
    return out;
  }

  function parseMeta(doc, rows) {
    const title = clean(doc.title || '').replace(/\s*[·\-|]\s*大富豪\s*$/, '');
    const card = doc.querySelector('#item-card');
    const ds = card ? card.dataset : {};
    const headText = clean(doc.querySelector('#on-sale')?.textContent || '');
    let total = rows.length;
    const m = headText.match(/共\s*([\d,]+)\s*条/) || headText.match(/在售\s*([\d,]+)\s*条/);
    if (m) total = parseInt(m[1].replace(/,/g, ''), 10) || total;
    return {
      name: title,
      total,
      normal: clean(ds.normal || ''),
      low: clean(ds.low || ''),
      sold: clean(ds.sold || ''),
      move: clean(ds.move || ''),
    };
  }

  // ---------------------------------------------------------------- 状态

  const state = {
    itemId: '',
    itemName: '',
    monitors: [],        // [{ id, name, pmax, fixed, prevKeys, listings, total, meta, lastCheckAt, lastError }]
    draftItems: null,    // 设置页里正在编辑的额外物品列表
    settings: Object.assign({}, DEFAULT_SETTINGS),
    pmaxNum: null,
    history: [],
    cards: [],
    lastCheckAt: 0,
    lastError: '',
    checking: false,
    msg: '',
    nextCheckAt: 0,
    timer: null,
    domRows: [],
    domMeta: {},
    isLeader: false,
    remoteChecking: false,
    lastSharedRev: '',
    tickCount: 0,
  };

  function loadSettings() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}') || {}; } catch (e) { saved = {}; }
    const s = Object.assign({}, DEFAULT_SETTINGS, saved);
    s.interval = Math.min(3600, Math.max(10, Math.round(Number(s.interval) || 30)));
    s.pmax = typeof s.pmax === 'string' ? s.pmax : '';
    s.onlyConfirmed = !!s.onlyConfirmed;
    s.notify = !!s.notify;
    s.sound = s.sound !== false;
    s.enabled = !!s.enabled;
    s.minimized = !!s.minimized;
    s.geom = s.geom && Number.isFinite(s.geom.right) && Number.isFinite(s.geom.bottom)
      ? { right: s.geom.right, bottom: s.geom.bottom } : null;
    s.items = Array.isArray(saved.items) ? normalizeItems(saved.items) : [];
    state.settings = s;
    state.pmaxNum = s.pmax ? parseMoney(s.pmax) : null;
    if (!Number.isFinite(state.pmaxNum)) state.pmaxNum = null;
  }

  function persistSettings() {
    try { localStorage.setItem(LS_SETTINGS, JSON.stringify(state.settings)); } catch (e) { /* ignore */ }
  }

  function loadHistory() {
    try {
      const arr = JSON.parse(localStorage.getItem(LS_HISTORY) || '[]');
      return Array.isArray(arr) ? arr.filter((x) => x && x.key).slice(0, MAX_HISTORY) : [];
    } catch (e) { return []; }
  }

  function saveHistory() {
    try { localStorage.setItem(LS_HISTORY, JSON.stringify(state.history.slice(0, MAX_HISTORY))); } catch (e) { /* ignore */ }
  }

  // 物品 ID：接受纯数字、/item/69、完整链接
  function normalizeItemId(raw) {
    const t = String(raw == null ? '' : raw).trim();
    if (/^\d+$/.test(t)) return t;
    const m = t.match(/\/item\/(\d+)/);
    return m ? m[1] : '';
  }

  function normalizeItems(arr) {
    const out = [];
    const seen = new Set();
    for (const x of Array.isArray(arr) ? arr : []) {
      const id = normalizeItemId(x && x.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        name: clean((x && x.name) || ''),
        pmax: x && x.pmax != null ? String(x.pmax) : '',
      });
    }
    return out;
  }

  // state.settings.items（localStorage 共享）→ state.monitors（保留已有物品的基线与最近结果）
  function syncMonitors() {
    const defs = state.settings.items.map((x) => ({ id: x.id, name: x.name || '', pmax: x.pmax || '' }));
    const next = defs.map((d) => {
      const old = state.monitors.find((m) => m.id === d.id);
      const isCur = d.id === state.itemId;
      return {
        id: d.id,
        name: (old && old.name) || d.name || '',
        pmax: d.pmax || '',
        fixed: isCur,
        prevKeys: old ? old.prevKeys : null,
        listings: old ? old.listings : (isCur ? state.domRows : []),
        total: old ? old.total : (isCur ? (state.domMeta.total || 0) : 0),
        meta: old ? old.meta : (isCur ? Object.assign({}, state.domMeta) : {}),
        lastCheckAt: old ? old.lastCheckAt : 0,
        lastError: old ? old.lastError : '',
      };
    });
    state.monitors = next;
    for (const x of state.settings.items) {
      const m = next.find((n) => n.id === x.id);
      if (m && m.name && x.name !== m.name) x.name = m.name;
    }
  }

  // 面板「在售/行情」行优先显示当前页物品的数据
  function curMonitor() {
    return state.monitors.find((m) => m.id === state.itemId) || state.monitors[0] || { listings: [], total: 0, meta: {} };
  }

  // ---------------------------------------------------------------- 多标签页协同（单一抓取 + 状态共享）

  function readJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const v = JSON.parse(raw);
      return v == null ? fallback : v;
    } catch (e) { return fallback; }
  }

  function writeJSON(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* ignore */ }
  }

  function publishShared() {
    const rec = readJSON(LS_LEADER, null);
    const payload = {
      rev: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      by: TAB_ID,
      at: Date.now(),
      leaderId: state.isLeader ? TAB_ID : (rec && rec.id) || '',
      cards: state.cards.slice(0, MAX_CARDS),
      msg: state.msg,
      lastCheckAt: state.lastCheckAt,
      lastError: state.lastError,
      nextCheckAt: state.nextCheckAt,
      checking: state.checking,
      monitors: state.monitors.map((m) => ({
        id: m.id, name: m.name || '', total: m.total || 0, meta: m.meta || {},
        lastCheckAt: m.lastCheckAt || 0, lastError: m.lastError || '',
        prevKeys: m.prevKeys ? [...m.prevKeys] : null,
      })),
    };
    state.lastSharedRev = payload.rev;
    writeJSON(LS_SHARED, payload);
  }

  function applyShared(s, force) {
    if (!s || typeof s !== 'object') return;
    if (!force && s.rev && s.rev === state.lastSharedRev) return;
    if (s.rev) state.lastSharedRev = s.rev;
    if (Array.isArray(s.cards)) state.cards = s.cards.slice(0, MAX_CARDS);
    state.msg = s.msg || '';
    state.lastError = s.lastError || '';
    state.lastCheckAt = s.lastCheckAt || 0;
    state.nextCheckAt = s.nextCheckAt || 0;
    state.remoteChecking = !!s.checking;
    for (const sm of (Array.isArray(s.monitors) ? s.monitors : [])) {
      const m = state.monitors.find((x) => x.id === sm.id);
      if (!m) continue;
      if (sm.name) m.name = sm.name;
      m.total = sm.total || 0;
      if (sm.meta && typeof sm.meta === 'object') m.meta = sm.meta;
      m.lastCheckAt = sm.lastCheckAt || 0;
      m.lastError = sm.lastError || '';
      if (Array.isArray(sm.prevKeys)) m.prevKeys = new Set(sm.prevKeys);
    }
    if (els) render();
  }

  function isLeaderFresh(rec) {
    return !!(rec && rec.id && Number.isFinite(rec.ts) && Date.now() - rec.ts < LEADER_TTL);
  }

  function claimLeadership() {
    state.isLeader = true;
    writeJSON(LS_LEADER, { id: TAB_ID, ts: Date.now() });
  }

  function refreshLeadership() {
    const rec = readJSON(LS_LEADER, null);
    if (isLeaderFresh(rec) && rec.id !== TAB_ID) {
      state.isLeader = false;
      return false;
    }
    state.isLeader = true;
    writeJSON(LS_LEADER, { id: TAB_ID, ts: Date.now() });
    return true;
  }

  function onStorage(e) {
    if (!e.key) return;
    if (e.key === LS_SHARED) {
      if (e.newValue) applyShared(readJSON(LS_SHARED, null), true);
      else { state.cards = []; state.remoteChecking = false; if (els) render(); }
    } else if (e.key === LS_HISTORY) {
      state.history = loadHistory();
      if (els) render();
    } else if (e.key === LS_SETTINGS) {
      loadSettings();
      syncMonitors();
      applyGeom();
      if (els) render();
    } else if (e.key === LS_LEADER) {
      const rec = e.newValue ? readJSON(LS_LEADER, null) : null;
      if (rec && rec.id !== TAB_ID && isLeaderFresh(rec)) state.isLeader = false;
    } else if (e.key === LS_STOP_ALARM) {
      if (alarm.active) stopAlarm();
    }
  }

  function effectivePmax(m) {
    const raw = m && m.pmax ? m.pmax : state.settings.pmax;
    if (!raw) return null;
    const n = parseMoney(raw);
    return Number.isFinite(n) ? n : null;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // ---------------------------------------------------------------- 提示音

  let audioCtx = null;
  function getAudio() {
    try {
      if (!audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        audioCtx = new AC();
      }
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      return audioCtx;
    } catch (e) { return null; }
  }

  function tone(ctx, freq, start, dur, vol) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'triangle';
    o.frequency.setValueAtTime(freq, start);
    g.gain.setValueAtTime(0.0001, start);
    g.gain.exponentialRampToValueAtTime(vol, start + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
    o.connect(g);
    g.connect(ctx.destination);
    o.start(start);
    o.stop(start + dur + 0.03);
  }

  // 一轮「叮咚叮咚」×3
  function playDingDongRound() {
    const ctx = getAudio();
    if (!ctx) return;
    const t0 = ctx.currentTime + 0.03;
    const notes = [987.77, 783.99, 987.77, 783.99];
    notes.forEach((f, i) => tone(ctx, f, t0 + i * 0.24, 0.22, 0.22));
  }

  const alarm = { active: false, rounds: 0 };

  function playAlarmRound() {
    if (!alarm.active) return;
    alarm.rounds += 1;
    playDingDongRound();
    if (alarm.rounds < MAX_ROUNDS) {
      state.timer = setTimeout(playAlarmRound, ROUND_GAP_MS);
    } else {
      stopAlarm();
    }
  }

  function startAlarm() {
    if (!state.settings.sound) return;
    stopAlarm();
    alarm.active = true;
    alarm.rounds = 0;
    playAlarmRound();
  }

  function stopAlarm() {
    alarm.active = false;
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
  }

  // ---------------------------------------------------------------- 桌面通知

  function requestNotifyPermission() {
    try {
      if (!('Notification' in window)) return;
      if (Notification.permission === 'default') Notification.requestPermission().catch(() => {});
    } catch (e) { /* ignore */ }
  }

  function sendNotification(title, body, tag, onClick) {
    if (!state.settings.notify) return;
    try {
      if (!('Notification' in window) || Notification.permission !== 'granted') return;
      const icon = /^https?:/.test(location.protocol) ? `${location.origin}/brand/logo-192.png` : undefined;
      const n = new Notification(title, { body, tag, icon });
      n.onclick = () => {
        try { window.focus(); n.close(); } catch (e) { /* ignore */ }
        if (onClick) onClick();
      };
      setTimeout(() => { try { n.close(); } catch (e) { /* ignore */ } }, 15000);
    } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------- 抓取

  function fetchItemHtml(itemId) {
    const url = `${location.origin}/item/${encodeURIComponent(itemId)}?sale_sort=new`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    return fetch(url, {
      credentials: 'same-origin',
      headers: { Accept: 'text/html' },
      cache: 'no-store',
      signal: ctrl.signal,
    }).then((res) => {
      if (res.url && /\/login(\b|\/|\?|$)/.test(res.url)) {
        throw new Error('登录已失效，请重新登录');
      }
      if (!res.ok) {
        if (res.status === 429) throw new Error('刷新太频繁（429），稍后再试');
        if (res.status === 403) throw new Error('没有权限（403）');
        throw new Error(`请求失败（HTTP ${res.status}）`);
      }
      return res.text();
    }).then((html) => {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const hasSale = !!doc.querySelector('#on-sale') || !!doc.querySelector('div[data-seller]');
      if (!hasSale) {
        const t = clean(doc.title || '');
        if (/登录|login/i.test(t)) throw new Error('登录已失效，请重新登录');
        throw new Error('页面结构异常，可能站点改版');
      }
      return doc;
    }).catch((err) => {
      if (err && err.name === 'AbortError') throw new Error('请求超时');
      throw err;
    }).finally(() => clearTimeout(timer));
  }

  // ---------------------------------------------------------------- 检查

  function humanErr(err) {
    const m = String((err && err.message) || err || '未知错误');
    if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return '网络错误';
    return m;
  }

  function pushNewListings(found, blockedPrice, blockedStale, blockedPriceVals) {
    const now = Date.now();
    for (const n of found) {
      const entry = {
        id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
        key: n.key, price: n.price, seller: n.seller, store: n.store,
        location: n.location, listedAgo: n.listedAgo, status: n.status,
        statusText: n.statusText, sellerUrl: n.sellerUrl || '', foundAt: now,
        itemId: n.itemId, itemName: n.itemName,
      };
      state.cards.unshift(entry);
      state.history.unshift(entry);
    }
    if (found.length) {
      state.cards = state.cards.slice(0, MAX_CARDS);
      state.history = state.history.slice(0, MAX_HISTORY);
      saveHistory();
    }

    const bits = [];
    if (found.length) bits.push(`发现 ${found.length} 条新上架`);
    if (blockedPrice) {
      const priceHint = blockedPriceVals && blockedPriceVals.size === 1 ? ` ${fmtMoney([...blockedPriceVals][0])}` : '';
      bits.push(`${blockedPrice} 条高于价格上限${priceHint} 未通知`);
    }
    if (blockedStale) bits.push(`${blockedStale} 条「可能已被买走」未通知`);
    if (bits.length) state.msg = bits.join('，');

    if (!found.length) return;

    startAlarm();
    const label = (n) => `${fmtMoney(n.price)} · ${n.seller}${n.store ? ' · ' + n.store : ''} · ${n.location || '位置未知'}${n.listedAgo ? ' · 上架 ' + n.listedAgo : ''}${n.status === 'stale' ? '（可能已被买走）' : ''}`;

    // 按物品分组发桌面通知
    const groups = new Map();
    for (const n of found) {
      const k = String(n.itemId || '');
      if (!groups.has(k)) groups.set(k, { name: n.itemName || `物品 ${k}`, list: [] });
      groups.get(k).list.push(n);
    }
    for (const g of groups.values()) {
      if (g.list.length <= 3) {
        for (const n of g.list) {
          sendNotification(`🔔 ${g.name} 新上架 ${fmtMoney(n.price)}`, label(n), n.key, () => locateListing(n));
        }
      } else {
        const body = g.list.slice(0, 3).map(label).join('\n') + `\n…共 ${g.list.length} 条`;
        sendNotification(`🔔 ${g.name} 新上架 ×${g.list.length}`, body, `mdh-batch-${now}-${g.list[0].itemId || ''}`, () => {
          const first = g.list[0];
          if (first) locateListing(first);
        });
      }
    }
  }

  // 一轮检查：逐个物品拉取物品页 HTML，和各自上一轮的 key 集合对比
  async function check(opts) {
    opts = opts || {};
    if (state.checking) return;
    if (!state.monitors.length) {
      state.msg = '监控列表为空：在设置里添加物品 ID，或打开一个物品页自动加入';
      render();
      return;
    }
    state.checking = true;
    state.lastError = '';
    publishShared();
    render();

    const baselineAll = !!opts.baseline;
    const monitors = state.monitors.slice();
    const found = [];
    const blockedPriceVals = new Set();
    const baselineBits = [];
    let blockedPrice = 0;
    let blockedStale = 0;
    let anyErr = '';
    let namesChanged = false;

    try {
      for (let i = 0; i < monitors.length; i++) {
        const m = monitors[i];
        if (i > 0) await sleep(250);
        try {
          const doc = await fetchItemHtml(m.id);
          const rows = parseListingsFromDoc(doc);
          const meta = parseMeta(doc, rows);
          m.listings = rows;
          m.total = meta.total;
          m.meta = meta;
          if (meta.name && meta.name !== m.name) {
            m.name = meta.name;
            if (m.id === state.itemId) state.itemName = meta.name;
            const it = state.settings.items.find((x) => x.id === m.id);
            if (it && it.name !== meta.name) { it.name = meta.name; namesChanged = true; }
          }
          const keys = new Set(rows.map((r) => r.key));
          const isBase = baselineAll || m.prevKeys === null;
          const newOnes = isBase ? [] : rows.filter((r) => !m.prevKeys.has(r.key));
          m.prevKeys = keys;
          m.lastCheckAt = Date.now();
          m.lastError = '';

          if (isBase) {
            baselineBits.push(monitors.length > 1 ? `${m.name || '物品 ' + m.id} ${rows.length} 条` : `当前在售 ${rows.length} 条`);
          } else if (newOnes.length) {
            const pmax = effectivePmax(m);
            for (const n of newOnes) {
              if (pmax != null && n.price > pmax) { blockedPrice += 1; blockedPriceVals.add(pmax); continue; }
              if (state.settings.onlyConfirmed && n.status === 'stale') { blockedStale += 1; continue; }
              found.push(Object.assign({}, n, { itemId: m.id, itemName: m.name || `物品 ${m.id}` }));
            }
          }
        } catch (err) {
          m.lastCheckAt = Date.now();
          m.lastError = humanErr(err);
          if (!anyErr) anyErr = monitors.length > 1 ? `${m.name || '物品 ' + m.id}：${m.lastError}` : m.lastError;
        }
      }

      state.lastError = anyErr;
      state.lastCheckAt = Math.max(0, ...monitors.map((m) => m.lastCheckAt || 0));

      if (found.length || blockedPrice || blockedStale) {
        state.msg = '';
        pushNewListings(found, blockedPrice, blockedStale, blockedPriceVals);
        if (baselineBits.length) state.msg = `${state.msg}；基线已建立：${baselineBits.join('，')}`;
      } else if (baselineBits.length) {
        state.msg = `基线已建立：${baselineBits.join('，')}`;
      } else if (!anyErr) {
        state.msg = state.settings.enabled ? '本轮没有新上架' : '';
      }
    } finally {
      // 检查期间如果设置里增删了物品，把本轮结果按 id 写回当前 monitors
      for (const m of monitors) {
        const live = state.monitors.find((x) => x.id === m.id);
        if (live && live !== m) {
          live.listings = m.listings; live.total = m.total; live.meta = m.meta;
          live.prevKeys = m.prevKeys; live.lastCheckAt = m.lastCheckAt; live.lastError = m.lastError;
          if (m.name) live.name = m.name;
        }
      }
      if (namesChanged) persistSettings();
      state.checking = false;
      scheduleNext();
      publishShared();
      render();
    }
  }

  function scheduleNext() {
    if (state.settings.enabled) {
      state.nextCheckAt = Date.now() + state.settings.interval * 1000;
      startTicker();
    } else {
      state.nextCheckAt = 0;
      stopTicker();
    }
  }

  // ---------------------------------------------------------------- 计时器（Worker 优先，后台不易被降频）

  const ticker = (() => {
    let worker = null;
    let iv = null;
    let onTick = null;

    function stop() {
      if (worker) {
        try { worker.postMessage('stop'); worker.terminate(); } catch (e) { /* ignore */ }
        worker = null;
      }
      if (iv) { clearInterval(iv); iv = null; }
    }

    function start(fn) {
      onTick = fn;
      stop();
      try {
        const src = "let t=null;onmessage=function(e){if(e.data==='start'){clearInterval(t);t=setInterval(function(){postMessage(1)},1000)}else{clearInterval(t);t=null}}";
        const blob = new Blob([src], { type: 'text/javascript' });
        worker = new Worker(URL.createObjectURL(blob));
        worker.onmessage = () => { if (onTick) onTick(); };
        worker.onerror = () => { stop(); iv = setInterval(() => { if (onTick) onTick(); }, 1000); };
        worker.postMessage('start');
      } catch (e) {
        worker = null;
        iv = setInterval(() => { if (onTick) onTick(); }, 1000);
      }
    }

    return { start, stop };
  })();

  function onTick() {
    state.tickCount += 1;
    if (state.tickCount % 2 === 0) {
      refreshLeadership();
      const sh = readJSON(LS_SHARED, null);
      if (sh && sh.rev !== state.lastSharedRev) applyShared(sh, false);
    }
    if (els) els.status.textContent = statusText();
    // 只有主标签页跑自动轮询，其余标签页通过 localStorage 同步结果
    if (state.settings.enabled && state.isLeader && !state.checking && state.nextCheckAt && Date.now() >= state.nextCheckAt) {
      check();
    }
  }

  function startTicker() {
    ticker.start(onTick);
  }
  function stopTicker() {
    ticker.stop();
  }

  // ---------------------------------------------------------------- 开启 / 暂停

  async function enableMonitor() {
    state.settings.enabled = true;
    persistSettings();
    claimLeadership();
    getAudio();
    requestNotifyPermission();
    state.msg = `已开启监控，正在读取 ${state.monitors.length} 个物品的在售列表…`;
    state.nextCheckAt = Date.now() + state.settings.interval * 1000;
    startTicker();
    publishShared();
    render();
    await check({ baseline: true });
  }

  function disableMonitor() {
    state.settings.enabled = false;
    persistSettings();
    stopAlarm();
    state.nextCheckAt = 0;
    state.msg = '已暂停监控';
    publishShared();
    render();
  }

  function testNotify() {
    getAudio();
    requestNotifyPermission();
    if (state.settings.sound) playDingDongRound();
    sendNotification('🔔 测试通知 · 大富豪新上架监控', '有新上架时会这样提醒你（示例：15,000 · GEFFEN · WELCOME · 1线 · 自由市场14洞）', 'mdh-test', () => {});
    state.msg = '已发送测试通知';
    render();
  }

  // ---------------------------------------------------------------- 定位页面行

  function findRowEl(n) {
    const rows = [...document.querySelectorAll('div[data-seller]')];
    let byPrice = null;
    for (const r of rows) {
      const p = parseRowEl(r);
      if (!p) continue;
      if (p.key === n.key) return r;
      if (!byPrice && p.seller === n.seller && p.price === n.price) byPrice = r;
    }
    return byPrice;
  }

  // 页面上还没刷新出这条挂单时，按站点结构临时插到「在售」列表顶部（刷新页面后消失）
  function injectListingRow(n) {
    const root = findOnSaleRoot(document);
    const anyRow = root.querySelector('div[data-seller]');
    const container = anyRow ? anyRow.parentElement : null;
    if (!container) return null;

    for (const old of [...container.querySelectorAll('[data-mdh-injected="1"]')]) {
      const p = parseRowEl(old);
      if (p && p.key === n.key) old.remove();
    }

    const tagCls = n.status === 'confirmed' ? 'text-up' : 'text-sold';
    const el = h('div', {
      'data-seller': n.seller || '',
      'data-mdh-injected': '1',
      class: 'grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[8rem_minmax(0,1fr)_12rem] gap-x-3 gap-y-1.5 px-4 py-3 border-b border-ink-600/60 items-center',
    },
      h('span', { class: 'num font-semibold sm:row-span-2', text: fmtMoney(n.price) }),
      h('span', { class: 'text-xs text-paper-faint text-right sm:order-3', text: n.listedAgo ? `上架 ${n.listedAgo}` : '上架 刚刚' }),
      h('span', { class: 'col-span-2 sm:contents min-w-0 flex items-start gap-3' },
        h('span', { class: 'min-w-0 flex-1 sm:order-2 sm:row-span-2' },
          h('span', { class: 'block min-w-0 text-sm leading-relaxed' },
            h('span', { class: 'block text-paper' },
              n.location || '位置未知',
              h('span', { class: `ml-2 text-xs ${tagCls}`, text: '脚本发现 · 页面尚未刷新' })
            ),
            h('span', { class: 'flex flex-wrap items-baseline gap-x-4' },
              h('span', { class: 'min-w-0 break-words' },
                h('span', { class: 'text-xs text-paper-faint mr-1', text: '店名' }),
                h('span', { class: 'text-paper-dim', text: n.store || '—' })
              ),
              h('span', { class: 'min-w-0 break-all' },
                h('span', { class: 'text-xs text-paper-faint mr-1', text: '玩家' }),
                n.sellerUrl ? h('a', { href: n.sellerUrl, class: 'text-accent', text: n.seller }) : n.seller
              )
            )
          )
        )
      )
    );
    container.insertBefore(el, container.firstChild);
    return el;
  }

  function locateListing(n) {
    if (n.itemId && n.itemId !== state.itemId) {
      const url = `${location.origin}/item/${n.itemId}?sale_sort=new#on-sale`;
      const w = window.open(url, '_blank');
      if (w) { try { w.opener = null; } catch (e) { /* ignore */ } }
      else location.href = url;
      state.msg = `已在新标签页打开 ${n.itemName || '物品 #' + n.itemId}（当前页是另一个物品）`;
      render();
      return;
    }
    let row = findRowEl(n);
    let injected = false;
    if (!row) {
      row = injectListingRow(n);
      injected = !!row;
    }
    if (row) {
      row.scrollIntoView({ behavior: 'smooth', block: 'center' });
      row.classList.remove('mdh-flash');
      void row.offsetWidth;
      row.classList.add('mdh-flash');
      setTimeout(() => row.classList.remove('mdh-flash'), 3600);
      state.msg = injected
        ? `页面还没刷新，已把 ${n.seller} 的这条挂单临时插到「在售」列表顶部`
        : `已定位到 ${n.seller} 的挂单`;
      render();
    } else {
      const sec = document.getElementById('on-sale');
      if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
      state.msg = '当前页面的筛选结果里没有这条挂单，点页面上的「清除」筛选后再看';
      render();
    }
  }

  // ---------------------------------------------------------------- 面板

  let els = null;

  const CSS = `
#mdh-nm-panel, #mdh-nm-panel * { box-sizing: border-box; }
#mdh-nm-panel {
  position: fixed; z-index: 2147483000; right: 16px; bottom: 16px;
  width: 372px; max-width: calc(100vw - 24px); max-height: min(78vh, 760px);
  display: flex; flex-direction: column;
  background: #0b1428; color: #e8eefa;
  border: 1px solid rgba(38,56,90,.95); border-radius: 16px;
  box-shadow: 0 18px 48px rgba(0,0,0,.55), inset 0 1px rgba(255,255,255,.04);
  font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  overflow: hidden; text-align: left;
}
#mdh-nm-panel.is-min { width: auto; max-width: 300px; }
#mdh-nm-panel.is-min .mdh-body, #mdh-nm-panel.is-min .mdh-foot { display: none; }
#mdh-nm-panel.is-drag { user-select: none; }
#mdh-nm-panel .mdh-head {
  display: flex; align-items: center; gap: 8px; padding: 10px 10px 10px 12px;
  background: linear-gradient(180deg, #101c36, #0c1730);
  border-bottom: 1px solid rgba(38,56,90,.8);
  cursor: grab; user-select: none; touch-action: none;
}
#mdh-nm-panel.is-drag .mdh-head { cursor: grabbing; }
#mdh-nm-panel.is-min .mdh-head { border-bottom: 0; cursor: pointer; }
#mdh-nm-panel .mdh-dot { width: 8px; height: 8px; border-radius: 50%; background: #3a4b6e; flex: 0 0 auto; }
#mdh-nm-panel .mdh-dot.is-on { background: #4cde80; box-shadow: 0 0 8px rgba(76,222,128,.7); }
#mdh-nm-panel .mdh-dot.is-warn { background: #ffb454; box-shadow: 0 0 8px rgba(255,180,84,.7); }
#mdh-nm-panel .mdh-title { min-width: 0; flex: 1; display: flex; flex-direction: column; line-height: 1.25; }
#mdh-nm-panel .mdh-title b { font-size: 13px; font-weight: 700; color: #e8eefa; white-space: nowrap; }
#mdh-nm-panel .mdh-title span { font-size: 11px; color: #8090b2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#mdh-nm-panel .mdh-ico {
  flex: 0 0 auto; width: 26px; height: 26px; padding: 0; margin: 0;
  display: inline-flex; align-items: center; justify-content: center;
  background: transparent; color: #a8b6d2; border: 1px solid rgba(38,56,90,.95); border-radius: 999px;
  font: 12px/1 inherit; cursor: pointer;
}
#mdh-nm-panel .mdh-ico:hover { color: #ffc44a; border-color: rgba(255,196,74,.6); }
#mdh-nm-panel .mdh-body { padding: 10px 12px; overflow: auto; flex: 1 1 auto; min-height: 0; }
#mdh-nm-panel .mdh-status { font-size: 12px; color: #a8b6d2; }
#mdh-nm-panel .mdh-status.is-err { color: #f87171; }
#mdh-nm-panel .mdh-meta { font-size: 11px; color: #8090b2; margin-top: 3px; }
#mdh-nm-panel .mdh-msg { font-size: 12px; color: #ffc44a; margin-top: 5px; word-break: break-word; }
#mdh-nm-panel .mdh-cards { display: flex; flex-direction: column; gap: 8px; margin-top: 9px; }
#mdh-nm-panel .mdh-card {
  background: #0f1a33; border: 1px solid rgba(38,56,90,.9); border-radius: 12px;
  padding: 9px 10px; cursor: pointer; transition: border-color .15s, background .15s;
}
#mdh-nm-panel .mdh-card:hover { border-color: rgba(255,196,74,.65); background: #12203d; }
#mdh-nm-panel .mdh-card-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
#mdh-nm-panel .mdh-price { font: 700 17px/1.2 SF Mono, Menlo, Consolas, ui-monospace, monospace; color: #ffc44a; }
#mdh-nm-panel .mdh-tag { font-size: 11px; padding: 1px 6px; border-radius: 999px; border: 1px solid transparent; white-space: nowrap; }
#mdh-nm-panel .mdh-tag.mdh-ok { color: #4cde80; background: rgba(76,222,128,.12); border-color: rgba(76,222,128,.35); }
#mdh-nm-panel .mdh-tag.mdh-warn { color: #ffb454; background: rgba(255,180,84,.12); border-color: rgba(255,180,84,.35); }
#mdh-nm-panel .mdh-tag.mdh-unk { color: #a8b6d2; background: rgba(168,182,210,.1); border-color: rgba(168,182,210,.3); }
#mdh-nm-panel .mdh-ago { margin-left: auto; font-size: 11px; color: #8090b2; white-space: nowrap; }
#mdh-nm-panel .mdh-card-mid { display: flex; align-items: baseline; gap: 8px; margin-top: 5px; flex-wrap: wrap; }
#mdh-nm-panel .mdh-seller { font-weight: 700; color: #e8eefa; word-break: break-all; }
#mdh-nm-panel .mdh-store { font-size: 12px; color: #a8b6d2; word-break: break-all; }
#mdh-nm-panel .mdh-loc { font-size: 12px; color: #a8b6d2; margin-top: 2px; }
#mdh-nm-panel .mdh-card-time { font-size: 11px; color: #8090b2; margin-top: 3px; }
#mdh-nm-panel .mdh-empty { padding: 18px 6px 8px; text-align: center; font-size: 12px; color: #8090b2; }
#mdh-nm-panel .mdh-foot {
  display: flex; gap: 6px; padding: 9px 10px; flex-wrap: wrap;
  border-top: 1px solid rgba(38,56,90,.8); background: rgba(9,16,33,.6);
}
#mdh-nm-panel .mdh-btn {
  flex: 1 1 auto; padding: 7px 8px; border-radius: 10px; border: 1px solid rgba(38,56,90,.95);
  background: #0f1a33; color: #e8eefa; font: 12px/1.2 inherit; cursor: pointer; white-space: nowrap;
}
#mdh-nm-panel .mdh-btn:hover { border-color: rgba(255,196,74,.6); color: #ffc44a; }
#mdh-nm-panel .mdh-btn:disabled { opacity: .55; cursor: default; }
#mdh-nm-panel .mdh-btn.mdh-primary { background: #ffc44a; color: #08101e; border-color: transparent; font-weight: 700; }
#mdh-nm-panel .mdh-btn.mdh-primary:hover { filter: brightness(1.06); color: #08101e; }
#mdh-nm-panel .mdh-hist-head { display: flex; align-items: center; gap: 8px; font-size: 12px; color: #a8b6d2; }
#mdh-nm-panel .mdh-hist-head .mdh-btn { flex: 0 0 auto; padding: 4px 8px; }
#mdh-nm-panel .mdh-row { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; }
#mdh-nm-panel .mdh-label { font-size: 12px; color: #cbd6ea; }
#mdh-nm-panel .mdh-hint { font-size: 11px; color: #8090b2; }
#mdh-nm-panel .mdh-field {
  width: 100%; background: #081226; border: 1px solid rgba(38,56,90,.95); color: #e8eefa;
  border-radius: 8px; padding: 6px 8px; font: 13px/1.3 inherit; outline: none;
}
#mdh-nm-panel .mdh-field:focus { border-color: #ffc44a; }
#mdh-nm-panel .mdh-check { display: flex; align-items: center; gap: 6px; font-size: 12px; color: #cbd6ea; margin-bottom: 8px; cursor: pointer; }
#mdh-nm-panel .mdh-set-foot { display: flex; gap: 6px; margin-top: 4px; }
#mdh-nm-panel .mdh-set-msg { font-size: 12px; color: #f87171; min-height: 16px; margin-top: 4px; }
#mdh-nm-panel .mdh-items { display: flex; flex-direction: column; gap: 6px; }
#mdh-nm-panel .mdh-item {
  display: flex; align-items: center; gap: 6px; background: #0f1a33;
  border: 1px solid rgba(38,56,90,.9); border-radius: 10px; padding: 5px 7px;
}
#mdh-nm-panel .mdh-item-main { min-width: 0; flex: 1; display: flex; flex-direction: column; line-height: 1.25; }
#mdh-nm-panel .mdh-item-name { font-size: 12px; color: #e8eefa; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#mdh-nm-panel .mdh-item-sub { font-size: 11px; color: #8090b2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#mdh-nm-panel .mdh-item-pmax { width: 88px; flex: 0 0 auto; padding: 4px 6px; font-size: 12px; }
#mdh-nm-panel .mdh-item-x {
  flex: 0 0 auto; width: 22px; height: 22px; padding: 0; display: inline-flex; align-items: center; justify-content: center;
  border-radius: 999px; border: 1px solid rgba(38,56,90,.95); background: transparent; color: #8090b2; font: 13px/1 inherit; cursor: pointer;
}
#mdh-nm-panel .mdh-item-x:hover { color: #f87171; border-color: rgba(248,113,113,.6); }
#mdh-nm-panel .mdh-add { display: flex; gap: 6px; }
#mdh-nm-panel .mdh-add .mdh-field { flex: 1; min-width: 0; }
#mdh-nm-panel .mdh-add .mdh-btn { flex: 0 0 auto; padding: 6px 12px; }
#mdh-nm-panel .mdh-card-item { font-size: 11px; color: #ffc44a; margin-top: 4px; word-break: break-all; }
@keyframes mdh-flash {
  0%, 100% { box-shadow: inset 0 0 0 2px transparent; }
  20%, 60% { box-shadow: inset 0 0 0 2px #ffc44a; background: rgba(255,196,74,.08); border-radius: 8px; }
}
.mdh-flash { animation: mdh-flash 1.6s ease-in-out 2; }
`;

  function injectStyle() {
    if (document.getElementById('mdh-nm-style')) return;
    const st = document.createElement('style');
    st.id = 'mdh-nm-style';
    st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, String(v));
      }
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  function buildPanel() {
    const panel = h('div', { id: 'mdh-nm-panel', 'data-el': 'panel' });

    const head = h('div', { class: 'mdh-head', 'data-el': 'head' },
      h('span', { class: 'mdh-dot', 'data-el': 'dot' }),
      h('div', { class: 'mdh-title' },
        h('b', { text: '新上架监控' }),
        h('span', { 'data-el': 'itemName', text: '' })
      ),
      h('button', { class: 'mdh-ico', 'data-el': 'btnMute', type: 'button', title: '提示音开关' }, '🔊'),
      h('button', { class: 'mdh-ico', 'data-el': 'btnSettings', type: 'button', title: '设置' }, '⚙'),
      h('button', { class: 'mdh-ico', 'data-el': 'btnMin', type: 'button', title: '最小化' }, '—')
    );

    const mainPage = h('div', { class: 'mdh-body', 'data-el': 'mainPage' },
      h('div', { class: 'mdh-status', 'data-el': 'status' }),
      h('div', { class: 'mdh-meta', 'data-el': 'meta' }),
      h('div', { class: 'mdh-msg', 'data-el': 'msg', hidden: true }),
      h('div', { class: 'mdh-cards', 'data-el': 'cards' }),
      h('div', { class: 'mdh-empty', 'data-el': 'empty', text: '还没有新上架。开启监控后，有新挂单会在这里提示。' })
    );

    const histPage = h('div', { class: 'mdh-body', 'data-el': 'histPage', hidden: true },
      h('div', { class: 'mdh-hist-head' },
        h('span', { text: '推送历史' }),
        h('span', { 'data-el': 'histCount' }),
        h('button', { class: 'mdh-btn', 'data-el': 'btnHistBack', type: 'button', text: '返回' }),
        h('button', { class: 'mdh-btn', 'data-el': 'btnClearHist', type: 'button', text: '清空' })
      ),
      h('div', { class: 'mdh-cards', 'data-el': 'histCards' })
    );

    const setPage = h('div', { class: 'mdh-body', 'data-el': 'setPage', hidden: true },
      h('div', { class: 'mdh-row' },
        h('label', { class: 'mdh-label', text: '监控的物品' }),
        h('div', { class: 'mdh-items', 'data-el': 'itemList' }),
        h('div', { class: 'mdh-add' },
          h('input', { class: 'mdh-field', 'data-el': 'addItemInput', type: 'text', placeholder: '物品 ID 或链接，如 69 或 /item/69' }),
          h('button', { class: 'mdh-btn', 'data-el': 'btnAddItem', type: 'button', text: '添加' })
        ),
        h('span', { class: 'mdh-hint', text: '所有标签页共用这份清单，卡片与状态实时同步（只由一个标签页负责定时抓取，不重复消耗刷新次数）。打开物品页会自动加入该物品；点 × 移除后不再监控。每多一个物品每轮多拉一次页面（站点今日共 1,500 次）。' }),
        h('div', { class: 'mdh-set-msg', 'data-el': 'itemMsg' })
      ),
      h('div', { class: 'mdh-row' },
        h('label', { class: 'mdh-label', text: '检查间隔（秒）' }),
        h('input', { class: 'mdh-field', 'data-el': 'setInterval', type: 'number', min: '10', max: '3600', step: '1' }),
        h('span', { class: 'mdh-hint', text: '10–3600 秒。站点每天刷新次数有限（1,500 次），间隔别设太短。' })
      ),
      h('div', { class: 'mdh-row' },
        h('label', { class: 'mdh-label', text: '价格上限' }),
        h('input', { class: 'mdh-field', 'data-el': 'setPmax', type: 'text', placeholder: '不限（支持 16000 / 16k / 1.6万）' }),
        h('span', { class: 'mdh-hint', text: '只通知单价不高于上限的新上架；留空 = 不限。' })
      ),
      h('label', { class: 'mdh-check' },
        h('input', { 'data-el': 'setOnlyConfirmed', type: 'checkbox' }),
        h('span', { text: '只提醒「确认还在」的挂单（跳过「可能已被买走」）' })
      ),
      h('label', { class: 'mdh-check' },
        h('input', { 'data-el': 'setNotify', type: 'checkbox' }),
        h('span', { text: '弹浏览器桌面通知' })
      ),
      h('div', { class: 'mdh-set-foot' },
        h('button', { class: 'mdh-btn mdh-primary', 'data-el': 'setSave', type: 'button', text: '保存' }),
        h('button', { class: 'mdh-btn', 'data-el': 'setClose', type: 'button', text: '收起' })
      ),
      h('div', { class: 'mdh-set-msg', 'data-el': 'setMsg' })
    );

    const foot = h('div', { class: 'mdh-foot', 'data-el': 'foot' },
      h('button', { class: 'mdh-btn mdh-primary', 'data-el': 'btnToggle', type: 'button', text: '▶ 开启监控' }),
      h('button', { class: 'mdh-btn', 'data-el': 'btnCheck', type: 'button', text: '立即检查' }),
      h('button', { class: 'mdh-btn', 'data-el': 'btnTest', type: 'button', text: '测试通知' }),
      h('button', { class: 'mdh-btn', 'data-el': 'btnHist', type: 'button', text: '历史' })
    );

    panel.append(head, mainPage, histPage, setPage, foot);
    (document.body || document.documentElement).appendChild(panel);

    els = { panel, head, mainPage, histPage, setPage, foot };
    panel.querySelectorAll('[data-el]').forEach((n) => { els[n.dataset.el] = n; });
    els.cardList = els.cards;

    bindEvents();
    applyGeom();
  }

  function bindEvents() {
    els.btnToggle.addEventListener('click', () => {
      if (state.settings.enabled) disableMonitor();
      else enableMonitor();
    });
    els.btnCheck.addEventListener('click', () => { check({}); });
    els.btnTest.addEventListener('click', () => testNotify());

    els.btnMute.addEventListener('click', () => {
      state.settings.sound = !state.settings.sound;
      if (!state.settings.sound) stopAlarm();
      else if (!alarm.active) playDingDongRound();
      persistSettings();
      render();
    });

    els.btnSettings.addEventListener('click', () => {
      if (!els.setPage.hidden) closeSettings();
      else openSettings();
    });
    els.btnMin.addEventListener('click', () => setMinimized(!state.settings.minimized));

    els.setSave.addEventListener('click', () => saveSettingsForm());
    els.setClose.addEventListener('click', () => closeSettings());

    els.btnAddItem.addEventListener('click', () => addDraftItem());
    els.addItemInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); addDraftItem(); }
    });
    els.itemList.addEventListener('click', (e) => {
      const b = e.target.closest('[data-item-remove]');
      if (!b) return;
      collectDraftPmax();
      const id = b.dataset.itemRemove;
      state.draftItems = (state.draftItems || []).filter((x) => x.id !== id);
      els.itemMsg.textContent = '';
      renderItemRows();
    });

    els.btnHist.addEventListener('click', () => {
      if (!els.histPage.hidden) closeHistory();
      else openHistory();
    });
    els.btnHistBack.addEventListener('click', () => closeHistory());
    els.btnClearHist.addEventListener('click', () => {
      state.history = [];
      saveHistory();
      state.msg = '推送历史已清空';
      render();
    });

    // 点标题栏（最小化状态）展开
    els.head.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      if (state.settings.minimized) setMinimized(false);
    });

    // 点击页面任意处 / 按键 停止响铃
    const stop = () => { if (alarm.active) { stopAlarm(); writeJSON(LS_STOP_ALARM, { ts: Date.now() }); } };
    document.addEventListener('pointerdown', stop, true);
    document.addEventListener('keydown', stop, true);

    // 拖动
    let drag = null;
    els.head.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      if (state.settings.minimized) return;
      const r = els.panel.getBoundingClientRect();
      drag = { id: e.pointerId, dx: e.clientX - r.left, dy: e.clientY - r.top, w: r.width };
      try { els.head.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      els.panel.classList.add('is-drag');
      e.preventDefault();
    });
    els.head.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const left = Math.max(4, Math.min(e.clientX - drag.dx, innerWidth - Math.min(drag.w, 120) - 4));
      const top = Math.max(4, Math.min(e.clientY - drag.dy, innerHeight - 44));
      els.panel.style.left = `${left}px`;
      els.panel.style.top = `${top}px`;
      els.panel.style.right = 'auto';
      els.panel.style.bottom = 'auto';
    });
    const endDrag = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      els.panel.classList.remove('is-drag');
      const r = els.panel.getBoundingClientRect();
      els.panel.style.left = '';
      els.panel.style.top = '';
      state.settings.geom = {
        right: Math.max(4, Math.round(innerWidth - r.right)),
        bottom: Math.max(4, Math.round(innerHeight - r.bottom)),
      };
      persistSettings();
      applyGeom();
    };
    els.head.addEventListener('pointerup', endDrag);
    els.head.addEventListener('pointercancel', endDrag);

    window.addEventListener('resize', () => applyGeom());

    // Esc 关闭设置 / 历史页
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!els.setPage.hidden) closeSettings();
      else if (!els.histPage.hidden) closeHistory();
    });
  }

  function applyGeom() {
    if (!els) return;
    const g = state.settings.geom;
    if (g) {
      const right = Math.max(4, Math.min(g.right, Math.max(4, innerWidth - 120)));
      const bottom = Math.max(4, Math.min(g.bottom, Math.max(4, innerHeight - 44)));
      els.panel.style.right = `${right}px`;
      els.panel.style.bottom = `${bottom}px`;
    } else {
      els.panel.style.right = '';
      els.panel.style.bottom = '';
    }
  }

  function setMinimized(v) {
    state.settings.minimized = !!v;
    persistSettings();
    render();
  }

  function renderItemRows() {
    if (!els || !els.itemList) return;
    const list = els.itemList;
    list.textContent = '';
    for (const it of state.draftItems || []) {
      const isCur = it.id === state.itemId;
      list.appendChild(h('div', { class: 'mdh-item', dataset: { item: it.id } },
        h('div', { class: 'mdh-item-main' },
          h('span', { class: 'mdh-item-name', text: it.name || ('物品 #' + it.id) }),
          h('span', { class: 'mdh-item-sub', text: '#' + it.id + (isCur ? ' · 当前页' : '') })
        ),
        h('input', { class: 'mdh-field mdh-item-pmax', type: 'text', placeholder: '价≤ 跟随全局', value: it.pmax || '', dataset: { itemPmax: it.id } }),
        h('button', { class: 'mdh-item-x', type: 'button', title: '移除', dataset: { itemRemove: it.id } }, '×')
      ));
    }
  }

  function collectDraftPmax() {
    if (!els || !els.itemList || !state.draftItems) return;
    els.itemList.querySelectorAll('[data-item-pmax]').forEach((inp) => {
      const it = state.draftItems.find((x) => x.id === inp.dataset.itemPmax);
      if (it) it.pmax = String(inp.value || '').trim();
    });
  }

  function addDraftItem() {
    collectDraftPmax();
    els.itemMsg.textContent = '';
    const raw = String(els.addItemInput.value || '').trim();
    const id = normalizeItemId(raw);
    if (!id) { els.itemMsg.textContent = '填物品 ID（如 69）或物品页链接'; return; }
    if ((state.draftItems || []).some((x) => x.id === id)) {
      els.itemMsg.textContent = id === state.itemId ? '当前页的物品已在列表里' : `物品 #${id} 已在列表里`;
      return;
    }
    const it = { id, name: '', pmax: '' };
    state.draftItems.push(it);
    els.addItemInput.value = '';
    renderItemRows();
    // 拉一次物品页拿名字（不建立基线）
    fetchItemHtml(id).then((doc) => {
      const rows = parseListingsFromDoc(doc);
      const meta = parseMeta(doc, rows);
      if (meta.name && state.draftItems && state.draftItems.indexOf(it) >= 0) {
        it.name = meta.name;
        renderItemRows();
      }
    }).catch(() => {});
  }

  function openSettings() {
    els.setInterval.value = String(state.settings.interval);
    els.setPmax.value = state.settings.pmax || '';
    els.setOnlyConfirmed.checked = !!state.settings.onlyConfirmed;
    els.setNotify.checked = !!state.settings.notify;
    els.setMsg.textContent = '';
    els.itemMsg.textContent = '';
    els.addItemInput.value = '';
    state.draftItems = state.settings.items.map((x) => Object.assign({}, x));
    renderItemRows();
    els.setPage.hidden = false;
    els.mainPage.hidden = true;
    els.histPage.hidden = true;
    els.btnSettings.title = '收起设置';
  }

  function closeSettings() {
    els.setPage.hidden = true;
    els.mainPage.hidden = false;
    els.btnSettings.title = '设置';
    state.draftItems = null;
    render();
  }

  function openHistory() {
    els.histPage.hidden = false;
    els.mainPage.hidden = true;
    els.setPage.hidden = true;
    render();
  }

  function closeHistory() {
    els.histPage.hidden = true;
    els.mainPage.hidden = false;
    render();
  }

  function saveSettingsForm() {
    const iv = Math.round(Number(els.setInterval.value));
    if (!Number.isFinite(iv) || iv < 10 || iv > 3600) {
      els.setMsg.textContent = '检查间隔请填 10–3600 秒之间的整数';
      return;
    }
    const raw = String(els.setPmax.value || '').trim();
    let num = null;
    if (raw) {
      num = parseMoney(raw);
      if (!Number.isFinite(num) || num < 1) {
        els.setMsg.textContent = '价格上限看不懂，填 16000 / 16k / 1.6万 这种；留空 = 不限';
        return;
      }
    }
    collectDraftPmax();
    const draft = state.draftItems || [];
    for (const it of draft) {
      if (it.pmax) {
        const n = parseMoney(it.pmax);
        if (!Number.isFinite(n) || n < 1) {
          els.setMsg.textContent = `物品 #${it.id} 的价格上限看不懂（填 16000 / 16k / 1.6万 这种；留空 = 跟随全局）`;
          return;
        }
      }
    }
    state.settings.interval = iv;
    state.settings.pmax = raw;
    state.pmaxNum = num;
    state.settings.onlyConfirmed = !!els.setOnlyConfirmed.checked;
    state.settings.notify = !!els.setNotify.checked;
    state.settings.items = draft.map((x) => ({ id: x.id, name: x.name || '', pmax: x.pmax || '' }));
    persistSettings();
    syncMonitors();
    if (state.settings.enabled) state.nextCheckAt = Date.now() + iv * 1000;
    publishShared();
    closeSettings();
    state.msg = '设置已保存';
    render();
  }

  // ---------------------------------------------------------------- 渲染

  function statusText() {
    const multi = state.monitors.length > 1 ? `${state.monitors.length} 个物品 · ` : '';
    if (!state.settings.enabled) {
      return state.lastCheckAt ? `未开启 · ${multi}上次检查 ${fmtTime(state.lastCheckAt)}` : '未开启 · 点底部「开启监控」';
    }
    if (state.checking || state.remoteChecking) return `监控中 · ${multi}正在检查…`;
    if (state.lastError) return `监控中 · ${multi}检查失败：${state.lastError}`;
    if (!state.lastCheckAt) return `监控中 · ${multi}准备第一次检查…`;
    const remain = state.nextCheckAt ? Math.max(0, Math.ceil((state.nextCheckAt - Date.now()) / 1000)) : 0;
    return `监控中 · ${multi}上次 ${fmtTime(state.lastCheckAt)} · ${remain} 秒后检查`;
  }

  function metaText() {
    const cur = curMonitor();
    const meta = cur.meta || {};
    const parts = [];
    if (cur.total) parts.push(`在售 ${cur.total} 条`);
    if (meta.low) parts.push(`最低在售 ${meta.low}`);
    if (meta.normal) parts.push(`行情 ${meta.normal}`);
    if (meta.sold) parts.push(`24h 成交 ${meta.sold}`);
    return parts.join(' · ');
  }

  function cardEl(n, isHist) {
    const tagCls = n.status === 'confirmed' ? 'mdh-ok' : n.status === 'stale' ? 'mdh-warn' : 'mdh-unk';
    const tagText = n.status === 'confirmed' ? '确认还在' : n.status === 'stale' ? '可能已被买走' : '状态未知';
    const when = isHist
      ? `推送 ${fmtDateTime(n.foundAt)}`
      : `发现 ${fmtTime(n.foundAt)}`;
    const el = h('div', { class: 'mdh-card', dataset: { key: n.key || '' } },
      h('div', { class: 'mdh-card-top' },
        h('span', { class: 'mdh-price', text: fmtMoney(n.price) }),
        h('span', { class: `mdh-tag ${tagCls}`, text: tagText }),
        n.listedAgo ? h('span', { class: 'mdh-ago', text: `上架 ${n.listedAgo}` }) : null
      ),
      (n.itemName && (state.monitors.length > 1 || isHist)) ? h('div', { class: 'mdh-card-item', text: n.itemName }) : null,
      h('div', { class: 'mdh-card-mid' },
        h('span', { class: 'mdh-seller', text: n.seller || '未知卖家' }),
        n.store ? h('span', { class: 'mdh-store', text: n.store }) : null
      ),
      h('div', { class: 'mdh-loc', text: n.location || '位置未知' }),
      h('div', { class: 'mdh-card-time', text: when })
    );
    el.addEventListener('click', () => { stopAlarm(); locateListing(n); });
    return el;
  }

  function renderCards(container, list, isHist) {
    if (!container) return;
    container.textContent = '';
    for (const n of list) container.appendChild(cardEl(n, isHist));
  }

  function render() {
    if (!els) return;
    const s = state.settings;
    els.panel.classList.toggle('is-min', !!s.minimized);
    els.dot.className = `mdh-dot${s.enabled ? (state.lastError ? ' is-warn' : ' is-on') : ''}`;
    const titleText = state.monitors.length === 0 ? '未设置监控物品'
      : state.monitors.length === 1 ? (state.monitors[0].name || '物品 #' + state.monitors[0].id)
      : `共 ${state.monitors.length} 个物品`;
    els.itemName.textContent = titleText;
    els.itemName.title = state.monitors.map((m) => `${m.name || '物品'} (#${m.id})`).join('、') || titleText;
    els.btnMute.textContent = s.sound ? '🔊' : '🔇';
    els.btnMute.title = s.sound ? '提示音：开（点击静音）' : '提示音：关（点击开启）';
    els.btnMin.textContent = s.minimized ? '▢' : '—';
    els.btnMin.title = s.minimized ? '展开面板' : '最小化';
    els.btnToggle.textContent = s.enabled ? '⏸ 暂停监控' : '▶ 开启监控';
    els.btnToggle.classList.toggle('mdh-primary', !s.enabled);
    els.btnCheck.disabled = state.checking;
    els.btnCheck.textContent = state.checking ? '检查中…' : '立即检查';
    els.status.textContent = statusText();
    els.status.classList.toggle('is-err', !!state.lastError);
    els.meta.textContent = metaText();
    els.meta.hidden = !els.meta.textContent;
    els.msg.textContent = state.msg || '';
    els.msg.hidden = !state.msg;
    renderCards(els.cards, state.cards, false);
    els.empty.hidden = state.cards.length > 0;
    renderCards(els.histCards, state.history, true);
    els.histCount.textContent = state.history.length ? `（${state.history.length}）` : '';
    els.btnHist.textContent = state.history.length ? `历史 ${state.history.length}` : '历史';
  }

  // ---------------------------------------------------------------- 启动

  function init() {
    const m = location.pathname.match(/^\/item\/(\d+)/);
    if (!m) return;
    state.itemId = m[1];

    loadSettings();
    state.history = loadHistory();

    // 先用页面当前 DOM 作为展示与名称来源
    const domRows = parseListingsFromDoc(document);
    const domMeta = parseMeta(document, domRows);
    state.domRows = domRows;
    state.domMeta = domMeta;
    state.itemName = domMeta.name || clean(document.title || '').replace(/\s*[·\-|]\s*大富豪\s*$/, '');

    // 当前页物品自动并入共享监控清单（所有标签页共用同一份 settings.items）
    if (!state.settings.items.some((x) => x.id === state.itemId)) {
      state.settings.items.push({ id: state.itemId, name: state.itemName || '', pmax: '' });
      persistSettings();
    }
    syncMonitors();
    applyShared(readJSON(LS_SHARED, null), true);

    refreshLeadership();
    injectStyle();
    buildPanel();
    startTicker();
    window.addEventListener('storage', onStorage);
    window.addEventListener('pagehide', () => {
      if (state.isLeader) {
        try { localStorage.removeItem(LS_LEADER); } catch (e) { /* ignore */ }
      }
    });
    window.addEventListener('pageshow', (e) => { if (e.persisted) refreshLeadership(); });
    render();

    if (state.settings.enabled && state.isLeader) {
      // 恢复监控：沿用共享基线 diff（基线缺失的物品会自动补基线），卡片保留不重复提醒
      state.nextCheckAt = Date.now() + 400;
      check({ baseline: false });
    }

    window.__mdhNM = {
      version: VERSION,
      get state() {
        const cur = curMonitor();
        return {
          itemId: state.itemId,
          itemName: state.itemName,
          enabled: state.settings.enabled,
          isLeader: state.isLeader,
          tabId: TAB_ID,
          checking: state.checking,
          lastCheckAt: state.lastCheckAt,
          lastError: state.lastError,
          nextCheckAt: state.nextCheckAt,
          total: cur.total || 0,
          meta: Object.assign({}, cur.meta || {}),
          listings: (cur.listings || []).map((x) => Object.assign({}, x)),
          cards: state.cards.slice(),
          history: state.history.slice(),
          prevKeys: cur.prevKeys ? [...cur.prevKeys] : null,
          pmaxNum: state.pmaxNum,
          msg: state.msg,
          settings: JSON.parse(JSON.stringify(state.settings)),
          alarmActive: alarm.active,
          monitors: state.monitors.map((m) => ({
            id: m.id, name: m.name, pmax: m.pmax, fixed: m.id === state.itemId,
            total: m.total || 0, count: (m.listings || []).length,
            prevKeys: m.prevKeys ? [...m.prevKeys] : null,
            lastCheckAt: m.lastCheckAt || 0, lastError: m.lastError || '',
          })),
        };
      },
      check: (opts) => check(opts || {}),
      enable: () => enableMonitor(),
      disable: () => disableMonitor(),
      test: () => testNotify(),
      openSettings,
      closeSettings,
      openHistory,
      closeHistory,
      saveSettings: () => saveSettingsForm(),
      updateSettings(patch) {
        const p = patch || {};
        if (p.interval != null) p.interval = Math.min(3600, Math.max(10, Math.round(Number(p.interval) || 30)));
        if (p.pmax != null) {
          p.pmax = String(p.pmax);
          const n = p.pmax ? parseMoney(p.pmax) : null;
          state.pmaxNum = Number.isFinite(n) ? n : null;
        }
        if (p.items != null) p.items = normalizeItems(p.items);
        Object.assign(state.settings, p);
        if (p.items != null || p.pmax != null) syncMonitors();
        persistSettings();
        if (state.settings.enabled) state.nextCheckAt = Date.now() + state.settings.interval * 1000;
        publishShared();
        render();
      },
      parse(html) {
        const doc = new DOMParser().parseFromString(String(html), 'text/html');
        const rows = parseListingsFromDoc(doc);
        return { rows, meta: parseMeta(doc, rows) };
      },
      parseMoney,
      stopAlarm,
      resetGeom() {
        state.settings.geom = null;
        persistSettings();
        applyGeom();
      },
      resetAll() {
        try {
          localStorage.removeItem(LS_SETTINGS);
          localStorage.removeItem(LS_HISTORY);
          localStorage.removeItem(LS_SHARED);
          localStorage.removeItem(LS_LEADER);
        } catch (e) { /* ignore */ }
        state.cards = [];
        state.history = [];
        state.msg = '';
        state.lastError = '';
        state.lastCheckAt = 0;
        state.nextCheckAt = 0;
        state.remoteChecking = false;
        state.monitors = [];
        loadSettings();
        if (!state.settings.items.some((x) => x.id === state.itemId)) {
          state.settings.items.push({ id: state.itemId, name: state.itemName || '', pmax: '' });
        }
        syncMonitors();
        claimLeadership();
        render();
      },
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
