// node --test "tests/*.test.mjs"
// js/songs.js against a stub fetch and a stub localStorage: which lyrics load, and what a
// failed request looks like next to a song that simply has none.
import test from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

/** What the next requests get, by kind of URL. Each is a function (url, init) => response or a throw. */
const routes = { file: null, lrclib: null, registry: null };
const requests = [];

const reply = (status, body = '') => () => {
  const res = { ok: status >= 200 && status < 300, status, bodyRead: false };
  res.text = async () => ((res.bodyRead = true), body);
  res.json = async () => ((res.bodyRead = true), JSON.parse(body));
  return res;
};
const networkError = () => () => {
  throw new TypeError('Failed to fetch');
};
/** Never answers; rejects only when the caller's abort signal fires. */
const hang = () => (url, init) =>
  new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
  });

globalThis.fetch = async (url, init = {}) => {
  const kind = String(url).includes('lrclib.net') ? 'lrclib' : String(url).startsWith('lyrics/') ? 'file' : 'registry';
  const entry = { url: String(url), kind, method: init.method || 'GET', cache: init.cache, signal: init.signal, response: null };
  requests.push(entry);
  if (!routes[kind]) throw new Error(`unexpected request: ${url}`);
  entry.response = await routes[kind](url, init);
  return entry.response;
};

const songs = await import('../js/songs.js');
const { parseLrc, serializeLrc, withoutWords } = await import('../js/lrc.js');
const { loadLyrics, loadPublishedLyrics, hasPublishedLyrics, loadRegistry, saveDraft, coverUrl } = songs;

// Placeholder lines written for these tests (not from any song).
const LRC = '[00:05.00]자리 채움 첫 줄\n[00:10.00]자리 채움 둘째 줄\n';
const OTHER_LRC = '[00:07.00]파일에 든 자리 채움 줄\n';
const record = (fields) => JSON.stringify({ id: 111, trackName: '자리 채움', ...fields });

const remote = { id: 'remote-song', lrclib: 111, tracks: { vocal: 'AAAAAAAAAAA' } };
const local = { id: 'local-song', lrclib: null, tracks: { vocal: 'BBBBBBBBBBB' } };

const NONE = { source: null, meta: {}, lines: [] };
const FAILED = { source: null, meta: {}, lines: [], failed: true };
const TIMEOUT = 8000;

function reset(next = {}) {
  mem.clear();
  requests.length = 0;
  Object.assign(routes, { file: reply(404, 'not found'), lrclib: null, registry: null }, next);
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Lets pending requests start, then moves the mocked clock. */
async function tick(t, ms) {
  await settle();
  t.mock.timers.tick(ms);
  await settle();
}

async function isPending(promise) {
  const marker = Symbol('pending');
  return (await Promise.race([promise, settle().then(() => marker)])) === marker;
}

test('a missing file and no LRCLIB id: there are no lyrics', async () => {
  reset();
  const result = await loadLyrics(local);
  assert.deepEqual(result, NONE);
  assert.ok(!('failed' in result));
  assert.equal(await loadPublishedLyrics(local), null);
  assert.deepEqual(requests.map((r) => [r.url, r.method, r.cache]), [
    ['lyrics/local-song.lrc', 'GET', 'no-cache'],
    ['lyrics/local-song.lrc', 'GET', 'no-cache'],
  ]);
});

test('LRCLIB answers 404, or has a record without synced lyrics: there are no lyrics', async () => {
  const absent = {
    'HTTP 404': reply(404, '{"code":404,"name":"TrackNotFound"}'),
    'no syncedLyrics': reply(200, record({ syncedLyrics: null, plainLyrics: '자리 채움 줄' })),
    'empty syncedLyrics': reply(200, record({ syncedLyrics: '' })),
    'instrumental': reply(200, record({ instrumental: true })),
  };
  for (const [label, lrclib] of Object.entries(absent)) {
    reset({ lrclib });
    assert.deepEqual(await loadLyrics(remote), NONE, label);
    assert.equal(await loadPublishedLyrics(remote), null, label);
  }
});

test('LRCLIB cannot be reached: failed, not "no lyrics"', async () => {
  const broken = {
    'HTTP 500': reply(500, 'oops'),
    'HTTP 503': reply(503),
    'HTTP 429': reply(429, 'slow down'),
    'HTTP 403': reply(403, '<html>this address is blocked here</html>'),
    'HTTP 400': reply(400),
    'network error': networkError(),
    'not JSON': reply(200, '<html>sign in to this network</html>'),
    'an empty answer': reply(200, ''),
  };
  for (const [label, lrclib] of Object.entries(broken)) {
    reset({ lrclib });
    assert.deepEqual(await loadLyrics(remote), FAILED, label);
    assert.deepEqual(await loadPublishedLyrics(remote), FAILED, label);
  }
});

test('LRCLIB never answers: failed after the 8 s timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  reset({ lrclib: hang() });
  const pending = loadLyrics(remote);
  await tick(t, TIMEOUT - 1);
  assert.equal(await isPending(pending), true, 'still waiting just before the timeout');
  await tick(t, 1);
  assert.deepEqual(await pending, FAILED);
  assert.equal(requests.at(-1).signal.aborted, true, 'the request was given up');
});

