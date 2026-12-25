const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fetchConfig } = require('./config-merger');

// 每个源独立持久化：成功数据 + 更新时间 + 失败状态。
// 与 remote-subscription-cache（整个 URL 列表的合并结果）职责不同：
// 这里是「拉取源」的真相源，订阅端点从这里读，不再实时请求上游。
const STORE_FILE = process.env.SOURCE_SUB_STORE_FILE ||
  path.join(__dirname, 'data', 'source-subscription-store.json');

function urlKey(url) {
  return crypto.createHash('sha256').update(String(url || '')).digest('hex').slice(0, 32);
}

function loadRaw() {
  try {
    if (fs.existsSync(STORE_FILE)) {
      return JSON.parse(fs.readFileSync(STORE_FILE, 'utf-8'));
    }
  } catch (e) {
    console.warn('读取订阅源缓存失败:', e.message);
  }
  return { entries: {} };
}

function deepClone(o) {
  return JSON.parse(JSON.stringify(o));
}

function saveRaw(data) {
  try {
    fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
    fs.writeFileSync(STORE_FILE, JSON.stringify(data, null, 2), 'utf-8');
  } catch (e) {
    console.warn('写入订阅源缓存失败:', e.message);
  }
}

const RETRY_INTERVAL_MS = 5 * 60 * 1000; // 失败后每 5 分钟重试一次
const MAX_RETRIES = 3;                    // 首次失败即算第 1 次重试，共 3 次尝试（请求 1 次 + 重试 3 次）

function emptyEntry(url) {
  return {
    url: String(url || ''),
    ok: false,
    error: '尚未更新',
    updatedAt: null,
    lastScheduledAt: null,
    lastAttemptAt: null,
    retryCount: 0,
    nextRetryAt: null,
    proxyCount: 0,
    config: null,
    subscriptionInfo: null,
    autoSelect: null
  };
}

function getEntry(url) {
  const data = loadRaw();
  const e = data.entries && data.entries[urlKey(url)];
  if (!e) return emptyEntry(url);
  return {
    url: String(url || ''),
    ok: e.ok === true,
    error: typeof e.error === 'string' ? e.error : '',
    updatedAt: typeof e.updatedAt === 'number' ? e.updatedAt : null,
    lastScheduledAt: typeof e.lastScheduledAt === 'number' ? e.lastScheduledAt : null,
    lastAttemptAt: typeof e.lastAttemptAt === 'number' ? e.lastAttemptAt : null,
    retryCount: Number.isFinite(e.retryCount) ? e.retryCount : 0,
    nextRetryAt: typeof e.nextRetryAt === 'number' ? e.nextRetryAt : null,
    proxyCount: Number.isFinite(e.proxyCount) ? e.proxyCount : 0,
    config: e.config ? deepClone(e.config) : null,
    subscriptionInfo: e.subscriptionInfo ? deepClone(e.subscriptionInfo) : null,
    autoSelect: e.autoSelect ? deepClone(e.autoSelect) : null
  };
}

/**
 * 读某个源的快照（含成功时的数据与状态）。
 * 数据字段始终保留上次成功值，即使最近一次拉取失败——兜底逻辑依赖这一点。
 */
function getSnapshot(url) {
  const e = getEntry(url);
  return {
    url: e.url,
    ok: e.ok,
    error: e.error,
    updatedAt: e.updatedAt,
    lastAttemptAt: e.lastAttemptAt,
    retryCount: e.retryCount,
    nextRetryAt: e.nextRetryAt,
    proxyCount: e.proxyCount,
    config: e.config,
    subscriptionInfo: e.subscriptionInfo,
    autoSelect: e.autoSelect,
    hasData: !!(e.config && (
      (Array.isArray(e.config.proxies) && e.config.proxies.length > 0) ||
      (e.config['proxy-providers'] && Object.keys(e.config['proxy-providers']).length > 0)
    ))
  };
}

