import type React from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Checkbox } from "@base-ui/react/checkbox";
import { Popover } from "@base-ui/react/popover";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Check, ChevronDown, ChevronUp, ListOrdered, Pin, Star } from "lucide-react";
import type {
  CampaignMode,
  Platform,
  RewardFilter,
  RewardKind,
  SubscriptionRewardMode,
  UnlinkedCampaignMode,
} from "@lurkloot/shared/models";
import {
  moveKindInOrder,
  PLATFORM_REWARD_KINDS,
  REWARD_GROUPS,
  REWARD_KINDS,
  SUBSCRIPTION_REWARD_MODES,
  defaultRewardFilter,
  isRewardFilterNarrowed,
  normalizeRewardFilter,
  rewardGroupKinds,
  rewardKindRows,
  toggleRewardGroup,
  toggleRewardKind,
  withKindOrder,
  withRewardGroupKinds,
  type RewardGroup,
} from "@lurkloot/shared/rewardFilter";
import { CAMPAIGN_MODES } from "@lurkloot/shared/campaignPicks";
import {
  DEFAULT_UNLINKED_CAMPAIGN_MODE,
  UNLINKED_CAMPAIGN_MODES,
} from "@lurkloot/shared/unlinkedCampaigns";
import { useT } from "./context";
import { FLOATING_POPUP_CLASS } from "./dropdown";
import { FLOATING_POSITIONER_CLASS, usePortalContainer } from "./portal";
import { useCloseOnOutsideScroll } from "./outsideScroll";
import { Segmented, SEGMENT_OPTION_CLASS, SEGMENT_TRACK_CLASS } from "./controls";
import { cn, Toggle } from "./primitives";
import { Tip } from "./tooltip";

const KIND_KEYS: Record<RewardKind, string> = {
  item: "rewardKindItem",
  badge: "rewardKindBadge",
  emote: "rewardKindEmote",
};

const GROUP_KEYS: Record<RewardGroup, string> = {
  pinned: "rewardGroupPinned",
  favourite: "rewardGroupFavourite",
  other: "rewardGroupOther",
};

const MODE_KEYS: Record<SubscriptionRewardMode, string> = {
  include: "subscriptionModeInclude",
  skip: "subscriptionModeSkip",
  only: "subscriptionModeOnly",
};

const MODE_HINT_KEYS: Record<SubscriptionRewardMode, string> = {
  include: "subscriptionModeIncludeHint",
  skip: "subscriptionModeSkipHint",
  only: "subscriptionModeOnlyHint",
};

const UNLINKED_MODE_KEYS: Record<UnlinkedCampaignMode, string> = {
  include: "unlinkedModeInclude",
  skip: "unlinkedModeSkip",
  last: "unlinkedModeLast",
};

const UNLINKED_MODE_HINT_KEYS: Record<UnlinkedCampaignMode, string> = {
  include: "unlinkedModeIncludeHint",
  skip: "unlinkedModeSkipHint",
  last: "unlinkedModeLastHint",
};

const CAMPAIGN_MODE_KEYS: Record<CampaignMode, string> = {
  all: "campaignModeAll",
  picked: "campaignModePicked",
};

const CAMPAIGN_MODE_HINT_KEYS: Record<CampaignMode, string> = {
  all: "campaignModeAllHint",
  picked: "campaignModePickedHint",
};

const SECTION_TITLE_CLASS =
  "text-meta font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400";
const HINT_CLASS = "text-meta leading-snug text-zinc-500 dark:text-zinc-400";
const BOX_CLASS =
  "grid h-4 w-4 shrink-0 place-items-center rounded-[5px] border border-zinc-300 group-data-[checked]:border-[var(--ink)] group-data-[checked]:bg-[var(--ink)] group-data-[checked]:text-[var(--ink-contrast)] group-data-[disabled]:opacity-60 dark:border-zinc-600";

/** A row of mutually exclusive options, one of them always chosen. Every
 * three-way choice in the reward menu and in Settings uses it, so they look
 * and behave the same. `attribute` names the data attributes tests read:
 * data-<attribute>-mode on the group, data-<attribute>-option on each option. */
