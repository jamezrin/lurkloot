import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "@lurkloot/locales/messages/en.json";
import { replaceFixtureAccount, resetFixture } from "../fixture/controlPlane";
import { click, mountApp, unmountApp } from "./appHarness";
import { fixtureClient } from "./helpers";

// `auth remove` and a new sign-in, in another program, give a platform another
// account while the app is open.

const text = (key: string) => (en as Record<string, { message: string }>)[key]!.message;

const rejected = vi.fn();

beforeEach(() => {
  resetFixture("onePerPlatform");
  localStorage.clear();
  sessionStorage.clear();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // A refused save rejects for a switch too, which has nobody to tell.
  process.on("unhandledRejection", rejected);
});

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  process.off("unhandledRejection", rejected);
  unmountApp();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Method = "GET" | "POST" | "DELETE";
type Client = ReturnType<typeof fixtureClient>;
const typeOf = (body: unknown) => (body as { type?: string } | undefined)?.type;

const sentTo = (client: Client, id: string) =>
  client.calls
    .filter(({ method, path }) => method === "POST" && path === `/v1/accounts/${id}/messages`)
    .map(({ body }) => typeOf(body))
    .filter((type) => type !== "getSnapshot");

const toggle = (container: Element, key: string) =>
  container.querySelector<HTMLElement>(`[role="switch"][aria-label="${text(key)}"]`);
const autoClaim = (container: Element) =>
  toggle(container, "autoClaimTitle")?.getAttribute("aria-checked");
const notice = (container: Element) => container.querySelector("[data-app-notice]");
const resetButtons = (container: Element) => [
  ...container.querySelector("[data-reset-settings=account]")!.querySelectorAll("button"),
];

// The popup's next look at the accounts.
const poll = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });

async function openSettings() {
  const client = fixtureClient();
  const request = client.request;
  const held: Array<() => void> = [];
  const control = { hold: false };
  // Held before it reaches serve.
  client.request = (async (method: Method, path: string, body?: unknown) => {
    if (control.hold && typeOf(body) === "saveSettings")
      await new Promise<void>((resolve) => held.push(resolve));
    return request(method, path, body);
  }) as Client["request"];
  const { container } = await mountApp(client);
  await click(container.querySelector('button[data-view="settings"]'));
  await vi.waitFor(() => expect(resetButtons(container)).toHaveLength(1));
  return {
    container,
    client,
    control,
    release: async () => {
      control.hold = false;
      await act(async () => held.splice(0).forEach((resolve) => resolve()));
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    },
  };
}

describe("an account replaced while the app is open", () => {
  it.each([false, true])(
    "gets none of the changes that waited for the old one (seen meanwhile: %s)",
    async (seen) => {
      const { container, client, control, release } = await openSettings();
      control.hold = true;
      await click(toggle(container, "autoClaimTitle"));
      // These wait behind it: an edit and a confirmed reset.
      await click(toggle(container, "preferKnownChannelsTitle"));
      await click(resetButtons(container)[0]);
      await click(resetButtons(container)[1]);
      await click(toggle(container, "autoClaimTitle"));
      expect(autoClaim(container)).toBe("false");
      replaceFixtureAccount("twitch", "twitch-2");
      if (seen) {
        await poll();
        // The new one's values, without the edits made to the old one.
        expect(autoClaim(container)).toBe("true");
      }
      await release();
      await vi.waitFor(() =>
        expect(sentTo(client, "twitch")).toEqual(Array(4).fill("saveSettings")),
      );
      await vi.waitFor(() => expect(notice(container)).not.toBeNull());
      expect(notice(container)!.textContent).toContain("unknown_account");
      expect(sentTo(client, "twitch-2")).toEqual([]);
      await vi.waitFor(() => expect(autoClaim(container)).toBe("true"));

      // A change made now is the new one's.
      await click(toggle(container, "autoClaimTitle"));
      await vi.waitFor(() => expect(sentTo(client, "twitch-2")).toEqual(["saveSettings"]));
      expect(autoClaim(container)).toBe("false");
    },
  );

  it("is shown with its own settings at the next look", async () => {
    const { container, client } = await openSettings();
    await click(toggle(container, "autoClaimTitle"));
    expect(autoClaim(container)).toBe("false");
    replaceFixtureAccount("twitch", "twitch-2");
    await poll();
    await vi.waitFor(() => expect(autoClaim(container)).toBe("true"));
    expect(sentTo(client, "twitch-2")).toEqual([]);
  });

  it("does not take over a reset that was asked for the old one", async () => {
    const { container } = await openSettings();
    await click(resetButtons(container)[0]);
    expect(resetButtons(container)).toHaveLength(2);
    replaceFixtureAccount("twitch", "twitch-2");
    await poll();
    await vi.waitFor(() => expect(resetButtons(container)).toHaveLength(1));
  });

  it("is not started or stopped in the old one's place, and shows at once", async () => {
    const { container, client } = await openSettings();
    await click(toggle(container, "autoClaimTitle"));
    await vi.waitFor(() => expect(sentTo(client, "twitch")).toEqual(["saveSettings"]));
    replaceFixtureAccount("twitch", "twitch-2");
    await click(container.querySelector("[data-run-switch]"));
    await vi.waitFor(() => expect(notice(container)).not.toBeNull());
    expect(sentTo(client, "twitch-2")).toEqual([]);
    // Without waiting for the next poll.
    await vi.waitFor(() => expect(autoClaim(container)).toBe("true"));
  });

  it("does not hold up shared settings", async () => {
    const { container, client } = await openSettings();
    await click(container.querySelector('[data-settings-scope="all"]'));
    replaceFixtureAccount("twitch", "twitch-2");
    await vi.waitFor(() => expect(toggle(container, "rewardEarnedTitle")).not.toBeNull());
    await click(toggle(container, "rewardEarnedTitle"));
    await vi.waitFor(() => expect(sentTo(client, "twitch-2")).toEqual(["saveSettings"]));
    expect(notice(container)).toBeNull();
  });
});
