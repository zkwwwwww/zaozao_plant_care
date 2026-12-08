const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../services/batch-care');
const { loadScript, fakeWx } = require('./helpers/runtime');

const REQUEST_ID = 'recovery-test-request';
const ORIGINAL_DATE = '2026-12-07';
const TEST_ENV = 'offline-batch-recovery';
const JOURNAL_PREFIX = 'batchCarePendingV1:';

function taskList(count) {
  return Array.from({ length: count }, (_, index) => ({
    key: 'plant-' + index + '_water', plantId: 'plant-' + index, type: 'water'
  }));
}

function rows(tasks, status) {
  return tasks.map(task => ({ key: task.key, status }));
}

function malformedJournalEntries() {
  const task = taskList(1)[0];
  const base = { kind: 'tasks', requestId: REQUEST_ID, date: ORIGINAL_DATE, tasks: [task], results: rows([task], 'unknown') };
  const withTask = changed => Object.assign({}, base, { tasks: [changed], results: rows([changed], 'unknown') });
  return [
    Object.assign({}, base, { requestId: ' padded-request' }),
    Object.assign({}, base, { requestId: 'trailing-request ' }),
    Object.assign({}, base, { requestId: 'control\nrequest' }),
    Object.assign({}, base, { requestId: 'control\0request' }),
    Object.assign({}, base, { requestId: 'x'.repeat(65) }),
    Object.assign({}, base, { requestId: 123 }),
    Object.assign({}, base, { date: new Date('2026-12-07T00:00:00.000Z') }),
    Object.assign({}, base, { date: 20261207 }),
    Object.assign({}, base, { date: { value: ORIGINAL_DATE } }),
    Object.assign({}, base, { date: '2026-02-30' }),
    withTask(Object.assign({}, task, { plantId: ' plant-0' })),
    withTask(Object.assign({}, task, { plantId: 'plant-0\n' })),
    withTask(Object.assign({}, task, { plantId: 123 })),
    withTask(Object.assign({}, task, { key: ' padded-key' })),
    withTask(Object.assign({}, task, { key: 'control\u007fkey' })),
    withTask(Object.assign({}, task, { key: 123 })),
    withTask(Object.assign({}, task, { type: 'manual', taskId: ' padded-task' })),
    withTask(Object.assign({}, task, { type: 'manual', taskId: 'control\0task' })),
    withTask(Object.assign({}, task, { type: 'manual', taskId: 123 }))
  ];
}

function assertSummary(result, expected) {
  for (const [name, value] of Object.entries(expected)) assert.equal(result[name], value, name);
  assert.equal(result.saved + result.skipped + result.failed + result.unknown + result.pending, result.total);
  assert.equal(result.results.length, result.total);
  assert.equal(new Set(result.results.map(row => row.key)).size, result.total);
  assert.equal(result.requestId, REQUEST_ID);
  assert.equal(result.date, ORIGINAL_DATE);
}

