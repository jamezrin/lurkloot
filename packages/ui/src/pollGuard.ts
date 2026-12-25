// How long a request may keep the interval from asking again. Longer than a large
// account's snapshot takes over a slow link, so that requests do not pile up
// there; and an end, so that one that never settles does not stop the polling.
export const POLL_PATIENCE_MS = 30_000;

/** Keeps an interval from asking again while the last request of its kind is
 * awaited. It holds back nothing else: what asks for a reason of its own, such as
 * another account or a change, asks at once, and passes its request to `follow`
 * so that the interval waits for that one instead. */
export interface PollGuard {
  waiting(): boolean;
  follow<T>(request: Promise<T>): Promise<T>;
}

export function createPollGuard(): PollGuard {
  // On the monotonic clock: a corrected system clock must not make this longer.
  let last: { until: number } | undefined;
  return {
    waiting: () => last !== undefined && performance.now() < last.until,
    follow(request) {
      const current = { until: performance.now() + POLL_PATIENCE_MS };
      last = current;
      const settled = () => {
        if (last === current) last = undefined;
      };
      request.then(settled, settled);
      return request;
    },
  };
}
