import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Bell, Download, Power, UserRound, X } from "lucide-react";
import {
  accountEntry,
  CLI_UPDATE_GUIDE_URL,
  openHttpsLink,
  pollWhileVisible,
  Popup,
  type PopupAccountSelection,
  type PopupAdapter,
  type PopupWindowFrame,
  WindowLoading,
} from "@lurkloot/ui";
import { COMPATIBILITY_REGISTRY } from "@lurkloot/core/compatibility/registry";
import { resolveCompatibility } from "@lurkloot/core/compatibility/resolve";
import { DISMISSED_UPDATE_KEY, readSidebar } from "@lurkloot/shared/preferences";
import type { LanguageOverride } from "@lurkloot/shared/models";
import type { NotificationChannelId } from "@lurkloot/shared/notificationChannels";
import { AccountsView, type Asked } from "./accounts/AccountsView";
import { serverPreferences, type AppPreferences } from "./preferences";
import {
  DESKTOP_HOST_PROPERTY,
  type DesktopUpdate,
  INSTALL_UPDATE_LINK,
  onDesktopUpdate,
} from "./desktopHost";
import { createHttpPopupAdapter } from "./adapter";
import type { ControlPlaneClient } from "./api";
import { type AuthApi, createAuthApi } from "./auth";
import { describeMessageError, isConnectionFailure } from "./errors";
import { type AppCatalogs, loadAppCatalogs } from "./i18n";
import type { TokenRequest } from "./tokenPrompt";
import { SignInDialog, signInSettingsGroup } from "./signIn";
import { createWebLoginApi, type WebLoginApi } from "./webLogin";
import type { AvailableUpdate, WebLoginStatus } from "@lurkloot/shared/controlPlane";
import type { RuntimeMessage } from "@lurkloot/shared/messages";
import type { Platform } from "@lurkloot/shared/models";
import { loadViewedAccounts, type ViewedAccounts } from "./viewedAccount";
import { PHONE_LAYOUT_QUERY } from "./phoneLayout";

type Phase =
  | { kind: "connecting" }
  | { kind: "unreachable" }
  | {
      kind: "ready";
      version: string;
      preferences: AppPreferences;
      viewed: ViewedAccounts;
      initialSidebar?: PopupWindowFrame["initialSidebar"];
      hostManagedNotificationFields: Partial<Record<NotificationChannelId, readonly string[]>>;
    };

// The messages that change what an account is doing, after which the list is read
// at once, so that the switcher does not lag behind the status strip.
const CHANGES_FARMING: ReadonlySet<RuntimeMessage["type"]> = new Set([
  "setAutomation",
  "tickNow",
  "switchChannel",
  "dismissCriticalFailure",
]);

// How long a request error stays up unless dismissed.
const NOTICE_MS = 8000;

function openExternal(url: string): void {
  openHttpsLink(url, (safeUrl) => {
    window.open(safeUrl, "_blank", "noopener,noreferrer");
  });
}

const defaultWebLogin = createWebLoginApi();
const reloadPage = () => window.location.reload();

