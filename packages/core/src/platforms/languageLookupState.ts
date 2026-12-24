import { errorMessage } from "@lurkloot/shared/errors";
import type { EventEmitter } from "@lurkloot/shared/events";
import type { Platform } from "@lurkloot/shared/models";
import type { StreamLanguage } from "@lurkloot/shared/streamLanguages";
import { diagnostic } from "./adapter";

// Which channels stream in a language changes slowly, and discovery runs every
// minute, so an answer is used for a while, "nobody" included.
const ANSWER_TTL_MS = 10 * 60_000;
// The pause after a failure, doubled by each further one.
const FAILURE_PAUSE_MS = 10 * 60_000;
const FAILURE_PAUSE_MAX_MS = 60 * 60_000;
// The time one discovery refresh can take. A younger answer still says a
// stream is live; an older one only says that it was.
const FRESH_MS = 30_000;

export interface LanguageAnswer<T> {
  value: T;
  fresh: boolean;
}

// What a platform answered to "Preferred stream languages" lookups. Kept on the
// discovery state, which outlives the per-tick adapter. The lookup is only a
// preference, so discovery goes on without an answer.
export class LanguageLookupState<T> {
  private readonly answers = new Map<string, { value: T; at: number }>();
  private queue: Promise<unknown> = Promise.resolve();
  private failures = 0;
  private failedKey: string | undefined;
  private retryAt = 0;
  private languages = "";

  constructor(
    private readonly platform: Platform,
    private readonly displayName: string,
  ) {}

  // Starts a refresh. Another list of languages is worth asking for at once,
  // whatever failed for the last one.
  begin(languages: readonly StreamLanguage[]): this {
    const key = languages.join();
    if (key !== this.languages) {
      this.languages = key;
      this.failures = 0;
      this.retryAt = 0;
    }
    return this;
  }

  // The answer to `key`, from `request` when none is held. Undefined during the
  // pause after a failure. Requests run one at a time, so that pause also
  // covers the ones waiting behind the failed one. Rejects only when aborted.
  read(
    key: string,
    request: () => Promise<T>,
    emit: EventEmitter,
    signal?: AbortSignal,
  ): Promise<LanguageAnswer<T> | undefined> {
    const result = this.queue.then(async () => {
      signal?.throwIfAborted();
      const now = Date.now();
      for (const [held, { at }] of this.answers)
        if (now - at >= ANSWER_TTL_MS || at > now) this.answers.delete(held);
      const held = this.answers.get(key);
      if (held) return { value: held.value, fresh: now - held.at < FRESH_MS };
      if (now < this.retryAt) return undefined;
      try {
        const value = await request();
        this.answers.set(key, { value, at: now });
        // Another key's success does not end the streak, or one language the
        // platform keeps refusing would warn again and again.
        if (key === this.failedKey) this.failures = 0;
        return { value, fresh: true };
      } catch (error) {
        signal?.throwIfAborted();
        this.retryAt =
          Date.now() + Math.min(FAILURE_PAUSE_MS * 2 ** this.failures, FAILURE_PAUSE_MAX_MS);
        this.failures += 1;
        this.failedKey = key;
        if (this.failures === 1)
          diagnostic(
            emit,
            "warn",
            `${this.displayName} stream-language lookup failed; choosing channels without the languages it would add: ${errorMessage(error)}`,
            this.platform,
          );
        return undefined;
      }
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  // Drops the answers something newer contradicts.
  forget(): void {
    this.answers.clear();
  }
}
