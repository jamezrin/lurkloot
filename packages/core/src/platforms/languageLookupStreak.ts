import { errorMessage } from "@lurkloot/shared/errors";
import type { EventEmitter } from "@lurkloot/shared/events";
import type { Platform } from "@lurkloot/shared/models";
import { diagnostic } from "./adapter";

// Reports a failing stream-language lookup once per streak of refreshes with a
// failure, not on every refresh. The lookup is only a preference, so discovery
// goes on without it. Kept on the discovery state, which outlives the per-tick
// adapter.
export class LanguageLookupStreak {
  private failing = false;
  private reported = false;

  constructor(
    private readonly platform: Platform,
    private readonly displayName: string,
  ) {}

  // Starts a refresh. A refresh that got through without a failure ends the
  // streak.
  reporter(emit: EventEmitter): (error: unknown) => void {
    if (!this.failing) this.reported = false;
    this.failing = false;
    return (error) => {
      this.failing = true;
      if (this.reported) return;
      this.reported = true;
      diagnostic(
        emit,
        "warn",
        `${this.displayName} stream-language lookup failed; choosing channels without the languages it would add: ${errorMessage(error)}`,
        this.platform,
      );
    };
  }
}
