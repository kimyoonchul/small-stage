/**
 * One YouTube player for the whole page, wrapped so nothing else touches the IFrame API.
 *
 * time() is the clock the lyrics follow. It only moves while the song itself is playing:
 * before a song YouTube may show an ad, and during it the player's own clock is the ad's.
 * While playing, time() extrapolates between the player's reports with performance.now()
 * and eases toward each new report, snapping on seeks.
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
 * @param {object} options
 * @param {string} options.videoId
 * @param {(code:number)=>void} [options.onState]
 * @param {(code:number)=>void} [options.onError]
 * @param {(blocked:boolean)=>void} [options.onBlocked] playback only starts from a tap on the video itself
 * @param {(showing:boolean)=>void} [options.onAd] an ad is running before the song
 */
export async function createPlayer(mount, { videoId, onState, onError, onBlocked, onAd } = {}) {
  const YT = await loadYouTubeApi();

  let yt = null;
  let ready = false;
  let code = PS.UNSTARTED;
  let playbackRate = 1;
  let currentVideo = videoId || null;
  let startWatch = 0; // interval that works out why a requested start is not playing yet
  let blocked = false;
  let ad = false;
  let started = false; // the song itself has begun since the last cue or load
  let afterAd = null; // a position asked for while an ad was running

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

  const setAd = (value) => {
    if (ad === value) return;
    ad = value;
    if (!value) afterAd = null;
    if (onAd) onAd(value);
  };

  const stopWatch = () => {
    clearInterval(startWatch);
    startWatch = 0;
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
      hl: 'ko',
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
          if (code === PS.PLAYING) {
            // Loading a video may or may not reset the speed, and no event says which.
            const rate = Number(call(() => yt.getPlaybackRate()));
            if (rate > 0) playbackRate = rate;
            if (!started) {
              started = true;
              if (afterAd != null) {
                const t = afterAd;
                hold = { t, until: performance.now() + 1500 };
                call(() => yt.seekTo(t, true));
              } else {
                // The first report after a start can be stale; trust the planned position briefly.
                hold = { t: cueStart, until: performance.now() + 900 };
              }
            }
          }
          if (code === PS.PLAYING || code === PS.BUFFERING) {
            stopWatch();
            setBlocked(false);
            setAd(false);
          } else if (code === PS.PAUSED || code === PS.ENDED) {
            stopWatch();
            setAd(false);
          } else if (code === PS.UNSTARTED && !startWatch && !started) {
            watchStart(false); // started from YouTube's own button: there may be an ad first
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
          stopWatch();
          setAd(false);
          if (onError) onError(Number(event.data));
        },
        onAutoplayBlocked: () => setBlocked(true),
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

  /** Current position in the song, in seconds, smooth enough to animate with. */
  function time() {
    if (!ready) return 0;
    // Until the song itself is running, the player's clock may belong to an ad.
    if (!started) return cueStart;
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

  /**
   * Works out why nothing is playing yet. The API has no event for either case:
   * during an ad the state stays "unstarted" while the player's clock runs with the ad,
   * and where a browser only starts media from a tap inside the video (some in-app
   * browsers) the state stays put and the clock stands still.
   * @param {boolean} asked true when the page itself asked for playback
   */
  function watchStart(asked) {
    stopWatch();
    const began = performance.now();
    let last = rawTime();
    let moving = 0;
    startWatch = setInterval(() => {
      if (code !== PS.UNSTARTED && code !== PS.CUED) return; // a state change sorts this out
      const raw = rawTime();
      const moved = Math.abs(raw - last) > 0.05;
      last = raw;
      moving = moved && code === PS.UNSTARTED ? moving + 1 : 0;
      if (moving >= 2) {
        setBlocked(false);
        setAd(true);
      } else if (asked && !ad && !moved && performance.now() - began >= 2400) {
        setBlocked(true);
      }
    }, 500);
  }

  function call(fn) {
    try {
      return fn();
    } catch (err) {
      console.warn('[small stage] player call failed', err);
      return undefined;
    }
  }

  const waiting = () => code === PS.CUED || code === PS.UNSTARTED;

  function reset(startSeconds) {
    cueStart = Math.max(0, Number(startSeconds) || 0);
    started = false;
    hold = null;
    stopWatch();
    setBlocked(false);
    setAd(false);
  }

  function cue(id, startSeconds = 0) {
    currentVideo = id;
    reset(startSeconds);
    call(() => yt.cueVideoById({ videoId: id, startSeconds: cueStart }));
  }

  function load(id, startSeconds = 0) {
    currentVideo = id;
    reset(startSeconds);
    call(() => yt.loadVideoById({ videoId: id, startSeconds: cueStart }));
    watchStart(true);
  }

  function seek(seconds, settleMs = 1200) {
    const t = Math.max(0, Number(seconds) || 0);
    if (ad) {
      // Leave the ad alone; the song starts from here once it is over.
      afterAd = t;
      cueStart = t;
      return;
    }
    if (waiting()) {
      // seekTo would start a cued video; moving the starting point keeps it waiting.
      cue(currentVideo, t);
      return;
    }
    if (!started) cueStart = t; // still loading: this is where the song will come in
    hold = { t, until: performance.now() + settleMs };
    call(() => yt.seekTo(t, true));
  }

  function play() {
    call(() => yt.playVideo()); // first, so the tap that asked for it still counts
    if (code !== PS.PLAYING && code !== PS.BUFFERING) watchStart(true);
  }

  return {
    cue,
    load,
    /** Jump to a position and make sure the music is running from there. */
    playFrom(seconds) {
      const t = Math.max(0, Number(seconds) || 0);
      if (ad) {
        seek(t);
        return;
      }
      if (waiting()) {
        load(currentVideo, t);
        return;
      }
      // After the last note the player needs longer to get going again than after a seek.
      seek(t, code === PS.ENDED ? 4000 : 1200);
      if (code !== PS.PLAYING && code !== PS.BUFFERING) play();
    },
    play,
    pause() {
      stopWatch();
      call(() => yt.pauseVideo());
    },
    stop() {
      reset(0);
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
    /** True while an ad is running in front of the song. */
    isAd: () => ad,
    videoId: () => currentVideo,
    rate: () => playbackRate,
    setRate(rate) {
      call(() => yt.setPlaybackRate(rate));
    },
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
