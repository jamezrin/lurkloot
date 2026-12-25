import type { PopupAdapter, PopupHostCapabilities } from "@lurkloot/ui";
import type { MessageAnswer } from "@lurkloot/shared/controlPlane";
import type { AccountKeys, RuntimeMessage } from "@lurkloot/shared/messages";
import type { LanguageOverride } from "@lurkloot/shared/models";
import { createAccountRouter, isSnapshot } from "./accountRouting";
import type { AppPreferences } from "./preferences";
import type { ControlPlaneClient, RepeatedRead } from "./api";
import type { AuthApi } from "./auth";
import type { ViewedAccounts } from "./viewedAccount";

/** What the CLI host behind `lurkloot serve` supports (#977). It farms without
 * tabs, supports Twitch Extension providers, exports no credentials and keeps
 * none of the extension's preferences. The Activity view pages through the CLI's
 * own activity history (#1088). Language belongs to the UI preferences. */
export const CLI_HOST_CAPABILITIES: Readonly<PopupHostCapabilities> = Object.freeze({
  tabs: false,
  twitchExtensions: true,
  credentialExport: false,
  extensionPreferences: false,
  language: true,
  activityHistory: true,
  notificationChannels: true,
  accountSettings: true,
});

export interface HttpPopupAdapterOptions {
  client: ControlPlaneClient;
  // The accounts to send messages to, and which of them are shown.
  accounts: Pick<AuthApi, "knownAccounts" | "latest">;
  viewed: ViewedAccounts;
  version: string;
  preferences: AppPreferences;
  // Lookup for keys while the language follows the browser: the browser
  // language's catalog, preloaded before the app mounts.
  getMessage(key: string, substitutions?: string | string[]): string;
  uiLanguage: string;
  openLink(url: string): void;
  // Every failed message, for the app to show. The popup itself rolls a
  // failed change back but has nowhere to say why.
  onError?(error: unknown, message: RuntimeMessage): void;
  // Every answered message, so the app can clear a connection warning.
  onSuccess?(message: RuntimeMessage): void;
  onLanguageChange?(language: LanguageOverride): void;
}

/** Posts a message to one account's engine. What the app asks every few seconds is
 * a repeated read (api.ts): one that gets no answer is sent again, and of a snapshot,
 * which mostly repeats the last one, serve sends only what the app does not hold. */
export function createAccountPost(client: ControlPlaneClient) {
  const snapshots = new Map<string, RepeatedRead<MessageAnswer<unknown>>>();
  const activity = { getActivity: { patience: {} }, getActivitySessions: { patience: {} } };
  const readFor = (
    accountId: string,
    { type }: RuntimeMessage,
  ): RepeatedRead<MessageAnswer<unknown>> | undefined => {
    if (type === "getActivity" || type === "getActivitySessions") return activity[type];
    if (type !== "getSnapshot") return undefined;
    const read = snapshots.get(accountId) ?? { patience: {}, single: true };
    snapshots.set(accountId, read);
    return read;
  };
  return async <T>(accountId: string, message: RuntimeMessage): Promise<T> => {
    const path = `/v1/accounts/${encodeURIComponent(accountId)}/messages`;
    const read = readFor(accountId, message);
    const answer = await client.request<MessageAnswer<unknown>>("POST", path, message, read);
    return answer.result as T;
  };
}

/** The popup's adapter over `lurkloot serve`'s control plane.
 *
 * `send` posts the popup's own RuntimeMessage to the accounts it is about
 * (accountRouting.ts) and returns their `result`. The language is the one
 * setting the CLI config cannot hold, so it is kept here: taken out of every
 * settings save, stored in app storage, and put back on every snapshot the
 * server returns. */
export function createHttpPopupAdapter(options: HttpPopupAdapterOptions): PopupAdapter {
  const { client, preferences } = options;

  // Every server write returns the committed snapshot. Even a sidebar
  // save can recover a language that was unavailable during startup.
  let currentLanguage = preferences.language();
  async function savePreference(write: Promise<void>) {
    await write;
    const language = preferences.language();
    if (language === currentLanguage) return;
    currentLanguage = language;
    options.onLanguageChange?.(language);
  }

  const withLanguage = <T>(result: T): T => {
    if (!isSnapshot(result)) return result;
    return {
      ...result,
      settings: { ...result.settings, languageOverride: preferences.language() },
    } as T;
  };

  const router = createAccountRouter({
    accounts: options.accounts.knownAccounts,
    viewed: options.viewed,
    post: createAccountPost(client),
  });

  const post = async <T>(message: RuntimeMessage, shown?: AccountKeys): Promise<T> => {
    try {
      const result = await router.send<T>(message, shown);
      options.onSuccess?.(message);
      return withLanguage(result);
    } catch (error) {
      options.onError?.(error, message);
      throw error;
    }
  };

  return {
    version: options.version,
    hostCapabilities: CLI_HOST_CAPABILITIES,
    // No store distributes the CLI, so there is nothing to rate.
    reviewStore: null,
    // The authenticated control-plane toggle is the opt-in on this host.
    requestTwitchExtensionPermission: async () => true,
    readsAlwaysEnd: true,
    async send<T>(message: RuntimeMessage, shown?: AccountKeys): Promise<T> {
      if (message.type === "saveSettings" && "languageOverride" in message.settingsPatch) {
        const { languageOverride, ...rest } = message.settingsPatch;
        // A failed preference must not prevent a farming patch from landing.
        // Settle both before the popup refreshes its snapshot after an error.
        const [language, farming] = await Promise.allSettled([
          languageOverride === undefined
            ? undefined
            : savePreference(preferences.setLanguage(languageOverride)),
          Object.keys(rest).length
            ? post<T>({ ...message, settingsPatch: rest }, shown)
            : undefined,
        ]);
        if (farming.status === "rejected") throw farming.reason;
        if (language.status === "rejected") throw language.reason;
        return farming.value === undefined
          ? post<T>({ type: "getSnapshot" })
          : withLanguage(farming.value);
      }
      return post<T>(message, shown);
    },
    knownSnapshot: () => withLanguage(router.known(options.accounts.latest())),
    getStorage: preferences.getStorage,
    setStorage: (values) => savePreference(preferences.setStorage(values)),
    patchStorage: (key, fields) => savePreference(preferences.patchStorage(key, fields)),
    getMessage: options.getMessage,
    getUiLanguage: () => options.uiLanguage,
    openLink: options.openLink,
    async writeClipboard(text) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    },
  };
}
