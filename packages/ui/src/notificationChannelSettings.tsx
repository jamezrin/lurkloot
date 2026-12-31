import { useContext, useEffect, useId, useRef, useState } from "react";
import type { NotificationTestFailure, NotificationTestResult } from "@lurkloot/shared/messages";
import type {
  NotificationChannelField,
  NotificationChannelSpec,
} from "@lurkloot/shared/notificationChannels";
import { I18nContext, usePopupRuntime, useT } from "./context";
import { listFormat } from "./intlFormat";
import { cn } from "./primitives";

const FIELD_CLASS =
  "w-full min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white px-2 py-1 text-body font-semibold text-zinc-800 outline-none focus-visible:border-[var(--accent-ring)] disabled:opacity-60 aria-[invalid=true]:border-red-500/60 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100";

const BUTTON_CLASS =
  "shrink-0 rounded-lg border border-zinc-200 bg-white px-2.5 py-1 text-body font-semibold text-zinc-700 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800";

// The generic copy for a failed test, which names the channel ($1). What the
// user has to fix has copy of its own (failureText).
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

type Translate = ReturnType<typeof useT>;

function failureText(
  t: Translate,
  spec: Pick<
    NotificationChannelSpec<unknown>,
    "label" | "unauthorizedKey" | "destinationKey" | "ownServer"
  >,
  { reason, problem, status }: Extract<NotificationTestResult, { ok: false }>,
): string {
  // Of a fixed service, a redirect says nothing about the setup: it is as good
  // as not reached, which its reason says below.
  if (problem === "redirect" && spec.ownServer) return t("notificationChannelTestRedirected");
  if (problem === "destination") return t(spec.destinationKey ?? spec.unauthorizedKey);
  if (problem === "access" || reason === "unauthorized" || reason === "invalid_config")
    return t(spec.unauthorizedKey);
  // A server the user picked: its status tells them more than the channel's name.
  if (spec.ownServer) {
    if (reason === "network" || reason === "timeout")
      return t("notificationChannelTestAddressUnreachable");
    if (status !== undefined && (reason === "rejected" || reason === "unavailable"))
      return t("notificationChannelTestServerError", String(status));
  }
  return t(FAILURE_KEYS[reason], spec.label);
}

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

const without = (values: Values, keys: readonly string[]): Values =>
  Object.fromEntries(Object.entries(values).filter(([key]) => !keys.includes(key)));

