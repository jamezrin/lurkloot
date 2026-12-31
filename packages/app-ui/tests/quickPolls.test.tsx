import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Platform } from "@lurkloot/shared/models";
import { QUICK_POLL_TIMES_MS } from "../../ui/src/quickPolls";
import { resetFixture } from "../fixture/controlPlane";
import type { ViewedAccounts } from "../src/viewedAccount";
import { click, mountApp, unmountApp } from "./appHarness";
import { fixtureClient } from "./helpers";

// The looks the popup takes after an action (popupQuickPolls.test.tsx), over
// accounts that each answer for themselves.

const app = vi.hoisted(() => ({ viewed: undefined as unknown }));
vi.mock("../src/viewedAccount", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/viewedAccount")>();
  return {
    ...original,
    loadViewedAccounts: async (...args: Parameters<typeof original.loadViewedAccounts>) =>
      (app.viewed = await original.loadViewedAccounts(...args)),
  };
});

const LOOKS = QUICK_POLL_TIMES_MS.length;

beforeEach(() => {
  resetFixture("several");
  localStorage.clear();
  sessionStorage.clear();
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  unmountApp();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const choose = (id: string, platform: Platform) =>
  act(async () => (app.viewed as ViewedAccounts).choose({ id, platform }));

/** The app, just after a five-second poll, over a serve that takes `delay` ms to
 * answer. */
async function openApp(view?: string) {
  const client = fixtureClient();
  const { request } = client;
  const link = { delay: 0 };
  const open = new Map<string, number>();
  const most = new Map<string, number>();
  client.request = (async (method: "GET" | "POST" | "DELETE", path: string, body?: unknown) => {
    const type = (body as { type?: string } | undefined)?.type;
    const id = /^\/v1\/accounts\/([^/]+)\/messages$/.exec(path)?.[1];
    const look = id && type === "getSnapshot" ? id : undefined;
    if (look) {
      open.set(look, (open.get(look) ?? 0) + 1);
      most.set(look, Math.max(most.get(look) ?? 0, open.get(look)!));
    }
    const answer = await request(method, path, body);
    if (link.delay) await new Promise((resolve) => setTimeout(resolve, link.delay));
    if (look) open.set(look, open.get(look)! - 1);
    return answer;
  }) as typeof request;
  const { container } = await mountApp(client);
  if (view) await click(container.querySelector(`button[data-view="${view}"]`));
  // To the next poll, which tells how far the popup is in its five seconds.
  const looks = () =>
    client.calls.splice(0).flatMap(({ path, body }) => {
      const id = /^\/v1\/accounts\/([^/]+)\/messages$/.exec(path)?.[1];
      return id && (body as { type?: string }).type === "getSnapshot" ? [id] : [];
    });
  await pass(100);
  looks();
  for (let waited = 0; waited < 5000 && looks().length === 0; waited += 100) await pass(100);
  return { container, looks, most, link };
}

const runSwitch = (container: Element) => container.querySelector("[data-run-switch]");

describe("the looks after an action in the app", () => {
  it("are eight of each account shown", async () => {
    const { container, looks } = await openApp();
    await click(runSwitch(container));
    await pass(60_000);
    const asked = looks();
    // A poll more or less, as the action's own answer reads nothing.
    for (const id of ["twitch", "kick"])
      expect([id, asked.filter((each) => each === id).length]).toEqual([id, 12 + LOOKS]);
  });

  it("never overlap over a slow link", async () => {
    const { container, looks, most, link } = await openApp();
    link.delay = 1200;
    most.clear();
    await click(runSwitch(container));
    await pass(30_000);
    expect(looks().length).toBeGreaterThan(0);
    expect(most.get("twitch")).toBe(1);
    expect(most.get("kick")).toBe(1);
  });

  it("end when another account is chosen", async () => {
    const { container, looks } = await openApp();
    await click(runSwitch(container));
    await pass(300);
    expect(looks()).toEqual(["twitch", "kick"]);
    await choose("twitch-2", "twitch");
    await pass(0);
    // Its first look.
    expect(looks()).toContain("twitch-2");
    await pass(4000);
    expect(looks()).toEqual([]);
  });

  it("do not follow an answer that comes after another account was chosen", async () => {
    const { container, looks, link } = await openApp();
    link.delay = 1000;
    await click(runSwitch(container));
    await pass(100);
    link.delay = 0;
    await choose("twitch-2", "twitch");
    await pass(100);
    looks();
    await pass(4000);
    expect(looks()).toEqual([]);
  });

  it("go on over a look at the other platform", async () => {
    const { container, looks } = await openApp();
    await click(runSwitch(container));
    await pass(300);
    looks();
    await choose("kick", "kick");
    await pass(1000);
    expect(looks()).toEqual(["twitch", "kick", "twitch", "kick"]);
  });
});
