import type React from "react";
import { useEffect, useState } from "react";
import { Download, RotateCcw, Terminal, Upload } from "lucide-react";
import type { SettingsImportResult } from "@lurkloot/shared/settingsExport";
import type { ShownScope } from "./accountSettings";
import { useT } from "./context";
import { cn } from "./primitives";
import { SettingsSection } from "./settingsControls";
import type { TranslateFn } from "./settingsSearch";

// Puts the settings of one scope back to their defaults.
export interface SettingsReset {
  scope: ShownScope;
  // Differs for each viewed account: a new one is another account's reset.
  account: string;
  // What the reset does, and whose settings it is about.
  confirmation: string;
  // Says whose it is where the page shows more than one scope.
  badge?: React.ReactNode;
  onReset(): Promise<void>;
}

// What an applied import has to tell the user.
export type AppliedSettingsImport = Pick<SettingsImportResult, "watchPauseTurnedOff">;

interface SettingsActionHandlers {
  onExportSettings?: () => void | Promise<void>;
  onImportSettings?: () => Promise<AppliedSettingsImport | null>;
  onExportCredentials?: () => void | Promise<void>;
  onReset?: () => Promise<void>;
  settingsResets: readonly SettingsReset[];
}

export function hasSettingsActions(actions: SettingsActionHandlers): boolean {
  const { settingsResets, ...handlers } = actions;
  return settingsResets.length > 0 || Object.values(handlers).some(Boolean);
}

/** The text a settings search matches the actions by. Only the actions a host
 * offers can match, so a query for one it lacks does not open an Actions
 * section with nothing in it. Every action shows when one matches. */
export function settingsActionsSearchText(t: TranslateFn, actions: SettingsActionHandlers): string {
  return [
    t("settingsSectionAdvancedActions"),
    ...(actions.onExportSettings || actions.onImportSettings
      ? [
          t("settingsSectionAdvancedActionsDescription"),
          t("settingsExportTitle"),
          t("settingsExportHint"),
          t("settingsExportButton"),
          t("settingsImportButton"),
        ]
      : []),
    ...(actions.onExportCredentials
      ? [t("cliExportTitle"), t("cliExportHint"), t("cliExportButton")]
      : []),
    ...(actions.onReset
      ? [t("factoryResetTitle"), t("factoryResetHint"), t("factoryResetButton")]
      : []),
    ...(actions.settingsResets.length > 0 ? [t("settingsResetTitle")] : []),
  ]
    .join(" ")
    .toLocaleLowerCase();
}

/** The Settings page's last section: what acts on the settings as a whole.
 * Every action but the export asks before it runs. */
