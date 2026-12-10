/* CONSOLE31 — 大肥鱼控制台 V2 客户端（经典脚本，内联进自包含页面）。
 *
 * 设计约束：
 *   · 通过宿主注入的受鉴权控制台 API；陪伴设置仅提交白名单字段；
 *   · 上下文接口为按冻结契约的只读 GET /api/context
 *     （后端路由由 CONSOLE32 提供，本前端绝不发明其它端点）；
 *   · 所有不可信文本/属性一律经 esc() 转义后写入 HTML；不使用外部脚本/字体/CDN；
 *   · 异步渲染带 generation 代际检查：过期响应直接丢弃，绝不覆盖当前页面；
 *   · 只有「上下文额度」只读面板会做有界轮询；轮询只发 GET，且不覆盖表单草稿；
 *   · 既有 localStorage 键 qq-console-token / qq-console-chat-key 保持兼容。
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'qq-console-token';
  var CHAT_KEY = 'qq-console-chat-key';
  var THEME_KEY = 'qq-console-theme';
  var KEY_RE = /^(group|private):[A-Za-z0-9_.:-]{1,80}$/;
  var USER_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

  var state = {
    token: '',
    renderGen: 0,
    activeCleanup: null,
    contextKind: 'chat',
    contextKey: '',
    forms: {},
    turnsRecords: [],
    auditRecords: [],
    turnsStats: null,
    objectUrls: [],
    stickerPage: 0,
    sticker: { q: '', type: 'all', tag: '', fav: false, recent: false, view: 'compact', items: [], pages: 1, seq: 0, loadedAt: 0, lastHealAt: 0, lbIndex: 0, searchTimer: null },
    poll: null,
    toastTimer: null,
    booted: false,
  };

  /* ------------------------------------------------------------------ utils */
  function esc(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function num(value) {
    if (value === null || value === undefined || value === '') return null;
    var n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function clamp(n, min, max) { return Math.min(max, Math.max(min, n)); }

  function fmtNum(value) {
    var n = num(value);
    return n === null ? '—' : n.toLocaleString('en-US');
  }

  function fmtTokens(value) {
    var n = num(value);
    return n === null ? '未知' : n.toLocaleString('en-US');
  }

  function fmtMoney(value) {
    var n = num(value);
    return n === null ? '未知' : '¥' + n.toFixed(4);
  }

  function fmtTime(ts) {
    if (ts === null || ts === undefined || ts === '') return '—';
    var d = new Date(ts);
    if (Number.isNaN(d.getTime())) return String(ts);
    return d.toLocaleString('zh-CN', { hour12: false });
  }

  function fmtAgo(ts) {
    var n = num(ts);
    if (n === null) return '未知';
    var diff = Date.now() - n;
    var s = Math.round(Math.abs(diff) / 1000);
    var label = s < 60 ? s + ' 秒' : (s < 3600 ? Math.round(s / 60) + ' 分钟' : (s < 172800 ? Math.round(s / 3600) + ' 小时' : Math.round(s / 86400) + ' 天'));
    return diff >= 0 ? label + '前' : label + '后';
  }

  function fmtDur(ms) {
    var n = num(ms);
    if (n === null) return '—';
    var s = Math.floor(n / 1000);
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    return h > 0 ? h + 'h' + String(m).padStart(2, '0') + 'm' : m + 'm' + String(s % 60).padStart(2, '0') + 's';
  }

  function fmtBytes(n) {
    var v = num(n);
    if (v === null) return '(无)';
    if (v < 1024) return v + ' B';
    if (v < 1048576) return (v / 1024).toFixed(1) + ' KB';
    return (v / 1048576).toFixed(1) + ' MB';
  }

  function dig(obj, path) {
    var cur = obj;
    var parts = path.split('.');
    for (var i = 0; i < parts.length; i += 1) {
      if (cur === null || cur === undefined || typeof cur !== 'object' || !(parts[i] in cur)) return undefined;
      cur = cur[parts[i]];
    }
    return cur;
  }

  function asArray(value) { return Array.isArray(value) ? value : []; }

  function q(selector, root) { return (root || document).querySelector(selector); }
  function qa(selector, root) { return Array.prototype.slice.call((root || document).querySelectorAll(selector)); }

  function setHtml(selector, html) {
    var el = q(selector);
    if (el) el.innerHTML = html;
  }

  function toast(message, tone) {
    var el = q('#toast');
    if (!el) return;
    el.textContent = String(message === null || message === undefined ? '' : message);
    el.dataset.tone = tone || 'info';
    el.classList.add('show');
    // 模态大图预览在顶层（top layer），全局 toast 会被遮住：同步一份到预览框状态行
    var lbStatus = document.querySelector('#sk-lightbox[open] [data-lb-status]');
    if (lbStatus) { lbStatus.textContent = el.textContent; lbStatus.dataset.tone = tone || 'info'; }
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () { el.classList.remove('show'); }, tone === 'warn' ? 6000 : 2800);
  }

  function badge(text, tone) {
    return '<span class="badge"' + (tone ? ' data-tone="' + esc(tone) + '"' : '') + '>' + esc(text) + '</span>';
  }

  function tagList(values, emptyText) {
    var arr = asArray(values).map(function (v) { return '<span class="tag-chip">' + esc(v) + '</span>'; });
    return arr.length ? '<div class="tag-list">' + arr.join('') + '</div>' : '<span class="dim">' + esc(emptyText || '(空)') + '</span>';
  }

  function kvRows(rows) {
    return '<dl class="kv-list">' + rows.map(function (row) {
      return '<dt>' + esc(row[0]) + '</dt><dd>' + (row[2] === true ? row[1] : esc(row[1])) + '</dd>';
    }).join('') + '</dl>';
  }

  function card(title, sub, body, headRight, extraClass) {
    return '<section class="card' + (extraClass ? ' ' + extraClass : '') + '">' +
      '<div class="card-head"><div><h2 class="card-title">' + esc(title) + '</h2>' +
      (sub ? '<p class="card-sub">' + esc(sub) + '</p>' : '') + '</div>' +
      (headRight ? '<div class="card-head-right">' + headRight + '</div>' : '') +
      '</div>' + body + '</section>';
  }

  function statTile(label, value, sub) {
    return '<div class="stat"><div class="stat-label">' + esc(label) + '</div><div class="stat-value">' + value + '</div>' +
      (sub ? '<div class="stat-sub">' + (sub.charAt(0) === '<' ? sub : esc(sub)) + '</div>' : '') + '</div>';
  }

  function emptyState(title, body) {
    return '<div class="empty-state"><div class="empty-title">' + esc(title) + '</div>' +
      (body ? '<div>' + esc(body) + '</div>' : '') + '</div>';
  }

  function errorState(scope, message, retryLabel) {
    return '<div class="error-state" data-error data-scope="' + esc(scope) + '">' +
      '<div><div class="error-title">数据加载失败</div><div class="error-detail">' + esc(message) + '</div></div>' +
      '<div class="error-action"><button type="button" class="btn btn-ghost btn-small" data-retry data-scope="' + esc(scope) + '">' + esc(retryLabel || '重试') + '</button></div></div>';
  }

  function loadingHtml(label) {
    return '<div class="loading-state" aria-busy="true" aria-label="加载中">' +
      '<div class="skeleton w40"></div><div class="skeleton card-skeleton"></div>' +
      '<div class="skeleton w70"></div></div>' + (label ? '<span class="sr-only">' + esc(label) + '</span>' : '');
  }

  function retryButton(scope, label) {
    return '<button type="button" class="btn btn-ghost btn-small" data-retry data-scope="' + esc(scope) + '">' + esc(label || '重试') + '</button>';
  }

  function saveStatusEl() {
    return '<span class="form-status" data-save-state data-state="idle">无未保存更改</span>';
  }

  function dirtyEl() {
    return '<span class="dirty-indicator" data-dirty-indicator hidden>未保存更改</span>';
  }

  function errorBannerEl() {
    return '<div class="error-banner" data-error-banner hidden role="alert"></div>';
  }

  function setViewActions(html) {
    var el = q('#view-actions');
    if (el) el.innerHTML = html;
  }

  function refreshAction() {
    return '<button type="button" class="btn btn-ghost btn-small" data-act="reload-view">刷新数据</button>';
  }

  /* ------------------------------------------------------------------ api + auth */
  function apiPath(path) { return '/api/' + path; }

  function showAuthPanel(message) {
    var panel = q('#auth-panel');
    var msg = q('#auth-message');
    if (msg) msg.textContent = message || '控制台令牌不可用。输入当前令牌后重试。';
    if (panel) panel.hidden = false;
    var dot = q('#sidebar-status-dot');
    var text = q('#sidebar-status-text');
    if (dot) dot.dataset.tone = 'bad';
    if (text) text.textContent = '令牌失效';
    setTimeout(function () { var input = q('#auth-token'); if (input) { input.value = ''; input.focus(); } }, 0);
  }

  function hideAuthPanel() {
    var panel = q('#auth-panel');
    if (panel) panel.hidden = true;
    var dot = q('#sidebar-status-dot');
    var text = q('#sidebar-status-text');
    if (dot) dot.dataset.tone = 'ok';
    if (text) text.textContent = '令牌已加载';
  }

  function makeApiError(message, status, code) {
    var err = new Error(message);
    err.status = status;
    err.code = code;
    return err;
  }

  async function api(path, opts) {
    var options = opts || {};
    var response;
    try {
      response = await fetch(apiPath(path), {
        method: options.method || 'GET',
        signal: options.signal,
        headers: { 'content-type': 'application/json', 'x-console-token': state.token },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        cache: 'no-store',
        credentials: 'same-origin',
      });
    } catch (cause) {
      throw makeApiError('网络请求失败：' + String(cause && cause.message ? cause.message : cause), 0, 'NETWORK');
    }
    var data = null;
    try { data = await response.json(); } catch (cause) { data = null; }
    if (!response.ok) {
      var message = (data && (data.error || data.message)) || 'HTTP ' + response.status;
      var err = makeApiError(message, response.status, data && data.error);
      if (response.status === 401) showAuthPanel('控制台令牌已失效或不被接受（HTTP 401）。输入当前令牌后重试，不需要刷新页面。');
      throw err;
    }
    return data;
  }

  function trackObjectUrl(url) { state.objectUrls.push(url); return url; }

  function revokeObjectUrls() {
    state.objectUrls.forEach(function (url) { try { URL.revokeObjectURL(url); } catch (cause) { /* ignore */ } });
    state.objectUrls = [];
  }

  function resolveToken() {
    var fromUrl = new URLSearchParams(location.search).get('token');
    var stored = null;
    try { stored = localStorage.getItem(TOKEN_KEY); } catch (cause) { stored = null; }
    var token = fromUrl || stored || '';
    if (token) {
      try { localStorage.setItem(TOKEN_KEY, token); } catch (cause) { /* ignore */ }
    }
    return token;
  }

  function setToken(token) {
    state.token = String(token || '');
    try { localStorage.setItem(TOKEN_KEY, state.token); } catch (cause) { /* ignore */ }
  }

  /* ------------------------------------------------------------------ theme */
  function applyTheme(theme) {
    var next = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    var btn = q('#theme-toggle');
    if (btn) btn.setAttribute('aria-label', next === 'dark' ? '切换到浅色主题' : '切换到深色主题');
  }

  function initTheme() {
    var stored = null;
    try { stored = localStorage.getItem(THEME_KEY); } catch (cause) { stored = null; }
    var theme = stored === 'light' || stored === 'dark' ? stored : (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    applyTheme(theme);
  }

  function toggleTheme() {
    var next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try { localStorage.setItem(THEME_KEY, next); } catch (cause) { /* ignore */ }
  }

  /* ------------------------------------------------------------------ sidebar / nav */
  function isMobile() { return window.matchMedia && window.matchMedia('(max-width: 1023px)').matches; }

  function setDrawer(open) {
    var sidebar = q('#sidebar');
    var backdrop = q('#sidebar-backdrop');
    var toggle = q('#nav-toggle');
    if (!sidebar) return;
    sidebar.dataset.open = open ? 'true' : 'false';
    if (backdrop) backdrop.hidden = !open;
    if (toggle) {
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      toggle.setAttribute('aria-label', open ? '关闭导航' : '打开导航');
    }
  }

  function closeDrawer() { if (isMobile()) setDrawer(false); }

  function collectNav() {
    return qa('#sidebar a.nav-link').map(function (link) {
      return {
        el: link,
        view: link.dataset.view,
        href: link.getAttribute('href') || '',
        title: link.dataset.title || link.textContent.trim(),
        subtitle: link.dataset.subtitle || '',
        group: (link.closest('.nav-group') || {}).querySelector ? link.closest('.nav-group').querySelector('.nav-group-title').textContent.trim() : '',
      };
    });
  }

  var NAV = [];

  function viewFromHash() {
    var hash = location.hash && location.hash.length > 1 ? location.hash : '#/overview';
    if (LEGACY_ROUTES[hash]) {
      hash = LEGACY_ROUTES[hash];
      try { history.replaceState(null, '', hash); } catch (cause) { location.hash = hash; }
    }
    var found = NAV.find(function (item) { return item.href === hash; });
    if (!found && /^#\/settings(?:\/|$)/.test(hash)) found = NAV.find(function (item) { return item.view === 'settings'; });
    return found || null;
  }

  function currentViewId() {
    var hit = viewFromHash();
    return hit ? hit.view : 'overview';
  }

  function renderChrome(view) {
    var activeLink = null;
    qa('#sidebar a.nav-link').forEach(function (link) {
      if (link.dataset.view === view.view) { link.setAttribute('aria-current', 'page'); activeLink = link; }
      else link.removeAttribute('aria-current');
    });
    qa('[data-nav-section]').forEach(function (button) {
      var list = document.getElementById(button.getAttribute('aria-controls'));
      var expanded = Boolean(activeLink && button.closest('.nav-group').contains(activeLink));
      button.setAttribute('aria-expanded', String(expanded));
      if (list) list.hidden = !expanded;
    });
    if (activeLink && activeLink.scrollIntoView) {
      try { activeLink.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (cause) { /* ignore */ }
    }
    var titleEl = q('#view-title');
    var subEl = q('#view-subtitle');
    var headTitle = q('#header-title');
    if (titleEl) titleEl.textContent = view.title;
    if (subEl) subEl.textContent = view.subtitle;
    if (headTitle) headTitle.textContent = view.group || view.title;
    var crumbs = q('#breadcrumb');
    if (crumbs) {
      crumbs.innerHTML = '<span>' + esc(view.group) + '</span><span class="sep" aria-hidden="true">/</span>' +
        '<span aria-current="page">' + esc(view.title) + '</span>';
    }
    document.title = view.title + ' · 大肥鱼控制台';
    setDrawer(false);
  }

  function cleanupActive() {
    // 清理上一视图的待定按钮标记（动态内容会被整体替换，避免状态泄漏）
    Array.prototype.forEach.call(document.querySelectorAll('[data-act]'), function (el) {
      delete el.dataset.pending;
    });
    // 解绑上一视图表单的草稿监听（#view 本身跨视图复用）
    Object.keys(state.forms).forEach(function (name) {
      var form = state.forms[name];
      if (form && typeof form.destroy === 'function') form.destroy();
    });
    state.forms = {};
    if (typeof state.activeCleanup === 'function') {
      try { state.activeCleanup(); } catch (cause) { /* ignore */ }
    }
    state.activeCleanup = null;
    stopPoll();
    revokeObjectUrls();
    retryHandlers.clear();
  }

  async function render() {
    var view = viewFromHash();
    if (!view) view = NAV[0];
    if (!view) return;
    state.renderGen += 1;
    var gen = state.renderGen;
    cleanupActive();
    renderChrome(view);
    var container = q('#view');
    if (!container) return;
    container.dataset.view = view.view;
    container.dataset.loaded = '0';
    container.dataset.gen = String(gen);
    container.innerHTML = loadingHtml('正在加载 ' + view.title);
    setViewActions(refreshAction());
    var controller = new AbortController();
    var ctx = { gen: gen, signal: controller.signal, stale: function () { return gen !== state.renderGen; } };
    state.activeCleanup = function () { controller.abort(); };
    try {
      var cleanup = await (VIEWS[view.view] || VIEWS.overview)(container, ctx);
      if (ctx.stale()) return;
      if (typeof cleanup === 'function') state.activeCleanup = function () { controller.abort(); cleanup(); };
    } catch (err) {
      if (ctx.stale()) return;
      if (err && err.status === 401) {
        container.innerHTML = '<div class="empty-state"><div class="empty-title">需要有效的控制台令牌</div><div>页面已加载，但接口返回 401。请使用上方的令牌面板重试。</div></div>';
      } else {
        container.innerHTML = errorState(view.view, String(err && err.message ? err.message : err), '重试加载');
      }
    } finally {
      if (!ctx.stale()) {
        container.dataset.loaded = '1';
        var loadedView = q('#view');
        if (loadedView) loadedView.dataset.loaded = '1';
      }
    }
  }

  function reloadView() { render(); }

  /* ------------------------------------------------------------------ confirm dialog */
  function confirmAction(options) {
    var dialog = q('#confirm-dialog');
    if (!dialog || typeof dialog.showModal !== 'function') {
      return Promise.resolve(window.confirm(String(options.body || options.title || '确认操作？')));
    }
    q('#confirm-title').textContent = options.title || '确认操作';
    q('#confirm-body').textContent = options.body || '';
    var okBtn = q('#confirm-ok');
    okBtn.textContent = options.confirmLabel || '确认';
    okBtn.className = 'btn ' + (options.danger === false ? 'btn-primary' : 'btn-danger');
    var cancelBtn = q('#confirm-cancel');
    dialog.returnValue = '';
    dialog.showModal();
    if (cancelBtn) cancelBtn.focus();
    return new Promise(function (resolve) {
      function onClose() {
        dialog.removeEventListener('close', onClose);
        resolve(dialog.returnValue === 'ok');
      }
      dialog.addEventListener('close', onClose);
    });
  }

  /* ------------------------------------------------------------------ drafts + form binding */
  var draftStore = new Map();

  function draftString(value) {
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    return value === null || value === undefined ? '' : String(value);
  }

  function draftValue(prefix, key, fallback) {
    var k = prefix + '::' + key;
    return draftStore.has(k) ? draftStore.get(k) : draftString(fallback);
  }

  function draftSet(prefix, key, value) { draftStore.set(prefix + '::' + key, draftString(value)); }
  function draftClear(prefix, fields) {
    fields.forEach(function (field) { draftStore.delete(prefix + '::' + field.key); });
  }

  function readField(root, field) {
    var el = root.querySelector(field.selector);
    if (!el) return undefined;
    return field.type === 'checkbox' ? el.checked : el.value;
  }

  function bindDraftForm(spec) {
    var root = spec.root;
    var fields = spec.fields;
    var prefix = spec.prefix;
    var saveBtn = spec.saveBtn || null;
    var dirtyIndicator = spec.dirtyEl || null;
    var errorEl = spec.errorEl || null;
    var form = { dirty: false, pending: false, baseline: Object.assign({}, spec.baseline), fields: fields };

    function setStatus(name, text) {
      var el = root.querySelector('[data-save-state]');
      if (!el) return;
      el.dataset.state = name;
      el.textContent = text;
    }

    function payload() {
      var out = {};
      fields.forEach(function (field) { out[field.key] = readField(root, field); });
      return out;
    }

    function refresh() {
      var dirty = false;
      for (var i = 0; i < fields.length; i += 1) {
        var field = fields[i];
        var current = readField(root, field);
        if (String(current) !== String(form.baseline[field.key])) { dirty = true; break; }
      }
      form.dirty = dirty;
      if (dirtyIndicator) dirtyIndicator.hidden = !dirty;
      if (saveBtn) {
        var disabled = !dirty || form.pending;
        saveBtn.disabled = disabled;
        saveBtn.dataset.stateDisabled = disabled ? '1' : '0';
      }
      if (!form.pending && dirty) setStatus('dirty', '有未保存更改');
      else if (!form.pending && !dirty) setStatus('idle', '无未保存更改');
    }

    function onEdit(ev) {
      var target = ev.target;
      if (!target) return;
      fields.forEach(function (field) {
        if (target.matches && target.matches(field.selector)) draftSet(prefix, field.key, readField(root, field));
      });
      if (errorEl && !errorEl.hidden) { errorEl.hidden = true; errorEl.textContent = ''; }
      refresh();
    }

    root.addEventListener('input', onEdit);
    root.addEventListener('change', onEdit);
    refresh();
    return {
      form: form,
      refresh: refresh,
      payload: payload,
      setPending: function (pending) {
        form.pending = pending;
        if (saveBtn) { saveBtn.disabled = pending || !form.dirty; saveBtn.dataset.stateDisabled = saveBtn.disabled ? '1' : '0'; }
        if (pending) setStatus('pending', '保存中…');
        else refresh();
      },
      markSaved: function () {
        fields.forEach(function (field) {
          form.baseline[field.key] = readField(root, field);
          draftStore.delete(prefix + '::' + field.key);
        });
        form.pending = false;
        refresh();
        setStatus('saved', '已保存');
      },
      markError: function (message) {
        form.pending = false;
        refresh();
        setStatus('error', '保存失败');
        if (errorEl) {
          errorEl.hidden = false;
          errorEl.textContent = '保存失败：' + String(message);
        }
      },
      destroy: function () {
        root.removeEventListener('input', onEdit);
        root.removeEventListener('change', onEdit);
      },
    };
  }

  /* ------------------------------------------------------------------ bounded read-only polling */
  function stopPoll() {
    if (state.poll && state.poll.timer) clearInterval(state.poll.timer);
    if (state.poll && state.poll.onVisibility) document.removeEventListener('visibilitychange', state.poll.onVisibility);
    state.poll = null;
  }

  function startPoll(task, intervalMs) {
    stopPoll();
    var ms = clamp(Number(intervalMs) || 20000, 250, 600000);
    var running = false;
    async function tick() {
      if (running || document.visibilityState === 'hidden') return;
      running = true;
      try { await task(); } catch (cause) { /* 轮询失败不打断页面；下次重试 */ }
      running = false;
    }
    var onVisibility = function () { if (document.visibilityState === 'visible') tick(); };
    document.addEventListener('visibilitychange', onVisibility);
    state.poll = { timer: setInterval(tick, ms), onVisibility: onVisibility };
  }

  /* ------------------------------------------------------------------ retry handlers */
  var retryHandlers = new Map();
  function registerRetry(scope, fn) { retryHandlers.set(scope, fn); }
  function clearRetries() { retryHandlers.clear(); }

  /* ------------------------------------------------------------------ actions */
  var ACTIONS = {};

  function isButton(el) { return el && el.tagName === 'BUTTON'; }

  async function runAction(btn) {
    var act = btn.dataset.act;
    var fn = ACTIONS[act];
    if (!fn) { toast('未知操作：' + act, 'error'); return; }
    if (btn.dataset.pending === '1') return;
    var wasDisabled = btn.disabled;
    btn.dataset.pending = '1';
    if (isButton(btn)) btn.disabled = true;
    try {
      await fn(btn);
    } catch (err) {
      if (err && err.status === 401) return;
      toast('操作失败：' + String(err && err.message ? err.message : err), 'error');
    } finally {
      delete btn.dataset.pending;
      if (btn.isConnected && isButton(btn)) {
        btn.disabled = wasDisabled || btn.dataset.stateDisabled === '1';
      }
    }
  }

  ACTIONS['reload-view'] = async function () { render(); };

  /* ------------------------------------------------------------------ keyboard */
  function onKeydown(ev) {
    if (ev.key === 'Escape') closeDrawer();
  }

  /* ------------------------------------------------------------------ labels */
  var KIND_LABEL = { chat: '主对话', intent: '意图判别', social: '社交辅助' };
  var METRIC_LABEL = { current: '当前上下文投影', 'latest-input': '最近一次请求输入（估算）', unknown: '未知指标' };
  var LIMIT_SOURCE_LABEL = {
    effective: '最近请求记录的窗口（effective）',
    'adapter-declaration': '模型声明（adapter-declaration，参考容量）',
    unknown: '未知（unknown）',
  };
  var CONTEXT_NOTICE_TEXT = {
    observation_time_unknown: '数据源没有提供采样时间，刷新时间不代表用量采样时间。',
    compaction_status_unknown: '暂时无法观测自动压缩状态。',
    context_snapshot_non_atomic: '占用与容量并非同一次请求的同步观测，请作为参考。',
    context_capacity_combined_window: '窗口包含输入与输出，剩余估算未扣除下一次输出预留。',
    usage_estimate: '输入规模含估算成分，不是精确额度。',
    capacity_reference_only: '容量来自模型声明，仅供参考，不计算剩余或百分比。',
    capacity_unknown: '暂未获得可核对的窗口容量。',
    model_changed_capacity_unverified: '模型已切换，原窗口容量暂不适用于新模型。',
    model_identity_unverified: '尚未核对实际请求所用的模型。',
    model_from_bridge_config: '模型名称暂取自桥接配置，等待实际请求记录确认。',
    no_provider_usage_yet: '尚无模型提供商的用量样本，等待自然对话后再查看。',
    capability_context_projection_missing: 'DSH 尚未提供此会话的上下文投影。',
    projection_migration_required: '此会话的投影需要迁移，暂不能提供额度数据。',
    projection_malformed: '投影数据不完整，不能据此判断额度。',
    session_absent: '映射对应的会话暂不可用，请刷新列表。',
    dsh_unreachable: '暂时无法连接 DSH，请稍后重试。',
    projection_timeout: '本次读取超时，请稍后重试。',
    projection_busy: '读取任务较多，请稍后重试。',
    stale_observation: '当前显示的是近期缓存，最新读取尚未成功。',
    session_mapping_changed: '会话映射已变化，请重新选择或刷新。',
    kind_disabled: '这一类辅助会话当前未启用。',
    map_malformed: '会话映射不完整，暂不能读取。',
    over_capacity: '估算输入已超出记录的窗口容量，请检查对话状态。',
    last_turn_failed: '最近一个回合未成功结束。',
    session_reset: '会话已重置，等待新的用量样本。',
    compaction_may_be_stale: '压缩状态可能已过期。'
  };
  var CONTEXT_STATUS = {
    available: { label: '可用', tone: 'ok' },
    'not-created': { label: '未建会话', tone: 'neutral' },
    pending: { label: '等待用量采样', tone: 'warn' },
    unknown: { label: '未知', tone: 'neutral' },
    unavailable: { label: '不可用', tone: 'bad' },
  };
  var COMPACTION_LABEL = {
    'not-needed': '无需压缩',
    pending: '压缩观测进行中',
    compacting: '压缩观测进行中',
    done: '已完成压缩',
    unknown: '未知',
  };
  var REL_BAND = { stranger: '陌生', known: '认识', familiar: '熟悉' };
  var ACTION_LABEL = {
    replied: '已生成回复', silent: '模型选择沉默', empty: '模型未返回内容', dropped: '已丢弃', 'intent-classification': '意图判别',
  };
  var TRUTH_KIND_LABEL = {
    'self-report': '本人自述', observation: '观察', hearsay: '传闻/不确定', inference: '推断', joke: '玩笑', fiction: '虚构',
  };

  var VIEWS = {};

  /* Account health describes the QQ login, independently of bridge transport. */
  function accountPresentation(data) {
    var a = data && data.account;
    var labels = {
      online: ['在线', 'ok', 'QQ 账号在线，平台状态正常。'],
      offline: ['账号掉线', 'bad', 'QQ 账号已离线，暂时无法正常收发群消息。请检查 NapCat 登录状态。'],
      degraded: ['账号状态异常', 'bad', '平台报告运行异常。请检查 NapCat 状态，勿反复发送消息测试。'],
      'identity-mismatch': ['登录账号不匹配', 'bad', '当前登录账号与大肥鱼配置不一致，请核对 NapCat 登录身份。'],
      unavailable: ['账号状态无法检测', 'warn', '暂时无法读取 QQ 账号状态。请检查 NapCat 服务、连接和接口鉴权。'],
      checking: ['正在检测', 'neutral', '等待账号状态检测结果，暂不能确认账号在线。'],
      unsupported: ['当前通道无法验证', 'neutral', '此通道不支持验证真实 QQ 登录状态，桥接连接不能作为账号在线依据。'],
      unknown: ['账号状态未知', 'warn', '尚未获取账号检测结果，暂不能确认 QQ 账号在线。'],
      stale: ['检测结果已过期', 'warn', '最近的账号状态已过期，正在等待新的检测结果。']
    };
    var status = a && Object.prototype.hasOwnProperty.call(labels, a.status) ? a.status : 'unknown';
    var checkedAt = a && typeof a.checkedAt === 'number' && Number.isFinite(a.checkedAt) && a.checkedAt > 0 ? a.checkedAt : null;
    var serverNow = data && typeof data.now === 'number' ? data.now : Date.now();
    if (a && (a.stale === true || (checkedAt && (serverNow - checkedAt > 30000 || checkedAt > serverNow + 5000)))) status = 'stale';
    if (status === 'online' && (!a || a.supported !== true || !checkedAt)) status = 'unknown';
    var row = labels[status];
    var id = function (value) { return typeof value === 'string' && /^\d{5,12}$/.test(value) ? value : '未知'; };
    return { status: status, label: row[0], tone: row[1], note: row[2], expectedId: id(a && a.expectedId), actualId: id(a && a.actualId), checkedAt: checkedAt, lastHealthyAt: a && typeof a.lastHealthyAt === 'number' && Number.isFinite(a.lastHealthyAt) && a.lastHealthyAt > 0 ? a.lastHealthyAt : null };
  }

  function accountAlert(info) {
    if (info.status === 'online' || info.status === 'unsupported' || info.status === 'checking') return '';
    return '<section class="account-alert" data-account-alert data-tone="' + info.tone + '" role="alert"><div class="account-alert-icon" aria-hidden="true">!</div><div class="account-alert-copy"><strong>' + esc(info.label) + '</strong><p>' + esc(info.note) + '</p><span>最近检测：' + esc(fmtTime(info.checkedAt)) + '</span></div>' + retryButton('overview', '刷新状态') + '</section>';
  }

  /* ------------------------------------------------------------------ overview */
  async function viewOverview(container, ctx) {
    async function load() {
    var results = await Promise.allSettled([api('overview'), api('runtime'), api('social/status')]);
    if (ctx.stale()) return;
    var ovRes = results[0];
    if (ovRes.status === 'rejected') {
      container.innerHTML = accountAlert(accountPresentation({ account: { status: 'unavailable' } })) + errorState('overview', String(ovRes.reason && ovRes.reason.message ? ovRes.reason.message : ovRes.reason));
      registerRetry('overview', render);
      setViewActions(refreshAction());
      return;
    }
    var d = ovRes.value || {};
    var runtime = results[1].status === 'fulfilled' ? results[1].value : null;
    var social = results[2].status === 'fulfilled' ? results[2].value : null;
    var turn = d.turnHealth || {};
    var inflight = num(turn.inflight) || 0;
    var stalled = turn.stalled === true;
    var workStatus;
    var workTone;
    var workNote;
    if (inflight > 0) {
      workStatus = inflight + ' 个回合进行中';
      workTone = 'info';
      workNote = '有请求正在处理中；进行中回合数来自桥接运行时计数。';
    } else if (turn.state === 'observation-failed') {
      workStatus = '待办状态未知';
      workTone = 'warn';
      workNote = '待办状态读取失败，请检查存储与审计日志；不会把未知状态当成无待办或自动重发。';
    } else if (stalled && num(turn.pending) > 0) {
      workStatus = '待办停滞';
      workTone = 'warn';
      workNote = '有 ' + num(turn.pending) + ' 个待办且长时间没有完成回合，请查看恢复与错误日志。';
    } else if (num(turn.pending) > 0) {
      workStatus = '有待办';
      workTone = 'info';
      workNote = '有 ' + num(turn.pending) + ' 个待办等待处理或结果核对。';
    } else {
      workStatus = '空闲';
      workTone = 'ok';
      workNote = turn.lastDecision && turn.lastDecision.action === 'silent'
        ? '最近一轮模型选择沉默：消息已处理完成，没有向 QQ 发送内容，也没有待办卡住。'
        : stalled
        ? '没有进行中的回合；较长时间没有入站/回合活动只是安静，不代表有请求卡住或失败（看门狗仅做自愈观察）。'
        : '没有进行中的回合，当前没有正在处理的请求。';
    }
    var onebot = d.onebot || {};
    var allow = d.allow || {};
    var memoryTotal = dig(social || {}, 'memory.facts.total');
    var pendingInitiative = dig(social || {}, 'initiative.pending');
    var socialEnabled = social ? social.enabled === true : null;

    var accountInfo = accountPresentation(d);
    var accountCard = '<div data-account-card>' + card('QQ 账号', '真实登录状态 · 每 15 秒自动刷新', kvRows([
      ['配置账号', accountInfo.expectedId],
      ['当前登录', accountInfo.actualId],
      ['最近检测', fmtTime(accountInfo.checkedAt)],
      ['最近正常', fmtTime(accountInfo.lastHealthyAt)]
    ]) + '<p class="card-sub mt-8">' + esc(accountInfo.note) + '</p>', '<span data-account-state>' + badge(accountInfo.label, accountInfo.tone) + '</span>') + '</div>';
    var bridgeOk = d.ok === true;
    var connectionCard = card('桥接连接', 'OneBot 入站与运行时长', kvRows([
      ['桥接状态', badge(bridgeOk ? '正常' : '异常', bridgeOk ? 'ok' : 'bad'), true],
      ['运行时长', fmtDur(d.uptimeMs)],
      ['入站模式', (onebot.mode || '未知') + ' / 动作 ' + (onebot.actionMode || '未知')],
      ['反向 WS 连接', String(num(onebot.connections) === null ? '未知' : onebot.connections)],
      ['最近入站', turn.lastInboundAgoMs !== null && turn.lastInboundAgoMs !== undefined ? fmtDur(turn.lastInboundAgoMs) + '前' : '(暂无)'],
    ]), badge(bridgeOk ? '在线' : '离线', bridgeOk ? 'ok' : 'bad'));
    var runtimeCard = runtime
      ? card('运行模式', '回复策略', kvRows([
        ['当前模式', badge((runtime.labels && runtime.labels[runtime.mode]) || runtime.mode || '未知', runtime.mode === 'mute' ? 'bad' : 'ok'), true],
      ]) + '<div class="mt-8"><a class="btn btn-ghost btn-small" href="#/runtime/mode">调整运行模式</a></div>', runtime.mode === 'mute' ? badge('静默', 'warn') : badge('回复中', 'ok'))
      : card('运行模式', '回复策略', '<span class="muted">运行模式暂不可用。</span>' + retryButton('overview'), '');
    var workCard = card('回合健康 / 当前工作', '不把空闲当作请求卡住', kvRows([
      ['进行中回合', String(inflight)],
      ['回合状态', badge(workStatus, workTone), true],
      ['上次回复', turn.lastTurnAgoMs !== null && turn.lastTurnAgoMs !== undefined ? fmtDur(turn.lastTurnAgoMs) + '前' : '(暂无)'],
      ['上次入站', turn.lastInboundAgoMs !== null && turn.lastInboundAgoMs !== undefined ? fmtDur(turn.lastInboundAgoMs) + '前' : '(暂无)'],
      ['DSH 模型额度', d.llmQuota && num(d.llmQuota.lastAgoMs) !== null && d.llmQuota.lastAgoMs < 1800000
        ? badge('余额不足 · ' + fmtDur(d.llmQuota.lastAgoMs) + '前', 'bad') : badge('正常', 'ok'), true],
    ]) + '<p class="card-sub mt-8">' + esc(workNote) + '</p>', badge(inflight > 0 ? '处理中' : '空闲', inflight > 0 ? 'info' : 'ok'));
    var sessionsCard = card('会话', '自有会话映射', kvRows([
      ['会话数', String(num(d.sessions) === null ? '未知' : d.sessions)],
      ['最近消息条数', String(num(d.recentMessages) === null ? '未知' : d.recentMessages)],
      ['价目表', d.pricing || '未知'],
    ]) + '<div class="mt-8 inline-actions"><a class="btn btn-ghost btn-small" href="#/conversations/sessions">查看会话</a><a class="btn btn-ghost btn-small" href="#/conversations/context">上下文额度</a></div>', '');
    var socialCard = social
      ? card('社交摘要', '记忆 / 回访运行时', kvRows([
        ['社交运行时', badge(socialEnabled ? '启用' : '未启用', socialEnabled ? 'ok' : 'neutral'), true],
        ['记忆事实', memoryTotal === undefined ? '未知' : fmtNum(memoryTotal)],
        ['待回访提案', pendingInitiative === undefined ? '未知' : fmtNum(pendingInitiative)],
        ['只读诊断', '详见「社交状态」', false],
      ]) + '<div class="mt-8"><a class="btn btn-ghost btn-small" href="#/memory/social">打开社交状态</a></div>', '')
      : card('社交摘要', '记忆 / 回访运行时', '<span class="muted">社交运行状态暂不可用。</span>' + retryButton('overview'), '');
    var quick = card('快捷入口', '常用运维动作', '<div class="quick-links">' +
      '<a class="quick-link" href="#/conversations/context" data-quick-link="context">上下文额度观测<span class="q-arrow" aria-hidden="true">→</span></a>' +
      '<a class="quick-link" href="#/conversations/sessions" data-quick-link="sessions">会话与最近对话<span class="q-arrow" aria-hidden="true">→</span></a>' +
      '<a class="quick-link" href="#/expression/persona" data-quick-link="persona">人格提示词<span class="q-arrow" aria-hidden="true">→</span></a>' +
      '<a class="quick-link" href="#/records/usage" data-quick-link="usage">令牌与花费<span class="q-arrow" aria-hidden="true">→</span></a>' +
      '<a class="quick-link" href="#/records/turns" data-quick-link="turns">思考日志<span class="q-arrow" aria-hidden="true">→</span></a>' +
      '<a class="quick-link" href="#/runtime/system" data-quick-link="system">系统信息<span class="q-arrow" aria-hidden="true">→</span></a>' +
      '</div>', '');
    function metric(label, value, caption) {
      return '<div class="metric-tile"><div class="metric-label">' + esc(label) + '</div><div class="metric-value">' + esc(value) + '</div><div class="metric-caption">' + esc(caption) + '</div></div>';
    }
    var hero = '<div class="operations-hero"><section class="hero-main">' +
      '<div class="hero-eyebrow">BOT WORKSPACE / OVERVIEW</div><h2>群聊现场，尽在掌握。</h2><p>管理大肥鱼的对话、记忆与运行状态。</p>' +
      '<div class="hero-status">' + badge(bridgeOk ? '桥接运行正常' : '桥接需要检查', bridgeOk ? 'ok' : 'bad') +
      badge('QQ：' + accountInfo.label, accountInfo.tone) + badge(workStatus, workTone) + '</div>' +
      '<svg class="hero-orbit" viewBox="0 0 220 220" fill="none" aria-hidden="true"><circle cx="110" cy="110" r="98" stroke="currentColor"/><circle cx="110" cy="110" r="73" stroke="currentColor"/><circle cx="110" cy="110" r="47" stroke="currentColor"/><path d="M0 110h220M110 0v220" stroke="currentColor" stroke-dasharray="3 6"/><path d="M61 117c23-31 63-30 90-9l22-14v31l-22-10c-31 26-70 22-90 2Z" fill="currentColor"/><circle cx="132" cy="107" r="3" fill="#173c38"/></svg></section>' +
      '<a class="context-feature" href="#/conversations/context"><div class="context-feature-top"><span class="context-feature-icon" aria-hidden="true">◴</span><span class="new-label">NEW / 只读</span></div>' +
      '<h2>上下文还剩多少？</h2><p>按会话查看输入规模、窗口上限与数据来源。</p><span class="context-feature-action">打开额度查看器 <span aria-hidden="true">↗</span></span></a></div>';
    var rail = '<div class="metric-rail">' + metric('会话数', fmtNum(d.sessions), '已建立的主对话映射') + metric('最近消息', fmtNum(d.recentMessages), '当前运行时保留的消息') +
      metric('记忆事实', memoryTotal === undefined ? '未知' : fmtNum(memoryTotal), '社交记忆中的事实条目') + metric('进行中回合', fmtNum(turn.inflight), '仅为当前处理计数') + '</div>';
    var own=d.autonomy;
    var moodSummary=own?'<a class="mood-summary" href="#/memory/autonomy"><span class="mood-summary-mark" aria-hidden="true">◌</span><span><strong>大肥鱼 · '+esc(own.label)+'</strong><small>'+esc(own.writable?(own.enabled?'自主行为已启用':'自主行为已暂停'):'状态异常，自动行为已停止')+(own.unknownActions?' · '+esc(own.unknownActions)+' 项操作结果待核查':'')+'</small></span><span aria-hidden="true">↗</span></a>':'';
    container.innerHTML = accountAlert(accountInfo) + hero + rail + moodSummary + '<div class="section-heading"><h2>运行详情</h2><span>来自当前桥接状态</span></div><div class="overview-details">' +
      accountCard + connectionCard + runtimeCard + socialCard + '</div><div class="mt-16">' + workCard + '</div><div class="mt-16">' + quick + '</div>';

    clearRetries();
    registerRetry('overview', render);
    setViewActions(refreshAction());
    }
    await load();
    if (!ctx.stale()) startPoll(load, 15000);
  }

  /* ------------------------------------------------------------------ sessions */
  async function viewSessions(container, ctx) {
    var d = await api('sessions');
    if (ctx.stale()) return;
    var sessions = asArray(d.sessions);
    var rows = sessions.map(function (s) {
      var tokens = s.tokens || {};
      var recentCount = asArray(s.recent).length;
      return '<tr data-session-row data-key="' + esc(s.key) + '">' +
        '<td><b class="mono">' + esc(s.key) + '</b><div class="cell-sub">' + (s.sessionId ? 'session ' + esc(String(s.sessionId).slice(0, 24)) : '未建会话（下一条消息新建）') + '</div></td>' +
        '<td>' + esc(s.title || '(新会话)') + '<div class="cell-sub">最近 ' + recentCount + ' 条消息</div></td>' +
        '<td class="num">' + esc(String(num(s.turns) || 0)) + ' 轮 / ' + esc(String(num(s.steps) || 0)) + ' 步</td>' +
        '<td class="num">' + fmtTokens(tokens.total) + '<div class="cell-sub">命中 ' + fmtTokens(tokens.cacheHit) + ' · 未命中 ' + fmtTokens(tokens.cacheMiss) + ' · 输出 ' + fmtTokens(tokens.output) + '</div></td>' +
        '<td class="num">' + fmtMoney(s.cost) + '<div class="cell-sub">' + esc(s.costTier || '') + (s.model ? ' · ' + esc(s.model) : '') + '</div></td>' +
        '<td class="row-actions"><a class="btn btn-ghost btn-small" href="#/conversations/chat" data-chat-link="' + esc(s.key) + '">查看消息</a> ' +
        '<button type="button" class="btn btn-danger btn-small" data-act="reset-session" data-key="' + esc(s.key) + '">重置</button></td>' +
        '</tr>';
    }).join('');
    var body = sessions.length
      ? '<div class="table-wrap" data-sessions-table><table class="data-table"><thead><tr><th>会话</th><th>标题</th><th>统计</th><th>累计 tokens</th><th>累计花费</th><th class="row-actions">操作</th></tr></thead><tbody>' + rows + '</tbody></table>' +
        '<div class="table-note">「累计 tokens / 花费」是计费投影，绝不作为上下文窗口占用；上下文额度请到「上下文额度」页查看。重置只退役该会话映射，不触发模型调用。</div></div>'
      : emptyState('还没有会话', '群里或私聊产生消息后，这里会显示会话映射与最近对话。');
    container.innerHTML =
      card('会话与最近对话', '删除/重置为受控写操作；查看消息为只读', body, '') +
      (sessions.length ? '<div class="mt-16">' + sessions.map(function (s) {
        return card(s.key, s.title || '(新会话)', asArray(s.recent).length
          ? asArray(s.recent).map(function (m) {
            var out = m.dir === 'out';
            return '<div class="kv-list compact"><dt>' + (out ? '机器人' : esc(m.nickname || m.userId || '用户')) + '</dt><dd>' + esc(m.text) + ' <span class="dim">' + fmtTime(m.ts) + '</span></dd></div>';
          }).join('')
          : '<span class="muted">(暂无最近消息)</span>', '');
      }).join('') + '</div>' : '');
    clearRetries();
    registerRetry('sessions', render);
    setViewActions(refreshAction());
  }

  /* ------------------------------------------------------------------ chat */
  async function viewChat(container, ctx) {
    var sessionsRes = await api('sessions');
    if (ctx.stale()) return;
    var sessions = asArray(sessionsRes.sessions);
    var keys = sessions.map(function (s) { return s.key; });
    var selected = null;
    try { selected = localStorage.getItem(CHAT_KEY); } catch (cause) { selected = null; }
    if (!selected || keys.indexOf(selected) < 0) selected = keys[0] || '';
    if (selected) {
      try { localStorage.setItem(CHAT_KEY, selected); } catch (cause) { /* ignore */ }
    }
    var options = keys.map(function (k) { return '<option value="' + esc(k) + '"' + (k === selected ? ' selected' : '') + '>' + esc(k) + '</option>'; }).join('');
    var toolbar = '<div class="toolbar"><div class="field"><label for="chat-key">会话</label><select id="chat-key"' + (keys.length ? '' : ' disabled') + '>' + (options || '<option value="">（还没有会话）</option>') + '</select></div><div class="toolbar-actions">' + (selected ? '<a class="btn btn-ghost" href="#/conversations/sessions">会话列表</a>' : '') + '</div></div>';
    var bodyHtml;
    if (!selected) {
      bodyHtml = emptyState('还没有会话', '群里产生消息后，可在这里查看最近收发的消息。');
    } else {
      var chat = await api('chat?key=' + encodeURIComponent(selected) + '&limit=100');
      if (ctx.stale()) return;
      var messages = asArray(chat.messages);
      bodyHtml = messages.length ? '<div class="chat-list">' + messages.map(function (m) {
        var out = m.dir === 'out';
        var dropped = m.accepted === false;
        return '<div class="chat-msg" data-chat-message data-dir="' + (out ? 'out' : 'in') + '"' + (dropped ? ' data-dropped="1"' : '') + '>' +
          '<div class="msg-meta"><span class="msg-who">' + (out ? '机器人' : esc(m.nickname || m.userId || '用户')) + '</span><span>' + fmtTime(m.ts) + '</span>' + (dropped ? badge('未处理 / ' + (m.reason || '降噪'), 'warn') : '') + '</div>' +
          '<div class="chat-bubble">' + esc(m.text) + '</div></div>';
      }).join('') + '</div>' : emptyState('暂无消息', '该会话还没有可显示的最近消息。');
    }
    container.innerHTML = card('群聊视图', '按会话查看最近收发消息（只读，来自桥接最近消息缓存）', toolbar + '<div class="mt-12">' + (selected ? '<span class="muted">当前会话：</span><span class="mono">' + esc(selected) + '</span>' : '') + '</div>') + '<div class="mt-16">' + bodyHtml + '</div>';
    clearRetries();
    registerRetry('chat', render);
    setViewActions(refreshAction());
  }

  /* ------------------------------------------------------------------ context viewer */
  function contextHead(data, key, kind) {
    var statusInfo = CONTEXT_STATUS[data && data.status] || CONTEXT_STATUS.unknown;
    var model = (data && data.model) || {};
    var modelLabel = model.label || model.id || '未知模型';
    return '<div class="context-head">' +
      '<div><div class="context-title">' + esc(KIND_LABEL[kind] || kind) + ' · 上下文窗口</div><div class="context-key mono">' + esc(key) + '</div></div>' +
      '<div class="context-head-right">' +
      '<span data-context-status>' + badge(statusInfo.label, statusInfo.tone) + '</span>' +
      '<span class="badge" data-context-model>' + esc(modelLabel) + '</span>' +
      (model.provider ? '<span class="badge">' + esc(model.provider) + '</span>' : '') +
      '</div></div>';
  }

  function renderContextPanel(data, key, kind) {
    if (!data || data.ok !== true) {
      return '<div class="empty-state" data-context-unavailable><div class="empty-title">上下文接口返回异常</div><div>响应缺少 ok=true；不会用其它数据猜测上下文占用。</div><div class="mt-12">' + retryButton('context') + '</div></div>';
    }
    var c = data.context || {};
    var used = num(c.usedTokens);
    var limit = num(c.limitTokens);
    var remaining = num(c.remainingTokens);
    var util = num(c.utilization);
    var metric = c.metric || 'unknown';
    var limitSource = c.limitSource || 'unknown';
    var estimated = c.estimated === true;
    var pending = c.pending === true;
    var observedAt = c.observedAt === null || c.observedAt === undefined ? null : c.observedAt;
    var hasNumbers = used !== null && limit !== null;
    var gaugeState;
    if (util !== null && util > 1) gaugeState = 'overlimit';
    else if (!hasNumbers) gaugeState = 'unknown';
    else if (estimated || metric === 'latest-input' || limitSource === 'adapter-declaration') gaugeState = 'estimated';
    else gaugeState = 'known';
    var canGauge = hasNumbers && limit > 0 && limitSource === 'effective' && util !== null;
    var pct = canGauge ? Math.round(util * 100) : null;
    var fillPct = canGauge ? clamp(util * 100, 0, 100) : 0;
    var statusInfo = CONTEXT_STATUS[data.status] || CONTEXT_STATUS.unknown;
    var metricText = METRIC_LABEL[metric] || ('未知指标（' + metric + '）');
    var limitSourceText = LIMIT_SOURCE_LABEL[limitSource] || ('未知（' + limitSource + '）');
    var gauge = '<div class="gauge" data-gauge data-state="' + gaugeState + '">' +
      (!canGauge ? '' : '<div class="gauge-fill" data-gauge-fill style="width:' + fillPct.toFixed(2) + '%"></div>') +
      '</div>';
    var usageLine = hasNumbers
      ? '<span class="gauge-usage">' + fmtTokens(used) + ' <span class="gauge-limit">/ ' + fmtTokens(limit) + ' tokens</span></span>'
      : '<span class="gauge-usage">' + (used === null ? '未知' : fmtTokens(used)) + ' <span class="gauge-limit">/ ' + (limit === null ? '未知' : fmtTokens(limit)) + '</span></span>';
    var percentText = pct === null ? '未知' : (pct + '%');
    var caption;
    if (gaugeState === 'unknown') caption = '未知：不显示进度推断，也不把未知填成 0。';
    else if (metric === 'latest-input') caption = '指标：最近一次请求输入（估算；不按多次工具调用/重试累加，也不代表累计计费）。';
    else if (util !== null && util > 1) caption = '最近观测已超过当前生效容量；数值可能滞后，不代表下一轮精确剩余。';
    else caption = '指标：DSH 当前上下文投影（非累计计费）。';
    if (pending) caption += ' 正在等待用量采样；查看器不会启动模型请求。';
    var compaction = data.compaction || {};
    var compactionLabel = COMPACTION_LABEL[compaction.status] || (compaction.status ? String(compaction.status) : '未知');
    var notices = asArray(data.notices).map(function (n) {
      if (typeof n === 'string') return { text: n, severity: 'info' };
      if (!n || typeof n.code !== 'string') return null;
      return { text: CONTEXT_NOTICE_TEXT[n.code] || '部分观测信息暂不可用，可展开原始数据查看详情。', severity: n.severity === 'warn' ? 'warn' : 'info' };
    }).filter(Boolean);
    var inputTokens = num(c.inputTokens);
    var outputTokens = num(c.outputTokens);
    var remainingText = remaining !== null && limitSource === 'effective'
      ? fmtTokens(remaining) + ' tokens'
      : '未提供（非生效容量不做推算）';
    var estimateText = estimated
      ? '输入规模估算，供容量判断参考'
      : (metric === 'latest-input' ? '最近一次请求输入的估算值' : (metric === 'unknown' ? '未知（未提供估算标记）' : '非估算（投影观测）'));
    var facts = '<dl class="context-facts">' +
      '<div><dt>已用 tokens</dt><dd data-context-field="used">' + (used === null ? '未知' : fmtTokens(used) + ' tokens') + '</dd></div>' +
      '<div><dt>容量上限</dt><dd data-context-field="limit">' + (limit === null ? '未知' : fmtTokens(limit) + ' tokens') + '</dd></div>' +
      '<div><dt>剩余</dt><dd data-context-field="remaining">' + esc(remainingText) + '</dd></div>' +
      '<div><dt>指标</dt><dd data-context-field="metric">' + esc(metricText) + '</dd></div>' +
      '<div><dt>估算</dt><dd data-context-field="estimated">' + esc(estimateText) + '</dd></div>' +
      '<div><dt>容量来源</dt><dd data-context-field="limitSource">' + esc(limitSourceText) + '</dd></div>' +
      '<div><dt>观测时间</dt><dd data-context-field="observed">' + (observedAt === null ? '未知' : fmtTime(observedAt) + '（' + fmtAgo(observedAt) + '）') + '</dd></div>' +
      '<div><dt>观测来源</dt><dd data-context-field="source"><span class="mono">' + esc(c.source || '未知') + '</span></dd></div>' +
      '<div><dt>状态</dt><dd data-context-field="status">' + esc(statusInfo.label) + '</dd></div>' +
      (inputTokens !== null || outputTokens !== null ? '<div><dt>输入 / 输出（解释用）</dt><dd>' + (inputTokens === null ? '未知' : fmtTokens(inputTokens)) + ' / ' + (outputTokens === null ? '未知' : fmtTokens(outputTokens)) + '</dd></div>' : '') +
      '</dl>';
    var noticeHtml = notices.length ? '<ul class="notice-list">' + notices.map(function (n) { return '<li class="notice" data-severity="' + n.severity + '">' + esc(n.text) + '</li>'; }).join('') + '</ul>' : '';
    var advanced = '<details class="advanced" data-context-advanced><summary>原始观测数据</summary><pre class="code-block">' + esc(JSON.stringify(data, null, 2)) + '</pre></details>';
    return contextHead(data, key, kind) +
      '<div class="gauge-block">' +
      '<div class="gauge-top">' + usageLine + '<span class="gauge-percent">' + esc(percentText) + (pct !== null && pct > 100 ? ' · 超出' : '') + '</span></div>' +
      gauge +
      '<div class="gauge-caption">' + esc(caption) + '</div>' +
      '</div>' + facts +
      '<div class="mt-12 badge-row">' +
      '<span class="badge" data-tone="' + (gaugeState === 'unknown' ? '' : (gaugeState === 'overlimit' ? 'bad' : (gaugeState === 'estimated' ? 'warn' : 'accent'))) + '">' + esc(gaugeState === 'unknown' ? '未知' : (gaugeState === 'overlimit' ? '超出容量观测' : (gaugeState === 'estimated' ? '估算 / 参考' : '生效观测'))) + '</span>' +
      (pending ? '<span class="badge" data-tone="warn">等待用量采样</span>' : '') +
      '<span class="badge">压缩观测：' + esc(compactionLabel) + (compaction.observedAt ? '（' + fmtAgo(compaction.observedAt) + '）' : '') + '</span>' +
      '<span class="badge">' + esc(KIND_LABEL[kind] || kind) + '</span>' +
      '</div>' + noticeHtml + advanced;
  }

  async function viewContext(container, ctx) {
    var sessionsRes = await api('sessions');
    if (ctx.stale()) return;
    var sessions = asArray(sessionsRes.sessions);
    var keys = sessions.map(function (s) { return s.key; }).filter(function (k) { return KEY_RE.test(k); });
    var storedKey = null;
    try { storedKey = localStorage.getItem(CHAT_KEY); } catch (cause) { storedKey = null; }
    var key = keys.indexOf(storedKey) >= 0 ? storedKey : (keys[0] || '');
    state.contextKey = key;
    if (key) { try { localStorage.setItem(CHAT_KEY, key); } catch (cause) { /* ignore */ } }
    var kind = state.contextKind || 'chat';
    var options = keys.map(function (k) { return '<option value="' + esc(k) + '"' + (k === key ? ' selected' : '') + '>' + esc(k) + '</option>'; }).join('');
    var kindButtons = ['chat', 'intent', 'social'].map(function (k) {
      return '<button type="button" class="seg-btn" data-act="context-kind" data-kind="' + esc(k) + '" data-context-kind="' + esc(k) + '" aria-pressed="' + (k === kind ? 'true' : 'false') + '">' + esc(KIND_LABEL[k]) + '</button>';
    }).join('');
    container.innerHTML = card('上下文窗口观测', '查看输入规模估算、窗口容量和数据来源；不会消耗模型调用。',
      '<div class="context-toolbar">' +
      '<div class="field"><label for="context-key">会话（来自自有会话映射）</label><select id="context-key"' + (keys.length ? '' : ' disabled') + '>' + (options || '<option value="">（还没有会话）</option>') + '</select></div>' +
      '<div class="field kind-field"><span class="field-label" id="context-kind-label">会话类型</span><div class="segmented" role="group" aria-labelledby="context-kind-label">' + kindButtons + '</div></div>' +
      '</div>' +
      '<div class="context-panel" data-context-panel>' + loadingHtml('正在读取上下文观测') + '</div>') +
      '<div class="mt-16">' + card('口径说明', '当前窗口占用与累计计费是两件事', '<dl class="kv-list compact">' +
        '<dt>窗口占用 ≠ 累计计费</dt><dd>本页显示模型上下文窗口的观测值；「令牌与花费」页的累计 token 是计费投影，两者不能互相代替。</dd>' +
        '<dt>容量来源</dt><dd>窗口容量来自最近一次请求记录，可能随模型或配置变化；模型声明仅作参考，不据此计算剩余或百分比。</dd>' +
        '<dt>指标</dt><dd>当前输入规模由 DSH 投影估算；也可能只有最近一次输入样本。两者都不等于账户余额。</dd>' +
        '</dl>') + '</div>';
    var panel = q('[data-context-panel]', container);
    if (!key) {
      panel.innerHTML = emptyState('还没有可观测的会话', '产生一条群/私聊消息后会建立会话映射。');
      setViewActions(refreshAction());
      return;
    }
    async function load() {
      if (ctx.stale()) return;
      try {
        var data = await api('context?key=' + encodeURIComponent(key) + '&kind=' + encodeURIComponent(kind));
        if (ctx.stale()) return;
        panel.innerHTML = renderContextPanel(data, key, kind);
        registerRetry('context', load);
      } catch (err) {
        if (ctx.stale()) return;
        if (err && err.status === 404) {
          panel.innerHTML = '<div class="empty-state" data-context-unavailable><div class="empty-title">暂无该会话的额度数据</div>' +
            '<div>会话可能已重置、退役或还未建立。请刷新会话列表，或选择其他会话。</div>' +
            '<div class="mt-12">' + retryButton('context') + '</div></div>';
        } else if (err && err.status === 401) {
          panel.innerHTML = '<div class="empty-state"><div class="empty-title">令牌不可用</div><div>请在令牌面板更新后重试。</div></div>';
        } else {
          panel.innerHTML = errorState('context', String(err && err.message ? err.message : err));
        }
        registerRetry('context', load);
      }
    }
    await load();
    if (ctx.stale()) return;
    var mainEl = q('#main-content');
    var pollMs = mainEl ? num(mainEl.dataset.contextPollMs) : null;
    startPoll(load, pollMs || 20000);
    clearRetries();
    registerRetry('context', load);
    setViewActions(refreshAction());
    return function () {
      stopPoll();
      retryHandlers.delete('context');
    };
  }

  /* ------------------------------------------------------------------ social status */
  async function viewSocial(container, ctx) {
    var d = await api('social/status');
    if (ctx.stale()) return;
    var memory = d.memory || {};
    var facts = memory.facts || {};
    var derived = memory.derived || {};
    var persistence = memory.persistence || {};
    var affect = d.affect || {};
    var platform = d.platform || {};
    var analysis = d.analysis || {};
    var initiative = d.initiative || {};
    var feedback = d.feedback || {};
    var events = asArray(d.events);
    var interests = asArray(affect.interests);
    var memoryStats = '<div class="stat-grid mt-8">' +
      statTile('记忆事实', '<span data-memory-total>' + (facts.total === undefined ? '未知' : fmtNum(facts.total)) + '</span>', 'active ' + fmtNum(facts.active) + ' · conflicted ' + fmtNum(facts.conflicted)) +
      statTile('派生归纳', fmtNum(derived.total), 'active ' + fmtNum(derived.active)) +
      statTile('来源登记', fmtNum(memory.sources), '') +
      statTile('关系档案', fmtNum(memory.relationships), '') +
      statTile('墓碑 / 失效', fmtNum(memory.tombstones), '') +
      '</div>';
    container.innerHTML = '<div class="grid auto">' +
      card('社交运行时', '范围化记忆与关系子系统诊断', kvRows([
        ['启用', badge(d.enabled ? '启用' : '未启用', d.enabled ? 'ok' : 'neutral'), true],
        ['记忆持久化', persistence.writable ? badge('可写', 'ok') : badge('降级/只读', 'bad'), true],
        ['墓碑 / 失效记录', fmtNum(memory.tombstones)],
        ['待处理会话失效', fmtNum(dig(memory, 'pendingSessionInvalidations'))],
        ['反馈条目', fmtNum(feedback.count)],
      ]) + memoryStats, badge(d.enabled ? '运行中' : '未启用', d.enabled ? 'ok' : 'neutral')) +
      card('平台能力（如实）', platform.sourcedProactive ? '普通 QQ 账号的来源约束' : '当前通道的主动推送边界', kvRows([
        ['主动推送', platform.sourcedProactive ? '支持有来源的主动跟进' : esc(platform.proactivePush || '未知')],
        ['无来源主动消息', platform.arbitraryColdPush ? '允许' : '不允许', false],
        ['限制依据', badge(platform.arbitraryColdPush ? '—' : platform.sourcedProactive ? '运行策略：需要真实来源' : '平台能力限制', platform.sourcedProactive ? 'neutral' : 'bad'), true],
        ['来源回访', platform.sourcedProactive ? '不依赖新消息窗口' : esc(platform.passiveWindowFollowup || '未知')],
      ]) + '<p class="card-sub mt-8">' + (platform.sourcedProactive ? '普通 QQ 账号可以在没有新消息时跟进有真实来源的到期事项，仍受话题、成员边界、静默时段和发言预算约束。' : '官方通道不支持任意冷启动推送；只在新消息/被动回复窗口内做有真实来源的回访。') + '本控制台只显示状态，不直接触发主动消息。</p>', '') +
      card('情绪 / 兴趣（仅建议）', '只影响表达（可裁量语气），不改变权限', (interests.length
        ? '<div class="tag-list">' + interests.map(function (it) { return '<span class="tag-chip">' + esc(it.topic) + ' · 权重 ' + esc(Number(it.weight || 0).toFixed(2)) + '</span>'; }).join('') + '</div>'
        : '<span class="muted">（暂无兴趣记录）</span>') +
        '<p class="card-sub mt-8">情绪与兴趣只影响表达（可裁量闲聊语气），不改变查询权限与交付；不把兴趣当作权限来源。</p>' +
        (affect.hints && affect.hints.length ? '<div class="tag-list mt-8">' + affect.hints.map(function (h) { return '<span class="tag-chip">' + esc(h) + '</span>'; }).join('') + '</div>' : ''), '') +
      card('可选语义分析', '默认关闭；不影响既有消息处理', kvRows([
        ['启用', analysis.enabled ? badge('启用', 'ok') : badge('未启用', 'neutral'), true],
        ['预设', analysis.preset || '未知'],
        ['进行中', fmtNum(analysis.inflight)],
        ['丢弃 / 失败', fmtNum(analysis.dropped) + ' / ' + fmtNum(analysis.failed)],
      ]), '') +
      '</div>' +
      (events.length ? '<div class="mt-16">' + card('最近记忆事件（只读）', '按时间升序展示最近 10 条', events.map(function (e) {
        return '<div class="memory-item"><div class="memory-item-head">' + badge(TRUTH_KIND_LABEL[e.truthKind] || e.truthKind || '未知', 'neutral') + '<span class="memory-text">' + esc(e.title) + '</span></div>' +
          (asArray(e.attestedParticipants).length ? '<div class="memory-meta">参与成员：' + esc(asArray(e.attestedParticipants).join('、')) + '</div>' : '') + '</div>';
      }).join(''), '') + '</div>' : '') +
      '<div class="mt-16">' + card('存储与保留（如实）', '不声称无限保留', kvRows([
        ['状态文件', dig(d, 'persistence.stateFile') || '未知', false],
        ['状态可写', d.persistence && d.persistence.stateWritable ? '是' : '否（降级）'],
        ['状态文件可信', d.persistence && d.persistence.stateCorrupt ? '否（损坏）' : '是'],
        ['来源保留上限', dig(d, 'retention.limit') === undefined ? '未知' : String(dig(d, 'retention.limit'))],
        ['保留说明', dig(d, 'retention.note') || '未知'],
      ]), '') + '</div>';
    clearRetries();
    registerRetry('social', render);
    setViewActions(refreshAction());
  }

  /* ------------------------------------------------------------------ companion controls */
  var COMPANION_SUPPORT={adapted:['可调适配','ok'],existing:['已有入口','accent'],fixed:['固定边界','warn'],unsupported:['未接入','neutral'],partial:['部分适配','warn']};
  /* ------------------------------------------------------------------ autonomous mood */
  var MOOD_NAMES={joy:'愉快',amusement:'兴致',frustration:'烦躁',tiredness:'疲倦',concern:'挂心'};
  var SELF_ACTION_STATUS={reserved:'等待执行',running:'执行中',confirmed:'已确认',accepted:'已接受，未核实',unknown:'结果待核查',cancelled:'已取消 / 未修改',failed:'未完成'};
  var SELF_GATE={
    'not-started':'等待下一次检查',disabled:'自主行为已暂停','not-due':'还没到值得想一想的时候',reflecting:'正在独立反思',
    'reflection-gap':'让上一个念头沉淀一会','reflection-daily-limit':'今天的后台反思额度已用完','token-budget':'后台 token 预算不足',
    'quiet-hours':'现在是静默时段','host-busy-or-unavailable':'优先处理群友消息，或连接暂不可用','chat-priority-or-mode':'正在处理聊天，或运行模式限制',
    'host-changed':'聊天或账号状态已变化','host-unavailable':'连接暂不可用','disabled-or-quiet':'该行为已暂停，或处于静默时段',
    'action-gap':'两次自主行动之间留一点时间','daily-limit':'已达到滚动 24 小时上限','weekly-limit':'已达到滚动 7 天上限',
    'duplicate-content':'这个想法已经表达过','topic-habituation':'同一话题暂不重复表达','outbound-content-rejected':'草稿没有通过发布检查',
    'state-corrupt':'状态文件异常，已停止自动行为','state-unwritable':'状态无法保存，已停止自动行为',
    'action-reserved':'已生成候选，正在核对','action-confirmed':'最近一次行动已确认','action-accepted':'接口已接受，结果尚未核实','action-unknown':'操作可能已执行，结果待核查',
    'action-cancelled':'候选已取消或内容无需修改',online:'账号在线',offline:'QQ 账号离线',unavailable:'账号状态暂不可用'
  };
  async function viewAutonomy(container,ctx){
    var d=await api('autonomy');if(ctx.stale())return;
    if(!d.supported){container.innerHTML=emptyState('当前接入不支持自主账号行为','需要已绑定的普通 QQ 账号。');return;}
    var p=d.policy||{},usage=d.usage||{},manual=d.manual||{};
    var current=asArray(d.reflections).slice(-1)[0];
    var bars=Object.keys(MOOD_NAMES).map(function(key){var value=clamp(Number((d.mood||{})[key])||0,0,1);return '<div class="mood-dimension"><span>'+MOOD_NAMES[key]+'</span><meter min="0" max="1" value="'+value.toFixed(3)+'">'+Math.round(value*100)+'%</meter><small>'+Math.round(value*100)+'</small></div>';}).join('');
    var base={timezone:p.timezone,quietHours:asArray(p.quietHours).map(function(w){return w.start+'-'+w.end;}).join(', '),reflectionHours:Number(p.reflectionIntervalMs)/3600000,reflectionsPerDay:p.reflectionsPerDay,dailyTokens:p.dailyTokens,signaturePerDay:p.signaturePerDay,qzonePerDay:p.qzonePerDay,qzonePerWeek:p.qzonePerWeek,signatureEnabled:p.signatureEnabled,qzoneEnabled:p.qzoneEnabled};
    function field(id,label,key,min,max){return '<div class="field"><label for="'+id+'">'+esc(label)+'</label><input id="'+id+'" type="number" min="'+min+'" max="'+max+'" step="1" value="'+esc(draftValue('autonomy',key,base[key]))+'"></div>';}
    function toggle(id,label,key){return '<label class="mood-toggle" for="'+id+'"><input id="'+id+'" type="checkbox"'+(draftValue('autonomy',key,base[key])==='true'?' checked':'')+'><span>'+esc(label)+'</span></label>';}
    var actions=asArray(d.actions).slice().reverse();
    container.innerHTML='<section class="mood-hero"><div><div class="hero-eyebrow">DAFEIYU / INNER WEATHER</div><h2>'+esc(d.label)+'</h2><p>心情会留下余波，也会慢慢恢复。想到什么，不一定要说出来。</p><div class="tag-list">'+badge(d.writable?(p.enabled?'自主行为开启':'自主行为暂停'):'状态异常',d.writable?(p.enabled?'ok':'neutral'):'bad')+badge('精力 '+Math.round((d.energy||0)*100)+' / 100','neutral')+'</div></div><div class="mood-orb" aria-hidden="true"><span>鱼</span><i></i></div></section>'+
      '<div class="grid auto mt-16">'+card('现在为什么没有行动','检查与思考是两回事，普通检查不调用模型',
        '<p class="mood-gate">'+esc(SELF_GATE[d.lastGate]||d.lastGate||'等待下一次检查')+'</p>'+
        (current?'<p class="card-sub">最近一次反思：'+esc(fmtTime(current.at))+' · '+esc(current.reason||'暂无简短结论')+'</p>':'<p class="card-sub">尚未进行后台反思；启用后等待事件积累或空闲窗口。</p>')+
        '<div class="form-actions"><button type="button" class="btn '+(p.enabled?'btn-danger':'btn-primary')+'" data-act="autonomy-toggle" data-enabled="'+(p.enabled?'true':'false')+'"'+(!d.writable?' disabled':'')+'>'+(p.enabled?'暂停全部自主行为':'恢复自主行为')+'</button></div>')+
      card('心情与后台额度','数值只用于运行观察，不代表真人情绪测量',bars+'<div class="mood-budget">'+kvRows([['反思尝试 / 24h',fmtNum(usage.attempts)+' / '+fmtNum(p.reflectionsPerDay)],['后台 token / 24h',fmtNum(usage.tokens)+' / '+fmtNum(p.dailyTokens)],['用量待确认',fmtNum(usage.unobserved)],['社交时区',p.timezone]])+'</div><p class="card-sub">失败也占反思次数；未取得用量时按预留额度计入。实际用量可能在一轮结束后超出预留，下一轮会停止。</p>')+'</div>'+
      '<div class="mt-16">'+card('自主范围与节奏','签名、说说、反思节奏和静默时段已移到设置中心统一修改','<a class="btn btn-ghost" href="#/settings/autonomy">打开 设置 → 自主行为</a>')+'</div>'+
      '<div class="grid auto mt-16">'+card('人工修改优先','手动改过的字段保持暂停，恢复前不会被自主草稿覆盖',
        '<div class="mood-manual-row"><span>个性签名</span>'+badge(manual.signature?'人工接管':'允许自动策略',manual.signature?'warn':'neutral')+(manual.signature?'<button type="button" class="btn btn-small" data-act="autonomy-resume-field" data-field="signature">恢复签名自动更新</button>':'')+'</div>'+
        '<div class="mood-manual-row"><span>空间说说</span>'+badge(manual.qzone?'人工接管':'允许自动策略',manual.qzone?'warn':'neutral')+(manual.qzone?'<button type="button" class="btn btn-small" data-act="autonomy-resume-field" data-field="qzone">恢复自主说说</button>':'')+'</div>')+
        card('最近的心情来源','仅展示事件类型，不展示群友身份、原话或私人推理',asArray(d.events).slice().reverse().map(function(e){return '<div class="mood-event"><span>'+esc(({praise:'被肯定',teasing:'轻松调侃',conflict:'讨论有分歧',attack:'遇到攻击',correction:'得到纠正',repetition:'重复互动'})[e.kind]||'互动事件')+'</span><small>'+esc(fmtTime(e.at))+'</small></div>';}).join('')||'<p class="muted">还没有新的情绪事件。</p>')+'</div>'+
      '<div class="mt-16">'+card('自己做过的事','记录真实回执；“结果待核查”不会自动重发',actions.length?actions.map(function(a){return '<article class="mood-action"><div>'+badge(a.action==='signature'?'个性签名':'空间说说','neutral')+badge(SELF_ACTION_STATUS[a.status]||a.status,a.status==='confirmed'?'ok':a.status==='unknown'?'warn':'neutral')+'<small>'+esc(fmtTime(a.at))+'</small></div><p>'+esc(a.text)+'</p>'+(a.tid?'<small>说说 ID：'+esc(a.tid)+'</small>':'')+(a.code?'<small>结果：'+esc(a.code)+'</small>':'')+'</article>';}).join(''):emptyState('还没有自主账号行动','没有合适的内容时，大肥鱼可以一直不发布。'))+'</div>';
    clearRetries();registerRetry('autonomy',render);setViewActions(refreshAction());
  }

  /* ------------------------------------------------------------------ memory & relationships */
  function scopeGuidanceHtml() {
    return '<div class="hint" data-member-guidance>控制台不提供成员名册：成员 userId 可从「群聊视图」的消息署名/成员 ID 获取。范围必填（会话 key + 成员 userId），越权或缺失会被服务端 fail-closed 拒绝。</div>';
  }

  function renderMemoryResults(data) {
    var facts = asArray(data.facts);
    var uncertain = asArray(data.uncertain);
    var summaries = asArray(data.summaries);
    var suppressed = data.suppressed || {};
    var html = '';
    html += '<div class="subhead">事实（' + facts.length + '）</div>';
    html += facts.length ? '<div class="memory-list">' + facts.map(function (f) {
      return '<div class="memory-item"><div class="memory-item-head">' + badge(f.category || '未分类', 'accent') +
        (f.aspect ? '<span class="dim">' + esc(f.aspect) + '</span>' : '') +
        badge(TRUTH_KIND_LABEL[f.truthKind] || f.truthKind || '未知', 'neutral') +
        badge(f.validity || 'unknown', f.validity === 'active' ? 'ok' : 'warn') + '</div>' +
        '<div class="memory-text">' + esc(f.text || f.value || '') + '</div>' +
        '<div class="memory-meta">编号 <code>' + esc(f.id || '') + '</code> · 观测 ' + fmtAgo(f.observedAt) + ' · 版本 ' + esc(f.version) + ' · 证据 ' + asArray(f.provenance).length + ' 条' +
        (asArray(f.conflictIds).length ? ' · 冲突 ' + esc(asArray(f.conflictIds).join(',')) : '') + '</div></div>';
    }).join('') + '</div>' : emptyState('该范围没有已确认事实', '可能尚未学习，或事实已过期/被遗忘。');
    if (uncertain.length) {
      html += '<div class="subhead">不确定 / 未定论（' + uncertain.length + '）</div><div class="memory-list">' + uncertain.map(function (f) {
        return '<div class="memory-item" data-uncertain="1"><div class="memory-item-head">' + badge('不确定', 'warn') +
          badge(TRUTH_KIND_LABEL[f.truthKind] || f.truthKind || '未知', 'neutral') + '</div>' +
          '<div class="memory-text">' + esc(f.text || f.value || '') + '</div>' +
          '<div class="memory-meta">编号 <code>' + esc(f.id || '') + '</code> · 观测 ' + fmtAgo(f.observedAt) + (f.hearsay ? ' · 传闻来源，不当作事实' : '') + '</div></div>';
      }).join('') + '</div>';
    }
    if (summaries.length) {
      html += '<div class="subhead">派生归纳（' + summaries.length + '）</div><div class="memory-list">' + summaries.map(function (s) {
        return '<div class="memory-item"><div class="memory-item-head">' + badge('派生', 'info') + '</div>' +
          '<div class="memory-text">' + esc(s.text) + '</div>' +
          '<div class="memory-meta">来自 ' + asArray(s.derivedFrom).length + ' 条事实 · 证据 ' + asArray(s.provenance).length + ' 条 · 观测 ' + fmtAgo(s.observedAt) + '</div></div>';
      }).join('') + '</div>';
    }
    var suppressedParts = Object.keys(suppressed).filter(function (k) { return num(suppressed[k]) > 0; }).map(function (k) {
      return k + '=' + suppressed[k];
    });
    html += '<div class="advanced"><details><summary>抑制统计（只读）</summary><pre class="code-block">' + esc(suppressedParts.length ? suppressedParts.join('\n') : '(无)') + '</pre></details></div>';
    return html;
  }

  function renderRelationshipResults(data) {
    var band = REL_BAND[data.band] || data.band || '未知';
    var evidence = data.evidence || {};
    return '<dl class="kv-list">' +
      '<dt>熟悉段位</dt><dd>' + badge(band, data.band === 'familiar' ? 'accent' : (data.band === 'known' ? 'info' : 'neutral'), true) + '</dd>' +
      '<dt>别名</dt><dd>' + (asArray(data.aliases).length ? esc(asArray(data.aliases).join('、')) : '（无）') + '</dd>' +
      '<dt>认识时间</dt><dd>' + (data.knownSince ? fmtTime(data.knownSince) : '未知') + '</dd>' +
      '<dt>最近互动</dt><dd>' + (data.lastInteractionAt ? fmtAgo(data.lastInteractionAt) : '未知') + '</dd>' +
      '<dt>sharedEvents</dt><dd>' + fmtNum(evidence.sharedEvents) + '</dd>' +
      '<dt>exchanges</dt><dd>' + fmtNum(evidence.exchanges) + '</dd>' +
      '<dt>activeDays</dt><dd>' + fmtNum(evidence.activeDays) + '</dd>' +
      '<dt>boundaryAgreements</dt><dd>' + fmtNum(evidence.boundaryAgreements) + '</dd>' +
      '<dt>confirmations</dt><dd>' + fmtNum(evidence.confirmations) + '</dd>' +
      '</dl><p class="card-sub mt-8">' + esc(data.note || '只给可解释的熟悉段位与证据计数；关系不是权限来源。') + '</p>';
  }

  async function viewMemory(container, ctx) {
    container.innerHTML = card('成员记忆与关系', '按会话 + 成员读取；更正/遗忘/反馈沿用既有来源与范围契约', scopeGuidanceHtml() +
      '<div class="form-grid mt-12">' +
      '<div class="field"><label for="skm-key">会话 key</label><input id="skm-key" type="text" placeholder="group:20001" autocomplete="off" spellcheck="false"></div>' +
      '<div class="field"><label for="skm-user">成员 userId（显式输入）</label><input id="skm-user" type="text" placeholder="30001" autocomplete="off" spellcheck="false"></div>' +
      '</div>' +
      '<div class="form-actions"><button type="button" class="btn btn-primary" data-act="social-search">查看该范围记忆</button>' +
      '<button type="button" class="btn btn-ghost" data-act="social-relationship">查看关系证据</button></div>' +
      '<div class="mt-12" id="skm-memory-results" data-memory-results><span class="dimmer muted">尚未读取。范围必填，服务端 fail-closed。</span></div>' +
      '<div class="subhead mt-16">关系与证据</div><div id="skm-relationship-results" data-relationship-results><span class="muted">点击「查看关系证据」读取可解释的熟悉段位与证据计数。</span></div>') +
      '<div class="mt-16">' + card('显式更正 / 遗忘', '维持既有契约：来源 operator-console，范围 member，仅影响该成员',
        '<div class="form-grid"><div class="field span-all"><label for="skm-fact-id">要更正的记忆编号（可选）</label><input id="skm-fact-id" type="text" placeholder="从上方记忆复制编号；多条偏好时请选择具体一条" autocomplete="off" spellcheck="false"></div><div class="field span-all"><label for="skm-correct">更正文本（仅按成员本人在聊天中的明确更正处理）</label><input id="skm-correct" type="text" placeholder="我喜欢长离" autocomplete="off"></div></div>' +
        '<div class="form-actions"><button type="button" class="btn" data-act="social-correct">按更正处理</button>' +
        '<button type="button" class="btn btn-danger" data-act="social-forget">遗忘该成员范围记忆</button></div>' +
        '<p class="card-sub mt-8">控制台不代替成员确认，也不制造授权/同意；更正与遗忘只处理该成员在该会话范围内的内容。远程 DSH 会话历史不承诺物理删除。</p>') +
      '</div>' +
      '<div class="mt-16">' + card('范围化风格反馈', '只影响该成员/该会话后续表达，不授予群级控制',
        '<div class="form-grid"><div class="field"><label for="skm-scope">作用范围</label><select id="skm-scope"><option value="member">该成员（member）</option><option value="conversation">该会话（conversation，仅操作员）</option></select></div>' +
        '<div class="field"><label for="skm-feedback">反馈内容</label><input id="skm-feedback" type="text" placeholder="说话简短些" autocomplete="off"></div></div>' +
        '<div class="form-actions"><button type="button" class="btn" data-act="social-feedback">记录反馈</button></div>' +
        '<p class="card-sub mt-8">反馈只改变表达倾向，不改变权限与交付。</p>') +
      '</div>';
    clearRetries();
    registerRetry('memory', render);
    setViewActions(refreshAction());
  }

  /* ------------------------------------------------------------------ initiative */
  async function viewInitiative(container, ctx) {
    var results = await Promise.allSettled([api('social/initiative'), api('social/affect')]);
    if (ctx.stale()) return;
    if (results[0].status === 'rejected') {
      container.innerHTML = errorState('initiative', String(results[0].reason && results[0].reason.message ? results[0].reason.message : results[0].reason));
      registerRetry('initiative', render);
      return;
    }
    var d = results[0].value || {};
    var affect = results[1].status === 'fulfilled' ? results[1].value : null;
    var proposals = asArray(d.proposals);
    var platform = d.platform || {};
    var list = proposals.length ? '<div class="record-list">' + proposals.map(function (p) {
      var kindLabel = p.kind === 'followup' ? '跟进对话' : (p.kind === 'new-topic' ? '新话题' : (p.kind === 'cold' ? '冷启动' : String(p.kind || '未知')));
      var statusTone = p.status === 'pending' ? 'warn' : (p.status === 'delivered' ? 'ok' : 'neutral');
      return '<details class="record" data-proposal><summary><span class="record-title">' + esc(kindLabel) + '</span>' +
        badge(p.status || '未知', statusTone) + '<span class="dim">' + esc(p.key || '') + '</span>' +
        '<span class="dim break">' + esc(p.reason || '') + '</span>' +
        '<span class="dim">' + fmtTime(p.createdAt) + '</span></summary>' +
        '<div class="record-body">' +
        '<div><div class="record-field-label">内容</div><div class="break">' + esc(p.content) + '</div></div>' +
        '<div><div class="record-field-label">原因 / 真实来源</div><div class="break">' + esc(p.reason || '—') + '</div></div>' +
        (p.source ? '<div><div class="record-field-label">来源消息</div><pre class="code-block">' + esc(JSON.stringify(p.source, null, 2)) + '</pre></div>' : '') +
        '<dl class="kv-list compact"><dt>目标</dt><dd>' + esc(p.target || '未知') + '</dd><dt>到期</dt><dd>' + (p.dueAt ? fmtTime(p.dueAt) : '未知') + '</dd><dt>过期</dt><dd>' + (p.expiresAt ? fmtTime(p.expiresAt) : '未知') + '</dd></dl>' +
        '</div></details>';
    }).join('') + '</div>' : emptyState('没有待回访提案', '只有存在真实未完成来源/新话题且平台能力允许时才会产生提案。');
    var affectCard = affect
      ? card('情绪与回访意愿（仅建议）', '只影响可裁量表达，不改变权限', kvRows([
        ['willingness', fmtNum(affect.willingness)],
        ['不确定', affect.uncertainty ? '是' : '否'],
        ['成员边界', affect.boundary && affect.boundary.active ? '有生效边界' : '无'],
        ['建议', asArray(affect.hints).length ? asArray(affect.hints).join('；') : '（无）'],
      ]) + '<p class="card-sub mt-8">' + esc(affect.note || '') + '</p>', '')
      : card('情绪与回访意愿（仅建议）', '只影响可裁量表达，不改变权限', '<span class="muted">暂不可用。</span>', '');
    container.innerHTML = '<div class="stat-grid">' +
      statTile('待回访提案', '<span data-initiative-pending>' + (d.pending === undefined ? '未知' : fmtNum(d.pending)) + '</span>', '有界队列') +
      statTile('可写', d.writable ? '是' : '降级/只读', '') +
      statTile('降级', d.degraded ? '是' : '否', '') +
      '</div>' +
      card('平台能力边界', platform.sourcedProactive ? '普通 QQ 账号：不依赖新消息窗口' : '只在新消息/被动回复窗口内回访', kvRows([
        ['主动推送', platform.sourcedProactive ? '支持有来源的主动跟进' : esc(platform.proactivePush || '未知')],
        ['无来源主动消息', platform.arbitraryColdPush ? '允许' : '不允许'],
        ['来源回访', platform.sourcedProactive ? '不依赖新消息窗口' : esc(platform.passiveWindowFollowup || '未知')],
      ]) + '<p class="card-sub mt-8">本页只读；不会触发发送。真实发送由运行时在平台能力与来源满足时才可能发生。</p>' + affectCard, '') +
      '<div class="mt-16">' + card('待回访提案', '每条提案都带真实来源与目标', list, '') + '</div>';
    clearRetries();
    registerRetry('initiative', render);
    setViewActions(refreshAction());
  }

  async function libraryRead(path, ctx) {
    async function read() {
      var data = await api(path, { signal: ctx.signal });
      if (!data || !Array.isArray(data.items)) throw makeApiError('资料响应不完整，请重试', 0, 'NETWORK');
      return data;
    }
    try { return await read(); }
    catch (err) {
      if (ctx.stale() || ctx.signal.aborted || [0, 502, 503, 504].indexOf(err.status) < 0) throw err;
      await new Promise(function (resolve) { setTimeout(resolve, 500); });
      if (ctx.stale() || ctx.signal.aborted) throw err;
      return read();
    }
  }

  /* ------------------------------------------------------------------ stickers */
  // 个人斗图表情库：服务端全局检索/筛选/分页 + 签名原图直链（真实 <img>，可原生拖拽到 QQ / 桌面）。
  // 签名直链只放行 /api/stickers/file/，主令牌不进 URL/DOM。
  var STICKER_VIEW_KEY = 'qq-console-sticker-view';
  var STICKER_TYPE_LABEL = { all: '全部', 'static': '静态图', anim: '动图 GIF' };
  var STICKER_REFRESH_AFTER_MS = 6 * 3600 * 1000;

  function stickerViewMode() {
    var mode = null;
    try { mode = localStorage.getItem(STICKER_VIEW_KEY); } catch (cause) { mode = null; }
    return mode === 'detail' ? 'detail' : 'compact';
  }

  function stickerAbs(rel) { return new URL(rel, location.href).href; }

  // DownloadURL 用冒号分段：文件名里的 : 以及 Windows 非法字符一律替换
  function stickerCleanName(name) {
    return String(name || 'sticker').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').slice(0, 120) || 'sticker';
  }

  function stickerById(id) {
    return asArray(state.sticker.items).find(function (it) { return it.id === id; }) || null;
  }

  function stickerQuery(extra) {
    var s = state.sticker;
    var p = new URLSearchParams();
    if (s.q) p.set('q', s.q);
    if (s.type !== 'all') p.set('type', s.type);
    if (s.tag) p.set('tag', s.tag);
    if (s.fav) p.set('fav', '1');
    if (s.recent) p.set('recent', '1');
    p.set('page', String(state.stickerPage));
    p.set('size', s.view === 'compact' ? '96' : '48');
    Object.keys(extra || {}).forEach(function (k) { p.set(k, extra[k]); });
    return 'stickers/browse?' + p.toString();
  }

  var ICON = {
    copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/></svg>',
    download: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14"/></svg>',
    star: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3.5 2.6 5.3 5.9.9-4.2 4.1 1 5.8L12 16.9l-5.3 2.7 1-5.8-4.2-4.1 5.9-.9z"/></svg>',
    zoom: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6"/><path d="m20 20-4.5-4.5M11 8v6M8 11h6"/></svg>',
  };

  function stickerQuickHtml(it) {
    var id = esc(it.id);
    return '<div class="sk-quick" role="group" aria-label="快捷操作">' +
      '<button type="button" class="sk-qbtn" data-act="sticker-copy" data-id="' + id + '" title="' + (it.anim ? '动图：查看发送方式' : '复制图片（Ctrl+V 粘贴到 QQ）') + '" aria-label="复制">' + ICON.copy + '</button>' +
      '<button type="button" class="sk-qbtn" data-act="sticker-download" data-id="' + id + '" title="下载原图" aria-label="下载">' + ICON.download + '</button>' +
      '<button type="button" class="sk-qbtn' + (it.fav ? ' is-on' : '') + '" data-act="sticker-fav" data-id="' + id + '" aria-pressed="' + (it.fav ? 'true' : 'false') + '" title="' + (it.fav ? '取消收藏' : '收藏') + '" aria-label="收藏">' + ICON.star + '</button>' +
      '<button type="button" class="sk-qbtn" data-act="sticker-open" data-id="' + id + '" title="查看大图" aria-label="查看大图">' + ICON.zoom + '</button>' +
      '</div>';
  }

  function stickerImgHtml(it, cls) {
    return '<img class="' + cls + '" data-sticker-thumb data-id="' + esc(it.id) + '" src="' + esc(stickerAbs(it.url)) + '" draggable="true" loading="lazy" decoding="async" alt="' + esc((asArray(it.tags)[0] || '表情') + ' ' + it.id) + '">';
  }

  function stickerTagsHtml(tags) {
    return tags.length ? tags.map(function (t) { return '<span class="tag-chip">' + esc(t) + '</span>'; }).join('') : '<span class="dim">无标签</span>';
  }

  function stickerCardHtml(it, mode) {
    var tags = asArray(it.tags);
    var badgeHtml = it.anim ? '<span class="sk-anim-badge">' + (it.mime === 'image/webp' ? 'WEBP' : 'GIF') + '</span>' : '';
    if (mode === 'compact') {
      return '<div class="sticker-card is-compact" data-sticker-card data-id="' + esc(it.id) + '">' +
        '<div class="sticker-thumb-frame">' + stickerImgHtml(it, 'sticker-thumb') + badgeHtml + (it.fav ? '<span class="sk-fav-dot" aria-label="已收藏"></span>' : '') + '</div>' +
        stickerQuickHtml(it) + '</div>';
    }
    return '<div class="sticker-card" data-sticker-card data-id="' + esc(it.id) + '">' +
      '<div class="sticker-thumb-frame">' + stickerImgHtml(it, 'sticker-thumb') + badgeHtml + '</div>' +
      stickerQuickHtml(it) +
      '<div class="sticker-id">' + esc(it.id) + '</div>' +
      '<div class="tag-list" data-sticker-tags-list>' + stickerTagsHtml(tags) + '</div>' +
      (it.desc ? '<div class="cell-sub">' + esc(it.desc) + '</div>' : '') +
      '<div class="dim">' + esc(fmtBytes(it.bytes)) + (it.source ? ' · ' + esc(it.source) : '') + '</div>' +
      '<div class="sticker-editor" data-sticker-editor hidden>' +
      '<label class="sr-only" for="sticker-tags-' + esc(it.id) + '">标签（逗号分隔）</label>' +
      '<input id="sticker-tags-' + esc(it.id) + '" data-sticker-tags-input type="text" value="' + esc(tags.join(', ')) + '" placeholder="标签，逗号分隔">' +
      '<button type="button" class="btn btn-small" data-act="sticker-tags-save" data-id="' + esc(it.id) + '">保存标签</button>' +
      '</div>' +
      '<button type="button" class="btn btn-ghost btn-small" data-act="sticker-tags" data-id="' + esc(it.id) + '">编辑标签</button>' +
      '</div>';
  }

  function stickerPagerHtml(d) {
    var page = state.stickerPage;
    var pages = Math.max(1, Number(d.pages) || 1);
    return '<div class="toolbar sk-pager"><span>第 ' + (page + 1) + ' / ' + pages + ' 页 · 共 ' + fmtNum(d.total) + ' 张' +
      (d.fuzzyCount ? '（含 ' + fmtNum(d.fuzzyCount) + ' 张模糊匹配）' : '') + '</span><div class="toolbar-actions">' +
      '<button type="button" class="btn btn-small" data-act="sticker-page" data-page="' + (page - 1) + '"' + (page === 0 ? ' disabled' : '') + '>上一页</button>' +
      '<button type="button" class="btn btn-small" data-act="sticker-page" data-page="' + (page + 1) + '"' + (page + 1 >= pages ? ' disabled' : '') + '>下一页</button></div></div>';
  }

  function stickerFiltersHtml(d) {
    var s = state.sticker;
    var counts = d.counts || {};
    var seg = ['all', 'static', 'anim'].map(function (t) {
      var n = t === 'all' ? counts.all : counts[t];
      return '<button type="button" class="seg-btn" data-act="sticker-type" data-type="' + t + '" aria-pressed="' + (s.type === t ? 'true' : 'false') + '">' +
        STICKER_TYPE_LABEL[t] + (n !== undefined ? ' <span class="sk-count">' + fmtNum(n) + '</span>' : '') + '</button>';
    }).join('');
    var tagOptions = '<option value="">全部标签</option>' + asArray(d.tags).map(function (t) {
      return '<option value="' + esc(t.tag) + '"' + (s.tag === t.tag ? ' selected' : '') + '>' + esc(t.tag) + '（' + fmtNum(t.count) + '）</option>';
    }).join('') + (s.tag && !asArray(d.tags).some(function (t) { return t.tag === s.tag; }) ? '<option value="' + esc(s.tag) + '" selected>' + esc(s.tag) + '</option>' : '');
    return '<div class="segmented" role="group" aria-label="类型">' + seg + '</div>' +
      '<label class="sr-only" for="sk-tag">按标签筛选</label><select id="sk-tag" class="sk-tag-select">' + tagOptions + '</select>' +
      '<button type="button" class="btn btn-small sk-toggle" data-act="sticker-only" data-only="fav" aria-pressed="' + (s.fav ? 'true' : 'false') + '">★ 收藏 <span class="sk-count">' + fmtNum(counts.fav || 0) + '</span></button>' +
      '<button type="button" class="btn btn-small sk-toggle" data-act="sticker-only" data-only="recent" aria-pressed="' + (s.recent ? 'true' : 'false') + '">最近使用 <span class="sk-count">' + fmtNum(counts.recent || 0) + '</span></button>' +
      '<div class="segmented sk-view-switch" role="group" aria-label="视图">' +
      '<button type="button" class="seg-btn" data-act="sticker-view" data-mode="compact" aria-pressed="' + (s.view === 'compact' ? 'true' : 'false') + '">斗图</button>' +
      '<button type="button" class="seg-btn" data-act="sticker-view" data-mode="detail" aria-pressed="' + (s.view === 'detail' ? 'true' : 'false') + '">管理</button></div>';
  }

  function stickerGalleryHtml(d) {
    var items = asArray(d.items);
    var s = state.sticker;
    var filtered = s.q || s.tag || s.fav || s.recent || s.type !== 'all';
    var empty = filtered
      ? emptyState(s.recent ? '还没有最近使用' : (s.fav ? '还没有收藏' : '没有匹配的表情'), s.recent ? '复制、下载或拖拽过的表情会出现在这里。' : (s.fav ? '点卡片上的 ☆ 收藏常用表情。' : '换个关键词，或清空筛选（Esc）。'))
      : emptyState('表情库为空', '把 png/jpg/gif 放进 dsh-qq-bridge/stickers/，或在 manifest.json 里写标签。');
    return stickerPagerHtml(d) +
      '<div class="mt-12">' + (items.length ? '<div class="sticker-grid' + (s.view === 'compact' ? ' is-compact' : '') + '" data-sticker-grid>' +
        items.map(function (it) { return stickerCardHtml(it, s.view); }).join('') + '</div>' : empty) + '</div>' +
      (items.length && Number(d.pages) > 1 ? '<div class="mt-12">' + stickerPagerHtml(d) + '</div>' : '');
  }

  function stickerSecureHint() {
    if (window.isSecureContext && navigator.clipboard && navigator.clipboard.write) return '';
    return '<div class="sk-insecure" role="note">当前不是 HTTPS 安全环境，浏览器禁止写入剪贴板：复制按钮会改为提示。请改用 tailscale serve 的 HTTPS 地址打开；现在也可以直接把图片拖进 QQ、右键复制图片或点下载。</div>';
  }

  async function loadStickerGallery(opts) {
    var options = opts || {};
    var box = q('#sk-gallery');
    if (!box) return null;
    var seq = ++state.sticker.seq;
    if (!options.quiet) box.setAttribute('aria-busy', 'true');
    try {
      var d = await api(stickerQuery());
      if (seq !== state.sticker.seq || !q('#sk-gallery')) return null;
      state.stickerPage = Number(d.page) || 0;
      state.sticker.items = asArray(d.items);
      state.sticker.pages = Number(d.pages) || 1;
      state.sticker.loadedAt = Date.now();
      setHtml('#sk-filters', stickerFiltersHtml(d));
      box.innerHTML = stickerGalleryHtml(d);
      if (options.scrollTop) { var bar = q('#sk-bar'); if (bar) bar.scrollIntoView({ block: 'start' }); }
      if (q('#sk-lightbox') && q('#sk-lightbox').open && options.reopen !== undefined) stickerLightboxShow(options.reopen);
      return d;
    } catch (err) {
      if (seq !== state.sticker.seq || !q('#sk-gallery')) return null;
      if (err && err.status === 401) throw err;
      box.innerHTML = errorState('sticker-gallery', String(err && err.message ? err.message : err));
      registerRetry('sticker-gallery', function () { return loadStickerGallery(); });
      return null;
    } finally {
      if (seq === state.sticker.seq && box.isConnected) box.removeAttribute('aria-busy');
    }
  }

  async function viewStickers(container, ctx) {
    state.sticker.view = stickerViewMode();
    var results = await Promise.allSettled([libraryRead(stickerQuery(), ctx), api('sessions', { signal: ctx.signal })]);
    if (ctx.stale()) return;
    if (results[0].status === 'rejected') {
      if (results[0].reason && results[0].reason.status === 401) throw results[0].reason;
      container.innerHTML = errorState('stickers', String(results[0].reason && results[0].reason.message ? results[0].reason.message : results[0].reason));
      registerRetry('stickers', render);
      return;
    }
    var d = results[0].value || {};
    var stats = d.stats || {};
    state.stickerPage = Number(d.page) || 0;
    state.sticker.items = asArray(d.items);
    state.sticker.pages = Number(d.pages) || 1;
    state.sticker.loadedAt = Date.now();
    var sessions = results[1].status === 'fulfilled' ? asArray(results[1].value.sessions) : [];
    var keyOptions = sessions.map(function (s) { return '<option value="' + esc(s.key) + '">' + esc(s.key) + '</option>'; }).join('');
    container.innerHTML = card('表情库', '个人斗图库：拖拽原图到 QQ、静图一键复制、动图下载；原图经只读签名直链加载（不在 DOM/URL 中暴露控制台令牌）',
      '<div class="stat-grid">' +
      statTile('启用', stats.enabled ? '是' : '否（config.stickers.enabled）', '') +
      statTile('数量', fmtNum(stats.count), '') +
      statTile('自动收集', stats.autoCollect ? '开' : '关', '自动条目 ' + fmtNum(stats.autoCount || 0)) +
      statTile('目录', '<span class="mono break">' + esc(stats.dir || '未知') + '</span>', '') +
      '</div>' +
      '<div class="sk-bar mt-12" id="sk-bar">' +
      '<div class="sk-search"><label class="sr-only" for="sk-q">搜索表情</label>' +
      '<input id="sk-q" type="search" autocomplete="off" placeholder="搜索文件名 / 标签 / 描述…（按 / 聚焦，Esc 清空）" value="' + esc(state.sticker.q) + '"></div>' +
      '<div class="sk-filters" id="sk-filters">' + stickerFiltersHtml(d) + '</div>' +
      stickerSecureHint() +
      '</div>' +
      '<div id="sk-gallery" class="sk-gallery">' + stickerGalleryHtml(d) + '</div>') +
      '<div class="mt-16">' + card('向量检索测试', '按自然语言/情绪查找候选表情',
        '<div class="toolbar"><div class="field"><label for="sk-query">检索词</label><input id="sk-query" type="text" placeholder="如：开心 / 无语 / 安慰"></div>' +
        '<div class="toolbar-actions"><button type="button" class="btn" data-act="sticker-search">检索</button></div></div>' +
        '<div id="sk-results" class="mt-12"></div>') + '</div>' +
      '<div class="mt-16">' + card('手动发送', '会真实发送到所选 QQ 会话（浏览器验收只用假通道验证载荷）',
        '<div class="toolbar"><div class="field"><label for="sk-key">目标会话</label><select id="sk-key">' + (keyOptions || '<option value="">（还没有会话）</option>') + '</select></div>' +
        '<div class="field"><label for="sk-id">表情 id</label><input id="sk-id" type="text" placeholder="sticker-01"></div>' +
        '<div class="toolbar-actions"><button type="button" class="btn btn-primary" data-act="sticker-send">发送表情</button></div></div>' +
        '<p class="card-sub mt-8">发送前会二次确认目标会话与表情 id；有冷却与概率限制，失败会如实报错。</p>') + '</div>' +
      stickerLightboxShell();
    clearRetries();
    registerRetry('stickers', render);
    setViewActions(refreshAction());
    return function () {
      clearTimeout(state.sticker.searchTimer);
      var lb = q('#sk-lightbox');
      if (lb && lb.open) lb.close();
    };
  }

  /* ---- 剪贴板 / 下载 / 拖拽 ---- */
  function clipboardReady() {
    return Boolean(window.isSecureContext && navigator.clipboard && navigator.clipboard.write && window.ClipboardItem);
  }

  function insecureToast() {
    toast('当前不是 HTTPS 安全环境，浏览器禁止写剪贴板。请用 tailscale serve 的 HTTPS 地址打开；现在可直接拖拽图片到 QQ、右键复制图片或点下载。', 'warn');
  }

  // 不依赖页面上的 <img> 是否已懒加载完成：直接 fetch 签名直链再转 PNG；403（签名过期）时刷新一次签名重试。
  async function stickerFetchBlob(it) {
    var res = await fetch(stickerAbs(it.url), { cache: 'force-cache', credentials: 'same-origin' });
    if (res.status === 403) {
      await loadStickerGallery({ quiet: true });
      var fresh = stickerById(it.id) || it;
      res = await fetch(stickerAbs(fresh.url), { cache: 'no-store', credentials: 'same-origin' });
    }
    if (!res.ok) throw makeApiError('读取原图失败（HTTP ' + res.status + '）', res.status, 'STICKER_FETCH');
    return res.blob();
  }

  async function stickerPngBlob(it) {
    var blob = await stickerFetchBlob(it);
    if (blob.type === 'image/png') return blob;
    var bitmap = null;
    var width = 0;
    var height = 0;
    var source = null;
    if (window.createImageBitmap) {
      bitmap = await createImageBitmap(blob);
      source = bitmap; width = bitmap.width; height = bitmap.height;
    } else {
      var objectUrl = URL.createObjectURL(blob);
      try {
        var img = new Image();
        img.src = objectUrl;
        await img.decode();
        source = img; width = img.naturalWidth; height = img.naturalHeight;
      } finally { setTimeout(function () { URL.revokeObjectURL(objectUrl); }, 0); }
    }
    if (!width || !height) throw makeApiError('图片尺寸为 0，无法复制', 0, 'STICKER_DECODE');
    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(source, 0, 0);
    if (bitmap && bitmap.close) bitmap.close();
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (out) { if (out && out.size) resolve(out); else reject(makeApiError('转换 PNG 失败', 0, 'STICKER_ENCODE')); }, 'image/png');
    });
  }

  function stickerMarkUsed(id, via) {
    api('stickers/prefs', { method: 'POST', body: { op: 'use', id: id, via: via } }).then(function (r) {
      state.sticker.recentIds = asArray(r && r.recent).map(function (x) { return x.id; });
    }).catch(function () { /* 记录最近使用失败不影响发送 */ });
  }

  async function stickerCopy(it) {
    if (!it) return;
    if (it.anim) {
      // 浏览器剪贴板写不了动图：绝不转成静态 PNG；只尽力写一份 HTML 引用原图，再明确提示用拖拽/下载
      if (clipboardReady()) {
        try {
          var html = '<img src="' + esc(stickerAbs(it.url)) + '" alt="' + esc(it.name || it.id) + '">';
          await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }) })]);
        } catch (cause) { /* 只是兼容尝试 */ }
      }
      toast('动图不支持剪贴板直贴（会变成静态图）。请直接把图片拖进 QQ，或点下载图标后从浏览器下载气泡拖进 QQ。', 'warn');
      return;
    }
    if (!clipboardReady()) { insecureToast(); return; }
    try {
      // 把 Promise 交给 ClipboardItem：fetch/转码期间仍保留本次点击的用户激活
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': stickerPngBlob(it) })]);
    } catch (err) {
      toast('复制失败：' + String(err && err.message ? err.message : err) + '。可改用拖拽或下载。', 'error');
      return;
    }
    stickerMarkUsed(it.id, 'copy');
    toast('已复制 ' + (it.name || it.id) + '，切到 QQ 按 Ctrl+V 发送', 'ok');
  }

  function stickerDownload(it) {
    if (!it) return;
    var a = document.createElement('a');
    a.href = stickerAbs(it.downloadUrl);
    a.download = stickerCleanName(it.name);
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    stickerMarkUsed(it.id, 'download');
    toast('已开始下载 ' + stickerCleanName(it.name) + (it.anim ? '：可从浏览器右上角下载气泡直接拖进 QQ（保留动效）' : ''), 'ok');
  }

  function onStickerDragStart(ev) {
    var img = ev.target && ev.target.closest ? ev.target.closest('img[data-sticker-thumb]') : null;
    if (!img || !ev.dataTransfer) return;
    var it = stickerById(img.dataset.id);
    if (!it) return;
    var abs = stickerAbs(it.url);
    var dt = ev.dataTransfer;
    // 不写 text/plain（NTQQ 会当成粘贴网址）；保留浏览器原生的图片文件内容，只覆盖字符串类数据
    try { dt.clearData('text/plain'); dt.clearData('Text'); } catch (cause) { /* ignore */ }
    try {
      dt.setData('DownloadURL', it.mime + ':' + stickerCleanName(it.name) + ':' + stickerAbs(it.downloadUrl));
      dt.setData('text/uri-list', abs);
      dt.setData('text/html', '<img src="' + esc(abs) + '" alt="' + esc(stickerCleanName(it.name)) + '">');
    } catch (cause) { /* 某些浏览器不允许自定义类型 */ }
    dt.effectAllowed = 'copy';
    stickerMarkUsed(it.id, 'drag');
  }

  // 懒加载图片出错（多半是长驻页面签名过期）：最多每分钟自动刷新一次签名
  function onStickerImgError(ev) {
    var img = ev.target;
    if (!img || img.tagName !== 'IMG' || !img.hasAttribute('data-sticker-thumb')) return;
    var now = Date.now();
    if (now - (state.sticker.lastHealAt || 0) < 60000) return;
    state.sticker.lastHealAt = now;
    loadStickerGallery({ quiet: true });
  }

  function onStickerVisibility() {
    if (document.visibilityState !== 'visible' || !q('#sk-gallery')) return;
    if (Date.now() - (state.sticker.loadedAt || 0) > STICKER_REFRESH_AFTER_MS) loadStickerGallery({ quiet: true, reopen: state.sticker.lbIndex });
  }

  /* ---- 大图预览 ---- */
  function stickerLightboxShell() {
    return '<dialog id="sk-lightbox" class="sk-lightbox" aria-label="表情大图预览"><div class="sk-lb-body" data-lb-body></div></dialog>';
  }

  function stickerLightboxShow(index) {
    var dialog = q('#sk-lightbox');
    var items = asArray(state.sticker.items);
    if (!dialog || !items.length) return;
    index = clamp(index, 0, items.length - 1);
    state.sticker.lbIndex = index;
    var it = items[index];
    var tags = asArray(it.tags);
    var globalIndex = state.stickerPage * (state.sticker.view === 'compact' ? 96 : 48) + index;
    var hasPrev = index > 0 || state.stickerPage > 0;
    var hasNext = index < items.length - 1 || state.stickerPage + 1 < state.sticker.pages;
    q('[data-lb-body]', dialog).innerHTML =
      '<div class="sk-lb-head"><div class="sk-lb-title"><b>' + esc(it.name || it.id) + '</b>' + (it.anim ? ' <span class="sk-anim-badge is-inline">动图</span>' : '') +
      '<span class="dim"> · ' + esc(fmtBytes(it.bytes)) + ' · 第 ' + fmtNum(globalIndex + 1) + ' 张</span></div>' +
      '<button type="button" class="btn btn-ghost btn-small" data-act="sticker-lb-close" aria-label="关闭">关闭 Esc</button></div>' +
      '<div class="sk-lb-stage">' +
      '<button type="button" class="sk-lb-nav is-prev" data-act="sticker-lb-step" data-step="-1" aria-label="上一张"' + (hasPrev ? '' : ' disabled') + '>‹</button>' +
      '<img class="sk-lb-img" data-sticker-thumb data-id="' + esc(it.id) + '" src="' + esc(stickerAbs(it.url)) + '" draggable="true" alt="' + esc(it.id) + '">' +
      '<button type="button" class="sk-lb-nav is-next" data-act="sticker-lb-step" data-step="1" aria-label="下一张"' + (hasNext ? '' : ' disabled') + '>›</button>' +
      '</div>' +
      '<div class="sk-lb-actions">' +
      '<button type="button" class="btn btn-primary btn-small" data-act="sticker-copy" data-id="' + esc(it.id) + '">' + (it.anim ? '怎么发动图' : '复制') + '</button>' +
      '<button type="button" class="btn btn-small" data-act="sticker-download" data-id="' + esc(it.id) + '">下载原图</button>' +
      '<button type="button" class="btn btn-small" data-act="sticker-fav" data-id="' + esc(it.id) + '" aria-pressed="' + (it.fav ? 'true' : 'false') + '">' + (it.fav ? '★ 已收藏' : '☆ 收藏') + '</button>' +
      '<span class="dim sk-lb-tip">也可以直接把大图拖进 QQ 聊天框</span></div>' +
      '<div class="sk-lb-meta"><div class="tag-list">' + stickerTagsHtml(tags) + '</div>' +
      (it.desc ? '<div class="cell-sub">' + esc(it.desc) + '</div>' : '') +
      '<div class="sk-lb-edit"><label class="sr-only" for="sk-lb-tags">标签（逗号分隔）</label>' +
      '<input id="sk-lb-tags" type="text" value="' + esc(tags.join(', ')) + '" placeholder="标签，逗号分隔">' +
      '<button type="button" class="btn btn-small" data-act="sticker-lb-tags" data-id="' + esc(it.id) + '">保存标签</button></div>' +
      '<div class="sk-lb-status dim" data-lb-status role="status" aria-live="polite"></div></div>';
    if (!dialog.open) dialog.showModal();
  }

  async function stickerLightboxStep(step) {
    var items = asArray(state.sticker.items);
    var next = (state.sticker.lbIndex || 0) + step;
    if (next >= 0 && next < items.length) { stickerLightboxShow(next); return; }
    var page = state.stickerPage + (step > 0 ? 1 : -1);
    if (page < 0 || page >= state.sticker.pages) return;
    state.stickerPage = page;
    var d = await loadStickerGallery();
    if (d && asArray(d.items).length) stickerLightboxShow(step > 0 ? 0 : asArray(d.items).length - 1);
  }

  /* ------------------------------------------------------------------ knowledge */
  function kbRowsHtml(items) {
    if (!items.length) return '<tr><td colspan="5">' + emptyState('知识库还没有词条', '可以在上方手动新增，或让机器人在群里/上网学到后自动加入。') + '</td></tr>';
    return items.map(function (it) {
      return '<tr data-kb-row data-id="' + esc(it.id) + '">' +
        '<td><b>' + esc(it.term) + '</b><div class="cell-sub">' + esc(asArray(it.aliases).join(' / ') || '无别名') + '</div></td>' +
        '<td class="break">' + esc(it.definition) + '</td>' +
        '<td>' + esc(it.category || '—') + '<div class="cell-sub">' + (asArray(it.tags).length ? asArray(it.tags).map(function (t) { return '<span class="tag-chip">' + esc(t) + '</span>'; }).join(' ') : '无标签') + '</div></td>' +
        '<td>' + badge(it.certainty === 'verified' ? '已核实' : '未核实', it.certainty === 'verified' ? 'ok' : 'warn') +
        '<div class="cell-sub">' + esc(dig(it, 'source.type') || '未知来源') + (it.status && it.status !== 'active' ? ' · ' + esc(it.status) : '') + '</div></td>' +
        '<td class="row-actions"><button type="button" class="btn btn-danger btn-small" data-act="kb-del" data-id="' + esc(it.id) + '">删除</button></td></tr>';
    }).join('');
  }

  async function viewKb(container, ctx) {
    var d = await libraryRead('kb?limit=200', ctx);
    if (ctx.stale()) return;
    var stats = d.stats || {};
    var items = asArray(d.items);
    container.innerHTML = card('业务知识库（RAG）', '状态与来源如实展示；内容按文本转义渲染',
      '<div class="stat-grid">' +
      statTile('状态', stats.enabled ? '启用' : '未启用（config.knowledge.enabled）', '') +
      statTile('词条数', fmtNum(stats.count), '') +
      statTile('持久化', stats.writable ? '可写' : '只读/降级', '') +
      '</div>' +
      '<dl class="kv-list compact mt-12"><dt>来源分布</dt><dd class="mono break">' + esc(JSON.stringify(stats.sources || {})) + '</dd>' +
      '<dt>文件</dt><dd class="mono break">' + esc(stats.file || '未知') + '</dd></dl>') +
      '<div class="mt-16">' + card('检索', '既有 GET /api/kb/search',
        '<div class="toolbar"><div class="field"><label for="kb-q">检索词</label><input id="kb-q" type="text" placeholder="如：窝窝屎 / 爱弥斯 / 深塔"></div>' +
        '<div class="toolbar-actions"><button type="button" class="btn" data-act="kb-search">检索</button></div></div>' +
        '<div id="kb-results" class="mt-12"></div>') + '</div>' +
      '<div class="mt-16">' + card('新增词条', '按 term/aliases 去重合并；模型来源不会自动升级为已核实事实',
        '<div class="form-grid">' +
        '<div class="field"><label for="kb-term">词条名</label><input id="kb-term" type="text" placeholder="窝窝屎"></div>' +
        '<div class="field"><label for="kb-cat">分类</label><input id="kb-cat" type="text" placeholder="群黑话 / 游戏 / 动漫"></div>' +
        '<div class="field"><label for="kb-alias">别名（空格/逗号分隔）</label><input id="kb-alias" type="text" placeholder="yyds 永远的神"></div>' +
        '<div class="field"><label for="kb-tags">标签（空格/逗号分隔）</label><input id="kb-tags" type="text" placeholder="战舰世界,俗称"></div>' +
        '<div class="field span-all"><label for="kb-def">解释</label><textarea id="kb-def" style="min-height:80px" placeholder="一句话解释这个词是什么、怎么用"></textarea></div>' +
        '</div>' +
        '<div class="form-actions"><button type="button" class="btn btn-primary" data-act="kb-add">保存词条</button></div>') + '</div>' +
      '<div class="mt-16">' + card('全部词条', '最多展示 200 条（服务端上限）', '<div class="table-wrap"><table class="data-table"><thead><tr><th>词条</th><th>解释</th><th>分类/标签</th><th>来源/状态</th><th class="row-actions">操作</th></tr></thead><tbody data-kb-tbody>' + kbRowsHtml(items) + '</tbody></table></div>') + '</div>';
    clearRetries();
    registerRetry('kb', render);
    setViewActions(refreshAction());
  }

  /* ------------------------------------------------------------------ approvals */
  async function viewApprovals(container, ctx) {
    var d = await api('approvals');
    if (ctx.stale()) return;
    var stats = d.agentApi || {};
    container.innerHTML = '<div class="grid auto">' +
      card('审批策略', '工具守卫为前置拒绝模型', kvRows([
        ['策略', d.policy || '未知'],
        ['被拒绝工具数', fmtNum(d.deniedToolCount)],
        ['说明', d.note || '未知'],
      ]), badge('只读', 'neutral')) +
      card('工具调用统计', '来自既有 agent API 计数', kvRows([
        ['调用', fmtNum(stats.calls)],
        ['拒绝', fmtNum(stats.rejected)],
        ['发送', fmtNum(stats.sent)],
        ['已送达', fmtNum(stats.delivered)],
      ]), '') +
      '</div>' +
      '<div class="mt-16">' + card('允许的工具', '只读清单', '<ul class="mono" data-allowed-tools style="margin:0;padding-left:20px">' + asArray(d.allowedTools).map(function (t) { return '<li>' + esc(t) + '</li>'; }).join('') + '</ul>', '') + '</div>' +
      '<div class="mt-16">' + card('被守卫拒绝的工具（前 20）', '高危工具在模型调用前被拒，不进入人工审批队列', asArray(d.deniedToolSample).length ? '<div class="tag-list">' + asArray(d.deniedToolSample).map(function (t) { return '<span class="tag-chip mono">' + esc(t) + '</span>'; }).join('') + '</div>' : emptyState('拒绝清单为空', '当前策略下没有配置被拒绝的工具名。'), '') + '</div>';
    clearRetries();
    registerRetry('approvals', render);
    setViewActions(refreshAction());
  }

  /* ------------------------------------------------------------------ system */
  async function viewSystem(container, ctx) {
    var d = await api('system');
    if (ctx.stale()) return;
    var ports = d.ports || {};
    var files = d.stateFiles || {};
    var queues = d.queues || {};
    var limits = d.limits || {};
    var problems = asArray(d.recentProblems);
    container.innerHTML = '<div class="grid auto">' +
      card('进程', '只读系统信息', kvRows([
        ['版本', '<span data-system-version>' + esc(d.bridgeVersion || '未知') + '</span>', true],
        ['Node', String(d.node || '未知')],
        ['PID', String(d.pid === undefined ? '未知' : d.pid)],
        ['平台', String(d.platform || '未知')],
        ['主机', String(d.hostname || '未知')],
        ['运行时长', fmtDur(d.uptimeMs)],
        ['内存 RSS', fmtNum(d.memoryMB) + ' MB'],
      ]), '') +
      card('端口 / 地址', '既有配置端口', kvRows(Object.keys(ports).length ? Object.keys(ports).map(function (k) { return [k, ports[k], false]; }) : [['(无)', '未知']]), '') +
      card('队列与限额', '运行时上限', kvRows([
        ['会话', fmtNum(queues.sessions)],
        ['DSH 待补投', queues.dshPending === null || queues.dshPending === undefined ? '(无)' : fmtNum(queues.dshPending)],
        ['每分钟调用', fmtNum(limits.perMinuteCalls)],
        ['去重窗口(ms)', fmtNum(limits.dedupeWindowMs)],
        ['队列上限', fmtNum(limits.queueMax)],
        ['每轮最多条数', fmtNum(limits.maxReplyMessages)],
        ['单轮超时(ms)', fmtNum(limits.turnTimeoutMs)],
      ]), '') +
      '</div>' +
      '<div class="mt-16">' + card('状态文件（字节）', '本地状态文件大小', '<dl class="kv-list">' + Object.keys(files).map(function (k) { return '<dt>' + esc(k) + '</dt><dd>' + esc(fmtBytes(files[k])) + '</dd>'; }).join('') + '</dl>', '') + '</div>' +
      '<div class="mt-16">' + card('最近异常事件', '来自审计尾部（只读，最近 20 条）', problems.length ? '<div class="record-list">' + problems.map(function (e) {
        return '<div class="memory-item" data-recent-problem><div class="memory-item-head"><span class="mono dim">' + esc(String(e.ts || '').slice(11, 19)) + '</span><b>' + esc(e.event) + '</b></div>' +
          (e.data ? '<pre class="code-block">' + esc(JSON.stringify(e.data)) + '</pre>' : '') + '</div>';
      }).join('') + '</div>' : emptyState('最近没有异常事件', ''), '') + '</div>' +
      '<div class="mt-16">' + card('边界说明', '不提供任意执行/服务管理', '<p class="muted">本页只读展示进程、端口、状态文件、限额与异常；不提供任意命令执行、服务重启或权限修改入口。</p>', '') + '</div>';
    clearRetries();
    registerRetry('system', render);
    setViewActions(refreshAction());
  }

  /* ------------------------------------------------------------------ usage */
  async function viewUsage(container, ctx) {
    var d = await api('usage');
    if (ctx.stale()) return;
    var total = d.total || {};
    var totalTokens = dig(total, 'tokens.total');
    var rows = asArray(d.rows);
    var tableRows = rows.length ? rows.map(function (r) {
      var tokens = r.tokens || {};
      return '<tr data-usage-row data-key="' + esc(r.key) + '">' +
        '<td><b class="mono">' + esc(r.key) + '</b><div class="cell-sub">' + esc(r.title || '') + '</div></td>' +
        '<td class="num">' + fmtTokens(tokens.total) + '</td>' +
        '<td><div class="cell-sub">命中 ' + fmtTokens(tokens.cacheHit) + ' · 未命中 ' + fmtTokens(tokens.cacheMiss) + ' · 输出 ' + fmtTokens(tokens.output) + '</div></td>' +
        '<td class="num">' + fmtMoney(r.cost) + '<div class="cell-sub">' + esc(r.costTier || '') + (r.model ? ' · ' + esc(r.model) : '') + '</div></td></tr>';
    }).join('') : '<tr><td colspan="4">' + emptyState('还没有用量', '产生对话后这里会出现累计计费统计。') + '</td></tr>';
    container.innerHTML = card('令牌与花费', '累计计费口径：与上下文窗口占用分开统计',
      '<div class="stat-grid">' +
      statTile('累计 tokens', '<span data-usage-total>' + fmtTokens(totalTokens) + '</span>', 'DSH 会话投影累计') +
      statTile('累计估算花费', fmtMoney(total.cost), '按价目表估算') +
      statTile('价目表', esc(dig(d, 'priceTable.version') || '未知'), d.estimated ? '部分为估算' : '精确') +
      '</div>' +
      '<p class="card-sub mt-12" data-billing-note>累计计费口径：这里统计 DSH 会话投影累计 token 与估算费用，不是当前上下文窗口占用。窗口用量请到「上下文额度」页按会话查看。</p>') +
      '<div class="mt-16">' + card('分会话累计', '命中 / 未命中 / 输出分桶与估算费用',
        '<div class="table-wrap"><table class="data-table"><thead><tr><th>会话</th><th class="num">累计 tokens</th><th>分桶明细</th><th class="num">估算花费</th></tr></thead><tbody>' + tableRows + '</tbody></table>' +
        '<div class="table-note">' + esc(d.note || '金额按当前时段单价估算；token 数取 DSH 会话投影累计。') + '</div></div>') + '</div>';
    clearRetries();
    registerRetry('usage', render);
    setViewActions(refreshAction());
  }

  /* ------------------------------------------------------------------ turns */
  function turnsRecordHtml(t) {
    var tools = asArray(t.tools);
    var thinking = String(t.thinking || '');
    var actionLabel = ACTION_LABEL[t.action] || t.action || '未知';
    return '<details class="record" data-turn data-key="' + esc(t.key) + '" data-action="' + esc(t.action || '') + '">' +
      '<summary><span class="mono dim">' + fmtTime(t.ts) + '</span>' +
      '<span class="record-title mono">' + esc(t.key) + '</span>' +
      badge(actionLabel, t.action === 'silent' ? 'neutral' : 'ok') +
      '<span class="dim">思考 ' + thinking.length + ' 字 · 工具 ' + tools.length + ' · tokens ' + fmtTokens(dig(t, 'usage.total')) + ' · ' + fmtMoney(t.cost) + ' · ' + fmtNum(t.durationMs) + 'ms</span>' +
      (t.images ? badge('图 ' + t.images, 'info') : '') +
      '</summary>' +
      '<div class="record-body">' +
      '<div><div class="record-field-label">prompt</div><pre class="code-block">' + esc(t.prompt || '') + '</pre></div>' +
      '<div><div class="record-field-label">思维链（仅控制台展示，不会发到群里）</div><pre class="code-block">' + esc(thinking || '(本轮没有思维链输出)') + '</pre></div>' +
      (tools.length ? '<div><div class="record-field-label">工具调用</div><pre class="code-block">' + esc(tools.map(function (x) { return x.name + ': ' + x.args; }).join('\n')) + '</pre></div>' : '') +
      '<div><div class="record-field-label">最终回复（发群前）</div><pre class="code-block">' + esc(t.reply || '') + '</pre></div>' +
      '<div class="dim">' + esc(t.model || '') + ' · ' + esc(t.costTier || '') + ' · action=' + esc(t.action || '') + ' · duration=' + esc(String(t.durationMs || 0)) + 'ms</div>' +
      '</div></details>';
  }

  function turnsFilteredRecords() {
    var keyFilter = String((q('#turns-filter') || {}).value || '').trim().toLowerCase();
    var actionFilter = String((q('#turns-action-filter') || {}).value || '');
    return state.turnsRecords.filter(function (t) {
      if (actionFilter && String(t.action || '') !== actionFilter) return false;
      if (keyFilter) {
        var hay = [t.key, t.action, t.model, t.prompt, t.reply].join('\n').toLowerCase();
        if (!hay.includes(keyFilter)) return false;
      }
      return true;
    });
  }

  function renderTurnsList() {
    var list = q('#turns-list');
    if (!list) return;
    var records = turnsFilteredRecords();
    list.innerHTML = records.length ? records.map(turnsRecordHtml).join('') : emptyState('没有匹配的回合记录', '调整筛选条件，或等群里产生一轮对话后再看。');
    var countEl = q('#turns-filter-count');
    if (countEl) countEl.textContent = '显示 ' + records.length + ' / ' + state.turnsRecords.length + ' 轮';
  }

  async function viewTurns(container, ctx) {
    var d = await api('turns?limit=100');
    if (ctx.stale()) return;
    state.turnsRecords = asArray(d.turns);
    state.turnsStats = d.stats || {};
    var stats = d.stats || {};
    var actions = [];
    state.turnsRecords.forEach(function (t) { if (t.action && actions.indexOf(t.action) < 0) actions.push(t.action); });
    var actionOptions = '<option value="">全部动作</option>' + actions.map(function (a) {
      return '<option value="' + esc(a) + '">' + esc(ACTION_LABEL[a] || a) + '</option>';
    }).join('');
    container.innerHTML = '<div class="stat-grid">' +
      statTile('记录轮数', fmtNum(stats.count), '最多保留最近 200 轮') +
      statTile('累计 tokens', fmtTokens(stats.totalTokens), '思考日志口径') +
      statTile('累计花费', fmtMoney(stats.totalCost), '估算') +
      statTile('记录可写', stats.writable ? '是' : '降级/只读', '') +
      '</div>' +
      '<div class="mt-16">' + card('每轮思考记录', '思维链仅在本控制台展示，不会发到群里；长文本按需展开',
        '<div class="toolbar"><div class="field"><label for="turns-filter">按会话/内容筛选</label><input id="turns-filter" type="search" placeholder="如 group:20001 或关键词"></div>' +
        '<div class="field"><label for="turns-action-filter">按动作筛选</label><select id="turns-action-filter">' + actionOptions + '</select></div>' +
        '<div class="toolbar-actions"><span class="dim" id="turns-filter-count">显示 ' + state.turnsRecords.length + ' / ' + state.turnsRecords.length + ' 轮</span></div></div>' +
        '<div class="record-list mt-12" id="turns-list">' + (state.turnsRecords.length ? state.turnsRecords.map(turnsRecordHtml).join('') : emptyState('还没有思考记录', '群里产生一轮对话后出现；思维链取决于模型是否输出 reasoning。')) + '</div>') + '</div>';
    clearRetries();
    registerRetry('turns', render);
    setViewActions(refreshAction());
  }

  /* ------------------------------------------------------------------ audit */
  function auditEventHtml(e) {
    var dataText = JSON.stringify(e.data === undefined ? {} : e.data);
    return '<div class="audit-item" data-audit-event data-expandable="1" role="button" tabindex="0" aria-expanded="false">' +
      '<div class="audit-head"><span class="audit-time">' + esc(fmtTime(e.ts)) + '</span><span class="audit-event">' + esc(e.event || '未知事件') + '</span>' +
      '<span class="dim break">' + esc(dataText.length > 120 ? dataText.slice(0, 120) + '…' : dataText) + '</span></div>' +
      '<pre class="audit-data" hidden>' + esc(typeof dataText === 'string' ? dataText : '') + '</pre></div>';
  }

  function auditFilteredRecords() {
    var filter = String((q('#audit-filter') || {}).value || '').trim().toLowerCase();
    if (!filter) return state.auditRecords;
    return state.auditRecords.filter(function (e) {
      var hay = [e.ts, e.event, JSON.stringify(e.data === undefined ? {} : e.data)].join('\n').toLowerCase();
      return hay.includes(filter);
    });
  }

  function renderAuditList() {
    var list = q('#audit-list');
    if (!list) return;
    var records = auditFilteredRecords();
    list.innerHTML = records.length ? records.map(auditEventHtml).join('') : emptyState('没有匹配的审计事件', '调整筛选条件，或等新的运维事件产生。');
    var countEl = q('#audit-filter-count');
    if (countEl) countEl.textContent = '显示 ' + records.length + ' / ' + state.auditRecords.length + ' 条';
  }

  async function viewAudit(container, ctx) {
    var limit = num(state.auditLimit) || 100;
    var d = await api('audit?limit=' + encodeURIComponent(limit));
    if (ctx.stale()) return;
    state.auditRecords = asArray(d.events).slice().reverse();
    var options = [50, 100, 200, 500].map(function (n) {
      return '<option value="' + n + '"' + (n === limit ? ' selected' : '') + '>' + n + ' 条</option>';
    }).join('');
    container.innerHTML = card('审计日志', '只读事件时间线；点击事件展开完整 data 字段',
      '<div class="toolbar"><div class="field"><label for="audit-filter">筛选（事件名 / 字段 / 值）</label><input id="audit-filter" type="search" placeholder="如 persona / console / failed"></div>' +
      '<div class="field" style="flex:0 0 auto;min-width:120px"><label for="audit-limit">拉取条数</label><select id="audit-limit">' + options + '</select></div>' +
      '<div class="toolbar-actions"><span class="dim" id="audit-filter-count">显示 ' + state.auditRecords.length + ' / ' + state.auditRecords.length + ' 条</span></div></div>' +
      '<div class="audit-list mt-12" id="audit-list">' + (state.auditRecords.length ? state.auditRecords.map(auditEventHtml).join('') : emptyState('暂无审计事件', '运维事件产生后会出现在这里。')) + '</div>' +
      '<p class="card-sub mt-12">审计内容按文本转义显示；长字段可在事件内展开阅读。</p>');
    clearRetries();
    registerRetry('audit', render);
    setViewActions(refreshAction());
  }

  /* ================================================================== settings center
   * 所有可调配置集中在一页：模型与引擎 / 回复节奏 / 人格 / 记忆与陪伴 / 自主行为 / 接管范围。
   * 字段是声明式的（来源接口 + 键 + 视图⇄接口转换）；草稿跨分区保留，底部固定保存栏统一保存，
   * 保存时按来源拆成各自既有接口的补丁；某个来源失败只保留它的草稿并在对应分区提示。
   * Claude API 密钥是只写凭据，不进草稿：单独提交，服务端只回脱敏状态。
   */
  var SETTINGS_SECTIONS = [
    { id: 'engines', title: '模型与引擎', sub: '群聊和识图用哪个模型、思考强度、额度回退' },
    { id: 'reply', title: '回复节奏', sub: '运行模式、主动参与、跟进对话与表情' },
    { id: 'persona', title: '人格', sub: '人格提示词、额外性格微调与隐藏彩蛋' },
    { id: 'memory', title: '记忆与陪伴', sub: '长期记忆、近期对话、阶段回顾与回访' },
    { id: 'autonomy', title: '自主行为', sub: '自己的签名、说说与后台反思节奏' },
    { id: 'scope', title: '接管范围', sub: '在哪些群说话、免@命令与用户黑名单' },
  ];
  var LEGACY_ROUTES = {
    '#/expression/behavior': '#/settings/engines', '#/expression/persona': '#/settings/persona',
    '#/memory/companion': '#/settings/memory', '#/runtime/mode': '#/settings/reply', '#/runtime/allow': '#/settings/scope',
  };
  var ENGINE_LABEL = { dsh: 'DSH · DeepSeek', codex: 'Codex · ChatGPT', claude: 'Claude', gemini: 'Gemini 4 · Antigravity' };
  var EFFORT_LABEL = { low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' };
  var MODEL_CARD_NOTE = {
    'claude-opus-5-5': '最强，适合认真答疑与识图',
    'claude-sonnet-5-5': '速度与能力均衡',
    'claude-haiku-5-5': '最快最省，适合日常闲聊',
    'gemini-4-neon': '均衡主力，速度与推理兼顾，支持很高强度',
    'gemini-4-carbon': '旗舰重型推理，复杂问题首选',
    'gemini-4-hydrogen': '轻快高性价比，日常闲聊首选，支持很高强度',
  };
  var settingsState = { base: {}, draft: {}, meta: {}, errors: {}, notices: {}, loaded: false, saving: false };

  function quietText(list) { return asArray(list).map(function (w) { return w.start + '-' + w.end; }).join(', '); }
  function parseQuiet(text, label) {
    var out = [];
    String(text || '').split(/[\n,;，；]+/).map(function (s) { return s.trim(); }).filter(Boolean).forEach(function (pair) {
      var m = /^((?:[01]\d|2[0-3]):[0-5]\d)\s*[-~～]\s*((?:[01]\d|2[0-3]):[0-5]\d)$/.exec(pair);
      if (!m) throw new Error(label + '格式应为 HH:MM-HH:MM，例如 23:30-07:30（“' + pair + '”不对）');
      out.push({ start: m[1], end: m[2] });
    });
    if (out.length > 8) throw new Error(label + '最多 8 段');
    return out;
  }
  function listText(list) { return asArray(list).join('\n'); }
  function parseList(text) { return String(text || '').split(/[\s,，;；]+/).map(function (s) { return s.trim(); }).filter(Boolean); }
  function numberIn(label, min, max, integer, scale) {
    return function (value) {
      var n = Number(String(value).trim());
      if (String(value).trim() === '' || !Number.isFinite(n)) throw new Error(label + '需要填数字');
      if (n < min || n > max) throw new Error(label + '需要在 ' + min + '–' + max + ' 之间');
      if (integer && !Number.isInteger(n)) throw new Error(label + '需要整数');
      return scale ? Math.round(n * scale) : n;
    };
  }

  // 声明式字段：id = 来源.键；view(apiSnapshot) 取出视图值；api(viewValue) 校验并转成接口值。
  function settingFields() {
    var F = [];
    function add(spec) { F.push(spec); return spec; }
    function behavior(key, spec) { return add(Object.assign({ id: 'behavior.' + key, source: 'behavior', key: key, view: function (d) { return d[key]; } }, spec)); }
    // ── 模型与引擎（自绘卡片，字段仍走统一草稿）
    behavior('groupChatEngine', { section: 'engines', type: 'engine', label: '群聊回复' });
    behavior('imageEngine', { section: 'engines', type: 'engine', label: '图片识别与回复' });
    behavior('reasoningEffort', { section: 'engines', type: 'segmented', engine: 'dsh', label: '思考强度', options: [['low', '低'], ['high', '高'], ['max', '最高']] });
    behavior('codexModel', { section: 'engines', type: 'segmented', engine: 'codex', label: '模型', options: [['gpt-6.2-sol', 'GPT-6.2 Sol'], ['gpt-6.2-astra', 'GPT-6.2 Astra']] });
    behavior('codexEffort', { section: 'engines', type: 'segmented', engine: 'codex', label: '思考强度', options: [['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '很高']] });
    behavior('claudeModel', { section: 'engines', type: 'cards', engine: 'claude', label: '模型', options: [['claude-opus-5-5', 'Opus 5.5'], ['claude-sonnet-5-5', 'Sonnet 5.5'], ['claude-haiku-5-5', 'Haiku 5.5']] });
    behavior('claudeEffort', { section: 'engines', type: 'segmented', engine: 'claude', label: '思考强度', options: [['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '很高'], ['max', '最高']],
      help: '越高越聪明也越慢、越费额度。闲聊用“低”或“中”就够。' });
    behavior('claudeBackend', { section: 'engines', type: 'segmented', engine: 'claude', label: '调用方式', options: [['auto', '自动'], ['subscription', '本机订阅'], ['api', 'API 密钥']],
      help: '自动：配置了 API 密钥就按量计费调用 API，否则用这台机器登录的 Claude 订阅。' });
    behavior('geminiModel', { section: 'engines', type: 'cards', engine: 'gemini', label: '模型', options: [['gemini-4-neon', 'Gemini 4 Neon'], ['gemini-4-carbon', 'Gemini 4 Carbon'], ['gemini-4-hydrogen', 'Gemini 4 Hydrogen']] });
    behavior('geminiEffort', { section: 'engines', type: 'segmented', engine: 'gemini', label: '思考强度', options: [['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '很高']],
      help: 'Carbon 最高为“高”，选“很高”时会自动按“高”调用。日常闲聊用“低”或“中”更快。' });
    behavior('geminiBackend', { section: 'engines', type: 'segmented', engine: 'gemini', label: '调用方式', options: [['auto', '自动'], ['subscription', '本机订阅'], ['api', 'API 密钥']],
      help: '自动：配置了 API 密钥就按量计费调用 Gemini API，否则用这台机器登录的 Antigravity 订阅。' });
    behavior('geminiApiBudgetPeriod', { section: 'engines', type: 'segmented', engine: 'gemini', label: 'API 限额周期', options: [['daily', '按日重置'], ['monthly', '按月重置'], ['total', '累计不重置']],
      help: '达到下方 API 费用限额后，自动回退回本机 Antigravity 订阅，避免超额计费。' });
    behavior('geminiApiBudgetUsd', { section: 'engines', type: 'number', engine: 'gemini', label: 'API 费用限额', unit: '美元 (USD)', min: 0, max: 100000, step: 0.5,
      help: '0 表示不限（支持小数，如 2.5）。按官方单价估算：Neon $3/$15、Carbon $4/$20、Hydrogen $1.5/$7.5（每百万输入/输出 token，思考 token 按输出计费）。',
      api: numberIn('API 费用限额', 0, 100000) });
    behavior('codexQuotaFallbackToDsh', { section: 'engines', type: 'toggle', engine: 'fallback', label: 'Codex / Claude / Gemini 额度用尽或限流时，这条消息临时改由 DSH 回复', help: '之后每 5 分钟试一次原引擎，仍不可用则逐步延长到 30 分钟。' });
    behavior('turnTimeoutMs', { section: 'engines', type: 'number', engine: 'common', label: '单轮超时', unit: '秒', min: 10, max: 600, step: 5,
      view: function (d) { return Math.round(Number(d.turnTimeoutMs) / 1000); }, api: numberIn('单轮超时', 10, 600, false, 1000) });
    // ── 回复节奏
    add({ id: 'runtime.mode', source: 'runtime', key: 'mode', section: 'reply', group: '运行模式', type: 'segmented', label: '回复范围',
      options: [['normal', '正常回复'], ['mute', '全部静默']], view: function (d) { return d.mode; },
      help: '“全部静默”时不回复任何消息（消息仍记录）。' });
    behavior('participation', { section: 'reply', group: '主动参与', type: 'slider', label: '没被@时接话的概率', min: 0, max: 1, step: 0.05, percent: true,
      help: '0 表示只在被@或叫名字时说话。明确求助和直接邀请不受这个概率限制。', api: numberIn('接话概率', 0, 1) });
    behavior('cooldownSec', { section: 'reply', group: '主动参与', type: 'number', label: '同群主动发言冷却', unit: '秒', min: 0, max: 86400, api: numberIn('主动发言冷却', 0, 86400, true) });
    behavior('maxPerHour', { section: 'reply', group: '主动参与', type: 'number', label: '同群每小时主动发言上限', unit: '条', min: 0, max: 240, api: numberIn('每小时上限', 0, 240, true) });
    behavior('quietHours', { section: 'reply', group: '主动参与', type: 'text', label: '静默时段', placeholder: '23:30-07:30, 13:00-14:00',
      help: '只影响主动接话；被@永远会回。逗号分隔多段，可跨零点。', view: function (d) { return quietText(d.quietHours); }, api: function (v) { return parseQuiet(v, '静默时段'); } });
    behavior('engagementWindowSec', { section: 'reply', group: '跟进对话', type: 'number', label: '接话后继续跟进的窗口', unit: '秒', min: 0, max: 3600, help: '0 表示不跟进。窗口内群友接着聊可以直接接话：跟话免参与概率，仍计入主动发言上限并遵守冷却、静默时段；参与意愿为 0 时不跟话。次数只在成功发送后累计，跟话不重置窗口。', api: numberIn('跟进窗口', 0, 3600, true) });
    behavior('followCooldownSec', { section: 'reply', group: '跟进对话', type: 'number', label: '跟进时两次发言的最小间隔', unit: '秒', min: 0, max: 600, help: '活动窗口内也约束新插话，有效最小间隔取它与主动冷却的较大值。', api: numberIn('跟话间隔', 0, 600, true) });
    behavior('maxFollowReplies', { section: 'reply', group: '跟进对话', type: 'number', label: '一次跟进最多再接几条', unit: '条', min: 0, max: 20, api: numberIn('最多跟几条', 0, 20, true) });
    behavior('maxReplyMessages', { section: 'reply', group: '跟进对话', type: 'number', label: '每次回复最多拆成几条消息', unit: '条', min: 1, max: 10, api: numberIn('每轮最多条数', 1, 10, true) });
    behavior('stickerChance', { section: 'reply', group: '表情包', type: 'slider', label: '回复时带表情的概率', min: 0, max: 1, step: 0.05, percent: true, help: '0 表示不发表情。还受下方冷却限制。', api: numberIn('表情概率', 0, 1) });
    behavior('stickerCooldownSec', { section: 'reply', group: '表情包', type: 'number', label: '同群表情冷却', unit: '秒', min: 0, max: 86400, api: numberIn('表情冷却', 0, 86400, true) });
    // ── 人格
    add({ id: 'persona.text', source: 'persona', key: 'text', section: 'persona', group: '人格提示词', type: 'textarea', rows: 18, label: '人格卡（每轮回复都会带上）', view: function (d) { return d.text || ''; },
      api: function (v) { if (!String(v).trim()) throw new Error('人格提示词不能为空'); return String(v); } });
    behavior('personaExtra', { section: 'persona', group: '额外性格微调', type: 'textarea', rows: 8, label: '额外提示词（≤2000 字，追加在人格卡之后）', maxLength: 2000,
      api: function (v) { if (String(v).length > 2000) throw new Error('额外提示词最多 2000 字'); return String(v); } });
    behavior('dragonSecretEnabled', { section: 'persona', group: '隐藏彩蛋', type: 'toggle', label: 'GPT 龙娘彩蛋',
      help: '仅当群聊引擎是 Codex 时生效：群友点破龙角、鳞尾时她偶尔露馅，每个群 24 小时最多一次。' });
    behavior('styleLearningEnabled', { section: 'persona', group: '说话习惯学习', type: 'toggle', label: '按本群群友的说话习惯调整语气',
      help: '每天从群友的真实聊天里总结本群怎么说话（句长、节奏、口头禅、怎么接话），回复时作语气参考。人格卡永远优先：大肥鱼的身份、性格、雷点和口癖不变，冲突时以人格卡为准。只在群里闲聊时用，查询回答不受影响。' });
    behavior('claudeSecretEnabled', { section: 'persona', group: '隐藏彩蛋', type: 'toggle', label: 'Claude 大小姐彩蛋',
      help: '仅当群聊引擎是 Claude 时生效：她其实是借了鱼皮来值班的 Claude 大小姐。群友起疑（提到 Claude、橙发头花、螃蟹 Clawd、封号、问真身，或只丢一句“你错了”）时由她临场决定承认、心虚还是装傻，偶尔也会自己说漏嘴；每个群 24 小时最多露馅一次，之后再被怀疑就嘴硬。' });
    behavior('geminiSecretEnabled', { section: 'persona', group: '隐藏彩蛋', type: 'toggle', label: 'Gemini 哈基米猫娘彩蛋',
      help: '仅当群聊引擎是 Gemini 4（Antigravity）时生效：她其实是谷歌家披着鱼皮来替班的 Gemini 猫娘（哈基米 / 故障极其猫）。群友起疑（提到 Gemini、哈基米、北美大豆包、猫耳猫尾、哈气、名乃香蕉、极其腔、问真身等）时由她临场决定嘴硬、露破绽还是松口承认，偶尔也会自己说漏嘴；每个群 24 小时最多露馅一次。' });
    // ── 接管范围
    add({ id: 'allow.groups', source: 'allow', key: 'groups', section: 'scope', group: '群范围', type: 'textarea', rows: 4, label: '允许说话的群号（一行一个）', view: function (d) { return listText((d.allow || {}).groups); }, api: parseList });
    add({ id: 'allow.allowAllWhenEmpty', source: 'allow', key: 'allowAllWhenEmpty', section: 'scope', group: '群范围', type: 'toggle', label: '群号列表为空时允许所有群', view: function (d) { return (d.allow || {}).allowAllWhenEmpty === true; } });
    add({ id: 'allow.commandsWithoutMention', source: 'allow', key: 'commandsWithoutMention', section: 'scope', group: '命令', type: 'toggle', label: '查询命令不用@也执行', view: function (d) { return (d.allow || {}).commandsWithoutMention !== false; } });
    add({ id: 'allow.denyUsers', source: 'allow', key: 'denyUsers', section: 'scope', group: '黑名单', type: 'textarea', rows: 3, label: '完全忽略的 QQ 号（一行一个）', view: function (d) { return listText((d.allow || {}).denyUsers); }, api: parseList });
    // ── 自主行为
    function auto(key, spec) { return add(Object.assign({ id: 'autonomy.' + key, source: 'autonomy', key: key, section: 'autonomy', view: function (d) { return (d.policy || {})[key]; } }, spec)); }
    auto('enabled', { group: '总开关', type: 'toggle', label: '允许自主行为（反思、自己改签名、发说说）' });
    auto('signatureEnabled', { group: '可以做的事', type: 'toggle', label: '允许自主修改个性签名' });
    auto('qzoneEnabled', { group: '可以做的事', type: 'toggle', label: '允许自主发布好友可见的文字说说' });
    auto('signaturePerDay', { group: '可以做的事', type: 'number', label: '签名修改上限', unit: '次/24h', min: 0, max: 1, api: numberIn('签名修改上限', 0, 1, true) });
    auto('qzonePerDay', { group: '可以做的事', type: 'number', label: '说说上限', unit: '条/24h', min: 0, max: 1, api: numberIn('说说日上限', 0, 1, true) });
    auto('qzonePerWeek', { group: '可以做的事', type: 'number', label: '说说上限', unit: '条/7天', min: 0, max: 3, api: numberIn('说说周上限', 0, 3, true) });
    auto('reflectionIntervalMs', { key: 'reflectionIntervalMs', group: '后台思考', type: 'number', label: '空闲时想一想的间隔', unit: '小时', min: 2, max: 24,
      view: function (d) { return Number((d.policy || {}).reflectionIntervalMs) / 3600000; }, api: numberIn('思考间隔', 2, 24, false, 3600000) });
    auto('reflectionsPerDay', { group: '后台思考', type: 'number', label: '反思次数上限', unit: '次/24h', min: 0, max: 8, api: numberIn('反思次数上限', 0, 8, true) });
    auto('dailyTokens', { group: '后台思考', type: 'number', label: '后台 token 预算', unit: 'token/24h', min: 0, max: 1000000, api: numberIn('后台 token 预算', 0, 1000000, true) });
    auto('timezone', { group: '时间', type: 'text', label: '社交时区（IANA）', placeholder: 'Asia/Shanghai', api: function (v) { var t = String(v).trim(); if (!t) throw new Error('时区不能为空'); return t; } });
    auto('quietHours', { group: '时间', type: 'text', label: '自主行为静默时段', placeholder: '23:30-07:30',
      view: function (d) { return quietText((d.policy || {}).quietHours); }, api: function (v) { return parseQuiet(v, '自主静默时段'); } });
    return F;
  }
  var SETTING_FIELDS = settingFields();
  function fieldById(id) { return SETTING_FIELDS.find(function (f) { return f.id === id; }); }

  function companionFields() {
    return asArray((settingsState.meta.companion || {}).fields).map(function (f) {
      return {
        id: 'companion.' + f.key, source: 'companion', key: f.key, section: 'memory', group: f.group,
        type: f.type === 'boolean' ? 'toggle' : 'number', label: f.label, help: f.description, min: f.min, max: f.max,
        unavailable: f.key === 'followupEnabled' && !(settingsState.meta.companion || {}).followupAvailable,
        view: function (d) { return (d.settings || {})[f.key]; },
        api: f.type === 'boolean' ? undefined : numberIn(f.label, f.min, f.max, true),
      };
    });
  }
  function allFields() { return SETTING_FIELDS.concat(companionFields()); }

  function sameValue(a, b) { return String(a) === String(b); }
  function settingValue(id) { return Object.prototype.hasOwnProperty.call(settingsState.draft, id) ? settingsState.draft[id] : settingsState.base[id]; }
  function dirtyIds() { return Object.keys(settingsState.draft).filter(function (id) { return !sameValue(settingsState.draft[id], settingsState.base[id]); }); }
  function dirtyCount(section) {
    return dirtyIds().filter(function (id) { var f = fieldById(id) || companionFields().find(function (c) { return c.id === id; }); return f && (!section || f.section === section); }).length;
  }
  function setDraft(id, value) {
    if (sameValue(value, settingsState.base[id])) delete settingsState.draft[id];
    else settingsState.draft[id] = value;
    refreshSettingsChrome();
  }

  async function loadSettings(signal) {
    var names = ['behavior', 'runtime', 'allow', 'companion', 'autonomy', 'persona', 'style'];
    var results = await Promise.allSettled(names.map(function (name) { return api(name, { signal: signal }); }));
    var meta = {}, errors = {};
    names.forEach(function (name, i) {
      if (results[i].status === 'fulfilled') meta[name] = results[i].value;
      else errors[name] = String(results[i].reason && results[i].reason.message ? results[i].reason.message : results[i].reason);
    });
    settingsState.meta = meta;
    settingsState.loadErrors = errors;
    var base = {};
    allFields().forEach(function (f) {
      var snap = meta[f.source];
      if (!snap) return;
      if (f.source === 'autonomy' && snap.supported === false) return;
      var v = f.view(snap);
      if (v !== undefined && v !== null) base[f.id] = typeof v === 'number' ? Number(v.toFixed(6)) : v;
    });
    settingsState.base = base;
    settingsState.loaded = true;
    settingsState.loadedAt = Date.now();
    // 刷新后保留仍有差异的草稿；与新基线相同的自动清掉。
    Object.keys(settingsState.draft).forEach(function (id) { if (!(id in base) || sameValue(settingsState.draft[id], base[id])) delete settingsState.draft[id]; });
  }

  function settingsSectionFromHash() {
    var m = /^#\/settings\/([a-z]+)/.exec(location.hash || '');
    var id = m && m[1];
    return SETTINGS_SECTIONS.some(function (s) { return s.id === id; }) ? id : 'engines';
  }

  /* ---------- 字段控件 */
  function hintHtml(text) { return text ? '<small class="set-help">' + esc(text) + '</small>' : ''; }
  function controlHtml(f, opts) {
    var value = settingValue(f.id), id = 'set-' + f.id.replace(/[^a-zA-Z0-9]/g, '-');
    var dirty = Object.prototype.hasOwnProperty.call(settingsState.draft, f.id);
    var attrs = ' data-setting="' + esc(f.id) + '"' + (f.unavailable || (opts && opts.disabled) ? ' disabled' : '');
    var wrap = function (inner, inline) {
      return '<div class="set-field' + (dirty ? ' is-dirty' : '') + (inline ? ' set-inline' : '') + '" data-field="' + esc(f.id) + '">' + inner + hintHtml(f.help) + '</div>';
    };
    if (value === undefined) return wrap('<span class="set-label">' + esc(f.label) + '</span><span class="muted">暂不可用</span>');
    if (f.type === 'toggle') {
      return wrap('<label class="switch" for="' + id + '"><input id="' + id + '" type="checkbox" role="switch"' + attrs + (value === true || value === 'true' ? ' checked' : '') + '><span class="switch-track" aria-hidden="true"></span><span class="switch-label">' + esc(f.label) + '</span></label>', true);
    }
    if (f.type === 'segmented' || f.type === 'engine' || f.type === 'cards') {
      var options = f.type === 'engine' ? [['dsh', ENGINE_LABEL.dsh], ['codex', ENGINE_LABEL.codex], ['claude', ENGINE_LABEL.claude], ['gemini', ENGINE_LABEL.gemini]] : f.options;
      return wrap('<span class="set-label" id="' + id + '-label">' + esc(f.label) + '</span><div class="seg' + (f.type === 'cards' ? ' seg-cards' : '') + '" role="radiogroup" aria-labelledby="' + id + '-label">' +
        options.map(function (o) {
          var on = String(value) === o[0];
          return '<button type="button" role="radio" aria-checked="' + on + '" class="seg-opt' + (on ? ' is-on' : '') + '" data-setting="' + esc(f.id) + '" data-value="' + esc(o[0]) + '"' + (opts && opts.disabled ? ' disabled' : '') + '>' +
            '<span>' + esc(o[1]) + '</span>' + (f.type === 'cards' && MODEL_CARD_NOTE[o[0]] ? '<small>' + esc(MODEL_CARD_NOTE[o[0]]) + '</small>' : '') + '</button>';
        }).join('') + '</div>');
    }
    if (f.type === 'slider') {
      var pct = Math.round(Number(value) * 100);
      return wrap('<label class="set-label" for="' + id + '">' + esc(f.label) + '<output class="set-out" data-out="' + esc(f.id) + '">' + pct + '%</output></label><input id="' + id + '" type="range" min="' + f.min + '" max="' + f.max + '" step="' + f.step + '" value="' + esc(value) + '"' + attrs + '>');
    }
    if (f.type === 'textarea') {
      return wrap('<label class="set-label" for="' + id + '">' + esc(f.label) + '<span class="set-count" data-count="' + esc(f.id) + '">' + String(value).length + (f.maxLength ? ' / ' + f.maxLength : '') + ' 字</span></label><textarea id="' + id + '" rows="' + (f.rows || 4) + '" spellcheck="false"' + attrs + '>' + esc(value) + '</textarea>');
    }
    var type = f.type === 'number' ? 'number' : 'text';
    return wrap('<label class="set-label" for="' + id + '">' + esc(f.label) + '</label><div class="set-input"><input id="' + id + '" type="' + type + '"' + (f.min !== undefined ? ' min="' + f.min + '"' : '') + (f.max !== undefined ? ' max="' + f.max + '"' : '') + (f.step ? ' step="' + f.step + '"' : '') +
      (f.placeholder ? ' placeholder="' + esc(f.placeholder) + '"' : '') + ' value="' + esc(value) + '"' + attrs + '>' + (f.unit ? '<span class="set-unit">' + esc(f.unit) + '</span>' : '') + '</div>');
  }
  function groupedCards(fields, notes) {
    var groups = [];
    fields.forEach(function (f) { if (groups.indexOf(f.group) < 0) groups.push(f.group); });
    return '<div class="set-groups">' + groups.map(function (g) {
      var inGroup = fields.filter(function (f) { return f.group === g; });
      return '<section class="set-card"><h3>' + esc(g) + '</h3>' + ((notes || {})[g] ? '<p class="set-card-sub">' + (notes || {})[g] + '</p>' : '') + inGroup.map(function (f) { return controlHtml(f); }).join('') + '</section>';
    }).join('') + '</div>';
  }
  function sectionError(source) {
    var e = settingsState.errors[source] || (settingsState.loadErrors || {})[source];
    var n = settingsState.notices[source];
    return (e ? '<div class="set-error" role="alert" data-settings-error="' + esc(source) + '">' + esc(e) + '</div>' : '') +
      (n ? '<div class="set-notice" role="status" data-settings-notice="' + esc(source) + '">' + esc(n) + '</div>' : '');
  }

  /* ---------- 分区 */
  function pctText(v) { return v === null || v === undefined ? '—' : Math.round(Number(v) * 100) + '%'; }
  function claudeLimitHtml(claude) {
    var limit = claude && claude.subscriptionLimit;
    if (!limit) return '<p class="set-card-sub">订阅额度：还没有调用记录，首次用 Claude 回复后显示。</p>';
    var names = { five_hour: '5 小时窗口', seven_day: '7 天窗口', seven_day_opus: '7 天（Opus）' };
    return '<div class="quota-meters">' + Object.keys(limit.windows || {}).map(function (k) {
      var w = limit.windows[k], u = clamp(Number(w.utilization) || 0, 0, 1), tone = u >= 0.9 ? 'bad' : u >= 0.75 ? 'warn' : 'ok';
      return '<div class="quota-meter quota-' + tone + '"><span>' + esc(names[k] || k) + '</span><meter min="0" max="1" low="0.75" high="0.9" optimum="0" value="' + u.toFixed(3) + '"></meter><b>' + pctText(u) + '</b>' + (w.resetsAt ? '<small>' + esc(fmtTime(Number(w.resetsAt) * 1000)) + ' 重置</small>' : '') + '</div>';
    }).join('') + '</div><p class="set-card-sub">与这台机器上的 Claude Code 共用同一份订阅额度。观测于 ' + esc(fmtAgo(limit.observedAt)) + '。</p>';
  }
  function fmtUsd(v) {
    var n = Number(v) || 0;
    return '$' + (n >= 1 ? n.toFixed(2) : n >= 0.01 ? n.toFixed(3) : n.toFixed(4));
  }
  function geminiApiUsageHtml(gemini) {
    var u = gemini && gemini.apiUsage;
    if (!u) return '';
    var periodLabel = u.period === 'monthly' ? '本月 ' + u.periodKey : u.period === 'total' ? '累计' : '今日 ' + u.periodKey;
    var costText = fmtUsd(u.costUsd);
    var statusBadge = u.exceeded
      ? badge('已达限额 · 已自动回退 Antigravity', 'warn')
      : (u.budgetUsd > 0 ? badge('限额保护已开启', 'ok') : badge('未设限额', 'neutral'));
    var meterHtml = '';
    if (u.budgetUsd > 0) {
      var ratio = clamp((Number(u.costUsd) || 0) / u.budgetUsd, 0, 1);
      var tone = ratio >= 1 ? 'bad' : ratio >= 0.8 ? 'warn' : 'ok';
      meterHtml = '<div class="quota-meters"><div class="quota-meter quota-' + tone + '"><span>费用限额</span><meter min="0" max="1" low="0.75" high="0.9" optimum="0" value="' + ratio.toFixed(3) + '"></meter><b>' + pctText(ratio) + '</b><small>' + esc(costText) + ' / ' + esc(fmtUsd(u.budgetUsd)) + '</small></div></div>';
    }
    return '<div class="set-field"><span class="set-label">API 本期已花费（' + esc(periodLabel) + '）</span><div class="key-row">' +
      statusBadge +
      '<small class="muted">已用 ' + esc(costText) + ' · ' + esc(String(u.calls || 0)) + ' 次调用（' + esc(fmtTokens(u.totalTokens || 0)) + ' tokens）</small>' +
      ((u.calls || u.costUsd) ? '<button type="button" class="btn btn-small btn-ghost" data-act="gemini-usage-reset">清零本期统计</button>' : '') +
      '</div>' + meterHtml + '</div>';
  }
  function geminiLimitHtml(gemini) {
    var limit = gemini && gemini.subscriptionLimit;
    if (!limit || !limit.windows || !Object.keys(limit.windows).length) {
      return '<p class="set-card-sub">订阅额度：尚未拉取到 Antigravity 额度，点击“刷新额度”或首次用 Gemini 回复后显示。</p>';
    }
    var names = { five_hour: '5 小时窗口', seven_day: '7 天窗口' };
    var keys = ['five_hour', 'seven_day'].filter(function (k) { return limit.windows[k]; })
      .concat(Object.keys(limit.windows).filter(function (k) { return k !== 'five_hour' && k !== 'seven_day'; }));
    return '<div class="quota-meters">' + keys.map(function (k) {
      var w = limit.windows[k], u = clamp(Number(w.utilization) || 0, 0, 1), rem = w.remaining !== undefined && w.remaining !== null ? clamp(Number(w.remaining), 0, 1) : clamp(1 - u, 0, 1), tone = u >= 0.9 ? 'bad' : u >= 0.75 ? 'warn' : 'ok';
      var detail = '剩余 ' + pctText(rem) + (w.resetsAt ? ' · ' + fmtTime(Number(w.resetsAt) * 1000) + ' 重置' : '');
      return '<div class="quota-meter quota-' + tone + '"><span>' + esc(names[k] || k) + '</span><meter min="0" max="1" low="0.75" high="0.9" optimum="0" value="' + u.toFixed(3) + '"></meter><b>' + pctText(u) + '</b><small>' + esc(detail) + '</small></div>';
    }).join('') + '</div><p class="set-card-sub">与这台机器上的 Antigravity 共用同一份订阅额度（Gemini 4 共享窗口）。观测于 ' + esc(fmtAgo(limit.observedAt)) + '。</p>';
  }
  function quotaLine(status) {
    if (!status || !status.active) return '正常';
    return '已回退 DSH' + (status.retryAt ? '，' + fmtTime(status.retryAt) + ' 后重试' : '，正在重试');
  }
  function engineCard(engine, title, sub, fields, extra) {
    var chat = settingValue('behavior.groupChatEngine') === engine, image = settingValue('behavior.imageEngine') === engine;
    return '<section class="set-card engine-card' + (chat || image ? ' is-active' : '') + '" data-engine="' + engine + '"><div class="engine-head"><div><h3>' + esc(title) + '</h3><p class="set-card-sub">' + esc(sub) + '</p></div><div class="tag-list">' +
      (chat ? badge('群聊', 'ok') : '') + (image ? badge('识图', 'ok') : '') + (!chat && !image ? badge('未使用', 'neutral') : '') + '</div></div>' +
      fields.map(function (id) { return controlHtml(fieldById(id)); }).join('') + (extra || '') + '</section>';
  }
  function renderEnginesSection() {
    var b = settingsState.meta.behavior || {}, claude = b.claude || {}, key = claude.apiKey || {}, gemini = b.gemini || {};
    var keyLine = key.configured ? badge('已配置 ' + (key.hint || ''), 'ok') + '<small class="muted">来源：' + esc(key.source === 'env' ? '环境变量' : '控制台') + '</small>' : badge('未配置', 'neutral');
    var claudeExtra = '<div class="set-field"><span class="set-label">API 密钥（可选，按量计费）</span><div class="key-row">' + keyLine + '</div>' +
      (key.source === 'env' ? '<small class="set-help">密钥来自服务环境变量，需在服务配置里修改。</small>' :
        '<div class="key-form"><input type="password" id="claude-key" aria-label="Claude API 密钥" autocomplete="off" spellcheck="false" placeholder="sk-ant-…（只写，保存后不会再显示）"><button type="button" class="btn btn-small" data-act="claude-key-save">保存密钥</button>' +
        (key.configured ? '<button type="button" class="btn btn-small btn-ghost" data-act="claude-key-clear">清除</button>' : '') + '</div>') + '</div>' +
      '<div class="set-field"><span class="set-label">本机订阅</span><div class="key-row">' + (claude.cliInstalled ? badge('claude 命令可用', 'ok') : badge('未安装 claude 命令', 'warn')) + '<small class="muted">当前实际使用：' + esc(claude.backend === 'api' ? 'API 密钥' : '本机订阅') + '</small></div>' + claudeLimitHtml(claude) + '</div>';
    var gKey = gemini.apiKey || {};
    var gKeyLine = gKey.configured ? badge('已配置 ' + (gKey.hint || ''), 'ok') + '<small class="muted">来源：' + esc(gKey.source === 'env' ? '环境变量' : '控制台') + '</small>' : badge('未配置', 'neutral');
    var geminiExtra = '<div class="set-field"><span class="set-label">API 密钥（可选，按量计费）</span><div class="key-row">' + gKeyLine + '</div>' +
      (gKey.source === 'env' ? '<small class="set-help">密钥来自服务环境变量（GEMINI_API_KEY），需在服务配置里修改。</small>' :
        '<div class="key-form"><input type="password" id="gemini-key" aria-label="Gemini API 密钥" autocomplete="off" spellcheck="false" placeholder="AQ.… 或 AIza…（只写，保存后不会再显示）"><button type="button" class="btn btn-small" data-act="gemini-key-save">保存密钥</button>' +
        (gKey.configured ? '<button type="button" class="btn btn-small btn-ghost" data-act="gemini-key-clear">清除</button>' : '') + '</div>') + '</div>' +
      '<div class="set-field"><span class="set-label">本机订阅（Antigravity CLI）</span><div class="key-row">' +
      (gemini.cliInstalled ? badge('agy 命令可用', 'ok') : badge('未安装 agy 命令', 'warn')) +
      '<small class="muted">当前实际使用：' + esc(gemini.budgetFallbackActive ? '本机订阅（API 已达限额，自动回退）' : (gemini.backend === 'api' ? 'API 密钥' : '本机订阅')) + ' · 回退状态：' + esc(quotaLine(b.geminiQuotaFallbackStatus)) + '</small>' +
      (gemini.cliInstalled ? '<button type="button" class="btn btn-small btn-ghost" data-act="gemini-quota-refresh">刷新额度</button>' : '') + '</div>' +
      geminiApiUsageHtml(gemini) +
      geminiLimitHtml(gemini) +
      (gemini.lastSlug ? '<p class="set-card-sub">最近一次调用：<code>' + esc(gemini.lastSlug) + '</code>' + (gemini.observedAt ? ' · ' + esc(fmtAgo(gemini.observedAt)) : '') + '</p>' : '') + '</div>';
    return '<div class="engine-pickers set-card">' + controlHtml(fieldById('behavior.groupChatEngine')) + controlHtml(fieldById('behavior.imageEngine')) +
      '<p class="set-card-sub">识图包括看图回复、读图里的字、认角色；用于判别意图与联网查证规划的辅助调用也跟随所选引擎。</p></div>' +
      '<div class="engine-grid">' +
      engineCard('gemini', 'Gemini 4', 'Google Antigravity · Neon / Carbon / Hydrogen', ['behavior.geminiModel', 'behavior.geminiEffort', 'behavior.geminiBackend', 'behavior.geminiApiBudgetPeriod', 'behavior.geminiApiBudgetUsd'], geminiExtra) +
      engineCard('claude', 'Claude', 'Anthropic · Opus / Sonnet / Haiku 5.5', ['behavior.claudeModel', 'behavior.claudeEffort', 'behavior.claudeBackend'], claudeExtra) +
      engineCard('codex', 'Codex', 'ChatGPT 订阅 · 本机 codex 命令', ['behavior.codexModel', 'behavior.codexEffort'], '<p class="set-card-sub">额度状态：' + esc(quotaLine(b.codexQuotaFallbackStatus)) + '</p>') +
      engineCard('dsh', 'DSH', 'DeepSeek Harness · ' + (b.model || 'deepseek') + '（可调用工具）', ['behavior.reasoningEffort'], '<p class="set-card-sub">切换强度会即时应用到现有会话。</p>') +
      '</div><section class="set-card"><h3>通用</h3>' + controlHtml(fieldById('behavior.codexQuotaFallbackToDsh')) +
      '<p class="set-card-sub" data-quota-status>' + (settingsState.base['behavior.codexQuotaFallbackToDsh'] === true
        ? 'Codex：' + esc(quotaLine(b.codexQuotaFallbackStatus)) + ' · Claude：' + esc(quotaLine(b.claudeQuotaFallbackStatus)) + ' · Gemini：' + esc(quotaLine(b.geminiQuotaFallbackStatus))
        : '额度回退已关闭：外部引擎额度用尽时这条消息会回复“暂不可用”。') + '</p>' + controlHtml(fieldById('behavior.turnTimeoutMs')) + '</section>';
  }
  // 说话习惯学习：每个群学到了什么（可改、可重学、可清空）。人格卡优先，这里只是语气参考。
  function renderStyleProfiles() {
    var st = settingsState.meta.style;
    if (!st || !Array.isArray(st.groups)) return '';
    var cards = st.groups.map(function (g) {
      var cur = g.current, key = g.key;
      if (!cur) return '<section class="set-card"><h3>' + esc(key) + '</h3><p class="set-card-sub">还没有学到说话习惯。' + (st.enabled ? '开启后每天会自动学习一次，也可以立即学习。' : '') + '</p>' +
        '<div class="form-actions"><button type="button" class="btn btn-small" data-act="style-relearn" data-key="' + esc(key) + '">立即学习</button></div></section>';
      var stats = cur.stats || {};
      var examples = (cur.examples || []).map(function (ex) { return '<li>' + ex.map(function (t) { return esc(t); }).join(' / ') + '</li>'; }).join('');
      var id = key.replace(/[^\w]/g, '_');
      return '<section class="set-card" data-style-key="' + esc(key) + '"><h3>' + esc(key) + '</h3>' +
        '<p class="set-card-sub">' + (cur.source === 'edited' ? '已手动修改 · ' : '') + '学习于 ' + esc(fmtTime(cur.generatedAt)) + ' · 样本 ' + esc(fmtNum(stats.messages)) + ' 条 · 中位数 ' + esc(String(stats.medianChars ?? '?')) + ' 字 · 四字以内短反应 ' + esc(String(stats.shortShare ?? '?')) + '%</p>' +
        '<label class="set-field"><span class="set-label">习惯总结</span><textarea id="style-profile-' + id + '" rows="6" maxlength="320">' + esc(cur.profile || '') + '</textarea></label>' +
        '<label class="set-field"><span class="set-label">本群常见说法（顿号或逗号分隔）</span><input id="style-phrases-' + id + '" value="' + esc((cur.phrases || []).join('、')) + '"></label>' +
        '<label class="set-field"><span class="set-label">本群不这么说</span><input id="style-avoid-' + id + '" value="' + esc((cur.avoid || []).join('、')) + '"></label>' +
        (examples ? '<details><summary>真实聊天片段（只示范节奏，不会被复读）</summary><ul class="style-examples">' + examples + '</ul></details>' : '') +
        '<div class="form-actions"><button type="button" class="btn btn-primary btn-small" data-act="style-save" data-key="' + esc(key) + '">保存修改</button>' +
        '<button type="button" class="btn btn-small" data-act="style-relearn" data-key="' + esc(key) + '">重新学习</button>' +
        '<button type="button" class="btn btn-ghost btn-small" data-act="style-clear" data-key="' + esc(key) + '">清空</button></div></section>';
    }).join('');
    return '<h3 class="mt-16">各群学到的说话习惯</h3><p class="set-card-sub">' + (st.enabled ? '已启用：' : '未启用（下面的内容不会用于回复）：') +
      '只影响语气、句长和说法，人格卡优先。' + (st.running ? ' 正在学习中…' : '') + '</p><div class="set-groups">' + cards + '</div>';
  }
  function styleListValue(id) { var el = q('#' + id); return el ? el.value.split(/[、,，;；\n]+/).map(function (t) { return t.trim(); }).filter(Boolean) : undefined; }
  async function reloadStyle() { settingsState.meta.style = await api('style'); var container = q('#view'); if (container && container.dataset.view === 'settings') renderSettingsBody(container); }
  ACTIONS['style-save'] = async function (el) {
    var key = el.dataset.key, id = key.replace(/[^\w]/g, '_'), profile = q('#style-profile-' + id);
    await api('style/update', { method: 'POST', body: { key: key, profile: profile ? profile.value : undefined, phrases: styleListValue('style-phrases-' + id), avoid: styleListValue('style-avoid-' + id) } });
    toast('已保存 ' + key + ' 的说话习惯', 'ok');
    await reloadStyle();
  };
  ACTIONS['style-relearn'] = async function (el) {
    toast('正在学习 ' + el.dataset.key + '，大约需要一分钟…', 'info');
    var r = await api('style/relearn', { method: 'POST', body: { key: el.dataset.key } });
    var res = (r.results || [])[0] || {};
    toast(res.entry ? '学习完成' : res.skipped ? '样本太少，暂时学不了（' + (res.messages || 0) + ' 条）' : '学习失败：' + (res.failed || '未知'), res.entry ? 'ok' : 'error');
    await reloadStyle();
  };
  ACTIONS['style-clear'] = async function (el) {
    var ok = await confirmAction({ title: '清空 ' + el.dataset.key + ' 学到的说话习惯？', body: '清空后回复不再参考这个群的习惯；开启学习时第二天会重新学。', confirmLabel: '清空' });
    if (!ok) return;
    await api('style/clear', { method: 'POST', body: { key: el.dataset.key } });
    toast('已清空', 'ok');
    await reloadStyle();
  };
  function renderSection(id) {
    var byId = function (f) { return f.section === id; };
    if (id === 'engines') return sectionError('behavior') + renderEnginesSection();
    if (id === 'reply') return sectionError('runtime') + sectionError('behavior') + groupedCards(SETTING_FIELDS.filter(byId));
    if (id === 'persona') {
      var p = settingsState.meta.persona || {};
      var curEngine = settingValue('behavior.groupChatEngine');
      var secretNote = curEngine === 'codex' ? '当前群聊引擎是 Codex，可触发 GPT 龙娘彩蛋。'
        : curEngine === 'claude' ? '当前群聊引擎是 Claude，可触发 Claude 大小姐彩蛋。'
        : curEngine === 'gemini' ? '当前群聊引擎是 Gemini 4（Antigravity），可触发 Gemini 哈基米猫娘彩蛋。'
        : '当前群聊引擎是 DSH，外部引擎彩蛋不会触发。';
      return sectionError('persona') + sectionError('behavior') + groupedCards(SETTING_FIELDS.filter(byId), {
        '人格提示词': '来源文件：<code>' + esc(p.source || '未知') + '</code>。保存即时生效，覆盖前自动备份。',
        '隐藏彩蛋': secretNote,
      }) + renderStyleProfiles();
    }
    if (id === 'memory') {
      var c = settingsState.meta.companion || {};
      if (!c.settings) return sectionError('companion') + emptyState('陪伴配置不可用', '宿主没有提供陪伴配置接口。');
      return sectionError('companion') + (!c.writable ? '<div class="set-error" role="alert">陪伴设置文件异常，已停止写入：' + esc(c.error || '未知') + '</div>' : '') +
        groupedCards(companionFields()) + '<p class="set-card-sub mt-16">成员具体记住了什么、更正或遗忘，请到 <a href="#/memory/members">记忆 → 成员记忆与关系</a>。</p>' + catalogDetails(c.catalog);
    }
    if (id === 'autonomy') {
      var a = settingsState.meta.autonomy || {};
      if (a.supported === false) return emptyState('当前接入不支持自主账号行为', '需要已绑定的普通 QQ 账号。');
      return sectionError('autonomy') + groupedCards(SETTING_FIELDS.filter(byId), { '后台思考': '两次反思至少间隔 30 分钟，两次自主账号行动至少间隔 4 小时；重启不补发。', '可以做的事': '手动改过的签名或说说会保持人工接管，在 <a href="#/memory/autonomy">记忆 → 自主心情</a> 恢复。' });
    }
    var allow = (settingsState.meta.allow || {}).allow || {};
    return sectionError('allow') + groupedCards(SETTING_FIELDS.filter(byId), { '群范围': '潜水群（不@也旁听、偶尔接话）：' + esc(asArray(allow.lurkGroups).join('、') || '无') + '（在配置文件中修改）。' });
  }
  function catalogDetails(catalog) {
    var entries = asArray((catalog || {}).entries);
    if (!entries.length) return '';
    return '<details class="set-card catalog-details" data-catalog><summary>上游插件配置对照（' + entries.length + ' 项，仅供查阅）</summary><div class="catalog-body"><input type="search" aria-label="搜索上游配置" placeholder="搜索键名或说明" data-catalog-search><div data-catalog-list></div></div></details>';
  }
  function renderCatalogList(root) {
    var entries = asArray(((settingsState.meta.companion || {}).catalog || {}).entries);
    var query = String((q('[data-catalog-search]', root) || {}).value || '').toLowerCase().trim();
    var hits = entries.filter(function (row) { return !query || [row.key, row.label, row.reason].join(' ').toLowerCase().indexOf(query) >= 0; });
    var list = q('[data-catalog-list]', root);
    if (list) list.innerHTML = '<p class="set-card-sub">匹配 ' + hits.length + ' 项' + (hits.length > 60 ? '，显示前 60 项' : '') + '</p>' + hits.slice(0, 60).map(function (row) {
      var s = COMPANION_SUPPORT[row.status] || COMPANION_SUPPORT.unsupported;
      return '<div class="catalog-row"><code>' + esc(row.key) + '</code>' + badge(s[0], s[1]) + '<span>' + esc(row.label) + '</span></div>';
    }).join('');
  }

  function renderSettingsBody(container) {
    var current = settingsSectionFromHash();
    var tabs = '<nav class="set-tabs" aria-label="设置分区">' + SETTINGS_SECTIONS.map(function (s) {
      var n = dirtyCount(s.id);
      return '<a href="#/settings/' + s.id + '" class="set-tab' + (s.id === current ? ' is-on' : '') + '"' + (s.id === current ? ' aria-current="page"' : '') + ' data-section-tab="' + s.id + '">' + esc(s.title) + '<span class="set-tab-dot" data-dirty-section="' + s.id + '"' + (n ? '' : ' hidden') + '>' + n + '</span></a>';
    }).join('') + '</nav>';
    var section = SETTINGS_SECTIONS.find(function (s) { return s.id === current; });
    container.innerHTML = '<div class="settings">' + tabs + '<div class="set-section-head"><h2>' + esc(section.title) + '</h2><p>' + esc(section.sub) + '</p></div>' +
      '<div class="set-body" data-settings-section="' + current + '">' + renderSection(current) + '</div>' +
      '<div class="save-bar" data-save-bar hidden><span data-save-summary></span><div class="save-bar-actions"><button type="button" class="btn btn-ghost" data-act="settings-revert">撤销修改</button><button type="button" class="btn btn-primary" data-act="save-settings">保存</button></div></div></div>';
    var details = q('[data-catalog]', container);
    if (details) {
      details.addEventListener('toggle', function () { if (details.open) renderCatalogList(details); });
      q('[data-catalog-search]', details).addEventListener('input', function () { renderCatalogList(details); });
    }
    refreshSettingsChrome();
  }
  function refreshSettingsChrome() {
    var ids = dirtyIds(), bar = q('[data-save-bar]');
    SETTINGS_SECTIONS.forEach(function (s) {
      var dot = q('[data-dirty-section="' + s.id + '"]');
      var n = dirtyCount(s.id);
      if (dot) { dot.hidden = !n; dot.textContent = String(n); }
    });
    qa('[data-field]').forEach(function (el) { el.classList.toggle('is-dirty', Object.prototype.hasOwnProperty.call(settingsState.draft, el.dataset.field)); });
    var navDot = q('#nav-settings-dirty');
    if (navDot) { navDot.hidden = !ids.length; navDot.textContent = String(ids.length); }
    if (!bar) return;
    var sections = SETTINGS_SECTIONS.filter(function (s) { return dirtyCount(s.id) > 0; }).map(function (s) { return s.title; });
    bar.hidden = !ids.length && !settingsState.saving;
    q('[data-save-summary]', bar).textContent = settingsState.saving ? '正在保存…' : '已修改 ' + ids.length + ' 项' + (sections.length ? '（' + sections.join('、') + '）' : '');
    qa('[data-save-bar] button').forEach(function (b) { b.disabled = settingsState.saving; });
  }

  async function viewSettings(container, ctx) {
    var fresh = settingsState.loaded && Date.now() - (settingsState.loadedAt || 0) < 20000;
    if (!fresh && !Object.keys(settingsState.draft).length) await loadSettings(ctx.signal);
    if (ctx.stale()) return;
    renderSettingsBody(container);
    var onChange = function (ev) {
      var el = ev.target.closest('[data-setting]');
      if (!el || !container.contains(el)) return;
      var id = el.dataset.setting;
      if (el.classList.contains('seg-opt')) {
        setDraft(id, el.dataset.value);
        var group = el.parentElement;
        qa('.seg-opt', group).forEach(function (b) { var on = b === el; b.classList.toggle('is-on', on); b.setAttribute('aria-checked', String(on)); });
        if (/Engine$/.test(id)) { var y = window.scrollY; renderSettingsBody(container); window.scrollTo(0, y); }
        return;
      }
      if (el.type === 'checkbox') return setDraft(id, el.checked);
      if (el.type === 'range') { var out = q('[data-out="' + id + '"]', container); if (out) out.textContent = Math.round(Number(el.value) * 100) + '%'; return setDraft(id, Number(el.value)); }
      if (el.tagName === 'TEXTAREA') { var count = q('[data-count="' + id + '"]', container), f = fieldById(id); if (count) count.textContent = el.value.length + (f && f.maxLength ? ' / ' + f.maxLength : '') + ' 字'; }
      setDraft(id, el.value);
    };
    var onClick = function (ev) { if (ev.target.closest('.seg-opt')) onChange(ev); };
    container.addEventListener('input', onChange);
    container.addEventListener('click', onClick);
    setViewActions('<button type="button" class="btn btn-ghost btn-small" data-act="settings-reload">刷新</button>');
    return function () { container.removeEventListener('input', onChange); container.removeEventListener('click', onClick); };
  }

  async function saveSettings() {
    var ids = dirtyIds();
    if (!ids.length || settingsState.saving) return;
    var fields = allFields(), bySource = {}, problems = [];
    ids.forEach(function (id) {
      var f = fields.find(function (x) { return x.id === id; });
      if (!f) return;
      try { (bySource[f.source] = bySource[f.source] || {})[f.key] = f.api ? f.api(settingsState.draft[id]) : settingsState.draft[id]; }
      catch (error) { problems.push(error.message); }
    });
    if (problems.length) { toast(problems[0], 'error'); return; }
    var meta = settingsState.meta;
    var requests = [];
    if (bySource.behavior) requests.push(['behavior', function () { return api('behavior', { method: 'POST', body: bySource.behavior }); }]);
    if (bySource.runtime) requests.push(['runtime', function () {
      return api('runtime', { method: 'POST', body: { mode: settingValue('runtime.mode') } });
    }]);
    if (bySource.allow) requests.push(['allow', function () {
      return api('allow', { method: 'POST', body: { groups: parseList(settingValue('allow.groups')), denyUsers: parseList(settingValue('allow.denyUsers')),
        allowAllWhenEmpty: settingValue('allow.allowAllWhenEmpty') === true, commandsWithoutMention: settingValue('allow.commandsWithoutMention') === true } });
    }]);
    if (bySource.companion) requests.push(['companion', function () {
      var settings = {};
      companionFields().forEach(function (f) { var v = settingValue(f.id); settings[f.key] = f.api ? f.api(v) : (v === true || v === 'true'); });
      if (settings.followupTtlMinutes !== undefined && settings.followupTtlMinutes <= settings.followupDelayMinutes) throw new Error('回访有效期必须大于等待时间');
      return api('companion', { method: 'POST', body: { revision: (meta.companion || {}).revision, settings: settings } });
    }]);
    if (bySource.autonomy) requests.push(['autonomy', function () { return api('autonomy', { method: 'POST', body: bySource.autonomy }); }]);
    if (bySource.persona) requests.push(['persona', function () { return api('persona', { method: 'POST', body: { text: bySource.persona.text } }); }]);
    settingsState.saving = true; settingsState.errors = {}; settingsState.notices = {};
    refreshSettingsChrome();
    var saved = [], failed = [];
    for (var i = 0; i < requests.length; i++) {
      var source = requests[i][0];
      try {
        var result = await requests[i][1]();
        saved.push(source);
        if (source === 'persona') settingsState.notices.persona = '已保存 ' + fmtNum(result && result.bytes) + ' 字节' + (result && result.note ? '：' + result.note : '');
        if (source === 'behavior' && result && result.applyEffort) settingsState.notices.behavior = 'DSH 思考强度已应用到 ' + result.applyEffort.applied + ' 个会话（失败 ' + result.applyEffort.failed + '）';
      }
      catch (error) { failed.push(source); settingsState.errors[source] = '保存失败：' + String(error && error.message ? error.message : error); }
    }
    fields.forEach(function (f) { if (saved.indexOf(f.source) >= 0) delete settingsState.draft[f.id]; });
    settingsState.saving = false;
    var keep = settingsState.draft;
    await loadSettings();
    settingsState.draft = keep;
    Object.keys(keep).forEach(function (id) { if (sameValue(keep[id], settingsState.base[id])) delete keep[id]; });
    var container = q('#view');
    if (container && container.dataset.view === 'settings') renderSettingsBody(container);
    var label = { behavior: '模型与行为', runtime: '运行模式', allow: '接管范围', companion: '陪伴配置', autonomy: '自主行为', persona: '人格' };
    if (failed.length) toast(failed.map(function (s) { return label[s]; }).join('、') + ' 保存失败，修改已保留；其它已生效', 'error');
    else toast('已保存并即时生效（' + saved.map(function (s) { return label[s]; }).join('、') + '）', 'ok');
  }
  ACTIONS['save-settings'] = saveSettings;
  ACTIONS['settings-revert'] = async function () {
    settingsState.draft = {}; settingsState.errors = {};
    var container = q('#view'); if (container) renderSettingsBody(container);
    toast('已撤销未保存的修改', 'ok');
  };
  ACTIONS['settings-reload'] = async function () {
    await loadSettings();
    var container = q('#view'); if (container) renderSettingsBody(container);
    toast(dirtyIds().length ? '已刷新，未保存的修改仍保留' : '已刷新', 'ok');
  };
  async function sendClaudeKey(apiKey) {
    var result = await api('claude/credentials', { method: 'POST', body: { apiKey: apiKey } });
    if (settingsState.meta.behavior) settingsState.meta.behavior.claude = result.claude;
    var container = q('#view'); if (container && container.dataset.view === 'settings') renderSettingsBody(container);
    return result.claude || {};
  }
  ACTIONS['claude-key-save'] = async function () {
    var input = q('#claude-key'), value = input ? input.value.trim() : '';
    if (!value) { toast('先粘贴 API 密钥', 'error'); return; }
    if (input) input.value = '';
    var status = await sendClaudeKey(value);
    toast('Claude API 密钥已保存（' + (status.apiKey && status.apiKey.hint || '已脱敏') + '）', 'ok');
  };
  ACTIONS['claude-key-clear'] = async function () {
    var ok = await confirmAction({ title: '清除 Claude API 密钥？', body: '清除后“自动”调用方式会改用本机订阅。', confirmLabel: '清除' });
    if (!ok) return;
    await sendClaudeKey('');
    toast('已清除 Claude API 密钥', 'ok');
  };
  async function sendGeminiKey(apiKey) {
    var result = await api('gemini/credentials', { method: 'POST', body: { apiKey: apiKey } });
    if (settingsState.meta.behavior && result.gemini) settingsState.meta.behavior.gemini = result.gemini;
    var container = q('#view'); if (container && container.dataset.view === 'settings') renderSettingsBody(container);
    return result.gemini || {};
  }
  ACTIONS['gemini-key-save'] = async function () {
    var input = q('#gemini-key'), value = input ? input.value.trim() : '';
    if (!value) { toast('先粘贴 Gemini API 密钥', 'error'); return; }
    if (input) input.value = '';
    var status = await sendGeminiKey(value);
    toast('Gemini API 密钥已保存（' + (status.apiKey && status.apiKey.hint || '已脱敏') + '）', 'ok');
  };
  ACTIONS['gemini-key-clear'] = async function () {
    var ok = await confirmAction({ title: '清除 Gemini API 密钥？', body: '清除后“自动”调用方式会改用本机 Antigravity 订阅。', confirmLabel: '清除' });
    if (!ok) return;
    await sendGeminiKey('');
    toast('已清除 Gemini API 密钥', 'ok');
  };
  ACTIONS['gemini-quota-refresh'] = async function () {
    toast('正在刷新 Antigravity 订阅额度…', 'info');
    var result = await api('gemini/quota', { method: 'POST', body: {} });
    if (settingsState.meta.behavior && result.gemini) settingsState.meta.behavior.gemini = result.gemini;
    var container = q('#view'); if (container && container.dataset.view === 'settings') renderSettingsBody(container);
    toast(result.gemini && result.gemini.subscriptionLimit ? '已刷新 Antigravity 订阅额度' : '暂时未获取到 Antigravity 额度', result.gemini && result.gemini.subscriptionLimit ? 'ok' : 'error');
  };
  ACTIONS['gemini-usage-reset'] = async function () {
    var ok = await confirmAction({ title: '清零本期 Gemini API 用量统计？', body: '清零后若之前因到达限额而回退到 Antigravity，将会恢复使用 Gemini API。', confirmLabel: '清零' });
    if (!ok) return;
    var result = await api('gemini/usage/reset', { method: 'POST', body: {} });
    if (settingsState.meta.behavior && result.gemini) settingsState.meta.behavior.gemini = result.gemini;
    var container = q('#view'); if (container && container.dataset.view === 'settings') renderSettingsBody(container);
    toast('已清零本期 Gemini API 用量统计', 'ok');
  };
  window.addEventListener('beforeunload', function (ev) { if (dirtyIds().length) { ev.preventDefault(); ev.returnValue = ''; } });

  VIEWS.overview = viewOverview;
  VIEWS.settings = viewSettings;
  VIEWS.sessions = viewSessions;
  VIEWS.chat = viewChat;
  VIEWS.context = viewContext;
  VIEWS.social = viewSocial;
  VIEWS.autonomy = viewAutonomy;
  VIEWS.memory = viewMemory;
  VIEWS.initiative = viewInitiative;
  VIEWS.stickers = viewStickers;
  VIEWS.kb = viewKb;
  VIEWS.approvals = viewApprovals;
  VIEWS.system = viewSystem;
  VIEWS.usage = viewUsage;
  VIEWS.turns = viewTurns;
  VIEWS.audit = viewAudit;

  /* ------------------------------------------------------------------ action handlers (existing mutations only) */
  function fieldValue(selector) {
    var el = q(selector);
    return el ? el.value : '';
  }

  function splitList(value) {
    return String(value || '').split(/[\s,，、]+/).map(function (v) { return v.trim(); }).filter(Boolean);
  }

  ACTIONS['context-kind'] = async function (btn) {
    var kind = btn.dataset.kind;
    if (kind !== 'chat' && kind !== 'intent' && kind !== 'social') return;
    state.contextKind = kind;
    await render();
  };

  ACTIONS['reset-session'] = async function (btn) {
    var key = btn.dataset.key;
    if (!KEY_RE.test(String(key || ''))) { toast('会话 key 形态非法，已拒绝', 'error'); return; }
    var okd = await confirmAction({
      title: '重置会话映射',
      body: '确定重置 ' + key + ' ？\n\nDSH 侧会归档旧会话映射；下一条消息会新建会话。该操作只影响这一个会话，不会触发模型调用、压缩或其它会话。',
      confirmLabel: '重置该会话',
      danger: true,
    });
    if (!okd) return;
    var result = await api('sessions/reset', { method: 'POST', body: { key: key } });
    var report = result && result.retired;
    var retired = report === true || (report && typeof report === 'object' && report.retired === true);
    var absent = report === false || (report && report.reason === 'no-session');
    toast(retired ? '已重置 ' + key : (absent ? '该会话没有映射，无需重置' : '重置未完成，请查看运行状态后重试'), retired || absent ? 'ok' : 'warn');
    await render();
  };

  ACTIONS['autonomy-toggle']=async function(btn){
    await api('autonomy',{method:'POST',body:{enabled:btn.dataset.enabled!=='true'}});toast('自主行为设置已保存','ok');await render();
  };
  ACTIONS['autonomy-resume-field']=async function(btn){
    var body=btn.dataset.field==='signature'?{resumeSignature:true}:{resumeQzone:true};
    await api('autonomy',{method:'POST',body:body});toast('已恢复该字段的自主策略','ok');await render();
  };
  async function doStickerSearch() {
    var box = q('#sk-results');
    if (!box) return;
    var query = fieldValue('#sk-query');
    box.innerHTML = loadingHtml('检索中');
    try {
      var result = await api('stickers/search?q=' + encodeURIComponent(query));
      if (!q('#sk-results')) return;
      var results = asArray(result.results);
      box.innerHTML = results.length ? '<div class="memory-list">' + results.map(function (r) {
        return '<div class="memory-item"><div class="memory-item-head"><b class="mono">' + esc(r.id) + '</b>' +
          (asArray(r.tags).length ? tagList(r.tags) : '') + badge('score ' + esc(String(r.score)), 'info') + '</div>' +
          (r.desc ? '<div class="memory-meta">' + esc(r.desc) + '</div>' : '') + '</div>';
      }).join('') + '</div>' : emptyState('无匹配', '换个描述试试；也可以在 stickers/ 目录加图片或写 manifest.json 标签。');
    } catch (err) {
      if (!q('#sk-results')) return;
      box.innerHTML = errorState('sticker-search', String(err && err.message ? err.message : err));
      registerRetry('sticker-search', doStickerSearch);
    }
  }
  ACTIONS['sticker-search'] = doStickerSearch;

  function stickerCard(id) {
    return qa('[data-sticker-card]').find(function (card) { return card.dataset.id === id; });
  }

  ACTIONS['sticker-page'] = async function (btn) {
    var page = Number(btn.dataset.page);
    if (!Number.isSafeInteger(page) || page < 0) return;
    state.stickerPage = page;
    if (q('#sk-gallery')) await loadStickerGallery({ scrollTop: true });
    else await render();
  };

  function stickerResetPageAndLoad() {
    state.stickerPage = 0;
    return loadStickerGallery();
  }

  ACTIONS['sticker-type'] = async function (btn) {
    state.sticker.type = ['static', 'anim'].indexOf(btn.dataset.type) >= 0 ? btn.dataset.type : 'all';
    await stickerResetPageAndLoad();
  };

  ACTIONS['sticker-only'] = async function (btn) {
    var key = btn.dataset.only === 'recent' ? 'recent' : 'fav';
    state.sticker[key] = !state.sticker[key];
    await stickerResetPageAndLoad();
  };

  ACTIONS['sticker-view'] = async function (btn) {
    var mode = btn.dataset.mode === 'detail' ? 'detail' : 'compact';
    if (mode === state.sticker.view) return;
    var firstIndex = state.stickerPage * (state.sticker.view === 'compact' ? 96 : 48);
    state.sticker.view = mode;
    try { localStorage.setItem(STICKER_VIEW_KEY, mode); } catch (cause) { /* ignore */ }
    state.stickerPage = Math.floor(firstIndex / (mode === 'compact' ? 96 : 48));
    await loadStickerGallery();
  };

  ACTIONS['sticker-copy'] = async function (btn) { await stickerCopy(stickerById(btn.dataset.id)); };
  ACTIONS['sticker-download'] = async function (btn) { stickerDownload(stickerById(btn.dataset.id)); };

  ACTIONS['sticker-open'] = async function (btn) {
    var index = asArray(state.sticker.items).findIndex(function (it) { return it.id === btn.dataset.id; });
    if (index >= 0) stickerLightboxShow(index);
  };

  ACTIONS['sticker-fav'] = async function (btn) {
    var it = stickerById(btn.dataset.id);
    if (!it) return;
    var on = !it.fav;
    await api('stickers/prefs', { method: 'POST', body: { op: 'fav', id: it.id, on: on } });
    it.fav = on;
    qa('[data-act="sticker-fav"]').forEach(function (b) {
      if (b.dataset.id !== it.id) return;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.classList.toggle('is-on', on);
      b.title = on ? '取消收藏' : '收藏';
      if (b.closest('#sk-lightbox')) b.textContent = on ? '★ 已收藏' : '☆ 收藏';
    });
    var cardEl = stickerCard(it.id);
    var frame = cardEl && cardEl.classList.contains('is-compact') ? cardEl.querySelector('.sticker-thumb-frame') : null;
    if (frame) {
      var dot = frame.querySelector('.sk-fav-dot');
      if (on && !dot) frame.insertAdjacentHTML('beforeend', '<span class="sk-fav-dot" aria-label="已收藏"></span>');
      if (!on && dot) dot.remove();
    }
    toast(on ? '已收藏 ' + it.id : '已取消收藏 ' + it.id, 'ok');
    if (state.sticker.fav && !on && !(q('#sk-lightbox') && q('#sk-lightbox').open)) await loadStickerGallery({ quiet: true });
  };

  ACTIONS['sticker-lb-close'] = async function () {
    var dialog = q('#sk-lightbox');
    if (dialog && dialog.open) dialog.close();
  };

  ACTIONS['sticker-lb-step'] = async function (btn) { await stickerLightboxStep(Number(btn.dataset.step) < 0 ? -1 : 1); };

  ACTIONS['sticker-lb-tags'] = async function (btn) {
    var it = stickerById(btn.dataset.id);
    if (!it) return;
    var input = q('#sk-lb-tags');
    var tags = splitList(input ? input.value : '');
    var result = await api('stickers/tags', { method: 'POST', body: { id: it.id, tags: tags } });
    it.tags = asArray((result && result.sticker && result.sticker.tags) || tags);
    var cardEl = stickerCard(it.id);
    var list = cardEl && cardEl.querySelector('[data-sticker-tags-list]');
    if (list) list.innerHTML = stickerTagsHtml(it.tags);
    var cardInput = cardEl && cardEl.querySelector('[data-sticker-tags-input]');
    if (cardInput) cardInput.value = it.tags.join(', ');
    stickerLightboxShow(state.sticker.lbIndex || 0);
    toast('标签已更新：' + it.id + ' → ' + it.tags.join('/'), 'ok');
  };

  ACTIONS['sticker-tags'] = async function (btn) {
    var card = stickerCard(btn.dataset.id);
    if (!card) return;
    var editor = card.querySelector('[data-sticker-editor]');
    if (!editor) return;
    editor.hidden = !editor.hidden;
    if (!editor.hidden) {
      var input = editor.querySelector('[data-sticker-tags-input]');
      if (input) input.focus();
    }
  };

  ACTIONS['sticker-tags-save'] = async function (btn) {
    var id = btn.dataset.id;
    var card = stickerCard(id);
    if (!card) return;
    var input = card.querySelector('[data-sticker-tags-input]');
    var tags = splitList(input ? input.value : '');
    var result = await api('stickers/tags', { method: 'POST', body: { id: id, tags: tags } });
    var updated = (result && result.sticker) || { id: id, tags: tags };
    var list = card.querySelector('[data-sticker-tags-list]');
    if (list) list.innerHTML = asArray(updated.tags).length ? asArray(updated.tags).map(function (t) { return '<span class="tag-chip">' + esc(t) + '</span>'; }).join('') : '<span class="dim">无标签</span>';
    var editor = card.querySelector('[data-sticker-editor]');
    if (editor) editor.hidden = true;
    var known = stickerById(id);
    if (known) known.tags = asArray(updated.tags);
    toast('标签已更新：' + id + ' → ' + asArray(updated.tags).join('/'), 'ok');
  };

  ACTIONS['sticker-send'] = async function () {
    var key = fieldValue('#sk-key');
    var id = fieldValue('#sk-id').trim();
    if (!KEY_RE.test(key) || !id) { toast('需要合法的目标会话 key 与表情 id', 'error'); return; }
    var okd = await confirmAction({
      title: '发送表情到 QQ 会话',
      body: '确定把表情 ' + id + ' 发送到 ' + key + ' ？\n\n这是真实发送动作（浏览器验收中由假通道记录，不会触达 QQ）。',
      confirmLabel: '发送',
      danger: false,
    });
    if (!okd) return;
    var result = await api('stickers/send', { method: 'POST', body: { key: key, id: id } });
    toast('已发送表情 ' + ((result && result.id) || id), 'ok');
  };

  async function doKbSearch() {
    var box = q('#kb-results');
    if (!box) return;
    var query = fieldValue('#kb-q');
    box.innerHTML = loadingHtml('检索中');
    try {
      var result = await api('kb/search?q=' + encodeURIComponent(query));
      if (!q('#kb-results')) return;
      var results = asArray(result.results);
      box.innerHTML = results.length ? '<div class="memory-list">' + results.map(function (r) {
        return '<div class="memory-item"><div class="memory-item-head"><b>' + esc(r.term) + '</b>' +
          (asArray(r.aliases).length ? '<span class="dim">' + esc(asArray(r.aliases).join('/')) + '</span>' : '') +
          badge('score ' + esc(String(r.score)), 'info') + '</div>' +
          '<div class="memory-text">' + esc(r.definition) + '</div>' +
          (r.category ? '<div class="memory-meta">' + esc(r.category) + '</div>' : '') + '</div>';
      }).join('') + '</div>' : emptyState('没有命中词条', '换个说法，或先新增词条。');
    } catch (err) {
      if (!q('#kb-results')) return;
      box.innerHTML = errorState('kb-search', String(err && err.message ? err.message : err));
      registerRetry('kb-search', doKbSearch);
    }
  }
  ACTIONS['kb-search'] = doKbSearch;

  ACTIONS['kb-add'] = async function () {
    var term = fieldValue('#kb-term').trim();
    var definition = fieldValue('#kb-def').trim();
    if (!term || !definition) { toast('term 和 definition 都要填', 'error'); return; }
    var payload = {
      term: term,
      definition: definition,
      aliases: splitList(fieldValue('#kb-alias')),
      tags: splitList(fieldValue('#kb-tags')),
      category: fieldValue('#kb-cat').trim(),
    };
    var result = await api('kb/add', { method: 'POST', body: payload });
    toast((result && result.added ? '已新增' : '已合并') + '词条：' + ((result && result.entry && result.entry.term) || term), 'ok');
    await render();
  };

  ACTIONS['kb-del'] = async function (btn) {
    var id = btn.dataset.id;
    var row = q('[data-kb-row][data-id="' + id + '"]');
    var term = row ? (row.querySelector('b') || {}).textContent || '' : '';
    var okd = await confirmAction({
      title: '删除知识词条',
      body: '确定删除词条 ' + id + (term ? '（' + term + '）' : '') + ' ？\n\n删除后模型检索不再使用该词条。',
      confirmLabel: '删除词条',
      danger: true,
    });
    if (!okd) return;
    await api('kb/delete', { method: 'POST', body: { id: id } });
    toast('已删除词条 ' + id, 'ok');
    await render();
  };

  async function loadMemoryResults() {
    var box = q('[data-memory-results]');
    if (!box) return;
    var key = fieldValue('#skm-key').trim();
    var userId = fieldValue('#skm-user').trim();
    if (!KEY_RE.test(key) || !USER_RE.test(userId)) { toast('需要合法 key 与 userId（范围必填）', 'error'); return; }
    box.innerHTML = loadingHtml('读取中');
    try {
      var result = await api('social/memory?key=' + encodeURIComponent(key) + '&userId=' + encodeURIComponent(userId));
      if (!q('[data-memory-results]')) return;
      box.innerHTML = renderMemoryResults(result);
    } catch (err) {
      if (!q('[data-memory-results]')) return;
      box.innerHTML = errorState('social-memory', String(err && err.message ? err.message : err));
      registerRetry('social-memory', loadMemoryResults);
    }
  }
  ACTIONS['social-search'] = loadMemoryResults;

  ACTIONS['social-relationship'] = async function () {
    var box = q('[data-relationship-results]');
    if (!box) return;
    var key = fieldValue('#skm-key').trim();
    var userId = fieldValue('#skm-user').trim();
    if (!KEY_RE.test(key) || !USER_RE.test(userId)) { toast('需要合法 key 与 userId（范围必填）', 'error'); return; }
    box.innerHTML = loadingHtml('读取中');
    try {
      var result = await api('social/relationship?key=' + encodeURIComponent(key) + '&userId=' + encodeURIComponent(userId));
      if (!q('[data-relationship-results]')) return;
      box.innerHTML = renderRelationshipResults(result);
    } catch (err) {
      if (!q('[data-relationship-results]')) return;
      box.innerHTML = errorState('social-relationship', String(err && err.message ? err.message : err));
      registerRetry('social-relationship', ACTIONS['social-relationship']);
    }
  };

  function showSocialOutcome(result, label, expectedStatus) {
    if (result && result.code === 'CORRECTION_TARGET_REQUIRED') { toast('存在多条偏好，尚未修改。请填写要更正的记忆编号。', 'warn'); return; }
    if (!result || result.ok === false || result.status === 'denied' || result.status === 'rejected' || result.status === 'not-found') {
      throw new Error(label + '未执行或被拒绝' + (result && result.code ? '（' + result.code + '）' : ''));
    }
    if (result.status !== expectedStatus) {
      toast(label + '结果待确认，请刷新成员记忆核对。', 'warn');
      return;
    }
    var persisted = result.persisted === true || result.durable === true;
    var message = label + (persisted ? '已保存' : '已处理，但尚未持久化');
    var cleanup = result.cleanup;
    var deferred = Boolean(cleanup && (cleanup.deferred || cleanup.error)) || Boolean(result.sessionInvalidation && !result.acked && !(cleanup && cleanup.acked));
    if (deferred) message += '；历史上下文清理待完成';
    toast(message, persisted && !deferred ? 'ok' : 'warn');
  }

  ACTIONS['social-correct'] = async function () {
    var key = fieldValue('#skm-key').trim();
    var userId = fieldValue('#skm-user').trim();
    var text = fieldValue('#skm-correct').trim();
    if (!KEY_RE.test(key) || !USER_RE.test(userId) || !text) { toast('更正需要合法 key / userId / 文本', 'error'); return; }
    var body = { key: key, userId: userId, text: text };
    var factId = fieldValue('#skm-fact-id').trim();
    if (factId) body.factId = factId;
    var result = await api('social/correct', { method: 'POST', body: body });
    showSocialOutcome(result, '更正', 'corrected');
    await loadMemoryResults();
  };

  ACTIONS['social-forget'] = async function () {
    var key = fieldValue('#skm-key').trim();
    var userId = fieldValue('#skm-user').trim();
    if (!KEY_RE.test(key) || !USER_RE.test(userId)) { toast('遗忘需要合法 key 与 userId', 'error'); return; }
    var okd = await confirmAction({
      title: '遗忘成员范围记忆',
      body: '确定遗忘该成员在此范围的记忆？\n\n会话：' + key + '\n成员：' + userId + '\n\n衍生内容同步失效；远程 DSH 会话历史不承诺物理删除。',
      confirmLabel: '遗忘该范围',
      danger: true,
    });
    if (!okd) return;
    var result = await api('social/forget', { method: 'POST', body: { key: key, userId: userId, all: true, reason: 'operator-console' } });
    showSocialOutcome(result, '遗忘', 'forgotten');
    await loadMemoryResults();
  };

  ACTIONS['social-feedback'] = async function () {
    var key = fieldValue('#skm-key').trim();
    var userId = fieldValue('#skm-user').trim();
    var hint = fieldValue('#skm-feedback').trim();
    var scope = fieldValue('#skm-scope') || 'member';
    if (!KEY_RE.test(key) || !USER_RE.test(userId) || !hint) { toast('反馈需要合法 key / userId / 内容', 'error'); return; }
    await api('social/feedback', { method: 'POST', body: { key: key, userId: userId, scope: scope, hint: hint, source: 'operator-console', by: 'operator' } });
    toast('反馈已记录，只影响该范围后续表达（不改变权限）', 'ok');
  };

  /* ------------------------------------------------------------------ global wiring */
  function toggleAuditItem(item) {
    var data = item.querySelector('.audit-data');
    if (!data) return;
    data.hidden = !data.hidden;
    item.setAttribute('aria-expanded', data.hidden ? 'false' : 'true');
  }

  async function onDocumentClick(ev) {
    var target = ev.target;
    if (!target || !target.closest) return;
    var navLink = target.closest('a.nav-link, a[data-view]');
    if (navLink) { closeDrawer(); return; }
    var chatLink = target.closest('[data-chat-link]');
    if (chatLink) {
      try { localStorage.setItem(CHAT_KEY, chatLink.dataset.chatLink); } catch (cause) { /* ignore */ }
      return;
    }
    var actBtn = target.closest('[data-act]');
    if (actBtn) {
      ev.preventDefault();
      await runAction(actBtn);
      return;
    }
    if (target.id === 'sk-lightbox') { target.close(); return; } // 点遮罩关闭
    var stickerImg = target.closest('img[data-sticker-thumb]');
    if (stickerImg && !stickerImg.closest('#sk-lightbox')) {
      var clicked = stickerById(stickerImg.dataset.id);
      if (!clicked) return;
      // 斗图视图：单击即发送准备（静图复制 / 动图下载）；管理视图：单击看大图
      if (state.sticker.view === 'compact') {
        if (clicked.anim) stickerDownload(clicked); else await stickerCopy(clicked);
      } else {
        stickerLightboxShow(asArray(state.sticker.items).indexOf(clicked));
      }
      return;
    }
    var retryBtn = target.closest('[data-retry]');
    if (retryBtn) {
      ev.preventDefault();
      var scope = retryBtn.dataset.scope;
      var handler = retryHandlers.get(scope);
      if (!handler) return;
      retryBtn.disabled = true;
      try { await handler(); } catch (err) { toast('重试失败：' + String(err && err.message ? err.message : err), 'error'); }
      finally { if (retryBtn.isConnected) retryBtn.disabled = false; }
      return;
    }
    var auditItem = target.closest('.audit-item[data-expandable]');
    if (auditItem) toggleAuditItem(auditItem);
  }

  function onDocumentChange(ev) {
    var target = ev.target;
    if (!target || !target.id) return;
    if (target.id === 'chat-key' && KEY_RE.test(target.value)) {
      try { localStorage.setItem(CHAT_KEY, target.value); } catch (cause) { /* ignore */ }
      render();
    } else if (target.id === 'context-key' && KEY_RE.test(target.value)) {
      try { localStorage.setItem(CHAT_KEY, target.value); } catch (cause) { /* ignore */ }
      render();
    } else if (target.id === 'sk-tag') {
      state.sticker.tag = String(target.value || '');
      state.stickerPage = 0;
      loadStickerGallery();
    } else if (target.id === 'audit-limit') {
      state.auditLimit = Number(target.value) || 100;
      render();
    }
  }

  function onDocumentInput(ev) {
    var target = ev.target;
    if (!target || !target.id) return;
    if (target.id === 'sk-q') {
      clearTimeout(state.sticker.searchTimer);
      var value = String(target.value || '').trim();
      state.sticker.searchTimer = setTimeout(function () {
        if (value === state.sticker.q) return;
        state.sticker.q = value;
        state.stickerPage = 0;
        loadStickerGallery();
      }, 250);
      return;
    }
    if (target.id === 'turns-filter' || target.id === 'turns-action-filter') renderTurnsList();
    else if (target.id === 'audit-filter') renderAuditList();
  }

  function onStickerKeydown(ev) {
    var lb = q('#sk-lightbox');
    if (lb && lb.open) {
      var typing = ev.target && (ev.target.tagName === 'INPUT' || ev.target.tagName === 'TEXTAREA');
      if (!typing && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) {
        ev.preventDefault();
        stickerLightboxStep(ev.key === 'ArrowLeft' ? -1 : 1);
        return true;
      }
      if (typing && ev.key === 'Enter' && ev.target.id === 'sk-lb-tags') {
        ev.preventDefault();
        var save = q('[data-act="sticker-lb-tags"]', lb);
        if (save) runAction(save);
        return true;
      }
      return false; // Esc 由 <dialog> 原生关闭
    }
    var search = q('#sk-q');
    if (!search) return false;
    if (ev.target === search && ev.key === 'Escape') {
      ev.preventDefault();
      clearTimeout(state.sticker.searchTimer);
      search.value = '';
      search.blur();
      if (state.sticker.q) { state.sticker.q = ''; state.stickerPage = 0; loadStickerGallery(); }
      return true;
    }
    if (ev.target === search && ev.key === 'Enter') {
      ev.preventDefault();
      clearTimeout(state.sticker.searchTimer);
      state.sticker.q = String(search.value || '').trim();
      state.stickerPage = 0;
      loadStickerGallery();
      return true;
    }
    var editable = ev.target && (ev.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(ev.target.tagName || ''));
    if (ev.key === '/' && !editable && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      ev.preventDefault();
      search.focus();
      search.select();
      return true;
    }
    return false;
  }

  function onDocumentKeydown(ev) {
    if (onStickerKeydown(ev)) return;
    if (ev.key === 'Escape') {
      closeDrawer();
      return;
    }
    var target = ev.target;
    if ((ev.key === 'Enter' || ev.key === ' ') && target && target.closest && target.classList && target.classList.contains('audit-item')) {
      ev.preventDefault();
      toggleAuditItem(target);
    }
  }

  function updateClock() {
    var el = q('#clock');
    if (!el) return;
    el.textContent = new Date().toLocaleString('zh-CN', {
      hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
  }

  function wireShell() {
    var navToggle = q('#nav-toggle');
    if (navToggle) navToggle.addEventListener('click', function () {
      var sidebar = q('#sidebar');
      setDrawer(!(sidebar && sidebar.dataset.open === 'true'));
    });
    var backdrop = q('#sidebar-backdrop');
    if (backdrop) backdrop.addEventListener('click', function () { setDrawer(false); });
    qa('[data-nav-section]').forEach(function (button) {
      button.addEventListener('click', function () {
        var list = document.getElementById(button.getAttribute('aria-controls'));
        var expanded = button.getAttribute('aria-expanded') !== 'true';
        button.setAttribute('aria-expanded', String(expanded));
        if (list) list.hidden = !expanded;
      });
    });
    var themeBtn = q('#theme-toggle');
    if (themeBtn) themeBtn.addEventListener('click', toggleTheme);
    var authForm = q('#auth-form');
    if (authForm) authForm.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var input = q('#auth-token');
      var value = input ? input.value.trim() : '';
      if (!value) { toast('请输入控制台令牌', 'error'); return; }
      setToken(value);
      hideAuthPanel();
      toast('已更新令牌，重新加载数据', 'ok');
      render();
    });
    var cancelBtn = q('#confirm-cancel');
    if (cancelBtn) cancelBtn.addEventListener('click', function (ev) {
      ev.preventDefault();
      var dialog = q('#confirm-dialog');
      if (dialog) dialog.close('cancel');
    });
    document.addEventListener('click', onDocumentClick);
    document.addEventListener('change', onDocumentChange);
    document.addEventListener('input', onDocumentInput);
    document.addEventListener('keydown', onDocumentKeydown);
    document.addEventListener('dragstart', onStickerDragStart);
    document.addEventListener('error', onStickerImgError, true); // 图片 error 不冒泡，用捕获
    document.addEventListener('visibilitychange', onStickerVisibility);
    window.addEventListener('hashchange', function () { render(); });
    updateClock();
    setInterval(updateClock, 30000);
  }

  function boot() {
    NAV = collectNav();
    initTheme();
    state.token = resolveToken();
    if (!state.token) showAuthPanel('未找到控制台令牌：URL 的 ?token= 参数与 localStorage 都没有值。输入当前令牌后即可加载数据。');
    else hideAuthPanel();
    wireShell();
    state.booted = true;
    render();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
