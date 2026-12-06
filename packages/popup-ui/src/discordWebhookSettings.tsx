import { useEffect, useState } from "react";
import {
  DISCORD_WEBHOOK_URL_MAX_LENGTH,
  parseDiscordWebhookUrl,
} from "@lurkloot/shared/notificationChannels/discord";
import type { NotificationTestFailure, NotificationTestResult } from "@lurkloot/shared/messages";
import { usePopupRuntime, useT } from "./context";
import { cn } from "./primitives";

const FIELD_CLASS =
  "w-full min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white px-2 py-1 text-[11px] font-semibold text-zinc-800 outline-none focus-visible:border-[var(--accent-ring)] disabled:opacity-60 aria-[invalid=true]:border-red-500/60 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100";

const BUTTON_CLASS =
  "shrink-0 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-700 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800";

const FAILURE_KEYS: Record<NotificationTestFailure, string> = {
  not_configured: "discordWebhookTestFailed",
  invalid_config: "discordWebhookTestGone",
  unauthorized: "discordWebhookTestGone",
  rate_limited: "discordWebhookTestRateLimited",
  rejected: "discordWebhookTestFailed",
  unavailable: "discordWebhookTestUnreachable",
  network: "discordWebhookTestUnreachable",
  timeout: "discordWebhookTestUnreachable",
};

type TestState =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "done"; result: NotificationTestResult }
  | { kind: "error" };

// The Discord webhook the reward and no-drops alerts are also posted to
// (#1214). Only hosts that can send it show this (capability discordWebhook).
// The URL is a credential for the channel, so the field is masked; a value is
// saved only once it is a valid webhook URL, or empty to turn it off. When the
// host sets it from its environment, the field is read-only and the stored
// value never reaches the UI.
export function DiscordWebhookSettings({
  url,
  managedByHost,
  onChange,
}: {
  url: string;
  managedByHost: boolean;
  onChange(url: string): void | Promise<void>;
}) {
  const t = useT();
  const { adapter } = usePopupRuntime();
  const [draft, setDraft] = useState(url);
  const [invalid, setInvalid] = useState(false);
  const [test, setTest] = useState<TestState>({ kind: "idle" });
  useEffect(() => {
    setDraft(url);
    setInvalid(false);
  }, [url]);

  const commit = (value: string) => {
    const parsed = parseDiscordWebhookUrl(value);
    if (!parsed.ok && parsed.issue !== "empty") {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    const next = parsed.ok ? parsed.url : "";
    setDraft(next);
    if (next === url) return;
    setTest({ kind: "idle" });
    void onChange(next);
  };

  const sendTest = async () => {
    setTest({ kind: "sending" });
    try {
      const result = await adapter.send<NotificationTestResult>({
        type: "testNotificationChannel",
        channel: "discord",
      });
      setTest({ kind: "done", result });
    } catch {
      setTest({ kind: "error" });
    }
  };

  const configured = managedByHost || url !== "";
  const canTest = configured && draft === url && !invalid && test.kind !== "sending";
  const status = invalid
    ? { text: t("discordWebhookInvalid"), failed: true }
    : test.kind === "done"
      ? test.result.ok
        ? { text: t("discordWebhookTestSent"), failed: false }
        : { text: t(FAILURE_KEYS[test.result.reason]), failed: true }
      : test.kind === "error"
        ? { text: t("discordWebhookTestFailed"), failed: true }
        : managedByHost
          ? { text: t("discordWebhookEnvironmentNote"), failed: false }
          : undefined;

  return (
    <div data-discord-webhook-settings className="py-2.5">
      <div className="text-[12.5px] font-semibold text-zinc-800 dark:text-zinc-100">
        {t("discordWebhookTitle")}
      </div>
      <div className="mt-0.5 max-w-[46ch] text-[11px] leading-snug text-zinc-500 dark:text-zinc-400">
        {t("discordWebhookDescription")}
      </div>
      <div className="mt-2 flex items-center gap-2">
        <input
          type="password"
          data-discord-webhook-url
          aria-label={t("discordWebhookTitle")}
          placeholder="https://discord.com/api/webhooks/…"
          maxLength={DISCORD_WEBHOOK_URL_MAX_LENGTH}
          autoComplete="off"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          disabled={managedByHost}
          value={managedByHost ? "" : draft}
          aria-invalid={invalid}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            setInvalid(false);
          }}
          onBlur={(event) => commit(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit(event.currentTarget.value);
          }}
          className={FIELD_CLASS}
        />
        <button
          type="button"
          data-discord-webhook-test
          disabled={!canTest}
          onClick={() => void sendTest()}
          className={BUTTON_CLASS}
        >
          {t("discordWebhookTestButton")}
        </button>
      </div>
      <div
        data-discord-webhook-status
        aria-live="polite"
        className={cn(
          "mt-1.5 text-[11px] leading-snug",
          status?.failed ? "text-red-600 dark:text-red-400" : "text-zinc-500 dark:text-zinc-400",
        )}
      >
        {status?.text}
      </div>
    </div>
  );
}
