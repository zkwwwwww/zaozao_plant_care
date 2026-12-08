const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { loadScript } = require('./helpers/runtime');

const sdkPath = path.resolve(__dirname, '../cloudfunctions/exportUserData/node_modules/wx-server-sdk');
const sdk = existsSync(path.join(sdkPath, 'index.js')) ? require(sdkPath) : null;
const sdkOptions = { skip: !sdk && 'Install cloudfunctions/exportUserData dependencies to run the actual WeChat SDK regression.' };

function sdkFixture(options = {}) {
  const plants = new Map();
  const records = new Map();
  const stores = { plants, care_records: records };
  const readErrors = new Map();
  const writeErrors = new Map();
  const databaseOptions = [];
  const logs = [];
  const operations = { reads: [], sets: [], updates: [], creates: [], transactions: 0 };
  let openid = options.openid || 'owner';
  let queue = Promise.resolve();

  function collection(name, transactionStores, inTransaction) {
    return {
      doc(id) {
        const rows = transactionStores[name];
        return {
          async get() {
            operations.reads.push({ name, id, inTransaction });
            if (readErrors.has(name + ':' + id)) throw readErrors.get(name + ':' + id);
            const document = rows.get(id);
            return { data: inTransaction ? document || null : document ? [document] : [] };
          },
          async set(data) {
            operations.sets.push({ name, id });
            const error = writeErrors.get(name + ':' + id) || writeErrors.get(name + ':' + data.plantId);
            if (error) throw error;
            rows.set(id, structuredClone(data));
            return { updated: 0, upsertedId: id };
          },
          async update(data) {
            operations.updates.push({ name, id });
            if (writeErrors.has(name + ':' + id)) throw writeErrors.get(name + ':' + id);
            Object.assign(rows.get(id), structuredClone(data));
            return { updated: 1 };
          }
        };
      }
    };
  }

  const memoryDb = {
    collection: name => collection(name, stores, false),
    createCollection: async name => { operations.creates.push(name); return { requestId: 'offline-memory' }; },
    runTransaction(callback) {
      operations.transactions += 1;
      const result = queue.then(async () => {
        const draft = Object.fromEntries(Object.entries(stores).map(([name, rows]) => [name, new Map(structuredClone([...rows]))]));
        const value = await callback({ collection: name => collection(name, draft, true) });
        Object.entries(stores).forEach(([name, rows]) => {
          rows.clear();
          draft[name].forEach((document, id) => rows.set(id, document));
        });
        return value;
      });
      queue = result.catch(() => {});
      return result;
    }
  };

  const sdkCloud = sdk.createNewInstance({ env: 'offline-unit-test' });
  const runtime = loadScript('cloudfunctions/batchCare/runtime.js', { 'wx-server-sdk': {
    init() {}, DYNAMIC_CURRENT_ENV: 'offline-unit-test',
    getWXContext: () => ({ OPENID: openid }),
    database(config) {
      databaseOptions.push(structuredClone(config || {}));
      const effectiveConfig = options.databaseConfig === undefined ? config : options.databaseConfig;
      const db = sdkCloud.database(effectiveConfig);
      // Preserve real SDK document and transaction wrappers; replace only their storage backend.
      db._db = memoryDb;
      db.serverDate = () => '2026-12-07T00:00:00.000Z';
      return db;
    }
  } }).module.exports;
  const main = loadScript('cloudfunctions/batchCare/index.js', { './runtime': runtime }, {
    console: { error: (...args) => logs.push(args), warn: (...args) => logs.push(args), log() {} }
  }).exports.main;
  return {
    main, runtime, plants, records, readErrors, writeErrors, databaseOptions, logs, operations,
    setOwner: value => { openid = value; },
    resetOperations() {
      ['reads', 'sets', 'updates', 'creates'].forEach(key => { operations[key].length = 0; });
      operations.transactions = 0;
    }
  };
}

function seedTasks(fixture, count = 74) {
  return Array.from({ length: count }, (_, index) => {
    const plantId = 'p' + index;
    fixture.plants.set(plantId, { _id: plantId, _openid: 'owner', name: 'Plant ' + index });
    return { key: plantId + '_water', plantId, type: '浇水' };
  });
}

