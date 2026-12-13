import { COLORS, COLOR_LABELS, pickColor, rulesToText, textToRules } from '../lib/match.js';

const $ = (id) => document.getElementById(id);
const newId = () => crypto.randomUUID();
const plain = (list) => (list || []).map(({ id, name, patterns, color }) => ({ id, name, patterns, color }));

let windowId;
let view = null; // last answer from the service worker
let rules = [];  // the rules being edited here
let saveTimer = null;
let saving = Promise.resolve();
let saveError = null;
let replacing = false;
let savedRules = [];
let writes = 0;
let refreshing = false;
let refreshRequested = false;

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

async function send(type, extra = {}) {
  const res = await chrome.runtime.sendMessage({ type, windowId, ...extra });
  if (!res || !res.ok) throw new Error(res?.error || '拡張機能から応答がありません');
  return res.data;
}

function status(text, isError = false) {
  $('status').textContent = text || '';
  $('status').classList.toggle('error', isError);
}

async function run(task) {
  try {
    status('');
    await task();
  } catch (e) {
    status(e?.message || String(e), true);
  }
}

// ------------------------------------------------------------------ saving

function acceptRules() {
  rules = plain(view.rules);
  savedRules = plain(rules);
  saveError = null;
  render();
}

// Prevent a delayed add/reset response or a bulk draft from overwriting
// another change. Reapply the disabled state whenever controls are rebuilt.
function updateRuleControls() {
  const bulk = !$('bulk').hidden;
  for (const b of document.querySelectorAll('#sites button, #addRule')) {
    b.disabled = bulk || replacing;
  }
  $('rules').inert = replacing;
  $('showGroups').disabled = bulk || replacing;
  $('bulkToggle').disabled = replacing;
  $('bulk').inert = replacing;
}

async function replaceRules(task) {
  if (replacing) return;
  replacing = true;
  updateRuleControls();
  try {
    await run(task);
  } finally {
    replacing = false;
    updateRuleControls();
  }
}

function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const payload = plain(rules);
  const save = () => run(async () => {
    try {
      view = await send('setRules', { rules: payload, previous: savedRules });
      savedRules = plain(view.rules);
      saveError = null;
      render({ rulesToo: false });
    } catch (e) {
      saveError = e;
      throw e;
    } finally {
      writes--;
    }
  });
  // Dispatch immediately when idle, including the popup's final pagehide.
  const busy = writes > 0;
  writes++;
  saving = busy ? saving.then(save) : save();
  return saving;
}

function queueSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 300);
}

async function flush() {
  if (saveTimer) saveNow();
  await saving;
  if (saveError) throw saveError;
}

// ----------------------------------------------------------------- render

function render({ rulesToo = true } = {}) {
  $('domainMode').checked = !!view.domainMode;
  renderGroups();
  if (rulesToo) renderRules();
  else updateCounts();
  renderSites();
  renderPrefs();
  updateRuleControls();
}

function renderRules() {
  $('rules').replaceChildren(...rules.map(ruleRow));
  $('rulesEmpty').hidden = rules.length > 0 || !$('bulk').hidden;
  updateCounts();
}

function paintSwatch(node, color) {
  node.style.setProperty('--c', `var(--${color})`);
}

function ruleRow(rule, index) {
  const row = $('ruleTpl').content.firstElementChild.cloneNode(true);
  row.dataset.id = rule.id;

  const swatch = row.querySelector('.swatch');
  const palette = row.querySelector('.palette');
  paintSwatch(swatch, rule.color);
  swatch.setAttribute('aria-label', `色: ${COLOR_LABELS[rule.color] || rule.color}（クリックで変更）`);
  swatch.addEventListener('click', () => {
    if (palette.hidden) {
      palette.replaceChildren(...COLORS.map((c) => {
        const b = el('button', 'swatch');
        b.type = 'button';
        b.title = COLOR_LABELS[c];
        b.setAttribute('aria-label', COLOR_LABELS[c]);
        b.setAttribute('aria-pressed', String(c === rule.color));
        paintSwatch(b, c);
        b.addEventListener('click', () => {
          rule.color = c;
          renderRules();
          saveNow();
        });
        return b;
      }));
    }
    palette.hidden = !palette.hidden;
  });

  for (const [cls, field] of [['.name', 'name'], ['.patterns', 'patterns']]) {
    const input = row.querySelector(cls);
    input.value = rule[field];
    input.addEventListener('input', () => {
      rule[field] = input.value;
      queueSave();
    });
    input.addEventListener('blur', () => { if (saveTimer) saveNow(); });
  }

  const up = row.querySelector('.up');
  const down = row.querySelector('.down');
  up.disabled = index === 0;
  down.disabled = index === rules.length - 1;
  up.addEventListener('click', () => move(index, -1));
  down.addEventListener('click', () => move(index, 1));
  row.querySelector('.del').addEventListener('click', () => {
    rules.splice(index, 1);
    renderRules();
    saveNow();
  });
  return row;
}

