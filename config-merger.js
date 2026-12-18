const axios = require('axios');
const yaml = require('js-yaml');
const { parseFallbackYaml } = require('./config-manager');

// 节点自动选择相关常量
const AUTO_SELECT_GROUP_TYPES = ['url-test', 'fallback', 'load-balance', 'automatic'];
const AUTO_TEST_URL = 'https://www.gstatic.com/generate_204';
const AUTO_TEST_INTERVAL = 300;
const AUTO_TEST_TOLERANCE = 150;
const AUTO_URL_TEST_GROUP = '♻️ 择优选择';
const AUTO_FALLBACK_GROUP = '♻️ 故障转移';
const AUTO_MASTER_GROUP = '🚀 手动选择';
// 「直连」别名组常显（不依赖 WireGuard），带小火箭图标；总开关内引用同名
const DIRECT_LABEL = '🚀 直连';
const MASTER_DIRECT_OPTION = DIRECT_LABEL;

function normalizeAutoSelectOptions(raw) {
  const options = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: options.enabled !== false,
    addUrlTest: options.addUrlTest !== false,
    addFallback: options.addFallback === true,
    addMasterSwitch: options.addMasterSwitch !== false,
    skipIfSubscriptionHasAutoSelect: options.skipIfSubscriptionHasAutoSelect !== false,
    testUrl: typeof options.testUrl === 'string' && options.testUrl.trim()
      ? options.testUrl.trim()
      : AUTO_TEST_URL,
    interval: Number.isFinite(options.interval) && options.interval >= 60
      ? Math.floor(options.interval)
      : AUTO_TEST_INTERVAL,
    tolerance: Number.isFinite(options.tolerance) && options.tolerance >= 0
      ? Math.floor(options.tolerance)
      : AUTO_TEST_TOLERANCE,
    groupPrefix: typeof options.groupPrefix === 'string' && options.groupPrefix.trim()
      ? options.groupPrefix.trim()
      : '',
    fallbackYaml: typeof options.fallbackYaml === 'string' ? options.fallbackYaml : ''
  };
}

/**
 * 从 URL 拉取配置文件
 * @param {string} url - 配置文件 URL
 * @returns {Promise<object>} 配置对象和订阅信息
 */
async function fetchConfig(url) {
  try {
    console.log(`正在从 ${url} 拉取配置...`);
    const response = await axios.get(url, {
      timeout: 10000,
      headers: {
        'User-Agent': 'clash.meta'
      }
    });
    
    // 尝试解析为 YAML
    let config;
    try {
      config = yaml.load(response.data);
    } catch (e) {
      // 如果不是 YAML，尝试作为 JSON
      config = typeof response.data === 'string' ? JSON.parse(response.data) : response.data;
    }

    // 清洗不合规字段：部分订阅源会把 short-id 写成字符串 "null"，
    // Clash/Clash Meta 不接受此值，运行时会报解析错误。统一改为空串。
    sanitizeSubscriptionConfig(config);

    // 提取订阅信息
    const subscriptionInfo = extractSubscriptionInfo(response.headers);

    // 检测该订阅源是否自带 url-test / fallback / load-balance 自动选择组
    const autoSelect = detectAutoSelectGroups(config);

    console.log(`成功拉取配置: ${url}`);
    if (subscriptionInfo) {
      console.log('订阅信息:', subscriptionInfo);
    }
    console.log(`订阅源自动选择检测 [${url}]: ${autoSelect.hasAutoSelect ? '已存在 (' + autoSelect.types.join(', ') + ')' : '不存在'}`);
    
    return { config, subscriptionInfo, autoSelect };
  } catch (error) {
    console.error(`拉取配置失败 ${url}:`, error.message);
    return null;
  }
}

/**
 * 从响应头提取订阅信息
 * @param {object} headers - HTTP 响应头
 * @returns {object|null} 订阅信息
 */
