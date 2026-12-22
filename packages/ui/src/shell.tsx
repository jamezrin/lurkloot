import React from "react";
import {
  ArrowUpRight,
  BookOpen,
  PanelLeftClose,
  PanelLeftOpen,
  Clock3,
  Gamepad2,
  Eye,
  Coins,
  Gift,
  Heart,
  ListChecks,
  Maximize2,
  Package,
  Settings as SettingsIcon,
  Sparkles,
  Trophy,
  X,
} from "lucide-react";
import type { Platform, TwitchExtensionsSettings, WatchSourceId } from "@lurkloot/shared/models";
import { isTwitchExtensionProviderRetired } from "@lurkloot/shared/watchSources";
import type { AutomationPresentation } from "./automationStatus";
import { PLATFORMS } from "./constants";
import { useT } from "./context";
import { type PopupHostCapabilities, useHostCapabilities } from "./hostCapabilities";
import { statusColor } from "./automation";
import { LurklootMark } from "./mark";
import { cn } from "./primitives";
import { Tabs } from "@base-ui/react/tabs";
import { Tip } from "./tooltip";

// The workspace's destinations. Platform is a separate axis: the rail's platform
// switch applies to every view, so "which platform" and "which view" can never
// be confused for one another the way the old settingsOpen/activityOpen booleans
// were confused with the drops list.
export type PopupView =
  | "queue"
  | "completed"
  | "games"
  | "watchlist"
  | "nopixel"
  | "fortnite"
  | "alienware"
  | "activity"
  | "settings";

interface NavItem {
  view: PopupView;
  labelKey: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  // Views that only exist on one platform. Extensions are Twitch-only, so the
  // rail hides the entry rather than showing a destination that would be empty.
  platform?: Platform;
}

const DROPS_ITEMS: NavItem[] = [
  { view: "queue", labelKey: "navQueue", icon: ListChecks },
  { view: "completed", labelKey: "navCompleted", icon: Trophy },
  { view: "games", labelKey: "navGames", icon: Gamepad2 },
];

const COMBINED_DROPS_ITEMS: NavItem[] = [
  { view: "queue", labelKey: "navGroupDrops", icon: ListChecks },
];

// Each Twitch extension provider is its own destination: they share nothing
// but the API they are farmed through, and a shared list could only afford a
// name and a badge each. They have a group of their own; the other watch
// sources follow in another. Each group lists its entries in the user's watch
// order.
const EXTENSION_ITEMS = (
  [
    { view: "nopixel", labelKey: "navNoPixel", icon: Gift, platform: "twitch" },
    { view: "fortnite", labelKey: "navFortnite", icon: Sparkles, platform: "twitch" },
    { view: "alienware", labelKey: "navAlienware", icon: Coins, platform: "twitch" },
  ] satisfies NavItem[]
).filter((item) => !isTwitchExtensionProviderRetired(item.view));
// Every provider view, retired ones included, for the capability fallback.
const ALL_EXTENSION_VIEWS: ReadonlySet<PopupView> = new Set(["nopixel", "fortnite", "alienware"]);
const OTHER_ITEMS: NavItem[] = [{ view: "watchlist", labelKey: "navWatchlist", icon: Eye }];
const SOURCE_ITEMS: NavItem[] = [...EXTENSION_ITEMS, ...OTHER_ITEMS];

// The view that shows each watch source. Drops is the whole Drops group, so its
// live mark goes on the Queue.
const WATCH_SOURCE_VIEWS: Record<WatchSourceId, PopupView> = {
  drops: "queue",
  nopixel: "nopixel",
  fortnite: "fortnite",
  alienware: "alienware",
  watchlist: "watchlist",
};

