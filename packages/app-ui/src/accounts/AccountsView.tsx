import type React from "react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { LoaderCircle } from "lucide-react";
import {
  accountEntry,
  accountName,
  accountsByPlatform,
  type PopupHostViewFrame,
  useT,
  ViewToolbar,
} from "@lurkloot/ui";
import type { AccountView, SignInAnswer } from "@lurkloot/shared/controlPlane";
import type { Platform } from "@lurkloot/shared/models";
import { type AuthApi, isDeviceLoginFinished } from "../auth";
import { describeAuthError } from "../errors";
import { SECONDARY_BUTTON } from "../formStyles";
import { PLATFORM_LABEL } from "../platformLabel";
import type { ViewedAccounts } from "../viewedAccount";
import {
  AccountRow,
  accountSeen,
  needsSignIn,
  type RowPanel,
  type SignedInHere,
} from "./AccountRow";
import { SignInMethods } from "./SignInMethods";

const CARD = "rounded-2xl border border-[var(--surface-edge)] bg-[var(--surface)]";

/** The one row that is open. It goes by the account's id, never by the place in
 * the list, so a question about one account is never put to another. */
interface OpenRow {
  id: string;
  panel: RowPanel;
}

/** The app's Accounts page: each account, what it is doing, and what can be done
 * with it. It shows the list the app reads every few seconds, and asks for it
 * again only after a change. */
export function AccountsView({
  api,
  viewed,
  frame,
  asked,
  onAskedShown,
}: {
  api: AuthApi;
  viewed: Pick<ViewedAccounts, "choose">;
  frame: PopupHostViewFrame;
  // An account whose row is to be opened, until `onAskedShown`.
  asked?: string;
  onAskedShown(): void;
}): React.ReactElement {
  const t = useT();
  const listed = useSyncExternalStore(api.subscribe, api.latest);
  const deviceLogins = useSyncExternalStore(api.subscribe, api.latestDeviceLogins);
  const [signedIn, setSignedIn] = useState<Readonly<Record<string, SignedInHere>>>({});
  const accounts = listed
    .filter(({ placeholder }) => !placeholder)
    .map((account) => accountSeen(account, signedIn[account.id]));
  const find = (id: string | undefined) => accounts.find((account) => account.id === id);

  // A code that waits for approval is shown at once, as after a reload.
  const [open, setOpen] = useState<OpenRow | undefined>(() => {
    const waiting = accounts.find(
      (account) => needsSignIn(account) && !isDeviceLoginFinished(account.deviceLogin),
    );
    return waiting && { id: waiting.id, panel: "signIn" };
  });
  useEffect(() => {
    if (asked === undefined) return;
    setOpen({ id: asked, panel: "details" });
    onAskedShown();
  }, [asked, onAskedShown]);

  // Both are kept only while they apply. Else a row that is gone would still count
  // as open, and a later sign-out would bring back an old form or an old note.
  const openAccount = find(open?.id);
  if (open && !openAccount) setOpen(undefined);
  else if (openAccount && open?.panel === "signIn" && !needsSignIn(openAccount))
    setOpen({ id: openAccount.id, panel: "details" });
  const over = Object.keys(signedIn).filter((id) => {
    const account = find(id);
    return !account || needsSignIn(account);
  });
  if (over.length > 0)
    setSignedIn(Object.fromEntries(Object.entries(signedIn).filter(([id]) => !over.includes(id))));

  const onChanged = async () => {
    // The app says when the connection is lost, and reads the list again soon.
    await api.accounts().catch(() => {});
    frame.accountsChanged();
  };

  const onSignedIn = async (result: SignInAnswer, imported: boolean) => {
    const { accountId: id, login } = result;
    const replacedCheck = api.latest().find((account) => account.id === id)?.auth.checkedAt;
    await onChanged();
    setSignedIn((before) => ({
      ...before,
      [id]: {
        imported,
        ...(login ? { login } : {}),
        ...(replacedCheck ? { replacedCheck } : {}),
      },
    }));
    // The user may be at another account by now.
    setOpen((now) =>
      !now || now.id === id || now.panel === "details" ? { id, panel: "details" } : now,
    );
  };

  return (
    <section data-accounts className="space-y-4">
      <SwitchAll api={api} accounts={accounts} onChanged={onChanged} />
      {accounts.length === 0 ? (
        <p className="max-w-[72ch] text-label leading-relaxed text-zinc-500 dark:text-zinc-400">
          {t("appAccountsIntro")}
        </p>
      ) : null}
      {accountsByPlatform(accounts).map(({ platform, accounts: ofPlatform }) => (
        <PlatformSection key={platform} platform={platform}>
          {ofPlatform.length > 0 ? (
            <ul className={`${CARD} divide-y divide-[var(--surface-edge)]`}>
              {ofPlatform.map((account) => (
                <AccountRow
                  key={account.id}
                  api={api}
                  account={account}
                  accounts={accounts}
                  signedIn={signedIn[account.id]}
                  panel={open?.id === account.id ? open.panel : undefined}
                  onPanel={(panel) => setOpen(panel && { id: account.id, panel })}
                  onView={(view) => {
                    viewed.choose(account);
                    frame.openView(view);
                  }}
                  onSignedIn={(result, imported) => void onSignedIn(result, imported)}
                  onChanged={onChanged}
                />
              ))}
            </ul>
          ) : (
            <div data-add-account={platform} className={`${CARD} p-4`}>
              <SignInMethods
                api={api}
                target={{ kind: "add", platform, options: {} }}
                pending={deviceLogins[platform]}
                onDone={(result, imported) => void onSignedIn(result, imported)}
              />
            </div>
          )}
        </PlatformSection>
      ))}
    </section>
  );
}

