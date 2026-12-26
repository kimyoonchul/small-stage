/**
 * Sync studio: paste lyrics, press along with the song to time each line, save an .lrc file.
 * A press starts a line. Held for as long as the singing lasts it also says where the line ends;
 * after a mere tap the stage has to guess that.
 *
 * The model is a list of lines ({text, t, end}) and a cursor: the line the next tap will
 * time. Only taps, undo and picking a row move the cursor, so playback can run over
 * already-timed lines without changing anything.
 *
 * Line times are lyric time: the player's clock plus the song's offset, which is what the
 * stage draws against and what an .lrc file holds.
 */
import { parseLrc, serializeLrc, splitPlainLyrics, readable, formatClock, layoutLine, hashText, withoutWords } from './lrc.js';
import { PS } from './player.js';
import { loadDraft, saveDraft, clearDraft, lyricsPath } from './songs.js';
import { store } from './store.js';
import { $, $$, el, toast, clamp, isTypingTarget, focusFirstShown, focusIsGone } from './ui.js';

const RUN_UP = 3; // seconds of music before a line you are about to re-time
const NUDGE = 0.1;
const HOLD_MIN = 0.4; // seconds: a press shorter than this was a tap
const HOLD_PACE = 0.08; // seconds per syllable: nobody sings faster, so this too was a slow tap
const UNDO_MAX = 100;
const TEXT_SAVE_DELAY = 400; // ms after the last keystroke
const CONFIRM_MIN = 500; // ms: a second press sooner than this is a double click, not an answer
const CONFIRM_MAX = 4000;
const BROWSING = 3500; // ms the list is left alone after the visitor has moved it
const LOADING_AFTER = 300; // ms before "loading" is worth a line; a quicker answer shows at once
const DOWNLOAD_KEEP = 60000; // ms: a phone may sit on its download prompt for a while
const TIME_TAG = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/; // the same shape js/lrc.js reads
const WORD_TAG = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/;
const round2 = (v) => Math.round(v * 100) / 100;
const tidyText = (text) => splitPlainLyrics(text).join(' '); // the way step 1 will read a line back

const textKey = (id) => `draftText:${id}`; // step 1 text that has not been turned into lines yet
const baseKey = (id) => `draftBase:${id}`; // fingerprint of the published lyrics a draft began from

/** 63.42 -> "1:03.4" */
export function stamp(seconds) {
  const r = Math.max(0, Math.round(seconds * 10) / 10);
  const m = Math.floor(r / 60);
  return `${m}:${(r - m * 60).toFixed(1).padStart(4, '0')}`;
}

/**
 * Keep the times of lines whose text survived an edit of the lyrics.
 *
 * What both begin with is paired first, and what both end with if nothing else is left of the new
 * text: one stretch was taken out. (Where a line was written once more, the end would take the copy
 * for the original above it.) The rest is aligned so that as many lines as possible are the same
 * and then, as far as that leaves a choice, as many as possible take each other's place. A line
 * added or removed in the middle does not shift every time after it, and a corrected line is not
 * taken for the neighbour that has read the same all along.
 *
 * Lines between two matches keep their times by position only when as many were replaced as there
 * were (a typo fix); otherwise there is no telling which is which and they have to be timed again.
 */
export function reconcile(oldLines, newTexts) {
  const same = (i, j) => oldLines[i].text === newTexts[j];
  let n = oldLines.length;
  let m = newTexts.length;
  let head = 0;
  while (head < n && head < m && same(head, head)) head += 1;
  let tail = 0;
  while (head + tail < n && head + tail < m && same(n - 1 - tail, m - 1 - tail)) tail += 1;
  if (head + tail === m) {
    n -= tail;
    m -= tail;
  }
  // best[i][j]: what the best pairing of oldLines[i..n] with newTexts[j..m] is worth. A pair of
  // the same line counts for more than all the replaced ones together.
  const SAME = Math.min(n, m) + 1;
  const worth = (i, j) => (same(i, j) ? SAME : 1);
  const best = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= head; i--) {
    for (let j = m - 1; j >= head; j--) {
      best[i][j] = Math.max(best[i + 1][j + 1] + worth(i, j), best[i + 1][j], best[i][j + 1]);
    }
  }

  const out = newTexts.map((text) => ({ text, t: null, end: null }));
  const keep = (i, j) => {
    out[j].t = oldLines[i].t;
    out[j].end = oldLines[i].end;
  };
  for (let k = 0; k < head; k++) keep(k, k);
  for (let k = n; k < oldLines.length; k++) keep(k, k - n + m);
  let i = head;
  let j = head;
  let runOld = head; // where the unmatched stretch before the next match begins
  let runNew = head;
  const closeRun = (endOld, endNew) => {
    if (endOld - runOld === endNew - runNew) for (let k = 0; k < endOld - runOld; k++) keep(runOld + k, runNew + k);
  };
  while (i < n && j < m) {
    if (best[i][j] === best[i + 1][j + 1] + worth(i, j)) {
      if (same(i, j)) {
        closeRun(i, j);
        keep(i, j);
        runOld = i + 1;
        runNew = j + 1;
      }
      i += 1;
      j += 1;
    } else if (best[i + 1][j] >= best[i][j + 1]) i += 1;
    else j += 1;
  }
  closeRun(n, m);
  return out;
}

function leadingTime(row) {
  const m = TIME_TAG.exec(row);
  if (!m) return null;
  const ms = m[3] ? Number((m[3] + '00').slice(0, 3)) : 0;
  return Number(m[1]) * 60 + Number(m[2]) + ms / 1000;
}

/**
 * The step 1 text as a line list.
 *   every line time-tagged   an .lrc file: read as one (several stamps per line, [offset:], end markers)
 *   no time tags             plain lyrics: times come from the lines they replace
 *   a mix                    the tagged lines are read as the .lrc file they are, and each plain line
 *                            stays below the tagged line it was written under
 * @param {string} raw
 * @param {Array<{text:string,t:number|null,end:number|null}>} oldLines
 */
