const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPage, fakeWx } = require('./helpers/runtime');
const format = require('../utils/format');

const ORIGINAL_DATE = '2026-12-07';
const settle = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function originalBatch(kind = 'tasks') {
  const statuses = ['saved', 'skipped', 'failed', 'unknown', 'unknown', 'pending'];
  const tasks = statuses.map((status, index) => ({
    key: 'original-plant-' + index + '_water',
    plantId: 'original-plant-' + index,
    type: 'water'
  }));
  return {
    kind, requestId: 'original-request', date: ORIGINAL_DATE,
    total: tasks.length, saved: 1, skipped: 1, failed: 1, unknown: 2, pending: 1,
    tasks,
    results: tasks.map((task, index) => ({ key: task.key, status: statuses[index] }))
  };
}

function currentBundle(count = 1) {
  const today = format.today();
  return {
    plants: Array.from({ length: count }, (_, index) => ({
      id: 'original-plant-' + index,
      name: 'Current plant ' + index,
      status: '健康', records: [], photos: [], tags: [], manualTasks: [],
      customWaterInterval: 1, purchaseDate: format.addDays(today, -1), reminderAdvanceDays: 0
    })),
    envs: [], tags: []
  };
}

function completed(batch) {
  return Object.assign({}, batch, {
    saved: batch.total, skipped: 0, failed: 0, unknown: 0, pending: 0,
    results: batch.tasks.map(task => ({ key: task.key, status: 'saved' }))
  });
}

function fixture(options = {}) {
  const state = {
    owner: 'alice', authorized: true, confirm: true,
    bundle: currentBundle(options.currentCount === undefined ? 1 : options.currentCount)
  };
  const journals = new Map([['alice', structuredClone(options.batch || originalBatch())]]);
  const calls = { gets: [], reads: [], invalidations: 0, inspect: [], resume: [], starts: [], dataOrder: [], renders: [] };
  const releases = [];
  const modals = [];
  const modalPromises = [];
  const wx = fakeWx();
  wx.stopPullDownRefresh = () => {};
  wx.showActionSheet = input => input.success({ tapIndex: 0 });
  wx.showModal = input => {
    modals.push(input);
    if (typeof input.success !== 'function') return;
    const result = input.success({ confirm: state.confirm, cancel: !state.confirm });
    if (result && typeof result.then === 'function') modalPromises.push(result);
  };
  const currentJournal = () => state.authorized && state.owner ? journals.get(state.owner) || null : null;
  const api = {
    getPendingCareBatch() {
      calls.gets.push(state.owner);
      const batch = currentJournal();
      return batch ? structuredClone(batch) : null;
    },
    async loadBundle(input) {
      calls.reads.push(input);
      calls.dataOrder.push({ kind: 'load', force: !!(input && input.force) });
      return options.loadBundle ? options.loadBundle(input, state) : structuredClone(state.bundle);
    },
    invalidateBundle() {
      calls.invalidations += 1;
      calls.dataOrder.push({ kind: 'invalidate' });
    },
    async inspectPendingCareBatch(input) {
      const batch = currentJournal();
      calls.inspect.push({ options: input, batch: batch && structuredClone(batch), owner: state.owner });
      return options.inspect ? options.inspect(input, batch) : structuredClone(batch);
    },
    async resumeCareBatch(input) {
      const owner = state.owner;
      const batch = currentJournal();
      calls.resume.push({ options: input, batch: batch && structuredClone(batch), owner });
      const result = options.resume ? await options.resume(input, batch) : completed(batch);
      if (result && !result.failed && !result.unknown && !result.pending) journals.delete(owner);
      else if (result) journals.set(owner, structuredClone(result));
      return result;
    },
    async completeCareTasks(tasks, input) {
      calls.starts.push({ kind: 'tasks', tasks, options: input });
      throw new Error('A new batch must not replace retained progress');
    },
    async batchCare(ids, type, input) {
      calls.starts.push({ kind: 'care', ids, type, options: input });
      throw new Error('A new batch must not replace retained progress');
    }
  };
  const account = {
    isAuthorized: () => state.authorized,
    requireLogin: () => state.authorized,
    isGuest: () => !state.authorized,
    getSession: () => state.owner ? { openid: state.owner, authorized: state.authorized } : null,
    promptLogin() {}
  };
  const notifications = {
    suspend() {
      const release = { count: 0 };
      releases.push(release);
      return () => { release.count += 1; };
    },
    signal() {}
  };
  const page = loadPage('pages/reminders/reminders.js', {
    '../../services/account': account,
    '../../services/data': api,
    '../../services/notifications': notifications
  }, wx);
  const setData = page.setData;
  page.setData = partial => { calls.renders.push(Object.keys(partial)); setData(partial); };
  return {
    page, api, account, wx, state, journals, calls, releases, modals,
    setUser(owner, authorized = !!owner) { state.owner = owner; state.authorized = authorized; },
    async enter() {
      if (page.onLoad) await page.onLoad({});
      await page.onShow();
      await settle();
    },
    async beginResume() {
      const offset = modalPromises.length;
      const returned = page.resumePendingBatch();
      await settle();
      const callbacks = modalPromises.slice(offset);
      return {
        async done() {
          await returned;
          await Promise.all(callbacks);
          await settle();
        }
      };
    }
  };
}

