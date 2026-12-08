// pages/reminders/reminders.js 提醒总览
const account = require('../../services/account');
const dataApi = require('../../services/data');
const format = require('../../utils/format');
const reminder = require('../../utils/reminder');
const pagination = require('../../utils/pagination');
const { uniqueId } = require('../../utils/id');
const notifications = require('../../services/notifications');
const BATCH_RECOVERY_READ_ERROR = '无法读取保留的批量进度，请重试；确认进度前不会发起新批次。';

const CARE_TYPES = [
  { key: 'water', name: '浇水' },
  { key: 'fertilize', name: '施肥' },
  { key: 'prune', name: '修剪' },
  { key: 'repot', name: '换盆' },
  { key: 'pest', name: '防治病虫害' },
  { key: 'measure', name: '测量' }
];

function accountIdentity() {
  if (typeof account.isAuthorized !== 'function' || typeof account.getSession !== 'function') return null;
  try {
    if (!account.isAuthorized()) return null;
    const session = account.getSession();
    return session && typeof session.openid === 'string' && session.openid ?
      JSON.stringify([session.openid, session.loggedInAt || '', session.expiresAt || '']) : null;
  } catch (error) { return null; }
}

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

function batchCounts(summary) {
  const value = summary || {};
  const saved = count(value.saved);
  const skipped = count(value.skipped);
  const failed = count(value.failed);
  const unknown = count(value.unknown);
  const pending = count(value.pending);
  return { saved, skipped, failed, unknown, pending, confirmed: saved + skipped,
    remaining: failed + unknown + pending, total: count(value.total) || saved + skipped + failed + unknown + pending };
}

function batchTaskRefs(tasks) {
  return (Array.isArray(tasks) ? tasks : []).map(task => ({
    key: task.key, plantId: task.plantId, type: task.type, taskId: task.taskId || ''
  }));
}

function buildTimeGroups(tasks) {
  const today = format.today();
  const definitions = [
    { key: 'manual', label: '手动待办', match: (days, task) => task.type === 'manual' },
    { key: 'overdue-long', label: '逾期 7 天以上', match: days => days <= -7 },
    { key: 'overdue-recent', label: '逾期 1–6 天', match: days => days < 0 && days > -7 },
    { key: 'today', label: '今天到期', match: days => days === 0 },
    { key: 'tomorrow', label: '明天到期', match: days => days === 1 },
    { key: 'future', label: '之后到期', match: days => days > 1 }
  ];
  return definitions.map(group => Object.assign({}, group, {
    items: tasks.filter(task => group.key === 'manual' ? task.type === 'manual' :
      task.type !== 'manual' && group.match(format.diffDays(today, task.due), task))
  })).filter(group => group.items.length);
}

function buildTypeGroups(tasks) {
  return [
    { type: 'water', label: '浇水' },
    { type: 'fertilize', label: '施肥' },
    { type: 'repot', label: '换盆' },
    { type: 'manual', label: '手动任务' }
  ].map(group => Object.assign({}, group, {
    items: tasks.filter(task => task.type === group.type)
  })).filter(group => group.items.length);
}

const definePage = require('../../services/page');

