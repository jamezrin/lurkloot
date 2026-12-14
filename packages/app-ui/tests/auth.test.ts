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

describe("a device login under way", () => {
  const target = { platform: "twitch", accountId: "twitch-2" } as const;
  const loginIn = (api: ReturnType<typeof createAuthApi>) =>
    api.latest().find(({ id }) => id === "twitch-2")?.deviceLogin;

  it("is in the list as soon as it starts and ends, without another request", async () => {
    const client = fixtureClient();
    const api = createAuthApi(client);
    await api.accounts();
    await api.startDeviceLogin(target);
    expect(loginIn(api)?.status).toBe("pending");
    await api.cancelDeviceLogin(target);
    expect(loginIn(api)?.status).toBe("cancelled");
    await api.startDeviceLogin({ platform: "kick", options: {} });
    expect(api.latestDeviceLogins().kick?.status).toBe("pending");
    expect(client.calls.filter(({ path }) => path === "/v1/accounts")).toHaveLength(1);
  });

  it("is not brought back by a list asked for before it was cancelled", async () => {
    const client = fixtureClient();
    const api = createAuthApi(client);
    await api.startDeviceLogin(target);
    const { request } = client;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    client.request = (async (method: "GET", path: string, body?: unknown) => {
      const answer = structuredClone(await request(method, path, body));
      if (path === "/v1/accounts") await held;
      return answer;
    }) as typeof client.request;
    const stale = api.accounts();
    await api.cancelDeviceLogin(target);
    release();
    await stale;
    expect(loginIn(api)?.status).toBe("cancelled");
    // A list asked for since does count, as another window may start one.
    await fixtureClient().request("POST", "/v1/accounts/twitch-2/sign-in/device-login", {});
    await api.accounts();
    expect(loginIn(api)?.status).toBe("pending");
  });

  it("is not brought back by a start that is answered after it was cancelled", async () => {
    const client = fixtureClient();
    const api = createAuthApi(client);
    const { request } = client;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    client.request = (async (method: "POST", path: string, body?: unknown) => {
      const answer = structuredClone(await request(method, path, body));
      if (method === "POST") await held;
      return answer;
    }) as typeof client.request;
    const starting = api.startDeviceLogin(target);
    // The row was opened again, and has it from the list.
    await api.accounts();
    expect(loginIn(api)?.status).toBe("pending");
    await api.cancelDeviceLogin(target);
    // Nor when a list was read in between.
    await api.accounts();
    release();
    await starting;
    expect(loginIn(api)?.status).toBe("cancelled");
  });
});

