import test from 'node:test';
import assert from 'node:assert/strict';
import {
  videoIdFrom,
  slugify,
  chooseId,
  splitInstrumental,
  parseTopicDescription,
  formatRegistry,
  pickLrclibHit,
  parseArgs,
} from '../tools/add-song.mjs';

test('videoIdFrom reads the id out of every common YouTube address', () => {
  const id = 'abcDEF12_-x';
  assert.equal(videoIdFrom(id), id);
  assert.equal(videoIdFrom(`https://www.youtube.com/watch?v=${id}`), id);
  assert.equal(videoIdFrom(`https://www.youtube.com/watch?v=${id}&list=RDxyz&index=3`), id);
  assert.equal(videoIdFrom(`https://youtu.be/${id}?si=share`), id);
  assert.equal(videoIdFrom(`https://music.youtube.com/watch?v=${id}`), id);
  assert.equal(videoIdFrom(`https://m.youtube.com/watch?v=${id}`), id);
  assert.equal(videoIdFrom(`https://www.youtube.com/embed/${id}`), id);
  assert.equal(videoIdFrom(`https://www.youtube.com/shorts/${id}`), id);
  assert.equal(videoIdFrom(`  https://youtu.be/${id}  `), id);
});

test('videoIdFrom rejects other sites and malformed ids', () => {
  assert.equal(videoIdFrom('https://example.com/watch?v=abcDEF12_-x'), null);
  assert.equal(videoIdFrom('https://www.youtube.com/watch?v=short'), null);
  assert.equal(videoIdFrom('https://www.youtube.com/playlist?list=PL123'), null);
  assert.equal(videoIdFrom('not a url'), null);
  assert.equal(videoIdFrom(''), null);
  assert.equal(videoIdFrom(undefined), null);
});

test('slugify makes a link-safe id from Latin titles and gives up on others', () => {
  assert.equal(slugify('Small Stage, Big Night!'), 'small-stage-big-night');
  assert.equal(slugify('  Café del Mar  '), 'cafe-del-mar');
  assert.equal(slugify('한글 제목'), '');
  assert.equal(slugify('!'), '');
  assert.ok(slugify('a'.repeat(80)).length <= 48);
  assert.ok(!slugify(`${'word '.repeat(12)}`).endsWith('-'));
});

test('splitInstrumental recognises the usual instrumental suffixes', () => {
  assert.deepEqual(splitInstrumental('작은 노래 Instrumental'), { title: '작은 노래', instrumental: true });
  assert.deepEqual(splitInstrumental('작은 노래 (Inst.)'), { title: '작은 노래', instrumental: true });
  assert.deepEqual(splitInstrumental('작은 노래 [MR]'), { title: '작은 노래', instrumental: true });
  assert.deepEqual(splitInstrumental('작은 노래 (Off Vocal)'), { title: '작은 노래', instrumental: true });
  assert.deepEqual(splitInstrumental('작은 노래'), { title: '작은 노래', instrumental: false });
  assert.deepEqual(splitInstrumental('작은 노래 반주'), { title: '작은 노래', instrumental: true });
  assert.deepEqual(splitInstrumental('Small Song MR'), { title: 'Small Song', instrumental: true });
  assert.deepEqual(splitInstrumental('Small Song (Karaoke Ver.)'), { title: 'Small Song', instrumental: true });
});

test('splitInstrumental leaves words that merely end like a suffix alone', () => {
  for (const title of ['Against', 'Up Against', 'Premr', 'Summer', 'Charm', '작은 동반주', '동반주']) {
    assert.deepEqual(splitInstrumental(title), { title, instrumental: false }, title);
  }
});

test('splitInstrumental does not take a title that is only the keyword for a label', () => {
  for (const title of ['Karaoke', 'Instrumental', '(MR)', '반주', '- Instrumental']) {
    assert.deepEqual(splitInstrumental(title), { title, instrumental: false }, title);
  }
});

