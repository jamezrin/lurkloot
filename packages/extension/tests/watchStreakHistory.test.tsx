// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  WatchStreakAttempt,
  WatchStreakList,
  WatchStreakState,
} from "@lurkloot/shared/models";
import {
  channelStreakRun,
  localDayKey,
  pruneWatchStreakHistory,
  shiftDayKey,
  summarizeWatchStreakHistory,
  WATCH_STREAK_HISTORY_DAYS,
  type WatchStreakHistory,
} from "@lurkloot/shared/watchStreakHistory";
import { normalizeWatchStreakState, pruneWatchStreaks } from "@lurkloot/core/watchStreaks";
import { signedInAccountOnly } from "@lurkloot/shared/platformState";
import { WATCH_STREAK_HISTORY_SORT_KEY } from "@lurkloot/shared/preferences";
import { I18nContext, PopupRuntimeContext } from "../../ui/src/context";
import { WatchStreakHistoryCard } from "../../ui/src/watchStreakHistory";
import type { PopupAdapter, TFunction } from "../../ui/src/types";

const NOW = new Date(2026, 10, 27, 15, 0).getTime();
const TODAY = localDayKey(NOW);
const day = (offset: number) => shiftDayKey(TODAY, offset);

function attempt(overrides: Partial<WatchStreakAttempt>): WatchStreakAttempt {
  const at = new Date(NOW - 60 * 60_000).toISOString();
  return {
    accountId: "1",
    channelId: "100",
    broadcastId: "b1",
    username: "alpha",
    outcome: "credited",
    startCount: 1,
    sent: 4,
    startedAt: at,
    updatedAt: at,
    ...overrides,
  };
}

