// Shared, single-source-of-truth content for the landing page.
import rootPackage from "../../../package.json" with { type: "json" };

export const SITE = {
  name: "Lurkloot",
  tagline: "Farm Twitch & Kick drops on autopilot.",
  // Used for canonical/OG absolute URLs. Mirrors astro.config `site`.
  url: "https://lurkloot.jamezrin.com",
  description:
    "Lurkloot is a free, open-source farmer for Twitch and Kick drops that runs through your own logged-in session. Use it as a browser extension, as a desktop app for Windows, macOS and Linux, or on a server with Docker — lightweight tabless mode, auto-claim, smart channel switching, and a private, no-password design. Works with Rust, Valorant, and any drops campaign.",
  // Released application version. The root package.json is the only manifest
  // that declares it (scripts/release.mjs guards that), and the browser
  // manifests are built from it. Surfaced in the SoftwareApplication structured
  // data so it cannot go stale.
  version: rootPackage.version,
} as const;

// Published headless image — built multi-arch (amd64 + arm64) on GHCR by the
// unified release workflow. Used verbatim in the CLI section's snippet.
export const DOCKER_IMAGE = "ghcr.io/jamezrin/lurkloot-cli:latest";

// The homepage section with every way to get Lurkloot. "Get Lurkloot" buttons go
// here, on every page, so a visitor picks their browser, the desktop app or the
// CLI instead of landing in one browser's store.
export const INSTALL_PATH = "/#install";

// Where the site sends people to set up the CLI: the user guide, not the
// package README, which is written for contributors.
export const CLI_GUIDE_PATH = "/guide/headless/overview";

// The desktop app's downloads, with the steps for its unsigned installers.
export const DESKTOP_GUIDE_PATH = "/guide/desktop/install";

export const EXTERNAL_URLS = {
  chrome: "https://chromewebstore.google.com/detail/lurkloot/aobaackpofkghaejdnnmpmeaiaoibhdn",
  // The listing's slug (docs/store-readiness.md, "First submission").
  firefox: "https://addons.mozilla.org/firefox/addon/lurkloot/",
  github: "https://github.com/jamezrin/lurkloot",
  ghcr: "https://github.com/jamezrin/lurkloot/pkgs/container/lurkloot-cli",
} as const;

function withCampaign(url: string, campaign: "extension_install" | "open_source"): string {
  const attributed = new URL(url);
  attributed.searchParams.set("utm_source", "lurkloot_website");
  attributed.searchParams.set("utm_medium", "referral");
  attributed.searchParams.set("utm_campaign", campaign);
  return attributed.href;
}

export const LINKS = {
  chrome: withCampaign(EXTERNAL_URLS.chrome, "extension_install"),
  firefox: withCampaign(EXTERNAL_URLS.firefox, "extension_install"),
  // On-site pages (no trailing slash, matching `trailingSlash: "ignore"`).
  privacy: "/privacy",
  changelog: "/changelog",
  guide: "/guide",
  twitchFarmer: "/twitch-drops-farmer",
  kickFarmer: "/kick-drops-farmer",
  x: "https://x.com/jamezrin",
  kofi: "https://ko-fi.com/jamezrin",
  // The open-source repo (not the profile) — surfaced across hero/CLI/footer.
  github: withCampaign(EXTERNAL_URLS.github, "open_source"),
  ghcr: withCampaign(EXTERNAL_URLS.ghcr, "open_source"),
} as const;

// The main links in the bar at the top of every page except the homepage,
// which links to its own sections. The guide's header shows the same ones.
// The header's links, the same on every page (the guide's header uses them
// too). The logo links home.
export const NAV_LINKS = [
  { href: LINKS.twitchFarmer, label: "Twitch" },
  { href: LINKS.kickFarmer, label: "Kick" },
  { href: LINKS.guide, label: "Guide" },
  { href: LINKS.changelog, label: "Changelog" },
];

// The homepage's sections, shown as a second row under its header so you can
// jump straight to one. Each href is a section id on the homepage.
export const HOME_SECTIONS = [
  { href: "#how-it-works", label: "How it works" },
  { href: "#priorities", label: "Priorities" },
  { href: "#platforms", label: "Platforms" },
  { href: "#install", label: "Ways to run it" },
  { href: "#faq", label: "FAQ" },
];
