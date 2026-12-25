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
import { initThemes } from './themes.js';
import { $, $$, el, icon, setIcon, toast, openDialog, closeDialog, wireDialog, clamp, isTypingTarget } from './ui.js';

const els = {
  app: $('#app'),
  viewHome: $('#viewHome'),
  viewPlay: $('#viewPlay'),
  deck: $('#deck'),
  songList: $('#songList'),
  songCount: $('#songCount'),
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
  lyrics: $('#lyrics'),
  lyricsList: $('#lyricsList'),
  introTitle: $('#introTitle'),
  introArtist: $('#introArtist'),
  introCredits: $('#introCredits'),
  outroNote: $('#outroNote'),
  stageNotice: $('#stageNotice'),
  stageNoticeText: $('#stageNoticeText'),
  stageNoticeLink: $('#stageNoticeLink'),
  stageEmpty: $('#stageEmpty'),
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
  tapHintInApp: $('#tapHintInApp'),
  ending: $('#ending'),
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
  preview: false,
  sample: false,
  keepPlaying: false,
  scrubbing: false,
  played: 0,
  lastFrame: 0,
  shownSecond: -1,
  shownTotal: -1,
  nav: 0,
};

const root = document.documentElement;
const playIcon = $('svg', els.btnPlay);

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
  onPreview: (song, from) => {
    // Start inside the click, where a phone still accepts it, a moment before the first line.
    // The change of screen that follows must then leave the song running.
    state.keepPlaying = true;
    if (state.player) state.player.playFrom(from);
    location.hash = `#/s/${song.id}?draft=1`;
  },
});

/* ---------- routing ---------- */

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
  const target = parseRoute();
  const token = ++state.nav;
  closeDialog(els.ending);
  closeDialog(els.sheetMore);
  if (target.view === 'home') {
    showHome();
    return;
  }
  const song = state.songs.find((s) => s.id === target.songId);
  if (!song) {
    toast('목록에 없는 곡이에요.');
    location.replace('#/');
    return;
  }
  showPlay(target.view, song, target.params, token);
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
  root.classList.remove('is-playing', 'has-cover', 'needs-tap', 'is-ad');
  document.title = state.site ? `${state.site.name} · ${state.site.wordmark}` : document.title;
  window.scrollTo(0, 0);
}

async function showPlay(view, song, params, token) {
  const cameFromHome = state.view === 'home';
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
    state.userShift = Number(store.get(`shift:${song.id}`, 0)) || 0;
    state.played = 0;
    stage.clear();
    paintNowPlaying();
    paintShift();
    resetTransport(song);
    setBackdrop(song);
  }
  paintMoreLinks(view, song);
  setTuner(false);

  // Start the player without waiting for it: lyrics should not depend on YouTube being quick.
  const video = song.tracks[state.track];
  const keepPlaying = state.keepPlaying && view === 'stage' && !songChanged;
  state.keepPlaying = false;
  if (songChanged || cameFromHome) ensurePlayer(video, true);
  else if (state.player && !keepPlaying) state.player.pause();
  if (state.player && view !== 'studio') state.player.setRate(1);
  if (view === 'studio') studio.paintSpeed(Boolean(state.player && state.player.rate() < 1));

  if (view === 'stage') {
    state.preview = params.has('draft');
    state.sample = params.has('sample');
    els.stageEmpty.hidden = true;
    els.stageNotice.hidden = true;
    const result = state.sample
      ? { source: 'sample', lines: sampleLyrics(song.duration) }
      : await loadLyrics(song, { preferDraft: state.preview });
    if (token !== state.nav) return;
    paintStageLyrics(song, result);
  } else {
    const published = await loadPublishedLyrics(song);
    if (token !== state.nav) return;
    studio.open(song, published);
  }
}

function pickTrack(song) {
  const saved = store.get(`track:${song.id}`);
  return saved && song.tracks[saved] ? saved : defaultTrack(song);
}

/* ---------- home ---------- */

