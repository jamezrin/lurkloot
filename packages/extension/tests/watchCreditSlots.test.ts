import { describe, expect, it } from "vitest";
import { WatchCreditSlots } from "@lurkloot/core/watchCreditSlots";

// A platform credits this many channels at once (#1272). The ledger is shared by
// the streak lane and the tabless heartbeat.

const S = 1_000;

describe("credited channels", () => {
  it("lets two channels send in a minute, never a third", () => {
    const slots = new WatchCreditSlots(2);
    expect(slots.claim("a", 0)).toBe(true);
    expect(slots.claim("b", 1 * S)).toBe(true);
    expect(slots.claim("c", 2 * S)).toBe(false);
    expect(slots.claim("c", 59 * S)).toBe(false);
    // A's minute is over.
    expect(slots.claim("c", 60 * S)).toBe(true);
  });

  it("never sends twice for a channel within 55 seconds", () => {
    const slots = new WatchCreditSlots(2);
    expect(slots.claim("a", 0)).toBe(true);
    expect(slots.claim("a", 54 * S)).toBe(false);
    expect(slots.claim("a", 55 * S)).toBe(true);
  });

  it("holds the reserved channels' places against others", () => {
    const slots = new WatchCreditSlots(2);
    slots.reserve(["a", "b"], 2, 0);
    expect(slots.claim("watched", 0)).toBe(false);
    expect(slots.claim("a", 1 * S)).toBe(true);
    expect(slots.claim("b", 1 * S)).toBe(true);
    slots.reserve(["a"], 2, 65 * S);
    expect(slots.claim("watched", 65 * S)).toBe(true);
  });

  it("gives up a place to something else that plays", () => {
    const slots = new WatchCreditSlots(2);
    slots.reserve([], 1, 0);
    expect(slots.claim("a", 0)).toBe(true);
    expect(slots.claim("b", 0)).toBe(false);
    slots.reserve([], 0, 60 * S);
    expect(slots.claim("a", 60 * S)).toBe(false);
  });

  it("lets a reservation lapse when nobody renews it", () => {
    const slots = new WatchCreditSlots(2);
    slots.reserve(["a", "b"], 2, 0);
    expect(slots.claim("watched", 149 * S)).toBe(false);
    expect(slots.claim("watched", 150 * S)).toBe(true);
  });

  it("knows the last event only for a minute", () => {
    const slots = new WatchCreditSlots(2);
    slots.claim("a", 5 * S);
    expect(slots.lastEventAt("a", 64 * S)).toBe(5 * S);
    expect(slots.lastEventAt("a", 65 * S)).toBeUndefined();
    expect(slots.lastEventAt("b", 10 * S)).toBeUndefined();
  });

  it("starts from the events sent before a restart", () => {
    const slots = new WatchCreditSlots(2);
    slots.seed([
      { channelId: "a", at: 0 },
      { channelId: "b", at: 10 * S },
      { channelId: "bad", at: Number.NaN },
    ]);
    expect(slots.claim("c", 30 * S)).toBe(false);
    expect(slots.claim("c", 60 * S)).toBe(true);
  });

  it("is not stuck after the clock moves back", () => {
    const slots = new WatchCreditSlots(1);
    slots.claim("a", 3_600 * S);
    expect(slots.claim("b", 0)).toBe(true);
  });
});

