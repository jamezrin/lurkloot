import { isTwitchExtensionProviderRetired } from "@lurkloot/shared/watchSources";
import type { TwitchExtensionProviderDescriptor } from "./types";

export const twitchExtensionProviders: readonly TwitchExtensionProviderDescriptor[] = Object.freeze(
  [
    Object.freeze({
      id: "nopixel" as const,
      extensionId: "nstuq90nghenyqwqme61jgvmtp253a",
      backendOrigin: "https://nopixel.streamingtoolsmith.com/*" as const,
      discoveryCategoryIds: Object.freeze(["32982"]),
      minRefreshIntervalMs: 60_000,
      needsChatPresence: true,
      // Its overlay sets and clears the open giveaway from these (1.1.4).
      broadcastRefreshEvents: Object.freeze(["cards.giveaway.started", "cards.giveaway.ended"]),
    }),
    Object.freeze({
      id: "fortnite" as const,
      extensionId: "x2nfeda4neuzvsp2zdqfln9nwxc7tp",
      backendOrigin: "https://backend.p-n6412w7dsu.exmggames.com/*" as const,
      backendSocketOrigin: "wss://backend.p-n6412w7dsu.exmggames.com/*" as const,
      discoveryCategoryIds: Object.freeze(["33214"]),
      minRefreshIntervalMs: 10_000,
      needsChatPresence: false,
    }),
    // Alienware Arena's "Arena Rewards Tracker". It pays Arena points (ARP) to
    // a viewer whose Twitch account is linked to Arena, while an approved
    // streamer is live, up to a daily cap (#1075). The tracker polls one GET
    // endpoint a minute; the cap and the reset come from Arena.
    Object.freeze({
      id: "alienware" as const,
      extensionId: "ehc5ey5g9hoehi8ys54lr6eknomqgr",
      // The tracker calls www; the streamer page redirects to a regional host
      // (eu., na.), so the grant covers Arena's subdomains.
      backendOrigin: "https://*.alienwarearena.com/*" as const,
      // Approved streamers play every game, so no category finds them.
      discoveryCategoryIds: Object.freeze([]),
      discoveryTeams: Object.freeze(["alienwarehive", "alienwarenexus"]),
      discoveryDirectoryUrl: "https://www.alienwarearena.com/twitch/live" as const,
      minRefreshIntervalMs: 60_000,
      needsChatPresence: false,
      dailyCompletion: true,
    }),
  ],
);

// Every host the provider needs granted: its backend and, where it has one,
// its socket backend. Requested together and required together.
export function twitchExtensionProviderOrigins(
  provider: TwitchExtensionProviderDescriptor,
): string[] {
  return provider.backendSocketOrigin
    ? [provider.backendOrigin, provider.backendSocketOrigin]
    : [provider.backendOrigin];
}

// The origin the provider's extension frame has on Twitch.
export function twitchExtensionFrameOrigin(provider: TwitchExtensionProviderDescriptor): string {
  return `https://${provider.extensionId}.ext-twitch.tv`;
}

// Whether a host may discover or run the provider. A retired provider
// (RETIRED_TWITCH_EXTENSION_PROVIDERS) stays registered, with its permissions
// and socket rules, but is never started.
export function twitchExtensionProviderAvailable(
  provider: Pick<TwitchExtensionProviderDescriptor, "id">,
): boolean {
  return !isTwitchExtensionProviderRetired(provider.id);
}

export function twitchExtensionProvider(id: string): TwitchExtensionProviderDescriptor | undefined {
  return twitchExtensionProviders.find((provider) => provider.id === id);
}
