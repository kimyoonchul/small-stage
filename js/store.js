/**
 * localStorage with a namespace and no surprises: every call survives storage being
 * unavailable (private mode, in-app browsers, quota), so the page renders without it.
 *
 * A write that storage refuses is kept in memory instead, so the rest of the page still
 * reads back what it wrote (a studio draft on its way to the preview) until the tab is closed.
 */
const PREFIX = 'smallstage:';

/** key -> JSON text of the values real storage would not take. */
const memory = new Map();

export const store = {
  get(key, fallback = null) {
    try {
      // A refused write is newer than whatever storage still holds under that key.
      const raw = memory.has(key) ? memory.get(key) : localStorage.getItem(PREFIX + key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  /** @returns {boolean} false when the value did not reach real storage; it is then kept for this page only. */
  set(key, value) {
    let raw;
    try {
      raw = JSON.stringify(value);
    } catch {
      return false;
    }
    if (raw === undefined) return false; // nothing that can be read back
    try {
      localStorage.setItem(PREFIX + key, raw);
      memory.delete(key);
      return true;
    } catch {
      memory.set(key, raw);
      return false;
    }
  },
  remove(key) {
    memory.delete(key);
    try {
      localStorage.removeItem(PREFIX + key);
    } catch {
      /* nothing to remove */
    }
  },
};