test('the published file cannot be reached: failed', async (t) => {
  for (const [label, file] of Object.entries({ 'HTTP 500': reply(500), 'HTTP 429': reply(429), 'network error': networkError() })) {
    reset({ file });
    assert.deepEqual(await loadLyrics(local), FAILED, label);
    assert.deepEqual(await loadPublishedLyrics(local), FAILED, label);
  }

  t.mock.timers.enable({ apis: ['setTimeout'] });
  reset({ file: hang() });
  const pending = loadLyrics(local);
  await tick(t, TIMEOUT - 1);
  assert.equal(await isPending(pending), true);
  await tick(t, 1);
  assert.deepEqual(await pending, FAILED);
});

test('a file that fails does not hide lyrics LRCLIB has, and a missing file does not excuse a failed LRCLIB', async () => {
  reset({ file: reply(500), lrclib: reply(200, record({ syncedLyrics: LRC })) });
  const result = await loadLyrics(remote);
  assert.equal(result.source, 'lrclib');
  assert.equal(result.lines.length, 2);
  assert.ok(!('failed' in result));

  reset({ file: reply(500), lrclib: reply(404) });
  assert.deepEqual(await loadLyrics(remote), FAILED, 'the file may well exist');
});

test('lyrics that load keep their shape, and the file comes before LRCLIB', async () => {
  reset({ lrclib: reply(200, record({ syncedLyrics: `[ti:자리 채움]\n${LRC}` })) });
  const fromRemote = await loadLyrics(remote);
  assert.deepEqual(Object.keys(fromRemote).sort(), ['lines', 'meta', 'ownTimes', 'source', 'words']);
  assert.equal(fromRemote.source, 'lrclib');
  assert.equal(fromRemote.meta.ti, '자리 채움');
  assert.deepEqual(fromRemote.lines.map((l) => l.t), [5, 10]);
  assert.deepEqual(await loadPublishedLyrics(remote), fromRemote);

  reset({ file: reply(200, OTHER_LRC), lrclib: reply(200, record({ syncedLyrics: LRC })) });
  const fromFile = await loadLyrics(remote);
  assert.equal(fromFile.source, 'file');
  assert.deepEqual(fromFile.lines.map((l) => l.t), [7]);
  assert.deepEqual(requests.map((r) => r.kind), ['file'], 'LRCLIB is not asked when the file has lyrics');
});

test('a file of times without words gives its times to the LRCLIB lyrics', async (t) => {
  const complaints = t.mock.method(console, 'warn', () => {});
  const words = parseLrc(LRC).lines;
  const own = [
    { t: 5.2, end: 7, text: '자리 채움' }, // the first line in two halves
    { t: 7.5, end: 8, text: '첫 줄' },
    { t: 10.3, end: 12, text: '자리 채움 둘째 줄' },
  ];
  const bare = withoutWords(own, words);
  const file = serializeLrc(bare.lines, { letters: bare.letters });
  assert.doesNotMatch(file, /자리|채움|줄/, 'no word of the lyrics is in the file');

  reset({ file: reply(200, file), lrclib: reply(200, record({ syncedLyrics: LRC })) });
  const result = await loadLyrics(remote);
  assert.equal(result.source, 'lrclib');
  assert.equal(result.ownTimes, true);
  assert.deepEqual(result.lines.map(({ t, end, text }) => ({ t, end, text })), own);
  assert.deepEqual(result.words.map((l) => l.text), ['자리 채움 첫 줄', '자리 채움 둘째 줄'], 'the lines as LRCLIB has them');
  assert.equal(complaints.mock.callCount(), 0);

  // LRCLIB has other words by now: its own times are the ones that fit them.
  reset({ file: reply(200, file), lrclib: reply(200, record({ syncedLyrics: LRC.replace('둘째', '셋째') })) });
  const changed = await loadLyrics(remote);
  assert.equal(changed.ownTimes, false);
  assert.deepEqual(changed.lines.map((l) => l.t), [5, 10]);
  assert.equal(complaints.mock.callCount(), 1);

  // Without LRCLIB there are no words, and "#0+4" must never be shown as some.
  reset({ file: reply(200, file), lrclib: networkError() });
  assert.deepEqual(await loadLyrics(remote), FAILED);
  reset({ file: reply(200, file) });
  assert.deepEqual(await loadLyrics(local), NONE);
});

