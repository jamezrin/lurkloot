import { browser } from "wxt/browser";
import type { PlaybackControl } from "@lurkloot/shared/messages";
import type { Platform } from "@lurkloot/shared/models";
import { isUnattended } from "./unattendedTab";

const REPORT_INTERVAL_MS = 5000;
const DEFAULT_VIDEO_VOLUME = 1;
// Window during which we ignore volumechange/pause events that our own
// mute/unmute/replay mutations trigger, so recovering a blocked unmute does not
// re-queue control and spin a tight loop.
const CONTROL_SUPPRESS_MS = 300;
// A user who opens the farming tab does not wait longer than this for a slow
// background before the page counts as looked at.
const ATTENDED_AFTER_MS = 2000;
const controlledVideos = new WeakSet<HTMLVideoElement>();
let queuedPlaybackControl = false;
let suppressControlUntil = 0;

export function startPlaybackTelemetry(platform: Platform): void {
  browser.runtime.onMessage.addListener((message) => {
    if (message?.type === "requestPlaybackTelemetry") queuePlaybackControl(platform);
  });
  // Media events do not bubble; capture also covers players inserted later.
  for (const event of ["playing", "pause", "ended", "emptied"]) {
    document.addEventListener(
      event,
      (event) => {
        if ((event.target as Element | null)?.tagName !== "VIDEO") return;
        if (Date.now() < suppressControlUntil) return;
        queuePlaybackControl(platform);
      },
      true,
    );
  }
  void controlPlaybackAndReport(platform);
  setInterval(() => {
    void controlPlaybackAndReport(platform);
  }, REPORT_INTERVAL_MS);
  document.addEventListener("visibilitychange", () => {
    queuePlaybackControl(platform);
  });
  window.addEventListener("focus", () => {
    queuePlaybackControl(platform);
  });
  window.addEventListener("pageshow", () => {
    queuePlaybackControl(platform);
  });
  // Players and ad overlays can be replaced without a media event. Inspect only
  // changed subtrees so a busy chat never schedules a document-wide scan.
  const selector = ["video", ...AD_SELECTORS[platform]].join(",");
  const affectsPlayback = (nodes: NodeList) => {
    for (const node of nodes) {
      if (node.nodeType !== 1) continue;
      const element = node as Element;
      if (element.matches(selector) || element.querySelector(selector)) return true;
    }
    return false;
  };
  new MutationObserver((records) => {
    if (queuedPlaybackControl) return;
    for (const record of records) {
      if (affectsPlayback(record.addedNodes) || affectsPlayback(record.removedNodes)) {
        queuePlaybackControl(platform);
        return;
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
}

function queuePlaybackControl(platform: Platform): void {
  if (queuedPlaybackControl) return;
  queuedPlaybackControl = true;
  setTimeout(() => {
    queuedPlaybackControl = false;
    void controlPlaybackAndReport(platform);
  }, 250);
}

// No answer for a tab whose background is gone. Once the extension was reloaded
// or removed the call itself throws, and the flags of a farming tab it left
// open must still be cleared.
async function askPlaybackControl(platform: Platform): Promise<PlaybackControl | undefined> {
  try {
    return await browser.runtime.sendMessage({ type: "getPlaybackControl", platform });
  } catch {
    return undefined;
  }
}

async function controlPlaybackAndReport(platform: Platform): Promise<void> {
  const late = setTimeout(() => {
    if (!document.hidden) setPageFlag("smUnattended", false);
  }, ATTENDED_AFTER_MS);
  const control = await askPlaybackControl(platform);
  clearTimeout(late);

  // Signal the MAIN-world scripts: the keep-alive (keepAliveContent.ts) only
  // spoofs visibility in the managed watch tab, and a platform's own script
  // (twitchFarmingQuality.ts) only acts while nobody looks at Lurkloot's tab.
  setPageFlag("smKeepalive", Boolean(control?.managed));
  setPageFlag("smUnattended", isUnattended(control));

  const videos = [...document.querySelectorAll("video")];
  let blockedPlaybackCount = 0;

  if (control?.managed && control.keepVideosUnmuted) {
    // Our mute/unmute/replay mutations below fire volumechange/pause events; keep
    // them from re-queuing control while we are actively driving the elements.
    for (const video of videos) {
      suppressControlUntil = Date.now() + CONTROL_SUPPRESS_MS;
      controlVideo(video, platform);
      let blocked = false;
      try {
        await video.play();
      } catch {
        blocked = true;
      }
      // Safety net: if an unmute attempt still gets blocked (the browser pauses
      // the element instead of throwing), re-mute and resume so farming keeps
      // progressing — watch time is credited even while muted.
      if (blocked || video.paused) {
        blockedPlaybackCount += 1;
        video.muted = true;
        try {
          await video.play();
        } catch {
          // Nothing more we can do; telemetry will surface the stalled video.
        }
      }
    }
    suppressControlUntil = Date.now() + CONTROL_SUPPRESS_MS;
  }

  const primary = videos[0];
  await browser.runtime
    .sendMessage({
      type: "playbackTelemetry",
      platform,
      telemetry: {
        videoCount: videos.length,
        mutedVideoCount: videos.filter((video) => video.muted || video.volume === 0).length,
        unmutedVideoCount: videos.filter((video) => !video.muted && video.volume > 0).length,
        playingVideoCount: videos.filter(
          (video) =>
            !video.paused && !video.ended && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA,
        ).length,
        blockedPlaybackCount,
        documentHidden: document.hidden,
        adActive: detectAd(platform),
        readyState: primary?.readyState,
        currentTime: primary ? Math.floor(primary.currentTime) : undefined,
        duration:
          primary && Number.isFinite(primary.duration) ? Math.floor(primary.duration) : undefined,
      },
    })
    .catch(() => undefined);
}

// Markers the platform leaves in the DOM while an ad is rolling. Twitch's are
// stable data-attributes used by its own player; Kick's are still best-effort
// (video.js overlay classes / generic ad containers) and may need tuning. We
// only read the DOM here — the platform is not otherwise modified.
//
// Every selector must be anchored: substring matching (`*=`) is not safe here
// because "ad" occurs inside unrelated markers — `[data-testid*="ad"]` matched
// Kick's chat `identity-badge-*` elements ("b-ad-ge") on every channel with
// chat, which pinned `adActive` to true forever. Use `~=` for whole class
// tokens and `^=`/`$=`/exact matches for testids instead.
const AD_SELECTORS: Record<Platform, string[]> = {
  twitch: [
    '[data-a-target="video-ad-label"]',
    '[data-a-target="video-ad-countdown"]',
    ".video-player__ad-info-container",
    '[data-a-target="player-ad-notice"]',
    '[data-test-selector="ad-banner-default-text-area"]',
  ],
  kick: [
    ".vjs-ad-playing",
    ".vjs-ad-loading",
    '[class~="ad-overlay"]',
    '[data-testid="ad"]',
    '[data-testid^="ad-"]',
    '[data-testid$="-ad"]',
  ],
};

export function detectAdIn(platform: Platform, root: ParentNode): boolean {
  return AD_SELECTORS[platform].some((selector) => root.querySelector(selector) != null);
}

function detectAd(platform: Platform): boolean {
  return detectAdIn(platform, document);
}

function setPageFlag(name: "smKeepalive" | "smUnattended", active: boolean): void {
  const root = document.documentElement;
  if (!root) return;
  if (active) {
    root.dataset[name] = "1";
  } else {
    delete root.dataset[name];
  }
}

function controlVideo(video: HTMLVideoElement, platform: Platform): void {
  if (!controlledVideos.has(video)) {
    controlledVideos.add(video);
    video.addEventListener("volumechange", () => {
      if (Date.now() < suppressControlUntil) return;
      if (video.muted || video.volume === 0) {
        queuePlaybackControl(platform);
      }
    });
    video.addEventListener("pause", () => {
      if (Date.now() < suppressControlUntil) return;
      queuePlaybackControl(platform);
    });
  }

  video.defaultMuted = false;
  video.removeAttribute("muted");
  // Only unmute once the document has sticky user activation. Browsers (notably
  // Firefox) refuse to unmute media in a tab that has had no user gesture, log a
  // warning, and pause the element — so attempting it in a background watch tab
  // is pure noise. Leave it muted but playing until the user interacts.
  if (canUnmuteVideos()) {
    video.muted = false;
  }
  if (video.volume === 0) video.volume = DEFAULT_VIDEO_VOLUME;
}

function canUnmuteVideos(): boolean {
  // Browsers without the userActivation API fall back to attempting the unmute,
  // preserving the prior behavior.
  return navigator.userActivation?.hasBeenActive ?? true;
}