function extractSubscriptionInfo(headers) {
  const userInfo = headers['subscription-userinfo'];
  if (!userInfo) {
    return null;
  }
  
  const info = {};
  const parts = userInfo.split(';').map(p => p.trim());
  
  parts.forEach(part => {
    const [key, value] = part.split('=');
    if (key && value) {
      info[key.trim()] = parseInt(value.trim());
    }
  });
  
  // 保留原始字节数和时间戳，同时添加格式化信息用于显示
  const result = {
    raw: info // 保留原始数据
  };
  
  // 计算已用流量（用于显示）
  if (info.upload !== undefined && info.download !== undefined) {
    const uploadGB = (info.upload / (1024 * 1024 * 1024)).toFixed(2);
    const downloadGB = (info.download / (1024 * 1024 * 1024)).toFixed(2);
    const used = info.upload + info.download;
    const usedGB = (used / (1024 * 1024 * 1024)).toFixed(2);
    
    result.upload = info.upload;
    result.download = info.download;
    result.used = used; // 原始字节数
    result.uploadFormatted = `${uploadGB} GB`;
    result.downloadFormatted = `${downloadGB} GB`;
    result.usedFormatted = `${usedGB} GB`;
  }
  
  if (info.total !== undefined) {
    const totalGB = (info.total / (1024 * 1024 * 1024)).toFixed(2);
    result.total = info.total; // 原始字节数
    result.totalFormatted = `${totalGB} GB`;
    
    // 计算剩余
    if (info.upload !== undefined && info.download !== undefined) {
      const remainingBytes = info.total - info.upload - info.download;
      const remainingGB = (remainingBytes / (1024 * 1024 * 1024)).toFixed(2);
      result.remaining = remainingBytes;
      result.remainingFormatted = `${remainingGB} GB`;
    }
  }
  
  if (info.expire !== undefined) {
    const expireDate = new Date(info.expire * 1000);
    result.expire = info.expire; // 原始时间戳
    result.expireFormatted = expireDate.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  }
  
  return Object.keys(result.raw).length > 0 ? result : null;
}

/**
 * 从多个订阅源拉取并合并配置
 * @param {Array<string|{url: string, enabled: boolean}>} urls - 订阅源列表
 *   - 兼容旧 string[]：自动视为 enabled=true
 *   - 新格式：只拉取 enabled=true 的源
 * @returns {Promise<object>} 合并后的配置对象和订阅信息
 *
 * 行为约定：
 *   1. 没有任何 enabled 源（全部禁用）→ 返回「故障直连」兜底
 *   2. 有 enabled 源但全部拉取失败 → 返回「故障直连」兜底
 *   3. 至少一个成功 → 正常合并返回
 * @param {object} [options] - 自动选择注入选项（来自 appConfig.autoSelect）
 */
async function fetchAndMergeConfigs(urls, options) {
  const autoSelectOptions = normalizeAutoSelectOptions(options);
  const items = (Array.isArray(urls) ? urls : [])
    .map(u => (typeof u === 'string' ? { url: u, enabled: true } : u))
    .filter(it => it && typeof it.url === 'string' && it.url.trim() && it.enabled === true);

  if (items.length === 0) {
    console.warn('所有订阅源都已禁用，启用「故障直连」兜底');
    return buildDirectFallback();
  }

  const configs = [];
  const allSubscriptionInfos = [];
  const allAutoSelectInfos = [];
  let successCount = 0;

  for (const item of items) {
    const url = item.url;
    const result = await fetchConfig(url);
    if (result) {
      successCount++;
      configs.push(result.config);
      const autoSelectInfo = {
        url,
        hasAutoSelect: !!(result.autoSelect && result.autoSelect.hasAutoSelect),
        types: result.autoSelect && Array.isArray(result.autoSelect.types) ? result.autoSelect.types : []
      };
      allAutoSelectInfos.push(autoSelectInfo);
      if (result.subscriptionInfo) {
        // 添加订阅地址信息
        result.subscriptionInfo.url = url;
        allSubscriptionInfos.push(result.subscriptionInfo);
      }
    }
  }

  if (successCount === 0) {
    console.warn('所有启用的订阅源均拉取失败，启用「故障直连」兜底');
    return buildDirectFallback();
  }

  // 合并配置
  const mergedConfig = mergeConfigs(configs);

  const injection = injectAutoSelectGroups(mergedConfig, autoSelectOptions, allAutoSelectInfos);

  // 第一个订阅源用于响应头
  const firstSubscriptionInfo = allSubscriptionInfos.length > 0 ? allSubscriptionInfos[0] : null;

  return {
    config: mergedConfig,
    subscriptionInfo: firstSubscriptionInfo,
    allSubscriptionInfos: allSubscriptionInfos,
    allAutoSelectInfos,
    autoSelectInjection: injection,
    remoteFetchOk: true
  };
}

/**
 * 检测配置中是否已存在自动选择代理组
 * 仅 select 不算自动选择（需要用户手动点选）
 */
