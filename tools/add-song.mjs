#!/usr/bin/env node
// Add a YouTube video to data/songs.json.
//
//   node tools/add-song.mjs <youtube url or id> [options]
//
//   --mr <url>       an instrumental version of the same song (same length), offered as "MR";
//                    on its own, without the first address, the song has only this version
//   --vocal          the video is the original with vocals, even if its title reads like an instrumental
//   --id <slug>      id used in links and for lyrics/<id>.lrc (default: from a Latin title, else the video id)
//   --lrclib <id>    use this LRCLIB record for the lyrics (when the automatic lookup misses it)
//   --title <text>   override the title
//   --artist <text>  override the artist
//   --dry-run        show the entry without writing it
//
// It reads the title, artist, length and credits from YouTube, and asks LRCLIB (an open
// lyrics database) whether synced lyrics already exist. If they do, the song works at once;
// if not, time the lyrics in the site's sync studio and put the file in lyrics/.
// Releases are sometimes filed on LRCLIB under an English title; search lrclib.net by hand
// and pass the record number with --lrclib when that happens (or, for a song that is in the
// list already, write it there as "lrclib").
import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REGISTRY = fileURLToPath(new URL('../data/songs.json', import.meta.url));
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const SONG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** "https://youtu.be/abc...", a watch / embed / shorts / music URL, or a bare id -> the 11-character id. */
export function videoIdFrom(input) {
  const value = String(input ?? '').trim();
  if (VIDEO_ID.test(value)) return value;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = url.pathname.split('/')[1];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (url.pathname === '/watch') id = url.searchParams.get('v');
    else {
      const m = url.pathname.match(/^\/(?:embed|shorts|live|v)\/([^/?#]+)/);
      if (m) id = m[1];
    }
  }
  return id && VIDEO_ID.test(id) ? id : null;
}

/** Latin titles become a slug; anything else falls back to the caller's default. */
export function slugify(text) {
  const slug = String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return slug.length >= 2 ? slug : '';
}

/**
 * The id used in links and for lyrics/<id>.lrc.
 * Returns { id, fromVideo }; fromVideo means no readable id could be made from the title.
 */
export function chooseId({ flagId, title, videoId }) {
  if (flagId !== undefined) {
    // The id is the shared link and a file name: never repair it silently.
    if (!SONG_ID.test(flagId)) {
      throw new Error(`--id에는 영문, 숫자, -, _ 만 쓸 수 있어요 (첫 글자는 영문이나 숫자, 64자까지). 받은 값: "${flagId}"`);
    }
    return { id: flagId, fromVideo: false };
  }
  // A slug keeps only the Latin part, so "<한글 제목> (Live)" would become "live": use it for all-Latin titles only.
  const otherScript = /[^\p{Script=Latin}\p{N}\p{P}\p{Z}\p{S}]/u.test(String(title ?? '').normalize('NFC'));
  const slug = otherScript ? '' : slugify(title);
  if (slug) return { id: slug, fromVideo: false };
  // A song id must start with a letter or digit; a video id may start with - or _.
  return { id: /^[A-Za-z0-9]/.test(videoId) ? videoId : `s${videoId}`, fromVideo: true };
}

// The keyword has to stand on its own: "Against" and "Premr" are ordinary words.
const INSTRUMENTAL = /\s*[\[(（]?\s*(?<![\p{L}\p{N}])(?:instrumental|inst\.?|mr|off\s*vocal|karaoke(?:\s*ver(?:sion|\.)?)?|반주)\s*[\])）]?\s*$/iu;

/**
 * "Song Instrumental" -> { title: "Song", instrumental: true }
 * It is a guess from the title; `vocal` is the owner saying the video has the vocals (--vocal).
 */
export function splitInstrumental(title, { vocal = false } = {}) {
  const text = String(title ?? '').trim();
  if (vocal || !INSTRUMENTAL.test(text)) return { title: text, instrumental: false };
  const rest = text
    .replace(INSTRUMENTAL, '')
    .replace(/\s*[-–|:]\s*$/, '')
    .trim();
  // A title that is nothing but the keyword ("Karaoke") is the name of a song.
  if (!rest) return { title: text, instrumental: false };
  return { title: rest, instrumental: true };
}

/**
 * YouTube writes the credits of auto-generated "Topic" videos in a fixed layout:
 *   Provided to YouTube by <distributor>
 *   <title> · <artist> [· <artist>]
 *   <album>
 *   ℗ <label>
 *   Released on: 2025-08-24
 *   Lyricist: ... / Composer: ... / Arranger: ...
 */
export function parseTopicDescription(description) {
  const text = String(description ?? '');
  if (!/^Provided to YouTube by /m.test(text)) return null;
  const blocks = text
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean);
  const out = { title: '', artist: '', album: '', released: '', credits: {} };
  const head = blocks[1] || '';
  if (head.includes(' · ')) {
    const parts = head.split(' · ').map((p) => p.trim());
    out.title = parts[0];
    out.artist = parts.slice(1).join(', ');
  }
  if (blocks[2] && !/^[℗©]/.test(blocks[2])) out.album = blocks[2];
  const released = text.match(/^Released on:\s*(\d{4}-\d{2}-\d{2})/m);
  if (released) out.released = released[1];
  const roles = { lyricist: /^(?:Lyricist|Writer):\s*(.+)$/gm, composer: /^Composer:\s*(.+)$/gm, arranger: /^Arranger:\s*(.+)$/gm };
  for (const [role, pattern] of Object.entries(roles)) {
    const names = [...text.matchAll(pattern)].map((m) => m[1].trim());
    if (names.length) out.credits[role] = [...new Set(names)].join(', ');
  }
  return out;
}

async function getJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9,en;q=0.8' } });
  return { ok: res.ok, status: res.status, data: res.ok ? await res.json() : null };
}

