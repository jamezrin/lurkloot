// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoPopupAdapter, Popup, type PopupAdapter } from "@lurkloot/ui";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import type { Platform } from "@lurkloot/shared/models";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { accountOwnSettings } from "@lurkloot/shared/settingScopes";
import { buildSettingsExportPayload } from "@lurkloot/shared/settingsExport";
import { settingsOf, storedSettings, withSettingsEdit } from "../../ui/src/accountSettings";

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Save = Extract<RuntimeMessage, { type: "saveSettings" }>;

const t = (key: string) => key;

// The popup over a host that stores settings. With `perAccount`, Kick's order
// and claiming differ from Twitch's and from what `settings` says. Saves wait
// for `answer` once `hold` is set.
async function renderPopup(
  {
    perAccount,
    platform = "twitch",
    ...extra
  }: { perAccount: boolean; platform?: Platform } & Partial<PopupAdapter>,
  onSend?: (...args: Parameters<PopupAdapter["send"]>) => void,
) {
  document.body.innerHTML = "<div id=app></div>";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const demo = createDemoPopupAdapter();
  const base = await demo.send<RuntimeSnapshot>({ type: "getSnapshot" });
  // A second Kick campaign, which ends sooner and has more channels, so each
  // order puts another one first.
  const arena = base.state.campaigns.kick.find(({ id }) => id === "kick-arena")!;
  base.state.campaigns.kick.push({
    ...arena,
    id: "kick-open",
    endsAt: new Date(Date.parse(arena.endsAt!) - 3_600_000).toISOString(),
    allowedChannels: [...arena.allowedChannels!, "another", "onemore"],
  });
  const defaults = accountOwnSettings(DEFAULT_SETTINGS);
  let host: RuntimeSnapshot = perAccount
    ? {
        ...base,
        accountSettings: {
          twitch: defaults,
          kick: { ...defaults, autoClaim: false, priorityMode: "lowest_availability" },
        },
      }
    : base;
  const saves: Save[] = [];
  const held: Array<(failure?: Error) => void> = [];
  const control = { hold: false };
  const adapter: PopupAdapter = {
    ...demo,
    getMessage: t,
    getStorage: async () => ({ "popup:selectedPlatform": platform }),
    ...extra,
    send: async <T,>(...args: Parameters<PopupAdapter["send"]>) => {
      const [message] = args;
      onSend?.(...args);
      if (message.type === "saveSettings") {
        saves.push(message);
        const failure = control.hold
          ? await new Promise<Error | undefined>((resolve) => held.push(resolve))
          : undefined;
        if (failure) throw failure;
        host = {
          ...host,
          ...withSettingsEdit(
            storedSettings(host),
            message.settingsPatch,
            message.accountPlatform ?? "twitch",
          ),
        };
        return structuredClone(host) as T;
      }
      if (message.type === "setTwitchExtensionEnabled") return { enabled: message.enabled } as T;
      if (message.type === "getSnapshot" || message.type === "tickNow")
        return structuredClone(host) as T;
      return demo.send<T>(message);
    },
  };
  const container = document.getElementById("app")!;
  await act(async () => {
    root = createRoot(container);
    root.render(<Popup adapter={adapter} />);
  });
  await vi.waitFor(() => expect(container.querySelector("[data-queue-strategy]")).not.toBeNull());
  return {
    container,
    saves,
    control,
    host: () => host,
    answer: (failure?: Error) =>
      act(async () => {
        held.shift()!(failure);
      }),
  };
}

async function click(element: Element | null | undefined) {
  if (!element) throw new Error("element missing");
  await act(async () => {
    (element as HTMLElement).click();
  });
}

// The popup shows a refused save by taking the edit back, and lets the save
// itself reject.
async function withRejectionExpected(run: () => Promise<void>) {
  const unhandled = vi.fn();
  process.on("unhandledRejection", unhandled);
  try {
    await run();
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  } finally {
    process.off("unhandledRejection", unhandled);
  }
  expect(unhandled).toHaveBeenCalledTimes(1);
}

const order = (container: Element) =>
  container.querySelector<HTMLElement>("[data-queue-strategy]")?.dataset.value;

async function chooseOrder(container: Element, value: string) {
  await click(container.querySelector("[data-queue-strategy]"));
  await click(
    [...document.querySelectorAll("[role=option]")].find(
      (option) => (option as HTMLElement).dataset.value === value,
    ),
  );
}

const showPlatform = (container: Element, platform: Platform) =>
  click(container.querySelector(`[data-platform-status="${platform}"]`));

