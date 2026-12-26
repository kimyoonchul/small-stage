/** Boot, routing, and everything the stage and the studio share (player, transport, sheets). */
import { store } from './store.js';
import {
  loadRegistry,
  loadLyrics,
  loadPublishedLyrics,
  hasPublishedLyrics,
  loadDraft,
  defaultTrack,
  primaryVideo,
  coverUrl,
  sampleLyrics,
} from './songs.js';
import { createPlayer, describeError, PS } from './player.js';
import { formatClock } from './lrc.js';
import { Stage } from './stage.js';
import { Studio } from './studio.js';
import { initThemes, useSiteTheme } from './themes.js';
import { readShift, packShift, tidyShift } from './tuner.js';
import { createPlayedClock, sangItThrough } from './played.js';
import { createAwake } from './awake.js';
import {
  $,
  $$,
  el,
  icon,
  setIcon,
  toast,
  hideToast,
  focusFirstShown,
  focusIsGone,
  openDialog,
  closeDialog,
  wireDialog,
  clamp,
  isTypingTarget,
} from './ui.js';

const els = {
  app: $('#app'),
  viewHome: $('#viewHome'),
  viewPlay: $('#viewPlay'),
  deck: $('#deck'),
  songList: $('#songList'),
  songCount: $('#songCount'),
  heroTitle: $('.hero__title'),
  playerFrame: $('#playerFrame'),
  tapHint: $('#tapHint'),
  adNote: $('#adNote'),
  playerError: $('#playerError'),
  playerErrorText: $('#playerErrorText'),
  playerErrorLink: $('#playerErrorLink'),
  playerRetry: $('#playerRetry'),
  npTitle: $('#npTitle'),
  npArtist: $('#npArtist'),
  trackSeg: $('#trackSeg'),
  trackOnly: $('#trackOnly'),
  stagePanel: $('#stagePanel'),
  studioPanel: $('#studioPanel'),
  studioTitle: $('.studio__title'),
  lyrics: $('#lyrics'),
  lyricsList: $('#lyricsList'),
  lyricsLoading: $('#lyricsLoading'),
  lyricsStatus: $('#lyricsStatus'),
  introTitle: $('#introTitle'),
  introArtist: $('#introArtist'),
  introCredits: $('#introCredits'),
  outroNote: $('#outroNote'),
  stageNotice: $('#stageNotice'),
  stageNoticeText: $('#stageNoticeText'),
  stageNoticeLink: $('#stageNoticeLink'),
  stageEmpty: $('#stageEmpty'),
  emptyTitle: $('#stageEmpty .stageempty__title'),
  stageFailed: $('#stageFailed'),
  failedTitle: $('#stageFailed .stageempty__title'),
  lyricsRetry: $('#lyricsRetry'),
  emptySample: $('#emptySample'),
  emptyStudio: $('#emptyStudio'),
  seekbar: $('#seekbar'),
  timeNow: $('#timeNow'),
  timeTotal: $('#timeTotal'),
  btnPlay: $('#btnPlay'),
  btnRestart: $('#btnRestart'),
  btnBack: $('#btnBack'),
  btnFwd: $('#btnFwd'),
  btnSync: $('#btnSync'),
  tuner: $('#tuner'),
  shiftValue: $('#shiftValue'),
  shiftReset: $('#shiftReset'),
  btnMore: $('#btnMore'),
  sheetMore: $('#sheetMore'),
  moreStudio: $('#moreStudio'),
  moreStage: $('#moreStage'),
  moreSample: $('#moreSample'),
  moreYoutube: $('#moreYoutube'),
  moreCopy: $('#moreCopy'),
  moreExternal: $('#moreExternal'),
  ending: $('#ending'),
  ticket: $('#ticket'),
  ticketNo: $('#ticketNo'),
  ticketCover: $('#ticketCover'),
  ticketTitle: $('#ticketTitle'),
  ticketArtist: $('#ticketArtist'),
  ticketDate: $('#ticketDate'),
  ticketTime: $('#ticketTime'),
  ticketStamp: $('#ticketStamp'),
  ticketName: $('#ticketName'),
  endAgain: $('#endAgain'),
};

const state = {
  site: null,
  songs: [],
  view: 'home',
  song: null,
  track: 'vocal',
  player: null,
  playerLoading: false,
  wantVideo: null,
  userShift: 0,
  firstLine: null, // when the song's first lyric line begins; the tuner value belongs to it
  inVideoByTab: false, // the keyboard went into the video with Tab, not through a click on it
  wantDraft: false, // the link asked for this browser's draft (?draft=1)
  preview: false, // ...and the draft is what the stage shows: a preview of studio work
  sample: false,
  lyricsFor: null, // { id, has }: whether a song has lyrics of its own; has is null when that could not be found out
  lyricsBusy: false, // a lyric request for the stage is under way
  keepPlaying: false,
  scrubbing: false, // the seek bar is being held
  endHeld: false, // ...and the song came to its end meanwhile
  shownSecond: -1,
  shownTotal: -1,
  shownActive: null, // the face the play button shows now
  routed: false, // the first screen of this page load has been shown
  nav: 0,
};

const root = document.documentElement;
const playIcon = $('svg', els.btnPlay);

/**
 * Links opened inside a messenger run in that app's own browser, where video playback is
 * less dependable than in Safari or Chrome. KakaoTalk can hand a page over to the default browser.
 */
