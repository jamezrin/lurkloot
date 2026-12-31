import type React from "react";
import { useContext, useRef, useState } from "react";
import { arrayMove } from "@dnd-kit/helpers";
import { DragDropProvider } from "@dnd-kit/react";
import { useSortable } from "@dnd-kit/react/sortable";
import { CircleHelp, Coins, Eye, Plus } from "lucide-react";
import { Segmented } from "./controls";
import type { Platform, WatchSourceId } from "@lurkloot/shared/models";
import { IDLE_WATCHLIST_LIMIT } from "@lurkloot/shared/settings";
import { keepsWatchStreak } from "@lurkloot/shared/watchStreaks";
import { isChannelBlocked } from "@lurkloot/shared/blockedChannels";
import { I18nContext, useT } from "./context";
import { PageCard } from "./pageCard";
import { formatRelative, formatViewers } from "./format";
import { numberFormat } from "./intlFormat";
import { channelUrl } from "./viewModels";
import type { StreamerItem } from "./types";
import {
  CompactRow,
  DragHandle,
  EmptyPanel,
  EmptyPanelAction,
  Pill,
  RemoveRowButton,
  reorderFromDragEnd,
  preventNativeDrag,
  type SortableDragEndEvent,
} from "./primitives";
import { Tip } from "./tooltip";
import { ViewToolbar } from "./viewToolbar";
import { WatchSourcePlace } from "./watchSourcePriority";
import { useWatchStreakView } from "./watchStreakView";
import {
  BlockedChannelPill,
  ChannelPointsOffPill,
  type IdleWatchlistStreaks,
  WatchStreakDefaultField,
  WatchStreakToggle,
  WatchStreakListControls,
  WatchStreaksTab,
  WatchStreakHistoryPageCard,
  hasWatchStreakHistory,
} from "./watchStreakHistory";

/** The channel name in what the user typed or pasted: a bare name, an @name, or
 * a channel link on either platform. Undefined when nothing usable is left. */
