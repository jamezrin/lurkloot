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
  // one is gone: the one shown before, else the platform's first that farms, else
  // its first, else its placeholder. Whether it is on or its engine runs does not
  // count, or pausing the account on screen would show another one.
  current(accounts: readonly AccountView[]): Partial<Record<Platform, AccountView>>;
  // The one of these that is on screen: that of the platform last chosen. When
  // that platform has no account left, the first account there is, which then
  // stays until it is gone too, or the chosen one is back.
  shown(accounts: readonly AccountView[]): AccountView | undefined;
  // Only this changes the stored choice. Falling back on another account does not.
  choose(account: AccountChoice): void;
  subscribe(listener: () => void): () => void;
}

// The account with this id, if it farms or another farms in its place. One that
// repeats another has no engine to ask, and the other one is the same user.
function farming(own: readonly AccountView[], id: string | undefined): AccountView | undefined {
  const account = own.find((each) => each.id === id);
  if (account?.repeats === undefined) return account;
  const other = own.find((each) => each.id === account.repeats);
  return other?.repeats === undefined ? other : undefined;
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
  // What was shown last, so that an account signed in to in another window does
  // not take the place of one the user is looking at. It is no choice of theirs,
  // so it is not stored.
  const kept: Partial<Record<Platform, string>> = {};
  let keptPlatform: Platform | undefined;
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
    // Earlier versions stored the platform instead of the selected account ID.
    const platform = PLATFORMS.find((each) => each === stored[SELECTED_PLATFORM_KEY]);
    if (platform) last = { platform };
  }

  function current(list: readonly AccountView[]): Partial<Record<Platform, AccountView>> {
    return Object.fromEntries(
      PLATFORMS.flatMap((platform) => {
        const own = list.filter((account) => account.platform === platform);
        const recorded = own.filter(({ placeholder }) => !placeholder);
        const account =
          farming(own, chosen[platform])
          ?? farming(recorded, kept[platform])
          ?? recorded.find(({ repeats }) => repeats === undefined)
          ?? recorded[0]
          ?? own[0];
        kept[platform] = account?.id;
        return account ? [[platform, account]] : [];
      }),
    );
  }

  return {
    current,
    shown(list) {
      const byPlatform = current(list);
      const chosenOne = last && byPlatform[last.platform];
      // A placeholder is shown when the user picked it, not in place of an
      // account that is gone.
      if (chosenOne && chosenOne.id === last?.id) return chosenOne;
      const real = (platform: Platform | undefined) => {
        const account = platform && byPlatform[platform];
        return account && !account.placeholder ? account : undefined;
      };
      const account =
        real(keptPlatform)
        ?? real(last?.platform)
        ?? real(list.find(({ placeholder }) => !placeholder)?.platform);
      keptPlatform = account?.platform;
      return account ?? chosenOne ?? byPlatform.twitch ?? byPlatform.kick;
    },
    choose({ id, platform }) {
      if (last?.id === id) return;
      last = { platform, id };
      chosen[platform] = id;
      keptPlatform = undefined;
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