describe("a host with one value for both platforms", () => {
  it("gets the same message as ever for the campaign order", async () => {
    const { container, saves } = await renderPopup({ perAccount: false, platform: "kick" });
    await chooseOrder(container, "lowest_availability");
    expect(saves).toStrictEqual([
      {
        type: "saveSettings",
        settingsPatch: { priorityMode: "lowest_availability" },
        tickAfterSave: true,
        tickAfterSavePlatforms: undefined,
      },
    ]);
  });

  it("gets every change as the message alone, without accounts", async () => {
    const changes: unknown[][] = [];
    const { container } = await renderPopup({ perAccount: false }, (...args) => {
      if (!/^get/.test(args[0].type)) changes.push(args);
    });
    await chooseOrder(container, "lowest_availability");
    await click(container.querySelector("[data-run-switch]"));
    await vi.waitFor(() =>
      expect(changes.map(([message]) => (message as RuntimeMessage).type)).toEqual([
        "saveSettings",
        "setAutomation",
      ]),
    );
    expect(changes.map(({ length }) => length)).toEqual([1, 1]);
  });
});

describe("a host with settings per account", () => {
  it("keeps edits made on two platforms apart while they save", async () => {
    const { container, control, saves, answer } = await renderPopup({ perAccount: true });
    expect(order(container)).toBe("ending_soonest");
    control.hold = true;
    await chooseOrder(container, "lowest_availability");
    await showPlatform(container, "kick");
    expect(order(container)).toBe("lowest_availability");
    await chooseOrder(container, "ending_soonest");

    // Twitch's save lands with a snapshot that lacks Kick's edit, which is
    // replayed over it.
    await answer();
    expect(order(container)).toBe("ending_soonest");
    await showPlatform(container, "twitch");
    expect(order(container)).toBe("lowest_availability");

    await withRejectionExpected(() => answer(new Error("refused")));
    expect(order(container)).toBe("lowest_availability");
    await showPlatform(container, "kick");
    expect(order(container)).toBe("lowest_availability");
    expect(saves.map(({ accountPlatform }) => accountPlatform)).toEqual(["twitch", "kick"]);
  });

  it("ranks the viewed account's campaigns by its own order as soon as it changes", async () => {
    const { container, control } = await renderPopup({ perAccount: true, platform: "kick" });
    const queued = () =>
      [...container.querySelectorAll("[data-queue-group] [data-campaign-id]")].map((row) =>
        row.getAttribute("data-campaign-id"),
      );
    expect(queued()).toEqual(["kick-arena", "kick-open"]);
    control.hold = true;
    await chooseOrder(container, "ending_soonest");
    expect(queued()).toEqual(["kick-open", "kick-arena"]);
  });

  it("keeps an edit that is still saving when a poll answers", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { container, control, answer } = await renderPopup({ perAccount: true });
    control.hold = true;
    await chooseOrder(container, "lowest_availability");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(order(container)).toBe("lowest_availability");
    await answer();
    expect(order(container)).toBe("lowest_availability");
  });

  it("shows a Twitch Extension's switch as Twitch has it while Kick is on screen", async () => {
    const { container, host } = await renderPopup({
      perAccount: true,
      platform: "kick",
      requestTwitchExtensionPermission: async () => true,
    });
    const kick = host().accountSettings!.kick;
    await click(container.querySelector('button[data-view="settings"]'));
    const toggle = () =>
      container.querySelector('[id="settings-section-twitch.extensions"] button[role="switch"]');
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    expect(toggle()!.getAttribute("aria-checked")).toBe("false");
    await click(toggle());
    await vi.waitFor(() => expect(toggle()!.getAttribute("aria-checked")).toBe("true"));
    expect(host().accountSettings!.kick).toEqual(kick);
  });

  it("exports what the viewed account has, and imports into it", async () => {
    const exportSettings = vi.fn();
    const file = buildSettingsExportPayload({
      ...DEFAULT_SETTINGS,
      skipUnfinishableRewards: !DEFAULT_SETTINGS.skipUnfinishableRewards,
      pollIntervalMinutes: 9,
    });
    const { container, saves, host } = await renderPopup({
      perAccount: true,
      platform: "kick",
      exportSettings,
      importSettings: async () => file,
    });
    const twitch = host().accountSettings!.twitch;
    const button = (key: string) =>
      [...container.querySelectorAll("button")].find((each) => each.textContent?.trim() === key);
    await click(container.querySelector('button[data-view="settings"]'));
    await vi.waitFor(() => expect(button("settingsExportButton")).toBeDefined());
    await click(button("settingsExportButton"));
    expect(exportSettings.mock.calls[0]![0].settings).toMatchObject({
      autoClaim: false,
      priorityMode: "lowest_availability",
    });

    await click(button("settingsImportButton"));
    await click(button("settingsImportConfirmButton"));
    expect(saves).toHaveLength(1);
    // Shared settings change too, so every account ticks.
    expect(saves[0]).toMatchObject({ accountPlatform: "kick", tickAfterSave: true });
    expect(saves[0]!.tickAfterSavePlatforms).toBeUndefined();
    expect(host().accountSettings!.twitch).toEqual(twitch);
    expect(settingsOf(host(), "kick")).toMatchObject({
      skipUnfinishableRewards: !DEFAULT_SETTINGS.skipUnfinishableRewards,
      autoClaim: true,
      pollIntervalMinutes: 9,
    });
  });
});
