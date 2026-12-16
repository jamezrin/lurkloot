package com.jamezrin.lurkloot;

import org.json.JSONArray;
import org.json.JSONObject;

public final class FarmingStatusTest {
    public static void main(String[] args) throws Exception {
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
