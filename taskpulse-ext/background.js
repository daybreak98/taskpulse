// Manifest V3 service worker. Collection stays in one DataAgent tab.
importScripts("config.js", "state.js", "ui-rules.js", "surface-worker.js", "return-worker.js");

const web = globalThis.TaskPulseWeb;
const rules = globalThis.TaskPulseState;
const ui = globalThis.TaskPulseUI;
const RECENT_DA_TABS_KEY = "tp-web-recent-da-tabs-v1";
const RECENT_DA_LIMIT = 16;
let recentDaLane = Promise.resolve();
const ALARM = "tp-web-sync";
const REPLY_NOTICE = "tp-reply:";
const LOCAL_NOTICE = "tp-local:";
const SNOOZE_ALARM = "tp-snooze:";
const closeTickets = new Map();
const deliveryReceipts = new Set();
const contentFiles = chrome.runtime.getManifest().content_scripts[0].js;
// One navigation job per exact reply; different revisions never share a result.
const opening = new Map();
let navigationLane = Promise.resolve();
const jumpTabs = new Map();
const JUMP_KEY = "tp-web-jump-tabs-v1";
const jumpReady = chrome.storage.session.get(JUMP_KEY).then(items => {
  for (const [tabId, saved] of Object.entries(items[JUMP_KEY] || {})) {
    const guard = typeof saved === "string" ? { cid: saved } : saved;
    if (Number.isInteger(Number(tabId)) && web.id(guard?.cid)) jumpTabs.set(Number(tabId), guard);
  }
}).catch(() => {});
let jumpLane = Promise.resolve();
let focusEpoch = 0;
function persistJumps() {
  const snapshot = Object.fromEntries(jumpTabs);
  const result = jumpLane.then(() => chrome.storage.session.set({ [JUMP_KEY]: snapshot }));
  jumpLane = result.catch(() => {});
  return result;
}
async function rememberJump(tabId, guard) {
  await jumpReady;
  jumpTabs.set(tabId, guard);
  await persistJumps();
}
async function forgetJump(tabId, protectOpening = false, expectedToken) {
  await jumpReady;
  const guard = jumpTabs.get(tabId);
  if (!guard || protectOpening && opening.has(guard.cid) ||
      expectedToken !== undefined && guard.token !== expectedToken) return false;
  jumpTabs.delete(tabId);
  await persistJumps().catch(() => {});
  return true;
}

// Failed or abandoned navigation must not leave a new guard on an inactive
// tab. If it may actually have landed, keep the guard until a genuine visit.
async function abandonJump(tabId, guard, previous) {
  const actual = await chrome.tabs.get(tabId).catch(() => null);
  if (actual?.active && (web.conversationId(actual.url) === guard.cid ||
      web.conversationId(actual.pendingUrl) === guard.cid)) return;
  if (jumpTabs.get(tabId)?.token !== guard.token) return;
  if (previous) await rememberJump(tabId, previous);
  else await forgetJump(tabId, false, guard.token);
}

const info = error => console.warn("TaskPulse:", error?.message ?? error);
let lane = Promise.resolve();
function serialize(work) {
  const result = lane.then(work);
  lane = result.catch(info);
  return result;
}

async function getState() {
  return (await chrome.storage.local.get(web.keys.state))[web.keys.state] ?? rules.blank();
}

function saveState(state) {
  return chrome.storage.local.set({ [web.keys.state]: state });
}

async function getLeader() {
  return (await chrome.storage.session.get(web.keys.leader))[web.keys.leader];
}

const isPage = tab => web.conversationPage(tab?.url) !== null;
const isUsable = tab => !!tab?.url && tab.status === "complete" &&
  (!tab.pendingUrl || tab.pendingUrl === tab.url) && !tab.discarded && !tab.frozen;
const isReady = tab => isPage(tab) && isUsable(tab);
const pages = () => chrome.tabs.query({ url: web.match });

function normalizeRecentDaTabs(value) {
  const raw = value && typeof value === "object" ? value : {};
  const ids = list => Array.isArray(list) ? [...new Set(list.filter(id =>
    Number.isSafeInteger(id) && id > 0))].slice(0, RECENT_DA_LIMIT) : [];
  const windows = {};
  if (raw.windows && typeof raw.windows === "object" && !Array.isArray(raw.windows)) {
    for (const [key, list] of Object.entries(raw.windows)) {
      if (!/^[1-9]\d*$/.test(key)) continue;
      const clean = ids(list);
      if (clean.length) windows[key] = clean;
    }
  }
  return {
    focusedWindowId: Number.isSafeInteger(raw.focusedWindowId) && raw.focusedWindowId > 0 ? raw.focusedWindowId : 0,
    global: ids(raw.global),
    windows
  };
}

async function getRecentDaTabs() {
  const saved = await chrome.storage.session.get(RECENT_DA_TABS_KEY).catch(() => null);
  return normalizeRecentDaTabs(saved?.[RECENT_DA_TABS_KEY]);
}

function mutateRecentDaTabs(mutator) {
  const result = recentDaLane.then(async () => {
    const state = await getRecentDaTabs();
    await mutator(state);
    await chrome.storage.session.set({ [RECENT_DA_TABS_KEY]: normalizeRecentDaTabs(state) });
  });
  recentDaLane = result.catch(info);
  return result;
}

async function rememberRecentDaTab(tab) {
  if (!isReady(tab)) return false;
  const id = tab.id, windowId = tab.windowId;
  if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(windowId) || windowId <= 0) return false;
  await mutateRecentDaTabs(state => {
    const front = (list, value) => [value, ...(list || []).filter(item => item !== value)].slice(0, RECENT_DA_LIMIT);
    state.global = front(state.global, id);
    state.windows[String(windowId)] = front(state.windows[String(windowId)], id);
  });
  return true;
}

async function forgetRecentDaTab(tabId) {
  if (!Number.isSafeInteger(tabId) || tabId <= 0) return;
  await mutateRecentDaTabs(state => {
    state.global = state.global.filter(id => id !== tabId);
    for (const key of Object.keys(state.windows)) {
      state.windows[key] = state.windows[key].filter(id => id !== tabId);
      if (!state.windows[key].length) delete state.windows[key];
    }
  });
}

async function setRecentFocusedWindow(windowId) {
  if (!Number.isSafeInteger(windowId) || windowId <= 0) return;
  await mutateRecentDaTabs(state => { state.focusedWindowId = windowId; });
}

async function getOpenMode() {
  const saved = await chrome.storage.local.get(ui.keys.openMode).catch(() => null);
  return ui.openMode(saved?.[ui.keys.openMode]);
}

function reusableDataAgentTab(tab) {
  return isReady(tab) && tab.audible !== true && !jumpTabs.has(tab.id) &&
    !opening.has(web.conversationId(tab.url));
}

async function pickRecentDataAgentTab() {
  await jumpReady;
  const [available, recent, focused] = await Promise.all([
    pages(), getRecentDaTabs(), chrome.windows.getLastFocused({}).catch(() => null)
  ]);
  const candidates = available.filter(isReady);
  const byId = new Map(candidates.map(tab => [tab.id, tab]));
  const ordered = [], seen = new Set();
  const push = tab => {
    if (!tab || seen.has(tab.id) || !reusableDataAgentTab(tab)) return;
    seen.add(tab.id);
    ordered.push(tab);
  };
  // 1. The active DataAgent tab in the currently focused window.
  const preferredWindowId = focused?.focused && Number.isSafeInteger(focused.id) ?
    focused.id : recent.focusedWindowId;
  if (Number.isSafeInteger(preferredWindowId) && preferredWindowId > 0) {
    if (focused?.focused && focused.id === preferredWindowId) {
      const [active] = await chrome.tabs.query({ active: true, windowId: preferredWindowId }).catch(() => []);
      const actual = active && await chrome.tabs.get(active.id).catch(() => null);
      if (actual?.windowId === preferredWindowId && actual.active) push(actual);
    }
    // 2. The most recently activated DataAgent tab in that window.
    for (const id of recent.windows[String(preferredWindowId)] || []) push(byId.get(id));
  }
  // 3. Global MRU, then Chrome's lastAccessed timestamp after a full restart
  // (storage.session is cleared by browser restart).
  for (const id of recent.global) push(byId.get(id));
  candidates.sort((a, b) => (Number(b.lastAccessed) || 0) - (Number(a.lastAccessed) || 0) ||
    Number(b.active) - Number(a.active) || b.id - a.id);
  for (const tab of candidates) push(tab);
  // Prune closed/out-of-scope IDs without changing the MRU order of survivors.
  const valid = new Set(candidates.map(tab => tab.id));
  if (recent.global.some(id => !valid.has(id)) ||
      Object.values(recent.windows).some(list => list.some(id => !valid.has(id)))) {
    await mutateRecentDaTabs(state => {
      state.global = state.global.filter(id => valid.has(id));
      for (const key of Object.keys(state.windows)) {
        state.windows[key] = state.windows[key].filter(id => valid.has(id));
        if (!state.windows[key].length) delete state.windows[key];
      }
    });
  }
  return ordered[0] || null;
}

