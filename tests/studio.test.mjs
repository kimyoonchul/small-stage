// The sync studio against a small stand-in for the DOM, a scripted player and a clock the tests move.
// Every lyric line in this file is a made-up placeholder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

import * as studioModule from '../js/studio.js';
import { store } from '../js/store.js';
import { loadDraft, saveDraft } from '../js/songs.js';
import { parseLrc, withWords } from '../js/lrc.js';
import { PS } from '../js/player.js';

const { Studio, reconcile } = studioModule;

/* ---------- a stand-in DOM: just what js/studio.js and js/ui.js touch ---------- */

class FakeClassList {
  constructor() {
    this.names = new Set();
  }
  add(...names) {
    for (const name of names) this.names.add(name);
  }
  remove(...names) {
    for (const name of names) this.names.delete(name);
  }
  toggle(name, force) {
    const on = force === undefined ? !this.names.has(name) : Boolean(force);
    if (on) this.names.add(name);
    else this.names.delete(name);
    return on;
  }
  contains(name) {
    return this.names.has(name);
  }
}

const camel = (name) => name.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());

/** Split "a, b:not(c, d)" on the commas that are not inside brackets. */
function splitSelectors(list) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === '(') depth += 1;
    else if (list[i] === ')') depth -= 1;
    else if (list[i] === ',' && depth === 0) {
      parts.push(list.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(list.slice(from));
  return parts.map((s) => s.trim()).filter(Boolean);
}

function matchesOne(node, selector) {
  let rest = selector.trim();
  const tag = /^[a-z0-9]*/i.exec(rest)[0];
  if (tag && node.tagName !== tag.toUpperCase()) return false;
  rest = rest.slice(tag.length);
  while (rest) {
    let m;
    if ((m = /^\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]/.exec(rest))) {
      let have = node.attrs[m[1]];
      if (have === undefined && m[1].startsWith('data-')) have = node.dataset[camel(m[1].slice(5))];
      if (have === undefined) return false;
      if (m[2] !== undefined && have !== m[2]) return false;
    } else if ((m = /^:not\(([^()]*)\)/.exec(rest))) {
      if (splitSelectors(m[1]).some((inner) => matchesOne(node, inner))) return false;
    } else if ((m = /^\.([\w-]+)/.exec(rest))) {
      if (!node.classList.contains(m[1])) return false;
    } else if ((m = /^#([\w-]+)/.exec(rest))) {
      if (node.id !== m[1]) return false;
    } else {
      throw new Error(`stand-in DOM: selector not supported: ${selector}`);
    }
    rest = rest.slice(m[0].length);
  }
  return true;
}

class FakeEl {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase();
    this.id = '';
    this.children = [];
    this.parent = null;
    this.dataset = {};
    this.attrs = {};
    this.classList = new FakeClassList();
    this.listeners = {};
    this.text = '';
    this.said = []; // every text this node was given, oldest first
    this.value = '';
    this.hidden = false;
    this.disabled = false;
    this.isFragment = false;
    this.offsetTop = 0;
    this.offsetHeight = 40;
    this.clientHeight = 200;
    this.scrollHeight = 1000;
  }
  get textContent() {
    return this.text;
  }
  set textContent(value) {
    this.text = String(value);
    this.said.push(this.text);
  }
  set className(value) {
    this.classList = new FakeClassList();
    this.classList.add(...String(value).split(/\s+/).filter(Boolean));
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  /** Dispatch an event here and let it bubble. */
  fire(type, props = {}) {
    const event = {
      type,
      target: this,
      button: 0,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      ...props,
    };
    for (let node = this; node; node = node.parent) for (const fn of node.listeners[type] || []) fn(event);
    return event;
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
    if (name.startsWith('data-')) this.dataset[camel(name.slice(5))] = String(value);
  }
  removeAttribute(name) {
    delete this.attrs[name];
  }
  getAttribute(name) {
    return this.attrs[name] ?? null;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (typeof node === 'string') {
        this.text += node;
      } else if (node.isFragment) {
        for (const child of node.children) {
          child.parent = this;
          this.children.push(child);
        }
        node.children = [];
      } else {
        node.parent = this;
        this.children.push(node);
      }
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }
  before(node) {
    const siblings = this.parent.children;
    siblings.splice(siblings.indexOf(this), 0, node);
    node.parent = this.parent;
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  matches(selector) {
    return splitSelectors(selector).some((one) => matchesOne(this, one));
  }
  closest(selector) {
    for (let node = this; node; node = node.parent) if (node.matches(selector)) return node;
    return null;
  }
  scrollTo() {}
  select() {}
  click() {
    this.fire('click');
  }
}

function makeStorage(mode, data) {
  const refuse = () => {
    const err = new Error('The quota has been exceeded.');
    err.name = 'QuotaExceededError';
    throw err;
  };
  const working = {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => void data.set(key, String(value)),
    removeItem: (key) => void data.delete(key),
  };
  if (mode === 'readonly') return { ...working, setItem: refuse }; // reads work, writes throw
  if (mode === 'dead') return { getItem: refuse, setItem: refuse, removeItem: refuse };
  return working;
}

const BUTTONS = [
  'studioToSync',
  'syncToSave',
  'tapBtn',
  'tapUndo',
  'tapBreak',
  'tapSpeed',
  'shiftEarlier',
  'shiftLater',
  'savePreview',
  'saveFile',
  'saveCopy',
  'saveReset',
];

function installDom({ storage = 'ok', data = new Map() } = {}) {
  const root = new FakeEl('section');
  root.id = 'studioPanel';
  const ids = new Map();
  const add = (id, tag, parent = root) => {
    const node = new FakeEl(tag);
    node.id = id;
    parent.append(node);
    ids.set(id, node);
    return node;
  };
  const tabs = ['write', 'sync', 'save'].map((step) => {
    const tab = new FakeEl('button');
    tab.dataset.stepTab = step;
    root.append(tab);
    return tab;
  });
  const panes = ['write', 'sync', 'save'].map((step) => {
    const pane = new FakeEl('div');
    pane.dataset.step = step;
    root.append(pane);
    return pane;
  });
  add('studioText', 'textarea', panes[0]);
  add('studioCount', 'span', panes[0]);
  add('syncList', 'ol', panes[1]);
  add('tapNext', 'span', panes[1]);
  add('saveSummary', 'p', panes[2]);
  add('savePath', 'code', panes[2]);
  for (const id of BUTTONS) add(id, 'button', /^(save|shift)/.test(id) ? panes[2] : panes[1]);
  add('tapLabel', 'span', ids.get('tapBtn'));
  // The classes index.html gives the two ways out of the save step.
  ids.get('saveFile').className = 'btn';
  ids.get('saveCopy').className = 'btn btn--ghost';
  ids.get('saveReset').textContent = '이 곡의 초안 지우기';

  root.querySelector = (selector) => {
    const node = selector.startsWith('#') ? ids.get(selector.slice(1)) : null;
    if (!node) throw new Error(`stand-in DOM: querySelector ${selector}`);
    return node;
  };
  root.querySelectorAll = (selector) => {
    if (selector === '[data-step-tab]') return tabs;
    if (selector === '[data-step]') return panes;
    throw new Error(`stand-in DOM: querySelectorAll ${selector}`);
  };

  const body = new FakeEl('body');
  const toastNode = new FakeEl('div');
  toastNode.id = 'toast';
  globalThis.document = {
    body,
    createElement: (tag) => new FakeEl(tag),
    createDocumentFragment: () => {
      const fragment = new FakeEl('#fragment');
      fragment.isFragment = true;
      return fragment;
    },
    querySelector: (selector) => (selector === '#toast' ? toastNode : null),
    querySelectorAll: () => [],
    execCommand: () => false,
  };
  globalThis.window = {};
  globalThis.localStorage = makeStorage(storage, data);

  return { root, tabs, panes, body, toastNode, data, byId: (id) => ids.get(id) };
}

/* ---------- a clock the tests move: performance.now() and timers ---------- */

const realTimers = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
const realPerformance = Object.getOwnPropertyDescriptor(globalThis, 'performance');
after(() => {
  globalThis.setTimeout = realTimers.setTimeout;
  globalThis.clearTimeout = realTimers.clearTimeout;
  if (realPerformance) Object.defineProperty(globalThis, 'performance', realPerformance);
});

function installClock(start = 600_000) {
  const clock = {
    now: start,
    timers: new Map(),
    seq: 0,
    /** Let time pass, running the timers that come due on the way. */
    advance(ms) {
      const until = this.now + ms;
      for (;;) {
        let next = null;
        for (const timer of this.timers.values()) if (timer.at <= until && (!next || timer.at < next.at)) next = timer;
        if (!next) break;
        this.timers.delete(next.id);
        this.now = Math.max(this.now, next.at);
        next.fn();
      }
      this.now = until;
    },
  };
  Object.defineProperty(globalThis, 'performance', { value: { now: () => clock.now }, configurable: true, writable: true });
  globalThis.setTimeout = (fn, ms = 0) => {
    const id = ++clock.seq;
    clock.timers.set(id, { id, fn, at: clock.now + ms });
    return id;
  };
  globalThis.clearTimeout = (id) => void clock.timers.delete(id);
  return clock;
}

/* ---------- a scripted player ---------- */

function fakePlayer() {
  return {
    t: 0,
    code: PS.CUED,
    speed: 1,
    seeks: [],
    starts: [],
    plays: 0,
    state() {
      return this.code;
    },
    isPlaying() {
      return this.code === PS.PLAYING || this.code === PS.BUFFERING;
    },
    play() {
      this.plays += 1;
      this.code = PS.BUFFERING; // sound comes a moment later
    },
    time() {
      return this.t;
    },
    seek(seconds) {
      this.t = seconds;
      this.seeks.push(seconds);
    },
    playFrom(seconds) {
      this.t = seconds;
      this.code = PS.PLAYING;
      this.starts.push(seconds);
    },
    rate() {
      return this.speed;
    },
    setRate(rate) {
      this.speed = rate;
    },
  };
}

/* ---------- helpers ---------- */

let songCount = 0;
const newSong = (extra = {}) => ({
  id: `song-${++songCount}`,
  title: 'Placeholder',
  artist: 'Nobody',
  album: '',
  duration: 200,
  offset: 0,
  ...extra,
});
const rowsOfText = (n) => Array.from({ length: n }, (_, i) => `made-up row ${i}`);

const bodyKey = (key) => ({ key, code: key === ' ' ? 'Space' : key, repeat: false, target: globalThis.document.body });
const times = (studio) => studio.lines.map((l) => l.t);
const timedCount = (lines) => lines.filter((l) => l.t != null).length;
const lastToast = (dom) => dom.toastNode.said[dom.toastNode.said.length - 1];
const typeText = (dom, text) => {
  const area = dom.byId('studioText');
  area.value = text;
  area.fire('input');
};
const published = (lrc) => ({ source: 'file', ...parseLrc(lrc) });

/**
 * A studio with a song open. With `texts`, they are typed in and the sync step is entered;
 * `timed` of them are then tapped at 10 s, 15 s, 20 s and so on.
 */
function fresh(options = {}) {
  const { storage = 'ok', data, song = newSong(), texts = rowsOfText(10), pub = null, inApp, clockStart } = options;
  const { timed = texts.length } = options;
  const dom = installDom({ storage, data });
  const clock = installClock(clockStart);
  const player = fakePlayer();
  const previews = [];
  const onPreview = (s, from) => previews.push({ id: s.id, from });
  const studio = new Studio({ root: dom.root, getPlayer: () => player, onPreview, inApp });
  studio.open(song, pub);
  if (texts.length) {
    typeText(dom, texts.join('\n'));
    studio.setStep('sync');
    player.code = PS.PLAYING;
    for (let i = 0; i < timed; i++) {
      player.t = 10 + i * 5;
      clock.advance(5000);
      studio.tap();
    }
  }
  return { dom, clock, player, studio, song, previews };
}

/** A second Studio over the same storage: what a reload gives. */
function reopen(env, pub = null) {
  const dom = installDom({ data: env.dom.data });
  const clock = installClock();
  const player = fakePlayer();
  const studio = new Studio({ root: dom.root, getPlayer: () => player, onPreview: () => {} });
  studio.enter(env.song);
  studio.open(env.song, pub);
  return { ...env, dom, clock, player, studio };
}

test('the stand-in DOM reads the selectors js/ui.js may use for typing targets', () => {
  const range = new FakeEl('input');
  range.setAttribute('type', 'range');
  const field = new FakeEl('input');
  const selector = 'input:not([type=range]):not([type="button"], [type=checkbox]), textarea, [contenteditable=""]';
  assert.equal(range.closest(selector), null);
  assert.equal(field.closest(selector), field);
  assert.equal(new FakeEl('textarea').closest(selector) !== null, true);
});

/* ---------- store: the in-memory fallback (studio-6, flows-14) ---------- */

test('store: a write that storage refuses is kept for the life of the page', () => {
  const data = new Map([['smallstage:kept-1', JSON.stringify('an older value')]]);
  globalThis.localStorage = makeStorage('readonly', data);
  assert.equal(store.set('kept-1', { n: 1 }), false, 'the caller is still told the write did not reach storage');
  assert.deepEqual(store.get('kept-1'), { n: 1 }, 'the refused write wins over what storage still holds');
  assert.notEqual(store.get('kept-1'), store.get('kept-1'), 'each read is a fresh copy, as from real storage');
  store.remove('kept-1');
  assert.equal(store.get('kept-1', 'gone'), 'gone');

  // Storage comes back (quota freed): a write that succeeds replaces the copy in memory.
  assert.equal(store.set('kept-2', 'in memory'), false);
  globalThis.localStorage = makeStorage('ok', data);
  assert.equal(store.set('kept-2', 'stored'), true);
  assert.equal(data.get('smallstage:kept-2'), JSON.stringify('stored'));
  assert.equal(store.get('kept-2'), 'stored');
});

test('store: works when every storage call throws', () => {
  globalThis.localStorage = makeStorage('dead', new Map());
  assert.equal(store.get('dead-1', 'fallback'), 'fallback');
  assert.equal(store.set('dead-1', [1, 2]), false);
  assert.deepEqual(store.get('dead-1'), [1, 2]);
  store.remove('dead-1');
  assert.equal(store.get('dead-1'), null);
});

/* ---------- studio-2: reconcile ---------- */

const timedLines = (texts) => texts.map((text, i) => ({ text, t: 10 + i * 5, end: null }));
const pairs = (lines) => lines.map((l) => [l.text, l.t]);

test('studio-2: a line removed and another added elsewhere do not shift the times between them', () => {
  const old = timedLines(['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(pairs(reconcile(old, ['a', 'c', 'd', 'e', 'x', 'f'])), [
    ['a', 10],
    ['c', 20],
    ['d', 25],
    ['e', 30],
    ['x', null],
    ['f', 35],
  ]);
});

test('studio-2: a repeated line added earlier does not take the time of its later twin', () => {
  const old = timedLines(['v1', 'v2', 'v3', 'v4', 'hook', 'v5', 'v6']);
  assert.deepEqual(pairs(reconcile(old, ['v1', 'hook', 'v2', 'v3', 'v4', 'hook', 'v5', 'v6'])), [
    ['v1', 10],
    ['hook', null],
    ['v2', 15],
    ['v3', 20],
    ['v4', 25],
    ['hook', 30],
    ['v5', 35],
    ['v6', 40],
  ]);
});

test('studio-2: a reworded stretch keeps its times only when it has as many lines as before', () => {
  const old = [
    { text: 'a', t: 10, end: 12 },
    { text: 'b', t: 15, end: null },
    { text: 'c', t: 20, end: null },
    { text: 'd', t: 25, end: null },
  ];
  // One line fixed: same place, same time (and its end marker).
  assert.deepEqual(reconcile(old, ['a!', 'b', 'c', 'd'])[0], { text: 'a!', t: 10, end: 12 });
  assert.deepEqual(pairs(reconcile(old, ['a', 'b fixed', 'c fixed', 'd'])), [
    ['a', 10],
    ['b fixed', 15],
    ['c fixed', 20],
    ['d', 25],
  ]);
  // Two lines became three: no telling which is which.
  assert.deepEqual(pairs(reconcile(old, ['a', 'b one', 'b two', 'c two', 'd'])), [
    ['a', 10],
    ['b one', null],
    ['b two', null],
    ['c two', null],
    ['d', 25],
  ]);
  assert.deepEqual(reconcile([], ['a']), [{ text: 'a', t: null, end: null }]);
  assert.deepEqual(reconcile(old, []), []);
});

test('studio-2: a line corrected next to one that reads the same keeps its own time', () => {
  // The hook is sung four times; one of them had a typo and is now like its neighbours.
  const hooks = timedLines(['a', 'hook', 'hok', 'hook', 'hook', 'b']);
  assert.deepEqual(
    reconcile(hooks, ['a', 'hook', 'hook', 'hook', 'hook', 'b']).map((l) => l.t),
    [10, 15, 20, 25, 30, 35],
  );
  // Two corrections in one visit, one of them there.
  const both = timedLines(['a', 'hook', 'hok', 'hook', 'b', 'cc', 'd']);
  assert.deepEqual(
    reconcile(both, ['a', 'hook', 'hook', 'hook', 'b', 'c', 'd']).map((l) => l.t),
    [10, 15, 20, 25, 30, 35, 40],
  );
  // A line that now reads like the one under it or over it.
  const old = timedLines(['a', 'b', 'c', 'd']);
  assert.deepEqual(reconcile(old, ['a', 'c', 'c', 'd']).map((l) => l.t), [10, 15, 20, 25]);
  assert.deepEqual(reconcile(old, ['a', 'a', 'c', 'd']).map((l) => l.t), [10, 15, 20, 25]);
});

test('studio-2: a line written once more leaves the time with the one that was there', () => {
  const t = (old, texts) => reconcile(old, texts).map((l) => l.t);
  // Two lines copied under themselves in one visit.
  assert.deepEqual(t(timedLines(['a', 'b', 'c', 'd', 'e']), ['a', 'a', 'b', 'c', 'd', 'd', 'e']), [10, null, 15, 20, 25, null, 30]);
  // A typo corrected further up, and the refrain written once more under itself.
  assert.deepEqual(
    t(timedLines(['aa', 'b', 'hook 1', 'hook 2', 'c']), ['a', 'b', 'hook 1', 'hook 2', 'hook 1', 'hook 2', 'c']),
    [10, 15, 20, 25, null, null, 30],
  );
  assert.deepEqual(t(timedLines(['a', 'b']), ['a', 'b', 'b']), [10, 15, null]);
  // Three lines taken out and one further down written once more: fewer lines than before.
  assert.deepEqual(t(timedLines(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']), ['a', 'e', 'f', 'g', 'g', 'h']), [10, 30, 35, 40, null, 45]);
  // Taken out again, the time stays with the line that is left.
  assert.deepEqual(t(timedLines(['a', 'b', 'c', 'd']), ['a', 'd']), [10, 25]);
});

test('studio-2: two voices on one time survive a look at step 1', () => {
  const env = fresh({ texts: [], timed: 0 });
  typeText(env.dom, '[00:10.00]one\n[00:14.00]two\n[00:14.00]second voice\n[00:18.00]three');
  env.studio.setStep('sync');
  assert.deepEqual(times(env.studio), [10, 14, 14, 18]);
  env.studio.setStep('write');
  env.studio.setStep('sync');
  assert.deepEqual(times(env.studio), [10, 14, 14, 18]);
  // The second voice may also be typed under its line later, with that line's time.
  env.studio.setStep('write');
  typeText(env.dom, 'one\n[00:10.00]second voice\ntwo\nsecond voice\nthree');
  env.studio.setStep('sync');
  assert.deepEqual(times(env.studio), [10, 10, 14, 14, 18]);
});

test('studio-2: rows that look empty are no lines, and invisible characters change no line', () => {
  const env = fresh({ texts: ['made-up a', 'made-up b'] });
  env.studio.setStep('write');
  typeText(env.dom, '\u200Bmade-up a\n\u3164\nmade-\u200Bup b\n\u200B');
  assert.equal(env.dom.byId('studioCount').textContent, '2줄');
  env.studio.setStep('sync');
  assert.deepEqual(pairs(env.studio.lines), [
    ['made-up a', 10],
    ['made-up b', 15],
  ]);
});

test('a stored draft with rows nobody can see reads the same in the studio and on the stage', () => {
  const env = fresh({ texts: [] });
  saveDraft(env.song.id, [
    { text: 'made-up a', t: 10 },
    { text: '\u200B', t: 15 },
    { text: 'made-\u200Bup b', t: 20 },
    { text: '\u3164', t: 25 },
  ]);
  const again = reopen(env);
  assert.deepEqual(pairs(again.studio.lines), [
    ['made-up a', 10],
    ['made-up b', 20],
  ]);
  assert.deepEqual(pairs(loadDraft(env.song.id).lines), pairs(again.studio.lines));
});

test('timesLost counts the lines that are still there without their time', () => {
  const { timesLost } = studioModule;
  const old = timedLines(['a', 'hook', 'b', 'hook']);
  const now = (...rows) => rows.map(([text, t = null]) => ({ text, t, end: null }));
  assert.equal(timesLost(old, old), 0);
  assert.equal(timesLost(old, now(['a', 10], ['hook', 15], ['hook', 25])), 0, 'a line taken out is no loss');
  assert.equal(timesLost(old, now(['a', 10], ['hook', 15], ['c'], ['hook', 25])), 0, 'nor is one that is another line now');
  assert.equal(timesLost(old, now(['a', 10], ['hook', 15], ['hook'], ['b', 20], ['hook', 25])), 0, 'nor one added');
  assert.equal(timesLost(old, now(['a'], ['hook'], ['b', 20], ['hook', 25])), 2);
  assert.equal(timesLost(old, now(['x'], ['y'])), 4, 'other lyrics altogether: every time is gone');
  assert.equal(timesLost(old, now(['a', 10], ['x'])), 3, 'a slip that spared one line');
  assert.equal(timesLost(old, now(['a', 10])), 3, 'everything below the first line taken out');
  assert.equal(timesLost(old, now(['x', 1], ['y', 2])), 4, 'the .lrc of another song pasted over it');
  assert.equal(timesLost(old, now(['a', 1], ['hook', 2], ['b', 3], ['hook', 4])), 0, 'a finished .lrc of this one');
  assert.equal(timesLost(old, now(['A', 10], ['Hook', 15], ['B', 20], ['hook', 25], ['c'])), 0, 'corrected all over, every time kept');
  assert.equal(timesLost(now(['a'], ['b']), now(['c'])), 0, 'nothing was timed yet');
  // A line sung twice, and two voices on one time: each is counted for itself.
  const twice = now(['hook', 10], ['b', 10], ['hook'], ['hook', 30]);
  assert.equal(timesLost(twice, now(['x', 10], ['y', 10], ['hook'], ['hook', 30])), 0);
  assert.equal(timesLost(twice, now(['hook'], ['b', 10], ['hook'], ['hook', 30])), 1);
  assert.equal(timesLost(twice, now(['b', 10], ['hook'], ['hook', 30])), 0, 'taken out; the one without a time never had one');
});

test('an edit in step 1 that costs times says so, and undo takes it back', () => {
  const env = fresh({ texts: rowsOfText(5) });
  const before = JSON.stringify(env.studio.lines);
  const slip = () => {
    env.studio.setStep('write');
    // A tag typed too late in the song: the lines after it no longer fit.
    typeText(env.dom, rowsOfText(5).map((row, i) => (i === 1 ? `[03:00.00]${row}` : row)).join('\n'));
  };
  slip();
  env.studio.setStep('sync');
  assert.deepEqual(times(env.studio), [10, 180, null, null, null]);
  assert.match(lastToast(env.dom), /^3줄 싱크가 지워졌어요\. 되돌리기를/);
  env.studio.undo();
  assert.equal(JSON.stringify(env.studio.lines), before);
  assert.equal(env.dom.byId('studioText').value, rowsOfText(5).join('\n'), 'step 1 shows the old text again');
  assert.equal(JSON.stringify(loadDraft(env.song.id).lines), before);
  assert.equal(env.studio.rows.length, 5);
  assert.match(lastToast(env.dom), /고치기 전으로/);
  assert.equal(env.player.seeks.length, 0, 'the song is left where it is');

  // On the way to step 3 the button is not in sight, so the message says where it is.
  slip();
  env.studio.setStep('save');
  assert.match(lastToast(env.dom), /3줄 싱크가 지워졌어요\. 싱크 단계에서 되돌리기를/);
  env.studio.setStep('sync');
  env.studio.undo();
  assert.equal(JSON.stringify(env.studio.lines), before);

  // Other lyrics pasted over a timed song.
  env.studio.setStep('write');
  typeText(env.dom, 'made-up x\nmade-up y');
  env.studio.setStep('sync');
  assert.match(lastToast(env.dom), /^5줄/);
  assert.equal(env.studio.rows.length, 2);
  env.studio.undo();
  assert.equal(JSON.stringify(env.studio.lines), before);
  assert.equal(env.studio.rows.length, 5);
  assert.equal(env.dom.byId('studioCount').textContent, '5줄');

  // Most of it typed over, one row spared.
  env.studio.setStep('write');
  typeText(env.dom, `${rowsOfText(1)[0]}\nx`);
  env.studio.setStep('sync');
  assert.match(lastToast(env.dom), /^4줄 싱크가 지워졌어요/);
  env.studio.undo();
  assert.equal(JSON.stringify(env.studio.lines), before);

  // An edit that costs nothing says nothing, and there is nothing to take back.
  const said = env.dom.toastNode.said.length;
  env.studio.setStep('write');
  typeText(env.dom, `${rowsOfText(5).join('\n')}\nmade-up row 5`);
  env.studio.setStep('sync');
  assert.deepEqual(times(env.studio), [10, 15, 20, 25, 30, null]);
  assert.equal(env.dom.toastNode.said.length, said);
  assert.equal(env.studio.history.length, 0);
});

test('a slip in step 1, and the lyrics pasted once more to mend it: undo still brings the times back', () => {
  const env = fresh({ texts: rowsOfText(5) });
  const before = JSON.stringify(env.studio.lines);
  const edit = (text, step = 'sync') => {
    env.studio.setStep('write');
    typeText(env.dom, text);
    env.studio.setStep(step);
  };
  edit('x'); // everything selected, one letter typed over it
  edit(rowsOfText(5).join('\n'));
  assert.deepEqual(times(env.studio), [null, null, null, null, null], 'the times went with the first edit');
  assert.match(lastToast(env.dom), /^5줄 싱크가 지워졌어요/);
  env.studio.undo();
  assert.equal(JSON.stringify(env.studio.lines), before);

  // An edit after it that costs nothing more does not take the way back away either.
  edit(rowsOfText(5).map((row, i) => (i === 1 ? `[03:00.00]${row}` : row)).join('\n'));
  edit(rowsOfText(2).join('\n'));
  assert.deepEqual(times(env.studio), [10, 180]);
  env.studio.undo();
  assert.equal(JSON.stringify(env.studio.lines), before);

  // Work done since then is taken back first, one step at a time, and the text goes with it.
  const tapAt = (t) => {
    env.player.t = t;
    env.clock.advance(5000);
    env.studio.tap();
  };
  edit('other one\nother two');
  tapAt(12);
  edit('other one!\nother two');
  tapAt(16);
  assert.deepEqual(pairs(env.studio.lines), [['other one!', 12], ['other two', 16]]);
  const back = () => {
    env.studio.undo();
    assert.equal(env.dom.byId('studioText').value, env.studio.lines.map((l) => l.text).join('\n'));
    assert.equal(env.studio.rows.length, env.studio.lines.length);
    return pairs(env.studio.lines);
  };
  assert.deepEqual(back(), [['other one!', 12], ['other two', null]]);
  assert.deepEqual(back(), [['other one', 12], ['other two', null]]);
  assert.deepEqual(back(), [['other one', null], ['other two', null]]);
  back();
  assert.equal(JSON.stringify(env.studio.lines), before);

  // The box emptied on the way (step 2 turns that down): still one press, and never a list without lines.
  edit('x');
  edit('');
  assert.equal(env.studio.step, 'write');
  edit(rowsOfText(5).join('\n'));
  back();
  assert.equal(JSON.stringify(env.studio.lines), before);
  assert.equal(JSON.stringify(loadDraft(env.song.id).lines), before);
});

test('one press too many, when an edit has been taken back, does not cost a line its time', () => {
  const env = fresh({ texts: rowsOfText(4), timed: 3 });
  env.studio.setStep('write');
  typeText(env.dom, 'x');
  env.studio.setStep('sync');
  env.studio.undo();
  assert.deepEqual(times(env.studio), [10, 15, 20, null]);
  env.studio.undo();
  assert.deepEqual(times(env.studio), [10, 15, 20, null]);
  assert.match(lastToast(env.dom), /되돌릴 작업이 없어요/);
  assert.equal(env.player.seeks.length, 0);
});

test('studio-2: through the editor, a line inserted in step 1 leaves the next tap usable', () => {
  const env = fresh({ texts: ['v1', 'v2', 'v3', 'v4', 'hook', 'v5', 'v6'] });
  env.studio.setStep('write');
  typeText(env.dom, ['v1', 'hook', 'v2', 'v3', 'v4', 'hook', 'v5', 'v6'].join('\n'));
  env.studio.setStep('sync');
  assert.deepEqual(times(env.studio), [10, null, 15, 20, 25, 30, 35, 40]);
  assert.equal(env.studio.cursor, 1);
  env.studio.pick(1);
  env.player.t = 12.5;
  env.studio.tap();
  assert.deepEqual(times(env.studio), [10, 12.5, 15, 20, 25, 30, 35, 40]);
});

/* ---------- studio-1: undo ---------- */

test('studio-1: a tap long after picking a row says what it un-timed, and undo brings every line back', () => {
  const env = fresh();
  const before = times(env.studio);
  env.studio.pick(3);
  env.player.t = 52;
  assert.equal(env.studio.handleKey(bodyKey(' ')), true);
  assert.equal(timedCount(env.studio.lines), 5, 'the picked line moved and five later lines lost their time');
  assert.match(lastToast(env.dom), /5줄/);
  assert.match(lastToast(env.dom), /되돌리기/);

  assert.equal(env.studio.handleKey(bodyKey('Backspace')), true);
  assert.deepEqual(times(env.studio), before);
  assert.equal(env.studio.cursor, 3);
  assert.deepEqual(loadDraft(env.song.id).lines.map((l) => l.t), before, 'the saved draft is whole again too');
  assert.equal(env.player.seeks.at(-1), 19, 'and the player is rewound to just before the line above');
});

test('studio-1: pick a row, listen, tap much later, undo restores every line', () => {
  const env = fresh({ timed: 8 }); // two lines still to do, so the cursor stays where it was put
  const before = times(env.studio);
  env.studio.pick(3);
  env.studio.rows[3].li.children[1].children[0].fire('click'); // 듣기
  assert.deepEqual(env.player.starts, [23]);
  env.player.t = 52;
  env.studio.handleKey(bodyKey(' '));
  assert.deepEqual(times(env.studio), [10, 15, 20, 52, null, null, null, null, null, null]);
  env.studio.handleKey(bodyKey('Backspace'));
  assert.deepEqual(times(env.studio), before);
});

test('studio-1: listening with every line timed does not leave the tap armed on that row', () => {
  const env = fresh();
  const before = times(env.studio);
  env.studio.pick(3);
  env.studio.listen(3);
  assert.equal(env.studio.cursor, env.studio.lines.length);
  assert.ok(env.studio.rows[3].li.classList.contains('is-cursor'), 'the row keeps its listen and nudge tools');
  assert.ok(!env.dom.byId('tapBtn').classList.contains('is-armed'));
  env.player.t = 52;
  env.studio.handleKey(bodyKey(' '));
  assert.deepEqual(times(env.studio), before, 'a stray Space re-times nothing');
  assert.equal(env.studio.step, 'save');

  env.studio.setStep('sync');
  env.studio.rows[3].li.children[1].children[2].fire('click'); // +0.1
  assert.equal(env.studio.lines[3].t, 25.1);
});

test('studio-1: undo takes back nudges, breaks and whole-song shifts, and never a line it did not touch', () => {
  const env = fresh({ timed: 0 });
  // Nothing done yet in this visit: nothing to take back.
  env.studio.undo();
  assert.match(lastToast(env.dom), /되돌릴 작업이 없어요/);

  for (const t of [10, 15, 20]) {
    env.player.t = t;
    env.studio.tap();
  }
  env.studio.nudge(1, 1);
  env.player.t = 23;
  env.studio.markBreak();
  env.studio.shiftAll(0.1);
  assert.deepEqual(env.studio.lines.slice(0, 3), [
    { text: 'made-up row 0', t: 10.1, end: null },
    { text: 'made-up row 1', t: 15.2, end: null },
    { text: 'made-up row 2', t: 20.1, end: 23.1 },
  ]);
  const seeks = env.player.seeks.length;
  env.studio.undo(); // the shift
  assert.equal(env.studio.lines[2].end, 23);
  env.studio.undo(); // the break
  assert.equal(env.studio.lines[2].end, null);
  env.studio.undo(); // the nudge
  assert.equal(env.studio.lines[1].t, 15);
  assert.equal(env.player.seeks.length, seeks, 'only taking back a tap rewinds the song');
  env.studio.undo(); // the third tap
  assert.deepEqual(times(env.studio).slice(0, 3), [10, 15, null]);
  assert.equal(env.studio.cursor, 2);
  assert.equal(env.player.seeks.at(-1), 14);

  // After a reload the history is gone: picking a row and pressing undo must not erase the row above.
  const again = reopen(env);
  again.studio.pick(1);
  again.studio.undo();
  assert.deepEqual(times(again.studio).slice(0, 3), [10, 15, null]);
});

test('studio-1: the undo stack is capped', () => {
  const env = fresh({ texts: rowsOfText(2), timed: 2 });
  for (let i = 0; i < 130; i++) env.studio.nudge(1, i % 2 ? -1 : 1);
  assert.equal(env.studio.history.length, 100);
});

/* ---------- studio-3, studio-11, buffering: the tap button ---------- */

test('studio-3: a long press on the tap button times one line', () => {
  for (const held of [750, 5000]) {
    const env = fresh({ timed: 0 });
    const button = env.dom.byId('tapBtn');
    env.player.t = 12;
    button.fire('pointerdown');
    env.clock.advance(held);
    env.player.t = 12 + held / 1000;
    button.fire('click');
    assert.deepEqual(times(env.studio).slice(0, 2), [12, null], `held ${held} ms`);
    assert.equal(env.studio.cursor, 1);

    // A click with no press before it (a screen reader's activation) still works.
    env.player.t = 30;
    env.clock.advance(1000);
    button.fire('click');
    assert.equal(env.studio.lines[1].t, 30);
  }
});

test('studio-11: the press only times; starting the music and going to the save step wait for the click', () => {
  const env = fresh({ timed: 0 });
  const button = env.dom.byId('tapBtn');
  env.player.code = PS.PAUSED;
  button.fire('pointerdown');
  assert.equal(env.player.plays, 0, 'a touch that is still down has not started anything');
  button.fire('click');
  assert.equal(env.player.plays, 1);

  const done = fresh();
  const doneButton = done.dom.byId('tapBtn');
  doneButton.fire('pointerdown');
  assert.equal(done.studio.step, 'sync', 'the pane under the finger does not change while it is down');
  doneButton.fire('click');
  assert.equal(done.studio.step, 'save');
});

test('studio-11: a press that turns into a scroll gives its line back', () => {
  const env = fresh({ timed: 2 });
  const button = env.dom.byId('tapBtn');
  env.player.t = 21;
  button.fire('pointerdown');
  assert.equal(env.studio.lines[2].t, 21);
  button.fire('pointercancel');
  assert.deepEqual(times(env.studio).slice(0, 3), [10, 15, null]);
  assert.equal(env.studio.cursor, 2);
  assert.equal(env.studio.history.length, 2, 'the cancelled tap leaves nothing to undo');
  assert.equal(loadDraft(env.song.id).lines[2].t, null);

  // The next real tap is unaffected.
  env.player.t = 22;
  button.fire('pointerdown');
  button.fire('click');
  assert.equal(env.studio.lines[2].t, 22);
  assert.equal(env.studio.cursor, 3);
});

test('a press while the player is still buffering times nothing', () => {
  const env = fresh({ timed: 0 });
  const button = env.dom.byId('tapBtn');
  env.player.code = PS.PAUSED;
  env.player.t = 0;
  button.fire('pointerdown');
  button.fire('click'); // starts the music: buffering
  assert.equal(env.player.code, PS.BUFFERING);
  env.studio.onPlayerState();
  assert.notEqual(env.dom.byId('tapLabel').textContent, '꾹 누르기');
  button.fire('pointerdown');
  button.fire('click');
  env.clock.advance(1000);
  env.studio.handleKey(bodyKey(' '));
  assert.deepEqual(times(env.studio), new Array(10).fill(null));
  assert.equal(env.player.plays, 1);

  env.player.code = PS.PLAYING;
  env.player.t = 8;
  env.studio.onPlayerState();
  assert.equal(env.dom.byId('tapLabel').textContent, '꾹 누르기');
  button.fire('pointerdown');
  button.fire('click');
  assert.equal(env.studio.lines[0].t, 8);
});

/* ---------- holding the button for as long as the singing lasts ---------- */

/** Press at one time of the song and let go at another. */
function holdButton(env, from, to) {
  const button = env.dom.byId('tapBtn');
  env.player.t = from;
  button.fire('pointerdown');
  env.player.t = to;
  env.studio.update(to);
  const label = env.dom.byId('tapLabel').textContent;
  button.fire('pointerup');
  button.fire('click');
  return label;
}
const spans = (studio) => studio.lines.map((l) => [l.t, l.end]);

test('hold: letting go ends the line, and one undo takes the whole press back', () => {
  const env = fresh({ timed: 0 });
  assert.equal(holdButton(env, 12, 15.5), '소리가 끊기면 떼기');
  assert.deepEqual(spans(env.studio).slice(0, 2), [[12, 15.5], [null, null]]);
  assert.equal(env.dom.byId('tapLabel').textContent, '꾹 누르기');
  assert.deepEqual(loadDraft(env.song.id).lines[0], { text: 'made-up row 0', t: 12, end: 15.5 });
  assert.match(env.studio.exportText(), /\[00:12\.00\]made-up row 0\n\[00:15\.50\]\n/);

  holdButton(env, 18, 21);
  env.studio.undo();
  assert.deepEqual(spans(env.studio).slice(0, 2), [[12, 15.5], [null, null]]);
});

test('hold: a tap, a slow one too, says nothing about the end', () => {
  const env = fresh({ timed: 0, texts: ['가나다라 마바사아 자차카타 파하', '둘째 줄'] });
  assert.equal(holdButton(env, 12, 12.15), '꾹 누르기');
  assert.equal(holdButton(env, 20, 20.3), '꾹 누르기', 'the last line, and the press is still down');
  assert.deepEqual(spans(env.studio), [[12, null], [20, null]]);
  assert.equal(env.dom.byId('tapLabel').textContent, '끝! 저장하러 가기');

  // Fourteen syllables are not sung in 0.8 s.
  env.studio.pick(0);
  holdButton(env, 12, 12.8);
  assert.equal(env.studio.lines[0].end, null);
});

test('hold: the Space bar works the same way', () => {
  const env = fresh({ timed: 0 });
  env.player.t = 12;
  env.studio.handleKey(bodyKey(' '));
  env.player.t = 14;
  env.studio.handleKey({ ...bodyKey(' '), repeat: true });
  env.player.t = 16;
  env.studio.release('Tab');
  assert.equal(env.studio.lines[0].end, null, 'another key coming up is not the end');
  env.studio.release('Space');
  assert.deepEqual(spans(env.studio).slice(0, 2), [[12, 16], [null, null]]);
  env.player.t = 17;
  env.studio.release('Space');
  assert.equal(env.studio.lines[0].end, 16);
});

test('hold: a press that was lost sight of leaves only the start', () => {
  const button = (env) => env.dom.byId('tapBtn');
  const lost = {
    'the window lost the focus': (env) => env.studio.letGo(),
    'the page went away': (env) => env.studio.leave(),
    'the song was paused': (env) => (env.player.code = PS.PAUSED),
    'another step was opened': (env) => env.studio.setStep('save'),
    'the song was turned back': (env) => (env.player.t = 3),
  };
  for (const [what, happens] of Object.entries(lost)) {
    const env = fresh({ timed: 0 });
    env.player.t = 12;
    button(env).fire('pointerdown');
    env.player.t = 16;
    happens(env);
    button(env).fire('pointerup');
    assert.deepEqual(spans(env.studio)[0], [12, null], what);
  }
  // Taken back with the keyboard while the finger is still down.
  const env = fresh({ timed: 0 });
  env.player.t = 12;
  button(env).fire('pointerdown');
  env.studio.undo();
  env.player.t = 16;
  button(env).fire('pointerup');
  assert.deepEqual(spans(env.studio)[0], [null, null]);
});

test('hold: with two thumbs the next line begins before the first thumb is up', () => {
  const env = fresh({ timed: 0 });
  const button = env.dom.byId('tapBtn');
  const at = (t, type, pointerId) => {
    env.player.t = t;
    button.fire(type, { pointerId });
  };
  at(12, 'pointerdown', 1);
  at(15, 'pointerdown', 2);
  at(15.2, 'pointerup', 1);
  at(19, 'pointerup', 2);
  assert.deepEqual(spans(env.studio).slice(0, 3), [[12, null], [15, 19], [null, null]]);
});

test('hold: going over a timed song again replaces starts and ends one by one', () => {
  const env = fresh({ texts: rowsOfText(3) });
  env.studio.pick(0);
  holdButton(env, 10.2, 13);
  holdButton(env, 15.1, 18);
  holdButton(env, 20.3, 23);
  assert.deepEqual(spans(env.studio), [[10.2, 13], [15.1, 18], [20.3, 23]]);
});

test('the file for LRCLIB lyrics holds the times and none of the words', () => {
  const words = parseLrc('[00:10.00]made-up row 0 and more\n[00:15.00]made-up row 1\n').lines;
  const pub = { source: 'lrclib', meta: {}, lines: words, words };
  const rewrite = (texts) => {
    const env = fresh({ song: newSong({ lrclib: 7 }), texts: [], pub });
    env.studio.setStep('write');
    typeText(env.dom, texts.join('\n'));
    env.studio.setStep('sync');
    env.player.code = PS.PLAYING;
    return env;
  };
  const env = rewrite(['made-up row 0', 'and more', 'made-up row 1']);
  holdButton(env, 10, 12);
  holdButton(env, 13, 14);
  env.studio.pick(2);
  holdButton(env, 15, 17);
  env.studio.setStep('save');
  assert.match(env.dom.byId('saveSummary').textContent, /시간만/);
  const file = parseLrc(env.studio.exportText());
  assert.doesNotMatch(env.studio.exportText(), /made-up|more/);
  assert.equal(file.meta.lrclib, '7');
  assert.deepEqual(withWords(file, words).map((l) => [l.text, l.t, l.end]), [
    ['made-up row 0', 10, 12],
    ['and more', 13, 14],
    ['made-up row 1', 15, 17],
  ]);
  // Put online, it is this very draft: nothing to warn about, and the next file goes by LRCLIB's lines still.
  const again = reopen(env, { ...pub, lines: withWords(file, words), ownTimes: true });
  assert.equal(again.studio.isPublished(), true);
  assert.equal(again.studio.exportText(), env.studio.exportText());

  // With a word changed the times alone would not do.
  const other = rewrite(['made-up line 0', 'made-up row 1']);
  holdButton(other, 10, 12);
  other.studio.setStep('save');
  assert.match(other.dom.byId('saveSummary').textContent, /글자까지/);
  assert.match(other.studio.exportText(), /made-up line 0/);
});

/* ---------- studio-5: breaks ---------- */

test('studio-5: 쉬는 구간 ends the line being played, wherever the cursor is', () => {
  const all = fresh();
  all.player.t = 28;
  all.studio.markBreak();
  assert.equal(all.studio.lines[3].end, 28, 'every line timed: the line at 25 s is the one playing at 28 s');
  assert.equal(lastToast(all.dom), '여기부터 쉬는 구간으로 표시했어요.');
  assert.match(all.studio.exportText(), /\[00:25\.00\]made-up row 3\n\[00:28\.00\]\n/);

  const parked = fresh();
  parked.studio.pick(3);
  parked.player.t = 41;
  parked.studio.markBreak();
  assert.equal(parked.studio.lines[2].end, null, 'not the line above the cursor');
  assert.equal(parked.studio.lines[6].end, 41);

  const early = fresh();
  early.player.t = 30.1; // a line began at 30 s
  early.studio.markBreak();
  assert.equal(lastToast(early.dom), '줄이 시작된 뒤에 눌러 주세요.');
  early.player.t = 5; // before the first line
  early.studio.markBreak();
  assert.equal(lastToast(early.dom), '줄이 시작된 뒤에 눌러 주세요.');
  assert.ok(early.studio.lines.every((l) => l.end == null));
});

/* ---------- studio-6 / flows-14: storage that refuses writes ---------- */

for (const storage of ['readonly', 'dead']) {
  test(`studio-6: with ${storage} storage the preview and the way back keep the work`, () => {
    const env = fresh({ storage });
    const warnings = env.dom.toastNode.said.filter((text) => text.includes('임시 저장이 안 돼요'));
    assert.equal(warnings.length, 1, 'the warning is still shown, once');

    env.studio.setStep('save');
    env.studio.preview();
    assert.equal(env.previews.length, 1);
    assert.equal(timedCount(loadDraft(env.song.id).lines), 10, 'the stage can read the draft back');

    // Coming back from the preview: the route change, then the lyrics arriving.
    env.studio.begin(env.song);
    env.studio.open(env.song, null);
    assert.equal(timedCount(env.studio.lines), 10);
    assert.equal(env.studio.step, 'sync');

    // Even with nothing to read back at all, lines that were never stored are not thrown away.
    store.remove(`draft:${env.song.id}`);
    env.studio.open(env.song, null);
    assert.equal(timedCount(env.studio.lines), 10);
  });
}

/* ---------- studio-7: time-tagged and plain lines together ---------- */

test('studio-7: plain lines pasted with time-tagged ones are kept', () => {
  const { linesFromText } = studioModule;
  assert.deepEqual(pairs(linesFromText('[00:10.00]made-up a\n[00:15.00]made-up b\nmade-up c\nmade-up d', [])), [
    ['made-up a', 10],
    ['made-up b', 15],
    ['made-up c', null],
    ['made-up d', null],
  ]);

  const env = fresh({ texts: [], timed: 0 });
  typeText(env.dom, '[ti:Placeholder]\n[00:10.00]made-up a\n[00:15.00]made-up b\n[00:18.00]\nmade-up c\n\nmade-up d');
  assert.equal(env.dom.byId('studioCount').textContent, '4줄');
  env.studio.setStep('sync');
  assert.deepEqual(env.studio.lines, [
    { text: 'made-up a', t: 10, end: null },
    { text: 'made-up b', t: 15, end: 18 },
    { text: 'made-up c', t: null, end: null },
    { text: 'made-up d', t: null, end: null },
  ]);
  assert.equal(env.dom.byId('studioText').value, 'made-up a\nmade-up b\nmade-up c\nmade-up d');
  assert.equal(env.studio.cursor, 2);
});

test('studio-7: tagged lines added below a timed list do not replace it', () => {
  const env = fresh();
  env.studio.setStep('write');
  typeText(env.dom, `${env.dom.byId('studioText').value}\n[01:20.00]extra one\n[01:25.00]extra two`);
  env.studio.setStep('sync');
  assert.deepEqual(times(env.studio), [10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 80, 85]);
  assert.equal(loadDraft(env.song.id).lines.length, 12);
});

test('studio-7: a whole .lrc is still read as one, and one tagged line keeps its time', () => {
  const { linesFromText } = studioModule;
  const WHOLE = '[ar:Nobody]\n[00:10.00][00:30.00]made-up a\n[00:20.00]made-up b\n[00:25.00]';
  assert.deepEqual(linesFromText(WHOLE, timedLines(['x', 'y'])), [
    { text: 'made-up a', t: 10, end: null },
    { text: 'made-up b', t: 20, end: 25 },
    { text: 'made-up a', t: 30, end: null },
  ]);
  assert.deepEqual(linesFromText('[00:10.50]made-up a', []), [{ text: 'made-up a', t: 10.5, end: null }]);
  // Plain text only: times come from the lines it replaces.
  assert.deepEqual(pairs(linesFromText('x\ny\nz', timedLines(['x', 'y']))), [
    ['x', 10],
    ['y', 15],
    ['z', null],
  ]);
  // A remembered time that no longer fits before a typed tag is dropped, not kept out of order.
  assert.deepEqual(pairs(linesFromText('x\n[00:05.00]new', timedLines(['x']))), [
    ['x', null],
    ['new', 5],
  ]);
});

test('studio-7: a header line above an .lrc costs neither its repeated lines nor its [offset:]', () => {
  const { linesFromText } = studioModule;
  const BODY = '[offset:500]\n[00:10.00]made-up a\n[00:14.00][00:40.00]made-up b\n[00:17.00][00:43.00]\n[00:18.00]made-up c';
  const read = linesFromText(BODY, []);
  assert.deepEqual(read, [
    { text: 'made-up a', t: 9.5, end: null },
    { text: 'made-up b', t: 13.5, end: 16.5 },
    { text: 'made-up c', t: 17.5, end: null },
    { text: 'made-up b', t: 39.5, end: 42.5 },
  ]);
  assert.deepEqual(linesFromText(`Title - Nobody\n${BODY}\nmade-up d`, []), [
    { text: 'Title - Nobody', t: null, end: null },
    ...read.slice(0, 3),
    { text: 'made-up d', t: null, end: null }, // it was written under made-up c
    read[3],
  ]);
  // Two voices on one time are two lines, with a header line or without.
  assert.deepEqual(pairs(linesFromText('Title\n[00:10.00]one\n[00:10.00]two', [])), [
    ['Title', null],
    ['one', 10],
    ['two', 10],
  ]);
});

test('studio-7: lines with double spaces keep their times when a line is added in step 1', () => {
  const env = fresh({ texts: [], timed: 0 });
  typeText(env.dom, '[00:10.00]one  two\n[00:14.00]three   four\n[00:18.00]five  six');
  env.studio.setStep('sync');
  assert.deepEqual(times(env.studio), [10, 14, 18]);
  env.studio.shiftAll(0.1);
  env.studio.setStep('write');
  env.studio.setStep('sync');
  assert.equal(env.studio.history.length, 1, 'a look at step 1 is no edit: undo still works');
  env.studio.setStep('write');
  typeText(env.dom, `${env.dom.byId('studioText').value}\none more`);
  env.studio.setStep('sync');
  assert.deepEqual(times(env.studio), [10.1, 14.1, 18.1, null]);

  // The same for a draft that was stored with its double spaces.
  const song = newSong();
  const lines = [{ text: 'one  two', t: 10, end: null }, { text: 'three  four', t: 14, end: null }];
  const old = fresh({ song, texts: [], timed: 0, data: new Map([[`smallstage:draft:${song.id}`, JSON.stringify({ v: 1, updatedAt: 1, lines })]]) });
  assert.deepEqual(times(old.studio), [10, 14]);
  old.studio.setStep('write');
  typeText(old.dom, `${old.dom.byId('studioText').value}\none more`);
  old.studio.setStep('sync');
  assert.deepEqual(times(old.studio), [10, 14, null]);
});

/* ---------- studio-8: drafts and the published lyrics ---------- */

const PUBLISHED = '[00:10.00]made-up a\n[00:15.00]made-up  b\n[00:20.00]made-up c\n';

test('studio-8: looking at published lyrics, previewing them and visiting step 1 leave no draft', () => {
  const env = fresh({ texts: [], pub: published(PUBLISHED) });
  assert.equal(env.studio.step, 'sync');
  assert.equal(loadDraft(env.song.id), null, 'opening writes nothing, double space or not');
  env.studio.setStep('save');
  env.studio.preview();
  assert.deepEqual(env.previews, [{ id: env.song.id, from: 7 }]);
  assert.equal(loadDraft(env.song.id), null, 'nor does the preview');
  env.studio.setStep('write');
  env.studio.setStep('sync');
  assert.equal(loadDraft(env.song.id), null, 'nor does a look at step 1');
  assert.equal(env.dom.data.size, 0);

  env.studio.nudge(1, 1); // a real edit
  assert.equal(loadDraft(env.song.id).lines[1].t, 15.1);
});

test('studio-8: a draft older than the published lyrics is pointed out, with a way to start again', () => {
  const env = fresh({ texts: [], pub: published(PUBLISHED) });
  env.studio.nudge(1, 1);
  assert.equal(env.studio.notice.hidden, true);

  // Same published file later: the draft is the owner's own edit, nothing to say.
  const same = reopen(env, published(PUBLISHED));
  assert.equal(same.studio.notice.hidden, true);
  assert.equal(same.studio.lines[1].t, 15.1);

  // The file was corrected by hand since.
  const NEWER = '[00:10.00]made-up a\n[00:15.00]made-up b fixed\n[00:20.00]made-up c\n[00:25.00]made-up d\n';
  const later = reopen(env, published(NEWER));
  assert.equal(later.studio.lines.length, 3, 'the draft is still what is shown');
  assert.equal(later.studio.notice.hidden, false);
  assert.match(later.studio.noticeText.textContent, /게시된 가사가 바뀌었어요/);
  assert.equal(later.studio.noticeBtn.hidden, false);
  assert.equal(later.studio.noticeBtn.textContent, '게시된 가사로 다시 시작');
  assert.equal(later.studio.notice.parent, later.dom.root);

  later.studio.noticeBtn.fire('click');
  assert.equal(later.studio.lines.length, 3, 'one press only asks');
  later.clock.advance(1000);
  later.studio.noticeBtn.fire('click');
  assert.deepEqual(later.studio.lines.map((l) => l.text), ['made-up a', 'made-up b fixed', 'made-up c', 'made-up d']);
  assert.equal(later.studio.notice.hidden, true);
  assert.equal(loadDraft(env.song.id), null);
  assert.equal(later.dom.data.size, 0, 'nothing of the old draft is left in storage');
});

test('studio-8: a draft from before this check, and a file saved from the draft itself', () => {
  // An old draft with no record of what it began from: it differs, and that is all that is said.
  const dom = installDom();
  installClock();
  const song = newSong();
  saveDraft(song.id, [
    { text: 'made-up a', t: 11, end: null },
    { text: 'made-up b', t: 16, end: null },
  ]);
  const studio = new Studio({ root: dom.root, getPlayer: () => null, onPreview: () => {} });
  studio.open(song, published(PUBLISHED));
  assert.equal(studio.notice.hidden, false);
  assert.match(studio.noticeText.textContent, /게시된 가사와 내용이 달라요/);
  assert.equal(studio.noticeBtn.hidden, false);

  // Timed from nothing, saved, deployed: the published file is this draft, so there is nothing to point out.
  const env = fresh({ texts: rowsOfText(4), timed: 3 });
  const deployed = published(env.studio.exportText());
  const back = reopen(env, deployed);
  assert.equal(back.studio.lines.length, 4);
  assert.equal(back.studio.notice.hidden, true);
});

test('studio-8: reset goes back to the published lyrics', () => {
  const env = fresh({ texts: [], pub: published(PUBLISHED) });
  env.studio.nudge(0, 1);
  env.studio.setStep('save');
  env.studio.reset();
  env.clock.advance(1000);
  env.studio.reset();
  assert.deepEqual(times(env.studio), [10, 15, 20]);
  assert.equal(env.studio.step, 'sync');
  assert.equal(env.dom.byId('studioText').value, 'made-up a\nmade-up b\nmade-up c');
  assert.equal(loadDraft(env.song.id), null);
});

test('published lyrics that could not be loaded are not taken for "no lyrics"', () => {
  const FAILED = { source: null, meta: {}, lines: [], failed: true };
  const env = fresh({ texts: [], pub: published(PUBLISHED) });
  env.studio.nudge(1, 1);
  const offline = reopen(env, FAILED);
  assert.equal(offline.studio.lines[1].t, 15.1, 'the draft is kept');
  assert.equal(offline.studio.notice.hidden, false);
  assert.match(offline.studio.noticeText.textContent, /불러오지 못했어요/);
  assert.equal(offline.studio.noticeBtn.hidden, true, 'there is nothing to restart from');
  offline.studio.restart();
  offline.clock.advance(1000);
  offline.studio.restart();
  assert.equal(offline.studio.lines[1].t, 15.1);

  // Back online with the same file: the draft still counts as an edit of it, not as out of date.
  const online = reopen(env, published(PUBLISHED));
  assert.equal(online.studio.notice.hidden, true);

  const bare = fresh({ texts: [], pub: FAILED });
  assert.equal(bare.studio.lines.length, 0);
  assert.equal(bare.studio.notice.hidden, false);
  assert.equal(bare.studio.noticeBtn.hidden, true);
});

/* ---------- studio-9 / flows-13: text typed in step 1 ---------- */

test('studio-9: text typed in step 1 survives leaving the studio and a reload', () => {
  const TYPED = 'made-up a\n\nmade-up b\nmade-up c';
  const env = fresh({ texts: [] });
  typeText(env.dom, TYPED);
  assert.equal(env.dom.byId('studioText').value, TYPED, 'typing is not read into lines, so the field is left alone');
  assert.equal(env.studio.lines.length, 0);
  env.studio.leave();

  const back = reopen(env);
  assert.equal(back.dom.byId('studioText').value, TYPED);
  assert.equal(back.dom.byId('studioCount').textContent, '3줄');
  assert.equal(back.studio.step, 'write');
  assert.equal(loadDraft(env.song.id), null, 'nothing was timed or applied on the way');

  // Once the text has become lines it is no longer kept twice.
  back.studio.setStep('sync');
  assert.equal(back.studio.lines.length, 3);
  assert.equal(store.get(`draftText:${env.song.id}`), null);
  const applied = reopen(back);
  assert.equal(applied.studio.step, 'sync');
  assert.equal(applied.dom.byId('studioText').value, 'made-up a\nmade-up b\nmade-up c');
});

test('studio-9: typing is saved after a short pause, without leave()', () => {
  const env = fresh({ texts: [] });
  typeText(env.dom, 'made-up a');
  env.clock.advance(200);
  typeText(env.dom, 'made-up a\nmade-up b');
  env.clock.advance(399);
  assert.equal(store.get(`draftText:${env.song.id}`), null, 'not on every keystroke');
  env.clock.advance(1);
  assert.equal(store.get(`draftText:${env.song.id}`), 'made-up a\nmade-up b');

  // Edits to an existing timed list come back too, next to the lines they have not replaced yet.
  const timed = fresh({ texts: rowsOfText(3) });
  timed.studio.setStep('write');
  typeText(timed.dom, 'made-up row 0\nmade-up row 1 and more\nmade-up row 2');
  timed.studio.leave();
  const back = reopen(timed);
  assert.equal(back.studio.step, 'write');
  assert.equal(back.dom.byId('studioText').value, 'made-up row 0\nmade-up row 1 and more\nmade-up row 2');
  assert.deepEqual(times(back.studio), [10, 15, 20]);
  back.studio.setStep('sync');
  assert.deepEqual(times(back.studio), [10, 15, 20], 'a one-line rewording keeps its time');
  assert.equal(back.studio.lines[1].text, 'made-up row 1 and more');

  // Reset forgets typed text as well.
  back.studio.setStep('write');
  typeText(back.dom, 'half an idea');
  back.studio.leave();
  assert.equal(store.get(`draftText:${timed.song.id}`), 'half an idea');
  back.studio.reset();
  back.clock.advance(1000);
  back.studio.reset();
  assert.equal(store.get(`draftText:${timed.song.id}`), null);
  assert.equal(reopen(back).dom.byId('studioText').value, '');
});

/* ---------- studio-10: the two-press reset ---------- */

test('studio-10: a double click does not wipe the draft, and nothing is armed at the start', () => {
  const env = fresh();
  const button = env.dom.byId('saveReset');
  env.studio.setStep('save');
  button.fire('click');
  env.clock.advance(150);
  button.fire('click');
  assert.equal(env.studio.lines.length, 10);
  assert.equal(button.textContent, '한 번 더 누르면 지워져요');
  env.clock.advance(300);
  button.fire('click'); // 450 ms after the first: still too soon
  assert.equal(env.studio.lines.length, 10);
  env.clock.advance(150);
  button.fire('click'); // 600 ms after the first
  assert.equal(env.studio.lines.length, 0);
  assert.equal(lastToast(env.dom), '초안을 지웠어요.');
  assert.equal(button.textContent, '이 곡의 초안 지우기');
  assert.equal(loadDraft(env.song.id), null);

  // One press shortly after the page loaded is a first press like any other.
  const early = fresh({ clockStart: 0 });
  early.clock.now = 3000;
  early.studio.setStep('save');
  early.studio.reset();
  assert.equal(early.studio.lines.length, 10);
});

test('studio-10: the second press has to come within four seconds', () => {
  const env = fresh();
  const button = env.dom.byId('saveReset');
  env.studio.setStep('save');
  button.fire('click');
  env.clock.advance(4100);
  assert.equal(button.textContent, '이 곡의 초안 지우기', 'the question is withdrawn');
  button.fire('click'); // asks again
  assert.equal(env.studio.lines.length, 10);
  assert.equal(button.textContent, '한 번 더 누르면 지워져요');
  env.clock.advance(3900);
  button.fire('click');
  assert.equal(env.studio.lines.length, 0);
});

/* ---------- studio-13 / flows-19 (c): the download ---------- */

async function withFakeUrls(run) {
  const real = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  const log = { made: 0, revoked: [] };
  URL.createObjectURL = () => `blob:fake-${++log.made}`;
  URL.revokeObjectURL = (url) => void log.revoked.push(url);
  try {
    await run(log);
  } finally {
    URL.createObjectURL = real.create;
    URL.revokeObjectURL = real.revoke;
  }
}

test('studio-13: the download is announced as started, and its URL lives for a minute', async () => {
  await withFakeUrls(async (log) => {
    const env = fresh();
    let clicked = null;
    const append = env.dom.body.append.bind(env.dom.body);
    env.dom.body.append = (node) => {
      if (node.tagName === 'A') node.addEventListener('click', () => (clicked = { ...node.attrs }));
      append(node);
    };
    await env.studio.saveFile();
    assert.deepEqual(clicked, { href: 'blob:fake-1', download: `${env.song.id}.lrc` });
    assert.equal(lastToast(env.dom), `${env.song.id}.lrc 내려받기를 시작했어요. 안 보이면 내용 복사를 써 주세요.`);
    env.clock.advance(59_000);
    assert.deepEqual(log.revoked, [], 'a slow download prompt can still be answered');
    env.clock.advance(1000);
    assert.deepEqual(log.revoked, ['blob:fake-1']);
  });
});

test('studio-13: in an in-app browser no download is attempted and copying is the main way out', async () => {
  await withFakeUrls(async (log) => {
    const env = fresh({ inApp: true });
    assert.ok(!env.dom.byId('saveCopy').classList.contains('btn--ghost'));
    assert.ok(env.dom.byId('saveFile').classList.contains('btn--ghost'));
    await env.studio.saveFile();
    assert.equal(log.made, 0);
    assert.equal(env.dom.body.children.length, 0);
    assert.match(lastToast(env.dom), /내용 복사를 써 주세요/);
    assert.match(lastToast(env.dom), /앱 안/);

    // Elsewhere the buttons are as the page ships them.
    const plain = fresh();
    assert.ok(plain.dom.byId('saveCopy').classList.contains('btn--ghost'));
    assert.ok(!plain.dom.byId('saveFile').classList.contains('btn--ghost'));
  });
});

/* ---------- lyric time: the player's clock plus the song's offset ---------- */

test('a song with an offset is timed, shown and sought in lyric time', () => {
  const env = fresh({ song: newSong({ offset: 0.5 }), texts: rowsOfText(3), timed: 0 });
  env.player.t = 12;
  env.studio.tap();
  env.player.t = 17;
  env.studio.tap();
  assert.deepEqual(times(env.studio), [12.5, 17.5, null], 'what the stage will compare with its own clock + offset');

  // update() is handed the raw player clock.
  env.studio.update(11.9);
  assert.ok(!env.studio.rows[0].li.classList.contains('is-playing'));
  env.studio.update(12.1);
  assert.ok(env.studio.rows[0].li.classList.contains('is-playing'));

  env.studio.pick(1); // three seconds of run-up before 17.5 in lyric time
  assert.equal(env.player.seeks.at(-1), 14);
  env.studio.listen(1);
  assert.equal(env.player.starts.at(-1), 15);
  env.studio.pick(2); // untimed: a second before the line above
  assert.equal(env.player.seeks.at(-1), 16);

  env.player.t = 19;
  env.studio.markBreak();
  assert.equal(env.studio.lines[1].end, 19.5);

  env.studio.setStep('save');
  env.studio.preview();
  assert.deepEqual(env.previews, [{ id: env.song.id, from: 9 }], 'a player position, three seconds before the first line');
  assert.match(env.studio.exportText(), /\[00:12\.50\]made-up row 0/);
});

/* ---------- begin(): the studio half of studio-12 / flows-12 ---------- */

test('begin() leaves an empty studio that takes no input until open()', () => {
  const env = fresh();
  const draftBefore = JSON.stringify(loadDraft(env.song.id).lines);
  const next = newSong();
  env.studio.begin(next);

  assert.equal(env.studio.rows.length, 0);
  assert.equal(env.dom.byId('syncList').children.length, 0);
  assert.equal(env.dom.byId('studioText').value, '');
  assert.equal(env.dom.byId('studioText').disabled, true);
  assert.equal(env.studio.step, 'write');

  env.player.t = 99;
  assert.equal(env.studio.handleKey(bodyKey(' ')), false);
  assert.equal(env.studio.handleKey(bodyKey('Backspace')), false);
  env.studio.tap();
  env.dom.byId('tapBtn').fire('pointerdown');
  env.dom.byId('tapBtn').fire('click');
  env.dom.byId('tapUndo').fire('click');
  env.dom.byId('tapBreak').fire('click');
  env.dom.tabs[1].fire('click');
  env.studio.setStep('sync');
  env.dom.byId('saveReset').fire('click');
  env.clock.advance(1000);
  env.dom.byId('saveReset').fire('click');
  assert.equal(env.studio.step, 'write');
  assert.equal(JSON.stringify(loadDraft(env.song.id).lines), draftBefore, 'the song before is not touched');
  assert.equal(loadDraft(next.id), null);
  assert.equal(env.player.plays, 0);

  env.studio.open(next, published(PUBLISHED));
  assert.equal(env.dom.byId('studioText').disabled, false);
  assert.equal(env.studio.rows.length, 3);
  assert.equal(env.studio.step, 'sync');
  assert.equal(env.studio.handleKey(bodyKey('Backspace')), true);
});

test('before the first open() the editor takes no input, and begin() keeps text typed for the song being left', () => {
  const dom = installDom();
  installClock();
  const studio = new Studio({ root: dom.root, getPlayer: () => null, onPreview: () => {} });
  assert.equal(dom.byId('studioText').disabled, true);
  assert.equal(studio.handleKey(bodyKey(' ')), false);
  studio.setStep('sync');
  assert.equal(studio.step, 'write');

  const env = fresh({ texts: [] });
  typeText(env.dom, 'made-up a\nmade-up b');
  env.studio.begin(newSong()); // the app went straight to another song, without leave()
  assert.equal(store.get(`draftText:${env.song.id}`), 'made-up a\nmade-up b');
});

/* ---------- coming back, starting again, and an emptied text box ---------- */

test('one\'s own file, put online and then edited further, is not called changed', () => {
  const env = fresh({ texts: rowsOfText(4) });
  const deployed = published(env.studio.exportText());
  const online = reopen(env, deployed);
  assert.equal(online.studio.notice.hidden, true, 'the draft and the file are the same');
  online.studio.nudge(1, 1);

  const later = reopen(online, deployed);
  assert.equal(later.studio.lines[1].t, 15.1);
  assert.equal(later.studio.notice.hidden, true, 'the draft is now an edit of that file');

  const NEWER = published('[00:10.00]made-up row 0\n[00:15.50]made-up row 1\n');
  const changed = reopen(later, NEWER);
  assert.equal(changed.studio.notice.hidden, false);
  assert.match(changed.studio.noticeText.textContent, /게시된 가사가 바뀌었어요/);
});

test('a break that ends where the next line begins does not make the published file look like another one', () => {
  const env = fresh({ texts: [], timed: 0 });
  typeText(env.dom, '[00:10.00]made-up a\n[00:14.00]\n[00:14.00]made-up b\n[00:18.00]made-up c');
  env.studio.setStep('sync');
  assert.equal(env.studio.lines[0].end, 14, 'the draft keeps the mark');
  const deployed = published(env.studio.exportText());
  assert.equal(deployed.lines[0].end, null, 'the file has no use for it');
  const online = reopen(env, deployed);
  assert.equal(online.studio.notice.hidden, true);
  online.studio.nudge(2, 1);
  assert.equal(reopen(online, deployed).studio.notice.hidden, true, 'and the edit after it is an edit of that file');
});

test('with every line timed the list stays where the visitor scrolled it for a while', () => {
  const env = fresh();
  const seen = [];
  env.studio.list.scrollTo = ({ top }) => seen.push(top);
  env.studio.rows.forEach((row, i) => Object.assign(row.li, { offsetTop: i * 50, offsetHeight: 50 }));
  Object.assign(env.studio.list, { clientHeight: 100, scrollHeight: 500 });
  const play = (t) => env.studio.update(t);
  play(21);
  assert.equal(seen.length, 1, 'the list follows the playing line');
  env.studio.list.fire('wheel');
  play(26);
  assert.equal(seen.length, 1, 'not while someone is looking for a line in it');
  env.clock.advance(3600);
  play(31);
  assert.equal(seen.length, 2, 'and again when they are done');

  // With a line still to time, that line comes into view whatever was scrolled before.
  const busy = fresh({ timed: 5 });
  const moves = [];
  busy.studio.list.scrollTo = ({ top }) => moves.push(top);
  busy.studio.rows.forEach((row, i) => Object.assign(row.li, { offsetTop: i * 50, offsetHeight: 50 }));
  Object.assign(busy.studio.list, { clientHeight: 100, scrollHeight: 500 });
  busy.studio.list.fire('wheel');
  busy.studio.pick(8);
  assert.equal(moves.length, 1);
});

test('a text box emptied by a slip does not take the timing with it', () => {
  const env = fresh({ texts: rowsOfText(4), timed: 3 });
  const before = times(env.studio);
  env.studio.setStep('write');
  typeText(env.dom, '  \n');
  env.clock.advance(1000);
  assert.equal(store.get(`draftText:${env.song.id}`), null, 'an empty box is not text worth keeping');

  env.dom.byId('studioToSync').fire('click');
  assert.equal(env.studio.step, 'sync');
  assert.deepEqual(times(env.studio), before);
  assert.equal(timedCount(loadDraft(env.song.id).lines), 3);
  assert.match(lastToast(env.dom), /그대로 뒀어요.*초안 지우기/);
  assert.equal(env.dom.byId('studioText').value, rowsOfText(4).join('\n'), 'step 1 shows the lines again');
  assert.equal(env.dom.byId('studioCount').textContent, '4줄');

  // A new version pasted over the emptied box still replaces the old lines, as pasting always did.
  env.studio.setStep('write');
  typeText(env.dom, '');
  typeText(env.dom, 'made-up row 0\nmade-up new row\nmade-up row 1\nmade-up row 2\nmade-up row 3');
  env.studio.setStep('sync');
  assert.deepEqual(times(env.studio), [10, null, 15, 20, null]);

  // With nothing timed yet there is only the text, and emptying the box means what it says.
  const untimed = fresh({ texts: rowsOfText(3), timed: 0 });
  untimed.studio.setStep('write');
  typeText(untimed.dom, '');
  untimed.studio.setStep('sync');
  assert.equal(untimed.studio.step, 'write');
  assert.equal(untimed.studio.lines.length, 0);
  assert.equal(loadDraft(untimed.song.id), null);
});

test('back from the preview the studio is where it was left, undo included', () => {
  const env = fresh({ texts: rowsOfText(3) });
  env.studio.setStep('save');
  env.studio.preview();
  env.studio.leave();
  env.studio.open(env.song, null);
  assert.equal(env.studio.step, 'save');

  env.studio.setStep('sync');
  env.studio.undo();
  assert.deepEqual(times(env.studio), [10, 15, null], 'the last tap can still be taken back');

  // The same after a line was picked for timing again: it is still the next one.
  env.studio.pick(0);
  env.studio.open(env.song, null);
  assert.equal(env.studio.cursor, 0);
  assert.equal(env.studio.step, 'sync');
});

test('a draft changed in another tab is shown as it is there, with nothing left to undo', () => {
  const env = fresh({ texts: rowsOfText(3) });
  env.studio.setStep('save');
  saveDraft(env.song.id, [
    { text: 'made-up row 0', t: 11, end: null },
    { text: 'made-up row 1', t: 16, end: null },
  ]);
  env.studio.open(env.song, null);
  assert.deepEqual(times(env.studio), [11, 16]);
  assert.equal(env.studio.step, 'sync');
  assert.equal(env.studio.history.length, 0);
  env.studio.undo();
  assert.deepEqual(times(env.studio), [11, 16]);
});

test('the first press starts the music where the next line can be heard coming', () => {
  // Reloaded with two lines timed: the player is new and stands at 0:00.
  const half = reopen(fresh({ texts: rowsOfText(5), timed: 2 }));
  half.studio.tap();
  assert.deepEqual(half.player.starts, [14], 'a second before the last timed line');
  assert.equal(half.player.plays, 0);

  // Opened from the stage in mid-song with nothing timed: the first line is at the start.
  const env = fresh({ texts: [] });
  env.player.t = 60;
  env.player.code = PS.PAUSED;
  env.studio.enter(env.song);
  env.studio.open(env.song, null);
  typeText(env.dom, rowsOfText(3).join('\n'));
  env.studio.setStep('sync');
  env.studio.tap();
  assert.deepEqual(env.player.starts, [0]);

  // From then on the button goes on from wherever the music was paused.
  env.studio.onPlayerState();
  env.player.t = 31;
  env.player.code = PS.PAUSED;
  env.studio.onPlayerState();
  env.studio.tap();
  assert.deepEqual([env.player.starts.length, env.player.plays], [1, 1]);
});

test('a position chosen in the studio is where the first press starts', () => {
  const moved = reopen(fresh({ texts: rowsOfText(5), timed: 2 }));
  moved.player.t = 42; // the seek bar
  moved.studio.tap();
  assert.deepEqual([moved.player.starts, moved.player.plays], [[], 1]);

  // Music already heard here and paused, even close to where the studio opened.
  const heard = reopen(fresh({ texts: rowsOfText(5), timed: 2 }));
  heard.player.code = PS.PLAYING;
  heard.studio.onPlayerState();
  heard.player.t = 0.4;
  heard.player.code = PS.PAUSED;
  heard.studio.onPlayerState();
  heard.studio.tap();
  assert.deepEqual([heard.player.starts, heard.player.plays], [[], 1]);

  // After the last note a press would otherwise start the whole song again.
  const over = fresh({ texts: rowsOfText(5), timed: 2 });
  over.player.t = 200;
  over.player.code = PS.ENDED;
  over.studio.onPlayerState();
  over.studio.tap();
  assert.deepEqual([over.player.starts, over.player.plays], [[14], 0]);

  // A row picked for timing again has put the player in its place.
  const picked = reopen(fresh({ texts: rowsOfText(5) }));
  picked.studio.pick(0);
  assert.deepEqual(picked.player.seeks, [7]);
  picked.studio.tap();
  assert.deepEqual([picked.player.starts, picked.player.plays], [[], 1]);
});

test('while the lyrics are on their way the studio says so', () => {
  const env = fresh({ texts: [] });
  const next = newSong();
  env.studio.begin(next);
  assert.equal(env.studio.notice.hidden, true, 'nothing flashes by when the answer is quick');
  env.dom.byId('studioToSync').fire('click');
  assert.match(lastToast(env.dom), /불러오는 중/);
  env.clock.advance(299);
  assert.equal(env.studio.notice.hidden, true);
  env.clock.advance(1);
  assert.equal(env.studio.notice.hidden, false);
  assert.match(env.studio.noticeText.textContent, /불러오는 중/);
  assert.equal(env.studio.noticeBtn.hidden, true);

  env.studio.open(next, null);
  assert.equal(env.studio.notice.hidden, true);
  env.studio.begin(env.song);
  env.studio.open(env.song, null);
  env.clock.advance(5000);
  assert.equal(env.studio.notice.hidden, true, 'an answer in time leaves no line behind');
});

test('a slow answer does not reset the work begun meanwhile', () => {
  const env = fresh({ texts: rowsOfText(4) });
  env.studio.setStep('save');
  env.studio.leave();
  env.studio.enter(env.song); // back from the stage; the published file is still on its way
  assert.equal(env.studio.ready(), true, 'the studio can be used at once');
  assert.equal(env.studio.step, 'save');
  env.studio.setStep('sync');
  env.studio.pick(1);
  env.player.t = 15.4;
  env.studio.tap();
  assert.equal(env.studio.cursor, 2);

  env.studio.open(env.song, null); // now it arrives
  assert.deepEqual([env.studio.cursor, env.studio.step], [2, 'sync'], 'row 3 is still next');
  env.studio.undo();
  assert.deepEqual(times(env.studio), [10, 15, 20, 25], 'and the last tap can still be taken back');

  // The same with step 1 open and typed in.
  env.studio.setStep('write');
  typeText(env.dom, 'made-up row 0\nmade-up row 1 and more');
  env.studio.enter(env.song);
  env.studio.open(env.song, null);
  assert.equal(env.studio.step, 'write');
  assert.equal(env.dom.byId('studioText').value, 'made-up row 0\nmade-up row 1 and more');
});

test('published lyrics that changed meanwhile are a fresh start when there is no draft', () => {
  const env = fresh({ texts: [], pub: published('[00:10.00]made-up a\n[00:20.00]made-up b\n') });
  env.studio.pick(0);
  env.studio.enter(env.song);
  env.studio.open(env.song, published('[00:11.00]made-up a\n[00:21.00]made-up b\n'));
  assert.deepEqual(times(env.studio), [11, 21]);
  assert.equal(env.studio.cursor, 2);
});

test('the studio knows whether the song has lyrics to show', () => {
  const env = fresh({ texts: rowsOfText(3), timed: 0 });
  assert.equal(env.studio.hasLyrics(), false, 'text alone is nothing to sing from');
  env.player.t = 10;
  env.studio.tap();
  assert.equal(env.studio.hasLyrics(), true);
  assert.equal(fresh({ texts: [], pub: published(PUBLISHED) }).studio.hasLyrics(), true);
  assert.equal(fresh({ texts: [], pub: { lines: [], failed: true } }).studio.hasLyrics(), null, 'nobody can say');
});

test('nudging never moves a line the other way, nor closer than the stage keeps two lines apart', () => {
  // Two voices written with the same time.
  const pub = published('[00:10.00]made-up one\n[00:10.00]made-up two\n[00:14.00]made-up three\n');
  const twins = fresh({ texts: [], pub });
  assert.deepEqual(times(twins.studio), [10, 10, 14]);
  twins.studio.nudge(1, -1);
  twins.studio.nudge(0, 1);
  assert.deepEqual(times(twins.studio), [10, 10, 14], 'neither has room that way');
  assert.equal(twins.studio.history.length, 0, 'and there is nothing to undo');
  twins.studio.nudge(1, 1);
  assert.deepEqual(times(twins.studio), [10, 10.1, 14]);

  // As close as the studio lets two lines come, the saved file still has two lines.
  for (let start = 0; start < 60; start += 0.37) {
    const env = fresh({ texts: rowsOfText(2), timed: 0 });
    env.player.t = 1 + start;
    env.studio.tap();
    env.player.t = 1 + start + 0.14;
    env.studio.tap();
    env.studio.nudge(1, -1);
    env.studio.nudge(1, -1);
    assert.equal(parseLrc(env.studio.exportText()).lines.length, 2, `from ${1 + start}`);
  }
});

test('a line timed again keeps the break marked after it, as long as it still fits', () => {
  const env = fresh({ texts: rowsOfText(2), timed: 1 });
  env.player.t = 14;
  env.studio.markBreak();
  env.player.t = 30;
  env.studio.tap();
  assert.deepEqual([env.studio.lines[0].t, env.studio.lines[0].end], [10, 14]);

  env.studio.pick(0);
  env.player.t = 10.4;
  env.studio.tap();
  assert.deepEqual([env.studio.lines[0].t, env.studio.lines[0].end], [10.4, 14]);

  env.studio.pick(0);
  env.player.t = 13.9; // all but on top of the break
  env.studio.tap();
  assert.deepEqual([env.studio.lines[0].t, env.studio.lines[0].end], [13.9, null]);
});

test('a list that changes its height, as on a phone that is turned, shows the next row again', () => {
  const watched = [];
  globalThis.ResizeObserver = class {
    constructor(callback) {
      this.callback = callback;
    }
    observe(node) {
      watched.push({ node, resized: this.callback });
    }
  };
  try {
    const env = fresh({ texts: rowsOfText(6), timed: 3 });
    const [{ node, resized }] = watched;
    assert.equal(node, env.studio.list);
    const shown = [];
    env.studio.followRow = (index) => shown.push(index);
    env.clock.advance(60_000);
    resized();
    assert.deepEqual(shown, [3]);
    node.fire('touchmove'); // looking around in the list: left alone
    resized();
    assert.deepEqual(shown, [3]);
  } finally {
    delete globalThis.ResizeObserver;
  }
});

test('the row being checked stays in view, tools and all, while its part of the song plays', () => {
  const env = fresh({ texts: rowsOfText(12) }); // timed at 10 s, 15 s, ... 65 s
  const followed = [];
  const follow = env.studio.followRow.bind(env.studio);
  env.studio.followRow = (index, immediate) => {
    if (env.studio.rows[index] && (immediate || index !== env.studio.followed)) followed.push(index);
    follow(index, immediate);
  };
  env.studio.pick(5);
  env.studio.listen(5);
  assert.equal(env.studio.inspect, 5);
  followed.length = 0;
  for (let t = 33; t < 48; t += 0.5) env.studio.update(t); // from the row before to the row after the next
  assert.deepEqual(followed, [], 'the list stands still');
  for (let t = 48; t < 60; t += 0.5) env.studio.update(t);
  assert.deepEqual(followed, [8, 9], 'then it goes with the song again');
});

test('times for single words are not kept, and the studio says so', () => {
  const env = fresh({ texts: [] });
  typeText(env.dom, '[00:10.00]<00:10.00>made-up <00:10.50>words\n[00:14.00]made-up line');
  env.studio.setStep('sync');
  assert.match(lastToast(env.dom), /낱말마다/);
  assert.deepEqual(times(env.studio), [10, 14]);
  env.studio.setStep('save');
  assert.doesNotMatch(env.studio.summary.textContent, /낱말마다/, 'nothing published is lost by saving');

  const pub = published('[00:10.00]<00:10.00>made-up <00:10.50>words\n[00:14.00]made-up line\n');
  const online = fresh({ texts: [], pub });
  online.studio.setStep('save');
  assert.match(online.studio.summary.textContent, /낱말마다/);
});

test('Space presses a button reached with Tab, and taps when a click has left the focus there', () => {
  const env = fresh({ texts: rowsOfText(4), timed: 1 });
  env.player.t = 20;
  const other = env.dom.byId('tapSpeed');
  const press = (target, key = ' ') => ({ ...bodyKey(key), target });
  assert.equal(env.studio.handleKey(press(other), true), false, 'the button gets it');
  assert.equal(timedCount(env.studio.lines), 1);
  assert.equal(env.studio.handleKey(press(other), false), true);
  assert.equal(timedCount(env.studio.lines), 2);
  // The tap button is the tap button however it was reached, and Backspace is undo everywhere.
  env.player.t = 25;
  env.clock.advance(1000);
  assert.equal(env.studio.handleKey(press(env.dom.byId('tapBtn')), true), true);
  assert.equal(timedCount(env.studio.lines), 3);
  assert.equal(env.studio.handleKey(press(other, 'Backspace'), true), true);
  assert.equal(timedCount(env.studio.lines), 2);
});

test('a step that takes the focused button away hands the focus on', () => {
  const env = fresh({ texts: rowsOfText(2) });
  const focused = [];
  const place = (node, shown = true) => {
    node.getClientRects = () => (shown ? [{}] : []);
    node.focus = () => {
      focused.push(node);
      document.activeElement = node;
    };
    return node;
  };
  const gone = place(new FakeEl('button'), false);
  place(env.studio.tapBtn);
  place(env.studio.summary);
  env.dom.tabs.forEach((tab) => place(tab));

  document.activeElement = gone; // "다음: 저장", hidden with its step
  env.studio.showStep('save');
  assert.equal(focused.pop(), env.studio.summary, 'not a button: one more Space would press it');
  document.activeElement = gone;
  env.studio.showStep('sync');
  assert.equal(focused.pop(), env.studio.tapBtn);
  document.activeElement = gone;
  env.studio.showStep('write');
  assert.equal(focused.pop(), env.dom.tabs[0], 'not the text box: a phone would raise its keyboard');

  document.activeElement = env.dom.tabs[1]; // still on screen: left alone
  env.studio.showStep('sync');
  assert.equal(focused.length, 0);
});
