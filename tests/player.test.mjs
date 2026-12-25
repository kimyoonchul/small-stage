// The player wrapper against a scripted stand-in for the YouTube IFrame API.
// What matters most here cannot be reproduced on a local server: an ad before the song.
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

let fake = null;
let now = 0;

class FakePlayer {
  constructor(mount, options) {
    this.events = options.events;
    this.playerVars = options.playerVars;
    this.state = -1;
    this.t = 0;
    this.rate = 1;
    this.dur = 200;
    this.video = options.videoId || null;
    this.url = null; // set to make getVideoUrl() answer something else
    this.destroyed = false;
    this.calls = [];
    this.manual = false; // true: cue and load report nothing by themselves, the test emits each state
    fake = this;
    const ready = () => this.events.onReady({ target: this });
    if (FakePlayer.readyDelay) setTimeout(ready, FakePlayer.readyDelay);
    else queueMicrotask(ready);
  }
  emit(code) {
    this.state = code;
    this.events.onStateChange({ data: code });
  }
  did(name) {
    return this.calls.filter((c) => c[0] === name);
  }
  getIframe() {
    return { setAttribute() {} };
  }
  getCurrentTime() {
    return this.t;
  }
  getDuration() {
    return this.dur;
  }
  getVideoUrl() {
    if (this.url != null) return this.url;
    return this.video ? `https://www.youtube.com/watch?v=${this.video}` : 'https://www.youtube.com/watch';
  }
  destroy() {
    this.destroyed = true;
  }
  getPlaybackRate() {
    return this.rate;
  }
  setPlaybackRate(rate) {
    this.calls.push(['rate', rate]);
  }
  cueVideoById(arg) {
    this.calls.push(['cue', arg]);
    this.video = arg.videoId;
    this.url = null;
    this.t = arg.startSeconds || 0;
    if (!this.manual) this.emit(5);
  }
  loadVideoById(arg) {
    this.calls.push(['load', arg]);
    this.video = arg.videoId;
    this.url = null;
    this.t = 0;
    if (!this.manual) this.emit(-1);
  }
  playVideo() {
    this.calls.push(['play']);
  }
  pauseVideo() {
    this.calls.push(['pause']);
  }
  stopVideo() {
    this.calls.push(['stop']);
  }
  seekTo(seconds) {
    this.calls.push(['seek', seconds]);
    this.t = seconds;
  }
}

FakePlayer.readyDelay = 0; // ms before onReady; 0 means at once

globalThis.window = globalThis;
globalThis.YT = { Player: FakePlayer };
globalThis.location = { protocol: 'https:', origin: 'https://example.test' };

const { createPlayer, PS } = await import('../js/player.js');

/** Lets `ms` pass for timers and for performance.now(), optionally moving the player's clock. */
function advance(ms, perStep = () => {}) {
  for (let done = 0; done < ms; done += 100) {
    now += 100;
    perStep();
    mock.timers.tick(100);
  }
}

async function setup() {
  const seen = { blocked: [], ad: [], states: [], errors: [] };
  const pending = createPlayer(
    {},
    {
      videoId: 'aaaaaaaaaaa',
      onState: (code) => seen.states.push(code),
      onError: (code) => seen.errors.push(code),
      onBlocked: (value) => seen.blocked.push(value),
      onAd: (value) => seen.ad.push(value),
    },
  );
  const player = await pending;
  fake.emit(5); // the first video arrives cued
  return { player, seen };
}

/** Presses play and lets a pre-roll ad run until the wrapper has noticed it. */
function startAd(player) {
  player.play();
  fake.emit(-1);
  advance(2000, () => {
    fake.t += 0.1;
  });
  assert.equal(player.isAd(), true);
}

/** Presses play and brings the song itself up, `seconds` into it. */
function startSong(player, seconds = 0) {
  player.play();
  fake.emit(-1);
  fake.emit(3);
  fake.emit(1);
  advance(1500, () => {
    fake.t += 0.1; // past the short hold that follows a start
  });
  fake.t = seconds;
  advance(200);
}

beforeEach(() => {
  mock.restoreAll();
  mock.timers.reset();
  FakePlayer.readyDelay = 0;
  now = 1000;
  mock.method(performance, 'now', () => now);
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
});

test('asks YouTube for inline playback and leaves the captions setting alone', async () => {
  await setup();
  assert.equal(fake.playerVars.playsinline, 1);
  assert.equal(fake.playerVars.controls, 0);
  assert.equal(fake.playerVars.origin, 'https://example.test');
  assert.equal('cc_load_policy' in fake.playerVars, false);
});

test('a cued song reports where it will start, not the raw player clock', async () => {
  const { player } = await setup();
  player.cue('aaaaaaaaaaa', 42);
  assert.equal(player.time(), 42);
  fake.t = 7; // whatever the player says before the song runs is not the song's position
  assert.equal(player.time(), 42);
});

