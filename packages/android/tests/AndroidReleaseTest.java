package com.jamezrin.lurkloot;

import org.json.JSONArray;
import org.json.JSONObject;

public final class AndroidReleaseTest {
    public static void main(String[] args) throws Exception {
        int installed = AndroidRelease.versionCode("1.9.999");
        assert installed == 1009999;
        assert AndroidRelease.versionCode("1.10.0") == installed + 1;
        assert AndroidRelease.versionCode("2.0.0") > AndroidRelease.versionCode("1.999.999");
        for (String invalid : new String[]{"0.0.0", "1.01.0", "1.0.1000", "1.1000.0", "1.0.0-beta", "2100.0.1", "v2.0.0", "../2.0.0"}) {
            try {
                AndroidRelease.versionCode(invalid);
                throw new AssertionError(invalid);
            } catch (IllegalArgumentException expected) {}
        }
        String apk = "lurkloot-android-1.10.0.apk";
        String url = "https://github.com/jamezrin/lurkloot/releases/download/v1.10.0/" + apk;
        JSONObject asset = new JSONObject().put("name", apk).put("browser_download_url", url)
            .put("state", "uploaded").put("size", 150);
        JSONArray assets = new JSONArray();
        JSONObject release = new JSONObject().put("tag_name", "v1.10.0")
            .put("draft", false).put("prerelease", false).put("assets", assets);
        assert AndroidRelease.select(release, installed) == null;
        assets.put(asset);
        AndroidRelease found = AndroidRelease.select(release, installed);
        assert found.url.equals(url) && found.version.equals("1.10.0");
        assert AndroidRelease.select(release, installed + 1) == null;
        assert AndroidRelease.select(release, installed + 2) == null;
        for (String flag : new String[]{"draft", "prerelease"}) {
            assert AndroidRelease.select(release.put(flag, true), installed) == null;
            release.put(flag, false);
        }
        for (String field : new String[]{"name", "state", "size", "browser_download_url"}) {
            Object value = asset.get(field);
            asset.put(field, field.equals("size") ? 0 : "https://example.org/" + apk);
            assert AndroidRelease.select(release, installed) == null;
            asset.put(field, value);
        }
    }
}