function protocolReader(committed, events, options = {}) {
  return async (name, payload) => {
    assert.equal(name, 'batchCare');
    events.push({ kind: 'read', payload: structuredClone(payload) });
    if (payload.action === 'capabilities') {
      assert.deepEqual(payload, { action: 'capabilities' });
      return { ok: true, batchCareProtocol: options.protocol === undefined ? 2 : options.protocol };
    }
    assert.equal(payload.action, 'status');
    assert.equal(payload.requestId, REQUEST_ID);
    assert.equal(payload.date, ORIGINAL_DATE);
    assert.equal(Object.hasOwn(payload, 'tasks'), false);
    assert.equal(Object.hasOwn(payload, 'plantIds'), false);
    assert.ok(payload.statusTasks.length <= 20);
    if (options.statusError) throw options.statusError;
    return {
      ok: true, batchCareProtocol: 2,
      results: payload.statusTasks.map(task => ({ key: task.key, status: committed.has(task.key) ? 'saved' : 'pending' }))
    };
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function dataFixture(options = {}) {
  const wx = options.wx || fakeWx();
  const backend = options.backend || { records: new Map(), events: [], writeCount: 0, protocol: 2 };
  const account = loadScript('services/account.js', {}, { wx }).module.exports;
  const journal = loadScript('services/batch-care-journal.js', { './batch-care': core }, { wx }).module.exports;
  const fixture = { wx, backend, account, journal };
  fixture.setUser = (owner, stamp = Date.now()) => {
    if (!owner) { account.signOut(); return; }
    wx.setStorageSync('accountSignedOut', false);
    wx.setStorageSync('accountSession', {
      openid: owner, authorized: true, nickName: 'Synthetic owner', avatarUrl: '',
      loggedInAt: stamp, expiresAt: stamp + 7 * 24 * 60 * 60 * 1000
    });
  };
  if (!wx.getStorageSync('accountSession') && !account.isSignedOut()) fixture.setUser('owner-A');
  fixture.recordKey = (owner, payload, task) => JSON.stringify([
    owner, payload.requestId, payload.date, task.plantId, task.type, task.taskId || ''
  ]);
  wx.cloud = {
    database() { throw new Error('batch inspection must not scan or reuse the bundle cache'); },
    callFunction(request) {
      const owner = (account.getSession() || {}).openid;
      const payload = structuredClone(request.data);
      assert.equal(request.name, 'batchCare');
      backend.events.push({ owner, payload });
      const reply = () => {
        if (payload.action === 'capabilities') {
          assert.deepEqual(payload, { action: 'capabilities' });
          return backend.protocol === 2 ? { ok: true, batchCareProtocol: 2 } : { ok: false, message: 'Legacy cloud function.' };
        }
        if (payload.action === 'status') {
          assert.equal(Object.hasOwn(payload, 'tasks'), false);
          assert.equal(Object.hasOwn(payload, 'plantIds'), false);
          if (backend.statusError) throw new Error('status connection lost');
          assert.equal(backend.protocol, 2, 'the test backend must expose the status protocol');
          return {
            ok: true, batchCareProtocol: 2,
            results: payload.statusTasks.map(task => ({
              key: task.key, status: backend.records.has(fixture.recordKey(owner, payload, task)) ? 'saved' : 'pending'
            }))
          };
        }
        assert.equal(payload.action, undefined);
        backend.writeCount += 1;
        const loseReply = backend.loseFirstWrite && !backend.lossConsumed;
        const committed = loseReply ? payload.tasks.slice(0, backend.partialCommit || 7) : payload.tasks;
        committed.forEach(task => backend.records.set(fixture.recordKey(owner, payload, task), structuredClone(task)));
        if (loseReply) {
          backend.lossConsumed = true;
          throw new Error('write reply lost');
        }
        return { ok: true, results: rows(payload.tasks, 'saved') };
      };
      Promise.resolve().then(() => options.handleCall ? options.handleCall({ owner, payload, reply }, fixture) : reply())
        .then(result => request.success({ result }), error => request.fail({ errMsg: error.message || String(error) }));
    }
  };
  fixture.api = loadScript('services/data.js', {
    './account': account,
    './batch-care': core,
    './batch-care-journal': journal,
    './notifications': { signal() {}, observeBundle() {} },
    '../config/env': { envId: TEST_ENV, subscribeTemplateId: '' }
  }, {
    wx, getApp: () => ({ globalData: { sessionReady: options.sessionReady || Promise.resolve() } })
  }).module.exports;
  fixture.seed = (tasks, results, kind = 'tasks', requestId = REQUEST_ID) => journal.write(TEST_ENV, 'owner-A', {
    kind, requestId, date: ORIGINAL_DATE, tasks, results
  });
  return fixture;
}

test('recovery batches 74 tasks into sequential groups of 20 with durable write-ahead state', async () => {
  assert.equal(core.CHUNK_SIZE, 20);
  const tasks = taskList(74);
  const states = [];
  const chunks = [];
  const progress = [];
  let active = 0;
  let maxActive = 0;
  const result = await core.completeTasks(tasks, async (name, payload) => {
    assert.equal(name, 'batchCare');
    assert.equal(payload.requestId, REQUEST_ID);
    assert.equal(payload.date, ORIGINAL_DATE);
    assert.ok(payload.tasks.every(task => task.type === '浇水'));
    const persisted = states.at(-1);
    assert.ok(persisted, 'state must be persisted before a cloud write');
    assert.equal(persisted.requestId, REQUEST_ID);
    assert.equal(persisted.date, ORIGINAL_DATE);
    for (const task of payload.tasks) {
      assert.equal(persisted.results.find(row => row.key === task.key).status, 'unknown');
    }
    active += 1;
    maxActive = Math.max(maxActive, active);
    chunks.push(structuredClone(payload));
    await Promise.resolve();
    active -= 1;
    return { ok: true, results: rows(payload.tasks, 'saved') };
  }, {
    requestId: REQUEST_ID, date: ORIGINAL_DATE,
    onState: snapshot => states.push(structuredClone(snapshot)),
    onProgress: value => progress.push(structuredClone(value))
  });
  assert.deepEqual(chunks.map(chunk => chunk.tasks.length), [20, 20, 20, 14]);
  assert.equal(maxActive, 1);
  assert.deepEqual(progress.map(value => value.processed), [20, 40, 60, 74]);
  assert.ok(progress.every(value => value.total === 74));
  assertSummary(result, { saved: 74, skipped: 0, failed: 0, unknown: 0, pending: 0, total: 74 });
});

test('a lost reply preserves committed rows, leaves unconfirmed rows unknown and stops later batches', async () => {
  const tasks = taskList(74);
  const committed = new Set();
  const events = [];
  const states = [];
  const result = await core.completeTasks(tasks, async (name, payload) => {
    assert.equal(name, 'batchCare');
    events.push({ kind: 'write', payload: structuredClone(payload) });
    payload.tasks.slice(0, 7).forEach(task => committed.add(task.key));
    throw new Error('reply lost after partial commit');
  }, {
    requestId: REQUEST_ID, date: ORIGINAL_DATE,
    read: protocolReader(committed, events),
    onState: snapshot => states.push(structuredClone(snapshot))
  });
  assert.equal(events.filter(event => event.kind === 'write').length, 1);
  assert.ok(events.some(event => event.kind === 'read' && event.payload.action === 'status'));
  assertSummary(result, { saved: 7, skipped: 0, failed: 0, unknown: 13, pending: 54, total: 74 });
  assert.ok(result.results.slice(7, 20).every(row => row.status === 'unknown'));
  assert.ok(result.results.slice(20).every(row => row.status === 'pending'));
  assert.equal(states.at(-1).results.filter(row => row.status === 'saved').length, 7);
});

test('explicit recovery reads late commits before resending and reuses the original request and date', async () => {
  const tasks = taskList(74);
  const committed = new Set(tasks.slice(0, 20).map(task => task.key));
  const initial = tasks.map((task, index) => ({
    key: task.key, status: index < 7 ? 'saved' : index < 20 ? 'unknown' : 'pending'
  }));
  const events = [];
  const result = await core.completeTasks(tasks, async (name, payload) => {
    assert.equal(name, 'batchCare');
    assert.equal(payload.requestId, REQUEST_ID);
    assert.equal(payload.date, ORIGINAL_DATE);
    events.push({ kind: 'write', payload: structuredClone(payload) });
    for (const task of payload.tasks) {
      assert.equal(committed.has(task.key), false, 'a confirmed or late-committed task must not be resubmitted');
      committed.add(task.key);
    }
    return { ok: true, results: rows(payload.tasks, 'saved') };
  }, {
    requestId: REQUEST_ID, date: ORIGINAL_DATE, results: initial,
    read: protocolReader(committed, events)
  });
  const writes = events.filter(event => event.kind === 'write');
  assert.deepEqual(writes.map(event => event.payload.tasks.length), [20, 20, 14]);
  assert.equal(events[0].kind, 'read');
  assert.ok(events.findIndex(event => event.kind === 'read' && event.payload.action === 'status')
    < events.findIndex(event => event.kind === 'write'));
  assert.equal(committed.size, 74);
  assertSummary(result, { saved: 74, skipped: 0, failed: 0, unknown: 0, pending: 0, total: 74 });
});

test('read-only recovery never sends task-bearing status calls to a legacy cloud function', async () => {
  const tasks = taskList(20);
  for (const response of [{ ok: true }, { ok: true, batchCareProtocol: 1 }, { ok: false, message: 'Legacy function needs tasks.' }]) {
    const calls = [];
    const result = await core.inspectTasks(tasks, async (name, payload) => {
      assert.equal(name, 'batchCare');
      calls.push(structuredClone(payload));
      assert.deepEqual(payload, { action: 'capabilities' });
      assert.equal(Object.hasOwn(payload, 'tasks'), false);
      return response;
    }, { requestId: REQUEST_ID, date: ORIGINAL_DATE, results: rows(tasks, 'unknown') });
    assert.equal(calls.length, 1);
    assertSummary(result, { saved: 0, skipped: 0, failed: 0, unknown: 20, pending: 0, total: 20 });
  }
});

test('a cloud rollback after the capability probe cannot turn status inspection into a legacy write', async () => {
  const tasks = taskList(3);
  const reads = [];
  let legacyWrites = 0;
  let runnerWrites = 0;
  const result = await core.completeTasks(tasks, async () => {
    runnerWrites += 1;
    return { ok: true, results: rows(tasks, 'saved') };
  }, {
    requestId: REQUEST_ID, date: ORIGINAL_DATE, results: rows(tasks, 'unknown'),
    read: async (name, payload) => {
      assert.equal(name, 'batchCare');
      reads.push(structuredClone(payload));
      if (payload.action === 'capabilities') return { ok: true, batchCareProtocol: 2 };
      assert.equal(payload.action, 'status');
      assert.equal(Object.hasOwn(payload, 'tasks'), false);
      assert.equal(Object.hasOwn(payload, 'plantIds'), false);
      assert.equal(payload.statusTasks.length, 3);
      // The old function ignores action and treats only tasks or plantIds as mutations.
      const oldTasks = Array.isArray(payload.tasks) ? payload.tasks : Array.isArray(payload.plantIds) ? payload.plantIds : [];
      legacyWrites += oldTasks.length;
      return oldTasks.length ? { ok: true, results: rows(oldTasks, 'saved') } : { ok: false, message: 'No care tasks selected.' };
    }
  });
  assert.equal(reads.length, 2);
  assert.equal(legacyWrites, 0);
  assert.equal(runnerWrites, 0);
  assertSummary(result, { saved: 0, skipped: 0, failed: 0, unknown: 3, pending: 0, total: 3 });
});

test('explicit recovery never blindly resends unknown writes when protocol or status verification fails', async () => {
  const tasks = taskList(1);
  for (const options of [{ protocol: 1 }, { statusError: new Error('status offline') }]) {
    const events = [];
    let writes = 0;
    const result = await core.completeTasks(tasks, async () => {
      writes += 1;
      return { ok: true, results: rows(tasks, 'saved') };
    }, {
      requestId: REQUEST_ID, date: ORIGINAL_DATE, results: rows(tasks, 'unknown'),
      read: protocolReader(new Set(), events, options)
    });
    assert.equal(writes, 0);
    assertSummary(result, { saved: 0, skipped: 0, failed: 0, unknown: 1, pending: 0, total: 1 });
    assert.deepEqual(events[0].payload, { action: 'capabilities' });
    if (options.protocol === 1) assert.equal(events.length, 1);
  }
});

test('a stale checked marker cannot bypass fresh capability or status verification', async () => {
  const tasks = taskList(1);
  for (const options of [{ protocol: 1 }, { statusError: new Error('fresh status failed') }]) {
    let writes = 0;
    const result = await core.completeTasks(tasks, async () => {
      writes += 1;
      return { ok: true, results: rows(tasks, 'saved') };
    }, {
      requestId: REQUEST_ID, date: ORIGINAL_DATE,
      results: [{ key: tasks[0].key, status: 'unknown', checked: true }],
      read: protocolReader(new Set(), [], options)
    });
    assert.equal(writes, 0);
    assertSummary(result, { saved: 0, skipped: 0, failed: 0, unknown: 1, pending: 0, total: 1 });
  }
});

test('fully confirmed status inspection clears the uncertainty warning', async () => {
  const tasks = taskList(2);
  const result = await core.inspectTasks(tasks, protocolReader(new Set(tasks.map(task => task.key)), []), {
    requestId: REQUEST_ID, date: ORIGINAL_DATE, results: rows(tasks, 'unknown')
  });
  assertSummary(result, { saved: 2, skipped: 0, failed: 0, unknown: 0, pending: 0, total: 2 });
  assert.equal(result.message, '');
});

test('an absent record during status inspection is not proof that an unknown write never committed', async () => {
  const tasks = taskList(3);
  const initial = [
    { key: tasks[0].key, status: 'unknown' },
    { key: tasks[1].key, status: 'pending' },
    { key: tasks[2].key, status: 'saved' }
  ];
  let foreground = true;
  const read = protocolReader(new Set(), []);
  const result = await core.completeTasks(tasks, async () => assert.fail('paused inspection must not write'), {
    requestId: REQUEST_ID, date: ORIGINAL_DATE, results: initial,
    shouldContinue: () => foreground,
    read: async (name, payload) => {
      const response = await read(name, payload);
      if (payload.action === 'status') foreground = false;
      return response;
    }
  });
  assertSummary(result, { saved: 1, skipped: 0, failed: 0, unknown: 1, pending: 1, total: 3 });
  assert.equal(result.results.find(row => row.key === tasks[0].key).status, 'unknown');
  assert.equal(result.results.find(row => row.key === tasks[1].key).status, 'pending');
  assert.equal(result.results.find(row => row.key === tasks[2].key).status, 'saved');
});

test('status transport failure keeps unknown and previously confirmed states without writing', async () => {
  const tasks = taskList(4);
  let foreground = true;
  const read = protocolReader(new Set(), [], { statusError: new Error('offline') });
  const result = await core.completeTasks(tasks, async () => assert.fail('paused inspection must not write'), {
    requestId: REQUEST_ID, date: ORIGINAL_DATE,
    shouldContinue: () => foreground,
    read: async (name, payload) => {
      try { return await read(name, payload); }
      finally { if (payload.action === 'status') foreground = false; }
    },
    results: [
      { key: tasks[0].key, status: 'saved' }, { key: tasks[1].key, status: 'skipped' },
      { key: tasks[2].key, status: 'unknown' }, { key: tasks[3].key, status: 'pending' }
    ]
  });
  assertSummary(result, { saved: 1, skipped: 1, failed: 0, unknown: 1, pending: 1, total: 4 });
});

test('write-ahead persistence failure prevents the first cloud write', async () => {
  let writes = 0;
  await assert.rejects(core.completeTasks(taskList(1), async () => {
    writes += 1;
    return { ok: true, results: [] };
  }, {
    requestId: REQUEST_ID, date: ORIGINAL_DATE,
    onState() { throw new Error('storage quota exceeded'); }
  }), /storage quota exceeded/);
  assert.equal(writes, 0);
});

test('foreground changes stop new batches at the next boundary while preserving confirmed progress', async () => {
  let allowed = true;
  let writes = 0;
  const result = await core.completeTasks(taskList(74), async (name, payload) => {
    assert.equal(name, 'batchCare');
    writes += 1;
    return { ok: true, results: rows(payload.tasks, 'saved') };
  }, {
    requestId: REQUEST_ID, date: ORIGINAL_DATE,
    shouldContinue: () => allowed,
    onProgress() { allowed = false; }
  });
  assert.equal(writes, 1);
  assertSummary(result, { saved: 20, skipped: 0, failed: 0, unknown: 0, pending: 54, total: 74 });
});

test('account changes reject further processing without losing the last persisted progress', async () => {
  let allowed = true;
  let writes = 0;
  const states = [];
  await assert.rejects(core.completeTasks(taskList(74), async (name, payload) => {
    assert.equal(name, 'batchCare');
    writes += 1;
    return { ok: true, results: rows(payload.tasks, 'saved') };
  }, {
    requestId: REQUEST_ID, date: ORIGINAL_DATE,
    canContinue: () => allowed,
    onState: state => states.push(structuredClone(state)),
    onProgress() { allowed = false; }
  }), error => error.code === 'BATCH_ACCOUNT_CHANGED');
  assert.equal(writes, 1);
  assertSummary(states.at(-1), { saved: 20, skipped: 0, failed: 0, unknown: 0, pending: 54, total: 74 });
});

test('the data layer survives restart, inspects without writes and explicitly resumes the same batch', async () => {
  const f = dataFixture();
  f.backend.loseFirstWrite = true;
  f.backend.partialCommit = 7;
  const tasks = taskList(74).map(task => Object.assign({}, task, {
    plantName: 'Do not persist this plant name', label: 'Do not persist this private task title',
    photo: 'cloud://do-not-persist-photo', content: 'Do not persist this private note'
  }));
  const first = await f.api.completeCareTasks(tasks, { requestId: REQUEST_ID, date: ORIGINAL_DATE });
  assertSummary(first, { saved: 7, skipped: 0, failed: 0, unknown: 13, pending: 54, total: 74 });
  assert.equal(f.backend.writeCount, 1);
  const stored = f.journal.read(TEST_ENV, 'owner-A');
  const text = JSON.stringify(stored);
  for (const value of ['Do not persist', 'cloud://do-not-persist-photo']) assert.equal(text.includes(value), false);
  assert.ok(stored.tasks.every(task => Object.keys(task).sort().join(',') === 'key,plantId,taskId,type'));
  assert.ok(stored.results.every(row => Object.keys(row).sort().join(',') === 'key,status'));

  const restarted = dataFixture({ wx: f.wx, backend: f.backend });
  const eventCount = f.backend.events.length;
  const pending = restarted.api.getPendingCareBatch();
  assertSummary(pending, { saved: 7, skipped: 0, failed: 0, unknown: 13, pending: 54, total: 74 });
  assert.equal(f.backend.events.length, eventCount, 'reading local recovery state must not automatically call the cloud');
  const inspected = await restarted.api.inspectPendingCareBatch();
  assertSummary(inspected, { saved: 7, skipped: 0, failed: 0, unknown: 13, pending: 54, total: 74 });
  assert.equal(f.backend.writeCount, 1, 'inspection must not resubmit unknown or pending tasks');

  const completed = await restarted.api.resumeCareBatch();
  assertSummary(completed, { saved: 74, skipped: 0, failed: 0, unknown: 0, pending: 0, total: 74 });
  assert.equal(f.backend.records.size, 74);
  const writes = f.backend.events.filter(event => !event.payload.action);
  assert.deepEqual(writes.map(event => event.payload.tasks.length), [20, 20, 20, 20, 7]);
  assert.ok(writes.every(event => event.payload.requestId === REQUEST_ID && event.payload.date === ORIGINAL_DATE));
  assert.equal(restarted.api.getPendingCareBatch(), null);
});

test('stored pending batches stay private during logout, account changes and expired authorization', async () => {
  const f = dataFixture();
  const tasks = taskList(3);
  f.seed(tasks, rows(tasks, 'pending'));
  assert.equal(f.backend.events.length, 0);
  f.account.signOut();
  assert.equal(f.api.getPendingCareBatch(), null);
  await assert.rejects(f.api.resumeCareBatch());
  f.setUser('owner-B');
  assert.equal(f.api.getPendingCareBatch(), null);
  assert.equal(await f.api.resumeCareBatch(), null);
  assert.equal(f.backend.events.length, 0);
  f.setUser('owner-A');
  assert.equal(f.api.getPendingCareBatch().requestId, REQUEST_ID);
  const session = f.account.getSession();
  f.wx.setStorageSync('accountSession', Object.assign({}, session, { expiresAt: Date.now() - 1000 }));
  assert.equal(f.api.getPendingCareBatch(), null);
  await assert.rejects(f.api.inspectPendingCareBatch());
  assert.equal(f.backend.events.length, 0);
  assert.equal(f.journal.read(TEST_ENV, 'owner-A').requestId, REQUEST_ID);
});

test('a session with no valid account ID cannot read or send recovery tasks', async () => {
  const f = dataFixture();
  const tasks = taskList(1);
  f.seed(tasks, rows(tasks, 'unknown'));
  const session = f.account.getSession();
  for (const openid of ['', null, 123]) {
    f.wx.setStorageSync('accountSession', Object.assign({}, session, { openid }));
    assert.equal(f.api.getPendingCareBatch(), null);
    await assert.rejects(f.api.completeCareTasks(tasks, { requestId: REQUEST_ID, date: ORIGINAL_DATE }));
  }
  assert.equal(f.backend.events.length, 0);
});

test('journal scope and request-aware removal cannot clear another environment or a replacement request', () => {
  const f = dataFixture();
  const tasks = taskList(2);
  f.seed(tasks, rows(tasks, 'unknown'));
  const value = f.journal.read(TEST_ENV, 'owner-A');
  f.journal.write('another-offline-environment', 'owner-A', Object.assign({}, value, { requestId: 'other-environment-request' }));
  f.journal.write(TEST_ENV, 'owner-B', Object.assign({}, value, { requestId: 'other-owner-request' }));
  f.journal.remove(TEST_ENV, 'owner-A', 'stale-request');
  assert.equal(f.journal.read(TEST_ENV, 'owner-A').requestId, REQUEST_ID);
  f.journal.remove(TEST_ENV, 'owner-A', REQUEST_ID);
  assert.equal(f.journal.read(TEST_ENV, 'owner-A'), null);
  assert.equal(f.journal.read(TEST_ENV, 'owner-B').requestId, 'other-owner-request');
  assert.equal(f.journal.read('another-offline-environment', 'owner-A').requestId, 'other-environment-request');
  assert.equal(f.backend.events.length, 0);
});

test('storage reads fail closed instead of forgetting an existing batch and inventing a new request', async () => {
  const f = dataFixture();
  const tasks = taskList(3);
  f.seed(tasks, rows(tasks, 'unknown'));
  const getStorage = f.wx.getStorageSync;
  f.wx.getStorageSync = key => {
    if (key.startsWith(JOURNAL_PREFIX)) throw new Error('simulated storage read failure');
    return getStorage(key);
  };
  assert.throws(() => f.api.getPendingCareBatch());
  await assert.rejects(f.api.completeCareTasks(tasks, { requestId: 'must-not-replace-original', date: ORIGINAL_DATE }));
  assert.equal(f.backend.events.length, 0);
  f.wx.getStorageSync = getStorage;
  assert.equal(f.api.getPendingCareBatch().requestId, REQUEST_ID);
});

test('the data layer preserves unknown journals without writes when recovery cannot verify cloud state', async () => {
  for (const failure of ['legacy-protocol', 'status-transport']) {
    const f = dataFixture();
    const tasks = taskList(3);
    f.seed(tasks, rows(tasks, 'unknown'));
    if (failure === 'legacy-protocol') f.backend.protocol = 1;
    else f.backend.statusError = true;
    const result = await f.api.resumeCareBatch();
    assertSummary(result, { saved: 0, skipped: 0, failed: 0, unknown: 3, pending: 0, total: 3 });
    assert.equal(f.backend.writeCount, 0);
    assertSummary(f.api.getPendingCareBatch(), { saved: 0, skipped: 0, failed: 0, unknown: 3, pending: 0, total: 3 });
    assert.deepEqual(f.backend.events[0].payload, { action: 'capabilities' });
    if (failure === 'legacy-protocol') assert.equal(f.backend.events.length, 1);
  }
});

test('corrupt recovery storage blocks new batches without silently dropping the old request', async () => {
  const f = dataFixture();
  const tasks = taskList(2);
  f.seed(tasks, rows(tasks, 'unknown'));
  const key = [...f.wx.storage.keys()].find(value => value.startsWith(JOURNAL_PREFIX));
  const value = f.wx.getStorageSync(key);
  f.wx.setStorageSync(key, Object.assign({}, value, { owner: 'not-the-current-owner' }));
  assert.throws(() => f.api.getPendingCareBatch());
  await assert.rejects(f.api.completeCareTasks(tasks, { requestId: 'new-request', date: ORIGINAL_DATE }));
  assert.equal(f.backend.events.length, 0);
  assert.equal(f.wx.getStorageSync(key).requestId, REQUEST_ID);
});

test('noncanonical journal IDs, dates and task references cannot reach storage or cloud writes', async () => {
  const f = dataFixture();
  const setStorage = f.wx.setStorageSync;
  let storageWrites = 0;
  f.wx.setStorageSync = (key, value) => {
    if (key.startsWith(JOURNAL_PREFIX)) storageWrites += 1;
    return setStorage(key, value);
  };
  for (const entry of malformedJournalEntries()) {
    assert.throws(() => f.journal.write(TEST_ENV, 'owner-A', entry));
    await assert.rejects(f.api.completeCareTasks(entry.tasks, { requestId: entry.requestId, date: entry.date }));
    assert.equal(storageWrites, 0);
    assert.equal(f.backend.events.length, 0);
  }
  assert.equal([...f.wx.storage.keys()].some(key => key.startsWith(JOURNAL_PREFIX)), false);
});

test('malformed stored IDs, dates and references fail closed without replacing or resending the journal', async () => {
  for (const changed of malformedJournalEntries()) {
    const f = dataFixture();
    const tasks = taskList(1);
    f.seed(tasks, rows(tasks, 'unknown'));
    const key = [...f.wx.storage.keys()].find(value => value.startsWith(JOURNAL_PREFIX));
    const corrupted = Object.assign({}, f.wx.getStorageSync(key), changed);
    f.wx.storage.set(key, structuredClone(corrupted));
    const before = structuredClone(f.wx.getStorageSync(key));
    const setStorage = f.wx.setStorageSync;
    let storageWrites = 0;
    f.wx.setStorageSync = (name, value) => {
      if (name.startsWith(JOURNAL_PREFIX)) storageWrites += 1;
      return setStorage(name, value);
    };
    assert.throws(() => f.journal.read(TEST_ENV, 'owner-A'));
    assert.throws(() => f.api.getPendingCareBatch());
    await assert.rejects(f.api.resumeCareBatch());
    await assert.rejects(f.api.completeCareTasks(tasks, { requestId: 'replacement-request', date: ORIGINAL_DATE }));
    assert.equal(storageWrites, 0);
    assert.equal(f.backend.events.length, 0);
    assert.deepEqual(f.wx.getStorageSync(key), before);
  }
});

test('starting over cannot silently reuse an existing request for different tasks or dates', async () => {
  const f = dataFixture();
  const originalTasks = taskList(2);
  f.seed(originalTasks, rows(originalTasks, 'unknown'));
  const stored = structuredClone(f.journal.read(TEST_ENV, 'owner-A'));
  const newTasks = taskList(3).map(task => Object.assign({}, task, { key: 'new-' + task.key, plantId: 'new-' + task.plantId }));
  for (const tasks of [newTasks, originalTasks]) {
    await assert.rejects(f.api.completeCareTasks(tasks, { requestId: REQUEST_ID, date: '2026-12-08' }),
      error => error.code === 'BATCH_PENDING');
  }
  assert.equal(f.backend.events.length, 0);
  assert.deepEqual(structuredClone(f.journal.read(TEST_ENV, 'owner-A')), stored);
  const resumed = await f.api.resumeCareBatch();
  assertSummary(resumed, { saved: 2, skipped: 0, failed: 0, unknown: 0, pending: 0, total: 2 });
  const writes = f.backend.events.filter(event => !event.payload.action);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].payload.date, ORIGINAL_DATE);
  assert.deepEqual(writes[0].payload.tasks.map(task => task.plantId), originalTasks.map(task => task.plantId));
});

