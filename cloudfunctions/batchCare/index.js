const crypto = require('crypto');
const { fail, ok, text, day, openContext, ensure } = require('./runtime');

const TYPES = ['浇水', '施肥', '修剪', '换盆', '防治病虫害', '测量', 'manual'];
const MAX_TASKS = 100;
const BATCH_SIZE = 20;
const PROTOCOL = 2;
const STATUS_MESSAGE = '云端暂时无法确认处理结果，请稍后重试。';

function failureDetail(error) {
  const detail = [error && error.code, error && error.errCode, error && error.errMsg, error && error.message,
    typeof error === 'string' ? error : ''].join(' ').slice(0, 2000);
  if (/document.*(?:does not exist|not found)|DOCUMENT_NOT_EXIST/i.test(detail)) {
    return { errorCode: 'BATCH_RECORD_READ_FAILED', message: '云端批量养护功能需要更新，请联系维护者处理后重试。' };
  }
  if (/TRANSACTION_CONFLICT|transaction.*conflict|事务冲突/i.test(detail)) {
    return { errorCode: 'BATCH_TRANSACTION_CONFLICT', message: '记录正在被同时修改，请稍后重试。' };
  }
  if (/timeout|timed out|超时/i.test(detail)) {
    return { errorCode: 'BATCH_TIMEOUT', message: '云端处理超时，请稍后重试。' };
  }
  return { errorCode: 'BATCH_WRITE_FAILED', message: '云端未能保存养护记录，请稍后重试；持续失败请联系维护者。' };
}

function chinaToday() {
  return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
}

function recordId(openid, requestId, task, date) {
  return 'batch_' + crypto.createHash('sha256')
    .update(JSON.stringify([openid, requestId, task.plantId, task.type, date])).digest('hex').slice(0, 48);
}

