import type { TwitchInventoryAnswer, TwitchInventoryCampaign, TwitchInventoryDrop } from "./types";

// The claim history of an account (gameEventDrops, earnedDropRewards) lists every
// drop it ever got. On an old account that is nearly all of the inventory answer,
// and only a claim changes it. So a refresh a timer started asks for the campaigns
// in progress alone, and this class joins them with the last full answer.
//
// A short answer is used only while it lists the campaigns, drops and claims of
// that full answer. A claim, a campaign that starts or ends, another account or a
// changed campaign all make the same refresh read everything instead.

// How long a history is used without reading it again.
const HISTORY_FRESH_MS = 30 * 60_000;
// After a claim, or a campaign that left the list, every read is a full one for this
// long: Twitch may take a claim before its history shows it.
const HISTORY_SETTLE_MS = 5 * 60_000;
// The longest time without an answer. In a longer one, a campaign could have been
// started, finished and claimed elsewhere without ever being seen in progress.
const READ_GAP_MS = 3 * 60_000;
// A shorter history costs less than it is worth to avoid.
const HISTORY_MIN_ENTRIES = 50;
// The pause after short reads failed twice in a row. It doubles with every
// further failure.
const PAUSE_MS = 30 * 60_000;
const PAUSE_MAX_MS = 24 * 60 * 60_000;

interface KeptAnswer {
  user: NonNullable<NonNullable<TwitchInventoryAnswer["data"]>["currentUser"]>;
  campaigns: readonly TwitchInventoryCampaign[];
  outline: string;
  at: number;
  // The campaigns of the first short answer after it, without what progress moves.
  still?: string;
}

function campaignsOf(answer: TwitchInventoryAnswer): readonly TwitchInventoryCampaign[] {
  return answer.data?.currentUser?.inventory?.dropCampaignsInProgress ?? [];
}

// Which campaigns and drops are listed, and which of the drops are claimed.
function outlineOf(campaigns: readonly TwitchInventoryCampaign[]): string {
  return campaigns
    .map(({ id, timeBasedDrops }) => {
      const drops = (timeBasedDrops ?? []).map(
        (drop) => `${drop.id}:${drop.self ? drop.self.isClaimed === true : "unknown"}`,
      );
      return `${id}(${drops.sort().join()})`;
    })
    .sort()
    .join("\n");
}

function stillPartOf(campaigns: readonly TwitchInventoryCampaign[]): string {
  return campaigns
    .map((campaign) =>
      JSON.stringify(campaign, (key, value: unknown) => (key === "self" ? undefined : value)),
    )
    .sort()
    .join("\n");
}

function dropsById<T>(
  campaigns: readonly TwitchInventoryCampaign[],
  read: (drop: TwitchInventoryDrop) => T,
): Map<string, T> {
  return new Map(
    campaigns.flatMap(({ id, timeBasedDrops }) =>
      (timeBasedDrops ?? []).map((drop) => [`${id}#${drop.id}`, read(drop)] as const),
    ),
  );
}

const progressOf = (campaigns: readonly TwitchInventoryCampaign[]) =>
  dropsById(campaigns, ({ self }) => self);

// What a drop asks for and gives, as far as the answer says.
function termsOf(drop: TwitchInventoryDrop): (number | string | undefined)[] {
  const ids = (list?: readonly ({ id?: string } | null | undefined)[] | null) => {
    const named = (list ?? []).map((entry) => entry?.id);
    return list === undefined || named.includes(undefined) ? undefined : named.sort().join();
  };
  return [
    drop.requiredMinutesWatched,
    drop.requiredSubs,
    ids(drop.preconditionDrops),
    ids(drop.benefitEdges?.map(({ benefit }) => benefit)),
  ];
}

// Whether two answers disagree on the terms of a drop. The stored query behind a
// full read may leave out what ours asks for, so only what both say is compared.
function haveOtherTerms(
  campaigns: readonly TwitchInventoryCampaign[],
  reference: readonly TwitchInventoryCampaign[],
): boolean {
  const known = dropsById(reference, termsOf);
  return [...dropsById(campaigns, termsOf)].some(([key, terms]) =>
    terms.some((term, index) => {
      const other = known.get(key)?.[index];
      return term != null && other != null && term !== other;
    }),
  );
}

// Whether `campaigns` reports fewer minutes for a drop than `reference` does.
function isBehind(
  campaigns: readonly TwitchInventoryCampaign[],
  reference: readonly TwitchInventoryCampaign[],
): boolean {
  const seen = progressOf(campaigns);
  return [...progressOf(reference)].some(
    ([key, self]) =>
      (seen.get(key)?.currentMinutesWatched ?? 0) < (self?.currentMinutesWatched ?? 0),
  );
}

// Whether a drop can only be started once another is claimed, and that other one
// does not say itself whether it is. Then only the history does.
function needsHistoryToProceed({ timeBasedDrops }: TwitchInventoryCampaign): boolean {
  const silent = new Set((timeBasedDrops ?? []).filter(({ self }) => !self).map(({ id }) => id));
  return (timeBasedDrops ?? []).some((drop) =>
    drop.preconditionDrops?.some(({ id }) => silent.has(id)),
  );
}