test('entering the page restores retained counts without inspecting or submitting them', async () => {
  const f = fixture();
  await f.enter();
  assert.ok(f.calls.gets.length > 0);
  assert.ok(f.calls.reads.length > 0);
  assert.equal(f.calls.inspect.length, 0);
  assert.equal(f.calls.resume.length, 0);
  assert.equal(f.calls.starts.length, 0);
  const pending = f.page.data.pendingBatch;
  assert.ok(pending);
  for (const [key, value] of Object.entries({ total: 6, saved: 1, skipped: 1, failed: 1, unknown: 2, pending: 1, confirmed: 2, remaining: 4 })) {
    assert.equal(pending[key], value, key);
  }
});

test('retained progress shown in page data does not copy task names, photos or raw results', async () => {
  const batch = originalBatch();
  batch.privateName = 'Private retained plant';
  batch.privatePhoto = 'cloud://private-retained-photo';
  batch.tasks.forEach(task => Object.assign(task, { plantName: batch.privateName, photo: batch.privatePhoto }));
  batch.results.forEach(result => Object.assign(result, { message: 'private-result-message', photo: batch.privatePhoto }));
  const f = fixture({ batch });
  await f.enter();
  assert.equal(f.page.data.pendingBatch.tasks, undefined);
  assert.equal(f.page.data.pendingBatch.results, undefined);
  assert.doesNotMatch(JSON.stringify(f.page.data.pendingBatch), /Private retained plant|private-retained-photo|private-result-message|original-plant/);
});

test('checking retained progress explicitly invokes only the read-only inspection API', async () => {
  const f = fixture();
  await f.enter();
  const retained = structuredClone(f.journals.get('alice'));
  await f.page.checkPendingBatch();
  assert.equal(f.calls.inspect.length, 1);
  assert.equal(f.calls.resume.length, 0);
  assert.equal(f.calls.starts.length, 0);
  assert.deepEqual(f.calls.inspect[0].batch, retained);
  assert.equal(typeof f.calls.inspect[0].options.shouldContinue, 'function');
  assert.ok(f.page.data.pendingBatch);
});

for (const kind of ['tasks', 'care']) {
  test('continuing a ' + kind + ' batch keeps its original date and request after the current list shrinks', async () => {
    const f = fixture({ batch: originalBatch(kind), currentCount: 1 });
    await f.enter();
    const visible = f.page._allTasks.filter(task => task.type === 'water');
    assert.equal(visible.length, 1);
    const action = await f.beginResume();
    await action.done();
    assert.equal(f.calls.resume.length, 1);
    assert.equal(f.calls.inspect.length, 0);
    assert.equal(f.calls.starts.length, 0);
    const original = f.calls.resume[0].batch;
    assert.equal(original.kind, kind);
    assert.equal(original.requestId, 'original-request');
    assert.equal(original.date, ORIGINAL_DATE);
    assert.equal(original.tasks.length, 6);
    assert.ok(f.modals.some(modal => modal.showCancel !== false && String(modal.content).includes(ORIGINAL_DATE)));
    assert.equal(f.page.data.pendingBatch, null);
    assert.equal(f.releases.length, 1);
    assert.equal(f.releases[0].count, 1);
  });
}

