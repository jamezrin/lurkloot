package com.jamezrin.lurkloot;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

// A projection of GET /v1/accounts. Only public display fields enter the
// notification. In particular, never show a login, server error or token: an
// account is named by its platform, and a second account on the same platform
// by its position, such as "Twitch 2".
final class FarmingStatus {
    final String title, detail, action;
    final int progress;
    // One line per account for the expanded notification, accounts that are
    // watching first. Empty with a single account, whose detail says it all.
    final List<String> lines;
    final WakePolicy.Work work;

    FarmingStatus(String title, String detail, String action, int progress, WakePolicy.Work work) {
        this(title, detail, action, progress, work, Collections.emptyList());
    }

    FarmingStatus(String title, String detail, String action, int progress, WakePolicy.Work work,
            List<String> lines) {
        this.title = title;
        this.detail = detail;
        this.action = action;
        this.progress = progress;
        this.work = work;
        this.lines = Collections.unmodifiableList(new ArrayList<>(lines));
    }

    static FarmingStatus message(String title, String detail) {
        return message(title, detail, WakePolicy.Work.UNKNOWN);
    }

    private static FarmingStatus message(String title, String detail, WakePolicy.Work work) {
        return new FarmingStatus(title, detail, "", -1, work);
    }

    boolean sameAs(FarmingStatus other) {
        return other != null && title.equals(other.title) && detail.equals(other.detail)
            && progress == other.progress && action.equals(other.action) && lines.equals(other.lines);
    }

    static FarmingStatus from(JSONArray accounts) throws JSONException {
        int count = 0, active = 0, watching = 0, signedOut = 0;
        boolean attention = false, paused = false, checking = false, signIn = false;
        JSONObject first = null;
        String firstPlatform = null;
        Map<String, Integer> perPlatform = new HashMap<>();
        List<String> watchingLines = new ArrayList<>(), otherLines = new ArrayList<>();
        for (int i = 0; i < accounts.length(); i++) {
            JSONObject account = accounts.getJSONObject(i);
            if (account.optBoolean("placeholder") || account.has("repeats")) continue;
            count++;
            String platform = platformName(account.optString("platform"));
            int seen = perPlatform.merge(platform, 1, Integer::sum);
            String label = seen > 1 ? platform + " " + seen : platform;
            if (!account.getBoolean("enabled")) {
                otherLines.add(label + " · Off");
                continue;
            }
            active++;
            String auth = account.getJSONObject("auth").getString("status");
            JSONObject farming = account.optJSONObject("farming");
            if (auth.equals("invalid_credentials") || auth.equals("missing_credentials")) {
                signIn = true;
                // A refusal is checked again and can pass. A missing sign-in
                // waits for the user.
                if (auth.equals("missing_credentials")) signedOut++;
                otherLines.add(label + " · Sign-in required");
            } else if (auth.equals("checking")) {
                checking = true;
                otherLines.add(label + " · Checking account");
            } else if (!auth.equals("healthy") || farming == null || farming.optBoolean("failing")) {
                attention = true;
                otherLines.add(label + " · Needs attention");
            } else {
                String state = farming.getJSONObject("session").getString("status");
                if (state.equals("watching") && farming.has("watching")) {
                    JSONObject channel = farming.getJSONObject("watching");
                    if (first == null) {
                        first = channel;
                        firstPlatform = label;
                    }
                    watching++;
                    watchingLines.add(label + " · " + channel.getString("channel") + " · " + watchingDetail(channel));
                } else if (state.equals("error")) {
                    attention = true;
                    otherLines.add(label + " · Needs attention");
                } else if (state.equals("paused")) {
                    paused = true;
                    otherLines.add(label + " · Watching paused");
                } else if (state.equals("starting")) {
                    checking = true;
                    otherLines.add(label + " · Looking for campaigns");
                } else {
                    otherLines.add(label + " · Waiting for a stream");
                }
            }
        }
        List<String> lines = new ArrayList<>(watchingLines);
        lines.addAll(otherLines);
        if (count < 2) lines.clear();
        if (count == 0) return message("Sign in to start farming", "Tap to open LurkLoot", WakePolicy.Work.NONE);
        if (active == 0) return new FarmingStatus("Farming paused", "All accounts are off", "resume-all", -1,
            WakePolicy.Work.NONE, lines);
        String action = "pause-all";
        if (first != null) {
            String title = "Watching " + first.getString("channel") + " on " + firstPlatform;
            if (watching > 1) title += " +" + (watching - 1);
            return new FarmingStatus(title, firstPlatform + " · " + watchingDetail(first), action,
                rewardProgress(first), WakePolicy.Work.FARMING, lines);
        }
        WakePolicy.Work work = signedOut == active ? WakePolicy.Work.NONE : WakePolicy.Work.LOOKING;
        if (signIn) return new FarmingStatus("Sign-in required", "Tap to check your accounts", action, -1, work, lines);
        if (attention) return new FarmingStatus("Farming needs attention", "Tap to check activity", action, -1, work, lines);
        if (checking) return new FarmingStatus("Checking accounts", "Looking for campaigns", action, -1, work, lines);
        if (paused) return new FarmingStatus("Watching paused", "Tap to check the schedule", action, -1, work, lines);
        return new FarmingStatus("Waiting for a stream", "Automation is on", action, -1, work, lines);
    }

    private static String platformName(String platform) {
        switch (platform) {
            case "twitch": return "Twitch";
            case "kick": return "Kick";
            case "": return "Account";
            default: return Character.toUpperCase(platform.charAt(0)) + platform.substring(1);
        }
    }

    // The reward and its minutes, or what is being watched without one.
    private static String watchingDetail(JSONObject channel) throws JSONException {
        JSONObject reward = channel.optJSONObject("reward");
        if (reward != null && reward.getInt("requiredMinutes") > 0) {
            int total = reward.getInt("requiredMinutes");
            int minutes = Math.min(total, Math.max(0, reward.getInt("watchedMinutes")));
            return reward.getString("name") + " · " + minutes + "/" + total + " min";
        }
        return channel.optString("title", "Watchlist");
    }

    private static int rewardProgress(JSONObject channel) throws JSONException {
        JSONObject reward = channel.optJSONObject("reward");
        if (reward == null || reward.getInt("requiredMinutes") <= 0) return -1;
        int total = reward.getInt("requiredMinutes");
        int minutes = Math.min(total, Math.max(0, reward.getInt("watchedMinutes")));
        return (int) (100L * minutes / total);
    }
}
