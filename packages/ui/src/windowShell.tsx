import type React from "react";
import { SIDEBAR_STORAGE_KEY } from "@lurkloot/shared/preferences";
import { useCallback, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { Check, ChevronsUpDown, UserRound, UsersRound } from "lucide-react";
import type { Platform, PlatformAuthHealth, PlatformAuthStatus } from "@lurkloot/shared/models";
import { PLATFORMS } from "./constants";
import { usePopupRuntime, useT } from "./context";
import { FLOATING_POPUP_CLASS } from "./dropdown";
import { FLOATING_POSITIONER_CLASS, usePortalContainer } from "./portal";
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
  authOf,
  collapsed,
  selected,
  onPick,
  onManage,
}: {
  platform: Platform;
  // Its sign-in, with the username where the check has read one.
  authOf(platform: Platform): PlatformAuthHealth | undefined;
  // In a sidebar collapsed to icons, the avatar alone.
  collapsed: boolean;
  // The host's Accounts page is open.
  selected: boolean;
  onPick(platform: Platform): void;
  onManage(): void;
}): React.ReactElement {
  const t = useT();
  const [portalRef, container] = usePortalContainer();
  const { status, login } = authOf(platform) ?? {};
  const [labelKey, tone] = accountStatusDisplay(status);
  const title = t("windowAccountTitle", PLATFORMS[platform].label);
  const label = `${title}: ${login ? `${login}, ` : ""}${t(labelKey)}`;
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
            <AccountName platform={platform} login={login} className="text-white" />
            <AccountStatus
              platform={login ? platform : undefined}
              labelKey={labelKey}
              tone={tone}
              className="text-zinc-400"
            />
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
                const row = authOf(id);
                const [rowLabelKey, rowTone] = accountStatusDisplay(row?.status);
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
                      <AccountName platform={id} login={row?.login} />
                      <AccountStatus
                        platform={row?.login ? id : undefined}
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

/** The username, or the platform's name while there is none: signed out, or not
 * checked yet. */
function AccountName({
  platform,
  login,
  className,
}: {
  platform: Platform;
  login: string | undefined;
  className?: string;
}): React.ReactElement {
  const t = useT();
  return (
    <span
      data-account-name
      title={login}
      className={cn("block truncate text-label font-semibold", className)}
    >
      {login ?? t("windowAccountTitle", PLATFORMS[platform].label)}
    </span>
  );
}

function AccountStatus({
  platform,
  labelKey,
  tone,
  className,
}: {
  // Named here when the line above is a username: a person often has the same
  // one on both platforms.
  platform?: Platform;
  labelKey: string;
  tone: AccountStatusTone;
  className: string;
}): React.ReactElement {
  const t = useT();
  return (
    <span className={cn("mt-0.5 flex min-w-0 items-center gap-1.5 text-meta", className)}>
      <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-full", TONE_DOT[tone])} />
      <span className="truncate">
        {platform ? `${PLATFORMS[platform].label} · ` : null}
        {t(labelKey)}
      </span>
    </span>
  );
}

export function useSidebarCollapsed(expandByDefault: boolean): [boolean, () => void] {
  const { adapter } = usePopupRuntime();
  const [choice, setChoice] = useState<"collapsed" | "expanded" | null>(null);
  const collapsed = choice ? choice === "collapsed" : !expandByDefault;
  const toggle = useCallback(() => {
    const next = collapsed ? "expanded" : "collapsed";
    setChoice(next);
    void adapter.setStorage({ [SIDEBAR_STORAGE_KEY]: next }).catch(() => {});
  }, [collapsed, adapter]);
  return [collapsed, toggle];
}

/** A window frame's header, across the top of the content: what the platform
 * shown is farming, next to the app's logo, with that platform's farming switch
 * at its far end. It is the same in every host: what only one host has, such as
 * accounts, goes in the sidebar, as does picking the platform. */
export function WindowHeader({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <header
      data-ui="header"
      data-window-header
      className="flex min-h-[60px] shrink-0 items-center border-b border-[var(--surface-edge)] bg-[var(--surface)] px-4 py-1.5"
    >
      {children}
    </header>
  );
}