export function App({
  client,
  subscribeTokenRequests,
  initialCatalogs,
  preferences: localPreferences,
  uiLanguage,
  webLogin = defaultWebLogin,
  onSignOut = reloadPage,
  onReload = reloadPage,
}: {
  client: ControlPlaneClient;
  subscribeTokenRequests(listener: (request: TokenRequest | null) => void): () => void;
  initialCatalogs: AppCatalogs;
  preferences: AppPreferences;
  uiLanguage: string;
  // The page's own sign-in (password and session cookie).
  webLogin?: WebLoginApi;
  // Ends this browser's sign-in: the cookie, and a token it was given.
  onSignOut?: () => void;
  // Starts the page over, as after switching the sign-in to the token.
  onReload?: () => void;
}): React.ReactElement {
  const [catalogs, setCatalogs] = useState(initialCatalogs);
  // The desktop app's window, which its launch token lets in: it keeps the
  // token prompt and never offers the page's own password.
  const inDesktop = DESKTOP_HOST_PROPERTY in window;
  const [phase, setPhase] = useState<Phase>({ kind: "connecting" });
  const [tokenRequest, setTokenRequest] = useState<TokenRequest | null>(null);
  const [connectionLost, setConnectionLost] = useState(false);
  const [notice, setNotice] = useState<{ id: number; text: string } | undefined>();
  const [update, setUpdate] = useState<DesktopUpdate | undefined>();
  // The version whose notice was dismissed, here or in an earlier visit.
  const [dismissedUpdate, setDismissedUpdate] = useState<unknown>();
  const noticeId = useRef(0);
  const { t } = catalogs;
  const tRef = useRef(t);
  tRef.current = t;
  const api = useMemo(() => createAuthApi(client), [client]);
  // The page's own sign-in, for its settings. Never read in the desktop app.
  const [signIn, setSignIn] = useState<WebLoginStatus | undefined>();

  useEffect(() => subscribeTokenRequests(setTokenRequest), [subscribeTokenRequests]);
  // The desktop app says when an update is ready (#1028); nothing else does.
  useEffect(() => onDesktopUpdate(setUpdate), []);

  // Whether serve answers at all, and its version, before the popup frame
  // mounts: the frame's first snapshot load has nowhere to show a failure.
  const connect = useCallback(async () => {
    setPhase({ kind: "connecting" });
    try {
      const serve = await api.accounts();
      // The token prompt is mounted before the first authenticated read.
      const preferences = serve.serverPreferences
        ? await serverPreferences(client, (code) => {
            setNotice({ id: ++noticeId.current, text: tRef.current("appErrorGeneric", code) });
          })
        : localPreferences;
      if (serve.serverPreferences)
        setCatalogs(await loadAppCatalogs(preferences.language(), uiLanguage));
      const initialSidebar =
        (await readSidebar(preferences))
        ?? (DESKTOP_HOST_PROPERTY in window ? "expanded" : undefined);
      setDismissedUpdate(
        (await preferences.getStorage(DISMISSED_UPDATE_KEY))[DISMISSED_UPDATE_KEY],
      );
      setPhase({
        kind: "ready",
        version: serve.version,
        preferences,
        // Read before the frame mounts, whose first snapshot is that account's.
        viewed: await loadViewedAccounts(preferences, serve.accounts),
        initialSidebar,
        // Fixed for the life of the serve process, like the variable itself.
        hostManagedNotificationFields: Object.fromEntries(
          Object.entries(serve.notificationChannels).map(([id, { environmentFields }]) => [
            id,
            environmentFields,
          ]),
        ),
      });
    } catch {
      // Any failure here, a refused Host or Origin included, leaves the app
      // on the retry screen: the frame would only wait on a snapshot forever.
      setPhase({ kind: "unreachable" });
    }
  }, [api, client, localPreferences, uiLanguage]);

  useEffect(() => {
    void connect();
  }, [connect]);

  const ready = phase.kind === "ready";
  useEffect(() => {
    if (!ready || inDesktop) return;
    let current = true;
    void webLogin.status().then((next) => {
      if (current) setSignIn(next);
    });
    return () => {
      current = false;
    };
  }, [ready, inDesktop, webLogin]);

  // What every account is doing, for the switcher, read as often as a snapshot. The
  // snapshots are only of the accounts shown.
  const readAccounts = useCallback(async () => {
    // The snapshots, read as often, say when the connection is lost.
    await api.accounts().catch(() => {});
  }, [api]);
  useEffect(() => {
    if (!ready) return;
    // A serve that hangs gets one request, not one more every few seconds.
    let waiting = false;
    return pollWhileVisible(() => {
      if (waiting) return;
      waiting = true;
      void readAccounts().finally(() => {
        waiting = false;
      });
    });
  }, [ready, readAccounts]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  // The latest language wins, however the catalog loads finish.
  const languageSeq = useRef(0);
  const onLanguageChange = useCallback(
    (language: LanguageOverride) => {
      const seq = ++languageSeq.current;
      void loadAppCatalogs(language, uiLanguage).then((next) => {
        if (seq === languageSeq.current) setCatalogs(next);
      });
    },
    [uiLanguage],
  );

  // The document speaks the app's language, for screen readers and RTL.
  useEffect(() => {
    document.documentElement.lang = catalogs.locale.replace(/_/g, "-");
    document.documentElement.dir = catalogs.dir;
  }, [catalogs.locale, catalogs.dir]);

  const preferences = phase.kind === "ready" ? phase.preferences : localPreferences;
  const initialSidebar = phase.kind === "ready" ? phase.initialSidebar : undefined;
  const viewed = phase.kind === "ready" ? phase.viewed : undefined;
  const selection = useSelection(api, viewed);
  const accounts = useSyncExternalStore(api.subscribe, api.latest);
  const newer = useSyncExternalStore(api.subscribe, api.update);
  const available = ready && newer?.version !== dismissedUpdate ? newer : undefined;
  // What the Accounts page is to open, for something picked in the switcher.
  const [asked, setAsked] = useState<Asked | undefined>();
  const onAskedShown = useCallback(() => setAsked(undefined), []);
  const version = phase.kind === "ready" ? phase.version : undefined;
  const hostManagedNotificationFields =
    phase.kind === "ready" ? phase.hostManagedNotificationFields : undefined;
  const adapter = useMemo<PopupAdapter | undefined>(
    () =>
      version === undefined || !viewed
        ? undefined
        : {
            ...createHttpPopupAdapter({
              client,
              accounts: api,
              viewed,
              version,
              preferences,
              getMessage: initialCatalogs.browserMessage,
              uiLanguage,
              openLink: openExternal,
              onLanguageChange,
              onSuccess: ({ type }) => {
                setConnectionLost(false);
                if (CHANGES_FARMING.has(type)) readAccounts();
              },
              onError: (error, message) => {
                if (isConnectionFailure(error)) {
                  setConnectionLost(true);
                  return;
                }
                const text = describeMessageError(error, message, tRef.current);
                if (text) {
                  noticeId.current += 1;
                  setNotice({ id: noticeId.current, text });
                }
              },
            }),
            ...(hostManagedNotificationFields ? { hostManagedNotificationFields } : {}),
            compatibilityRegistry: COMPATIBILITY_REGISTRY,
            // The CLI host, signed in the recommended way: Twitch's browser
            // sign-in, which is the Android client. The control plane does
            // not say which client the stored sign-in belongs to.
            resolveCompatibility: (settings) =>
              resolveCompatibility(settings, { host: "cli", twitchIdentity: "android" }),
          },
    [
      api,
      client,
      hostManagedNotificationFields,
      initialCatalogs.browserMessage,
      onLanguageChange,
      preferences,
      readAccounts,
      uiLanguage,
      version,
      viewed,
    ],
  );

  const dismissUpdate = ({ version }: AvailableUpdate) => {
    setDismissedUpdate(version);
    // Unsaved, it is back after a reload.
    adapter?.setStorage({ [DISMISSED_UPDATE_KEY]: version }).catch(() => {});
  };

  // Opening the phone drawer is temporary. Do not overwrite the sidebar
  // preference shared with larger screens on the same server.
  const [drawer, setDrawer] = useState(false);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const query = matchMedia(PHONE_LAYOUT_QUERY);
    const update = () => setDrawer(query.matches);
    update();
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  }, []);

  const android = document.querySelector<HTMLMetaElement>('meta[name="lurkloot-android"]');
  const androidStop = android?.content;
  const androidUpdates = android?.dataset.updates;
  const windowFrame = useMemo<PopupWindowFrame>(
    () => ({
      hostViews: [
        {
          id: "accounts",
          labelKey: "appNavAccounts",
          icon: UserRound,
          render: (frame) =>
            viewed ? (
              <AccountsView
                api={api}
                viewed={viewed}
                frame={frame}
                asked={asked}
                onAskedShown={onAskedShown}
              />
            ) : null,
        },
      ],
      selection,
      onPlatformChange: (platform) => {
        const account = viewed?.current(api.latest())[platform];
        if (account) viewed?.choose(account);
      },
      signInView: "accounts",
      accounts: {
        view: "accounts",
        entries: viewed
          ? accounts
              .filter(({ placeholder }) => !placeholder)
              .map((account) => accountEntry(account, accounts))
          : undefined,
        selected: selection?.key,
        onSelect: (id) => {
          const account = accounts.find((each) => each.id === id);
          if (!account) return true;
          // Without an engine it has neither drops nor settings to show. Its row
          // says why.
          if (account.repeats !== undefined) {
            setAsked({ row: id });
            return false;
          }
          viewed?.choose(account);
          return true;
        },
        // The frame opens the page, where the form is.
        onAdd: () => setAsked("add"),
      },
      combineDropViews: true,
      covered: tokenRequest !== null,
      drawer,
      sidebarFooter: androidStop ? (
        <div data-android-controls>
          <a href="/android/notifications" aria-label={t("settingsGroupNotifications")}>
            <Bell size={18} />
            <span>{t("settingsGroupNotifications")}</span>
          </a>
          {androidUpdates ? (
            <a href="/android/updates" aria-label={androidUpdates}>
              <Download size={18} />
              <span>{androidUpdates}</span>
            </a>
          ) : null}
          <a href="/android/stop" aria-label={androidStop}>
            <Power size={18} />
            <span>{androidStop}</span>
          </a>
        </div>
      ) : undefined,
      initialSidebar,
      ...(signIn?.available
        ? {
            settingsGroups: [
              signInSettingsGroup({
                status: signIn,
                client,
                onStatusChange: setSignIn,
                webLogin,
                onSignOut,
                onReload,
              }),
            ],
          }
        : {}),
    }),
    [
      accounts,
      api,
      asked,
      client,
      drawer,
      androidStop,
      androidUpdates,
      t,
      initialSidebar,
      onAskedShown,
      onReload,
      onSignOut,
      selection,
      signIn,
      tokenRequest,
      viewed,
      webLogin,
    ],
  );

  return (
    <div dir={catalogs.dir} className="h-full w-full bg-zinc-50 font-sans dark:bg-zinc-950">
      {adapter ? (
        <Popup adapter={adapter} windowFrame={windowFrame} />
      ) : (
        <BootScreen
          phase={phase}
          signingIn={tokenRequest !== null}
          t={t}
          onRetry={() => void connect()}
        />
      )}
      {connectionLost ? (
        <div
          role="status"
          data-connection-lost
          className="fixed inset-x-0 top-0 z-50 mx-auto w-fit rounded-b-lg bg-amber-500 px-3 py-1.5 text-label font-semibold text-black"
        >
          {t("appConnectionLost")}
        </div>
      ) : null}
      {/* One corner for all, at the end of the window: the start holds the sidebar, whose last
          entries an update left for later would otherwise cover (#1028). */}
      {update || available || notice ? (
        <div
          data-app-notices
          className="pointer-events-none fixed bottom-4 end-4 z-50 flex max-w-[min(28rem,calc(100vw-5.5rem))] flex-col items-end gap-2 *:pointer-events-auto"
        >
          {notice ? (
            <div
              key={notice.id}
              role="alert"
              data-app-notice
              className="flex max-w-full items-start gap-3 rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5 text-label text-zinc-800 shadow-lg dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100"
            >
              <span className="min-w-0 flex-1 leading-relaxed">{notice.text}</span>
              <button
                type="button"
                aria-label={t("appDismiss")}
                onClick={() => setNotice(undefined)}
                className="shrink-0 rounded p-0.5 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
              >
                <X size={14} />
              </button>
            </div>
          ) : null}
          {available ? (
            <NewerVersion update={available} t={t} onDismiss={() => dismissUpdate(available)} />
          ) : null}
          {update ? <UpdateBar update={update} t={t} /> : null}
        </div>
      ) : null}
      {tokenRequest ? (
        <SignInDialog request={tokenRequest} api={webLogin} t={t} tokenOnly={inDesktop} />
      ) : null}
    </div>
  );
}