function renderHome() {
  els.songCount.textContent = `${state.songs.length}곡`;
  const items = state.songs.map((song, i) => {
    const chips = el('span', { class: 'songcard__chips' });
    if (song.duration) chips.append(el('span', { class: 'chip', text: formatClock(song.duration) }));
    if (song.tracks.mr) chips.append(el('span', { class: 'chip chip--accent', text: 'MR' }));
    const pending = el('span', { class: 'chip chip--quiet', hidden: true });
    chips.append(pending);
    hasPublishedLyrics(song).then((published) => {
      if (published) return;
      pending.textContent = loadDraft(song.id) ? '내 초안 있음' : '가사 준비 중';
      pending.hidden = false;
    });

    const cover = el('img', {
      src: coverUrl(primaryVideo(song)),
      alt: '',
      loading: 'lazy',
      decoding: 'async',
      width: '320',
      height: '180',
    });
    return el(
      'li',
      {},
      el(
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
      ),
    );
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
  const player = state.player;
  if (!player) {
    state.wantVideo = song.tracks[kind];
    return;
  }
  // Both versions share one timeline, so carry the position over.
  const at = player.time();
  if (player.isPlaying()) player.load(song.tracks[kind], at);
  else player.cue(song.tracks[kind], at);
  toast(kind === 'mr' ? 'MR로 바꿨어요.' : '원곡으로 바꿨어요. 목소리를 따라 불러 보세요.');
}

function setBackdrop(song) {
  root.style.setProperty('--cover', `url("${coverUrl(primaryVideo(song))}")`);
  root.dataset.coverShape = song.shape;
  root.classList.add('has-cover');
}

function paintStageLyrics(song, result) {
  const has = result.lines.length > 0;
  els.lyrics.hidden = !has;
  els.stageEmpty.hidden = has;
  els.emptySample.href = `#/s/${song.id}?sample=1`;
  els.emptyStudio.href = `#/studio/${song.id}`;

  if (!has) {
    stage.clear();
    els.stageNotice.hidden = true;
    return;
  }
  stage.setLyrics(result.lines, song.duration);

  const notices = {
    draft: ['이 기기에만 저장된 초안이에요.', '스튜디오로', `#/studio/${song.id}`],
    sample: ['자리만 채워 둔 예시 문장이에요.', '진짜 가사 넣기', `#/studio/${song.id}`],
  };
  const notice = notices[result.source];
  els.stageNotice.hidden = !notice;
  if (notice) {
    els.stageNoticeText.textContent = notice[0];
    els.stageNoticeLink.textContent = notice[1];
    els.stageNoticeLink.href = notice[2];
  }
  els.outroNote.textContent = result.source === 'lrclib' ? '가사 싱크 제공 · LRCLIB' : '';
}

/**
 * Links opened inside a messenger run in that app's own browser, where video playback is
 * less dependable than in Safari or Chrome. KakaoTalk can hand a page over to the default browser.
 */
const UA = navigator.userAgent || '';
const IN_APP = /KAKAOTALK|Instagram|FBAN|FBAV|FB_IAB|Line\/|NAVER\(inapp|DaumApps|everytimeApp/i.test(UA);
const IN_KAKAOTALK = /KAKAOTALK/i.test(UA);

function paintMoreLinks(view, song) {
  els.moreStudio.href = `#/studio/${song.id}`;
  els.moreStage.href = `#/s/${song.id}`;
  els.moreSample.href = `#/s/${song.id}?sample=1`;
  els.moreStudio.hidden = view === 'studio';
  els.moreStage.hidden = view !== 'studio';
  els.moreYoutube.href = `https://www.youtube.com/watch?v=${song.tracks[state.track]}`;
  els.moreExternal.hidden = !IN_KAKAOTALK;
  if (IN_KAKAOTALK) {
    els.moreExternal.href = `kakaotalk://web/openExternal?url=${encodeURIComponent(songLink(song))}`;
  }
}

function songLink(song) {
  return `${location.origin}${location.pathname}#/s/${song.id}`;
}

/* ---------- player ---------- */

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
      onError: (code) => showPlayerError(describeError(code)),
      onBlocked: (blocked) => {
        els.tapHint.hidden = !blocked;
        root.classList.toggle('needs-tap', blocked);
      },
      onAd: (showing) => {
        els.adNote.hidden = !showing;
        root.classList.toggle('is-ad', showing);
      },
    });
    state.player = player;
    if (state.view === 'home') player.stop();
    else if (state.wantVideo && state.wantVideo !== videoId) player.cue(state.wantVideo, 0);
  } catch (err) {
    console.warn('[small stage] player failed to start', err);
    showPlayerError('YouTube 플레이어를 불러오지 못했어요. 연결 상태나 광고 차단 설정을 확인해 주세요.');
  } finally {
    state.playerLoading = false;
  }
}

function showPlayerError(message) {
  els.playerErrorText.textContent = message;
  els.playerErrorLink.href = state.song
    ? `https://www.youtube.com/watch?v=${state.song.tracks[state.track]}`
    : 'https://www.youtube.com/';
  els.playerError.hidden = false;
  els.playerRetry.hidden = Boolean(state.player);
}

function hidePlayerError() {
  els.playerError.hidden = true;
}

function onPlayerState(code) {
  const playing = code === PS.PLAYING || code === PS.BUFFERING;
  root.classList.toggle('is-playing', playing);
  setIcon(playIcon, playing ? 'pause' : 'play');
  els.btnPlay.setAttribute('aria-label', playing ? '일시정지' : '재생');
  setAwake(playing);
  if (code === PS.PLAYING) hidePlayerError();
  if (state.view === 'studio') studio.onPlayerState();
  if (code === PS.ENDED) onEnded();
}

function onEnded() {
  if (state.view !== 'stage' || !state.song) return;
  if (state.preview) {
    toast('미리 보기가 끝났어요.');
    return;
  }
  if (state.sample) return;
  showEnding();
  state.played = 0; // the next run through is counted on its own
}

function togglePlay() {
  const player = state.player;
  if (!player) {
    toast('영상을 불러오는 중이에요. 잠시만요.');
    return;
  }
  if (player.isPlaying()) player.pause();
  else player.play();
}

