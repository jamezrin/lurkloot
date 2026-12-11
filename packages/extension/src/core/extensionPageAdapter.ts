import { requestTwitchExtensionGrant } from "@lurkloot/core/extensions/host/grantCompletion";
import { browser } from "wxt/browser";
import { openHttpsLink, type PopupAdapter } from "@lurkloot/popup-ui";
import { COMPATIBILITY_REGISTRY, resolveCompatibility } from "@lurkloot/core";
import { createRuntimeRequestSender } from "./runtimeRequests";
import {
  changelogUrl,
  dismissPendingChangelogVersion,
  loadPendingChangelogVersion,
} from "./updateNotice";
import { EXTENSION_REVIEW_STORE } from "./reviewStore";

// The popup adapter for the extension's own full pages: the toolbar popup
// (entrypoints/popup) and the app tab (entrypoints/app). Both are trusted
// extension documents the user opened, so both get every action. The toolbar
// popup adds what belongs to it alone: the first-run tour, whose overlay is
// laid out for the popup's frame, and the way into the app tab.
export function createExtensionPageAdapter(): PopupAdapter {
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
    exportCredentials: (blob) => {
      // Download the credential blob the CLI's `auth import` consumes. The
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