function detectAutoSelectGroups(config) {
  const groups = config && Array.isArray(config['proxy-groups']) ? config['proxy-groups'] : [];
  const types = [];
  groups.forEach(group => {
    if (!group || typeof group !== 'object') return;
    const type = typeof group.type === 'string' ? group.type.toLowerCase() : '';
    if (AUTO_SELECT_GROUP_TYPES.includes(type) && !types.includes(type)) {
      types.push(type);
    }
  });
  return { hasAutoSelect: types.length > 0, types };
}

/**
 * 从代理组里收集可作为故障转移候选的节点名
 * 关键：必须排除「代理组名」——否则 url-test/fallback 组引用某个 select 组，
 * 而该 select 组又被塞入自动组入口，Clash 会报 loop is detected。
 * proxyNames 为真实节点白名单（来自 config.proxies）；为空时退化为仅排除组名。
 */
function collectCandidateProxies(groups, proxyNames) {
  const candidates = [];
  const seen = new Set();
  const groupList = Array.isArray(groups) ? groups : [];
  const groupNames = new Set(
    groupList.filter(g => g && typeof g.name === 'string').map(g => g.name)
  );
  const nodeSet = Array.isArray(proxyNames) && proxyNames.length > 0
    ? new Set(proxyNames.filter(n => typeof n === 'string' && n))
    : null;

  groupList.forEach(group => {
    if (!group || typeof group !== 'object') return;
    const type = typeof group.type === 'string' ? group.type.toLowerCase() : '';
    if (AUTO_SELECT_GROUP_TYPES.includes(type)) return;
    (Array.isArray(group.proxies) ? group.proxies : []).forEach(proxy => {
      if (typeof proxy !== 'string' || !proxy || seen.has(proxy)) return;
      if (proxy === 'DIRECT' || proxy === 'REJECT' || proxy === '直连' || proxy === '故障直连' || proxy === DIRECT_LABEL) return;
      // 组名不能作为 url-test/fallback 的成员，否则与自身入口形成环
      if (groupNames.has(proxy)) return;
      // 白名单非空时只保留真实存在的节点
      if (nodeSet && !nodeSet.has(proxy)) return;
      seen.add(proxy);
      candidates.push(proxy);
    });
  });
  return candidates;
}

const DIRECT_PROXY_NAMES = new Set(['DIRECT', 'REJECT', '直连', '直接连接', '故障直连', DIRECT_LABEL]);

/**
 * 判断一个 select 组是否「实质包含真实节点」。
 * 只含 DIRECT/直连别名、或只嵌套其他组但那些组最终也只有 DIRECT 的，返回 false，
 * 这类组不应插入自动选择/故障转移入口。
 * nodeSet 为真实节点名集合；groupByName 用于递归展开组引用。
 */
function groupHasRealProxy(group, groupByName, nodeSet, visited = new Set()) {
  if (!group || group.type !== 'select' || !Array.isArray(group.proxies)) return false;
  if (visited.has(group.name)) return false;
  visited.add(group.name);
  for (const p of group.proxies) {
    if (typeof p !== 'string' || !p) continue;
    if (DIRECT_PROXY_NAMES.has(p)) continue;
    if (nodeSet && nodeSet.has(p)) return true;
    const nested = groupByName.get(p);
    if (nested && groupHasRealProxy(nested, groupByName, nodeSet, visited)) return true;
  }
  return false;
}

/**
 * 若订阅源未提供自动选择组，则注入 url-test / fallback 组
 * 返回注入摘要，供订阅 YAML 顶部注释与调试使用
 */
