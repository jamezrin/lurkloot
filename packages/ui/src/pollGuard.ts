/** Keeps an interval from asking again while the last request of its kind is
 * awaited. It holds back nothing else: what asks for a reason of its own, such as
 * another account or a change, asks at once, and passes its request to `follow`
 * so that the interval waits for that one instead. */
export interface PollGuard {
  waiting(): boolean;
  /** Whether the last request is awaited, also on a host that cannot promise its
   * answer. For looks that may be left out, as the interval makes up for them. */
  pending(): boolean;
  follow<T>(request: Promise<T>): Promise<T>;
}

/** With `readsAlwaysEnd` false the interval never waits (`PopupAdapter`). */
export function createPollGuard(readsAlwaysEnd: boolean): PollGuard {
  let last: Promise<unknown> | undefined;
  return {
    waiting: () => readsAlwaysEnd && last !== undefined,
    pending: () => last !== undefined,
    follow(request) {
      last = request;
      const settled = () => {
        if (last === request) last = undefined;
      };
      request.then(settled, settled);
      return request;
    },
  };
}