export function channelNameFromInput(value: string): string | undefined {
  const trimmed = value.trim();
  const link = /^(?:https?:\/\/)?(?:www\.|m\.)?(?:twitch\.tv|kick\.com)\/(?:@)?([^/?#\s]+)/i.exec(
    trimmed,
  );
  const name = (link ? link[1]! : trimmed.replace(/^@/, "")).toLowerCase();
  return /^[a-z0-9_-]+$/.test(name) ? name : undefined;
}

type WatchlistTab = "channels" | "streaks";

/** The Watchlist destination. The add field sits at the top, always
 * open, with where the list falls in the watch order right under it, so
 * nothing about the list waits at the bottom of a long page. Where the
 * platform has watch streaks, a second tab shows them: the account's streaks,
 * which ones are kept, and what Lurkloot saw of them.
 *
 * `cards` (a wide window frame) shows both at once instead, as two cards
 * the page's height whatever they hold, with no tab switch. The add field and
 * the watch order stay in view; only the list of channels under them scrolls.
 * A platform without streaks keeps the same Channels card in the same place,
 * so changing platform does not rearrange the page. */
export function IdleWatchlistPanel({
  platform,
  streamers,
  watchOrder,
  onChangeOrder,
  onChange,
  streaks,
  blockedChannels,
  cards = false,
}: {
  platform: Platform;
  streamers: StreamerItem[];
  // The platform's blocked channels. A Watchlist channel on it is never watched.
  blockedChannels?: readonly string[];
  streaks?: IdleWatchlistStreaks;
  // Lays the page out as cards, the channels beside the streaks.
  cards?: boolean;
  // The platform's watch-source priority, which decides when the list is used.
  watchOrder?: readonly WatchSourceId[];
  onChangeOrder?(): void;
  onChange(streamers: StreamerItem[]): void | Promise<void>;
}) {
  const t = useT();
  const [value, setValue] = useState("");
  const [notice, setNotice] = useState<string | undefined>();
  const full = streamers.length >= IDLE_WATCHLIST_LIMIT;
  const [tab, setTab] = useState<WatchlistTab>("channels");
  // Read here, once, so the filters can sit in the card's header while the rows
  // they filter scroll below it.
  const [streakView, setStreakView] = useWatchStreakView(Boolean(streaks));
  const inputRef = useRef<HTMLInputElement>(null);

  function endDrag(event: SortableDragEndEvent): void {
    const next = reorderFromDragEnd(streamers, event);
    if (next === streamers) return;
    void onChange(next);
  }

  function addChannel(): void {
    const username = channelNameFromInput(value);
    if (!username) {
      if (value.trim()) setNotice(t("watchlistInvalid"));
      return;
    }
    // The id is the login; the name can be a display name that differs from it.
    if (streamers.some((streamer) => streamer.id.toLowerCase() === username)) {
      setNotice(t("watchlistDuplicate", username));
      return;
    }
    void onChange([...streamers, { id: username, name: username, live: false }]);
    setValue("");
    setNotice(undefined);
  }

  const keptCount = streaks?.rows?.filter(({ kept }) => kept).length;
  const count = `${streamers.length}/${IDLE_WATCHLIST_LIMIT}`;
  const controls = (
    <>
      <form
        className="space-y-1"
        onSubmit={(event) => {
          event.preventDefault();
          addChannel();
        }}
      >
        <div className="flex gap-2">
          <input
            ref={inputRef}
            data-watchlist-input
            value={value}
            disabled={full}
            aria-label={t("addChannel")}
            onChange={(event) => {
              setValue(event.target.value);
              setNotice(undefined);
            }}
            placeholder={t(
              full ? "watchlistFull" : "watchlistAddPlaceholder",
              String(IDLE_WATCHLIST_LIMIT),
            )}
            className="min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-label leading-4 font-medium text-zinc-900 outline-none placeholder:text-zinc-400 focus:border-[var(--accent-ring)] disabled:cursor-not-allowed disabled:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:disabled:bg-zinc-900/50"
          />
          <button
            type="submit"
            data-watchlist-add
            disabled={full || !value.trim()}
            // Until there is a name to add, an outlined button rather than a
            // faded black slab, which read as broken rather than waiting.
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--ink)] bg-[var(--ink)] px-3 text-label leading-4 font-semibold text-[var(--ink-contrast)] disabled:cursor-default disabled:border-zinc-200 disabled:bg-transparent disabled:text-zinc-400 dark:disabled:border-zinc-700 dark:disabled:text-zinc-500"
          >
            <Plus size={13} aria-hidden /> {t("add")}
          </button>
        </div>
        {notice ? (
          <p
            role="status"
            data-watchlist-notice
            className="px-1 text-body text-amber-600 dark:text-amber-400"
          >
            {notice}
          </p>
        ) : null}
      </form>

      {watchOrder && onChangeOrder ? (
        <WatchSourcePlace
          source="watchlist"
          order={watchOrder}
          onChangeOrder={onChangeOrder}
          named
        />
      ) : null}
    </>
  );
  const orderHeading = (
    <div className="flex items-center gap-2 pt-1">
      <span className="text-body font-semibold text-zinc-500 dark:text-zinc-400">
        {t("watchlistOrderTitle")}
      </span>
      <span className="truncate text-meta text-zinc-400 dark:text-zinc-500">
        {t("watchlistOrderHint")}
      </span>
      <span className="h-px flex-1 bg-zinc-200 dark:bg-zinc-800" />
    </div>
  );
  const rows = (
    <DragDropProvider onDragEnd={endDrag}>
      <div className="space-y-1.5">
        {streamers.map((streamer, index) => (
          <SortableIdleWatchlist
            key={streamer.id}
            streamer={streamer}
            index={index}
            count={streamers.length}
            platform={platform}
            blocked={isChannelBlocked(blockedChannels, {
              username: streamer.id,
              aliases: streamer.aliases,
            })}
            streak={
              streaks
                ? {
                    enabled: keepsWatchStreak(streaks.choice, streamer.id),
                    onToggle: (enabled) => streaks.onToggle(streamer.id.toLowerCase(), enabled),
                  }
                : undefined
            }
            onRemove={() => void onChange(streamers.filter((entry) => entry.id !== streamer.id))}
            onMove={(toIndex) => void onChange(arrayMove(streamers, index, toIndex))}
          />
        ))}
      </div>
    </DragDropProvider>
  );
  const empty = (
    <EmptyPanel fill={cards}>
      <EmptyPanelAction
        message={t("noWatchlist")}
        label={t("addChannel")}
        onClick={() => inputRef.current?.focus()}
        attributes={{ "data-watchlist-empty-add": "" }}
      />
    </EmptyPanel>
  );
  const streaksContent = streaks ? (
    <WatchStreaksTab
      streaks={streaks}
      view={streakView}
      onViewChange={setStreakView}
      // As a card, the setting and the filters stay in view above the rows
      // instead.
      setting={!cards}
      controls={!cards}
      fill={cards}
      // As cards, the history has a card of its own under this one.
      withHistory={!cards}
      onShowChannels={() => {
        // As cards, the add field is already in view.
        if (cards) inputRef.current?.focus();
        else setTab("channels");
      }}
    />
  ) : null;

  if (cards) {
    return (
      <div
        id="idle-watchlist"
        data-watchlist-page
        className="grid min-h-0 flex-1 grid-cols-2 grid-rows-[minmax(0,1fr)] gap-4"
      >
        <PageCard
          headingId="watchlist-section-channels"
          labelKey="watchlistTabChannels"
          count={<span data-watchlist-count>{count}</span>}
          attributes={{ "data-watchlist-section": "channels" }}
          lead={
            <div className="space-y-2">
              {controls}
              {streamers.length > 0 ? orderHeading : null}
            </div>
          }
        >
          {streamers.length > 0 ? <div data-tour="watchlist">{rows}</div> : empty}
        </PageCard>
        {streaks ? (
          // The streaks, and their history in a card of its own under them:
          // each body scrolls by itself, and the history takes at most half
          // the column so the rows always keep room. Each card keeps room for
          // its body under its header; a window too short for both scrolls
          // the column instead, so the history is never cut off.
          <div
            data-watchlist-streaks-column
            className="nice-scroll flex min-h-0 min-w-0 flex-col gap-4 overflow-y-auto"
          >
            <PageCard
              headingId="watchlist-section-streaks"
              labelKey="watchlistTabStreaks"
              count={keptCount}
              attributes={{ "data-watchlist-section": "streaks" }}
              lead={
                <div className="space-y-2 pb-0.5">
                  <WatchStreakDefaultField streaks={streaks} />
                  <WatchStreakListControls
                    streaks={streaks}
                    view={streakView}
                    onChange={setStreakView}
                  />
                </div>
              }
              className="min-h-48 flex-1"
            >
              {streaksContent}
            </PageCard>
            {hasWatchStreakHistory(streaks) ? (
              <WatchStreakHistoryPageCard
                history={streaks.history}
                className="max-h-[50%] min-h-32"
              />
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  const showStreaks = Boolean(streaks) && tab === "streaks";
  return (
    <section id="idle-watchlist" className="space-y-2">
      <ViewToolbar>
        {streaks ? (
          <Segmented<WatchlistTab>
            label={t("navWatchlist")}
            value={tab}
            itemAttribute="data-watchlist-tab"
            options={[
              { value: "channels", label: t("watchlistTabChannels") },
              { value: "streaks", label: t("watchlistTabStreaks"), count: keptCount },
            ]}
            onChange={setTab}
          />
        ) : null}
        {showStreaks ? null : (
          <span
            data-watchlist-count
            className="font-mono text-body text-zinc-400 tabular dark:text-zinc-500"
          >
            {count}
          </span>
        )}
      </ViewToolbar>
      {showStreaks ? (
        streaksContent
      ) : (
        <>
          {controls}
          {streamers.length > 0 ? (
            <div data-tour="watchlist" className="space-y-1.5">
              {orderHeading}
              {rows}
            </div>
          ) : (
            empty
          )}
        </>
      )}
    </section>
  );
}

function SortableIdleWatchlist({
  streamer,
  index,
  count,
  platform,
  blocked,
  streak,
  onRemove,
  onMove,
}: {
  streamer: StreamerItem;
  index: number;
  count: number;
  platform: Platform;
  blocked: boolean;
  streak?: { enabled: boolean; onToggle(enabled: boolean): void };
  onRemove(): void;
  onMove(toIndex: number): void;
}) {
  // The new dnd-kit animates the real element, so there is no DragOverlay copy
  // and no transform/transition to apply by hand.
  const t = useT();
  const { ref, handleRef, isDragging } = useSortable({ id: streamer.id, index });
  const status = <IdleWatchlistStatus streamer={streamer} />;
  return (
    <div ref={ref} onDragStart={preventNativeDrag}>
      <CompactRow
        index={index}
        rankCount={count}
        rankLabel={streamer.name}
        onRankMove={onMove}
        avatar={streamer.name.slice(0, 2).toUpperCase()}
        avatarImageUrl={streamer.imageUrl}
        avatarStyle={{ backgroundColor: "var(--accent-soft)", color: "var(--accent-text)" }}
        title={streamer.name}
        // A name without a channel has no page to open.
        titleHref={
          streamer.notFound ? undefined : (streamer.url ?? channelUrl(platform, streamer.id))
        }
        subtitle={
          streamer.points ? (
            <>
              <ChannelPointsBalance points={streamer.points} />
              {streamer.subtitle ? ` · ${streamer.subtitle}` : null}
            </>
          ) : (
            streamer.subtitle
          )
        }
        dimmed={isDragging}
        dragHandle={<DragHandle handleRef={handleRef} label={t("reorderItem", streamer.name)} />}
        trailing={
          <span className="flex shrink-0 items-center gap-1.5">
            {blocked ? (
              <BlockedChannelPill />
            ) : (
              <>
                {streamer.pointsOff ? <ChannelPointsOffPill /> : null}
                {streamer.alsoWatched ? <AlsoWatchingPill /> : null}
                {status}
              </>
            )}
            {streak && !blocked ? (
              <WatchStreakToggle
                name={streamer.name}
                enabled={streak.enabled}
                onToggle={streak.onToggle}
              />
            ) : null}
            <RemoveRowButton label={t("removeItem", streamer.name)} onClick={onRemove} />
          </span>
        }
      />
    </div>
  );
}

/** The account's channel points on the row's channel. The number is given in
 * full: a balance is compared with what a reward costs. */
function ChannelPointsBalance({
  points: view,
}: {
  points: NonNullable<StreamerItem["points"]>;
}): React.ReactElement {
  const t = useT();
  const { locale } = useContext(I18nContext);
  const balance =
    view.kind === "balance"
      ? numberFormat(locale.replace(/_/g, "-")).format(view.points)
      : undefined;
  const age = view.kind === "balance" && view.since ? formatRelative(view.since, t) : undefined;
  const label =
    view.kind === "none"
      ? t("channelPointsNoneHint")
      : balance === undefined
        ? t("channelPointsUnread")
        : age
          ? t("channelPointsBalanceStale", [balance, age])
          : t("channelPointsBalance", balance);
  return (
    <Tip label={label}>
      <span role="img" aria-label={label} data-channel-points={view.kind} className="tabular-nums">
        {view.kind === "none" ? (
          t("channelPointsNone")
        ) : (
          <>
            <Coins size={11} aria-hidden className="me-1 inline-block align-[-1px]" />
            <bdi
              className={
                balance === undefined || age
                  ? undefined
                  : "font-medium text-zinc-700 dark:text-zinc-200"
              }
            >
              {balance ?? "–"}
            </bdi>
            {age ? ` (${age})` : null}
          </>
        )}
      </span>
    </Tip>
  );
}

// The channel watched for channel points beside the farmed one. In the tone of a
// streak that is being kept, which is the same kind of quiet background work.
function AlsoWatchingPill(): React.ReactElement {
  const t = useT();
  const hint = t("watchlistAlsoWatchingHint");
  return (
    <Tip label={hint}>
      <span role="img" aria-label={hint} data-also-watching="" className="flex">
        <Pill tone="accent">{t("watchlistAlsoWatching")}</Pill>
      </span>
    </Tip>
  );
}

// The platform has no channel with this name: a typo, a rename or a deleted
// account, which would otherwise look like a channel that is never live.
function ChannelNotFoundPill(): React.ReactElement {
  const t = useT();
  const hint = t("watchlistNotFoundHint");
  return (
    <Tip label={hint}>
      <span role="img" aria-label={hint} data-channel-not-found="" className="flex">
        <Pill tone="warning">
          <CircleHelp size={9} aria-hidden />
          {t("watchlistNotFound")}
        </Pill>
      </span>
    </Tip>
  );
}

function IdleWatchlistStatus({ streamer }: { streamer: StreamerItem }): React.ReactElement {
  const t = useT();
  if (streamer.notFound) return <ChannelNotFoundPill />;
  if (streamer.live) {
    // Same eye-plus-count grammar (and same accessible label) the status line
    // uses, so a bare number means viewers wherever it appears.
    const viewers =
      streamer.viewers != null ? t("viewerCount", formatViewers(streamer.viewers)) : undefined;
    return (
      <Tip label={viewers}>
        <span role={viewers ? "img" : undefined} aria-label={viewers}>
          <Pill tone="live">
            {streamer.viewers != null ? (
              <>
                <Eye size={9} aria-hidden />
                {formatViewers(streamer.viewers)}
              </>
            ) : (
              t("live")
            )}
          </Pill>
        </span>
      </Tip>
    );
  }
  return <></>;
}