function input(tasks) {
  return { tasks, requestId: 'batch-74', date: '2026-12-07' };
}

test('the actual SDK throws for missing documents by default, including transaction reads', sdkOptions, async () => {
  const f = sdkFixture({ databaseConfig: {} });
  const { db } = await f.runtime.openContext();
  assert.match(sdk.version, /^2\.6\./);
  const isMissing = error => /document with _id absent does not exist/.test(error.errMsg || error.message || String(error));
  await assert.rejects(db.collection('care_records').doc('absent').get(), isMissing);
  await assert.rejects(db.runTransaction(transaction => transaction.collection('care_records').doc('absent').get()), isMissing);
});

test('the actual SDK default reproduces all 74 first-time care records failing without writes', sdkOptions, async () => {
  const f = sdkFixture({ databaseConfig: {} });
  const tasks = seedTasks(f);
  const result = await f.main(input(tasks));
  assert.equal(result.ok, true);
  assert.equal(result.saved, 0);
  assert.equal(result.failed, 74);
  assert.equal(result.skipped, 0);
  assert.ok(result.results.every(row => row.status === 'failed'));
  assert.equal(f.records.size, 0);
});

test('the real runtime option reaches actual SDK transaction reads and saves all 74 first-time records', sdkOptions, async () => {
  const f = sdkFixture();
  const tasks = seedTasks(f);
  const result = await f.main(input(tasks));
  assert.equal(f.databaseOptions.length, 1);
  assert.equal(f.databaseOptions[0].throwOnNotFound, false);
  assert.equal(result.saved, 74);
  assert.equal(result.failed, 0);
  assert.equal(result.skipped, 0);
  assert.ok(result.results.every(row => row.status === 'saved'));
  assert.equal(f.records.size, 74);
  for (const record of f.records.values()) {
    assert.equal(record._openid, 'owner');
    assert.equal(record.type, '浇水');
    assert.equal(record.date, '2026-12-07');
    assert.equal(record.content, '批量养护');
  }
});

test('actual SDK wrapped repeated and concurrent retries preserve stable record IDs', sdkOptions, async () => {
  const f = sdkFixture();
  const payload = input(seedTasks(f));
  const first = await f.main(payload);
  const ids = [...f.records.keys()].sort();
  assert.equal(first.saved, 74);
  const retries = await Promise.all([f.main(payload), f.main(payload)]);
  assert.ok(retries.every(result => result.saved === 74 && result.failed === 0));
  assert.equal(f.records.size, 74);
  assert.deepEqual([...f.records.keys()].sort(), ids);
});

test('actual SDK wrapped missing or unavailable plants and absent manual tasks are skipped', sdkOptions, async () => {
  const f = sdkFixture();
  f.plants.set('valid', { _openid: 'owner' });
  f.plants.set('other', { _openid: 'other' });
  f.plants.set('dead', { _openid: 'owner', status: '死亡' });
  f.plants.set('deleted', { _openid: 'owner', deleted: true });
  f.plants.set('memorial', { _openid: 'owner', memorialized: true });
  const tasks = ['valid', 'missing', 'other', 'dead', 'deleted', 'memorial'].map(plantId => ({ key: plantId, plantId, type: '浇水' }));
  tasks.push({ key: 'absent-manual', plantId: 'valid', type: 'manual', taskId: 'absent' });
  const result = await f.main(input(tasks));
  assert.equal(result.saved, 1);
  assert.equal(result.skipped, 6);
  assert.equal(result.failed, 0);
  assert.equal(f.records.size, 1);
});

test('actual SDK wrapped manual completion preserves unrelated plant and task fields', sdkOptions, async () => {
  const f = sdkFixture();
  f.plants.set('p', { _openid: 'owner', name: 'Keep this name', manualTasks: [
    { id: 'a', title: 'Observe', done: false }, { id: 'b', title: 'Do later', done: false }
  ] });
  const payload = input([{ key: 'manual', plantId: 'p', type: 'manual', taskId: 'a' }]);
  assert.equal((await f.main(payload)).saved, 1);
  assert.equal((await f.main(payload)).saved, 1);
  assert.equal(f.plants.get('p').manualTasks[0].done, true);
  assert.equal(f.plants.get('p').manualTasks[1].done, false);
  assert.equal(f.plants.get('p').name, 'Keep this name');
  assert.equal(f.records.size, 0);
});

