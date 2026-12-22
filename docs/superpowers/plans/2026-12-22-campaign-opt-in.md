# Campaign Opt-In Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a per-platform mode that farms only the campaigns a user picks, with small Farm and Exclude buttons on each campaign card.

**Architecture:** Two additive platform settings hold the mode and the picks. The shared `evaluateCampaignFarming` returns a new last-resort rejection, `not_picked`, so the engine and popup agree without a scheduler rule. Pure functions in one shared module produce every settings patch.

**Tech Stack:** TypeScript, React, Tailwind, Base UI, Vitest, pnpm workspace.

**Spec:** `docs/superpowers/specs/2026-12-22-campaign-opt-in-design.md` (and the mockup beside it)

## Global Constraints

- Default mode is `"all"`; behaviour there is unchanged except for the small Exclude button.
- An id in both lists counts as excluded.
- `not_picked` is returned only where the result would otherwise be `farmable: true`.
- Picks never pin, rank, or extend to a game's future campaigns.
- Claiming is not narrowed: a ready reward is claimed whether picked or not.
- No settings migration and no schema version bump.
- Diagnostics are English literals. Never add `diagnostic*` locale keys.
- Locale bodies other than English are translated by inexpensive subagents (Task 6), not by the implementer.
- No `platform === …` branches in shared or core code for this feature.
- Work in `.worktrees/campaign-opt-in` on `feat/campaign-opt-in`. Run `pnpm install --frozen-lockfile` once before Task 1.

## Review Focus

1. Two campaigns picked in quick succession: both stay picked (Task 4).
2. Picking a campaign something else blocks, such as a blocked game: it stays in Skipped with that reason and does not look farmable (Tasks 2 and 4).
3. Every pick has expired and new campaigns are waiting: nothing is farmed and the empty state explains why (Tasks 3 and 4).
4. Turning the mode on while a campaign is part-way: it keeps farming, including when another platform or account is being edited in Settings (Tasks 1 and 5).
5. Importing settings from a build without these keys: the mode is "all" and nothing stops farming (Task 1).

## Files

| File | Responsibility |
| --- | --- |
| `packages/shared/src/campaignPicks.ts` (new) | Mode values, normalization, pick test, settings patches |
| `packages/shared/src/models.ts`, `settings.ts`, `package.json` | Setting types, defaults, export |
| `packages/shared/src/campaignFarming.ts` | `not_picked` rejection |
| `packages/core/src/core/scheduler.ts`, `background/reporting.ts` | Idle reason, label, no-drops-left |
| `packages/cli/src/settings.ts`, `config.ts` | Config keys |
| `packages/ui/src/drops.tsx`, `queue.tsx` | Card buttons, Not picked group |
| `packages/ui/src/rewardFilterMenu.tsx`, `settingsRegistry.tsx`, `settings.tsx`, `Popup.tsx` | Mode control and wiring |

---

### Task 1: Settings and transitions

**Files:**
- Create: `packages/shared/src/campaignPicks.ts`, `packages/extension/tests/campaignPicks.test.ts`
- Modify: `packages/shared/src/models.ts`, `packages/shared/src/settings.ts`, `packages/shared/package.json` (export `./campaignPicks`), `packages/shared/src/failureReport.ts`, `packages/cli/src/settings.ts`, `packages/cli/src/config.ts`, `packages/ui/src/demo.ts`
- Test: also `packages/extension/tests/settings.test.ts`, `settingsExportImport.test.ts`, `packages/cli/tests/settings.test.ts`, `inertSettings.test.ts`, `settingsStore.test.ts`, `config.test.ts`

**Interfaces — Produces:**

```ts
// models.ts
export type CampaignMode = "all" | "picked";
// PlatformSettings, beside excludedCampaignIds:
campaignMode: CampaignMode;
pickedCampaignIds: string[];

// campaignPicks.ts
export const CAMPAIGN_MODES: readonly CampaignMode[]; // ["all", "picked"]
export const DEFAULT_CAMPAIGN_MODE: CampaignMode; // "all"
export function normalizeCampaignMode(value: unknown): CampaignMode;
export type CampaignChoiceSettings = Pick<
  PlatformSettings,
  "campaignMode" | "pickedCampaignIds" | "excludedCampaignIds" | "campaignPins"
>;
export type CampaignChoicePatch = Partial<CampaignChoiceSettings>;
export function awaitsPick(
  campaignId: string,
  settings: Pick<PlatformSettings, "campaignMode" | "pickedCampaignIds">,
): boolean;
export function togglePickPatch(settings: CampaignChoiceSettings, id: string): CampaignChoicePatch;
export function toggleExclusionPatch(settings: CampaignChoiceSettings, id: string): CampaignChoicePatch;
export function campaignModePatch(
  settings: CampaignChoiceSettings,
  mode: CampaignMode,
  openCampaigns: readonly Pick<DropCampaign, "id" | "rewards">[],
): CampaignChoicePatch;
```