test('cancelling the original-date confirmation does not inspect or continue the retained batch', async () => {
  const f = fixture();
  await f.enter();
  f.state.confirm = false;
  const action = await f.beginResume();
  await action.done();
  assert.equal(f.calls.resume.length, 0);
  assert.equal(f.calls.inspect.length, 0);
  assert.equal(f.releases.length, 0);
  assert.ok(f.page.data.pendingBatch);
});

for (const change of ['account', 'request', 'date', 'kind']) {
  test('a confirmation cannot resume a batch after its ' + change + ' changes', async () => {
    const f = fixture();
    await f.enter();
    f.wx.showModal = input => f.modals.push(input);
    f.page.resumePendingBatch();
    const confirmation = f.modals.at(-1);
    assert.ok(confirmation.content.includes(ORIGINAL_DATE));
    if (change === 'account') {
      f.setUser('bob');
      await f.page.onShow();
    } else {
      const replacement = originalBatch();
      if (change === 'request') replacement.requestId = 'replacement-request';
      if (change === 'date') replacement.date = '2026-12-08';
      if (change === 'kind') replacement.kind = 'care';
      f.journals.set('alice', replacement);
    }
    await confirmation.success({ confirm: true });
    await settle();
    assert.equal(f.calls.resume.length, 0);
    assert.equal(f.calls.inspect.length, 0);
    assert.equal(f.calls.starts.length, 0);
    assert.equal(f.releases.length, 0);
  });
}

test('retained progress blocks both reminder and free-care attempts to start a replacement batch', async () => {
  const f = fixture();
  await f.enter();
  await f.page.runBatchTasks(f.page._allTasks.filter(task => task.type === 'water'));
  f.page.selectAllCare();
  f.page.batchCare();
  await settle();
  assert.equal(f.calls.starts.length, 0);
  assert.equal(f.calls.resume.length, 0);
  assert.equal(f.calls.inspect.length, 0);
  assert.equal(f.journals.get('alice').requestId, 'original-request');
  assert.ok(f.page.data.pendingBatch);
});

test('a terminal journal stays visible and blocks replacement writes until it is reconciled', async () => {
  const f = fixture({ batch: completed(originalBatch()) });
  await f.enter();
  assert.ok(f.page.data.pendingBatch);
  assert.equal(f.page.data.pendingBatch.confirmed, 6);
  assert.equal(f.page.data.pendingBatch.remaining, 0);
  await f.page.runBatchTasks(f.page._allTasks.filter(task => task.type === 'water'));
  f.page.selectAllCare();
  f.page.batchCare();
  const action = await f.beginResume();
  await action.done();
  assert.equal(f.calls.starts.length, 0);
  assert.equal(f.calls.resume.length, 0);
});

test('checking a terminal journal clears retained progress and reloads confirmed cloud records', async () => {
  const terminal = completed(originalBatch());
  let f;
  f = fixture({ batch: terminal, inspect: async () => {
    f.journals.delete('alice');
    f.state.bundle.plants[0].records = [{ id: 'confirmed-record', type: '浇水', date: ORIGINAL_DATE }];
    return terminal;
  } });
  await f.enter();
  f.calls.dataOrder.length = 0;
  await f.page.checkPendingBatch();
  assert.equal(f.calls.inspect.length, 1);
  assert.equal(f.calls.starts.length, 0);
  assert.equal(f.calls.resume.length, 0);
  assert.equal(f.page.data.pendingBatch, null);
  assert.ok(f.page.data.careRecords.some(record => record.id === 'confirmed-record'));
  assert.equal(f.calls.dataOrder[0].kind, 'invalidate');
  assert.ok(f.calls.dataOrder.some(entry => entry.kind === 'load' && entry.force));
  assert.equal(f.releases[0].count, 1);
});

test('an unreadable retained journal reports its own error and fails closed without blocking ordinary reads', async () => {
  const f = fixture();
  f.api.getPendingCareBatch = () => { throw new Error('Local progress storage is unavailable'); };
  await assert.doesNotReject(() => f.enter());
  assert.ok(f.page.data.batchRecoveryError);
  assert.equal(f.page.data.loadError, '');
  assert.ok(f.calls.reads.length > 0);
  await assert.doesNotReject(() => f.page.runBatchTasks(f.page._allTasks.filter(task => task.type === 'water')));
  f.page.selectAllCare();
  assert.doesNotThrow(() => f.page.batchCare());
  await assert.doesNotReject(() => f.page.checkPendingBatch());
  const action = await f.beginResume();
  await assert.doesNotReject(() => action.done());
  assert.equal(f.calls.inspect.length, 0);
  assert.equal(f.calls.resume.length, 0);
  assert.equal(f.calls.starts.length, 0);
});

