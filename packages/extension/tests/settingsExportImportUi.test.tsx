import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Popup, createDemoPopupAdapter, screenshotVariant, type PopupAdapter } from "@lurkloot/ui";
import { buildSettingsExportPayload } from "@lurkloot/shared/settingsExport";
import { DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { resetCatalogTracking, waitForCatalog } from "./helpers/popupCatalog";

vi.mock("@lurkloot/locales", async (importOriginal) =>
  (await import("./helpers/popupCatalog")).delayedLocales(importOriginal),
);

const labels: Record<string, string> = {
  openSettings: "Open settings",
  back: "Back",
  settingsSearchPlaceholder: "Search settings…",
  settingsExportHint: "Save your settings to a file.",
  settingsExportButton: "Export settings",
  settingsImportButton: "Import settings",
  settingsImportConfirm: "This replaces your current settings.",
  settingsImportCancel: "Cancel",
  settingsImportConfirmButton: "Choose file and import",
  settingsImportFailed: "That file isn't a valid Lurkloot settings export.",
};

let root: Root | undefined;

afterEach(() => {
  resetCatalogTracking();
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

async function mount(overrides: Partial<PopupAdapter> = {}) {
  const { document, window } = parseHTML("<div id=app></div>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(Date.now()), 0),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => window.clearTimeout(handle));
  vi.stubGlobal("getComputedStyle", () => ({ direction: "ltr" }));
  const container = document.getElementById("app")!;
  const demoAdapter = createDemoPopupAdapter();
  const sentMessages: unknown[] = [];
  const send: PopupAdapter["send"] = (message) => {
    sentMessages.push(message);
    return demoAdapter.send(message);
  };
  const adapter: PopupAdapter = {
    ...demoAdapter,
    send,
    getMessage: (key, substitutions) => labels[key] ?? demoAdapter.getMessage(key, substitutions),
    exportSettings: vi.fn(),
    importSettings: vi.fn(),
    ...overrides,
  };
  await act(async () => {
    root = createRoot(container);
    root.render(
      <Popup
        adapter={adapter}
        initialState={{ preview: true, variant: screenshotVariant("settings") }}
      />,
    );
  });
  await waitForCatalog();
  return {
    container,
    exportSettings: adapter.exportSettings as ReturnType<typeof vi.fn>,
    importSettings: adapter.importSettings as ReturnType<typeof vi.fn>,
    sentMessages,
  };
}

function byText(container: Element, text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll("button")].find((item) =>
    item.textContent?.includes(text),
  );
  if (!button) throw new Error(`Missing button: ${text}`);
  return button as HTMLButtonElement;
}

function saveSettingsCalls(sentMessages: unknown[]): unknown[] {
  return sentMessages.filter((message) => (message as { type: string }).type === "saveSettings");
}

describe("settings export/import", () => {
  it("exports the current settings without a confirmation step", async () => {
    const { container, exportSettings } = await mount();

    expect(container.textContent).toContain("Export settings");
    act(() => byText(container, "Export settings").click());

    expect(exportSettings).toHaveBeenCalledTimes(1);
    const payload = exportSettings.mock.calls[0][0];
    expect(payload.kind).toBe(buildSettingsExportPayload(DEFAULT_SETTINGS).kind);
    expect(payload.settings).toBeDefined();
  });

  it("requires arm-then-confirm before importing, and cancel does not call the adapter", async () => {
    const { container, importSettings } = await mount();

    expect(container.textContent).not.toContain("Choose file and import");
    act(() => byText(container, "Import settings").click());
    expect(container.textContent).toContain("This replaces your current settings.");
    expect(importSettings).not.toHaveBeenCalled();

    act(() => byText(container, "Cancel").click());
    expect(container.textContent).not.toContain("Choose file and import");
    expect(importSettings).not.toHaveBeenCalled();
  });

  it("applies an imported settings payload on confirm", async () => {
    const imported = buildSettingsExportPayload({
      ...DEFAULT_SETTINGS,
      platform: {
        ...DEFAULT_SETTINGS.platform,
        twitch: { ...DEFAULT_SETTINGS.platform.twitch, enabled: true },
      },
    });
    const { container, importSettings, sentMessages } = await mount({
      importSettings: vi.fn().mockResolvedValue(imported),
    });

    act(() => byText(container, "Import settings").click());
    await act(async () => byText(container, "Choose file and import").click());

    expect(importSettings).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain("This replaces your current settings.");
    expect(container.textContent).not.toContain(
      "That file isn't a valid Lurkloot settings export.",
    );

    // Confirms the imported settings were actually applied through the normal
    // save path, not just parsed and discarded.
    const saved = saveSettingsCalls(sentMessages);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      settingsPatch: expect.objectContaining({
        platform: expect.objectContaining({ twitch: expect.objectContaining({ enabled: true }) }),
      }),
    });
  });

  describe("when the file's daily pause cannot be used", () => {
    const notice =
      "Settings imported, but “Daily watch pause” was turned off because its times or time zone can't be used.";
    const withPause = (start: string) => {
      const file = buildSettingsExportPayload(DEFAULT_SETTINGS);
      return {
        ...file,
        settings: {
          ...file.settings,
          watchPauseSchedule: { enabled: true, start, end: "06:00", timeZone: "Europe/Madrid" },
        },
      };
    };

    it("applies the import and says the pause was turned off", async () => {
      const { container, sentMessages } = await mount({
        importSettings: vi.fn().mockResolvedValue(withPause("24:00")),
      });

      act(() => byText(container, "Import settings").click());
      await act(async () => byText(container, "Choose file and import").click());

      expect(saveSettingsCalls(sentMessages)).toHaveLength(1);
      expect(container.textContent).not.toContain("This replaces your current settings.");
      expect(
        container.querySelector("[role=status][data-settings-import-notice]")?.textContent,
      ).toBe(notice);
    });

    it("drops the notice once a later import has nothing to report", async () => {
      const { container } = await mount({
        importSettings: vi
          .fn()
          .mockResolvedValueOnce(withPause("24:00"))
          .mockResolvedValueOnce(withPause("22:00")),
      });

      for (const expected of [true, false]) {
        act(() => byText(container, "Import settings").click());
        await act(async () => byText(container, "Choose file and import").click());
        expect(container.textContent?.includes(notice)).toBe(expected);
      }
    });
  });

  it("shows a failure message when the selected file is not a valid export", async () => {
    const { container } = await mount({
      importSettings: vi.fn().mockResolvedValue({ not: "a settings export" }),
    });

    act(() => byText(container, "Import settings").click());
    await act(async () => byText(container, "Choose file and import").click());

    expect(container.textContent).toContain("That file isn't a valid Lurkloot settings export.");
  });

  it("opens the file picker but does not save settings when the user cancels it", async () => {
    const { container, importSettings, sentMessages } = await mount({
      importSettings: vi.fn().mockResolvedValue(null),
    });

    act(() => byText(container, "Import settings").click());
    await act(async () => byText(container, "Choose file and import").click());

    // importSettings must run to open the OS file picker; cancelling it (a
    // resolved null) is what leaves the confirm panel open with no error and
    // nothing saved — distinct from the invalid-file case above.
    expect(importSettings).toHaveBeenCalledTimes(1);
    expect(saveSettingsCalls(sentMessages)).toHaveLength(0);
    expect(container.textContent).toContain("This replaces your current settings.");
    expect(container.textContent).not.toContain(
      "That file isn't a valid Lurkloot settings export.",
    );
  });
});
