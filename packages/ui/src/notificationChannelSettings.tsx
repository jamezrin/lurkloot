import { useEffect, useRef, useState } from "react";
import type { NotificationTestFailure, NotificationTestResult } from "@lurkloot/shared/messages";
import type {
  NotificationChannelField,
  NotificationChannelSpec,
} from "@lurkloot/shared/notificationChannels";
import { usePopupRuntime, useT } from "./context";
import { cn } from "./primitives";

const FIELD_CLASS =
  "w-full min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white px-2 py-1 text-body font-semibold text-zinc-800 outline-none focus-visible:border-[var(--accent-ring)] disabled:opacity-60 aria-[invalid=true]:border-red-500/60 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100";

const BUTTON_CLASS =
  "shrink-0 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-body font-semibold text-zinc-700 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800";

// The generic copy for a failed test, which names the channel ($1). The
// channel's own key covers a setup the service no longer accepts.
const FAILURE_KEYS: Record<
  Exclude<NotificationTestFailure, "unauthorized" | "invalid_config">,
  string
> = {
  not_configured: "notificationChannelTestFailed",
  rejected: "notificationChannelTestFailed",
  rate_limited: "notificationChannelTestRateLimited",
  unavailable: "notificationChannelTestUnreachable",
  network: "notificationChannelTestUnreachable",
  timeout: "notificationChannelTestUnreachable",
};

type TestState =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "done"; result: NotificationTestResult }
  | { kind: "error" };

type Values = Record<string, string>;

// What a stored field the host does not send shows (#1349): masked by the
// password input like any value, and never saved. It is no value a channel
// accepts, so it cannot be mistaken for one.
export const STORED_SECRET_MASK = "\u2022".repeat(16);

function valuesOf<C>(
  spec: NotificationChannelSpec<C>,
  config: C,
  storedFields: readonly string[],
): Values {
  const record = config as unknown as Record<string, unknown>;
  return Object.fromEntries(
    spec.fields.map((field) => {
      const value = String(record[field.key] ?? "");
      return [field.key, !value && storedFields.includes(field.key) ? STORED_SECRET_MASK : value];
    }),
  );
}