const UA = navigator.userAgent || '';
const IN_APP = /KAKAOTALK|Instagram|FBAN|FBAV|FB_IAB|Line\/|NAVER\(inapp|DaumApps|everytimeApp/i.test(UA);
const IN_KAKAOTALK = /KAKAOTALK/i.test(UA);

/** How much of the song the player's clock has covered, for the stamp on the ticket. */
const played = createPlayedClock();

const stage = new Stage({
  scroller: els.lyrics,
  list: els.lyricsList,
  onSeek: (lyricTime) => {
    if (state.player) state.player.playFrom(Math.max(0, lyricTime - lyricShift()));
  },
});

const studio = new Studio({
  root: els.studioPanel,
  getPlayer: () => state.player,
  inApp: IN_APP,
  onPreview: (song, from) => {
    // Start inside the click, where a phone still accepts it, a moment before the first line.
    // The change of screen that follows must then leave the song running.
    state.keepPlaying = true;
    if (state.player) state.player.playFrom(from);
    location.hash = `#/s/${song.id}?draft=1`;
  },
});

/* ---------- routing ---------- */

/** Only "draft" and "sample" are read from the part after "?"; a ?theme= there is for js/themes.js. */
function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, '');
  const cut = raw.indexOf('?');
  const path = cut < 0 ? raw : raw.slice(0, cut);
  const params = new URLSearchParams(cut < 0 ? '' : raw.slice(cut + 1));
  const parts = path.split('/').filter(Boolean);
  let id = '';
  try {
    id = parts[1] ? decodeURIComponent(parts[1]) : '';
  } catch {
    id = '';
  }
  if (parts[0] === 's' && id) return { view: 'stage', songId: id, params };
  if (parts[0] === 'studio' && id) return { view: 'studio', songId: id, params };
  return { view: 'home', songId: '', params };
}

function route() {
  if (!state.site) return; // the song list is still on its way; boot() routes once it is here
  const target = parseRoute();
  const token = ++state.nav;
  endLyricsLoad(); // a request for the screen being left paints nothing any more
  if (state.view === 'studio') {
    studio.leave(); // text typed a moment ago is saved before the screen changes
    noteStudioWork();
  }
  closeDialog(els.ending);
  closeDialog(els.sheetMore);
  // Not on the first route: the palette works while the song list is still loading, and a sheet
  // opened in that time stays open.
  if (state.routed) closeDialog($('#sheetTheme'));
  const held = document.activeElement;
  state.endHeld = false;
  let landing;
  if (target.view === 'home') {
    const left = cards.find((card) => card.song === state.song);
    showHome();
    landing = [left && left.link, els.heroTitle];
  } else {
    const song = state.songs.find((s) => s.id === target.songId);
    if (!song) {
      toast('목록에 없는 곡이에요.');
      location.replace('#/');
      return;
    }
    showPlay(target.view, song, target.params, token);
    landing = target.view === 'studio' ? [els.studioTitle] : [els.npTitle, els.introTitle, els.deck];
  }
  if (focusIsGone(held)) focusFirstShown(landing);
  state.routed = true;
}

function showHome() {
  state.view = 'home';
  els.app.dataset.view = 'home';
  els.viewHome.hidden = false;
  els.viewPlay.hidden = true;
  els.btnMore.hidden = true;
  if (state.player) {
    state.player.setRate(1);
    state.player.stop();
  }
  state.song = null;
  setTuner(false);
  setAwake(false);
  setTapHint(false);
  setAdNote(false);
  root.classList.remove('is-playing', 'has-cover', 'needs-tap', 'is-ad');
  refreshLyricNotes(); // a draft may have been made or cleared since the list was last on screen
  document.title = state.site ? `${state.site.name} · ${state.site.wordmark}` : document.title;
  window.scrollTo(0, 0);
}

async function showPlay(view, song, params, token) {
  const cameFrom = state.view;
  const songChanged = !state.song || state.song.id !== song.id;

  state.view = view;
  els.app.dataset.view = view;
  els.viewHome.hidden = true;
  els.viewPlay.hidden = false;
  els.btnMore.hidden = false;
  els.stagePanel.hidden = view !== 'stage';
  els.studioPanel.hidden = view !== 'studio';
  document.title = `${song.title} · ${state.site.name}`;

  if (songChanged) {
    state.song = song;
    state.track = pickTrack(song);
    state.firstLine = null;
    state.userShift = savedShift(song);
    state.preview = false;
    stage.clear();
    showStagePanel('lyrics');
    els.stageNotice.hidden = true;
    paintNowPlaying();
    paintShift();
    resetTransport(song);
    setBackdrop(song);
    // Say where the visitor has landed: the link that brought them here is gone from the page.
    // Not on the first screen of a visit, where taking the focus would only be a surprise.
    if (state.routed) focusFirstShown([els.npTitle, els.introTitle, els.deck]);
  }
  if (songChanged || (view === 'stage' && cameFrom !== 'stage')) played.reset();
  state.wantDraft = view === 'stage' && params.has('draft');
  state.sample = view === 'stage' && params.has('sample');
  if (!state.wantDraft) state.preview = false; // the route has left the draft preview
  paintShift(); // the tuner may be the visitor's again
  paintMoreLinks(view, song);
  setTuner(false);

  // Start the player without waiting for it: lyrics should not depend on YouTube being quick.
  const video = song.tracks[state.track];
  const keepPlaying = state.keepPlaying && view === 'stage' && !songChanged;
  state.keepPlaying = false;
  // Between two addresses of the same song on the stage (into or out of the sample view, say)
  // only the lyric panel changes: the music goes on.
  const sameStage = view === 'stage' && cameFrom === 'stage' && !songChanged;
  if (songChanged || cameFrom === 'home') ensurePlayer(video, true);
  else if (state.player && !keepPlaying && !sameStage) state.player.pause();
  if (state.player && view !== 'studio') state.player.setRate(1);
  if (view === 'studio') studio.paintSpeed(Boolean(state.player && state.player.rate() < 1));

  if (view === 'stage') {
    await loadStage(song, token);
  } else {
    els.lyricsStatus.textContent = ''; // it was about the stage
    // Until the lyrics are here the studio must not show, time or save the song before this one.
    studio.enter(song);
    const published = await loadPublishedLyrics(song);
    if (token !== state.nav) return;
    // A load that failed goes in as it came: the studio has its own notice for it.
    studio.open(song, published);
    noteStudioWork();
  }
}