export function SettingsActions({
  shown,
  onExportSettings,
  onImportSettings,
  onExportCredentials,
  onReset,
  settingsResets,
  confirmationResetKey,
}: SettingsActionHandlers & {
  // False while the page has no room for the section, or a search no match. It
  // stays mounted, so an action under way still shows how it went.
  shown: boolean;
  confirmationResetKey: number;
}): React.ReactElement | null {
  const t = useT();
  const [exportArmed, setExportArmed] = useState(false);
  const [exportingSettings, setExportingSettings] = useState(false);
  const [exportSettingsFailed, setExportSettingsFailed] = useState(false);
  const [importArmed, setImportArmed] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importFailed, setImportFailed] = useState(false);
  const [importTurnedPauseOff, setImportTurnedPauseOff] = useState(false);
  const [resetArmed, setResetArmed] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetFailed, setResetFailed] = useState(false);
  useEffect(() => {
    setExportArmed(false);
    setExportingSettings(false);
    setExportSettingsFailed(false);
    setImportArmed(false);
    setImportFailed(false);
    setImportTurnedPauseOff(false);
    setResetArmed(false);
    setResetFailed(false);
  }, [confirmationResetKey]);

  // Export needs no arm/confirm step (it only reads, never mutates), but it
  // still needs a busy/failure state like import and reset: a slow or failed
  // download (disk full, permission denied) should not look identical to a
  // successful one, and a second click while one is in flight should be a
  // no-op rather than racing two downloads.
  async function confirmExportSettings(): Promise<void> {
    if (!onExportSettings || exportingSettings) return;
    setExportingSettings(true);
    setExportSettingsFailed(false);
    try {
      await onExportSettings();
    } catch {
      setExportSettingsFailed(true);
    } finally {
      setExportingSettings(false);
    }
  }

  async function confirmImport(): Promise<void> {
    if (!onImportSettings || importing) return;
    setImporting(true);
    setImportFailed(false);
    try {
      const applied = await onImportSettings();
      if (applied) {
        setImportArmed(false);
        setImportTurnedPauseOff(applied.watchPauseTurnedOff);
      }
    } catch {
      setImportArmed(true);
      setImportFailed(true);
    } finally {
      setImporting(false);
    }
  }

  async function confirmReset(): Promise<void> {
    if (!onReset || resetting) return;
    setResetting(true);
    setResetFailed(false);
    try {
      await onReset();
    } catch {
      setResetArmed(true);
      setResetFailed(true);
    } finally {
      setResetting(false);
    }
  }

  if (!shown) return null;
  return (
    <SettingsSection
      id="actions"
      title={t("settingsSectionAdvancedActions")}
      description={
        onExportSettings || onImportSettings
          ? t("settingsSectionAdvancedActionsDescription")
          : undefined
      }
    >
      <div className="divide-y divide-zinc-100 dark:divide-zinc-800/70">
        {onExportSettings || onImportSettings ? (
          importArmed ? (
            <ActionRow
              title={t("settingsExportTitle")}
              hint={t("settingsImportConfirm")}
              tone="warning"
              error={importFailed ? t("settingsImportFailed") : undefined}
            >
              <ActionButton
                disabled={importing}
                onClick={() => {
                  setImportArmed(false);
                  setImportFailed(false);
                }}
              >
                {t("settingsImportCancel")}
              </ActionButton>
              <ActionButton primary disabled={importing} onClick={() => void confirmImport()}>
                {t("settingsImportConfirmButton")}
              </ActionButton>
            </ActionRow>
          ) : (
            <ActionRow
              title={t("settingsExportTitle")}
              hint={t("settingsExportHint")}
              stack
              notice={
                importTurnedPauseOff
                  ? t("settingsImportPauseTurnedOff", t("watchPauseTitle"))
                  : undefined
              }
              error={exportSettingsFailed ? t("settingsExportFailed") : undefined}
            >
              {onExportSettings ? (
                <ActionButton
                  disabled={exportingSettings}
                  onClick={() => void confirmExportSettings()}
                >
                  <Download size={12} />
                  {t("settingsExportButton")}
                </ActionButton>
              ) : null}
              {onImportSettings ? (
                <ActionButton onClick={() => setImportArmed(true)}>
                  <Upload size={12} />
                  {t("settingsImportButton")}
                </ActionButton>
              ) : null}
            </ActionRow>
          )
        ) : null}

        {onExportCredentials ? (
          exportArmed ? (
            <ActionRow title={t("cliExportTitle")} hint={t("cliExportConfirm")} tone="warning">
              <ActionButton onClick={() => setExportArmed(false)}>
                {t("cliExportCancel")}
              </ActionButton>
              {/* The button stays secondary until here: the confirm step is
                      the one that actually writes session tokens to disk. */}
              <ActionButton
                primary
                onClick={() => {
                  setExportArmed(false);
                  void onExportCredentials();
                }}
              >
                {t("cliExportConfirmButton")}
              </ActionButton>
            </ActionRow>
          ) : (
            <ActionRow title={t("cliExportTitle")} hint={t("cliExportHint")}>
              <ActionButton onClick={() => setExportArmed(true)}>
                <Terminal size={12} />
                {t("cliExportButton")}
              </ActionButton>
            </ActionRow>
          )
        ) : null}

        {onReset ? (
          resetArmed ? (
            <ActionRow
              title={t("factoryResetTitle")}
              hint={t("factoryResetConfirm")}
              danger
              error={resetFailed ? t("factoryResetFailed") : undefined}
            >
              <ActionButton
                disabled={resetting}
                onClick={() => {
                  setResetArmed(false);
                  setResetFailed(false);
                }}
              >
                {t("factoryResetCancel")}
              </ActionButton>
              <ActionButton danger primary disabled={resetting} onClick={() => void confirmReset()}>
                {t(
                  resetting
                    ? "factoryResetProgress"
                    : resetFailed
                      ? "factoryResetRetry"
                      : "factoryResetConfirmButton",
                )}
              </ActionButton>
            </ActionRow>
          ) : (
            <ActionRow title={t("factoryResetTitle")} hint={t("factoryResetHint")} danger>
              <ActionButton
                danger
                onClick={() => {
                  setResetArmed(true);
                  setResetFailed(false);
                }}
              >
                <RotateCcw size={12} />
                {t("factoryResetButton")}
              </ActionButton>
            </ActionRow>
          )
        ) : null}

        {settingsResets.map(({ scope, account, ...row }) => (
          // Another account's or scope's row starts unarmed, and so does a
          // page opened again.
          <ResetSettingsRow
            key={`${scope}.${account}.${confirmationResetKey}`}
            scope={scope}
            {...row}
          />
        ))}
      </div>
    </SettingsSection>
  );
}

