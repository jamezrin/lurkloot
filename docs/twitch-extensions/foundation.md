# Twitch Extension foundation (#507)

The integration runs fully tabless. Authorization acquisition and provider
activity use the privileged background; neither requires a Twitch tab or an
overlay iframe. Work is tracked in draft #541. The popup exposes independent provider opt-ins
and separate collapsible NoPixelV/Fortnite drop sections below tips as soon as each is enabled; the
watch status row contains the current channel and selection reason. Takeover actions have a separate opt-in, off by default.

The authoritative design, public protocol evidence and credential-safe live
validation instructions are in
[the tabless design](../superpowers/specs/2026-09-12-tabless-twitch-extensions-design.md).

## Implemented

- Core exports the channel and session host from `@lurkloot/core/extensions/host` (#1086).
  Its ports cover permission decisions, settings and state, credential-free lane memory,
  viewer login, event publication, tick requests and provider drivers. The extension binds
  them to its existing browser services, including the admitted Fortnite socket and NoPixelV
  fetch. The CLI binds the same driver factory, supplemental selector and commit hook
  to its config store, Node transports and account identity query (#1087).
- Browser-free descriptors contain optional backend origins, discovery
  categories and refresh floors. Frame registration/relay/protocol code is removed.
- The selected-channel session source uses Twitch's shipped
  `CoordinatorExtensionsForChannel` fields through an injected GQL transport and
  Client-ID. The extension supplies its existing browser session fetcher and web
  Client-ID. The CLI matches Client-ID to its imported web, Android or Smart TV
  credential. An explicit refusal for a non-web client leaves that provider idle
  until credentials change, with one warning. The CLI attempts the provider's
  Hermes broadcast subscription with every sign-in (#1105, #1101). The
  once-a-minute refresh continues when the connection or topic is refused.
  The session read runs tabless. Active
  installation, channel binding, viewer role, linked identity and expiry are
  checked; provider backends still perform cryptographic verification.
- Credentials stay within the privileged source/driver callback. Only bounded
  outcomes and validated reports reach the host. Discarded report fields are
  screened too, and summaries contain only known enum values and counters.
- The runtime coalesces channel initialization, bounds polling, renews expiring
  sessions on reconciliation and stops resources at authorization expiry.
  Stop/channel change/revocation/logout discard late session, driver and report
  results. Failed initialization aborts signal-bound resources immediately.
- Permission gating requests backend access directly from an enable gesture;
  background enable verifies a pregranted origin. Denial leaves a provider off.
  An explicit enable click records a timestamp-only intent before the native
  prompt. Background completion watches both grant and intent arrival, verifies
  the grant and consumes that intent within two minutes even if Chrome closes
  the popup. Unsolicited grants do not enable providers; disable, revocation and
  reset cancel intents, and reset drains in-flight enable requests.
  Startup verifies grants, revocation stops resources before async cleanup, and
  stale grants/verification cannot restart disabled resources. On the CLI the
  enable setting itself is consent to contact the provider backend.
- Background startup/wake, alarms, settings/scheduler changes, credential
  changes and permission removal reconcile the runtime. Snapshots attach cloned
  transient summaries; no active provider session is restored from storage.
- Provider toggles, pack opening and takeovers default off on both hosts.
  Required browser grants are unchanged; both vendor backends are optional.
  Settings places Twitch Extensions immediately after
  Twitch, with independent NoPixelV/Fortnite subgroups containing their own
  toggles. Provider enable switches sit in the group headers and remain
  available while collapsed; only provider-specific automation options appear
  inside each compact card. Group descriptions remain visible while collapsed, and search opens
  matching providers without changing stored collapse preferences.
- The NoPixel 1.1.2 driver uses Bearer auth, an initialization ping, channel
  setup, daily-watchtime reads and giveaway join/refetch. Joins are reported
  only after server membership confirms them. Definite HTTP failures can retry;
  ambiguous submissions remain guarded. Pack delivery is read separately from `/cards/packs`; watchtime completion
  does not prove issuance. A separate default-off `autoOpenPacks` opt-in uses
  `/cards/packs/{packId}/open`, at most five previously unattempted packs per
  refresh. Valid returned cards plus a reread confirming removal are required
  for activity. Ambiguous openings are guarded within the lease; cancellation
  suppresses late activity and private pack/card data never reaches reports.

- Independent discovery makes bounded directory and installation-list requests;
  it never obtains per-candidate viewer JWTs. A five-minute cache bounds scans.
  Per-platform watch-source priority controls the lane; the default is Drops,
  NoPixelV, Fortnite, then Watchlist. Completed providers release it and
  unavailable channels back off, and so does a provider that fails on every live
  channel. See [selection policy](../watch-source-priority.md).
  Normal healthy channel changes cancel active resources while preserving completed
  public summaries and their bounded cooldowns. Authority loss/reset clears them.
- The browser-free scheduler accepts a host-supplied supplemental target after
  platform, authentication and manual-pause gates. Supplemental targets have
  their own heartbeat identity without invented campaign/reward IDs. Their
  tabless-only restriction disables fallback to watch tabs and cannot be lost
  through ambiguous ordinary campaign discovery.
- Fortnite repeats hello/authenticate/join and state reads on bounded reconnect.
  The reducer consumes versioned states, rejects incompatible updates atomically,
  and retains earning fields only. Captures follow observed server sprites and
  cadence; uncertain submissions are guarded across reconnect. Only authoritative
  participant count increments generate capture activity.
- Opted-in takeovers require server READY eligibility, an open interactive phase,
  channel permission and an expired cooldown. Ambiguous attempts are not replayed.
  Bounded ownership reads confirm activity; transient reads can retry. No reward-
  seen mutation is sent. Collection completion is distinct from earned rewards.
- Chromium builds require Chrome 116+ for normal WebSocket traffic to maintain
  the MV3 worker. Firefox uses its persistent MV2 background page.

![Grouped provider settings, using synthetic preview data](settings.png)

![Provider drops below tips, using synthetic preview data](providers.png)

## Remaining

The [completion audit](acceptance.md) maps the requested scope to implementation
evidence and records the remaining live gates.

Authenticated background session acquisition passed the user-run read-only
popup check for both providers: HTTP 200, no GQL errors, active installation,
viewer token present, authenticated viewer and linked identity. Only public
metadata and booleans were shared. This verifies authorization acquisition,
not vendor earning. A subsequent user-run tabless NoPixelV log records a
server-confirmed giveaway join on `ssaab` at 2026-09-13T09:52:49.580Z, after
the lane moved past temporarily unavailable `hazan`. Daily watchtime growth and
Fortnite earning still need live confirmation; the unavailable-channel cause
is identified as HTTP 404 from `/channel/giveaway`. Giveaway failures now
mark only that action unavailable and preserve valid daily-pack progress;
404 is not interpreted as proof of an absent giveaway. The user screenshot
shows an authoritative daily-pack counter of 60/60, but its growth during
the tabless run has not yet been observed.
Tracking issues #507–#511 remain open for authenticated lifecycle and earning
acceptance. Synthetic tests and anonymous protocol reads do not satisfy that gate.
Both Fortnite issues are implemented together in the draft.

Provider JWTs and vendor device/session properties stay in memory. They never
enter settings, snapshots, messages, activity, diagnostics or exports. No hidden
frames, CSP modification, Origin spoofing, credential export or platform
detection bypass is part of this design.

## NoPixel evidence

The published NoPixel 1.1.2 bundles use `Authorization: Bearer ...` and expose
`/ping`, `/channel/setup`, `/cards/rewards/daily-watchtime/progress`,
`/channel/giveaway` and `/channel/giveaway/join`. The collection hook reads
`watch_time_earned` and `watch_time_required`; the giveaway hook refetches after
joining and reads `has_user_entered_giveaway`. The initialization ping is a
stale-forever read enabled for a linked viewer. The collection progress hook
currently refreshes every ten seconds; LurkLoot conservatively polls no faster
than once per minute.

Public source base:
`https://nstuq90nghenyqwqme61jgvmtp253a.ext-twitch.tv/nstuq90nghenyqwqme61jgvmtp253a/1.1.2/3d6b2e718e0d4f67822b75a68ca922b7/assets/`.
Relevant bundled assets: `Alert-D-LPMaDd.js`, `TwatterView-C2JjPIqz.js`,
`useGiveaway--y3iy8yN.js`. Tests use synthetic schemas, never live responses.

Since 1.1.3 an open giveaway carries `eligible_user_type`, which is `any`, `followers` or `subscribers`. `GET /channel/giveaway/eligibility` returns `can_join_follower_giveaways` and `can_join_subscriber_giveaways`. The overlay offers a join only to a viewer who qualifies: a followers giveaway admits followers and subscribers, and a subscribers giveaway admits subscribers. Otherwise it shows "Only for followers" or "Only for subscribers". A failed eligibility read admits neither. The driver follows the same rule (#730). It reads eligibility only for a restricted, unentered giveaway. It never joins one the viewer can't enter, or one whose audience it doesn't recognise, and it reports such a giveaway as `blocked`.

The overlay also listens on the extension's `broadcast` and `global` topics through `Twitch.ext.listen`. It parses each message as `{event, payload}` and dispatches it as `twitch.pubsub.<event>`. In 1.1.2 and 1.1.4 (`/1.1.4/6f4877431f43b6ee80531236f85b557b/`, `useGiveaway-Bn0L1YWx.js`), the giveaway hook sets the open giveaway from the `cards.giveaway.started` payload and clears it on `cards.giveaway.ended`, whose payload lists the `winners`. Its other events are `system.messages.update`, `map.event.*`, `social.posts.*` and `news.posts.*`.

LurkLoot follows the broadcast topic, `channel-ext-v1.<channelId>-nstuq90nghenyqwqme61jgvmtp253a-broadcast`, on its one Hermes connection while NoPixelV is the tabless watch source (#757). Hermes refuses that topic as an ordinary `pubsub` subscription with the user's token (seen live on 2026-10-11). Twitch's web client subscribes it as `{type: "extension", extension: {topic, token}}`, where `token` is the extension JWT for the channel, and LurkLoot does the same with its NoPixelV session JWT. It holds the JWT in memory only, and subscribes only while that session has more than a minute left. A renewed JWT retries a refused subscription. The JWT exists only once the provider session is ready, which is a moment after the tick that chose NoPixelV commits. The runtime therefore asks the controller to re-reconcile the Hermes observer (`reconcileTwitchObservers`) as soon as a session is ready, rather than waiting a minute for the next tick. This matters for the one-minute giveaway re-probes after daily watch time is complete. On either giveaway event it refreshes the driver at once, which reads and joins the giveaway as a scheduled refresh would. It reads only the event name, never the payload. Because the refresh also reads daily watch time, and is the only path when a push is missed or Hermes refuses the topic, the once-a-minute refresh stays. A pushed refresh never runs alongside another; one arriving mid-refresh runs once that one ends. The `global` topic is not followed, and nobody has yet seen a giveaway arrive on `broadcast` live. The CLI follows the same topic over its own Hermes connection for every sign-in when Twitch accepts the connection and topic (#1105, #1101). The once-a-minute refresh runs regardless of push availability.

Daily watch time accrues only while the viewer is in the channel's chat. A 2026-10-04 live A/B test showed this: during tabless farming the counter started climbing as soon as the channel's popout chat was opened. The vendor client has no presence heartbeat, and the streamer must connect their Twitch account so the backend can read the chatter list. NoPixelV therefore declares `needsChatPresence`, and the chat presence service joins the watched channel's chat (#683).

## Alienware Arena evidence (#1075)

Alienware Arena pays Arena points (ARP) for watching its approved Hive and
Partner streamers while they are live, through the "Arena Rewards Tracker"
Twitch extension (`ehc5ey5g9hoehi8ys54lr6eknomqgr`, 1.0.3, released). The
viewer links their Twitch account in Arena's account settings and grants the
tracker on a streamer's page once.

The published client is one script, `js/rewards-tracker.js`, under
`https://ehc5ey5g9hoehi8ys54lr6eknomqgr.ext-twitch.tv/ehc5ey5g9hoehi8ys54lr6eknomqgr/1.0.3/6de5133e7d34107435efbd87278535c9/`.
On `Twitch.ext.onAuthorized` it polls
`GET https://www.alienwarearena.com/twitch/extensions/track` every 60 seconds
with `x-extension-jwt` and `x-extension-channel` headers, and shows the panel
message named by the response's `state`. It reads nothing from the player or
the page. Its panel (`twitch/extensions/rewards/panel.html`) has one message per
state: `streamer_online`, `streamer_offline`, `grant_permission`,
`daily_cap_reached`, `no_channel_found`, and `logged_out`, the default it hides
only when `success` is true. While online it shows `userCurrentArp` of
`userMaxArp` (15 when absent) and `timeWatched` minutes, and treats
`userCurrentArp >= userMaxArp` as complete. It fetches no streamer list.

A user capture on 2026-12-08 (Chrome, Spain) confirmed the request: a GET with
no cookies, `Origin` the extension frame's, answered `200` with
`access-control-allow-origin: *` from `www` directly. Before the grant the JWT
had no `user_id` and the answer was `grant_permission`; after it the JWT had
`user_id` and the answer was `streamer_online` with `userCurrentArp` rising
0.4 a minute (`extraInfo.points: 0.4`) toward `userMaxArp: 15`. Arena's control
center lists its streamers in three groups, "Arena Streamers" and "Hive" at 2x
and "Partners" at the base 0.2 a minute; its logged-out `/twitch/live` page
lists the same channels without groups. The Twitch teams `alienwarehive` and
`alienwarenexus` hold some of them.

A second capture the same evening followed one session for 56 minutes on one
channel. Online answers rose 0.4 ARP a minute (1.6 at 3 minutes watched, 8 at
19). The capture holds no bodies between minutes 20 and 52, where 0.4 a
minute reaches 15 at about minute 37; from minute 52 every answer was
`daily_cap_reached`, so the cap may arrive without an online answer that
reports `userCurrentArp >= userMaxArp`. The capped answer carries only `success`, `state`, `message`
("…Come back again tomorrow!") and `ttl: 59`, with no points, which is why the
driver reports the last cap it saw. Every answer carries `ttl: 59`, matching the
60-second poll.

LurkLoot sends the same GET, so the extension presents no `Origin` and needs no
header rewrite, and the CLI's Node fetch sends none either. It maps
`grant_permission` and `logged_out` to `identity-required` (Account setup opens
Arena's quest setup page), `streamer_offline` and `no_channel_found` to
`channel-ineligible`, an online answer to `daily-arp` progress, and the cap to
`rewards-complete`. A state the client does not know is a compatibility error,
named once in a diagnostic. When Arena's day resets is not known yet; see
"Daily caps" in the architecture document. Whether ARP keeps accruing with no
Twitch tab at all, over hours, still needs a live check with a real account.

## Fortnite live schema evidence

A disposable Chromium extension-origin page on 2026-09-13, with no Twitch tab,
completed ordinary hello. Its anonymous authorization and join were rejected,
while public campaign/competition/phase/reward/catalog reads succeeded. The
actual response is `{ states: [{ type, key, version, state }] }`, not a direct
phase array. Phases include numeric `rewardThreshold`, `startsAt`,
`endInteractiveAt`, `endsAt`, and participation/completion reward IDs. The
catalog uses `epic.twitch.collectable`; rewards use `epic.clientreward`.
Only field types and collection sizes were recorded, never credentials or
vendor properties. Private participant/channel reads and actual earning were
not verified by this anonymous probe.

## Live acceptance with the installed worktree build

1. Build this worktree and load `packages/extension/.output/chrome-mv3` as an
   unpacked extension. Keep the normal Twitch login; close all Twitch channel
   tabs. The popup can be opened from the extension toolbar.
2. Run the read-only authenticated probe in the linked design. Share only its
   provider IDs and booleans; never copy raw requests, JWTs or vendor properties.
3. Enable Twitch automation and NoPixelV in Settings → Twitch extensions, and
   grant its backend access. Check the status channel and daily-pack counter
   over several minute heartbeats. Record only counter values and whether the
   count increased. A giveaway is joined only when it is open; activity must
   correspond to server-confirmed membership.
4. Disable NoPixelV, enable Fortnite and grant its backend. During an open
   interactive phase, check that collection progress increases and confirmed
   capture activity appears. Account-link and closed-phase states are expected
   setup/availability outcomes, not proof of successful earning.
5. Leave takeovers off unless you explicitly want those actions. Test disabling,
   manual pause, permission revocation, logout and browser/worker restart: resources
   must stop promptly and may recover only when their authority is restored.

Share only statuses, counters and outcome booleans. Do not share network dumps,
console objects containing credentials, cookies or vendor session properties.

## Reward delivery and opening

NoPixelV's published client reads owned unopened packs and opens them to reveal
cards; no separate daily reward claim command was found in its shipped API
client. LurkLoot now says **Watchtime complete**, displays unopened pack counts
when readable, and distinguishes unavailable delivery reads from giveaways.
Opted-in automatic opening consumes the user's unopened packs and cannot be
undone. It does not assert that a particular pack was issued for today's
watchtime merely because the counter is full.

Fortnite's shipped reward commands are `reward.list`, `participant.get`,
`participant.getParticipantPhase`, `participant.submitCapture` and the cosmetic
`participant.setRewardsSeen`. No separate earning claim command was found;
LurkLoot observes server reward state instead of inventing one, and does not
send the cosmetic mutation. Actual automatic pack opening and Fortnite reward
delivery remain live acceptance checks, not established by synthetic tests.

### Giveaway discovery after watchtime completion

Daily watchtime completion is viewer-wide; giveaways are channel-specific. After the bounded 30-minute completion deferral (capped at the next UTC day), NoPixelV discovery resumes after the last completed channel in its bounded candidate list, wrapping at the end. It competes at its configured source priority. Selection remains stable until a new provider outcome. Disable, revocation and destructive authority invalidation clear this cursor. Subsequent probes can reach other eligible giveaways while lower sources resume between probes.
