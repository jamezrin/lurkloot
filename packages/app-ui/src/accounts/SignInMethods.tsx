import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { encode } from "uqr";
import { ExternalLink, FileUp, KeyRound, MonitorSmartphone, X } from "lucide-react";
import { cn, openHttpsLink, usePopupRuntime, useT } from "@lurkloot/ui";
import type {
  AccountView,
  AddAccountOptions,
  DeviceLoginView,
  SignInAnswer,
} from "@lurkloot/shared/controlPlane";
import type { Platform } from "@lurkloot/shared/models";
import { ControlPlaneError, isControlPlaneError } from "../api";
import { type AuthApi, isDeviceLoginFinished, type SignInTarget } from "../auth";
import {
  hasTwitchSignInWindow,
  onTwitchSignIn,
  SIGN_IN_WINDOW_FRAGMENT,
  type TwitchSignInResult,
} from "../desktopHost";
import { describeAuthError, isUnknownAccount } from "../errors";
import { INPUT, PRIMARY_BUTTON, SECONDARY_BUTTON } from "../formStyles";
import type { Translate } from "../i18n";
import { type Notice, NoticeLine } from "./notices";

// How often a device login is read while it waits for approval.
export const DEVICE_LOGIN_POLL_MS = 2000;

// A credentials file is a few hundred bytes. serve refuses a body over 64 KiB.
const MAX_CREDENTIALS_FILE_BYTES = 64 * 1024;

/** What a sign-in is for: an account, which accepts only its own user, or a new
 * one. */
export type SignInFor =
  | { kind: "account"; account: AccountView }
  | { kind: "add"; platform: Platform; options: AddAccountOptions };

/** `imported` says the sign-in came from a credentials file, which the user
 * should delete. */
export type OnDone = (result: SignInAnswer, imported: boolean) => void;

/** The ways to sign in to an account, or to add one. It shows what went wrong and
 * stays as it is then; what follows a sign-in is for `onDone`. */
export function SignInMethods({
  api,
  target: signInFor,
  pending,
  onSubmit,
  onDone,
}: {
  api: AuthApi;
  target: SignInFor;
  // The device login this one may have under way already.
  pending: DeviceLoginView | null;
  // The user has started one, which may take minutes. Its end goes to what this
  // returns instead of to `onDone`, so that each is told from the others.
  onSubmit?(): OnDone;
  onDone: OnDone;
}): React.ReactElement {
  const t = useT();
  const { platform } = signInFor.kind === "add" ? signInFor : signInFor.account;
  const accountId = signInFor.kind === "account" ? signInFor.account.id : undefined;
  const copySettingsFrom =
    signInFor.kind === "add" ? signInFor.options.copySettingsFrom : undefined;
  // The same one through each newer list, whose accounts are new objects, or a
  // device login would never be read: its interval starts over with the target.
  const target = useMemo<SignInTarget>(
    () =>
      accountId === undefined
        ? { platform, options: copySettingsFrom ? { copySettingsFrom } : {} }
        : { platform, accountId },
    [platform, accountId, copySettingsFrom],
  );
  const latestOnDone = useRef(onDone);
  latestOnDone.current = onDone;
  const done = useCallback<OnDone>((result, imported) => {
    latestOnDone.current(result, imported);
  }, []);
  const methods = { api, target, onSubmit, onDone: done };

  return (
    <div data-sign-in-methods={accountId ?? platform} className="space-y-3">
      {platform === "twitch" ? <BrowserLogin {...methods} /> : null}
      <Method
        icon={MonitorSmartphone}
        title={t(platform === "kick" ? "appKickDeviceLoginTitle" : "appTwitchDeviceLoginTitle")}
        description={t(
          platform === "kick" ? "appKickDeviceLoginDescription" : "appTwitchDeviceLoginDescription",
        )}
      >
        <DeviceLoginFlow {...methods} initial={pending} phoneOnly={platform === "kick"} />
      </Method>
      <ImportCredentials {...methods} />
    </div>
  );
}

/** What to show of a sign-in that failed. Nothing for an account that is gone:
 * the newer list, asked for here, takes it off the page. */
