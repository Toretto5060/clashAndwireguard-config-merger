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