function move(index, delta) {
  const j = index + delta;
  if (j < 0 || j >= rules.length) return;
  [rules[index], rules[j]] = [rules[j], rules[index]];
  renderRules();
  saveNow();
}

function updateCounts() {
  const counts = new Map((view?.rules || []).map((r) => [r.id, r.count]));
  for (const row of $('rules').children) {
    const n = counts.get(row.dataset.id);
    row.querySelector('.count').textContent = n === undefined ? '' : `${n}タブ`;
  }
}

function renderSites() {
  const list = (view.sites || []).slice(0, 12);
  $('sitesSection').hidden = list.length === 0;
  $('sites').replaceChildren(...list.map((s) => {
    const b = el('button', 'chip');
    b.type = 'button';
    b.title = `「${s.key}」をまとめる共通ルールを作る`;
    b.append(el('span', '', s.label), el('span', 'n', String(s.count)), el('span', 'plus', '＋'));
    b.addEventListener('click', () => replaceRules(async () => {
      await flush();
      view = await send('addSiteRule', { siteKey: s.key });
      acceptRules();
    }));
    return b;
  }));
}

function tabRow(tab, grouped) {
  const row = el('div', 'tab-row');
  const button = el('button', 'tab-link');
  button.dataset.tabId = tab.id;
  button.title = tab.title;
  if (tab.active) button.setAttribute('aria-current', 'page');
  button.append(el('span', 'tab-title', tab.title));
  if (tab.pinned) button.append(el('span', 'tab-host', '固定'));
  else if (tab.host && tab.host !== tab.title) button.append(el('span', 'tab-host', tab.host));
  button.addEventListener('click', () => run(async () => {
    await send('activate', { tabId: tab.id });
    if (!(await chrome.tabs.getCurrent())) window.close();
  }));
  row.append(button);
  if (grouped || tab.detached) {
    const change = el('button', 'tab-action', tab.detached ? '戻す' : '外す');
    change.title = tab.detached ? '分類に戻す' : 'ページが変わるまで、この窓のグループから外す';
    change.addEventListener('click', () => updateWindow('detach', { tabId: tab.id, detached: !tab.detached }));
    row.append(change);
  }
  return row;
}

function renderGroups() {
  const { groups, ungrouped, prefs } = view;
  const count = groups.reduce((n, group) => n + group.tabs.length, ungrouped.length);
  $('groupSummary').textContent = `${groups.length} グループ · ${count} タブ`;
  $('noTabs').hidden = count > 0;
  $('collapse').hidden = !groups.length;
  $('collapse').textContent = groups.some((g) => !g.collapsed) ? 'すべて折りたたむ' : 'すべて展開';
  $('groups').replaceChildren(...groups.map((g) => {
    const box = el('div', 'group');
    paintSwatch(box, g.color);
    const header = el('button', 'group-header');
    header.setAttribute('aria-expanded', String(!g.collapsed));
    header.append(el('span', 'chevron', g.collapsed ? '▸' : '▾'), el('span', 'group-name', g.name));
    if (prefs.showCount) header.append(el('span', 'total', String(g.tabs.length)));
    header.addEventListener('click', () => updateWindow('toggleGroup', { key: g.key }));
    box.append(header);
    if (!g.collapsed) for (const t of g.tabs) box.append(tabRow(t, true));
    return box;
  }));
  $('loose').replaceChildren();
  if (ungrouped.length) {
    $('loose').append(el('h2', '', '未分類'), ...ungrouped.map((t) => tabRow(t, false)));
  }
}