/** 仅返回给管理 UI 的状态，不暴露整份订阅配置 */
function getStatus(url) {
  const e = getEntry(url);
  const cfg = e.config;
  const hasData = !!(cfg && (
    (Array.isArray(cfg.proxies) && cfg.proxies.length > 0) ||
    (cfg['proxy-providers'] && Object.keys(cfg['proxy-providers']).length > 0)
  ));
  return {
    ok: e.ok,
    error: e.error,
    updatedAt: e.updatedAt,
    lastAttemptAt: e.lastAttemptAt,
    retryCount: e.retryCount,
    nextRetryAt: e.nextRetryAt,
    proxyCount: e.proxyCount,
    hasData
  };
}

function getAllStatus(urls) {
  return (Array.isArray(urls) ? urls : []).map(item => {
    const url = typeof item === 'string' ? item : (item && item.url) || '';
    return getStatus(url);
  });
}

// 防止同一 URL 被并发刷新（定时 + 手动 + 多个订阅请求同时到达）
const inflight = new Map();

/**
 * 立即拉取一个源。成功才覆盖数据与 updatedAt；失败/空只改状态、保留旧数据。
 * @param {string} url
 * @param {object} [opts] - { isRetry: boolean } 是否失败重试；{ scheduledAt: number } 定时/补偿触发时推进调度基准
 * @returns {Promise<object>} getSnapshot(url) 的结果
 */
async function refreshOne(url, opts = {}) {
  const key = urlKey(url);
  if (inflight.has(key)) return inflight.get(key);
  const isRetry = opts.isRetry === true;
  const scheduledAt = typeof opts.scheduledAt === 'number' ? opts.scheduledAt : null;

  const task = (async () => {
    const data = loadRaw();
    if (!data.entries) data.entries = {};
    const prev = data.entries[key] || emptyEntry(url);
    // 新的更新周期（非重试）时把重试计数清零；重试则沿用上一轮计数
    const retryCount = isRetry ? (Number.isFinite(prev.retryCount) ? prev.retryCount : 0) : 0;
    const entry = {
      url: String(url || ''),
      ok: false,
      error: '',
      updatedAt: typeof prev.updatedAt === 'number' ? prev.updatedAt : null,
      // 仅定时/补偿触发才推进调度基准；手动更新与失败重试都不动它
      lastScheduledAt: scheduledAt != null ? scheduledAt : (typeof prev.lastScheduledAt === 'number' ? prev.lastScheduledAt : null),
      lastAttemptAt: Date.now(),
      retryCount,
      nextRetryAt: null,
      proxyCount: Number.isFinite(prev.proxyCount) ? prev.proxyCount : 0,
      // 失败时保留上次成功数据，作为订阅端点兜底
      config: prev.config || null,
      subscriptionInfo: prev.subscriptionInfo || null,
      autoSelect: prev.autoSelect || null
    };

    let failed = false;
    try {
      const result = await fetchConfig(url);
      if (!result) {
        failed = true;
        entry.error = '拉取失败（网络错误或解析失败）';
      } else {
        const cfg = result.config || {};
        const proxies = Array.isArray(cfg.proxies) ? cfg.proxies : [];
        const providers = cfg['proxy-providers'] && typeof cfg['proxy-providers'] === 'object'
          ? cfg['proxy-providers'] : {};
        if (proxies.length === 0 && Object.keys(providers).length === 0) {
          failed = true;
          entry.error = '更新内容为空（无节点）';
        } else {
          entry.ok = true;
          entry.error = '';
          entry.updatedAt = Date.now();
          entry.proxyCount = proxies.length;
          entry.config = deepClone(cfg);
          entry.subscriptionInfo = result.subscriptionInfo ? deepClone(result.subscriptionInfo) : null;
          entry.autoSelect = result.autoSelect ? deepClone(result.autoSelect) : null;
        }
      }
    } catch (err) {
      failed = true;
      entry.error = `更新异常: ${err && err.message ? err.message : String(err)}`;
    }

    if (failed) {
      // 本周期已重试次数 < 4：安排下一次 5 分钟后重试；到 4 次则停止，等下个更新间隔
      if (entry.retryCount < MAX_RETRIES) {
        entry.retryCount += 1;
        entry.nextRetryAt = Date.now() + RETRY_INTERVAL_MS;
      } else {
        entry.nextRetryAt = null;
      }
    } else {
      // 成功：清零重试状态
      entry.retryCount = 0;
      entry.nextRetryAt = null;
    }

    data.entries[key] = entry;
    saveRaw(data);
    const retryInfo = failed ? ` [重试 ${entry.retryCount}/${MAX_RETRIES}${entry.nextRetryAt ? ', 5 分钟后重试' : ', 已停止'}]` : '';
    console.log(`[订阅源更新] ${url} -> ${entry.ok ? `成功 (${entry.proxyCount} 节点)` : `失败: ${entry.error}`}${retryInfo}`);
    return getSnapshot(url);
  })();

  inflight.set(key, task);
  try {
    return await task;
  } finally {
    inflight.delete(key);
  }
}

