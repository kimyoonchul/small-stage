/**
 * Keeps the screen on while a song plays (the Screen Wake Lock API, where there is one).
 *
 * The player reports "playing" more than once in a row, and a lock takes a moment to
 * arrive. So the wish is remembered, only one request is ever under way, and a lock that
 * arrives after it stopped being wanted is given straight back.
 *
 * @param {() => Promise<object>} request asks for a lock (navigator.wakeLock.request('screen'))
 * @param {() => boolean} [canRequest] false where asking is pointless (no API, page hidden)
 */
export function createAwake(request, canRequest = () => true) {
  let lock = null;
  let wanted = false;
  let pending = false;

  const giveBack = (held) => {
    try {
      Promise.resolve(held.release()).catch(() => {});
    } catch {
      /* already gone */
    }
  };

  return {
    /** @param {boolean} on whether the screen should stay awake from now on */
    async set(on) {
      wanted = Boolean(on);
      if (!wanted) {
        if (lock) {
          const held = lock;
          lock = null;
          giveBack(held);
        }
        return;
      }
      if (lock || pending) return;
      let allowed = false;
      try {
        allowed = canRequest();
      } catch {
        allowed = false;
      }
      if (!allowed) return;

      pending = true;
      let got = null;
      try {
        got = await request();
      } catch {
        got = null; // not allowed right now; the video itself usually keeps the screen on
      }
      pending = false;
      if (!got) return;
      if (!wanted || lock) {
        giveBack(got);
        return;
      }
      lock = got;
      // The browser takes the lock back by itself when the page is hidden.
      if (typeof got.addEventListener === 'function') {
        got.addEventListener('release', () => {
          if (lock === got) lock = null;
        });
      }
    },
    /** True while a lock is held. */
    held: () => lock !== null,
    /** True while the screen is meant to stay awake, whether or not a lock could be had. */
    wanted: () => wanted,
  };
}
