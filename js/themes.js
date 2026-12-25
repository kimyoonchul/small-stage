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

/**
 * @param {string} siteDefault theme id from data/songs.json
 */
export function initThemes(siteDefault) {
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

  // ?theme= wins for this visit, then the saved choice, then the site default.
  let fromUrl = '';
  try {
    fromUrl = new URLSearchParams(location.search).get('theme') || '';
  } catch {
    fromUrl = '';
  }
  const saved = store.get('theme', '');
  const pick = byId(fromUrl) || byId(saved) || byId(siteDefault) || THEMES[0];
  applyTheme(pick.id);
  return { close: () => closeDialog(dialog) };
}
