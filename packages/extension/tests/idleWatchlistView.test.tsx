// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IDLE_WATCHLIST_LIMIT } from "@lurkloot/shared/settings";
import type { WatchSession, WatchSourceId, WatchlistStatusPoll } from "@lurkloot/shared/models";
import { I18nContext } from "../../popup-ui/src/context";
import { IdleWatchlistPanel, channelNameFromInput } from "../../popup-ui/src/idleWatchlist";
import type { StreamerItem, TFunction } from "../../popup-ui/src/types";
import { streamerItemFromFallback } from "../../popup-ui/src/viewModels";
import { useWatchlistStatusNow } from "../../popup-ui/src/watchlistStatusClock";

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
    { cards = false, streamers = [streamer("alpha"), streamer("beta")] } = {},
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

  it("offers a labelled switch per row on the Channels tab", () => {
    const onToggle = vi.fn();
    const container = mountStreaks({
      enabled: new Set(["beta"]),
      statuses: { beta: "credited" },
      budgetMinutes: 15,
      counts: {},
      onToggle,
    });
    const switches = [
      ...container.querySelectorAll<HTMLButtonElement>("[data-watchlist-streak-toggle]"),
    ];
    expect(switches.map((button) => button.getAttribute("role"))).toEqual(["switch", "switch"]);
    expect(switches.map((button) => button.getAttribute("aria-checked"))).toEqual([
      "false",
      "true",
    ]);
    expect(switches[0]!.getAttribute("aria-label")).toBe("watchlistStreakToggle:alpha");
    // Statuses and the hint live on the Streaks tab.
    expect(container.querySelector("[data-watchlist-streak-status]")).toBeNull();
    expect(container.querySelector("[data-watchlist-streak-hint]")).toBeNull();

    act(() => switches[0]!.click());
    act(() => switches[1]!.click());
    expect(onToggle.mock.calls).toEqual([
      ["alpha", true],
      ["beta", false],
    ]);
  });

  it("shows each kept streak's status on the Streaks tab and offers the rest", () => {
    const onToggle = vi.fn();
    const container = mountStreaks({
      enabled: new Set(["beta"]),
      statuses: { beta: "credited" },
      budgetMinutes: 15,
      counts: {},
      onToggle,
    });
    showStreaks(container);
    expect(container.querySelector("[data-watchlist-input]")).toBeNull();
    expect(container.querySelector("[data-watchlist-count]")).toBeNull();
    expect(
      [...container.querySelectorAll("[data-watchlist-streak-status]")].map((node) =>
        node.getAttribute("data-watchlist-streak-status"),
      ),
    ).toEqual(["credited"]);
    expect(container.querySelector("[data-watchlist-streak-hint]")).not.toBeNull();

    act(() =>
      container.querySelector<HTMLButtonElement>('[data-watch-streaks-add="alpha"]')!.click(),
    );
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-watch-streak-channel="beta"] [data-watchlist-streak-toggle]',
        )!
        .click(),
    );
    expect(onToggle.mock.calls).toEqual([
      ["alpha", true],
      ["beta", false],
    ]);
  });

  it("shows pending for an enabled row no tick has reported yet", () => {
    const container = mountStreaks({
      enabled: new Set(["alpha"]),
      statuses: {},
      budgetMinutes: 15,
      counts: {},
      onToggle: vi.fn(),
    });
    showStreaks(container);
    expect(
      container
        .querySelector("[data-watchlist-streak-status]")
        ?.getAttribute("data-watchlist-streak-status"),
    ).toBe("pending");
  });

  it("asks for a channel on the Streaks tab before any streak is kept", () => {
    const container = mountStreaks({
      enabled: new Set(),
      statuses: {},
      budgetMinutes: 15,
      counts: {},
      onToggle: vi.fn(),
    });
    showStreaks(container);
    expect(container.querySelector("[data-watch-streak-history]")).toBeNull();
    expect(container.textContent).toContain("watchStreaksNone");
    expect(
      [...container.querySelectorAll("[data-watch-streaks-add]")].map((node) =>
        node.getAttribute("data-watch-streaks-add"),
      ),
    ).toEqual(["alpha", "beta"]);
  });

  it("offers no streak controls or tabs without streak support", () => {
    const container = mountStreaks(undefined, "kick");
    expect(container.querySelector("[data-watchlist-tab]")).toBeNull();
    expect(container.querySelector("[data-watchlist-streak-toggle]")).toBeNull();
    expect(container.querySelector("[data-watchlist-streak-hint]")).toBeNull();
  });

  it("shows the channels and the streaks together, with no tabs, side by side", () => {
    const container = mountStreaks(
      {
        enabled: new Set(["beta"]),
        statuses: {},
        budgetMinutes: 15,
        counts: {},
        onToggle: vi.fn(),
      },
      "twitch",
      undefined,
      { cards: true },
    );
    expect(container.querySelector("[data-watchlist-tab]")).toBeNull();
    const channels = container.querySelector('[data-watchlist-section="channels"]')!;
    const streaks = container.querySelector('[data-watchlist-section="streaks"]')!;
    expect(channels.querySelector("[data-watchlist-input]")).not.toBeNull();
    expect(channels.querySelector("[data-watchlist-count]")?.textContent).toBe(
      `2/${IDLE_WATCHLIST_LIMIT}`,
    );
    expect(streaks.querySelector('[data-watch-streak-channel="beta"]')).not.toBeNull();
    // Each card scrolls on its own.
    expect(container.querySelectorAll("[data-scroll-panel]")).toHaveLength(2);
  });

  it("sends Add channels to the field beside it when side by side", () => {
    const container = mountStreaks(
      { enabled: new Set(), statuses: {}, budgetMinutes: 15, counts: {}, onToggle: vi.fn() },
      "twitch",
      undefined,
      { cards: true, streamers: [] },
    );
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
    const streaks = {
      enabled: new Set(["beta"]),
      statuses: {},
      budgetMinutes: 15,
      counts: {},
      onToggle: vi.fn(),
    };
    const twitch = card(mountStreaks(streaks, "twitch", order, { cards: true }));
    act(() => root?.unmount());
    const container = mountStreaks(undefined, "kick", order, { cards: true });
    expect(card(container)).toEqual(twitch);
    expect(container.querySelector('[data-watchlist-section="streaks"]')).toBeNull();
  });

  it("shows the Watch streaks place on the Streaks tab once a row keeps a streak", () => {
    const order: WatchSourceId[] = ["watch_streaks", "drops", "nopixel", "fortnite", "watchlist"];
    const places = (container: HTMLElement) =>
      [...container.querySelectorAll("[data-watch-source-place]")].map((place) => [
        place.getAttribute("data-watch-source-place"),
        place.querySelector("[data-watch-source-place-name]")?.textContent ?? null,
      ]);
    const none = mountStreaks(
      { enabled: new Set(), statuses: {}, budgetMinutes: 15, counts: {}, onToggle: vi.fn() },
      "twitch",
      order,
    );
    expect(places(none)).toEqual([["watchlist", "watchSourceWatchlist"]]);
    showStreaks(none);
    expect(places(none)).toEqual([]);

    const kept = mountStreaks(
      {
        enabled: new Set(["beta"]),
        statuses: {},
        budgetMinutes: 15,
        counts: {},
        onToggle: vi.fn(),
      },
      "twitch",
      order,
    );
    expect(places(kept)).toEqual([["watchlist", "watchSourceWatchlist"]]);
    showStreaks(kept);
    expect(places(kept)).toEqual([["watch_streaks", "watchSourceWatchStreaks"]]);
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

  it("shows no badge for an offline channel or one the platform did not answer for", () => {
    for (const name of ["quiet", "unknown", "never-read"]) {
      expect(streamerItemFromFallback(name, idle, t, poll, POLL_NOW)).toMatchObject({
        live: false,
      });
    }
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
});
