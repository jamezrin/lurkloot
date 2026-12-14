import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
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
import { PageAlert } from "./notices";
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
  // Counts what the user has opened and closed, and what it was at when a sign-in
  // that adds an account was sent.
  const choices = useRef(0);
  const choicesAtSubmit = useRef<Record<Platform, number>>({ twitch: 0, kick: 0 });
  const choose = (next: OpenRow | undefined) => {
    choices.current += 1;
    setOpen(next);
  };
  useEffect(() => {
    if (asked === undefined) return;
    choices.current += 1;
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

  const sectionRef = useRef<HTMLElement>(null);
  // The row that went away with the focus in it, and the rows as of the last
  // time they were drawn.
  const focusLost = useRef<{ id: string; platform: Platform } | undefined>(undefined);
  const drawn = useRef<readonly AccountView[]>([]);
  useLayoutEffect(() => {
    const before = drawn.current;
    drawn.current = accountsByPlatform(accounts).flatMap((group) => group.accounts);
    const gone = focusLost.current;
    focusLost.current = undefined;
    if (!gone) return;
    const siblings = before.filter(({ platform }) => platform === gone.platform);
    const at = siblings.findIndex(({ id }) => id === gone.id);
    const heir = [...siblings.slice(at + 1), ...siblings.slice(0, at).reverse()].find(({ id }) =>
      find(id),
    );
    sectionRef.current
      ?.querySelector<HTMLElement>(
        heir
          ? `[data-account-row="${heir.id}"] [data-account-open]`
          : `[data-add-account="${gone.platform}"] button`,
      )
      ?.focus();
  });

  // `added` is the platform whose sign-in was to add an account.
  const onSignedIn = async (result: SignInAnswer, imported: boolean, added?: Platform) => {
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
    // The row of an account that was signed in to is open already, unless the user
    // has closed it. A new one opens only if nothing was opened or closed since, and
    // not over another sign-in or question.
    if (added && choices.current === choicesAtSubmit.current[added])
      setOpen((now) => (!now || now.panel === "details" ? { id, panel: "details" } : now));
  };

  return (
    <section ref={sectionRef} data-accounts className="space-y-4">
      <SwitchAll api={api} accounts={accounts} onDone={frame.accountsChanged} />
      <Leftovers api={api} />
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
                  onPanel={(panel) => choose(panel && { id: account.id, panel })}
                  onView={(view) => {
                    viewed.choose(account);
                    frame.openView(view);
                  }}
                  onSignedIn={(result, imported) => void onSignedIn(result, imported)}
                  onChanged={onChanged}
                  onFocusLost={() => {
                    focusLost.current = { id: account.id, platform };
                  }}
                />
              ))}
            </ul>
          ) : (
            <div data-add-account={platform} className={`${CARD} p-4`}>
              <SignInMethods
                api={api}
                target={{ kind: "add", platform, options: {} }}
                pending={deviceLogins[platform]}
                onSubmit={() => {
                  choicesAtSubmit.current[platform] = choices.current;
                }}
                onDone={(result, imported) => void onSignedIn(result, imported, platform)}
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

/** An account by its name and platform, where it has no row to stand in. */
const namedInFull = (account: AccountView, t: ReturnType<typeof useT>) =>
  `${accountName(accountEntry(account), t)} (${PLATFORM_LABEL[account.platform]})`;

/** Pauses every account, or resumes them once all are off. serve takes them one
 * by one, so this shows that it is working until serve has answered. The answer is
 * kept by `api`, so it is shown also when the page was closed meanwhile. */
function SwitchAll({
  api,
  accounts,
  onDone,
}: {
  api: AuthApi;
  accounts: readonly AccountView[];
  onDone(): void;
}): React.ReactElement | null {
  const t = useT();
  const last = useSyncExternalStore(api.subscribe, api.switchedAll);
  if (accounts.length === 0) return null;
  const busy = last?.busy === true;
  // One that repeats another cannot be switched.
  const anyOn = accounts.some(({ enabled, repeats }) => enabled && repeats === undefined);
  // The label stays while it works, whatever the accounts do meanwhile.
  const resume = busy ? last.enabled : !anyOn;
  // One that is gone since has nothing to try again.
  const failed = accounts.filter(({ id }) => last?.failed.includes(id));
  const failure =
    last?.error !== undefined
      ? describeAuthError(last.error, t)
      : failed.length > 0
        ? t("accountsSomeFailed", failed.map((account) => namedInFull(account, t)).join(", "))
        : undefined;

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
            if (!busy) void api.switchAll(resume).then(onDone);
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
        <PageAlert data-accounts-failed onDismiss={api.dismissSwitchedAll}>
          {failure}
        </PageAlert>
      ) : null}
    </>
  );
}

/** The removed accounts with data left behind, which have no row to say so. */
function Leftovers({ api }: { api: AuthApi }): React.ReactElement | null {
  const t = useT();
  const accounts = useSyncExternalStore(api.subscribe, api.leftovers);
  if (accounts.length === 0) return null;
  return (
    <PageAlert data-accounts-left onDismiss={api.dismissLeftovers}>
      {accounts.map((account) => (
        <p key={account.id}>
          {t("accountRemoveIncomplete", accountName(accountEntry(account), t))}
        </p>
      ))}
    </PageAlert>
  );
}
