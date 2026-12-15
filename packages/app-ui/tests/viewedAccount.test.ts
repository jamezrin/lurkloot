import { describe, expect, it, vi } from "vitest";
import type { AccountView } from "@lurkloot/shared/controlPlane";
import type { Platform } from "@lurkloot/shared/models";
import { SELECTED_ACCOUNT_KEY, SELECTED_PLATFORM_KEY } from "@lurkloot/shared/preferences";
import { appPreferences, STORAGE_PREFIX } from "../src/preferences";
import { loadViewedAccounts } from "../src/viewedAccount";

function account(id: string, more: Partial<AccountView> = {}): AccountView {
  return {
    id,
    platform: id.split("-")[0] as Platform,
    enabled: true,
    running: true,
    auth: {
      status: "healthy",
      credential: { present: true, source: "stored", status: "checking" },
    },
    deviceLogin: null,
    ...more,
  };
}

const twitch = account("twitch");
const twitch2 = account("twitch-2");
const kick = account("kick");
const all = [twitch, twitch2, kick];
const noTwitch = account("twitch-3", { placeholder: true, enabled: false });
const noKick = account("kick", { placeholder: true, enabled: false });

function memoryStore(initial: Record<string, unknown> = {}) {
  const values = { ...initial };
  return {
    values,
    getStorage: vi.fn(async () => ({ ...values })),
    setStorage: vi.fn(async (next: Record<string, unknown>) => {
      Object.assign(values, next);
    }),
  };
}

const ids = (current: Partial<Record<Platform, AccountView>>) =>
  Object.fromEntries(Object.entries(current).map(([platform, { id }]) => [platform, id]));

describe("the account shown for each platform", () => {
  it("is the first one without a choice", async () => {
    const viewed = await loadViewedAccounts(memoryStore(), all);
    expect(ids(viewed.current(all))).toEqual({ twitch: "twitch", kick: "kick" });
    expect(viewed.current([])).toEqual({});
  });

  it("is the first that farms, whether or not it is on or runs", async () => {
    const repeats = await loadViewedAccounts(memoryStore(), all);
    const repeating = account("twitch", { repeats: "twitch-2", running: false });
    expect(ids(repeats.current([repeating, twitch2]))).toEqual({ twitch: "twitch-2" });
    const viewed = await loadViewedAccounts(memoryStore(), all);
    // Pausing the account on screen, or a failed start, must not show another.
    for (const state of [{ enabled: false }, { running: false }])
      expect(ids(viewed.current([account("twitch", state), twitch2]))).toEqual({
        twitch: "twitch",
      });
  });

  it("is the placeholder of a platform with no account", async () => {
    const viewed = await loadViewedAccounts(memoryStore(), all);
    expect(ids(viewed.current([noTwitch, kick]))).toEqual({ twitch: "twitch-3", kick: "kick" });
  });

  it("is the chosen one, and a choice on one platform leaves the other's", async () => {
    const viewed = await loadViewedAccounts(memoryStore(), all);
    viewed.choose(twitch2);
    viewed.choose(kick);
    expect(ids(viewed.current(all))).toEqual({ twitch: "twitch-2", kick: "kick" });
  });

  it("is the next one once the chosen one is gone, without changing the stored choice", async () => {
    const store = memoryStore();
    const viewed = await loadViewedAccounts(store, all);
    viewed.choose(twitch2);
    expect(ids(viewed.current([twitch, kick]))).toEqual({ twitch: "twitch", kick: "kick" });
    expect(viewed.shown([twitch, kick])?.id).toBe("twitch");
    expect(store.values).toEqual({ [SELECTED_ACCOUNT_KEY]: "twitch-2" });
    expect(store.setStorage).toHaveBeenCalledTimes(1);
  });

  it("is the account that farms in the chosen one's place, until that farms again", async () => {
    const viewed = await loadViewedAccounts(memoryStore(), all);
    const twitch3 = account("twitch-3");
    viewed.choose(twitch3);
    const repeating = { ...twitch3, repeats: "twitch-2", running: false };
    expect(ids(viewed.current([twitch, twitch2, repeating]))).toEqual({ twitch: "twitch-2" });
    expect(ids(viewed.current([twitch, twitch2, twitch3]))).toEqual({ twitch: "twitch-3" });
  });
});

