import { describe, expect, it } from "vitest";
import { accountActivity, accountEntry } from "@lurkloot/ui";
import type { AccountView } from "@lurkloot/shared/controlPlane";
import type { PlatformAuthStatus } from "@lurkloot/shared/models";

// How the app's list of accounts reads in the switcher: one status for each,
// and whether it waits for the user.

type Changes = Omit<Partial<AccountView>, "auth" | "farming"> & {
  auth?: PlatformAuthStatus;
  session?: NonNullable<AccountView["farming"]>["session"];
  manualClosePaused?: true;
  failing?: true;
};

function account({ auth = "healthy", session, manualClosePaused, failing, ...rest }: Changes = {}) {
  return {
    id: "twitch",
    platform: "twitch",
    login: "nightowl",
    enabled: true,
    running: true,
    deviceLogin: null,
    auth: {
      status: auth,
      credential:
        auth === "missing_credentials"
          ? { present: false, source: "none", status: "missing_credentials" }
          : { present: true, source: "stored", status: "checking" },
    },
    farming: {
      session: session ?? { status: "watching" },
      ...(manualClosePaused ? { manualClosePaused } : {}),
      ...(failing ? { failing } : {}),
    },
    ...rest,
  } satisfies AccountView as AccountView;
}

const WITHOUT_ENGINE = { running: false, farming: undefined };

describe("accountEntry", () => {
  it("names the account", () => {
    expect(accountEntry(account({ id: "twitch-2" }))).toMatchObject({
      id: "twitch-2",
      platform: "twitch",
      login: "nightowl",
    });
    expect(accountEntry(account({ login: undefined })).login).toBeUndefined();
  });

  it.each<[string, Changes, labelKey: string, tone: string, needsUser: boolean]>([
    ["watching", {}, "accountFarming", "ok", false],
    ["nothing to watch", { session: { status: "idle" } }, "accountNothingToFarm", "muted", false],
    ["off", { enabled: false }, "pausedStatus", "muted", false],
    [
      "in its daily pause",
      { session: { status: "paused", reasonCode: "scheduled_pause" } },
      "pausedStatus",
      "muted",
      false,
    ],
    [
      "watched by hand",
      { session: { status: "paused", reasonCode: "manual_watch" } },
      "pausedStatus",
      "muted",
      false,
    ],
    ["its tab closed", { manualClosePaused: true }, "pausedStatus", "muted", false],
    ["starting", { session: { status: "starting" } }, "automationChecking", "muted", false],
    ["its sign-in checked", { auth: "checking" }, "automationChecking", "muted", false],
    [
      "no engine yet",
      { auth: "checking", ...WITHOUT_ENGINE },
      "automationChecking",
      "muted",
      false,
    ],
    ["a refused sign-in", { auth: "invalid_credentials" }, "accountSignInAgain", "warning", true],
    ["signed out", { auth: "missing_credentials" }, "appAccountSignedOut", "muted", false],
    ["no connection", { auth: "unavailable" }, "appAccountUnavailable", "warning", false],
    ["a blocked check", { auth: "blocked" }, "appAccountUnavailable", "warning", false],
    [
      "errors from the platform",
      { session: { status: "error", reasonCode: "platform_backoff" } },
      "appAccountUnavailable",
      "warning",
      false,
    ],
    [
      "an engine that failed to start",
      { auth: "unavailable", ...WITHOUT_ENGINE },
      "appAccountUnavailable",
      "warning",
      false,
    ],
    // It is in trouble, whatever it is doing meanwhile.
    ["a critical failure", { failing: true }, "accountFarming", "warning", true],
  ])("reads %s", (_, changes, labelKey, tone, needsUser) => {
    const entry = accountEntry(account(changes));
    expect(entry.status).toEqual({ labelKey, tone });
    expect(entry.needsUser).toBe(needsUser);
  });

  // The engine checks an account now and then, and one that is off never. What is
  // saved says at once that somebody signed in or out.
  it("goes by the saved sign-in when the last check is from before it", () => {
    const signedOut = account({ auth: "missing_credentials" }).auth;
    const signedIn = account().auth;
    const status = (auth: AccountView["auth"]) =>
      accountEntry({ ...account(), auth }).status.labelKey;
    expect(status({ ...signedIn, credential: signedOut.credential })).toBe("appAccountSignedOut");
    expect(status({ ...signedOut, credential: signedIn.credential })).toBe("automationChecking");
    expect(
      status({ ...signedIn, credential: { ...signedIn.credential, status: "unavailable" } }),
    ).toBe("appAccountUnavailable");
  });

  it("asks nothing about a critical failure of an account the user signed out", () => {
    const entry = accountEntry(account({ auth: "missing_credentials", failing: true }));
    expect(entry.status).toEqual({ labelKey: "appAccountSignedOut", tone: "muted" });
    expect(entry.needsUser).toBe(false);
  });

  it.each<[string, Changes]>([
    ["a refused sign-in", { auth: "invalid_credentials" }],
    ["a critical failure", { failing: true }],
  ])("asks nothing about %s of an account the user paused", (_, changes) => {
    const entry = accountEntry(account({ ...changes, enabled: false }));
    expect(entry.status).toEqual({ labelKey: "pausedStatus", tone: "muted" });
    expect(entry.needsUser).toBe(false);
  });

  describe("an account that repeats another", () => {
    // It has no engine, so whatever else is said of it is not the reason.
    const repeated = (changes: Changes = {}) =>
      account({
        id: "twitch-2",
        login: "old_name",
        repeats: "twitch",
        auth: "checking",
        ...WITHOUT_ENGINE,
        ...changes,
      });

    it.each([true, false])("names the other one's user and waits for this one's (on: %s)", (on) => {
      const entry = accountEntry(repeated({ enabled: on }), [account(), repeated()]);
      expect(entry.status).toEqual({
        labelKey: "accountRepeats",
        labelArgs: ["nightowl"],
        tone: "warning",
      });
      expect(entry.needsUser).toBe(true);
    });

    it("falls back on its own name, as they are the same user, and then on the id", () => {
      const others = [account({ login: undefined })];
      expect(accountEntry(repeated(), others).status.labelArgs).toEqual(["old_name"]);
      expect(accountEntry(repeated({ login: undefined }), others).status.labelArgs).toEqual([
        "twitch",
      ]);
    });
  });
});

