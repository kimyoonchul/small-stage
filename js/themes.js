/**
 * Theme presets. The look of each lives in css/themes.css under [data-theme="id"];
 * this file only lists them, loads their web fonts and runs the picker.
 */
import { store } from './store.js';
import { $, el, icon, openDialog, closeDialog, wireDialog } from './ui.js';

export const THEMES = [
  {
    id: 'aura',
    name: '오로라',
    desc: '빛이 번지는 파스텔, 유리처럼 맑게',
    color: '#f4ede8',
    fonts: ['https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&display=swap'],
  },
  {
    id: 'editorial',
    name: '에디토리얼',
    desc: '크림 종이 위에 또박또박, 잡지처럼',
    color: '#f3eee4',
    fonts: [
      'https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=Gowun+Batang:wght@400;700&display=swap',
    ],
  },
  {
    id: 'spotlight',
    name: '스포트라이트',
    desc: '불 꺼진 객석, 나만 비추는 조명',
    color: '#14100e',
    fonts: ['https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&display=swap'],
  },
  {
    id: 'kitsch',
    name: '체리 키치',
    desc: '스티커 붙인 다이어리처럼 발랄하게',
    color: '#fff3ee',
    fonts: ['https://fonts.googleapis.com/css2?family=Bagel+Fat+One&display=swap'],
  },
];

const byId = (id) => THEMES.find((t) => t.id === id) || null;

/**
 * The theme ids a link asks for with ?theme=, in the order they count.
 *
 * The parameter may sit before the hash (.../?theme=id#/s/song) or after it
 * (.../#/s/song?theme=id, which is what adding it to the end of a copied song link gives).
 * The one before the hash wins. The inline script in index.html reads the address the same
 * way before the first paint; tests/themes.test.mjs holds the two to the same answers.
 * @param {string} search location.search
 * @param {string} hash location.hash
 * @returns {string[]}
 */
export function themeParams(search, hash) {
  const ids = [];
  const read = (query) => {
    try {
      const id = new URLSearchParams(query).get('theme');
      if (id) ids.push(id);
    } catch {
      /* a query that cannot be read names no theme */
    }
  };
  read(String(search || ''));
  const text = String(hash || '');
  const cut = text.indexOf('?');
  if (cut >= 0) read(text.slice(cut + 1));
  return ids;
}

function ensureStylesheet(href) {
  for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
    if (link.getAttribute('href') === href) return;
  }
  document.head.append(el('link', { rel: 'stylesheet', href }));
}

let options = [];

function paintPicker(activeId) {
  for (const option of options) {
    const on = option.dataset.themeId === activeId;
    option.setAttribute('aria-checked', on ? 'true' : 'false');
    option.tabIndex = on ? 0 : -1;
  }
}

export function applyTheme(id, { persist = false } = {}) {
  const theme = byId(id) || THEMES[0];
  document.documentElement.dataset.theme = theme.id;
  for (const href of theme.fonts) ensureStylesheet(href);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme.color);
  if (persist) store.set('theme', theme.id);
  paintPicker(theme.id);
  return theme.id;
}

let wired = false;
let fromUrl = null; // the theme this visit's link asked for, read once

/** The visitor's own choice: the link's ?theme= for this visit, then the saved one. null when neither. */
function chosenTheme() {
  return fromUrl || byId(store.get('theme', ''));
}

/** Builds the picker and hooks up its button. Once: a second call would double every listener. */
function wirePicker() {
  const dialog = $('#sheetTheme');
  const list = $('#themeList');
  const button = $('#btnTheme');

  options = THEMES.map((theme) =>
    el(
      'button',
      {
        type: 'button',
        class: 'themeopt',
        role: 'radio',
        'aria-checked': 'false',
        dataset: { themeId: theme.id },
      },
      // The swatch carries data-theme, so it is drawn with that theme's own variables.
      el(
        'span',
        { class: 'themeopt__swatch', 'data-theme': theme.id, 'aria-hidden': 'true' },
        el('b'),
        el('i'),
        el('i'),
        el('i'),
      ),
      el('span', { class: 'themeopt__name' }, theme.name, icon('check')),
      el('span', { class: 'themeopt__desc', text: theme.desc }),
    ),
  );
  list.replaceChildren(...options);

  list.addEventListener('click', (event) => {
    const option = event.target.closest('.themeopt');
    if (option) applyTheme(option.dataset.themeId, { persist: true });
  });
  // Arrow keys move through the radio group, as they would in a native one.
  list.addEventListener('keydown', (event) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const current = options.findIndex((o) => o.getAttribute('aria-checked') === 'true');
    const next = options[(current + step + options.length) % options.length];
    applyTheme(next.dataset.themeId, { persist: true });
    next.focus();
  });

  wireDialog(dialog);
  button.addEventListener('click', () => openDialog(dialog));
}

/**
 * Sets the picker up and applies the visitor's own choice: ?theme= for this visit, then the
 * saved one. It does not need the song list, so the palette button works while the list is
 * still loading; the site's default follows through useSiteTheme() once it is known.
 * @param {string} [siteDefault] theme id from data/songs.json, when it is already at hand
 */
export function initThemes(siteDefault = '') {
  if (!wired) {
    wired = true;
    wirePicker();
    let ids = [];
    try {
      ids = themeParams(location.search, location.hash);
    } catch {
      ids = [];
    }
    fromUrl = ids.map(byId).find(Boolean) || null;
  }
  // Without a choice or a default, stay with what the page is already showing.
  const pick = chosenTheme() || byId(siteDefault) || byId(document.documentElement.dataset.theme) || THEMES[0];
  applyTheme(pick.id);
  return { close: () => closeDialog($('#sheetTheme')) };
}

/**
 * The default theme from data/songs.json. It only applies to a visitor who came with no
 * ?theme= and has not picked a theme, here or on an earlier visit.
 * @param {string} siteDefault
 */
export function useSiteTheme(siteDefault) {
  if (chosenTheme() || !byId(siteDefault)) return;
  applyTheme(siteDefault);
}
