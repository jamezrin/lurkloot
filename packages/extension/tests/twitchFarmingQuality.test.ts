import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  findTwitchPlayer,
  lowestVideoQuality,
  startTwitchFarmingQuality,
} from "../src/core/twitchFarmingQuality";

interface Quality {
  group: string;
  name: string;
  bitrate: number;
  height: number;
}

const quality = (group: string, bitrate: number, height: number, name = group): Quality => ({
  group,
  name,
  bitrate,
  height,
});
const SOURCE = quality("chunked", 6_000_000, 1080, "1080p60");
const MIDDLE = quality("720p60", 3_000_000, 720);
const LOWEST = quality("160p30", 230_000, 160, "160p");
const AUDIO = quality("audio_only", 128_000, 0);

// Twitch's own player, as far as the page exposes it.
class FakePlayer {
  readonly calls: string[] = [];
  qualities = [SOURCE, MIDDLE, LOWEST, AUDIO];
  onSet: () => void = () => undefined;
  constructor(
    public current: Quality = SOURCE,
    public auto = false,
  ) {}
  getQualities = () => this.qualities;
  getQuality = () => this.current;
  setQuality = (next: Quality) => {
    this.calls.push(next.group);
    this.auto = false;
    this.current = next;
    this.onSet();
  };
  isAutoQualityMode = () => this.auto;
  setAutoQualityMode = (auto: boolean) => {
    this.calls.push(`auto ${auto}`);
    this.auto = auto;
    if (auto) this.current = SOURCE;
  };
}

let saved: Map<string, string>;
const writeStorage = vi.fn();
let video: HTMLVideoElement & { paused: boolean; readyState: number };
// What the browser says, whatever the keep-alive tells the page.
let hidden: boolean;
let clicked: boolean;

// The player sits in the props of a component above the video's box.
function mount(player: unknown): void {
  const provider = { memoizedProps: { mediaPlayerInstance: player }, return: null };
  const between = { memoizedProps: { className: "player" }, return: provider };
  const box = document.querySelector("div")! as unknown as Record<string, unknown>;
  box.__reactFiber$x1 = { memoizedProps: {}, stateNode: box, return: between };
}

async function unattended(on: boolean): Promise<void> {
  if (on) document.documentElement.setAttribute("data-sm-unattended", "1");
  else document.documentElement.removeAttribute("data-sm-unattended");
  await vi.advanceTimersByTimeAsync(0);
}

// The tab comes into sight. Nothing but the browser's own event tells the script.
async function show(): Promise<void> {
  hidden = false;
  window.dispatchEvent(new window.Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
}

async function play(): Promise<void> {
  Object.assign(video, { paused: false, readyState: 4 });
  video.dispatchEvent(new window.Event("playing", { bubbles: true }));
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  const page = parseHTML(
    '<html><body><div data-a-target="video-player"><video></video></div></body></html>',
  );
  vi.stubGlobal("document", page.document);
  vi.stubGlobal("window", page.window);
  vi.stubGlobal("Node", page.window.Node);
  vi.stubGlobal("MutationObserver", page.window.MutationObserver);
  vi.stubGlobal("HTMLMediaElement", { HAVE_CURRENT_DATA: 2 });
  hidden = true;
  clicked = false;
  class FakeDocument {
    get hidden() {
      return hidden;
    }
  }
  vi.stubGlobal("Document", FakeDocument);
  vi.stubGlobal("navigator", {
    userActivation: {
      get hasBeenActive() {
        return clicked;
      },
    },
  });
  saved = new Map([["video-quality", '{"default":"720p60"}']]);
  vi.stubGlobal(
    "localStorage",
    new Proxy(
      { getItem: (key: string) => saved.get(key) ?? null },
      {
        get: (target, key) =>
          key === "getItem" ? target.getItem : (...args: unknown[]) => writeStorage(key, ...args),
        set: (_target, key) => {
          writeStorage(key);
          return true;
        },
      },
    ),
  );
  video = document.querySelector("video")! as typeof video;
  Object.assign(video, { paused: true, readyState: 0 });
  startTwitchFarmingQuality();
});

