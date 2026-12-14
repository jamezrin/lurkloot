import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PauseAllAnswer } from "@lurkloot/shared/controlPlane";
import { createAuthApi } from "../src/auth";
import { resetFixture } from "../fixture/controlPlane";
import { fixtureClient } from "./helpers";

// What the Accounts page asks of serve, and for which account.

beforeEach(() => resetFixture("several"));

describe("signing in to add an account", () => {
  const FILE = { version: 1, credentials: { twitch: { authToken: "as_x", clientId: "c" } } };
  const ADDRESS = "https://www.twitch.tv/#access_token=as_x";

  it("sends which account to copy the settings from, with each way to sign in", async () => {
    const client = fixtureClient();
    const api = createAuthApi(client);
    const options = { copySettingsFrom: "twitch" };
    const target = { platform: "twitch", options } as const;
    await api.startDeviceLogin(target);
    await api.completeBrowserLogin(target, ADDRESS);
    await api.importCredentials(target, FILE);
    expect(client.calls.map(({ body }) => body)).toEqual([
      { options },
      { address: ADDRESS, options },
      { ...FILE, options },
    ]);
  });

  it("takes no options from the picked file", async () => {
    const client = fixtureClient();
    await createAuthApi(client).importCredentials(
      { platform: "twitch", options: {} },
      { ...FILE, options: { copySettingsFrom: "twitch" } },
    );
    expect(client.calls[0]!.body).toEqual({ ...FILE, options: {} });
  });

  it("keeps the sign-ins that add an account beside the list", async () => {
    const api = createAuthApi(fixtureClient());
    expect(api.latestDeviceLogins()).toEqual({ twitch: null, kick: null });
    await api.startDeviceLogin({ platform: "kick" });
    await api.accounts();
    expect(api.latestDeviceLogins().kick?.status).toBe("pending");
    expect(api.latestDeviceLogins()).toBe(api.latestDeviceLogins());
  });
});

describe("pausing and resuming every account", () => {
  it("asks serve once while it works, and says which way", async () => {
    const client = fixtureClient();
    let answer!: (value: PauseAllAnswer) => void;
    client.request = vi.fn(
      () => new Promise<unknown>((resolve) => (answer = resolve as typeof answer)),
    ) as typeof client.request;
    const api = createAuthApi(client);
    const listener = vi.fn();
    api.subscribe(listener);
    const first = api.switchAll(false);
    expect(api.switchingAll()).toBe(false);
    // Not a second request, and not the other way round either.
    const second = api.switchAll(true);
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(client.request).toHaveBeenCalledWith("POST", "/v1/accounts/pause-all", {});
    answer({ changed: ["twitch"], failed: [] });
    expect(await first).toEqual({ changed: ["twitch"], failed: [] });
    expect(await second).toEqual(await first);
    expect(api.switchingAll()).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(2);
    void api.switchAll(true);
    expect(client.request).toHaveBeenLastCalledWith("POST", "/v1/accounts/resume-all", {});
  });

  it("can be asked again after a failure", async () => {
    const client = fixtureClient();
    client.request = (async () => {
      throw new Error("no answer");
    }) as typeof client.request;
    const api = createAuthApi(client);
    await expect(api.switchAll(false)).rejects.toThrow("no answer");
    expect(api.switchingAll()).toBeUndefined();
  });
});

it("switches and removes the account it is given", async () => {
  const client = fixtureClient();
  const api = createAuthApi(client);
  await api.setEnabled({ id: "twitch-2", platform: "twitch" }, false);
  await api.remove("twitch-2");
  expect(client.calls).toEqual([
    {
      method: "POST",
      path: "/v1/accounts/twitch-2/messages",
      body: { type: "setAutomation", platform: "twitch", enabled: false },
    },
    { method: "DELETE", path: "/v1/accounts/twitch-2" },
  ]);
  expect((await api.accounts()).accounts.map(({ id }) => id)).toEqual(["twitch", "kick"]);
});
