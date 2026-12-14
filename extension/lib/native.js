// Session IDs identify managed groups. After a reload, only a complete
// match can participate in a merge.
import { planWindow, tabUrl } from './plan.js';

const nativeKey = id => 'native:' + id;

async function localGroups(windowId) {
  const groups = await chrome.tabGroups.query({ windowId });
  return new Map(groups.filter(g => g.windowId === windowId && !g.shared).map(g => [g.id, g]));
}

// Chrome reports a cross-window move as removal followed by creation with
// the same ID. The source window can even close during the move.
export async function forgetRemovedGroup(id) {
  const live = await chrome.tabGroups.get(id).catch(() => null);
  if (!live || live.shared) await chrome.storage.session.remove(nativeKey(id));
}

async function rememberGroup(id, windowId, key) {
  await chrome.storage.session.set({ [nativeKey(id)]: { windowId, key } });
}

async function localOwnership(windowId, groups) {
  const stored = await chrome.storage.session.get([...groups.keys()].map(nativeKey));
  const owned = new Set();
  const bindings = {};
  for (const id of groups.keys()) {
    const owner = stored[nativeKey(id)];
    if (!owner) continue;
    owned.add(id);
    // Both groups are editable, but keep the destination's original ID.
    if (owner.windowId === windowId || bindings[owner.key] === undefined) bindings[owner.key] = id;
  }
  for (const [key, id] of Object.entries(bindings)) {
    if (stored[nativeKey(id)].windowId !== windowId) await rememberGroup(id, windowId, key);
  }
  return { owned, bindings };
}

// A missing entry protects the tab. A null entry removes it from our groups.
export function nativeTargets(tabs, groups, owned, prefs) {
  const targets = new Map();
  const splits = new Map();
  for (const tab of tabs) {
    if (tab.splitViewId >= 0) {
      if (!splits.has(tab.splitViewId)) splits.set(tab.splitViewId, []);
      splits.get(tab.splitViewId).push(tab.id);
    }
    if (tab.pinned || (tab.groupId !== -1 && !owned.has(tab.groupId))) continue;
    targets.set(tab.id, null);
  }
  if (prefs.nativeGroups) {
    for (const group of groups) {
      for (const { id } of group.tabs) if (targets.has(id)) targets.set(id, group.key);
    }
  }

  // Chrome moves split tabs together. Never separate them or pull a
  // protected tab along with its other half.
  for (const ids of splits.values()) {
    if (ids.length < 2 || ids.some(id => !targets.has(id))) {
      for (const id of ids) targets.delete(id);
    } else if (ids.some(id => targets.get(id) !== targets.get(ids[0]))) {
      for (const id of ids) targets.set(id, null);
    }
  }
  return targets;
}

// A reload can leave real groups in Chrome without their session IDs.
// Check every member, including tabs missing from the popup's groups.
export function matchingGroups(tabs, groups, planned, owned, prefs) {
  const matches = new Map();
  if (!prefs.nativeGroups || groups.size === owned.size) return matches;
  const byKey = new Map(planned.map(g => [g.key, g]));
  const members = new Map();
  for (const { id, groupId } of tabs) {
    if (!groups.has(groupId) || owned.has(groupId)) continue;
    if (!members.has(groupId)) members.set(groupId, []);
    members.get(groupId).push(id);
  }
  // First classify as if every local group were eligible. The real pass
  // below reapplies split constraints without the nonmatching groups.
  const expected = nativeTargets(tabs, planned, new Set(groups.keys()), prefs);
  for (const [id, ids] of members) {
    const group = groups.get(id);
    const plan = byKey.get(expected.get(ids[0]));
    if (!plan || group.shared || group.title !== plan.name || group.color !== plan.color) continue;
    if (ids.every(tabId => expected.get(tabId) === plan.key)) {
      matches.set(id, { key: plan.key, size: ids.length });
    }
  }
  return matches;
}

// chrome.tabs.group can move tabs between windows. Recheck both ends after
// any previous batch, as a tab may have moved or a group may now be empty.
async function unchanged(windowId, batch, groups) {
  const current = batch.length <= 8
    ? await Promise.all(batch.map(t => chrome.tabs.get(t.id)))
    : await chrome.tabs.query({ windowId });
  const byId = new Map(current.map(t => [t.id, t]));
  return batch.every(old => {
    const tab = byId.get(old.id);
    return tab && tab.windowId === windowId && !tab.pinned && tab.groupId === old.groupId &&
      (tab.groupId === -1 || groups.has(tab.groupId)) &&
      tab.splitViewId === old.splitViewId && tabUrl(tab) === tabUrl(old);
  });
}

export async function syncTabGroups({ windowId, rules, prefs, state }) {
  const groups = await localGroups(windowId);
  const { owned, bindings } = await localOwnership(windowId, groups);
  if (!prefs.nativeGroups && !owned.size) return true;
  const tabs = await chrome.tabs.query({ windowId });
  const view = planWindow({ windowId, tabs, rules, prefs, state });
  const matches = matchingGroups(tabs, groups, view.groups, owned, prefs);
  // Prefer an established destination. With no records left, move the
  // fewest tabs by keeping the largest matching group.
  for (const [id, { key, size }] of matches) {
    const dest = bindings[key];
    if (dest === undefined || (matches.has(dest) && size > matches.get(dest).size)) bindings[key] = id;
  }
  const eligible = new Set([...owned, ...matches.keys()]);
  const targets = nativeTargets(tabs, view.groups, eligible, prefs);
  const batches = new Map();
  for (const tab of tabs) {
    const key = targets.get(tab.id);
    // A match permits merging, never ungrouping a previously unknown group.
    if (key === null && matches.has(tab.groupId)) continue;
    if (key === undefined || tab.groupId === (key === null ? -1 : bindings[key])) continue;
    if (!batches.has(key)) batches.set(key, []);
    batches.get(key).push(tab);
  }

  for (const [key, batch] of batches) {
    const current = await localGroups(windowId);
    if (!await unchanged(windowId, batch, current)) return false;
    const tabIds = batch.map(t => t.id);
    if (key === null) {
      await chrome.tabs.ungroup(tabIds);
    } else if (current.has(bindings[key])) {
      await chrome.tabs.group({ groupId: bindings[key], tabIds });
      // Leave a standalone matching group alone until a merge actually happens.
      if (matches.has(bindings[key])) await rememberGroup(bindings[key], windowId, key);
    } else {
      bindings[key] = await chrome.tabs.group({ createProperties: { windowId }, tabIds });
      await rememberGroup(bindings[key], windowId, key);
    }
  }

  const after = batches.size ? await localGroups(windowId) : groups;
  for (const { key, name, color } of view.groups) {
    const group = after.get(bindings[key]);
    if (!group || (group.title === name && group.color === color)) continue;
    const current = await chrome.tabGroups.get(group.id);
    if (current.windowId !== windowId || current.shared) return false;
    await chrome.tabGroups.update(group.id, { title: name, color });
  }
  return true;
}
