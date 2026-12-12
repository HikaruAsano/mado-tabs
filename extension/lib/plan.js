// Pure planning for one window: given its tabs, groups and window state,
// decide which of our groups every tab should be in. No chrome.* calls.

import { compileRules, findRule, hashColor, isNeutralUrl, siteLabel, siteOf, sitePattern } from './match.js';

export const RULE = 'rule:';
export const SITE = 'site:';

export const DEFAULT_PREFS = {
  domainModeDefault: true, // new windows group by site out of the box
  domainMinTabs: 2,        // a site gets its own group from this many tabs
  domainGranularity: 'site',
  showCount: true,         // "Name (3)" while a group is collapsed
  autoLayout: false,       // keep rule groups at the left, in rule order
};

export function emptyWindowState(prefs = DEFAULT_PREFS) {
  return { rules: [], domainMode: !!prefs.domainModeDefault, bindings: {}, applied: {}, detached: {}, lastGroups: {} };
}

export const tabUrl = (tab) => tab.pendingUrl || tab.url || '';

// A compact change detector for manual moves. A data URL can otherwise
// consume the session quota on its own. This is not an authentication token.
export function urlMark(tab) {
  const url = tabUrl(tab);
  let a = 0, b = 0;
  for (let i = 0; i < url.length; i++) {
    a = (Math.imul(a, 31) + url.charCodeAt(i)) >>> 0;
    b = (Math.imul(b, 65599) + url.charCodeAt(i)) >>> 0;
  }
  return `${url.length}:${a}:${b}`;
}

export function desiredTitle(base, collapsed, count) {
  return collapsed && count > 0 ? `${base} (${count})`.trim() : base;
}

// Where a tab would go on its own merits, ignoring which group it is in now.
export function classify(tab, compiled, state, prefs) {
  const url = tabUrl(tab);
  if (isNeutralUrl(url)) return { kind: 'neutral' };
  const rule = findRule(url, compiled);
  if (rule) return { kind: 'rule', key: RULE + rule.id };
  if (state.domainMode) {
    const site = siteOf(url, prefs.domainGranularity);
    if (site) return { kind: 'site', key: SITE + site.key };
  }
  return { kind: 'none' };
}

// Title and color a group bound to `key` should have (null if the key's rule
// is gone).
export function lookFor(key, state, prefs) {
  if (key.startsWith(RULE)) {
    const rule = (state.rules || []).find((r) => RULE + r.id === key);
    return rule ? { base: rule.name, color: rule.color } : null;
  }
  const siteKey = key.slice(SITE.length);
  return { base: siteLabel(siteKey, prefs.domainGranularity), color: hashColor(siteKey) };
}

// groupId -> key, for bindings whose group still exists in this window.
export function managedGroups(state, groups) {
  const ids = new Set(groups.filter((g) => !g.shared).map((g) => g.id));
  const managed = new Map();
  for (const [key, gid] of Object.entries(state.bindings || {})) {
    if (ids.has(gid) && !managed.has(gid)) managed.set(gid, key);
  }
  return managed;
}

/**
 * targets: Map(tabId -> key | null)
 *   key  -> the tab belongs in our group for `key`
 *   null -> the tab must not be in any of our groups
 *   (tabs missing from the map are left exactly where they are)
 */
export function planWindow({ tabs, groups, state, prefs }) {
  const managed = managedGroups(state, groups);
  const boundKeys = new Set(managed.values());
  const compiled = compileRules(state.rules);
  const targets = new Map();
  const siteTabs = new Map();
  const splits = new Map();

  for (const tab of tabs) {
    if (tab.splitViewId >= 0) {
      if (!splits.has(tab.splitViewId)) splits.set(tab.splitViewId, []);
      splits.get(tab.splitViewId).push(tab.id);
    }
    if (tab.pinned) continue;
    const grouped = tab.groupId !== undefined && tab.groupId !== -1;
    if (grouped && !managed.has(tab.groupId)) continue;
    const mark = state.detached?.[tab.id];
    if (mark !== undefined && mark === urlMark(tab)) continue;
    const c = classify(tab, compiled, state, prefs);
    if (c.kind !== 'neutral') targets.set(tab.id, c.key ?? null);
  }

  // Chrome moves split tabs as a unit. A protected half protects both.
  // With conflicting destinations keep the split together, outside our groups.
  for (const ids of splits.values()) {
    if (ids.length < 2 || ids.some((id) => !targets.has(id))) {
      for (const id of ids) targets.delete(id);
    } else if (ids.some((id) => targets.get(id) !== targets.get(ids[0]))) {
      for (const id of ids) targets.set(id, null);
    }
  }
  for (const [id, key] of targets) {
    if (!key?.startsWith(SITE)) continue;
    if (!siteTabs.has(key)) siteTabs.set(key, []);
    siteTabs.get(key).push(id);
  }

  // A site group is created once enough tabs share the site, and kept while
  // it still has at least one, so groups don't flicker in and out.
  const min = Math.max(1, Number(prefs.domainMinTabs) || 1);
  for (const [key, ids] of siteTabs) {
    const keep = ids.length >= min || boundKeys.has(key);
    for (const id of ids) targets.set(id, keep ? key : null);
  }
  return { targets, managed };
}