function injectAutoSelectGroups(config, options, autoSelectInfos) {
  const result = {
    enabled: options.enabled,
    injected: false,
    reason: '',
    urlTestGroup: null,
    fallbackGroup: null,
    fallbackGroups: [],
    masterGroup: null,
    proxyCount: 0,
    groups: []
  };
  if (!options.enabled) {
    result.reason = '自动选择功能已关闭';
    return result;
  }
  if (options.skipIfSubscriptionHasAutoSelect &&
      (autoSelectInfos || []).some(info => info && info.hasAutoSelect)) {
    result.reason = '订阅源已包含自动选择组，跳过注入';
    return result;
  }

  const groups = Array.isArray(config['proxy-groups']) ? config['proxy-groups'] : [];
  const existingNames = new Set(groups.map(g => g && g.name).filter(Boolean));
  const prefix = options.groupPrefix ? `${options.groupPrefix} ` : '';
  const healthOptions = {
    url: options.testUrl,
    interval: options.interval,
    tolerance: options.tolerance
  };

  // 解析用户填写的 fallback YAML；配置保存时已校验，这里容错处理
  const customFallback = options.addFallback && options.fallbackYaml && options.fallbackYaml.trim()
    ? parseFallbackYaml(options.fallbackYaml)
    : { ok: false, proxies: [], providers: {}, groups: [] };
  const hasCustomFallback = customFallback.ok && customFallback.groups.length > 0;

  // 把用户 YAML 里的节点/provider 合并进配置（深拷贝，避免污染配置对象）
  if (hasCustomFallback) {
    if (customFallback.proxies.length > 0) {
      if (!Array.isArray(config.proxies)) config.proxies = [];
      config.proxies.push(...JSON.parse(JSON.stringify(customFallback.proxies)));
    }
    if (Object.keys(customFallback.providers).length > 0) {
      const existingProviders = config['proxy-providers'] && typeof config['proxy-providers'] === 'object'
        ? config['proxy-providers']
        : {};
      config['proxy-providers'] = {
        ...existingProviders,
        ...JSON.parse(JSON.stringify(customFallback.providers))
      };
    }
  }

  const proxyNames = Array.isArray(config.proxies)
    ? config.proxies.map(p => p && p.name).filter(n => typeof n === 'string' && n)
    : [];
  const candidates = collectCandidateProxies(groups, proxyNames);

  const newAutoGroups = [];
  if (options.addUrlTest && candidates.length > 0) {
    const urlTestName = uniqueName(`${prefix}${AUTO_URL_TEST_GROUP}`, existingNames);
    newAutoGroups.push({
      name: urlTestName,
      type: 'url-test',
      proxies: [...candidates],
      ...healthOptions
    });
    result.urlTestGroup = urlTestName;
  }

  if (options.addFallback) {
    if (hasCustomFallback) {
      // 用户自定义 fallback 组：原样注入（含 name/type/proxies/use/health 参数）
      customFallback.groups.forEach(g => {
        const name = `${prefix}${g.name}`;
        if (existingNames.has(name)) {
          result.reason = `fallback 组名与现有组冲突: ${g.name}`;
          return;
        }
        existingNames.add(name);
        const group = JSON.parse(JSON.stringify(g));
        // 若配置了前缀，组本身改名；use/proxies 里的引用是节点名或 provider 名，不受影响
        if (prefix) group.name = name;
        newAutoGroups.push(group);
        result.fallbackGroup = result.fallbackGroup || group.name;
        result.fallbackGroups.push(group.name);
      });
    } else if (candidates.length > 0) {
      // 未填 YAML：沿用旧行为，用订阅节点自动生成
      const fallbackName = uniqueName(`${prefix}${AUTO_FALLBACK_GROUP}`, existingNames);
      newAutoGroups.push({
        name: fallbackName,
        type: 'fallback',
        proxies: [...candidates],
        ...healthOptions
      });
      result.fallbackGroup = fallbackName;
      result.fallbackGroups.push(fallbackName);
    }
  }

  if (!result.urlTestGroup && result.fallbackGroups.length === 0) {
    result.reason = result.reason || 'url-test 与 fallback 均不可用，跳过注入';
    return result;
  }

  // 总开关：select 组，成员 = url-test + fallback + 直连 + 订阅真实节点。
  // 用户只需在总开关切一次「直连」，所有引用它的业务组立即全部直连，且不触发测速。
  // 之所以不能直接把 DIRECT 塞进 url-test/fallback：那类组会按 interval 自动测速，
  // 手动选择会被内核周期性地重新选走，做不到「选了直连就停」。
  // 订阅节点来自 candidates（已排除代理组名/直连别名，均为 config.proxies 里的真实节点），
  // 追加在直连之后，方便在总开关里直接手选某个节点；不会与 url-test/fallback 形成引用环。
  if (options.addMasterSwitch) {
    const masterName = uniqueName(`${prefix}${AUTO_MASTER_GROUP}`, existingNames);
    const masterMembers = [
      ...[result.urlTestGroup, ...result.fallbackGroups].filter(Boolean),
      MASTER_DIRECT_OPTION,
      ...candidates.filter(n => n !== MASTER_DIRECT_OPTION)
    ];
    // 用 unshift 让总开关排在 url-test/fallback 之前（列表最上方）
    newAutoGroups.unshift({
      name: masterName,
      type: 'select',
      proxies: masterMembers
    });
    result.masterGroup = masterName;
  }

  // 给「实质包含真实节点」的 select 组在最前面插入快捷入口。
  // 若启用了总开关，业务组只指向总开关一个（在总开关里统一切换）；
  // 未启用时维持旧行为：分别插入 url-test 和 fallback 两个入口。
  const shortcuts = options.addMasterSwitch
    ? (result.masterGroup ? [result.masterGroup] : [])
    : [result.urlTestGroup, ...result.fallbackGroups].filter(Boolean);
  const groupByName = new Map(groups.filter(g => g && g.name).map(g => [g.name, g]));
  const realNodeNames = proxyNames.length > 0 ? new Set(proxyNames) : null;
  groups.forEach(group => {
    if (!groupHasRealProxy(group, groupByName, realNodeNames)) return;
    [result.urlTestGroup, ...result.fallbackGroups, result.masterGroup].filter(Boolean).forEach(name => {
      const idx = group.proxies.indexOf(name);
      if (idx !== -1) group.proxies.splice(idx, 1);
    });
    group.proxies.unshift(...shortcuts);
  });

  // 自动组放到列表最前面；后续 WireGuard 组注入时也用 unshift，
  // 最终顺序为：WireGuard 组 → 手动选择(总开关) → 择优选择 → 故障转移 → 订阅原有组
  groups.unshift(...newAutoGroups);

  config['proxy-groups'] = groups;
  result.injected = true;
  result.proxyCount = candidates.length;
  result.groups = [result.urlTestGroup, ...result.fallbackGroups, result.masterGroup].filter(Boolean);
  return result;
}

