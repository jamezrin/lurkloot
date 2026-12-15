import type React from "react";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { encode } from "uqr";
import {
  CircleCheck,
  ExternalLink,
  FileUp,
  KeyRound,
  LogOut,
  MonitorSmartphone,
  X,
} from "lucide-react";
import { accountStatusDisplay, cn, openHttpsLink, usePopupRuntime, useT } from "@lurkloot/ui";
import type { AccountsAnswer, AccountView, DeviceLoginView } from "@lurkloot/shared/controlPlane";
import type { Platform, PlatformAuthStatus } from "@lurkloot/shared/models";
import { ControlPlaneError, isControlPlaneError } from "./api";
import { isDeviceLoginFinished, type AuthApi, type SignInTarget } from "./auth";
import type { ViewedAccounts } from "./viewedAccount";
import {
  hasTwitchSignInWindow,
  onTwitchSignIn,
  SIGN_IN_WINDOW_FRAGMENT,
  type TwitchSignInResult,
} from "./desktopHost";
import type { Translate } from "./i18n";

// How often the Accounts view re-reads the masked status, and a device login
// while it waits for approval.
const ACCOUNTS_POLL_MS = 5000;
export const DEVICE_LOGIN_POLL_MS = 2000;

// A credentials file is a few hundred bytes. serve refuses a body over 64 KiB.
const MAX_CREDENTIALS_FILE_BYTES = 64 * 1024;

const PLATFORM_LABEL: Record<Platform, string> = { twitch: "Twitch", kick: "Kick" };

const CARD = "rounded-2xl border border-[var(--surface-edge)] bg-[var(--surface)] p-4";
export const PRIMARY_BUTTON =
  "inline-flex items-center justify-center gap-1.5 rounded-lg bg-[var(--ink)] px-3 py-1.5 text-label leading-4 font-semibold text-[var(--ink-contrast)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] disabled:opacity-40";
export const SECONDARY_BUTTON =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-label leading-4 font-semibold text-zinc-800 outline-none hover:bg-zinc-50 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] disabled:opacity-40 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800";
export const INPUT =
  "min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 font-mono text-label leading-4 text-zinc-900 outline-none placeholder:font-sans placeholder:text-zinc-400 focus:border-[var(--accent-ring)] dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100";

/** Describes a failed sign-in request by its typed code, never by echoing
 * anything the user pasted. `platform` is the one the request was for, so an
 * unreachable service is named rather than blaming both. */
export function describeAuthError(error: unknown, t: Translate, platform?: Platform): string {
  if (!isControlPlaneError(error)) return t("appErrorGeneric", "unknown");
  switch (error.code) {
    case "invalid_redirect":
    case "invalid_request":
      return t("appErrorInvalidRedirect");
    case "login_rejected":
      return platform === "kick"
        ? `${PLATFORM_LABEL[platform]}: ${t("authSignInRejected")}`
        : t("appErrorLoginRejected");
    case "login_cancelled":
      return t("appDeviceLoginCancelled");
    case "invalid_credentials_file":
      return t("appErrorCredentialsFileInvalid");
    case "credentials_file_lacks_platform":
      return platform
        ? t("appErrorCredentialsFileLacksPlatform", PLATFORM_LABEL[platform])
        : t("appErrorCredentialsFileInvalid");
    case "credentials_file_incomplete":
      return t("appErrorCredentialsFileIncomplete");
    case "upstream_unavailable":
      return platform
        ? t("appErrorPlatformUnavailable", PLATFORM_LABEL[platform])
        : t("appErrorUpstreamUnavailable");
    case "network_error":
      return t("appErrorNetwork");
    case "unauthorized":
      return t("appErrorUnauthorized");
    default:
      return t("appErrorGeneric", error.code);
  }
}

type Notice = { tone: "ok" | "error"; text: string };

/** What a platform's card shows: the account the app shows, and the sign-in in
 * progress for it. */
function cardOf(
  answer: AccountsAnswer,
  viewed: ViewedAccounts,
  platform: Platform,
): AccountView | undefined {
  const account = viewed.current(answer.accounts)[platform];
  return account?.placeholder
    ? { ...account, deviceLogin: answer.deviceLogins[platform] }
    : account;
}

