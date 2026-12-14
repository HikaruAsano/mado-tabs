// Unit tests for the pure logic. Needs a JS engine with ES modules and the
// WHATWG URL API: run_tests.py loads it in headless Chrome (tests/unit.html);
// `node tests/unit.mjs` works too.

import * as M from '../extension/lib/match.js';
import { matchingGroups, nativeTargets } from '../extension/lib/native.js';
import * as P from '../extension/lib/plan.js';

const log = typeof print === 'function' ? print : console.log; // eslint-disable-line no-undef
let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (e) {
    failed += 1;
    failures.push(`${name}: ${e.message}`);
    log(`FAIL ${name}\n     ${e.message}`);
  }
}

function eq(actual, expected, what = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what} expected ${b}, got ${a}`);
}

const rule = (id, patterns, name = id, color = 'blue') => ({ id, name, patterns, color });
const tab = (id, url, extra = {}) => ({ id, url, windowId: 1, groupId: -1, pinned: false, index: id, ...extra });
const prefs = { ...P.DEFAULT_PREFS };


// ------------------------------------------------------------------ match.js

test('splitPatterns splits on any whitespace', () => {
  eq(M.splitPatterns(' github.com  gitlab.com\n*.google.com\t'), ['github.com', 'gitlab.com', '*.google.com']);
  eq(M.splitPatterns(undefined), []);
});

test('findRule: substring match on the URL, first rule wins', () => {
  const c = M.compileRules([rule('dev', 'github.com'), rule('all', '*')]);
  eq(M.findRule('https://github.com/foo', c)?.id, 'dev');
  eq(M.findRule('https://gist.github.com/x', c)?.id, 'dev');
  eq(M.findRule('https://example.com/', c)?.id, 'all');
  eq(M.findRule('', c), null);
});

test('findRule ignores the query string unless the pattern has ? or #', () => {
  const c = M.compileRules([rule('dev', 'github.com'), rule('watch', 'youtube.com/watch?v=')]);
  eq(M.findRule('https://www.google.com/search?q=github.com', c), null);
  eq(M.findRule('https://www.youtube.com/watch?v=abc', c)?.id, 'watch');
  eq(M.findRule('https://www.youtube.com/feed', c), null);
});

test('findRule wildcards, paths and case', () => {
  const c = M.compileRules([rule('sheets', 'docs.google.com/spreadsheets'), rule('g', '*.GOOGLE.com')]);
  eq(M.findRule('https://docs.google.com/spreadsheets/d/1', c)?.id, 'sheets');
  eq(M.findRule('https://docs.google.com/document/d/1', c)?.id, 'g');
  eq(M.findRule('https://google.com/', c), null);
  eq(M.findRule('https://mail.google.com/mail/u/0/#inbox', c)?.id, 'g');
});

test('findRule: regex characters in patterns are literal', () => {
  const c = M.compileRules([rule('x', 'a+b.com/(x)')]);
  eq(M.findRule('https://a+b.com/(x)', c)?.id, 'x');
  eq(M.findRule('https://aab.com/x', c), null);
});

test('isNeutralUrl', () => {
  for (const u of ['', 'about:blank', 'chrome://newtab/', 'chrome://new-tab-page/']) eq(M.isNeutralUrl(u), true, u);
  for (const u of ['https://a.com', 'chrome://settings/', 'file:///tmp/x']) eq(M.isNeutralUrl(u), false, u);
});

test('siteOf folds subdomains and knows common suffixes', () => {
  eq(M.siteOf('https://www.github.com/x'), { key: 'github.com', label: 'github' });
  eq(M.siteOf('https://docs.google.com/d'), { key: 'google.com', label: 'google' });
  eq(M.siteOf('https://news.yahoo.co.jp/'), { key: 'yahoo.co.jp', label: 'yahoo' });
  eq(M.siteOf('https://www.bbc.co.uk/news'), { key: 'bbc.co.uk', label: 'bbc' });
  eq(M.siteOf('https://foo.github.io/bar'), { key: 'foo.github.io', label: 'foo.github.io' });
  eq(M.siteOf('https://user.hatenablog.com/entry/1'), { key: 'user.hatenablog.com', label: 'user.hatenablog.com' });
  eq(M.siteOf('https://a.b.s3.amazonaws.com/x'), { key: 'b.s3.amazonaws.com', label: 'b.s3.amazonaws.com' });
  eq(M.siteOf('http://localhost:3000/'), { key: 'localhost', label: 'localhost' });
  eq(M.siteOf('http://192.168.0.1/admin'), { key: '192.168.0.1', label: '192.168.0.1' });
  eq(M.siteOf('chrome://settings/'), null);
  eq(M.siteOf('not a url'), null);
});

test('siteOf with host granularity keeps hosts apart', () => {
  eq(M.siteOf('https://docs.google.com/d', 'host'), { key: 'docs.google.com', label: 'docs.google.com' });
  eq(M.siteOf('https://www.google.com/', 'host'), { key: 'google.com', label: 'google.com' });
});

test('siteLabel is the label siteOf gives for a key', () => {
  eq(M.siteLabel('github.com'), 'github');
  eq(M.siteLabel('foo.github.io'), 'foo.github.io');
  eq(M.siteLabel('docs.google.com', 'host'), 'docs.google.com');
});

test('hashColor is stable and never grey', () => {
  eq(M.hashColor('github.com'), M.hashColor('github.com'));
  for (const k of ['a', 'b', 'github.com', 'yahoo.co.jp', 'x'.repeat(50)]) {
    if (!M.COLORS.includes(M.hashColor(k)) || M.hashColor(k) === 'grey') throw new Error(k);
  }
});

test('pickColor takes the least used color, grey last', () => {
  eq(M.pickColor([]), 'blue');
  eq(M.pickColor([{ color: 'blue' }]), 'red');
  const allButGrey = M.COLORS.filter((c) => c !== 'grey').map((color) => ({ color }));
  eq(M.pickColor(allButGrey), 'grey');
});

test('normalizeColor accepts English and Japanese names', () => {
  eq(M.normalizeColor('Blue'), 'blue');
  eq(M.normalizeColor('gray'), 'grey');
  eq(M.normalizeColor('青'), 'blue');
  eq(M.normalizeColor('水色'), 'cyan');
  eq(M.normalizeColor('chartreuse'), null);
});

test('bulk text: Acid Tabs format round trip', () => {
  const rules = [rule('a', 'github.com  gitlab.com', '開発', 'green'), rule('b', 'docs.google.com', 'Docs', 'yellow')];
  const text = M.rulesToText(rules);
  eq(text, '開発, github.com gitlab.com, green\nDocs, docs.google.com, yellow');
  const back = M.textToRules(text);
  eq(back.errors, []);
  eq(back.rules, [
    { name: '開発', patterns: 'github.com gitlab.com', color: 'green' },
    { name: 'Docs', patterns: 'docs.google.com', color: 'yellow' },
  ]);
});

test('bulk text: optional color, comma-separated patterns, errors', () => {
  const { rules, errors } = M.textToRules('A, a.com\n\nB, b.com, c.com\nC, c.com, 赤\nnope\n, x.com\nD,');
  eq(rules, [
    { name: 'A', patterns: 'a.com', color: null },
    { name: 'B', patterns: 'b.com c.com', color: null },
    { name: 'C', patterns: 'c.com', color: 'red' },
  ]);
  eq(errors.map((e) => e.line), [5, 6, 7]);
});

test('scoped site and host matches exclude lookalikes, paths and non-web URLs', () => {
  const scoped = M.compileRules([rule('host', 'host:docs.alpha.test'), rule('site', 'site:alpha.test')]);
  eq(M.findRule('https://docs.alpha.test:8443/', scoped)?.id, 'host');
  eq(M.findRule('http://alpha.test/', scoped)?.id, 'site');
  eq(M.findRule('http://news.docs.alpha.test/', scoped)?.id, 'site');
  for (const url of ['https://notalpha.test/', 'http://alpha.test.other.test/',
    'https://other.test/alpha.test', 'file:///tmp/alpha.test']) eq(M.findRule(url, scoped), null);
  eq(M.findRule('https://other.test/alpha.test', M.compileRules([rule('literal', 'alpha.test')]))?.id, 'literal');
});

test('wildcards search in order even for long repeated patterns', () => {
  const c = M.compileRules([rule('missing', 'a**'.repeat(2000) + 'z'), rule('all', '***')]);
  eq(M.findRule('https://x.test/' + 'a'.repeat(4000), c)?.id, 'all');
  eq(M.findRule('https://x.test/abc', M.compileRules([rule('x', 'ab*bc')])), null);
});

test('bulk editing preserves commas and escaped quotes and rejects broken quoting', () => {
  const rules = [{ name: '開発, "仕事"', patterns: 'ui.test/a,b site:docs.test', color: 'red' }];
  eq(M.textToRules(M.rulesToText(rules)), {rules, errors: []});
  eq(M.textToRules('"a,b", "x,y", 青').rules, [{name:'a,b', patterns:'x,y', color:'blue'}]);
  eq(M.textToRules('"short, x.test\nB, "x"x, blue').errors.map(e=>e.line), [1,2]);
  eq(M.normalizeColor('constructor'), null);
});

// ------------------------------------------------------------------- plan.js

const plan = (tabs, rules = [], state = {}, options = {}) => P.planWindow({
  windowId: 1, tabs, rules, state: { ...P.emptyWindowState(), ...state }, prefs: { ...prefs, ...options },
});
const ids = (tabs) => tabs.map((t) => t.id);

test('window state contains no shared rule list', () => {
  eq(P.emptyWindowState(), { collapsed: [], detached: {} });
});

test('foreign tabs never enter groups, suggestions, loose tabs or counts', () => {
  const tabs = [tab(1, 'https://x.test/'), tab(2, 'https://x.test/', {windowId: 2}),
    tab(3, 'https://other.test/', {windowId: 2}), tab(4, 'about:blank', {windowId: 2})];
  const view = plan(tabs, [rule('x', 'x.test'), rule('other', 'other.test')]);
  eq(view.groups.map((g) => ids(g.tabs)), [[1]]);
  eq(view.rules.map((r) => r.count), [1, 0]);
  eq(view.sites, []);
  eq(view.ungrouped, []);
  eq(plan(tabs).groups, []);
  eq(plan(tabs).sites.map((s)=>s.count), [1]);
});

test('only explicit rules create groups, even with legacy settings and repeated hosts', () => {
  const tabs = [tab(1, 'https://alpha.test/'), tab(2, 'https://docs.alpha.test/'), tab(3, 'https://x.test/')];
  const view = plan(tabs, [rule('x', 'x.test')], {domainMode:true}, {domainMinTabs:1,domainGranularity:'host'});
  eq(view.groups.map(g=>g.name), ['x']);
  eq(ids(view.ungrouped), [1,2]);
  eq(view.sites.map(s=>[s.key,s.count]), [['alpha.test',2]]);
  eq(plan(tabs, [rule('dev','site:alpha.test')]).groups.map(g=>ids(g.tabs)), [[1,2]]);
});

test('first matching rule wins, including pending navigations', () => {
  const view = plan([tab(1, '', {pendingUrl:'https://dev.test/'})], [rule('first','dev.test'),rule('all','*')]);
  eq(view.groups.map(g=>g.key), ['rule:first']);
  eq(view.rules.map(r=>r.count), [1,0]);
});

test('an uncommitted navigation cannot move an existing tab or cancel its exclusion', () => {
  const current = tab(1, 'https://dev.test/');
  const loading = { ...current, pendingUrl: 'https://docs.test/' };
  const rules = [rule('dev', 'dev.test'), rule('docs', 'docs.test')];
  eq(plan([loading], rules).groups.map(g => g.key), ['rule:dev']);
  const state = { detached: { 1: P.urlMark(current) } };
  eq(plan([loading], rules, state).ungrouped[0].detached, true);
  eq(plan([tab(1, loading.pendingUrl)], rules, state).groups.map(g => g.key), ['rule:docs']);
});

test('window-specific collapse never mutates a rule or tab', () => {
  const r = Object.freeze(rule('dev','dev.test'));
  const t = Object.freeze(tab(1, 'https://dev.test/a', {groupId: 42, active: true}));
  const view = plan([t], [r], {collapsed:['rule:dev']});
  eq(view.groups[0].collapsed, true);
  eq(view.groups[0].tabs[0].active, true);
  eq(plan([t], [r]).groups[0].collapsed, false);
  eq(t.groupId, 42);
  eq(Object.hasOwn(r, 'count'), false);
});

test('pinned and blank pages stay outside groups even with wildcard', () => {
  const view = plan([tab(1,'https://x.test/', {pinned:true}),tab(2,'about:blank'),tab(3,'https://x.test/')], [rule('all','*')]);
  eq(ids(view.ungrouped), [1,2]);
  eq(ids(view.groups[0].tabs), [3]);
});

test('excluding a tab lasts until navigation and does not affect other tabs', () => {
  const t = tab(1,'https://x.test/a');
  const other = tab(2,'https://x.test/b');
  const state = {detached: {1: P.urlMark(t)}};
  const r = [rule('x','x.test')];
  eq(ids(plan([t,other], r, state).groups[0].tabs), [2]);
  eq(plan([t],r,state).ungrouped[0].detached, true);
  eq(ids(plan([{...t,url:other.url},other],r,state).groups[0].tabs), [1,2]);
});

test('ordering only rearranges the view', () => {
  const tabs = [tab(1, 'https://first.test/'),tab(2,'https://second.test/')];
  const rules = [rule('b','second.test'),rule('a','first.test')];
  eq(plan(tabs,rules).groups.map(g=>g.name), ['a','b']);
  eq(plan(tabs,rules,{}, {autoLayout:true}).groups.map(g=>g.name), ['b','a']);
  eq(ids(tabs), [1,2]);
});

test('split tabs can appear in independent virtual groups', () => {
  const tabs = [tab(1,'https://a.test/', {splitViewId: 2}),tab(2,'https://b.test/', {splitViewId: 2})];
  const { groups } = plan(tabs,[rule('a','a.test'),rule('b','b.test')]);
  eq(groups.map(g=>g.name), ['a','b']);
  eq([...nativeTargets(tabs, groups, new Set(), prefs)], [[1, null], [2, null]]);
  const together = plan(tabs, [rule('same','*')]).groups;
  eq([...nativeTargets(tabs, together, new Set(), prefs)], [[1, 'rule:same'], [2, 'rule:same']]);
  tabs[0].groupId = 42;
  eq([...nativeTargets(tabs, together, new Set(), prefs)], []);
});

test('Chrome groups exclude protected tabs and popup-only mode releases only owned tabs', () => {
  const tabs = [tab(1, 'https://a.test/'), tab(2, 'https://a.test/b', {groupId: 42}),
    tab(3, 'https://a.test/c', {pinned: true})];
  const { groups } = plan(tabs, [rule('dev','site:a.test')]);
  eq([...nativeTargets(tabs, groups, new Set(), prefs)], [[1, 'rule:dev']]);
  const owned = new Set([42]);
  eq([...nativeTargets(tabs, groups, owned, prefs)], [[1, 'rule:dev'], [2, 'rule:dev']]);
  eq([...nativeTargets(tabs, groups, owned, {...prefs, nativeGroups: false})], [[1, null], [2, null]]);
});

test('an untracked group needs the exact name, color and rule for every member', () => {
  const rules = [rule('a','a.test','paperpile','yellow'), rule('b','b.test','paperpile','yellow')];
  const tabs = [
    tab(1,'https://a.test/', {groupId:11}), tab(2,'https://a.test/2', {groupId:11}),
    tab(3,'https://b.test/', {groupId:12}),
    tab(4,'https://a.test/', {groupId:13}), tab(5,'https://b.test/', {groupId:13}),
    tab(6,'https://a.test/', {groupId:14}), tab(7,'https://other.test/', {groupId:14}),
    tab(8,'https://a.test/', {groupId:15}), tab(9,'https://a.test/', {groupId:16}),
    tab(10,'https://a.test/', {groupId:17}),
  ];
  const native = new Map(tabs.map(t => [t.groupId, {title:'paperpile',color:'yellow'}]));
  native.get(15).title = 'Other';
  native.get(16).color = 'green';
  native.get(17).shared = true;
  const { groups } = plan(tabs, rules);
  eq([...matchingGroups(tabs, native, groups, new Set(), prefs)], [
    [11, {key:'rule:a', size:2}], [12, {key:'rule:b', size:1}],
  ]);
  eq(matchingGroups(tabs, native, groups, new Set(), {...prefs, nativeGroups:false}).size, 0);
  const detached = plan(tabs, rules, {detached:{2:P.urlMark(tabs[1])}});
  eq(matchingGroups(tabs, native, detached.groups, new Set(), prefs).has(11), false);
});

test('long URLs have a bounded manual move marker', () => {
  const url = 'data:text/plain,' + 'a'.repeat(100000);
  eq(P.urlMark(tab(1, url)).length < 64, true);
  eq(P.urlMark(tab(1, url + 'a')) === P.urlMark(tab(1, url + 'b')), false);
});

test('sanitizeRules trims, fills ids and colors, drops duplicate ids', () => {
  let n = 0;
  const out = P.sanitizeRules(
    [{ id: 'a', name: ' Dev ', patterns: ' github.com ', color: '青' }, { name: 'X', patterns: 'x.com' }, { id: 'a', name: 'dup' }],
    { newId: () => `id${++n}`, pickColor: M.pickColor, normalizeColor: M.normalizeColor },
  );
  eq(out, [
    { id: 'a', name: 'Dev', patterns: 'github.com', color: 'blue' },
    { id: 'id1', name: 'X', patterns: 'x.com', color: 'red' },
  ]);
  eq(P.sanitizeRules(null, { newId: () => 'z', pickColor: M.pickColor, normalizeColor: M.normalizeColor }), []);
});

log(`${passed} passed, ${failed} failed`);
globalThis.__unitResult = { passed, failed, failures };
if (failed) throw new Error(`${failed} unit test(s) failed`);
