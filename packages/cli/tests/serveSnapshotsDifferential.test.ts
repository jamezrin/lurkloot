import { request as httpRequest } from "node:http";
import { DEFAULT_STATE } from "@lurkloot/core/defaults";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import type { DropCampaign, EngineSettings, Platform } from "@lurkloot/shared/models";
import { overlaySettingsPatch } from "@lurkloot/shared/settings";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpPopupAdapter } from "../../app-ui/src/adapter";
import { createControlPlaneClient } from "../../app-ui/src/api";
import type { AppPreferences } from "../../app-ui/src/preferences";
import type { ViewedAccounts } from "../../app-ui/src/viewedAccount";
import { createLogger } from "../src/logger";
import { type ControlPlane, SNAPSHOT_TAG_HEADER } from "../src/runtime/controlPlane";
import { startAccountControlPlane } from "../src/runtime/serve";
import { DEFAULT_CLI_SETTINGS, toEngineSettings } from "../src/settings";
import { fakeSupervisor, noCredentials } from "./helpers/fakeFarming";

// The app shows a snapshot it holds already whenever serve says it did not change.
// Here two open tabs live through random changes, account switches, restarts,
// sign-ins and lost or late answers, over the real control plane and the app's own
// adapter. After every step each tab must show what a tab opened that moment, which
// holds nothing, is given in full.

const quiet = { ...createLogger("error"), log: () => {}, error: () => {} };
// More of them for a long run by hand: DIFFERENTIAL_STEPS=5000.
const STEPS = Number(process.env.DIFFERENTIAL_STEPS ?? 40);
const ACCOUNTS = ["twitch", "twitch-2", "kick"] as const;
type Id = (typeof ACCOUNTS)[number];
const platformOf = (id: Id) => id.split("-")[0] as Platform;

let plane: ControlPlane | undefined;
afterEach(async () => {
  await plane?.close();
  plane = undefined;
});

/** The same numbers for the same seed (mulberry32). */
function randomFrom(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  return { next, pick: <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]! };
}

/** What serve farms. It outlives a restart, as the files on disk do. */
function createWorld() {
  let settings = toEngineSettings(DEFAULT_CLI_SETTINGS) as EngineSettings;
  let made = 0;
  const campaign = (platform: Platform): DropCampaign =>
    ({
      id: `campaign-${(made += 1)}`,
      platform,
      name: `Campaign ${made}`,
      gameName: "Game",
      status: "active",
      rewards: [{ id: `reward-${made}`, name: "Reward", requiredMinutes: 600, watchedMinutes: 0 }],
    }) as unknown as DropCampaign;
  const campaigns = Object.fromEntries(
    ACCOUNTS.map((id) => [id, [campaign(platformOf(id)), campaign(platformOf(id))]]),
  ) as Record<Id, DropCampaign[]>;
  const engine = (id: Id) => ({
    id,
    handleMessage: async (message: RuntimeMessage) => {
      if (message.type === "saveSettings")
        settings = overlaySettingsPatch(settings, message.settingsPatch);
      if (message.type === "removeCompletedCampaigns")
        campaigns[id] = campaigns[id].filter(({ id: own }) => !message.campaignIds.includes(own));
      const platform = platformOf(id);
      return structuredClone({
        settings,
        state: {
          ...DEFAULT_STATE,
          campaigns: { twitch: [], kick: [], [platform]: campaigns[id] },
          authHealth: { ...DEFAULT_STATE.authHealth, [platform]: { status: "healthy" as const } },
        },
      });
    },
  });
  const supervisor = fakeSupervisor(vi.fn(), ACCOUNTS.map(engine));
  let token = "serve-token-0123456789-1";
  let port = 0;
  return {
    token: () => token,
    port: () => port,
    campaigns,
    watch: (id: Id) => {
      const [reward] = campaigns[id][0]?.rewards ?? [];
      if (reward) reward.watchedMinutes += 1;
    },
    add: (id: Id) => void campaigns[id].push(campaign(platformOf(id))),
    /** An account's engine stops, until the returned function is called. */
    stopEngine(id: Id) {
      const entry = supervisor.accounts().find(({ account }) => account.id === id)!;
      const { engine: running } = entry;
      entry.engine = undefined;
      return () => void (entry.engine = running);
    },
    async restart(next = token) {
      await plane?.close();
      token = next;
      plane = (await startAccountControlPlane(supervisor, {
        binding: { host: "127.0.0.1", port: 0, token },
        logger: quiet,
        settingsWritable: true,
        loadSettings: async () => settings,
        describeCredentials: noCredentials,
      })) as ControlPlane;
      port = plane.port;
    },
  };
}
type World = ReturnType<typeof createWorld>;

