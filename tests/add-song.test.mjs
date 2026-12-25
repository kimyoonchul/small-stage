import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  videoIdFrom,
  slugify,
  chooseId,
  splitInstrumental,
  parseTopicDescription,
  formatRegistry,
  pickLrclibHit,
  parseArgs,
  parseRegistry,
  refuseClash,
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
    assert.throws(() => chooseId({ flagId, title: 'Small Song', videoId }), /--id에는 영문, 숫자, -, _ 만 쓸 수 있어요/, JSON.stringify(flagId));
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

test('parseArgs refuses what it does not know instead of going on without it', () => {
  assert.throws(() => parseArgs(['abcDEF12_-x', '--dryrun', '--vocal']), /알 수 없는 옵션이에요: --dryrun/);
  assert.throws(() => parseArgs(['abcDEF12_-x', '--mr=abcDEF12_-y', '--dry-run']), /알 수 없는 옵션이에요: --mr=/);
  assert.throws(() => parseArgs(['abcDEF12_-x', '-n']), /알 수 없는 옵션이에요: -n/);
  assert.throws(() => parseArgs(['abcDEF12_-x', '--title', '--dry-run']), /--title 뒤에 값이 필요해요/);
  assert.throws(() => parseArgs(['abcDEF12_-x', '--mr', '--id', 'my-song']), /--mr 뒤에 값이 필요해요/);
  // A video id may begin with dashes.
  assert.deepEqual(parseArgs(['--abcdefghi', '--mr', '-abcdefghij']), { urls: ['--abcdefghi'], flags: { mr: '-abcdefghij' } });
});

test('parseRegistry reads a hand-edited list and names the file when it cannot', () => {
  assert.deepEqual(parseRegistry('\uFEFF{ "songs": [] }'), { songs: [] }, 'a byte order mark is no error');
  assert.deepEqual(parseRegistry('{ "site": {} }'), { site: {}, songs: [] });
  assert.throws(() => parseRegistry('{ "songs": [ {}, ] }'), /data\/songs\.json을 읽지 못했어요/);
  assert.throws(() => parseRegistry('null'), /모양이 달라요/);
});

