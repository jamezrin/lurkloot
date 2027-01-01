import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

// Guards the headless boundary: @lurkloot/core must stay browser-free so the
// extension AND any non-extension runtime (a headless CLI, tests) can reuse the
// farming engine without faking chrome/browser globals. Any import of wxt or a
// webextension polyfill inside core means a browser dependency leaked back in —
// fail loudly here rather than at the next runtime that tries to consume core.
const here = dirname(fileURLToPath(import.meta.url));
const coreSrc = resolve(here, "../../core/src");

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return tsFiles(full);
    return full.endsWith(".ts") ? [full] : [];
  });
}

const FORBIDDEN = /\b(?:import|require)\b[^\n]*["'](wxt(?:\/[^"']*)?|webextension-polyfill)["']/;
const HISTORY_API =
  /\b(?:ActivityPage|DiagnosticsExport|getActivity|exportDiagnostics|clearActivity|activityStorage)\b/;
const FULL_RUNTIME_MESSAGE = /\bRuntimeMessage\b/;
const BROWSER_API = /\b(?:browser|chrome)\s*(?:\?\.|\.|\[)/;
const EXTENSION_IMPORT =
  /\b(?:import|require)\b[^\n]*["'][^"']*packages\/extension|\b(?:import|require)\b[^\n]*["'][^"']*extension\/src/;
// Diagnostics are the English-only surface a user pastes into a bug report, and
// core is where they are written. A locale catalog reaching core is the way that
// guarantee would quietly break; notification copy is localized by the HOST
// through the injected `translate` callback, never by importing a catalog here.
const CATALOG_IMPORT =
  /\b(?:import|require)\b[^\n]*["'](@lurkloot\/locales(?:\/[^"']*)?|@lurkloot\/shared\/i18n)["']/;

describe("@lurkloot/core browser-free boundary", () => {
  it("never imports wxt or a webextension polyfill", () => {
    const offenders = tsFiles(coreSrc).filter((file) => FORBIDDEN.test(readFileSync(file, "utf8")));
    expect(
      offenders,
      `core must stay browser-free; offending files:\n${offenders.join("\n")}`,
    ).toEqual([]);
  });

  it("does not own the extension activity history API", () => {
    const offenders = tsFiles(coreSrc).filter((file) =>
      HISTORY_API.test(readFileSync(file, "utf8")),
    );
    expect(
      offenders,
      `core must not own activity history; offending files:\n${offenders.join("\n")}`,
    ).toEqual([]);
  });

  it("accepts only the core runtime message contract", () => {
    const offenders = tsFiles(coreSrc).filter((file) =>
      FULL_RUNTIME_MESSAGE.test(readFileSync(file, "utf8")),
    );
    expect(
      offenders,
      `core must not accept the extension-wide RuntimeMessage union; offending files:\n${offenders.join("\n")}`,
    ).toEqual([]);
  });

  it("keeps WebExtension API access and extension modules outside core", () => {
    const offenders = tsFiles(coreSrc).filter((file) => {
      const source = readFileSync(file, "utf8");
      const code = source.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
      return BROWSER_API.test(code) || EXTENSION_IMPORT.test(code);
    });
    expect(
      offenders,
      `core must not access WebExtension APIs or extension modules; offending files:\n${offenders.join("\n")}`,
    ).toEqual([]);
  });

  // The streak lane serves any adapter with a WatchStreakSource (#1272), and the
  // balance service any with fetchChannelPointsBalance (#1455). What a platform
  // does differently belongs in its adapter.
  it.each([
    "background/watchStreakLane.ts",
    "background/channelPointsBalances.ts",
    "core/watchStreaks.ts",
    "core/watchCreditSlots.ts",
    "core/secondChannel.ts",
  ])("names no platform in %s", (file) => {
    expect(readFileSync(join(coreSrc, file), "utf8")).not.toMatch(/twitch|kick/i);
  });

  it("writes channel points balances only from the balance service", () => {
    const users = tsFiles(coreSrc)
      .filter((file) =>
        /channelPointsBalances(?!")/.test(readFileSync(file, "utf8").replace(/^import .*$/gm, "")),
      )
      .map((file) => file.slice(coreSrc.length + 1))
      .sort();
    // platformState.ts only classifies the key for merging, and types.ts names
    // the file in a comment. Selection reads through the shared goal ordering helper.
    expect(users).toEqual([
      "background/channelPointsBalances.ts",
      "background/platformState.ts",
      "background/types.ts",
    ]);
  });

  it("writes streak state only from the streak lane", () => {
    const users = (key: RegExp) =>
      tsFiles(coreSrc)
        .filter((file) => key.test(readFileSync(file, "utf8")))
        .map((file) => file.slice(coreSrc.length + 1))
        .filter((file) => !file.startsWith("platforms/"))
        .sort();
    // platformState.ts only classifies the keys for merging, defaults.ts restores
    // the stored one, and adapterSettings.ts names the adapter feature. The
    // platforms only offer a source: they read and send, and write nothing.
    expect(users(/watchStreakLists/)).toEqual([
      "background/platformState.ts",
      "background/watchStreakLane.ts",
    ]);
    expect(users(/watchStreaks:/)).toEqual([
      "background/adapterSettings.ts",
      "background/platformState.ts",
      "background/watchStreakLane.ts",
      "core/defaults.ts",
    ]);
    // The second channel (#1458) shares the credited places with streaks, so it
    // has the same single owner.
    expect(users(/secondChannels/)).toEqual([
      "background/platformState.ts",
      "background/watchStreakLane.ts",
      "core/defaults.ts",
      "core/secondChannel.ts",
    ]);
    expect(users(/claimSpare\(/)).toEqual([
      "background/watchStreakLane.ts",
      "core/watchCreditSlots.ts",
    ]);
  });

  // The record is what keeps a raid from being joined twice (#1457).
  it("records raid joins only from the channel-points service", () => {
    const users = tsFiles(coreSrc)
      .filter((file) => /raidJoins/.test(readFileSync(file, "utf8")))
      .map((file) => file.slice(coreSrc.length + 1))
      .sort();
    // platformState.ts only classifies the key for merging.
    expect(users).toEqual(["background/channelPoints.ts", "background/platformState.ts"]);
    expect(readFileSync(join(coreSrc, "core/scheduler.ts"), "utf8")).not.toMatch(/raid/i);
  });

  it("keeps the scheduler out of watch streaks and the second channel", () => {
    expect(readFileSync(join(coreSrc, "core/scheduler.ts"), "utf8")).not.toMatch(
      /streak|secondChannel/i,
    );
  });

  // A request that retried integrity could open a page to get a token.
  it("sends every watch streak request as a plain attempt", () => {
    const source = readFileSync(join(coreSrc, "platforms/twitch/index.ts"), "utf8");
    for (const name of ["findStreakStreams", "sendStreakWatchEvent", "readWatchStreaks"]) {
      const start = source.indexOf(`private async ${name}(`);
      expect(start, name).toBeGreaterThan(0);
      const method = source.slice(start, source.indexOf("\n  }\n", start));
      expect(method, name).not.toMatch(/gqlWithIntegrityRetry|readWithIntegrityRetry/);
    }
  });

  // A reward code is a bearer value (#1454): only the answer to a user's
  // request may carry one, and no background request may open a page for it.
  it("asks for a reward code only in the service that answers the user", () => {
    const users = (pattern: RegExp) =>
      tsFiles(coreSrc)
        .filter((file) => pattern.test(readFileSync(file, "utf8")))
        .map((file) => file.slice(coreSrc.length + 1))
        .sort();
    expect(users(/\.reveal\(/)).toEqual(["background/rewardCodes.ts"]);
    expect(users(/rewardCodes: \{ \.\.\./)).toEqual(["background/rewardCodes.ts"]);
    for (const file of ["background/rewardCodes.ts", "core/rewardCodes.ts"])
      expect(readFileSync(join(coreSrc, file), "utf8")).not.toMatch(/twitch|kick/i);
    const twitch = readFileSync(join(coreSrc, "platforms/twitch/index.ts"), "utf8");
    const start = twitch.indexOf("readonly rewardCodes: RewardCodeSource");
    expect(start).toBeGreaterThan(0);
    expect(twitch.slice(start, twitch.indexOf("\n  });\n", start))).not.toMatch(
      /IntegrityRetry\(|this\.emit/,
    );
  });

  // As for the streaks: a balance is only shown.
  it("reads a channel points balance as a plain attempt", () => {
    const source = readFileSync(join(coreSrc, "platforms/twitch/index.ts"), "utf8");
    const start = source.indexOf("async fetchChannelPointsBalance(");
    expect(start).toBeGreaterThan(0);
    const method = source.slice(start, source.indexOf("\n  }\n", start));
    expect(method).toContain("this.gql<");
    expect(method).not.toMatch(/IntegrityRetry|ensureIntegrity/);
  });

  it("never imports a message catalog, so diagnostics cannot become localized", () => {
    const offenders = tsFiles(coreSrc).filter((file) =>
      CATALOG_IMPORT.test(readFileSync(file, "utf8")),
    );
    expect(
      offenders,
      `core must stay i18n-free so diagnostics stay English; offending files:\n${offenders.join("\n")}`,
    ).toEqual([]);
  });

  // Browser-tab code staying in packages/extension is checked with the other
  // engine boundaries in engineBoundary.test.ts (#591).

  it("models credential availability without naming or carrying browser credentials", () => {
    // Every background controller module (#592 split controller.ts by owner).
    const controller = tsFiles(join(coreSrc, "background"))
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    expect(controller).toContain("CredentialAvailability");
    expect(controller).not.toMatch(/auth-token|session_token|unique_id|cookie\.value/);
  });

  describe("notification channels (#1214)", () => {
    const relative = (file: string) => file.slice(coreSrc.length + 1).replaceAll("\\", "/");
    const source = (path: string) => readFileSync(join(coreSrc, path), "utf8");

    it("reads the notifications port in the delivery owner only", () => {
      // The only requests the engine makes that are not to a platform: the
      // owner passes the port's fetch to an adapter, which builds every URL.
      const users = tsFiles(coreSrc)
        .filter((file) =>
          /\b(?:ports\.)?notifications(?:!|\?)?\.fetch\b|\bport(?:!|\?)?\.fetch\b/.test(
            readFileSync(file, "utf8"),
          ),
        )
        .map(relative)
        .sort();
      expect(users).toEqual(["background/notifications.ts"]);
    });

    it("never reads an error's message under notifications/", () => {
      // An outcome must not carry a URL or a token, and a fetch error's
      // message can quote the URL.
      const files = tsFiles(join(coreSrc, "notifications"));
      expect(files.length).toBeGreaterThan(0);
      for (const file of files) {
        expect(readFileSync(file, "utf8"), relative(file)).not.toMatch(
          /\b(?:error|err|reason|cause)\??\.message\b/,
        );
      }
    });

    it("keeps every service behind its adapter", () => {
      for (const path of [
        "background/notifications.ts",
        "notifications/types.ts",
        "notifications/content.ts",
        "notifications/request.ts",
        "background/reporting.ts",
      ]) {
        expect(source(path), path).not.toMatch(/discord|ntfy|telegram/i);
      }
    });

    it("sends every channel's request through the one that follows no redirect", () => {
      const adapters = tsFiles(join(coreSrc, "notifications/adapters"));
      expect(adapters.length).toBeGreaterThan(3);
      for (const file of adapters) {
        const text = readFileSync(file, "utf8");
        expect(text, relative(file)).toContain("postNotification(");
        expect(text, relative(file)).not.toMatch(/\bfetch\(|\bredirect\b/);
      }
      const senders = tsFiles(join(coreSrc, "notifications")).filter((file) =>
        /\bfetch\(/.test(readFileSync(file, "utf8")),
      );
      expect(senders.map(relative)).toEqual(["notifications/request.ts"]);
      expect(source("notifications/request.ts")).toContain('redirect: "manual"');
    });

    it("shows an alert by its content, never by a list of types", () => {
      for (const file of tsFiles(join(coreSrc, "notifications"))) {
        if (relative(file) === "notifications/types.ts") continue;
        expect(readFileSync(file, "utf8"), relative(file)).not.toMatch(
          /"(?:reward_earned|reward_claimed|challenge_reward|no_drops_left)"/,
        );
      }
    });
  });
});
