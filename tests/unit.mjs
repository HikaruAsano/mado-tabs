// Unit tests for the pure logic. Needs a JS engine with ES modules and the
// WHATWG URL API: run_tests.py loads it in headless Chrome (tests/unit.html);
// `node tests/unit.mjs` works too.

import * as M from '../extension/lib/match.js';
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

const obj = (map) => Object.fromEntries(map);
const rule = (id, patterns, name = id, color = 'blue') => ({ id, name, patterns, color });
const tab = (id, url, extra = {}) => ({ id, url, groupId: -1, pinned: false, index: id, ...extra });
const prefs = { ...P.DEFAULT_PREFS };
const state = (extra = {}) => ({ ...P.emptyWindowState(prefs), domainMode: false, ...extra });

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

test('desiredTitle', () => {
  eq(P.desiredTitle('Dev', true, 3), 'Dev (3)');
  eq(P.desiredTitle('Dev', false, 3), 'Dev');
  eq(P.desiredTitle('Dev', true, 0), 'Dev');
  eq(P.desiredTitle('', true, 2), '(2)');
});

test('planWindow: rule tabs grouped, others kept out', () => {
  const tabs = [tab(1, 'https://github.com/a'), tab(2, 'https://github.com/b'), tab(3, 'https://google.com/')];
  const { targets } = P.planWindow({ tabs, groups: [], state: state({ rules: [rule('dev', 'github.com')] }), prefs });
  eq(obj(targets), { 1: 'rule:dev', 2: 'rule:dev', 3: null });
});

test('planWindow: pinned tabs, user groups and blank tabs are left alone', () => {
  const st = state({ rules: [rule('dev', 'github.com')], bindings: { 'rule:dev': 10 } });
  const tabs = [
    tab(1, 'https://github.com/a', { pinned: true }),
    tab(2, 'https://github.com/b', { groupId: 99 }), // the user's own group
    tab(3, 'chrome://newtab/', { groupId: 10 }),      // "new tab in group"
    tab(4, 'https://example.com/', { groupId: 10 }),  // no longer matches: out
    tab(5, '', { pendingUrl: 'https://github.com/c' }),
  ];
  const groups = [{ id: 10, title: 'dev' }, { id: 99, title: 'mine' }];
  const { targets, managed } = P.planWindow({ tabs, groups, state: st, prefs });
  eq(obj(targets), { 4: null, 5: 'rule:dev' });
  eq(obj(managed), { 10: 'rule:dev' });
});

test('planWindow: a tab the user pulled out stays out until it navigates', () => {
  const st = state({ rules: [rule('dev', 'github.com')], detached: { 1: P.urlMark(tab(1, 'https://github.com/a')) } });
  const tabs = [tab(1, 'https://github.com/a'), tab(2, 'https://github.com/b')];
  eq(obj(P.planWindow({ tabs, groups: [], state: st, prefs }).targets), { 2: 'rule:dev' });
  tabs[0].url = 'https://github.com/elsewhere';
  eq(obj(P.planWindow({ tabs, groups: [], state: st, prefs }).targets), { 1: 'rule:dev', 2: 'rule:dev' });
});

test('planWindow: site groups need enough tabs, then stay while they have one', () => {
  const tabs = [tab(1, 'https://alpha.test/1'), tab(2, 'https://news.alpha.test/2'), tab(3, 'https://beta.test/1')];
  const st = state({ domainMode: true });
  eq(obj(P.planWindow({ tabs, groups: [], state: st, prefs }).targets),
    { 1: 'site:alpha.test', 2: 'site:alpha.test', 3: null });
  st.bindings['site:beta.test'] = 7; // beta already has a group
  eq(obj(P.planWindow({ tabs, groups: [{ id: 7, title: 'beta' }], state: st, prefs }).targets)[3], 'site:beta.test');
  eq(obj(P.planWindow({ tabs, groups: [], state: st, prefs: { ...prefs, domainMinTabs: 1 } }).targets)[3], 'site:beta.test');
});