export function linesFromText(raw, oldLines) {
  const file = parseLrc(raw);
  const early = (Number(file.meta.offset) || 0) / 1000;
  const timed = studioLines(file).map((l) => ({ text: l.text, t: round2(l.t), end: l.end != null ? round2(l.end) : null }));

  const out = timed.map((line) => ({ ...line, tagged: true }));
  let above = null; // the tagged line over the row being read
  for (const row of readable(raw).split(/\r\n|\r|\n/)) {
    const text = tidyText(row);
    if (!text) continue; // empty, a metadata tag, or an end marker
    const stamped = leadingTime(row.trim());
    if (stamped != null) {
      const t = round2(Math.max(0, stamped - early));
      const same = out.filter((l) => l.tagged && l.t === t);
      above = same.find((l) => l.text === text) || same[0] || above;
      continue;
    }
    let at = above ? out.indexOf(above) + 1 : 0;
    while (at < out.length && !out[at].tagged) at += 1; // below the plain lines that are there already
    out.splice(at, 0, { text, t: null, end: null, tagged: false });
  }
  if (out.length === timed.length) return timed;

  const kept = reconcile(
    oldLines,
    out.map((l) => l.text),
  );
  // The list is in singing order, so a time remembered from before the edit has to fit between
  // its neighbours, or be the same as theirs (two voices). A tag that was just typed wins over it.
  let last = -Infinity;
  out.forEach((line, i) => {
    if (!line.tagged && kept[i].t != null) {
      const next = out.slice(i + 1).find((l) => l.tagged);
      if (kept[i].t >= last && (!next || kept[i].t <= next.t)) {
        line.t = kept[i].t;
        line.end = kept[i].end;
      }
    }
    if (line.t != null) last = line.t;
  });
  return out.map(({ text, t, end }) => ({ text, t, end }));
}

/**
 * How many lines an edit of the lyrics has left without the time they had. A line deleted or
 * reworded is no loss. But when most of the times are gone it was a slip over the text, or other
 * lyrics altogether, and every time that is gone counts.
 */
export function timesLost(before, after) {
  const gone = before.filter((l) => l.t != null);
  const never = before.filter((l) => l.t == null);
  const half = gone.length / 2;
  const sameText = (a, b) => a.text === b.text;
  const sameTime = (a, b) => a.t === b.t;
  // Takes the line each of these was off a list, and returns the ones that were none of it.
  const settle = (list, lines, is) =>
    lines.filter((line) => {
      const at = list.findIndex((was) => is(was, line));
      if (at >= 0) list.splice(at, 1);
      return at < 0;
    });
  let timed = after.filter((l) => l.t != null);
  timed = settle(gone, timed, (a, b) => sameText(a, b) && sameTime(a, b));
  timed = settle(gone, timed, sameTime); // reworded, its time kept
  settle(gone, timed, sameText); // given another time by a tag
  if (gone.length > half) return gone.length;
  const untimed = settle(never, after.filter((l) => l.t == null), sameText);
  return untimed.length - settle(gone, untimed, sameText).length;
}

/** A short fingerprint of a line list, text and times, to notice when the published lyrics change. */
export function fingerprint(lines) {
  const part = (v) => (Number.isFinite(v) ? String(round2(v)) : '');
  const body = lines.map((l) => `${part(l.t)}|${part(l.end)}|${l.text}`).join('\n');
  return hashText(body);
}

const copyLines = (lines) => lines.map((l) => ({ text: l.text, t: l.t, end: l.end }));

/** Lyrics or a stored draft as studio lines, with the text tidied the way step 1 will read it back. */
function studioLines(lyrics) {
  if (!lyrics || lyrics.failed || !Array.isArray(lyrics.lines)) return [];
  return lyrics.lines
    .map((l) => ({
      text: tidyText(l.text),
      t: Number.isFinite(l.t) ? l.t : null,
      end: Number.isFinite(l.end) ? l.end : null,
    }))
    .filter((l) => l.text);
}

export class Studio {
  /**
   * @param {object} options
   * @param {HTMLElement} options.root
   * @param {()=>object|null} options.getPlayer
   * @param {(song:object, from:number)=>void} options.onPreview from is a player position in seconds
   * @param {boolean} [options.inApp] inside a messenger's in-app browser, where downloads tend to go nowhere
   */
  constructor({ root, getPlayer, onPreview, inApp = false }) {
    this.root = root;
    this.getPlayer = getPlayer;
    this.onPreview = onPreview;
    this.inApp = Boolean(inApp);

    this.song = null;
    this.loading = false; // begin() was called and open() has not followed yet
    this.loadingTimer = 0;
    this.published = []; // what every visitor sees, as studio lines
    this.publishedFailed = false;
    this.words = null; // the lines as LRCLIB has them, when the words come from there
    this.hasDraft = false;
    this.unsaved = null; // { id, lines } while the latest draft did not reach real storage
    this.lines = [];
    this.cursor = 0;
    this.inspect = -1; // a row kept open for listening and nudging while the cursor is elsewhere
    this.history = []; // undo stack of { lines, cursor, rewind, retext }
    this.step = 'write';
    this.rows = [];
    this.playingRow = -1;
    this.followed = -1;
    this.arrivedAt = null; // where the player stood when the studio came on screen; null once the music has run here
    this.browsingUntil = 0; // the visitor is looking for a line in the list
    this.publishedWords = false; // the published lyrics have a time for every word, which the studio does not keep
    this.lastKeyTap = -Infinity; // no key tap yet: the first click on the tap button must count
    this.pressHandled = false; // the pointerdown already did what the click after it would do
    this.pressSnap = null; // the undo entry of a line timed by the press still in progress
    this.held = null; // { line, by, least, shown }: the line whose press is still down
    this.warnedStorage = false;
    this.armed = null; // { button, label, at, timer } between the two presses that wipe a draft
    this.textDirty = false;
    this.textTimer = 0;

    this.tabs = $$('[data-step-tab]', root);
    this.panes = $$('[data-step]', root);
    this.textarea = $('#studioText', root);
    this.count = $('#studioCount', root);
    this.list = $('#syncList', root);
    this.nextLabel = $('#tapNext', root);
    this.tapBtn = $('#tapBtn', root);
    this.tapLabel = $('#tapLabel', root);
    this.speedBtn = $('#tapSpeed', root);
    this.summary = $('#saveSummary', root);
    this.pathHint = $('#savePath', root);
    this.fileBtn = $('#saveFile', root);
    this.copyBtn = $('#saveCopy', root);
    this.resetBtn = $('#saveReset', root);

    // Shown above the steps while lyrics load, and when the draft and the published lyrics have drifted apart.
    this.noticeText = el('p', { role: 'status' });
    this.noticeBtn = el('button', { type: 'button', class: 'btn btn--small' }, '게시된 가사로 다시 시작');
    this.notice = el('div', { class: 'studio__note' }, this.noticeText, this.noticeBtn);
    this.notice.hidden = true;
    if (this.panes[0]) this.panes[0].before(this.notice);

    if (this.inApp) {
      // Copying is the way out that works there, so it is the button that stands out.
      this.copyBtn.classList.remove('btn--ghost');
      this.fileBtn.classList.add('btn--ghost');
    }

    this.textarea.disabled = true; // until open(): there is no song for the text to belong to
    this.bind();
  }

