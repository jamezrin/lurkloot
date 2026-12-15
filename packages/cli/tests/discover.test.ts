import { describe, expect, it, vi } from "vitest";
import type { DropCampaign } from "@lurkloot/shared/models";
import type { Logger } from "../src/logger";
import { discoverAccounts } from "../src/runtime/discover";
import { DEFAULT_CLI_SETTINGS } from "../src/settings";
import { parseSettingsDocument } from "../src/settingsDocument";
import type { TransportHandle } from "../src/transport";
import { idleTransport, testAccount } from "./helpers/fakeFarming";
import { settingsDocument } from "./helpers/settings";

const campaign = (platform: "twitch" | "kick", name: string): DropCampaign => ({
  id: name,
  platform,
  name,
  status: "active",
  rewards: [],
});

function recorder() {
  const lines: Array<[string | undefined, string]> = [];
  const write = (message: string, scope?: string) => lines.push([scope, message]);
  const logger: Logger = {
    level: "debug",
    log: (_level, message, scope) => write(message, scope),
    debug: write,
    info: write,
    warn: write,
    error: write,
  };
  return { logger, lines };
}

function transportFor(id: string): TransportHandle {
  const base = idleTransport();
  return {
    ...base,
    createAdapter: (platform, emit, settings) => {
      const built = base.createAdapter(platform, emit, settings);
      return {
        ...built,
        adapter: {
          ...built.adapter,
          refreshCampaigns: async () => {
            emit?.({ category: "diagnostic", level: "info", platform, message: `seen by ${id}` });
            return [campaign(platform, `Campaign of ${id}`)];
          },
        },
      };
    },
  };
}

const ACCOUNTS = ["twitch", "twitch-2", "kick"].map((id) => testAccount(id));

describe("discover", () => {
  it("runs one pass per account, logged under its id", async () => {
    const { logger, lines } = recorder();
    const transports = new Map(ACCOUNTS.map(({ id }) => [id, transportFor(id)]));
    const complete = await discoverAccounts({
      accounts: ACCOUNTS,
      settings: settingsDocument(DEFAULT_CLI_SETTINGS),
      logger,
      createTransport: async ({ id }) => transports.get(id)!,
    });
    expect(complete).toBe(true);
    for (const { id } of ACCOUNTS) {
      const own = lines.filter(([scope]) => scope === id).map(([, message]) => message);
      expect(own).toContain("discovered 1 campaign(s)");
      expect(own).toContain(`seen by ${id}`);
      expect(own.join("\n")).toContain(`Campaign of ${id}`);
      expect(transports.get(id)!.dispose).toHaveBeenCalledOnce();
    }
    expect(new Set(lines.map(([scope]) => scope))).toEqual(new Set(["twitch", "twitch-2", "kick"]));
  });

  it("looks with each account's own settings, and skips one that is off", async () => {
    const { logger, lines } = recorder();
    const built: Array<[string, string]> = [];
    const createTransport = vi.fn(async ({ id }: { id: string }) => {
      const transport = transportFor(id);
      const { createAdapter } = transport;
      transport.createAdapter = (platform, emit, settings) => {
        built.push([id, settings.priorityMode]);
        return createAdapter(platform, emit, settings);
      };
      return transport;
    });
    await discoverAccounts({
      accounts: ACCOUNTS,
      settings: parseSettingsDocument({
        accounts: {
          twitch: { enabled: false },
          "twitch-2": { priorityMode: "lowest_availability" },
        },
      }).document,
      logger,
      createTransport,
    });
    expect(createTransport.mock.calls.map(([{ id }]) => id)).toEqual(["twitch-2", "kick"]);
    expect(lines.filter(([scope]) => scope === "twitch")).toEqual([
      ["twitch", "disabled in config — skipping"],
    ]);
    expect(built).toEqual([
      ["twitch-2", "lowest_availability"],
      ["kick", DEFAULT_CLI_SETTINGS.priorityMode],
    ]);
  });

  it.each(["disabled", "removed"])("fails a named pass when the account is %s", async (why) => {
    const { logger, lines } = recorder();
    const createTransport = vi.fn(async () => transportFor("twitch-2"));
    expect(
      await discoverAccounts({
        accounts: why === "removed" ? ACCOUNTS.filter(({ id }) => id !== "twitch-2") : ACCOUNTS,
        accountId: "twitch-2",
        settings: parseSettingsDocument({ accounts: { "twitch-2": { enabled: false } } }).document,
        logger,
        createTransport,
      }),
    ).toBe(false);
    expect(createTransport).not.toHaveBeenCalled();
    expect(lines).toEqual([
      ["twitch-2", expect.stringContaining(why === "removed" ? "no account" : "disabled")],
    ]);
  });

  it("looks once for a user with two accounts", async () => {
    const { logger, lines } = recorder();
    const createTransport = vi.fn(async ({ id }: { id: string }) => transportFor(id));
    const complete = await discoverAccounts({
      accounts: ACCOUNTS.map((each) => ({ ...each, userId: "42" })),
      settings: settingsDocument(DEFAULT_CLI_SETTINGS),
      logger,
      createTransport,
    });
    expect(complete).toBe(true);
    expect(createTransport.mock.calls.map(([{ id }]) => id)).toEqual(["twitch", "kick"]);
    expect(lines.filter(([scope]) => scope === "twitch-2")).toEqual([
      ["twitch-2", expect.stringContaining("it is the same user as twitch")],
    ]);
  });

  it("covers the named account only, and says when it repeats another", async () => {
    const { logger, lines } = recorder();
    const createTransport = vi.fn(async ({ id }: { id: string }) => transportFor(id));
    const discover = (accounts: typeof ACCOUNTS) =>
      discoverAccounts({
        accounts,
        accountId: "twitch-2",
        settings: settingsDocument(DEFAULT_CLI_SETTINGS),
        logger,
        createTransport,
      });
    expect(await discover(ACCOUNTS)).toBe(true);
    expect(createTransport.mock.calls.map(([{ id }]) => id)).toEqual(["twitch-2"]);
    lines.length = 0;
    expect(await discover(ACCOUNTS.map((each) => ({ ...each, userId: "42" })))).toBe(false);
    expect(createTransport).toHaveBeenCalledOnce();
    expect(lines).toEqual([["twitch-2", expect.stringContaining("the same user as twitch")]]);
  });

  it("goes on with the other accounts when one has no transport, and says so", async () => {
    const { logger, lines } = recorder();
    const complete = await discoverAccounts({
      accounts: ACCOUNTS,
      settings: settingsDocument(DEFAULT_CLI_SETTINGS),
      logger,
      createTransport: async ({ id }) => {
        if (id === "twitch") throw new Error("no transport");
        return transportFor(id);
      },
    });
    expect(complete).toBe(false);
    expect(lines).toContainEqual(["twitch", "no transport"]);
    expect(lines).toContainEqual(["twitch-2", "discovered 1 campaign(s)"]);
    expect(lines).toContainEqual(["kick", "discovered 1 campaign(s)"]);
  });
});