test('planWindow: rules beat sites; domain mode off means no site groups', () => {
  const tabs = [tab(1, 'https://alpha.test/1'), tab(2, 'https://alpha.test/2'), tab(3, 'https://beta.test/x')];
  const st = state({ domainMode: true, rules: [rule('b', 'beta.test')] });
  eq(obj(P.planWindow({ tabs, groups: [], state: st, prefs }).targets),
    { 1: 'site:alpha.test', 2: 'site:alpha.test', 3: 'rule:b' });
  st.domainMode = false;
  eq(obj(P.planWindow({ tabs, groups: [], state: st, prefs }).targets), { 1: null, 2: null, 3: 'rule:b' });
});

test('managedGroups ignores bindings whose group is gone or duplicated', () => {
  const st = state({ bindings: { 'rule:a': 1, 'rule:b': 2, 'site:x': 1 } });
  eq(obj(P.managedGroups(st, [{ id: 1 }])), { 1: 'rule:a' });
});

test('identical titles never grant ownership, including shared groups', () => {
  const st = state({ domainMode: true, bindings: { 'site:beta.test': 6 } });
  const tabs = [tab(1, 'https://alpha.test/', { groupId: 5 }), tab(2, 'https://beta.test/', { groupId: 6 })];
  const groups = [{ id: 5, title: 'alpha' }, { id: 6, title: 'beta', shared: true }];
  const { managed, targets } = P.planWindow({ tabs, groups, state: st, prefs });
  eq(obj(managed), {});
  eq(obj(targets), {});
  P.pruneState(st, tabs, groups);
  eq(st.bindings, {});
});

test('a split moves only when both halves agree', () => {
  const st = state({ rules: [rule('x', 'x.test')] });
  const tabs = [tab(1, 'https://x.test/', { splitViewId: 2 }), tab(2, 'https://y.test/', { splitViewId: 2 })];
  const plan = () => obj(P.planWindow({ tabs, groups: [], state: st, prefs }).targets);
  eq(plan(), { 1: null, 2: null });
  tabs[1].url = 'https://x.test/b';
  eq(plan(), { 1: 'rule:x', 2: 'rule:x' });
  tabs[1].url = 'about:blank';
  eq(plan(), {});
});

test('absorbUserEdits: renaming/recoloring a rule group edits the rule', () => {
  const st = state({ rules: [rule('dev', 'github.com', 'Dev', 'blue')], bindings: { 'rule:dev': 1 }, applied: { 1: { title: 'Dev', color: 'blue' } } });
  const groups = [{ id: 1, title: 'Code', color: 'green', collapsed: false }];
  eq(P.absorbUserEdits({ groups, state: st, prefs, newId: () => 'n' }), true);
  eq(st.rules[0], rule('dev', 'github.com', 'Code', 'green'));
  eq(P.absorbUserEdits({ groups, state: st, prefs, newId: () => 'n' }), false);
});

test('absorbUserEdits: a collapsed "(n)" suffix is not part of the name', () => {
  const st = state({ rules: [rule('dev', 'github.com', 'Dev')], bindings: { 'rule:dev': 1 }, applied: { 1: { title: 'Dev (3)', color: 'blue', count: 3 } } });
  P.absorbUserEdits({ groups: [{ id: 1, title: 'Work (3)', color: 'blue', collapsed: true }], state: st, prefs, newId: () => 'n' });
  eq(st.rules[0].name, 'Work');
});

test('color changes preserve numeric suffixes with counting disabled', () => {
  const st = state({ rules: [rule('dev', 'x.test', 'Work (2026)')], bindings: { 'rule:dev': 1 },
    applied: { 1: { title: 'Work (2026)', color: 'blue', count: 0 } } });
  P.absorbUserEdits({ groups: [{ id: 1, title: 'Work (2026)', color: 'pink', collapsed: true }],
    state: st, prefs: { ...prefs, showCount: false } });
  eq(st.rules[0].name, 'Work (2026)');
  eq(st.rules[0].color, 'pink');
});