function SegmentedChoice<T extends string>({
  labelledBy,
  describedBy,
  options,
  value,
  optionLabel,
  attribute,
  onChange,
}: {
  labelledBy: string;
  describedBy: string;
  options: readonly T[];
  value: T;
  optionLabel(option: T): string;
  attribute: string;
  onChange(value: T): void;
}): React.ReactElement {
  return (
    <RadioGroup
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      value={value}
      onValueChange={(next) => {
        const option = options.find((entry) => entry === next);
        if (option && option !== value) onChange(option);
      }}
      {...{ [`data-${attribute}-mode`]: value }}
      className={cn("flex gap-0.5", SEGMENT_TRACK_CLASS)}
    >
      {options.map((option) => (
        <Radio.Root
          key={option}
          value={option}
          {...{ [`data-${attribute}-option`]: option }}
          className={cn(
            "flex-1 cursor-default select-none py-1 text-center text-body",
            SEGMENT_OPTION_CLASS,
          )}
        >
          {optionLabel(option)}
        </Radio.Root>
      ))}
    </RadioGroup>
  );
}

/** Whether every campaign is farmed or only the ones the user picks: the switch
 * in the Queue's title row, like the Games page's. Each option explains itself
 * in its tooltip, as the row has no room for the hint Settings shows. */
export function CampaignModeSwitch({
  value,
  onChange,
}: {
  value: CampaignMode;
  onChange(value: CampaignMode): void;
}): React.ReactElement {
  const t = useT();
  return (
    <Segmented
      label={t("campaignModeTitle")}
      value={value}
      itemAttribute="data-queue-campaigns"
      options={CAMPAIGN_MODES.map((mode) => ({
        value: mode,
        label: t(CAMPAIGN_MODE_KEYS[mode]),
        hint: t(CAMPAIGN_MODE_HINT_KEYS[mode]),
      }))}
      onChange={onChange}
    />
  );
}

/** The same choice in Settings, with its hint written out. */
export function CampaignModeField({
  value,
  onChange,
}: {
  value: CampaignMode;
  onChange(value: CampaignMode): void;
}): React.ReactElement {
  const t = useT();
  const titleId = useId();
  const hintId = useId();
  return (
    <div className="space-y-1">
      <div id={titleId} className={SECTION_TITLE_CLASS}>
        {t("campaignModeTitle")}
      </div>
      <SegmentedChoice
        labelledBy={titleId}
        describedBy={hintId}
        options={CAMPAIGN_MODES}
        value={value}
        optionLabel={(mode) => t(CAMPAIGN_MODE_KEYS[mode])}
        attribute="campaign"
        onChange={onChange}
      />
      <p id={hintId} className={HINT_CLASS}>
        {t(CAMPAIGN_MODE_HINT_KEYS[value])}
      </p>
    </div>
  );
}

/** What happens to campaigns whose account is not linked: farmed, skipped, or
 * farmed after every linked one. Shared by the Queue menu and Settings, like
 * RewardFilterFields, so both edit the one setting the same way. */
export function UnlinkedCampaignsField({
  value,
  onChange,
}: {
  value: UnlinkedCampaignMode;
  onChange(value: UnlinkedCampaignMode): void;
}): React.ReactElement {
  const t = useT();
  const titleId = useId();
  const hintId = useId();
  return (
    <div className="space-y-1">
      <div id={titleId} className={SECTION_TITLE_CLASS}>
        {t("unlinkedCampaignsTitle")}
      </div>
      <SegmentedChoice
        labelledBy={titleId}
        describedBy={hintId}
        options={UNLINKED_CAMPAIGN_MODES}
        value={value}
        optionLabel={(mode) => t(UNLINKED_MODE_KEYS[mode])}
        attribute="unlinked"
        onChange={onChange}
      />
      <p id={hintId} className={HINT_CLASS}>
        {t(UNLINKED_MODE_HINT_KEYS[value])}
      </p>
    </div>
  );
}