// One notification channel's settings (#1214), drawn from its spec: an input
// per field and a Send test button. Only hosts that can send to channels show
// this (capability notificationChannels). A secret field is masked, and a value
// is saved only once the channel's own parse accepts it (empty turns the
// channel off). A field the host sets from its environment is read-only, and a
// secret's value never reaches the UI. A host that keeps its stored secrets to
// itself names them in `storedFields` instead of sending them: such a field
// shows a mask, which is never saved, so saving another setting keeps it,
// typing a new value replaces it and clearing the field removes it. The host
// also removes a token whose address moved to another server; this only says
// so. What the host cannot see is an address that was not saved: a token typed
// beside one is saved together with it, never alone, since the host would take
// it for the server it still has. The test always sends the saved setup, never
// an unsaved draft.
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
  // Only the field that changed, in the channel's canonical form, and with a
  // token the address it is for when that is not known to be saved.
  onChange(patch: Partial<C>): void | Promise<void>;
}) {
  const t = useT();
  const { locale } = useContext(I18nContext);
  const { adapter } = usePopupRuntime();
  const inputId = useId();
  const saved = valuesOf(spec, config, storedFields);
  const savedKey = JSON.stringify(saved);
  const [drafts, setDrafts] = useState<Values>(saved);
  const [invalid, setInvalid] = useState<readonly string[]>([]);
  const [test, setTest] = useState<TestState>({ kind: "idle" });
  // The host removed a token because its address moved to another server.
  const [secretRemoved, setSecretRemoved] = useState(false);
  // The saved setup as last shown, and the field with the focus.
  const shown = useRef<Values>(saved);
  const focused = useRef<string | undefined>(undefined);
  // What was last sent to be saved, per field: the saved setup until a commit.
  // Enter commits and so does the blur that follows, before the snapshot with
  // the new value arrives, and the second must not save the same value again.
  const committed = useRef<Values>(saved);
  // What storage last acknowledged, per field: a failed save rolls back to
  // it, never to a value an earlier save that also failed only sent.
  const acknowledged = useRef<Values>(saved);
  // What the last save of a field could not store. The field keeps it as its
  // draft, to be tried again, whatever the host shows meanwhile.
  const [failed, setFailed] = useState<Values>({});
  // The latest save sent, overall and per field, and whether one is still
  // pending: a host may show the new value before it is stored, and a test must
  // not send the old setup.
  const saveRun = useRef(0);
  const fieldRun = useRef<Record<string, number>>({});
  const pendingSaves = useRef(0);
  const [saving, setSaving] = useState(false);
  // The latest test started. Editing a field supersedes it, and a superseded
  // test's answer is dropped, since it is about a setup no longer shown.
  const testRun = useRef(0);
  // A new saved setup replaces the drafts; keyed by content, since the config
  // object is rebuilt on every snapshot. A field the user is still working on
  // keeps its draft: the one with the focus, one whose own value is as it was,
  // since then it is another field that was saved, and one whose save failed,
  // when the host only shows what it had before.
  useEffect(() => {
    const next = JSON.parse(savedKey) as Values;
    const before = committed.current;
    const last = shown.current;
    const editing = spec.fields
      .filter(({ key }) => drafts[key] !== before[key])
      .filter(
        ({ key }) =>
          focused.current === key
          || next[key] === last[key]
          || (failed[key] === drafts[key] && next[key] === acknowledged.current[key]),
      );
    const kept = editing
      .filter(
        ({ sentTo }) => !sentTo || next[sentTo] !== "" || editing.some(({ key }) => key === sentTo),
      )
      .map(({ key }) => key);
    const tokens = spec.fields.filter(({ key, sentTo }) => sentTo && next[sentTo] && !next[key]);
    // Only beside a change of the address, sent from here or shown by the host:
    // another client may have removed just the token.
    const removed = tokens
      .filter(({ sentTo }) => [before, last].some((was) => was[sentTo!] !== next[sentTo!]))
      .some(({ key }) => last[key] && before[key] === last[key] && !kept.includes(key));
    setSecretRemoved((shownAlready) => removed || (shownAlready && tokens.length > 0));
    shown.current = next;
    // A setup changed from elsewhere, as by a reset: the last test's answer is
    // about the old one. A commit here has already dropped it.
    // The mask after a commit of a new value is the host acknowledging it.
    const changed = (key: string) =>
      next[key] === STORED_SECRET_MASK ? !before[key] : next[key] !== before[key];
    if (Object.keys(next).some(changed)) {
      testRun.current += 1;
      setTest({ kind: "idle" });
    }
    committed.current = next;
    // With a save pending, the host may be showing a value not stored yet.
    if (pendingSaves.current === 0) acknowledged.current = next;
    setDrafts((current) =>
      Object.fromEntries(
        Object.entries(next).map(([key, value]) => [
          key,
          kept.includes(key) ? (current[key] ?? value) : value,
        ]),
      ),
    );
    setInvalid((keys) => keys.filter((key) => kept.includes(key)));
  }, [savedKey]);

  const managed = (field: NotificationChannelField) => managedFields.includes(field.key);
  // A token is saved with the address it is for, so it needs one first.
  const withoutAddress = ({ sentTo }: NotificationChannelField) =>
    sentTo !== undefined && (!drafts[sentTo] || invalid.includes(sentTo));

  // The address shown beside a token, unless the host is known to have it.
  const unsavedAddress = ({ sentTo }: NotificationChannelField): Values => {
    const address = sentTo && drafts[sentTo];
    return address && address !== STORED_SECRET_MASK && address !== acknowledged.current[sentTo]
      ? { [sentTo]: address }
      : {};
  };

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
    const sent: Values = { ...unsavedAddress(field), [field.key]: next };
    const keys = Object.keys(sent);
    committed.current = { ...committed.current, ...sent };
    testRun.current += 1;
    setTest({ kind: "idle" });
    const run = ++saveRun.current;
    for (const key of keys) fieldRun.current[key] = run;
    setFailed((current) => without(current, keys));
    pendingSaves.current += 1;
    setSaving(true);
    Promise.resolve(onChange(sent as Partial<C>))
      .then(
        () => {
          acknowledged.current = { ...acknowledged.current, ...sent };
        },
        // A save that fails leaves its fields uncommitted, so they can be tried
        // again, unless a later save has them too: that one decides.
        () => {
          const stored = acknowledged.current;
          const unsaved = keys.filter((key) => fieldRun.current[key] === run);
          committed.current = {
            ...committed.current,
            ...Object.fromEntries(
              unsaved
                .filter((key) => committed.current[key] === sent[key])
                .map((key) => [key, stored[key] ?? ""]),
            ),
          };
          setFailed((current) => ({
            ...current,
            ...Object.fromEntries(unsaved.map((key) => [key, sent[key]!])),
          }));
          // The host may already show the stored value in the field again.
          setDrafts((current) => ({
            ...current,
            ...Object.fromEntries(
              unsaved.filter((key) => current[key] === stored[key]).map((key) => [key, sent[key]!]),
            ),
          }));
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
    setSecretRemoved(false);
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

  const editable = spec.fields.filter((field) => !managed(field));
  const configured = spec.isConfigured({
    ...config,
    ...Object.fromEntries(
      spec.fields
        .filter((field) => field.kind === "secret")
        .filter((field) => managed(field) || storedFields.includes(field.key))
        .map((field) => [field.key, STORED_SECRET_MASK]),
    ),
  });
  // Against what was last committed, not the saved setup: a stored field the
  // host does not send shows the same mask before and after a new value.
  const unsaved = editable.some((field) => drafts[field.key] !== committed.current[field.key]);
  const canTest =
    configured && !unsaved && !saving && invalid.length === 0 && test.kind !== "sending";
  const firstInvalid = spec.fields.find((field) => invalid.includes(field.key));
  const notSaved = spec.fields
    .filter(({ key }) => key in failed && drafts[key] === failed[key])
    .filter(({ key }) => drafts[key] !== committed.current[key])
    .map((field) => t(field.labelKey ?? spec.titleKey));
  const list = listFormat(locale, { type: "conjunction" });
  const variables = spec.fields.filter(managed).map((field) => field.env ?? spec.label);
  const status = firstInvalid
    ? { text: t(firstInvalid.invalidKey), failed: true }
    : notSaved.length > 0
      ? { text: t("notificationChannelNotSaved", list.format(notSaved)), failed: true }
      : test.kind === "done"
        ? test.result.ok
          ? { text: t("notificationChannelTestSent"), failed: false }
          : { text: failureText(t, spec, test.result), failed: true }
        : test.kind === "error"
          ? { text: t("notificationChannelTestFailed", spec.label), failed: true }
          : secretRemoved
            ? { text: t("notificationChannelSecretRemoved"), failed: false }
            : variables.length > 0
              ? {
                  text: t("notificationChannelEnvironmentNote", list.format(variables)),
                  failed: false,
                }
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
        <div key={field.key} className="mt-2">
          {field.labelKey ? (
            <label
              htmlFor={`${inputId}-${field.key}`}
              className="mb-1 block text-body font-medium text-zinc-600 dark:text-zinc-300"
            >
              {t(field.labelKey)}
            </label>
          ) : null}
          <div className="flex items-center gap-2">
            <input
              id={`${inputId}-${field.key}`}
              type={field.kind === "secret" ? "password" : "text"}
              data-notification-field={field.key}
              aria-label={field.labelKey ? undefined : t(spec.titleKey)}
              placeholder={field.placeholder}
              maxLength={field.maxLength}
              autoComplete="off"
              spellCheck={false}
              data-1p-ignore
              data-lpignore="true"
              disabled={managed(field) || withoutAddress(field)}
              value={managed(field) && field.kind === "secret" ? "" : (drafts[field.key] ?? "")}
              aria-invalid={invalid.includes(field.key)}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setDrafts((current) => ({ ...current, [field.key]: value }));
                setInvalid((keys) => keys.filter((key) => key !== field.key));
                // The last test's answer is about the setup being edited away.
                testRun.current += 1;
                setTest({ kind: "idle" });
                setSecretRemoved(false);
              }}
              onFocus={() => {
                focused.current = field.key;
              }}
              onBlur={(event) => {
                focused.current = undefined;
                commit(field, event.currentTarget.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") commit(field, event.currentTarget.value);
              }}
              className={FIELD_CLASS}
            />
            {index === spec.fields.length - 1 ? testButton : null}
          </div>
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
