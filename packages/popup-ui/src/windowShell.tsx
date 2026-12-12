import type React from "react";
import { useCallback, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { Tabs } from "@base-ui/react/tabs";
import { Check, ChevronsUpDown, UserRound, UsersRound } from "lucide-react";
import type { Platform, PlatformAuthStatus } from "@lurkloot/shared/models";
import { statusColor } from "./automation";
import type { AutomationPresentation } from "./automationStatus";
import { PLATFORMS } from "./constants";
import { useT } from "./context";
import { FLOATING_POPUP_CLASS } from "./dropdown";
import { FLOATING_POSITIONER_CLASS, usePortalContainer } from "./portal";
import { SEGMENT_OPTION_CLASS, SEGMENT_TRACK_CLASS } from "./controls";
import { cn } from "./primitives";
import { Tip } from "./tooltip";

export type AccountStatusTone = "ok" | "muted" | "warning";

/** How an account's sign-in reads: its label key and tone. One mapping for
 * the sidebar's account block and the host's Accounts page, so the two never
 * disagree. Unknown (not read yet) reads as checking. */
export function accountStatusDisplay(
  status: PlatformAuthStatus | undefined,
): readonly [labelKey: string, tone: AccountStatusTone] {
  switch (status) {
    case "healthy":
      return ["appAccountSignedIn", "ok"];
    case undefined:
    case "checking":
      return ["appAccountChecking", "muted"];
    case "missing_credentials":
      return ["appAccountSignedOut", "muted"];
    case "invalid_credentials":
      return ["appAccountRejected", "warning"];
    default:
      return ["appAccountUnavailable", "warning"];
  }
}

const TONE_DOT: Record<AccountStatusTone, string> = {
  ok: "bg-emerald-500",
  muted: "bg-zinc-500",
  warning: "bg-amber-500",
};

// The platform's own colour names whose account it is, as it does on the
// platform switch. A dark tile with a softened glyph, so it reads the same on
// the sidebar, which is always dark, and in the menu, which follows the theme.
function AccountAvatar({ platform }: { platform: Platform }): React.ReactElement {
  const { color } = PLATFORMS[platform];
  return (
    <span
      aria-hidden
      className="grid h-8 w-8 shrink-0 place-items-center rounded-lg"
      style={{
        backgroundColor: `color-mix(in srgb, ${color} 24%, #18181b)`,
        color: `color-mix(in srgb, ${color} 60%, white)`,
      }}
    >
      <UserRound size={16} />
    </span>
  );
}

/** The sidebar's account block, at its foot: whose account the page is
 * farming with and whether it is signed in. It stands in for the rail entry
 * of the host's Accounts page, which its menu opens.
 *
 * The menu lists every platform's account with its own sign-in, so the one
 * not shown is a glance away; picking one shows that platform. One account
 * per platform today; a second would be one more row here. */
export function AccountSwitcher({
  platform,
  statusOf,
  collapsed,
  selected,
  onPick,
  onManage,
}: {
  platform: Platform;
  statusOf(platform: Platform): PlatformAuthStatus | undefined;
  // In a sidebar collapsed to icons, the avatar alone.
  collapsed: boolean;
  // The host's Accounts page is open.
  selected: boolean;
  onPick(platform: Platform): void;
  onManage(): void;
}): React.ReactElement {
  const t = useT();
  const [portalRef, container] = usePortalContainer();
  const title = t("windowAccountTitle", PLATFORMS[platform].label);
  const status = statusOf(platform);
  const [labelKey, tone] = accountStatusDisplay(status);
  const label = `${title}: ${t(labelKey)}`;
  const trigger = (
    <Menu.Trigger
      ref={portalRef}
      data-account-switcher={platform}
      data-account-status={status ?? "loading"}
      aria-label={label}
      aria-current={selected ? "page" : undefined}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-lg p-1.5 text-start outline-none transition-colors focus-visible:ring-2 focus-visible:ring-white/40",
        collapsed && "justify-center",
        selected
          ? "rail-selected relative before:absolute before:inset-y-2 before:-start-2 before:w-[3px] before:rounded-e-full before:bg-white"
          : "hover:bg-white/[0.05] data-[popup-open]:bg-white/[0.05]",
      )}
    >
      <span className="relative shrink-0">
        <AccountAvatar platform={platform} />
        {collapsed ? (
          <span
            aria-hidden
            className={cn(
              "absolute -bottom-0.5 -end-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[var(--rail-bg)]",
              TONE_DOT[tone],
            )}
          />
        ) : null}
      </span>
      {collapsed ? null : (
        <>
          <span className="min-w-0 flex-1 leading-tight">
            <span className="block truncate text-label font-semibold text-white">{title}</span>
            <AccountStatus labelKey={labelKey} tone={tone} className="text-zinc-400" />
          </span>
          <ChevronsUpDown size={14} aria-hidden className="shrink-0 text-zinc-500" />
        </>
      )}
    </Menu.Trigger>
  );
  return (
    <Menu.Root modal={false}>
      {collapsed ? <Tip label={label}>{trigger}</Tip> : trigger}
      <Menu.Portal container={container}>
        <Menu.Positioner
          side={collapsed ? "inline-end" : "top"}
          align={collapsed ? "end" : "start"}
          sideOffset={6}
          collisionPadding={8}
          className={FLOATING_POSITIONER_CLASS}
        >
          <Menu.Popup
            data-account-menu
            className={cn(
              FLOATING_POPUP_CLASS,
              "min-w-[max(calc(var(--anchor-width)/var(--window-zoom,1)),14rem)]",
            )}
          >
            <Menu.RadioGroup
              value={platform}
              onValueChange={(value) => onPick(value as Platform)}
              className="flex flex-col gap-0.5"
            >
              {(Object.keys(PLATFORMS) as Platform[]).map((id) => {
                const [rowLabelKey, rowTone] = accountStatusDisplay(statusOf(id));
                return (
                  <Menu.RadioItem
                    key={id}
                    value={id}
                    closeOnClick
                    data-account-option={id}
                    className={cn(MENU_ROW_CLASS, "gap-2.5 p-1.5")}
                  >
                    <AccountAvatar platform={id} />
                    <span className="min-w-0 flex-1 leading-tight">
                      <span className="block truncate text-label font-semibold">
                        {t("windowAccountTitle", PLATFORMS[id].label)}
                      </span>
                      <AccountStatus
                        labelKey={rowLabelKey}
                        tone={rowTone}
                        className="text-zinc-500 dark:text-zinc-400"
                      />
                    </span>
                    <Menu.RadioItemIndicator className="shrink-0">
                      <Check size={14} aria-hidden />
                    </Menu.RadioItemIndicator>
                  </Menu.RadioItem>
                );
              })}
            </Menu.RadioGroup>
            <div className="-mx-1 my-1 h-px bg-zinc-200 dark:bg-zinc-800" />
            <Menu.Item
              data-account-manage
              onClick={onManage}
              className={cn(MENU_ROW_CLASS, "h-8 gap-2 px-2 text-label font-medium")}
            >
              <UsersRound size={14} aria-hidden className="shrink-0 text-zinc-400" />
              {t("windowAccountManage")}
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

const MENU_ROW_CLASS =
  "flex cursor-default items-center rounded-md outline-none select-none data-[highlighted]:bg-zinc-100 dark:data-[highlighted]:bg-zinc-800";

function AccountStatus({
  labelKey,
  tone,
  className,
}: {
  labelKey: string;
  tone: AccountStatusTone;
  className: string;
}): React.ReactElement {
  const t = useT();
  return (
    <span className={cn("mt-0.5 flex min-w-0 items-center gap-1.5 text-meta", className)}>
      <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-full", TONE_DOT[tone])} />
      <span className="truncate">{t(labelKey)}</span>
    </span>
  );
}

// Where a window frame remembers whether its sidebar is collapsed.
export const SIDEBAR_STORAGE_KEY = "lurkloot.window.sidebar";

/** Whether the window's sidebar is collapsed to icons, and the toggle. The
 * user's choice is kept in the host's storage; until they make one the
 * sidebar follows the window: expanded in a wide one, collapsed otherwise. */
export function useSidebarCollapsed(
  store: Pick<Storage, "getItem" | "setItem"> | undefined,
  wideViewport: boolean,
): [boolean, () => void] {
  const [choice, setChoice] = useState<"collapsed" | "expanded" | null>(() => {
    try {
      const stored = store?.getItem(SIDEBAR_STORAGE_KEY);
      return stored === "collapsed" || stored === "expanded" ? stored : null;
    } catch {
      return null;
    }
  });
  const collapsed = choice ? choice === "collapsed" : !wideViewport;
  const toggle = useCallback(() => {
    const next = collapsed ? "expanded" : "collapsed";
    setChoice(next);
    try {
      store?.setItem(SIDEBAR_STORAGE_KEY, next);
    } catch {
      // Storage refused (private mode, quota): the choice lasts this visit.
    }
  }, [collapsed, store]);
  return [collapsed, toggle];
}

/** A window frame's header, across the top of the content: what the platform
 * shown is farming, next to the app's logo, and at the far end the platform
 * switch and, beside it, that platform's farming switch. It is the same in
 * every host: what only one host has, such as accounts, goes in the sidebar. */
export function WindowHeader({
  platform,
  presentation,
  onPlatformChange,
  status,
  runSwitch,
}: {
  platform: Platform;
  presentation: Record<Platform, AutomationPresentation>;
  onPlatformChange(platform: Platform): void;
  // The status strip, laid out for the header.
  status: React.ReactNode;
  // Starts and stops the platform shown. Right beside the platform switch,
  // in the same track, so it needs no words to say which platform it runs.
  runSwitch: React.ReactNode;
}): React.ReactElement {
  return (
    // Narrow (below 36rem), the status takes a row of its own above the
    // controls, rather than squeezing its call to action.
    <header
      data-window-header
      className="@container/header flex min-h-[60px] shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-[var(--surface-edge)] bg-[var(--surface)] px-4 py-1.5"
    >
      <div className="flex min-w-0 flex-1 @max-xl/header:basis-full">{status}</div>
      <div data-window-controls className="ms-auto flex shrink-0 items-center gap-1.5">
        <PlatformSwitch active={platform} presentation={presentation} onChange={onPlatformChange} />
        {runSwitch}
      </div>
    </header>
  );
}

/** Twitch and Kick side by side, each with its status dot, so the platform
 * not shown still says how it is getting on. Picking one only shows it; the
 * RunSwitch beside it starts and stops it. */
function PlatformSwitch({
  active,
  presentation,
  onChange,
}: {
  active: Platform;
  presentation: Record<Platform, AutomationPresentation>;
  onChange(platform: Platform): void;
}): React.ReactElement {
  const t = useT();
  const platformIds = Object.keys(PLATFORMS) as Platform[];
  return (
    <Tabs.Root value={active} onValueChange={(value) => onChange(value as Platform)}>
      <Tabs.List
        data-tour="platform-switch"
        activateOnFocus
        aria-label={t("navPlatform")}
        className={cn("flex shrink-0 gap-0.5", SEGMENT_TRACK_CLASS)}
      >
        {platformIds.map((id) => {
          const details = PLATFORMS[id];
          const status = presentation[id];
          const indicatorColor = statusColor(status, details.color);
          return (
            <Tabs.Tab
              key={id}
              value={id}
              aria-label={details.label}
              data-platform-status={id}
              data-state={status.state}
              className={cn(
                "flex min-w-0 items-center gap-1.5 px-2.5 py-1 text-label",
                SEGMENT_OPTION_CLASS,
              )}
            >
              <span
                aria-hidden
                className="h-[7px] w-[7px] shrink-0 rounded-full"
                style={{
                  backgroundColor: indicatorColor ?? details.color,
                  opacity: indicatorColor ? 1 : 0.35,
                }}
              />
              {/* Holds the label's height when only the dot is left. */}
              <span aria-hidden className="-ms-1.5">
                {"\u200b"}
              </span>
              <span className="@max-lg/header:hidden">{details.label}</span>
            </Tabs.Tab>
          );
        })}
      </Tabs.List>
    </Tabs.Root>
  );
}
