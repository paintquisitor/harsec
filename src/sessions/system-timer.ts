import type { Timer } from "../core/deadline.js";

export const systemTimer: Timer = Object.freeze({
  schedule(ms: number, onExpire: () => void) {
    const handle = setTimeout(onExpire, ms);
    return { cancel: () => clearTimeout(handle) };
  },
});
