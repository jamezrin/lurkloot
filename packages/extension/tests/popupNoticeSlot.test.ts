import { describe, expect, it } from "vitest";
import { popupNoticeSlot } from "@lurkloot/popup-ui/popupNoticeSlot";

describe("popupNoticeSlot", () => {
  const allNudges = { showRateNudge: true, showGithubStarNudge: true, showKofiNudge: true };

  it("selects the update notice over all nudges, including in preview", () => {
    expect(popupNoticeSlot({ preview: false, hasUpdateNotice: true, ...allNudges })).toBe("update");
    expect(popupNoticeSlot({ preview: true, hasUpdateNotice: true, ...allNudges })).toBe("update");
  });

  it("hides all nudges in preview when there is no update notice", () => {
    expect(popupNoticeSlot({ preview: true, hasUpdateNotice: false, ...allNudges })).toBe(null);
  });

  it("selects the rate nudge over the github star nudge", () => {
    expect(popupNoticeSlot({ preview: false, hasUpdateNotice: false, ...allNudges })).toBe("rate");
  });

  it("selects the github star nudge before Ko-fi", () => {
    expect(
      popupNoticeSlot({
        preview: false,
        hasUpdateNotice: false,
        showRateNudge: false,
        showGithubStarNudge: true,
        showKofiNudge: true,
      }),
    ).toBe("github-star");
  });

  it("selects Ko-fi after higher priority notices are cleared", () => {
    expect(
      popupNoticeSlot({
        preview: false,
        hasUpdateNotice: false,
        showRateNudge: false,
        showGithubStarNudge: false,
        showKofiNudge: true,
      }),
    ).toBe("kofi");
  });

  it("returns null when nothing is eligible", () => {
    expect(
      popupNoticeSlot({
        preview: false,
        hasUpdateNotice: false,
        showRateNudge: false,
        showGithubStarNudge: false,
        showKofiNudge: false,
      }),
    ).toBe(null);
  });
});
