// node --test "tests/*.test.mjs"
// The list this site is published with (data/songs.json) and what has to agree with it.
// The page leaves out an entry it cannot use and goes on, so a slip made while editing the list
// by hand (a trailing comma, a number in quotes, a whole address where an id belongs) would
// otherwise show only when someone misses a song.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadRegistry } from '../js/songs.js';
import { parseLrc, isWordless } from '../js/lrc.js';
import { THEMES } from '../js/themes.js';

const at = (rel) => fileURLToPath(new URL(`../${rel}`, import.meta.url));
const listText = readFileSync(at('data/songs.json'), 'utf8').replace(/^\uFEFF/, ''); // no error: the page reads past it
const page = readFileSync(at('index.html'), 'utf8');

/** data/songs.json the way the page gets it. */
async function published() {
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => JSON.parse(listText) });
  return loadRegistry();
}

test('data/songs.json is valid JSON', () => {
  // One slip stops the whole list from loading: a comma or a quote missing or too many, a + before a number.
  assert.doesNotThrow(() => JSON.parse(listText), 'data/songs.json: look for a comma, a quote or a + sign (0.3, not +0.3)');
});

test('the page can use every song in the list, with every detail written there', async (t) => {
  const complaints = t.mock.method(console, 'warn', () => {});
  const raw = JSON.parse(listText).songs;
  const { songs } = await published();
  const leftOut = complaints.mock.calls.map((call) => (call.arguments[1] || {}).id || call.arguments[1]);
  assert.deepEqual(leftOut, [], 'left out of the page: an id that is missing, unusual or used twice, or no 11-character video id');
  assert.deepEqual(songs.map((s) => s.id), raw.map((s) => s.id));
  const known = ['id', 'title', 'artist', 'album', 'released', 'duration', 'shape', 'tracks', 'credits', 'offset', 'lrclib'];
  raw.forEach((entry, i) => {
    const song = songs[i];
    const label = `${entry.id} in data/songs.json`;
    assert.deepEqual(Object.keys(entry).filter((key) => !known.includes(key)), [], `${label}: the page knows no such field`);
    for (const field of ['title', 'artist', 'album', 'released']) {
      if (field in entry) assert.equal(song[field], entry[field], `${label}: ${field}`);
    }
    assert.ok(song.title && song.artist, `${label}: a title and an artist`);
    assert.deepEqual(song.tracks, entry.tracks, `${label}: tracks are "mr" and "vocal", each an 11-character video id`);
    assert.ok(song.duration > 0, `${label}: duration in seconds`);
    if ('duration' in entry) assert.equal(song.duration, entry.duration, `${label}: duration is a number, without quotes`);
    if ('offset' in entry) assert.equal(song.offset, entry.offset, `${label}: offset is a number, without quotes`);
    if ('lrclib' in entry) assert.equal(song.lrclib, entry.lrclib, `${label}: lrclib is a number, without quotes`);
    if ('shape' in entry) assert.equal(song.shape, entry.shape, `${label}: shape is "square" or "wide"`);
    assert.deepEqual(song.credits, entry.credits || {}, `${label}: credits are "lyricist", "composer" and "arranger"`);
  });
});

test('every file in lyrics/ belongs to a song and has timed lines', async () => {
  const { songs } = await published();
  const ids = songs.map((s) => s.id);
  for (const name of readdirSync(at('lyrics'))) {
    if (name.startsWith('.')) continue;
    assert.match(name, /\.lrc$/, `lyrics/${name}: only .lrc files are read`);
    assert.ok(ids.includes(name.slice(0, -4)), `lyrics/${name}: no song has this id`);
    const file = parseLrc(readFileSync(at(`lyrics/${name}`), 'utf8'));
    assert.ok(file.lines.length > 0, `lyrics/${name}: no timed line`);
    if (!isWordless(file)) continue;
    const song = songs.find((s) => s.id === name.slice(0, -4));
    assert.ok(song.lrclib, `lyrics/${name} holds times only: the song needs its "lrclib" number for the words`);
    assert.ok(file.meta.letters, `lyrics/${name}: the [letters:..] line is missing`);
  }
});

test('index.html opens in the theme that data/songs.json names', async () => {
  // The list arrives after the first paint. With another theme in index.html every first visit
  // would begin in the wrong colours and change over.
  const { site } = await published();
  assert.deepEqual(Object.keys(JSON.parse(listText).site).sort(), ['name', 'theme', 'wordmark']);
  const theme = THEMES.find((entry) => entry.id === site.theme);
  assert.ok(theme, `site.theme "${site.theme}" is one of ${THEMES.map((entry) => entry.id).join(', ')}`);
  assert.equal(/<html [^>]*data-theme="([^"]*)"/.exec(page)[1], theme.id, 'data-theme on the <html> line');
  assert.equal(/<meta name="theme-color" content="([^"]*)">/.exec(page)[1], theme.color, 'the theme-color line');
});
