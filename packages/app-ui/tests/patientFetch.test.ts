import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FIRST_PATIENCE_MS,
  fetchPatiently,
  MAX_PATIENCE_MS,
  type Patience,
} from "../src/patientFetch";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const S = 1000;

/** A server behind a link: `answer` says when each part of an answer arrives, in
 * seconds after the request, or that nothing ever does. */
function link(answer: (request: number, sentAt: number) => number[] | "silence") {
  const began = Date.now();
  const sentAt: number[] = [];
  const state = { open: 0, most: 0 };
  const send = (signal: AbortSignal) => {
    const at = (Date.now() - began) / S;
    sentAt.push(at);
    const parts = answer(sentAt.length, at);
    if (signal.aborted) return Promise.reject<Response>(signal.reason);
    state.open += 1;
    state.most = Math.max(state.most, state.open);
    let ended = false;
    const end = () => {
      if (!ended) state.open -= 1;
      ended = true;
    };
    return new Promise<Response>((resolve, reject) => {
      let body: ReadableStreamDefaultController<Uint8Array> | undefined;
      signal.addEventListener("abort", () => {
        if (ended) return;
        end();
        reject(signal.reason);
        body?.error(signal.reason);
      });
      if (parts === "silence") return;
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => void (body = controller),
      });
      setTimeout(() => {
        if (!ended) resolve(new Response(stream, { headers: { "x-part": "head" } }));
      }, parts[0]! * S);
      parts.slice(1).forEach((after, index, { length }) =>
        setTimeout(() => {
          if (ended) return;
          body!.enqueue(new TextEncoder().encode("€"));
          if (index < length - 1) return;
          body!.close();
          end();
        }, after * S),
      );
    });
  };
  return { send, sentAt, state };
}

async function outcome(answer: Promise<Response>, seconds: number) {
  let text: string | undefined;
  let error: unknown;
  let tookS: number | undefined;
  const began = Date.now();
  void answer.then(
    async (response) => {
      tookS = (Date.now() - began) / S;
      text = await response.text();
    },
    (reason: unknown) => void (error = reason),
  );
  await vi.advanceTimersByTimeAsync(seconds * S);
  return { text, error, tookS };
}

describe("fetchPatiently", () => {
  it("returns the whole answer, with its status and headers", async () => {
    const { send } = link(() => [0.1, 0.2, 0.3]);
    const answer = fetchPatiently(send, {});
    expect(await outcome(answer, 1)).toEqual({ text: "€€", error: undefined, tookS: 0.3 });
    expect((await answer).headers.get("x-part")).toBe("head");
    const empty = await fetchPatiently(async () => new Response(null, { status: 204 }), {});
    expect(empty.status).toBe(204);
  });

  // A server that accepts and never answers. The polls before went out at 0, 5 and
  // 10 s, by which time every connection of the browser was taken.
  it("sends a request again that hears nothing, and never has two open", async () => {
    const { send, sentAt, state } = link(() => "silence");
    const { text, error } = await outcome(fetchPatiently(send, {}), 300);
    expect([text, error]).toEqual([undefined, undefined]);
    expect(sentAt).toEqual([0, 5, 10, 20, 40, 80, 140, 200, 260]);
    expect(state).toEqual({ open: 1, most: 1 });
  });

  it.each([1, 4, 9, 14, 40, 200, 3600])(
    "is answered at most a minute after %i s of silence are over",
    async (silence) => {
      const { send, state } = link((_, at) => (at < silence ? "silence" : [0.1, 0.2]));
      const { text, tookS } = await outcome(fetchPatiently(send, {}), silence + 61);
      expect(text).toBe("€");
      expect(tookS! - silence).toBeLessThanOrEqual(silence <= 10 ? 5.2 : 60.2);
      expect(state).toEqual({ open: 0, most: 1 });
    },
  );

  it("does not cut a download that takes a minute, or ten", async () => {
    for (const seconds of [60, 600]) {
      const parts = Array.from({ length: seconds / 4 }, (_, index) => 4 * (index + 1));
      const { send, sentAt } = link(() => parts);
      const { text } = await outcome(fetchPatiently(send, {}), seconds + 1);
      expect(text).toHaveLength(parts.length - 1);
      expect(sentAt).toEqual([0]);
    }
  });

  it("sends a download again that stops halfway", async () => {
    const { send, sentAt } = link((request) => (request === 1 ? [0.1, 1, 9999] : [0.1, 0.2]));
    expect((await outcome(fetchPatiently(send, {}), 20)).text).toBe("€");
    expect(sentAt).toEqual([0, 6]);
  });

  // A proxy that hands over an answer only once it has all of it.
  it.each([6, 12, 30, 59])(
    "learns to wait for an answer that always takes %i s to begin",
    async (seconds) => {
      const patience: Patience = {};
      const { send, sentAt } = link(() => [seconds, seconds]);
      expect((await outcome(fetchPatiently(send, patience), 400)).text).toBe("€");
      const first = sentAt.length;
      expect(first).toBeGreaterThan(1);
      for (let again = 0; again < 5; again += 1)
        expect((await outcome(fetchPatiently(send, patience), seconds + 1)).text).toBe("€");
      expect(sentAt).toHaveLength(first + 5);
    },
  );

  it("is as quick as at first once answers are", async () => {
    const patience: Patience = { ms: MAX_PATIENCE_MS };
    await outcome(fetchPatiently(link(() => [0.1, 0.2]).send, patience), 1);
    expect(patience.ms).toBe(FIRST_PATIENCE_MS);
  });

  it("leaves a refused connection to the caller", async () => {
    const send = vi.fn(async () => Promise.reject(new TypeError("Failed to fetch")));
    await expect(fetchPatiently(send, {})).rejects.toThrow("Failed to fetch");
    expect(send).toHaveBeenCalledOnce();
  });

  it("ends when it is stopped, while it waits or before", async () => {
    const { send, sentAt, state } = link(() => "silence");
    const stop = new AbortController();
    const waiting = fetchPatiently(send, {}, stop.signal).catch(() => "stopped");
    await vi.advanceTimersByTimeAsync(7 * S);
    stop.abort();
    expect(await waiting).toBe("stopped");
    expect(await fetchPatiently(send, {}, stop.signal).catch(() => "stopped")).toBe("stopped");
    await vi.advanceTimersByTimeAsync(100 * S);
    expect(sentAt).toEqual([0, 5, 7]);
    expect(state.open).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
