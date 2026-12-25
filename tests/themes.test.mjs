// node --test "tests/*.test.mjs"
// The ?theme= rule, which is written twice: in js/themes.js and in the inline script of
// index.html that picks the theme before the first paint. Both are held to the same answers.
// Then the picker itself against a very small DOM stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/* ---------- a stand-in for the few DOM calls themes.js makes ---------- */

class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.attrs = {};
    this.dataset = {};
    this.children = [];
    this.listeners = {};
    this.className = '';
    this.textContent = '';
    this.tabIndex = 0;
    this.open = false;
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
  }
  getAttribute(name) {
    return name in this.attrs ? this.attrs[name] : null;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  appendChild(node) {
    this.children.push(node);
    return node;
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  querySelectorAll() {
    return [];
  }
  closest(selector) {
    return selector === '.themeopt' && this.className === 'themeopt' ? this : null;
  }
  focus() {}
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  fire(type, event = {}) {
    for (const fn of this.listeners[type] || []) fn({ target: this, preventDefault() {}, ...event });
  }
}

const saved = new Map();
globalThis.localStorage = {
  getItem: (k) => (saved.has(k) ? saved.get(k) : null),
  setItem: (k, v) => saved.set(k, String(v)),
  removeItem: (k) => saved.delete(k),
};

let page = null;
/** A fresh page at the given address, showing `shown` (what index.html's inline script left). */
function openPage({ search = '', hash = '', shown = 'aura', savedTheme = null } = {}) {
  saved.clear();
  if (savedTheme) saved.set('smallstage:theme', JSON.stringify(savedTheme));
  page = {
    html: { dataset: { theme: shown } },
    sheet: new El('dialog'),
    list: new El('div'),
    button: new El('button'),
    meta: new El('meta'),
    links: [],
  };
  globalThis.location = { search, hash };
  globalThis.document = {
    documentElement: page.html,
    head: { append: (link) => page.links.push(link) },
    createElement: (tag) => new El(tag),
    createElementNS: (ns, tag) => new El(tag),
    querySelector: (selector) =>
      ({ '#sheetTheme': page.sheet, '#themeList': page.list, '#btnTheme': page.button, 'meta[name="theme-color"]': page.meta })[selector] || null,
    querySelectorAll: () => page.links,
  };
  return page;
}

let copies = 0;
/** themes.js keeps "already set up" to itself, so every page in these tests gets its own copy. */
const loadThemes = () => import(`../js/themes.js?page=${++copies}`);

const { themeParams, THEMES } = await loadThemes();
const KNOWN = THEMES.map((t) => t.id);
const [FIRST, SECOND, THIRD] = KNOWN;

/* ---------- the list ---------- */

test('every theme in js/themes.js is complete and has its colours in css/themes.css', () => {
  const css = readFileSync(fileURLToPath(new URL('../css/themes.css', import.meta.url)), 'utf8');
  assert.equal(new Set(KNOWN).size, KNOWN.length, 'no id is used twice');
  for (const theme of THEMES) {
    const label = `${theme.id || theme.name} in js/themes.js`;
    assert.match(String(theme.id), /^[a-z][a-z0-9-]*$/, `${label}: id`);
    for (const field of ['name', 'desc']) assert.ok(theme[field] && typeof theme[field] === 'string', `${label}: ${field}`);
    assert.match(String(theme.color), /^#[0-9a-f]{6}$/i, `${label}: color, as #rrggbb`);
    assert.ok(Array.isArray(theme.fonts), `${label}: fonts is a list, [] when the theme needs none`);
    for (const href of theme.fonts) assert.match(href, /^https:\/\//, `${label}: fonts`);
    assert.ok(css.includes(`\n[data-theme='${theme.id}'] {`), `${theme.id}: no block of its own in css/themes.css`);
  }
});

/* ---------- the rule ---------- */

test('?theme= is read before the hash and after it, before the hash first', () => {
  assert.deepEqual(themeParams(`?theme=${SECOND}`, '#/s/some-song'), [SECOND]);
  assert.deepEqual(themeParams('', `#/s/some-song?theme=${SECOND}`), [SECOND]);
  assert.deepEqual(themeParams(`?theme=${SECOND}`, `#/s/some-song?theme=${THIRD}`), [SECOND, THIRD]);
});

test('?theme= is found among other parameters, and its absence is no theme', () => {
  assert.deepEqual(themeParams(`?from=share&theme=${SECOND}`, ''), [SECOND]);
  assert.deepEqual(themeParams('', `#/s/some-song?sample=1&theme=${THIRD}`), [THIRD]);
  assert.deepEqual(themeParams('', `#/s/some-song?theme=${THIRD}&draft=1`), [THIRD]);
  assert.deepEqual(themeParams('', '#/s/some-song?sample=1'), []);
  assert.deepEqual(themeParams('', '#/s/some-song'), []);
  assert.deepEqual(themeParams('', ''), []);
  assert.deepEqual(themeParams('?theme=', '#/?theme='), [], 'an empty value names no theme');
  assert.deepEqual(themeParams(undefined, undefined), []);
});

/** The inline script of index.html, run against a made-up address. Returns the theme it set, or null. */
function inlinePick(search, hash, savedRaw = null) {
  const html = readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
  const script = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(script && script[1].includes('var known = ['), 'the first inline script of index.html is the theme picker');
  let set = null;
  vm.runInNewContext(script[1], {
    location: { search, hash },
    localStorage: { getItem: (key) => (key === 'smallstage:theme' ? savedRaw : null) },
    document: { documentElement: { setAttribute: (name, value) => name === 'data-theme' && (set = value) } },
    URLSearchParams,
    JSON,
  });
  return set;
}

/** What js/themes.js makes of the same address: the first id it knows, else the saved one. */
function modulePick(search, hash, savedRaw = null) {
  const asked = themeParams(search, hash).find((id) => KNOWN.includes(id));
  if (asked) return asked;
  let stored = '';
  try {
    stored = JSON.parse(savedRaw || '""');
  } catch {
    stored = '';
  }
  return KNOWN.includes(stored) ? stored : null;
}

const ADDRESSES = [
  { name: 'before the hash', search: `?theme=${SECOND}`, hash: '#/s/some-song', want: SECOND },
  { name: 'after the hash', search: '', hash: `#/s/some-song?theme=${SECOND}`, want: SECOND },
  { name: 'both: before the hash wins', search: `?theme=${SECOND}`, hash: `#/s/some-song?theme=${THIRD}`, want: SECOND },
  { name: 'unknown before, known after', search: '?theme=no-such-theme', hash: `#/s/some-song?theme=${THIRD}`, want: THIRD },
  { name: 'after the hash, next to ?sample=1', search: '', hash: `#/s/some-song?sample=1&theme=${THIRD}`, want: THIRD },
  { name: 'on the home address', search: '', hash: `#/?theme=${THIRD}`, want: THIRD },
  { name: 'the link wins over the saved choice', search: '', hash: `#/s/some-song?theme=${SECOND}`, saved: JSON.stringify(THIRD), want: SECOND },
  { name: 'no parameter: the saved choice', search: '', hash: '#/s/some-song', saved: JSON.stringify(THIRD), want: THIRD },
  { name: 'unknown everywhere: the saved choice', search: '?theme=nope', hash: '#/?theme=nope-either', saved: JSON.stringify(SECOND), want: SECOND },
  { name: 'nothing at all', search: '', hash: '', want: null },
  { name: 'a saved value that is not a theme', search: '', hash: '#/', saved: '"gone-theme"', want: null },
  { name: 'a saved value that cannot be read', search: '', hash: '#/', saved: '{oops', want: null },
];

for (const a of ADDRESSES) {
  test(`theme from the address, ${a.name}: index.html and themes.js agree`, () => {
    assert.equal(inlinePick(a.search, a.hash, a.saved ?? null), a.want, 'the inline script of index.html');
    assert.equal(modulePick(a.search, a.hash, a.saved ?? null), a.want, 'themeParams() in js/themes.js');
  });
}

test('the inline script and themes.js know the same theme ids', () => {
  const html = readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
  const line = /var known = \[([^\]]*)\];/.exec(html);
  assert.ok(line, 'index.html keeps the line "var known = [ ... ];"');
  const inline = line[1].split(',').map((part) => part.trim().replace(/^['"]|['"]$/g, ''));
  assert.deepEqual([...inline].sort(), [...KNOWN].sort()); // the order is free: a link names its theme by id
});

/* ---------- the picker ---------- */

test('the picker works before the song list has loaded, and is built once', async () => {
  const p = openPage({ shown: FIRST });
  const themes = await loadThemes();
  themes.initThemes(); // at start-up: the registry is not there yet
  assert.equal(p.list.children.length, KNOWN.length);
  assert.equal(p.button.listeners.click.length, 1);
  p.button.fire('click');
  assert.equal(p.sheet.open, true, 'the palette button opens the sheet');
  // a press on an option changes the theme and keeps the choice
  const option = p.list.children[1];
  p.list.listeners.click[0]({ target: option });
  assert.equal(p.html.dataset.theme, SECOND);
  assert.equal(JSON.parse(saved.get('smallstage:theme')), SECOND);
  assert.equal(option.getAttribute('aria-checked'), 'true');

  // a second call (the old start-up made one after the list arrived) must not double anything
  themes.initThemes(THIRD);
  assert.equal(p.list.children.length, KNOWN.length);
  assert.equal(p.button.listeners.click.length, 1, 'one click listener on #btnTheme, or the sheet would open twice');
  assert.equal(p.list.listeners.click.length, 1);
  assert.equal(p.html.dataset.theme, SECOND, 'the visitor\'s choice stays');
});

test('a visitor with no choice keeps what the page shows, then gets the site default', async () => {
  const p = openPage({ shown: THIRD }); // what the markup of index.html says
  const themes = await loadThemes();
  themes.initThemes();
  assert.equal(p.html.dataset.theme, THIRD, 'no flash to another theme while the list loads');
  themes.useSiteTheme(SECOND);
  assert.equal(p.html.dataset.theme, SECOND);
  assert.equal(saved.has('smallstage:theme'), false, 'the site default is not saved as the visitor\'s choice');
  assert.equal(p.meta.getAttribute('content'), THEMES[1].color);
  themes.useSiteTheme('no-such-theme');
  assert.equal(p.html.dataset.theme, SECOND, 'an unknown default changes nothing');
});

test('the saved choice wins over the site default', async () => {
  const p = openPage({ shown: THIRD, savedTheme: THIRD });
  const themes = await loadThemes();
  themes.initThemes();
  themes.useSiteTheme(SECOND);
  assert.equal(p.html.dataset.theme, THIRD);
});

test('?theme= after the hash wins over the saved choice and the site default, for this visit only', async () => {
  const p = openPage({ hash: `#/s/some-song?theme=${SECOND}`, shown: SECOND, savedTheme: THIRD });
  const themes = await loadThemes();
  themes.initThemes();
  assert.equal(p.html.dataset.theme, SECOND);
  themes.useSiteTheme(FIRST);
  assert.equal(p.html.dataset.theme, SECOND);
  assert.equal(JSON.parse(saved.get('smallstage:theme')), THIRD, 'a link does not overwrite the saved choice');
  // the address is read once: moving to another song inside the page keeps the link's theme
  globalThis.location = { search: '', hash: '#/s/another-song' };
  themes.initThemes();
  assert.equal(p.html.dataset.theme, SECOND);
});

test('?theme= before the hash wins over the one after it', async () => {
  const p = openPage({ search: `?theme=${THIRD}`, hash: `#/s/some-song?theme=${SECOND}`, shown: FIRST });
  const themes = await loadThemes();
  themes.initThemes();
  assert.equal(p.html.dataset.theme, THIRD);
});

test('an unknown ?theme= falls through to the saved choice', async () => {
  const p = openPage({ search: '?theme=no-such-theme', shown: FIRST, savedTheme: SECOND });
  const themes = await loadThemes();
  themes.initThemes();
  assert.equal(p.html.dataset.theme, SECOND);
});