/** Lines timed in the studio count as the song's lyrics from then on: the menu stops offering the example. */
function noteStudioWork() {
  if (state.view !== 'studio' || !state.song || !studio.ready()) return;
  noteLyrics(state.song, studio.hasLyrics());
  paintMoreLinks(state.view, state.song);
}

function pickTrack(song) {
  const saved = store.get(`track:${song.id}`);
  return saved && song.tracks[saved] ? saved : defaultTrack(song);
}

/* ---------- home ---------- */

/** One entry per song card: { song, link, chip, asked, published }. published stays null until the probe has answered. */
const cards = [];

/** "가사 준비 중", or "내 초안 있음" when this browser holds a draft. Only once it is known that nothing is published. */
function paintLyricNote(card) {
  const show = card.published === false;
  card.chip.hidden = !show;
  if (show) card.chip.textContent = loadDraft(card.song.id) ? '내 초안 있음' : '가사 준비 중';
}

/**
 * Called whenever the list comes on screen. The probe is one request per song, so it is not
 * sent for a visit that opens a song link and never looks at the list.
 */
function refreshLyricNotes() {
  for (const card of cards) {
    paintLyricNote(card);
    if (card.asked) continue;
    card.asked = true;
    hasPublishedLyrics(card.song).then((published) => {
      card.published = published;
      paintLyricNote(card);
    });
  }
}

function renderHome() {
  els.songCount.textContent = `${state.songs.length}곡`;
  cards.length = 0;
  const items = state.songs.map((song, i) => {
    const chips = el('span', { class: 'songcard__chips' });
    if (song.duration) chips.append(el('span', { class: 'chip', text: formatClock(song.duration) }));
    if (song.tracks.mr) chips.append(el('span', { class: 'chip chip--accent', text: 'MR' }));
    const chip = el('span', { class: 'chip chip--quiet', hidden: true });
    chips.append(chip);

    const cover = el('img', {
      src: coverUrl(primaryVideo(song)),
      alt: '',
      loading: 'lazy',
      decoding: 'async',
      width: '320',
      height: '180',
    });
    const link = el(
      'a',
      { class: 'songcard', href: `#/s/${song.id}` },
      el('span', { class: 'songcard__no', 'aria-hidden': 'true', text: String(i + 1).padStart(2, '0') }),
      el('span', { class: 'songcard__cover' }, cover),
      el(
        'span',
        { class: 'songcard__body' },
        el('span', { class: 'songcard__title', text: song.title }),
        el('span', { class: 'songcard__artist', text: song.artist }),
        chips,
      ),
      el('span', { class: 'songcard__go', 'aria-hidden': 'true' }, icon('arrow')),
    );
    cards.push({ song, link, chip, asked: false, published: null });
    return el('li', {}, link);
  });
  els.songList.replaceChildren(...items);
}

/* ---------- the play view ---------- */

function paintNowPlaying() {
  const song = state.song;
  els.deck.dataset.shape = song.shape;
  els.npTitle.textContent = song.title;
  els.npArtist.textContent = song.artist;
  els.introTitle.textContent = song.title;
  els.introArtist.textContent = song.artist;

  const credits = [];
  if (song.credits.lyricist) credits.push(`작사 ${song.credits.lyricist}`);
  if (song.credits.composer) credits.push(`작곡 ${song.credits.composer}`);
  if (song.credits.arranger) credits.push(`편곡 ${song.credits.arranger}`);
  els.introCredits.textContent = credits.join('  ·  ');
  els.introCredits.hidden = !credits.length;

  const both = Boolean(song.tracks.mr && song.tracks.vocal);
  els.trackSeg.hidden = !both;
  els.trackOnly.hidden = both;
  els.trackOnly.textContent = song.tracks.mr ? 'MR' : '원곡';
  paintTrack();
}

