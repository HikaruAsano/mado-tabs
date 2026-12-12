// Pure helpers (no chrome.* calls): URL patterns, sites, colors, and the
// text format used by bulk edit. Kept separate so they can be unit tested.

export const COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];

export const COLOR_LABELS = {
  grey: 'グレー', blue: '青', red: '赤', yellow: '黄', green: '緑',
  pink: 'ピンク', purple: '紫', cyan: '水色', orange: 'オレンジ',
};

const JA_COLOR_ALIASES = {
  'グレー': 'grey', '灰': 'grey', '灰色': 'grey', gray: 'grey',
  '青': 'blue', '赤': 'red', '黄': 'yellow', '黄色': 'yellow', '緑': 'green',
  'ピンク': 'pink', '紫': 'purple', '水色': 'cyan', 'シアン': 'cyan',
  'オレンジ': 'orange', '橙': 'orange',
};

export function normalizeColor(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  const lower = v.toLowerCase();
  if (COLORS.includes(lower)) return lower;
  return Object.hasOwn(JA_COLOR_ALIASES, lower) ? JA_COLOR_ALIASES[lower] : null;
}

// ---------------------------------------------------------------- patterns

// Patterns are separated by spaces or newlines, like Acid Tabs.
export function splitPatterns(text) {
  return String(text ?? '').split(/\s+/).filter(Boolean);
}

// Generated patterns retain their matching mode across popup edits and copies.
export function sitePattern(key, granularity) {
  return (granularity === 'host' ? 'host:' : 'site:') + key;
}

// An unanchored wildcard pattern matches exactly when its nonempty literal
// parts occur in order. The search only moves forward, without backtracking.
function matchesParts(text, parts) {
  let offset = 0;
  for (const part of parts) {
    const index = text.indexOf(part, offset);
    if (index < 0) return false;
    offset = index + part.length;
  }
  return true;
}