test('retrying local journal reads restores retained counts without inspecting or resubmitting', async () => {
  const f = fixture();
  const getPending = f.api.getPendingCareBatch;
  let blocked = true;
  f.api.getPendingCareBatch = () => {
    if (blocked) throw new Error('Local progress storage is unavailable');
    return getPending();
  };
  await f.enter();
  assert.ok(f.page.data.batchRecoveryError);
  blocked = false;
  await f.page.retryPendingBatch();
  assert.equal(f.page.data.batchRecoveryError, '');
  assert.ok(f.page.data.pendingBatch);
  assert.equal(f.page.data.pendingBatch.total, 6);
  assert.equal(f.calls.inspect.length, 0);
  assert.equal(f.calls.resume.length, 0);
  assert.equal(f.calls.starts.length, 0);
});

for (const outcome of ['resolve', 'reject']) {
  test('a journal read failure during a batch ' + outcome + ' never escapes catch or cleanup', async () => {
    const pending = deferred();
    const f = fixture({ resume: () => pending.promise });
    await f.enter();
    const action = await f.beginResume();
    assert.equal(f.calls.resume.length, 1);
    f.api.getPendingCareBatch = () => { throw new Error('Local progress storage is unavailable'); };
    if (outcome === 'resolve') pending.resolve(completed(originalBatch()));
    else pending.reject(new Error('The request result is not confirmed'));
    await assert.doesNotReject(() => action.done());
    assert.ok(f.page.data.batchRecoveryError);
    assert.equal(f.page.data.busy, false);
    assert.equal(f.releases[0].count, 1);
    await f.page.runBatchTasks(f.page._allTasks.filter(task => task.type === 'water'));
    assert.equal(f.calls.starts.length, 0);
  });
}

test('checking a stale displayed journal refreshes the bundle when the journal has already disappeared', async () => {
  const f = fixture();
  await f.enter();
  assert.ok(f.page.data.pendingBatch);
  f.journals.delete('alice');
  f.state.bundle = currentBundle(0);
  f.calls.dataOrder.length = 0;
  await f.page.checkPendingBatch();
  assert.equal(f.calls.inspect.length, 0);
  assert.equal(f.calls.resume.length, 0);
  assert.equal(f.calls.starts.length, 0);
  assert.equal(f.page.data.pendingBatch, null);
  assert.equal(f.page.data.carePlants.length, 0);
  assert.equal(f.page.data.flatTasks.length, 0);
  assert.equal(f.calls.dataOrder[0].kind, 'invalidate');
  assert.ok(f.calls.dataOrder.some(entry => entry.kind === 'load' && entry.force));
});

test('unknown and pending outcomes retain progress rather than claiming completion or total failure', async () => {
  const result = Object.assign(originalBatch(), { saved: 2, skipped: 1, failed: 0, unknown: 2, pending: 1 });
  const statuses = ['saved', 'saved', 'skipped', 'unknown', 'unknown', 'pending'];
  result.results = result.tasks.map((task, index) => ({ key: task.key, status: statuses[index] }));
  const f = fixture({ resume: async () => result });
  await f.enter();
  const action = await f.beginResume();
  await action.done();
  assert.equal(f.page.data.pendingBatch.unknown, 2);
  assert.equal(f.page.data.pendingBatch.pending, 1);
  assert.equal(f.page.data.pendingBatch.confirmed, 3);
  const resultModal = f.modals.at(-1);
  assert.match(resultModal.title, /进度|保留|待确认/);
  assert.doesNotMatch(resultModal.title, /失败|已完成|全部完成|养护完成/);
  assert.equal(f.releases[0].count, 1);
});

