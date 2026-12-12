import { afterEach, describe, expect, it, vi } from "vitest";
import { abortableDelay } from "@lurkloot/core/abort";

describe("abortableDelay", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves after the delay", async () => {
    vi.useFakeTimers();
    let done = false;
    void abortableDelay(1_000, new AbortController().signal).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  it("resolves early, without rejecting, when the signal aborts", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const wait = abortableDelay(60_000, controller.signal);
    controller.abort(new Error("stop"));
    await expect(wait).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resolves at once for a signal that has already aborted", async () => {
    vi.useFakeTimers();
    await expect(abortableDelay(60_000, AbortSignal.abort())).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});