function updateWindow(type, extra) {
  return run(async () => {
    view = await send(type, extra);
    render({ rulesToo: false });
  });
}

// Batch events without postponing the refresh on every URL or title change.
// Events received during the worker query request one more pass.
function scheduleRefresh() {
  refreshRequested = true;
  if (refreshing) return;
  refreshing = true;
  setTimeout(refresh, 50);
}

async function refresh() {
  refreshRequested = false;
  try {
    view = await send('describe');
    // Never replace unsaved input with an edit made in another popup.
    const changed = JSON.stringify(plain(view.rules)) !== JSON.stringify(savedRules);
    if (changed && !writes && !saveTimer && !replacing && !saveError && $('bulk').hidden) {
      acceptRules();
    } else {
      render({ rulesToo: false });
    }
  } catch (e) {
    status(e.message, true);
  } finally {
    refreshing = false;
    if (refreshRequested) scheduleRefresh();
  }
}

function observeWindow() {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' || (area === 'session' && changes['w:' + windowId])) scheduleRefresh();
  });
  chrome.tabs.onCreated.addListener((tab) => { if (tab.windowId === windowId) scheduleRefresh(); });
  chrome.tabs.onUpdated.addListener((id, info, tab) => {
    if (tab.windowId !== windowId) return;
    if ('url' in info || 'status' in info || 'title' in info || 'pinned' in info) scheduleRefresh();
  });
  // Prerendered pages can replace a tab with a new ID.
  chrome.tabs.onReplaced.addListener(scheduleRefresh);
  chrome.tabs.onActivated.addListener((info) => { if (info.windowId === windowId) scheduleRefresh(); });
  for (const event of [chrome.tabs.onRemoved, chrome.tabs.onMoved, chrome.tabs.onAttached, chrome.tabs.onDetached]) {
    event.addListener((id, info) => {
      if ((info.windowId ?? info.newWindowId ?? info.oldWindowId) === windowId) scheduleRefresh();
    });
  }
}

function renderPrefs() {
  const p = view.prefs;
  $('prefNative').checked = p.nativeGroups;
  $('prefDomainDefault').checked = !!p.domainModeDefault;
  if (document.activeElement !== $('prefMinTabs')) $('prefMinTabs').value = p.domainMinTabs;
  $('prefHost').checked = p.domainGranularity === 'host';
  $('prefCount').checked = !!p.showCount;
  $('prefLayout').checked = !!p.autoLayout;
}

async function showShortcuts() {
  const cmds = (await chrome.commands.getAll()).filter((c) => c.name !== '_execute_action');
  const box = $('shortcuts');
  box.replaceChildren(el('span', '', `ショートカット: ${cmds.map((c) => `${c.shortcut || '未設定'} ${c.description}`).join(' / ')} `));
  const change = el('button', 'link', '変更');
  change.type = 'button';
  change.addEventListener('click', () => chrome.tabs.create({ windowId, url: 'chrome://extensions/shortcuts' }));
  box.append(change);
}

// ------------------------------------------------------------------- wiring

function setBulkOpen(open) {
  $('bulk').hidden = !open;
  updateRuleControls();
  $('rules').hidden = open;
  $('addRule').hidden = open;
  $('rulesEmpty').hidden = open || rules.length > 0;
  $('bulkToggle').textContent = open ? '1件ずつ編集' : 'まとめて編集';
}