function useFailure(api: AuthApi, { platform, accountId, options }: SignInTarget) {
  const t = useT();
  const copies = options?.copySettingsFrom !== undefined;
  return useCallback(
    (error: unknown): Notice | undefined => {
      if (accountId !== undefined && isUnknownAccount(error)) {
        void api.accounts().catch(() => {});
        return undefined;
      }
      // The account to copy the settings from is gone, as the newer list says. It
      // has nothing to do with what was pasted.
      if (copies && isControlPlaneError(error) && error.code === "invalid_request") {
        void api.accounts().catch(() => {});
        return { tone: "error", text: t("appErrorGeneric", error.code) };
      }
      return { tone: "error", text: describeAuthError(error, t, platform) };
    },
    [accountId, api, copies, platform, t],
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
    <div className="space-y-2.5 border-[var(--surface-edge)] not-first:border-t not-first:pt-3">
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

/** Signs in with the file the extension's Settings → Export credentials makes.
 * The file holds the sign-ins themselves: it is read when picked, sent once, and
 * never kept in React state or shown. */
function ImportCredentials({
  api,
  target,
  onSubmit,
  onDone,
}: {
  api: AuthApi;
  target: SignInTarget;
  onSubmit?(): OnDone;
  onDone: OnDone;
}): React.ReactElement {
  const t = useT();
  const { platform } = target;
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>();
  const failed = useFailure(api, target);

  const importFile = async (file: File) => {
    setBusy(true);
    setNotice(undefined);
    const finish = onSubmit?.() ?? onDone;
    try {
      finish(await api.importCredentials(target, await readCredentialsFile(file)), true);
    } catch (error) {
      setNotice(failed(error));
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
      <NoticeLine notice={notice} />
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
  onSubmit,
  onDone,
}: {
  api: AuthApi;
  target: SignInTarget;
  onSubmit?(): OnDone;
  onDone: OnDone;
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
  const failed = useFailure(api, target);
  const { accountId } = target;
  // Where the end of the sign-in in the window goes.
  const finishWindow = useRef<OnDone | undefined>(undefined);
  // The accounts there were when the window was asked for. A newer list may have
  // the one it added before the window says so.
  const listedBefore = useRef<readonly AccountView[] | undefined>(undefined);

  // The window says who signed in, but not to which account: its sign-in is
  // serve's to place. The list tells, by the name.
  const windowSignedIn = useCallback(
    async (login: string | undefined, environmentOverride: boolean) => {
      const before = listedBefore.current ?? api.latest();
      const finish = finishWindow.current ?? onDone;
      await api.accounts().catch(() => {});
      const ofTwitch = api
        .latest()
        .filter(({ platform, placeholder }) => platform === "twitch" && !placeholder);
      const account =
        (login === undefined ? undefined : ofTwitch.find((each) => each.login === login))
        ?? ofTwitch.find(({ id }) => id === accountId)
        ?? ofTwitch.at(-1);
      if (!account) return;
      const known = before.some(({ id, placeholder }) => id === account.id && !placeholder);
      finish(
        {
          platform: "twitch",
          accountId: account.id,
          outcome: known ? "refreshed" : "added",
          environmentOverride,
          ...(login === undefined ? {} : { login }),
        },
        false,
      );
    },
    [accountId, api, onDone],
  );

  useEffect(() => {
    if (!signInWindow) return undefined;
    return onTwitchSignIn((result: TwitchSignInResult) => {
      setWaiting(false);
      if (result.status === "signedIn") {
        setNotice(undefined);
        void windowSignedIn(result.login, result.environmentOverride);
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
        setNotice(failed(new ControlPlaneError(status ?? 0, code, message)));
      }
    });
  }, [failed, signInWindow, t, windowSignedIn]);

  // The desktop app opens its sign-in window for the link marked with
  // SIGN_IN_WINDOW_FRAGMENT; the unmarked link of the paste steps goes to the
  // system browser, where the address can be copied.
  const openLink = async (inWindow: boolean) => {
    setNotice(undefined);
    if (inWindow) {
      finishWindow.current = onSubmit?.();
      listedBefore.current = api.latest();
    }
    try {
      const link = await api.browserLoginLink();
      openHttpsLink(
        inWindow ? `${link.authorizeUrl}#${SIGN_IN_WINDOW_FRAGMENT}` : link.authorizeUrl,
        adapter.openLink,
      );
      if (inWindow) setWaiting(true);
    } catch (error) {
      setNotice(failed(error));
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
    const finish = onSubmit?.() ?? onDone;
    try {
      finish(await api.completeBrowserLogin(target, address), false);
    } catch (error) {
      setNotice(failed(error));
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
          <li className="wrap-anywhere">
            {t("appTwitchBrowserLoginStepCopy", "https://www.twitch.tv/#access_token=…")}
          </li>
          <li>
            <form onSubmit={(event) => void submit(event)} className="mt-1 flex flex-wrap gap-2">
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
                className={cn(INPUT, "basis-44")}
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
  onSubmit,
  onDone,
  phoneOnly = false,
}: {
  api: AuthApi;
  target: SignInTarget;
  // The newest one known, whoever started it.
  initial?: DeviceLoginView | null;
  onSubmit?(): OnDone;
  onDone: OnDone;
  phoneOnly?: boolean;
}): React.ReactElement {
  const t = useT();
  const { platform } = target;
  const { adapter } = usePopupRuntime();
  const [login, setLogin] = useState<DeviceLoginView | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>();
  const failed = useFailure(api, target);
  // When the newest login shown here was started, which tells it from others.
  const newest = useRef(Number.NEGATIVE_INFINITY);
  // Bumped with each login shown, so a poll sent before cannot bring back an
  // older one, or one that was cancelled.
  const pollGeneration = useRef(0);
  // Where the end of the one started here goes.
  const finish = useRef<OnDone | undefined>(undefined);
  const show = useCallback((next: DeviceLoginView | null) => {
    pollGeneration.current += 1;
    if (next) newest.current = Date.parse(next.startedAt);
    setLogin(next);
  }, []);

  // Pick up one that is running already: started in another tab, before a reload,
  // or here just before the row was closed. Only a newer one than any shown: the
  // list may still have what was cancelled here as pending.
  useEffect(() => {
    if (!initial || isDeviceLoginFinished(initial)) return;
    if (Date.parse(initial.startedAt) <= newest.current) return;
    finish.current = undefined;
    show(initial);
  }, [initial, show]);

  const pending = Boolean(login && !isDeviceLoginFinished(login));
  useEffect(() => {
    if (!pending) return;
    let cancelled = false;
    const interval = setInterval(() => {
      const generation = pollGeneration.current;
      void api.deviceLogin(target).then(
        (answer) => {
          if (cancelled || generation !== pollGeneration.current) return;
          show(answer.deviceLogin);
          if (answer.deviceLogin?.result)
            (finish.current ?? onDone)(answer.deviceLogin.result, false);
        },
        // Only a missed poll, which the next one makes up for, unless the account
        // is gone.
        (error: unknown) => {
          if (!cancelled && isUnknownAccount(error)) setNotice(failed(error));
        },
      );
    }, DEVICE_LOGIN_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [api, failed, onDone, pending, show, target]);

  const start = async () => {
    setBusy(true);
    setNotice(undefined);
    const submitted = onSubmit?.();
    try {
      show((await api.startDeviceLogin(target)).deviceLogin);
      finish.current = submitted;
    } catch (error) {
      setNotice(failed(error));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    setBusy(true);
    try {
      const { deviceLogin } = await api.cancelDeviceLogin(target);
      show(deviceLogin);
      // It was approved before that.
      if (deviceLogin?.result) (finish.current ?? onDone)(deviceLogin.result, false);
    } catch (error) {
      setNotice(failed(error));
    } finally {
      setBusy(false);
    }
  };

  // Somebody signed in, but no account was added: that is for whoever asked to say.
  const addedNobody = target.accountId === undefined && login?.result?.outcome === "refreshed";
  const outcome = login && !addedNobody ? deviceOutcome(login, t, platform) : undefined;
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
      <NoticeLine notice={notice ?? outcome} />
    </div>
  );
}

function deviceOutcome(
  login: DeviceLoginView,
  t: Translate,
  platform: Platform,
): Notice | undefined {
  switch (login.status) {
    case "approved":
      return { tone: "ok", text: t("appDeviceLoginApproved") };
    case "expired":
      return { tone: "error", text: t("appDeviceLoginExpired") };
    case "failed": {
      const { errorCode, error } = login;
      // Who signed in is what went wrong, not the code.
      const refused = errorCode === "other_user" || errorCode === "unknown_user";
      return {
        tone: "error",
        text: refused
          ? describeAuthError(
              new ControlPlaneError(0, errorCode, "", undefined, error?.login),
              t,
              platform,
            )
          : t("appDeviceLoginFailed"),
      };
    }
    case "cancelled":
      return { tone: "ok", text: t("appDeviceLoginCancelled") };
    default:
      return undefined;
  }
}