test('a cached LRCLIB copy still wins: fresh without a request, old when LRCLIB fails', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  reset({ lrclib: reply(200, record({ syncedLyrics: LRC })) });
  const first = await loadLyrics(remote);
  assert.equal(first.lines.length, 2);

  // A day later: the copy is fresh, LRCLIB is not asked at all.
  t.mock.timers.setTime(Date.UTC(2026, 0, 2));
  requests.length = 0;
  routes.lrclib = null;
  assert.deepEqual(await loadLyrics(remote), first);
  assert.deepEqual(requests.map((r) => r.kind), ['file']);

  // Eight days later the copy is old. Whatever goes wrong with LRCLIB, the copy is shown.
  t.mock.timers.setTime(Date.UTC(2026, 0, 9));
  for (const lrclib of [reply(500), reply(429), reply(403), networkError(), reply(200, 'not json')]) {
    requests.length = 0;
    routes.lrclib = lrclib;
    const result = await loadLyrics(remote);
    assert.deepEqual(result, first);
    assert.ok(!('failed' in result));
    assert.deepEqual(requests.map((r) => r.kind), ['file', 'lrclib'], 'it did try LRCLIB again');
    assert.deepEqual(await loadPublishedLyrics(remote), first);
  }

  // The old copy also covers a file request that failed.
  routes.file = reply(503);
  routes.lrclib = networkError();
  assert.deepEqual(await loadLyrics(remote), first);
});

test('an old copy goes once LRCLIB itself says that it has no timed lyrics any more', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const gone = {
    'HTTP 404': reply(404, '{"code":404}'),
    'HTTP 410': reply(410),
    'the timed lyrics were taken out': reply(200, record({ syncedLyrics: null })),
  };
  for (const [label, lrclib] of Object.entries(gone)) {
    t.mock.timers.setTime(Date.UTC(2026, 0, 1));
    reset({ lrclib: reply(200, record({ syncedLyrics: LRC })) });
    assert.equal((await loadLyrics(remote)).lines.length, 2, label);
    assert.ok(mem.has('smallstage:lrclib:111'), label);

    t.mock.timers.setTime(Date.UTC(2026, 0, 9));
    routes.lrclib = lrclib;
    assert.deepEqual(await loadLyrics(remote), NONE, label);
    assert.ok(!mem.has('smallstage:lrclib:111'), `${label}: the copy is removed, not only passed over`);
    // Were LRCLIB to fail after that, there is nothing left to fall back on.
    routes.lrclib = networkError();
    assert.deepEqual(await loadLyrics(remote), FAILED, label);
  }
});

test('an LRCLIB answer far too long for a song is neither drawn nor kept', async () => {
  const flood = Array.from({ length: 6000 }, (_, i) => `[00:05.00]자리 채움 ${i}`).join('\n');
  assert.ok(flood.length > 100000);
  reset({ lrclib: reply(200, record({ syncedLyrics: flood })) });
  assert.deepEqual(await loadLyrics(remote), NONE);
  assert.equal(mem.size, 0, 'nothing of it is stored in the browser');

  // A short answer can ask for as much: every time stamp in front of a row draws the row again.
  const stamps = Array.from({ length: 400 }, (_, i) => `[${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.00]`);
  const dense = `${stamps.join('')}${'자리 채움 '.repeat(1600)}`;
  assert.ok(dense.length < 14000);
  reset({ lrclib: reply(200, record({ syncedLyrics: dense })) });
  assert.deepEqual(await loadLyrics(remote), NONE);
  assert.equal(mem.size, 0);
  reset({ lrclib: reply(500) });
  mem.set('smallstage:lrclib:' + remote.lrclib, JSON.stringify({ at: Date.now(), lrc: dense }));
  assert.deepEqual(await loadLyrics(remote), FAILED, 'nor is a copy that got into the browser earlier');
});