// How the rail shows its labels. The popup's rail follows its frame's width
// ("auto": a container query collapses it to icons below ~560px); a window
// frame's sidebar is expanded or collapsed by the user. Each class is a full
// literal so Tailwind's scanner sees it.
type RailMode = "auto" | "expanded" | "collapsed";
const RailModeContext = React.createContext<RailMode>("auto");
const RAIL_INLINE: Record<RailMode, string> = {
  auto: "@[560px]:inline hidden",
  expanded: "inline",
  collapsed: "hidden",
};
const RAIL_BLOCK: Record<RailMode, string> = {
  auto: "@[560px]:block hidden",
  expanded: "block",
  collapsed: "hidden",
};
const RAIL_FLEX: Record<RailMode, string> = {
  auto: "@[560px]:flex hidden",
  expanded: "flex",
  collapsed: "hidden",
};

const PLATFORM_COLUMNS: Record<RailMode, string> = {
  auto: "@[560px]:grid-cols-2 grid-cols-1",
  expanded: "grid-cols-2",
  collapsed: "grid-cols-1",
};

/** A window frame's sidebar state: collapsed to icons or showing labels, and
 * the toggle between them. Without it the rail is the popup's. */
export interface RailSidebar {
  drawer?: boolean;
  collapsed: boolean;
  onToggleCollapsed(): void;
  footer?: React.ReactNode;
}

const FOOTER_ITEMS: NavItem[] = [
  { view: "activity", labelKey: "navActivity", icon: Clock3 },
  { view: "settings", labelKey: "navSettings", icon: SettingsIcon },
];

function phoneItems(drops: NavItem[]): NavItem[] {
  return [...drops, ...OTHER_ITEMS, ...FOOTER_ITEMS].filter(
    ({ view }) =>
      view === "queue" || view === "games" || view === "watchlist" || view === "settings",
  );
}

const PHONE_ITEMS = phoneItems(DROPS_ITEMS);
// A short window can still be wide enough for the combined Drops page.
const COMBINED_PHONE_ITEMS = phoneItems(COMBINED_DROPS_ITEMS);

export function PhoneNavigation({
  combineDropViews,
  current,
  onViewChange,
  open,
}: {
  combineDropViews: boolean;
  current?: PopupView;
  onViewChange(view: PopupView): void;
  open: boolean;
}) {
  const t = useT();
  const items = combineDropViews ? COMBINED_PHONE_ITEMS : PHONE_ITEMS;
  return (
    <nav inert={open} data-phone-nav data-tour="rail" aria-label={t("navWorkspace")}>
      {items.map(({ view, labelKey, icon: Icon }) => (
        <button
          key={view}
          type="button"
          data-view={view}
          aria-current={current === view ? "page" : undefined}
          onClick={() => onViewChange(view)}
        >
          <Icon size={21} />
          <span>{t(labelKey)}</span>
        </button>
      ))}
    </nav>
  );
}

/** A destination a host adds to the rail, after Activity and Settings: the
 * CLI app's Accounts, for one. The host renders it inside the frame, so it can
 * read the frame's translator and capabilities. */
export interface PopupHostView {
  id: string;
  labelKey: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  render(frame: PopupHostViewFrame): React.ReactNode;
}

/** What a host's view may ask of the frame around it. */
export interface PopupHostViewFrame {
  // Leaves the host's view for one of these, of the account on screen.
  openView(view: "queue" | "settings"): void;
  // The host changed accounts by itself, the one on screen perhaps among them.
  // The frame keeps the settings it holds through a poll, so without this its
  // farming switch would stay where it was.
  accountsChanged(): void;
}

/** The view a host can show: one of a capability it lacks falls back to the
 * Queue, so no stored or requested view lands on a hidden destination. */
export function viewForHost(
  view: PopupView,
  capabilities: Readonly<PopupHostCapabilities>,
): PopupView {
  if (isTwitchExtensionProviderRetired(view)) return "queue";
  return !capabilities.twitchExtensions && ALL_EXTENSION_VIEWS.has(view) ? "queue" : view;
}

export function viewForPlatform(view: PopupView, platform: Platform): PopupView {
  const item = [...DROPS_ITEMS, ...SOURCE_ITEMS, ...FOOTER_ITEMS].find(
    (entry) => entry.view === view,
  );
  return item?.platform && item.platform !== platform ? "queue" : view;
}

