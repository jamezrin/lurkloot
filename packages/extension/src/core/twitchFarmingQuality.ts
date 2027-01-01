// Runs in the page's MAIN world, beside the keep-alive (keepAliveContent.ts).
// While nobody looks at Lurkloot's farming tab, it asks the page's own player
// for its lowest quality, and gives the tab its previous quality back when the
// user opens it or Lurkloot lets go of it.
//
// It is gated on `<html data-sm-unattended="1">`, which the ISOLATED content
// script (playbackContent.ts) sets again with every report and clears. Nothing
// is stored: Twitch keeps its quality choice in localStorage, which the user's
// own tabs share, so this never writes there and backs out if the player does.
// When the player cannot be found, lacks a method or throws, the stream stays
// as it was.

const UNATTENDED_ATTRIBUTE = "data-sm-unattended";
const PLAYER_SELECTOR = '[data-a-target="video-player"]';
const SAVED_CHOICE_KEYS = ["video-quality", "quality-bitrate", "video-quality-highest-available"];

const RETRY_MS = 2_000;
// In a page's lifetime: a player that is not there after these never will be.
const FAILURE_LIMIT = 15;
// A player that goes back up this often, with no quiet time in between, has its way.
const LOWER_LIMIT = 5;
const LOWER_QUIET_MS = 10 * 60_000;
// The player may store its choice only once it has switched. After these, every
// report of the ISOLATED script checks again.
const SAVED_CHOICE_CHECKS_MS = [250, 1_000, 2_500, 5_000];
// The ISOLATED script reports every five seconds, and within one when the tab
// comes into sight. Firefox destroys it with the extension, and the flag it
// left behind must not keep a tab in sight at the lowest quality.
const CONFIRM_LIMIT_MS = 12_000;
const CONFIRM_IN_SIGHT_LIMIT_MS = 3_000;
// Objects looked at for the player: far more than the way to it, but bounded.
const SEARCH_LIMIT = 20_000;

interface Quality {
  group?: string;
  name?: string;
  bitrate?: number;
  height?: number;
}

interface Player {
  getQualities(): Quality[];
  getQuality(): Quality | undefined;
  setQuality(quality: Quality): void;
  isAutoQualityMode?(): boolean;
  setAutoQualityMode?(auto: boolean): void;
}

function isPlayer(value: object): value is Player {
  const player = value as Partial<Player>;
  return (
    typeof player.setQuality === "function"
    && typeof player.getQualities === "function"
    && typeof player.getQuality === "function"
  );
}

// React keeps the component tree on the DOM node it rendered, and the player is
// a prop somewhere above it. Breadth first, so the nearest one wins. DOM nodes
// are not followed: reading them can force a layout.
export function findTwitchPlayer(): Player | undefined {
  const node = document.querySelector(PLAYER_SELECTOR);
  const fiber = node && Object.keys(node).find((key) => key.startsWith("__reactFiber$"));
  if (!fiber) return undefined;
  const seen = new Set<object>();
  const add = (value: unknown): void => {
    if (value && typeof value === "object" && !(value instanceof Node) && value !== window)
      seen.add(value);
  };
  add((node as unknown as Record<string, unknown>)[fiber]);
  // A Set visits what is added to it while it is being walked.
  for (const value of seen) {
    if (isPlayer(value)) return value;
    if (seen.size > SEARCH_LIMIT) continue;
    for (const key of Object.keys(value)) {
      try {
        add((value as Record<string, unknown>)[key]);
      } catch {
        // A getter of the page's own that throws.
      }
    }
  }
  return undefined;
}

// The quality with the least data that still has a picture.
export function lowestVideoQuality(qualities: readonly Quality[]): Quality | undefined {
  return qualities
    .filter(({ group, name }) => Boolean(group) && !/audio/i.test(`${group} ${name}`))
    .filter(({ bitrate }) => typeof bitrate === "number" && bitrate > 0)
    .sort((a, b) => a.bitrate! - b.bitrate!)[0];
}

// The keep-alive only changes what `document` itself answers.
function reallyHidden(): boolean {
  return Boolean(
    Object.getOwnPropertyDescriptor(Document.prototype, "hidden")?.get?.call(document),
  );
}

function savedChoice(): string {
  return JSON.stringify(SAVED_CHOICE_KEYS.map((key) => localStorage.getItem(key)));
}