async function signal(tabId, message) {
  let timeout;
  try {
    return await Promise.race([
      chrome.tabs.sendMessage(tabId, message, { frameId: 0 }).catch(() => null),
      new Promise(resolve => { timeout = setTimeout(resolve, 750, null); })
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function probe(tab) {
  const answer = await signal(tab.id, { kind: "tp.probe" });
  if (answer?.pageId) return answer;
  const actual = await chrome.tabs.get(tab.id).catch(() => null);
  if (!isReady(actual)) return null;
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: contentFiles });
    return await signal(tab.id, { kind: "tp.probe" });
  } catch {
    return null;
  }
}

async function markSourceUnavailable() {
  const state = await getState();
  if (!state.sourceUnavailable) {
    state.sourceUnavailable = true;
    state.revalidateAfter = Math.max(state.revalidateAfter || 0, Date.now());
    await saveState(state);
    await updateBadge(state);
    await syncLocalAlerts(state);
  }
}

async function syncLeader({ install = false, nudge = false } = {}) {
  const old = await getLeader();
  const candidates = (await pages()).filter(isReady);
  if (install) {
    await Promise.allSettled(candidates.map(tab =>
      chrome.scripting.executeScript({ target: { tabId: tab.id }, files: contentFiles })
    ));
  }

  const current = candidates.find(tab => tab.id === old?.tabId);
  const state = await getState();
  const lastProgress = Math.max(old?.since || 0, Math.min(state.at || 0, state.listAt || 0));
  // A content script can answer a probe while its background timers have
  // stopped producing usable data. Prefer another ready page only once the
  // existing source-stale window is exceeded; healthy sources never churn.
  const stalled = Boolean(current && candidates.some(tab => tab.id !== current.id) &&
    !(state.pressureUntil > Date.now()) && Date.now() - lastProgress > web.timing.sourceStale);
  if (current && !stalled) {
    const answer = await probe(current);
    if (answer?.pageId === old.pageId) {
      if (answer.lease !== old.lease) {
        const restored = await signal(old.tabId, { kind: "tp.role", pageId: old.pageId, lease: old.lease });
        if (restored?.pageId === old.pageId) return;
      } else {
        if (nudge) await signal(old.tabId, { kind: "tp.nudge", pageId: old.pageId });
        return;
      }
    }
  }

  candidates.sort((a, b) =>
    (stalled ? Number(a.id === current.id) - Number(b.id === current.id) : 0) ||
    Number(b.active) - Number(a.active));
  // Fence cached evidence before granting any replacement lease.
  await markSourceUnavailable();
  for (const tab of candidates) {
    const answer = await probe(tab);
    if (!answer?.pageId) continue;
    const next = { tabId: tab.id, pageId: answer.pageId, lease: crypto.randomUUID(), since: Date.now() };
    await chrome.storage.session.set({ [web.keys.leader]: next });
    if (old) await signal(old.tabId, { kind: "tp.role", pageId: old.pageId, lease: "" });
    const accepted = await signal(tab.id, { kind: "tp.role", pageId: next.pageId, lease: next.lease });
    if (accepted?.pageId === next.pageId) return;
    // A timed-out role response may still have started a collector.
    await signal(tab.id, { kind: "tp.role", pageId: next.pageId, lease: "" });
  }
  await chrome.storage.session.remove(web.keys.leader);
  if (old) await signal(old.tabId, { kind: "tp.role", pageId: old.pageId, lease: "" });
}

let refreshTimer = null;
function refreshLeader() {
  if (refreshTimer !== null) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void serialize(syncLeader).catch(() => {});
  }, 80);
}

