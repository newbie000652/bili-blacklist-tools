// ==UserScript==
// @name         B站评论关键词自动拉黑
// @namespace    https://github.com/newbie000652/bili-blacklist-tools
// @version      1.1.0
// @description  浏览任意 B 站视频时，自动把评论区（含楼中楼）命中关键词的评论作者加入 B 站官方黑名单
// @author       newbie000652
// @license      MIT
// @updateURL    https://raw.githubusercontent.com/newbie000652/bili-blacklist-tools/main/bili_comment_keyword_blocker.user.js
// @downloadURL  https://raw.githubusercontent.com/newbie000652/bili-blacklist-tools/main/bili_comment_keyword_blocker.user.js
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/list/*
// @match        https://www.bilibili.com/bangumi/play/*
// @match        https://www.bilibili.com/cheese/play/*
// @match        https://www.bilibili.com/medialist/play/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

/*
 * 工作原理
 *   1. 在 document-start 阶段接管页面的 fetch / XMLHttpRequest，只旁路读取评论接口响应
 *      （x/v2/reply、x/v2/reply/wbi/main、x/v2/reply/reply），不改动页面拿到的数据；
 *   2. 从响应里的 member.mid / content.message 提取「评论正文 + 楼中楼」，
 *      因此匹配范围不含视频标题、UP 主名称；
 *   3. 命中关键词后按顺序、限速调用 https://api.bilibili.com/x/relation/modify
 *      （fid=UID, act=5, csrf=bili_jct），把作者加入 B 站官方黑名单；
 *   4. 面板里可查看日志、撤销误拉黑、导出记录（兼容本仓库合并工具的 simplified 格式）。
 *
 * 安全说明
 *   - 命中即拉黑，没有二次确认。请先写少量精确关键词，必要时先开「试运行」。
 *   - 每次拉黑都会占用 B 站黑名单名额（上限 500），未登录时不会发请求。
 *   - 「每页最多拉黑」默认 20，用来兜住误配的宽泛关键词。
 */