// The place nothing else needs (#1458): a second Watchlist channel beside the
// farmed one. It must never cost the farmed channel or a due streak anything.
describe("a spare place", () => {
  it("is given only when the watched channel leaves one", () => {
    const slots = new WatchCreditSlots(2);
    expect(slots.claimSpare("spare", ["watched"], 0)).toBe(true);
    // The watched channel counts even when no event of its own was seen.
    expect(new WatchCreditSlots(2).claimSpare("spare", ["watched", "played"], 0)).toBe(false);
    expect(new WatchCreditSlots(1).claimSpare("spare", ["watched"], 0)).toBe(false);
  });

  it("is not given while a streak holds the other place", () => {
    const slots = new WatchCreditSlots(2);
    slots.reserve(["streak"], 2, 0);
    expect(slots.claimSpare("spare", ["watched"], 0)).toBe(false);
    slots.reserve([], 2, 1 * S);
    expect(slots.claimSpare("spare", ["watched"], 1 * S)).toBe(true);
  });

  it("waits until any other channel has been quiet for almost two minutes", () => {
    const slots = new WatchCreditSlots(2);
    expect(slots.claim("streak", 0)).toBe(true);
    expect(slots.claimSpare("spare", ["watched"], 60 * S)).toBe(false);
    expect(slots.claimSpare("spare", ["watched"], 114 * S)).toBe(false);
    expect(slots.claimSpare("spare", ["watched"], 115 * S)).toBe(true);
  });

  it("leaves the same gap when the spare channel itself changes", () => {
    const slots = new WatchCreditSlots(2);
    expect(slots.claimSpare("first", ["watched"], 0)).toBe(true);
    expect(slots.claimSpare("second", ["watched"], 60 * S)).toBe(false);
    expect(slots.claimSpare("second", ["watched"], 120 * S)).toBe(true);
  });

  it("sends for its channel once a minute", () => {
    const slots = new WatchCreditSlots(2);
    expect(slots.claimSpare("spare", ["watched"], 0)).toBe(true);
    expect(slots.claimSpare("spare", ["watched"], 54 * S)).toBe(false);
    expect(slots.claimSpare("spare", ["watched"], 60 * S)).toBe(true);
  });

  it("never refuses the watched channel or a streak its place", () => {
    const slots = new WatchCreditSlots(2);
    expect(slots.claim("watched", 0)).toBe(true);
    expect(slots.claimSpare("spare", ["watched"], 1 * S)).toBe(true);
    slots.reserve(["streak"], 2, 2 * S);
    expect(slots.claim("streak", 2 * S)).toBe(true);
    expect(slots.claim("watched", 60 * S)).toBe(true);
    // Two real channels in one minute still leave no place for a third.
    expect(slots.claim("next", 61 * S)).toBe(false);
    slots.reserve([], 2, 62 * S);
    expect(slots.claim("next", 62 * S)).toBe(true);
  });

  it("is an ordinary place again once its channel is watched for something else", () => {
    const slots = new WatchCreditSlots(2);
    slots.claimSpare("spare", ["watched"], 0);
    // One event a minute, whoever sends it.
    expect(slots.claim("spare", 30 * S)).toBe(false);
    expect(slots.claim("spare", 60 * S)).toBe(true);
    expect(slots.claim("a", 61 * S)).toBe(true);
    expect(slots.claim("b", 62 * S)).toBe(false);
  });

  it("is remembered as a spare one over a restart", () => {
    const slots = new WatchCreditSlots(2);
    slots.seed([{ channelId: "watched", at: 0 }]);
    slots.seedSpare("spare", 0);
    expect(slots.claim("streak", 1 * S)).toBe(true);
    expect(slots.claim("spare", 30 * S)).toBe(false);
  });

  it.each(["before", "after"])("keeps a newer event seeded %s its old spare one", (order) => {
    const slots = new WatchCreditSlots(2);
    const newer = () => slots.seed([{ channelId: "watched", at: 0 }]);
    if (order === "before") newer();
    slots.seedSpare("watched", -86_400 * S);
    if (order === "after") newer();
    expect(slots.lastEventAt("watched", 1 * S)).toBe(0);
    // An ordinary place, so it still counts.
    expect(slots.claim("a", 1 * S)).toBe(true);
    expect(slots.claim("b", 2 * S)).toBe(false);
  });

  it("is a spare one again when that event is the newest", () => {
    const slots = new WatchCreditSlots(2);
    slots.seed([{ channelId: "spare", at: -100 * S }]);
    slots.seedSpare("spare", 0);
    slots.seed([{ channelId: "spare", at: -90 * S }]);
    expect(slots.claim("a", 1 * S)).toBe(true);
    expect(slots.claim("b", 2 * S)).toBe(true);
  });
});
