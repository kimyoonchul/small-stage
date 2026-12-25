/**
 * Sync studio: paste lyrics, tap along with the song to time each line, save an .lrc file.
 *
 * The model is a list of lines ({text, t, end}) and a cursor: the line the next tap will
 * time. Only taps, undo and picking a row move the cursor, so playback can run over
 * already-timed lines without changing anything.
 */
import { parseLrc, serializeLrc, splitPlainLyrics, formatClock } from './lrc.js';
import { loadDraft, saveDraft, clearDraft, lyricsPath } from './songs.js';
import { $, $$, el, toast, clamp, isTypingTarget } from './ui.js';

const RUN_UP = 3; // seconds of music before a line you are about to re-time
const NUDGE = 0.1;
const round2 = (v) => Math.round(v * 100) / 100;

/** 63.42 -> "1:03.4" */
export function stamp(seconds) {
  const r = Math.max(0, Math.round(seconds * 10) / 10);
  const m = Math.floor(r / 60);
  return `${m}:${(r - m * 60).toFixed(1).padStart(4, '0')}`;
}

/** Keep the times of lines whose text survived an edit of the lyrics. */
export function reconcile(oldLines, newTexts) {
  if (oldLines.length === newTexts.length) {
    return newTexts.map((text, i) => ({ text, t: oldLines[i].t, end: oldLines[i].end }));
  }
  const out = [];
  let from = 0;
  for (const text of newTexts) {
    let found = -1;
    for (let k = from; k < oldLines.length; k++) {
      if (oldLines[k].text === text) {
        found = k;
        break;
      }
    }
    if (found >= 0) {
      out.push({ text, t: oldLines[found].t, end: oldLines[found].end });
      from = found + 1;
    } else {
      out.push({ text, t: null, end: null });
    }
  }
  return out;
}

export class Studio {
  /**
   * @param {{root:HTMLElement, getPlayer:()=>object|null, onPreview:(song:object)=>void}} options
   */
  constructor({ root, getPlayer, onPreview }) {
    this.root = root;
    this.getPlayer = getPlayer;
    this.onPreview = onPreview;

    this.song = null;
    this.lines = [];
    this.cursor = 0;
    this.step = 'write';
    this.rows = [];
    this.playingRow = -1;
    this.followed = -1;
    this.lastKeyTap = 0;
    this.lastPointerTap = 0;
    this.warnedStorage = false;
    this.resetArmed = 0;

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
    this.resetBtn = $('#saveReset', root);

    this.bind();
  }

