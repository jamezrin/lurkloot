// How many channels a platform credits watch events on at once (#1272), shared
// by everything that sends them: the streak lane and the tabless heartbeat's
// points event. A platform that credits two ignores, or drops, a third.
//
// A spare place (#1458) is one that nothing else needs. It never holds anything
// back: every other channel is admitted as if the spare one were not there. So a
// channel that takes over just after a spare event can be the third in a minute.
//
// In memory, one per platform, owned by background/watchStreakLane.ts.

// A channel takes a place for this long after its last event.
const WATCH_CREDIT_WINDOW_MS = 60_000;
// Two events on one channel are never closer than this.
export const WATCH_CREDIT_MIN_GAP_MS = 55_000;
// A reservation that is not renewed lapses, so a lane that stops running cannot
// hold the heartbeat's points back.
export const WATCH_CREDIT_RESERVATION_MS = 150_000;
// A place is only spare once whatever could have taken it has been quiet for
// this long: just under two minutes, so the watched channel, which sends one
// event a minute, is always among the last two channels the platform heard of.
export const WATCH_CREDIT_SETTLE_MS = 115_000;

// A stamp in the future means the clock moved back; it proves nothing.
const within = (at: number | undefined, ms: number, now: number) =>
  at !== undefined && now >= at && now - at < ms;

export class WatchCreditSlots {
  private readonly sends = new Map<string, number>();
  // The channels whose last event took a spare place.
  private readonly spares = new Set<string>();
  private reservation: { channels: ReadonlySet<string>; capacity: number; at: number } | undefined;

  constructor(private readonly limit: number) {}

  // Records an event for the channel when it may be sent, and says whether it
  // may. A channel without a reservation also leaves room for the reserved ones.
  claim(channelId: string, now: number): boolean {
    if (within(this.sends.get(channelId), WATCH_CREDIT_MIN_GAP_MS, now)) return false;
    const reserved = within(this.reservation?.at, WATCH_CREDIT_RESERVATION_MS, now)
      ? this.reservation
      : undefined;
    const others = new Set<string>();
    for (const [other, at] of this.sends) {
      if (!within(at, WATCH_CREDIT_SETTLE_MS, now)) this.forget(other);
      else if (
        other !== channelId
        && !this.spares.has(other)
        && within(at, WATCH_CREDIT_WINDOW_MS, now)
      )
        others.add(other);
    }
    if (reserved && !reserved.channels.has(channelId))
      for (const other of reserved.channels) others.add(other);
    if (others.size >= Math.min(this.limit, reserved?.capacity ?? this.limit)) return false;
    this.sends.set(channelId, now);
    this.spares.delete(channelId);
    return true;
  }

  // Records an event for a channel that may only have a place nothing else
  // needs, and says whether it may. `taken` are the channels known to take one
  // whether or not the ledger saw their events, such as the watched channel.
  claimSpare(channelId: string, taken: readonly string[], now: number): boolean {
    if (within(this.sends.get(channelId), WATCH_CREDIT_MIN_GAP_MS, now)) return false;
    const others = new Set(taken);
    if (within(this.reservation?.at, WATCH_CREDIT_RESERVATION_MS, now))
      for (const other of this.reservation?.channels ?? []) others.add(other);
    for (const [other, at] of this.sends)
      if (within(at, WATCH_CREDIT_SETTLE_MS, now)) others.add(other);
    others.delete(channelId);
    if (others.size >= this.limit) return false;
    this.sends.set(channelId, now);
    this.spares.add(channelId);
    return true;
  }

  // When the last event for this channel went out, if within the last minute.
  lastEventAt(channelId: string, now: number): number | undefined {
    const at = this.sends.get(channelId);
    return within(at, WATCH_CREDIT_WINDOW_MS, now) ? at : undefined;
  }

  // The channels that go first, and how many may be credited in all. Less than
  // the limit while something else, such as a playing tab, takes a place.
  reserve(channelIds: readonly string[], capacity: number, now: number): void {
    this.reservation = { channels: new Set(channelIds), capacity, at: now };
  }

  // Events sent before this process started. Only a channel's newest one counts,
  // whatever order they come in.
  seed(sends: ReadonlyArray<{ channelId: string; at: number }>): void {
    for (const { channelId, at } of sends)
      if (this.seedNewest(channelId, at)) this.spares.delete(channelId);
  }

  // A spare place's event from before this process started.
  seedSpare(channelId: string, at: number): void {
    if (this.seedNewest(channelId, at)) this.spares.add(channelId);
  }

  private seedNewest(channelId: string, at: number): boolean {
    if (!Number.isFinite(at) || at <= (this.sends.get(channelId) ?? -Infinity)) return false;
    this.sends.set(channelId, at);
    return true;
  }

  private forget(channelId: string): void {
    this.sends.delete(channelId);
    this.spares.delete(channelId);
  }
}