async function foregroundTab() {
  // Activation events caused by a valid navigation may arrive during an API
  // query. Retry once if the event epoch changed; never accept a stale snapshot.
  for (let attempt = 0; attempt < 2; attempt++) {
    const epoch = focusEpoch;
    const win = await chrome.windows.getLastFocused({}).catch(() => null);
    if (!win?.focused || !Number.isInteger(win.id) || win.id < 0) return null;
    const [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
    if (!isUsable(tab) || tab.active !== true || tab.windowId !== win.id) return null;
    const actual = await chrome.tabs.get(tab.id).catch(() => null);
    const confirm = await chrome.windows.getLastFocused({}).catch(() => null);
    if (epoch !== focusEpoch) continue;
    if (!confirm?.focused || confirm.id !== win.id ||
        !isUsable(actual) || !actual.active || actual.windowId !== win.id || actual.url !== tab.url) return null;
    return actual;
  }
  return null;
}

async function foregroundPage() {
  const tab = await foregroundTab();
  return isReady(tab) ? tab : null;
}

// Hidden DataAgent pages can be throttled. During verified active work only,
// the MV3 worker asks the same collector to run its existing due-work queue.
// No second collector, no new permissions and no artificial keepalive.
let fastWakeTimer = null, fastWakeLeader = null, fastWakeUntil = 0;
let hiddenCollector = false, activityUntil = 0;
function stopFastWake() {
  if (fastWakeTimer !== null) clearTimeout(fastWakeTimer);
  fastWakeTimer = null;
  fastWakeLeader = null;
  fastWakeUntil = 0;
}
function armFastWake() {
  if (fastWakeTimer !== null || !fastWakeLeader || Date.now() >= fastWakeUntil) return;
  fastWakeTimer = setTimeout(async () => {
    fastWakeTimer = null;
    const expected = fastWakeLeader;
    try {
      const current = await getLeader();
      if (!expected || current?.lease !== expected.lease || Date.now() >= fastWakeUntil) {
        stopFastWake();
        return;
      }
      const answer = await signal(current.tabId, { kind: "tp.nudge", pageId: current.pageId });
      if (!answer?.pageId) { stopFastWake(); refreshLeader(); return; }
    } catch { stopFastWake(); return; }
    armFastWake();
  }, web.timing.hot);
}
function updateFastWake(leader, state, hidden) {
  hiddenCollector = hidden === true;
  if (state.pressureUntil > Date.now()) { stopFastWake(); return; }
  const active = !state.error && !state.sourceUnavailable && Object.values(state.tasks).some(task =>
    !task.accessDeniedAt && (task.runAt || task.awaitingReply) &&
    (!task.settleUntil || Date.now() <= task.settleUntil));
  if (!hiddenCollector || (!active && activityUntil <= Date.now())) { stopFastWake(); return; }
  fastWakeLeader = leader;
  fastWakeUntil = active ? Math.min(Date.now() + web.timing.sourceStale,
    state.at + web.timing.sourceStale) : activityUntil;
  armFastWake();
}
// 采集页可能停在"30 分钟无操作"的暂停态；只要用户回到任意 DataAgent 标签
// 或窗口，就要把它叫醒——否则它会一直以为自己被放着不管。
async function wakeLeaderActivity(cid = "") {
  // 先把「刚刚有人操作浏览器」写进共享时间戳：所有采集页都会看到并立即恢复，
  // 即使 leader 换人/正在后台也不会漏。
  await chrome.storage.local.set({ [web.keys.lastInput]: Date.now() }).catch(() => {});
  const leader = await getLeader();
  if (!leader) { refreshLeader(); return; }
  if ((await getState()).pressureUntil > Date.now()) return;
  await signal(leader.tabId, { kind: "tp.nudge", pageId: leader.pageId, activity: true, cid });
}

async function relayActivity(msg, sender) {
  const actual = await chrome.tabs.get(sender.tab.id).catch(() => null);
  if (!isReady(actual)) return { ok: false };
  const leader = await getLeader();
  if (!leader) { refreshLeader(); return { ok: true }; }
  const cid = web.conversationId(actual.url);
  if ((await getState()).pressureUntil > Date.now()) return { ok: true };
  activityUntil = Date.now() + web.timing.hotWindow;
  if (leader.tabId !== sender.tab.id || msg.route === true)
    await signal(leader.tabId, { kind: "tp.nudge", pageId: leader.pageId, activity: true, cid });
  if (hiddenCollector) {
    fastWakeLeader = leader;
    fastWakeUntil = Math.max(fastWakeUntil, activityUntil);
    armFastWake();
  }
  return { ok: true };
}

async function collectorVisibility(msg, sender) {
  const leader = await getLeader();
  if (!leader || leader.tabId !== sender.tab.id || leader.pageId !== msg.pageId || leader.lease !== msg.lease)
    return { ok: false };
  const state = await getState();
  updateFastWake(leader, state, msg.hidden);
  return { ok: true };
}

function matchesConversation(tab, cid, agentId) {
  if (web.conversationId(tab?.url) !== cid) return false;
  const actualAgent = web.id(web.conversationPage(tab.url)?.searchParams.get("agentId"));
  return !actualAgent || !agentId || actualAgent === agentId;
}

function activeConversation(state, tab) {
  const cid = web.conversationId(tab?.url);
  if (!cid || opening.has(cid)) return "";
  const guard = jumpTabs.get(tab?.id);
  if (guard?.cid === cid) {
    // The read commit and its operation token share one durable state write.
    // After a worker restart, an exact completed jump need not stay protected.
    if (!guard.token || state.tasks[cid]?.jumpCommit !== guard.token) return "";
  }
  const task = state.tasks[cid];
  return matchesConversation(tab, cid, task?.agentId) ? cid : "";
}

function freshTask(state, task, now = Date.now()) {
  return rules.taskFresh(state, task, now);
}

function canAutoRead(state, task, manual = false) {
  return freshTask(state, task) && task.pending &&
    (task.status === "attention" || manual && task.status === "stuck") &&
    rules.verifiedReply(task) && rules.canAcknowledge(task);
}

// Only an exact notice or completed red reply row that successfully landed may defer its read.
function canResumeNoticeRead(state, task, guard) {
  return Boolean(guard?.deferredRead && guard.token && task &&
    task.jumpCommit !== guard.token && guard.revision === rules.revision(task) &&
    canAutoRead(state, task, true));
}

async function rebindDeferredRead(tabId, guard, state, at = Date.now()) {
  const task = state.tasks[guard?.cid];
  if (!task || state.authBlocked || rules.authError(state.error) ||
      !rules.taskAccessible(state, task) || !task.pending) {
    await forgetJump(tabId, false, guard?.token);
    return null;
  }
  if (rules.revision(task) === guard.revision) return guard;
  // A prior visit cannot cross an intervening run or be inherited by an
  // unverified future reply. Keep the barrier until a completed reply exists.
  if (task.runAt || task.awaitingReply || task.status === "running" || !rules.verifiedReply(task))
    return guard;
  // This is a genuinely newer pending reply. A fresh user interaction or
  // tab activation may rebind the visit to this exact version.
  const next = { ...guard, revision: rules.revision(task), visited: true, visitedAt: at };
  await rememberJump(tabId, next);
  return next;
}

async function readForeground(state, tabId, windowId, manual = false) {
  await jumpReady;
  const tab = await foregroundPage();
  if (!tab || tabId !== undefined && tab.id !== tabId || windowId !== undefined && tab.windowId !== windowId) return false;
  const cid = web.conversationId(tab.url), guard = jumpTabs.get(tab.id);
  const deferred = state.tasks[cid];
  if (!opening.has(cid) && guard?.cid === cid &&
      matchesConversation(tab, cid, deferred?.agentId) && canResumeNoticeRead(state, deferred, guard)) {
    // Persist the operation token and read together. Keep the guard until
    // the write succeeds, and never consume a different reply version.
    state.tasks[cid] = { ...rules.acknowledge(deferred), jumpCommit: guard.token };
    return true;
  }
  const task = state.tasks[activeConversation(state, tab)];
  if (!canAutoRead(state, task, manual)) return false;
  state.tasks[task.id] = rules.acknowledge(task);
  return true;
}

function noticeTask(state, revision) {
  const [id, agentId] = revision.split("/");
  const task = state.tasks[id];
  return task?.agentId === agentId && task.pending && rules.revision(task) === revision &&
    !rules.isDismissed(task) && rules.recentNoticeActivity(task, Date.now()) ? task : null;
}

function pruneOutbox(state) {
  let changed = false;
  for (const revision of Object.keys(state.outbox || {})) {
    if (!noticeTask(state, revision)) {
      delete state.outbox[revision];
      changed = true;
    }
  }
  return changed;
}

async function clearReadNotices(state) {
  const existing = await chrome.notifications.getAll();
  await Promise.allSettled(Object.keys(existing).filter(key => {
    if (!key.startsWith(REPLY_NOTICE)) return false;
    const revision = key.slice(REPLY_NOTICE.length);
    const [id, agentId, update, replyKey] = revision.split("/");
    const task = state.tasks[id];
    // Explicit login loss and unverified retained rows must not expose
    // prior account titles through system notifications. Preserve the
    // pending watermark/outbox; do not mark the task read.
    if (state.authBlocked || rules.authError(state.error)) return true;
    if (task && !rules.taskAccessible(state, task)) return true;
    if (!task || task.agentId !== agentId) return false;
    if (rules.isDismissed(task) && rules.revision(task) === revision ||
        !rules.recentNoticeActivity(task, Date.now())) return true;
    // Do not clear the newly pending version of a previously dismissed row.
    if (task.pending && rules.revision(task) === revision) return false;
    if (task.dismissedNoticeRevision === revision) return true;
    // Existing 2.1.1 storage may have a confirmed read watermark but no
    // readRevision yet. Clean up those old notifications on the first sync.
    const currentRevision = rules.revision(task);
    const readRevision = task.readRevision ||
      (!task.pending && rules.verifiedReply(task) &&
        task.acked >= (task.replyAt || task.replyUpdate || Infinity) ? currentRevision : "");
    if (!readRevision) return false;
    // Exact read version, older update versions, or all superseded notices
    // when the *current* version is read. Never clear a newer pending version.
    return revision === readRevision || task.readKeys?.includes(replyKey) ||
      Number(update) < Number(readRevision.split("/")[2]) ||
      (!task.pending && currentRevision === readRevision);
  }).map(key => chrome.notifications.clear(key)));
}

async function updateBadge(state) {
  const { counts } = rules.view(state, Date.now());
  const total = counts.attention + counts.stuck;
  await chrome.action.setBadgeText({ text: total ? String(Math.min(total, 99)) : "" });
}

async function persistForegroundRead(state) {
  // A trusted page interaction is a durable read intent for one exact reply.
  // It may finish after the user switches away, but never across a newer
  // reply, active run, logout, or per-conversation access denial.
  await jumpReady;
  const release = [];
  let deferredRead = false;
  for (const [tabId, guard] of jumpTabs) {
    if (!guard?.deferredRead || !guard.visited) continue;
    const task = state.tasks[guard.cid];
    if (!task || state.authBlocked || rules.authError(state.error) ||
        !rules.taskAccessible(state, task) || !task.pending) {
      release.push([tabId, guard.token]);
      continue;
    }
    // A superseded visit is a barrier, not permission to read the successor.
    // Retain it until the user visits the newer reply or reactivates the tab.
    if (rules.revision(task) !== guard.revision) continue;
    if (task.readRevision === guard.revision) {
      release.push([tabId, guard.token]);
      continue;
    }
    if (task.runAt || task.awaitingReply || task.status === "running") continue;
    if (!canResumeNoticeRead(state, task, guard)) continue;
    state.tasks[guard.cid] = { ...rules.acknowledge(task), jumpCommit: guard.token };
    deferredRead = true;
    release.push([tabId, guard.token]);
  }
  // Do not spend browser focus queries on reports without any eligible reply.
  const eligible = Object.values(state.tasks).some(task => canAutoRead(state, task)) ||
    [...jumpTabs.values()].some(guard => canResumeNoticeRead(state, state.tasks[guard.cid], guard));
  const read = eligible && await readForeground(state);
  const pruned = pruneOutbox(state);
  if (deferredRead || read || pruned) await saveState(state);
  // Release only after the corresponding read has been durably committed.
  for (const [tabId, token] of release) await forgetJump(tabId, false, token);
}

async function deliverNotices(state) {
  const outbox = state.outbox;
  if (!outbox || !Object.keys(outbox).length) return;
  if (await chrome.notifications.getPermissionLevel() !== "granted") return;
  const existing = await chrome.notifications.getAll();
  for (const [revision, notice] of Object.entries(outbox)) {
    // Permission, browser state and prior deliveries all involve async calls.
    // Reconcile immediately before dispatch, not only at the start of sync.
    if (deliveryReceipts.has(revision)) {
      delete outbox[revision];
      await saveState(state);
      continue;
    }
    if (!Object.hasOwn(outbox, revision)) continue;
    const now = Date.now();
    const task = noticeTask(state, revision);
    if (!task || !freshTask(state, task, now) || !rules.canAcknowledge(task) || notice.retryAt > now) continue;
    const notificationId = REPLY_NOTICE + revision;
    try {
      if (!Object.hasOwn(existing, notificationId)) {
        // Persist each attempt before the external side effect. On restart,
        // getAll plus onClosed/onClicked evidence reconciles this same ID.
        notice.attemptAt = now;
        await saveState(state);
        await persistForegroundRead(state);
        if (!Object.hasOwn(outbox, revision)) continue;
        if (deliveryReceipts.has(revision)) {
          delete outbox[revision];
          await saveState(state);
          continue;
        }
        if (!freshTask(state, noticeTask(state, revision)) ||
            !rules.canAcknowledge(noticeTask(state, revision))) continue;
        await chrome.notifications.create(notificationId, {
          type: "basic", iconUrl: chrome.runtime.getURL("icon.png"),
          title: "TaskPulse · 有新回复", message: notice.name
        });
      }
      delete outbox[revision];
    } catch (error) {
      notice.retryAt = now + 5_000;
      info(error);
    }
    await saveState(state);
  }
}

// Publish durable important notices only AFTER ordinary foreground-read
// reconciliation. Reopening a tab reconstructs them from this state.
async function publishImportant(state) {
  let changed = false;
  const now = Date.now();
  for (const task of Object.values(state.tasks)) {
    if (!rules.armedImportant(task) || !freshTask(state, task, now) ||
        !rules.canAcknowledge(task) || task.replyVerifiedRevision !== rules.revision(task)) continue;
    const revision = rules.revision(task);
    if (task.importantNoticeRevision !== revision) {
      task.importantNoticeRevision = revision;
      task.importantNoticeAt = now;
      changed = true;
    }
  }
  if (changed) await saveState(state);
}

async function syncLocalAlerts(state) {
  const now = Date.now(), events = rules.localAlertCandidates(state, now);
  const alerts = state.taskAlerts || {};
  if (!events.length && !Object.keys(alerts).length) return;
  let changed = false;
  const clear = [];
  for (const [key, event] of Object.entries(alerts)) {
    if (!rules.localAlertValid(state, event) || now - event.at > 48 * 3600_000) {
      delete alerts[key]; clear.push(LOCAL_NOTICE + key); changed = true;
    } else if (!rules.localAlertAccessible(state, event) && !event.hidden) {
      // Clear even a crash-interrupted delivery; retain the event for
      // a revalidated account and exact phase.
      event.osSent = false; event.hidden = true;
      clear.push(LOCAL_NOTICE + key); changed = true;
    } else if (rules.localAlertAccessible(state, event) && event.hidden) {
      delete event.hidden; changed = true;
    }
  }
  for (const event of events) {
    const task = state.tasks[event.id];
    if (event.kind === "deadline") task.deadlineNotifiedAt = now;
    else if (event.kind === "stuck") task.stuckAlertPhase = event.stamp;
    alerts[event.key] = event;
    changed = true;
  }
  if (changed) {
    state.taskAlerts = alerts;
    await saveState(state);
  }
  await Promise.allSettled(clear.map(key => chrome.notifications.clear(key)));
  const eligible = Object.values(alerts).filter(event => rules.localAlertAccessible(state, event));
  if (!eligible.length) return;
  // A separate ID namespace avoids interfering with exact reply receipts.
  if (eligible.some(event => !event.osSent && !(event.retryAt > now))) {
    let granted = false;
    try { granted = await chrome.notifications.getPermissionLevel() === "granted"; } catch {}
    for (const event of eligible) {
      if (event.osSent || event.retryAt > now) continue;
      event.retryAt = now + 30_000;
      if (granted) {
        try {
          await chrome.notifications.create(LOCAL_NOTICE + event.key, {
            type: "basic", iconUrl: chrome.runtime.getURL("icon.png"),
            title: "TaskPulse · " + event.title, message: state.tasks[event.id].name
          });
          event.osSent = true;
        } catch (error) { info(error); }
      }
      changed = true;
    }
  }
  const pageEvents = eligible.filter(event => !event.pageSent && now - event.at < 15_000);
  if (pageEvents.length) {
    for (const event of pageEvents) event.pageSent = true;
    changed = true;
  }
  if (changed) await saveState(state);
  if (pageEvents.length) {
    const page = await foregroundTab();
    if (page && isPage(page)) await signal(page.id, { kind: "tp.local-events", keys: pageEvents.map(e => e.eventKey) });
    else if (page) await surfaces.notifyEvents(page, pageEvents).catch(info);
  }
}

async function syncNotices(state) {
  await persistForegroundRead(state);
  // All these operations run in the state lane. Reconcile again after the
  // notification API returns, then clean up notifications and badge together.
  try { await deliverNotices(state); } catch (error) { info(error); }
  await persistForegroundRead(state);
  await Promise.allSettled([clearReadNotices(state), updateBadge(state)]);
  await publishImportant(state);
  await syncLocalAlerts(state);
}

async function acknowledge(state, task, checked = false, jumpToken = "") {
  const revision = rules.revision(task);
  state.tasks[task.id] = rules.acknowledge(task);
  if (jumpToken) state.tasks[task.id].jumpCommit = jumpToken;
  if (checked) state.tasks[task.id] = { ...rules.dismiss(state.tasks[task.id]), checkedRevision: revision };
  pruneOutbox(state);
  await saveState(state);
  await syncNotices(state);
}

async function acceptPressure(msg, sender) {
  const leader = await getLeader();
  if (!leader || leader.tabId !== sender.tab.id || leader.pageId !== msg.pageId ||
      leader.lease !== msg.lease || !isReady(await chrome.tabs.get(sender.tab.id).catch(() => null)))
    return { ok: false };
  const now = Date.now();
  if (!Number.isSafeInteger(msg.at) || msg.at > now + 5000 ||
      !Number.isSafeInteger(msg.until) || msg.until <= now ||
      !Number.isInteger(msg.level) || msg.level < 1 || msg.level > 4) return { ok: false };
  const state = await getState();
  state.pressureUntil = Math.max(state.pressureUntil || 0, msg.until);
  if (msg.at >= (state.pressureAt || 0)) {
    state.pressureAt = msg.at;
    state.pressureLevel = msg.level;
  }
  await saveState(state);
  stopFastWake();
  return { ok: true, until: state.pressureUntil };
}

async function acceptReport(msg, sender) {
  const leader = await getLeader();
  if (!leader || leader.tabId !== sender.tab.id || leader.pageId !== msg.pageId || leader.lease !== msg.lease) {
    return { ok: false };
  }
  // The sender snapshot may predate a navigation or removal of its tab.
  const actual = await chrome.tabs.get(sender.tab.id).catch(() => null);
  if (!isReady(actual)) {
    await markSourceUnavailable();
    refreshLeader();
    return { ok: false };
  }
  const state = await getState();
  await jumpReady;
  // First absorb observations without guessing which page will remain focused.
  // Auto-read occurs only in the serialized foreground reconciliation.
  const { state: next, replies } = rules.absorb(state, msg.payload, Date.now());
  if (next !== state) {
    next.outbox = { ...next.outbox };
    for (const task of replies) next.outbox[rules.revision(task)] = { name: task.name, retryAt: 0, at: next.at };
    // One current pending notice per task is retained across long outages.
    // pruneOutbox removes read, replaced or expired-history tasks.
    pruneOutbox(next);
    await saveState(next);
    updateFastWake(leader, next, msg.payload.hidden);
    await syncNotices(next);
    const sticky = new Set(rules.importantNotices(next).map(notice => notice.revision));
    const pendingReplies = replies.filter(task => {
      const current = noticeTask(next, rules.revision(task));
      return freshTask(next, current) && rules.canAcknowledge(current) &&
        !sticky.has(rules.revision(current));
    });
    const currentPage = pendingReplies.length ? await foregroundTab() : null;
    if (currentPage && isPage(currentPage)) await signal(currentPage.id, {
      kind: "tp.replies",
      tasks: pendingReplies.slice(0, 3).reverse().map(task => ({
        id: task.id, name: task.name, revision: rules.revision(task), failed: task.failed
      }))
    });
    else if (currentPage) await surfaces.notify(currentPage, pendingReplies).catch(info);
  }
  return { ok: true };
}

async function markVisited(tabId, windowId) {
  const state = await getState();
  if (tabId !== undefined && (state.sourceUnavailable || !state.at ||
      Date.now() - Math.min(state.at || 0, state.listAt || 0) > web.timing.sourceStale)) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (isReady(tab)) refreshLeader();
  }
  if (!await readForeground(state, tabId, windowId, true)) return false;
  pruneOutbox(state);
  await saveState(state);
  await syncNotices(state);
  return true;
}