`openCampaigns` means campaigns that are neither completed nor expired; the caller filters. This module must not import `campaignFarming` or `campaignFilters`, which import it.

- [ ] **Step 1: Write failing transition tests** in `campaignPicks.test.ts`

```ts
const base = { campaignMode: "picked", pickedCampaignIds: [], excludedCampaignIds: [], campaignPins: [] } as const;
const choice = (patch = {}) => ({ ...structuredClone(base), ...patch }) as CampaignChoiceSettings;
const open = (id: string, watchedMinutes = 0, status = "locked") =>
  ({ id, rewards: [{ id: `${id}-r`, name: id, requiredMinutes: 60, watchedMinutes, status }] }) as DropCampaign;

it.each([
  ["undecided", choice(), { pickedCampaignIds: ["a"], excludedCampaignIds: [] }],
  ["picked", choice({ pickedCampaignIds: ["a", "b"] }), { pickedCampaignIds: ["b"], excludedCampaignIds: [] }],
  ["excluded", choice({ excludedCampaignIds: ["a", "b"] }), { pickedCampaignIds: ["a"], excludedCampaignIds: ["b"] }],
  // Excluded wins, so Farm on an id in both lists must farm it.
  ["in both lists", choice({ pickedCampaignIds: ["a"], excludedCampaignIds: ["a"] }), { pickedCampaignIds: ["a"], excludedCampaignIds: [] }],
])("Farm on a campaign that is %s", (_n, s, expected) => expect(togglePickPatch(s, "a")).toEqual(expected));

it.each([
  ["undecided", choice(), { pickedCampaignIds: [], excludedCampaignIds: ["a"] }],
  ["picked", choice({ pickedCampaignIds: ["a", "b"] }), { pickedCampaignIds: ["b"], excludedCampaignIds: ["a"] }],
  ["excluded", choice({ excludedCampaignIds: ["a"] }), { pickedCampaignIds: [], excludedCampaignIds: [] }],
])("Exclude on a campaign that is %s", (_n, s, expected) => expect(toggleExclusionPatch(s, "a")).toEqual(expected));

it("picks pinned and started campaigns when the mode is switched on", () => {
  const s = choice({ campaignMode: "all", pickedCampaignIds: ["old"], excludedCampaignIds: ["no"], campaignPins: ["pin", "gone"] });
  expect(campaignModePatch(s, "picked", [open("pin"), open("started", 5), open("earned", 60, "claimed"), open("new"), open("no", 5)]))
    .toEqual({ campaignMode: "picked", pickedCampaignIds: ["old", "pin", "started", "earned"] });
});
it("changes only the mode when switched back", () =>
  expect(campaignModePatch(choice({ pickedCampaignIds: ["a"] }), "all", [open("b", 5)])).toEqual({ campaignMode: "all" }));
it("waits for a pick only in picked mode", () => {
  expect(awaitsPick("a", choice())).toBe(true);
  expect(awaitsPick("a", choice({ pickedCampaignIds: ["a"] }))).toBe(false);
  expect(awaitsPick("a", choice({ campaignMode: "all" }))).toBe(false);
});
```

- [ ] **Step 2: Write failing settings tests.** In `settings.test.ts`: `mergeSettings(undefined)` gives `"all"` and `[]` on both platforms; `campaignMode: "some"` becomes `"all"`; `pickedCampaignIds: [" Abc ", "abc", "Abc"]` becomes `["Abc", "abc"]`. In `settingsExportImport.test.ts`: `campaignMode: "picked"` with picks survives a round trip, and a document without the keys imports as `"all"` with `[]`. In the CLI's `settings.test.ts`:

```ts
expect(() => parseCliSettings({ platform: { kick: { campaignMode: "some" } } }))
  .toThrow(/"platform.kick.campaignMode" must be one of: all, picked/);
```

