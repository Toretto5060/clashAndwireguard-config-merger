const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 用临时文件隔离，避免污染真实订阅源缓存
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'n1-src-store-'));
process.env.SOURCE_SUB_STORE_FILE = path.join(tmp, 'store.json');

// 先 mock axios，让 fetchConfig 不发真实请求
const axios = require('axios');
const realGet = axios.get;
let mockMode = 'ok';
axios.get = async (url) => {
  if (mockMode === 'fail') throw new Error('mock network failure');
  const yaml = 'proxies:\n  - name: hk1\n    type: ss\n    server: x\n    port: 443\n    cipher: aes-256-gcm\n    password: p\n';
  if (mockMode === 'empty') return { data: 'proxies: []\n', headers: {} };
  return { data: yaml, headers: { 'subscription-userinfo': 'upload=1; download=2; total=10; expire=1893456000' } };
};

const store = require('../source-subscription-store');
const { normalizeConfigUrlItem, validateConfig } = require('../config-manager');
const { mergeConfigs, injectAutoSelectGroups, normalizeAutoSelectOptions, buildDirectFallback } = require('../config-merger');

function run() {
  assert.strictEqual(normalizeConfigUrlItem('https://x').updateInterval, 'daily');
  assert.strictEqual(normalizeConfigUrlItem({ url: 'https://x', enabled: true, updateInterval: 'weekly' }).updateInterval, 'weekly');
  assert.strictEqual(normalizeConfigUrlItem({ url: 'https://x', enabled: true, updateInterval: 'bad' }).updateInterval, 'daily');
  const valid = validateConfig({
    configUrls: [{ url: 'https://x', enabled: true, updateInterval: '3days' }],
    prependRules: [],
    wgProfiles: [{ wgGroupName: 'Home', wgMtu: 1340, wgDns: ['8.8.8.8'] }]
  });
  assert.strictEqual(valid.valid, true, JSON.stringify(valid.errors));
  const invalid = validateConfig({
    configUrls: [{ url: 'https://x', enabled: true, updateInterval: 'bad' }],
    prependRules: [],
    wgProfiles: [{ wgGroupName: 'Home', wgMtu: 1340, wgDns: ['8.8.8.8'] }]
  });
  assert.strictEqual(invalid.valid, false);

  assert.strictEqual(store.getSnapshot('https://a').hasData, false, '未刷新时无数据');
  assert.strictEqual(store.isDue('https://a', 'daily'), true, '从未定时调度过应到期');

  return store.refreshOne('https://a', { scheduledAt: Date.now() }).then(snap => {
    assert.strictEqual(snap.ok, true);
    assert.strictEqual(snap.proxyCount, 1);
    assert.strictEqual(snap.hasData, true);
    assert.ok(snap.updatedAt > 0);
    assert.strictEqual(store.isDue('https://a', 'daily'), false, '今天已定时调度，daily 未到期');
    assert.strictEqual(store.isDue('https://a', 'weekly'), false);
    const oldUpdatedAt = snap.updatedAt;

    // 失败后保留旧数据与旧时间（兜底），状态变失败
    mockMode = 'fail';
    return store.refreshOne('https://a').then(failed => {
      assert.strictEqual(failed.ok, false);
      assert.strictEqual(failed.hasData, true, '失败应保留上次成功数据');
      assert.strictEqual(failed.updatedAt, oldUpdatedAt, '失败不更新时间');
      assert.ok(failed.error.includes('失败'));

      // 空内容也算失败
      mockMode = 'empty';
      return store.refreshOne('https://a').then(empty => {
        assert.strictEqual(empty.ok, false);
        assert.ok(empty.error.includes('空'), empty.error);
        assert.strictEqual(empty.hasData, true, '空内容也应保留旧数据');

        // 从缓存合并：模拟 /config 的路径（订阅源通常自带 select 组）
        const s = store.getSnapshot('https://a');
        const cached = JSON.parse(JSON.stringify(s.config));
        cached['proxy-groups'] = [{ name: '节点选择', type: 'select', proxies: ['hk1', 'DIRECT'] }];
        const cfg = mergeConfigs([cached]);
        const infos = [{ url: s.url, hasAutoSelect: false, types: [] }];
        injectAutoSelectGroups(cfg, normalizeAutoSelectOptions({}), infos);
        assert.strictEqual(cfg.proxies.length, 1);
        const master = cfg['proxy-groups'].find(g => g.name === '🚀 手动选择');
        assert.ok(master, '应注入总开关');
        assert.deepStrictEqual(master.proxies, ['♻️ 择优选择', '🚀 直连', 'hk1']);
        assert.strictEqual(buildDirectFallback().config.rules[0], 'MATCH,故障直连');

        // 无数据源时 getSnapshot 无数据（兜底走 stale / 故障直连）
        const none = store.getSnapshot('https://never');
        assert.strictEqual(none.hasData, false);

        // 持久化验证：清掉 require 缓存重新加载模块，模拟 Docker 重启后从文件读回
        mockMode = 'ok';
        return store.refreshOne('https://persist', { scheduledAt: Date.now() }).then(() => {
            const before = store.getStatus('https://persist');
            assert.strictEqual(before.ok, true);
            assert.ok(before.updatedAt > 0);
            assert.ok(fs.existsSync(process.env.SOURCE_SUB_STORE_FILE), '状态文件应落盘');

            delete require.cache[require.resolve('../source-subscription-store')];
            const reloaded = require('../source-subscription-store');
            const after = reloaded.getStatus('https://persist');
            assert.strictEqual(after.ok, true, '重启后成功状态应保留');
            assert.strictEqual(after.updatedAt, before.updatedAt, '重启后更新时间应一致');
            assert.ok(after.hasData, '重启后数据应保留');

            // 错过补偿：把调度基准改成 8 天前，重启后 daily/3days/weekly 都应判到期
            const raw = JSON.parse(fs.readFileSync(process.env.SOURCE_SUB_STORE_FILE, 'utf-8'));
            raw.entries[reloaded.urlKey('https://persist')].lastScheduledAt = Date.now() - 8 * 24 * 60 * 60 * 1000;
            fs.writeFileSync(process.env.SOURCE_SUB_STORE_FILE, JSON.stringify(raw, null, 2), 'utf-8');
            delete require.cache[require.resolve('../source-subscription-store')];
            const reloaded2 = require('../source-subscription-store');
            assert.strictEqual(reloaded2.isDue('https://persist', 'daily'), true, '8 天未调度 daily 应到期');
            assert.strictEqual(reloaded2.isDue('https://persist', '3days'), true, '8 天未调度 3days 应到期');
            assert.strictEqual(reloaded2.isDue('https://persist', 'weekly'), true, '8 天未调度 weekly 应到期');
        });
      });
    });
  });
}

