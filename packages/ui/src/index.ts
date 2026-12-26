export { Popup, screenshotVariant } from "./Popup";
export { POPUP_FRAME_CLASS } from "./compactFrame";
export type { PopupAccountSelection, PopupWindowFrame } from "./windowFrame";
// For a host's own settings (PopupWindowFrame.settingsGroups).
export type { PopupHostSettingsGroup } from "./hostSettings";
export { SelectSettingRow } from "./settingsControls";
// For a host's own views rendered inside the frame (PopupWindowFrame.hostViews).
export { usePopupRuntime, useT } from "./context";
export { cn } from "./primitives";
export { PromoTile, StoreScreenshot } from "./marketing";
export { CriticalFailurePanel } from "./criticalFailure";
export { createDemoPopupAdapter } from "./demo";
export { openHttpsLink } from "./links";
export { pollWhileVisible } from "./pollWhileVisible";
export { CLI_UPDATE_GUIDE_URL } from "./constants";
export { COMBINED_DROPS_MEDIA_QUERY } from "./combinedDrops";
export { WindowLoading } from "./windowLoading";
export {
  accountActivity,
  type AccountEntry,
  accountEntry,
  accountsByPlatform,
  signInStatus,
} from "./accountStatus";
export { AccountAvatar, AccountName, accountName, AccountStatusLine } from "./accountIdentity";
export { RunSwitch, Segmented } from "./controls";
export { Dropdown } from "./dropdown";
export { ViewToolbar } from "./viewToolbar";
export { SIDEBAR_STORAGE_KEY } from "@lurkloot/shared/preferences";
export {
  advanceActivityRequestScope,
  applyActivityMutationForRequest,
  applyActivityPage,
  applyActivityPageForRequest,
  beginActivityMutation,
  beginDiagnosticsExport,
  buildActivityCard,
  buildActivityExport,
  buildDiagnosticsExportFilename,
  createActivityMutationSequence,
  createActivityRequestScope,
  createActivityStream,
  createDiagnosticsExportRequest,
  formatActivityEvent,
  formatActivityEventSegments,
  isActivityRequestCurrent,
  isDiagnosticsExportCurrent,
  isLatestActivityMutation,
  mergeActivityPages,
} from "./activity.logic";
export type {
  ActivityCard,
  ActivityCardIcon,
  ActivityCardTone,
  ActivityTextSegment,
  DiagnosticsExportRequest,
} from "./activity.logic";
export type {
  OnboardingAudience,
  PopupAdapter,
  PopupInitialState,
  ReviewStore,
  ScreenshotVariant,
} from "./types";
export type { PopupHostView, PopupHostViewFrame, PopupView } from "./shell";
export {
  DEFAULT_HOST_CAPABILITIES,
  type PopupHostCapabilities,
  type PopupHostCapability,
} from "./hostCapabilities";
export { variantShowsPopup } from "./types";
export { SCREENSHOT_VARIANTS } from "./constants";

// StoreArtwork and StorePromo are imported from "@lurkloot/ui/storeArtwork",
// on demand: only the store listing capture draws them.
export { buildActivityTimeline, groupTimelineByDay, type TimelineBlock } from "./activity.logic";
export {
  buildRewardView,
  isRewardEvent,
  type RewardChip,
  type RewardLayout,
  type RewardView,
} from "./activityRewards";
