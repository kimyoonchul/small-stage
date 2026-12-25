// node --test "tests/*.test.mjs"
// js/played.js: how much of a song was really played, which decides the stamp on the ticket.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlayedClock, sangItThrough, WHOLE_SONG } from '../js/played.js';

/** Plays from `from` to `to` on both clocks, sampling every `step` seconds. Returns the wall time after. */
function play(clock, from, to, step, wallStart = 0, rate = 1) {
  const steps = Math.round((to - from) / step);
  clock.sample(from, true, wallStart, rate);
  for (let i = 1; i <= steps; i++) {
    clock.sample(from + ((to - from) * i) / steps, true, wallStart + ((i * step) / rate) * 1000, rate);
  }
  return wallStart + ((steps * step) / rate) * 1000;
}

test('a song played from start to end counts in full, sampled every frame', () => {
  const clock = createPlayedClock();
  play(clock, 0, 200, 1 / 60);
  assert.ok(Math.abs(clock.seconds() - 200) < 0.01, `played ${clock.seconds()}`);
  assert.equal(sangItThrough(clock.seconds(), 200), true);
});

test('a song played in a background tab counts although almost no frame ran', () => {
  // Frames stop in a hidden tab while the song plays on: the only samples are the start,
  // one stray frame a minute in, and the player's "ended" report.
  const clock = createPlayedClock();
  clock.sample(0, true, 0);
  clock.sample(61, true, 61_000);
  clock.sample(200, false, 200_000);
  assert.ok(Math.abs(clock.seconds() - 200) < 0.01, `played ${clock.seconds()}`);
  assert.equal(sangItThrough(clock.seconds(), 200), true);
});

test('a jump to the end is not time that was sung', () => {
  const clock = createPlayedClock();
  let wall = play(clock, 0, 3, 0.1);
  // the seek bar is dragged to 0:10 before the end; the next frame comes 16 ms later
  wall += 16;
  clock.sample(190, true, wall);
  play(clock, 190, 200, 0.1, wall);
  clock.sample(200, false, wall + 10_000);
  assert.ok(clock.seconds() < 14, `played ${clock.seconds()}`);
  assert.equal(sangItThrough(clock.seconds(), 200), false);
});

test('a jump is not counted either when the page was slow to notice it', () => {
  const clock = createPlayedClock();
  clock.sample(10, true, 0);
  clock.sample(150, true, 3000); // 140 s further on, 3 s later
  assert.equal(clock.seconds(), 0);
});

test('going back does not take time away, and the part sung again counts once', () => {
  const clock = createPlayedClock();
  let wall = play(clock, 0, 30, 0.5);
  wall += 16;
  clock.sample(10, true, wall); // back to 0:10
  wall = play(clock, 10, 30, 0.5, wall);
  assert.equal(clock.seconds(), 30);
  clock.sample(30, true, wall + 16);
  play(clock, 30, 40, 0.5, wall + 16);
  assert.equal(clock.seconds(), 40);
});

test('practising the first minute three times is not singing the whole song', () => {
  const clock = createPlayedClock();
  let wall = 0;
  for (let round = 0; round < 3; round++) wall = play(clock, 0, 60, 1 / 30, wall + 16);
  clock.sample(189, true, wall + 16); // the seek bar, to the last second
  play(clock, 189, 190, 1 / 30, wall + 16);
  assert.ok(clock.seconds() <= 62, `heard ${clock.seconds()} different seconds`);
  assert.equal(sangItThrough(clock.seconds(), 190), false);
});

test('a jump is not counted on a page that has been open for minutes', () => {
  const clock = createPlayedClock();
  clock.sample(10, true, 300_000);
  clock.sample(10.1, true, 300_100);
  clock.sample(150, true, 300_116);
  assert.equal(clock.seconds(), 1);
});

test('time that passes while the song is paused, buffering or behind an ad is not counted', () => {
  const clock = createPlayedClock();
  const wall = play(clock, 0, 20, 0.5);
  clock.sample(20, false, wall + 100); // paused
  clock.sample(20.4, false, wall + 60_000); // the clock settles while paused
  clock.sample(80, false, wall + 61_000); // a seek while paused
  clock.sample(80, true, wall + 62_000); // playing again
  clock.sample(81, true, wall + 63_000);
  assert.ok(Math.abs(clock.seconds() - 21) < 0.01, `played ${clock.seconds()}`);
});

test('faster playback covers more of the song in the same time', () => {
  const clock = createPlayedClock();
  clock.sample(0, true, 0, 2);
  clock.sample(100, true, 50_000, 2); // 100 s of song in 50 s at double speed
  assert.equal(clock.seconds(), 100);
  const normal = createPlayedClock();
  normal.sample(0, true, 0, 1);
  normal.sample(100, true, 50_000, 1); // at normal speed that is a jump
  assert.equal(normal.seconds(), 0);
});

test('reset starts a new visit to the stage', () => {
  const clock = createPlayedClock();
  play(clock, 0, 50, 0.5);
  clock.reset();
  assert.equal(clock.seconds(), 0);
  clock.sample(120, true, 900_000); // the first sample after a reset has nothing before it
  assert.equal(clock.seconds(), 0);
  clock.sample(121, true, 901_000);
  assert.equal(clock.seconds(), 1);
});

test('unreadable clock values are skipped', () => {
  const clock = createPlayedClock();
  clock.sample(0, true, 0);
  clock.sample(NaN, true, 500);
  clock.sample(1, true, 1000);
  assert.equal(clock.seconds(), 1);
});

test('"sung through" means 85% of the song', () => {
  assert.equal(WHOLE_SONG, 0.85);
  assert.equal(sangItThrough(170, 200), true);
  assert.equal(sangItThrough(169.9, 200), false);
  assert.equal(sangItThrough(0, 0), false, 'a song of unknown length is never stamped as sung through');
  assert.equal(sangItThrough(500, 0), false);
});