test('splitInstrumental drops the separator left in front of the suffix', () => {
  assert.deepEqual(splitInstrumental('Small Song - Instrumental'), { title: 'Small Song', instrumental: true });
  assert.deepEqual(splitInstrumental('Small Song – MR'), { title: 'Small Song', instrumental: true });
  assert.deepEqual(splitInstrumental('작은 노래 | 반주'), { title: '작은 노래', instrumental: true });
  assert.deepEqual(splitInstrumental('Small Song: Inst.'), { title: 'Small Song', instrumental: true });
  // A hyphen inside the title stays.
  assert.deepEqual(splitInstrumental('Small-Song (MR)'), { title: 'Small-Song', instrumental: true });
});

test('splitInstrumental is only a guess, and --vocal overrules it', () => {
  // "Mr" standing alone still reads as a label: this is the case the flag is for.
  assert.deepEqual(splitInstrumental('Dear Mr'), { title: 'Dear', instrumental: true });
  assert.deepEqual(splitInstrumental('Dear Mr', { vocal: true }), { title: 'Dear Mr', instrumental: false });
  assert.deepEqual(splitInstrumental('  작은 노래 반주 ', { vocal: true }), { title: '작은 노래 반주', instrumental: false });
  assert.deepEqual(splitInstrumental('Small Song', { vocal: true }), { title: 'Small Song', instrumental: false });
});

test('chooseId makes the id from an all-Latin title', () => {
  const videoId = 'abcDEF12_-x';
  assert.deepEqual(chooseId({ title: 'Small Stage, Big Night!', videoId }), { id: 'small-stage-big-night', fromVideo: false });
  assert.deepEqual(chooseId({ title: 'Café del Mar 2', videoId }), { id: 'cafe-del-mar-2', fromVideo: false });
  // The same title typed with a combining accent.
  assert.deepEqual(chooseId({ title: 'Cafe\u0301 del Mar 2', videoId }), { id: 'cafe-del-mar-2', fromVideo: false });
});

test('chooseId does not build the id from the Latin scraps of a Hangul title', () => {
  const videoId = 'abcDEF12_-x';
  for (const title of ['작은 노래 (Live)', 'Love 사랑', '사랑 2', '한글 제목', '作った歌 (Remix)', '!', '']) {
    assert.deepEqual(chooseId({ title, videoId }), { id: videoId, fromVideo: true }, title);
  }
});

test('chooseId prefixes a video id that cannot start a song id', () => {
  assert.deepEqual(chooseId({ title: '한글 제목', videoId: '-abcDEF1234' }), { id: 's-abcDEF1234', fromVideo: true });
  assert.deepEqual(chooseId({ title: '한글 제목', videoId: '_abcDEF1234' }), { id: 's_abcDEF1234', fromVideo: true });
});

test('chooseId keeps a valid --id as it is and refuses an invalid one', () => {
  const videoId = 'abcDEF12_-x';
  assert.deepEqual(chooseId({ flagId: 'my-song_2', title: 'Small Song', videoId }), { id: 'my-song_2', fromVideo: false });
  assert.deepEqual(chooseId({ flagId: 'My-Song', title: '한글 제목', videoId }), { id: 'My-Song', fromVideo: false });
  for (const flagId of ['내 노래', 'my song', 'a.v2', '-song', '_song', '', 'a/b', 'a'.repeat(65)]) {
    assert.throws(() => chooseId({ flagId, title: 'Small Song', videoId }), /--id 는 영문, 숫자, -, _ 만 쓸 수 있어요/, JSON.stringify(flagId));
  }
});

test('parseArgs reads --vocal and --dry-run as switches and the rest with a value', () => {
  assert.deepEqual(parseArgs(['--vocal', 'abcDEF12_-x', '--id', 'my-song', '--dry-run']), {
    urls: ['abcDEF12_-x'],
    flags: { vocal: true, id: 'my-song', dryRun: true },
  });
  assert.deepEqual(parseArgs(['abcDEF12_-x']), { urls: ['abcDEF12_-x'], flags: {} });
  assert.throws(() => parseArgs(['abcDEF12_-x', '--id']), /--id 뒤에 값이 필요해요/);
});

