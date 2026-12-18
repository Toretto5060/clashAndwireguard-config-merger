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

function emptyEntry(url) {
  return {
    url: String(url || ''),
    ok: false,
    error: '尚未更新',
    updatedAt: null,
    lastAttemptAt: null,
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
    lastAttemptAt: typeof e.lastAttemptAt === 'number' ? e.lastAttemptAt : null,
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
 * @returns {Promise<object>} getSnapshot(url) 的结果
 */
async function refreshOne(url) {
  const key = urlKey(url);
  if (inflight.has(key)) return inflight.get(key);

  const task = (async () => {
    const data = loadRaw();
    if (!data.entries) data.entries = {};
    const prev = data.entries[key] || emptyEntry(url);
    const entry = {
      url: String(url || ''),
      ok: false,
      error: '',
      updatedAt: typeof prev.updatedAt === 'number' ? prev.updatedAt : null,
      lastAttemptAt: Date.now(),
      proxyCount: Number.isFinite(prev.proxyCount) ? prev.proxyCount : 0,
      // 失败时保留上次成功数据，作为订阅端点兜底
      config: prev.config || null,
      subscriptionInfo: prev.subscriptionInfo || null,
      autoSelect: prev.autoSelect || null
    };

    try {
      const result = await fetchConfig(url);
      if (!result) {
        entry.error = '拉取失败（网络错误或解析失败）';
      } else {
        const cfg = result.config || {};
        const proxies = Array.isArray(cfg.proxies) ? cfg.proxies : [];
        const providers = cfg['proxy-providers'] && typeof cfg['proxy-providers'] === 'object'
          ? cfg['proxy-providers'] : {};
        if (proxies.length === 0 && Object.keys(providers).length === 0) {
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
      entry.error = `更新异常: ${err && err.message ? err.message : String(err)}`;
    }

    data.entries[key] = entry;
    saveRaw(data);
    console.log(`[订阅源更新] ${url} -> ${entry.ok ? `成功 (${entry.proxyCount} 节点)` : `失败: ${entry.error}`}`);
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

/**
 * 判断某个源是否到了自动更新时间。
 * 规则：到期按「上次成功更新时间」+ 间隔天数；失败后不因失败状态而停止（上次成功时间不变，仍会重试）。
 * 具体触发时刻由 index.js 的定时器控制（凌晨 3 点）。
 */
function isDue(url, updateInterval, now = Date.now()) {
  const e = getEntry(url);
  if (!e.updatedAt) return true; // 从未成功过，首次调度即拉取
  const days = INTERVAL_DAYS[updateInterval] || 1;
  return now - e.updatedAt >= days * 24 * 60 * 60 * 1000;
}

/** 定时批量刷新所有 enabled 源（串行，避免对上游瞬时并发） */
async function refreshDueSources(items) {
  const results = [];
  for (const item of (Array.isArray(items) ? items : [])) {
    const url = (item && item.url) || '';
    if (!url || item.enabled !== true) continue;
    if (!isDue(url, item.updateInterval)) continue;
    results.push(await refreshOne(url));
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
  INTERVAL_DAYS
};
