package com.jamezrin.lurkloot;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import org.json.JSONException;
import org.json.JSONObject;

// Called on one worker, separate from both Android's main thread and Node.
// Never send the per-launch bearer to a system proxy or follow a redirect.
final class ControlPlane {
    private final String url, token;

    ControlPlane(String url, String token) {
        this.url = url + "v1/accounts";
        this.token = token;
    }

    FarmingStatus read(String action) throws IOException, JSONException {
        if (!action.isEmpty() && request(action).getJSONArray("failed").length() > 0)
            return FarmingStatus.message("Some accounts did not change", "Tap to check activity");
        return FarmingStatus.from(request("").getJSONArray("accounts"));
    }

    private JSONObject request(String action) throws IOException, JSONException {
        URL target = new URL(action.isEmpty() ? url : url + "/" + action);
        HttpURLConnection connection = (HttpURLConnection) target.openConnection(Proxy.NO_PROXY);
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(2000);
            connection.setReadTimeout(action.isEmpty() ? 5000 : 35000);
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