describe("watch-streak day history (#897)", () => {
  it("keys days by the local calendar, across a month end", () => {
    expect(localDayKey(new Date(2026, 0, 5, 23, 59).getTime())).toBe("2026-01-05");
    expect(shiftDayKey("2026-03-01", -1)).toBe("2026-02-28");
    expect(shiftDayKey("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("folds finished attempts into the history and keeps them past attempt pruning", () => {
    const old = new Date(NOW - 8 * 24 * 3_600_000).toISOString();
    const state: WatchStreakState = {
      attempts: [
        attempt({ startedAt: old, updatedAt: old, broadcastId: "old" }),
        attempt({ broadcastId: "missed", username: "beta", outcome: "not_confirmed" }),
        attempt({ broadcastId: "open", username: "delta", outcome: "pending" }),
      ],
    };
    const pruned = pruneWatchStreaks(state, NOW);
    expect(pruned.attempts.map((entry) => entry.broadcastId)).toEqual(["missed", "open"]);
    expect(pruned.history).toEqual({
      alpha: { [localDayKey(Date.parse(old))]: "credited" },
      beta: { [TODAY]: "missed" },
    });
  });

  it("never turns a credited day back into a miss", () => {
    const state: WatchStreakState = {
      attempts: [attempt({ broadcastId: "late", outcome: "not_confirmed" })],
      history: { alpha: { [TODAY]: "credited" } },
    };
    expect(pruneWatchStreaks(state, NOW).history).toEqual({ alpha: { [TODAY]: "credited" } });
  });

  it("drops days past the window and channels left with none", () => {
    const history: WatchStreakHistory = {
      alpha: { [day(-WATCH_STREAK_HISTORY_DAYS)]: "credited", [day(-1)]: "credited" },
      beta: { [day(-WATCH_STREAK_HISTORY_DAYS - 5)]: "missed" },
    };
    expect(pruneWatchStreakHistory(history, NOW)).toEqual({ alpha: { [day(-1)]: "credited" } });
  });

  it("restores only well-formed history from storage", () => {
    const restored = normalizeWatchStreakState({
      attempts: [],
      history: {
        alpha: { [TODAY]: "credited", "2026-13-40": "credited", [day(-1)]: "won" },
        "Bad Name": { [TODAY]: "credited" },
        beta: "nope",
      },
    });
    expect(restored?.history).toEqual({ alpha: { [TODAY]: "credited" } });
  });

  it("counts a channel's run across offline days and flags a latest miss", () => {
    expect(
      channelStreakRun({ [day(-5)]: "credited", [day(-3)]: "credited", [day(-1)]: "credited" }),
    ).toEqual({ run: 3, atRisk: false });
    expect(
      channelStreakRun({ [day(-4)]: "missed", [day(-3)]: "credited", [day(-1)]: "credited" }),
    ).toEqual({ run: 2, atRisk: false });
    expect(
      channelStreakRun({ [day(-3)]: "credited", [day(-2)]: "credited", [day(-1)]: "missed" }),
    ).toEqual({ run: 2, atRisk: true });
    expect(channelStreakRun(undefined)).toEqual({ run: 0, atRisk: false });
  });

  it("summarizes totals and day runs, without today breaking the current run", () => {
    const summary = summarizeWatchStreakHistory(
      {
        alpha: {
          [day(-1)]: "credited",
          [day(-2)]: "credited",
          [day(-10)]: "credited",
          [day(-11)]: "credited",
          [day(-12)]: "credited",
        },
        beta: { [day(-1)]: "credited", [day(-5)]: "missed" },
      },
      NOW,
    );
    expect(summary.totalCredited).toBe(6);
    expect(summary.credited[day(-1)]).toBe(2);
    expect(summary.currentDayRun).toBe(2);
    expect(summary.bestDayRun).toBe(3);
    expect([...summary.missedOnly]).toEqual([day(-5)]);
  });
});

describe("whose list it is (#1272)", () => {
  const list: WatchStreakList = {
    accountId: "42",
    checkedAt: new Date(NOW).toISOString(),
    entries: [{ channelId: "100", login: "alpha", count: 4, due: false }],
  };

  it("uses the signed-in account's list", () => {
    expect(signedInAccountOnly(list, { status: "healthy", accountId: "42" })).toBe(list);
    // A failed probe names no account; the last list still stands.
    expect(signedInAccountOnly(list, { status: "unavailable" })).toBe(list);
  });

  it("uses no list from another account or while signed out", () => {
    expect(signedInAccountOnly(list, { status: "healthy", accountId: "7" })).toBeUndefined();
    expect(signedInAccountOnly(list, { status: "missing_credentials" })).toBeUndefined();
  });

  it("uses no list after a credential changed, until a probe says whose it is", () => {
    expect(signedInAccountOnly(list, { status: "checking" })).toBeUndefined();
  });
});

describe("watch-streak history card", () => {
  let root: Root | undefined;
  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    vi.unstubAllGlobals();
  });

  const t: TFunction = (key, substitutions) => {
    const value = Array.isArray(substitutions) ? substitutions.join(", ") : substitutions;
    return value === undefined ? key : `${key}:${value}`;
  };

  function mount(
    history: WatchStreakHistory | undefined,
    runtime?: { adapter: PopupAdapter; preview: boolean },
  ) {
    document.body.innerHTML = "<div id=app></div>";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.getElementById("app")!;
    const card = (
      <I18nContext.Provider value={{ t, dir: "ltr", locale: "en" }}>
        <WatchStreakHistoryCard history={history} now={NOW} />
      </I18nContext.Provider>
    );
    act(() => {
      root = createRoot(container);
      root.render(
        runtime ? (
          <PopupRuntimeContext.Provider value={runtime}>{card}</PopupRuntimeContext.Provider>
        ) : (
          card
        ),
      );
    });
    return container;
  }

  it("draws the heatmap, the stats and a strip per channel seen lately", () => {
    const container = mount({
      alpha: { [day(-2)]: "credited", [day(-1)]: "credited" },
      beta: { [day(-3)]: "credited", [day(-1)]: "missed" },
      quiet: { [day(-30)]: "credited" },
    });
    expect(container.querySelector('[data-watch-streak-channel="quiet"]')).toBeNull();
    const heatDays = container.querySelectorAll("[data-watch-streak-heatmap] [data-day]");
    // Every past day of the twelve weeks up to today, never a future one.
    expect(heatDays.length).toBeGreaterThan(77);
    expect(heatDays.length).toBeLessThanOrEqual(84);
    expect([...heatDays].at(-1)?.getAttribute("data-day")).toBe(TODAY);
    expect(
      container
        .querySelector(`[data-watch-streak-heatmap] [data-day="${day(-1)}"]`)
        ?.getAttribute("data-count"),
    ).toBe("1");
    expect(container.querySelector('[data-watch-streak-stat="total"] dd')?.textContent).toBe("4");

    const alpha = container.querySelector('[data-watch-streak-channel="alpha"]')!;
    expect(alpha.querySelectorAll("[data-day]")).toHaveLength(14);
    expect(alpha.querySelector(`[data-day="${TODAY}"]`)?.getAttribute("data-outcome")).toBe("none");
    expect(
      alpha.querySelector("[data-watch-streak-run]")?.getAttribute("data-watch-streak-run"),
    ).toBe("2");
    const beta = container.querySelector('[data-watch-streak-channel="beta"]')!;
    expect(beta.querySelector(`[data-day="${day(-1)}"]`)?.getAttribute("data-outcome")).toBe(
      "missed",
    );
    expect(
      beta.querySelector("[data-watch-streak-run]")?.getAttribute("data-watch-streak-run"),
    ).toBe("1");
  });

  it("explains an empty history", () => {
    const container = mount(undefined);
    expect(container.textContent).toContain("watchStreakHistoryEmpty");
  });

  describe("the order of the channel strips", () => {
    const strips = (container: HTMLElement) =>
      [...container.querySelectorAll("[data-watch-streak-channel]")].map((strip) =>
        strip.getAttribute("data-watch-streak-channel"),
      );
    const history: WatchStreakHistory = {
      alpha: { [day(-2)]: "credited", [day(-1)]: "credited" },
      Charlie: { [day(-1)]: "credited" },
      beta: { [day(-3)]: "credited", [day(-1)]: "missed" },
      zed: { [day(-3)]: "credited", [day(-2)]: "credited", [day(-1)]: "credited" },
    };

    it("puts the longest run first, a tie by name whatever its case", () => {
      const container = mount(history);
      expect(strips(container)).toEqual(["zed", "alpha", "beta", "Charlie"]);
      expect(
        container
          .querySelector('[data-watch-streak-strip-sort="run"]')
          ?.getAttribute("aria-pressed"),
      ).toBe("true");
    });

    it("sorts by name once A–Z is picked, and back", () => {
      const container = mount(history);
      act(() =>
        container.querySelector<HTMLElement>('[data-watch-streak-strip-sort="name"]')!.click(),
      );
      expect(strips(container)).toEqual(["alpha", "beta", "Charlie", "zed"]);
      act(() =>
        container.querySelector<HTMLElement>('[data-watch-streak-strip-sort="run"]')!.click(),
      );
      expect(strips(container)).toEqual(["zed", "alpha", "beta", "Charlie"]);
    });

    describe("kept between popup opens", () => {
      // A host whose store answers with `saved`; `save` decides when a write lands.
      function host(saved: unknown, save: () => Promise<void> = async () => undefined) {
        const getStorage = vi.fn(async () =>
          saved === undefined ? {} : { [WATCH_STREAK_HISTORY_SORT_KEY]: saved },
        );
        const setStorage = vi.fn(save);
        return {
          getStorage,
          setStorage,
          adapter: { getStorage, setStorage } as unknown as PopupAdapter,
        };
      }
      const pick = (container: HTMLElement, sort: string) =>
        act(() =>
          container.querySelector<HTMLElement>(`[data-watch-streak-strip-sort="${sort}"]`)!.click(),
        );

      it("opens on the saved order and saves a new one", async () => {
        const { adapter, getStorage, setStorage } = host("name");
        const container = mount(history, { adapter, preview: false });
        await act(async () => {});
        expect(getStorage).toHaveBeenCalledWith(WATCH_STREAK_HISTORY_SORT_KEY);
        expect(strips(container)).toEqual(["alpha", "beta", "Charlie", "zed"]);
        pick(container, "run");
        expect(strips(container)).toEqual(["zed", "alpha", "beta", "Charlie"]);
        expect(setStorage).toHaveBeenCalledWith({ [WATCH_STREAK_HISTORY_SORT_KEY]: "run" });
      });

      it("keeps a change on a card mounted again before the save lands", async () => {
        const { adapter } = host("run", () => new Promise<void>(() => {}));
        let container = mount(history, { adapter, preview: false });
        await act(async () => {});
        pick(container, "name");
        act(() => root?.unmount());
        container = mount(history, { adapter, preview: false });
        await act(async () => {});
        expect(strips(container)).toEqual(["alpha", "beta", "Charlie", "zed"]);
      });

      it("reads a value it does not know as the default", async () => {
        const { adapter } = host("date");
        const container = mount(history, { adapter, preview: false });
        await act(async () => {});
        expect(strips(container)).toEqual(["zed", "alpha", "beta", "Charlie"]);
      });

      it("neither reads nor saves in a preview", async () => {
        const { adapter, getStorage, setStorage } = host("name");
        const container = mount(history, { adapter, preview: true });
        await act(async () => {});
        expect(strips(container)).toEqual(["zed", "alpha", "beta", "Charlie"]);
        pick(container, "name");
        expect(strips(container)).toEqual(["alpha", "beta", "Charlie", "zed"]);
        expect(getStorage).not.toHaveBeenCalled();
        expect(setStorage).not.toHaveBeenCalled();
      });
    });

    it("offers no order for a single channel", () => {
      const container = mount({ alpha: history.alpha! });
      expect(strips(container)).toEqual(["alpha"]);
      expect(container.querySelector("[data-watch-streak-strip-sort]")).toBeNull();
    });
  });
});
