// Only a group ID we created in this browser session grants permission to edit it.
// Names and colors can also belong to unrelated, user-created groups.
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
  // A manual group or a split can leave too few tabs for a site group.
  for (const group of groups) {
    if (!group.key.startsWith('site:')) continue;
    const eligible = group.tabs.filter(t => targets.get(t.id) === group.key);
    if (eligible.length < prefs.domainMinTabs) {
      for (const { id } of eligible) targets.set(id, null);
    }
  }
  return targets;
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
  const targets = nativeTargets(tabs, view.groups, owned, prefs);
  const batches = new Map();
  for (const tab of tabs) {
    const key = targets.get(tab.id);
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