function paintTrack() {
  for (const button of $$('[data-track]', els.trackSeg)) {
    const on = button.dataset.track === state.track;
    button.classList.toggle('is-on', on);
    button.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}

function setTrack(kind) {
  const song = state.song;
  if (!song || !song.tracks[kind] || kind === state.track) return;
  state.track = kind;
  store.set(`track:${song.id}`, kind);
  paintTrack();
  paintMoreLinks(state.view, song); // "YouTube에서 이 곡 보기" follows the version being played
  // So does the link in an error that stays up (the player itself never loaded).
  els.playerErrorLink.href = watchUrl(song);
  const player = state.player;
  if (!player) {
    state.wantVideo = song.tracks[kind];
    return;
  }
  hidePlayerError(); // whatever went wrong was about the version being left
  // Both versions share one timeline, so carry the position over. After the last note, or
  // within its last second, there is nothing left to carry: the other version starts at the top.
  const total = totalSeconds();
  const now = player.time();
  const at = player.state() === PS.ENDED || (total > 0 && now >= total - 1) ? 0 : now;
  // A start that is under way (an ad, a slow load) counts as playing: cueing would cancel it.
  if (player.isPlaying() || player.isStarting()) player.load(song.tracks[kind], at);
  else player.cue(song.tracks[kind], at);
  paintPlayButton();
  toast(kind === 'mr' ? 'MR로 바꿨어요.' : '원곡으로 바꿨어요. 목소리를 따라 불러 보세요.');
}

function setBackdrop(song) {
  root.style.setProperty('--cover', `url("${coverUrl(primaryVideo(song))}")`);
  root.dataset.coverShape = song.shape;
  root.classList.add('has-cover');
}

/* ---------- lyrics on the stage ---------- */

/** A request quicker than this (ms) swaps straight to its result, with no loading line in between. */
const LOADING_AFTER = 300;
let loadingTimer = 0;

/** The three faces of the stage panel: the lyric view, "no lyrics yet", and "could not load them". */
function showStagePanel(which) {
  els.lyrics.hidden = which !== 'lyrics';
  els.stageEmpty.hidden = which !== 'empty';
  els.stageFailed.hidden = which !== 'failed';
  els.lyricsStatus.textContent = which === 'failed' ? els.failedTitle.textContent : '';
  // The button that asked for this may have gone with its panel ("예시로 화면 미리 보기", "다시 시도").
  if (focusIsGone()) focusFirstShown([els.lyrics, els.emptyTitle, els.failedTitle]);
}

function beginLyricsLoad() {
  clearTimeout(loadingTimer);
  state.lyricsBusy = true;
  // Not the disabled attribute: a button that is switched off loses the focus.
  els.lyricsRetry.setAttribute('aria-disabled', 'true');
  loadingTimer = setTimeout(() => {
    // Slow enough to say so. What the panel showed until now belonged to the request before.
    stage.clear();
    els.stageNotice.hidden = true;
    showStagePanel('lyrics');
    els.lyricsLoading.hidden = false;
  }, LOADING_AFTER);
}

function endLyricsLoad() {
  clearTimeout(loadingTimer);
  state.lyricsBusy = false;
  els.lyricsLoading.hidden = true;
  els.lyricsRetry.removeAttribute('aria-disabled');
}

/** true or false once a song's own lyrics have been looked for; null while that is not known. */
function knownLyrics(song) {
  return state.lyricsFor && state.lyricsFor.id === song.id ? state.lyricsFor.has : null;
}

function noteLyrics(song, has) {
  state.lyricsFor = { id: song.id, has };
}

/** What a loadLyrics result says about the song: it has lyrics, it has none, or nobody could tell (null). */
const lyricsIn = (result) => (result.lines.length > 0 ? true : result.failed ? null : false);

/**
 * Loads what the stage should show for the current route and paints it. Also what "다시 시도" runs.
 * Whoever calls it passes the navigation token it started under: an answer that arrives after
 * the visitor has moved on is dropped.
 */
async function loadStage(song, token) {
  if (state.sample) {
    endLyricsLoad();
    paintStageLyrics(song, { source: 'sample', lines: sampleLyrics(song.duration) });
    if (knownLyrics(song) !== null) return;
    // The notice under the player depends on whether the song has lyrics of its own. Ask quietly.
    const real = await loadLyrics(song);
    if (token !== state.nav) return;
    noteLyrics(song, lyricsIn(real));
    paintStageNotice(song, 'sample');
    paintMoreLinks(state.view, song);
    return;
  }
  beginLyricsLoad();
  const result = await loadLyrics(song, { preferDraft: state.wantDraft });
  if (token !== state.nav) return;
  endLyricsLoad();
  noteLyrics(song, lyricsIn(result));
  paintStageLyrics(song, result);
  paintMoreLinks(state.view, song);
}

function paintStageLyrics(song, result) {
  const has = result.lines.length > 0;
  // A "?draft=1" link opened where there is no draft shows the published lyrics: an ordinary visit.
  state.preview = state.wantDraft && result.source === 'draft';
  if (has && result.source !== 'sample' && !state.preview) {
    // Now that the lines are here it shows whether the tuner value was found for these.
    state.firstLine = result.lines[0].t;
    state.userShift = savedShift(song);
  }
  if (!has) state.firstLine = null; // nothing here to tune, even if there was a moment ago
  paintShift();
  if (!tunable()) setTuner(false);

  showStagePanel(has ? 'lyrics' : result.failed ? 'failed' : 'empty');
  els.emptySample.href = `#/s/${song.id}?sample=1`;
  els.emptyStudio.href = `#/studio/${song.id}`;

  if (!has) {
    stage.clear();
    els.stageNotice.hidden = true;
    return;
  }
  stage.setLyrics(result.lines, song.duration);
  paintStageNotice(song, result.source);
  els.outroNote.textContent = result.source !== 'lrclib' ? '' : result.ownTimes ? '가사 제공 · LRCLIB' : '가사 싱크 제공 · LRCLIB';
}

/** The line above the lyrics that says when they are not the song's published ones. */
function paintStageNotice(song, source) {
  const studioLink = `#/studio/${song.id}`;
  let notice = null;
  if (source === 'draft') notice = ['이 브라우저에만 저장된 초안이에요.', '스튜디오로', studioLink];
  else if (source === 'sample') {
    // On a song that has lyrics the way out is back to them, not into the studio.
    notice =
      knownLyrics(song) === true
        ? ['자리만 채워 둔 예시 문장이에요.', '원래 가사로 돌아가기', `#/s/${song.id}`]
        : ['자리만 채워 둔 예시 문장이에요.', '진짜 가사 넣기', studioLink];
  }
  els.stageNotice.hidden = !notice;
  if (notice) {
    els.stageNoticeText.textContent = notice[0];
    els.stageNoticeLink.textContent = notice[1];
    els.stageNoticeLink.href = notice[2];
  }
  // "원래 가사로 돌아가기" goes with its notice.
  if (focusIsGone()) focusFirstShown([els.lyrics]);
}

function paintMoreLinks(view, song) {
  els.moreStudio.href = `#/studio/${song.id}`;
  els.moreStage.href = `#/s/${song.id}`;
  els.moreSample.href = `#/s/${song.id}?sample=1`;
  els.moreStudio.hidden = view === 'studio';
  els.moreStage.hidden = view !== 'studio';
  // The example is for seeing the stage before a song has lyrics. Where it has some (or that is
  // not known yet) it would only replace them, and it is no use while it is already showing.
  els.moreSample.hidden = knownLyrics(song) !== false || (view === 'stage' && state.sample);
  els.moreYoutube.href = watchUrl(song);
  // Not in the studio: the draft stays behind in this browser, and over there it would look lost.
  els.moreExternal.hidden = !IN_KAKAOTALK || view === 'studio';
  if (IN_KAKAOTALK) {
    els.moreExternal.href = `kakaotalk://web/openExternal?url=${encodeURIComponent(songLink(song))}`;
  }
}

/** The version being played, on YouTube itself. */
function watchUrl(song) {
  return `https://www.youtube.com/watch?v=${song.tracks[state.track]}`;
}

function songLink(song) {
  return `${location.origin}${location.pathname}#/s/${song.id}`;
}

/* ---------- player ---------- */

const TAP_HINT = '재생이 시작되지 않으면 영상 속 재생 버튼을 한 번 눌러 주세요.';
const TAP_HINT_IN_APP = ' 메신저 앱 안에서 보고 있다면 Safari나 Chrome에서 열어 보세요.';
const AD_NOTE = '광고가 끝나면 노래가 바로 시작돼요.';

/**
 * The two status lines beside the player stay in the page; only their text comes and goes.
 * A screen reader announces text that changes inside a status region, but not always a region
 * that merely stops being hidden. While a line is empty it makes no box at all ("contents"):
 * nothing to see and no gap in the layout, yet still there for assistive technology.
 * css/base.css is meant to say the same with ".taphint:empty"; this keeps it true without it.
 */
function setStatusLine(node, ...parts) {
  node.replaceChildren(...parts);
  node.style.display = parts.length ? '' : 'contents';
}

function setTapHint(blocked) {
  if (!blocked) setStatusLine(els.tapHint);
  else if (IN_APP) setStatusLine(els.tapHint, TAP_HINT, el('span', { id: 'tapHintInApp', text: TAP_HINT_IN_APP }));
  else setStatusLine(els.tapHint, TAP_HINT);
  root.classList.toggle('needs-tap', blocked);
}

function setAdNote(showing) {
  if (showing) setStatusLine(els.adNote, AD_NOTE);
  else setStatusLine(els.adNote);
  root.classList.toggle('is-ad', showing);
}

async function ensurePlayer(videoId, recue) {
  state.wantVideo = videoId;
  hidePlayerError();
  if (state.player) {
    if (recue) state.player.cue(videoId, 0);
    return;
  }
  if (state.playerLoading) return; // it cues state.wantVideo as soon as it is ready
  state.playerLoading = true;
  try {
    const mount = el('div', { id: 'ytMount' });
    els.playerFrame.replaceChildren(mount);
    const player = await createPlayer(mount, {
      videoId,
      onState: onPlayerState,
      onError: (code) => {
        showPlayerError(describeError(code));
        paintPlayButton(); // an error cancels a start that was under way
      },
      onBlocked: (blocked) => {
        setTapHint(blocked);
        paintPlayButton();
      },
      onAd: setAdNote,
    });
    state.player = player;
    if (state.view === 'home') player.stop();
    else if (state.wantVideo && state.wantVideo !== videoId) player.cue(state.wantVideo, 0);
  } catch (err) {
    console.warn('[small stage] player failed to start', err);
    // Whatever is left in the frame belongs to nobody; "다시 시도" and the play button build a new one.
    els.playerFrame.replaceChildren();
    showPlayerError('YouTube 플레이어를 불러오지 못했어요. 연결 상태나 광고 차단 설정을 확인해 주세요.');
  } finally {
    state.playerLoading = false;
  }
}

function showPlayerError(message) {
  els.playerErrorText.textContent = message;
  els.playerErrorLink.href = state.song ? watchUrl(state.song) : 'https://www.youtube.com/';
  els.playerError.hidden = false;
  els.playerRetry.hidden = Boolean(state.player);
}

function hidePlayerError() {
  els.playerError.hidden = true;
  if (focusIsGone()) focusFirstShown([els.btnPlay]);
}

function onPlayerState(code) {
  const player = state.player;
  if (player) {
    // What was played up to this moment is counted before anything changes. After the last
    // note the clock may stop a hair short of the full length.
    const t = code === PS.ENDED ? Math.max(player.time(), totalSeconds()) : player.time();
    played.sample(t, code === PS.PLAYING, performance.now(), player.rate());
  }
  // A click on the video itself leaves the keyboard inside it, where Space and the arrow keys do
  // nothing (measured). Someone who went there with Tab stays: the video's buttons are theirs.
  const focused = document.activeElement;
  if (focused && focused.tagName === 'IFRAME' && !state.inVideoByTab) focused.blur();

  const playing = code === PS.PLAYING || code === PS.BUFFERING;
  root.classList.toggle('is-playing', playing);
  paintPlayButton();
  setAwake(playing);
  // Without a player of our own the error on screen is "the player did not load": it stays.
  if (code === PS.PLAYING && player) hidePlayerError();
  if (state.view === 'studio') studio.onPlayerState();
  if (code === PS.ENDED) onEnded();
}

function onEnded() {
  if (state.view !== 'stage' || !state.song) return;
  // Only the song itself ending counts, never something that ran in front of it.
  if (!state.player || !state.player.hasStarted()) return;
  if (state.scrubbing) {
    // The seek bar is in the visitor's hand, on the way to another moment of the song: a ticket
    // would open under the finger. Letting go of the bar decides (see wire()).
    state.endHeld = true;
    return;
  }
  if (state.preview) toast('미리 보기가 끝났어요.');
  else if (!state.sample) showEnding();
  played.reset(); // the next run through is counted on its own
}

/**
 * The song is sounding, or a start is under way (loading, or an ad in front of the song).
 * A start that waits for a tap on the video itself is not under way: only the visitor can
 * get it going, so the page's button goes back to offering play. Neither is the start of a
 * video that answered with an error.
 */
function isActive(player) {
  return player.isPlaying() || (player.isStarting() && !player.isBlocked() && !player.hasError());
}

/** The play button shows what a press will do. */
function paintPlayButton() {
  const active = Boolean(state.player) && isActive(state.player);
  if (active === state.shownActive) return;
  state.shownActive = active;
  setIcon(playIcon, active ? 'pause' : 'play');
  els.btnPlay.setAttribute('aria-label', active ? '일시정지' : '재생');
}

function togglePlay() {
  const player = state.player;
  if (!player) {
    if (state.playerLoading) toast('영상을 불러오는 중이에요. 잠시만요.');
    else if (state.song) {
      // The player never arrived (blocked, or no connection): a press is a reason to try again.
      toast('플레이어를 다시 불러 볼게요.');
      ensurePlayer(state.song.tracks[state.track], true);
    }
    return;
  }
  if (isActive(player)) player.pause();
  else player.play();
  paintPlayButton();
}

function totalSeconds() {
  return (state.player && state.player.duration()) || (state.song && state.song.duration) || 0;
}

function seekTo(seconds) {
  if (!state.player) return;
  const total = totalSeconds();
  // Stay clear of the very end, where a seek would finish the song. Without a known length
  // there is no end to stay clear of, and clamping would send every seek to 0.
  state.player.seek(total > 0 ? clamp(seconds, 0, Math.max(0, total - 0.25)) : Math.max(0, seconds));
}

function seekBy(delta) {
  const player = state.player;
  // Past the last note there is nothing to skip to; it would only play the end and print the ticket again.
  if (!player || (delta > 0 && player.state() === PS.ENDED)) return;
  seekTo(player.time() + delta);
}

function restart() {
  if (!state.player) return;
  played.reset();
  state.player.playFrom(0);
  paintPlayButton();
}

/* ---------- transport ---------- */

function paintSeekFill(seconds, total) {
  els.seekbar.style.setProperty('--played', total > 0 ? String(clamp(seconds / total, 0, 1)) : '0');
}

function resetTransport(song) {
  state.shownSecond = -1;
  state.shownTotal = -1;
  els.seekbar.max = String(song.duration || 0);
  els.seekbar.value = '0';
  els.timeNow.textContent = '0:00';
  els.timeTotal.textContent = formatClock(song.duration);
  paintSeekFill(0, song.duration);
}

const shiftKey = (song) => `shift:${song.id}`;

/** The tuner value kept for a song, unless its offset in data/songs.json or its lyrics have been re-timed since. */
function savedShift(song) {
  const saved = store.get(shiftKey(song));
  if (saved == null) return 0;
  const shift = readShift(saved, song.offset, state.firstLine);
  const packed = packShift(shift, song.offset, state.firstLine);
  if (!packed) store.remove(shiftKey(song)); // stale: it must not come back later
  else if (state.firstLine != null && saved.first !== state.firstLine) store.set(shiftKey(song), packed); // tied to these lines now
  return shift;
}

/**
 * Are there lyrics on the stage that the visitor may tune? Not in a draft preview: it has to show the
 * lines exactly where the studio put them, or a leftover value would be "fixed" into the draft. And
 * not in the sample view: its lines belong to no recording, and what suits them would later move the
 * real ones.
 */
function tunable() {
  return state.firstLine != null && !state.preview && !state.sample;
}

/** The visitor's own correction, in seconds. */
function userShift() {
  return tunable() ? state.userShift : 0;
}

function lyricShift() {
  return (state.song ? state.song.offset : 0) + userShift();
}

function paintShift() {
  const v = userShift();
  els.shiftValue.textContent = v === 0 ? '0.0초' : `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}초`;
  // Not the disabled attribute: pressing it is what switches it off, and it would lose the focus.
  els.shiftReset.setAttribute('aria-disabled', v === 0 ? 'true' : 'false');
  els.btnSync.classList.toggle('is-set', v !== 0);
  // Disabled, not hidden: the row of buttons keeps its shape.
  els.btnSync.disabled = !tunable();
}

function setShift(value) {
  if (!state.song || !tunable()) return;
  state.userShift = tidyShift(value);
  const packed = packShift(state.userShift, state.song.offset, state.firstLine);
  if (packed) store.set(shiftKey(state.song), packed);
  else store.remove(shiftKey(state.song));
  paintShift();
}

function setTuner(open) {
  const show = open && tunable();
  els.tuner.hidden = !show;
  els.btnSync.setAttribute('aria-expanded', show ? 'true' : 'false');
}

function frame() {
  requestAnimationFrame(frame);
  if (state.view === 'home' || !state.song) return;

  const player = state.player;
  const t = player ? player.time() : 0;
  const total = totalSeconds();

  if (total !== state.shownTotal) {
    state.shownTotal = total;
    els.seekbar.max = String(total);
    els.timeTotal.textContent = formatClock(total);
  }
  const shown = state.scrubbing ? Number(els.seekbar.value) : t;
  if (!state.scrubbing) els.seekbar.value = String(t);
  const second = Math.floor(shown);
  if (second !== state.shownSecond) {
    state.shownSecond = second;
    els.timeNow.textContent = formatClock(shown);
    els.seekbar.setAttribute('aria-valuetext', `${formatClock(shown)} / ${formatClock(total)}`);
  }
  paintSeekFill(shown, total);
  paintPlayButton(); // a start can be asked for or cancelled without the player reporting a new state
  if (player) played.sample(t, player.state() === PS.PLAYING, performance.now(), player.rate());

  if (state.view === 'stage') stage.update(shown + lyricShift());
  else studio.update(t);
}

/* ---------- ending ---------- */

/**
 * Two things about the ticket that depend on the fonts of the theme and on the visitor's text size:
 * a long name is set smaller, so that all of it is on the picture people send each other, and the
 * notches sit on the dashed line.
 */
function fitTicket() {
  const { ticket, ticketName } = els;
  ticketName.style.fontSize = '';
  const room = ticketName.clientWidth;
  if (room) {
    const style = getComputedStyle(ticketName);
    const size = parseFloat(style.fontSize);
    const spacing = parseFloat(style.letterSpacing) || 0;
    const pen = document.createElement('canvas').getContext('2d');
    pen.font = `${style.fontStyle} ${style.fontWeight} ${size}px ${style.fontFamily}`;
    /** The font size at which this text is no wider than the field; '' when it fits as it is. */
    const fitting = (text) => {
      const needs = pen.measureText(text).width + text.length * spacing + 2;
      return needs > room ? `${Math.max(size * 0.5, (size * room) / needs).toFixed(1)}px` : '';
    };
    // While it is typed in the field keeps its size: iPhones zoom in on a field with small text.
    // So the prompt of an empty field has a size of its own.
    if (document.activeElement !== ticketName) ticketName.style.fontSize = fitting(ticketName.value);
    ticketName.style.setProperty('--prompt-size', fitting(ticketName.placeholder));
  }
  const tear = $('.ticket__tear', ticket);
  const below = ticket.offsetHeight - tear.offsetTop - tear.offsetHeight / 2;
  if (below > 0) ticket.style.setProperty('--tear', `calc(100% - ${below}px)`);
}

function showEnding() {
  const song = state.song;
  const total = totalSeconds();
  const count = (Number(store.get('sung', 0)) || 0) + 1;
  store.set('sung', count);

  const today = new Date();
  const two = (n) => String(n).padStart(2, '0');
  els.ticketNo.textContent = `No. ${String(count).padStart(4, '0')}`;
  els.ticketCover.src = coverUrl(primaryVideo(song));
  els.ticketTitle.textContent = song.title;
  els.ticketArtist.textContent = song.artist;
  els.ticketDate.textContent = `${today.getFullYear()}.${two(today.getMonth() + 1)}.${two(today.getDate())}`;
  els.ticketTime.textContent = formatClock(total);
  els.ticketStamp.textContent = sangItThrough(played.seconds(), total) ? '완창' : '참 잘했어요';
  els.ticketName.value = store.get('name', '') || '';
  els.ticketName.style.fontSize = '';
  // A sheet that was open would still be there, underneath, when the ticket is closed.
  closeDialog(els.sheetMore);
  closeDialog($('#sheetTheme'));
  openDialog(els.ending);
  fitTicket();
  // The ticket takes the focus, not the name field (a phone would raise its keyboard over the
  // ticket) and not a button (a Space or Enter still held from the song would press it).
  els.ticket.focus({ preventScroll: true });
}

/* ---------- sharing ---------- */

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Older browsers and some in-app browsers: copy through a throwaway text field.
    const field = el('textarea', { readonly: '', 'aria-hidden': 'true', style: 'position:fixed;top:0;left:0;opacity:0' });
    field.value = text;
    document.body.append(field);
    field.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    field.remove();
    return ok;
  }
}

