import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";
import { catalogDelay, resetCatalogTracking, waitForCatalog } from "./helpers/popupCatalog";

vi.mock("@lurkloot/locales", async (importOriginal) =>
  (await import("./helpers/popupCatalog")).delayedLocales(importOriginal),
);

let root: Root | undefined;

afterEach(() => {
  resetCatalogTracking();
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mountWithSnapshots(
  authStatuses: Array<RuntimeSnapshot["state"]["authHealth"]["twitch"]>,
  twitchSession?: Partial<RuntimeSnapshot["state"]["sessions"]["twitch"]>,
) {
  vi.useFakeTimers();
  const { document, window } = parseHTML("<div id=app></div>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(Date.now());
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("getComputedStyle", () => ({ direction: "ltr", columnGap: "0" }));

  const demo = createDemoPopupAdapter();
  const base = await demo.send<RuntimeSnapshot>({ type: "getSnapshot" });
  let index = 0;
  const snapshots = authStatuses.map((authHealth) => ({
    ...base,
    settings: {
      ...base.settings,
      running: true,
      twitchExtensions: {
        ...base.settings.twitchExtensions,
        nopixel: {
          ...base.settings.twitchExtensions.nopixel,
          enabled: Boolean(twitchSession?.supplementalWatch),
        },
      },
      platform: {
        ...base.settings.platform,
        twitch: { ...base.settings.platform.twitch, enabled: true },
      },
    },
    state: {
      ...base.state,
      authHealth: { ...base.state.authHealth, twitch: authHealth },
      sessions: {
        ...base.state.sessions,
        twitch: {
          ...base.state.sessions.twitch,
          message: "secret-cookie=must-not-render",
          status: "watching" as const,
          ...twitchSession,
        },
      },
    },
  }));
  const sent: RuntimeMessage[] = [];
  const send = async <T,>(message: RuntimeMessage): Promise<T> => {
    sent.push(message);
    if (message.type === "getSnapshot") {
      const result = snapshots[Math.min(index, snapshots.length - 1)];
      index += 1;
      return result as T;
    }
    return demo.send<T>(message);
  };
  const adapter: PopupAdapter = {
    ...demo,
    send,
    getStorage: async () => ({ "popup:selectedPlatform": "twitch" }),
  };
  const container = document.getElementById("app")!;
  await act(async () => {
    root = createRoot(container);
    root.render(<Popup adapter={adapter} />);
  });
  await waitForCatalog();
  return { container, sent };
}

describe("popup authentication health", () => {
  // Guards the race these mount helpers used to lose: the copy below is only
  // present once the catalog import resolves. This file installs fake timers, so
  // it also covers waitForCatalog advancing them instead of waiting on a
  // setTimeout that would never fire.
  it("renders translated copy even when the catalog import resolves late", async () => {
    catalogDelay.ticks = 300;

    const { container } = await mountWithSnapshots([
      {
        status: "missing_credentials",
        reasonCode: "credentials_missing",
      },
    ]);

    expect(container.querySelector("[data-automation-state]")?.textContent).toContain(
      "Needs sign-in",
    );
    expect(container.textContent).not.toContain("authNeedsSignIn");
  });

  it("keeps the header, platform bar, and status line consistent in a degraded state", async () => {
    const { container } = await mountWithSnapshots([
      {
        status: "missing_credentials",
        reasonCode: "credentials_missing",
      },
    ]);

    const status = container.querySelector('[data-automation-state="needs_sign_in"]');
    expect(status).not.toBeNull();
    expect(status?.textContent).toContain("Needs sign-in");
    expect(container.querySelector('[data-platform-status="twitch"]')?.textContent).toContain(
      "Twitch",
    );
    expect(
      container.querySelector('[data-platform-status="twitch"]')?.getAttribute("data-state"),
    ).toBe("needs_sign_in");
    expect(container.textContent).not.toContain("secret-cookie=must-not-render");
  });

  it("recovers from sign-in on the existing snapshot refresh without changing automation", async () => {
    const { container, sent } = await mountWithSnapshots([
      { status: "missing_credentials", reasonCode: "credentials_missing" },
      { status: "healthy", checkedAt: "2026-07-22T20:00:00.000Z" },
    ]);

    expect(container.querySelector('[data-automation-state="needs_sign_in"]')).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(container.querySelector('[data-automation-state="running"]')).not.toBeNull();
    expect(
      container.querySelector('[data-platform-status="twitch"]')?.getAttribute("data-state"),
    ).toBe("running");
    expect(sent).not.toContainEqual(expect.objectContaining({ type: "setAutomation" }));
  });

  it("renders one canonical starting state after the enable request settles", async () => {
    const { container } = await mountWithSnapshots(
      [{ status: "healthy", checkedAt: "2026-07-29T19:00:00.000Z" }],
      { status: "starting", message: "Starting automation" },
    );

    const hero = container.querySelector('[data-automation-state="starting"]');
    expect(hero).not.toBeNull();
    expect(hero?.textContent).toContain("Starting");
    expect(hero?.textContent).toContain("Starting automation...");
  });

  it.each(["paused", "idle"] as const)(
    "does not mark a retained provider active when session is %s",
    async (status) => {
      const { container } = await mountWithSnapshots([{ status: "healthy" }], {
        status,
        watchMode: "tabless",
        supplementalWatch: { id: "nopixel", tablessOnly: true },
      });
      // Each provider is its own rail destination now.
      act(() => {
        container.querySelector<HTMLButtonElement>('button[data-view="nopixel"]')?.click();
      });
      const provider = container.querySelector('[aria-label="NoPixelV"]');
      expect(provider).not.toBeNull();
      expect(provider?.hasAttribute("aria-current")).toBe(false);
      expect(provider?.querySelector(".lurk-live-dot")).toBeNull();
    },
  );

  it("marks a provider that is being watched as active", async () => {
    const { container } = await mountWithSnapshots([{ status: "healthy" }], {
      status: "watching",
      watchMode: "tabless",
      supplementalWatch: { id: "nopixel", tablessOnly: true },
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('button[data-view="nopixel"]')?.click();
    });
    const provider = container.querySelector('[aria-label="NoPixelV"]');
    expect(provider).not.toBeNull();
    expect(provider?.querySelector(".lurk-live-dot")).not.toBeNull();
  });

  it("keeps a stale disabled session paused after automation is re-enabled", async () => {
    const { container } = await mountWithSnapshots(
      [{ status: "healthy", checkedAt: "2026-07-29T19:00:00.000Z" }],
      { status: "idle", message: "Automation disabled", reasonCode: "automation_disabled" },
    );

    const hero = container.querySelector('[data-automation-state="paused"]');
    expect(hero).not.toBeNull();
    expect(hero?.textContent).toContain("Paused");
    expect(hero?.textContent).not.toContain("Automation disabled");
  });
});
