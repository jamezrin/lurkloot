// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Popup, createDemoPopupAdapter } from "@lurkloot/ui";
import type { RuntimeMessage } from "@lurkloot/shared/messages";
import { secondChannelWatched } from "@lurkloot/shared/secondChannel";
import { DEFAULT_ENGINE_SETTINGS, IDLE_WATCHLIST_LIMIT } from "@lurkloot/shared/settings";
import type { WatchStreakRow } from "@lurkloot/shared/watchStreaks";
import { nextWatchlistStatusExpiry } from "@lurkloot/shared/watchlistStatus";
import { localDayKey, shiftDayKey } from "@lurkloot/shared/watchStreakHistory";
import type {
  ChannelPointsBalances,
  PlatformAuthHealth,
  SchedulerState,
  WatchSession,
  WatchSourceId,
  WatchlistStatusPoll,
} from "@lurkloot/shared/models";
import { I18nContext, PopupRuntimeContext } from "../../ui/src/context";
import { WATCH_STREAK_VIEW_KEY } from "@lurkloot/shared/preferences";
import { IdleWatchlistPanel, channelNameFromInput } from "../../ui/src/idleWatchlist";
import type { PopupAdapter, StreamerItem, TFunction } from "../../ui/src/types";
import {
  streamerItemFromFallback,
  watchlistPointsView,
  withWatchlistPictures,
} from "../../ui/src/viewModels";
import { useWatchlistStatusNow } from "../../ui/src/watchlistStatusClock";
import { useChannelPointsBalanceClock } from "../../ui/src/channelPointsBalanceClock";
import { formatRelative } from "../../ui/src/format";
import { channelPointsBalanceView } from "@lurkloot/shared/channelPointsBalances";

const t: TFunction = (key, substitutions) => {
  const value = Array.isArray(substitutions) ? substitutions.join(", ") : substitutions;
  return value === undefined ? key : `${key}:${value}`;
};

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

const streamer = (name: string): StreamerItem => ({ id: name, name, live: false });

function mount(streamers: StreamerItem[]) {
  document.body.innerHTML = "<div id=app></div>";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.getElementById("app")!;
  const onChange = vi.fn();
  act(() => {
    root = createRoot(container);
    root.render(
      <I18nContext.Provider value={{ t, dir: "ltr", locale: "en" }}>
        <IdleWatchlistPanel platform="twitch" streamers={streamers} onChange={onChange} />
      </I18nContext.Provider>,
    );
  });
  return { container, onChange };
}

function submit(container: Element, value: string): void {
  const input = container.querySelector<HTMLInputElement>("[data-watchlist-input]")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() =>
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
}

describe("watchlist view", () => {
  it("reads a channel from a name, an @name or a channel link", () => {
    expect(channelNameFromInput(" RivalsPilot ")).toBe("rivalspilot");
    expect(channelNameFromInput("@lootforge")).toBe("lootforge");
    expect(channelNameFromInput("https://www.twitch.tv/NightRunLive?sr=a")).toBe("nightrunlive");
    expect(channelNameFromInput("kick.com/xqc")).toBe("xqc");
    expect(channelNameFromInput("https://example.com/xqc")).toBeUndefined();
    expect(channelNameFromInput("   ")).toBeUndefined();
  });

  it("adds a pasted channel link from the field at the top", () => {
    const { container, onChange } = mount([streamer("lootforge")]);

    submit(container, "https://twitch.tv/RivalsPilot");

    expect(onChange).toHaveBeenCalledWith([streamer("lootforge"), streamer("rivalspilot")]);
  });

  it("says a channel is already listed instead of clearing it silently", () => {
    const { container, onChange } = mount([streamer("lootforge")]);

    submit(container, "LootForge");

    expect(onChange).not.toHaveBeenCalled();
    expect(container.querySelector("[data-watchlist-notice]")?.textContent).toBe(
      "watchlistDuplicate:lootforge",
    );
    expect(container.querySelector<HTMLInputElement>("[data-watchlist-input]")?.value).toBe(
      "LootForge",
    );
  });

  it("finds a listed channel by its login even when it shows a display name", () => {
    const { container, onChange } = mount([{ id: "lootforge", name: "루트포지", live: true }]);

    submit(container, "LootForge");

    expect(onChange).not.toHaveBeenCalled();
    expect(container.querySelector("[data-watchlist-notice]")?.textContent).toBe(
      "watchlistDuplicate:lootforge",
    );
  });

  it("closes the field and says why once the list is full", () => {
    const full = Array.from({ length: IDLE_WATCHLIST_LIMIT }, (_, index) =>
      streamer(`channel${index}`),
    );
    const { container } = mount(full);

    const input = container.querySelector<HTMLInputElement>("[data-watchlist-input]")!;
    expect(input.disabled).toBe(true);
    expect(input.placeholder).toBe(`watchlistFull:${IDLE_WATCHLIST_LIMIT}`);
    expect(container.querySelector("[data-watchlist-count]")?.textContent).toBe(
      `${IDLE_WATCHLIST_LIMIT}/${IDLE_WATCHLIST_LIMIT}`,
    );
  });
});

