import { COLORS, COLOR_LABELS, pickColor, rulesToText, textToRules } from '../lib/match.js';

const $ = (id) => document.getElementById(id);
const newId = () => `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const plain = (list) => (list || []).map(({ id, name, patterns, color }) => ({ id, name, patterns, color }));

let windowId;
let view = null; // last answer from the service worker
let rules = [];  // the rules being edited here
let saveTimer = null;
let saving = Promise.resolve();
let saveError = null;
let replacing = false;
let savedRules = [];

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
  for (const b of document.querySelectorAll('#sites button, #manual button, #reset, #addRule')) {
    b.disabled = bulk || replacing;
  }
  $('rules').inert = replacing;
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
  saving = saving.then(() => run(async () => {
    try {
      view = await send('setRules', { rules: payload, previous: savedRules });
      savedRules = plain(view.rules);
      saveError = null;
      render({ rulesToo: false });
    } catch (e) {
      saveError = e;
      throw e;
    }
  }));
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
  $('collapse').textContent = view.anyExpanded ? '折りたたむ' : '展開する';
  $('collapse').disabled = view.groupCount === 0;
  if (rulesToo) renderRules();
  else updateCounts();
  renderSites();
  renderManual();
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
    b.title = `「${s.key}」をまとめるルールを作る`;
    b.append(el('span', '', s.label), el('span', 'n', String(s.count)), el('span', 'plus', '＋'));
    b.addEventListener('click', () => replaceRules(async () => {
      await flush();
      view = await send('addSiteRule', { siteKey: s.key });
      acceptRules();
    }));
    return b;
  }));
}

function renderManual() {
  const list = view.manualGroups || [];
  $('manualSection').hidden = list.length === 0;
  $('manual').replaceChildren(...list.map((g) => {
    const row = el('div', 'group-row');
    const dot = el('span', 'dot');
    dot.style.setProperty('--c', `var(--${g.color})`);
    const b = el('button', '', 'ルール化');
    b.type = 'button';
    b.title = 'このグループを、このウィンドウのルールにします';
    b.addEventListener('click', () => replaceRules(async () => {
      await flush();
      view = await send('adoptGroup', { groupId: g.id });
      acceptRules();
      status('ルールにしました');
    }));
    row.append(dot, el('span', 'title', g.title || '（名前なし）'), el('span', 'n', `${g.count}タブ`), b);
    return row;
  }));
}

function renderPrefs() {
  const p = view.prefs;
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
  change.addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));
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
  $('organize').addEventListener('click', () => run(async () => {
    await flush();
    view = await send('organize');
    render({ rulesToo: false });
    status('整理しました');
  }));

  $('collapse').addEventListener('click', () => run(async () => {
    view = await send('collapse', { collapsed: view.anyExpanded });
    render({ rulesToo: false });
  }));

  let armTimer = null;
  $('reset').addEventListener('click', () => {
    const b = $('reset');
    if (!b.classList.contains('armed')) {
      b.classList.add('armed');
      b.textContent = 'もう一度押す';
      armTimer = setTimeout(() => {
        b.classList.remove('armed');
        b.textContent = 'リセット';
      }, 3000);
      return;
    }
    clearTimeout(armTimer);
    b.classList.remove('armed');
    b.textContent = 'リセット';
    replaceRules(async () => {
      clearTimeout(saveTimer);
      saveTimer = null;
      await saving;
      view = await send('reset');
      acceptRules();
      status('このウィンドウをリセットしました');
    });
  });

  $('domainMode').addEventListener('change', (e) => run(async () => {
    const on = e.target.checked;
    await flush();
    view = await send('setDomainMode', { on });
    render({ rulesToo: false });
  }));

  $('addRule').addEventListener('click', () => {
    rules.push({ id: newId(), name: '', patterns: '', color: pickColor(rules) });
    renderRules();
    $('rules').lastElementChild?.querySelector('.name')?.focus();
    saveNow();
  });

  $('bulkToggle').addEventListener('click', () => {
    const open = $('bulk').hidden;
    if (open) {
      $('bulkText').value = rulesToText(rules);
      $('bulkErrors').textContent = '';
    }
    setBulkOpen(open);
  });
  $('bulkCancel').addEventListener('click', () => setBulkOpen(false));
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
  $('prefDomainDefault').addEventListener('change', (e) => setPrefs({ domainModeDefault: e.target.checked }));
  $('prefMinTabs').addEventListener('change', (e) => setPrefs({ domainMinTabs: Number(e.target.value) }));
  $('prefHost').addEventListener('change', (e) => setPrefs({ domainGranularity: e.target.checked ? 'host' : 'site' }));
  $('prefCount').addEventListener('change', (e) => setPrefs({ showCount: e.target.checked }));
  $('prefLayout').addEventListener('change', (e) => setPrefs({ autoLayout: e.target.checked }));

  // Typing right before closing the popup still gets saved.
  addEventListener('pagehide', () => { if (saveTimer) saveNow(); });
}

async function init() {
  if (!globalThis.chrome?.runtime?.id) {
    status('この画面は、Chromeに拡張機能として読み込むと動きます（README の手順を参照）。', true);
    return;
  }
  windowId = (await chrome.windows.getCurrent()).id;
  view = await send('describe');
  wire();
  acceptRules();
  showShortcuts().catch(() => {});
}

init().catch((e) => status(e?.message || String(e), true));