- [ ] **Step 3: Run to verify they fail**

Run: `pnpm --filter @lurkloot/extension exec vitest run tests/campaignPicks.test.ts tests/settings.test.ts tests/settingsExportImport.test.ts && pnpm --filter @lurkloot/cli exec vitest run tests/settings.test.ts`
Expected: FAIL (module and keys missing).

- [ ] **Step 4: Implement** the module and settings. Normalize picks with the existing `normalizeIdList`. "Started" is any reward with `watchedMinutes > 0` or `isRewardObtained`. Add `campaignMode` to `farmingSettingsEntries` in `failureReport.ts`; never add the ids there.

- [ ] **Step 5: Add both keys to the CLI:** the two per-platform key lists, the mode check beside `categoryMode`'s, normalization in the settings builder, and the `config.ts` template beside `excludedCampaignIds` with these comments:

```jsonc
// Which campaigns are farmed: "all" (unless excluded) or "picked" (only
// the IDs in pickedCampaignIds).
"campaignMode": "all",
// This platform's campaign IDs to farm when campaignMode is "picked".
"pickedCampaignIds": [],
```

Register both in `inertSettings.test.ts` as `engine("scheduler campaign filter")`, and add non-default values to the `settingsStore.test.ts` fixtures. Update any exact-shape expectation in `config.test.ts`.

- [ ] **Step 6: Verify**

Run: `pnpm -r typecheck && pnpm --filter @lurkloot/cli test && pnpm --filter @lurkloot/extension exec vitest run tests/campaignPicks.test.ts tests/settings.test.ts tests/settingsExportImport.test.ts tests/failureReport.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit** `feat(settings): store campaign mode and picked campaigns`

---

### Task 2: Evaluation

**Files:**
- Modify: `packages/shared/src/campaignFarming.ts`, `packages/core/src/core/scheduler.ts` (label map), `packages/ui/src/drops.tsx` (`REJECTION_KEYS`), `packages/locales/messages/en.json`, `docs/campaign-farmability-visibility.md`
- Test: `packages/extension/tests/campaignFarming.test.ts`

**Interfaces:**
- Consumes: `awaitsPick`.
- Produces: `CampaignFarmingRejectionCode` includes `"not_picked"`; label `"not picked"`; locale key `campaignRejectionNotPicked`: "You have not picked this campaign."

- [ ] **Step 1: Write failing tests** using that file's `campaign`, `settings` and `pinsOnly` helpers

```ts
describe("only the campaigns the user picks", () => {
  const picked = { campaignMode: "picked" } as const;
  const code = (c: DropCampaign, twitch: Partial<PlatformSettings>) => {
    const result = evaluateCampaignFarming(c, settings({}, twitch), { now: NOW });
    return result.farmable ? "farmable" : result.code;
  };
  it("farms a campaign only once it is picked", () => {
    expect(code(campaign(), picked)).toBe("not_picked");
    expect(code(campaign(), { ...picked, pickedCampaignIds: ["campaign"] })).toBe("farmable");
    expect(code(campaign(), { campaignMode: "all" })).toBe("farmable");
  });
  it("lets an exclusion win over a pick", () =>
    expect(code(campaign(), { ...picked, pickedCampaignIds: ["campaign"], excludedCampaignIds: ["campaign"] })).toBe("excluded"));
  it("does not farm an unpicked campaign for a pin", () =>
    expect(code(campaign(), { ...picked, campaignPins: ["campaign"] })).toBe("not_picked"));
  it("holds back an unpicked campaign whose reward is ready", () => {
    const ready = campaign();
    ready.rewards[0]!.status = "claimable";
    ready.rewards[0]!.watchedMinutes = 60;
    expect(code(ready, picked)).toBe("not_picked");
  });
  it("gives any other reason first, then the missing pick", () => {
    const blockers = campaignFarmingBlockers(campaign(), settings({}, { ...picked, ...pinsOnly() }), { now: NOW });
    expect(blockers.map((b) => b.code)).toEqual(["not_pinned", "not_picked"]);
  });
  it("keeps a blocked game's reason after its campaign is picked", () => {
    const c = campaign({ gameId: "1", gameName: "Rust" });
    expect(code(c, { ...picked, pickedCampaignIds: ["campaign"], blockedCategories: [{ id: "1", name: "Rust" }] })).toBe("category_blocked");
  });
});
```

Also assert that an unpicked subscription-only campaign returns `subscription_required`, and an infeasible one returns `insufficient_time`.

- [ ] **Step 2: Run** `pnpm --filter @lurkloot/extension exec vitest run tests/campaignFarming.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Replace both `return { farmable: true }` exits in the reward loop with one shared result that is `rejected("not_picked")` when `awaitsPick`. In `withBlockerLifted`, lift it by appending the id to `pickedCampaignIds`. Leave `campaignEligibleClass` alone: it has no callers. Add the code to both `Record` maps, the English string, and a final gate in the doc's flowchart and prose.
- [ ] **Step 4: Run** the same test plus `tests/campaignFilters.test.ts`, then `pnpm -r typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(scheduler): hold back campaigns the user has not picked`

