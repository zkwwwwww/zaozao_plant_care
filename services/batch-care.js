const { uniqueId } = require('../utils/id');
const format = require('../utils/format');
const CHUNK_SIZE = 20;
const TYPE_NAMES = { water: '浇水', fertilize: '施肥', prune: '修剪', repot: '换盆', pest: '防治病虫害', measure: '测量' };
const TYPES = Object.values(TYPE_NAMES).concat('manual');
const STATUSES = ['pending', 'unknown', 'saved', 'skipped', 'failed'];
const UNKNOWN_MESSAGE = '结果暂未确认，部分事项可能已保存。请核对进度后继续，不要重新发起同一批次。';

function canonicalText(value, limit, allowEmpty) {
  return typeof value === 'string' && (allowEmpty || !!value) && value.length <= limit &&
    value.replace(/[\u0000-\u001f\u007f]/g, '').trim() === value;
}

function normalizeTasks(tasks) {
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > 10000) throw new Error('请先选择有效的养护事项');
  const seen = new Set();
  const keys = new Set();
  const source = [];
  tasks.forEach(item => {
    const type = item && (TYPE_NAMES[item.type] || item.type);
    const plantId = item && item.plantId;
    const taskId = item && item.taskId || '';
    const key = item && item.key || plantId + '_' + type + (taskId ? '_' + taskId : '');
    if (!canonicalText(plantId, 64) || TYPES.indexOf(type) < 0 || !canonicalText(taskId, 64, true) ||
      type === 'manual' && !taskId || !canonicalText(key, 160)) throw new Error('养护事项不完整');
    const signature = JSON.stringify([plantId, type, taskId]);
    if (seen.has(signature)) return;
    if (keys.has(key)) throw new Error('养护事项编号重复，请刷新后重试');
    seen.add(signature);
    keys.add(key);
    source.push({ key, plantId, type, taskId });
  });
  return source;
}

function summarize(results, extra) {
  const counts = { saved: 0, skipped: 0, failed: 0, unknown: 0, pending: 0 };
  results.forEach(row => { counts[STATUSES.includes(row.status) ? row.status : 'unknown'] += 1; });
  return Object.assign(counts, { total: results.length, results: results.map(row => Object.assign({}, row)) }, extra || {});
}

function assertCurrent(settings) {
  if (settings.canContinue && !settings.canContinue()) {
    const error = new Error('登录状态已变化，批量处理已暂停，请重新进入养护页。');
    error.code = 'BATCH_ACCOUNT_CHANGED';
    throw error;
  }
}

async function inspectTasks(tasks, read, options) {
  const settings = options || {};
  const source = normalizeTasks(tasks);
  const previous = new Map((Array.isArray(settings.results) ? settings.results : []).filter(row => row && STATUSES.includes(row.status)).map(row => [row.key, row]));
  const results = source.map(task => Object.assign({}, previous.get(task.key) || { key: task.key, status: 'unknown' }, { checked: false }));
  const indexByKey = new Map(source.map((task, index) => [task.key, index]));
  const targets = source.filter((task, index) => !['saved', 'skipped'].includes(results[index].status));
  if (!targets.length) return summarize(results, { supported: true, message: '', requestId: settings.requestId, date: settings.date });
  let message = UNKNOWN_MESSAGE;
  let supported = false;
  try {
    assertCurrent(settings);
    // Old functions ignore action. An empty capability probe cannot accidentally save tasks.
    const capability = await read('batchCare', { action: 'capabilities' });
    assertCurrent(settings);
    supported = !!capability && capability.batchCareProtocol === 2;
    if (!supported) throw new Error('请先更新云端批量养护功能，才能核对恢复进度。');
    for (let i = 0; i < targets.length; i += CHUNK_SIZE) {
      assertCurrent(settings);
      if (settings.shouldContinue && !settings.shouldContinue()) break;
      const chunk = targets.slice(i, i + CHUNK_SIZE);
      try {
        const response = await read('batchCare', { action: 'status', statusTasks: chunk, requestId: settings.requestId, date: settings.date });
        assertCurrent(settings);
        if (!response || response.batchCareProtocol !== 2 || !Array.isArray(response.results)) throw new Error(UNKNOWN_MESSAGE);
        chunk.forEach(task => {
          const row = response.results.find(item => item && item.key === task.key);
          const index = indexByKey.get(task.key);
          if (row && ['saved', 'skipped'].includes(row.status)) results[index] = Object.assign({ key: task.key }, row, { checked: true });
          else if (row && row.status === 'pending') results[index] = Object.assign({}, results[index], { checked: true });
        });
      } catch (error) {
        if (error.code === 'BATCH_ACCOUNT_CHANGED') throw error;
        message = UNKNOWN_MESSAGE;
      }
    }
  } catch (error) {
    if (error.code === 'BATCH_ACCOUNT_CHANGED') throw error;
    if (!supported) message = '云端尚未支持进度核对或暂时无法连接，已保留原批次，请稍后再试。';
  }
  const result = summarize(results, { supported, message, requestId: settings.requestId, date: settings.date });
  if (supported && !result.unknown && !result.failed) result.message = '';
  return result;
}