/** The workspace rail: brand, platform switch, then one nav entry per view.
 *
 * At the popup's full width the entries carry their labels; the container query
 * below ~560px (the site's demo frame on a phone) collapses the rail to icons,
 * so the same tree serves both without a second layout.
 *
 * As a window frame's sidebar (`sidebar`), the user collapses the rail to icons
 * or expands it to labels with the toggle at its foot. */
export function WorkspaceRail({
  view,
  platform,
  counts,
  sourceOrder,
  liveSource,
  twitchExtensions,
  presentation,
  version,
  onViewChange,
  onPlatformChange,
  onOpenInventory,
  onOpenGuide,
  onOpenKofi,
  onOpenChangelog,
  onOpenInTab,
  hostViews = [],
  hostView,
  onHostViewChange,
  combineDropViews = false,
  sidebar,
  account,
  platformSwitch = false,
}: {
  view: PopupView;
  platform: Platform;
  // The platform's watch-source priority, which orders the non-drops sources,
  // and the source being watched right now, which the rail marks.
  sourceOrder: readonly WatchSourceId[];
  liveSource?: WatchSourceId;
  // Which Twitch extension providers are switched on. Only those are listed,
  // plus the one whose page is open, so switching it off there does not pull
  // the page out from under the user. Without it, every provider is listed.
  twitchExtensions?: Readonly<TwitchExtensionsSettings>;
  counts: Partial<Record<PopupView, number>>;
  presentation: Record<Platform, AutomationPresentation>;
  version: string;
  onViewChange(view: PopupView): void;
  onPlatformChange(platform: Platform): void;
  onOpenInventory(): void;
  onOpenGuide(): void;
  onOpenKofi(): void;
  // The release notes for this version, where the host can link to them.
  onOpenChangelog?(): void;
  // Moves the whole popup to a browser tab, where the host has one to move to.
  onOpenInTab?(): void;
  // The host's own destinations, and the one open, if any. While one is open
  // no built-in entry reads as current.
  hostViews?: readonly PopupHostView[];
  hostView?: string;
  onHostViewChange?(id: string): void;
  // Completed and Games are part of the Queue view (a window frame's combined
  // drops page), so the rail lists Queue alone in its drops group.
  combineDropViews?: boolean;
  // Set in a window frame: the rail is its collapsible sidebar.
  sidebar?: RailSidebar;
  // The sidebar's account switcher, under the brand row. It picks the platform
  // too, so it replaces the platform switch.
  account?: React.ReactNode;
  // Keeps the platform switch beside the account switcher: the user's
  // "Show the platform switch" preference (PLATFORM_SWITCH_KEY).
  platformSwitch?: boolean;
}): React.ReactElement {
  const t = useT();
  const hostCapabilities = useHostCapabilities();
  const mode: RailMode = sidebar ? (sidebar.collapsed ? "collapsed" : "expanded") : "auto";
  const currentView = hostView ? undefined : view;
  const liveView = liveSource ? WATCH_SOURCE_VIEWS[liveSource] : undefined;
  const inWatchOrder = (items: NavItem[]): NavItem[] =>
    sourceOrder
      .map((source) => items.find((item) => item.view === WATCH_SOURCE_VIEWS[source]))
      .filter((item): item is NavItem => Boolean(item));
  const otherItems = inWatchOrder(OTHER_ITEMS);
  // NavGroup leaves the group out, heading included, once none is left.
  const extensionItems = EXTENSION_ITEMS.filter(
    (item) =>
      !twitchExtensions || twitchExtensions[item.view]?.enabled || item.view === currentView,
  );
  const othersGroup = (
    <NavGroup
      labelKey="navGroupOthers"
      showHeading={!sidebar}
      items={otherItems}
      view={currentView}
      platform={platform}
      counts={counts}
      liveView={liveView}
      onViewChange={onViewChange}
    />
  );
  const railLinks = (
    <div className="flex flex-col gap-0.5">
      {/* The platform's own inventory page: a way out of the popup rather than
        a destination in it, so it sits with the other bottom entries and
        carries an external-link mark instead of ever reading as current. */}
      <RailLink
        id="inventory"
        label={t("openInventory")}
        icon={Package}
        onClick={onOpenInventory}
      />
      <RailLink id="guide" label={t("openGuide")} icon={BookOpen} onClick={onOpenGuide} />
      <RailLink id="kofi" label={t("supportViaKofi")} icon={KofiHeart} onClick={onOpenKofi} />
    </div>
  );
  // The app's own pages and its version. The popup keeps them below the entries
  // that scroll, so Settings stays in reach however large the popup size.
  const railFoot = (
    <>
      <NavGroup
        items={FOOTER_ITEMS}
        view={currentView}
        platform={platform}
        counts={counts}
        onViewChange={onViewChange}
      />
      {hostViews.length > 0 ? (
        <div data-rail-group="host" className="flex flex-col gap-0.5">
          {hostViews.map((entry) => (
            <NavButton
              key={entry.id}
              label={t(entry.labelKey)}
              icon={entry.icon}
              selected={hostView === entry.id}
              attributes={{ "data-host-view": entry.id }}
              onClick={() => onHostViewChange?.(entry.id)}
            />
          ))}
        </div>
      ) : null}
      {/* In the sidebar the external links close the list,
          under the app's own pages and apart from them. */}
      {sidebar ? (
        <div className="-mx-2 border-t border-[var(--rail-edge)] px-2 pt-3">{railLinks}</div>
      ) : null}
      {onOpenChangelog ? (
        <button
          type="button"
          data-rail-link="changelog"
          onClick={onOpenChangelog}
          className={cn(
            "rail-selected items-center gap-1.5 rounded-lg px-2 py-1.5 text-start text-body font-semibold text-zinc-100 outline-none hover:text-white focus-visible:ring-2 focus-visible:ring-white/40",
            RAIL_FLEX[mode],
          )}
        >
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-white" />
          {t("railWhatsNew")}
          <span className="ms-auto font-mono text-meta font-medium text-zinc-400">v{version}</span>
        </button>
      ) : (
        <div
          className={cn("px-2 font-mono text-meta leading-tight text-zinc-500", RAIL_BLOCK[mode])}
        >
          v{version}
        </div>
      )}
    </>
  );
  return (
    <RailModeContext.Provider value={mode}>
      <nav
        id={sidebar ? "window-sidebar" : undefined}
        aria-label={t("navWorkspace")}
        data-tour="rail"
        {...(sidebar ? { "data-sidebar": mode } : {})}
        className={cn(
          "rail flex shrink-0 flex-col border-e border-[var(--rail-edge)] px-2 text-zinc-400",
          mode === "auto" ? "@[560px]:w-[176px] w-[60px] gap-2 py-3" : "gap-3",
          // The sidebar's brand row is as tall as the window's header beside it.
          mode === "expanded" && "w-[220px]",
          mode === "collapsed" && "w-[60px]",
        )}
      >
        <div
          data-sidebar-entries={sidebar ? "" : undefined}
          data-rail-entries={sidebar ? undefined : ""}
          className={cn(
            "-mx-2 flex min-h-0 flex-1 flex-col overflow-y-auto px-2",
            // Beside a scrollbar, the popup's icons would leave the pinned ones' line.
            sidebar ? "nice-scroll gap-3" : "no-scrollbar gap-2",
          )}
        >
          <div
            className={cn(
              "flex items-center gap-2",
              // cn() does not merge classes, so each padding is set in one branch.
              sidebar
                ? "-mx-2 h-[60px] shrink-0 border-b border-[var(--rail-edge)]"
                : "px-1 pt-0.5",
              sidebar && (mode === "collapsed" ? "justify-center px-0" : "px-3"),
              // Collapsed to icons, the rail has no room beside the mark.
              onOpenInTab && "@max-[560px]:flex-col",
            )}
          >
            <LurklootMark size={26} className="shrink-0" />
            <span
              className={cn(
                "font-display shrink-0 whitespace-nowrap text-[15px] font-bold tracking-[-0.02em] text-white",
                RAIL_INLINE[mode],
              )}
            >
              Lurkloot
            </span>
            {sidebar?.drawer ? (
              <button
                type="button"
                data-phone-close
                aria-label={t("appDismiss")}
                onClick={sidebar.onToggleCollapsed}
                className="ms-auto flex size-12 items-center justify-center rounded-full text-white"
              >
                <X size={22} />
              </button>
            ) : null}
            {/* It acts on the whole popup, so it sits with the app's name rather
            than in a view's title row or among the destinations. */}
            {onOpenInTab ? (
              <Tip label={t("openInTab")}>
                <button
                  type="button"
                  data-rail-open-in-tab
                  aria-label={t("openInTab")}
                  onClick={onOpenInTab}
                  className="@[560px]:ms-auto flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-zinc-400 outline-none transition-colors hover:bg-white/[0.05] hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-white/40"
                >
                  <Maximize2 size={14} />
                </button>
              </Tip>
            ) : null}
          </div>

          {account}
          {/* Above the entries, because it decides what they hold: their counts,
          and which of them exist at all. With an account switcher the sidebar has
          none unless the user asks for it: picking an account picks its
          platform, and two switches for the same thing read as two different
          choices. */}
          {account && !platformSwitch ? null : (
            <PlatformRail
              active={platform}
              presentation={presentation}
              onChange={onPlatformChange}
            />
          )}

          <NavGroup
            // In a wide sidebar Drops and Watchlist are peer destinations.
            // Keep them in one group so they use the normal row spacing.
            labelKey={combineDropViews ? undefined : "navGroupDrops"}
            items={combineDropViews ? [...COMBINED_DROPS_ITEMS, ...otherItems] : DROPS_ITEMS}
            view={currentView}
            platform={platform}
            counts={counts}
            liveView={liveView}
            onViewChange={onViewChange}
          />
          {sidebar && !combineDropViews ? othersGroup : null}
          <NavGroup
            labelKey="navExtensions"
            tourId="rail-extensions"
            items={hostCapabilities.twitchExtensions ? inWatchOrder(extensionItems) : []}
            view={currentView}
            platform={platform}
            counts={counts}
            liveView={liveView}
            onViewChange={onViewChange}
          />
          {sidebar ? null : othersGroup}

          <div className="flex-1" />

          {sidebar ? null : railLinks}
          {sidebar ? railFoot : null}
        </div>
        {sidebar ? null : railFoot}
        {sidebar && (!sidebar.drawer || sidebar.footer) ? (
          // Pinned below the scrolling entries unless the host scrolls the whole drawer.
          // The divider sits on this row: on a button itself, the button's
          // rounded corners bent its ends.
          <div
            data-sidebar-foot
            className="-mx-2 shrink-0 border-t border-[var(--rail-edge)] px-2 py-2"
          >
            {sidebar.footer}
            {sidebar.drawer ? null : <SidebarToggle sidebar={sidebar} />}
          </div>
        ) : null}
      </nav>
    </RailModeContext.Provider>
  );
}

