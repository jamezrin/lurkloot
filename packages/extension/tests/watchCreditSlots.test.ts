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
