import { isRecord } from "@lurkloot/shared/records";

// Discovery's stream checks for many channels in one operation. The StreamInfo
// batches ask the same for each channel in its own operation, 20 a request, and
// remain for whatever this query leaves unanswered.
export const STREAM_USERS_OPERATION = "StreamInfoUsers";
// Twitch answers at most 100 users per request.
export const STREAM_USERS_BATCH = 100;

export const streamUsersQuery = (
  readLanguage: boolean,
) => `query ${STREAM_USERS_OPERATION}($logins: [String!]) {
  users(logins: $logins) {
    id
    login
    displayName
    profileImageURL(width: 70)
${readLanguage ? "    broadcastSettings { language }\n" : ""}    stream { id type viewersCount game { id name } }
  }
}`;

export interface TwitchStreamUser {
  id?: string;
  displayName?: string;
  profileImageURL?: string;
  broadcastSettings?: { language?: string | null } | null;
  stream?: {
    id?: string;
    type?: string;
    viewersCount?: number;
    game?: { id?: string; name?: string };
  } | null;
}

// The users by lowercase login, null for a login that does not exist. A login
// the answer says nothing usable about is left out, like one an error is about.
// Undefined when the answer is not the list that was asked for, or has an error
// that names no user, which leaves all of them in doubt.
export function parseTwitchStreamUsers(
  users: unknown,
  logins: readonly string[],
  errors: ReadonlyArray<{ path?: unknown }> = [],
): Map<string, TwitchStreamUser | null> | undefined {
  if (!Array.isArray(users)) return undefined;
  const failed = new Set<number>();
  for (const { path } of errors) {
    if (!Array.isArray(path) || path[0] !== "users" || typeof path[1] !== "number")
      return undefined;
    failed.add(path[1]);
  }
  const answers = new Map<string, TwitchStreamUser | null>();
  const unread = new Set<string>();
  let missing = 0;
  for (const [index, user] of (users as unknown[]).entries()) {
    if (failed.has(index)) {
      if (isRecord(user) && typeof user.login === "string") unread.add(user.login.toLowerCase());
    } else if (user === null) missing += 1;
    else if (
      isRecord(user)
      && typeof user.login === "string"
      && typeof user.id === "string"
      && (user.stream === null || (isRecord(user.stream) && typeof user.stream.id === "string"))
    )
      answers.set(user.login.toLowerCase(), user as TwitchStreamUser);
  }
  // A null carries no login, so it only tells which ones do not exist when
  // there is one for each login that has no user.
  const absent = logins.filter((login) => !answers.has(login) && !unread.has(login));
  if (absent.length === missing) for (const login of absent) answers.set(login, null);
  return answers.size > 0 || failed.size > 0 || users.length === 0 ? answers : undefined;
}

// The pause after Twitch refuses the query, doubled by each further refusal.
const REFUSAL_PAUSE_MS = 10 * 60_000;
const REFUSAL_PAUSE_MAX_MS = 60 * 60_000;
// Requests that may fail on the way, one after the other, before the query
// itself is taken for the reason.
const TRANSPORT_FAILURE_LIMIT = 3;

// Whether Twitch takes the query. While it does not, discovery asks as it did
// before. Kept on the discovery state, which outlives the per-tick adapter.
export class StreamUsersAvailability {
  private pausedUntil = 0;
  private refusals = 0;
  private transportFailures = 0;

  get paused(): boolean {
    return Date.now() < this.pausedUntil;
  }

  answered(): void {
    this.refusals = 0;
    this.transportFailures = 0;
  }

  // Returns whether this is the first refusal since an answer, to be reported.
  failed(kind: "refused" | "transport"): boolean {
    if (kind === "transport" && ++this.transportFailures < TRANSPORT_FAILURE_LIMIT) return false;
    // A request sent before the pause began belongs to the same refusal.
    if (this.paused) return false;
    this.pausedUntil =
      Date.now() + Math.min(REFUSAL_PAUSE_MS * 2 ** this.refusals, REFUSAL_PAUSE_MAX_MS);
    this.refusals += 1;
    return this.refusals === 1;
  }
}
