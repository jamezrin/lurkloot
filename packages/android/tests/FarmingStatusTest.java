package com.jamezrin.lurkloot;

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
        JSONObject account = new JSONObject().put("enabled", false);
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
        assert status.progress == 25 && status.detail.equals("Hat · 15/60 min");
        accounts.put(account);
        assert FarmingStatus.from(accounts).title.equals("Watching Pilot +1");
        reward.put("watchedMinutes", 70);
        assert FarmingStatus.from(accounts).progress == 100;
        session.put("status", "error");
        assert FarmingStatus.from(accounts).progress == -1;
    }
}