async function raiseWindow(tab) {
  if (!Number.isInteger(tab.windowId)) return false;
  const window = await chrome.windows.update(tab.windowId, { focused: true }).catch(() => null);
  return window?.focused === true;
}

async function focusTab(tab) {
  const current = await chrome.tabs.update(tab.id, { active: true });
  const focused = await raiseWindow(current);
  if (focused && isReady(current)) void rememberRecentDaTab(current).catch(info);
  return { tab: current, focused };
}

function waitForLanding(tabId, id) {
  return new Promise(resolve => {
    let settled = false;
    const finish = tab => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.tabs.onRemoved.removeListener(removed);
      resolve(tab);
    };
    const check = tab => {
      if (!tab) return finish(null);
      if (tab.status !== "complete" || tab.pendingUrl && tab.pendingUrl !== tab.url ||
          !tab.url || tab.url === "about:blank") return;
      finish(isReady(tab) && web.conversationId(tab.url) === id ? tab : null);
    };
    const updated = changedId => {
      if (changedId === tabId && !settled) {
        // Browser event payloads can be delayed. Re-read the actual tab
        // rather than treating a stale redirect snapshot as final landing.
        void chrome.tabs.get(tabId).then(check, () => finish(null));
      }
    };
    const removed = changedId => { if (changedId === tabId) finish(null); };
    const timer = setTimeout(() => finish(null), 10_000);
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.onRemoved.addListener(removed);
    void chrome.tabs.get(tabId).then(check, () => finish(null));
  });
}

