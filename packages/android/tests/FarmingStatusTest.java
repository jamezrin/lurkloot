package com.jamezrin.lurkloot;

import java.util.Arrays;
import org.json.JSONArray;
import org.json.JSONObject;

public final class FarmingStatusTest {
    public static void main(String[] args) throws Exception {
        ControlPlane plane = new ControlPlane("http://localhost/", "");
        JSONObject slow = new JSONObject().put("id", "private-id").put("enabled", false);
        JSONObject fast = new JSONObject().put("id", "fast").put("enabled", true)
            .put("auth", new JSONObject().put("status", "checking"));
        JSONArray mixed = new JSONArray().put(slow).put(fast);
        plane.record("resume-all", new JSONArray().put("private-id"));
        for (int poll = 0; poll < 480; poll++) {
            FarmingStatus partial = plane.status(mixed);
            assert partial.action.equals("resume-all");
            assert partial.detail.contains("Resume all uses the current selection");
            assert !partial.detail.contains("private-id");
        }
        assert plane.actionTimeout() > 60000;
        slow.put("enabled", true).put("auth", fast.getJSONObject("auth"));
        assert plane.status(mixed).action.equals("pause-all");
        plane.record("pause-all", new JSONArray().put("fast"));
        assert plane.status(mixed).title.equals("Pause incomplete");
        assert plane.status(mixed).detail.contains("Pause all also pauses newly enabled accounts");
        assert !plane.status(new JSONArray().put(slow)).title.contains("incomplete");

        JSONArray single = new JSONArray().put(slow);
        plane.record("pause-all", new JSONArray().put("private-id"));
        slow.put("enabled", false).put("switchPending", true);
        assert plane.status(single).title.equals("Pause incomplete");
        plane.record("pause-all", new JSONArray());
        assert plane.status(single).action.equals("pause-all");
        slow.remove("switchPending");
        slow.put("enabled", true); // The earlier resume saved late.
        assert plane.status(single).title.equals("Pause incomplete");
        slow.put("enabled", false);
        assert plane.status(single).title.equals("Farming paused");

        JSONArray accounts = new JSONArray("[{\"placeholder\":true},{\"repeats\":\"twitch\"}]");
        assert FarmingStatus.from(accounts).action.isEmpty();
        JSONObject account = new JSONObject().put("platform", "kick").put("enabled", false);
        accounts.put(account);
        assert FarmingStatus.from(accounts).action.equals("resume-all");
        JSONObject auth = new JSONObject().put("status", "invalid_credentials");
        account.put("enabled", true).put("auth", auth);
        assert FarmingStatus.from(accounts).title.contains("Sign-in");
        auth.put("status", "healthy");
        JSONObject session = new JSONObject().put("status", "paused");
        JSONObject farming = new JSONObject().put("session", session);
        account.put("farming", farming);
        assert FarmingStatus.from(accounts).action.equals("pause-all");
        session.put("status", "watching");
        JSONObject watching = new JSONObject().put("channel", "Pilot");
        farming.put("watching", watching);
        assert FarmingStatus.from(accounts).progress == -1;
        JSONObject reward = new JSONObject().put("name", "Hat").put("requiredMinutes", 60).put("watchedMinutes", 15);
        watching.put("reward", reward);
        FarmingStatus status = FarmingStatus.from(accounts);
        assert status.progress == 25 && status.detail.equals("Kick · Hat · 15/60 min");
        assert status.title.equals("Watching Pilot on Kick") && status.lines.isEmpty();
        accounts.put(account);
        assert FarmingStatus.from(accounts).title.equals("Watching Pilot on Kick +1");
        reward.put("watchedMinutes", 70);
        assert FarmingStatus.from(accounts).progress == 100;
        session.put("status", "error");
        assert FarmingStatus.from(accounts).progress == -1;

        platforms();
    }

    private static JSONObject account(String platform, String auth, String session, JSONObject watching)
            throws Exception {
        JSONObject farming = new JSONObject().put("session", new JSONObject().put("status", session));
        if (watching != null) farming.put("watching", watching);
        return new JSONObject().put("id", platform).put("platform", platform).put("enabled", true)
            .put("login", "private-login").put("auth", new JSONObject().put("status", auth))
            .put("farming", farming);
    }

    private static JSONObject reward(String name, int watched, int required) throws Exception {
        return new JSONObject().put("name", name).put("watchedMinutes", watched).put("requiredMinutes", required);
    }

    // #1407: with a Twitch and a Kick account the notification must say which
    // platform the progress bar is for, and list every account.
    private static void platforms() throws Exception {
        JSONObject gems = new JSONObject().put("channel", "Gems").put("reward", reward("ARC Logo", 2, 30));
        JSONObject xqc = new JSONObject().put("channel", "xQc").put("title", "Rivals Drops")
            .put("reward", reward("Spray", 41, 60));
        JSONArray both = new JSONArray()
            .put(account("kick", "healthy", "watching", gems))
            .put(account("twitch", "healthy", "watching", xqc));
        FarmingStatus status = FarmingStatus.from(both);
        assert status.title.equals("Watching Gems on Kick +1") : status.title;
        assert status.detail.equals("Kick · ARC Logo · 2/30 min") : status.detail;
        assert status.progress == 6;
        assert status.lines.equals(Arrays.asList(
            "Kick · Gems · ARC Logo · 2/30 min", "Twitch · xQc · Spray · 41/60 min")) : status.lines;

        // Accounts that are watching come first; the others keep their order
        // and say what they are doing. A second account on a platform is
        // numbered, never named by its login.
        JSONObject watchlist = new JSONObject().put("channel", "Pilot");
        JSONArray mixed = new JSONArray()
            .put(account("twitch", "healthy", "idle", null))
            .put(account("twitch", "invalid_credentials", "idle", null))
            .put(account("kick", "healthy", "watching", watchlist))
            .put(new JSONObject().put("platform", "kick").put("enabled", false))
            .put(new JSONObject().put("placeholder", true));
        status = FarmingStatus.from(mixed);
        assert status.title.equals("Watching Pilot on Kick") : status.title;
        assert status.detail.equals("Kick · Watchlist") && status.progress == -1;
        assert status.lines.equals(Arrays.asList(
            "Kick · Pilot · Watchlist", "Twitch · Waiting for a stream",
            "Twitch 2 · Sign-in required", "Kick 2 · Off")) : status.lines;
        for (String line : status.lines) assert !line.contains("private-login");

        // Nothing watching: the summary is unchanged, and the lines still show
        // each account.
        JSONArray idle = new JSONArray()
            .put(account("twitch", "healthy", "paused", null))
            .put(account("kick", "checking", "idle", null));
        status = FarmingStatus.from(idle);
        assert status.title.equals("Checking accounts");
        assert status.lines.equals(Arrays.asList("Twitch · Watching paused", "Kick · Checking account"));

        // A notification is rebuilt only when something on it changes.
        assert FarmingStatus.from(both).sameAs(FarmingStatus.from(both));
        assert !FarmingStatus.from(both).sameAs(FarmingStatus.from(mixed));
        assert !FarmingStatus.from(both).sameAs(null);
    }
}
