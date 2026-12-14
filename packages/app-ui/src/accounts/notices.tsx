import type React from "react";
import { X } from "lucide-react";
import { cn, useT } from "@lurkloot/ui";
import type { Platform } from "@lurkloot/shared/models";

export type Notice = { tone: "ok" | "error"; text: string };

export function NoticeLine({ notice }: { notice?: Notice }): React.ReactElement | null {
  if (!notice) return null;
  return (
    <p
      role={notice.tone === "error" ? "alert" : "status"}
      data-account-notice={notice.tone}
      className={cn(
        "text-label",
        notice.tone === "error"
          ? "text-amber-700 dark:text-amber-400"
          : "text-zinc-700 dark:text-zinc-200",
      )}
    >
      {notice.text}
    </p>
  );
}

/** A problem that is not of one row, or whose row is gone. It stays until it is
 * dismissed or no longer holds. */
export function PageAlert({
  onDismiss,
  children,
  ...marks
}: {
  onDismiss(): void;
  children: React.ReactNode;
} & { [mark: `data-${string}`]: boolean }): React.ReactElement {
  const t = useT();
  return (
    <div
      role="alert"
      {...marks}
      className="flex items-start gap-3 rounded-lg bg-amber-50 px-3 py-2 text-label leading-relaxed text-amber-800 dark:bg-amber-500/10 dark:text-amber-300"
    >
      <div className="min-w-0 flex-1 space-y-1">{children}</div>
      <button
        type="button"
        data-dismiss
        aria-label={t("appDismiss")}
        onClick={onDismiss}
        className="mt-0.5 shrink-0 rounded p-0.5 outline-none hover:opacity-70 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
      >
        <X size={14} aria-hidden />
      </button>
    </div>
  );
}

export function EnvironmentNote(): React.ReactElement {
  const t = useT();
  return (
    <p
      data-environment-override
      className="rounded-lg bg-amber-50 px-3 py-2 text-label leading-relaxed text-amber-800 dark:bg-amber-500/10 dark:text-amber-300"
    >
      {t("appAccountEnvironmentNote")}
    </p>
  );
}

/** The reminder that the picked file still holds a usable sign-in. */
export function ImportedNote({ platform }: { platform: Platform }): React.ReactElement {
  const t = useT();
  return (
    <p
      role="status"
      data-import-done={platform}
      className="rounded-lg bg-amber-50 px-3 py-2 text-label leading-relaxed text-amber-800 dark:bg-amber-500/10 dark:text-amber-300"
    >
      {t("appImportCredentialsDone")}
    </p>
  );
}
