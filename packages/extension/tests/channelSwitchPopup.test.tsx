// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";
import type { ChannelSwitchResult, RuntimeMessage } from "@lurkloot/shared/messages";
import type { DropCampaign, WatchSession } from "@lurkloot/shared/models";
import { canSwitchChannel, type ChannelSwitchOffer } from "../../ui/src/channelSwitch";
import { I18nContext } from "../../ui/src/context";
import { StatusStrip } from "../../ui/src/statusStrip";
import en from "../../locales/messages/en.json";

// Switch channel in the status strip (#1456).

const t = (key: string, value?: string) =>
  ((en as Record<string, { message: string }>)[key]?.message ?? key).replace("$1", value ?? "");

let root: Root | undefined;
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function strip() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = "<div id=app></div>";
  const container = document.getElementById("app")!;
  root = createRoot(container);
  const show = (channelSwitch?: ChannelSwitchOffer) =>
    act(() =>
      root!.render(
        <I18nContext.Provider value={{ t: t as never, dir: "ltr", locale: "en" }}>
          <StatusStrip
            platform="twitch"
            presentation={{ state: "running", operational: true } as never}
            farmingChannel={{ name: "prod", url: "https://www.twitch.tv/prod" } as never}
            channelSwitch={channelSwitch}
            enabled
          />
        </I18nContext.Provider>,
      ),
    );
  return {
    show,
    button: () => container.querySelector<HTMLButtonElement>('[aria-label="Switch channel"]'),
    message: () => container.querySelector("[data-channel-switch-message]")?.textContent,
    announced: () => container.querySelector('[role="status"]')?.textContent,
    channel: () => container.querySelector("[data-watching-channel]")?.textContent,
  };
}

function offer() {
  let answer!: (result?: ChannelSwitchResult) => void;
  let fail!: (reason: Error) => void;
  const run = vi.fn(
    () =>
      new Promise<ChannelSwitchResult | undefined>((resolve, reject) => {
        answer = resolve;
        fail = reject;
      }),
  );
  return {
    offer: { scope: {}, run } satisfies ChannelSwitchOffer,
    run,
    answer: (result?: ChannelSwitchResult) => act(async () => answer(result)),
    fail: () => act(async () => fail(new Error("gone"))),
  };
}

describe("Switch channel in the status strip", () => {
  it("shows that it is looking, takes no second press, and keeps the focus", async () => {
    const view = strip();
    const { offer: channelSwitch, run, answer } = offer();
    view.show(channelSwitch);
    view.button()!.focus();
    act(() => view.button()!.click());
    expect(view.message()).toBe("Looking for another channel…");
    expect(view.announced()).toBe("Looking for another channel…");
    expect(view.button()!.getAttribute("aria-busy")).toBe("true");
    act(() => view.button()!.click());
    expect(run).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(view.button());

    await answer({ outcome: "switched", channel: "Another" });
    // The channel itself is the answer on screen.
    expect(view.message()).toBeUndefined();
    expect(view.channel()).toBe("prod");
    expect(view.announced()).toBe("Now watching Another");
    expect(view.button()!.getAttribute("aria-busy")).toBeNull();
  });

  it.each([
    [{ outcome: "no_other_channel" }, "No other channel to switch to right now"],
    [{ outcome: "failed" }, "Could not switch channel. Try again."],
    [{ outcome: "limited" }, "Too many tabs opened. Try again in a few minutes."],
    // A host that does not know the message answers nothing.
    [undefined, "Could not switch channel. Try again."],
  ] as const)("says what came of it for %o, then goes back", async (result, text) => {
    vi.useFakeTimers();
    const view = strip();
    const { offer: channelSwitch, answer } = offer();
    view.show(channelSwitch);
    act(() => view.button()!.click());
    await answer(result);
    expect(view.message()).toBe(text);
    expect(view.announced()).toBe(text);
    act(() => void vi.advanceTimersByTime(8_000));
    expect(view.message()).toBeUndefined();
    expect(view.announced()).toBe("");
    expect(view.channel()).toBe("prod");
  });

  it("says so when the request was lost", async () => {
    const view = strip();
    const { offer: channelSwitch, fail } = offer();
    view.show(channelSwitch);
    act(() => view.button()!.click());
    await fail();
    expect(view.message()).toBe("Could not switch channel. Try again.");
  });

  it("does not show an answer on another platform or account", async () => {
    const view = strip();
    const first = offer();
    view.show(first.offer);
    act(() => view.button()!.click());
    view.show(offer().offer);
    expect(view.message()).toBeUndefined();
    await first.answer({ outcome: "no_other_channel" });
    expect(view.message()).toBeUndefined();
    view.show(first.offer);
    expect(view.message()).toBe("No other channel to switch to right now");
  });

  it("has no button without a drop to move", () => {
    const view = strip();
    view.show();
    expect(view.button()).toBeNull();
  });
});

describe("Switch channel in the popup", () => {
  it("asks to leave the channel on screen, then looks where the drop went", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = "<div id=app></div>";
    const container = document.getElementById("app")!;
    const demo = createDemoPopupAdapter();
    const send = vi.fn(async (message: RuntimeMessage) =>
      message.type === "switchChannel"
        ? { outcome: "switched", channel: "Another" }
        : demo.send(message),
    );
    await act(async () => {
      root = createRoot(container);
      root.render(<Popup adapter={{ ...demo, send: send as PopupAdapter["send"] }} />);
    });
    const button = await vi.waitFor(() => {
      const found = container.querySelector<HTMLButtonElement>('[aria-label="Switch channel"]');
      if (!found) throw new Error("not rendered");
      return found;
    });
    const watched = container.querySelector("[data-watching-channel]")!.textContent!;
    send.mockClear();
    await act(async () => button.click());

    expect(send.mock.calls.map(([message]) => message)).toEqual([
      { type: "switchChannel", platform: "twitch", channel: expect.any(String) },
      { type: "getSnapshot" },
    ]);
    const asked = send.mock.calls[0]![0] as { channel: string };
    expect(asked.channel.toLowerCase()).toBe(watched.toLowerCase());
    expect(container.querySelector("[data-channel-switch-status]")?.textContent).toContain(
      "Another",
    );
  });
});

describe("which watches can switch channel", () => {
  const session = {
    platform: "kick",
    status: "watching",
    offlineChecks: 0,
    channel: { platform: "kick", username: "one", url: "https://kick.com/one" },
    campaignId: "campaign",
    rewardId: "reward",
  } as WatchSession;
  const campaigns = (allowedChannels?: string[]) =>
    [{ id: "campaign", allowedChannels }] as DropCampaign[];

  it("needs a drop that more than one channel can earn", () => {
    expect(canSwitchChannel(session, campaigns())).toBe(true);
    expect(canSwitchChannel(session, campaigns([]))).toBe(true);
    expect(canSwitchChannel(session, campaigns(["one", "two"]))).toBe(true);
    expect(canSwitchChannel(session, campaigns(["one"]))).toBe(false);
    expect(canSwitchChannel(session, [])).toBe(false);
  });

  it("leaves out the Watchlist, watch streaks and extensions", () => {
    expect(canSwitchChannel({ ...session, campaignId: undefined }, campaigns())).toBe(false);
    expect(canSwitchChannel({ ...session, rewardId: undefined }, campaigns())).toBe(false);
    expect(
      canSwitchChannel(
        { ...session, supplementalWatch: { id: "nopixel", tablessOnly: true } },
        campaigns(),
      ),
    ).toBe(false);
    expect(canSwitchChannel({ ...session, channel: undefined }, campaigns())).toBe(false);
  });
});
