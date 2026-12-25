// node --test tests/
// js/tuner.js: the stage tuner's saved value belongs to the song offset it was found against.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tidyShift, packShift, readShift, SHIFT_LIMIT } from '../js/tuner.js';

test('a tuner value is stored together with the offset it was tuned against', () => {
  assert.deepEqual(packShift(0.3, 0), { shift: 0.3, base: 0 });
  assert.deepEqual(packShift(-0.2, 1.5), { shift: -0.2, base: 1.5 });
  assert.deepEqual(packShift(0.3, undefined), { shift: 0.3, base: 0 }, 'a song without an offset has offset 0');
});

test('a tuner value of zero is not worth storing', () => {
  assert.equal(packShift(0, 0.3), null);
  assert.equal(packShift(0.04, 0), null, 'rounds to 0.0');
  assert.equal(packShift('not a number', 0), null);
});

test('the saved value comes back while the song offset is the same', () => {
  assert.equal(readShift({ shift: 0.3, base: 0 }, 0), 0.3);
  assert.equal(readShift({ shift: 0.3, base: 0 }, undefined), 0.3);
  assert.equal(readShift({ shift: -0.4, base: 1.5 }, 1.5), -0.4);
  assert.equal(readShift(packShift(0.7, 0.1 + 0.2), 0.3), 0.7, 'a rounding hair in the offset is not a change');
});

test('the saved value is dropped once the offset in the registry has changed', () => {
  // the owner tuned +0.3 by ear and then wrote "offset": 0.3 into data/songs.json
  assert.equal(readShift({ shift: 0.3, base: 0 }, 0.3), 0);
  assert.equal(readShift({ shift: 0.3, base: 0.3 }, 0), 0, 'also when the offset was taken out again');
  assert.equal(readShift({ shift: 0.3, base: 0.3 }, 0.4), 0);
});

test('a bare number from before the base was kept counts as tuned against offset 0', () => {
  assert.equal(readShift(0.2, 0), 0.2);
  assert.equal(readShift(0.2, undefined), 0.2);
  assert.equal(readShift(0.2, 0.2), 0);
  assert.equal(readShift(-0.5, 1), 0);
});

test('nothing saved, or something unreadable, is no shift', () => {
  assert.equal(readShift(null, 0), 0);
  assert.equal(readShift(undefined, 0.3), 0);
  assert.equal(readShift('0.3', 0), 0);
  assert.equal(readShift({}, 0), 0);
  assert.equal(readShift({ shift: 0.3 }, 0), 0, 'no base: it cannot be told what it was tuned against');
  assert.equal(readShift({ shift: 'x', base: 0 }, 0), 0);
});

test('values are kept to one decimal and inside the limit', () => {
  assert.equal(tidyShift(0.30000000000000004), 0.3);
  assert.equal(tidyShift(0.26), 0.3);
  assert.equal(tidyShift(99), SHIFT_LIMIT);
  assert.equal(tidyShift(-99), -SHIFT_LIMIT);
  assert.ok(Object.is(tidyShift(-0.04), 0), 'never -0, which would print as "-0.0초"');
  assert.equal(readShift({ shift: 42, base: 0 }, 0), SHIFT_LIMIT);
});
