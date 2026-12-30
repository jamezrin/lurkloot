import { isRecord } from "@lurkloot/shared/records";

// Discovery's read-ahead asks Twitch about many channels or games in one
// request. This decides when it may, and reads the answer about many channels.
// Whatever it leaves out is asked for by the campaign that needs it, as before.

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

// The fields the query asks for, all of them there. Only a channel without a
// category has no game.
function isStreamUser(
  user: unknown,
  readLanguage: boolean,
): user is TwitchStreamUser & { login: string } {
  if (!isRecord(user) || typeof user.login !== "string" || typeof user.id !== "string")
    return false;
  if (readLanguage && user.broadcastSettings === undefined) return false;
  const { stream } = user;
  return (
    stream === null
    || (isRecord(stream)
      && typeof stream.id === "string"
      && typeof stream.viewersCount === "number"
      && (stream.game === null || (isRecord(stream.game) && typeof stream.game.id === "string")))
  );
}

// The users by lowercase login, null for a login that does not exist. A login
// is left out when an error is about it or a field is missing. Undefined when
// this is not an answer to the query at all: no list, no user with all fields,
// or an error that names no user, which leaves all of them in doubt.
export function parseTwitchStreamUsers(
  users: unknown,
  logins: readonly string[],
  readLanguage: boolean,
  errors: ReadonlyArray<{ path?: unknown }> = [],
): Map<string, TwitchStreamUser | null> | undefined {
  if (!Array.isArray(users)) return undefined;
  const failed = new Set<unknown>();
  for (const { path } of errors) {
    if (!Array.isArray(path) || path[0] !== "users" || typeof path[1] !== "number")
      return undefined;
    failed.add(path[1]);
  }
  const answers = new Map<string, TwitchStreamUser | null>();
  const unread = new Set<string>();
  let missing = 0;
  let malformed = 0;
  for (const [index, user] of (users as unknown[]).entries()) {
    if (user === null && !failed.has(index)) missing += 1;
    else if (!failed.has(index) && isStreamUser(user, readLanguage))
      answers.set(user.login.toLowerCase(), user);
    else {
      if (isRecord(user) && typeof user.login === "string") unread.add(user.login.toLowerCase());
      if (!failed.has(index)) malformed += 1;
    }
  }
  if (answers.size === 0) return malformed > 0 ? undefined : answers;
  // A null carries no login, so it only tells which ones do not exist when
  // there is one for each login that has no user.
  const absent = logins.filter((login) => !answers.has(login) && !unread.has(login));
  if (absent.length === missing) for (const login of absent) answers.set(login, null);
  return answers;
}

// How long something Twitch did not answer in a group is asked for on its own.
const PAUSE_MS = 10 * 60_000;
const PAUSE_MAX_MS = 60 * 60_000;
// Requests that may fail on the way, one after the other, before asking for
// many at once is taken for the reason.
const LOST_LIMIT = 3;
// How long the check that the grouped answers are right holds.
const CONFIRMED_MS = 6 * 60 * 60_000;

// Whether one kind of grouped request may be sent, and for which keys. A refused
// kind pauses, a key that was left out is asked for on its own, so nothing is
// asked for twice in every refresh. Kept on the discovery state, which outlives
// the per-tick adapter.
export class GroupedReads {
  private pausedUntil = 0;
  private refusals = 0;
  private lost = 0;
  private confirmedUntil = 0;
  private readonly alone = new Map<string, number>();

  get paused(): boolean {
    return Date.now() < this.pausedUntil;
  }

  get confirmed(): boolean {
    return Date.now() < this.confirmedUntil;
  }

  confirm(): void {
    this.confirmedUntil = Date.now() + CONFIRMED_MS;
  }

  // Waits before the next try without counting it as a refusal.
  rest(): void {
    this.pausedUntil = Date.now() + PAUSE_MS;
  }

  takes(key: string): boolean {
    return Date.now() >= (this.alone.get(key) ?? 0);
  }

  answered(keys: readonly string[], answers: { has(key: string): boolean }): void {
    this.refusals = 0;
    this.lost = 0;
    const now = Date.now();
    for (const [key, until] of this.alone) if (now >= until) this.alone.delete(key);
    for (const key of keys) if (!answers.has(key)) this.alone.set(key, now + PAUSE_MS);
  }

  // Returns whether this is the first pause since an answer, to be reported.
  failed(kind: "refused" | "lost"): boolean {
    if (kind === "lost" && ++this.lost < LOST_LIMIT) return false;
    // A request sent before the pause began belongs to the same refusal.
    if (this.paused) return false;
    this.pausedUntil = Date.now() + Math.min(PAUSE_MS * 2 ** this.refusals, PAUSE_MAX_MS);
    this.confirmedUntil = 0;
    this.refusals += 1;
    return this.refusals === 1;
  }
}
