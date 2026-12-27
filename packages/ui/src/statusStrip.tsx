import type React from "react";
import {
  ArrowLeftRight,
  Clock3,
  Eye,
  Gift,
  LoaderCircle,
  MessageSquare,
  Pause,
  Power,
  Sparkles,
} from "lucide-react";
import type { ChatPresenceStatus, Platform } from "@lurkloot/shared/models";
import { AutomationStatusLine, LINK_CLASS } from "./automation";
import type { AutomationPresentation } from "./automationStatus";
import { type ChannelSwitchOffer, useChannelSwitch } from "./channelSwitch";
import { useT } from "./context";
import { formatMinutes, formatViewers } from "./format";
import { IconButton, ImageWithFallback, cn } from "./primitives";
import type { CampaignView, FarmingChannelView } from "./types";
import { campaignStats } from "./viewModels";
import { Tip } from "./tooltip";

/** The strip above every view: what is being watched, how far it has got, which
 * source it came from, and the switch for this platform.
 *
 * While something is being watched it reads as two lines beside the campaign's
 * art — the campaign, then the channel and the reward being earned, with its
 * progress under them. Every other state keeps the one-line status and its call
 * to action. The strip has one fixed height in every steady state, so the
 * five-second poll can never resize it and shove the view under the pointer;
 * only a call to action may make it grow. */
export function StatusStrip({
  platform,
  presentation,
  campaign,
  farmingChannel,
  supplementalName,
  chatPresence,
  onCampaignClick,
  onResume,
  channelSwitch,
  accountProgress,
  enabled,
  inHeader = false,
  runSwitch,
}: {
  platform: Platform;
  presentation: AutomationPresentation;
  campaign?: CampaignView;
  farmingChannel?: FarmingChannelView;
  // Set while a Twitch extension is the source being watched.
  supplementalName?: string;
  // Set while chat presence is wanted for this platform's watch.
  chatPresence?: ChatPresenceStatus;
  onCampaignClick?(): void;
  onResume?(): void;
  // Set while the drop being watched can be moved to another channel.
  channelSwitch?: ChannelSwitchOffer;
  // The platform's own account progress (Kick: level and streak), if any.
  accountProgress?: React.ReactNode;
  enabled: boolean;
  // In a window frame's header: the strip takes the room the header leaves
  // it, without a bar of its own.
  inHeader?: boolean;
  // The platform's farming switch, at the strip's end.
  runSwitch?: React.ReactNode;
}): React.ReactElement {
  const watching = presentation.state === "running" && farmingChannel ? farmingChannel : undefined;
  const t = useT();
  const { line, searching, start } = useChannelSwitch(channelSwitch);
  const switchable = Boolean(watching && channelSwitch);
  const message = line && t(...line.text);

  return (
    <div
      data-ui={inHeader ? undefined : "header"}
      data-tour="status-strip"
      className={
        inHeader
          ? "relative flex min-w-0 flex-1 items-center gap-2.5"
          : "relative flex min-h-[58px] shrink-0 items-center gap-2.5 border-b border-[var(--surface-edge)] bg-[var(--surface)] px-3.5 py-2"
      }
    >
      <StripLead
        campaign={watching ? campaign : undefined}
        presentation={presentation}
        enabled={enabled}
        watching={Boolean(watching)}
        supplemental={Boolean(supplementalName)}
      />
      {/* Takes the room there is, so that the button does not move when the
          lines change. The limit only matters in a very wide window. */}
      <div className={cn("min-w-0 flex-1", switchable && "max-w-[46rem]")}>
        {watching ? (
          <WatchingLines
            campaign={campaign}
            channel={watching}
            supplementalName={supplementalName}
            chatPresence={chatPresence}
            onCampaignClick={onCampaignClick}
            message={line?.done ? undefined : message}
          />
        ) : (
          <div className="[&>div]:mt-0">
            <AutomationStatusLine
              platform={platform}
              presentation={presentation}
              onResume={onResume}
            />
          </div>
        )}
      </div>
      {switchable ? (
        <span className="me-auto flex shrink-0">
          <IconButton label={t("switchChannel")} busy={searching} onClick={start}>
            {searching ? (
              <LoaderCircle size={15} aria-hidden className="animate-spin" />
            ) : (
              <ArrowLeftRight size={15} aria-hidden />
            )}
          </IconButton>
        </span>
      ) : null}
      {/* Always there, so a screen reader hears what is put in it. */}
      <span role="status" data-channel-switch-status className="sr-only">
        {message}
      </span>
      {accountProgress}
      {runSwitch}
    </div>
  );
}

function StripLead({
  campaign,
  presentation,
  enabled,
  watching,
  supplemental,
}: {
  campaign?: CampaignView;
  presentation: AutomationPresentation;
  enabled: boolean;
  watching: boolean;
  supplemental: boolean;
}): React.ReactElement {
  if (campaign) {
    return (
      <div className="h-[34px] w-[34px] shrink-0 overflow-hidden rounded-lg">
        <ImageWithFallback
          src={campaign.imageUrl}
          alt=""
          fit="cover"
          zoom
          fallback={
            <div
              className={cn("flex h-full w-full items-end bg-gradient-to-br p-1", campaign.tint)}
            >
              <span className="text-meta font-black leading-none text-white drop-shadow">
                {campaign.thumbnail}
              </span>
            </div>
          }
        />
      </div>
    );
  }
  const Icon = watching
    ? supplemental
      ? Sparkles
      : Eye
    : !enabled
      ? Power
      : presentation.state === "paused"
        ? Pause
        : Clock3;
  const live = watching || presentation.operational;
  return (
    <div
      className={cn(
        "grid h-[34px] w-[34px] shrink-0 place-items-center rounded-lg",
        live
          ? "bg-[var(--accent-soft)] text-[var(--accent-text)]"
          : "bg-zinc-100 text-zinc-400 dark:bg-zinc-800 dark:text-zinc-500",
      )}
    >
      <Icon size={16} aria-hidden />
    </div>
  );
}