// What a pattern is tested against. The query string and fragment are left
// out unless the pattern itself contains "?" or "#", so "github.com" does not
// catch a Google search for "github.com".
export function matchTargets(url) {
  const full = String(url || '');
  try {
    const u = new URL(full);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return { base: `${u.protocol}//${u.host}${u.pathname}`, full: u.href };
    }
  } catch { /* not a URL we can parse; use it as is */ }
  return { base: full.replace(/[?#].*$/, ''), full };
}

export function compileRules(rules) {
  return (rules || []).map((rule) => ({
    rule,
    tests: splitPatterns(rule.patterns).map((p) => {
      const lower = p.toLowerCase();
      const scope = /^(site|host):(.+)$/.exec(lower);
      if (scope) return { mode: scope[1], key: scope[2] };
      return { parts: lower.split(/\*+/).filter(Boolean), useFull: /[?#]/.test(p) };
    }),
  }));
}

// First rule (in list order) with a matching pattern wins.
export function findRule(url, compiled) {
  if (!url || !compiled.length) return null;
  const keys = {};
  let targets, base, full;
  for (const c of compiled) {
    for (const t of c.tests) {
      if (t.mode) {
        keys[t.mode] ??= siteOf(url, t.mode)?.key || '';
        if (keys[t.mode] === t.key) return c.rule;
      } else {
        targets ??= matchTargets(url);
        const text = t.useFull ? (full ??= targets.full.toLowerCase()) : (base ??= targets.base.toLowerCase());
        if (matchesParts(text, t.parts)) return c.rule;
      }
    }
  }
  return null;
}

// Pages that say nothing about where a tab belongs yet (a fresh new tab,
// a blank page). Tabs showing these are never moved or kicked out.
const NEUTRAL_URL = /^(about:blank|about:newtab|chrome:\/\/newtab\/?|chrome:\/\/new-tab-page(-third-party)?\/?|chrome-search:\/\/local-ntp)/i;

export function isNeutralUrl(url) {
  return !url || NEUTRAL_URL.test(url);
}

// ------------------------------------------------------------------- sites

// Two-label public suffixes worth knowing about (an approximation of the
// Public Suffix List, enough for grouping).
const MULTI_SUFFIXES = new Set([
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'ad.jp', 'ed.jp', 'go.jp', 'gr.jp', 'lg.jp',
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'org.nz', 'co.kr', 'or.kr', 'com.cn', 'net.cn', 'org.cn',
  'com.tw', 'org.tw', 'com.hk', 'com.sg', 'com.br', 'com.mx', 'co.in',
  'co.id', 'co.th', 'com.my', 'com.ph', 'com.vn', 'com.tr', 'co.za',
]);

// Hosting platforms where every subdomain is a different site.
const PLATFORM_SUFFIXES = new Set([
  'github.io', 'gitlab.io', 'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev',
  'web.app', 'firebaseapp.com', 'appspot.com', 'herokuapp.com', 'onrender.com', 'fly.dev',
  'blogspot.com', 'wordpress.com', 'substack.com', 'notion.site', 'glitch.me',
  'hatenablog.com', 'hatenablog.jp', 'hateblo.jp', 'hatenadiary.com', 'hatenadiary.jp',
  'fc2.com', 'azurewebsites.net', 'cloudfront.net', 's3.amazonaws.com',
]);

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

// Which site a URL belongs to: { key, label } or null for non-web pages.
// granularity "site" folds subdomains together (docs.google.com -> google),
// "host" keeps every host apart.
export function siteOf(url, granularity = 'site') {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  let host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return null;
  if (host.startsWith('www.')) host = host.slice(4);
  if (IPV4.test(host) || host.startsWith('[') || !host.includes('.')) return { key: host, label: host };
  if (granularity === 'host') return { key: host, label: host };

  const labels = host.split('.');
  for (const n of [3, 2]) {
    if (labels.length > n && PLATFORM_SUFFIXES.has(labels.slice(-n).join('.'))) {
      const key = labels.slice(-(n + 1)).join('.');
      return { key, label: key };
    }
  }
  const suffixLen = labels.length > 2 && MULTI_SUFFIXES.has(labels.slice(-2).join('.')) ? 2 : 1;
  const key = labels.slice(-(suffixLen + 1)).join('.');
  return { key, label: labels[labels.length - suffixLen - 1] };
}

// The label shown for a site key (inverse of siteOf's key).
export function siteLabel(key, granularity = 'site') {
  const s = siteOf(`http://${key}/`, granularity);
  return s ? s.label : key;
}

// Same site, same color, every time.
export function hashColor(key) {
  let h = 0;
  for (const ch of String(key)) h = (Math.imul(h, 31) + ch.codePointAt(0)) >>> 0;
  const palette = COLORS.filter((c) => c !== 'grey');
  return palette[h % palette.length];
}

// The least used color among the rules (first in COLORS order on ties).
export function pickColor(rules) {
  const used = new Map(COLORS.map((c) => [c, 0]));
  for (const r of rules || []) if (used.has(r.color)) used.set(r.color, used.get(r.color) + 1);
  let best = COLORS[1];
  let bestCount = Infinity;
  for (const c of [...COLORS.slice(1), COLORS[0]]) {
    if (used.get(c) < bestCount) { best = c; bestCount = used.get(c); }
  }
  return best;
}

// --------------------------------------------------------------- bulk text

// One rule per line. Keep unquoted Acid Tabs input (including multiple
// pattern columns) and use CSV quoting for literal commas and quotes.
function quoteField(text) {
  return /[",]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function rulesToText(rules) {
  return (rules || []).map((r) => {
    const fields = [r.name, splitPatterns(r.patterns).join(' ')];
    if (r.color) fields.push(r.color);
    return fields.map(quoteField).join(', ');
  }).join('\n');
}

function readFields(line) {
  const fields = [];
  let i = 0;
  while (i <= line.length) {
    while (i < line.length && /\s/.test(line[i])) i++;
    if (line[i] !== '"') {
      const end = line.indexOf(',', i);
      fields.push(line.slice(i, end < 0 ? line.length : end).trim());
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    let value = '';
    i++;
    while (true) {
      const end = line.indexOf('"', i);
      if (end < 0) return null;
      value += line.slice(i, end);
      i = end + 1;
      if (line[i] !== '"') break;
      value += '"';
      i++;
    }
    while (i < line.length && /\s/.test(line[i])) i++;
    if (i < line.length && line[i] !== ',') return null;
    fields.push(value.trim());
    i++;
  }
  return fields;
}

export function textToRules(text) {
  const rules = [];
  const errors = [];
  String(text ?? '').split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const fields = readFields(line);
    if (!fields) {
      errors.push({ line: i + 1, message: 'ダブルクォートの閉じ方を確認してください' });
      return;
    }
    let color = null;
    if (fields.length >= 3) {
      color = normalizeColor(fields[fields.length - 1]);
      if (color) fields.pop();
    }
    const name = fields[0] || '';
    const patterns = splitPatterns(fields.slice(1).join(' ')).join(' ');
    if (fields.length < 2 || !name || !patterns) {
      errors.push({ line: i + 1, message: '「名前, パターン」の形で書いてください' });
      return;
    }
    rules.push({ name, patterns, color });
  });
  return { rules, errors };
}