// The user renamed or recolored one of our groups in Chrome's own UI. For a
// rule group the rule follows the edit; a site group becomes a rule so the
// new name sticks. Returns true if the state changed.
export function absorbUserEdits({ groups, state, prefs, newId }) {
  let changed = false;
  const byId = new Map(groups.map((g) => [g.id, g]));
  for (const [gid, key] of managedGroups(state, groups)) {
    const g = byId.get(gid);
    const last = state.applied?.[gid];
    if (!last || (g.title === last.title && g.color === last.color)) continue;
    const look = lookFor(key, state, prefs);
    if (!look) continue;
    // Only strip the exact counter we appended. Color-only edits never rename.
    let base = g.title === last.title ? look.base : String(g.title || '');
    const suffix = `(${last.count})`;
    if (g.title !== last.title && last.count && (base === suffix || base.endsWith(' ' + suffix))) {
      base = base.slice(0, -suffix.length).trimEnd();
    }
    if (key.startsWith(RULE)) {
      const rule = state.rules.find((r) => RULE + r.id === key);
      if (base !== rule.name) rule.name = base;
      if (g.color !== last.color) rule.color = g.color;
    } else if (base !== look.base || g.color !== last.color) {
      const rule = { id: newId(), name: base, color: g.color, patterns: sitePattern(key.slice(SITE.length), prefs.domainGranularity) };
      state.rules.push(rule);
      delete state.bindings[key];
      state.bindings[RULE + rule.id] = gid;
    }
    state.applied[gid] = { title: g.title, color: g.color };
    changed = true;
  }
  return changed;
}

// lastGroups is where every tab was at the end of our last pass, our own
// moves included, so a tab whose group differs now was moved by someone else:
// the user. If that involved one of our groups (pulled out of it, or dropped
// into it), remember the tab and leave it there until it navigates.
// Comparing snapshots instead of reacting to events means a pass that runs
// before the event arrives can't undo the user's move.
export function detectUserMoves({ tabs, state }) {
  const ours = new Set(Object.values(state.bindings || {}));
  for (const t of tabs) {
    if (t.pinned) {
      delete state.detached[t.id];
      continue;
    }
    const prev = state.lastGroups?.[t.id];
    if (prev === undefined || prev === t.groupId) continue;
    if ((prev !== -1 && ours.has(prev)) || ours.has(t.groupId)) state.detached[t.id] = urlMark(t);
  }
}

// Drop anything that refers to tabs or groups that no longer exist here.
export function pruneState(state, tabs, groups) {
  const groupIds = new Set(groups.filter((g) => !g.shared).map((g) => g.id));
  const byId = new Map(tabs.map((t) => [t.id, t]));
  for (const [key, gid] of Object.entries(state.bindings)) if (!groupIds.has(gid)) delete state.bindings[key];
  for (const gid of Object.keys(state.applied)) if (!groupIds.has(Number(gid))) delete state.applied[gid];
  for (const [tabId, mark] of Object.entries(state.detached)) {
    const tab = byId.get(Number(tabId));
    if (!tab || urlMark(tab) !== mark) delete state.detached[tabId];
  }
}

// Rule list as it should be stored: trimmed, with ids and valid colors.
export function sanitizeRules(rules, { newId, pickColor, normalizeColor }) {
  const out = [];
  for (const r of Array.isArray(rules) ? rules : []) {
    const rule = {
      id: typeof r.id === 'string' && r.id ? r.id : newId(),
      name: String(r.name ?? '').trim(),
      patterns: String(r.patterns ?? '').trim(),
      color: normalizeColor(r.color) || pickColor(out),
    };
    if (!out.some((x) => x.id === rule.id)) out.push(rule);
  }
  return out;
}
