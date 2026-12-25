/**
 * One YouTube player for the whole page, wrapped so nothing else touches the IFrame API.
 *
 * The API only reports the playback position a few times a second, which is too coarse
 * to drive a syllable-by-syllable fill. time() therefore extrapolates between reports
 * with performance.now() and eases toward each new report, snapping on seeks.
 */

export const PS = Object.freeze({ UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 });

const API_SRC = 'https://www.youtube.com/iframe_api';
let apiPromise = null;

export function loadYouTubeApi(timeoutMs = 15000) {
  if (apiPromise) return apiPromise;
  apiPromise = new Promise((resolve, reject) => {
    if (window.YT && typeof window.YT.Player === 'function') {
      resolve(window.YT);
      return;
    }
    const fail = (reason) => {
      apiPromise = null; // allow a retry
      reject(new Error(reason));
    };
    const timer = setTimeout(() => fail('youtube-api-timeout'), timeoutMs);
    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      clearTimeout(timer);
      if (typeof previous === 'function') {
        try {
          previous();
        } catch {
          /* someone else's callback */
        }
      }
      resolve(window.YT);
    };
    const script = document.createElement('script');
    script.src = API_SRC;
    script.async = true;
    script.onerror = () => {
      clearTimeout(timer);
      script.remove();
      fail('youtube-api-blocked');
    };
    document.head.appendChild(script);
  });
  return apiPromise;
}

/**
 * @param {HTMLElement} mount element the API replaces with its iframe
 * @param {{videoId:string, onState?:(code:number)=>void, onError?:(code:number)=>void, onBlocked?:(blocked:boolean)=>void}} options
 */