/** One request on a connection of its own. Node's fetch keeps connections, and on a
 * slow machine it can pick one that serve has just closed for being idle. */
function send(port: number, path: string, init: RequestInit | undefined, headers: Headers) {
  return new Promise<{ status: number; headers: Headers; body: Uint8Array<ArrayBuffer> | null }>(
    (resolve, reject) => {
      const request = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path,
          method: init?.method,
          headers: Object.fromEntries(headers),
          agent: false,
          ...(init?.signal ? { signal: init.signal } : {}),
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("error", reject);
          response.on("end", () => {
            const status = response.statusCode!;
            resolve({
              status,
              headers: new Headers(response.headers as Record<string, string>),
              body: status === 204 ? null : Uint8Array.from(Buffer.concat(chunks)),
            });
          });
        },
      );
      request.on("error", reject);
      request.end(init?.body as string | undefined);
    },
  );
}

/** One open tab. `bad` decides what the network does to each request. */
function openTab(
  world: World,
  options: { tags: boolean; bad?: () => "late" | "unsent" | "unanswered" | "cut" | undefined },
) {
  const late: Array<() => void> = [];
  const statuses: number[] = [];
  let token: string | undefined = world.token();
  let chosen: Id = "twitch";
  const client = createControlPlaneClient({
    tokenStore: {
      get: () => token,
      set: (next) => void (token = next),
      clear: () => void (token = undefined),
    },
    promptToken: async () => ({ token: world.token() }),
    fetchImpl: async (input, init) => {
      const fate = options.bad?.();
      if (fate === "unsent") throw new TypeError("Failed to fetch");
      const headers = new Headers(init?.headers);
      // What an app or a serve from before the tags does.
      if (!options.tags) headers.delete(SNAPSHOT_TAG_HEADER);
      const {
        status,
        headers: given,
        body,
      } = await send(world.port(), String(input), init, headers);
      if (status < 300) statuses.push(status);
      if (fate === "late") await new Promise<void>((resolve) => late.push(resolve));
      init?.signal?.throwIfAborted();
      if (fate === "unanswered") throw new TypeError("Failed to fetch");
      if (fate === "cut" && body)
        return new Response(body.subarray(0, body.length / 2), { status });
      if (!options.tags) return new Response(body, { status });
      return new Response(body, { status, headers: given });
    },
  });
  const accounts = ACCOUNTS.map((id) => ({ id, platform: platformOf(id) })) as never;
  const adapter = createHttpPopupAdapter({
    client,
    accounts: { knownAccounts: async () => accounts, latest: () => accounts },
    viewed: {
      current: (all: Array<{ id: Id; platform: Platform }>) => ({
        twitch: all.find(({ id }) => id === chosen),
        kick: all.find(({ id }) => id === "kick"),
      }),
    } as unknown as ViewedAccounts,
    version: "test",
    preferences: { language: () => "browser" } as unknown as AppPreferences,
    getMessage: () => "",
    uiLanguage: "en",
    openLink: () => {},
  });
  return {
    late,
    statuses,
    chosen: () => chosen,
    choose: (id: Id) => void (chosen = id),
    signOut: () => void (token = undefined),
    send: (message: RuntimeMessage) => adapter.send<RuntimeSnapshot>(message),
    shown: () => adapter.knownSnapshot!(),
  };
}
type Tab = ReturnType<typeof openTab>;

const poll: RuntimeMessage = { type: "getSnapshot" };

