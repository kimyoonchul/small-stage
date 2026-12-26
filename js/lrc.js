/**
 * LRC parsing, serialising and timeline building.
 * Pure functions with no DOM access: the page and the Node tests both import this file.
 *
 * Supported input
 *   [mm:ss.xx]text                 line-level timestamps (one or more per line)
 *   [mm:ss.xx]                     an empty line marks the end of the line before it
 *   [mm:ss.xx]<mm:ss.xx>word ...   "enhanced" word-level timestamps
 *   [ti:..] [ar:..] [offset:ms]    metadata tags
 *   [mm:ss.xx]#120+13              times without the words, see withoutWords()
 */

const TIME_TAG = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/;
const META_TAG = /^\[([A-Za-z#][A-Za-z0-9_#]*):([^\]]*)\]$/;
const WORD_TAG = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g;

/**
 * Text copied from a web page or a chat brings characters that show nothing: zero-width ones,
 * which trim() leaves in place, and letters that look like a space (the Hangul filler that keeps
 * a row open in a messenger). A row of nothing else is an empty row, and a time tag behind one
 * of them is still a time tag. The zero-width joiner stays: emoji are put together with it.
 */
export function readable(text) {
  return String(text ?? '')
    .replace(/[\u200B\u2060\uFEFF]/g, '')
    .replace(/[\u2800\u3164\uFFA0]/g, ' ');
}

/** A silence at least this long (seconds) is shown as an interlude. */
export const INTERLUDE_MIN = 6;

function toSeconds(min, sec, frac) {
  const ms = frac ? Number((frac + '00').slice(0, 3)) : 0;
  return Number(min) * 60 + Number(sec) + ms / 1000;
}

function parseWords(body, lineTime) {
  const words = [];
  let end = null;
  let last = 0;
  let current = lineTime;
  let m;
  WORD_TAG.lastIndex = 0;
  while ((m = WORD_TAG.exec(body))) {
    const chunk = body.slice(last, m.index);
    if (chunk) words.push({ t: current, text: chunk });
    current = toSeconds(m[1], m[2], m[3]);
    last = m.index + m[0].length;
  }
  const tail = body.slice(last);
  if (tail.trim()) words.push({ t: current, text: tail });
  else if (words.length) end = current; // a trailing tag closes the line

  while (words.length && !words[0].text.trim()) words.shift();
  while (words.length && !words[words.length - 1].text.trim()) words.pop();
  if (words.length) {
    words[0].text = words[0].text.replace(/^\s+/, '');
    words[words.length - 1].text = words[words.length - 1].text.replace(/\s+$/, '');
  }
  return { words, end, text: words.map((w) => w.text).join('') };
}

/**
 * @param {string} source LRC text
 * @returns {{meta: Record<string,string>, lines: Array<{t:number,end:number|null,text:string,words:Array<{t:number,text:string}>|null}>}}
 */
export function parseLrc(source) {
  const meta = {};
  const rows = [];
  const ends = [];
  const text = readable(source);

  for (const raw of text.split(/\r\n|\r|\n/)) {
    let line = raw.trim();
    if (!line) continue;

    const times = [];
    let m;
    while ((m = TIME_TAG.exec(line))) {
      times.push(toSeconds(m[1], m[2], m[3]));
      line = line.slice(m[0].length).replace(/^\s+/, '');
    }

    if (!times.length) {
      const tag = META_TAG.exec(line);
      if (tag) meta[tag[1].toLowerCase()] = tag[2].trim();
      continue; // text without a timestamp is not part of the timeline
    }

    if (!line) {
      ends.push(...times);
      continue;
    }

    const hasWordTags = line.includes('<') && (WORD_TAG.lastIndex = 0, WORD_TAG.test(line));
    times.forEach((t, k) => {
      if (hasWordTags) {
        const parsed = parseWords(line, t);
        if (!parsed.text) {
          ends.push(t);
          return;
        }
        // Word times are absolute, so they only describe the first timestamp of the line.
        rows.push({ t, end: k === 0 ? parsed.end : null, text: parsed.text, words: k === 0 ? parsed.words : null });
      } else {
        rows.push({ t, end: null, text: line, words: null });
      }
    });
  }

  // [offset:+ms] means "show the lyrics that much sooner".
  const offset = Number(meta.offset);
  if (Number.isFinite(offset) && offset !== 0) {
    const shift = (t) => Math.max(0, t - offset / 1000);
    for (const row of rows) {
      row.t = shift(row.t);
      if (row.end != null) row.end = shift(row.end);
      if (row.words) row.words = row.words.map((w) => ({ t: shift(w.t), text: w.text }));
    }
    for (let i = 0; i < ends.length; i++) ends[i] = shift(ends[i]);
  }

  rows.sort((a, b) => a.t - b.t);
  ends.sort((a, b) => a - b);

  // An empty timestamp closes the nearest line that started before it.
  rows.forEach((row, i) => {
    const nextStart = i + 1 < rows.length ? rows[i + 1].t : Infinity;
    const end = ends.find((e) => e > row.t && e <= nextStart);
    if (end != null && (row.end == null || end < row.end)) row.end = end;
    if (row.end != null && row.end <= row.t) row.end = null;
  });

  return { meta, lines: rows };
}

/** 83.456 -> "01:23.46" */
export function formatTag(seconds) {
  const cs = Math.max(0, Math.round(Number(seconds) * 100));
  const m = Math.floor(cs / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const c = cs % 100;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
}

/** 83.4 -> "1:23" */
export function formatClock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

const cleanMeta = (v) => String(v).replace(/[\]\r\n]/g, ' ').trim();
const cleanText = (v) => String(v).replace(/[\r\n]+/g, ' ').trim();

/**
 * Lines without a time are left out: an .lrc file only holds what has been synced.
 * @param {Array<{t:number|null,end?:number|null,text:string}>} lines
 * @param {Record<string,string>} [meta]
 */
export function serializeLrc(lines, meta = {}) {
  const out = [];
  for (const [key, value] of Object.entries(meta)) {
    if (value != null && String(value).trim() && /^[A-Za-z#][A-Za-z0-9_#]*$/.test(key)) {
      out.push(`[${key}:${cleanMeta(value)}]`);
    }
  }
  const timed = lines
    .filter((l) => Number.isFinite(l.t) && cleanText(l.text))
    .slice()
    .sort((a, b) => a.t - b.t);
  timed.forEach((line, i) => {
    out.push(`[${formatTag(line.t)}]${cleanText(line.text)}`);
    const next = timed[i + 1];
    if (Number.isFinite(line.end) && line.end > line.t && (!next || line.end < next.t - 0.005)) {
      out.push(`[${formatTag(line.end)}]`);
    }
  });
  return out.join('\n') + '\n';
}

/* ---------- times without the words ---------- */

const SPAN = /^#(\d+)\+(\d+)$/;

/** A short fingerprint of a text. */
export function hashText(text) {
  let hash = 2166136261; // FNV-1a
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/** All words of a song in a row, and where in there each letter stands, blanks not counted. */
function wordStream(lines) {
  const text = lines.map((l) => readable(l.text).trim()).join(' ');
  const at = [];
  for (let i = 0; i < text.length; i++) if (!/\s/.test(text[i])) at.push(i);
  return { text, at, letters: text.replace(/\s+/g, '') };
}

/**
 * For a song whose words come from LRCLIB and whose times were made here: the same lines, each
 * naming the letters it covers instead of holding them. "#120+13" is 13 letters from the 120th on.
 * Lines may have been split, joined or left out, but a changed word cannot be told this way.
 * @param {Array<{t:number,end:number|null,text:string}>} lines in singing order
 * @param {Array<{text:string}>} words the lines as LRCLIB has them
 * @returns {{lines:Array, letters:string}|null} letters is the fingerprint withWords() checks
 */
export function withoutWords(lines, words) {
  const { letters } = wordStream(words);
  const out = [];
  let from = 0;
  for (const line of lines) {
    const own = readable(line.text).replace(/\s+/g, '');
    const at = own ? letters.indexOf(own, from) : -1;
    if (at < 0) return null;
    from = at + own.length;
    out.push({ ...line, text: `#${at}+${own.length}` });
  }
  return out.length ? { lines: out, letters: hashText(letters) } : null;
}

/** Is this parsed file one that holds times only? Its rows are no lyrics and must not be shown as such. */
export function isWordless(file) {
  return file.lines.length > 0 && file.lines.every((l) => SPAN.test(l.text));
}

/** The lines of a times-only file with their words back, or null when it was made for other words. */
export function withWords(file, words) {
  const { text, at, letters } = wordStream(words);
  if (!isWordless(file) || file.meta.letters !== hashText(letters)) return null;
  const out = [];
  for (const line of file.lines) {
    const [, from, count] = SPAN.exec(line.text).map(Number);
    if (!count || from + count > at.length) return null;
    out.push({ ...line, text: text.slice(at[from], at[from + count - 1] + 1) });
  }
  return out;
}

/* ---------- text layout: which syllable is sung when ---------- */

const segmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('ko', { granularity: 'grapheme' })
    : null;

export function splitGraphemes(text) {
  if (segmenter) return Array.from(segmenter.segment(text), (s) => s.segment);
  return Array.from(text);
}

const CJK = /^[\u1100-\u11FF\u3040-\u30FF\u3130-\u318F\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]/;

/** How much singing time a grapheme takes, relative to one Korean syllable. */
function unitWeight(g) {
  if (/^\s+$/.test(g)) return 0.4; // a breath between words
  if (CJK.test(g)) return 1;
  if (/^\p{N}/u.test(g)) return 1;
  if (/^\p{L}/u.test(g)) return 0.4; // alphabets: several letters per syllable
  return 0; // punctuation, symbols, emoji
}

/**
 * @returns {{chars: Array<{g:string,space:boolean,word:number,cum:number}>, total:number, wordUnits:number[]|null}}
 *   cum is the running weight up to and including that grapheme.
 *   wordUnits[k] is the running weight at the end of timed word k (only with word timestamps).
 */
export function layoutLine(text, words = null) {
  const chars = [];
  let cum = 0;
  let word = 0;
  let wordUnits = null;

  const push = (chunk) => {
    for (const g of splitGraphemes(chunk)) {
      const space = /^\s+$/.test(g);
      if (space) {
        if (!chars.length || chars[chars.length - 1].space) continue; // collapse runs, drop leading
        word += 1;
      }
      cum += unitWeight(g);
      chars.push({ g: space ? ' ' : g, space, word, cum });
    }
  };

  if (words && words.length) {
    wordUnits = [];
    for (const w of words) {
      push(w.text);
      wordUnits.push(cum);
    }
  } else {
    push(String(text ?? '').trim());
  }
  while (chars.length && chars[chars.length - 1].space) chars.pop();
  const total = chars.length ? chars[chars.length - 1].cum : 0;
  return { chars, total, wordUnits };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Seconds per weight unit when a song gives us nothing better to go on. */
const DEFAULT_PACE = 0.42;

/**
 * How fast this particular song is sung, in seconds per weight unit, over lines that are followed
 * closely by another line. A ballad and a fast song differ a lot, and this is what lets us tell
 * "still singing" from "silent until the next line".
 *
 * The room a line has holds the silence after it too. The median (rank 0.5) is therefore on the
 * slow side; a lower rank asks the lines that run straight on into the next one.
 */
export function estimatePace(sorted, layouts, rank = 0.5) {
  const rates = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const room = sorted[i + 1].t - sorted[i].t;
    const units = layouts[i].total;
    if (units >= 3 && room > 0.5 && room <= 14) rates.push(room / units);
  }
  if (rates.length < 4) return DEFAULT_PACE;
  rates.sort((a, b) => a - b);
  const at = rank * (rates.length - 1);
  const low = rates[Math.floor(at)];
  return clamp(low + (rates[Math.ceil(at)] - low) * (at % 1), 0.18, 1.2);
}

/** The rank of the lines taken to be sung from end to end, see estimatePace(). */
const QUICK = 0.25;

/**
 * How long a line without an end marker is sung, a guess: words that need `need` seconds at the
 * quick pace of the song, with `room` seconds until the next line. About as much room as they need
 * is all singing. Of the room beyond that only a part is a slower voice; the rest is silence, and
 * the fill has to be over by then instead of creeping through it.
 */
function singingTime(need, room) {
  const spare = Math.max(0, room - need * 1.25);
  return Math.min(room - Math.min(0.25, room * 0.1), need * 1.25 + Math.min(spare * 0.2, need * 0.45));
}

/** Lines that start this close together (seconds) cannot be told apart while singing. */
const SAME_START = 0.05;

/**
 * Lines that share a start time become one row: only one item can be the active one at a
 * given moment, so the first of such a pair would never light up.
 */
function mergeSameStart(sorted) {
  const out = [];
  for (const line of sorted) {
    const text = String(line.text).trim();
    const prev = out[out.length - 1];
    // The small allowance: 10.11 - 10.06 comes out a hair under 0.05.
    if (!prev || line.t - prev.t >= SAME_START - 0.001) {
      out.push({
        t: line.t,
        end: Number.isFinite(line.end) ? line.end : null,
        text,
        words: line.words && line.words.length ? line.words : null,
      });
      continue;
    }
    if (text === prev.text) continue; // the same row written twice
    if (Number.isFinite(line.end)) prev.end = prev.end == null ? line.end : Math.max(prev.end, line.end);
    // Word times survive only when both halves have them; otherwise the row is timed as a whole.
    if (prev.words && line.words && line.words.length) {
      const head = prev.words.map((w) => ({ t: w.t, text: w.text }));
      head[head.length - 1].text += ' / ';
      prev.words = head.concat(line.words);
    } else {
      prev.words = null;
    }
    prev.text = `${prev.text} / ${text}`;
  }
  return out;
}

/**
 * Turns synced lines into the list the stage plays through:
 * lyric lines, plus "wait" items for the intro and long instrumental breaks.
 *
 * @param {Array<{t:number,end?:number|null,text:string,words?:Array<{t:number,text:string}>|null}>} lines
 * @param {number} [duration] song length in seconds, if known
 */
export function buildTimeline(lines, duration) {
  const songEnd = Number.isFinite(duration) && duration > 0 ? duration : null;
  const src = mergeSameStart(
    (lines || [])
      .filter((l) => l && Number.isFinite(l.t) && String(l.text ?? '').trim())
      .slice()
      .sort((a, b) => a.t - b.t),
  );
  const layouts = src.map((l) => layoutLine(l.text, l.words));
  const pace = estimatePace(src, layouts);
  const quick = estimatePace(src, layouts, QUICK);

  const items = [];
  let quietFrom = 0; // where the break before the next line begins, if there is one

  src.forEach((line, i) => {
    const next = src[i + 1];
    const layout = layouts[i];
    const natural = clamp(layout.total * pace, 1.2, 16);
    // The moment by which this line has to be over.
    const limit = Math.max(line.t + 0.2, next ? next.t : songEnd != null ? songEnd : line.t + natural + 4);
    const room = limit - line.t;

    // With word times only the length of the last word is a guess; without them the whole line is.
    const timed = layout.wordUnits && line.words && line.words.length ? line.words : null;
    const tailStart = timed ? clamp(timed[timed.length - 1].t, line.t, limit) : line.t;
    const tailUnits = timed && timed.length > 1 ? layout.total - layout.wordUnits[timed.length - 2] : layout.total;
    const tailNatural = timed ? clamp(tailUnits * pace, 0.3, 4) : natural;
    const hasEnd = Number.isFinite(line.end) && line.end > line.t;
    // Far more room than the words need, even sung slowly: the rest is an instrumental break.
    const farRoom = room > Math.max(INTERLUDE_MIN + 1, natural * 1.8 + 1.5);

    let fillEnd;
    if (hasEnd) {
      // An end marker far past what the words need (the end of a break, the end of the track)
      // is not where the singing stops. The cap is loose so a note held on purpose still fits.
      fillEnd = Math.min(line.end, limit, tailStart + Math.max(tailNatural * 3, tailNatural + 8));
    } else {
      const need = timed ? clamp(tailUnits * quick, 0.3, 4) : clamp(layout.total * quick, 1.2, 16);
      let sung = singingTime(need, limit - tailStart);
      if (farRoom) sung = Math.min(sung, tailNatural * 1.1 + 0.3); // so much room says nothing about the voice
      fillEnd = tailStart + sung;
    }
    fillEnd = Math.max(fillEnd, line.t + 0.2);

    // Where the fill is at which moment: one segment, or one per timed word.
    const segs = [];
    if (timed) {
      let from = 0;
      timed.forEach((w, k) => {
        const t0 = clamp(w.t, line.t, fillEnd);
        const nextWord = timed[k + 1];
        const t1 = clamp(nextWord ? nextWord.t : fillEnd, t0, fillEnd);
        segs.push({ t0, t1, from, to: layout.wordUnits[k] });
        from = layout.wordUnits[k];
      });
    } else {
      segs.push({ t0: line.t, t1: fillEnd, from: 0, to: layout.total });
    }

    const gapStart = i === 0 ? 0 : quietFrom + 0.8;
    if (line.t - gapStart >= (i === 0 ? 4 : INTERLUDE_MIN - 0.8)) {
      items.push({ type: 'wait', t: gapStart, end: line.t });
    }
    items.push({
      type: 'line',
      t: line.t,
      end: limit,
      fillEnd,
      text: line.text,
      chars: layout.chars,
      total: layout.total,
      segs,
    });
    // The dots of an interlude take the place of the line, and a guessed end may be too early:
    // short of an end marker they need that much room.
    quietFrom = hasEnd || farRoom ? fillEnd : limit;
  });

  return items;
}

/** Index of the item playing at `time`, or -1 before the first one. */
export function findActive(items, time) {
  let lo = 0;
  let hi = items.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].t <= time) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/** How many weight units of a line item are sung at `time`. */
export function filledUnits(item, time) {
  const segs = item.segs;
  if (!segs || !segs.length || time <= segs[0].t0) return 0;
  for (const seg of segs) {
    if (time < seg.t1) {
      if (time <= seg.t0) return seg.from;
      const span = seg.t1 - seg.t0;
      return span > 0 ? seg.from + (seg.to - seg.from) * ((time - seg.t0) / span) : seg.to;
    }
  }
  return item.total;
}

/** Number of leading graphemes of a line item that count as sung at `units`. */
export function sungCount(item, units) {
  const chars = item.chars;
  if (units >= item.total) return chars.length;
  let n = 0;
  // A grapheme is sung once the fill has passed its start: syllables light up as they begin.
  while (n < chars.length && (n === 0 ? 0 : chars[n - 1].cum) < units) n += 1;
  // Zero-weight marks at the very start of a line light up with the line itself.
  if (n === 0) while (n < chars.length && chars[n].cum === 0) n += 1;
  return n;
}

/**
 * Plain lyrics text -> lines for the sync tool (blank lines and stray tags dropped).
 * @param {string} text
 * @returns {string[]}
 */
export function splitPlainLyrics(text) {
  return readable(text)
    .split(/\r\n|\r|\n/)
    .map((row) => {
      let s = row.trim();
      let m;
      while ((m = TIME_TAG.exec(s))) s = s.slice(m[0].length).trim();
      return s.replace(WORD_TAG, '').replace(/\s+/g, ' ').trim();
    })
    .filter((s) => s && !META_TAG.test(s));
}
