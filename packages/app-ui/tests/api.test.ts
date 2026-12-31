import { describe, expect, it, vi } from "vitest";
import {
  ControlPlaneError,
  createControlPlaneClient,
  sessionTokenStore,
  SNAPSHOT_TAG_HEADER,
  TOKEN_STORAGE_KEY,
  type RepeatedRead,
  type TokenPrompt,
} from "../src/api";
import { describeMessageError, isConnectionFailure } from "../src/errors";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// A serve that wants `Bearer <token>` on every request, as a non-loopback
// bind does.
function guardedServe(token: string) {
  const seen: Array<string | undefined> = [];
  const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const authorization = (init?.headers as Record<string, string> | undefined)?.authorization;
    seen.push(authorization);
    return authorization === `Bearer ${token}`
      ? json(200, { result: { ok: true } })
      : json(401, { error: { code: "unauthorized", message: "A valid bearer token is required" } });
  });
  return { fetchImpl, seen };
}

describe("control plane client", () => {
  it("posts JSON same-origin and returns the parsed body", async () => {
    const fetchImpl = vi.fn(async () => json(200, { result: { settings: {}, state: {} } }));
    const client = createControlPlaneClient({
      tokenStore: sessionTokenStore(sessionStorage),
      promptToken: async () => null,
      fetchImpl,
    });

    await expect(
      client.request("POST", "/v1/accounts/twitch/messages", { type: "getSnapshot" }),
    ).resolves.toEqual({ result: { settings: {}, state: {} } });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/v1/accounts/twitch/messages");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect((init.headers as Record<string, string>)["content-type"]).toBe("application/json");
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
    expect(init.body).toBe('{"type":"getSnapshot"}');
  });

  it("turns serve's typed error body into a ControlPlaneError", async () => {
    const client = createControlPlaneClient({
      tokenStore: sessionTokenStore(sessionStorage),
      promptToken: async () => null,
      fetchImpl: async () =>
        json(400, {
          error: {
            code: "settings_unrepresentable",
            message: "Settings the CLI config cannot hold",
            paths: ["muteFarmingTabs"],
          },
        }),
    });

    const error = await client.request("POST", "/v1/accounts/twitch/messages", {}).catch((e) => e);
    expect(error).toBeInstanceOf(ControlPlaneError);
    expect(error).toMatchObject({
      status: 400,
      code: "settings_unrepresentable",
      paths: ["muteFarmingTabs"],
    });
  });

  it("keeps who signed in instead of the account's user", async () => {
    const client = createControlPlaneClient({
      tokenStore: sessionTokenStore(sessionStorage),
      promptToken: async () => null,
      fetchImpl: async () =>
        json(409, { error: { code: "other_user", message: "Not this one", login: "nightowl" } }),
    });
    await expect(
      client.request("POST", "/v1/accounts/twitch/sign-in/browser-login", {}),
    ).rejects.toMatchObject({ code: "other_user", login: "nightowl" });
  });

  it("reports a request that got no answer as network_error", async () => {
    const client = createControlPlaneClient({
      tokenStore: sessionTokenStore(sessionStorage),
      promptToken: async () => null,
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    const error = await client.request("GET", "/v1/accounts").catch((e) => e);
    expect(error).toMatchObject({ status: 0, code: "network_error" });
    expect(isConnectionFailure(error)).toBe(true);
  });

  it("asks for the token once on a 401, keeps it in sessionStorage and sends it as Bearer", async () => {
    sessionStorage.clear();
    const { fetchImpl, seen } = guardedServe("correct-token-0123456789");
    const promptToken = vi.fn<TokenPrompt>(async () => ({ token: "correct-token-0123456789" }));
    const client = createControlPlaneClient({
      tokenStore: sessionTokenStore(sessionStorage),
      promptToken,
      fetchImpl,
    });

    await expect(client.request("GET", "/v1/accounts")).resolves.toEqual({ result: { ok: true } });
    await client.request("GET", "/v1/accounts");

    expect(promptToken).toHaveBeenCalledTimes(1);
    expect(promptToken).toHaveBeenCalledWith("required");
    expect(sessionStorage.getItem(TOKEN_STORAGE_KEY)).toBe("correct-token-0123456789");
    expect(localStorage.length).toBe(0);
    expect(seen).toEqual([
      undefined,
      "Bearer correct-token-0123456789",
      "Bearer correct-token-0123456789",
    ]);
  });

  it("retries a late 401 after another request signed in with a cookie", async () => {
    sessionStorage.clear();
    let release!: (response: Response) => void;
    const delayed = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const refused = () => json(401, { error: { code: "unauthorized", message: "Sign in" } });
    const fetchImpl = vi
      .fn(async () => json(200, { ok: true }))
      .mockReturnValueOnce(delayed)
      .mockResolvedValueOnce(refused());
    const promptToken = vi.fn<TokenPrompt>(async () => ({}));
    const client = createControlPlaneClient({
      tokenStore: sessionTokenStore(sessionStorage),
      promptToken,
      fetchImpl,
    });
    const pending = client.request("GET", "/v1/accounts");
    await client.request("GET", "/v1/accounts");
    release(refused());
    await expect(pending).resolves.toEqual({ ok: true });
    expect(promptToken).toHaveBeenCalledTimes(1);
  });

  it("retries with no token once the sign-in set a session cookie", async () => {
    sessionStorage.clear();
    let signedIn = false;
    const fetchImpl = vi.fn(async () =>
      signedIn
        ? json(200, { ok: true })
        : json(401, { error: { code: "unauthorized", message: "Sign in" } }),
    );
    const promptToken = vi.fn<TokenPrompt>(async () => {
      signedIn = true;
      return {};
    });
    const store = sessionTokenStore(sessionStorage);
    const client = createControlPlaneClient({ tokenStore: store, promptToken, fetchImpl });
    await expect(client.request("GET", "/v1/accounts")).resolves.toEqual({ ok: true });
    expect(promptToken).toHaveBeenCalledTimes(1);
    expect(store.get()).toBeUndefined();
    const [, init] = fetchImpl.mock.calls[1] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it("leaves a wrong password to the caller instead of asking to sign in", async () => {
    const promptToken = vi.fn<TokenPrompt>(async () => null);
    const client = createControlPlaneClient({
      tokenStore: sessionTokenStore(sessionStorage),
      promptToken,
      fetchImpl: async () =>
        json(401, { error: { code: "wrong_password", message: "That password is not right" } }),
    });
    await expect(
      client.request("POST", "/v1/login/password", { current: "x", password: "y" }),
    ).rejects.toMatchObject({ status: 401, code: "wrong_password" });
    expect(promptToken).not.toHaveBeenCalled();
  });

  it("shares one prompt between requests that meet a 401 together", async () => {
    sessionStorage.clear();
    const { fetchImpl } = guardedServe("correct-token-0123456789");
    let answer: (result: { token?: string }) => void = () => undefined;
    const promptToken = vi.fn<TokenPrompt>(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const client = createControlPlaneClient({
      tokenStore: sessionTokenStore(sessionStorage),
      promptToken,
      fetchImpl,
    });

    const requests = [
      client.request("GET", "/v1/accounts"),
      client.request("POST", "/v1/accounts/twitch/messages", { type: "getSnapshot" }),
      client.request("GET", "/v1/accounts/sign-in/twitch/browser-login"),
    ];
    await vi.waitFor(() => expect(promptToken).toHaveBeenCalled());
    answer({ token: "correct-token-0123456789" });

    await expect(Promise.all(requests)).resolves.toHaveLength(3);
    expect(promptToken).toHaveBeenCalledTimes(1);
  });

  it("forgets a refused token and asks again, saying it was refused", async () => {
    sessionStorage.clear();
    sessionStorage.setItem(TOKEN_STORAGE_KEY, "stale-token-0123456789");
    const { fetchImpl } = guardedServe("correct-token-0123456789");
    const promptToken = vi.fn<TokenPrompt>(async () => ({ token: "correct-token-0123456789" }));
    const client = createControlPlaneClient({
      tokenStore: sessionTokenStore(sessionStorage),
      promptToken,
      fetchImpl,
    });

    await client.request("GET", "/v1/accounts");
    expect(promptToken).toHaveBeenCalledWith("rejected");
    expect(sessionStorage.getItem(TOKEN_STORAGE_KEY)).toBe("correct-token-0123456789");
  });

  it("keeps using the token in memory when sessionStorage refuses it", async () => {
    const refusing = {
      getItem: () => null,
      setItem: () => {
        throw new DOMException("quota", "QuotaExceededError");
      },
      removeItem: () => undefined,
    } as unknown as Storage;
    const { fetchImpl, seen } = guardedServe("correct-token-0123456789");
    const promptToken = vi.fn<TokenPrompt>(async () => ({ token: "correct-token-0123456789" }));
    const client = createControlPlaneClient({
      tokenStore: sessionTokenStore(refusing),
      promptToken,
      fetchImpl,
    });
    await client.request("GET", "/v1/accounts");
    await client.request("GET", "/v1/accounts");
    expect(promptToken).toHaveBeenCalledTimes(1);
    expect(seen.at(-1)).toBe("Bearer correct-token-0123456789");
  });

  it("never falls back to an older stored token once storage refuses a write or a clear", () => {
    const stale = {
      getItem: () => "stale-token-0123456789",
      setItem: () => {
        throw new DOMException("quota", "QuotaExceededError");
      },
      removeItem: () => {
        throw new DOMException("denied", "SecurityError");
      },
    } as unknown as Storage;
    const store = sessionTokenStore(stale);
    expect(store.get()).toBe("stale-token-0123456789");
    store.set("fresh-token-0123456789");
    expect(store.get()).toBe("fresh-token-0123456789");
    store.clear();
    expect(store.get()).toBeUndefined();
  });

  it("reads storage again once a write goes through", () => {
    const backing = new Map<string, string>();
    let refuse = true;
    const flaky = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (refuse) throw new DOMException("quota", "QuotaExceededError");
        backing.set(key, value);
      },
      removeItem: (key: string) => backing.delete(key),
    } as unknown as Storage;
    backing.set(TOKEN_STORAGE_KEY, "stale-token-0123456789");
    const store = sessionTokenStore(flaky);
    store.set("fresh-token-0123456789");
    expect(store.get()).toBe("fresh-token-0123456789");
    refuse = false;
    store.set("newest-token-0123456789");
    expect(backing.get(TOKEN_STORAGE_KEY)).toBe("newest-token-0123456789");
    expect(store.get()).toBe("newest-token-0123456789");
  });

  it("gives up with the 401 when the prompt is dismissed", async () => {
    sessionStorage.clear();
    const { fetchImpl } = guardedServe("correct-token-0123456789");
    const client = createControlPlaneClient({
      tokenStore: sessionTokenStore(sessionStorage),
      promptToken: async () => null,
      fetchImpl,
    });
    await expect(client.request("GET", "/v1/accounts")).rejects.toMatchObject({
      status: 401,
      code: "unauthorized",
    });
  });
});

describe("message errors", () => {
  const t = (key: string, substitutions?: string | string[]) =>
    substitutions ? `${key}(${[substitutions].flat().join("|")})` : key;
  const save = { type: "saveSettings", settingsPatch: {} } as const;

  it("names the settings paths serve refused", () => {
    expect(
      describeMessageError(
        new ControlPlaneError(400, "settings_unrepresentable", "x", [
          "muteFarmingTabs",
          "adFocusMode",
        ]),
        save,
        t,
      ),
    ).toBe("appErrorSettingsUnrepresentable(muteFarmingTabs, adFocusMode)");
    expect(
      describeMessageError(
        new ControlPlaneError(400, "settings_invalid", "x", ["schedulerIntervalMinutes"]),
        save,
        t,
      ),
    ).toBe("appErrorSettingsInvalid(schedulerIntervalMinutes)");
    expect(
      describeMessageError(new ControlPlaneError(503, "settings_unavailable", "x"), save, t),
    ).toBe("appErrorSettingsNotSaved");
  });

  it("stays quiet for a missed poll and for a lost connection, which has its own warning", () => {
    expect(
      describeMessageError(
        new ControlPlaneError(500, "internal_error", "x"),
        { type: "getSnapshot" },
        t,
      ),
    ).toBeUndefined();
    expect(
      describeMessageError(new ControlPlaneError(0, "network_error", "x"), save, t),
    ).toBeUndefined();
    expect(
      describeMessageError(new ControlPlaneError(502, "http_502", "Bad Gateway"), save, t),
    ).toBeUndefined();
    // The Send test action shows its own failure beside the button.
    expect(
      describeMessageError(
        new ControlPlaneError(500, "internal_error", "x"),
        { type: "testNotificationChannel", channel: "discord" },
        t,
      ),
    ).toBeUndefined();
    // serve's own typed 5xx is about the request, not the connection.
    expect(isConnectionFailure(new ControlPlaneError(503, "settings_unavailable", "x"))).toBe(
      false,
    );
  });
});

const snapshotRead = <T>(): RepeatedRead<T> => ({ patience: {}, single: true });

// A serve that tags its answers. A request can be held until a test lets it go;
// what it answers is decided before that, as serve's is.
function taggingServe() {
  const serve = { content: "a", sent: [] as Array<string | null>, down: false, open: 0, most: 0 };
  const holds: Array<Promise<void>> = [];
  const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const tag = new Headers(init?.headers).get(SNAPSHOT_TAG_HEADER);
    serve.sent.push(tag);
    const { content, down } = serve;
    const hold = holds.shift();
    serve.open += 1;
    serve.most = Math.max(serve.most, serve.open);
    if (hold)
      await new Promise<void>((resolve, reject) => {
        void hold.then(resolve);
        init?.signal?.addEventListener("abort", () => {
          serve.open -= 1;
          reject(init.signal!.reason);
        });
      });
    serve.open -= 1;
    if (down) throw new TypeError("Failed to fetch");
    const headers = { [SNAPSHOT_TAG_HEADER]: `tag-${content}` };
    if (tag === `tag-${content}`) return new Response(null, { status: 204, headers });
    return new Response(JSON.stringify({ result: content }), { status: 200, headers });
  });
  const client = createControlPlaneClient({
    tokenStore: sessionTokenStore(sessionStorage),
    promptToken: async () => null,
    fetchImpl,
  });
  const read = snapshotRead<{ result: string }>();
  return {
    serve,
    fetchImpl,
    ask: (into = read) =>
      client.request("POST", "/v1/accounts/twitch/messages", { type: "getSnapshot" }, into),
    hold() {
      let release!: () => void;
      holds.push(new Promise<void>((resolve) => (release = resolve)));
      return release;
    },
  };
}

describe("an answer the client holds", () => {
  it("is returned itself when serve says it did not change", async () => {
    const { serve, ask } = taggingServe();
    const first = await ask();
    expect(first).toEqual({ result: "a" });
    expect(await ask()).toBe(first);
    serve.content = "b";
    const second = await ask();
    expect(second).toEqual({ result: "b" });
    expect(await ask()).toBe(second);
    expect(serve.sent).toEqual([null, "tag-a", "tag-a", "tag-b"]);
  });

  // The rule that keeps requests from piling up on a slow link.
  it("is asked for by one request at a time, the newest, and both callers get its answer", async () => {
    const { serve, ask, hold } = taggingServe();
    hold();
    hold();
    const asked = [ask(), ask()];
    // Asked for after this, so it has to be in the answer.
    serve.content = "b";
    asked.push(ask());
    const answers = await Promise.all(asked);
    expect(answers[2]).toEqual({ result: "b" });
    expect(new Set(answers).size).toBe(1);
    expect(serve.most).toBe(1);
    expect(serve.open).toBe(0);
    expect(await ask()).toBe(answers[0]);
    expect(serve.sent).toEqual([null, null, null, "tag-b"]);
  });

  it("fails for both callers when the one that took its place fails", async () => {
    const { serve, ask, hold } = taggingServe();
    hold();
    const before = ask();
    serve.down = true;
    const after = ask();
    await expect(after).rejects.toMatchObject({ code: "network_error" });
    await expect(before).rejects.toMatchObject({ code: "network_error" });
    serve.down = false;
    expect(await ask()).toEqual({ result: "a" });
  });

  it("is kept through a lost connection", async () => {
    const { serve, ask } = taggingServe();
    const first = await ask();
    serve.down = true;
    await expect(ask()).rejects.toMatchObject({ code: "network_error" });
    serve.down = false;
    expect(await ask()).toBe(first);
  });

  it("is one read's own, and a request without one has none", async () => {
    const { serve, ask, fetchImpl } = taggingServe();
    await ask();
    await ask(snapshotRead());
    expect(serve.sent).toEqual([null, null]);
    await createControlPlaneClient({
      tokenStore: sessionTokenStore(sessionStorage),
      promptToken: async () => null,
      fetchImpl,
    }).request("POST", "/v1/accounts/twitch/messages", { type: "tickNow" });
    expect(serve.sent).toEqual([null, null, null]);
  });

  it("is not held when serve is too old to tag it", async () => {
    const fetchImpl = vi.fn(async () => json(200, { result: "a" }));
    const client = createControlPlaneClient({
      tokenStore: sessionTokenStore(sessionStorage),
      promptToken: async () => null,
      fetchImpl,
    });
    const read: RepeatedRead<unknown> = {
      ...snapshotRead(),
      held: { tag: "from-a-newer-serve", answer: "old" },
    };
    const path = "/v1/accounts/twitch/messages";
    expect(await client.request("POST", path, { type: "getSnapshot" }, read)).toEqual({
      result: "a",
    });
    expect(read.held).toBeUndefined();
  });

  it("is asked about again with the same tag after a sign-in", async () => {
    const tags: Array<string | null> = [];
    let refuse = false;
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const tag = new Headers(init?.headers).get(SNAPSHOT_TAG_HEADER);
      tags.push(tag);
      if (refuse) {
        refuse = false;
        return json(401, { error: { code: "unauthorized", message: "sign in" } });
      }
      const headers = { [SNAPSHOT_TAG_HEADER]: "t" };
      return tag === "t"
        ? new Response(null, { status: 204, headers })
        : new Response('{"result":1}', { headers });
    });
    const client = createControlPlaneClient({
      tokenStore: sessionTokenStore(sessionStorage),
      promptToken: async () => ({}),
      fetchImpl,
    });
    const read = snapshotRead();
    const ask = () =>
      client.request("POST", "/v1/accounts/twitch/messages", { type: "getSnapshot" }, read);
    const first = await ask();
    refuse = true;
    expect(await ask()).toBe(first);
    expect(tags).toEqual([null, "t", "t"]);
  });
});