function uniqueName(baseName, existingNames) {
  let name = baseName;
  let suffix = 2;
  while (existingNames.has(name)) {
    name = `${baseName} ${suffix++}`;
  }
  existingNames.add(name);
  return name;
}

/**
 * 清洗订阅源中不合规的字段值
 *
 * 背景：部分上游订阅源会把 short-id 写成字符串 "null"（带引号），
 * 这是上游模板渲染时的占位符未替换，Clash/Clash Meta 解析时会报错。
 * 合规写法是空串 ""，与"未设置 short-id"等价。
 *
 * @param {object} config - 解析后的订阅配置对象
 */
function sanitizeSubscriptionConfig(config) {
  if (!config || typeof config !== 'object') return;
  const proxies = Array.isArray(config.proxies) ? config.proxies : [];
  proxies.forEach((proxy) => {
    if (!proxy || typeof proxy !== 'object') return;
    if (proxy['short-id'] === 'null') {
      proxy['short-id'] = '';
    }
  });
}

/**
 * 合并多个配置对象
 * @param {array} configs - 配置对象数组
 * @returns {object} 合并后的配置
 */
function mergeConfigs(configs) {
  const merged = {
    proxies: [],
    'proxy-groups': [],
    rules: []
  };
  
  configs.forEach(config => {
    if (config.proxies && Array.isArray(config.proxies)) {
      merged.proxies.push(...config.proxies);
    }
    
    if (config['proxy-groups'] && Array.isArray(config['proxy-groups'])) {
      merged['proxy-groups'].push(...config['proxy-groups']);
    }
    
    if (config.rules && Array.isArray(config.rules)) {
      merged.rules.push(...config.rules);
    }
    
    // 合并其他字段（如 dns, tun 等）
    Object.keys(config).forEach(key => {
      if (!['proxies', 'proxy-groups', 'rules'].includes(key) && !merged[key]) {
        merged[key] = config[key];
      }
    });
  });
  
  return merged;
}

/**
 * 生成「故障直连」兜底配置：所有订阅源都禁用或全部拉取失败时使用
 * @returns {object} 含 DIRECT 节点 + 「故障直连」代理组的最小 Clash 配置
 */
function buildDirectFallback() {
  return {
    config: {
      proxies: [
        { name: 'DIRECT', type: 'direct', udp: true }
      ],
      'proxy-groups': [
        {
          name: '故障直连',
          type: 'select',
          proxies: ['DIRECT']
        }
      ],
      rules: ['MATCH,故障直连']
    },
    subscriptionInfo: null,
    allSubscriptionInfos: [],
    remoteFetchOk: false
  };
}

/**
 * 创建空配置
 * @returns {object} 空配置对象
 */
function createEmptyConfig() {
  return {
    proxies: [],
    'proxy-groups': [],
    rules: []
  };
}

/**
 * 追加 WireGuard 配置到合并的配置中
 * @param {object} config - 基础配置
 * @param {object} wgProxy - WireGuard 代理配置
 * @param {string} groupName - 代理组名称
 * @param {array} rules - 规则数组
 * @returns {object} 追加后的配置
 */