function GroupHeading({ group }: { group: RewardGroup }): React.ReactElement {
  const t = useT();
  const iconClass = "shrink-0 text-zinc-700 dark:text-zinc-200";
  const icon =
    group === "pinned" ? (
      <Pin size={15} strokeWidth={2.25} aria-hidden className={iconClass} />
    ) : group === "favourite" ? (
      <Star size={15} aria-hidden className="shrink-0 fill-amber-400 text-amber-500" />
    ) : (
      <ListOrdered size={15} strokeWidth={2.25} aria-hidden className={iconClass} />
    );
  // Every heading reserves two lines, so the three line up whatever a
  // translation wraps to.
  return (
    <span className="flex flex-col items-center gap-1 text-center">
      {icon}
      <span className="line-clamp-2 min-h-[2lh] leading-tight [overflow-wrap:anywhere]">
        {t(GROUP_KEYS[group])}
      </span>
    </span>
  );
}

// A grid line a heading acts on, so its cells can be highlighted while the
// heading is hovered or focused.
type GridLine = { group: RewardGroup } | { kind: RewardKind };

const HEADING_BUTTON_CLASS =
  "rounded-md outline-none hover:bg-[var(--ink-soft)] focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] disabled:cursor-not-allowed disabled:hover:bg-transparent";

/** Which reward kinds each Queue group farms (#932): kinds as rows, the
 * Queue's groups as columns, in Queue order. An empty column farms nothing
 * from its group, so farming only pins is the favourite and other columns
 * left empty. The grid as a whole keeps one kind, so something is always
 * farmed. Each heading is a button that ticks its whole column or row, or
 * unticks it when all of it is ticked (#934); one that would empty the grid
 * is disabled. */
