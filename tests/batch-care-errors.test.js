const test = require('node:test');
const assert = require('node:assert/strict');
const { loadScript, loadPage, fakeWx } = require('./helpers/runtime');
const format = require('../utils/format');

const tasks = [0, 1].map(index => ({ key: 'p' + index + '_water', plantId: 'p' + index, type: 'water' }));
const safeMessage = '云端未能保存养护记录，请稍后重试；持续失败请联系维护者。';

test('batch client preserves successful rows and explains item, legacy and malformed failures', async () => {
  const { completeTasks } = loadScript('services/batch-care.js', {}).module.exports;
  const saved = { key: tasks[0].key, status: 'saved' };
  const failed = { key: tasks[1].key, status: 'failed', errorCode: 'BATCH_WRITE_FAILED', message: safeMessage };
  const cases = [
    { response: { results: [saved, failed] }, failed: 1, unknown: 0, message: safeMessage },
    { response: { results: [saved, failed], message: '云端处理超时，请稍后重试。' }, failed: 1, unknown: 0, message: '云端处理超时，请稍后重试。' },
    { response: { results: [saved, { key: tasks[1].key, status: 'failed' }] }, failed: 1, unknown: 0, message: /更新批量养护功能/ },
    { response: { results: [saved, null] }, failed: 0, unknown: 1, message: /结果暂未确认/ },
    { response: { results: [saved, null, { key: tasks[1].key, status: 'invalid' }] }, failed: 0, unknown: 1, message: /结果暂未确认/ }
  ];
  for (const scenario of cases) {
    const result = await completeTasks(tasks, async () => scenario.response, { requestId: 'retry', date: '2026-12-07' });
    assert.equal(result.saved, 1);
    assert.equal(result.failed, scenario.failed);
    assert.equal(result.unknown, scenario.unknown);
    assert.equal(result.results.length, 2);
    assert.equal(result.results[0].status, 'saved');
    if (typeof scenario.message === 'string') assert.equal(result.message, scenario.message);
    else assert.match(result.message, scenario.message);
    if (scenario.response.results.includes(failed)) assert.equal(result.results[1].errorCode, 'BATCH_WRITE_FAILED');
  }
  const transport = await completeTasks(tasks, async () => { throw new Error('网络异常，请重试'); });
  assert.equal(transport.failed, 0);
  assert.equal(transport.unknown, tasks.length);
  assert.match(transport.message, /结果暂未确认/);
});

test('cloud batch errors use fixed categories without exposing private exception contents', async () => {
  const secrets = 'openid=private-openid photoURL=https://private-photo.example/image token=private-token';
  const cases = [
    ['document with _id private-plant does not exist', 'BATCH_RECORD_READ_FAILED', '云端批量养护功能需要更新，请联系维护者处理后重试。'],
    ['DATABASE_TRANSACTION_CONFLICT', 'BATCH_TRANSACTION_CONFLICT', '记录正在被同时修改，请稍后重试。'],
    ['request timed out', 'BATCH_TIMEOUT', '云端处理超时，请稍后重试。'],
    ['read ECONNRESET', 'BATCH_WRITE_FAILED', safeMessage]
  ];
  for (const [reason, errorCode, message] of cases) {
    let calls = 0;
    const logs = [];
    const db = { runTransaction: async () => {
      if (++calls === 1) return 'saved';
      throw Object.assign(new Error(reason + ' ' + secrets), { errCode: -1, errMsg: reason + ' ' + secrets });
    } };
    const main = loadScript('cloudfunctions/batchCare/index.js', { './runtime': {
      openContext: async () => ({ db, openid: 'private-openid' }), ensure: async () => {},
      fail: message => ({ ok: false, message }), ok: data => ({ ok: true, ...data }),
      text: (value, max) => String(value || '').trim().slice(0, max), day: value => value || ''
    } }, { console: { error: (...args) => logs.push(args) } }).exports.main;
    const result = await main({ requestId: 'retry', date: '2026-12-07', tasks: tasks.map(task => ({ ...task, type: '浇水' })) });
    assert.equal(result.ok, true);
    assert.equal(result.saved, 1);
    assert.equal(result.failed, 1);
    assert.equal(result.results[1].errorCode, errorCode);
    assert.equal(result.results[1].message, message);
    assert.equal(result.message, message);
    assert.equal(logs.length, 1);
    assert.doesNotMatch(JSON.stringify({ result, logs }), /private-openid|private-photo|private-token|private-plant/);
  }
});

