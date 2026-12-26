import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";

const PASSIVE = { managed: false, keepVideosUnmuted: false, ownTab: false, broughtToFront: false };
const sendMessage = vi.fn(
  async (message: { type: string }): Promise<unknown> =>
    message.type === "getPlaybackControl" ? PASSIVE : undefined,
);
const addListener = vi.fn();
vi.mock("wxt/browser", () => ({
  browser: {
    runtime: {
      sendMessage: (...args: unknown[]) => sendMessage(...(args as [{ type: string }])),
      onMessage: { addListener: (...args: unknown[]) => addListener(...args) },
    },
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("manual playback event reporting", () => {
  it("ignores chat churn but reports nested player and ad changes promptly", async () => {
    vi.resetModules();
    vi.useFakeTimers();
    const { document, window } = parseHTML("<html><body></body></html>");
    vi.stubGlobal("document", document);
    vi.stubGlobal("window", window);
    vi.stubGlobal("MutationObserver", window.MutationObserver);
    vi.stubGlobal("HTMLMediaElement", { HAVE_CURRENT_DATA: 2 });
    const { startPlaybackTelemetry } = await import("../src/core/playbackContent");
    startPlaybackTelemetry("twitch");
    await vi.advanceTimersByTimeAsync(0);
    sendMessage.mockClear();
    for (let i = 0; i < 100; i++) {
      const row = document.createElement("div");
      row.innerHTML = "<span>chat message</span>";
      document.body.append(row);
      row.remove();
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(sendMessage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4000);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    const player = document.createElement("div");
    player.innerHTML = "<video></video>";
    document.body.append(player);
    await vi.advanceTimersByTimeAsync(300);
    expect(sendMessage).toHaveBeenCalledTimes(4);
    const ad = document.createElement("div");
    ad.setAttribute("data-a-target", "video-ad-label");
    player.append(ad);
    await vi.advanceTimersByTimeAsync(300);
    expect(sendMessage.mock.lastCall?.[0]).toMatchObject({ telemetry: { adActive: true } });
    ad.remove();
    await vi.advanceTimersByTimeAsync(300);
    expect(sendMessage.mock.lastCall?.[0]).toMatchObject({ telemetry: { adActive: false } });
  });

  it.each(["playing", "pause", "ended"])(
    "reports %s without waiting for the five-second interval",
    async (event) => {
      vi.resetModules();
      vi.useFakeTimers();
      const { document, window } = parseHTML("<html><body><video></video></body></html>");
      vi.stubGlobal("document", document);
      vi.stubGlobal("window", window);
      vi.stubGlobal("MutationObserver", window.MutationObserver);
      vi.stubGlobal("HTMLMediaElement", { HAVE_CURRENT_DATA: 2 });
      const video = document.querySelector("video")!;
      Object.assign(video, { paused: false, ended: false, readyState: 4, muted: false, volume: 1 });
      const { startPlaybackTelemetry } = await import("../src/core/playbackContent");
      startPlaybackTelemetry("twitch");
      await vi.advanceTimersByTimeAsync(0);
      sendMessage.mockClear();
      Object.assign(
        video,
        event === "pause" ? { paused: true } : event === "ended" ? { ended: true } : {},
      );
      video.dispatchEvent(new window.Event(event, { bubbles: true }));
      await vi.advanceTimersByTimeAsync(300);
      const report = sendMessage.mock.calls.find(
        ([message]) => message.type === "playbackTelemetry",
      )?.[0];
      expect(report).toMatchObject({
        type: "playbackTelemetry",
        telemetry: {
          playingVideoCount: event === "playing" ? 1 : 0,
        },
      });
    },
  );
});

// The page's own scripts act on these flags: twitchFarmingQuality.ts and keepAliveContent.ts.
describe("flags of a farming page", () => {
  const OWN = { ...PASSIVE, managed: true, ownTab: true };

  async function startPage() {
    vi.resetModules();
    vi.useFakeTimers();
    const { document, window } = parseHTML("<html><body></body></html>");
    vi.stubGlobal("document", document);
    vi.stubGlobal("window", window);
    vi.stubGlobal("MutationObserver", window.MutationObserver);
    const visibility = { hidden: true };
    Object.defineProperty(document, "hidden", { get: () => visibility.hidden });
    const { startPlaybackTelemetry } = await import("../src/core/playbackContent");
    startPlaybackTelemetry("twitch");
    const flags = async (control: unknown, hidden = true) => {
      visibility.hidden = hidden;
      sendMessage.mockImplementation(async ({ type }) => {
        if (type === "getPlaybackControl" && control instanceof Error) throw control;
        return type === "getPlaybackControl" ? await control : undefined;
      });
      window.dispatchEvent(new window.Event("focus"));
      await vi.advanceTimersByTimeAsync(300);
      const { smKeepalive, smUnattended } = document.documentElement.dataset;
      return { keepalive: smKeepalive === "1", unattended: smUnattended === "1" };
    };
    return { flags };
  }

  it("marks only Lurkloot's own tab, and only while nobody looks at it", async () => {
    const { flags } = await startPage();
    expect(await flags(OWN)).toEqual({ keepalive: true, unattended: true });
    // The user opens it.
    expect(await flags(OWN, false)).toEqual({ keepalive: true, unattended: false });
    // Priming or an ad brought it to the front, not the user.
    expect(await flags({ ...OWN, broughtToFront: true }, false)).toMatchObject({
      unattended: true,
    });
    // The first load, before a session holds the tab.
    expect(await flags({ ...OWN, managed: false })).toEqual({ keepalive: false, unattended: true });
    // A tab of the user's that farming borrowed, and any other.
    expect(await flags({ ...OWN, ownTab: false })).toEqual({ keepalive: true, unattended: false });
    expect(await flags(PASSIVE)).toEqual({ keepalive: false, unattended: false });
  });

  it("clears them when the extension behind the page is gone", async () => {
    const { flags } = await startPage();
    await flags(OWN);
    expect(await flags(new Error("Extension context invalidated."))).toEqual({
      keepalive: false,
      unattended: false,
    });
  });

  it("does not let a user who opens the tab wait for a background that does not answer", async () => {
    const { flags } = await startPage();
    await flags(OWN);
    expect(await flags(new Promise(() => undefined), false)).toMatchObject({ unattended: true });
    await vi.advanceTimersByTimeAsync(2_000);
    // The keep-alive holds: a pause would cost watch time.
    expect(document.documentElement.dataset.smKeepalive).toBe("1");
    expect(document.documentElement.dataset.smUnattended).toBeUndefined();
  });
});