/** The account on screen, which a choice or a newer list of accounts changes. */
function useSelection(
  api: AuthApi,
  viewed: ViewedAccounts | undefined,
): PopupAccountSelection | undefined {
  const subscribe = useCallback(
    (listener: () => void) => {
      const ends = [api.subscribe(listener), viewed?.subscribe(listener)];
      return () => ends.forEach((end) => end?.());
    },
    [api, viewed],
  );
  const shown = () => viewed?.shown(api.latest());
  const key = useSyncExternalStore(subscribe, () => shown()?.id);
  const platform = useSyncExternalStore<Platform | undefined>(subscribe, () => shown()?.platform);
  return useMemo(() => (key && platform ? { key, platform } : undefined), [key, platform]);
}

/** A newer version of the CLI that serves this page (#1452). Updating it is the
 * user's to do, so the notice only says so and links to how. */
function NewerVersion({
  update,
  t,
  onDismiss,
}: {
  update: AvailableUpdate;
  t: AppCatalogs["t"];
  onDismiss(): void;
}): React.ReactElement {
  const link = "font-semibold underline underline-offset-2";
  return (
    <div
      role="status"
      data-update-available
      className="flex max-w-full items-start gap-3 rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5 text-label text-zinc-800 shadow-lg dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100"
    >
      <p className="flex min-w-0 flex-1 flex-wrap gap-x-3 gap-y-1 leading-relaxed">
        <span>{t("appUpdateAvailable", update.version)}</span>
        <a href={update.notesUrl} target="_blank" rel="noreferrer noopener" className={link}>
          {t("updateNoticeAction")}
        </a>
        <a href={CLI_UPDATE_GUIDE_URL} target="_blank" rel="noreferrer noopener" className={link}>
          {t("appUpdateHow")}
        </a>
      </p>
      <button
        type="button"
        aria-label={t("updateNoticeDismiss")}
        onClick={onDismiss}
        className="-me-1 shrink-0 rounded p-1.5 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
      >
        <X size={14} />
      </button>
    </div>
  );
}

