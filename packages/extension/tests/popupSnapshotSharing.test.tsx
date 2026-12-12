import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/popup-ui";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import { structuralShare } from "../../popup-ui/src/structuralShare";

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("structuralShare", () => {
  it("returns the previous value when nothing changed", () => {
    const previous = { a: [1, { b: "x" }], c: { d: null, e: true } };
    expect(structuralShare(previous, structuredClone(previous))).toBe(previous);
  });

  it("keeps the identity of every unchanged branch", () => {
    const previous = { campaigns: { twitch: [{ id: "1" }, { id: "2" }], kick: [{ id: "3" }] } };
    const next = structuredClone(previous);
    next.campaigns.twitch[1] = { id: "2b" };
    const shared = structuralShare(previous, next);
    expect(shared).not.toBe(previous);
    expect(shared).toEqual(next);
    expect(shared.campaigns.kick).toBe(previous.campaigns.kick);
    expect(shared.campaigns.twitch[0]).toBe(previous.campaigns.twitch[0]);
    expect(shared.campaigns.twitch[1]).toEqual({ id: "2b" });
  });

  it("notices added, removed and renamed keys and resized arrays", () => {
    const previous: Record<string, unknown> = { a: 1, b: [1, 2] };
    expect(structuralShare(previous, { a: 1, b: [1, 2], c: 3 })).toEqual({ a: 1, b: [1, 2], c: 3 });
    expect(structuralShare(previous, { a: 1 })).toEqual({ a: 1 });
    expect(structuralShare(previous, { a: 1, c: [1, 2] })).toEqual({ a: 1, c: [1, 2] });
    expect(structuralShare(previous, { a: 1, b: [1] })).toEqual({ a: 1, b: [1] });
    expect(structuralShare(previous, { a: 1, b: [1, 2, 3] })).toEqual({ a: 1, b: [1, 2, 3] });
  });

  it("does not share class instances or treat undefined keys as missing", () => {
    const date = new Date(0);
    expect(structuralShare({ at: date }, { at: new Date(0) }).at).not.toBe(date);
    expect(structuralShare<Record<string, unknown>>({ a: undefined }, { b: undefined })).toEqual({
      b: undefined,
    });
  });
});

// Every poll's snapshot is a fresh object graph from message passing. An
// unchanged one must not re-render the popup.
describe("popup snapshot poll", () => {
  it("does not re-render when the polled snapshot is unchanged", async () => {
    const { document, window } = parseHTML("<div id=app></div>");
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", document);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      window.setTimeout(() => callback(Date.now()), 0),
    );
    vi.stubGlobal("cancelAnimationFrame", (handle: number) => window.clearTimeout(handle));
    vi.stubGlobal("getComputedStyle", () => ({ direction: "ltr" }));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

    const demo = createDemoPopupAdapter();
    let polls = 0;
    let changed = false;
    // The demo advances its own progress on every read, so the poll replays
    // one frozen snapshot instead.
    let frozen: RuntimeSnapshot | undefined;
    const adapter: PopupAdapter = {
      ...demo,
      send: async <T,>(message: RuntimeMessage): Promise<T> => {
        const reply = await demo.send<RuntimeSnapshot>(message);
        if (message.type !== "getSnapshot") return reply as T;
        polls += 1;
        frozen ??= structuredClone(reply);
        const fresh = structuredClone(frozen);
        if (changed) fresh.state.campaigns.twitch = fresh.state.campaigns.twitch.slice(1);
        return fresh as T;
      },
    };
    let commits = 0;
    const container = document.getElementById("app")!;
    await act(async () => {
      root = createRoot(container);
      root.render(
        <Profiler id="popup" onRender={() => (commits += 1)}>
          <Popup adapter={adapter} />
        </Profiler>,
      );
      await Promise.resolve();
    });
    // Let the startup work (the message catalogs, the first effects) settle.
    for (let index = 0; index < 5; index += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
    }

    // The tips banner rotates on its own timer while visible; hide it.
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    const poll = () =>
      act(async () => {
        vi.advanceTimersByTime(5000);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    // React may render the component once before its first bail-out on an
    // identical state, so measure from the second poll on.
    await poll();
    const settledCommits = commits;
    const settledPolls = polls;
    for (let index = 0; index < 3; index += 1) await poll();
    expect(polls).toBe(settledPolls + 3);
    expect(commits).toBe(settledCommits);

    changed = true;
    await poll();
    expect(commits).toBeGreaterThan(settledCommits);
  });
});
