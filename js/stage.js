/**
 * The singing view: lyric lines that scroll with the song, the active line filling
 * syllable by syllable, and three dots that wait through intros and interludes.
 */
import { buildTimeline, findActive, filledUnits, sungCount } from './lrc.js';
import { prefersReducedMotion } from './ui.js';

/** Where the active line rests in the panel: 0 = top edge, 1 = bottom edge. */
const ANCHOR = 0.36;
/** Between these the panel shows its text in full; above and below it fades (the mask on .lyrics in css/base.css). */
const CLEAR_FROM = (height) => Math.max(height * 0.13, 34);
const CLEAR_TO = (height) => height * 0.76;
/** After the user scrolls by hand, leave the view alone for this long (ms). */
const FOLLOW_PAUSE = 3500;
const SCROLL_MS = 620;

export class Stage {
  /**
   * @param {{scroller:HTMLElement, list:HTMLElement, onSeek?:(seconds:number)=>void}} parts
   */
  constructor({ scroller, list, onSeek }) {
    this.scroller = scroller;
    this.list = list;
    this.onSeek = onSeek;
    this.items = [];
    this.nodes = [];
    this.active = -2; // -1 means "before the first line"; -2 means "not drawn yet"
    this.filled = 0;
    this.waitCount = '';
    this.lastTime = 0;
    this.followPausedUntil = 0;
    this.followDue = false; // the view was left where the user put it and still has to come back
    this.touching = false; // a finger is on the panel: the view stays put however long it rests
    this.tween = 0;
    this.goal = 0; // where the last follow() was heading
    this.tall = false; // the active line does not fit between the fades: the view goes down it with the voice

    const pauseFollow = () => {
      this.followPausedUntil = performance.now() + FOLLOW_PAUSE;
      this.followDue = true;
      cancelAnimationFrame(this.tween);
    };
    // A finger that rests on the panel sends no more events, so the hold lasts until it lifts.
    const touch = (event) => {
      this.touching = Boolean(event && event.touches && event.touches.length);
      pauseFollow();
    };
    scroller.addEventListener('wheel', pauseFollow, { passive: true });
    scroller.addEventListener('touchstart', touch, { passive: true });
    scroller.addEventListener('touchmove', pauseFollow, { passive: true });
    scroller.addEventListener('touchend', touch, { passive: true });
    scroller.addEventListener('touchcancel', touch, { passive: true });
    scroller.addEventListener('keydown', (event) => {
      // Not Space: on the stage it plays and pauses the song and scrolls nothing.
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) pauseFollow();
    });

    list.addEventListener('click', (event) => {
      const row = event.target.closest('li[data-index]');
      if (!row || !this.onSeek) return;
      const item = this.items[Number(row.dataset.index)];
      if (!item || item.type !== 'line') return;
      this.followPausedUntil = 0;
      this.touching = false;
      this.onSeek(item.t);
    });

