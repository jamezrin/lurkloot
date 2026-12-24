import React from "react";
import type { Platform } from "@lurkloot/shared/models";
import type { PopupAdapter, TFunction } from "./types";

export const I18nContext = React.createContext<{
  t: TFunction;
  dir: "ltr" | "rtl";
  locale: string;
}>({
  t: (key) => key,
  dir: "ltr",
  locale: "en",
});

export const PopupRuntimeContext = React.createContext<{
  adapter: PopupAdapter;
  preview: boolean;
} | null>(null);

// Marks or unmarks a subscription reward as subscribed. Provided once by the
// popup and read by each campaign card; without it no mark control is shown.
export const SubscriptionMarkContext = React.createContext<
  ((campaignId: string, rewardId: string) => void) | null
>(null);

// Skips one reward of a campaign or undoes it (`toggle`), and undoes every skip
// of a campaign (`clear`) (#1459). Provided once by the popup; without it no
// skip control is shown.
export interface SkippedRewardActions {
  toggle(campaign: { id: string; endsAt?: string }, rewardId: string): void;
  clear(campaignId: string): void;
}
export const SkippedRewardContext = React.createContext<SkippedRewardActions | null>(null);

// The lane picker of a reward campaign's tracks (#904), provided once by the
// popup; without it no lane picker is shown. `select` equips one lane. The
// platform answers at once but the campaign shows the lane only after the
// refresh that follows, so `pending` holds each pick (by rewardLaneKey) until
// then, and `failed` the tracks whose last pick the platform refused.
export interface RewardLanePicker {
  select(campaignId: string, track: string, lane: string): void;
  pending: Readonly<Record<string, string>>;
  failed: ReadonlySet<string>;
}

export function rewardLaneKey(campaignId: string, track: string): string {
  return `${campaignId}\n${track}`;
}

export const RewardLaneContext = React.createContext<RewardLanePicker | null>(null);

// Where the status line's Sign in action goes on a host that signs in itself
// (the CLI app's Accounts view). Without it the action opens the platform's
// own sign-in page, which is how the extension's browser session signs in.
export const SignInActionContext = React.createContext<((platform: Platform) => void) | null>(null);

export function useT(): TFunction {
  return React.useContext(I18nContext).t;
}

export function usePopupRuntime(): { adapter: PopupAdapter; preview: boolean } {
  const runtime = React.useContext(PopupRuntimeContext);
  if (!runtime) throw new Error("Popup runtime context is missing");
  return runtime;
}
