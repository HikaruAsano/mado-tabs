// Mado Tabs service worker.
//
// Rules belong to one window. Everything about tabs and windows is kept in
// chrome.storage.session, which lives in memory only: it is never written to
// disk or synced, it disappears when Chrome quits, and each window has its own
// entry that is deleted as soon as that window closes. Only the preferences
// (chrome.storage.local) survive a restart.

import {
  compileRules, findRule, hashColor, isNeutralUrl, normalizeColor, pickColor, siteLabel, siteOf, sitePattern,
} from './lib/match.js';
import {
  DEFAULT_PREFS, RULE, SITE, absorbUserEdits, desiredTitle, detectUserMoves, emptyWindowState,
  lookFor, managedGroups, planWindow, pruneState, sanitizeRules, tabUrl,
} from './lib/plan.js';

// ------------------------------------------------------------------ storage

const winKey = (windowId) => `w:${windowId}`;
const newId = () => `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

async function getPrefs() {
  const { prefs } = await chrome.storage.local.get('prefs');
  return { ...DEFAULT_PREFS, ...(prefs || {}) };
}

async function loadWin(windowId, prefs) {
  const key = winKey(windowId);
  const got = await chrome.storage.session.get(key);
  return got[key] || emptyWindowState(prefs || (await getPrefs()));
}

async function saveWin(windowId, st) {
  try {
    await chrome.storage.session.set({ [winKey(windowId)]: st });
  } catch (e) {
    if (!/quota|exceeded|bytes/i.test(e?.message)) throw e;
    throw new Error('一時保存の容量が足りません。ルールを短くするか、不要なルールを削除してください。');
  }
}
const dropWin = (windowId) => chrome.storage.session.remove(winKey(windowId));

// ------------------------------------------------------------- scheduling

const report = (e) => console.warn('[Mado Tabs]', e?.message || e);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const DRAGGING = /user may be dragging|cannot be edited right now/i;

// A drag can finish in another window. Retry the whole operation, including
// the reads, never a captured list of tab IDs or a captured group ID.
class ChangedWindow extends Error {}
const revisions = new Map();
const revision = (id) => revisions.get(id) || 0;
function membershipChanged(windowId) {
  revisions.set(windowId, revision(windowId) + 1);
  schedule(windowId);
}

function checkWindow(windowId, version) {
  if (revision(windowId) !== version) throw new ChangedWindow('タブが別のウィンドウに移動しました');
}

const DISAPPEARED = /No (?:tab|group) with id/i;
async function retry(fn, tries = 6) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const dragging = DRAGGING.test(e?.message || '');
      if (i >= tries || !(dragging || e instanceof ChangedWindow || DISAPPEARED.test(e?.message))) throw e;
      await sleep(dragging ? 250 * (i + 1) : 50);
    }
  }
}

// One task at a time per window, so two events can never both create a group.
const queues = new Map();
function enqueue(windowId, task) {
  const run = (queues.get(windowId) || Promise.resolve()).then(task);
  queues.set(windowId, run.catch(() => {}));
  return run;
}

// Events come in bursts; reconcile a window once things settle.
const timers = new Map();
const recentRuns = new Map();
function schedule(windowId, delay = 120) {
  if (typeof windowId !== 'number' || windowId < 0) return;
  const now = Date.now();
  const runs = (recentRuns.get(windowId) || []).filter((t) => now - t < 3000);
  recentRuns.set(windowId, runs);
  if (runs.length > 25) delay = Math.max(delay, 2000); // never spin, whatever happens
  clearTimeout(timers.get(windowId));
  timers.set(windowId, setTimeout(() => {
    timers.delete(windowId);
    recentRuns.get(windowId)?.push(Date.now());
    enqueue(windowId, () => reconcile(windowId)).catch((e) => {
      report(e);
      if (DRAGGING.test(e?.message || '')) schedule(windowId, 1000);
    });
  }, delay));
}

async function scheduleAll(delay = 200) {
  for (const w of await chrome.windows.getAll({ windowTypes: ['normal'] })) schedule(w.id, delay);
}

// ---------------------------------------------------------------- reconcile

const snapshot = async (windowId) => {
  const [tabs, groups] = await Promise.all([
    chrome.tabs.query({ windowId }),
    chrome.tabGroups.query({ windowId }),
  ]);
  return {
    tabs: tabs.filter((t) => t.windowId === windowId),
    groups: groups.filter((g) => g.windowId === windowId),
  };
};

function reconcile(windowId, organize = false) {
  return retry(() => reconcileOnce(windowId, organize));
}

async function reconcileOnce(windowId, organize) {
  let win;
  try { win = await chrome.windows.get(windowId); } catch { return; }
  if (win.type !== 'normal') return;
  const prefs = await getPrefs();
  const st = await loadWin(windowId, prefs);
  const version = revision(windowId);
  const { tabs, groups } = await snapshot(windowId);
  checkWindow(windowId, version);
  if (organize) st.detached = {};
  else detectUserMoves({ tabs, state: st });
  pruneState(st, tabs, groups);
  absorbUserEdits({ groups, state: st, prefs, newId });

  const { targets, managed } = planWindow({ tabs, groups, state: st, prefs });
  // Record only successful edits. If a later batch fails, the next pass can
  // still distinguish our earlier edits from a user's changes.
  st.lastGroups = Object.fromEntries(tabs.map((t) => [t.id, t.groupId]));
  try {
    let after = { tabs, groups };
    if (await applyTargets(windowId, version, st, tabs, targets, managed)) {
      after = await snapshot(windowId);
      checkWindow(windowId, version);
      detectUserMoves({ tabs: after.tabs, state: st });
      pruneState(st, after.tabs, after.groups);
      st.lastGroups = Object.fromEntries(after.tabs.map((t) => [t.id, t.groupId]));
    }
    await syncLooks(windowId, version, st, prefs, after);
    if (prefs.autoLayout) await layout(windowId, version, st, after.tabs);
  } finally {
    await saveWin(windowId, st);
  }
}

// Small edits (often a single tab) need not read every tab in a large
// window again. For large batches use a single window-scoped query.
async function batchTabs(windowId, batch) {
  if (batch.length <= 8) return Promise.all(batch.map((t) => chrome.tabs.get(t.id)));
  const tabs = await chrome.tabs.query({ windowId });
  const byId = new Map(tabs.map((t) => [t.id, t]));
  return batch.map((t) => byId.get(t.id));
}

// Chrome can move tabs across windows when grouping. Check both ends of
// every batch immediately before dispatch, including after previous batches
// have emptied a group. Only a live binding in this window grants ownership.
async function applyTargets(windowId, version, st, tabs, targets, managed) {
  const moves = new Map();
  for (const tab of tabs) {
    if (!targets.has(tab.id)) continue;
    const want = targets.get(tab.id);
    if (want === (managed.get(tab.groupId) ?? null)) continue;
    if (!moves.has(want)) moves.set(want, []);
    moves.get(want).push(tab);
  }

  for (const [key, batch] of moves) {
    const bound = key === null ? undefined : st.bindings[key];
    const hasSource = batch.some((t) => t.groupId !== -1);
    // An earlier batch can have emptied the destination. In that case a
    // fresh group must be created locally, never looked up by name.
    const [groups, current] = await Promise.all([
      hasSource || bound !== undefined ? chrome.tabGroups.query({ windowId }) : [],
      batchTabs(windowId, batch),
    ]);
    checkWindow(windowId, version);
    const local = new Set(groups.filter((g) => g.windowId === windowId && !g.shared).map((g) => g.id));
    for (const [i, old] of batch.entries()) {
      const t = current[i];
      if (!t || t.windowId !== windowId || t.pinned || t.groupId !== old.groupId ||
          t.splitViewId !== old.splitViewId || tabUrl(t) !== tabUrl(old) ||
          (t.groupId !== -1 && !local.has(t.groupId))) {
        throw new ChangedWindow('整理中にタブの状態が変わりました');
      }
    }
    const tabIds = batch.map((t) => t.id);
    let gid = -1;
    if (key === null) {
      await chrome.tabs.ungroup(tabIds);
    } else if (managed.get(bound) === key && local.has(bound)) {
      gid = await chrome.tabs.group({ groupId: bound, tabIds });
    } else {
      gid = await chrome.tabs.group({ tabIds, createProperties: { windowId } });
      st.bindings[key] = gid;
    }
    for (const id of tabIds) st.lastGroups[id] = gid;
  }
  return moves.size > 0;
}

async function liveGroup(windowId, version, gid) {
  const g = await chrome.tabGroups.get(gid);
  checkWindow(windowId, version);
  if (g.windowId !== windowId || g.shared) throw new ChangedWindow('グループの所属が変わりました');
  return g;
}

async function syncLooks(windowId, version, st, prefs, { tabs, groups }) {
  const counts = new Map();
  for (const t of tabs) if (t.groupId !== -1) counts.set(t.groupId, (counts.get(t.groupId) || 0) + 1);
  const byId = new Map(groups.map((g) => [g.id, g]));
  for (const [gid, key] of managedGroups(st, groups)) {
    const g = byId.get(gid);
    const look = lookFor(key, st, prefs);
    if (!look) continue;
    const last = st.applied[gid];
    if (last && (g.title !== last.title || g.color !== last.color)) {
      throw new ChangedWindow('整理中にグループが編集されました');
    }
    const count = g.collapsed && prefs.showCount ? counts.get(gid) || 0 : 0;
    const title = desiredTitle(look.base, g.collapsed, count);
    if (g.title !== title || g.color !== look.color) {
      const current = await liveGroup(windowId, version, gid);
      if (current.title !== g.title || current.color !== g.color || current.collapsed !== g.collapsed) {
        throw new ChangedWindow('整理中にグループが編集されました');
      }
      await chrome.tabGroups.update(gid, { title, color: look.color });
    }
    st.applied[gid] = { title, color: look.color, count };
  }
}

// Rule groups to the left (after pinned tabs), in the order of the rules.
async function layout(windowId, version, st, tabs) {
  const order = st.rules.map((r) => st.bindings[RULE + r.id]).filter((gid) => gid !== undefined);
  let offset = tabs.filter((t) => t.pinned).length;
  for (const gid of order) {
    const members = tabs.filter((t) => t.groupId === gid);
    if (!members.length) continue;
    if (Math.min(...members.map((t) => t.index)) !== offset) {
      await liveGroup(windowId, version, gid);
      await chrome.tabGroups.move(gid, { index: offset });
      tabs = await chrome.tabs.query({ windowId });
    }
    offset += members.length;
  }
}

// ------------------------------------------------------------------ actions

async function setCollapsed(windowId, collapsed) {
  // Resolve the toggle once, so retrying a partial collapse cannot reverse it.
  await retry(async () => {
    const st = await loadWin(windowId);
    const version = revision(windowId);
    const { tabs, groups } = await snapshot(windowId);
    const managed = managedGroups(st, groups);
    const active = tabs.find((t) => t.active);
    const others = groups.filter((g) => managed.has(g.id) && g.id !== active?.groupId);
    collapsed ??= others.some((g) => !g.collapsed);
    for (const g of others) {
      if (g.collapsed === collapsed) continue;
      await liveGroup(windowId, version, g.id);
      await chrome.tabGroups.update(g.id, { collapsed });
    }
  });
}

// Forget this window's rules and take its tabs out of our groups.
async function resetWindow(windowId) {
  const prefs = await getPrefs();
  const st = await loadWin(windowId, prefs);
  await retry(async () => {
    const version = revision(windowId);
    const { tabs, groups } = await snapshot(windowId);
    checkWindow(windowId, version);
    const managed = managedGroups(st, groups);
    const ids = tabs.filter((t) => managed.has(t.groupId)).map((t) => t.id);
    if (ids.length) await chrome.tabs.ungroup(ids);
  });
  await saveWin(windowId, { ...emptyWindowState(prefs), domainMode: false });
}

// A pattern that matches this tab: its host for web pages, else the URL itself.
function patternFor(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') return sitePattern(siteOf(url, 'host').key, 'host');
  } catch { /* fall through */ }
  return url.replace(/[?#].*$/, '');
}

// Turn a group the user made into a rule of this window (it keeps its tabs).
async function adoptGroup(windowId, groupId) {
  const st = await loadWin(windowId);
  const version = revision(windowId);
  const { tabs, groups } = await snapshot(windowId);
  checkWindow(windowId, version);
  const g = groups.find((item) => item.id === groupId);
  if (!g || g.shared || managedGroups(st, groups).has(groupId)) throw new Error('このグループはルール化できません');
  const urls = tabs.filter((t) => t.groupId === groupId).map(tabUrl).filter((u) => !isNeutralUrl(u));
  const patterns = [...new Set(urls.map(patternFor))].filter(Boolean);
  if (!patterns.length) throw new Error('ルールにできるページがありません');
  const rule = { id: newId(), name: g.title || patterns[0].replace(/^host:/, ''), color: g.color, patterns: patterns.join(' ') };
  st.rules.push(rule);
  st.bindings[RULE + rule.id] = groupId;
  st.applied[groupId] = { title: g.title, color: g.color };
  await saveWin(windowId, st);
  await reconcile(windowId);
}

// "+" on a site in the popup: a rule for that site, reusing its group if any.
async function addSiteRule(windowId, siteKey) {
  const prefs = await getPrefs();
  const st = await loadWin(windowId, prefs);
  const rule = {
    id: newId(), name: siteLabel(siteKey, prefs.domainGranularity),
    color: hashColor(siteKey), patterns: sitePattern(siteKey, prefs.domainGranularity),
  };
  st.rules.push(rule);
  const gid = st.bindings[SITE + siteKey];
  if (gid !== undefined) {
    delete st.bindings[SITE + siteKey];
    st.bindings[RULE + rule.id] = gid;
  }
  await saveWin(windowId, st);
  await reconcile(windowId);
}

function cleanPrefs(p = {}) {
  const out = {};
  if ('domainModeDefault' in p) out.domainModeDefault = !!p.domainModeDefault;
  if ('domainMinTabs' in p) out.domainMinTabs = Math.min(10, Math.max(1, Math.round(Number(p.domainMinTabs)) || 2));
  if ('domainGranularity' in p) out.domainGranularity = p.domainGranularity === 'host' ? 'host' : 'site';
  if ('showCount' in p) out.showCount = !!p.showCount;
  if ('autoLayout' in p) out.autoLayout = !!p.autoLayout;
  return out;
}

// What the popup shows for one window.
async function describe(windowId) {
  const prefs = await getPrefs();
  const st = await loadWin(windowId, prefs);
  const { tabs, groups } = await snapshot(windowId);
  const active = tabs.find((t) => t.active);
  const managed = managedGroups(st, groups);
  const compiled = compileRules(st.rules);
  const ruleCounts = {};
  const sites = new Map();
  const counts = new Map();
  for (const t of tabs) {
    counts.set(t.groupId, (counts.get(t.groupId) || 0) + 1);
    const url = tabUrl(t);
    const rule = findRule(url, compiled);
    if (rule) {
      ruleCounts[rule.id] = (ruleCounts[rule.id] || 0) + 1;
      continue;
    }
    const s = siteOf(url, prefs.domainGranularity);
    if (!s) continue;
    const e = sites.get(s.key) || { key: s.key, label: s.label, count: 0 };
    e.count += 1;
    sites.set(s.key, e);
  }
  const manualGroups = groups
    .filter((g) => !g.shared && !managed.has(g.id))
    .map((g) => ({ id: g.id, title: g.title, color: g.color, count: counts.get(g.id) || 0 }));
  return {
    windowId,
    rules: st.rules.map((r) => ({ ...r, count: ruleCounts[r.id] || 0 })),
    domainMode: st.domainMode,
    prefs,
    sites: [...sites.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
    manualGroups,
    groupCount: managed.size,
    // the group holding the active tab is never collapsed, so it doesn't count
    anyExpanded: groups.some((g) => managed.has(g.id) && !g.collapsed && g.id !== active?.groupId),
  };
}

// ----------------------------------------------------------------- messages

async function handle(msg) {
  const { windowId } = msg;
  if (!Number.isInteger(windowId) || windowId < 0) throw new Error('ウィンドウを特定できません');
  const inWindow = (task) => enqueue(windowId, async () => {
    await task();
    return describe(windowId);
  });
  switch (msg.type) {
    case 'describe':
      return enqueue(windowId, () => describe(windowId));
    case 'setRules':
      return inWindow(async () => {
        const st = await loadWin(windowId);
        if (msg.previous && (msg.previous.length !== st.rules.length || st.rules.some((r, i) =>
          ['id', 'name', 'patterns', 'color'].some((key) => r[key] !== msg.previous[i][key])))) {
          throw new Error('編集中にルールが変更されました。入力内容をコピーし、画面を開き直してください。');
        }
        st.rules = sanitizeRules(msg.rules, { newId, pickColor, normalizeColor });
        await saveWin(windowId, st);
        await reconcile(windowId);
      });
    case 'setDomainMode':
      return inWindow(async () => {
        const st = await loadWin(windowId);
        st.domainMode = !!msg.on;
        await saveWin(windowId, st);
        await reconcile(windowId);
      });
    case 'organize':
      return inWindow(() => reconcile(windowId, true));
    case 'collapse':
      return inWindow(async () => {
        await setCollapsed(windowId, !!msg.collapsed);
        await reconcile(windowId);
      });
    case 'reset':
      return inWindow(() => resetWindow(windowId));
    case 'adoptGroup':
      return inWindow(() => adoptGroup(windowId, msg.groupId));
    case 'addSiteRule':
      return inWindow(() => addSiteRule(windowId, msg.siteKey));
    case 'setPrefs': {
      await enqueue('prefs', async () => {
        const prefs = { ...(await getPrefs()), ...cleanPrefs(msg.prefs) };
        await chrome.storage.local.set({ prefs });
      });
      await scheduleAll(50);
      return enqueue(windowId, () => describe(windowId));
    }
    default:
      throw new Error(`unknown message: ${msg.type}`);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  handle(msg).then(
    (data) => sendResponse({ ok: true, data }),
    (e) => sendResponse({ ok: false, error: String(e?.message || e) }),
  );
  return true;
});

// ------------------------------------------------------------------- events

chrome.tabs.onCreated.addListener((tab) => schedule(tab.windowId));

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  // Pin/unpin can finish entirely inside the debounce interval. Forget the
  // old group even if no snapshot ever observed the tab while it was pinned.
  if (info.pinned === true) {
    enqueue(tab.windowId, async () => {
      const st = await loadWin(tab.windowId);
      delete st.lastGroups[tabId];
      delete st.detached[tabId];
      await saveWin(tab.windowId, st);
    }).catch(report);
  }
  if ('url' in info || 'splitViewId' in info || 'pinned' in info ||
      'groupId' in info || info.status === 'loading') schedule(tab.windowId);
});

chrome.tabs.onRemoved.addListener((tabId, { windowId, isWindowClosing }) => {
  if (!isWindowClosing) schedule(windowId);
});

chrome.tabs.onAttached.addListener((tabId, { newWindowId }) => membershipChanged(newWindowId));
chrome.tabs.onDetached.addListener((tabId, { oldWindowId }) => membershipChanged(oldWindowId));
chrome.tabs.onReplaced.addListener((addedTabId) => {
  chrome.tabs.get(addedTabId).then((t) => schedule(t.windowId), () => {});
});

chrome.tabGroups.onUpdated.addListener((g) => schedule(g.windowId));
chrome.tabGroups.onRemoved.addListener((g) => schedule(g.windowId));

// A closed window takes its rules with it.
chrome.windows.onRemoved.addListener((windowId) => {
  clearTimeout(timers.get(windowId));
  timers.delete(windowId);
  recentRuns.delete(windowId);
  revisions.delete(windowId);
  enqueue(windowId, () => dropWin(windowId)).catch(report).finally(() => queues.delete(windowId));
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  const windowId = tab?.windowId ?? (await chrome.windows.getLastFocused()).id;
  if (command === 'toggle-collapse') enqueue(windowId, () => setCollapsed(windowId)).catch(report);
  if (command === 'organize-now') enqueue(windowId, () => reconcile(windowId, true)).catch(report);
});

chrome.runtime.onInstalled.addListener(() => scheduleAll());
chrome.runtime.onStartup.addListener(() => scheduleAll());

// For tests and debugging from the service worker console.
globalThis.MadoTabs = { handle, reconcile, loadWin, getPrefs, describe };
