package com.jamezrin.lurkloot;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

// No account context, service token or WebView state crosses this boundary.
final class AndroidRelease {
    private static final String REPO = "jamezrin/lurkloot";
    private static final Pattern VERSION = Pattern.compile(
        "(0|[1-9][0-9]{0,3})[.](0|[1-9][0-9]{0,2})[.](0|[1-9][0-9]{0,2})");
    private static final int MAX_BYTES = 1024 * 1024;
    final String version;
    final String url;

    private AndroidRelease(String version, String url) {
        this.version = version;
        this.url = url;
    }

    // Shared by APK packaging and the on-device comparison. A new release
    // must sort above every patch of the previous minor, across workflows.
    static int versionCode(String version) {
        Matcher match = VERSION.matcher(version);
        if (!match.matches()) throw new IllegalArgumentException("Invalid Android version");
        long code = Long.parseLong(match.group(1)) * 1000000
            + Long.parseLong(match.group(2)) * 1000 + Long.parseLong(match.group(3));
        if (code < 1 || code > 2100000000) throw new IllegalArgumentException("Android version out of range");
        return (int) code;
    }

    static AndroidRelease select(JSONObject release, long installed) throws JSONException {
        if (release.getBoolean("draft") || release.getBoolean("prerelease")) return null;
        String tag = release.getString("tag_name");
        if (!tag.startsWith("v")) throw new IllegalArgumentException("Invalid release tag");
        String version = tag.substring(1);
        if (versionCode(version) <= installed) return null;
        String name = "lurkloot-android-" + version + ".apk";
        String url = "https://github.com/" + REPO + "/releases/download/" + tag + "/" + name;
        JSONArray assets = release.getJSONArray("assets");
        for (int i = 0; i < assets.length(); i++) {
            JSONObject asset = assets.getJSONObject(i);
            if (name.equals(asset.optString("name"))
                    && "uploaded".equals(asset.optString("state"))
                    && asset.optLong("size") > 0
                    && url.equals(asset.optString("browser_download_url"))) {
                return new AndroidRelease(version, url);
            }
        }
        // A release can predate Android support.
        return null;
    }

    static AndroidRelease latest(long installed) throws IOException, JSONException {
        URL api = new URL("https://api.github.com/repos/" + REPO + "/releases/latest");
        HttpURLConnection connection = (HttpURLConnection) api.openConnection();
        connection.setConnectTimeout(8000);
        connection.setReadTimeout(10000);
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        connection.setRequestProperty("Accept", "application/vnd.github+json");
        connection.setRequestProperty("User-Agent", "Lurkloot-Android");
        try {
            if (connection.getResponseCode() != 200) throw new IOException("Release lookup failed");
            try (InputStream input = connection.getInputStream()) {
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                byte[] buffer = new byte[8192];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    if (bytes.size() + count > MAX_BYTES) throw new IOException("Release response too large");
                    bytes.write(buffer, 0, count);
                }
                return select(new JSONObject(new String(bytes.toByteArray(), StandardCharsets.UTF_8)), installed);
            }
        } finally {
            connection.disconnect();
        }
    }
}
