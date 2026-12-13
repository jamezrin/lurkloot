import { mergeSchedulerState } from "@lurkloot/core/defaults";
import { parseTwitchExtensionLaneMemory } from "@lurkloot/core/extensions/host";
import { pickPlatformState } from "@lurkloot/shared/platformState";
import { isRecord } from "@lurkloot/shared/records";
import type { Account } from "./accountRegistry";
import { parseActivityFile, UnsupportedActivityVersionError } from "./activityStore";
import type { Logger } from "./logger";
import { parseDiagnostics } from "./runtime/diagnostics";
import type { AccountDocuments, DocumentStore, RuntimeStorage } from "./runtimeStorage";

const MARKER_VERSION = 1;

// Prepares an account's own documents, once. Until accounts had their own, one
// set of documents held both platforms, and it belongs to the accounts `twitch`
// and `kick`: each gets a copy of its platform's part. Any other account, and
// one whose id was removed before, starts empty. The old documents are only
// read, so the previous version still finds its history in them.
//
// The marker is written last. A copy that rejects leaves none, and the next
// call does it all again.
export async function seedAccount(
  storage: RuntimeStorage,
  account: Pick<Account, "id" | "platform">,
  options: { removedAt?: string; logger: Logger },
): Promise<void> {
  const documents = storage.account(account.id);
  const marker = await readMarker(documents.seeded);
  if (marker === "present") return;
  const ownsOldDocuments = account.id === account.platform && options.removedAt === undefined;
  if (marker === "missing" && ownsOldDocuments)
    await copyOldDocuments(storage, documents, account, options.logger);
  await documents.seeded.write({ version: MARKER_VERSION, at: new Date().toISOString() });
}

// A damaged marker still says that the copy finished. Copying again would
// replace the account's history, so only the marker is written anew.
export async function readMarker(
  seeded: DocumentStore,
): Promise<"present" | "missing" | "damaged"> {
  try {
    return (await seeded.read()) ? "present" : "missing";
  } catch (error) {
    if (error instanceof SyntaxError) return "damaged";
    throw error;
  }
}

// When the marker says the copy finished. Undefined for a marker that is
// missing or damaged.
async function readSeededAt(seeded: Pick<DocumentStore, "read">): Promise<number | undefined> {
  let value: unknown;
  try {
    value = (await seeded.read())?.value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const time = isRecord(value) && typeof value.at === "string" ? Date.parse(value.at) : Number.NaN;
  return Number.isNaN(time) ? undefined : time;
}

// Whether the account's documents were begun after it was removed, so they are
// the new sign-in's and not those the removal left behind.
export async function seededAfter(
  seeded: Pick<DocumentStore, "read">,
  removedAt: string,
): Promise<boolean> {
  const seededAt = await readSeededAt(seeded);
  return seededAt !== undefined && seededAt >= Date.parse(removedAt);
}

async function copyOldDocuments(
  storage: RuntimeStorage,
  documents: AccountDocuments,
  { id, platform }: Pick<Account, "id" | "platform">,
  logger: Logger,
): Promise<void> {
  // Copies one document. A failed read or write rejects. A document that was
  // read but cannot be used is left out, because a retry would not help.
  const copy = async <T>(
    name: string,
    source: Pick<DocumentStore, "read">,
    parse: (value: unknown) => T,
    write: (value: T) => Promise<void>,
  ): Promise<void> => {
    const leaveOut = (reason: string) =>
      logger.warn(`The saved ${name} ${reason}, so the account ${id} starts without it`, "storage");
    let stored: Awaited<ReturnType<DocumentStore["read"]>>;
    try {
      stored = await source.read();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      leaveOut("is damaged");
      return;
    }
    if (!stored) return;
    let value: T;
    try {
      value = parse(stored.value);
    } catch (error) {
      leaveOut(
        error instanceof UnsupportedActivityVersionError
          ? "is from a newer version of Lurkloot"
          : "is damaged",
      );
      return;
    }
    await write(value);
  };

  await copy(
    "state",
    storage.storedState,
    (value) => {
      if (!isRecord(value)) throw new SyntaxError("Invalid scheduler state");
      return pickPlatformState(
        mergeSchedulerState(value),
        platform,
        mergeSchedulerState(undefined),
      );
    },
    (state) => documents.state.save(state),
  );
  await copy(
    "activity history",
    storage.activity,
    (value) => {
      const { events, sessions, ...file } = parseActivityFile(value);
      return {
        ...file,
        events: events.filter((event) => !event.platform || event.platform === platform),
        sessions: sessions.filter((session) => session.platform === platform),
      };
    },
    (file) => documents.activity.write(file),
  );
  await copy(
    "diagnostics history",
    storage.diagnostics,
    (value) => parseDiagnostics(value, undefined, platform),
    (rows) => documents.diagnostics.write(rows),
  );
  // Only Twitch has extensions.
  if (platform !== "twitch") return;
  await copy(
    "Twitch extension memory",
    storage.lane,
    (value) => {
      const memory = parseTwitchExtensionLaneMemory(value, Date.now());
      if (!memory) throw new SyntaxError("Invalid Twitch extension memory");
      return memory;
    },
    (memory) => documents.lane.write(memory),
  );
}
