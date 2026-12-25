/**
 * One YouTube player for the whole page, wrapped so nothing else touches the IFrame API.
 *
 * time() is the clock the lyrics follow. It only moves while the song itself is playing:
 * before a song YouTube may show an ad, and during it the player's own clock is the ad's.
 * While playing, time() extrapolates between the player's reports with performance.now()
 * and eases toward each new report, snapping on seeks.
 *
 * "Started" below always means the song itself: an ad, or another video the visitor
 * starts inside the embed, never counts as the song playing or ending.
 */

export const PS = Object.freeze({ UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 });

const API_SRC = 'https://www.youtube.com/iframe_api';
/** An ad whose clock has stood still for this many checks (two a second) has been paused. */
const AD_PAUSED = 6;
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
  let afterAd = null; // a position asked for during an ad or a pending start; the song comes in there
  let wantPlay = false; // playback was asked for and nothing has cancelled that since
  let own = false; // the start under way was made on the video's own button
  let dropped = false; // the page paused or stopped the video since the last cue, load or play
  let cueingUntil = 0; // cue() is under way: the "unstarted" reported on the way is not a start
  let errored = false; // a video error was reported since the last cue or load
  let dead = false; // never became ready in time: destroyed, and its events mean nothing
  let previousVideo = null; // the video currentVideo replaced, and when
  let changedAt = 0;
  let ownSeen = null; // the video this player has been seen playing under the id it was given
  let leaving = false; // a playing video was just replaced: its "paused" report may still come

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
    if (onAd) onAd(value);
  };

  const stopWatch = () => {
    clearInterval(startWatch);
    startWatch = 0;
  };

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      // An iframe that wakes up later would play with nothing on the page listening.
      dead = true;
      try {
        yt.destroy();
      } catch {
        /* nothing to remove */
      }
      reject(new Error('youtube-player-timeout'));
    }, 20000);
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
          if (dead) return;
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
          if (dead) return;
          let next = event.data;
          // Replacing a playing video makes the player report "paused" for the video it is
          // leaving, before the new one reports anything (measured: 2, -1, 3, -1, 3, 1). Nobody
          // paused: taken at its word it would cancel the start that was just asked for.
          const stale = leaving && next === PS.PAUSED;
          leaving = false;
          if (stale) return;
          if (next === PS.PLAYING && foreignVideo()) {
            // Not the song: put the song back, and keep this playback away from the page.
            cue(currentVideo, 0);
            return;
          }
          // Before the song has started, "ended" is about whatever ran in front of it.
          if (next === PS.ENDED && !started) next = PS.UNSTARTED;
          if (next === PS.ENDED && code === PS.ENDED) return; // said twice, but the song ended once
          const before = code;
          code = next;
          if (code === PS.CUED) {
            // Waiting again, so the next time it leaves this state is a start of its own.
            cueingUntil = 0;
            dropped = false;
            if (own) own = wantPlay = false; // a slow cue after all, not a start
            // A cue passes through "unstarted" on its way here, which set off a watch for nothing.
            if (!wantPlay) stopWatch();
          }
          if (code === PS.PLAYING) {
            // Loading a video may or may not reset the speed, and no event says which.
            const rate = Number(call(() => yt.getPlaybackRate()));
            if (rate > 0) playbackRate = rate;
            errored = false; // it plays after all
            if (!started) {
              started = true;
              if (afterAd != null) {
                const t = afterAd;
                afterAd = null;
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
            wantPlay = false;
            stopWatch();
            if (started) setAd(false); // a paused ad is still in front of the song
          } else if (code === PS.UNSTARTED && !startWatch && !started) {
            // Either YouTube's own button was pressed, or a start the page asked for fell back
            // here after buffering (seen on the real player after a version switch). An ad may
            // follow; only a start the page asked for can be called blocked.
            const asked = wantPlay;
            // A waiting video leaves "cued" when it is started. Without a word from the page that was
            // the video's own button, and a jump or a version switch must not cancel that start.
            if (!asked && before === PS.CUED && performance.now() >= cueingUntil && !errored && !dropped) {
              own = wantPlay = true;
            }
            watchStart(asked);
          }
          if (onState) onState(code);
        },
        onPlaybackRateChange: (event) => {
          if (dead) return;
          // Re-anchor so the old rate is not applied to time that has already passed.
          anchorMedia = time();
          anchorPerf = performance.now();
          playbackRate = Number(event.data) || 1;
        },
        onError: (event) => {
          if (dead) return;
          errored = true;
          wantPlay = false;
          stopWatch();
          setBlocked(false); // the hint would point at a video that cannot play
          setAd(false);
          if (onError) onError(Number(event.data));
        },
        onAutoplayBlocked: () => {
          if (!dead && !errored) setBlocked(true);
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

  /**
   * True when what is playing is a video this wrapper never asked for, for example one
   * picked from YouTube's end screen. Says no whenever the player's URL cannot be read.
   */
  function foreignVideo() {
    let url = '';
    try {
      url = String(yt.getVideoUrl() || '');
    } catch {
      return false;
    }
    const found = /[?&]v=([\w-]{11})(?![\w-])/.exec(url);
    if (!found || !currentVideo) return false;
    if (found[1] === currentVideo) {
      ownSeen = currentVideo;
      return false;
    }
    // The comparison is trusted only once it has been seen to hold for this video. If YouTube
    // plays the song under another id (a regional copy, say), putting it back would never end.
    if (ownSeen !== currentVideo) return false;
    // Just after a switch the player may still be reporting the video it is leaving.
    if (found[1] === previousVideo && performance.now() - changedAt < 5000) return false;
    return true;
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
   * Works out why nothing is playing yet. The API has no event for any of these cases:
   * during an ad the state stays "unstarted" while the player's clock runs with the ad,
   * an ad that is paused only stops that clock, and where a browser only starts media from
   * a tap inside the video (some in-app browsers) the state stays put and the clock stands still.
   * @param {boolean} asked true when the page itself asked for playback
   */
  function watchStart(asked) {
    stopWatch();
    const began = performance.now();
    let last = rawTime();
    let moving = 0;
    let still = 0; // checks in a row that found the ad's clock standing
    let acknowledged = false; // the player answered the request with "unstarted"
    startWatch = setInterval(() => {
      if (code !== PS.UNSTARTED && code !== PS.CUED) return; // a state change sorts this out
      if (code === PS.UNSTARTED) acknowledged = true;
      // A request that was answered may just be slow (an ad loading); one that was not is stuck.
      const patience = acknowledged ? 4000 : 2400;
      const raw = rawTime();
      const moved = Math.abs(raw - last) > 0.05;
      last = raw;
      moving = moved && code === PS.UNSTARTED ? moving + 1 : 0;
      if (moving >= 2) {
        setBlocked(false);
        // An ad only runs because someone started playback, perhaps on the video's own button.
        // The song is wanted, so until something cancels that a version switch keeps it coming.
        // The same goes for an ad that was paused and goes on, tapped inside the video.
        if (!ad || still >= (dropped ? 2 : AD_PAUSED)) {
          wantPlay = true;
          dropped = false;
        }
        still = 0;
        setAd(true);
      } else if (ad && !moved) {
        // Paused, by a tap on the ad or by a phone switching apps: the page offers "play" again.
        if (++still === AD_PAUSED) wantPlay = false;
      } else if (!ad && !moved && performance.now() - began >= patience) {
        if (asked) setBlocked(true);
        else if (own) own = wantPlay = false; // nothing came of it, so far: offer "play" again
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
  const isStarting = () => wantPlay && !started;

  function setVideo(id) {
    if (id !== currentVideo) {
      previousVideo = currentVideo;
      changedAt = performance.now();
    }
    currentVideo = id;
  }

  function reset(startSeconds) {
    leaving = code === PS.PLAYING || code === PS.BUFFERING;
    cueStart = Math.max(0, Number(startSeconds) || 0);
    started = false;
    afterAd = null;
    own = wantPlay = false;
    dropped = false;
    errored = false;
    hold = null;
    stopWatch();
    setBlocked(false);
    setAd(false);
  }

  function cue(id, startSeconds = 0) {
    setVideo(id);
    reset(startSeconds);
    cueingUntil = performance.now() + 2000;
    call(() => yt.cueVideoById({ videoId: id, startSeconds: cueStart }));
  }

  function load(id, startSeconds = 0) {
    setVideo(id);
    reset(startSeconds);
    wantPlay = true;
    call(() => yt.loadVideoById({ videoId: id, startSeconds: cueStart }));
    watchStart(true);
  }

  function seek(seconds, settleMs = 1200) {
    const t = Math.max(0, Number(seconds) || 0);
    if (ad || (isStarting() && waiting())) {
      // Leave the ad, or the start that is under way, alone; the song comes in from here.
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
    afterAd = null; // this one is newer
    hold = { t, until: performance.now() + settleMs };
    call(() => yt.seekTo(t, true));
  }

  function play() {
    call(() => yt.playVideo()); // first, so the tap that asked for it still counts
    wantPlay = true;
    own = false;
    dropped = false;
    // After an error nothing is blocked: the video cannot play, and the page says so.
    if (!errored && code !== PS.PLAYING && code !== PS.BUFFERING) watchStart(true);
  }

  return {
    cue,
    load,
    /** Jump to a position and make sure the music is running from there. */
    playFrom(seconds) {
      const t = Math.max(0, Number(seconds) || 0);
      if (ad || (isStarting() && code === PS.UNSTARTED)) {
        seek(t); // loading again would throw the ad or the pending start away
        if (ad && !wantPlay) play(); // an ad that was paused has to go on before the song can come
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
      own = wantPlay = false;
      dropped = true;
      if (!ad) stopWatch(); // an ad is still watched: a tap on it may set it going again
      call(() => yt.pauseVideo());
    },
    stop() {
      reset(0);
      dropped = true;
      call(() => yt.stopVideo());
    },
    seek,
    time,
    /** Length of the song; 0 until it has started, because before that it may be an ad's. */
    duration() {
      if (!started) return 0;
      const d = call(() => yt.getDuration());
      return Number.isFinite(d) && d > 0 ? d : 0;
    },
    state: () => code,
    /** True while sound is coming, or about to (buffering after play). */
    isPlaying: () => code === PS.PLAYING || code === PS.BUFFERING,
    /** True from a request to play until the song itself starts or the request is cancelled. */
    isStarting,
    /** True once the song itself has begun since the last cue or load. */
    hasStarted: () => started,
    /** True when a video error was reported since the last cue or load. */
    hasError: () => errored,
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
      return '영상을 불러오지 못했어요. 잠시 뒤에 새로고침해 주세요.';
  }
}
