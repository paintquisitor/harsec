import { expect, it, vi } from "vitest";
import { callWithDeadline } from "../src/core/deadline.js";
import { deferred, fakeTimer } from "./helpers/timer.js";

it("accepts a value before the deadline and cancels the timer", async () => {
  const clock = fakeTimer();
  const response = deferred<string>();
  const result = callWithDeadline(clock.timer, 10, () => response.promise);
  clock.advance(9);
  response.resolve("fake value");
  await expect(result).resolves.toEqual({ ok: true, value: "fake value" });
  expect(clock.pending()).toBe(0);
});

it.each(["resolve", "reject"] as const)("ignores a late %s after aborting", async (settle) => {
  const clock = fakeTimer();
  const response = deferred<string>();
  const abort = vi.fn();
  const result = callWithDeadline(clock.timer, 10, (signal) => {
    signal.addEventListener("abort", abort);
    return response.promise;
  });
  clock.advance(10);
  expect(abort).toHaveBeenCalledOnce();
  response[settle]("fake late value");
  await expect(result).resolves.toEqual({ ok: false, reason: "timeout" });
});

it("fails closed when the injected timer cannot schedule", async () => {
  const call = vi.fn();
  await expect(callWithDeadline({ schedule() { throw new Error("fake"); } }, 1, call))
    .resolves.toEqual({ ok: false, reason: "error" });
  expect(call).not.toHaveBeenCalled();
});

it("handles an immediate expiry without calling the adapter", async () => {
  const call = vi.fn();
  const cancel = vi.fn();
  await expect(callWithDeadline({ schedule(_, expire) { expire(); return { cancel }; } }, 1, call))
    .resolves.toEqual({ ok: false, reason: "timeout" });
  expect(cancel).toHaveBeenCalledOnce();
  expect(call).not.toHaveBeenCalled();
});

it("rejects an invalid deadline and contains a synchronous adapter exception", async () => {
  const { timer } = fakeTimer();
  expect(() => callWithDeadline(timer, 0, vi.fn())).toThrow(TypeError);
  await expect(callWithDeadline(timer, 1, () => { throw new Error("fake"); }))
    .resolves.toEqual({ ok: false, reason: "error" });
});