function validStatusDate(value) {
  if (typeof value !== 'string' || !day(value)) return false;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function unknownStatus() {
  return { status: 'unknown', errorCode: 'BATCH_STATUS_READ_FAILED', message: STATUS_MESSAGE };
}

async function readStatus(db, openid, task, date, requestId) {
  const snapshot = await db.collection('plants').doc(task.plantId).get();
  const plant = snapshot.data;
  if (!plant || plant._openid !== openid || plant.deleted || plant.memorialized || plant.status === '死亡') return { status: 'skipped' };
  if (task.type === 'manual') {
    const manualTask = (Array.isArray(plant.manualTasks) ? plant.manualTasks : []).find(item => item && item.id === task.taskId);
    return { status: !manualTask ? 'skipped' : manualTask.done ? 'saved' : 'pending' };
  }
  const existing = await db.collection('care_records').doc(recordId(openid, requestId, task, date)).get();
  const record = existing.data;
  if (!record) return { status: 'pending' };
  if (record._openid !== openid || record.plantId !== task.plantId || record.type !== task.type || record.date !== date) return unknownStatus();
  return { status: record.deleted ? 'skipped' : 'saved' };
}

async function statusResults(ctx, tasks, date, requestId) {
  const results = [];
  for (let index = 0; index < tasks.length; index += 10) {
    const rows = await Promise.all(tasks.slice(index, index + 10).map(async task => {
      try {
        return Object.assign({ key: task.key }, await readStatus(ctx.db, ctx.openid, task, date, requestId));
      } catch (error) {
        return Object.assign({ key: task.key }, unknownStatus());
      }
    }));
    results.push(...rows);
  }
  return ok({
    batchCareProtocol: PROTOCOL,
    saved: results.filter(item => item.status === 'saved').length,
    skipped: results.filter(item => item.status === 'skipped').length,
    pending: results.filter(item => item.status === 'pending').length,
    unknown: results.filter(item => item.status === 'unknown').length,
    failed: 0, results, date,
    message: results.some(item => item.status === 'unknown') ? STATUS_MESSAGE : ''
  });
}

async function complete(db, openid, task, date, requestId, multiple) {
  return db.runTransaction(async transaction => {
    const plantRef = transaction.collection('plants').doc(task.plantId);
    const snapshot = await plantRef.get();
    const plant = snapshot.data;
    if (!plant || plant._openid !== openid || plant.deleted || plant.memorialized || plant.status === '死亡') return 'skipped';
    const now = db.serverDate();
    if (task.type === 'manual') {
      const tasks = Array.isArray(plant.manualTasks) ? plant.manualTasks.slice() : [];
      const index = tasks.findIndex(item => item.id === task.taskId);
      if (index < 0) return 'skipped';
      if (!tasks[index].done) {
        tasks[index] = Object.assign({}, tasks[index], { done: true });
        await plantRef.update({ data: { manualTasks: tasks, updatedAt: now } });
      }
      return 'saved';
    }
    const ref = transaction.collection('care_records').doc(recordId(openid, requestId, task, date));
    const existing = await ref.get();
    // Stable IDs make an interrupted request safe to retry, including concurrent retries.
    if (existing.data) return existing.data.deleted ? 'skipped' : 'saved';
    await ref.set({ data: {
      _openid: openid, plantId: task.plantId, type: task.type, date,
      content: multiple ? '批量养护' : '', photo: '', deleted: false, createdAt: now, updatedAt: now
    } });
    return 'saved';
  });
}

exports.main = async event => {
  const input = event || {};
  const action = input.action === undefined ? 'complete' : input.action;
  if (action === 'capabilities') return ok({ batchCareProtocol: PROTOCOL, maxTasks: MAX_TASKS, batchSize: BATCH_SIZE });
  if (action !== 'complete' && action !== 'status') return fail('不支持的批量养护操作');
  const statusTasks = input.statusTasks === undefined ? input.tasks : input.statusTasks;
  let source;
  if (action === 'status') source = Array.isArray(statusTasks) ? statusTasks : [];
  else source = Array.isArray(input.tasks) ? input.tasks :
    Array.isArray(input.plantIds) ? input.plantIds.map(plantId => ({ plantId, type: input.type })) : [];
  if (!source.length) return fail('请先选择养护事项');
  if (source.length > MAX_TASKS) return fail('每批最多处理 ' + MAX_TASKS + ' 项');
  const tasks = [];
  const seen = new Set();
  for (const item of source) {
    if (!item || !text(item.plantId, 64) || TYPES.indexOf(item.type) < 0 ||
      (item.type === 'manual' && !text(item.taskId, 64))) return fail('养护事项不完整');
    const task = {
      plantId: text(item.plantId, 64), type: item.type, taskId: text(item.taskId, 64),
      key: text(item.key, 160) || text(item.plantId, 64) + '_' + item.type
    };
    const signature = JSON.stringify([task.plantId, task.type, task.taskId]);
    if (!seen.has(signature)) tasks.push(task);
    seen.add(signature);
  }
  if (action === 'status' && (typeof input.requestId !== 'string' || !input.requestId
    || text(input.requestId, 64) !== input.requestId || !validStatusDate(input.date))) {
    return fail('核对结果需要原批次编号和有效日期');
  }
  const date = day(input.date) || chinaToday();
  const requestId = text(input.requestId, 64) || crypto.randomBytes(16).toString('hex');
  const ctx = await openContext();
  if (ctx.error) return ctx.error;
  if (action === 'status') return statusResults(ctx, tasks, date, requestId);
  try {
    await ensure(ctx.db, 'plants');
    await ensure(ctx.db, 'care_records');
    const results = [];
    for (let i = 0; i < tasks.length; i += 10) {
      for (const result of await Promise.all(tasks.slice(i, i + 10).map(async task => {
        try {
          return { key: task.key, status: await complete(ctx.db, ctx.openid, task, date, requestId, tasks.length > 1) };
        } catch (error) {
          return Object.assign({ key: task.key, status: 'failed' }, failureDetail(error));
        }
      }))) results.push(result);
    }
    const failures = results.filter(item => item.status === 'failed');
    if (failures.length) {
      const counts = {};
      failures.forEach(item => { counts[item.errorCode] = (counts[item.errorCode] || 0) + 1; });
      // Log failure categories, never plant IDs, account IDs or record contents.
      console.error('batchCare task failures', counts);
    }
    return ok({
      batchCareProtocol: PROTOCOL,
      saved: results.filter(item => item.status === 'saved').length,
      skipped: results.filter(item => item.status === 'skipped').length,
      failed: failures.length, results, date,
      message: failures.length ? failures[0].message : ''
    });
  } catch (error) {
    const detail = failureDetail(error);
    console.error('batchCare failed', detail.errorCode);
    return fail(detail.message);
  }
};
