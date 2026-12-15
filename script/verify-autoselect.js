const assert = require('assert');
const cm = require('../config-merger');
const { migrateConfig, validateConfig, normalizeAutoSelectConfig } = require('../config-manager');

function baseConfig() {
  return {
    proxies: [{ name: 'n1' }, { name: 'n2' }],
    'proxy-groups': [{ name: '节点选择', type: 'select', proxies: ['n1', 'n2', 'DIRECT'] }],
    rules: ['MATCH,节点选择']
  };
}

function runChecks() {
  const options = cm.normalizeAutoSelectOptions({});

  const autoInjected = cm.injectAutoSelectGroups(
    baseConfig(),
    options,
    [{ url: 'x', hasAutoSelect: false, types: [] }]
  );
  assert.strictEqual(autoInjected.injected, true);
  assert.ok(autoInjected.groups.includes('♻️ 自动选择'));
  assert.ok(autoInjected.groups.includes('♻️ 故障转移'));

  const withAuto = cm.detectAutoSelectGroups({
    'proxy-groups': [{ name: 'auto', type: 'url-test', proxies: ['n1'] }]
  });
  assert.deepStrictEqual(withAuto, { hasAutoSelect: true, types: ['url-test'] });

  const skipped = cm.injectAutoSelectGroups(
    { 'proxy-groups': [{ name: 'auto', type: 'url-test', proxies: ['n1'] }] },
    options,
    [{ url: 'x', hasAutoSelect: true, types: ['url-test'] }]
  );
  assert.strictEqual(skipped.injected, false);

  const disabledCfg = baseConfig();
  const disabled = cm.injectAutoSelectGroups(
    disabledCfg,
    cm.normalizeAutoSelectOptions({ enabled: false }),
    [{ url: 'x', hasAutoSelect: false, types: [] }]
  );
  assert.strictEqual(disabled.injected, false);
  assert.strictEqual(disabledCfg['proxy-groups'].length, 1);

  const noCandidates = cm.injectAutoSelectGroups(
    { 'proxy-groups': [{ name: '节点选择', type: 'select', proxies: ['DIRECT'] }] },
    options,
    [{ url: 'x', hasAutoSelect: false, types: [] }]
  );
  assert.strictEqual(noCandidates.injected, false);

  const fallbackOnlyCfg = baseConfig();
  const fallbackOnly = cm.injectAutoSelectGroups(
    fallbackOnlyCfg,
    cm.normalizeAutoSelectOptions({ addUrlTest: false, addFallback: true }),
    [{ url: 'x', hasAutoSelect: false, types: [] }]
  );
  assert.deepStrictEqual(fallbackOnly.groups, ['♻️ 故障转移']);
  assert.strictEqual(fallbackOnlyCfg['proxy-groups'].filter(g => g.type === 'url-test').length, 0);
  assert.strictEqual(fallbackOnlyCfg['proxy-groups'].filter(g => g.type === 'fallback').length, 1);

  const noneCfg = baseConfig();
  const none = cm.injectAutoSelectGroups(
    noneCfg,
    cm.normalizeAutoSelectOptions({ addUrlTest: false, addFallback: false }),
    [{ url: 'x', hasAutoSelect: false, types: [] }]
  );
  assert.strictEqual(none.injected, false);
  assert.strictEqual(noneCfg['proxy-groups'].length, 1);

  const cfg = baseConfig();
  cm.injectAutoSelectGroups(cfg, options, [{ url: 'x', hasAutoSelect: false, types: [] }]);
  const selectGroup = cfg['proxy-groups'].find(g => g.name === '节点选择');
  assert.ok(selectGroup.proxies.includes('♻️ 自动选择'));
  assert.ok(selectGroup.proxies.includes('♻️ 故障转移'));
  assert.strictEqual(cfg['proxy-groups'].filter(g => g.type === 'url-test').length, 1);
  assert.strictEqual(cfg['proxy-groups'].filter(g => g.type === 'fallback').length, 1);

  const testUrlCfg = baseConfig();
  cm.injectAutoSelectGroups(
    testUrlCfg,
    cm.normalizeAutoSelectOptions({ testUrl: 'https://example.com/health', interval: 600, tolerance: 300 }),
    [{ url: 'x', hasAutoSelect: false, types: [] }]
  );
  const urlTestGroup = testUrlCfg['proxy-groups'].find(g => g.type === 'url-test');
  assert.strictEqual(urlTestGroup.url, 'https://example.com/health');
  assert.strictEqual(urlTestGroup.interval, 600);
  assert.strictEqual(urlTestGroup.tolerance, 300);

  // 回归：复现真实订阅的 group 嵌套结构（「🔰国外流量」只引用「🚀 节点选择」）
  // 自动组不得引用任何代理组名，否则 Clash 报 loop is detected
  const nestedCfg = {
    proxies: [{ name: 'hk1' }, { name: 'us1' }],
    'proxy-groups': [
      { name: '🔰国外流量', type: 'select', proxies: ['🚀 节点选择', 'DIRECT'] },
      { name: '🚀 节点选择', type: 'select', proxies: ['hk1', 'us1'] }
    ]
  };
  cm.injectAutoSelectGroups(nestedCfg, options, [{ url: 'x', hasAutoSelect: false, types: [] }]);
  assert.deepStrictEqual(
    nestedCfg['proxy-groups'].map(g => g.name).slice(0, 3),
    ['♻️ 自动选择', '♻️ 故障转移', '🔰国外流量'],
    '自动组必须位于订阅组列表最前面'
  );
  const nestedAuto = nestedCfg['proxy-groups'].find(g => g.type === 'url-test');
  const nestedGroupNames = new Set(nestedCfg['proxy-groups'].map(g => g.name));
  nestedAuto.proxies.forEach(p => {
    assert.ok(!nestedGroupNames.has(p), `自动组不应引用代理组名: ${p}`);
  });
  assert.deepStrictEqual(nestedAuto.proxies, ['hk1', 'us1']);

  // 回归：快捷入口必须位于每个 select 组最前面，包括纯嵌套组
  ['🔰国外流量', '🚀 节点选择'].forEach(name => {
    const g = nestedCfg['proxy-groups'].find(x => x.name === name);
    assert.deepStrictEqual(g.proxies.slice(0, 2), ['♻️ 自动选择', '♻️ 故障转移']);
  });

  // 回归：纯 DIRECT 别名组不得插入自动选择/故障转移入口
  const directCfg = {
    proxies: [{ name: 'hk1' }],
    'proxy-groups': [
      { name: '直连', type: 'select', proxies: ['DIRECT'] },
      { name: '直接连接', type: 'select', proxies: ['DIRECT'] },
      { name: '节点选择', type: 'select', proxies: ['hk1', 'DIRECT'] }
    ]
  };
  cm.injectAutoSelectGroups(directCfg, options, [{ url: 'x', hasAutoSelect: false, types: [] }]);
  ['直连', '直接连接'].forEach(name => {
    const g = directCfg['proxy-groups'].find(x => x.name === name);
    assert.deepStrictEqual(g.proxies, ['DIRECT'], `${name} 不应被插入自动组入口`);
  });
  const nodeGroup = directCfg['proxy-groups'].find(x => x.name === '节点选择');
  assert.deepStrictEqual(nodeGroup.proxies.slice(0, 2), ['♻️ 自动选择', '♻️ 故障转移']);

  // 回归：注入后不得存在任何组引用环
  const byName = new Map(nestedCfg['proxy-groups'].map(g => [g.name, g]));
  const visiting = new Set();
  const visited = new Set();
  function dfs(name) {
    if (visiting.has(name)) throw new Error('检测到一个组引用环: ' + name);
    if (visited.has(name)) return;
    visiting.add(name);
    const g = byName.get(name);
    if (g && Array.isArray(g.proxies)) {
      g.proxies.forEach(p => { if (byName.has(p)) dfs(p); });
    }
    visiting.delete(name);
    visited.add(name);
  }
  nestedCfg['proxy-groups'].forEach(g => dfs(g.name));

  // 回归：有 WireGuard 时，WG 组在最前，自动组紧跟其后
  const wgCfg = cm.appendMultipleWireGuardProfiles(
    nestedCfg,
    [{
      wgProxy: { name: '🏠 Home - WG', type: 'wireguard' },
      groupName: '🏠 Home',
      includeDirect: true
    }],
    []
  );
  assert.deepStrictEqual(
    wgCfg['proxy-groups'].map(g => g.name).slice(0, 3),
    ['🏠 Home', '♻️ 自动选择', '♻️ 故障转移'],
    'WireGuard 组应在自动组之前'
  );

  const migrated = migrateConfig({});
  assert.strictEqual(migrated.autoSelect.enabled, true);
  assert.strictEqual(migrated.autoSelect.interval, 300);

  const validation = validateConfig({
    configUrls: [],
    prependRules: [],
    wgProfiles: [{ wgGroupName: 'Home', wgMtu: 1340, wgDns: ['8.8.8.8'] }],
    autoSelect: normalizeAutoSelectConfig({})
  });
  assert.strictEqual(validation.valid, true, JSON.stringify(validation.errors));

  const badValidation = validateConfig({
    configUrls: [],
    prependRules: [],
    wgProfiles: [{ wgGroupName: 'Home', wgMtu: 1340, wgDns: ['8.8.8.8'] }],
    autoSelect: { testUrl: 'not-a-url' }
  });
  assert.strictEqual(badValidation.valid, false);

  console.log('All auto-select checks passed');
}

runChecks();
