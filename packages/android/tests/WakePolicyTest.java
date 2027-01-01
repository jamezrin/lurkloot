package com.jamezrin.lurkloot;

import com.jamezrin.lurkloot.WakePolicy.Work;
import org.json.JSONArray;
import org.json.JSONObject;

public final class WakePolicyTest {
    private static final long MINUTE = 60_000;

    // The wake lock and the alarm as EngineService drives them, on a clock
    // that the test moves. The service reads the status every 15 seconds, and
    // only while the phone is awake.
    private static final class Phone {
        final WakePolicy policy = new WakePolicy();
        long now, heldUntil, alarmAt = -1, awake;

        void apply(long hold) {
            if (hold == WakePolicy.RELEASE) heldUntil = now;
            else if (hold != WakePolicy.KEEP) heldUntil = now + hold;
            switch (policy.alarm()) {
                case SET: alarmAt = now + WakePolicy.CHECK_EVERY; break;
                case CANCEL: alarmAt = -1; break;
                default:
            }
        }

        void run(long time, Work work) {
            for (long end = now + time; now < end; now += 15_000) {
                if (alarmAt >= 0 && now >= alarmAt) apply(policy.alarmFired(now));
                if (now >= heldUntil) continue;
                awake += 15_000;
                apply(policy.read(now, work));
            }
        }
    }

    public static void main(String[] args) throws Exception {
        farming();
        nothingToWatch();
        off();
        hang();
        work();
    }

    private static Phone phone() {
        Phone phone = new Phone();
        phone.apply(phone.policy.started(0));
        return phone;
    }

    // Eight hours with the screen off: awake all the time while farming.
    private static void farming() {
        Phone phone = phone();
        phone.run(480 * MINUTE, Work.FARMING);
        assert phone.awake == 480 * MINUTE : phone.awake;
        // A reward ends and the next stream starts four minutes later.
        phone.run(4 * MINUTE, Work.LOOKING);
        phone.run(MINUTE, Work.FARMING);
        assert phone.awake == 485 * MINUTE : phone.awake;
    }

    private static void nothingToWatch() {
        Phone phone = phone();
        phone.run(480 * MINUTE, Work.LOOKING);
        // A window of 90 seconds every 10 minutes, and the start.
        assert phone.awake <= 75 * MINUTE : phone.awake / MINUTE;
        assert phone.awake >= 60 * MINUTE : phone.awake / MINUTE;
        // A stream starts. It is found within one alarm.
        long asleep = phone.now;
        phone.run(WakePolicy.CHECK_EVERY + 15_000, Work.FARMING);
        assert phone.heldUntil > phone.now : "Not farming after " + (phone.now - asleep);
        phone.awake = 0;
        phone.run(60 * MINUTE, Work.FARMING);
        assert phone.awake == 60 * MINUTE;
    }

    // Paused or signed out: released by the first status, and no alarm.
    private static void off() {
        Phone phone = phone();
        phone.run(30 * MINUTE, Work.FARMING);
        phone.awake = 0;
        phone.run(480 * MINUTE, Work.NONE);
        assert phone.awake == 15_000 && phone.alarmAt == -1 : phone.awake;
        // Resume all, tapped with the phone awake. The screen turns off at once.
        phone.apply(phone.policy.read(phone.now, Work.LOOKING));
        assert phone.heldUntil == phone.now + WakePolicy.START && phone.alarmAt > phone.now;
        phone.run(2 * MINUTE, Work.LOOKING);
        phone.run(60 * MINUTE, Work.FARMING);
        assert phone.awake == 62 * MINUTE + 15_000 : phone.awake;

        // An account that flaps for eight hours while other apps keep waking the
        // phone, so that every status is read. Each resume asks for the lock.
        phone = phone();
        long held = 0;
        for (int i = 0; i < 1920; i++, phone.now += 15_000) {
            phone.apply(phone.policy.read(phone.now, i % 2 == 0 ? Work.NONE : Work.LOOKING));
            if (phone.heldUntil > phone.now) held += 15_000;
        }
        assert held > 0 && held <= 15 * MINUTE : held / MINUTE;
    }

    // A control plane that stops answering cannot keep the phone awake.
    private static void hang() {
        Phone phone = phone();
        phone.run(60 * MINUTE, Work.FARMING);
        phone.awake = 0;
        phone.run(480 * MINUTE, Work.UNKNOWN);
        assert phone.awake <= 80 * MINUTE : phone.awake / MINUTE;
        phone.run(WakePolicy.CHECK_EVERY + 15_000, Work.FARMING);
        assert phone.heldUntil > phone.now;
    }

    private static JSONObject account(boolean enabled, String auth, String session) throws Exception {
        JSONObject farming = new JSONObject().put("session", new JSONObject().put("status", session));
        if (session.equals("watching")) farming.put("watching", new JSONObject().put("channel", "Pilot"));
        return new JSONObject().put("id", auth + session).put("platform", "twitch").put("enabled", enabled)
            .put("auth", new JSONObject().put("status", auth)).put("farming", farming);
    }

    private static void expect(Work work, JSONObject... accounts) throws Exception {
        Work found = FarmingStatus.from(new JSONArray(accounts)).work;
        assert found == work : found + " instead of " + work;
    }

    private static void work() throws Exception {
        JSONObject farming = account(true, "healthy", "watching"), idle = account(true, "healthy", "idle");
        JSONObject off = account(false, "healthy", "watching"), signedOut = account(true, "missing_credentials", "idle");
        JSONObject expired = account(true, "invalid_credentials", "error");
        expect(Work.NONE);
        expect(Work.NONE, new JSONObject().put("placeholder", true));
        expect(Work.NONE, off);
        expect(Work.NONE, signedOut, off);
        expect(Work.LOOKING, signedOut, expired, off);
        expect(Work.FARMING, farming);
        expect(Work.FARMING, idle, off, expired, farming);
        for (String session : new String[]{"idle", "starting", "paused", "error"})
            expect(Work.LOOKING, account(true, "healthy", session));
        expect(Work.LOOKING, signedOut, idle);
        // The network is gone. The session still names its channel.
        expect(Work.LOOKING, account(true, "unavailable", "watching"));
        expect(Work.LOOKING, account(true, "checking", "idle"));
        JSONObject failing = account(true, "healthy", "watching");
        failing.getJSONObject("farming").put("failing", true);
        expect(Work.LOOKING, failing);
        assert FarmingStatus.message("Status unavailable", "").work == Work.UNKNOWN;

        // A pause that is still pending keeps the work of the accounts.
        ControlPlane plane = new ControlPlane("http://localhost/", "");
        plane.record("pause-all", new JSONArray().put(farming.getString("id")));
        FarmingStatus partial = plane.status(new JSONArray().put(farming));
        assert partial.title.equals("Pause incomplete") && partial.work == Work.FARMING;
    }
}