function totalSeconds() {
  return (state.player && state.player.duration()) || (state.song && state.song.duration) || 0;
}

function seekTo(seconds) {
  if (!state.player) return;
  state.player.seek(clamp(seconds, 0, Math.max(0, totalSeconds() - 0.25)));
}

function seekBy(delta) {
  if (state.player) seekTo(state.player.time() + delta);
}

function restart() {
  if (!state.player) return;
  state.played = 0;
  state.player.playFrom(0);
}

/* ---------- transport ---------- */

function paintSeekFill(seconds, total) {
  els.seekbar.style.setProperty('--fill', total > 0 ? `${clamp(seconds / total, 0, 1) * 100}%` : '0%');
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

function lyricShift() {
  return (state.song ? state.song.offset : 0) + state.userShift;
}

function paintShift() {
  const v = state.userShift;
  els.shiftValue.textContent = v === 0 ? '0.0초' : `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}초`;
  els.shiftReset.disabled = v === 0;
  els.btnSync.classList.toggle('is-set', v !== 0);
}

function setShift(value) {
  if (!state.song) return;
  state.userShift = Math.round(clamp(value, -5, 5) * 10) / 10;
  if (state.userShift === 0) store.remove(`shift:${state.song.id}`);
  else store.set(`shift:${state.song.id}`, state.userShift);
  paintShift();
}

function setTuner(open) {
  els.tuner.hidden = !open;
  els.btnSync.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.5, Math.max(0, (now - state.lastFrame) / 1000));
  state.lastFrame = now;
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

  if (state.view === 'stage') {
    stage.update(shown + lyricShift());
    if (player && player.state() === PS.PLAYING) state.played += dt;
  } else {
    studio.update(t);
  }
}

/* ---------- ending ---------- */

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
  els.ticketStamp.textContent = total > 0 && state.played >= total * 0.85 ? '완창' : '참 잘했어요';
  els.ticketName.value = store.get('name', '') || '';
  openDialog(els.ending);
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

let wakeLock = null;
async function setAwake(on) {
  try {
    if (on) {
      if (wakeLock || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => {
        wakeLock = null;
      });
    } else if (wakeLock) {
      const lock = wakeLock;
      wakeLock = null;
      await lock.release();
    }
  } catch {
    wakeLock = null; // not allowed right now; the video itself usually keeps the screen on
  }
}

/* ---------- wiring ---------- */

function wire() {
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
    seekTo(Number(els.seekbar.value));
    state.scrubbing = false;
  });
  const endScrub = () => setTimeout(() => (state.scrubbing = false), 80);
  els.seekbar.addEventListener('pointerup', endScrub);
  els.seekbar.addEventListener('pointercancel', endScrub);
  els.seekbar.addEventListener('blur', endScrub);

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

  // "more" sheet
  wireDialog(els.sheetMore);
  els.btnMore.addEventListener('click', () => openDialog(els.sheetMore));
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
  els.tapHintInApp.hidden = !IN_APP;
  const savedSize = store.get('lyricSize', 'm');
  paintSize(['s', 'm', 'l'].includes(savedSize) ? savedSize : 'm');

  // ending
  wireDialog(els.ending);
  els.endAgain.addEventListener('click', () => {
    closeDialog(els.ending);
    restart();
  });
  els.ticketName.addEventListener('input', () => store.set('name', els.ticketName.value.slice(0, 12)));

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (document.querySelector('dialog[open]')) return;
    if (state.view === 'studio') {
      if (studio.handleKey(event)) event.preventDefault();
      return;
    }
    if (state.view !== 'stage' || isTypingTarget(event.target)) return;
    const onControl = event.target.closest && event.target.closest('button, a, summary');
    if ((event.code === 'Space' || event.key === ' ') && !onControl) {
      event.preventDefault();
      if (!event.repeat) togglePlay();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      seekBy(-5);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      seekBy(5);
    }
  });
  // A Space that was used as a tap must not also "click" whichever button has focus.
  document.addEventListener('keyup', (event) => {
    if (state.view !== 'studio' || studio.step !== 'sync') return;
    if ((event.code === 'Space' || event.key === ' ') && !isTypingTarget(event.target)) event.preventDefault();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.player && state.player.isPlaying()) setAwake(true);
  });
  addEventListener('hashchange', route);
}

function applySite(site) {
  for (const node of $$('.js-wordmark')) node.textContent = site.wordmark;
  for (const node of $$('.js-sitename')) node.textContent = site.name;
  for (const node of $$('.js-tagline')) node.textContent = site.tagline;
}

async function boot() {
  wire();
  try {
    const registry = await loadRegistry();
    state.site = registry.site;
    state.songs = registry.songs;
  } catch (err) {
    console.error('[small stage] could not load the song list', err);
    els.songList.replaceChildren(
      el('li', { class: 'songlist__error', text: '곡 목록을 불러오지 못했어요. 새로고침해 주세요.' }),
    );
    initThemes('');
    return;
  }
  initThemes(state.site.theme);
  applySite(state.site);
  renderHome();
  route();
  requestAnimationFrame(frame);
}

boot();
