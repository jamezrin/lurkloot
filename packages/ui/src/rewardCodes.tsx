import type { RewardCodeReveal } from "@lurkloot/shared/messages";
import type { Platform, RewardCodeList, RewardCodeRecord } from "@lurkloot/shared/models";
import { isRewardCodeUsable, rewardCodeKey } from "@lurkloot/shared/rewardCodes";
import { safeHttpsUrl } from "@lurkloot/shared/rewardEvents";
import { Check, Copy, ExternalLink, Eye, Ticket } from "lucide-react";
import type React from "react";
import { useContext, useState } from "react";
import { PLATFORM_INVENTORY_URLS, PLATFORMS } from "./constants";
import { I18nContext, usePopupRuntime, useT } from "./context";
import { TEXT_ACTION_CLASS } from "./controls";
import { formatDateTime } from "./format";
import { cn } from "./primitives";

const ACTION_CLASS =
  "inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-200 px-2 py-0.5 text-meta font-semibold text-zinc-700 outline-none hover:bg-zinc-100 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] disabled:opacity-60 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800";

// The code that expires first is the one to redeem first.
function byExpiry(left: RewardCodeRecord, right: RewardCodeRecord): number {
  const at = ({ expiresAt }: RewardCodeRecord) => Date.parse(expiresAt ?? "") || Infinity;
  const [first, second] = [at(left), at(right)];
  return first === second ? 0 : first - second;
}

export interface RewardCodeActions {
  onReveal(record: RewardCodeRecord): Promise<RewardCodeReveal>;
  // Whether the mark was saved.
  onMarkRedeemed(record: RewardCodeRecord, redeemed: boolean): Promise<boolean>;
}

/** The codes the account's rewards came with (#1454), above the finished
 * campaigns that gave them. The state says only that there is a code: showing
 * one asks the platform for it, and it lives in the row until the view closes.
 * Showing and copying are two clicks, because the clipboard takes a write only
 * inside a click, not after a request. */
export function RewardCodesSection({
  platform,
  list,
  hasCodeRewards,
  shownElsewhere,
  onReveal,
  onMarkRedeemed,
}: {
  platform: Platform;
  list: RewardCodeList | undefined;
  // Whether a finished reward shown to the user came with a code, so there is
  // something to miss when the platform does not show the codes.
  hasCodeRewards: boolean;
  // The keys (rewardCodeKey) of codes on the page beside their reward.
  shownElsewhere?: { has(key: string): boolean };
} & RewardCodeActions): React.ReactElement | null {
  const t = useT();
  const [showRedeemed, setShowRedeemed] = useState(false);
  const now = Date.now();
  const usable = (list?.records ?? [])
    .filter((record) => isRewardCodeUsable(record, now))
    .sort(byExpiry);
  const listed = usable.filter((record) => !shownElsewhere?.has(rewardCodeKey(record)));
  const waiting = listed.filter((record) => !record.redeemedAt);
  const redeemed = listed.filter((record) => record.redeemedAt);

  if (usable.length === 0) {
    if (!list?.failures || !hasCodeRewards) return null;
    return (
      <section data-reward-codes="unavailable" className="space-y-1.5">
        <p className="flex flex-wrap items-center gap-x-1 px-1 text-body text-zinc-500 dark:text-zinc-400">
          {t("rewardCodesUnavailable", PLATFORMS[platform].label)}
          <a
            href={PLATFORM_INVENTORY_URLS[platform]}
            target="_blank"
            rel="noreferrer"
            className={TEXT_ACTION_CLASS}
          >
            {t("openInventory")}
          </a>
        </p>
      </section>
    );
  }
  if (listed.length === 0) return null;

  return (
    <section data-reward-codes="list" className="space-y-1.5">
      <div className="flex min-h-6 items-center gap-1.5 px-1">
        <Ticket size={13} className="shrink-0" style={{ color: "var(--accent-text)" }} />
        <h2 className="min-w-0 flex-1 truncate text-body font-semibold text-zinc-500 dark:text-zinc-400">
          {t("rewardCodesTitle")}
        </h2>
        {redeemed.length > 0 ? (
          <button
            type="button"
            data-reward-codes-redeemed
            aria-expanded={showRedeemed}
            onClick={() => setShowRedeemed(!showRedeemed)}
            className={TEXT_ACTION_CLASS}
          >
            {showRedeemed
              ? t("rewardCodesHideRedeemed")
              : t("rewardCodesShowRedeemed", String(redeemed.length))}
          </button>
        ) : null}
      </div>
      <div className="space-y-1">
        {[...waiting, ...(showRedeemed ? redeemed : [])].map((record) => (
          <RewardCodeRow
            key={rewardCodeKey(record)}
            platform={platform}
            record={record}
            onReveal={onReveal}
            onMarkRedeemed={onMarkRedeemed}
          />
        ))}
      </div>
    </section>
  );
}

