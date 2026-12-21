// ==UserScript==
// @name         mesos.watch 成交价 Gist 同步助手
// @namespace    https://mesos.watch/
// @version      1.0.0
// @description  只做一件事：为「mesos.watch 新上架监控」主脚本提供受限的跨域请求能力（GM_xmlhttpRequest），把成交价历史同步到私有 GitHub Gist。主脚本继续在页面上下文运行；本助手只转发白名单内的 GitHub Gist 请求（GitHub Gist API 与 Gist 原始文件），不含任何界面。
// @match        https://mesos.watch/*
// @match        https://*.mesos.watch/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @connect      api.github.com
// @connect      gist.githubusercontent.com
// @noframes
// @updateURL    https://raw.githubusercontent.com/refanbanzhang/mesos-userscript/main/mesos-gist-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/refanbanzhang/mesos-userscript/main/mesos-gist-helper.user.js
// ==/UserScript==

// 背景：mesos.watch 的 CSP（connect-src）不允许页面上下文直接请求 api.github.com，
// 主脚本（@grant none，必须在页面上下文里读站点的 LIVE/SEL/ITEM 等词法全局）里的 fetch 会被拦截。
// 本助手单独安装、单独获得 GM_xmlhttpRequest 权限，通过页面 DOM 上的「邮箱」元素与主脚本通信：
//   - 主脚本写入 <script type="application/json" data-mw-gm-req="<id>">{method,url,headers,body}</script>
//   - 本助手轮询读取、校验白名单、调用 GM_xmlhttpRequest，再把结果写入
//     <script type="application/json" data-mw-gm-res="<id>">{status,text,error}</script> 并删除请求元素
// 只允许 GitHub Gist 读写所需的请求，避免被页面里的其它脚本当作任意跨域代理。

(function () {
  'use strict';

  if (window.top !== window.self) return;
  if (window.__mwNmGistHelper) return;
  window.__mwNmGistHelper = true;

  const VERSION = '1.0.0';
  const MARK_ATTR = 'data-mw-gm-helper';
  const REQ_ATTR = 'data-mw-gm-req';
  const RES_ATTR = 'data-mw-gm-res';
  const POLL_MS = 80;
  const REQ_TIMEOUT_MS = 30000;

  // 告诉主脚本助手已就绪（没有这个属性时主脚本会回退到 fetch）
  try {
    if (document.documentElement) document.documentElement.setAttribute(MARK_ATTR, VERSION);
  } catch (e) { /* ignore */ }

  // 白名单：只放行主脚本用到的三类请求
  function allowed(method, url) {
    let u;
    try { u = new URL(url); } catch (e) { return false; }
    if (u.username || u.password || u.port) return false;
    if (u.origin === 'https://api.github.com') {
      if (u.pathname === '/gists' && method === 'POST') return true;
      if (/^\/gists\/[A-Za-z0-9_-]+$/.test(u.pathname) && (method === 'GET' || method === 'PATCH')) return true;
      return false;
    }
    if (u.origin === 'https://gist.githubusercontent.com' && method === 'GET') return true;
    return false;
  }

  function pickHeaders(h) {
    const out = {};
    if (h && typeof h === 'object') {
      for (const k of Object.keys(h)) {
        const lk = k.toLowerCase();
        if (lk === 'accept' || lk === 'authorization' || lk === 'content-type') out[k] = String(h[k]);
      }
    }
    return out;
  }

  function respond(reqEl, id, obj) {
    try {
      const resEl = document.createElement('script');
      resEl.type = 'application/json';
      resEl.setAttribute(RES_ATTR, id);
      resEl.textContent = JSON.stringify(obj);
      (document.documentElement || document.head).appendChild(resEl);
    } catch (e) { /* ignore */ }
    try { reqEl.remove(); } catch (e) { /* ignore */ }
  }

  function handle(reqEl) {
    if (reqEl.getAttribute('data-mw-gm-busy') === '1') return;
    const id = reqEl.getAttribute(REQ_ATTR) || '';
    let req = null;
    try { req = JSON.parse(reqEl.textContent || 'null'); } catch (e) { req = null; }
    if (!req || !id) return respond(reqEl, id, { status: 0, error: 'bad-request' });
    const method = String(req.method || 'GET').toUpperCase();
    const url = String(req.url || '');
    if (!allowed(method, url)) return respond(reqEl, id, { status: 0, error: 'blocked' });
    reqEl.setAttribute('data-mw-gm-busy', '1');
    let finished = false;
    const done = function (obj) {
      if (finished) return;
      finished = true;
      respond(reqEl, id, obj);
    };
    try {
      GM_xmlhttpRequest({
        method: method,
        url: url,
        headers: pickHeaders(req.headers),
        data: req.body == null ? undefined : String(req.body),
        timeout: REQ_TIMEOUT_MS,
        onload: function (resp) {
          done({
            status: Number(resp && resp.status) || 0,
            text: resp && resp.responseText != null ? String(resp.responseText) : '',
          });
        },
        onerror: function (resp) {
          done({ status: 0, error: (resp && (resp.error || resp.statusText)) || 'network-error' });
        },
        ontimeout: function () { done({ status: 0, error: 'timeout' }); },
      });
    } catch (e) {
      done({ status: 0, error: (e && e.message) || String(e) });
    }
  }

  setInterval(function () {
    let list;
    try { list = document.querySelectorAll('script[' + REQ_ATTR + ']'); } catch (e) { return; }
    for (let i = 0; i < list.length; i++) handle(list[i]);
  }, POLL_MS);
})();