describe("watchlist watch-streak controls (#897)", () => {
  function mountStreaks(
    streaks: Parameters<typeof IdleWatchlistPanel>[0]["streaks"],
    platform: "twitch" | "kick" = "twitch",
    watchOrder?: WatchSourceId[],
    {
      cards = false,
      streamers = [streamer("alpha"), streamer("beta")],
      blockedChannels,
    }: { cards?: boolean; streamers?: StreamerItem[]; blockedChannels?: string[] } = {},
  ) {
    document.body.innerHTML = "<div id=app></div>";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.getElementById("app")!;
    act(() => {
      root = createRoot(container);
      root.render(
        <I18nContext.Provider value={{ t, dir: "ltr", locale: "en" }}>
          <IdleWatchlistPanel
            platform={platform}
            streamers={streamers}
            cards={cards}
            onChange={vi.fn()}
            streaks={streaks}
            blockedChannels={blockedChannels}
            watchOrder={watchOrder}
            onChangeOrder={watchOrder ? vi.fn() : undefined}
          />
        </I18nContext.Provider>,
      );
    });
    return container;
  }

  function showStreaks(container: HTMLElement): void {
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-watchlist-tab="streaks"]')!.click(),
    );
  }

  type Streaks = NonNullable<Parameters<typeof IdleWatchlistPanel>[0]["streaks"]>;
  const row = (login: string, overrides: Partial<WatchStreakRow> = {}): WatchStreakRow => ({
    login,
    count: 4,
    kept: false,
    blocked: false,
    status: "due",
    ...overrides,
  });
  // Rows and flames follow the choice, as the popup builds them.
  function streaks(
    { rows, ...overrides }: Partial<Streaks> = {},
    choice: Partial<Streaks["choice"]> = {},
  ): Streaks {
    return {
      choice: {
        watchStreakDefault: "picked",
        watchStreakChannels: [],
        watchStreakIgnoredChannels: [],
        watchlistChannels: ["alpha", "beta"],
        ...choice,
      },
      rows,
      onToggle: vi.fn(),
      onDefaultChange: vi.fn(),
      ...overrides,
    };
  }
  const flames = (container: Element) =>
    [...container.querySelectorAll("[data-watchlist-streak-toggle]")].map((button) =>
      button.getAttribute("aria-checked"),
    );

  it("marks a blocked channel on both tabs, with no flame to press", () => {
    const given = streaks(
      { rows: [row("alpha", { blocked: true }), row("beta")] },
      { excludedChannels: ["alpha"] },
    );
    const container = mountStreaks(given, "twitch", undefined, { blockedChannels: ["Alpha"] });
    const blockedRows = () =>
      [...container.querySelectorAll("[data-channel-blocked]")].map((pill) =>
        pill.getAttribute("aria-label"),
      );
    expect(blockedRows()).toEqual(["blockedChannelHint"]);
    expect(container.textContent).toContain("blockedChannel");
    expect(flames(container)).toEqual(["false"]);

    showStreaks(container);
    expect(blockedRows()).toEqual(["blockedChannelHint"]);
    expect(
      container.querySelector('[data-watch-streak-row="alpha"] [data-watchlist-streak-toggle]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-watch-streak-row="beta"] [data-watchlist-streak-toggle]'),
    ).not.toBeNull();
  });

  it("marks a channel that is blocked under its other name", () => {
    const streamers = [
      { ...streamer("better_voice"), aliases: ["better-voice"] },
      streamer("beta"),
    ];
    const container = mountStreaks(streaks(), "kick", undefined, {
      streamers,
      blockedChannels: ["better-voice"],
    });
    expect(container.querySelectorAll("[data-channel-blocked]")).toHaveLength(1);
  });

  it("says quietly which channel is also being watched, unless it is blocked", () => {
    const also = [{ ...streamer("alpha"), live: true, alsoWatched: true }, streamer("beta")];
    const shown = (options: Parameters<typeof mountStreaks>[3]) =>
      [
        ...mountStreaks(streaks(), "twitch", undefined, options).querySelectorAll(
          "[data-also-watching]",
        ),
      ].map((pill) => [pill.getAttribute("aria-label"), pill.textContent]);
    expect(shown({ streamers: also })).toEqual([
      ["watchlistAlsoWatchingHint", "watchlistAlsoWatching"],
    ]);
    expect(shown({ streamers: also, blockedChannels: ["alpha"] })).toEqual([]);
  });

  it("marks a channel with channel points off on both tabs, flame and all", () => {
    const container = mountStreaks(
      streaks({
        rows: [{ ...row("alpha", { count: 0 }), pointsOff: true }, row("beta")],
        // Days credited before it turned points off do not make it "bonus still earned".
        history: { alpha: { "2026-12-10": "credited", "2026-12-11": "credited" } },
      }),
      "twitch",
      undefined,
      { streamers: [{ ...streamer("alpha"), pointsOff: true }, streamer("beta")] },
    );
    const pointsOff = () =>
      [...container.querySelectorAll("[data-channel-points-off]")].map((pill) =>
        pill.getAttribute("aria-label"),
      );
    expect(pointsOff()).toEqual(["channelPointsOffHint"]);
    expect(container.textContent).toContain("channelPointsOff");
    // It still earns nothing, but the channel stays the user's to keep.
    expect(flames(container)).toEqual(["false", "false"]);

    showStreaks(container);
    expect(pointsOff()).toEqual(["channelPointsOffHint"]);
    expect(
      container.querySelector('[data-watch-streak-row="alpha"] [data-channel-points-off]'),
    ).not.toBeNull();
    expect(container.querySelector("[data-watch-streaks-off]")).toBeNull();
    // Nothing is kept there, so the row says so instead of a status.
    const alpha = container.querySelector('[data-watch-streak-row="alpha"]')!;
    expect(alpha.querySelector("[data-watch-streaks-not-possible]")?.textContent).toBe(
      "watchStreaksNotPossible",
    );
    expect(alpha.querySelector("[data-watch-streak-status]")).toBeNull();
    expect(
      container.querySelector('[data-watch-streak-row="beta"] [data-watch-streak-status]'),
    ).not.toBeNull();
  });

  it("offers a labelled switch per row on the Channels tab", () => {
    const given = streaks(
      { rows: [row("beta", { kept: true })] },
      { watchStreakChannels: ["beta"] },
    );
    const container = mountStreaks(given);
    const switches = [
      ...container.querySelectorAll<HTMLButtonElement>("[data-watchlist-streak-toggle]"),
    ];
    expect(switches.map((button) => button.getAttribute("role"))).toEqual(["switch", "switch"]);
    expect(flames(container)).toEqual(["false", "true"]);
    expect(switches[0]!.getAttribute("aria-label")).toBe("watchlistStreakToggle:alpha");
    // Statuses and the setting live on the Streaks tab.
    expect(container.querySelector("[data-watch-streak-status]")).toBeNull();
    expect(container.querySelector("[data-watch-streak-default]")).toBeNull();

    act(() => switches[0]!.click());
    act(() => switches[1]!.click());
    expect(vi.mocked(given.onToggle).mock.calls).toEqual([
      ["alpha", true],
      ["beta", false],
    ]);
  });

  it.each([
    ["picked", ["false", "false"]],
    ["watchlist", ["true", "true"]],
    ["all", ["true", "true"]],
  ] as const)("shows each flame as the engine reads it: %s", (watchStreakDefault, expected) => {
    expect(flames(mountStreaks(streaks({}, { watchStreakDefault })))).toEqual(expected);
  });

  it("lists the rows it is given with their count, status and flame", () => {
    const given = streaks({
      rows: [
        row("alpha", { displayName: "Alpha", count: 74, kept: true, status: "keeping" }),
        row("other", { count: 9, status: "counted" }),
        row("beta", { count: 0, status: "offline" }),
      ],
    });
    const container = mountStreaks(given);
    showStreaks(container);
    expect(container.querySelector("[data-watchlist-input]")).toBeNull();
    expect(container.querySelector("[data-watchlist-count]")).toBeNull();
    const rows = [...container.querySelectorAll("[data-watch-streak-row]")];
    expect(rows.map((item) => item.getAttribute("data-watch-streak-row"))).toEqual([
      "alpha",
      "other",
      "beta",
    ]);
    expect(rows.map((item) => item.textContent)).toEqual([
      expect.stringContaining("watchStreakCount:74"),
      expect.stringContaining("watchStreakCount:9"),
      expect.stringContaining("watchStreakNew"),
    ]);
    expect(
      rows.map((item) =>
        item.querySelector("[data-watch-streak-status]")?.getAttribute("data-watch-streak-status"),
      ),
    ).toEqual(["keeping", "counted", "offline"]);
    expect(flames(container)).toEqual(["true", "false", "false"]);

    act(() => rows[1]!.querySelector<HTMLButtonElement>("[data-watchlist-streak-toggle]")!.click());
    expect(given.onToggle).toHaveBeenCalledWith("other", true);
  });

  describe("only followed channels, and the order", () => {
    const listed = () =>
      streaks({
        rows: [
          row("alpha", { count: 3, followed: true }),
          row("other", { count: 80, followed: false }),
          row("beta", { count: 12 }),
          row("gamma", { count: 40, followed: true }),
        ],
      });
    const shown = (container: Element) =>
      [...container.querySelectorAll("[data-watch-streak-row]")].map((item) =>
        item.getAttribute("data-watch-streak-row"),
      );
    const followedOnly = (container: Element) =>
      container.querySelector<HTMLButtonElement>("[data-watch-streaks-followed-only]")!;
    const sortBy = (container: Element, sort: "due" | "count") =>
      act(() =>
        container.querySelector<HTMLButtonElement>(`[data-watch-streaks-sort="${sort}"]`)!.click(),
      );

    it("shows every channel in the rows' order until asked otherwise", () => {
      const container = mountStreaks(listed());
      showStreaks(container);
      expect(shown(container)).toEqual(["alpha", "other", "beta", "gamma"]);
      expect(followedOnly(container).getAttribute("aria-checked")).toBe("false");
      expect(followedOnly(container).textContent).toBe("watchStreaksFollowedOnly");
    });

    it("keeps only channels known to be followed, and orders by the highest streak", () => {
      const container = mountStreaks(listed());
      showStreaks(container);

      act(() => followedOnly(container).click());
      expect(shown(container)).toEqual(["alpha", "gamma"]);
      sortBy(container, "count");
      expect(shown(container)).toEqual(["gamma", "alpha"]);
      act(() => followedOnly(container).click());
      expect(shown(container)).toEqual(["other", "gamma", "beta", "alpha"]);
      sortBy(container, "due");
      expect(shown(container)).toEqual(["alpha", "other", "beta", "gamma"]);
    });

    it("says when none is followed, or that follows are not known yet", () => {
      const none = mountStreaks(streaks({ rows: [row("alpha", { followed: false })] }));
      showStreaks(none);
      act(() => followedOnly(none).click());
      expect(none.querySelector("[data-watch-streak-rows]")).toBeNull();
      expect(none.querySelector("[data-watch-streaks-none-followed]")?.textContent).toBe(
        "watchStreaksNoneFollowed",
      );
      // The setting and the filter stay, so it can be turned off again.
      expect(followedOnly(none)).not.toBeNull();
      act(() => root?.unmount());

      const unknown = mountStreaks(streaks({ rows: [row("alpha"), row("beta")] }));
      showStreaks(unknown);
      act(() => followedOnly(unknown).click());
      expect(unknown.querySelector("[data-watch-streaks-none-followed]")?.textContent).toBe(
        "watchStreaksFollowsUnknown",
      );
      act(() => root?.unmount());

      // One known not followed, one unknown: the unknown one may be followed,
      // so the list cannot say none is.
      const mixed = mountStreaks(
        streaks({ rows: [row("alpha", { followed: false }), row("beta")] }),
      );
      showStreaks(mixed);
      act(() => followedOnly(mixed).click());
      expect(mixed.querySelector("[data-watch-streaks-none-followed]")?.textContent).toBe(
        "watchStreaksFollowsUnknown",
      );
    });

    it("keeps the filters above the scrolling rows when side by side", () => {
      const container = mountStreaks(listed(), "twitch", undefined, { cards: true });
      const card = container.querySelector('[data-watchlist-section="streaks"]')!;
      // Once, in the card's header with the setting, not in the scrolling body.
      expect(card.querySelectorAll("[data-watch-streaks-controls]")).toHaveLength(1);
      expect(card.querySelector("[data-card-lead] [data-watch-streaks-controls]")).not.toBeNull();
      expect(card.querySelector("[data-scroll-panel] [data-watch-streaks-controls]")).toBeNull();

      // They still filter and order the rows below them.
      act(() => followedOnly(card).click());
      expect(shown(card)).toEqual(["alpha", "gamma"]);
      sortBy(card, "count");
      expect(shown(card)).toEqual(["gamma", "alpha"]);
    });

    it("keeps the filters out of the header until there are rows to filter", () => {
      const card = mountStreaks(streaks({ rows: [] }), "twitch", undefined, {
        cards: true,
      }).querySelector('[data-watchlist-section="streaks"]')!;
      expect(card.querySelector("[data-watch-streak-default]")).not.toBeNull();
      expect(card.querySelector("[data-watch-streaks-controls]")).toBeNull();
    });

    it("keeps the choice with the host's UI preferences", async () => {
      const getStorage = vi.fn(async () => ({
        [WATCH_STREAK_VIEW_KEY]: { followedOnly: true, sort: "count", future: 1 },
      }));
      const patchStorage = vi.fn(async () => undefined);
      const adapter = { getStorage, patchStorage } as unknown as PopupAdapter;
      document.body.innerHTML = "<div id=app></div>";
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const container = document.getElementById("app")!;
      act(() => {
        root = createRoot(container);
        root.render(
          <PopupRuntimeContext.Provider value={{ adapter, preview: false }}>
            <I18nContext.Provider value={{ t, dir: "ltr", locale: "en" }}>
              <IdleWatchlistPanel
                platform="twitch"
                streamers={[streamer("alpha"), streamer("beta")]}
                onChange={vi.fn()}
                streaks={listed()}
              />
            </I18nContext.Provider>
          </PopupRuntimeContext.Provider>,
        );
      });
      showStreaks(container);
      await act(async () => {});

      expect(getStorage).toHaveBeenCalledWith(WATCH_STREAK_VIEW_KEY);
      expect(shown(container)).toEqual(["gamma", "alpha"]);

      act(() => followedOnly(container).click());
      sortBy(container, "due");
      expect(patchStorage.mock.calls).toEqual([
        [WATCH_STREAK_VIEW_KEY, { followedOnly: false }],
        [WATCH_STREAK_VIEW_KEY, { sort: "due" }],
      ]);
      expect(shown(container)).toEqual(["alpha", "other", "beta", "gamma"]);
    });

    // The host answers with the old value until a save lands. The narrow
    // popup's tab switch mounts the Streaks tab again, and it must show the
    // choice just made, not read back the stale one and keep it.
    it("keeps a choice whose save has not landed when the tab mounts again", async () => {
      const getStorage = vi.fn(async (_keys?: string | string[]) => ({
        [WATCH_STREAK_VIEW_KEY]: { sort: "count" },
      }));
      const patchStorage = vi.fn(() => new Promise<void>(() => {}));
      const adapter = { getStorage, patchStorage } as unknown as PopupAdapter;
      document.body.innerHTML = "<div id=app></div>";
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const container = document.getElementById("app")!;
      const mountWithHost = async () => {
        act(() => {
          root = createRoot(container);
          root.render(
            <PopupRuntimeContext.Provider value={{ adapter, preview: false }}>
              <I18nContext.Provider value={{ t, dir: "ltr", locale: "en" }}>
                <IdleWatchlistPanel
                  platform="twitch"
                  streamers={[streamer("alpha"), streamer("beta")]}
                  onChange={vi.fn()}
                  streaks={listed()}
                />
              </I18nContext.Provider>
            </PopupRuntimeContext.Provider>,
          );
        });
        showStreaks(container);
        await act(async () => {});
      };

      await mountWithHost();
      expect(shown(container)).toEqual(["other", "gamma", "beta", "alpha"]);
      sortBy(container, "due");
      act(() => root?.unmount());

      await mountWithHost();
      // Once per mount. Other cards on the page read keys of their own.
      expect(getStorage.mock.calls.filter(([key]) => key === WATCH_STREAK_VIEW_KEY)).toHaveLength(
        2,
      );
      expect(shown(container)).toEqual(["alpha", "other", "beta", "gamma"]);
      expect(
        container.querySelector(`[data-watch-streaks-sort="due"]`)?.getAttribute("aria-pressed"),
      ).toBe("true");
    });
  });

  it("says a channel has streaks off when the tracker credits days Twitch never counts", () => {
    const daysAgo = (days: number) => shiftDayKey(localDayKey(Date.now()), -days);
    const container = mountStreaks(
      streaks({
        rows: [
          row("alpha", { count: 0, status: "counted" }),
          row("beta", { count: 0, status: "offline" }),
        ],
        // Recent days: an old credit does not tell.
        history: {
          alpha: { [daysAgo(2)]: "credited", [daysAgo(1)]: "credited" },
          beta: { [daysAgo(1)]: "credited" },
        },
      }),
    );
    showStreaks(container);
    const subtitle = (login: string) =>
      container.querySelector(`[data-watch-streak-row="${login}"]`)!;
    expect(subtitle("alpha").querySelector("[data-watch-streaks-off]")?.textContent).toBe(
      "watchStreaksOff",
    );
    // One credited day is not enough to tell.
    expect(subtitle("beta").querySelector("[data-watch-streaks-off]")).toBeNull();
    expect(subtitle("beta").textContent).toContain("watchStreakNew");
  });

  it("shows and changes the default on the Streaks tab", () => {
    const given = streaks({ rows: [] }, { watchStreakDefault: "watchlist" });
    const container = mountStreaks(given);
    showStreaks(container);
    const options = [
      ...container.querySelectorAll<HTMLButtonElement>("[data-watch-streak-default-option]"),
    ];
    expect(options.map((option) => option.getAttribute("aria-pressed"))).toEqual([
      "false",
      "true",
      "false",
    ]);
    act(() => options[2]!.click());
    expect(given.onDefaultChange).toHaveBeenCalledWith("all");
  });

  it("says streaks are unavailable without a list, and keeps the setting", () => {
    const container = mountStreaks(streaks());
    showStreaks(container);
    expect(container.querySelector("[data-watch-streaks-unavailable]")).not.toBeNull();
    expect(container.querySelector("[data-watch-streak-rows]")).toBeNull();
    expect(container.querySelector("[data-watch-streak-default]")).not.toBeNull();
  });

  it("scrolls a long list by itself, under the setting", () => {
    const rows = Array.from({ length: 100 }, (_, index) => row(`channel${index}`));
    const container = mountStreaks(streaks({ rows }));
    showStreaks(container);
    const list = container.querySelector("[data-watch-streak-rows]")!;
    expect(list.children).toHaveLength(100);
    expect(list.className).toContain("overflow-y-auto");
    expect(list.querySelector("[data-watch-streak-default]")).toBeNull();
  });

  it("shows the history for any listed channel, even with every flame off", () => {
    const container = mountStreaks(streaks({ rows: [row("alpha", { kept: false })] }));
    showStreaks(container);
    expect(container.querySelector("[data-watch-streak-history]")).not.toBeNull();
  });

  it("asks for a channel when the account has no streaks", () => {
    const container = mountStreaks(streaks({ rows: [] }));
    showStreaks(container);
    expect(container.querySelector("[data-watch-streak-history]")).toBeNull();
    expect(container.textContent).toContain("watchStreaksEmpty");
    act(() =>
      container.querySelector<HTMLButtonElement>("[data-watch-streaks-show-channels]")!.click(),
    );
    expect(container.querySelector("[data-watchlist-input]")).not.toBeNull();
  });

  it("offers no streak controls or tabs without streak support", () => {
    const container = mountStreaks(undefined, "kick");
    expect(container.querySelector("[data-watchlist-tab]")).toBeNull();
    expect(container.querySelector("[data-watchlist-streak-toggle]")).toBeNull();
  });

  it("reads no streak view preference without streak support", async () => {
    const getStorage = vi.fn(async () => ({}));
    const adapter = { getStorage, patchStorage: vi.fn() } as unknown as PopupAdapter;
    document.body.innerHTML = "<div id=app></div>";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    act(() => {
      root = createRoot(document.getElementById("app")!);
      root.render(
        <PopupRuntimeContext.Provider value={{ adapter, preview: false }}>
          <I18nContext.Provider value={{ t, dir: "ltr", locale: "en" }}>
            <IdleWatchlistPanel
              platform="kick"
              streamers={[streamer("alpha")]}
              onChange={vi.fn()}
            />
          </I18nContext.Provider>
        </PopupRuntimeContext.Provider>,
      );
    });
    await act(async () => {});
    expect(getStorage).not.toHaveBeenCalledWith(WATCH_STREAK_VIEW_KEY);
  });

  it("shows the channels and the streaks together, with no tabs, side by side", () => {
    const container = mountStreaks(
      streaks({ rows: [row("beta", { kept: true })] }),
      "twitch",
      undefined,
      { cards: true },
    );
    expect(container.querySelector("[data-watchlist-tab]")).toBeNull();
    const channels = container.querySelector('[data-watchlist-section="channels"]')!;
    const card = container.querySelector('[data-watchlist-section="streaks"]')!;
    expect(channels.querySelector("[data-watchlist-input]")).not.toBeNull();
    expect(channels.querySelector("[data-watchlist-count]")?.textContent).toBe(
      `2/${IDLE_WATCHLIST_LIMIT}`,
    );
    expect(card.querySelector('[data-watch-streak-row="beta"]')).not.toBeNull();
    // The setting stays in view above the scrolling rows, once.
    expect(card.querySelectorAll("[data-watch-streak-default]")).toHaveLength(1);
    expect(card.querySelector("[data-scroll-panel] [data-watch-streak-default]")).toBeNull();
    // Each card scrolls on its own: the channels, the streaks, and the history.
    expect(container.querySelectorAll("[data-scroll-panel]")).toHaveLength(3);
  });

  describe("the history in a card of its own when side by side", () => {
    const sideBySide = (given: Streaks) =>
      mountStreaks(given, "twitch", undefined, { cards: true });

    it("puts the history in its own card under the streaks, named once", () => {
      const container = sideBySide(streaks({ rows: [row("beta")] }));
      const column = container.querySelector("[data-watchlist-streaks-column]")!;
      const cards = [...column.children].map((card) => card.getAttribute("data-watchlist-section"));
      expect(cards).toEqual(["streaks", "history"]);
      const streaksCard = column.querySelector('[data-watchlist-section="streaks"]')!;
      const historyCard = column.querySelector('[data-watchlist-section="history"]')!;
      expect(streaksCard.querySelector("[data-watch-streak-history]")).toBeNull();
      expect(
        historyCard.querySelector("[data-scroll-panel] [data-watch-streak-history]"),
      ).not.toBeNull();
      // The card's header names it, so the history does not name itself again.
      expect(historyCard.querySelector("header")?.textContent).toBe("watchStreakHistoryTitle");
      expect(historyCard.textContent?.match(/watchStreakHistoryTitle/g)).toHaveLength(1);
    });

    it("keeps room for each body, and scrolls the column when the window is too short for both", () => {
      const container = sideBySide(streaks({ rows: [row("beta")] }));
      const column = container.querySelector<HTMLElement>("[data-watchlist-streaks-column]")!;
      expect(column.className).toContain("overflow-y-auto");
      const classes = (section: string) =>
        column.querySelector(`[data-watchlist-section="${section}"]`)!.className.split(" ");
      expect(classes("streaks")).toContain("min-h-48");
      expect(classes("history")).toEqual(expect.arrayContaining(["min-h-32", "max-h-[50%]"]));
    });

    it("lets the streaks card's body be the rows' only scroll", () => {
      const rows = Array.from({ length: 40 }, (_, index) => row(`channel${index}`));
      const container = sideBySide(streaks({ rows }));
      const tab = container.querySelector("[data-watch-streaks-tab]")!;
      expect(tab.className).toContain("[&_[data-watch-streak-rows]]:max-h-none");
      // Under the tabs, the rows still scroll by themselves above the history.
      act(() => root?.unmount());
      const tabbed = mountStreaks(streaks({ rows }));
      showStreaks(tabbed);
      expect(tabbed.querySelector("[data-watch-streaks-tab]")!.className).not.toContain(
        "max-h-none",
      );
      expect(
        tabbed.querySelector("[data-watch-streaks-tab] [data-watch-streak-history]"),
      ).not.toBeNull();
    });

    it("has no history card while there is nothing to show, and the prompt fills the streaks", () => {
      const container = sideBySide(streaks({ rows: [] }));
      expect(container.querySelector('[data-watchlist-section="history"]')).toBeNull();
      expect(container.querySelector("[data-watch-streaks-show-channels]")).not.toBeNull();
    });

    it("keeps the history card for past days even when no channel has a streak now", () => {
      const container = sideBySide(
        streaks({ rows: [], history: { alpha: { "2026-12-01": "credited" } } }),
      );
      expect(container.querySelector('[data-watchlist-section="history"]')).not.toBeNull();
      // The streaks card asks for a channel; the days stay in their own card.
      const streaksCard = container.querySelector('[data-watchlist-section="streaks"]')!;
      expect(streaksCard.querySelector("[data-watch-streaks-show-channels]")).not.toBeNull();
      expect(streaksCard.querySelector("[data-watch-streak-history]")).toBeNull();
    });
  });

  it("sends Add channels to the field beside it when side by side", () => {
    const container = mountStreaks(streaks({ rows: [] }), "twitch", undefined, {
      cards: true,
      streamers: [],
    });
    act(() =>
      container.querySelector<HTMLButtonElement>("[data-watch-streaks-show-channels]")!.click(),
    );
    expect(document.activeElement).toBe(container.querySelector("[data-watchlist-input]"));
  });

  it("keeps the add field and the watch order out of the scrolling list", () => {
    const container = mountStreaks(undefined, "kick", ["drops", "watchlist"], { cards: true });
    const list = container.querySelector(
      '[data-watchlist-section="channels"] [data-scroll-panel]',
    )!;
    expect(list.textContent).toContain("alpha");
    expect(list.textContent).not.toContain("watchlistOrderTitle");
    expect(list.querySelector("[data-watchlist-input]")).toBeNull();
    expect(list.querySelector("[data-watch-source-place]")).toBeNull();
  });

  it.each([true, false])("asks for a first channel when the list is empty (cards: %s)", (cards) => {
    const container = mountStreaks(undefined, "kick", undefined, { cards, streamers: [] });
    expect(container.textContent).toContain("noWatchlist");
    expect(container.textContent).not.toContain("watchlistOrderTitle");
    act(() => container.querySelector<HTMLButtonElement>("[data-watchlist-empty-add]")!.click());
    expect(document.activeElement).toBe(container.querySelector("[data-watchlist-input]"));
  });

  it("keeps the same Channels card without streak support", () => {
    const order: WatchSourceId[] = ["drops", "watchlist"];
    const card = (container: HTMLElement) => {
      const channels = container.querySelector('[data-watchlist-section="channels"]')!;
      return {
        page: container.querySelector("[data-watchlist-page]")!.className,
        card: channels.className,
        header: channels.querySelector("header")!.textContent,
        place: channels.querySelector("[data-watch-source-place]")!.innerHTML,
      };
    };
    const twitch = card(mountStreaks(streaks(), "twitch", order, { cards: true }));
    act(() => root?.unmount());
    const container = mountStreaks(undefined, "kick", order, { cards: true });
    expect(card(container)).toEqual(twitch);
    expect(container.querySelector('[data-watchlist-section="streaks"]')).toBeNull();
  });
});