async function lookUpVideo(id) {
  const oembed = await getJson(
    `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`,
  );
  if (!oembed.ok) {
    const why =
      oembed.status === 401 || oembed.status === 403
        ? '이 영상은 다른 사이트에서 재생(퍼가기)할 수 없게 설정돼 있어요.'
        : oembed.status === 404
          ? '영상을 찾을 수 없어요. 주소를 다시 확인해 주세요.'
          : `YouTube가 ${oembed.status} 응답을 돌려줬어요.`;
    throw new Error(why);
  }
  const info = { id, title: oembed.data.title || '', author: oembed.data.author_name || '', duration: 0, description: '', embeddable: true };

  // The watch page has the length and the description; treat it as best effort.
  try {
    const res = await fetch(`https://www.youtube.com/watch?v=${id}`, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9,en;q=0.8' },
    });
    const html = await res.text();
    const length = html.match(/"lengthSeconds":"(\d+)"/);
    if (length) info.duration = Number(length[1]);
    const desc = html.match(/"shortDescription":"((?:[^"\\]|\\.)*)"/);
    if (desc) info.description = JSON.parse(`"${desc[1]}"`);
    const embed = html.match(/"playableInEmbed":(true|false)/);
    if (embed) info.embeddable = embed[1] === 'true';
  } catch {
    /* keep what oEmbed gave us */
  }
  return info;
}

/** The length of the LRCLIB record the owner named. Throws when it is not there or has no timed lyrics. */
async function checkLrclibRecord(number) {
  const wanted = Number(number);
  if (!Number.isInteger(wanted) || wanted <= 0) throw new Error(`--lrclib 뒤에는 기록 번호를 숫자로 적어 주세요. 받은 값: "${number}"`);
  let res;
  try {
    res = await getJson(`https://lrclib.net/api/get/${wanted}`);
  } catch {
    res = { ok: false, status: 0, data: null };
  }
  if (res.status === 404) throw new Error(`LRCLIB에 ${wanted}번 기록이 없어요.`);
  if (!res.ok) throw new Error('지금은 LRCLIB에 연결할 수 없어서 기록을 확인하지 못했어요. 잠시 뒤에 다시 해 주세요.');
  if (!res.data || !res.data.syncedLyrics) throw new Error(`LRCLIB ${wanted}번 기록에는 싱크 가사가 들어 있지 않아요.`);
  return { id: wanted, duration: res.data.duration };
}

/**
 * The registry is edited by hand too, so keep it compact: one line per small object
 * ("tracks", "credits"), one property per line otherwise.
 */