function SidebarToggle({ sidebar }: { sidebar: RailSidebar }): React.ReactElement {
  const t = useT();
  const label = t(sidebar.collapsed ? "navSidebarExpand" : "navSidebarCollapse");
  const Icon = sidebar.collapsed ? PanelLeftOpen : PanelLeftClose;
  const button = (
    <button
      type="button"
      data-sidebar-toggle
      aria-label={label}
      aria-expanded={!sidebar.collapsed}
      aria-controls="window-sidebar"
      onClick={sidebar.onToggleCollapsed}
      className={cn(
        "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-start text-label font-medium text-zinc-400 outline-none transition-colors hover:bg-white/[0.04] hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-white/40",
        sidebar.collapsed && "justify-center",
      )}
    >
      <Icon size={15} className="shrink-0 rtl:-scale-x-100" />
      {sidebar.collapsed ? null : <span className="truncate">{label}</span>}
    </button>
  );
  return sidebar.collapsed ? <Tip label={label}>{button}</Tip> : button;
}

function KofiHeart({ size, className }: { size?: number; className?: string }): React.ReactElement {
  return <Heart aria-hidden size={size} className={cn(className, "fill-current text-rose-400")} />;
}

function RailLink({
  id,
  label,
  icon: Icon,
  onClick,
}: {
  id: string;
  label: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  onClick(): void;
}): React.ReactElement {
  const mode = React.useContext(RailModeContext);
  const button = (
    <button
      type="button"
      aria-label={label}
      data-rail-link={id}
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-2 rounded-lg border border-transparent px-2 py-1.5 text-start text-label font-medium text-zinc-400 outline-none transition-colors hover:bg-white/[0.05] hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-white/40",
        mode === "collapsed" && "justify-center",
      )}
    >
      <Icon size={14} className="shrink-0" />
      <span
        className={cn(
          id === "kofi" ? "min-w-0 text-balance leading-tight" : "truncate",
          RAIL_INLINE[mode],
        )}
      >
        {label}
      </span>
      <ArrowUpRight size={12} className={cn("ms-auto shrink-0 text-zinc-600", RAIL_BLOCK[mode])} />
    </button>
  );
  return mode === "collapsed" ? <Tip label={label}>{button}</Tip> : button;
}