test('an ad before the song: the clock waits, the ad is reported, nothing is blocked', async () => {
  const { player, seen } = await setup();
  player.play();
  assert.equal(fake.did('play').length, 1);
  fake.emit(-1);
  advance(3000, () => {
    fake.t += 0.1; // the ad's own clock is running
  });
  assert.deepEqual(seen.ad, [true]);
  assert.deepEqual(seen.blocked, []);
  assert.equal(player.isAd(), true);
  assert.equal(player.time(), 0);
  assert.equal(player.isPlaying(), false);

  fake.t = 0.2; // the song takes over from the start
  fake.emit(3);
  fake.emit(1);
  assert.deepEqual(seen.ad, [true, false]);
  assert.equal(player.isAd(), false);
  advance(1000, () => {
    fake.t += 0.1;
  });
  assert.ok(player.time() > 0.9 && player.time() < 1.6, `song time ${player.time()}`);
});

test('a second ad in the same break restarts the ad clock without ending the wait', async () => {
  const { player, seen } = await setup();
  player.play();
  fake.emit(-1);
  advance(2000, () => {
    fake.t += 0.1;
  });
  fake.t = 0; // next ad
  advance(2000, () => {
    fake.t += 0.1;
  });
  assert.deepEqual(seen.ad, [true]);
  assert.equal(player.time(), 0);
});

test('seeking during an ad leaves the ad alone and lands there when the song starts', async () => {
  const { player } = await setup();
  player.play();
  fake.emit(-1);
  advance(2000, () => {
    fake.t += 0.1;
  });
  assert.equal(player.isAd(), true);

  player.seek(60);
  assert.equal(fake.did('seek').length, 0);
  assert.equal(fake.did('cue').length, 0);
  assert.equal(player.time(), 60);

  fake.t = 0.1;
  fake.emit(3); // the usual order when the song takes over
  fake.emit(1);
  assert.deepEqual(fake.did('seek'), [['seek', 60]]);
  assert.ok(Math.abs(player.time() - 60) < 0.5);
  advance(2000, () => {
    fake.t += 0.1;
  });
  assert.ok(Math.abs(player.time() - 62) < 0.5, `plays on from there, at ${player.time()}`);
  fake.emit(3);
  fake.emit(1);
  assert.equal(fake.did('seek').length, 1, 'applied once only');
});

test('a seek made while the song buffers in after an ad replaces the one made during the ad', async () => {
  const { player } = await setup();
  startAd(player);
  player.seek(60);
  fake.t = 0.1;
  fake.emit(3);
  player.seek(20);
  fake.emit(1);
  assert.deepEqual(fake.did('seek'), [['seek', 20]]);
  assert.ok(Math.abs(player.time() - 20) < 0.5);
});

test('a position asked for during an ad does not survive a new cue or load', async () => {
  const { player } = await setup();
  startAd(player);
  player.seek(60);
  player.load('bbbbbbbbbbb', 5);
  fake.t = 5;
  fake.emit(3);
  fake.emit(1);
  assert.equal(fake.did('seek').length, 0);
  assert.ok(Math.abs(player.time() - 5) < 0.5);
});

test('an ad paused by the visitor stays an ad and keeps the position asked for', async () => {
  const { player, seen } = await setup();
  startAd(player);
  player.seek(60);
  fake.emit(2); // the visitor tapped the ad
  assert.equal(player.isAd(), true);
  assert.deepEqual(seen.ad, [true]);
  assert.equal(player.time(), 60);

  fake.t = 0.1;
  fake.emit(1);
  assert.deepEqual(seen.ad, [true, false]);
  assert.deepEqual(fake.did('seek'), [['seek', 60]]);
});

test('an "ended" report before the song has started is not the end of the song', async () => {
  const { player, seen } = await setup();
  startAd(player);
  fake.emit(0); // the ad is over
  assert.equal(seen.states.includes(0), false);
  assert.notEqual(player.state(), PS.ENDED);
  assert.equal(player.isAd(), true);
  assert.deepEqual(seen.ad, [true]);
  assert.equal(player.hasStarted(), false);

  fake.t = 0.1;
  fake.emit(3);
  fake.emit(1);
  assert.equal(player.hasStarted(), true);
  assert.deepEqual(seen.ad, [true, false]);
  fake.t = 200;
  fake.emit(0); // this one is the song
  assert.equal(seen.states.at(-1), 0);
  assert.equal(seen.states.filter((code) => code === 0).length, 1);
});

test('one buffering report before the ad does not count as the song starting', async () => {
  const { player, seen } = await setup();
  player.play();
  fake.emit(3);
  fake.emit(-1);
  advance(2000, () => {
    fake.t += 0.1;
  });
  assert.deepEqual(seen.ad, [true]);
  assert.equal(player.hasStarted(), false);
  assert.equal(player.isStarting(), true);
  assert.equal(player.time(), 0);
});