test('a draft on this device is shown when the published lyrics cannot be loaded', async () => {
  reset({ lrclib: reply(500) });
  assert.equal(saveDraft(remote.id, [{ text: '자리 채움 초안 줄', t: 3, end: null }, { text: '아직 안 맞춘 줄', t: null, end: null }]), true);
  const result = await loadLyrics(remote);
  assert.equal(result.source, 'draft');
  assert.deepEqual(result.lines.map((l) => l.t), [3]);
  assert.ok(!('failed' in result));
  // The studio asks for what visitors see, so the draft does not count there.
  assert.deepEqual(await loadPublishedLyrics(remote), FAILED);

  requests.length = 0;
  const preferred = await loadLyrics(remote, { preferDraft: true });
  assert.equal(preferred.source, 'draft');
  assert.equal(requests.length, 0, 'a preview of the draft needs no request');
});

test('published lyrics come before a draft on this device unless the draft is asked for', async () => {
  for (const [song, routesFor] of [
    [local, { file: reply(200, OTHER_LRC) }],
    [remote, { lrclib: reply(200, record({ syncedLyrics: LRC })) }],
  ]) {
    reset(routesFor);
    saveDraft(song.id, [{ text: '자리 채움 초안 줄', t: 3, end: null }]);
    const shown = await loadLyrics(song);
    assert.notEqual(shown.source, 'draft', song.id);
    assert.ok(shown.lines.length > 0, song.id);
    assert.equal((await loadLyrics(song, { preferDraft: true })).source, 'draft', song.id);
  }
});

test('hasPublishedLyrics asks with HEAD and the default cache mode, and reads no body', async () => {
  reset({ file: reply(200, OTHER_LRC) });
  assert.equal(await hasPublishedLyrics(local), true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'lyrics/local-song.lrc');
  assert.equal(requests[0].method, 'HEAD');
  assert.equal(requests[0].cache, undefined, 'the HTTP cache may answer');
  assert.equal(requests[0].response.bodyRead, false);

  reset({ file: reply(404, 'not found') });
  assert.equal(await hasPublishedLyrics(local), false);
  assert.equal(requests[0].method, 'HEAD');

  reset();
  assert.equal(await hasPublishedLyrics(remote), true);
  assert.equal(requests.length, 0, 'a song with an LRCLIB id is not probed');

  reset();
  await Promise.all(Array.from({ length: 20 }, (_, i) => hasPublishedLyrics({ id: `song-${i}`, lrclib: null })));
  assert.equal(requests.length, 20);
  assert.ok(requests.every((r) => r.method === 'HEAD' && r.cache === undefined));
});

