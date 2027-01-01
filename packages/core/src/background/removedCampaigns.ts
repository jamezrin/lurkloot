import type { CoreRuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import type { EngineSettings, SchedulerState } from "@lurkloot/shared/models";
import { removeCampaigns, removeCampaignsFinishedByChoices } from "../core/removedCampaigns";
import { lateBound } from "./context";
import type { ControllerCalls } from "./types";

// Removing campaigns from Completed (#1238). One commit deletes them and
// records them as removed; the state transaction keeps them out from then on
// (dropRemovedCampaigns). Nothing is sent to the platform and no tick follows:
// a campaign that is over has no part in farming.
export function createRemovedCampaigns<S extends EngineSettings>(
  calls: Pick<
    ControllerCalls<S>,
    "commitState" | "readSettingsAndState" | "reportBestEffort" | "snapshot" | "withListedCampaigns"
  >,
): Pick<ControllerCalls<S>, "removeCompletedCampaigns"> {
  const { commitState, readSettingsAndState, reportBestEffort, snapshot, withListedCampaigns } =
    lateBound(calls);

  async function removeCompletedCampaigns({
    platform,
    campaignIds,
    owners,
  }: Extract<CoreRuntimeMessage, { type: "removeCompletedCampaigns" }>): Promise<
    RuntimeSnapshot<S>
  > {
    // The Rewards to farm choices decide which running campaigns Completed lists.
    const [settings] = await readSettingsAndState();
    const remove = (state: SchedulerState) =>
      removeCampaigns(
        removeCampaignsFinishedByChoices(state, platform, campaignIds, settings, owners),
        platform,
        campaignIds,
        owners,
      );
    const result = await commitState([platform], undefined, (latest) => {
      if (latest.campaigns[platform].length > 0) return remove(latest);
      // Completed may show a list no tick has stored yet. It is removed from that
      // one, and only the record is stored.
      const shown = withListedCampaigns(settings, latest);
      const { removedCampaigns, campaignHistory } = remove(shown);
      return removedCampaigns === shown.removedCampaigns
        && campaignHistory === shown.campaignHistory
        ? latest
        : { ...latest, removedCampaigns, campaignHistory };
    });
    if (result.status === "accepted") {
      const removed =
        (result.state.removedCampaigns?.[platform]?.length ?? 0)
        - (result.previous.removedCampaigns?.[platform]?.length ?? 0);
      await reportBestEffort([
        {
          category: "diagnostic",
          platform,
          level: "info",
          message: `Removed ${removed} ${removed === 1 ? "campaign" : "campaigns"} from Completed`,
        },
      ]);
    }
    return snapshot();
  }

  return { removeCompletedCampaigns };
}