function NavGroup({
  labelKey,
  showHeading = true,
  tourId,
  items,
  view,
  platform,
  counts,
  liveView,
  onViewChange,
}: {
  labelKey?: string;
  // Whether the group draws its label as a heading; it keeps it as a hook
  // either way.
  showHeading?: boolean;
  // The onboarding tour's anchor for the group.
  tourId?: string;
  liveView?: PopupView;
  items: NavItem[];
  view: PopupView | undefined;
  platform: Platform;
  counts: Partial<Record<PopupView, number>>;
  onViewChange(view: PopupView): void;
}): React.ReactElement | null {
  const t = useT();
  const mode = React.useContext(RailModeContext);
  const visible = items.filter((item) => !item.platform || item.platform === platform);
  // A group with nothing on this platform (Extensions on Kick) is left out
  // whole, heading included.
  if (visible.length === 0) return null;
  return (
    <div data-rail-group={labelKey} data-tour={tourId} className="flex flex-col gap-0.5">
      {labelKey && showHeading ? (
        <div
          className={cn(
            "px-2 pb-1 text-meta font-medium tracking-[0.01em] text-zinc-500",
            RAIL_BLOCK[mode],
          )}
        >
          {t(labelKey)}
        </div>
      ) : null}
      {visible.map((item) => (
        <NavButton
          key={item.view}
          label={t(item.labelKey)}
          icon={item.icon}
          selected={view === item.view}
          live={liveView === item.view}
          count={counts[item.view]}
          attributes={{ "data-view": item.view }}
          onClick={() => onViewChange(item.view)}
        />
      ))}
    </div>
  );
}

