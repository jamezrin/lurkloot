import type React from "react";
import { motion } from "motion/react";
import { Heart, Star, X } from "lucide-react";
import { KOFI_URL } from "./constants";
import { useT } from "./context";
import { cn } from "./primitives";
import { Tip } from "./tooltip";
import type { ReviewStoreLink } from "./rateNudge.logic";

export {
  installedForDays,
  reviewStoreLink,
  shouldShowGithubStarNudge,
  shouldShowRateNudge,
} from "./rateNudge.logic";

export function RateNudge({
  store,
  onRate,
  onDismiss,
}: {
  store: ReviewStoreLink;
  onRate(): void;
  onDismiss(): void;
}): React.ReactElement {
  const t = useT();
  return (
    <NudgeCard
      title={t("rateNudgeTitle")}
      body={t(store.bodyKey)}
      href={store.href}
      action={t("rateNudgeAction")}
      icon={FilledStar}
      onAction={onRate}
      onDismiss={onDismiss}
    />
  );
}

function FilledStar({ size }: { size: number }) {
  return <Star size={size} fill="currentColor" />;
}

function SupportHeart({ size }: { size: number }) {
  return (
    <Heart size={size} fill="currentColor" className={size === 16 ? "text-rose-400" : undefined} />
  );
}

export function KofiNudge({ onDismiss }: { onDismiss(): void }): React.ReactElement {
  const t = useT();
  return (
    <NudgeCard
      title={t("kofiNudgeTitle")}
      body={t("kofiNudgeBody")}
      href={KOFI_URL}
      action={t("supportViaKofi")}
      icon={SupportHeart}
      onAction={onDismiss}
      onDismiss={onDismiss}
      dismissLabel={t("appDismiss")}
    />
  );
}

export function NudgeCard({
  title,
  body,
  href,
  action,
  icon: Icon,
  onAction,
  onDismiss,
  dismissLabel,
}: {
  title: string;
  body: string;
  href: string;
  action: string;
  icon: React.ComponentType<{ size: number }>;
  onAction(): void;
  onDismiss(): void;
  dismissLabel?: string;
}): React.ReactElement {
  const t = useT();
  const dismiss = dismissLabel ?? t("rateNudgeDismiss");
  return (
    <motion.div
      initial={{ opacity: 0, y: -6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -6 }}
      transition={{ duration: 0.18 }}
      className="relative flex items-start gap-2.5 rounded-xl px-3 py-2.5"
      style={{ backgroundColor: "var(--ink-soft)" }}
    >
      <span className="mt-0.5 shrink-0" style={{ color: "var(--ink-text)" }}>
        <Icon size={16} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-title font-semibold leading-tight" style={{ color: "var(--ink-text)" }}>
          {title}
        </p>
        <p className="mt-0.5 text-body leading-snug text-zinc-600 dark:text-zinc-300">{body}</p>
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          onClick={onAction}
          className="mt-2 inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-body font-semibold text-[var(--ink-contrast)] outline-none transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
          style={{ backgroundColor: "var(--ink)" }}
        >
          <Icon size={12} />
          {action}
        </a>
      </div>
      <Tip label={dismiss}>
        <button
          type="button"
          aria-label={dismiss}
          onClick={onDismiss}
          className={cn(
            "flex h-6 w-6 shrink-0 items-center justify-center rounded-md outline-none transition-colors",
            "text-zinc-400 hover:bg-black/5 hover:text-zinc-700 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] dark:text-zinc-500 dark:hover:bg-white/5 dark:hover:text-zinc-200",
          )}
        >
          <X size={13} />
        </button>
      </Tip>
    </motion.div>
  );
}