async function completeTasks(tasks, call, options) {
  const settings = options || {};
  const requestId = settings.requestId || uniqueId('care');
  const date = settings.date || format.today();
  const source = normalizeTasks(tasks);
  const initial = Array.isArray(settings.results) ? settings.results : [];
  const previous = new Map(initial.filter(row => row && STATUSES.includes(row.status)).map(row => [row.key, row]));
  const indexByKey = new Map(source.map((task, index) => [task.key, index]));
  const results = source.map(task => {
    const row = previous.get(task.key);
    return row ? Object.assign({}, row) : { key: task.key, status: 'pending' };
  });
  let message = '';
  const snapshot = () => summarize(results, { requestId, date, message });
  const persist = () => { if (settings.onState) settings.onState(snapshot()); };
  const progress = phase => {
    if (settings.onProgress) settings.onProgress(Object.assign(snapshot(), {
      processed: results.filter(row => row.status !== 'pending').length, phase
    }));
  };
  const reconcile = async targets => {
    const checked = await inspectTasks(targets, settings.read || call, Object.assign({}, settings, { requestId, date }));
    assertCurrent(settings);
    checked.results.forEach(row => {
      const index = indexByKey.get(row.key);
      if (index !== undefined && ['saved', 'skipped'].includes(row.status)) results[index] = row;
    });
    message = checked.message;
    persist();
    progress('checking');
    return checked;
  };

  assertCurrent(settings);
  persist();
  const uncertain = source.filter((task, index) => ['unknown', 'failed'].includes(results[index].status));
  if (uncertain.length) {
    const checked = await reconcile(uncertain);
    const verified = new Set(checked.results.filter(row => row.checked).map(row => row.key));
    const blocked = !checked.supported || uncertain.some(task => !['saved', 'skipped'].includes(results[indexByKey.get(task.key)].status) &&
      !verified.has(task.key));
    if (blocked) return snapshot();
  }
  const remaining = source.filter((task, index) => !['saved', 'skipped'].includes(results[index].status));
  for (let i = 0; i < remaining.length; i += CHUNK_SIZE) {
    assertCurrent(settings);
    if (settings.shouldContinue && !settings.shouldContinue()) break;
    const chunk = remaining.slice(i, i + CHUNK_SIZE);
    // Persist uncertainty before sending: a killed app must never invent a new request ID.
    chunk.forEach(task => { results[indexByKey.get(task.key)] = { key: task.key, status: 'unknown' }; });
    persist();
    try {
      const response = await call('batchCare', { tasks: chunk, requestId, date });
      assertCurrent(settings);
      if (!response || !Array.isArray(response.results)) throw new Error(UNKNOWN_MESSAGE);
      chunk.forEach(task => {
        const row = response.results.find(item => item && item.key === task.key);
        if (row && ['saved', 'skipped', 'failed'].includes(row.status)) results[indexByKey.get(task.key)] = Object.assign({}, row);
      });
      const failure = response.results.find(row => row && row.status === 'failed');
      if (failure) message = typeof response.message === 'string' && response.message.trim() ||
        typeof failure.message === 'string' && failure.message.trim() || '云端未返回失败原因，请先更新批量养护功能后重试。';
    } catch (error) {
      if (error.code === 'BATCH_ACCOUNT_CHANGED') throw error;
      message = UNKNOWN_MESSAGE;
    }
    persist();
    const unconfirmed = chunk.filter(task => results[indexByKey.get(task.key)].status === 'unknown');
    if (unconfirmed.length && (!settings.shouldContinue || settings.shouldContinue())) await reconcile(unconfirmed);
    progress('saving');
    if (unconfirmed.some(task => results[indexByKey.get(task.key)].status === 'unknown')) break;
  }
  const result = snapshot();
  if (!result.failed && !result.unknown && !result.pending) result.message = '';
  else if (result.unknown) result.message = UNKNOWN_MESSAGE;
  return result;
}

module.exports = { CHUNK_SIZE, normalizeTasks, summarize, completeTasks, inspectTasks };