test('a seek between pressing play and the song starting keeps the start going', async () => {
  const { player, seen } = await setup();
  player.play(); // the player has not answered yet: still cued
  player.seek(10);
  assert.equal(fake.did('cue').length, 0);
  assert.equal(fake.did('seek').length, 0);
  assert.equal(player.isStarting(), true);
  assert.equal(player.time(), 10);

  fake.emit(-1);
  player.seek(25); // answered, nothing playing yet
  assert.equal(fake.did('cue').length, 0);
  assert.equal(fake.did('seek').length, 0);
  assert.equal(player.state(), PS.UNSTARTED);
  assert.equal(player.time(), 25);

  fake.t = 0.1;
  fake.emit(3);
  fake.emit(1);
  assert.deepEqual(fake.did('seek'), [['seek', 25]]);
  assert.ok(Math.abs(player.time() - 25) < 0.5);
  assert.equal(seen.states.at(-1), PS.PLAYING);
});

test('a lyric line tapped while the start is under way does not load the song again', async () => {
  const { player } = await setup();
  player.play();
  fake.emit(-1);
  player.playFrom(30);
  assert.equal(fake.did('load').length, 0);
  assert.equal(fake.did('cue').length, 0);
  assert.equal(player.time(), 30);
  assert.equal(player.isStarting(), true);
  fake.t = 0.1;
  fake.emit(1);
  assert.deepEqual(fake.did('seek'), [['seek', 30]]);
});

test('starting from a position while an ad stands paused lets the ad go on', async () => {
  const { player } = await setup();
  startAd(player);
  const asked = fake.did('play').length;
  player.playFrom(0); // the ad is running: nothing to do but wait
  assert.equal(fake.did('play').length, asked);

  player.pause();
  player.playFrom(30); // "from the start", or a lyric line tapped
  assert.equal(fake.did('play').length, asked + 1, 'or nothing would ever play');
  assert.equal(fake.did('load').length, 0, 'the same ad goes on');
  assert.equal(player.isStarting(), true);
  assert.equal(player.time(), 30);
  fake.t = 0.1;
  fake.emit(3);
  fake.emit(1);
  assert.deepEqual(fake.did('seek'), [['seek', 30]]);
});

test('a lyric line tapped before the player has answered loads the song at that point', async () => {
  const { player } = await setup();
  player.play(); // still cued: there is no ad or start to protect yet
  player.playFrom(30);
  assert.deepEqual(fake.did('load').at(-1), ['load', { videoId: 'aaaaaaaaaaa', startSeconds: 30 }]);
  assert.equal(player.isStarting(), true);
});

test('isStarting lasts from a request to play until the song starts or the request is dropped', async () => {
  const { player } = await setup();
  assert.equal(player.isStarting(), false);
  assert.equal(player.hasStarted(), false);

  player.play();
  assert.equal(player.isStarting(), true);
  player.pause();
  assert.equal(player.isStarting(), false);

  player.load('bbbbbbbbbbb', 12); // a version switch: unstarted, not "playing" yet
  assert.equal(player.isPlaying(), false);
  assert.equal(player.isStarting(), true);
  fake.emit(3);
  assert.equal(player.isStarting(), true);
  fake.emit(1);
  assert.equal(player.isStarting(), false);
  assert.equal(player.hasStarted(), true);

  player.cue('aaaaaaaaaaa', 0);
  assert.equal(player.isStarting(), false);
  assert.equal(player.hasStarted(), false);

  player.playFrom(8);
  assert.equal(player.isStarting(), true);
  player.stop();
  assert.equal(player.isStarting(), false);

  player.play();
  fake.emit(-1);
  fake.emit(2); // paused from inside the video before anything played
  assert.equal(player.isStarting(), false);

  player.play();
  fake.events.onError({ data: 150 });
  assert.equal(player.isStarting(), false);
});

test('once the request is dropped, a seek only moves the starting point again', async () => {
  const { player } = await setup();
  player.play();
  player.pause(); // changed their mind
  player.seek(40);
  assert.deepEqual(fake.did('cue').at(-1), ['cue', { videoId: 'aaaaaaaaaaa', startSeconds: 40 }]);
  assert.equal(player.isStarting(), false);
});

test('a start that never begins is reported as blocked, and cleared by a tap on the video', async () => {
  const { player, seen } = await setup();
  player.play();
  advance(2000);
  assert.deepEqual(seen.blocked, []);
  advance(1200);
  assert.deepEqual(seen.blocked, [true]);
  assert.deepEqual(seen.ad, []);

  fake.emit(3); // the visitor tapped YouTube's own button
  fake.emit(1);
  assert.deepEqual(seen.blocked, [true, false]);
});

test('once the player has answered the request, a slow start gets four seconds before the hint', async () => {
  const { player, seen } = await setup();
  player.play();
  fake.emit(-1);
  advance(3500);
  assert.deepEqual(seen.blocked, []);
  advance(600);
  assert.deepEqual(seen.blocked, [true]);
});