test('a forced page reload invalidates the shared cache before asking for a fresh bundle', async () => {
  const f = fixture();
  await f.enter();
  f.calls.dataOrder.length = 0;
  await f.page.load({ force: true });
  assert.deepEqual(f.calls.dataOrder, [{ kind: 'invalidate' }, { kind: 'load', force: true }]);
});

for (const lifecycle of ['onHide', 'onUnload']) {
  test(lifecycle + ' stops continuation and ignores late resume progress, results and list writes', async () => {
    const pending = deferred();
    const f = fixture({ resume: () => pending.promise });
    await f.enter();
    const action = await f.beginResume();
    assert.equal(f.calls.resume.length, 1);
    const input = f.calls.resume[0].options;
    assert.equal(input.shouldContinue(), true);
    f.page[lifecycle]();
    assert.equal(input.shouldContinue(), false);
    const rendered = f.calls.renders.length;
    const reads = f.calls.reads.length;
    const modals = f.modals.length;
    input.onProgress({ processed: 6, total: 6, saved: 6, skipped: 0, failed: 0, unknown: 0, pending: 0, phase: 'saving' });
    pending.resolve(completed(originalBatch()));
    await action.done();
    assert.equal(f.calls.renders.length, rendered);
    assert.equal(f.calls.reads.length, reads);
    assert.equal(f.modals.length, modals);
    assert.equal(f.releases.length, 1);
    assert.equal(f.releases[0].count, 1);
    if (lifecycle === 'onHide') f.page.onUnload();
    assert.equal(f.releases[0].count, 1);
  });
}

test('returning to the same page does not reactivate callbacks from a previously hidden run', async () => {
  const pending = deferred();
  const f = fixture({ resume: () => pending.promise });
  await f.enter();
  const action = await f.beginResume();
  const input = f.calls.resume[0].options;
  f.page.onHide();
  await f.page.onShow();
  await settle();
  assert.ok(f.page.data.pendingBatch);
  assert.equal(input.shouldContinue(), false);
  const rendered = f.calls.renders.length;
  const reads = f.calls.reads.length;
  const modals = f.modals.length;
  input.onProgress({ processed: 6, total: 6, saved: 6, skipped: 0, failed: 0, unknown: 0, pending: 0, phase: 'saving' });
  pending.resolve(completed(originalBatch()));
  await action.done();
  assert.equal(f.calls.renders.length, rendered);
  assert.equal(f.calls.reads.length, reads);
  assert.equal(f.modals.length, modals);
  assert.equal(f.releases[0].count, 1);
});

test('leaving while a result dialog is open releases notifications once and skips the late reload', async () => {
  const f = fixture();
  await f.enter();
  const showModal = f.wx.showModal;
  f.wx.showModal = input => {
    if (input.title === '继续原批次') showModal(input);
    else f.modals.push(input);
  };
  const action = await f.beginResume();
  assert.equal(f.calls.resume.length, 1);
  assert.equal(f.page.data.busy, true);
  const reads = f.calls.reads.length;
  f.page.onHide();
  await action.done();
  assert.equal(f.calls.reads.length, reads);
  assert.equal(f.releases[0].count, 1);
  f.page.onUnload();
  assert.equal(f.releases[0].count, 1);
});

for (const change of ['switch', 'logout']) {
  test('an account ' + change + ' isolates retained progress and rejects late continuation callbacks', async () => {
    const pending = deferred();
    const f = fixture({ resume: () => pending.promise });
    await f.enter();
    const action = await f.beginResume();
    const input = f.calls.resume[0].options;
    f.setUser(change === 'switch' ? 'bob' : 'alice', change === 'switch');
    assert.equal(input.shouldContinue(), false);
    await f.page.onShow();
    await settle();
    assert.equal(f.page.data.pendingBatch, null);
    const rendered = f.calls.renders.length;
    const reads = f.calls.reads.length;
    const modals = f.modals.length;
    input.onProgress({ processed: 6, total: 6, saved: 6, skipped: 0, failed: 0, unknown: 0, pending: 0, phase: 'checking' });
    pending.resolve(completed(originalBatch()));
    await action.done();
    assert.equal(f.calls.renders.length, rendered);
    assert.equal(f.calls.reads.length, reads);
    assert.equal(f.modals.length, modals);
    assert.equal(f.releases[0].count, 1);
  });
}

