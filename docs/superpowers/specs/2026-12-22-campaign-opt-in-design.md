# Farm only the campaigns you pick

Status: awaiting approval. Mockup: `2026-12-22-campaign-opt-in-mockup.html`.

## Intent

Today Lurkloot farms every campaign it finds unless the user excludes it. Some
users want the reverse: nothing is farmed until they say so. This adds that as an
opt-in mode that works with campaign exclusions rather than replacing them.

Two routes come close and neither does the job:

- Games → **Only selected** opts in by game, not by campaign.
- Emptying the favourite and other reward groups farms only pinned campaigns.
  That is hard to find, and it makes a pin both choose and order. It stays as is.

## Goals

- A per-platform mode where a campaign is farmed only once it is picked.
- A small button on the campaign card to farm it, and one to exclude it, without
  opening the card.
- Nothing changes for anyone who does not switch modes, except the new small
  Exclude button.

## Non-goals

- Picking a campaign does not pick its game's future campaigns. Games → **Only
  selected** does that.
- No notification when a new campaign is waiting to be picked. The group's count
  shows it. This can follow separately.
- Pins, stars, blocked games and Rewards to farm keep their meaning.

It fails if it ever farms an unpicked campaign in the new mode, if a campaign goes
missing from the Queue, or if switching modes loses picks or exclusions.

## Behaviour

Setting **Campaigns to farm**, per platform:

- **All campaigns** (default)
- **Only ones I pick**

A campaign is picked, excluded or undecided. The mode only decides what happens to
undecided ones. Picks and exclusions are both kept across mode switches.

### Buttons on the collapsed card

In **Only ones I pick**:

| Campaign | Farm | Exclude |
| --- | --- | --- |
| Undecided | Picks it | Excludes it |
| Picked | Lit; click to un-pick | Drops the pick and excludes it |
| Excluded | Drops the exclusion and picks it | Lit; click to go back to undecided |

In **All campaigns** there is no Farm button. Cards have the small Exclude button,
and an excluded card keeps today's **Include** button instead. Excluding still
drops any pick; **Include** only drops the exclusion.

- Exclude here means this campaign only. Blocking the game stays in the opened
  card's **Exclude** menu, which does not change.
- The buttons appear where a campaign can be excluded today: it has watch rewards
  and is not finished. That includes Upcoming, so a campaign can be picked before
  it starts.
- Farm makes a campaign eligible. It does not pin it or move it up.
- Un-picking or excluding the campaign being farmed stops it on the refresh that
  follows the save, as excluding does today.
- Both are toggle buttons with a tooltip, an accessible name and `aria-pressed`.
  They are never revealed on hover only.

### Where a campaign is listed

A new Queue group, **Not picked**, holds exactly the campaigns that would be farmed
now if they were picked. It sits first under "Not in queue", above **Action
required**, with a count, and starts open. A campaign with another reason keeps
its group and reason: a blocked game stays in **Skipped**, and a campaign needing
a subscription stays in **Action required**.

If a user picks a campaign that something else holds back, the card gives that
reason, as it does now. If a campaign has another reason and is also unpicked, its
"then" line says so.

With nothing in the Queue and campaigns under **Not picked**, the empty state says
to press **Farm** on one. Watchlist and other watch sources carry on as when no
campaign is farmable.

### Switching to "Only ones I pick"

Switching from the UI picks every unfinished, non-excluded campaign that is pinned
or already has progress, so work under way is not dropped. Editing the CLI config
by hand does not do this. Switching back changes neither list.

### What this cannot prevent

- Twitch and Kick credit watch time by channel. Farming a picked campaign, or
  watching a Watchlist channel, can advance an unpicked one on the same channel.
- A reward that is ready is still claimed, picked or not, as for excluded
  campaigns today.

## Design

**Settings** (`@lurkloot/shared`), in `PlatformSettings`:

- `campaignMode: "all" | "picked"`, default `"all"`; invalid values become `"all"`.
- `pickedCampaignIds: string[]`, default `[]`, normalized like
  `excludedCampaignIds`.

Both are additive with safe defaults, so no migration is needed. An id in both
lists (hand-edited config) counts as excluded.

**Transitions** are pure functions in one shared module, used by every UI host:
toggle pick, toggle exclusion, and switch mode with its initial picks. The opened
card's Exclude menu and **Include** use the same ones. Each returns one platform
patch, so both lists are saved together.

**Evaluation** (`campaignFarming.ts`): add the rejection code `not_picked`. It is
returned only where the result would otherwise be `farmable: true`, on both the
claimable and the watch path. The exclusion check stays first.
`withBlockerLifted` lifts it by adding the pick. The engine and popup share this
evaluation, so the scheduler and discovery need no rule of their own.

**Engine** (`@lurkloot/core`):

- `noEligibleCampaignReason` gains "No campaigns picked", used when a platform's
  only blocker is missing picks, plus the code's diagnostic label.
- Both keys count as "discovery" settings, the existing default: a newly picked
  campaign needs its channels found.
- "No drops left" ignores unpicked campaigns in this mode and needs at least one
  picked campaign. Otherwise it would never fire after the last pick finishes.

**UI** (`@lurkloot/ui`): card buttons, the **Not picked** group and the empty
state. The mode goes in the Queue's rewards menu and in Settings → platform →
Rewards to farm, the two places **Campaigns without a linked account** already
lives. Forget excluded campaigns is unchanged.

**CLI**: accept, validate and write both keys in `config.json`; `lurkloot serve`
gets the UI from the shared package.

**Copy and docs**: new strings in every locale (translated by an inexpensive
subagent, per CLAUDE.md); guide pages `popup/queue`, `choosing/campaign-order` and
`headless/config`; `docs/architecture.md` and
`docs/campaign-farmability-visibility.md`.

## Tests

- Evaluation: each state in both modes; exclusion wins; every other blocker is
  reported before `not_picked`; the claimable path; the blocker replay ends.
- Transitions: every cell of the table above; switching both ways keeps the lists;
  initial picks take pinned and in-progress campaigns, never excluded or finished.
- Scheduler: hours of ticks with nothing picked open no tab for drops; picking
  starts farming; un-picking the current campaign stops it.
- The no-drops-left notification fires once when the last pick finishes.
- UI: the buttons per state and mode, the group, the empty state.
- Settings round trip and import without the new keys; CLI parsing and rejection
  of an invalid mode; guide config example.

## Calls made while writing this

These were not discussed; veto any of them.

1. Pinned campaigns are picked too when switching on, not only ones with progress.
2. **Not picked** is a group of its own, open by default, not part of **Skipped**.
3. The mode sits in the Queue's rewards menu and in Settings.
4. Upcoming campaigns can be picked in advance.
5. "No drops left" fires once the picked campaigns are finished.
6. No alert for new, unpicked campaigns in this first version.