test('an ad that takes three seconds to load is never called blocked', async () => {
  const { player, seen } = await setup();
  player.play();
  fake.emit(-1);
  advance(3000);
  advance(2000, () => {
    fake.t += 0.1;
  });
  assert.deepEqual(seen.blocked, []);
  assert.deepEqual(seen.ad, [true]);
  assert.equal(player.isBlocked(), false);
});

test('a version switch that is slow to start waits four seconds too', async () => {
  const { player, seen } = await setup();
  player.load('bbbbbbbbbbb', 0);
  advance(3500);
  assert.deepEqual(seen.blocked, []);
  advance(600);
  assert.deepEqual(seen.blocked, [true]);
});

// The request was never answered here (the state is still "cued"), so the short wait applies.
test('an ad that starts late replaces the blocked hint', async () => {
  const { player, seen } = await setup();
  player.play();
  advance(3000);
  assert.deepEqual(seen.blocked, [true]);
  fake.emit(-1);
  advance(2000, () => {
    fake.t += 0.1;
  });
  assert.deepEqual(seen.blocked, [true, false]);
  assert.deepEqual(seen.ad, [true]);
  assert.equal(player.isBlocked(), false);
});

test("YouTube's own blocked event is passed on at once", async () => {
  const { seen } = await setup();
  fake.events.onAutoplayBlocked();
  assert.deepEqual(seen.blocked, [true]);
});

test('an ad after a tap on the video itself is still noticed', async () => {
  const { player, seen } = await setup();
  fake.emit(-1); // started from inside the iframe: the page asked for nothing
  advance(2500, () => {
    fake.t += 0.1;
  });
  assert.deepEqual(seen.ad, [true]);
  assert.deepEqual(seen.blocked, []);
  assert.equal(player.time(), 0);
});

test("an ad started on the video's own button is a start under way", async () => {
  const { player } = await setup();
  assert.equal(player.isStarting(), false);
  fake.emit(-1); // the visitor pressed the play button inside the video
  advance(2500, () => {
    fake.t += 0.1;
  });
  assert.equal(player.isAd(), true);
  assert.equal(player.isStarting(), true, 'the song is on its way: a version switch must load, not cue');

  // The page's pause button cancels it, and the ad running on does not bring the wish back.
  player.pause();
  assert.equal(player.isStarting(), false);
  advance(2000, () => {
    fake.t += 0.1;
  });
  assert.equal(player.isAd(), true);
  assert.equal(player.isStarting(), false);
});

test('a quiet cued player is never called blocked on its own', async () => {
  const { seen } = await setup();
  fake.emit(-1);
  advance(6000);
  assert.deepEqual(seen.blocked, []);
  assert.deepEqual(seen.ad, []);
});

test('singing again after the end seeks back instead of loading the video again', async () => {
  const { player } = await setup();
  player.play();
  fake.emit(1);
  fake.t = 200;
  fake.emit(0);
  const loadsBefore = fake.did('load').length;

  player.playFrom(0);
  assert.equal(fake.did('load').length, loadsBefore);
  assert.deepEqual(fake.did('seek').at(-1), ['seek', 0]);
  assert.equal(fake.did('play').length, 2);
  fake.t = 200; // the player has not caught up yet
  fake.calls.length = 0;
  assert.equal(player.time(), 0);
});

test('starting from a lyric line while cued loads the song at that point', async () => {
  const { player } = await setup();
  player.playFrom(30);
  assert.deepEqual(fake.did('load').at(-1), ['load', { videoId: 'aaaaaaaaaaa', startSeconds: 30 }]);
  assert.equal(player.time(), 30);
  fake.t = 30.1;
  fake.emit(1);
  assert.ok(Math.abs(player.time() - 30.1) < 0.2);
});

test('a seek on a cued song moves the starting point and keeps it waiting', async () => {
  const { player } = await setup();
  player.seek(75);
  assert.deepEqual(fake.did('cue').at(-1), ['cue', { videoId: 'aaaaaaaaaaa', startSeconds: 75 }]);
  assert.equal(fake.did('seek').length, 0);
  assert.equal(player.time(), 75);
});

test('switching to another recording mid-song carries the position over', async () => {
  const { player } = await setup();
  player.play();
  fake.t = 0.1;
  fake.emit(1);
  advance(1500, () => {
    fake.t += 0.1; // let the short hold after a start run out, or time() is still 0
  });
  fake.t = 50;
  advance(200);
  const at = player.time();
  assert.ok(Math.abs(at - 50) < 0.5, `mid-song position ${at}`);
  player.load('bbbbbbbbbbb', at);
  const loaded = fake.did('load').at(-1)[1];
  assert.equal(loaded.videoId, 'bbbbbbbbbbb');
  assert.ok(Math.abs(loaded.startSeconds - at) < 0.01, `loaded at ${loaded.startSeconds}`);
  assert.equal(player.videoId(), 'bbbbbbbbbbb');
  assert.ok(Math.abs(player.time() - at) < 0.01, 'waits at the carried position');
  fake.t = at + 0.05;
  fake.emit(3);
  fake.emit(1);
  assert.ok(Math.abs(player.time() - at) < 0.3);
});