test('refuseClash tells a video that is in the list from an id that is taken', () => {
  const songs = [{ id: 'small-song', title: 'Small Song', tracks: { vocal: 'aaaaaaaaaaa' } }];
  assert.doesNotThrow(() => refuseClash(songs, { id: 'other', tracks: { vocal: 'bbbbbbbbbbb' } }));
  assert.throws(
    () => refuseClash(songs, { id: 'small-song', tracks: { vocal: 'bbbbbbbbbbb' } }),
    /이미 다른 곡이 쓰는 id예요: "small-song" \("Small Song"\).*--id/,
  );
  // Another --id would not help here, so it is not suggested; the way to add an MR is.
  const again = { id: 'other', tracks: { mr: 'ccccccccccc', vocal: 'aaaaaaaaaaa' } };
  assert.throws(
    () => refuseClash(songs, again),
    (err) => /이미 목록에 있어요: "Small Song"/.test(err.message) && /"mr": "ccccccccccc"/.test(err.message) && !/--id/.test(err.message),
  );
  assert.throws(
    () => refuseClash(songs, { id: 'other', tracks: { vocal: 'aaaaaaaaaaa' } }),
    (err) => !/"mr"/.test(err.message) && !/lrclib/.test(err.message),
  );
  // The same for synced lyrics found on LRCLIB after the song was added.
  const later = { id: 'other', lrclib: 7, tracks: { vocal: 'aaaaaaaaaaa' } };
  assert.throws(() => refuseClash(songs, later), /data\/songs\.json에서 이 곡에 "lrclib": 7 항목을/);
  assert.throws(() => refuseClash([{ ...songs[0], lrclib: 5 }], later), (err) => !/lrclib/.test(err.message));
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

/* ---------- the whole tool, on a copy of the site and with the network replaced ---------- */

const SITE = fileURLToPath(new URL('../', import.meta.url));
const NETWORK = `
globalThis.fetch = async (address) => {
  const url = new URL(String(address));
  const id = /v=([\\w-]{11})/.exec(decodeURIComponent(url.search))?.[1];
  if (url.hostname === 'lrclib.net') {
    if (url.pathname === '/api/get/7') return { ok: true, status: 200, json: async () => ({ id: 7, duration: 200, syncedLyrics: '[00:01.00] placeholder' }) };
    if (url.pathname === '/api/get/8') return { ok: true, status: 200, json: async () => ({ id: 8, duration: 200, syncedLyrics: null }) };
    if (url.pathname === '/api/get/9') throw new TypeError('fetch failed');
    return { ok: false, status: 404 };
  }
  if (url.hostname !== 'www.youtube.com') throw new Error('unexpected request: ' + url);
  const title = id === 'INSTRUM0000' ? '[KARAOKE] Filler Song' : 'Filler Song';
  if (url.pathname === '/oembed') return { ok: true, status: 200, json: async () => ({ title, author_name: 'Tester' }) };
  return { ok: true, status: 200, text: async () => '"lengthSeconds":"200","playableInEmbed":' + (id !== 'NOEMBED0000') };
};`;

/** A list of their own: these tests must not depend on the songs the site has today. */
const LIST = formatRegistry({
  site: { name: '작은 무대', wordmark: 'small stage', theme: 'butter' },
  songs: [{ id: 'first-song', title: '연습 노래', artist: '연습 가수', duration: 190, tracks: { vocal: 'FIRSTSONG01' } }],
});

const copies = [];
after(() => copies.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function siteCopy() {
  const dir = mkdtempSync(join(tmpdir(), 'add-song-'));
  copies.push(dir);
  cpSync(join(SITE, 'tools'), join(dir, 'tools'), { recursive: true });
  mkdirSync(join(dir, 'data'));
  writeFileSync(join(dir, 'data', 'songs.json'), LIST);
  writeFileSync(join(dir, 'network.mjs'), NETWORK);
  return dir;
}

/** Runs the tool there. Returns its exit code, what it printed, and the songs it added. */
function run(args, { dir = siteCopy(), script = join(dir, 'tools', 'add-song.mjs') } = {}) {
  const list = join(dir, 'data', 'songs.json');
  const before = readFileSync(list, 'utf8');
  let code = 0;
  let printed = '';
  try {
    const node = ['--import', pathToFileURL(join(dir, 'network.mjs')).href, script, ...args];
    printed = execFileSync(process.execPath, node, { encoding: 'utf8', stdio: 'pipe' });
  } catch (err) {
    code = err.status;
    printed = err.stdout + err.stderr;
  }
  const after = readFileSync(list, 'utf8');
  if (after === before) return { code, printed, written: false, added: [] };
  return { code, printed, written: true, added: JSON.parse(after).songs.slice(parseRegistry(before).songs.length) };
}

test('add-song writes a new song, and only then', () => {
  const plain = run(['NEWSONG0000']);
  assert.equal(plain.code, 0, plain.printed);
  assert.deepEqual(plain.added, [
    { id: 'filler-song', title: 'Filler Song', artist: 'Tester', duration: 200, tracks: { vocal: 'NEWSONG0000' } },
  ]);
  const both = run(['NEWSONG0000', '--mr', 'https://youtu.be/NEWSONG0001', '--id', 'mine']);
  assert.deepEqual([both.added[0].id, both.added[0].tracks], ['mine', { mr: 'NEWSONG0001', vocal: 'NEWSONG0000' }]);

  for (const args of [['NEWSONG0000', '--dry-run'], ['NEWSONG0000', '--dryrun', '--vocal'], ['NOEMBED0000'], [], ['--help']]) {
    const result = run(args);
    assert.equal(result.written, false, args.join(' '));
    assert.equal(result.code, args.includes('--dry-run') || args.includes('--help') ? 0 : 1, args.join(' '));
  }
});

test('add-song: an instrumental alone is stored as the MR, whatever its title looks like', () => {
  const guessed = run(['INSTRUM0000']);
  assert.deepEqual(guessed.added[0].tracks, { vocal: 'INSTRUM0000' }, 'this title is not one the guess knows');
  const told = run(['--mr', 'INSTRUM0000', '--title', 'Filler Song']);
  assert.equal(told.code, 0, told.printed);
  assert.deepEqual([told.added[0].title, told.added[0].tracks], ['Filler Song', { mr: 'INSTRUM0000' }]);
  assert.equal(run(['--mr', 'INSTRUM0000', '--vocal']).written, false);
  const same = run(['NEWSONG0000', '--mr', 'https://youtu.be/NEWSONG0000']);
  assert.deepEqual([same.code, same.written], [1, false]);
  assert.match(same.printed, /같은 영상/);
});

test('add-song: a song in the list is refused with advice that helps', () => {
  const dir = siteCopy();
  const again = run(['FIRSTSONG01', '--mr', 'NEWSONG0001', '--id', 'other'], { dir });
  assert.deepEqual([again.code, again.written], [1, false]);
  assert.match(again.printed, /"mr": "NEWSONG0001"/);
  const later = run(['FIRSTSONG01', '--id', 'other', '--lrclib', '7'], { dir });
  assert.deepEqual([later.code, later.written], [1, false]);
  assert.match(later.printed, /"lrclib": 7/);
  const taken = run(['NEWSONG0000', '--id', 'first-song'], { dir });
  assert.deepEqual([taken.code, taken.written], [1, false]);
  assert.match(taken.printed, /이미 다른 곡이 쓰는 id/);
});

test('add-song: --lrclib says what is wrong with the record', () => {
  assert.equal(run(['NEWSONG0000', '--lrclib', '7']).added[0].lrclib, 7);
  for (const [number, says] of [['404', /404번 기록이 없어요/], ['8', /싱크 가사가 들어 있지 않아요/], ['9', /연결할 수 없어서/], ['x', /숫자로/]]) {
    const result = run(['NEWSONG0000', '--lrclib', number]);
    assert.deepEqual([result.code, result.written], [1, false], number);
    assert.match(result.printed, says);
  }
});

test('add-song: a list saved by hand is read, or the broken file is named before anything is looked up', () => {
  const dir = siteCopy();
  const list = join(dir, 'data', 'songs.json');
  const good = readFileSync(list, 'utf8');
  writeFileSync(list, `\uFEFF${good}`);
  assert.equal(run(['NEWSONG0000'], { dir }).added.length, 1);
  writeFileSync(list, good.replace(/\]\s*\}\s*$/, ', ] }'));
  const broken = run(['NEWSONG0000'], { dir });
  assert.deepEqual([broken.code, broken.written], [1, false]);
  assert.match(broken.printed, /data\/songs\.json을 읽지 못했어요/);
});

test('add-song runs through a linked folder too', (t) => {
  const dir = siteCopy();
  const link = `${dir}-link`;
  try {
    symlinkSync(dir, link, 'junction');
  } catch {
    t.skip('no links here');
    return;
  }
  copies.unshift(link);
  const result = run(['--help'], { dir, script: join(link, 'tools', 'add-song.mjs') });
  assert.equal(result.code, 0);
  assert.match(result.printed, /사용법/);
});
