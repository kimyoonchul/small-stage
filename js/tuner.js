/**
 * The stage tuner's saved value ("가사 싱크" on the transport).
 *
 * It is a correction on top of the song's "offset" in data/songs.json, so it only means
 * something for the offset it was found against. Once the owner writes the correction into
 * the registry, a value left behind in their browser would be applied a second time.
 * So the value is stored with that offset, and dropped when the offset has changed since.
 * The same goes for the lyrics themselves: the time of their first line is kept along, and when
 * the owner has moved the lines in the file since, the correction for the old ones is dropped.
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
 * @param {number} shift
 * @param {number} offset the song's offset in the registry
 * @param {number|null} [first] when the first lyric line begins, if the lyrics are there
 * @returns {{shift:number, base:number, first?:number}|null} null when there is nothing worth keeping
 */
export function packShift(shift, offset, first = null) {
  const tidy = tidyShift(shift);
  if (tidy === 0) return null;
  const packed = { shift: tidy, base: Number(offset) || 0 };
  if (Number.isFinite(first)) packed.first = first;
  return packed;
}

/**
 * The tuner value to use for a song whose registry offset is `offset` today.
 * @param {unknown} saved what storage holds: { shift, base, first }, or a bare number written before
 *   the base was kept (it was tuned against whatever the offset was; counted as base 0)
 * @param {number} offset
 * @param {number|null} [first] when the first lyric line begins, once the lyrics have loaded
 * @returns {number} 0 when nothing was saved, or the offset or the lyrics have changed since
 */
export function readShift(saved, offset, first = null) {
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
  // A value kept without a first line says nothing about it, and stays.
  if (Number.isFinite(first) && Number.isFinite(saved.first) && Math.abs(saved.first - first) > 0.01) return 0;
  return tidyShift(shift);
}