(function () {
  'use strict';

  /* ==================== 常量 ==================== */

  const VERSION = '1.1.0';
  const PREFIX = '[B站关键词拉黑]';
  const MODIFY_API = 'https://api.bilibili.com/x/relation/modify';
  const MAX_LOG = 100;
  const MAX_RECENT = 800;
  const MAX_BLOCKED_STORE = 2000;
  const MAX_HIT_KEYS = 3000;

  const STORE_KEYS = {
    config: 'bkb:config:v1',
    blocked: 'bkb:blocked:v1',
    stats: 'bkb:stats:v1',
  };

  const DEFAULT_CONFIG = {
    enabled: true,
    dryRun: false,
    debug: false,
    keywords: '',
    whitelist: '',
    matchReplies: true,
    skipUp: true,
    ignoreCase: true,
    maxPerPage: 20,
    delayMs: 1200,
  };

  /* ==================== 工具函数 ==================== */

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function clampInt(value, min, max, fallback) {
    const num = Number.parseInt(value, 10);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, num));
  }

  function readCookie(name) {
    try {
      const match = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
      return match ? decodeURIComponent(match[1]) : '';
    } catch (e) {
      return '';
    }
  }

  function loadJSON(key, fallback) {
    try {
      const raw = window.localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed === null || parsed === undefined ? fallback : parsed;
    } catch (e) {
      return fallback;
    }
  }

  function saveJSON(key, value) {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch (e) {
      /* localStorage 不可用时静默降级为内存态 */
    }
  }

  function todayKey() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function formatTime(ts) {
    const d = new Date(ts);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
  }

  function formatDateTime(ts) {
    const d = new Date(ts);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') +
      ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
  }

  /** 去掉零宽字符并折叠空白，避免正则和子串匹配被排版字符干扰 */
  function normalizeText(input) {
    return String(input || '')
      .replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function truncate(text, max) {
    const value = String(text || '');
    return value.length > max ? value.slice(0, max) + '…' : value;
  }

  /* ==================== 运行时状态 ==================== */

  const state = {
    cfg: null,
    rules: [],
    ruleErrors: [],
    keywordWarnings: [],
    upUid: 0,
    selfUid: 0,
    paused: false,
    pauseReason: '',
    queue: [],
    queuedUids: new Set(),
    attemptedUids: new Set(),
    blocked: {},
    recent: [],
    seenRpids: new Set(),
    hitKeys: new Set(),
    log: [],
    stats: { date: '', count: 0, total: 0 },
    workerRunning: false,
    lastRequestAt: 0,
    pageBlocked: 0,
    capWarned: false,
    dryLogged: new Set(),
    notLoggedWarned: false,
    parsedPayloads: 0,
    parsedComments: 0,
    apiComments: 0,
    domParsed: 0,
    lastPayloadUrl: '',
    hookBroken: false,
  };

  let ui = {
    host: null,
    root: null,
    mask: null,
    badge: null,
    status: null,
    logEl: null,
    toastEl: null,
    toastTimer: 0,
    built: false,
  };

  /* ==================== 配置与关键词规则 ==================== */

  function normalizeConfig(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const cfg = Object.assign({}, DEFAULT_CONFIG, source);
    cfg.enabled = source.enabled !== false;
    cfg.dryRun = !!source.dryRun;
    cfg.debug = !!source.debug;
    cfg.matchReplies = source.matchReplies !== false;
    cfg.skipUp = source.skipUp !== false;
    cfg.ignoreCase = source.ignoreCase !== false;
    cfg.keywords = typeof source.keywords === 'string' ? source.keywords : '';
    cfg.whitelist = typeof source.whitelist === 'string' ? source.whitelist : '';
    cfg.maxPerPage = clampInt(source.maxPerPage, 1, 200, DEFAULT_CONFIG.maxPerPage);
    cfg.delayMs = clampInt(source.delayMs, 300, 30000, DEFAULT_CONFIG.delayMs);
    return cfg;
  }

  /**
   * 关键词语法：
   *   - 每行一个，空行与 # 开头的行忽略；
   *   - `re:` 开头按正则表达式解析（标志位默认 i，可在末尾写 /s 之类）；
   *   - 其余按普通子串匹配。
   * @returns {{rules: Array, errors: string[], warnings: string[]}}
   */
  function parseKeywords(text, ignoreCase) {
    const rules = [];
    const errors = [];
    const warnings = [];

    String(text || '').split(/\r?\n/).forEach((line, index) => {
      const raw = line.trim();
      if (!raw || raw.charAt(0) === '#') return;

      if (raw.slice(0, 3).toLowerCase() === 're:') {
        const body = raw.slice(3).trim();
        if (!body) return;
        // 支持 re:pattern 与 re:pattern/flags 两种写法
        let pattern = body;
        let flags = ignoreCase ? 'i' : '';
        const flagMatch = body.match(/^([\s\S]+)\/([a-z]*)$/);
        if (flagMatch && flagMatch[2]) {
          pattern = flagMatch[1];
          flags = flagMatch[2].replace(/[gy]/g, '');
          if (ignoreCase && flags.indexOf('i') === -1) flags += 'i';
        }
        try {
          rules.push({ kind: 'regex', src: raw, re: new RegExp(pattern, flags) });
        } catch (e) {
          errors.push('第 ' + (index + 1) + ' 行正则无法解析：' + raw);
        }
        return;
      }

      if (raw.length < 2) {
        warnings.push('关键词「' + raw + '」只有 1 个字符，可能命中大量用户');
      }
      rules.push({ kind: 'text', src: raw, re: null });
    });

    return { rules, errors, warnings };
  }

  function rebuildRules() {
    const result = parseKeywords(state.cfg.keywords, state.cfg.ignoreCase);
    state.rules = result.rules;
    state.ruleErrors = result.errors;
    state.keywordWarnings = result.warnings;
    state.hitKeys.clear();
    state.dryLogged.clear();
  }

  function parseWhitelist(text) {
    const uids = new Set();
    const matches = String(text || '').match(/\d{1,12}/g) || [];
    matches.forEach((item) => uids.add(Number(item)));
    return uids;
  }

  function isWhitelisted(uid) {
    return parseWhitelist(state.cfg.whitelist).has(uid);
  }

  /**
   * 对一段评论文本做关键词匹配。
   * @returns {{rule: Object, snippet: string}|null}
   */
  function matchText(text) {
    if (!text) return null;
    const normalized = normalizeText(text);
    if (!normalized) return null;
    const haystack = state.cfg.ignoreCase ? normalized.toLowerCase() : normalized;
    const capped = haystack.slice(0, 5000);

    for (let i = 0; i < state.rules.length; i++) {
      const rule = state.rules[i];
      if (rule.kind === 'text') {
        const needle = state.cfg.ignoreCase ? rule.src.toLowerCase() : rule.src;
        const index = capped.indexOf(needle);
        if (index !== -1) {
          return { rule, snippet: makeSnippet(normalized, index, needle.length) };
        }
        continue;
      }

      rule.re.lastIndex = 0;
      const match = rule.re.exec(capped);
      if (match) {
        const index = match.index;
        return { rule, snippet: makeSnippet(normalized, index, Math.max(1, match[0].length)) };
      }
    }
    return null;
  }

  function makeSnippet(text, index, length) {
    const start = Math.max(0, index - 12);
    const end = Math.min(text.length, index + length + 16);
    const prefix = start > 0 ? '…' : '';
    const suffix = end < text.length ? '…' : '';
    return prefix + text.slice(start, end) + suffix;
  }

  /* ==================== 登录态 / UP 主 ==================== */

  function refreshSelfUid() {
    const raw = readCookie('DedeUserID');
    const uid = Number(raw);
    state.selfUid = Number.isFinite(uid) && uid > 0 ? uid : 0;
    if (state.selfUid) state.notLoggedWarned = false;
    return state.selfUid;
  }

  function getUpUid() {
    if (state.upUid) return state.upUid;
    try {
      const initialState = window.__INITIAL_STATE__;
      const candidates = [
        initialState && initialState.videoData && initialState.videoData.owner && initialState.videoData.owner.mid,
        initialState && initialState.upData && initialState.upData.mid,
        initialState && initialState.epInfo && initialState.epInfo.upInfo && initialState.epInfo.upInfo.mid,
      ];
      for (let i = 0; i < candidates.length; i++) {
        const uid = Number(candidates[i]);
        if (Number.isFinite(uid) && uid > 0) {
          state.upUid = uid;
          break;
        }
      }
    } catch (e) {
      /* 忽略 */
    }
    return state.upUid;
  }

  /* ==================== 评论响应解析 ==================== */

  function isCommentListApi(url) {
    if (!url || typeof url !== 'string') return false;
    if (url.indexOf('/x/v2/reply') === -1) return false;
    return /\/x\/v2\/reply(\/wbi)?\/(main|reply)(\?|$)/.test(url) || /\/x\/v2\/reply(\?|$)/.test(url);
  }

  function pushCommentList(buckets, list) {
    if (Array.isArray(list) && list.length) buckets.push(list);
  }

  /**
   * 处理评论接口的响应体。主楼、置顶、热门、楼中楼、根评论都在这里归一化。
   */
  function handleCommentPayload(json, url) {
    if (!json || json.code !== 0 || !json.data) {
      if (state.cfg && state.cfg.debug) {
        console.info(PREFIX, '[debug] 评论响应无数据', url, 'code=', json && json.code);
      }
      return;
    }
    const data = json.data;
    state.parsedPayloads += 1;
    state.lastPayloadUrl = String(url || '').slice(0, 120);

    if (data.upper && Number(data.upper.mid) > 0) {
      state.upUid = Number(data.upper.mid);
    }

    const buckets = [];
    pushCommentList(buckets, data.replies);
    pushCommentList(buckets, data.top_replies);
    pushCommentList(buckets, data.hots);
    if (data.top && typeof data.top === 'object') buckets.push([data.top]);
    if (data.upper && data.upper.top && typeof data.upper.top === 'object') buckets.push([data.upper.top]);
    if (data.root && typeof data.root === 'object') buckets.push([data.root]);

    const before = state.parsedComments;
    for (let i = 0; i < buckets.length; i++) {
      const list = buckets[i];
      for (let j = 0; j < list.length; j++) {
        walkComment(list[j], 0);
      }
    }
    if (state.cfg && state.cfg.debug) {
      console.info(PREFIX, '[debug] 评论接口', state.lastPayloadUrl, '新增', state.parsedComments - before, '累计', state.parsedComments);
    }
    if (ui.status) renderStatus();
  }

  function walkComment(item, depth) {
    if (!item || typeof item !== 'object' || depth > 4) return;

    const uid = Number((item.member && item.member.mid) || item.mid || 0);
    const name = String((item.member && item.member.uname) || '');
    const text = String((item.content && item.content.message) || '');
    const rpid = String(item.rpid_str || item.rpid || '');

    if (uid > 0 && text) {
      const dedupeKey = rpid || (uid + ':' + text.slice(0, 48));
      if (!state.seenRpids.has(dedupeKey)) {
        rememberRpid(dedupeKey);
        state.parsedComments += 1;
        state.apiComments += 1;
        const entry = { uid, name, text, rpid };
        rememberRecent(entry);
        evaluateEntry(entry);
      }
    }

    if (state.cfg.matchReplies && Array.isArray(item.replies)) {
      for (let i = 0; i < item.replies.length; i++) {
        walkComment(item.replies[i], depth + 1);
      }
    }
  }

  function rememberRpid(key) {
    state.seenRpids.add(key);
    if (state.seenRpids.size > MAX_RECENT * 2) {
      // Set 迭代顺序即插入顺序，删掉最早的一半
      let removed = 0;
      const target = state.seenRpids.size - MAX_RECENT;
      for (const value of state.seenRpids) {
        state.seenRpids.delete(value);
        if (++removed >= target) break;
      }
    }
  }

  function rememberRecent(entry) {
    state.recent.push(entry);
    if (state.recent.length > MAX_RECENT) {
      state.recent.splice(0, state.recent.length - MAX_RECENT);
    }
  }

  /* ==================== 命中判定 ==================== */

  function canEvaluate() {
    return !!state.cfg && state.cfg.enabled && state.rules.length > 0 && !state.paused;
  }

  function evaluateEntry(entry) {
    if (!canEvaluate()) return;
    if (!entry || !entry.text || !(entry.uid > 0)) return;
    if (entry.uid === state.selfUid) return;

    const hit = matchText(entry.text);
    if (!hit) return;

    const key = (entry.rpid || entry.uid) + '::' + hit.rule.src;
    if (state.hitKeys.has(key)) return;
    if (state.cfg.debug) {
      console.info(PREFIX, '[debug] 命中', 'UID=' + entry.uid, '规则=' + hit.rule.src, '片段=' + hit.snippet);
    }

    if (state.cfg.skipUp && state.upUid && entry.uid === state.upUid) {
      state.hitKeys.add(key);
      pushLog({ status: 'skip', uid: entry.uid, name: entry.name, rule: hit.rule.src, snippet: hit.snippet, msg: 'UP 主，已跳过' });
      return;
    }

    if (isWhitelisted(entry.uid)) {
      state.hitKeys.add(key);
      pushLog({ status: 'skip', uid: entry.uid, name: entry.name, rule: hit.rule.src, snippet: hit.snippet, msg: '白名单，已跳过' });
      return;
    }

    if (state.blocked[entry.uid]) {
      state.hitKeys.add(key);
      return;
    }

    if (state.cfg.dryRun) {
      if (state.dryLogged.has(key)) return;
      state.dryLogged.add(key);
      state.hitKeys.add(key);
      pushLog({ status: 'dry', uid: entry.uid, name: entry.name, rule: hit.rule.src, snippet: hit.snippet, msg: '试运行，未调用接口' });
      return;
    }

    if (enqueueBlock(entry, hit.rule.src, hit.snippet)) {
      state.hitKeys.add(key);
      rememberHitKeyCap();
    }
  }

  function rememberHitKeyCap() {
    if (state.hitKeys.size <= MAX_HIT_KEYS) return;
    const excess = state.hitKeys.size - MAX_HIT_KEYS;
    let removed = 0;
    for (const value of state.hitKeys) {
      state.hitKeys.delete(value);
      if (++removed >= excess) break;
    }
  }

  function reEvaluateRecent() {
    if (!state.cfg.enabled || !state.rules.length || state.paused) return;
    // 只回放最近 200 条，避免配置改动时一次性放大请求
    const list = state.recent.slice(-200);
    for (let i = 0; i < list.length; i++) {
      evaluateEntry(list[i]);
    }
  }

  /* ==================== 拉黑队列 ==================== */

  function canEnqueue() {
    if (!state.cfg || !state.cfg.enabled || state.paused) return false;
    if (state.pageBlocked >= state.cfg.maxPerPage) {
      if (!state.capWarned) {
        state.capWarned = true;
        pushLog({ status: 'skip', uid: 0, name: '', rule: '', snippet: '', msg: '本页已达拉黑上限（' + state.cfg.maxPerPage + ' 人），后续命中只记录不处理' });
      }
      return false;
    }
    return true;
  }

  function enqueueBlock(entry, rule, snippet) {
    if (!canEnqueue()) return false;
    if (!refreshSelfUid()) {
      if (!state.notLoggedWarned) {
        state.notLoggedWarned = true;
        pushLog({ status: 'failed', uid: entry.uid, name: entry.name, rule, snippet, msg: '未登录，无法拉黑（后续命中不再重复提示，请登录后刷新页面）' });
      }
      return false;
    }
    if (state.blocked[entry.uid] || state.queuedUids.has(entry.uid) || state.attemptedUids.has(entry.uid)) return true;

    state.queuedUids.add(entry.uid);
    state.queue.push({ uid: entry.uid, name: entry.name, rule, snippet, text: entry.text, rpid: entry.rpid });
    processQueue();
    return true;
  }

  function getCsrf() {
    const cookieValue = readCookie('bili_jct');
    if (cookieValue) return cookieValue;
    if (typeof window.__BKB_CSRF__ === 'string' && window.__BKB_CSRF__) return window.__BKB_CSRF__;
    return '';
  }

  async function ensureRequestGap() {
    const gap = Math.max(0, state.cfg.delayMs - (Date.now() - state.lastRequestAt));
    if (gap > 0) await sleep(gap + Math.floor(Math.random() * 250));
  }

  async function processQueue() {
    if (state.workerRunning) return;
    state.workerRunning = true;
    try {
      while (state.queue.length) {
        if (!canEnqueue()) {
          state.queue.length = 0;
          break;
        }
        if (!state.cfg.enabled || state.paused) {
          state.queue.length = 0;
          break;
        }
        const job = state.queue.shift();
        state.queuedUids.delete(job.uid);

        await ensureRequestGap();
        const result = await blockUser(job.uid);
        state.queuedUids.delete(job.uid);

        if (result.ok) {
          state.blocked[job.uid] = { name: job.name, ts: Date.now() };
          pruneBlockedStore();
          saveJSON(STORE_KEYS.blocked, state.blocked);
          state.pageBlocked += 1;
          bumpStats(1);
          pushLog({ status: 'blocked', uid: job.uid, name: job.name, rule: job.rule, snippet: job.snippet, msg: '已加入官方黑名单' });
        } else {
          state.attemptedUids.add(job.uid);
          pushLog({ status: 'failed', uid: job.uid, name: job.name, rule: job.rule, snippet: job.snippet, msg: '失败：' + (result.message || result.code) });

          if (result.code === -101) {
            pauseRun('账号未登录或登录已失效，已暂停');
          } else if (result.code === -111) {
            pauseRun('CSRF（bili_jct）校验失败，请刷新页面后重试');
          } else if (result.code === -352 || result.code === -412) {
            pauseRun('触发 B 站风控（' + result.code + '），已暂停本页自动拉黑');
          }
        }
      }
    } finally {
      state.workerRunning = false;
      renderBadge();
    }
  }

  async function blockUser(uid) {
    if (!getCsrf()) {
      return { ok: false, code: 'no_csrf', message: '未读取到 bili_jct（CSRF），请确认已登录 B 站' };
    }

    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const csrf = getCsrf();
      state.lastRequestAt = Date.now();
      try {
        const response = await window.fetch(MODIFY_API, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'fid=' + encodeURIComponent(String(uid)) + '&act=5&csrf=' + encodeURIComponent(csrf),
        });
        const text = await response.text();
        let json = null;
        try { json = JSON.parse(text); } catch (e) { json = null; }

        if (json && json.code === 0) return { ok: true };
        if (json && json.code === -111 && attempt === 0) {
          await sleep(500);
          continue;
        }
        return {
          ok: false,
          code: json ? json.code : response.status,
          message: json ? json.message : truncate(text, 120),
        };
      } catch (error) {
        lastError = { ok: false, code: 'network', message: String((error && error.message) || error) };
        if (attempt === 0) await sleep(900);
      }
    }
    return lastError || { ok: false, code: 'unknown', message: '未知错误' };
  }

  async function unblockUser(uid) {
    const csrf = getCsrf();
    if (!csrf) return { ok: false, code: 'no_csrf', message: '未读取到 bili_jct（CSRF）' };
    try {
      state.lastRequestAt = Date.now();
      const response = await window.fetch(MODIFY_API, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'fid=' + encodeURIComponent(String(uid)) + '&act=6&csrf=' + encodeURIComponent(csrf),
      });
      const text = await response.text();
      let json = null;
      try { json = JSON.parse(text); } catch (e) { json = null; }
      if (json && json.code === 0) return { ok: true };
      return { ok: false, code: json ? json.code : response.status, message: json ? json.message : truncate(text, 120) };
    } catch (error) {
      return { ok: false, code: 'network', message: String((error && error.message) || error) };
    }
  }

  function pruneBlockedStore() {
    const uids = Object.keys(state.blocked);
    if (uids.length <= MAX_BLOCKED_STORE) return;
    uids.sort((a, b) => (state.blocked[a].ts || 0) - (state.blocked[b].ts || 0));
    const removeCount = uids.length - MAX_BLOCKED_STORE;
    for (let i = 0; i < removeCount; i++) {
      delete state.blocked[uids[i]];
    }
  }

  function pauseRun(reason) {
    state.paused = true;
    state.pauseReason = reason;
    renderStatus();
    toast(reason, 'error');
    console.warn(PREFIX, reason);
  }

  function resumeRun() {
    state.paused = false;
    state.pauseReason = '';
    renderStatus();
    toast('已恢复自动拉黑', 'ok');
  }

  /* ==================== 统计与日志 ==================== */

  function loadStats() {
    const stats = loadJSON(STORE_KEYS.stats, null);
    if (!stats || typeof stats !== 'object') return { date: todayKey(), count: 0, total: 0 };
    return {
      date: typeof stats.date === 'string' ? stats.date : '',
      count: Number(stats.count) || 0,
      total: Number(stats.total) || 0,
    };
  }

  function bumpStats(delta) {
    const key = todayKey();
    if (state.stats.date !== key) {
      state.stats.date = key;
      state.stats.count = 0;
    }
    state.stats.count += delta;
    state.stats.total = (Number(state.stats.total) || 0) + delta;
    saveJSON(STORE_KEYS.stats, state.stats);
    renderBadge();
  }

  function refreshStatsForToday() {
    if (state.stats.date !== todayKey()) {
      state.stats.date = todayKey();
      state.stats.count = 0;
      saveJSON(STORE_KEYS.stats, state.stats);
    }
  }

  function pushLog(entry) {
    const record = Object.assign({ t: Date.now() }, entry);
    state.log.push(record);
    if (state.log.length > MAX_LOG) state.log.splice(0, state.log.length - MAX_LOG);
    if (record.status === 'blocked') {
      console.info(PREFIX, '拉黑', record.uid, record.name, '命中：', record.rule);
    }
    renderLog();
  }

  /* ==================== 网络拦截 ==================== */

  let parseErrorWarned = false;
  const warnParseOnce = function (error) {
    if (parseErrorWarned) return;
    parseErrorWarned = true;
    console.warn(PREFIX, '解析评论响应失败（仅提示一次）：', error);
  };

  function wrapFetch() {
    const rawFetch = window.fetch;
    if (typeof rawFetch !== 'function' || rawFetch.__bkbFetch) return;

    const wrapped = function bkbFetch(input) {
      const promise = rawFetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : (input && (input.url || input.href)) || '';
        if (isCommentListApi(url)) {
          promise.then(function (response) {
            try {
              response.clone().json().then(function (json) {
                try { handleCommentPayload(json, url); } catch (e) { warnParseOnce(e); }
              }).catch(function () { /* 非 JSON 响应 */ });
            } catch (e) { warnParseOnce(e); }
          }).catch(function () { /* 原请求失败 */ });
        }
      } catch (e) { /* 忽略 */ }
      return promise;
    };
    wrapped.__bkbFetch = true;
    window.fetch = wrapped;
  }

  function wrapXhr() {
    const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (!proto) return;

    if (!proto.open.__bkbOpen) {
      const rawOpen = proto.open;
      const wrappedOpen = function bkbOpen(method, url) {
        try { this.__bkbUrl = typeof url === 'string' ? url : ''; } catch (e) { /* 忽略 */ }
        return rawOpen.apply(this, arguments);
      };
      wrappedOpen.__bkbOpen = true;
      proto.open = wrappedOpen;
    }

    if (!proto.send.__bkbSend) {
      const rawSend = proto.send;
      const wrappedSend = function bkbSend() {
        const url = this.__bkbUrl || '';
        if (isCommentListApi(url)) {
          this.addEventListener('load', function () {
            try {
              const type = this.responseType;
              let json = null;
              if (type === '' || type === 'text') json = JSON.parse(this.responseText);
              else if (type === 'json') json = this.response;
              if (json) handleCommentPayload(json, url);
            } catch (e) {
              if (e instanceof SyntaxError) return; // 非 JSON 响应（如错误页）直接忽略
              warnParseOnce(e);
            }
          });
        }
        return rawSend.apply(this, arguments);
      };
      wrappedSend.__bkbSend = true;
      proto.send = wrappedSend;
    }
  }

  function installNetworkHooks() {
    if (!window.__bkbHooked) {
      window.__bkbHooked = true;
      console.info(PREFIX, 'v' + VERSION + ' 已接管评论接口');
    }
    wrapFetch();
    wrapXhr();
  }

  /** 页面脚本可能在我们之后改写 fetch / XHR，定期检查并重新接管 */
  function ensureHooksAlive() {
    try {
      if (typeof window.fetch === 'function' && !window.fetch.__bkbFetch) {
        wrapFetch();
        if (!state.hookBroken) {
          state.hookBroken = true;
          console.warn(PREFIX, '检测到页面改写了 fetch，已重新接管评论接口');
          if (ui.status) renderStatus();
        }
      }
      const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
      if (proto && typeof proto.send === 'function' && !proto.send.__bkbSend) {
        wrapXhr();
      }
    } catch (e) { /* 忽略 */ }
  }

  /* ==================== 页面扫描兜底 ==================== */

  function shadowOf(el) {
    try { return el && el.shadowRoot ? el.shadowRoot : null; } catch (e) { return null; }
  }

  /** 从新版评论区的一个 renderer shadowRoot 里读作者 UID / 昵称 / 正文 */
  function readNewComment(root) {
    if (!root) return null;
    const userInfo = root.querySelector('bili-comment-user-info');
    const infoRoot = shadowOf(userInfo);
    const info = infoRoot ? infoRoot.getElementById('info') : null;
    const nameEl = info ? info.querySelector('#user-name > a') : null;
    if (!nameEl) return null;

    const href = nameEl.href || nameEl.getAttribute('href') || '';
    const matched = String(href).match(/space\.bilibili\.com\/(\d+)/);
    const uid = matched ? Number(matched[1]) : 0;

    const richRoot = shadowOf(root.querySelector('bili-rich-text'));
    const contents = richRoot ? richRoot.getElementById('contents') : null;
    const text = contents ? String(contents.textContent || '').trim() : '';
    if (!(uid > 0) || !text) return null;
    return { uid: uid, name: String(nameEl.textContent || '').trim(), text: text };
  }

  /** 遍历页面上已经渲染出来的评论（新版 Web Component + 旧版列表） */
  function collectDomComments() {
    const list = [];

    try {
      const apps = document.querySelectorAll('bili-comments');
      for (let i = 0; i < apps.length; i++) {
        const appRoot = shadowOf(apps[i]);
        if (!appRoot) continue;
        const threads = appRoot.querySelectorAll('#feed > bili-comment-thread-renderer');
        for (let j = 0; j < threads.length; j++) {
          const threadRoot = shadowOf(threads[j]);
          if (!threadRoot) continue;

          const commentHost = threadRoot.getElementById('comment');
          const main = readNewComment(shadowOf(commentHost) || threadRoot);
          if (main) list.push(main);

          const repliesRoot = shadowOf(threadRoot.querySelector('bili-comment-replies-renderer'));
          if (!repliesRoot) continue;
          const replies = repliesRoot.querySelectorAll('bili-comment-reply-renderer');
          for (let k = 0; k < replies.length; k++) {
            const reply = readNewComment(shadowOf(replies[k]));
            if (reply) list.push(reply);
          }
        }
      }
    } catch (e) { /* 结构变化时忽略 */ }

    try {
      const items = document.querySelectorAll('.reply-list > .reply-item');
      for (let i = 0; i < items.length; i++) {
        const root = items[i].querySelector('.root-reply-container');
        if (!root) continue;
        const nameEl = root.querySelector('.user-name');
        const contentEl = root.querySelector('.reply-content');
        const uid = nameEl ? Number(nameEl.getAttribute('data-user-id')) : 0;
        const text = contentEl ? String(contentEl.textContent || '').trim() : '';
        if (uid > 0 && text) list.push({ uid: uid, name: String(nameEl.textContent || '').trim(), text: text });

        const subs = items[i].querySelectorAll('.sub-reply-item');
        for (let j = 0; j < subs.length; j++) {
          const subName = subs[j].querySelector('.sub-user-name');
          const subContent = subs[j].querySelector('.reply-content');
          const subUid = subName ? Number(subName.getAttribute('data-user-id')) : 0;
          const subText = subContent ? String(subContent.textContent || '').trim() : '';
          if (subUid > 0 && subText) list.push({ uid: subUid, name: String(subName.textContent || '').trim(), text: subText });
        }
      }
    } catch (e) { /* 忽略 */ }

    return list;
  }

  function scanDomComments(options) {
    const silent = !!(options && options.silent);
    const list = collectDomComments();
    let added = 0;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const key = 'dom:' + item.uid + ':' + item.text.slice(0, 48);
      if (state.seenRpids.has(key)) continue;
      rememberRpid(key);
      state.parsedComments += 1;
      state.domParsed += 1;
      const entry = { uid: item.uid, name: item.name, text: item.text, rpid: '' };
      rememberRecent(entry);
      evaluateEntry(entry);
      added += 1;
    }
    if (!silent) {
      toast('页面扫描：读到 ' + list.length + ' 条评论，新处理 ' + added + ' 条', 'ok');
    }
    if (state.cfg && state.cfg.debug) {
      console.info(PREFIX, '[debug] 页面扫描', '读到', list.length, '新增', added, '累计', state.parsedComments);
    }
    if (ui.status) renderStatus();
    return { total: list.length, added: added };
  }

  /** 每 3 秒扫一次已渲染评论，作为接口解析之外的兜底（去重，不会重复处理） */
  function startDomFallback() {
    setInterval(function () {
      try {
        if (!state.cfg.enabled || !state.rules.length || state.paused) return;
        if (!document.querySelector('bili-comments') && !document.querySelector('.reply-list')) return;
        scanDomComments({ silent: true });
      } catch (e) { /* 忽略 */ }
    }, 3000);
  }

  /* ==================== 面板 UI ==================== */

  const CSS = `
    :host { all: initial; }
    [hidden] { display: none !important; }
    .fab {
      position: fixed; left: 16px; bottom: 96px; z-index: 2147483000;
      display: flex; align-items: center; gap: 6px; height: 32px; padding: 0 11px;
      border-radius: 16px; border: 1px solid rgba(251,114,153,.55);
      background: rgba(24,24,27,.92); color: #fb7299; cursor: pointer;
      font: 12px/1 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
      box-shadow: 0 4px 14px rgba(0,0,0,.28); user-select: none; touch-action: none;
    }
    .fab:hover { background: rgba(38,38,42,.96); }
    .fab .badge {
      min-width: 16px; height: 16px; padding: 0 4px; border-radius: 8px;
      background: #fb7299; color: #fff; font-size: 11px; font-weight: 600;
      display: flex; align-items: center; justify-content: center;
    }
    .mask {
      position: fixed; inset: 0; z-index: 2147483001; background: rgba(0,0,0,.42);
      display: flex; align-items: center; justify-content: center;
      font: 13px/1.55 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .panel {
      width: 430px; max-width: calc(100vw - 28px); max-height: 84vh;
      display: flex; flex-direction: column; overflow: hidden;
      background: #18181b; color: #e7e7ea; border: 1px solid rgba(255,255,255,.09);
      border-radius: 12px; box-shadow: 0 18px 60px rgba(0,0,0,.55);
    }
    .hd {
      display: flex; align-items: center; gap: 8px; padding: 12px 14px;
      border-bottom: 1px solid rgba(255,255,255,.08); background: #1e1e22;
    }
    .hd .title { font-size: 14px; font-weight: 600; color: #fff; }
    .hd .ver { font-size: 11px; color: #8a8a92; }
    .hd .iconbtn {
      margin-left: auto; width: 26px; height: 26px; border: 0; border-radius: 6px;
      background: transparent; color: #b9b9c0; font-size: 18px; line-height: 1; cursor: pointer;
    }
    .hd .iconbtn:hover { background: rgba(255,255,255,.08); color: #fff; }
    .status { padding: 8px 14px; font-size: 12px; border-bottom: 1px solid rgba(255,255,255,.06); color: #a9a9b2; }
    .status.ok { color: #5fd39a; }
    .status.warn { color: #f0c36d; }
    .status.err { color: #ff8a8a; }
    .body { padding: 12px 14px 16px; overflow: auto; }
    .warnbox {
      margin-bottom: 10px; padding: 8px 10px; border-radius: 8px;
      background: rgba(251,114,153,.1); color: #ffb3c7; font-size: 12px; line-height: 1.5;
    }
    .row { display: flex; align-items: center; gap: 14px; margin: 8px 0; }
    .row.wrap { flex-wrap: wrap; gap: 10px 14px; }
    .chk { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; color: #d6d6dc; }
    .chk input { accent-color: #fb7299; }
    .lbl { display: block; margin: 12px 0 5px; font-size: 12px; color: #9b9ba4; }
    textarea, input[type="text"], input[type="number"] {
      box-sizing: border-box; width: 100%; padding: 7px 9px; border-radius: 7px;
      border: 1px solid rgba(255,255,255,.12); background: #101013; color: #eee;
      font: 12px/1.5 Consolas, "Microsoft YaHei", monospace; outline: none;
    }
    textarea:focus, input:focus { border-color: rgba(251,114,153,.7); }
    textarea { resize: vertical; }
    input[type="number"] { width: 74px; }
    .num { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: #9b9ba4; }
    .hint { margin-top: 4px; font-size: 11px; color: #7f7f88; }
    .hint.error { color: #ff8a8a; }
    .hint.warn { color: #f0c36d; }
    .btns { display: flex; gap: 8px; margin: 14px 0 6px; flex-wrap: wrap; }
    .btn {
      padding: 6px 12px; border-radius: 7px; cursor: pointer;
      border: 1px solid rgba(255,255,255,.14); background: #26262b; color: #dedee4;
      font: 12px/1.2 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .btn:hover { background: #303037; }
    .btn.primary { background: #fb7299; border-color: #fb7299; color: #fff; font-weight: 600; }
    .btn.primary:hover { background: #fc8aab; }
    .btn.mini { padding: 2px 7px; font-size: 11px; }
    details.test { margin-top: 10px; border-top: 1px dashed rgba(255,255,255,.1); padding-top: 8px; }
    details.test summary { cursor: pointer; font-size: 12px; color: #9b9ba4; }
    .testbox { display: flex; gap: 8px; margin-top: 8px; }
    .testbox input { flex: 1; }
    .testout { margin-top: 6px; font-size: 12px; color: #b5b5bd; word-break: break-all; }
    .logbox { margin-top: 12px; border-top: 1px dashed rgba(255,255,255,.1); padding-top: 8px; }
    .logtitle { display: flex; justify-content: space-between; font-size: 12px; color: #9b9ba4; margin-bottom: 4px; }
    .log { max-height: none; overflow: visible; }
    .logrow {
      display: flex; align-items: baseline; gap: 6px; padding: 4px 0;
      border-bottom: 1px dashed rgba(255,255,255,.06); font-size: 11.5px; color: #c9c9d0;
      word-break: break-all;
    }
    .logrow .time { color: #77777f; flex: none; }
    .logrow .uid { color: #8fb7ff; flex: none; }
    .logrow .name { color: #d9d9df; }
    .logrow .rule { color: #f0c36d; }
    .logrow .snip { color: #8c8c95; }
    .logrow.blocked .tag { color: #5fd39a; }
    .logrow.failed .tag { color: #ff8a8a; }
    .logrow.dry .tag { color: #8fb7ff; }
    .logrow.skip .tag { color: #7f7f88; }
    .logrow.unblocked .tag { color: #b6a6ff; }
    .logrow .grow { flex: 1; min-width: 0; }
    .logrow button.undo { flex: none; }
    .empty { color: #71717a; font-size: 11.5px; padding: 6px 0; }
    .toast {
      position: fixed; left: 50%; bottom: 56px; transform: translateX(-50%);
      z-index: 2147483002; max-width: 70vw; padding: 8px 14px; border-radius: 8px;
      background: rgba(28,28,32,.96); color: #eee; font-size: 12px;
      border: 1px solid rgba(255,255,255,.12); box-shadow: 0 8px 24px rgba(0,0,0,.4);
    }
    .toast.error { color: #ffb3b3; border-color: rgba(255,120,120,.5); }
    .toast.ok { color: #9ff0c2; border-color: rgba(95,211,154,.4); }
  `;

  const PANEL_HTML = [
    '<div class="mask" data-el="mask" hidden>',
    '  <section class="panel" role="dialog" aria-label="评论关键词自动拉黑">',
    '    <header class="hd">',
    '      <span class="title">评论关键词自动拉黑</span>',
    '      <span class="ver">v' + VERSION + '</span>',
    '      <button class="iconbtn" data-act="close" title="关闭">×</button>',
    '    </header>',
    '    <div class="status" data-el="status"></div>',
    '    <div class="body">',
    '      <div class="warnbox">命中关键词会立即调用 B 站接口，把评论作者加入官方黑名单。可在下方日志里撤销单次操作。</div>',
    '      <div class="row wrap">',
    '        <label class="chk"><input type="checkbox" data-k="enabled"><span>启用自动拉黑</span></label>',
    '        <label class="chk"><input type="checkbox" data-k="dryRun"><span>试运行（只记录，不拉黑）</span></label>',
    '        <label class="chk"><input type="checkbox" data-k="debug"><span>调试日志</span></label>',
    '      </div>',
    '      <label class="lbl">关键词（每行一个，re: 开头按正则处理）</label>',
    '      <textarea data-k="keywords" rows="6" spellcheck="false" placeholder="广告&#10;re:^买.{0,4}粉&#10;# 井号开头的行会被忽略"></textarea>',
    '      <div class="hint" data-el="kwhint"></div>',
    '      <div class="row wrap">',
    '        <label class="chk"><input type="checkbox" data-k="matchReplies"><span>匹配楼中楼</span></label>',
    '        <label class="chk"><input type="checkbox" data-k="skipUp"><span>跳过 UP 主</span></label>',
    '        <label class="chk"><input type="checkbox" data-k="ignoreCase"><span>忽略大小写</span></label>',
    '      </div>',
    '      <div class="row wrap">',
    '        <label class="num">每页最多拉黑 <input type="number" data-k="maxPerPage" min="1" max="200" step="1"></label>',
    '        <label class="num">请求间隔(ms) <input type="number" data-k="delayMs" min="300" max="30000" step="100"></label>',
    '      </div>',
    '      <label class="lbl">白名单 UID（每行一个，永不拉黑）</label>',
    '      <textarea data-k="whitelist" rows="2" spellcheck="false" placeholder="123456"></textarea>',
    '      <div class="btns">',
    '        <button class="btn primary" data-act="save">保存并应用</button>',
    '        <button class="btn" data-act="scan">扫描页面评论</button>',
    '        <button class="btn" data-act="export">导出拉黑记录</button>',
    '        <button class="btn" data-act="reset">恢复默认</button>',
    '      </div>',
    '      <details class="test">',
    '        <summary>关键词测试</summary>',
    '        <div class="testbox">',
    '          <input type="text" data-k="testText" placeholder="粘贴一段评论文本，检测是否命中">',
    '          <button class="btn" data-act="test">测试</button>',
    '        </div>',
    '        <div class="testout" data-el="testout"></div>',
    '      </details>',
    '    <div class="logbox">',
    '        <div class="logtitle"><span>运行日志</span><span data-el="logcount"></span></div>',
    '        <div class="log" data-el="log"></div>',
    '      </div>',
    '    </div>',
    '  </section>',
    '</div>',
    '<button class="fab" title="评论关键词自动拉黑（可拖动）"><span>关键词拉黑</span><b class="badge" data-el="badge">0</b></button>',
    '<div class="toast" data-el="toast" hidden></div>',
  ].join('\n');

  function $(selector) {
    return ui.root ? ui.root.querySelector(selector) : null;
  }

  function buildUI() {
    if (ui.built || !document.body) return;
    ui.built = true;

    const host = document.createElement('div');
    host.id = 'bkb-extension-host';
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    root.appendChild(style);
    // PANEL_HTML 是本文件内写死的常量字符串，不含任何页面或被拉黑用户的数据；
    // 日志与评论内容一律走 textContent 构建，避免把不可信文本当 HTML 解析。
    const wrap = document.createElement('div');
    wrap.innerHTML = PANEL_HTML;
    while (wrap.firstChild) root.appendChild(wrap.firstChild);
    document.body.appendChild(host);

    ui.host = host;
    ui.root = root;
    ui.mask = $('[data-el="mask"]');
    ui.badge = $('[data-el="badge"]');
    ui.status = $('[data-el="status"]');
    ui.logEl = $('[data-el="log"]');
    ui.toastEl = $('[data-el="toast"]');

    root.addEventListener('click', onRootClick);
    root.addEventListener('change', function (event) {
      const el = event.target;
      if (!el || !el.getAttribute || !el.getAttribute('data-k')) return;
      if (!ui.mask || ui.mask.hidden) return;
      if (el.getAttribute('data-k') === 'testText') return;
      // 修改任意配置项后立即生效，避免「填了关键词但忘了点保存」
      applyForm({ silent: true });
    });
    root.addEventListener('keydown', onRootKeydown);
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && ui.mask && !ui.mask.hidden) closePanel();
    });

    // 面板内的点击不要冒泡给 B 站页面；注意不能在这里无条件 stopPropagation，
    // 否则遮罩会截断事件，ShadowRoot 上的按钮代理（保存/测试/撤销）永远收不到 click。
    ui.mask.addEventListener('click', function (event) {
      if (event.target === ui.mask) {
        event.stopPropagation();
        closePanel();
      }
    });
    ui.mask.addEventListener('mousedown', function (event) { event.stopPropagation(); });

    initFabDrag();
    syncFormFromConfig();
    renderStatus();
    renderBadge();
    renderLog();
  }

  function onRootClick(event) {
    const target = event.target && event.target.closest ? event.target.closest('[data-act]') : null;
    if (!target) return;
    const act = target.getAttribute('data-act');
    event.preventDefault();
    event.stopPropagation();

    if (act === 'open') openPanel();
    else if (act === 'close') closePanel();
    else if (act === 'save') saveForm();
    else if (act === 'scan') scanDomComments({ silent: false });
    else if (act === 'reset') resetConfig();
    else if (act === 'export') exportBlocked();
    else if (act === 'test') runKeywordTest();
    else if (act === 'undo') undoBlock(target.getAttribute('data-uid'));
  }

  function onRootKeydown(event) {
    if (event.key === 'Escape') closePanel();
  }

  function openPanel() {
    ui.mask.hidden = false;
    syncFormFromConfig();
    renderStatus();
    renderLog();
    if (state.apiComments === 0) {
      setTimeout(function () { scanDomComments({ silent: true }); }, 50);
    }
    const first = $('[data-k="keywords"]');
    if (first) setTimeout(function () { first.focus(); }, 30);
  }

  function closePanel() {
    if (ui.mask) ui.mask.hidden = true;
  }

  function initFabDrag() {
    const fab = $('.fab');
    if (!fab) return;
    let startX = 0;
    let startY = 0;
    let originLeft = 0;
    let originTop = 0;
    let dragging = false;
    let moved = false;

    fab.addEventListener('mousedown', function (event) {
      if (event.button !== 0) return;
      const rect = fab.getBoundingClientRect();
      dragging = true;
      moved = false;
      startX = event.clientX;
      startY = event.clientY;
      originLeft = rect.left;
      originTop = rect.top;
      fab.style.left = rect.left + 'px';
      fab.style.top = rect.top + 'px';
      fab.style.bottom = 'auto';
      event.preventDefault();
    });

    document.addEventListener('mousemove', function (event) {
      if (!dragging) return;
      const dx = event.clientX - startX;
      const dy = event.clientY - startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
      if (!moved) return;
      const maxLeft = window.innerWidth - fab.offsetWidth - 4;
      const maxTop = window.innerHeight - fab.offsetHeight - 4;
      fab.style.left = Math.min(maxLeft, Math.max(4, originLeft + dx)) + 'px';
      fab.style.top = Math.min(maxTop, Math.max(4, originTop + dy)) + 'px';
    });

    document.addEventListener('mouseup', function () {
      if (!dragging) return;
      dragging = false;
      if (moved) {
        try {
          window.localStorage.setItem('bkb:fabpos:v1', JSON.stringify({ left: fab.style.left, top: fab.style.top }));
        } catch (e) { /* 忽略 */ }
      }
    });

    // 点击（未拖动时）打开面板；拖动后要吞掉这次 click，避免误开面板
    fab.addEventListener('click', function (event) {
      event.stopPropagation();
      if (moved) {
        moved = false;
        return;
      }
      openPanel();
    });

    try {
      const saved = JSON.parse(window.localStorage.getItem('bkb:fabpos:v1') || 'null');
      if (saved && saved.left && saved.top) {
        fab.style.left = saved.left;
        fab.style.top = saved.top;
        fab.style.bottom = 'auto';
      }
    } catch (e) { /* 忽略 */ }
  }

  function syncFormFromConfig() {
    if (!ui.root) return;
    const map = {
      enabled: state.cfg.enabled,
      dryRun: state.cfg.dryRun,
      debug: state.cfg.debug,
      matchReplies: state.cfg.matchReplies,
      skipUp: state.cfg.skipUp,
      ignoreCase: state.cfg.ignoreCase,
      keywords: state.cfg.keywords,
      whitelist: state.cfg.whitelist,
      maxPerPage: state.cfg.maxPerPage,
      delayMs: state.cfg.delayMs,
    };
    Object.keys(map).forEach(function (key) {
      const el = $('[data-k="' + key + '"]');
      if (!el) return;
      if (el.type === 'checkbox') el.checked = !!map[key];
      else el.value = map[key];
    });
  }

  function readForm() {
    const get = function (key) { return $('[data-k="' + key + '"]'); };
    return normalizeConfig({
      enabled: !!(get('enabled') && get('enabled').checked),
      dryRun: !!(get('dryRun') && get('dryRun').checked),
      debug: !!(get('debug') && get('debug').checked),
      matchReplies: !!(get('matchReplies') && get('matchReplies').checked),
      skipUp: !!(get('skipUp') && get('skipUp').checked),
      ignoreCase: !!(get('ignoreCase') && get('ignoreCase').checked),
      keywords: get('keywords') ? get('keywords').value : '',
      whitelist: get('whitelist') ? get('whitelist').value : '',
      maxPerPage: get('maxPerPage') ? get('maxPerPage').value : DEFAULT_CONFIG.maxPerPage,
      delayMs: get('delayMs') ? get('delayMs').value : DEFAULT_CONFIG.delayMs,
    });
  }

  function applyForm(options) {
    const silent = !!(options && options.silent);
    const next = readForm();
    const changed = JSON.stringify(next) !== JSON.stringify(state.cfg);
    state.cfg = next;
    saveJSON(STORE_KEYS.config, state.cfg);
    rebuildRules();
    state.capWarned = false;
    state.paused = false;
    state.pauseReason = '';
    syncFormFromConfig();
    console.info(PREFIX, '已保存配置：关键词 ' + state.rules.length + ' 条，' +
      (state.cfg.enabled ? '启用' : '停用') + (state.cfg.dryRun ? '，试运行' : ''));
    renderStatus();
    if (!silent) toast('已保存：' + state.rules.length + ' 条关键词', 'ok');
    reEvaluateRecent();
    if (state.apiComments === 0) scanDomComments({ silent: true });
    return changed;
  }

  function saveForm() {
    applyForm({ silent: false });
  }

  function resetConfig() {
    state.cfg = normalizeConfig(DEFAULT_CONFIG);
    saveJSON(STORE_KEYS.config, state.cfg);
    rebuildRules();
    state.capWarned = false;
    state.paused = false;
    state.pauseReason = '';
    syncFormFromConfig();
    renderStatus();
    toast('已恢复默认设置', 'ok');
  }

  function renderStatus() {
    if (!ui.status) return;
    refreshStatsForToday();
    const loggedIn = !!refreshSelfUid();
    const names = state.rules.length;
    let text = '';
    let cls = 'status';

    if (!loggedIn) {
      text = '未登录：无法调用拉黑接口，请先登录 B 站';
      cls += ' err';
    } else if (state.paused) {
      text = '已暂停：' + (state.pauseReason || '手动暂停') + '（保存设置或刷新页面可恢复）';
      cls += ' err';
    } else if (!state.cfg.enabled) {
      text = '已停用：不会拦截也不拉黑';
      cls += ' warn';
    } else if (!names) {
      text = '已启用，但还没有关键词';
      cls += ' warn';
    } else {
      text = '运行中 · ' + names + ' 条关键词 · 已解析 ' + state.parsedComments + ' 条评论 · 本页拉黑 ' + state.pageBlocked + ' 人 · 今日 ' + state.stats.count + ' 人';
      if (state.cfg.dryRun) text += ' · 试运行';
      cls += ' ok';
    }

    ui.status.textContent = text;
    ui.status.className = cls;

    const hint = $('[data-el="kwhint"]');
    if (hint) {
      const messages = [];
      if (state.cfg.dryRun) messages.push('试运行中：只写日志，不调用拉黑接口。');
      for (let i = 0; i < state.ruleErrors.length; i++) messages.push(state.ruleErrors[i]);
      for (let i = 0; i < state.keywordWarnings.length; i++) messages.push(state.keywordWarnings[i]);
      if (state.hookBroken) messages.push('页面改写过 fetch，脚本已尝试重新接管；若仍无记录请刷新页面。');
      if (names && !state.parsedComments) messages.push('还没读到评论：先向下滚动到评论区；一直为 0 就点「扫描页面评论」或刷新页面。');
      if (names && state.apiComments === 0 && state.domParsed > 0) messages.push('当前用页面扫描兜底（接口未捕获到评论）。');
      if (!state.cfg.keywords.trim()) messages.push('示例：广告 / 代练 / re:^买.{0,4}粉');
      hint.textContent = messages.join('；');
      hint.className = 'hint' + (state.ruleErrors.length ? ' error' : (state.keywordWarnings.length ? ' warn' : ''));
    }

    renderBadge();
  }

  function renderBadge() {
    if (!ui.badge) return;
    refreshStatsForToday();
    ui.badge.textContent = String(state.stats.count);
    ui.badge.title = '今日已拉黑 ' + state.stats.count + ' 人';
  }

  function renderLog() {
    if (!ui.logEl) return;
    const logEl = ui.logEl;
    logEl.textContent = '';

    if (!state.log.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '暂无记录。命中关键词后会出现在这里。';
      logEl.appendChild(empty);
      const counter = $('[data-el="logcount"]');
      if (counter) counter.textContent = '';
      return;
    }

    const list = state.log.slice(-60).reverse();
    for (let i = 0; i < list.length; i++) {
      logEl.appendChild(renderLogRow(list[i]));
    }
    const counter = $('[data-el="logcount"]');
    if (counter) counter.textContent = '共 ' + state.log.length + ' 条';
  }

  function renderLogRow(record) {
    const row = document.createElement('div');
    row.className = 'logrow ' + record.status;

    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = formatTime(record.t);
    row.appendChild(time);

    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = {
      blocked: '已拉黑',
      unblocked: '已撤销',
      dry: '试运行',
      failed: '失败',
      skip: '跳过',
    }[record.status] || record.status;
    row.appendChild(tag);

    const grow = document.createElement('span');
    grow.className = 'grow';

    if (record.uid) {
      const uid = document.createElement('span');
      uid.className = 'uid';
      uid.textContent = 'UID ' + record.uid;
      grow.appendChild(uid);
    }
    if (record.name) {
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = ' ' + record.name;
      grow.appendChild(name);
    }
    if (record.rule) {
      const rule = document.createElement('span');
      rule.className = 'rule';
      rule.textContent = ' [' + record.rule + ']';
      grow.appendChild(rule);
    }
    if (record.msg) {
      const msg = document.createElement('span');
      msg.className = 'snip';
      msg.textContent = ' ' + record.msg;
      grow.appendChild(msg);
    }
    if (record.snippet && record.status !== 'blocked') {
      const snip = document.createElement('span');
      snip.className = 'snip';
      snip.textContent = ' 「' + record.snippet + '」';
      grow.appendChild(snip);
    }
    row.appendChild(grow);

    if (record.status === 'blocked' && record.uid) {
      const undo = document.createElement('button');
      undo.className = 'btn mini undo';
      undo.setAttribute('data-act', 'undo');
      undo.setAttribute('data-uid', String(record.uid));
      undo.textContent = '撤销';
      row.appendChild(undo);
    }
    return row;
  }

  function runKeywordTest() {
    const input = $('[data-k="testText"]');
    const output = $('[data-el="testout"]');
    if (!input || !output) return;

    const text = input.value || '';
    if (!text.trim()) {
      output.textContent = '请输入要测试的评论文本。';
      return;
    }

    // 用面板里尚未保存的关键词做测试
    const previous = { rules: state.rules, cfg: state.cfg };
    const draftCfg = normalizeConfig(Object.assign({}, state.cfg, {
      keywords: $('[data-k="keywords"]') ? $('[data-k="keywords"]').value : state.cfg.keywords,
      ignoreCase: !!($('[data-k="ignoreCase"]') && $('[data-k="ignoreCase"]').checked),
    }));
    const parsed = parseKeywords(draftCfg.keywords, draftCfg.ignoreCase);
    state.rules = parsed.rules;
    state.cfg = draftCfg;
    const hit = matchText(text);
    state.rules = previous.rules;
    state.cfg = previous.cfg;

    if (hit) {
      output.textContent = '命中规则「' + hit.rule.src + '」：' + hit.snippet;
      output.style.color = '#5fd39a';
    } else {
      output.textContent = '未命中（已解析规则 ' + parsed.rules.length + ' 条）';
      output.style.color = '#b5b5bd';
    }
    if (parsed.errors.length) {
      output.textContent += '；' + parsed.errors.join('；');
      output.style.color = '#ff8a8a';
    }
  }

  async function undoBlock(uidText) {
    const uid = Number(uidText);
    if (!(uid > 0)) return;
    const result = await unblockUser(uid);
    if (result.ok) {
      delete state.blocked[uid];
      saveJSON(STORE_KEYS.blocked, state.blocked);
      const entry = state.log.filter(function (item) { return item.uid === uid && item.status === 'blocked'; }).pop();
      if (entry) entry.status = 'unblocked';
      pushLog({ status: 'unblocked', uid, name: entry ? entry.name : '', rule: '', snippet: '', msg: '已从黑名单移除' });
      renderStatus();
      toast('已撤销拉黑：UID ' + uid, 'ok');
    } else {
      toast('撤销失败：' + (result.message || result.code), 'error');
    }
  }

  function exportBlocked() {
    const uids = Object.keys(state.blocked);
    if (!uids.length) {
      toast('还没有拉黑记录可导出', 'error');
      return;
    }
    const items = uids.map(function (uid) {
      const info = state.blocked[uid] || {};
      const ts = info.ts || Date.now();
      return {
        mid: Number(uid),
        uname: info.name || '',
        face: null,
        sign: null,
        attribute: 128,
        mtime_unix: Math.floor(ts / 1000),
        mtime_iso: formatDateTime(ts),
      };
    }).sort(function (a, b) { return b.mtime_unix - a.mtime_unix; });

    const filename = 'bili_kw_blocked_' + formatDateTime(Date.now()).replace(/[: ]/g, '-') + '.json';
    const blob = new Blob([JSON.stringify(items, null, 2)], { type: 'application/json;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(link.href); }, 1000);
    toast('已导出 ' + items.length + ' 条记录', 'ok');
  }

  function toast(message, kind) {
    if (!ui.toastEl) return;
    ui.toastEl.textContent = message;
    ui.toastEl.className = 'toast' + (kind ? ' ' + kind : '');
    ui.toastEl.hidden = false;
    clearTimeout(ui.toastTimer);
    ui.toastTimer = setTimeout(function () {
      if (ui.toastEl) ui.toastEl.hidden = true;
    }, 2400);
  }

  /* ==================== 对外调试接口 ==================== */

  function installPublicApi() {
    const api = {
      version: VERSION,
      get config() { return JSON.parse(JSON.stringify(state.cfg)); },
      get rules() { return state.rules.map(function (rule) { return rule.src; }); },
      get log() { return state.log.slice(); },
      get blocked() { return JSON.parse(JSON.stringify(state.blocked)); },
      setConfig: function (patch) {
        state.cfg = normalizeConfig(Object.assign({}, state.cfg, patch || {}));
        saveJSON(STORE_KEYS.config, state.cfg);
        rebuildRules();
        state.paused = false;
        state.pauseReason = '';
        state.capWarned = false;
        syncFormFromConfig();
        renderStatus();
        reEvaluateRecent();
        return state.cfg;
      },
      addKeywords: function (text) {
        const merged = (state.cfg.keywords ? state.cfg.keywords.replace(/\s+$/, '') + '\n' : '') + String(text || '');
        return api.setConfig({ keywords: merged });
      },
      blockUid: function (uid, name) {
        enqueueBlock({ uid: Number(uid), name: name || '', text: '', rpid: '' }, '手动', '手动调用');
      },
      unblockUid: async function (uid) {
        const result = await unblockUser(Number(uid));
        if (result.ok) {
          delete state.blocked[Number(uid)];
          saveJSON(STORE_KEYS.blocked, state.blocked);
          renderStatus();
        }
        return result;
      },
      testText: function (text) {
        const hit = matchText(text);
        return hit ? { rule: hit.rule.src, snippet: hit.snippet } : null;
      },
      handlePayload: handleCommentPayload,
      scanDomComments: scanDomComments,
      _ensureHooksAlive: ensureHooksAlive,
      _state: state,
    };
    try {
      Object.defineProperty(window, 'BiliKeywordBlocker', { value: api, configurable: true });
    } catch (e) {
      window.BiliKeywordBlocker = api;
    }
  }

  /* ==================== 初始化 ==================== */

  function init() {
    if (window.__bkbInited) return;
    window.__bkbInited = true;

    state.cfg = normalizeConfig(loadJSON(STORE_KEYS.config, DEFAULT_CONFIG));
    state.blocked = loadJSON(STORE_KEYS.blocked, {});
    if (!state.blocked || typeof state.blocked !== 'object' || Array.isArray(state.blocked)) state.blocked = {};
    state.stats = loadStats();
    refreshStatsForToday();
    rebuildRules();
    refreshSelfUid();

    installNetworkHooks();
    installPublicApi();

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', buildUI);
    } else {
      buildUI();
    }

    // 页面脚本改写 fetch / XHR 后重新接管；接口没拿到评论时用页面扫描兜底
    setInterval(ensureHooksAlive, 5000);
    startDomFallback();

    console.info(PREFIX, 'v' + VERSION + ' 已就绪；关键词 ' + state.rules.length + ' 条；登录：' + (state.selfUid ? '是' : '否'));
  }

  init();
})();
