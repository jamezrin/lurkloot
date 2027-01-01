import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterOperationOptions } from "@lurkloot/core/adapter";
import { createTwitchInventory, TwitchDiscoveryState } from "@lurkloot/core/twitch";
import { SafeFetchError } from "@lurkloot/core/fetchError";
import type { DropCampaign, DropReward, WatchSession } from "@lurkloot/shared/models";
import { twitchAdapter } from "./helpers/adapters";
import {
  accountFetcher,
  FakeTwitchAccount,
  type FakeCampaign,
  type FakeDrop,
  type InventoryRead,
  pathsOf,
  selectionOf,
} from "./helpers/twitchAccount";

// A routine refresh asks only for the campaigns in progress and joins them with
// the claim history of the last full read. These tests pin when it may, when it
// must not, and that its campaigns are those of a full read.

const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 26, 12);
const V2 = createTwitchInventory("twitch-inventory-v2");

interface InventoryAnswer {
  data: { currentUser: { inventory: { dropCampaignsInProgress: Record<string, unknown>[] } } };
}

const watching = (campaignId?: string) => ({ status: "watching", campaignId }) as WatchSession;

const campaign = (id: string, ...minutes: number[]): FakeCampaign => ({
  id,
  drops: minutes.map((required, index) => ({
    id: `${id}-drop-${index}`,
    minutes: required,
    benefit: `${id}-benefit-${index}`,
  })),
});

// One client: its discovery state outlives the adapter each refresh builds.
function client(
  account: () => FakeTwitchAccount,
  alter?: Parameters<typeof accountFetcher>[1],
  inventory: "twitch-inventory-v1" | "twitch-inventory-v2" = "twitch-inventory-v2",
) {
  const discoveryState = new TwitchDiscoveryState();
  const log: string[] = [];
  const { fetcher, reads } = accountFetcher(account, alter);
  const ensureIntegrity = vi.fn(async () => true);
  const adapter = () =>
    twitchAdapter(
      fetcher,
      ensureIntegrity,
      {
        discoveryState,
        compatibility: {
          profile: "twitch-2026-07",
          heartbeat: "twitch-heartbeat-hls-v1",
          inventory,
        } as never,
      },
      (event) => {
        if (event.category === "diagnostic") log.push(event.message);
      },
    );
  return {
    reads,
    log,
    ensureIntegrity,
    discoveryState,
    adapter,
    refresh: (farmed?: string, options: AdapterOperationOptions = { routine: true }) =>
      adapter().refreshCampaigns(watching(farmed), options),
    // The kinds of inventory read since the last call.
    kinds: () => reads.splice(0).map(({ kind }) => kind),
  };
}

const pass = (minutes = 1) => vi.setSystemTime(Date.now() + minutes * MINUTE);

