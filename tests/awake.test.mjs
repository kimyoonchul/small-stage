// node --test "tests/*.test.mjs"
// js/awake.js: one wake lock at a time, however often and however quickly it is asked for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAwake } from '../js/awake.js';

/** A stand-in for navigator.wakeLock: every request waits until the test answers it. */
function fakeWakeLock() {
  const asked = [];
  const locks = [];
  const request = () =>
    new Promise((resolve, reject) => {
      asked.push({
        grant() {
          const lock = {
            released: 0,
            listeners: [],
            release() {
              this.released += 1;
              return Promise.resolve();
            },
            addEventListener(type, fn) {
              if (type === 'release') this.listeners.push(fn);
            },
            /** What the browser does when the page is hidden. */
            takenBack() {
              for (const fn of this.listeners) fn();
            },
          };
          locks.push(lock);
          resolve(lock);
          return lock;
        },
        refuse() {
          reject(new DOMException('not allowed', 'NotAllowedError'));
        },
      });
    });
  return { asked, locks, request };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('two "playing" reports in a row ask for one lock', async () => {
  const wl = fakeWakeLock();
  const awake = createAwake(wl.request);
  awake.set(true);
  awake.set(true); // the second report arrives while the first request is still under way
  await settle();
  assert.equal(wl.asked.length, 1);
  const lock = wl.asked[0].grant();
  await settle();
  assert.equal(awake.held(), true);
  awake.set(true);
  await settle();
  assert.equal(wl.asked.length, 1, 'a held lock is not asked for again');
  await awake.set(false);
  assert.equal(lock.released, 1);
  assert.equal(awake.held(), false);
});

test('a lock that arrives after the song was paused is given straight back', async () => {
  const wl = fakeWakeLock();
  const awake = createAwake(wl.request);
  awake.set(true);
  await settle();
  awake.set(false); // paused before the browser answered
  const lock = wl.asked[0].grant();
  await settle();
  assert.equal(lock.released, 1, 'nothing else holds this lock, so it has to be released here');
  assert.equal(awake.held(), false);
});

test('pause and play again while a request is under way ends with one lock held', async () => {
  const wl = fakeWakeLock();
  const awake = createAwake(wl.request);
  awake.set(true);
  await settle();
  awake.set(false);
  awake.set(true);
  await settle();
  assert.equal(wl.asked.length, 1, 'the request that is under way serves the new wish');
  const lock = wl.asked[0].grant();
  await settle();
  assert.equal(awake.held(), true);
  assert.equal(lock.released, 0);
  assert.equal(wl.locks.length, 1);
});

test('a lock the browser takes back is asked for again on the next "playing"', async () => {
  const wl = fakeWakeLock();
  const awake = createAwake(wl.request);
  awake.set(true);
  await settle();
  const first = wl.asked[0].grant();
  await settle();
  first.takenBack(); // the page was hidden
  assert.equal(awake.held(), false);
  assert.equal(awake.wanted(), true);
  awake.set(true);
  await settle();
  assert.equal(wl.asked.length, 2);
  wl.asked[1].grant();
  await settle();
  assert.equal(awake.held(), true);
  await awake.set(false);
  assert.equal(first.released, 0, 'the lock the browser already took back is not released a second time');
  assert.equal(wl.locks[1].released, 1);
});

test('a refused request leaves nothing held and can be tried again', async () => {
  const wl = fakeWakeLock();
  const awake = createAwake(wl.request);
  awake.set(true);
  await settle();
  wl.asked[0].refuse();
  await settle();
  assert.equal(awake.held(), false);
  awake.set(true);
  await settle();
  assert.equal(wl.asked.length, 2);
});

test('nothing is asked where asking is pointless', async () => {
  const wl = fakeWakeLock();
  let visible = false;
  const awake = createAwake(wl.request, () => visible);
  await awake.set(true);
  assert.equal(wl.asked.length, 0);
  assert.equal(awake.wanted(), true);
  visible = true;
  awake.set(true);
  await settle();
  assert.equal(wl.asked.length, 1);
  // a check that throws (no API at all) counts as "cannot ask"
  const broken = createAwake(wl.request, () => {
    throw new TypeError('navigator.wakeLock is undefined');
  });
  await broken.set(true);
  assert.equal(wl.asked.length, 1);
});
