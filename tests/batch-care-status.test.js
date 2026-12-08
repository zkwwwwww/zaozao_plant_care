const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { loadScript } = require('./helpers/runtime');

const UNKNOWN_MESSAGE = '云端暂时无法确认处理结果，请稍后重试。';

function fixture() {
  const plants = new Map();
  const records = new Map();
  const errors = new Map();
  const logs = [];
  const operations = { reads: [], sets: [], updates: [], creates: [], transactions: 0, random: 0, scans: 0, active: 0, maximum: 0 };
  let owner = 'owner';
  let databaseConfig = {};
  let readHook = async () => {};
  const db = {
    serverDate: () => 'now',
    createCollection: async name => { operations.creates.push(name); },
    runTransaction: async callback => { operations.transactions += 1; return callback(db); },
    collection(name) {
      const rows = name === 'plants' ? plants : records;
      const scan = () => { operations.scans += 1; throw new Error('status must not scan collections'); };
      return {
        get: scan, where: scan, count: scan, skip: scan, limit: scan,
        doc(id) {
          return {
            async get() {
              operations.reads.push({ name, id });
              operations.active += 1;
              operations.maximum = Math.max(operations.maximum, operations.active);
              try {
                await readHook(name, id);
                if (errors.has(name + ':' + id)) throw errors.get(name + ':' + id);
                const data = rows.get(id) || null;
                if (!data && databaseConfig.throwOnNotFound !== false) throw new Error('document with _id ' + id + ' does not exist');
                return { data };
              } finally { operations.active -= 1; }
            },
            async set({ data }) {
              operations.sets.push({ name, id });
              rows.set(id, structuredClone(data));
            },
            async update({ data }) {
              operations.updates.push({ name, id });
              Object.assign(rows.get(id), structuredClone(data));
            }
          };
        }
      };
    }
  };
  const cloud = {
    init() {}, DYNAMIC_CURRENT_ENV: 'offline-test',
    getWXContext: () => ({ OPENID: owner }),
    database: config => { databaseConfig = config || {}; return db; }
  };
  function newMain() {
    const runtime = loadScript('cloudfunctions/batchCare/runtime.js', { 'wx-server-sdk': cloud }).module.exports;
    return loadScript('cloudfunctions/batchCare/index.js', {
      './runtime': runtime,
      crypto: { createHash: crypto.createHash, randomBytes: size => { operations.random += 1; return crypto.randomBytes(size); } }
    }, { console: { error: (...args) => logs.push(args), warn: (...args) => logs.push(args), log() {} } }).exports.main;
  }
  return {
    main: newMain(), newMain, plants, records, errors, operations, logs,
    setOwner: value => { owner = value; },
    setReadHook: value => { readHook = value; },
    resetOperations() {
      ['reads', 'sets', 'updates', 'creates'].forEach(key => { operations[key].length = 0; });
      ['transactions', 'random', 'scans', 'active', 'maximum'].forEach(key => { operations[key] = 0; });
    }
  };
}

function care(plantId, key = plantId, type = '浇水') {
  return { key, plantId, type };
}

function request(tasks, extra = {}) {
  return Object.assign({ action: 'status', tasks, requestId: 'same-request', date: '2026-12-08' }, extra);
}

function assertReadOnly(f) {
  assert.equal(f.operations.creates.length, 0);
  assert.equal(f.operations.sets.length, 0);
  assert.equal(f.operations.updates.length, 0);
  assert.equal(f.operations.transactions, 0);
  assert.equal(f.operations.random, 0);
  assert.equal(f.operations.scans, 0);
}

test('capabilities advertise protocol 2 and safe batching without accessing or creating collections', async () => {
  const f = fixture();
  const result = await f.main({ action: 'capabilities' });
  assert.equal(result.ok, true);
  assert.equal(result.batchCareProtocol, 2);
  assert.equal(result.maxTasks, 100);
  assert.equal(result.batchSize, 20);
  assert.equal(f.operations.reads.length, 0);
  assertReadOnly(f);
  await f.main({ action: 'capabilities', tasks: [care('p')] });
  assert.equal(f.operations.reads.length, 0);
  assertReadOnly(f);
});

test('statusTasks takes priority without exposing executable tasks to a legacy completion implementation', async () => {
  const f = fixture();
  f.plants.set('saved', { _openid: 'owner' });
  f.plants.set('pending', { _openid: 'owner' });
  await f.main(request([care('saved')], { action: 'complete' }));
  const payload = { action: 'status', statusTasks: [care('saved')], requestId: 'same-request', date: '2026-12-08' };
  assert.equal(Object.hasOwn(payload, 'tasks'), false);
  assert.equal(Object.hasOwn(payload, 'plantIds'), false);
  f.resetOperations();
  assert.equal((await f.main(payload)).saved, 1);
  assertReadOnly(f);
  f.resetOperations();
  assert.equal((await f.main(Object.assign({}, payload, { tasks: [care('pending')] }))).saved, 1);
  assert.deepEqual(f.operations.reads.filter(read => read.name === 'plants').map(read => read.id), ['saved']);
  assertReadOnly(f);
  f.resetOperations();
  assert.equal((await f.main(Object.assign({}, payload, { statusTasks: null, tasks: [care('pending')] }))).ok, false);
  for (const action of [undefined, 'complete']) {
    assert.equal((await f.main(Object.assign({}, payload, { action }))).ok, false);
  }
  assert.equal(f.operations.reads.length, 0);
  assertReadOnly(f);
  assert.equal(f.records.size, 1);
});

