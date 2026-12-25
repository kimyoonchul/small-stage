/**
 * The stage tuner's saved value ("가사 싱크" on the transport).
 *
 * It is a correction on top of the song's "offset" in data/songs.json, so it only means
 * something for the offset it was found against. Once the owner writes the correction into
 * the registry, a value left behind in their browser would be applied a second time.
 * So the value is stored with that offset, and dropped when the offset has changed since.
 */

export const SHIFT_LIMIT = 5; // seconds either way

/** One decimal place, within the limit; anything unreadable is no shift. */
export function tidyShift(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const tidy = Math.round(Math.min(SHIFT_LIMIT, Math.max(-SHIFT_LIMIT, n)) * 10) / 10;
  return tidy === 0 ? 0 : tidy; // never -0
}

/**
 * What goes into storage for a tuner value.
 * @returns {{shift:number, base:number}|null} null when there is nothing worth keeping
 */
export function packShift(shift, offset) {
  const tidy = tidyShift(shift);
  return tidy === 0 ? null : { shift: tidy, base: Number(offset) || 0 };
}

/**
 * The tuner value to use for a song whose registry offset is `offset` today.
 * @param {unknown} saved what storage holds: { shift, base }, or a bare number written before
 *   the base was kept (it was tuned against whatever the offset was; counted as base 0)
 * @returns {number} 0 when nothing was saved or the offset has changed since
 */
export function readShift(saved, offset) {
  let shift;
  let base;
  if (typeof saved === 'number') {
    shift = saved;
    base = 0;
  } else if (saved && typeof saved === 'object') {
    shift = saved.shift;
    base = Number(saved.base);
  } else {
    return 0;
  }
  const now = Number(offset) || 0;
  if (!Number.isFinite(base) || Math.abs(base - now) > 1e-6) return 0;
  return tidyShift(shift);
}