export function formatRegistry(registry) {
  const inline = (value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? `{ ${Object.entries(value)
          .map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`)
          .join(', ')} }`
      : JSON.stringify(value);
  const song = (entry) =>
    `    {\n${Object.entries(entry)
      .map(([k, v]) => `      ${JSON.stringify(k)}: ${inline(v)}`)
      .join(',\n')}\n    }`;
  const { songs = [], ...rest } = registry;
  const head = Object.entries(rest).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v, null, 2).replace(/\n/g, '\n  ')}`);
  const body = `  "songs": [\n${songs.map(song).join(',\n')}\n  ]`;
  return `{\n${[...head, body].join(',\n')}\n}\n`;
}

/**
 * Which LRCLIB search result to link: { id, candidate }.
 * A record is linked only when its length matches the video's. When the video's length is
 * unknown, the first synced record is returned as a candidate for the owner to check,
 * because it may be a live or remix version.
 */
export function pickLrclibHit(records, duration) {
  const synced = (Array.isArray(records) ? records : []).filter((r) => r && r.syncedLyrics);
  if (!duration) {
    const first = synced[0];
    const candidate = first ? { id: first.id, trackName: first.trackName, artistName: first.artistName, duration: first.duration } : null;
    return { id: null, candidate };
  }
  const hit = synced.find((r) => Math.abs(r.duration - duration) <= 2);
  return { id: hit ? hit.id : null, candidate: null };
}

/** Synced lyrics on LRCLIB for this track, if any: { id, candidate } as in pickLrclibHit. */
async function findOnLrclib({ title, artist, duration }) {
  const q = (params) => new URLSearchParams(params).toString();
  try {
    if (duration) {
      const exact = await getJson(`https://lrclib.net/api/get?${q({ track_name: title, artist_name: artist, duration: String(duration) })}`);
      if (exact.ok && exact.data && exact.data.syncedLyrics) return { id: exact.data.id, candidate: null };
    }
    const search = await getJson(`https://lrclib.net/api/search?${q({ track_name: title, artist_name: artist })}`);
    if (search.ok) return pickLrclibHit(search.data, duration);
  } catch {
    /* offline or blocked: the song still works, just without ready-made lyrics */
  }
  return { id: null, candidate: null };
}

const VALUE_OPTIONS = ['--mr', '--id', '--title', '--artist', '--lrclib'];
const SWITCHES = ['--dry-run', '--vocal', '--help', '-h'];

/** Anything it does not know is an error: a mistyped "--dryrun" must not write the file. */
export function parseArgs(argv) {
  const args = { urls: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.flags.dryRun = true;
    else if (a === '--vocal') args.flags.vocal = true;
    else if (a === '--help' || a === '-h') args.flags.help = true;
    else if (VALUE_OPTIONS.includes(a)) {
      const value = argv[++i];
      if (value === undefined || VALUE_OPTIONS.includes(value) || SWITCHES.includes(value)) {
        throw new Error(`${a} 뒤에 값이 필요해요.`);
      }
      args.flags[a.slice(2)] = value;
    } else if (a.startsWith('-') && !VIDEO_ID.test(a)) throw new Error(`알 수 없는 옵션이에요: ${a}`);
    else args.urls.push(a); // a video id may itself begin with a dash
  }
  return args;
}

/** The song list as it is on disk. It is edited by hand, so say which file is broken and where. */
export function parseRegistry(text) {
  let registry;
  try {
    registry = JSON.parse(text.replace(/^\uFEFF/, '')); // some editors save with a byte order mark
  } catch (err) {
    throw new Error(`data/songs.json을 읽지 못했어요. 쉼표나 따옴표가 빠지거나 남지 않았는지 확인해 주세요. (${err.message})`);
  }
  if (!registry || typeof registry !== 'object') throw new Error('data/songs.json의 모양이 달라요. { "site": …, "songs": [ … ] } 이어야 해요.');
  if (!Array.isArray(registry.songs)) registry.songs = [];
  return registry;
}