const rewardOf = (campaigns: DropCampaign[], id: string) =>
  campaigns.flatMap(({ rewards }) => rewards).find((reward) => reward.id === id);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the short inventory query", () => {
  const short = pathsOf(selectionOf(V2.progressQuery!));
  const full = pathsOf(selectionOf(V2.inlineQuery));

  it("asks Twitch for nothing the full query does not ask for", () => {
    expect(full).toEqual(expect.arrayContaining(short));
    expect(V2.progressQuery).toMatch(/^query Inventory \{/);
    const inProgress = (path: string) =>
      path.startsWith("currentUser.inventory.dropCampaignsInProgress");
    expect(short.filter(inProgress)).toEqual(full.filter(inProgress));
    expect(short.filter((path) => !inProgress(path))).toEqual([
      "currentUser",
      "currentUser.id",
      "currentUser.inventory",
    ]);
  });

  it("has every field a refresh reads of the campaigns in progress", async () => {
    const account = new FakeTwitchAccount("viewer", 100);
    account.campaigns = [
      { ...campaign("listed", 60, 120), linked: false },
      { ...campaign("leftover", 30), unlisted: true },
    ];
    account.campaigns[0].drops.push({ id: "sub", minutes: 0, subs: 1, benefit: "sub-benefit" });
    account.watch("listed", 70);
    account.watch("leftover", 10);
    // Records which fields of the answer are read, wherever they are read.
    const seen = new Set<string>();
    const record = (value: unknown, path: string): unknown =>
      typeof value !== "object" || value === null
        ? value
        : new Proxy(value, {
            get(target, key, receiver) {
              const inner = Reflect.get(target, key, receiver) as unknown;
              if (Array.isArray(target) || typeof key === "symbol") return record(inner, path);
              seen.add(path + key);
              return record(inner, `${path}${key}.`);
            },
          });
    const { refresh } = client(
      () => account,
      (_kind, answer) => record(answer, ""),
    );
    await refresh("listed");

    const prefix = "data.currentUser.inventory.dropCampaignsInProgress.";
    const read = [...seen]
      .filter((path) => path.startsWith(prefix) && !path.endsWith("toJSON"))
      .map((path) => path.slice("data.".length));
    expect(read.length).toBeGreaterThan(20);
    expect(read.filter((path) => !short.includes(path))).toEqual([
      // Read where present, but Twitch has no such field and no query names it.
      "currentUser.inventory.dropCampaignsInProgress.allowedChannels",
    ]);
  });

  it("does not exist for inventory v1", async () => {
    expect(createTwitchInventory("twitch-inventory-v1").progressQuery).toBeUndefined();
    const account = new FakeTwitchAccount("viewer", 100);
    account.campaigns = [campaign("main", 60)];
    const { refresh, kinds } = client(() => account, undefined, "twitch-inventory-v1");
    for (let minute = 0; minute < 10; minute += 1, pass()) await refresh();
    expect(kinds()).toEqual(Array(10).fill("full"));
  });
});

