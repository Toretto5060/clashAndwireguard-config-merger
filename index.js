const express = require('express');
const fs = require('fs');
const { execFile } = require('child_process');
const path = require('path');
const yaml = require('js-yaml');
const { loadAllWireGuardConfigs, convertToClashProxy } = require('./wireguard-parser');
const {
  appendMultipleWireGuardProfiles,
  ensureDirectAliasGroup,
  createEmptyConfig,
  mergeConfigs,
  injectAutoSelectGroups,
  buildDirectFallback
} = require('./config-merger');
// 仅保留 stale 读取作为最后兜底；不再写入——源数据由 sourceStore 负责
const { readStaleRemoteCache } = require('./remote-subscription-cache');
const sourceStore = require('./source-subscription-store');
const {
  loadConfig,
  saveConfig,
  validateConfig,
  normalizeAutoSelectConfig
} = require('./config-manager');
const {
  createToken,
  getTokenRecord,
  incrementTokenUsage,
  markBlankTemplateServedAfterRevoke,
  revokeToken,
  removeToken,
  updateTokenOptions,
  getTokenByConfig,
  getAllTokens
} = require('./token-manager');
const { 
  isIPLocked, 
  recordLoginFailure, 
  clearLoginAttempts, 
  generateSessionToken, 
  verifyCredentials,
  formatRemainingTime 
} = require('./auth-manager');

const app = express();
const PORT = process.env.PORT || 3000;
const CONF_DIR = process.env.CONF_DIR || path.join(__dirname, 'conf');
const SCRIPT_DIR = process.env.SCRIPT_DIR || path.join(__dirname, 'script');
// 无 WireGuard 配置时的默认订阅槽位名：让「生成订阅」不依赖 WG 配置文件存在
const DEFAULT_CONFIG_NAME = 'default';

function validateWgClientName(name) {
  return typeof name === 'string' && /^[a-zA-Z0-9._-]+$/.test(name) && name.length >= 1 && name.length <= 64;
}

/**
 * 获取生成订阅链接时应使用的「公网 origin」
 *
 * 优先级（从高到低）：
 *   1. 环境变量 PUBLIC_BASE_URL：强制指定，含协议+域名+端口+可选路径前缀
 *      例如 https://sub.example.com 或 https://example.com/clash
 *   2. 反代头 X-Forwarded-Proto / X-Forwarded-Host / X-Forwarded-Prefix
 *      （nginx 等反代默认携带，docker bridge / 容器直连时无）
 *   3. Express 默认 req.protocol + req.get('host')（容器直连时拿到的是 socket 内网地址）
 *
 * 反代时务必让 nginx 传以下头，否则仍会拿到内网地址：
 *   proxy_set_header Host              $host;
 *   proxy_set_header X-Real-IP         $remote_addr;
 *   proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
 *   proxy_set_header X-Forwarded-Proto $scheme;
 *   proxy_set_header X-Forwarded-Host  $host;
 */
