// @vitest-environment happy-dom
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MessageCatalog } from "@lurkloot/shared/i18n";
import type { RuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import type { LanguageOverride } from "@lurkloot/shared/models";
import en from "@lurkloot/locales/messages/en.json";
import { needsFallbackCatalog } from "../../popup-ui/src/translator";

// The English catalog resolves only when a test releases it, so its arrival is
// a render of its own however fast the machine loads it.
const { loadCatalog, englishGate } = vi.hoisted(() => {
  let release: () => void = () => {};
  const englishGate = {
    promise: Promise.resolve(),
    reset() {
      englishGate.promise = new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    release: () => release(),
  };
  return { loadCatalog: vi.fn(), englishGate };
});
vi.mock("@lurkloot/locales", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@lurkloot/locales")>();
  loadCatalog.mockImplementation(async (locale: Parameters<typeof actual.loadCatalog>[0]) => {
    if (locale === "en") await englishGate.promise;
    return actual.loadCatalog(locale);
  });
  return { ...actual, loadCatalog };
});

const { createDemoPopupAdapter, Popup } = await import("@lurkloot/popup-ui");
type PopupAdapter = import("@lurkloot/popup-ui").PopupAdapter;

const english = en as MessageCatalog;

// browser.i18n.getMessage in an extension whose default_locale is en: every
// key the catalog carries answers in English when the UI locale lacks it.
function browserGetMessage(key: string, substitutions?: string | string[]): string {
  const message = english[key]?.message;
  if (message === undefined) return "";
  const values = Array.isArray(substitutions)
    ? substitutions
    : substitutions
      ? [substitutions]
      : [];
  return message.replace(/\$(\d)/g, (_, index: string) => values[Number(index) - 1] ?? "");
}

let root: Root | undefined;

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

afterEach(() => {
  englishGate.release();
  if (root) act(() => root?.unmount());
  root = undefined;
  loadCatalog.mockClear();
});

// Until the popup is on screen, every catalog but a held English one has
// loaded and applied, and nothing has committed for a few rounds.
async function settle(container: HTMLElement, commitCount: () => number): Promise<void> {
  let quiet = 0;
  for (let round = 0; round < 200 && quiet < 4; round += 1) {
    const before = commitCount();
    await act(async () => {
      await Promise.all(
        loadCatalog.mock.calls.flatMap(([locale], index) =>
          locale === "en" ? [] : [loadCatalog.mock.results[index]?.value],
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    const settled = commitCount() === before && container.querySelector("main[data-view]") !== null;
    quiet = settled ? quiet + 1 : 0;
  }
}

async function mountPopup(options: {
  fallsBack: boolean | undefined;
  languageOverride: LanguageOverride;
}): Promise<{ commitsOnceEnglishArrives: () => Promise<number>; container: HTMLElement }> {
  englishGate.reset();
  const demo = createDemoPopupAdapter();
  const adapter: PopupAdapter = {
    ...demo,
    getMessage: browserGetMessage,
    getMessageFallsBackToEnglish: options.fallsBack,
    send: async <T,>(message: RuntimeMessage): Promise<T> => {
      const reply = await demo.send<RuntimeSnapshot>(message);
      if (message.type !== "getSnapshot") return reply as T;
      const snapshot = structuredClone(reply);
      snapshot.settings.languageOverride = options.languageOverride;
      return snapshot as T;
    },
  };
  // Hidden, so the tips banner's rotation timer adds no commits of its own.
  Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
  const container = document.createElement("div");
  document.body.append(container);
  let commits = 0;
  await act(async () => {
    root = createRoot(container);
    root.render(
      <Profiler id="popup" onRender={() => (commits += 1)}>
        <Popup adapter={adapter} />
      </Profiler>,
    );
  });
  await settle(container, () => commits);
  return {
    container,
    // Releases the held English catalog and counts the commits that follow.
    commitsOnceEnglishArrives: async () => {
      const before = commits;
      englishGate.release();
      await settle(container, () => commits);
      return commits - before;
    },
  };
}

function englishLoads(): number {
  return loadCatalog.mock.calls.filter(([locale]) => locale === "en").length;
}

describe("popup fallback catalog", () => {
  it("is needed unless the host's messages fall back to English and the language follows the browser", () => {
    expect(needsFallbackCatalog("browser", true)).toBe(false);
    expect(needsFallbackCatalog("browser", false)).toBe(true);
    expect(needsFallbackCatalog("browser", undefined)).toBe(true);
    expect(needsFallbackCatalog("es", true)).toBe(true);
    expect(needsFallbackCatalog("en", true)).toBe(true);
    expect(needsFallbackCatalog("es", undefined)).toBe(true);
  });

  it("skips the English catalog for the extension host while the language follows the browser", async () => {
    const skipped = await mountPopup({ fallsBack: true, languageOverride: "browser" });
    expect(englishLoads()).toBe(0);
    expect(loadCatalog).not.toHaveBeenCalled();
    const skippedText = skipped.container.textContent;
    expect(await skipped.commitsOnceEnglishArrives()).toBe(0);
    act(() => root?.unmount());
    root = undefined;
    skipped.container.remove();
    loadCatalog.mockClear();

    const loaded = await mountPopup({ fallsBack: undefined, languageOverride: "browser" });
    expect(englishLoads()).toBe(1);
    // The same English labels either way, and no render for the catalog's
    // arrival, which re-renders every translated string.
    for (const key of ["navSettings", "navActivity", "rewardFilterTitle", "navWatchlist"]) {
      const label = english[key]?.message.replace(/\$\d/g, "");
      expect(label).toBeTruthy();
      expect(skippedText).toContain(label);
      expect(loaded.container.textContent).toContain(label);
    }
    expect(await loaded.commitsOnceEnglishArrives()).toBeGreaterThan(0);
  });

  it("still loads the English catalog under a chosen language", async () => {
    const popup = await mountPopup({ fallsBack: true, languageOverride: "es" });
    expect(englishLoads()).toBe(1);
    expect(await popup.commitsOnceEnglishArrives()).toBeGreaterThan(0);
    expect(loadCatalog).toHaveBeenCalledWith("es");
  });

  it("keeps loading it for hosts without browser i18n", async () => {
    const popup = await mountPopup({ fallsBack: undefined, languageOverride: "browser" });
    expect(englishLoads()).toBe(1);
    expect(await popup.commitsOnceEnglishArrives()).toBeGreaterThan(0);
  });
});