afterEach(() => {
  // Twitch keeps the choice there for all of the user's tabs.
  expect(writeStorage).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Twitch farming tab quality", () => {
  it("never touches the player of a tab that is not flagged", async () => {
    const player = new FakePlayer();
    mount(player);
    await play();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(player.calls).toEqual([]);
  });

  it("lowers the quality once the stream plays, and gives it back when the user looks", async () => {
    const player = new FakePlayer(MIDDLE);
    mount(player);
    await unattended(true);
    await vi.advanceTimersByTimeAsync(60_000);
    // A player that is still starting up is left alone, and nothing polls.
    expect(player.calls).toEqual([]);

    await play();
    expect(player.current).toBe(LOWEST);
    await unattended(false);
    expect(player.current).toBe(MIDDLE);
    await unattended(true);
    expect(player.calls).toEqual(["160p30", "720p60", "160p30"]);
  });

  it("lowers a stream that already plays when the tab goes out of sight", async () => {
    const player = new FakePlayer();
    mount(player);
    await play();
    await unattended(true);
    expect(player.calls).toEqual(["160p30"]);
  });

  it("turns automatic quality back on, also when it was low at that moment", async () => {
    const player = new FakePlayer(LOWEST, true);
    mount(player);
    await play();
    await unattended(true);
    expect(player.auto).toBe(false);
    await unattended(false);
    expect(player.calls).toEqual(["160p30", "auto true"]);
  });

  it("keeps a quality the user picked before the tab was given back", async () => {
    const player = new FakePlayer();
    mount(player);
    await play();
    await unattended(true);
    player.current = MIDDLE;
    await unattended(false);
    expect(player.current).toBe(MIDDLE);
    expect(player.calls).toEqual(["160p30"]);
  });

  it("does not lower the quality again in a page the user clicked in", async () => {
    const player = new FakePlayer();
    mount(player);
    await play();
    await unattended(true);
    // Their pick, before the ISOLATED script has answered.
    clicked = true;
    player.current = MIDDLE;
    await play();
    await unattended(true);
    expect(player.current).toBe(MIDDLE);
    expect(player.calls).toEqual(["160p30"]);
  });

  // Firefox destroys the ISOLATED script with the extension: the flag stays.
  it("gives the quality back on its own when nobody stands behind the flag any more", async () => {
    const player = new FakePlayer(MIDDLE);
    mount(player);
    await play();
    await unattended(true);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(player.current).toBe(LOWEST);

    await show();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(player.current).toBe(MIDDLE);
    expect(document.documentElement.hasAttribute("data-sm-unattended")).toBe(false);
    await play();
    expect(player.calls).toEqual(["160p30", "720p60"]);
  });

  it("does the same in a tab that Lurkloot had in front just then", async () => {
    hidden = false;
    const player = new FakePlayer(MIDDLE);
    mount(player);
    await play();
    for (let report = 0; report < 20; report += 1) {
      await unattended(true);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    // The ISOLATED script keeps saying so.
    expect(player.calls).toEqual(["160p30"]);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(player.calls).toEqual(["160p30", "720p60"]);
  });

  it("gives the quality back when the page goes away", async () => {
    const player = new FakePlayer(MIDDLE);
    mount(player);
    await play();
    await unattended(true);
    window.dispatchEvent(new window.Event("pagehide"));
    expect(player.calls).toEqual(["160p30", "720p60"]);
  });

  it("does nothing for a user who chose the lowest quality", async () => {
    const player = new FakePlayer(LOWEST);
    mount(player);
    await play();
    await unattended(true);
    await vi.advanceTimersByTimeAsync(60_000);
    await unattended(false);
    expect(player.calls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("takes the lowest quality with a picture, never audio only", () => {
    expect(lowestVideoQuality([SOURCE, AUDIO, MIDDLE])).toBe(MIDDLE);
    expect(lowestVideoQuality([AUDIO, SOURCE])).toBe(SOURCE);
    expect(lowestVideoQuality([quality("x", 1, 0, "Audio Only"), AUDIO])).toBeUndefined();
    expect(lowestVideoQuality([])).toBeUndefined();
  });

  it("leaves a channel with a single quality alone", async () => {
    const player = new FakePlayer();
    player.qualities = [SOURCE, AUDIO];
    mount(player);
    await play();
    await unattended(true);
    expect(player.calls).toEqual([]);
  });

  it("stops looking for a player that is not there", async () => {
    const search = vi.spyOn(document, "querySelector");
    await play();
    await unattended(true);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(search).toHaveBeenCalledTimes(15);
    expect(vi.getTimerCount()).toBe(0);

    // For good: one that turns up later changes nothing in this page.
    const player = new FakePlayer();
    mount(player);
    await play();
    expect(player.calls).toEqual([]);
  });

  it("finds a player that appears after the stream started", async () => {
    await play();
    await unattended(true);
    const player = new FakePlayer();
    mount(player);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(player.calls).toEqual(["160p30"]);
    expect(findTwitchPlayer()).toBe(player);
  });

  it.each(["getQualities", "getQuality", "setQuality", "isAutoQualityMode"] as const)(
    "gives up on a player whose %s throws",
    async (method) => {
      const player = new FakePlayer();
      const broken = vi.fn(() => {
        throw new Error("changed");
      });
      Object.assign(player, { [method]: broken });
      mount(player);
      await play();
      await unattended(true);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(broken.mock.calls.length).toBeLessThanOrEqual(15);
      expect(player.current).toBe(SOURCE);
      expect(vi.getTimerCount()).toBe(0);
      await unattended(false);
      expect(player.current).toBe(SOURCE);
    },
  );

  it("does not take automatic quality from a player that cannot turn it back on", async () => {
    const player = new FakePlayer(SOURCE, true);
    Object.assign(player, { setAutoQualityMode: undefined });
    mount(player);
    await play();
    await unattended(true);
    expect(player.calls).toEqual([]);
  });

  it.each([
    { name: "at once", delay: 0 },
    { name: "when it has switched", delay: 3_000 },
    { name: "much later", delay: 60_000 },
  ])("backs out of a player that stores the quality $name", async ({ delay }) => {
    const player = new FakePlayer(MIDDLE);
    // The player's own code, not ours.
    player.onSet = () => {
      const { group } = player.current;
      const store = () => saved.set("video-quality", JSON.stringify({ default: group }));
      if (delay) setTimeout(store, delay);
      else store();
    };
    mount(player);
    await play();
    await unattended(true);
    await vi.advanceTimersByTimeAsync(delay && Math.max(delay, 5_000));
    await unattended(true);
    expect(player.current).toBe(MIDDLE);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(saved.get("video-quality")).toBe('{"default":"720p60"}');

    await play();
    await unattended(false);
    await unattended(true);
    expect(player.calls).toEqual(["160p30", "720p60"]);
  });

  it("takes a choice stored by another tab for the user's own", async () => {
    const player = new FakePlayer(MIDDLE);
    mount(player);
    await play();
    await unattended(true);
    saved.set("video-quality", '{"default":"480p30"}');
    window.dispatchEvent(new window.Event("storage"));
    await unattended(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(player.calls).toEqual(["160p30"]);
  });

  it("does not search the page again with every report", async () => {
    const player = new FakePlayer();
    mount(player);
    await play();
    const search = vi.spyOn(document, "querySelector");
    for (let report = 0; report < 100; report += 1) {
      await unattended(true);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(player.calls).toEqual(["160p30"]);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("does not leave the lowest quality stored when quality was automatic", async () => {
    const player = new FakePlayer(SOURCE, true);
    // Only a quality is stored, not the way back to automatic.
    player.onSet = () =>
      void saved.set("video-quality", JSON.stringify({ default: player.current.group }));
    mount(player);
    await play();
    await unattended(true);
    expect(player.calls).toEqual(["160p30", "chunked", "auto true"]);
    expect(saved.get("video-quality")).toBe('{"default":"chunked"}');
  });

  it("lowers a new player, or one that went back up, but does not fight it", async () => {
    const player = new FakePlayer();
    mount(player);
    await play();
    await unattended(true);
    for (let ad = 0; ad < 20; ad += 1) {
      player.current = SOURCE;
      await play();
    }
    expect(player.calls).toHaveLength(5);

    // An ad break now and then over days is not a fight.
    for (let ad = 0; ad < 20; ad += 1) {
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      player.current = SOURCE;
      await play();
      expect(player.current).toBe(LOWEST);
    }

    await vi.advanceTimersByTimeAsync(20 * 60_000);
    const next = new FakePlayer(MIDDLE);
    mount(next);
    await play();
    await unattended(false);
    expect(next.calls).toEqual(["160p30", "720p60"]);
  });

  it("looks for the player in a bounded part of a large page", async () => {
    const box = document.querySelector("div")! as unknown as Record<string, unknown>;
    const reads = vi.fn();
    const node = (depth: number): object =>
      new Proxy(Object.fromEntries(Array.from({ length: 10 }, (_, key) => [key, null])), {
        get: () => {
          reads();
          return node(depth + 1);
        },
      });
    box.__reactFiber$x1 = node(0);
    expect(findTwitchPlayer()).toBeUndefined();
    expect(reads.mock.calls.length).toBeLessThan(100_000);
  });
});