// A card is of one account: a pasted address, a running sign-in and what was said
// about either must not pass to the next one. A placeholder already has the id
// its sign-in gives the account, so signing in keeps the card.
const cardKey = (platform: Platform, view: AccountView | undefined) =>
  `${platform}/${view?.id ?? ""}`;

// A sign-in on a card is for its account, or adds one where there is none.
function useSignInTarget(platform: Platform, view: AccountView | undefined): SignInTarget {
  const accountId = view?.placeholder ? undefined : view?.id;
  return useMemo(() => ({ platform, ...(accountId ? { accountId } : {}) }), [platform, accountId]);
}

/** The Accounts view: each platform's account with its masked sign-in status and the CLI's own
 * sign-in flows, over `lurkloot serve`'s sign-in routes. */
export function AccountsView({
  api,
  viewed,
}: {
  api: AuthApi;
  viewed: ViewedAccounts;
}): React.ReactElement {
  const t = useT();
  const [status, setStatus] = useState<AccountsAnswer | undefined>();
  const [loadError, setLoadError] = useState<string | undefined>();
  // Only the latest status read may land: a poll that started before a
  // sign-in or sign-out must not put the old status back.
  const requestSeq = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++requestSeq.current;
    try {
      const answer = await api.accounts();
      if (seq !== requestSeq.current) return;
      setStatus(answer);
      setLoadError(undefined);
    } catch (error) {
      if (seq !== requestSeq.current) return;
      setLoadError(describeAuthError(error, t));
    }
  }, [api, t]);

  useEffect(() => {
    void refresh();
    const interval = setInterval(() => void refresh(), ACCOUNTS_POLL_MS);
    return () => clearInterval(interval);
  }, [refresh]);

  // Another account chosen while this is open has its own card.
  const [, choiceChanged] = useReducer((count: number) => count + 1, 0);
  useEffect(() => viewed.subscribe(choiceChanged), [viewed]);
  const twitch = status && cardOf(status, viewed, "twitch");
  const kick = status && cardOf(status, viewed, "kick");

  return (
    <section data-accounts className="space-y-3">
      <p className="max-w-[72ch] text-label leading-relaxed text-zinc-500 dark:text-zinc-400">
        {t("appAccountsIntro")}
      </p>
      {loadError ? (
        <p role="alert" className="text-label text-amber-700 dark:text-amber-400">
          {loadError}
        </p>
      ) : null}
      <div className="grid grid-cols-1 gap-3 @[900px]:grid-cols-2 @[900px]:items-start">
        <TwitchAccount
          key={cardKey("twitch", twitch)}
          api={api}
          view={twitch}
          onChanged={refresh}
        />
        <KickAccount key={cardKey("kick", kick)} api={api} view={kick} onChanged={refresh} />
      </div>
    </section>
  );
}