definePage({
  data: {
    sections: [
      { key: 'care', label: '开始养护' },
      { key: 'reminder', label: '养护提醒' },
      { key: 'records', label: '养护记录' }
    ],
    activeSection: 'care',
    tabs: [
      { key: 'all', label: '全部' },
      { key: 'time', label: '按时间' },
      { key: 'plant', label: '按植物' },
      { key: 'type', label: '按类型' }
    ],
    activeView: 'all',
    groups: [],          // 按植物分组
    flatTasks: [],       // 扁平化待办（含逾期）
    timeGroups: [],
    typeGroups: [],
    carePlants: [],
    careRecords: [],
    recordTypes: ['全部类型'].concat(CARE_TYPES.map(item => item.name)),
    recordTypeIndex: 0,
    recordPlants: [{ id: '', name: '全部植物' }],
    recordPlantIndex: 0,
    careFilters: [],
    careFilter: 'all',
    selectedCareCount: 0,
    allCareSelected: false,
    batchSelecting: false,
    selectedTaskCount: 0,
    taskCount: 0,
    batchProgress: '',
    batchProgressPercent: 0,
    pendingBatch: null,
    batchRecoveryError: '',
    overdueCount: 0,
    careHasMore: false,
    reminderHasMore: false,
    recordHasMore: false,
    busy: false,
    guest: false,
    loading: false,
    loadError: '',
    upcomingWindow: false,
    manualTaskPlants: []
  },

  ensurePageState() {
    if (typeof this._alive === 'undefined') this._alive = true;
    if (typeof this._pageEpoch !== 'number') this._pageEpoch = 0;
    if (typeof this._loadVersion !== 'number') this._loadVersion = 0;
  },

  onLoad() {
    this.ensurePageState();
    this._alive = true;
  },

  onHide() {
    this.ensurePageState();
    this._alive = false;
    this._pageEpoch += 1;
    this._loadVersion += 1;
    if (this._batchRun) {
      this._batchRun.release();
      if (this._batchRun.dismissModal) this._batchRun.dismissModal();
    }
  },

  onUnload() {
    this.onHide();
  },

  waitForSession() {
    try {
      const app = typeof getApp === 'function' && getApp();
      return app && app.globalData && app.globalData.sessionReady;
    } catch (error) { return null; }
  },

  pageContext() {
    this.ensurePageState();
    return { epoch: this._pageEpoch, identity: accountIdentity() };
  },

  isContextCurrent(context) {
    return context && context.identity !== null && this._alive && this._pageEpoch === context.epoch &&
      accountIdentity() === context.identity;
  },

  clearPrivateState() {
    this._allTasks = [];
    this._allCarePlants = [];
    this._filteredCarePlants = [];
    this._allCareRecords = [];
    this._filteredCareRecords = [];
    this._selectedTaskKeys = {};
    this._selectedCareIds = {};
    this._plantMeta = {};
    this._taskRequestId = '';
    this._taskRequestDate = '';
    this._careRequestId = '';
    this._careRequestDate = '';
    this._pendingBatchReadFailed = false;
    if (this._alive) this.setData({
      groups: [], flatTasks: [], timeGroups: [], typeGroups: [], carePlants: [], careRecords: [],
      manualTaskPlants: [], careFilters: [], selectedCareCount: 0, allCareSelected: false,
      batchSelecting: false, selectedTaskCount: 0, taskCount: 0, overdueCount: 0,
      careHasMore: false, reminderHasMore: false, recordHasMore: false,
      recordPlants: [{ id: '', name: '全部植物' }], recordPlantIndex: 0, recordTypeIndex: 0,
      pendingBatch: null, batchRecoveryError: '', busy: false, batchProgress: '', batchProgressPercent: 0, loading: false, loadError: ''
    });
  },

  syncPageIdentity(identity) {
    if (typeof this._pageIdentity !== 'undefined' && this._pageIdentity !== identity) {
      if (typeof dataApi.invalidateBundle === 'function') dataApi.invalidateBundle();
      this._pageEpoch += 1;
      this._loadVersion += 1;
      if (this._batchRun) {
        this._batchRun.release();
        if (this._batchRun.dismissModal) this._batchRun.dismissModal();
      }
      this.clearPrivateState();
    }
    this._pageIdentity = identity;
  },

  async onShow() {
    this.ensurePageState();
    this._alive = true;
    this._pageEpoch += 1;
    this._loadVersion += 1;
    this.syncPageIdentity(accountIdentity());
    const epoch = this._pageEpoch;
    this.setData({ busy: false, batchProgress: '', batchProgressPercent: 0 });
    await Promise.resolve(this.waitForSession()).catch(() => {});
    if (!this._alive || this._pageEpoch !== epoch) return;
    const identity = accountIdentity();
    this.syncPageIdentity(identity);
    if (wx.getStorageSync('careUpcomingWindow') === 2) {
      this.setData({ upcomingWindow: true });
      wx.removeStorageSync('careUpcomingWindow');
    }
    const entrySection = wx.getStorageSync('careEntrySection');
    if (entrySection === 'care' || entrySection === 'reminder' || entrySection === 'records') {
      this.setData({ activeSection: entrySection });
      wx.removeStorageSync('careEntrySection');
    }
    const authorized = typeof account.requireLogin !== 'function' || account.requireLogin();
    if (!authorized || identity === null) {
      this.clearPrivateState();
      this.setData({ guest: typeof account.isGuest === 'function' && account.isGuest() });
      return;
    }
    this.setData({ guest: false });
    this.syncPendingBatch();
    return this.load();
  },

  switchView(e) {
    if (this.data.busy) return;
    this.setData({ activeView: e.currentTarget.dataset.key });
  },

  switchSection(e) {
    if (this.data.busy) return;
    this.setData({ activeSection: e.currentTarget.dataset.key });
  },

  async load(options) {
    this.ensurePageState();
    if (!this._alive) return;
    const identity = accountIdentity();
    this.syncPageIdentity(identity);
    if (identity === null) {
      this.clearPrivateState();
      return;
    }
    const context = this.pageContext();
    const version = this._loadVersion += 1;
    const isCurrent = () => this.isContextCurrent(context) && this._loadVersion === version;
    const force = !!options && options.force === true;
    this.setData({ loading: true, loadError: '' });
    let bundle;
    try {
      if (force && typeof dataApi.invalidateBundle === 'function') dataApi.invalidateBundle();
      bundle = await dataApi.loadBundle({ force });
    } catch (error) {
      if (!isCurrent()) return;
      this.setData({ loading: false, loadError: error.message || '读取失败，请重试' });
      return;
    } finally {
      if (this._alive && this._pageEpoch === context.epoch && this._loadVersion === version &&
        accountIdentity() !== context.identity) this.onShow();
    }
    if (!isCurrent()) return;
    const plants = bundle.plants.filter(p => !p.memorialized);
    const manualTaskPlants = plants.filter(plant => plant.status !== '死亡').map(plant => ({
      id: plant.id, name: plant.name, count: (plant.manualTasks || []).filter(task => !task.done).length
    })).filter(plant => plant.count);
    const carePlants = plants
      .filter(p => p.status !== '死亡')
      .map(p => ({
        id: p.id,
        name: p.name,
        photo: p.photos && p.photos[0] || '',
        sub: p.variety || p.planting || '未填品种',
        tags: p.tags || [],
        environmentId: p.environmentId || ''
      }));
    const careFilters = [{ key: 'all', label: '全部' }]
      .concat(bundle.tags.map(tag => ({ key: 'tag:' + tag.id, label: '#' + tag.name })))
      .concat(bundle.envs.map(env => ({ key: 'env:' + env.id, label: env.name })));
    const careRecords = [];
    bundle.plants.forEach(plant => {
      (plant.records || []).forEach(record => {
        careRecords.push({
          id: record.id,
          key: plant.id + '_' + record.id,
          plantId: plant.id,
          plantName: plant.name,
          photo: plant.photos && plant.photos[0] || '',
          type: record.type,
          date: record.date,
          content: record.content || ''
        });
      });
    });
    careRecords.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    const recordPlantIds = {};
    careRecords.forEach(record => { recordPlantIds[record.plantId] = true; });
    const recordPlants = [{ id: '', name: '全部植物' }].concat(
      bundle.plants
        .filter(plant => recordPlantIds[plant.id])
        .map(plant => ({ id: plant.id, name: plant.name }))
    );

    const groups = plants.map(p => {
      const tasks = reminder.plantTasks(p, this.data.upcomingWindow ? { upcomingDays: 2 } : undefined).concat(
        p.status === '死亡' ? [] : (p.manualTasks || []).filter(task => !task.done).map(task => ({
          type: 'manual', taskId: task.id, label: task.title, due: '', dueText: '待完成', cls: 'tag-gray', overdue: false
        }))
      );
      return {
        id: p.id,
        name: p.name,
        photo: p.photos && p.photos[0] || '',
        waterInterval: reminder.waterIntervalFor(p),
        advanceDays: reminder.reminderAdvanceDaysFor(p),
        tasks
      };
    }).filter(g => g.tasks.length > 0);

    let flatTasks = [];
    groups.forEach(g => {
      g.tasks.forEach(t => flatTasks.push({ ...t, key: g.id + '_' + t.type + (t.taskId ? '_' + t.taskId : ''), plantId: g.id, plantName: g.name, photo: g.photo }));
    });
    flatTasks.sort((a, b) => (a.overdue === b.overdue ? (a.due || '9999').localeCompare(b.due || '9999') : a.overdue ? -1 : 1));
    const overdueCount = flatTasks.filter(t => t.overdue).length;

    this._allTasks = flatTasks;
    this._allCarePlants = carePlants;
    this._filteredCarePlants = carePlants;
    this._allCareRecords = careRecords;
    this._filteredCareRecords = careRecords;
    this._selectedCareIds = {};
    const retained = options && options.taskSelection || this._selectedTaskKeys || {};
    this._selectedTaskKeys = {};
    flatTasks.forEach(task => { if (retained[task.key]) this._selectedTaskKeys[task.key] = true; });
    const careRetained = options && options.careSelection || {};
    carePlants.forEach(plant => { if (careRetained[plant.id]) this._selectedCareIds[plant.id] = true; });
    this._plantMeta = {};
    groups.forEach(group => { this._plantMeta[group.id] = group; });
    this.setData({
      loading: false,
      loadError: '',
      overdueCount,
      manualTaskPlants,
      careFilters,
      careFilter: 'all',
      selectedCareCount: Object.keys(this._selectedCareIds).length,
      allCareSelected: false,
      selectedTaskCount: Object.keys(this._selectedTaskKeys).length,
      taskCount: flatTasks.length,
      recordPlants,
      recordTypeIndex: 0,
      recordPlantIndex: 0
    });
    this.renderTaskPage(1);
    this.renderCarePage(1);
    this.renderRecordPage(1);
    this.syncPendingBatch();
  },

  retryLoad() {
    return this.load({ force: true });
  },

  renderTaskPage(pageNumber) {
    const page = pagination.slice(this._allTasks, pageNumber);
    const items = page.items.map(task => Object.assign({}, task, { selected: !!(this._selectedTaskKeys || {})[task.key] }));
    const byPlant = {};
    items.forEach(task => {
      if (!byPlant[task.plantId]) {
        const meta = this._plantMeta[task.plantId];
        byPlant[task.plantId] = Object.assign({}, meta, { tasks: [] });
      }
      byPlant[task.plantId].tasks.push(task);
    });
    this.setData({
      flatTasks: items,
      groups: Object.keys(byPlant).map(id => byPlant[id]),
      timeGroups: buildTimeGroups(items),
      typeGroups: buildTypeGroups(items),
      reminderHasMore: page.hasMore
    });
  },

  renderCarePage(pageNumber) {
    const page = pagination.slice(this._filteredCarePlants, pageNumber);
    const selected = this._selectedCareIds || {};
    this.setData({
      carePlants: page.items.map(item => Object.assign({}, item, { selected: !!selected[item.id] })),
      careHasMore: page.hasMore
    });
  },

  selectCareFilter(e) {
    if (this.data.busy) return;
    const key = e.currentTarget.dataset.key;
    this._selectedCareIds = {};
    if (key.indexOf('tag:') === 0) {
      const id = key.slice(4);
      this._filteredCarePlants = this._allCarePlants.filter(item => item.tags.indexOf(id) >= 0);
    } else if (key.indexOf('env:') === 0) {
      const id = key.slice(4);
      this._filteredCarePlants = this._allCarePlants.filter(item => item.environmentId === id);
    } else {
      this._filteredCarePlants = this._allCarePlants;
    }
    this.setData({ careFilter: key, selectedCareCount: 0, allCareSelected: false });
    this.renderCarePage(1);
  },

  toggleCareSelection(e) {
    if (this.data.busy) return;
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    if (this._selectedCareIds[id]) delete this._selectedCareIds[id];
    else this._selectedCareIds[id] = true;
    const source = this._filteredCarePlants || [];
    this.setData({
      selectedCareCount: Object.keys(this._selectedCareIds).length,
      allCareSelected: source.length > 0 && source.every(item => this._selectedCareIds[item.id]),
      carePlants: this.data.carePlants.map(item =>
        item.id === id ? Object.assign({}, item, { selected: !item.selected }) : item
      )
    });
  },

  selectAllCare() {
    if (this.data.busy) return;
    const source = this._filteredCarePlants || [];
    const allSelected = source.length && source.every(item => this._selectedCareIds[item.id]);
    this._selectedCareIds = {};
    if (!allSelected) source.forEach(item => { this._selectedCareIds[item.id] = true; });
    this.setData({
      selectedCareCount: Object.keys(this._selectedCareIds).length,
      allCareSelected: !allSelected && source.length > 0
    });
    this.renderCarePage(Math.max(1, Math.ceil(this.data.carePlants.length / pagination.PAGE_SIZE)));
  },

  toggleBatchSelection() {
    if (this.data.busy) return;
    this._selectedTaskKeys = {};
    this.setData({ batchSelecting: !this.data.batchSelecting, selectedTaskCount: 0 });
    this.refreshTaskSelection();
  },

  refreshTaskSelection() {
    this.setData({ selectedTaskCount: Object.keys(this._selectedTaskKeys || {}).length });
    this.renderTaskPage(Math.max(1, Math.ceil(this.data.flatTasks.length / pagination.PAGE_SIZE)));
  },

  toggleTaskSelection(e) {
    if (this.data.busy) return;
    const key = e.detail && e.detail.key || e.currentTarget.dataset.key;
    if (!(this._allTasks || []).some(task => task.key === key)) return;
    this._selectedTaskKeys = this._selectedTaskKeys || {};
    if (this._selectedTaskKeys[key]) delete this._selectedTaskKeys[key];
    else this._selectedTaskKeys[key] = true;
    this.refreshTaskSelection();
  },

  selectTaskScope(e) {
    if (this.data.busy) return;
    const scope = e.currentTarget.dataset.scope;
    this._selectedTaskKeys = {};
    const today = format.today();
    (this._allTasks || []).forEach(task => {
      if (scope === 'all' || scope === 'due' && (task.type === 'manual' || task.due <= today)) this._selectedTaskKeys[task.key] = true;
    });
    this.refreshTaskSelection();
  },

  completeTaskGroup(e) {
    const { type, time, plant } = e.currentTarget.dataset;
    let tasks = this._allTasks || [];
    if (type) tasks = tasks.filter(task => task.type === type);
    if (plant) tasks = tasks.filter(task => task.plantId === plant);
    if (time) tasks = (buildTimeGroups(tasks).find(group => group.key === time) || { items: [] }).items;
    this.confirmBatchTasks(tasks);
  },

  completeSelectedTasks() {
    this.confirmBatchTasks((this._allTasks || []).filter(task => (this._selectedTaskKeys || {})[task.key]));
  },

  getPendingBatch() {
    this._pendingBatchReadFailed = false;
    if (accountIdentity() === null || typeof dataApi.getPendingCareBatch !== 'function') return null;
    try {
      return dataApi.getPendingCareBatch() || null;
    } catch (error) {
      this._pendingBatchReadFailed = true;
      return null;
    }
  },

  syncPendingBatch() {
    this.ensurePageState();
    if (!this._alive || accountIdentity() === null) return null;
    const context = this.pageContext();
    let summary;
    let pendingBatch;
    try {
      summary = this.getPendingBatch();
      pendingBatch = summary ? Object.assign({ kind: summary.kind, requestId: summary.requestId, date: summary.date }, batchCounts(summary)) : null;
    } catch (error) {
      this._pendingBatchReadFailed = true;
    }
    if (!this.isContextCurrent(context)) return null;
    if (this._pendingBatchReadFailed) {
      this.setData({ pendingBatch: null, batchRecoveryError: BATCH_RECOVERY_READ_ERROR });
      return null;
    }
    if (typeof dataApi.getPendingCareBatch === 'function') {
      this._taskRequestId = summary && summary.kind === 'tasks' ? summary.requestId : '';
      this._taskRequestDate = summary && summary.kind === 'tasks' ? summary.date : '';
      this._careRequestId = summary && summary.kind === 'care' ? summary.requestId : '';
      this._careRequestDate = summary && summary.kind === 'care' ? summary.date : '';
    }
    this.setData({ pendingBatch, batchRecoveryError: '' });
    return summary;
  },

  retryPendingBatch() {
    const context = this.pageContext();
    if (!this.isContextCurrent(context) || this.data.busy) return;
    this.syncPendingBatch();
  },

  hasActiveBatch() {
    return this._batchRun && this._batchRun.context.identity === accountIdentity();
  },

  guardNewBatch() {
    const context = this.pageContext();
    if (!this.isContextCurrent(context)) return false;
    if (this.hasActiveBatch()) {
      wx.showToast({ title: '上一批仍在处理，请稍后核对进度。', icon: 'none' });
      return false;
    }
    const wasPending = !!this.data.pendingBatch;
    const pending = this.syncPendingBatch();
    if (!this.isContextCurrent(context)) return false;
    if (this.data.batchRecoveryError) {
      wx.showToast({ title: '请先重试读取批量进度。', icon: 'none' });
      return false;
    }
    if (pending) {
      wx.showToast({ title: '还有待确认的批次，请先核对进度或继续完成。', icon: 'none' });
      return false;
    }
    if (wasPending) {
      this.load({ force: true });
      wx.showToast({ title: '批次状态已变化，请刷新后重新选择。', icon: 'none' });
      return false;
    }
    return true;
  },

  batchOptions(run, kind) {
    return {
      kind,
      shouldContinue: () => this.isContextCurrent(run.context) && this._batchRun === run,
      onProgress: progress => {
        if (!this.isContextCurrent(run.context) || this._batchRun !== run) return;
        const counts = batchCounts(progress);
        const total = count(progress.total);
        const checking = progress.phase === 'checking';
        this.syncPendingBatch();
        this.setData({
          batchProgress: (checking ? '正在核对' : '正在记录') + '，已确认 ' + counts.confirmed + ' / ' + total +
            ' 项' + (counts.unknown ? '，' + counts.unknown + ' 项待确认' : ''),
          batchProgressPercent: total ? Math.min(100, Math.round(counts.confirmed * 100 / total)) : 0
        });
      }
    };
  },

  showBatchModal(run, options) {
    if (!this.isContextCurrent(run.context) || this._batchRun !== run) return Promise.resolve();
    return new Promise(resolve => {
      let settled = false;
      const dismiss = () => {
        if (settled) return;
        settled = true;
        run.dismissModal = null;
        resolve();
      };
      run.dismissModal = dismiss;
      wx.showModal(Object.assign({}, options, { showCancel: false, success: dismiss, fail: dismiss }));
    });
  },

  batchOutcome(result, kind, checking) {
    const counts = batchCounts(result);
    if (!result) return {
      title: '批次状态已更新',
      content: '当前没有待恢复的批量记录，养护列表将重新读取。'
    };
    if (checking) return {
      title: '进度已核对',
      content: result ? '已确认 ' + counts.confirmed + ' 项，' + counts.unknown + ' 项待确认，' + counts.pending +
        ' 项未处理' + (counts.failed ? '，' + counts.failed + ' 项需重试' : '') +
        '。核对不会新增养护记录。' + (result.message ? '提示：' + result.message : '') :
        '当前没有待恢复的批量记录，养护列表将重新读取。'
    };
    const unit = kind === 'care' ? ' 株' : ' 项';
    const confirmed = (kind === 'care' ? '已记录 ' : '已完成 ') + counts.saved + unit +
      (counts.skipped ? '，' + counts.skipped + unit + '已失效，未作更改' : '');
    if (counts.unknown || counts.pending) return {
      title: '批量进度已保留',
      content: confirmed + '，' + counts.unknown + ' 项待确认，' + counts.pending + ' 项尚未处理' +
        (counts.failed ? '，' + counts.failed + ' 项需重试' : '') +
        '。原批次和日期已保留，请先核对进度再继续。' + (result && result.message ? '提示：' + result.message : '')
    };
    return {
      title: counts.failed ? (counts.confirmed ? (kind === 'care' ? '部分植物未记录' : '部分事项未完成') :
        (kind === 'care' ? '批量养护失败' : '批量完成失败')) : (kind === 'care' ? '养护已记录' : '批量处理完成'),
      content: confirmed + (counts.failed ? '，' + counts.failed + unit + '失败，已保留勾选。原因：' +
        (result && result.message || '处理失败，请稍后重试。') : '。')
    };
  },

  batchSelections(result, kind, tasks) {
    const rows = result && Array.isArray(result.results) ? result.results : [];
    const selected = {};
    if (result) batchTaskRefs(tasks).forEach(task => {
      const row = rows.find(item => item && item.key === task.key);
      if (!row || !['saved', 'skipped'].includes(row.status)) selected[kind === 'care' ? task.plantId : task.key] = true;
    });
    if (kind === 'care') return { careSelection: selected };
    this._selectedTaskKeys = selected;
    this.setData({ batchSelecting: !!Object.keys(selected).length, selectedTaskCount: Object.keys(selected).length });
    return { taskSelection: selected };
  },

  async executeBatch(kind, tasks, work, checking) {
    const context = this.pageContext();
    if (!this.isContextCurrent(context) || this.data.busy || this.hasActiveBatch()) return;
    const releaseNotices = notifications.suspend();
    let released = false;
    const run = { context, release: () => {
      if (released) return;
      released = true;
      releaseNotices();
    } };
    this._batchRun = run;
    this.setData({ busy: true, batchProgress: checking ? '正在核对原批次进度' : '正在保存批量进度', batchProgressPercent: 0 });
    wx.showLoading({ title: checking ? '核对中' : '批量记录中', mask: true });
    try {
      const result = await work(this.batchOptions(run, kind));
      if (!this.isContextCurrent(context) || this._batchRun !== run) return result;
      this.syncPendingBatch();
      const selections = this.batchSelections(result, kind, result && result.tasks || tasks);
      if (!batchCounts(result).remaining) {
        if (kind === 'care') { this._careRequestId = ''; this._careRequestDate = ''; }
        else { this._taskRequestId = ''; this._taskRequestDate = ''; }
      }
      wx.hideLoading();
      await this.showBatchModal(run, this.batchOutcome(result, kind, checking));
      if (!this.isContextCurrent(context) || this._batchRun !== run) return result;
      await this.load(Object.assign({ force: true }, selections));
      return result;
    } catch (error) {
      if (!this.isContextCurrent(context) || this._batchRun !== run) return;
      const pending = this.syncPendingBatch();
      wx.hideLoading();
      if (this.data.batchRecoveryError) wx.showToast({ title: '请先重试读取批量进度。', icon: 'none' });
      else if (pending) await this.showBatchModal(run, this.batchOutcome(Object.assign({}, pending, { message: error.message || '' }), kind, checking));
      else wx.showToast({ title: error.message || '处理失败，请稍后重试', icon: 'none' });
      if (this.isContextCurrent(context) && this._batchRun === run) {
        const selections = pending ? this.batchSelections(pending, kind, pending.tasks || tasks) : {};
        await this.load(Object.assign({ force: true }, selections));
      }
    } finally {
      run.release();
      if (this._batchRun === run) this._batchRun = null;
      if (this.isContextCurrent(context)) {
        wx.hideLoading();
        this.setData({ busy: false, batchProgress: '', batchProgressPercent: 0 });
        this.syncPendingBatch();
      } else if (this._alive && this._pageEpoch === context.epoch && accountIdentity() !== context.identity) this.onShow();
    }
  },

  async checkPendingBatch() {
    const context = this.pageContext();
    if (!this.isContextCurrent(context) || this.data.busy || this.data.loading) return;
    if (this.hasActiveBatch()) {
      wx.showToast({ title: '上一批仍在处理，请稍后核对进度。', icon: 'none' });
      return;
    }
    const pending = this.syncPendingBatch();
    if (!this.isContextCurrent(context) || this.data.batchRecoveryError) return;
    if (!pending) return this.load({ force: true });
    if (typeof dataApi.inspectPendingCareBatch !== 'function') return;
    return this.executeBatch(pending.kind, batchTaskRefs(pending.tasks), options => dataApi.inspectPendingCareBatch(options), true);
  },

  resumePendingBatch() {
    const context = this.pageContext();
    if (!this.isContextCurrent(context) || this.data.busy || this.data.loading) return;
    if (this.hasActiveBatch()) {
      wx.showToast({ title: '上一批仍在处理，请稍后核对进度。', icon: 'none' });
      return;
    }
    const pending = this.syncPendingBatch();
    if (!this.isContextCurrent(context) || this.data.batchRecoveryError) return;
    if (!pending) return this.load({ force: true });
    if (typeof dataApi.resumeCareBatch !== 'function') return;
    const counts = batchCounts(pending);
    if (!counts.remaining) {
      wx.showToast({ title: '本批已确认，请核对进度完成清理。', icon: 'none' });
      return;
    }
    wx.showModal({
      title: '继续原批次',
      content: '继续处理原批次的 ' + counts.remaining + ' 项，养护记录日期仍为 ' + pending.date +
        '。尚未确认的请求会先核对，已完成的事项不会重复记录。',
      confirmText: '继续完成', confirmColor: '#2e7d5b',
      success: res => {
        if (!res.confirm || !this.isContextCurrent(context) || this.data.busy || this.hasActiveBatch()) return;
        const current = this.syncPendingBatch();
        if (!this.isContextCurrent(context) || this.data.batchRecoveryError || !current ||
          current.requestId !== pending.requestId || current.date !== pending.date || current.kind !== pending.kind) return;
        return this.executeBatch(current.kind, batchTaskRefs(current.tasks), options => dataApi.resumeCareBatch(options), false);
      }
    });
  },

  confirmBatchTasks(tasks) {
    if (this.data.busy || this.data.loading || this.data.loadError || !this.guardNewBatch() || !tasks.length) return;
    const context = this.pageContext();
    const future = tasks.filter(task => task.due > format.today()).length;
    const counts = {};
    tasks.forEach(task => { const name = reminder.CARE_TYPE_NAME[task.type] || '手动任务'; counts[name] = (counts[name] || 0) + 1; });
    wx.showModal({
      title: '批量完成 ' + tasks.length + ' 项',
      content: Object.keys(counts).map(name => name + ' ' + counts[name] + ' 项').join('、') +
        '。仅在实际完成后确认，养护记录会记在今天。' + (future ? '其中 ' + future + ' 项尚未到期，将提前完成。' : ''),
      confirmText: '确认完成', confirmColor: '#2e7d5b',
      success: res => { if (res.confirm && this.isContextCurrent(context)) return this.runBatchTasks(tasks); }
    });
  },

  async runBatchTasks(tasks) {
    if (this.data.busy || this.data.loading || this.data.loadError || !this.guardNewBatch() || !tasks.length) return;
    this._taskRequestId = this._taskRequestId || uniqueId('care');
    this._taskRequestDate = this._taskRequestDate || format.today();
    const requestId = this._taskRequestId;
    const date = this._taskRequestDate;
    const refs = batchTaskRefs(tasks);
    return this.executeBatch('tasks', refs, options => dataApi.completeCareTasks(refs, Object.assign(options, { requestId, date })), false);
  },

  renderRecordPage(pageNumber) {
    const page = pagination.slice(this._filteredCareRecords, pageNumber);
    this.setData({ careRecords: page.items, recordHasMore: page.hasMore });
  },

  filterCareRecords() {
    const type = this.data.recordTypeIndex
      ? this.data.recordTypes[this.data.recordTypeIndex]
      : '';
    const plant = this.data.recordPlants[this.data.recordPlantIndex] || { id: '' };
    this._filteredCareRecords = (this._allCareRecords || []).filter(record =>
      (!type || record.type === type) && (!plant.id || record.plantId === plant.id)
    );
    this.renderRecordPage(1);
  },

  onRecordType(e) {
    this.setData({ recordTypeIndex: Number(e.detail.value) });
    this.filterCareRecords();
  },

  onRecordPlant(e) {
    this.setData({ recordPlantIndex: Number(e.detail.value) });
    this.filterCareRecords();
  },

  onReachBottom() {
    if (this.data.activeSection === 'care' && this.data.careHasMore) {
      this.renderCarePage(Math.floor(this.data.carePlants.length / pagination.PAGE_SIZE) + 1);
    } else if (this.data.activeSection === 'reminder' && this.data.reminderHasMore) {
      this.renderTaskPage(Math.floor(this.data.flatTasks.length / pagination.PAGE_SIZE) + 1);
    } else if (this.data.activeSection === 'records' && this.data.recordHasMore) {
      this.renderRecordPage(Math.floor(this.data.careRecords.length / pagination.PAGE_SIZE) + 1);
    }
  },

  goDetail(e) {
    const id = (e.detail && e.detail.id) || e.currentTarget.dataset.id;
    wx.navigateTo({ url: '/pages/plant-detail/plant-detail?id=' + id });
  },

  // 完成提醒：跳转到该植物快速记一笔
  async completeTask(e) {
    if (this.data.busy || this.data.loading || this.data.loadError) return;
    const id = (e.detail && e.detail.id) || e.currentTarget.dataset.id;
    const type = (e.detail && e.detail.type) || e.currentTarget.dataset.type;
    if (type === 'manual') {
      const taskId = e.detail && e.detail.taskId || e.currentTarget.dataset.taskId;
      this.setData({ busy: true });
      try {
        await dataApi.setManualTask(id, taskId, true);
        await this.load();
      } catch (error) {
        wx.showToast({ title: error.message || '完成失败，请重试', icon: 'none' });
      } finally { this.setData({ busy: false }); }
      return;
    }
    const typeName = { water: '浇水', fertilize: '施肥', repot: '换盆' }[type] || '浇水';
    wx.navigateTo({
      url: '/pages/note-edit/note-edit?plantId=' + encodeURIComponent(id) + '&type=' + encodeURIComponent(typeName)
    });
  },

  usePlantWindow() {
    this.setData({ upcomingWindow: false });
    this.load();
  },

  goManualTasks(e) {
    wx.navigateTo({ url: '/pages/manual-tasks/manual-tasks?plantId=' + encodeURIComponent(e.currentTarget.dataset.id) });
  },

  // 一键忽略：延后一个周期，不永久消失
  async ignoreTask(e) {
    if (this.data.busy) return;
    const id = (e.detail && e.detail.id) || e.currentTarget.dataset.id;
    const type = (e.detail && e.detail.type) || e.currentTarget.dataset.type;
    if (!id || !type) return;
    let bundle;
    try {
      bundle = await dataApi.loadBundle();
    } catch (error) {
      wx.showToast({ title: error.message || '读取失败', icon: 'none' });
      return;
    }
    const plant = bundle.plants.find(item => item.id === id);
    if (!plant) {
      wx.showToast({ title: '植物不存在', icon: 'none' });
      return;
    }
    const label = reminder.CARE_TYPE_NAME[type] || type;
    this.setData({ busy: true });
    wx.showLoading({ title: '忽略中', mask: true });
    try {
      await dataApi.ignoreReminder(plant, type);
      wx.showToast({ title: label + '已延后一周期', icon: 'success' });
      this.load();
    } catch (error) {
      wx.showToast({ title: error.message || '忽略失败，请重试', icon: 'none' });
    } finally {
      wx.hideLoading();
      this.setData({ busy: false });
    }
  },

  deleteRecord(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.showModal({
      title: '删除养护记录',
      content: '删除后会按该植物最新记录重算提醒，确定吗？',
      confirmText: '删除',
      confirmColor: '#c0554f',
      success: async (res) => {
        if (!res.confirm) return;
        wx.showLoading({ title: '删除中', mask: true });
        try {
          await dataApi.deleteRecord(id);
          wx.showToast({ title: '已删除', icon: 'success' });
          this.load();
        } catch (error) {
          wx.showToast({ title: error.message || '删除失败，请重试', icon: 'none' });
        } finally {
          wx.hideLoading();
        }
      }
    });
  },

  startCare(e) {
    const id = e.currentTarget.dataset.id;
    wx.navigateTo({ url: '/pages/note-edit/note-edit?plantId=' + encodeURIComponent(id) });
  },

  batchCare() {
    if (this.data.busy || this.data.loading || this.data.loadError || !this.guardNewBatch()) return;
    const context = this.pageContext();
    const targets = (this._allCarePlants || []).filter(item => this._selectedCareIds[item.id]);
    if (!targets.length) {
      wx.showToast({ title: '请先选择植物', icon: 'none' });
      return;
    }
    wx.showActionSheet({
      itemList: CARE_TYPES.map(item => item.name),
      success: (res) => {
        if (!this.isContextCurrent(context)) return;
        const type = CARE_TYPES[res.tapIndex];
        if (!type) return;
        wx.showModal({
          title: '批量' + type.name,
          content: '为已选择的 ' + targets.length + ' 株植物记录今天的' + type.name + '？',
          confirmText: '确认养护',
          confirmColor: '#2e7d5b',
          success: async (modal) => {
            if (!modal.confirm || !this.isContextCurrent(context) || this.data.busy || this.data.loading ||
              this.data.loadError || !this.guardNewBatch()) return;
            this._careRequestId = this._careRequestId || uniqueId('care');
            this._careRequestDate = this._careRequestDate || format.today();
            const ids = targets.map(item => item.id);
            const requestId = this._careRequestId;
            const date = this._careRequestDate;
            const refs = ids.map(id => ({ key: id + '_' + type.name, plantId: id, type: type.name }));
            return this.executeBatch('care', refs, options => dataApi.batchCare(ids, type.name,
              Object.assign(options, { requestId, date })), false);
          }
        });
      }
    });
  },

  editRecord(e) {
    const { id, plantId } = e.currentTarget.dataset;
    wx.navigateTo({
      url: '/pages/note-edit/note-edit?plantId=' + encodeURIComponent(plantId)
        + '&recordId=' + encodeURIComponent(id)
    });
  }
});
