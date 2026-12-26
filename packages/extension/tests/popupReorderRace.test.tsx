import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import type { TwitchPlatformSettings } from "@lurkloot/shared/models";

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

type DragManager = { monitor: { dispatch(type: "dragend", event: unknown): void } };

/** The manager of the DragDropProvider the element is in. Only a real drag
 * reaches it otherwise, and a drag needs layout, which linkedom has not. */
function dragManagerOf(element: Element): DragManager {
  const key = Object.keys(element).find((name) => name.startsWith("__reactFiber$"))!;
  type Fiber = { return: Fiber | null; memoizedProps: { value?: Partial<DragManager> } | null };
  let fiber: Fiber | null = (element as unknown as Record<string, Fiber>)[key]!;
  while (fiber) {
    if (fiber.memoizedProps?.value?.monitor) return fiber.memoizedProps.value as DragManager;
    fiber = fiber.return;
  }
  throw new Error("The element is not in a sortable list");
}

const LISTS = [
  {
    view: "queue",
    twitch: { campaignPins: ["tw-marathon", "tw-starfall"] },
    movedId: "tw-marathon",
    stored: (twitch: TwitchPlatformSettings) => twitch.campaignPins,
    reordered: ["tw-starfall", "tw-marathon"],
  },
  {
    view: "games",
    twitch: {
      favouriteCategories: [
        { id: "starfall arena", name: "Starfall Arena" },
        { id: "neon drift", name: "Neon Drift" },
      ],
    },
    movedId: "starfall arena",
    stored: (twitch: TwitchPlatformSettings) => twitch.favouriteCategories.map(({ id }) => id),
    reordered: ["neon drift", "starfall arena"],
  },
  {
    view: "watchlist",
    twitch: { watchlistChannels: ["rivalspilot", "lootforge"] },
    movedId: "rivalspilot",
    stored: (twitch: TwitchPlatformSettings) => twitch.watchlistChannels,
    reordered: ["lootforge", "rivalspilot"],
  },
];

// The drag library runs a drop's handler in a React transition, so the new
// order waits at low priority. The save can be answered before React has
// rendered it. The answer goes first then, and React runs its updater again on
// every render until the transition is in: with a new snapshot each time, the
// popup's own snapshot effect kept rendering it, until React gave up (error
// #185) and unmounted the popup.
describe("a reorder whose save is answered before the drop has rendered", () => {
  it.each(LISTS)(
    "settles in the $view list",
    async ({ view, twitch, movedId, stored, reordered }) => {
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
      let current = await demo.send<RuntimeSnapshot>({ type: "getSnapshot" });
      const withTwitch = (patch: Partial<TwitchPlatformSettings>): RuntimeSnapshot => ({
        ...current,
        settings: {
          ...current.settings,
          platform: {
            ...current.settings.platform,
            twitch: { ...current.settings.platform.twitch, ...patch },
          },
        },
      });
      current = withTwitch(twitch);
      let saves = 0;
      const adapter: PopupAdapter = {
        ...demo,
        send: async <T,>(message: RuntimeMessage): Promise<T> => {
          if (message.type === "saveSettings") {
            saves += 1;
            current = withTwitch(
              message.settingsPatch.platform!.twitch as Partial<TwitchPlatformSettings>,
            );
          } else if (message.type !== "getSnapshot") return demo.send<T>(message);
          return structuredClone(current) as T;
        },
      };
      let commits = 0;
      const container = document.getElementById("app")!;
      const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 0))));
      await act(async () => {
        root = createRoot(container);
        root.render(
          <Profiler
            id="popup"
            onRender={() => {
              commits += 1;
              // An endless render loop would hang the run, timeout included.
              if (commits > 100) throw new Error(`The ${view} list never stops rendering`);
            }}
          >
            <Popup adapter={adapter} />
          </Profiler>,
        );
      });
      await settle();
      await act(async () =>
        container.querySelector<HTMLButtonElement>(`button[data-view="${view}"]`)!.click(),
      );
      await settle();

      const handle = container.querySelector('button[aria-label^="Reorder"]')!;
      expect(handle).not.toBeNull();
      commits = 0;
      await act(async () => {
        dragManagerOf(handle).monitor.dispatch("dragend", {
          canceled: false,
          operation: {
            canceled: false,
            source: { id: movedId, initialIndex: 0, index: 1 },
            target: { id: movedId },
          },
        });
        // Let the save be answered while the drop's render still waits.
        await vi.waitFor(() => expect(saves).toBe(1));
        await new Promise((done) => setTimeout(done, 0));
      });

      expect(stored(current.settings.platform.twitch)).toEqual(reordered);
      expect(commits).toBeLessThan(10);
      expect(container.querySelector('button[aria-label^="Reorder"]')).not.toBeNull();
    },
  );
});