    if (typeof ResizeObserver === 'function') {
      // The list too: a new lyric size, a theme or a late font changes the row heights
      // without changing the panel, and the active line would drift off its resting place.
      const observer = new ResizeObserver(() => this.measure());
      observer.observe(scroller);
      observer.observe(list);
    } else {
      addEventListener('resize', () => this.measure());
    }
    this.measure();
  }

  /** The panel height drives the top and bottom padding, so any line can reach the anchor. */
  measure() {
    const height = this.scroller.clientHeight;
    if (!height) return;
    this.scroller.style.setProperty('--panel-h', `${height}px`);
    this.follow(true);
  }

  get hasLyrics() {
    return this.items.some((item) => item.type === 'line');
  }

  clear() {
    this.items = [];
    this.nodes = [];
    this.active = -2;
    this.filled = 0;
    this.waitCount = '';
    this.followDue = false;
    this.list.replaceChildren();
    cancelAnimationFrame(this.tween);
    this.scroller.scrollTop = 0;
    this.scroller.classList.add('is-before-start'); // nothing is being sung while lyrics load
  }

  /**
   * @param {Array} lines synced lines ({t, end, text, words})
   * @param {number} duration song length in seconds (0 if unknown)
   */
  setLyrics(lines, duration) {
    this.items = buildTimeline(lines, duration);
    this.render();
    this.active = -2;
    this.filled = 0;
    this.waitCount = '';
    this.followPausedUntil = 0;
    this.followDue = false;
    this.update(this.lastTime, true);
  }

  render() {
    const fragment = document.createDocumentFragment();
    this.nodes = this.items.map((item, index) => {
      const li = document.createElement('li');
      li.dataset.index = String(index);

      if (item.type === 'wait') {
        li.className = 'line line--wait';
        li.setAttribute('aria-hidden', 'true');
        for (let i = 0; i < 3; i++) {
          const dot = document.createElement('span');
          dot.className = 'dot';
          li.appendChild(dot);
        }
        fragment.appendChild(li);
        return { li, spans: null };
      }

      li.className = 'line';
      // Screen readers get the line as one piece of text; the per-syllable spans are for the eye.
      const spoken = document.createElement('span');
      spoken.className = 'visually-hidden';
      spoken.textContent = item.text;
      li.appendChild(spoken);
      const shown = document.createElement('span');
      shown.className = 'line__text';
      shown.setAttribute('aria-hidden', 'true');
      li.appendChild(shown);

      const spans = new Array(item.chars.length).fill(null);
      let wordEl = null;
      let wordIndex = -1;
      item.chars.forEach((char, i) => {
        if (char.space) {
          shown.appendChild(document.createTextNode(' '));
          wordEl = null;
          return;
        }
        if (!wordEl || char.word !== wordIndex) {
          wordEl = document.createElement('span');
          wordEl.className = 'w';
          shown.appendChild(wordEl);
          wordIndex = char.word;
        }
        const span = document.createElement('span');
        span.className = 'ch';
        span.textContent = char.g;
        wordEl.appendChild(span);
        spans[i] = span;
      });
      fragment.appendChild(li);
      return { li, spans };
    });
    this.list.replaceChildren(fragment);
  }

  /** Call every frame with the lyric time (player time plus the sync shift). */
  update(time, force = false) {
    this.lastTime = time;
    if (!this.nodes.length) return;
    const index = findActive(this.items, time);
    if (index !== this.active || force) this.setActive(index, force);
    else if (this.followDue && !this.touching && performance.now() >= this.followPausedUntil) this.follow();
    if (index < 0) return;

    const item = this.items[index];
    const node = this.nodes[index];
    if (item.type === 'line') {
      const count = sungCount(item, filledUnits(item, time));
      if (count !== this.filled) {
        this.paintFill(node.spans, this.filled, count);
        this.filled = count;
        if (this.tall && Math.abs(this.restingPlace() - this.goal) > 2) this.follow();
      }
    } else {
      // Count down the last three seconds before the singing starts again.
      const left = item.end - time;
      const count = left > 3 ? 'idle' : String(Math.max(1, Math.ceil(left)));
      if (count !== this.waitCount) {
        this.waitCount = count;
        node.li.dataset.count = count;
      }
    }
  }

  /** Mark graphemes [0, to) as sung, given that [0, from) are marked now. */
  paintFill(spans, from, to) {
    if (to > from) {
      for (let i = from; i < to; i++) if (spans[i]) spans[i].classList.add('is-sung');
    } else {
      for (let i = to; i < from; i++) if (spans[i]) spans[i].classList.remove('is-sung');
    }
  }

  setActive(index, immediate) {
    const previous = this.nodes[this.active];
    if (previous) {
      previous.li.classList.remove('is-active');
      if (previous.spans) this.paintFill(previous.spans, previous.spans.length, 0); // clear the whole line
      else delete previous.li.dataset.count;
    }
    this.filled = 0;
    this.waitCount = '';
    this.active = index;
    this.nodes.forEach((node, i) => {
      node.li.classList.toggle('is-past', i < index);
      node.li.classList.toggle('is-next', i === index + 1);
    });
    if (index >= 0) this.nodes[index].li.classList.add('is-active');
    // The intro's waiting dots are still "before the start": the singing has not begun.
    this.scroller.classList.toggle('is-before-start', index < 0 || (index === 0 && this.items[0].type === 'wait'));
    this.follow(immediate);
  }

  /** Bring the active line to its resting place, unless the user is browsing. */
  follow(immediate = false) {
    if (!this.nodes.length) return;
    if (!immediate && (this.touching || performance.now() < this.followPausedUntil)) {
      this.followDue = true; // update() brings the view back once the pause is over
      return;
    }
    this.followDue = false;
    this.goal = this.restingPlace();
    this.scrollTo(this.goal, immediate);
  }

  /** The scroll position that shows the active line best. */
  restingPlace() {
    const node = this.nodes[this.active];
    this.tall = false;
    if (!node) return 0;
    const { offsetTop: top, offsetHeight: height } = node.li;
    const panel = this.scroller.clientHeight;
    const from = CLEAR_FROM(panel);
    const to = CLEAR_TO(panel);
    // Centred on the anchor. A line of several rows in a short panel hangs lower, so that its first
    // row is not in the fade; the line's own padding makes up for the part of the fade left here.
    const place = Math.min(top + height / 2 - panel * ANCHOR, top - from * 0.7);
    this.tall = Boolean(node.spans) && top + height - place > to + from * 0.3;
    if (!this.tall) return place;
    // Too tall for the panel: the row being sung has to be in the clear.
    const at = node.spans.slice(this.filled ? this.filled - 1 : 0).find(Boolean);
    if (!at) return place;
    const line = node.li.getBoundingClientRect();
    const scale = line.height / height || 1; // the line is still growing to its full size
    const rowEnd = top + (at.getBoundingClientRect().bottom - line.top) / scale;
    return Math.max(place, rowEnd - to);
  }

  scrollTo(target, immediate) {
    cancelAnimationFrame(this.tween);
    const box = this.scroller;
    const to = Math.max(0, Math.min(box.scrollHeight - box.clientHeight, target));
    const from = box.scrollTop;
    if (immediate || prefersReducedMotion() || Math.abs(to - from) < 2) {
      box.scrollTop = to;
      return;
    }
    const startedAt = performance.now();
    const step = (now) => {
      const p = Math.min(1, (now - startedAt) / SCROLL_MS);
      const eased = 1 - Math.pow(1 - p, 3);
      box.scrollTop = from + (to - from) * eased;
      if (p < 1) this.tween = requestAnimationFrame(step);
    };
    this.tween = requestAnimationFrame(step);
  }
}
