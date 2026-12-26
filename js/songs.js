/**
 * The song registry (data/songs.json) and where each song's lyrics come from.
 *
 * Lyrics are looked up in this order:
 *   1. lyrics/<song id>.lrc   a file published with the site
 *   2. LRCLIB                 only when the registry entry names an LRCLIB track id; a file that
 *                             holds times without words gives its times to these lyrics
 *   3. this browser's draft   work in progress from the sync studio (this device only)
 */
import { parseLrc, readable, isWordless, withWords } from './lrc.js';
import { store } from './store.js';

const SONG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const LRCLIB_TTL = 7 * 24 * 60 * 60 * 1000;
/** The timed lyrics of a song are a few thousand characters. More text than this would freeze the page. */
const LRCLIB_MAX = 50000;
/** A request that has not answered after this long (ms) counts as failed. */
const FETCH_TIMEOUT = 8000;

const SITE_DEFAULTS = { name: '작은 무대', wordmark: 'small stage', theme: '' };

const text = (v) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');

function normalizeSong(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = text(raw.id);
  if (!SONG_ID.test(id)) return null;

  const tracks = {};
  for (const kind of ['mr', 'vocal']) {
    const video = raw.tracks && raw.tracks[kind];
    if (typeof video === 'string' && VIDEO_ID.test(video)) tracks[kind] = video;
  }
  if (!tracks.mr && !tracks.vocal) return null;

  const credits = {};
  if (raw.credits && typeof raw.credits === 'object') {
    for (const key of ['lyricist', 'composer', 'arranger']) {
      if (text(raw.credits[key])) credits[key] = text(raw.credits[key]);
    }
  }

  const duration = Number(raw.duration);
  const offset = Number(raw.offset);
  return {
    id,
    title: text(raw.title) || id,
    artist: text(raw.artist),
    album: text(raw.album),
    released: text(raw.released),
    duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    // "square" for 1:1 album-art videos (YouTube "Topic" uploads), "wide" for ordinary 16:9 videos
    shape: raw.shape === 'square' ? 'square' : 'wide',
    tracks,
    credits,
    offset: Number.isFinite(offset) ? offset : 0,
    lrclib: Number.isInteger(raw.lrclib) && raw.lrclib > 0 ? raw.lrclib : null,
  };
}