describe("pausing and resuming every account", () => {
  const holding = () => {
    const client = fixtureClient();
    const { request } = client;
    let answer!: (value: PauseAllAnswer) => void;
    let refuse!: (error: Error) => void;
    const sent: string[] = [];
    client.request = ((method: "POST", path: string, body?: unknown) => {
      if (!path.endsWith("-all")) return request(method, path, body);
      sent.push(path);
      return new Promise((resolve, reject) => {
        answer = resolve as typeof answer;
        refuse = reject;
      });
    }) as typeof client.request;
    return {
      api: createAuthApi(client),
      sent,
      answer: (value: PauseAllAnswer) => answer(value),
      refuse: (error: Error) => refuse(error),
    };
  };

  it("asks serve once while it works, and says which way", async () => {
    const { api, sent, answer } = holding();
    const first = api.switchAll(false);
    expect(api.switchedAll()).toEqual({ enabled: false, busy: true, failed: [] });
    // Not a second request, and not the other way round either.
    const second = api.switchAll(true);
    expect(sent).toEqual(["/v1/accounts/pause-all"]);
    answer({ changed: ["twitch"], failed: [] });
    await Promise.all([first, second]);
    // The list is read before it counts as done.
    expect(api.latest()).not.toEqual([]);
    expect(api.switchedAll()).toBeUndefined();
    void api.switchAll(true);
    expect(sent).toEqual(["/v1/accounts/pause-all", "/v1/accounts/resume-all"]);
  });

  it("keeps which accounts failed, until that no longer holds", async () => {
    const { api, answer } = holding();
    const listener = vi.fn();
    api.subscribe(listener);
    const fail = async (failed: string[]) => {
      const done = api.switchAll(false);
      answer({ changed: [], failed });
      await done;
    };
    await fail(["twitch", "kick"]);
    expect(api.switchedAll()).toEqual({ enabled: false, busy: false, failed: ["twitch", "kick"] });
    listener.mockClear();
    // Switched by itself since, as the next list says.
    await api.setEnabled({ id: "kick", platform: "kick" }, false);
    await api.accounts();
    expect(api.switchedAll()?.failed).toEqual(["twitch"]);
    // It is not brought back once the account is on again.
    await api.setEnabled({ id: "kick", platform: "kick" }, true);
    await api.accounts();
    expect(api.switchedAll()?.failed).toEqual(["twitch"]);
    expect(listener).toHaveBeenCalled();
    api.dismissSwitchedAll();
    expect(api.switchedAll()).toBeUndefined();
    await fail(["kick"]);
    void api.switchAll(false);
    expect(api.switchedAll()).toEqual({ enabled: false, busy: true, failed: [] });
  });

  it("goes by the list for what still failed, not by the order of the answers", async () => {
    const { api, answer } = holding();
    await api.accounts();
    // Changed by hand while it worked.
    const overtaken = api.switchAll(false);
    await api.setEnabled({ id: "kick", platform: "kick" }, false);
    answer({ changed: [], failed: ["kick"] });
    await overtaken;
    expect(api.switchedAll()).toBeUndefined();
    // Switched on, and on still: an older change does not hide that.
    const done = api.switchAll(false);
    await api.setEnabled({ id: "kick", platform: "kick" }, true);
    answer({ changed: [], failed: ["kick"] });
    await done;
    expect(api.switchedAll()?.failed).toEqual(["kick"]);
  });

  it("keeps why serve did not do it, and can be asked again", async () => {
    const { api, refuse, sent } = holding();
    const done = api.switchAll(false);
    const error = new Error("no answer");
    refuse(error);
    await done;
    expect(api.switchedAll()).toEqual({ enabled: false, busy: false, failed: [], error });
    void api.switchAll(false);
    expect(sent).toHaveLength(2);
  });
});

it("keeps which removed accounts left data behind, until that is dismissed", async () => {
  const client = fixtureClient();
  const api = createAuthApi(client);
  await api.accounts();
  await api.remove("twitch-2");
  expect(api.leftovers()).toEqual([]);
  const { request } = client;
  client.request = (async (method: "DELETE", path: string, body?: unknown) => ({
    ...(await request<object>(method, path, body)),
    incomplete: true,
  })) as typeof client.request;
  await api.remove("kick");
  expect(api.leftovers()).toMatchObject([{ id: "kick", login: "fixture_viewer" }]);
  api.dismissLeftovers();
  expect(api.leftovers()).toEqual([]);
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

describe("giving up a device login", () => {
  const target = { platform: "kick" } as const;
  const deletes = (client: ReturnType<typeof fixtureClient>) =>
    client.calls.filter(({ method }) => method === "DELETE").length;

  it("asks serve only when one waits", async () => {
    const client = fixtureClient();
    const api = createAuthApi(client);
    await api.accounts();
    expect(await api.abandonDeviceLogin("kick")).toBeUndefined();
    expect(deletes(client)).toBe(0);
    await api.startDeviceLogin(target);
    await api.abandonDeviceLogin("kick");
    expect(deletes(client)).toBe(1);
    expect(api.latestDeviceLogins().kick?.status).toBe("cancelled");
    await api.abandonDeviceLogin("kick");
    expect(deletes(client)).toBe(1);
  });

  it("takes it off the list at once, until serve says otherwise", async () => {
    const client = fixtureClient();
    const api = createAuthApi(client);
    await api.accounts();
    await api.startDeviceLogin(target);
    const { request } = client;
    let refuse!: (error: Error) => void;
    client.request = ((method: "DELETE", path: string) =>
      method === "DELETE"
        ? new Promise((_resolve, reject) => (refuse = reject))
        : request(method, path)) as typeof client.request;
    const abandoned = api.abandonDeviceLogin("kick");
    expect(api.latestDeviceLogins().kick).toBeNull();
    // serve has yet to do it.
    await api.accounts();
    expect(api.latestDeviceLogins().kick).toBeNull();
    refuse(new Error("no answer"));
    await expect(abandoned).rejects.toThrow("no answer");
    await api.accounts();
    expect(api.latestDeviceLogins().kick?.status).toBe("pending");
  });
});
