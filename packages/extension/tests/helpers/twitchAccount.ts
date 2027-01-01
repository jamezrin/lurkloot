import type { PageFetcher } from "@lurkloot/core/adapter";

// A Twitch account with its campaigns, progress and claims, answering the
// requests a campaign refresh makes. The answer to an inline query holds the
// fields that query asks for and no others; the stored Inventory query answers
// with its own field list, which is not that of the inline text.

type Selection = { [field: string]: Selection };

// The fields a query asks for, as a tree. Arguments and directives are dropped.
export function selectionOf(query: string): Selection {
  const root: Selection = {};
  const open = [root];
  let last = root;
  for (const token of query.replace(/@\w+|\([^)]*\)/g, " ").match(/\w+|[{}]/g) ?? []) {
    if (token === "{") open.push(last);
    else if (token === "}") open.pop();
    else last = open[open.length - 1][token] ??= {};
  }
  return root[Object.keys(root).at(-1) as string];
}

export function pathsOf(selection: Selection, prefix = ""): string[] {
  return Object.entries(selection).flatMap(([field, inner]) => [
    prefix + field,
    ...pathsOf(inner, `${prefix}${field}.`),
  ]);
}

function pick(value: unknown, selection: Selection): unknown {
  if (Array.isArray(value)) return value.map((entry) => pick(entry, selection));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(selection).map(([field, inner]) => [
      field,
      pick((value as Record<string, unknown>)[field] ?? null, inner),
    ]),
  );
}

export interface FakeDrop {
  id: string;
  minutes: number;
  subs?: number;
  benefit: string;
  needs?: string;
}

export interface FakeCampaign {
  id: string;
  drops: FakeDrop[];
  startsAt?: number;
  endsAt?: number;
  linked?: boolean;
  // Not on the dashboard, although it can be in progress.
  unlisted?: boolean;
}

interface Award {
  at: number;
  campaign?: string;
  benefit: string;
}

const DAY = 86_400_000;
const iso = (at: number) => new Date(at).toISOString();

export class FakeTwitchAccount {
  campaigns: FakeCampaign[] = [];
  readonly minutes = new Map<string, number>();
  readonly claimed = new Map<string, number>();
  // Rewards Twitch lists without the part that says whether they are claimed.
  readonly silent = new Set<string>();
  readonly awards: Award[] = [];
  // How long a claim takes to show in the history.
  historyLagMs = 0;

  constructor(
    readonly userId: string,
    pastClaims = 0,
  ) {
    for (let index = 0; index < pastClaims; index += 1)
      this.awards.push({
        at: Date.now() - 100 * DAY,
        campaign: `past-${index >> 2}`,
        benefit: `past-benefit-${index}`,
      });
  }

  watched(campaign: FakeCampaign, drop: FakeDrop): number {
    return Math.min(drop.minutes, this.minutes.get(campaign.id) ?? 0);
  }

  watch(campaignId: string, minutes = 1): void {
    this.minutes.set(campaignId, (this.minutes.get(campaignId) ?? 0) + minutes);
  }

  claimable(campaign: FakeCampaign): FakeDrop[] {
    return campaign.drops.filter(
      (drop) =>
        drop.minutes > 0
        && !this.claimed.has(drop.id)
        && this.watched(campaign, drop) >= drop.minutes
        && (!drop.needs || this.claimed.has(drop.needs)),
    );
  }

  claim(campaign: FakeCampaign, drop: FakeDrop): void {
    if (this.claimed.has(drop.id)) return;
    this.claimed.set(drop.id, Date.now());
    this.awards.push({ at: Date.now(), campaign: campaign.id, benefit: drop.benefit });
  }

  isActive({ startsAt = 0, endsAt = Infinity }: FakeCampaign): boolean {
    return startsAt <= Date.now() && Date.now() < endsAt;
  }

  inProgress(): FakeCampaign[] {
    return this.campaigns.filter(
      (campaign) =>
        this.isActive(campaign)
        && (this.minutes.get(campaign.id) ?? 0) > 0
        && campaign.drops.some(({ id }) => !this.claimed.has(id)),
    );
  }

  private history() {
    const seen = this.awards.filter(({ at }) => at + this.historyLagMs <= Date.now());
    // One entry per benefit, with the time of its last award.
    const last = new Map<string, number>();
    for (const { benefit, at } of seen) last.set(benefit, Math.max(at, last.get(benefit) ?? 0));
    return {
      gameEventDrops: [...last].map(([id, at]) => ({
        id,
        benefit: { id },
        name: `Reward ${id}`,
        imageURL: `https://static-cdn.example/${id}-${"x".repeat(200)}.png`,
        lastAwardedAt: iso(at),
      })),
      // One entry per claim.
      earnedDropRewards: {
        edges: seen.flatMap(({ campaign, benefit, at }, index) =>
          campaign
            ? [
                {
                  node: {
                    id: `earned-${index}`,
                    item: { id: benefit },
                    campaign: { id: campaign },
                    status: "CLAIMED",
                    earnedAt: iso(at),
                  },
                },
              ]
            : [],
        ),
      },
    };
  }

