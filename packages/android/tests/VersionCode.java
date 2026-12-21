package com.jamezrin.lurkloot;

// Host-only entry point for build.sh.
public final class VersionCode {
    public static void main(String[] args) {
        System.out.println(AndroidRelease.versionCode(args[0]));
    }
}