function AccountHeader({
  platform,
  view,
  status,
}: {
  platform: Platform;
  view?: AccountView;
  status?: PlatformAuthStatus;
}): React.ReactElement {
  const t = useT();
  const [labelKey, tone] = accountStatusDisplay(status);
  const source = view?.auth.credential.source;
  // serve keeps the name of who was signed in last, also once signed out.
  const login = source === "none" ? undefined : view?.login;
  return (
    <header className="space-y-2">
      {/* The name gives way to the source label, which takes a line of its own
          once the card is too narrow for both. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <div className="flex min-w-0 grow basis-48 items-center gap-2">
          <h2 className="font-display text-[15px] font-bold tracking-[-0.01em] text-zinc-900 dark:text-zinc-50">
            {PLATFORM_LABEL[platform]}
          </h2>
          {login ? (
            <span
              data-account-login
              title={login}
              className="min-w-0 truncate text-label text-zinc-600 dark:text-zinc-300"
            >
              {login}
            </span>
          ) : null}
          <span
            data-account-status={status ?? "loading"}
            className={cn(
              "shrink-0 rounded-full px-2 py-0.5 text-body font-semibold",
              tone === "ok" && "bg-[var(--ink)] text-[var(--ink-contrast)]",
              tone === "muted" && "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300",
              tone === "warning"
                && "bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300",
            )}
          >
            {t(labelKey)}
          </span>
        </div>
        {source && source !== "none" ? (
          <span className="text-body text-zinc-500 dark:text-zinc-400">
            {t(source === "environment" ? "appAccountSourceEnvironment" : "appAccountSourceStored")}
          </span>
        ) : null}
      </div>
      {source === "environment" ? <EnvironmentNote /> : null}
    </header>
  );
}

function EnvironmentNote(): React.ReactElement {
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

function NoticeLine({ notice }: { notice?: Notice }): React.ReactElement | null {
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

function SignOut({
  api,
  platform,
  view,
  onChanged,
}: {
  api: AuthApi;
  platform: Platform;
  view?: AccountView;
  onChanged(): void;
}): React.ReactElement | null {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>();
  const stored = view?.auth.credential.source === "stored";
  // What a sign-out said is over once the account is signed in again.
  const wasStored = useRef(stored);
  useEffect(() => {
    if (stored && !wasStored.current) setNotice(undefined);
    wasStored.current = stored;
  }, [stored]);
  if (!stored && !notice) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-[var(--surface-edge)] pt-3">
      {stored ? (
        <button
          type="button"
          data-account-logout={platform}
          disabled={busy}
          className={SECONDARY_BUTTON}
          onClick={async () => {
            setBusy(true);
            setNotice(undefined);
            try {
              const result = await api.logout(view.id);
              setNotice({
                tone: "ok",
                text: result.environmentOverride
                  ? t("appAccountSignedOutEnvironment")
                  : t(result.forgotten ? "appAccountSignedOutDone" : "appAccountNothingToForget"),
              });
            } catch (error) {
              setNotice({ tone: "error", text: describeAuthError(error, t, platform) });
            } finally {
              setBusy(false);
              // Also after a failure: the account may be gone.
              onChanged();
            }
          }}
        >
          <LogOut size={13} aria-hidden />
          {t("appAccountSignOut")}
        </button>
      ) : null}
      <NoticeLine notice={notice} />
    </div>
  );
}

function Method({
  icon: Icon,
  title,
  badge,
  description,
  children,
}: {
  icon: React.ComponentType<{ size?: number; className?: string }>;
  title: string;
  badge?: string;
  description: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="space-y-2.5 border-t border-[var(--surface-edge)] pt-3">
      <div className="flex items-start gap-2">
        <Icon size={15} className="mt-0.5 shrink-0 text-zinc-500" />
        <div className="min-w-0 space-y-0.5">
          <h3 className="flex items-center gap-1.5 text-title font-semibold text-zinc-900 dark:text-zinc-50">
            {title}
            {badge ? (
              <span className="rounded-full border border-zinc-300 px-1.5 text-meta font-semibold text-zinc-600 dark:border-zinc-700 dark:text-zinc-300">
                {badge}
              </span>
            ) : null}
          </h3>
          <p className="text-label leading-relaxed text-zinc-500 dark:text-zinc-400">
            {description}
          </p>
        </div>
      </div>
      <div className="space-y-2 ps-[23px]">{children}</div>
    </div>
  );
}

/** The status a card names. The engine only probes a platform that is on, so
 * for one that is off its last answer can predate a sign-in or sign-out made
 * here: what is saved decides then. `replaced` is the check whose rejected
 * sign-in this page has since replaced; its verdict no longer counts. */
function shownStatus({ auth }: AccountView, replaced: ReplacedCheck): PlatformAuthStatus {
  if (auth.credential.status === "unavailable") return "unavailable";
  if (auth.credential.source === "none") return "missing_credentials";
  const outdated =
    auth.status === "missing_credentials"
    || (auth.status === "invalid_credentials"
      && replaced !== undefined
      && replaced.checkedAt === auth.checkedAt);
  return outdated ? "healthy" : auth.status;
}

type ReplacedCheck = { checkedAt?: string } | undefined;

/** A platform's status and whether its card shows the sign-in it holds instead
 * of the ways to sign in. A check that could not run (no network) keeps the
 * sign-in; one the platform refused needs a new one. `onSignedIn` is for a
 * sign-in completed here. */
function useAccount(view: AccountView | undefined, onChanged: () => void) {
  const [replaced, setReplaced] = useState<ReplacedCheck>();
  const latest = useRef(view);
  latest.current = view;
  const onSignedIn = useCallback(() => {
    // Compared by the check's own time, not this page's clock: the next check,
    // whatever it says, is about the new sign-in.
    setReplaced({ checkedAt: latest.current?.auth.checkedAt });
    onChanged();
  }, [onChanged]);
  const status = view && shownStatus(view, replaced);
  const signedIn =
    view && view.auth.credential.source !== "none" && status !== "invalid_credentials";
  return { status, signedIn, onSignedIn };
}

/** What a card shows in place of the ways to sign in. */
function SignedIn({ text }: { text: string }): React.ReactElement {
  return (
    <p
      role="status"
      data-account-signed-in
      className="flex items-center gap-2 border-t border-[var(--surface-edge)] pt-3 text-label text-zinc-700 dark:text-zinc-200"
    >
      <CircleCheck size={15} aria-hidden className="shrink-0 text-emerald-500" />
      {text}
    </p>
  );
}

/** Whether a sign-in imported on this page is the one in use. The note about the
 * file outlives the import's own controls, which go once the account is signed
 * in, and ends with the sign-in. */
function useImported(signedIn: boolean | undefined) {
  const [imported, setImported] = useState(false);
  useEffect(() => {
    if (signedIn === false) setImported(false);
  }, [signedIn]);
  const onImported = useCallback(() => setImported(true), []);
  return { imported, onImported };
}

/** Signs in with the file the extension's Settings → Export credentials makes.
 * The file holds the sign-ins themselves: it is read when picked, sent once, and
 * never kept in React state or shown. */
function ImportCredentials({
  api,
  target,
  onImported,
  onSignedIn,
}: {
  api: AuthApi;
  target: SignInTarget;
  onImported(): void;
  onSignedIn(): void;
}): React.ReactElement {
  const t = useT();
  const { platform } = target;
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const importFile = async (file: File) => {
    setBusy(true);
    setError(undefined);
    try {
      await api.importCredentials(target, await readCredentialsFile(file));
      onImported();
      onSignedIn();
    } catch (failure) {
      setError(describeAuthError(failure, t, platform));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Method
      icon={FileUp}
      title={t("appImportCredentialsTitle")}
      description={t("appImportCredentialsDescription")}
    >
      <input
        ref={inputRef}
        type="file"
        accept=".json,application/json"
        hidden
        data-import-file={platform}
        onChange={(event) => {
          const file = event.target.files?.[0];
          // Cleared, so picking the same file again is a change too.
          event.target.value = "";
          if (file) void importFile(file);
        }}
      />
      <button
        type="button"
        data-import-open={platform}
        disabled={busy}
        className={SECONDARY_BUTTON}
        onClick={() => inputRef.current?.click()}
      >
        <FileUp size={12} aria-hidden />
        {t("appImportCredentialsChoose")}
      </button>
      <NoticeLine notice={error ? { tone: "error", text: error } : undefined} />
    </Method>
  );
}

async function readCredentialsFile(file: File): Promise<unknown> {
  try {
    if (file.size <= MAX_CREDENTIALS_FILE_BYTES) return JSON.parse(await file.text());
  } catch {
    // Not JSON, or not readable: the same answer as below. The parser's own
    // message would quote the file.
  }
  throw new ControlPlaneError(0, "invalid_credentials_file", "Not a credentials file");
}

/** The reminder that the picked file still holds a usable sign-in. */
function ImportedNote({ platform }: { platform: Platform }): React.ReactElement {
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

function TwitchAccount({
  api,
  view,
  onChanged,
}: {
  api: AuthApi;
  view?: AccountView;
  onChanged(): void;
}): React.ReactElement {
  const t = useT();
  // Who signed in on this page: serve says so only in the sign-in's answer.
  const [login, setLogin] = useState<string | undefined>();
  const target = useSignInTarget("twitch", view);
  const { status, signedIn, onSignedIn } = useAccount(view, onChanged);
  const { imported, onImported } = useImported(signedIn);
  useEffect(() => {
    if (signedIn === false) setLogin(undefined);
  }, [signedIn]);
  return (
    <article data-account="twitch" className={cn(CARD, "space-y-3")}>
      <AccountHeader platform="twitch" view={view} status={status} />
      {signedIn ? (
        <SignedIn
          text={login ? t("appTwitchBrowserLoginDoneAs", login) : t("appTwitchBrowserLoginDone")}
        />
      ) : null}
      {signedIn === false ? (
        <>
          <BrowserLogin api={api} target={target} onLogin={setLogin} onSignedIn={onSignedIn} />
          <Method
            icon={MonitorSmartphone}
            title={t("appTwitchDeviceLoginTitle")}
            description={t("appTwitchDeviceLoginDescription")}
          >
            <DeviceLoginFlow
              api={api}
              target={target}
              initial={view?.deviceLogin}
              onChanged={onSignedIn}
            />
          </Method>
          <ImportCredentials
            api={api}
            target={target}
            onImported={onImported}
            onSignedIn={onSignedIn}
          />
        </>
      ) : null}
      {imported ? <ImportedNote platform="twitch" /> : null}
      <SignOut api={api} platform="twitch" view={view} onChanged={onChanged} />
    </article>
  );
}

function KickAccount({
  api,
  view,
  onChanged,
}: {
  api: AuthApi;
  view?: AccountView;
  onChanged(): void;
}): React.ReactElement {
  const t = useT();
  const target = useSignInTarget("kick", view);
  const { status, signedIn, onSignedIn } = useAccount(view, onChanged);
  const { imported, onImported } = useImported(signedIn);
  return (
    <article data-account="kick" className={cn(CARD, "space-y-3")}>
      <AccountHeader platform="kick" view={view} status={status} />
      {signedIn ? <SignedIn text={t("appDeviceLoginApproved")} /> : null}
      {signedIn === false ? (
        <>
          <Method
            icon={MonitorSmartphone}
            title={t("appKickDeviceLoginTitle")}
            description={t("appKickDeviceLoginDescription")}
          >
            <DeviceLoginFlow
              api={api}
              target={target}
              initial={view?.deviceLogin}
              onChanged={onSignedIn}
              phoneOnly
            />
          </Method>
          <ImportCredentials
            api={api}
            target={target}
            onImported={onImported}
            onSignedIn={onSignedIn}
          />
        </>
      ) : null}
      {imported ? <ImportedNote platform="kick" /> : null}
      <SignOut api={api} platform="kick" view={view} onChanged={onChanged} />
    </article>
  );
}

/** Twitch's browser sign-in: open the link, sign in, paste back the address
 * Twitch ended on. The pasted address holds the token, so it leaves the input
 * as soon as it is sent, whatever the answer, and is never stored or shown.
 *
 * In the desktop app (#1026) the same link opens in a sign-in window of the
 * app's own, which reads the redirect and finishes the sign-in itself: there
 * is nothing to paste unless that window cannot read Twitch's answer. */
function BrowserLogin({
  api,
  target,
  onLogin,
  onSignedIn,
}: {
  api: AuthApi;
  target: SignInTarget;
  // The name serve gave for the account, if any.
  onLogin(login: string | undefined): void;
  onSignedIn(): void;
}): React.ReactElement {
  const t = useT();
  const { adapter } = usePopupRuntime();
  const inputRef = useRef<HTMLInputElement>(null);
  const signInWindow = useMemo(() => hasTwitchSignInWindow(), []);
  const [pasteFlow, setPasteFlow] = useState(!signInWindow);
  const [waiting, setWaiting] = useState(false);
  const [hasAddress, setHasAddress] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>();
  const [environmentOverride, setEnvironmentOverride] = useState(false);

  const signedIn = useCallback(
    (login: string | undefined, override: boolean) => {
      setEnvironmentOverride(override);
      onLogin(login);
      setNotice({
        tone: "ok",
        text: login ? t("appTwitchBrowserLoginDoneAs", login) : t("appTwitchBrowserLoginDone"),
      });
      onSignedIn();
    },
    [onLogin, onSignedIn, t],
  );

  useEffect(() => {
    if (!signInWindow) return undefined;
    return onTwitchSignIn((result: TwitchSignInResult) => {
      setWaiting(false);
      if (result.status === "signedIn") {
        signedIn(result.login, result.environmentOverride);
      } else if (result.status === "cancelled") {
        setNotice({ tone: "error", text: t("appTwitchSignInWindowCancelled") });
      } else if (
        result.error.code === "redirect_unreadable"
        || result.error.code === "redirect_unverified"
      ) {
        // The window could not read Twitch's answer, or got one that was not
        // for this sign-in: paste the address instead.
        setPasteFlow(true);
        setNotice({ tone: "error", text: t("appTwitchSignInWindowUnreadable") });
      } else {
        const { status, code, message } = result.error;
        setNotice({
          tone: "error",
          text: describeAuthError(new ControlPlaneError(status ?? 0, code, message), t, "twitch"),
        });
      }
    });
  }, [signInWindow, signedIn, t]);

  // The desktop app opens its sign-in window for the link marked with
  // SIGN_IN_WINDOW_FRAGMENT; the unmarked link of the paste steps goes to the
  // system browser, where the address can be copied.
  const openLink = async (inWindow: boolean) => {
    setNotice(undefined);
    try {
      const link = await api.browserLoginLink();
      openHttpsLink(
        inWindow ? `${link.authorizeUrl}#${SIGN_IN_WINDOW_FRAGMENT}` : link.authorizeUrl,
        adapter.openLink,
      );
      if (inWindow) setWaiting(true);
    } catch (error) {
      setNotice({ tone: "error", text: describeAuthError(error, t, "twitch") });
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const input = inputRef.current;
    if (!input) return;
    const address = input.value.trim();
    // Uncontrolled, and cleared before the request: the address never sits in
    // React state, and is gone from the page whatever the server answers.
    input.value = "";
    setHasAddress(false);
    if (!address) return;
    setBusy(true);
    setNotice(undefined);
    try {
      const result = await api.completeBrowserLogin(target, address);
      signedIn(result.login, result.environmentOverride);
    } catch (error) {
      setNotice({ tone: "error", text: describeAuthError(error, t, "twitch") });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Method
      icon={KeyRound}
      title={t("appTwitchBrowserLoginTitle")}
      badge={t("appRecommended")}
      description={t("appTwitchBrowserLoginDescription")}
    >
      {signInWindow ? (
        <div data-sign-in-window className="space-y-2 text-label leading-relaxed">
          <p className="text-zinc-600 dark:text-zinc-300">{t("appTwitchSignInWindowStep")}</p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-sign-in-window-open
              // Not disabled while waiting: asking again brings the open
              // sign-in window forward, and if a web view never opened one
              // there is still a way to try again.
              onClick={() => void openLink(true)}
              className={PRIMARY_BUTTON}
            >
              <KeyRound size={12} aria-hidden />
              {t("appTwitchSignInWindowOpen")}
            </button>
            {pasteFlow ? null : (
              <button
                type="button"
                data-browser-login-paste
                onClick={() => setPasteFlow(true)}
                className="text-label font-medium text-zinc-500 underline-offset-2 hover:underline dark:text-zinc-400"
              >
                {t("appTwitchSignInWindowPasteInstead")}
              </button>
            )}
          </div>
          {waiting ? (
            <p
              data-sign-in-window-waiting
              role="status"
              className="text-zinc-500 dark:text-zinc-400"
            >
              {t("appTwitchSignInWindowWaiting")}
            </p>
          ) : null}
        </div>
      ) : null}
      {pasteFlow ? pasteSteps() : null}
      <NoticeLine notice={notice} />
      {environmentOverride ? <EnvironmentNote /> : null}
    </Method>
  );

  function pasteSteps(): React.ReactElement {
    return (
      <>
        <ol className="list-decimal space-y-2 ps-4 text-label leading-relaxed text-zinc-600 marker:text-zinc-400 dark:text-zinc-300">
          <li>
            <span>{t("appTwitchBrowserLoginStepOpen")}</span>{" "}
            <button
              type="button"
              data-browser-login-open
              onClick={() => void openLink(false)}
              className={cn(SECONDARY_BUTTON, "ms-1 py-1")}
            >
              <ExternalLink size={12} aria-hidden />
              {t("appTwitchBrowserLoginOpen")}
            </button>
          </li>
          <li>{t("appTwitchBrowserLoginStepCopy", "https://www.twitch.tv/#access_token=…")}</li>
          <li>
            <form onSubmit={(event) => void submit(event)} className="mt-1 flex gap-2">
              <input
                ref={inputRef}
                data-browser-login-address
                // Masked: the address carries the Twitch token.
                type="password"
                name="twitch-redirect"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                aria-label={t("appTwitchBrowserLoginAddressLabel")}
                placeholder={t("appTwitchBrowserLoginAddressLabel")}
                onChange={(event) => setHasAddress(Boolean(event.target.value.trim()))}
                className={INPUT}
              />
              <button
                type="submit"
                data-browser-login-submit
                disabled={busy || !hasAddress}
                className={PRIMARY_BUTTON}
              >
                {t("appTwitchBrowserLoginSubmit")}
              </button>
            </form>
          </li>
        </ol>
        <details className="group rounded-lg border border-dashed border-zinc-200 px-3 py-2 text-label dark:border-zinc-700">
          <summary className="cursor-pointer font-semibold text-zinc-700 marker:text-zinc-400 dark:text-zinc-200">
            {t("appTwitchBrowserLoginFallbackTitle")}
          </summary>
          <p className="mt-1.5 leading-relaxed text-zinc-500 dark:text-zinc-400">
            {t("appTwitchBrowserLoginFallbackBody")}
          </p>
        </details>
      </>
    );
  }
}

/** Whether this screen has a touch input, where a link meant for a phone app
 * opens in that app. Any pointer, not the primary one: some Android phones
 * report a fine primary pointer. A touch laptop also gets the link, which
 * costs nothing beside the QR code. */
function isTouchScreen(): boolean {
  return typeof matchMedia === "function" && matchMedia("(any-pointer: coarse)").matches;
}

/** A QR code for a link, drawn dark on white whatever the theme so a phone
 * camera reads it. */
function QrCode({ value, label }: { value: string; label: string }): React.ReactElement {
  const path = useMemo(() => {
    const { data } = encode(value, { border: 2 });
    let d = "";
    data.forEach((row, y) => {
      row.forEach((on, x) => {
        if (on) d += `M${x} ${y}h1v1h-1z`;
      });
    });
    return { d, size: data.length };
  }, [value]);
  return (
    <svg
      data-device-login-qr
      role="img"
      aria-label={label}
      viewBox={`0 0 ${path.size} ${path.size}`}
      shapeRendering="crispEdges"
      className="size-36 shrink-0 rounded-lg bg-white"
    >
      <path d={path.d} fill="#000" />
    </svg>
  );
}

/** A device-code sign-in (Twitch) or TV link (Kick): show the link and code,
 * poll until the server says how it ended, and let the user cancel.
 * `phoneOnly` is for a link only a phone app opens (Kick's TV link has no
 * page on the desktop site): it is shown as a QR code, and offered as a link
 * only on a touch screen. */
export function DeviceLoginFlow({
  api,
  target,
  initial,
  onChanged,
  phoneOnly = false,
}: {
  api: AuthApi;
  target: SignInTarget;
  initial?: DeviceLoginView | null;
  onChanged(): void;
  phoneOnly?: boolean;
}): React.ReactElement {
  const t = useT();
  const { platform } = target;
  const { adapter } = usePopupRuntime();
  const [login, setLogin] = useState<DeviceLoginView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const adopted = useRef(false);
  // Bumped when a cancel goes through, so a poll sent before it cannot bring
  // the cancelled login back.
  const pollGeneration = useRef(0);

  // Pick up a login already running when the view opens (another tab, a
  // reload), but only once: later status polls must not undo a cancel.
  useEffect(() => {
    if (adopted.current || initial === undefined) return;
    adopted.current = true;
    if (initial && !isDeviceLoginFinished(initial)) setLogin(initial);
  }, [initial]);

  const pending = Boolean(login && !isDeviceLoginFinished(login));
  useEffect(() => {
    if (!pending) return;
    let cancelled = false;
    const interval = setInterval(() => {
      const generation = pollGeneration.current;
      void api.deviceLogin(target).then(
        (answer) => {
          if (cancelled || generation !== pollGeneration.current) return;
          setLogin(answer.deviceLogin);
          if (answer.deviceLogin?.status === "approved") onChanged();
        },
        () => undefined, // a missed poll is retried by the next one
      );
    }, DEVICE_LOGIN_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [api, onChanged, pending, target]);

  const start = async () => {
    setBusy(true);
    setError(undefined);
    try {
      setLogin((await api.startDeviceLogin(target)).deviceLogin);
    } catch (failure) {
      setError(describeAuthError(failure, t, platform));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    setBusy(true);
    try {
      const answer = await api.cancelDeviceLogin(target);
      pollGeneration.current += 1;
      setLogin(answer.deviceLogin);
    } catch (failure) {
      setError(describeAuthError(failure, t, platform));
    } finally {
      setBusy(false);
    }
  };

  const outcome = login ? deviceOutcome(login, t) : undefined;
  const offerLink = !phoneOnly || isTouchScreen();

  return (
    <div
      data-device-login={platform}
      data-device-login-status={login?.status ?? "idle"}
      className="space-y-2"
    >
      {pending && login?.verificationUrl && login.userCode ? (
        <div className="space-y-2 rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
          <div className="flex flex-wrap items-center gap-3">
            <div>
              <div className="text-meta font-medium text-zinc-500">{t("appDeviceLoginCode")}</div>
              <div
                data-device-login-code
                className="font-mono text-[20px] font-semibold tracking-[0.12em] text-zinc-900 dark:text-zinc-50"
              >
                {login.userCode}
              </div>
            </div>
            <div className="ms-auto flex gap-2">
              {offerLink ? (
                <button
                  type="button"
                  data-device-login-open
                  className={PRIMARY_BUTTON}
                  onClick={() => openHttpsLink(login.verificationUrl!, adapter.openLink)}
                >
                  <ExternalLink size={12} aria-hidden />
                  {t("appDeviceLoginOpen")}
                </button>
              ) : null}
              <button
                type="button"
                data-device-login-cancel
                disabled={busy}
                className={SECONDARY_BUTTON}
                onClick={() => void cancel()}
              >
                <X size={12} aria-hidden />
                {t("appDeviceLoginCancel")}
              </button>
            </div>
          </div>
          {phoneOnly ? (
            <div className="flex flex-wrap items-center gap-3">
              <QrCode value={login.verificationUrl} label={t("appDeviceLoginQrLabel")} />
              <p className="min-w-0 flex-1 text-label leading-relaxed text-zinc-600 dark:text-zinc-300">
                {t("appKickDeviceLoginScan")}
              </p>
            </div>
          ) : null}
          {offerLink ? (
            <a
              href={login.verificationUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="block truncate font-mono text-body text-zinc-500 underline decoration-dotted underline-offset-2 dark:text-zinc-400"
            >
              {login.verificationUrl}
            </a>
          ) : null}
          <p role="status" className="text-label text-zinc-500 dark:text-zinc-400">
            {t("appDeviceLoginWaiting")}
          </p>
        </div>
      ) : (
        <button
          type="button"
          data-device-login-start
          disabled={busy || pending}
          className={SECONDARY_BUTTON}
          onClick={() => void start()}
        >
          {t("appDeviceLoginStart")}
        </button>
      )}
      <NoticeLine notice={error ? { tone: "error", text: error } : outcome} />
    </div>
  );
}

function deviceOutcome(login: DeviceLoginView, t: Translate): Notice | undefined {
  switch (login.status) {
    case "approved":
      return { tone: "ok", text: t("appDeviceLoginApproved") };
    case "expired":
      return { tone: "error", text: t("appDeviceLoginExpired") };
    case "failed":
      return { tone: "error", text: t("appDeviceLoginFailed") };
    case "cancelled":
      return { tone: "ok", text: t("appDeviceLoginCancelled") };
    default:
      return undefined;
  }
}
