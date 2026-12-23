// ==UserScript==
// @name         大富豪 新上架监控
// @namespace    https://github.com/refanbanzhang/mesos-userscript
// @version      0.6.1
// @description  在 mxddfh.com 物品页监控在售挂单：多物品单标签页抓取、多标签页共享清单与同步卡片，发现新上架响铃 + 浏览器通知，支持价格上限过滤
// @match        https://mxddfh.com/*
// @match        https://www.mxddfh.com/*
// @match        https://*.mxddfh.com/*
// @updateURL    https://raw.githubusercontent.com/refanbanzhang/mesos-userscript/main/mxddfh-new-listing-monitor.user.js
// @downloadURL  https://raw.githubusercontent.com/refanbanzhang/mesos-userscript/main/mxddfh-new-listing-monitor.user.js
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';
  if (window.top !== window.self) return;

  const VERSION = '0.6.1';
  const LS_THEME = 'mw-nm-theme-v1';   // 与 mesos 新上架监控相同的面板配色键
  const LS_APPEAR = 'mw-nm-appearance-v1'; // 与 mesos 新上架监控相同的外观键：light（浅色，默认）/ dark（深色）/ auto（跟随系统）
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

  // 直接提取站点返回的店铺位置 SVG（不重画）：缩略图用 maps-thumb（懒加载属性是 data-href），
  // 大图用 <template> 里站点自带的 maps-full 高清 SVG（含红圈呼吸动画）。只把 data-href 补成绝对 href 并去掉多余空白。
  const XLINK_NS = 'http://www.w3.org/1999/xlink';
  function cleanSiteSvg(svgNode, baseOrigin) {
    if (!svgNode) return { svg: '', img: '' };
    const clone = svgNode.cloneNode(true);
    clone.querySelectorAll('script').forEach((s) => s.remove());
    for (const el of [clone, ...clone.querySelectorAll('*')]) {
      for (const a of [...el.attributes]) {
        if (/^on/i.test(a.name) || a.name.startsWith('x-') || a.name.startsWith('@')) el.removeAttribute(a.name);
      }
    }
    let img = '';
    clone.querySelectorAll('image').forEach((im) => {
      const rawHref = im.getAttribute('href') || im.getAttribute('xlink:href') || im.getAttribute('data-href') || '';
      let resolved = '';
      if (rawHref) {
        try {
          const u = new URL(rawHref, baseOrigin || location.origin);
          if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'data:') resolved = u.href;
        } catch (e) { /* ignore */ }
      }
      if (resolved) im.setAttribute('href', resolved);
      im.removeAttribute('data-href');
      im.removeAttribute('xlink:href');
      if (!img && resolved) img = resolved;
    });
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('width', '100%');
    clone.setAttribute('height', '100%');
    clone.removeAttribute('class');
    return { svg: clone.outerHTML.replace(/>\s+</g, '><'), img };
  }

  function parseRowMap(row, baseOrigin) {
    if (!row || !row.querySelectorAll) return null;
    let thumbSvg = null;
    const mapBtn = row.querySelector('button[aria-label*="在哪"]');
    if (mapBtn) thumbSvg = mapBtn.querySelector('svg');
    if (!thumbSvg) {
      for (const s of row.querySelectorAll('svg')) {
        if (s.querySelector('image') || (s.querySelector('rect') && s.querySelector('text'))) { thumbSvg = s; break; }
      }
    }
    if (!thumbSvg) return null;

    // 同一行里的 <template x-if="made"> 内是站点返回的高清大图 SVG（注意 template 里还可能嵌套 x-teleport 的 template）
    const deepSvgs = (root, out) => {
      if (!root || !root.querySelectorAll) return out;
      for (const s of root.querySelectorAll('svg')) out.push(s);
      for (const t of root.querySelectorAll('template')) if (t.content) deepSvgs(t.content, out);
      return out;
    };
    let fullSvg = null;
    for (const s of deepSvgs(row, [])) {
      if (s === thumbSvg) continue;
      const im = s.querySelector('image');
      const imHref = im ? (im.getAttribute('href') || im.getAttribute('data-href') || '') : '';
      if (/maps-full/.test(imHref) || s.querySelector('rect')) { fullSvg = s; if (/maps-full/.test(imHref)) break; }
    }

    const base = baseOrigin || location.origin;
    const t = cleanSiteSvg(thumbSvg, base);
    const f = fullSvg ? cleanSiteSvg(fullSvg, base) : t;
    if (!t.svg) return null;
    return { svg: t.svg, fullSvg: f.svg || t.svg, img: t.img, fullImg: f.img || t.img };
  }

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
      map: parseRowMap(row, location.origin),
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
      icon: clean(ds.icon || ''),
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
    s.geom = s.geom && Number.isFinite(s.geom.left) && Number.isFinite(s.geom.top)
      ? { left: s.geom.left, top: s.geom.top, width: s.geom.width || 760, height: s.geom.height || 0 } : null;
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
    } else if (e.key === LS_THEME) {
      loadTheme();
      applyTheme();
    } else if (e.key === LS_APPEAR) {
      loadAppearance();
      applyTheme();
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
        itemId: n.itemId, itemName: n.itemName, map: n.map || null,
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
          sendNotification(`🔔 ${g.name} 新上架 ${fmtMoney(n.price)}`, label(n), n.key, () => { locateListing(n); if (n.map) openMapPop(n); });
        }
      } else {
        const body = g.list.slice(0, 3).map(label).join('\n') + `\n…共 ${g.list.length} 条`;
        sendNotification(`🔔 ${g.name} 新上架 ×${g.list.length}`, body, `mdh-batch-${now}-${g.list[0].itemId || ''}`, () => {
          const first = g.list[0];
          if (first) { locateListing(first); if (first.map) openMapPop(first); }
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
    const nowPath = location.pathname + location.search;
    if (state.lastPath && nowPath !== state.lastPath) onUrlChange();
    if (state.tickCount % 2 === 0) {
      refreshLeadership();
      const sh = readJSON(LS_SHARED, null);
      if (sh && sh.rev !== state.lastSharedRev) applyShared(sh, false);
    }
    tickStatusUI();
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
        ),
        n.map ? h('span', { class: 'sm:order-4 sm:col-start-3 sm:justify-self-end col-span-2 sm:col-span-1' },
          h('span', {
            class: 'mdh-map-inject', title: '点击放大店铺位置图',
            style: 'display:block;width:192px;max-width:100%;border-radius:8px;overflow:hidden;border:1px solid rgba(255,255,255,.18);background:#0b1220;cursor:zoom-in',
            onclick: (e) => { e.preventDefault(); e.stopPropagation(); openMapPop(n); },
          }, mapSvgEl(n.map.svg))
        ) : null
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

  // ---------------------------------------------------------------- 界面（与 mesos 新上架监控同款视觉与交互）

  let els = null;
  let fabEl = null;
  let panelGeom = null;       // { left, top, width, height }；null = 默认右下角、自适应高度
  let zoomRestore = null;     // 最大化前的 panelGeom
  let themeColor = '#007aff';
  let appearancePref = 'light'; // 面板外观偏好：light / dark / auto（与 mesos 新上架监控共用存储键与语义）

  const DEFAULT_THEME = '#007aff';
  const DEFAULT_APPEAR = 'light';
  const THEME_PRESETS = [
    { key: 'blue', name: '系统蓝（默认）', color: '#007aff' },
    { key: 'amber', name: '琥珀金', color: '#ffc65c' },
    { key: 'green', name: '翠绿', color: '#34d399' },
    { key: 'pink', name: '玫红', color: '#f472b6' },
    { key: 'violet', name: '紫罗兰', color: '#a78bfa' },
    { key: 'orange', name: '亮橙', color: '#fb923c' },
  ];

  const UI_ICONS = {
    reset: '<path d="M3.2 8a4.8 4.8 0 1 0 1.5-3.5"/><path d="M3 2.8v2.6h2.6"/>',
    history: '<path d="M3 8a5 5 0 1 0 1.5-3.6"/><path d="M3 2.9v2.6h2.6"/><path d="M8 5.2V8l1.9 1.1"/>',
    trash: '<path d="M3 4.5h10"/><path d="M6.2 4.5V3.2h3.6v1.3"/><path d="M4.3 4.5l.6 7.2h6.2l.6-7.2"/><path d="M6.8 7v2.7M9.2 7v2.7"/>',
    play: '<path d="M5 3.2v9.6l7.2-4.8z" fill="currentColor" stroke="none"/>',
    pause: '<rect x="4.2" y="3.2" width="2.6" height="9.6" rx=".6" fill="currentColor" stroke="none"/><rect x="9.2" y="3.2" width="2.6" height="9.6" rx=".6" fill="currentColor" stroke="none"/>',
    refresh: '<path d="M13 8a5 5 0 1 1-1.5-3.6"/><path d="M13 2.9v2.6h-2.6"/>',
    bell: '<path d="M8 2.2a3.6 3.6 0 0 0-3.6 3.6c0 3-1.2 3.7-1.2 3.7h9.6s-1.2-.7-1.2-3.7A3.6 3.6 0 0 0 8 2.2Z"/><path d="M6.6 12.2a1.5 1.5 0 0 0 2.8 0"/>',
    gear: '<path d="M6.8 1.5h2.4l.35 1.75c.36.13.7.31 1.02.52l1.66-.66 1.2 2.08-1.3 1.2c.04.38.04.75 0 1.12l1.3 1.2-1.2 2.08-1.66-.66c-.32.21-.66.39-1.02.52l-.35 1.75H6.8l-.35-1.75a4.9 4.9 0 0 1-1.02-.52l-1.66.66-1.2-2.08 1.3-1.2a5.3 5.3 0 0 1 0-1.12l-1.3-1.2 1.2-2.08 1.66.66c.32-.21.66-.39 1.02-.52L6.8 1.5Z"/><circle cx="8" cy="7.9" r="1.9"/>',
    plus: '<path d="M8 3v10M3 8h10"/>',
    save: '<path d="M3.2 8.4 6.4 11.6 12.8 5.2"/>',
    x: '<path d="M4 4l8 8M12 4l-8 8"/>',
    external: '<path d="M9 3h4v4"/><path d="M13 3 7.5 8.5"/><path d="M11.5 9.5V12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1h2.5"/>',
    checkAll: '<rect x="2.5" y="2.5" width="11" height="11" rx="2"/><path d="M5.2 8.2 7.2 10.2 11 6.4"/>',
  };

  const SOUND_SVG = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M2 5.8h2.4L7.6 3v10L4.4 10.2H2z" fill="currentColor"/><path class="mw-nm-snd-wave" d="M9.7 5.4c.8.8.8 4.4 0 5.2M11.5 3.8c1.9 1.9 1.9 6.5 0 8.4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><path class="mw-nm-snd-slash" d="M2.6 2.6l10.8 10.8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

  function icoSvg(name, size) {
    const px = size || 14;
    return '<svg class="mw-nm-ico" viewBox="0 0 16 16" width="' + px + '" height="' + px + '" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (UI_ICONS[name] || '') + '</svg>';
  }

  const CSS = `
:root{--mw-nm-acc:#007aff;--mw-nm-acc-rgb:0,122,255;--mw-nm-acc-ink:rgb(0,81,168);--mw-nm-acc-ink-rgb:0,81,168;--mw-nm-acc-on:#ffffff;--mw-nm-acc-hi:rgb(56,151,255);--mw-nm-bg-rgb:9,41,81}
#mdh-nm-panel,#mdh-nm-fab{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","SF Pro Display","PingFang SC","Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased;letter-spacing:0;text-align:left}
#mdh-nm-panel *,#mdh-nm-fab *{box-sizing:border-box}
#mdh-nm-panel ::-webkit-scrollbar{width:9px;height:9px}
#mdh-nm-panel ::-webkit-scrollbar-track{background:transparent}
#mdh-nm-panel ::-webkit-scrollbar-thumb{background:rgba(255,255,255,.2);border-radius:5px;border:2px solid transparent;background-clip:content-box}
#mdh-nm-panel ::-webkit-scrollbar-thumb:hover{background:rgba(255,255,255,.34);background-clip:content-box;border:2px solid transparent}
#mdh-nm-panel{position:fixed;right:16px;bottom:16px;z-index:99999;box-sizing:border-box;display:flex;flex-direction:column;width:760px;height:min(560px,calc(100vh - 24px));max-width:calc(100vw - 12px);max-height:calc(100vh - 12px);overflow:hidden;border-radius:12px;color:#f5f5f7;background:rgb(var(--mw-nm-bg-rgb));border:1px solid rgba(var(--mw-nm-acc-rgb),.42);box-shadow:0 0 0 .5px rgba(0,0,0,.55),0 24px 56px rgba(0,0,0,.52),0 6px 18px rgba(0,0,0,.32),inset 0 1px 0 rgba(255,255,255,.1);font-size:13px;line-height:1.5}
#mdh-nm-panel[data-min="1"]{display:none!important}
#mdh-nm-panel[data-closed="1"]{display:none!important}
#mdh-nm-panel.mw-nm-dragging{user-select:none;-webkit-user-select:none}
#mdh-nm-panel .mw-nm-head{position:relative;display:flex;align-items:center;gap:8px;flex:0 0 auto;height:40px;padding:0 12px;margin-bottom:0;border-bottom:1px solid rgba(0,0,0,.35);box-shadow:inset 0 -1px 0 rgba(255,255,255,.07);background:linear-gradient(180deg,rgba(255,255,255,.085),rgba(255,255,255,.025));cursor:move;user-select:none;-webkit-user-select:none;touch-action:none}
#mdh-nm-panel .mw-nm-lights{display:flex;align-items:center;gap:8px;flex:0 0 auto;position:relative;z-index:2}
#mdh-nm-panel .mw-nm-light{appearance:none;-webkit-appearance:none;display:flex;align-items:center;justify-content:center;width:12px;height:12px;flex:0 0 12px;padding:0;border:0;border-radius:50%;font:700 9px/1 -apple-system,BlinkMacSystemFont,sans-serif;color:rgba(0,0,0,0);cursor:pointer;box-shadow:inset 0 0 0 .5px rgba(0,0,0,.28),inset 0 1px .5px rgba(255,255,255,.22)}
#mdh-nm-panel button.mw-nm-light:hover{filter:brightness(1.08)}
#mdh-nm-panel button.mw-nm-light:active{filter:brightness(.88)}
#mdh-nm-panel .mw-nm-lights:hover .mw-nm-close::after{content:"×";color:rgba(90,20,16,.85)}
#mdh-nm-panel .mw-nm-lights:hover .mw-nm-min::after{content:"−";color:rgba(110,70,0,.85)}
#mdh-nm-panel .mw-nm-lights:hover .mw-nm-zoom::after{content:"+";color:rgba(10,80,20,.85)}
#mdh-nm-panel .mw-nm-close{background:#ff5f57}
#mdh-nm-panel .mw-nm-min{background:#febc2e}
#mdh-nm-panel .mw-nm-zoom{background:#28c840}
#mdh-nm-panel .mw-nm-title{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);max-width:calc(100% - 236px);overflow:hidden;text-overflow:ellipsis;font-weight:600;font-size:13px;letter-spacing:-.01em;color:rgba(255,255,255,.92);white-space:nowrap;pointer-events:none}
#mdh-nm-panel .mw-nm-led{background:#6e6e73;cursor:default;flex:0 0 12px;margin-left:auto}
#mdh-nm-panel[data-on="1"] .mw-nm-led{background:#28c840;box-shadow:inset 0 0 0 .5px rgba(0,0,0,.28),inset 0 1px .5px rgba(255,255,255,.22),0 0 0 2px rgba(40,200,64,.2)}
#mdh-nm-panel[data-on="1"][data-err="1"] .mw-nm-led{background:#ff9f0a;box-shadow:inset 0 0 0 .5px rgba(0,0,0,.28),inset 0 1px .5px rgba(255,255,255,.22),0 0 0 2px rgba(255,159,10,.22)}
#mdh-nm-panel .mw-nm-sub{position:relative;z-index:2;margin-left:0;font-size:11px;font-weight:600;color:rgba(255,255,255,.6);background:rgba(255,255,255,.09);border:1px solid rgba(255,255,255,.07);border-radius:5px;padding:1px 6px;font-variant-numeric:tabular-nums;line-height:1.5}
#mdh-nm-panel .mw-nm-theme-btn{appearance:none;-webkit-appearance:none;position:relative;z-index:2;display:inline-flex;align-items:center;justify-content:center;gap:0;width:24px;height:22px;padding:0;border:1px solid rgba(255,255,255,.07);border-radius:5px;background:rgba(255,255,255,.09);color:rgba(255,255,255,.78);font:600 11px/1 -apple-system,BlinkMacSystemFont,sans-serif;cursor:pointer;white-space:nowrap}
#mdh-nm-panel .mw-nm-theme-btn:hover{background:rgba(255,255,255,.15);color:#fff}
#mdh-nm-panel .mw-nm-theme-dot{display:inline-block;width:11px;height:11px;border-radius:50%;background:var(--mw-nm-acc);box-shadow:inset 0 0 0 .5px rgba(0,0,0,.3),0 0 0 1px rgba(255,255,255,.1)}
#mdh-nm-panel .mw-nm-snd{appearance:none;-webkit-appearance:none;position:relative;z-index:2;display:inline-flex;align-items:center;justify-content:center;width:24px;height:22px;padding:0;border:1px solid rgba(255,255,255,.07);border-radius:5px;background:rgba(255,255,255,.09);color:rgba(255,255,255,.78);cursor:pointer}
#mdh-nm-panel .mw-nm-snd:hover{background:rgba(255,255,255,.15);color:#fff}
#mdh-nm-panel .mw-nm-snd svg{display:block}
#mdh-nm-panel .mw-nm-snd .mw-nm-snd-slash{display:none}
#mdh-nm-panel .mw-nm-snd.off{color:rgba(255,255,255,.4)}
#mdh-nm-panel .mw-nm-snd.off .mw-nm-snd-wave{display:none}
#mdh-nm-panel .mw-nm-snd.off .mw-nm-snd-slash{display:inline}
#mdh-nm-panel .mw-nm-snd.ringing{color:var(--mw-nm-acc-ink);border-color:rgba(var(--mw-nm-acc-rgb),.75);background:rgba(var(--mw-nm-acc-rgb),.2);animation:mw-nm-ring-pulse .9s ease-in-out infinite}
@keyframes mw-nm-ring-pulse{0%,100%{box-shadow:0 0 0 0 rgba(var(--mw-nm-acc-rgb),.55)}50%{box-shadow:0 0 0 5px rgba(var(--mw-nm-acc-rgb),0)}}
#mdh-nm-panel .mw-nm-theme-pop{position:absolute;top:44px;right:10px;z-index:30;width:236px;padding:12px 12px 10px;border-radius:10px;background:rgb(var(--mw-nm-bg-rgb));border:1px solid rgba(255,255,255,.14);box-shadow:0 0 0 .5px rgba(0,0,0,.5),0 16px 40px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,255,255,.08)}
#mdh-nm-panel .mw-nm-theme-pop[hidden]{display:none!important}
#mdh-nm-panel .mw-nm-theme-tt{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:10px;font-size:12.5px;font-weight:600;color:rgba(255,255,255,.92)}
#mdh-nm-panel .mw-nm-theme-tt em{font-style:normal;font-weight:400;font-size:10.5px;color:rgba(235,235,245,.5)}
#mdh-nm-panel .mw-nm-swatches{display:grid;grid-template-columns:repeat(6,1fr);gap:8px;margin-bottom:11px;justify-items:center}
#mdh-nm-panel .mw-nm-swatch{appearance:none;-webkit-appearance:none;width:26px;height:26px;min-width:0;padding:0;border-radius:50%;border:0;cursor:pointer;box-shadow:inset 0 0 0 1px rgba(255,255,255,.24),0 1px 2px rgba(0,0,0,.35)}
#mdh-nm-panel .mw-nm-swatch:hover{filter:brightness(1.12)}
#mdh-nm-panel .mw-nm-swatch.on{box-shadow:0 0 0 2px rgb(var(--mw-nm-bg-rgb)),0 0 0 4px #fff,inset 0 0 0 1px rgba(255,255,255,.24)}
#mdh-nm-panel .mw-nm-theme-custom{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:9px;border-top:1px solid rgba(255,255,255,.08)}
#mdh-nm-panel .mw-nm-theme-custom label{display:flex;align-items:center;gap:6px;font-size:11.5px;color:rgba(235,235,245,.7);cursor:pointer}
#mdh-nm-panel .mw-nm-theme-custom input[type="color"]{appearance:none;-webkit-appearance:none;width:28px;height:22px;padding:0;border:1px solid rgba(255,255,255,.2);border-radius:5px;background:transparent;cursor:pointer}
#mdh-nm-panel .mw-nm-theme-custom input[type="color"]::-webkit-color-swatch-wrapper{padding:0}
#mdh-nm-panel .mw-nm-theme-custom input[type="color"]::-webkit-color-swatch{border:0;border-radius:4px}
#mdh-nm-panel .mw-nm-theme-custom button{appearance:none;-webkit-appearance:none;height:22px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.1);color:rgba(255,255,255,.86);font:500 11px/1 -apple-system,BlinkMacSystemFont,sans-serif;padding:0 8px;border-radius:5px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center}
#mdh-nm-panel .mw-nm-body{flex:1 1 auto;min-height:0;overflow:auto;padding:12px 14px 12px;display:flex;flex-direction:column;gap:10px}
#mdh-nm-panel:not([data-geom]) .mw-nm-body{min-height:220px}
#mdh-nm-panel .mw-nm-msg{font-size:12.5px;line-height:1.55;color:rgba(235,235,245,.82);background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.07);border-left:3px solid rgba(var(--mw-nm-acc-rgb),.6);border-radius:8px;padding:8px 10px;max-height:132px;overflow:auto;word-break:break-word}
#mdh-nm-panel .mw-nm-msg:empty{display:none}
#mdh-nm-panel .mw-nm-btns{display:flex;align-items:center;gap:8px;flex-wrap:wrap;flex:0 0 auto;padding:10px 14px 12px;border-top:1px solid rgba(255,255,255,.08);background:linear-gradient(180deg,rgba(255,255,255,.025),rgba(0,0,0,.06))}
#mdh-nm-panel .mw-nm-btn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;height:28px;border:1px solid rgba(255,255,255,.13);background:rgba(255,255,255,.1);box-shadow:0 1px 1px rgba(0,0,0,.18),inset 0 1px 0 rgba(255,255,255,.08);color:rgba(255,255,255,.92);font:500 13px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;padding:0 12px;border-radius:6px;cursor:pointer;white-space:nowrap;text-decoration:none}
#mdh-nm-panel .mw-nm-btn:hover{background:rgba(255,255,255,.15)}
#mdh-nm-panel .mw-nm-btn:active{background:rgba(255,255,255,.07)}
#mdh-nm-panel .mw-nm-btn:disabled{opacity:.45;cursor:default}
#mdh-nm-panel .mw-nm-sr{position:absolute!important;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
#mdh-nm-panel .mw-nm-ico,#mdh-nm-fab .mw-nm-ico{display:block;flex:0 0 auto;pointer-events:none}
#mdh-nm-panel .mw-nm-btn.mw-nm-icobtn{width:30px;height:28px;padding:0;flex:0 0 auto}
#mdh-nm-panel .mw-nm-btn.primary{background:linear-gradient(180deg,var(--mw-nm-acc-hi),var(--mw-nm-acc));color:var(--mw-nm-acc-on);border-color:rgba(var(--mw-nm-acc-rgb),.6);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.22),inset 0 1px 0 rgba(255,255,255,.22)}
#mdh-nm-panel .mw-nm-btn.primary:hover{filter:brightness(1.06);background:linear-gradient(180deg,var(--mw-nm-acc-hi),var(--mw-nm-acc))}
#mdh-nm-panel .mw-nm-btn.stop{background:rgba(255,69,58,.16);color:#ff6961;border-color:rgba(255,69,58,.38);box-shadow:none}
#mdh-nm-panel .mw-nm-btn.stop:hover{background:rgba(255,69,58,.24)}
#mdh-nm-panel .mw-nm-btns .mw-nm-btn.primary,#mdh-nm-panel .mw-nm-btns .mw-nm-btn.stop{flex:0 0 auto;min-width:0;width:34px;padding:0;margin-right:auto}
#mdh-nm-panel .mw-nm-set{position:absolute;left:0;right:0;top:40px;bottom:0;z-index:18;display:flex;flex-direction:column;background:rgb(var(--mw-nm-bg-rgb));border-radius:0 0 12px 12px}
#mdh-nm-panel .mw-nm-set[hidden]{display:none!important}
#mdh-nm-panel .mw-nm-set-head{display:flex;align-items:center;gap:8px;flex:0 0 auto;padding:12px 16px 9px}
#mdh-nm-panel .mw-nm-set-head > b{font-size:14px;font-weight:600;letter-spacing:-.01em;color:#fff}
#mdh-nm-panel .mw-nm-set-head > em{font-style:normal;font-size:11px;color:rgba(235,235,245,.48)}
#mdh-nm-panel .mw-nm-set-x{appearance:none;-webkit-appearance:none;margin-left:auto;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:50%;background:rgba(255,255,255,.12);color:rgba(255,255,255,.82);font:500 16px/1 -apple-system,BlinkMacSystemFont,sans-serif;cursor:pointer}
#mdh-nm-panel .mw-nm-set-x:hover{background:rgba(255,255,255,.2);color:#fff}
#mdh-nm-panel .mw-nm-set-scroll{flex:1 1 auto;min-height:0;overflow:auto;padding:2px 16px 14px}
#mdh-nm-panel .mw-nm-set-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.25fr);gap:12px;align-items:start}
#mdh-nm-panel[data-cols="1"] .mw-nm-set-grid{grid-template-columns:minmax(0,1fr)}
#mdh-nm-panel .mw-nm-set-left,#mdh-nm-panel .mw-nm-set-right{display:flex;flex-direction:column;gap:12px;min-width:0}
#mdh-nm-panel .mw-nm-set-card{padding:10px 12px 11px;border-radius:10px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.07);min-width:0}
#mdh-nm-panel .mw-nm-set-tt{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 8px;font-size:11.5px;font-weight:600;letter-spacing:.01em;color:rgba(235,235,245,.58)}
#mdh-nm-panel .mw-nm-grid{display:grid;grid-template-columns:82px minmax(0,1fr);row-gap:0;column-gap:10px;padding:2px 10px;background:transparent;font-size:12.5px}
#mdh-nm-panel .mw-nm-grid > *{min-height:27px;display:flex;align-items:center;box-shadow:inset 0 -1px 0 rgba(255,255,255,.06)}
#mdh-nm-panel .mw-nm-grid > :nth-last-child(-n+2){box-shadow:none}
#mdh-nm-panel .mw-nm-grid span{color:rgba(235,235,245,.56);font-size:12.5px}
#mdh-nm-panel .mw-nm-grid b{font-weight:500;color:rgba(255,255,255,.92);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#mdh-nm-panel .mw-nm-ok-text{color:#30d158!important}
#mdh-nm-panel .mw-nm-bad-text{color:#ff453a!important}
#mdh-nm-panel .mw-nm-set-row{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:34px;box-shadow:inset 0 -1px 0 rgba(255,255,255,.06)}
#mdh-nm-panel .mw-nm-set-row:last-of-type{box-shadow:none}
#mdh-nm-panel .mw-nm-set-row > span{font-size:12.5px;color:rgba(235,235,245,.64)}
#mdh-nm-panel .mw-nm-int{display:inline-flex;align-items:center;gap:5px}
#mdh-nm-panel .mw-nm-int input{width:86px;height:26px;padding:0 8px;border-radius:6px;border:1px solid rgba(255,255,255,.12);background:rgba(0,0,0,.22);box-shadow:inset 0 1px 2px rgba(0,0,0,.22);color:#f5f5f7;font:600 12.5px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;text-align:right;outline:none}
#mdh-nm-panel .mw-nm-int input:focus{border-color:rgba(var(--mw-nm-acc-rgb),.8);box-shadow:0 0 0 3px rgba(var(--mw-nm-acc-rgb),.28)}
#mdh-nm-panel .mw-nm-int i{font-style:normal;color:rgba(235,235,245,.55);font-weight:500;font-size:11.5px}
#mdh-nm-panel input[type="checkbox"]{width:14px;height:14px;margin:0;accent-color:var(--mw-nm-acc);cursor:pointer}
#mdh-nm-panel .mw-nm-set-tip{margin-top:8px;font-size:10.5px;line-height:1.5;color:rgba(235,235,245,.42)}
#mdh-nm-panel .mw-nm-set-foot{display:flex;align-items:center;justify-content:flex-end;gap:10px;flex:0 0 auto;padding:10px 16px 14px;border-top:1px solid rgba(255,255,255,.08);background:rgb(var(--mw-nm-bg-rgb))}
#mdh-nm-panel .mw-nm-set-hint{margin-right:auto;font-size:11px;color:rgba(235,235,245,.42);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#mdh-nm-panel [data-el="setMsg"]:not(:empty){color:#ff6961}
#mdh-nm-panel [data-el="setMsg"]:empty::before{content:"改好后点右下角 ✓ 或按 Esc 保存（Esc 保存并收起）";color:rgba(235,235,245,.42)}
#mdh-nm-panel .mw-nm-set-foot .mw-nm-btn.primary{flex:0 0 auto;min-width:0;width:32px;height:30px;padding:0}
#mdh-nm-panel .mw-nm-tabs-head{display:flex;align-items:center;justify-content:space-between;gap:6px;margin:0 0 8px;padding:0 2px;color:rgba(235,235,245,.52);font-size:11.5px;font-weight:600}
#mdh-nm-panel .mw-nm-tabs{display:flex;flex-direction:column;gap:5px}
#mdh-nm-panel .mw-nm-perrow{padding:6px 8px;border-radius:8px;border:1px solid rgba(255,255,255,.07);background:rgba(255,255,255,.05);font-size:12.5px;line-height:1.35;color:#f5f5f7}
#mdh-nm-panel .mw-nm-perrow:hover{background:rgba(255,255,255,.075);border-color:rgba(255,255,255,.12)}
#mdh-nm-panel .mw-nm-tabrow{background:rgba(var(--mw-nm-acc-rgb),.06);border-color:rgba(var(--mw-nm-acc-rgb),.2)}
#mdh-nm-panel .mw-nm-tabmain{display:flex;align-items:center;gap:6px;width:100%;min-width:0}
#mdh-nm-panel .mw-nm-pername{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#mdh-nm-panel .mw-nm-tabid{font-size:10.5px;color:rgba(235,235,245,.42);flex:0 0 auto}
#mdh-nm-panel .mw-nm-tabcur{font-style:normal;font-size:10px;font-weight:600;color:var(--mw-nm-acc);background:rgba(var(--mw-nm-acc-rgb),.14);border:1px solid rgba(var(--mw-nm-acc-rgb),.3);border-radius:5px;padding:0 5px;flex:0 0 auto}
#mdh-nm-panel .mw-nm-itemfilter{display:flex;align-items:center;gap:6px;min-width:0;margin-top:5px;padding-left:2px}
#mdh-nm-panel .mw-nm-itemfilter i{font-style:normal;color:rgba(235,235,245,.5);flex:0 0 auto;font-size:10.5px;line-height:1}
#mdh-nm-panel .mw-nm-itemfilter input{flex:1 1 auto;width:0;min-width:0;max-width:180px;height:22px;padding:0 6px;border-radius:5px;border:1px solid rgba(255,255,255,.1);background:rgba(0,0,0,.22);color:#f5f5f7;font:600 11px/1 -apple-system,BlinkMacSystemFont,sans-serif;text-align:right;outline:none;box-shadow:inset 0 1px 1px rgba(0,0,0,.16)}
#mdh-nm-panel .mw-nm-itemfilter input::placeholder{color:rgba(235,235,245,.3);font-weight:400}
#mdh-nm-panel .mw-nm-itemfilter input.own{border-color:rgba(var(--mw-nm-acc-rgb),.55);background:rgba(var(--mw-nm-acc-rgb),.13);color:var(--mw-nm-acc-ink);box-shadow:none}
#mdh-nm-panel .mw-nm-itemfilter input:focus{border-color:rgba(var(--mw-nm-acc-rgb),.85);box-shadow:0 0 0 2.5px rgba(var(--mw-nm-acc-rgb),.28)}
#mdh-nm-panel .mw-nm-rm{appearance:none;-webkit-appearance:none;display:flex;align-items:center;justify-content:center;width:18px;height:18px;border:0;background:transparent;color:rgba(235,235,245,.48);font:500 14px/1 -apple-system,BlinkMacSystemFont,sans-serif;cursor:pointer;padding:0;border-radius:50%;flex:0 0 auto}
#mdh-nm-panel .mw-nm-rm:hover{color:#fff;background:rgba(255,255,255,.16)}
#mdh-nm-panel .mw-nm-add{display:flex;gap:6px;margin:0 0 6px}
#mdh-nm-panel .mw-nm-add input{flex:1 1 auto;min-width:0;height:28px;padding:0 9px;border-radius:6px;border:1px solid rgba(255,255,255,.12);background:rgba(0,0,0,.22);box-shadow:inset 0 1px 2px rgba(0,0,0,.22);color:#f5f5f7;font:400 12.5px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;outline:none}
#mdh-nm-panel .mw-nm-add input::placeholder{color:rgba(235,235,245,.38)}
#mdh-nm-panel .mw-nm-add input:focus{border-color:rgba(var(--mw-nm-acc-rgb),.8);box-shadow:0 0 0 3px rgba(var(--mw-nm-acc-rgb),.28)}
#mdh-nm-panel .mw-nm-add .mw-nm-btn{width:30px;height:28px;padding:0;flex:0 0 auto}
#mdh-nm-panel .mw-nm-locs{margin:0}
#mdh-nm-panel .mw-nm-locs[hidden]{display:none!important}
#mdh-nm-panel .mw-nm-locs-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 7px;padding:0 2px;color:rgba(235,235,245,.52);font-size:11.5px;font-weight:600}
#mdh-nm-panel .mw-nm-locs-head b{font-weight:600;color:rgba(235,235,245,.52)}
#mdh-nm-panel .mw-nm-locs-head button{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:22px;border:1px solid rgba(255,255,255,.13);background:rgba(255,255,255,.1);color:rgba(255,255,255,.84);font:500 11px/1 -apple-system,sans-serif;padding:0;border-radius:5px;cursor:pointer}
#mdh-nm-panel .mw-nm-locs-head button:hover{background:rgba(255,255,255,.16);color:#fff}
#mdh-nm-panel .mw-nm-locs-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,340px),1fr));gap:8px;align-items:start}
#mdh-nm-panel .mw-nm-feed-empty{display:flex;align-items:center;justify-content:center;min-height:110px;padding:16px 14px;border:1px dashed rgba(255,255,255,.14);border-radius:10px;background:rgba(255,255,255,.03);color:rgba(235,235,245,.56);font-size:12.5px;line-height:1.6;text-align:center}
#mdh-nm-panel .mw-nm-feed-empty[hidden]{display:none!important}
#mdh-nm-panel .mw-nm-loccard-wrap{display:flex;flex-direction:column;gap:4px;min-width:0}
#mdh-nm-panel .mw-nm-loccard{appearance:none;-webkit-appearance:none;display:flex;align-items:center;gap:9px;width:100%;padding:7px;border-radius:8px;border:1px solid rgba(255,255,255,.08);background:rgba(255,255,255,.05);color:#f5f5f7;font:inherit;text-align:left;cursor:pointer}
#mdh-nm-panel .mw-nm-loccard:hover{border-color:rgba(var(--mw-nm-acc-rgb),.55);background:rgba(var(--mw-nm-acc-rgb),.08)}
#mdh-nm-panel .mw-nm-locinfo{display:flex;flex-direction:column;justify-content:center;gap:2px;min-width:0;flex:1 1 auto}
#mdh-nm-panel .mw-nm-locseller{font-weight:600;font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#fff}
#mdh-nm-panel .mw-nm-locitem{font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--mw-nm-acc-ink);font-weight:600}
#mdh-nm-panel .mw-nm-locwhere{font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:rgba(235,235,245,.62)}
#mdh-nm-panel .mw-nm-marks{display:flex;align-items:center;flex-wrap:wrap;gap:4px;min-width:0;padding:0 2px}
#mdh-nm-panel .mw-nm-markbtn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;height:21px;padding:0 8px;border-radius:5px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.09);color:rgba(255,255,255,.88);font:600 10.5px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;cursor:pointer;white-space:nowrap;text-decoration:none}
#mdh-nm-panel .mw-nm-markbtn:hover{background:rgba(255,255,255,.16);color:#fff;text-decoration:none}
#mdh-nm-panel .mw-nm-markbtn.ghost{background:transparent;border-color:rgba(255,255,255,.12);color:rgba(235,235,245,.62)}
#mdh-nm-panel .mw-nm-mark-lbl{font-size:10.5px;color:rgba(235,235,245,.5);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;margin-left:auto}

/* mxddfh 特有的小部件（配色变量全部跟 mesos 主题走） */
#mdh-nm-panel .mdh-statusbar{display:flex;flex-direction:column;gap:2px;padding:0 2px;font-size:11.5px;line-height:1.45;min-width:0}
#mdh-nm-panel .mdh-statusbar [data-el="status"]{color:rgba(235,235,245,.78);font-weight:500}
#mdh-nm-panel .mdh-statusbar [data-el="status"].is-err{color:#ff9f0a}
#mdh-nm-panel .mdh-statusbar [data-el="meta"]{color:rgba(235,235,245,.5);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#mdh-nm-panel .mdh-thumb{position:relative;width:68px;height:68px;flex:0 0 68px;border-radius:7px;background:rgba(var(--mw-nm-acc-rgb),.12);border:1px solid rgba(var(--mw-nm-acc-rgb),.2);display:flex;align-items:center;justify-content:center;overflow:hidden}
#mdh-nm-panel .mdh-thumb img{width:46px;height:46px;object-fit:contain;image-rendering:pixelated;position:relative;z-index:1}
#mdh-nm-panel .mdh-thumb-fb{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:26px;opacity:.75}
#mdh-nm-panel .mdh-l1{display:flex;align-items:center;gap:6px;min-width:0}
#mdh-nm-panel .mdh-l1 .mw-nm-locseller{min-width:0;flex:0 1 auto}
#mdh-nm-panel .mdh-tag{display:inline-flex;align-items:center;height:17px;padding:0 5px;border-radius:4px;font-size:10px;font-weight:600;flex:0 0 auto;white-space:nowrap}
#mdh-nm-panel .mdh-tag.mdh-ok{color:#6fe39a;background:rgba(48,209,88,.13);border:1px solid rgba(48,209,88,.32)}
#mdh-nm-panel .mdh-tag.mdh-warn{color:#ffcf70;background:rgba(255,159,10,.12);border:1px solid rgba(255,159,10,.3)}
#mdh-nm-panel .mdh-tag.mdh-unk{color:rgba(235,235,245,.6);background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12)}
#mdh-nm-panel .mdh-price-inline{font-weight:700;color:var(--mw-nm-acc-ink)}
#mdh-nm-panel .mdh-l4{font-size:10.5px;color:rgba(235,235,245,.45);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#mdh-nm-panel .mdh-map-thumb{appearance:none;-webkit-appearance:none;flex:0 0 128px;width:128px;padding:0;border:1px solid rgba(255,255,255,.16);border-radius:7px;overflow:hidden;background:#0b1220;cursor:zoom-in;align-self:center;position:relative;line-height:0}
#mdh-nm-panel .mdh-map-thumb:hover{border-color:var(--mw-nm-acc);box-shadow:0 0 0 1px rgba(var(--mw-nm-acc-rgb),.35)}
.mdh-map-svg{display:block;width:100%;height:auto}
#mdh-map-pop-mask{position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.62);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;font:13px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
#mdh-map-pop-mask[hidden]{display:none!important}
.mdh-map-pop{width:min(860px,94vw);max-height:92vh;overflow:auto;border-radius:14px;background:rgb(var(--mw-nm-bg-rgb,20,26,38));color:#f5f5f7;border:1px solid rgba(var(--mw-nm-acc-rgb,255,198,92),.45);box-shadow:0 24px 64px rgba(0,0,0,.6);padding:14px 16px 14px}
.mdh-map-pop-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px}
.mdh-map-pop-title{font-size:14px;font-weight:700;color:#fff;min-width:0}
.mdh-map-pop-close{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:26px;border-radius:6px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.09);color:rgba(255,255,255,.88);cursor:pointer;padding:0;flex:0 0 auto}
.mdh-map-pop-close:hover{background:rgba(255,255,255,.18);color:#fff}
.mdh-map-pop-stage{width:100%;background:#0b1220;border-radius:10px;overflow:hidden;border:1px solid rgba(255,255,255,.1)}
.mdh-map-pop-info{margin-top:10px;display:flex;flex-wrap:wrap;gap:4px 16px;color:rgba(235,235,245,.78);font-size:12.5px}
.mdh-map-pop-info b{color:#fff;font-weight:600}
.mdh-map-pop-foot{margin-top:12px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.mdh-map-pop-btn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;height:30px;padding:0 12px;border-radius:7px;border:1px solid rgba(var(--mw-nm-acc-rgb,255,198,92),.45);background:rgba(var(--mw-nm-acc-rgb,255,198,92),.16);color:var(--mw-nm-acc-ink,#ffe9c1);font:600 12px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;cursor:pointer;text-decoration:none}
.mdh-map-pop-btn:hover{background:rgba(var(--mw-nm-acc-rgb,255,198,92),.28);color:#fff;text-decoration:none}
#mdh-nm-panel .mdh-hist-list{display:flex;flex-direction:column;gap:8px}
#mdh-nm-fab{position:fixed;right:16px;bottom:16px;z-index:99999;display:flex;align-items:center;gap:7px;height:34px;padding:0 12px;border-radius:999px;border:1px solid rgba(var(--mw-nm-acc-rgb),.42);background:rgb(var(--mw-nm-bg-rgb));color:#f5f5f7;font:600 12px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;cursor:pointer;box-shadow:0 10px 28px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.1)}
#mdh-nm-fab[hidden]{display:none!important}
#mdh-nm-fab[data-on="1"]{border-color:rgba(48,209,88,.4)}
#mdh-nm-fab .mw-nm-fab-ico{font-size:13px;line-height:1}
#mdh-nm-fab .mw-nm-fab-badge{font-style:normal;font-weight:700;font-size:11px;line-height:1;background:var(--mw-nm-acc);color:var(--mw-nm-acc-on);border-radius:999px;padding:2px 6px}
#mdh-nm-fab .mw-nm-fab-badge[hidden]{display:none!important}
#mdh-nm-panel .mw-nm-resize{position:absolute;right:0;bottom:0;width:22px;height:22px;z-index:25;cursor:nwse-resize;touch-action:none}
#mdh-nm-panel .mw-nm-resize::before,#mdh-nm-panel .mw-nm-resize::after{content:"";position:absolute;right:6px;bottom:6px;border-right:1.5px solid rgba(255,255,255,.36);border-bottom:1.5px solid rgba(255,255,255,.36);border-radius:0 0 2px 0}
#mdh-nm-panel .mw-nm-resize::before{width:10px;height:10px}
#mdh-nm-panel .mw-nm-resize::after{width:4px;height:4px}
@keyframes mdh-flash {
  0%, 100% { box-shadow: inset 0 0 0 2px transparent; }
  20%, 60% { box-shadow: inset 0 0 0 2px var(--mw-nm-acc, #007aff); background: rgba(var(--mw-nm-acc-rgb, 0,122,255), .1); border-radius: 8px; }
}
.mdh-flash { animation: mdh-flash 1.6s ease-in-out 2; }

/* ======================= macOS 15 外观（浅色默认 / 深色 / 自动） ======================= */
/* 浅色 / 深色共用 token：挂在面板、收起胶囊、位置大图弹窗上，由 data-appearance="light|dark" 切换 */
#mdh-nm-panel,#mdh-nm-fab,#mdh-map-pop-mask{--mw-nm-txt:#1d1d1f;--mw-nm-sec:rgba(60,60,67,.72);--mw-nm-ter:rgba(60,60,67,.47);--mw-nm-hair:rgba(0,0,0,.09);--mw-nm-fill:rgba(0,0,0,.05);--mw-nm-fill2:rgba(0,0,0,.09);--mw-nm-card:rgba(255,255,255,.66);--mw-nm-card-bd:rgba(0,0,0,.06);--mw-nm-card-sh:0 1px 3px rgba(0,0,0,.07),inset 0 .5px 0 rgba(255,255,255,.82);--mw-nm-foot:rgba(255,255,255,.34);--mw-nm-sheet:rgba(247,247,250,.97);--mw-nm-input:#ffffff;--mw-nm-input-bd:rgba(0,0,0,.1);--mw-nm-btn-bg:#ffffff;--mw-nm-btn-bg-h:#f4f4f6;--mw-nm-btn-sh:0 .5px 1px rgba(0,0,0,.06);--mw-nm-pop:rgba(250,250,252,.94);--mw-nm-pop-bd:rgba(0,0,0,.1);--mw-nm-ok:#1a7f3c;--mw-nm-bad:#c0392f;--mw-nm-warn:#a05a00;--mw-nm-btntx:#3a3a3c;--mw-nm-scroll:rgba(0,0,0,.2);--mw-nm-panel-bg:rgba(246,246,249,.86);--mw-nm-panel-bd:rgba(0,0,0,.12);--mw-nm-panel-sh:0 0 0 .5px rgba(0,0,0,.14),0 26px 64px rgba(40,30,20,.26),0 6px 18px rgba(40,30,20,.12),inset 0 .5px 0 rgba(255,255,255,.7)}
#mdh-nm-panel[data-appearance="dark"],#mdh-nm-fab[data-appearance="dark"],#mdh-map-pop-mask[data-appearance="dark"]{--mw-nm-txt:#f5f5f7;--mw-nm-sec:rgba(235,235,245,.64);--mw-nm-ter:rgba(235,235,245,.4);--mw-nm-hair:rgba(255,255,255,.1);--mw-nm-fill:rgba(255,255,255,.075);--mw-nm-fill2:rgba(255,255,255,.14);--mw-nm-card:rgba(255,255,255,.07);--mw-nm-card-bd:rgba(255,255,255,.09);--mw-nm-card-sh:0 1px 2px rgba(0,0,0,.16),inset 0 .5px 0 rgba(255,255,255,.06);--mw-nm-foot:rgba(255,255,255,.03);--mw-nm-sheet:rgba(30,30,32,.97);--mw-nm-input:rgba(0,0,0,.28);--mw-nm-input-bd:rgba(255,255,255,.13);--mw-nm-btn-bg:rgba(255,255,255,.1);--mw-nm-btn-bg-h:rgba(255,255,255,.16);--mw-nm-btn-sh:0 1px 1px rgba(0,0,0,.18),inset 0 .5px 0 rgba(255,255,255,.08);--mw-nm-pop:rgba(38,38,42,.94);--mw-nm-pop-bd:rgba(255,255,255,.14);--mw-nm-ok:#6fe08c;--mw-nm-bad:#ff8a80;--mw-nm-warn:#ffcf70;--mw-nm-btntx:rgba(235,235,245,.86);--mw-nm-scroll:rgba(255,255,255,.2);--mw-nm-panel-bg:rgba(30,30,32,.78);--mw-nm-panel-bd:rgba(255,255,255,.17);--mw-nm-panel-sh:0 0 0 .5px rgba(0,0,0,.72),0 32px 74px rgba(0,0,0,.52),0 8px 22px rgba(0,0,0,.32),inset 0 .5px 0 rgba(255,255,255,.16)}
/* 窗口本体：毛玻璃材质 + 12px 窗角 + 0.5px 描边 + 大而软的阴影 */
#mdh-nm-panel{background:var(--mw-nm-panel-bg);border:.5px solid var(--mw-nm-panel-bd);box-shadow:var(--mw-nm-panel-sh);-webkit-backdrop-filter:blur(50px) saturate(180%);backdrop-filter:blur(50px) saturate(180%);color:var(--mw-nm-txt);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","SF Pro Display","PingFang SC","Helvetica Neue","Noto Sans SC",sans-serif;font-size:13px;line-height:1.38;letter-spacing:-.08px;font-variant-numeric:tabular-nums}
#mdh-nm-panel ::-webkit-scrollbar-thumb{background:var(--mw-nm-scroll);border-radius:5px;border:2px solid transparent;background-clip:content-box}
/* 标题栏：52px、无渐变、只有 0.5px 发丝线 */
#mdh-nm-panel .mw-nm-head{height:52px;gap:4px;padding:0 16px;border-bottom:.5px solid var(--mw-nm-hair);box-shadow:none;background:transparent;container-type:inline-size}
#mdh-nm-panel .mw-nm-title{font-size:13px;font-weight:600;letter-spacing:-.1px;color:var(--mw-nm-txt);max-width:calc(100% - 240px)}
#mdh-nm-panel .mw-nm-light{box-shadow:inset 0 0 0 .5px rgba(0,0,0,.22),inset 0 .5px 0 rgba(255,255,255,.25)}
#mdh-nm-panel .mw-nm-led{width:7px;height:7px;flex:0 0 7px;border-radius:50%;background:#8e8e93;box-shadow:0 0 0 2px rgba(142,142,147,.18);margin:0 6px 0 auto;cursor:default}
#mdh-nm-panel[data-on="1"] .mw-nm-led{background:#30d158;box-shadow:0 0 0 2px rgba(48,209,88,.2)}
#mdh-nm-panel[data-on="1"][data-err="1"] .mw-nm-led{background:#ff9f0a;box-shadow:0 0 0 2px rgba(255,159,10,.22)}
#mdh-nm-panel .mw-nm-theme-btn,#mdh-nm-panel .mw-nm-snd{width:28px;height:28px;border:0;border-radius:6px;background:transparent;color:var(--mw-nm-sec)}
#mdh-nm-panel .mw-nm-theme-btn:hover,#mdh-nm-panel .mw-nm-snd:hover{background:var(--mw-nm-fill);color:var(--mw-nm-txt)}
#mdh-nm-panel .mw-nm-theme-btn:active,#mdh-nm-panel .mw-nm-snd:active{background:var(--mw-nm-fill2)}
#mdh-nm-panel .mw-nm-theme-dot{width:12px;height:12px;box-shadow:inset 0 0 0 .5px rgba(0,0,0,.14)}
#mdh-nm-panel .mw-nm-snd svg{width:14px;height:14px}
#mdh-nm-panel .mw-nm-snd.off{color:var(--mw-nm-ter)}
#mdh-nm-panel .mw-nm-snd.ringing{color:var(--mw-nm-acc);border-color:rgba(var(--mw-nm-acc-rgb),.55);background:rgba(var(--mw-nm-acc-rgb),.14)}
#mdh-nm-panel .mw-nm-sub{display:inline-flex;align-items:center;height:22px;padding:0 7px;border-radius:6px;background:var(--mw-nm-fill);border:.5px solid var(--mw-nm-hair);box-shadow:none;color:var(--mw-nm-txt);font-size:11.5px;font-weight:500;line-height:1;letter-spacing:-.05px}
/* 配色浮层：玻璃卡片 + 色点 + 自定义色 */
#mdh-nm-panel .mw-nm-theme-pop{top:60px;right:16px;padding:12px;border-radius:12px;background:var(--mw-nm-pop);border:.5px solid var(--mw-nm-pop-bd);box-shadow:0 0 0 .5px var(--mw-nm-pop-bd),0 16px 40px rgba(0,0,0,.2);-webkit-backdrop-filter:blur(30px) saturate(180%);backdrop-filter:blur(30px) saturate(180%)}
#mdh-nm-panel .mw-nm-theme-tt{font-size:12.5px;font-weight:600;color:var(--mw-nm-txt)}
#mdh-nm-panel .mw-nm-theme-tt em{font-size:10.5px;color:var(--mw-nm-ter)}
#mdh-nm-panel .mw-nm-swatch{box-shadow:inset 0 0 0 .5px rgba(0,0,0,.18),0 1px 2px rgba(0,0,0,.12)}
#mdh-nm-panel .mw-nm-swatch.on{box-shadow:0 0 0 2px var(--mw-nm-pop),0 0 0 4px var(--mw-nm-acc)}
#mdh-nm-panel .mw-nm-theme-custom{border-top:.5px solid var(--mw-nm-hair)}
#mdh-nm-panel .mw-nm-theme-custom label{color:var(--mw-nm-sec)}
#mdh-nm-panel .mw-nm-theme-custom input[type="color"]{width:28px;height:24px;padding:0;border:.5px solid var(--mw-nm-input-bd);border-radius:6px}
#mdh-nm-panel .mw-nm-theme-custom button{width:28px;height:24px;padding:0;border:.5px solid var(--mw-nm-hair);border-radius:6px;background:var(--mw-nm-btn-bg);color:var(--mw-nm-btntx);box-shadow:var(--mw-nm-btn-sh)}
#mdh-nm-panel .mw-nm-theme-custom button:hover{background:var(--mw-nm-btn-bg-h);color:var(--mw-nm-txt)}
/* 内容区 */
#mdh-nm-panel .mw-nm-body{padding:12px 16px 14px;gap:10px}
#mdh-nm-panel .mw-nm-body > *{flex-shrink:0}
#mdh-nm-panel .mw-nm-msg{display:flex;align-items:flex-start;gap:8px;padding:9px 11px;border-radius:10px;border:.5px solid var(--mw-nm-hair);background:var(--mw-nm-fill);color:var(--mw-nm-sec);font-size:12px;line-height:1.45;letter-spacing:-.05px}
#mdh-nm-panel .mw-nm-msg::before{content:"";flex:0 0 6px;width:6px;height:6px;border-radius:50%;background:var(--mw-nm-acc);margin-top:5px}
#mdh-nm-panel .mw-nm-msg[hidden]{display:none!important}
#mdh-nm-panel .mw-nm-msg:empty{display:none}
#mdh-nm-panel .mdh-statusbar [data-el="status"]{color:var(--mw-nm-sec);font-weight:500}
#mdh-nm-panel .mdh-statusbar [data-el="meta"]{color:var(--mw-nm-ter)}
#mdh-nm-panel .mw-nm-locs-head{height:24px;margin:0 0 8px;padding:0 2px;color:var(--mw-nm-sec);font-size:11px;font-weight:600;letter-spacing:.1px}
#mdh-nm-panel .mw-nm-locs-head b{font-weight:600;color:var(--mw-nm-sec)}
#mdh-nm-panel .mw-nm-locs-head button{width:24px;height:24px;border:0;border-radius:6px;background:transparent;color:var(--mw-nm-sec);font:500 11px/1 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
#mdh-nm-panel .mw-nm-locs-head button:hover{background:var(--mw-nm-fill);color:var(--mw-nm-txt)}
#mdh-nm-panel .mw-nm-locs-list{gap:10px;grid-template-columns:repeat(auto-fill,minmax(min(100%,420px),1fr))}
#mdh-nm-panel .mw-nm-feed-empty{min-height:92px;padding:16px 14px;border:1px dashed var(--mw-nm-hair);border-radius:10px;background:var(--mw-nm-fill);color:var(--mw-nm-ter);font-size:12px}
/* 通知卡片：macOS 通知式玻璃块（14px 圆角 + 发丝描边 + 细阴影） */
#mdh-nm-panel .mw-nm-loccard-wrap{display:flex;flex-direction:column;gap:5px;min-width:0;padding:10px;border-radius:14px;background:var(--mw-nm-card);border:.5px solid var(--mw-nm-card-bd);box-shadow:var(--mw-nm-card-sh)}
#mdh-nm-panel .mw-nm-loccard{align-items:center;gap:10px;padding:0;border:0;border-radius:0;background:transparent;box-shadow:none;color:var(--mw-nm-txt)}
#mdh-nm-panel .mw-nm-loccard:hover{border-color:transparent;background:transparent}
#mdh-nm-panel .mw-nm-loccard:focus-visible{outline:2px solid rgba(var(--mw-nm-acc-rgb),.6);outline-offset:2px;border-radius:8px}
#mdh-nm-panel .mw-nm-locinfo{gap:1px}
#mdh-nm-panel .mw-nm-locseller{font-size:13px;font-weight:600;letter-spacing:-.1px;color:var(--mw-nm-txt)}
#mdh-nm-panel .mw-nm-locwhere{font-size:11px;letter-spacing:-.03px;color:var(--mw-nm-ter)}
#mdh-nm-panel .mdh-l4{font-size:11px;letter-spacing:-.03px;color:var(--mw-nm-ter)}
#mdh-nm-panel .mdh-thumb{width:68px;height:68px;flex:0 0 68px;border-radius:8px;background:rgba(var(--mw-nm-acc-rgb),.1);border:.5px solid rgba(var(--mw-nm-acc-rgb),.18)}
#mdh-nm-panel .mdh-map-thumb{flex:0 0 104px;width:104px;border:.5px solid var(--mw-nm-card-bd);border-radius:8px;background:#0b1220;box-shadow:inset 0 0 0 .5px rgba(0,0,0,.18)}
#mdh-nm-panel .mdh-map-thumb:hover{border-color:var(--mw-nm-acc);box-shadow:0 0 0 1px rgba(var(--mw-nm-acc-rgb),.35)}
#mdh-nm-panel .mdh-tag{height:18px;padding:0 6px;border-radius:5px;font-size:10.5px;letter-spacing:-.02px}
#mdh-nm-panel .mdh-tag.mdh-ok{color:var(--mw-nm-ok);background:rgba(48,209,88,.15);border:.5px solid rgba(48,209,88,.32)}
#mdh-nm-panel .mdh-tag.mdh-warn{color:var(--mw-nm-warn);background:rgba(255,159,10,.14);border:.5px solid rgba(255,159,10,.32)}
#mdh-nm-panel .mdh-tag.mdh-unk{color:var(--mw-nm-ter);background:var(--mw-nm-fill);border:.5px solid var(--mw-nm-hair)}
#mdh-nm-panel .mw-nm-marks{gap:6px;padding:0 0 0 78px}
#mdh-nm-panel .mw-nm-markbtn{height:22px;padding:0 9px;border-radius:6px;border:.5px solid var(--mw-nm-hair);background:var(--mw-nm-btn-bg);color:var(--mw-nm-btntx);font:500 11px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;letter-spacing:-.04px;box-shadow:var(--mw-nm-btn-sh)}
#mdh-nm-panel .mw-nm-markbtn:hover{background:var(--mw-nm-btn-bg-h);color:var(--mw-nm-txt)}
#mdh-nm-panel .mw-nm-markbtn.ghost{background:transparent;border-color:var(--mw-nm-hair);color:var(--mw-nm-sec);box-shadow:none}
#mdh-nm-panel .mw-nm-markbtn.ghost:hover{background:var(--mw-nm-fill);color:var(--mw-nm-txt)}
#mdh-nm-panel .mw-nm-mark-lbl{font-size:11px;color:var(--mw-nm-ter)}
/* 底部操作栏：带文字的系统强调色主按钮 + 描边工具栏图标按钮 */
#mdh-nm-panel .mw-nm-btns{gap:6px;padding:11px 26px 13px 16px;border-top:.5px solid var(--mw-nm-hair);background:var(--mw-nm-foot)}
#mdh-nm-panel .mw-nm-btn{height:28px;padding:0 12px;border:.5px solid var(--mw-nm-hair);border-radius:7px;background:var(--mw-nm-btn-bg);color:var(--mw-nm-btntx);font-family:inherit;font-size:12.5px;font-weight:500;line-height:1;letter-spacing:-.03px;box-shadow:var(--mw-nm-btn-sh)}
#mdh-nm-panel .mw-nm-btn:hover{background:var(--mw-nm-btn-bg-h);color:var(--mw-nm-txt)}
#mdh-nm-panel .mw-nm-btn:active{background:var(--mw-nm-fill)}
#mdh-nm-panel .mw-nm-btn.mw-nm-icobtn{width:28px;height:28px;padding:0}
#mdh-nm-panel .mw-nm-btn svg{width:13px;height:13px}
#mdh-nm-panel .mw-nm-btns .mw-nm-btn.primary,#mdh-nm-panel .mw-nm-btns .mw-nm-btn.stop{display:inline-flex;align-items:center;justify-content:center;gap:6px;width:auto;min-width:0;height:28px;padding:0 13px;margin-right:auto;border:.5px solid rgba(0,0,0,.12);border-radius:7px;background:var(--mw-nm-acc);color:var(--mw-nm-acc-on);font-size:12.5px;font-weight:600;letter-spacing:-.03px;box-shadow:0 1px 2px rgba(0,0,0,.16),inset 0 .5px 0 rgba(255,255,255,.28)}
#mdh-nm-panel .mw-nm-btns .mw-nm-btn.primary:hover,#mdh-nm-panel .mw-nm-btns .mw-nm-btn.stop:hover{background:var(--mw-nm-acc);color:var(--mw-nm-acc-on);filter:brightness(1.04)}
#mdh-nm-panel .mw-nm-btns .mw-nm-btn.primary .mw-nm-sr,#mdh-nm-panel .mw-nm-btns .mw-nm-btn.stop .mw-nm-sr{position:static!important;width:auto!important;height:auto!important;margin:0;clip:auto!important;overflow:visible;white-space:nowrap}
#mdh-nm-panel .mw-nm-btn.primary svg,#mdh-nm-panel .mw-nm-btn.stop svg{width:12px;height:12px}
#mdh-nm-panel .mw-nm-resize::before,#mdh-nm-panel .mw-nm-resize::after{border-color:var(--mw-nm-ter)}
/* 设置页 / 推送历史（面板内浮层）：浅色纸面 + 白色分组卡片 + 白色输入框 */
#mdh-nm-panel .mw-nm-set{top:52px;border-radius:0 0 12px 12px;background:var(--mw-nm-sheet)}
#mdh-nm-panel .mw-nm-set-head{padding:12px 16px 8px}
#mdh-nm-panel .mw-nm-set-head > b{font-size:14px;font-weight:600;letter-spacing:-.1px;color:var(--mw-nm-txt)}
#mdh-nm-panel .mw-nm-set-head > em{color:var(--mw-nm-ter)}
#mdh-nm-panel .mw-nm-set-x{width:24px;height:24px;background:var(--mw-nm-fill);color:var(--mw-nm-sec);box-shadow:none}
#mdh-nm-panel .mw-nm-set-x:hover{background:var(--mw-nm-fill2);color:var(--mw-nm-txt)}
#mdh-nm-panel .mw-nm-set-scroll{padding:2px 16px 14px}
#mdh-nm-panel .mw-nm-set-card{padding:10px 12px 11px;border-radius:10px;background:var(--mw-nm-card);border:.5px solid var(--mw-nm-card-bd);box-shadow:var(--mw-nm-card-sh)}
#mdh-nm-panel .mw-nm-set-tt{margin:0 0 8px;font-size:11px;font-weight:600;letter-spacing:.1px;color:var(--mw-nm-sec)}
#mdh-nm-panel .mw-nm-set-tip{margin-top:8px;font-size:11px;line-height:1.5;color:var(--mw-nm-ter)}
#mdh-nm-panel .mw-nm-grid{padding:4px 10px;border-radius:10px;background:var(--mw-nm-fill);border:.5px solid var(--mw-nm-hair)}
#mdh-nm-panel .mw-nm-grid > *{box-shadow:inset 0 -.5px 0 var(--mw-nm-hair)}
#mdh-nm-panel .mw-nm-grid span{color:var(--mw-nm-sec)}
#mdh-nm-panel .mw-nm-grid b{color:var(--mw-nm-txt);font-weight:500}
#mdh-nm-panel .mw-nm-ok-text{color:var(--mw-nm-ok)!important}
#mdh-nm-panel .mw-nm-bad-text{color:var(--mw-nm-bad)!important}
#mdh-nm-panel .mw-nm-set-row{box-shadow:inset 0 -.5px 0 var(--mw-nm-hair)}
#mdh-nm-panel .mw-nm-set-row > span{color:var(--mw-nm-sec)}
#mdh-nm-panel .mw-nm-int i{color:var(--mw-nm-ter)}
#mdh-nm-panel .mw-nm-int input{height:26px;border:.5px solid var(--mw-nm-input-bd);border-radius:6px;background:var(--mw-nm-input);box-shadow:none;color:var(--mw-nm-txt);font-size:12.5px;font-weight:500}
#mdh-nm-panel .mw-nm-int input:focus{border-color:rgba(var(--mw-nm-acc-rgb),.75);background:var(--mw-nm-input);box-shadow:0 0 0 3px rgba(var(--mw-nm-acc-rgb),.2)}
#mdh-nm-panel .mw-nm-tabs-head{color:var(--mw-nm-sec);font-size:11px;letter-spacing:.1px}
#mdh-nm-panel .mw-nm-perrow{padding:6px 8px;border:.5px solid var(--mw-nm-hair);border-radius:8px;background:var(--mw-nm-card);color:var(--mw-nm-txt)}
#mdh-nm-panel .mw-nm-perrow:hover{border-color:var(--mw-nm-hair);background:var(--mw-nm-fill)}
#mdh-nm-panel .mw-nm-tabrow{background:rgba(var(--mw-nm-acc-rgb),.06);border-color:rgba(var(--mw-nm-acc-rgb),.22)}
#mdh-nm-panel .mw-nm-tabid{color:var(--mw-nm-ter)}
#mdh-nm-panel .mw-nm-tabcur{color:var(--mw-nm-acc);background:rgba(var(--mw-nm-acc-rgb),.12);border:.5px solid rgba(var(--mw-nm-acc-rgb),.26)}
#mdh-nm-panel .mw-nm-itemfilter i{color:var(--mw-nm-ter)}
#mdh-nm-panel .mw-nm-itemfilter input{height:22px;border:.5px solid var(--mw-nm-input-bd);border-radius:5px;background:var(--mw-nm-input);box-shadow:none;color:var(--mw-nm-txt);font-size:11px;font-weight:500}
#mdh-nm-panel .mw-nm-itemfilter input::placeholder{color:var(--mw-nm-ter);font-weight:400}
#mdh-nm-panel .mw-nm-itemfilter input.own{border-color:rgba(var(--mw-nm-acc-rgb),.55);background:rgba(var(--mw-nm-acc-rgb),.1);color:var(--mw-nm-txt);box-shadow:none}
#mdh-nm-panel .mw-nm-itemfilter input:focus{border-color:rgba(var(--mw-nm-acc-rgb),.8);background:var(--mw-nm-input);box-shadow:0 0 0 2.5px rgba(var(--mw-nm-acc-rgb),.2)}
#mdh-nm-panel .mw-nm-rm{color:var(--mw-nm-ter)}
#mdh-nm-panel .mw-nm-rm:hover{color:var(--mw-nm-txt);background:var(--mw-nm-fill2)}
#mdh-nm-panel .mw-nm-add input{height:28px;border:.5px solid var(--mw-nm-input-bd);border-radius:7px;background:var(--mw-nm-input);color:var(--mw-nm-txt);box-shadow:none}
#mdh-nm-panel .mw-nm-add input::placeholder{color:var(--mw-nm-ter)}
#mdh-nm-panel .mw-nm-add input:focus{border-color:rgba(var(--mw-nm-acc-rgb),.8);box-shadow:0 0 0 3px rgba(var(--mw-nm-acc-rgb),.2)}
#mdh-nm-panel .mw-nm-set-foot{padding:11px 26px 13px 16px;border-top:.5px solid var(--mw-nm-hair);background:var(--mw-nm-sheet)}
#mdh-nm-panel .mw-nm-set-hint{color:var(--mw-nm-ter)}
#mdh-nm-panel [data-el="setMsg"]:not(:empty){color:var(--mw-nm-bad)}
#mdh-nm-panel [data-el="setMsg"]:empty::before{color:var(--mw-nm-ter)}
#mdh-nm-panel .mw-nm-set-foot .mw-nm-btn.primary{display:inline-flex;align-items:center;justify-content:center;gap:5px;flex:0 0 auto;width:auto;height:28px;padding:0 15px;border:.5px solid rgba(0,0,0,.12);border-radius:7px;background:var(--mw-nm-acc);color:var(--mw-nm-acc-on);font-size:12.5px;font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.16),inset 0 .5px 0 rgba(255,255,255,.28)}
#mdh-nm-panel .mw-nm-set-foot .mw-nm-btn.primary:hover{background:var(--mw-nm-acc);color:var(--mw-nm-acc-on);filter:brightness(1.04)}
#mdh-nm-panel .mw-nm-set-foot .mw-nm-btn.primary .mw-nm-sr{position:static!important;width:auto!important;height:auto!important;margin:0;clip:auto!important;overflow:visible;white-space:nowrap}
/* 收起胶囊 */
#mdh-nm-fab{height:34px;padding:0 13px;border:.5px solid var(--mw-nm-panel-bd);border-radius:999px;background:var(--mw-nm-panel-bg);color:var(--mw-nm-txt);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;font-size:12px;font-weight:600;letter-spacing:-.05px;box-shadow:var(--mw-nm-panel-sh);-webkit-backdrop-filter:blur(40px) saturate(180%);backdrop-filter:blur(40px) saturate(180%)}
#mdh-nm-fab[data-on="1"]{border-color:rgba(48,209,88,.45)}
#mdh-nm-fab .mw-nm-fab-badge{background:var(--mw-nm-acc);color:var(--mw-nm-acc-on);font-weight:700}
/* 店铺位置大图弹窗（#mdh-map-pop-mask）：同步浅色与深色 */
#mdh-map-pop-mask{background:rgba(0,0,0,.32);color:var(--mw-nm-txt);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","SF Pro Display","PingFang SC","Helvetica Neue",sans-serif}
#mdh-map-pop-mask .mdh-map-pop{border-radius:14px;background:var(--mw-nm-pop);border:.5px solid var(--mw-nm-pop-bd);box-shadow:0 0 0 .5px rgba(0,0,0,.12),0 28px 64px rgba(0,0,0,.28);-webkit-backdrop-filter:blur(40px) saturate(180%);backdrop-filter:blur(40px) saturate(180%);color:var(--mw-nm-txt)}
#mdh-map-pop-mask .mdh-map-pop-title{color:var(--mw-nm-txt);font-weight:600;letter-spacing:-.1px}
#mdh-map-pop-mask .mdh-map-pop-close{width:26px;height:26px;border:.5px solid var(--mw-nm-hair);border-radius:7px;background:var(--mw-nm-btn-bg);color:var(--mw-nm-btntx);box-shadow:var(--mw-nm-btn-sh)}
#mdh-map-pop-mask .mdh-map-pop-close:hover{background:var(--mw-nm-btn-bg-h);color:var(--mw-nm-txt)}
#mdh-map-pop-mask .mdh-map-pop-stage{border:.5px solid var(--mw-nm-hair);border-radius:10px;background:#0b1220}
#mdh-map-pop-mask .mdh-map-pop-info{color:var(--mw-nm-sec)}
#mdh-map-pop-mask .mdh-map-pop-info b{color:var(--mw-nm-txt)}
#mdh-map-pop-mask .mdh-map-pop-btn{border:.5px solid rgba(0,0,0,.12);background:var(--mw-nm-acc);color:var(--mw-nm-acc-on);box-shadow:0 1px 2px rgba(0,0,0,.16),inset 0 .5px 0 rgba(255,255,255,.26)}
#mdh-map-pop-mask .mdh-map-pop-btn:hover{background:var(--mw-nm-acc);color:var(--mw-nm-acc-on);filter:brightness(1.05)}
/* 间距收口：盒模型统一、窄标题栏避让、无保存几何时设置/历史页自动加高、行高与主脚本一致 */
#mdh-map-pop-mask,#mdh-map-pop-mask *{box-sizing:border-box}
#mdh-map-pop-mask .mdh-map-pop{width:min(860px,100%)}
@container (max-width:348px){#mdh-nm-panel .mw-nm-sub{display:none!important}}
#mdh-nm-panel:not([data-geom]):has(.mw-nm-set:not([hidden])){height:min(680px,calc(100vh - 32px))}
#mdh-nm-panel .mw-nm-set-row{min-height:38px}
#mdh-nm-panel .mw-nm-int{gap:6px}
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
        else if (k === 'html') el.innerHTML = v;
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

  function btnIcon(elKey, icon, label, title, cls) {
    const b = h('button', { type: 'button', class: cls || 'mw-nm-btn mw-nm-icobtn', title: title || label, 'data-el': elKey }, h('span', { class: 'mw-nm-sr', text: label }));
    b.querySelector('.mw-nm-sr').before(...Array.from(h('span', { html: icoSvg(icon) }).childNodes));
    return b;
  }

  // ---------------------------------------------------------------- 主题配色（与 mesos 相同的算法与存储键）

  function parseHexColor(raw) {
    let s = String(raw == null ? '' : raw).trim().toLowerCase();
    if (!s) return null;
    if (s.charAt(0) !== '#') s = '#' + s;
    if (/^#[0-9a-f]{3}$/.test(s)) s = '#' + s.charAt(1) + s.charAt(1) + s.charAt(2) + s.charAt(2) + s.charAt(3) + s.charAt(3);
    if (!/^#[0-9a-f]{6}$/.test(s)) return null;
    return { hex: s, r: parseInt(s.slice(1, 3), 16), g: parseInt(s.slice(3, 5), 16), b: parseInt(s.slice(5, 7), 16) };
  }

  function mixRgb(a, b, t) {
    return [0, 1, 2].map(function (i) { return Math.round(a[i] + (b[i] - a[i]) * t); });
  }

  // 面板外观：light（浅色，默认）/ dark（深色）/ auto（跟随系统）——与 mesos 新上架监控同语义
  function parseAppearance(raw) {
    const s = String(raw == null ? '' : raw).trim().toLowerCase();
    if (s === 'light' || s === 'dark' || s === 'auto') return s;
    if (s === '' || s === 'default' || s === 'reset') return DEFAULT_APPEAR;
    return null;
  }

  // 当前实际生效的外观（auto 时跟随 prefers-color-scheme）
  function resolvedAppearance() {
    if (appearancePref === 'light' || appearancePref === 'dark') return appearancePref;
    try {
      if (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
    } catch (e) { /* ignore */ }
    return 'light';
  }

  // 设置外观：light / dark / auto / null（恢复默认）；非法值返回 false
  function setAppearance(raw) {
    const v = parseAppearance(raw);
    if (!v) return false;
    appearancePref = v;
    try {
      if (v === DEFAULT_APPEAR) localStorage.removeItem(LS_APPEAR);
      else localStorage.setItem(LS_APPEAR, v);
    } catch (e) { /* ignore */ }
    applyTheme();
    return true;
  }

  function loadAppearance() {
    appearancePref = DEFAULT_APPEAR;
    try {
      const parsed = parseAppearance(localStorage.getItem(LS_APPEAR));
      if (parsed) appearancePref = parsed;
    } catch (e) { /* ignore */ }
  }

  function appearance() {
    return { mode: appearancePref, current: resolvedAppearance(), defaultMode: DEFAULT_APPEAR };
  }

  function applyTheme() {
    const p = parseHexColor(themeColor) || parseHexColor(DEFAULT_THEME);
    const ap = resolvedAppearance();
    // 浅色外观下强调色文字压深才够对比；深色外观下提亮
    const ink = ap === 'light' ? mixRgb([p.r, p.g, p.b], [0, 0, 0], 0.34) : mixRgb([p.r, p.g, p.b], [255, 255, 255], 0.62);
    const hi = mixRgb([p.r, p.g, p.b], [255, 255, 255], 0.22);
    // 兼容旧接口的不透明面板底色（深色底按主色染 22%）；外观实际背景走 CSS 变量（毛玻璃 / 浅色材质）
    const bg = mixRgb([11, 18, 32], [p.r, p.g, p.b], 0.22);
    const lin = function (c) { c = c / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
    const lum = 0.2126 * lin(p.r) + 0.7152 * lin(p.g) + 0.0722 * lin(p.b);
    const on = lum > 0.28 ? '#14100a' : '#ffffff';
    const root = document.documentElement;
    if (!root) return;
    const set = (k, v) => root.style.setProperty(k, v);
    set('--mw-nm-acc', p.hex);
    set('--mw-nm-acc-rgb', [p.r, p.g, p.b].join(','));
    set('--mw-nm-acc-ink', 'rgb(' + ink.join(',') + ')');
    set('--mw-nm-acc-ink-rgb', ink.join(','));
    set('--mw-nm-acc-on', on);
    set('--mw-nm-acc-hi', 'rgb(' + hi.join(',') + ')');
    set('--mw-nm-bg-rgb', bg.join(','));
    if (els && els.panel) els.panel.setAttribute('data-appearance', ap);
    if (fabEl) fabEl.setAttribute('data-appearance', ap);
    if (mapPopMask) mapPopMask.setAttribute('data-appearance', ap);
    syncThemeUI();
  }

  function loadTheme() {
    themeColor = DEFAULT_THEME;
    try {
      const raw = localStorage.getItem(LS_THEME);
      if (raw) {
        const parsed = parseHexColor(raw);
        if (parsed) themeColor = parsed.hex;
      }
    } catch (e) { /* ignore */ }
  }

  function setTheme(raw) {
    const s = String(raw == null ? '' : raw).trim().toLowerCase();
    let hex;
    if (s === '' || s === 'default' || s === 'reset') hex = DEFAULT_THEME;
    else {
      const preset = THEME_PRESETS.find((t) => t.key === s || t.color.toLowerCase() === s);
      const parsed = parseHexColor(preset ? preset.color : s);
      if (!parsed) return false;
      hex = parsed.hex;
    }
    themeColor = hex;
    try {
      if (themeColor === DEFAULT_THEME) localStorage.removeItem(LS_THEME);
      else localStorage.setItem(LS_THEME, themeColor);
    } catch (e) { /* ignore */ }
    applyTheme();
    return true;
  }

  function syncThemeUI() {
    if (!els || !els.panel) return;
    els.panel.querySelectorAll('.mw-nm-swatch').forEach((b) => {
      b.classList.toggle('on', String(b.getAttribute('data-color') || '').toLowerCase() === themeColor);
    });
    if (els.themeColor && document.activeElement !== els.themeColor && els.themeColor.value !== themeColor) els.themeColor.value = themeColor;
  }

  function setThemePop(open) {
    if (!els || !els.themePop) return;
    const next = open == null ? !!els.themePop.hidden : !!open;
    els.themePop.hidden = !next;
    if (els.btnTheme) els.btnTheme.setAttribute('aria-expanded', next ? 'true' : 'false');
    if (next) syncThemeUI();
  }

  function buildThemeSwatches() {
    const box = els.swatches;
    if (!box) return;
    box.textContent = '';
    THEME_PRESETS.forEach((t) => {
      box.appendChild(h('button', {
        type: 'button', class: 'mw-nm-swatch', title: t.name, 'aria-label': '面板颜色：' + t.name,
        dataset: { color: t.color, key: t.key }, style: 'background:' + t.color,
        onClick: (e) => { e.stopPropagation(); setTheme(t.key); setThemePop(false); },
      }));
    });
  }

  // ---------------------------------------------------------------- 面板位置与尺寸（与 mesos 一致的 {left,top,width,height} 模型）

  function viewSize() {
    return { w: Math.max(1, innerWidth || 1024), h: Math.max(1, innerHeight || 768) };
  }

  function clampGeom(g) {
    const v = viewSize();
    const m = 6;
    const minW = Math.min(420, v.w - m * 4);
    const minH = Math.min(240, v.h - m * 4);
    const maxW = Math.max(minW, v.w - m * 2);
    const maxH = Math.max(minH, v.h - m * 2);
    const width = Math.max(minW, Math.min(Math.round(Number(g.width) || 760), maxW));
    const height = Math.max(minH, Math.min(Math.round(Number(g.height) || 420) || minH, maxH));
    const left = Math.max(m, Math.min(Math.round(Number(g.left) || 0), Math.max(m, v.w - width - m)));
    const top = Math.max(m, Math.min(Math.round(Number(g.top) || 0), Math.max(m, v.h - height - m)));
    return { left, top, width, height };
  }

  function panelEffectiveWidth() {
    const v = viewSize();
    const w = panelGeom ? panelGeom.width : Math.min(760, v.w - 32);
    return Math.max(320, Math.min(w, v.w - 12));
  }

  function applyPanelCols() {
    if (els && els.panel) els.panel.setAttribute('data-cols', panelEffectiveWidth() >= 680 ? '2' : '1');
  }

  function applyGeom() {
    if (!els || !els.panel) return;
    const p = els.panel;
    if (state.zoomed) {
      const v = viewSize();
      panelGeom = clampGeom({ left: 8, top: 8, width: v.w - 16, height: v.h - 16 });
    } else if (panelGeom) {
      panelGeom = clampGeom(panelGeom);
    }
    if (panelGeom) {
      p.style.left = panelGeom.left + 'px';
      p.style.top = panelGeom.top + 'px';
      p.style.right = 'auto';
      p.style.bottom = 'auto';
      p.style.width = panelGeom.width + 'px';
      p.style.height = panelGeom.height + 'px';
      p.setAttribute('data-geom', '1');
    } else {
      p.style.left = '';
      p.style.top = '';
      p.style.right = '';
      p.style.bottom = '';
      p.style.width = '';
      p.style.height = '';
      p.removeAttribute('data-geom');
    }
    applyPanelCols();
  }

  function saveGeom() {
    state.settings.geom = panelGeom ? Object.assign({}, panelGeom) : null;
    persistSettings();
  }

  function toggleZoom() {
    if (state.zoomed) {
      state.zoomed = false;
      panelGeom = zoomRestore;
      zoomRestore = null;
    } else {
      zoomRestore = panelGeom ? Object.assign({}, panelGeom) : null;
      state.zoomed = true;
    }
    applyGeom();
    render();
    return state.zoomed;
  }

  function setMinimized(v) {
    setThemePop(false);
    state.settings.minimized = !!v;
    persistSettings();
    render();
  }

  function closePanel() {
    setThemePop(false);
    els.setPage.hidden = true;
    els.histPage.hidden = true;
    state.closed = true;
    render();
  }

  // ---------------------------------------------------------------- 面板构建

  function buildPanel() {
    const lights = h('span', { class: 'mw-nm-lights' },
      h('button', { type: 'button', class: 'mw-nm-light mw-nm-close', 'data-el': 'btnClose', title: '关闭面板（本次页面内隐藏，点右下角胶囊恢复）' }),
      h('button', { type: 'button', class: 'mw-nm-light mw-nm-min', 'data-el': 'btnMin', title: '最小化（收起到右下角小胶囊）' }),
      h('button', { type: 'button', class: 'mw-nm-light mw-nm-zoom', 'data-el': 'btnZoom', title: '最大化 / 还原（双击标题栏也可以）' })
    );

    const head = h('div', { class: 'mw-nm-head', 'data-el': 'head', title: '按住拖动可移动面板；双击标题栏最大化 / 还原' },
      lights,
      h('b', { class: 'mw-nm-title', 'data-el': 'itemName', text: '新上架监控' }),
      h('span', { class: 'mw-nm-light mw-nm-led', role: 'status', 'data-el': 'dot' }),
      h('button', { type: 'button', class: 'mw-nm-theme-btn', 'data-el': 'btnTheme', title: '换个面板颜色', 'aria-expanded': 'false' }, h('i', { class: 'mw-nm-theme-dot' })),
      h('button', { type: 'button', class: 'mw-nm-snd', 'data-el': 'btnMute', title: '通知提示音：开（点击静音）', html: SOUND_SVG }),
      h('span', { class: 'mw-nm-sub', 'data-el': 'intervalPill', text: '30s' })
    );

    const themePop = h('div', { class: 'mw-nm-theme-pop', 'data-el': 'themePop', hidden: true },
      h('div', { class: 'mw-nm-theme-tt' }, h('span', { text: '面板颜色' }), h('em', { text: '与 mesos 监控同款配色' })),
      h('div', { class: 'mw-nm-swatches', 'data-el': 'swatches' }),
      h('div', { class: 'mw-nm-theme-custom' },
        h('label', { text: '自定义' }, h('input', { type: 'color', 'data-el': 'themeColor', value: '#007aff' })),
        h('button', { type: 'button', 'data-el': 'btnThemeReset', title: '恢复默认配色', html: icoSvg('reset', 12) })
      )
    );

    const statusbar = h('div', { class: 'mdh-statusbar' },
      h('span', { 'data-el': 'status' }),
      h('span', { 'data-el': 'meta' })
    );
    const msg = h('div', { class: 'mw-nm-msg', 'data-el': 'msg' });

    const btnClearCards = h('button', { type: 'button', 'data-el': 'btnClearCards', title: '清空最近的通知卡片（推送历史保留）' });
    btnClearCards.innerHTML = icoSvg('trash', 12);

    const cards = h('div', { class: 'mw-nm-locs-list', 'data-el': 'cards' });
    const locs = h('div', { class: 'mw-nm-locs', 'data-el': 'locs', hidden: true },
      h('div', { class: 'mw-nm-locs-head' },
        h('b', { 'data-el': 'locsHead', text: '新上架通知' }),
        btnClearCards
      ),
      cards
    );
    const empty = h('div', { class: 'mw-nm-feed-empty', 'data-el': 'empty', text: '还没有新上架通知。点击左下角「▶」开启监控开始监控；点右下角齿轮添加更多物品。' });

    const body = h('div', { class: 'mw-nm-body' }, statusbar, msg, locs, empty);

    const btns = h('div', { class: 'mw-nm-btns' },
      btnIcon('btnToggle', 'play', '开启监控', '开启监控：开始定时刷新并通知新上架', 'mw-nm-btn primary mw-nm-icobtn'),
      btnIcon('btnCheck', 'refresh', '立即检查', '立即检查：马上查一轮所有监控物品'),
      btnIcon('btnTest', 'bell', '测试通知', '测试通知：发一条浏览器通知试试'),
      btnIcon('btnHist', 'history', '历史', '推送历史：查看所有被推送过的新上架通知'),
      btnIcon('btnSettings', 'gear', '设置', '设置：运行状态、检查间隔、价格上限与监控物品', 'mw-nm-btn mw-nm-icobtn mw-nm-setbtn')
    );

    const stRow = (label, key) => h('span', { text: label });
    const gridPair = (label, key) => [h('span', { text: label }), h('b', { 'data-el': key, text: '—' })];

    const setPage = h('div', { class: 'mw-nm-set', 'data-el': 'setPage', hidden: true },
      h('div', { class: 'mw-nm-set-head' },
        h('b', { text: '设置' }),
        h('em', { text: '改好后点「✓」收起设置' }),
        h('button', { type: 'button', class: 'mw-nm-set-x', 'data-el': 'setClose', title: '关闭设置（不保存本次未保存修改）' }, '×')
      ),
      h('div', { class: 'mw-nm-set-scroll' },
        h('div', { class: 'mw-nm-set-grid' },
          h('div', { class: 'mw-nm-set-left' },
            h('section', { class: 'mw-nm-set-card' },
              h('div', { class: 'mw-nm-set-tt' }, h('span', { text: '运行状态' })),
              h('div', { class: 'mw-nm-grid' },
                gridPair('状态', 'state'),
                gridPair('抓取标签页', 'role'),
                gridPair('当前页在售', 'count'),
                gridPair('新上架累计', 'found'),
                gridPair('上次检查', 'last'),
                gridPair('下次检查', 'next'),
                gridPair('检查间隔', 'intSum'),
                gridPair('监控物品', 'items')
              )
            ),
            h('section', { class: 'mw-nm-set-card' },
              h('div', { class: 'mw-nm-set-tt' }, h('span', { text: '检查频率与提醒' })),
              h('div', { class: 'mw-nm-set-row' },
                h('span', { text: '检查间隔' }),
                h('b', { class: 'mw-nm-int' }, h('input', { type: 'number', 'data-el': 'setInterval', min: 10, max: 3600, step: 1, value: 30 }), h('i', { text: '秒' }))
              ),
              h('div', { class: 'mw-nm-set-row' },
                h('span', { text: '全局价格上限' }),
                h('b', { class: 'mw-nm-int' }, h('input', { type: 'text', 'data-el': 'setPmax', value: '', placeholder: '不限' }), h('i', { text: '金币' }))
              ),
              h('div', { class: 'mw-nm-set-row' },
                h('span', { text: '只提醒「确认还在」' }),
                h('input', { type: 'checkbox', 'data-el': 'setOnlyConfirmed' })
              ),
              h('div', { class: 'mw-nm-set-row' },
                h('span', { text: '浏览器桌面通知' }),
                h('input', { type: 'checkbox', 'data-el': 'setNotify' })
              ),
              h('div', { class: 'mw-nm-set-tip', text: '价格上限支持 16000 / 16k / 1.6万，留空 = 不限。10–3600 秒；站点每天 1,500 次刷新额度（物品页自动刷新也算），物品多时把间隔调大些。' })
            ),
            h('section', { class: 'mw-nm-set-card' },
              h('div', { class: 'mw-nm-set-tt' }, h('span', { text: '手动添加物品' })),
              h('div', { class: 'mw-nm-add' },
                h('input', { type: 'text', 'data-el': 'addItemInput', placeholder: '物品 ID 或链接，如 69 或 /item/69', autocomplete: 'off', spellcheck: 'false' }),
                h('button', { type: 'button', class: 'mw-nm-btn mw-nm-icobtn', 'data-el': 'btnAddItem', title: '添加物品' })
              ),
              h('div', { class: 'mw-nm-set-tip', 'data-el': 'itemMsg' }),
              h('div', { class: 'mw-nm-set-tip', text: '所有标签页共用这份清单；打开物品页也会自动把该物品加进清单。' })
            )
          ),
          h('div', { class: 'mw-nm-set-right' },
            h('section', { class: 'mw-nm-set-card' },
              h('div', { class: 'mw-nm-tabs-head' }, h('span', { 'data-el': 'itemsHead', text: '监控的物品' }), h('span', { text: '单独价≤ 留空跟随全局' })),
              h('div', { class: 'mw-nm-tabs', 'data-el': 'itemList' }),
              h('div', { class: 'mw-nm-set-tip', text: '点 × 移除物品（移除当前页物品也可以）；每行「价≤」只对该物品生效（留空 = 跟随全局价格上限）。改动在所有标签页同步。' })
            )
          )
        )
      ),
      h('div', { class: 'mw-nm-set-foot' },
        h('span', { class: 'mw-nm-set-hint' }, h('span', { 'data-el': 'setMsg' })),
        h('button', { type: 'button', class: 'mw-nm-btn primary mw-nm-icobtn', 'data-el': 'setSave', title: '保存并收起设置（Esc）' })
      )
    );

    const histPage = h('div', { class: 'mw-nm-set', 'data-el': 'histPage', hidden: true },
      h('div', { class: 'mw-nm-set-head' },
        h('b', { text: '推送历史' }),
        h('span', { 'data-el': 'histCount', text: '', style: 'font-size:11px;color:rgba(235,235,245,.5)' }),
        h('button', { type: 'button', class: 'mw-nm-set-x', 'data-el': 'btnHistBack', title: '返回主面板', style: 'margin-left:auto' }, '×')
      ),
      h('div', { class: 'mw-nm-set-scroll' },
        h('div', { class: 'mw-nm-locs-head', style: 'margin-bottom:8px' },
          h('b', { text: '被通知过的新上架（点卡片定位）' }),
          h('button', { type: 'button', 'data-el': 'btnClearHist', title: '清空推送历史', style: 'width:auto;padding:0 8px' }, '清空')
        ),
        h('div', { class: 'mdh-hist-list', 'data-el': 'histCards' })
      )
    );

    const panel = h('div', { id: 'mdh-nm-panel', 'data-el': 'panel', 'data-min': '0', 'data-closed': '0', 'data-on': '0', 'data-cols': '2' },
      head, themePop, body, btns, setPage, histPage, h('div', { class: 'mw-nm-resize', 'data-el': 'resize', title: '拖动调整面板大小' })
    );

    (document.body || document.documentElement).appendChild(panel);

    fabEl = h('button', { type: 'button', id: 'mdh-nm-fab', 'data-on': '0', title: '展开新上架监控面板', hidden: true },
      h('span', { class: 'mw-nm-fab-ico', text: '🔔' }),
      h('span', { 'data-el': 'fabTxt', text: '新上架监控' }),
      h('i', { class: 'mw-nm-fab-badge', 'data-el': 'fabBadge', hidden: true })
    );
    document.body.appendChild(fabEl);

    // 收集 els 引用
    els = { panel };
    panel.querySelectorAll('[data-el]').forEach((node) => {
      const key = node.getAttribute('data-el');
      if (!els[key]) els[key] = node;
    });
    Object.assign(els, {
      stState: els.state, stRole: els.role, stCount: els.count, stFound: els.found,
      stLast: els.last, stNext: els.next, stIntSum: els.intSum, stItems: els.items,
    });

    // 填充图标按钮内容（icoSvg + sr 文本）
    const fillIco = (node, icon, label) => {
      if (!node) return;
      node.innerHTML = icoSvg(icon) + '<span class="mw-nm-sr">' + label + '</span>';
    };
    fillIco(els.btnToggle, 'play', '开启监控');
    fillIco(els.btnCheck, 'refresh', '立即检查');
    fillIco(els.btnTest, 'bell', '测试通知');
    fillIco(els.btnHist, 'history', '推送历史');
    fillIco(els.btnSettings, 'gear', '设置');
    fillIco(els.btnAddItem, 'plus', '添加');
    fillIco(els.setSave, 'save', '保存');

    // 修正状态表格引用顺序（gridPair 已生成 b[data-el]）
    buildThemeSwatches();

    // 初始几何
    panelGeom = state.settings.geom ? Object.assign({}, state.settings.geom) : null;
    state.closed = false;
    state.zoomed = false;
    loadTheme();
    applyTheme();
    applyGeom();

    bindEvents();
  }

  // ---------------------------------------------------------------- 事件绑定

  function attachPanelDrag() {
    const el = els.panel;
    const head = els.head;
    const grip = els.resize;
    const onDown = (ev, mode) => {
      if (ev.button != null && ev.button !== 0) return;
      if (mode === 'move' && ev.target && ev.target.closest && ev.target.closest('button,input,a,select,textarea')) return;
      ev.preventDefault();
      const r = el.getBoundingClientRect();
      const start = { mx: ev.clientX, my: ev.clientY, left: r.left, top: r.top, width: r.width, height: r.height };
      const doc = document;
      el.classList.add('mw-nm-dragging');
      if (state.zoomed) { state.zoomed = false; zoomRestore = null; }
      const onMove = (e) => {
        const dx = e.clientX - start.mx;
        const dy = e.clientY - start.my;
        panelGeom = mode === 'move'
          ? clampGeom({ left: start.left + dx, top: start.top + dy, width: start.width, height: start.height })
          : clampGeom({ left: start.left, top: start.top, width: start.width + dx, height: start.height + dy });
        applyGeom();
      };
      const onUp = () => {
        doc.removeEventListener('pointermove', onMove);
        doc.removeEventListener('pointerup', onUp);
        doc.removeEventListener('pointercancel', onUp);
        el.classList.remove('mw-nm-dragging');
        saveGeom();
      };
      doc.addEventListener('pointermove', onMove);
      doc.addEventListener('pointerup', onUp);
      doc.addEventListener('pointercancel', onUp);
    };
    head.addEventListener('pointerdown', (ev) => onDown(ev, 'move'));
    head.addEventListener('dblclick', (ev) => {
      if (ev.target && ev.target.closest && ev.target.closest('button,input,a,select,textarea')) return;
      toggleZoom();
    });
    if (grip) grip.addEventListener('pointerdown', (ev) => onDown(ev, 'resize'));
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

    els.btnTheme.addEventListener('click', (e) => { e.stopPropagation(); setThemePop(); });
    els.btnThemeReset.addEventListener('click', (e) => { e.stopPropagation(); setTheme(null); setThemePop(false); });
    els.themeColor.addEventListener('input', () => setTheme(els.themeColor.value));
    els.themePop.addEventListener('click', (e) => e.stopPropagation());

    els.btnSettings.addEventListener('click', () => {
      if (!els.setPage.hidden) closeSettings();
      else openSettings();
    });
    els.btnMin.addEventListener('click', () => setMinimized(true));
    els.btnClose.addEventListener('click', () => closePanel());
    els.btnZoom.addEventListener('click', () => toggleZoom());
    if (fabEl) fabEl.addEventListener('click', () => { state.closed = false; setMinimized(false); });

    els.btnClearCards.addEventListener('click', () => {
      state.cards = [];
      publishShared();
      render();
    });

    els.setSave.addEventListener('click', () => saveSettingsForm());
    els.setClose.addEventListener('click', () => closeSettings());

    els.btnAddItem.addEventListener('click', () => addDraftItem());
    els.addItemInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); addDraftItem(); }
    });
    els.itemList.addEventListener('input', (e) => {
      const inp = e.target.closest('[data-item-pmax]');
      if (!inp || !state.draftItems) return;
      const it = state.draftItems.find((x) => x.id === inp.dataset.itemPmax);
      if (it) {
        it.pmax = String(inp.value || '').trim();
        inp.classList.toggle('own', !!it.pmax);
      }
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

    const stop = () => {
      if (alarm.active) {
        stopAlarm();
        writeJSON(LS_STOP_ALARM, { ts: Date.now() });
        render();
      }
    };
    document.addEventListener('pointerdown', (e) => {
      if (!e.target.closest('#mdh-nm-panel [data-el="themePop"]') && !e.target.closest('#mdh-nm-panel [data-el="btnTheme"]')) setThemePop(false);
      stop();
    }, true);
    document.addEventListener('keydown', stop, true);

    window.addEventListener('resize', () => applyGeom());
    attachPanelDrag();

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (els.themePop && !els.themePop.hidden) { setThemePop(false); return; }
      if (!els.histPage.hidden) closeHistory();
      else if (!els.setPage.hidden) saveSettingsForm();
    });
  }

  // ---------------------------------------------------------------- 设置页物品列表

  function renderItemRows() {
    if (!els || !els.itemList) return;
    const list = els.itemList;
    list.textContent = '';
    for (const it of state.draftItems || []) {
      const isCur = it.id === state.itemId;
      const pmaxInp = h('input', {
        type: 'text', class: 'mw-nm-itemfilter-inp mdh-item-pmax' + (it.pmax ? ' own' : ''),
        placeholder: '跟随全局', value: it.pmax || '', dataset: { itemPmax: it.id },
      });
      list.appendChild(h('div', { class: 'mw-nm-perrow mw-nm-tabrow mdh-item', dataset: { item: it.id } },
        h('div', { class: 'mw-nm-tabmain' },
          h('span', { class: 'mw-nm-pername mdh-item-name', text: it.name || ('物品 #' + it.id) }),
          h('span', { class: 'mw-nm-tabid mdh-item-sub', text: '#' + it.id }),
          isCur ? h('i', { class: 'mw-nm-tabcur', text: '当前页' }) : null,
          h('button', { type: 'button', class: 'mw-nm-rm mdh-item-x', title: '移除', dataset: { itemRemove: it.id } }, '×')
        ),
        h('div', { class: 'mw-nm-itemfilter' }, h('i', { text: '价≤' }), pmaxInp)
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
    const known = state.monitors.find((m) => m.id === id);
    const it = { id, name: known && known.name || (id === state.itemId ? state.itemName : '') || '', pmax: '' };
    state.draftItems.push(it);
    els.addItemInput.value = '';
    renderItemRows();
    const inputEl = els.itemList.querySelector(`[data-item-pmax="${id}"]`);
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
    setThemePop(false);
    els.histPage.hidden = true;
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
    els.btnSettings.setAttribute('aria-expanded', 'true');
    applyPanelCols();
    render();
  }

  function closeSettings() {
    els.setPage.hidden = true;
    els.btnSettings.setAttribute('aria-expanded', 'false');
    state.draftItems = null;
    render();
  }

  function openHistory() {
    setThemePop(false);
    els.setPage.hidden = true;
    state.draftItems = null;
    els.btnSettings.setAttribute('aria-expanded', 'false');
    els.histPage.hidden = false;
    render();
  }

  function closeHistory() {
    els.histPage.hidden = true;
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
      return state.lastCheckAt ? `未开启 · ${multi}上次检查 ${fmtTime(state.lastCheckAt)}` : '未开启 · 点左下角 ▶ 开启监控';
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
    if (cur.total) parts.push(cur.id === state.itemId ? `当前页在售 ${cur.total} 条` : `${cur.name || '物品 #' + cur.id} 在售 ${cur.total} 条`);
    if (meta.low) parts.push(`最低在售 ${meta.low}`);
    if (meta.normal) parts.push(`行情 ${meta.normal}`);
    if (meta.sold) parts.push(`24h 成交 ${meta.sold}`);
    return parts.join(' · ');
  }

  function tickStatusUI() {
    if (!els) return;
    els.status.textContent = statusText();
    if (els.stNext) {
      if (!state.settings.enabled) els.stNext.textContent = '—';
      else if (state.checking || state.remoteChecking) els.stNext.textContent = '检查中…';
      else if (!state.nextCheckAt) els.stNext.textContent = '—';
      else els.stNext.textContent = Math.max(0, Math.ceil((state.nextCheckAt - Date.now()) / 1000)) + ' 秒后';
    }
    if (els.stLast) els.stLast.textContent = state.lastCheckAt ? fmtTime(state.lastCheckAt) : '—';
    if (els.btnMute) els.btnMute.classList.toggle('ringing', !!alarm.active);
  }

  function itemIconFor(n) {
    const m = state.monitors.find((x) => x.id === String(n.itemId || ''));
    if (m && m.meta && m.meta.icon) return m.meta.icon;
    if (!n.itemId || n.itemId === state.itemId) return state.domMeta.icon || '';
    return '';
  }

  // ---------------- 店铺位置图（直接用站点返回的 SVG） ----------------
  function mapSvgEl(svgStr) {
    if (!svgStr) return null;
    let root = null;
    const parsed = new DOMParser().parseFromString(svgStr, 'image/svg+xml');
    if (parsed && parsed.documentElement && parsed.documentElement.tagName.toLowerCase() === 'svg' && !parsed.querySelector('parsererror')) {
      root = document.importNode(parsed.documentElement, true);
    } else {
      const wrap = document.createElement('div');
      wrap.innerHTML = svgStr;
      root = wrap.querySelector('svg');
    }
    if (!root) return null;
    root.classList.add('mdh-map-svg');
    root.removeAttribute('height');
    root.style.width = '100%';
    root.style.height = 'auto';
    return root;
  }

  let mapPopMask = null;
  let mapPopKeyHandler = null;

  function closeMapPop() {
    if (mapPopMask) { mapPopMask.remove(); mapPopMask = null; }
    if (mapPopKeyHandler) { document.removeEventListener('keydown', mapPopKeyHandler, true); mapPopKeyHandler = null; }
  }

  function openMapPop(n) {
    if (!n || !n.map) return;
    closeMapPop();
    const stage = h('div', { class: 'mdh-map-pop-stage' }, mapSvgEl(n.map.fullSvg || n.map.svg));
    const box = h('div', { class: 'mdh-map-pop', role: 'dialog', 'aria-modal': 'true', id: 'mdh-map-pop' },
      h('div', { class: 'mdh-map-pop-head' },
        h('div', { class: 'mdh-map-pop-title', text: `店铺位置图 · ${n.location || '位置未知'}（红框为这家店）` }),
        h('button', { type: 'button', class: 'mdh-map-pop-close', title: '关闭（Esc）', 'aria-label': '关闭位置图', onclick: (e) => { e.stopPropagation(); closeMapPop(); } })
      ),
      stage,
      h('div', { class: 'mdh-map-pop-info' },
        h('span', {}, '物品 ', h('b', { text: (n.itemName || ('#' + n.itemId)) + ' · ' + fmtMoney(n.price) })),
        h('span', {}, '玩家 ', h('b', { text: n.seller || '未知' })),
        n.store ? h('span', {}, '店名 ', h('b', { text: n.store })) : null,
        n.statusText ? h('span', { text: n.statusText }) : null,
        n.listedAgo ? h('span', { text: '上架 ' + n.listedAgo }) : null
      ),
      h('div', { class: 'mdh-map-pop-foot' },
        h('button', { type: 'button', class: 'mdh-map-pop-btn', 'data-act': 'locate', text: '在页面中定位这条挂单', onclick: (e) => { e.stopPropagation(); closeMapPop(); locateListing(n); } }),
        h('a', { class: 'mdh-map-pop-btn', href: `${location.origin}/item/${encodeURIComponent(n.itemId || state.itemId)}?sale_sort=new#on-sale`, target: '_blank', rel: 'noopener', text: '打开物品页 ↗' })
      )
    );
    const closeBtn = box.querySelector('.mdh-map-pop-close');
    if (closeBtn) closeBtn.innerHTML = icoSvg('x', 13);
    mapPopMask = h('div', { id: 'mdh-map-pop-mask', 'data-appearance': resolvedAppearance() }, box);
    mapPopMask.addEventListener('click', (e) => { if (e.target === mapPopMask) closeMapPop(); });
    mapPopKeyHandler = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMapPop(); }
    };
    document.addEventListener('keydown', mapPopKeyHandler, true);
    document.body.appendChild(mapPopMask);
  }

  function cardEl(n, isHist) {
    const tagCls = n.status === 'confirmed' ? 'mdh-ok' : n.status === 'stale' ? 'mdh-warn' : 'mdh-unk';
    const tagText = n.status === 'confirmed' ? '确认还在' : n.status === 'stale' ? '可能已被买走' : '状态未知';
    const iconUrl = itemIconFor(n);
    const thumb = h('span', { class: 'mdh-thumb' }, h('span', { class: 'mdh-thumb-fb', text: '📜' }));
    if (iconUrl) {
      const img = h('img', { src: iconUrl, alt: '', loading: 'lazy' });
      img.addEventListener('error', () => { img.remove(); });
      thumb.appendChild(img);
    }

    const itemLine = (n.itemName ? n.itemName + ' · ' : '') + fmtMoney(n.price);
    const whereLine = [n.location || '位置未知', n.listedAgo ? '上架 ' + n.listedAgo : ''].filter(Boolean).join(' · ');
    const subLine = [
      n.store ? '店名 ' + n.store : '',
      (isHist ? '推送 ' + fmtDateTime(n.foundAt) : '发现 ' + fmtTime(n.foundAt)),
    ].filter(Boolean).join(' · ');

    const cardBody = h('div', { class: 'mw-nm-loccard' },
      thumb,
      h('span', { class: 'mw-nm-locinfo' },
        h('span', { class: 'mdh-l1' },
          h('b', { class: 'mw-nm-locseller', text: n.seller || '未知卖家' }),
          h('span', { class: 'mdh-tag ' + tagCls, text: tagText })
        ),
        h('span', { class: 'mw-nm-locitem mdh-card-item', text: itemLine, title: itemLine }),
        h('span', { class: 'mw-nm-locwhere', text: whereLine, title: whereLine }),
        h('span', { class: 'mdh-l4', text: subLine })
      ),
      n.map ? h('button', {
        type: 'button', class: 'mdh-map-thumb', title: '点击放大店铺位置图（红框为这家店）', 'aria-label': '放大店铺位置图',
        onclick: (e) => { e.preventDefault(); e.stopPropagation(); openMapPop(n); },
      }, mapSvgEl(n.map.svg)) : null
    );

    const wrap = h('div', { class: 'mw-nm-loccard-wrap mdh-card', dataset: { key: n.key || '', item: n.itemId || '' } },
      cardBody,
      h('div', { class: 'mw-nm-marks' },
        n.map ? h('button', { type: 'button', class: 'mw-nm-markbtn', dataset: { cardAct: 'map' }, title: '查看店铺位置大图', text: '位置图' }) : null,
        h('button', { type: 'button', class: 'mw-nm-markbtn', dataset: { cardAct: 'loc' }, title: '在页面中定位这条挂单', text: '定位' }),
        n.sellerUrl ? h('a', { class: 'mw-nm-markbtn ghost', href: n.sellerUrl, target: '_blank', rel: 'noopener', title: '在新标签页打开卖家主页', text: '卖家页 ↗' }) : null,
        h('span', { class: 'mw-nm-mark-lbl', text: n.statusText || n.itemName || '' })
      )
    );
    wrap.addEventListener('click', (e) => {
      if (e.target.closest('a')) { e.stopPropagation(); return; }
      if (e.target.closest('[data-card-act="map"]')) { e.preventDefault(); e.stopPropagation(); openMapPop(n); return; }
      e.preventDefault();
      stopAlarm();
      locateListing(n);
    });
    return wrap;
  }

  function renderCards(container, list, isHist) {
    if (!container) return;
    container.textContent = '';
    for (const n of list) container.appendChild(cardEl(n, isHist));
  }

  function updateSettingsStatus() {
    if (!els.stState) return;
    const s = state.settings;
    els.stState.textContent = s.enabled ? (state.lastError ? '监控中（有错误）' : '监控中 · ' + state.monitors.length + ' 个') : '未开启';
    els.stState.className = s.enabled ? (state.lastError ? 'mw-nm-bad-text' : 'mw-nm-ok-text') : '';
    els.stRole.textContent = !s.enabled ? '—' : state.isLeader ? '本标签页负责抓取' : '同步其他标签页结果';
    const cur = curMonitor();
    els.stCount.textContent = (cur.total || 0) + ' 条';
    els.stFound.textContent = state.history.length + ' 条';
    els.stLast.textContent = state.lastCheckAt ? fmtTime(state.lastCheckAt) : '—';
    els.stIntSum.textContent = s.interval + ' 秒';
    els.stItems.textContent = state.monitors.length
      ? `${state.monitors.length} 个 · ${state.monitors.slice(0, 3).map((m) => m.name || ('#' + m.id)).join('、')}${state.monitors.length > 3 ? ' 等' : ''}`
      : '0 个';
    const ih = els.panel.querySelector('[data-el="itemsHead"]');
    if (ih) ih.textContent = `监控的物品（${state.settings.items.length}）`;
    tickStatusUI();
  }

  function render() {
    if (!els) return;
    const s = state.settings;
    const hasErr = !!(state.lastError || state.monitors.some((m) => m.lastError));
    els.panel.classList.toggle('is-min', !!s.minimized);
    els.panel.setAttribute('data-min', s.minimized ? '1' : '0');
    els.panel.setAttribute('data-closed', state.closed ? '1' : '0');
    els.panel.setAttribute('data-on', s.enabled ? '1' : '0');
    els.panel.setAttribute('data-err', hasErr ? '1' : '0');

    els.itemName.textContent = '新上架监控';
    els.itemName.title = state.monitors.length
      ? state.monitors.map((m) => `${m.name || '物品'} (#${m.id})`).join('、')
      : '新上架监控';
    els.panel.querySelector('[data-el="intervalPill"]').textContent = `${s.interval}s`;
    els.btnMute.classList.toggle('off', !s.sound);
    els.btnMute.classList.toggle('ringing', !!alarm.active);
    els.btnMute.title = s.sound ? '提示音：开（点击静音）' : '提示音：关（点击开启）';
    els.dot.title = statusText();

    if (fabEl) {
      fabEl.hidden = !(s.minimized || state.closed);
      fabEl.setAttribute('data-on', s.enabled ? '1' : '0');
      const badge = fabEl.querySelector('[data-el="fabBadge"]');
      if (badge) {
        badge.hidden = !(state.cards.length > 0);
        badge.textContent = String(state.cards.length);
      }
    }

    const setIcoBtn = (btn, icon, label) => {
      if (!btn) return;
      const want = icon + '|' + label;
      if (btn.dataset.sig === want) return;
      btn.dataset.sig = want;
      btn.innerHTML = icoSvg(icon) + '<span class="mw-nm-sr">' + label + '</span>';
    };
    setIcoBtn(els.btnToggle, s.enabled ? 'pause' : 'play', s.enabled ? '暂停监控' : '开启监控');
    els.btnToggle.classList.toggle('primary', !s.enabled);
    els.btnToggle.classList.toggle('stop', !!s.enabled);
    els.btnToggle.title = s.enabled ? '暂停监控' : '开启监控';
    els.btnCheck.disabled = state.checking;
    els.btnCheck.title = state.checking ? '检查中…' : '立即检查';

    tickStatusUI();
    els.status.classList.toggle('is-err', !!state.lastError);
    els.meta.textContent = metaText();
    els.meta.hidden = !els.meta.textContent;
    els.msg.textContent = state.msg || '';
    els.msg.hidden = !state.msg;

    els.locs.hidden = state.cards.length === 0;
    els.locsHead.textContent = `新上架通知（${state.cards.length}）`;
    renderCards(els.cards, state.cards, false);
    els.empty.hidden = state.cards.length > 0;

    renderCards(els.histCards, state.history, true);
    els.histCount.textContent = state.history.length ? `（${state.history.length} 条）` : '（暂无）';
    els.btnHist.title = state.history.length ? `推送历史（${state.history.length} 条）` : '推送历史（空）';
    updateSettingsStatus();
  }

  // ---------------------------------------------------------------- 启动

  function syncPageContext() {
    const m = location.pathname.match(/^\/item\/(\d+)/);
    state.itemId = m ? m[1] : '';
    state.lastPath = location.pathname + location.search;
    if (state.itemId) {
      const domRows = parseListingsFromDoc(document);
      const domMeta = parseMeta(document, domRows);
      state.domRows = domRows;
      state.domMeta = domMeta;
      if (domMeta.name) state.itemName = domMeta.name;
      if (!domMeta.name || !state.itemName) {
        state.itemName = clean(document.title || '').replace(/\s*[·\-|]\s*大富豪\s*$/, '');
      }
      // 当前页物品自动并入共享监控清单（所有标签页共用同一份 settings.items）
      if (!state.settings.items.some((x) => x.id === state.itemId)) {
        const known = state.monitors.find((mm) => mm.id === state.itemId);
        state.settings.items.push({ id: state.itemId, name: state.itemName || (known && known.name) || '', pmax: '' });
        persistSettings();
      }
    } else {
      state.domRows = [];
      state.domMeta = {};
      state.itemName = '';
    }
  }

  // 站内无刷新跳转（pushState / replaceState / popstate）时同步当前页物品与面板
  function onUrlChange() {
    syncPageContext();
    syncMonitors();
    if (state.settings.enabled && state.isLeader && !state.checking) {
      // 已有基线的物品不受影响直接 diff；新加入且没有基线的物品下一轮自动补基线
      state.nextCheckAt = Date.now() + 800;
    }
    render();
    // SPA 可能先改 URL 再异步替换 DOM，延迟再读一次当前页名称/行情
    setTimeout(() => {
      syncPageContext();
      syncMonitors();
      render();
    }, 700);
  }

  function init() {
    loadSettings();
    state.history = loadHistory();
    syncPageContext();
    syncMonitors();
    applyShared(readJSON(LS_SHARED, null), true);

    refreshLeadership();
    injectStyle();
    loadAppearance();
    buildPanel();
    // 外观为 auto 时跟随系统深浅色切换
    try {
      const mq = (typeof window !== 'undefined' && window.matchMedia) ? window.matchMedia('(prefers-color-scheme: dark)') : null;
      if (mq) {
        const onScheme = () => { if (appearancePref === 'auto') applyTheme(); };
        if (mq.addEventListener) mq.addEventListener('change', onScheme);
        else if (mq.addListener) mq.addListener(onScheme);
      }
    } catch (e) { /* ignore */ }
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
      setTheme: (c) => setTheme(c),
      getTheme: () => themeColor,
      resetTheme: () => setTheme(null),
      theme: () => ({
        color: themeColor,
        defaultColor: DEFAULT_THEME,
        presets: THEME_PRESETS.map((t) => ({ key: t.key, name: t.name, color: t.color })),
      }),
      setAppearance: (m) => setAppearance(m),
      appearance: () => appearance(),
      resetAppearance: () => setAppearance(null),
      openPanel: () => { state.closed = false; setMinimized(false); },
      openSettings,
      closeSettings,
      openHistory,
      closeHistory,
      openMapPop,
      closeMapPop,
      parseRowMap,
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
        if (state.itemId && !state.settings.items.some((x) => x.id === state.itemId)) {
          state.settings.items.push({ id: state.itemId, name: state.itemName || '', pmax: '' });
        }
        persistSettings();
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
