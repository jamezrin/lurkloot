import type { CoreRuntimeMessage, RuntimeSnapshot } from "@lurkloot/shared/messages";
import type { EngineSettings } from "@lurkloot/shared/models";
import { removeCampaigns } from "../core/removedCampaigns";
import { lateBound } from "./context";
import type { ControllerCalls } from "./types";

// Removing campaigns from Completed (#1238). One commit deletes them and
// records them as removed; the state transaction keeps them out from then on
// (dropRemovedCampaigns). Nothing is sent to the platform and no tick follows:
// a campaign that is over has no part in farming.
export function createRemovedCampaigns<S extends EngineSettings>(
  calls: Pick<ControllerCalls<S>, "commitState" | "reportBestEffort" | "snapshot">,
): Pick<ControllerCalls<S>, "removeCompletedCampaigns"> {
  const { commitState, reportBestEffort, snapshot } = lateBound(calls);

  async function removeCompletedCampaigns({
    platform,
    campaignIds,
  }: Extract<CoreRuntimeMessage, { type: "removeCompletedCampaigns" }>): Promise<
    RuntimeSnapshot<S>
  > {
    const result = await commitState([platform], undefined, (latest) =>
      removeCampaigns(latest, platform, campaignIds),
    );
    if (result.status === "accepted") {
      const removed =
        result.previous.campaigns[platform].length - result.state.campaigns[platform].length;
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