function RewardKindsGrid({
  platform,
  filter,
  onChange,
}: {
  platform: Platform;
  filter: RewardFilter;
  onChange(filter: RewardFilter): void;
}): React.ReactElement {
  const t = useT();
  const titleId = useId();
  const hintId = useId();
  // Hover and keyboard focus are tracked apart, so leaving one keeps the
  // shading of the other; the hovered heading wins while both apply.
  const [hovered, setHovered] = useState<GridLine | null>(null);
  const [focused, setFocused] = useState<GridLine | null>(null);
  const line = hovered ?? focused;
  // Rows in the reward type order when one is set (#1189), else badges first.
  const available = rewardKindRows(filter, platform);
  const ordering = filter.kindOrder !== undefined;
  // An order needs two kinds to mean anything: Kick has only items.
  const canOrder = PLATFORM_REWARD_KINDS[platform].length > 1;
  const moveButtons = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocus = useRef<string | undefined>(undefined);
  const [announcement, setAnnouncement] = useState("");
  // A moved row re-renders in its new place: keep focus on the button that
  // moved it, or on its other arrow when that one is now disabled.
  useEffect(() => {
    const key = pendingFocus.current;
    if (!key) return;
    pendingFocus.current = undefined;
    const [kind, direction] = key.split(".");
    const button = moveButtons.current.get(key);
    const other = moveButtons.current.get(`${kind}.${direction === "up" ? "down" : "up"}`);
    (button?.disabled ? other : button)?.focus();
  }, [filter.kindOrder]);
  const move = (kind: RewardKind, offset: -1 | 1, button: HTMLButtonElement) => {
    const next = moveKindInOrder(filter, kind, offset);
    if (next === filter) return;
    // The button's own root: the site demo mounts the popup in a shadow root,
    // where document.activeElement is the shadow host.
    const root = button.getRootNode() as Document | ShadowRoot;
    if (root.activeElement === button)
      pendingFocus.current = `${kind}.${offset === -1 ? "up" : "down"}`;
    setAnnouncement(
      t("rewardKindOrderMoved", [
        t(KIND_KEYS[kind]),
        String((next.kindOrder ?? []).indexOf(kind) + 1),
      ]),
    );
    onChange(next);
  };
  const ticked = REWARD_GROUPS.reduce(
    (count, group) => count + rewardGroupKinds(filter, group).length,
    0,
  );
  const lit = (group: RewardGroup, kind: RewardKind) =>
    line !== null && ("group" in line ? line.group === group : line.kind === kind);
  const watch = (target: GridLine) => ({
    onMouseEnter: () => setHovered(target),
    onMouseLeave: () => setHovered(null),
    onFocus: () => setFocused(target),
    onBlur: () => setFocused(null),
  });
  return (
    <div className="space-y-1">
      <div id={titleId} className={SECTION_TITLE_CLASS}>
        {t("rewardKindsTitle")}
      </div>
      <p id={hintId} className={HINT_CLASS}>
        {t("rewardKindsGroupsDescription")}
      </p>
      <table
        aria-labelledby={titleId}
        aria-describedby={hintId}
        data-reward-kinds-grid=""
        className="w-full table-fixed border-separate border-spacing-0"
      >
        <thead>
          <tr>
            <td />
            {REWARD_GROUPS.map((group) => {
              const kinds = rewardGroupKinds(filter, group);
              const full = available.every((kind) => kinds.includes(kind));

              const next = toggleRewardGroup(filter, platform, group);
              const action = t(
                full ? "rewardGridUntickAll" : "rewardGridTickAll",
                t(GROUP_KEYS[group]),
              );
              return (
                <th
                  key={group}
                  scope="col"
                  data-reward-group={group}
                  className="w-16 px-0.5 pb-1.5 align-top text-meta font-semibold text-zinc-500 dark:text-zinc-400"
                >
                  <Tip label={action}>
                    <button
                      type="button"
                      aria-label={action}
                      disabled={!next}
                      data-reward-group-toggle={group}
                      onClick={() => next && onChange(next)}
                      {...watch({ group })}
                      className={cn(HEADING_BUTTON_CLASS, "w-full px-0.5 pt-0.5")}
                    >
                      <GroupHeading group={group} />
                    </button>
                  </Tip>
                </th>
              );
            })}
            {canOrder ? <td data-reward-order-column="" className="w-4" /> : null}
          </tr>
        </thead>
        <tbody>
          {available.map((kind) => {
            const full = REWARD_GROUPS.every((group) =>
              rewardGroupKinds(filter, group).includes(kind),
            );
            const next = toggleRewardKind(filter, platform, kind);
            const action = t(
              full ? "rewardGridUntickAll" : "rewardGridTickAll",
              t(KIND_KEYS[kind]),
            );
            return (
              <tr key={kind} className="group/row">
                <th
                  scope="row"
                  className="rounded-s-md py-0.5 text-start text-body font-normal text-zinc-700 group-hover/row:bg-[var(--ink-soft)] dark:text-zinc-200"
                >
                  <Tip label={action}>
                    <button
                      type="button"
                      aria-label={action}
                      disabled={!next}
                      data-reward-kind-toggle={kind}
                      onClick={() => next && onChange(next)}
                      {...watch({ kind })}
                      className={cn(
                        HEADING_BUTTON_CLASS,
                        "line-clamp-2 w-full px-1 py-0.5 text-start leading-tight",
                      )}
                    >
                      {t(KIND_KEYS[kind])}
                    </button>
                  </Tip>
                </th>
                {REWARD_GROUPS.map((group, index) => {
                  const kinds = rewardGroupKinds(filter, group);
                  const checked = kinds.includes(kind);
                  return (
                    <td
                      key={group}
                      data-reward-cell-lit={lit(group, kind) ? "" : undefined}
                      className={cn(
                        "py-1 text-center group-hover/row:bg-[var(--ink-soft)]",
                        index === REWARD_GROUPS.length - 1 && "rounded-e-md",
                        lit(group, kind)
                          && "bg-[var(--accent-soft)] group-hover/row:bg-[var(--accent-soft)]",
                      )}
                    >
                      <Checkbox.Root
                        checked={checked}
                        // The last kind left in the grid stays: something is
                        // always farmed.
                        disabled={checked && ticked === 1}
                        aria-label={t("rewardKindForGroup", [
                          t(KIND_KEYS[kind]),
                          t(GROUP_KEYS[group]),
                        ])}
                        data-reward-group={group}
                        data-reward-kind={kind}
                        onCheckedChange={(value) =>
                          onChange(
                            withRewardGroupKinds(
                              filter,
                              group,
                              REWARD_KINDS.filter((entry) =>
                                entry === kind ? value : kinds.includes(entry),
                              ),
                            ),
                          )
                        }
                        className="group inline-flex cursor-default rounded-[5px] align-middle outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] data-[disabled]:cursor-not-allowed"
                      >
                        <span className={BOX_CLASS}>
                          <Checkbox.Indicator className="flex">
                            <Check size={10} strokeWidth={3} aria-hidden />
                          </Checkbox.Indicator>
                        </span>
                      </Checkbox.Root>
                    </td>
                  );
                })}
                {canOrder ? (
                  // The column keeps its size while ordering is off, so the
                  // grid does not shift when the arrows come and go.
                  <td className="align-middle">
                    <div className="flex h-7 flex-col items-center" data-reward-kind-order={kind}>
                      {(ordering ? (["up", "down"] as const) : []).map((direction) => {
                        const index = available.indexOf(kind);
                        const label = t(
                          direction === "up" ? "rewardKindOrderMoveUp" : "rewardKindOrderMoveDown",
                          t(KIND_KEYS[kind]),
                        );
                        return (
                          <Tip key={direction} label={label}>
                            <button
                              ref={(element) => {
                                const key = `${kind}.${direction}`;
                                if (element) moveButtons.current.set(key, element);
                                else moveButtons.current.delete(key);
                              }}
                              type="button"
                              aria-label={label}
                              data-reward-kind-move={direction}
                              disabled={
                                direction === "up" ? index === 0 : index === available.length - 1
                              }
                              onClick={(event) =>
                                move(kind, direction === "up" ? -1 : 1, event.currentTarget)
                              }
                              className="flex h-3.5 w-4 items-center justify-center rounded text-zinc-400 outline-none hover:bg-[var(--ink-soft)] hover:text-zinc-800 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent dark:hover:text-zinc-100"
                            >
                              {direction === "up" ? (
                                <ChevronUp size={12} strokeWidth={2.5} aria-hidden />
                              ) : (
                                <ChevronDown size={12} strokeWidth={2.5} aria-hidden />
                              )}
                            </button>
                          </Tip>
                        );
                      })}
                    </div>
                  </td>
                ) : null}
              </tr>
            );
          })}
        </tbody>
      </table>
      {canOrder ? (
        <div className="space-y-0.5 pt-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-body font-medium text-zinc-700 dark:text-zinc-200">
              {t("rewardKindOrderTitle")}
            </span>
            <Toggle
              size="sm"
              checked={ordering}
              label={t("rewardKindOrderTitle")}
              onChange={(value) => onChange(withKindOrder(filter, platform, value))}
            />
          </div>
          {/* Both hints share one cell, so the menu keeps the taller one's
              height whichever is showing. */}
          <div className="grid">
            {([true, false] as const).map((on) => (
              <p
                key={String(on)}
                aria-hidden={on !== ordering || undefined}
                data-reward-kind-order-hint={on ? "on" : "off"}
                className={cn(
                  HINT_CLASS,
                  "col-start-1 row-start-1",
                  on !== ordering && "invisible",
                )}
              >
                {t(on ? "rewardKindOrderOnHint" : "rewardKindOrderOffHint")}
              </p>
            ))}
          </div>
          <span aria-live="polite" className="sr-only" data-reward-kind-order-status="">
            {announcement}
          </span>
        </div>
      ) : null}
    </div>
  );
}