test('the "paused" report for the video a switch leaves does not cancel the new start', async () => {
  const { player, seen } = await setup();
  startSong(player, 30);
  seen.states.length = 0;
  fake.manual = true;

  // Measured on the real player: loadVideoById over a playing video reports 2, -1, 3, -1, 3, 1,
  // each one after the call has returned.
  player.load('bbbbbbbbbbb', 30);
  fake.emit(2);
  assert.equal(player.isStarting(), true, 'nobody paused: the switch is still on its way');
  assert.deepEqual(seen.states, [], 'the page is not told the song was paused');
  fake.emit(-1);
  assert.equal(player.isStarting(), true);

  // A seek while the new video loads keeps the start going, and lands there.
  player.seek(40);
  assert.deepEqual(fake.did('cue'), [], 'cueing would have stopped the music');
  fake.emit(3);
  fake.emit(-1);
  fake.emit(3);
  fake.t = 30;
  fake.emit(1);
  assert.deepEqual(fake.did('seek').slice(-1), [['seek', 40]]);
  assert.equal(player.isPlaying(), true);
});

test('a switch that stalls after the stale "paused" report is still called blocked', async () => {
  const { player, seen } = await setup();
  startSong(player, 30);
  fake.manual = true;
  player.load('bbbbbbbbbbb', 30);
  fake.emit(2);
  fake.emit(-1);
  advance(4500);
  assert.deepEqual(seen.blocked, [true]);
});

test('a pause after the new video has answered is a real pause', async () => {
  const { player, seen } = await setup();
  startSong(player, 30);
  fake.manual = true;
  player.load('bbbbbbbbbbb', 30);
  fake.emit(2); // the video being left
  fake.emit(-1);
  seen.states.length = 0;
  fake.emit(2); // the visitor tapped the video while it was loading
  assert.equal(player.isStarting(), false);
  assert.deepEqual(seen.states, [2]);
});

test('a "paused" report after cueing over a playing video is not passed on either', async () => {
  const { player, seen } = await setup();
  startSong(player, 30);
  seen.states.length = 0;
  fake.manual = true;
  player.cue('bbbbbbbbbbb', 0);
  fake.emit(2);
  fake.emit(5);
  assert.deepEqual(seen.states, [5]);
  assert.equal(player.isStarting(), false);
});

test('loading over a video that was not playing expects no stale report', async () => {
  const { player, seen } = await setup(); // cued, never played
  fake.manual = true;
  player.load('bbbbbbbbbbb', 0);
  seen.states.length = 0;
  fake.emit(2); // so this one is real: the start was paused
  assert.deepEqual(seen.states, [2]);
  assert.equal(player.isStarting(), false);
});

test('the playback speed is read back when a song starts', async () => {
  const { player } = await setup();
  fake.rate = 0.75;
  player.play();
  fake.emit(1);
  assert.equal(player.rate(), 0.75);
});

test('stop clears every waiting state', async () => {
  const { player, seen } = await setup();
  player.play();
  advance(3000);
  assert.equal(player.isBlocked(), true);
  player.stop();
  assert.equal(player.isBlocked(), false);
  assert.equal(player.time(), 0);
  advance(5000);
  assert.deepEqual(seen.blocked, [true, false]);
  assert.equal(PS.CUED, 5);
});

test('a player that is not ready within 20 seconds is destroyed and stays silent', async () => {
  FakePlayer.readyDelay = 25000;
  const seen = { states: [], errors: [], blocked: [], ad: [] };
  const outcome = createPlayer(
    {},
    {
      videoId: 'aaaaaaaaaaa',
      onState: (code) => seen.states.push(code),
      onError: (code) => seen.errors.push(code),
      onBlocked: (value) => seen.blocked.push(value),
      onAd: (value) => seen.ad.push(value),
    },
  ).then(
    () => 'ready',
    (err) => err.message,
  );
  await new Promise((resolve) => setImmediate(resolve)); // let createPlayer build the player
  advance(20000);
  assert.equal(await outcome, 'youtube-player-timeout');
  assert.equal(fake.destroyed, true);

  advance(5000); // the iframe wakes up after all, and the visitor taps its own play button
  fake.emit(-1);
  advance(3000, () => {
    fake.t += 0.1;
  });
  fake.emit(3);
  fake.emit(1);
  fake.emit(0);
  fake.events.onError({ data: 150 });
  fake.events.onAutoplayBlocked();
  assert.deepEqual(seen, { states: [], errors: [], blocked: [], ad: [] });
});

test('a player that is ready in time is not destroyed when the 20 seconds pass', async () => {
  const { seen } = await setup();
  advance(21000);
  assert.equal(fake.destroyed, false);
  fake.emit(-1);
  assert.equal(seen.states.at(-1), -1);
});

