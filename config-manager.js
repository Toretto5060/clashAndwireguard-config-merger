const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const yaml = require('js-yaml');

// 配置文件路径
const CONFIG_FILE = process.env.CONFIG_FILE || path.join(__dirname, 'data', 'config.json');

function newProfileId() {
  return crypto.randomUUID ? crypto.randomUUID() : `wg-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * 归一化单条 configUrls 配置项，兼容旧 string 格式
 * @param {string|object} item
 * @returns {{url: string, enabled: boolean}}
 */
const UPDATE_INTERVALS = ['daily', '3days', 'weekly'];

function normalizeConfigUrlItem(item) {
  if (typeof item === 'string') {
    return { url: item.trim(), enabled: true, updateInterval: 'daily' };
  }
  if (item && typeof item === 'object') {
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    const enabled = item.enabled === true;
    const updateInterval = UPDATE_INTERVALS.includes(item.updateInterval) ? item.updateInterval : 'daily';
    return { url, enabled, updateInterval };
  }
  return { url: '', enabled: false, updateInterval: 'daily' };
}

function normalizeConfigUrls(arr) {
  if (!Array.isArray(arr)) return [];
  return arr
    .map(normalizeConfigUrlItem)
    .filter(item => item.url);
}

/**
 * 解析用户填写的「故障转移组 YAML」片段。
 * 支持顶层：proxies（节点数组）、proxy-providers（对象）、proxy-groups（非空数组）。
 * 返回 { ok, errors, proxies, providers, groups }，解析失败不抛异常，由 validateConfig 收集错误。
 */
function parseFallbackYaml(text) {
  const result = { ok: false, errors: [], proxies: [], providers: {}, groups: [] };
  if (typeof text !== 'string' || !text.trim()) {
    result.ok = true;
    return result;
  }
  let parsed;
  try {
    parsed = yaml.load(text);
  } catch (e) {
    result.errors.push(`autoSelect.fallbackYaml YAML 解析失败: ${e.message}`);
    return result;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    result.errors.push('autoSelect.fallbackYaml 顶层必须是 YAML 对象');
    return result;
  }
  if (parsed.proxies != null) {
    if (!Array.isArray(parsed.proxies)) {
      result.errors.push('autoSelect.fallbackYaml.proxies 必须是数组');
    } else {
      parsed.proxies.forEach((p, i) => {
        if (!p || typeof p !== 'object' || typeof p.name !== 'string' || !p.name.trim()) {
          result.errors.push(`autoSelect.fallbackYaml.proxies[${i}] 缺少有效的 name`);
        } else {
          result.proxies.push(p);
        }
      });
    }
  }
  if (parsed['proxy-providers'] != null) {
    if (typeof parsed['proxy-providers'] !== 'object' || Array.isArray(parsed['proxy-providers'])) {
      result.errors.push('autoSelect.fallbackYaml.proxy-providers 必须是对象');
    } else {
      result.providers = parsed['proxy-providers'];
    }
  }
  if (!Array.isArray(parsed['proxy-groups']) || parsed['proxy-groups'].length === 0) {
    result.errors.push('autoSelect.fallbackYaml.proxy-groups 必须是非空数组');
  } else {
    parsed['proxy-groups'].forEach((g, i) => {
      if (!g || typeof g !== 'object' || typeof g.name !== 'string' || !g.name.trim()) {
        result.errors.push(`autoSelect.fallbackYaml.proxy-groups[${i}] 缺少有效的 name`);
      } else if (typeof g.type !== 'string' || !g.type.trim()) {
        result.errors.push(`autoSelect.fallbackYaml.proxy-groups[${i}] 缺少有效的 type`);
      } else {
        result.groups.push(g);
      }
    });
  }
  result.ok = result.errors.length === 0;
  return result;
}

function normalizeAutoSelectConfig(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: value.enabled !== false,
    addUrlTest: value.addUrlTest !== false,
    addFallback: value.addFallback === true,
    addMasterSwitch: value.addMasterSwitch !== false,
    skipIfSubscriptionHasAutoSelect: value.skipIfSubscriptionHasAutoSelect !== false,
    testUrl: typeof value.testUrl === 'string' && value.testUrl.trim()
      ? value.testUrl.trim()
      : 'https://www.gstatic.com/generate_204',
    interval: Number.isFinite(value.interval) && value.interval >= 60
      ? Math.floor(value.interval)
      : 300,
    tolerance: Number.isFinite(value.tolerance) && value.tolerance >= 0
      ? Math.floor(value.tolerance)
      : 150,
    groupPrefix: typeof value.groupPrefix === 'string' ? value.groupPrefix.trim() : '',
    fallbackYaml: typeof value.fallbackYaml === 'string' ? value.fallbackYaml : ''
  };
}

function normalizeWgProfile(p, index) {
  const dns = Array.isArray(p.wgDns) && p.wgDns.length > 0
    ? p.wgDns.map(d => (typeof d === 'string' ? d.trim() : '')).filter(Boolean)
    : ['8.8.8.8'];
  return {
    id: typeof p.id === 'string' && p.id ? p.id : newProfileId(),
    configName: typeof p.configName === 'string' ? p.configName.trim() : '',
    wgGroupName: (p.wgGroupName != null && String(p.wgGroupName).trim() !== '')
      ? String(p.wgGroupName).trim()
      : '🏠 Home',
    wgMtu: typeof p.wgMtu === 'number' && !Number.isNaN(p.wgMtu) ? p.wgMtu : 1340,
    wgDns: dns.length ? dns : ['8.8.8.8'],
    includeDirect: p.includeDirect !== false
  };
}

/**
 * 旧版单组字段 -> wgProfiles
 */
function migrateConfig(raw) {
  const urls = normalizeConfigUrls(raw.configUrls);
  const rules = Array.isArray(raw.prependRules) ? raw.prependRules : [
    'IP-CIDR,192.168.0.0/16,🏠 Home',
    'IP-CIDR,10.0.0.0/8,🏠 Home',
    'DOMAIN-KEYWORD,local,🏠 Home'
  ];

  const autoSelect = normalizeAutoSelectConfig(raw.autoSelect);

  if (Array.isArray(raw.wgProfiles) && raw.wgProfiles.length > 0) {
    return {
      configUrls: urls,
      prependRules: rules,
      autoSelect,
      wgProfiles: raw.wgProfiles.map((p, i) => normalizeWgProfile(p, i))
    };
  }

  return {
    configUrls: urls,
    prependRules: rules,
    autoSelect,
    wgProfiles: [
      normalizeWgProfile({
        id: 'wg-migrated',
        configName: '',
        wgGroupName: raw.wgGroupName,
        wgMtu: raw.wgMtu,
        wgDns: raw.wgDns,
        includeDirect: true
      }, 0)
    ]
  };
}

// 默认配置
const DEFAULT_CONFIG = migrateConfig({
  configUrls: [],
  prependRules: [
    'IP-CIDR,192.168.0.0/16,🏠 Home',
    'IP-CIDR,10.0.0.0/8,🏠 Home',
    'DOMAIN-KEYWORD,local,🏠 Home'
  ],
  wgProfiles: [
    {
      id: 'wg-default-1',
      configName: '',
      wgGroupName: '🏠 Home',
      wgMtu: 1340,
      wgDns: ['8.8.8.8'],
      includeDirect: true
    }
  ]
});

/**
 * 确保配置文件目录存在
 */
function ensureConfigDir() {
  const configDir = path.dirname(CONFIG_FILE);
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
    console.log(`创建配置目录: ${configDir}`);
  }
}

/**
 * 读取配置文件
 * @returns {object} 配置对象
 */
function loadConfig() {
  try {
    ensureConfigDir();
    
    if (fs.existsSync(CONFIG_FILE)) {
      const data = fs.readFileSync(CONFIG_FILE, 'utf-8');
      const raw = JSON.parse(data);
      const legacy = !Array.isArray(raw.wgProfiles) || raw.wgProfiles.length === 0;
      const config = migrateConfig(raw);
      console.log('已加载配置文件');
      if (legacy) {
        saveConfig(config);
      }
      return config;
    } else {
      console.log('配置文件不存在，使用默认配置');
      saveConfig(DEFAULT_CONFIG);
      return DEFAULT_CONFIG;
    }
  } catch (error) {
    console.error('读取配置文件失败:', error.message);
    return DEFAULT_CONFIG;
  }
}

/**
 * 保存配置文件
 * @param {object} config - 配置对象
 * @returns {boolean} 是否保存成功
 */
function saveConfig(config) {
  try {
    ensureConfigDir();
    
    const data = JSON.stringify(config, null, 2);
    fs.writeFileSync(CONFIG_FILE, data, 'utf-8');
    console.log('配置已保存');
    return true;
  } catch (error) {
    console.error('保存配置文件失败:', error.message);
    return false;
  }
}

/**
 * 验证配置
 * @param {object} config - 配置对象
 * @returns {object} { valid: boolean, errors: [] }
 */
function validateConfig(config) {
  const errors = [];

  if (!Array.isArray(config.configUrls)) {
    errors.push('configUrls 必须是数组');
  } else {
    const seen = new Set();
    let enabledCount = 0;
    config.configUrls.forEach((item, i) => {
      const prefix = `configUrls[${i}]`;
      if (!item || typeof item !== 'object') {
        errors.push(`${prefix} 必须是对象 {url, enabled}`);
        return;
      }
      if (typeof item.url !== 'string' || !item.url.trim()) {
        errors.push(`${prefix}.url 不能为空`);
      } else {
        const u = item.url.trim();
        if (seen.has(u)) {
          errors.push(`${prefix}.url 与前面的订阅源重复: ${u}`);
        }
        seen.add(u);
      }
      if (typeof item.enabled !== 'boolean') {
        errors.push(`${prefix}.enabled 必须是布尔值`);
      } else if (item.enabled === true) {
        enabledCount++;
      }
      if (item.updateInterval != null && !UPDATE_INTERVALS.includes(item.updateInterval)) {
        errors.push(`${prefix}.updateInterval 必须是 daily / 3days / weekly 之一`);
      }
    });
    if (enabledCount > 1) {
      errors.push('订阅源只能有一个启用的（enabled 最多 1 个为 true）');
    }
  }

  if (config.autoSelect != null) {
    if (typeof config.autoSelect !== 'object' || Array.isArray(config.autoSelect)) {
      errors.push('autoSelect 必须是对象');
    } else {
      const as = config.autoSelect;
      ['enabled', 'addUrlTest', 'addFallback', 'addMasterSwitch', 'skipIfSubscriptionHasAutoSelect'].forEach(key => {
        if (as[key] != null && typeof as[key] !== 'boolean') {
          errors.push(`autoSelect.${key} 必须是布尔值`);
        }
      });
      if (as.testUrl != null && (typeof as.testUrl !== 'string' || !/^https?:\/\//i.test(as.testUrl.trim()))) {
        errors.push('autoSelect.testUrl 必须是以 http(s):// 开头的 URL');
      }
      if (as.interval != null && (!Number.isFinite(as.interval) || as.interval < 60)) {
        errors.push('autoSelect.interval 必须是不小于 60 的数字');
      }
      if (as.tolerance != null && (!Number.isFinite(as.tolerance) || as.tolerance < 0)) {
        errors.push('autoSelect.tolerance 必须是不小于 0 的数字');
      }
      if (as.groupPrefix != null && typeof as.groupPrefix !== 'string') {
        errors.push('autoSelect.groupPrefix 必须是字符串');
      }
      if (as.fallbackYaml != null && typeof as.fallbackYaml !== 'string') {
        errors.push('autoSelect.fallbackYaml 必须是字符串');
      } else if (typeof as.fallbackYaml === 'string' && as.fallbackYaml.trim()) {
        const parsedFallback = parseFallbackYaml(as.fallbackYaml);
        errors.push(...parsedFallback.errors);
      }
    }
  }

  if (!Array.isArray(config.prependRules)) {
    errors.push('prependRules 必须是数组');
  }

  if (!Array.isArray(config.wgProfiles) || config.wgProfiles.length === 0) {
    errors.push('wgProfiles 必须至少包含一组 WireGuard 配置');
  } else {
    const names = new Set();
    const confNames = new Set();

    config.wgProfiles.forEach((p, i) => {
      const prefix = `wgProfiles[${i}]`;
      if (typeof p.wgGroupName !== 'string' || p.wgGroupName.trim() === '') {
        errors.push(`${prefix}.wgGroupName 不能为空`);
      } else {
        const gn = p.wgGroupName.trim();
        if (names.has(gn)) {
          errors.push(`代理组名称重复: ${gn}`);
        }
        names.add(gn);
      }
      if (typeof p.wgMtu !== 'number' || p.wgMtu < 1 || p.wgMtu > 1500) {
        errors.push(`${prefix}.wgMtu 必须是 1-1500 之间的数字`);
      }
      if (!Array.isArray(p.wgDns) || p.wgDns.length === 0) {
        errors.push(`${prefix}.wgDns 必须是非空数组`);
      } else {
        const dnsOk = p.wgDns.some(d => typeof d === 'string' && d.trim() !== '');
        if (!dnsOk) {
          errors.push(`${prefix}.wgDns 至少填写一个 DNS`);
        }
      }
      if (p.includeDirect != null && typeof p.includeDirect !== 'boolean') {
        errors.push(`${prefix}.includeDirect 必须是布尔值`);
      }
    });
  }

  return {
    valid: errors.length === 0,
    errors: errors
  };
}

module.exports = {
  loadConfig,
  saveConfig,
  validateConfig,
  DEFAULT_CONFIG,
  migrateConfig,
  normalizeWgProfile,
  normalizeConfigUrlItem,
  normalizeConfigUrls,
  UPDATE_INTERVALS,
  newProfileId,
  normalizeAutoSelectConfig,
  parseFallbackYaml
};