---

### Task 3: Engine behaviour

**Files:**
- Modify: `packages/core/src/core/scheduler.ts` (`noEligibleCampaignReason`), `packages/core/src/background/reporting.ts` (`isDropsExhausted`)
- Test: `packages/extension/tests/scheduler.test.ts`, `stateTransaction.test.ts`, `backgroundController/reporting.test.ts`

**Interfaces — Consumes:** `awaitsPick`, rejection code `not_picked`.

- [ ] **Step 1: Write failing scheduler tests** modelled on "farming only pins skips campaigns the user has not pinned"
  - Nothing picked: `action` is `"idle"`, `reason` contains `"No campaigns picked"`, `listCandidateChannels` is not called.
  - The only pick is expired, another campaign is unpicked: idle, `reason` contains `"No picked campaigns are eligible"`.
  - One of two campaigns picked: the picked one is chosen even when the other ends sooner.
  - Using the file's full-tick harness: with nothing picked and tabs allowed, 180 one-minute ticks open no tab; then picking the campaign makes the next tick watch it; then un-picking makes the next tick stop watching it.
- [ ] **Step 2: Write a test in `stateTransaction.test.ts`:** `settingsPatchEffects` returns `{ twitch: "discovery" }` for a twitch patch of `campaignMode` and for one of `pickedCampaignIds`. This guards existing behaviour, so it passes at once.
- [ ] **Step 3: Write failing notification tests** in `reporting.test.ts`, in picked mode with one picked and one unpicked active campaign
  - The pick goes from unfinished to claimed: "No drops left" fires once, and not again on the next tick.
  - `pickedCampaignIds` is empty: it never fires.
- [ ] **Step 4: Run** `pnpm --filter @lurkloot/extension exec vitest run tests/scheduler.test.ts tests/stateTransaction.test.ts tests/backgroundController/reporting.test.ts`. Expected: only the Step 1 and 3 tests that need new code FAIL.
- [ ] **Step 5: Implement.**
  - Idle reason, straight after the "Only pins farm" block: if any non-excluded campaign evaluates to `not_picked`, return `"No picked campaigns are eligible"` when a discovered, non-excluded campaign is picked, else `"No campaigns picked"`.
  - No drops left: in picked mode, require a non-empty `pickedCampaignIds` and judge only campaigns that do not `awaitsPick`. Keep the existing stored-campaigns guard. Both the previous and next state are judged with current settings, so switching mode does not fire it.
- [ ] **Step 6: Run** the Step 4 command. Expected: PASS.
- [ ] **Step 7: Commit** `feat(scheduler): explain and report when picked campaigns run out`

---

### Task 4: Card buttons and the Not picked group

**Files:**
- Modify: `packages/ui/src/drops.tsx`, `queue.tsx`, `types.ts`, `viewModels.ts`, `Popup.tsx`, `packages/locales/messages/en.json`
- Test: `packages/extension/tests/queueView.test.tsx`, `queueRenders.test.tsx`, `popupPlatformPins.test.tsx` (or its nearest popup-save sibling)

**Interfaces:**
- Consumes: `togglePickPatch`, `toggleExclusionPatch`, `not_picked`.
- Produces: `CampaignView.picked: boolean`; `CampaignCard` props `campaignMode: CampaignMode` and `onTogglePick?(id: string): void | Promise<void>`; `QueuePanel` props `campaignMode` and `onTogglePick(id)`. Test hooks: `data-campaign-farm`, `data-campaign-exclude-quick`, group name `not-picked`.

English copy:

| Key | Message |
| --- | --- |
| `campaignFarm` | Farm |
| `campaignFarmHint` | Farm this campaign |
| `campaignFarmUndo` | Picked. Click to stop farming it |
| `campaignExcludeQuick` | Exclude this campaign |
| `campaignExcludeQuickUndo` | Excluded. Click to undo |
| `queueNotPicked` | Not picked |
| `queueEmptyNotPicked` | Nothing picked yet. Press Farm on a campaign below. |

- [ ] **Step 1: Write failing queue tests**
  - Picked mode, one campaign each picked, undecided and excluded: they sit in the queue, `not-picked` and `skipped` groups. `not-picked` is expanded on mount, comes before `action-required`, and shows its count.
  - Buttons by state in picked mode: Farm has `aria-pressed` true only when picked; Exclude only when excluded; clicking each calls `onTogglePick` / `onToggleExclude` with the id and does not expand the card.
  - All mode: no `data-campaign-farm`; a queued card has the quick Exclude; an excluded card has only its **Include** fix.
  - Upcoming campaigns have both buttons in picked mode. Finished campaigns and campaigns without watch rewards have neither.
  - A picked campaign of a blocked game is under `skipped` with its `queueFixGames` fix.
  - Nothing queued with campaigns not picked shows `queueEmptyNotPicked`; every campaign excluded shows today's empty text.
  - Search results show the same buttons. Focusing a not-picked campaign opens its group.
- [ ] **Step 2: Write a failing popup test:** clicking Farm on two campaigns without waiting for the first save ends with both ids in the last saved `pickedCampaignIds`. Excluding from the opened card's menu drops the pick in the same patch.
- [ ] **Step 3: Run** `pnpm --filter @lurkloot/extension exec vitest run tests/queueView.test.tsx tests/queueRenders.test.tsx tests/popupPlatformPins.test.tsx`. Expected: new tests FAIL.
- [ ] **Step 4: Implement the card.** Put the buttons in the collapsed row's action area, in the order fix, Farm, Exclude, Pin, chevron. Gate both on the existing `canExclude`.
  - Farm is a text button styled like `data-queue-fix` when not picked, or a 24px `Check` icon when picked. When the row also has a `fix`, an unpicked Farm is a 24px `Plus` icon so the title keeps its space.
  - Exclude is a 24px `Ban` icon styled like Pin.
  - Tooltips follow the state; `aria-label` stays `campaignFarmHint` / `campaignExcludeQuick` so `aria-pressed` carries the state. Always visible, never hover-only.
- [ ] **Step 5: Implement the queue.** Not-picked rows are `section === "skipped"` with `farmingRejection.code === "not_picked"`, removed from the Skipped list. `skippedFix` returns nothing for `not_picked`, and nothing for `excluded` in picked mode. Route picks through the stable `actions` object so memoised rows do not re-render.
- [ ] **Step 6: Wire `Popup.tsx`.** Replace the inline exclusion code with `toggleExclusionPatch`, add `togglePickPatch`, and save with `{ tickAfterSave: true, tickAfterSavePlatforms: [platform] }`. If Step 2's quick-succession test still fails, compute the patch from the latest optimistic settings, not the rendered snapshot.
- [ ] **Step 7: Run** the Step 3 command, `tests/dropsView.test.tsx`, and `pnpm -r typecheck`. Expected: PASS.
- [ ] **Step 8: Commit** `feat(queue): pick and exclude campaigns from their cards`

---

### Task 5: The mode control

**Files:**
- Modify: `packages/ui/src/rewardFilterMenu.tsx`, `queue.tsx`, `settings.tsx`, `settingsRegistry.tsx`, `Popup.tsx`, `packages/locales/messages/en.json`
- Test: `packages/extension/tests/rewardFilterMenu.test.tsx`, `settingsView.test.tsx`, `settingsSearchView.test.tsx`

**Interfaces:**
- Consumes: `CAMPAIGN_MODES`, `campaignModePatch`, `campaignSection`.
- Produces: `CampaignModeField({ value, onChange }: { value: CampaignMode; onChange(value: CampaignMode): void })`; one `Popup` handler, `changeCampaignMode(platform: Platform, mode: CampaignMode)`, passed to the Queue menu and the settings registry context as `onCampaignModeChange`.

English copy:

| Key | Message |
| --- | --- |
| `campaignModeTitle` | Campaigns to farm |
| `campaignModeDescription` | Farm every campaign Lurkloot finds, or only the ones you pick in the Queue. |
| `campaignModeAll` | All campaigns |
| `campaignModePicked` | Only ones I pick |
| `campaignModeAllHint` | Every campaign is farmed unless you exclude it. |
| `campaignModePickedHint` | Nothing is farmed until you press Farm on it in the Queue. Switching this on picks your pinned campaigns and the ones you have started. |

- [ ] **Step 1: Write failing tests**
  - The menu and Settings both show the field, with the current mode checked and its hint.
  - Choosing **Only ones I pick** saves one patch with `campaignMode: "picked"` and `pickedCampaignIds` holding the pinned and started campaigns of *the platform being edited*, checked for Kick while Twitch is the shown platform. Completed, expired and excluded campaigns are left out.
  - Choosing **All campaigns** saves only `campaignMode`.
  - The menu's reset leaves the mode alone.
  - Searching Settings for "pick" finds the row.
- [ ] **Step 2: Run** `pnpm --filter @lurkloot/extension exec vitest run tests/rewardFilterMenu.test.tsx tests/settingsView.test.tsx tests/settingsSearchView.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.** Reuse `SegmentedChoice` (`attribute="campaign"`), placed first in the Queue menu and first in the registry's Rewards to farm group as `${platform}.rewards.campaigns`. `changeCampaignMode` takes that platform's stored campaigns, drops those whose `campaignSection` is `completed` or `expired`, and saves `campaignModePatch`.
- [ ] **Step 4: Run** the Step 2 command, `tests/settingsRegistry.test.ts`, `pnpm --filter @lurkloot/app-ui test`, and `pnpm -r typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(popup): choose between all campaigns and picked ones`

---

### Task 6: Translations

**Files:** Modify the 17 non-English catalogs in `packages/locales/messages/`.

- [ ] **Step 1:** Run `pnpm locales:check`. Expected: FAIL, listing the 14 new keys (1 from Task 2, 7 from Task 4, 6 from Task 5) for each locale.
- [ ] **Step 2:** Give each locale to an inexpensive subagent (Haiku or the cheapest capable model) with the 14 English messages, the key names, and that catalog's existing wording for Farm, Exclude, Pin, Queue and Campaign. Tell it to keep "farm" as the gaming term, make the word for the button in `queueEmptyNotPicked` and `campaignModePickedHint` match its own `campaignFarm`, and keep `campaignFarm` to one short word.
- [ ] **Step 3:** Run `pnpm locales:check && pnpm locales:test`. Expected: PASS.
- [ ] **Step 4: Commit** `feat(locales): translate the campaign picking strings`

---

### Task 7: Docs and full check

**Files:** Modify `docs/architecture.md`, `packages/cli/README.md`, and in `packages/site/src/content/docs/guide/`: `popup/queue.mdx`, `choosing/campaign-order.md`, `choosing/rewards-to-farm.md`, `settings/reference.mdx`, `headless/config.md`.

- [ ] **Step 1: Guide.**
  - `queue.mdx`: a **Not picked** row in the groups table, the two card buttons, and the new skip reason.
  - `campaign-order.md`: a "Farm only the campaigns you pick" section covering what switching on picks, that a pick does not change the order, that it does not cover the game's next campaign (point to **Only selected** in Games), and that watching a channel can still advance an unpicked campaign. Add `"campaignMode": "picked"` to an "In the CLI" `config.json` example, and say to pick from the app because platforms do not show campaign IDs. Say that hand-editing the mode picks nothing automatically.
  - `rewards-to-farm.md` and `reference.mdx`: name the new setting. `headless/config.md`: list both keys if it lists `excludedCampaignIds`' siblings.
- [ ] **Step 2: Repo docs.** `architecture.md`: both settings, the rule that `not_picked` comes last, and that patches come only from `campaignPicks.ts`. CLI README: add both keys to the per-account list.
- [ ] **Step 3: Run** `pnpm verify && pnpm build:site`. Expected: PASS, including the guide wording and config example tests.
- [ ] **Step 4: Look at it.** Render the queue at the 400px popup width in light, dark and RTL, in both modes, in English and German. Titles must stay readable beside four actions. Save screenshots for the PR.
- [ ] **Step 5: Check the diff** against CLAUDE.md's Architecture Rules.
- [ ] **Step 6: Commit** `docs: explain farming only picked campaigns`
- [ ] **Step 7:** Ask the user whether to copy the build to the main checkout's output for browser testing, and whether to open the PR into `develop`.
