import type { EngineEvent } from "@lurkloot/shared/events";
import { errorMessage } from "@lurkloot/shared/errors";
import { KickWafBlockedError } from "@lurkloot/core/kick/transport";
import {
  type Account,
  describeRepeated,
  repeatedAccounts,
  unknownAccountMessage,
} from "../accountRegistry";
import { reportCliEvents } from "../events";
import type { Logger } from "../logger";
import { type CliSettings, toEngineSettings } from "../settings";
import { type CliSettingsDocument, composeAccountSettings } from "../settingsDocument";
import type { TransportHandle } from "../transport";
import { formatDiscoveredCampaign } from "./status";

// `lurkloot discover`: one discovery pass per account, one after another, with
// each account's lines logged under its id. One that repeats another is left
// out, as `run` leaves it out. Resolves with whether every account could try,
// and the one named, if any, did. A pass that finds nothing or is refused is
// only logged.
export async function discoverAccounts(options: {
  accounts: readonly Account[];
  // Covers this account only.
  accountId?: string;
  settings: CliSettingsDocument;
  logger: Logger;
  createTransport(account: Account): Promise<TransportHandle>;
}): Promise<boolean> {
  const { accounts, logger } = options;
  const { accountId } = options;
  if (accountId !== undefined && !accounts.some(({ id }) => id === accountId)) {
    logger.error(unknownAccountMessage(accountId, accounts), accountId);
    return false;
  }
  const repeated = repeatedAccounts(accounts);
  let complete = true;
  for (const account of accounts) {
    const { id, platform } = account;
    if (options.accountId !== undefined && id !== options.accountId) continue;
    const older = repeated.get(id);
    if (older !== undefined) {
      logger.warn(describeRepeated(id, older), id);
      if (id === options.accountId) complete = false;
      continue;
    }
    const settings = composeAccountSettings(options.settings, account);
    if (!settings.platform[platform].enabled) {
      logger.info("disabled in config — skipping", id);
      if (id === accountId) complete = false;
      continue;
    }
    try {
      const transport = await options.createTransport(account);
      try {
        await discoverAccount(account, transport, settings, logger);
      } finally {
        await transport.dispose();
      }
    } catch (error) {
      logger.error(errorMessage(error), id);
      complete = false;
    }
  }
  return complete;
}

async function discoverAccount(
  { id, platform }: Account,
  transport: TransportHandle,
  settings: CliSettings,
  logger: Logger,
): Promise<void> {
  const events: EngineEvent[] = [];
  const emit = (event: EngineEvent) => events.push(event);
  const { adapter } = transport.createAdapter(platform, emit, toEngineSettings(settings));
  try {
    const campaigns = await adapter.refreshCampaigns();
    logger.info(`discovered ${campaigns.length} campaign(s)`, id);
    const marks = settings.platform[platform].subscribedRewardMarks ?? [];
    for (const campaign of campaigns.slice(0, 20)) {
      for (const line of formatDiscoveredCampaign(campaign, marks)) logger.info(line, id);
    }
  } catch (error) {
    if (error instanceof KickWafBlockedError) {
      logger.warn(
        `Cloudflare WAF blocked the request. Use the "impersonate" transport to reach Kick without a browser. (${error.message})`,
        id,
      );
    } else logger.error(errorMessage(error), id);
  } finally {
    adapter.flushRouteDiagnostics?.(emit);
    await reportCliEvents(events, logger, id);
  }
}