describe("the account on screen", () => {
  it("is the one last chosen", async () => {
    const viewed = await loadViewedAccounts(memoryStore(), all);
    expect(viewed.shown(all)).toBe(twitch);
    viewed.choose(kick);
    expect(viewed.shown(all)).toBe(kick);
    viewed.choose(twitch2);
    expect(viewed.shown(all)).toBe(twitch2);
    expect(viewed.shown([])).toBeUndefined();
  });

  it("can be a platform nobody signed in to, when the user picks it", async () => {
    const viewed = await loadViewedAccounts(memoryStore(), [twitch, noKick]);
    expect(viewed.shown([twitch, noKick])?.id).toBe("twitch");
    viewed.choose(noKick);
    expect(viewed.shown([twitch, noKick])?.id).toBe("kick");
  });

  it("is the first account when its platform has none left", async () => {
    const viewed = await loadViewedAccounts(memoryStore(), all);
    viewed.choose(twitch2);
    expect(viewed.shown([noTwitch, kick])).toBe(kick);
    // With nobody signed in anywhere, the platform stays.
    expect(viewed.shown([noTwitch, noKick])).toBe(noTwitch);
  });

  it("is the first account when only that one has somebody signed in", async () => {
    const viewed = await loadViewedAccounts(memoryStore(), [noTwitch, kick]);
    expect(viewed.shown([noTwitch, kick])).toBe(kick);
  });
});

// Accounts come and go in other windows. Nothing there may move this one to an
// account its user did not choose.
describe("an account shown without being chosen", () => {
  const twitch3 = account("twitch-3");

  it("stays on screen when somebody signs in to the other platform", async () => {
    const store = memoryStore();
    const viewed = await loadViewedAccounts(store, [noTwitch, kick]);
    expect(viewed.shown([noTwitch, kick])).toBe(kick);
    expect(viewed.shown([twitch3, kick])).toBe(kick);
    expect(store.setStorage).not.toHaveBeenCalled();
    // Until it is gone.
    expect(viewed.shown([twitch3, noKick])).toBe(twitch3);
    expect(viewed.shown([twitch3, kick])).toBe(twitch3);
  });

  it.each([
    ["the platform an earlier version stored", { [SELECTED_PLATFORM_KEY]: "twitch" }],
    ["a stored account that is gone", { [SELECTED_ACCOUNT_KEY]: "twitch-2" }],
  ])("stays in place of %s", async (_name, stored) => {
    const store = memoryStore(stored);
    const viewed = await loadViewedAccounts(store, [noTwitch, kick]);
    viewed.shown([noTwitch, kick]);
    expect(viewed.shown([twitch3, kick])).toBe(kick);
    expect(store.values).toEqual(stored);
  });

  it("stays in place of a chosen one that went, until the user chooses", async () => {
    const store = memoryStore();
    const viewed = await loadViewedAccounts(store, all);
    viewed.choose(twitch2);
    expect(viewed.shown([noTwitch, kick])).toBe(kick);
    expect(viewed.shown([twitch3, kick])).toBe(kick);
    expect(store.values).toEqual({ [SELECTED_ACCOUNT_KEY]: "twitch-2" });
    viewed.choose(twitch3);
    expect(viewed.shown([twitch3, kick])).toBe(twitch3);
  });

  it("gives way to the chosen one when that is there again", async () => {
    const viewed = await loadViewedAccounts(memoryStore(), all);
    viewed.choose(twitch2);
    viewed.shown([noTwitch, kick]);
    expect(viewed.shown(all)).toBe(twitch2);
  });

  it("gives way to the account that the one now chosen repeats", async () => {
    const viewed = await loadViewedAccounts(memoryStore(), all);
    viewed.choose(twitch2);
    expect(viewed.shown([noTwitch, kick])).toBe(kick);
    viewed.choose(account("twitch-3"));
    viewed.choose(twitch2);
    // What they choose now repeats another account, which shows in its place.
    const repeating = { ...twitch2, repeats: "twitch", running: false };
    expect(viewed.shown([twitch, repeating, kick])).toBe(twitch);
  });

  it("stays its platform's when an account before it starts to farm", async () => {
    const viewed = await loadViewedAccounts(memoryStore(), all);
    const repeating = account("twitch", { repeats: "twitch-2", running: false });
    expect(ids(viewed.current([repeating, twitch2]))).toEqual({ twitch: "twitch-2" });
    // Somebody else signed in to that one in another window.
    expect(ids(viewed.current([twitch, twitch2]))).toEqual({ twitch: "twitch-2" });
    expect(viewed.shown([twitch, twitch2])).toBe(twitch2);
    expect(ids(viewed.current([twitch]))).toEqual({ twitch: "twitch" });
  });

  it("gives way when it was a platform nobody had signed in to", async () => {
    const viewed = await loadViewedAccounts(memoryStore(), [noTwitch, noKick]);
    expect(viewed.shown([noTwitch, noKick])).toBe(noTwitch);
    expect(viewed.shown([noTwitch, kick])).toBe(kick);
  });
});