test('absorbUserEdits: renaming a site group turns it into a rule', () => {
  const st = state({ domainMode: true, bindings: { 'site:alpha.test': 4 }, applied: { 4: { title: 'alpha', color: 'red' } } });
  P.absorbUserEdits({ groups: [{ id: 4, title: 'Research', color: 'red', collapsed: false }], state: st, prefs, newId: () => 'n1' });
  eq(st.rules, [{ id: 'n1', name: 'Research', color: 'red', patterns: 'site:alpha.test' }]);
  eq(st.bindings, { 'rule:n1': 4 });
});

test('absorbUserEdits: nothing to compare against means no change', () => {
  const st = state({ rules: [rule('dev', 'github.com', 'Dev')], bindings: { 'rule:dev': 1 } });
  eq(P.absorbUserEdits({ groups: [{ id: 1, title: 'Other', color: 'red' }], state: st, prefs, newId: () => 'n' }), false);
  eq(st.rules[0].name, 'Dev');
});

test('detectUserMoves: hand moves in or out of our groups are remembered', () => {
  const st = state({ bindings: { 'rule:a': 1, 'rule:b': 2 }, lastGroups: { 10: 1, 11: 1, 12: -1, 13: 9, 14: 1 } });
  const tabs = [
    tab(10, 'https://a.test/out', { groupId: -1 }), // pulled out of ours
    tab(11, 'https://a.test/same', { groupId: 1 }), // unchanged
    tab(12, 'https://x.test/in', { groupId: 2 }),   // dropped into ours
    tab(13, 'https://y.test/', { groupId: -1 }),    // left the user's own group: not our business
    tab(14, 'https://a.test/moved', { groupId: 2 }),// ours -> ours
    tab(16, 'https://new.test/', { groupId: 1 }),   // new tab, no history
  ];
  P.detectUserMoves({ tabs, state: st });
  eq(st.detached, { 10: P.urlMark(tabs[0]), 12: P.urlMark(tabs[2]), 14: P.urlMark(tabs[4]) });
});

test('pinned tabs are not remembered as manual moves', () => {
  const st = state({ bindings: { 'rule:a': 5 }, lastGroups: { 1: 5 } });
  P.detectUserMoves({ tabs: [tab(1, 'https://example.test', { pinned: true })], state: st });
  eq(st.detached, {});
});

test('long URLs have a bounded manual move marker', () => {
  const url = 'data:text/plain,' + 'a'.repeat(100000);
  eq(P.urlMark(tab(1, url)).length < 64, true);
  eq(P.urlMark(tab(1, url + 'a')) === P.urlMark(tab(1, url + 'b')), false);
});

test('pruneState drops stale bindings, looks and detached tabs', () => {
  const st = state({
    bindings: { 'rule:a': 1, 'rule:b': 2 },
    applied: { 1: { title: 'a' }, 2: { title: 'b' } },
    detached: { 10: P.urlMark(tab(10, 'https://x.test/')), 11: 'https://y.test/', 12: 'https://z.test/' },
  });
  P.pruneState(st, [tab(10, 'https://x.test/'), tab(11, 'https://y.test/moved')], [{ id: 1 }]);
  eq(st.bindings, { 'rule:a': 1 });
  eq(Object.keys(st.applied), ['1']);
  eq(st.detached, { 10: P.urlMark(tab(10, 'https://x.test/')) });
});

test('lookFor: rule title/color, site label/hash color, missing rule', () => {
  const st = state({ rules: [rule('dev', 'github.com', 'Dev', 'pink')] });
  eq(P.lookFor('rule:dev', st, prefs), { base: 'Dev', color: 'pink' });
  eq(P.lookFor('rule:gone', st, prefs), null);
  eq(P.lookFor('site:github.com', st, prefs), { base: 'github', color: M.hashColor('github.com') });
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