test('default and explicit completion retain legacy inputs and stable IDs for status checks', async () => {
  const f = fixture();
  f.plants.set('p', { _openid: 'owner' });
  const first = await f.main({ plantIds: ['p'], type: '浇水', requestId: 'same-request', date: '2026-12-08' });
  assert.equal(first.saved, 1);
  const ids = [...f.records.keys()];
  const retry = await f.main(request([care('p', 'renamed-key')], { action: 'complete' }));
  assert.equal(retry.saved, 1);
  assert.equal(f.records.size, 1);
  assert.deepEqual([...f.records.keys()], ids);
  f.resetOperations();
  const checked = await f.main(request([care('p', 'current-key')]));
  assert.equal(checked.saved, 1);
  assert.equal(checked.results[0].key, 'current-key');
  assert.deepEqual(f.operations.reads.filter(read => read.name === 'care_records').map(read => read.id), ids);
  assertReadOnly(f);
});

test('status results distinguish saved, pending and skipped care and manual tasks without mutation', async () => {
  const f = fixture();
  for (const id of ['saved', 'pending', 'deleted-record']) f.plants.set(id, { _openid: 'owner' });
  f.plants.set('other', { _openid: 'another-owner' });
  f.plants.set('dead', { _openid: 'owner', status: '死亡' });
  f.plants.set('memorial', { _openid: 'owner', memorialized: true });
  f.plants.set('deleted-plant', { _openid: 'owner', deleted: true });
  f.plants.set('manual', { _openid: 'owner', manualTasks: [
    { id: 'done', done: true }, { id: 'wait', done: false }
  ] });
  await f.main(request([care('saved'), care('deleted-record')], { action: 'complete' }));
  [...f.records.values()].find(record => record.plantId === 'deleted-record').deleted = true;
  const tasks = ['saved', 'pending', 'deleted-record', 'missing', 'other', 'dead', 'memorial', 'deleted-plant'].map(id => care(id));
  for (const taskId of ['done', 'wait', 'absent']) tasks.push({ key: 'manual-' + taskId, plantId: 'manual', type: 'manual', taskId });
  const before = structuredClone({ plants: [...f.plants], records: [...f.records] });
  f.resetOperations();
  const result = await f.main(request(tasks));
  assert.equal(result.batchCareProtocol, 2);
  assert.equal(result.saved, 2);
  assert.equal(result.pending, 2);
  assert.equal(result.skipped, 7);
  assert.equal(result.unknown, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.results.find(row => row.key === 'manual-done').status, 'saved');
  assert.equal(result.results.find(row => row.key === 'manual-wait').status, 'pending');
  assert.equal(result.results.find(row => row.key === 'manual-absent').status, 'skipped');
  assert.deepEqual({ plants: [...f.plants], records: [...f.records] }, before);
  assertReadOnly(f);
});

test('status validates original request IDs, real dates and bounded task input before accessing data', async () => {
  const f = fixture();
  const valid = request([care('p')]);
  for (const requestId of [undefined, null, '', 123, 'x'.repeat(65), ' leading', 'trailing ', 'r\n', 'r\0']) {
    assert.equal((await f.main(Object.assign({}, valid, { requestId }))).ok, false);
  }
  for (const date of [undefined, null, '', 'invalid', '2026-2-03', '2026-02-29', '2026-11-31']) {
    assert.equal((await f.main(Object.assign({}, valid, { date }))).ok, false);
  }
  for (const tasks of [undefined, null, [], [null], [{ type: '浇水' }], [care('p', 'p', 'water')], [{ plantId: 'p', type: 'manual' }], Array(101).fill(care('p'))]) {
    assert.equal((await f.main(Object.assign({}, valid, { tasks }))).ok, false);
  }
  assert.equal((await f.main({ action: 'status', plantIds: ['p'], type: '浇水', requestId: 'r', date: '2026-12-08' })).ok, false);
  assert.equal(f.operations.reads.length, 0);
  assertReadOnly(f);
  f.plants.set('p', { _openid: 'owner' });
  assert.equal((await f.main(request([care('p')], { date: '2028-02-29' }))).pending, 1);
  assertReadOnly(f);
});

test('unknown actions cannot fall through to completion or perform any data access', async () => {
  const f = fixture();
  for (const action of ['unknown', '', null, 1, true]) assert.equal((await f.main(request([care('p')], { action }))).ok, false);
  assert.equal(f.operations.reads.length, 0);
  assertReadOnly(f);
});

