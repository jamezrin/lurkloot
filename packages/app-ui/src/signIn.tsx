import type React from "react";
import { useEffect, useRef, useState } from "react";
import { LogOut } from "lucide-react";
import { type PopupHostSettingsGroup, SelectSettingRow, useT } from "@lurkloot/ui";
import type { WebLoginMethod, WebLoginStatus } from "@lurkloot/shared/controlPlane";
import { MAX_WEB_PASSWORD_LENGTH, MIN_WEB_PASSWORD_LENGTH } from "@lurkloot/shared/webLogin";
import { type ControlPlaneClient, isControlPlaneError } from "./api";
import { INPUT, PRIMARY_BUTTON, SECONDARY_BUTTON } from "./formStyles";
import type { Translate } from "./i18n";
import type { TokenRequest } from "./tokenPrompt";
import type { WebLoginApi, WebLoginResult } from "./webLogin";

// The page that lets a browser in, and the settings that choose how. Each
// install picks once: a password (the access token once, to set it), or the
// access token alone, pasted into each tab as before the password existed.
// Where serve has no sign-in (no place to keep a password), the token alone.

type Mode = "loading" | "choose" | "tokenChoice" | "password" | "setup" | "token";

const FIELD = `${INPUT} w-full font-sans`;
const LINK = "text-label text-zinc-500 underline-offset-2 hover:underline";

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

const describeError = (t: Translate, error: unknown): string =>
  describeRefusal(t, { code: isControlPlaneError(error) ? error.code : "unknown" });

function modeFor(status: WebLoginStatus): Mode {
  if (!status.available) return "token";
  if (status.method === "password") return "password";
  if (status.method === "token") return "token";
  return "choose";
}

/** The hidden user name a password manager files the password under. */
function UsernameField(): React.ReactElement {
  return (
    <input type="text" name="username" autoComplete="username" value={USERNAME} readOnly hidden />
  );
}