// 失败重试机制：首次失败算重试 1，每 5 分钟一次共 3 次（请求 1 次 + 重试 3 次），成功清零，3 次后停止等下个更新间隔
async function verifyRetry() {
  const st = require('../source-subscription-store');
  const url = 'https://retry-source';
  mockMode = 'fail';

  // 首次失败：retryCount=1，nextRetryAt 约 5 分钟后
  let s = await st.refreshOne(url);
  assert.strictEqual(s.ok, false);
  assert.strictEqual(s.retryCount, 1, '首次失败 retryCount 应为 1');
  assert.ok(s.nextRetryAt && s.nextRetryAt > Date.now(), '首次失败应安排 5 分钟后重试');
  assert.strictEqual(st.isRetryDue(url), false, '未到时间不应重试');

  // 模拟时间流逝：把 nextRetryAt 改成过去，依次执行 3 次重试
  // 首次失败算重试 1，总共「请求 1 次 + 重试 3 次」= 4 次拉取；retryCount 到 3 停止
  for (let attempt = 1; attempt <= 3; attempt++) {
    const raw = JSON.parse(fs.readFileSync(process.env.SOURCE_SUB_STORE_FILE, 'utf-8'));
    raw.entries[st.urlKey(url)].nextRetryAt = Date.now() - 1;
    fs.writeFileSync(process.env.SOURCE_SUB_STORE_FILE, JSON.stringify(raw, null, 2), 'utf-8');
    assert.strictEqual(st.isRetryDue(url), true, `第 ${attempt} 次重试应到期`);
    s = await st.refreshOne(url, { isRetry: true });
    if (attempt < 3) {
      assert.strictEqual(s.retryCount, attempt + 1, `retryCount 应为 ${attempt + 1}`);
      assert.ok(s.nextRetryAt, `第 ${attempt} 次重试失败后仍应安排下次重试`);
    } else {
      // 第 3 次重试执行失败：retryCount 已是 3，不再安排
      assert.strictEqual(s.retryCount, 3, '3 次重试后 retryCount 应为 3');
      assert.strictEqual(s.nextRetryAt, null, '第 3 次重试失败后应停止（nextRetryAt=null）');
      assert.strictEqual(st.isRetryDue(url), false, '停止后不应再重试');
    }
  }

  // 新周期（非重试）失败应清零计数重新开始
  s = await st.refreshOne(url);
  assert.strictEqual(s.retryCount, 1, '新一轮触发失败应从 1 重新计数');

  // 成功后清零
  mockMode = 'ok';
  s = await st.refreshOne(url);
  assert.strictEqual(s.ok, true);
  assert.strictEqual(s.retryCount, 0, '成功后重试计数清零');
  assert.strictEqual(s.nextRetryAt, null, '成功后无下次重试');

  console.log('All source-store checks passed');
}