test('plant or record read errors stay unknown with fixed safe diagnostics and no writes', async () => {
  for (const failAt of ['plant', 'record']) {
    const f = fixture();
    f.plants.set('p', { _openid: 'owner' });
    f.plants.set('pending', { _openid: 'owner' });
    await f.main(request([care('p')], { action: 'complete' }));
    const id = [...f.records.keys()][0];
    const privateMessage = 'private-openid private-token https://private-photo.example document does not exist';
    f.errors.set(failAt === 'plant' ? 'plants:p' : 'care_records:' + id, Object.assign(new Error(privateMessage), { code: 'NETWORK_ERROR', errMsg: privateMessage }));
    f.resetOperations();
    const before = structuredClone([...f.records]);
    const result = await f.main(request([care('p'), care('pending')]));
    assert.equal(result.saved, 0);
    assert.equal(result.skipped, 0);
    assert.equal(result.pending, 1);
    assert.equal(result.unknown, 1);
    assert.equal(result.failed, 0);
    const row = result.results.find(row => row.key === 'p');
    assert.equal(row.status, 'unknown');
    assert.equal(row.errorCode, 'BATCH_STATUS_READ_FAILED');
    assert.equal(row.message, UNKNOWN_MESSAGE);
    assert.equal(result.message, UNKNOWN_MESSAGE);
    assert.doesNotMatch(JSON.stringify({ result, logs: f.logs }), /private-openid|private-token|private-photo|document does not exist/);
    assert.deepEqual([...f.records], before);
    assertReadOnly(f);
  }
});

test('records at stable IDs with mismatched ownership or task fields are never treated as saved or pending', async () => {
  for (const change of [{ _openid: 'other-owner' }, { plantId: 'other-plant' }, { type: '施肥' }, { date: '2026-12-07' }, { _openid: 'other-owner', deleted: true }]) {
    const f = fixture();
    f.plants.set('p', { _openid: 'owner' });
    await f.main(request([care('p')], { action: 'complete' }));
    Object.assign([...f.records.values()][0], change);
    const before = structuredClone([...f.records]);
    f.resetOperations();
    const result = await f.main(request([care('p')]));
    assert.equal(result.saved, 0);
    assert.equal(result.skipped, 0);
    assert.equal(result.pending, 0);
    assert.equal(result.unknown, 1);
    assert.equal(result.results[0].message, UNKNOWN_MESSAGE);
    assert.deepEqual([...f.records], before);
    assertReadOnly(f);
  }
});

test('status uses authenticated ownership rather than event fields and never reads foreign records', async () => {
  const f = fixture();
  f.plants.set('p', { _openid: 'owner', manualTasks: [{ id: 'm', done: true }] });
  const tasks = [care('p'), { key: 'manual', plantId: 'p', type: 'manual', taskId: 'm' }];
  await f.main(request(tasks, { action: 'complete' }));
  f.setOwner('other-owner');
  f.resetOperations();
  const result = await f.main(request(tasks, { openid: 'owner', _openid: 'owner' }));
  assert.equal(result.saved, 0);
  assert.equal(result.skipped, 2);
  assert.equal(result.pending, 0);
  assert.equal(result.unknown, 0);
  assert.equal(f.operations.reads.some(read => read.name === 'care_records'), false);
  assert.equal(f.plants.get('p').manualTasks[0].done, true);
  assertReadOnly(f);
});

test('status observes manual task undo without applying completion again', async () => {
  const f = fixture();
  f.plants.set('p', { _openid: 'owner', manualTasks: [{ id: 'm', title: 'Observe', done: false }] });
  const task = { key: 'manual', plantId: 'p', type: 'manual', taskId: 'm' };
  await f.main(request([task], { action: 'complete' }));
  f.plants.get('p').manualTasks[0].done = false;
  const before = structuredClone([...f.plants]);
  f.resetOperations();
  const result = await f.main(request([task]));
  assert.equal(result.pending, 1);
  assert.equal(result.saved, 0);
  assert.deepEqual([...f.plants], before);
  assertReadOnly(f);
});

test('status bounds targeted read concurrency to ten and never scans collections', async () => {
  const f = fixture();
  const tasks = Array.from({ length: 35 }, (_, index) => {
    const id = 'p' + index;
    f.plants.set(id, { _openid: 'owner' });
    return care(id);
  });
  f.setReadHook(() => new Promise(resolve => setImmediate(resolve)));
  const result = await f.main(request(tasks));
  assert.equal(result.pending, 35);
  assert.equal(result.unknown, 0);
  assert.equal(f.operations.maximum, 10);
  assert.equal(f.operations.active, 0);
  assert.equal(f.operations.reads.length, 70);
  assertReadOnly(f);
});

test('a fresh cloud module reads the original record IDs without generating requests or writing again', async () => {
  const f = fixture();
  f.plants.set('p', { _openid: 'owner' });
  const tasks = [care('p')];
  await f.main(request(tasks, { action: 'complete' }));
  const ids = [...f.records.keys()];
  f.resetOperations();
  const restarted = f.newMain();
  const result = await restarted(request(tasks));
  assert.equal(result.saved, 1);
  assert.deepEqual(f.operations.reads.filter(read => read.name === 'care_records').map(read => read.id), ids);
  assert.deepEqual([...f.records.keys()], ids);
  assertReadOnly(f);
});