function pageFixture() {
  const today = format.today();
  const bundle = { plants: tasks.map(task => ({ id: task.plantId, name: task.plantId, status: '健康', records: [],
    customWaterInterval: 1, purchaseDate: format.addDays(today, -1), reminderAdvanceDays: 0, manualTasks: [] })), envs: [], tags: [] };
  const api = { loadBundle: async () => bundle };
  const wx = fakeWx();
  const modals = [];
  let pending;
  wx.showModal = options => {
    modals.push(options);
    const result = options.success({ confirm: true });
    if (result && typeof result.then === 'function') pending = result;
  };
  wx.showActionSheet = options => options.success({ tapIndex: 0 });
  const page = loadPage('pages/reminders/reminders.js', { '../../services/account': {
    isAuthorized: () => true, getSession: () => ({ openid: 'owner' }), requireLogin: () => true, isGuest: () => false
  }, '../../services/data': api,
    '../../services/notifications': { suspend: () => () => {} } }, wx);
  return { page, api, modals, waitForCare: () => pending };
}

test('reminder and care failure dialogs explain the cause and retain selections and retry IDs', async () => {
  for (const saved of [0, 1]) {
    const f = pageFixture();
    await f.page.load();
    const selected = f.page._allTasks.filter(task => task.type === 'water');
    assert.equal(selected.length, tasks.length);
    const requests = [];
    f.api.completeCareTasks = async (input, options) => {
      requests.push(options);
      return { saved, skipped: 0, failed: input.length - saved, message: safeMessage,
        results: input.map((task, index) => ({ key: task.key, status: index < saved ? 'saved' : 'failed' })) };
    };
    await f.page.runBatchTasks(selected);
    assert.equal(f.modals[0].title, saved ? '部分事项未完成' : '批量完成失败');
    assert.match(f.modals[0].content, /原因：/);
    assert.ok(f.modals[0].content.includes(safeMessage));
    assert.equal(f.page.data.selectedTaskCount, selected.length - saved);
    assert.equal(f.page.data.batchSelecting, true);
    assert.deepEqual(Object.keys(f.page._selectedTaskKeys).sort(), Array.from(selected.slice(saved), task => task.key).sort());
    await f.page.runBatchTasks(selected);
    assert.ok(requests[0].requestId);
    assert.equal(requests[0].requestId, requests[1].requestId);
    assert.equal(requests[0].date, requests[1].date);
  }

  const f = pageFixture();
  await f.page.load();
  f.page.selectAllCare();
  const requests = [];
  f.api.batchCare = async (ids, type, options) => {
    requests.push(options);
    return { saved: 0, skipped: 0, failed: ids.length, message: safeMessage,
      results: ids.map(id => ({ key: id + '_' + type, status: 'failed' })) };
  };
  f.page.batchCare();
  await f.waitForCare();
  assert.equal(f.modals[1].title, '批量养护失败');
  assert.match(f.modals[1].content, /原因：/);
  assert.ok(f.modals[1].content.includes(safeMessage));
  assert.equal(f.page.data.selectedCareCount, tasks.length);
  f.page.batchCare();
  await f.waitForCare();
  assert.ok(requests[0].requestId);
  assert.equal(requests[0].requestId, requests[1].requestId);
  assert.equal(requests[0].date, requests[1].date);
});