/** One code and what can be done with it. `inline` sits inside its reward's own
 * row, which already names the reward and its game. */
export function RewardCodeRow({
  platform,
  record,
  inline = false,
  onReveal,
  onMarkRedeemed,
}: {
  platform: Platform;
  record: RewardCodeRecord;
  inline?: boolean;
} & RewardCodeActions) {
  const t = useT();
  const { locale } = useContext(I18nContext);
  const { adapter } = usePopupRuntime();
  // The code is held here and nowhere else.
  const [code, setCode] = useState<string>();
  const [status, setStatus] = useState<
    "idle" | "asking" | "refused" | "copied" | "copyFailed" | "marking" | "markFailed"
  >("idle");
  const redeemUrl = safeHttpsUrl(record.redeemUrl);
  const expires = record.expiresAt
    ? t("rewardCodeExpires", formatDateTime(record.expiresAt, locale))
    : undefined;

  async function reveal(): Promise<void> {
    setStatus("asking");
    const answer = await onReveal(record).catch((): RewardCodeReveal => ({ ok: false }));
    if (answer?.ok) setCode(answer.code);
    setStatus(answer?.ok ? "idle" : "refused");
  }

  async function copy(): Promise<void> {
    const copied = await adapter.writeClipboard?.(code ?? "").catch(() => false);
    setStatus(copied ? "copied" : "copyFailed");
  }

  async function mark(): Promise<void> {
    setStatus("marking");
    const saved = await onMarkRedeemed(record, !record.redeemedAt).catch(() => false);
    setStatus(saved ? "idle" : "markFailed");
  }

  const problem =
    status === "refused"
      ? t("rewardCodeShowFailed", PLATFORMS[platform].label)
      : status === "copyFailed"
        ? t("rewardCodeCopyFailed")
        : status === "markFailed"
          ? t("accountsSomeFailed", record.rewardName)
          : undefined;
  return (
    <div
      data-reward-code={rewardCodeKey(record)}
      className={cn(
        "space-y-1.5",
        !inline
          && "rounded-xl border border-zinc-200 bg-white px-2.5 py-2 shadow-sm dark:border-zinc-800 dark:bg-zinc-900",
        record.redeemedAt && "opacity-60",
      )}
    >
      {inline ? (
        expires ? (
          <p className="truncate text-body leading-tight text-zinc-500 dark:text-zinc-400">
            {expires}
          </p>
        ) : null
      ) : (
        <div className="min-w-0">
          <p className="truncate text-title font-medium leading-tight text-zinc-900 dark:text-zinc-100">
            {record.rewardName}
          </p>
          <p className="truncate text-body leading-tight text-zinc-500 dark:text-zinc-400">
            {[record.gameName, expires].filter(Boolean).join(" · ")}
          </p>
        </div>
      )}
      {code ? (
        <output
          data-reward-code-value
          className="block select-all break-all rounded-md bg-zinc-100 px-2 py-1 font-mono text-body text-zinc-900 dark:bg-black/30 dark:text-zinc-100"
        >
          {code}
        </output>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        {code ? (
          <button type="button" onClick={() => void copy()} className={ACTION_CLASS}>
            {status === "copied" ? <Check size={11} /> : <Copy size={11} />}
            {t(status === "copied" ? "rewardCodeCopied" : "rewardCodeCopy")}
          </button>
        ) : (
          <button
            type="button"
            disabled={status === "asking"}
            onClick={() => void reveal()}
            className={ACTION_CLASS}
          >
            <Eye size={11} />
            {t("rewardCodeShow")}
          </button>
        )}
        {redeemUrl ? (
          <a href={redeemUrl} target="_blank" rel="noreferrer" className={ACTION_CLASS}>
            {t("rewardCodeRedeem")}
            <ExternalLink size={10} className="opacity-70" />
          </a>
        ) : null}
        <button
          type="button"
          disabled={status === "marking"}
          onClick={() => void mark()}
          className={ACTION_CLASS}
        >
          {t(record.redeemedAt ? "rewardCodeMarkNotRedeemed" : "rewardCodeMarkRedeemed")}
        </button>
      </div>
      {problem ? (
        <p role="alert" className="text-meta text-red-600 dark:text-red-300">
          {problem}
        </p>
      ) : null}
    </div>
  );
}
