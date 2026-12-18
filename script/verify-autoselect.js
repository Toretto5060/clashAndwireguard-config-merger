const assert = require('assert');
const cm = require('../config-merger');
const { migrateConfig, validateConfig, normalizeAutoSelectConfig, parseFallbackYaml } = require('../config-manager');

function baseConfig() {
  return {
    proxies: [{ name: 'n1' }, { name: 'n2' }],
    'proxy-groups': [{ name: '节点选择', type: 'select', proxies: ['n1', 'n2', 'DIRECT'] }],
    rules: ['MATCH,节点选择']
  };
}

function runChecks() {
  const options = cm.normalizeAutoSelectOptions({}); // 默认含总开关

  const autoInjected = cm.injectAutoSelectGroups(
    baseConfig(),
    options,
    [{ url: 'x', hasAutoSelect: false, types: [] }]
  );
  assert.strictEqual(autoInjected.injected, true);
  assert.ok(autoInjected.groups.includes('♻️ 择优选择'));
  assert.ok(!autoInjected.groups.includes('♻️ 故障转移'), 'fallback 默认关闭');
  assert.ok(autoInjected.groups.includes('🚀 手动选择'), '默认应注入总开关');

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
  assert.deepStrictEqual(
    fallbackOnly.groups.filter(n => n !== '🚀 手动选择'),
    ['♻️ 故障转移']
  );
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

  // 默认：总开关成员 = url-test + 直连 + 订阅真实节点（fallback 默认关）
  const cfg = baseConfig();
  cm.injectAutoSelectGroups(cfg, options, [{ url: 'x', hasAutoSelect: false, types: [] }]);
  const selectGroup = cfg['proxy-groups'].find(g => g.name === '节点选择');
  assert.deepStrictEqual(selectGroup.proxies.slice(0, 1), ['🚀 手动选择']);
  assert.ok(!selectGroup.proxies.includes('♻️ 择优选择'), '总开关模式下业务组不应直接含 url-test');
  const master = cfg['proxy-groups'].find(g => g.name === '🚀 手动选择');
  assert.strictEqual(master.type, 'select');
  assert.deepStrictEqual(master.proxies, ['♻️ 择优选择', '🚀 直连', 'n1', 'n2']);
  assert.strictEqual(cfg['proxy-groups'].filter(g => g.type === 'url-test').length, 1);
  assert.strictEqual(cfg['proxy-groups'].filter(g => g.type === 'fallback').length, 0);

  // 显式开启 fallback 时，总开关成员 = url-test + fallback + 直连 + 订阅节点
  const withFallbackCfg = baseConfig();
  cm.injectAutoSelectGroups(
    withFallbackCfg,
    cm.normalizeAutoSelectOptions({ addFallback: true }),
    [{ url: 'x', hasAutoSelect: false, types: [] }]
  );
  const masterWithFallback = withFallbackCfg['proxy-groups'].find(g => g.name === '🚀 手动选择');
  assert.deepStrictEqual(masterWithFallback.proxies, ['♻️ 择优选择', '♻️ 故障转移', '🚀 直连', 'n1', 'n2']);

  // 关闭总开关时退回旧行为：业务组直接插 url-test（fallback 默认关，只插一个）
  const noMasterCfg = baseConfig();
  cm.injectAutoSelectGroups(
    noMasterCfg,
    cm.normalizeAutoSelectOptions({ addMasterSwitch: false }),
    [{ url: 'x', hasAutoSelect: false, types: [] }]
  );
  const noMasterSelect = noMasterCfg['proxy-groups'].find(g => g.name === '节点选择');
  assert.deepStrictEqual(noMasterSelect.proxies.slice(0, 1), ['♻️ 择优选择']);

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
    ['🚀 手动选择', '♻️ 择优选择', '🔰国外流量'],
    '总开关必须在 url-test 之前，且都在订阅组前面'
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
    assert.deepStrictEqual(g.proxies.slice(0, 1), ['🚀 手动选择']);
  });

  // 回归：纯 DIRECT 别名组不得被插入入口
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
    assert.deepStrictEqual(g.proxies, ['DIRECT'], `${name} 不应被插入入口`);
  });
  const nodeGroup = directCfg['proxy-groups'].find(x => x.name === '节点选择');
  assert.deepStrictEqual(nodeGroup.proxies.slice(0, 1), ['🚀 手动选择']);

  // 回归：注入后不得存在任何组引用环（只对不含总开关的自动组做严格检查——
  // 总开关是 select 引用 url-test/fallback/直连/订阅节点，订阅节点不是组名，属于设计上的单向引用，不是环）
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
    ['🏠 Home', '🚀 手动选择', '♻️ 择优选择'],
    'WireGuard 组应在自动组之前'
  );

  const migrated = migrateConfig({});
  assert.strictEqual(migrated.autoSelect.enabled, true);
  assert.strictEqual(migrated.autoSelect.interval, 300);
  assert.strictEqual(migrated.autoSelect.addMasterSwitch, true);
  assert.strictEqual(migrated.autoSelect.addFallback, false);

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

  // 回归：用户自定义 fallback YAML —— 解析、校验、合并进配置
  const sampleYaml = `
proxies:
  - name: 备用-香港
    type: ss
    server: backup.example.com
    port: 443
    cipher: aes-256-gcm
    password: xxx
proxy-providers:
  backup:
    type: http
    url: https://example.com/sub
    path: ./proxy_providers/backup.yaml
    interval: 3600
proxy-groups:
  - name: ♻️ 故障转移
    type: fallback
    url: https://www.gstatic.com/generate_204
    interval: 300
    tolerance: 150
    proxies:
      - 备用-香港
    use:
      - backup
`;
  const parsed = parseFallbackYaml(sampleYaml);
  assert.strictEqual(parsed.ok, true, JSON.stringify(parsed.errors));
  assert.strictEqual(parsed.proxies.length, 1);
  assert.ok(parsed.providers.backup);
  assert.strictEqual(parsed.groups[0].type, 'fallback');

  const customCfg = baseConfig();
  const customOptions = cm.normalizeAutoSelectOptions({
    addFallback: true,
    fallbackYaml: sampleYaml
  });
  const customResult = cm.injectAutoSelectGroups(
    customCfg,
    customOptions,
    [{ url: 'x', hasAutoSelect: false, types: [] }]
  );
  assert.strictEqual(customResult.injected, true);
  assert.ok(customResult.groups.includes('♻️ 故障转移'));
  assert.ok(customResult.groups.includes('♻️ 择优选择'), '自定义 fallback 不影响 url-test 注入');
  // 自定义节点与 provider 必须合并进配置
  assert.ok(customCfg.proxies.some(p => p.name === '备用-香港'));
  assert.ok(customCfg['proxy-providers'] && customCfg['proxy-providers'].backup);
  // fallback 组原样注入（含 use 与健康参数），且总开关引用它
  const customFallbackGroup = customCfg['proxy-groups'].find(g => g.name === '♻️ 故障转移');
  assert.deepStrictEqual(customFallbackGroup.use, ['backup']);
  assert.strictEqual(customFallbackGroup.interval, 300);
  const customMaster = customCfg['proxy-groups'].find(g => g.name === '🚀 手动选择');
  assert.ok(customMaster.proxies.includes('♻️ 故障转移'));
  assert.ok(customMaster.proxies.includes('n1') && customMaster.proxies.includes('n2'),
    '自定义 fallback 场景下总开关仍应包含订阅节点');

  // 回归：直连别名组常显、带小火箭、放最后；总开关引用同名
  const directAliasCfg = { 'proxy-groups': [{ name: '节点选择', type: 'select', proxies: ['hk1'] }] };
  cm.ensureDirectAliasGroup(directAliasCfg);
  const dg = directAliasCfg['proxy-groups'];
  assert.strictEqual(dg[dg.length - 1].name, '🚀 直连', '直连别名组必须在最后');
  assert.deepStrictEqual(dg[dg.length - 1].proxies, ['DIRECT']);
  const masterForDirect = directAliasCfg['proxy-groups'].find(g => g && g.name === '🚀 手动选择');
  // 无自动注入时总开关不存在；总开关引用已在上面 master.proxies 断言覆盖

  // 非法 YAML 应在保存校验阶段被拒绝
  const invalidValidation = validateConfig({
    configUrls: [],
    prependRules: [],
    wgProfiles: [{ wgGroupName: 'Home', wgMtu: 1340, wgDns: ['8.8.8.8'] }],
    autoSelect: { fallbackYaml: 'proxies: [unclosed' }
  });
  assert.strictEqual(invalidValidation.valid, false);
  assert.ok(invalidValidation.errors.some(e => e.includes('fallbackYaml')));

  // 空 fallbackYaml 时仍走旧的自动生成逻辑
  const autoFallbackCfg = baseConfig();
  const autoFallbackResult = cm.injectAutoSelectGroups(
    autoFallbackCfg,
    cm.normalizeAutoSelectOptions({ addFallback: true }),
    [{ url: 'x', hasAutoSelect: false, types: [] }]
  );
  assert.ok(autoFallbackResult.groups.includes('♻️ 故障转移'));
  assert.strictEqual(autoFallbackCfg['proxy-providers'], undefined);

  console.log('All auto-select checks passed');
}

runChecks();
