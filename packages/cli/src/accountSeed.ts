import { parseTwitchExtensionLaneMemory } from "@lurkloot/core/extensions/host";
import { errorMessage } from "@lurkloot/shared/errors";
import { isRecord } from "@lurkloot/shared/records";
import type { Account } from "./accountRegistry";
import { parseActivityFile, UnsupportedActivityVersionError } from "./activityStore";
import type { Logger } from "./logger";
import { readOldState } from "./oldState";
import { parseDiagnostics } from "./runtime/diagnostics";
import type { AccountDocuments, DocumentStore, RuntimeStorage } from "./runtimeStorage";
import { OversizedDocumentError } from "./storage";

const MARKER_VERSION = 1;

// Says that an account's first documents are in place.
interface Marker {
  version: typeof MARKER_VERSION;
  at: string;
  // When the id had last been removed, as known before anything was written for
  // the account. Absent when it never was.
  removedAt?: string;
}

// Prepares an account's own documents, once. Until accounts had their own, one
// set of documents held both platforms, and it belongs to the accounts `twitch`
// and `kick`: each gets a copy of its platform's part. Any other account, and
// one whose id was removed before, starts empty. The old documents are only
// read, so the previous version still finds its history in them.
//
// The marker is written last, once the copies are on the disk: a crash could
// otherwise keep the marker and lose them. A copy that rejects leaves none, and
// the next call does it all again.
export async function seedAccount(
  storage: RuntimeStorage,
  account: Pick<Account, "id" | "platform">,
  options: { removedAt?: string; logger: Logger },
): Promise<void> {
  const { removedAt, logger } = options;
  const documents = storage.account(account.id);
  const marker = await readMarker(documents.seeded);
  if (marker !== "missing" && marker !== "damaged") return;
  const ownsOldDocuments = account.id === account.platform && removedAt === undefined;
  if (marker === "missing" && ownsOldDocuments) {
    await copyOldDocuments(storage, documents, account, logger);
    await documents.flush();
  }
  await documents.seeded.write({
    version: MARKER_VERSION,
    at: new Date().toISOString(),
    removedAt,
  } satisfies Marker);
}

// A damaged marker still says that the copy finished. Copying again would
// replace the account's history, so only the marker is written anew.
export async function readMarker(
  seeded: Pick<DocumentStore, "read">,
): Promise<Marker | "missing" | "damaged"> {
  let stored: Awaited<ReturnType<DocumentStore["read"]>>;
  try {
    stored = await seeded.read();
  } catch (error) {
    if (error instanceof SyntaxError) return "damaged";
    throw error;
  }
  if (!stored) return "missing";
  const { value } = stored;
  return isRecord(value)
    && value.version === MARKER_VERSION
    && typeof value.at === "string"
    && !Number.isNaN(Date.parse(value.at))
    && (value.removedAt === undefined || typeof value.removedAt === "string")
    ? { version: MARKER_VERSION, at: value.at, removedAt: value.removedAt }
    : "damaged";
}

// Whose the documents of an id are: those of the account that has it now, or
// those that the removal at `removedAt`, the last one known, left behind. The
// marker names the removal known when they were begun, so they are the current
// account's only if it is that one. Times do not tell: a copy can begin before
// a removal and write its marker after it.
//
// "unknown" when they are not the current account's as far as the marker says,
// but the time of the removal makes no sense. They are then neither deleted nor
// reported.
export async function documentOwner(
  seeded: Pick<DocumentStore, "read">,
  removedAt: string | undefined,
): Promise<"current" | "removed" | "unknown"> {
  if (removedAt === undefined) return "current";
  const marker = await readMarker(seeded);
  if (typeof marker === "object" && marker.removedAt === removedAt) return "current";
  return Number.isNaN(Date.parse(removedAt)) ? "unknown" : "removed";
}

// Failures that pass: too many open files, a busy disk or database. The codes
// in `errcode` are SQLITE_BUSY and SQLITE_LOCKED.
const PASSING_CODES = new Set(["EAGAIN", "EBUSY", "EINTR", "EMFILE", "ENFILE", "ENOMEM"]);
function mayPass(error: unknown): boolean {
  const { code, errcode } = error as { code?: string; errcode?: number };
  if (code !== undefined && PASSING_CODES.has(code)) return true;
  const sqlite = (errcode ?? 0) & 0xff;
  return sqlite === 5 || sqlite === 6;
}

// Why a document cannot be used. Never quotes it, as the message of a parse
// error would.
function damage(error: unknown): string {
  if (error instanceof UnsupportedActivityVersionError)
    return "is from a newer version of Lurkloot";
  if (error instanceof OversizedDocumentError) return "is larger than its limit";
  return "does not have the expected form";
}

async function copyOldDocuments(
  storage: RuntimeStorage,
  documents: AccountDocuments,
  { id, platform }: Pick<Account, "id" | "platform">,
  logger: Logger,
): Promise<void> {
  // Copies one document. A failed write rejects, and so does a read that may
  // work later. A document that was read but cannot be used is left out, because
  // a retry would not help.
  //
  // So is one that cannot be read for a reason that lasts, such as its
  // permissions: an account does not stop farming for the sake of its history.
  // The state is the exception. Without it the account would start over, with
  // rewards it has claimed counted as unclaimed, so that waits for the user.
  const copy = async <T>(
    name: string,
    source: Pick<DocumentStore, "read" | "location">,
    parse: (value: unknown, described: string) => T,
    write: (value: T) => Promise<void>,
    required = false,
  ): Promise<void> => {
    const described = `saved ${name}${source.location ? ` (${source.location})` : ""}`;
    const leaveOut = (reason: string) =>
      logger.warn(`The ${described} ${reason}, so the account ${id} starts without it`, "storage");
    let stored: Awaited<ReturnType<DocumentStore["read"]>>;
    try {
      stored = await source.read();
    } catch (error) {
      if (error instanceof SyntaxError) {
        leaveOut(error instanceof OversizedDocumentError ? damage(error) : "is not valid JSON");
        return;
      }
      if (required || mayPass(error))
        throw new Error(`Could not read the ${described}: ${errorMessage(error)}`, {
          cause: error,
        });
      leaveOut(`could not be read (${errorMessage(error)})`);
      return;
    }
    if (!stored) return;
    let value: T;
    try {
      value = parse(stored.value, described);
    } catch (error) {
      leaveOut(damage(error));
      return;
    }
    await write(value);
  };

  await copy(
    "state",
    storage.storedState,
    (value, described) => {
      const { state, damaged } = readOldState(value, platform);
      if (damaged.length > 0)
        logger.warn(
          `The ${described} is damaged in ${damaged.join(", ")}, so the account ${id} starts without the damaged parts`,
          "storage",
        );
      return state;
    },
    (state) => documents.state.save(state),
    true,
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
