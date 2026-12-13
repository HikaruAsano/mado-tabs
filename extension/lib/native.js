// Only a group ID we created in this window grants permission to edit it.
// Names and colors can also belong to unrelated, user-created groups.
import { planWindow, tabUrl } from './plan.js';

async function localGroups(windowId) {
  const groups = await chrome.tabGroups.query({ windowId });
  return new Map(groups.filter(g => g.windowId === windowId && !g.shared).map(g => [g.id, g]));
}

function prune(bindings, groups) {
  for (const [key, id] of Object.entries(bindings)) {
    if (!groups.has(id)) delete bindings[key];
  }
}

// A missing entry protects the tab. A null entry removes it from our groups.
export function nativeTargets(tabs, groups, bindings, prefs) {
  const owned = new Set(Object.values(bindings));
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

export async function syncTabGroups({ windowId, rules, prefs, state, bindings }) {
  const [tabs, groups] = await Promise.all([chrome.tabs.query({ windowId }), localGroups(windowId)]);
  prune(bindings, groups);
  const view = planWindow({ windowId, tabs, rules, prefs, state });
  const targets = nativeTargets(tabs, view.groups, bindings, prefs);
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
    }
  }

  const after = batches.size ? await localGroups(windowId) : groups;
  prune(bindings, after);
  for (const { key, name, color } of view.groups) {
    const group = after.get(bindings[key]);
    if (!group || (group.title === name && group.color === color)) continue;
    const current = await chrome.tabGroups.get(group.id);
    if (current.windowId !== windowId || current.shared) return false;
    await chrome.tabGroups.update(group.id, { title: name, color });
  }
  return true;
}
