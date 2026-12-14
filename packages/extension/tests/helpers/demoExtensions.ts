import type { RuntimeSnapshot } from "@lurkloot/shared/messages";
import type { PopupAdapter } from "@lurkloot/ui";

// The demo has every Twitch extension provider off, as a new install does, and
// the rail lists only the ones switched on. Tests that open a provider's page
// from the rail switch them all on in the snapshots the demo answers with.
export function withTwitchExtensionsOn(adapter: PopupAdapter): PopupAdapter {
  return {
    ...adapter,
    send: (async (message: Parameters<PopupAdapter["send"]>[0]) => {
      const answer = await adapter.send<unknown>(message);
      const snapshot = answer as Partial<RuntimeSnapshot> | undefined;
      const extensions = snapshot?.settings?.twitchExtensions;
      if (!snapshot?.settings || !extensions) return answer;
      return {
        ...snapshot,
        settings: {
          ...snapshot.settings,
          twitchExtensions: {
            nopixel: { ...extensions.nopixel, enabled: true },
            fortnite: { ...extensions.fortnite, enabled: true },
            alienware: { ...extensions.alienware, enabled: true },
          },
        },
      };
    }) as PopupAdapter["send"],
  };
}