/** The two questions of the reward filter: which kinds each Queue group farms,
 * and what to do with rewards that need a subscription. Shared by the Queue
 * menu and Settings, so both edit the one setting the same way. The Queue menu
 * lays the two out side by side, so it renders each part on its own. */
export function RewardFilterFields({
  platform,
  filter,
  showSubscriptions,
  onChange,
  parts = "both",
}: {
  platform: Platform;
  filter: RewardFilter;
  // Whether to ask the subscription question (showsSubscriptionChoice).
  showSubscriptions: boolean;
  onChange(filter: RewardFilter): void;
  parts?: "both" | "kinds" | "subscriptions";
}): React.ReactElement {
  const t = useT();
  const modesId = useId();
  const modesHintId = useId();
  const current = normalizeRewardFilter(filter, platform);
  return (
    <div className="space-y-3">
      {parts !== "subscriptions" ? (
        <RewardKindsGrid platform={platform} filter={current} onChange={onChange} />
      ) : null}
      {parts !== "kinds" && showSubscriptions ? (
        <div className="space-y-1">
          <div id={modesId} className={SECTION_TITLE_CLASS}>
            {t("subscriptionRewardsTitle")}
          </div>
          <SegmentedChoice
            labelledBy={modesId}
            describedBy={modesHintId}
            options={SUBSCRIPTION_REWARD_MODES}
            value={current.subscriptions}
            optionLabel={(mode) => t(MODE_KEYS[mode])}
            attribute="subscription"
            onChange={(mode) => onChange({ ...current, subscriptions: mode })}
          />
          <p id={modesHintId} className={HINT_CLASS}>
            {t(MODE_HINT_KEYS[current.subscriptions])}
          </p>
        </div>
      ) : null}
    </div>
  );
}

