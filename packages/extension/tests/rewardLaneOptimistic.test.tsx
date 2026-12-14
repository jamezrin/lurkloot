// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";
import type {
  RewardLaneSelection,
  RuntimeMessage,
  RuntimeSnapshot,
} from "@lurkloot/shared/messages";
import type { DropCampaign, DropReward } from "@lurkloot/shared/models";
import {
  PENDING_REWARD_LANE_MS,
  settlePendingRewardLanes,
  type PendingRewardLane,
} from "../../ui/src/rewardLanes";
import { deferred } from "./helpers/backgroundController";

// The popup's lane picker shows a pick from the click (#904): the background
// answers once the platform has, and the campaign shows the lane only after
// the refresh that follows.

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function laneReward(id: string, lane: string): DropReward {
  return {
    id,
    name: id,
    requiredMinutes: 20,
    watchedMinutes: 0,
    requirement: "action",
    isWatchBased: false,
    status: "in_progress",
    lane: { track: "pokemon#t", lane },
    preconditionsMet: true,
  };
}

function laneCampaign(equipped: string): DropCampaign {
  return {
    id: "evolutions",
    platform: "twitch",
    name: "Pokemon Evolutions",
    brand: "Pokemon",
    categories: [{ id: "490655", name: "Pokémon GO" }],
    sitewide: true,
    status: "active",
    eligibility: "eligible",
    accountLinked: true,
    endsAt: "2099-01-30T22:59:59.999Z",
    rewards: [laneReward("Haunter", "gastly"), laneReward("Ivysaur", "bulbasaur")],
    laneChoices: [
      {
        track: "pokemon#t",
        lanes: [
          { lane: "gastly", name: "Haunter", equipped: equipped === "gastly" },
          { lane: "bulbasaur", name: "Ivysaur", equipped: equipped === "bulbasaur" },
        ],
      },
    ],
  };
}

// With `account`, as a host that chooses one of several accounts renders it.
async function renderPopup(
  selectLane: () => Promise<RewardLaneSelection | undefined>,
  account?: string,
) {
  document.body.innerHTML = "<div id=app></div>";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const demo = createDemoPopupAdapter();
  const live = { equipped: "gastly", account };
  const send = vi.fn(async (message: RuntimeMessage) => {
    if (message.type === "selectRewardLane") return selectLane();
    const reply = await demo.send<RuntimeSnapshot>(message);
    if (message.type !== "getSnapshot" && message.type !== "tickNow") return reply;
    return {
      ...reply,
      ...(live.account ? { accountKeys: { twitch: live.account, kick: "kick" } } : {}),
      state: {
        ...reply.state,
        campaigns: { ...reply.state.campaigns, twitch: [laneCampaign(live.equipped)] },
      },
    };
  });
  const adapter: PopupAdapter = { ...demo, send: send as PopupAdapter["send"] };
  const container = document.getElementById("app")!;
  let onKick = false;
  const windowFrame = () =>
    live.account
      ? {
          selection: onKick
            ? { key: "kick", platform: "kick" as const }
            : { key: live.account, platform: "twitch" as const },
        }
      : undefined;
  await act(async () => {
    root = createRoot(container);
    root.render(<Popup adapter={adapter} windowFrame={windowFrame()} />);
    await Promise.resolve();
  });
  await openCampaign(container);
  const render = () =>
    act(async () => root!.render(<Popup adapter={adapter} windowFrame={windowFrame()} />));
  const choose = async (next: string) => {
    live.account = next;
    onKick = false;
    await render();
    await openCampaign(container);
  };
  const chooseKick = () => {
    onKick = true;
    return render();
  };
  return { container, send, live, choose, chooseKick };
}