function ResetSettingsRow({
  scope,
  confirmation,
  badge,
  onReset,
}: Omit<SettingsReset, "account">): React.ReactElement {
  const t = useT();
  const [armed, setArmed] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [failed, setFailed] = useState(false);

  async function confirm(): Promise<void> {
    if (resetting) return;
    setResetting(true);
    setFailed(false);
    try {
      await onReset();
      setArmed(false);
    } catch {
      setFailed(true);
    } finally {
      setResetting(false);
    }
  }

  return (
    <div data-reset-settings={scope}>
      {armed ? (
        <ActionRow
          title={t("settingsResetTitle")}
          badge={badge}
          hint={confirmation}
          danger
          error={failed ? t("settingsResetFailed") : undefined}
        >
          <ActionButton
            disabled={resetting}
            onClick={() => {
              setArmed(false);
              setFailed(false);
            }}
          >
            {t("factoryResetCancel")}
          </ActionButton>
          <ActionButton danger primary disabled={resetting} onClick={() => void confirm()}>
            {t(
              resetting
                ? "factoryResetProgress"
                : failed
                  ? "factoryResetRetry"
                  : "settingsResetTitle",
            )}
          </ActionButton>
        </ActionRow>
      ) : (
        <ActionRow title={t("settingsResetTitle")} badge={badge} danger>
          <ActionButton danger onClick={() => setArmed(true)}>
            <RotateCcw size={12} />
            {t("settingsResetTitle")}
          </ActionButton>
        </ActionRow>
      )}
    </div>
  );
}

// One action per row, laid out like a setting: what it does on the left, its
// buttons on the right. Arming an action swaps the row's hint for the
// confirmation and its buttons for cancel/confirm, in place.
function ActionRow({
  title,
  badge,
  hint,
  tone,
  danger = false,
  stack = false,
  notice,
  error,
  children,
}: {
  title: string;
  badge?: React.ReactNode;
  hint?: string;
  tone?: "warning";
  danger?: boolean;
  // Two peer buttons stack, so their labels do not squeeze the hint.
  stack?: boolean;
  // Something the finished action changed that the user did not ask for.
  notice?: string;
  error?: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 py-2.5">
      <div className="min-w-0">
        <div
          className={cn(
            "text-label font-semibold",
            Boolean(badge) && "flex flex-wrap items-center gap-1.5",
            danger ? "text-red-600 dark:text-red-400" : "text-zinc-800 dark:text-zinc-100",
          )}
        >
          {title}
          {badge}
        </div>
        {hint ? (
          <div
            className={cn(
              "mt-0.5 max-w-[60ch] text-body leading-snug",
              tone === "warning"
                ? "text-amber-700 dark:text-amber-300"
                : "text-zinc-500 dark:text-zinc-400",
            )}
          >
            {hint}
          </div>
        ) : null}
        {notice ? (
          <p
            role="status"
            data-settings-import-notice
            className="mt-1 text-body font-medium text-amber-700 dark:text-amber-300"
          >
            {notice}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="mt-1 text-body font-medium text-red-600 dark:text-red-400">
            {error}
          </p>
        ) : null}
      </div>
      <div
        className={cn("flex shrink-0 gap-1.5", stack ? "flex-col items-stretch" : "items-center")}
      >
        {children}
      </div>
    </div>
  );
}

function ActionButton({
  primary = false,
  danger = false,
  disabled,
  onClick,
  children,
}: {
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onClick(): void;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1 whitespace-nowrap rounded-md px-2.5 py-1 text-body font-semibold outline-none transition-colors focus-visible:ring-2 disabled:opacity-50",
        primary
          && danger
          && "bg-red-600 text-white hover:bg-red-700 focus-visible:ring-red-400 dark:bg-red-700 dark:hover:bg-red-600",
        primary
          && !danger
          && "bg-[var(--ink)] text-[var(--ink-contrast)] focus-visible:ring-[var(--accent-ring)]",
        !primary
          && danger
          && "border border-red-200 text-red-600 hover:bg-red-50 focus-visible:ring-red-400 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950/40",
        !primary
          && !danger
          && "border border-zinc-200 text-zinc-700 hover:bg-zinc-50 focus-visible:ring-[var(--accent-ring)] dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800",
      )}
    >
      {children}
    </button>
  );
}
