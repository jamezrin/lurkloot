import { describe, expect, it, vi } from "vitest";

vi.mock("wxt/browser", () => ({
  browser: {
    runtime: { getManifest: () => ({ version: "9.9.9" }), sendMessage: vi.fn() },
    storage: { local: { get: vi.fn(), set: vi.fn() } },
    i18n: { getMessage: vi.fn(() => "message"), getUILanguage: () => "en" },
    tabs: { create: vi.fn() },
  },
}));

const { createExtensionPageAdapter } = await import("../src/core/extensionPageAdapter");

describe("extension page adapter", () => {
  // Shared by the toolbar popup and the app tab, so it carries every action
  // of a trusted extension page the user opened.
  it.each([
    "exportCredentials",
    "exportSettings",
    "importSettings",
    "downloadFile",
    "resetExtension",
    "writeClipboard",
    "getPendingChangelogVersion",
    "compatibilityRegistry",
    "resolveCompatibility",
    "requestTwitchExtensionPermission",
  ])("implements %s", (member) => {
    expect(createExtensionPageAdapter()).toHaveProperty(member);
  });

  // The tour's overlay is laid out over the popup's own frame, and the app
  // tab is already the bigger surface: both stay the toolbar popup's alone.
  it.each(["getPendingOnboarding", "dismissPendingOnboarding", "openInTab"])(
    "leaves %s to the toolbar popup",
    (member) => {
      expect(createExtensionPageAdapter()).not.toHaveProperty(member);
    },
  );
});