export function SignInDialog({
  request,
  api,
  t,
  tokenOnly = false,
}: {
  request: TokenRequest;
  api: WebLoginApi;
  t: Translate;
  // Asks for the access token alone and never offers a password: the desktop
  // window, which its launch token lets in.
  tokenOnly?: boolean;
}): React.ReactElement {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<Mode>(tokenOnly ? "token" : "loading");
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
    if (tokenOnly) return;
    let current = true;
    void api.status().then((next) => {
      if (!current) return;
      setStatus(next);
      setMode(modeFor(next));
    });
    return () => {
      current = false;
    };
  }, [api, tokenOnly]);

  const show = (next: Mode) => {
    setError(undefined);
    setMode(next);
  };

  const run = async (task: () => Promise<WebLoginResult>, onOk: () => void) => {
    setBusy(true);
    setError(undefined);
    const result = await task();
    setBusy(false);
    if (result.ok) {
      onOk();
      return;
    }
    // Another browser chose a password meanwhile: sign in with it.
    if (result.code === "password_already_set") {
      if (status) setStatus({ ...status, method: "password" });
      setMode("password");
      return;
    }
    setError(describeRefusal(t, result));
  };

  const field = (form: HTMLFormElement, name: string): string => {
    const input = form.elements.namedItem(name);
    return input instanceof HTMLInputElement ? input.value : "";
  };

  const title = {
    loading: t("appTokenTitle"),
    choose: t("appChooseTitle"),
    tokenChoice: t("appTokenTitle"),
    password: t("appSignInTitle"),
    setup: t("appSetupTitle"),
    token: t("appTokenTitle"),
  }[mode];

  const back =
    mode === "password" ? (
      <button type="button" data-use-token onClick={() => show("token")} className={LINK}>
        {t("appSignInUseToken")}
      </button>
    ) : mode === "token" && status?.method === "password" ? (
      <button type="button" data-use-password onClick={() => show("password")} className={LINK}>
        {t("appSignInUsePassword")}
      </button>
    ) : (mode === "setup" || mode === "tokenChoice") && status?.method === null ? (
      <button type="button" data-sign-in-back onClick={() => show("choose")} className={LINK}>
        {t("back")}
      </button>
    ) : (
      <span />
    );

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
      ) : mode === "choose" ? (
        <div className="space-y-3">
          <p className="text-label leading-relaxed text-zinc-500 dark:text-zinc-400">
            {t("appChooseBody")}
          </p>
          {(
            [
              ["setup", "password", "appChoosePassword", "appChoosePasswordHint"],
              ["tokenChoice", "token", "appChooseToken", "appChooseTokenHint"],
            ] as const
          ).map(([next, choice, label, hint]) => (
            <button
              key={next}
              type="button"
              data-choose={choice}
              onClick={() => show(next)}
              className="block w-full rounded-xl border border-zinc-200 px-3.5 py-3 text-start outline-none hover:bg-zinc-50 focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] dark:border-zinc-800 dark:hover:bg-zinc-800/60"
            >
              <span className="block text-label font-semibold text-zinc-900 dark:text-zinc-50">
                {t(label)}
              </span>
              <span className="mt-0.5 block text-label leading-snug text-zinc-500 dark:text-zinc-400">
                {t(hint)}
              </span>
            </button>
          ))}
        </div>
      ) : (
        <form
          key={mode}
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const token = field(form, "token").trim();
            if (mode === "token") {
              if (token) request.submit({ token });
              return;
            }
            if (mode === "tokenChoice") {
              // Recorded for every browser, so the next one goes straight to
              // the token; the token itself stays in this tab.
              if (token)
                void run(
                  () => api.chooseToken(token),
                  () => request.submit({ token }),
                );
              return;
            }
            const password = field(form, "password");
            if (mode === "password") {
              void run(
                () => api.signIn(password),
                () => request.submit({}),
              );
              return;
            }
            const problem = passwordProblem(t, password, field(form, "confirm"));
            if (problem) {
              setError(problem);
              return;
            }
            void run(
              () => api.setUp(token, password),
              () => request.submit({}),
            );
          }}
        >
          <p className="text-label leading-relaxed text-zinc-500 dark:text-zinc-400">
            {mode === "password"
              ? t("appSignInBody")
              : mode === "setup"
                ? t("appSetupBody")
                : t("appTokenBody")}
          </p>
          {mode === "password" || mode === "setup" ? <UsernameField /> : null}
          {mode === "token" || mode === "tokenChoice" || mode === "setup" ? (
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
            {back}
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

// Settings ------------------------------------------------------------------

const ROW_TITLE = "text-label font-semibold text-zinc-800 dark:text-zinc-100";
const ROW_DESCRIPTION = "mt-0.5 text-body leading-snug text-zinc-500 dark:text-zinc-400";

type Notice = { tone: "ok" | "error"; text: string } | undefined;

function NoticeLine({ notice }: { notice: Notice }): React.ReactElement | null {
  if (!notice) return null;
  return (
    <p
      role={notice.tone === "error" ? "alert" : "status"}
      data-sign-in-notice={notice.tone}
      className={
        notice.tone === "error"
          ? "text-label text-amber-700 dark:text-amber-400"
          : "text-label text-emerald-700 dark:text-emerald-400"
      }
    >
      {notice.text}
    </p>
  );
}

const formValue = (form: HTMLFormElement | null, name: string): string => {
  const input = form?.elements.namedItem(name);
  return input instanceof HTMLInputElement ? input.value : "";
};

/** The sign-in method, and what switching asks for: a new password, or
 * agreeing that switching to the token removes the password. */
function SignInMethodSetting({
  status,
  client,
  onStatusChange,
  onReload,
}: {
  status: WebLoginStatus;
  client: ControlPlaneClient;
  onStatusChange(next: WebLoginStatus): void;
  onReload(): void;
}): React.ReactElement {
  const t = useT();
  const current: WebLoginMethod = status.method === "password" ? "password" : "token";
  const [pending, setPending] = useState<WebLoginMethod | undefined>();
  const [notice, setNotice] = useState<Notice>();
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  const attempt = async (task: () => Promise<void>) => {
    setBusy(true);
    setNotice(undefined);
    try {
      await task();
    } catch (error) {
      setNotice({ tone: "error", text: describeError(t, error) });
    } finally {
      setBusy(false);
    }
  };

  const createPassword = () => {
    const password = formValue(formRef.current, "password");
    const problem = passwordProblem(t, password, formValue(formRef.current, "confirm"));
    if (problem) {
      setNotice({ tone: "error", text: problem });
      return;
    }
    void attempt(async () => {
      await client.request("POST", "/v1/login/setup", { password });
      setPending(undefined);
      onStatusChange({ ...status, method: "password", signedIn: true });
      setNotice({ tone: "ok", text: t("appPasswordCreated") });
    });
  };

  const switchToToken = () =>
    void attempt(async () => {
      await client.request("POST", "/v1/login/method", { method: "token" });
      // The page asks for the token now, unless this tab already has it.
      onReload();
    });

  return (
    <div data-sign-in-method={current} className="space-y-2">
      <SelectSettingRow<WebLoginMethod>
        title={t("appSignInMethodTitle")}
        description={t("appSignInMethodDescription")}
        value={pending ?? current}
        options={[
          { value: "token", label: t("appSignInMethodToken") },
          { value: "password", label: t("appSignInMethodPassword") },
        ]}
        onChange={(next) => {
          setNotice(undefined);
          setPending(next === current ? undefined : next);
        }}
      />
      {pending === "password" ? (
        <form
          ref={formRef}
          data-sign-in-create
          className="space-y-2 pb-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            createPassword();
          }}
        >
          <p className={ROW_DESCRIPTION}>{t("appSwitchToPasswordBody")}</p>
          <UsernameField />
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
          <NoticeLine notice={notice} />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setPending(undefined)}
              className={SECONDARY_BUTTON}
            >
              {t("appSignInCancel")}
            </button>
            <button
              type="submit"
              data-sign-in-method-save
              disabled={busy}
              className={PRIMARY_BUTTON}
            >
              {t("appSetupSubmit")}
            </button>
          </div>
        </form>
      ) : pending === "token" ? (
        <div data-sign-in-switch-token className="space-y-2 pb-2.5">
          <p className={ROW_DESCRIPTION}>{t("appSwitchToTokenBody")}</p>
          <NoticeLine notice={notice} />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setPending(undefined)}
              className={SECONDARY_BUTTON}
            >
              {t("appSignInCancel")}
            </button>
            <button
              type="button"
              data-sign-in-method-save
              disabled={busy}
              onClick={switchToToken}
              className={PRIMARY_BUTTON}
            >
              {t("appSwitchToTokenSubmit")}
            </button>
          </div>
        </div>
      ) : (
        <NoticeLine notice={notice} />
      )}
    </div>
  );
}

