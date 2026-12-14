import type React from "react";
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