describe("when the claim history is read again", () => {
  let account: FakeTwitchAccount;
  let twitch: ReturnType<typeof client>;

  // An account that is a while into farming "main", with short reads going.
  beforeEach(async () => {
    account = new FakeTwitchAccount("viewer", 200);
    account.campaigns = [campaign("main", 60, 600), campaign("other", 60)];
    account.watch("main", 10);
    twitch = client(() => account);
    for (let minute = 0; minute < 10; minute += 1, pass()) {
      await twitch.refresh("main");
      account.watch("main");
    }
    expect(twitch.kinds()).toEqual([...Array(5).fill("full"), ...Array(5).fill("short")]);
  });

  // The kinds of read in the coming minutes, one refresh each.
  const next = async (minutes: number, farmed?: string) => {
    for (let minute = 0; minute < minutes; minute += 1, pass()) await twitch.refresh(farmed);
    return twitch.kinds();
  };
  const settling = (first: InventoryRead["kind"][]) => [
    ...first,
    ...Array(4).fill("full"),
    "short",
  ];

  it("reads it twice an hour while nothing happens, for a fraction of the bytes", async () => {
    account = new FakeTwitchAccount("viewer", 1000);
    account.campaigns = [campaign("main", 6000), campaign("second", 6000), campaign("third", 60)];
    account.watch("main");
    account.watch("second");
    twitch = client(() => account);
    for (let minute = 0; minute < 60; minute += 1, pass()) {
      await twitch.refresh("main");
      account.watch("main");
    }
    const full = twitch.reads.filter(({ kind }) => kind === "full");
    const bytes = twitch.reads.reduce((sum, read) => sum + read.bytes, 0);
    expect(twitch.reads).toHaveLength(60);
    // Five while the first one settles, then one that is due after 30 minutes.
    expect(full).toHaveLength(6);
    expect(bytes).toBeLessThan(0.12 * 60 * full[0].bytes);
  });

  it("after our own claim, before its answer and for five minutes", async () => {
    account.watch("main", 60);
    const [main] = await twitch.refresh("main");
    twitch.kinds();
    await twitch.adapter().claimReward(main, rewardOf([main], "main-drop-0")!);
    expect(await next(6, "main")).toEqual(settling(["full"]));
  });

  it("also when the answer to our claim is lost", async () => {
    account.watch("main", 60);
    const [main] = await twitch.refresh("main");
    const answer = account.answer.bind(account);
    account.answer = (operation, ...rest) => {
      const result = answer(operation, ...rest);
      if (operation === "DropsPage_ClaimDropRewards") throw new TypeError("fetch failed");
      return result;
    };
    const claim = twitch.adapter().claimReward(main, rewardOf([main], "main-drop-0")!);
    await expect(claim).rejects.toThrow("fetch failed");
    twitch.kinds();
    expect(rewardOf(await twitch.refresh("main"), "main-drop-0")?.status).toBe("claimed");
    expect(twitch.kinds()).toEqual(["full"]);
  });

  it("in the same refresh when a drop is claimed elsewhere", async () => {
    account.watch("main", 60);
    await twitch.refresh("main");
    twitch.kinds();
    account.claim(account.campaigns[0], account.campaigns[0].drops[0]);
    expect(await next(6, "main")).toEqual(settling(["short", "full"]));
  });

  it("in the same refresh when a campaign joins the list or leaves it", async () => {
    account.watch("other");
    // Joining it is no claim, so one full read is enough.
    expect(await next(3, "main")).toEqual(["short", "full", "short", "short"]);
    account.watch("other", 60);
    account.claim(account.campaigns[1], account.campaigns[1].drops[0]);
    const campaigns = await twitch.refresh("main");
    expect(campaigns.find(({ id }) => id === "other")?.status).toBe("completed");
    pass();
    expect(await next(5, "main")).toEqual(settling(["short", "full"]));
  });

  it("keeps reading until a claim that is late in the history shows there", async () => {
    account.historyLagMs = 4 * MINUTE;
    account.watch("other", 60);
    await next(1, "main");
    account.claim(account.campaigns[1], account.campaigns[1].drops[0]);
    for (let minute = 0; minute < 4; minute += 1, pass()) await twitch.refresh("main");
    const campaigns = await twitch.refresh("main");
    expect(campaigns.find(({ id }) => id === "other")?.status).toBe("completed");
  });

  it("in the same refresh when a campaign in progress is changed", async () => {
    await twitch.refresh("main");
    twitch.kinds();
    account.campaigns[0].endsAt = Date.now() + 40 * MINUTE;
    expect(await next(6, "main")).toEqual(settling(["short", "full"]));
  });

  // The first short answer after a full one is what later ones are compared with,
  // so a change before it has to be found against the full answer.
  it.each<[string, (drop: FakeDrop) => void, Partial<DropReward>]>([
    ["asks for more minutes", (drop) => (drop.minutes = 120), { requiredMinutes: 120 }],
    ["asks for a subscription", (drop) => (drop.subs = 2), { requiredSubs: 2 }],
    ["gives something else", (drop) => (drop.benefit = "new"), { benefitIds: ["new"] }],
    ["waits for another drop", (drop) => (drop.needs = "x"), { preconditionRewardIds: ["x"] }],
  ])("in the same refresh when a drop %s right after a full read", async (_, change, reward) => {
    twitch = client(() => account);
    expect(await next(5, "main")).toEqual(Array(5).fill("full"));
    change(account.campaigns[0].drops[0]);
    account.watch("main");
    expect(rewardOf(await twitch.refresh("main"), "main-drop-0")).toMatchObject(reward);
    expect(twitch.kinds()).toEqual(["short", "full"]);
    expect(twitch.log.filter((line) => line.includes("short inventory"))).toEqual([]);
  });

  it("not because the stored query leaves out a part of a drop", async () => {
    const inventoryOf = account.inventory.bind(account);
    account.inventory = (query) => {
      const answer = inventoryOf(query) as InventoryAnswer;
      for (const listed of answer.data.currentUser.inventory.dropCampaignsInProgress)
        for (const drop of query ? [] : (listed.timeBasedDrops as Record<string, unknown>[])) {
          delete drop.requiredSubs;
          delete drop.preconditionDrops;
          drop.benefitEdges = [{ benefit: { name: "Reward" } }];
        }
      return answer;
    };
    twitch = client(() => account);
    expect(await next(7, "main")).toEqual([...Array(5).fill("full"), "short", "short"]);
  });

  it("not because a short answer has an empty benefit entry", async () => {
    twitch = client(
      () => account,
      (kind, answer) => {
        for (const listed of (answer as InventoryAnswer).data.currentUser.inventory
          .dropCampaignsInProgress)
          for (const drop of kind === "short"
            ? (listed.timeBasedDrops as Record<string, unknown>[])
            : [])
            drop.benefitEdges = [null];
        return answer;
      },
    );
    expect(await next(7, "main")).toEqual([...Array(5).fill("full"), "short", "short"]);
  });

  it("when another account answers", async () => {
    const second = new FakeTwitchAccount("someone-else", 200);
    second.campaigns = account.campaigns;
    second.watch("main", 5);
    account = second;
    const campaigns = await twitch.refresh("main");
    expect(rewardOf(campaigns, "main-drop-0")).toMatchObject({
      watchedMinutes: 5,
      claimKey: "someone-else#main#main-drop-0",
    });
    expect(twitch.kinds()).toEqual(["short", "full"]);
    pass();
    expect(await next(5, "main")).toEqual([...Array(4).fill("full"), "short"]);
  });

  it("when the refresh is not a routine one", async () => {
    await twitch.refresh("main", {});
    expect(twitch.kinds()).toEqual(["full"]);
  });

  it("while the farmed campaign is not in progress", async () => {
    expect(await next(3, "other")).toEqual(["full", "full", "full"]);
  });

  it("after a gap, in which a campaign can come and go unseen", async () => {
    pass(4);
    expect(await next(6, "main")).toEqual(settling(["full"]));
  });

  it("while a drop waits for one whose claim Twitch does not report", async () => {
    account.campaigns[0].drops.push(
      { id: "sub", minutes: 0, subs: 1, benefit: "sub" },
      { id: "after-sub", minutes: 900, benefit: "after-sub", needs: "sub" },
    );
    account.silent.add("sub");
    expect(await next(9, "main")).toEqual(["short", ...Array(9).fill("full")]);
  });

  it("always, when the account has hardly any claims", async () => {
    account = new FakeTwitchAccount("viewer", 20);
    account.campaigns = [campaign("main", 600)];
    account.watch("main");
    twitch = client(() => account);
    expect(await next(12, "main")).toEqual(Array(12).fill("full"));
  });
});

