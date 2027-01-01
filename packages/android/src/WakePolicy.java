package com.jamezrin.lurkloot;

// Decides when the phone may sleep. Android suspends the CPU soon after the
// screen turns off, a foreground service included, and the engine's timers
// stop with it. EngineService holds one partial wake lock for as long as this
// class says, always with a time limit, so a hang cannot keep the phone awake.
//
// While there is work but nothing to watch, the phone sleeps and an alarm
// opens a short window every few minutes for the engine to look again.
final class WakePolicy {
    enum Work {
        // An account is watching a channel.
        FARMING,
        // An account is on but not watching: no stream yet, a scheduled pause,
        // or a failure the engine retries by itself, a refused sign-in included.
        LOOKING,
        // Every account is off or has no sign-in, so the user has to act.
        NONE,
        // The engine did not answer.
        UNKNOWN,
    }

    // Long enough to copy the engine out of the APK and run its first check.
    static final long START = 3 * 60_000;
    // Renewed by every status that reports farming. It also bridges the gap
    // between two rewards or a short loss of the network.
    static final long FARM = 5 * 60_000;
    // The engine looks for campaigns once a minute by default, in time awake.
    static final long CHECK = 90_000;
    static final long CHECK_EVERY = 10 * 60_000;
    static final long KEEP = -1, RELEASE = 0;
    enum Alarm { SET, CANCEL, KEEP }

    private Work last = Work.LOOKING;
    private long heldUntil, nextResume;
    private boolean alarmSet;

    // Each event answers how long to hold the lock from now. RELEASE lets it
    // go, and KEEP leaves it as it is, to the time limit it already has.
    long started(long now) {
        return hold(now, START);
    }

    long read(long now, Work work) {
        boolean resumed = last == Work.NONE && work != Work.NONE;
        if (work != Work.UNKNOWN) last = work;
        switch (work) {
            case FARMING: return hold(now, FARM);
            case NONE:
                heldUntil = now;
                return RELEASE;
            // After a resume or a sign-in the engine starts from nothing. An
            // account that flaps between both must not renew this for ever.
            case LOOKING:
                if (!resumed || now < nextResume) return KEEP;
                nextResume = now + CHECK_EVERY;
                return hold(now, START);
            default: return KEEP;
        }
    }

    long alarmFired(long now) {
        alarmSet = false;
        return hold(now, CHECK);
    }

    // A short hold never cuts a longer one.
    private long hold(long now, long time) {
        if (now + time <= heldUntil) return KEEP;
        heldUntil = now + time;
        return time;
    }

    // What to do with the next alarm, after each event above. Never move one
    // that is set: a phone that wakes for other reasons would push it back for
    // ever. It stays on while farming, so a check always follows a lock that
    // ran out.
    Alarm alarm() {
        if ((last != Work.NONE) == alarmSet) return Alarm.KEEP;
        alarmSet = !alarmSet;
        return alarmSet ? Alarm.SET : Alarm.CANCEL;
    }
}