test('initial journal and write-ahead storage failures both prevent cloud writes', async () => {
  for (const stage of ['initial', 'write-ahead']) {
    const f = dataFixture();
    const setStorage = f.wx.setStorageSync;
    f.wx.setStorageSync = (key, value) => {
      if (key.startsWith(JOURNAL_PREFIX) && (stage === 'initial' || value.results.some(row => row.status === 'unknown'))) {
        throw new Error('simulated storage quota failure');
      }
      return setStorage(key, value);
    };
    await assert.rejects(f.api.completeCareTasks(taskList(3), { requestId: REQUEST_ID, date: ORIGINAL_DATE }));
    assert.equal(f.backend.events.length, 0, stage);
    f.wx.setStorageSync = setStorage;
    const pending = f.api.getPendingCareBatch();
    if (stage === 'initial') assert.equal(pending, null);
    else assertSummary(pending, { saved: 0, skipped: 0, failed: 0, unknown: 0, pending: 3, total: 3 });
  }
});

test('failure to persist a successful reply retains write-ahead uncertainty for safe read-only recovery', async () => {
  const f = dataFixture();
  const setStorage = f.wx.setStorageSync;
  f.wx.setStorageSync = (key, value) => {
    if (key.startsWith(JOURNAL_PREFIX) && value.results.some(row => row.status === 'saved')) {
      throw new Error('simulated completion storage failure');
    }
    return setStorage(key, value);
  };
  await assert.rejects(f.api.completeCareTasks(taskList(3), { requestId: REQUEST_ID, date: ORIGINAL_DATE }));
  assert.equal(f.backend.records.size, 3);
  assert.equal(f.backend.writeCount, 1);
  assertSummary(f.api.getPendingCareBatch(), { saved: 0, skipped: 0, failed: 0, unknown: 3, pending: 0, total: 3 });
  f.wx.setStorageSync = setStorage;
  const restarted = dataFixture({ wx: f.wx, backend: f.backend });
  const result = await restarted.api.inspectPendingCareBatch();
  assertSummary(result, { saved: 3, skipped: 0, failed: 0, unknown: 0, pending: 0, total: 3 });
  assert.equal(result.message, '');
  assert.equal(f.backend.writeCount, 1);
  assert.equal(restarted.api.getPendingCareBatch(), null);
});