async function focusConversation(cid, agentId, revision, keepTabId) {
  const newGuard = () => ({ cid, revision, token: crypto.randomUUID(), at: Date.now() });
  let triedExisting = false;
  for (const candidate of await pages()) {
    const actual = await chrome.tabs.get(candidate.id).catch(() => null);
    const currentMatch = matchesConversation(actual, cid, agentId);
    const pendingMatch = actual?.pendingUrl &&
      matchesConversation({ url: actual.pendingUrl }, cid, agentId);
    if (!currentMatch && !pendingMatch) continue;
    let target = isReady(actual) && currentMatch ? actual : await waitForLanding(actual.id, cid);
    if (!target) {
      const latest = await chrome.tabs.get(candidate.id).catch(() => null);
      const stillLanding = latest &&
        (matchesConversation(latest, cid, agentId) ||
         latest.pendingUrl && matchesConversation({ url: latest.pendingUrl }, cid, agentId));
      // An already-open target is authoritative even while it is loading;
      // leave the notice retryable rather than opening a duplicate.
      if (stillLanding) return null;
      continue;
    }
    if (!isReady(target) || !matchesConversation(target, cid, agentId)) continue;
    triedExisting = true;
    const previous = jumpTabs.get(target.id), guard = newGuard();
    // A deferred-read guard belongs to an earlier exact reply. Preserve it
    // rather than replacing its version fence with a newer navigation.
    if (previous?.deferredRead) {
      const result = await focusTab(target).catch(() => null);
      const arrived = result?.focused ? await foregroundPage() : null;
      if (arrived?.id === target.id && matchesConversation(arrived, cid, agentId))
        return { tabId: target.id, guard: previous, previous: null, agentId };
      return null;
    }
    await rememberJump(target.id, guard);
    const result = await focusTab(target).catch(() => null);
    const arrived = result?.focused ? await foregroundPage() : null;
    if (arrived?.id === target.id && matchesConversation(arrived, cid, agentId)) {
      return { tabId: target.id, guard, previous, agentId };
    }
    await abandonJump(target.id, guard, previous);
  }
  // A failed focus is not evidence that the conversation is unopened.
  // Other existing copies were eligible above; keep the notice retryable.
  if (triedExisting) return null;

  const url = web.conversationUrl(cid, agentId);
  if (!url) return null;

  if (await getOpenMode() === "reuse") {
    const candidate = await pickRecentDataAgentTab();
    // Preserve the interrupted page and its draft, even when reuse is enabled.
    if (candidate && candidate.id !== keepTabId) {
      const actual = await chrome.tabs.get(candidate.id).catch(() => null);
      if (reusableDataAgentTab(actual)) {
        const previous = jumpTabs.get(actual.id), guard = newGuard();
        // Persist the version fence before replacing the page. This also
        // protects a reused collector while it is navigating and re-electing.
        await rememberJump(actual.id, guard);
        let updated = null;
        try { updated = await chrome.tabs.update(actual.id, { url, active: true }); }
        catch (error) { info(error); }
        if (updated) {
          const focused = await raiseWindow(updated).catch(() => false);
          const landed = focused ? await waitForLanding(actual.id, cid) : null;
          const arrived = landed ? await foregroundPage() : null;
          if (arrived?.id === actual.id && matchesConversation(arrived, cid, agentId)) {
            void rememberRecentDaTab(arrived).catch(info);
            return { tabId: actual.id, guard, previous, agentId };
          }
          await abandonJump(actual.id, guard, previous);
          // Chrome accepted the navigation. A redirect, timeout or lost
          // focus must not trigger a second navigation in another tab.
          return null;
        } else {
          await abandonJump(actual.id, guard, previous);
          const latest = await chrome.tabs.get(actual.id).catch(() => null);
          if (latest && (latest.url !== actual.url || latest.status === "loading" ||
              latest.pendingUrl && latest.pendingUrl !== latest.url)) return null;
        }
      }
    }
  }

  // Default mode, or no safe reusable DataAgent tab: preserve new-tab behavior.
  // Never activate a newly created tab before its guard is durable.
  const created = await chrome.tabs.create({ url, active: false });
  const guard = newGuard();
  await rememberJump(created.id, guard);
  const result = await focusTab(created).catch(() => null);
  const landed = result?.focused && await waitForLanding(created.id, cid);
  const arrived = landed ? await foregroundPage() : null;
  if (arrived?.id === created.id && matchesConversation(arrived, cid, agentId)) {
    return { tabId: created.id, guard, previous: null, agentId };
  }
  await abandonJump(created.id, guard, null);
  return null;
}

async function openTask(id, revision, allowSavedId = false, intent = "row", interruption = null) {
  if (!web.id(id) || typeof revision !== "string" || revision.split("/")[0] !== id) return { ok: false };
  const fromNotice = allowSavedId || intent === "notice";
  const jobKey = revision + (fromNotice ? "/notice" : "/row");
  const jobs = opening.get(id) || new Map();
  if (jobs.has(jobKey)) return jobs.get(jobKey);
  opening.set(id, jobs);

  // Capture before the navigation queue can change the active tab. Never accept a source ID from message data.
  const sourceAtClick = interruption ? returns.capture(interruption.tabId).catch(() => null) : null;
  const job = navigationLane.then(async () => {
    await jumpReady;
    const state = await getState();
    const task = state.tasks[id];
    if (state.authBlocked || rules.authError(state.error) ||
        task && !rules.taskAccessible(state, task) || !task && !allowSavedId) return { ok: false };
    const agentId = web.id(revision.split("/")[1]) || task?.agentId;
    const source = await sourceAtClick;
    const landing = await focusConversation(id, agentId, revision, source?.id);
    if (!landing) return { ok: false };
    const { tabId, guard, previous } = landing;
    const result = await serialize(async () => {
      const fresh = await getState();
      const current = fresh.tasks[id];
      // Landing happened outside the state lane. Revalidate immediately
      // before committing a read; focus or route may have changed meanwhile.
      const actual = await foregroundPage();
      if (actual?.id !== tabId || !matchesConversation(actual, id, agentId) ||
          jumpTabs.get(tabId)?.token !== guard.token || fresh.authBlocked || rules.authError(fresh.error) ||
          current && !rules.taskAccessible(fresh, current)) {
        await abandonJump(tabId, guard, previous);
        return { ok: false, clearNotice: false };
      }
      if (current && rules.revision(current) === revision) {
        const confirmed = freshTask(fresh, current) && rules.canAcknowledge(current);
        if (current.pending && confirmed) {
          // Current-version read: release protection only after a durable
          // acknowledgment carrying this exact operation token.
          await acknowledge(fresh, current, false, guard.token);
          await forgetJump(tabId, false, guard.token);
          return { ok: true, clearNotice: true };
        }
        if (current.pending && (fromNotice ||
            current.status === "stuck" && rules.verifiedReply(current) &&
              !current.runAt && !current.awaitingReply)) {
          // An exact notice or completed red reply row has successfully
          // landed but is temporarily unconfirmable. Preserve the existing
          // version/foreground fence until this reply can be acknowledged.
          await rememberJump(tabId, { ...guard, deferredRead: true });
          return { ok: true, clearNotice: false };
        }
        if (!fromNotice) {
          // A direct row visit is intentional even while a run is incomplete.
          // Permit later verified foreground replies without acknowledging
          // any unconfirmed data now.
          fresh.tasks[id] = { ...current, jumpCommit: guard.token };
          await saveState(fresh);
          await forgetJump(tabId, false, guard.token);
          return { ok: true, clearNotice: !current.pending };
        }
        // A replayed notice for an already read revision remains protected.
        return { ok: true, clearNotice: !current.pending };
      }
      // Obsolete or unknown ticket: navigate, but keep the guard and dismiss
      // only its own notification. A genuine later visit can release it.
      return { ok: true, clearNotice: true };
    });
    // A missing source or a session-storage failure cannot undo a confirmed reply.
    if (result.ok && source) await returns.offer(source, tabId, id, agentId).catch(info);
    return result;
  });
  jobs.set(jobKey, job);
  navigationLane = job.catch(() => {});
  try {
    return await job;
  } finally {
    jobs.delete(jobKey);
    if (!jobs.size) opening.delete(id);
  }
}

