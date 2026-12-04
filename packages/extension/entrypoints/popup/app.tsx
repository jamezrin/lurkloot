import { requestTwitchExtensionGrant } from "@lurkloot/core/extensions/host/grantCompletion";
import { createRuntimeRequestSender } from "../../src/core/runtimeRequests";
import { browser } from "wxt/browser";
import type React from "react";
import { lazy, Suspense } from "react";
import {
  Popup,
  createDemoPopupAdapter,
  openHttpsLink,
  screenshotVariant,
  type PopupAdapter,
} from "@lurkloot/popup-ui";
import { SUPPORTED_LOCALES } from "@lurkloot/shared/settings";
import type { SupportedLocale } from "@lurkloot/shared/models";
import { COMPATIBILITY_REGISTRY, resolveCompatibility } from "@lurkloot/core";
import { dismissPendingOnboarding, loadPendingOnboarding } from "../../src/core/onboarding";
import {
  changelogUrl,
  dismissPendingChangelogVersion,
  loadPendingChangelogVersion,
} from "../../src/core/updateNotice";
import { EXTENSION_REVIEW_STORE } from "../../src/core/reviewStore";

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

export function createExtensionPopupAdapter(): PopupAdapter {
  const send = createRuntimeRequestSender((message) => browser.runtime.sendMessage(message));
  return {
    version: browser.runtime.getManifest().version,
    requestTwitchExtensionPermission: (provider) =>
      requestTwitchExtensionGrant(
        {
          storage: browser.storage.local,
          request: (details) => browser.permissions.request(details),
          now: Date.now,
        },
        provider,
      ),
    send,
    getStorage: (keys) => browser.storage.local.get(keys),
    setStorage: (values) => browser.storage.local.set(values),
    getMessage: (key, substitutions) => browser.i18n.getMessage(key as never, substitutions),
    // browser.i18n answers from the manifest's default_locale (en) for a key
    // the browser's locale lacks, so the popup needs no English catalog.
    getMessageFallsBackToEnglish: true,
    getUiLanguage: () => browser.i18n.getUILanguage(),
    openLink: (url) => openHttpsLink(url, (safeUrl) => void browser.tabs.create({ url: safeUrl })),
    reviewStore: EXTENSION_REVIEW_STORE,
    getPendingChangelogVersion: loadPendingChangelogVersion,
    dismissPendingChangelogVersion,
    changelogUrl,
    getPendingOnboarding: loadPendingOnboarding,
    dismissPendingOnboarding,
    exportCredentials: (blob) => {
      // Download the credential blob the CLI's `login --import` consumes. The
      // popup is a normal extension page, so a Blob URL + anchor works without
      // the downloads permission.
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(blob, null, 2)], { type: "application/json" }),
      );
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "lurkloot-credentials.json";
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    },
    exportSettings: (payload) => {
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }),
      );
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "lurkloot-settings.json";
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    },
    downloadFile: (filename, contents, mimeType = "text/plain") => {
      const url = URL.createObjectURL(new Blob([contents], { type: mimeType }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    },
    importSettings: () =>
      new Promise<unknown | null>((resolve, reject) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "application/json";
        let settled = false;
        const settle = (result: Promise<unknown | null> | unknown | null) => {
          if (settled) return;
          settled = true;
          Promise.resolve(result).then(resolve, reject);
        };
        input.onchange = () => {
          const file = input.files?.[0];
          settle(file ? file.text().then((text) => JSON.parse(text)) : null);
        };
        // Some browsers never fire onchange when the picker is dismissed without
        // a selection. `focus` fires right after the dialog closes either way; by
        // then `input.files` already reflects the user's choice, so this only
        // resolves the no-selection case. If a file WAS chosen, do nothing here —
        // onchange (already in flight or about to fire) owns settling the promise.
        window.addEventListener(
          "focus",
          () =>
            setTimeout(() => {
              if (!input.files?.length) settle(null);
            }, 300),
          { once: true },
        );
        input.click();
      }),
    writeClipboard: async (text) => {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Clipboard access can be denied or unavailable; the caller falls back
        // to showing the text for manual copying.
        return false;
      }
    },
    resetExtension: () => send({ type: "resetExtension" }),
    compatibilityRegistry: COMPATIBILITY_REGISTRY,
    resolveCompatibility: (settings) =>
      resolveCompatibility(settings, { host: "extension", twitchIdentity: "web" }),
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
  import("@lurkloot/popup-ui/storeArtwork").then((module) => ({ default: module.StoreArtwork })),
);
const StorePromo = lazy(() =>
  import("@lurkloot/popup-ui/storeArtwork").then((module) => ({ default: module.StorePromo })),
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
