// Classify one window's current tabs. No native group IDs,
// window references or browsing data are ever attached to a shared rule.
import { compileRules, findRule, hashColor, isNeutralUrl, siteOf } from './match.js';

export const DEFAULT_PREFS = {
  nativeGroups: true,
  domainModeDefault: true,
  domainMinTabs: 2,
  domainGranularity: 'site',
  showCount: true,
  autoLayout: false,
};

export function emptyWindowState(prefs = DEFAULT_PREFS) {
  return { domainMode: prefs.domainModeDefault, collapsed: [], detached: {} };
}

// A navigation can redirect or be cancelled. Only use the pending URL
// before the tab has its first committed page.
export const tabUrl = (tab) => tab.url || tab.pendingUrl || '';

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

export function planWindow({ windowId, tabs, rules, state, prefs }) {
  const compiled = compileRules(rules);
  const collapsed = new Set(state.collapsed);
  const groups = new Map();
  const sites = new Map();
  const loose = [];
  const counts = new Map();

  for (const tab of tabs) {
    if (tab.windowId !== windowId) continue;
    const url = tabUrl(tab);
    const detached = state.detached[tab.id] !== undefined && state.detached[tab.id] === urlMark(tab);
    const host = siteOf(url, 'host')?.key || '';
    const item = {
      id: tab.id, index: tab.index, title: tab.title || host || 'タイトルなし',
      host, active: !!tab.active, pinned: !!tab.pinned, detached,
    };
    if (tab.pinned || isNeutralUrl(url)) {
      loose.push(item);
      continue;
    }
    const rule = findRule(url, compiled);
    const site = rule ? null : siteOf(url, prefs.domainGranularity);
    if (site) {
      const entry = sites.get(site.key) || { ...site, count: 0 };
      entry.count++;
      sites.set(site.key, entry);
    }
    if (detached || (!rule && !(site && state.domainMode))) {
      loose.push(item);
      continue;
    }
    const key = rule ? 'rule:' + rule.id : 'site:' + site.key;
    if (!groups.has(key)) {
      groups.set(key, {
        key, name: rule ? rule.name || '名前なし' : site.label,
        color: rule ? rule.color : hashColor(site.key),
        collapsed: collapsed.has(key), tabs: [],
      });
    }
    groups.get(key).tabs.push(item);
    if (rule) counts.set(rule.id, (counts.get(rule.id) || 0) + 1);
  }

  // Only tabs in this window count towards the site threshold.
  for (const [key, group] of groups) {
    if (key.startsWith('site:') && group.tabs.length < prefs.domainMinTabs) {
      loose.push(...group.tabs);
      groups.delete(key);
    }
  }
  const ordered = [...groups.values()];
  if (prefs.autoLayout) {
    const rank = new Map(rules.map((r, i) => ['rule:' + r.id, i]));
    ordered.sort((a, b) => (rank.get(a.key) ?? rules.length) - (rank.get(b.key) ?? rules.length));
  }
  return {
    groups: ordered,
    ungrouped: loose.sort((a, b) => a.index - b.index),
    rules: rules.map((r) => ({ ...r, count: counts.get(r.id) || 0 })),
    sites: [...sites.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
  };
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
