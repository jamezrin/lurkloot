export type PopupNoticeSlot = "update" | "rate" | "github-star" | "kofi" | null;

export function popupNoticeSlot(input: {
  preview: boolean;
  hasUpdateNotice: boolean;
  showRateNudge: boolean;
  showGithubStarNudge: boolean;
  showKofiNudge: boolean;
}): PopupNoticeSlot {
  if (input.hasUpdateNotice) return "update";
  if (input.preview) return null;
  if (input.showRateNudge) return "rate";
  if (input.showGithubStarNudge) return "github-star";
  if (input.showKofiNudge) return "kofi";
  return null;
}
