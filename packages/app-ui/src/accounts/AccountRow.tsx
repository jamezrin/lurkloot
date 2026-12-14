import type React from "react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, CircleCheck, LogOut } from "lucide-react";
import {
  AccountAvatar,
  accountActivity,
  type AccountEntry,
  accountEntry,
  AccountName,
  accountName,
  AccountStatusLine,
  cn,
  RunSwitch,
  signInStatus,
  useT,
} from "@lurkloot/ui";
import type { AccountView } from "@lurkloot/shared/controlPlane";
import type { Platform } from "@lurkloot/shared/models";
import type { AuthApi } from "../auth";
import { describeAuthError, isUnknownAccount } from "../errors";
import { DANGER_BUTTON, PRIMARY_BUTTON, SECONDARY_BUTTON } from "../formStyles";
import type { Translate } from "../i18n";
import { PLATFORM_LABEL } from "../platformLabel";
import { EnvironmentNote, ImportedNote, type Notice, NoticeLine } from "./notices";
import { SignInMethods } from "./SignInMethods";
import { type OnDone, useDeviceLogin } from "./useDeviceLogin";

/** What an open row shows. */
export type RowPanel = "details" | "signIn" | "remove";

/** A sign-in that was completed on this page. */
export interface SignedInHere {
  login?: string;
  // It added the account.
  added: boolean;
  imported: boolean;
  // When the last check before it was made, whose verdict is of the old sign-in.
  replacedCheck?: string;
}

/** The account as this page knows it. serve tells the new sign-in apart from the
 * one it refused only once it has checked it, and never checks an account that is
 * off. The times compared are serve's own, not this page's clock. */
export function accountSeen(account: AccountView, signedIn: SignedInHere | undefined): AccountView {
  const { auth } = account;
  const outdated =
    signedIn !== undefined
    && auth.status === "invalid_credentials"
    && auth.checkedAt === signedIn.replacedCheck;
  return outdated ? { ...account, auth: { ...auth, status: "checking" } } : account;
}

/** Whether nothing but a sign-in gets the account to farm. */
export function needsSignIn(account: AccountView): boolean {
  const status = signInStatus(account);
  return (
    account.repeats === undefined
    && (status === "missing_credentials" || status === "invalid_credentials")
  );
}

/** One account: what it is doing, its switch or its sign-in, and what else can be
 * done with it once the row is opened. Everything here is for this account, and
 * one that turns out to be gone shows no error: the newer list has no row. */
