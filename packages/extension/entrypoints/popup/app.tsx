import { readStoredSettings } from "../../src/core/storedSettings";
import { browser } from "wxt/browser";
import type React from "react";
import { lazy, Suspense } from "react";
import { Popup, createDemoPopupAdapter, screenshotVariant, type PopupAdapter } from "@lurkloot/ui";
import { SUPPORTED_LOCALES } from "@lurkloot/shared/settings";
import type { SupportedLocale } from "@lurkloot/shared/models";
import { type AppTabBrowserApi, openAppTab } from "../../src/core/appTab";
import { createExtensionPageAdapter } from "../../src/core/extensionPageAdapter";
import { dismissPendingOnboarding, loadPendingOnboarding } from "../../src/core/onboarding";

const URL_PARAMS = new URLSearchParams(typeof window !== "undefined" ? window.location.search : "");

function localeFromUrl(): SupportedLocale | undefined {
  const value = URL_PARAMS.get("locale");
  return value && SUPPORTED_LOCALES.includes(value as SupportedLocale)
    ? (value as SupportedLocale)
    : undefined;
}

export const SCREENSHOT_MODE = URL_PARAMS.get("screenshot") === "store";
export const PROMO_MODE = URL_PARAMS.get("screenshot") === "promo";
export const PROMO_FORMAT: "small" | "marquee" =
  URL_PARAMS.get("format") === "marquee" ? "marquee" : "small";
export const POPUP_LOCALE = localeFromUrl();

// The toolbar popup: every action of the extension's pages, plus the first-run
// tour and the way into the app tab, which belong to the popup alone.
export function createExtensionPopupAdapter(): PopupAdapter {
  return {
    ...createExtensionPageAdapter(),
    getPendingOnboarding: loadPendingOnboarding,
    async getOnboardingLanguage() {
      const { settings } = await browser.storage.local.get("settings");
      return readStoredSettings(settings).settings.languageOverride;
    },
    dismissPendingOnboarding,
    // A tab already active in this window would leave the popup open over it.
    openInTab: () => void openAppTab(browser as AppTabBrowserApi).then(() => window.close()),
  };
}

export const POPUP_ADAPTER: PopupAdapter =
  SCREENSHOT_MODE || PROMO_MODE
    ? createDemoPopupAdapter({
        locale: POPUP_LOCALE,
        version: browser.runtime.getManifest().version,
      })
    : createExtensionPopupAdapter();

// The store artwork and its copy in every locale are only drawn by the
// listing capture scripts, so they load on demand instead of with every popup.
const StoreArtwork = lazy(() =>
  import("@lurkloot/ui/storeArtwork").then((module) => ({ default: module.StoreArtwork })),
);
const StorePromo = lazy(() =>
  import("@lurkloot/ui/storeArtwork").then((module) => ({ default: module.StorePromo })),
);

export function PopupApp(): React.ReactElement {
  if (PROMO_MODE) {
    return (
      <Suspense fallback={null}>
        <StorePromo format={PROMO_FORMAT} locale={POPUP_LOCALE} />
      </Suspense>
    );
  }

  if (SCREENSHOT_MODE) {
    const requested = URL_PARAMS.get("story");
    const story =
      requested === "games"
      || requested === "kick"
      || requested === "watchlist"
      || requested === "free"
        ? requested
        : "queue";
    return (
      <Suspense fallback={null}>
        <StoreArtwork story={story} locale={POPUP_LOCALE}>
          <Popup
            adapter={POPUP_ADAPTER}
            initialState={{
              preview: true,
              view: story === "games" ? "games" : undefined,
              locale: POPUP_LOCALE,
              variant: screenshotVariant(story === "watchlist" ? "extras" : "drops"),
            }}
          />
        </StoreArtwork>
      </Suspense>
    );
  }

  return <Popup adapter={POPUP_ADAPTER} />;
}