async function openCampaign(container: HTMLElement) {
  await vi.waitFor(() => {
    if (!container.querySelector('button[data-view="queue"]')) throw new Error("not rendered");
  });
  act(() => container.querySelector<HTMLButtonElement>('button[data-view="queue"]')?.click());
  // Wherever the demo's filters put the campaign, open its group.
  await vi.waitFor(() => {
    if (!container.querySelector("[data-queue-disclosure]")) throw new Error("queue not rendered");
  });
  for (const disclosure of container.querySelectorAll<HTMLButtonElement>(
    '[data-queue-disclosure][aria-expanded="false"]',
  ))
    act(() => disclosure.click());
  const card = [...container.querySelectorAll("article")].find((article) =>
    article.textContent?.includes("Pokemon Evolutions"),
  );
  act(() => card?.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')?.click());
}

const lane = (container: Element, id: string) =>
  container.querySelector<HTMLButtonElement>(`[data-lane="${id}"]`);

describe("reward lane picker in the popup", () => {
  it("shows the pick before the background answers and keeps it once taken", async () => {
    const reply = deferred<RewardLaneSelection | undefined>();
    const { container, send } = await renderPopup(() => reply.promise);
    expect(lane(container, "gastly")?.getAttribute("aria-pressed")).toBe("true");

    act(() => lane(container, "bulbasaur")?.click());

    // Before any answer: the picked lane is the equipped one.
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "selectRewardLane" }));
    expect(lane(container, "bulbasaur")?.getAttribute("aria-pressed")).toBe("true");
    expect(lane(container, "gastly")?.getAttribute("aria-pressed")).toBe("false");

    await act(async () => reply.resolve({ selected: true }));
    // Taken, but the campaign has not been refreshed yet: the pick stays.
    expect(lane(container, "bulbasaur")?.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("[data-lane-failed]")).toBeNull();
  });

  it("goes back to the equipped lane and says so when the pick is refused", async () => {
    const reply = deferred<RewardLaneSelection | undefined>();
    const { container } = await renderPopup(() => reply.promise);

    act(() => lane(container, "bulbasaur")?.click());
    expect(lane(container, "bulbasaur")?.getAttribute("aria-pressed")).toBe("true");

    await act(async () => reply.resolve({ selected: false }));
    expect(lane(container, "gastly")?.getAttribute("aria-pressed")).toBe("true");
    expect(lane(container, "bulbasaur")?.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector("[data-lane-failed]")?.getAttribute("role")).toBe("alert");

    // Picking again clears the failure.
    act(() => lane(container, "bulbasaur")?.click());
    expect(container.querySelector("[data-lane-failed]")).toBeNull();
  });

  it("goes back when the request itself fails", async () => {
    const { container } = await renderPopup(() => Promise.reject(new Error("gone")));

    await act(async () => lane(container, "bulbasaur")?.click());
    expect(lane(container, "gastly")?.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("[data-lane-failed]")).not.toBeNull();
  });
});

// Two accounts can have the same campaign.
it("shows neither a pick nor its late refusal under another account", async () => {
  const reply = deferred<RewardLaneSelection | undefined>();
  const { container, choose } = await renderPopup(() => reply.promise, "twitch");
  act(() => lane(container, "bulbasaur")?.click());
  expect(lane(container, "bulbasaur")?.getAttribute("aria-pressed")).toBe("true");

  await choose("twitch-2");
  expect(lane(container, "gastly")?.getAttribute("aria-pressed")).toBe("true");
  await act(async () => reply.resolve({ selected: false }));
  expect(container.querySelector("[data-lane-failed]")).toBeNull();
});

it.each(["pick", "refusal"])(
  "shows no %s of an account that was replaced while the other platform was on screen",
  async (what) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const reply = deferred<RewardLaneSelection | undefined>();
    const { container, live, choose, chooseKick } = await renderPopup(
      () => reply.promise,
      "twitch",
    );
    await act(async () => lane(container, "bulbasaur")?.click());
    if (what === "refusal") await act(async () => reply.resolve({ selected: false }));
    await chooseKick();
    // The next poll has another Twitch account, with the same campaign.
    live.account = "twitch-2";
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    if (what === "pick") await act(async () => reply.resolve({ selected: false }));
    await choose("twitch-2");
    expect(lane(container, "gastly")?.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("[data-lane-failed]")).toBeNull();
  },
);

// The ordinary change of platform takes nothing back.
it("still shows a pick when the user comes back from the other platform", async () => {
  const reply = deferred<RewardLaneSelection | undefined>();
  const { container, choose, chooseKick } = await renderPopup(() => reply.promise, "twitch");
  act(() => lane(container, "bulbasaur")?.click());
  await chooseKick();
  await choose("twitch");
  expect(lane(container, "bulbasaur")?.getAttribute("aria-pressed")).toBe("true");
});

describe("settling picked lanes", () => {
  const pick: PendingRewardLane = {
    platform: "twitch",
    campaignId: "evolutions",
    track: "pokemon#t",
    lane: "bulbasaur",
    requestId: 1,
    selectedAt: 1_000,
  };
  const pending = { key: pick };

  it("keeps a pick the campaign does not show yet", () => {
    const campaigns = { twitch: [laneCampaign("gastly")], kick: [] };
    expect(settlePendingRewardLanes(pending, campaigns, 2_000)).toBe(pending);
  });

  it("drops a pick once the campaign shows it", () => {
    const campaigns = { twitch: [laneCampaign("bulbasaur")], kick: [] };
    expect(settlePendingRewardLanes(pending, campaigns, 2_000)).toEqual({});
  });

  it("drops a pick whose campaign is gone", () => {
    expect(settlePendingRewardLanes(pending, { twitch: [], kick: [] }, 2_000)).toEqual({});
  });

  it("lets the platform's report win once a taken pick is old", () => {
    const campaigns = { twitch: [laneCampaign("gastly")], kick: [] };
    expect(
      settlePendingRewardLanes(pending, campaigns, 1_000 + PENDING_REWARD_LANE_MS + 1),
    ).toEqual({});
    // A pick still in flight is never timed out.
    const inFlight = { key: { ...pick, selectedAt: undefined } };
    expect(settlePendingRewardLanes(inFlight, campaigns, Number.MAX_SAFE_INTEGER)).toBe(inFlight);
  });
});