async function live(seed: number, tags: boolean) {
  const random = randomFrom(seed);
  // How often these are drawn depends on timing, so they are kept out of `random`,
  // which plans the steps.
  const network = randomFrom(seed + 1_000);
  const world = createWorld();
  await world.restart();
  let badness = 0;
  const bad = () => {
    if (network.next() >= badness) return undefined;
    return network.pick(["late", "late", "late", "unsent", "unanswered", "cut"] as const);
  };
  const tabs = [openTab(world, { tags, bad }), openTab(world, { tags, bad })];

  const change = (tab: Tab): RuntimeMessage => {
    const platform = random.pick(["twitch", "kick"] as const);
    const id = platform === "kick" ? "kick" : tab.chosen();
    return random.pick<RuntimeMessage>([
      { type: "saveSettings", settingsPatch: { notifyNoDropsLeft: random.next() < 0.5 } },
      {
        type: "saveSettings",
        settingsPatch: { platform: { [platform]: { enabled: random.next() < 0.5 } } },
      } as RuntimeMessage,
      {
        type: "removeCompletedCampaigns",
        platform,
        campaignIds: world.campaigns[id].slice(1, 2).map((campaign) => campaign.id),
      },
    ]);
  };
  const farm = () => (random.next() < 0.7 ? world.watch : world.add)(random.pick(ACCOUNTS));
  type Step = (tab: Tab, other: Tab, start: (message: RuntimeMessage, by?: Tab) => void) => unknown;
  const steps: Record<string, Step> = {
    "nothing happens": (_, __, start) => start(poll),
    "farming goes on": (_, __, start) => (farm(), start(poll)),
    "a change": (tab, _, start) => start(change(tab)),
    "a change in the other tab, amid a poll": (tab, other, start) => {
      start(poll);
      start(change(other), other);
      farm();
      start(poll);
    },
    "a change amid polls": (tab, _, start) => {
      start(poll);
      start(change(tab));
      farm();
      start(poll);
    },
    "another account amid a poll": (tab, _, start) => {
      start(poll);
      tab.choose(tab.chosen() === "twitch" ? "twitch-2" : "twitch");
      farm();
      start(poll);
    },
    "there and back again": (tab, _, start) => {
      const before = tab.chosen();
      start(poll);
      tab.choose(before === "twitch" ? "twitch-2" : "twitch");
      start(poll);
      farm();
      tab.choose(before);
      start(poll);
    },
    "a restart": async (_, __, start) => {
      if (random.next() < 0.5) farm();
      await world.restart();
      start(poll);
    },
    "a restart with another token": async (_, __, start) => {
      await world.restart(`serve-token-0123456789-${random.next()}`);
      start(poll);
      start(poll);
    },
    "a sign-out and sign-in": (tab, _, start) => (tab.signOut(), farm(), start(poll)),
  };

  const took: Record<string, number> = {};
  for (let step = 0; step < STEPS; step += 1) {
    const name = random.pick(Object.keys(steps));
    took[name] = (took[name] ?? 0) + 1;
    const tab = random.pick(tabs);
    const other = tabs.find((candidate) => candidate !== tab)!;
    const running: Array<Promise<unknown>> = [];
    badness = random.pick([0, 0.3, 0.6]);
    // Now and then an account has no engine for a while.
    const startEngine = random.next() < 0.1 ? world.stopEngine(random.pick(ACCOUNTS)) : undefined;
    await steps[name]!(tab, other, (message, by = tab) => {
      running.push(by.send(message).catch(() => undefined));
    });
    // Everything late comes now, in any order.
    let open = true;
    void Promise.all(running).then(() => (open = false));
    while (open) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      const { late } = network.pick(tabs);
      late.splice(Math.floor(network.next() * late.length), 1)[0]?.();
    }
    startEngine?.();
    badness = 0;

    for (const [index, each] of tabs.entries()) {
      const polled = await each.send(poll);
      const opened = openTab(world, { tags: false });
      opened.choose(each.chosen());
      const full = await opened.send(poll);
      const where = `seed ${seed}, step ${step} (${name}), tab ${index}`;
      expect(polled, where).toEqual(full);
      expect(each.shown(), where).toEqual(full);
    }
  }
  return { took, statuses: tabs.flatMap(({ statuses }) => statuses) };
}

describe("a tab that holds snapshots shows what a new one is given", () => {
  it.each([1, 2, 3, 4, 5, 6])("after every step of a random life (%i)", async (seed) => {
    const { took, statuses } = await live(seed, true);
    // The run did meet what it is about.
    expect(Object.keys(took).length).toBeGreaterThan(8);
    expect(statuses.filter((status) => status === 204).length).toBeGreaterThan(STEPS / 2);
    expect(statuses.filter((status) => status === 200).length).toBeGreaterThan(STEPS / 2);
  });

  // An app loaded before the update, with a serve of after it, or the reverse.
  it.each([7, 8])("also where only one side knows the tags (%i)", async (seed) => {
    const { statuses } = await live(seed, false);
    expect(new Set(statuses)).toEqual(new Set([200]));
  });
});
