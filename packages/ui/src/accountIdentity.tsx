import type React from "react";
import type { AccountEntry, AccountStatusTone } from "./accountStatus";
import { PLATFORMS } from "./constants";
import { useT } from "./context";
import { cn } from "./primitives";

// How an account is drawn wherever it is listed: the switcher and the host's
// Accounts page.

const TONE_DOT: Record<AccountStatusTone, string> = {
  ok: "bg-emerald-500",
  muted: "bg-zinc-500",
  warning: "bg-amber-500",
};

export const ACCOUNT_TILE_CLASS = "grid h-8 w-8 shrink-0 place-items-center rounded-lg";

type Translate = ReturnType<typeof useT>;

/** The username, or the platform's account while it is not known. */
export function accountName({ platform, login }: AccountEntry, t: Translate): string {
  return login ?? t("windowAccountTitle", PLATFORMS[platform].label);
}

// With the platform, because a person often has the same username on both.
export function platformStatus({ platform, status }: AccountEntry, t: Translate): string {
  return `${PLATFORMS[platform].label} · ${t(status.labelKey, status.labelArgs)}`;
}

// The platform's own colour names whose account it is, as it does on the
// platform switch. A dark tile with a softened letter, so it reads the same on
// the sidebar, which is always dark, and in the menu, which follows the theme.
export function AccountAvatar({ account }: { account: AccountEntry }): React.ReactElement {
  const { color, mark } = PLATFORMS[account.platform];
  return (
    <span
      aria-hidden
      data-account-avatar
      className={cn(ACCOUNT_TILE_CLASS, "text-label font-bold")}
      style={{
        backgroundColor: `color-mix(in srgb, ${color} 24%, #18181b)`,
        color: `color-mix(in srgb, ${color} 60%, white)`,
      }}
    >
      {[...(account.login ?? mark)][0]?.toUpperCase()}
    </span>
  );
}

export function AccountName({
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

export function AccountStatusLine({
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