test('pickLrclibHit links a search result only when its length matches the video', () => {
  const records = [
    { id: 1, trackName: 'Small Song', artistName: 'Someone', duration: 301, syncedLyrics: '[00:01.00] placeholder' },
    { id: 2, trackName: 'Small Song', artistName: 'Someone', duration: 200, syncedLyrics: null, plainLyrics: 'placeholder' },
    { id: 3, trackName: 'Small Song', artistName: 'Someone', duration: 201.4, syncedLyrics: '[00:01.00] placeholder' },
  ];
  assert.deepEqual(pickLrclibHit(records, 200), { id: 3, candidate: null });
  assert.deepEqual(pickLrclibHit(records, 250), { id: null, candidate: null });
  assert.deepEqual(pickLrclibHit([], 200), { id: null, candidate: null });
});

test('pickLrclibHit never links a result when the length of the video is unknown', () => {
  const records = [
    { id: 2, trackName: 'Small Song', artistName: 'Someone', duration: 200, syncedLyrics: null },
    { id: 1, trackName: 'Small Song (Live)', artistName: 'Someone', duration: 301, syncedLyrics: '[00:01.00] placeholder' },
    { id: 3, trackName: 'Small Song', artistName: 'Someone', duration: 201, syncedLyrics: '[00:01.00] placeholder' },
  ];
  // The first synced record is only shown to the owner, who can pass --lrclib.
  assert.deepEqual(pickLrclibHit(records, 0), {
    id: null,
    candidate: { id: 1, trackName: 'Small Song (Live)', artistName: 'Someone', duration: 301 },
  });
  assert.deepEqual(pickLrclibHit([records[0]], 0), { id: null, candidate: null });
  assert.deepEqual(pickLrclibHit(null, 0), { id: null, candidate: null });
  assert.deepEqual(pickLrclibHit({ message: 'not a list' }, 0), { id: null, candidate: null });
});

test('parseTopicDescription reads the credit block of an auto-generated video', () => {
  const description = [
    'Provided to YouTube by Example Distribution',
    '',
    '예시 노래 · 예시 가수 · 다른 가수',
    '',
    '예시 앨범',
    '',
    '℗ Example Records',
    '',
    'Released on: 2025-03-04',
    '',
    'Lyricist: 작사가 하나',
    'Composer: 작곡가 하나',
    'Composer: 작곡가 둘',
    'Arranger: 편곡가 하나',
    '',
    'Auto-generated by YouTube.',
  ].join('\n');
  assert.deepEqual(parseTopicDescription(description), {
    title: '예시 노래',
    artist: '예시 가수, 다른 가수',
    album: '예시 앨범',
    released: '2025-03-04',
    credits: { lyricist: '작사가 하나', composer: '작곡가 하나, 작곡가 둘', arranger: '편곡가 하나' },
  });
});

test('parseTopicDescription ignores ordinary video descriptions', () => {
  assert.equal(parseTopicDescription('오늘 올린 커버 영상입니다.\n구독과 좋아요!'), null);
  assert.equal(parseTopicDescription(''), null);
  assert.equal(parseTopicDescription(undefined), null);
});

test('formatRegistry keeps the file compact, valid and stable', () => {
  const registry = {
    site: { name: '무대', theme: 'aura' },
    songs: [
      { id: 'one', title: '첫 곡', artist: '가수', duration: 120, tracks: { mr: 'aaaaaaaaaaa', vocal: 'bbbbbbbbbbb' }, credits: { lyricist: '누구' } },
      { id: 'two', title: 'Say "hi"', artist: '가수', tracks: { vocal: 'ccccccccccc' }, lrclib: 12 },
    ],
  };
  const text = formatRegistry(registry);
  assert.deepEqual(JSON.parse(text), registry);
  assert.equal(formatRegistry(JSON.parse(text)), text);
  assert.ok(text.includes('"tracks": { "mr": "aaaaaaaaaaa", "vocal": "bbbbbbbbbbb" }'));
  assert.ok(text.endsWith('}\n'));
  assert.deepEqual(JSON.parse(formatRegistry({ site: {}, songs: [] })), { site: {}, songs: [] });
});