function appendWireGuardConfig(config, wgProxy, groupName, rules) {
  // 深拷贝配置，避免修改原对象
  const newConfig = JSON.parse(JSON.stringify(config));
  
  // 添加代理节点
  if (!newConfig.proxies) {
    newConfig.proxies = [];
  }
  newConfig.proxies.push(wgProxy);
  
  // 添加代理组（添加到开头）
  if (!newConfig['proxy-groups']) {
    newConfig['proxy-groups'] = [];
  }
  
  const wgGroup = {
    name: groupName,
    type: 'select',
    proxies: [wgProxy.name]
  };
  newConfig['proxy-groups'].unshift(wgGroup);
  
  // 在规则开头添加规则
  if (!newConfig.rules) {
    newConfig.rules = [];
  }
  newConfig.rules.unshift(...rules);
  
  // // 确保 tun 配置存在
  // if (!newConfig.tun) {
  //   newConfig.tun = {
  //     enable: false,
  //     stack: 'gvisor',
  //     'auto-route': true,
  //     'strict-route': false,
  //     'auto-detect-interface': true,
  //     'dns-hijack': ['any:53']
  //   };
  // }
  
  return newConfig;
}

/**
 * 确保「🚀 直连」别名组常显（不依赖 WireGuard），并放到 proxy-groups 最后。
 * 总开关引用同名，故无论是否启用 WG 都能解析。
 */
function ensureDirectAliasGroup(config) {
  if (!config) return config;
  if (!Array.isArray(config['proxy-groups'])) config['proxy-groups'] = [];
  const groups = config['proxy-groups'];
  const idx = groups.findIndex(g => g && g.name === DIRECT_LABEL);
  const group = { name: DIRECT_LABEL, type: 'select', proxies: ['DIRECT'] };
  if (idx !== -1) {
    groups.splice(idx, 1);
  }
  groups.push(group);
  return config;
}

/**
 * 追加多组 WireGuard：每组一个代理节点 + 一个 select 代理组；规则共用 prependRules
 * @param {object[]} items - { wgProxy, groupName, includeDirect }
 */
function appendMultipleWireGuardProfiles(config, items, prependRules) {
  const newConfig = JSON.parse(JSON.stringify(config));

  if (!newConfig.proxies) newConfig.proxies = [];
  if (!newConfig['proxy-groups']) newConfig['proxy-groups'] = [];
  if (!newConfig.rules) newConfig.rules = [];

  for (const item of items) {
    const { wgProxy, groupName, includeDirect } = item;
    newConfig.proxies.push(wgProxy);

    // 若基础配置中已存在同名代理组，则向其追加 WireGuard 节点，避免创建重复组导致 Clash 回环检测
    const existingGroup = newConfig['proxy-groups'].find(g => g && g.name === groupName);
    if (existingGroup) {
      if (!Array.isArray(existingGroup.proxies)) {
        existingGroup.proxies = [];
      }
      // 固定顺序：DIRECT 在前，WG 在后
      if (includeDirect && !existingGroup.proxies.includes(DIRECT_LABEL)) {
        existingGroup.proxies.unshift(DIRECT_LABEL);
      }
      if (!existingGroup.proxies.includes(wgProxy.name)) {
        existingGroup.proxies.push(wgProxy.name);
      }
      const directIndex = existingGroup.proxies.indexOf(DIRECT_LABEL);
      const wgIndex = existingGroup.proxies.indexOf(wgProxy.name);
      if (directIndex !== -1 && wgIndex !== -1 && directIndex > wgIndex) {
        existingGroup.proxies.splice(directIndex, 1);
        const newWgIndex = existingGroup.proxies.indexOf(wgProxy.name);
        existingGroup.proxies.splice(newWgIndex, 0, DIRECT_LABEL);
      }
    } else {
      const proxies = includeDirect ? [DIRECT_LABEL, wgProxy.name] : [wgProxy.name];
      newConfig['proxy-groups'].unshift({
        name: groupName,
        type: 'select',
        proxies
      });
    }
  }
  newConfig.rules.unshift(...prependRules);

  return newConfig;
}

module.exports = {
  fetchConfig,
  fetchAndMergeConfigs,
  mergeConfigs,
  createEmptyConfig,
  buildDirectFallback,
  appendWireGuardConfig,
  appendMultipleWireGuardProfiles,
  ensureDirectAliasGroup,
  detectAutoSelectGroups,
  injectAutoSelectGroups,
  normalizeAutoSelectOptions,
  DIRECT_LABEL
};