/** Whether a popup that mounts on open should already be mounted, hidden,
 * before it is first opened. It turns true once the browser is first idle
 * after the trigger mounts, or sooner when the trigger is hovered or focused
 * (`warmNow`), and stays true. Mounting the menu's controls is a large part of
 * what its first open costs, so doing it while nothing else runs keeps the click
 * on the trigger cheaper. */
function useWarmAfterIdle(): [warm: boolean, warmNow: () => void] {
  const [warm, setWarm] = useState(false);
  useEffect(() => {
    // A browser without idle callbacks (Safari) warms it on hover or focus.
    if (warm || typeof requestIdleCallback !== "function") return;
    const id = requestIdleCallback(() => setWarm(true));
    return () => cancelIdleCallback(id);
  }, [warm]);
  const warmNow = useCallback(() => setWarm(true), []);
  return [warm, warmNow];
}

/** The Queue's "Rewards to farm" button and menu. The button always reads
 * "Rewards to farm" (#934): no short label can say what the grid and the other
 * questions hold, so it only shows, with its accent and a dot, that something
 * differs from the defaults. The menu edits the same per-platform setting as
 * Settings: the kinds grid on the left, the other questions on the right.
 *
 * It is non-modal, like Dropdown: a modal popover locks page scroll by
 * restyling the body, and every body restyle makes Chrome re-measure the
 * extension popup. So any scroll outside the menu closes it
 * (useCloseOnOutsideScroll).
 *
 * The popup is mounted ahead of its first open and then kept mounted, hidden
 * while closed (useWarmAfterIdle), so opening only shows and positions it. */