  bind() {
    for (const tab of this.tabs) tab.addEventListener('click', () => this.setStep(tab.dataset.stepTab));
    this.textarea.addEventListener('input', () => {
      this.paintCount();
      // Only the raw text is saved while typing: reading it into lines would rewrite the field.
      this.textDirty = true;
      clearTimeout(this.textTimer);
      this.textTimer = setTimeout(() => this.saveText(), TEXT_SAVE_DELAY);
    });
    $('#studioToSync', this.root).addEventListener('click', () => this.setStep('sync'));
    $('#syncToSave', this.root).addEventListener('click', () => this.setStep('save'));

    // Time the tap on press, not on release: a click arrives a finger-lift too late.
    // Only timing is done this early. Starting the music and changing step wait for the
    // click, which a phone counts as the visitor's own action and which lands after the press.
    this.tapBtn.addEventListener('pointerdown', (event) => {
      if (event.button > 0) return;
      this.pressSnap = null;
      this.pressHandled = this.canTime();
      if (!this.pressHandled) return;
      if (!this.timeLine(this.getPlayer())) return;
      this.pressSnap = this.history[this.history.length - 1];
      this.hold(`pointer ${event.pointerId}`);
      // A finger wanders in the course of a line: let go beside the button still counts.
      if (this.tapBtn.setPointerCapture) this.tapBtn.setPointerCapture(event.pointerId);
    });
    this.tapBtn.addEventListener('pointerup', (event) => this.release(`pointer ${event.pointerId}`));
    // Some phones answer a long press with a menu, which would end it.
    this.tapBtn.addEventListener('contextmenu', (event) => event.preventDefault());
    this.tapBtn.addEventListener('pointercancel', () => {
      // The browser took the touch for a scroll, so it was not a tap after all.
      this.held = null;
      const snap = this.pressSnap;
      this.pressHandled = false;
      this.pressSnap = null;
      if (snap && this.history[this.history.length - 1] === snap) {
        this.history.pop();
        this.restore(snap);
        this.afterEdit();
      }
    });
    this.tapBtn.addEventListener('click', () => {
      const handled = this.pressHandled;
      this.pressHandled = false;
      this.pressSnap = null;
      // Already handled by pointerdown, however long the press was held, or by the keyboard shortcut.
      if (handled || performance.now() - this.lastKeyTap < 700) return;
      this.tap();
    });

    $('#tapUndo', this.root).addEventListener('click', () => this.undo());
    $('#tapBreak', this.root).addEventListener('click', () => this.markBreak());
    this.speedBtn.addEventListener('click', () => this.toggleSpeed());

    this.list.addEventListener('click', (event) => {
      const row = event.target.closest('li[data-index]');
      if (!row) return;
      const index = Number(row.dataset.index);
      const tool = event.target.closest('[data-tool]');
      if (!tool) this.pick(index);
      else if (tool.dataset.tool === 'listen') this.listen(index);
      else if (tool.dataset.tool === 'earlier') this.nudge(index, -1);
      else if (tool.dataset.tool === 'later') this.nudge(index, 1);
    });

    // The wheel, a finger, the scroll bar, the keys.
    for (const type of ['wheel', 'touchstart', 'touchmove', 'touchend', 'pointerdown', 'keydown']) {
      this.list.addEventListener(type, () => (this.browsingUntil = performance.now() + BROWSING), { passive: true });
    }
    // A phone that is turned gives the list another height, and the next row would be out of it.
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(() => {
        if (performance.now() < this.browsingUntil) return;
        this.followed = -1;
        this.keepInView();
      }).observe(this.list);
    }