test('a signed-out page does not read a private bundle or resume another session journal', async () => {
  const f = fixture();
  f.setUser('alice', false);
  await f.enter();
  assert.equal(f.calls.reads.length, 0);
  assert.equal(f.calls.inspect.length, 0);
  assert.equal(f.calls.resume.length, 0);
  assert.equal(f.page.data.pendingBatch, null);
});

test('late read-only inspection callbacks cannot update a page after it is hidden', async () => {
  const pending = deferred();
  const f = fixture({ inspect: () => pending.promise });
  await f.enter();
  const operation = f.page.checkPendingBatch();
  await settle();
  assert.equal(f.calls.inspect.length, 1);
  const input = f.calls.inspect[0].options;
  f.page.onHide();
  assert.equal(input.shouldContinue(), false);
  const rendered = f.calls.renders.length;
  const reads = f.calls.reads.length;
  input.onProgress({ processed: 6, total: 6, saved: 5, skipped: 1, failed: 0, unknown: 0, pending: 0, phase: 'checking' });
  pending.resolve(completed(originalBatch()));
  await operation;
  await settle();
  assert.equal(f.calls.renders.length, rendered);
  assert.equal(f.calls.reads.length, reads);
  assert.equal(f.calls.resume.length, 0);
  assert.equal(f.calls.starts.length, 0);
  assert.equal(f.releases[0].count, 1);
});

test('an account change during a bundle read rejects the old result before the next onShow', async () => {
  const pending = deferred();
  let reads = 0;
  const f = fixture({ loadBundle: async () => {
    reads += 1;
    if (reads === 1) return currentBundle(0);
    if (reads === 2) return pending.promise;
    const bundle = currentBundle(1);
    bundle.plants[0].id = 'bob-current-plant';
    return bundle;
  } });
  await f.enter();
  const oldRead = f.page.load();
  await settle();
  f.setUser('bob');
  const stale = currentBundle(1);
  stale.plants[0].id = 'alice-late-private-plant';
  pending.resolve(stale);
  await oldRead;
  assert.equal(f.page.data.carePlants.some(plant => plant.id === 'alice-late-private-plant'), false);
  assert.equal(f.page.data.flatTasks.some(task => task.plantId === 'alice-late-private-plant'), false);
  await f.page.onShow();
  await settle();
  assert.ok(f.page.data.carePlants.some(plant => plant.id === 'bob-current-plant'));
  assert.equal(f.page.data.pendingBatch, null);
});

for (const failure of ['missing authorization', 'missing session', 'unreadable session']) {
  test('an account with ' + failure + ' cannot read or write batch progress', async () => {
    const f = fixture();
    if (failure === 'missing authorization') delete f.account.isAuthorized;
    else if (failure === 'missing session') delete f.account.getSession;
    else f.account.getSession = () => { throw new Error('private-session-storage-error'); };
    await f.enter();
    await f.page.load();
    await f.page.runBatchTasks(originalBatch().tasks);
    f.page.batchCare();
    await f.page.checkPendingBatch();
    f.page.resumePendingBatch();
    assert.equal(f.calls.gets.length, 0);
    assert.equal(f.calls.reads.length, 0);
    assert.equal(f.calls.starts.length, 0);
    assert.equal(f.calls.inspect.length, 0);
    assert.equal(f.calls.resume.length, 0);
    assert.equal(f.page.data.pendingBatch, null);
  });
}

test('live progress uses confirmed rows rather than processed-but-unknown rows', async () => {
  const pending = deferred();
  const f = fixture({ resume: () => pending.promise });
  await f.enter();
  const operation = await f.beginResume();
  const input = f.calls.resume[0].options;
  input.onProgress({ processed: 20, total: 20, saved: 0, skipped: 0, failed: 0, unknown: 20, pending: 0, phase: 'saving' });
  assert.equal(f.page.data.batchProgressPercent, 0);
  assert.match(f.page.data.batchProgress, /已确认 0 \/ 20/);
  input.onProgress({ processed: 20, total: 20, saved: 6, skipped: 2, failed: 0, unknown: 12, pending: 0, phase: 'checking' });
  assert.equal(f.page.data.batchProgressPercent, 40);
  assert.match(f.page.data.batchProgress, /已确认 8 \/ 20/);
  pending.resolve(completed(originalBatch()));
  await operation.done();
});