  private raw(campaign: FakeCampaign, withSelf: boolean) {
    const { startsAt = Date.UTC(2026, 0, 1), endsAt = Date.UTC(2027, 11, 1) } = campaign;
    return {
      id: campaign.id,
      name: `Campaign ${campaign.id}`,
      imageURL: "https://static-cdn.example/campaign.png",
      startAt: iso(startsAt),
      endAt: iso(endsAt),
      status: this.isActive(campaign) ? "ACTIVE" : "EXPIRED",
      accountLinkURL: "https://example.com/link",
      detailsURL: "https://example.com/details",
      self: { isAccountConnected: campaign.linked !== false },
      game: {
        id: "game",
        name: "Game",
        displayName: "The Game",
        slug: "the-game",
        boxArtURL: "https://static-cdn.example/box-{width}x{height}.jpg",
      },
      allow: { isEnabled: true, channels: [{ name: "Streamer", login: "streamer" }] },
      timeBasedDrops: campaign.drops.map((drop) => ({
        id: drop.id,
        name: `Drop ${drop.id}`,
        startAt: iso(startsAt),
        endAt: iso(endsAt),
        requiredMinutesWatched: drop.minutes,
        requiredSubs: drop.subs ?? 0,
        preconditionDrops: drop.needs ? [{ id: drop.needs }] : null,
        benefitEdges: [
          {
            benefit: {
              id: drop.benefit,
              name: `Reward ${drop.benefit}`,
              imageAssetURL: "https://static-cdn.example/reward.png",
              distributionType: "DIRECT_ENTITLEMENT",
            },
          },
        ],
        self:
          withSelf && !this.silent.has(drop.id)
            ? {
                currentMinutesWatched: this.watched(campaign, drop),
                isClaimed: this.claimed.has(drop.id),
                dropInstanceID:
                  drop.minutes > 0 && this.watched(campaign, drop) >= drop.minutes
                    ? `${this.userId}#${campaign.id}#${drop.id}`
                    : null,
              }
            : null,
      })),
    };
  }

  // Without a query, what Twitch stored under the Inventory hash: no end dates,
  // sized box art, and none of the fields only our own text names.
  inventory(query?: string): unknown {
    const listed = this.inProgress().map((campaign) => this.raw(campaign, true));
    const inventory = { dropCampaignsInProgress: listed.length > 0 ? listed : null };
    const full = {
      currentUser: { id: this.userId, inventory: { ...inventory, ...this.history() } },
    };
    if (query) return { data: pick(full, selectionOf(query)) };
    for (const campaign of listed) {
      const { startAt: _start, endAt: _end, ...rest } = campaign;
      Object.assign(rest, {
        game: {
          id: campaign.game.id,
          name: campaign.game.name,
          boxArtURL: "https://static-cdn.example/box-120x160.jpg",
        },
        allow: { channels: campaign.allow.channels },
      });
      listed[listed.indexOf(campaign)] = rest as typeof campaign;
    }
    return { data: full };
  }

  answer(operationName: string, variables: Record<string, unknown>, query?: string): unknown {
    if (operationName === "Inventory") return this.inventory(query);
    if (operationName === "ViewerDropsDashboard")
      return {
        data: {
          currentUser: {
            id: this.userId,
            login: "viewer",
            dropCampaigns: this.campaigns
              .filter((campaign) => !campaign.unlisted && this.isActive(campaign))
              .map((campaign) => ({
                id: campaign.id,
                status: "ACTIVE",
                self: { isAccountConnected: campaign.linked !== false },
              })),
          },
        },
      };
    if (operationName === "DropCampaignDetails") {
      const campaign = this.campaigns.find(({ id }) => id === variables.dropID);
      const started = campaign && (this.minutes.get(campaign.id) ?? 0) > 0;
      return { data: { user: { dropCampaign: campaign && this.raw(campaign, Boolean(started)) } } };
    }
    if (operationName === "DropsPage_ClaimDropRewards") {
      const id = String((variables.input as { dropInstanceID?: string }).dropInstanceID);
      const [, campaignId, dropId] = id.split("#");
      const campaign = this.campaigns.find((entry) => entry.id === campaignId);
      const drop = campaign?.drops.find((entry) => entry.id === dropId);
      const status = this.claimed.has(dropId)
        ? "DROP_INSTANCE_ALREADY_CLAIMED"
        : "ELIGIBLE_FOR_ALL";
      if (campaign && drop) this.claim(campaign, drop);
      return { data: { claimDropRewards: { status, dropType: { id: dropId } } } };
    }
    if (operationName === "RewardCampaignsAvailable")
      return { data: { rewardCampaignsAvailableToUser: [] } };
    throw new Error(`Unexpected operation ${operationName}`);
  }
}

export interface InventoryRead {
  kind: "full" | "short";
  bytes: number;
}

// The page fetcher for an account, with a record of its inventory reads. `alter`
// replaces the answer to one, or throws.
export function accountFetcher(
  account: () => FakeTwitchAccount,
  alter?: (kind: InventoryRead["kind"], answer: unknown) => unknown,
): { fetcher: PageFetcher; reads: InventoryRead[] } {
  const reads: InventoryRead[] = [];
  const handle = (body: {
    operationName: string;
    variables: Record<string, unknown>;
    query?: string;
  }): unknown => {
    let answer = account().answer(body.operationName, body.variables, body.query);
    if (body.operationName !== "Inventory") return answer;
    const kind = body.query && !body.query.includes("gameEventDrops") ? "short" : "full";
    const read: InventoryRead = { kind, bytes: 0 };
    reads.push(read);
    if (alter) answer = alter(kind, answer);
    read.bytes = JSON.stringify(answer).length;
    return answer;
  };
  return {
    reads,
    fetcher: {
      fetchJson: (async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Parameters<typeof handle>[0];
        return Array.isArray(body) ? body.map(handle) : handle(body);
      }) as PageFetcher["fetchJson"],
    },
  };
}