async function markChecked(id, revision, checked) {
  if (!web.id(id) || typeof checked !== "boolean") return { ok: false };
  const state = await getState();
  const task = state.tasks[id];
  if (!task || rules.revision(task) !== revision) return { ok: false };
  if (checked) {
    if (!freshTask(state, task) || !rules.canAcknowledge(task)) return { ok: false };
    await acknowledge(state, task, true);
  } else if (task.checkedRevision === revision) {
    delete task.checkedRevision;
    delete task.dismissedVersion;
    delete task.dismissedNoticeRevision;
    delete task.dismissedAt;
    await saveState(state);
  }
  return { ok: true };
}

async function dismissTask(id, version) {
  if (!web.id(id) || typeof version !== "string" || version.length > 4096) return { ok: false };
  const state = await getState();
  const task = state.tasks[id], now = Date.now();
  if (!task || rules.displayVersion(task) !== version) return { ok: false };
  if (rules.isDismissed(task)) return { ok: true, dismissedAt: task.dismissedAt || 0 };
  if (!rules.canDismiss(state, task, now)) return { ok: false };
  // Verified replies may be acknowledged. An uncertain row is only
  // dismissed from the presentation, without advancing any read watermark.
  const confirmed = freshTask(state, task, now) && rules.canAcknowledge(task);
  state.tasks[id] = rules.dismiss(confirmed ? rules.acknowledge(task) : task, now);
  pruneOutbox(state);
  await saveState(state);
  await syncNotices(state);
  return { ok: true, dismissedAt: now };
}

// 一键清理：按界面上每条会话的当前版本移除整份列表。
// 与逐行清理同一套 dismiss 语义（确认过的回复会同时标记已读，未确认的只移出展示），
// 区别只是不再给运行中/待回复的会话设防——用户明确要清空眼前列表，新回复或新活动会重新出现。
async function dismissTasks(items) {
  if (!Array.isArray(items) || !items.length || items.length > 400) return { ok: false };
  const state = await getState(), now = Date.now();
  const ids = [];
  for (const item of items) {
    const id = item?.id, version = item?.version;
    if (!web.id(id) || typeof version !== "string" || version.length > 4096) continue;
    const task = state.tasks[id];
    if (!task || rules.displayVersion(task) !== version || rules.isDismissed(task) ||
        !rules.taskAccessible(state, task) || task.listedAt !== state.listAt ||
        !rules.preferenceVisible(task, now)) continue;
    const confirmed = freshTask(state, task, now) && rules.canAcknowledge(task);
    state.tasks[id] = rules.dismiss(confirmed ? rules.acknowledge(task) : task, now);
    ids.push(id);
  }
  if (!ids.length) return { ok: true, cleared: 0, ids, dismissedAt: now };
  pruneOutbox(state);
  await saveState(state);
  await syncNotices(state);
  return { ok: true, cleared: ids.length, ids, dismissedAt: now };
}

async function configureTask(msg) {
  if (!web.id(msg.id) || typeof msg.version !== "string" || msg.version.length > 4096) return { ok: false };
  const state = await getState(), task = state.tasks[msg.id];
  if (!rules.configurable(state, task, msg.version)) return { ok: false };
  const now = Date.now();
  if (msg.kind === "tp.important") {
    if (typeof msg.enabled !== "boolean") return { ok: false };
    if (Boolean(task.important) === msg.enabled) return { ok: true };
    task.important = msg.enabled;
    task.importantAfterKey = task.replyKey || "";
    delete task.importantNoticeRevision;
    delete task.importantNoticeAt;
  } else if (msg.kind === "tp.deadline") {
    if (![0, 10, 30, 60].includes(msg.minutes)) return { ok: false };
    if (msg.minutes) {
      task.deadlineAt = now + msg.minutes * 60_000;
      task.deadlineSetAt = now;
      task.deadlineAfterKey = task.replyKey || "";
    } else {
      delete task.deadlineAt;
      delete task.deadlineSetAt;
      delete task.deadlineAfterKey;
    }
    delete task.deadlineNotifiedAt;
  } else return { ok: false };
  await saveState(state);
  await syncLocalAlerts(state);
  return { ok: true };
}

// Preview/execute deliberately operates on verified snapshots, never accepts
// arbitrary tab IDs from the UI, and never closes the active tab or collector.
const closeOwner = sender => [sender.tab?.id ?? "side", sender.frameId ?? 0, sender.documentId || sender.url || ""].join("/");
async function closeCandidates(state, mode, now, tabs, leader) {
  if (!Object.hasOwn(rules.closeModes, mode)) return [];
  return tabs.filter(tab => {
    const task = state.tasks[web.conversationId(tab.url)];
    return isReady(tab) && tab.active === false && !tab.pinned && !tab.audible && tab.id !== leader?.tabId &&
      !opening.has(task?.id) && !jumpTabs.has(tab.id) &&
      task && matchesConversation(tab, task.id, task.agentId) &&
      rules.closeEligible(state, task, now, mode);
  }).map(tab => {
    const task = state.tasks[web.conversationId(tab.url)];
    return { tabId: tab.id, url: tab.url, cid: task.id, version: rules.displayVersion(task) };
  });
}
async function previewClose(sender) {
  await jumpReady;
  const state = await getState(), now = Date.now();
  const plans = {}, tabs = await pages(), leader = await getLeader();
  for (const mode of Object.keys(rules.closeModes)) plans[mode] = await closeCandidates(state, mode, now, tabs, leader);
  // One short-lived ticket per caller, with a bounded registry.
  const owner = closeOwner(sender), token = crypto.randomUUID();
  closeTickets.delete(owner);
  closeTickets.set(owner, { token, plans, until: now + 30_000 });
  while (closeTickets.size > 16) closeTickets.delete(closeTickets.keys().next().value);
  return { ok: true, ticket: token, counts: Object.fromEntries(Object.entries(plans).map(([k,v]) => [k,v.length])) };
}
async function executeClose(msg, sender) {
  const owner = closeOwner(sender), plan = closeTickets.get(owner);
  if (!plan || plan.token !== msg.ticket || plan.until < Date.now() ||
      !Object.hasOwn(plan.plans, msg.mode)) return { ok: false };
  closeTickets.delete(owner);
  let count = 0;
  for (const saved of plan.plans[msg.mode]) {
    const state = await getState();
    const task = state.tasks[saved.cid];
    const leader = await getLeader();
    const tab = await chrome.tabs.get(saved.tabId).catch(() => null);
    if (!task || !tab || !isReady(tab) || tab.active !== false || tab.pinned || tab.audible || tab.id === leader?.tabId ||
        tab.url !== saved.url || !matchesConversation(tab, task.id, task.agentId) ||
        opening.has(task.id) || jumpTabs.has(tab.id) ||
        rules.displayVersion(task) !== saved.version || !rules.closeEligible(state, task, Date.now(), msg.mode)) continue;
    try { await chrome.tabs.remove(tab.id); count++; } catch {}
  }
  return { ok: true, count };
}