function getPublicOrigin(req) {
  const envBase = (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (envBase) return envBase;
  const first = (v) => (v || '').split(',')[0].trim();
  const xfProto = first(req.get('x-forwarded-proto'));
  const xfHost = first(req.get('x-forwarded-host'));
  const xfPrefix = first(req.get('x-forwarded-prefix')).replace(/\/+$/, '');
  const protocol = xfProto || req.protocol;
  const host = xfHost || req.get('host');
  return `${protocol}://${host}${xfPrefix}`;
}

function runWgScript(scriptBase, args, res) {
  const scriptPath = path.join(SCRIPT_DIR, scriptBase);
  if (!fs.existsSync(scriptPath)) {
    return res.status(503).json({
      success: false,
      error: `脚本不存在: ${scriptPath}（请挂载 SCRIPT_DIR 或将脚本放入 script 目录）`
    });
  }
  execFile('/bin/sh', [scriptPath, ...args], {
    timeout: 120000,
    maxBuffer: 10 * 1024 * 1024,
    env: process.env
  }, (err, stdout, stderr) => {
    const code = err && typeof err.code === 'number' ? err.code : 0;
    const success = code === 0;
    res.status(success ? 200 : 500).json({
      success,
      exitCode: code,
      stdout: (stdout || '').toString(),
      stderr: (stderr || '').toString(),
      error: success ? undefined : (err && err.message ? err.message : '脚本退出码非 0')
    });
  });
}

// Session存储（内存中）
const sessions = new Map();

// 获取客户端IP地址
function getClientIP(req) {
  return req.headers['x-forwarded-for']?.split(',')[0].trim() || 
         req.headers['x-real-ip'] || 
         req.connection.remoteAddress || 
         req.socket.remoteAddress;
}

// 认证中间件
function requireAuth(req, res, next) {
  const token = req.headers['authorization']?.replace('Bearer ', '') || 
                req.query.token;
  
  if (!token || !sessions.has(token)) {
    return res.status(401).json({ error: 'Unauthorized', message: '请先登录' });
  }
  
  const session = sessions.get(token);
  const now = Date.now();
  
  // Session有效期24小时
  if (now - session.createdAt > 24 * 60 * 60 * 1000) {
    sessions.delete(token);
    return res.status(401).json({ error: 'Unauthorized', message: '登录已过期，请重新登录' });
  }
  
  // 更新最后活动时间
  session.lastActivity = now;
  
  next();
}

// 中间件
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// 从配置文件加载配置
let appConfig = loadConfig();

// 在启动时加载所有 WireGuard 配置
let wireguardConfigs = {};

/**
 * 重新排序配置对象的键，确保 proxies、proxy-groups、rules 在最后
 * 保持原配置中其他字段的原有顺序
 */
function reorderConfigKeys(config) {
  const ordered = {};
  const keyFields = ['proxies', 'proxy-groups', 'rules'];
  
  // 先添加所有非关键字段（保持原有顺序）
  Object.keys(config).forEach(key => {
    if (!keyFields.includes(key)) {
      ordered[key] = config[key];
    }
  });
  
  // 最后按顺序添加关键字段
  keyFields.forEach(key => {
    if (config.hasOwnProperty(key)) {
      ordered[key] = config[key];
    }
  });
  
  return ordered;
}

/**
 * 生成空的配置模板
 */
function generateEmptyConfigTemplate() {
  return {
    port: 7890,
    'socks-port': 7891,
    'allow-lan': false,
    mode: 'rule',
    'log-level': 'info',
    'external-controller': '127.0.0.1:9090',
    proxies: [],
    'proxy-groups': [
      {
        name: '🚀 订阅已过期',
        type: 'select',
        proxies: ['DIRECT']
      }
    ],
    rules: [
      'MATCH,🚀 订阅已过期'
    ]
  };
}

/**
 * 格式化订阅信息为响应头格式（使用原始字节数和时间戳）
 */
function formatSubscriptionHeader(info) {
  const parts = [];
  
  // 使用原始字节数，不是格式化后的字符串
  if (info.upload !== undefined) parts.push(`upload=${info.upload}`);
  if (info.download !== undefined) parts.push(`download=${info.download}`);
  if (info.total !== undefined) parts.push(`total=${info.total}`);
  if (info.expire !== undefined) parts.push(`expire=${info.expire}`);
  
  return parts.join('; ');
}

/** 与左侧 Web 订阅源脱敏规则一致（中间打星） */
function maskSubscriptionUrlForComment(url) {
  if (!url || typeof url !== 'string') return url || '';
  if (url.length < 20) return url;
  const protocolEnd = url.indexOf('://');
  if (protocolEnd === -1) {
    if (url.length <= 10) return url;
    const a = url.slice(0, 5);
    const b = url.slice(-5);
    return `${a}${'*'.repeat(Math.min(30, url.length - 10))}${b}`;
  }
  const protocol = url.slice(0, protocolEnd + 3);
  const rest = url.slice(protocolEnd + 3);
  if (rest.length <= 10) return url;
  const visibleStart = rest.slice(0, 5);
  const visibleEnd = rest.slice(-5);
  return `${protocol}${visibleStart}${'*'.repeat(Math.min(30, rest.length - 10))}${visibleEnd}`;
}

function formatZhCommentTime(ms) {
  if (ms == null || Number.isNaN(ms)) return '—';
  return new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
}

function maskUrlForUi(url) {
  if (!url || typeof url !== 'string') return url || '';
  if (url.length < 20) return url;
  const protocolEnd = url.indexOf('://');
  if (protocolEnd === -1) {
    if (url.length <= 10) return url;
    const a = url.slice(0, 5);
    const b = url.slice(-5);
    return `${a}${'*'.repeat(Math.min(30, url.length - 10))}${b}`;
  }
  const protocol = url.slice(0, protocolEnd + 3);
  const rest = url.slice(protocolEnd + 3);
  if (rest.length <= 10) return url;
  const visibleStart = rest.slice(0, 5);
  const visibleEnd = rest.slice(-5);
  return `${protocol}${visibleStart}${'*'.repeat(Math.min(30, rest.length - 10))}${visibleEnd}`;
}

/**
 * 生成订阅信息 YAML 注释（含拉取状态、时间、打码 URL）
 * @param {Array} allSubscriptionInfos
 * @param {{ remoteFetchOk: boolean, usedStaleRemote: boolean, subscriptionDataUpdatedAt: number|null, lastAttemptAt: number, allAutoSelectInfos?: Array, autoSelectInjection?: object }} meta
 */
function generateAllSubscriptionComment(allSubscriptionInfos, meta) {
  const lines = [];
  const {
    remoteFetchOk,
    usedStaleRemote,
    subscriptionDataUpdatedAt,
    lastAttemptAt,
    allAutoSelectInfos,
    autoSelectInjection
  } = meta;

  lines.push('# ========================================');
  lines.push('# 订阅信息');
  lines.push('# ========================================');

  if (remoteFetchOk) {
    lines.push('# 远程订阅拉取: 成功');
  } else if (usedStaleRemote) {
    lines.push('# 远程订阅拉取: 失败（已使用上次成功拉取的订阅合并结果）');
  } else {
    lines.push('# 远程订阅拉取: 失败（无可用缓存）');
  }

  if (subscriptionDataUpdatedAt != null) {
    const suffix =
      !remoteFetchOk && usedStaleRemote ? '（本次拉取失败，未更新）' : '';
    lines.push(`# 订阅源数据更新时间: ${formatZhCommentTime(subscriptionDataUpdatedAt)}${suffix}`);
  } else {
    lines.push('# 订阅源数据更新时间: —');
  }

  lines.push(`# 最近拉取尝试: ${formatZhCommentTime(lastAttemptAt)}`);

  (allSubscriptionInfos || []).forEach((info, index) => {
    const masked = maskSubscriptionUrlForComment(info.url);
    lines.push(`# 订阅源 ${index + 1}: ${masked}`);

    if (info.uploadFormatted) lines.push(`#   上传流量: ${info.uploadFormatted}`);
    if (info.downloadFormatted) lines.push(`#   下载流量: ${info.downloadFormatted}`);
    if (info.usedFormatted) lines.push(`#   已用流量: ${info.usedFormatted}`);
    if (info.totalFormatted) lines.push(`#   总流量: ${info.totalFormatted}`);
    if (info.remainingFormatted) lines.push(`#   剩余流量: ${info.remainingFormatted}`);
    if (info.expireFormatted) lines.push(`#   到期时间: ${info.expireFormatted}`);

    const autoInfo = (allAutoSelectInfos || [])[index];
    if (autoInfo) {
      lines.push(`#   自动选择: ${autoInfo.hasAutoSelect ? '订阅源自带 (' + autoInfo.types.join(', ') + ')' : '订阅源未自带'}`);
    }

    if (index < (allSubscriptionInfos || []).length - 1) {
      lines.push('#   ---');
    }
  });

  if (remoteFetchOk && autoSelectInjection) {
    if (autoSelectInjection.injected) {
      lines.push(`# 自动故障转移: 已注入 ${autoSelectInjection.groups.join(' / ')}（${autoSelectInjection.proxyCount} 个候选节点）`);
    } else {
      lines.push(`# 自动故障转移: 未注入（${autoSelectInjection.reason || '无需注入'}）`);
    }
  }

  lines.push('# ========================================');
  lines.push('');

  return lines.join('\n');
}

function loadConfigs() {
  console.log('\n========================================');
  console.log('正在加载 WireGuard 配置...');
  console.log('配置目录:', CONF_DIR);
  console.log('========================================\n');
  
  wireguardConfigs = loadAllWireGuardConfigs(CONF_DIR);
  
  console.log('\n========================================');
  console.log(`已加载 ${Object.keys(wireguardConfigs).length} 个 WireGuard 配置`);
  console.log('配置列表:', Object.keys(wireguardConfigs).join(', '));
  console.log('========================================\n');
  
  // 不再因 configName 不在 WG 配置列表就自动失效 token：
  // 订阅现在可独立于 WG 存在（无 WG 时只生成订阅源配置），保留这些 token。
  const availableConfigs = Object.keys(wireguardConfigs);
  const missingWgTokens = getAllTokens().filter(token => !availableConfigs.includes(token.configName));
  if (missingWgTokens.length > 0) {
    console.log(`ℹ️ ${missingWgTokens.length} 个订阅的槽位无对应 WG 配置（将只生成订阅源配置，不注入 WireGuard）`);
  }
}

// 初始加载配置
loadConfigs();

// 中间件：日志
app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
  next();
});