export class TwitchClaimHistory {
  private kept?: KeptAnswer;
  private changedAt = 0;
  private answeredAt = 0;
  private pausedUntil = 0;
  private failures = 0;
  private fullReadDue = false;

  // Whether a short read may stand in for a full one now. A campaign that is
  // farmed but not in progress may be finished already, which only the history
  // tells.
  allowsShortRead(farmedCampaignId?: string, now = Date.now()): boolean {
    const { kept } = this;
    return (
      kept !== undefined
      && !this.fullReadDue
      && now >= this.pausedUntil
      && now - kept.at < HISTORY_FRESH_MS
      && now - this.changedAt >= HISTORY_SETTLE_MS
      && now - this.answeredAt <= READ_GAP_MS
      && (farmedCampaignId === undefined
        || kept.campaigns.some(({ id }) => id === farmedCampaignId))
    );
  }

  // A claim is on its way to Twitch, so the history is about to change.
  expectClaim(now = Date.now()): void {
    this.changedAt = now;
  }

  forget(): void {
    this.kept = undefined;
  }

  // The full answer a short one stands for, or undefined when everything has to be
  // read. Only what progress moves is taken from the short answer: the stored query
  // behind a full read selects other fields than our own text (no end dates, sized
  // images), and a campaign must not change its shape from one read to the next.
  join(short: TwitchInventoryAnswer, now = Date.now()): TwitchInventoryAnswer | undefined {
    const { kept } = this;
    const user = short.data?.currentUser;
    // Signed out, which a full answer says in the same way.
    if (user === null) {
      this.forget();
      return short;
    }
    if (!kept || user?.id !== kept.user.id) return undefined;
    const campaigns = campaignsOf(short);
    if (outlineOf(campaigns) !== kept.outline || isBehind(campaigns, kept.campaigns))
      return undefined;
    const still = stillPartOf(campaigns);
    if (
      kept.still === undefined ? haveOtherTerms(campaigns, kept.campaigns) : kept.still !== still
    ) {
      this.changedAt = now;
      return undefined;
    }
    kept.still = still;
    this.answeredAt = now;
    this.failures = 0;
    if (kept.campaigns.length === 0) return { data: { currentUser: kept.user } };
    const linked = new Map(campaigns.map(({ id, self }) => [id, self]));
    const progress = progressOf(campaigns);
    return {
      data: {
        currentUser: {
          ...kept.user,
          inventory: {
            ...kept.user.inventory,
            dropCampaignsInProgress: kept.campaigns.map((campaign) => ({
              ...campaign,
              self: linked.get(campaign.id) ?? campaign.self,
              timeBasedDrops: campaign.timeBasedDrops?.map((drop) => ({
                ...drop,
                self: drop.self && { ...drop.self, ...progress.get(`${campaign.id}#${drop.id}`) },
              })),
            })),
          },
        },
      },
    };
  }

  // Keeps a full answer in place of the last one. `short` is the short answer of
  // the same refresh that could not be used. Returns whether the two contradict
  // each other, so that it was not a change that asked for the full read.
  remember(full: TwitchInventoryAnswer, short?: TwitchInventoryAnswer, now = Date.now()): boolean {
    const previous = this.kept;
    const missed = now - this.answeredAt > READ_GAP_MS;
    this.kept = undefined;
    this.fullReadDue = false;
    this.answeredAt = now;
    const user = full.data?.currentUser;
    if (!user?.id) return false;
    const campaigns = campaignsOf(full);
    const outline = outlineOf(campaigns);
    // A campaign that only joined the list says nothing about claims.
    const lines = outline.split("\n");
    if (
      missed
      || previous?.user.id !== user.id
      || previous.outline.split("\n").some((line) => line && !lines.includes(line))
    )
      this.changedAt = now;
    const { gameEventDrops, earnedDropRewards } = user.inventory ?? {};
    const entries = (gameEventDrops?.length ?? 0) + (earnedDropRewards?.edges?.length ?? 0);
    if (
      gameEventDrops
      && earnedDropRewards?.edges
      && entries >= HISTORY_MIN_ENTRIES
      && !campaigns.some(needsHistoryToProceed)
    )
      this.kept = { user, campaigns, outline, at: now };
    if (!short) return false;
    // Every reason `join` had to turn it down is either a change this answer shows
    // as well, or a contradiction. Anything in between would ask twice every time.
    const seen = campaignsOf(short);
    return (
      short.data?.currentUser?.id !== user.id
      || outlineOf(seen) !== outline
      || isBehind(seen, campaigns)
      || haveOtherTerms(seen, campaigns)
    );
  }

  // A short read failed or was contradicted. The next read is a full one, and from
  // the second failure in a row on short reads pause. Returns the pause when it is
  // the first since they last worked, which is the one worth a line in the log.
  noteFailure(now = Date.now()): number | undefined {
    this.failures += 1;
    this.fullReadDue = true;
    if (this.failures < 2) return undefined;
    const pause = Math.min(PAUSE_MS * 2 ** (this.failures - 2), PAUSE_MAX_MS);
    this.pausedUntil = now + pause;
    return this.failures === 2 ? pause : undefined;
  }
}