test('after a video error, pressing play raises no tap hint', async () => {
  const { player, seen } = await setup();
  assert.equal(player.hasError(), false);
  fake.events.onError({ data: 150 });
  assert.deepEqual(seen.errors, [150]);
  assert.equal(player.hasError(), true);

  player.play();
  assert.equal(fake.did('play').length, 1, 'the request itself still goes out');
  advance(6000);
  fake.events.onAutoplayBlocked();
  assert.deepEqual(seen.blocked, []);
  assert.equal(player.isBlocked(), false);
});

test('a new cue forgets the video error, and the hint works again', async () => {
  const { player, seen } = await setup();
  fake.events.onError({ data: 100 });
  player.cue('bbbbbbbbbbb', 0); // the other version is fine
  assert.equal(player.hasError(), false);
  player.play();
  advance(3000);
  assert.deepEqual(seen.blocked, [true]);
});

test('a video that plays after an error is no longer in error', async () => {
  const { player } = await setup();
  fake.events.onError({ data: 5 });
  player.play();
  fake.emit(3);
  assert.equal(player.hasError(), true);
  fake.emit(1);
  assert.equal(player.hasError(), false);
});

test('a video error takes down a tap hint that was already showing', async () => {
  const { player, seen } = await setup();
  player.play();
  advance(3000);
  assert.deepEqual(seen.blocked, [true]);
  fake.events.onError({ data: 150 });
  assert.deepEqual(seen.blocked, [true, false]);
});

test('the length is not reported until the song itself has started', async () => {
  const { player } = await setup();
  assert.equal(player.duration(), 0);
  player.play();
  fake.emit(-1);
  fake.dur = 15; // the ad's own length
  advance(2000, () => {
    fake.t += 0.1;
  });
  assert.equal(player.isAd(), true);
  assert.equal(player.duration(), 0);

  fake.dur = 200;
  fake.emit(3);
  assert.equal(player.duration(), 0);
  fake.emit(1);
  assert.equal(player.duration(), 200);
  fake.emit(0);
  assert.equal(player.duration(), 200, 'still known after the end');
  player.cue('bbbbbbbbbbb', 0);
  assert.equal(player.duration(), 0);
});

test('another video started inside the embed is replaced by the song and never counts as it', async () => {
  const { player, seen } = await setup();
  startSong(player, 199);
  fake.emit(0);
  assert.equal(seen.states.at(-1), 0);
  const playsBefore = seen.states.filter((code) => code === 1).length;

  // The visitor picks a suggestion from YouTube's end screen.
  fake.url = 'https://www.youtube.com/watch?v=zzzzzzzzzzz';
  fake.t = 0;
  fake.emit(-1);
  fake.emit(3);
  fake.emit(1);
  assert.deepEqual(fake.did('cue').at(-1), ['cue', { videoId: 'aaaaaaaaaaa', startSeconds: 0 }]);
  assert.equal(seen.states.filter((code) => code === 1).length, playsBefore, 'its PLAYING is not passed on');
  assert.equal(seen.states.at(-1), 5);
  assert.equal(player.state(), PS.CUED);
  assert.equal(player.videoId(), 'aaaaaaaaaaa');
  assert.equal(player.hasStarted(), false);
  assert.equal(player.isPlaying(), false);
  assert.equal(player.time(), 0);

  fake.emit(0); // a stray end report from the video that was put away
  assert.equal(seen.states.filter((code) => code === 0).length, 1, 'only the song ended');
});

test('the other video is caught mid-song too, with the id anywhere in the address', async () => {
  const { player, seen } = await setup();
  startSong(player, 40);
  fake.emit(2);
  fake.url = 'https://www.youtube.com/watch?feature=player_embedded&v=zz-zz_zzzzz';
  fake.emit(1);
  assert.deepEqual(fake.did('cue').at(-1), ['cue', { videoId: 'aaaaaaaaaaa', startSeconds: 0 }]);
  assert.equal(seen.states.at(-1), 5);
});

test("the song's own video, or an address that cannot be read, changes nothing", async () => {
  const { player, seen } = await setup();
  startSong(player, 40);
  const cues = fake.did('cue').length;
  for (const url of [
    'https://www.youtube.com/watch?v=aaaaaaaaaaa',
    'https://www.youtube.com/watch?t=3&v=aaaaaaaaaaa&feature=x',
    'https://www.youtube.com/watch',
    'https://www.youtube.com/watch?v=short',
    'https://www.youtube.com/watch?v=zzzzzzzzzzzzzzzz', // not an 11-character id
    '',
    undefined,
  ]) {
    fake.emit(2);
    fake.url = url === undefined ? null : url;
    if (url === undefined) fake.getVideoUrl = undefined; // an API without the method
    fake.emit(1);
    assert.equal(seen.states.at(-1), 1, `passed on for ${url}`);
  }
  assert.equal(fake.did('cue').length, cues);
  assert.equal(player.hasStarted(), true);
});

