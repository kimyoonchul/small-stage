// node --test "tests/*.test.mjs"
// js/stage.js against a very small DOM stand-in: just the calls the stage makes.
import test from 'node:test';
import assert from 'node:assert/strict';

class ClassList {
  constructor() {
    this.set = new Set();
  }
  add(c) {
    this.set.add(c);
  }
  remove(c) {
    this.set.delete(c);
  }
  toggle(c, on) {
    const want = on === undefined ? !this.set.has(c) : Boolean(on);
    if (want) this.set.add(c);
    else this.set.delete(c);
    return want;
  }
  contains(c) {
    return this.set.has(c);
  }
}

class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = []; // elements and text nodes, in order
    this.parent = null;
    this.classList = new ClassList();
    this.dataset = {};
    this.attrs = {};
    this.listeners = {};
    this.text = '';
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this.offsetTop = 0;
    this.offsetHeight = 0;
    this.style = { props: {}, setProperty: (k, v) => (this.style.props[k] = v) };
  }
  set className(v) {
    this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean));
  }
  get className() {
    return [...this.classList.set].join(' ');
  }
  set textContent(v) {
    this.children = [];
    this.text = String(v);
  }
  get textContent() {
    return this.text + this.children.map((c) => c.textContent).join('');
  }
  appendChild(child) {
    if (child.isFragment) {
      for (const c of child.children.splice(0)) this.appendChild(c);
      return child;
    }
    child.parent = this;
    this.children.push(child);
    return child;
  }
  replaceChildren(...nodes) {
    this.children = [];
    for (const n of nodes) this.appendChild(n);
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  dispatch(type, event = {}) {
    for (const fn of this.listeners[type] || []) fn({ target: this, ...event });
  }
  closest() {
    // the stage only asks for 'li[data-index]'
    let node = this;
    while (node && !(node.tagName === 'LI' && 'index' in node.dataset)) node = node.parent;
    return node || null;
  }
  /** Element children only, like the DOM's `children`. */
  get elements() {
    return this.children.filter((c) => !c.isText);
  }
}

let now = 0;
const frames = new Map();
let frameId = 0;
const observers = [];

globalThis.document = {
  createElement: (tag) => new El(tag),
  createTextNode: (text) => ({ isText: true, textContent: text, parent: null }),
  createDocumentFragment: () => Object.assign(new El('#fragment'), { isFragment: true }),
};
Object.defineProperty(globalThis, 'performance', { value: { now: () => now }, configurable: true, writable: true });
globalThis.requestAnimationFrame = (fn) => {
  frameId += 1;
  frames.set(frameId, fn);
  return frameId;
};
globalThis.cancelAnimationFrame = (id) => frames.delete(id);
globalThis.matchMedia = () => ({ matches: false });
globalThis.ResizeObserver = class {
  constructor(callback) {
    this.callback = callback;
    this.targets = [];
    observers.push(this);
  }
  observe(target) {
    this.targets.push(target);
  }
};

/** Move the clock and run the animation frames that were waiting. */
function advance(ms) {
  now += ms;
  const due = [...frames.values()];
  frames.clear();
  for (const fn of due) fn(now);
}

const { Stage } = await import('../js/stage.js');

// Placeholder lines written for these tests (not from any song).
const A = '하나 둘 셋 넷';
const B = '다섯 여섯, 일곱!';
const C = '여덟 아홉 열';

const PANEL = 300;
const ROW = 50;
const INTRO = 120;

function makeStage(lines, duration) {
  const scroller = new El('div');
  const list = new El('ol');
  scroller.appendChild(list);
  scroller.clientHeight = PANEL;
  const seeks = [];
  const stage = new Stage({ scroller, list, onSeek: (t) => seeks.push(t) });
  if (lines) {
    stage.setLyrics(lines, duration);
    layout(stage);
    stage.update(0, true);
  }
  return { stage, scroller, list, seeks };
}

/** Rows one under another, with room below so every row can reach the anchor. */
function layout(stage, rowHeight = ROW) {
  let y = INTRO;
  for (const node of stage.nodes) {
    node.li.offsetTop = y;
    node.li.offsetHeight = rowHeight;
    y += rowHeight;
  }
  stage.scroller.scrollHeight = y + PANEL;
}

