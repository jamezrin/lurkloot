import type React from "react";
import { useEffect, useRef, useState } from "react";
import { LogOut } from "lucide-react";
import { useT } from "@lurkloot/ui";
import type { WebLoginStatus } from "@lurkloot/shared/controlPlane";
import { MAX_WEB_PASSWORD_LENGTH, MIN_WEB_PASSWORD_LENGTH } from "@lurkloot/shared/webLogin";
import { type ControlPlaneClient, isControlPlaneError } from "./api";
import { CARD, INPUT, PRIMARY_BUTTON, SECONDARY_BUTTON } from "./accounts";
import type { Translate } from "./i18n";
import type { TokenRequest } from "./tokenPrompt";
import type { WebLoginApi, WebLoginResult } from "./webLogin";

// The page that lets a browser in: the password once one is set, the access
// token once to set the first password, or the token alone where serve has no
// sign-in (an older serve, or no place to keep a password).

type Mode = "loading" | "password" | "setup" | "token";

const FIELD = `${INPUT} w-full font-sans`;

// A password manager files a password under a user name; there is one user.
const USERNAME = "lurkloot";

function passwordProblem(t: Translate, password: string, confirm?: string): string | undefined {
  if (password.length < MIN_WEB_PASSWORD_LENGTH || password.length > MAX_WEB_PASSWORD_LENGTH)
    return t("appPasswordLength", [
      String(MIN_WEB_PASSWORD_LENGTH),
      String(MAX_WEB_PASSWORD_LENGTH),
    ]);
  if (confirm !== undefined && confirm !== password) return t("appPasswordMismatch");
  return undefined;
}

/** What a refused sign-in request says, by its code. */
function describeRefusal(
  t: Translate,
  result: Extract<WebLoginResult, { ok: false }> | { code: string; retryAfterSeconds?: number },
): string {
  switch (result.code) {
    case "wrong_password":
      return t("appSignInWrongPassword");
    case "too_many_attempts":
      return t("appSignInTooManyAttempts", String(result.retryAfterSeconds ?? 30));
    case "invalid_password":
      return t("appPasswordLength", [
        String(MIN_WEB_PASSWORD_LENGTH),
        String(MAX_WEB_PASSWORD_LENGTH),
      ]);
    case "unauthorized":
      return t("appTokenRejected");
    case "network_error":
      return t("appErrorNetwork");
    default:
      return t("appErrorGeneric", result.code);
  }
}

