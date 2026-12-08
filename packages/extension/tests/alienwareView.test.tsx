// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applySettingsPatch, mergeSettings } from "@lurkloot/shared/settings";
import type { TwitchExtensionSummary } from "@lurkloot/shared/models";
import { I18nContext } from "../../popup-ui/src/context";
import {
  TwitchExtensionView,
  twitchExtensionProviderEntry,
} from "../../popup-ui/src/twitchExtensions";
import type { TFunction } from "../../popup-ui/src/types";

const t: TFunction = (key, substitutions) =>
  substitutions === undefined ? key : `${key}(${[substitutions].flat().join(",")})`;
let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function mount(summary: TwitchExtensionSummary, onSetup = vi.fn()) {
  document.body.innerHTML = "<div id=app></div>";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.getElementById("app")!;
  act(() => {
    root = createRoot(container);
    root.render(
      <I18nContext.Provider value={{ t, dir: "ltr", locale: "en" }}>
        <TwitchExtensionView
          providerId="alienware"
          settings={applySettingsPatch(mergeSettings(undefined), {
            twitchExtensions: { alienware: { enabled: true } },
          })}
          summary={summary}
          active
          pending={false}
          onEnabledChange={async () => true}
          onOptionChange={() => undefined}
          onSetup={onSetup}
        />
      </I18nContext.Provider>,
    );
  });
  return container;
}

const updatedAt = "2026-12-08T20:00:00.000Z";

describe("Alienware Arena provider view", () => {
  it("shows today's points toward the cap, and no option of its own", () => {
    const container = mount({
      status: "farming",
      reasonCode: "watchtime",
      progress: [{ key: "daily-arp", earned: 3.2, required: 15 }],
      pending: [],
      updatedAt,
    });
    expect(container.textContent).toContain("extensionDailyArpProgress(3.2,15)");
    expect(container.textContent).toContain("3.2/15");
    expect(container.textContent).toContain("extensionAlienwareHint");
    // Only the provider's own on/off switch.
    expect(container.querySelectorAll('[role="switch"]')).toHaveLength(1);
  });

  it("says the daily cap is reached", () => {
    const container = mount({
      status: "complete",
      reasonCode: "rewards-complete",
      progress: [{ key: "daily-arp", earned: 15, required: 15 }],
      pending: [],
      updatedAt,
    });
    expect(container.textContent).toContain("extensionDailyCapComplete");
  });

  it("sends account setup to Arena's own quest setup page", () => {
    expect(twitchExtensionProviderEntry("alienware")?.setupUrl).toBe(
      "https://www.alienwarearena.com/steam/questsetup",
    );
    const onSetup = vi.fn();
    const container = mount(
      {
        status: "unavailable",
        reasonCode: "identity-required",
        progress: [],
        pending: [{ key: "account-link", state: "blocked" }],
        updatedAt,
      },
      onSetup,
    );
    expect(container.textContent).toContain("extensionIdentityRequired");
    act(() =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "extensionAccountSetup")!
        .click(),
    );
    expect(onSetup).toHaveBeenCalledOnce();
  });
});