export function startTwitchFarmingQuality(): void {
  let failures = 0;
  let lowered = 0;
  let loweredAt = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let confirmation: ReturnType<typeof setTimeout> | undefined;
  let held:
    | { player: Player; low: Quality; before: Quality; auto: boolean; saved: string }
    | undefined;

  const root = document.documentElement;
  if (!root) return;

  const unattended = (): boolean =>
    root.getAttribute(UNATTENDED_ATTRIBUTE) === "1"
    // The user clicked in the page a moment ago: what they pick there stands.
    && !navigator.userActivation?.hasBeenActive;

  const giveBack = (stored = false): void => {
    const { player, low, before, auto } = held!;
    held = undefined;
    settled = false;
    const now = player.getQuality()?.group;
    // Neither ours nor the one before: the user has picked another already.
    if (now !== undefined && now !== low.group && now !== before.group) return;
    // Automatic quality alone would leave the lowest one stored.
    if (!auto || stored) player.setQuality(before);
    if (auto) player.setAutoQualityMode!(true);
  };

  // The player has stored the lowest quality for all of the user's tabs: have it
  // store the one from before, and leave this page's player alone from now on.
  const backOut = (): void => {
    if (!held || savedChoice() === held.saved) return;
    failures = FAILURE_LIMIT;
    giveBack(true);
  };

  // Whether the player was found and did what it was asked.
  const lower = (): boolean => {
    const player = findTwitchPlayer();
    if (!player) return false;
    const low = lowestVideoQuality(player.getQualities());
    const before = player.getQuality();
    if (!low || !before?.group) return false;
    const auto = player.isAutoQualityMode?.() ?? false;
    if (!auto && before.group === low.group) return true;
    if (held?.player !== player) {
      // Never take what cannot be given back.
      if (auto && typeof player.setAutoQualityMode !== "function") return false;
      held = { player, low, before, auto, saved: savedChoice() };
    }
    lowered += 1;
    loweredAt = Date.now();
    player.setQuality(low);
    backOut();
    for (const ms of SAVED_CHOICE_CHECKS_MS) setTimeout(() => guarded(backOut), ms);
    return true;
  };

  // The page's own code runs in here, and none of its errors may leave.
  const guarded = (action: () => void): void => {
    try {
      action();
    } catch {
      failures += 1;
    }
  };

  const update = (): void => {
    clearTimeout(retry);
    guarded(backOut);
    settled = false;
    if (!unattended()) {
      lowered = 0;
      if (held) guarded(() => giveBack());
      return;
    }
    if (Date.now() - loweredAt > LOWER_QUIET_MS) lowered = 0;
    if (failures >= FAILURE_LIMIT || lowered >= LOWER_LIMIT) return;
    // Never before the stream plays: a player that starts up is not disturbed.
    // Its "playing" event comes back here.
    const playing = [...document.querySelectorAll("video")].some(
      (video) => !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA,
    );
    if (!playing) return;
    let done = false;
    guarded(() => {
      done = lower();
      if (!done) failures += 1;
    });
    settled = done;
    if (!done && failures < FAILURE_LIMIT) retry = setTimeout(update, RETRY_MS);
  };

  // An ad, a reconnect or a new player can bring the quality back up.
  document.addEventListener("playing", update, true);

  const expectConfirmation = (limit: number): void => {
    clearTimeout(confirmation);
    if (!unattended()) return;
    confirmation = setTimeout(() => {
      if (!reallyHidden()) root.removeAttribute(UNATTENDED_ATTRIBUTE);
    }, limit);
  };
  // Also called when the flag is set to what it was.
  new MutationObserver(() => {
    expectConfirmation(CONFIRM_LIMIT_MS);
    // Nothing new: no need to look for the player again.
    if (settled && unattended()) guarded(backOut);
    else update();
  }).observe(root, { attributeFilter: [UNATTENDED_ATTRIBUTE] });
  // On the window, which comes before the keep-alive's own listeners.
  window.addEventListener(
    "visibilitychange",
    () => {
      if (!reallyHidden()) expectConfirmation(CONFIRM_IN_SIGHT_LIMIT_MS);
    },
    true,
  );
  // Whatever the player may do on its way out, it does with the user's quality.
  window.addEventListener(
    "pagehide",
    () => {
      if (held) guarded(() => giveBack());
    },
    true,
  );
  // Another tab stored this one: the user's own choice, not the player's here.
  window.addEventListener("storage", () => {
    if (held) held.saved = savedChoice();
  });
}