describe("accountActivity", () => {
  const t = (key: string, substitutions?: string | string[]) =>
    [key, ...[substitutions ?? []].flat()].join(" ");
  const activity = (changes: Changes, watching?: { channel: string; title?: string }) => {
    const it = account(changes);
    return accountActivity(watching ? { ...it, farming: { ...it.farming!, watching } } : it, t);
  };

  it.each([
    [{ channel: "shroud", title: "Summer drops" }, "watchingLabel shroud · Summer drops"],
    // The id of a Twitch Extension, which has a name on screen.
    [{ channel: "shroud", title: "nopixel" }, "watchingLabel shroud · navNoPixel"],
    [{ channel: "shroud" }, "watchingLabel shroud · watchlistTab"],
  ])("names what it watches and for what", (watching, text) => {
    expect(activity({}, watching)).toBe(text);
  });

  it.each<[Changes, string]>([
    [{ session: { status: "idle" } }, "waitingEligibleStream"],
    [{ session: { status: "error" } }, "authPlatformTemporarilyUnavailable"],
    [{ enabled: false }, "watchingPausedHint"],
    [{ auth: "checking", ...WITHOUT_ENGINE }, "authCheckingDetail"],
    [{ auth: "missing_credentials" }, "authSignInMissing"],
  ])("otherwise says what the status line does", (changes, text) => {
    expect(activity(changes)).toBe(text);
  });
});