export function SignInDialog({
  request,
  api,
  t,
}: {
  request: TokenRequest;
  api: WebLoginApi;
  t: Translate;
}): React.ReactElement {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<Mode>("loading");
  const [status, setStatus] = useState<WebLoginStatus | undefined>();
  const [error, setError] = useState<string | undefined>(
    request.reason === "rejected" ? t("appTokenRejected") : undefined,
  );
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal?.();
  }, []);

  useEffect(() => {
    let current = true;
    void api.status().then((next) => {
      if (!current) return;
      setStatus(next);
      setMode(!next.available ? "token" : next.passwordSet ? "password" : "setup");
    });
    return () => {
      current = false;
    };
  }, [api]);

  const show = (next: Mode) => {
    setError(undefined);
    setMode(next);
  };

  const run = async (task: () => Promise<WebLoginResult>) => {
    setBusy(true);
    setError(undefined);
    const result = await task();
    setBusy(false);
    if (result.ok) {
      request.submit({});
      return;
    }
    // Another browser set the first password meanwhile: sign in with it.
    if (result.code === "password_already_set") {
      setMode("password");
      return;
    }
    setError(describeRefusal(t, result));
  };

  const field = (form: HTMLFormElement, name: string): string => {
    const input = form.elements.namedItem(name);
    return input instanceof HTMLInputElement ? input.value : "";
  };

  const title =
    mode === "password"
      ? t("appSignInTitle")
      : mode === "setup"
        ? t("appSetupTitle")
        : t("appTokenTitle");

  return (
    <dialog
      ref={dialogRef}
      data-sign-in={mode}
      aria-labelledby="sign-in-title"
      onCancel={(event) => event.preventDefault()}
      className="m-auto w-[min(26rem,calc(100vw-2rem))] rounded-2xl border border-zinc-200 bg-white p-5 text-zinc-800 shadow-2xl backdrop:bg-black/50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100"
    >
      <h2 id="sign-in-title" className="mb-3 font-display text-base font-bold">
        {title}
      </h2>
      {mode === "loading" ? (
        <p className="text-label text-zinc-500">{t("appConnecting")}</p>
      ) : (
        <form
          key={mode}
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            if (mode === "token") {
              const token = field(form, "token").trim();
              if (token) request.submit({ token });
              return;
            }
            const password = field(form, "password");
            if (mode === "password") {
              void run(() => api.signIn(password));
              return;
            }
            const token = field(form, "token").trim();
            const problem = passwordProblem(t, password, field(form, "confirm"));
            if (problem) {
              setError(problem);
              return;
            }
            void run(() => api.setUp(token, password));
          }}
        >
          <p className="text-label leading-relaxed text-zinc-500 dark:text-zinc-400">
            {mode === "password"
              ? t("appSignInBody")
              : mode === "setup"
                ? t("appSetupBody")
                : t("appTokenBody")}
          </p>
          {mode === "password" || mode === "setup" ? (
            <input
              type="text"
              name="username"
              autoComplete="username"
              value={USERNAME}
              readOnly
              hidden
            />
          ) : null}
          {mode === "token" || mode === "setup" ? (
            <input
              name="token"
              data-token-input
              type="password"
              autoComplete="off"
              required
              aria-label={t("appTokenLabel")}
              placeholder={t("appTokenLabel")}
              className={`${INPUT} w-full`}
              autoFocus
            />
          ) : null}
          {mode === "password" || mode === "setup" ? (
            <input
              name="password"
              data-password-input
              type="password"
              autoComplete={mode === "setup" ? "new-password" : "current-password"}
              required
              aria-label={mode === "setup" ? t("appNewPasswordLabel") : t("appPasswordLabel")}
              placeholder={mode === "setup" ? t("appNewPasswordLabel") : t("appPasswordLabel")}
              className={FIELD}
              autoFocus={mode === "password"}
            />
          ) : null}
          {mode === "setup" ? (
            <input
              name="confirm"
              data-confirm-input
              type="password"
              autoComplete="new-password"
              required
              aria-label={t("appConfirmPasswordLabel")}
              placeholder={t("appConfirmPasswordLabel")}
              className={FIELD}
            />
          ) : null}
          {error ? (
            <p
              role="alert"
              data-sign-in-error
              className="text-label text-amber-700 dark:text-amber-400"
            >
              {error}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            {mode === "password" ? (
              <button
                type="button"
                data-use-token
                onClick={() => show("token")}
                className="text-label text-zinc-500 underline-offset-2 hover:underline"
              >
                {t("appSignInUseToken")}
              </button>
            ) : mode === "token" && status?.available ? (
              <button
                type="button"
                data-use-password
                onClick={() => show(status.passwordSet ? "password" : "setup")}
                className="text-label text-zinc-500 underline-offset-2 hover:underline"
              >
                {status.passwordSet ? t("appSignInUsePassword") : t("appSetupTitle")}
              </button>
            ) : (
              <span />
            )}
            <button type="submit" data-sign-in-submit disabled={busy} className={PRIMARY_BUTTON}>
              {mode === "password"
                ? t("appSignInSubmit")
                : mode === "setup"
                  ? t("appSetupSubmit")
                  : t("appTokenSubmit")}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}

/** The Accounts page's card for this page's own sign-in: change or create
 * the password, and sign this browser out. Not shown in the desktop app,
 * whose window is let in by the token it was launched with. */
export function WebSignInCard({
  api,
  client,
  onSignOut,
}: {
  api: WebLoginApi;
  client: ControlPlaneClient;
  onSignOut(): void;
}): React.ReactElement | null {
  const t = useT();
  const [status, setStatus] = useState<WebLoginStatus | undefined>();
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | undefined>();
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    let current = true;
    void api.status().then((next) => {
      if (current) setStatus(next);
    });
    return () => {
      current = false;
    };
  }, [api]);

  if (!status?.available) return null;
  const { passwordSet } = status;

  const value = (name: string): string => {
    const input = formRef.current?.elements.namedItem(name);
    return input instanceof HTMLInputElement ? input.value : "";
  };

  const save = async () => {
    const password = value("password");
    const problem = passwordProblem(t, password, value("confirm"));
    if (problem) {
      setNotice({ tone: "error", text: problem });
      return;
    }
    setBusy(true);
    setNotice(undefined);
    try {
      if (passwordSet)
        await client.request("POST", "/v1/login/password", { current: value("current"), password });
      else await client.request("POST", "/v1/login/setup", { password });
      formRef.current?.reset();
      setStatus({ ...status, passwordSet: true });
      setNotice({
        tone: "ok",
        text: passwordSet ? t("appPasswordChanged") : t("appPasswordCreated"),
      });
    } catch (error) {
      setNotice({
        tone: "error",
        text: describeRefusal(t, {
          code: isControlPlaneError(error) ? error.code : "unknown",
        }),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section data-web-sign-in className={`${CARD} space-y-3`}>
      <header className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="font-display text-[15px] font-bold tracking-[-0.01em] text-zinc-900 dark:text-zinc-50">
            {t("appWebSignInTitle")}
          </h2>
          <p className="max-w-[60ch] text-label leading-relaxed text-zinc-500 dark:text-zinc-400">
            {passwordSet ? t("appWebSignInBody") : t("appWebSignInNoPassword")}
          </p>
        </div>
        <button type="button" data-web-sign-out onClick={onSignOut} className={SECONDARY_BUTTON}>
          <LogOut size={14} />
          {t("appWebSignOut")}
        </button>
      </header>
      <form
        ref={formRef}
        className="grid gap-2 @[560px]:grid-cols-[repeat(auto-fit,minmax(10rem,1fr))_auto] @[560px]:items-center"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <input
          type="text"
          name="username"
          autoComplete="username"
          value={USERNAME}
          readOnly
          hidden
        />
        {passwordSet ? (
          <input
            name="current"
            data-current-password
            type="password"
            autoComplete="current-password"
            required
            aria-label={t("appCurrentPasswordLabel")}
            placeholder={t("appCurrentPasswordLabel")}
            className={FIELD}
          />
        ) : null}
        <input
          name="password"
          data-new-password
          type="password"
          autoComplete="new-password"
          required
          aria-label={t("appNewPasswordLabel")}
          placeholder={t("appNewPasswordLabel")}
          className={FIELD}
        />
        <input
          name="confirm"
          data-confirm-password
          type="password"
          autoComplete="new-password"
          required
          aria-label={t("appConfirmPasswordLabel")}
          placeholder={t("appConfirmPasswordLabel")}
          className={FIELD}
        />
        <button type="submit" data-web-password-save disabled={busy} className={PRIMARY_BUTTON}>
          {passwordSet ? t("appChangePasswordSubmit") : t("appSetupSubmit")}
        </button>
      </form>
      {notice ? (
        <p
          role={notice.tone === "error" ? "alert" : "status"}
          data-web-sign-in-notice={notice.tone}
          className={
            notice.tone === "error"
              ? "text-label text-amber-700 dark:text-amber-400"
              : "text-label text-emerald-700 dark:text-emerald-400"
          }
        >
          {notice.text}
        </p>
      ) : null}
    </section>
  );
}
