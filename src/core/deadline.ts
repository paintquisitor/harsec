/** Supplied by the runtime. Core never reads a clock. */
export interface Timer {
  schedule(ms: number, onExpire: () => void): { cancel(): void };
}

export type DeadlineResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: "timeout" | "error" };

export function callWithDeadline(
  timer: Timer,
  ms: number,
  call: (signal: AbortSignal) => PromiseLike<unknown> | unknown,
): Promise<DeadlineResult> {
  if (!Number.isInteger(ms) || ms < 1 || ms > 2_147_483_647) {
    const error = new TypeError("Invalid adapter deadline.");
    delete error.stack;
    throw error;
  }
  return new Promise((resolve) => {
    const controller = new AbortController();
    let done = false;
    let handle: ReturnType<Timer["schedule"]> | undefined;
    function cancel() {
      try {
        handle?.cancel();
      } catch {
        // The outcome is already final.
      }
    }
    function finish(result: DeadlineResult) {
      if (done) return;
      done = true;
      cancel();
      resolve(result);
    }
    try {
      handle = timer.schedule(ms, () => {
        if (done) return;
        finish({ ok: false, reason: "timeout" });
        // Trusted in-process adapters must use nonthrowing abort listeners.
        // Node reports a listener exception outside this call.
        controller.abort();
      });
    } catch {
      finish({ ok: false, reason: "error" });
      return;
    }
    if (done) {
      cancel();
      return;
    }
    try {
      void Promise.resolve(call(controller.signal)).then(
        (value) => finish({ ok: true, value }),
        () => finish({ ok: false, reason: "error" }),
      );
    } catch {
      finish({ ok: false, reason: "error" });
    }
  });
}
