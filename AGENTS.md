# Repository Guidelines

## Project Structure & Module Organization

This is a TypeScript pnpm monorepo (`packages/*`, see `pnpm-workspace.yaml`) centered on a WXT WebExtension for Twitch and Kick drop farming. Ten workspace packages:

- **`packages/extension`** — the WXT extension shell. Entrypoints are in `entrypoints/`: `background.ts` wires browser lifecycle/runtime APIs to the controller, content scripts are split by platform (`kick.content.ts`, `twitch.content.ts`, `twitchKeepAlive.content.ts`), `popup/` mounts the React popup, and `app/` mounts the same popup in the window frame as a full browser tab (the popup's Open in tab). Extension-specific browser adapters and helpers live in `src/core/` (`storage.ts`, `tabs.ts`, `tabPorts.ts`, `browserTabs.ts`, `kickPageDocument.ts`, `playbackContent.ts`, `keepAliveContent.ts`, `version.ts`, `links.ts`). Tests are in `tests/**/*.test.ts`. Static assets are in `public/`. `wxt.config.ts` declares the manifest, permissions, content scripts, and localized-message copy step.
- **`packages/core`** — the browser-free farming engine imported as `@lurkloot/core`. It owns the scheduler/controller (`packages/core/src/core/scheduler.ts`, and `packages/core/src/background/controller.ts` with its owner modules in the same directory), the tab registry and its rules (browser tab mechanics are extension-only), tabless watch logic, Twitch integrity handling, and platform adapters/parsers under `packages/core/src/platforms/` (`adapter.ts`, `twitch/`, `kick/`). It must not import WXT or browser globals; `packages/extension/tests/coreBoundary.test.ts` guards this so the extension and CLI can both reuse it.
- **`packages/cli`** — the headless/Docker runtime imported as `@lurkloot/cli`. It reuses `@lurkloot/core` and `@lurkloot/shared`, provides Node transports/auth/config/storage, and builds to `dist/index.mjs`.
- **`packages/locales`** — the localized message catalog package imported as `@lurkloot/locales`. JSON catalogs live in `messages/`, and `src/index.ts` exposes the async catalog loader used by the extension and popup UI.
- **`packages/popup-ui`** — the shared React popup UI imported as `@lurkloot/popup-ui` (`Popup.tsx`, `primitives.tsx`, view components like `idleWatchlist.tsx`/`drops.tsx`/`settings.tsx`, and the rate-nudge logic), consumed by the extension popup, the site demo and the app UI.
- **`packages/app-ui`** — the full-window app UI for `lurkloot serve`, imported as `@lurkloot/app-ui`. It renders popup-ui's views in a window frame (`Popup`'s `windowFrame`) with an Accounts view of its own, over an HTTP `PopupAdapter` (`src/adapter.ts`, `src/api.ts`) that posts to the control plane and declares the CLI's host capabilities. Vite builds it to a static bundle in `dist/`; `pnpm dev:app` proxies `/v1` to a running serve and `pnpm dev:app:fixture` answers it from `fixture/controlPlane.ts`. Tests are in `packages/app-ui/tests/`. See its [README](packages/app-ui/README.md).
- **`packages/desktop`** — the desktop app imported as `@lurkloot/desktop` (#1024): a Tauri 2 shell (`src-tauri/`, Rust) that runs the bundled standalone `lurkloot serve` as a sidecar and shows its app UI in its own window, with a tray. Packaging only: it never imports `@lurkloot/core`, `@lurkloot/shared`, the CLI's sources or cycletls, and farms only through `serve`; `packages/extension/tests/desktopBoundary.test.ts` guards that. Its Rust tests run with `pnpm --filter @lurkloot/desktop test:rust` (CI: `build-desktop.yml`). See its [README](packages/desktop/README.md).
- **`packages/shared`** — framework-agnostic shared contracts imported as `@lurkloot/shared`: `models.ts`, `settings.ts`, `messages.ts`, `categories.ts`, `i18n.ts`, `logging.ts`.
- **`packages/store-sync`** — the generic Chrome Web Store listing sync, imported as `@lurkloot/store-sync`. It reads a *bundle* directory (descriptions, screenshots, promo tiles, stamped with where they came from) and drives the Developer Dashboard to match it, then reads the dashboard back. It knows nothing about Lurkloot, imports nothing outside itself, `node:` and `playwright`, and is meant to be liftable into its own repository; `tests/storeSyncBoundary.test.ts` guards that. Lurkloot's own generators (screenshots, promo tiles, descriptions) live in `packages/extension/scripts/store/` and write the bundle through its public API only. Read its [README](packages/store-sync/README.md) and the "Generating the listing content" section of [docs/chrome-web-store-submission.md](docs/chrome-web-store-submission.md) before touching either.
- **`packages/site`** — the Astro marketing site (deployed to Cloudflare Pages at `https://lurkloot.jamezrin.com`). Pages are in `src/pages/` (`index.astro`, `privacy.astro`, `changelog.astro`, and the SEO landing pages `twitch-drops-farmer.astro`/`kick-drops-farmer.astro`), changelog data is in `src/changelog.json` with types in `src/changelog.ts`, other content data is in `src/faq.ts`/`src/consts.ts`, and components/layouts/styles are alongside. It imports the real popup UI for the live demo. The user guide (`/guide`) is built with Starlight: Markdown or MDX in `src/content/docs/guide/<section>/`, with its section order in `src/guide.ts`, its look in `src/styles/guide.css`, and its footer and other overrides in `src/components/guide/`. Every page's header bar, the guide's included, is `src/components/signal/SiteBar.astro`; change the header there, not per page. It is written for people using the extension, not contributors: plain language, the popup's own English wording from `packages/locales/messages/en.json`, and no implementation details. Bold names something on screen, exactly as the popup shows it; `tests/guideWording.test.mjs` fails when a bold label is not in `en.json`, so a sentence lead-in ends with punctuation and emphasis uses italics. To show the popup, use `<GuidePopup view=… caption=… />` in an `.mdx` page, which draws the real popup with sample data rather than a screenshot. When a change alters what a user sees or does, update the guide page that describes it in the same pull request. A feature page's `support` frontmatter (extension / CLI: `yes`, `partial` or `no`, with a short note) feeds the badge under its title and the comparison table on `/guide/getting-started/extension-or-cli`; update it when a feature's CLI or extension support changes. A feature the CLI supports gets an "In the CLI" section with a ```jsonc title="config.json"``` example; `packages/cli/tests/guideConfigExamples.test.ts` loads every such example with the CLI's own config parser, so rename settings there too. Read [docs/seo.md](docs/seo.md) before editing page metadata, structured data, or either platform landing page — the two landing pages deliberately share a shell but no copy, and must not be collapsed into one templated component.

Other top-level dirs: `docs/` (architecture and store-listing notes), `scripts/` (repo tooling), and `references/` (optional, untracked local snapshots — see below).

## Build, Test, and Development Commands

Use pnpm for all package tasks. The root `package.json` orchestrates the workspace; these scripts run from the repo root and delegate to the right package via `--filter`.

- `pnpm install`: install dependencies from `pnpm-lock.yaml`.
- `pnpm dev`: run the WXT development server for Chromium.
- `pnpm dev:firefox`: run WXT for Firefox.
- `pnpm dev:site`: run the Astro site dev server.
- `pnpm dev:app` / `pnpm dev:app:fixture`: run the app UI against a local `lurkloot serve`, or against fixture data.
- `pnpm dev:desktop`: build the standalone CLI executable for this machine and run the desktop app around it (needs Rust; see `packages/desktop/README.md`).
- `pnpm test`: run every package's test script once (`pnpm -r --if-present test`).
- `pnpm typecheck`: run `tsc --noEmit` across all packages (`pnpm -r typecheck`).
- `pnpm build` / `pnpm build:firefox`: create production extension builds.
- `pnpm build:site`: build the Astro site; `pnpm build:all` builds every package.
- `pnpm knip`: report unused files, exports, types and dependencies (config in `knip.json`). An export used only in its own file drops the `export` keyword; a file or dependency knip cannot trace, such as a script run by hand, goes in `knip.json`.
- `pnpm check`: run Biome (including `noUnusedImports`), knip, script tests, the locale key check, workspace typechecks, the workspace test suites, the Astro site build and the app UI build.
- `pnpm verify`: run `pnpm check` and both browser builds.
- `pnpm zip` / `pnpm zip:firefox`: package release artifacts into `packages/extension/.output/`.
- `pnpm store:generate` (and `store:generate:screenshots` / `:promo` / `:descriptions`), `pnpm store:sync`, `pnpm store:verify`: generate the Chrome Web Store listing bundle and sync it to the Developer Dashboard. Operator tooling that needs a signed-in Chrome; see [docs/chrome-web-store-submission.md](docs/chrome-web-store-submission.md).

## Cutting a Release

Label a pull request into `main` with `release/patch`, `release/minor` or `release/major`. The label
validates the version and publishes mutable candidate artifacts; it does not modify the PR it is
applied to. Merge that PR normally with a merge commit. Prepare release then cuts `release/X.Y.Z`
from the resulting merge commit on `main`, commits the version, and opens its own PR into `main`
whose diff is only the version bump. Candidate artifacts refresh on every push to a labelled head
and on every release-branch push.

Merge the generated release PR with a merge commit; **Release** starts automatically, publishes the
GitHub release, GHCR aliases, Chrome Web Store submission and production site after approval, then a
separate `sync` job — approved on `production` in its own right — merges `main` directly into
`develop` with the dedicated sync App. A hotfix is the same flow
with `release/patch` on a PR branched from `main`. Use manual **Release** dispatch only for idempotent
recovery. Do not create or move tags by hand.

Follow [RELEASING.md](RELEASING.md) for the `preview` and `production` environments, the single release approval, credentials, Chrome Web Store publication timing, and required repository configuration.

## Coding Style & Naming Conventions

Diagnostic messages are always English literals — never add `diagnostic*` message keys to the locale catalogs, and never translate a diagnostic body. Only activity events (structured `code` + `data`, localized by the host UI) and OS notification copy are localized. Activity events get their English diagnostic counterpart automatically from `packages/core/src/core/activityDiagnostics.ts`, so do not hand-write a diagnostic next to an activity emit.

Message catalogs (`packages/locales/messages/*.json`), Chrome Web Store descriptions (`packages/extension/store-descriptions/*.txt`), and store artwork copy (`packages/popup-ui/src/storeArtworkCopy.ts`) are token-heavy. Delegate each locale's translation to an inexpensive subagent — Haiku, Luna, or the cheapest capable model in the live catalog — and integrate what it returns. The implementing agent wires locale types, loaders, options, tests, and docs; it does not translate those bodies itself on a high-cost model (Opus, Sol, and similar). Preserve `$1` placeholders and brand names, keep "farm" as the gaming term, and do not add `diagnostic*` keys.

Use strict TypeScript and ES modules. Keep imports explicit and prefer `type` imports for types. Follow the existing two-space indentation, double quotes, semicolons, and camelCase functions/variables. Use PascalCase for React components and TypeScript types. Put cross-package types, models, and settings in `@lurkloot/shared` rather than duplicating them. Keep platform behavior behind `PlatformAdapter`; do not mix Twitch/Kick parsing logic into scheduler or UI code.

## Architecture Rules

[docs/architecture.md](docs/architecture.md) describes who owns what. Check your diff against these rules before you open or update a pull request, without waiting to be asked for an architecture review. Fix what breaks them, or say in the PR description why a rule does not apply.

- **Platform behavior sits behind a platform seam.** Twitch and Kick logic belongs in `PlatformAdapter` and `packages/core/src/platforms/<platform>/`. Extension-only browser behavior goes in a platform module under `packages/extension/src/core/`, such as `kickPageDocument.ts`, which `entrypoints/background.ts` wires in. Shared mechanics (the scheduler, the controller, `browserTabs.ts`, `tabPorts.ts`, `tabs.ts`) take that behavior as an injected function or a `Partial<Record<Platform, …>>` map. Do not add a `platform === "kick"` or origin-string branch to choose behavior in them.
- **Injected platform code inspects; the owner acts.** A hook returns data or a verdict. It does not close tabs, write state or decide recovery. The module that owns the resource acts on the verdict and applies the user's settings, such as `autoCloseFinishedDrops`. A hook that needs to close or retry is a sign the seam is in the wrong place.
- **One implementation per side effect.** Tabs close only through `closeTab` in `browserTabs.ts`; a guard test in `browserTabs.test.ts` enforces that. Do not copy a helper (abort racing, waiting for a tab to load, closing) into a second module. Export or move the one that exists.
- **Keep ownership until the resource is gone.** A failed close can leave the tab open. Forget or replace a managed tab only after `closeOwnedTab` reports it closed or gone, and never open a replacement beside one that is still open.
- **A state belongs to the code that writes it.** Before you map a failure to a state, check who else writes that state and when. Auth health is rewritten by the auth probe on every tick, so a failure of one page, tab or route must not be reported as an auth status. Make it a platform error, which gets backoff, or a typed error the scheduler handles. Do not reuse an error kind for a different failure, such as `security_policy_blocked` for a tab that would not close, when a consumer turns that kind into user-visible state.
- **Trace failures across ticks.** Follow a new failure path through the next tick and on to its steady state. Every path that opens a managed tab, including one that is rejected and closed again, must report the open with `recordManagedTabOpen` and must eventually stop. A backoff alone does not stop it: the 30-minute cap still reopens forever, and backoff spaces opens past the churn window. When a failure can persist, add a test that drives hours of ticks and asserts the opens end.
- **Guard invariants with tests and docs.** When you add a seam, a module or an invariant, add or extend a test that enforces it, not just a comment, and update `docs/architecture.md`.

## Reference Implementations

`references/` is an optional, untracked local directory for source snapshots of similar open-source drop-farming apps (e.g. KickDropsMiner, TwitchDropsMiner). When present, use them as inspiration for platform behavior, parsing ideas, or edge cases, but adapt code to this extension's WXT, browser-session, and `PlatformAdapter` architecture. It is not committed, so don't assume it exists.

## Testing Guidelines

Tests use Vitest in a Node environment with globals enabled. Most live in `packages/extension/tests/`, which also covers `core`, `shared` and `popup-ui`; `cli`, `app-ui`, `store-sync` and `site` keep their own `tests/` directory. Add focused `*.test.ts` files matching the module being exercised, such as `scheduler.test.ts`, `parsers.test.ts`, or `version.test.ts`. Prefer deterministic unit tests with mocked adapters, browser APIs, or storage rather than live Twitch/Kick calls. Run `pnpm test` for test-only changes and `pnpm verify` before releases.

## Worktrees

**Always develop feature work in a git worktree under `.worktrees/`, never in the main checkout.**
Multiple agent sessions run against this repository at once, and the main checkout is shared: doing
feature work there lets concurrent sessions commit onto each other's branches. Create the worktree
*before* the first edit, not after the branch already has commits on it.

```bash
git fetch origin develop
git worktree add .worktrees/<short-kebab-case-description> -b <type>/<short-kebab-case-description> origin/develop
cd .worktrees/<short-kebab-case-description>
pnpm install --frozen-lockfile   # each worktree needs its own node_modules
```

Name the directory after the branch with the `<type>/` prefix dropped, so `feat/kick-daily-challenges`
lives in `.worktrees/kick-daily-challenges`. Branch from `origin/develop` — it is the integration
branch, and `main` runs ahead of it between releases. Leave the main checkout parked on `develop`.

Run `git worktree list` before starting: if a worktree for the work already exists, use it rather
than creating a second one. Remove a worktree with `git worktree remove .worktrees/<name>` once its
branch is merged.

### Testing a Worktree Build in the Browser

The user keeps the unpacked extension loaded from the main checkout's output directory
(`packages/extension/.output/chrome-mv3`, or `packages/extension/.output/firefox-mv2` for Firefox),
not from each worktree. At the end of every task that changes extension behavior, ask the user
whether they want to test it in the browser. If they do, build inside the worktree and copy the
result into the main checkout's output directory, so they only need to reload the extension:

```bash
# from .worktrees/<name>
pnpm build # or pnpm build:firefox
rsync -a --delete packages/extension/.output/chrome-mv3/ "$(git rev-parse --path-format=absolute --git-common-dir)/../packages/extension/.output/chrome-mv3/"
```

Copy even when the main checkout is on a different branch or commit than the worktree. `.output/`
is gitignored, so the copy does not touch the main checkout's HEAD or working tree. Do not check
out, reset or build in the main checkout to do this. Keep the destination directory and replace
only its contents, as `rsync --delete` does, so the browser's loaded path stays valid.

## Commit & Pull Request Guidelines

Follow [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/) using `<type>[optional scope]: <description>`. Use lowercase types and imperative, present-tense descriptions without a trailing period. Keep commits focused and use a scope when it adds useful context, such as `feat(popup): add schedule refresh button` or `fix(scheduler): refresh viewer counts`.

Use these commit types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, and `revert`. Mark breaking changes with `!` before the colon and explain them in a `BREAKING CHANGE:` footer. Release commits use `chore(release): bump version to X.Y.Z`.

Name branches `<type>/<short-kebab-case-description>`, using the same types as commits; for example, `feat/popup-schedule-refresh`, `fix/scheduler-viewer-count`, or `docs/release-process`. This repository-specific convention takes precedence over generic agent, plugin, or automation defaults such as `agent/*`; derive new branch names from this section unless the user explicitly requests another format. Use `release/X.Y.Z` for release preparation and `hotfix/<short-kebab-case-description>` for urgent production fixes. Keep established bot-generated branch formats such as `renovate/*` unchanged. Do not include issue numbers unless they help identify the work; when used, put one after the type, for example `fix/123-scheduler-timeout`.

Pull requests should include a concise summary, testing performed, linked issues when applicable, and screenshots or recordings for popup UI changes. Review the diff against [Architecture Rules](#architecture-rules) before opening or updating one. PR titles should also follow Conventional Commits so squash merges preserve a valid commit subject.

## License

The repository is licensed under Apache License 2.0; see `LICENSE`. New source files and contributions are covered by the repository license. Preserve required copyright, license, attribution, and `NOTICE` information when reusing third-party code, and record significant changes to Apache-2.0-licensed files as required by that license. Do not copy code from references or elsewhere unless its license is compatible and its obligations are satisfied.

## Security & Configuration Tips

Do not add features that store credentials, export cookies, or bypass platform detection. The extension relies on normal logged-in browser sessions and visible muted tabs. Keep `permissions` and `host_permissions` scoped to the services declared in `packages/extension/wxt.config.ts`, and document any new permission in the PR.

The headless CLI is the one deliberate exception, kept as narrow as possible (#653). Since September 2026 Twitch issues device codes only to clients that cannot see the campaign list. Full CLI discovery comes either from `auth twitch browser-login`, an Android-client sign-in the user completes in their own browser and pastes back, which needs no integrity token, or from the web client with a Kasada integrity token:

- The CLI may keep its own device-login, browser-login and imported credentials in its private auth store.
- The extension's Settings → Export credentials, a user-confirmed action, may export the Twitch and Kick login cookies plus Twitch's Kasada session cookie (`KP_UIDz-ssn`). It reads that cookie from `k.twitchcdn.net`, covered by the required `https://*.twitchcdn.net/*` host permission.
- The CLI may mint Twitch web Client-Integrity from that cookie without a browser.

Nothing else may export cookies or evade detection, and the extension itself never uses the Kasada cookie while farming.

A notification channel's own setup is the other exception to storing credentials (#1214; docs/architecture.md, "Notification Channels"). A channel such as the Discord webhook delivers alerts with a secret the user supplies, so settings may store it, and nothing more:

- Only the secret fields a channel's spec declares, in `EngineSettings.notifications`. Never a Twitch or Kick credential, a cookie or a token of the user's account.
- The secret goes only to that channel's own service, in requests the channel adapter builds. It is never exported or imported with settings (`UNEXPORTED_SETTING_KEYS`), is masked in the UI and wherever settings are printed, and never appears in a diagnostic, an event or an error.

The extension never presents its own `chrome-extension://` or `moz-extension://` origin to Twitch or Kick (#754, #792). This is the one header exception, and it is narrow (docs/architecture.md, "Platform Origins and the Socket Host"):

- Only `Origin` is ever rewritten, to the platform's own site (`https://www.twitch.tv`, `https://kick.com`), and only on requests and sockets the extension itself initiates to the platforms' domains. An opted-in Twitch Extension provider's own socket backend (`backendSocketOrigin`, Fortnite today) presents that extension's Twitch frame origin, `https://<extension-id>.ext-twitch.tv` (#798). Never rewrite other identity headers (`User-Agent`, `Referer`, cookies, client hints).
- HTTP: dynamic declarativeNetRequest rules (`packages/extension/src/core/platformRequestOrigin.ts`, `declarativeNetRequestWithHostAccess`) on non-GET/HEAD requests.
- Sockets on Chrome: every platform socket opens in the offscreen socket host's Worker (`entrypoints/socketHost/`, the `offscreen` permission), where websocket-only DNR rules reach them; Chrome never applies DNR to a service-worker socket. The host opens only the URLs in `src/core/socketProfiles.ts`, reads no cookies or credentials, never sends anything the worker did not, and drops chat before it crosses to the worker. The worker mints every token through the platforms' own APIs.
- Sockets on Firefox: a blocking `webRequest` listener (`src/core/platformSocketOrigin.ts`, `webRequestBlocking`) on the background page's own sockets only.
- A socket whose Origin cannot be set stays closed (`src/core/socketAdmission.ts`). A new platform socket needs a profile, its `wss://` host permission, and a domain in the socket rules.

## Manually Reproducing Platform GQL Requests

When a user needs to hand-run a Twitch GQL query (e.g. DevTools console) to inspect live data
outside the extension, base it on the actual transport, not assumptions:

- Twitch auth is an explicit `Authorization: OAuth <auth-token>` header built from the `auth-token`
  cookie value (see the `authorization` header line in `packages/core/src/core/transport.ts` and the
  integrity comments in `packages/core/src/platforms/twitch/index.ts`) — it is **not** cookie-based
  `fetch` credentials. A repro using `credentials: "include"` instead of the header will fail
  cross-origin CORS in ways that look unrelated to auth (e.g. a wildcard-`Access-Control-Allow-
  Origin` error), wasting a debugging round-trip.
- `auth-token` is a live session credential. Never ask a user to paste one into chat or a durable
  file; scratch scripts only, and tell them to clear it afterward.
- Don't trust this repo's own vendored GQL query text (`packages/core/src/platforms/twitch/
  inventory/{v1,v2}.ts`, `index.ts`) as a guaranteed match for Twitch's *current* live schema before
  sending it. GraphQL validates every selected field's existence against the live schema even
  behind an `@include(if: false)` directive or an unused operation variable, so drift shows up as
  a normal-looking GQL error (`Cannot query field ...`, `Variable ... is never used`) that reads
  like a typo but can actually mean Twitch's schema moved out from under the vendored query. Treat
  those errors as a signal to check for schema drift, not just fix syntax and retry blindly.
