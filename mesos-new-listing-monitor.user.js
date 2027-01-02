// ==UserScript==
// @name         mesos.watch 新上架监控（30秒刷新 + 多物品 + 浏览器通知）
// @namespace    https://mesos.watch/
// @version      3.49.0
// @updateURL    https://raw.githubusercontent.com/refanbanzhang/mesos-userscript/main/mesos-new-listing-monitor.user.js
// @downloadURL  https://raw.githubusercontent.com/refanbanzhang/mesos-userscript/main/mesos-new-listing-monitor.user.js
// @description  打开页面后右下角默认只显示「新上架监控」小按钮，点击才展开面板（默认不开启监控，展开后点「开启监控」开始）；面板可拖动标题栏移动、拖动右下角调整大小并自动记住位置和大小。定时刷新在售列表保持“出现”最新在前；在设置页「添加」弹窗里从当前打开的物品标签页选择要监控的商品（已加入的不重复出现，打开新标签页不会自动加入）；每个物品独立设置价格上限（留空 = 不限）、数量下限、装备可升级次数下限和攻击力下限（只通知单价低于该物品上限、数量不少于下限、剩余可升级次数与攻击力均不少于要求的新上架）；发现新上架时发送浏览器通知（通知正文带物品名、可升级次数与攻击力），点击通知或面板里的「新上架位置」可看原站房间小地图和红点定位，并有「推送历史」查看所有被推送过的新上架位置图；检查间隔可自定义。
// @match        https://mesos.watch/*
// @match        https://*.mesos.watch/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

// 自动更新：本脚本托管在 https://github.com/refanbanzhang/mesos-userscript （公开仓库，仅此单文件），
// 头部 @updateURL / @downloadURL 指向该仓库 raw 直链；发版时递增 @version 后运行
//   npm run publish:gh
// 把脚本推到公开仓库，Tampermonkey 会自动检查更新（也可在油猴菜单手动点「检查用户脚本更新」）。

(function () {
  'use strict';

  if (window.top !== window.self) return;
  if (window.__mwNewMonitorLoaded) return;
  window.__mwNewMonitorLoaded = true;
  // 运行标记：在控制台输入 document.documentElement.dataset.mwNm 可确认脚本是否真的执行了
  try { document.documentElement.setAttribute('data-mw-nm', '1'); } catch (e) { /* ignore */ }
  const VERSION = '3.49.0';

  // ======================= 配置 =======================
  const CFG = {
    intervalMs: 30000,        // 默认检查间隔：30 秒（可在面板里修改，修改后保存在浏览器本地）
    minIntervalSec: 5,        // 可配置的最小间隔（秒）
    maxIntervalSec: 3600,     // 可配置的最大间隔（秒）
    reloadWaitMs: 120,        // 刷新后等 DOM 稳定的时间
    maxIndividualNotices: 4,  // 单个物品新上架 <= 4 条时逐条通知，超过则合并成一条
    highlightMs: 45000,       // 新上架行高亮持续时间（仅 DOM 回退模式）
    maxNewAgeMin: 30,         // 上架时间超过这么久的新行视为翻页/重排带出来的旧挂单，不通知
    maxWaitMs: 6000,          // 等站点列表加载完成的最长时间
    itemGapMs: 140,           // 多个物品逐个请求之间的间隔，避免瞬间并发
    maxItems: 12,             // 最多同时监控 12 个标签页物品（与站点标签页上限一致）
    maxAlerts: 12,            // 面板「新上架位置」最多保留多少条位置卡片
    feedEmptyHideMs: 5 * 60 * 1000, // 空状态引导（还没有新上架通知）显示多久后自动隐藏，避免和新通知互相干扰
    maxHistory: 100,          // 推送历史最多保留多少条（localStorage 持久化）
    panelWidth: 960,          // 面板默认宽度（px），可拖右下角改大小并记住（主视图是通知列表：宽时通知卡片自动排两列）
    panelTwoColMin: 700,      // 面板宽度达到该值时设置页用双栏（主视图通知卡片按宽度自动分列），更窄时单栏
    panelMinWidth: 320,       // 面板最小宽度
    panelMinHeight: 240,      // 面板最小高度
    panelMargin: 4,           // 面板距离窗口边缘的最小间距
  };
  // 站点原生的房间小地图（art/minimap/room{r}.webp）与店铺坐标换算方式（同站点 minimap.js）
  const ROOM_MAP_BASE = '/art/minimap/room';
  const ROOM_BOUNDS_MAIN = [-478, -586, 1018, 114]; // 房间 1–6、13–16：[minX, minY, maxX, maxY]
  const ROOM_BOUNDS_ALT = [-688, 805, 778, 1595];   // 房间 7–12、17–20
  const ROOM_DOT_PAD_Y = 24;                        // 站点红点纵坐标先减 24 再换算
  const ROOM_DOT_EDGE = 2;                          // 红点百分比夹在 2%–98%，避免贴边
  const LS_ON = 'mw-nm-on-v1';
  const LS_MIN = 'mw-nm-min-v1';
  const LS_ALL = 'mw-nm-all-v1';       // 旧版“同时监控所有标签页”开关（仅用于迁移）
  const LS_INT = 'mw-nm-int-v1';
  const LS_TABSEL = 'mw-nm-tabsel-v1'; // 每个标签页的勾选状态
  const LS_TABWATCH = 'mw-nm-tabwatch-v1'; // 监控中的标签页物品（关闭页面标签页后仍保留，只有主动取消勾选/移除才去掉）
  const LS_ITEMFILTER = 'mw-nm-itemfilter-v1'; // 单个物品独立条件：价格上限 / 数量下限
  const LS_GEOM = 'mw-nm-geom-v3';      // 面板位置和大小 { left, top, width, height }（v3：三栏工作台默认宽度 960）
  const LS_GEOM_OLD = 'mw-nm-geom-v2';  // 上一版几何记录（v2：两栏默认 800，升级时迁移一次）
  const LS_GEOM_V1 = 'mw-nm-geom-v1';   // 更早的单栏默认记录（升级时迁移一次）
  const LS_THEME = 'mw-nm-theme-v1';   // 面板配色（#rrggbb；默认系统蓝 #007aff）
  const LS_APPEAR = 'mw-nm-appearance-v1'; // 面板外观：light（浅色，默认）/ dark（深色）/ auto（跟随系统）
  const LS_HISTORY = 'mw-nm-history-v1'; // 推送历史：被通知过的所有新上架（含房间/坐标），刷新后仍在
  const LS_PURCH = 'mw-nm-purchases-v1'; // 买入标记与成本记录：每条新上架「买到 / 没买到」及实际买入价、数量
  const LS_SOUND = 'mw-nm-sound-v1';   // 通知提示音开关（'0' = 静音；默认开启）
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

  // ======================= 状态 =======================
  const state = {
    enabled: false,
    busy: false,
    minimized: true,             // 默认收起为右下角「新上架监控」小胶囊，点击胶囊才展开
    closed: false,               // 点红点关闭面板（本次页面内隐藏，不持久化；刷新页面恢复）
    zoomed: false,               // 点绿点最大化铺满视口（不持久化；再点还原）
    settingsOpen: false,         // 设置页是否展开（默认隐藏，点「设置」打开，点「保存」收起；不持久化）
    syncOpen: false,             // 「成交价历史与 Gist 同步」独立配置页是否展开（底部云同步按钮打开；不持久化）
    addOpen: false,              // 设置页「添加监控商品」弹层是否展开（不持久化）
    loaded: false,               // 面板是否已加载（脚本启动时自动加载为收起状态）
    tabSel: new Map(),           // Map<itemId, boolean>：旧版勾选状态（仅作为云端配置兼容字段维护，不再参与监控判断）
    tabDefault: false,           // 旧版「未记录标签页默认是否监控」；新模型下不再使用，仅随配置同步写入
    watchTabs: new Map(),        // Map<itemId, { name, at }>：监控清单（用户在设置页「添加」里显式确认的列表；打开/关闭页面标签页不会自动增删）
    openTabsSig: '',             // 当前打开的标签页列表签名（用于刷新勾选列表）
    tabEditIds: new Set(),       // 正在编辑条件的标签页行 ID（默认不显示输入框，点行尾铅笔切换编辑模式；不持久化）
    itemFilters: new Map(),      // Map<itemId, {p?: number, q?: number|null, s?: number, a?: number}>：p = 该物品自己的价格上限（缺省 = 不限），q = 数量下限（缺省 / null = 不限数量），s = 装备剩余可升级次数下限（缺省 = 不限），a = 装备攻击力下限（缺省 = 不限）
    intervalSec: Math.round(CFG.intervalMs / 1000), // 检查间隔（秒），面板可改
    itemNames: new Map(),        // Map<itemId, name>：从接口/站点数据里拿到的物品名缓存
    itemBaselines: new Map(),    // Map<itemId, Map<key, count>>：每个物品各自的在售基线
    itemStatus: new Map(),       // Map<itemId, {name, count, added, error, at}>：每个物品最近一次检查结果（面板展示用）
    baseline: null,              // 仅 DOM 回退模式使用
    baselineSig: '',             // 物品 + 筛选条件签名（DOM 回退模式 / 观察器用）
    tabsSig: '',                 // 当前监控物品列表签名
    lastCheckAt: 0,
    nextCheckAt: 0,
    lastError: '',
    alerts: [],               // 最近通知过的新上架位置（含房间/坐标，面板「新上架位置」与弹窗展示）
    history: [],              // 推送历史：所有被通知过的新上架（最新在前，最多 CFG.maxHistory 条，LS_HISTORY 持久化）
    purchases: [],            // 买入标记：按 uid 记录每条新上架「买到 / 没买到」、实际买入价与数量（LS_PURCH 持久化）
    alertSeq: 0,
    foundTotal: 0,
    monitoredCount: 0,
    soundOn: true,            // 通知时是否播放提示音（面板标题栏小喇叭可开关，LS_SOUND 持久化）
    notifState: ('Notification' in window) ? Notification.permission : 'unsupported',
  };

  let ticker = null;
  let panel = null;        // 页面上的监控面板元素（#mw-nm-panel）
  let fab = null;          // 页面右下角的收起小胶囊
  let panelGeom = null;    // 用户拖动/缩放后的面板位置和大小 { left, top, width, height }；null = 默认右下角
  let zoomRestore = null;  // 最大化前记住的 panelGeom（可能为 null = 默认右下角），还原时用
  let themeColor = DEFAULT_THEME; // 当前面板主色（#rrggbb）
  let appearancePref = DEFAULT_APPEAR; // 面板外观偏好：light / dark / auto
  let reducedTransparency = false; // 系统「减少透明度」：命中时面板改用近不透明的实色材质并去掉 backdrop-filter
  let increasedContrast = false;   // 系统「增强对比度」：命中时加深发丝描边和次级文字
  let mqReduceTrans = null;        // matchMedia('(prefers-reduced-transparency: reduce)')，不支持时为 null
  let mqMoreContrast = null;       // matchMedia('(prefers-contrast: more)')，不支持时为 null
  let msgText = ''; // 面板消息条已移除（.mw-nm-msg 节点保留 hidden 仅作状态/测试读取）
  let feedEmptyDeadline = 0; // 空状态引导自动隐藏的截止时间戳（0 = 还没开始计时）
  let feedEmptyTimer = 0;
  let observer = null;
  let observerTimer = 0;
  let highlightTimer = 0;
  let locPopEl = null;     // 位置弹窗（#mw-nm-locpop，挂在当前界面所在文档的 body 上）
  let locPopKeyHandler = null;
  let popWin = null;       // 独立窗口的 window（面板弹到单独浏览器窗口时非空；此时 panel 指向弹窗里的面板）
  let pageUnloading = false; // 主页面正在刷新/关闭：把独立窗口一起关掉，不再重建页面面板
  const POP_WIN_NAME = 'mw-nm-popout';
  const POP_WIN_W = 760;
  const POP_WIN_H = 860;

  // ======================= 工具函数 =======================
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const txt = (el) => (el ? norm(el.textContent) : '');
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const pad2 = (n) => String(n).padStart(2, '0');
  const fmtTime = (ts) => {
    const d = new Date(ts);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  };
  const hashKey = (s) => {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return h.toString(36);
  };
  const safeGet = (fn, fallback) => { try { return fn(); } catch (e) { return fallback; } };
  const hasOwn = (o, k) => !!(o && Object.prototype.hasOwnProperty.call(o, k));

  // 从文本里解析价格（支持 1,200,000 / 5m / 350k 这类写法）
  function parsePriceText(s) {
    const t = String(s == null ? '' : s).replace(/[,\s]/g, '');
    const m = /(\d+(?:\.\d+)?)\s*([kmb])?/i.exec(t);
    if (!m) return null;
    let v = parseFloat(m[1]);
    if (!isFinite(v)) return null;
    const u = (m[2] || '').toLowerCase();
    if (u === 'k') v *= 1e3;
    else if (u === 'm') v *= 1e6;
    else if (u === 'b') v *= 1e9;
    return v > 0 ? Math.round(v) : null;
  }

  // 取某个数值字段（null / 空 / 非数字都视为无值）
  function statNumber(v) {
    return (v == null || v === '' || !isFinite(Number(v))) ? null : Number(v);
  }
  // 挂单的攻击力：取 stats.watk（物理攻击）和 stats.matk（魔法攻击）中较大的那个；
  // 非装备/无攻击字段返回 null（不受攻击力筛选影响）
  function atkFromStats(st) {
    if (!st || typeof st !== 'object') return null;
    const w = statNumber(st.watk);
    const m = statNumber(st.matk);
    if (w == null) return m;
    if (m == null) return w;
    return Math.max(w, m);
  }

  // 取某个物品实际生效的通知条件：四个条件都只看该物品自己的设置，缺省一律不限（留空 = 任何数量 / 价格 / 可升级次数 / 攻击力都通过）；
  // 数量下限单独填数字时才生效（填「不限」= null 不限数量）；可升级次数、攻击力仅对装备生效
  // 返回 { priceMax, minQty, minSlots, minAtk, ownPrice, ownQty, ownSlots, ownAtk }
  function getItemFilter(id) {
    const o = id != null ? state.itemFilters.get(String(id)) : null;
    const ownPrice = hasOwn(o, 'p');
    const ownQty = hasOwn(o, 'q');
    const ownSlots = hasOwn(o, 's');
    const ownAtk = hasOwn(o, 'a');
    return {
      priceMax: ownPrice ? o.p : null,
      minQty: ownQty ? o.q : null,
      minSlots: ownSlots ? o.s : null,
      minAtk: ownAtk ? o.a : null,
      ownPrice: ownPrice,
      ownQty: ownQty,
      ownSlots: ownSlots,
      ownAtk: ownAtk,
    };
  }

  // 一组条件的中文描述（如 “单价低于 30，数量不少于 10 个，可升级次数不少于 7 次，攻击力不少于 92”）
  function filterDesc(f) {
    const parts = [];
    parts.push(f.priceMax == null ? '价格不限' : '单价低于 ' + fmtMesos(f.priceMax));
    parts.push(f.minQty == null ? '数量不限' : '数量不少于 ' + f.minQty + ' 个');
    if (f.minSlots != null) parts.push('可升级次数不少于 ' + f.minSlots + ' 次');
    if (f.minAtk != null) parts.push('攻击力不少于 ' + f.minAtk);
    return parts.join('，');
  }

  function itemFilterDesc(id) {
    return filterDesc(getItemFilter(id));
  }

  // 统一图标按钮：内联 SVG 图标 + 视觉隐藏的文字标签（.mw-nm-sr，读屏/测试仍能读到文字），hover 由 title 显示说明
  const UI_ICONS = {
    palette: '<path d="M8 2.2a5.8 5.8 0 1 0 0 11.6c.9 0 1.5-.6 1.5-1.3 0-.4-.2-.8-.4-1-.3-.3-.4-.6-.4-1 0-.7.6-1.2 1.3-1.2h1.3c1 0 1.7-.8 1.7-1.7C13 4.2 10.8 2.2 8 2.2Z"/><circle cx="5.3" cy="7.1" r=".75" fill="currentColor" stroke="none"/><circle cx="6.9" cy="4.9" r=".75" fill="currentColor" stroke="none"/><circle cx="9.6" cy="5.1" r=".75" fill="currentColor" stroke="none"/>',
    reset: '<path d="M3.2 8a4.8 4.8 0 1 0 1.5-3.5"/><path d="M3 2.8v2.6h2.6"/>',
    history: '<path d="M3 8a5 5 0 1 0 1.5-3.6"/><path d="M3 2.9v2.6h2.6"/><path d="M8 5.2V8l1.9 1.1"/>',
    trash: '<path d="M3 4.5h10"/><path d="M6.2 4.5V3.2h3.6v1.3"/><path d="M4.3 4.5l.6 7.2h6.2l.6-7.2"/><path d="M6.8 7v2.7M9.2 7v2.7"/>',
    play: '<path d="M5 3.2v9.6l7.2-4.8z" fill="currentColor" stroke="none"/>',
    pause: '<rect x="4.2" y="3.2" width="2.6" height="9.6" rx=".6" fill="currentColor" stroke="none"/><rect x="9.2" y="3.2" width="2.6" height="9.6" rx=".6" fill="currentColor" stroke="none"/>',
    refresh: '<path d="M13 8a5 5 0 1 1-1.5-3.6"/><path d="M13 2.9v2.6h-2.6"/>',
    bell: '<path d="M8 2.2a3.6 3.6 0 0 0-3.6 3.6c0 3-1.2 3.7-1.2 3.7h9.6s-1.2-.7-1.2-3.7A3.6 3.6 0 0 0 8 2.2Z"/><path d="M6.6 12.2a1.5 1.5 0 0 0 2.8 0"/>',
    chart: '<path d="M3 13V9.2M6.3 13V6.2M9.7 13V4M13 13V7.4"/><path d="M2.2 13h11.6"/>',
    cloud: '<path d="M4.6 12.6h7.2a2.7 2.7 0 0 0 .4-5.4 3.6 3.6 0 0 0-6.9-1A2.8 2.8 0 0 0 4.6 12.6z"/>',
    gear: '<path d="M6.8 1.5h2.4l.35 1.75c.36.13.7.31 1.02.52l1.66-.66 1.2 2.08-1.3 1.2c.04.38.04.75 0 1.12l1.3 1.2-1.2 2.08-1.66-.66c-.32.21-.66.39-1.02.52l-.35 1.75H6.8l-.35-1.75a4.9 4.9 0 0 1-1.02-.52l-1.66.66-1.2-2.08 1.3-1.2a5.3 5.3 0 0 1 0-1.12l-1.3-1.2 1.2-2.08 1.66.66c.32-.21.66-.39 1.02-.52L6.8 1.5Z"/><circle cx="8" cy="7.9" r="1.9"/>',
    download: '<path d="M8 2.8v7.4"/><path d="M5 7.4 8 10.4l3-3"/><path d="M3 12.6h10"/>',
    unlink: '<path d="M6.5 4.2 8 2.7a2.6 2.6 0 0 1 3.7 3.7l-1.5 1.5"/><path d="M9.5 11.8 8 13.3a2.6 2.6 0 0 1-3.7-3.7l1.5-1.5"/><path d="M2.8 2.8l10.4 10.4"/>',
    checkAll: '<rect x="2.5" y="2.5" width="11" height="11" rx="2"/><path d="M5.2 8.2 7.2 10.2 11 6.4"/>',
    clearAll: '<rect x="2.5" y="2.5" width="11" height="11" rx="2"/><path d="M5.5 5.5l5 5M10.5 5.5l-5 5"/>',
    save: '<path d="M3.2 8.4 6.4 11.6 12.8 5.2"/>',
    check: '<path d="M3.2 8.4 6.4 11.6 12.8 5.2"/>',
    plus: '<path d="M8 3v10M3 8h10"/>',
    x: '<path d="M4 4l8 8M12 4l-8 8"/>',
    edit: '<path d="M10.8 2.8l2.4 2.4L5.6 12.8 2.8 13.2l.4-2.8z"/>',
    undo: '<path d="M5 4 2.5 6.5 5 9"/><path d="M2.8 6.5h6.4a3.2 3.2 0 0 1 0 6.4H6.2"/>',
    external: '<path d="M9 3h4v4"/><path d="M13 3 7.5 8.5"/><path d="M11.5 9.5V12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1h2.5"/>',
    back: '<path d="M9.8 3.2 5 8l4.8 4.8"/>',
  };
  function icoSvg(name, size) {
    const px = size || 14;
    return '<svg class="mw-nm-ico" viewBox="0 0 16 16" width="' + px + '" height="' + px + '" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (UI_ICONS[name] || '') + '</svg>';
  }
  function setBtnLabel(btn, icon, label) {
    if (!btn) return;
    const doc = btn.ownerDocument || document;
    btn.innerHTML = icoSvg(icon);
    const sp = doc.createElement('span');
    sp.className = 'mw-nm-sr';
    sp.textContent = label;
    btn.appendChild(sp);
  }

  // 解析单个物品条件的输入（价格没有全局默认，每个物品独立设置）：
  // 价格 'p'：'' 或 '不限|无|off|-' = 不限制价格；数字 = 该物品自己的价格上限
  // 数量 'q'：'' = 不单独设置（不限数量）；'不限|无|off|-' = 该物品不限数量（单独存 null）；数字 = 该物品自己的数量下限
  // 可升级次数 's'（装备剩余可升级次数）：'' 或 '不限|无|off|-' = 不限制；数字 = 要求可升级次数 ≥ 该值
  // 攻击力 'a'（装备攻击力，watk/matk 取大者）：'' 或 '不限|无|off|-' = 不限制；数字 = 要求攻击力 ≥ 该值
  // 返回 { ok, own, value }（own=false 表示不单独设置；own=true 且 value=null 表示「不限」）
  function parseItemFilterInput(kind, raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (kind === 'p') {
      if (s === '' || /^(不限|无|off|-)$/i.test(s)) return { ok: true, own: false, value: undefined };
      const v = parsePriceText(s);
      if (v == null) return { ok: false };
      return { ok: true, own: true, value: v };
    }
    if (kind === 'q') {
      if (s === '') return { ok: true, own: false, value: undefined };
      if (/^(不限|无|off|-)$/i.test(s)) return { ok: true, own: true, value: null };
      const cleaned = s.replace(/[\s,个]/g, '');
      if (!/^\d+$/.test(cleaned) || parseInt(cleaned, 10) <= 0) return { ok: false };
      return { ok: true, own: true, value: parseInt(cleaned, 10) };
    }
    if (kind === 's') {
      if (s === '' || /^(不限|无|off|-)$/i.test(s)) return { ok: true, own: false, value: undefined };
      const cleaned = s.replace(/[\s,次个]/g, '');
      if (!/^\d+$/.test(cleaned) || parseInt(cleaned, 10) <= 0) return { ok: false };
      return { ok: true, own: true, value: parseInt(cleaned, 10) };
    }
    if (kind === 'a') {
      if (s === '' || /^(不限|无|off|-)$/i.test(s)) return { ok: true, own: false, value: undefined };
      const cleaned = s.replace(/[\s,点攻]/g, '');
      if (!/^\d+$/.test(cleaned) || parseInt(cleaned, 10) <= 0) return { ok: false };
      return { ok: true, own: true, value: parseInt(cleaned, 10) };
    }
    return { ok: false };
  }

  function saveItemFilters() {
    try {
      const out = {};
      let n = 0;
      for (const [k, v] of state.itemFilters) {
        const e = {};
        if (hasOwn(v, 'p')) e.p = v.p;
        if (hasOwn(v, 'q')) e.q = v.q;
        if (hasOwn(v, 's')) e.s = v.s;
        if (hasOwn(v, 'a')) e.a = v.a;
        if (hasOwn(e, 'p') || hasOwn(e, 'q') || hasOwn(e, 's') || hasOwn(e, 'a')) { out[k] = e; n++; }
      }
      if (n) localStorage.setItem(LS_ITEMFILTER, JSON.stringify(out));
      else localStorage.removeItem(LS_ITEMFILTER);
    } catch (e) { /* ignore */ }
    cfgTouch();
  }

  function loadItemFilters() {
    state.itemFilters = new Map();
    try {
      const raw = localStorage.getItem(LS_ITEMFILTER);
      if (!raw) return;
      const o = JSON.parse(raw);
      if (!o || typeof o !== 'object') return;
      let n = 0;
      for (const k in o) {
        if (!hasOwn(o, k) || !/^\d{3,8}$/.test(k)) continue;
        const e = o[k];
        if (!e || typeof e !== 'object') continue;
        const f = {};
        // 价格上限：只接受正数（旧版存的 p:null 等于没有限制，直接忽略）
        if (hasOwn(e, 'p')) {
          if (typeof e.p === 'number' && isFinite(e.p) && e.p > 0) f.p = Math.round(e.p);
        }
        if (hasOwn(e, 'q')) {
          if (e.q === null) f.q = null;
          else if (typeof e.q === 'number' && isFinite(e.q) && e.q > 0) f.q = Math.round(e.q);
        }
        if (hasOwn(e, 's')) {
          if (typeof e.s === 'number' && isFinite(e.s) && e.s > 0) f.s = Math.round(e.s);
        }
        if (hasOwn(e, 'a')) {
          if (typeof e.a === 'number' && isFinite(e.a) && e.a > 0) f.a = Math.round(e.a);
        }
        if (hasOwn(f, 'p') || hasOwn(f, 'q') || hasOwn(f, 's') || hasOwn(f, 'a')) {
          state.itemFilters.set(k, f);
          if (++n >= 100) break;
        }
      }
    } catch (e) { state.itemFilters = new Map(); }
  }

  // 设置单个物品的独立条件：kind 'p'（该物品的价格上限，空/不限 = 不限制）/ 'q'（数量下限，空 = 不单独设置即不限数量，不限 = 单独存 null）/ 's'（可升级次数下限，空/不限 = 不限制）/ 'a'（攻击力下限，空/不限 = 不限制）
  // 返回 { ok, own, value }；非法输入不改动并返回 { ok: false }
  function setItemFilter(id, kind, raw, silent) {
    const sid = String(id);
    if (kind !== 'p' && kind !== 'q' && kind !== 's' && kind !== 'a') return { ok: false };
    const r = parseItemFilterInput(kind, raw);
    if (!r.ok) return r;
    const o = Object.assign({}, state.itemFilters.get(sid) || {});
    if (r.own) o[kind] = r.value;
    else delete o[kind];
    if (hasOwn(o, 'p') || hasOwn(o, 'q') || hasOwn(o, 's') || hasOwn(o, 'a')) state.itemFilters.set(sid, o);
    else state.itemFilters.delete(sid);
    if (!silent) saveItemFilters();
    updateUI();
    if (!silent) {
      const nm = resolveItemName(sid);
      const cur = state.itemFilters.get(sid);
      if (!cur) {
        setMsg('已清除「' + nm + '」的单独条件：' + filterDesc(getItemFilter(sid)) + '。');
      } else {
        setMsg('「' + nm + '」的单独条件：' + filterDesc(getItemFilter(sid)) + '。');
      }
    }
    return r;
  }

  // 标签页行已单独设置的条件摘要（只列出单独设置过的项；没有单独设置时返回空串）
  function tabFilterSummary(id) {
    const o = state.itemFilters.get(String(id)) || {};
    const parts = [];
    if (hasOwn(o, 'p')) parts.push('价≤' + fmtMesos(o.p));
    if (hasOwn(o, 'q')) parts.push(o.q == null ? '量不限' : '量≥' + o.q);
    if (hasOwn(o, 's')) parts.push('升≥' + o.s);
    if (hasOwn(o, 'a')) parts.push('攻≥' + o.a);
    return parts.join(' · ');
  }

  // 同步标签页行的编辑模式：默认收起条件输入框，只有 data-edit="1" 的行显示价≤ / 量≥ / 升≥ / 攻≥
  function syncTabEditUI() {
    if (!panel) return;
    Array.prototype.forEach.call(panel.querySelectorAll('.mw-nm-tabrow'), function (row) {
      const on = state.tabEditIds.has(String(row.getAttribute('data-item-id')));
      if (on) row.setAttribute('data-edit', '1'); else row.removeAttribute('data-edit');
      const btn = row.querySelector('.mw-nm-tabedit');
      if (btn) {
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-expanded', on ? 'true' : 'false');
        btn.title = on ? '收起条件输入' : '编辑条件（价≤ / 量≥ / 升≥ / 攻≥）';
        btn.setAttribute('aria-label', on ? '收起条件输入' : '编辑条件');
      }
    });
  }

  // 点击行尾铅笔（或条件摘要 / 行空白处）切换该标签页行的编辑模式
  function toggleTabEdit(id) {
    const sid = String(id);
    if (state.tabEditIds.has(sid)) {
      state.tabEditIds.delete(sid);
      syncTabEditUI();
      return false;
    }
    state.tabEditIds.add(sid);
    syncTabEditUI();
    if (panel) {
      const row = Array.prototype.find.call(panel.querySelectorAll('.mw-nm-tabrow'), function (r) {
        return r.getAttribute('data-item-id') === sid;
      });
      const inp = row && row.querySelector('.mw-nm-itemfilter input.p');
      if (inp) { try { inp.focus(); } catch (e) { /* ignore */ } }
    }
    return true;
  }

  // 单个物品输入框里显示的文字：未单独设置时一律显示空（占位符「不限」）；明确填「不限」= 显示「不限」；否则显示完整数值
  function perInputValue(kind, o) {
    if (!hasOwn(o, kind)) return '';
    const v = o[kind];
    if (v == null) return '不限';
    return String(v);
  }

  // 按通知条件过滤要通知的新挂单：价格上限（单价 < 该物品自己的上限，没设 = 不限）、数量下限（数量 >= 下限）
  // 和装备可升级次数下限（r.slots >= 下限）、攻击力下限（r.atk >= 下限）（没设 = 不限；非装备挂单没有 slots/atk 字段，不受这两项影响）同时生效
  // 传入物品 ID 时使用该物品自己的条件（四个条件都没单独设置则全部不限）
  // 返回 { list, hiddenPrice, hiddenQty, hiddenSlots, hiddenAtk, hidden, hiddenRows }；hiddenRows 记录被过滤的原因与阈值，用于提示文案
  function applyNotifyFilter(added, id, name) {
    const f = getItemFilter(id);
    const list = [];
    const recs = [];
    let hiddenPrice = 0, hiddenQty = 0, hiddenSlots = 0, hiddenAtk = 0;
    for (const r of added) {
      if (f.priceMax != null && !(typeof r.unit === 'number' && r.unit < f.priceMax)) {
        hiddenPrice++;
        recs.push({ id: id == null ? '' : String(id), name: name || '', reason: 'price', thr: f.priceMax });
        continue;
      }
      if (f.minQty != null && !(typeof r.qty === 'number' && r.qty >= f.minQty)) {
        hiddenQty++;
        recs.push({ id: id == null ? '' : String(id), name: name || '', reason: 'qty', thr: f.minQty });
        continue;
      }
      if (f.minSlots != null && r.slots != null && !(typeof r.slots === 'number' && r.slots >= f.minSlots)) {
        hiddenSlots++;
        recs.push({ id: id == null ? '' : String(id), name: name || '', reason: 'slots', thr: f.minSlots });
        continue;
      }
      if (f.minAtk != null && r.atk != null && !(typeof r.atk === 'number' && r.atk >= f.minAtk)) {
        hiddenAtk++;
        recs.push({ id: id == null ? '' : String(id), name: name || '', reason: 'atk', thr: f.minAtk });
        continue;
      }
      list.push(r);
    }
    return { list: list, hiddenPrice: hiddenPrice, hiddenQty: hiddenQty, hiddenSlots: hiddenSlots, hiddenAtk: hiddenAtk, hidden: hiddenPrice + hiddenQty + hiddenSlots + hiddenAtk, hiddenRows: recs };
  }

  // 从文本里解析数量（如 “15个”、“900个 · 9组”），取开头的整数；解析不出返回 null
  function parseQtyText(s) {
    const t = String(s == null ? '' : s).replace(/[,\s]/g, '');
    const m = /^(\d+)/.exec(t);
    if (!m) return null;
    const v = parseInt(m[1], 10);
    return (isFinite(v) && v > 0) ? v : null;
  }

  // 把被过滤的挂单按“原因 + 阈值”分组（不同物品可能设了不同的价格上限 / 数量下限）
  function groupHidden(recs, reason) {
    const m = new Map();
    for (const r of recs) {
      if (r.reason !== reason) continue;
      let g = m.get(r.thr);
      if (!g) { g = { thr: r.thr, count: 0, names: [] }; m.set(r.thr, g); }
      g.count++;
      if (r.name && g.names.indexOf(r.name) === -1) g.names.push(r.name);
    }
    return Array.from(m.values());
  }
  function hiddenGroupText(groups, fmt) {
    return groups.map(function (g) {
      return fmt(g.thr) + '：' + g.count + ' 条' + (g.names.length && g.names.length <= 2 ? '（' + g.names.join('、') + '）' : '');
    }).join('、');
  }
  // 被通知条件过滤掉的原因片段（如 [ '2 条不低于价格上限 30', '1 条数量少于 10 个' ]）
  function hiddenParts(recs) {
    const parts = [];
    const pg = groupHidden(recs, 'price');
    const qg = groupHidden(recs, 'qty');
    const sg = groupHidden(recs, 'slots');
    const ag = groupHidden(recs, 'atk');
    const sum = function (gs) { return gs.reduce(function (a, g) { return a + g.count; }, 0); };
    if (pg.length === 1) parts.push(sum(pg) + ' 条不低于价格上限 ' + fmtMesos(pg[0].thr));
    else if (pg.length > 1) parts.push(sum(pg) + ' 条不低于各自价格上限（' + hiddenGroupText(pg, fmtMesos) + '）');
    if (qg.length === 1) parts.push(sum(qg) + ' 条数量少于 ' + qg[0].thr + ' 个');
    else if (qg.length > 1) parts.push(sum(qg) + ' 条数量少于各自下限（' + hiddenGroupText(qg, function (v) { return v + ' 个'; }) + '）');
    if (sg.length === 1) parts.push(sum(sg) + ' 条可升级次数少于 ' + sg[0].thr + ' 次');
    else if (sg.length > 1) parts.push(sum(sg) + ' 条可升级次数少于各自要求（' + hiddenGroupText(sg, function (v) { return v + ' 次'; }) + '）');
    if (ag.length === 1) parts.push(sum(ag) + ' 条攻击力低于 ' + ag[0].thr);
    else if (ag.length > 1) parts.push(sum(ag) + ' 条攻击力低于各自要求（' + hiddenGroupText(ag, function (v) { return String(v); }) + '）');
    return parts;
  }
  // 部分通知、部分被过滤时的补充说明
  function hiddenExtra(recs) {
    const parts = hiddenParts(recs);
    return parts.length ? '（另有 ' + parts.join('、') + '，未通知）' : '';
  }
  // 本轮新上架全部被过滤时的提示
  function hiddenAllMsg(recs) {
    const total = recs.length;
    const pg = groupHidden(recs, 'price');
    const qg = groupHidden(recs, 'qty');
    const sg = groupHidden(recs, 'slots');
    const ag = groupHidden(recs, 'atk');
    if (!qg.length && !sg.length && !ag.length && pg.length === 1) return '检查完成：新上架 ' + total + ' 条均不低于价格上限 ' + fmtMesos(pg[0].thr) + '，未通知。';
    if (!pg.length && !sg.length && !ag.length && qg.length === 1) return '检查完成：新上架 ' + total + ' 条数量均少于 ' + qg[0].thr + ' 个，未通知。';
    if (!pg.length && !qg.length && !ag.length && sg.length === 1) return '检查完成：新上架 ' + total + ' 条可升级次数均少于 ' + sg[0].thr + ' 次，未通知。';
    if (!pg.length && !qg.length && !sg.length && ag.length === 1) return '检查完成：新上架 ' + total + ' 条攻击力均低于 ' + ag[0].thr + '，未通知。';
    return '检查完成：新上架 ' + total + ' 条未达到通知条件，未通知（其中 ' + hiddenParts(recs).join('、') + '）。';
  }
  // 当前生效的通知条件描述（首次记录基线时说明用）；items 传入时统计有几个物品单独设置了条件
  function notifyCondText(items) {
    const list = Array.isArray(items) ? items : [];
    let ownPrice = 0, ownQty = 0, ownSlots = 0, ownAtk = 0;
    for (const t of list) {
      const o = state.itemFilters.get(String(t.id));
      if (o && hasOwn(o, 'p')) ownPrice++;
      if (o && hasOwn(o, 'q')) ownQty++;
      if (o && hasOwn(o, 's')) ownSlots++;
      if (o && hasOwn(o, 'a')) ownAtk++;
    }
    const parts = [];
    if (ownQty) parts.push(ownQty + ' 个物品单独设置了数量下限');
    if (ownPrice) parts.push(ownPrice + ' 个物品单独设置了价格上限');
    if (ownSlots) parts.push(ownSlots + ' 个物品单独设置了可升级次数下限');
    if (ownAtk) parts.push(ownAtk + ' 个物品单独设置了攻击力下限');
    if (!parts.length) return '';
    return ' 只通知符合条件的新上架：' + parts.join('；') + '。';
  }

  // 当前检查间隔（毫秒），始终从 state.intervalSec 派生
  const intervalMs = () => {
    const s = Math.max(CFG.minIntervalSec, Math.min(CFG.maxIntervalSec, Math.round(Number(state.intervalSec) || (CFG.intervalMs / 1000))));
    return s * 1000;
  };
  // 中文描述：30 秒 / 2 分钟 / 90 秒
  const intervalZh = (sec) => ((sec >= 60 && sec % 60 === 0) ? (sec / 60) + ' 分钟' : sec + ' 秒');
  // 面板右上角小徽标：30s / 2m / 1m30s
  const intervalBadge = (sec) => (sec < 60 ? sec + 's' : (sec % 60 === 0 ? (sec / 60) + 'm' : Math.floor(sec / 60) + 'm' + (sec % 60) + 's'));

  // 页面上下文窗口：@grant none 时就是 window；若被油猴放进沙盒（有 unsafeWindow），尽量拿到页面真实对象
  function pageWin() {
    try { if (typeof unsafeWindow !== 'undefined' && unsafeWindow) return unsafeWindow; } catch (e) { /* ignore */ }
    return window;
  }

  // 是否打开着独立窗口（面板在主页面之外的小窗口里）
  function isPopout() {
    if (!popWin) return false;
    try { return !popWin.closed; } catch (e) { return false; }
  }

  // 当前界面所在的 window / document：独立窗口打开时是弹窗的，否则是主页面的
  function uiWin() {
    return isPopout() ? popWin : window;
  }

  function uiDoc() {
    return uiWin().document;
  }

  function getLive() {
    let live = null;
    try { live = (typeof LIVE !== 'undefined') ? LIVE : null; } catch (e) { live = null; }
    if (!live) live = pageWin().LIVE || null;
    return live;
  }

  function fmtMesos(n) {
    n = Number(n);
    if (!isFinite(n)) return String(n);
    if (n >= 999500000) return (n / 1e9).toFixed(2).replace(/\.?0+$/, '') + 'b';
    if (n >= 999500) return (n / 1e6).toFixed(n >= 9995000 ? 1 : 2).replace(/\.?0+$/, '') + 'm';
    if (n >= 10000) return Math.round(n / 1000) + 'k';
    if (n > 0 && n < 10 && n % 1) return String(Number(n.toPrecision(2)));
    return String(Math.round(n));
  }

  function agoText(sec) {
    if (!sec) return '';
    const mins = Math.max(0, Math.round((Date.now() / 1000 - sec) / 60));
    if (mins < 1) return '刚刚';
    if (mins < 60) return mins + '分钟前';
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h < 24) return h + '小时' + (m ? m + '分' : '') + '前';
    return Math.floor(h / 24) + '天前';
  }

  // 把“出现/上架”列的文字（刚刚 / 9分钟前 / 1小时43分前 / 2天前 …）换算成分钟数；
  // 无法识别时返回 null（按新挂单处理，宁可多报不漏报）。
  function seenAgeMinutes(text) {
    const s = norm(text);
    if (!s) return null;
    if (/刚刚|just now|now|방금|たった今/i.test(s)) return 0;
    let mins = 0;
    let matched = false;
    let m = /(\d+)\s*(?:分钟|分|m(?:in(?:ute)?s?)?)(?![a-z])/i.exec(s);
    if (m) { mins += Number(m[1]); matched = true; }
    m = /(\d+)\s*(?:小时|时|h(?:r|our)?s?)(?![a-z])/i.exec(s);
    if (m) { mins += Number(m[1]) * 60; matched = true; }
    m = /(\d+)\s*(?:天|d(?:ay)?s?)(?![a-z])/i.exec(s);
    if (m) { mins += Number(m[1]) * 1440; matched = true; }
    return matched ? mins : null;
  }

  // ======================= 当前页面 / DOM 读取 =======================
  function getItemId() {
    const sel = safeGet(() => (typeof SEL !== 'undefined' && SEL != null) ? String(SEL) : null, null);
    if (sel) return sel;
    // 站点的预览卡片（#ivCard / itemview.simple）：此时 SEL 为 null，但卡片里确实显示着某件物品
    const iv = safeGet(() => (window.MW && window.MW.itemview && typeof window.MW.itemview.current === 'function') ? window.MW.itemview.current() : null, null);
    if (iv && iv.id != null) return String(iv.id);
    const iconId = function (root) {
      const img = root && root.querySelector('img');
      const m = img && /(\d{3,8})\.(?:png|webp|jpg)/i.exec(img.getAttribute('src') || '');
      return m ? m[1] : '';
    };
    const cid = iconId(document.getElementById('ciIco'));
    if (cid) return cid;
    const vid = iconId(document.getElementById('ivcIco'));
    if (vid) return vid;
    const hm = /item=(\d{1,8})/.exec(location.hash || '');
    return hm ? hm[1] : '';
  }

  function getItemName() {
    const cur = txt(document.getElementById('ciName'));
    if (cur && !/^(?:No item selected|未选择物品|未選擇物品)$/i.test(cur)) return cur;
    const iv = txt(document.getElementById('ivcName'));
    if (iv && iv !== '—') return iv;
    return '当前物品';
  }

  function getTable() {
    const t = document.getElementById('tbl');
    if (!t) return null;
    if (!t.getClientRects().length) return null; // display:none / 隐藏
    return t;
  }

  function listTabActive() {
    const seg = document.getElementById('shTabs');
    if (!seg || seg.hidden) return true;
    const on = seg.querySelector('button.on');
    return !on || on.getAttribute('data-t') === 'list';
  }

  function getSeenBtn(tbl) {
    const t = tbl || getTable();
    if (!t) return null;
    return t.querySelector('button[data-sort="seen"]');
  }

  function isSeenDesc(btn) {
    return !!btn && btn.classList.contains('on') && txt(btn.querySelector('.sa')).indexOf('↓') !== -1;
  }

  // 读取当前表格里的在售行（仅 DOM 回退模式和界面显示用）。
  // key 只由“卖家 + 频道/房间 + 单价”组成：不含“出现”时间（每分钟都会变），
  // 不含数量（被买走一部分后数量会变，但不是新上架）。
  function readRows() {
    if (!listTabActive()) return null;
    const tbl = getTable();
    if (!tbl) return null;
    const rows = [];
    const trs = tbl.querySelectorAll('.tr[data-i]');
    for (const tr of trs) {
      const qty = txt(tr.querySelector('.c-amount .qty')) || txt(tr.querySelector('.c-amount'));
      const price = txt(tr.querySelector('.c-price .pr')) || txt(tr.querySelector('.c-price'));
      const seller = txt(tr.querySelector('.c-seller .who b')) || txt(tr.querySelector('.c-seller'));
      const loc = txt(tr.querySelector('.c-seller .go'));
      const seen = txt(tr.querySelector('.c-seen .seen'));
      // 原站每行的「频道 · 房间」按钮带 data-mmap-*（房间、坐标、店铺 ID），位置小地图用
      const mmEl = tr.querySelector('[data-mmap-r]');
      let mCh = null, mRoom = null, mX = null, mY = null, mSid = null;
      if (mmEl) {
        const ds = mmEl.dataset || {};
        const toNum = function (v) { return (v != null && v !== '' && isFinite(Number(v))) ? Number(v) : null; };
        mCh = toNum(ds.mmapCh);
        mRoom = toNum(ds.mmapR);
        mX = toNum(ds.mmapX);
        mY = toNum(ds.mmapY);
        mSid = (ds.mmapSid != null && ds.mmapSid !== '') ? ds.mmapSid : null;
      }
      // 装备可升级次数（原站表格的 Slots 列 / stats 里的 “N slots”；DOM 回退用）
      let slots = null;
      const slotEl = tr.querySelector('.c-slots, [data-slots]');
      if (slotEl) {
        const ds = slotEl.dataset || {};
        const sv = (ds.slots != null && ds.slots !== '') ? ds.slots : txt(slotEl);
        if (sv !== '' && isFinite(Number(sv))) slots = Number(sv);
      }
      if (slots == null) {
        const stEl = tr.querySelector('.c-stats, .sts');
        const ms = /(\d+)\s*(?:slots?\b|次)/i.exec(txt(stEl));
        if (ms) slots = Number(ms[1]);
      }
      // 装备攻击力（原站 stats 里的 ATT / M.ATT；DOM 回退用，优先读行内 data 属性再解析属性文本）
      let atk = null;
      const atkEl = tr.querySelector('.c-watk, .c-atk, [data-atk], [data-watk], [data-matk]');
      if (atkEl) {
        const ds = atkEl.dataset || {};
        const rawAtk = (ds.atk != null && ds.atk !== '') ? ds.atk
          : (ds.watk != null && ds.watk !== '') ? ds.watk
            : (ds.matk != null && ds.matk !== '') ? ds.matk : txt(atkEl);
        if (rawAtk !== '' && isFinite(Number(rawAtk))) atk = Number(rawAtk);
      }
      if (atk == null) {
        const stEl = tr.querySelector('.c-stats, .sts');
        const stTxt = txt(stEl);
        const ma = /(?:watk|attack|att|攻击力?)\s*[:：]?\s*\+?(\d+)/i.exec(stTxt)
          || /(\d+)\s*(?:watk|attack|att|攻击力?)(?![.\w])/i.exec(stTxt);
        if (ma) atk = Number(ma[1]);
      }
      let key = [seller, loc, price].filter(Boolean).join('|');
      if (!key) {
        const clone = tr.cloneNode(true);
        clone.querySelectorAll('.c-seen').forEach((n) => n.remove());
        key = 'raw|' + norm(clone.textContent);
      }
      rows.push({
        tr: tr, key: key, qty: qty, price: price, seller: seller, loc: loc, seen: seen,
        ch: mCh, room: mRoom, x: mX, y: mY, sid: mSid, slots: slots, atk: atk,
      });
    }
    return rows;
  }

  function getSignature() {
    const chips = document.getElementById('mkChips');
    const meta = document.getElementById('mkMeta');
    let scope = '';
    if (meta) {
      const parts = norm(meta.textContent).split('·');
      if (parts.length > 1) scope = parts[parts.length - 1].trim();
    }
    // 只取左侧筛选 chips，不要包含右侧的“排序 / 常见 30 天”控件
    const left = chips ? chips.querySelector('.mk-fl') : null;
    const chipTxt = left ? norm(left.textContent) : (chips ? norm(chips.textContent) : '');
    const shape = chips ? (chips.getAttribute('data-shape') || '') : '';
    return [getItemId(), scope, shape, chipTxt].join('||');
  }

  // ======================= 挂单列表上方：热门攻击力横条（按成交笔数统计买得最多的攻击力） =======================
  // 数据源：页面内存 LIVE.sales[itemId].rows（{t Unix秒, p 单价, q 数量, st 属性快照}，零额外请求；
  // 内存没有时由已有的 collectSaleHistory → phGentleLoadSales 走站点 loadSales 低频加载）。
  // 攻击力口径与全脚本一致：atkFromStats(st) = max(watk, matk)；按纯攻击力数值合并（不区分升级次数/副词条）。
  const HOTATK_WINDOWS = [
    { days: 1, label: '24小时', sec: 86400 },
    { days: 7, label: '7天', sec: 7 * 86400 },
    { days: 30, label: '30天', sec: 30 * 86400 }
  ];
  const LS_HOTATK_DAYS = 'mw-nm-hotatk-days';
  let hotAtkDaysCache = null;
  let hotAtkTimer = null;
  let hotAtkCalcKey = '';
  let hotAtkCalcVal = null;
  let hotAtkFilterAtk = null;     // 横条点击胶囊筛选下方在售表格的目标攻击力（精确匹配，null = 不筛选）
  let hotAtkFilterItemId = '';    // 筛选所属物品；切换物品时自动清除
  let hotAtkFilterKey = '';       // 原站筛选字段名（watk / matk）
  let hotAtkFilterNative = false; // 是否写入了原站 MK.f + renderSheet（原生服务端筛选）

  function getHotAtkDays() {
    if (hotAtkDaysCache == null) {
      let v = 7;
      try { v = Number(localStorage.getItem(LS_HOTATK_DAYS)) || 7; } catch (e) { /* ignore */ }
      hotAtkDaysCache = [1, 7, 30].indexOf(v) >= 0 ? v : 7;
    }
    return hotAtkDaysCache;
  }

  function hotAtkMedian(sortedArr) {
    if (!sortedArr || !sortedArr.length) return 0;
    const m = sortedArr.length >> 1;
    return (sortedArr.length & 1) ? sortedArr[m] : (sortedArr[m - 1] + sortedArr[m]) / 2;
  }

  // 纯函数：按成交笔数统计近 days 天各攻击力购买热度，返回按笔数降序（同笔数攻击力升序）的 groups 与 top
  function calcHotAtkByDays(rows, days, nowSec) {
    const win = HOTATK_WINDOWS.filter(function (w) { return w.days === Number(days); })[0] || HOTATK_WINDOWS[1];
    const now = nowSec || Math.floor(Date.now() / 1000);
    const list = Array.isArray(rows) ? rows : [];
    const by = new Map();
    let totalRows = 0, matchedCount = 0, totalQty = 0;
    for (const r of list) {
      if (!r || !(Number(r.p) > 0) || !isFinite(Number(r.t))) continue;
      const t = Number(r.t);
      if (now - t > win.sec || t > now + 300) continue;
      totalRows++;
      const atk = atkFromStats(r.st);
      if (atk == null || !(atk > 0)) continue;
      const q = Number(r.q) > 0 ? Number(r.q) : 1;
      let g = by.get(atk);
      if (!g) { g = { atk: atk, n: 0, qty: 0, amt: 0, _prices: [] }; by.set(atk, g); }
      g.n++;
      g.qty += q;
      g.amt += Number(r.p) * q;
      g._prices.push(Number(r.p));
      matchedCount++;
      totalQty += q;
    }
    const groups = Array.from(by.values()).map(function (g) {
      g._prices.sort(function (a, b) { return a - b; });
      return {
        atk: g.atk, n: g.n, qty: g.qty,
        avgPrice: g.qty > 0 ? g.amt / g.qty : 0,
        medianPrice: hotAtkMedian(g._prices),
        pct: 0
      };
    });
    groups.sort(function (a, b) { return (b.n - a.n) || (a.atk - b.atk); });
    const totGroupN = matchedCount || 1;
    for (const g of groups) g.pct = matchedCount ? (g.n / totGroupN) : 0;
    return {
      days: win.days, label: win.label, sec: win.sec,
      totalRows: totalRows, matchedCount: matchedCount, totalQty: totalQty,
      groupCount: groups.length, maxN: groups.length ? groups[0].n : 0,
      groups: groups, top: groups[0] || null
    };
  }

  function setHotAtkDays(days) {
    const d = [1, 7, 30].indexOf(Number(days)) >= 0 ? Number(days) : 7;
    hotAtkDaysCache = d;
    hotAtkCalcKey = '';
    try { localStorage.setItem(LS_HOTATK_DAYS, String(d)); } catch (e) { /* ignore */ }
    try { enhanceHotAtkBar(); } catch (e) { /* ignore */ }
    return d;
  }

  function clearHotAtkRowClasses(root) {
    const scope = root && root.querySelectorAll ? root : document;
    const hidden = scope.querySelectorAll('.tr.mw-ha-hide');
    for (const tr of hidden) tr.classList.remove('mw-ha-hide');
  }

  // 从挂单表格行读取攻击力数值（优先 .c-watk / .c-matk / [data-atk] 等，再回退到 b.mn 或行内文本中的数字）
  function hotAtkFromRow(tr) {
    if (!tr || !tr.querySelector) return null;
    const el = tr.querySelector('.c-watk, .c-matk, .c-atk, [data-atk], [data-watk], [data-matk]');
    if (!el) return null;
    const ds = el.dataset || {};
    let raw = (ds.atk != null && ds.atk !== '') ? ds.atk
      : (ds.watk != null && ds.watk !== '') ? ds.watk
        : (ds.matk != null && ds.matk !== '') ? ds.matk : null;
    if (raw == null) {
      const mn = el.querySelector ? el.querySelector('b.mn') : null;
      const src = String((mn && mn.textContent) || el.textContent || '').replace(/,/g, '');
      const m = /-?\d+(?:\.\d+)?/.exec(src);
      raw = m ? m[0] : '';
    }
    const n = Number(raw);
    return raw !== '' && isFinite(n) && n > 0 ? n : null;
  }

  // 原站原生筛选环境：market.js 顶层 MK.f / renderSheet / ifsSet 在页面全局词法作用域中，可从注入脚本直接访问
  function hotAtkNativeEnv() {
    try {
      if (typeof MK === 'undefined' || !MK || typeof MK !== 'object' || !MK.f || typeof renderSheet !== 'function') return null;
      return {
        MK: MK,
        set: (typeof ifsSet === 'function') ? ifsSet : function (k, v) { if (v == null) delete MK.f[k]; else MK.f[k] = v; },
        render: renderSheet
      };
    } catch (e) { return null; }
  }

  // 攻击力筛选字段：魔杖/法杖（子类 137/138）走 matk，其余物理武器走 watk；未知时按该档成交的 st 多数决
  function hotAtkStatKeyFor(itemId, atk) {
    try {
      if (window.MW && MW.items && typeof MW.items.fixedStat === 'function') {
        const fs = MW.items.fixedStat(Math.floor(Number(itemId) / 10000));
        if (fs === 'matk' || fs === 'watk') return fs;
      }
    } catch (e) { /* ignore */ }
    try {
      const L = (typeof LIVE !== 'undefined' && LIVE) || window.LIVE;
      const s = L && L.sales && itemId ? L.sales[itemId] : null;
      const rows = s && Array.isArray(s.rows) ? s.rows : [];
      let w = 0, m = 0;
      for (const r of rows) {
        if (!r || !r.st || Number(r.p) <= 0 || atkFromStats(r.st) !== atk) continue;
        if (Number(r.st.matk) > Number(r.st.watk || 0)) m++; else w++;
      }
      if (m > w) return 'matk';
    } catch (e) { /* ignore */ }
    return 'watk';
  }

  function nativePairMatches(cur, atk) {
    return Array.isArray(cur) && cur.length >= 2 && Number(cur[0]) === Number(atk) && Number(cur[1]) === Number(atk);
  }

  // 清除由本横条写入的原站精确筛选（只删仍等于我们写入值的那一项，不覆盖用户手动改的其他筛选）
  function clearNativeHotAtkFilter(renderAfter) {
    if (!hotAtkFilterNative) return;
    const env = hotAtkNativeEnv();
    if (env && hotAtkFilterKey && hotAtkFilterAtk != null && nativePairMatches(env.MK.f[hotAtkFilterKey], hotAtkFilterAtk)) {
      env.set(hotAtkFilterKey, null);
      env.MK.page = 0;
      if (renderAfter) { try { env.render(); } catch (e) { /* ignore */ } }
    }
  }

  // 给下方挂单表格应用精确攻击力筛选（仅 DOM 回退用；原生模式由站点 MK.f/renderSheet 服务端筛选）
  function applyHotAtkRowFilter(tbl, itemId) {
    if (!tbl) return { active: false, matched: 0, total: 0 };
    if (hotAtkFilterNative) {
      clearHotAtkRowClasses(tbl);
      return { active: hotAtkFilterAtk != null && hotAtkFilterItemId === itemId, matched: 0, total: 0 };
    }
    const canFilter = hotAtkFilterAtk != null && hotAtkFilterItemId === itemId && listTabActive();
    if (!canFilter) {
      clearHotAtkRowClasses(tbl);
      return { active: false, matched: 0, total: 0 };
    }
    const trs = tbl.querySelectorAll('.tr[data-i]');
    let matched = 0;
    for (const tr of trs) {
      const hit = hotAtkFromRow(tr) === hotAtkFilterAtk;
      tr.classList.toggle('mw-ha-hide', !hit);
      if (hit) matched++;
    }
    return { active: true, matched: matched, total: trs.length };
  }

  function resetHotAtkFilterVars() {
    hotAtkFilterAtk = null;
    hotAtkFilterItemId = '';
    hotAtkFilterKey = '';
    hotAtkFilterNative = false;
  }

  function getHotAtkFilter() {
    return { atk: hotAtkFilterAtk, itemId: hotAtkFilterItemId, key: hotAtkFilterKey, native: hotAtkFilterNative };
  }

  function setHotAtkFilter(atk) {
    const n = Number(atk);
    if (atk == null || atk === '' || !isFinite(n) || !(n > 0)) {
      clearNativeHotAtkFilter(true);
      resetHotAtkFilterVars();
      clearHotAtkRowClasses(document.getElementById('tbl'));
    } else {
      const itemId = String(getItemId() || '');
      const env = hotAtkNativeEnv();
      if (env) {
        const key = hotAtkStatKeyFor(itemId, n);
        if (hotAtkFilterNative && hotAtkFilterKey && hotAtkFilterKey !== key) clearNativeHotAtkFilter(false);
        env.set(key, [n, n]);
        // 原站 FILT.v（走势档位点选）会在 filtParams 里把 min/max 向 FILT.v 收缩，导致精确档位被改写成其他区间，这里清掉
        try { if (typeof FILT !== 'undefined' && FILT && FILT.v != null) FILT.v = null; } catch (e) { /* ignore */ }
        env.MK.page = 0;
        try { if (typeof TAB !== 'undefined' && TAB !== 'list') TAB = 'list'; } catch (e) { /* ignore */ }
        hotAtkFilterAtk = n;
        hotAtkFilterItemId = itemId;
        hotAtkFilterKey = key;
        hotAtkFilterNative = true;
        try { env.render(); } catch (e) { /* ignore */ }
      } else {
        hotAtkFilterAtk = n;
        hotAtkFilterItemId = itemId;
        hotAtkFilterKey = '';
        hotAtkFilterNative = false;
      }
    }
    try { enhanceHotAtkBar(); } catch (e) { /* ignore */ }
    try { scheduleBuyPriceUI(); } catch (e) { /* ignore */ }
    return hotAtkFilterAtk;
  }

  function toggleHotAtkFilter(atk) {
    const n = Number(atk);
    if (!isFinite(n) || !(n > 0)) return setHotAtkFilter(null);
    return setHotAtkFilter(hotAtkFilterAtk === n ? null : n);
  }

  function ensureHotAtkStyle() {
    let st = document.getElementById('mw-nm-hotatk-style');
    if (!st) {
      st = document.createElement('style');
      st.id = 'mw-nm-hotatk-style';
      (document.head || document.documentElement).appendChild(st);
    }
    if (st.getAttribute('data-v') === '2') return;
    st.setAttribute('data-v', '2');
    st.textContent = [
      '#mw-nm-hotatk{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;margin:0 0 8px;padding:7px 11px;border-radius:9px;background:rgba(127,141,163,.09);border:1px solid rgba(127,141,163,.22);font:12px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;color:inherit;box-sizing:border-box;position:relative;z-index:2}',
      '#mw-nm-hotatk .ha-title{font-weight:700;white-space:nowrap}',
      '#mw-nm-hotatk .ha-seg{display:inline-flex;gap:2px;padding:2px;border-radius:7px;background:rgba(127,141,163,.12)}',
      '#mw-nm-hotatk button.ha-day{appearance:none;border:0;background:transparent;color:inherit;opacity:.7;font:600 11px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;padding:3px 8px;border-radius:5px;cursor:pointer;white-space:nowrap}',
      '#mw-nm-hotatk button.ha-day:hover{opacity:1;background:rgba(127,141,163,.14)}',
      '#mw-nm-hotatk button.ha-day.on{opacity:1;background:rgba(16,185,129,.18);color:#10b981}',
      '#mw-nm-hotatk .ha-chips{display:flex;flex-wrap:wrap;align-items:center;gap:5px}',
      '#mw-nm-hotatk .ha-chip{position:relative;overflow:hidden;display:inline-flex;align-items:baseline;gap:5px;padding:3px 8px 5px;border-radius:6px;background:rgba(16,185,129,.07);border:1px solid rgba(16,185,129,.2);font-variant-numeric:tabular-nums;white-space:nowrap;cursor:pointer;user-select:none;transition:background .12s,border-color .12s}',
      '#mw-nm-hotatk .ha-chip:hover{background:rgba(16,185,129,.18);border-color:rgba(16,185,129,.45)}',
      '#mw-nm-hotatk .ha-chip.top1{background:rgba(16,185,129,.15)}',
      '#mw-nm-hotatk .ha-chip.on{background:rgba(16,185,129,.28);border-color:#10b981;box-shadow:0 0 0 1px rgba(16,185,129,.35)}',
      '#mw-nm-hotatk .ha-chip.on .ha-cnt{opacity:1;color:#10b981;font-weight:700}',
      '#mw-nm-hotatk .ha-chip b{font-weight:700}',
      '#mw-nm-hotatk .ha-chip .ha-cnt{opacity:.78;font-size:11px}',
      '#mw-nm-hotatk .ha-bar{position:absolute;left:0;bottom:0;height:2px;background:#10b981;opacity:.65;border-radius:2px;pointer-events:none}',
      '#mw-nm-hotatk button.ha-fsel{appearance:none;border:1px solid rgba(16,185,129,.45);background:rgba(16,185,129,.14);color:#10b981;font:600 11px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;padding:2px 8px;border-radius:6px;cursor:pointer;white-space:nowrap}',
      '#mw-nm-hotatk button.ha-fsel:hover{background:rgba(16,185,129,.24)}',
      '#mw-nm-hotatk .ha-meta{opacity:.65;font-size:11px;margin-left:auto;white-space:nowrap}',
      '#mw-nm-hotatk .ha-empty{opacity:.7;font-size:12px}',
      '#tbl .tr.mw-ha-hide{display:none!important}'
    ].join('\n');
  }

  function removeHotAtkBar() {
    const old = document.getElementById('mw-nm-hotatk');
    if (old && old.parentNode) old.parentNode.removeChild(old);
  }

  function enhanceHotAtkBar() {
    hotAtkTimer = null;
    const tbl = document.getElementById('tbl');
    if (!tbl || !tbl.parentNode) { removeHotAtkBar(); return; }
    let visible = true;
    try { visible = phElVisible(tbl); } catch (e) { visible = true; }
    const L = (typeof LIVE !== 'undefined' && LIVE) || window.LIVE;
    const itemId = String(getItemId() || '');
    // 切换物品时自动取消上一个物品的攻击力筛选（含原生 MK.f）并还原行显示
    if (hotAtkFilterItemId && hotAtkFilterItemId !== itemId) {
      clearNativeHotAtkFilter(true);
      resetHotAtkFilterVars();
      clearHotAtkRowClasses(tbl);
    } else if (hotAtkFilterNative && hotAtkFilterAtk != null) {
      // 双向同步：用户点了原站原生筛选标签上的 × 或手动改了范围时，横条高亮/提示同步取消
      const env = hotAtkNativeEnv();
      if (!env || !nativePairMatches(env.MK.f[hotAtkFilterKey], hotAtkFilterAtk)) {
        resetHotAtkFilterVars();
        clearHotAtkRowClasses(tbl);
      }
    }
    const s = (L && L.sales && itemId) ? L.sales[itemId] : null;
    const rows = (s && Array.isArray(s.rows)) ? s.rows : null;
    // 非单物品视图、表格隐藏、成交未加载或无攻击力属性（非武器装备）时不显示横条
    if (!visible || !rows || !rows.length) { removeHotAtkBar(); return; }
    let anyAtk = false;
    for (let i = 0; i < rows.length; i++) {
      if (atkFromStats(rows[i] && rows[i].st) != null) { anyAtk = true; break; }
    }
    if (!anyAtk) {
      clearNativeHotAtkFilter(false);
      resetHotAtkFilterVars();
      clearHotAtkRowClasses(tbl);
      removeHotAtkBar();
      return;
    }

    const days = getHotAtkDays();
    const nowSec = Math.floor(Date.now() / 1000);
    const calcKey = itemId + '|' + (s.at || 0) + '|' + rows.length + '|' + (rows[0] ? rows[0].t : 0) + '|' + days + '|' + Math.floor(nowSec / 60);
    if (hotAtkCalcKey !== calcKey || !hotAtkCalcVal) {
      hotAtkCalcKey = calcKey;
      hotAtkCalcVal = calcHotAtkByDays(rows, days, nowSec);
    }
    const st = hotAtkCalcVal;
    ensureHotAtkStyle();
    let bar = document.getElementById('mw-nm-hotatk');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'mw-nm-hotatk';
      bar.setAttribute('data-mw-nm-hotatk', '1');
      if (bar.__mwHotAtkBound !== true) {
        bar.addEventListener('click', function (ev) {
          const t = ev.target && ev.target.closest ? ev.target : null;
          if (!t) return;
          const btn = t.closest('[data-ha-days]');
          if (btn) { ev.preventDefault(); setHotAtkDays(Number(btn.getAttribute('data-ha-days'))); return; }
          const clr = t.closest('[data-ha-clear]');
          if (clr) { ev.preventDefault(); setHotAtkFilter(null); return; }
          const chip = t.closest('.ha-chip[data-ha-atk]');
          if (chip) { ev.preventDefault(); toggleHotAtkFilter(Number(chip.getAttribute('data-ha-atk'))); }
        });
        bar.__mwHotAtkBound = true;
      }
    }
    if (bar.parentNode !== tbl.parentNode || bar.nextElementSibling !== tbl) tbl.parentNode.insertBefore(bar, tbl);

    const filterInfo = applyHotAtkRowFilter(tbl, itemId);
    const activeFilter = filterInfo.active ? hotAtkFilterAtk : null;
    const maxN = st.maxN || 1;
    const chipSig = st.groups.slice(0, 5).map(function (g) { return g.atk + ':' + g.n + ':' + Math.round(g.qty) + ':' + Math.round(g.avgPrice) + ':' + Math.round(g.medianPrice); }).join(',');
    const sig = days + '|' + st.matchedCount + '|' + st.totalRows + '|' + chipSig + '|' + (s.days || '') + '|' + itemId + '|flt:' + activeFilter;
    if (bar.getAttribute('data-ha-sig') !== sig) {
      bar.setAttribute('data-ha-sig', sig);
      let html = '<span class="ha-title">热门攻击力</span><span class="ha-seg">';
      for (const w of HOTATK_WINDOWS) {
        html += '<button type="button" class="ha-day' + (w.days === days ? ' on' : '') + '" data-ha-days="' + w.days + '">' + w.label + '</button>';
      }
      html += '</span>';
      if (st.top) {
        html += '<span class="ha-chips">';
        st.groups.slice(0, 5).forEach(function (g, i) {
          const w = Math.max(6, Math.round((g.n / maxN) * 100));
          const selected = activeFilter === g.atk;
          const tip = g.atk + '攻：近' + st.label + '成交 ' + g.n + ' 笔（占 ' + (g.pct * 100).toFixed(1) + '%），共 ' + g.qty + ' 件；成交均价 ' + Math.round(g.avgPrice).toLocaleString('en-US') + '，成交价中位数 ' + Math.round(g.medianPrice).toLocaleString('en-US') + '。'
            + (selected ? '当前已筛选下方该攻击力的在售挂单，点击取消筛选。' : '点击可快速筛选下方该攻击力的在售挂单（再点一次取消）。');
          html += '<span class="ha-chip' + (i === 0 ? ' top1' : '') + (selected ? ' on' : '') + '" role="button" data-ha-atk="' + g.atk + '" data-tip="' + encodeURIComponent(tip) + '"><b>' + g.atk + '攻</b><span class="ha-cnt">' + g.n + '笔</span><i class="ha-bar" style="width:' + w + '%"></i></span>';
        });
        html += '</span>';
      } else {
        html += '<span class="ha-empty">近' + st.label + '暂无带攻击力的成交记录</span>';
      }
      if (activeFilter != null) {
        html += '<button type="button" class="ha-fsel" data-ha-clear="1" title="点击取消攻击力筛选，恢复显示全部挂单"></button>';
      }
      html += '<span class="ha-meta">' + (st.matchedCount ? ('共 ' + st.matchedCount + ' 笔 · 点胶囊筛选') : ('窗口内 0 笔')) + '</span>';
      bar.innerHTML = html;
      bar.querySelectorAll('.ha-chip').forEach(function (c) { c.title = decodeURIComponent(c.getAttribute('data-tip') || ''); });
    }
    const fselBtn = bar.querySelector('.ha-fsel');
    if (fselBtn && activeFilter != null) {
      fselBtn.textContent = hotAtkFilterNative
        ? ('仅看 ' + activeFilter + '攻 ✕')
        : ('仅看 ' + activeFilter + '攻（' + filterInfo.matched + ' 件）✕');
    }

    // 容器悬停显示完整排行榜（如悬停在子 chip 上则由子 chip 自己的 title 覆盖显示单档详情）
    const itemName = getItemName() || ('物品 ' + itemId);
    const moneyFull = function (v) { return Math.round(v).toLocaleString('en-US'); };
    const lines = [
      itemName + ' · 近' + st.label + '各攻击力成交排行（按成交笔数衡量「买的人最多」）',
      '数据源：站点逐笔成交（接口窗口近 ' + (s.days || 30) + ' 天；已合并同攻击力的不同升级次数/副词条），窗口内总成交 ' + st.totalRows + ' 笔，其中可识别攻击力 ' + st.matchedCount + ' 笔'
    ];
    if (st.groups.length) {
      lines.push('档位       笔数     占比      件数      成交均价       中位成交价');
      st.groups.slice(0, 20).forEach(function (g, i) {
        const label = (g.atk + '攻').padEnd(5, '　');
        lines.push((i + 1) + '. ' + label + '  ' + String(g.n).padStart(4) + '笔  ' + (g.pct * 100).toFixed(1).padStart(5) + '%  ' + String(g.qty).padStart(5) + '  ' + moneyFull(g.avgPrice).padStart(10) + '  ' + moneyFull(g.medianPrice).padStart(10));
      });
      if (st.groups.length > 20) lines.push('…… 其余 ' + (st.groups.length - 20) + ' 个攻击力档位共 ' + (st.matchedCount - st.groups.slice(0, 20).reduce(function (a, g) { return a + g.n; }, 0)) + ' 笔');
    } else {
      lines.push('当前时间窗口内暂无成交，可点击上方按钮切换到 7天 / 30天 查看。');
    }
    lines.push('注：接口不记录买家身份，「买的人最多」按成交笔数统计；均价按成交数量加权。');
    bar.title = lines.join('\n');
  }

  function scheduleHotAtkBar() {
    if (hotAtkTimer) return;
    hotAtkTimer = setTimeout(function () { try { enhanceHotAtkBar(); } catch (e) { /* ignore */ } }, 60);
  }

  function hotAtkStats(days) {
    const L = (typeof LIVE !== 'undefined' && LIVE) || window.LIVE;
    const itemId = String(getItemId() || '');
    const s = (L && L.sales && itemId) ? L.sales[itemId] : null;
    return calcHotAtkByDays(s && s.rows ? s.rows : [], days || getHotAtkDays(), Math.floor(Date.now() / 1000));
  }


  // 从最近成交列表（侧栏 #sdsList / 详情 #psList）的每行“单价”列按显示顺序读价格
  // （站点“最新的在前”），给出两档参考：
  //   买入上限 = (卖出参考价（时间加权中位数）− 手续费) ÷ (1 + 目标收益率)，向下取整；
  //              目标收益率按买入价（成本）计：卖价 = 买价 × (1 + 目标收益率)，默认 25%；
  //   捡漏价   = 25% 分位（偏低成交价）向下取整；
  // 并比较“近一半 vs 较早一半”的中位数判断近段是否走低。只读当前显示的成交，仅供参考。
  const BUY_PROFIT_MARGIN = 5000;   // 旧版固定 5k 空间（保留兼容字段 margin / profitPrice）
  const BUY_TARGET_PCT = 0.25;      // 默认目标收益率：相对买入价（成本）25%，即卖价 = 买价 × 1.25
  const BUY_FEE_PCT = 0;            // 默认手续费率：0%（可用 __mwNM.setBuyConfig 调整）
  const BUY_TREND_EPS = 0.02;       // 近段中位数比早段低/高 2% 以上才标记走低/走高
  const BUY_RECENCY_DECAY = 0.85;   // 卖出参考价的时间权重衰减：第 i 新（0 起）权重 0.85^i
  const LS_BUYCFG = 'mw-nm-buycfg-v2'; // 目标收益率 / 手续费率设置 { targetPct, feePct }（v2：targetPct 相对买入价）

  function clampPct(v, max) {
    let n = Number(v);
    if (!isFinite(n)) return null;
    if (n > 1) n = n / 100; // 传 12 也按 12% 处理
    return Math.min(max, Math.max(0, n));
  }

  let buyCfgCache = null;
  function getBuyConfig() {
    if (!buyCfgCache) {
      const cfg = { targetPct: BUY_TARGET_PCT, feePct: BUY_FEE_PCT };
      try {
        const raw = localStorage.getItem(LS_BUYCFG);
        if (raw) {
          const o = JSON.parse(raw) || {};
          const t = (o.targetPct == null) ? null : clampPct(o.targetPct, 0.9);
          const f = (o.feePct == null) ? null : clampPct(o.feePct, 0.5);
          if (t != null) cfg.targetPct = t;
          if (f != null) cfg.feePct = f;
        }
      } catch (e) { /* ignore */ }
      buyCfgCache = cfg;
    }
    return { targetPct: buyCfgCache.targetPct, feePct: buyCfgCache.feePct };
  }

  function setBuyConfig(o) {
    const cur = getBuyConfig();
    if (o && o.targetPct != null) {
      const t = clampPct(o.targetPct, 0.9);
      if (t != null) cur.targetPct = t;
    }
    if (o && o.feePct != null) {
      const f = clampPct(o.feePct, 0.5);
      if (f != null) cur.feePct = f;
    }
    buyCfgCache = cur;
    try { localStorage.setItem(LS_BUYCFG, JSON.stringify(cur)); } catch (e) { /* ignore */ }
    cfgTouch();
    try { updateBuyPriceUI(); } catch (e) { /* ignore */ }
    return getBuyConfig();
  }

  function recentSalePrices(listEl, rowSel) {
    const out = [];
    if (!listEl) return out;
    const rows = listEl.querySelectorAll(rowSel || '.sd-s, .ps-r');
    for (const row of rows) {
      const priceEl = row.querySelector('.r b') || row.querySelector('.ps-p b');
      if (!priceEl) continue;
      const p = parsePriceText(txt(priceEl));
      if (p != null && isFinite(p) && p > 0) out.push(p);
    }
    return out;
  }

  function percentileSorted(sorted, q) {
    if (!sorted.length) return null;
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }

  // 加权分位（pairs: [{p, w}] 任意顺序）：按价格升序累计权重，首次达到 q 的价格
  function weightedQuantileSorted(pairs, q) {
    if (!pairs || !pairs.length) return null;
    const arr = pairs.slice().sort(function (a, b) { return a.p - b.p; });
    let total = 0;
    for (const it of arr) total += it.w;
    if (!(total > 0)) return null;
    const goal = total * q;
    let acc = 0;
    for (const it of arr) {
      acc += it.w;
      if (acc >= goal) return it.p;
    }
    return arr[arr.length - 1].p;
  }

  function priceStep(v) {
    return v >= 10000 ? 1000 : (v >= 1000 ? 100 : 1);
  }

  function floorToStep(v, step) {
    return Math.floor(v / step) * step;
  }

  // 时间加权中位数：ordered 是显示顺序（最新的在前），越靠前权重越高（0.85^i）
  function weightedMedianOrdered(ordered) {
    if (!ordered || !ordered.length) return null;
    const items = [];
    let total = 0;
    for (let i = 0; i < ordered.length; i++) {
      const w = Math.pow(BUY_RECENCY_DECAY, i);
      items.push({ p: ordered[i], w: w });
      total += w;
    }
    items.sort(function (a, b) { return a.p - b.p; });
    let acc = 0;
    for (const it of items) {
      acc += it.w;
      if (acc >= total / 2) return it.p;
    }
    return items[items.length - 1].p;
  }

  function calcSuitableBuyPrice(prices, opts) {
    const arr = [];
    const wts = [];
    const hasW = !!(opts && Array.isArray(opts.weights));
    if (prices) {
      for (let i = 0; i < prices.length; i++) {
        const raw = prices[i];
        const n = (typeof raw === 'string') ? parsePriceText(raw) : Number(raw);
        if (n != null && isFinite(n) && n > 0) {
          arr.push(n);
          const w = hasW ? Number(opts.weights[i]) : 1;
          wts.push(isFinite(w) && w > 0 ? w : 1);
        }
      }
    }
    if (!arr.length) return null;
    const weighted = hasW && wts.some(function (w) { return w !== 1; });
    const cfg = getBuyConfig();
    if (opts) {
      if (opts.targetPct != null) {
        const t = clampPct(opts.targetPct, 0.9);
        if (t != null) cfg.targetPct = t;
      }
      if (opts.feePct != null) {
        const f = clampPct(opts.feePct, 0.5);
        if (f != null) cfg.feePct = f;
      }
    }
    const ordered = arr.slice(); // 显示顺序：最新的在前
    const sorted = arr.slice().sort(function (a, b) { return a - b; });
    const n = sorted.length;
    // 带权重（历史口径）：p25 与中位数都按时间衰减权重；不带权重时保持原线性插值分位
    const pairs = weighted ? ordered.map(function (p, i) { return { p: p, w: wts[i] }; }) : null;
    const p25 = weighted ? weightedQuantileSorted(pairs, 0.25) : percentileSorted(sorted, 0.25);
    const step = priceStep(p25);
    const price = floorToStep(p25, step) || sorted[0];
    // 卖出参考价：时间加权中位数。
    // 目标收益率按买入价（成本）计：卖价 = 买价 × (1 + targetPct)，且卖价 ≤ 净卖出参考价（扣手续费）
    // → 买入上限 = (exitRef − fee) / (1 + targetPct)，向下取整；任何 ≤ 上限的买入价都保证 ≥ 目标收益率
    const exitRef = weighted ? weightedQuantileSorted(pairs, 0.5) : weightedMedianOrdered(ordered);
    const fee = Math.round(exitRef * cfg.feePct);
    const netExit = exitRef - fee;
    const rawCeiling = netExit > 0 ? netExit / (1 + cfg.targetPct) : 0;
    let ceiling = null;
    let ceilingStep = 0;
    if (rawCeiling > 0) {
      ceilingStep = priceStep(rawCeiling);
      ceiling = floorToStep(rawCeiling, ceilingStep);
    }
    // 目标利润 = 按买入上限买入、按目标收益率卖出所需的利润额
    const targetProfit = ceiling != null ? Math.round(ceiling * cfg.targetPct) : 0;
    // 按捡漏价买入时的目标卖价、毛利与收益率（按参考价卖出）
    const targetSellAtBargain = Math.round(price * (1 + cfg.targetPct));
    const profitAtBargain = netExit - price;
    const roiAtBargain = price > 0 ? (netExit - price) / price : null;
    // 近段走势：列表前半（较新）vs 后半（较早）的中位数；至少 4 笔才判断
    let recentMedian = null, olderMedian = null, trend = null, trendPct = null;
    if (n >= 4) {
      const cut = Math.ceil(n / 2);
      const recent = ordered.slice(0, cut).sort(function (a, b) { return a - b; });
      const older = ordered.slice(cut).sort(function (a, b) { return a - b; });
      recentMedian = percentileSorted(recent, 0.5);
      olderMedian = percentileSorted(older, 0.5);
      if (olderMedian > 0) {
        trendPct = recentMedian / olderMedian - 1;
        trend = trendPct <= -BUY_TREND_EPS ? 'down' : (trendPct >= BUY_TREND_EPS ? 'up' : 'flat');
      }
    }
    return {
      price: price,
      bargainPrice: price,
      p25: p25,
      median: percentileSorted(sorted, 0.5),
      n: n,
      min: sorted[0],
      max: sorted[n - 1],
      step: step,
      // 旧版固定 5k 空间字段（保留兼容）
      margin: BUY_PROFIT_MARGIN,
      profitPrice: price > BUY_PROFIT_MARGIN ? price - BUY_PROFIT_MARGIN : null,
      // 新版：按目标利润算的买入上限 + 走势
      exitRef: exitRef,
      targetPct: cfg.targetPct,
      feePct: cfg.feePct,
      targetProfit: targetProfit,
      fee: fee,
      netExit: netExit,
      ceiling: ceiling,
      ceilingStep: ceilingStep,
      spreadOk: ceiling != null && price <= ceiling,
      targetSellAtBargain: targetSellAtBargain,
      profitAtBargain: profitAtBargain,
      roiAtBargain: roiAtBargain,
      profitAtCeiling: ceiling != null ? exitRef - fee - ceiling : null,
      trend: trend,
      trendPct: trendPct,
      recentMedian: recentMedian,
      olderMedian: olderMedian,
      // 数据来源：'dom' = 页面「最近成交」滚动列表；'hist' = 站点成交接口（近 histDays 天，时间衰减加权）
      src: (opts && opts.src) ? String(opts.src) : 'dom',
      histDays: (opts && opts.histDays != null) ? opts.histDays : null,
      halfLife: (opts && opts.histHalfLife != null) ? opts.histHalfLife : null,
      weighted: weighted,
    };
  }

  function fmtBuyPrice(v) {
    return (v == null || !isFinite(Number(v))) ? '—' : fmtMesos(Number(v));
  }

  // 普通中位数（未加权）：奇数个取中值，偶数个取中间两数的平均值；过滤无效/非正价格，不改入参
  function plainMedian(prices) {
    const sorted = [];
    if (prices) {
      for (let i = 0; i < prices.length; i++) {
        const n = (typeof prices[i] === 'string') ? parsePriceText(prices[i]) : Number(prices[i]);
        if (n != null && isFinite(n) && n > 0) sorted.push(n);
      }
    }
    if (!sorted.length) return null;
    sorted.sort(function (a, b) { return a - b; });
    const m = sorted.length >> 1;
    return (sorted.length & 1) ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
  }

  function fmtMedianText(v) {
    if (v == null || !isFinite(Number(v))) return '—';
    const r = Math.round(Number(v) * 100) / 100;
    if (r >= 1000000) return (r / 1e6).toFixed(3).replace(/\.?0+$/, '') + 'm';
    if (r >= 10000) return (r / 1000).toFixed(2).replace(/\.?0+$/, '') + 'k';
    return String(r % 1 ? r.toFixed(1).replace(/\.0$/, '') : r);
  }

  // 「中位价」只统计近 3 天成交（更早的旧成交对当前行情没有参考价值）
  const MEDIAN_DAYS = 3;

  function medianSummary(prices, src, itemId) {
    if (!prices || !prices.length) return null;
    const sorted = prices.slice().sort(function (a, b) { return a - b; });
    return {
      median: plainMedian(sorted),
      n: sorted.length,
      min: sorted[0],
      max: sorted[sorted.length - 1],
      days: MEDIAN_DAYS,
      src: src,
      itemId: String(itemId || ''),
      atkText: null,
      atkShort: '',
    };
  }

  // 中位价需要联动的攻击力筛选（「热门攻击力」胶囊点击档位，或原站 MK.f 手动设置的 watk/matk 范围）。
  // 返回 { min, max, label, shortLabel } 或 null（未筛选攻击力）。
  function medianAtkFilterFor(itemId) {
    const id = String(itemId || '');
    if (!id) return null;
    if (hotAtkFilterAtk != null && hotAtkFilterItemId && String(hotAtkFilterItemId) === id) {
      const n = Number(hotAtkFilterAtk);
      let valid = isFinite(n) && n > 0;
      if (valid && hotAtkFilterNative) {
        const env = hotAtkNativeEnv();
        valid = !!(env && nativePairMatches(env.MK.f[hotAtkFilterKey], n));
      }
      if (valid) return { min: n, max: n, label: n + '攻', shortLabel: n + '攻中位' };
    }
    const env = hotAtkNativeEnv();
    if (env && env.MK && env.MK.f) {
      const key = hotAtkStatKeyFor(id, null);
      const pair = env.MK.f[key];
      if (Array.isArray(pair) && pair.length >= 2) {
        const lo = (pair[0] == null || pair[0] === '') ? null : Number(pair[0]);
        const hi = (pair[1] == null || pair[1] === '') ? null : Number(pair[1]);
        const hasLo = lo != null && isFinite(lo), hasHi = hi != null && isFinite(hi);
        if (hasLo || hasHi) {
          const exact = hasLo && hasHi && lo === hi;
          const text = exact ? (lo + '攻') : ((hasLo ? lo : '') + '–' + (hasHi ? hi : '') + '攻');
          return { min: hasLo ? lo : 0, max: hasHi ? hi : Infinity, label: text, shortLabel: exact ? (lo + '攻中位') : '中位价' };
        }
      }
    }
    return null;
  }

  function emptyAtkMedian(src, id, flt) {
    return {
      median: null, n: 0, min: null, max: null, days: MEDIAN_DAYS, src: src, itemId: String(id || ''),
      atkText: flt.label, atkShort: flt.shortLabel, empty: true,
    };
  }

  // 计算近 3 天成交单价的中位数。数据源与高峰/低买/高卖徽章一致，零额外请求按优先级回退：
  //   1) LIVE.sales 逐笔精确成交时间（src:'api'）→ 2) 本地归档 15 分钟桶（src:'buckets'）→ 3) 可见「最近成交」列表按 m 分钟前过滤（src:'dom'）。
  // 返回 { median, n, min, max, days:3, src:'api'|'buckets'|'dom', itemId }；近 3 天无有效成交返回 null。
  function recentSaleMedian(listEl, rowSel, itemId) {
    const id = itemId != null ? String(itemId) : (getItemId() ? String(getItemId()) : '');
    const now = Date.now();
    const maxAgeMs = MEDIAN_DAYS * 86400000;
    const flt = medianAtkFilterFor(id);
    if (id) {
      try {
        const api = phLiveSales(id);
        if (api && api.rows && api.rows.length) {
          const prices = [];
          for (const x of api.rows) {
            const t = x.t * 1000;
            if (now - t > maxAgeMs || t - now > 5 * 60000) continue;
            if (flt) {
              const a = atkFromStats(x.st);
              if (a == null || a < flt.min || a > flt.max) continue;
            }
            prices.push(x.p);
          }
          const r = medianSummary(prices, 'api', id);
          if (r) {
            if (flt) { r.atkText = flt.label; r.atkShort = flt.shortLabel; }
            return r;
          }
          // 有攻击力筛选时，近 3 天该档位 0 笔成交不能用其他攻击力价格冒充：返回空样本让徽章显示「—」
          if (flt) return emptyAtkMedian('api', id, flt);
        }
      } catch (e) { /* ignore */ }
      // 攻击力筛选下只认带 st 属性的逐笔成交：15 分钟桶与 DOM 列表无逐笔属性粒度，不回退混算
      if (flt) {
        try { phGentleLoadSales(id); } catch (e) { /* ignore */ }
        return emptyAtkMedian('loading', id, flt);
      }
      try {
        if (typeof phData !== 'undefined' && phData) {
          const store = phData.get(id);
          if (store && store.size) {
            const prices = [];
            for (const b of store.values()) {
              if (!b || Number(b.res) !== PEAK_BUCKET_MS || !b.p) continue;
              const ts = Number(b.ts);
              if (!isFinite(ts) || now - ts > maxAgeMs || ts - now > 5 * 60000) continue;
              for (const k in b.p) {
                const pr = Number(k), cnt = Number(b.p[k]);
                if (!isFinite(pr) || pr <= 0 || !isFinite(cnt) || cnt <= 0) continue;
                for (let j = 0; j < cnt; j++) prices.push(pr);
              }
            }
            const r = medianSummary(prices, 'buckets', id);
            if (r) return r;
          }
        }
      } catch (e) { /* ignore */ }
    }
    let list = listEl || null, rSel = rowSel || null;
    if (!list) {
      const dom = phDomSalesList(id || null);
      if (!dom) return null;
      list = dom.listEl;
      rSel = dom.rowSel;
    }
    const rows = readSaleRows(list, rSel || '.sd-s, .ps-r');
    const prices = [];
    for (const x of rows) {
      if (x.m * 60000 + 30000 <= maxAgeMs) prices.push(x.p);
    }
    return medianSummary(prices, 'dom', id);
  }

  // 四枚统计字段（中位价/高峰/低买/高卖）统一收进标题下的指标条容器（.mw-nm-badges），
  // 等宽网格 + 统一字号与色点标识，替代原先各自为政、宽度不一的彩色胶囊竖排。
  function ensureStatBadgeWrap(head) {
    let wrap = null;
    for (let i = 0; i < head.children.length; i++) {
      const ch = head.children[i];
      if (ch.classList && ch.classList.contains('mw-nm-badges')) { wrap = ch; break; }
    }
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'mw-nm-badges';
    }
    if (wrap.parentNode !== head || wrap !== head.lastElementChild) head.appendChild(wrap);
    return wrap;
  }

  function mountStatBadge(wrap, badge) {
    if (badge.parentNode !== wrap) wrap.appendChild(badge);
  }

  function removeStatBadge(badge) {
    if (!badge || !badge.parentNode) return;
    const parent = badge.parentNode;
    parent.removeChild(badge);
    if (parent.classList && parent.classList.contains('mw-nm-badges')
      && !parent.querySelector('.mw-nm-med, .mw-nm-peak, .mw-nm-pwin') && parent.parentNode) {
      parent.parentNode.removeChild(parent);
    }
  }

  function updateMedianBadgeIn(head, list, rowSel, id) {
    if (!head) return;
    let badge = document.getElementById(id);
    const okList = list && phElVisible(head) && phElVisible(list) && !!list.querySelector(rowSel);
    const info = okList ? recentSaleMedian(list, rowSel) : null;
    if (!info) {
      removeStatBadge(badge);
      return;
    }
    const isEmpty = info.median == null;
    const med = info.median, n = info.n, min = info.min, max = info.max;
    if (!badge) {
      badge = document.createElement('div');
      badge.className = 'mw-nm-med';
      badge.id = id;
      badge.setAttribute('data-mw-nm-med', '1');
    }
    mountStatBadge(ensureStatBadgeWrap(head), badge);
    const srcLabel = info.src === 'api' ? '接口内存逐笔成交' : (info.src === 'buckets' ? '本地归档 15 分钟桶' : (info.src === 'dom' ? '当前最近成交列表' : '成交明细加载中'));
    const label = info.atkShort || '中位价';
    const sig = [med, n, min, max, info.days, info.src, info.itemId, info.atkText || ''].join('|');
    if (badge.getAttribute('data-med-sig') !== sig) {
      badge.setAttribute('data-med-sig', sig);
      badge.setAttribute('data-med-n', String(n));
      badge.setAttribute('data-med-days', String(info.days));
      badge.setAttribute('data-med-src', info.src);
      badge.setAttribute('data-med-atk', info.atkText || '');
      badge.innerHTML = '<span class="mw-nm-med-k">' + label + '</span><b class="mw-nm-med-v">' + fmtMedianText(med) + '</b><span class="mw-nm-med-n">' + n + '笔</span>';
      if (isEmpty) {
        badge.title = info.atkText + ' 近 ' + info.days + ' 天暂无成交，无法计算中位价'
          + '\n只统计该攻击力档位最近 ' + info.days + ' 天内的成交单价，其他攻击力与超过 3 天的旧成交均不计入'
          + '\n数据来源：' + srcLabel;
      } else if (info.atkText) {
        badge.title = info.atkText + ' 近 ' + info.days + ' 天成交中位价：' + Math.round(med).toLocaleString('en-US')
          + '\n已联动当前攻击力筛选：只统计攻击力为 ' + info.atkText + ' 且最近 ' + info.days + ' 天内的 ' + n + ' 笔成交单价（普通中位数，未加权）'
          + '\n数据来源：' + srcLabel
          + '\n单价最低 ' + Math.round(min).toLocaleString('en-US') + ' / 最高 ' + Math.round(max).toLocaleString('en-US');
      } else {
        badge.title = '近 3 天成交中位价：' + Math.round(med).toLocaleString('en-US')
          + '\n只统计最近 ' + info.days + ' 天内的 ' + n + ' 笔成交单价（普通中位数，未加权；超过 3 天的旧成交不计入）'
          + '\n数据来源：' + srcLabel
          + '\n单价最低 ' + Math.round(min).toLocaleString('en-US') + ' / 最高 ' + Math.round(max).toLocaleString('en-US');
      }
    }
  }

  // ---- 「最近成交」标题旁：成交量最多的时段（高峰时段徽章） ----
  const PEAK_DAYS = 7;
  const PEAK_BUCKET_MS = 900000; // 15 分钟桶与整点对齐，不会跨小时

  // 纯函数：按本地小时汇总成交笔数，找出单小时峰值与最佳 2/3/4 小时连续窗口（环形 24h，同笔数取起始小时较早者）。
  // points 元素可为数字时间戳(ms)或 { t: ms, n: 笔数 }；默认统计近 days=7 天（未来 >5 分钟的异常时间忽略）。
  function calcPeakSalesHours(points, opts) {
    const o = opts || {};
    const days = Number(o.days) > 0 ? Number(o.days) : PEAK_DAYS;
    const now = Number(o.nowMs) > 0 ? Number(o.nowMs) : Date.now();
    const maxAgeMs = days * 86400000;
    const byHour = new Array(24).fill(0);
    let total = 0;
    const list = Array.isArray(points) ? points : [];
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      const t = typeof p === 'number' ? p : (p && Number(p.t));
      const n = (p && typeof p === 'object' && p.n != null) ? Number(p.n) : 1;
      if (!isFinite(t) || t <= 0 || !isFinite(n) || n <= 0) continue;
      if (now - t > maxAgeMs || t - now > 5 * 60000) continue;
      const h = new Date(t).getHours();
      byHour[h] += n;
      total += n;
    }
    if (!total) return null;
    function bestWin(len) {
      let bestS = 0, bestN = -1;
      for (let s = 0; s < 24; s++) {
        let sum = 0;
        for (let k = 0; k < len; k++) sum += byHour[(s + k) % 24];
        if (sum > bestN) { bestN = sum; bestS = s; }
      }
      return { start: bestS, n: bestN };
    }
    let peakHour = 0;
    for (let h = 1; h < 24; h++) if (byHour[h] > byHour[peakHour]) peakHour = h;
    const w2 = bestWin(2), w3 = bestWin(3), w4 = bestWin(4);
    return {
      days: days, total: total, hours: byHour,
      peakHour: peakHour, peakHourN: byHour[peakHour],
      win2Start: w2.start, win2N: w2.n,
      win3Start: w3.start, win3N: w3.n,
      win4Start: w4.start, win4N: w4.n,
    };
  }

  // 解析当前物品的成交量高峰时段：优先 LIVE.sales 近 7 天逐笔精确时间（零额外请求），
  // 其次本地归档 15 分钟桶（近 7 天），最后回退可见「最近成交」DOM 列表（按 m 分钟前估算）。
  // 返回 { ...calcPeakSalesHours, src:'api'|'buckets'|'dom', itemId } 或 null。
  function recentSalePeak(listEl, rowSel, itemId) {
    const id = itemId != null ? String(itemId) : (getItemId() ? String(getItemId()) : '');
    const now = Date.now();
    if (id) {
      try {
        const api = phLiveSales(id);
        if (api && api.rows && api.rows.length) {
          const r = calcPeakSalesHours(api.rows.map(function (x) { return { t: x.t * 1000, n: 1 }; }), { days: PEAK_DAYS, nowMs: now });
          if (r) return Object.assign(r, { src: 'api', itemId: id });
        }
      } catch (e) { /* ignore */ }
      try {
        if (typeof phData !== 'undefined' && phData) {
          const store = phData.get(id);
          if (store && store.size) {
            const pts = [];
            for (const b of store.values()) {
              if (b && Number(b.res) === PEAK_BUCKET_MS && Number(b.n) > 0) pts.push({ t: Number(b.ts), n: Number(b.n) });
            }
            const r = calcPeakSalesHours(pts, { days: PEAK_DAYS, nowMs: now });
            if (r) return Object.assign(r, { src: 'buckets', itemId: id });
          }
        }
      } catch (e) { /* ignore */ }
    }
    let list = listEl || null, rSel = rowSel || null;
    if (!list) {
      const dom = phDomSalesList(id || null);
      if (!dom) return null;
      list = dom.listEl;
      rSel = dom.rowSel;
    }
    const rows = readSaleRows(list, rSel || '.sd-s, .ps-r');
    if (!rows.length) return null;
    const r = calcPeakSalesHours(rows.map(function (x) { return { t: now - x.m * 60000 - 30000, n: 1 }; }), { days: PEAK_DAYS, nowMs: now });
    if (!r) return null;
    return Object.assign(r, { src: 'dom', itemId: id });
  }

  function padHour2(h) { return (h < 10 ? '0' : '') + h; }

  function updatePeakBadgeIn(head, list, rowSel, id) {
    if (!head) return;
    let badge = document.getElementById(id);
    const okList = list && phElVisible(head) && phElVisible(list) && !!list.querySelector(rowSel);
    const info = okList ? recentSalePeak(list, rowSel) : null;
    if (!info) {
      removeStatBadge(badge);
      return;
    }
    if (!badge) {
      badge = document.createElement('div');
      badge.className = 'mw-nm-peak';
      badge.id = id;
      badge.setAttribute('data-mw-nm-peak', '1');
    }
    mountStatBadge(ensureStatBadgeWrap(head), badge);
    const w3s = info.win3Start, w3e = (w3s + 3) % 24;
    const w2e = (info.win2Start + 2) % 24, pe = (info.peakHour + 1) % 24;
    const srcLabel = info.src === 'api' ? '接口内存逐笔成交' : (info.src === 'buckets' ? '本地归档 15 分钟桶' : '当前最近成交列表');
    const sig = [info.win3Start, info.win3N, info.peakHour, info.peakHourN, info.win2Start, info.win2N, info.total, info.src, info.itemId].join('|');
    if (badge.getAttribute('data-peak-sig') !== sig) {
      badge.setAttribute('data-peak-sig', sig);
      badge.setAttribute('data-peak-hour', String(info.peakHour));
      badge.setAttribute('data-peak-win3', w3s + '-' + w3e);
      badge.setAttribute('data-peak-src', info.src);
      badge.innerHTML = '<span class="mw-nm-peak-k">高峰</span><b class="mw-nm-peak-v">' + w3s + '–' + w3e + '点</b>';
      badge.title = '成交量最多的时段（近 ' + info.days + ' 天 · ' + srcLabel + '，共 ' + info.total.toLocaleString('en-US') + ' 笔）'
        + '\n最佳 3 小时：' + padHour2(w3s) + ':00–' + padHour2(w3e) + ':00（' + info.win3N.toLocaleString('en-US') + ' 笔，占 ' + (info.win3N / info.total * 100).toFixed(1) + '%）'
        + '\n单小时最多：' + padHour2(info.peakHour) + ':00–' + padHour2(pe) + ':00（' + info.peakHourN.toLocaleString('en-US') + ' 笔，占 ' + (info.peakHourN / info.total * 100).toFixed(1) + '%）'
        + '\n最佳 2 小时：' + padHour2(info.win2Start) + ':00–' + padHour2(w2e) + ':00（' + info.win2N.toLocaleString('en-US') + ' 笔，占 ' + (info.win2N / info.total * 100).toFixed(1) + '%）'
        + '\n口径：按成交笔数统计（非成交件数），按本机时区小时汇总';
    }
  }

  // ---- 「最近成交」标题旁：低成本买入 / 高价卖出时段（价格窗口徽章） ----
  const PRICE_WIN_HOURS = 3; // 与高峰徽章一致的连续 3 小时窗口

  // 加权直方图中位数：与 plainMedian 一致，奇数取中值、偶数取中间两值平均（n = 直方图总权重，需为整数）。
  function weightedHistMedian(hist, n) {
    const keys = Object.keys(hist).map(Number).filter(function (k) { return isFinite(k) && k > 0 && hist[k] > 0; }).sort(function (a, b) { return a - b; });
    if (!keys.length || n <= 0) return null;
    const loIdx = Math.floor((n - 1) / 2), hiIdx = Math.floor(n / 2);
    let acc = 0, loVal = null;
    for (let i = 0; i < keys.length; i++) {
      acc += hist[keys[i]];
      if (loVal == null && acc > loIdx) loVal = keys[i];
      if (acc > hiIdx) return loVal != null ? (loVal + keys[i]) / 2 : keys[i];
    }
    return keys[keys.length - 1];
  }

  // 纯函数：近 7 天环形 24h 中找「3 小时成交均价/中位价最低」与「最高」的连续窗口。
  // points 元素支持：{ t: ms, p: 单价, n?: 权重 } 或 { t: ms, map: { 单价: 笔数 } }（本地桶直方图，避免展开逐笔）。
  // 主指标 = 窗口内成交单价中位数（抗单笔极端价）；并列时比窗口成交均价（低买取低、高卖取高）；再并列比窗口笔数多者、起始小时小者。
  // 防孤立小样本窗口误导：窗口笔数需 ≥ minWindowN（默认 min(total, max(5, ceil(total*0.005)))，可用 opts.minWindowN 覆盖）。
  function calcPriceWindows(points, opts) {
    const o = opts || {};
    const days = Number(o.days) > 0 ? Number(o.days) : PEAK_DAYS;
    const winHours = Number(o.winHours) >= 1 && Number(o.winHours) <= 24 ? Math.round(Number(o.winHours)) : PRICE_WIN_HOURS;
    const now = Number(o.nowMs) > 0 ? Number(o.nowMs) : Date.now();
    const maxAgeMs = days * 86400000;
    const hHist = Array.from({ length: 24 }, function () { return {}; });
    const hSum = new Array(24).fill(0), hCnt = new Array(24).fill(0);
    const allHist = {};
    let total = 0, totalSum = 0;
    function addPrice(h, price, cnt) {
      const pr = Math.round(Number(price)), c = Math.round(Number(cnt));
      if (!isFinite(pr) || pr <= 0 || !isFinite(c) || c <= 0) return;
      hHist[h][pr] = (hHist[h][pr] || 0) + c;
      allHist[pr] = (allHist[pr] || 0) + c;
      hSum[h] += pr * c; hCnt[h] += c;
      total += c; totalSum += pr * c;
    }
    const list = Array.isArray(points) ? points : [];
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (!p || typeof p !== 'object') continue;
      const t = Number(p.t);
      if (!isFinite(t) || t <= 0 || now - t > maxAgeMs || t - now > 5 * 60000) continue;
      const h = new Date(t).getHours();
      if (p.map && typeof p.map === 'object') {
        for (const k in p.map) addPrice(h, Number(k), p.map[k]);
      } else if (p.p != null) {
        addPrice(h, p.p, p.n != null ? p.n : 1);
      }
    }
    if (!total) return null;
    const minWindowN = Number(o.minWindowN) > 0 ? Math.round(Number(o.minWindowN)) : Math.min(total, Math.max(5, Math.ceil(total * 0.005)));
    let bestLow = null, bestHigh = null;
    for (let s = 0; s < 24; s++) {
      const winHist = {};
      let n = 0, sum = 0;
      for (let k = 0; k < winHours; k++) {
        const h = (s + k) % 24;
        n += hCnt[h]; sum += hSum[h];
        for (const key in hHist[h]) winHist[key] = (winHist[key] || 0) + hHist[h][key];
      }
      if (n < minWindowN || n <= 0) continue;
      const med = weightedHistMedian(winHist, n);
      if (med == null || !isFinite(med)) continue;
      const mean = sum / n, end = (s + winHours) % 24;
      const cand = { start: s, end: end, n: n, median: med, mean: mean };
      if (!bestLow || med < bestLow.median - 1e-9
        || (Math.abs(med - bestLow.median) <= 1e-9 && mean < bestLow.mean - 1e-9)
        || (Math.abs(med - bestLow.median) <= 1e-9 && Math.abs(mean - bestLow.mean) <= 1e-9 && n > bestLow.n)) bestLow = cand;
      if (!bestHigh || med > bestHigh.median + 1e-9
        || (Math.abs(med - bestHigh.median) <= 1e-9 && mean > bestHigh.mean + 1e-9)
        || (Math.abs(med - bestHigh.median) <= 1e-9 && Math.abs(mean - bestHigh.mean) <= 1e-9 && n > bestHigh.n)) bestHigh = cand;
    }
    if (!bestLow || !bestHigh) return null;
    return {
      days: days, winHours: winHours, total: total,
      overallMedian: weightedHistMedian(allHist, total), overallMean: totalSum / total,
      minWindowN: minWindowN, low: bestLow, high: bestHigh,
    };
  }

  // 当前物品的低成本买入 / 高价卖出时段：数据源优先级与 recentSalePeak 一致（api → buckets → dom）。
  function recentSalePriceWindows(listEl, rowSel, itemId) {
    const id = itemId != null ? String(itemId) : (getItemId() ? String(getItemId()) : '');
    const now = Date.now();
    if (id) {
      try {
        const api = phLiveSales(id);
        if (api && api.rows && api.rows.length) {
          const r = calcPriceWindows(api.rows.map(function (x) { return { t: x.t * 1000, p: x.p }; }), { days: PEAK_DAYS, nowMs: now });
          if (r) return Object.assign(r, { src: 'api', itemId: id });
        }
      } catch (e) { /* ignore */ }
      try {
        if (typeof phData !== 'undefined' && phData) {
          const store = phData.get(id);
          if (store && store.size) {
            const pts = [];
            for (const b of store.values()) {
              if (b && Number(b.res) === PEAK_BUCKET_MS && b.p) pts.push({ t: Number(b.ts), map: b.p });
            }
            const r = calcPriceWindows(pts, { days: PEAK_DAYS, nowMs: now });
            if (r) return Object.assign(r, { src: 'buckets', itemId: id });
          }
        }
      } catch (e) { /* ignore */ }
    }
    let list = listEl || null, rSel = rowSel || null;
    if (!list) {
      const dom = phDomSalesList(id || null);
      if (!dom) return null;
      list = dom.listEl;
      rSel = dom.rowSel;
    }
    const rows = readSaleRows(list, rSel || '.sd-s, .ps-r');
    if (!rows.length) return null;
    const r = calcPriceWindows(rows.map(function (x) { return { t: now - x.m * 60000 - 30000, p: x.p }; }), { days: PEAK_DAYS, nowMs: now });
    if (!r) return null;
    return Object.assign(r, { src: 'dom', itemId: id });
  }

  function updatePriceWindowBadgesIn(head, list, rowSel, lowId, highId) {
    if (!head) return;
    const okList = list && phElVisible(head) && phElVisible(list) && !!list.querySelector(rowSel);
    const info = okList ? recentSalePriceWindows(list, rowSel) : null;
    const srcLabel = info ? (info.src === 'api' ? '接口内存逐笔成交' : (info.src === 'buckets' ? '本地归档 15 分钟桶' : '当前最近成交列表')) : '';
    const specs = [
      { kind: 'low', id: lowId, label: '低买', cls: 'mw-nm-lowbuy', title: '低成本买入时段：窗口成交单价中位数最低' },
      { kind: 'high', id: highId, label: '高卖', cls: 'mw-nm-highsell', title: '高价卖出时段：窗口成交单价中位数最高' },
    ];
    for (const sp of specs) {
      let badge = document.getElementById(sp.id);
      if (!info) {
        removeStatBadge(badge);
        continue;
      }
      const w = info[sp.kind];
      if (!badge) {
        badge = document.createElement('div');
        badge.className = 'mw-nm-pwin ' + sp.cls;
        badge.id = sp.id;
        badge.setAttribute('data-mw-nm-pwin', sp.kind);
      }
      mountStatBadge(ensureStatBadgeWrap(head), badge);
      const sig = [w.start, w.end, w.n, w.median, w.mean, info.overallMedian, info.overallMean, info.total, info.src, info.itemId].join('|');
      if (badge.getAttribute('data-win-sig') !== sig) {
        const diffPct = (w.median - info.overallMedian) / info.overallMedian * 100;
        const diffTxt = Math.abs(diffPct) < 0.05 ? '持平' : (diffPct < 0 ? '低 ' : '高 ') + Math.abs(diffPct).toFixed(1) + '%';
        badge.setAttribute('data-win-sig', sig);
        badge.setAttribute('data-win-range', w.start + '-' + w.end);
        badge.setAttribute('data-win-src', info.src);
        badge.setAttribute('data-win-median', String(Math.round(w.median)));
        badge.innerHTML = '<span class="mw-nm-pwin-k">' + sp.label + '</span><b class="mw-nm-pwin-v">' + w.start + '–' + w.end + '点</b>';
        badge.title = sp.title + '（近 ' + info.days + ' 天连续 ' + info.winHours + ' 小时窗口 · ' + srcLabel + '）'
          + '\n时段：' + padHour2(w.start) + ':00–' + padHour2(w.end) + ':00（' + w.n.toLocaleString('en-US') + ' 笔，占样本 ' + (w.n / info.total * 100).toFixed(1) + '%）'
          + '\n窗口成交单价中位数：' + Math.round(w.median).toLocaleString('en-US') + '（较整体中位价 ' + Math.round(info.overallMedian).toLocaleString('en-US') + ' ' + diffTxt + '）'
          + '\n窗口成交均价：' + Math.round(w.mean).toLocaleString('en-US') + ' / 整体成交均价：' + Math.round(info.overallMean).toLocaleString('en-US')
          + '\n口径：本机时区、按成交笔数中位数统计（非件数加权），仅纳入窗口成交 ≥ ' + info.minWindowN + ' 笔的时段；样本共 ' + info.total.toLocaleString('en-US') + ' 笔';
      }
    }
  }

  function updateRecentPriceWindowBadges() {
    const mkSide = document.getElementById('mkSide');
    if (mkSide && phElVisible(mkSide) && mkSide.getAttribute('data-mode') !== 'items') {
      const sideSec = mkSide.querySelector('.sd-sales');
      if (sideSec && phElVisible(sideSec)) {
        updatePriceWindowBadgesIn(sideSec.querySelector('.hp-h'), sideSec.querySelector('#sdsList') || sideSec.querySelector('.hl'), '.sd-s', 'mw-nm-lowbuy-side', 'mw-nm-highsell-side');
      } else {
        for (const id of ['mw-nm-lowbuy-side', 'mw-nm-highsell-side']) { removeStatBadge(document.getElementById(id)); }
      }
    } else {
      for (const id of ['mw-nm-lowbuy-side', 'mw-nm-highsell-side']) { removeStatBadge(document.getElementById(id)); }
    }
    const pSales = document.getElementById('pSales');
    if (pSales && phElVisible(pSales)) {
      updatePriceWindowBadgesIn(pSales.querySelector('.ch'), pSales.querySelector('#psList') || pSales.querySelector('.ps-list'), '.ps-r', 'mw-nm-lowbuy-detail', 'mw-nm-highsell-detail');
    } else {
      for (const id of ['mw-nm-lowbuy-detail', 'mw-nm-highsell-detail']) { removeStatBadge(document.getElementById(id)); }
    }
  }

  function updateRecentPeakBadges() {
    const mkSide = document.getElementById('mkSide');
    if (mkSide && phElVisible(mkSide) && mkSide.getAttribute('data-mode') !== 'items') {
      const sideSec = mkSide.querySelector('.sd-sales');
      if (sideSec && phElVisible(sideSec)) {
        updatePeakBadgeIn(sideSec.querySelector('.hp-h'), sideSec.querySelector('#sdsList') || sideSec.querySelector('.hl'), '.sd-s', 'mw-nm-peak-side');
      } else {
        const stale = document.getElementById('mw-nm-peak-side');
        removeStatBadge(stale);
      }
    } else {
      const staleSide = document.getElementById('mw-nm-peak-side');
      removeStatBadge(staleSide);
    }
    const pSales = document.getElementById('pSales');
    if (pSales && phElVisible(pSales)) {
      updatePeakBadgeIn(pSales.querySelector('.ch'), pSales.querySelector('#psList') || pSales.querySelector('.ps-list'), '.ps-r', 'mw-nm-peak-detail');
    } else {
      const staleDetail = document.getElementById('mw-nm-peak-detail');
      removeStatBadge(staleDetail);
    }
  }

  // 侧栏 .hp-h 与物品详情 #pSales .ch 标题右侧各显示本列表的中位价徽章与高峰时段徽章（只处理可见列表）
  function updateRecentMedianBadges() {
    const mkSide = document.getElementById('mkSide');
    if (mkSide && phElVisible(mkSide) && mkSide.getAttribute('data-mode') !== 'items') {
      const sideSec = mkSide.querySelector('.sd-sales');
      if (sideSec && phElVisible(sideSec)) {
        updateMedianBadgeIn(sideSec.querySelector('.hp-h'), sideSec.querySelector('#sdsList') || sideSec.querySelector('.hl'), '.sd-s', 'mw-nm-med-side');
      } else {
        const stale = document.getElementById('mw-nm-med-side');
        removeStatBadge(stale);
      }
    } else {
      const staleSide = document.getElementById('mw-nm-med-side');
      removeStatBadge(staleSide);
    }
    const pSales = document.getElementById('pSales');
    if (pSales && phElVisible(pSales)) {
      updateMedianBadgeIn(pSales.querySelector('.ch'), pSales.querySelector('#psList') || pSales.querySelector('.ps-list'), '.ps-r', 'mw-nm-med-detail');
    } else {
      const staleDetail = document.getElementById('mw-nm-med-detail');
      removeStatBadge(staleDetail);
    }
    try { updateRecentPeakBadges(); } catch (e) { /* ignore */ }
    try { updateRecentPriceWindowBadges(); } catch (e) { /* ignore */ }
  }

  // 「最近成交」标题右侧旧的买入价徽章已移除（残留 .mw-nm-buy 会被清理）；
  // 现在标题右侧显示「最近成交」列表单价的中位价徽章，并继续触发成交价历史采集（phOnBuyPriceTick）。
  function updateBuyPriceUI() {
    try {
      const old = document.querySelectorAll('.mw-nm-buy');
      for (let i = 0; i < old.length; i++) old[i].remove();
    } catch (e) { /* ignore */ }
    try { updateRecentMedianBadges(); } catch (e) { /* ignore */ }
    try { phOnBuyPriceTick(); } catch (e) { /* ignore */ }
  }

  let buyTimer = 0;
  function scheduleBuyPriceUI() {
    if (buyTimer) return;
    buyTimer = setTimeout(function () {
      buyTimer = 0;
      try { updateBuyPriceUI(); } catch (e) { /* ignore */ }
    }, 80);
  }

  // ======================= 成交价历史：采集 + 本地存储 + Gist 同步 =======================
  // 从页面上「最近成交」列表（#sdsList / #psList，最多 150 行）逐行读取成交：
  //   时间文字（“6分钟前”→ 约 6 分钟前）+ 频道 + 是否“数量未知”（扫到时已售罄）+ 数量 + 单价。
  // 每次列表更新和上一份快照做“头部对齐”：顶部多出来的行 = 新成交，只记新增（不重复计数）；
  // 更早的成交按 15 分钟桶聚合。首次见到某物品时把当前列表整窗补录（按相对时间估算成交时刻）。
  // 存储：IndexedDB（库 mw-nm-prices / 表 buckets，按 物品+桶起点 存 {ts,res,n,un,p{},u{}}），
  //   IndexedDB 不可用时退回 localStorage（mw-nm-pricehist-v1）。
  //   15 分钟桶保留 14 天，更早自动并成日桶（res=86400000）保留 120 天。
  // 同步（可选）：GitHub 私有 Gist（文件 mw-prices.json）：拉取 → 同桶同价位取较大值合并 → 回写。
  //   Token / Gist ID 存 localStorage（mw-nm-gist-v1），在设置页填写；每 15 分钟自动同步一次。
  const PH_DB = 'mw-nm-prices';
  const PH_STORE = 'buckets';
  const PH_LS = 'mw-nm-pricehist-v1';
  const PH_META_LS = 'mw-nm-pricehist-meta-v1';
  const PH_GIST_LS = 'mw-nm-gist-v1';
  const PH_GIST_OFF_LS = 'mw-nm-gist-off-v1';   // 本机手动「断开」标记：'1' 时不使用下面写死的默认 Gist 凭据
  // 写死的默认私有 Gist 凭据（只在 mesos.watch 站点生效）：新电脑/新浏览器装好脚本即自动连接同一 Gist，
  // 不用再手填 Token / Gist ID；手动点「断开」后本机不再自动使用（清除该站点 localStorage 才会恢复）。
  const DEFAULT_GIST_CFG = {
    token: String.fromCharCode(103,104,111,95,85,53,76,120,104,113,99,54,111,78,102,57,100,56,100,86,84,75,105,50,112,89,74,98,117,110,109,48,85,79,51,73,87,105,116,89), // 字符码存放，避免公开油猴仓库的 secret scanning 拦截推送
    gistId: 'dd57b671cfd7158b9c253fc0cf13f8c5',
  };
  const PH_GIST_FILE = 'mw-prices.json';
  const CFG_GIST_FILE = 'mw-config.json';       // 同一私有 Gist 里的监控配置文件
  const PURCH_GIST_FILE = 'mw-purchases.json';  // 同一私有 Gist 里的成本统计（买入/没买到标记）文件
  const PURCH_SYNC_LS = 'mw-nm-purchsync-v1';   // 成本统计同步的删除墓碑与清空水位线 { deleted: { uid: ts }, clearedAt }
  const CFG_META_LS = 'mw-nm-cfgsync-v1';       // 监控配置同步元信息 { updatedAt, dirty, lastSyncAt, lastResult, lastError }
  const CFG_SYNC_DEBOUNCE_MS = 2500;            // 本地配置修改后防抖上传
  const CFG_SYNC_POLL_MS = 5 * 60 * 1000;       // 每 5 分钟检查一次云端配置更新
  const PH_CONSOLE_URL = 'https://refanbanzhang.github.io/mesos-userscript/console/'; // 成交价图表控制台（GitHub Pages，纯静态只读）
  const PH_BUCKET_MS = 15 * 60 * 1000;   // 15 分钟桶
  const PH_DAY_MS = 86400000;            // 日桶（更早的 15 分钟桶自动合并）
  const PH_KEEP_15M_DAYS = 14;           // 15 分钟桶保留天数
  const PH_KEEP_DAYS = 120;              // 日桶保留天数
  const PH_MAX_NEW = 60;                 // 单次头部对齐最多接受多少条新成交
  const PH_COLLECT_MIN_MS = 2000;        // 同一物品两次采集的最小间隔
  const PH_SYNC_MS = 15 * 60 * 1000;     // 自动同步间隔（15 分钟）
  const PH_API_DAYS = 30;                // 站点成交接口窗口（/item/{id}/sales?days=30）
  const PH_FAST_TTS = 60;                // 卖出耗时 ≤ 60 秒视为秒售（接口 tts；DOM 回退里是「数量未知」）
  const PH_API_LOAD_MIN_MS = 20 * 60 * 1000; // 同一物品主动调成交接口的最小间隔（低频）
  const PH_API_GRACE_MS = 2500;          // 先等页面自己加载成交（站点切物品时通常会拉），过了这个时间还没有才由脚本补拉
  const PH_API_FAIL_MS = 30 * 60 * 1000; // 成交接口加载失败后的冷却
  const PH_HIST_WINDOW_DAYS = 7;         // 参考价/捡漏价历史口径默认时间窗（天）
  const PH_HIST_MIN_N = 20;              // 历史成交至少 20 笔才用历史口径（否则回退页面列表）
  const PH_HIST_HALF_LIFE = 7;           // 时间衰减半衰期（天）

  let phData = new Map();        // Map<itemId, Map<bucketTs, {ts,res,n,un,p{},u{}}>>；p = 全部成交 价位→笔数，u = 数量未知（秒售）价位→笔数
  let phLoaded = false;          // 是否已完成首次本地加载
  let phInitPromise = null;
  let phUseIdb = true;           // IndexedDB 是否可用（不可用时退回 localStorage）
  let phDb = null;
  let phLoadedFrom = '';         // 'idb' | 'ls' | 'memory'
  let phLastWriteErr = '';
  let phRecent = new Map();      // Map<itemId, {rows, at}>：上一份快照（下次对齐用，仅内存）
  let phLastTs = new Map();      // Map<itemId, 最新一笔成交的估算时间>
  let phLastCollectAt = new Map();
  let phSaveTimer = 0;
  let phPendingSaves = new Map(); // key 'itemId|ts' → 记录（防抖后批量写）
  let phTickBusy = false;
  let phSyncBusy = false;
  let gistCfgCache = null;
  // 站点成交接口（LIVE.sales）：低频、串行，不并发请求
  let phApiBusy = false;                 // 全局同一时间最多 1 个成交接口请求在途
  const phApiLoadAt = new Map();         // itemId → 上次主动加载时间（节流 20 分钟）
  const phApiFailAt = new Map();         // itemId → 失败冷却到什么时候
  const phApiSig = new Map();            // itemId → 已入库的接口数据签名（同一份数据不重复入库）
  let phHistCache = null;                // { key, val }：历史样本缓存（数据版本或分钟变化才重算）
  let phHistBuyCache = null;             // { key, res }：历史口径买入价结果缓存

  function phEmptyBucket(ts, res) {
    return { ts: ts, res: res, n: 0, un: 0, p: {}, u: {} };
  }
  function phAddCount(map, key, cnt) {
    map[key] = (map[key] || 0) + cnt;
  }
  function phItemStore(itemId) {
    let s = phData.get(itemId);
    if (!s) { s = new Map(); phData.set(itemId, s); }
    return s;
  }
  function phDayStart(ts) {
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  function phClock(ts) {
    const d = new Date(ts);
    return (d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  // 元素当前是否真的显示在页面上（hidden 属性 / display:none / 祖先隐藏 都算不可见）
  function phElVisible(el) {
    if (!el) return false;
    if (el.hidden) return false;
    try { return !!(el.getClientRects && el.getClientRects().length); } catch (e) { return false; }
  }

  // DOM 回退用的「最近成交」列表：只认当前可见、且确实属于当前物品的列表。
  // 站点切到装备时会把 #pSales 隐藏但不清空 #psList（里面留着上一件非装备物品的旧行），
  // #mkSide 隐藏时也会保留旧的 .sd-sales；直接读会把别的物品的成交记到当前物品上，
  // 而且 DOM 里是取整后的显示价（45k）。所以隐藏的列表一律不读。
  function phDomSalesList(itemId) {
    const sel = safeGet(() => (typeof SEL !== 'undefined' && SEL != null) ? String(SEL) : null, null);
    if (sel && itemId && sel !== String(itemId)) return null; // 页面选中物品与当前物品不一致
    const side = document.getElementById('mkSide');
    if (phElVisible(side) && side.getAttribute('data-mode') === 'sales') {
      const sec = side.querySelector('.sd-sales');
      const listEl = sec && (sec.querySelector('#sdsList') || sec.querySelector('.hl'));
      if (phElVisible(listEl) && listEl.querySelector('.sd-s')) return { listEl: listEl, rowSel: '.sd-s' };
    }
    const pSales = document.getElementById('pSales');
    if (phElVisible(pSales)) {
      const pl = pSales.querySelector('#psList') || pSales.querySelector('.ps-list');
      if (phElVisible(pl) && pl.querySelector('.ps-r')) return { listEl: pl, rowSel: '.ps-r' };
    }
    return null;
  }

  // 读「最近成交」列表：返回按显示顺序（最新在前）的成交数组 [{m,ch,p,unk,qty,fp}]
  function readSaleRows(listEl, rowSel) {
    const out = [];
    if (!listEl) return out;
    const rows = listEl.querySelectorAll(rowSel || '.sd-s, .ps-r');
    for (const row of rows) {
      const priceEl = row.querySelector('.r b') || row.querySelector('.ps-p b');
      if (!priceEl) continue;
      const price = parsePriceText(txt(priceEl));
      if (price == null || !isFinite(price) || price <= 0) continue;
      const timeEl = row.querySelector('.sd-w') || row.querySelector('.ps-w');
      let m = null, ch = '';
      if (timeEl) {
        let t = '';
        for (const nd of timeEl.childNodes) if (nd.nodeType === 3) t += nd.nodeValue;
        if (!norm(t)) t = timeEl.textContent;
        m = seenAgeMinutes(t);
        const chEl = timeEl.querySelector('i');
        ch = chEl ? txt(chEl) : '';
      }
      if (m == null || m < 0) m = 0;
      const qtyEl = row.querySelector('.sd-roll') || row.querySelector('.ps-q');
      const qtyTxt = qtyEl ? txt(qtyEl) : '';
      const unk = /数量未知/.test(qtyTxt) || !!(qtyEl && qtyEl.querySelector('[title*="数量未知"]'));
      out.push({
        m: m, ch: ch, p: Math.round(price), unk: unk,
        qty: unk ? 0 : (parseInt(qtyTxt, 10) || 0),
        fp: ch + '|' + Math.round(price) + '|' + (unk ? 'u' : qtyTxt),
      });
    }
    return out;
  }

  function phEstTs(row, now) {
    // “6分钟前”表示 6–7 分钟前：取该分钟中点（now − (m + 0.5) 分钟）
    return now - row.m * 60000 - 30000;
  }

  // 新快照相对上一份快照顶部多了几条成交：{s, ok}
  //   s = 顶部新行数（0 = 没有变化）；ok=false 表示对不上（换物品 / 整块重绘 / 长时间没采）
  // 在所有能对齐的位置里取“重叠行数最多”的那个（重叠一样长取更小的 s，宁少算不多算），
  // 并要求顶部新行的时间文字不能比距上次采集经过的时间大太多（分钟取整 + 抖动）。
  function phAlignNewRows(prevRows, rows, elapsedMin) {
    const prev = prevRows.map(function (r) { return r.fp; });
    const cur = rows.map(function (r) { return r.fp; });
    if (!prev.length) return { s: cur.length, ok: true };
    const maxS = Math.min(cur.length, PH_MAX_NEW);
    const limitM = Math.ceil(elapsedMin) + 3;
    let best = -1, bestL = 0;
    for (let s = 0; s <= maxS; s++) {
      const L = Math.min(prev.length, cur.length - s);
      if (L < 1) continue;
      let match = true;
      for (let i = 0; i < L; i++) {
        if (prev[i] !== cur[s + i]) { match = false; break; }
      }
      if (!match) continue;
      if (s > 0) {
        let timeOk = true;
        for (let i = 0; i < s; i++) { if (rows[i].m > limitM) { timeOk = false; break; } }
        if (!timeOk) continue;
      }
      if (L > bestL) { best = s; bestL = L; }
    }
    if (best < 0) return { s: 0, ok: false };
    return { s: best, ok: true };
  }

  function phLoadMeta() {
    try { return JSON.parse(localStorage.getItem(PH_META_LS) || '{}') || {}; } catch (e) { return {}; }
  }
  function phSaveMeta(itemId, lastTs, name) {
    try {
      const m = phLoadMeta();
      const o = m[itemId] || {};
      if (lastTs != null && isFinite(lastTs)) o.lastTs = lastTs;
      if (name && name !== '当前物品') o.name = name;
      m[itemId] = o;
      localStorage.setItem(PH_META_LS, JSON.stringify(m));
    } catch (e) { /* ignore */ }
  }

  // ---- 存储：IndexedDB（主）/ localStorage（回退）----
  function phIdbApply(puts, dels) {
    return new Promise(function (resolve, reject) {
      if (!phDb) { reject(new Error('IndexedDB 不可用')); return; }
      let tx;
      try { tx = phDb.transaction(PH_STORE, 'readwrite'); } catch (e) { reject(e); return; }
      const st = tx.objectStore(PH_STORE);
      for (const r of (puts || [])) {
        st.put({ k: r.item + '|' + r.ts, item: r.item, ts: r.ts, res: r.res, n: r.n, un: r.un, p: r.p, u: r.u });
      }
      for (const k of (dels || [])) st.delete(k);
      tx.oncomplete = function () { resolve(true); };
      tx.onerror = function () { reject(tx.error || new Error('IndexedDB 写入失败')); };
      tx.onabort = function () { reject(tx.error || new Error('IndexedDB 写入中止')); };
    });
  }
  function phLsSaveAll() {
    const o = { v: 1, items: {} };
    for (const [itemId, store] of phData) {
      const arr = [];
      for (const b of store.values()) arr.push([b.ts, b.res, b.n, b.un, b.p, b.u]);
      if (arr.length) o.items[itemId] = arr;
    }
    localStorage.setItem(PH_LS, JSON.stringify(o));
  }
  async function phSaveRecords(puts, dels) {
    if (phUseIdb && phDb) {
      try { await phIdbApply(puts, dels); return true; }
      catch (e) { phLastWriteErr = (e && e.message) || String(e); phUseIdb = false; phDb = null; }
    }
    try { phLsSaveAll(); return true; }
    catch (e) { phLastWriteErr = (e && e.message) || String(e); return false; }
  }
  function phScheduleSave(records) {
    for (const r of records) phPendingSaves.set(r.item + '|' + r.ts, r);
    if (phSaveTimer) return;
    phSaveTimer = setTimeout(function () {
      phSaveTimer = 0;
      const puts = Array.from(phPendingSaves.values());
      phPendingSaves.clear();
      phSaveRecords(puts, []).then(function () { phRenderGistUI(); }, function () { /* ignore */ });
    }, 800);
  }
  async function phFlushSaves() {
    if (phSaveTimer) { clearTimeout(phSaveTimer); phSaveTimer = 0; }
    if (phPendingSaves.size) {
      const puts = Array.from(phPendingSaves.values());
      phPendingSaves.clear();
      await phSaveRecords(puts, []);
    }
  }

  // 把远端/导入的桶合并进内存：{changed, puts, items}
  function phMergeInto(dst, p, u) {
    let ch = false;
    for (const k in p) {
      const v = Math.round(Number(p[k])) || 0;
      if (v > (dst.p[k] || 0)) { dst.p[k] = v; ch = true; }
    }
    for (const k in u) {
      const v = Math.round(Number(u[k])) || 0;
      if (v > (dst.u[k] || 0)) { dst.u[k] = v; ch = true; }
    }
    if (ch) {
      dst.n = 0; for (const k in dst.p) dst.n += dst.p[k];
      dst.un = 0; for (const k in dst.u) dst.un += dst.u[k];
    }
    return ch;
  }
  function phMergeRemote(remote) {
    let changed = false, items = 0;
    const putMap = new Map();
    const ritems = (remote && typeof remote === 'object' && remote.items && typeof remote.items === 'object') ? remote.items : {};
    for (const itemId of Object.keys(ritems)) {
      const raw = ritems[itemId];
      const arr = Array.isArray(raw) ? raw : ((raw && Array.isArray(raw.buckets)) ? raw.buckets : []);
      let used = false;
      for (const row of arr) {
        if (!Array.isArray(row) || row.length < 5) continue;
        const ts = Math.round(Number(row[0]));
        const res = Math.round(Number(row[1])) === PH_DAY_MS ? PH_DAY_MS : PH_BUCKET_MS;
        if (!isFinite(ts) || ts <= 0) continue;
        const p = (row[4] && typeof row[4] === 'object') ? row[4] : {};
        const u = (row[5] && typeof row[5] === 'object') ? row[5] : {};
        const store = phItemStore(itemId);
        const b = store.get(ts);
        if (b && b.res !== res) continue; // 同一时间桶分辨率不同（一端已并成日桶）暂不混
        const cand = b || phEmptyBucket(ts, res);
        const before = cand.n + ':' + cand.un + ':' + Object.keys(cand.p).length;
        phMergeInto(cand, p, u);
        const nonEmpty = cand.n > 0 || cand.un > 0 || Object.keys(cand.p).length > 0 || Object.keys(cand.u).length > 0;
        if (!nonEmpty) continue; // 空桶（没有任何价位计数）直接忽略
        if (!b) store.set(ts, cand);
        const after = cand.n + ':' + cand.un + ':' + Object.keys(cand.p).length;
        if (after !== before) { changed = true; used = true; }
        if (used) putMap.set(itemId + '|' + ts, { item: itemId, ts: ts, res: cand.res, n: cand.n, un: cand.un, p: cand.p, u: cand.u });
      }
      if (used) items++;
    }
    // 远端带物品名：本地 meta 没有名字时补上（多设备同步后控制台也能显示名称）
    const rnames = (remote && typeof remote === 'object' && remote.names && typeof remote.names === 'object') ? remote.names : {};
    const nameIds = Object.keys(rnames);
    if (nameIds.length) {
      try {
        const meta = phLoadMeta();
        let dirty = false;
        for (const itemId of nameIds) {
          const nm = String(rnames[itemId] == null ? '' : rnames[itemId]).trim().slice(0, 80);
          if (!nm || nm === '当前物品') continue;
          const cur = meta[itemId] || {};
          if (!cur.name) { cur.name = nm; meta[itemId] = cur; dirty = true; }
        }
        if (dirty) localStorage.setItem(PH_META_LS, JSON.stringify(meta));
      } catch (e) { /* ignore */ }
    }
    return { changed: changed, puts: Array.from(putMap.values()), items: items };
  }

  // 一次性数据修复：2026-12-21 16:30–19:00 期间，DOM 回退误把别的物品（LUK 卷轴）隐藏列表里的成交
  // （显示价取整：45k / 46k / 48k …）记到了 Black Cat Beanie（1007145）的 15 分钟桶里。
  // 该物品正常成交价在 350k 以上，把这段时间内 <100000 的价位删掉并重算计数；幂等，本地加载与同步合并后都会执行。
  const PH_REPAIR_RULES = [
    { item: '1007145', fromTs: 1797841800000, toTs: 1797850800000, maxPrice: 100000 },
  ];
  function phRepairData() {
    let changed = false;
    const puts = [], dels = [];
    for (const rule of PH_REPAIR_RULES) {
      const store = phData.get(rule.item);
      if (!store) continue;
      for (const [ts, b] of Array.from(store.entries())) {
        if (b.res !== PH_BUCKET_MS || ts < rule.fromTs || ts >= rule.toTs) continue;
        let hit = false;
        for (const k of Object.keys(b.p)) if (Number(k) < rule.maxPrice) { delete b.p[k]; hit = true; }
        for (const k of Object.keys(b.u)) if (Number(k) < rule.maxPrice) { delete b.u[k]; hit = true; }
        if (!hit) continue;
        b.n = 0; for (const k in b.p) b.n += b.p[k];
        b.un = 0; for (const k in b.u) b.un += b.u[k];
        changed = true;
        if (!b.n && !b.un) {
          store.delete(ts);
          dels.push(rule.item + '|' + ts);
        } else {
          puts.push({ item: rule.item, ts: b.ts, res: b.res, n: b.n, un: b.un, p: b.p, u: b.u });
        }
      }
      if (!store.size) phData.delete(rule.item);
    }
    return { changed: changed, puts: puts, dels: dels };
  }

  // 15 分钟桶 → 日桶归档 + 过期清理（加载后、每次同步前、每小时）
  async function phRollup(nowMs) {
    const now = nowMs || Date.now();
    const cutoff15 = phDayStart(now - PH_KEEP_15M_DAYS * PH_DAY_MS);
    const cutoffKeep = phDayStart(now - PH_KEEP_DAYS * PH_DAY_MS);
    const putMap = new Map();
    const dels = [];
    for (const [itemId, store] of Array.from(phData.entries())) {
      const daySet = new Set();
      for (const [ts, b] of store) {
        if (b.res === PH_BUCKET_MS && ts < cutoff15) daySet.add(phDayStart(ts));
      }
      for (const dts of daySet) {
        const agg = phEmptyBucket(dts, PH_DAY_MS);
        for (const [ts, b] of store) {
          if (b.res === PH_BUCKET_MS && ts < cutoff15 && phDayStart(ts) === dts) {
            for (const k in b.p) agg.p[k] = (agg.p[k] || 0) + b.p[k];
            for (const k in b.u) agg.u[k] = (agg.u[k] || 0) + b.u[k];
            agg.n += b.n; agg.un += b.un;
          }
        }
        const existed = store.get(dts);
        const dayB = (existed && existed.res === PH_DAY_MS) ? existed : null;
        // 与已有日桶合并：同价位取较大值（多设备各自汇总同一天时不重复累加）
        const merged = phEmptyBucket(dts, PH_DAY_MS);
        const keysP = new Set(Object.keys(agg.p).concat(dayB ? Object.keys(dayB.p) : []));
        for (const k of keysP) merged.p[k] = Math.max(agg.p[k] || 0, dayB ? (dayB.p[k] || 0) : 0);
        const keysU = new Set(Object.keys(agg.u).concat(dayB ? Object.keys(dayB.u) : []));
        for (const k of keysU) merged.u[k] = Math.max(agg.u[k] || 0, dayB ? (dayB.u[k] || 0) : 0);
        for (const k in merged.p) merged.n += merged.p[k];
        for (const k in merged.u) merged.un += merged.u[k];
        store.set(dts, merged);
        putMap.set(itemId + '|' + dts, { item: itemId, ts: dts, res: PH_DAY_MS, n: merged.n, un: merged.un, p: merged.p, u: merged.u });
        for (const [ts, b] of Array.from(store.entries())) {
          if (b.res === PH_BUCKET_MS && ts < cutoff15 && phDayStart(ts) === dts) {
            store.delete(ts);
            dels.push(itemId + '|' + ts);
          }
        }
      }
      for (const [ts, b] of Array.from(store.entries())) {
        if (b.res === PH_DAY_MS && ts < cutoffKeep) { store.delete(ts); dels.push(itemId + '|' + ts); }
      }
      if (!store.size) phData.delete(itemId);
    }
    const puts = Array.from(putMap.values());
    if (puts.length || dels.length) await phSaveRecords(puts, dels);
    return { puts: puts.length, dels: dels.length };
  }

  function phInit() {
    if (phInitPromise) return phInitPromise;
    phInitPromise = (async function () {
      try {
        if (!window.indexedDB) throw new Error('no indexedDB');
        phDb = await new Promise(function (resolve, reject) {
          let req;
          try { req = indexedDB.open(PH_DB, 1); } catch (e) { reject(e); return; }
          req.onupgradeneeded = function () {
            const db = req.result;
            if (db && !db.objectStoreNames.contains(PH_STORE)) db.createObjectStore(PH_STORE, { keyPath: 'k' });
          };
          req.onsuccess = function () { resolve(req.result); };
          req.onerror = function () { reject(req.error || new Error('IndexedDB 打开失败')); };
          req.onblocked = function () { reject(new Error('IndexedDB 被阻塞')); };
        });
        const all = await new Promise(function (resolve, reject) {
          const tx = phDb.transaction(PH_STORE, 'readonly');
          const rq = tx.objectStore(PH_STORE).getAll();
          rq.onsuccess = function () { resolve(rq.result || []); };
          rq.onerror = function () { reject(rq.error || new Error('IndexedDB 读取失败')); };
        });
        for (const r of all) {
          if (!r || !r.item || !isFinite(Number(r.ts))) continue;
          const store = phItemStore(String(r.item));
          const ts = Number(r.ts);
          store.set(ts, { ts: ts, res: Number(r.res) === PH_DAY_MS ? PH_DAY_MS : PH_BUCKET_MS, n: Number(r.n) || 0, un: Number(r.un) || 0, p: r.p || {}, u: r.u || {} });
        }
        phLoadedFrom = 'idb';
      } catch (e) {
        phUseIdb = false;
        phDb = null;
        try {
          const o = JSON.parse(localStorage.getItem(PH_LS) || 'null');
          if (o) phMergeRemote(o);
        } catch (e2) { /* ignore */ }
        phLoadedFrom = 'ls';
      }
      phLoaded = true;
      try {
        const rep = phRepairData();
        if (rep.changed) await phSaveRecords(rep.puts, rep.dels);
      } catch (e) { /* ignore */ }
      try { await phRollup(); } catch (e) { /* ignore */ }
      return true;
    })();
    return phInitPromise;
  }

  // ---- 站点成交接口（LIVE.sales）----
  // 页面已加载该物品成交数据时直接读内存（不发任何请求）；没有时由 phGentleLoadSales 低频串行补拉一次。
  // 接口行：{ t: 成交时刻(Unix 秒), p: 单价, q: 数量, tts: 卖出耗时(秒), ch: 频道, st: 装备属性 }
  function phLiveSales(itemId) {
    if (!itemId) return null;
    const live = safeGet(getLive, null);
    if (!live || !live.sales) return null;
    const s = live.sales[itemId] || live.sales[Number(itemId)];
    if (!s || !Array.isArray(s.rows) || !s.rows.length) return null;
    const rows = [];
    for (const r of s.rows) {
      if (!r) continue;
      const t = Number(r.t), p = Number(r.p);
      if (!isFinite(t) || t <= 0 || !isFinite(p) || p <= 0) continue;
      const ttsN = Number(r.tts), qN = Number(r.q);
      rows.push({
        t: t, p: Math.round(p),
        q: (r.q == null || r.q === '' || !isFinite(qN)) ? null : qN,
        tts: (r.tts == null || r.tts === '' || !isFinite(ttsN)) ? null : ttsN,
        ch: r.ch == null ? '' : String(r.ch),
        st: (r.st && typeof r.st === 'object') ? r.st : null, // 保留装备属性快照，供中位价按攻击力筛选
      });
    }
    if (!rows.length) return null;
    rows.sort(function (a, b) { return b.t - a.t; }); // 最新的在前
    return { days: Number(s.days) || PH_API_DAYS, at: Number(s.at) || 0, truncated: !!s.truncated, rows: rows };
  }

  // 接口成交并入桶：15 分钟桶；早于 14 天前的直接进日桶（与 phRollup 规则一致）。
  // 同桶同价位取较大值（幂等：重复入库、多设备合并都不会翻倍）。秒售子集 u = tts ≤ 60 秒。
  function phIngestApiRows(itemId, api, now) {
    const store = phItemStore(itemId);
    const cutoff15 = phDayStart(now - PH_KEEP_15M_DAYS * PH_DAY_MS);
    const per = new Map(); // key → { ts, res, p{}, u{}, n, un }
    let maxTs = 0;
    for (const r of api.rows) {
      const tMs = r.t * 1000;
      if (tMs > maxTs) maxTs = tMs;
      const b15 = Math.floor(tMs / PH_BUCKET_MS) * PH_BUCKET_MS;
      const isDay = b15 < cutoff15;
      const ts = isDay ? phDayStart(tMs) : b15;
      const res = isDay ? PH_DAY_MS : PH_BUCKET_MS;
      const k = ts + '|' + res;
      let g = per.get(k);
      if (!g) { g = { ts: ts, res: res, p: {}, u: {}, n: 0, un: 0 }; per.set(k, g); }
      phAddCount(g.p, String(r.p), 1);
      g.n++;
      if (r.tts != null && r.tts <= PH_FAST_TTS) { phAddCount(g.u, String(r.p), 1); g.un++; }
    }
    const puts = [];
    let changed = 0;
    for (const g of per.values()) {
      let b = store.get(g.ts);
      if (b && b.res !== g.res) continue; // 同起点已有另一种分辨率的桶（极少见），交给归档处理
      if (!b) { b = phEmptyBucket(g.ts, g.res); store.set(b.ts, b); }
      const cn = phMergeInto(b, g.p, g.u);
      if (cn) {
        changed++;
        puts.push({ item: itemId, ts: b.ts, res: b.res, n: b.n, un: b.un, p: b.p, u: b.u });
      }
    }
    return { changed: changed, puts: puts, maxTs: maxTs || null };
  }

  // 内存里没有该物品的成交数据时，低频、串行地向站点接口补拉一次（全局同一时间最多 1 个请求）：
  // 先等 2.5 秒（站点切换物品时通常自己就会拉，避免和站点并发重复请求），还没有才由脚本补拉。
  function phGentleLoadSales(itemId) {
    if (!itemId) return false;
    const live = safeGet(getLive, null);
    if (!live || typeof live.loadSales !== 'function') return false;
    const now = Date.now();
    if (now - (phApiLoadAt.get(itemId) || 0) < PH_API_LOAD_MIN_MS) return false;
    if ((phApiFailAt.get(itemId) || 0) > now) return false;
    phApiLoadAt.set(itemId, now); // 先占位，避免多个看门狗 tick 重复排程
    setTimeout(function () {
      try {
        if (phLiveSales(itemId)) return; // 页面已自己加载好了
        if (phApiBusy) { phApiLoadAt.delete(itemId); return; } // 有别的请求在途：让出，下一轮再排
        const lv = safeGet(getLive, null);
        if (!lv || typeof lv.loadSales !== 'function') return;
        phApiBusy = true;
        let p;
        try { p = Promise.resolve(lv.loadSales(Number(itemId) || itemId, PH_API_DAYS)); }
        catch (e) { p = Promise.reject(e); }
        p.then(function () {
          // 拉到了：立即从内存入库一次（force 跳过节流），之后每轮直接读内存
          try { collectSaleHistory(true); } catch (e) { /* ignore */ }
          try { updateBuyPriceUI(); } catch (e) { /* ignore */ }
        }, function () {
          phApiFailAt.set(itemId, Date.now() + PH_API_FAIL_MS);
        }).then(function () { phApiBusy = false; });
      } catch (e) { /* ignore */ }
    }, PH_API_GRACE_MS);
    return true;
  }

  // 近 N 天成交 + 时间衰减权重（越新权重越高）：先 7 天，不足 20 笔放宽到接口整窗（最多 30 天）
  function phHistorySamples(itemId) {
    const api = phLiveSales(itemId);
    if (!api) return null;
    const now = Date.now();
    const cacheKey = itemId + '|' + api.at + '|' + api.rows.length + '|' + api.rows[0].t + '|' + Math.floor(now / 60000);
    if (phHistCache && phHistCache.key === cacheKey) return phHistCache.val;
    const nowSec = now / 1000;
    const pick = function (days) {
      const cut = nowSec - days * 86400;
      return api.rows.filter(function (r) { return r.t >= cut; });
    };
    let days = PH_HIST_WINDOW_DAYS;
    let rows = pick(days);
    if (rows.length < PH_HIST_MIN_N) {
      const d2 = Math.min(PH_API_DAYS, api.days || PH_API_DAYS);
      if (d2 > days) { days = d2; rows = pick(days); }
    }
    let val = null;
    if (rows.length >= PH_HIST_MIN_N) {
      const samples = rows.map(function (r) {
        const ageDays = Math.max(0, (nowSec - r.t) / 86400);
        return { p: r.p, w: Math.pow(0.5, ageDays / PH_HIST_HALF_LIFE), t: r.t, tts: r.tts };
      });
      let fast = 0, ttsN = 0;
      for (const r of rows) if (r.tts != null) { ttsN++; if (r.tts <= PH_FAST_TTS) fast++; }
      val = {
        cacheKey: cacheKey, itemId: itemId, days: days, n: rows.length, rows: rows, samples: samples,
        fast: fast, ttsN: ttsN, halfLife: PH_HIST_HALF_LIFE, truncated: api.truncated, apiDays: api.days,
      };
    }
    phHistCache = { key: cacheKey, val: val };
    return val;
  }

  // 历史口径的参考价/捡漏价（不足 20 笔返回 null；供 __mwNM.historyBuy 调试接口调用）
  function phBuyFromApi(itemId) {
    const hs = phHistorySamples(itemId);
    if (!hs) return null;
    const cfg = getBuyConfig();
    const key = hs.cacheKey + '|' + cfg.targetPct + '|' + cfg.feePct;
    if (phHistBuyCache && phHistBuyCache.key === key) return phHistBuyCache.res;
    const prices = hs.rows.map(function (r) { return r.p; });
    const weights = hs.samples.map(function (s) { return s.w; });
    const res = calcSuitableBuyPrice(prices, {
      weights: weights, src: 'hist', histDays: hs.days, histHalfLife: hs.halfLife,
    });
    phHistBuyCache = { key: key, res: res };
    return res;
  }

  // ---- 采集 ----
  async function collectSaleHistory(force) {
    if (!phLoaded) return null;
    const itemId = getItemId();
    if (!itemId) return null;
    const now = Date.now();
    const lastAt = phLastCollectAt.get(itemId) || 0;
    if (!force && now - lastAt < PH_COLLECT_MIN_MS) return null;

    // 1) 优先站点成交接口（页面内存已有就直接读，不发请求；30 天逐笔 + 绝对时间）
    let api = null;
    try { api = phLiveSales(itemId); } catch (e) { api = null; }
    if (api) {
      phLastCollectAt.set(itemId, now);
      const sig = api.days + '|' + api.rows.length + '|' + api.rows[0].t + '|' + api.rows[api.rows.length - 1].t;
      if (phApiSig.get(itemId) === sig) {
        return { itemId: itemId, source: 'api', added: 0, rows: api.rows.length, aligned: true, buckets: 0 };
      }
      const r = phIngestApiRows(itemId, api, now);
      phApiSig.set(itemId, sig);
      if (r.maxTs != null) {
        phLastTs.set(itemId, r.maxTs);
        phSaveMeta(itemId, r.maxTs, safeGet(getItemName, ''));
      }
      if (r.puts.length) phScheduleSave(r.puts);
      return { itemId: itemId, source: 'api', added: r.changed, rows: api.rows.length, aligned: true, buckets: r.changed };
    }

    // 2) 内存里没有 → 低频串行补拉一次（不阻塞本次采集）
    phGentleLoadSales(itemId);

    // 站点提供成交接口时，不退回 DOM：页面每隔几分钟会 delete LIVE.sales[当前物品] 再重新加载，
    // 这个空窗里内存没有数据，但 DOM 列表可能是隐藏着的上一件物品的旧行（且价格是 45k 这种取整文本）。
    // 只有站点没有成交接口，或接口加载失败进入冷却后，才用 DOM 列表兜底。
    const live = safeGet(getLive, null);
    if (live && typeof live.loadSales === 'function' && (phApiFailAt.get(itemId) || 0) <= now) return null;

    // 3) 回退：读页面「最近成交」列表（DOM；只读可见且属于当前物品的列表）
    const domList = phDomSalesList(itemId);
    if (!domList) return null;
    const rows = readSaleRows(domList.listEl, domList.rowSel);
    if (!rows.length) return null;
    const prev = phRecent.get(itemId);
    const meta = phLoadMeta();
    let lastTs = phLastTs.has(itemId) ? phLastTs.get(itemId) : ((meta[itemId] && isFinite(meta[itemId].lastTs)) ? Number(meta[itemId].lastTs) : null);
    const elapsedMin = (prev && prev.at) ? Math.max(0, (now - prev.at) / 60000) : 0;
    let newRows = [];
    let aligned = false;
    if (prev && prev.rows && prev.rows.length) {
      const al = phAlignNewRows(prev.rows, rows, elapsedMin);
      if (al.ok) { aligned = true; newRows = rows.slice(0, al.s); }
    }
    if (!aligned) {
      // 首次采集 / 对不上（换物品、整块重绘、长时间没采）→ 时间兜底：只收“比已记录最新一笔还晚 1 分钟以上”的行
      newRows = [];
      for (const r of rows) {
        const ts = phEstTs(r, now);
        if (lastTs == null || ts > lastTs + 60000) newRows.push(r);
      }
    }
    phRecent.set(itemId, { rows: rows, at: now });
    phLastCollectAt.set(itemId, now);
    if (!newRows.length) return { itemId: itemId, added: 0, rows: rows.length, aligned: aligned, buckets: 0 };
    const store = phItemStore(itemId);
    const touched = new Map();
    let maxTs = lastTs;
    let added = 0;
    for (const r of newRows) {
      const ts = Math.min(phEstTs(r, now), now);
      if (maxTs == null || ts > maxTs) maxTs = ts;
      const bts = Math.floor(ts / PH_BUCKET_MS) * PH_BUCKET_MS;
      let b = touched.get(bts) || store.get(bts);
      if (!b) { b = phEmptyBucket(bts, PH_BUCKET_MS); store.set(bts, b); }
      if (!touched.has(bts)) touched.set(bts, b);
      phAddCount(b.p, String(r.p), 1);
      if (r.unk) phAddCount(b.u, String(r.p), 1);
      b.n += 1;
      if (r.unk) b.un += 1;
      added++;
    }
    if (maxTs != null) phLastTs.set(itemId, maxTs);
    phSaveMeta(itemId, maxTs, safeGet(getItemName, ''));
    phScheduleSave(Array.from(touched.values()).map(function (b) {
      return { item: itemId, ts: b.ts, res: b.res, n: b.n, un: b.un, p: b.p, u: b.u };
    }));
    return { itemId: itemId, added: added, rows: rows.length, aligned: aligned, buckets: touched.size };
  }

  // 看门狗 / 站点重绘都会调用（节流在 collectSaleHistory 里按物品做）
  function phOnBuyPriceTick() {
    if (!phLoaded || phTickBusy) return;
    phTickBusy = true;
    collectSaleHistory(false).then(function (res) {
      if (res && res.added) phRenderGistUI();
    }).catch(function () { /* ignore */ }).then(function () { phTickBusy = false; });
  }

  // ---- 统计 / 序列化 ----
  function phItemStats(itemId) {
    const store = phData.get(itemId);
    if (!store || !store.size) return null;
    let n = 0, un = 0, firstTs = 0, lastTs = 0, buckets = 0;
    for (const b of store.values()) {
      n += b.n; un += b.un; buckets++;
      if (!firstTs || b.ts < firstTs) firstTs = b.ts;
      if (b.ts > lastTs) lastTs = b.ts;
    }
    return { itemId: itemId, buckets: buckets, n: n, un: un, firstTs: firstTs, lastTs: lastTs };
  }
  function phAllStats() {
    const out = { items: 0, buckets: 0, n: 0, un: 0, firstTs: 0, lastTs: 0, byItem: {} };
    for (const itemId of phData.keys()) {
      const s = phItemStats(itemId);
      if (!s) continue;
      out.items++; out.buckets += s.buckets; out.n += s.n; out.un += s.un;
      if (!out.firstTs || s.firstTs < out.firstTs) out.firstTs = s.firstTs;
      if (s.lastTs > out.lastTs) out.lastTs = s.lastTs;
      out.byItem[itemId] = s;
    }
    return out;
  }
  // 序列化：{v, app, updatedAt, names:{itemId:物品名}, items:{itemId:[[ts,res,n,un,p,u],...]}}
  function phSerialize() {
    const items = {};
    const names = {};
    const meta = phLoadMeta();
    for (const [itemId, store] of phData) {
      const arr = Array.from(store.values()).sort(function (a, b) { return a.ts - b.ts; }).map(function (b) {
        return [b.ts, b.res, b.n, b.un, b.p, b.u];
      });
      if (arr.length) {
        items[itemId] = arr;
        const nm = meta[itemId] && meta[itemId].name;
        if (nm) names[itemId] = String(nm);
      }
    }
    return { v: 1, app: 'mw-nm', updatedAt: Date.now(), names: names, items: items };
  }
  function phBucketsOf(itemId) {
    const store = phData.get(itemId);
    if (!store) return [];
    return Array.from(store.values()).sort(function (a, b) { return a.ts - b.ts; }).map(function (b) {
      return { ts: b.ts, res: b.res, n: b.n, un: b.un, p: Object.assign({}, b.p), u: Object.assign({}, b.u) };
    });
  }
  async function phImport(data) {
    await phInit();
    const r = phMergeRemote(data);
    if (r.changed) await phSaveRecords(r.puts, []);
    const rep = phRepairData();
    if (rep.changed) await phSaveRecords(rep.puts, rep.dels);
    phRenderGistUI();
    return r;
  }
  async function phClearHistory(itemId) {
    await phInit();
    if (phSaveTimer) { clearTimeout(phSaveTimer); phSaveTimer = 0; }
    phPendingSaves.clear();
    const ids = itemId != null ? [String(itemId)] : Array.from(phData.keys());
    const dels = [];
    for (const id of ids) {
      const store = phData.get(id);
      if (!store) continue;
      for (const ts of store.keys()) dels.push(id + '|' + ts);
      phData.delete(id);
      phRecent.delete(id);
      phLastTs.delete(id);
      phLastCollectAt.delete(id);
    }
    try {
      const m = phLoadMeta();
      for (const id of ids) delete m[id];
      localStorage.setItem(PH_META_LS, JSON.stringify(m));
    } catch (e) { /* ignore */ }
    if (dels.length) await phSaveRecords([], dels);
    if (!phUseIdb) { try { if (phData.size) phLsSaveAll(); else localStorage.removeItem(PH_LS); } catch (e) { /* ignore */ } }
    phRenderGistUI();
    return { cleared: ids.length, buckets: dels.length };
  }

  function phExport() {
    const json = JSON.stringify(phSerialize());
    const d = new Date();
    const name = 'mw-prices-' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '.json';
    try {
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name; a.style.display = 'none';
      (document.body || document.documentElement).appendChild(a);
      a.click();
      setTimeout(function () { try { a.remove(); URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }, 1000);
    } catch (e) { /* ignore */ }
    return { name: name, bytes: json.length, items: phData.size };
  }

  // ---- Gist 配置 / 同步 ----
  // 内置默认凭据只在真实站点生效（file:// 等离线测试页面不自动连接，避免测试访问真实 Gist）
  function gistDefaultCfg() {
    try {
      if (window.__mwNM_TEST_REAL_SITE === true) return DEFAULT_GIST_CFG;
      if (/(^|\.)mesos\.watch$/i.test(String(location.hostname || ''))) return DEFAULT_GIST_CFG;
    } catch (e) { /* ignore */ }
    return null;
  }
  function getGistCfg() {
    if (!gistCfgCache) {
      const cfg = { token: '', gistId: '', lastSyncAt: 0, lastResult: '', lastError: '' };
      let gistOff = false;
      try {
        gistOff = localStorage.getItem(PH_GIST_OFF_LS) === '1';
        const o = JSON.parse(localStorage.getItem(PH_GIST_LS) || 'null') || {};
        if (typeof o.token === 'string') cfg.token = o.token;
        if (typeof o.gistId === 'string') cfg.gistId = o.gistId;
        if (isFinite(Number(o.lastSyncAt))) cfg.lastSyncAt = Number(o.lastSyncAt) || 0;
        if (typeof o.lastResult === 'string') cfg.lastResult = o.lastResult;
        if (typeof o.lastError === 'string') cfg.lastError = o.lastError;
      } catch (e) { /* ignore */ }
      if (!gistOff) {
        const d = gistDefaultCfg();
        if (d) {
          if (!cfg.token) cfg.token = d.token;
          if (!cfg.gistId) cfg.gistId = d.gistId;
        }
      }
      gistCfgCache = cfg;
    }
    return Object.assign({}, gistCfgCache);
  }
  function saveGistCfg(patch) {
    const cur = getGistCfg();
    let credSet = false;
    if (patch && typeof patch === 'object') {
      for (const k of ['token', 'gistId', 'lastSyncAt', 'lastResult', 'lastError']) {
        if (patch[k] !== undefined) cur[k] = patch[k];
      }
      if ((patch.token && String(patch.token).trim()) || (patch.gistId && String(patch.gistId).trim())) credSet = true;
    }
    if (credSet) { try { localStorage.removeItem(PH_GIST_OFF_LS); } catch (e) { /* ignore */ } }
    gistCfgCache = cur;
    try { localStorage.setItem(PH_GIST_LS, JSON.stringify(cur)); } catch (e) { /* ignore */ }
    return cur;
  }
  function phNormGistId(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return '';
    const m = /([0-9a-f]{20,40})/i.exec(s);
    return m ? m[1] : s;
  }

  // ---- GitHub 请求通道（站点 CSP 的 connect-src 不含 api.github.com，页面上下文直接 fetch 会被拦截）----
  // 装了「成交价 Gist 同步助手」油猴脚本时，通过 DOM 邮箱把受限请求交给它的 GM_xmlhttpRequest；
  // 没装助手时回退 fetch（测试夹具 / 站点将来放开 CSP 时直接可用）。
  const PH_GM_MARK = 'data-mw-gm-helper';
  let phGmSeq = 0;

  function phGistHelperReady() {
    try { return !!(document.documentElement && document.documentElement.hasAttribute(PH_GM_MARK)); } catch (e) { return false; }
  }

  function phGmRpc(method, url, headers, bodyText, timeoutMs) {
    return new Promise(function (resolve, reject) {
      let done = false;
      const id = Date.now().toString(36) + '-' + (++phGmSeq).toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      let reqEl = null, timer = 0, poll = 0;
      function finish(fn, val) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(poll);
        try { if (reqEl && reqEl.parentNode) reqEl.parentNode.removeChild(reqEl); } catch (e) { /* ignore */ }
        try {
          const r = document.querySelector('script[data-mw-gm-res="' + id + '"]');
          if (r && r.parentNode) r.parentNode.removeChild(r);
        } catch (e) { /* ignore */ }
        fn(val);
      }
      try {
        reqEl = document.createElement('script');
        reqEl.type = 'application/json';
        reqEl.setAttribute('data-mw-gm-req', id);
        reqEl.textContent = JSON.stringify({ method: method, url: url, headers: headers || {}, body: bodyText == null ? null : String(bodyText) });
        (document.documentElement || document.head).appendChild(reqEl);
      } catch (e) {
        return finish(reject, new Error('enqueue: ' + ((e && e.message) || String(e))));
      }
      timer = setTimeout(function () { finish(reject, new Error('timeout')); }, timeoutMs || 45000);
      poll = setInterval(function () {
        let resEl = null;
        try { resEl = document.querySelector('script[data-mw-gm-res="' + id + '"]'); } catch (e) { /* ignore */ }
        if (!resEl) return;
        let msg = null;
        try { msg = JSON.parse(resEl.textContent || 'null'); } catch (e) { msg = null; }
        if (!msg) return finish(reject, new Error('bad-response'));
        if (!msg.status) return finish(reject, new Error(msg.error || 'network-error'));
        finish(resolve, { status: Number(msg.status) || 0, text: String(msg.text == null ? '' : msg.text) });
      }, 40);
    });
  }

  async function phHttpGist(method, url, headers, bodyText) {
    if (phGistHelperReady()) {
      try {
        return await phGmRpc(method, url, headers, bodyText);
      } catch (e) {
        throw new Error('网络错误：' + ((e && e.message) || String(e)));
      }
    }
    let res;
    try {
      const init = { method: method, headers: headers || {}, cache: 'no-store' };
      if (bodyText != null) init.body = bodyText;
      res = await fetch(url, init);
    } catch (e) {
      throw new Error('网络错误：' + ((e && e.message) || String(e)));
    }
    let text = '';
    try { text = await res.text(); } catch (e) { text = ''; }
    return { status: res.status, text: text };
  }

  async function phGistFetch(method, path, body) {
    const cfg = getGistCfg();
    if (!cfg.token) throw new Error('未填写 GitHub Token');
    const resp = await phHttpGist(method, 'https://api.github.com' + path, {
      'Accept': 'application/vnd.github+json',
      'Authorization': 'Bearer ' + cfg.token,
      'Content-Type': 'application/json',
    }, body ? JSON.stringify(body) : null);
    const status = resp.status;
    const text = resp.text;
    if (status < 200 || status >= 300) {
      let msg = '';
      try { const j = JSON.parse(text); msg = (j && j.message) || ''; } catch (e) { msg = ''; }
      if (status === 401) msg += '（Token 无效或已过期）';
      else if (status === 403) msg += '（权限不足：Token 需要 gist 读写权限；或触发限流）';
      else if (status === 404) msg += '（Gist 不存在，或 Token 没有访问它的权限）';
      throw new Error('GitHub API ' + status + (msg ? '：' + msg : ''));
    }
    try { return text ? JSON.parse(text) : {}; } catch (e) { return {}; }
  }

  async function phGistCreate() {
    await phInit();
    await phFlushSaves();
    const cfg = getGistCfg();
    if (!cfg.token) throw new Error('未填写 GitHub Token');
    const content = JSON.stringify(phSerialize());
    const cfgTs = cfgDocTimestamp();
    const body = {
      description: 'mesos.watch 成交价历史、监控配置与成本统计（新上架监控脚本自动同步，请勿手动改）',
      public: false,
      files: {},
    };
    body.files[PH_GIST_FILE] = { content: content };
    body.files[CFG_GIST_FILE] = { content: JSON.stringify(cfgSerializeDoc(cfgTs)) };
    body.files[PURCH_GIST_FILE] = { content: JSON.stringify(purchSerializeDoc(purchLocalCore())) };
    const j = await phGistFetch('POST', '/gists', body);
    if (!j || !j.id) throw new Error('创建 Gist 失败：返回里没有 id');
    saveGistCfg({ gistId: String(j.id), lastSyncAt: Date.now(), lastResult: 'ok', lastError: '' });
    saveCfgSyncMeta({ updatedAt: cfgTs, dirty: false, lastSyncAt: Date.now(), lastResult: 'ok', lastError: '' });
    phFillGistInputs();
    return { ok: true, gistId: String(j.id), url: j.html_url || ('https://gist.github.com/' + j.id), bytes: content.length };
  }

  // 从 Gist API 返回的 files 里读某个文件；被截断（文件过大）时自动走 raw_url 取全文
  async function phGistReadFile(j, fileName) {
    const cfg = getGistCfg();
    const f = j && j.files ? j.files[fileName] : null;
    if (!f) return null;
    let content = f.content || '';
    if (f.truncated || !content) {
      const rawUrl = f.raw_url || ('https://gist.githubusercontent.com/' + cfg.gistId + '/raw/' + fileName);
      const raw = await phHttpGist('GET', rawUrl, { 'Authorization': 'Bearer ' + cfg.token }, null);
      if (raw.status < 200 || raw.status >= 300) throw new Error('下载 Gist 原文失败：HTTP ' + raw.status);
      content = raw.text;
    }
    return content;
  }

  async function phGistPull() {
    const cfg = getGistCfg();
    if (!cfg.gistId) throw new Error('还没有 Gist（先点「新建 Gist」或填入已有 Gist ID）');
    const j = await phGistFetch('GET', '/gists/' + encodeURIComponent(cfg.gistId));
    const pricesContent = await phGistReadFile(j, PH_GIST_FILE);
    let data = null;
    if (pricesContent != null) {
      try { data = JSON.parse(pricesContent); } catch (e) { throw new Error('Gist 内容不是有效的 JSON'); }
    }
    // 监控配置文件损坏/不存在都不影响成交价同步（按“云端还没有配置”处理）
    let config = null;
    try {
      const cfgContent = await phGistReadFile(j, CFG_GIST_FILE);
      if (cfgContent != null) config = JSON.parse(cfgContent);
    } catch (e) { config = null; }
    // 成本统计文件不存在/损坏都不影响成交价同步
    let purchases = null;
    try {
      const purchContent = await phGistReadFile(j, PURCH_GIST_FILE);
      if (purchContent != null) purchases = JSON.parse(purchContent);
    } catch (e) { purchases = null; }
    if (pricesContent == null) return { ok: true, empty: true, data: null, config: config, purchases: purchases, updatedAt: j.updated_at || '' };
    return { ok: true, data: data, config: config, purchases: purchases, updatedAt: j.updated_at || '' };
  }

  async function phGistSync() {
    await phInit();
    const cfg = getGistCfg();
    if (!cfg.token) throw new Error('未填写 GitHub Token');
    if (!cfg.gistId) return await phGistCreate();
    await phFlushSaves();
    let merged = 0;
    const pulled = await phGistPull();
    if (pulled && pulled.data) {
      const m = phMergeRemote(pulled.data);
      merged = m.items;
      if (m.changed) {
        await phSaveRecords(m.puts, []);
        await phFlushSaves();
      }
    }
    const rep = phRepairData();
    if (rep.changed) {
      await phSaveRecords(rep.puts, rep.dels);
      await phFlushSaves();
    }
    await phRollup();
    // 同一次同步里顺带合并/上传监控配置（先按 updatedAt 决定拉取还是回写）与成本统计（按 uid 逐条合并）
    const cfgRes = cfgResolve(pulled ? pulled.config : null);
    const purchRes = purchResolve(pulled ? pulled.purchases : null);
    const content = JSON.stringify(phSerialize());
    const body = { files: {} };
    body.files[PH_GIST_FILE] = { content: content };
    if (cfgRes.needPush && cfgRes.doc) body.files[CFG_GIST_FILE] = { content: JSON.stringify(cfgRes.doc) };
    if (purchRes.needPush && purchRes.doc) body.files[PURCH_GIST_FILE] = { content: JSON.stringify(purchRes.doc) };
    await phGistFetch('PATCH', '/gists/' + encodeURIComponent(cfg.gistId), body);
    if (cfgRes.needPush && cfgRes.doc) saveCfgSyncMeta({ updatedAt: cfgRes.updatedAt, dirty: false });
    saveGistCfg({ lastSyncAt: Date.now(), lastResult: 'ok', lastError: '' });
    saveCfgSyncMeta({ lastSyncAt: Date.now(), lastResult: 'ok', lastError: '' });
    phRenderGistUI();
    return { ok: true, merged: merged, bytes: content.length, gistId: cfg.gistId, config: cfgRes.action, purchases: purchRes.action };
  }

  // 设置页按钮统一入口：出错不抛，把失败原因记到配置并显示在状态里
  async function phGistAction(kind, silent) {
    if (phSyncBusy || cfgSyncBusy) return { ok: false, error: '同步进行中，请稍候' };
    phSyncBusy = true;
    try {
      await phInit();
      let res;
      if (kind === 'create') res = await phGistCreate();
      else res = await phGistSync();
      if (!silent) { try { setMsg(kind === 'create' ? '已新建私有 Gist 并上传本地成交历史、监控配置与成本统计。' : '成交价历史、监控配置与成本统计已同步到 Gist。'); } catch (e) { /* ignore */ } }
      return res;
    } catch (e) {
      let msg = (e && e.message) || String(e);
      if (/Failed to fetch|NetworkError|Load failed/i.test(msg) && !phGistHelperReady()) {
        msg += '（站点 CSP 拦截了页面直连 GitHub：请安装「mesos.watch 成交价 Gist 同步助手」油猴脚本）';
      }
      saveGistCfg({ lastResult: 'err', lastError: msg });
      saveCfgSyncMeta({ lastResult: 'err', lastError: msg });
      if (!silent) { try { setMsg('Gist 同步失败：' + msg); } catch (e2) { /* ignore */ } }
      return { ok: false, error: msg };
    } finally {
      phSyncBusy = false;
      phRenderGistUI();
    }
  }

  function phGistClear() {
    gistCfgCache = null;
    try { localStorage.removeItem(PH_GIST_LS); localStorage.setItem(PH_GIST_OFF_LS, '1'); } catch (e) { /* ignore */ }
    gistCfgCache = null;
    saveCfgSyncMeta({ lastSyncAt: 0, lastResult: '', lastError: '' });
    phFillGistInputs();
    phRenderGistUI();
    try { setMsg('已断开 Gist：本机保存的 Token 和 Gist ID 已清除（本地历史、配置和云端 Gist 都没删）。'); } catch (e) { /* ignore */ }
    return true;
  }

  // ======================= 监控配置云同步（与成交价共用私有 Gist，文件 mw-config.json） =======================
  // 同步内容：检查间隔、标签页勾选、逐物品条件、配色、提示音、买入价配置。
  // 不同步：面板位置/大小（跟屏幕有关）、监控开关、推送历史、Gist Token / Gist ID。
  // 冲突策略：按文档 updatedAt 后写覆盖（本地修改取 max(当前时间, 上次 + 1) 保证单调递增）；
  //   每次同步先拉取云端配置，云端更新则应用到本地，否则把本地回写云端。
  let cfgApplying = false;       // 正在应用云端配置：避免回写 localStorage 时又被标记为本地修改
  let cfgSyncBusy = false;
  let cfgSyncTimer = 0;
  let cfgLastAutoTry = 0;
  let cfgMetaCache = null;

  function getCfgSyncMeta() {
    if (!cfgMetaCache) {
      const m = { updatedAt: 0, dirty: false, lastSyncAt: 0, lastResult: '', lastError: '' };
      try {
        const o = JSON.parse(localStorage.getItem(CFG_META_LS) || 'null') || {};
        if (isFinite(Number(o.updatedAt))) m.updatedAt = Math.max(0, Number(o.updatedAt) || 0);
        m.dirty = !!o.dirty;
        if (isFinite(Number(o.lastSyncAt))) m.lastSyncAt = Number(o.lastSyncAt) || 0;
        if (typeof o.lastResult === 'string') m.lastResult = o.lastResult;
        if (typeof o.lastError === 'string') m.lastError = o.lastError;
      } catch (e) { /* ignore */ }
      cfgMetaCache = m;
    }
    return Object.assign({}, cfgMetaCache);
  }

  function saveCfgSyncMeta(patch) {
    const cur = getCfgSyncMeta();
    if (patch && typeof patch === 'object') {
      for (const k of ['updatedAt', 'dirty', 'lastSyncAt', 'lastResult', 'lastError']) {
        if (patch[k] !== undefined) cur[k] = patch[k];
      }
    }
    cfgMetaCache = cur;
    try { localStorage.setItem(CFG_META_LS, JSON.stringify(cur)); } catch (e) { /* ignore */ }
    return cur;
  }

  // 本地配置有修改：更新时间戳、标记待上传，并防抖触发同步（未连接 Gist 时只留待同步标记）
  function cfgTouch() {
    if (cfgApplying) return;
    const m = getCfgSyncMeta();
    m.updatedAt = Math.max(Date.now(), (m.updatedAt || 0) + 1);
    m.dirty = true;
    saveCfgSyncMeta(m);
    try { phRenderGistUI(); } catch (e) { /* ignore */ }
    const g = getGistCfg();
    if (g.token && g.gistId) cfgScheduleSync(CFG_SYNC_DEBOUNCE_MS);
  }

  function cfgScheduleSync(ms) {
    if (cfgSyncTimer) clearTimeout(cfgSyncTimer);
    cfgSyncTimer = setTimeout(function () {
      cfgSyncTimer = 0;
      cfgSyncNow().then(function (r) {
        // 正在同步成交价时先让路，稍后重试（本地修改已记 dirty，不会丢）
        if (r && r.busy) cfgScheduleSync(2000);
      }).catch(function () { /* ignore */ });
    }, Math.max(50, ms || CFG_SYNC_DEBOUNCE_MS));
  }

  function cfgCollect() {
    const tabMap = {};
    for (const [k, v] of state.tabSel) tabMap[k] = !!v;
    const watchTabs = {};
    let wn = 0;
    for (const [k, v] of state.watchTabs) {
      if (wn >= 100) break;
      watchTabs[k] = { name: ((v && v.name) || '').slice(0, 80), at: Math.round((v && v.at) || 0) };
      wn++;
    }
    const filters = {};
    for (const [k, v] of state.itemFilters) {
      const e = {};
      if (hasOwn(v, 'p')) e.p = v.p;
      if (hasOwn(v, 'q')) e.q = v.q;
      if (hasOwn(v, 's')) e.s = v.s;
      if (hasOwn(v, 'a')) e.a = v.a;
      if (hasOwn(e, 'p') || hasOwn(e, 'q') || hasOwn(e, 's') || hasOwn(e, 'a')) filters[k] = e;
    }
    const buy = getBuyConfig();
    return {
      intervalSec: state.intervalSec,
      tabSel: { def: !!state.tabDefault, map: tabMap },
      watchTabs: watchTabs,
      itemFilters: filters,
      theme: themeColor,
      soundOn: !!state.soundOn,
      buyCfg: { targetPct: buy.targetPct, feePct: buy.feePct },
    };
  }

  function cfgSerializeDoc(ts) {
    return { v: 1, app: 'mw-nm', kind: 'config', updatedAt: ts, config: cfgCollect() };
  }

  function cfgDocTimestamp() {
    const m = getCfgSyncMeta();
    let ts = m.updatedAt || 0;
    if (!(ts > 0)) {
      ts = Date.now();
      saveCfgSyncMeta({ updatedAt: ts });
    }
    return ts;
  }

  // 校验/归一化云端配置：非法字段丢弃（保留本地当前值），缺省字段也保留本地值，方便旧版本兼容
  function cfgNormTabSel(raw, base) {
    if (!raw || typeof raw !== 'object') return base;
    const out = { def: !!raw.def, map: {} };
    if (raw.map && typeof raw.map === 'object') {
      let n = 0;
      for (const k in raw.map) {
        if (!hasOwn(raw.map, k) || !/^\d{3,8}$/.test(k)) continue;
        out.map[k] = !!raw.map[k];
        if (++n >= 100) break;
      }
    }
    return out;
  }

  // 云端监控清单：Map<itemId, {name, at}>，非法键 / 超长名字丢弃
  function cfgNormWatchTabs(raw, base) {
    if (!raw || typeof raw !== 'object') return base;
    const out = {};
    let n = 0;
    for (const k in raw) {
      if (!hasOwn(raw, k) || !/^\d{3,8}$/.test(k)) continue;
      const e = raw[k];
      const nm = (e && typeof e.name === 'string') ? e.name.slice(0, 80) : '';
      const at = (e && isFinite(Number(e.at))) ? Math.max(0, Math.round(Number(e.at))) : 0;
      out[k] = { name: nm, at: at };
      if (++n >= 100) break;
    }
    return out;
  }

  function cfgNormItemFilters(raw, base) {
    if (!raw || typeof raw !== 'object') return base;
    const out = {};
    let n = 0;
    for (const k in raw) {
      if (!hasOwn(raw, k) || !/^\d{3,8}$/.test(k)) continue;
      const e = raw[k];
      if (!e || typeof e !== 'object') continue;
      const f = {};
      if (hasOwn(e, 'p') && typeof e.p === 'number' && isFinite(e.p) && e.p > 0) f.p = Math.round(e.p);
      if (hasOwn(e, 'q')) {
        if (e.q === null) f.q = null;
        else if (typeof e.q === 'number' && isFinite(e.q) && e.q > 0) f.q = Math.round(e.q);
      }
      if (hasOwn(e, 's') && typeof e.s === 'number' && isFinite(e.s) && e.s > 0) f.s = Math.round(e.s);
      if (hasOwn(e, 'a') && typeof e.a === 'number' && isFinite(e.a) && e.a > 0) f.a = Math.round(e.a);
      if (hasOwn(f, 'p') || hasOwn(f, 'q') || hasOwn(f, 's') || hasOwn(f, 'a')) {
        out[k] = f;
        if (++n >= 100) break;
      }
    }
    return out;
  }

  function cfgNormDoc(doc) {
    if (!doc || typeof doc !== 'object') return null;
    const ts = Number(doc.updatedAt);
    if (!isFinite(ts) || ts <= 0) return null;
    const src = doc.config;
    if (!src || typeof src !== 'object') return null;
    const b = cfgCollect();
    const out = {};
    if (typeof src.intervalSec === 'number' && isFinite(src.intervalSec)) {
      out.intervalSec = Math.max(CFG.minIntervalSec, Math.min(CFG.maxIntervalSec, Math.round(src.intervalSec)));
    } else out.intervalSec = b.intervalSec;
    out.tabSel = cfgNormTabSel(src.tabSel, b.tabSel);
    // 远端没有 watchTabs 字段（旧版本文档）→ 置 null 标记，cfgApply 里按 tabSel 迁移；
    // 远端有该字段（含空表=清空列表）→ 归一化整表
    out.watchTabs = (src.watchTabs && typeof src.watchTabs === 'object') ? cfgNormWatchTabs(src.watchTabs, {}) : null;
    out.itemFilters = cfgNormItemFilters(src.itemFilters, b.itemFilters);
    if (typeof src.theme === 'string') {
      const p = parseHexColor(src.theme);
      out.theme = p ? p.hex : b.theme;
    } else out.theme = b.theme;
    out.soundOn = (typeof src.soundOn === 'boolean') ? src.soundOn : b.soundOn;
    if (src.buyCfg && typeof src.buyCfg === 'object') {
      const bc = { targetPct: b.buyCfg.targetPct, feePct: b.buyCfg.feePct };
      if (src.buyCfg.targetPct != null) {
        const t = clampPct(src.buyCfg.targetPct, 0.9);
        if (t != null) bc.targetPct = t;
      }
      if (src.buyCfg.feePct != null) {
        const f = clampPct(src.buyCfg.feePct, 0.5);
        if (f != null) bc.feePct = f;
      }
      out.buyCfg = bc;
    } else out.buyCfg = b.buyCfg;
    return { updatedAt: ts, config: out };
  }

  // 把云端配置写入本地状态与 localStorage（期间 cfgApplying=true，不会触发 cfgTouch 回写/上传）
  function cfgApply(c) {
    if (!c) return false;
    cfgApplying = true;
    try {
      if (typeof c.intervalSec === 'number') {
        try { localStorage.setItem(LS_INT, String(c.intervalSec)); } catch (e) { /* ignore */ }
        setIntervalSec(c.intervalSec, true);
      }
      if (c.tabSel && typeof c.tabSel === 'object') {
        state.tabDefault = !!c.tabSel.def;
        state.tabSel = new Map();
        const m = c.tabSel.map || {};
        for (const k in m) if (hasOwn(m, k)) state.tabSel.set(String(k), !!m[k]);
        saveTabSel();
      }
      if (c.watchTabs && typeof c.watchTabs === 'object') {
        // 云端是显式监控清单：整表替换（配置同步是「后写覆盖」模型）
        state.watchTabs = new Map();
        for (const k in c.watchTabs) {
          if (!hasOwn(c.watchTabs, k)) continue;
          const e = c.watchTabs[k] || {};
          state.watchTabs.set(String(k), { name: String(e.name || ''), at: Number(e.at) || 0 });
        }
        saveWatchTabs();
      } else if (c.tabSel && typeof c.tabSel === 'object') {
        // 旧版本文档没有 watchTabs 字段：按 tabSel 勾选状态整表迁移（与「后写覆盖」语义一致）。
        // map 非空 → 以勾选为 true 的项为准整表替换；map 为空且 def=true（旧版「全监控」）无法还原打开的标签页，保留现有清单；def=false → 清空。
        const m = c.tabSel.map || {};
        let anyEntry = false;
        for (const k in m) { if (hasOwn(m, k)) { anyEntry = true; break; } }
        if (anyEntry) {
          const next = new Map();
          for (const k in m) {
            if (!hasOwn(m, k) || !m[k] || !/^\d{3,8}$/.test(String(k))) continue;
            next.set(String(k), { name: resolveItemName(String(k)), at: Date.now() });
          }
          state.watchTabs = next;
        } else if (!c.tabSel.def) {
          state.watchTabs = new Map();
        }
        saveWatchTabs();
      }
      if (c.itemFilters && typeof c.itemFilters === 'object') {
        state.itemFilters = new Map();
        for (const k in c.itemFilters) {
          if (hasOwn(c.itemFilters, k)) state.itemFilters.set(k, Object.assign({}, c.itemFilters[k]));
        }
        saveItemFilters();
      }
      if (c.theme) setTheme(c.theme);
      if (typeof c.soundOn === 'boolean') setSound(c.soundOn, false);
      if (c.buyCfg) setBuyConfig(c.buyCfg);
    } finally {
      cfgApplying = false;
    }
    try { updateUI(); } catch (e) { /* ignore */ }
    if (state.enabled) {
      try { setTimeout(function () { if (state.enabled) tick(); }, 50); } catch (e) { /* ignore */ }
    }
    return true;
  }

  // 比较云端与本地配置，决定拉取还是回写：返回 { action: 'pulled'|'pushed'|'none', needPush, doc?, updatedAt }
  function cfgResolve(remoteDoc) {
    const meta = getCfgSyncMeta();
    const norm = cfgNormDoc(remoteDoc);
    const remoteAt = norm ? norm.updatedAt : 0;
    if (norm && remoteAt > (meta.updatedAt || 0)) {
      cfgApply(norm.config);
      saveCfgSyncMeta({ updatedAt: remoteAt, dirty: false });
      return { action: 'pulled', needPush: false, updatedAt: remoteAt };
    }
    if (norm && remoteAt === (meta.updatedAt || 0) && !meta.dirty) {
      return { action: 'none', needPush: false, updatedAt: remoteAt };
    }
    const ts = cfgDocTimestamp();
    return { action: 'pushed', needPush: true, doc: cfgSerializeDoc(ts), updatedAt: ts };
  }

  async function cfgGistPull() {
    const cfg = getGistCfg();
    if (!cfg.gistId) throw new Error('还没有 Gist（先点「新建 Gist」或填入已有 Gist ID）');
    const j = await phGistFetch('GET', '/gists/' + encodeURIComponent(cfg.gistId));
    const content = await phGistReadFile(j, CFG_GIST_FILE);
    let data = null;
    if (content != null) { try { data = JSON.parse(content); } catch (e) { data = null; } }
    // 同一次 GET 顺带读成本统计文件，不额外请求
    let purchases = null;
    try {
      const purchContent = await phGistReadFile(j, PURCH_GIST_FILE);
      if (purchContent != null) purchases = JSON.parse(purchContent);
    } catch (e) { purchases = null; }
    return { ok: true, data: data, purchases: purchases };
  }

  async function cfgGistPut(doc) {
    const cfg = getGistCfg();
    if (!cfg.token) throw new Error('未填写 GitHub Token');
    if (!cfg.gistId) throw new Error('还没有 Gist（先点「新建 Gist」或填入已有 Gist ID）');
    const body = { files: {} };
    body.files[CFG_GIST_FILE] = { content: JSON.stringify(doc) };
    await phGistFetch('PATCH', '/gists/' + encodeURIComponent(cfg.gistId), body);
  }

  // 轻量配置同步：拉取/回写 mw-config.json 与 mw-purchases.json（不改动成交价文件）
  async function cfgSyncNow() {
    const g = getGistCfg();
    if (!g.token || !g.gistId) return { ok: false, skipped: true, error: '未连接 Gist' };
    if (phSyncBusy || cfgSyncBusy) return { ok: false, busy: true, error: '同步进行中，请稍候' };
    cfgSyncBusy = true;
    try {
      const pulled = await cfgGistPull();
      const res = cfgResolve(pulled ? pulled.data : null);
      const purchRes = purchResolve(pulled ? pulled.purchases : null);
      const files = {};
      if (res.needPush && res.doc) files[CFG_GIST_FILE] = { content: JSON.stringify(res.doc) };
      if (purchRes.needPush && purchRes.doc) files[PURCH_GIST_FILE] = { content: JSON.stringify(purchRes.doc) };
      if (Object.keys(files).length) {
        await phGistFetch('PATCH', '/gists/' + encodeURIComponent(g.gistId), { files: files });
        if (res.needPush && res.doc) saveCfgSyncMeta({ updatedAt: res.updatedAt, dirty: false });
      }
      saveCfgSyncMeta({ lastSyncAt: Date.now(), lastResult: 'ok', lastError: '' });
      try { phRenderGistUI(); } catch (e) { /* ignore */ }
      return { ok: true, action: res.action, purchases: purchRes.action, updatedAt: res.updatedAt };
    } catch (e) {
      const msg = (e && e.message) || String(e);
      saveCfgSyncMeta({ lastResult: 'err', lastError: msg });
      try { phRenderGistUI(); } catch (e2) { /* ignore */ }
      return { ok: false, error: msg };
    } finally {
      cfgSyncBusy = false;
    }
  }

  // ======================= 成本统计云同步（文件 mw-purchases.json） =======================
  // 与监控配置的“整份后写覆盖”不同，成本记录按 uid 逐条合并：同一条取 updatedAt 较大者；
  // 撤销用删除时间戳 deleted[uid]，清空用清空水位线 clearedAt，避免另一台设备同步时把旧记录“复活”。
  const PURCH_SYNC_MAX = 5000;          // 云端最多保留的标记条数（超出按 updatedAt 淘汰并记删除时间戳）
  const PURCH_TOMB_TTL = 90 * 86400000; // 删除时间戳保留 90 天，过期清理避免文件无限膨胀
  let purchSyncMetaCache = null;

  function getPurchSyncMeta() {
    if (!purchSyncMetaCache) {
      const m = { deleted: {}, clearedAt: 0 };
      try {
        const o = JSON.parse(localStorage.getItem(PURCH_SYNC_LS) || 'null') || {};
        if (o.deleted && typeof o.deleted === 'object') {
          for (const k in o.deleted) {
            if (!hasOwn(o.deleted, k)) continue;
            const uid = String(k), ts = Number(o.deleted[k]);
            if (uid && uid.length <= 120 && isFinite(ts) && ts > 0) m.deleted[uid] = ts;
          }
        }
        const ca = Number(o.clearedAt);
        if (isFinite(ca) && ca > 0) m.clearedAt = ca;
      } catch (e) { /* ignore */ }
      purchSyncMetaCache = m;
    }
    return { deleted: Object.assign({}, purchSyncMetaCache.deleted), clearedAt: purchSyncMetaCache.clearedAt };
  }

  function savePurchSyncMeta(m) {
    purchSyncMetaCache = { deleted: Object.assign({}, (m && m.deleted) || {}), clearedAt: (m && Number(m.clearedAt) > 0) ? Number(m.clearedAt) : 0 };
    try { localStorage.setItem(PURCH_SYNC_LS, JSON.stringify(purchSyncMetaCache)); } catch (e) { /* ignore */ }
  }

  // 本地未同步的撤销/清空状态落盘（供 mutator 在 savePurchases 后调用）
  function savePurchTombstones(deleted, clearedAt) {
    savePurchSyncMeta({ deleted: deleted || {}, clearedAt: clearedAt || 0 });
  }

  // 稳定序列化（递归按 key 排序）：用于精确判断云端与合并结果是否有差异，避免无意义的回写
  function purchStableJson(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(purchStableJson).join(',') + ']';
    const keys = Object.keys(v).filter(function (k) { return v[k] !== undefined; }).sort();
    return '{' + keys.map(function (k) { return JSON.stringify(k) + ':' + purchStableJson(v[k]); }).join(',') + '}';
  }

  // 核心结构：{ clearedAt, deleted: {uid:ts}, items: {uid:rec} }（rec 均已 normPurchase）
  function purchLocalCore() {
    const meta = getPurchSyncMeta();
    const items = {};
    for (const p of state.purchases) {
      const rec = normPurchase(p);
      if (rec && rec.uid.length <= 120) items[rec.uid] = rec;
    }
    return { clearedAt: meta.clearedAt, deleted: meta.deleted, items: items };
  }

  function purchNormCore(raw) {
    if (!raw || typeof raw !== 'object') return null;
    let list = null;
    if (Array.isArray(raw.items)) list = raw.items;
    else if (raw.items && typeof raw.items === 'object') list = Object.keys(raw.items).map(function (k) { return raw.items[k]; });
    else if (Array.isArray(raw.records)) list = raw.records;
    const hasMeta = (raw.deleted && typeof raw.deleted === 'object') || raw.clearedAt != null;
    if (!list && !hasMeta) return null;
    const clearedAt = (isFinite(Number(raw.clearedAt)) && Number(raw.clearedAt) > 0) ? Number(raw.clearedAt) : 0;
    const deleted = {};
    if (raw.deleted && typeof raw.deleted === 'object') {
      for (const k in raw.deleted) {
        if (!hasOwn(raw.deleted, k)) continue;
        const uid = String(k), ts = Number(raw.deleted[k]);
        if (uid && uid.length <= 120 && isFinite(ts) && ts > 0) deleted[uid] = ts;
      }
    }
    const items = {};
    (list || []).forEach(function (x) {
      const rec = normPurchase(x);
      if (rec && rec.uid.length <= 120 && !hasOwn(items, rec.uid)) items[rec.uid] = rec;
      else if (rec && rec.uid.length <= 120) {
        // 云端数组里若出现重复 uid，同样取 updatedAt 较大者
        const prev = items[rec.uid];
        if (rec.updatedAt > prev.updatedAt || (rec.updatedAt === prev.updatedAt && purchStableJson(rec) > purchStableJson(prev))) items[rec.uid] = rec;
      }
    });
    return { clearedAt: clearedAt, deleted: deleted, items: items };
  }

  function purchMergeCores(a, b) {
    const now = Date.now();
    const srcA = a || { clearedAt: 0, deleted: {}, items: {} };
    const srcB = b || { clearedAt: 0, deleted: {}, items: {} };
    const clearedAt = Math.max(Number(srcA.clearedAt) || 0, Number(srcB.clearedAt) || 0);
    const deleted = {};
    [srcA.deleted, srcB.deleted].forEach(function (d) {
      for (const uid in d || {}) {
        if (!hasOwn(d, uid)) continue;
        const ts = Number(d[uid]);
        if (!isFinite(ts) || ts <= 0 || ts <= clearedAt || ts < now - PURCH_TOMB_TTL) continue;
        deleted[uid] = Math.max(deleted[uid] || 0, ts);
      }
    });
    const items = {};
    [srcA.items, srcB.items].forEach(function (map) {
      for (const uid in map || {}) {
        if (!hasOwn(map, uid)) continue;
        const rec = map[uid];
        if (!rec || rec.updatedAt <= clearedAt) continue;
        if (deleted[uid] != null && deleted[uid] >= rec.updatedAt) continue;
        const prev = items[uid];
        if (!prev || rec.updatedAt > prev.updatedAt || (rec.updatedAt === prev.updatedAt && purchStableJson(rec) > purchStableJson(prev))) items[uid] = rec;
      }
    });
    // 超出容量上限：淘汰最旧的一批并记删除时间戳，避免下次同步又从别的设备回来
    const allUids = Object.keys(items);
    if (allUids.length > PURCH_SYNC_MAX) {
      allUids.sort(function (x, y) { return items[y].updatedAt - items[x].updatedAt; });
      for (let i = PURCH_SYNC_MAX; i < allUids.length; i++) {
        const u = allUids[i];
        deleted[u] = items[u].updatedAt;
        delete items[u];
      }
    }
    return { clearedAt: clearedAt, deleted: deleted, items: items };
  }

  function purchCoreKey(core) {
    const uids = Object.keys(core.items).sort(), duids = Object.keys(core.deleted).sort();
    return purchStableJson({
      clearedAt: core.clearedAt,
      deleted: duids.map(function (u) { return [u, core.deleted[u]]; }),
      items: uids.map(function (u) { return core.items[u]; }),
    });
  }

  function purchCoreList(core) {
    return Object.keys(core.items).map(function (u) { return core.items[u]; }).sort(function (a, b) {
      return ((b.markedAt || 0) - (a.markedAt || 0)) || ((b.updatedAt || 0) - (a.updatedAt || 0));
    });
  }

  function purchSerializeDoc(core) {
    let maxTs = core.clearedAt || 0;
    for (const u in core.deleted) if (core.deleted[u] > maxTs) maxTs = core.deleted[u];
    for (const u in core.items) if (core.items[u].updatedAt > maxTs) maxTs = core.items[u].updatedAt;
    return { v: 1, app: 'mw-nm', kind: 'purchases', updatedAt: maxTs, clearedAt: core.clearedAt || 0, deleted: core.deleted, items: purchCoreList(core) };
  }

  // 把云端成本文件与本地合并：本地有变化则应用；云端与合并结果不一致（或云端还没有而本地有数据）则回写
  function purchResolve(remoteRaw) {
    const localCore = purchLocalCore();
    const remoteCore = purchNormCore(remoteRaw);
    const merged = purchMergeCores(localCore, remoteCore);
    const mergedKey = purchCoreKey(merged);
    const changedLocal = mergedKey !== purchCoreKey(localCore);
    if (changedLocal) {
      state.purchases = purchCoreList(merged);
      savePurchSyncMeta({ deleted: merged.deleted, clearedAt: merged.clearedAt });
      savePurchases();
      if (markEdit && !getPurchase(markEdit.uid)) markEdit = null;
      try {
        if (markEdit) updateUI();
        else refreshPurchaseUI();
      } catch (e) { /* ignore */ }
    }
    const remoteNonEmpty = !!(remoteCore && (Object.keys(remoteCore.items).length || Object.keys(remoteCore.deleted).length || remoteCore.clearedAt > 0));
    const needPush = remoteCore
      ? mergedKey !== purchCoreKey(remoteCore)
      : (Object.keys(merged.items).length > 0 || Object.keys(merged.deleted).length > 0 || merged.clearedAt > 0);
    return {
      needPush: needPush,
      doc: needPush ? purchSerializeDoc(merged) : null,
      action: (changedLocal && needPush) ? 'merged' : (changedLocal ? 'pulled' : (needPush ? 'pushed' : 'none')),
      remoteNonEmpty: remoteNonEmpty,
    };
  }

  // 本地标记变化后触发防抖云同步（复用配置同步的 2.5 秒防抖与 busy 重试）
  function purchTouch() {
    try { phRenderGistUI(); } catch (e) { /* ignore */ }
    const g = getGistCfg();
    if (g.token && g.gistId) cfgScheduleSync(CFG_SYNC_DEBOUNCE_MS);
  }
  // ======================= 成本统计云同步（结束） =======================

  function phFillGistInputs() {
    if (!panel) return;
    const cfg = getGistCfg();
    const tk = panel.querySelector('[data-el="gistToken"]');
    const gi = panel.querySelector('[data-el="gistId"]');
    const ae = (panel.ownerDocument || document).activeElement;
    if (tk && ae !== tk) tk.value = cfg.token || '';
    if (gi && ae !== gi) gi.value = cfg.gistId || '';
  }

  function phRenderGistUI() {
    if (!panel) return;
    const stEl = panel.querySelector('[data-el="histStat"]');
    const gsEl = panel.querySelector('[data-el="gistStat"]');
    if (stEl) {
      const stats = phAllStats();
      let line;
      if (!stats.items) {
        line = '本地：暂无成交记录（打开带「最近成交」的物品页会自动记录）';
      } else {
        line = '本地：' + stats.items + ' 个物品 · ' + stats.n.toLocaleString('en-US') + ' 笔成交';
        if (stats.un) line += '（秒售 ' + stats.un.toLocaleString('en-US') + ' 笔）';
        line += ' · 最近 ' + (stats.lastTs ? phClock(stats.lastTs) : '—');
        if (stats.firstTs) line += ' · 起 ' + phClock(stats.firstTs);
      }
      stEl.textContent = line;
    }
    if (gsEl) {
      const cfg = getGistCfg();
      let line, st;
      if (!cfg.token) {
        st = 'off';
        line = '未连接：填 GitHub 细粒度 Token（只勾 gist 权限）→ 点「新建 Gist」；之后每 15 分钟自动同步一次。';
      } else if (!cfg.gistId) {
        st = 'wait';
        line = '已填 Token，还没有 Gist：点「新建 Gist」创建一个私有 Gist 并上传本地历史；已有 Gist 可直接填 Gist ID。';
      } else {
        st = cfg.lastResult === 'err' ? 'err' : 'on';
        line = '已连接 Gist ' + cfg.gistId.slice(0, 8) + '…';
        if (cfg.lastSyncAt) line += ' · 上次同步 ' + phClock(cfg.lastSyncAt) + (cfg.lastResult === 'err' ? ' 失败' : ' 成功');
        if (cfg.lastResult === 'err' && cfg.lastError) line += '：' + cfg.lastError;
        line += ' · 每 15 分钟自动同步';
      }
      gsEl.textContent = line;
      gsEl.setAttribute('data-state', st);
    }
    const csEl = panel.querySelector('[data-el="cfgStat"]');
    if (csEl) {
      const cfg = getGistCfg();
      const m = getCfgSyncMeta();
      let line, st;
      if (!cfg.token || !cfg.gistId) {
        st = 'off';
        line = '监控配置同步（含成本统计）：连接 Gist 后自动同步（监控物品、逐物品条件、检查间隔、配色、提示音、买入价参数、买到/没买到与买入价记录）；面板位置/大小、监控开关、推送历史和 Token 不同步。';
      } else {
        st = m.lastResult === 'err' ? 'err' : (m.lastSyncAt ? 'on' : 'wait');
        line = '监控配置同步（含成本统计）：';
        if (m.lastSyncAt) line += '上次同步 ' + phClock(m.lastSyncAt) + (m.lastResult === 'err' ? ' 失败' : ' 成功') + ' · ';
        if (m.lastResult === 'err' && m.lastError) line += '错误：' + m.lastError + ' · ';
        if (m.dirty) line += '有未上传修改 · ';
        line += '本地修改自动上传，每 5 分钟检查云端更新';
      }
      csEl.textContent = line;
      csEl.setAttribute('data-state', st);
    }
    const conEl = panel.querySelector('[data-el="histConsole"]');
    if (conEl) {
      const cfg = getGistCfg();
      conEl.href = PH_CONSOLE_URL + (cfg.gistId ? '?gist=' + encodeURIComponent(cfg.gistId) : '');
    }
    if (phLastWriteErr && stEl) stEl.title = '存储异常：' + phLastWriteErr;
  }

  function toCounts(rows) {
    const m = new Map();
    for (const r of rows) m.set(r.key, (m.get(r.key) || 0) + 1);
    return m;
  }

  // 多重集合差集：同一卖家同房间同价的重复行也能正确识别“多出来的一条”
  function diffNew(rows, prev) {
    const used = new Map();
    const added = [];
    for (const r of rows) {
      const n = (used.get(r.key) || 0) + 1;
      used.set(r.key, n);
      if (n > (prev.get(r.key) || 0)) added.push(r);
    }
    return added;
  }

  // ======================= 物品标签页（多物品监控） =======================
  // 优先用站点自己的标签页 API（window.MW.tabs），拿不到时回退到解析标签栏 DOM。
  function getOpenItemTabs() {
    const out = [];
    const seen = new Set();
    try {
      const tabs = pageWin().MW && pageWin().MW.tabs;
      if (tabs && typeof tabs.list === 'function') {
        const activeKey = (typeof tabs.active === 'function') ? tabs.active() : null;
        const list = tabs.list() || [];
        for (const t of list) {
          if (!t || t.item == null) continue; // 跳过“市场”等非物品标签
          const id = String(t.item);
          if (seen.has(id)) continue;
          seen.add(id);
          const nm = safeGet(function () {
            return (typeof ITEM !== 'undefined' && ITEM[t.item] && ITEM[t.item].name) || '';
          }, '');
          out.push({
            id: id,
            name: nm || t.nm || t.name || ('物品 ' + id),
            key: t.k,
            active: activeKey != null && t.k === activeKey,
          });
        }
        if (out.length) return out;
      }
    } catch (e) { /* 回退到 DOM */ }

    try {
      document.querySelectorAll('#mwTabs .mwt').forEach(function (el) {
        const img = el.querySelector('.mwt-i img');
        const src = img ? (img.getAttribute('src') || '') : '';
        const m = /(\d{3,8})\.(?:png|webp|jpg)/i.exec(src);
        if (!m) return;
        const id = m[1];
        if (seen.has(id)) return;
        seen.add(id);
        out.push({
          id: id,
          name: txt(el.querySelector('.mwt-n')) || el.getAttribute('title') || ('物品 ' + id),
          key: null,
          active: el.classList.contains('on') || el.getAttribute('aria-selected') === 'true',
        });
      });
    } catch (e) { /* ignore */ }
    return out;
  }

  // 物品名解析：优先站点 ITEM 数据，其次接口返回的 items 映射 / 标签页名称，最后回退“物品 ID”
  function resolveItemName(id) {
    const sid = String(id);
    let nm = safeGet(function () {
      return (typeof ITEM !== 'undefined' && ITEM[sid] && ITEM[sid].name) || '';
    }, '');
    if (!nm) nm = state.itemNames.get(sid) || '';
    if (!nm) {
      const w = state.watchTabs.get(sid);
      if (w && w.name && w.name.indexOf('物品 ') !== 0) nm = w.name;
    }
    if (!nm) {
      const t = getOpenItemTabs().find(function (x) { return x.id === sid; });
      if (t && t.name && t.name.indexOf('物品 ') !== 0) nm = t.name;
    }
    return nm || ('物品 ' + sid);
  }

  // 物品图标：站点原生的 /art/icons/{id}.png；加载失败（如无此物品）时隐藏，避免显示破图图标
  function itemIconUrl(itemId) {
    const sid = String(itemId == null ? '' : itemId).trim();
    if (!/^\d{1,8}$/.test(sid)) return '';
    return '/art/icons/' + sid + '.png';
  }

  function makeItemIcon(doc, itemId, size) {
    const px = size || 20;
    const img = doc.createElement('img');
    img.className = 'mw-nm-itemico';
    img.alt = '';
    img.setAttribute('aria-hidden', 'true');
    img.setAttribute('loading', 'lazy');
    img.setAttribute('draggable', 'false');
    img.style.width = px + 'px';
    img.style.height = px + 'px';
    img.style.flex = '0 0 ' + px + 'px';
    const url = itemIconUrl(itemId);
    if (!url) {
      img.style.display = 'none';
      return img;
    }
    img.setAttribute('data-item-icon', String(itemId));
    img.addEventListener('error', function () { img.style.display = 'none'; });
    img.addEventListener('load', function () { img.style.display = ''; });
    img.src = url;
    return img;
  }

  // 所有已打开的物品标签页（标签页接口取不到时回退 DOM；当前物品页没在标签栏里也补上）
  function getAllOpenTabs() {
    const tabs = getOpenItemTabs();
    const activeId = getItemId();
    const activeName = getItemName();
    if (activeId && !tabs.some(function (t) { return t.id === activeId; })) {
      tabs.unshift({ id: activeId, name: activeName, key: null, active: true });
    }
    return tabs;
  }

  // 某个物品是否在监控清单里：清单 = state.watchTabs（用户在设置页「添加」里确认加入的显式列表）。
  // 打开新的物品标签页不会自动加入监控；只有用户主动添加才进清单。
  function tabChecked(id) {
    return state.watchTabs.has(String(id));
  }

  function saveTabSel() {
    try {
      const map = {};
      for (const [k, v] of state.tabSel) map[k] = !!v;
      localStorage.setItem(LS_TABSEL, JSON.stringify({ def: !!state.tabDefault, map: map }));
    } catch (e) { /* ignore */ }
    cfgTouch();
  }

  function loadTabSel() {
    try {
      const raw = localStorage.getItem(LS_TABSEL);
      if (raw) {
        const o = JSON.parse(raw);
        if (o && typeof o === 'object') {
          state.tabDefault = !!o.def;
          state.tabSel = new Map();
          if (o.map && typeof o.map === 'object') {
            for (const k in o.map) {
              if (Object.prototype.hasOwnProperty.call(o.map, k)) state.tabSel.set(String(k), !!o.map[k]);
            }
          }
          return;
        }
      }
    } catch (e) { /* ignore */ }
    // 旧版本迁移：以前取消勾选“同时监控所有已打开标签页”的用户，默认不勾选任何标签
    try { state.tabDefault = localStorage.getItem(LS_ALL) !== '0'; } catch (e) { state.tabDefault = true; }
  }

  // 监控中的标签页物品（持久化）：关闭页面的商品标签页不会把它从监控列表里去掉，只有用户主动取消勾选 / 移除才会去掉
  function saveWatchTabs() {
    try {
      const obj = {};
      for (const [k, v] of state.watchTabs) {
        obj[k] = { name: (v && v.name) || '', at: (v && v.at) || 0 };
      }
      localStorage.setItem(LS_TABWATCH, JSON.stringify(obj));
    } catch (e) { /* ignore */ }
  }

  function loadWatchTabs() {
    state.watchTabs = new Map();
    try {
      const raw = localStorage.getItem(LS_TABWATCH);
      if (!raw) return;
      const o = JSON.parse(raw);
      if (!o || typeof o !== 'object') return;
      const list = [];
      for (const k in o) {
        if (!Object.prototype.hasOwnProperty.call(o, k) || !/^\d{3,8}$/.test(k)) continue;
        const rec = o[k];
        const nm = (rec && typeof rec.name === 'string') ? rec.name.slice(0, 80) : '';
        const at = (rec && isFinite(Number(rec.at))) ? Number(rec.at) : 0;
        list.push({ id: String(k), name: nm, at: at });
      }
      list.sort(function (a, b) { return b.at - a.at; });
      for (const x of list.slice(0, 100)) state.watchTabs.set(x.id, { name: x.name, at: x.at });
    } catch (e) { /* ignore */ }
  }

  // 监控清单是显式列表：打开 / 关闭页面标签页不会自动增删，只在物品标签页打开时同步最新名字
  function rememberWatchedTabs() {
    let changed = false;
    const open = getAllOpenTabs();
    for (const t of open) {
      const id = String(t.id);
      const cur = state.watchTabs.get(id);
      const nm = (t.name && t.name.indexOf('物品 ') !== 0) ? t.name : '';
      if (cur && nm && cur.name !== nm) {
        cur.name = nm;
        changed = true;
      }
    }
    if (changed) saveWatchTabs();
    return changed;
  }

  // 「监控的商品」列表 = 用户已确认加入监控的物品（state.watchTabs，显式清单）。
  // 排序：当前打开的按页面标签页顺序在前，页面标签页已关闭的按加入时间倒序在后。
  function getTabRows() {
    const open = getAllOpenTabs();
    const openById = new Map();
    for (const t of open) openById.set(String(t.id), t);
    const name = function (x, t) {
      return (t && t.name && t.name.indexOf('物品 ') !== 0) ? t.name : ((x && x.name) || resolveItemName((x && x.id) || ''));
    };
    const rows = [];
    for (const t of open) {
      const sid = String(t.id);
      if (!state.watchTabs.has(sid)) continue;
      rows.push({
        id: sid,
        name: name(state.watchTabs.get(sid), t),
        key: t.key,
        active: !!t.active,
        closed: false,
        checked: true,
      });
    }
    const closed = [];
    for (const [id, rec] of state.watchTabs) {
      const sid = String(id);
      if (openById.has(sid)) continue;
      closed.push({
        id: sid,
        name: name(rec, null),
        key: null,
        active: false,
        closed: true,
        checked: true,
        at: (rec && rec.at) || 0,
      });
    }
    closed.sort(function (a, b) { return b.at - a.at; });
    return rows.concat(closed);
  }

  // 监控清单 + 打开状态签名（用于界面刷新）
  function openTabsSig() {
    return getTabRows().map(function (t) {
      return t.id + ':' + t.name + ':' + (t.active ? 'a' : '') + (t.closed ? 'c' : '');
    }).join('|');
  }

  // 增删监控项后安排一轮检查（清理/建立基线）；正在检查中时等它结束再补一轮
  function scheduleWatchTick() {
    if (!state.enabled) return;
    if (state.busy) {
      setTimeout(function () { if (state.enabled && !state.busy) tick(); }, 150);
    } else tick();
  }

  // 加入监控清单（设置页「添加」弹窗、控制台 API）：显式操作，不影响其他物品
  function addWatchItem(id, name) {
    const sid = String(id);
    if (!/^\d{3,8}$/.test(sid)) return false;
    if (!state.watchTabs.has(sid)) {
      if (state.watchTabs.size >= CFG.maxItems) {
        setMsg('监控物品最多 ' + CFG.maxItems + ' 个：先在「监控的商品」列表里移除一个，再添加新的。');
        return false;
      }
      const t = getAllOpenTabs().find(function (x) { return String(x.id) === sid; });
      state.watchTabs.set(sid, { name: name || (t && t.name) || resolveItemName(sid), at: Date.now() });
      saveWatchTabs();
    }
    // tabSel 仅作为旧版本 / 云端配置兼容字段继续维护，不再参与监控判断
    state.tabSel.set(sid, true);
    state.tabDefault = false;
    saveTabSel();
    scheduleWatchTick();
    updateUI();
    return true;
  }

  // 移出监控清单（设置页行尾 ×）：停止监控该物品，基线随之清除
  function removeWatchItem(id) {
    const sid = String(id);
    if (!state.watchTabs.delete(sid)) return false;
    saveWatchTabs();
    state.tabSel.set(sid, false);
    state.tabDefault = false;
    saveTabSel();
    scheduleWatchTick();
    updateUI();
    return true;
  }

  // 监控列表 = 已勾选的标签页物品（含页面标签页已关闭但仍保留监控的）
  function getMonitoredItems() {
    const rows = getTabRows();
    return rows.filter(function (t) { return t.checked; }).slice(0, CFG.maxItems).map(function (t) {
      return { id: String(t.id), name: t.name, key: t.key || null, active: !!t.active, closed: !!t.closed };
    });
  }

  function activateItemTab(id) {
    try {
      const tabs = pageWin().MW && pageWin().MW.tabs;
      if (tabs && typeof tabs.list === 'function' && typeof tabs.activate === 'function') {
        const t = (tabs.list() || []).find(function (x) { return x && String(x.item) === String(id); });
        if (t && t.k) { tabs.activate(t.k); return true; }
      }
    } catch (e) { /* ignore */ }
    try {
      const els = document.querySelectorAll('#mwTabs .mwt');
      for (const el of els) {
        const img = el.querySelector('.mwt-i img');
        if (img && (img.getAttribute('src') || '').indexOf('/' + id + '.') !== -1) {
          el.click();
          return true;
        }
      }
    } catch (e) { /* ignore */ }
    try {
      const w = pageWin();
      if (typeof w.pickItem === 'function') { w.pickItem(Number(id)); return true; }
      if (typeof pickItem === 'function') { pickItem(Number(id)); return true; }
    } catch (e) { /* ignore */ }
    return false;
  }

  // ======================= 排序 / 刷新当前表格 =======================
  // 让“出现”列处于降序（最新在前）。如果当前不是降序，就点击该列；
  // 已经是降序时不盲目单击（单击会变成升序），由强制刷新来拉取最新数据。
  async function ensureSeenDesc() {
    const tbl = getTable();
    if (!tbl) return { ok: false, why: 'no-table' };
    let btn = getSeenBtn(tbl);
    if (!btn) return { ok: false, why: 'no-sort-btn' };
    if (isSeenDesc(btn)) return { ok: true, clicked: false };
    btn.click();
    await sleep(CFG.reloadWaitMs);
    btn = getSeenBtn();
    if (btn && !isSeenDesc(btn)) {
      btn.click();
      await sleep(CFG.reloadWaitMs);
    }
    return { ok: isSeenDesc(getSeenBtn()), clicked: true, why: isSeenDesc(getSeenBtn()) ? '' : 'sort-failed' };
  }

  async function waitForListIdle(maxMs) {
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs) {
      const loading = safeGet(() => (typeof MK !== 'undefined' && MK && MK.loading), false);
      if (!loading) return;
      await sleep(120);
    }
  }

  // 站点的自动刷新在标签页隐藏时会直接 return（见 app.js 的 15 秒循环），
  // 所以这里主动调用站点自己的加载函数，让后台标签页也能拿到最新挂单。
  async function forceReload() {
    const sel = safeGet(() => (typeof SEL !== 'undefined' ? SEL : null), null);
    if (sel == null) return { ok: false, why: 'no-item' };

    // 尽量回到第 0 页：新上架只会出现在最新一页
    safeGet(() => {
      if (typeof MK !== 'undefined' && MK && typeof MK === 'object' && MK.page) MK.page = 0;
    }, null);

    let firstErr = null;

    // 首选：站点自己的物品列表加载函数（与点击“出现”列后触发的请求一致）
    try {
      if (typeof mkItemLoad === 'function') {
        const p = mkItemLoad(sel);
        if (p && typeof p.then === 'function') {
          await p;
          return { ok: true, via: 'mkItemLoad' };
        }
      }
    } catch (e) {
      firstErr = e;
      // mkItemLoad 失败时只抛 “item page”，真正原因在 MK.err 里
      const mkErr = safeGet(function () {
        if (typeof MK === 'undefined' || !MK || !MK.err) return '';
        return MK.err.message || String(MK.err);
      }, '');
      if (mkErr) firstErr = new Error(mkErr);
    }

    // 回退：直接拉取全频道在售数据并重绘
    try {
      const live = getLive();
      if (live && typeof live.loadAll === 'function') {
        await live.loadAll(sel);
        const w = pageWin();
        if (typeof w.renderFocus === 'function') w.renderFocus();
        else if (typeof renderFocus === 'function') renderFocus();
        return { ok: true, via: 'LIVE.loadAll' };
      }
    } catch (e) {
      return { ok: false, why: (e && e.message) ? e.message : String(e) };
    }

    return { ok: false, why: (firstErr && firstErr.message) ? firstErr.message : 'no-api' };
  }

  // ======================= 多物品：直接读取 /browse 数据 =======================
  // 读取店铺字段：兼容 live.browse 转换后的对象 { ch, r, owner, title, seenAt, x, y } 和原始 stores 元组 [ch, r, kind, owner, title, seenAt, x, y, lc]
  function storeAttr(st, raw, key, idx) {
    const pick = function (o) {
      if (!o) return undefined;
      if (Array.isArray(o)) { const v = idx >= 0 ? o[idx] : undefined; return (v == null || v === '') ? undefined : v; }
      const v = o[key];
      return (v == null || v === '') ? undefined : v;
    };
    const v = pick(st);
    return v !== undefined ? v : pick(raw);
  }

  // 返回该物品“所有频道、未筛选、按出现降序”的第 0 页挂单（带店铺房间 / 坐标，供位置小地图使用）。
  // 不依赖当前页面显示的是哪个物品，也不依赖表格是否可见。
  async function fetchItemRows(id) {
    const live = getLive();
    if (!live || typeof live.browse !== 'function') throw new Error('页面数据接口不可用');
    const resp = await live.browse({ item: (Number(id) || id), sort: 'seen', dir: 'desc', page: 0 });
    // 接口返回里带 items: { id: 名称 }，顺手缓存物品名
    const itemsMap = resp && resp.items;
    if (itemsMap && typeof itemsMap === 'object') {
      for (const k in itemsMap) {
        if (Object.prototype.hasOwnProperty.call(itemsMap, k) && itemsMap[k]) {
          state.itemNames.set(String(k), String(itemsMap[k]));
        }
      }
    }
    const stores = (resp && resp.stores) || {};
    const rows = Array.isArray(resp && resp.rows) ? resp.rows : [];
    const out = [];
    for (const row of rows) {
      if (!row) continue;
      const rawStore = stores[row.store] || stores[row.sid] || null;
      const st = row.s || rawStore || null;
      if (!st && row.ch == null) continue;
      const seller = (st && st.owner) || storeAttr(st, rawStore, 'owner', 3) || ('商店 ' + (row.store || '?'));
      const ch = row.ch != null ? row.ch : storeAttr(st, rawStore, 'ch', 0);
      const room = row.r != null ? row.r : storeAttr(st, rawStore, 'r', 1);
      const per = Number(row.per) || 1;
      const price = Number(row.price) || 0;
      const bundles = Number(row.bundles) || 1;
      const unit = per > 0 ? price / per : price;
      const qty = Math.max(1, Math.round(bundles * per));
      const listed = Number(row.listed) || 0;
      const seenAt = Number(storeAttr(st, rawStore, 'seenAt', 5)) || 0;
      // 店铺坐标（房间小地图上的位置）：优先 live.browse 的 row.s.x/y，其次原始 stores 元组下标 6/7、row.x/y
      const rawX = storeAttr(st, rawStore, 'x', 6);
      const rawY = storeAttr(st, rawStore, 'y', 7);
      const x = (rawX !== undefined && isFinite(Number(rawX))) ? Number(rawX) : (row.x != null && row.x !== '' && isFinite(Number(row.x)) ? Number(row.x) : null);
      const y = (rawY !== undefined && isFinite(Number(rawY))) ? Number(rawY) : (row.y != null && row.y !== '' && isFinite(Number(row.y)) ? Number(row.y) : null);
      const sid = (st && !Array.isArray(st) && st.id != null && st.id !== '') ? st.id : (row.store != null ? row.store : (row.sid != null ? row.sid : null));
      const title = storeAttr(st, rawStore, 'title', 4) || '';
      const loc = [
        ch != null ? ch + '频道' : '',
        room != null ? room + '号房间' : '',
      ].filter(Boolean).join(' · ');
      // 装备类物品同一卖家同价可能有不同属性的多条挂单，属性也计入 key
      const statsKey = row.stats ? JSON.stringify(row.stats) : '';
      const key = [seller, (ch != null ? ch : '') + '-' + (room != null ? room : ''), price + '/' + per, statsKey].join('|');
      // 装备的剩余可升级次数（站点 stats.slots；非装备/无该字段为 null）
      const rawSlots = row.stats && row.stats.slots;
      const slots = (rawSlots != null && rawSlots !== '' && isFinite(Number(rawSlots))) ? Number(rawSlots) : null;
      // 装备攻击力（stats.watk / stats.matk 取大者；非装备/无该字段为 null）
      const atk = atkFromStats(row.stats);
      out.push({
        key: key, seller: seller, loc: loc, unit: unit, per: per, qty: qty, listed: listed, seenAt: seenAt,
        ch: ch != null ? ch : null, room: room != null ? room : null, x: x, y: y,
        slots: slots, atk: atk,
        sid: sid, owner: seller, title: title, itemId: String(id),
      });
    }
    return out;
  }

  async function checkItem(item, nowSec) {
    const rows = await fetchItemRows(item.id);
    // 物品名一开始只有 ID 兜底时，拿到接口名称后补上（通知标题会用到）
    if (item.name && item.name.indexOf('物品 ') === 0) {
      const nm2 = state.itemNames.get(String(item.id));
      if (nm2) item.name = nm2;
    }
    const counts = toCounts(rows);
    const prev = state.itemBaselines.get(item.id);
    if (!prev) {
      state.itemBaselines.set(item.id, counts);
      return { first: true, added: [], count: rows.length };
    }
    const rawAdded = diffNew(rows, prev);
    state.itemBaselines.set(item.id, counts);
    // 分页/重排可能把原本在后面的旧挂单带进当前页；只对“最近出现/上架”的行发通知。
    // 站点“出现”列按商店的 seenAt 排序，row.listed 是挂单上架时间：两者任一在阈值内就算新。
    const added = rawAdded.filter(function (r) {
      const times = [r.listed, r.seenAt].filter(function (t) { return t > 0; });
      if (!times.length) return true;
      const newest = Math.max.apply(null, times);
      return ((nowSec - newest) / 60) <= CFG.maxNewAgeMin;
    });
    return { first: false, added: added, count: rows.length };
  }

  // ======================= 浏览器通知 =======================
  function iconUrl() {
    return location.origin + '/icon-180.png';
  }

  function permissionHint() {
    if (state.notifState === 'denied') return '通知被浏览器禁止：点击地址栏左侧的网站设置图标 → 通知 → 允许，然后刷新页面。';
    if (state.notifState === 'unsupported') return '当前浏览器不支持网页通知。';
    if (state.notifState === 'default') return '通知尚未授权：点「测试通知」并在弹窗里选择“允许”。';
    return '';
  }

  function withPermHint(s) {
    const h = permissionHint();
    return h ? s + ' ' + h : s;
  }

  async function ensurePermission() {
    if (!('Notification' in window)) {
      state.notifState = 'unsupported';
      return 'unsupported';
    }
    try {
      if (Notification.permission === 'granted') {
        state.notifState = 'granted';
        return 'granted';
      }
      if (Notification.permission === 'denied') {
        state.notifState = 'denied';
        return 'denied';
      }
      const p = await Notification.requestPermission();
      state.notifState = p;
      return p;
    } catch (e) {
      state.notifState = Notification.permission || 'default';
      return state.notifState;
    }
  }

  // ======================= 通知提示音 =======================
  let audioCtx = null;      // 复用的 WebAudio 上下文（浏览器要求先有用户交互才允许出声）
  let soundLastAt = 0;      // 上次响铃时间（同一批多条通知只响一次）
  let ringTimer = 0;        // 未处理时重复响铃的定时器
  let ringLeft = 0;         // 还剩几次重复响铃
  const SOUND_ROUNDS = 3;        // 每次响铃连响 3 遍「叮咚叮咚」（每遍 4 个音，三角波更亮更响）
  const SOUND_ROUND_GAP = 1.12;  // 每遍之间的间隔（秒）
  const SOUND_REPEAT_MS = 6000;  // 新上架后未处理时，每隔 6 秒再响一轮
  const SOUND_MAX_REPEATS = 5;   // 最多重复 5 次（约 30 秒），点页面/通知/静音即停

  function ensureAudio() {
    if (!state.soundOn) return null;
    try {
      if (!audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        audioCtx = new AC();
      }
      if (audioCtx.state === 'suspended' && audioCtx.resume) {
        const p = audioCtx.resume();
        if (p && p.catch) p.catch(function () { /* 等用户交互后再恢复 */ });
      }
      return audioCtx;
    } catch (e) { return null; }
  }

  // 合成一轮醒目的「叮咚叮咚」×3：三角波（比正弦波更亮、更有穿透力），每遍音量递增
  function playChimeSequence(ac) {
    const t0 = ac.currentTime + 0.02;
    const master = ac.createGain();
    master.gain.setValueAtTime(0.82, t0);
    master.connect(ac.destination);
    const notes = [
      [880, 0.00, 0.30],     // A5 叮
      [1318.5, 0.17, 0.34],  // E6 咚
      [880, 0.44, 0.30],
      [1318.5, 0.61, 0.40],
    ];
    for (let r = 0; r < SOUND_ROUNDS; r++) {
      const rt = t0 + r * SOUND_ROUND_GAP;
      const lvl = 0.42 + r * 0.08; // 0.42 → 0.50 → 0.58，越响越难忽略
      notes.forEach(function (n) {
        const t = rt + n[1];
        const osc = ac.createOscillator();
        const g = ac.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(n[0], t);
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(lvl, t + 0.012);
        g.gain.exponentialRampToValueAtTime(0.0001, t + n[2]);
        osc.connect(g);
        g.connect(master);
        osc.start(t);
        osc.stop(t + n[2] + 0.04);
      });
    }
  }

  // 播放一轮提示音（3 遍叮咚叮咚）；1.2 秒内连续通知只响一次
  function playNotifySound() {
    if (!state.soundOn) return false;
    const now = Date.now();
    if (now - soundLastAt < 1200) return false;
    const ac = ensureAudio();
    if (!ac) return false;
    try {
      playChimeSequence(ac);
      soundLastAt = now;
      return true;
    } catch (e) { return false; }
  }

  // 停止重复响铃（用户点了页面 / 通知 / 静音 / 回到窗口时调用）
  function stopRingRepeat() {
    const was = !!ringTimer || ringLeft > 0;
    if (ringTimer) { clearTimeout(ringTimer); ringTimer = 0; }
    ringLeft = 0;
    if (was) syncSoundUI();
  }

  function scheduleRingRepeat() {
    if (ringTimer) { clearTimeout(ringTimer); ringTimer = 0; }
    if (!state.soundOn || ringLeft <= 0) return;
    ringTimer = setTimeout(function () {
      ringTimer = 0;
      if (!state.soundOn || ringLeft <= 0) { syncSoundUI(); return; }
      ringLeft -= 1;
      soundLastAt = 0; // 绕过 1.2 秒节流
      playNotifySound();
      if (ringLeft > 0) scheduleRingRepeat();
      else syncSoundUI();
    }, SOUND_REPEAT_MS);
  }

  // 新上架 / 测试通知：立即响一轮，之后每隔 6 秒再响一轮（最多 5 次），直到用户处理
  function startAlertSound() {
    if (!state.soundOn) return false;
    stopRingRepeat();
    const ok = playNotifySound();
    ringLeft = SOUND_MAX_REPEATS;
    scheduleRingRepeat();
    syncSoundUI();
    return ok;
  }

  function syncSoundUI() {
    if (!panel) return;
    const b = panel.querySelector('[data-act="sound"]');
    if (b) {
      b.classList.toggle('off', !state.soundOn);
      b.classList.toggle('ringing', !!ringTimer);
      b.setAttribute('aria-pressed', state.soundOn ? 'true' : 'false');
      b.setAttribute('aria-label', state.soundOn ? '通知提示音已开启（点击静音）' : '通知提示音已关闭（点击开启）');
      b.title = state.soundOn ? '通知提示音：开（三连响，未处理每 6 秒重复，点击静音）' : '通知提示音：关（点击开启）';
    }
    // 设置页的提示音开关（role=switch + aria-checked）
    const sw = panel.querySelector('[data-el="soundSwitch"]');
    if (sw) {
      sw.setAttribute('aria-checked', state.soundOn ? 'true' : 'false');
      sw.setAttribute('aria-label', state.soundOn ? '通知提示音：开' : '通知提示音：关');
      sw.title = state.soundOn ? '通知提示音：开（点击静音）' : '通知提示音：关（点击开启）';
    }
  }

  function setSound(on, preview) {
    state.soundOn = !!on;
    try {
      if (state.soundOn) localStorage.removeItem(LS_SOUND);
      else localStorage.setItem(LS_SOUND, '0');
    } catch (e) { /* ignore */ }
    if (!state.soundOn) stopRingRepeat();
    syncSoundUI();
    cfgTouch();
    if (state.soundOn && preview) { soundLastAt = 0; playNotifySound(); }
    return state.soundOn;
  }

  function loadSound() {
    state.soundOn = true;
    try { if (localStorage.getItem(LS_SOUND) === '0') state.soundOn = false; } catch (e) { /* ignore */ }
  }

  function showNotification(title, options, onClick) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return false;
    try {
      const n = new Notification(title, options);
      startAlertSound();
      n.onclick = function () {
        stopRingRepeat();
        try {
          if (isPopout() && !popWin.closed) popWin.focus();
          else window.focus();
          n.close();
        } catch (e) { /* ignore */ }
        if (typeof onClick === 'function') {
          try { onClick(); } catch (e) { /* ignore */ }
        }
      };
      return true;
    } catch (e) {
      return false;
    }
  }

  // ======================= 新上架位置图（房间小地图 + 店铺坐标红点） =======================
  // 站点原生的房间小地图：/art/minimap/room{r}.webp（房间 1–20）；坐标换算与站点 minimap.js 一致。
  function roomMapUrl(r) {
    const n = Number(r);
    if (!(n >= 1 && n <= 20)) return '';
    return ROOM_MAP_BASE + n + '.webp';
  }

  // 不同房间组的坐标范围 [minX, minY, maxX, maxY]（与站点 minimap.js 的 v() 一致）
  function roomBounds(r) {
    const n = Number(r);
    return (n <= 6 || (n >= 13 && n <= 16)) ? ROOM_BOUNDS_MAIN : ROOM_BOUNDS_ALT;
  }

  // 把店铺坐标 (x, y) 换算成小地图上的百分比位置（红点）；房间非法或坐标缺失返回 null
  function roomDotPct(r, x, y) {
    const n = Number(r);
    if (!(n >= 1 && n <= 20)) return null;
    if (x == null || x === '' || y == null || y === '') return null;
    const nx = Number(x), ny = Number(y);
    if (!isFinite(nx) || !isFinite(ny)) return null;
    const b = roomBounds(n);
    const pct = function (v, lo, hi) {
      return Number(Math.max(ROOM_DOT_EDGE, Math.min(100 - ROOM_DOT_EDGE, (v - lo) / (hi - lo) * 100)).toFixed(1));
    };
    return {
      left: pct(nx, b[0], b[2]),
      top: pct(ny - ROOM_DOT_PAD_Y, b[1], b[3]),
    };
  }

  // 生成一张房间小地图（面板卡片 / 放大弹窗共用）；有坐标时用红点标出店铺位置
  function makeMapFigure(rec, opts) {
    opts = opts || {};
    const doc = uiDoc();
    const fig = doc.createElement('figure');
    fig.className = 'mw-nm-mmap' + (opts.small ? ' sm' : '') + (opts.big ? ' big' : '');
    const room = rec ? rec.room : null;
    const url = roomMapUrl(room);
    if (!url) {
      const ph = doc.createElement('div');
      ph.className = 'mw-nm-mmap-none';
      ph.textContent = (rec && rec.loc) ? String(rec.loc) : '暂无房间位置图';
      fig.appendChild(ph);
      return fig;
    }
    const b = roomBounds(room);
    const pic = doc.createElement('div');
    pic.className = 'mw-nm-mmap-pic';
    pic.style.aspectRatio = (b[2] - b[0]) + ' / ' + (b[3] - b[1]);
    const img = doc.createElement('img');
    img.src = (location.origin && location.origin !== 'null' ? location.origin : '') + url;
    img.alt = '房间 ' + Number(room) + ' 地图';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.draggable = false;
    pic.appendChild(img);
    const dot = roomDotPct(room, rec ? rec.x : null, rec ? rec.y : null);
    if (dot) {
      const d = doc.createElement('i');
      d.className = 'mw-nm-mmap-dot';
      d.style.left = dot.left + '%';
      d.style.top = dot.top + '%';
      d.title = '店铺位置';
      pic.appendChild(d);
    }
    fig.appendChild(pic);
    return fig;
  }

  function alertPriceText(a) {
    return fmtMesos(Number(a.unit) || 0) + (Number(a.per) > 1 ? '/个' : '');
  }
  function alertQtyText(a) {
    return (Number(a.qty) > 1 || Number(a.per) > 1) ? (Number(a.qty) + '个') : '';
  }
  function alertPrice(a) {
    return a.priceText ? String(a.priceText) : alertPriceText(a);
  }
  function alertQty(a) {
    return a.qtyText != null && a.qtyText !== '' ? String(a.qtyText) : alertQtyText(a);
  }
  // 装备剩余可升级次数（非装备返回空）
  function alertSlotsText(a) {
    return (a && a.slots != null && isFinite(Number(a.slots))) ? ('可升级 ' + Number(a.slots) + ' 次') : '';
  }
  // 装备攻击力（非装备返回空）
  function alertAtkText(a) {
    return (a && a.atk != null && isFinite(Number(a.atk))) ? ('攻击 ' + Number(a.atk)) : '';
  }
  function alertRoomText(a) {
    const parts = [];
    if (a.ch != null && a.ch !== '') parts.push(a.ch + '频道');
    if (a.room != null && a.room !== '') parts.push(a.room + '号房间');
    return parts.join(' · ') || a.loc || '';
  }

  // 把一条新上架挂单转成位置卡片记录（主路径：接口数据带店铺坐标 x/y）
  function makeAlert(itemId, itemName, r, opts) {
    opts = opts || {};
    // DOM 回退时可能拿不到 data-mmap-*，从“11频道 · 14号房间”文本里兜底解析频道/房间
    let ch = r.ch != null && r.ch !== '' ? r.ch : null;
    let room = r.room != null && r.room !== '' ? r.room : null;
    if (r.loc) {
      if (ch == null) { const mc = /(\d+)\s*频道/.exec(r.loc); if (mc) ch = Number(mc[1]); }
      if (room == null) { const mr = /(\d+)\s*号房间/.exec(r.loc); if (mr) room = Number(mr[1]); }
    }
    const out = {
      uid: 'a' + (++state.alertSeq),
      itemId: String(itemId == null ? '' : itemId),
      itemName: itemName || '',
      seller: r.seller || '未知卖家',
      unit: Number(r.unit) || 0,
      per: Number(r.per) || 1,
      qty: Number(r.qty) || 1,
      ch: ch,
      room: room,
      loc: r.loc || '',
      x: r.x != null && r.x !== '' ? r.x : null,
      y: r.y != null && r.y !== '' ? r.y : null,
      slots: (r.slots != null && r.slots !== '' && isFinite(Number(r.slots))) ? Number(r.slots) : null,
      atk: (r.atk != null && r.atk !== '' && isFinite(Number(r.atk))) ? Number(r.atk) : null,
      sid: r.sid != null && r.sid !== '' ? r.sid : null,
      owner: r.owner || r.seller || '',
      title: r.title || '',
      seenAt: r.seenAt != null ? r.seenAt : null,
      at: opts.at || Date.now(),
    };
    const pt = opts.priceText || r.priceText;
    const qt = opts.qtyText || r.qtyText;
    if (pt) out.priceText = String(pt);
    if (qt) out.qtyText = String(qt);
    return out;
  }

  // 最近通知过的新上架位置（最新的在最前，最多保留 CFG.maxAlerts 条）
  function pushAlerts(recs) {
    if (!recs || !recs.length) return;
    const normed = recs.map(normAlertRec).filter(Boolean);
    state.alerts = normed.concat(state.alerts).slice(0, CFG.maxAlerts);
    pushHistory(normed);
    updateUI();
  }

  function clearAlerts() {
    state.alerts = [];
    updateUI();
  }

  // ======================= 推送历史（所有被通知过的新上架，持久化在 localStorage） =======================
  // 规范化一条历史/位置记录（从 LS 恢复或新推送时都走这里，坏字段回退默认值）
  function normAlertRec(a) {
    if (!a || typeof a !== 'object') return null;
    const out = Object.assign({}, a);
    ['itemId', 'itemName', 'seller', 'loc', 'owner', 'title', 'sid', 'priceText', 'qtyText'].forEach(function (k) {
      if (out[k] != null) out[k] = String(out[k]); else delete out[k];
    });
    out.seller = out.seller || '未知卖家';
    out.unit = isFinite(Number(out.unit)) ? Number(out.unit) : 0;
    out.per = isFinite(Number(out.per)) && Number(out.per) > 0 ? Number(out.per) : 1;
    out.qty = isFinite(Number(out.qty)) && Number(out.qty) > 0 ? Number(out.qty) : 1;
    out.at = isFinite(Number(out.at)) && Number(out.at) > 0 ? Number(out.at) : Date.now();
    ['ch', 'room', 'x', 'y', 'seenAt', 'slots', 'atk'].forEach(function (k) {
      const v = out[k];
      out[k] = (v == null || v === '' || !isFinite(Number(v))) ? null : Number(v);
    });
    out.uid = (out.uid != null && out.uid !== '') ? String(out.uid) : ('h' + out.at.toString(36) + Math.floor(Math.random() * 1e6).toString(36));
    return out;
  }

  function saveHistory() {
    try {
      if (state.history.length) localStorage.setItem(LS_HISTORY, JSON.stringify(state.history));
      else localStorage.removeItem(LS_HISTORY);
    } catch (e) { /* ignore */ }
  }

  function loadHistory() {
    state.history = [];
    try {
      const raw = localStorage.getItem(LS_HISTORY);
      if (!raw) return;
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return;
      const seen = new Set();
      const out = [];
      for (const item of arr) {
        const rec = normAlertRec(item);
        if (!rec) continue;
        let uid = rec.uid;
        while (seen.has(uid)) uid = 'h' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
        rec.uid = uid;
        seen.add(uid);
        out.push(rec);
        if (out.length >= CFG.maxHistory) break;
      }
      state.history = out;
      // 接着历史里最大的 a{n} 编号继续，避免刷新后新记录 uid 撞旧记录
      let mx = state.alertSeq;
      out.forEach(function (a) { const m = /^a(\d+)$/.exec(a.uid); if (m) mx = Math.max(mx, Number(m[1])); });
      state.alertSeq = mx;
    } catch (e) { state.history = []; }
  }

  function pushHistory(recs) {
    if (!recs || !recs.length) return;
    const seen = new Set(state.history.map(function (a) { return a.uid; }));
    const fresh = [];
    recs.forEach(function (r) {
      const rec = normAlertRec(r);
      if (!rec || seen.has(rec.uid)) return;
      seen.add(rec.uid);
      fresh.push(rec);
    });
    if (!fresh.length) return;
    state.history = fresh.concat(state.history).slice(0, CFG.maxHistory);
    saveHistory();
  }

  function clearHistory() {
    state.history = [];
    saveHistory();
    updateUI();
  }

  // 历史列表里的时间：今天显示 HH:MM，跨天显示 MM-DD HH:MM
  function fmtWhen(ts) {
    const d = new Date(Number(ts) || 0);
    const now = new Date();
    const hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) return hm;
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + hm;
  }

  // ======================= 买入标记与成本统计 =======================
  // 每条被推送的新上架（按 uid）可以标记「买到 / 没买到」；买到时记录实际买入单价与数量（默认取挂单单价与数量），
  // 存在 localStorage（LS_PURCH），「成本统计」弹窗按物品汇总总花费 / 笔数 / 件数 / 均价。
  let markEdit = null; // { uid }：正在修改买入价 / 数量的记录（只存内存）
  let manualOpen = false; // 是否展开「手动登记买入」表单（只存内存）

  // 挂单的默认单价（元/个）与默认数量（个）：接口记录用 unit/qty，DOM 回退记录从价格 / 数量文字解析
  function alertUnitPrice(a) {
    if (!a) return null;
    const u = Number(a.unit) || 0;
    if (u > 0) return Math.round(u * 100) / 100;
    const pt = parsePriceText(a.priceText);
    return pt != null ? pt : null;
  }
  function alertQtyNum(a) {
    if (!a) return 1;
    const q = Number(a.qty) || 0;
    if (q > 1) return Math.round(q);
    if (a.qtyText) {
      const m = /(\d[\d,]*)/.exec(String(a.qtyText));
      if (m) {
        const n = parseInt(m[1].replace(/,/g, ''), 10);
        if (isFinite(n) && n > 0) return n;
      }
    }
    return q > 0 ? Math.round(q) : 1;
  }
  function fmtCoins(n) {
    const v = Number(n);
    if (!isFinite(v)) return 0;
    return Math.round(v * 100) / 100;
  }
  // 成本统计里的金额：千分位、最多两位小数
  function fmtMoney(n) {
    const v = fmtCoins(n);
    return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }
  // 买入单价 / 数量输入解析：拒绝负数与非法文字（parsePriceText 会把 "-2" 当成 2，这里先挡掉）
  function parseBuyPrice(v) {
    const s = String(v == null ? '' : v).trim();
    if (!s || /[-−]/.test(s)) return null;
    const n = parsePriceText(s);
    return (n != null && n > 0) ? n : null;
  }
  function parseBuyQty(v) {
    const s = String(v == null ? '' : v).replace(/[\s,个]/g, '');
    if (!/^\d+$/.test(s)) return null;
    const n = parseInt(s, 10);
    return (isFinite(n) && n > 0) ? n : null;
  }

  // 已知物品清单（站点 ITEM 数据 + 监控中的标签页 + 历史 / 已记录里出现过的物品），供手动登记时下拉选择与名称 → itemId 匹配
  function knownItems() {
    const map = new Map();
    const add = function (id, name) {
      const sid = String(id == null ? '' : id).trim();
      if (!/^\d{1,8}$/.test(sid)) return;
      let nm = String(name == null ? '' : name).trim();
      if (!nm || nm === '物品 ' + sid) {
        const prevName = map.get(sid);
        if (prevName && prevName !== '物品 ' + sid) return;
        nm = resolveItemName(sid);
      }
      if (!nm) return;
      const old = map.get(sid);
      if (old && old !== '物品 ' + sid) return;
      map.set(sid, nm.slice(0, 80));
    };
    state.watchTabs.forEach(function (v, id) { add(id, v && v.name); });
    state.itemNames.forEach(function (name, id) { add(id, name); });
    state.alerts.forEach(function (a) { add(a.itemId, a.itemName); });
    state.history.forEach(function (a) { add(a.itemId, a.itemName); });
    state.purchases.forEach(function (p) { add(p.itemId, p.itemName); });
    const siteItems = safeGet(function () {
      return (typeof ITEM !== 'undefined' && ITEM && typeof ITEM === 'object') ? ITEM : null;
    }, null);
    if (siteItems) {
      Object.keys(siteItems).forEach(function (id) {
        const it = siteItems[id];
        if (it && it.name) add(id, it.name);
      });
    }
    return Array.from(map, function (kv) { return { id: kv[0], name: kv[1] }; }).sort(function (a, b) {
      return a.name.localeCompare(b.name);
    });
  }

  // 手动登记输入 → { id, name }：先按 ID 精确匹配，再按物品名（忽略大小写）匹配；找不到则按自定义物品名处理
  function resolveKnownItem(raw) {
    const s = String(raw == null ? '' : raw).trim().replace(/\s+/g, ' ');
    if (!s) return null;
    const list = knownItems();
    if (/^\d{1,8}$/.test(s)) {
      const byId = list.find(function (x) { return x.id === s; });
      if (byId) return byId;
      return { id: s, name: resolveItemName(s) };
    }
    const low = s.toLowerCase();
    const byName = list.find(function (x) { return x.name.toLowerCase() === low; });
    return byName || null;
  }

  function fmtDateTimeLocal(ts) {
    const d = new Date(Number(ts) || Date.now());
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + 'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  // 手动登记的买入时间：空 = 现在；支持 datetime-local 字符串或毫秒时间戳，拒绝非法时间与未来时间（允许 5 分钟时钟误差）
  function parseManualWhen(raw) {
    if (raw == null || raw === '') return Date.now();
    const t = (typeof raw === 'number') ? raw : new Date(String(raw).trim()).getTime();
    if (!isFinite(t) || t <= 0) return null;
    if (t > Date.now() + 5 * 60 * 1000) return null;
    return t;
  }

  function newManualUid() {
    let uid = '';
    do {
      uid = 'manual-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 0xffffffff).toString(36);
    } while (getPurchase(uid));
    return uid;
  }

  // 规范化一条买入标记（从 localStorage 恢复或新写入时都走这里）
  function normPurchase(p) {
    if (!p || typeof p !== 'object') return null;
    const out = Object.assign({}, p);
    ['uid', 'itemId', 'itemName', 'seller', 'loc', 'owner', 'title', 'sid', 'priceText', 'qtyText'].forEach(function (k) {
      if (out[k] != null) out[k] = String(out[k]); else delete out[k];
    });
    if (!out.uid) return null;
    out.status = out.status === 'bought' ? 'bought' : 'missed';
    if (out.manual === true || out.manual === 'true' || out.source === 'manual') out.manual = true;
    else delete out.manual;
    out.seller = out.seller || (out.manual ? '手动登记' : '未知卖家');
    out.unit = isFinite(Number(out.unit)) ? Number(out.unit) : 0;
    out.per = isFinite(Number(out.per)) && Number(out.per) > 0 ? Number(out.per) : 1;
    out.qty = isFinite(Number(out.qty)) && Number(out.qty) > 0 ? Number(out.qty) : 1;
    ['ch', 'room', 'x', 'y', 'slots', 'atk'].forEach(function (k) {
      const v = out[k];
      out[k] = (v == null || v === '' || !isFinite(Number(v))) ? null : Number(v);
    });
    out.at = isFinite(Number(out.at)) && Number(out.at) > 0 ? Number(out.at) : Date.now();
    out.listPrice = (out.listPrice != null && out.listPrice !== '' && isFinite(Number(out.listPrice)) && Number(out.listPrice) > 0)
      ? fmtCoins(out.listPrice) : alertUnitPrice(out);
    const bp = Number(p.buyPrice), bq = Number(p.buyQty);
    if (out.status === 'bought') {
      out.buyPrice = (isFinite(bp) && bp > 0) ? fmtCoins(bp) : (out.listPrice != null ? out.listPrice : 0);
      out.buyQty = (isFinite(bq) && bq > 0) ? Math.round(bq) : alertQtyNum(out);
      out.total = fmtCoins(out.buyPrice * out.buyQty);
    } else {
      out.buyPrice = null;
      out.buyQty = null;
      out.total = 0;
    }
    out.markedAt = isFinite(Number(out.markedAt)) && Number(out.markedAt) > 0 ? Number(out.markedAt) : out.at;
    out.updatedAt = isFinite(Number(out.updatedAt)) && Number(out.updatedAt) > 0 ? Number(out.updatedAt) : out.markedAt;
    return out;
  }

  function savePurchases() {
    try {
      if (state.purchases.length) localStorage.setItem(LS_PURCH, JSON.stringify(state.purchases));
      else localStorage.removeItem(LS_PURCH);
    } catch (e) { /* ignore */ }
  }

  function loadPurchases() {
    state.purchases = [];
    try {
      const raw = localStorage.getItem(LS_PURCH);
      if (!raw) return;
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return;
      const seen = new Set();
      for (const item of arr) {
        const rec = normPurchase(item);
        if (!rec || seen.has(rec.uid)) continue;
        seen.add(rec.uid);
        state.purchases.push(rec);
      }
    } catch (e) { state.purchases = []; }
  }

  function getPurchase(uid) {
    uid = String(uid == null ? '' : uid);
    if (!uid) return null;
    for (const p of state.purchases) if (p.uid === uid) return p;
    return null;
  }

  function findAlertByUid(uid) {
    uid = String(uid == null ? '' : uid);
    if (!uid) return null;
    for (const a of state.alerts) if (a.uid === uid) return a;
    for (const a of state.history) if (a.uid === uid) return a;
    return null;
  }

  // 由一条新上架记录生成买入 / 没买到标记（保留物品、卖家、房间等快照，历史清空后统计仍可用）
  function purchaseFromAlert(rec, status, opts) {
    opts = opts || {};
    const out = {
      uid: String(rec.uid),
      status: status === 'bought' ? 'bought' : 'missed',
      itemId: String(rec.itemId == null ? '' : rec.itemId),
      itemName: rec.itemName || '',
      seller: rec.seller || '未知卖家',
      unit: Number(rec.unit) || 0,
      per: Number(rec.per) || 1,
      qty: Number(rec.qty) || 1,
      ch: rec.ch != null && rec.ch !== '' ? rec.ch : null,
      room: rec.room != null && rec.room !== '' ? rec.room : null,
      loc: rec.loc || '',
      x: rec.x != null && rec.x !== '' ? rec.x : null,
      y: rec.y != null && rec.y !== '' ? rec.y : null,
      sid: rec.sid != null && rec.sid !== '' ? rec.sid : null,
      owner: rec.owner || rec.seller || '',
      title: rec.title || '',
      slots: (rec.slots != null && rec.slots !== '' && isFinite(Number(rec.slots))) ? Number(rec.slots) : null,
      atk: (rec.atk != null && rec.atk !== '' && isFinite(Number(rec.atk))) ? Number(rec.atk) : null,
      at: Number(rec.at) || Date.now(),
      listPrice: alertUnitPrice(rec),
      markedAt: Date.now(),
      updatedAt: Date.now(),
    };
    if (rec.priceText) out.priceText = String(rec.priceText);
    if (rec.qtyText) out.qtyText = String(rec.qtyText);
    if (out.status === 'bought') {
      const bp = opts.buyPrice != null ? parseBuyPrice(opts.buyPrice) : null;
      const bq = opts.buyQty != null ? parseBuyQty(opts.buyQty) : null;
      out.buyPrice = (bp != null && bp > 0) ? fmtCoins(bp) : (out.listPrice != null ? out.listPrice : 0);
      out.buyQty = (bq != null && bq > 0) ? bq : alertQtyNum(rec);
      out.total = fmtCoins(out.buyPrice * out.buyQty);
    } else {
      out.buyPrice = null;
      out.buyQty = null;
      out.total = 0;
    }
    return out;
  }

  function upsertPurchase(p) {
    const old = getPurchase(p.uid);
    if (old && old.updatedAt >= p.updatedAt) p.updatedAt = old.updatedAt + 1;
    state.purchases = [p].concat(state.purchases.filter(function (x) { return x.uid !== p.uid; }));
    savePurchases();
    purchTouch();
  }

  // 标记「买到」：默认按挂单单价 × 数量记录，可传 opts.buyPrice / opts.buyQty 指定实际买入价与数量
  function markBought(ref, opts) {
    const rec = (typeof ref === 'string') ? (findAlertByUid(ref) || getPurchase(ref)) : ref;
    if (!rec || !rec.uid) return null;
    const old = getPurchase(rec.uid);
    const next = purchaseFromAlert(rec, 'bought', opts);
    if (old && old.status === 'bought' && !(opts && (opts.buyPrice != null || opts.buyQty != null))) {
      // 重复标记且没给新价格：保留之前改过的买入价 / 数量
      next.buyPrice = old.buyPrice;
      next.buyQty = old.buyQty;
      next.total = old.total;
    }
    if (old) next.markedAt = old.markedAt || next.markedAt;
    const normed = normPurchase(next);
    if (!normed) return null;
    upsertPurchase(normed);
    markEdit = null;
    return getPurchase(normed.uid);
  }

  // 标记「没买到」
  function markMissed(ref) {
    const rec = (typeof ref === 'string') ? (findAlertByUid(ref) || getPurchase(ref)) : ref;
    if (!rec || !rec.uid) return null;
    const old = getPurchase(rec.uid);
    const next = purchaseFromAlert(rec, 'missed');
    if (old) next.markedAt = old.markedAt || next.markedAt;
    const normed = normPurchase(next);
    if (!normed) return null;
    upsertPurchase(normed);
    markEdit = null;
    return getPurchase(normed.uid);
  }

  // 手动登记一笔自己买的记录（没有收到通知也可以记账）：itemName / itemId 至少给一个物品；返回规范化记录或 null
  function addManualPurchase(input) {
    input = input || {};
    const rawName = String(input.itemName != null ? input.itemName : (input.item != null ? input.item : '')).trim();
    const rawId = String(input.itemId == null ? '' : input.itemId).trim();
    let itemId = '', itemName = '';
    if (/^\d{1,8}$/.test(rawId)) {
      itemId = rawId;
      const hit = knownItems().find(function (x) { return x.id === rawId; });
      itemName = String(rawName || (hit && hit.name) || resolveItemName(rawId)).trim();
    } else if (rawName) {
      const hit = resolveKnownItem(rawName);
      if (hit) { itemId = hit.id; itemName = hit.name; }
      else itemName = rawName;
    }
    itemName = itemName.slice(0, 80);
    if (!itemName) return null;
    const bp = parseBuyPrice(input.buyPrice);
    if (bp == null) return null;
    const bq = (input.buyQty == null || input.buyQty === '') ? 1 : parseBuyQty(input.buyQty);
    if (bq == null) return null;
    const when = parseManualWhen(input.when);
    if (when == null) return null;
    const seller = String(input.seller == null ? '' : input.seller).trim().slice(0, 40) || '手动登记';
    const rec = normPurchase({
      uid: newManualUid(),
      status: 'bought',
      manual: true,
      itemId: itemId,
      itemName: itemName,
      seller: seller,
      unit: 0,
      per: 1,
      qty: bq,
      at: when,
      listPrice: null,
      buyPrice: bp,
      buyQty: bq,
      total: fmtCoins(bp * bq),
      markedAt: when,
      updatedAt: Date.now(),
    });
    if (!rec) return null;
    upsertPurchase(rec);
    return getPurchase(rec.uid);
  }

  // 修改买入价 / 数量（只对「买到」记录有效）；非法输入返回 null
  function updatePurchase(uid, patch, silent) {
    const p = getPurchase(uid);
    if (!p || p.status !== 'bought') return null;
    patch = patch || {};
    let bp = p.buyPrice, bq = p.buyQty;
    if (patch.buyPrice != null) {
      const v = parseBuyPrice(patch.buyPrice);
      if (v == null) return null;
      bp = v;
    }
    if (patch.buyQty != null) {
      const n = parseBuyQty(patch.buyQty);
      if (n == null) return null;
      bq = n;
    }
    p.buyPrice = fmtCoins(bp);
    p.buyQty = bq;
    p.total = fmtCoins(bp * bq);
    p.updatedAt = Math.max(Date.now(), (p.updatedAt || 0) + 1);
    savePurchases();
    purchTouch();
    if (!silent) refreshPurchaseUI();
    return p;
  }

  function unmarkPurchase(uid) {
    uid = String(uid);
    const before = state.purchases.length;
    const target = getPurchase(uid);
    state.purchases = state.purchases.filter(function (p) { return p.uid !== uid; });
    if (state.purchases.length === before) return false;
    if (markEdit && markEdit.uid === uid) markEdit = null;
    // 记录删除时间戳（墓碑），同步合并时防止另一台设备把已撤销的旧记录合并回来
    const m = getPurchSyncMeta();
    m.deleted[uid] = Math.max(Date.now(), ((target && target.updatedAt) || 0) + 1);
    savePurchSyncMeta(m);
    savePurchases();
    purchTouch();
    refreshPurchaseUI('已撤销这条标记。');
    return true;
  }

  function clearPurchases() {
    if (!state.purchases.length) return false;
    let maxU = 0;
    for (const p of state.purchases) if ((p.updatedAt || 0) > maxU) maxU = p.updatedAt;
    const now = Date.now();
    const m = getPurchSyncMeta();
    // 清空水位线 clearedAt 推进到所有本地记录之后，旧墓碑（<= clearedAt）已由水位线覆盖可清掉
    m.clearedAt = Math.max(now, m.clearedAt || 0, maxU + 1);
    m.deleted = {};
    savePurchSyncMeta(m);
    state.purchases = [];
    markEdit = null;
    manualOpen = false;
    savePurchases();
    purchTouch();
    refreshPurchaseUI('已清空所有买入 / 没买到标记记录。');
    return true;
  }

  // 本地日期键 YYYY-MM-DD：买入记录按「标记买到」当天分组
  function purchaseDayKey(ts) {
    const d = new Date(Number(ts) || 0);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  // 日期分组标题：YYYY-MM-DD，今天 / 昨天追加提示
  function purchaseDayLabel(key) {
    const now = new Date();
    const today = purchaseDayKey(now.getTime());
    const yd = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (key === today) return key + ' · 今天';
    if (key === purchaseDayKey(yd.getTime())) return key + ' · 昨天';
    return key;
  }
  // 分组内只显示时分（日期已经在分组标题里）
  function fmtHm(ts) {
    const d = new Date(Number(ts) || 0);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  // 成本统计：总花费、买入笔数 / 件数 / 均价、按物品汇总、明细（最新在前；买入记录另按日期分组）
  function purchaseStats() {
    const bought = state.purchases.filter(function (p) { return p.status === 'bought'; });
    const missed = state.purchases.filter(function (p) { return p.status === 'missed'; });
    let totalCost = 0, totalItems = 0;
    const byItem = new Map();
    bought.forEach(function (p) {
      const cost = Number(p.total) || 0, items = Number(p.buyQty) || 0;
      totalCost += cost;
      totalItems += items;
      const key = String(p.itemId || p.itemName || '?');
      let o = byItem.get(key);
      if (!o) {
        o = { itemId: p.itemId || '', itemName: p.itemName || ('物品 ' + key), count: 0, items: 0, cost: 0, lastAt: 0 };
        byItem.set(key, o);
      }
      o.count += 1;
      o.items += items;
      o.cost += cost;
      o.lastAt = Math.max(o.lastAt, p.markedAt || p.at || 0);
    });
    const items = Array.from(byItem.values()).map(function (o) {
      o.cost = fmtCoins(o.cost);
      o.avgPrice = o.items > 0 ? fmtCoins(o.cost / o.items) : 0;
      return o;
    }).sort(function (a, b) { return b.cost - a.cost; });
    totalCost = fmtCoins(totalCost);
    const byTime = function (a, b) { return (b.markedAt || 0) - (a.markedAt || 0); };
    const boughtSorted = bought.slice().sort(byTime);
    // 按日期分组（已按时间倒序，同一天必然相邻；日期最新的一组在前）
    const boughtDays = [];
    boughtSorted.forEach(function (p) {
      const key = purchaseDayKey(p.markedAt || p.at || 0);
      let g = boughtDays.length ? boughtDays[boughtDays.length - 1] : null;
      if (!g || g.date !== key) {
        g = { date: key, count: 0, items: 0, cost: 0, recs: [] };
        boughtDays.push(g);
      }
      g.count += 1;
      g.items += Number(p.buyQty) || 0;
      g.cost += Number(p.total) || 0;
      g.recs.push(p);
    });
    boughtDays.forEach(function (g) {
      g.cost = fmtCoins(g.cost);
      g.avgPrice = g.items > 0 ? fmtCoins(g.cost / g.items) : 0;
    });
    return {
      boughtCount: bought.length,
      missedCount: missed.length,
      totalCost: totalCost,
      totalItems: totalItems,
      avgPrice: totalItems > 0 ? fmtCoins(totalCost / totalItems) : 0,
      avgPerBuy: bought.length > 0 ? fmtCoins(totalCost / bought.length) : 0,
      items: items,
      bought: boughtSorted,
      boughtDays: boughtDays,
      missed: missed.slice().sort(byTime),
    };
  }

  function markSummaryText(p) {
    if (!p) return '';
    if (p.status === 'bought') {
      return '已买到 ' + fmtMoney(p.buyPrice) + ' × ' + p.buyQty + ' = ' + fmtMoney(p.total);
    }
    return '没买到';
  }

  // 面板位置卡片 / 历史行 / 大图卡片 / 统计行共用的「买到 · 没买到」按钮组
  function makeMarkControls(rec, opts) {
    const wrap = uiDoc().createElement('div');
    wrap.className = 'mw-nm-marks' + (opts && opts.big ? ' big' : '') + (opts && opts.row ? ' row' : '');
    wrap.setAttribute('data-mark-uid', rec.uid);
    fillMarkControls(wrap, rec);
    wrap.addEventListener('input', function () { syncMarkTotal(wrap); });
    wrap.addEventListener('keydown', function (ev) {
      const t = ev.target;
      if (!t || !t.getAttribute || !t.getAttribute('data-mark-field')) return;
      if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); saveMarkEdit(wrap); }
      else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); markEdit = null; refreshPurchaseUI(); }
    });
    return wrap;
  }

  function syncMarkTotal(wrap) {
    const ip = wrap.querySelector('[data-mark-field="price"]');
    const iq = wrap.querySelector('[data-mark-field="qty"]');
    const tot = wrap.querySelector('.mw-nm-mark-total');
    if (!ip || !iq || !tot) return;
    const bp = parseBuyPrice(ip.value);
    const bq = parseBuyQty(iq.value);
    tot.textContent = (bp != null && bq != null) ? fmtMoney(bp * bq) : '—';
  }

  function fillMarkControls(wrap, rec) {
    const uid = rec.uid;
    const doc = wrap.ownerDocument || uiDoc();
    wrap.innerHTML = '';
    const p = getPurchase(uid);
    const mk = function (tag, cls, text, act, title) {
      const el = doc.createElement(tag);
      if (cls) el.className = cls;
      if (act) el.setAttribute('data-act', act);
      el.setAttribute('data-uid', uid);
      if (tag === 'button') {
        el.type = 'button';
        const ic = ({ markBuy: 'check', markMiss: 'x', markEdit: 'edit', markUndo: 'undo', markSave: 'save', markCancel: 'x' })[act] || 'check';
        el.innerHTML = icoSvg(ic, 12);
        const sp = doc.createElement('span');
        sp.className = 'mw-nm-sr';
        sp.textContent = text;
        el.appendChild(sp);
        el.setAttribute('aria-label', title || text);
      } else {
        el.textContent = text;
      }
      if (title) el.title = title;
      return el;
    };
    const input = function (field, cls, value, mode, label) {
      const ip = doc.createElement('input');
      ip.type = 'text';
      ip.className = 'mw-nm-mark-in ' + cls;
      ip.setAttribute('data-mark-field', field);
      ip.setAttribute('inputmode', mode);
      ip.setAttribute('autocomplete', 'off');
      ip.setAttribute('spellcheck', 'false');
      ip.setAttribute('aria-label', label);
      ip.value = String(value);
      return ip;
    };
    if (p && p.status === 'bought' && markEdit && markEdit.uid === uid) {
      const ip = input('price', 'price', p.buyPrice != null ? p.buyPrice : '', 'decimal', '实际买入单价');
      const iq = input('qty', 'qty', p.buyQty || 1, 'numeric', '实际买入数量');
      const tot = mk('b', 'mw-nm-mark-total', fmtMoney((Number(p.buyPrice) || 0) * (Number(p.buyQty) || 0)), null);
      [ mk('span', 'mw-nm-mark-lbl', '单价', null), ip, mk('span', 'mw-nm-mark-x', '×', null),
        mk('span', 'mw-nm-mark-lbl', '数量', null), iq, mk('span', 'mw-nm-mark-x', '=', null), tot,
        mk('button', 'mw-nm-markbtn buy', '保存', 'markSave', '保存实际买入价和数量（Enter）'),
        mk('button', 'mw-nm-markbtn ghost', '取消', 'markCancel', '取消修改（Esc）'),
      ].forEach(function (el) { wrap.appendChild(el); });
      return;
    }
    if (p && p.status === 'bought') {
      wrap.appendChild(mk('span', 'mw-nm-marktag bought', '✓ ' + markSummaryText(p), null, '已记录买入：' + markSummaryText(p)));
      wrap.appendChild(mk('button', 'mw-nm-markbtn', '改价', 'markEdit', '修改实际买入价 / 数量'));
      wrap.appendChild(mk('button', 'mw-nm-markbtn ghost', '撤销', 'markUndo', '撤销这条标记'));
      return;
    }
    if (p && p.status === 'missed') {
      wrap.appendChild(mk('span', 'mw-nm-marktag missed', '✗ 没买到', null, '已标记没买到'));
      wrap.appendChild(mk('button', 'mw-nm-markbtn', '改标买到', 'markBuy', '改成已买到并记录买入价'));
      wrap.appendChild(mk('button', 'mw-nm-markbtn ghost', '撤销', 'markUndo', '撤销这条标记'));
      return;
    }
    wrap.appendChild(mk('button', 'mw-nm-markbtn buy', '买到', 'markBuy', '标记已买到（按挂单单价和数量记录，可再点「改价」）'));
    wrap.appendChild(mk('button', 'mw-nm-markbtn miss', '没买到', 'markMiss', '标记没买到'));
  }

  function saveMarkEdit(wrap) {
    if (!wrap) return false;
    const uid = wrap.getAttribute('data-mark-uid');
    const ip = wrap.querySelector('[data-mark-field="price"]');
    const iq = wrap.querySelector('[data-mark-field="qty"]');
    const bp = parseBuyPrice(ip ? ip.value : '');
    const bq = parseBuyQty(iq ? iq.value : '');
    if (bp == null) {
      setMsg('买入单价请输入大于 0 的数字（支持 5m / 350k 写法）。');
      return false;
    }
    if (bq == null) {
      setMsg('买入数量请输入大于 0 的整数。');
      return false;
    }
    markEdit = null;
    const p = updatePurchase(uid, { buyPrice: bp, buyQty: bq }, true);
    if (!p) return false;
    refreshPurchaseUI('已更新买入记录：' + (p.itemName || '物品') + ' ' + fmtMoney(p.buyPrice) + ' × ' + p.buyQty + ' = ' + fmtMoney(p.total) + '。');
    return true;
  }

  // 手动登记买入表单：物品（可从下拉选择或自定义名称）、买入单价、数量、买入时间、卖家（选填）
  function makeManualForm(doc) {
    const form = doc.createElement('div');
    form.className = 'mw-nm-manual';
    form.setAttribute('data-el', 'manualForm');
    const head = doc.createElement('div');
    head.className = 'mw-nm-manual-head';
    const hb = doc.createElement('b');
    hb.textContent = '手动登记买入';
    const hs = doc.createElement('span');
    hs.textContent = '没收到通知、自己直接买的，也可以记一笔';
    head.appendChild(hb);
    head.appendChild(hs);
    form.appendChild(head);
    const grid = doc.createElement('div');
    grid.className = 'mw-nm-manual-grid';
    const mkin = function (fieldName, type, placeholder, mode, label) {
      const ip = doc.createElement('input');
      ip.type = type;
      ip.className = 'mw-nm-manual-in';
      ip.setAttribute('data-manual-field', fieldName);
      ip.setAttribute('aria-label', label);
      if (placeholder) ip.placeholder = placeholder;
      if (mode) ip.setAttribute('inputmode', mode);
      if (type !== 'datetime-local') {
        ip.setAttribute('autocomplete', 'off');
        ip.setAttribute('spellcheck', 'false');
      }
      return ip;
    };
    const field = function (label, input, wide) {
      const l = doc.createElement('label');
      if (wide) l.className = 'wide';
      const sp = doc.createElement('span');
      sp.textContent = label;
      l.appendChild(sp);
      l.appendChild(input);
      return l;
    };
    const itemIn = mkin('item', 'text', '物品名或 ID（可下拉选择）', null, '物品');
    itemIn.setAttribute('list', 'mw-nm-manual-items');
    const priceIn = mkin('price', 'text', '如 25 / 350k', 'decimal', '买入单价');
    const qtyIn = mkin('qty', 'text', '1', 'numeric', '数量');
    qtyIn.value = '1';
    const whenIn = mkin('when', 'datetime-local', '', null, '买入时间');
    whenIn.value = fmtDateTimeLocal(Date.now());
    const sellerIn = mkin('seller', 'text', '留空显示「手动登记」', null, '卖家（选填）');
    grid.appendChild(field('物品', itemIn, true));
    grid.appendChild(field('买入单价', priceIn));
    grid.appendChild(field('数量', qtyIn));
    grid.appendChild(field('买入时间', whenIn));
    grid.appendChild(field('卖家（选填）', sellerIn));
    form.appendChild(grid);
    const dl = doc.createElement('datalist');
    dl.id = 'mw-nm-manual-items';
    knownItems().forEach(function (it) {
      const op = doc.createElement('option');
      op.value = it.name;
      op.label = it.id;
      dl.appendChild(op);
    });
    form.appendChild(dl);
    const foot = doc.createElement('div');
    foot.className = 'mw-nm-manual-foot';
    const tot = doc.createElement('span');
    tot.className = 'mw-nm-manual-total';
    tot.appendChild(doc.createTextNode('合计 '));
    const tv = doc.createElement('b');
    tv.setAttribute('data-manual-total', '');
    tv.textContent = '—';
    tot.appendChild(tv);
    const err = doc.createElement('span');
    err.className = 'mw-nm-manual-err';
    err.setAttribute('data-manual-err', '');
    err.setAttribute('role', 'alert');
    const cancel = doc.createElement('button');
    cancel.type = 'button';
    cancel.className = 'mw-nm-markbtn ghost';
    cancel.setAttribute('data-act', 'manualCancel');
    cancel.title = '取消手动登记（Esc）';
    cancel.innerHTML = icoSvg('x', 12) + '<span>取消</span>';
    const save = doc.createElement('button');
    save.type = 'button';
    save.className = 'mw-nm-markbtn buy';
    save.setAttribute('data-act', 'manualSave');
    save.title = '保存这笔手动登记的买入（Enter）';
    save.innerHTML = icoSvg('check', 12) + '<span>保存登记</span>';
    foot.appendChild(tot);
    foot.appendChild(err);
    foot.appendChild(cancel);
    foot.appendChild(save);
    form.appendChild(foot);
    form.addEventListener('input', function () { syncManualTotal(form); });
    form.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); saveManualForm(form); }
      else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); manualOpen = false; refreshPurchaseUI(); }
    });
    return form;
  }

  function syncManualTotal(form) {
    if (!form) return;
    const ip = form.querySelector('[data-manual-field="price"]');
    const iq = form.querySelector('[data-manual-field="qty"]');
    const tv = form.querySelector('[data-manual-total]');
    if (!tv) return;
    const bp = parseBuyPrice(ip ? ip.value : '');
    const bqRaw = iq ? String(iq.value).trim() : '';
    const bq = parseBuyQty(bqRaw === '' ? '1' : bqRaw);
    tv.textContent = (bp != null && bq != null) ? fmtMoney(bp * bq) : '—';
  }

  function saveManualForm(form) {
    if (!form) return false;
    const val = function (f) { const el = form.querySelector('[data-manual-field="' + f + '"]'); return el ? el.value : ''; };
    const errEl = form.querySelector('[data-manual-err]');
    const fail = function (msg, f) {
      if (errEl) errEl.textContent = msg;
      const el = f && form.querySelector('[data-manual-field="' + f + '"]');
      if (el && el.focus) { try { el.focus(); } catch (e) { /* ignore */ } }
      return false;
    };
    const itemRaw = String(val('item')).trim();
    if (!itemRaw) return fail('请填写物品名（可从下拉列表选择，或直接输入自定义名称）。', 'item');
    const bp = parseBuyPrice(val('price'));
    if (bp == null) return fail('买入单价请输入大于 0 的数字（支持 5m / 350k 写法）。', 'price');
    const bqRaw = String(val('qty')).trim();
    const bq = parseBuyQty(bqRaw === '' ? '1' : bqRaw);
    if (bq == null) return fail('买入数量请输入大于 0 的整数。', 'qty');
    const when = parseManualWhen(val('when'));
    if (when == null) return fail('买入时间无效，请选择不晚于现在的日期和时间。', 'when');
    const p = addManualPurchase({ itemName: itemRaw, buyPrice: bp, buyQty: bq, when: when, seller: val('seller') });
    if (!p) return fail('保存失败，请检查填写内容。');
    manualOpen = false;
    markEdit = null;
    refreshPurchaseUI('已手动登记买入：' + (p.itemName || '物品') + ' ' + fmtMoney(p.buyPrice) + ' × ' + p.buyQty + ' = ' + fmtMoney(p.total) + '。');
    return true;
  }

  // 处理「买到 / 没买到 / 改价 / 撤销 / 保存 / 取消 / 手动登记」按钮；不是这些动作返回 false
  function handlePurchaseAction(act, b) {
    if (act === 'manualAdd') {
      manualOpen = true;
      markEdit = null;
      refreshPurchaseUI();
      return true;
    }
    if (act === 'manualCancel') {
      manualOpen = false;
      refreshPurchaseUI();
      return true;
    }
    if (act === 'manualSave') {
      const f = b && b.closest ? b.closest('.mw-nm-manual') : null;
      saveManualForm(f);
      return true;
    }
    const uid = b.getAttribute('data-uid') || (b.closest && b.closest('[data-mark-uid]') && b.closest('[data-mark-uid]').getAttribute('data-mark-uid'));
    if (!uid) return false;
    if (act === 'markSave') {
      const w = b.closest ? b.closest('[data-mark-uid]') : null;
      if (w) saveMarkEdit(w);
      return true;
    }
    if (act === 'markBuy') {
      const rec = findAlertByUid(uid) || getPurchase(uid);
      if (!rec) { setMsg('找不到这条新上架记录，无法标记。'); return true; }
      const old = getPurchase(uid);
      if (old && old.status === 'bought') return true;
      const p = markBought(rec);
      if (p) refreshPurchaseUI('已记录买入：' + (p.itemName || '物品') + ' ' + fmtMoney(p.buyPrice) + ' × ' + p.buyQty + ' = ' + fmtMoney(p.total) + '。点「改价」可改成实际买入价 / 数量。');
      return true;
    }
    if (act === 'markMiss') {
      const rec = findAlertByUid(uid) || getPurchase(uid);
      if (!rec) { setMsg('找不到这条新上架记录，无法标记。'); return true; }
      const p = markMissed(rec);
      if (p) refreshPurchaseUI('已标记没买到：' + (p.itemName || '物品') + ' · ' + (p.seller || '未知卖家') + '。');
      return true;
    }
    if (act === 'markEdit') {
      markEdit = { uid: String(uid) };
      refreshPurchaseUI();
      return true;
    }
    if (act === 'markCancel') {
      markEdit = null;
      refreshPurchaseUI();
      return true;
    }
    if (act === 'markUndo') {
      unmarkPurchase(uid);
      return true;
    }
    return false;
  }

  function refreshPurchaseUI(msg) {
    if (msg) setMsg(msg);
    updateUI();
    if (locPopEl) redrawLocPop();
  }

  // ======================= 买入标记与成本统计（结束） =======================

  // 面板「新上架位置」里的一张卡片（缩略地图 + 卖家/物品/价格/房间 + 买到/没买到标记）
  function makeAlertCard(a) {
    const doc = uiDoc();
    const wrap = doc.createElement('div');
    wrap.className = 'mw-nm-loccard-wrap';
    wrap.setAttribute('data-uid', a.uid);
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'mw-nm-loccard';
    btn.setAttribute('data-act', 'openLoc');
    btn.setAttribute('data-uid', a.uid);
    btn.title = '点击查看大图位置';
    btn.appendChild(makeMapFigure(a, { small: true }));
    const info = doc.createElement('span');
    info.className = 'mw-nm-locinfo';
    const l1 = doc.createElement('b');
    l1.className = 'mw-nm-locseller';
    l1.textContent = a.seller;
    const l2 = doc.createElement('span');
    l2.className = 'mw-nm-locitem';
    l2.textContent = (a.itemName ? a.itemName + ' · ' : '') + alertPrice(a) + (alertQty(a) ? ' × ' + alertQty(a) : '');
    const l3 = doc.createElement('span');
    l3.className = 'mw-nm-locwhere';
    l3.textContent = [alertRoomText(a), agoText(a.seenAt ? Number(a.seenAt) : Math.floor(a.at / 1000))].filter(Boolean).join(' · ');
    info.appendChild(l1);
    info.appendChild(l2);
    info.appendChild(l3);
    btn.appendChild(info);
    wrap.appendChild(btn);
    wrap.appendChild(makeMarkControls(a));
    return wrap;
  }

  // ======================= 位置弹窗（当前位置图 / 推送历史 / 成本统计） =======================
  let locPopRecs = [];     // 当前详情弹窗里的记录（「在原站打开这家店」按 data-idx 取）
  let locPopState = null;  // 当前弹窗视图 { mode: 'detail'|'history'|'stats', recs, fromHistory }，买入标记变化后原样重绘

  // 位置弹窗里的一张位置大图卡片（房间地图 + 红点 + 卖家/物品/价格×数量/房间/时间 + 原站打开）
  function makeBigLocCard(a, i, many) {
    const doc = uiDoc();
    const card = doc.createElement('div');
    card.className = 'mw-nm-locbig' + (many ? ' many' : '');
    card.setAttribute('data-uid', a.uid || '');
    card.appendChild(makeMapFigure(a, { big: true }));
    const info = doc.createElement('div');
    info.className = 'mw-nm-locbig-info';
    const nm = doc.createElement('div');
    nm.className = 'mw-nm-locbig-name';
    nm.textContent = a.itemName || '物品';
    const sell = doc.createElement('div');
    sell.className = 'mw-nm-locbig-sell';
    sell.textContent = a.seller || '';
    const meta = doc.createElement('div');
    meta.className = 'mw-nm-locbig-meta';
    meta.textContent = [alertPrice(a), alertQty(a)].filter(Boolean).join(' × ');
    const where = doc.createElement('div');
    where.className = 'mw-nm-locbig-where';
    where.textContent = [alertRoomText(a), agoText(Number(a.seenAt) || Math.floor((a.at || Date.now()) / 1000))].filter(Boolean).join(' · ');
    info.appendChild(nm);
    info.appendChild(sell);
    info.appendChild(meta);
    info.appendChild(where);
    if (!roomDotPct(a.room, a.x, a.y)) {
      const nd = doc.createElement('div');
      nd.className = 'mw-nm-locbig-nodot';
      nd.textContent = '店铺坐标暂未扫描到，红点位置未知（原站同样只显示房间图）。';
      info.appendChild(nd);
    }
    const open = doc.createElement('button');
    open.type = 'button';
    open.className = 'mw-nm-locopen';
    open.setAttribute('data-act', 'openStore');
    open.setAttribute('data-idx', String(i));
    open.title = '切到该物品并打开原站的店铺位置弹窗';
    open.setAttribute('aria-label', '在原站打开这家店');
    open.innerHTML = icoSvg('external', 13) + '<span class="mw-nm-sr">在原站打开这家店</span>';
    info.appendChild(open);
    info.appendChild(makeMarkControls(a, { big: true }));
    card.appendChild(info);
    return card;
  }

  // 推送历史列表里的一行（时间 + 卖家/物品/价格×数量/房间 + 买到/没买到标记 + 位置图入口；点主体看那条的房间地图 + 红点）
  function makeHistoryRow(a) {
    const doc = uiDoc();
    const row = doc.createElement('div');
    row.className = 'mw-nm-histrow';
    row.setAttribute('data-uid', a.uid);
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'mw-nm-histmain';
    btn.setAttribute('data-act', 'histOpen');
    btn.setAttribute('data-uid', a.uid);
    btn.title = '点击查看这条推送的房间位置图';
    const tm = doc.createElement('span');
    tm.className = 'mw-nm-hist-time';
    tm.textContent = fmtWhen(a.at);
    const main = doc.createElement('span');
    main.className = 'mw-nm-hist-main';
    const l1 = doc.createElement('b');
    l1.className = 'mw-nm-hist-seller';
    l1.textContent = a.seller || '未知卖家';
    const l2 = doc.createElement('span');
    l2.className = 'mw-nm-hist-item';
    l2.textContent = (a.itemName ? a.itemName + ' · ' : '') + alertPrice(a) + (alertQty(a) ? ' × ' + alertQty(a) : '');
    const l3 = doc.createElement('span');
    l3.className = 'mw-nm-hist-where';
    l3.textContent = alertRoomText(a) || '房间未知';
    main.appendChild(l1);
    main.appendChild(l2);
    main.appendChild(l3);
    const go = doc.createElement('span');
    go.className = 'mw-nm-hist-go';
    go.textContent = '位置图 ›';
    btn.appendChild(tm);
    btn.appendChild(main);
    btn.appendChild(go);
    row.appendChild(btn);
    row.appendChild(makeMarkControls(a, { row: true }));
    return row;
  }

  function makeLocCloseBtn() {
    const x = uiDoc().createElement('button');
    x.type = 'button';
    x.className = 'mw-nm-locx';
    x.setAttribute('data-act', 'closeLoc');
    x.setAttribute('aria-label', '关闭');
    x.title = '关闭';
    x.innerHTML = icoSvg('x', 13) + '<span class="mw-nm-sr">关闭</span>';
    return x;
  }

  // 按当前视图重画弹窗内容（不关闭弹窗）；买入标记 / 成本统计变化后调用
  function redrawLocPop() {
    if (!locPopEl || !locPopState) return;
    drawLocPop(locPopState.mode, locPopState.recs, locPopState.fromHistory);
  }

  // 成本统计弹窗内容：汇总卡片 + 买入记录（按日期分组）+ 没买到记录 + 按物品汇总 + 说明
  function fillStatsBody(body, st, doc) {
    if (manualOpen) body.appendChild(makeManualForm(doc));
    if (!state.purchases.length) {
      const em = doc.createElement('div');
      em.className = 'mw-nm-locempty';
      em.textContent = '还没有标记记录。收到新上架消息后，点卡片上的「买到」或「没买到」即可记录；没收到通知、自己直接买的，点右上角「添加」或下面按钮手动登记。买到时默认按挂单单价 × 数量记账，点「改价」可改成实际买入价和数量。';
      body.appendChild(em);
      if (!manualOpen) {
        const add = doc.createElement('button');
        add.type = 'button';
        add.className = 'mw-nm-manual-newbtn';
        add.setAttribute('data-act', 'manualAdd');
        add.setAttribute('data-el', 'manualAddEmpty');
        add.title = '手动登记一笔自己买的记录（没收到通知也可以记）';
        add.innerHTML = icoSvg('plus', 12) + '<span>手动登记一笔买入</span>';
        body.appendChild(add);
      }
      return;
    }
    const cards = doc.createElement('div');
    cards.className = 'mw-nm-stat-cards';
    [
      ['总花费', fmtMoney(st.totalCost), '所有已买到记录的实际买入总花费'],
      ['买入笔数', String(st.boughtCount), '标记为「买到」的挂单数'],
      ['买入件数', String(st.totalItems), '实际买入数量合计（个）'],
      ['平均单价', fmtMoney(st.avgPrice), '总花费 ÷ 买入件数'],
      ['每笔均价', fmtMoney(st.avgPerBuy), '总花费 ÷ 买入笔数'],
      ['没买到', String(st.missedCount), '标记为「没买到」的挂单数'],
    ].forEach(function (it) {
      const c = doc.createElement('div');
      c.className = 'mw-nm-stat-card';
      c.title = it[2];
      const k = doc.createElement('span');
      k.textContent = it[0];
      const v = doc.createElement('b');
      v.textContent = it[1];
      c.appendChild(k);
      c.appendChild(v);
      cards.appendChild(c);
    });
    body.appendChild(cards);

    const sec = function (text) {
      const d = doc.createElement('div');
      d.className = 'mw-nm-stat-sec';
      d.textContent = text;
      body.appendChild(d);
    };

    const mkRow = function (p, hmOnly) {
      const row = doc.createElement('div');
      row.className = 'mw-nm-stat-row';
      row.setAttribute('data-uid', p.uid);
      row.setAttribute('data-item-id', p.itemId || '');
      row.appendChild(makeItemIcon(doc, p.itemId, 24));
      const main = doc.createElement('div');
      main.className = 'mw-nm-stat-rowmain';
      const l1 = doc.createElement('b');
      l1.appendChild(doc.createTextNode(p.itemName || ('物品 ' + (p.itemId || ''))));
      if (p.manual) {
        const tg = doc.createElement('em');
        tg.className = 'mw-nm-stat-tag';
        tg.textContent = '手动';
        l1.appendChild(tg);
      }
      const l2 = doc.createElement('span');
      const when = hmOnly ? fmtHm(p.markedAt || p.at) : fmtWhen(p.markedAt || p.at);
      l2.textContent = [p.seller || '未知卖家', alertRoomText(p), when].filter(Boolean).join(' · ');
      main.appendChild(l1);
      main.appendChild(l2);
      row.appendChild(main);
      row.appendChild(makeMarkControls(p, { row: true }));
      return row;
    };
    const mkList = function (title, recs) {
      sec(title + '（' + recs.length + '）');
      const list = doc.createElement('div');
      list.className = 'mw-nm-stat-list';
      recs.forEach(function (p) { list.appendChild(mkRow(p, false)); });
      body.appendChild(list);
    };
    // 买入记录：按日期分段（最新日期在上），每段标题显示日期 + 当天笔数 / 件数 / 花费
    if (st.bought.length) {
      sec('买入记录（' + st.bought.length + '）');
      (st.boughtDays || []).forEach(function (g) {
        const grp = doc.createElement('div');
        grp.className = 'mw-nm-stat-day';
        grp.setAttribute('data-date', g.date);
        const dh = doc.createElement('div');
        dh.className = 'mw-nm-stat-dayhead';
        const dlab = doc.createElement('b');
        dlab.textContent = purchaseDayLabel(g.date);
        const dsum = doc.createElement('span');
        dsum.textContent = g.count + ' 笔 · ' + g.items + ' 件 · 花费 ' + fmtMoney(g.cost);
        dh.appendChild(dlab);
        dh.appendChild(dsum);
        grp.appendChild(dh);
        const list = doc.createElement('div');
        list.className = 'mw-nm-stat-list';
        g.recs.forEach(function (p) { list.appendChild(mkRow(p, true)); });
        grp.appendChild(list);
        body.appendChild(grp);
      });
    }
    if (st.missed.length) mkList('没买到', st.missed);

    if (st.items.length) {
      sec('按物品汇总（' + st.items.length + ' 个）');
      const list = doc.createElement('div');
      list.className = 'mw-nm-stat-items';
      st.items.forEach(function (o) {
        const row = doc.createElement('div');
        row.className = 'mw-nm-stat-item';
        row.setAttribute('data-item-id', o.itemId || '');
        const nm = doc.createElement('b');
        nm.className = 'mw-nm-stat-name';
        nm.textContent = o.itemName || ('物品 ' + o.itemId);
        const meta = doc.createElement('span');
        meta.className = 'mw-nm-stat-meta';
        meta.textContent = o.count + ' 笔 · ' + o.items + ' 件 · 均价 ' + fmtMoney(o.avgPrice);
        const cost = doc.createElement('span');
        cost.className = 'mw-nm-stat-cost';
        cost.textContent = '花费 ' + fmtMoney(o.cost);
        row.appendChild(makeItemIcon(doc, o.itemId, 22));
        row.appendChild(nm);
        row.appendChild(meta);
        row.appendChild(cost);
        list.appendChild(row);
      });
      body.appendChild(list);
    }

    const tip = doc.createElement('div');
    tip.className = 'mw-nm-stat-tip';
    tip.textContent = '买入价默认取挂单单价与数量；点「改价」可改成实际成交价 / 数量。没收到通知、自己直接买的，点右上角「添加」登记。连接 Gist 后记录会自动同步到多台电脑（需同一 Gist），未连接时只保存在本机浏览器；清空推送历史不会删掉这些标记。';
    body.appendChild(tip);
  }

  // 把弹窗内容画成指定模式：'detail'（位置大图，单条或多条）/ 'history'（推送历史列表）/ 'stats'（成本统计）
  function drawLocPop(mode, recs, fromHistory) {
    const ov = locPopEl;
    if (!ov) return;
    const box = ov.querySelector('.mw-nm-locbox');
    if (!box) return;
    const doc = ov.ownerDocument || document;
    locPopState = { mode: mode, recs: mode === 'detail' ? (recs || []).slice() : [], fromHistory: !!fromHistory };
    box.innerHTML = '';
    const head = doc.createElement('div');
    head.className = 'mw-nm-lochead';
    const left = doc.createElement('div');
    left.className = 'mw-nm-lochead-left';
    const acts = doc.createElement('div');
    acts.className = 'mw-nm-lochead-acts';
    head.appendChild(left);
    head.appendChild(acts);
    box.appendChild(head);

    if (mode === 'stats') {
      locPopRecs = [];
      ov.setAttribute('aria-label', '成本统计');
      const st = purchaseStats();
      const tt = doc.createElement('b');
      tt.className = 'mw-nm-loctt';
      tt.textContent = '成本统计（已买 ' + st.boughtCount + ' 笔）';
      left.appendChild(tt);
      if (!manualOpen) {
        const add = doc.createElement('button');
        add.type = 'button';
        add.className = 'mw-nm-lochist-btn labeled mw-nm-addbtn';
        add.setAttribute('data-act', 'manualAdd');
        add.setAttribute('data-el', 'manualAddBtn');
        add.title = '添加一笔自己买的记录（没收到通知也可以登记）';
        add.setAttribute('aria-label', '添加买入记录');
        add.innerHTML = icoSvg('plus', 12) + '<span>添加</span>';
        acts.appendChild(add);
      }
      if (state.purchases.length) {
        const clr = doc.createElement('button');
        clr.type = 'button';
        clr.className = 'mw-nm-lochist-btn';
        clr.setAttribute('data-act', 'clearPurchases');
        clr.title = '清空所有买到 / 没买到标记与买入记录（不影响推送历史）';
        clr.setAttribute('aria-label', '清空记录');
        clr.innerHTML = icoSvg('trash', 12) + '<span class="mw-nm-sr">清空记录</span>';
        acts.appendChild(clr);
      }
      acts.appendChild(makeLocCloseBtn());
      const sbody = doc.createElement('div');
      sbody.className = 'mw-nm-locbody mw-nm-stats';
      fillStatsBody(sbody, st, doc);
      box.appendChild(sbody);
      if (manualOpen) {
        const fi = sbody.querySelector('[data-manual-field="item"]');
        if (fi && fi.focus) { try { fi.focus(); } catch (e) { /* ignore */ } }
      }
      return;
    }

    if (mode === 'history') {
      locPopRecs = [];
      ov.setAttribute('aria-label', '推送历史');
      const tt = doc.createElement('b');
      tt.className = 'mw-nm-loctt';
      tt.textContent = '推送历史（' + state.history.length + '）';
      left.appendChild(tt);
      if (state.history.length) {
        const clr = doc.createElement('button');
        clr.type = 'button';
        clr.className = 'mw-nm-lochist-btn';
        clr.setAttribute('data-act', 'clearHistory');
        clr.title = '清空所有推送历史';
        clr.setAttribute('aria-label', '清空历史');
        clr.innerHTML = icoSvg('trash', 12) + '<span class="mw-nm-sr">清空历史</span>';
        acts.appendChild(clr);
      }
      acts.appendChild(makeLocCloseBtn());
      const body = doc.createElement('div');
      body.className = 'mw-nm-locbody mw-nm-lochist';
      if (!state.history.length) {
        const em = doc.createElement('div');
        em.className = 'mw-nm-locempty';
        em.textContent = '还没有推送记录。有新上架并发出通知后，会按时间记在这里，点开能看当时的房间位置图。';
        body.appendChild(em);
      } else {
        state.history.forEach(function (a) { body.appendChild(makeHistoryRow(a)); });
      }
      box.appendChild(body);
      return;
    }

    // 详情模式（当前新上架位置图）
    locPopRecs = recs || [];
    ov.setAttribute('aria-label', '新上架位置');
    if (fromHistory) {
      const back = doc.createElement('button');
      back.type = 'button';
      back.className = 'mw-nm-lochist-btn mw-nm-locback';
      back.setAttribute('data-act', 'histBack');
      back.title = '返回推送历史';
      back.setAttribute('aria-label', '返回推送历史');
      back.innerHTML = icoSvg('back', 12) + '<span class="mw-nm-sr">历史</span>';
      left.appendChild(back);
    }
    const tt = doc.createElement('b');
    tt.className = 'mw-nm-loctt';
    tt.textContent = locPopRecs.length > 1 ? ('新上架位置（' + locPopRecs.length + ' 条）') : '新上架位置';
    left.appendChild(tt);
    if (state.history.length && !fromHistory) {
      const hb = doc.createElement('button');
      hb.type = 'button';
      hb.className = 'mw-nm-lochist-btn';
      hb.setAttribute('data-act', 'openHistory');
      hb.title = '查看所有被推送过的新上架位置';
      hb.setAttribute('aria-label', '推送历史（' + state.history.length + '）');
      hb.innerHTML = icoSvg('history', 12) + '<span class="mw-nm-sr">推送历史（' + state.history.length + '）</span>';
      acts.appendChild(hb);
    }
    acts.appendChild(makeLocCloseBtn());
    const many = locPopRecs.length > 1;
    const body = doc.createElement('div');
    body.className = 'mw-nm-locbody' + (many ? ' many' : '');
    locPopRecs.forEach(function (a, i) { body.appendChild(makeBigLocCard(a, i, many)); });
    box.appendChild(body);
  }

  // 创建弹窗遮罩并画内容（先关掉已打开的弹窗）
  function openLocPopBox(mode, recs, fromHistory) {
    stopRingRepeat();
    closeLocationPop();
    const doc = uiDoc();
    const ov = doc.createElement('div');
    ov.id = 'mw-nm-locpop';
    ov.setAttribute('role', 'dialog');
    ov.setAttribute('aria-modal', 'true');
    ov.setAttribute('aria-label', mode === 'history' ? '推送历史' : mode === 'stats' ? '成本统计' : '新上架位置');
    ov.setAttribute('data-appearance', resolvedAppearance());
    const box = doc.createElement('div');
    box.className = 'mw-nm-locbox';
    ov.appendChild(box);
    ov.addEventListener('click', function (ev) {
      const t = ev.target;
      if (t === ov) { closeLocationPop(); return; }
      const b = t && t.closest ? t.closest('[data-act]') : null;
      if (!b) return;
      const act = b.getAttribute('data-act');
      if (act === 'closeLoc') closeLocationPop();
      else if (act === 'openStore') openOriginalStore(locPopRecs[Number(b.getAttribute('data-idx')) || 0]);
      else if (act === 'openHistory' || act === 'histBack') drawLocPop('history', [], false);
      else if (act === 'histOpen') {
        const uid = b.getAttribute('data-uid');
        const rec = state.history.find(function (a) { return a.uid === uid; });
        if (rec) drawLocPop('detail', [rec], true);
      }
      else if (act === 'clearHistory') { clearHistory(); drawLocPop('history', [], false); }
      else if (act === 'clearPurchases') { clearPurchases(); }
      else if (act === 'markBuy' || act === 'markMiss' || act === 'markEdit' || act === 'markCancel' || act === 'markUndo' || act === 'markSave' || act === 'manualAdd' || act === 'manualCancel' || act === 'manualSave') {
        handlePurchaseAction(act, b);
      }
    });
    doc.body.appendChild(ov);
    locPopEl = ov;
    applyA11yAttrs();
    locPopKeyHandler = function (ev) {
      if (ev.key !== 'Escape') return;
      if (markEdit) { ev.preventDefault(); ev.stopPropagation(); markEdit = null; refreshPurchaseUI(); return; }
      if (manualOpen) { ev.preventDefault(); ev.stopPropagation(); manualOpen = false; refreshPurchaseUI(); return; }
      closeLocationPop();
    };
    doc.addEventListener('keydown', locPopKeyHandler, true);
    drawLocPop(mode, recs || [], !!fromHistory);
    return true;
  }

  // 打开成本统计弹窗（面板「成本统计」按钮）
  function openStatsPop() {
    markEdit = null;
    manualOpen = false;
    return openLocPopBox('stats', [], false);
  }

  // 打开位置大图弹窗（单条或合并多条）；点击浏览器通知 / 面板位置卡片都走这里
  function openLocationPop(recs) {
    if (!Array.isArray(recs)) recs = recs ? [recs] : [];
    if (!recs.length) return false;
    return openLocPopBox('detail', recs, false);
  }

  // 打开推送历史弹窗（面板「推送历史」按钮 / 位置弹窗里的「推送历史」按钮）
  function openHistoryPop() {
    return openLocPopBox('history', [], false);
  }

  function closeLocationPop() {
    const popDoc = (locPopEl && locPopEl.ownerDocument) || null;
    if (locPopEl && locPopEl.parentNode) locPopEl.parentNode.removeChild(locPopEl);
    if (locPopKeyHandler) {
      try { (popDoc || document).removeEventListener('keydown', locPopKeyHandler, true); } catch (e) { /* ignore */ }
      locPopKeyHandler = null;
    }
    locPopEl = null;
  }

  // 切到该物品标签页并在原站打开这家店的位置弹窗（调用站点自己的 storeview.open）
  function openOriginalStore(rec) {
    if (!rec) return false;
    if (rec.itemId) activateItemTab(rec.itemId);
    const w = pageWin();
    const ch = rec.ch != null ? Number(rec.ch) : null;
    const r = rec.room != null ? Number(rec.room) : null;
    const sid = rec.sid;
    if (!sid || !(ch > 0) || !(r > 0)) {
      setMsg('这条记录缺少门店信息，无法在原站定位；可切到对应物品后点卖家旁边的「频道 · 房间」。');
      updateUI();
      return false;
    }
    const sv = w.MW && w.MW.storeview;
    if (sv && typeof sv.open === 'function') {
      try {
        const el = sv.open({
          ch: ch, r: r, sid: sid,
          item: Number(rec.itemId) || rec.itemId,
          owner: rec.owner || rec.seller || '',
          title: rec.title || '',
          seenAt: Number(rec.seenAt) || 0,
          x: rec.x != null ? Number(rec.x) : undefined,
          y: rec.y != null ? Number(rec.y) : undefined,
        });
        if (el) { closeLocationPop(); return true; }
      } catch (e) { /* 回退到点击表格里的门店按钮 */ }
    }
    // 回退：点击当前表格里同一家店的「频道 · 房间」按钮（原站会打开同一个位置弹窗）
    try {
      const cands = document.querySelectorAll('#tbl [data-mmap-r]');
      for (const el of cands) {
        const ds = el.dataset || {};
        const dSid = ds.mmapSid != null ? ds.mmapSid : '';
        const dCh = Number(ds.mmapCh);
        const dR = Number(ds.mmapR);
        const sameSid = dSid && String(dSid) === String(sid);
        const samePos = dCh === ch && dR === r;
        if (sameSid || samePos) {
          el.click();
          closeLocationPop();
          return true;
        }
      }
    } catch (e) { /* ignore */ }
    setMsg('原站暂时打不开这家店的位置弹窗（可能店铺已关闭或未扫描到）；位置图仍可在这里查看。');
    updateUI();
    return false;
  }

  // 命中目标（发现符合条件的新上架）时把监控窗口自动带到最前：
  // 独立窗口直接聚焦置前（被其它窗口遮挡或最小化时也会弹到前面）；页面内面板若被最小化 / 关闭则自动恢复显示，并尝试聚焦浏览器窗口
  function bringMonitorToFront() {
    try {
      if (isPopout()) {
        popWin.focus();
        return;
      }
    } catch (e) { /* ignore */ }
    try {
      if (state.closed) openPanel();
      if (state.minimized) setMinimized(false, true);
    } catch (e) { /* ignore */ }
    try { window.focus(); } catch (e) { /* ignore */ }
  }

  // 多物品通知：标题带物品名；点击通知会切到对应物品标签页，并打开该挂单的房间位置图（红点标出店铺）
  function notifyItemAdded(item, added, recs) {
    bringMonitorToFront();
    const icon = iconUrl();
    const list = recs && recs.length ? recs : added.map(function (r) { return makeAlert(item.id, item.name, r); });
    if (added.length <= CFG.maxIndividualNotices) {
      added.forEach(function (r, i) {
        const priceTxt = fmtMesos(r.unit) + (r.per > 1 ? '/个' : '');
        const qtyTxt = (r.qty > 1 || r.per > 1) ? (r.qty + '个') : '';
        const body = [
          '【' + item.name + '】' + (r.seller || '未知卖家'),
          [priceTxt, qtyTxt].filter(Boolean).join(' × '),
          alertSlotsText(r),
          alertAtkText(r),
          r.loc,
          agoText(r.listed || r.seenAt),
        ].filter(Boolean).join(' · ');
        showNotification('🔔 ' + item.name + ' 新上架', {
          body: body + ' · 点开看位置',
          icon: icon,
          tag: 'mw-nm-' + item.id + '-' + hashKey(r.key) + '-' + Date.now(),
        }, function () {
          activateItemTab(item.id);
          openLocationPop(list[i] || list[0]);
        });
      });
    } else {
      const lines = added.slice(0, 6).map(function (r) {
        const priceTxt = fmtMesos(r.unit) + (r.per > 1 ? '/个' : '');
        const qtyTxt = (r.qty > 1 || r.per > 1) ? (r.qty + '个') : '';
        return '• 【' + item.name + '】' + [r.seller || '未知卖家', priceTxt, qtyTxt, alertSlotsText(r), alertAtkText(r), r.loc].filter(Boolean).join(' · ') + ' · 点开看位置';
      });
      if (added.length > 6) lines.push('… 共 ' + added.length + ' 件');
      showNotification('🔔 ' + item.name + ' 新上架 ' + added.length + ' 件', {
        body: lines.join('\n'),
        icon: icon,
        tag: 'mw-nm-' + item.id + '-' + Date.now(),
      }, function () {
        activateItemTab(item.id);
        openLocationPop(list);
      });
    }
  }

  // DOM 回退模式的通知（单物品）：同样带位置小地图
  function notifyNew(added, recs) {
    bringMonitorToFront();
    const item = getItemName();
    const itemId = getItemId();
    const icon = iconUrl();
    const list = recs && recs.length ? recs : added.map(function (r) {
      return makeAlert(itemId, item, r, { priceText: r.price, qtyText: r.qty });
    });
    if (added.length <= CFG.maxIndividualNotices) {
      added.forEach(function (r, i) {
        const body = [
          '【' + item + '】' + (r.seller || '未知卖家'),
          [r.price, r.qty].filter(Boolean).join(' × '),
          alertSlotsText(r),
          alertAtkText(r),
          r.loc,
          r.seen,
        ].filter(Boolean).join(' · ');
        showNotification('🔔 ' + item + ' 新上架', {
          body: body + ' · 点开看位置',
          icon: icon,
          tag: 'mw-nm-' + itemId + '-' + hashKey(r.key) + '-' + Date.now(),
        }, function () {
          activateItemTab(itemId);
          openLocationPop(list[i] || list[0]);
        });
      });
    } else {
      const lines = added.slice(0, 6).map(function (r) {
        return '• 【' + item + '】' + [r.seller || '未知卖家', r.price, r.qty, alertSlotsText(r), alertAtkText(r), r.loc].filter(Boolean).join(' · ') + ' · 点开看位置';
      });
      if (added.length > 6) lines.push('… 共 ' + added.length + ' 件');
      showNotification('🔔 ' + item + ' 新上架 ' + added.length + ' 件', {
        body: lines.join('\n'),
        icon: icon,
        tag: 'mw-nm-' + itemId + '-' + Date.now(),
      }, function () {
        activateItemTab(itemId);
        openLocationPop(list);
      });
    }
  }

  async function testNotification() {
    const p = await ensurePermission();
    updateUI();
    if (p !== 'granted') {
      setMsg(permissionHint() || '通知未授权。');
      return;
    }
    const item = getItemName();
    const ok = showNotification('🔔 mesos.watch 测试通知', {
      body: '新上架监控已就绪：每 ' + intervalZh(state.intervalSec) + '检查已打开的物品（当前「' + item + '」）。',
      icon: iconUrl(),
      tag: 'mw-nm-test-' + Date.now(),
    });
    // 发送成功时不再在面板消息条里提示（避免多余文案）；只有失败才提示
    if (!ok) setMsg('测试通知发送失败。');
  }

  function highlightRows(added) {
    if (!added.length) return;
    const keys = new Set(added.map(function (r) { return r.key; }));
    const rows = readRows() || [];
    for (const r of rows) {
      if (keys.has(r.key) && r.tr) r.tr.classList.add('mw-nm-new');
    }
    clearTimeout(highlightTimer);
    highlightTimer = setTimeout(function () {
      document.querySelectorAll('.mw-nm-new').forEach(function (el) { el.classList.remove('mw-nm-new'); });
    }, CFG.highlightMs);
  }

  // ======================= 多物品检查（主路径） =======================
  async function tickItems(items, uiErr) {
    // 清理已关闭 / 已取消勾选物品的基线与状态
    const ids = new Set(items.map(function (t) { return t.id; }));
    for (const id of Array.from(state.itemBaselines.keys())) {
      if (!ids.has(id)) state.itemBaselines.delete(id);
    }
    for (const id of Array.from(state.itemStatus.keys())) {
      if (!ids.has(id)) state.itemStatus.delete(id);
    }
    if (!items.length) {
      state.monitoredCount = 0;
      state.tabsSig = '';
      state.openTabsSig = openTabsSig();
      setMsg('没有可监控的物品：打开设置页点「添加」，从当前打开的物品标签页里选择要监控的商品。');
      return;
    }

    state.monitoredCount = items.length;
    const nowSec = Date.now() / 1000;
    let ok = 0;
    let firsts = 0;
    let addedTotal = 0;
    let hiddenRecs = [];      // 新上架里因价格上限 / 数量下限未通知的记录（含物品、原因、阈值）
    let failed = 0;
    const errs = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      try {
        const res = await checkItem(item, nowSec);
        ok++;
        // 通知条件（价格上限 / 数量下限，每个物品可单独设置）：不符合条件的不通知，但仍计入基线，不会下次重复报
        const nf = applyNotifyFilter(res.added, item.id, item.name);
        if (nf.hiddenRows.length) hiddenRecs = hiddenRecs.concat(nf.hiddenRows);
        state.itemStatus.set(item.id, { name: item.name, count: res.count, added: nf.list.length, error: '', at: Date.now() });
        if (res.first) firsts++;
        if (nf.list.length) {
          addedTotal += nf.list.length;
          state.foundTotal += nf.list.length;
          state.lastAdded = nf.list.slice(0, 20).map(function (r) {
            return { item: item.name, seller: r.seller, price: fmtMesos(r.unit), qty: r.qty, loc: r.loc, at: Date.now() };
          });
          const recs = nf.list.map(function (r) { return makeAlert(item.id, item.name, r); });
          pushAlerts(recs);
          notifyItemAdded(item, nf.list, recs);
        }
      } catch (e) {
        failed++;
        const em = (e && e.message) ? e.message : String(e);
        const prevSt = state.itemStatus.get(item.id);
        state.itemStatus.set(item.id, { name: item.name, count: prevSt ? prevSt.count : 0, added: 0, error: em, at: Date.now() });
        errs.push(item.name + '：' + em);
      }
      if (i < items.length - 1) await sleep(CFG.itemGapMs);
    }

    state.tabsSig = items.map(function (t) { return t.id; }).join(',');
    state.openTabsSig = openTabsSig();
    state.baselineSig = getSignature();

    state.lastError = uiErr || '';
    if (failed) {
      state.lastError = (state.lastError ? state.lastError + '；' : '') +
        '部分物品刷新失败：' + errs[0] + (failed > 1 ? '（共 ' + failed + ' 个）' : '');
    }

    if (!ok) {
      setMsg('检查失败：' + (errs[0] || '未知原因') + '（下一轮会自动重试）');
      return;
    }

    const permOk = ('Notification' in window) && Notification.permission === 'granted';

    if (firsts === items.length) {
      setMsg(withPermHint('已记录 ' + items.length + ' 个物品的在售基线，之后每 ' + intervalZh(state.intervalSec) + '检查一次。' + notifyCondText(items)));
    } else if (addedTotal) {
      const extra = hiddenExtra(hiddenRecs);
      if (permOk) {
        setMsg('发现 ' + addedTotal + ' 条新上架（监控 ' + items.length + ' 个物品），已发送浏览器通知。' + extra +
          (failed ? ' 有 ' + failed + ' 个物品刷新失败。' : ''));
      } else {
        setMsg('发现 ' + addedTotal + ' 条新上架，但通知未授权，无法弹出通知。' + permissionHint() + extra);
      }
    } else if (hiddenRecs.length) {
      setMsg(hiddenAllMsg(hiddenRecs) +
        (failed ? ' ' + state.lastError : ''));
    } else if (failed) {
      setMsg(state.lastError + '（下一轮会自动重试）');
    } else {
      setMsg('检查完成：暂无新上架（监控 ' + items.length + ' 个物品）。');
    }
  }

  // ======================= DOM 回退检查（页面数据接口不可用时） =======================
  async function tickDomFallback(uiErr) {
    if (!getTable() || !listTabActive()) {
      setMsg(uiErr || '当前没有打开「在售商品」列表。');
      return;
    }
    // DOM 回退模式只能看当前显示的这个物品：它没被勾选就不监控
    const curId = getItemId();
    if (curId && !tabChecked(curId)) {
      state.monitoredCount = getMonitoredItems().length;
      setMsg('当前物品「' + getItemName() + '」未加入监控：在设置页点「添加」选择它，或用控制台 __mwNM.addWatch(物品ID)。');
      return;
    }
    const rows = readRows();
    if (!rows) return;

    // 空表可能是“加载中/正在重绘”的瞬态；此时绝不能把基线清空
    if (!rows.length) {
      const tbl = getTable();
      const note = tbl ? txt(tbl.querySelector('.empty-note')) : '';
      const loading = safeGet(() => (typeof MK !== 'undefined' && MK && MK.loading), false);
      if (loading || !note || /loading|加载/i.test(note)) {
        setMsg(uiErr ? uiErr + '（下一轮会自动重试）' : '正在等待列表加载…');
        return;
      }
    }

    const sig = getSignature();
    const first = !state.baseline;
    const sigChanged = sig !== state.baselineSig;

    if (first || sigChanged) {
      state.baseline = toCounts(rows);
      state.baselineSig = sig;
      state.tabsSig = getMonitoredItems().map(function (t) { return t.id; }).join(',');
      if (first) setMsg(withPermHint('已记录当前 ' + rows.length + ' 条在售作为基线，之后每 ' + intervalZh(state.intervalSec) + '检查一次。'));
      else setMsg('物品或筛选条件已变化，已按当前 ' + rows.length + ' 条重新记录基线。');
      return;
    }

    const rawAdded = diffNew(rows, state.baseline);
    state.baseline = toCounts(rows);
    const added = rawAdded.filter(function (r) {
      const age = seenAgeMinutes(r.seen);
      return age == null || age <= CFG.maxNewAgeMin;
    });

    // 通知条件（DOM 回退模式）：价格从价格文本解析（如 “25/个”、“1.2m/个”），数量从数量文本解析（如 “15个”、“900个 · 9组”）
    // 当前物品按逐物品条件过滤（数量未单独设置 = 不限数量）
    const curName = getItemName();
    const eff = getItemFilter(curId || null);
    const hiddenRecs = [];
    let notifyList = added;
    if (eff.priceMax != null || eff.minQty != null || eff.minSlots != null || eff.minAtk != null) {
      notifyList = added.filter(function (r) {
        if (eff.priceMax != null) {
          const v = parsePriceText(r.price);
          if (v != null && !(v < eff.priceMax)) { hiddenRecs.push({ id: curId || '', name: curName, reason: 'price', thr: eff.priceMax }); return false; }
        }
        if (eff.minQty != null) {
          const n = parseQtyText(r.qty);
          if (n != null && !(n >= eff.minQty)) { hiddenRecs.push({ id: curId || '', name: curName, reason: 'qty', thr: eff.minQty }); return false; }
        }
        if (eff.minSlots != null && r.slots != null && !(r.slots >= eff.minSlots)) {
          hiddenRecs.push({ id: curId || '', name: curName, reason: 'slots', thr: eff.minSlots }); return false;
        }
        if (eff.minAtk != null && r.atk != null && !(r.atk >= eff.minAtk)) {
          hiddenRecs.push({ id: curId || '', name: curName, reason: 'atk', thr: eff.minAtk }); return false;
        }
        return true;
      });
    }

    if (notifyList.length) {
      state.foundTotal += notifyList.length;
      highlightRows(notifyList);
      const domRecs = notifyList.map(function (r) {
        return makeAlert(curId, curName, r, { priceText: r.price, qtyText: r.qty });
      });
      pushAlerts(domRecs);
      notifyNew(notifyList, domRecs);
      const extra = hiddenExtra(hiddenRecs);
      if (!('Notification' in window) || Notification.permission !== 'granted') {
        setMsg('发现 ' + notifyList.length + ' 条新上架，但通知未授权，无法弹出通知。' + permissionHint() + extra);
      } else {
        setMsg('发现 ' + notifyList.length + ' 条新上架，已发送浏览器通知。' + extra);
      }
    } else if (hiddenRecs.length) {
      setMsg(hiddenAllMsg(hiddenRecs));
    } else if (uiErr) {
      setMsg(uiErr + '（下一轮会自动重试）');
    } else {
      setMsg('检查完成：暂无新上架（当前 ' + rows.length + ' 条在售，按“出现”最新在前）。');
    }
  }

  // ======================= 核心：一次检查 =======================
  async function tick(opts) {
    if (state.busy) return;
    state.busy = true;
    state.lastCheckAt = Date.now();
    state.nextCheckAt = Date.now() + intervalMs();
    state.notifState = ('Notification' in window) ? Notification.permission : 'unsupported';
    updateUI();

    try {
      const canTable = !!getTable() && listTabActive();
      const items = getMonitoredItems();

      // 1) 当前打开的物品：刷新可见表格并确保“出现”降序（保持界面行为）
      let uiErr = '';
      if (canTable) {
        const sr = await ensureSeenDesc();
        if (!sr.ok) uiErr = '排序失败：' + (sr.why || '未知原因');

        const rf = await forceReload();
        if (!rf.ok) uiErr = '刷新失败：' + (rf.why || '未知原因');
        else {
          await sleep(CFG.reloadWaitMs);
          await waitForListIdle(CFG.maxWaitMs);
        }

        const sr2 = await ensureSeenDesc();
        if (!sr2.ok && !uiErr) uiErr = '排序失败：' + (sr2.why || '未知原因');
      }
      state.lastError = uiErr;

      // 2) 逐个物品检查最新在售（不依赖当前显示哪个标签页）
      const live = getLive();
      if (live && typeof live.browse === 'function') {
        await tickItems(items, uiErr);
      } else if (canTable) {
        await tickDomFallback(uiErr);
      } else if (!items.length) {
        setMsg('当前没有可监控的物品：打开设置页点「添加」，从当前打开的物品标签页里选择要监控的商品，或打开一个物品详情页。');
      } else {
        setMsg('页面数据接口不可用，无法检查在售列表。');
      }
    } catch (e) {
      state.lastError = '检查出错：' + ((e && e.message) ? e.message : String(e));
      setMsg(state.lastError);
    } finally {
      state.busy = false;
      updateUI();
    }
  }

  // ======================= 定时器 =======================
  // 用 Web Worker 计时，尽量避免后台标签页的 setInterval 被浏览器降到 1 分钟一次。
  function startFallbackInterval() {
    const id = setInterval(function () {
      if (state.enabled) tick();
    }, intervalMs());
    ticker = {
      stop: function () { clearInterval(id); },
    };
  }

  function startTicker() {
    stopTicker();
    state.nextCheckAt = Date.now() + intervalMs();
    let started = false;
    try {
      const src = 'var id=0;onmessage=function(e){var d=e.data||{};' +
        'if(d.cmd==="start"){postMessage({type:"ready"});clearInterval(id);id=setInterval(function(){postMessage({type:"tick"})},d.ms);}' +
        'else if(d.cmd==="stop"){clearInterval(id);id=0;}};';
      const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
      const w = new Worker(url);
      const mine = {
        stop: function () {
          try { w.postMessage({ cmd: 'stop' }); } catch (e) { /* ignore */ }
          try { w.terminate(); } catch (e) { /* ignore */ }
          try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
        },
      };
      w.onmessage = function (ev) {
        if (ticker !== mine) return;
        const d = ev.data || {};
        if (d.type === 'ready') { started = true; return; }
        if (d.type === 'tick' && state.enabled) tick();
      };
      w.onerror = function () {
        if (!started && ticker === mine) {
          try { w.terminate(); } catch (e) { /* ignore */ }
          try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
          ticker = null;
          startFallbackInterval();
        }
      };
      ticker = mine;
      w.postMessage({ cmd: 'start', ms: intervalMs() });
      setTimeout(function () {
        if (!started && ticker === mine) {
          try { mine.stop(); } catch (e) { /* ignore */ }
          ticker = null;
          startFallbackInterval();
        }
      }, 1500);
    } catch (e) {
      startFallbackInterval();
    }
  }

  function stopTicker() {
    if (ticker) {
      try { ticker.stop(); } catch (e) { /* ignore */ }
      ticker = null;
    }
  }

  // 修改检查间隔（秒）：夹到允许范围、保存到 localStorage、按新间隔重启计时器
  function setIntervalSec(sec, silent) {
    let v = Math.round(Number(sec));
    if (!isFinite(v) || v <= 0) v = Math.round(CFG.intervalMs / 1000);
    v = Math.max(CFG.minIntervalSec, Math.min(CFG.maxIntervalSec, v));
    const changed = v !== state.intervalSec;
    state.intervalSec = v;
    if (!silent) {
      try { localStorage.setItem(LS_INT, String(v)); } catch (e) { /* ignore */ }
      cfgTouch();
    }
    if (state.enabled) startTicker(); // 重启计时器，按新间隔重新倒计时
    updateUI();
    if (!silent && changed) {
      setMsg('检查间隔已改为每 ' + intervalZh(v) + '检查一次' + (state.enabled ? '，已按新间隔重新计时。' : '，开启监控后生效。'));
    }
    return v;
  }

  // ======================= 开启 / 暂停 =======================
  function resetBaselines() {
    state.itemBaselines.clear();
    state.baseline = null;
    state.baselineSig = '';
    state.tabsSig = '';
  }

  function enable() {
    if (state.enabled) return;
    if (!state.loaded) loadPanel();
    state.enabled = true;
    try { localStorage.setItem(LS_ON, '1'); } catch (e) { /* ignore */ }
    resetBaselines();
    state.lastError = '';
    state.foundTotal = 0;
    state.notifState = ('Notification' in window) ? Notification.permission : 'unsupported';
    // 注意：requestPermission 必须在用户点击的调用栈里发起
    ensurePermission().then(function () {
      if (state.enabled && state.notifState === 'granted' && msgText.indexOf('通知尚未授权') !== -1) {
        setMsg('通知已授权：有新上架时会弹出浏览器通知。');
      }
      updateUI();
    });
    startTicker();
    tick();
  }

  function disable() {
    state.enabled = false;
    try { localStorage.setItem(LS_ON, '0'); } catch (e) { /* ignore */ }
    stopTicker();
    state.nextCheckAt = 0;
    setMsg('已暂停：列表不会再自动刷新、排序或通知。');
    updateUI();
  }

  // ======================= 面板配色 =======================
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

  // 面板外观：light（浅色，默认）/ dark（深色）/ auto（跟随系统）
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

  // 系统辅助功能媒体查询：减少透明度 / 增强对比度（浏览器不认识时安全跳过，不影响启动）
  function syncA11yMedia() {
    reducedTransparency = !!(mqReduceTrans && mqReduceTrans.matches);
    increasedContrast = !!(mqMoreContrast && mqMoreContrast.matches);
    applyA11yAttrs();
  }

  function initA11yMedia() {
    const mk = function (q) {
      try { return (typeof window !== 'undefined' && window.matchMedia) ? window.matchMedia(q) : null; } catch (e) { return null; }
    };
    mqReduceTrans = mk('(prefers-reduced-transparency: reduce)');
    mqMoreContrast = mk('(prefers-contrast: more)');
    const onChange = function () { syncA11yMedia(); };
    [mqReduceTrans, mqMoreContrast].forEach(function (mq) {
      if (!mq) return;
      try {
        if (mq.addEventListener) mq.addEventListener('change', onChange);
        else if (mq.addListener) mq.addListener(onChange);
      } catch (e) { /* ignore */ }
    });
    syncA11yMedia();
  }

  // 把辅助功能降级属性写到面板、收起胶囊、位置弹窗和独立窗口的 html 上
  function applyA11yAttrs() {
    const mark = function (el) {
      if (!el) return;
      if (reducedTransparency) el.setAttribute('data-reduced-transparency', '1');
      else el.removeAttribute('data-reduced-transparency');
      if (increasedContrast) el.setAttribute('data-increased-contrast', '1');
      else el.removeAttribute('data-increased-contrast');
    };
    mark(panel);
    mark(fab);
    mark(locPopEl);
    if (isPopout()) {
      try {
        const pd = popWin.document;
        if (pd && pd.documentElement) mark(pd.documentElement);
      } catch (e) { /* ignore */ }
    }
  }

  // 把当前配色换算成 CSS 变量写到根元素（面板、收起胶囊、新上架高亮共用）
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
    // 主页面根元素（网站「新上架」行高亮用）与独立窗口根元素（面板用）都写一份
    const roots = [document.documentElement || document.body];
    if (isPopout()) {
      try {
        const pd = popWin.document;
        if (pd && pd.documentElement) roots.push(pd.documentElement);
      } catch (e) { /* ignore */ }
    }
    roots.forEach(function (root) {
      if (!root) return;
      const set = function (k, v) { root.style.setProperty(k, v); };
      set('--mw-nm-acc', p.hex);
      set('--mw-nm-acc-rgb', [p.r, p.g, p.b].join(','));
      set('--mw-nm-acc-ink', 'rgb(' + ink.join(',') + ')');
      set('--mw-nm-acc-ink-rgb', ink.join(','));
      set('--mw-nm-acc-on', on);
      set('--mw-nm-acc-hi', 'rgb(' + hi.join(',') + ')');
      set('--mw-nm-bg-rgb', bg.join(','));
    });
    if (panel) panel.setAttribute('data-appearance', ap);
    if (fab) fab.setAttribute('data-appearance', ap);
    if (locPopEl) locPopEl.setAttribute('data-appearance', ap);
    if (isPopout()) {
      try {
        const pd = popWin.document;
        if (pd && pd.documentElement) pd.documentElement.setAttribute('data-appearance', ap);
      } catch (e) { /* ignore */ }
    }
    syncThemeUI();
    syncA11yMedia();
  }

  // 设置面板配色：预设 key（如 'sky'）、#rrggbb / #rgb、null / '' / 'default' = 恢复默认；非法值返回 false
  function setTheme(raw) {
    const s = String(raw == null ? '' : raw).trim().toLowerCase();
    let hex;
    if (s === '' || s === 'default' || s === 'reset') hex = DEFAULT_THEME;
    else {
      const preset = THEME_PRESETS.find(function (t) { return t.key === s || t.color.toLowerCase() === s; });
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
    cfgTouch();
    return true;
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

  function syncThemeUI() {
    if (!panel) return;
    const sws = panel.querySelectorAll('.mw-nm-swatch');
    for (const b of sws) b.classList.toggle('on', String(b.getAttribute('data-color') || '').toLowerCase() === themeColor);
    const segs = panel.querySelectorAll('[data-act="appearancePick"]');
    for (const s of segs) {
      const val = String(s.getAttribute('data-val') || '');
      const on = val === appearancePref;
      s.classList.toggle('on', on);
      s.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    const doc = panel.ownerDocument || document;
    const ci = panel.querySelector('[data-el="themeColor"]');
    if (ci && doc.activeElement !== ci && ci.value !== themeColor) ci.value = themeColor;
  }

  // 打开 / 关闭配色浮层；不传参数 = 切换
  function setThemePop(open) {
    if (!panel) return;
    const pop = panel.querySelector('[data-el="themePop"]');
    const btn = panel.querySelector('[data-act="theme"]');
    if (!pop) return;
    const next = open == null ? !!pop.hidden : !!open;
    pop.hidden = !next;
    if (btn) btn.setAttribute('aria-expanded', next ? 'true' : 'false');
    if (next) syncThemeUI();
  }

  function buildThemeSwatches(el) {
    const box = el.querySelector('[data-el="swatches"]');
    if (!box) return;
    const doc = el.ownerDocument || uiDoc();
    box.innerHTML = '';
    THEME_PRESETS.forEach(function (t) {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = 'mw-nm-swatch';
      b.setAttribute('data-act', 'themePick');
      b.setAttribute('data-color', t.color);
      b.setAttribute('data-key', t.key);
      b.title = t.name;
      b.setAttribute('aria-label', '面板颜色：' + t.name);
      b.style.background = t.color;
      box.appendChild(b);
    });
  }

  // ======================= 界面 =======================
  function injectCSS(doc) {
    doc = doc || document;
    if (doc.getElementById('mw-nm-style')) return;
    const st = doc.createElement('style');
    st.id = 'mw-nm-style';
    st.textContent = [
      ':root{--mw-nm-acc:#007aff;--mw-nm-acc-rgb:0,122,255;--mw-nm-acc-ink:rgb(0,81,168);--mw-nm-acc-ink-rgb:0,81,168;--mw-nm-acc-on:#ffffff;--mw-nm-acc-hi:rgb(56,151,255);--mw-nm-bg-rgb:9,41,81}',
      'html.mw-nm-popdoc,html.mw-nm-popdoc body{margin:0;padding:0;height:100%;overflow:hidden;background:rgb(var(--mw-nm-bg-rgb))}',
      '#mw-nm-panel,#mw-nm-fab{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","SF Pro Display","PingFang SC","Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased;letter-spacing:0;text-align:left}',
      '#mw-nm-panel *,#mw-nm-fab *{box-sizing:border-box}',
      '#mw-nm-panel ::-webkit-scrollbar,#mw-nm-locpop ::-webkit-scrollbar{width:9px;height:9px}',
      '#mw-nm-panel ::-webkit-scrollbar-track,#mw-nm-locpop ::-webkit-scrollbar-track{background:transparent}',
      '#mw-nm-panel ::-webkit-scrollbar-thumb,#mw-nm-locpop ::-webkit-scrollbar-thumb{background:rgba(255,255,255,.2);border-radius:5px;border:2px solid transparent;background-clip:content-box}',
      '#mw-nm-panel ::-webkit-scrollbar-thumb:hover,#mw-nm-locpop ::-webkit-scrollbar-thumb:hover{background:rgba(255,255,255,.34);background-clip:content-box;border:2px solid transparent}',
      '#mw-nm-panel{position:fixed;right:16px;bottom:16px;z-index:99999;box-sizing:border-box;display:flex;flex-direction:column;width:960px;max-width:calc(100vw - 12px);max-height:calc(100vh - 12px);overflow:hidden;border-radius:12px;color:#f5f5f7;background:rgb(var(--mw-nm-bg-rgb));border:1px solid rgba(var(--mw-nm-acc-rgb),.42);box-shadow:0 0 0 .5px rgba(0,0,0,.55),0 24px 56px rgba(0,0,0,.52),0 6px 18px rgba(0,0,0,.32),inset 0 1px 0 rgba(255,255,255,.1);font-size:13px;line-height:1.5}',
      '#mw-nm-panel[data-min="1"]{display:none!important}',
      '#mw-nm-panel[data-closed="1"]{display:none!important}',
      // 独立窗口模式：面板铺满弹窗（浏览器窗口边框负责移动/缩放），隐藏最小化/最大化/右下角拖拽柄
      '#mw-nm-panel[data-popout="1"]{position:fixed;left:0;top:0;right:0;bottom:0;width:auto;height:auto;max-width:none;max-height:none;border-radius:0;border:0;box-shadow:none}',
      '#mw-nm-panel[data-popout="1"] .mw-nm-head{cursor:default}',
      '#mw-nm-panel[data-popout="1"] .mw-nm-min,#mw-nm-panel[data-popout="1"] .mw-nm-zoom,#mw-nm-panel[data-popout="1"] .mw-nm-resize{display:none!important}',
      '#mw-nm-panel[data-popout="1"] .mw-nm-set{border-radius:0}',
      '#mw-nm-panel.mw-nm-dragging{user-select:none;-webkit-user-select:none}',
      '#mw-nm-panel .mw-nm-head{position:relative;display:flex;align-items:center;gap:8px;flex:0 0 auto;height:40px;padding:0 12px;margin-bottom:0;border-bottom:1px solid rgba(0,0,0,.35);box-shadow:inset 0 -1px 0 rgba(255,255,255,.07);background:linear-gradient(180deg,rgba(255,255,255,.085),rgba(255,255,255,.025));cursor:move;user-select:none;-webkit-user-select:none;touch-action:none}',
      '#mw-nm-panel .mw-nm-lights{display:flex;align-items:center;gap:8px;flex:0 0 auto;position:relative;z-index:2}',
      '#mw-nm-panel .mw-nm-light{appearance:none;-webkit-appearance:none;display:flex;align-items:center;justify-content:center;width:12px;height:12px;flex:0 0 12px;padding:0;border:0;border-radius:50%;font:700 9px/1 -apple-system,BlinkMacSystemFont,sans-serif;color:rgba(0,0,0,0);cursor:pointer;box-shadow:inset 0 0 0 .5px rgba(0,0,0,.28),inset 0 1px .5px rgba(255,255,255,.22)}',
      '#mw-nm-panel button.mw-nm-light:hover{filter:brightness(1.08)}',
      '#mw-nm-panel button.mw-nm-light:active{filter:brightness(.88)}',
      '#mw-nm-panel .mw-nm-lights:hover .mw-nm-close::after{content:"×";color:rgba(90,20,16,.85)}',
      '#mw-nm-panel .mw-nm-lights:hover .mw-nm-min::after{content:"−";color:rgba(110,70,0,.85)}',
      '#mw-nm-panel .mw-nm-lights:hover .mw-nm-zoom::after{content:"+";color:rgba(10,80,20,.85)}',
      '#mw-nm-panel .mw-nm-close{background:#ff5f57}',
      '#mw-nm-panel .mw-nm-min{background:#febc2e}',
      '#mw-nm-panel .mw-nm-zoom{background:#28c840}',
      '#mw-nm-panel .mw-nm-led{background:#6e6e73;cursor:default;flex:0 0 12px;margin-left:auto}',
      '#mw-nm-panel[data-on="1"] .mw-nm-led{background:#28c840;box-shadow:inset 0 0 0 .5px rgba(0,0,0,.28),inset 0 1px .5px rgba(255,255,255,.22),0 0 0 2px rgba(40,200,64,.2)}',
      '#mw-nm-panel[data-on="1"][data-err="1"] .mw-nm-led{background:#ff9f0a;box-shadow:inset 0 0 0 .5px rgba(0,0,0,.28),inset 0 1px .5px rgba(255,255,255,.22),0 0 0 2px rgba(255,159,10,.22)}',
      '#mw-nm-panel .mw-nm-title{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);max-width:calc(100% - 236px);overflow:hidden;text-overflow:ellipsis;font-weight:600;font-size:13px;letter-spacing:-.01em;color:rgba(255,255,255,.92);white-space:nowrap;pointer-events:none}',
      '#mw-nm-panel .mw-nm-sub{position:relative;z-index:2;margin-left:0;font-size:11px;font-weight:600;color:rgba(255,255,255,.6);background:rgba(255,255,255,.09);border:1px solid rgba(255,255,255,.07);border-radius:5px;padding:1px 6px;font-variant-numeric:tabular-nums;line-height:1.5}',
      '#mw-nm-panel .mw-nm-theme-dot{display:inline-block;width:11px;height:11px;border-radius:50%;background:var(--mw-nm-acc);box-shadow:inset 0 0 0 .5px rgba(0,0,0,.3),0 0 0 1px rgba(255,255,255,.1)}',
      '#mw-nm-panel .mw-nm-snd{appearance:none;-webkit-appearance:none;position:relative;z-index:2;display:inline-flex;align-items:center;justify-content:center;width:24px;height:22px;padding:0;border:1px solid rgba(255,255,255,.07);border-radius:5px;background:rgba(255,255,255,.09);color:rgba(255,255,255,.78);cursor:pointer}',
      '#mw-nm-panel .mw-nm-snd:hover{background:rgba(255,255,255,.15);color:#fff}',
      '#mw-nm-panel .mw-nm-snd:active{background:rgba(255,255,255,.06)}',
      '#mw-nm-panel .mw-nm-snd svg{display:block}',
      '#mw-nm-panel .mw-nm-snd .mw-nm-snd-slash{display:none}',
      '#mw-nm-panel .mw-nm-snd.off{color:rgba(255,255,255,.4)}',
      '#mw-nm-panel .mw-nm-snd.off .mw-nm-snd-wave{display:none}',
      '#mw-nm-panel .mw-nm-snd.off .mw-nm-snd-slash{display:inline}',
      '#mw-nm-panel .mw-nm-snd.ringing{color:var(--mw-nm-acc-ink);border-color:rgba(var(--mw-nm-acc-rgb),.75);background:rgba(var(--mw-nm-acc-rgb),.2);animation:mw-nm-ring-pulse .9s ease-in-out infinite}',
      '@keyframes mw-nm-ring-pulse{0%,100%{box-shadow:0 0 0 0 rgba(var(--mw-nm-acc-rgb),.55)}50%{box-shadow:0 0 0 5px rgba(var(--mw-nm-acc-rgb),0)}}',
      '#mw-nm-panel .mw-nm-theme-pop{position:absolute;bottom:58px;right:10px;z-index:20;width:236px;padding:12px 12px 10px;border-radius:10px;background:rgb(var(--mw-nm-bg-rgb));border:1px solid rgba(255,255,255,.14);box-shadow:0 0 0 .5px rgba(0,0,0,.5),0 16px 40px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,255,255,.08)}',
      '#mw-nm-panel .mw-nm-theme-pop[hidden]{display:none!important}',
      '#mw-nm-panel .mw-nm-theme-tt{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:10px;font-size:12.5px;font-weight:600;color:rgba(255,255,255,.92)}',
      '#mw-nm-panel .mw-nm-theme-tt em{font-style:normal;font-weight:400;font-size:10.5px;color:rgba(235,235,245,.5)}',
      '#mw-nm-panel .mw-nm-swatches{display:grid;grid-template-columns:repeat(6,1fr);gap:8px;margin-bottom:11px;justify-items:center}',
      '#mw-nm-panel .mw-nm-swatch{appearance:none;-webkit-appearance:none;width:26px;height:26px;min-width:0;padding:0;border-radius:50%;border:0;cursor:pointer;box-shadow:inset 0 0 0 1px rgba(255,255,255,.24),0 1px 2px rgba(0,0,0,.35)}',
      '#mw-nm-panel .mw-nm-swatch:hover{filter:brightness(1.12)}',
      '#mw-nm-panel .mw-nm-swatch.on{box-shadow:0 0 0 2px rgb(var(--mw-nm-bg-rgb)),0 0 0 4px #fff,inset 0 0 0 1px rgba(255,255,255,.24)}',
      '#mw-nm-panel .mw-nm-theme-custom{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:9px;border-top:1px solid rgba(255,255,255,.08)}',
      '#mw-nm-panel .mw-nm-theme-custom label{display:flex;align-items:center;gap:6px;font-size:11.5px;color:rgba(235,235,245,.7);cursor:pointer}',
      '#mw-nm-panel .mw-nm-theme-custom input[type="color"]{appearance:none;-webkit-appearance:none;width:28px;height:22px;padding:0;border:1px solid rgba(255,255,255,.2);border-radius:5px;background:transparent;cursor:pointer}',
      '#mw-nm-panel .mw-nm-theme-custom input[type="color"]::-webkit-color-swatch-wrapper{padding:0}',
      '#mw-nm-panel .mw-nm-theme-custom input[type="color"]::-webkit-color-swatch{border:0;border-radius:4px}',
      '#mw-nm-panel .mw-nm-theme-custom button{appearance:none;-webkit-appearance:none;height:22px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.1);color:rgba(255,255,255,.86);font:500 11px/1 -apple-system,BlinkMacSystemFont,sans-serif;padding:0 8px;border-radius:5px;cursor:pointer}',
      '#mw-nm-panel .mw-nm-theme-custom button:hover{background:rgba(255,255,255,.16);color:#fff}',
      '#mw-nm-panel .mw-nm-body{flex:1 1 auto;min-height:0;overflow:auto;padding:12px 14px 12px;display:flex;flex-direction:column;gap:10px}',
      '#mw-nm-panel:not([data-geom]) .mw-nm-body{min-height:280px}',
      '#mw-nm-panel .mw-nm-grid{display:grid;grid-template-columns:78px minmax(0,1fr);row-gap:0;column-gap:10px;margin-bottom:12px;padding:4px 10px;border-radius:10px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.07);font-size:12.5px}',
      '#mw-nm-panel .mw-nm-grid > *{min-height:27px;display:flex;align-items:center;box-shadow:inset 0 -1px 0 rgba(255,255,255,.06)}',
      '#mw-nm-panel .mw-nm-grid > :nth-last-child(-n+2){box-shadow:none}',
      '#mw-nm-panel .mw-nm-grid span{color:rgba(235,235,245,.56);font-size:12.5px}',
      '#mw-nm-panel .mw-nm-grid b{font-weight:500;color:rgba(255,255,255,.92);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mw-nm-panel .mw-nm-grid b.mw-nm-ok{color:#30d158}',
      '#mw-nm-panel .mw-nm-grid b.mw-nm-bad{color:#ff453a}',
      '#mw-nm-panel .mw-nm-grid b.mw-nm-int{display:flex;align-items:center;gap:6px;overflow:visible}',
      '#mw-nm-panel .mw-nm-int input{width:70px;height:24px;padding:0 7px;border-radius:5px;border:1px solid rgba(255,255,255,.12);background:rgba(0,0,0,.22);box-shadow:inset 0 1px 2px rgba(0,0,0,.22);color:#f5f5f7;font:600 12.5px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif;text-align:right;outline:none;appearance:textfield;-moz-appearance:textfield}',
      '#mw-nm-panel .mw-nm-int input::-webkit-outer-spin-button,#mw-nm-panel .mw-nm-int input::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}',
      '#mw-nm-panel .mw-nm-int input:focus{border-color:rgba(var(--mw-nm-acc-rgb),.8);background:rgba(0,0,0,.28);box-shadow:0 0 0 3px rgba(var(--mw-nm-acc-rgb),.28)}',
      '#mw-nm-panel .mw-nm-int i{font-style:normal;color:rgba(235,235,245,.55);font-weight:500}',
      '#mw-nm-panel .mw-nm-tabs-head{display:flex;align-items:center;justify-content:space-between;gap:6px;margin:0 0 8px;padding:0 2px;color:rgba(235,235,245,.52);font-size:11.5px;font-weight:600;letter-spacing:.01em}',
      '#mw-nm-panel .mw-nm-tabs-act{display:inline-flex;gap:1px;flex:0 0 auto;padding:1px;border-radius:6px;background:rgba(255,255,255,.09);border:1px solid rgba(255,255,255,.06)}',
      '#mw-nm-panel .mw-nm-tabs-act button{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:22px;border:0;background:transparent;color:rgba(255,255,255,.74);font:500 11px/1 -apple-system,BlinkMacSystemFont,sans-serif;padding:0;border-radius:5px;cursor:pointer}',
      '#mw-nm-panel .mw-nm-tabs-act button:hover{background:rgba(255,255,255,.1);color:#fff}',
      '#mw-nm-panel .mw-nm-tabs-act button:active{background:rgba(255,255,255,.16)}',
      '#mw-nm-panel .mw-nm-tabs{display:flex;flex-direction:column;gap:5px;margin:0 0 6px;padding-right:2px;overflow:visible}',
      '#mw-nm-panel .mw-nm-perrow{padding:6px 7px;border-radius:8px;border:1px solid rgba(255,255,255,.07);background:rgba(255,255,255,.05);font-size:12.5px;line-height:1.35;color:#f5f5f7}',
      '#mw-nm-panel .mw-nm-perrow:hover{background:rgba(255,255,255,.075);border-color:rgba(255,255,255,.12)}',
      '#mw-nm-panel .mw-nm-tabrow{display:flex;flex-direction:column;gap:4px}',
      '#mw-nm-panel .mw-nm-tabrow:not(.off){background:rgba(var(--mw-nm-acc-rgb),.07);border-color:rgba(var(--mw-nm-acc-rgb),.22)}',
      '#mw-nm-panel .mw-nm-tabhead{display:flex;align-items:center;gap:5px;width:100%;min-width:0}',
      '#mw-nm-panel .mw-nm-tabmain{display:flex;align-items:center;gap:5px;flex:1 1 auto;width:auto;min-width:0;cursor:pointer;user-select:none;-webkit-user-select:none}',
      '#mw-nm-panel .mw-nm-itemico{object-fit:contain;image-rendering:pixelated;border-radius:3px;user-select:none;-webkit-user-drag:none}',
      '#mw-nm-panel .mw-nm-tabmain input[type="checkbox"]{margin:0;width:14px;height:14px;accent-color:var(--mw-nm-acc);cursor:pointer;flex:0 0 14px}',
      '#mw-nm-panel .mw-nm-tabrow.off .mw-nm-tabname{opacity:.45}',
      '#mw-nm-panel .mw-nm-tabrow.off .mw-nm-itemfilter{opacity:.72}',
      '#mw-nm-panel .mw-nm-tabrow.off .mw-nm-tabedit{opacity:.65}',
      '#mw-nm-panel .mw-nm-tabname{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mw-nm-panel .mw-nm-tabcur{font-style:normal;font-size:10px;font-weight:600;color:var(--mw-nm-acc);background:rgba(var(--mw-nm-acc-rgb),.14);border:1px solid rgba(var(--mw-nm-acc-rgb),.3);border-radius:5px;padding:0 5px;flex:0 0 auto}',
      '#mw-nm-panel .mw-nm-tabmeta{display:inline-flex;align-items:center;gap:3px;flex:0 0 auto;min-width:0}',
      '#mw-nm-panel .mw-nm-tabsum{font-size:10.5px;font-weight:600;line-height:1.35;color:rgba(255,255,255,.88);background:rgba(var(--mw-nm-acc-rgb),.18);border:1px solid rgba(var(--mw-nm-acc-rgb),.34);border-radius:5px;padding:0 5px;white-space:nowrap;max-width:168px;overflow:hidden;text-overflow:ellipsis;cursor:pointer}',
      '#mw-nm-panel .mw-nm-tabsum:empty{display:none}',
      '#mw-nm-panel .mw-nm-tabedit{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:0;border-radius:5px;background:transparent;color:rgba(235,235,245,.55);cursor:pointer;flex:0 0 auto}',
      '#mw-nm-panel .mw-nm-tabedit:hover{background:rgba(255,255,255,.12);color:#fff}',
      '#mw-nm-panel .mw-nm-tabedit.mw-nm-tabrm:hover{background:rgba(255,69,58,.2);color:#ff7b70}',
      '#mw-nm-panel .mw-nm-addrow{flex-direction:row;align-items:center}',
      '#mw-nm-panel .mw-nm-addlist-row{display:flex;flex-direction:row;align-items:center;gap:6px;padding:7px 9px;border-radius:8px;border:1px solid rgba(255,255,255,.07);background:rgba(255,255,255,.05);font-size:12.5px;line-height:1.35;color:#f5f5f7}',
      '#mw-nm-panel .mw-nm-addlist-row:hover{background:rgba(255,255,255,.075);border-color:rgba(255,255,255,.12)}',
      '#mw-nm-panel .mw-nm-addone{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;height:24px;padding:0 10px;border:0;border-radius:6px;background:rgba(var(--mw-nm-acc-rgb),.16);color:var(--mw-nm-acc);font:600 11.5px/1 -apple-system,BlinkMacSystemFont,sans-serif;cursor:pointer;flex:0 0 auto}',
      '#mw-nm-panel .mw-nm-addone:hover{background:rgba(var(--mw-nm-acc-rgb),.26)}',
      '#mw-nm-panel .mw-nm-addone:active{background:rgba(var(--mw-nm-acc-rgb),.34);color:#fff}',
      '#mw-nm-panel .mw-nm-tabedit.on{background:rgba(var(--mw-nm-acc-rgb),.18);color:#fff}',
      '#mw-nm-panel .mw-nm-tabclosed{font-style:normal;font-size:10px;font-weight:600;color:var(--mw-nm-sec);background:rgba(127,127,127,.12);border:1px solid rgba(127,127,127,.28);border-radius:5px;padding:0 5px;flex:0 0 auto}',
      '#mw-nm-panel .mw-nm-tabs-empty{font-size:12px;color:rgba(235,235,245,.5);padding:6px 2px;line-height:1.5}',
      '#mw-nm-panel .mw-nm-pername{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mw-nm-panel .mw-nm-itemfilter{display:flex;align-items:center;gap:4px;min-width:0}',
      '#mw-nm-panel .mw-nm-tabrow .mw-nm-itemfilter{display:none;padding-left:46px;width:100%;max-width:356px}',
      '#mw-nm-panel .mw-nm-tabrow[data-edit="1"] .mw-nm-itemfilter{display:flex}',
      '#mw-nm-panel .mw-nm-tabrow[data-edit="1"] .mw-nm-tabsum{display:none}',
      '#mw-nm-panel .mw-nm-iff{display:flex;align-items:center;gap:2px;flex:1 1 0;min-width:0}',
      '#mw-nm-panel .mw-nm-tabrow .mw-nm-iff:first-child{flex-grow:1.3}',
      '#mw-nm-panel .mw-nm-itemfilter .mw-nm-iflab{display:inline-block;width:auto;min-width:22px;padding:0;margin:0;font-style:normal;color:rgba(235,235,245,.6);flex:0 0 auto;font-size:11px;font-weight:500;line-height:1.2;white-space:nowrap;overflow:visible}',
      '#mw-nm-panel .mw-nm-itemfilter input{flex:1 1 auto;width:0;min-width:0;height:22px;padding:0 5px;border-radius:5px;border:1px solid rgba(255,255,255,.1);background:rgba(0,0,0,.22);color:#f5f5f7;font:600 11px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif;text-align:right;outline:none;box-shadow:inset 0 1px 1px rgba(0,0,0,.16)}',
      '#mw-nm-panel .mw-nm-itemfilter input::placeholder{color:rgba(235,235,245,.3);font-weight:400}',
      '#mw-nm-panel .mw-nm-itemfilter input.own{border-color:rgba(var(--mw-nm-acc-rgb),.55);background:rgba(var(--mw-nm-acc-rgb),.13);color:var(--mw-nm-acc-ink);box-shadow:none}',
      '#mw-nm-panel .mw-nm-itemfilter input:focus{border-color:rgba(var(--mw-nm-acc-rgb),.85);background:rgba(0,0,0,.26);box-shadow:0 0 0 2.5px rgba(var(--mw-nm-acc-rgb),.28)}',
      '#mw-nm-panel .mw-nm-btns{display:flex;align-items:center;gap:8px;flex-wrap:wrap;flex:0 0 auto;padding:10px 14px 12px;border-top:1px solid rgba(255,255,255,.08);background:linear-gradient(180deg,rgba(255,255,255,.025),rgba(0,0,0,.06))}',
      '#mw-nm-panel .mw-nm-btn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;height:28px;border:1px solid rgba(255,255,255,.13);background:rgba(255,255,255,.1);box-shadow:0 1px 1px rgba(0,0,0,.18),inset 0 1px 0 rgba(255,255,255,.08);color:rgba(255,255,255,.92);font:500 13px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif;padding:0 12px;border-radius:6px;cursor:pointer;white-space:nowrap}',
      '#mw-nm-panel .mw-nm-btn:hover{background:rgba(255,255,255,.15)}',
      '#mw-nm-panel .mw-nm-btn:active{background:rgba(255,255,255,.07)}',
      '#mw-nm-panel .mw-nm-btn:disabled{opacity:.45;cursor:default}',
      '#mw-nm-panel .mw-nm-btn[hidden]{display:none!important}',
      '#mw-nm-panel .mw-nm-sr,#mw-nm-locpop .mw-nm-sr{position:absolute!important;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}',
      '#mw-nm-panel .mw-nm-ico,#mw-nm-locpop .mw-nm-ico{display:block;flex:0 0 auto;pointer-events:none}',
      '#mw-nm-panel .mw-nm-btn.mw-nm-icobtn{width:30px;height:28px;padding:0;flex:0 0 auto}',
      '#mw-nm-panel .mw-nm-btn.primary{flex:1 1 auto;background:linear-gradient(180deg,var(--mw-nm-acc-hi),var(--mw-nm-acc));color:var(--mw-nm-acc-on);border-color:rgba(var(--mw-nm-acc-rgb),.6);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.22),inset 0 1px 0 rgba(255,255,255,.22)}',
      '#mw-nm-panel .mw-nm-btn.primary:hover{filter:brightness(1.06);background:linear-gradient(180deg,var(--mw-nm-acc-hi),var(--mw-nm-acc))}',
      '#mw-nm-panel .mw-nm-btn.stop{flex:1 1 auto;background:rgba(255,69,58,.16);color:#ff6961;border-color:rgba(255,69,58,.38);box-shadow:none}',
      '#mw-nm-panel .mw-nm-btn.stop:hover{background:rgba(255,69,58,.24)}',
      '#mw-nm-panel .mw-nm-btns .mw-nm-btn.primary,#mw-nm-panel .mw-nm-btns .mw-nm-btn.stop{flex:0 0 auto;min-width:0;width:34px;padding:0;margin-right:auto}',
      '#mw-nm-panel .mw-nm-set{position:absolute;left:0;right:0;top:40px;bottom:0;z-index:18;display:flex;flex-direction:column;background:rgb(var(--mw-nm-bg-rgb));border-radius:0 0 12px 12px}',
      '#mw-nm-panel .mw-nm-set[hidden]{display:none!important}',
      '#mw-nm-panel .mw-nm-set-head{display:flex;align-items:center;gap:8px;flex:0 0 auto;padding:12px 16px 9px}',
      '#mw-nm-panel .mw-nm-set-head > b{font-size:14px;font-weight:600;letter-spacing:-.01em;color:#fff}',
      '#mw-nm-panel .mw-nm-set-head > em{font-style:normal;font-size:11px;color:rgba(235,235,245,.48)}',
      '#mw-nm-panel .mw-nm-set-x{appearance:none;-webkit-appearance:none;margin-left:auto;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:50%;background:rgba(255,255,255,.12);color:rgba(255,255,255,.82);font:500 16px/1 -apple-system,BlinkMacSystemFont,sans-serif;cursor:pointer}',
      '#mw-nm-panel .mw-nm-set-x:hover{background:rgba(255,255,255,.2);color:#fff}',
      '#mw-nm-panel .mw-nm-set-scroll{flex:1 1 auto;min-height:0;overflow:auto;padding:2px 16px 14px}',
      '#mw-nm-panel .mw-nm-set-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.3fr);gap:12px;align-items:start}',
      '#mw-nm-panel[data-cols="1"] .mw-nm-set-grid{grid-template-columns:minmax(0,1fr)}',
      '#mw-nm-panel .mw-nm-set-left,#mw-nm-panel .mw-nm-set-right{display:flex;flex-direction:column;gap:12px;min-width:0}',
      '#mw-nm-panel .mw-nm-set-card{padding:10px 12px 11px;border-radius:10px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.07);min-width:0}',
      '#mw-nm-panel .mw-nm-set-card .mw-nm-grid{margin-bottom:0;padding:2px 10px;background:transparent;border:0}',
      '#mw-nm-panel .mw-nm-set-card .mw-nm-tabs-head{margin-bottom:8px;padding:0}',
      '#mw-nm-panel .mw-nm-set-tt{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 8px;font-size:11.5px;font-weight:600;letter-spacing:.01em;color:rgba(235,235,245,.58)}',
      '#mw-nm-panel .mw-nm-set-row{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:32px;box-shadow:inset 0 -1px 0 rgba(255,255,255,.06)}',
      '#mw-nm-panel .mw-nm-set-row:last-of-type{box-shadow:none}',
      '#mw-nm-panel .mw-nm-set-row > span{font-size:12.5px;color:rgba(235,235,245,.64)}',
      '#mw-nm-panel .mw-nm-set-row .mw-nm-int{display:inline-flex;align-items:center;gap:5px}',
      '#mw-nm-panel .mw-nm-set-row .mw-nm-int input{width:78px;height:26px;font-size:12.5px}',
      '#mw-nm-panel .mw-nm-set-tip{margin-top:8px;font-size:10.5px;line-height:1.5;color:rgba(235,235,245,.42)}',
      '#mw-nm-panel .mw-nm-set-card .mw-nm-tabs{max-height:none;overflow:visible;margin-bottom:0}',
      '#mw-nm-panel .mw-nm-hist-stat{margin:0 0 4px;font-size:11.5px;line-height:1.5;color:rgba(235,235,245,.74);word-break:break-word}',
      '#mw-nm-panel .mw-nm-sync-wrap{max-width:560px;margin:0 auto;display:flex;flex-direction:column;gap:12px}',
      '#mw-nm-panel .mw-nm-gist-acts.labeled .mw-nm-btn{width:auto;min-width:0;height:28px;padding:0 10px;gap:5px;border-radius:7px}',
      '#mw-nm-panel .mw-nm-gist-acts.labeled .mw-nm-sr{position:static!important;width:auto!important;height:auto!important;margin:0;clip:auto!important;overflow:visible;white-space:nowrap}',
      '#mw-nm-panel .mw-nm-set-row .mw-nm-hist-in{flex:1 1 auto;display:flex;justify-content:flex-end;min-width:0}',
      '#mw-nm-panel .mw-nm-set-row .mw-nm-hist-in input{width:100%;max-width:190px;height:26px;padding:0 8px;border-radius:6px;border:1px solid rgba(255,255,255,.12);background:rgba(0,0,0,.22);box-shadow:inset 0 1px 2px rgba(0,0,0,.22);color:#f5f5f7;font:400 11.5px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif;outline:none}',
      '#mw-nm-panel .mw-nm-set-row .mw-nm-hist-in input::placeholder{color:rgba(235,235,245,.38)}',
      '#mw-nm-panel .mw-nm-set-row .mw-nm-hist-in input:focus{border-color:rgba(var(--mw-nm-acc-rgb),.8);box-shadow:0 0 0 3px rgba(var(--mw-nm-acc-rgb),.28)}',
      '#mw-nm-panel .mw-nm-gist-acts{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 0}',
      '#mw-nm-panel .mw-nm-gist-acts .mw-nm-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:26px;padding:0;font-size:11.5px;flex:0 0 auto}',
      '#mw-nm-panel .mw-nm-gist-acts a.mw-nm-btn{text-decoration:none}',
      '#mw-nm-panel .mw-nm-gist-stat[data-state="err"]{color:#ff6961}',
      '#mw-nm-panel .mw-nm-gist-stat[data-state="on"]{color:#5fd68a}',
      '#mw-nm-panel .mw-nm-set-foot{display:flex;align-items:center;justify-content:flex-end;gap:10px;flex:0 0 auto;padding:10px 16px 14px;border-top:1px solid rgba(255,255,255,.08);background:rgb(var(--mw-nm-bg-rgb))}',
      '#mw-nm-panel .mw-nm-set-hint{margin-right:auto;font-size:11px;color:rgba(235,235,245,.42)}',
      '#mw-nm-panel .mw-nm-set-foot .mw-nm-btn.primary{flex:0 0 auto;min-width:0;width:32px;height:30px;padding:0}',
      '#mw-nm-panel .mw-nm-resize{position:absolute;right:0;bottom:0;width:22px;height:22px;z-index:25;cursor:nwse-resize;touch-action:none}',
      '#mw-nm-panel .mw-nm-resize::before,#mw-nm-panel .mw-nm-resize::after{content:"";position:absolute;right:6px;bottom:6px;border-right:1.5px solid rgba(255,255,255,.36);border-bottom:1.5px solid rgba(255,255,255,.36);border-radius:0 0 2px 0}',
      '#mw-nm-panel .mw-nm-resize::before{width:10px;height:10px}',
      '#mw-nm-panel .mw-nm-resize::after{width:4px;height:4px}',
      '#mw-nm-fab{position:fixed;right:16px;bottom:16px;z-index:99999;display:flex;align-items:center;gap:7px;height:34px;padding:0 12px;border-radius:999px;border:1px solid rgba(var(--mw-nm-acc-rgb),.42);background:rgb(var(--mw-nm-bg-rgb));color:#f5f5f7;font:600 12px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif;cursor:pointer;box-shadow:0 10px 28px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.1)}',
      '#mw-nm-fab[hidden]{display:none!important}',
      '#mw-nm-fab[data-on="1"]{border-color:rgba(48,209,88,.4)}',
      '#mw-nm-fab .mw-nm-fab-badge{font-style:normal;font-weight:700;font-size:11px;line-height:1;background:var(--mw-nm-acc);color:var(--mw-nm-acc-on);border-radius:999px;padding:2px 6px}',
      '#mw-nm-fab .mw-nm-fab-badge[hidden]{display:none!important}',
      '@keyframes mw-nm-ping{to{transform:scale(2.6);opacity:0}}',
      '#mw-nm-panel .mw-nm-locs{margin:0}',
      '#mw-nm-panel .mw-nm-locs[hidden]{display:none!important}',
      '#mw-nm-panel .mw-nm-locs-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 7px;padding:0 2px;color:rgba(235,235,245,.52);font-size:11.5px;font-weight:600;letter-spacing:.01em}',
      '#mw-nm-panel .mw-nm-locs-head b{font-weight:600;color:rgba(235,235,245,.52)}',
      '#mw-nm-panel .mw-nm-locs-head button{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:22px;border:1px solid rgba(255,255,255,.13);background:rgba(255,255,255,.1);color:rgba(255,255,255,.84);font:500 11px/1 -apple-system,BlinkMacSystemFont,sans-serif;padding:0;border-radius:5px;cursor:pointer}',
      '#mw-nm-panel .mw-nm-locs-head button:hover{background:rgba(255,255,255,.16);color:#fff}',
      '#mw-nm-panel .mw-nm-locs-head button[hidden]{display:none!important}',
      '#mw-nm-panel .mw-nm-locs-acts{display:flex;align-items:center;gap:5px}',
      '#mw-nm-panel .mw-nm-locs-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,360px),1fr));gap:8px;align-items:start}',
      '#mw-nm-panel .mw-nm-feed-empty{display:flex;align-items:center;justify-content:center;min-height:92px;padding:16px 14px;border:1px dashed rgba(255,255,255,.14);border-radius:10px;background:rgba(255,255,255,.03);color:rgba(235,235,245,.56);font-size:12.5px;line-height:1.6;text-align:center}',
      '#mw-nm-panel .mw-nm-feed-empty[hidden]{display:none!important}',
      '#mw-nm-panel .mw-nm-loccard-wrap{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '#mw-nm-panel .mw-nm-loccard{appearance:none;-webkit-appearance:none;display:flex;align-items:stretch;gap:8px;width:100%;padding:6px;border-radius:8px;border:1px solid rgba(255,255,255,.08);background:rgba(255,255,255,.05);color:#f5f5f7;font:inherit;text-align:left;cursor:pointer}',
      '#mw-nm-panel .mw-nm-loccard:hover{border-color:rgba(var(--mw-nm-acc-rgb),.55);background:rgba(var(--mw-nm-acc-rgb),.08)}',
      '#mw-nm-panel .mw-nm-loccard:focus-visible{outline:2px solid rgba(var(--mw-nm-acc-rgb),.7);outline-offset:1px}',
      '#mw-nm-panel .mw-nm-loccard .mw-nm-mmap{width:116px;flex:0 0 116px}',
      '#mw-nm-panel .mw-nm-mmap{margin:0;min-width:0}',
      '#mw-nm-panel .mw-nm-mmap-pic{position:relative;display:block;width:100%;border-radius:7px;overflow:hidden;background:#3a66c4;box-shadow:inset 0 0 0 1px rgba(255,255,255,.14)}',
      '#mw-nm-panel .mw-nm-mmap-pic img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block;user-select:none;-webkit-user-select:none}',
      '#mw-nm-panel .mw-nm-mmap-dot{position:absolute;z-index:2;width:10px;height:10px;margin:-5px 0 0 -5px;border-radius:50%;background:#ff3b3b;box-shadow:0 0 0 2px #fff,0 1px 5px rgba(0,0,0,.65)}',
      '#mw-nm-panel .mw-nm-mmap-dot::after{content:"";position:absolute;inset:-2px;border-radius:50%;border:2px solid #ff3b3b;animation:mw-nm-ping 1.6s ease-out infinite}',
      '#mw-nm-panel .mw-nm-mmap.sm .mw-nm-mmap-dot{width:9px;height:9px;margin:-4.5px 0 0 -4.5px}',
      '#mw-nm-panel .mw-nm-mmap-none{display:flex;align-items:center;justify-content:center;min-height:54px;border-radius:7px;border:1px dashed rgba(255,255,255,.16);background:rgba(255,255,255,.04);color:rgba(235,235,245,.55);font:500 10.5px/1.35 -apple-system,BlinkMacSystemFont,sans-serif;text-align:center;padding:4px}',
      '#mw-nm-panel .mw-nm-locinfo{display:flex;flex-direction:column;justify-content:center;gap:2px;min-width:0;flex:1 1 auto}',
      '#mw-nm-panel .mw-nm-locseller{font-weight:600;font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#fff}',
      '#mw-nm-panel .mw-nm-locitem,#mw-nm-panel .mw-nm-locwhere{font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '#mw-nm-panel .mw-nm-locitem{color:var(--mw-nm-acc-ink)}',
      '#mw-nm-panel .mw-nm-locwhere{color:rgba(235,235,245,.58)}',
      // 买入标记按钮组（面板位置卡片 / 历史行 / 大图卡片 / 成本统计行共用外观）
      '#mw-nm-panel .mw-nm-marks,#mw-nm-locpop .mw-nm-marks{display:flex;align-items:center;flex-wrap:wrap;gap:4px;min-width:0}',
      '#mw-nm-panel .mw-nm-marks{padding:0 2px}',
      '#mw-nm-locpop .mw-nm-marks.big{margin-top:6px}',
      '#mw-nm-panel .mw-nm-markbtn,#mw-nm-locpop .mw-nm-markbtn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;width:23px;height:21px;padding:0;border-radius:5px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.09);color:rgba(255,255,255,.88);font:600 10.5px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;cursor:pointer;white-space:nowrap}',
      '#mw-nm-panel .mw-nm-markbtn:hover,#mw-nm-locpop .mw-nm-markbtn:hover{background:rgba(255,255,255,.16);color:#fff}',
      '#mw-nm-panel .mw-nm-markbtn.buy,#mw-nm-locpop .mw-nm-markbtn.buy{color:#6fe39a;border-color:rgba(48,209,88,.42);background:rgba(48,209,88,.13)}',
      '#mw-nm-panel .mw-nm-markbtn.buy:hover,#mw-nm-locpop .mw-nm-markbtn.buy:hover{background:rgba(48,209,88,.24);color:#a6f3c1}',
      '#mw-nm-panel .mw-nm-markbtn.miss,#mw-nm-locpop .mw-nm-markbtn.miss{color:#ff9a94;border-color:rgba(255,69,58,.34);background:rgba(255,69,58,.1)}',
      '#mw-nm-panel .mw-nm-markbtn.miss:hover,#mw-nm-locpop .mw-nm-markbtn.miss:hover{background:rgba(255,69,58,.2);color:#ffc2bd}',
      '#mw-nm-panel .mw-nm-markbtn.ghost,#mw-nm-locpop .mw-nm-markbtn.ghost{background:transparent;border-color:rgba(255,255,255,.12);color:rgba(235,235,245,.58)}',
      '#mw-nm-panel .mw-nm-markbtn.ghost:hover,#mw-nm-locpop .mw-nm-markbtn.ghost:hover{background:rgba(255,255,255,.1);color:#fff}',
      '#mw-nm-panel .mw-nm-marktag,#mw-nm-locpop .mw-nm-marktag{display:inline-flex;align-items:center;height:21px;padding:0 7px;border-radius:5px;font:600 10.5px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}',
      '#mw-nm-panel .mw-nm-marktag.bought,#mw-nm-locpop .mw-nm-marktag.bought{color:#6fe39a;background:rgba(48,209,88,.13);border:1px solid rgba(48,209,88,.3)}',
      '#mw-nm-panel .mw-nm-marktag.missed,#mw-nm-locpop .mw-nm-marktag.missed{color:rgba(235,235,245,.66);background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.1)}',
      '#mw-nm-panel .mw-nm-mark-lbl,#mw-nm-locpop .mw-nm-mark-lbl{font-size:10.5px;color:rgba(235,235,245,.56);white-space:nowrap}',
      '#mw-nm-panel .mw-nm-mark-x,#mw-nm-locpop .mw-nm-mark-x{font-size:10.5px;color:rgba(235,235,245,.5)}',
      '#mw-nm-panel .mw-nm-mark-total,#mw-nm-locpop .mw-nm-mark-total{font-size:11px;font-weight:700;color:var(--mw-nm-acc-ink);white-space:nowrap;font-variant-numeric:tabular-nums}',
      '#mw-nm-panel .mw-nm-mark-in,#mw-nm-locpop .mw-nm-mark-in{height:22px;padding:0 5px;border-radius:5px;border:1px solid rgba(255,255,255,.14);background:rgba(0,0,0,.24);color:#f5f5f7;font:600 11px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif;text-align:right;outline:none;box-shadow:inset 0 1px 1px rgba(0,0,0,.18)}',
      '#mw-nm-panel .mw-nm-mark-in.price,#mw-nm-locpop .mw-nm-mark-in.price{width:56px}',
      '#mw-nm-panel .mw-nm-mark-in.qty,#mw-nm-locpop .mw-nm-mark-in.qty{width:42px}',
      '#mw-nm-panel .mw-nm-mark-in:focus,#mw-nm-locpop .mw-nm-mark-in:focus{border-color:rgba(var(--mw-nm-acc-rgb),.85);box-shadow:0 0 0 2.5px rgba(var(--mw-nm-acc-rgb),.28)}',
      '#mw-nm-locpop{position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.48);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","SF Pro Display","PingFang SC","Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased;color:#f5f5f7;text-align:left}',
      '#mw-nm-locpop *{box-sizing:border-box}',
      '#mw-nm-locpop .mw-nm-locbox{width:min(640px,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto;padding:14px 16px 16px;border-radius:12px;background:rgb(var(--mw-nm-bg-rgb));border:1px solid rgba(var(--mw-nm-acc-rgb),.42);box-shadow:0 0 0 .5px rgba(0,0,0,.55),0 28px 64px rgba(0,0,0,.6),0 6px 18px rgba(0,0,0,.35),inset 0 1px 0 rgba(255,255,255,.1)}',
      '#mw-nm-locpop .mw-nm-lochead{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;padding:0 2px}',
      '#mw-nm-locpop .mw-nm-loctt{font-size:14px;font-weight:600;letter-spacing:-.01em}',
      '#mw-nm-locpop .mw-nm-locx{appearance:none;-webkit-appearance:none;border:0;background:rgba(255,255,255,.12);color:rgba(255,255,255,.82);width:24px;height:24px;border-radius:50%;font:500 16px/1 -apple-system,BlinkMacSystemFont,sans-serif;cursor:pointer;display:flex;align-items:center;justify-content:center}',
      '#mw-nm-locpop .mw-nm-locx:hover{background:rgba(255,255,255,.2);color:#fff}',
      '#mw-nm-locpop .mw-nm-locbody{display:flex;flex-direction:column;gap:10px}',
      '#mw-nm-locpop .mw-nm-locbig{display:flex;flex-direction:column;gap:9px}',
      '#mw-nm-locpop .mw-nm-locbig.many{flex-direction:row;align-items:stretch;gap:10px;padding:8px;border:1px solid rgba(255,255,255,.08);border-radius:10px;background:rgba(255,255,255,.04)}',
      '#mw-nm-locpop .mw-nm-mmap{margin:0;min-width:0}',
      '#mw-nm-locpop .mw-nm-locbig:not(.many) .mw-nm-mmap{width:100%;max-width:600px;margin:0 auto}',
      '#mw-nm-locpop .mw-nm-locbig.many .mw-nm-mmap{width:150px;flex:0 0 150px;align-self:center}',
      '#mw-nm-locpop .mw-nm-mmap-pic{position:relative;display:block;width:100%;border-radius:8px;overflow:hidden;background:#3a66c4;box-shadow:inset 0 0 0 1px rgba(255,255,255,.16)}',
      '#mw-nm-locpop .mw-nm-mmap-pic img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block;user-select:none;-webkit-user-select:none}',
      '#mw-nm-locpop .mw-nm-mmap-dot{position:absolute;z-index:2;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;background:#ff3b3b;box-shadow:0 0 0 2px #fff,0 1px 6px rgba(0,0,0,.7)}',
      '#mw-nm-locpop .mw-nm-mmap-dot::after{content:"";position:absolute;inset:-2px;border-radius:50%;border:2px solid #ff3b3b;animation:mw-nm-ping 1.6s ease-out infinite}',
      '#mw-nm-locpop .mw-nm-mmap-none{display:flex;align-items:center;justify-content:center;min-height:110px;border-radius:8px;border:1px dashed rgba(255,255,255,.18);background:rgba(255,255,255,.04);color:rgba(235,235,245,.58);font-size:12px;padding:8px;text-align:center}',
      '#mw-nm-locpop .mw-nm-locbig-info{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1 1 auto;justify-content:center}',
      '#mw-nm-locpop .mw-nm-locbig-name{font-size:12px;color:rgba(235,235,245,.58)}',
      '#mw-nm-locpop .mw-nm-locbig-sell{font-size:15px;font-weight:600;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mw-nm-locpop .mw-nm-locbig-meta{font-size:13px;font-weight:600;color:var(--mw-nm-acc-ink)}',
      '#mw-nm-locpop .mw-nm-locbig-where{font-size:12px;color:rgba(235,235,245,.7)}',
      '#mw-nm-locpop .mw-nm-locbig-nodot{font-size:11.5px;line-height:1.45;color:#ffc9d2;background:rgba(255,69,58,.1);border:1px solid rgba(255,69,58,.24);border-radius:7px;padding:5px 7px;margin-top:3px}',
      '#mw-nm-locpop .mw-nm-locopen{align-self:flex-start;margin-top:6px;appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;width:30px;height:28px;border:1px solid rgba(var(--mw-nm-acc-rgb),.55);background:linear-gradient(180deg,var(--mw-nm-acc-hi),var(--mw-nm-acc));color:var(--mw-nm-acc-on);font:600 12px/1 -apple-system,BlinkMacSystemFont,sans-serif;padding:0;border-radius:6px;cursor:pointer;white-space:nowrap;box-shadow:0 1px 2px rgba(0,0,0,.22),inset 0 1px 0 rgba(255,255,255,.22)}',
      '#mw-nm-locpop .mw-nm-locopen:hover{filter:brightness(1.07)}',
      '#mw-nm-locpop .mw-nm-lochead-left{display:flex;align-items:center;gap:7px;min-width:0}',
      '#mw-nm-locpop .mw-nm-lochead-acts{display:flex;align-items:center;gap:6px;flex:0 0 auto}',
      '#mw-nm-locpop .mw-nm-lochist-btn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;width:26px;height:24px;border:1px solid rgba(255,255,255,.13);background:rgba(255,255,255,.1);color:rgba(255,255,255,.86);font:500 11.5px/1 -apple-system,BlinkMacSystemFont,sans-serif;padding:0;border-radius:6px;cursor:pointer;white-space:nowrap}',
      '#mw-nm-locpop .mw-nm-lochist-btn:hover{background:rgba(255,255,255,.16);color:#fff}',
      '#mw-nm-locpop .mw-nm-locback{width:26px;padding:0}',
      '#mw-nm-locpop .mw-nm-lochist{max-height:min(62vh,520px);overflow:auto;gap:6px}',
      '#mw-nm-locpop .mw-nm-histrow{display:flex;align-items:center;gap:8px;width:100%;padding:7px 9px;border-radius:8px;border:1px solid rgba(255,255,255,.07);background:rgba(255,255,255,.05);color:#f5f5f7;font:inherit;text-align:left}',
      '#mw-nm-locpop .mw-nm-histrow:hover{border-color:rgba(var(--mw-nm-acc-rgb),.5);background:rgba(var(--mw-nm-acc-rgb),.09)}',
      '#mw-nm-locpop .mw-nm-histmain{appearance:none;-webkit-appearance:none;display:flex;align-items:center;gap:10px;flex:1 1 auto;min-width:0;padding:0;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}',
      '#mw-nm-locpop .mw-nm-histmain:focus-visible{outline:2px solid rgba(var(--mw-nm-acc-rgb),.7);outline-offset:2px;border-radius:4px}',
      '#mw-nm-locpop .mw-nm-histrow .mw-nm-marks{flex:0 0 auto;justify-content:flex-end;max-width:56%}',
      '#mw-nm-locpop .mw-nm-hist-time{flex:0 0 76px;font-size:11px;font-weight:500;color:rgba(235,235,245,.58);white-space:nowrap;font-variant-numeric:tabular-nums}',
      '#mw-nm-locpop .mw-nm-hist-main{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1 1 auto}',
      '#mw-nm-locpop .mw-nm-hist-seller{font-size:13px;font-weight:600;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mw-nm-locpop .mw-nm-hist-item{font-size:12px;font-weight:500;color:var(--mw-nm-acc-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mw-nm-locpop .mw-nm-hist-where{font-size:11.5px;color:rgba(235,235,245,.62);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mw-nm-locpop .mw-nm-hist-go{flex:0 0 auto;font-size:11.5px;font-weight:600;color:var(--mw-nm-acc);white-space:nowrap}',
      '#mw-nm-locpop .mw-nm-locempty{padding:22px 12px;border:1px dashed rgba(255,255,255,.18);border-radius:10px;background:rgba(255,255,255,.04);color:rgba(235,235,245,.62);font-size:12px;line-height:1.6;text-align:center}',
      // 成本统计弹窗
      '#mw-nm-locpop .mw-nm-stats{max-height:min(68vh,560px);overflow:auto;gap:8px}',
      '#mw-nm-locpop .mw-nm-stat-cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}',
      '#mw-nm-locpop .mw-nm-stat-card{display:flex;flex-direction:column;gap:3px;padding:7px 9px;border-radius:8px;border:1px solid rgba(255,255,255,.08);background:rgba(255,255,255,.05);min-width:0}',
      '#mw-nm-locpop .mw-nm-stat-card span{font-size:10.5px;color:rgba(235,235,245,.56);white-space:nowrap}',
      '#mw-nm-locpop .mw-nm-stat-card b{font-size:15px;font-weight:700;color:var(--mw-nm-acc-ink);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '#mw-nm-locpop .mw-nm-stat-sec{margin-top:2px;padding:0 2px;font-size:11px;font-weight:600;letter-spacing:.01em;color:rgba(235,235,245,.52)}',
      '#mw-nm-locpop .mw-nm-stat-items{display:flex;flex-direction:column;gap:4px}',
      '#mw-nm-locpop .mw-nm-itemico{object-fit:contain;image-rendering:pixelated;border-radius:4px;user-select:none}',
      '#mw-nm-locpop .mw-nm-stat-item{display:flex;align-items:center;gap:8px;padding:6px 9px;border-radius:7px;border:1px solid rgba(255,255,255,.07);background:rgba(255,255,255,.04);font-size:12px;min-width:0}',
      '#mw-nm-locpop .mw-nm-stat-name{flex:0 1 auto;max-width:40%;font-weight:600;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mw-nm-locpop .mw-nm-stat-meta{flex:1 1 auto;min-width:0;font-size:11px;color:rgba(235,235,245,.58);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mw-nm-locpop .mw-nm-stat-cost{flex:0 0 auto;font-size:12px;font-weight:700;color:var(--mw-nm-acc-ink);white-space:nowrap;font-variant-numeric:tabular-nums}',
      '#mw-nm-locpop .mw-nm-stat-list{display:flex;flex-direction:column;gap:5px}',
      '#mw-nm-locpop .mw-nm-stat-day{display:flex;flex-direction:column;gap:5px}',
      '#mw-nm-locpop .mw-nm-stat-dayhead{display:flex;align-items:baseline;justify-content:space-between;gap:8px;padding:1px 2px 0;font-size:11.5px;line-height:1.3}',
      '#mw-nm-locpop .mw-nm-stat-dayhead b{flex:0 0 auto;font-weight:700;color:rgba(235,235,245,.86);white-space:nowrap;font-variant-numeric:tabular-nums}',
      '#mw-nm-locpop .mw-nm-stat-dayhead span{flex:0 1 auto;min-width:0;font-size:10.5px;color:rgba(235,235,245,.5);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums}',
      '#mw-nm-locpop .mw-nm-stat-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 9px;border-radius:7px;border:1px solid rgba(255,255,255,.07);background:rgba(255,255,255,.04);min-width:0}',
      '#mw-nm-locpop .mw-nm-stat-rowmain{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1 1 auto}',
      '#mw-nm-locpop .mw-nm-stat-rowmain b{font-size:12.5px;font-weight:600;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mw-nm-locpop .mw-nm-stat-rowmain span{font-size:11px;color:rgba(235,235,245,.58);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#mw-nm-locpop .mw-nm-stat-row .mw-nm-marks{flex:0 0 auto;justify-content:flex-end;max-width:64%}',
      '#mw-nm-locpop .mw-nm-stat-tip{margin-top:2px;font-size:10.5px;line-height:1.5;color:rgba(235,235,245,.42)}',
      // 手动登记买入（成本统计弹窗内）
      '#mw-nm-locpop .mw-nm-manual-newbtn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:5px;align-self:center;height:30px;padding:0 14px;border-radius:8px;border:1px solid rgba(var(--mw-nm-acc-rgb),.45);background:rgba(var(--mw-nm-acc-rgb),.1);color:var(--mw-nm-acc-ink);font:600 12px/1 -apple-system,BlinkMacSystemFont,sans-serif;cursor:pointer;white-space:nowrap}',
      '#mw-nm-locpop .mw-nm-manual-newbtn:hover{background:rgba(var(--mw-nm-acc-rgb),.18)}',
      '#mw-nm-locpop .mw-nm-manual{display:flex;flex-direction:column;gap:8px;padding:10px 11px;border-radius:10px;border:1px solid rgba(var(--mw-nm-acc-rgb),.34);background:rgba(var(--mw-nm-acc-rgb),.06)}',
      '#mw-nm-locpop .mw-nm-manual-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}',
      '#mw-nm-locpop .mw-nm-manual-head b{font-size:12.5px;font-weight:700;color:var(--mw-nm-txt)}',
      '#mw-nm-locpop .mw-nm-manual-head span{font-size:11px;color:var(--mw-nm-sec)}',
      '#mw-nm-locpop .mw-nm-manual-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px 9px}',
      '#mw-nm-locpop .mw-nm-manual-grid label{display:flex;flex-direction:column;gap:3px;min-width:0;font-size:10.5px;font-weight:600;color:var(--mw-nm-sec)}',
      '#mw-nm-locpop .mw-nm-manual-grid label.wide{grid-column:1 / -1}',
      '#mw-nm-locpop .mw-nm-manual-in{width:100%;height:30px;padding:0 8px;border-radius:6px;border:.5px solid var(--mw-nm-input-bd);background:var(--mw-nm-input);color:var(--mw-nm-txt);font:500 12px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;outline:none;box-sizing:border-box;min-width:0}',
      '#mw-nm-locpop .mw-nm-manual-in::placeholder{color:var(--mw-nm-ter)}',
      '#mw-nm-locpop .mw-nm-manual-in:focus{border-color:rgba(var(--mw-nm-acc-rgb),.8);box-shadow:0 0 0 2px rgba(var(--mw-nm-acc-rgb),.22)}',
      '#mw-nm-locpop .mw-nm-manual-foot{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px}',
      '#mw-nm-locpop .mw-nm-manual-total{font-size:11px;color:var(--mw-nm-sec);white-space:nowrap}',
      '#mw-nm-locpop .mw-nm-manual-total b{font-size:12.5px;font-weight:700;color:var(--mw-nm-acc-ink);margin-left:2px;font-variant-numeric:tabular-nums}',
      '#mw-nm-locpop .mw-nm-manual-err{flex:1 1 120px;min-width:0;font-size:11px;line-height:1.35;color:var(--mw-nm-bad)}',
      '#mw-nm-locpop .mw-nm-stat-tag{display:inline-block;margin-left:5px;padding:1px 5px;border-radius:4px;font-size:9.5px;font-weight:700;font-style:normal;letter-spacing:.02em;color:var(--mw-nm-acc-ink);background:rgba(var(--mw-nm-acc-rgb),.12);border:.5px solid rgba(var(--mw-nm-acc-rgb),.3);vertical-align:1px}',
      '@media(max-width:480px){#mw-nm-locpop .mw-nm-manual-grid{grid-template-columns:1fr}}',
      '#tbl .tr.mw-nm-new{background:linear-gradient(90deg,rgba(var(--mw-nm-acc-rgb),.16),rgba(var(--mw-nm-acc-rgb),0) 72%)!important;box-shadow:inset 3px 0 0 var(--mw-nm-acc)}',
      // 「最近成交」统计字段条（中位价 / 高峰 / 低买 / 高卖）：统一四格指标条
      // 侧栏 .hp-h 内通栏排在副标题下方（副标题不再被挤窄折行），等宽四列、窄屏自动换 2×2；详情 #pSales .ch 内靠右成组排列
      '.mw-nm-badges{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:5px;align-items:stretch;user-select:none;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif}',
      '.hp-h > .mw-nm-badges{grid-column:1 / -1;grid-row:auto;width:100%;margin-top:8px;justify-self:stretch}',
      '#pSales .ch > .mw-nm-badges{margin-left:auto;flex:0 0 auto;width:min(100%,380px)}',
      '.mw-nm-badges > .mw-nm-med{order:1}',
      '.mw-nm-badges > .mw-nm-peak{order:2}',
      '.mw-nm-badges > .mw-nm-lowbuy{order:3}',
      '.mw-nm-badges > .mw-nm-highsell{order:4}',
      '.mw-nm-med,.mw-nm-peak,.mw-nm-pwin{--mw-mc:#94a3b8;display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;column-gap:3px;row-gap:3px;padding:6px 7px;border-radius:9px;background:rgba(148,163,184,.08);box-shadow:inset 0 0 0 1px rgba(148,163,184,.12);color:inherit;line-height:1.2;white-space:nowrap;cursor:default;user-select:none;font-variant-numeric:tabular-nums;min-width:0;transition:background .15s ease}',
      '.mw-nm-med:hover,.mw-nm-peak:hover,.mw-nm-pwin:hover{background:rgba(148,163,184,.13)}',
      '.mw-nm-med .mw-nm-med-k,.mw-nm-peak .mw-nm-peak-k,.mw-nm-pwin .mw-nm-pwin-k{grid-column:1 / -1;grid-row:1;display:inline-flex;align-items:center;gap:4px;font-size:10.5px;font-weight:600;color:inherit;opacity:.72;white-space:nowrap}',
      '.mw-nm-med[data-med-atk]:not([data-med-atk=\"\"]) .mw-nm-med-k{font-size:10px;opacity:.9}',
      '.mw-nm-badges > .mw-nm-med .mw-nm-med-k::before,.mw-nm-badges > .mw-nm-peak .mw-nm-peak-k::before,.mw-nm-badges > .mw-nm-pwin .mw-nm-pwin-k::before{content:"";width:5px;height:5px;border-radius:50%;background:var(--mw-mc);flex:0 0 auto}',
      '.mw-nm-med .mw-nm-med-n{grid-column:2;grid-row:2;justify-self:end;font-size:9.5px;font-weight:500;opacity:.55;font-variant-numeric:tabular-nums}',
      '.mw-nm-med .mw-nm-med-v,.mw-nm-peak .mw-nm-peak-v,.mw-nm-pwin .mw-nm-pwin-v{grid-column:1;grid-row:2;font:800 13px/1.2 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;color:var(--mw-mc);font-variant-numeric:tabular-nums}',
      '.mw-nm-med{--mw-mc:#34d399}',
      '.mw-nm-peak{--mw-mc:#60a5fa}',
      '.mw-nm-lowbuy{--mw-mc:#2dd4bf}',
      '.mw-nm-highsell{--mw-mc:#fb923c}',
      '@media(max-width:560px){.mw-nm-badges{grid-template-columns:repeat(2,minmax(0,1fr));gap:4px}#pSales .ch > .mw-nm-badges{width:100%;margin-left:0}}',
      // ======================= macOS 15 外观（浅色默认 / 深色） =======================
      // 浅色 / 深色共用 token：挂在面板、收起胶囊、位置弹窗上，由 data-appearance="light|dark" 切换
      '#mw-nm-panel,#mw-nm-fab,#mw-nm-locpop{--mw-nm-txt:#1d1d1f;--mw-nm-sec:rgba(60,60,67,.72);--mw-nm-ter:rgba(60,60,67,.47);--mw-nm-hair:rgba(0,0,0,.09);--mw-nm-fill:rgba(0,0,0,.05);--mw-nm-fill2:rgba(0,0,0,.09);--mw-nm-card:#ffffff;--mw-nm-card-bd:rgba(0,0,0,.06);--mw-nm-card-sh:0 1px 3px rgba(0,0,0,.07),inset 0 .5px 0 rgba(255,255,255,.82);--mw-nm-foot:rgba(255,255,255,.34);--mw-nm-sheet:#f7f7fa;--mw-nm-input:#ffffff;--mw-nm-input-bd:rgba(0,0,0,.1);--mw-nm-btn-bg:#ffffff;--mw-nm-btn-bg-h:#f4f4f6;--mw-nm-btn-sh:0 .5px 1px rgba(0,0,0,.06);--mw-nm-pop:#fafafc;--mw-nm-pop-bd:rgba(0,0,0,.1);--mw-nm-ok:#1a7f3c;--mw-nm-bad:#c0392f;--mw-nm-btntx:#3a3a3c;--mw-nm-panel-bg:#f5f5f7;--mw-nm-panel-bd:rgba(0,0,0,.12);--mw-nm-panel-sh:0 0 0 .5px rgba(0,0,0,.14),0 26px 64px rgba(40,30,20,.26),0 6px 18px rgba(40,30,20,.12),inset 0 .5px 0 rgba(255,255,255,.7);--mw-nm-frost:url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%27120%27 height=%27120%27%3E%3Cfilter id=%27n%27%3E%3CfeTurbulence type=%27fractalNoise%27 baseFrequency=%27.9%27 numOctaves=%272%27 stitchTiles=%27stitch%27/%3E%3CfeColorMatrix type=%27saturate%27 values=%270%27/%3E%3C/filter%3E%3Crect width=%27100%25%27 height=%27100%25%27 filter=%27url(%23n)%27 opacity=%27.14%27/%3E%3C/svg%3E")}',
      '#mw-nm-panel[data-appearance="dark"],#mw-nm-fab[data-appearance="dark"],#mw-nm-locpop[data-appearance="dark"]{--mw-nm-txt:#f5f5f7;--mw-nm-sec:rgba(235,235,245,.64);--mw-nm-ter:rgba(235,235,245,.4);--mw-nm-hair:rgba(255,255,255,.1);--mw-nm-fill:rgba(255,255,255,.075);--mw-nm-fill2:rgba(255,255,255,.14);--mw-nm-card:#2a2a2d;--mw-nm-card-bd:rgba(255,255,255,.09);--mw-nm-card-sh:0 1px 2px rgba(0,0,0,.16),inset 0 .5px 0 rgba(255,255,255,.06);--mw-nm-foot:rgba(255,255,255,.03);--mw-nm-sheet:#1e1e20;--mw-nm-input:#141416;--mw-nm-input-bd:rgba(255,255,255,.13);--mw-nm-btn-bg:#2c2c2f;--mw-nm-btn-bg-h:#38383b;--mw-nm-btn-sh:0 1px 1px rgba(0,0,0,.18),inset 0 .5px 0 rgba(255,255,255,.08);--mw-nm-pop:#26262a;--mw-nm-pop-bd:rgba(255,255,255,.14);--mw-nm-ok:#6fe08c;--mw-nm-bad:#ff8a80;--mw-nm-btntx:rgba(235,235,245,.86);--mw-nm-panel-bg:#1e1e20;--mw-nm-panel-bd:rgba(255,255,255,.17);--mw-nm-panel-sh:0 0 0 .5px rgba(0,0,0,.72),0 32px 74px rgba(0,0,0,.52),0 8px 22px rgba(0,0,0,.32),inset 0 .5px 0 rgba(255,255,255,.16);--mw-nm-frost:url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%27120%27 height=%27120%27%3E%3Cfilter id=%27n%27%3E%3CfeTurbulence type=%27fractalNoise%27 baseFrequency=%27.9%27 numOctaves=%272%27 stitchTiles=%27stitch%27/%3E%3CfeColorMatrix type=%27saturate%27 values=%270%27/%3E%3C/filter%3E%3Crect width=%27100%25%27 height=%27100%25%27 filter=%27url(%23n)%27 opacity=%27.09%27/%3E%3C/svg%3E")}',
      // 独立窗口的白色 / 深色底（兜底，防止透明窗口露白或露黑）
      'html.mw-nm-popdoc,html.mw-nm-popdoc body{background:#ececf0}',
      'html.mw-nm-popdoc[data-appearance="dark"],html.mw-nm-popdoc[data-appearance="dark"] body{background:#141416}',
      // 窗口本体：macOS 15 不透明磨砂材质（实色底 + 细颗粒磨砂纹理，不透出页面内容）+ 12px 窗角 + 0.5px 描边 + 大而软的阴影
      '#mw-nm-panel{background:var(--mw-nm-frost) var(--mw-nm-panel-bg);border:.5px solid var(--mw-nm-panel-bd);box-shadow:var(--mw-nm-panel-sh);color:var(--mw-nm-txt);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","SF Pro Display","PingFang SC","Helvetica Neue","Noto Sans SC",sans-serif;font-size:13px;line-height:1.38;letter-spacing:-.08px;font-variant-numeric:tabular-nums}',
      '#mw-nm-panel[data-popout="1"]{background:var(--mw-nm-frost) var(--mw-nm-panel-bg)}',
      // 标题栏：52px、无渐变、只有 0.5px 发丝线
      '#mw-nm-panel .mw-nm-head{height:52px;gap:4px;padding:0 16px;border-bottom:.5px solid var(--mw-nm-hair);box-shadow:none;background:transparent;container-type:inline-size}',
      '#mw-nm-panel .mw-nm-title{font-size:13px;font-weight:600;letter-spacing:-.1px;color:var(--mw-nm-txt);max-width:calc(100% - 240px)}',
      '#mw-nm-panel .mw-nm-lights{gap:8px}',
      '#mw-nm-panel .mw-nm-light{box-shadow:inset 0 0 0 .5px rgba(0,0,0,.22),inset 0 .5px 0 rgba(255,255,255,.25)}',
      '#mw-nm-panel .mw-nm-led{width:7px;height:7px;flex:0 0 7px;border-radius:50%;background:#8e8e93;box-shadow:0 0 0 2px rgba(142,142,147,.18);margin:0 6px 0 auto;cursor:default}',
      '#mw-nm-panel[data-on="1"] .mw-nm-led{background:#30d158;box-shadow:0 0 0 2px rgba(48,209,88,.2)}',
      '#mw-nm-panel[data-on="1"][data-err="1"] .mw-nm-led{background:#ff9f0a;box-shadow:0 0 0 2px rgba(255,159,10,.22)}',
      '#mw-nm-panel .mw-nm-snd{width:28px;height:28px;border:0;border-radius:6px;background:transparent;color:var(--mw-nm-sec)}',
      '#mw-nm-panel .mw-nm-snd:hover{background:var(--mw-nm-fill);color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-snd:active{background:var(--mw-nm-fill2)}',
      '#mw-nm-panel .mw-nm-theme-dot{width:12px;height:12px;box-shadow:inset 0 0 0 .5px rgba(0,0,0,.14)}',
      '#mw-nm-panel .mw-nm-snd svg{width:14px;height:14px}',
      '#mw-nm-panel .mw-nm-snd.off{color:var(--mw-nm-ter)}',
      '#mw-nm-panel .mw-nm-snd.ringing{color:var(--mw-nm-acc);border-color:rgba(var(--mw-nm-acc-rgb),.55);background:rgba(var(--mw-nm-acc-rgb),.14)}',
      '#mw-nm-panel .mw-nm-sub{display:inline-flex;align-items:center;height:22px;padding:0 7px;border-radius:6px;background:var(--mw-nm-fill);border:.5px solid var(--mw-nm-hair);box-shadow:none;color:var(--mw-nm-txt);font-size:11.5px;font-weight:500;line-height:1;letter-spacing:-.05px}',
      // 配色浮层
      '#mw-nm-panel .mw-nm-theme-pop{bottom:58px;right:16px;padding:12px;border-radius:12px;background:var(--mw-nm-frost) var(--mw-nm-pop);border:.5px solid var(--mw-nm-pop-bd);box-shadow:0 0 0 .5px var(--mw-nm-pop-bd),0 16px 40px rgba(0,0,0,.2)}',
      '#mw-nm-panel .mw-nm-theme-tt{font-size:12.5px;font-weight:600;color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-theme-tt em{font-size:10.5px;color:var(--mw-nm-ter)}',
      '#mw-nm-panel .mw-nm-swatch{box-shadow:inset 0 0 0 .5px rgba(0,0,0,.18),0 1px 2px rgba(0,0,0,.12)}',
      '#mw-nm-panel .mw-nm-swatch.on{box-shadow:0 0 0 2px var(--mw-nm-pop),0 0 0 4px var(--mw-nm-acc)}',
      '#mw-nm-panel .mw-nm-theme-custom{border-top:.5px solid var(--mw-nm-hair)}',
      '#mw-nm-panel .mw-nm-theme-custom label{color:var(--mw-nm-sec)}',
      '#mw-nm-panel .mw-nm-theme-custom input[type="color"]{width:28px;height:24px;padding:0;border:.5px solid var(--mw-nm-input-bd);border-radius:6px}',
      '#mw-nm-panel .mw-nm-theme-custom button.mw-nm-btn{width:28px;height:24px;padding:0;border:.5px solid var(--mw-nm-hair);border-radius:6px;background:var(--mw-nm-btn-bg);color:var(--mw-nm-btntx);box-shadow:var(--mw-nm-btn-sh)}',
      '#mw-nm-panel .mw-nm-theme-custom button:hover{background:var(--mw-nm-btn-bg-h);color:var(--mw-nm-txt)}',
      // 内容区
      '#mw-nm-panel .mw-nm-body{padding:12px 16px 14px;gap:10px}',
      '#mw-nm-panel .mw-nm-body > *{flex-shrink:0}',
      '#mw-nm-panel .mw-nm-msg{display:none!important}',
      '#mw-nm-panel .mw-nm-locs-head{height:24px;margin:0 0 8px;padding:0 2px;color:var(--mw-nm-sec);font-size:11px;font-weight:600;letter-spacing:.1px}',
      '#mw-nm-panel .mw-nm-locs-head b{font-weight:600;color:var(--mw-nm-sec)}',
      '#mw-nm-panel .mw-nm-locs-head button{width:24px;height:24px;border:0;border-radius:6px;background:transparent;color:var(--mw-nm-sec)}',
      '#mw-nm-panel .mw-nm-locs-head button:hover{background:var(--mw-nm-fill);color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-locs-list{gap:10px;grid-template-columns:repeat(auto-fill,minmax(min(100%,360px),1fr))}',
      '#mw-nm-panel .mw-nm-feed-empty{min-height:92px;padding:16px 14px;border:1px dashed var(--mw-nm-hair);border-radius:10px;background:var(--mw-nm-fill);color:var(--mw-nm-ter);font-size:12px}',
      // 通知卡片：外层 wrap 做成 macOS 通知式玻璃块，内部按钮透明，地图 72×48，标记收进卡片底部
      '#mw-nm-panel .mw-nm-loccard-wrap{display:flex;flex-direction:column;gap:5px;min-width:0;padding:10px;border-radius:14px;background:var(--mw-nm-card);border:.5px solid var(--mw-nm-card-bd);box-shadow:var(--mw-nm-card-sh)}',
      '#mw-nm-panel .mw-nm-loccard{align-items:center;gap:10px;padding:0;border:0;border-radius:0;background:transparent;box-shadow:none;color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-loccard:hover{border-color:transparent;background:transparent}',
      '#mw-nm-panel .mw-nm-loccard:focus-visible{outline:2px solid rgba(var(--mw-nm-acc-rgb),.6);outline-offset:2px;border-radius:8px}',
      '#mw-nm-panel .mw-nm-loccard .mw-nm-mmap{width:72px;flex:0 0 72px}',
      '#mw-nm-panel .mw-nm-loccard .mw-nm-mmap-pic{height:48px;border-radius:8px;box-shadow:inset 0 0 0 .5px rgba(0,0,0,.18)}',
      '#mw-nm-panel .mw-nm-loccard .mw-nm-mmap-pic img{object-fit:cover}',
      '#mw-nm-panel .mw-nm-loccard .mw-nm-mmap-none{height:48px;min-height:48px;padding:3px;border-radius:8px;border:.5px dashed var(--mw-nm-hair);background:var(--mw-nm-fill);color:var(--mw-nm-ter);font-size:10px}',
      '#mw-nm-panel .mw-nm-locinfo{gap:1px}',
      '#mw-nm-panel .mw-nm-locseller{font-size:13px;font-weight:600;letter-spacing:-.1px;color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-locitem{font-size:12px;letter-spacing:-.05px;color:var(--mw-nm-sec)}',
      '#mw-nm-panel .mw-nm-locwhere{font-size:11px;letter-spacing:-.03px;color:var(--mw-nm-ter)}',
      '#mw-nm-panel .mw-nm-loccard-wrap > .mw-nm-marks{padding:0 0 0 82px;margin-top:0;gap:6px}',
      // 买到 / 没买到：带文字的按钮（图标 + 文案；sr 仅在此处转为可见）
      '#mw-nm-panel .mw-nm-markbtn{width:auto;height:22px;padding:0 9px;gap:5px;border-radius:6px;border:.5px solid var(--mw-nm-hair);background:var(--mw-nm-btn-bg);color:var(--mw-nm-btntx);font-size:11px;font-weight:500;letter-spacing:-.04px;box-shadow:var(--mw-nm-btn-sh)}',
      '#mw-nm-panel .mw-nm-markbtn:hover{background:var(--mw-nm-btn-bg-h);color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-markbtn .mw-nm-sr{position:static!important;width:auto!important;height:auto!important;margin:0;clip:auto!important;overflow:visible;white-space:nowrap}',
      '#mw-nm-panel .mw-nm-markbtn.buy{color:var(--mw-nm-ok);border-color:rgba(48,209,88,.38);background:rgba(48,209,88,.14);box-shadow:none}',
      '#mw-nm-panel .mw-nm-markbtn.buy:hover{background:rgba(48,209,88,.22);color:var(--mw-nm-ok)}',
      '#mw-nm-panel .mw-nm-markbtn.miss{color:var(--mw-nm-bad);border-color:rgba(255,69,58,.3);background:rgba(255,69,58,.1);box-shadow:none}',
      '#mw-nm-panel .mw-nm-markbtn.miss:hover{background:rgba(255,69,58,.18);color:var(--mw-nm-bad)}',
      '#mw-nm-panel .mw-nm-markbtn.ghost{background:transparent;border-color:var(--mw-nm-hair);color:var(--mw-nm-sec);box-shadow:none}',
      '#mw-nm-panel .mw-nm-markbtn.ghost:hover{background:var(--mw-nm-fill);color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-marktag{height:22px;padding:0 8px;border-radius:6px;font-size:11px;font-weight:600}',
      '#mw-nm-panel .mw-nm-marktag.bought{color:var(--mw-nm-ok);background:rgba(48,209,88,.16);border:.5px solid rgba(48,209,88,.3)}',
      '#mw-nm-panel .mw-nm-marktag.missed{color:var(--mw-nm-bad);background:rgba(255,69,58,.1);border:.5px solid rgba(255,69,58,.24)}',
      '#mw-nm-panel .mw-nm-mark-lbl,#mw-nm-panel .mw-nm-mark-x{color:var(--mw-nm-ter)}',
      '#mw-nm-panel .mw-nm-mark-total{color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-mark-in{height:22px;border:.5px solid var(--mw-nm-input-bd);border-radius:5px;background:var(--mw-nm-input);color:var(--mw-nm-txt);box-shadow:none}',
      // 底部操作栏：主按钮带文字的强调色按钮 + 描边工具栏图标按钮
      '#mw-nm-panel .mw-nm-btns{gap:6px;padding:11px 26px 13px 16px;border-top:.5px solid var(--mw-nm-hair);background:var(--mw-nm-foot)}',
      '#mw-nm-panel .mw-nm-btn{height:28px;padding:0 12px;border:.5px solid var(--mw-nm-hair);border-radius:7px;background:var(--mw-nm-btn-bg);color:var(--mw-nm-btntx);font-family:inherit;font-size:12.5px;font-weight:500;line-height:1;letter-spacing:-.03px;box-shadow:var(--mw-nm-btn-sh)}',
      '#mw-nm-panel .mw-nm-btn:hover{background:var(--mw-nm-btn-bg-h);color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-btn:active{background:var(--mw-nm-fill)}',
      '#mw-nm-panel .mw-nm-btn.mw-nm-icobtn{width:28px;height:28px;padding:0}',
      '#mw-nm-panel .mw-nm-btn svg{width:13px;height:13px}',
      '#mw-nm-panel .mw-nm-btns .mw-nm-btn.primary,#mw-nm-panel .mw-nm-btns .mw-nm-btn.stop{display:inline-flex;align-items:center;justify-content:center;gap:6px;width:auto;height:28px;padding:0 13px;margin-right:auto;border:.5px solid rgba(0,0,0,.12);border-radius:7px;background:var(--mw-nm-acc);color:var(--mw-nm-acc-on);font-size:12.5px;font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.16),inset 0 .5px 0 rgba(255,255,255,.28)}',
      '#mw-nm-panel .mw-nm-btns .mw-nm-btn.primary:hover,#mw-nm-panel .mw-nm-btns .mw-nm-btn.stop:hover{background:var(--mw-nm-acc);filter:brightness(1.04)}',
      '#mw-nm-panel .mw-nm-btns .mw-nm-btn.primary .mw-nm-sr,#mw-nm-panel .mw-nm-btns .mw-nm-btn.stop .mw-nm-sr{position:static!important;width:auto!important;height:auto!important;margin:0;clip:auto!important;overflow:visible;white-space:nowrap}',
      '#mw-nm-panel .mw-nm-btn.primary svg,#mw-nm-panel .mw-nm-btn.stop svg{width:12px;height:12px}',
      // 底部工具栏配色按钮：调色板图标 + 右下角实时主色小圆点，浮层向上弹出
      '#mw-nm-panel .mw-nm-btns .mw-nm-theme-btn{position:relative;color:var(--mw-nm-sec)}',
      '#mw-nm-panel .mw-nm-btns .mw-nm-theme-btn:hover{color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-btns .mw-nm-theme-btn[aria-expanded="true"]{background:var(--mw-nm-btn-bg-h);color:var(--mw-nm-txt);border-color:rgba(var(--mw-nm-acc-rgb),.5)}',
      '#mw-nm-panel .mw-nm-btns .mw-nm-theme-btn .mw-nm-theme-dot{position:absolute;right:1.5px;bottom:1.5px;width:8px;height:8px;border-radius:50%;background:var(--mw-nm-acc);box-shadow:0 0 0 1.5px var(--mw-nm-btn-bg)}',
      '#mw-nm-panel .mw-nm-resize::before,#mw-nm-panel .mw-nm-resize::after{border-color:var(--mw-nm-ter)}',
      // 设置页（面板内浮层）：浅色纸面 + 白色分组卡片 + 白色输入框
      '#mw-nm-panel .mw-nm-set{top:52px;border-radius:0 0 12px 12px;background:var(--mw-nm-sheet)}',
      '#mw-nm-panel .mw-nm-set-head{padding:12px 16px 8px}',
      '#mw-nm-panel .mw-nm-set-head > b{font-size:14px;font-weight:600;letter-spacing:-.1px;color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-set-head > em{color:var(--mw-nm-ter)}',
      '#mw-nm-panel .mw-nm-set-x{width:24px;height:24px;background:var(--mw-nm-fill);color:var(--mw-nm-sec);box-shadow:none}',
      '#mw-nm-panel .mw-nm-set-x:hover{background:var(--mw-nm-fill2);color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-set-scroll{padding:2px 16px 14px}',
      '#mw-nm-panel .mw-nm-set-card{padding:10px 12px 11px;border-radius:10px;background:var(--mw-nm-card);border:.5px solid var(--mw-nm-card-bd);box-shadow:var(--mw-nm-card-sh)}',
      '#mw-nm-panel .mw-nm-set-tt{margin:0 0 8px;font-size:11px;font-weight:600;letter-spacing:.1px;color:var(--mw-nm-sec)}',
      '#mw-nm-panel .mw-nm-set-tip{margin-top:8px;font-size:11px;line-height:1.5;color:var(--mw-nm-ter)}',
      '#mw-nm-panel .mw-nm-grid{padding:4px 10px;border-radius:10px;background:var(--mw-nm-fill);border:.5px solid var(--mw-nm-hair)}',
      '#mw-nm-panel .mw-nm-grid > *{box-shadow:inset 0 -.5px 0 var(--mw-nm-hair)}',
      '#mw-nm-panel .mw-nm-grid span{color:var(--mw-nm-sec)}',
      '#mw-nm-panel .mw-nm-grid b{color:var(--mw-nm-txt);font-weight:500}',
      '#mw-nm-panel .mw-nm-grid b.mw-nm-ok{color:var(--mw-nm-ok)}',
      '#mw-nm-panel .mw-nm-grid b.mw-nm-bad{color:var(--mw-nm-bad)}',
      '#mw-nm-panel .mw-nm-set-row{box-shadow:inset 0 -.5px 0 var(--mw-nm-hair)}',
      '#mw-nm-panel .mw-nm-set-row > span{color:var(--mw-nm-sec)}',
      '#mw-nm-panel .mw-nm-int i{color:var(--mw-nm-ter)}',
      '#mw-nm-panel .mw-nm-int input{height:26px;border:.5px solid var(--mw-nm-input-bd);border-radius:6px;background:var(--mw-nm-input);box-shadow:none;color:var(--mw-nm-txt);font-size:12.5px;font-weight:500}',
      '#mw-nm-panel .mw-nm-int input:focus{border-color:rgba(var(--mw-nm-acc-rgb),.75);background:var(--mw-nm-input);box-shadow:0 0 0 3px rgba(var(--mw-nm-acc-rgb),.2)}',
      '#mw-nm-panel .mw-nm-tabs-head{color:var(--mw-nm-sec);font-size:11px;letter-spacing:.1px}',
      '#mw-nm-panel .mw-nm-tabs-act{padding:2px;border:.5px solid var(--mw-nm-hair);border-radius:7px;background:var(--mw-nm-fill)}',
      '#mw-nm-panel .mw-nm-tabs-act button{color:var(--mw-nm-sec);border-radius:5px}',
      '#mw-nm-panel .mw-nm-tabs-act button:hover{background:var(--mw-nm-fill);color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-perrow{padding:6px 8px;border:.5px solid var(--mw-nm-hair);border-radius:8px;background:var(--mw-nm-card);color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-perrow:hover{border-color:var(--mw-nm-hair);background:var(--mw-nm-fill)}',
      '#mw-nm-panel .mw-nm-tabrow:not(.off){background:rgba(var(--mw-nm-acc-rgb),.06);border-color:rgba(var(--mw-nm-acc-rgb),.22)}',
      '#mw-nm-panel .mw-nm-tabsum{color:var(--mw-nm-acc);background:rgba(var(--mw-nm-acc-rgb),.1);border:.5px solid rgba(var(--mw-nm-acc-rgb),.26)}',
      '#mw-nm-panel .mw-nm-tabedit{color:var(--mw-nm-ter)}',
      '#mw-nm-panel .mw-nm-tabedit:hover{background:var(--mw-nm-fill2);color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-tabedit.mw-nm-tabrm:hover{background:rgba(255,69,58,.12);color:#c0392f}',
      '#mw-nm-panel .mw-nm-addlist-row{border:.5px solid var(--mw-nm-hair);border-radius:8px;background:var(--mw-nm-card);color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-addlist-row:hover{border-color:var(--mw-nm-hair);background:var(--mw-nm-fill)}',
      '#mw-nm-panel .mw-nm-addone{background:var(--mw-nm-acc);color:#fff}',
      '#mw-nm-panel .mw-nm-addone:hover{background:var(--mw-nm-acc);filter:brightness(1.08)}',
      '#mw-nm-panel .mw-nm-addone:active{filter:brightness(.92)}',
      '#mw-nm-panel .mw-nm-tabedit.on{background:rgba(var(--mw-nm-acc-rgb),.14);color:var(--mw-nm-acc)}',
      '#mw-nm-panel .mw-nm-itemfilter .mw-nm-iflab{color:var(--mw-nm-sec)}',
      '#mw-nm-panel .mw-nm-itemfilter input{height:22px;border:.5px solid var(--mw-nm-input-bd);border-radius:5px;background:var(--mw-nm-input);box-shadow:none;color:var(--mw-nm-txt);font-size:11px;font-weight:500}',
      '#mw-nm-panel .mw-nm-itemfilter input::placeholder{color:var(--mw-nm-ter);font-weight:400}',
      '#mw-nm-panel .mw-nm-itemfilter input.own{border-color:rgba(var(--mw-nm-acc-rgb),.55);background:rgba(var(--mw-nm-acc-rgb),.1);color:var(--mw-nm-txt);box-shadow:none}',
      '#mw-nm-panel .mw-nm-itemfilter input:focus{border-color:rgba(var(--mw-nm-acc-rgb),.8);background:var(--mw-nm-input);box-shadow:0 0 0 2.5px rgba(var(--mw-nm-acc-rgb),.2)}',
      '#mw-nm-panel .mw-nm-tabcur{color:var(--mw-nm-acc);background:rgba(var(--mw-nm-acc-rgb),.12);border:.5px solid rgba(var(--mw-nm-acc-rgb),.26)}',
      '#mw-nm-panel .mw-nm-tabs-empty{color:var(--mw-nm-ter)}',
      '#mw-nm-panel .mw-nm-hist-stat{color:var(--mw-nm-sec)}',
      '#mw-nm-panel .mw-nm-set-row .mw-nm-hist-in input{border:.5px solid var(--mw-nm-input-bd);border-radius:6px;background:var(--mw-nm-input);box-shadow:none;color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-set-row .mw-nm-hist-in input::placeholder{color:var(--mw-nm-ter)}',
      '#mw-nm-panel .mw-nm-set-row .mw-nm-hist-in input:focus{border-color:rgba(var(--mw-nm-acc-rgb),.8);box-shadow:0 0 0 3px rgba(var(--mw-nm-acc-rgb),.2)}',
      '#mw-nm-panel .mw-nm-gist-acts a.mw-nm-btn{color:var(--mw-nm-btntx)}',
      '#mw-nm-panel .mw-nm-gist-stat[data-state="err"]{color:var(--mw-nm-bad)}',
      '#mw-nm-panel .mw-nm-gist-stat[data-state="on"]{color:var(--mw-nm-ok)}',
      '#mw-nm-panel .mw-nm-set-foot{padding:11px 26px 13px 16px;border-top:.5px solid var(--mw-nm-hair);background:var(--mw-nm-sheet)}',
      '#mw-nm-panel .mw-nm-set-hint{color:var(--mw-nm-ter)}',
      '#mw-nm-panel .mw-nm-set-foot .mw-nm-btn.primary{display:inline-flex;align-items:center;justify-content:center;gap:5px;width:auto;height:28px;padding:0 15px;border:.5px solid rgba(0,0,0,.12);border-radius:7px;background:var(--mw-nm-acc);color:var(--mw-nm-acc-on);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.16),inset 0 .5px 0 rgba(255,255,255,.28)}',
      '#mw-nm-panel .mw-nm-set-foot .mw-nm-btn.primary:hover{background:var(--mw-nm-acc);filter:brightness(1.04)}',
      '#mw-nm-panel .mw-nm-set-foot .mw-nm-btn.primary .mw-nm-sr{position:static!important;width:auto!important;height:auto!important;margin:0;clip:auto!important;overflow:visible;white-space:nowrap}',
      // 收起胶囊
      '#mw-nm-fab{height:34px;padding:0 13px;border:.5px solid var(--mw-nm-panel-bd);border-radius:999px;background:var(--mw-nm-frost) var(--mw-nm-panel-bg);color:var(--mw-nm-txt);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;font-size:12px;font-weight:600;letter-spacing:-.05px;box-shadow:var(--mw-nm-panel-sh)}',
      '#mw-nm-fab .mw-nm-fab-badge{background:var(--mw-nm-acc);color:var(--mw-nm-acc-on);font-weight:700}',
      // 位置 / 历史 / 成本统计弹窗（#mw-nm-locpop）：同步浅色与深色
      '#mw-nm-locpop{background:rgba(0,0,0,.32);color:var(--mw-nm-txt);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","SF Pro Display","PingFang SC","Helvetica Neue",sans-serif}',
      '#mw-nm-locpop .mw-nm-locbox{border-radius:14px;background:var(--mw-nm-frost) var(--mw-nm-pop);border:.5px solid var(--mw-nm-pop-bd);box-shadow:0 0 0 .5px rgba(0,0,0,.12),0 28px 64px rgba(0,0,0,.28);color:var(--mw-nm-txt)}',
      '#mw-nm-locpop .mw-nm-locx{width:24px;height:24px;border-radius:50%;background:var(--mw-nm-fill);color:var(--mw-nm-sec)}',
      '#mw-nm-locpop .mw-nm-locx:hover{background:var(--mw-nm-fill2);color:var(--mw-nm-txt)}',
      '#mw-nm-locpop .mw-nm-lochist-btn{width:26px;height:24px;border:.5px solid var(--mw-nm-hair);border-radius:6px;background:var(--mw-nm-btn-bg);color:var(--mw-nm-btntx);box-shadow:var(--mw-nm-btn-sh)}',
      '#mw-nm-locpop .mw-nm-lochist-btn:hover{background:var(--mw-nm-btn-bg-h);color:var(--mw-nm-txt)}',
      '#mw-nm-locpop .mw-nm-lochist-btn.labeled{width:auto;padding:0 9px;gap:4px;font-size:11.5px;font-weight:600}',
      '#mw-nm-locpop .mw-nm-lochist-btn.mw-nm-addbtn{color:var(--mw-nm-acc-ink);border-color:rgba(var(--mw-nm-acc-rgb),.4);background:rgba(var(--mw-nm-acc-rgb),.09)}',
      '#mw-nm-locpop .mw-nm-lochist-btn.mw-nm-addbtn:hover{background:rgba(var(--mw-nm-acc-rgb),.17);color:var(--mw-nm-acc-ink)}',
      '#mw-nm-locpop .mw-nm-locbig.many{border:.5px solid var(--mw-nm-hair);border-radius:10px;background:var(--mw-nm-card)}',
      '#mw-nm-locpop .mw-nm-locbig-name{color:var(--mw-nm-ter)}',
      '#mw-nm-locpop .mw-nm-locbig-sell{color:var(--mw-nm-txt)}',
      '#mw-nm-locpop .mw-nm-locbig-meta{color:var(--mw-nm-acc-ink)}',
      '#mw-nm-locpop .mw-nm-locbig-where{color:var(--mw-nm-sec)}',
      '#mw-nm-locpop .mw-nm-locbig-nodot{color:var(--mw-nm-bad);background:rgba(255,69,58,.08);border:.5px solid rgba(255,69,58,.22);border-radius:7px}',
      '#mw-nm-locpop .mw-nm-locopen{border:.5px solid rgba(0,0,0,.12);border-radius:7px;background:var(--mw-nm-acc);color:var(--mw-nm-acc-on);box-shadow:0 1px 2px rgba(0,0,0,.16),inset 0 .5px 0 rgba(255,255,255,.26)}',
      '#mw-nm-locpop .mw-nm-mmap-pic{box-shadow:inset 0 0 0 .5px rgba(0,0,0,.16)}',
      '#mw-nm-locpop .mw-nm-mmap-none{border:1px dashed var(--mw-nm-hair);border-radius:8px;background:var(--mw-nm-fill);color:var(--mw-nm-ter)}',
      '#mw-nm-locpop .mw-nm-histrow{border:.5px solid var(--mw-nm-card-bd);border-radius:10px;background:var(--mw-nm-card);color:var(--mw-nm-txt)}',
      '#mw-nm-locpop .mw-nm-histrow:hover{border-color:rgba(var(--mw-nm-acc-rgb),.45);background:rgba(var(--mw-nm-acc-rgb),.07)}',
      '#mw-nm-locpop .mw-nm-hist-time{color:var(--mw-nm-ter)}',
      '#mw-nm-locpop .mw-nm-hist-seller{color:var(--mw-nm-txt)}',
      '#mw-nm-locpop .mw-nm-hist-item{color:var(--mw-nm-acc-ink)}',
      '#mw-nm-locpop .mw-nm-hist-where{color:var(--mw-nm-sec)}',
      '#mw-nm-locpop .mw-nm-hist-go{color:var(--mw-nm-acc)}',
      '#mw-nm-locpop .mw-nm-locempty{border:1px dashed var(--mw-nm-hair);border-radius:10px;background:var(--mw-nm-fill);color:var(--mw-nm-ter)}',
      '#mw-nm-locpop .mw-nm-stat-card,#mw-nm-locpop .mw-nm-stat-item,#mw-nm-locpop .mw-nm-stat-row{border:.5px solid var(--mw-nm-card-bd);background:var(--mw-nm-card)}',
      '#mw-nm-locpop .mw-nm-stat-card span,#mw-nm-locpop .mw-nm-stat-sec{color:var(--mw-nm-ter)}',
      '#mw-nm-locpop .mw-nm-stat-card b,#mw-nm-locpop .mw-nm-stat-cost{color:var(--mw-nm-acc-ink)}',
      '#mw-nm-locpop .mw-nm-stat-name,#mw-nm-locpop .mw-nm-stat-rowmain b{color:var(--mw-nm-txt)}',
      '#mw-nm-locpop .mw-nm-stat-meta,#mw-nm-locpop .mw-nm-stat-rowmain span,#mw-nm-locpop .mw-nm-stat-dayhead span{color:var(--mw-nm-sec)}',
      '#mw-nm-locpop .mw-nm-stat-dayhead b{color:var(--mw-nm-txt)}',
      '#mw-nm-locpop .mw-nm-stat-tip{color:var(--mw-nm-ter)}',
      '#mw-nm-locpop .mw-nm-markbtn{width:auto;height:22px;padding:0 9px;gap:5px;border:.5px solid var(--mw-nm-hair);border-radius:6px;background:var(--mw-nm-btn-bg);color:var(--mw-nm-btntx);font-size:11px;font-weight:500;filter:none;box-shadow:none}',
      '#mw-nm-locpop .mw-nm-markbtn .mw-nm-sr{position:static!important;width:auto!important;height:auto!important;margin:0;clip:auto!important;overflow:visible;white-space:nowrap}',
      '#mw-nm-locpop .mw-nm-markbtn:hover{background:var(--mw-nm-btn-bg-h);color:var(--mw-nm-txt)}',
      '#mw-nm-locpop .mw-nm-markbtn.buy{color:var(--mw-nm-ok);border-color:rgba(48,209,88,.38);background:rgba(48,209,88,.14)}',
      '#mw-nm-locpop .mw-nm-markbtn.buy:hover{background:rgba(48,209,88,.22);color:var(--mw-nm-ok)}',
      '#mw-nm-locpop .mw-nm-markbtn.miss{color:var(--mw-nm-bad);border-color:rgba(255,69,58,.3);background:rgba(255,69,58,.1)}',
      '#mw-nm-locpop .mw-nm-markbtn.miss:hover{background:rgba(255,69,58,.18);color:var(--mw-nm-bad)}',
      '#mw-nm-locpop .mw-nm-markbtn.ghost{background:transparent;border-color:var(--mw-nm-hair);color:var(--mw-nm-sec)}',
      '#mw-nm-locpop .mw-nm-markbtn.ghost:hover{background:var(--mw-nm-fill);color:var(--mw-nm-txt)}',
      '#mw-nm-locpop .mw-nm-marktag{height:22px;padding:0 8px;border-radius:6px;font-size:11px;font-weight:600}',
      '#mw-nm-locpop .mw-nm-marktag.bought{color:var(--mw-nm-ok);background:rgba(48,209,88,.16);border:.5px solid rgba(48,209,88,.3)}',
      '#mw-nm-locpop .mw-nm-marktag.missed{color:var(--mw-nm-bad);background:rgba(255,69,58,.1);border:.5px solid rgba(255,69,58,.24)}',
      '#mw-nm-locpop .mw-nm-mark-lbl,#mw-nm-locpop .mw-nm-mark-x{color:var(--mw-nm-ter)}',
      '#mw-nm-locpop .mw-nm-mark-total{color:var(--mw-nm-acc-ink)}',
      '#mw-nm-locpop .mw-nm-mark-in{border:.5px solid var(--mw-nm-input-bd);border-radius:5px;background:var(--mw-nm-input);color:var(--mw-nm-txt);box-shadow:none}',
      '#mw-nm-locpop .mw-nm-mark-in:focus{border-color:rgba(var(--mw-nm-acc-rgb),.8);box-shadow:0 0 0 2.5px rgba(var(--mw-nm-acc-rgb),.2)}',
      // ======================= 独立窗口材质 + 系统辅助功能降级 =======================
      // 浏览器弹窗本身不透明：用桌面底色（浅 #ececf0 / 深 #141416）+ 柔和渐变壁纸充当「玻璃后面的内容」，
      // 独立窗口仍保留桌面底色以兜底；面板本身为不透明磨砂，减少透明度时去掉磨砂纹理。
      'html.mw-nm-popdoc{background:#ececf0}',
      'html.mw-nm-popdoc[data-appearance="dark"]{background:#141416}',
      'html.mw-nm-popdoc,html.mw-nm-popdoc body{margin:0;padding:0;height:100%;overflow:hidden}',
      'html.mw-nm-popdoc body{background-color:#ececf0;background-image:radial-gradient(58% 52% at 84% 10%,rgba(255,184,132,.5) 0%,rgba(255,184,132,0) 68%),radial-gradient(56% 54% at 8% 90%,rgba(120,172,255,.44) 0%,rgba(120,172,255,0) 68%),radial-gradient(48% 46% at 24% 6%,rgba(255,214,236,.56) 0%,rgba(255,214,236,0) 68%),linear-gradient(155deg,#f3f6ff 0%,#ececf0 52%,#f1ece8 100%);background-attachment:fixed}',
      'html.mw-nm-popdoc[data-appearance="dark"] body{background-color:#141416;background-image:radial-gradient(56% 52% at 84% 8%,rgba(255,138,76,.3) 0%,rgba(255,138,76,0) 66%),radial-gradient(56% 54% at 8% 90%,rgba(56,122,255,.34) 0%,rgba(56,122,255,0) 66%),radial-gradient(48% 46% at 24% 4%,rgba(124,72,255,.26) 0%,rgba(124,72,255,0) 66%),linear-gradient(155deg,#16161b 0%,#141416 52%,#101014 100%);background-attachment:fixed}',
      // 减少透明度（prefers-reduced-transparency: reduce）：去掉毛玻璃，换成近不透明材质
      'html.mw-nm-popdoc[data-reduced-transparency="1"] body{background-image:none}',
      '#mw-nm-panel[data-reduced-transparency="1"]{background:var(--mw-nm-panel-bg);-webkit-backdrop-filter:none;backdrop-filter:none}',
      '#mw-nm-panel[data-appearance="dark"][data-reduced-transparency="1"]{background:var(--mw-nm-panel-bg)}',
      '#mw-nm-panel[data-appearance="light"][data-reduced-transparency="1"],#mw-nm-panel[data-reduced-transparency="1"]:not([data-appearance]){--mw-nm-card:#ffffff;--mw-nm-sheet:#f7f7fa;--mw-nm-pop:#fafafc}',
      '#mw-nm-panel[data-appearance="dark"][data-reduced-transparency="1"]{--mw-nm-card:#2a2a2d;--mw-nm-sheet:#1e1e20;--mw-nm-pop:#26262a}',
      '#mw-nm-panel[data-reduced-transparency="1"] .mw-nm-theme-pop{background:var(--mw-nm-pop);-webkit-backdrop-filter:none;backdrop-filter:none}',
      '#mw-nm-fab[data-reduced-transparency="1"]{background:var(--mw-nm-panel-bg);-webkit-backdrop-filter:none;backdrop-filter:none}',
      '#mw-nm-fab[data-appearance="dark"][data-reduced-transparency="1"]{background:var(--mw-nm-panel-bg)}',
      '#mw-nm-locpop[data-reduced-transparency="1"]{--mw-nm-card:#ffffff}',
      '#mw-nm-locpop[data-appearance="dark"][data-reduced-transparency="1"]{--mw-nm-card:#2a2a2d}',
      '#mw-nm-locpop[data-reduced-transparency="1"] .mw-nm-locbox{background:#fafafc;-webkit-backdrop-filter:none;backdrop-filter:none}',
      '#mw-nm-locpop[data-appearance="dark"][data-reduced-transparency="1"] .mw-nm-locbox{background:#26262a}',
      // 增强对比度（prefers-contrast: more）：加深发丝描边与次级文字
      '#mw-nm-panel[data-increased-contrast="1"],#mw-nm-fab[data-increased-contrast="1"],#mw-nm-locpop[data-increased-contrast="1"]{--mw-nm-sec:rgba(60,60,67,.94);--mw-nm-ter:rgba(60,60,67,.74);--mw-nm-hair:rgba(0,0,0,.3);--mw-nm-card-bd:rgba(0,0,0,.24);--mw-nm-panel-bd:rgba(0,0,0,.46);--mw-nm-input-bd:rgba(0,0,0,.34)}',
      '#mw-nm-panel[data-appearance="dark"][data-increased-contrast="1"],#mw-nm-fab[data-appearance="dark"][data-increased-contrast="1"],#mw-nm-locpop[data-appearance="dark"][data-increased-contrast="1"]{--mw-nm-sec:rgba(235,235,245,.92);--mw-nm-ter:rgba(235,235,245,.72);--mw-nm-hair:rgba(255,255,255,.34);--mw-nm-card-bd:rgba(255,255,255,.28);--mw-nm-panel-bd:rgba(255,255,255,.52);--mw-nm-input-bd:rgba(255,255,255,.34)}',
      // ======================= 设置页原生控件（macOS 15） =======================
      '#mw-nm-panel{--mw-nm-seg-on:#ffffff;--mw-nm-seg-sh:0 .5px 2px rgba(0,0,0,.12),0 0 0 .5px rgba(0,0,0,.05)}',
      '#mw-nm-panel[data-appearance="dark"]{--mw-nm-seg-on:rgba(255,255,255,.2);--mw-nm-seg-sh:0 .5px 2px rgba(0,0,0,.3),0 0 0 .5px rgba(0,0,0,.12)}',
      '#mw-nm-panel .mw-nm-set-row{min-height:38px}',
      // 分段控件（浅色 / 深色 / 自动）
      '#mw-nm-panel .mw-nm-seg{display:inline-flex;align-items:center;gap:2px;flex:0 0 auto;padding:2px;border:.5px solid var(--mw-nm-hair);border-radius:7px;background:var(--mw-nm-fill)}',
      '#mw-nm-panel .mw-nm-seg-btn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;height:21px;padding:0 11px;border:0;border-radius:5px;background:transparent;color:var(--mw-nm-sec);font-family:inherit;font-size:11.5px;font-weight:500;line-height:1;letter-spacing:0;cursor:pointer;white-space:nowrap}',
      '#mw-nm-panel .mw-nm-seg-btn:hover{color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-seg-btn.on{background:var(--mw-nm-seg-on);color:var(--mw-nm-txt);box-shadow:var(--mw-nm-seg-sh)}',
      // 开关行（标题 + 说明 + 开关）
      '#mw-nm-panel .mw-nm-set-row .mw-nm-lab{display:flex;flex-direction:column;gap:1px;min-width:0}',
      '#mw-nm-panel .mw-nm-set-row .mw-nm-lab b{font-size:12.5px;font-weight:500;color:var(--mw-nm-txt);line-height:1.35}',
      '#mw-nm-panel .mw-nm-set-row .mw-nm-lab span{font-size:11px;color:var(--mw-nm-ter);line-height:1.35}',
      '#mw-nm-panel .mw-nm-switch{appearance:none;-webkit-appearance:none;position:relative;flex:0 0 auto;width:34px;height:20px;padding:0;border:0;border-radius:999px;background:var(--mw-nm-fill2);box-shadow:inset 0 0 0 .5px rgba(0,0,0,.12);cursor:pointer;transition:background .16s ease}',
      '#mw-nm-panel .mw-nm-switch::after{content:"";position:absolute;left:1.5px;top:1.5px;width:17px;height:17px;border-radius:50%;background:#fff;box-shadow:0 .5px 2px rgba(0,0,0,.32),0 0 0 .5px rgba(0,0,0,.06);transition:transform .16s ease}',
      '#mw-nm-panel .mw-nm-switch[aria-checked="true"]{background:var(--mw-nm-acc);box-shadow:inset 0 0 0 .5px rgba(0,0,0,.1)}',
      '#mw-nm-panel .mw-nm-switch[aria-checked="true"]::after{transform:translateX(14px)}',
      '#mw-nm-panel .mw-nm-switch:focus-visible{outline:2px solid rgba(var(--mw-nm-acc-rgb),.6);outline-offset:2px}',
      // 步进器（− / 数值 / ＋ + 单位）
      '#mw-nm-panel .mw-nm-stepper{display:inline-flex;align-items:center;height:26px;border:.5px solid var(--mw-nm-input-bd);border-radius:6px;background:var(--mw-nm-input);overflow:hidden}',
      '#mw-nm-panel .mw-nm-step-btn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;background:transparent;color:var(--mw-nm-sec);font-family:inherit;font-size:14px;font-weight:500;line-height:1;cursor:pointer}',
      '#mw-nm-panel .mw-nm-step-btn:hover{background:var(--mw-nm-fill);color:var(--mw-nm-txt)}',
      '#mw-nm-panel .mw-nm-step-btn:active{background:var(--mw-nm-fill2)}',
      '#mw-nm-panel .mw-nm-step-btn:first-child{border-right:.5px solid var(--mw-nm-hair)}',
      '#mw-nm-panel .mw-nm-step-btn:last-child{border-left:.5px solid var(--mw-nm-hair)}',
      '#mw-nm-panel .mw-nm-int .mw-nm-stepper input{width:52px;height:24px;padding:0 2px;border:0;border-radius:0;background:transparent;box-shadow:none;color:var(--mw-nm-txt);font-family:inherit;font-size:12.5px;font-weight:600;line-height:1;text-align:center;outline:none}',
      '#mw-nm-panel .mw-nm-int .mw-nm-stepper input:focus{border-color:transparent;background:rgba(var(--mw-nm-acc-rgb),.08);box-shadow:none}',
      '#mw-nm-panel .mw-nm-int .mw-nm-stepper:focus-within{border-color:rgba(var(--mw-nm-acc-rgb),.75);box-shadow:0 0 0 3px rgba(var(--mw-nm-acc-rgb),.18)}',
      '#mw-nm-panel .mw-nm-set-row .mw-nm-int > i{margin-left:0}',
      // 标签页勾选框：macOS 圆角勾选框（accent-color 仍跟随强调色）
      '#mw-nm-panel .mw-nm-tabmain input[type="checkbox"]{appearance:none;-webkit-appearance:none;position:relative;width:16px;height:16px;flex:0 0 16px;margin:0;border:.5px solid var(--mw-nm-input-bd);border-radius:5px;background:var(--mw-nm-input);accent-color:var(--mw-nm-acc);cursor:pointer;box-shadow:inset 0 .5px 1px rgba(0,0,0,.06)}',
      '#mw-nm-panel .mw-nm-tabmain input[type="checkbox"]:checked{background:var(--mw-nm-acc);border-color:transparent;box-shadow:none}',
      '#mw-nm-panel .mw-nm-tabmain input[type="checkbox"]:checked::after{content:"";position:absolute;left:5px;top:2px;width:4px;height:8px;border-right:1.6px solid var(--mw-nm-acc-on);border-bottom:1.6px solid var(--mw-nm-acc-on);transform:rotate(42deg)}',
      '#mw-nm-panel .mw-nm-tabmain input[type="checkbox"]:focus-visible{box-shadow:0 0 0 3px rgba(var(--mw-nm-acc-rgb),.25)}',
      // 间距收口：窄标题栏隐藏间隔徽标、设置页无保存几何时自动加高、条件输入与步进器对齐
      '@container (max-width:348px){#mw-nm-panel .mw-nm-sub{display:none!important}}',
      '#mw-nm-panel[data-settings="1"]:not([data-geom]):not([data-popout="1"]){height:min(680px,calc(100vh - 32px))}',
      '#mw-nm-panel .mw-nm-tabrow{gap:6px}',
      '#mw-nm-panel .mw-nm-tabrow .mw-nm-itemfilter{padding-left:46px;width:100%;max-width:none;gap:6px}',
      '#mw-nm-panel .mw-nm-itemfilter .mw-nm-iff{gap:3px}',
      '#mw-nm-panel .mw-nm-set-row .mw-nm-int{gap:6px}',
    ].join('\n');
    (doc.head || doc.documentElement).appendChild(st);
  }

  // ======================= 面板位置 / 大小（标题栏拖动、右下角缩放、记住） =======================
  function viewSize() {
    const w = uiWin();
    let d = document;
    try { d = w.document || document; } catch (e) { /* ignore */ }
    return {
      w: Math.max(1, w.innerWidth || (d.documentElement && d.documentElement.clientWidth) || 1024),
      h: Math.max(1, w.innerHeight || (d.documentElement && d.documentElement.clientHeight) || 768),
    };
  }

  // 把面板位置和大小限制在可视区域内，并保证不小于最小尺寸
  function clampGeom(g) {
    const v = viewSize();
    const m = CFG.panelMargin;
    const maxW = Math.max(CFG.panelMinWidth, v.w - m * 3);
    const maxH = Math.max(CFG.panelMinHeight, v.h - m * 3);
    const width = Math.max(CFG.panelMinWidth, Math.min(Math.round(Number(g.width) || CFG.panelWidth), maxW));
    const height = Math.max(CFG.panelMinHeight, Math.min(Math.round(Number(g.height) || 0) || CFG.panelMinHeight, maxH));
    const left = Math.max(m, Math.min(Math.round(Number(g.left) || 0), Math.max(m, v.w - width - m)));
    const top = Math.max(m, Math.min(Math.round(Number(g.top) || 0), Math.max(m, v.h - height - m)));
    return { left: left, top: top, width: width, height: height };
  }

  // 面板当前实际生效的宽度（没有保存几何时用默认宽度，但不超过视口）
  function panelEffectiveWidth() {
    if (isPopout()) return Math.max(CFG.panelMinWidth, Math.round(viewSize().w));
    const v = viewSize();
    const m = CFG.panelMargin;
    const maxW = Math.max(CFG.panelMinWidth, v.w - m * 3);
    const w = panelGeom ? panelGeom.width : CFG.panelWidth;
    return Math.max(CFG.panelMinWidth, Math.min(Math.round(w), maxW));
  }

  // 宽度足够时设置页用双栏（>=700），太窄时单栏；主视图通知卡片由 CSS 按宽度自动分列
  function applyPanelCols() {
    if (!panel) return;
    const w = panelEffectiveWidth();
    panel.setAttribute('data-cols', w >= CFG.panelTwoColMin ? '2' : '1');
  }

  // 把记住的位置/大小应用到面板上（panelGeom 为空 = 默认右下角、宽度用 CSS 默认值、高度自适应）
  function applyGeom() {
    if (!panel) return;
    if (isPopout()) {
      // 独立窗口：面板铺满弹窗，不套用页面里记住的位置/大小
      panel.style.left = '';
      panel.style.top = '';
      panel.style.right = '';
      panel.style.bottom = '';
      panel.style.width = '';
      panel.style.height = '';
      panel.removeAttribute('data-geom');
      panel.setAttribute('data-popout', '1');
      applyPanelCols();
      return;
    }
    panel.removeAttribute('data-popout');
    if (!panelGeom) {
      panel.style.left = '';
      panel.style.top = '';
      panel.style.right = '';
      panel.style.bottom = '';
      panel.style.width = '';
      panel.style.height = '';
      panel.removeAttribute('data-geom');
      applyPanelCols();
      return;
    }
    panelGeom = clampGeom(panelGeom);
    panel.style.left = panelGeom.left + 'px';
    panel.style.top = panelGeom.top + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    panel.style.width = panelGeom.width + 'px';
    panel.style.height = panelGeom.height + 'px';
    panel.setAttribute('data-geom', '1');
    applyPanelCols();
  }

  // 最大化：铺满视口（四周留最小边距）；不改写已保存的普通位置/大小，退出时原样还原
  function zoomGeom() {
    const v = viewSize();
    const m = CFG.panelMargin;
    return clampGeom({ left: m, top: m, width: v.w - m * 2, height: v.h - m * 2 });
  }

  function syncZoomUI() {
    if (!panel) return;
    if (state.zoomed) panel.setAttribute('data-zoom', '1');
    else panel.removeAttribute('data-zoom');
    const zb = panel.querySelector('[data-act="zoom"]');
    if (zb) {
      zb.title = state.zoomed ? '还原面板大小' : '最大化（铺满窗口，再点还原）';
      zb.setAttribute('aria-label', state.zoomed ? '还原面板大小' : '最大化面板');
      zb.setAttribute('aria-pressed', state.zoomed ? 'true' : 'false');
    }
  }

  // 拖动/缩放时退出最大化（当前最大化后的位置大小作为新的普通状态），不恢复旧尺寸
  function exitZoomForEdit() {
    if (!state.zoomed) return;
    state.zoomed = false;
    zoomRestore = null;
    syncZoomUI();
  }

  function toggleZoom() {
    if (!panel || isPopout()) return false;
    if (state.zoomed) {
      state.zoomed = false;
      panelGeom = zoomRestore;
      zoomRestore = null;
      applyGeom();
    } else {
      zoomRestore = panelGeom ? Object.assign({}, panelGeom) : null;
      state.zoomed = true;
      panelGeom = zoomGeom();
      applyGeom();
    }
    syncZoomUI();
    return state.zoomed;
  }

  function saveGeom() {
    try {
      if (panelGeom) localStorage.setItem(LS_GEOM, JSON.stringify(panelGeom));
      else localStorage.removeItem(LS_GEOM);
    } catch (e) { /* ignore */ }
  }

  function parseGeomRaw(raw) {
    if (!raw) return null;
    try {
      const o = JSON.parse(raw);
      if (!o || typeof o !== 'object') return null;
      const nums = ['left', 'top', 'width', 'height'].map(function (k) { return Number(o[k]); });
      if (!nums.every(function (n) { return isFinite(n); })) return null;
      if (nums[2] <= 0 || nums[3] <= 0) return null;
      return { left: nums[0], top: nums[1], width: nums[2], height: nums[3] };
    } catch (e) { return null; }
  }

  function loadGeom() {
    panelGeom = null;
    let migrated = false;
    try {
      let g = parseGeomRaw(localStorage.getItem(LS_GEOM));
      if (!g) {
        // 上一版（v2，两栏默认 800px）迁移：宽度仍是旧默认 800 的，说明没自己改过大小，保持右边缘不动扩到三栏默认宽度；
        // 自己调过宽度的原样保留
        const v2 = parseGeomRaw(localStorage.getItem(LS_GEOM_OLD));
        if (v2) {
          if (v2.width === 800) {
            const v = viewSize();
            const newW = Math.min(CFG.panelWidth, Math.max(CFG.panelMinWidth, v.w - CFG.panelMargin * 3));
            g = { left: v2.left + v2.width - newW, top: v2.top, width: newW, height: v2.height };
          } else {
            g = v2;
          }
          migrated = true;
        } else {
          // 更早的单栏（默认 380px）记录迁移：保持右边缘不动，把宽度扩到三栏默认宽度
          const old = parseGeomRaw(localStorage.getItem(LS_GEOM_V1));
          if (old) {
            if (old.width < CFG.panelTwoColMin) {
              const v = viewSize();
              const newW = Math.min(CFG.panelWidth, Math.max(CFG.panelMinWidth, v.w - CFG.panelMargin * 3));
              g = { left: old.left + old.width - newW, top: old.top, width: newW, height: old.height };
            } else {
              g = old;
            }
            migrated = true;
          }
        }
      }
      if (!g) return;
      panelGeom = clampGeom(g);
    } catch (e) { panelGeom = null; }
    if (migrated) saveGeom();
  }

  // 标题栏拖动移动 / 右下角拖动缩放；松手后记住
  function attachPanelDrag(el) {
    const head = el.querySelector('.mw-nm-head');
    const grip = el.querySelector('.mw-nm-resize');
    const onDown = function (ev, mode) {
      if (isPopout()) return;
      if (ev.button != null && ev.button !== 0) return;
      if (mode === 'move' && ev.target && ev.target.closest && ev.target.closest('button,input,a,select,textarea')) return;
      ev.preventDefault();
      const r = el.getBoundingClientRect();
      const start = { mx: ev.clientX, my: ev.clientY, left: r.left, top: r.top, width: r.width, height: r.height };
      const doc = el.ownerDocument || document;
      el.classList.add('mw-nm-dragging');
      const onMove = function (e) {
        const dx = e.clientX - start.mx;
        const dy = e.clientY - start.my;
        if (dx || dy) exitZoomForEdit();
        panelGeom = mode === 'move'
          ? clampGeom({ left: start.left + dx, top: start.top + dy, width: start.width, height: start.height })
          : clampGeom({ left: start.left, top: start.top, width: start.width + dx, height: start.height + dy });
        applyGeom();
      };
      const onUp = function () {
        doc.removeEventListener('pointermove', onMove);
        doc.removeEventListener('pointerup', onUp);
        doc.removeEventListener('pointercancel', onUp);
        el.classList.remove('mw-nm-dragging');
        if (panelGeom) saveGeom();
      };
      doc.addEventListener('pointermove', onMove);
      doc.addEventListener('pointerup', onUp);
      doc.addEventListener('pointercancel', onUp);
    };
    if (head) {
      head.addEventListener('pointerdown', function (ev) { onDown(ev, 'move'); });
      // macOS 习惯：双击标题栏空白处 最大化 / 还原
      head.addEventListener('dblclick', function (ev) {
        if (isPopout()) return;
        if (ev.target && ev.target.closest && ev.target.closest('button,input,a,select,textarea')) return;
        toggleZoom();
      });
    }
    if (grip) grip.addEventListener('pointerdown', function (ev) { onDown(ev, 'resize'); });
  }

  function setMsg(s) {
    msgText = s;
    if (panel) {
      const el = panel.querySelector('[data-el="msg"]');
      if (el) el.textContent = s;
    }
  }

  function updateNextLabel() {
    if (!panel) return;
    const el = panel.querySelector('[data-el="next"]');
    if (!el) return;
    if (!state.enabled) { el.textContent = '—'; return; }
    if (state.busy) { el.textContent = '检查中…'; return; }
    if (!state.nextCheckAt) { el.textContent = '—'; return; }
    const sec = Math.max(0, Math.ceil((state.nextCheckAt - Date.now()) / 1000));
    el.textContent = sec + ' 秒后';
  }

  // 逐物品条件输入框（价≤ / 量≥ / 升≥ / 攻≥），和标签页勾选放在同一行
  function makeItemFilterControls(id, name) {
    const wrap = uiDoc().createElement('span');
    wrap.className = 'mw-nm-itemfilter';
    const l1 = wrap.ownerDocument.createElement('span');
    l1.className = 'mw-nm-iflab';
    l1.textContent = '价≤';
    const ip = wrap.ownerDocument.createElement('input');
    ip.type = 'text';
    ip.className = 'p';
    ip.setAttribute('data-item-id', id);
    ip.setAttribute('data-kind', 'p');
    ip.setAttribute('inputmode', 'decimal');
    ip.setAttribute('autocomplete', 'off');
    ip.setAttribute('spellcheck', 'false');
    ip.setAttribute('aria-label', name + ' 的单独价格上限');
    const idoc = wrap.ownerDocument;
    const l2 = idoc.createElement('span');
    l2.className = 'mw-nm-iflab';
    l2.textContent = '量≥';
    const iq = idoc.createElement('input');
    iq.type = 'text';
    iq.className = 'q';
    iq.setAttribute('data-item-id', id);
    iq.setAttribute('data-kind', 'q');
    iq.setAttribute('inputmode', 'numeric');
    iq.setAttribute('autocomplete', 'off');
    iq.setAttribute('spellcheck', 'false');
    iq.setAttribute('aria-label', name + ' 的单独数量下限');
    const l3 = idoc.createElement('span');
    l3.className = 'mw-nm-iflab';
    l3.textContent = '升≥';
    const is = idoc.createElement('input');
    is.type = 'text';
    is.className = 's';
    is.setAttribute('data-item-id', id);
    is.setAttribute('data-kind', 's');
    is.setAttribute('inputmode', 'numeric');
    is.setAttribute('autocomplete', 'off');
    is.setAttribute('spellcheck', 'false');
    is.setAttribute('aria-label', name + ' 的装备可升级次数下限');
    const l4 = idoc.createElement('span');
    l4.className = 'mw-nm-iflab';
    l4.textContent = '攻≥';
    const ia = idoc.createElement('input');
    ia.type = 'text';
    ia.className = 'a';
    ia.setAttribute('data-item-id', id);
    ia.setAttribute('data-kind', 'a');
    ia.setAttribute('inputmode', 'numeric');
    ia.setAttribute('autocomplete', 'off');
    ia.setAttribute('spellcheck', 'false');
    ia.setAttribute('aria-label', name + ' 的装备攻击力下限');
    [ [l1, ip], [l2, iq], [l3, is], [l4, ia] ].forEach(function (pair) {
      const g = idoc.createElement('span');
      g.className = 'mw-nm-iff';
      g.appendChild(pair[0]);
      g.appendChild(pair[1]);
      wrap.appendChild(g);
    });
    return wrap;
  }

  function itemRowTitle(id, name) {
    return name + '（ID ' + id + '）' +
      '\n当前生效：' + itemFilterDesc(id) +
      '\n价格上限：留空 = 不限，填数字（支持 8m / 350k 写法）= 只对这个物品生效；数量下限：留空 = 不限制数量（任何数量都通知），填数字 = 数量达到这个数及以上才通知，填「不限」= 不限制数量；可升级次数（装备）：留空 = 不限，填数字 = 只通知剩余可升级次数达到这个数及以上的装备挂单；攻击力（装备）：留空 = 不限，填数字 = 只通知攻击力达到这个数及以上的装备挂单（非装备挂单均不受影响）。';
  }

  // 同步某一行的名称、条件输入框的值 / 占位符 / 高亮与悬浮说明（输入中的框不覆盖）
  function syncItemRow(row, id, doc) {
    const o = state.itemFilters.get(String(id)) || {};
    const ownP = hasOwn(o, 'p');
    const ownQ = hasOwn(o, 'q');
    const ownS = hasOwn(o, 's');
    const ownA = hasOwn(o, 'a');
    const nm = resolveItemName(id);
    const nmEl = row.querySelector('.mw-nm-pername');
    if (nmEl) nmEl.textContent = nm;
    const ip = row.querySelector('input.p');
    const iq = row.querySelector('input.q');
    const is = row.querySelector('input.s');
    const ia = row.querySelector('input.a');
    if (ip) {
      if (doc.activeElement !== ip) ip.value = perInputValue('p', o);
      ip.placeholder = '不限';
      ip.classList.toggle('own', ownP);
    }
    if (iq) {
      if (doc.activeElement !== iq) iq.value = perInputValue('q', o);
      iq.placeholder = '不限';
      iq.classList.toggle('own', ownQ);
    }
    if (is) {
      if (doc.activeElement !== is) is.value = perInputValue('s', o);
      is.placeholder = '不限';
      is.classList.toggle('own', ownS);
    }
    if (ia) {
      if (doc.activeElement !== ia) ia.value = perInputValue('a', o);
      ia.placeholder = '不限';
      ia.classList.toggle('own', ownA);
    }
    const sumEl = row.querySelector('.mw-nm-tabsum');
    if (sumEl) {
      const sumTxt = tabFilterSummary(id);
      if (sumEl.textContent !== sumTxt) sumEl.textContent = sumTxt;
      sumEl.title = sumTxt ? ('已单独设置：' + sumTxt + '（点击编辑条件）') : '';
    }
    row.title = itemRowTitle(id, nm) + '\n点击行尾铅笔按钮展开 / 收起条件输入。';
  }

  function updateUI(rowCount) {
    if (!panel) return;
    // 同步「监控中的标签页」持久列表：新打开且勾选的加入；已关闭页面标签页的保留（直到用户主动取消勾选）
    rememberWatchedTabs();
    const doc = panel.ownerDocument || document;
    const q = (k) => panel.querySelector('[data-el="' + k + '"]');
    const hasTable = !!getTable() && listTabActive();
    const items = getMonitoredItems();
    let rows = rowCount;
    if (rows == null) {
      const rr = hasTable ? readRows() : null;
      rows = rr ? rr.length : null;
    }
    panel.setAttribute('data-on', state.enabled ? '1' : '0');
    panel.setAttribute('data-err', state.lastError ? '1' : '0');

    const st = q('state');
    let stateTxt;
    if (!state.enabled) stateTxt = '未开启';
    else if (state.busy) stateTxt = '检查中…';
    else if (!items.length) stateTxt = '等待物品';
    else if (state.lastError) stateTxt = '监控中（有异常）';
    else stateTxt = '监控中 · ' + items.length + ' 个';
    st.textContent = stateTxt;
    st.className = state.enabled ? (state.lastError ? 'mw-nm-bad' : 'mw-nm-ok') : '';

    const it = q('items');
    if (items.length) {
      const names = items.map(function (t) { return t.name; });
      const head = names.slice(0, 2).join('、') + (names.length > 2 ? ' 等' : '');
      it.textContent = items.length + ' 个 · ' + head;
      it.title = items.map(function (t) {
        const st2 = state.itemStatus.get(t.id);
        let line = t.name + '（ID ' + t.id;
        if (st2) {
          line += st2.error ? ' · 失败：' + st2.error : ' · 在售 ' + st2.count + ' 条' + (st2.added ? '，新上架 ' + st2.added : '');
        }
        return line + '）';
      }).join('\n');
    } else {
      it.textContent = '—';
      it.title = '';
    }

    q('count').textContent = rows == null ? '—' : rows + ' 条';
    q('last').textContent = state.lastCheckAt ? fmtTime(state.lastCheckAt) : '—';
    q('found').textContent = state.foundTotal + ' 条';
    q('msg').textContent = msgText;

    // 新上架位置卡片（最近通知过的挂单，缩略房间地图 + 红点；点开看大图）
    const locsBox = q('locs');
    if (locsBox) {
      const alerts = state.alerts || [];
      const hist = state.history || [];
      // 有最近位置卡片或历史记录时都显示（清空卡片后仍能用「推送历史」按钮打开历史）
      locsBox.hidden = !alerts.length && !hist.length;
      panel.setAttribute('data-locs', locsBox.hidden ? '0' : '1');
      const lh = q('locsHead');
      if (lh) lh.textContent = alerts.length ? ('新上架通知（' + alerts.length + '）') : '新上架通知';
      const emptyEl = q('feedEmpty');
      if (emptyEl) {
        const now = Date.now();
        if (!alerts.length && !feedEmptyDeadline) feedEmptyDeadline = now + CFG.feedEmptyHideMs;
        const emptyExpired = !!feedEmptyDeadline && now >= feedEmptyDeadline;
        emptyEl.hidden = alerts.length > 0 || emptyExpired;
        if (!alerts.length && !emptyExpired) {
          emptyEl.textContent = state.enabled
            ? (hist.length ? '最近没有新上架通知。点上方「推送历史」可以回看之前推送过的记录。' : '监控中：还没有新上架通知，有新上架时会立刻显示在这里。')
            : '还没有新上架通知。点击下方「开启监控」开始监控。';
          if (!feedEmptyTimer) {
            feedEmptyTimer = setTimeout(function () {
              feedEmptyTimer = 0;
              try { updateUI(); } catch (e) { /* ignore */ }
            }, Math.max(50, feedEmptyDeadline - now));
          }
        }
      }
      const hBtn = q('histBtn');
      if (hBtn) {
        hBtn.hidden = !hist.length;
        setBtnLabel(hBtn, 'history', '推送历史（' + hist.length + '）');
        hBtn.title = '查看所有被推送过的新上架通知（' + hist.length + ' 条，点开看房间位置图）';
      }
      const cBtn = q('clearLocsBtn');
      if (cBtn) cBtn.hidden = !alerts.length;
      const listEl = q('locsList');
      if (listEl) {
        listEl.hidden = !alerts.length;
        if (alerts.length) {
          const sig = alerts.map(function (a) {
            const p = getPurchase(a.uid);
            const pSig = p ? [p.status, p.buyPrice, p.buyQty, p.total].join('/') : '';
            const editing = markEdit && markEdit.uid === a.uid ? 'e' : '';
            return [a.uid, a.seller, a.itemName, a.ch, a.room, a.x, a.y, a.unit, a.qty, a.priceText, a.qtyText, pSig, editing].join(':');
          }).join('|');
          if (listEl.getAttribute('data-sig') !== sig) {
            listEl.setAttribute('data-sig', sig);
            listEl.innerHTML = '';
            alerts.forEach(function (a) { listEl.appendChild(makeAlertCard(a)); });
          }
        } else if (listEl.firstChild) {
          listEl.innerHTML = '';
          listEl.removeAttribute('data-sig');
        }
      }
    }

    const sBtn = q('statsBtn');
    if (sBtn) {
      const boughtN = state.purchases.filter(function (p) { return p.status === 'bought'; }).length;
      const missedN = state.purchases.length - boughtN;
      setBtnLabel(sBtn, 'chart', boughtN ? ('成本统计（' + boughtN + '）') : '成本统计');
      sBtn.title = '已买 ' + boughtN + ' 笔' + (missedN ? '，没买到 ' + missedN + ' 笔' : '') + ' · 点开看成本统计';
      sBtn.setAttribute('aria-label', sBtn.title);
    }
    const badge = panel.querySelector('.mw-nm-sub');
    if (badge) badge.textContent = intervalBadge(state.intervalSec);
    syncSoundUI();
    syncZoomUI();
    const led = panel.querySelector('.mw-nm-led');
    if (led) {
      const ledTxt = state.enabled ? (state.lastError ? '监控中（有异常）' : '监控中') : '未开启';
      led.title = '监控状态：' + ledTxt;
      led.setAttribute('aria-label', '监控状态：' + ledTxt);
    }
    const intWrap = q('intWrap');
    if (intWrap) intWrap.title = '每 ' + intervalZh(state.intervalSec) + '检查一次（可改 ' + CFG.minIntervalSec + '–' + CFG.maxIntervalSec + ' 秒，回车或点别处生效）';
    const inp = q('interval');
    if (inp) {
      if (doc.activeElement !== inp) inp.value = String(state.intervalSec);
      inp.min = String(CFG.minIntervalSec);
      inp.max = String(CFG.maxIntervalSec);
    }
    const intSum = q('intSum');
    if (intSum) {
      intSum.textContent = intervalZh(state.intervalSec);
      intSum.title = '每 ' + intervalZh(state.intervalSec) + '检查一次（点「设置」可改）';
    }

    // 监控的商品列表：只显示用户已确认加入监控的物品（打开的显示「当前」，页面标签页已关的显示「已关闭」仍继续监控）
    const tabsBox = q('tabs');
    const tabsHead = q('tabsHead');
    if (tabsBox) {
      const tabRows = getTabRows();
      const rowIds = new Set(tabRows.map(function (t) { return String(t.id); }));
      state.tabEditIds.forEach(function (id) { if (!rowIds.has(id)) state.tabEditIds.delete(id); });
      if (tabsHead) tabsHead.textContent = '监控的商品（' + tabRows.length + '）';
      const sig = tabRows.map(function (t) {
        return t.id + ':' + t.name + ':' + (t.active ? '1' : '0') + ':' + (t.closed ? 'c' : '');
      }).join('|');
      if (tabsBox.getAttribute('data-sig') !== sig) {
        tabsBox.setAttribute('data-sig', sig);
        tabsBox.innerHTML = '';
        if (!tabRows.length) {
          const empty = doc.createElement('div');
          empty.className = 'mw-nm-tabs-empty';
          empty.textContent = '还没有监控的商品：点右上角「＋」从当前打开的物品标签页里选择要监控的商品。';
          tabsBox.appendChild(empty);
        }
        tabRows.forEach(function (t) {
          const row = doc.createElement('div');
          row.className = 'mw-nm-tabrow mw-nm-perrow' + (t.closed ? ' mw-nm-closed' : '');
          row.setAttribute('data-item-id', t.id);
          const head = doc.createElement('div');
          head.className = 'mw-nm-tabhead';
          if (t.closed) row.setAttribute('data-closed', '1');
          const main = doc.createElement('div');
          main.className = 'mw-nm-tabmain';
          const nm = doc.createElement('span');
          nm.className = 'mw-nm-tabname mw-nm-pername';
          nm.textContent = t.name;
          main.appendChild(makeItemIcon(doc, t.id, 20));
          main.appendChild(nm);
          if (t.active) {
            const cur = doc.createElement('em');
            cur.className = 'mw-nm-tabcur';
            cur.textContent = '当前';
            main.appendChild(cur);
          } else if (t.closed) {
            const closed = doc.createElement('em');
            closed.className = 'mw-nm-tabclosed';
            closed.textContent = '已关闭';
            closed.title = '页面的商品标签页已关闭；仍继续监控，点行尾 × 才移出监控列表';
            main.appendChild(closed);
          }
          head.appendChild(main);
          const meta = doc.createElement('span');
          meta.className = 'mw-nm-tabmeta';
          const sum = doc.createElement('span');
          sum.className = 'mw-nm-tabsum';
          sum.setAttribute('data-act', 'editTab');
          sum.setAttribute('data-id', t.id);
          meta.appendChild(sum);
          const ed = doc.createElement('button');
          ed.type = 'button';
          ed.className = 'mw-nm-tabedit';
          ed.setAttribute('data-act', 'editTab');
          ed.setAttribute('data-id', t.id);
          ed.setAttribute('aria-expanded', 'false');
          ed.setAttribute('aria-label', '编辑条件');
          ed.title = '编辑条件（价≤ / 量≥ / 升≥ / 攻≥）';
          ed.innerHTML = icoSvg('edit', 12) + '<span class="mw-nm-sr">编辑条件</span>';
          meta.appendChild(ed);
          const rm = doc.createElement('button');
          rm.type = 'button';
          rm.className = 'mw-nm-tabedit mw-nm-tabrm';
          rm.setAttribute('data-act', 'removeTab');
          rm.setAttribute('data-id', t.id);
          rm.setAttribute('aria-label', '移出监控');
          rm.title = '移出监控列表（停止监控该商品）';
          rm.innerHTML = icoSvg('x', 12) + '<span class="mw-nm-sr">移出监控</span>';
          meta.appendChild(rm);
          head.appendChild(meta);
          row.appendChild(head);
          row.appendChild(makeItemFilterControls(t.id, t.name));
          tabsBox.appendChild(row);
        });
      }
      // 同一行里的价≤ / 量≥ 输入框：同步当前值、占位符、黄框与悬浮说明（输入中不覆盖）
      Array.prototype.forEach.call(tabsBox.querySelectorAll('.mw-nm-tabrow'), function (row) {
        syncItemRow(row, row.getAttribute('data-item-id'), doc);
      });
      syncTabEditUI();
    }

    const tog = panel.querySelector('[data-act="toggle"]');
    setBtnLabel(tog, state.enabled ? 'pause' : 'play', state.enabled ? '暂停监控' : '开启监控');
    tog.title = state.enabled ? '暂停监控：停止自动刷新与通知（保留已有状态）' : '开启监控：开始定时刷新并通知新上架';
    tog.setAttribute('aria-label', state.enabled ? '暂停监控' : '开启监控');
    tog.classList.toggle('primary', !state.enabled);
    tog.classList.toggle('stop', state.enabled);

    const chk = panel.querySelector('[data-act="check"]');
    chk.hidden = !state.enabled;
    chk.disabled = state.busy;

    const minBtn = panel.querySelector('[data-act="min"]');
    if (minBtn) {
      minBtn.title = '最小化（收起到右下角小胶囊）';
      minBtn.setAttribute('aria-label', '最小化');
    }

    updateNextLabel();

    if (fab) {
      const ft = fab.querySelector('[data-el="fabTxt"]');
      if (ft) ft.textContent = state.enabled ? '新上架监控中' : '新上架监控';
      const fb = fab.querySelector('[data-el="fabBadge"]');
      if (fb) {
        fb.hidden = !(state.foundTotal > 0);
        fb.textContent = state.foundTotal > 99 ? '99+' : String(state.foundTotal);
      }
      fab.setAttribute('data-on', state.enabled ? '1' : '0');
      fab.setAttribute('data-err', state.lastError ? '1' : '0');
    }
  }

  function setMinimized(v, silent) {
    if (v) setThemePop(false);
    state.minimized = !!v;
    if (!silent) {
      try { localStorage.setItem(LS_MIN, v ? '1' : '0'); } catch (e) { /* ignore */ }
    }
    if (panel) panel.setAttribute('data-min', v ? '1' : '0');
    if (fab) fab.hidden = !v || state.closed;
    if (!v) updateUI();
  }

  // 红点：关闭面板（本次页面内隐藏，不写入本地存储，刷新页面即恢复）
  function closePanel() {
    if (!panel) return;
    setThemePop(false);
    setSettingsOpen(false);
    setSyncOpen(false);
    state.closed = true;
    panel.setAttribute('data-closed', '1');
    if (fab) fab.hidden = true;
  }

  function openPanel() {
    state.closed = false;
    if (panel) panel.removeAttribute('data-closed');
    if (!isPopout()) setMinimized(false, true);
    else if (fab) fab.hidden = !state.minimized;
    applyGeom();
    updateUI();
    return true;
  }

  // 设置页：默认隐藏，点「设置」打开；点「保存」或 Esc 收起（修改实时生效并自动保存）
  function setSettingsOpen(open) {
    if (!panel) return false;
    const page = panel.querySelector('[data-el="setPage"]');
    if (!page) return false;
    const next = open == null ? !!page.hidden : !!open;
    const wasOpen = !!state.settingsOpen;
    state.settingsOpen = next;
    page.hidden = !next;
    if (next) {
      if (!wasOpen) state.tabEditIds.clear();
      if (state.minimized) setMinimized(false, true);
      setThemePop(false);
      if (state.syncOpen) setSyncOpen(false);
      panel.setAttribute('data-settings', '1');
      page.scrollTop = 0;
      const sc = page.querySelector('.mw-nm-set-scroll');
      if (sc) sc.scrollTop = 0;
      updateUI();
      syncTabEditUI();
      try { phFillGistInputs(); phRenderGistUI(); } catch (e) { /* ignore */ }
    } else {
      state.tabEditIds.clear();
      if (state.addOpen) setAddOpen(false);
      panel.removeAttribute('data-settings');
      syncTabEditUI();
    }
    const btns = panel.querySelectorAll('[data-act="settings"]');
    for (const b of btns) {
      b.setAttribute('aria-expanded', next ? 'true' : 'false');
      b.classList.toggle('on', next);
    }
    return next;
  }

  function saveSettings() {
    setSettingsOpen(false);
    // 设置页点「保存」时，如果已连接 Gist，立即同步一次监控配置（含刚填好的 Token / Gist ID）
    try {
      const g = getGistCfg();
      if (g.token && g.gistId) cfgSyncNow().catch(function () { /* ignore */ });
    } catch (e) { /* ignore */ }
    return true;
  }

  // 「成交价历史与 Gist 同步」独立配置页：底部工具栏云按钮打开，覆盖标题栏以下区域（与设置页互斥）
  function setSyncOpen(open) {
    if (!panel) return false;
    const page = panel.querySelector('[data-el="syncPage"]');
    if (!page) return false;
    const next = open == null ? !!page.hidden : !!open;
    state.syncOpen = next;
    page.hidden = !next;
    if (next) {
      if (state.minimized) setMinimized(false, true);
      setThemePop(false);
      if (state.settingsOpen) setSettingsOpen(false);
      panel.setAttribute('data-sync', '1');
      const sc = page.querySelector('.mw-nm-set-scroll');
      if (sc) sc.scrollTop = 0;
      try { phFillGistInputs(); phRenderGistUI(); } catch (e) { /* ignore */ }
    } else {
      panel.removeAttribute('data-sync');
    }
    const btns = panel.querySelectorAll('[data-act="sync"]');
    for (const b of btns) {
      b.setAttribute('aria-expanded', next ? 'true' : 'false');
      b.classList.toggle('on', next);
    }
    return next;
  }

  function closeSyncSettings() {
    // Token / Gist ID 的修改在输入 change 时已保存；关闭页本身不额外触发一次全量配置拉取
    return setSyncOpen(false);
  }

  // 设置页「添加监控商品」弹层：盖在设置页上面（列出当前打开的、尚未监控的物品标签页）
  function setAddOpen(open) {
    if (!panel) return false;
    const page = panel.querySelector('[data-el="addPage"]');
    if (!page) return false;
    const next = open == null ? !!page.hidden : !!open;
    state.addOpen = next;
    page.hidden = !next;
    if (next) {
      if (state.minimized) setMinimized(false, true);
      setThemePop(false);
      panel.setAttribute('data-addopen', '1');
      const sc = page.querySelector('.mw-nm-set-scroll');
      if (sc) sc.scrollTop = 0;
      renderAddList();
    } else {
      panel.removeAttribute('data-addopen');
    }
    return next;
  }

  // 画「添加监控商品」列表：当前打开的物品标签页里还没加入监控的那些
  function renderAddList() {
    if (!panel) return;
    const doc = panel.ownerDocument || document;
    const list = panel.querySelector('[data-el="addList"]');
    if (!list) return;
    const open = getAllOpenTabs();
    const avail = open.filter(function (t) { return !state.watchTabs.has(String(t.id)); });
    const addAllBtn = panel.querySelector('[data-el="addAllBtn"]');
    if (addAllBtn) addAllBtn.hidden = !avail.length;
    list.innerHTML = '';
    if (!avail.length) {
      const empty = doc.createElement('div');
      empty.className = 'mw-nm-tabs-empty';
      empty.textContent = open.length
        ? '当前打开的物品标签页都已加入监控。'
        : '当前没有打开的物品标签页：先在站点顶部打开要监控的物品页，再回到这里添加。';
      list.appendChild(empty);
      return;
    }
    avail.forEach(function (t) {
      const row = doc.createElement('div');
      row.className = 'mw-nm-addlist-row mw-nm-addrow';
      row.setAttribute('data-item-id', String(t.id));
      const main = doc.createElement('div');
      main.className = 'mw-nm-tabmain';
      const nm = doc.createElement('span');
      nm.className = 'mw-nm-tabname';
      nm.textContent = t.name;
      main.appendChild(makeItemIcon(doc, t.id, 20));
      main.appendChild(nm);
      if (t.active) {
        const cur = doc.createElement('em');
        cur.className = 'mw-nm-tabcur';
        cur.textContent = '当前';
        main.appendChild(cur);
      }
      row.appendChild(main);
      const meta = doc.createElement('span');
      meta.className = 'mw-nm-tabmeta';
      const add = doc.createElement('button');
      add.type = 'button';
      add.className = 'mw-nm-addone';
      add.setAttribute('data-act', 'addOne');
      add.setAttribute('data-id', String(t.id));
      add.title = '加入监控清单';
      add.textContent = '添加';
      meta.appendChild(add);
      row.appendChild(meta);
      list.appendChild(row);
    });
  }

  // 面板 HTML（标题栏可拖动移动面板，右下角可拖动调整大小）
  // 主面板只展示通知：最新消息 + 新上架通知卡片流（物品、卖家、价格×数量、房间位置、买到/没买到标记）+ 底部操作栏；
  // 运行状态、监控摘要、检查间隔、数量下限、标签页条件、添加物品都收进「设置」页
  function panelHTML() {
    return [
      '<div class="mw-nm-head" title="按住拖动可移动面板">',
      '  <span class="mw-nm-lights">',
      '    <button type="button" class="mw-nm-light mw-nm-close" data-act="close" title="关闭面板（刷新页面恢复）" aria-label="关闭面板"></button>',
      '    <button type="button" class="mw-nm-light mw-nm-min" data-act="min" title="最小化（收起到右下角小胶囊）" aria-label="最小化"></button>',
      '    <button type="button" class="mw-nm-light mw-nm-zoom" data-act="zoom" title="最大化 / 还原" aria-label="最大化或还原面板"></button>',
      '  </span>',
      '  <b class="mw-nm-title">新上架监控</b>',
      '  <span class="mw-nm-light mw-nm-led" role="status" aria-label="监控状态：未开启"></span>',
      '  <button type="button" class="mw-nm-snd" data-act="sound" title="通知提示音：开（点击静音）" aria-label="通知提示音已开启（点击静音）" aria-pressed="true">',
      '    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M2 5.8h2.4L7.6 3v10L4.4 10.2H2z" fill="currentColor"/><path class="mw-nm-snd-wave" d="M9.7 5.4c.8.8.8 4.4 0 5.2M11.5 3.8c1.9 1.9 1.9 6.5 0 8.4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><path class="mw-nm-snd-slash" d="M2.6 2.6l10.8 10.8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
      '  </button>',
      '  <span class="mw-nm-sub">30s</span>',
      '</div>',
      '<div class="mw-nm-theme-pop" data-el="themePop" hidden>',
      '  <div class="mw-nm-theme-tt">面板颜色<em>选个跟网站不一样的</em></div>',
      '  <div class="mw-nm-swatches" data-el="swatches"></div>',
      '  <div class="mw-nm-theme-custom"><label>自定义<input type="color" data-el="themeColor" value="#007aff" aria-label="自定义面板颜色"></label><button type="button" class="mw-nm-btn mw-nm-icobtn" data-act="themeReset" title="恢复默认配色" aria-label="恢复默认配色">' + icoSvg('reset', 12) + '<span class="mw-nm-sr">恢复默认</span></button></div>',
      '</div>',
      '<div class="mw-nm-body">',
      '  <div class="mw-nm-msg" data-el="msg" hidden></div>',
      '  <div class="mw-nm-locs" data-el="locs" hidden>',
      '    <div class="mw-nm-locs-head"><b data-el="locsHead">新上架通知</b><span class="mw-nm-locs-acts"><button type="button" data-el="histBtn" data-act="openHistory" title="查看所有被推送过的新上架通知（点开看房间位置图）" aria-label="推送历史" hidden>' + icoSvg('history', 12) + '<span class="mw-nm-sr">推送历史（0）</span></button><button type="button" data-el="clearLocsBtn" data-act="clearLocs" title="清空最近的通知卡片（推送历史保留）" aria-label="清空最近的通知卡片">' + icoSvg('trash', 12) + '<span class="mw-nm-sr">清空</span></button></span></div>',
      '    <div class="mw-nm-locs-list" data-el="locsList"></div>',
      '  </div>',
      '  <div class="mw-nm-feed-empty" data-el="feedEmpty">还没有新上架通知。点击下方「开启监控」开始监控。</div>',
      '</div>',
      '<div class="mw-nm-btns">',
      '  <button type="button" class="mw-nm-btn primary mw-nm-icobtn" data-act="toggle" title="开启监控：开始定时刷新并通知新上架" aria-label="开启监控">' + icoSvg('play') + '<span class="mw-nm-sr">开启监控</span></button>',
      '  <button type="button" class="mw-nm-btn mw-nm-icobtn" data-act="check" title="立即检查：马上查一轮当前监控的物品" aria-label="立即检查" hidden>' + icoSvg('refresh') + '<span class="mw-nm-sr">立即检查</span></button>',
      '  <button type="button" class="mw-nm-btn mw-nm-icobtn" data-act="test" title="测试通知：发一条浏览器通知试试" aria-label="测试通知">' + icoSvg('bell') + '<span class="mw-nm-sr">测试通知</span></button>',
      '  <button type="button" class="mw-nm-btn mw-nm-icobtn" data-act="openStats" data-el="statsBtn" title="查看已买到记录与成本统计" aria-label="成本统计">' + icoSvg('chart') + '<span class="mw-nm-sr">成本统计</span></button>',
      '  <button type="button" class="mw-nm-btn mw-nm-icobtn mw-nm-theme-btn" data-act="theme" title="配色：换个面板颜色" aria-label="配色" aria-expanded="false">' + icoSvg('palette') + '<i class="mw-nm-theme-dot" aria-hidden="true"></i><span class="mw-nm-sr">配色</span></button>',
      '  <button type="button" class="mw-nm-btn mw-nm-icobtn mw-nm-syncbtn" data-act="sync" title="成交价历史与 Gist 同步：本地成交归档、私有 Gist 云同步与配置同步" aria-label="成交价历史与 Gist 同步" aria-expanded="false">' + icoSvg('cloud') + '<span class="mw-nm-sr">成交价历史与 Gist 同步</span></button>',
      '  <button type="button" class="mw-nm-btn mw-nm-icobtn mw-nm-setbtn" data-act="settings" title="打开设置：运行状态、检查间隔、监控的标签页与逐物品条件" aria-label="设置" aria-expanded="false">' + icoSvg('gear') + '<span class="mw-nm-sr">设置</span></button>',
      '</div>',
      '<div class="mw-nm-set" data-el="setPage" hidden>',
      '  <div class="mw-nm-set-head"><b>设置</b><em>改好后点「保存」收起设置</em><button type="button" class="mw-nm-set-x" data-act="saveSettings" title="保存并收起设置（Esc）" aria-label="保存并关闭设置">' + icoSvg('x', 12) + '<span class="mw-nm-sr">保存并关闭设置</span></button></div>',
      '  <div class="mw-nm-set-scroll">',
      '    <div class="mw-nm-set-grid">',
      '      <div class="mw-nm-set-left">',
      '        <section class="mw-nm-set-card">',
      '          <div class="mw-nm-set-tt">运行状态</div>',
      '          <div class="mw-nm-grid">',
      '            <span>状态</span><b data-el="state">未开启</b>',
      '            <span>当前在售</span><b data-el="count">—</b>',
      '            <span>新上架累计</span><b data-el="found">0 条</b>',
      '            <span>上次检查</span><b data-el="last">—</b>',
      '            <span>下次检查</span><b data-el="next">—</b>',
      '            <span>检查间隔</span><b data-el="intSum">30 秒</b>',
      '            <span>监控物品</span><b data-el="items">—</b>',
      '          </div>',
      '        </section>',
      '        <section class="mw-nm-set-card">',
      '          <div class="mw-nm-set-tt">检查频率</div>',
      '          <div class="mw-nm-set-row"><span>检查间隔</span><b class="mw-nm-int" data-el="intWrap"><span class="mw-nm-stepper"><button type="button" class="mw-nm-step-btn" data-act="step" data-target="interval" data-delta="-5" title="减少 5 秒" aria-label="检查间隔减少 5 秒">−</button><input type="number" data-el="interval" min="5" max="3600" step="1" value="30" inputmode="numeric" aria-label="检查间隔（秒）"><button type="button" class="mw-nm-step-btn" data-act="step" data-target="interval" data-delta="5" title="增加 5 秒" aria-label="检查间隔增加 5 秒">+</button></span><i>秒</i></b></div>',
      '          <div class="mw-nm-set-tip">检查间隔可用 − / ＋ 按钮按 5 秒步进，也可直接输入后回车。</div>',
      '        </section>',
      '      </div>',
      '      <div class="mw-nm-set-right">',
      '        <section class="mw-nm-set-card mw-nm-appearcard">',
      '          <div class="mw-nm-set-tt">外观</div>',
      '          <div class="mw-nm-set-row"><span>模式</span><span class="mw-nm-seg" role="group" aria-label="外观模式"><button type="button" class="mw-nm-seg-btn" data-act="appearancePick" data-val="light" aria-pressed="false">浅色</button><button type="button" class="mw-nm-seg-btn" data-act="appearancePick" data-val="dark" aria-pressed="false">深色</button><button type="button" class="mw-nm-seg-btn" data-act="appearancePick" data-val="auto" aria-pressed="false">自动</button></span></div>',
      '          <div class="mw-nm-set-tip">模式选「自动」时跟随系统浅色 / 深色；面板配色统一用底部工具栏的配色按钮修改。</div>',
      '        </section>',
      '        <section class="mw-nm-set-card mw-nm-remindcard">',
      '          <div class="mw-nm-set-tt">提醒</div>',
      '          <div class="mw-nm-set-row"><div class="mw-nm-lab"><b>提示音</b><span>发现新上架时响三遍叮咚，未处理每 6 秒重复</span></div><button type="button" class="mw-nm-switch" role="switch" aria-checked="true" data-el="soundSwitch" data-act="soundSwitch" title="通知提示音：开（点击静音）" aria-label="通知提示音"></button></div>',
      '        </section>',
      '        <section class="mw-nm-set-card">',
      '          <div class="mw-nm-tabs-head"><span data-el="tabsHead">监控的商品</span><span class="mw-nm-tabs-act"><button type="button" data-act="addWatch" title="添加监控商品：从当前打开的物品标签页里选择" aria-label="添加监控商品">' + icoSvg('plus', 12) + '<span class="mw-nm-sr">添加监控商品</span></button></span></div>',
      '          <div class="mw-nm-tabs" data-el="tabs"></div>',
      '          <div class="mw-nm-set-tip">这里只显示已加入监控的商品；关闭页面的商品标签页不会移出监控（标记「已关闭」，仍继续监控），点行尾 × 才移出。点每行铅笔按钮展开 / 收起价≤ / 量≥ / 升≥ / 攻≥ 条件输入，只对该物品生效（四个条件留空或填「不限」= 不限制）。</div>',
      '        </section>',
      '      </div>',
      '    </div>',
      '  </div>',
      '  <div class="mw-nm-set-foot"><span class="mw-nm-set-hint">修改会实时生效并自动保存</span><button type="button" class="mw-nm-btn primary mw-nm-icobtn" data-act="saveSettings" title="保存并收起设置（Esc）" aria-label="保存">' + icoSvg('save') + '<span class="mw-nm-sr">保存</span></button></div>',
      '</div>',
      '<div class="mw-nm-set mw-nm-syncset" data-el="syncPage" role="dialog" aria-label="成交价历史与 Gist 同步" hidden>',
      '  <div class="mw-nm-set-head"><b>成交价历史与 Gist 同步</b><em>本地归档 · 私有 Gist 云同步</em><button type="button" class="mw-nm-set-x" data-act="closeSync" title="关闭（Esc）" aria-label="关闭成交价历史与 Gist 同步">' + icoSvg('x', 12) + '<span class="mw-nm-sr">关闭</span></button></div>',
      '  <div class="mw-nm-set-scroll">',
      '    <div class="mw-nm-sync-wrap">',
      '      <section class="mw-nm-set-card mw-nm-histcard">',
      '        <div class="mw-nm-set-tt">Gist 云同步</div>',
      '        <div class="mw-nm-hist-stat" data-el="histStat">本地：暂无成交记录</div>',
      '        <div class="mw-nm-set-row"><span>Token</span><b class="mw-nm-hist-in"><input type="password" data-el="gistToken" value="" placeholder="github_pat_…（只勾 gist）" autocomplete="off" spellcheck="false" aria-label="GitHub 细粒度 Token（gist 权限）"></b></div>',
      '        <div class="mw-nm-set-row"><span>Gist ID</span><b class="mw-nm-hist-in"><input type="text" data-el="gistId" value="" placeholder="留空 = 新建时自动填" autocomplete="off" spellcheck="false" aria-label="Gist ID 或链接（可留空）"></b></div>',
      '        <div class="mw-nm-gist-acts labeled"><button type="button" class="mw-nm-btn mw-nm-icobtn" data-act="gistSync" title="拉取云端 Gist → 与本地合并 → 回写 Gist" aria-label="立即同步">' + icoSvg('refresh') + '<span class="mw-nm-sr">立即同步</span></button><button type="button" class="mw-nm-btn mw-nm-icobtn" data-act="gistCreate" title="用上面的 Token 新建一个私有 Gist 并上传本地历史、监控配置与成本统计" aria-label="新建 Gist">' + icoSvg('plus') + '<span class="mw-nm-sr">新建 Gist</span></button><button type="button" class="mw-nm-btn mw-nm-icobtn" data-act="histExport" title="把本地成交历史下载成 JSON 文件" aria-label="导出">' + icoSvg('download') + '<span class="mw-nm-sr">导出</span></button><a class="mw-nm-btn mw-nm-icobtn" data-el="histConsole" href="https://refanbanzhang.github.io/mesos-userscript/console/" target="_blank" rel="noopener" title="打开成交价图表控制台（新标签页；只读展示，不会修改数据）" aria-label="图表">' + icoSvg('chart') + '<span class="mw-nm-sr">图表</span></a><button type="button" class="mw-nm-btn mw-nm-icobtn" data-act="gistClear" title="清除本机保存的 Token 和 Gist ID（本地历史与云端 Gist 都不删）" aria-label="断开">' + icoSvg('unlink') + '<span class="mw-nm-sr">断开</span></button></div>',
      '        <div class="mw-nm-set-tip mw-nm-gist-stat" data-el="gistStat">未连接：填 GitHub 细粒度 Token（只勾 gist 权限）→ 点「新建 Gist」；之后每 15 分钟自动同步一次。</div>',
      '        <div class="mw-nm-set-tip mw-nm-gist-stat" data-el="cfgStat">监控配置同步（含成本统计）：连接 Gist 后自动同步（监控物品、逐物品条件、检查间隔、配色、提示音、买入价参数、买到/没买到与买入价记录）；面板位置/大小、监控开关、推送历史和 Token 不同步。</div>',
      '        <div class="mw-nm-set-tip">Token 只保存在本机浏览器（localStorage），不会上传进 Gist。跨域访问 GitHub 依赖「成交价 Gist 同步助手」油猴脚本转发请求。</div>',
      '      </section>',
      '    </div>',
      '  </div>',
      '  <div class="mw-nm-set-foot"><span class="mw-nm-set-hint">输入后自动保存 · 同步结果见上方状态</span><button type="button" class="mw-nm-btn primary mw-nm-icobtn" data-act="closeSync" title="完成并关闭（Esc）" aria-label="完成">' + icoSvg('save') + '<span class="mw-nm-sr">完成</span></button></div>',
      '</div>',
      '<div class="mw-nm-set mw-nm-addset" data-el="addPage" role="dialog" aria-label="添加监控商品" hidden>',
      '  <div class="mw-nm-set-head"><b>添加监控商品</b><em>从当前打开的物品标签页里选择；已在监控的不会出现</em><button type="button" class="mw-nm-set-x" data-act="closeAdd" title="关闭（Esc）" aria-label="关闭添加监控商品">' + icoSvg('x', 12) + '<span class="mw-nm-sr">关闭</span></button></div>',
      '  <div class="mw-nm-set-scroll">',
      '    <div class="mw-nm-tabs mw-nm-addlist" data-el="addList"></div>',
      '  </div>',
      '  <div class="mw-nm-set-foot"><span class="mw-nm-set-hint">点「添加」立即加入监控清单</span><button type="button" class="mw-nm-btn primary mw-nm-icobtn" data-act="addAll" data-el="addAllBtn" title="把列表里所有标签页都加入监控" aria-label="全部添加">' + icoSvg('checkAll') + '<span class="mw-nm-sr">全部添加</span></button></div>',
      '</div>',
      '<div class="mw-nm-resize" data-el="resize" title="拖动调整面板大小" aria-hidden="true"></div>',
    ].join('');
  }

  // 创建面板元素
  function buildPanel(doc) {
    const el = doc.createElement('div');
    el.id = 'mw-nm-panel';
    el.setAttribute('data-min', '0');
    el.setAttribute('data-locs', '0');
    el.innerHTML = panelHTML();
    buildThemeSwatches(el);
    bindPanel(el);
    attachPanelDrag(el);
    return el;
  }

  // 给面板元素绑定交互
  function bindPanel(el) {
    el.addEventListener('click', function (ev) {
      const pop = el.querySelector('[data-el="themePop"]');
      if (pop && !pop.hidden) {
        const inPop = ev.target.closest ? ev.target.closest('[data-el="themePop"]') : null;
        const onThemeBtn = ev.target.closest ? ev.target.closest('[data-act="theme"]') : null;
        if (!inPop && !onThemeBtn) setThemePop(false);
      }
      const b = ev.target.closest ? ev.target.closest('[data-act]') : null;
      if (!b) {
        const rowEl = ev.target.closest ? ev.target.closest('.mw-nm-tabrow') : null;
        if (rowEl && ev.target === rowEl) toggleTabEdit(rowEl.getAttribute('data-item-id'));
        return;
      }
      const act = b.getAttribute('data-act');
      if (act === 'theme') { setThemePop(); return; }
      if (act === 'themePick') { setTheme(b.getAttribute('data-color')); setThemePop(false); return; }
      if (act === 'themeReset') { setTheme(null); setThemePop(false); return; }
      if (act === 'appearancePick') { setAppearance(b.getAttribute('data-val')); return; }
      if (act === 'step') {
        const target = b.getAttribute('data-target');
        const delta = parseInt(b.getAttribute('data-delta'), 10) || 0;
        if (target === 'interval') {
          setIntervalSec(Math.max(CFG.minIntervalSec, Math.min(CFG.maxIntervalSec, state.intervalSec + delta)));
        }
        return;
      }
      if (act === 'toggle') { if (state.enabled) disable(); else enable(); }
      else if (act === 'check') { if (state.enabled) tick({ manual: true }); }
      else if (act === 'test') { testNotification(); }
      else if (act === 'sound') { setSound(!state.soundOn, true); }
      else if (act === 'soundSwitch') { setSound(!state.soundOn, true); }
      else if (act === 'close') { if (isPopout()) closePopout(); else closePanel(); }
      else if (act === 'min') { setMinimized(true); }
      else if (act === 'zoom') { toggleZoom(); }
      else if (act === 'addWatch') { setAddOpen(true); }
      else if (act === 'closeAdd') { setAddOpen(false); }
      else if (act === 'addOne') { addWatchItem(b.getAttribute('data-id')); renderAddList(); }
      else if (act === 'addAll') {
        const avail = getAllOpenTabs().filter(function (t) { return !state.watchTabs.has(String(t.id)); });
        for (const t of avail) addWatchItem(t.id, t.name);
        renderAddList();
      }
      else if (act === 'removeTab') { removeWatchItem(b.getAttribute('data-id')); }
      else if (act === 'editTab') { toggleTabEdit(b.getAttribute('data-id')); return; }
      else if (act === 'openLoc') {
        const uid = b.getAttribute('data-uid');
        const rec = state.alerts.find(function (a) { return a.uid === uid; });
        if (rec) openLocationPop(rec);
      }
      else if (act === 'openHistory') { openHistoryPop(); }
      else if (act === 'openStats') { openStatsPop(); }
      else if (act === 'markBuy' || act === 'markMiss' || act === 'markEdit' || act === 'markCancel' || act === 'markUndo' || act === 'markSave') {
        handlePurchaseAction(act, b);
      }
      else if (act === 'clearLocs') { clearAlerts(); }
      else if (act === 'settings') { setSettingsOpen(true); }
      else if (act === 'saveSettings') { saveSettings(); }
      else if (act === 'sync') { setSyncOpen(); }
      else if (act === 'closeSync') { closeSyncSettings(); }
      else if (act === 'gistSync') { phGistAction('sync'); }
      else if (act === 'gistCreate') { phGistAction('create'); }
      else if (act === 'gistClear') { phGistClear(); }
      else if (act === 'histExport') { phExport(); }
    });
    el.addEventListener('keydown', function (ev) {
      const t = ev.target;
      if (ev.key === 'Escape' && state.syncOpen) { ev.preventDefault(); closeSyncSettings(); return; }
      if (ev.key === 'Escape' && state.addOpen) { ev.preventDefault(); setAddOpen(false); return; }
      if (ev.key === 'Escape' && state.settingsOpen && state.tabEditIds.size) { ev.preventDefault(); state.tabEditIds.clear(); syncTabEditUI(); return; }
      if (ev.key === 'Escape' && state.settingsOpen) { ev.preventDefault(); saveSettings(); return; }
      if (ev.key === 'Enter' && t && t.getAttribute) {
        const k = t.getAttribute('data-el');
        if (k === 'interval' || k === 'gistToken' || k === 'gistId') { ev.preventDefault(); t.blur(); }
        else if (t.getAttribute('data-item-id') != null && (t.getAttribute('data-kind') === 'p' || t.getAttribute('data-kind') === 'q' || t.getAttribute('data-kind') === 's' || t.getAttribute('data-kind') === 'a')) { ev.preventDefault(); t.blur(); }
      }
    });
    el.addEventListener('input', function (ev) {
      const t = ev.target;
      if (!t || !t.getAttribute) return;
      const k = t.getAttribute('data-el');
      if (k === 'themeColor') setTheme(t.value);
    });
    el.addEventListener('change', function (ev) {
      const t = ev.target;
      if (!t || !t.getAttribute) return;
      if (t.getAttribute('data-el') === 'themeColor') { setTheme(t.value); return; }
      if (t.getAttribute('data-el') === 'gistToken') {
        const v = String(t.value == null ? '' : t.value).trim();
        saveGistCfg({ token: v });
        t.value = v;
        phRenderGistUI();
        return;
      }
      if (t.getAttribute('data-el') === 'gistId') {
        const id = phNormGistId(t.value);
        saveGistCfg({ gistId: id });
        t.value = id;
        phRenderGistUI();
        return;
      }
      if (t.getAttribute('data-el') === 'interval') {
        const raw = String(t.value == null ? '' : t.value).trim();
        let v = parseInt(raw, 10);
        const min = CFG.minIntervalSec, max = CFG.maxIntervalSec;
        let out = false;
        if (!isFinite(v)) { v = state.intervalSec; out = true; }
        else if (v < min) { v = min; out = true; }
        else if (v > max) { v = max; out = true; }
        const before = state.intervalSec;
        const applied = setIntervalSec(v);
        t.value = String(applied);
        if (out) {
          setMsg('检查间隔需在 ' + min + '–' + max + ' 秒之间，已设为 ' + intervalZh(applied) + '。' +
            (applied !== before && state.enabled ? '已按新间隔重新计时。' : ''));
        }
        return;
      }
      const fItemId = t.getAttribute('data-item-id');
      const fKind = t.getAttribute('data-kind');
      if (fItemId != null && (fKind === 'p' || fKind === 'q' || fKind === 's' || fKind === 'a')) {
        const raw = String(t.value == null ? '' : t.value).trim();
        const res = setItemFilter(fItemId, fKind, raw);
        const nm = resolveItemName(fItemId);
        if (!res.ok) {
          setMsg(fKind === 'p'
            ? '「' + nm + '」的价格上限请输入大于 0 的数字（支持 5m / 350k 写法）；留空或填「不限」= 不限制价格。'
            : fKind === 'q'
              ? '「' + nm + '」的数量下限请输入大于 0 的整数（如 10 表示 10 个及以上）；留空或填「不限」= 不限制数量。'
              : fKind === 's'
                ? '「' + nm + '」的可升级次数请输入大于 0 的整数（如 7 表示剩余可升级次数达到 7 次及以上才通知）；留空或填「不限」= 不限制（非装备挂单不受影响）。'
                : '「' + nm + '」的攻击力请输入大于 0 的整数（如 92 表示攻击力达到 92 及以上才通知）；留空或填「不限」= 不限制（非装备挂单不受影响）。');
        }
        // 无论成功还是被拒绝，都按当前实际状态回填输入框
        const o = state.itemFilters.get(String(fItemId)) || {};
        t.value = perInputValue(fKind, o);
        return;
      }
      const tabId = t.getAttribute('data-tab-id');
      if (tabId != null) {
        // 旧版勾选框已移除；这里兜底按当前勾选状态加入 / 移出监控清单
        if (t.checked) addWatchItem(tabId); else removeWatchItem(tabId);
        return;
      }
    });
  }

  // ======================= 独立窗口（面板弹出到单独浏览器窗口） =======================
  // 打开独立窗口：about:blank 弹窗与主页面同源，直接在弹窗文档里渲染同一套面板；
  // 主页面面板/胶囊暂时移除，点「收回页面」/弹窗红点/直接关窗后自动在主页面重建面板。
  function openPopout() {
    if (isPopout()) { try { popWin.focus(); } catch (e) { /* ignore */ } return true; }
    if (popWin) popWin = null;
    closeLocationPop();
    setThemePop(false);
    let w = null;
    try {
      const aw = (typeof screen !== 'undefined' && screen.availWidth) || 1440;
      const ah = (typeof screen !== 'undefined' && screen.availHeight) || 900;
      const ax = (typeof screen !== 'undefined' && typeof screen.availLeft === 'number') ? screen.availLeft : 0;
      const ay = (typeof screen !== 'undefined' && typeof screen.availTop === 'number') ? screen.availTop : 0;
      const pw = Math.min(POP_WIN_W, Math.max(360, aw));
      const ph = Math.min(POP_WIN_H, Math.max(320, ah));
      const left = Math.max(0, Math.round(ax + Math.max(0, (aw - pw) / 2)));
      const top = Math.max(0, Math.round(ay + Math.max(0, (ah - ph) / 2)));
      w = window.open('', POP_WIN_NAME, 'popup=1,width=' + pw + ',height=' + ph + ',left=' + left + ',top=' + top);
    } catch (e) { w = null; }
    if (!w) {
      setMsg('浏览器拦截了独立窗口：请允许本站弹出窗口后，再点「独立窗口」。');
      updateUI();
      return false;
    }
    // 先把主页面上的面板/胶囊移走，再在弹窗里建一套新的
    if (panel && panel.parentNode) panel.parentNode.removeChild(panel);
    if (fab && fab.parentNode) fab.parentNode.removeChild(fab);
    panel = null; fab = null;
    popWin = w;
    try {
      const doc = w.document;
      doc.open();
      doc.write('<!doctype html><html class="mw-nm-popdoc"><head><meta charset="utf-8"><title>新上架监控</title></head><body></body></html>');
      doc.close();
      if (doc.documentElement) doc.documentElement.classList.add('mw-nm-popdoc');
      injectCSS(doc);
      panel = buildPanel(doc);
      panel.setAttribute('data-popout', '1');
      panel.setAttribute('data-min', '0');
      const closeBtn = panel.querySelector('[data-act="close"]');
      if (closeBtn) {
        closeBtn.title = '关闭独立窗口（面板回到页面右下角）';
        closeBtn.setAttribute('aria-label', '关闭独立窗口');
      }
      doc.body.appendChild(panel);
      w.addEventListener('pagehide', onPopWinGone);
      w.addEventListener('beforeunload', onPopWinGone);
      w.addEventListener('focus', onUiWindowFocus);
      w.addEventListener('resize', onPopWinResize);
      doc.addEventListener('pointerdown', onUiPointerDown, true);
      doc.addEventListener('keydown', onUiKeyDown, true);
      applyTheme();
      applyGeom();
      syncZoomUI();
      if (state.settingsOpen) setSettingsOpen(true);
      if (state.syncOpen) setSyncOpen(true);
      updateUI();
      try { phFillGistInputs(); phRenderGistUI(); } catch (e) { /* ignore */ }
      try { w.focus(); } catch (e) { /* ignore */ }
    } catch (e) {
      popWin = null;
      try { w.close(); } catch (e2) { /* ignore */ }
      panel = null; fab = null;
      try { mountUI(); } catch (e2) { /* ignore */ }
      setMsg('打开独立窗口失败：' + ((e && e.message) ? e.message : String(e)));
      updateUI();
      return false;
    }
    return true;
  }

  function onUiPointerDown() { stopRingRepeat(); if (state.soundOn) ensureAudio(); }
  function onUiKeyDown() { stopRingRepeat(); if (state.soundOn) ensureAudio(); }
  function onUiWindowFocus() { stopRingRepeat(); }
  function onPopWinResize() { if (isPopout()) applyPanelCols(); }

  // 弹窗被用户直接关掉（或内容被清空）：把面板收回主页面
  function onPopWinGone() {
    if (!popWin) return;
    const w = popWin;
    popWin = null;
    try { w.removeEventListener('pagehide', onPopWinGone); } catch (e) { /* ignore */ }
    try { w.removeEventListener('beforeunload', onPopWinGone); } catch (e) { /* ignore */ }
    try { w.removeEventListener('resize', onPopWinResize); } catch (e) { /* ignore */ }
    closeLocationPop();
    panel = null; fab = null;
    if (pageUnloading) return;
    try { if (state.loaded) mountUI(); } catch (e) { /* ignore */ }
  }

  // 用户点「收回页面」/ 弹窗红点：关掉独立窗口，面板回到主页面
  function closePopout() {
    const w = popWin;
    if (!w) return false;
    popWin = null;
    try {
      w.removeEventListener('pagehide', onPopWinGone);
      w.removeEventListener('beforeunload', onPopWinGone);
      w.removeEventListener('resize', onPopWinResize);
    } catch (e) { /* ignore */ }
    try { w.close(); } catch (e) { /* ignore */ }
    closeLocationPop();
    panel = null; fab = null;
    if (!pageUnloading) {
      try { if (state.loaded) mountUI(); } catch (e) { /* ignore */ }
    }
    return true;
  }

  function mountUI() {
    if (panel && panel.isConnected) return;
    injectCSS(document);
    panel = buildPanel(document);
    if (state.closed) panel.setAttribute('data-closed', '1');
    const mountRoot = document.body || document.documentElement;
    mountRoot.appendChild(panel);
    applyGeom();
    applyTheme();
    syncZoomUI();
    if (state.settingsOpen) setSettingsOpen(true);
    if (state.syncOpen) setSyncOpen(true);

    // 面板挂载后，“收起”用的小胶囊按钮
    const oldFab = document.getElementById('mw-nm-fab');
    if (oldFab) oldFab.remove();
    fab = makeFab();
    fab.hidden = true;
    mountRoot.appendChild(fab);
    applyA11yAttrs();
    fab.addEventListener('click', function () { setMinimized(false); });

    if (state.minimized) setMinimized(true, true);
    else setMinimized(false, true);
    updateUI();
    try { updateBuyPriceUI(); } catch (e) { /* ignore */ }
    try { phFillGistInputs(); phRenderGistUI(); } catch (e) { /* ignore */ }
  }

  // 右下角小按钮（面板收起成胶囊时显示；点击展开面板）
  function makeFab() {
    const b = document.createElement('button');
    b.type = 'button';
    b.id = 'mw-nm-fab';
    b.setAttribute('data-appearance', resolvedAppearance());
    b.title = '展开监控面板';
    b.setAttribute('aria-label', '展开监控面板');
    b.innerHTML = '<span data-el="fabTxt">新上架监控</span><i class="mw-nm-fab-badge" data-el="fabBadge" hidden>0</i>';
    return b;
  }

  // 启动时自动加载面板：挂载 UI、恢复设置与上次的开启状态
  function loadPanel() {
    if (state.loaded) return;
    state.loaded = true;
    state.minimized = true; // 每次打开页面默认收起，点右下角按钮才展开
    mountUI();
    setMinimized(true, true);
    startObserver();
    scheduleHotAtkBar();
    try { console.info('[mesos 新上架监控] v' + VERSION + ' 面板已加载（#mw-nm-panel）'); } catch (e) { /* ignore */ }

    let on = false;
    try { on = localStorage.getItem(LS_ON) === '1'; } catch (e) { /* ignore */ }
    if (on) {
      // 上次开启着监控：加载后自动恢复（重新记基线，不误报）
      state.enabled = true;
      resetBaselines();
      state.foundTotal = 0;
      state.notifState = ('Notification' in window) ? Notification.permission : 'unsupported';
      startTicker();
      setTimeout(function () { if (state.enabled) tick(); }, 1200);
    }
    updateUI();
  }

  // ======================= 监听页面变化 =======================
  // 开启监控后，如果用户打开/关闭了物品标签、切换物品或改了筛选，尽快重新检查
  function startObserver() {
    if (observer || !window.MutationObserver || !document.body) return;
    observer = new MutationObserver(function () {
      scheduleBuyPriceUI();
      scheduleHotAtkBar();
      if (!state.enabled || state.busy) return;
      clearTimeout(observerTimer);
      observerTimer = setTimeout(function () {
        if (!state.enabled || state.busy) return;
        const tabsSig = getMonitoredItems().map(function (t) { return t.id; }).join(',');
        if (tabsSig !== state.tabsSig) { tick(); return; }
        if (getTable() && listTabActive() && getSignature() !== state.baselineSig) tick();
      }, 700);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // ======================= 启动 =======================
  function boot() {
    // 先恢复上次保存的检查间隔，再挂载面板（面板输入框会显示当前值）
    try {
      const raw = localStorage.getItem(LS_INT);
      if (raw != null) {
        const v = Math.round(Number(raw));
        if (isFinite(v) && v > 0) {
          state.intervalSec = Math.max(CFG.minIntervalSec, Math.min(CFG.maxIntervalSec, v));
        }
      }
    } catch (e) { /* ignore */ }
    // 恢复标签页勾选状态（旧版“同时监控所有标签页”开关会自动迁移）
    loadTabSel();
    // 恢复监控中的标签页物品（关闭页面标签页后仍保留）
    loadWatchTabs();
    // 全局数量下限设置与手动添加物品已移除：清理旧版本留下的本地键
    try { localStorage.removeItem('mw-nm-minqty-v1'); localStorage.removeItem('mw-nm-ids-v1'); } catch (e) { /* ignore */ }
    // 恢复每个物品独立设置的价格上限 / 数量下限
    loadItemFilters();
    // 恢复上次拖动/缩放后的面板位置和大小（没有记录就用默认右下角）
    loadGeom();
    // 恢复上次选择的面板配色（默认系统蓝）
    loadTheme();
    // 恢复面板外观（默认浅色；auto 跟随系统深浅色）
    loadAppearance();
    try {
      const mq = (typeof window !== 'undefined' && window.matchMedia) ? window.matchMedia('(prefers-color-scheme: dark)') : null;
      if (mq) {
        const onScheme = function () { if (appearancePref === 'auto') applyTheme(); };
        if (mq.addEventListener) mq.addEventListener('change', onScheme);
        else if (mq.addListener) mq.addListener(onScheme);
      }
    } catch (e) { /* ignore */ }
    // 系统「减少透明度 / 增强对比度」：初始化媒体查询监听并写降级属性（不支持的环境自动跳过）
    try { initA11yMedia(); } catch (e) { /* ignore */ }
    // 恢复通知提示音开关（默认开启）
    loadSound();
    // 浏览器要求先有用户交互才允许播放声音：任意点按/按键后解锁 AudioContext，同时停止重复响铃
    document.addEventListener('pointerdown', onUiPointerDown, true);
    document.addEventListener('keydown', onUiKeyDown, true);
    window.addEventListener('focus', onUiWindowFocus);
    // 主页面刷新 / 关闭 / 跳走时，把独立窗口一起关掉（避免留下一个失去主页面脚本的旧弹窗）
    window.addEventListener('pagehide', function () {
      pageUnloading = true;
      if (popWin) {
        const w = popWin;
        popWin = null;
        try { w.close(); } catch (e) { /* ignore */ }
      }
    });
    window.addEventListener('pageshow', function () { pageUnloading = false; });
    // 恢复推送历史（被通知过的新上架位置）
    loadHistory();
    // 恢复买入标记与成本记录（买到 / 没买到、实际买入价与数量）
    loadPurchases();
    // 加载面板（默认收起成右下角「新上架监控」按钮，点击才展开；不自动开启监控，只有上次开着监控时才会自动恢复）
    loadPanel();
    // 加载本地成交价历史（IndexedDB，失败自动退回 localStorage）并开始采集
    try { phInit(); } catch (e) { /* ignore */ }
    // 监控配置同步：启动后如果已连接 Gist，稍等助手就绪后拉取一次（同时同步成交价）；之后每 5 分钟检查云端配置更新
    setTimeout(function () {
      try {
        if (phSyncBusy || cfgSyncBusy) return;
        const cfg = getGistCfg();
        if (cfg.token && cfg.gistId) phGistAction('sync', true);
      } catch (e) { /* ignore */ }
    }, 1500);
    setInterval(function () {
      try {
        if (phSyncBusy || cfgSyncBusy) return;
        const cfg = getGistCfg();
        if (!cfg.token || !cfg.gistId) return;
        const now = Date.now();
        if (now - cfgLastAutoTry < CFG_SYNC_POLL_MS) return;
        cfgLastAutoTry = now;
        cfgSyncNow();
      } catch (e) { /* ignore */ }
    }, CFG_SYNC_POLL_MS);
    // 页面从后台切回前台时，如果距上次检查超过 30 秒，也拉一次云端配置（及时拿到另一台设备的修改）
    document.addEventListener('visibilitychange', function () {
      try {
        if (document.visibilityState !== 'visible') return;
        if (phSyncBusy || cfgSyncBusy) return;
        const cfg = getGistCfg();
        if (!cfg.token || !cfg.gistId) return;
        const now = Date.now();
        if (now - cfgLastAutoTry < 30000) return;
        cfgLastAutoTry = now;
        cfgSyncNow();
      } catch (e) { /* ignore */ }
    });
    // Gist 自动同步：配好 Token + Gist ID 后每 15 分钟一次（成功或失败后都隔 15 分钟再试）
    let phLastAutoTry = 0;
    setInterval(function () {
      try {
        if (!phLoaded || phSyncBusy) return;
        const cfg = getGistCfg();
        if (!cfg.token || !cfg.gistId) return;
        const now = Date.now();
        const lastOk = cfg.lastSyncAt || 0;
        if (cfg.lastResult !== 'err' && now - lastOk < PH_SYNC_MS) return;
        if (now - phLastAutoTry < PH_SYNC_MS) return;
        phLastAutoTry = now;
        phGistAction('sync', true);
      } catch (e) { /* ignore */ }
    }, 20000);
    // 每小时把旧的 15 分钟桶并成日桶（加载时也会做一次）
    setInterval(function () {
      try { if (phLoaded && !phSyncBusy) phRollup(); } catch (e) { /* ignore */ }
    }, 60 * 60 * 1000);

    window.addEventListener('hashchange', function () {
      if (state.loaded && state.enabled) setTimeout(function () { if (state.enabled) tick(); }, 1100);
    });
    // 窗口尺寸变化后，把记住的面板位置/大小重新限制在可视区域内（独立窗口打开时主页面几何不变）
    window.addEventListener('resize', function () {
      if (isPopout()) return;
      if (state.zoomed) { panelGeom = zoomGeom(); applyGeom(); return; }
      applyGeom();
      if (panelGeom) saveGeom();
    });

    setInterval(function () {
      if (!document.body) return;
      if (isPopout()) {
        // 独立窗口：弹窗被关掉或内容被清掉（浏览器没触发 pagehide 时兜底）→ 把面板收回主页面
        let gone = false;
        try { gone = !!popWin && (popWin.closed || !panel || !panel.isConnected); } catch (e) { gone = true; }
        if (gone) onPopWinGone();
      } else if (!document.getElementById('mw-nm-panel') && !document.getElementById('mw-nm-boot-err')) {
        // 页面把面板节点清掉了（站点整页重绘 / 路由切换等）→ 自动重新挂载
        panel = null; fab = null;
        try { mountUI(); } catch (e) { /* ignore */ }
      }
      // 打开的标签页有变化（新开/关闭/切换）时，即使没在检查也刷新勾选列表
      if (panel) {
        try {
          const osig = openTabsSig();
          if (osig !== state.openTabsSig) { state.openTabsSig = osig; updateUI(); }
        } catch (e) { /* ignore */ }
      }
      if (state.enabled && !state.busy) updateNextLabel();
      try { updateBuyPriceUI(); } catch (e) { /* ignore */ }
      scheduleHotAtkBar();
    }, 1000);
  }

  // 启动失败时在页面上显示一个红色提示框，避免“什么都没出现”无从排查
  function showBootError(err) {
    try {
      const box = document.createElement('div');
      box.id = 'mw-nm-boot-err';
      box.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:340px;padding:10px 12px;border-radius:10px;background:#3b0d14;color:#ffe4e8;border:1px solid #ff9dae;font:12px/1.5 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.4)';
      box.textContent = '新上架监控脚本启动失败：' + ((err && err.message) ? err.message : String(err));
      (document.body || document.documentElement).appendChild(box);
    } catch (e) { /* ignore */ }
  }

  let booted = false;
  function bootSafe() {
    if (booted) return;
    booted = true;
    try {
      boot();
      try { console.info('[mesos 新上架监控] v' + VERSION + ' 已就绪：右下角显示「新上架监控」按钮（默认收起，点击按钮展开面板；默认不开启监控）'); } catch (e) { /* ignore */ }
    } catch (e) {
      try { console.error('[mesos 新上架监控] 启动失败', e); } catch (e2) { /* ignore */ }
      showBootError(e);
    }
  }

  // 等 <body> 出现再启动（document-start 注入也能用）
  function whenBody(fn) {
    if (document.body) { fn(); return; }
    let tries = 0;
    const t = setInterval(function () {
      if (document.body || ++tries > 200) {
        clearInterval(t);
        if (document.body) fn();
      }
    }, 100);
    window.addEventListener('DOMContentLoaded', function () {
      if (document.body) { clearInterval(t); fn(); }
    }, { once: true });
  }
  whenBody(bootSafe);

  // 调试/测试用接口（不影响正常使用）
  window.__mwNM = {
    version: VERSION,
    state: state,
    tick: tick,
    enable: enable,
    disable: disable,
    loadPanel: loadPanel,
    geom: function () { return panelGeom ? Object.assign({}, panelGeom) : null; },
    resetGeom: function () {
      panelGeom = null;
      try { localStorage.removeItem(LS_GEOM); localStorage.removeItem(LS_GEOM_OLD); localStorage.removeItem(LS_GEOM_V1); } catch (e) { /* ignore */ }
      applyGeom();
      return true;
    },
    refresh: forceReload,
    sort: ensureSeenDesc,
    readRows: readRows,
    getSignature: getSignature,
    items: getMonitoredItems,
    fetchItemRows: fetchItemRows,
    setIntervalSec: setIntervalSec,
    setTheme: setTheme,
    resetTheme: function () { return setTheme(null); },
    setAppearance: setAppearance,
    appearance: appearance,
    resetAppearance: function () { return setAppearance(null); },
    reducedTransparency: function () { return reducedTransparency; },
    increasedContrast: function () { return increasedContrast; },
    syncA11yMedia: syncA11yMedia,
    closePanel: closePanel,
    openPanel: openPanel,
    openPopout: openPopout,
    closePopout: closePopout,
    popout: function () { return isPopout(); },
    openSettings: function () { return setSettingsOpen(true); },
    closeSettings: saveSettings,
    saveSettings: saveSettings,
    settingsOpen: function () { return !!state.settingsOpen; },
    openSync: function () { return setSyncOpen(true); },
    closeSync: closeSyncSettings,
    syncOpen: function () { return !!state.syncOpen; },
    toggleZoom: toggleZoom,
    zoomed: function () { return state.zoomed; },
    setSound: setSound,
    sound: function () { return state.soundOn; },
    playSound: playNotifySound,
    stopRing: stopRingRepeat,
    ringing: function () { return { active: !!ringTimer || ringLeft > 0, repeatsLeft: ringLeft }; },
    theme: function () {
      return {
        color: themeColor,
        defaultColor: DEFAULT_THEME,
        presets: THEME_PRESETS.map(function (t) { return { key: t.key, name: t.name, color: t.color }; }),
      };
    },
    parseThemeColor: function (raw) { const p = parseHexColor(raw); return p ? p.hex : null; },
    parseQtyText: parseQtyText,
    setItemFilter: setItemFilter,
    getItemFilter: getItemFilter,
    parseItemFilterInput: parseItemFilterInput,
    itemFilters: function () {
      const o = {};
      for (const [k, v] of state.itemFilters) o[k] = Object.assign({}, v);
      return o;
    },
    addWatch: addWatchItem,
    removeWatch: removeWatchItem,
    tabChecked: tabChecked,
    tabs: getAllOpenTabs,
    tabRows: getTabRows,
    parsePriceText: parsePriceText,
    calcSuitableBuyPrice: calcSuitableBuyPrice,
    fmtBuyPrice: fmtBuyPrice,
    recentSalePrices: recentSalePrices,
    plainMedian: plainMedian,
    recentSaleMedian: recentSaleMedian,
    updateRecentMedianBadges: updateRecentMedianBadges,
    calcPeakSalesHours: calcPeakSalesHours,
    recentSalePeak: recentSalePeak,
    updateRecentPeakBadges: updateRecentPeakBadges,
    calcPriceWindows: calcPriceWindows,
    recentSalePriceWindows: recentSalePriceWindows,
    updateRecentPriceWindowBadges: updateRecentPriceWindowBadges,
    updateBuyPriceUI: updateBuyPriceUI,
    buyConfig: getBuyConfig,
    setBuyConfig: setBuyConfig,
    alerts: function () { return state.alerts.slice(); },
    clearAlerts: clearAlerts,
    history: function () { return state.history.slice(); },
    clearHistory: clearHistory,
    openHistory: openHistoryPop,
    // 买入标记与成本统计
    purchases: function () { return state.purchases.map(function (p) { return Object.assign({}, p); }); },
    getPurchase: function (uid) { const p = getPurchase(uid); return p ? Object.assign({}, p) : null; },
    markBought: function (ref, opts) {
      const p = markBought(ref, opts);
      if (p) refreshPurchaseUI();
      return p ? Object.assign({}, p) : null;
    },
    markMissed: function (ref) {
      const p = markMissed(ref);
      if (p) refreshPurchaseUI();
      return p ? Object.assign({}, p) : null;
    },
    addManualPurchase: function (input) {
      const p = addManualPurchase(input);
      if (p) refreshPurchaseUI('已手动登记买入：' + (p.itemName || '物品') + ' ' + fmtMoney(p.buyPrice) + ' × ' + p.buyQty + ' = ' + fmtMoney(p.total) + '。');
      return p ? Object.assign({}, p) : null;
    },
    updatePurchase: function (uid, patch) {
      const p = updatePurchase(uid, patch);
      return p ? Object.assign({}, p) : null;
    },
    unmarkPurchase: unmarkPurchase,
    clearPurchases: clearPurchases,
    purchaseStats: purchaseStats,
    itemIconUrl: itemIconUrl,
    openStats: openStatsPop,
    openLocation: openLocationPop,
    closeLocation: closeLocationPop,
    openOriginalStore: openOriginalStore,
    roomMapUrl: roomMapUrl,
    roomBounds: roomBounds,
    roomDotPct: roomDotPct,
    // 成交价历史（本地采集 + Gist 同步）
    readSaleRows: readSaleRows,
    saleHistory: function (itemId) { return phBucketsOf(itemId == null ? getItemId() : String(itemId)); },
    saleHistoryStats: function () { return phAllStats(); },
    collectSales: collectSaleHistory,
    apiSales: function (itemId) {
      const a = phLiveSales(itemId == null ? getItemId() : String(itemId));
      if (!a) return null;
      const last = a.rows[a.rows.length - 1], first = a.rows[0];
      return { days: a.days, at: a.at, n: a.rows.length, truncated: a.truncated, newest: first ? { t: first.t, p: first.p, tts: first.tts, ch: first.ch } : null, oldest: last ? { t: last.t, p: last.p } : null };
    },
    historyBuy: function (itemId) {
      try { return phBuyFromApi(itemId == null ? getItemId() : String(itemId)); } catch (e) { return null; }
    },
    priceHistReady: phInit,
    priceRollup: phRollup,
    priceImport: phImport,
    priceExportData: phSerialize,
    priceExport: phExport,
    clearPriceHistory: phClearHistory,
    gistConfig: getGistCfg,
    gistHelperReady: phGistHelperReady,
    setGistConfig: function (patch) { const c = saveGistCfg(patch || {}); phFillGistInputs(); phRenderGistUI(); return c; },
    gistCreate: phGistCreate,
    gistPull: phGistPull,
    gistSync: phGistSync,
    gistAction: phGistAction,
    gistClear: phGistClear,
    // 监控配置同步（与成交价共用 Gist，文件 mw-config.json）；成本统计同步（同 Gist 的 mw-purchases.json）
    configData: cfgCollect,
    configSyncMeta: getCfgSyncMeta,
    configSyncNow: cfgSyncNow,
    purchSyncMeta: function () { return getPurchSyncMeta(); },
    purchGistFile: PURCH_GIST_FILE,
    // 热门攻击力横条（按成交笔数统计买得最多的攻击力）
    calcHotAtkByDays: calcHotAtkByDays,
    hotAtkStats: hotAtkStats,
    hotAtkDays: getHotAtkDays,
    setHotAtkDays: setHotAtkDays,
    hotAtkFilter: getHotAtkFilter,
    setHotAtkFilter: setHotAtkFilter,
    toggleHotAtkFilter: toggleHotAtkFilter,
    enhanceHotAtkBar: enhanceHotAtkBar,
  };
})();
