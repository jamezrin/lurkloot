import {
  createActivityMessageHandler as createHistoryMessageHandler,
  type ActivityHistoryRepository,
} from "@lurkloot/shared/activityHistory";
import { selectDiagnosticRecords } from "@lurkloot/shared/diagnostics";
import type { ActivityHistoryRecord } from "@lurkloot/shared/events";
import type { Platform } from "@lurkloot/shared/models";
import type { CoreRuntimeMessage, RuntimeMessage } from "@lurkloot/shared/messages";
import { messageSenderKind, type RuntimeMessageSender, senderMaySend } from "./messageSenders";

// The extension projects diagnostic rows from its own IndexedDB store.
export function createActivityMessageHandler(
  repository: ActivityHistoryRepository & {
    exportDiagnostics(platform: Platform): Promise<ActivityHistoryRecord[]>;
  },
) {
  const handleHistoryMessage = createHistoryMessageHandler(repository);
  return async (message: RuntimeMessage) => {
    if (message.type === "exportDiagnostics") {
      const events = await repository.exportDiagnostics(message.platform);
      return { events: selectDiagnosticRecords(events, message.platform) };
    }
    // It empties the one store both platforms share, so it cannot clear one.
    if (message.type === "clearActivity" && message.platform)
      throw new Error("The extension clears the activity of both platforms at once");
    return handleHistoryMessage(message);
  };
}

interface RuntimeMessageDispatcherDeps {
  // The extension's own origin, which tells its pages from everything else.
  extensionOrigin: string;
  exportCliCredentials(): Promise<unknown>;
  resetExtension(): Promise<unknown>;
  handleActivityMessage(message: RuntimeMessage): Promise<unknown>;
  handleTwitchExtensionMessage?(
    message: Extract<RuntimeMessage, { type: "setTwitchExtensionEnabled" }>,
  ): Promise<unknown>;
  handleCoreMessage(message: CoreRuntimeMessage, sender?: RuntimeMessageSender): Promise<unknown>;
}

export function createRuntimeMessageDispatcher(deps: RuntimeMessageDispatcherDeps) {
  return (message: RuntimeMessage, sender?: RuntimeMessageSender): Promise<unknown> => {
    // Before any handler: see messageSenders.ts.
    const senderKind = messageSenderKind(sender, deps.extensionOrigin);
    if (!senderMaySend(senderKind, message.type))
      return Promise.reject(new Error(`This sender may not send ${message.type}`));
    if (message.type === "setTwitchExtensionEnabled")
      return deps.handleTwitchExtensionMessage?.(message) ?? Promise.resolve(undefined);
    if (message.type === "exportCliCredentials") return deps.exportCliCredentials();
    if (message.type === "resetExtension") return deps.resetExtension();
    if (message.type === "getTabId") return Promise.resolve(sender?.tab?.id);
    if (
      message.type === "getActivity"
      || message.type === "getActivitySessions"
      || message.type === "exportDiagnostics"
      || message.type === "clearActivity"
    ) {
      return deps.handleActivityMessage(message);
    }
    const answer = deps.handleCoreMessage(message, sender);
    // Its answer is the whole snapshot, which a content script may not ask for.
    // The nav button's menu only sends the change.
    if (senderKind === "content" && message.type === "updateIdleWatchlist")
      return answer.then(() => undefined);
    return answer;
  };
}
