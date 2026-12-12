import type { TwitchExtensionProviderId } from "@lurkloot/shared/models";
export type { TwitchExtensionProviderId } from "@lurkloot/shared/models";

export interface TwitchExtensionProviderDescriptor {
  readonly id: TwitchExtensionProviderId;
  readonly extensionId: string;
  readonly backendOrigin: `https://${string}/*`;
  // The provider's own WebSocket backend, granted with backendOrigin. Its
  // handshake presents the extension frame's origin (#798).
  readonly backendSocketOrigin?: `wss://${string}/*`;
  // Twitch categories whose live streams may run the extension.
  readonly discoveryCategoryIds: readonly string[];
  // Twitch teams whose live members may run the extension, read through Twitch
  // GQL. For a provider whose channels play any game (Alienware Arena, #1075).
  readonly discoveryTeams?: readonly string[];
  // A public page of the provider's own that names the channels it rewards.
  // Only twitch.tv/<login> links are taken from it, never its layout, and every
  // login is checked against Twitch (live, extension installed and active)
  // before the lane may watch it, so a changed page can only find fewer.
  readonly discoveryDirectoryUrl?: `https://${string}`;
  // Completion is a cap the provider resets once a day, so once reached it
  // holds until the next UTC midnight instead of being reprobed every half
  // hour. A reprobe after midnight that is still capped holds again.
  readonly dailyCompletion?: boolean;
  readonly minRefreshIntervalMs: number;
  // The provider credits rewards only while the viewer is in the channel's
  // chat (NoPixelV reads the chatter list, #683), so chat presence follows it.
  readonly needsChatPresence: boolean;
  // Messages on the extension's Hermes broadcast topic that change what a
  // refresh would read, so the driver refreshes at once on them (#757).
  readonly broadcastRefreshEvents?: readonly string[];
}
