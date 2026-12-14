import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { encode } from "uqr";
import { ExternalLink, FileUp, KeyRound, MonitorSmartphone, X } from "lucide-react";
import { cn, openHttpsLink, usePopupRuntime, useT } from "@lurkloot/ui";
import type { DeviceLoginView } from "@lurkloot/shared/controlPlane";
import type { Platform } from "@lurkloot/shared/models";
import { ControlPlaneError } from "../api";
import type { AuthApi, SignInTarget } from "../auth";
import { hasTwitchSignInWindow, onTwitchSignIn, SIGN_IN_WINDOW_FRAGMENT } from "../desktopHost";
import { describeAuthError } from "../errors";
import { INPUT, PRIMARY_BUTTON, SECONDARY_BUTTON } from "../formStyles";
import type { Translate } from "../i18n";
import { type Notice, NoticeLine } from "./notices";
import { type DeviceLogin, type OnDone, useSignInFailure } from "./useDeviceLogin";

// A credentials file is a few hundred bytes. serve refuses a body over 64 KiB.
const MAX_CREDENTIALS_FILE_BYTES = 64 * 1024;

/** The ways to sign in to an account, or to add one. It shows what went wrong and
 * stays as it is then; what follows a sign-in is for what `onSubmit` returns. */
export function SignInMethods({
  api,
  target,
  deviceLogin,
  codeOnly = false,
  onSubmit,
}: {
  api: AuthApi;
  // The same object for as long as it is the same target.
  target: SignInTarget;
  deviceLogin: DeviceLogin;
  // Leaves out every way but the code.
  codeOnly?: boolean;
  // The user has started a sign-in, which may take minutes. Its end goes to what
  // this returns, so that each is told from the others.
  onSubmit(): OnDone;
}): React.ReactElement {
  const t = useT();
  const { platform, accountId } = target;
  const methods = { api, target, onSubmit };
  const [windowPending, setWindowPending] = useState(false);

  return (
    <div data-sign-in-methods={accountId ?? platform} className="space-y-3">
      {platform === "twitch" && (!codeOnly || windowPending) ? (
        <BrowserLogin
          {...methods}
          waiting={windowPending}
          setWaiting={setWindowPending}
          hidden={codeOnly}
        />
      ) : null}
      {windowPending && !codeOnly ? null : (
        <>
          <Method
            icon={MonitorSmartphone}
            title={t(platform === "kick" ? "appKickDeviceLoginTitle" : "appTwitchDeviceLoginTitle")}
            description={t(
              platform === "kick"
                ? "appKickDeviceLoginDescription"
                : "appTwitchDeviceLoginDescription",
            )}
          >
            <DeviceLoginFlow
              target={target}
              deviceLogin={deviceLogin}
              phoneOnly={platform === "kick"}
            />
          </Method>
          {codeOnly ? null : <ImportCredentials {...methods} />}
        </>
      )}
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
}: {
  api: AuthApi;
  target: SignInTarget;
  onSubmit(): OnDone;
}): React.ReactElement {
  const t = useT();
  const { platform } = target;
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>();
  const failed = useSignInFailure(api, target);

  const importFile = async (file: File) => {
    setBusy(true);
    setNotice(undefined);
    const finish = onSubmit();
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
  waiting,
  setWaiting,
  hidden,
}: {
  waiting: boolean;
  setWaiting: (value: boolean) => void;
  hidden: boolean;
  api: AuthApi;
  target: SignInTarget;
  onSubmit(): OnDone;
}): React.ReactElement | null {
  const t = useT();
  const { adapter } = usePopupRuntime();
  const inputRef = useRef<HTMLInputElement>(null);
  const signInWindow = useMemo(() => hasTwitchSignInWindow(), []);
  const [pasteFlow, setPasteFlow] = useState(!signInWindow);

  const [hasAddress, setHasAddress] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>();
  const failed = useSignInFailure(api, target);
  // Reopening this request focuses the same native window. Capture the target once,
  // even if the account we wanted to copy disappears during sign-in.
  const pending = useRef<{ id: string; finish: OnDone; url?: string } | undefined>(undefined);
  useEffect(
    () => () => {
      pending.current = undefined;
    },
    [],
  );

  useEffect(() => {
    if (!signInWindow) return undefined;
    return onTwitchSignIn((result, id) => {
      if (pending.current?.id !== id) return;
      const { finish } = pending.current;
      pending.current = undefined;
      setWaiting(false);
      if (result.status === "signedIn") {
        setNotice(undefined);
        const { status: _status, ...answer } = result;
        void api
          .accounts()
          .catch(() => {})
          .then(() => finish({ ...answer, platform: "twitch" }, false));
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
        setNotice(
          failed(new ControlPlaneError(status ?? 0, code, message, undefined, result.error.login)),
        );
      }
    });
  }, [api, failed, signInWindow, t, setWaiting]);

  // The desktop app opens its sign-in window for the link marked with
  // SIGN_IN_WINDOW_FRAGMENT; the unmarked link of the paste steps goes to the
  // system browser, where the address can be copied.
  const openLink = async (inWindow: boolean) => {
    setNotice(undefined);
    if (inWindow && pending.current) {
      if (pending.current.url) openHttpsLink(pending.current.url, adapter.openLink);
      return;
    }
    const request = inWindow
      ? { id: crypto.randomUUID().replaceAll("-", ""), finish: onSubmit() }
      : undefined;
    if (request) {
      pending.current = request;
      setWaiting(true);
    }
    try {
      const link = await api.browserLoginLink();
      if (!request) {
        openHttpsLink(link.authorizeUrl, adapter.openLink);
        return;
      }
      if (pending.current !== request) return;
      const copy = target.options?.copySettingsFrom;
      const destination = target.accountId
        ? `&account=${target.accountId}`
        : copy
          ? `&copy-from=${copy}`
          : "";
      const url = `${link.authorizeUrl}#${SIGN_IN_WINDOW_FRAGMENT}${destination}&request=${request.id}`;
      pending.current.url = url;
      openHttpsLink(url, adapter.openLink);
    } catch (error) {
      if (request && pending.current !== request) return;
      if (request) {
        pending.current = undefined;
        setWaiting(false);
      }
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
    const finish = onSubmit();
    try {
      finish(await api.completeBrowserLogin(target, address), false);
    } catch (error) {
      setNotice(failed(error));
    } finally {
      setBusy(false);
    }
  };

  if (hidden) return null;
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

/** A device-code sign-in (Twitch) or TV link (Kick): the link and code while it
 * waits, and how it ended.
 * `phoneOnly` is for a link only a phone app opens (Kick's TV link has no
 * page on the desktop site): it is shown as a QR code, and offered as a link
 * only on a touch screen. */
function DeviceLoginFlow({
  target: { platform, accountId },
  deviceLogin: { login, waiting, starting, cancelling, notice, start, cancel },
  phoneOnly,
}: {
  target: SignInTarget;
  deviceLogin: DeviceLogin;
  phoneOnly: boolean;
}): React.ReactElement {
  const t = useT();
  const { adapter } = usePopupRuntime();
  const offerLink = !phoneOnly || isTouchScreen();

  return (
    <div
      data-device-login={platform}
      data-device-login-status={login?.status ?? "idle"}
      className="space-y-2"
    >
      {waiting && login?.verificationUrl && login.userCode ? (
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
                disabled={cancelling}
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
              <p className="min-w-0 flex-1 basis-44 text-label leading-relaxed text-zinc-600 dark:text-zinc-300">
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
          disabled={starting || waiting}
          className={SECONDARY_BUTTON}
          onClick={() => void start()}
        >
          {t("appDeviceLoginStart")}
        </button>
      )}
      <NoticeLine notice={notice ?? deviceOutcome(login, t, platform, accountId)} />
    </div>
  );
}

/** How a device login ended. */
export function deviceOutcome(
  login: DeviceLoginView | null,
  t: Translate,
  platform: Platform,
  accountId?: string,
): Notice | undefined {
  // Somebody signed in, but no account was added: that is for whoever asked to say.
  if (accountId === undefined && login?.result?.outcome === "refreshed") return undefined;
  switch (login?.status) {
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
