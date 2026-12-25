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
    this.calls = [];
    fake = this;
    queueMicrotask(() => this.events.onReady({ target: this }));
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
    return 200;
  }
  getPlaybackRate() {
    return this.rate;
  }
  setPlaybackRate(rate) {
    this.calls.push(['rate', rate]);
  }
  cueVideoById(arg) {
    this.calls.push(['cue', arg]);
    this.t = arg.startSeconds || 0;
    this.emit(5);
  }
  loadVideoById(arg) {
    this.calls.push(['load', arg]);
    this.t = 0;
    this.emit(-1);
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
  const seen = { blocked: [], ad: [], states: [] };
  const pending = createPlayer(
    {},
    {
      videoId: 'aaaaaaaaaaa',
      onState: (code) => seen.states.push(code),
      onBlocked: (value) => seen.blocked.push(value),
      onAd: (value) => seen.ad.push(value),
    },
  );
  const player = await pending;
  fake.emit(5); // the first video arrives cued
  return { player, seen };
}

beforeEach(() => {
  mock.restoreAll();
  mock.timers.reset();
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
  fake.emit(1);
  assert.deepEqual(fake.did('seek'), [['seek', 60]]);
  assert.ok(Math.abs(player.time() - 60) < 0.5);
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
  fake.t = 50;
  advance(200);
  const at = player.time();
  player.load('bbbbbbbbbbb', at);
  assert.equal(player.videoId(), 'bbbbbbbbbbb');
  assert.ok(Math.abs(player.time() - at) < 0.01, 'waits at the carried position');
  fake.t = at + 0.05;
  fake.emit(3);
  fake.emit(1);
  assert.ok(Math.abs(player.time() - at) < 0.3);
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