describe("a short read that goes wrong", () => {
  let account: FakeTwitchAccount;
  let fault: ((answer: unknown) => unknown) | undefined;
  let everywhere = false;
  let twitch: ReturnType<typeof client>;

  beforeEach(async () => {
    account = new FakeTwitchAccount("viewer", 200);
    account.campaigns = [campaign("main", 600), campaign("second", 600)];
    account.watch("main", 10);
    account.watch("second", 20);
    fault = undefined;
    everywhere = false;
    twitch = client(
      () => account,
      (kind, answer) => (fault && (everywhere || kind === "short") ? fault(answer) : answer),
    );
    for (let minute = 0; minute < 6; minute += 1, pass()) await twitch.refresh("main");
    expect(twitch.kinds().at(-1)).toBe("short");
  });

  const paused = () => twitch.log.filter((line) => line.includes("short inventory read"));
  const inProgress = (answer: unknown) =>
    (
      answer as {
        data: {
          currentUser: { inventory: { dropCampaignsInProgress: Record<string, unknown>[] } };
        };
      }
    ).data.currentUser.inventory.dropCampaignsInProgress;

  it.each<[string, (answer: unknown) => unknown]>([
    ["is refused", () => ({ errors: [{ message: 'Cannot query field "self"' }] })],
    ["is answered with HTTP 400", () => ({ __twitchGqlError: "x", __twitchGqlStatus: 400 })],
    [
      "is answered with broken JSON",
      () => ({
        __twitchGqlError: "x",
        __twitchGqlStatus: 200,
        __twitchGqlFailureKind: "platform",
      }),
    ],
    ["has no user", () => ({ data: {} })],
    [
      "does not name its user",
      (answer) => {
        delete (answer as { data: { currentUser: { id?: string } } }).data.currentUser.id;
        return answer;
      },
    ],
    [
      "is a few minutes behind",
      (answer) =>
        JSON.parse(
          JSON.stringify(answer, (key, value: unknown) =>
            key === "currentMinutesWatched" ? Number(value) - 3 : value,
          ),
        ),
    ],
    ["has no campaign list", () => ({ data: { currentUser: { id: "viewer", inventory: {} } } })],
    [
      "misses a campaign",
      (answer) => {
        inProgress(answer).pop();
        return answer;
      },
    ],
    [
      "loses the minutes",
      (answer) => {
        for (const { timeBasedDrops } of inProgress(answer))
          for (const drop of timeBasedDrops as { self: object }[])
            drop.self = { ...drop.self, currentMinutesWatched: 0 };
        return answer;
      },
    ],
    [
      "does not say what is claimed",
      (answer) => {
        for (const { timeBasedDrops } of inProgress(answer))
          for (const drop of timeBasedDrops as { self: unknown }[]) drop.self = null;
        return answer;
      },
    ],
  ])("is made up for in the same refresh when it %s", async (_name, broken) => {
    const reference = client(() => account);
    fault = broken;
    const everyMinute = async (minutes: number) => {
      for (let minute = 0; minute < minutes; minute += 1, pass()) {
        account.watch("main");
        expect(await twitch.refresh("main")).toEqual(await reference.refresh("main", {}));
      }
      return twitch.kinds().filter((kind) => kind === "short").length;
    };
    expect(await everyMinute(3)).toBe(2);
    expect(paused()).toHaveLength(1);
    expect(await everyMinute(27)).toBe(0);
    expect(await everyMinute(4)).toBe(1);
    // Said once, however long it lasts.
    expect(paused()).toHaveLength(1);
    // And it recovers by itself, once the pause of an hour is over.
    fault = undefined;
    pass(60);
    expect(await everyMinute(10)).toBe(5);
  });

  it("pauses longer every time, up to a day, until one works", () => {
    const history = twitch.discoveryState.claimHistory;
    const full = account.inventory() as never;
    const pauses: number[] = [];
    const reported: (number | undefined)[] = [];
    let now = Date.now();
    for (let failure = 0; failure < 10; failure += 1) {
      reported.push(history.noteFailure(now));
      const failedAt = now;
      // A full read every minute, as the refreshes of a pause make.
      do {
        now += MINUTE;
        history.remember(full, undefined, now);
      } while (!history.allowsShortRead("main", now));
      pauses.push((now - failedAt) / MINUTE);
    }
    expect(pauses).toEqual([1, 30, 60, 120, 240, 480, 960, 1440, 1440, 1440]);
    expect(reported.filter(Boolean)).toEqual([30 * MINUTE]);
    const short = account.inventory(V2.progressQuery) as never;
    expect(history.join(short, now)).toBeDefined();
    expect(history.noteFailure(now)).toBeUndefined();
    history.remember(full, undefined, now);
    expect(history.allowsShortRead("main", now)).toBe(true);
  });

  it("fails the refresh like a lost full read, with one request, and the next is full", async () => {
    fault = () => {
      throw new TypeError("fetch failed");
    };
    await expect(twitch.refresh("main")).rejects.toThrow("fetch failed");
    expect(twitch.kinds()).toEqual(["short"]);
    fault = undefined;
    pass();
    await twitch.refresh("main");
    pass();
    await twitch.refresh("main");
    expect(twitch.kinds()).toEqual(["full", "short"]);
    expect(paused()).toHaveLength(0);
  });

  it.each([
    [
      "HTTP 401",
      { __twitchGqlError: "x", __twitchGqlStatus: 401, __twitchGqlFailureKind: "credentials" },
    ],
    ["a rejected token", { error: "Unauthorized", message: "The OAuth token is invalid" }],
    ["a failed integrity check", { errors: [{ message: "failed integrity check" }] }],
    ["too many requests", { __twitchGqlError: "x", __twitchGqlStatus: 429 }],
    ["no signed-in user", { data: { currentUser: null } }],
  ])("treats %s exactly as in a full read", async (name, rejection) => {
    account.answer = (
      (answer) => (operation: string, variables: never, query?: string) =>
        operation === "ViewerDropsDashboard"
          ? { data: { currentUser: null } }
          : answer(operation, variables, query)
    )(account.answer.bind(account));
    fault = () => rejection;
    everywhere = true;
    const reference = client(
      () => account,
      () => rejection,
    );
    const failure = async (refresh: Promise<unknown>) => {
      const error = await refresh.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      return {
        text: String(error),
        kind: error instanceof SafeFetchError ? error.failure : (error as Error)?.constructor.name,
      };
    };
    const integrityRequests = ({ ensureIntegrity }: typeof twitch) =>
      JSON.stringify(ensureIntegrity.mock.calls);
    twitch.ensureIntegrity.mockClear();
    const expected = await failure(reference.refresh("main", {}));
    expect(expected.text).not.toBe("undefined");
    expect(await failure(twitch.refresh("main"))).toEqual(expected);
    // As many requests as with full reads. Without a user, both also ask for the
    // reward campaigns, which only a full query can.
    const signedOut = name === "no signed-in user";
    expect(twitch.kinds()).toEqual(
      reference.kinds().map((_, index) => (signedOut && index > 0 ? "full" : "short")),
    );
    expect(integrityRequests(twitch)).toBe(integrityRequests(reference));
  });

  it("leaves everything as it was when the refresh is aborted", async () => {
    const abort = new AbortController();
    fault = () => {
      abort.abort(new Error("stopped"));
      throw new TypeError("aborted");
    };
    const refresh = twitch.refresh("main", { routine: true, signal: abort.signal });
    await expect(refresh).rejects.toThrow("stopped");
    expect(twitch.kinds()).toEqual(["short"]);
    fault = undefined;
    await twitch.refresh("main");
    expect(twitch.kinds()).toEqual(["short"]);
  });
});

