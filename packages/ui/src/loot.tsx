import type { DropCampaign, DropReward, Platform, RewardCodeRecord } from "@lurkloot/shared/models";
import { rewardCodeKey } from "@lurkloot/shared/rewardCodes";
import { Gift } from "lucide-react";
import type React from "react";
import { useT } from "./context";
import { EmptyPanel, ImageWithFallback } from "./primitives";
import { type RewardCodeActions, RewardCodeRow } from "./rewardCodes";
import { matchesSearch } from "./settingsSearch";

export type LootItem = { campaign: DropCampaign; reward: DropReward };

export const lootKey = ({ campaign, reward }: LootItem): string =>
  rewardCodeKey({ campaignId: campaign.id, rewardId: reward.id });

/** The same words the campaign search goes by: game, campaign and reward. */
export function filterLoot(loot: readonly LootItem[], query: string): readonly LootItem[] {
  return loot.filter(({ campaign, reward }) =>
    matchesSearch(
      [
        campaign.gameName ?? "",
        campaign.brand ?? "",
        campaign.name,
        reward.name,
        ...(reward.benefits ?? []).map(({ name }) => name ?? ""),
      ],
      query,
    ),
  );
}

/** The rewards claimed from the listed campaigns. It has no record of its own,
 * so a campaign that leaves the lists takes its rewards with it; the line above
 * the rows says so. A reward that came with a code has the code's actions in its
 * row. */
export function LootList({
  loot,
  platform,
  codes,
}: {
  loot: readonly LootItem[];
  platform?: Platform;
  // The codes to show beside their reward, by lootKey.
  codes?: RewardCodeActions & { byReward: ReadonlyMap<string, RewardCodeRecord> };
}): React.ReactElement {
  const t = useT();
  if (loot.length === 0) return <EmptyPanel>{t("completedLootScope")}</EmptyPanel>;
  return (
    <div data-loot className="space-y-1.5">
      <p className="px-1 text-meta text-zinc-500 dark:text-zinc-400">{t("completedLootScope")}</p>
      <ul className="grid grid-cols-1 items-start gap-1 @lg:grid-cols-2">
        {loot.map((item) => {
          const { campaign, reward } = item;
          const code = codes?.byReward.get(lootKey(item));
          const source = campaign.gameName ?? campaign.brand;
          return (
            <li
              key={lootKey(item)}
              data-loot-reward={reward.id}
              className="min-w-0 space-y-2 rounded-xl border border-zinc-200 bg-white px-2.5 py-2 shadow-sm dark:border-zinc-800 dark:bg-zinc-900"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-zinc-100 text-zinc-400 dark:bg-zinc-800">
                  <ImageWithFallback
                    src={reward.imageUrl}
                    alt=""
                    fit="contain"
                    zoom
                    fallback={<Gift size={16} aria-hidden />}
                  />
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-title font-medium leading-tight text-zinc-900 dark:text-zinc-100">
                    {reward.name}
                  </span>
                  <span className="block truncate text-body leading-tight text-zinc-500 dark:text-zinc-400">
                    {[source, campaign.name].filter(Boolean).join(" · ")}
                  </span>
                </span>
              </div>
              {platform && codes && code ? (
                <RewardCodeRow
                  inline
                  platform={platform}
                  record={code}
                  onReveal={codes.onReveal}
                  onMarkRedeemed={codes.onMarkRedeemed}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