/** Runs a request with an abort signal that fires after the timeout, body included. */
async function withTimeout(run, timeoutMs = FETCH_TIMEOUT) {
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    return await run(ctrl ? ctrl.signal : undefined);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Rejects when the file is missing, broken, or does not answer in time. */
export async function loadRegistry(url = 'data/songs.json') {
  const raw = await withTimeout(async (signal) => {
    const res = await fetch(url, { cache: 'no-cache', signal });
    if (!res.ok) throw new Error(`songs.json: HTTP ${res.status}`);
    return res.json();
  });
  const songs = [];
  const seen = new Set();
  for (const entry of Array.isArray(raw && raw.songs) ? raw.songs : []) {
    const song = normalizeSong(entry);
    if (!song || seen.has(song.id)) {
      console.warn('[small stage] songs.json: skipped an entry', entry);
      continue;
    }
    seen.add(song.id);
    songs.push(song);
  }
  const site = { ...SITE_DEFAULTS };
  if (raw && raw.site && typeof raw.site === 'object') {
    for (const key of Object.keys(SITE_DEFAULTS)) if (text(raw.site[key])) site[key] = text(raw.site[key]);
  }
  return { site, songs };
}

/** The video a song starts with: the instrumental when there is one. */
export function defaultTrack(song) {
  return song.tracks.mr ? 'mr' : 'vocal';
}

export function primaryVideo(song) {
  return song.tracks.vocal || song.tracks.mr;
}

/** YouTube thumbnail of a video. "mq" is 320x180 (16:9, no bars); "max" may not exist for every video. */
export function coverUrl(videoId, size = 'mq') {
  const file = size === 'max' ? 'maxresdefault' : size === 'sd' ? 'sddefault' : 'mqdefault';
  return `https://i.ytimg.com/vi/${videoId}/${file}.jpg`;
}

export function lyricsPath(song) {
  return `lyrics/${song.id}.lrc`;
}

/* ---------- drafts (sync studio work in progress, this browser only) ---------- */

const draftKey = (id) => `draft:${id}`;

/** @returns {{lines: Array<{text:string,t:number|null,end:number|null}>, updatedAt:number}|null} */
export function loadDraft(songId) {
  const saved = store.get(draftKey(songId));
  if (!saved || !Array.isArray(saved.lines)) return null;
  const lines = saved.lines
    .filter((l) => l && typeof l.text === 'string' && readable(l.text).trim())
    .map((l) => ({
      text: readable(l.text).trim(),
      t: Number.isFinite(l.t) ? l.t : null,
      end: Number.isFinite(l.end) ? l.end : null,
    }));
  return lines.length ? { lines, updatedAt: Number(saved.updatedAt) || 0 } : null;
}

export function saveDraft(songId, lines) {
  return store.set(draftKey(songId), {
    v: 1,
    updatedAt: Date.now(),
    lines: lines.map((l) => ({ text: l.text, t: Number.isFinite(l.t) ? l.t : null, end: Number.isFinite(l.end) ? l.end : null })),
  });
}

export function clearDraft(songId) {
  store.remove(draftKey(songId));
}

/* ---------- lyric sources ---------- */

/** Stands for a source that could not be asked, as opposed to one that has nothing (null). */
const FAILED = Symbol('failed');

/** "Not there" is an answer; "try again later" and server trouble are not. */
const isTemporary = (status) => status === 408 || status === 429 || status >= 500;
/**
 * LRCLIB says it has no such record with 404 (or 410). Any other refusal, a block page's 403 say,
 * is about the visitor's connection and tells nothing about the lyrics.
 */
const isRefusal = (status) => status !== 404 && status !== 410;

/**
 * @param {string} url
 * @param {(status:number)=>boolean} [saysNothing] which error statuses leave open whether the text exists
 * @returns {Promise<{body:string|null, failed:boolean}>} failed means nobody could say whether
 *   the text exists (timeout, network error, one of those statuses); a null body without it means absent.
 */
async function fetchText(url, saysNothing = isTemporary) {
  try {
    return await withTimeout(async (signal) => {
      const res = await fetch(url, { cache: 'no-cache', signal });
      if (!res.ok) return { body: null, failed: saysNothing(res.status) };
      return { body: await res.text(), failed: false };
    });
  } catch {
    return { body: null, failed: true };
  }
}

async function fromFile(song) {
  const { body, failed } = await fetchText(lyricsPath(song));
  if (failed) return FAILED;
  if (!body) return null;
  const parsed = parseLrc(body);
  return parsed.lines.length ? { source: 'file', ...parsed } : null;
}

/**
 * The lines in an LRCLIB text, or null when there are none or it is not a lyric sheet. One row may
 * carry many time stamps and is drawn once for each, so the size of what would be drawn counts too.
 */
function readSynced(lrc) {
  if (typeof lrc !== 'string' || lrc.length > LRCLIB_MAX) return null;
  const parsed = parseLrc(lrc);
  const drawn = parsed.lines.reduce((sum, line) => sum + line.text.length, 0);
  return parsed.lines.length && drawn <= LRCLIB_MAX ? { source: 'lrclib', ...parsed } : null;
}

async function fromLrclib(song) {
  if (!song.lrclib) return null;
  const key = `lrclib:${song.lrclib}`;
  const cached = store.get(key);
  const kept = cached ? readSynced(cached.lrc) : null;
  if (kept && Date.now() - (Number(cached.at) || 0) < LRCLIB_TTL) return kept;

  const answer = await fetchText(`https://lrclib.net/api/get/${song.lrclib}`, isRefusal);
  if (answer.failed) return kept || FAILED; // an old copy beats nothing while LRCLIB cannot be reached
  let lrc = null;
  if (answer.body !== null) {
    try {
      const data = JSON.parse(answer.body);
      lrc = data && data.syncedLyrics;
    } catch {
      return kept || FAILED; // not JSON: something other than LRCLIB answered, so it counts as unreachable
    }
  }
  const lyrics = readSynced(lrc);
  if (lyrics) {
    store.set(key, { at: Date.now(), lrc });
    return lyrics;
  }
  // LRCLIB itself says that it has no timed lyrics here (any more), so an old copy goes too.
  store.remove(key);
  return null;
}

function fromDraft(song) {
  const draft = loadDraft(song.id);
  if (!draft) return null;
  const lines = draft.lines.filter((l) => l.t != null).map((l) => ({ t: l.t, end: l.end, text: l.text, words: null }));
  return lines.length ? { source: 'draft', meta: {}, lines } : null;
}

/** The published sources in order: lyrics, null when there are none, FAILED when that could not be found out. */
async function fromPublished(song) {
  const file = await fromFile(song);
  const read = file && file !== FAILED;
  if (read && !isWordless(file)) return file;
  const remote = await fromLrclib(song);
  if (remote && remote !== FAILED) {
    const timed = read ? withWords(file, remote.lines) : null;
    if (read && !timed) console.warn(`[small stage] ${lyricsPath(song)} was made for other words than LRCLIB has now`);
    // words: the lines as LRCLIB has them, which a new times-only file has to go by.
    return { ...remote, lines: timed || remote.lines, words: remote.lines, ownTimes: Boolean(timed) };
  }
  return file === FAILED || remote === FAILED ? FAILED : null;
}

/** "Could not load right now": not the same as a song that has no lyrics yet. */
const failedLyrics = () => ({ source: null, meta: {}, lines: [], failed: true });

/**
 * `failed: true` is only there when nothing can be shown and a published source could not be
 * reached; trying again later may well find lyrics.
 * @returns {Promise<{source:'file'|'lrclib'|'draft'|null, meta:object, lines:Array, words?:Array, ownTimes?:boolean, failed?:true}>}
 */
export async function loadLyrics(song, { preferDraft = false } = {}) {
  if (preferDraft) {
    const draft = fromDraft(song);
    if (draft) return draft;
  }
  const published = await fromPublished(song);
  if (published && published !== FAILED) return published;
  return fromDraft(song) || (published === FAILED ? failedLyrics() : { source: null, meta: {}, lines: [] });
}

/**
 * Lyrics every visitor sees (the published file, or LRCLIB), ignoring this browser's draft.
 * null means there are none; a result with `failed: true` and no lines means it could not be checked.
 */
export async function loadPublishedLyrics(song) {
  const published = await fromPublished(song);
  return published === FAILED ? failedLyrics() : published;
}

/**
 * Does this song have lyrics that every visitor can see? Used for the badge on the song list,
 * so it only asks whether the file is there (HEAD, answered from the HTTP cache when possible).
 * When nobody answers it says yes: "no lyrics yet" should only be shown when that is known.
 */
export async function hasPublishedLyrics(song) {
  if (song.lrclib) return true;
  try {
    const res = await withTimeout((signal) => fetch(lyricsPath(song), { method: 'HEAD', signal }));
    return res.ok || isTemporary(res.status);
  } catch {
    return true;
  }
}

/**
 * Placeholder lines that explain the lyric view, timed to fit any song.
 * Used to preview the stage before real lyrics exist.
 */
export function sampleLyrics(duration) {
  const rows = [
    '여기에 가사가 한 줄씩 나타나요',
    '지금 부를 줄은 크게, 또렷하게',
    '노래에 맞춰 글자가 차오르고',
    '지나간 줄은 조용히 물러나요',
    '간주에는 점 세 개가 기다려 주고',
    '다시 시작할 땐 살짝 알려 줘요',
    '줄을 누르면 그 자리로 건너뛰고',
    '싱크가 어긋나면 살짝 밀고 당겨요',
    '이건 자리를 채워 둔 예시 문장',
    '진짜 가사는 싱크 스튜디오에서',
    '붙여 넣고, 박자에 맞춰 톡톡',
    '그럼 오늘의 무대가 완성돼요',
  ];
  const total = Number.isFinite(duration) && duration > 60 ? duration : 180;
  const start = 8;
  const step = 4.6;
  const breakAfter = 6;
  const breakLength = Math.min(16, Math.max(9, total * 0.08));
  return rows.map((textRow, i) => ({
    t: start + i * step + (i >= breakAfter ? breakLength : 0),
    end: null,
    text: textRow,
    words: null,
  }));
}
