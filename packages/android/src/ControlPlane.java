package com.jamezrin.lurkloot;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

// Called on one worker, separate from both Android's main thread and Node.
// Never send the per-launch bearer to a system proxy or follow a redirect.
final class ControlPlane {
    private final String url, token;
    private final Set<String> failed = new HashSet<>();
    private String lastAction = "";
    private int accountCount;

    ControlPlane(String url, String token) {
        this.url = url + "v1/accounts";
        this.token = token;
    }

    FarmingStatus read(String action) throws IOException, JSONException {
        if (!action.isEmpty()) record(action, request(action).getJSONArray("failed"));
        return status(request("").getJSONArray("accounts"));
    }

    void record(String action, JSONArray failures) throws JSONException {
        lastAction = action;
        // Retrying can return success before an older switch has settled.
        // Reconcile previous failures against the account list below.
        for (int i = 0; i < failures.length(); i++) failed.add(failures.getString(i));
    }

    FarmingStatus status(JSONArray accounts) throws JSONException {
        accountCount = accounts.length();
        // Keep the original direction after partial success. An account can
        // finish late, be fixed in the UI or disappear between polls.
        if (!failed.isEmpty()) {
            boolean resume = lastAction.equals("resume-all");
            Set<String> remaining = new HashSet<>();
            for (int i = 0; i < accountCount; i++) {
                JSONObject account = accounts.getJSONObject(i);
                String id = account.getString("id");
                if (failed.contains(id) && (account.optBoolean("switchPending")
                        || account.getBoolean("enabled") != resume)) remaining.add(id);
            }
            failed.retainAll(remaining);
            if (!failed.isEmpty()) return new FarmingStatus(
                resume ? "Resume incomplete" : "Pause incomplete",
                "Still pending: " + failed.size() + ". " + (resume
                    ? "Resume all uses the current selection and may resume other accounts."
                    : "Pause all also pauses newly enabled accounts.") + " Open Accounts for individual changes.",
                lastAction, -1, FarmingStatus.from(accounts).work);
        }
        return FarmingStatus.from(accounts);
    }

    // The local CLI waits up to 30 seconds per account in sequence.
    int actionTimeout() {
        return (int) Math.min(Integer.MAX_VALUE, 35000L * (1L + accountCount));
    }

    private JSONObject request(String action) throws IOException, JSONException {
        URL target = new URL(action.isEmpty() ? url : url + "/" + action);
        HttpURLConnection connection = (HttpURLConnection) target.openConnection(Proxy.NO_PROXY);
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(2000);
            connection.setReadTimeout(action.isEmpty() ? 5000 : actionTimeout());
            connection.setRequestProperty("Authorization", "Bearer " + token);
            if (!action.isEmpty()) {
                connection.setRequestMethod("POST");
                connection.setRequestProperty("Content-Type", "application/json");
                connection.setDoOutput(true);
                connection.setFixedLengthStreamingMode(2);
                try (OutputStream out = connection.getOutputStream()) {
                    out.write("{}".getBytes(StandardCharsets.UTF_8));
                }
            }
            if (connection.getResponseCode() != 200) throw new IOException("Control plane unavailable");
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(
                    connection.getInputStream(), StandardCharsets.UTF_8))) {
                StringBuilder body = new StringBuilder();
                String line;
                while ((line = reader.readLine()) != null) body.append(line);
                return new JSONObject(body.toString());
            }
        } finally {
            connection.disconnect();
        }
    }
}
