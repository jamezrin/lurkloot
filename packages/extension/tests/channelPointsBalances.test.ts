import { describe, expect, it } from "vitest";
import type { ChannelPointsBalances } from "@lurkloot/shared/models";
import {
  CHANNEL_POINTS_BALANCE_READ_INTERVAL_MS,
  channelPointsBalanceView,
} from "@lurkloot/shared/channelPointsBalances";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

function balances(channels: ChannelPointsBalances["channels"]): ChannelPointsBalances {
  return { accountId: "42", channels };
}

describe("channelPointsBalanceView", () => {
  it("shows a balance just read without an age", () => {
    const list = balances({
      someone: { checkedAt: minutesAgo(5), fetchedAt: minutesAgo(5), points: 1200 },
    });
    expect(channelPointsBalanceView(list, " Someone ", NOW)).toEqual({
      kind: "balance",
      points: 1200,
    });
  });

  it("keeps zero as a balance", () => {
    const list = balances({
      someone: { checkedAt: minutesAgo(5), fetchedAt: minutesAgo(5), points: 0 },
    });
    expect(channelPointsBalanceView(list, "someone", NOW)).toEqual({ kind: "balance", points: 0 });
  });

  it("says how old a balance is once the last read failed", () => {
    const list = balances({
      someone: { checkedAt: minutesAgo(2), fetchedAt: minutesAgo(62), points: 1200 },
    });
    expect(channelPointsBalanceView(list, "someone", NOW)).toEqual({
      kind: "balance",
      points: 1200,
      since: minutesAgo(62),
    });
  });

  it("says how old a balance is once reads have stopped", () => {
    const read = minutesAgo((2 * CHANNEL_POINTS_BALANCE_READ_INTERVAL_MS) / 60_000);
    const list = balances({ someone: { checkedAt: read, fetchedAt: read, points: 7 } });
    expect(channelPointsBalanceView(list, "someone", NOW)).toEqual({
      kind: "balance",
      points: 7,
      since: read,
    });
  });

  it("gives no age for a balance stamped later than now", () => {
    const list = balances({
      read: { checkedAt: minutesAgo(-180), fetchedAt: minutesAgo(-180), points: 7 },
      failed: { checkedAt: minutesAgo(1), fetchedAt: minutesAgo(-180), points: 8 },
    });
    expect(channelPointsBalanceView(list, "read", NOW)).toEqual({ kind: "balance", points: 7 });
    expect(channelPointsBalanceView(list, "failed", NOW)).toEqual({ kind: "balance", points: 8 });
  });

  it("tells a channel without points from one not read yet", () => {
    const list = balances({
      none: { checkedAt: minutesAgo(5), fetchedAt: minutesAgo(5), noPoints: true },
      failed: { checkedAt: minutesAgo(5) },
    });
    expect(channelPointsBalanceView(list, "none", NOW)).toEqual({ kind: "none" });
    expect(channelPointsBalanceView(list, "failed", NOW)).toEqual({ kind: "unread" });
    expect(channelPointsBalanceView(list, "never", NOW)).toEqual({ kind: "unread" });
    expect(channelPointsBalanceView(undefined, "never", NOW)).toEqual({ kind: "unread" });
  });
});