test('actual SDK missing-document suppression does not hide transport errors or mark them skipped', sdkOptions, async () => {
  const f = sdkFixture();
  const tasks = seedTasks(f);
  const error = new Error('simulated transport disconnected');
  error.code = 'NETWORK_ERROR';
  f.readErrors.set('plants:p1', error);
  const { db } = await f.runtime.openContext();
  await assert.rejects(db.collection('plants').doc('p1').get(), error => /simulated transport disconnected/.test(error.errMsg || error.message || String(error)));
  const result = await f.main(input(tasks));
  assert.equal(result.saved, 73);
  assert.equal(result.failed, 1);
  assert.equal(result.skipped, 0);
  assert.equal(result.results.find(row => row.key === 'p1_water').status, 'failed');
  assert.equal(f.records.size, 73);
  f.readErrors.clear();
  assert.equal((await f.main(input(tasks))).saved, 74);
  assert.equal(f.records.size, 74);
});

test('actual SDK wrapped failed writes roll back and retry without duplicate records', sdkOptions, async () => {
  const f = sdkFixture();
  const payload = input(seedTasks(f, 2));
  f.writeErrors.set('care_records:p1', new Error('simulated write failure'));
  const failed = await f.main(payload);
  assert.equal(failed.saved, 1);
  assert.equal(failed.failed, 1);
  assert.equal(failed.skipped, 0);
  assert.equal(f.records.size, 1);
  f.writeErrors.clear();
  const retried = await f.main(payload);
  assert.equal(retried.saved, 2);
  assert.equal(retried.failed, 0);
  assert.equal(f.records.size, 2);
});

test('actual SDK status reads confirm a lost 20-item response and preserve IDs across 74-item batching', sdkOptions, async () => {
  const f = sdkFixture();
  const tasks = seedTasks(f);
  const payload = input(tasks);
  await f.main(Object.assign({}, payload, { action: 'complete', tasks: tasks.slice(0, 20) }));
  const firstIds = [...f.records.keys()].sort();
  assert.equal(firstIds.length, 20);
  f.resetOperations();
  const checked = await f.main(Object.assign({}, payload, { action: 'status' }));
  assert.equal(checked.batchCareProtocol, 2);
  assert.equal(checked.saved, 20);
  assert.equal(checked.pending, 54);
  assert.equal(checked.unknown, 0);
  assert.equal(f.operations.creates.length, 0);
  assert.equal(f.operations.sets.length, 0);
  assert.equal(f.operations.updates.length, 0);
  assert.equal(f.operations.transactions, 0);
  assert.ok(f.operations.reads.every(read => !read.inTransaction));
  assert.deepEqual([...f.records.keys()].sort(), firstIds);
  const retry = await f.main(Object.assign({}, payload, { action: 'complete', tasks: tasks.slice(0, 20) }));
  assert.equal(retry.saved, 20);
  assert.equal(f.records.size, 20);
  const chunkSizes = [];
  for (let offset = 20; offset < tasks.length; offset += 20) {
    const chunk = tasks.slice(offset, offset + 20);
    chunkSizes.push(chunk.length);
    assert.equal((await f.main(Object.assign({}, payload, { action: 'complete', tasks: chunk }))).saved, chunk.length);
  }
  assert.deepEqual([20].concat(chunkSizes), [20, 20, 20, 14]);
  assert.equal(f.records.size, 74);
  assert.ok(firstIds.every(id => f.records.has(id)));
  assert.equal((await f.main(Object.assign({}, payload, { action: 'status' }))).saved, 74);
});

test('actual SDK status reads keep transport errors unknown without any writes', sdkOptions, async () => {
  const f = sdkFixture();
  const tasks = seedTasks(f, 3);
  await f.main(input(tasks.slice(0, 1)));
  const error = new Error('simulated timeout with private-token');
  error.code = 'NETWORK_ERROR';
  f.readErrors.set('plants:p1', error);
  f.resetOperations();
  const before = structuredClone([...f.records]);
  const result = await f.main(Object.assign({}, input(tasks), { action: 'status' }));
  assert.equal(result.saved, 1);
  assert.equal(result.pending, 1);
  assert.equal(result.unknown, 1);
  assert.equal(result.skipped, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.results.find(row => row.key === 'p1_water').status, 'unknown');
  assert.doesNotMatch(JSON.stringify(result), /private-token|simulated timeout/);
  assert.deepEqual([...f.records], before);
  assert.equal(f.operations.creates.length + f.operations.sets.length + f.operations.updates.length + f.operations.transactions, 0);
});