// 到点按间隔必拉 + 手动更新不拦截定时节奏
async function verifyScheduled() {
  const url = 'https://scheduled';
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  mockMode = 'ok';

  // 从未调度过：首次 5 点必拉
  assert.strictEqual(store.isDue(url, 'weekly', now), true, '从未调度过应到期');
  await store.refreshOne(url, { scheduledAt: now });
  assert.strictEqual(store.isDue(url, 'daily', now + 1 * day), true, 'daily 次日到期');
  assert.strictEqual(store.isDue(url, '3days', now + 2 * day), false, '3days 第 2 天未到期');
  assert.strictEqual(store.isDue(url, '3days', now + 3 * day), true, '3days 第 3 天到期');
  assert.strictEqual(store.isDue(url, 'weekly', now + 6 * day), false, 'weekly 第 6 天未到期');
  assert.strictEqual(store.isDue(url, 'weekly', now + 7 * day), true, 'weekly 第 7 天到期');

  // 手动更新（不带 scheduledAt）刷新 updatedAt，但不推进调度基准，不会拦截次日 5 点
  await store.refreshOne(url);
  assert.strictEqual(store.isDue(url, 'daily', now + 1 * day), true, '手动更新后 daily 次日仍应到期必拉');

  // refreshDueSources 按间隔筛选，到期才拉并推进 lastScheduledAt
  let calls = 0;
  const origGet = axios.get;
  axios.get = async (...args) => { calls++; return origGet(...args); };
  try {
    const r1 = await store.refreshDueSources([{ url, enabled: true, updateInterval: 'daily' }]);
    assert.strictEqual(calls, 0, '当日已调度，refreshDueSources 不应重复拉');
    assert.strictEqual(r1.length, 0);
    // 模拟次日 5 点：把 lastScheduledAt 回拨一天
    const raw = JSON.parse(fs.readFileSync(process.env.SOURCE_SUB_STORE_FILE, 'utf-8'));
    raw.entries[store.urlKey(url)].lastScheduledAt = now - day;
    fs.writeFileSync(process.env.SOURCE_SUB_STORE_FILE, JSON.stringify(raw, null, 2), 'utf-8');
    const r2 = await store.refreshDueSources([{ url, enabled: true, updateInterval: 'daily' }]);
    assert.strictEqual(calls, 1, '次日到期应必拉 1 次');
    assert.strictEqual(r2.length, 1, 'refreshDueSources 应返回 1 个结果');
    assert.strictEqual(r2[0].ok, true);
  } finally {
    axios.get = origGet;
  }
  console.log('All scheduled checks passed');
}

run()
  .then(verifyRetry)
  .then(verifyScheduled)
  .catch(err => { console.error(err); process.exitCode = 1; })
  .finally(() => {
    axios.get = realGet;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