for (const transition of ['different-owner', 'new-session-same-owner']) {
  test('a delayed reply after ' + transition + ' cannot advance the old recovery journal', async () => {
    const started = deferred();
    const delivery = deferred();
    const f = dataFixture({
      handleCall: async request => {
        const response = request.reply();
        started.resolve();
        await delivery.promise;
        return response;
      }
    });
    const operation = f.api.completeCareTasks(taskList(74), { requestId: REQUEST_ID, date: ORIGINAL_DATE });
    await started.promise;
    const previous = f.account.getSession();
    if (transition === 'different-owner') {
      f.account.signOut();
      f.setUser('owner-B');
    } else f.setUser('owner-A', previous.loggedInAt + 1);
    delivery.resolve();
    await assert.rejects(operation, error => error.code === 'BATCH_ACCOUNT_CHANGED');
    assert.equal(f.backend.writeCount, 1);
    assert.equal(f.backend.events.length, 1);
    if (transition === 'different-owner') {
      assert.equal(f.api.getPendingCareBatch(), null);
      f.setUser('owner-A');
    }
    assertSummary(f.api.getPendingCareBatch(), { saved: 0, skipped: 0, failed: 0, unknown: 20, pending: 54, total: 74 });
  });
}

test('startup restoration finishes before a recovery operation captures the current account', async () => {
  const ready = deferred();
  const f = dataFixture({ sessionReady: ready.promise });
  const tasks = taskList(2);
  f.seed(tasks, rows(tasks, 'unknown'));
  const operation = f.api.resumeCareBatch();
  await Promise.resolve();
  assert.equal(f.backend.events.length, 0);
  f.setUser('owner-B');
  ready.resolve();
  assert.equal(await operation, null);
  assert.equal(f.backend.events.length, 0);
  assert.equal(f.api.getPendingCareBatch(), null);
});

