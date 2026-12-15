import { describe, expect, it, vi } from "vitest";
import type { DropCampaign } from "@lurkloot/shared/models";
import type { Logger } from "../src/logger";
import { discoverAccounts } from "../src/runtime/discover";
import { DEFAULT_CLI_SETTINGS } from "../src/settings";
import type { TransportHandle } from "../src/transport";
import { idleTransport, testAccount } from "./helpers/fakeFarming";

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
      settings: DEFAULT_CLI_SETTINGS,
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

  it("skips the accounts of a platform that is off, and opens no transport for them", async () => {
    const { logger, lines } = recorder();
    const createTransport = vi.fn(async ({ id }: { id: string }) => transportFor(id));
    const { platform } = DEFAULT_CLI_SETTINGS;
    await discoverAccounts({
      accounts: ACCOUNTS,
      settings: {
        ...DEFAULT_CLI_SETTINGS,
        platform: { ...platform, twitch: { ...platform.twitch, enabled: false } },
      },
      logger,
      createTransport,
    });
    expect(createTransport.mock.calls.map(([{ id }]) => id)).toEqual(["kick"]);
    for (const id of ["twitch", "twitch-2"])
      expect(lines).toContainEqual([id, "disabled in config — skipping"]);
  });

  it("goes on with the other accounts when one has no transport, and says so", async () => {
    const { logger, lines } = recorder();
    const complete = await discoverAccounts({
      accounts: ACCOUNTS,
      settings: DEFAULT_CLI_SETTINGS,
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