/** Where follow() puts the view for the active row (ANCHOR is 0.36 in js/stage.js). */
const restingPlace = (stage) => {
  const li = stage.nodes[stage.active].li;
  return li.offsetTop + li.offsetHeight / 2 - PANEL * 0.36;
};

/** Play from `from` to `to` (lyric seconds) at 50 frames a second, as the app's frame loop does. */
function play(stage, from, to) {
  for (let t = from; t < to; t += 0.02) {
    advance(20);
    stage.update(t);
  }
}

// Twelve lines four seconds apart from 12 s, a long break, then four more.
const SONG = [];
for (let i = 0; i < 12; i++) SONG.push({ t: 12 + i * 4, end: null, text: [A, B, C][i % 3], words: null });
for (let i = 0; i < 4; i++) SONG.push({ t: 90 + i * 4, end: null, text: [C, A, B][i % 3], words: null });
const SONG_LENGTH = 120;

test('each lyric line carries its whole text once for screen readers', () => {
  const { stage, list } = makeStage(SONG, SONG_LENGTH);
  assert.equal(list.children.length, stage.items.length);
  let lines = 0;
  stage.items.forEach((item, i) => {
    const li = list.children[i];
    assert.equal(li.dataset.index, String(i));
    if (item.type === 'wait') {
      assert.equal(li.attrs['aria-hidden'], 'true');
      assert.deepEqual(li.elements.map((c) => c.className), ['dot', 'dot', 'dot']);
      return;
    }
    lines += 1;
    assert.ok(li.classList.contains('line') && !li.classList.contains('line--wait'));
    assert.equal(li.children.length, 2, 'the hidden copy and the visible text, nothing else');
    const [spoken, shown] = li.children;
    assert.equal(spoken.className, 'visually-hidden');
    assert.equal(spoken.textContent, item.text);
    assert.equal(spoken.children.length, 0, 'the copy is plain text');
    assert.equal(spoken.attrs['aria-hidden'], undefined);
    assert.equal(shown.className, 'line__text');
    assert.equal(shown.attrs['aria-hidden'], 'true');
    assert.equal(shown.textContent, item.text);

    // Theme CSS relies on .w:last-child and .w > .ch.
    for (const child of shown.children) assert.ok(child.isText ? child.textContent === ' ' : child.className === 'w');
    assert.equal(shown.elements.length, item.text.split(' ').length);
    const glyphs = shown.elements.flatMap((word) => {
      assert.ok(word.children.length > 0);
      for (const ch of word.children) assert.equal(ch.className, 'ch');
      return word.children;
    });
    // The fill paints exactly these spans, in order, and never the hidden copy.
    const painted = stage.nodes[i].spans.filter(Boolean);
    assert.equal(painted.length, glyphs.length);
    painted.forEach((span, k) => assert.equal(span, glyphs[k]));
    assert.equal(painted.map((s) => s.textContent).join(''), item.text.replaceAll(' ', ''));
  });
  assert.equal(lines, SONG.length);
});

test('the fill marks the visible syllables of the active line only', () => {
  const { stage } = makeStage(SONG, SONG_LENGTH);
  stage.update(14);
  const index = stage.active;
  const sung = stage.nodes[index].spans.filter((s) => s && s.classList.contains('is-sung'));
  const all = stage.nodes[index].spans.filter(Boolean);
  assert.ok(sung.length > 0 && sung.length < all.length, `${sung.length} of ${all.length}`);
  assert.ok(!stage.nodes[index].li.children[0].classList.contains('is-sung'));
  stage.update(17);
  assert.equal(stage.nodes[index].spans.filter((s) => s && s.classList.contains('is-sung')).length, 0);
});

test('a click on a line seeks to its start', () => {
  const { stage, list, seeks } = makeStage(SONG, SONG_LENGTH);
  const third = stage.items.findIndex((item) => item.type === 'line' && item.t === 20);
  const glyph = stage.nodes[third].spans.find(Boolean);
  list.dispatch('click', { target: glyph });
  assert.deepEqual(seeks, [20]);
});

test('is-before-start stays on through the intro wait and comes off with the first line', () => {
  const { stage, scroller } = makeStage(SONG, SONG_LENGTH);
  const before = () => scroller.classList.contains('is-before-start');
  assert.equal(stage.items[0].type, 'wait');
  assert.equal(before(), true, 'at 0 s, on the intro dots');
  stage.update(11.9);
  assert.equal(before(), true, 'still counting in');
  stage.update(12);
  assert.equal(before(), false, 'the first line is being sung');
  stage.update(70);
  assert.equal(stage.items[stage.active].type, 'wait');
  assert.equal(before(), false, 'an interlude is not the start');
  stage.update(3);
  assert.equal(before(), true, 'seeking back into the intro');
});

