// Shared rules drive the popup and Chrome's tab strip independently.
import { hashColor, normalizeColor, pickColor, sitePattern } from './lib/match.js';
import { syncTabGroups } from './lib/native.js';
import { DEFAULT_PREFS, emptyWindowState, planWindow, sanitizeRules, urlMark } from './lib/plan.js';

const winKey = (id) => 'w:' + id;
const nativeKey = (id) => 'native:' + id;
const newId = () => crypto.randomUUID();
const report = (e) => console.warn('[Mado Tabs]', e?.message || e);

// A single transaction queue prevents concurrent read/modify/write operations
// (including writes from different popups) from losing rules or preferences.
let pending = Promise.resolve();
function enqueue(task) {
  const result = pending.then(task);
  pending = result.catch(() => {});
  return result;
}

async function profile() {
  const { prefs, rules = [] } = await chrome.storage.local.get(['prefs', 'rules']);
  return { prefs: { ...DEFAULT_PREFS, ...prefs }, rules };
}

function cleanPrefs(p = {}) {
  const out = {};
  if ('nativeGroups' in p) out.nativeGroups = !!p.nativeGroups;
  if ('domainModeDefault' in p) out.domainModeDefault = !!p.domainModeDefault;
  if ('domainMinTabs' in p) out.domainMinTabs = Math.min(10, Math.max(1, Math.round(Number(p.domainMinTabs)) || 2));
  if ('domainGranularity' in p) out.domainGranularity = p.domainGranularity === 'host' ? 'host' : 'site';
  if ('showCount' in p) out.showCount = !!p.showCount;
  if ('autoLayout' in p) out.autoLayout = !!p.autoLayout;
  return out;
}

function sameRules(a, b) {
  return a.length === b.length && a.every((r, i) =>
    ['id', 'name', 'patterns', 'color'].every((k) => r[k] === b[i][k]));
}

async function currentTab(windowId, tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (tab.windowId !== windowId) throw new Error('タブは別のウィンドウに移動しました');
  return tab;
}

async function run(msg) {
  const { windowId } = msg;
  if (!Number.isInteger(windowId) || windowId < 0) throw new Error('ウィンドウを特定できません');
  if (msg.type === 'activate') {
    const tab = await currentTab(windowId, msg.tabId);
    // Scope the operation itself to this window, even if the tab is dragged
    // elsewhere between the membership check and activation.
    if (!tab.active) await chrome.tabs.highlight({ windowId, tabs: tab.index });
    return;
  }

  const key = winKey(windowId);
  const [settings, stored, tabs] = await Promise.all([
    profile(), chrome.storage.session.get(key), chrome.tabs.query({ windowId }),
  ]);
  let { prefs, rules } = settings;
  const before = JSON.stringify(stored[key]);
  let state = stored[key] || emptyWindowState(prefs);
  const plan = () => planWindow({ windowId, tabs, rules, prefs, state });

  switch (msg.type) {
    case 'describe':
      break;
    case 'setRules':
      if (msg.previous && !sameRules(rules, msg.previous)) {
        throw new Error('別の画面で共通ルールが変更されました。入力をコピーして開き直してください。');
      }
      rules = sanitizeRules(msg.rules, { newId, pickColor, normalizeColor });
      await chrome.storage.local.set({ rules });
      break;
    case 'addSiteRule': {
      // Only the site key the user chose goes into the rule, never a URL.
      const site = plan().sites.find((s) => s.key === msg.siteKey);
      if (!site) throw new Error('サイト一覧が変わりました。もう一度お試しください。');
      rules.push({
        id: newId(), name: site.label, color: hashColor(site.key),
        patterns: sitePattern(site.key, prefs.domainGranularity),
      });
      await chrome.storage.local.set({ rules });
      break;
    }
    case 'setPrefs':
      prefs = { ...prefs, ...cleanPrefs(msg.prefs) };
      await chrome.storage.local.set({ prefs });
      break;
    case 'setDomainMode':
      state.domainMode = !!msg.on;
      break;
    case 'collapse': {
      const groups = plan().groups;
      const collapsed = msg.collapsed ?? groups.some((g) => !g.collapsed);
      state.collapsed = collapsed ? groups.map((g) => g.key) : [];
      break;
    }
    case 'toggleGroup': {
      const keys = new Set(state.collapsed);
      if (!keys.delete(msg.key)) keys.add(msg.key);
      state.collapsed = [...keys];
      break;
    }
    case 'detach': {
      const tab = await currentTab(windowId, msg.tabId);
      if (msg.detached) state.detached[tab.id] = urlMark(tab);
      else delete state.detached[tab.id];
      break;
    }
    case 'organize':
      state.detached = {};
      break;
    case 'reset':
      state = emptyWindowState(prefs);
      break;
    default:
      throw new Error('不明な操作です');
  }

  const view = plan();
  const liveKeys = new Set(view.groups.map((g) => g.key));
  state.collapsed = state.collapsed.filter((k) => liveKeys.has(k));
  const detached = new Set(view.ungrouped.filter((t) => t.detached).map((t) => String(t.id)));
  for (const id of Object.keys(state.detached)) if (!detached.has(id)) delete state.detached[id];
  if (before !== JSON.stringify(state)) {
    await chrome.storage.session.set({ [key]: state });
  }
  if (['setDomainMode', 'detach', 'organize', 'reset'].includes(msg.type)) schedule(windowId);
  return { windowId, domainMode: state.domainMode, prefs, ...view };
}

