import { startVisibilityKeepAlive } from "../src/core/keepAliveContent";
import { startTwitchFarmingQuality } from "../src/core/twitchFarmingQuality";

export default defineContentScript({
  matches: ["https://www.twitch.tv/*"],
  // MAIN world so the overrides apply to Twitch's own player code, and at
  // document_start so they are in place before Twitch reads visibility.
  world: "MAIN",
  runAt: "document_start",
  main() {
    // First, so that its "pagehide" listener runs before the keep-alive ends
    // that event for everybody else.
    startTwitchFarmingQuality();
    startVisibilityKeepAlive();
  },
});