test('just after a version switch, a report still naming the old video is not another video', async () => {
  const { player, seen } = await setup();
  startSong(player, 40);
  player.load('bbbbbbbbbbb', 40);
  fake.url = 'https://www.youtube.com/watch?v=aaaaaaaaaaa'; // the address has not caught up yet
  fake.t = 40;
  fake.emit(3);
  fake.emit(1);
  assert.equal(fake.did('cue').length, 0);
  assert.equal(seen.states.at(-1), 1);
  assert.equal(player.hasStarted(), true);

  // The address catches up. Long after that, the old video playing again is somebody
  // picking it inside the embed.
  fake.url = null;
  fake.emit(2);
  fake.emit(1);
  advance(6000, () => {
    fake.t += 0.1;
  });
  fake.url = 'https://www.youtube.com/watch?v=aaaaaaaaaaa';
  fake.emit(2);
  fake.emit(1);
  assert.deepEqual(fake.did('cue').at(-1), ['cue', { videoId: 'bbbbbbbbbbb', startSeconds: 0 }]);
});

test('a start that buffers, falls back to unstarted and stands still is still called blocked', async () => {
  const { player, seen } = await setup();
  // Seen on the real player after a version switch: 3, then -1, then 3 and 1.
  player.load('bbbbbbbbbbb', 14);
  fake.emit(3);
  fake.emit(-1);
  advance(3500);
  assert.equal(player.isBlocked(), false, 'four seconds of patience once the player has answered');
  advance(1000);
  assert.equal(player.isBlocked(), true);
  assert.deepEqual(seen.blocked, [true]);
  fake.emit(3);
  fake.emit(1);
  assert.equal(player.isBlocked(), false);
});

test("a start from YouTube's own button that stands still raises no hint", async () => {
  const { player, seen } = await setup();
  fake.emit(-1); // the visitor pressed the button inside the video; the page asked for nothing
  advance(6000);
  assert.equal(player.isBlocked(), false);
  assert.deepEqual(seen.blocked, []);
});

test('a song the player only ever names by another id is left to play', async () => {
  const { player, seen } = await setup();
  // YouTube serves this song under a different id from the start: nothing ever names ours.
  fake.url = 'https://www.youtube.com/watch?v=ccccccccccc';
  player.play();
  fake.emit(-1);
  fake.emit(3);
  fake.emit(1);
  advance(1500, () => {
    fake.t += 0.1;
  });
  assert.equal(player.hasStarted(), true);
  assert.equal(seen.states.at(-1), 1);
  fake.emit(2);
  fake.emit(1);
  advance(6000, () => {
    fake.t += 0.1;
  });
  fake.emit(3);
  fake.emit(1);
  assert.equal(fake.did('cue').length, 0, 'never put back: that would loop for ever');
  assert.equal(player.isPlaying(), true);

  // The same holds after a version switch to a video that is also served under another id.
  player.load('bbbbbbbbbbb', 10);
  fake.url = 'https://www.youtube.com/watch?v=ddddddddddd';
  fake.emit(3);
  fake.emit(1);
  advance(6000, () => {
    fake.t += 0.1;
  });
  fake.emit(2);
  fake.emit(1);
  assert.equal(fake.did('cue').length, 0);
  assert.equal(seen.states.at(-1), 1);
});

test("a start on the video's own button survives a jump while the ad is still loading", async () => {
  const { player, seen } = await setup();
  fake.emit(-1); // pressed inside the video; the page asked for nothing
  assert.equal(player.isStarting(), true);
  advance(1500); // nothing moves yet
  player.seek(10); // "+10"
  assert.equal(fake.did('cue').length, 0, 'cueing again would throw the start away');
  assert.equal(player.time(), 10);

  fake.emit(3);
  fake.emit(1);
  assert.deepEqual(fake.did('seek'), [['seek', 10]]);
  assert.equal(player.isPlaying(), true);
  assert.deepEqual(seen.blocked, []);
});

test('a cue that passes through "unstarted" on its way is not a start', async () => {
  const { player } = await setup();
  fake.manual = true;
  player.cue('aaaaaaaaaaa', 20);
  fake.emit(-1);
  assert.equal(player.isStarting(), false);
  fake.emit(5);
  assert.equal(player.isStarting(), false);

  // Once the video waits again, leaving "cued" is a press inside the video.
  fake.emit(-1);
  assert.equal(player.isStarting(), true);
  // And going back to waiting means that nothing was started after all.
  fake.emit(5);
  assert.equal(player.isStarting(), false);
});

test('a pause or a stop by the page is not undone by a late "unstarted"', async () => {
  const { player } = await setup();
  player.play();
  player.pause();
  fake.emit(-1); // the answer to the request that was just taken back
  assert.equal(player.isStarting(), false);

  fake.emit(5);
  player.stop();
  fake.emit(-1);
  assert.equal(player.isStarting(), false);

  // A new cue starts afresh: from here on, leaving "cued" is a press inside the video again.
  player.cue('aaaaaaaaaaa', 0);
  fake.emit(-1);
  assert.equal(player.isStarting(), true);
});

