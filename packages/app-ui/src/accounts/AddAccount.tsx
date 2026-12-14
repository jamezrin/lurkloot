import type React from "react";
import { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { LoaderCircle } from "lucide-react";
import { accountEntry, accountName, Dropdown, Segmented, useT } from "@lurkloot/ui";
import type { AccountView } from "@lurkloot/shared/controlPlane";
import { type Platform, PLATFORMS } from "@lurkloot/shared/models";
import type { AuthApi, SignInTarget } from "../auth";
import { DESKTOP_HOST_PROPERTY } from "../desktopHost";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../formStyles";
import { PLATFORM_LABEL } from "../platformLabel";
import { ImportedNote, NoticeLine } from "./notices";
import { deviceOutcome, SignInMethods } from "./SignInMethods";
import { type OnDone, useDeviceLogin } from "./useDeviceLogin";

// The option that copies no account's settings. An id is never empty.
const DEFAULTS = "";

/** Adds an account: first its platform and the settings it starts with, then the
 * ways to sign in. What was chosen stays in sight but cannot be changed then, so
 * that what is sent is what is shown. */
export function AddAccount({
  api,
  accounts,
  startOn,
  signInAtOnce,
  closable,
  onSubmit,
  onCancel,
  onFocusLost,
}: {
  api: AuthApi;
  accounts: readonly AccountView[];
  startOn: Platform;
  // Opens at the second step, for a device login that waits.
  signInAtOnce: boolean;
  // Whether the first step can be cancelled.
  closable: boolean;
  // As in SignInMethods.
  onSubmit(): OnDone;
  onCancel(): void;
  // The form goes away with the focus in it.
  onFocusLost(): void;
}): React.ReactElement {
  const t = useT();
  const titleId = useId();
  const formRef = useRef<HTMLElement>(null);
  const [platform, setPlatform] = useState(startOn);
  const [copied, setCopied] = useState(DEFAULTS);
  const [signingIn, setSigningIn] = useState(signInAtOnce);
  // The user who signed in and has an account already.
  const [here, setHere] = useState<{ name: string; imported: boolean } | undefined>();
  const pending = useSyncExternalStore(api.subscribe, api.latestDeviceLogins)[platform];

  const nameOf = (account: AccountView) => accountName(accountEntry(account), t);
  const ofPlatform = accounts.filter((account) => account.platform === platform);
  // One that repeats another farms with none of its own.
  const copyable = ofPlatform.filter(({ repeats }) => repeats === undefined);
  // Not the one chosen, which may be gone since.
  const copySettingsFrom = copyable.find(({ id }) => id === copied)?.id;
  // The same one through each newer list, or a device login would never be read.
  const target = useMemo<SignInTarget>(
    () => ({ platform, options: copySettingsFrom === undefined ? {} : { copySettingsFrom } }),
    [platform, copySettingsFrom],
  );
  const submit = () => {
    setHere(undefined);
    return tellOf(onSubmit());
  };
  const deviceLogin = useDeviceLogin({
    api,
    target,
    listed: signingIn ? pending : null,
    onSubmit: submit,
  });
  const { login, waiting, starting, cancelling, found } = deviceLogin;
  // The form is about to close.
  const added = login?.result?.outcome === "added";
  // serve does not say which settings a login is for that was not started here, so
  // none are shown while it waits, and they are chosen again once it is over.
  if (signingIn && found && !waiting && !added) setSigningIn(false);

  const cancel = async () => {
    if (cancelling || added) return;
    // Else the code could still be approved, with nobody here to see it.
    if ((waiting || starting) && (await deviceLogin.cancel()) !== "cancelled") return;
    onCancel();
  };

  const latestOnFocusLost = useRef(onFocusLost);
  latestOnFocusLost.current = onFocusLost;
  useLayoutEffect(() => {
    const form = formRef.current;
    // Runs while the form is still in the page. A browser takes the focus from a
    // button that is disabled while it works, so nowhere counts too.
    return () => {
      const { activeElement, body } = document;
      if (form?.contains(activeElement) || activeElement === body) latestOnFocusLost.current();
    };
  }, []);

  // The way to sign in that was used may be far above it.
  const hereRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (here) hereRef.current?.scrollIntoView({ block: "nearest" });
  }, [here]);

  // What was pressed, or waited for, is gone. Later, for the place in its group that
  // the platform choice has yet to learn, and for a code that is still to be drawn.
  const wasSigningIn = useRef(signingIn);
  useLayoutEffect(() => {
    if (wasSigningIn.current === signingIn) return;
    wasSigningIn.current = signingIn;
    // The form itself has it from when it was opened at the code.
    const { activeElement, body } = document;
    if (!signingIn && activeElement !== body && activeElement !== formRef.current) return;
    queueMicrotask(() =>
      formRef.current
        ?.querySelector<HTMLElement>(
          signingIn ? "[data-sign-in-methods] button" : '[aria-pressed="true"]',
        )
        ?.focus(),
    );
  }, [signingIn]);

  // Only this form shows it, so an answer that comes after it was closed leaves
  // another one alone.
  const tellOf =
    (report: OnDone): OnDone =>
    (result, imported) => {
      if (result.outcome === "refreshed") {
        const account = api.latest().find(({ id }) => id === result.accountId);
        const name = result.login ?? (account && nameOf(account)) ?? PLATFORM_LABEL[platform];
        setHere({ name, imported });
      }
      report(result, imported);
    };

  return (
    <section
      ref={formRef}
      tabIndex={-1}
      aria-labelledby={titleId}
      data-add-account={platform}
      data-add-step={signingIn ? "signIn" : "choose"}
      className="space-y-3 rounded-2xl border border-[var(--surface-edge)] bg-[var(--surface)] p-4 outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
    >
      <h2 id={titleId} className="text-title font-semibold text-zinc-900 dark:text-zinc-50">
        {t("accountAddFirst")}
      </h2>
      <Field label={t("accountAddPlatform")}>
        <Segmented<Platform>
          label={t("accountAddPlatform")}
          value={platform}
          disabled={signingIn}
          options={PLATFORMS.map((each) => ({ value: each, label: PLATFORM_LABEL[each] }))}
          onChange={(next) => {
            setPlatform(next);
            setCopied(DEFAULTS);
            setHere(undefined);
            deviceLogin.reset();
          }}
          itemAttribute="data-add-platform"
        />
      </Field>
      {copyable.length > 0 && !(signingIn && found) ? (
        <Field label={t("accountAddSettings")}>
          <div className="w-60 max-w-full min-w-0">
            <Dropdown
              label={t("accountAddSettings")}
              value={copySettingsFrom ?? DEFAULTS}
              disabled={signingIn}
              options={[
                { value: DEFAULTS, label: t("accountAddDefaults") },
                ...copyable.map((account) => ({
                  value: account.id,
                  label: t("accountAddCopy", nameOf(account)),
                })),
              ]}
              onChange={setCopied}
              attributes={{ "data-add-settings": "" }}
              className="rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-label leading-4 font-medium text-zinc-800 hover:border-zinc-300 focus-visible:border-[var(--accent-ring)] aria-expanded:border-zinc-400 data-[disabled]:opacity-60 data-[disabled]:hover:border-zinc-200 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:border-zinc-600 dark:data-[disabled]:hover:border-zinc-700"
            />
          </div>
        </Field>
      ) : null}
      {ofPlatform.length > 0 ? (
        <p
          data-add-warning
          className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-label leading-relaxed text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-300"
        >
          {t("accountAddWarning", PLATFORM_LABEL[platform])}
        </p>
      ) : null}
      {signingIn ? (
        <div className="border-t border-[var(--surface-edge)] pt-3">
          <SignInMethods
            api={api}
            target={target}
            deviceLogin={deviceLogin}
            codeOnly={waiting || added}
            onSubmit={submit}
          />
        </div>
      ) : (
        <NoticeLine notice={deviceOutcome(login, t, platform)} />
      )}
      {here ? (
        <div ref={hereRef} className="space-y-3">
          <p
            role="alert"
            data-add-already-here
            className="text-label leading-relaxed text-amber-700 dark:text-amber-400"
          >
            {t("accountAlreadyHere", here.name)}
            {/* The desktop app's own sign-in window is private. */}
            {DESKTOP_HOST_PROPERTY in window ? null : ` ${t("accountAlreadyHerePrivateWindow")}`}
          </p>
          {here.imported ? <ImportedNote platform={platform} /> : null}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {signingIn ? null : (
          <button
            type="button"
            data-add-sign-in
            className={PRIMARY_BUTTON}
            onClick={() => {
              setHere(undefined);
              deviceLogin.reset();
              setSigningIn(true);
            }}
          >
            {t(platform === "twitch" ? "signInToTwitch" : "signInToKick")}
          </button>
        )}
        {signingIn || closable ? (
          <button
            type="button"
            data-add-cancel
            aria-busy={cancelling}
            // Not `disabled`, which would take the focus from it.
            aria-disabled={cancelling}
            className={`${SECONDARY_BUTTON} aria-disabled:cursor-not-allowed aria-disabled:opacity-70`}
            onClick={() => void cancel()}
          >
            {cancelling ? (
              <LoaderCircle
                size={12}
                aria-hidden
                className="animate-spin motion-reduce:animate-none"
              />
            ) : null}
            {t("appDeviceLoginCancel")}
          </button>
        ) : null}
      </div>
    </section>
  );
}

function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {/* The control carries the same name itself. */}
      <span
        aria-hidden
        className="w-full shrink-0 text-label text-zinc-500 @[480px]:w-24 dark:text-zinc-400"
      >
        {label}
      </span>
      {children}
    </div>
  );
}