async function closeWebToast(msg) {
  if (!web.id(msg.id) || typeof msg.key !== "string" || !msg.key || msg.key.length > 4096) return { ok: false };
  const state = await getState(), task = state.tasks[msg.id];
  if (!rules.taskAccessible(state, task)) return { ok: false };
  if (msg.alertKey) {
    if (typeof msg.alertKey !== "string" || msg.alertKey.length > 4096) return { ok: false };
    const event = state.taskAlerts?.[msg.alertKey];
    if (event?.id !== msg.id || event.eventKey !== msg.key ||
        !rules.localAlertAccessible(state, event)) return { ok: false };
    if (event.closedToastKey === msg.key) return { ok: true };
    event.closedToastKey = msg.key;
  } else {
    if (!task.pending || rules.revision(task) !== msg.key) return { ok: false };
    if (task.closedToastRevision === msg.key) return { ok: true };
    task.closedToastRevision = msg.key;
  }
  // Do not acknowledge, dismiss a task, change its importance, or touch
  // system notifications. Keep the exact local suppression across restarts.
  await saveState(state);
  return { ok: true };
}

async function snoozeReply(msg) {
  if (!web.id(msg.id) || typeof msg.revision !== "string") return { ok: false };
  const state = await getState(), task = state.tasks[msg.id];
  if (!task?.pending || rules.revision(task) !== msg.revision || rules.isDismissed(task) ||
      rules.armedImportant(task) || rules.toastClosed(state, task.id, msg.revision) ||
      !rules.taskAccessible(state, task) || !rules.canAcknowledge(task) ||
      task.replyVerifiedRevision !== msg.revision || state.sourceUnavailable || state.error ||
      task.listedAt !== state.listAt || task.failed) return { ok: false };
  const until = Date.now() + 5 * 60_000;
  task.snooze = { revision: msg.revision, until };
  task.closedToastRevision = msg.revision;
  // The ordinary notification may still be in the retry outbox. The delayed one has its own exact ID.
  if (state.outbox) delete state.outbox[msg.revision];
  await chrome.alarms.create(SNOOZE_ALARM + task.id, { when: until });
  await saveState(state);
  await chrome.notifications.clear(REPLY_NOTICE + msg.revision).catch(info);
  return { ok: true, until };
}

function taskMenuAction(msg, sender) {
  if (msg.kind === "tp.snooze") return serialize(() => snoozeReply(msg));
  if (msg.kind === "tp.toast.close") return serialize(() => closeWebToast(msg));
  if (msg.kind === "tp.close.preview") return serialize(() => previewClose(sender));
  if (msg.kind === "tp.close.execute") return serialize(() => executeClose(msg, sender));
  return serialize(() => configureTask(msg));
}
const taskMenuKinds = ["tp.snooze", "tp.important", "tp.deadline", "tp.close.preview", "tp.close.execute", "tp.toast.close"];

async function userVisit(id, sender, visitAt) {
  await jumpReady;
  const guard = jumpTabs.get(sender.tab.id);
  if (!web.id(id) || opening.has(id) || guard?.cid !== id || visitAt < (guard.at || 0)) return { ok: false };
  const tab = await foregroundPage();
  if (tab?.id !== sender.tab.id || !matchesConversation(tab, id) || opening.has(id) ||
      jumpTabs.get(tab.id) !== guard) return { ok: false };
  if (guard.deferredRead) {
    const state = await getState();
    const current = await rebindDeferredRead(tab.id, guard, state, visitAt);
    if (!current) return { ok: false };
    await rememberJump(tab.id, { ...current, visited: true, visitedAt: visitAt });
    const read = await markVisited(tab.id, tab.windowId);
    if (read) await forgetJump(tab.id, false, guard.token);
    return { ok: true, deferred: !read };
  }
  if (!await forgetJump(tab.id, true, guard.token)) return { ok: false };
  await markVisited(tab.id, tab.windowId);
  return { ok: true };
}

function senderIsPage(sender) {
  return sender.id === chrome.runtime.id && sender.frameId === 0 &&
    Number.isInteger(sender.tab?.id) && web.conversationPage(sender.url ?? sender.tab.url) !== null;
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!msg || sender.id !== chrome.runtime.id) return false;
  let reply;
  const page = senderIsPage(sender);
  if (msg.kind === "tp.surface.register" && surfaces.topSender(sender)) reply = surfaces.register(sender);
  else if (surfaces.candidate(sender)) {
    if (msg.kind === "tp.surface.attach") reply = surfaces.attach(sender, msg.token);
    else if (msg.kind === "tp.surface.toasts") reply = surfaces.toastData(sender, msg.token);
    else if (["tp.open", "tp.check", "tp.dismiss", "tp.settings", "tp.clear", ...taskMenuKinds].includes(msg.kind)) {
      reply = surfaces.validate(sender, msg.token).then(allowed => {
        if (!allowed) return { ok: false, surfaceInvalid: true };
        if (msg.kind === "tp.open") return openTask(msg.id, msg.revision, false, msg.intent,
          msg.fromToast && allowed.mode === "frame" ? { tabId: allowed.tabId } : null);
        if (msg.kind === "tp.check") return serialize(() => markChecked(msg.id, msg.revision, msg.checked));
        if (msg.kind === "tp.dismiss") return serialize(() => dismissTask(msg.id, msg.version));
        if (msg.kind === "tp.clear") return serialize(() => dismissTasks(msg.items));
        if (taskMenuKinds.includes(msg.kind)) return taskMenuAction(msg, sender);
        return chrome.runtime.openOptionsPage().then(() => ({ ok: true }));
      });
    }
  }
  if (!page) {
    if (!reply) return false;
    reply.then(respond, error => { info(error); respond({ ok: false }); });
    return true;
  }
  if (msg.kind === "tp.ready") {
    refreshLeader();
    respond({ ok: true });
    return false;
  }
  if (msg.kind === "tp.webstate") reply = serialize(() => acceptReport(msg, sender));
  if (msg.kind === "tp.pressure") reply = serialize(() => acceptPressure(msg, sender));
  if (msg.kind === "tp.activity") reply = relayActivity(msg, sender);
  if (msg.kind === "tp.visibility") reply = collectorVisibility(msg, sender);
  if (msg.kind === "tp.settings") reply = chrome.runtime.openOptionsPage().then(() => ({ ok: true }));
  if (msg.kind === "tp.open") reply = openTask(msg.id, msg.revision, false, msg.intent,
    msg.fromToast ? { tabId: sender.tab.id } : null);
  if (msg.kind === "tp.return.peek") reply = returns.peek(sender);
  if (msg.kind === "tp.return.use") reply = returns.use(sender, msg.ticket);
  if (msg.kind === "tp.check") reply = serialize(() => markChecked(msg.id, msg.revision, msg.checked));
  if (msg.kind === "tp.dismiss") reply = serialize(() => dismissTask(msg.id, msg.version));
  if (msg.kind === "tp.clear") reply = serialize(() => dismissTasks(msg.items));
  if (taskMenuKinds.includes(msg.kind)) reply = (async () => {
    const actual = await chrome.tabs.get(sender.tab.id).catch(() => null);
    if (!isReady(actual) || sender.url && actual.url !== sender.url) return { ok: false };
    return taskMenuAction(msg, sender);
  })();
  if (msg.kind === "tp.visit" && !opening.has(msg.id)) {
    const visitAt = Number(msg.at) || Date.now();
    reply = serialize(() => userVisit(msg.id, sender, visitAt));
  }
  if (!reply) return false;
  reply.then(respond, error => { info(error); respond({ ok: false }); });
  return true;
});