/** The desktop app's "Update ready": installs only when clicked. */
function UpdateBar({
  update,
  t,
}: {
  update: DesktopUpdate;
  t: AppCatalogs["t"];
}): React.ReactElement {
  const text =
    update.status === "installing"
      ? t("appDesktopUpdateInstalling", update.version)
      : update.status === "failed"
        ? t("appDesktopUpdateFailed", update.version)
        : t("appDesktopUpdateReady", update.version);
  return (
    <div
      role="status"
      data-desktop-update={update.status}
      className="flex max-w-full items-center gap-3 rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5 text-label text-zinc-800 shadow-lg dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100"
    >
      <span className="min-w-0 flex-1 leading-relaxed">{text}</span>
      {update.status === "installing" ? null : (
        <button
          type="button"
          data-desktop-update-install
          onClick={() => window.open(INSTALL_UPDATE_LINK, "_blank", "noopener,noreferrer")}
          className="shrink-0 rounded-lg bg-[var(--ink)] px-3 py-1.5 text-xs font-semibold text-[var(--ink-contrast)]"
        >
          {t("appDesktopUpdateRestart")}
        </button>
      )}
    </div>
  );
}

function BootScreen({
  phase,
  signingIn,
  t,
  onRetry,
}: {
  phase: Phase;
  // The sign-in dialog is open over this page, which waits for it.
  signingIn: boolean;
  t: AppCatalogs["t"];
  onRetry(): void;
}): React.ReactElement {
  // The frame shows the same page while its first snapshot loads, so opening
  // the app is one placeholder whose line changes, not two.
  if (phase.kind !== "unreachable")
    return <WindowLoading turning={!signingIn}>{t("appConnecting")}</WindowLoading>;
  return (
    <main className="grid h-full place-items-center p-6 text-center">
      <div data-boot="unreachable" className="max-w-sm space-y-3">
        <h1 className="font-display text-lg font-bold text-zinc-900 dark:text-zinc-50">
          {t("appUnreachableTitle")}
        </h1>
        <p className="text-sm text-zinc-500 dark:text-zinc-400">{t("appUnreachableBody")}</p>
        <button
          type="button"
          onClick={onRetry}
          className="rounded-lg bg-[var(--ink)] px-3 py-1.5 text-xs font-semibold text-[var(--ink-contrast)]"
        >
          {t("appRetry")}
        </button>
      </div>
    </main>
  );
}