// One notification channel's settings (#1214), drawn from its spec: a masked
// input per field and a Send test button. Only hosts that can send to
// channels show this (capability notificationChannels). The fields are
// credentials, so they are masked, and a value is saved only once the
// channel's own parse accepts it (empty turns the channel off). A field the
// host sets from its environment is read-only, and its value never reaches
// the UI. A host that keeps its stored secrets to itself names them in
// `storedFields` instead of sending them: such a field shows a mask, which is
// never saved, so saving another setting keeps it, typing a new value replaces
// it and clearing the field removes it. The test always sends the saved setup,
// never an unsaved draft.
export function NotificationChannelSettings<C>({
  spec,
  config,
  managedFields,
  storedFields = [],
  onChange,
}: {
  spec: NotificationChannelSpec<C>;
  config: C;
  managedFields: readonly string[];
  storedFields?: readonly string[];
  // Only the field that changed, in the channel's canonical form.
  onChange(patch: Partial<C>): void | Promise<void>;
}) {
  const t = useT();
  const { adapter } = usePopupRuntime();
  const saved = valuesOf(spec, config, storedFields);
  const savedKey = JSON.stringify(saved);
  const [drafts, setDrafts] = useState<Values>(saved);
  const [invalid, setInvalid] = useState<readonly string[]>([]);
  const [test, setTest] = useState<TestState>({ kind: "idle" });
  // What was last sent to be saved, per field: the saved setup until a commit.
  // Enter commits and so does the blur that follows, before the snapshot with
  // the new value arrives, and the second must not save the same value again.
  const committed = useRef<Values>(saved);
  // What storage last acknowledged, per field: a failed save rolls back to
  // it, never to a value an earlier save that also failed only sent.
  const acknowledged = useRef<Values>(saved);
  // The latest save sent, and whether it is still pending: a host may show the
  // new value before it is stored, and a test must not send the old setup.
  const saveRun = useRef(0);
  const pendingSaves = useRef(0);
  const [saving, setSaving] = useState(false);
  // The latest test started. Editing a field supersedes it, and a superseded
  // test's answer is dropped, since it is about a setup no longer shown.
  const testRun = useRef(0);
  // A new saved setup replaces the drafts; keyed by content, since the config
  // object is rebuilt on every snapshot.
  useEffect(() => {
    const next = JSON.parse(savedKey) as Values;
    // A setup changed from elsewhere, as by a reset: the last test's answer is
    // about the old one. A commit here has already dropped it.
    // The mask after a commit of a new value is the host acknowledging it.
    const changed = (key: string) =>
      next[key] === STORED_SECRET_MASK
        ? !committed.current[key]
        : next[key] !== committed.current[key];
    if (Object.keys(next).some(changed)) {
      testRun.current += 1;
      setTest({ kind: "idle" });
    }
    committed.current = next;
    // With a save pending, the host may be showing a value not stored yet.
    if (pendingSaves.current === 0) acknowledged.current = next;
    setDrafts(next);
    setInvalid([]);
  }, [savedKey]);

  const managed = (field: NotificationChannelField) => managedFields.includes(field.key);

  const commit = (field: NotificationChannelField, value: string) => {
    // Unchanged, the stored mask among them: nothing to save.
    if (value === committed.current[field.key]) {
      setInvalid((keys) => keys.filter((key) => key !== field.key));
      setDrafts((current) => ({ ...current, [field.key]: value }));
      return;
    }
    // Parsed on its own, against the defaults, so one field's value is judged
    // without the others.
    const parsed = spec.parse({ ...spec.defaults, [field.key]: value });
    if (!parsed.ok) {
      setInvalid((keys) => (keys.includes(field.key) ? keys : [...keys, field.key]));
      return;
    }
    setInvalid((keys) => keys.filter((key) => key !== field.key));
    const next = String((parsed.config as unknown as Record<string, unknown>)[field.key] ?? "");
    setDrafts((current) => ({ ...current, [field.key]: next }));
    if (next === committed.current[field.key]) return;
    committed.current = { ...committed.current, [field.key]: next };
    testRun.current += 1;
    setTest({ kind: "idle" });
    const run = ++saveRun.current;
    pendingSaves.current += 1;
    setSaving(true);
    // A save that fails leaves the field uncommitted, so it can be tried again.
    Promise.resolve(onChange({ [field.key]: next } as Partial<C>))
      .then(
        () => {
          acknowledged.current = { ...acknowledged.current, [field.key]: next };
        },
        () => {
          if (committed.current[field.key] === next)
            committed.current = {
              ...committed.current,
              [field.key]: acknowledged.current[field.key] ?? "",
            };
        },
      )
      .finally(() => {
        pendingSaves.current -= 1;
        if (saveRun.current === run) setSaving(false);
      });
  };

  const sendTest = async () => {
    const run = ++testRun.current;
    setTest({ kind: "sending" });
    try {
      const result = await adapter.send<NotificationTestResult>({
        type: "testNotificationChannel",
        channel: spec.id,
      });
      if (testRun.current === run) setTest({ kind: "done", result });
    } catch {
      if (testRun.current === run) setTest({ kind: "error" });
    }
  };

  const failureText = (reason: NotificationTestFailure) =>
    reason === "unauthorized" || reason === "invalid_config"
      ? t(spec.unauthorizedKey)
      : t(FAILURE_KEYS[reason], spec.label);

  const editable = spec.fields.filter((field) => !managed(field));
  const configured =
    managedFields.length > 0 || storedFields.length > 0 || spec.isConfigured(config);
  // Against what was last committed, not the saved setup: a stored field the
  // host does not send shows the same mask before and after a new value.
  const unsaved = editable.some((field) => drafts[field.key] !== committed.current[field.key]);
  const canTest =
    configured && !unsaved && !saving && invalid.length === 0 && test.kind !== "sending";
  const firstInvalid = spec.fields.find((field) => invalid.includes(field.key));
  const environmentNotes = spec.fields
    .filter(managed)
    .map((field) => t("notificationChannelEnvironmentNote", field.env ?? spec.label));
  const status = firstInvalid
    ? { text: t(firstInvalid.invalidKey), failed: true }
    : test.kind === "done"
      ? test.result.ok
        ? { text: t("notificationChannelTestSent"), failed: false }
        : { text: failureText(test.result.reason), failed: true }
      : test.kind === "error"
        ? { text: t("notificationChannelTestFailed", spec.label), failed: true }
        : environmentNotes.length > 0
          ? { text: environmentNotes.join(" "), failed: false }
          : undefined;

  const testButton = (
    <button
      type="button"
      data-notification-test
      disabled={!canTest}
      onClick={() => void sendTest()}
      className={BUTTON_CLASS}
    >
      {t("notificationChannelTestButton")}
    </button>
  );

  return (
    <div data-notification-channel={spec.id} className="py-2.5">
      <div className="text-label font-semibold text-zinc-800 dark:text-zinc-100">
        {t(spec.titleKey)}
      </div>
      <div className="mt-0.5 max-w-[60ch] text-body leading-snug text-zinc-500 dark:text-zinc-400">
        {t(spec.descriptionKey)}
      </div>
      {spec.fields.map((field, index) => (
        <div key={field.key} className="mt-2 flex items-center gap-2">
          <input
            type="password"
            data-notification-field={field.key}
            aria-label={t(field.labelKey ?? spec.titleKey)}
            placeholder={field.placeholder}
            maxLength={field.maxLength}
            autoComplete="off"
            spellCheck={false}
            data-1p-ignore
            data-lpignore="true"
            disabled={managed(field)}
            value={managed(field) ? "" : (drafts[field.key] ?? "")}
            aria-invalid={invalid.includes(field.key)}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setDrafts((current) => ({ ...current, [field.key]: value }));
              setInvalid((keys) => keys.filter((key) => key !== field.key));
              // The last test's answer is about the setup being edited away.
              testRun.current += 1;
              setTest({ kind: "idle" });
            }}
            onBlur={(event) => commit(field, event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") commit(field, event.currentTarget.value);
            }}
            className={FIELD_CLASS}
          />
          {index === spec.fields.length - 1 ? testButton : null}
        </div>
      ))}
      <div
        data-notification-status
        aria-live="polite"
        className={cn(
          "mt-1.5 text-body leading-snug",
          status?.failed ? "text-red-600 dark:text-red-400" : "text-zinc-500 dark:text-zinc-400",
        )}
      >
        {status?.text}
      </div>
    </div>
  );
}