test('actual SDK status checks isolate owners and never reapply an undone manual task', sdkOptions, async () => {
  const f = sdkFixture();
  const care = seedTasks(f, 1)[0];
  f.plants.get('p0').manualTasks = [{ id: 'm', title: 'Observe', done: false }];
  const manual = { key: 'manual', plantId: 'p0', type: 'manual', taskId: 'm' };
  await f.main(input([care, manual]));
  const savedId = [...f.records.keys()][0];
  f.plants.get('p0').manualTasks[0].done = false;
  f.resetOperations();
  const check = await f.main(Object.assign({}, input([care, manual]), { action: 'status' }));
  assert.equal(check.saved, 1);
  assert.equal(check.pending, 1);
  assert.equal(f.plants.get('p0').manualTasks[0].done, false);
  assert.equal(f.operations.updates.length, 0);
  assert.deepEqual(f.operations.reads.filter(read => read.name === 'care_records').map(read => read.id), [savedId]);
  f.setOwner('another-owner');
  f.resetOperations();
  const foreign = await f.main(Object.assign({}, input([care, manual]), { action: 'status', openid: 'owner' }));
  assert.equal(foreign.saved, 0);
  assert.equal(foreign.skipped, 2);
  assert.equal(f.operations.reads.some(read => read.name === 'care_records'), false);
  assert.equal(f.operations.creates.length + f.operations.sets.length + f.operations.updates.length + f.operations.transactions, 0);
  assert.equal(f.records.size, 1);
});

test('actual SDK capabilities and invalid status calls do not create collections or access records', sdkOptions, async () => {
  const f = sdkFixture();
  const capabilities = await f.main({ action: 'capabilities' });
  assert.equal(capabilities.batchCareProtocol, 2);
  assert.equal(capabilities.maxTasks, 100);
  assert.equal(capabilities.batchSize, 20);
  const invalid = await f.main({ action: 'status', tasks: [{ key: 'p', plantId: 'p', type: '浇水' }] });
  assert.equal(invalid.ok, false);
  assert.equal(f.operations.reads.length + f.operations.creates.length + f.operations.sets.length + f.operations.updates.length + f.operations.transactions, 0);
  assert.equal(f.databaseOptions.length, 0);
});

test('actual SDK statusTasks queries stay read-only and cannot be consumed by the legacy completion path', sdkOptions, async () => {
  const f = sdkFixture();
  const tasks = seedTasks(f, 2);
  await f.main(input(tasks.slice(0, 1)));
  const payload = { action: 'status', statusTasks: tasks.slice(0, 1), requestId: 'batch-74', date: '2026-12-07' };
  assert.equal(Object.hasOwn(payload, 'tasks'), false);
  assert.equal(Object.hasOwn(payload, 'plantIds'), false);
  f.resetOperations();
  const checked = await f.main(payload);
  assert.equal(checked.saved, 1);
  assert.equal(checked.pending, 0);
  assert.equal(checked.unknown, 0);
  assert.equal(f.operations.creates.length + f.operations.sets.length + f.operations.updates.length + f.operations.transactions, 0);
  f.resetOperations();
  const priority = await f.main(Object.assign({}, payload, { tasks: tasks.slice(1) }));
  assert.equal(priority.saved, 1);
  assert.deepEqual(f.operations.reads.filter(read => read.name === 'plants').map(read => read.id), ['p0']);
  assert.equal(f.operations.creates.length + f.operations.sets.length + f.operations.updates.length + f.operations.transactions, 0);
  f.resetOperations();
  const legacy = await f.main(Object.assign({}, payload, { action: 'complete' }));
  assert.equal(legacy.ok, false);
  assert.equal(f.operations.reads.length + f.operations.creates.length + f.operations.sets.length + f.operations.updates.length + f.operations.transactions, 0);
  assert.equal(f.records.size, 1);
});