// A closed/clicked notification is proof that this deterministic ID existed.
// Record it in the durable outbox, even when create()'s worker died before
// saving its result. Do not acknowledge or clear the task itself.
function recordDelivery(id) {
  if (!id.startsWith(REPLY_NOTICE)) return Promise.resolve();
  const revision = id.slice(REPLY_NOTICE.length);
  // The receipt must be visible to an already running delivery before its
  // serialized durable removal reaches the front of the state lane.
  deliveryReceipts.add(revision);
  return serialize(async () => {
    const state = await getState();
    if (Object.hasOwn(state.outbox || {}, revision)) {
      delete state.outbox[revision];
      await saveState(state);
    }
    deliveryReceipts.delete(revision);
  });
}
chrome.notifications.onClosed?.addListener(id => {
  void recordDelivery(id).catch(info);
});
chrome.notifications.onClicked.addListener(id => {
  if (id.startsWith(LOCAL_NOTICE)) {
    void (async () => {
      const state = await getState(), event = state.taskAlerts?.[id.slice(LOCAL_NOTICE.length)];
      if (!event || !rules.localAlertAccessible(state, event)) return;
      // A snooze belongs to one exact reply. Deadline and stuck events remain row visits.
      const result = await openTask(event.id, event.revision, false, event.kind === "snooze" ? "notice" : "row", {});
      if (result?.ok) await chrome.notifications.clear(id);
    })().catch(info);
    return;
  }
  if (!id.startsWith(REPLY_NOTICE)) return;
  const revision = id.slice(REPLY_NOTICE.length);
  // Start the navigation immediately, so opening protects this conversation
  // even if recording the delivery has to wait for the state lane.
  const navigation = openTask(revision.split("/")[0], revision, true, "notice", {});
  void recordDelivery(id).catch(info);
  void navigation.then(result => {
    if (rules.mayDismissNotice(result)) return chrome.notifications.clear(id);
  }).catch(info);
});

function wake(install = false) {
  void serialize(async () => {
    if (!await chrome.alarms.get(ALARM)) await chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
    if (install) await chrome.alarms.clear("tp-sync");
    await syncLeader({ install, nudge: true });
    const state = await getState();
    await syncNotices(state);
  }).catch(() => {});
}

chrome.runtime.onInstalled.addListener(() => { wake(true); surfaces.install(); });
chrome.runtime.onStartup.addListener(() => { wake(); surfaces.install(); });
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === ALARM) {
    wake();
    void returns.invalidate().catch(info);
  }
  if (alarm.name.startsWith(SNOOZE_ALARM)) {
    void serialize(async () => syncNotices(await getState())).catch(info);
  }
});

chrome.tabs.onUpdated.addListener((id, change) => {
  if (change.url || change.discarded) void returns.invalidate(id, change.url).catch(info);
  if (change.groupId !== undefined || change.url || change.status === "complete") surfaces.scheduleGroups();
  if (!(change.url || change.discarded !== undefined || change.frozen !== undefined || change.status === "complete")) return;
  focusEpoch++;
  void (async () => {
    await jumpReady;
    // onUpdated snapshots can arrive after a newer route already landed.
    // Only the actual current tab may release a versioned landing guard.
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (!tab) return;
    const cid = web.conversationId(tab.url);
    if (tab.active && (change.url || change.status === "complete" ||
        change.discarded === false || change.frozen === false)) {
      if (isPage(tab) || change.url) void signal(tab.id, { kind: "tp.route" }).catch(info);
      if (!isPage(tab)) surfaces.activate(id);
    }
    const currentGuard = jumpTabs.get(id);
    if ((change.url || change.status === "complete") && currentGuard &&
        !(currentGuard.deferredRead && currentGuard.visited) &&
        currentGuard.cid !== cid && tab.status === "complete" && tab.url !== "about:blank" &&
        (!tab.pendingUrl || tab.pendingUrl === tab.url)) await forgetJump(id, true);
    if (isPage(tab)) {
      if (isReady(tab) && tab.active) void rememberRecentDaTab(tab).catch(info);
      refreshLeader();
      if (change.url && tab.active) void relayActivity({ route: true }, { tab }).catch(() => {});
      if (tab.active && !jumpTabs.has(id) && !opening.has(cid) && (change.url || change.status === "complete")) {
        await serialize(() => markVisited(id, tab.windowId));
      }
    } else {
      if (change.url) void forgetRecentDaTab(id).catch(info);
      if ((await getLeader())?.tabId === id) refreshLeader();
    }
  })().catch(info);
});
chrome.tabs.onRemoved.addListener(id => {
  void returns.invalidate(id).catch(info);
  focusEpoch++;
  void forgetRecentDaTab(id).catch(info);
  const guard = jumpTabs.get(id);
  if (!(guard?.deferredRead && guard.visited)) void forgetJump(id);
  void getLeader().then(leader => { if (leader?.tabId === id) refreshLeader(); }).catch(info);
});
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  focusEpoch++;
  // tabs.update(active: true) also emits this event. A notice-driven focus
  // cannot serve as an independent user visit to a newer deferred reply.
  const jumpActivation = opening.has(jumpTabs.get(tabId)?.cid);
  surfaces.activate(tabId);
  void chrome.tabs.get(tabId).then(tab => rememberRecentDaTab(tab)).catch(info);
  // 切回 DataAgent 标签 = 用户在用它
  void (async () => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (isReady(tab)) await wakeLeaderActivity(web.conversationId(tab.url));
  })().catch(info);
  void (async () => {
    await jumpReady;
    const activeGuard = jumpTabs.get(tabId);
    if (activeGuard?.deferredRead && !jumpActivation && !opening.has(activeGuard.cid)) {
      const state = await getState();
      if (jumpTabs.get(tabId) === activeGuard && !opening.has(activeGuard.cid))
        await rebindDeferredRead(tabId, activeGuard, state, Date.now());
    }
    // A genuine switch away releases the previous tab's versioned protection.
    for (const id of [...jumpTabs.keys()]) {
      if (id === tabId) continue;
      const tab = await chrome.tabs.get(id).catch(() => null);
      const guard = jumpTabs.get(id);
      if (!(guard?.deferredRead && guard.visited) &&
          (!tab || tab.windowId === windowId && !tab.active)) await forgetJump(id, true);
    }
    await serialize(() => markVisited(tabId, windowId));
  })().catch(info);
});
chrome.windows.onFocusChanged.addListener(windowId => {
  focusEpoch++;
  if (windowId >= 0) void (async () => {
    await setRecentFocusedWindow(windowId);
    const [active] = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
    if (isReady(active)) await rememberRecentDaTab(active);
    const tabs = await chrome.tabs.query({ windowId, url: web.match }).catch(() => []);
    if (tabs.some(isReady)) await wakeLeaderActivity("");
  })().catch(info);
  const duringJump = opening.size > 0;
  void (async () => {
    await jumpReady;
    if (!duringJump && !opening.size) {
      const win = await chrome.windows.getLastFocused({}).catch(() => null);
      // Both blur and positive focus events can be delayed. Confirm the
      // reported window still matches the real foreground before releasing.
      const eventStillCurrent = win && (windowId >= 0 ? win.focused && win.id === windowId : !win.focused);
      if (eventStillCurrent) {
        const active = await foregroundTab();
        const activeGuard = active && jumpTabs.get(active.id);
        if (activeGuard?.deferredRead) {
          await rebindDeferredRead(active.id, activeGuard, await getState(), Date.now());
        }
        for (const id of [...jumpTabs.keys()]) {
          const tab = await chrome.tabs.get(id).catch(() => null);
          const guard = jumpTabs.get(id);
          if (!(guard?.deferredRead && guard.visited) &&
              (!tab || tab.windowId !== windowId)) await forgetJump(id, true);
        }
      }
    }
    await serialize(() => markVisited(undefined, windowId));
  })().catch(info);
});

chrome.action.onClicked.addListener(tab => {
  // Browser-protected pages cannot host content scripts. Opening a native
  // side panel must occur directly inside the user's toolbar gesture.
  if (!isPage(tab) && chrome.sidePanel?.open && Number.isInteger(tab.windowId)) {
    void chrome.sidePanel.open({ windowId: tab.windowId }).catch(info);
    return;
  }
  void (async () => {
    if (!isPage(tab) && await surfaces.toolbar(tab)) return;
    const candidates = isReady(tab) ? [tab] : await pages();
    const target = candidates.find(isReady) ?? (isPage(tab) ? tab : candidates.find(isPage));
    if (!target) {
      await chrome.tabs.create({ url: web.page, active: true });
      return;
    }
    if (target.id !== tab.id) await focusTab(target);
    const shown = await signal(target.id, { kind: "tp.show" });
    if (!shown && await probe(target)) {
      await signal(target.id, { kind: "tp.show" });
    }
  })().catch(info);
});

// Instantiate last: keep the original listener order for navigation and tests.
const returns = globalThis.TaskPulseReturnWorker.create({ signal, foregroundPage, matchesConversation, focusTab });
const surfaces = globalThis.TaskPulseSurfaceWorker.create({ web, rules, signal, getState });