export async function createPlayer(mount, { videoId, onState, onError, onBlocked } = {}) {
  const YT = await loadYouTubeApi();

  let yt = null;
  let ready = false;
  let code = PS.UNSTARTED;
  let playbackRate = 1;
  let currentVideo = videoId || null;
  let blockedTimer = 0;
  let blocked = false;

  // clock state
  let anchorMedia = 0;
  let anchorPerf = 0;
  let lastRaw = -1;
  let hold = null; // { t, until } right after a seek, until the player catches up
  let cueStart = 0; // where a cued (not yet started) video will begin

  const setBlocked = (value) => {
    if (blocked === value) return;
    blocked = value;
    if (onBlocked) onBlocked(value);
  };

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('youtube-player-timeout')), 20000);
    const playerVars = {
      playsinline: 1, // stay in the page on iPhone instead of going fullscreen
      controls: 0, // the page has its own transport
      disablekb: 1,
      fs: 0,
      rel: 0,
      iv_load_policy: 3,
      cc_load_policy: 0,
      hl: 'ko',
      enablejsapi: 1,
    };
    if (/^https?:$/.test(location.protocol)) playerVars.origin = location.origin;

    yt = new YT.Player(mount, {
      width: '100%',
      height: '100%',
      videoId: currentVideo || undefined,
      playerVars,
      events: {
        onReady: () => {
          clearTimeout(timer);
          ready = true;
          try {
            yt.getIframe().setAttribute('title', '노래 영상 (YouTube)');
          } catch {
            /* cosmetic */
          }
          resolve();
        },
        onStateChange: (event) => {
          code = event.data;
          if (code === PS.PLAYING || code === PS.BUFFERING) {
            clearTimeout(blockedTimer);
            setBlocked(false);
          }
          if (onState) onState(code);
        },
        onPlaybackRateChange: (event) => {
          // Re-anchor so the old rate is not applied to time that has already passed.
          anchorMedia = time();
          anchorPerf = performance.now();
          playbackRate = Number(event.data) || 1;
        },
        onError: (event) => {
          clearTimeout(blockedTimer);
          if (onError) onError(Number(event.data));
        },
      },
    });
  });

  function rawTime() {
    try {
      const t = yt.getCurrentTime();
      return Number.isFinite(t) ? t : 0;
    } catch {
      return 0;
    }
  }

  /** Current position in seconds, smooth enough to animate with. */
  function time() {
    if (!ready) return 0;
    const now = performance.now();
    const raw = rawTime();

    if (hold) {
      if (now < hold.until && Math.abs(raw - hold.t) > 0.75) return hold.t;
      hold = null;
      anchorMedia = raw;
      anchorPerf = now;
      lastRaw = raw;
    }
    if (code !== PS.PLAYING) {
      anchorMedia = raw;
      anchorPerf = now;
      lastRaw = raw;
      // A cued video reports 0 until it starts; show where it is going to start instead.
      if ((code === PS.CUED || code === PS.UNSTARTED) && raw < 0.05) return cueStart;
      return raw;
    }
    const predicted = anchorMedia + ((now - anchorPerf) / 1000) * playbackRate;
    if (raw !== lastRaw) {
      lastRaw = raw;
      const error = raw - predicted;
      anchorMedia = Math.abs(error) > 0.3 ? raw : predicted + error * 0.3;
      anchorPerf = now;
      return anchorMedia;
    }
    // No fresh report: keep moving, but never far past the last thing the player told us.
    return Math.min(predicted, raw + 1);
  }

  function watchForBlockedPlayback() {
    clearTimeout(blockedTimer);
    blockedTimer = setTimeout(() => {
      // Some mobile browsers only start playback from a tap on the video itself.
      if (code !== PS.PLAYING && code !== PS.BUFFERING) setBlocked(true);
    }, 1800);
  }

  const call = (fn) => {
    try {
      return fn();
    } catch (err) {
      console.warn('[small stage] player call failed', err);
      return undefined;
    }
  };

  const waiting = () => code === PS.CUED || code === PS.UNSTARTED;

  function cue(id, startSeconds = 0) {
    currentVideo = id;
    cueStart = Math.max(0, startSeconds);
    hold = null;
    clearTimeout(blockedTimer);
    setBlocked(false);
    call(() => yt.cueVideoById({ videoId: id, startSeconds: cueStart }));
  }

  function load(id, startSeconds = 0) {
    currentVideo = id;
    cueStart = Math.max(0, startSeconds);
    hold = { t: cueStart, until: performance.now() + 2500 };
    call(() => yt.loadVideoById({ videoId: id, startSeconds: cueStart }));
    watchForBlockedPlayback();
  }

  function seek(seconds) {
    const t = Math.max(0, Number(seconds) || 0);
    if (waiting()) {
      // seekTo would start a cued video; moving the starting point keeps it waiting.
      cue(currentVideo, t);
      return;
    }
    hold = { t, until: performance.now() + 1200 };
    call(() => yt.seekTo(t, true));
  }

  function play() {
    call(() => yt.playVideo());
    watchForBlockedPlayback();
  }

  return {
    cue,
    load,
    /** Jump to a position and make sure the music is running from there. */
    playFrom(seconds) {
      const t = Math.max(0, Number(seconds) || 0);
      if (waiting() || code === PS.ENDED) {
        load(currentVideo, t);
        return;
      }
      seek(t);
      if (code !== PS.PLAYING && code !== PS.BUFFERING) play();
    },
    play,
    pause() {
      clearTimeout(blockedTimer);
      call(() => yt.pauseVideo());
    },
    stop() {
      clearTimeout(blockedTimer);
      setBlocked(false);
      hold = null;
      cueStart = 0;
      call(() => yt.stopVideo());
    },
    seek,
    time,
    duration() {
      const d = call(() => yt.getDuration());
      return Number.isFinite(d) && d > 0 ? d : 0;
    },
    state: () => code,
    /** True while sound is coming, or about to (buffering after play). */
    isPlaying: () => code === PS.PLAYING || code === PS.BUFFERING,
    isBlocked: () => blocked,
    videoId: () => currentVideo,
    rate: () => playbackRate,
    setRate(rate) {
      call(() => yt.setPlaybackRate(rate));
    },
    volume() {
      const v = call(() => yt.getVolume());
      return Number.isFinite(v) ? v : 100;
    },
    setVolume(value) {
      call(() => {
        yt.unMute();
        yt.setVolume(Math.min(100, Math.max(0, value)));
      });
    },
    iframe: () => call(() => yt.getIframe()) || null,
  };
}

/** Why a video would not play, in words a visitor can act on. */
export function describeError(codeNumber) {
  switch (codeNumber) {
    case 100:
      return '영상을 찾을 수 없어요. 삭제됐거나 비공개로 바뀐 것 같아요.';
    case 101:
    case 150:
      return '이 영상은 다른 사이트에서 재생할 수 없게 설정돼 있어요.';
    case 153:
      return '브라우저가 재생에 필요한 정보를 보내지 않았어요. 다른 브라우저로 열어 보세요.';
    case 5:
      return '이 브라우저에서 영상을 재생하지 못했어요.';
    default:
      return '영상을 불러오지 못했어요. 잠시 후 다시 시도해 주세요.';
  }
}
