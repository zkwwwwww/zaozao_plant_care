const format = require('../utils/format');
const batchCare = require('./batch-care');

const VERSION = 1;

function key(envId, owner) {
  if (typeof envId !== 'string' || !envId || typeof owner !== 'string' || !owner) throw new Error('登录后才能恢复批量处理');
  return 'batchCarePendingV1:' + encodeURIComponent(envId) + ':' + encodeURIComponent(owner);
}

function sanitize(value, owner) {
  if (!value || value.version !== VERSION || value.owner !== owner || !['tasks', 'care'].includes(value.kind) ||
    typeof value.requestId !== 'string' || !value.requestId || value.requestId.length > 64 ||
    value.requestId.replace(/[\u0000-\u001f\u007f]/g, '').trim() !== value.requestId ||
    typeof value.date !== 'string' || !format.toDate(value.date)) {
    throw new Error('批量恢复信息无法读取，请勿重新发起同一批次。');
  }
  const tasks = batchCare.normalizeTasks(value.tasks);
  if (!Array.isArray(value.results) || value.results.length !== tasks.length) throw new Error('批量恢复进度不完整，请稍后再试。');
  const rows = new Map(value.results.filter(row => row).map(row => [row.key, row]));
  const results = tasks.map(task => {
    const row = rows.get(task.key);
    if (!row || !['pending', 'unknown', 'saved', 'skipped', 'failed'].includes(row.status)) throw new Error('批量恢复进度不完整，请稍后再试。');
    return { key: task.key, status: row.status };
  });
  return { version: VERSION, owner, kind: value.kind, requestId: value.requestId, date: value.date, tasks, results };
}

function read(envId, owner) {
  let value;
  try { value = wx.getStorageSync(key(envId, owner)); }
  catch (error) { throw new Error('无法读取批量恢复进度，请稍后再试。'); }
  if (value === '' || value === undefined || value === null) return null;
  return sanitize(value, owner);
}

function write(envId, owner, value) {
  const clean = sanitize(Object.assign({}, value, { version: VERSION, owner }), owner);
  try { wx.setStorageSync(key(envId, owner), clean); }
  catch (error) { throw new Error('无法保存批量恢复进度，已暂停处理，请检查设备存储后重试。'); }
  return clean;
}

function remove(envId, owner, requestId) {
  const current = read(envId, owner);
  if (!current || current.requestId !== requestId) return;
  try { wx.removeStorageSync(key(envId, owner)); }
  catch (error) { throw new Error('批量处理已完成，但恢复进度未清理，请再次核对进度。'); }
}

module.exports = { read, write, remove };