describe("the stored choice", () => {
  it("is shown again at the next start", async () => {
    const store = memoryStore();
    (await loadViewedAccounts(store, all)).choose(twitch2);
    const next = await loadViewedAccounts(store, all);
    expect(next.shown(all)).toBe(twitch2);
    expect(store.setStorage).toHaveBeenCalledTimes(1);
    // Also while it is open and that one goes.
    expect(next.shown([twitch, kick])).toBe(twitch);
  });

  it("falls back on the first account when that one is gone, and stays stored", async () => {
    const store = memoryStore({
      [SELECTED_ACCOUNT_KEY]: "kick-4",
      [SELECTED_PLATFORM_KEY]: "kick",
    });
    const viewed = await loadViewedAccounts(store, all);
    expect(viewed.shown(all)).toBe(twitch);
    expect(store.values[SELECTED_ACCOUNT_KEY]).toBe("kick-4");
  });

  it("starts on the platform an earlier version stored", async () => {
    const viewed = await loadViewedAccounts(memoryStore({ [SELECTED_PLATFORM_KEY]: "kick" }), all);
    expect(viewed.shown(all)).toBe(kick);
  });

  it.each([{ [SELECTED_ACCOUNT_KEY]: 7 }, { [SELECTED_PLATFORM_KEY]: "youtube" }])(
    "ignores %j",
    async (stored) => {
      const viewed = await loadViewedAccounts(memoryStore(stored), all);
      expect(viewed.shown(all)).toBe(twitch);
    },
  );

  it("does without a store that fails", async () => {
    const viewed = await loadViewedAccounts(
      {
        getStorage: async () => Promise.reject(new Error("no storage")),
        setStorage: async () => Promise.reject(new Error("no storage")),
      },
      all,
    );
    viewed.choose(twitch2);
    expect(viewed.shown(all)).toBe(twitch2);
  });

  it("is kept in this browser under the preference's key", async () => {
    localStorage.clear();
    (await loadViewedAccounts(appPreferences(localStorage), all)).choose(twitch2);
    expect(localStorage.getItem(`${STORAGE_PREFIX}popup:selectedAccount`)).toBe('"twitch-2"');
  });
});

it("tells its listeners about a new choice, and about no other call", async () => {
  const viewed = await loadViewedAccounts(memoryStore(), all);
  const listener = vi.fn();
  const unsubscribe = viewed.subscribe(listener);
  viewed.choose(twitch2);
  viewed.choose(twitch2);
  viewed.current(all);
  expect(listener).toHaveBeenCalledTimes(1);
  unsubscribe();
  viewed.choose(twitch);
  expect(listener).toHaveBeenCalledTimes(1);
});