/* ---------- keeping the screen awake while singing ---------- */

const awake = createAwake(
  () => navigator.wakeLock.request('screen'),
  () => 'wakeLock' in navigator && document.visibilityState === 'visible',
);
const setAwake = (on) => awake.set(on);

/* ---------- wiring ---------- */

function wire() {
  setTapHint(false);
  setAdNote(false);
  els.btnPlay.addEventListener('click', togglePlay);
  els.btnRestart.addEventListener('click', restart);
  els.btnBack.addEventListener('click', () => seekBy(-10));
  els.btnFwd.addEventListener('click', () => seekBy(10));

  els.seekbar.addEventListener('pointerdown', () => {
    state.scrubbing = true;
  });
  els.seekbar.addEventListener('input', () => {
    state.scrubbing = true;
  });
  els.seekbar.addEventListener('change', () => {
    state.scrubbing = false;
    state.endHeld = false; // the song goes on from where the bar was let go
    seekTo(Number(els.seekbar.value));
  });
  const endScrub = () =>
    setTimeout(() => {
      state.scrubbing = false;
      if (!state.endHeld) return;
      // The song ended under the finger and the bar was let go where it was: that was the end after all.
      state.endHeld = false;
      onEnded();
    }, 80);
  els.seekbar.addEventListener('pointerup', endScrub);
  els.seekbar.addEventListener('pointercancel', endScrub);
  els.seekbar.addEventListener('blur', endScrub);
  // A slider's own keys are no use here: the arrows would move a tenth of a second, and End
  // would run the song out and print a ticket. The arrows jump 5 s, like everywhere on the stage.
  els.seekbar.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const jump = { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5 }[event.key];
    if (jump) {
      event.preventDefault();
      seekBy(jump);
    } else if (['Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
      event.preventDefault();
    }
  });

  els.trackSeg.addEventListener('click', (event) => {
    const button = event.target.closest('[data-track]');
    if (button) setTrack(button.dataset.track);
  });

  els.btnSync.addEventListener('click', () => setTuner(els.tuner.hidden));
  for (const button of $$('[data-shift]', els.tuner)) {
    button.addEventListener('click', () => setShift(state.userShift + Number(button.dataset.shift)));
  }
  els.shiftReset.addEventListener('click', () => setShift(0));

  els.playerRetry.addEventListener('click', () => {
    if (state.song) ensurePlayer(state.song.tracks[state.track], true);
  });

  els.lyricsRetry.addEventListener('click', async () => {
    const song = state.song;
    if (!song || state.view !== 'stage' || state.lyricsBusy) return; // one request at a time
    hideToast(); // "아직 가사를 불러오지 못했어요" from the press before
    const token = state.nav;
    await loadStage(song, token);
    if (token !== state.nav || els.stageFailed.hidden) return;
    // Failed again. Offline that takes no time at all and the panel looks exactly as before,
    // so say that the press was heard.
    toast('아직 가사를 불러오지 못했어요. 잠시 뒤에 다시 시도해 주세요.');
  });

  // "more" sheet
  wireDialog(els.sheetMore);
  els.btnMore.addEventListener('click', () => {
    noteStudioWork();
    openDialog(els.sheetMore);
  });
  for (const link of $$('a', els.sheetMore)) link.addEventListener('click', () => closeDialog(els.sheetMore));
  els.moreCopy.addEventListener('click', async () => {
    closeDialog(els.sheetMore);
    const link = state.song ? songLink(state.song) : location.href;
    toast((await copyText(link)) ? '링크를 복사했어요. 친구에게 붙여 넣어 보내 보세요.' : '복사하지 못했어요. 주소창의 링크를 직접 복사해 주세요.');
  });
  const sizes = $$('[data-size]', els.sheetMore);
  const paintSize = (size) => {
    root.dataset.lyricSize = size;
    for (const button of sizes) {
      const on = button.dataset.size === size;
      button.classList.toggle('is-on', on);
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  };
  for (const button of sizes) {
    button.addEventListener('click', () => {
      store.set('lyricSize', button.dataset.size);
      paintSize(button.dataset.size);
    });
  }
  const savedSize = store.get('lyricSize', 'm');
  paintSize(['s', 'm', 'l'].includes(savedSize) ? savedSize : 'm');

  // ending
  wireDialog(els.ending);
  els.endAgain.addEventListener('click', () => {
    closeDialog(els.ending);
    restart();
  });
  els.ticketName.addEventListener('input', () => store.set('name', els.ticketName.value.slice(0, 12)));
  els.ticketName.addEventListener('focus', fitTicket);
  els.ticketName.addEventListener('blur', fitTicket);
  const refitTicket = () => {
    if (els.ending.hasAttribute('open')) fitTicket();
  };
  window.addEventListener('resize', refitTicket);
  // A theme's own font may still be on its way when its first ticket opens.
  if (document.fonts && document.fonts.addEventListener) document.fonts.addEventListener('loadingdone', refitTicket);
  // "Done" on a phone keyboard: put the keyboard away so the ticket can be captured.
  els.ticketName.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) els.ticketName.blur();
  });

  const isSpace = (event) => event.code === 'Space' || event.key === ' ';
  let spaceUsed = false; // the Space that is down right now was taken as a shortcut
  // Tab has just moved the focus: the next Space or Enter is meant for the control it went to.
  // After that Space is the studio's tap key again, except on the buttons one presses several times.
  const PRESS_AGAIN = '[data-tool], #tapUndo, #btnBack, #btnFwd';
  let tabbed = false;
  let tabAt = -Infinity;
  document.addEventListener('pointerdown', () => (tabbed = false), true);
  // The page is left for the video (or for another window): with Tab, or with a click on it?
  window.addEventListener('blur', (event) => {
    state.inVideoByTab = event.timeStamp - tabAt < 300;
    studio.letGo(); // the key or finger may come up where this page does not hear of it
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Tab') {
      tabbed = true;
      tabAt = event.timeStamp;
    }
    if (isSpace(event)) {
      if (!event.repeat) spaceUsed = false;
      else if (!spaceUsed) return; // held down on a control, which gets its click when the key comes up
    }
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (document.querySelector('dialog[open]')) return;
    if (state.view === 'studio') {
      if (studio.handleKey(event, tabbed)) {
        event.preventDefault();
        if (isSpace(event)) spaceUsed = true;
      } else if (isSpace(event) || event.key === 'Enter') {
        tabbed = tabbed && Boolean(event.target.closest && event.target.closest(PRESS_AGAIN));
      }
      return;
    }
    if (state.view !== 'stage' || isTypingTarget(event.target)) return;
    const onControl = event.target.closest && event.target.closest('button, a, summary');
    if (isSpace(event) && !onControl) {
      event.preventDefault();
      spaceUsed = true;
      if (!event.repeat) togglePlay();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      seekBy(-5);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      seekBy(5);
    }
  });
  // A Space that was used as a shortcut (a tap in the studio) must not also "click" whichever
  // button has the focus. Any other Space is left alone, and so is every key inside an open sheet.
  document.addEventListener('keyup', (event) => {
    studio.release(event.code || event.key);
    if (!isSpace(event)) return;
    const used = spaceUsed;
    spaceUsed = false;
    if (used && !document.querySelector('dialog[open]')) event.preventDefault();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      studio.leave(); // a phone may never bring this page back
      return;
    }
    if (state.player && state.player.isPlaying()) setAwake(true);
  });
  addEventListener('pagehide', () => studio.leave());
  addEventListener('hashchange', route);
}

function applySite(site) {
  for (const node of $$('.js-wordmark')) node.textContent = site.wordmark;
  for (const node of $$('.js-sitename')) node.textContent = site.name;
}

async function boot() {
  wire();
  initThemes(); // needs no song list: the palette button works while the list is on its way
  // index.html holds the "loading" item from the start, out of sight; it is only shown when the
  // list takes a moment, so an ordinary visit does not see it flash by.
  const loadingItem = $('li', els.songList);
  const slow = setTimeout(() => {
    if (loadingItem) loadingItem.classList.remove('visually-hidden');
  }, LOADING_AFTER);
  try {
    const registry = await loadRegistry();
    state.site = registry.site;
    state.songs = registry.songs;
  } catch (err) {
    console.error('[small stage] could not load the song list', err);
    els.songList.replaceChildren(
      el('li', { class: 'songlist__error', text: '곡 목록을 불러오지 못했어요. 새로고침해 주세요.' }),
    );
    return;
  } finally {
    clearTimeout(slow);
  }
  useSiteTheme(state.site.theme);
  applySite(state.site);
  renderHome();
  route();
  requestAnimationFrame(frame);
}

boot();