/** A new password, with the current one unless this browser holds the token. */
function ChangePasswordSetting({ client }: { client: ControlPlaneClient }): React.ReactElement {
  const t = useT();
  const [notice, setNotice] = useState<Notice>();
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  const save = async () => {
    const form = formRef.current;
    const password = formValue(form, "password");
    const problem = passwordProblem(t, password, formValue(form, "confirm"));
    if (problem) {
      setNotice({ tone: "error", text: problem });
      return;
    }
    setBusy(true);
    setNotice(undefined);
    try {
      const current = formValue(form, "current");
      await client.request("POST", "/v1/login/password", {
        password,
        ...(current ? { current } : {}),
      });
      form?.reset();
      setNotice({ tone: "ok", text: t("appPasswordChanged") });
    } catch (error) {
      setNotice({ tone: "error", text: describeError(t, error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      ref={formRef}
      data-change-password
      className="space-y-2 py-2.5"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div>
        <div className={ROW_TITLE}>{t("appChangePasswordTitle")}</div>
        <div className={ROW_DESCRIPTION}>{t("appChangePasswordDescription")}</div>
      </div>
      <UsernameField />
      <div className="grid gap-2 @[560px]:grid-cols-3">
        <input
          name="current"
          data-current-password
          type="password"
          autoComplete="current-password"
          aria-label={t("appCurrentPasswordLabel")}
          placeholder={t("appCurrentPasswordLabel")}
          className={FIELD}
        />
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
      </div>
      <NoticeLine notice={notice} />
      <div className="flex justify-end">
        <button type="submit" data-change-password-save disabled={busy} className={PRIMARY_BUTTON}>
          {t("appChangePasswordSubmit")}
        </button>
      </div>
    </form>
  );
}

function SignOutSetting({
  webLogin,
  onSignOut,
}: {
  webLogin: WebLoginApi;
  onSignOut(): void;
}): React.ReactElement {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const signOut = async () => {
    setBusy(true);
    setNotice(undefined);
    try {
      const result = await webLogin.signOut();
      if (result.ok) onSignOut();
      else setNotice({ tone: "error", text: describeRefusal(t, result) });
    } catch (error) {
      setNotice({ tone: "error", text: describeError(t, error) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex items-center gap-4 py-2.5">
      <div className="min-w-0 flex-1">
        <div className={ROW_TITLE}>{t("appSignOutTitle")}</div>
        <div className={ROW_DESCRIPTION}>{t("appSignOutDescription")}</div>
        <NoticeLine notice={notice} />
      </div>
      <button
        type="button"
        data-sign-out
        disabled={busy}
        onClick={signOut}
        className={SECONDARY_BUTTON}
      >
        <LogOut size={14} />
        {t("appWebSignOut")}
      </button>
    </div>
  );
}

/** Settings → General → "Sign-in for this page": the method, with a password
 * changing it, and signing this browser out. For a serve that has a
 * sign-in; the desktop app, let in by its launch token, does not show it. */
export function signInSettingsGroup({
  status,
  client,
  onStatusChange,
  webLogin,
  onSignOut,
  onReload,
}: {
  status: WebLoginStatus;
  client: ControlPlaneClient;
  onStatusChange(next: WebLoginStatus): void;
  webLogin: WebLoginApi;
  onSignOut(): void;
  onReload(): void;
}): PopupHostSettingsGroup {
  const password = status.method === "password";
  return {
    id: "general.signIn",
    titleKey: "appWebSignInTitle",
    descriptionKey: "appSignInSettingsDescription",
    entries: [
      {
        id: "general.signIn.method",
        titleKey: "appSignInMethodTitle",
        descriptionKey: "appSignInMethodDescription",
        searchKeys: ["appSignInMethodToken", "appSignInMethodPassword"],
        render: () => (
          <SignInMethodSetting
            status={status}
            client={client}
            onStatusChange={onStatusChange}
            onReload={onReload}
          />
        ),
      },
      ...(password
        ? [
            {
              id: "general.signIn.changePassword",
              titleKey: "appChangePasswordTitle",
              descriptionKey: "appChangePasswordDescription",
              render: () => <ChangePasswordSetting client={client} />,
            },
          ]
        : []),
      {
        id: "general.signIn.signOut",
        titleKey: "appSignOutTitle",
        descriptionKey: "appSignOutDescription",
        render: () => <SignOutSetting webLogin={webLogin} onSignOut={onSignOut} />,
      },
    ],
  };
}
