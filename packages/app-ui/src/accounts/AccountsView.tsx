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
import { type Platform, PLATFORMS } from "@lurkloot/shared/models";
import { type AuthApi, isDeviceLoginFinished } from "../auth";
import { describeAuthError } from "../errors";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../formStyles";
import { PLATFORM_LABEL } from "../platformLabel";
import type { ViewedAccounts } from "../viewedAccount";
import {
  AccountRow,
  accountSeen,
  needsSignIn,
  type RowPanel,
  type SignedInHere,
} from "./AccountRow";
import { AddAccount } from "./AddAccount";
import { PageAlert } from "./notices";

const CARD = "rounded-2xl border border-[var(--surface-edge)] bg-[var(--surface)]";

/** The one row that is open. It goes by the account's id, never by the place in
 * the list, so a question about one account is never put to another. */
interface OpenRow {
  id: string;
  panel: RowPanel;
}

/** The open form that adds an account. Each is another one, so that the answer to
 * a sign-in finds only the form it was sent from. */
interface AddForm {
  key: number;
  platform: Platform;
  // It opens at its second step, for a device login that waits.
  signInAtOnce: boolean;
}

/** What the page is to open: a row, or the form that adds an account. */
export type Asked = { row: string } | "add";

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
  viewed: Pick<ViewedAccounts, "choose" | "shown" | "subscribe">;
  frame: PopupHostViewFrame;
  // Until `onAskedShown`.
  asked?: Asked;
  onAskedShown(): void;
}): React.ReactElement {
  const t = useT();
  const listed = useSyncExternalStore(api.subscribe, api.latest);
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
  // Counts what the user has opened and closed.
  const choices = useRef(0);
  const choose = (next: OpenRow | undefined) => {
    choices.current += 1;
    setOpen(next);
  };
  // Counts the accounts the user picked to look at, here or in the switcher.
  const picks = useRef(0);
  useEffect(
    () =>
      viewed.subscribe(() => {
        picks.current += 1;
      }),
    [viewed],
  );
  const shownId = () => viewed.shown(api.latest())?.id;

  const forms = useRef(0);
  const newForm = (): AddForm => {
    // The frame sends the user here to sign in to the platform on screen.
    const shown = viewed.shown(listed);
    const platform = shown?.placeholder
      ? shown.platform
      : PLATFORMS.find((each) => !accounts.some((account) => account.platform === each));
    forms.current += 1;
    return {
      key: forms.current,
      platform: platform ?? "twitch",
      signInAtOnce: false,
    };
  };
  const [form, setForm] = useState<AddForm | undefined>(() => {
    const [waiting] = PLATFORMS.flatMap((platform) => api.latestDeviceLogins()[platform] ?? [])
      .filter((login) => !isDeviceLoginFinished(login))
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    if (waiting) return { ...newForm(), platform: waiting.platform, signInAtOnce: true };
    return viewed.shown(listed)?.placeholder || accounts.length === 0 ? newForm() : undefined;
  });
  // Without an account there is nothing else to do here, so it is never closed then.
  if (!form && accounts.length === 0) setForm(newForm());
  const latestForm = useRef<AddForm | undefined>(undefined);
  useLayoutEffect(() => {
    latestForm.current = form;
    return () => {
      latestForm.current = undefined;
    };
  }, [form]);

  const sectionRef = useRef<HTMLElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  // Whether the form, or the button that opens it, gets the focus once it is drawn.
  const focusAdding = useRef(form !== undefined);
  const focusOnAdding = () =>
    // The platform choice of a form that was only just drawn does not know its place
    // in the group yet, and the first arrow key would then do nothing.
    queueMicrotask(() => {
      const adding = sectionRef.current?.querySelector<HTMLElement>("[data-add-account]");
      const choice = adding?.querySelector<HTMLElement>('[aria-pressed="true"]:not(:disabled)');
      // Not looked for in the page: the button may be drawn in the frame's header.
      (choice ?? adding ?? addButtonRef.current)?.focus();
    });
  const openForm = () => {
    if (form) {
      focusOnAdding();
      return;
    }
    focusAdding.current = true;
    setForm(newForm());
  };
  const latestOpenForm = useRef(openForm);
  latestOpenForm.current = openForm;
  useEffect(() => {
    if (asked === undefined) return;
    if (asked === "add") latestOpenForm.current();
    else {
      choices.current += 1;
      setOpen({ id: asked.row, panel: "details" });
    }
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

  // The row that went away with the focus in it, and the rows as of the last
  // time they were drawn.
  const focusLost = useRef<{ id: string; platform: Platform } | undefined>(undefined);
  const drawn = useRef<readonly AccountView[]>([]);
  useLayoutEffect(() => {
    const before = drawn.current;
    drawn.current = accountsByPlatform(accounts).flatMap((group) => group.accounts);
    const gone = focusLost.current;
    focusLost.current = undefined;
    const toAdding = focusAdding.current;
    focusAdding.current = false;
    if (!gone) {
      if (toAdding) focusOnAdding();
      return;
    }
    const siblings = before.filter(({ platform }) => platform === gone.platform);
    const at = siblings.findIndex(({ id }) => id === gone.id);
    const heir = [...siblings.slice(at + 1), ...siblings.slice(0, at).reverse()].find(({ id }) =>
      find(id),
    );
    if (heir)
      sectionRef.current
        ?.querySelector<HTMLElement>(`[data-account-row="${heir.id}"] [data-account-open]`)
        ?.focus();
    else focusOnAdding();
  });

  // `sentFrom` is what a sign-in that adds an account was sent from, so that it does
  // not undo what the user did since.
  const onSignedIn = async (
    result: SignInAnswer,
    imported: boolean,
    sentFrom?: { form: AddForm; choices: number; picks: number; shown: string | undefined },
  ) => {
    const { accountId: id, login, platform, outcome } = result;
    const replacedCheck = api.latest().find((account) => account.id === id)?.auth.checkedAt;
    await onChanged();
    const added = sentFrom !== undefined && outcome === "added";
    setSignedIn((before) => ({
      ...before,
      [id]: {
        added,
        imported,
        ...(login ? { login } : {}),
        ...(replacedCheck ? { replacedCheck } : {}),
      },
    }));
    // The row of an account that was signed in to is open already, unless the user
    // has closed it.
    if (!added) return;
    // The account on screen can also change by itself, once another is gone.
    const stillShown = picks.current === sentFrom.picks || shownId() === sentFrom.shown;
    const atIt = latestForm.current === sentFrom.form;
    if (atIt) setForm(undefined);
    if (!stillShown) return;
    if (atIt) viewed.choose({ id, platform });
    // Not over another sign-in or question either.
    if (choices.current === sentFrom.choices)
      setOpen((now) => (!now || now.panel === "details" ? { id, panel: "details" } : now));
  };

  return (
    <section ref={sectionRef} data-accounts className="space-y-4">
      {accounts.length > 0 ? (
        <ViewToolbar>
          <SwitchAll api={api} accounts={accounts} onDone={frame.accountsChanged} />
          <button
            ref={addButtonRef}
            type="button"
            data-accounts-add
            onClick={openForm}
            className={PRIMARY_BUTTON}
          >
            {t("accountAdd")}
          </button>
        </ViewToolbar>
      ) : null}
      <SwitchAllFailure api={api} accounts={accounts} />
      <Leftovers api={api} />
      {accounts.length === 0 ? (
        <p className="max-w-[72ch] text-label leading-relaxed text-zinc-500 dark:text-zinc-400">
          {t("appAccountsIntro")}
        </p>
      ) : null}
      {form ? (
        <AddAccount
          key={form.key}
          api={api}
          accounts={accounts}
          startOn={form.platform}
          signInAtOnce={form.signInAtOnce}
          closable={accounts.length > 0}
          onSubmit={() => {
            const sentFrom = {
              form,
              choices: choices.current,
              picks: picks.current,
              shown: shownId(),
            };
            return (result, imported) => void onSignedIn(result, imported, sentFrom);
          }}
          onCancel={() => {
            choices.current += 1;
            setForm(undefined);
          }}
          onFocusLost={() => {
            focusAdding.current = true;
          }}
        />
      ) : null}
      {accountsByPlatform(accounts)
        .filter((group) => group.accounts.length > 0)
        .map(({ platform, accounts: ofPlatform }) => (
          <PlatformSection key={platform} platform={platform}>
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
 * by one, so this shows that it is working until serve has answered. */
function SwitchAll({
  api,
  accounts,
  onDone,
}: {
  api: AuthApi;
  accounts: readonly AccountView[];
  onDone(): void;
}): React.ReactElement {
  const t = useT();
  const last = useSyncExternalStore(api.subscribe, api.switchedAll);
  const busy = last?.busy === true;
  // One that repeats another cannot be switched.
  const anyOn = accounts.some(({ enabled, repeats }) => enabled && repeats === undefined);
  // The label stays while it works, whatever the accounts do meanwhile.
  const resume = busy ? last.enabled : !anyOn;
  return (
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
        <LoaderCircle size={12} aria-hidden className="animate-spin motion-reduce:animate-none" />
      ) : null}
      {t(resume ? "accountsResumeAll" : "accountsPauseAll")}
    </button>
  );
}

/** What the last Pause all or Resume all could not do. It is kept by `api`, so it
 * is shown also when the page was closed meanwhile. */
function SwitchAllFailure({
  api,
  accounts,
}: {
  api: AuthApi;
  accounts: readonly AccountView[];
}): React.ReactElement | null {
  const t = useT();
  const last = useSyncExternalStore(api.subscribe, api.switchedAll);
  // One that is gone since has nothing to try again.
  const failed = accounts.filter(({ id }) => last?.failed.includes(id));
  if (accounts.length === 0 || (last?.error === undefined && failed.length === 0)) return null;
  return (
    <PageAlert data-accounts-failed onDismiss={api.dismissSwitchedAll}>
      {last?.error !== undefined
        ? describeAuthError(last.error, t)
        : t("accountsSomeFailed", failed.map((account) => namedInFull(account, t)).join(", "))}
    </PageAlert>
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
        <p key={account.id}>{t("accountRemoveIncomplete", namedInFull(account, t))}</p>
      ))}
    </PageAlert>
  );
}
