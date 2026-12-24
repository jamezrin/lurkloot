import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTabRegistry,
  hasValidTwitchIntegrity,
  setTwitchIntegrity,
  type TabRegistry,
  twitchMintHeld,
} from "@lurkloot/core/tabRegistry";
import type { PageFetcher } from "@lurkloot/core/adapter";
import { ensureTwitchIntegrityWithBrowser, TWITCH_PAGE_CONTEXT_URL } from "../src/core/browserTabs";
import { twitchAdapter } from "./helpers/adapters";

// #1457: joining a raid is an extra, so it uses the integrity token it finds and
// never gets one. Real adapter, real token acquisition.
describe("raids and Twitch integrity", () => {
  let registry: TabRegistry;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    registry = createTabRegistry();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    const sent: string[] = [];
    // Opening a tab yields a token at once, so a mint would succeed.
    const browser = {
      tabs: {
        get: vi.fn(),
        update: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
        query: vi.fn(async () => []),
        create: vi.fn(async () => {
          setTimeout(() => capture("minted", 100), 0);
          return { id: 100 };
        }),
      },
    };
    const fetchJson = vi.fn(async (_url: string, init?: RequestInit) => {
      const { operationName } = JSON.parse(String(init?.body)) as { operationName: string };
      sent.push(operationName);
      return operationName === "JoinRaid"
        ? { errors: [{ message: "failed integrity check" }] }
        : { data: { claimCommunityPoints: { status: "SUCCESS" } } };
    });
    const adapter = twitchAdapter(
      { fetchJson } as unknown as PageFetcher,
      (request) =>
        ensureTwitchIntegrityWithBrowser(
          registry,
          browser,
          TWITCH_PAGE_CONTEXT_URL,
          1_000,
          undefined,
          request,
        ),
      {
        currentIntegrity: () =>
          hasValidTwitchIntegrity(registry) ? registry.twitchIntegrity : undefined,
      },
    );
    return { adapter, browser, sent };
  }

  function capture(integrity: string, sourceTabId: number): void {
    setTwitchIntegrity(
      registry,
      { integrity, expiresAt: Date.now() + 48 * 60 * 60_000 },
      { isNew: true, sourceTabId },
    );
  }

  it.each([
    ["an hour", 24, 60 * 60_000],
    ["a minute", 180, 60_000],
  ])(
    "opens no page and leaves the token alone when raids %s apart are rejected",
    async (_name, raids, apart) => {
      const { adapter, browser, sent } = setup();
      capture("held", 1);
      for (let raid = 0; raid < raids; raid += 1) {
        await expect(adapter.joinRaid(`raid-${raid}`)).rejects.toThrow(/integrity/);
        vi.setSystemTime(Date.now() + apart);
      }
      expect(sent).toHaveLength(raids);
      expect(browser.tabs.create).not.toHaveBeenCalled();
      expect(twitchMintHeld(registry)).toBe(false);
      expect(registry.twitchIntegrity?.integrity).toBe("held");

      // The next claim goes on with the same token and mints nothing.
      await expect(
        adapter.claimChannelPoints(
          { platform: "twitch", username: "creator", url: "https://www.twitch.tv/creator" },
          { claimId: "claim", channelId: "1" },
        ),
      ).resolves.toBe(true);
      expect(browser.tabs.create).not.toHaveBeenCalled();
    },
  );

  it("sends nothing and opens no page without a token", async () => {
    const { adapter, browser, sent } = setup();
    for (let raid = 0; raid < 24; raid += 1)
      await expect(adapter.joinRaid(`raid-${raid}`)).rejects.toThrow(
        "no Twitch integrity token is held",
      );
    expect(sent).toEqual([]);
    expect(browser.tabs.create).not.toHaveBeenCalled();
    expect(twitchMintHeld(registry)).toBe(false);
  });
});