function PlatformSection({
  platform,
  children,
}: {
  platform: Platform;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <section data-account-platform={platform} className="space-y-2">
      <h2 className="text-label font-semibold text-zinc-500 dark:text-zinc-400">
        {PLATFORM_LABEL[platform]}
      </h2>
      {children}
    </section>
  );
}

/** Pauses every account, or resumes them once all are off. serve takes them one
 * by one, so this shows that it is working until serve has answered. */
function SwitchAll({
  api,
  accounts,
  onChanged,
}: {
  api: AuthApi;
  accounts: readonly AccountView[];
  onChanged(): Promise<void>;
}): React.ReactElement | null {
  const t = useT();
  const switching = useSyncExternalStore(api.subscribe, api.switchingAll);
  const [reading, setReading] = useState<boolean | undefined>();
  const [failure, setFailure] = useState<string | undefined>();
  if (accounts.length === 0) return null;
  // Until the list says how they ended, so the label does not go back and forth.
  const to = switching ?? reading;
  const busy = to !== undefined;
  // One that repeats another cannot be switched.
  const anyOn = accounts.some(({ enabled, repeats }) => enabled && repeats === undefined);
  const resume = to ?? !anyOn;

  const press = async () => {
    setFailure(undefined);
    setReading(resume);
    let failed: readonly string[] = [];
    try {
      ({ failed } = await api.switchAll(resume));
    } catch (error) {
      setFailure(describeAuthError(error, t));
    }
    await onChanged();
    const named = failed.flatMap((id) => {
      const account = api.latest().find((each) => each.id === id);
      return account
        ? [`${accountName(accountEntry(account), t)} (${PLATFORM_LABEL[account.platform]})`]
        : [];
    });
    if (named.length > 0) setFailure(t("accountsSomeFailed", named.join(", ")));
    setReading(undefined);
  };

  return (
    <>
      <ViewToolbar>
        <button
          type="button"
          data-accounts-switch-all
          aria-busy={busy}
          // Not `disabled`, which would take the focus from it.
          aria-disabled={busy}
          onClick={() => {
            if (!busy) void press();
          }}
          className={`${SECONDARY_BUTTON} aria-disabled:cursor-not-allowed aria-disabled:opacity-70`}
        >
          {busy ? (
            <LoaderCircle
              size={12}
              aria-hidden
              className="animate-spin motion-reduce:animate-none"
            />
          ) : null}
          {t(resume ? "accountsResumeAll" : "accountsPauseAll")}
        </button>
      </ViewToolbar>
      {failure ? (
        <p
          role="alert"
          data-accounts-failed
          className="text-label text-amber-700 dark:text-amber-400"
        >
          {failure}
        </p>
      ) : null}
    </>
  );
}
