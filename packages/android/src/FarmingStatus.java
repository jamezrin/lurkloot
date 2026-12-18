package com.jamezrin.lurkloot;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

// A projection of GET /v1/accounts. Only public display fields enter the
// notification. In particular, never show a login, server error or token.
final class FarmingStatus {
    final String title, detail, action;
    final int progress;

    FarmingStatus(String title, String detail, String action, int progress) {
        this.title = title;
        this.detail = detail;
        this.action = action;
        this.progress = progress;
    }

    static FarmingStatus message(String title, String detail) {
        return new FarmingStatus(title, detail, "", -1);
    }

    static FarmingStatus from(JSONArray accounts) throws JSONException {
        int count = 0, active = 0, watching = 0;
        boolean attention = false, paused = false, checking = false, signIn = false;
        JSONObject first = null;
        for (int i = 0; i < accounts.length(); i++) {
            JSONObject account = accounts.getJSONObject(i);
            if (account.optBoolean("placeholder") || account.has("repeats")) continue;
            count++;
            if (!account.getBoolean("enabled")) continue;
            active++;
            String auth = account.getJSONObject("auth").getString("status");
            JSONObject farming = account.optJSONObject("farming");
            if (auth.equals("invalid_credentials") || auth.equals("missing_credentials")) {
                signIn = true;
            } else if (auth.equals("checking")) {
                checking = true;
            } else if (!auth.equals("healthy") || farming == null || farming.optBoolean("failing")) {
                attention = true;
            } else {
                String state = farming.getJSONObject("session").getString("status");
                if (state.equals("watching") && farming.has("watching")) {
                    if (first == null) first = farming.getJSONObject("watching");
                    watching++;
                } else if (state.equals("error")) attention = true;
                else if (state.equals("paused")) paused = true;
                else if (state.equals("starting")) checking = true;
            }
        }
        if (count == 0) return message("Sign in to start farming", "Tap to open LurkLoot");
        if (active == 0) return new FarmingStatus("Farming paused", "All accounts are off", "resume-all", -1);
        String action = "pause-all";
        if (first != null) {
            String title = "Watching " + first.getString("channel");
            if (watching > 1) title += " +" + (watching - 1);
            JSONObject reward = first.optJSONObject("reward");
            if (reward != null && reward.getInt("requiredMinutes") > 0) {
                int total = reward.getInt("requiredMinutes");
                int minutes = Math.min(total, Math.max(0, reward.getInt("watchedMinutes")));
                return new FarmingStatus(title, reward.getString("name") + " · " + minutes + "/" + total
                    + " min", action, (int) (100L * minutes / total));
            }
            return new FarmingStatus(title, first.optString("title", "Watchlist"), action, -1);
        }
        if (signIn) return new FarmingStatus("Sign-in required", "Tap to check your accounts", action, -1);
        if (attention) return new FarmingStatus("Farming needs attention", "Tap to check activity", action, -1);
        if (checking) return new FarmingStatus("Checking accounts", "Looking for campaigns", action, -1);
        if (paused) return new FarmingStatus("Watching paused", "Tap to check the schedule", action, -1);
        return new FarmingStatus("Waiting for a stream", "Automation is on", action, -1);
    }
}
