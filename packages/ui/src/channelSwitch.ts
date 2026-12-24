import { useEffect, useRef, useState } from "react";
import type { ChannelSwitchResult } from "@lurkloot/shared/messages";
import type { DropCampaign, WatchSession } from "@lurkloot/shared/models";

// How long the strip says what came of a switch, before it goes back to what is
// being watched.
const RESULT_MS = 8_000;

/** What the strip needs to offer Switch channel (#1456). */
export interface ChannelSwitchOffer {
  // The visit to the account the drop belongs to. An answer to another one is
  // not shown.
  scope: object;
  run(): Promise<ChannelSwitchResult | undefined>;
}

type Progress = "searching" | ChannelSwitchResult;

export interface ChannelSwitchLine {
  text: [key: string, value?: string];
  // The switch worked, so the strip shows the new channel instead.
  done?: boolean;
}

function channelSwitchLine(progress: Progress | undefined): ChannelSwitchLine | undefined {
  if (!progress) return undefined;
  if (progress === "searching") return { text: ["switchChannelSearching"] };
  switch (progress.outcome) {
    case "switched":
      return { text: ["switchChannelDone", progress.channel], done: true };
    case "no_other_channel":
      return { text: ["switchChannelNone"] };
    case "limited":
      return { text: ["switchChannelLimited"] };
    case "failed":
      return { text: ["switchChannelFailed"] };
    // The strip already shows that nothing is being watched.
    case "not_watching":
      return undefined;
  }
}

/** Whether there can be another channel to move to: a drop being watched, for a
 * campaign that is not limited to one channel. */
export function canSwitchChannel(
  session: WatchSession,
  campaigns: readonly Pick<DropCampaign, "id" | "allowedChannels">[],
): boolean {
  if (!session.channel || !session.campaignId || !session.rewardId || session.supplementalWatch)
    return false;
  const campaign = campaigns.find(({ id }) => id === session.campaignId);
  return campaign !== undefined && campaign.allowedChannels?.length !== 1;
}

export function useChannelSwitch(offer: ChannelSwitchOffer | undefined): {
  line?: ChannelSwitchLine;
  searching: boolean;
  start(): void;
} {
  // By visit, so a look at the other platform neither loses a switch that is
  // running nor shows its answer there.
  const [progress, setProgress] = useState<ReadonlyMap<object, Progress>>(new Map());
  const timers = useRef(new Map<object, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) clearTimeout(timer);
    };
  }, []);

  function show(scope: object, next: Progress | undefined): void {
    setProgress((current) => {
      const updated = new Map(current);
      if (next) updated.set(scope, next);
      else updated.delete(scope);
      return updated;
    });
  }

  const current = offer && progress.get(offer.scope);
  return {
    line: channelSwitchLine(current),
    searching: current === "searching",
    start() {
      if (!offer || current === "searching") return;
      const { scope } = offer;
      clearTimeout(timers.current.get(scope));
      show(scope, "searching");
      void offer
        .run()
        .catch(() => undefined)
        .then((result) => {
          show(scope, result ?? { outcome: "failed" });
          timers.current.set(
            scope,
            setTimeout(() => show(scope, undefined), RESULT_MS),
          );
        });
    },
  };
}