function WatchingLines({
  campaign,
  channel,
  supplementalName,
  chatPresence,
  onCampaignClick,
  message,
}: {
  campaign?: CampaignView;
  channel: FarmingChannelView;
  supplementalName?: string;
  chatPresence?: ChatPresenceStatus;
  onCampaignClick?(): void;
  // What a channel switch is doing or came to, in the place of the channel.
  message?: string;
}): React.ReactElement {
  const t = useT();
  const stats = campaign ? campaignStats(campaign) : undefined;
  const reward = stats && !stats.complete ? stats.nextReward : undefined;
  const rewardProgress = reward?.requirement === "watch" ? (reward.progress ?? 0) : undefined;
  const title = campaign?.title ?? supplementalName ?? t("watchlistTab");

  return (
    <div data-automation-state="running" className="min-w-0">
      <div className="flex min-w-0 items-center gap-1 text-label font-semibold leading-tight text-zinc-900 dark:text-zinc-50">
        {campaign && onCampaignClick ? (
          <Tip label={`${t("farmingLabel")} ${title}`}>
            <button
              type="button"
              onClick={onCampaignClick}
              className="min-w-0 truncate text-start outline-none hover:text-[var(--accent-text)] focus-visible:text-[var(--accent-text)]"
            >
              {title}
            </button>
          </Tip>
        ) : (
          <span className="min-w-0 truncate">{title}</span>
        )}
      </div>
      {message ? (
        // The strip's status region reads it out.
        <p
          aria-hidden
          data-channel-switch-message
          className="mt-0.5 min-h-[24px] text-body leading-[1.1] text-zinc-500 dark:text-zinc-400"
        >
          {message}
        </p>
      ) : (
        <>
          {/* One line high. What does not fit wraps to a line nobody sees, so
              an item is shown whole or not at all, never a number cut short. */}
          <div
            data-watching-line
            className="mt-0.5 flex h-[1lh] min-w-0 flex-wrap items-center gap-x-1 overflow-hidden text-body text-zinc-500 dark:text-zinc-400"
          >
            <span className="flex min-w-0 max-w-full items-center gap-1">
              <span className="shrink-0">{t("watchingLabel")}</span>
              {channel.url ? (
                <a
                  data-watching-channel
                  href={channel.url}
                  target="_blank"
                  rel="noreferrer"
                  className={cn(
                    LINK_CLASS,
                    "min-w-0 max-w-[9rem] text-[var(--accent-text)] dark:text-[var(--accent-text)]",
                  )}
                >
                  {channel.name}
                </a>
              ) : (
                <span
                  data-watching-channel
                  className="min-w-0 max-w-[9rem] truncate font-semibold text-zinc-800 dark:text-zinc-100"
                >
                  {channel.name}
                </span>
              )}
            </span>
            {channel.viewers != null ? (
              <Tip label={t("viewerCount", formatViewers(channel.viewers))}>
                <span
                  data-watching-viewers
                  role="img"
                  aria-label={t("viewerCount", formatViewers(channel.viewers))}
                  className="shrink-0"
                >
                  · {formatViewers(channel.viewers)}
                </span>
              </Tip>
            ) : null}
            {chatPresence && chatPresence.state !== "left" ? (
              <ChatPresenceBadge status={chatPresence} />
            ) : null}
            {reward ? (
              // Needs this much room to say anything; a longer name is truncated.
              <span
                data-watching-reward
                className="flex min-w-0 flex-[1_1_9rem] items-center gap-1"
              >
                <span aria-hidden>·</span>
                <Gift
                  size={10}
                  aria-hidden
                  className="shrink-0"
                  style={{ color: "var(--accent-text)" }}
                />
                <span className="truncate">{reward.name}</span>
                {rewardProgress != null ? (
                  <span className="shrink-0 tabular">
                    · {formatMinutes((reward.requiredMinutes * rewardProgress) / 100)} /{" "}
                    {formatMinutes(reward.requiredMinutes)}
                  </span>
                ) : null}
              </span>
            ) : null}
          </div>
          {rewardProgress != null ? (
            <div
              data-ui="progress-track"
              className="mt-1 h-[3px] max-w-[260px] overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800"
            >
              <div
                data-ui="progress-fill"
                className="h-full rounded-full bg-[var(--accent)]"
                style={{ width: `${Math.min(100, rewardProgress)}%` }}
              />
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

function chatPresenceLabelKey(status: ChatPresenceStatus): string {
  if (status.state === "joined") return "chatPresenceJoined";
  if (status.state === "joining") return "chatPresenceJoining";
  if (status.state === "blocked" && status.reason === "auth") return "chatPresenceBlockedAuth";
  return "chatPresenceUnavailable";
}

// Icon-only so the strip keeps its fixed height; the label is the tooltip and
// the accessible name.
function ChatPresenceBadge({ status }: { status: ChatPresenceStatus }): React.ReactElement {
  const t = useT();
  const label = t(chatPresenceLabelKey(status));
  const tone =
    status.state === "joined"
      ? "text-[var(--accent-text)]"
      : status.state === "joining"
        ? "text-zinc-400 dark:text-zinc-500"
        : "text-amber-600 dark:text-amber-400";
  return (
    <Tip label={label}>
      <span
        role="img"
        aria-label={label}
        data-chat-presence={status.state}
        className={cn("inline-flex shrink-0", tone)}
      >
        <MessageSquare size={10} aria-hidden />
      </span>
    </Tip>
  );
}