test("a start on the video's own button that goes nowhere is given up after four seconds", async () => {
  const { player, seen } = await setup();
  fake.emit(-1);
  advance(3500);
  assert.equal(player.isStarting(), true);
  advance(1000);
  assert.equal(player.isStarting(), false, 'the page must offer "play" again');
  assert.deepEqual(seen.blocked, [], 'the hint would point at a video that was just pressed');

  // The ad was only slow to load: as soon as it runs, the song is on its way again.
  advance(1500, () => {
    fake.t += 0.1;
  });
  assert.equal(player.isStarting(), true);
});

test('an ad that stands still offers "play" again, and one press brings it back', async () => {
  const { player, seen } = await setup();
  startAd(player);
  assert.equal(player.isStarting(), true);
  advance(2000);
  assert.equal(player.isStarting(), true, 'two seconds may be a slow connection');
  advance(1500);
  assert.equal(player.isStarting(), false);
  assert.equal(player.isAd(), true, 'it is still in front of the song');
  assert.deepEqual(seen.ad, [true]);

  const presses = fake.did('play').length;
  player.play();
  assert.equal(fake.did('play').length, presses + 1);
  assert.equal(player.isStarting(), true);
  advance(2000, () => {
    fake.t += 0.1;
  });
  assert.equal(player.isStarting(), true);
  assert.deepEqual(seen.ad, [true]);
  assert.deepEqual(seen.blocked, []);
});

test('an ad that goes on by itself after standing still is a start under way again', async () => {
  const { player } = await setup();
  startAd(player);
  advance(4000);
  assert.equal(player.isStarting(), false);
  advance(1500, () => {
    fake.t += 0.1; // tapped inside the video
  });
  assert.equal(player.isStarting(), true);

  // The same when it was the page's button that paused the ad.
  player.pause();
  assert.equal(player.isStarting(), false);
  advance(1500);
  assert.equal(player.isStarting(), false);
  advance(1500, () => {
    fake.t += 0.1;
  });
  assert.equal(player.isStarting(), true, 'a version switch must load the other video, not leave it waiting');
});

test('the end of the song is passed on once, also when the player says it twice', async () => {
  const { player, seen } = await setup();
  startSong(player, 199);
  fake.t = 200;
  fake.emit(0);
  fake.emit(0);
  assert.equal(seen.states.filter((code) => code === 0).length, 1);

  // Sung again, it ends again.
  player.playFrom(0);
  fake.emit(3);
  fake.emit(1);
  fake.emit(0);
  assert.equal(seen.states.filter((code) => code === 0).length, 2);
});

test('playing from a line after the end goes to that line, not to the beginning', async () => {
  const { player } = await setup();
  startSong(player, 199);
  fake.t = 200;
  fake.emit(0);
  fake.calls.length = 0;
  player.playFrom(60);
  assert.deepEqual(fake.calls, [['seek', 60], ['play']]);
  fake.t = 200;
  assert.equal(player.time(), 60, 'the page shows where it is going, not where the player still is');
});

test('between two reports the clock runs on by itself, at the speed of the song', async () => {
  const { player } = await setup();
  startSong(player, 30);
  const from = player.time();
  assert.ok(Math.abs(from - 30) < 0.5, `it starts at ${from}`);
  now += 400; // no fresh report from the player
  assert.ok(Math.abs(player.time() - from - 0.4) < 0.001, `0.4 s later it reads ${player.time() - from}`);

  // Never far past the last word of the player: it may have stopped to load.
  now += 5000;
  assert.ok(player.time() <= fake.t + 1);
  assert.equal(player.time(), fake.t + 1);

  // At another speed the clock runs at that speed.
  fake.t = 40;
  player.time();
  fake.events.onPlaybackRateChange({ data: 0.5 });
  const slow = player.time();
  now += 600;
  assert.ok(Math.abs(player.time() - slow - 0.3) < 0.001);
});

test('a small difference is evened out, a jump is followed at once', async () => {
  const { player } = await setup();
  startSong(player, 30);
  const before = player.time();
  now += 250;
  fake.t = before + 0.25 + 0.1; // a tenth of a second ahead of the page's own clock
  const nudged = player.time() - before - 0.25;
  assert.ok(nudged > 0 && nudged < 0.1, `a part of it at a time, not all at once (${nudged})`);
  fake.t = 90;
  assert.equal(player.time(), 90);
});

test('right after a seek the clock waits at the new place until the player has got there', async () => {
  const { player } = await setup();
  startSong(player, 30);
  player.seek(80);
  fake.t = 30; // the first reports after a seek are old
  assert.equal(player.time(), 80);
  now += 500;
  assert.equal(player.time(), 80);
  fake.t = 80.1;
  assert.ok(Math.abs(player.time() - 80.1) < 0.01);

  // A player that never gets there is believed in the end.
  player.seek(120);
  fake.t = 81;
  now += 1300;
  assert.equal(player.time(), 81);
});
