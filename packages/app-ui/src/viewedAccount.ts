import type { AccountView } from "@lurkloot/shared/controlPlane";
import { PLATFORMS, type Platform } from "@lurkloot/shared/models";
import {
  type PreferenceStore,
  SELECTED_ACCOUNT_KEY,
  SELECTED_PLATFORM_KEY,
} from "@lurkloot/shared/preferences";

// Which account the app shows. It is a matter of this client alone: serve farms
// every account whichever one is viewed, and no other open window follows.

type AccountChoice = Pick<AccountView, "id" | "platform">;

export interface ViewedAccounts {
  // The account shown for each platform. Without a choice, or once the chosen
  // one is gone: the platform's first that farms, else its first, else its
  // placeholder. Whether it is on or its engine runs does not count, or pausing
  // the account on screen would show another one.
  current(accounts: readonly AccountView[]): Partial<Record<Platform, AccountView>>;
  // The one of these that is on screen: that of the platform last chosen. When
  // that platform has no account left, the first account there is.
  shown(accounts: readonly AccountView[]): AccountView | undefined;
  // Only this changes the stored choice. Falling back on another account does not.
  choose(account: AccountChoice): void;
  subscribe(listener: () => void): () => void;
}

function currentOf(
  accounts: readonly AccountView[],
  platform: Platform,
  chosenId: string | undefined,
): AccountView | undefined {
  const own = accounts.filter((account) => account.platform === platform);
  const chosen = own.find(({ id }) => id === chosenId);
  // An account that repeats another has no engine to ask, and the other one is
  // the same user.
  const farming =
    chosen?.repeats === undefined ? chosen : own.find(({ id }) => id === chosen.repeats);
  if (farming && farming.repeats === undefined) return farming;
  const recorded = own.filter(({ placeholder }) => !placeholder);
  return recorded.find(({ repeats }) => repeats === undefined) ?? recorded[0] ?? own[0];
}

/** Reads the choice of an earlier visit, so that the first snapshot asked for is
 * the right account's. `accounts` is the list at the start. */
export async function loadViewedAccounts(
  store: Pick<PreferenceStore, "getStorage" | "setStorage">,
  accounts: readonly AccountView[],
): Promise<ViewedAccounts> {
  // Kept for each platform, so that a look at the other one changes neither.
  const chosen: Partial<Record<Platform, string>> = {};
  // The platform on screen, and the account chosen there.
  let last: { platform: Platform; id?: string } | undefined;
  const listeners = new Set<() => void>();

  const stored = await store
    .getStorage([SELECTED_ACCOUNT_KEY, SELECTED_PLATFORM_KEY])
    .catch((): Record<string, unknown> => ({}));
  const storedId = stored[SELECTED_ACCOUNT_KEY];
  const found = accounts.find(({ id }) => id === storedId);
  if (found) {
    last = { platform: found.platform, id: found.id };
    chosen[found.platform] = found.id;
  } else if (storedId === undefined) {
    // Versions with one account per platform stored the platform.
    const platform = PLATFORMS.find((each) => each === stored[SELECTED_PLATFORM_KEY]);
    if (platform) last = { platform };
  }

  function current(list: readonly AccountView[]): Partial<Record<Platform, AccountView>> {
    return Object.fromEntries(
      PLATFORMS.flatMap((platform) => {
        const account = currentOf(list, platform, chosen[platform]);
        return account ? [[platform, account]] : [];
      }),
    );
  }

  return {
    current,
    shown(list) {
      const byPlatform = current(list);
      const own = last && byPlatform[last.platform];
      // A placeholder is shown when the user picked it, not in place of an
      // account that is gone.
      if (own && (!own.placeholder || own.id === last?.id)) return own;
      const first = list.find(({ placeholder }) => !placeholder);
      return (first && byPlatform[first.platform]) ?? own ?? byPlatform.twitch ?? byPlatform.kick;
    },
    choose({ id, platform }) {
      if (last?.id === id) return;
      last = { platform, id };
      chosen[platform] = id;
      // Without storage the choice lasts for this visit.
      void store.setStorage({ [SELECTED_ACCOUNT_KEY]: id }).catch(() => {});
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