const handle = (msg) => enqueue(() => run(msg));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (sender.tab && sender.tab.windowId !== msg.windowId) {
    sendResponse({ ok: false, error: 'この画面を開き直してください。' });
    return false;
  }
  handle(msg).then(
    (data) => sendResponse({ ok: true, data }),
    (e) => sendResponse({ ok: false, error: String(e?.message || e) }),
  );
  return true;
});

// The popup may be closed. Keep ownership in session storage so it survives
// worker suspension, but never put native IDs into the shared rules.
async function syncWindow(windowId) {
  const key = winKey(windowId);
  const ids = nativeKey(windowId);
  const [win, settings, stored] = await Promise.all([
    chrome.windows.get(windowId).catch(() => null), profile(), chrome.storage.session.get([key, ids]),
  ]);
  if (win?.type !== 'normal' || (!settings.prefs.nativeGroups && !stored[ids])) return;
  const state = stored[key] || emptyWindowState(settings.prefs);
  if (!stored[key]) await chrome.storage.session.set({ [key]: state });
  const bindings = stored[ids] || {};
  const before = JSON.stringify(bindings);
  try {
    const done = await syncTabGroups({ windowId, ...settings, state, bindings });
    if (!done) schedule(windowId);
  } finally {
    // Keep IDs from successful batches even if a later tab moved or closed.
    if (JSON.stringify(bindings) !== before) {
      if (Object.keys(bindings).length) await chrome.storage.session.set({ [ids]: bindings });
      else await chrome.storage.session.remove(ids);
    }
  }
}

// Coalesce bursts without postponing a pending pass. Retries always use
// a fresh window snapshot, never stale tab IDs from before a drag.
const timers = new Map();
function schedule(windowId, attempt = 0) {
  if (!Number.isInteger(windowId) || windowId < 0 || timers.has(windowId)) return;
  const timer = setTimeout(() => {
    enqueue(async () => {
      if (timers.get(windowId) !== timer) return;
      timers.delete(windowId);
      await syncWindow(windowId);
    }).catch(e => {
      if (attempt < 4) schedule(windowId, attempt + 1);
      else report(e);
    });
  }, 60 * 2 ** attempt);
  timers.set(windowId, timer);
}

function scheduleAll() {
  chrome.windows.getAll({ windowTypes: ['normal'] }).then(windows => {
    for (const win of windows) schedule(win.id);
  }).catch(report);
}

chrome.runtime.onInstalled.addListener(scheduleAll);
chrome.runtime.onStartup.addListener(scheduleAll);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.rules || changes.prefs)) scheduleAll();
});

// Keep per-window defaults stable even if a different window changes prefs.
chrome.windows.onCreated.addListener((win) => {
  if (win.type !== 'normal') return;
  schedule(win.id);
  enqueue(async () => {
    const key = winKey(win.id);
    if ((await chrome.storage.session.get(key))[key]) return;
    await chrome.storage.session.set({ [key]: emptyWindowState((await profile()).prefs) });
  }).catch(report);
});

chrome.windows.onRemoved.addListener((id) => {
  clearTimeout(timers.get(id));
  timers.delete(id);
  enqueue(() => chrome.storage.session.remove([winKey(id), nativeKey(id)])).catch(report);
});

// A local exception expires when the tab leaves, even if it comes back
// before the popup is next opened.
function forgetTab(windowId, tabId) {
  enqueue(async () => {
    const key = winKey(windowId);
    const state = (await chrome.storage.session.get(key))[key];
    if (state?.detached?.[tabId] === undefined) return;
    delete state.detached[tabId];
    await chrome.storage.session.set({ [key]: state });
  }).catch(report);
}
chrome.tabs.onCreated.addListener(tab => schedule(tab.windowId));
chrome.tabs.onAttached.addListener((id, info) => schedule(info.newWindowId));
chrome.tabs.onDetached.addListener((id, info) => {
  forgetTab(info.oldWindowId, id);
  schedule(info.oldWindowId);
});
chrome.tabs.onRemoved.addListener((id, info) => {
  if (info.isWindowClosing) return;
  forgetTab(info.windowId, id);
  schedule(info.windowId);
});
chrome.tabs.onUpdated.addListener((id, info, tab) => {
  if ('url' in info || info.pinned) forgetTab(tab.windowId, id);
  if ('url' in info || 'status' in info || 'pinned' in info || 'groupId' in info || 'splitViewId' in info) {
    schedule(tab.windowId);
  }
});
chrome.tabs.onReplaced.addListener(id => {
  chrome.tabs.get(id).then(tab => schedule(tab.windowId), () => {});
});
chrome.tabGroups.onRemoved.addListener(group => schedule(group.windowId));

chrome.commands.onCommand.addListener((command, tab) => {
  const windowId = tab?.windowId;
  if (!Number.isInteger(windowId) || windowId < 0) return;
  if (command === 'toggle-collapse') handle({ type: 'collapse', windowId }).catch(report);
  if (command === 'organize-now') handle({ type: 'organize', windowId }).catch(report);
});

// Test entry point in the extension service worker.
globalThis.MadoTabs = { handle };
