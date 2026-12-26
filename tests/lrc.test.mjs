// node --test "tests/*.test.mjs"
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseLrc,
  serializeLrc,
  formatTag,
  formatClock,
  layoutLine,
  buildTimeline,
  findActive,
  filledUnits,
  sungCount,
  splitPlainLyrics,
  splitGraphemes,
  estimatePace,
  withoutWords,
  withWords,
  isWordless,
} from '../js/lrc.js';

// Placeholder lines written for these tests (not from any song).
const A = '하나 둘 셋 넷';
const B = '다섯 여섯 일곱';
const C = '여덟 아홉 열';

const near = (actual, expected, label) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${label || 'value'}: ${actual} is not ${expected}`);
const firstLine = (lines, duration) => buildTimeline(lines, duration).find((i) => i.type === 'line');

test('parses line timestamps with 1, 2 and 3 fraction digits', () => {
  const { lines } = parseLrc(`[00:01.5]${A}\n[00:02.25]${B}\n[01:03.125]${C}\n[02:04]끝`);
  assert.deepEqual(
    lines.map((l) => l.t),
    [1.5, 2.25, 63.125, 124],
  );
  assert.equal(lines[0].text, A);
  assert.equal(lines[0].words, null);
});

test('accepts a colon as the fraction separator and CRLF / BOM input', () => {
  const { lines } = parseLrc(`\uFEFF[00:10:50]${A}\r\n[00:20.00]${B}\r\n`);
  assert.deepEqual(lines.map((l) => l.t), [10.5, 20]);
});

test('reads metadata tags and ignores untimed text', () => {
  const { meta, lines } = parseLrc(`[ti:제목]\n[ar: 가수 ]\n[length:03:10]\n그냥 글자\n[00:05.00]${A}`);
  assert.equal(meta.ti, '제목');
  assert.equal(meta.ar, '가수');
  assert.equal(meta.length, '03:10');
  assert.equal(lines.length, 1);
});

test('repeats a line for every timestamp in front of it, sorted by time', () => {
  const { lines } = parseLrc(`[00:30.00][00:10.00]${A}\n[00:20.00]${B}`);
  assert.deepEqual(lines.map((l) => [l.t, l.text]), [[10, A], [20, B], [30, A]]);
});

test('an empty timestamp ends the line before it', () => {
  const { lines } = parseLrc(`[00:10.00]${A}\n[00:14.00]\n[00:30.00]${B}\n[00:40.00]${C}`);
  assert.equal(lines.length, 3);
  assert.equal(lines[0].end, 14);
  assert.equal(lines[1].end, null);
  assert.equal(lines[2].end, null);
});

test('applies [offset] (positive = sooner) and never goes below zero', () => {
  const { lines } = parseLrc(`[offset:500]\n[00:00.20]${A}\n[00:10.00]${B}`);
  assert.deepEqual(lines.map((l) => l.t), [0, 9.5]);
});

test('parses enhanced word timestamps with a closing tag', () => {
  const { lines } = parseLrc('[00:10.00]<00:10.00>하나 <00:11.00>둘 <00:12.50>셋<00:13.00>');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text, '하나 둘 셋');
  assert.deepEqual(lines[0].words.map((w) => w.t), [10, 11, 12.5]);
  assert.equal(lines[0].end, 13);
});

test('formatTag / formatClock', () => {
  assert.equal(formatTag(0), '00:00.00');
  assert.equal(formatTag(83.456), '01:23.46');
  assert.equal(formatTag(59.999), '01:00.00');
  assert.equal(formatTag(-3), '00:00.00');
  assert.equal(formatClock(190.9), '3:10');
  assert.equal(formatClock(NaN), '0:00');
});

test('serialize -> parse round trip keeps times, text and end markers', () => {
  const src = [
    { t: 12.34, end: null, text: A },
    { t: 20, end: 24.5, text: B },
    { t: 40.01, end: null, text: C },
    { t: null, end: null, text: '아직 싱크 안 한 줄' },
  ];
  const text = serializeLrc(src, { ti: '제목', ar: '가수]나쁜\n값' });
  assert.match(text, /^\[ti:제목\]\n\[ar:가수 나쁜 값\]\n/);
  const { lines, meta } = parseLrc(text);
  assert.equal(meta.ti, '제목');
  assert.deepEqual(lines.map((l) => [l.t, l.end, l.text]), [[12.34, null, A], [20, 24.5, B], [40.01, null, C]]);
});

test('serialize drops an end marker that is not before the next line', () => {
  const text = serializeLrc([
    { t: 1, end: 5, text: A },
    { t: 5, end: null, text: B },
  ]);
  assert.equal(text, `[00:01.00]${A}\n[00:05.00]${B}\n`);
});

test('layoutLine weights syllables, spaces and punctuation', () => {
  const { chars, total } = layoutLine('가, 나!');
  assert.deepEqual(chars.map((c) => c.g), ['가', ',', ' ', '나', '!']);
  [1, 1, 1.4, 2.4, 2.4].forEach((v, i) => near(chars[i].cum, v, `cum[${i}]`));
  near(total, 2.4);
  assert.deepEqual(chars.map((c) => c.word), [0, 0, 1, 1, 1]);
});

test('layoutLine collapses whitespace and trims', () => {
  const { chars } = layoutLine('  가   나  ');
  assert.deepEqual(chars.map((c) => c.g), ['가', ' ', '나']);
});

test('graphemes keep emoji and combined characters whole', () => {
  assert.deepEqual(splitGraphemes('가👩‍🎤a'), ['가', '👩‍🎤', 'a']);
});

test('timeline adds an intro wait and marks a long break as an interlude', () => {
  const lines = [
    { t: 12, text: A },
    { t: 16, text: B },
    { t: 20, text: C },
    { t: 24, text: A },
    { t: 28, text: B },
    { t: 60, text: C }, // 32 s after the previous line: an instrumental break
    { t: 64, text: A },
  ];
  const items = buildTimeline(lines, 80);
  const kinds = items.map((i) => i.type);
  assert.deepEqual(kinds, ['wait', 'line', 'line', 'line', 'line', 'line', 'wait', 'line', 'line']);
  assert.equal(items[0].t, 0);
  assert.equal(items[0].end, 12);
  const lineBeforeBreak = items[5];
  const wait = items[6];
  assert.ok(lineBeforeBreak.fillEnd < 40, 'the fill ends long before the next line');
  assert.ok(wait.t > lineBeforeBreak.fillEnd && wait.t < 45);
  assert.equal(wait.end, 60);
  // Ordinary lines fill until just before the next one.
  assert.ok(items[1].fillEnd > 15.5 && items[1].fillEnd < 16);
  // Items stay sorted by start time.
  for (let i = 1; i < items.length; i++) assert.ok(items[i].t >= items[i - 1].t);
});

test('timeline honours explicit end markers', () => {
  const items = buildTimeline([{ t: 10, end: 13, text: A }, { t: 30, text: B }], 60);
  const first = items.find((i) => i.type === 'line');
  assert.equal(first.fillEnd, 13);
  assert.ok(items.some((i) => i.type === 'wait' && i.end === 30));
});

test('no intro wait when the first line starts right away', () => {
  const items = buildTimeline([{ t: 1.5, text: A }, { t: 6, text: B }], 30);
  assert.equal(items[0].type, 'line');
});

test('findActive returns -1 before the first item and the last started item after', () => {
  const items = buildTimeline([{ t: 2, text: A }, { t: 6, text: B }, { t: 10, text: C }], 20);
  assert.equal(findActive(items, 0), -1);
  assert.equal(findActive(items, 2), 0);
  assert.equal(findActive(items, 5.99), 0);
  assert.equal(findActive(items, 6), 1);
  assert.equal(findActive(items, 999), 2);
  assert.equal(findActive([], 5), -1);
});

test('filledUnits moves linearly through a line and clamps at both ends', () => {
  const item = firstLine([{ t: 10, end: 14, text: '가나다라' }], 60);
  assert.equal(item.total, 4);
  assert.equal(filledUnits(item, 9), 0);
  assert.equal(filledUnits(item, 10), 0);
  near(filledUnits(item, 12), 2);
  assert.equal(filledUnits(item, 14), 4);
  assert.equal(filledUnits(item, 99), 4);
});

test('sungCount lights a syllable when it starts, and everything at the end', () => {
  const item = firstLine([{ t: 10, end: 14, text: '가나, 다' }], 60);
  // chars: 가 나 , ␠ 다  -> cum 1 2 2 2.4 3.4
  assert.equal(sungCount(item, 0), 0);
  assert.equal(sungCount(item, 0.01), 1);
  assert.equal(sungCount(item, 1), 1);
  assert.equal(sungCount(item, 1.01), 2);
  assert.equal(sungCount(item, 2.01), 4); // the comma and the space follow at once
  assert.equal(sungCount(item, 2.5), 5);
  assert.equal(sungCount(item, item.total), item.chars.length);
});

test('word timestamps drive the fill word by word', () => {
  const { lines } = parseLrc('[00:10.00]<00:10.00>가나 <00:12.00>다라<00:13.00>');
  const item = buildTimeline(lines, 60).find((i) => i.type === 'line');
  assert.equal(item.segs.length, 2);
  // First word (2 syllables + the space) takes 10 -> 12, the second 12 -> 13.
  near(filledUnits(item, 11), 1.2);
  near(filledUnits(item, 12), 2.4);
  near(filledUnits(item, 12.5), 3.4);
  near(filledUnits(item, 13), 4.4);
});

test('estimatePace falls back to a default for very short songs', () => {
  const lines = [{ t: 0, text: A }, { t: 4, text: B }];
  const pace = estimatePace(lines, lines.map((l) => layoutLine(l.text)));
  assert.equal(pace, 0.42);
});

test('characters that show nothing are read past', () => {
  // Copied from web pages and chats: zero-width ones, and the Hangul filler that keeps a row open.
  const { lines } = parseLrc(`\uFEFF\u200B[00:10.00]\u200B${A}\u2060\n\u200B[00:15.00]\n\u3164\n[00:20.00]${B}\u3164\n[00:25.00]\u200B`);
  assert.deepEqual(
    lines.map((l) => [l.text, l.t, l.end]),
    [
      [A, 10, 15],
      [B, 20, 25],
    ],
  );
  assert.deepEqual(splitPlainLyrics(`${A}\u200B\n\u200B\n\u3164 \uFFA0\n\u2800\n${B}`), [A, B]);
  // One of them inside a word would keep two lines that look the same from being the same.
  assert.deepEqual(splitPlainLyrics('하\u200B나 둘'), ['하나 둘']);
  // An emoji of several people is held together by a character that shows nothing: that one stays.
  assert.deepEqual(splitPlainLyrics('\u{1F469}\u200D\u{1F467} 둘'), ['\u{1F469}\u200D\u{1F467} 둘']);
});

test('splitPlainLyrics drops blanks, tags and stray timestamps', () => {
  const rows = splitPlainLyrics(`\n[ti:제목]\n  ${A}  \n\n[00:12.00]${B}\n<00:01.00>${C}\n`);
  assert.deepEqual(rows, [A, B, C]);
});

test('timeline ignores untimed and empty lines and survives duplicates', () => {
  const items = buildTimeline(
    [
      { t: null, text: A },
      { t: 5, text: '   ' },
      { t: 5, text: A },
      { t: 5, text: B },
      { t: 9, text: C },
    ],
    20,
  );
  const sung = items.filter((i) => i.type === 'line');
  // The two lines at 5 s share one row: see the "same timestamp" tests below.
  assert.deepEqual(sung.map((i) => i.text), [`${A} / ${B}`, C]);
  for (const item of sung) assert.ok(item.fillEnd > item.t);
});

/** Indices findActive returns while the song plays from 0 to `until`, in 10 ms steps. */
function everActive(items, until) {
  const seen = new Set();
  for (let cs = 0; cs <= until * 100; cs++) seen.add(findActive(items, cs / 100));
  return seen;
}

test('lines with the same timestamp become one row that is active and fills', () => {
  const { lines } = parseLrc(`[00:05.00]${C}\n[00:10.00]${A}\n[00:10.00]${B}\n[00:14.00]${C}`);
  const items = buildTimeline(lines, 30);
  const sung = items.filter((i) => i.type === 'line');
  assert.deepEqual(sung.map((i) => i.text), [C, `${A} / ${B}`, C]);
  const pair = sung[1];
  assert.equal(pair.t, 10);
  assert.equal(pair.chars.map((c) => c.g).join(''), pair.text);
  assert.equal(items[findActive(items, 12)], pair);
  assert.ok(pair.fillEnd > 13, 'the pair fills over the room it has, not over a 0.2 s stub');
  const mid = sungCount(pair, filledUnits(pair, 12));
  assert.ok(mid > 0 && mid < pair.chars.length);
});

test('every line item is returned by findActive at some time', () => {
  const lines = [
    { t: 12, text: A },
    { t: 12, text: B }, // same start
    { t: 16, text: C },
    { t: 16.03, text: A }, // too close to tell apart
    { t: 16.04, text: B },
    { t: 20, text: C },
    { t: 20, text: C }, // the same row twice
    { t: 20.3, text: A },
    { t: 50, text: B },
    { t: 50, end: 53, text: C },
    { t: 54, text: A },
  ];
  const items = buildTimeline(lines, 70);
  const seen = everActive(items, 70);
  items.forEach((item, i) => {
    if (item.type === 'line') assert.ok(seen.has(i), `item ${i} ("${item.text}" at ${item.t}) is never active`);
  });
  const texts = items.filter((i) => i.type === 'line').map((i) => i.text);
  assert.deepEqual(texts, [`${A} / ${B}`, `${C} / ${A} / ${B}`, C, A, `${B} / ${C}`, A]);
  // Start times never repeat, and the later end marker of a pair is kept.
  for (let i = 1; i < items.length; i++) assert.ok(items[i].t > items[i - 1].t);
  assert.equal(items.find((i) => i.text === `${B} / ${C}`).fillEnd, 53);
});

test('two lines 0.05 s apart stay two rows, whatever the decimals do', () => {
  assert.ok(10.11 - 10.06 < 0.05, 'the case this is about');
  const rows = (a, b) => buildTimeline([{ t: a, text: A }, { t: b, text: B }], 60).filter((i) => i.type === 'line').length;
  for (let cs = 0; cs < 6000; cs++) assert.equal(rows(cs / 100, (cs + 5) / 100), 2, `${cs / 100} s`);
  assert.equal(rows(10.06, 10.1), 1);
});

test('merged lines keep word times only when both halves have them', () => {
  const both = parseLrc('[00:10.00]<00:10.00>하나 <00:11.00>둘<00:12.00>\n[00:10.00]<00:10.00>셋 <00:11.50>넷<00:13.00>\n[00:14.00]다섯');
  const merged = firstLine(both.lines, 30);
  assert.equal(merged.text, '하나 둘 / 셋 넷');
  assert.equal(merged.chars.map((c) => c.g).join(''), merged.text);
  assert.equal(merged.segs.length, 4);
  assert.equal(merged.fillEnd, 13);
  near(merged.segs[3].to, merged.total, 'the last word ends the row');
  near(filledUnits(merged, 10.5), 1.2, 'the first half still follows its own word times');
  let last = 0;
  for (let cs = 1000; cs <= 1400; cs++) {
    const units = filledUnits(merged, cs / 100);
    assert.ok(units >= last - 1e-9, `the fill never goes back (at ${cs / 100})`);
    last = units;
  }
  near(last, merged.total);

  const mixed = parseLrc(`[00:10.00]<00:10.00>하나 <00:11.00>둘<00:12.00>\n[00:10.00]${C}\n[00:16.00]다섯`);
  const plain = firstLine(mixed.lines, 30);
  assert.equal(plain.text, `하나 둘 / ${C}`);
  assert.equal(plain.segs.length, 1);
});

test('word times without a closing tag still drive the fill before a long gap', () => {
  const { lines } = parseLrc('[00:10.00]<00:10.00>하나 <00:13.00>둘 <00:16.00>셋 <00:19.00>넷\n[00:22.00]다섯 여섯 일곱');
  const items = buildTimeline(lines, 60);
  const item = items.find((i) => i.type === 'line');
  assert.deepEqual(item.segs.map((s) => s.t0), [10, 13, 16, 19]);
  assert.ok(item.fillEnd > 19.2 && item.fillEnd <= 22, `fillEnd ${item.fillEnd}`);
  // 하나␠ = 2.4 units, 둘␠ = 1.4, 셋␠ = 1.4, 넷 = 1
  near(filledUnits(item, 16), 3.8, 'the third word starts at 16 s, not sooner');
  near(filledUnits(item, 17.5), 4.5, 'half of the third word at 17.5 s');
  near(filledUnits(item, 19), 5.2);
  assert.ok(sungCount(item, filledUnits(item, 15)) < item.chars.length);
  // No waiting dots while the line is still being sung.
  assert.equal(items[findActive(items, 16.5)], item);
  assert.ok(!items.some((i) => i.type === 'wait' && i.t > 10), 'no break between the two lines');
});

test('word times without a closing tag: the last word gets its turn before an interlude', () => {
  const { lines } = parseLrc('[00:10.00]<00:10.00>하나 <00:13.00>둘 <00:16.00>셋 <00:19.00>넷\n[00:40.00]다섯 여섯 일곱');
  const items = buildTimeline(lines, 60);
  const item = items.find((i) => i.type === 'line');
  assert.ok(item.fillEnd > 19.2 && item.fillEnd < 24, `fillEnd ${item.fillEnd}`);
  const wait = items.find((i) => i.type === 'wait' && i.end === 40);
  assert.ok(wait && wait.t > item.fillEnd, 'the break starts after the last word');
});

test('an end marker far after a short line does not stretch the fill', () => {
  // The marker sits at the end of the break, 30 s after a line that takes a second or two.
  const { lines } = parseLrc(`[00:05.00]${A}\n[00:10.00]가나다\n[00:40.00]\n[00:41.00]${B}`);
  assert.equal(lines[1].end, 40);
  const items = buildTimeline(lines, 60);
  const short = items.find((i) => i.type === 'line' && i.t === 10);
  assert.ok(short.fillEnd <= 10 + 16 + 8, 'never more than the cap');
  assert.ok(short.fillEnd < 22, `fillEnd ${short.fillEnd}`);
  assert.equal(filledUnits(short, 22), short.total);
  const wait = items.find((i) => i.type === 'wait' && i.end === 41);
  assert.ok(wait && wait.t > short.fillEnd && wait.t < 23, 'the dots wait through the rest');

  // The same marker after the last line of the song.
  const tail = buildTimeline(parseLrc(`[00:05.00]${A}\n[00:10.00]가나다\n[00:40.00]`).lines, 45);
  assert.ok(tail[tail.length - 1].fillEnd < 22);
});

test('a held note marked on purpose keeps its end', () => {
  // 7 s for three syllables: long, but within what a singer does.
  const item = firstLine([{ t: 10, end: 17, text: '가나다' }, { t: 30, text: B }], 60);
  assert.equal(item.fillEnd, 17);
  // With word times the cap counts from the last word, so a long word-timed line is not cut.
  const { lines } = parseLrc('[00:10.00]<00:10.00>하나 <00:16.00>둘 <00:22.00>셋 <00:28.00>넷<00:31.00>\n[00:50.00]다섯');
  const timed = firstLine(lines, 60);
  assert.equal(timed.fillEnd, 31);
  assert.deepEqual(timed.segs.map((s) => s.t0), [10, 16, 22, 28]);
});

test('the fill keeps to the quick pace of the song instead of creeping through a silence', () => {
  // Ten syllables take 2.5 s where one line runs on into the next.
  const text = '가나다라마바사아자차';
  const starts = [10, 12.5, 15, 17.5, 20, 22.5, 25, 31, 41];
  const items = buildTimeline(starts.map((t) => ({ t, text })), 60).filter((i) => i.type === 'line');
  const sung = items.map((i) => i.fillEnd - i.t);
  for (let i = 0; i < 6; i++) assert.ok(sung[i] >= 2.2 && sung[i] <= 2.5, `line ${i + 1} is sung to the next: ${sung[i]}`);
  assert.ok(sung[6] > 2.5 && sung[6] < 4, `6 s of room: ${sung[6]}`);
  assert.ok(sung[7] >= 2.5 && sung[7] < 4.5, `10 s of room: ${sung[7]}`);
  assert.equal(filledUnits(items[7], 36), items[7].total, 'full, and waiting for the next line');
});

test('more room never means less singing, up to where a break begins', () => {
  const text = '가나다라마바사아자차';
  let last = 0;
  for (let room = 1; room <= 7; room += 0.05) {
    const starts = [10, 12.5, 15, 17.5, 20, 22.5, 25, 25 + room];
    const line = buildTimeline(starts.map((t) => ({ t, text })), 60).filter((i) => i.type === 'line')[6];
    const sung = line.fillEnd - line.t;
    assert.ok(sung >= last - 0.02 && sung <= room, `${room} s of room: ${sung} after ${last}`);
    last = sung;
  }
});

test('a guessed end shorter than a break puts no dots over the line', () => {
  const text = '가나다라마바사아자차';
  const starts = [10, 12.5, 15, 17.5, 20, 22.5, 25, 31];
  const items = buildTimeline(starts.map((t) => ({ t, text })), 40);
  assert.deepEqual(items.map((i) => i.type), ['wait', ...starts.map(() => 'line')]);
  // The same line with its end marked has nothing to guess, and the dots come.
  const marked = buildTimeline(starts.map((t) => ({ t, text, end: t === 25 ? 25.5 : null })), 40);
  assert.equal(marked.filter((i) => i.type === 'wait').length, 1, '5.5 s are no interlude yet');
  const longer = buildTimeline(starts.map((t) => ({ t: t === 31 ? 33 : t, text, end: t === 25 ? 26 : null })), 40);
  assert.equal(longer.filter((i) => i.type === 'wait').length, 2);
});

test('times without words: split, joined and dropped lines come back, changed words do not', () => {
  const words = [{ text: A }, { text: B }, { text: A }, { text: C }];
  const lines = [
    { t: 1, end: 2, text: '하나 둘' },
    { t: 3, end: null, text: '셋 넷 다섯' },
    { t: 5, end: 6, text: A }, // the second time, after a stretch that was left out
    { t: 8, end: null, text: C },
  ];
  const bare = withoutWords(lines, words);
  assert.ok(bare.lines.every((l) => /^#\d+\+\d+$/.test(l.text)));
  const file = parseLrc(serializeLrc(bare.lines, { letters: bare.letters }));
  assert.ok(isWordless(file));
  const back = withWords(file, words);
  assert.deepEqual(back.map((l) => [l.t, l.end, l.text]), lines.map((l) => [l.t, l.end, l.text]));

  assert.equal(withoutWords([{ t: 1, end: null, text: '하나 두울' }], words), null);
  assert.equal(withoutWords([], words), null);
  assert.equal(withWords(file, [...words, { text: B }]), null, 'made for other words');
  assert.equal(withWords({ ...file, lines: [{ t: 1, end: null, text: '#30+99' }] }, words), null, 'past the end');
  assert.equal(isWordless(parseLrc(`[00:01.00]#0+3\n[00:02.00]${A}`)), false, 'a hashtag in real lyrics');
  assert.equal(isWordless(parseLrc('')), false);
});
