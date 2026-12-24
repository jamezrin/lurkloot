package com.jamezrin.lurkloot;

import java.io.IOException;

// Run against the same temporary, signed-out CLI as smoke.mjs. No secret in argv.
public final class ControlPlaneTest {
    public static void main(String[] args) throws Exception {
        String url = System.getenv("TEST_URL");
        try {
            new ControlPlane(url, "wrong").read("");
            throw new AssertionError("Accepted invalid token");
        } catch (IOException expected) {
            // The authorized request below verifies the endpoint is reachable.
        }
        ControlPlane plane = new ControlPlane(url, System.getenv("TEST_TOKEN"));
        for (String action : new String[]{"", "pause-all", "resume-all"}) {
            FarmingStatus status = plane.read(action);
            assert status.title.equals("Sign in to start farming") : status.title;
        }
    }
}
