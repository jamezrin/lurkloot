import type React from "react";
import { useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { Check, ChevronDown, Plus } from "lucide-react";
import type { Platform } from "@lurkloot/shared/models";
import type { AccountEntry, AccountStatusTone } from "./accountStatus";
import { PLATFORMS } from "./constants";
import { useT } from "./context";
import { FLOATING_POPUP_CLASS } from "./dropdown";
import { useCloseOnOutsideScroll } from "./outsideScroll";
import { FLOATING_POSITIONER_CLASS, usePortalContainer } from "./portal";
import { cn } from "./primitives";
import { Tip } from "./tooltip";

const TONE_DOT: Record<AccountStatusTone, string> = {
  ok: "bg-emerald-500",
  muted: "bg-zinc-500",
  warning: "bg-amber-500",
};

const TILE_CLASS = "grid h-8 w-8 shrink-0 place-items-center rounded-lg";

const MENU_ROW_CLASS =
  "flex cursor-default items-center rounded-md outline-none select-none data-[highlighted]:bg-zinc-100 dark:data-[highlighted]:bg-zinc-800";

// By number, so `twitch-10` comes after `twitch-2`.
const byId = new Intl.Collator("en", { numeric: true });

/** The app's accounts at the top of its sidebar: the one shown and what it is
 * doing, over a menu that lists them all. Picking one shows it and changes no
 * farming. It stands in for the rail entry of the host's Accounts page, which
 * its menu opens, and is the way there when there is no account yet. */
export function AccountSwitcher({
  entries,
  selected,
  collapsed,
  pageOpen,
  onSelect,
  onAdd,
  onManage,
}: {
  // Undefined until the host has read them.
  entries: readonly AccountEntry[] | undefined;
  // The id of the account shown. Nobody may be signed in to the platform shown,
  // and then it is none of the entries.
  selected?: string;
  // In a sidebar collapsed to icons, the avatar alone.
  collapsed: boolean;
  // The host's Accounts page is open.
  pageOpen: boolean;
  onSelect(id: string): void;
  onAdd(): void;
  onManage(): void;
}): React.ReactElement {
  const t = useT();
  const [portalRef, container] = usePortalContainer();
  const [open, setOpen] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  // Without accounts there is no menu, and the next account must not open one.
  if (open && !entries?.length) setOpen(false);
  useCloseOnOutsideScroll(open, () => setOpen(false), popupRef, container);

  const shown = entries?.find(({ id }) => id === selected);
  const othersNeedUser = Boolean(
    entries?.some(({ id, needsUser }) => needsUser && id !== selected),
  );
  const name = shown
    ? `${accountName(shown, t)}, ${platformStatus(shown, t)}`
    : t(entries ? "accountAddFirst" : "loading");
  const label = othersNeedUser ? `${name}. ${t("accountNeedsYou")}` : name;
  const buttonProps = {
    "data-account-switcher": shown?.id ?? "",
    "data-account-status": shown?.status.labelKey,
    "aria-label": label,
    "aria-current": pageOpen ? ("page" as const) : undefined,
    className: cn(
      "flex items-center rounded-lg text-start outline-none transition-colors focus-visible:ring-2 focus-visible:ring-white/40",
      collapsed
        ? "mx-auto p-0.5"
        : "w-full gap-2 border border-[var(--rail-edge)] bg-white/[0.03] p-1.5 hover:bg-white/[0.06] data-[popup-open]:bg-white/[0.06]",
      pageOpen
        && "relative before:absolute before:inset-y-2 before:-start-2 before:w-[3px] before:rounded-e-full before:bg-white",
    ),
  };
  const content = (
    <>
      <span className="relative shrink-0">
        {shown ? <AccountAvatar account={shown} /> : <EmptyTile add={Boolean(entries)} />}
        {othersNeedUser ? (
          <span
            aria-hidden
            data-account-mark
            className="absolute -end-1 -top-1 h-2.5 w-2.5 rounded-full bg-amber-500 ring-2 ring-[var(--rail-bg)]"
          />
        ) : null}
      </span>
      {collapsed ? null : (
        <span className="min-w-0 flex-1 leading-tight">
          {shown ? (
            <>
              <AccountName account={shown} className="text-white" />
              <StatusLine
                account={shown}
                text={platformStatus(shown, t)}
                className={shown.status.tone === "warning" ? "text-amber-400" : "text-zinc-400"}
              />
            </>
          ) : (
            <>
              <span
                data-account-name
                className="block truncate text-label font-semibold text-white"
              >
                {name}
              </span>
              {entries ? (
                <span className="mt-0.5 block truncate text-meta text-zinc-400">
                  {t("accountAddFirstHint")}
                </span>
              ) : null}
            </>
          )}
        </span>
      )}
    </>
  );

  if (!entries?.length) {
    const button = (
      <button type="button" {...buttonProps} disabled={!entries} onClick={onAdd}>
        {content}
      </button>
    );
    return collapsed ? <Tip label={label}>{button}</Tip> : button;
  }

  const trigger = (
    <Menu.Trigger ref={portalRef} {...buttonProps}>
      {content}
      {collapsed ? null : <ChevronDown size={12} aria-hidden className="shrink-0 text-zinc-500" />}
    </Menu.Trigger>
  );
  return (
    <Menu.Root modal={false} open={open} onOpenChange={setOpen}>
      {collapsed ? <Tip label={label}>{trigger}</Tip> : trigger}
      <Menu.Portal container={container}>
        <Menu.Positioner
          side={collapsed ? "inline-end" : "bottom"}
          align="start"
          // Collapsed, beside the sidebar rather than over its edge.
          sideOffset={collapsed ? 16 : 6}
          collisionPadding={8}
          className={FLOATING_POSITIONER_CLASS}
        >
          <Menu.Popup
            ref={popupRef}
            data-account-menu
            className={cn(
              FLOATING_POPUP_CLASS,
              "flex max-h-[calc(var(--available-height)/var(--window-zoom,1))] max-w-[min(20rem,calc(var(--available-width)/var(--window-zoom,1)))] flex-col shadow-lg",
              collapsed
                ? "min-w-[13rem]"
                : "min-w-[calc(var(--anchor-width)/var(--window-zoom,1))]",
            )}
          >
            {/* Only the accounts scroll: what is under them stays in reach. */}
            <Menu.RadioGroup
              value={selected ?? ""}
              onValueChange={(id: string) => onSelect(id)}
              data-account-list
              className="nice-scroll min-h-0 overflow-y-auto"
            >
              {(Object.keys(PLATFORMS) as Platform[]).map((platform) => (
                <PlatformGroup
                  key={platform}
                  platform={platform}
                  accounts={entries
                    .filter((account) => account.platform === platform)
                    .sort((a, b) => byId.compare(a.id, b.id))}
                />
              ))}
            </Menu.RadioGroup>
            <div className="-mx-1 my-1 h-px shrink-0 bg-zinc-200 dark:bg-zinc-800" />
            <Menu.Item
              data-account-add
              onClick={onAdd}
              className={cn(MENU_ROW_CLASS, "h-8 shrink-0 gap-1.5 px-2 text-label font-medium")}
            >
              <Plus size={14} aria-hidden className="shrink-0" />
              {t("accountAdd")}
            </Menu.Item>
            <Menu.Item
              data-account-manage
              onClick={onManage}
              className={cn(MENU_ROW_CLASS, "h-8 shrink-0 px-2 text-label font-medium")}
            >
              {t("windowAccountManage")}
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

function PlatformGroup({
  platform,
  accounts,
}: {
  platform: Platform;
  accounts: readonly AccountEntry[];
}): React.ReactElement | null {
  const t = useT();
  if (accounts.length === 0) return null;
  return (
    <Menu.Group data-account-group={platform}>
      <Menu.GroupLabel
        data-account-group-label
        className="px-2 pt-1.5 pb-1 text-meta font-medium text-zinc-500 dark:text-zinc-400"
      >
        {PLATFORMS[platform].label}
      </Menu.GroupLabel>
      {accounts.map((account) => (
        <Menu.RadioItem
          key={account.id}
          value={account.id}
          // Typing finds a row by this; its text starts with the avatar's letter.
          label={accountName(account, t)}
          closeOnClick
          data-account-option={account.id}
          className={cn(
            MENU_ROW_CLASS,
            "gap-2.5 p-1.5 data-[checked]:bg-zinc-100 dark:data-[checked]:bg-zinc-800",
          )}
        >
          <AccountAvatar account={account} />
          <span className="min-w-0 flex-1 leading-tight">
            <AccountName account={account} />
            <StatusLine
              account={account}
              text={t(account.status.labelKey, account.status.labelArgs)}
              className={
                account.status.tone === "warning"
                  ? "text-amber-700 dark:text-amber-400"
                  : "text-zinc-500 dark:text-zinc-400"
              }
            />
          </span>
          <Menu.RadioItemIndicator className="shrink-0 text-zinc-500 dark:text-zinc-400">
            <Check size={14} aria-hidden />
          </Menu.RadioItemIndicator>
        </Menu.RadioItem>
      ))}
    </Menu.Group>
  );
}

type Translate = ReturnType<typeof useT>;

/** The username, or the platform's account while it is not known. */
function accountName({ platform, login }: AccountEntry, t: Translate): string {
  return login ?? t("windowAccountTitle", PLATFORMS[platform].label);
}

// With the platform, because a person often has the same username on both.
function platformStatus({ platform, status }: AccountEntry, t: Translate): string {
  return `${PLATFORMS[platform].label} · ${t(status.labelKey, status.labelArgs)}`;
}

// The platform's own colour names whose account it is, as it does on the
// platform switch. A dark tile with a softened letter, so it reads the same on
// the sidebar, which is always dark, and in the menu, which follows the theme.
function AccountAvatar({ account }: { account: AccountEntry }): React.ReactElement {
  const { color, mark } = PLATFORMS[account.platform];
  return (
    <span
      aria-hidden
      data-account-avatar
      className={cn(TILE_CLASS, "text-label font-bold")}
      style={{
        backgroundColor: `color-mix(in srgb, ${color} 24%, #18181b)`,
        color: `color-mix(in srgb, ${color} 60%, white)`,
      }}
    >
      {[...(account.login ?? mark)][0]?.toUpperCase()}
    </span>
  );
}

function EmptyTile({ add }: { add: boolean }): React.ReactElement {
  return (
    <span aria-hidden className={cn(TILE_CLASS, "bg-white/[0.08] text-zinc-200")}>
      {add ? <Plus size={16} /> : null}
    </span>
  );
}

function AccountName({
  account,
  className,
}: {
  account: AccountEntry;
  className?: string;
}): React.ReactElement {
  const t = useT();
  return (
    <span
      data-account-name
      title={account.login}
      className={cn("block truncate text-label font-semibold", className)}
    >
      <bdi>{accountName(account, t)}</bdi>
    </span>
  );
}

function StatusLine({
  account,
  text,
  className,
}: {
  account: AccountEntry;
  text: string;
  className: string;
}): React.ReactElement {
  return (
    <span className={cn("mt-0.5 flex min-w-0 items-center gap-1 text-meta", className)}>
      <span
        aria-hidden
        className={cn("h-1.5 w-1.5 shrink-0 rounded-full", TONE_DOT[account.status.tone])}
      />
      <span title={text} className="truncate">
        {text}
      </span>
    </span>
  );
}