// ==================== 认证API ====================

// 检查IP锁定状态
app.get('/api/auth/status', (req, res) => {
  const ip = getClientIP(req);
  const lockStatus = isIPLocked(ip);
  
  if (lockStatus.locked) {
    const remainingTime = formatRemainingTime(lockStatus.remainingTime);
    return res.json({
      locked: true,
      remainingTime,
      attempts: 10
    });
  }
  
  // 获取当前失败次数（从文件读取）
  const attemptsFile = path.join(__dirname, 'data', 'login-attempts.json');
  let attempts = 0;
  
  try {
    if (fs.existsSync(attemptsFile)) {
      const data = JSON.parse(fs.readFileSync(attemptsFile, 'utf-8'));
      if (data[ip]) {
        attempts = data[ip].failedCount || 0;
      }
    }
  } catch (error) {
    // 忽略错误
  }
  
  res.json({
    locked: false,
    attempts
  });
});

// 登录API
app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body;
  const ip = getClientIP(req);
  
  console.log(`登录尝试 - IP: ${ip}, 用户名: ${username}`);
  
  // 检查IP是否被锁定
  const lockStatus = isIPLocked(ip);
  if (lockStatus.locked) {
    const remainingTime = formatRemainingTime(lockStatus.remainingTime);
    console.log(`登录拒绝 - IP ${ip} 已被锁定，剩余时间: ${remainingTime}`);
    return res.status(429).json({
      error: 'IP已被锁定',
      locked: true,
      remainingTime
    });
  }
  
  // 验证用户名和密码
  if (verifyCredentials(username, password)) {
    // 登录成功
    const token = generateSessionToken();
    sessions.set(token, {
      ip,
      username,
      createdAt: Date.now(),
      lastActivity: Date.now()
    });
    
    // 清除该IP的登录失败记录
    clearLoginAttempts(ip);
    
    console.log(`✓ 登录成功 - IP: ${ip}, 用户名: ${username}`);
    
    return res.json({
      success: true,
      token,
      message: '登录成功'
    });
  } else {
    // 登录失败
    const ipData = recordLoginFailure(ip);
    const remaining = 10 - ipData.failedCount;
    
    console.log(`✗ 登录失败 - IP: ${ip}, 剩余尝试次数: ${remaining}`);
    
    // 检查是否达到锁定阈值
    if (ipData.failedCount >= 10) {
      const lockStatus = isIPLocked(ip);
      const remainingTime = formatRemainingTime(lockStatus.remainingTime);
      
      return res.status(429).json({
        error: '登录失败次数过多，IP已被锁定',
        locked: true,
        remainingTime,
        attempts: 10
      });
    }
    
    return res.status(401).json({
      error: '用户名或密码错误',
      attempts: ipData.failedCount
    });
  }
});

