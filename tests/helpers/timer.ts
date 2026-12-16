import type { Timer } from "../../src/core/deadline.js";
import type { AdapterDeadline } from "../../src/core/gates.js";

export const idleDeadline: AdapterDeadline = {
  timer: { schedule: () => ({ cancel() {} }) },
  timeoutMs: 1000,
};

export function fakeTimer() {
  let now = 0;
  const jobs = new Set<{ at: number; onExpire: () => void }>();
  const timer: Timer = {
    schedule(ms, onExpire) {
      const job = { at: now + ms, onExpire };
      jobs.add(job);
      return { cancel: () => { jobs.delete(job); } };
    },
  };
  return {
    timer,
    pending: () => jobs.size,
    advance(ms: number) {
      const end = now + ms;
      while (true) {
        const job = [...jobs].sort((a, b) => a.at - b.at)[0];
        if (!job || job.at > end) break;
        now = job.at;
        jobs.delete(job);
        job.onExpire();
      }
      now = end;
    },
  };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}