export function AccountRow({
  api,
  account,
  accounts,
  signedIn,
  panel,
  onPanel,
  onView,
  onSignedIn,
  onChanged,
  onFocusLost,
}: {
  api: AuthApi;
  // As `accountSeen` has it.
  account: AccountView;
  accounts: readonly AccountView[];
  signedIn: SignedInHere | undefined;
  panel: RowPanel | undefined;
  onPanel(panel: RowPanel | undefined): void;
  onView(view: "queue" | "settings"): void;
  onSignedIn: OnDone;
  // Reads the list again, and never fails.
  onChanged(): Promise<void>;
  // The row goes away with the focus in it.
  onFocusLost(): void;
}): React.ReactElement {
  const t = useT();
  const bodyId = useId();
  const rowRef = useRef<HTMLLIElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>();
  const { source } = account.auth.credential;
  const stored = source === "stored";
  // What a sign-out said is over once the account is signed in again.
  const wasStored = useRef(stored);
  useEffect(() => {
    if (stored && !wasStored.current) setNotice(undefined);
    wasStored.current = stored;
  }, [stored]);

  // A browser takes the focus from a button that is disabled while it works, so
  // what had it then counts too.
  const workedWithFocus = useRef(false);
  const latestOnFocusLost = useRef(onFocusLost);
  latestOnFocusLost.current = onFocusLost;
  useLayoutEffect(() => {
    const row = rowRef.current;
    // Runs while the row is still in the page.
    return () => {
      const { activeElement, body } = document;
      if (row?.contains(activeElement) || (workedWithFocus.current && activeElement === body))
        latestOnFocusLost.current();
    };
  }, []);

  const entry = accountEntry(account, accounts);
  const name = accountName(entry, t);
  const { platform } = account;
  const askSignIn = needsSignIn(account);

  const change = async (
    work: () => Promise<Notice | undefined>,
    failure = (error: unknown) => describeAuthError(error, t, platform),
  ) => {
    workedWithFocus.current = Boolean(rowRef.current?.contains(document.activeElement));
    setBusy(true);
    setNotice(undefined);
    try {
      setNotice(await work());
    } catch (error) {
      if (!isUnknownAccount(error)) setNotice({ tone: "error", text: failure(error) });
    }
    // Also after a failure: the account may be gone.
    await onChanged();
    workedWithFocus.current = false;
    setBusy(false);
  };
  const show = (next: RowPanel | undefined) => {
    setNotice(undefined);
    onPanel(next);
  };

  return (
    <li ref={rowRef} data-account-row={account.id}>
      <div className="flex items-center gap-3 p-3">
        <button
          ref={toggleRef}
          type="button"
          data-account-open
          aria-expanded={panel !== undefined}
          aria-controls={bodyId}
          onClick={() => show(panel ? undefined : "details")}
          className="group flex min-w-0 flex-1 items-center gap-3 rounded-lg text-start outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
        >
          <AccountAvatar account={entry} />
          <span className="min-w-0 leading-tight">
            <AccountName account={entry} className="text-zinc-900 dark:text-zinc-50" />
            <AccountStatusLine
              account={entry}
              text={t(entry.status.labelKey, entry.status.labelArgs)}
              className={
                entry.status.tone === "warning"
                  ? "text-amber-700 dark:text-amber-400"
                  : "text-zinc-500 dark:text-zinc-400"
              }
            />
          </span>
          <ChevronDown
            size={14}
            aria-hidden
            className={cn(
              "ms-auto shrink-0 text-zinc-400 transition-transform group-hover:text-zinc-600 motion-reduce:transition-none dark:text-zinc-500 dark:group-hover:text-zinc-300",
              panel && "rotate-180",
            )}
          />
        </button>
        {account.repeats !== undefined ? null : askSignIn ? (
          <button
            type="button"
            data-account-sign-in
            // A list has one of these a row.
            aria-label={`${t("appSignInSubmit")}: ${name}`}
            aria-expanded={panel === "signIn"}
            aria-controls={bodyId}
            onClick={() => show(panel === "signIn" ? undefined : "signIn")}
            className={cn(PRIMARY_BUTTON, "shrink-0")}
          >
            {t("appSignInSubmit")}
          </button>
        ) : (
          <RunSwitch
            running={account.enabled}
            pending={busy}
            label={`${name}, ${PLATFORM_LABEL[platform]}`}
            onChange={(enabled) =>
              change(
                async () => {
                  await api.setEnabled(account, enabled);
                  return undefined;
                },
                () => t("accountsSomeFailed", name),
              )
            }
          />
        )}
      </div>
      <div id={bodyId} className="space-y-3 px-3 not-empty:pb-3 @[480px]:ps-14">
        {panel ? (
          <p
            data-account-detail
            className="max-w-[72ch] text-label leading-relaxed text-zinc-600 dark:text-zinc-300"
          >
            {detail(account, entry, t)}
          </p>
        ) : null}
        {panel && source === "environment" ? <EnvironmentNote /> : null}
        {panel && signedIn ? (
          <SignedInNote name={name} platform={platform} signedIn={signedIn} />
        ) : null}
        {panel === "signIn" ? (
          <RowSignIn api={api} account={account} onSignedIn={onSignedIn} />
        ) : null}
        {panel === "details" ? (
          <Actions
            account={account}
            busy={busy}
            onView={onView}
            onSignOut={() =>
              void change(async () => {
                const { environmentOverride, forgotten } = await api.logout(account.id);
                return {
                  tone: "ok",
                  text: environmentOverride
                    ? t("appAccountSignedOutEnvironment")
                    : t(forgotten ? "appAccountSignedOutDone" : "appAccountNothingToForget"),
                };
              })
            }
            onRemove={() => show("remove")}
          />
        ) : null}
        {panel === "remove" ? (
          <RemoveConfirmation
            name={name}
            busy={busy}
            onConfirm={() =>
              void change(async () => {
                await api.remove(account.id);
                return undefined;
              })
            }
            onCancel={() => {
              show("details");
              // The button that had the focus goes with the question.
              toggleRef.current?.focus();
            }}
          />
        ) : null}
        <NoticeLine notice={notice} />
      </div>
    </li>
  );
}