const INTERVAL_DAYS = { daily: 1, '3days': 3, weekly: 7 };

/** 北京时间日期序号（按自然日计算，不受 5 点窗口 10 分钟抖动影响） */
function beijingDayNumber(ts) {
  return Math.floor((ts + 8 * 60 * 60 * 1000) / (24 * 60 * 60 * 1000));
}

/**
 * 判断某个源在 5 点窗口按所选间隔是否该拉。
 * 规则：按「上次定时调度日」+ 间隔天数（daily=1 / 3days=3 / weekly=7，按北京时间自然日），
 * 与 updatedAt（上次成功/手动更新时间）完全解耦——手动更新不会顺延或拦截定时节奏。
 * 从未调度过的源首次 5 点必拉；到点只要间隔到了就必拉，不看上次成功时间。
 * 具体触发时刻由 index.js 的定时器控制（凌晨 5 点，AUTO_REFRESH_HOUR）。
 */
function isDue(url, updateInterval, now = Date.now()) {
  const e = getEntry(url);
  if (!e.lastScheduledAt) return true; // 从未定时调度过，首次 5 点必拉
  const days = INTERVAL_DAYS[updateInterval] || 1;
  return beijingDayNumber(now) - beijingDayNumber(e.lastScheduledAt) >= days;
}

/** 到点批量刷新所有 enabled 且按间隔到期的源（串行，避免对上游瞬时并发） */
async function refreshDueSources(items) {
  const now = Date.now();
  const results = [];
  for (const item of (Array.isArray(items) ? items : [])) {
    const url = (item && item.url) || '';
    if (!url || item.enabled !== true) continue;
    if (!isDue(url, item.updateInterval, now)) continue;
    results.push(await refreshOne(url, { scheduledAt: now }));
  }
  return results;
}

/** 是否有失败后的重试已到期（nextRetryAt <= now） */
function isRetryDue(url, now = Date.now()) {
  const e = getEntry(url);
  return e.nextRetryAt != null && now >= e.nextRetryAt;
}

/** 批量执行到期的失败重试（串行）；成功会自动清零重试状态 */
async function refreshRetryDueSources(items) {
  const results = [];
  for (const item of (Array.isArray(items) ? items : [])) {
    const url = (item && item.url) || '';
    if (!url || item.enabled !== true) continue;
    if (!isRetryDue(url)) continue;
    results.push(await refreshOne(url, { isRetry: true }));
  }
  return results;
}

module.exports = {
  STORE_FILE,
  urlKey,
  getSnapshot,
  getStatus,
  getAllStatus,
  refreshOne,
  isDue,
  refreshDueSources,
  isRetryDue,
  refreshRetryDueSources,
  RETRY_INTERVAL_MS,
  MAX_RETRIES,
  INTERVAL_DAYS
};