test('a start paused or switched to another owner during session restoration never reads or writes a journal', async () => {
  for (const transition of ['hidden', 'different-owner']) {
    const ready = deferred();
    const f = dataFixture({ sessionReady: ready.promise });
    const getStorage = f.wx.getStorageSync;
    const setStorage = f.wx.setStorageSync;
    let journalReads = 0;
    let journalWrites = 0;
    let foreground = true;
    f.wx.getStorageSync = key => {
      if (key.startsWith(JOURNAL_PREFIX)) journalReads += 1;
      return getStorage(key);
    };
    f.wx.setStorageSync = (key, value) => {
      if (key.startsWith(JOURNAL_PREFIX)) journalWrites += 1;
      return setStorage(key, value);
    };
    const operation = f.api.completeCareTasks(taskList(3), {
      requestId: REQUEST_ID, date: ORIGINAL_DATE, shouldContinue: () => foreground
    });
    await Promise.resolve();
    assert.equal(journalReads, 0);
    assert.equal(journalWrites, 0);
    assert.equal(f.backend.events.length, 0);
    if (transition === 'hidden') foreground = false;
    else f.setUser('owner-B');
    ready.resolve();
    assert.equal(await operation, null);
    assert.equal(journalReads, 0, transition);
    assert.equal(journalWrites, 0, transition);
    assert.equal(f.backend.events.length, 0, transition);
    assert.equal([...f.wx.storage.keys()].some(key => key.startsWith(JOURNAL_PREFIX)), false);
  }
});

test('only one runner can process a stored batch while its first reply is still pending', async () => {
  const started = deferred();
  const delivery = deferred();
  const f = dataFixture({
    handleCall: async request => {
      const response = request.reply();
      started.resolve();
      await delivery.promise;
      return response;
    }
  });
  const operation = f.api.completeCareTasks(taskList(3), { requestId: REQUEST_ID, date: ORIGINAL_DATE });
  await started.promise;
  await assert.rejects(f.api.resumeCareBatch());
  await assert.rejects(f.api.inspectPendingCareBatch());
  assert.equal(f.backend.writeCount, 1);
  delivery.resolve();
  assertSummary(await operation, { saved: 3, skipped: 0, failed: 0, unknown: 0, pending: 0, total: 3 });
});
