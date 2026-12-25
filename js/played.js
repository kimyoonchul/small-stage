/**
 * How much of a song was really played, for the stamp on the ending ticket.
 *
 * It is measured on the player's own clock, not by counting animation frames: frames stop
 * in a background tab while the song plays on. Each sample adds the distance the clock has
 * moved since the sample before, when the song was playing in between and the move is one
 * that playing can explain. A seek is not: it moves the clock further than the time that
 * went by.
 */

/** A step this small (seconds) is taken as playing whatever the wall clock says. */
const SMALL_STEP = 2;
/** Leeway (seconds) for a clock that is read a moment late or eased toward a new report. */
const SLACK = 2;
/** The share of a song that counts as having sung it through. */
export const WHOLE_SONG = 0.85;

export function createPlayedClock() {
  let total = 0;
  let lastT = null; // the clock at the last sample
  let lastAt = 0; // when that was (ms)
  let wasPlaying = false; // the song was sounding at the last sample

  return {
    reset() {
      total = 0;
      lastT = null;
      wasPlaying = false;
    },
    /**
     * @param {number} t the player clock, in seconds
     * @param {boolean} playing the song itself is sounding right now
     * @param {number} now wall time in ms (performance.now())
     * @param {number} [rate] playback speed, 1 for normal
     */
    sample(t, playing, now, rate = 1) {
      if (!Number.isFinite(t)) return;
      if (wasPlaying && lastT != null) {
        const moved = t - lastT;
        const room = ((now - lastAt) / 1000) * (rate > 0 ? rate : 1) + SLACK;
        if (moved > 0 && (moved < SMALL_STEP || moved <= room)) total += moved;
      }
      lastT = t;
      lastAt = now;
      wasPlaying = Boolean(playing);
    },
    /** Seconds of the song that were played so far. */
    seconds: () => total,
  };
}

/** True when enough of a song of `total` seconds was played to call it sung through. */
export function sangItThrough(played, total) {
  return total > 0 && played >= total * WHOLE_SONG;
}