// 登出API
app.post('/api/auth/logout', (req, res) => {
  const token = req.headers['authorization']?.replace('Bearer ', '');
  
  if (token && sessions.has(token)) {
    sessions.delete(token);
    console.log('用户登出');
  }
  
  res.json({ success: true, message: '登出成功' });
});

// ==================== 配置管理API ====================

// 配置管理API - 获取配置
app.get('/api/config', requireAuth, (req, res) => {
  const configUrls = Array.isArray(appConfig.configUrls) ? appConfig.configUrls : [];
  const statuses = sourceStore.getAllStatus(configUrls);
  res.json({
    ...appConfig,
    // 默认下发打码地址（点眼睛才按需取明文）；附更新状态与更新间隔供列表显示。
    configUrls: configUrls.map((item, i) => ({
      url: maskUrlForUi((item && item.url) || ''),
      enabled: !!(item && item.enabled === true),
      updateInterval: (item && item.updateInterval) || 'daily',
      status: statuses[i] || null
    }))
  });
});

// 手动立即刷新单个订阅源（不改变更新间隔；成功与否都刷新该源状态）
app.post('/api/config/urls/refresh', requireAuth, async (req, res) => {
  const url = req.body && typeof req.body.url === 'string' ? req.body.url.trim() : '';
  if (!url) {
    return res.status(400).json({ error: '缺少 url' });
  }
  const known = (Array.isArray(appConfig.configUrls) ? appConfig.configUrls : [])
    .some(item => item && item.url === url);
  if (!known) {
    return res.status(400).json({ error: '该订阅源不在当前配置中' });
  }
  try {
    const snap = await sourceStore.refreshOne(url);
    res.json({
      success: true,
      status: {
        ok: snap.ok,
        error: snap.error,
        updatedAt: snap.updatedAt,
        lastAttemptAt: snap.lastAttemptAt,
        retryCount: snap.retryCount,
        nextRetryAt: snap.nextRetryAt,
        proxyCount: snap.proxyCount,
        hasData: snap.hasData
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 获取订阅源明文（仅在点“眼睛”时按需拉取）
app.get('/api/config/reveal-urls', requireAuth, (req, res) => {
  const configUrls = Array.isArray(appConfig.configUrls) ? appConfig.configUrls : [];
  res.json({
    configUrls: configUrls.map(item => ({
      url: (item && item.url) || '',
      enabled: !!(item && item.enabled === true)
    }))
  });
});

// 配置管理API - 保存配置
app.post('/api/config', requireAuth, (req, res) => {
  try {
    const newConfig = req.body;
    
    // 验证配置
    const validation = validateConfig(newConfig);
    if (!validation.valid) {
      return res.status(400).json({
        error: '配置验证失败',
        details: validation.errors
      });
    }
    
    // 保存配置：补上自动选择默认项，避免旧前端/API 调用遗漏字段
    newConfig.autoSelect = normalizeAutoSelectConfig(newConfig.autoSelect);
    if (saveConfig(newConfig)) {
      appConfig = newConfig;
      console.log('配置已更新');
      res.json({
        success: true,
        message: '配置保存成功'
      });
    } else {
      res.status(500).json({
        error: '保存配置失败'
      });
    }
  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

// 健康检查端点
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    available_configs: Object.keys(wireguardConfigs),
    configs: Object.keys(wireguardConfigs), // 保留旧字段以兼容
    configCount: Object.keys(wireguardConfigs).length,
    // 生成订阅用的槽位：无 WG 配置时给一个默认槽位，让「只生成订阅」也能走下去
    subscription_slots: Object.keys(wireguardConfigs).length > 0
      ? Object.keys(wireguardConfigs)
      : [DEFAULT_CONFIG_NAME],
    configUrls: (appConfig.configUrls || []).map(item => ({
      url: (item && item.url) || '',
      enabled: !!(item && item.enabled === true)
    })),
    wgProfiles: appConfig.wgProfiles
  });
});

// 重新加载配置端点
app.post('/reload', requireAuth, (req, res) => {
  try {
    loadConfigs();
    appConfig = loadConfig(); // 重新加载应用配置
    res.json({
      success: true,
      message: '配置已重新加载',
      configs: Object.keys(wireguardConfigs)
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// OpenWrt / 宿主机脚本：新增客户端（调用 add-client.sh）
app.post('/api/wg/add-client', requireAuth, (req, res) => {
  const name = req.body && req.body.name;
  if (!validateWgClientName(name)) {
    return res.status(400).json({
      success: false,
      error: '客户端名称无效（仅字母、数字、. _ -，长度 1～64）'
    });
  }
  runWgScript('add-client.sh', [name], res);
});

// 删除客户端（调用 delete-client.sh，脚本可后续自行替换）
app.post('/api/wg/delete-client', requireAuth, (req, res) => {
  const name = req.body && req.body.name;
  if (!validateWgClientName(name)) {
    return res.status(400).json({
      success: false,
      error: '客户端名称无效（仅字母、数字、. _ -，长度 1～64）'
    });
  }
  runWgScript('delete-client.sh', [name], res);
});

// Token管理API - 创建token
app.post('/api/tokens', requireAuth, (req, res) => {
  try {
    const { configName } = req.body;
    
    if (!configName) {
      return res.status(400).json({ error: '配置名称不能为空' });
    }
    
    // 不再要求 configName 必须对应真实 WireGuard 配置：
    // 无 WG 时允许用默认槽位（如 default）生成「只含订阅源」的配置
    const tokenObj = createToken(configName);
    
    if (!tokenObj) {
      return res.status(409).json({ 
        error: '该配置已有有效的订阅源',
        message: '请先失效现有订阅源后再创建新的'
      });
    }
    
    // 生成完整的订阅URL（新格式包含配置名称）
    const subscriptionUrl = `${getPublicOrigin(req)}/config/${configName}/${tokenObj.token}`;
    
    res.json({
      success: true,
      token: tokenObj.token,
      configName: tokenObj.configName,
      subscriptionUrl: subscriptionUrl,
      createdAt: tokenObj.createdAt
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Token管理API - 获取所有token
app.get('/api/tokens', requireAuth, (req, res) => {
  try {
    const tokens = getAllTokens();
    
    // 生成完整的订阅URL（新格式包含配置名称）
    const origin = getPublicOrigin(req);

    const tokensWithUrl = tokens.map(t => {
      const full = `${origin}/config/${t.configName}/${t.token}`;
      const isActive = t.active !== false;
      return {
        ...t,
        // 默认不返回未失效订阅的明文 URL
        subscriptionUrl: isActive ? undefined : full,
        subscriptionUrlMasked: isActive ? maskUrlForUi(full) : undefined
      };
    });
    
    res.json(tokensWithUrl);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 按需获取某个订阅 token 的明文链接（用于“眼睛/复制”）
app.get('/api/tokens/:token/url', requireAuth, (req, res) => {
  try {
    const { token } = req.params;
    const all = getAllTokens();
    const t = all.find(x => x.token === token);
    if (!t) {
      return res.status(404).json({ error: 'Token不存在' });
    }
    const full = `${getPublicOrigin(req)}/config/${t.configName}/${t.token}`;
    res.json({
      token: t.token,
      active: t.active !== false,
      subscriptionUrl: full
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Token管理API - 更新订阅合并选项（路由规则 / WireGuard）
app.patch('/api/tokens/:token', requireAuth, (req, res) => {
  try {
    const { token } = req.params;
    const body = req.body || {};
    const patch = {};
    if (typeof body.useRules === 'boolean') {
      patch.useRules = body.useRules;
    }
    if (typeof body.useWireGuard === 'boolean') {
      patch.useWireGuard = body.useWireGuard;
    }
    if (Array.isArray(body.customRules)) {
      patch.customRules = body.customRules;
    }
    if (body.customRulesPosition === 'before' || body.customRulesPosition === 'after') {
      patch.customRulesPosition = body.customRulesPosition;
    }
    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ error: '请提供 useRules/useWireGuard/customRules/customRulesPosition' });
    }
    const all = getAllTokens();
    const existing = all.find(t => t.token === token);
    if (!existing) {
      return res.status(404).json({ error: 'Token不存在' });
    }
    if (existing.active === false) {
      return res.status(400).json({ error: '已失效的订阅无法修改选项' });
    }
    if (patch.customRules) {
      // 允许保存空数组：用于清空/删除该客户端的自定义路由规则
      const cleaned = patch.customRules.map(s => String(s).trim()).filter(Boolean);
      patch.customRules = cleaned;
    }
    const updated = updateTokenOptions(token, patch);
    if (!updated) {
      return res.status(500).json({ error: '更新失败' });
    }
    res.json({
      success: true,
      token: updated.token,
      configName: updated.configName,
      useRules: updated.useRules !== false,
      useWireGuard: updated.useWireGuard !== false,
      customRules: Array.isArray(updated.customRules) ? updated.customRules : [],
      customRulesPosition: updated.customRulesPosition === 'before' ? 'before' : 'after'
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Token管理API - 失效token
app.delete('/api/tokens/:token', requireAuth, (req, res) => {
  try {
    const { token } = req.params;
    
    const success = revokeToken(token);
    
    if (success) {
      res.json({
        success: true,
        message: 'Token已失效'
      });
    } else {
      res.status(404).json({
        error: 'Token不存在'
      });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Token管理API - 删除失效token记录（彻底移除）
app.delete('/api/tokens/:token/remove', requireAuth, (req, res) => {
  try {
    const { token } = req.params;
    const all = getAllTokens();
    const tokenObj = all.find(t => t.token === token);
    if (!tokenObj) {
      return res.status(404).json({ error: 'Token不存在' });
    }
    if (tokenObj.active !== false) {
      return res.status(400).json({ error: '仅支持删除已失效的Token记录' });
    }
    const success = removeToken(token);
    if (success) {
      return res.json({ success: true, message: 'Token记录已删除' });
    }
    res.status(500).json({ error: '删除失败' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 订阅端点 - 通过token获取配置（新格式包含配置名称）
app.get('/config/:configName/:token', async (req, res) => {
  try {
    const { configName, token } = req.params;

    const tokenRecord = getTokenRecord(token);

    // 已从列表「删除记录」等：文件里无此 token——直接断开连接，不发送任何 HTTP 状态码与正文（不返回 404）
    if (!tokenRecord) {
      console.log(`⚠️ Token 不存在（已删除记录或从未存在） [${token}]: ${configName} → 关闭连接，无 HTTP 响应`);
      try {
        req.socket.destroy();
      } catch (e) {
        // ignore
      }
      return;
    }

    // 仅「失效」：记录仍在，返回 200 + 空模板，让客户端用本次拉取结果覆盖本地订阅文件
    if (tokenRecord.active === false) {
      console.log(`⚠️ Token 已失效 [${token}]: ${configName}，返回空配置模板（200）`);
      markBlankTemplateServedAfterRevoke(token);
      const emptyConfig = generateEmptyConfigTemplate();
      const yamlConfig = yaml.dump(emptyConfig, {
        lineWidth: -1,
        noRefs: true,
        sortKeys: false
      });
      const comment =
        '# ⚠️ 此订阅链接已在管理端失效\n' +
        '# 以下为空白配置模板；客户端更新订阅时应以本内容覆盖本地配置文件，从而停用本订阅\n' +
        '# 如需继续使用，请在管理界面重新生成订阅链接\n\n';
      return res.type('text/yaml').send(comment + yamlConfig);
    }

    incrementTokenUsage(token);

    const tokenObj = tokenRecord;

    // 验证token对应的配置名称是否匹配URL中的配置名称
    if (tokenObj.configName !== configName) {
      console.log(`⚠️ Token配置不匹配 [${token}]: URL=${configName}, Token=${tokenObj.configName}，返回空配置模板`);
      
      const emptyConfig = generateEmptyConfigTemplate();
      const yamlConfig = yaml.dump(emptyConfig, {
        lineWidth: -1,
        noRefs: true,
        sortKeys: false
      });
      
      const comment = `# ⚠️ 订阅链接配置不匹配\n# 请使用正确的订阅链接\n\n`;
      
      return res.type('text/yaml').send(comment + yamlConfig);
    }
    
    // 无 WG 配置文件不再提前返回空模板：继续走主流程，
    // 后面 wg 为 undefined 时走 baseConfigWithOptionalPrependRules()，只生成订阅源配置。
    console.log(`\n✓ 订阅请求 [${token}]: ${configName}${wireguardConfigs[configName] ? '' : '（无 WG 配置，仅生成订阅）'}`);

    // 订阅端点只读本地源缓存，不再实时请求上游订阅源。
    // 定时（凌晨5点，见 AUTO_REFRESH_HOUR）与手动刷新负责更新 sourceStore。
    const lastAttemptAt = Date.now();
    const enabledItems = (Array.isArray(appConfig.configUrls) ? appConfig.configUrls : [])
      .filter(item => item && item.enabled === true && item.url);
    const snapshots = enabledItems.map(item => sourceStore.getSnapshot(item.url));
    const usable = snapshots.filter(s => s && s.hasData);

    let baseConfig;
    let subscriptionInfo;
    let allSubscriptionInfos;
    let allAutoSelectInfos;
    let autoSelectInjection;
    let usedStaleRemote = false;
    let subscriptionDataUpdatedAt = null;
    let remoteFetchOk = false;

    if (enabledItems.length === 0) {
      // 无启用源：故障直连兜底（与原 fetchAndMergeConfigs 行为一致）
      const fallback = buildDirectFallback();
      baseConfig = fallback.config;
      subscriptionInfo = null;
      allSubscriptionInfos = [];
      allAutoSelectInfos = [];
      autoSelectInjection = null;
    } else if (usable.length > 0) {
      // 从已缓存的源数据合并 + 注入自动组；此处不再发起任何 HTTP 请求
      try {
        const configs = usable.map(s => s.config);
        baseConfig = mergeConfigs(configs);
        allAutoSelectInfos = usable.map(s => ({
          url: s.url,
          hasAutoSelect: !!(s.autoSelect && s.autoSelect.hasAutoSelect),
          types: Array.isArray(s.autoSelect && s.autoSelect.types) ? s.autoSelect.types : []
        }));
        autoSelectInjection = injectAutoSelectGroups(baseConfig, appConfig.autoSelect, allAutoSelectInfos);
        const info = usable.find(s => s.subscriptionInfo);
        subscriptionInfo = info ? info.subscriptionInfo : null;
        allSubscriptionInfos = usable.filter(s => s.subscriptionInfo).map(s => ({
          ...s.subscriptionInfo,
          url: s.url
        }));
        subscriptionDataUpdatedAt = usable.reduce((max, s) => Math.max(max, s.updatedAt || 0), 0) || null;
        remoteFetchOk = true;
      } catch (err) {
        console.error('合并本地订阅源缓存异常:', err.message);
        const fallback = buildDirectFallback();
        baseConfig = fallback.config;
        subscriptionInfo = null;
        allSubscriptionInfos = [];
        allAutoSelectInfos = [];
        autoSelectInjection = null;
      }
    } else {
      // 启用了源但都无可用数据：先尝试旧的整体 stale cache，再退回故障直连
      const stale = readStaleRemoteCache(appConfig.configUrls);
      if (stale) {
        baseConfig = stale.config;
        subscriptionInfo = stale.subscriptionInfo;
        allSubscriptionInfos = stale.allSubscriptionInfos;
        allAutoSelectInfos = stale.allAutoSelectInfos;
        autoSelectInjection = stale.autoSelectInjection;
        subscriptionDataUpdatedAt = stale.dataUpdatedAt;
        usedStaleRemote = true;
        console.log('⚠️ 本地订阅源缓存无数据，使用上次成功拉取的整体合并结果');
      } else {
        const fallback = buildDirectFallback();
        baseConfig = fallback.config;
        subscriptionInfo = null;
        allSubscriptionInfos = [];
        allAutoSelectInfos = [];
        autoSelectInjection = null;
      }
    }

    const useRules = tokenObj.useRules !== false;
    const useWireGuard = tokenObj.useWireGuard !== false;
    // 全局路由规则引用 WG 代理组（如 🏠 Home），只在有 WG 配置时才注入；
    // 无 WG 时即使 useRules 勾选也跳过，避免引用不存在的组导致内核报错。
    const hasWgConfig = !!wireguardConfigs[configName];
    const globalRules = useRules && hasWgConfig ? (appConfig.prependRules || []) : [];
    const customRules = Array.isArray(tokenObj.customRules)
      ? tokenObj.customRules.map(s => String(s).trim()).filter(Boolean)
      : [];
    const customPos = tokenObj.customRulesPosition === 'before' ? 'before' : 'after';
    let prependRules = [];
    if (useRules) {
      // 勾选全局路由时：按「自定义路由在全局路由上/下」拼接
      prependRules = customPos === 'before'
        ? [...customRules, ...globalRules]
        : [...globalRules, ...customRules];
    } else if (customRules.length > 0) {
      // 未勾选全局路由但有自定义路由：自定义路由直接放在规则顶部
      prependRules = [...customRules];
    }

    function baseConfigWithOptionalPrependRules() {
      const cfg = JSON.parse(JSON.stringify(baseConfig));
      if (!cfg.rules) cfg.rules = [];
      if (prependRules.length) {
        cfg.rules.unshift(...prependRules);
      }
      return cfg;
    }

    const profile = Array.isArray(appConfig.wgProfiles) && appConfig.wgProfiles.length > 0
      ? appConfig.wgProfiles[0]
      : null;

    let finalConfig;
    if (!useWireGuard) {
      finalConfig = baseConfigWithOptionalPrependRules();
    } else if (!profile) {
      console.log(`⚠️ 未配置 WireGuard 参数（wgProfiles 为空），仅返回远程订阅合并结果`);
      finalConfig = baseConfigWithOptionalPrependRules();
    } else {
      const wg = wireguardConfigs[configName];
      if (!wg) {
        console.log(`⚠️ 找不到对应的 WireGuard 配置: ${configName}，仅返回远程订阅合并结果`);
        finalConfig = baseConfigWithOptionalPrependRules();
      } else {
        const dns = Array.isArray(profile.wgDns)
          ? profile.wgDns.map(d => String(d).trim()).filter(Boolean)
          : [];
        const dnsList = dns.length ? dns : ['8.8.8.8'];
        // 关键：节点名不能与代理组名同名，否则会出现 group 自引用（loop is detected）
        const existingProxyNames = new Set(
          Array.isArray(baseConfig.proxies)
            ? baseConfig.proxies.map(p => p && p.name).filter(Boolean)
            : []
        );
        const groupName = String(profile.wgGroupName || 'WireGuard');
        let wgProxyName = `${groupName} - WG`;
        let suffix = 2;
        while (existingProxyNames.has(wgProxyName) || wgProxyName === groupName) {
          wgProxyName = `${groupName} - WG ${suffix++}`;
        }
        const wgProxy = convertToClashProxy(
          wg,
          wgProxyName,
          profile.wgMtu,
          dnsList
        );
        const items = [{
          wgProxy,
          groupName,
          includeDirect: profile.includeDirect !== false
        }];
        finalConfig = appendMultipleWireGuardProfiles(
          baseConfig,
          items,
          prependRules
        );
      }
    }
    
    // 「🚀 直连」别名组常显（不依赖 WireGuard），固定放在组列表最后
    finalConfig = ensureDirectAliasGroup(finalConfig);

    // 重新排序配置，确保基础配置在前
    finalConfig = reorderConfigKeys(finalConfig);
    
    // 设置订阅信息响应头（使用第一个订阅源）
    if (subscriptionInfo) {
      res.set('Subscription-Userinfo', formatSubscriptionHeader(subscriptionInfo));
    }
    
    // 返回 YAML 格式
    let yamlConfig = yaml.dump(finalConfig, {
      lineWidth: -1,
      noRefs: true,
      sortKeys: false
    });
    
    const infoComment = generateAllSubscriptionComment(allSubscriptionInfos, {
      remoteFetchOk,
      usedStaleRemote,
      subscriptionDataUpdatedAt,
      lastAttemptAt,
      allAutoSelectInfos,
      autoSelectInjection
    });
    yamlConfig = infoComment + yamlConfig;

    res.type('text/yaml').send(yamlConfig);
    
    console.log(`✓ 订阅成功: ${configName} (${token})\n`);
    
  } catch (error) {
    console.error('❌ 处理订阅请求时出错:', error);
    
    // 即使出错也返回空配置模板，确保客户端可以继续使用
    const emptyConfig = generateEmptyConfigTemplate();
    const yamlConfig = yaml.dump(emptyConfig, {
      lineWidth: -1,
      noRefs: true,
      sortKeys: false
    });
    
    const comment = `# ⚠️ 服务器错误: ${error.message}\n# 返回空配置模板，您之前的配置已缓存，可以继续使用\n\n`;
    
    res.type('text/yaml').send(comment + yamlConfig);
  }
});

// 根路径重定向到配置页面
app.get('/', (req, res) => {
  // 如果是API请求，返回JSON
  if (req.headers.accept && req.headers.accept.includes('application/json')) {
    return res.json({
      message: 'WireGuard 配置合并服务',
      usage: '通过Web界面生成订阅token，然后访问 /config/:configName/:token 获取配置',
      available_configs: Object.keys(wireguardConfigs),
      endpoints: {
        webui: '/ (Web界面)',
        health: '/health',
        reload: '/reload (POST)',
        configApi: '/api/config (GET/POST)',
        tokenManagement: '/api/tokens (GET/POST/DELETE)',
        subscription: '/config/:configName/:token (订阅端点)'
      },
      config: {
        config_urls: appConfig.configUrls,
        conf_dir: CONF_DIR,
        wg_profiles: appConfig.wgProfiles
      }
    });
  }
  
  // 默认返回HTML配置页面
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// 凌晨 5 点（北京时间）自动刷新订阅源：每 10 分钟检查一次，同一天只跑一次。
// 到点按各源所选间隔（daily/3days/weekly）判断是否该拉，到期必拉；
// 判断基准为「上次定时调度日」，与手动更新/上次成功时间解耦。
const AUTO_REFRESH_HOUR = 5; // 北京时间小时（24 小时制），改这里即可调整自动更新时刻
let lastAutoRefreshDay = null;
function beijingDateParts(now) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  });
  const parts = {};
  fmt.formatToParts(now).forEach(p => { parts[p.type] = p.value; });
  return parts;
}
async function maybeAutoRefresh() {
  const now = new Date();
  const p = beijingDateParts(now);
  const day = `${p.year}-${p.month}-${p.day}`;
  const hour = parseInt(p.hour, 10);
  if (hour !== AUTO_REFRESH_HOUR) return;
  if (lastAutoRefreshDay === day) return;
  lastAutoRefreshDay = day;
  const enabled = (Array.isArray(appConfig.configUrls) ? appConfig.configUrls : [])
    .filter(item => item && item.enabled === true && item.url);
  if (enabled.length === 0) return;
  console.log(`[定时更新] 北京时间 ${day} ${String(AUTO_REFRESH_HOUR).padStart(2, '0')}:00，检查 ${enabled.length} 个订阅源的更新间隔...`);
  try {
    const results = await sourceStore.refreshDueSources(enabled);
    console.log(`[定时更新] 完成，实际刷新 ${results.length} 个源`);
  } catch (err) {
    console.error('[定时更新] 异常:', err.message);
  }
}
// 启动补偿：服务一启动就按各源间隔检查所有启用源，到期的立即拉一次，
// 弥补容器在凌晨 5 点窗口停机而错过的更新（不依赖当前是不是 5 点）。
async function catchUpOnStartup() {
  const enabled = (Array.isArray(appConfig.configUrls) ? appConfig.configUrls : [])
    .filter(item => item && item.enabled === true && item.url);
  if (enabled.length === 0) return;
  const due = enabled.filter(item => sourceStore.isDue(item.url, item.updateInterval));
  if (due.length === 0) {
    console.log('[启动补偿] 所有启用源均未到更新间隔，无需补偿');
    return;
  }
  console.log(`[启动补偿] ${due.length}/${enabled.length} 个源已到/超更新间隔，立即更新...`);
  try {
    const results = await sourceStore.refreshDueSources(due);
    console.log(`[启动补偿] 完成，实际更新 ${results.length} 个源`);
  } catch (err) {
    console.error('[启动补偿] 异常:', err.message);
  }
}

// 失败重试检查：每 5 分钟看一次有没有到期的失败重试（首次失败算重试 1，共 3 次，成功清零、3 次后停止等下个更新间隔）
async function checkFailedRetries() {
  const enabled = (Array.isArray(appConfig.configUrls) ? appConfig.configUrls : [])
    .filter(item => item && item.enabled === true && item.url);
  if (enabled.length === 0) return;
  try {
    const results = await sourceStore.refreshRetryDueSources(enabled);
    if (results.length > 0) console.log(`[失败重试] 本轮执行 ${results.length} 次重试`);
  } catch (err) {
    console.error('[失败重试] 异常:', err.message);
  }
}

setInterval(maybeAutoRefresh, 10 * 60 * 1000);
setInterval(checkFailedRetries, sourceStore.RETRY_INTERVAL_MS);
setTimeout(catchUpOnStartup, 2000); // 启动 2 秒后做一次补偿（覆盖错过 5 点窗口的情况）

// 启动服务器
app.listen(PORT, '0.0.0.0', () => {
  console.log('\n========================================');
  console.log(`✓ 服务器已启动`);
  console.log(`✓ 监听端口: ${PORT}`);
  console.log(`✓ 可用配置: ${Object.keys(wireguardConfigs).length} 个`);
  console.log(`✓ Web管理界面: http://localhost:${PORT}`);
  console.log('\n当前配置:');
  console.log(`  - 订阅源: ${appConfig.configUrls.length > 0 ? appConfig.configUrls.length + ' 个' : '未配置'}`);
  const enabledCount = (appConfig.configUrls || []).filter(u => u && u.enabled === true).length;
  console.log(`  - 已启用订阅源: ${enabledCount} 个${enabledCount === 0 ? '（将启用故障直连兜底）' : ''}`);
  console.log(`  - CONF_DIR: ${CONF_DIR}`);
  const wgN = Array.isArray(appConfig.wgProfiles) ? appConfig.wgProfiles.length : 0;
  console.log(`  - WireGuard 配置组: ${wgN} 组`);
  console.log('========================================\n');
});

// 优雅退出
process.on('SIGTERM', () => {
  console.log('收到 SIGTERM 信号，正在关闭服务器...');
  process.exit(0);
});

process.on('SIGINT', () => {
  console.log('\n收到 SIGINT 信号，正在关闭服务器...');
  process.exit(0);
});