function NavButton({
  label,
  icon: Icon,
  selected,
  live = false,
  count,
  attributes,
  onClick,
}: {
  label: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  selected: boolean;
  live?: boolean;
  count?: number;
  attributes: Record<`data-${string}`, string>;
  onClick(): void;
}): React.ReactElement {
  const t = useT();
  const mode = React.useContext(RailModeContext);
  const collapsed = mode === "collapsed";
  const expanded = mode === "expanded";
  const liveDot = (placement: string) => (
    <Tip label={t("navWatchingNow")}>
      <span
        data-rail-live
        role="img"
        aria-label={t("navWatchingNow")}
        className={cn("h-1.5 w-1.5 rounded-full bg-white ring-2 ring-[var(--rail-bg)]", placement)}
      />
    </Tip>
  );
  const button = (
    <button
      type="button"
      aria-label={label}
      data-ui="nav-item"
      aria-current={selected ? "page" : undefined}
      {...attributes}
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-2 rounded-lg border px-2 py-1.5 text-start text-label outline-none transition-colors focus-visible:ring-2 focus-visible:ring-white/40",
        // Selected reads apart from hovered: a lit bar at the start edge and
        // bolder text on the selected fill, where hover only tints.
        selected
          ? "rail-selected relative border-transparent font-semibold text-white before:absolute before:inset-y-1.5 before:-start-2 before:w-[3px] before:rounded-e-full before:bg-white"
          : "border-transparent font-medium text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-100",
        collapsed && "justify-center",
      )}
    >
      <span className="relative shrink-0">
        <Icon size={14} />
        {live && !expanded ? liveDot("absolute -end-1 -top-1") : null}
        {/* Collapsed to an icon, the count rides on it as a badge. */}
        {collapsed && count ? (
          <span
            aria-hidden
            data-rail-count-badge
            className="tabular absolute -bottom-1.5 -end-2.5 min-w-[15px] rounded-full bg-zinc-700 px-1 text-center font-mono text-micro leading-[13px] font-semibold text-zinc-100 ring-2 ring-[var(--rail-bg)]"
          >
            {count}
          </span>
        ) : null}
      </span>
      <span className={cn("truncate", RAIL_INLINE[mode])}>{label}</span>
      {/* With room for labels, the dot follows the label instead of sitting
        on the icon's corner, where it covered part of the glyph. */}
      {live && expanded ? liveDot("shrink-0") : null}
      {count === undefined ? null : (
        <span
          className={cn(
            "ms-auto font-mono text-meta tabular",
            RAIL_INLINE[mode],
            selected ? "text-zinc-300" : "text-zinc-600",
          )}
        >
          {count}
        </span>
      )}
    </button>
  );
  return collapsed ? <Tip label={label}>{button}</Tip> : button;
}