/** Throws when the song, or one of its videos, is in the list already. */
export function refuseClash(songs, entry) {
  const videos = Object.values(entry.tracks);
  const same = songs.find((s) => Object.values(s.tracks || {}).some((v) => videos.includes(v)));
  if (same) {
    let message = `이 영상은 이미 목록에 있어요: "${same.title}" (id: ${same.id}).`;
    // Which version a visitor hears first depends on this line, so the owner adds it.
    const { mr } = entry.tracks;
    if (mr && !(same.tracks || {}).mr && !Object.values(same.tracks || {}).includes(mr)) {
      message += `\n반주(MR)를 더하려면 data/songs.json에서 이 곡의 "tracks" 안에 "mr": "${mr}" 항목을 넣어 주세요.`;
    }
    if (entry.lrclib && !same.lrclib) {
      message += `\n싱크 가사를 연결하려면 data/songs.json에서 이 곡에 "lrclib": ${entry.lrclib} 항목을 넣어 주세요.`;
    }
    throw new Error(message);
  }
  const taken = songs.find((s) => s.id === entry.id);
  if (taken) throw new Error(`이미 다른 곡이 쓰는 id예요: "${entry.id}" ("${taken.title}"). --id로 다른 id를 정해 주세요.`);
}

async function main() {
  const { urls, flags } = parseArgs(process.argv.slice(2));
  const onlyMr = !urls.length && flags.mr !== undefined; // there is no version with vocals
  if (flags.help || (urls.length !== 1 && !onlyMr)) {
    console.log('사용법: node tools/add-song.mjs <유튜브 주소> [--mr <반주 영상 주소>] [--vocal] [--id <영문 id>] [--title 제목] [--artist 가수] [--lrclib <번호>] [--dry-run]');
    console.log('반주 영상만 있는 곡: node tools/add-song.mjs --mr <반주 영상 주소>');
    process.exit(flags.help ? 0 : 1);
  }
  if (onlyMr && flags.vocal) throw new Error('--vocal과 --mr을 같은 영상에 함께 쓸 수는 없어요.');

  // Before anything is looked up: a list that cannot be read would throw that work away.
  const registry = parseRegistry(await readFile(REGISTRY, 'utf8'));

  const mainId = videoIdFrom(onlyMr ? flags.mr : urls[0]);
  if (!mainId) throw new Error('유튜브 주소(또는 11자리 영상 id)를 알아보지 못했어요.');
  const mrId = flags.mr && !onlyMr ? videoIdFrom(flags.mr) : null;
  if (flags.mr && !onlyMr && !mrId) throw new Error('--mr 뒤의 주소를 알아보지 못했어요.');
  if (mrId === mainId) throw new Error('--mr 뒤의 영상이 원곡과 같은 영상이에요. 반주 영상 주소를 넣어 주세요.');

  const video = await lookUpVideo(mainId);
  if (!video.embeddable) throw new Error('이 영상은 다른 사이트에서 재생(퍼가기)할 수 없게 설정돼 있어요.');
  const mrVideo = mrId ? await lookUpVideo(mrId) : null;
  if (mrVideo && !mrVideo.embeddable) throw new Error('--mr 영상은 다른 사이트에서 재생할 수 없게 설정돼 있어요.');

  // Hints that ask for another run with a different option; see the note after the entry is written.
  let rerunHint = false;
  // YouTube sometimes answers with a consent or bot-check page that has none of this.
  if (!video.duration) {
    console.warn(
      video.description
        ? '! 영상 길이를 읽지 못했어요. 곡 길이가 빠진 채로 들어가요.'
        : '! 영상 길이와 설명을 읽지 못했어요. 곡 길이, 앨범, 크레딧이 빠진 채로 들어가요. 잠시 뒤에 다시 해 보거나 data/songs.json에 직접 적어 주세요.',
    );
  }
  if (mrVideo && !mrVideo.duration) console.warn('! --mr 영상의 길이를 읽지 못해서 두 영상의 길이가 같은지 확인하지 못했어요.');

  const topic = parseTopicDescription(video.description);
  const isTopic = / - Topic$/.test(video.author) || Boolean(topic);
  const named = splitInstrumental((topic && topic.title) || video.title, { vocal: Boolean(flags.vocal) });
  const title = flags.title || named.title;
  const artist = flags.artist || (topic && topic.artist) || video.author.replace(/ - Topic$/, '');

  const tracks = {};
  if (mrVideo) {
    tracks.mr = mrVideo.id;
    tracks.vocal = video.id;
  } else if (onlyMr) tracks.mr = video.id;
  else if (named.instrumental) {
    tracks.mr = video.id;
    console.warn('! 제목이 반주 영상처럼 보여서 MR로 넣어요. 보컬이 들어간 원곡이면 --vocal을 붙여 주세요.');
    rerunHint = true;
  } else tracks.vocal = video.id;

  if (mrVideo && video.duration && mrVideo.duration && Math.abs(video.duration - mrVideo.duration) > 2) {
    console.warn(`! 두 영상의 길이가 달라요 (${video.duration}초 / ${mrVideo.duration}초). 가사 싱크가 한쪽에서 어긋날 수 있어요.`);
  }

  const chosen = chooseId({ flagId: flags.id, title, videoId: video.id });
  const id = chosen.id;
  if (chosen.fromVideo) {
    console.warn(`! 제목으로 영문 id를 만들 수 없어서 영상 id를 써요 (#/s/${id}). 읽기 쉬운 링크를 원하면 --id <영문 id> 옵션을 붙여 주세요.`);
    rerunHint = true;
  }

  const entry = { id, title, artist };
  if (topic && topic.album) entry.album = topic.album;
  if (topic && topic.released) entry.released = topic.released;
  if (video.duration) entry.duration = video.duration;
  if (isTopic) entry.shape = 'square';
  entry.tracks = tracks;
  if (topic && Object.keys(topic.credits).length) entry.credits = topic.credits;

  let lrclib = null;
  let candidate = null;
  if (flags.lrclib !== undefined) {
    const record = await checkLrclibRecord(flags.lrclib);
    if (video.duration && Math.abs(record.duration - video.duration) > 2) {
      console.warn(`! LRCLIB 기록의 길이(${record.duration}초)가 영상(${video.duration}초)과 달라요. 다른 버전일 수 있어요.`);
    }
    lrclib = record.id;
  } else {
    const found = await findOnLrclib({ title, artist, duration: video.duration });
    lrclib = found.id;
    candidate = found.candidate;
    if (candidate) {
      const c = candidate;
      const length = Number.isFinite(c.duration) ? `${Math.round(c.duration)}초` : '길이 모름';
      console.warn(
        `! 영상 길이를 몰라서 LRCLIB 가사를 자동으로 연결하지 않았어요. 후보: ${c.id}번 "${c.trackName}" - ${c.artistName} (${length}).\n  같은 버전이 맞으면 --lrclib ${c.id} 옵션을 붙여 주세요.`,
      );
      rerunHint = true;
    }
  }
  if (lrclib) entry.lrclib = lrclib;

  refuseClash(registry.songs, entry);

  console.log(JSON.stringify(entry, null, 2));
  if (flags.dryRun) {
    console.log('\n(--dry-run: 파일은 바꾸지 않았어요)');
    return;
  }
  registry.songs.push(entry);
  await writeFile(REGISTRY, formatRegistry(registry), 'utf8');

  console.log(`\n목록에 넣었어요: "${title}"`);
  // Running again as it is would stop at "이미 목록에 있어요".
  if (rerunHint) console.log('위 안내대로 옵션을 바꿔 다시 넣으려면 data/songs.json에서 이 곡을 먼저 지워 주세요.');
  console.log(
    lrclib
      ? '싱크 가사가 LRCLIB에 있어서 바로 부를 수 있어요.'
      : candidate
        ? `싱크 가사는 아직 연결하지 않았어요. LRCLIB ${candidate.id}번이 같은 버전이면 data/songs.json의 이 곡에 "lrclib": ${candidate.id} 항목을 넣어도 돼요. 아니면 사이트에서 #/studio/${id} 주소를 열어 싱크를 맞추고, 저장한 파일을 lyrics/${id}.lrc 자리에 넣어 주세요.`
        : `공개된 싱크 가사는 찾지 못했어요. 사이트에서 #/studio/${id} 주소를 열어 싱크를 맞추고, 저장한 파일을 lyrics/${id}.lrc 자리에 넣어 주세요.\n(영어 제목으로 올라가 있을 수도 있어요. lrclib.net에서 찾으면 data/songs.json의 이 곡에 "lrclib": <번호> 항목을 넣어 연결할 수 있어요.)`,
  );
}

/** Run as a program? Node resolves links in import.meta.url, while argv[1] is the path as it was typed. */
function isMain() {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMain()) {
  main().catch((err) => {
    console.error(`오류: ${err.message}`);
    process.exit(1);
  });
}