export function RewardFilterMenu({
  platform,
  filter,
  showSubscriptions,
  unlinkedCampaigns,
  onChange,
  onUnlinkedCampaignsChange,
}: {
  platform: Platform;
  filter: RewardFilter;
  showSubscriptions: boolean;
  unlinkedCampaigns: UnlinkedCampaignMode;
  onChange(filter: RewardFilter): void;
  onUnlinkedCampaignsChange(value: UnlinkedCampaignMode): void;
}): React.ReactElement {
  const t = useT();
  const [portalRef, container] = usePortalContainer();
  const [open, setOpen] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  const [warm, warmNow] = useWarmAfterIdle();
  useCloseOnOutsideScroll(open, () => setOpen(false), popupRef, container);
  // The unlinked mode changes what is farmed as much as the filter does, so
  // it counts as customised too.
  const unlinkedChanged = unlinkedCampaigns !== DEFAULT_UNLINKED_CAMPAIGN_MODE;
  // So does a reward type order: it changes what is farmed first.
  const narrowed =
    unlinkedChanged
    || isRewardFilterNarrowed(filter, platform)
    || normalizeRewardFilter(filter, platform).kindOrder !== undefined;
  // The controls do not depend on whether the menu is open, so opening it,
  // which re-renders this component, leaves them be.
  const fields = useMemo(
    () => (
      <div data-reward-filter-fields="" className="grid grid-cols-[minmax(0,1fr)_12.5rem] gap-x-4">
        <RewardFilterFields
          platform={platform}
          filter={filter}
          showSubscriptions={showSubscriptions}
          onChange={onChange}
          parts="kinds"
        />
        <div
          data-reward-filter-options=""
          className="space-y-2 border-s border-zinc-200 ps-4 dark:border-zinc-800"
        >
          {showSubscriptions ? (
            <RewardFilterFields
              platform={platform}
              filter={filter}
              showSubscriptions={showSubscriptions}
              onChange={onChange}
              parts="subscriptions"
            />
          ) : null}
          <div
            className={cn(
              showSubscriptions && "border-t border-zinc-200 pt-2 dark:border-zinc-800",
            )}
          >
            <UnlinkedCampaignsField
              value={unlinkedCampaigns}
              onChange={onUnlinkedCampaignsChange}
            />
          </div>
        </div>
      </div>
    ),
    [platform, filter, showSubscriptions, onChange, unlinkedCampaigns, onUnlinkedCampaignsChange],
  );
  return (
    <Popover.Root modal={false} open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        ref={portalRef}
        data-reward-filter=""
        data-tour="reward-filter"
        onPointerEnter={warmNow}
        onFocus={warmNow}
        aria-label={t(narrowed ? "rewardFilterTitleCustomized" : "rewardFilterTitle")}
        {...(narrowed ? { "data-narrowed": "" } : {})}
        className="flex max-w-[11rem] shrink-0 items-center gap-1 rounded-xl border border-zinc-200 bg-white px-2.5 py-1 text-body font-semibold text-zinc-700 outline-none transition-colors hover:border-zinc-400 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] data-[narrowed]:border-[var(--accent-ring)] data-[narrowed]:bg-[var(--accent-soft)] data-[narrowed]:text-[var(--accent-text)] dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:border-zinc-600"
      >
        {narrowed ? (
          <span
            aria-hidden
            data-reward-filter-dot=""
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]"
          />
        ) : null}
        <span className="min-w-0 truncate">{t("rewardFilterTitle")}</span>
        <ChevronDown
          size={12}
          aria-hidden
          className="shrink-0 text-zinc-400 transition-transform in-data-[popup-open]:rotate-180 dark:text-zinc-500"
        />
      </Popover.Trigger>
      <Popover.Portal container={container} keepMounted={warm}>
        <Popover.Positioner
          align="end"
          sideOffset={4}
          collisionPadding={8}
          className={FLOATING_POSITIONER_CLASS}
        >
          <Popover.Popup
            ref={popupRef}
            aria-label={t("rewardFilterTitle")}
            className={cn(
              FLOATING_POPUP_CLASS,
              "nice-scroll max-h-[calc(var(--available-height)/var(--window-zoom,1))] w-[33rem] max-w-[calc(var(--available-width)/var(--window-zoom,1))] space-y-2 overflow-y-auto overscroll-contain p-3 shadow-lg",
            )}
          >
            {fields}
            {/* Always there, so the menu does not change height with the first
                change made in it. */}
            <div className="flex justify-end border-t border-zinc-200 pt-1.5 dark:border-zinc-800">
              <button
                type="button"
                data-reward-filter-reset=""
                disabled={!narrowed}
                // Reset clears everything the button names: the unlinked
                // mode too.
                onClick={() => {
                  onChange(defaultRewardFilter(platform));
                  if (unlinkedChanged) onUnlinkedCampaignsChange(DEFAULT_UNLINKED_CAMPAIGN_MODE);
                }}
                className="shrink-0 rounded-md px-1 py-1 text-start text-body font-semibold text-zinc-800 underline decoration-zinc-300 underline-offset-2 outline-none enabled:hover:bg-[var(--ink-soft)] enabled:hover:decoration-current disabled:cursor-not-allowed disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] dark:text-zinc-100 dark:decoration-zinc-600"
              >
                {t("rewardFilterReset")}
              </button>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