describe("campaigns joined from a short read", () => {
  it("keep the shape a full read gives them", async () => {
    const account = new FakeTwitchAccount("viewer", 200);
    // Ended on the dashboard, but not claimed yet: only the inventory lists it, and
    // the stored query gives it no end date.
    account.campaigns = [{ ...campaign("ended", 30), unlisted: true }, campaign("main", 600)];
    account.watch("ended", 30);
    account.watch("main", 10);
    const inventoryOf = account.inventory.bind(account);
    account.inventory = (query) => {
      const answer = inventoryOf(query) as InventoryAnswer;
      if (query)
        Object.assign(answer.data.currentUser.inventory.dropCampaignsInProgress[0], {
          endAt: new Date(START - MINUTE).toISOString(),
        });
      return answer;
    };
    const twitch = client(() => account);
    const reference = client(() => account);
    for (let minute = 0; minute < 12; minute += 1, pass()) {
      const campaigns = await twitch.refresh("main");
      expect(campaigns).toEqual(await reference.refresh("main", {}));
      const ended = campaigns.find(({ id }) => id === "ended");
      expect(ended).toMatchObject({ status: "active", rewards: [{ status: "claimable" }] });
      expect(ended?.gameImageUrl).not.toContain("{width}");
    }
    expect(twitch.kinds()).toContain("short");
  });

  it("take over whether the account is linked, also where the full read did not say", async () => {
    const account = new FakeTwitchAccount("viewer", 200);
    account.campaigns = [{ ...campaign("main", 600), unlisted: true, linked: false }];
    account.watch("main", 10);
    let says = false;
    const twitch = client(
      () => account,
      (_kind, answer) => {
        const { inventory } = (answer as InventoryAnswer).data.currentUser;
        if (!says) for (const listed of inventory.dropCampaignsInProgress) listed.self = null;
        return answer;
      },
    );
    const linked = async () => (await twitch.refresh("main"))[0].accountLinked;
    for (let minute = 0; minute < 6; minute += 1, pass()) expect(await linked()).toBe(true);
    expect(twitch.kinds().at(-1)).toBe("short");
    says = true;
    expect(await linked()).toBe(false);
    pass();
    says = false;
    expect(await linked()).toBe(true);
    expect(twitch.kinds()).toEqual(["short", "short"]);
  });

  it("count the claims of a benefit that several watch tiers share", async () => {
    const account = new FakeTwitchAccount("viewer", 200);
    const crates = campaign("crates", 30, 60, 120, 180);
    for (const drop of crates.drops) drop.benefit = "crate";
    account.campaigns = [crates, campaign("main", 6000)];
    const twitch = client(() => account);
    const reference = client(() => account);
    const claimed: number[] = [];
    let shorts = 0;
    for (let minute = 0; minute < 200; minute += 1, pass()) {
      const [first, second] = [
        await twitch.refresh("crates"),
        await reference.refresh("crates", {}),
      ];
      expect(first).toEqual(second);
      shorts += twitch.kinds().filter((kind) => kind === "short").length;
      const now = first.find(({ id }) => id === "crates")!;
      claimed.push(now.rewards.filter(({ status }) => status === "claimed").length);
      for (const drop of account.claimable(crates)) {
        // Every other tier is claimed on the website.
        if (crates.drops.indexOf(drop) % 2) account.claim(crates, drop);
        else {
          await twitch.adapter().claimReward(now, rewardOf([now], drop.id)!);
          await reference.adapter().claimReward(now, rewardOf([now], drop.id)!);
        }
      }
      account.watch("crates");
    }
    expect([...new Set(claimed)]).toEqual([0, 1, 2, 3, 4]);
    expect(shorts).toBeGreaterThan(120);
  });
});

