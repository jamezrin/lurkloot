// Firefox writes the answer to every POST to its disk cache, under an id that no later
// request can match, so it is never read again and only pushes out what other sites keep
// there. Twitch sends no Cache-Control with its GraphQL answers, and every one of them
// answers a POST. This rule adds it to them as they arrive.
//
// A fetch with `cache: "no-store"` would keep them off the disk too, but it puts
// `Cache-Control: no-cache` and `Pragma: no-cache` on the request. With the rule, Twitch
// gets the same request as before. Chrome never stores the answer to a POST, so only
// Firefox installs it.

const TWITCH_ANSWER_RULE_ID = 9201;

export interface TwitchAnswerRule {
  id: number;
  priority: number;
  action: {
    type: "modifyHeaders";
    responseHeaders: { header: string; operation: "set"; value: string }[];
  };
  condition: {
    initiatorDomains: string[];
    requestDomains: string[];
    requestMethods: string[];
  };
}

export interface SessionRulesApi {
  updateSessionRules(options: {
    removeRuleIds: number[];
    addRules: TwitchAnswerRule[];
  }): Promise<void>;
}

// Only POSTs: an answer to a GET can be used again, and a stored one changes the next
// request (If-None-Match). Only the extension's own: twitch.tv's pages keep their cache.
export function twitchAnswerRule(extensionHost: string): TwitchAnswerRule {
  return {
    id: TWITCH_ANSWER_RULE_ID,
    priority: 1,
    action: {
      type: "modifyHeaders",
      responseHeaders: [{ header: "cache-control", operation: "set", value: "no-store" }],
    },
    condition: {
      initiatorDomains: [extensionHost],
      requestDomains: ["gql.twitch.tv"],
      requestMethods: ["post"],
    },
  };
}

// A session rule, which Firefox keeps in memory and drops with the browser or the
// extension. Apart from the Origin rules, which platform sockets wait for: nothing may
// depend on this one. Without it Firefox stores the answers, and all else is the same.
export async function keepTwitchAnswersOffDisk(
  api: SessionRulesApi | undefined,
  extensionHost: string,
): Promise<void> {
  const rule = twitchAnswerRule(extensionHost);
  await api?.updateSessionRules({ removeRuleIds: [rule.id], addRules: [rule] }).catch(() => {});
}