function RowSignIn({
  api,
  account: { id, platform, deviceLogin: listed },
  onSignedIn,
}: {
  api: AuthApi;
  account: AccountView;
  onSignedIn: OnDone;
}): React.ReactElement {
  // The same one through each newer list, whose accounts are new objects, or a
  // device login would never be read: its interval starts over with the target.
  const target = useMemo(() => ({ platform, accountId: id }), [platform, id]);
  const onSubmit = () => onSignedIn;
  const deviceLogin = useDeviceLogin({ api, target, listed, onSubmit });
  return <SignInMethods api={api} target={target} deviceLogin={deviceLogin} onSubmit={onSubmit} />;
}

function detail(account: AccountView, entry: AccountEntry, t: Translate): string {
  if (account.repeats !== undefined) return t("accountRepeatsDetail", entry.status.labelArgs);
  switch (signInStatus(account)) {
    case "invalid_credentials":
      return t("accountRejectedDetail", PLATFORM_LABEL[account.platform]);
    case "missing_credentials":
      return t("authSignInMissing");
    default:
      return accountActivity(account, t);
  }
}

function SignedInNote({
  name,
  platform,
  signedIn: { login, added, imported },
}: {
  name: string;
  platform: Platform;
  signedIn: SignedInHere;
}): React.ReactElement {
  const t = useT();
  const twitch = login ? t("appTwitchBrowserLoginDoneAs", login) : t("appTwitchBrowserLoginDone");
  const signedIn = platform === "twitch" ? twitch : t("appDeviceLoginApproved");
  return (
    <>
      <p
        role="status"
        data-account-signed-in
        className="flex items-center gap-2 text-label text-zinc-700 dark:text-zinc-200"
      >
        <CircleCheck size={15} aria-hidden className="shrink-0 text-emerald-500" />
        {added ? t("accountAdded", name) : signedIn}
      </p>
      {imported ? <ImportedNote platform={platform} /> : null}
    </>
  );
}

function Actions({
  account,
  busy,
  onView,
  onSignOut,
  onRemove,
}: {
  account: AccountView;
  busy: boolean;
  onView(view: "queue" | "settings"): void;
  onSignOut(): void;
  onRemove(): void;
}): React.ReactElement {
  const t = useT();
  const { source } = account.auth.credential;
  return (
    <div className="flex flex-wrap gap-2">
      {/* An account that repeats another has no engine to ask for either. */}
      {account.repeats === undefined ? (
        <>
          <button
            type="button"
            data-account-view="drops"
            className={SECONDARY_BUTTON}
            onClick={() => onView("queue")}
          >
            {t("accountViewDrops")}
          </button>
          <button
            type="button"
            data-account-view="settings"
            className={SECONDARY_BUTTON}
            onClick={() => onView("settings")}
          >
            {t("accountSettingsAction")}
          </button>
        </>
      ) : null}
      {source === "stored" ? (
        <button
          type="button"
          data-account-logout
          disabled={busy}
          className={SECONDARY_BUTTON}
          onClick={onSignOut}
        >
          <LogOut size={13} aria-hidden />
          {t("appAccountSignOut")}
        </button>
      ) : null}
      {/* The variable would bring it back. */}
      {source === "environment" ? null : (
        <button
          type="button"
          data-account-remove
          disabled={busy}
          className={DANGER_BUTTON}
          onClick={onRemove}
        >
          {t("accountRemove")}
        </button>
      )}
    </div>
  );
}

function RemoveConfirmation({
  name,
  busy,
  onConfirm,
  onCancel,
}: {
  name: string;
  busy: boolean;
  onConfirm(): void;
  onCancel(): void;
}): React.ReactElement {
  const t = useT();
  const textId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  // The button that asked is gone, and the safe answer comes first.
  useEffect(() => cancelRef.current?.focus(), []);
  return (
    <div
      role="alertdialog"
      aria-labelledby={textId}
      data-account-remove-confirm
      className="max-w-[72ch] space-y-2.5 rounded-xl border border-red-200 bg-red-50 p-3 dark:border-red-900 dark:bg-red-950/40"
    >
      <p id={textId} className="text-label leading-relaxed text-red-900 dark:text-red-200">
        {t("accountRemoveConfirm", name)}
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          data-account-remove-yes
          disabled={busy}
          className={DANGER_BUTTON}
          onClick={onConfirm}
        >
          {t("accountRemove")}
        </button>
        <button
          ref={cancelRef}
          type="button"
          data-account-remove-cancel
          disabled={busy}
          className={SECONDARY_BUTTON}
          onClick={onCancel}
        >
          {t("appDeviceLoginCancel")}
        </button>
      </div>
    </div>
  );
}