/** The platform switch: Twitch and Kick side by side, each with its status dot.
 *
 * Turning a platform on or off is the strip's switch, beside what that
 * platform is doing; here a platform is only picked. The dot still says how
 * the other platform is getting on without switching to it. */
function PlatformRail({
  active,
  presentation,
  onChange,
}: {
  active: Platform;
  presentation: Record<Platform, AutomationPresentation>;
  onChange(platform: Platform): void;
}): React.ReactElement {
  const t = useT();
  const mode = React.useContext(RailModeContext);
  const platformIds = Object.keys(PLATFORMS) as Platform[];
  return (
    // Base UI Tabs: arrow keys move between the platforms and select as they
    // go, Home/End jump to the ends, and only the selected tab is a tab stop.
    <Tabs.Root value={active} onValueChange={(value) => onChange(value as Platform)}>
      <Tabs.List
        data-tour="platform-switch"
        activateOnFocus
        aria-label={t("navPlatform")}
        className={cn(
          "grid gap-0.5 rounded-lg border border-[var(--rail-edge)] p-0.5",
          PLATFORM_COLUMNS[mode],
        )}
      >
        {platformIds.map((id) => {
          const details = PLATFORMS[id];
          const status = presentation[id];
          const indicatorColor = statusColor(status, details.color);
          const tab = (
            <Tabs.Tab
              key={id}
              value={id}
              aria-label={details.label}
              data-platform-status={id}
              data-state={status.state}
              className="flex min-w-0 items-center justify-center gap-1.5 rounded-[7px] px-1.5 py-1 text-label font-semibold text-zinc-500 outline-none transition-colors hover:text-zinc-200 focus-visible:ring-2 focus-visible:ring-white/40 data-[active]:bg-[var(--rail-selected)] data-[active]:text-white"
            >
              <span
                aria-hidden
                className="h-[7px] w-[7px] shrink-0 rounded-full"
                style={{
                  backgroundColor: indicatorColor ?? details.color,
                  opacity: indicatorColor ? 1 : 0.35,
                }}
              />
              <span className={cn("truncate", RAIL_INLINE[mode])}>{details.label}</span>
            </Tabs.Tab>
          );
          // Collapsed, only the dots are left to tell the platforms apart.
          return mode === "collapsed" ? (
            <Tip key={id} label={details.label}>
              {tab}
            </Tip>
          ) : (
            tab
          );
        })}
      </Tabs.List>
    </Tabs.Root>
  );
}
