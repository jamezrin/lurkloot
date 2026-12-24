import { expect, it } from "vitest";
import { preferenceRoutes } from "../src/runtime/preferences";

function fixture(initial: Record<string, unknown>) {
  let disk = initial;
  const routes = preferenceRoutes({
    read: async () => ({ value: disk, savedAt: "" }),
    write: async (value) => {
      disk = value as Record<string, unknown>;
    },
  });
  return {
    read: async () => (await routes.find((r) => r.method === "GET")!.handle(undefined, {})).body,
    save: (patch: unknown) => routes.find((r) => r.method === "POST")!.handle(patch, {}),
    disk: () => disk,
  };
}

it("filters stored keys individually and preserves unknown data across a downgrade", async () => {
  const prior = { version: 1, language: "es", newer: { keep: true }, sidebar: 5 };
  const store = fixture(prior);
  expect(await store.read()).toEqual({ language: "es" });
  await expect(store.save({ newer: "replace" })).rejects.toThrow();
  await store.save({ platform: "kick" });
  expect(store.disk()).toEqual({ ...prior, platform: "kick" });
});

it("stores logical values and serializes object patches across clients", async () => {
  const store = fixture({});
  await Promise.all([
    store.save({ appearance: { mode: "dark" }, collapsedSections: { "general.drops": true } }),
    store.save({ appearance: { dark: "vice-city" }, collapsedSections: { kick: false } }),
  ]);
  const expected = {
    appearance: { mode: "dark", dark: "vice-city" },
    collapsedSections: { "general.drops": true, kick: false },
  };
  expect(store.disk()).toEqual({ version: 1, ...expected });
  expect(await store.read()).toEqual(expected);
});

it.each([
  { watchStreakView: { followedOnly: "yes" } },
  { watchStreakView: { sort: "name" } },
  { watchStreakView: { other: true } },
  { watchStreakView: "count" },
  { sidebar: "banana" },
  { platform: '"kick"' },
  { account: "twitch-1" },
  { account: "../twitch" },
  { account: 2 },
  { language: "unknown" },
  { watchStreakHistorySort: "date" },
  { appearance: '{"mode":"dark"}' },
  { appearance: { mode: "purple" } },
  { appearance: { popupScale: 2 } },
  { collapsedSections: { kick: "false" } },
  { platformSwitch: "true" },
  { dismissedUpdate: "v2.1.0" },
  { dismissedUpdate: "2.1.0-rc.1" },
  { dismissedUpdate: 2 },
  { version: 2 },
  { "lurkloot.app.serveToken": "secret" },
])("rejects malformed or unknown patches atomically %j", async (patch) => {
  const store = fixture({ language: "es" });
  await expect(store.save({ platform: "twitch", ...patch })).rejects.toThrow();
  expect(store.disk()).toEqual({ language: "es" });
});

it("stores whether the sidebar shows the platform switch", async () => {
  const store = fixture({});
  await store.save({ platformSwitch: true });
  expect(store.disk()).toEqual({ version: 1, platformSwitch: true });
  expect(await store.read()).toEqual({ platformSwitch: true });
});

it("stores which account was last viewed", async () => {
  const store = fixture({});
  await store.save({ account: "twitch-2" });
  expect(store.disk()).toEqual({ version: 1, account: "twitch-2" });
  expect(await store.read()).toEqual({ account: "twitch-2" });
});

it("leaves a newer preferences document alone", async () => {
  const store = fixture({ version: 2, language: "es" });
  await expect(store.save({ language: "en" })).rejects.toThrow(/version/);
  expect(store.disk()).toEqual({ version: 2, language: "es" });
});

it("keeps the Watch Streak Tracker's channel sort", async () => {
  const store = fixture({});
  await store.save({ watchStreakHistorySort: "name" });
  expect(await store.read()).toEqual({ watchStreakHistorySort: "name" });
  await store.save({ watchStreakHistorySort: "run" });
  expect(store.disk()).toEqual({ version: 1, watchStreakHistorySort: "run" });
});

it("retains future theme fields without exposing them or blocking edits", async () => {
  const store = fixture({ version: 1, appearance: { mode: "dark", future: "keep" } });
  expect(await store.read()).toEqual({ appearance: { mode: "dark" } });
  await store.save({ appearance: { dark: "vice-city" } });
  expect(store.disk().appearance).toEqual({ mode: "dark", future: "keep", dark: "vice-city" });
});

it("keeps the Streaks tab's view, merging each field across clients", async () => {
  const store = fixture({ version: 1, watchStreakView: { sort: "due", future: 3 } });
  expect(await store.read()).toEqual({ watchStreakView: { sort: "due" } });
  await Promise.all([
    store.save({ watchStreakView: { followedOnly: true } }),
    store.save({ watchStreakView: { sort: "count" } }),
  ]);
  expect(store.disk()).toEqual({
    version: 1,
    watchStreakView: { followedOnly: true, sort: "count", future: 3 },
  });
  expect(await store.read()).toEqual({ watchStreakView: { followedOnly: true, sort: "count" } });
});