function wire() {
  function selectPanel(edit) {
    $('groupPanel').hidden = edit;
    $('rulePanel').hidden = !edit;
    $('showRules').setAttribute('aria-pressed', String(edit));
    $('showGroups').setAttribute('aria-pressed', String(!edit));
  }
  $('showRules').addEventListener('click', () => selectPanel(true));
  $('showGroups').addEventListener('click', () => run(async () => {
    await flush();
    selectPanel(false);
  }));
  $('organize').addEventListener('click', () => updateWindow('organize'));
  $('collapse').addEventListener('click', () => updateWindow('collapse'));
  $('reset').addEventListener('click', () => updateWindow('reset'));
  $('domainMode').addEventListener('change', (e) => updateWindow('setDomainMode', { on: e.target.checked }));

  $('addRule').addEventListener('click', () => {
    rules.push({ id: newId(), name: '', patterns: '', color: pickColor(rules) });
    renderRules();
    $('rules').lastElementChild?.querySelector('.name')?.focus();
  });

  $('bulkToggle').addEventListener('click', () => {
    const open = $('bulk').hidden;
    if (open) {
      $('bulkText').value = rulesToText(rules);
      $('bulkErrors').textContent = '';
    }
    setBulkOpen(open);
    if (!open) scheduleRefresh();
  });
  $('bulkCancel').addEventListener('click', () => { setBulkOpen(false); scheduleRefresh(); });
  $('bulkApply').addEventListener('click', () => {
    const { rules: parsed, errors } = textToRules($('bulkText').value);
    if (errors.length) {
      $('bulkErrors').textContent = errors.map((e) => `${e.line}行目: ${e.message}`).join('\n');
      return;
    }
    // Keep ids of rules whose name didn't change, so their groups stay put.
    const pool = [...rules];
    const next = [];
    for (const p of parsed) {
      const i = pool.findIndex((r) => r.name === p.name);
      const old = i >= 0 ? pool.splice(i, 1)[0] : null;
      next.push({ id: old?.id || newId(), name: p.name, patterns: p.patterns, color: p.color || old?.color || pickColor(next) });
    }
    replaceRules(async () => {
      await flush();
      view = await send('setRules', { rules: next, previous: savedRules });
      setBulkOpen(false);
      acceptRules();
    });
  });

  const setPrefs = (prefs) => run(async () => {
    view = await send('setPrefs', { prefs });
    render({ rulesToo: false });
    status('設定を保存しました');
  });
  $('prefNative').addEventListener('change', (e) => setPrefs({ nativeGroups: e.target.checked }));
  $('prefDomainDefault').addEventListener('change', (e) => setPrefs({ domainModeDefault: e.target.checked }));
  $('prefMinTabs').addEventListener('change', (e) => setPrefs({ domainMinTabs: Number(e.target.value) }));
  $('prefHost').addEventListener('change', (e) => setPrefs({ domainGranularity: e.target.checked ? 'host' : 'site' }));
  $('prefCount').addEventListener('change', (e) => setPrefs({ showCount: e.target.checked }));
  $('prefLayout').addEventListener('change', (e) => setPrefs({ autoLayout: e.target.checked }));

  // Typing right before closing the popup still gets saved.
  addEventListener('pagehide', () => { if (saveTimer) saveNow(); });
}

// An unpacked installation can serve the new popup files while Chrome still
// runs v1. Its window rules disappear on reload. Offer a read-only export
// without sending any commands to the old native-group worker.
async function showLegacyRules() {
  const key = 'w:' + windowId;
  const legacy = (await chrome.storage.session.get(key))[key]?.rules || [];
  const text = el('textarea');
  text.readOnly = true;
  text.rows = 7;
  text.value = rulesToText(legacy);
  text.placeholder = 'このウィンドウに旧版のルールはありません。';
  text.setAttribute('aria-label', 'このウィンドウの旧版ルール');
  document.body.replaceChildren(
    el('h1', '', 'Mado Tabs の更新前に'),
    el('p', '', '再読み込みで旧版のルールが消えます。必要なウィンドウごとに下の内容をコピーして控えてください。'),
    text,
    el('p', 'note', 'chrome://extensions で再読み込み後、「共通ルール」→「まとめて編集」にまとめて貼り付けて「反映」を押してください。'),
  );
  text.select();
}

async function init() {
  if (!globalThis.chrome?.runtime?.id) {
    status('この画面は、Chromeに拡張機能として読み込むと動きます（README の手順を参照）。', true);
    return;
  }
  windowId = (await chrome.windows.getCurrent()).id;
  if (chrome.runtime.getManifest().version.startsWith('1.')) return showLegacyRules();
  observeWindow();
  view = await send('describe');
  wire();
  acceptRules();
  showShortcuts().catch(() => {});
}

init().catch((e) => status(e?.message || String(e), true));