test('hasPublishedLyrics does not call lyrics missing when the probe itself failed', async (t) => {
  for (const [label, file] of Object.entries({ 'HTTP 500': reply(500), 'HTTP 429': reply(429), 'network error': networkError() })) {
    reset({ file });
    assert.equal(await hasPublishedLyrics(local), true, label);
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  reset({ file: hang() });
  const pending = hasPublishedLyrics(local);
  await tick(t, TIMEOUT - 1);
  assert.equal(await isPending(pending), true);
  await tick(t, 1);
  assert.equal(await pending, true);
});

const REGISTRY = JSON.stringify({
  site: { name: '시험 무대' },
  songs: [{ id: 'local-song', title: '자리 채움 곡', tracks: { vocal: 'BBBBBBBBBBB' } }],
});

test('loadRegistry reads the song list and rejects on an HTTP error', async () => {
  reset({ registry: reply(200, REGISTRY) });
  const registry = await loadRegistry();
  assert.equal(registry.site.name, '시험 무대');
  assert.deepEqual(registry.songs.map((s) => s.id), ['local-song']);
  assert.deepEqual([requests[0].url, requests[0].cache], ['data/songs.json', 'no-cache']);
  assert.ok(requests[0].signal, 'the request can be given up');

  reset({ registry: reply(500) });
  await assert.rejects(loadRegistry(), /HTTP 500/);
});

test('loadRegistry leaves out what it cannot use and keeps the rest', async (t) => {
  const skipped = [];
  t.mock.method(console, 'warn', (...args) => skipped.push(args[1]));
  const good = { id: 'good-song', title: '자리 채움 곡', artist: '자리 채움', tracks: { vocal: 'BBBBBBBBBBB' } };
  const bad = [
    { ...good, id: '../up' },
    { ...good, id: '한글' },
    { ...good, id: '' },
    { ...good, id: 'no-video', tracks: {} },
    { ...good, id: 'whole-address', tracks: { vocal: 'https://youtu.be/BBBBBBBBBBB' } },
    { ...good, title: '같은 id를 다시 쓴 곡' },
    null,
    'text',
  ];
  const songsIn = [
    good,
    ...bad,
    { ...good, id: 'half', tracks: { mr: 'too-short', vocal: 'CCCCCCCCCCC' } },
    { ...good, id: 'quoted-number', lrclib: '111' },
    { ...good, id: 'with-lrclib', lrclib: 111, offset: 0.3, duration: 190, shape: 'square' },
  ];
  reset({ registry: reply(200, JSON.stringify({ songs: songsIn })) });
  const { songs: list, site } = await loadRegistry();
  assert.deepEqual(list.map((s) => s.id), ['good-song', 'half', 'quoted-number', 'with-lrclib']);
  assert.equal(list[0].title, '자리 채움 곡', 'the first of two songs with one id is the one that stays');
  assert.deepEqual(skipped, bad, 'each entry left out is named in the console');
  assert.deepEqual(list[1].tracks, { vocal: 'CCCCCCCCCCC' });
  assert.equal(list[2].lrclib, null, 'a record number in quotes is not used');
  assert.deepEqual([list[3].lrclib, list[3].offset, list[3].duration, list[3].shape], [111, 0.3, 190, 'square']);
  assert.deepEqual([list[0].lrclib, list[0].offset, list[0].duration, list[0].shape], [null, 0, 0, 'wide']);
  assert.deepEqual(site, { name: '작은 무대', wordmark: 'small stage', theme: '' }, 'a list without a site part has defaults');
});

test('a cover is the thumbnail of that very video', () => {
  assert.equal(coverUrl('BBBBBBBBBBB'), 'https://i.ytimg.com/vi/BBBBBBBBBBB/mqdefault.jpg');
  assert.equal(coverUrl('BBBBBBBBBBB', 'sd'), 'https://i.ytimg.com/vi/BBBBBBBBBBB/sddefault.jpg');
  assert.equal(coverUrl('BBBBBBBBBBB', 'max'), 'https://i.ytimg.com/vi/BBBBBBBBBBB/maxresdefault.jpg');
});

test('a registry that never answers rejects after the 8 s timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  reset({ registry: hang() });
  let outcome = 'pending';
  const pending = loadRegistry().then(
    () => (outcome = 'resolved'),
    () => (outcome = 'rejected'),
  );
  await tick(t, TIMEOUT - 1);
  assert.equal(outcome, 'pending');
  await tick(t, 1);
  await pending;
  assert.equal(outcome, 'rejected');
  assert.equal(requests[0].signal.aborted, true);
});

test('a registry whose body never arrives rejects after the timeout too', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  reset({
    registry: (url, init) => ({
      ok: true,
      status: 200,
      json: () => hang()(url, init),
    }),
  });
  let outcome = 'pending';
  const pending = loadRegistry().then(
    () => (outcome = 'resolved'),
    () => (outcome = 'rejected'),
  );
  await tick(t, TIMEOUT - 1);
  assert.equal(outcome, 'pending');
  await tick(t, 1);
  await pending;
  assert.equal(outcome, 'rejected');
});

test('the timeout is cleared once a request has answered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  reset({ registry: reply(200, REGISTRY), lrclib: reply(200, record({ syncedLyrics: LRC })) });
  const registry = loadRegistry();
  const lyrics = loadLyrics(remote);
  await settle();
  await settle();
  t.mock.timers.tick(TIMEOUT * 2);
  assert.equal((await registry).songs.length, 1);
  assert.equal((await lyrics).source, 'lrclib');
  assert.ok(requests.every((r) => r.signal.aborted === false));
});