describe("watchlist rows from the Watchlist status (#1124)", () => {
  const POLL_NOW = Date.parse("2026-12-05T12:01:00.000Z");
  const idle = { platform: "kick", status: "idle" } as WatchSession;
  const poll: WatchlistStatusPoll = {
    lastCheckedAt: "2026-12-05T12:00:00.000Z",
    channels: {
      dano: {
        checkedAt: "2026-12-05T12:00:00.000Z",
        fetchedAt: "2026-12-05T12:00:00.000Z",
        status: { live: true, categoryName: "Just Chatting", viewerCount: 1200 },
      },
      quiet: {
        checkedAt: "2026-12-05T12:00:00.000Z",
        fetchedAt: "2026-12-05T12:00:00.000Z",
        status: { live: false },
      },
      unknown: { checkedAt: "2026-12-05T12:00:00.000Z" },
    },
  };

  it("marks a live channel live even when it is not the one being watched", () => {
    expect(streamerItemFromFallback("Dano", idle, t, poll, POLL_NOW)).toEqual({
      id: "Dano",
      name: "Dano",
      live: true,
      subtitle: "Just Chatting",
      viewers: 1200,
    });
  });

  it("marks the channel watched beside the farmed one only while it is live", () => {
    const item = (name: string, also?: string, now = POLL_NOW) =>
      streamerItemFromFallback(name, idle, t, poll, now, also);
    expect(item("Dano", "dano")).toMatchObject({ live: true, alsoWatched: true });
    expect(item("Dano", "quiet")).not.toHaveProperty("alsoWatched");
    expect(item("Dano")).not.toHaveProperty("alsoWatched");
    expect(item("quiet", "quiet")).not.toHaveProperty("alsoWatched");
  });

  // #1509: a mistyped name looked like a channel that is never live.
  it("says that the platform has no channel with a name, while that answer is fresh", () => {
    const answers: WatchlistStatusPoll = {
      ...poll,
      channels: { typo: { ...poll.channels.quiet!, status: { live: false, notFound: true } } },
    };
    expect(streamerItemFromFallback("typo", idle, t, answers, POLL_NOW)).toMatchObject({
      live: false,
      notFound: true,
    });
    const later = POLL_NOW + 10 * 60_000;
    expect(streamerItemFromFallback("typo", idle, t, answers, later)).not.toHaveProperty(
      "notFound",
    );
    expect(nextWatchlistStatusExpiry(answers, POLL_NOW)).toBe(
      Date.parse("2026-12-05T12:10:00.000Z"),
    );
  });

  it("labels a row without a channel, and links each row to the channel's own page", () => {
    const { container } = mount([
      { ...streamer("typo"), notFound: true },
      { ...streamer("better_voice"), url: "https://kick.com/better-voice" },
      streamer("quiet"),
    ]);
    const pills = [...container.querySelectorAll("[data-channel-not-found]")];
    expect(pills.map((pill) => [pill.getAttribute("aria-label"), pill.textContent])).toEqual([
      ["watchlistNotFoundHint", "watchlistNotFound"],
    ]);
    expect([...container.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual([
      "https://kick.com/better-voice",
      "https://www.twitch.tv/quiet",
    ]);
  });

  it("knows the channel's other names from its last answer, and from the watch", () => {
    const aliases = ["better-voice"];
    const answers: WatchlistStatusPoll = {
      ...poll,
      channels: { better_voice: { ...poll.channels.quiet!, status: { live: false, aliases } } },
    };
    const channel = {
      platform: "kick" as const,
      username: "better_voice",
      aliases,
      url: "https://kick.com/better-voice",
    };
    const watching = { ...idle, status: "watching" as const, channel };
    for (const [session, status] of [
      [idle, answers],
      [watching, undefined],
    ] as const)
      expect(streamerItemFromFallback("better_voice", session, t, status, POLL_NOW)).toMatchObject({
        aliases,
      });
  });

  it("links to the page the platform named, and only an https one", () => {
    const item = (url: string) =>
      streamerItemFromFallback(
        "better_voice",
        idle,
        t,
        {
          ...poll,
          channels: { better_voice: { ...poll.channels.quiet!, status: { live: false, url } } },
        },
        POLL_NOW,
      );
    expect(item("https://kick.com/better-voice").url).toBe("https://kick.com/better-voice");
    expect(item("javascript:alert(1)")).not.toHaveProperty("url");
  });

  it("says a channel has channel points off whatever the age of the answer", () => {
    const pointsPoll: WatchlistStatusPoll = {
      ...poll,
      channels: {
        ...poll.channels,
        dano: { ...poll.channels.dano!, pointsEnabled: false },
        quiet: { ...poll.channels.quiet!, pointsEnabled: true },
      },
    };
    const later = POLL_NOW + 60 * 60_000;
    expect(streamerItemFromFallback("Dano", idle, t, pointsPoll, later)).toMatchObject({
      live: false,
      pointsOff: true,
    });
    expect(streamerItemFromFallback("quiet", idle, t, pointsPoll, POLL_NOW)).not.toHaveProperty(
      "pointsOff",
    );
    expect(streamerItemFromFallback("unknown", idle, t, pointsPoll, POLL_NOW)).not.toHaveProperty(
      "pointsOff",
    );
  });

  it("shows no badge for an offline channel or one the platform did not answer for", () => {
    for (const name of ["quiet", "unknown", "never-read"]) {
      expect(streamerItemFromFallback(name, idle, t, poll, POLL_NOW)).toMatchObject({
        live: false,
      });
    }
  });

  it("says a channel nobody has asked about yet is being checked, not offline", () => {
    const subtitle = (name: string, answers: WatchlistStatusPoll | undefined, platformOn = true) =>
      streamerItemFromFallback(name, idle, t, answers, POLL_NOW, undefined, undefined, platformOn)
        .subtitle;
    expect(subtitle("never-read", poll)).toBe("automationChecking");
    // The first channel of a Watchlist nothing has read yet.
    expect(subtitle("never-read", undefined)).toBe("automationChecking");
    // Asked about: offline, answered or not.
    expect(subtitle("quiet", poll)).toBe("watchlistChannel");
    expect(subtitle("unknown", poll)).toBe("watchlistChannel");
    // Nobody asks while the platform is off, so nothing is being checked.
    expect(subtitle("never-read", poll, false)).toBeUndefined();
    expect(subtitle("quiet", poll, false)).toBe("watchlistChannel");
  });

  it("shows no badge for an answer too old to trust, such as one left by a platform turned off", () => {
    const now = Date.parse("2026-12-05T12:00:00.000Z");
    expect(streamerItemFromFallback("dano", idle, t, poll, now + 9 * 60_000)).toMatchObject({
      live: true,
    });
    expect(streamerItemFromFallback("dano", idle, t, poll, now + 11 * 60_000)).toMatchObject({
      live: false,
    });
  });

  it("prefers the watched session's own numbers for the channel being watched", () => {
    const watching = {
      platform: "kick",
      status: "watching",
      channel: { username: "dano", displayName: "Dano", categoryName: "Rust", viewerCount: 5 },
    } as WatchSession;
    expect(streamerItemFromFallback("dano", watching, t, poll, POLL_NOW)).toMatchObject({
      live: true,
      subtitle: "Rust",
      viewers: 5,
    });
  });

  describe("the channel's picture", () => {
    const picture = "https://files.example/dano.webp";
    const pictured: WatchlistStatusPoll = {
      ...poll,
      channels: {
        ...poll.channels,
        dano: { ...poll.channels.dano!, imageUrl: picture },
        plain: { checkedAt: "2026-12-05T12:00:00.000Z", imageUrl: "http://files.example/x.webp" },
      },
    };

    it("shows the last picture read, even once the answer is too old for a badge", () => {
      const now = Date.parse("2026-12-05T12:00:00.000Z");
      expect(streamerItemFromFallback("Dano", idle, t, pictured, now + 9 * 60_000)).toMatchObject({
        live: true,
        imageUrl: picture,
      });
      expect(streamerItemFromFallback("dano", idle, t, pictured, now + 60 * 60_000)).toMatchObject({
        live: false,
        imageUrl: picture,
      });
    });

    it("shows none that is not https, and none for a channel without one", () => {
      for (const name of ["plain", "quiet", "never-read"]) {
        expect(streamerItemFromFallback(name, idle, t, pictured, POLL_NOW)).not.toHaveProperty(
          "imageUrl",
        );
      }
    });

    it("falls back to the watched channel's own picture before the first read", () => {
      const watching = {
        platform: "kick",
        status: "watching",
        channel: { username: "quiet", profileImageUrl: "https://files.example/quiet.webp" },
      } as WatchSession;
      expect(streamerItemFromFallback("quiet", watching, t, pictured, POLL_NOW)).toMatchObject({
        imageUrl: "https://files.example/quiet.webp",
      });
    });

    it("draws the picture in the row, and the initials without one", () => {
      const { container } = mount([{ ...streamer("Dano"), imageUrl: picture }, streamer("Quiet")]);
      const images = [...container.querySelectorAll("img")].map((image) => image.src);
      expect(images).toEqual([picture]);
      expect(container.textContent).toContain("QU");
    });

    it("gives a Streaks row without a picture the Watchlist channel's own", () => {
      const row = (login: string, imageUrl?: string): WatchStreakRow => ({
        login,
        count: 0,
        kept: false,
        blocked: false,
        status: "offline",
        ...(imageUrl ? { imageUrl } : {}),
      });
      const rows = withWatchlistPictures(
        [
          row("dano"),
          row("Dano"),
          row("quiet", "https://files.example/streak.webp"),
          row("plain"),
          row("never-read"),
        ],
        {
          ...pictured,
          channels: { ...pictured.channels, quiet: { ...poll.channels.quiet!, imageUrl: picture } },
        },
      );
      expect(rows?.map(({ imageUrl }) => imageUrl)).toEqual([
        picture,
        picture,
        // The streak list's own picture stays.
        "https://files.example/streak.webp",
        // Not https, and never read: the initials.
        undefined,
        undefined,
      ]);
      expect(withWatchlistPictures([row("dano")], undefined)).toEqual([row("dano")]);
      const pointless = {
        ...pictured,
        channels: {
          ...pictured.channels,
          quiet: { ...poll.channels.quiet!, pointsEnabled: false },
        },
      };
      const quiet = row("quiet", "https://files.example/streak.webp");
      expect(withWatchlistPictures([quiet], pointless, ["Quiet"])).toEqual([
        { ...quiet, pointsOff: true },
      ]);
      // Removed from the Watchlist: its stored answer no longer marks it.
      expect(withWatchlistPictures([quiet], pointless, ["dano"])).toEqual([quiet]);
      expect(withWatchlistPictures(undefined, pictured)).toBeUndefined();
    });
  });
  // An unchanged snapshot keeps its identity, so nothing else re-renders the
  // popup: the clock itself must take the badge down when the answer expires.
  it("takes a live badge down when its answer expires, with the same poll object", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-05T12:09:00.000Z") });
    document.body.innerHTML = "<div id=app></div>";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const renders: boolean[] = [];
    function Row() {
      const now = useWatchlistStatusNow(poll);
      const item = streamerItemFromFallback("dano", idle, t, poll, now);
      renders.push(item.live);
      return <span>{item.live ? "live" : "idle"}</span>;
    }
    const container = document.getElementById("app")!;
    try {
      act(() => {
        root = createRoot(container);
        root.render(<Row />);
      });
      expect(container.textContent).toBe("live");
      // Nothing re-renders before the answer expires at 12:10.
      act(() => vi.advanceTimersByTime(59_000));
      expect(container.textContent).toBe("live");
      expect(renders).toEqual([true]);
      act(() => vi.advanceTimersByTime(1_000));
      expect(container.textContent).toBe("idle");
      // No live answer left, so no timer keeps re-rendering it.
      act(() => vi.advanceTimersByTime(60 * 60_000));
      expect(renders).toEqual([true, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes Also watching down once the second channel's last event is too old", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-24T12:00:00Z") });
    document.body.innerHTML = "<div id=app></div>";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const watch = {
      accountId: "42",
      channelId: "1",
      login: "dano",
      sent: 1,
      lastSentAt: "2026-12-24T11:59:00Z",
    };
    // Its live answer lasts longer than the label.
    const answers = {
      channels: {
        dano: { fetchedAt: "2026-12-24T11:59:00Z", status: { live: true } },
      },
    } as unknown as WatchlistStatusPoll;
    const settings = {
      platform: {
        ...DEFAULT_ENGINE_SETTINGS.platform,
        twitch: { ...DEFAULT_ENGINE_SETTINGS.platform.twitch, watchlistSecondChannel: true },
      },
    };
    const state = {
      authHealth: { twitch: { status: "healthy", accountId: "42" }, kick: { status: "healthy" } },
      sessions: { twitch: { status: "watching" } },
      secondChannels: { twitch: watch },
    } as unknown as SchedulerState;
    let renders = 0;
    function Row() {
      renders += 1;
      const now = useWatchlistStatusNow(answers, watch);
      return <span>{secondChannelWatched(settings, state, "twitch", now)?.login ?? "none"}</span>;
    }
    const container = document.getElementById("app")!;
    try {
      act(() => {
        root = createRoot(container);
        root.render(<Row />);
      });
      act(() => vi.advanceTimersByTime(89_000));
      expect(container.textContent).toBe("dano");
      act(() => vi.advanceTimersByTime(1_000));
      expect(container.textContent).toBe("none");
      // One more render for the live answer, then none.
      act(() => vi.advanceTimersByTime(60 * 60_000));
      expect(renders).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Nothing else re-renders a quiet popup, as for the live badges above.
describe("the age of a channel points balance (#1455)", () => {
  it("appears and moves on with the same balances object", () => {
    const start = Date.parse("2026-12-24T12:00:00.000Z");
    vi.useFakeTimers({ now: start });
    document.body.innerHTML = "<div id=app></div>";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const read = new Date(start - 119 * 60_000).toISOString();
    const balances: ChannelPointsBalances = {
      accountId: "7",
      channels: {
        alpha: { checkedAt: read, fetchedAt: read, points: 5 },
        none: { checkedAt: read, fetchedAt: read, noPoints: true },
        unread: { checkedAt: read },
      },
    };
    let renders = 0;
    function Age() {
      useChannelPointsBalanceClock(balances);
      renders += 1;
      const view = channelPointsBalanceView(balances, "alpha", Date.now());
      return (
        <span>
          {view.kind === "balance" && view.since ? formatRelative(view.since, t) : "current"}
        </span>
      );
    }
    const container = document.getElementById("app")!;
    try {
      act(() => {
        root = createRoot(container);
        root.render(<Age />);
      });
      act(() => vi.advanceTimersByTime(59_000));
      expect(container.textContent).toBe("current");
      expect(renders).toBe(1);
      act(() => vi.advanceTimersByTime(1_000));
      expect(container.textContent).toBe("relativeAgo:2h");
      act(() => vi.advanceTimersByTime(60_000));
      expect(container.textContent).toBe("relativeAgo:2h 1m");
      expect(renders).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("watchlist channel points balances (#1455)", () => {
  const NOW = Date.now();
  const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

  function row(points: StreamerItem["points"], extra: Partial<StreamerItem> = {}, locale = "en") {
    document.body.innerHTML = "<div id=app></div>";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.getElementById("app")!;
    act(() => {
      root = createRoot(container);
      root.render(
        <I18nContext.Provider value={{ t, dir: "ltr", locale }}>
          <IdleWatchlistPanel
            platform="kick"
            streamers={[{ ...streamer("alpha"), subtitle: "Rust", points, ...extra }]}
            onChange={() => undefined}
          />
        </I18nContext.Provider>,
      );
    });
    return container.querySelector("[data-channel-points]");
  }

  it("shows the balance in full, grouped the locale's way, before the category", () => {
    const shown = row({ kind: "balance", points: 1_234_567 });
    expect(shown?.textContent).toBe("1,234,567");
    expect(shown?.getAttribute("aria-label")).toBe("channelPointsBalance:1,234,567");
    expect(shown?.getAttribute("role")).toBe("img");
    expect(shown?.parentElement?.textContent).toBe("1,234,567 · Rust");
    act(() => root?.unmount());

    expect(row({ kind: "balance", points: 1_234_567 }, {}, "pt_BR")?.textContent).toBe("1.234.567");
  });

  it("shows zero as a balance", () => {
    expect(row({ kind: "balance", points: 0 })?.textContent).toBe("0");
  });

  it("says how old a balance is when it may no longer hold", () => {
    const shown = row({ kind: "balance", points: 900, since: ago(185) });
    expect(shown?.textContent).toBe("900 (relativeAgo:3h 5m)");
    expect(shown?.getAttribute("aria-label")).toBe(
      "channelPointsBalanceStale:900, relativeAgo:3h 5m",
    );
  });

  it("tells a channel not read yet from one without points", () => {
    const unread = row({ kind: "unread" });
    expect(unread?.textContent).toBe("–");
    expect(unread?.getAttribute("aria-label")).toBe("channelPointsUnread");
    act(() => root?.unmount());

    const none = row({ kind: "none" });
    expect(none?.textContent).toBe("channelPointsNone");
    expect(none?.getAttribute("aria-label")).toBe("channelPointsNoneHint");
  });

  it("leaves the row as it was without anything to say", () => {
    expect(row(undefined)).toBeNull();
  });

  describe("what a row is given", () => {
    const healthy: PlatformAuthHealth = { status: "healthy", accountId: "7" };
    const list: ChannelPointsBalances = {
      accountId: "7",
      channels: { alpha: { checkedAt: ago(1), fetchedAt: ago(1), points: 5 } },
    };
    const view = (
      login: string,
      { auth = healthy, enabled = true, balances = list as ChannelPointsBalances | undefined } = {},
    ) => watchlistPointsView(balances, auth, enabled, login, NOW);

    it("is the signed-in account's balance", () => {
      expect(view("Alpha")).toEqual({ kind: "balance", points: 5 });
      expect(view("alpha", { auth: { status: "unavailable" } })).toEqual({
        kind: "balance",
        points: 5,
      });
      expect(view("alpha", { auth: { status: "missing_credentials" } })).toBeUndefined();
      // A credential changed: it may be another account's by now.
      expect(view("alpha", { auth: { status: "checking" } })).toBeUndefined();
      expect(view("alpha", { auth: { status: "healthy", accountId: "8" } })).toEqual({
        kind: "unread",
      });
    });

    it("is nothing for an unread channel while nothing is going to read it", () => {
      expect(view("beta")).toEqual({ kind: "unread" });
      expect(view("beta", { enabled: false })).toBeUndefined();
      expect(view("beta", { auth: { status: "blocked" } })).toBeUndefined();
      expect(view("alpha", { enabled: false })).toEqual({ kind: "balance", points: 5 });
    });

    it("is left to the Points off mark on a channel that turned them off", () => {
      const session: WatchSession = { platform: "twitch", status: "idle", offlineChecks: 0 };
      const poll = (pointsEnabled: boolean): WatchlistStatusPoll => ({
        lastCheckedAt: ago(1),
        channels: { alpha: { checkedAt: ago(1), pointsEnabled } },
      });
      const points = { kind: "balance", points: 5 } as const;
      expect(
        streamerItemFromFallback("alpha", session, t, poll(false), NOW, undefined, points).points,
      ).toBeUndefined();
      expect(
        streamerItemFromFallback("alpha", session, t, poll(true), NOW, undefined, points).points,
      ).toEqual(points);
    });
  });
});

it("keeps a saved target compact and lets the user cancel a draft or explicitly save it", () => {
  document.body.innerHTML = "<div id=app></div>";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.getElementById("app")!;
  const onPointGoalChange = vi.fn();
  root = createRoot(container);
  const renderGoal = (points: StreamerItem["points"]) =>
    act(() => {
      root!.render(
        <I18nContext.Provider value={{ t, dir: "ltr", locale: "en" }}>
          <IdleWatchlistPanel
            platform="twitch"
            streamers={[{ ...streamer("alpha"), points }]}
            pointGoals={{ alpha: 500 }}
            onPointGoalChange={onPointGoalChange}
            onChange={vi.fn()}
          />
        </I18nContext.Provider>,
      );
    });
  renderGoal({ kind: "unread" });
  expect(container.querySelector("[data-channel-point-goal-status]")?.textContent).toBe(
    "channelPointsUnread",
  );
  const goalView = () => container.querySelector('[data-channel-point-goal="view"]')!;
  expect(goalView().getAttribute("role")).toBe("img");
  renderGoal({ kind: "balance", points: 400 });
  expect(container.querySelector("[data-channel-point-goal-amounts]")?.textContent).toBe(
    "400 / 500",
  );
  expect(goalView().getAttribute("role")).toBe("progressbar");
  expect(goalView().getAttribute("aria-valuetext")).toContain("channelPointGoalRemaining:100");
  // The target belongs in the same compact row as the channel name. A
  // separate strip below the row duplicates the balance and pushes channels down.
  const channelRow = () =>
    container.querySelector('a[href*="alpha"]')!.parentElement!.parentElement!;
  expect(channelRow().querySelector("[data-channel-point-goal-amounts]")).not.toBeNull();
  expect(channelRow().textContent?.match(/400/g)).toHaveLength(1);
  const field = () => container.querySelector<HTMLInputElement>("[data-channel-point-goal-input]");
  const edit = () => {
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="channelPointGoal"]',
    )!;
    act(() => button.click());
    const input = field()!;
    expect(input.value).toBe("500");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "850");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return input;
  };
  expect(field()).toBeNull();
  const draft = edit();
  expect(channelRow().contains(draft)).toBe(true);
  act(() => {
    draft.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(onPointGoalChange).not.toHaveBeenCalled();
  expect(field()).toBeNull();
  expect(document.activeElement).toBe(container.querySelector("[data-channel-point-goal-edit]"));
  const input = edit();
  const save = container.querySelector<HTMLButtonElement>("[data-channel-point-goal-save]")!;
  expect(save.form).toBe(input.form);
  act(() => save.click());
  expect(onPointGoalChange).toHaveBeenCalledExactlyOnceWith("alpha", 850);
  edit();
  act(() =>
    container.querySelector<HTMLButtonElement>("[data-channel-point-goal-remove]")!.click(),
  );
  expect(onPointGoalChange).toHaveBeenLastCalledWith("alpha", undefined);
});

it("sets and removes an inline Kick goal only for a channel with points", async () => {
  document.body.innerHTML = "<div id=app></div>";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.getElementById("app")!;
  const demo = createDemoPopupAdapter();
  const patches: unknown[] = [];
  const adapter: PopupAdapter = {
    ...demo,
    getStorage: async () => ({ "popup:selectedPlatform": "kick" }),
    send: async <T,>(message: RuntimeMessage) => {
      if (message.type === "saveSettings") patches.push(message.settingsPatch.platform);
      return demo.send<T>(message);
    },
  };
  await act(async () => {
    root = createRoot(container);
    root.render(<Popup adapter={adapter} />);
  });
  const click = async (selector: string) => {
    const button = container.querySelector<HTMLButtonElement>(selector);
    expect(button, selector).not.toBeNull();
    await act(async () => button!.click());
  };
  await click('[data-view="watchlist"]');
  expect(container.querySelectorAll("[data-channel-point-goal-add]")).toHaveLength(1);
  await click("[data-channel-point-goal-add]");
  const input = container.querySelector<HTMLInputElement>("[data-channel-point-goal-input]")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "5000");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("[data-channel-point-goal-save]");
  expect(patches.at(-1)).toEqual({ kick: { channelPointGoals: { greenroomgg: 5000 } } });
  expect(container.querySelector("[data-channel-point-goal-amounts]")?.textContent).toBe(
    "3,480 / 5,000",
  );
  await click("[data-channel-point-goal-edit]");
  await click("[data-channel-point-goal-remove]");
  expect(patches.at(-1)).toEqual({ kick: { channelPointGoals: {} } });
});