test('is-before-start without an intro wait, and while nothing is drawn', () => {
  const { stage, scroller } = makeStage([{ t: 2, text: A }, { t: 6, text: B }], 30);
  const before = () => scroller.classList.contains('is-before-start');
  assert.equal(stage.items[0].type, 'line');
  assert.equal(before(), true);
  stage.update(2);
  assert.equal(before(), false);
  stage.clear();
  assert.equal(before(), true, 'cleared: lyrics are loading');
});

test('after a hand scroll the view comes back once the pause is over', () => {
  for (const gesture of ['wheel', 'touchmove']) {
    const { stage, scroller } = makeStage(SONG, SONG_LENGTH);
    play(stage, 58, 62); // into the long break: the dots are the active row until 90 s
    assert.equal(stage.items[stage.active].type, 'wait');
    const rest = restingPlace(stage);
    assert.ok(Math.abs(scroller.scrollTop - rest) < 1, 'the view rests on the dots');

    scroller.dispatch(gesture);
    scroller.scrollTop = rest + 400; // the visitor peeks ahead
    play(stage, 62, 65.4);
    assert.equal(scroller.scrollTop, rest + 400, `${gesture}: left alone for 3.5 s`);

    play(stage, 65.4, 67);
    assert.ok(Math.abs(scroller.scrollTop - rest) < 1, `${gesture}: back at ${scroller.scrollTop}, wanted ${rest}`);
    assert.equal(stage.items[stage.active].type, 'wait', 'it came back during the same break');
    assert.equal(stage.followDue, false);

    // Once back, the view is not pulled again until something changes.
    scroller.scrollTop = rest + 7;
    play(stage, 67, 68);
    assert.equal(scroller.scrollTop, rest + 7);
  }
});

test('a finger resting on the panel holds the view until it lifts', () => {
  const { stage, scroller } = makeStage(SONG, SONG_LENGTH);
  play(stage, 14, 15);
  scroller.dispatch('touchstart', { touches: [{}] });
  scroller.dispatch('touchmove', { touches: [{}] });
  scroller.scrollTop = 0; // dragged to the top, and the finger stays down without moving
  play(stage, 15, 24); // well past the 3.5 s pause, with new lines starting meanwhile
  assert.equal(scroller.scrollTop, 0, 'not pulled from under the finger');

  scroller.dispatch('touchend', { touches: [] });
  play(stage, 24, 27);
  assert.equal(scroller.scrollTop, 0, 'the usual pause counts from the lift');
  play(stage, 27, 29);
  assert.ok(Math.abs(scroller.scrollTop - restingPlace(stage)) < 1, `back at ${scroller.scrollTop}`);

  // One of two fingers lifting is not the end of the touch.
  scroller.dispatch('touchstart', { touches: [{}, {}] });
  scroller.dispatch('touchend', { touches: [{}] });
  scroller.scrollTop = 0;
  play(stage, 29, 38);
  assert.equal(scroller.scrollTop, 0);
  scroller.dispatch('touchcancel', { touches: [] });
  play(stage, 38, 43);
  assert.ok(Math.abs(scroller.scrollTop - restingPlace(stage)) < 1);
});

test('the view also comes back after the last line, and when a line began during the pause', () => {
  const { stage, scroller } = makeStage(SONG, SONG_LENGTH);
  play(stage, 14, 15);
  scroller.dispatch('keydown', { key: 'PageDown' });
  scroller.scrollTop = 0;
  play(stage, 15, 16.5); // the next line starts at 16 s, inside the pause
  assert.equal(scroller.scrollTop, 0, 'a new line does not end the pause early');
  play(stage, 16.5, 20);
  assert.ok(Math.abs(scroller.scrollTop - restingPlace(stage)) < 1);

  play(stage, 104, 106); // the last line starts at 102 s and nothing follows it
  const last = stage.active;
  assert.equal(last, stage.items.length - 1);
  scroller.dispatch('wheel');
  scroller.scrollTop = 40;
  play(stage, 106, 112);
  assert.equal(stage.active, last);
  assert.ok(Math.abs(scroller.scrollTop - restingPlace(stage)) < 1, `back at ${scroller.scrollTop}`);
});

