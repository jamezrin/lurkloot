import { browser } from "wxt/browser";
import { openHttpsLink, type PopupAdapter } from "@lurkloot/popup-ui";
import { EXTENSION_REVIEW_STORE } from "./reviewStore";
import { createRuntimeRequestSender } from "./runtimeRequests";

// Popup adapter for the in-page panel document (entrypoints/inpagePanel).
//
// Every optional `PopupAdapter` member left out here is left out on purpose:
// omitting one hides its action in the UI, which is the same mechanism
// `createDemoPopupAdapter` uses for the site demo. The panel document is
// origin-isolated from the host page, but the omissions stand on their own
// merits: this surface is opened from a streaming page, so the destructive and
// credential-bearing actions belong in the toolbar popup regardless.
//
//   exportCredentials  Writes Twitch/Kick session credentials, including the
//                      Kasada cookie, to a file. It must not exist inside a
//                      streaming page; see CLAUDE.md on credential export.
//   exportSettings     File pickers and downloads belong in the toolbar popup.
//   importSettings
//   downloadFile
//   resetExtension     Destructive; keep it behind the toolbar popup.
//   writeClipboard     Avoids a clipboard write reachable from a page surface.
//   getPendingChangelogVersion / dismissPendingChangelogVersion / changelogUrl
//                      Update notices belong to the toolbar popup.
//   getPendingOnboarding / dismissPendingOnboarding
//                      The first-run tour belongs to the toolbar popup.
//   openInTab          The app tab carries every action, the ones above
//                      included, so its way in is the toolbar popup's too.
//   compatibilityRegistry / resolveCompatibility
//                      Only the settings view needs these, and the panel is
//                      read-mostly. Leaving them out keeps @lurkloot/core out
//                      of the content-script bundle entirely.
export function createInPagePanelAdapter(): PopupAdapter {
  return {
    version: browser.runtime.getManifest().version,
    send: createRuntimeRequestSender((message) => browser.runtime.sendMessage(message)),
    getStorage: (keys) => browser.storage.local.get(keys),
    setStorage: (values) => browser.storage.local.set(values),
    getMessage: (key, substitutions) => browser.i18n.getMessage(key as never, substitutions),
    // browser.i18n answers from the manifest's default_locale (en) for a key
    // the browser's locale lacks, so the popup needs no English catalog.
    getMessageFallsBackToEnglish: true,
    getUiLanguage: () => browser.i18n.getUILanguage(),
    // The panel is an extension document, so it has the same `browser.tabs`
    // access the toolbar popup does and opens links the same way.
    openLink: (url) => openHttpsLink(url, (safeUrl) => void browser.tabs.create({ url: safeUrl })),
    // The panel shows the rate nudge too, so it names the same store the
    // toolbar popup does.
    reviewStore: EXTENSION_REVIEW_STORE,
  };
}