    $('#shiftEarlier', this.root).addEventListener('click', () => this.shiftAll(-NUDGE));
    $('#shiftLater', this.root).addEventListener('click', () => this.shiftAll(NUDGE));
    $('#savePreview', this.root).addEventListener('click', () => this.preview());
    this.fileBtn.addEventListener('click', () => this.saveFile());
    this.copyBtn.addEventListener('click', () => this.copyText());
    this.resetBtn.addEventListener('click', () => this.reset());
    this.noticeBtn.addEventListener('click', () => this.restart());
  }

  /* ---------- opening and steps ---------- */

  /** A song is open and its lyrics have arrived. */
  ready() {
    return Boolean(this.song) && !this.loading;
  }

  /** The route has come to the studio. The song's published lyrics follow with open(). */
  enter(song) {
    const player = this.getPlayer();
    this.arrivedAt = player ? player.time() : 0;
    if (this.ready() && this.song.id === song.id) this.showStep(this.step); // as it was left, at once
    else this.begin(song);
  }

  /**
   * The route switched to the studio for a song whose lyrics are still on their way.
   * Until open() follows, the studio is empty and takes no input: the rows of the song
   * before must not be shown, timed or saved under this one.
   */
  begin(song) {
    this.saveText(); // for the song that is being left
    this.textDirty = false;
    this.disarm();
    this.loading = true;
    this.song = null;
    this.published = [];
    this.publishedFailed = false;
    this.publishedWords = false;
    this.words = null;
    this.held = null;
    this.hasDraft = false;
    this.lines = [];
    this.cursor = 0;
    this.inspect = -1;
    this.history = [];
    this.pressHandled = false;
    this.pressSnap = null;
    this.textarea.value = '';
    this.textarea.disabled = true;
    this.root.setAttribute('aria-busy', 'true');
    this.pathHint.textContent = song ? lyricsPath(song) : '';
    this.showNotice('');
    clearTimeout(this.loadingTimer);
    this.loadingTimer = setTimeout(() => this.showNotice('가사를 불러오는 중이에요. 잠시만 기다려 주세요.'), LOADING_AFTER);
    this.renderRows();
    this.paintCount();
    this.showStep('write');
  }

  /**
   * @param {object} song
   * @param {{lines:Array, failed?:boolean}|null} published lyrics every visitor already sees, used when
   *   there is no draft. failed: they could not be loaded just now, which is not the same as there being none.
   */
  open(song, published) {
    this.saveText(); // a song opened straight over another one
    const again = this.ready() && this.song.id === song.id; // back from the stage or the song list
    clearTimeout(this.loadingTimer);
    this.loading = false;
    this.song = song;
    this.published = studioLines(published);
    this.publishedFailed = Boolean(published && published.failed);
    this.words = (published && published.words) || null;
    this.publishedWords = this.published.length > 0 && published.lines.some((l) => l.words);

    const draft = loadDraft(song.id);
    // Lines that never reached storage would be lost by reading storage again.
    const kept = this.unsaved && this.unsaved.id === song.id && this.unsaved.lines.length ? this.unsaved.lines : null;
    if (!kept) this.unsaved = null;
    this.hasDraft = Boolean(kept || draft);
    const lines = kept || (draft ? studioLines(draft) : copyLines(this.published));
    // With the same lines as before the visitor carries on where they were: the step, the line that
    // is next, what can still be undone. They may be in the middle of it, too: a slow answer gets
    // here long after the studio is back on screen. (A draft changed in another tab, or lyrics
    // published since, make it a fresh start.)
    const resumed = again && JSON.stringify(lines) === JSON.stringify(this.lines);
    if (!resumed) this.lines = lines;
    // The published lyrics are this very draft, put online: from here on the draft is an edit
    // of them, and only a later change to them is worth a word.
    if (this.isPublished()) store.set(baseKey(song.id), fingerprint(this.published));
    if (resumed) {
      const said = this.noticeText.textContent;
      this.paintNotice();
      if (this.noticeText.textContent !== said) this.sayNotice();
      return;
    }
    this.disarm();

    // Text that was typed in step 1 and never turned into lines comes back as it was left.
    const typed = store.get(textKey(song.id));
    const pending = typeof typed === 'string' && typed !== this.plainText();
    this.textarea.value = pending ? typed : this.plainText();
    this.textarea.disabled = false;
    this.root.removeAttribute('aria-busy');
    this.textDirty = false;

    this.cursor = this.firstUntimed();
    this.inspect = -1;
    this.history = [];
    this.pressHandled = false;
    this.pressSnap = null;
    this.playingRow = -1;
    this.followed = -1;
    this.pathHint.textContent = lyricsPath(song);
    this.renderRows();
    this.paintCount();
    this.paintNotice();
    // Not setStep(): nothing was typed yet, so there is no text to read back and no draft to write.
    this.showStep(pending || !this.lines.length ? 'write' : 'sync');
    this.sayNotice();
  }

  /** Does the song have lyrics to show, published or timed here? null when the published ones could not be looked up. */
  hasLyrics() {
    if (this.published.length || this.lines.some((l) => l.t != null)) return true;
    return this.publishedFailed ? null : false;
  }

  /** The route is leaving the studio, or the page is being hidden: keep what was typed. */
  leave() {
    this.letGo();
    this.saveText();
  }

  setStep(step, silent = false) {
    if (!this.ready()) {
      if (this.loading && !silent) toast('가사를 불러오는 중이에요. 잠시만요.');
      return;
    }
    if (this.step === 'write' && step !== 'write') {
      if (this.emptied()) {
        // Select all and cut, by a slip or to paste a new version: not a reason to lose the timing.
        this.textarea.value = this.plainText();
        this.paintCount();
        if (!silent) toast('가사 칸이 비어 있어서 맞춰 둔 가사를 그대로 뒀어요. 지우려면 저장 단계에서 "이 곡의 초안 지우기"를 눌러 주세요.', 5000);
      } else this.applyText(step);
    }
    if (step !== 'write' && !this.lines.length) {
      if (!silent) toast('먼저 가사를 붙여 넣어 주세요.');
      step = 'write';
    }
    this.showStep(step);
  }

  showStep(step) {
    const held = document.activeElement;
    this.held = null;
    this.step = step;
    this.root.dataset.step = step;
    for (const tab of this.tabs) {
      const on = tab.dataset.stepTab === step;
      tab.classList.toggle('is-on', on);
      if (on) tab.setAttribute('aria-current', 'step');
      else tab.removeAttribute('aria-current');
    }
    for (const pane of this.panes) pane.hidden = pane.dataset.step !== step;
    if (step === 'sync') {
      this.paintRows();
      this.followRow(Math.max(0, this.watchedRow()), true);
    }
    if (step === 'save') this.paintSummary();
    // The button that led here went away with its step. Not into the text box, which would raise a
    // phone's keyboard, and in the last step not onto a button, which one more Space would press.
    if (focusIsGone(held)) {
      const tab = this.tabs.find((t) => t.dataset.stepTab === step);
      focusFirstShown([step === 'sync' ? this.tapBtn : step === 'save' ? this.summary : tab]);
    }
  }

  /**
   * Read the textarea into the line list, keeping times where the text is unchanged.
   * @param {string} step the step this leads to
   */
  applyText(step) {
    const before = { lines: this.lines, cursor: this.cursor, rewind: false, retext: true };
    const next = linesFromText(this.textarea.value, this.lines);
    const changed = JSON.stringify(next) !== JSON.stringify(this.lines);
    if (changed) this.lines = next;
    if (WORD_TAG.test(this.textarea.value)) toast('낱말마다 붙은 시간은 빼고, 줄이 시작되는 시간만 가져왔어요.');
    // Show plain text again, so a pasted .lrc is imported once and not on every visit to this step.
    this.textarea.value = this.plainText();
    clearTimeout(this.textTimer);
    this.textDirty = false;
    store.remove(textKey(this.song.id)); // the text now lives in the lines
    this.paintCount();
    if (changed) {
      this.cursor = this.firstUntimed();
      this.inspect = -1;
      // The older snapshots describe other lines, so usually nothing is left to undo. But an edit
      // that cost times, by a mistyped tag or a slip over the whole text, can be taken back, and that
      // stays so while the visitor goes on. More edits right after it are one with it (pasting the
      // lyrics once more does not bring the times back); later ones are steps of their own.
      const last = this.history[this.history.length - 1];
      const again = Boolean(last && last.retext);
      const lost = timesLost((again ? last : before).lines, next);
      if (!this.history.some((snap) => snap.retext)) this.history = lost ? [before] : [];
      else if (!again) this.remember(before);
      this.persist();
      this.renderRows();
      if (lost) {
        const where = step === 'sync' ? '되돌리기를' : '싱크 단계에서 되돌리기를';
        toast(`${lost}줄 싱크가 지워졌어요. ${where} 누르면 돌아와요.`, 5000);
      }
    }
  }

  /** The text box holds no lyrics although there are lines with times. */
  emptied() {
    return !splitPlainLyrics(this.textarea.value).length && this.lines.some((l) => l.t != null);
  }

  /** Step 1 text that has not become lines yet, under its own key. */
  saveText() {
    clearTimeout(this.textTimer);
    if (!this.textDirty || !this.ready()) return;
    this.textDirty = false;
    const key = textKey(this.song.id);
    const raw = this.textarea.value;
    if (raw === this.plainText() || this.emptied()) store.remove(key);
    else if (!store.set(key, raw)) this.warnStorage();
  }

  plainText() {
    return this.lines.map((l) => l.text).join('\n');
  }

  paintCount() {
    const n = splitPlainLyrics(this.textarea.value).length;
    this.count.textContent = n ? `${n}줄` : '아직 비어 있어요';
  }

  /** The published lyrics are this draft. A file saved from it holds its timed lines and nothing else. */
  isPublished() {
    if (!this.hasDraft || !this.published.length) return false;
    const now = fingerprint(this.published);
    const timed = this.lines.filter((l) => l.t != null);
    // A file leaves out a break that ends just where the next line begins.
    const filed = studioLines(parseLrc(serializeLrc(timed)));
    return [this.lines, timed, filed].some((lines) => fingerprint(lines) === now);
  }

  showNotice(message, canRestart = false) {
    this.noticeText.textContent = message;
    this.noticeBtn.hidden = !canRestart;
    this.notice.hidden = !message;
  }

  /** A small screen has no room for the notice next to the line list (css/base.css): there it is said once. */
  sayNotice() {
    if (!this.notice.hidden && this.notice.offsetParent === null) toast(this.noticeText.textContent, 5000);
  }

  /** Says so when the draft on this device is not what visitors see, or when that could not be checked. */
  paintNotice() {
    let message = '';
    let canRestart = false;
    if (this.publishedFailed) {
      message = this.hasDraft
        ? '게시된 가사를 지금은 불러오지 못했어요. 이 브라우저에 저장된 초안을 보여 드려요.'
        : '게시된 가사를 지금은 불러오지 못했어요. 잠시 뒤에 다시 열어 주세요.';
    } else if (this.hasDraft && this.published.length && !this.isPublished()) {
      const base = store.get(baseKey(this.song.id));
      // The same as now: the draft differs only by edits made on top of what is still published.
      if (base !== fingerprint(this.published)) {
        // Without a base the draft is older than this check, and all that can be said is that the two differ.
        message =
          typeof base === 'string'
            ? '초안을 만든 뒤에 게시된 가사가 바뀌었어요. 지금 보이는 건 이 브라우저에 저장된 초안이에요.'
            : '지금 보이는 건 이 브라우저에 저장된 초안이에요. 게시된 가사와 내용이 달라요.';
        canRestart = true;
      }
    }
    this.showNotice(message, canRestart);
  }

  /* ---------- helpers ---------- */

  /** Seconds between the player's clock and lyric time. */
  offset() {
    return this.song ? Number(this.song.offset) || 0 : 0;
  }

  lyricNow(player) {
    return Math.max(0, round2(player.time() + this.offset()));
  }

  /** Lyric time -> where the player has to be. */
  playerAt(lyricTime) {
    return Math.max(0, lyricTime - this.offset());
  }

  firstUntimed() {
    const i = this.lines.findIndex((l) => l.t == null);
    return i < 0 ? this.lines.length : i;
  }

  prevTimed(index) {
    for (let k = index - 1; k >= 0; k--) if (this.lines[k].t != null) return this.lines[k];
    return null;
  }

  nextTimed(index) {
    for (let k = index + 1; k < this.lines.length; k++) if (this.lines[k].t != null) return this.lines[k];
    return null;
  }

  warnStorage() {
    if (this.warnedStorage) return;
    this.warnedStorage = true;
    toast('이 브라우저에는 임시 저장이 안 돼요. 끝나면 바로 파일로 저장해 주세요.', 5000);
  }

  /** Write the draft. Only called after a real edit, so looking at published lyrics leaves no draft behind. */
  persist() {
    if (!this.ready()) return;
    const id = this.song.id;
    if (!this.lines.length) {
      // No lines is no draft: the published lyrics show again next time.
      clearDraft(id);
      store.remove(baseKey(id));
      this.hasDraft = false;
      this.unsaved = null;
      return;
    }
    if (!this.hasDraft) {
      // Remember what was published when this draft began, to notice when that changes later.
      if (this.publishedFailed) store.remove(baseKey(id));
      else store.set(baseKey(id), fingerprint(this.published));
      this.hasDraft = true;
    }
    const ok = saveDraft(id, this.lines);
    this.unsaved = ok ? null : { id, lines: this.lines };
    if (!ok) this.warnStorage();
  }

  afterEdit() {
    this.persist();
    this.paintRows();
    if (this.step === 'save') this.paintSummary();
  }

  /** Remember the lines as they are, so the edit that follows can be taken back. */
  snapshot(rewind = false) {
    this.remember({ lines: copyLines(this.lines), cursor: this.cursor, rewind });
  }

  remember(snap) {
    this.history.push(snap);
    if (this.history.length > UNDO_MAX) this.history.shift();
  }

  restore(snap) {
    this.lines = snap.lines;
    this.cursor = snap.cursor;
    this.inspect = -1;
    this.held = null;
  }

  /* ---------- the row list ---------- */

  renderRows() {
    const fragment = document.createDocumentFragment();
    this.rows = this.lines.map((line, i) => {
      const time = el('span', { class: 'syncrow__time' });
      const text = el('span', { class: 'syncrow__text', text: line.text });
      const rest = el('span', { class: 'syncrow__rest' });
      const pick = el(
        'button',
        { type: 'button', class: 'syncrow__pick', 'aria-label': `${i + 1}번째 줄 고르기: ${line.text}` },
        time,
        text,
        rest,
      );
      const tools = el(
        'span',
        { class: 'syncrow__tools' },
        el('button', { type: 'button', class: 'minibtn', 'data-tool': 'listen', 'aria-label': '이 줄 들어 보기' }, '듣기'),
        el('button', { type: 'button', class: 'minibtn', 'data-tool': 'earlier', 'aria-label': '0.1초 앞당기기' }, '−0.1'),
        el('button', { type: 'button', class: 'minibtn', 'data-tool': 'later', 'aria-label': '0.1초 늦추기' }, '+0.1'),
      );
      const li = el('li', { class: 'syncrow', dataset: { index: String(i) } }, pick, tools);
      fragment.append(li);
      return { li, time, rest };
    });
    this.list.replaceChildren(fragment);
    this.playingRow = -1;
    this.paintRows();
  }

  paintRows() {
    // The row with the tools open: the one being listened to, or else the one the next tap will time.
    const open = this.inspect >= 0 ? this.inspect : this.cursor;
    this.rows.forEach((row, i) => {
      const line = this.lines[i];
      row.time.textContent = line.t == null ? '–:––.–' : stamp(line.t);
      row.rest.textContent = line.end != null ? `쉼 ${stamp(line.end)}` : '';
      row.li.classList.toggle('is-timed', line.t != null);
      row.li.classList.toggle('is-cursor', i === open);
    });

    const last = this.cursor >= this.lines.length;
    const done = last && !this.held; // the last line is still being sung while its press is down
    const player = this.getPlayer();
    const playing = Boolean(player && player.isPlaying());
    // While the player is still buffering its clock stands still, so a press cannot time anything yet.
    const sounding = playing && player.state() === PS.PLAYING;
    this.nextLabel.textContent = done ? '모든 줄을 맞췄어요' : last ? '마지막 줄이에요' : this.lines[this.cursor].text;
    this.root.classList.toggle('is-done', done);
    this.tapLabel.textContent = done
      ? '끝! 저장하러 가기'
      : this.held && this.held.shown
        ? '소리가 끊기면 떼기'
        : sounding
          ? '꾹 누르기'
          : playing
            ? '잠시만요'
            : '재생하고 시작';
    this.tapBtn.classList.toggle('is-armed', !done && sounding);
    this.keepInView();
  }

  /** With lines left to time the next one is always in view. After that the list also is for looking around. */
  keepInView() {
    const looking = this.cursor >= this.lines.length && performance.now() < this.browsingUntil;
    if (!looking) this.followRow(this.watchedRow());
  }

  /**
   * The row to keep in view: the one the next tap will time, and with every line timed the one that
   * is playing. A row being checked with "듣기" stays put while the music is around it, or its own
   * nudge buttons would scroll away just when they are wanted.
   */
  watchedRow() {
    if (this.cursor < this.lines.length) return this.cursor;
    const checking = this.inspect >= 0 && this.playingRow >= this.inspect - 3 && this.playingRow <= this.inspect + 2;
    return checking ? this.inspect : this.playingRow;
  }

  /** Keep a row comfortably in view inside the list. */
  followRow(index, immediate = false) {
    const row = this.rows[index];
    if (!row || this.step !== 'sync') return;
    if (!immediate && index === this.followed) return;
    this.followed = index;
    const box = this.list;
    const target = row.li.offsetTop + row.li.offsetHeight / 2 - box.clientHeight * 0.4;
    // A row that is about as tall as the list shows its beginning: the line itself.
    const top = clamp(Math.min(target, row.li.offsetTop), 0, Math.max(0, box.scrollHeight - box.clientHeight));
    if (typeof box.scrollTo === 'function') box.scrollTo({ top, behavior: immediate ? 'auto' : 'smooth' });
    else box.scrollTop = top;
  }

  /**
   * Called every frame while the studio is open.
   * @param {number} time the player's clock, without the song's offset
   */
  update(time) {
    if (this.step !== 'sync' || !this.rows.length) return;
    const now = time + this.offset();
    if (this.held && !this.held.shown && now - this.held.line.t >= this.held.least) {
      this.held.shown = true;
      this.paintRows();
    }
    let playing = -1;
    for (let i = 0; i < this.lines.length; i++) {
      const t = this.lines[i].t;
      if (t != null && t <= now) playing = i;
    }
    if (playing !== this.playingRow) {
      if (this.rows[this.playingRow]) this.rows[this.playingRow].li.classList.remove('is-playing');
      if (this.rows[playing]) this.rows[playing].li.classList.add('is-playing');
      this.playingRow = playing;
      if (this.cursor >= this.lines.length) this.keepInView();
    }
  }

  /** The player started or stopped: the tap button says what a press will do. */
  onPlayerState() {
    const player = this.getPlayer();
    if (player && player.isPlaying()) this.arrivedAt = null;
    if (this.step === 'sync') this.paintRows();
  }

  /* ---------- timing ---------- */

  /** A press right now would time a line: the song itself is sounding and a line is waiting. */
  canTime() {
    if (this.step !== 'sync' || !this.ready() || this.cursor >= this.lines.length) return false;
    const player = this.getPlayer();
    return Boolean(player) && player.state() === PS.PLAYING;
  }

  /** The press that has just timed a line is still down. by: which finger or key it was. */
  hold(by) {
    const line = this.lines[this.cursor - 1];
    this.held = { line, by, least: Math.max(HOLD_MIN, layoutLine(line.text).total * HOLD_PACE), shown: false };
    this.paintRows();
  }

  /** That finger or key is up again. Held long enough, the press covered the singing: the line ends here. */
  release(by) {
    const held = this.held;
    if (!held || held.by !== by) return;
    this.held = null;
    const player = this.getPlayer();
    const sounding = player && [PS.PLAYING, PS.ENDED].includes(player.state());
    const now = sounding ? this.lyricNow(player) : 0;
    if (now - held.line.t >= held.least && this.lines.includes(held.line)) {
      held.line.end = now;
      this.persist();
    }
    this.paintRows();
  }

  /** The press has been lost sight of: where it ended says nothing about the singing. */
  letGo() {
    if (!this.held) return;
    this.held = null;
    this.paintRows();
  }

  /**
   * What the big button does: start the music, time the next line, or move on to saving.
   * @returns {boolean} true when it timed a line
   */
  tap() {
    if (this.step !== 'sync' || !this.ready()) return false;
    const player = this.getPlayer();
    if (this.cursor >= this.lines.length) {
      this.setStep('save');
      return false;
    }
    if (!player) {
      toast('영상이 준비되는 중이에요. 잠시만요.');
      return false;
    }
    if (!player.isPlaying()) {
      this.startMusic(player); // the first press only starts the music
      return false;
    }
    if (player.state() !== PS.PLAYING) {
      // Buffering: the clock still reads the position the song will start from.
      toast('소리가 나오기 시작하면 눌러 주세요.');
      return false;
    }
    return this.timeLine(player);
  }

  /**
   * Starts the music for the line that is next. The player may still stand where the stage left it,
   * at 0:00 after a reload with half the song timed, or after the last note: then it starts where
   * that line can be heard coming. A position chosen here in the studio is left alone.
   */
  startMusic(player) {
    const here = player.time();
    const untouched = this.arrivedAt != null && Math.abs(here - this.arrivedAt) < 1;
    this.arrivedAt = null;
    const from = this.runUp(this.cursor);
    if (player.state() === PS.ENDED || (untouched && Math.abs(from - here) >= 1)) player.playFrom(from);
    else player.play();
  }

  /** Where the player has to be for a row to be heard coming. */
  runUp(index) {
    const line = this.lines[index];
    const prev = this.prevTimed(index);
    return line.t != null ? this.playerAt(line.t - RUN_UP) : prev ? this.playerAt(prev.t - 1) : 0;
  }

  /** @returns {boolean} true when the cursor line was given the current time */
  timeLine(player) {
    const now = this.lyricNow(player);
    const prev = this.prevTimed(this.cursor);
    if (prev && now <= prev.t + 0.05) {
      toast('앞줄보다 이른 시간이에요. 다시 맞출 줄을 먼저 눌러 주세요.');
      return false;
    }
    this.snapshot(true);
    const line = this.lines[this.cursor];
    const next = this.nextTimed(this.cursor);
    line.t = now;
    // A break marked after this line stays, unless the line has moved past it or past the line after it.
    if (line.end != null && (line.end <= now + 0.2 || (next && next.t <= now + 0.05))) line.end = null;
    if (prev && prev.end != null && prev.end >= now) prev.end = null;
    // Anything later that is now out of order has to be timed again.
    let dropped = 0;
    for (let k = this.cursor + 1; k < this.lines.length; k++) {
      const other = this.lines[k];
      if (other.t != null && other.t <= now + 0.05) {
        other.t = null;
        other.end = null;
        dropped += 1;
      }
    }
    this.cursor += 1;
    this.inspect = -1;
    this.afterEdit();
    if (dropped) toast(`뒤의 ${dropped}줄 싱크가 지워졌어요. 되돌리기를 누르면 돌아와요.`, 5000);
    return true;
  }

  /** Take back the last tap, nudge, break or whole-song shift of this visit, or an edit of the text that cost times. */
  undo() {
    if (this.step !== 'sync' || !this.ready()) return;
    const snap = this.history.pop();
    if (!snap) {
      toast('되돌릴 작업이 없어요. 다시 맞추려면 그 줄을 눌러 주세요.');
      return;
    }
    this.restore(snap);
    if (snap.retext) {
      this.textarea.value = this.plainText();
      this.paintCount();
      this.renderRows();
      toast('가사를 고치기 전으로 되돌렸어요.');
    }
    if (snap.rewind) {
      // A tap was taken back: rewind so the line can be heard coming again.
      const prev = this.prevTimed(this.cursor);
      const player = this.getPlayer();
      if (player) player.seek(prev ? this.playerAt(prev.t - 1) : 0);
    }
    this.afterEdit();
  }

  /** Make a row the next one to be tapped, and rewind so it can be heard coming. */
  pick(index) {
    if (index < 0 || index >= this.lines.length) return;
    this.cursor = index;
    this.inspect = -1;
    this.arrivedAt = null; // the player is where this row wants it
    const player = this.getPlayer();
    if (player) player.seek(this.runUp(index));
    this.paintRows();
  }

  listen(index) {
    const line = this.lines[index];
    const player = this.getPlayer();
    if (!line || line.t == null || !player) return;
    player.playFrom(this.playerAt(line.t - 2));
    // Listening is not a request to time the row again. With every line timed the cursor
    // goes back to the end, so a stray tap while the song runs on cannot re-time this row
    // and un-time the ones after it. The row keeps its tools for nudging.
    if (this.cursor < this.lines.length && this.firstUntimed() >= this.lines.length) {
      this.cursor = this.lines.length;
      this.inspect = index;
      this.paintRows();
    }
  }

  nudge(index, direction) {
    const line = this.lines[index];
    if (!line || line.t == null) {
      toast('아직 싱크가 없는 줄이에요. 큰 버튼으로 먼저 맞춰 주세요.');
      return;
    }
    const prev = this.prevTimed(index);
    const next = this.nextTimed(index);
    // Two lines closer together than 0.05 s are one line to the stage (js/lrc.js).
    const lo = prev ? round2(prev.t + 0.06) : 0;
    const hi = next ? round2(next.t - 0.06) : Infinity;
    const moved = clamp(round2(line.t + direction * NUDGE), lo, hi);
    // Lines that share one time (two voices) are already past those limits: never the other way.
    if ((moved - line.t) * direction <= 0) return;
    this.snapshot();
    line.t = moved;
    if (line.end != null && line.end <= line.t) line.end = null;
    if (prev && prev.end != null && prev.end >= line.t) prev.end = null;
    this.afterEdit();
  }

  /** "The singing stops here": ends the line being sung right now, so the break shows as an interlude. */
  markBreak() {
    if (this.step !== 'sync' || !this.ready()) return;
    const player = this.getPlayer();
    if (!player || !this.lines.some((l) => l.t != null)) {
      toast('먼저 한 줄 이상 맞춰 주세요.');
      return;
    }
    // The line by the playhead, not by the cursor: the cursor may be parked on any row.
    const now = this.lyricNow(player);
    let line = null;
    for (const candidate of this.lines) if (candidate.t != null && candidate.t <= now) line = candidate;
    if (!line || now <= line.t + 0.2) {
      toast('줄이 시작된 뒤에 눌러 주세요.');
      return;
    }
    this.snapshot();
    line.end = now;
    this.afterEdit();
    toast('여기부터 쉬는 구간으로 표시했어요.');
  }

  shiftAll(delta) {
    if (!this.lines.some((l) => l.t != null)) return;
    this.snapshot();
    for (const line of this.lines) {
      if (line.t != null) line.t = Math.max(0, round2(line.t + delta));
      if (line.end != null) line.end = Math.max(0, round2(line.end + delta));
    }
    this.afterEdit();
    toast(delta < 0 ? '모든 줄을 0.1초 앞당겼어요.' : '모든 줄을 0.1초 늦췄어요.');
  }

  toggleSpeed() {
    const player = this.getPlayer();
    if (!player) return;
    const slow = player.rate() < 1;
    player.setRate(slow ? 1 : 0.75);
    this.paintSpeed(!slow);
  }

  paintSpeed(slow) {
    // No longer than the other label, or the row of buttons breaks on a small phone.
    this.speedBtn.textContent = slow ? '0.75× 켜짐' : '느리게 듣기';
    this.speedBtn.setAttribute('aria-pressed', slow ? 'true' : 'false');
  }

  /* ---------- saving ---------- */

  paintSummary() {
    const total = this.lines.length;
    const timed = this.lines.filter((l) => l.t != null).length;
    const left = total - timed;
    const words = this.publishedWords
      ? ' 지금 게시된 가사에는 낱말마다 시간이 있는데, 여기서 만든 파일에는 줄이 시작되는 시간만 들어가요.'
      : '';
    const text = !this.song.lrclib
      ? ''
      : this.timesOnly()
        ? ' 파일에는 시간만 담기고, 가사 글자는 지금처럼 LRCLIB에서 불러와요.'
        : ' 이 파일에는 가사 글자까지 들어가요.';
    this.summary.textContent =
      (left
        ? `${total}줄 가운데 ${timed}줄을 맞췄어요. 남은 ${left}줄은 파일에 들어가지 않아요.`
        : `${total}줄 모두 맞췄어요. 이제 저장만 하면 돼요.`) +
      words +
      text;
    this.root.classList.toggle('has-untimed', left > 0);
  }

  /** The timed lines without their words, when those are LRCLIB's and the page can get them there. */
  timesOnly() {
    if (!this.words) return null;
    const timed = this.lines.filter((l) => l.t != null).sort((a, b) => a.t - b.t);
    return withoutWords(timed, this.words);
  }

  exportText() {
    const song = this.song;
    const bare = this.timesOnly();
    return serializeLrc(bare ? bare.lines : this.lines, {
      ti: song.title,
      ar: song.artist,
      al: song.album,
      length: song.duration ? formatClock(song.duration) : '',
      re: 'small stage sync studio',
      ...(bare ? { lrclib: song.lrclib, letters: bare.letters } : {}),
    });
  }

  hasTimedLines() {
    if (this.lines.some((l) => l.t != null)) return true;
    toast('싱크를 맞춘 줄이 아직 없어요.');
    return false;
  }

  preview() {
    if (!this.hasTimedLines()) return;
    // No draft is written here: every edit already wrote one, and without an edit the
    // stage shows the same published lyrics the studio opened with.
    const first = this.lines.find((line) => line.t != null);
    this.onPreview(this.song, first ? this.playerAt(first.t - 3) : 0);
  }

  async saveFile() {
    if (!this.hasTimedLines()) return;
    const body = this.exportText();
    const name = `${this.song.id}.lrc`;
    if (typeof window.showSaveFilePicker === 'function') {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: name,
          types: [{ description: 'LRC 가사 파일', accept: { 'text/plain': ['.lrc'] } }],
        });
        const writable = await handle.createWritable();
        await writable.write(body);
        await writable.close();
        toast(`${name} 파일을 저장했어요.`);
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return; // the person closed the dialog
        // Fall through to a plain download.
      }
    }
    if (this.inApp) {
      // In-app browsers tend to drop a download without a word, which would look like a saved file.
      toast('메신저 앱 안에서는 파일 내려받기가 잘 안 돼요. 내용 복사를 써 주세요.', 5000);
      return;
    }
    const url = URL.createObjectURL(new Blob([body], { type: 'text/plain;charset=utf-8' }));
    const link = el('a', { href: url, download: name });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_KEEP);
    // The page cannot see whether the browser really saved anything.
    toast(`${name} 내려받기를 시작했어요. 안 보이면 내용 복사를 써 주세요.`, 5000);
  }

  async copyText() {
    if (!this.hasTimedLines()) return;
    const body = this.exportText();
    try {
      await navigator.clipboard.writeText(body);
      toast('가사 파일 내용을 복사했어요.');
    } catch {
      // Clipboard API unavailable: select the text in a temporary field instead.
      const area = el('textarea', { class: 'visually-hidden', readonly: true });
      area.value = body;
      document.body.append(area);
      area.select();
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      area.remove();
      toast(ok ? '가사 파일 내용을 복사했어요.' : '복사하지 못했어요. 파일로 저장해 주세요.');
    }
  }

  /**
   * Two presses, so a draft is not wiped by a slip of the finger. The second one counts
   * only after the changed label has had time to be read: a double click is one slip.
   * @returns {boolean} true on the press that confirms
   */
  confirmed(button) {
    const now = performance.now();
    if (this.armed && this.armed.button === button) {
      const waited = now - this.armed.at;
      if (waited < CONFIRM_MIN) return false;
      if (waited <= CONFIRM_MAX) {
        this.disarm();
        return true;
      }
    }
    this.disarm();
    const label = button.textContent;
    button.textContent = '한 번 더 누르면 지워져요';
    this.armed = { button, label, at: now, timer: setTimeout(() => this.disarm(), CONFIRM_MAX) };
    return false;
  }

  disarm() {
    if (!this.armed) return;
    clearTimeout(this.armed.timer);
    this.armed.button.textContent = this.armed.label;
    this.armed = null;
  }

  /** Throw the draft away and go back to what is published, or to an empty page when nothing is. */
  startOver() {
    const id = this.song.id;
    clearDraft(id);
    store.remove(textKey(id));
    store.remove(baseKey(id));
    clearTimeout(this.textTimer);
    this.textDirty = false;
    this.hasDraft = false;
    this.unsaved = null;
    this.history = [];
    this.inspect = -1;
    this.lines = copyLines(this.published);
    this.cursor = this.firstUntimed();
    this.textarea.value = this.plainText();
    this.renderRows();
    this.paintCount();
    this.paintNotice();
    this.showStep(this.lines.length ? 'sync' : 'write');
  }

  reset() {
    if (!this.ready() || !this.confirmed(this.resetBtn)) return;
    this.startOver();
    toast(this.lines.length ? '초안을 지우고 게시된 가사를 다시 불러왔어요.' : '초안을 지웠어요.');
  }

  /** The button in the notice: the published lyrics changed, start again from them. */
  restart() {
    if (!this.ready() || !this.published.length || !this.confirmed(this.noticeBtn)) return;
    this.startOver();
    toast('게시된 가사로 다시 시작해요.');
  }

  /* ---------- keyboard ---------- */

  /**
   * Space is the tap key even when a click has left the focus on some other button. Someone who
   * has just gone to that button with Tab means the button.
   * @param {boolean} [tabbed] Tab has moved the focus and nothing was pressed since
   * @returns {boolean} true when the key was used (the caller prevents the default).
   */
  handleKey(event, tabbed = false) {
    if (!this.ready() || this.step !== 'sync' || isTypingTarget(event.target)) return false;
    const onOtherControl =
      event.target.closest && event.target.closest('button, a, summary') && event.target !== this.tapBtn;
    if (tabbed && onOtherControl && event.key !== 'Backspace') return false;
    if (event.code === 'Space' || event.key === ' ' || (event.key === 'Enter' && !onOtherControl)) {
      if (event.key === 'Enter' && event.target !== this.tapBtn && event.target !== document.body) return false;
      if (!event.repeat) {
        this.lastKeyTap = performance.now();
        if (this.tap()) this.hold(event.code || event.key);
      }
      return true;
    }
    if (event.key === 'Backspace') {
      if (!event.repeat) this.undo();
      return true;
    }
    return false;
  }
}
