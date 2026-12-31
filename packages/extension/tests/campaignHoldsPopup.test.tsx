import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import type { CampaignHold } from "@lurkloot/shared/models";

let root: Root | undefined;

function unmount() {
  if (root) act(() => root?.unmount());
  root = undefined;
}

afterEach(() => {
  unmount();
  vi.unstubAllGlobals();
});

const labels = () =>
  [...document.querySelectorAll('[data-campaign-flag="set-aside"]')].map((flag) =>
    flag.getAttribute("aria-label"),
  );

// The Queue says that a campaign was set aside, until when and why (#1448).
async function queueWith(
  hold: Partial<CampaignHold>,
  change: (snapshot: RuntimeSnapshot) => RuntimeSnapshot = (snapshot) => snapshot,
) {
  unmount();
  const { document, window } = parseHTML("<div id=app></div>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(Date.now()), 0),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => window.clearTimeout(handle));
  vi.stubGlobal("getComputedStyle", () => ({ direction: "ltr" }));

  const demo = createDemoPopupAdapter();
  const adapter: PopupAdapter = {
    ...demo,
    send: async <T,>(message: RuntimeMessage): Promise<T> => {
      const reply = await demo.send<RuntimeSnapshot | undefined>(message);
      if (message.type !== "getSnapshot" || !reply) return reply as T;
      const snapshot = structuredClone(reply);
      snapshot.state.campaignHolds = {
        twitch: [
          {
            campaignId: "tw-starfall",
            rewardId: "reward",
            watched: {},
            uncreditedMs: 0,
            channels: [],
            holds: 1,
            until: new Date(Date.now() + 30 * 60_000).toISOString(),
            ...hold,
          },
        ],
      };
      return change(snapshot) as T;
    },
  };
  const container = document.getElementById("app")!;
  await act(async () => {
    root = createRoot(container);
    root.render(<Popup adapter={adapter} />);
    await Promise.resolve();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return labels();
}

describe("a campaign set aside in the Queue", () => {
  it("says until when, and that other campaigns go first", async () => {
    const shown = await queueWith({});
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatch(
      /^Set aside until .+, because watching it earned no drop progress\. Other campaigns go first\.$/,
    );
  });

  it("says why it is watched anyway while it is the one being farmed", async () => {
    const shown = await queueWith({}, (snapshot) => {
      const session = snapshot.state.sessions.twitch;
      session.campaignId = "tw-starfall";
      session.rewardId = "tw-starfall-crate";
      session.channel!.campaignId = "tw-starfall";
      return snapshot;
    });
    expect(shown).toEqual([
      "Watching it earns no drop progress. It is still being watched because nothing else can be farmed right now.",
    ]);
  });

  it("says nothing once the hold is over, or before there was one", async () => {
    expect(await queueWith({ until: new Date(Date.now() - 1_000).toISOString() })).toEqual([]);
    expect(await queueWith({ until: undefined, holds: 0 })).toEqual([]);
  });

  it("says nothing more once the hold ends while the popup is open", async () => {
    // Nothing else changes, as while farming is paused, and the next read of
    // the state is seconds away.
    const until = Date.now() + 400;
    expect(await queueWith({ until: new Date(until).toISOString() })).toHaveLength(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, until - Date.now() + 100));
    });
    expect(labels()).toEqual([]);
  });

  it("says nothing as soon as the user pins it, before the next check", async () => {
    const pinned = await queueWith({}, (snapshot) => {
      snapshot.settings.platform.twitch.campaignPins = ["tw-starfall"];
      return snapshot;
    });
    expect(pinned).toEqual([]);
  });

  it("says nothing on a campaign that is skipped anyway", async () => {
    const excluded = await queueWith({}, (snapshot) => {
      snapshot.settings.platform.twitch.excludedCampaignIds = ["tw-starfall"];
      return snapshot;
    });
    expect(excluded).toEqual([]);
  });

  it("says nothing about another account's hold", async () => {
    const other = await queueWith({ accountId: "someone-else" }, (snapshot) => {
      snapshot.state.campaignAccounts = { twitch: "me" };
      return snapshot;
    });
    expect(other).toEqual([]);
  });
});