test('a pause that is still due does not survive new lyrics or clear()', () => {
  const { stage, scroller } = makeStage(SONG, SONG_LENGTH);
  play(stage, 14, 15);
  scroller.dispatch('wheel');
  assert.equal(stage.followDue, true);
  stage.clear();
  assert.equal(stage.followDue, false);
  scroller.dispatch('wheel');
  stage.setLyrics(SONG, SONG_LENGTH);
  assert.equal(stage.followDue, false);
});

test('the active line is put back when the rows change height', () => {
  const { stage, scroller, list } = makeStage(SONG, SONG_LENGTH);
  const observer = observers[observers.length - 1];
  assert.deepEqual(observer.targets, [scroller, list], 'the list is observed as well as the panel');

  play(stage, 40, 41);
  const before = restingPlace(stage);
  assert.ok(Math.abs(scroller.scrollTop - before) < 1);
  layout(stage, ROW * 1.18); // "크게": every row above the active one grows
  observer.callback([]);
  const after = restingPlace(stage);
  assert.ok(after > before + 20);
  assert.ok(Math.abs(scroller.scrollTop - after) < 1, `at ${scroller.scrollTop}, wanted ${after}`);
  assert.equal(scroller.style.props['--panel-h'], `${PANEL}px`);
});

test('the keys that scroll the panel hold the view, and Space does not: it plays and pauses', () => {
  const { stage, scroller } = makeStage(SONG, SONG_LENGTH);
  play(stage, 14, 15);
  scroller.dispatch('keydown', { key: ' ', code: 'Space' });
  assert.equal(stage.followDue, false);
  for (const key of ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End']) {
    stage.followDue = false;
    scroller.dispatch('keydown', { key });
    assert.equal(stage.followDue, true, key);
  }
});

test('in a short panel a line of several rows keeps its first row out of the fade', () => {
  const { stage, scroller } = makeStage(SONG, SONG_LENGTH);
  play(stage, 14, 15);
  const li = stage.nodes[stage.active].li;
  scroller.clientHeight = 200; // fades out above 34 px and below 152 px
  li.offsetHeight = 60; // one row: still centred on the anchor
  stage.follow(true);
  assert.ok(Math.abs(scroller.scrollTop - (li.offsetTop + 30 - 72)) < 1);

  li.offsetHeight = 110; // centred, its top would be at 17 px
  stage.follow(true);
  const top = li.offsetTop - scroller.scrollTop;
  assert.ok(top > 20 && top < 34, `its box begins at ${top}, its text one padding lower`);
  assert.equal(stage.tall, false);
});

test('a line taller than the panel is followed row by row while it is sung', () => {
  const { stage, scroller } = makeStage(SONG, SONG_LENGTH);
  play(stage, 14, 14.2);
  const node = stage.nodes[stage.active];
  scroller.clientHeight = 200;
  // Two syllables on each row, 40 px a row, drawn at 0.95 of the full size for the moment.
  const spans = node.spans.filter(Boolean);
  const rows = Math.ceil(spans.length / 2);
  node.li.offsetHeight = rows * 40 + 20;
  const scale = 0.95;
  node.li.getBoundingClientRect = () => ({ top: 500, height: node.li.offsetHeight * scale });
  spans.forEach((span, i) => {
    span.getBoundingClientRect = () => ({ bottom: 500 + (10 + (Math.floor(i / 2) + 1) * 40) * scale });
  });
  assert.ok(rows >= 3, 'the placeholder line is long enough for this test');
  /** Where row `i` ends in the panel, once the view has come to rest. */
  const rowEnd = (i) => node.li.offsetTop + 10 + (i + 1) * 40 - stage.goal;

  if (rows === 3) node.li.offsetHeight = 190; // still more than fits
  stage.follow(true);
  assert.equal(stage.tall, true);
  assert.ok(node.li.offsetTop - stage.goal > 20, 'it begins with its first row in the clear');

  stage.filled = node.spans.lastIndexOf(spans[spans.length - 1]) + 1; // the last syllable is being sung
  stage.follow(true);
  assert.ok(rowEnd(rows - 1) <= 152.5, `the last row ends at ${rowEnd(rows - 1)}`);
  assert.ok(Math.abs(scroller.scrollTop - stage.goal) < 1);
});