// Repeatable numbers from 0 up to 1 (mulberry32).
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe("random account lives", () => {
  const LIVES = 30;
  const REFRESHES = 120;

  // The one difference allowed: a reward Twitch granted without a trace in the
  // campaigns in progress is shown as claimed up to half an hour later.
  function expectSame(
    short: DropCampaign[],
    full: DropCampaign[],
    grantedAt: ReadonlyMap<string, number>,
  ): number {
    let late = 0;
    const comparable = short.map((campaign, index) => {
      const reference = full[index];
      const before = late;
      const rewards = campaign.rewards.map((reward) => {
        const expected = reference?.rewards.find(({ id }) => id === reward.id);
        const granted = Math.max(
          ...(reward.benefitIds ?? []).map((id) => grantedAt.get(id) ?? -Infinity),
          grantedAt.get(reward.id) ?? -Infinity,
        );
        if (
          expected?.status !== "claimed"
          || reward.status === "claimed"
          || Date.now() - granted >= 30 * MINUTE
        )
          return reward;
        late += 1;
        return { ...reward, status: expected.status, watchedMinutes: expected.watchedMinutes };
      });
      if (late === before || !reference) return campaign;
      // What follows from the status of its rewards.
      const { status, eligibility, eligibilityReason } = reference;
      return { ...campaign, status, eligibility, eligibilityReason, rewards };
    });
    expect(comparable).toEqual(full);
    return late;
  }

  it("get the campaigns of full reads", { timeout: 120_000 }, async () => {
    const total = { short: 0, full: 0, late: 0, ownClaims: 0, elsewhere: 0, wasted: 0, lost: 0 };
    for (let seed = 1; seed <= LIVES; seed += 1) {
      vi.setSystemTime(START);
      const random = randomFrom(seed);
      const chance = (share: number) => random() < share;
      const below = (limit: number) => Math.floor(random() * limit);
      const oneOf = <T>(list: readonly T[]): T | undefined => list[below(list.length)];
      let created = 0;
      const create = (account: FakeTwitchAccount): FakeCampaign => {
        const id = `c${(created += 1)}`;
        const made = campaign(id, ...Array.from({ length: 1 + below(4) }, (_, t) => 4 + t * 9));
        if (chance(0.25)) for (const drop of made.drops) drop.benefit = `${id}-shared`;
        if (chance(0.1)) made.drops[0].benefit = oneOf(account.campaigns)?.drops[0].benefit ?? id;
        if (chance(0.3)) {
          made.drops.push({ id: `${id}-sub`, minutes: 0, subs: 1, benefit: `${id}-sub` });
          if (chance(0.5)) account.silent.add(`${id}-sub`);
          if (chance(0.2)) made.drops[made.drops.length - 2].needs = `${id}-sub`;
        }
        if (chance(0.3)) made.endsAt = Date.now() + below(90) * MINUTE;
        if (chance(0.1)) made.unlisted = true;
        return made;
      };
      const accounts = ["viewer", "second"].map((userId) => {
        const account = new FakeTwitchAccount(userId, 60 + below(100));
        for (let index = 2 + below(5); index > 0; index -= 1)
          account.campaigns.push(create(account));
        if (chance(0.3)) account.historyLagMs = below(4) * MINUTE;
        return account;
      });
      let account = accounts[0];
      const fragile = chance(0.4);
      let lost = false;
      const twitch = client(
        () => account,
        (kind, answer) => {
          if (kind === "full" || !fragile || !chance(0.15)) return answer;
          if (chance(0.3)) {
            lost = true;
            throw new TypeError("fetch failed");
          }
          if (chance(0.5)) return { errors: [{ message: "service error" }] };
          const text = JSON.stringify(answer).replaceAll('"isClaimed":true', '"isClaimed":false');
          return chance(0.5) ? JSON.parse(text) : { data: {} };
        },
      );
      // A lost request loses the refresh of either client.
      const reference = client(
        () => account,
        (_kind, answer) => {
          if (lost) throw new TypeError("fetch failed");
          return answer;
        },
      );
      const grantedAt = new Map<string, number>();
      let farmed: string | undefined;
      let farmedWhileFinished = 0;

      for (let step = 0; step < REFRESHES; step += 1) {
        lost = false;
        const routine = !chance(0.03);
        const read = (refresh: Promise<DropCampaign[]>) =>
          refresh.catch((error: unknown) => {
            if (!lost) throw error;
          });
        const short = await read(twitch.refresh(farmed, { routine }));
        const full = await read(reference.refresh(farmed, {}));
        if (!short || !full) {
          expect([short, full]).toEqual([undefined, undefined]);
          total.lost += 1;
          pass();
          continue;
        }
        total.late += expectSame(short, full, grantedAt);

        // Farm on what the short read said, and claim what it calls claimable.
        const open = (item: DropCampaign) =>
          item.status === "active"
          && item.rewards.some(
            ({ status, isWatchBased, preconditionsMet }) =>
              isWatchBased && preconditionsMet && (status === "locked" || status === "in_progress"),
          );
        const current = short.find(({ id }) => id === farmed);
        if (!current || !open(current) || chance(0.02)) farmed = oneOf(short.filter(open))?.id;
        const finished = full.find(({ id }) => id === farmed);
        farmedWhileFinished = finished && !open(finished) ? farmedWhileFinished + 1 : 0;
        total.wasted += farmedWhileFinished;
        // Never longer than from one refresh to the next.
        expect(farmedWhileFinished).toBeLessThanOrEqual(1);
        for (const item of short) {
          const source = account.campaigns.find(({ id }) => id === item.id);
          for (const drop of source ? account.claimable(source) : []) {
            const reward = rewardOf([item], drop.id);
            if (reward?.status !== "claimable" || !chance(0.7)) continue;
            await twitch.adapter().claimReward(item, reward);
            await reference.adapter().claimReward(item, reward);
            total.ownClaims += 1;
          }
        }

        // What happens until the next refresh, some of it elsewhere.
        const gap = chance(0.03) ? 2 + below(40) : 1;
        for (let minute = 0; minute < gap; minute += 1, pass()) {
          if (farmed && gap === 1) account.watch(farmed);
          const source = oneOf(account.campaigns);
          if (!source || !account.isActive(source)) continue;
          if (chance(gap > 1 ? 0.7 : 0.05)) account.watch(source.id, 1 + below(gap > 1 ? 9 : 2));
          if (chance(0.2))
            for (const drop of account.claimable(source)) {
              account.claim(source, drop);
              total.elsewhere += 1;
            }
          const sub = source.drops.find(({ subs, id }) => subs && !account.claimed.has(id));
          if (sub && chance(0.05)) {
            account.claim(source, sub);
            grantedAt.set(sub.id, Date.now() + account.historyLagMs);
          }
          // The same benefit given out by something that is not a campaign.
          if (chance(0.01) && !account.inProgress().includes(source)) {
            account.awards.push({ at: Date.now(), benefit: source.drops[0].benefit });
            grantedAt.set(source.drops[0].benefit, Date.now() + account.historyLagMs);
          }
        }
        if (chance(0.04)) account.campaigns.push(create(account));
        if (chance(0.03)) account.campaigns.splice(below(account.campaigns.length), 1);
        if (chance(0.005)) account = accounts[accounts.indexOf(account) ? 0 : 1];
      }
      for (const kind of twitch.kinds()) total[kind] += 1;
    }
    // The lives are worth nothing unless all of it happened in them.
    expect(total.short).toBeGreaterThan(1000);
    expect(total.ownClaims).toBeGreaterThan(100);
    expect(total.elsewhere).toBeGreaterThan(50);
    expect(total.late).toBeGreaterThan(0);
    expect(total.lost).toBeGreaterThan(10);
  });
});