  bind() {
    for (const tab of this.tabs) tab.addEventListener('click', () => this.setStep(tab.dataset.stepTab));
    this.textarea.addEventListener('input', () => this.paintCount());
    $('#studioToSync', this.root).addEventListener('click', () => this.setStep('sync'));
    $('#syncToSave', this.root).addEventListener('click', () => this.setStep('save'));

    // Time the tap on press, not on release: a click arrives a finger-lift too late.
    this.tapBtn.addEventListener('pointerdown', (event) => {
      if (event.button > 0) return;
      this.lastPointerTap = performance.now();
      this.tap();
    });
    this.tapBtn.addEventListener('click', () => {
      const now = performance.now();
      // Already handled by pointerdown or by the keyboard shortcut.
      if (now - this.lastPointerTap < 700 || now - this.lastKeyTap < 700) return;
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

    $('#shiftEarlier', this.root).addEventListener('click', () => this.shiftAll(-NUDGE));
    $('#shiftLater', this.root).addEventListener('click', () => this.shiftAll(NUDGE));
    $('#savePreview', this.root).addEventListener('click', () => this.preview());
    $('#saveFile', this.root).addEventListener('click', () => this.saveFile());
    $('#saveCopy', this.root).addEventListener('click', () => this.copyText());
    this.resetBtn.addEventListener('click', () => this.reset());
  }

  /* ---------- opening and steps ---------- */

  /**
   * @param {object} song
   * @param {{lines:Array}|null} published lyrics every visitor already sees, used when there is no draft
   */
  open(song, published) {
    this.song = song;
    const draft = loadDraft(song.id);
    if (draft) this.lines = draft.lines;
    else if (published && published.lines.length) {
      this.lines = published.lines.map((l) => ({ text: l.text, t: l.t, end: l.end ?? null }));
    } else this.lines = [];

    this.textarea.value = this.lines.map((l) => l.text).join('\n');
    this.cursor = this.firstUntimed();
    this.playingRow = -1;
    this.followed = -1;
    this.pathHint.textContent = lyricsPath(song);
    this.renderRows();
    this.paintCount();
    this.setStep(this.lines.length ? 'sync' : 'write', true);
  }

  setStep(step, silent = false) {
    if (this.step === 'write' && step !== 'write') this.applyText();
    if (step !== 'write' && !this.lines.length) {
      if (!silent) toast('먼저 가사를 붙여 넣어 주세요.');
      step = 'write';
    }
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
      this.followRow(this.cursor < this.lines.length ? this.cursor : Math.max(0, this.playingRow), true);
    }
    if (step === 'save') this.paintSummary();
  }

  /** Read the textarea into the line list, keeping times where the text is unchanged. */
  applyText() {
    const raw = this.textarea.value;
    const asLrc = parseLrc(raw);
    const next =
      asLrc.lines.length >= 2
        ? asLrc.lines.map((l) => ({ text: l.text, t: round2(l.t), end: l.end != null ? round2(l.end) : null }))
        : reconcile(this.lines, splitPlainLyrics(raw));
    const changed = JSON.stringify(next) !== JSON.stringify(this.lines);
    this.lines = next;
    // Show plain text again, so a pasted .lrc is imported once and not on every visit to this step.
    this.textarea.value = this.lines.map((l) => l.text).join('\n');
    this.paintCount();
    if (changed) {
      this.cursor = this.firstUntimed();
      this.persist();
      this.renderRows();
    }
  }

  paintCount() {
    const n = splitPlainLyrics(this.textarea.value).length;
    this.count.textContent = n ? `${n}줄` : '아직 비어 있어요';
  }

  /* ---------- helpers ---------- */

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

  persist() {
    if (!this.song) return;
    const ok = saveDraft(this.song.id, this.lines);
    if (!ok && !this.warnedStorage) {
      this.warnedStorage = true;
      toast('이 브라우저에는 임시 저장이 안 돼요. 끝나면 바로 파일로 저장해 주세요.', 5000);
    }
  }

  afterEdit() {
    this.persist();
    this.paintRows();
    if (this.step === 'save') this.paintSummary();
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
    this.rows.forEach((row, i) => {
      const line = this.lines[i];
      row.time.textContent = line.t == null ? '–:––.–' : stamp(line.t);
      row.rest.textContent = line.end != null ? `쉼 ${stamp(line.end)}` : '';
      row.li.classList.toggle('is-timed', line.t != null);
      row.li.classList.toggle('is-cursor', i === this.cursor);
    });

    const done = this.cursor >= this.lines.length;
    const player = this.getPlayer();
    const playing = Boolean(player && player.isPlaying());
    this.nextLabel.textContent = done ? '모든 줄을 맞췄어요' : this.lines[this.cursor].text;
    this.root.classList.toggle('is-done', done);
    this.tapLabel.textContent = done ? '끝! 저장하러 가기' : playing ? '탭' : '재생하고 시작';
    this.tapBtn.classList.toggle('is-armed', !done && playing);
    this.followRow(done ? this.playingRow : this.cursor);
  }

  /** Keep a row comfortably in view inside the list. */
  followRow(index, immediate = false) {
    const row = this.rows[index];
    if (!row || this.step !== 'sync') return;
    if (!immediate && index === this.followed) return;
    this.followed = index;
    const box = this.list;
    const target = row.li.offsetTop + row.li.offsetHeight / 2 - box.clientHeight * 0.4;
    const top = clamp(target, 0, Math.max(0, box.scrollHeight - box.clientHeight));
    if (typeof box.scrollTo === 'function') box.scrollTo({ top, behavior: immediate ? 'auto' : 'smooth' });
    else box.scrollTop = top;
  }

  /** Called every frame while the studio is open. */
  update(time) {
    if (this.step !== 'sync' || !this.rows.length) return;
    let playing = -1;
    for (let i = 0; i < this.lines.length; i++) {
      const t = this.lines[i].t;
      if (t != null && t <= time) playing = i;
    }
    if (playing !== this.playingRow) {
      if (this.rows[this.playingRow]) this.rows[this.playingRow].li.classList.remove('is-playing');
      if (this.rows[playing]) this.rows[playing].li.classList.add('is-playing');
      this.playingRow = playing;
      if (this.cursor >= this.lines.length) this.followRow(playing);
    }
  }

  /** The player started or stopped: the tap button says what a press will do. */
  onPlayerState() {
    if (this.step === 'sync') this.paintRows();
  }

  /* ---------- timing ---------- */

  tap() {
    if (this.step !== 'sync') return;
    const player = this.getPlayer();
    if (this.cursor >= this.lines.length) {
      this.setStep('save');
      return;
    }
    if (!player) {
      toast('영상이 준비되는 중이에요. 잠시만요.');
      return;
    }
    if (!player.isPlaying()) {
      player.play(); // the first press only starts the music
      return;
    }
    const now = Math.max(0, round2(player.time()));
    const prev = this.prevTimed(this.cursor);
    if (prev && now <= prev.t + 0.05) {
      toast('앞줄보다 이른 시간이에요. 다시 맞출 줄을 먼저 눌러 주세요.');
      return;
    }
    const line = this.lines[this.cursor];
    line.t = now;
    line.end = null;
    if (prev && prev.end != null && prev.end >= now) prev.end = null;
    // Anything later that is now out of order has to be timed again.
    for (let k = this.cursor + 1; k < this.lines.length; k++) {
      const other = this.lines[k];
      if (other.t != null && other.t <= now + 0.05) {
        other.t = null;
        other.end = null;
      }
    }
    this.cursor += 1;
    this.afterEdit();
  }

  undo() {
    if (this.step !== 'sync' || this.cursor <= 0) return;
    this.cursor -= 1;
    const line = this.lines[this.cursor];
    line.t = null;
    line.end = null;
    const prev = this.prevTimed(this.cursor);
    const player = this.getPlayer();
    if (player) player.seek(Math.max(0, prev ? prev.t - 1 : 0));
    this.afterEdit();
  }

  /** Make a row the next one to be tapped, and rewind so it can be heard coming. */
  pick(index) {
    if (index < 0 || index >= this.lines.length) return;
    this.cursor = index;
    const line = this.lines[index];
    const prev = this.prevTimed(index);
    const from = line.t != null ? line.t - RUN_UP : prev ? prev.t - 1 : 0;
    const player = this.getPlayer();
    if (player) player.seek(Math.max(0, from));
    this.paintRows();
  }

  listen(index) {
    const line = this.lines[index];
    const player = this.getPlayer();
    if (!line || line.t == null || !player) return;
    player.playFrom(Math.max(0, line.t - 2));
  }

  nudge(index, direction) {
    const line = this.lines[index];
    if (!line || line.t == null) {
      toast('아직 싱크가 없는 줄이에요. 탭으로 먼저 맞춰 주세요.');
      return;
    }
    const prev = this.prevTimed(index);
    const next = this.nextTimed(index);
    const lo = prev ? prev.t + 0.05 : 0;
    const hi = next ? next.t - 0.05 : Infinity;
    line.t = clamp(round2(line.t + direction * NUDGE), lo, hi);
    if (line.end != null && line.end <= line.t) line.end = null;
    if (prev && prev.end != null && prev.end >= line.t) prev.end = null;
    this.afterEdit();
  }

  /** "The singing stops here": ends the line that was timed last, so the break shows as an interlude. */
  markBreak() {
    if (this.step !== 'sync') return;
    const player = this.getPlayer();
    const line = this.prevTimed(this.cursor);
    if (!player || !line) {
      toast('먼저 한 줄 이상 맞춰 주세요.');
      return;
    }
    const now = round2(player.time());
    if (now <= line.t + 0.2) {
      toast('줄이 시작된 뒤에 눌러 주세요.');
      return;
    }
    line.end = now;
    this.afterEdit();
    toast('여기부터 쉬는 구간으로 표시했어요.');
  }

  shiftAll(delta) {
    if (!this.lines.some((l) => l.t != null)) return;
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
    this.speedBtn.textContent = slow ? '느리게 켜짐 · 0.75×' : '느리게 듣기';
    this.speedBtn.setAttribute('aria-pressed', slow ? 'true' : 'false');
  }

  /* ---------- saving ---------- */

  paintSummary() {
    const total = this.lines.length;
    const timed = this.lines.filter((l) => l.t != null).length;
    const left = total - timed;
    this.summary.textContent = left
      ? `${total}줄 가운데 ${timed}줄을 맞췄어요. 남은 ${left}줄은 파일에 들어가지 않아요.`
      : `${total}줄 모두 맞췄어요. 이제 저장만 하면 돼요.`;
    this.root.classList.toggle('has-untimed', left > 0);
  }

  exportText() {
    const song = this.song;
    return serializeLrc(this.lines, {
      ti: song.title,
      ar: song.artist,
      al: song.album,
      length: song.duration ? formatClock(song.duration) : '',
      re: 'small stage sync studio',
    });
  }

  hasTimedLines() {
    if (this.lines.some((l) => l.t != null)) return true;
    toast('싱크를 맞춘 줄이 아직 없어요.');
    return false;
  }

  preview() {
    if (!this.hasTimedLines()) return;
    this.persist();
    const first = this.lines.find((line) => line.t != null);
    this.onPreview(this.song, first ? Math.max(0, first.t - 3) : 0);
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
    const url = URL.createObjectURL(new Blob([body], { type: 'text/plain;charset=utf-8' }));
    const link = el('a', { href: url, download: name });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast(`${name} 파일을 내려받았어요.`);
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

  /** Two presses within a few seconds, so a draft is not wiped by a slip of the finger. */
  reset() {
    const now = performance.now();
    if (now - this.resetArmed > 4000) {
      this.resetArmed = now;
      this.resetBtn.textContent = '한 번 더 누르면 지워져요';
      setTimeout(() => {
        if (performance.now() - this.resetArmed >= 3900) this.resetBtn.textContent = '이 곡의 초안 지우기';
      }, 4000);
      return;
    }
    this.resetArmed = 0;
    this.resetBtn.textContent = '이 곡의 초안 지우기';
    clearDraft(this.song.id);
    this.lines = [];
    this.cursor = 0;
    this.textarea.value = '';
    this.renderRows();
    this.paintCount();
    this.setStep('write', true);
    toast('초안을 지웠어요.');
  }

  /* ---------- keyboard ---------- */

  /** @returns {boolean} true when the key was used (the caller prevents the default). */
  handleKey(event) {
    if (this.step !== 'sync' || isTypingTarget(event.target)) return false;
    const onOtherControl =
      event.target.closest && event.target.closest('button, a, summary') && event.target !== this.tapBtn;
    if (event.code === 'Space' || event.key === ' ' || (event.key === 'Enter' && !onOtherControl)) {
      if (event.key === 'Enter' && event.target !== this.tapBtn && event.target !== document.body) return false;
      if (!event.repeat) {
        this.lastKeyTap = performance.now();
        this.tap();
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
