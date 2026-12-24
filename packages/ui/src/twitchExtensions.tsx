import type React from "react";
import { useState } from "react";
import { AnimatePresence } from "motion/react";
import {
  AlertTriangle,
  Check,
  Coins,
  Gift,
  MessageSquareOff,
  Package,
  Puzzle,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import { Pill, ProgressBar, SectionHeader, Toggle, cn } from "./primitives";
import type {
  ChatPresenceStatus,
  ExtensionSettings,
  TwitchExtensionProviderId,
  TwitchExtensionSummary,
} from "@lurkloot/shared/models";
import type { PopupAdapter } from "./types";
import { isTwitchExtensionProviderRetired } from "@lurkloot/shared/watchSources";
import { useT } from "./context";
import { WatchSourcePlace } from "./watchSourcePriority";
import { SettingRow, SettingsSection } from "./settingsControls";
import { Tip } from "./tooltip";

type PillTone = React.ComponentProps<typeof Pill>["tone"];

// Where "Account setup" sends a viewer who still has to link an account.
const TWITCH_EXTENSION_HELP = "https://help.twitch.tv/s/article/how-to-configure-extensions";

interface ProviderEntry {
  id: TwitchExtensionProviderId;
  name: string;
  // The rail and the watch session name it with this key.
  navKey: string;
  icon: LucideIcon;
  hint: string;
  // A provider's own opt-in action, when it has one.
  optionTitle?: string;
  optionHint?: string;
  setupUrl: string;
}

const PROVIDERS: readonly ProviderEntry[] = [
  {
    id: "nopixel",
    name: "NoPixelV",
    navKey: "navNoPixel",
    icon: Gift,
    hint: "extensionNoPixelHint",
    optionTitle: "extensionAutoOpenPacksTitle",
    optionHint: "extensionAutoOpenPacksHint",
    setupUrl: TWITCH_EXTENSION_HELP,
  },
  {
    id: "fortnite",
    name: "Fortnite",
    navKey: "navFortnite",
    icon: Sparkles,
    hint: "extensionFortniteHint",
    optionTitle: "extensionTakeoversTitle",
    optionHint: "extensionTakeoversHint",
    setupUrl: TWITCH_EXTENSION_HELP,
  },
  {
    id: "alienware",
    name: "Alienware Arena",
    navKey: "navAlienware",
    icon: Coins,
    hint: "extensionAlienwareHint",
    // Arena's own steps: link Twitch in its account settings, then grant the
    // tracker on a streamer's page.
    setupUrl: "https://www.alienwarearena.com/steam/questsetup",
  },
];

/** The Twitch Extension provider behind a watch source or popup view, if any. */
export function twitchExtensionProviderEntry(id: string | undefined): ProviderEntry | undefined {
  return PROVIDERS.find((provider) => provider.id === id);
}

// The providers the popup lists. A retired one (its extension is gone from
// Twitch) keeps its entry above but is never offered.
const AVAILABLE_PROVIDERS = PROVIDERS.filter(
  (provider) => !isTwitchExtensionProviderRetired(provider.id),
);

export async function changeTwitchExtensionEnabled(
  adapter: PopupAdapter,
  provider: TwitchExtensionProviderId,
  enabled: boolean,
): Promise<boolean> {
  // Invoke the browser prompt before any await so the host preserves the click
  // gesture. Background independently verifies the grant before persisting.
  if (enabled && !(await adapter.requestTwitchExtensionPermission?.(provider))) return false;
  const result = await adapter.send<{ enabled: boolean }>({
    type: "setTwitchExtensionEnabled",
    provider,
    enabled,
  });
  return result.enabled === true;
}

function statusKey(
  provider: TwitchExtensionProviderId,
  summary: TwitchExtensionSummary | undefined,
): string {
  if (!summary) return "extensionIdle";
  switch (summary.reasonCode) {
    case "identity-required":
      return "extensionIdentityRequired";
    case "permission-required":
      return "extensionPermissionRequired";
    case "auth-required":
      return "extensionAuthRequired";
    case "channel-required":
    case "channel-ineligible":
    case "channel-not-connected":
      return "extensionChannelRequired";
    // NoPixelV completion covers daily watchtime only; packs and giveaways
    // are reported separately, so "Rewards earned" would overstate it.
    case "rewards-complete":
      return provider === "nopixel"
        ? "extensionWatchtimeComplete"
        : provider === "alienware"
          ? "extensionDailyCapComplete"
          : "extensionComplete";
    case "watchtime":
    case "collecting":
    case "giveaway":
      return "extensionFarming";
    case "phase-closed":
      return "extensionPhaseClosed";
    case "connecting":
      return "extensionConnecting";
    // The channel doesn't run this extension; the provider waits for one that does.
    case "not-installed":
      return "extensionIdle";
    default:
      return summary.status === "error" ? "extensionUnavailable" : "extensionIdle";
  }
}

function statusTone(summary: TwitchExtensionSummary | undefined): PillTone {
  switch (summary?.reasonCode) {
    // Every enabled provider is probed on the watched channel, so "not on this
    // channel" is the normal state while a drop or another provider holds it.
    case "channel-required":
    case "not-installed":
    case "channel-ineligible":
    case "channel-not-connected":
    case "phase-closed":
      return "muted";
  }
  switch (summary?.status) {
    case "complete":
      return "live";
    case "farming":
      return "accent";
    case "error":
    case "unavailable":
      return "warning";
    default:
      return "muted";
  }
}

interface Badge {
  key: string;
  icon: LucideIcon;
  tone: PillTone;
  label: string;
  count?: number;
}

// Secondary states render as icon-only badges; the label is the tooltip and
// accessible name so the row stays one line tall.
function StatusBadge({ badge }: { badge: Badge }) {
  const Icon = badge.icon;
  return (
    <Tip label={badge.label}>
      <span role="img" aria-label={badge.label} className="inline-flex">
        <Pill tone={badge.tone}>
          <Icon size={9} />
          {badge.count !== undefined ? <span className="tabular-nums">{badge.count}</span> : null}
        </Pill>
      </span>
    </Tip>
  );
}

function providerDetails(
  provider: TwitchExtensionProviderId,
  summary: TwitchExtensionSummary | undefined,
  t: ReturnType<typeof useT>,
  chatPresenceBlocked = false,
): {
  progress?: { label: string; percent: number; earned: number; required: number };
  badges: Badge[];
} {
  const badges: Badge[] = [];
  if (!summary) return { badges };
  let progress: { label: string; percent: number; earned: number; required: number } | undefined;
  const percentOf = (earned: number, required: number) =>
    required > 0 ? Math.min(100, (earned / required) * 100) : 0;
  if (provider === "nopixel") {
    const daily = summary.progress.find((item) => item.key === "daily-pack");
    if (daily)
      progress = {
        label: t("extensionDailyPackProgress", [String(daily.earned), String(daily.required)]),
        percent: percentOf(daily.earned, daily.required),
        earned: daily.earned,
        required: daily.required,
      };
    if (chatPresenceBlocked)
      badges.push({
        key: "chat-presence",
        icon: MessageSquareOff,
        tone: "warning",
        label: t("extensionChatPresenceBlocked"),
      });
    const giveaway = summary.pending.find((item) => item.key === "giveaway");
    if (giveaway?.state === "done")
      badges.push({
        key: "giveaway",
        icon: Check,
        tone: "live",
        label: t("extensionGiveawayEntered"),
      });
    if (giveaway?.state === "open")
      badges.push({
        key: "giveaway",
        icon: Gift,
        tone: "accent",
        label: t("extensionGiveawayOpen"),
      });
    if (giveaway?.state === "blocked")
      badges.push({
        key: "giveaway",
        icon: AlertTriangle,
        tone: "warning",
        label: t("extensionGiveawayUnavailable"),
      });
    const unopened = summary.progress.find((item) => item.key === "rewards");
    if (unopened)
      badges.push({
        key: "packs",
        icon: Package,
        tone: "muted",
        label: t("extensionUnopenedPacks", String(unopened.required)),
        count: unopened.required,
      });
    if (summary.pending.some((item) => item.key === "completion" && item.state === "blocked"))
      badges.push({
        key: "pack-check",
        icon: AlertTriangle,
        tone: "warning",
        label: t("extensionPackCheckUnavailable"),
      });
  } else if (provider === "alienware") {
    const daily = summary.progress.find((item) => item.key === "daily-arp");
    if (daily)
      progress = {
        label: t("extensionDailyArpProgress", [String(daily.earned), String(daily.required)]),
        percent: percentOf(daily.earned, daily.required),
        earned: daily.earned,
        required: daily.required,
      };
  } else {
    const captures =
      summary.progress.find((item) => item.key === "phase-captures") ?? summary.progress[0];
    if (captures)
      progress = {
        label: t(
          captures.key === "rewards" ? "extensionRewardProgress" : "extensionCaptureProgress",
          [String(captures.earned), String(captures.required)],
        ),
        percent: percentOf(captures.earned, captures.required),
        earned: captures.earned,
        required: captures.required,
      };
    if (summary.pending.some((item) => item.key === "takeover" && item.state === "done"))
      badges.push({
        key: "takeover",
        icon: Sparkles,
        tone: "accent",
        label: t("extensionTakeoverActive"),
      });
  }
  return { progress, badges };
}

// One line per provider, never expandable: everything a provider can report
// fits in the row, so there is no hidden body to disclose. The provider that
// holds the Twitch session is emphasized; the rest are visibly just waiting.
function ProviderCard({
  provider,
  summary,
  active,
  onSetup,
}: {
  provider: ProviderEntry;
  summary?: TwitchExtensionSummary;
  active: boolean;
  onSetup?(): void;
}) {
  const t = useT();
  const Icon = provider.icon;
  const { progress, badges } = providerDetails(provider.id, summary, t);
  const waiting =
    !active && (!summary || (statusTone(summary) === "muted" && summary.status !== "complete"));
  const status = t(waiting && !progress ? "extensionIdle" : statusKey(provider.id, summary));
  return (
    <article
      aria-label={provider.name}
      aria-current={active ? "true" : undefined}
      className={cn(
        "relative flex h-8 items-center gap-2 overflow-hidden rounded-xl border bg-white px-2.5 dark:bg-zinc-900",
        active ? "border-[var(--accent-ring)] shadow-sm" : "border-zinc-200 dark:border-zinc-800",
      )}
      style={active ? { boxShadow: "0 8px 22px -16px var(--accent-glow)" } : undefined}
    >
      <Icon
        size={13}
        className={cn("shrink-0", waiting && "opacity-60")}
        style={{ color: "var(--accent-text)" }}
      />
      <span
        className={cn(
          "shrink-0 text-label font-semibold",
          waiting ? "text-zinc-500 dark:text-zinc-400" : "text-zinc-900 dark:text-zinc-50",
        )}
      >
        {provider.name}
      </span>
      {active ? (
        <span
          aria-hidden="true"
          className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full"
          style={{ backgroundColor: "var(--accent)" }}
        />
      ) : null}
      {/* The full sentence ("Daily pack: 45/60 minutes") truncates beside the
          status pill at popup width, so the row shows the count and keeps the
          sentence as the tooltip and the <progress> accessible name. */}
      <Tip label={progress?.label}>
        <span className="min-w-0 flex-1 truncate text-body font-medium tabular text-zinc-500 dark:text-zinc-400">
          {progress ? `${progress.earned}/${progress.required}` : null}
        </span>
      </Tip>
      {badges.map((badge) => (
        <StatusBadge key={badge.key} badge={badge} />
      ))}
      {summary?.reasonCode === "identity-required" && onSetup ? (
        <Tip label={t("extensionAccountSetup")}>
          <button
            type="button"
            onClick={onSetup}
            className="shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
          >
            <Pill tone="warning">{status}</Pill>
          </button>
        </Tip>
      ) : (
        <span className="shrink-0">
          <Pill tone={waiting ? "muted" : statusTone(summary)}>{status}</Pill>
        </span>
      )}
      {progress ? (
        <>
          <progress
            className="sr-only"
            aria-label={progress.label}
            value={progress.earned}
            max={Math.max(progress.required, progress.earned, 1)}
          />
          <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0">
            <ProgressBar value={progress.percent} size="edge" glow={active} />
          </div>
        </>
      ) : null}
    </article>
  );
}

export function TwitchExtensionDrops({
  settings,
  summaries,
  activeProvider,
  onSetup,
}: {
  settings: ExtensionSettings;
  summaries?: Partial<Record<TwitchExtensionProviderId, TwitchExtensionSummary>>;
  // The provider the scheduler selected for the Twitch session, if any.
  activeProvider?: string;
  onSetup?(): void;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(true);
  const enabled = AVAILABLE_PROVIDERS.filter(
    (provider) => settings.twitchExtensions[provider.id].enabled,
  );
  if (enabled.length === 0) return null;
  const completed = enabled.filter(
    (provider) => summaries?.[provider.id]?.status === "complete",
  ).length;
  return (
    <section aria-label={t("extensionDropsTitle")} className="space-y-1.5">
      <SectionHeader
        label={t("extensionDropsTitle")}
        count={`${completed}/${enabled.length}`}
        icon={Puzzle}
        expanded={expanded}
        onToggle={() => setExpanded((value) => !value)}
      />
      <AnimatePresence initial={false}>
        {expanded ? (
          <div className="lurk-reveal">
            <div className="space-y-1.5">
              {enabled.map((provider) => (
                <ProviderCard
                  key={provider.id}
                  provider={provider}
                  summary={summaries?.[provider.id]}
                  active={activeProvider === provider.id}
                  onSetup={onSetup}
                />
              ))}
            </div>
          </div>
        ) : null}
      </AnimatePresence>
    </section>
  );
}

/** One provider, in a destination of its own.
 *
 * The grouped list could only afford a name, a count and a couple of badges per
 * provider; here everything the summary carries is visible at once — status,
 * progress, every badge, the provider's own option, and the way to turn it off. */
export function TwitchExtensionView({
  providerId,
  settings,
  summary,
  active,
  pending,
  chatPresence,
  onEnabledChange,
  onOptionChange,
  onSetup,
  onChangeOrder,
}: {
  providerId: TwitchExtensionProviderId;
  settings: ExtensionSettings;
  summary?: TwitchExtensionSummary;
  active: boolean;
  pending: boolean;
  // The Twitch chat presence status; NoPixelV earns watch time only while joined.
  chatPresence?: ChatPresenceStatus;
  // Resolves false when the browser denied the permission the provider needs.
  onEnabledChange(enabled: boolean): Promise<boolean | void>;
  onOptionChange(enabled: boolean): void | Promise<void>;
  onSetup?(): void;
  onChangeOrder?(): void;
}) {
  const t = useT();
  const provider = PROVIDERS.find((entry) => entry.id === providerId)!;
  const Icon = provider.icon;
  const enabled = settings.twitchExtensions[providerId].enabled;
  const option =
    providerId === "nopixel"
      ? settings.twitchExtensions.nopixel.autoOpenPacks
      : settings.twitchExtensions.fortnite.allowTakeovers;
  const optionTitle = provider.optionTitle;
  // While NoPixelV holds the watch, no presence status at all is not being in
  // chat either; a join in progress (every lane rotation) is not a failure.
  const chatPresenceBlocked =
    providerId === "nopixel"
    && active
    && chatPresence?.state !== "joined"
    && chatPresence?.state !== "joining";
  const { progress, badges } = providerDetails(providerId, summary, t, chatPresenceBlocked);
  const [failure, setFailure] = useState<string>();

  // Same outcomes the settings section reports: a denied permission leaves
  // the switch off, and saying why is the only thing that tells them apart.
  async function changeEnabled(next: boolean): Promise<void> {
    setFailure(undefined);
    try {
      const result = await onEnabledChange(next);
      if (next && result === false) setFailure("extensionPermissionRequired");
    } catch {
      setFailure("extensionUnavailable");
    }
  }

  return (
    <section aria-label={provider.name} className="space-y-2">
      <div className="flex items-center gap-3 rounded-2xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
        <div
          className={cn(
            "flex h-9 w-9 shrink-0 items-center justify-center rounded-xl",
            enabled
              ? "bg-[var(--accent-soft)] text-[var(--accent-text)]"
              : "bg-zinc-100 text-zinc-400 dark:bg-zinc-800 dark:text-zinc-500",
          )}
        >
          <Icon size={17} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-title font-semibold text-zinc-900 dark:text-zinc-50">
            {provider.name}
            {active ? (
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 animate-pulse rounded-full"
                style={{ backgroundColor: "var(--accent)" }}
              />
            ) : null}
          </div>
          <div className="mt-0.5 text-body leading-snug text-zinc-500 dark:text-zinc-400">
            {t(provider.hint)}
          </div>
        </div>
        <Toggle
          checked={enabled}
          disabled={pending}
          onChange={(next) => void changeEnabled(next)}
          label={provider.name}
        />
      </div>
      {failure ? (
        <p
          role="status"
          data-extension-failure
          className="px-1 text-body text-amber-700 dark:text-amber-400"
        >
          {t(failure)}
        </p>
      ) : null}

      {enabled ? (
        <>
          <div className="space-y-2 rounded-2xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
            <div className="flex items-center justify-between gap-2">
              <span className="text-label font-semibold text-zinc-800 dark:text-zinc-100">
                {t(statusKey(providerId, summary))}
              </span>
              {progress ? (
                <span className="font-mono text-body tabular text-zinc-500 dark:text-zinc-400">
                  {progress.earned}/{progress.required}
                </span>
              ) : null}
            </div>
            {progress ? (
              <>
                <div className="h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                  <div
                    className="h-full rounded-full"
                    style={{ width: `${progress.percent}%`, backgroundColor: "var(--accent)" }}
                  />
                </div>
                <p className="text-body text-zinc-500 dark:text-zinc-400">{progress.label}</p>
              </>
            ) : (
              <p className="text-body text-zinc-500 dark:text-zinc-400">{t("extensionIdle")}</p>
            )}
            {badges.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {badges.map((badge) => (
                  <StatusBadge key={badge.key} badge={badge} />
                ))}
              </div>
            ) : null}
          </div>

          {optionTitle ? (
            <div className="flex items-center gap-3 rounded-2xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
              <div className="min-w-0 flex-1">
                <div className="text-label font-medium text-zinc-800 dark:text-zinc-100">
                  {t(optionTitle)}
                </div>
                {provider.optionHint ? (
                  <div className="mt-0.5 text-body leading-snug text-zinc-500 dark:text-zinc-400">
                    {t(provider.optionHint)}
                  </div>
                ) : null}
              </div>
              <Toggle
                checked={option}
                disabled={pending}
                onChange={onOptionChange}
                label={t(optionTitle)}
              />
            </div>
          ) : null}
        </>
      ) : (
        <p className="rounded-2xl border border-dashed border-zinc-200 p-3 text-body leading-snug text-zinc-500 dark:border-zinc-700 dark:text-zinc-400">
          {t("extensionSettingsHint")}
        </p>
      )}

      {onChangeOrder ? (
        <WatchSourcePlace
          source={providerId}
          order={settings.platform.twitch.watchSourcePriority}
          onChangeOrder={onChangeOrder}
        />
      ) : null}

      {onSetup ? (
        <button
          type="button"
          onClick={onSetup}
          className="text-body font-semibold text-[var(--accent-text)] hover:underline"
        >
          {t("extensionAccountSetup")}
        </button>
      ) : null}
    </section>
  );
}

// A provider's option title and hint, translated, or nothing when it has none.
function optionTexts(provider: ProviderEntry, t: (key: string) => string): string[] {
  return [provider.optionTitle, provider.optionHint].flatMap((key) => (key ? [t(key)] : []));
}

export function twitchExtensionSearchText(t: (key: string) => string): string {
  return [
    t("extensionSettingsTitle"),
    t("extensionSettingsHint"),
    ...AVAILABLE_PROVIDERS.flatMap((provider) => [
      provider.name,
      t(provider.hint),
      ...optionTexts(provider, t),
    ]),
  ]
    .join(" ")
    .toLocaleLowerCase();
}

export function TwitchExtensionSettings({
  settings,
  onChange,
  onTakeoversChange,
  onAutoOpenPacksChange,
  query = "",
  badge,
}: {
  settings: ExtensionSettings;
  // Beside the title, such as whose settings these are.
  badge?: React.ReactNode;
  query?: string;
  onChange(provider: TwitchExtensionProviderId, enabled: boolean): Promise<boolean>;
  onAutoOpenPacksChange(enabled: boolean): Promise<void>;
  onTakeoversChange(enabled: boolean): Promise<void>;
}) {
  const t = useT();
  const [pending, setPending] = useState<TwitchExtensionProviderId>();
  const [failure, setFailure] = useState<string>();

  async function run(provider: TwitchExtensionProviderId, operation: () => Promise<void>) {
    if (pending) return;
    setPending(provider);
    setFailure(undefined);
    try {
      await operation();
    } catch {
      setFailure("extensionUnavailable");
    } finally {
      setPending(undefined);
    }
  }

  const changeEnabled = (provider: TwitchExtensionProviderId, enabled: boolean) =>
    run(provider, async () => {
      const result = await onChange(provider, enabled);
      if (enabled && !result) setFailure("extensionPermissionRequired");
    });
  const optionState: Partial<
    Record<TwitchExtensionProviderId, { checked: boolean; onChange(value: boolean): void }>
  > = {
    nopixel: {
      checked: settings.twitchExtensions.nopixel.autoOpenPacks,
      onChange: (value: boolean) => run("nopixel", () => onAutoOpenPacksChange(value)),
    },
    fortnite: {
      checked: settings.twitchExtensions.fortnite.allowTakeovers,
      onChange: (value: boolean) => run("fortnite", () => onTakeoversChange(value)),
    },
  };

  const normalizedQuery = query.trim().toLocaleLowerCase();
  const matches = (...texts: string[]) =>
    !normalizedQuery || texts.join(" ").toLocaleLowerCase().includes(normalizedQuery);
  const groupMatch = matches(t("extensionSettingsTitle"), t("extensionSettingsHint"));
  const visible = AVAILABLE_PROVIDERS.filter(
    (provider) =>
      groupMatch || matches(provider.name, t(provider.hint), ...optionTexts(provider, t)),
  );

  return (
    <SettingsSection
      id="twitch.extensions"
      title={t("extensionSettingsTitle")}
      description={t("extensionSettingsHint")}
      badge={badge}
      forceExpanded={Boolean(normalizedQuery)}
    >
      <div className="divide-y divide-zinc-100 dark:divide-zinc-800/70">
        {visible.map((provider) => {
          const Icon = provider.icon;
          const enabled = settings.twitchExtensions[provider.id].enabled;
          // The provider-specific option only means something once the provider
          // runs, so it stays out of the way until then — unless search hit it.
          const option = optionState[provider.id];
          const showOption =
            provider.optionTitle !== undefined
            && option !== undefined
            && (enabled || (Boolean(normalizedQuery) && matches(...optionTexts(provider, t))));
          return (
            <div key={provider.id} className="py-2.5">
              <div className="flex items-center gap-3">
                <div
                  className={cn(
                    "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg",
                    enabled
                      ? "bg-[var(--accent-soft)] text-[var(--accent-text)]"
                      : "bg-zinc-100 text-zinc-400 dark:bg-zinc-800 dark:text-zinc-500",
                  )}
                >
                  <Icon size={14} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-title font-medium text-zinc-800 dark:text-zinc-100">
                    {provider.name}
                  </div>
                  <div className="mt-0.5 text-body leading-snug text-zinc-500 dark:text-zinc-400">
                    {t(provider.hint)}
                  </div>
                </div>
                <Toggle
                  label={provider.name}
                  checked={enabled}
                  disabled={pending !== undefined}
                  onChange={(value) => changeEnabled(provider.id, value)}
                />
              </div>
              {showOption && provider.optionTitle && option ? (
                <div className="ml-3.5 mt-2 border-l-2 border-zinc-100 pl-[1.625rem] dark:border-zinc-800">
                  <SettingRow
                    title={t(provider.optionTitle)}
                    description={provider.optionHint ? t(provider.optionHint) : ""}
                    checked={option.checked}
                    disabled={pending !== undefined || !enabled}
                    onChange={option.onChange}
                  />
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      {failure ? (
        <p role="status" className="text-body text-amber-700 dark:text-amber-400">
          {t(failure)}
        </p>
      ) : null}
    </SettingsSection>
  );
}
