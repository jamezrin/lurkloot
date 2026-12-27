import type { ManagedWatchTab } from "@lurkloot/shared/models";
import type { SafeFetchFailure } from "./fetchError";

// A browser failure after creation is still a managed open. Keep the original
// cause distinct from a document rejected by a platform inspector.
export class WatchTabPreparationError extends Error {
  readonly openedManagedTab = true;
  constructor(
    readonly tabId: number,
    cause: unknown,
    readonly unclosedTab?: ManagedWatchTab,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "WatchTabPreparationError";
  }
}

// The host's WatchTabPort throws this when a watch tab shows something other
// than the channel page, such as Kick's security-policy JSON (#794). It is not
// an authentication failure: the auth probe takes a different route and would
// report healthy again on the next tick, reopening the tab every minute. The
// scheduler backs the platform off instead, and counts a tab it had to open as
// churn.
export class UnusableWatchTabError extends Error {
  readonly attemptedUrl?: string;
  readonly failure: SafeFetchFailure;
  readonly tabId: number;
  readonly openedManagedTab: boolean;
  readonly unclosedTab?: ManagedWatchTab;

  constructor(
    tabId: number,
    failure: SafeFetchFailure,
    options: { openedManagedTab: boolean; attemptedUrl?: string; unclosedTab?: ManagedWatchTab },
  ) {
    const detail = [
      failure.reason,
      failure.reference === undefined ? undefined : `reference ${failure.reference}`,
    ]
      .filter(Boolean)
      .join(", ");
    super(`Watch tab ${tabId} did not show the channel page${detail ? ` (${detail})` : ""}`);
    this.name = "UnusableWatchTabError";
    this.attemptedUrl = options.attemptedUrl;
    this.failure = failure;
    this.tabId = tabId;
    this.openedManagedTab = options.openedManagedTab;
    this.unclosedTab = options.unclosedTab;
  }
}
