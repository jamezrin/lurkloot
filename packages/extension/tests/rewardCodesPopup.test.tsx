// @vitest-environment happy-dom
import type React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RewardCodeReveal } from "@lurkloot/shared/messages";
import type { RewardCodeRecord } from "@lurkloot/shared/models";
import { I18nContext, PopupRuntimeContext } from "../../ui/src/context";
import { RewardCodesSection } from "../../ui/src/rewardCodes";

const CODE = "SAMPLE-1234";
const t = (key: string, value?: string | string[]) => [key, ...[value ?? []].flat()].join(" ");

let root: Root | undefined;
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

const record = (rewardId: string, patch: Partial<RewardCodeRecord> = {}): RewardCodeRecord => ({
  campaignId: "camp",
  rewardId,
  rewardName: `Reward ${rewardId}`,
  gameName: "Game",
  status: "code",
  attempts: 0,
  ...patch,
});

function render(records: RewardCodeRecord[], patch: { failures?: number; has?: boolean } = {}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = "<div id=app></div>";
  const container = document.getElementById("app")!;
  const writeClipboard = vi.fn(async (_text: string) => true);
  const onReveal = vi.fn(async (): Promise<RewardCodeReveal> => ({ ok: true, code: CODE }));
  const onMarkRedeemed = vi.fn(async () => undefined);
  const node: React.ReactNode = (
    <PopupRuntimeContext.Provider value={{ adapter: { writeClipboard } } as never}>
      <I18nContext.Provider value={{ t: t as never, dir: "ltr", locale: "en" }}>
        <RewardCodesSection
          platform="twitch"
          list={{
            accountId: "me",
            checkedAt: new Date().toISOString(),
            records,
            ...(patch.failures ? { failures: patch.failures } : {}),
          }}
          hasCodeRewards={patch.has ?? true}
          onReveal={onReveal}
          onMarkRedeemed={onMarkRedeemed}
        />
      </I18nContext.Provider>
    </PopupRuntimeContext.Provider>
  );
  act(() => {
    root = createRoot(container);
    root.render(node);
  });
  const press = async (label: string) => {
    const button = [...container.querySelectorAll("button")].find(({ textContent }) =>
      textContent?.startsWith(label),
    );
    if (!button) throw new Error(`No button ${label}`);
    await act(async () => button.click());
  };
  return { container, press, onReveal, onMarkRedeemed, writeClipboard };
}

const rows = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>("[data-reward-code]")].map(
    ({ dataset }) => dataset.rewardCode?.split("\n")[1],
  );
const later = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

describe("RewardCodesSection", () => {
  it("lists what can still be redeemed, the soonest to expire first", async () => {
    const { container, press } = render([
      record("never"),
      record("later", { expiresAt: later(9) }),
      record("soon", { expiresAt: later(1) }),
      record("expired", { expiresAt: later(-1) }),
      record("gone", { missingSince: later(-1) }),
      record("unknown", { status: "unknown" }),
      record("done", { redeemedAt: later(-1) }),
    ]);
    expect(rows(container)).toEqual(["soon", "later", "never"]);
    await press("rewardCodesShowRedeemed 1");
    expect(rows(container)).toEqual(["soon", "later", "never", "done"]);
    expect(container.textContent).toContain("rewardCodeMarkNotRedeemed");
  });

  it("asks for the code only on Show code, then copies it", async () => {
    const { container, press, onReveal, writeClipboard } = render([record("a")]);
    expect(onReveal).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain(CODE);
    await press("rewardCodeShow");
    expect(container.querySelector("[data-reward-code-value]")?.textContent).toBe(CODE);
    expect(writeClipboard).not.toHaveBeenCalled();
    await press("rewardCodeCopy");
    expect(writeClipboard).toHaveBeenCalledWith(CODE);
    expect(container.textContent).toContain("rewardCodeCopied");
  });

  it("says when the code could not be shown or copied", async () => {
    const { container, press, onReveal, writeClipboard } = render([record("a")]);
    onReveal.mockRejectedValueOnce(new Error("offline"));
    await press("rewardCodeShow");
    expect(container.querySelector("[role=alert]")?.textContent).toBe(
      "rewardCodeShowFailed Twitch",
    );
    await press("rewardCodeShow");
    writeClipboard.mockResolvedValueOnce(false);
    await press("rewardCodeCopy");
    expect(container.querySelector("[role=alert]")?.textContent).toBe("rewardCodeCopyFailed");
  });

  it("links to redeem only over https", () => {
    const { container } = render([
      record("a", { redeemUrl: "https://game.example/redeem" }),
      record("b", { redeemUrl: "javascript:alert(1)" }),
    ]);
    expect([...container.querySelectorAll("a")].map(({ href }) => href)).toEqual([
      "https://game.example/redeem",
    ]);
  });

  it("marks a code redeemed, and takes the mark back", async () => {
    const first = render([record("a")]);
    await first.press("rewardCodeMarkRedeemed");
    expect(first.onMarkRedeemed).toHaveBeenCalledWith(record("a"), true);
    act(() => root?.unmount());
    const done = record("a", { redeemedAt: later(-1) });
    const second = render([done]);
    await second.press("rewardCodesShowRedeemed");
    await second.press("rewardCodeMarkNotRedeemed");
    expect(second.onMarkRedeemed).toHaveBeenCalledWith(done, false);
  });

  it("says calmly that the codes are not shown, only when there is one to miss", () => {
    expect(render([], { failures: 1 }).container.textContent).toContain("rewardCodesUnavailable");
    act(() => root?.unmount());
    expect(render([], { failures: 1, has: false }).container.textContent).toBe("");
    act(() => root?.unmount());
    expect(render([]).container.textContent).toBe("");
  });
});
