import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "@lurkloot/locales/messages/en.json";
import type { AccountsAnswer, DeviceLoginAnswer } from "@lurkloot/shared/controlPlane";
import type { Platform } from "@lurkloot/shared/models";
import { DEVICE_LOGIN_POLL_MS } from "../src/accounts/useDeviceLogin";
import { ControlPlaneError } from "../src/api";
import { DESKTOP_HOST_PROPERTY, TWITCH_SIGN_IN_EVENT } from "../src/desktopHost";
import { resetFixture, setFixtureDeviceToken } from "../fixture/controlPlane";
import {
  addButton,
  addForm,
  addTo,
  type Client,
  inForm,
  isOpen,
  listing,
  methodsFor,
  mountPage,
  openRow,
  paste,
  pick,
  requests,
  rowOf,
  rows,
  signInTo,
  unmountPage,
  within,
} from "./accountsPage";
import { click, mountApp, unmountApp } from "./appHarness";
import { fixtureClient } from "./helpers";

const text = (key: string) => (en as Record<string, { message: string }>)[key]!.message;

beforeEach(() => {
  resetFixture("several");
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  unmountPage();
  unmountApp();
  setFixtureDeviceToken(undefined);
  Reflect.deleteProperty(window, DESKTOP_HOST_PROPERTY);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const step = () => addForm()?.getAttribute("data-add-step");
const platformOption = (platform: Platform) =>
  inForm(`[data-add-platform="${platform}"]`) as HTMLButtonElement;
const settings = () => inForm("[data-add-settings]");
const cancel = () => click(inForm("[data-add-cancel]"));
const alreadyHere = () => inForm("[data-add-already-here]")?.textContent;
const noteOf = (id: string) => within(id, "[data-account-signed-in]")?.textContent;
const kickFile = (token: string) =>
  JSON.stringify({ credentials: { kick: { sessionToken: token } } });
const startCode = (element: Element) => click(element.querySelector("[data-device-login-start]"));
const code = () => inForm("[data-device-login-code]")?.textContent;

const settingOptions = () =>
  [...document.querySelectorAll<HTMLElement>("[role=option]")].map((option) => option.textContent);
async function openSettings() {
  if (settings()!.hasAttribute("data-popup-open")) return;
  await act(async () => {
    const trigger = settings()!;
    trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    trigger.click();
  });
}
async function copyFrom(id: string) {
  await openSettings();
  const option = document.querySelector<HTMLElement>(`[role=option][data-value="${id}"]`)!;
  await act(async () => {
    option.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    option.click();
  });
}

/** A client that answers the requests `held` picks only on `release`. */
function holding(held: (method: string, path: string) => boolean) {
  const client = fixtureClient();
  const { request } = client;
  const waiting: (() => void)[] = [];
  client.request = (async (method: "POST", path: string, body?: unknown) => {
    const answer = await request(method, path, body);
    if (held(method, path)) await new Promise<void>((resolve) => waiting.push(resolve));
    return answer;
  }) as Client["request"];
  return {
    client,
    release: () => act(async () => waiting.shift()!()),
  };
}

describe("the first step", () => {
  it("opens from the toolbar, and has the platform, the settings and two buttons", async () => {
    const { client } = await mountPage();
    expect(addForm()).toBeNull();
    expect(addButton().textContent).toBe("accountAdd");
    await click(addButton());
    expect(step()).toBe("choose");
    expect(platformOption("twitch").getAttribute("aria-pressed")).toBe("true");
    expect(settings()?.textContent).toBe("accountAddDefaults");
    expect(inForm("[data-add-sign-in]")?.textContent).toBe("signInToTwitch");
    expect(inForm("[data-add-cancel]")).not.toBeNull();
    expect(inForm("[data-sign-in-methods]")).toBeNull();
    await click(platformOption("kick"));
    expect(inForm("[data-add-sign-in]")?.textContent).toBe("signInToKick");
    expect(requests(client)).toEqual([]);
  });

  it("moves the focus into it, and back when it is closed", async () => {
    await mountPage();
    await click(addButton());
    expect(document.activeElement).toBe(platformOption("twitch"));
    // The arrow keys go on from there.
    expect(platformOption("twitch").tabIndex).toBe(0);
    // Pressed again, it only goes back there.
    await click(platformOption("kick"));
    addButton().focus();
    await click(addButton());
    expect(document.activeElement).toBe(platformOption("kick"));
    await cancel();
    expect(addForm()).toBeNull();
    expect(document.activeElement).toBe(addButton());
  });

  it("offers the settings of the platform's own accounts, and starts over with another one", async () => {
    await mountPage();
    await click(addButton());
    await openSettings();
    expect(settingOptions()).toEqual([
      "accountAddDefaults",
      "accountAddCopy:fixture_viewer",
      "accountAddCopy:fixture_alt",
    ]);
    await copyFrom("twitch-2");
    expect(settings()?.textContent).toBe("accountAddCopy:fixture_alt");
    await click(platformOption("kick"));
    expect(settings()?.textContent).toBe("accountAddDefaults");
    await click(platformOption("twitch"));
    expect(settings()?.textContent).toBe("accountAddDefaults");
  });

  it("offers no settings of a stand-in, or of an account that repeats another", async () => {
    await mountPage(
      listing(() => [
        { id: "twitch", login: "nightowl" },
        { id: "twitch-2", repeats: "twitch" },
        { id: "kick", platform: "kick", placeholder: true },
      ]),
    );
    await click(addButton());
    // The first platform without an account.
    expect(platformOption("kick").getAttribute("aria-pressed")).toBe("true");
    expect(settings()).toBeNull();
    await click(platformOption("twitch"));
    await openSettings();
    expect(settingOptions()).toEqual(["accountAddDefaults", "accountAddCopy:nightowl"]);
  });

  it("warns about a second account on a platform, and lets the user go on", async () => {
    resetFixture("onePerPlatform");
    await mountPage();
    await click(addButton());
    expect(inForm("[data-add-warning]")).toBeNull();
    await click(platformOption("twitch"));
    expect(inForm("[data-add-warning]")?.textContent).toBe("accountAddWarning:Twitch");
    await click(inForm("[data-add-sign-in]"));
    expect(inForm("[data-browser-login-address]")).not.toBeNull();
  });
});

describe("the second step", () => {
  it("keeps what was chosen in sight, and as it is", async () => {
    await mountPage();
    await click(addButton());
    await copyFrom("twitch-2");
    await click(inForm("[data-add-sign-in]"));
    expect(step()).toBe("signIn");
    expect(platformOption("twitch").getAttribute("aria-pressed")).toBe("true");
    for (const platform of ["twitch", "kick"] as const)
      expect(platformOption(platform).disabled).toBe(true);
    expect(settings()?.textContent).toBe("accountAddCopy:fixture_alt");
    expect(settings()?.hasAttribute("data-disabled")).toBe(true);
    expect(inForm("[data-add-sign-in]")).toBeNull();
    expect(inForm("[data-sign-in-methods]")!.contains(document.activeElement)).toBe(true);
  });

  it.each([
    ["a pasted address", (form: Element) => paste(form, "as_owl")],
    [
      "a file",
      (form: Element) =>
        pick(form, JSON.stringify({ credentials: { twitch: { authToken: "x", clientId: "c" } } })),
    ],
    ["a code", startCode],
  ])("sends the chosen settings with %s", async (_name, signIn) => {
    const { client } = await mountPage();
    await click(addButton());
    await copyFrom("twitch-2");
    await click(inForm("[data-add-sign-in]"));
    await signIn(addForm());
    await vi.waitFor(() =>
      expect(client.calls.find(({ method }) => method === "POST")?.body).toMatchObject({
        options: { copySettingsFrom: "twitch-2" },
      }),
    );
  });

  it.each(["choose", "signIn"])(
    "falls back to the defaults when the account to copy is gone (%s)",
    async (at) => {
      const { client, api } = await mountPage();
      await click(addButton());
      await copyFrom("twitch-2");
      if (at === "signIn") await click(inForm("[data-add-sign-in]"));
      await fixtureClient().request("DELETE", "/v1/accounts/twitch-2");
      await act(async () => void (await api.accounts()));
      expect(settings()?.textContent).toBe("accountAddDefaults");
      if (at === "choose") await click(inForm("[data-add-sign-in]"));
      await paste(addForm(), "as_owl");
      await vi.waitFor(() => expect(rowOf("twitch-3")).not.toBeNull());
      const sent = client.calls.find(({ method }) => method === "POST")?.body;
      expect((sent as { options: unknown }).options).toEqual({});
    },
  );

  // serve knows before the next list does.
  it("says nothing of an address when serve refuses the account to copy", async () => {
    await mountPage();
    await click(addButton());
    await copyFrom("twitch-2");
    await click(inForm("[data-add-sign-in]"));
    await fixtureClient().request("DELETE", "/v1/accounts/twitch-2");
    await paste(addForm(), "as_owl");
    await vi.waitFor(() =>
      expect(inForm('[data-account-notice="error"]')?.textContent).toBe(
        "appErrorGeneric:invalid_request",
      ),
    );
    await vi.waitFor(() => expect(settings()?.textContent).toBe("accountAddDefaults"));
  });

  it("cancels nothing when nothing waits", async () => {
    const { client } = await mountPage();
    await addTo("twitch");
    await cancel();
    expect(addForm()).toBeNull();
    expect(document.activeElement).toBe(addButton());
    expect(requests(client)).toEqual([]);
  });

  it("cancels a device login that waits", async () => {
    const { client } = await mountPage();
    await startCode(await addTo("kick"));
    await vi.waitFor(() => expect(code()).toBe("482913"));
    await cancel();
    expect(addForm()).toBeNull();
    expect(requests(client).at(-1)).toBe("DELETE /v1/accounts/sign-in/kick/device-login");
    await addTo("kick");
    expect(code()).toBeUndefined();
  });

  it("shows only the code while it waits, and then the rest with the same choice", async () => {
    const { client } = await mountPage();
    await click(addButton());
    await copyFrom("twitch-2");
    await click(inForm("[data-add-sign-in]"));
    await startCode(addForm());
    await vi.waitFor(() => expect(code()).toBe("WDJB-MJHT"));
    expect(inForm("[data-browser-login-address]")).toBeNull();
    expect(inForm("[data-import-open]")).toBeNull();
    expect(settings()?.textContent).toBe("accountAddCopy:fixture_alt");
    await click(inForm("[data-device-login-cancel]"));
    await vi.waitFor(() => expect(inForm("[data-browser-login-address]")).not.toBeNull());
    expect(step()).toBe("signIn");
    expect(inForm("[data-account-notice]")?.textContent).toBe("appDeviceLoginCancelled");
    await paste(addForm(), "as_owl");
    await vi.waitFor(() => expect(rowOf("twitch-3")).not.toBeNull());
    expect(client.calls.find(({ path }) => path.endsWith("/browser-login"))?.body).toMatchObject({
      options: { copySettingsFrom: "twitch-2" },
    });
  });

  it("closes only once serve has cancelled the one that is being started", async () => {
    const { client, release } = holding(
      (method, path) => ["POST", "DELETE"].includes(method) && path.endsWith("/device-login"),
    );
    await mountPage({ client });
    await startCode(await addTo("kick"));
    await cancel();
    expect(requests(client).at(-1)).toBe("DELETE /v1/accounts/sign-in/kick/device-login");
    expect(inForm("[data-add-cancel]")?.getAttribute("aria-busy")).toBe("true");
    await cancel();
    expect(requests(client)).toHaveLength(2);
    // The start is answered, and then the cancel.
    await release();
    expect(addForm()).not.toBeNull();
    await release();
    expect(addForm()).toBeNull();
    expect(document.activeElement).toBe(addButton());
    await addTo("kick");
    expect(code()).toBeUndefined();
  });

  it("cancels again when the cancel got to serve before the start did", async () => {
    const client = fixtureClient();
    const { request } = client;
    let begin!: () => void;
    const held = new Promise<void>((resolve) => (begin = resolve));
    client.request = (async (method: "POST", path: string, body?: unknown) => {
      if (method === "POST") await held;
      return request(method, path, body);
    }) as Client["request"];
    await mountPage({ client });
    await startCode(await addTo("kick"));
    await cancel();
    expect(addForm()).not.toBeNull();
    await act(async () => begin());
    await vi.waitFor(() => expect(addForm()).toBeNull());
    const { deviceLogins } = await fixtureClient().request<AccountsAnswer>("GET", "/v1/accounts");
    expect(deviceLogins.kick?.status).toBe("cancelled");
  });

  it("cancels again when an early cancel response arrives after the start response", async () => {
    const client = fixtureClient();
    const { request } = client;
    let begin!: () => void;
    const held = new Promise<void>((resolve) => (begin = resolve));
    let deliver!: () => void;
    const delayed = new Promise<void>((resolve) => (deliver = resolve));
    client.request = (async (method: "POST" | "DELETE", path: string, body?: unknown) => {
      if (method === "POST") await held;
      const result = await request(method, path, body);
      if (method === "DELETE") await delayed;
      return result;
    }) as Client["request"];
    await mountPage({ client });
    await startCode(await addTo("kick"));
    await cancel();
    expect(addForm()).not.toBeNull();
    await act(async () => begin());
    await act(async () => deliver());
    await vi.waitFor(() => expect(addForm()).toBeNull());
    const { deviceLogins } = await fixtureClient().request<AccountsAnswer>("GET", "/v1/accounts");
    expect(deviceLogins.kick?.status).toBe("cancelled");
  });

  it("stays open when the cancel failed, and can be pressed again", async () => {
    const client = fixtureClient();
    const { request } = client;
    let refuse = true;
    client.request = (async (method: "DELETE", path: string, body?: unknown) => {
      if (method === "DELETE" && refuse) throw new ControlPlaneError(0, "network_error", "x");
      return request(method, path, body);
    }) as Client["request"];
    await mountPage({ client });
    await startCode(await addTo("kick"));
    await vi.waitFor(() => expect(code()).toBe("482913"));
    await cancel();
    expect(code()).toBe("482913");
    expect(inForm('[data-account-notice="error"]')?.textContent).toBe("appErrorNetwork");
    expect(inForm("[data-add-cancel]")?.getAttribute("aria-busy")).toBe("false");
    refuse = false;
    await cancel();
    expect(addForm()).toBeNull();
  });
});

describe("an account that is added", () => {
  it("is the one shown, and its open row says so, and that it is being checked", async () => {
    const { viewed, client } = await mountPage();
    await paste(await addTo("twitch"), "as_owl");
    await vi.waitFor(() => expect(isOpen("twitch-3")).toBe(true));
    expect(addForm()).toBeNull();
    expect(document.activeElement).toBe(addButton());
    expect(viewed.choose).toHaveBeenCalledExactlyOnceWith({ id: "twitch-3", platform: "twitch" });
    expect(noteOf("twitch-3")).toBe("accountAdded:owl");
    expect(rowOf("twitch-3")!.textContent).toContain("automationChecking");
    expect(within("twitch-3", "[data-import-done]")).toBeNull();
    expect(requests(client)).toEqual(["POST /v1/accounts/sign-in/twitch/browser-login"]);
    for (const kept of [document.body.innerHTML, JSON.stringify({ ...localStorage })])
      expect(kept).not.toContain("as_owl");
  });

  it("goes by the name the list has while nobody knows the username", async () => {
    const { api } = await mountPage();
    await paste(await addTo("twitch"), "late_owl");
    await vi.waitFor(() =>
      expect(noteOf("twitch-3")).toBe("accountAdded:windowAccountTitle:Twitch"),
    );
    await act(async () => void (await api.accounts()));
    expect(noteOf("twitch-3")).toBe("accountAdded:owl");
  });

  it("reminds of the file it came from", async () => {
    await mountPage();
    await pick(await addTo("kick"), kickFile("as_owl"));
    await vi.waitFor(() => expect(isOpen("kick-2")).toBe(true));
    expect(noteOf("kick-2")).toBe("accountAdded:owl");
    expect(within("kick-2", "[data-import-done]")).not.toBeNull();
  });

  it("is told by its code too", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { viewed } = await mountPage();
    await startCode(await addTo("kick"));
    await act(() => vi.advanceTimersByTimeAsync(15 * DEVICE_LOGIN_POLL_MS));
    await vi.waitFor(() => expect(isOpen("kick-2")).toBe(true));
    expect(addForm()).toBeNull();
    expect(viewed.choose).toHaveBeenCalledOnce();
  });

  it("does not take the focus from what the user went on to", async () => {
    const { client, release } = holding((_method, path) => path.endsWith("/browser-login"));
    await mountPage({ client });
    await paste(await addTo("twitch"), "as_owl");
    await openRow("kick");
    within("kick", "[data-account-open]")!.focus();
    await release();
    await vi.waitFor(() => expect(addForm()).toBeNull());
    expect(isOpen("kick")).toBe(true);
    expect(isOpen("twitch-3")).toBe(false);
    expect(document.activeElement).toBe(within("kick", "[data-account-open]"));
    await openRow("twitch-3");
    expect(noteOf("twitch-3")).toBe("accountAdded:owl");
  });
});

describe("a user who is here already", () => {
  it("is named in the form, which stays, and nothing else changes", async () => {
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
    const { viewed } = await mountPage();
    await paste(await addTo("twitch"), "as_fixture_viewer");
    await vi.waitFor(() =>
      expect(alreadyHere()).toBe(
        "accountAlreadyHere:fixture_viewer accountAlreadyHerePrivateWindow",
      ),
    );
    expect(scrolled.mock.contexts).toEqual([inForm("[data-add-already-here]")!.parentElement]);
    scrolled.mockRestore();
    expect(viewed.choose).not.toHaveBeenCalled();
    expect(isOpen("twitch")).toBe(false);
    expect(inForm("[data-import-done]")).toBeNull();
    // It is about the last sign-in only.
    await paste(addForm(), "rejected");
    expect(alreadyHere()).toBeUndefined();
  });

  it("counts as signed in again, so an old refusal is over", async () => {
    await mountPage();
    await paste(await addTo("twitch"), "as_fixture_alt");
    await vi.waitFor(() => expect(alreadyHere()).toContain("fixture_alt"));
    expect(within("twitch-2", "[data-account-sign-in]")).toBeNull();
    await openRow("twitch-2");
    expect(noteOf("twitch-2")).toBe("appTwitchBrowserLoginDoneAs:fixture_alt");
  });

  it("is told so after a code, which does not also say that it signed in", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    setFixtureDeviceToken("as_fixture_viewer");
    await mountPage();
    await startCode(await addTo("kick"));
    await act(() => vi.advanceTimersByTimeAsync(15 * DEVICE_LOGIN_POLL_MS));
    await vi.waitFor(() => expect(alreadyHere()).toContain("accountAlreadyHere:fixture_viewer"));
    expect(inForm("[data-account-notice]")).toBeNull();
    expect(inForm("[data-device-login-start]")).not.toBeNull();
  });

  it("has the reminder of the file in the form as well", async () => {
    await mountPage();
    await pick(await addTo("kick"), kickFile("as_fixture_viewer"));
    await vi.waitFor(() => expect(alreadyHere()).toContain("fixture_viewer"));
    expect(inForm("[data-import-done]")).not.toBeNull();
  });

  it("gets no advice about a private window in the desktop app", async () => {
    Object.defineProperty(window, DESKTOP_HOST_PROPERTY, { value: {}, configurable: true });
    await mountPage();
    await paste(await addTo("twitch"), "as_fixture_viewer");
    await vi.waitFor(() => expect(alreadyHere()).toBe("accountAlreadyHere:fixture_viewer"));
  });

  it("is not taken for one by a list that came before the desktop window's answer", async () => {
    Object.defineProperty(window, DESKTOP_HOST_PROPERTY, {
      value: { twitchSignInWindow: true },
      configurable: true,
    });
    const { api, adapter } = await mountPage();
    await click(addButton());
    await copyFrom("twitch-2");
    await click(inForm("[data-add-sign-in]"));
    await click(inForm("[data-sign-in-window-open]"));
    await vi.waitFor(() => expect(adapter.openLink).toHaveBeenCalled());
    const hash = new URL(adapter.openLink.mock.calls[0]![0] as string).hash;
    expect(hash).toContain("&copy-from=twitch-2");
    const requestId = new URLSearchParams(hash.slice(1)).get("request");
    await fixtureClient().request("POST", "/v1/accounts/sign-in/twitch/browser-login", {
      address: "https://www.twitch.tv/#access_token=as_owl",
    });
    await act(async () => void (await api.accounts()));
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(TWITCH_SIGN_IN_EVENT, {
          detail: {
            requestId,
            accountId: "twitch-3",
            outcome: "added",
            status: "signedIn",
            login: "owl",
            environmentOverride: false,
          },
        }),
      );
    });
    await vi.waitFor(() => expect(noteOf("twitch-3")).toBe("accountAdded:owl"));
    expect(addForm()).toBeNull();
  });
});

describe("an answer that comes late", () => {
  const slowPaste = async (token: string) => {
    const { client, release } = holding((_method, path) => path.endsWith("/browser-login"));
    const page = await mountPage({ client });
    await paste(await addTo("twitch"), token);
    return { ...page, release };
  };

  it("is still told of on the row when the form was closed", async () => {
    const { release, viewed, client } = await slowPaste("as_owl");
    await cancel();
    await release();
    await vi.waitFor(() => expect(rowOf("twitch-3")).not.toBeNull());
    expect(requests(client)).toHaveLength(1);
    // The user was done with it.
    expect(viewed.choose).not.toHaveBeenCalled();
    expect(isOpen("twitch-3")).toBe(false);
    await openRow("twitch-3");
    expect(noteOf("twitch-3")).toBe("accountAdded:owl");
  });

  it.each(["as_owl", "as_fixture_viewer"])(
    "leaves a form alone that was opened since (%s)",
    async (token) => {
      const { release, frame, viewed } = await slowPaste(token);
      await cancel();
      await click(addButton());
      await click(platformOption("kick"));
      await release();
      await vi.waitFor(() => expect(frame.accountsChanged).toHaveBeenCalled());
      expect(step()).toBe("choose");
      expect(platformOption("kick").getAttribute("aria-pressed")).toBe("true");
      expect(alreadyHere()).toBeUndefined();
      expect(viewed.choose).not.toHaveBeenCalled();
    },
  );

  it("changes nothing on screen once the page was left", async () => {
    const { release, viewed, frame } = await slowPaste("as_owl");
    unmountPage();
    await release();
    await vi.waitFor(() => expect(frame.accountsChanged).toHaveBeenCalled());
    expect(viewed.choose).not.toHaveBeenCalled();
  });

  it("does not bring back the code before the one that is shown", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const client = fixtureClient();
    const { request } = client;
    let answerPoll!: () => void;
    client.request = (async (method: "GET", path: string, body?: unknown) => {
      const answer = await request<DeviceLoginAnswer>(method, path, body);
      if (method !== "GET" || !path.endsWith("/device-login")) return answer;
      await new Promise<void>((resolve) => (answerPoll = resolve));
      return { deviceLogin: { ...answer.deviceLogin, userCode: "OLD" } };
    }) as Client["request"];
    const { api } = await mountPage({ client });
    await startCode(await addTo("kick"));
    await act(() => vi.advanceTimersByTimeAsync(DEVICE_LOGIN_POLL_MS));
    // Another window replaces it, as the list says before the poll is answered.
    await fixtureClient().request("POST", "/v1/accounts/sign-in/kick/device-login", {});
    await act(async () => void (await api.accounts()));
    expect(settings()).toBeNull();
    await act(async () => answerPoll());
    expect(code()).toBe("482913");
  });

  it("is not taken for that of a code which could not be started", async () => {
    const elsewhere = fixtureClient();
    await elsewhere.request("POST", "/v1/accounts/sign-in/kick/device-login", {});
    for (let count = 0; count < 15; count += 1)
      await elsewhere.request("GET", "/v1/accounts/sign-in/kick/device-login");
    const client = fixtureClient();
    const { request } = client;
    let refuse!: () => void;
    const refused = new Promise<never>(
      (_resolve, reject) => (refuse = () => reject(new ControlPlaneError(0, "network_error", "x"))),
    );
    client.request = ((method: "POST", path: string, body?: unknown) =>
      method === "POST" ? refused : request(method, path, body)) as Client["request"];
    const { viewed, frame } = await mountPage({ client });
    await startCode(await addTo("kick"));
    await cancel();
    await act(async () => refuse());
    await vi.waitFor(() => expect(addForm()).toBeNull());
    expect(viewed.choose).not.toHaveBeenCalled();
    expect(frame.accountsChanged).not.toHaveBeenCalled();
  });

  describe("to a code that was approved just before", () => {
    const approved = async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const page = await mountPage();
      await startCode(await addTo("kick"));
      const elsewhere = fixtureClient();
      for (let count = 0; count < 15; count += 1)
        await elsewhere.request("GET", "/v1/accounts/sign-in/kick/device-login");
      return page;
    };
    const expectAdded = async ({ viewed, frame }: Awaited<ReturnType<typeof approved>>) => {
      await vi.waitFor(() => expect(isOpen("kick-2")).toBe(true));
      expect(addForm()).toBeNull();
      expect(noteOf("kick-2")).toBe("accountAdded:fixture_viewer_2");
      // Nor does a poll tell of it again.
      await act(() => vi.advanceTimersByTimeAsync(2 * DEVICE_LOGIN_POLL_MS));
      expect(viewed.choose).toHaveBeenCalledOnce();
      expect(frame.accountsChanged).toHaveBeenCalledOnce();
    };

    it.each(["[data-add-cancel]", "[data-device-login-cancel]"])(
      "is the success it is when it is cancelled (%s)",
      async (button) => {
        const page = await approved();
        await click(inForm(button));
        await expectAdded(page);
      },
    );

    it.each([false, true])(
      "is taken from the list, once, when that says so first (then cancelled: %s)",
      async (cancelled) => {
        const page = await approved();
        await act(async () => {
          await page.api.accounts();
          // In the same breath.
          if (cancelled) inForm("[data-add-cancel]")?.click();
        });
        await expectAdded(page);
      },
    );
  });
});

describe("a device login that waits when the page is opened", () => {
  const start = (platform: Platform, body = {}) =>
    fixtureClient().request<DeviceLoginAnswer>(
      "POST",
      `/v1/accounts/sign-in/${platform}/device-login`,
      body,
    );

  it("opens the form with its code alone", async () => {
    await start("kick", { options: { copySettingsFrom: "kick" } });
    await mountPage();
    expect(methodsFor("kick")).not.toBeNull();
    expect(code()).toBe("482913");
    expect(addForm().contains(document.activeElement)).toBe(true);
    // serve does not say what it starts with, and this must not say otherwise.
    expect(settings()).toBeNull();
    expect(inForm("[data-import-open]")).toBeNull();
  });

  it("has the settings chosen again once it is over, and sends them", async () => {
    await start("kick");
    const { client } = await mountPage();
    await click(inForm("[data-device-login-cancel]"));
    await vi.waitFor(() => expect(step()).toBe("choose"));
    expect(inForm("[data-account-notice]")?.textContent).toBe("appDeviceLoginCancelled");
    expect(document.activeElement).toBe(platformOption("kick"));
    await click(platformOption("twitch"));
    expect(inForm("[data-account-notice]")).toBeNull();
    await click(platformOption("kick"));
    await copyFrom("kick");
    await click(inForm("[data-add-sign-in]"));
    expect(inForm("[data-account-notice]")).toBeNull();
    expect(step()).toBe("signIn");
    await pick(addForm(), kickFile("as_owl"));
    await vi.waitFor(() => expect(rowOf("kick-2")).not.toBeNull());
    const sent = client.calls.find(({ path }) => path.endsWith("/import"))?.body;
    expect((sent as { options: unknown }).options).toEqual({ copySettingsFrom: "kick" });
  });

  it.each([
    ["expired", {}, "appDeviceLoginExpired"],
    ["failed", { errorCode: "upstream_unavailable" }, "appDeviceLoginFailed"],
  ])("says in the first step that it %s", async (status, more, said) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await start("kick");
    const client = fixtureClient();
    const { request } = client;
    client.request = (async (method: "GET", path: string, body?: unknown) => {
      const answer = await request<{ deviceLogin?: object }>(method, path, body);
      return method === "GET" && path.endsWith("/device-login")
        ? { deviceLogin: { ...answer.deviceLogin, status, ...more } }
        : answer;
    }) as Client["request"];
    const { api } = await mountPage({ client });
    await act(() => vi.advanceTimersByTimeAsync(DEVICE_LOGIN_POLL_MS));
    expect(step()).toBe("choose");
    expect(inForm("[data-account-notice]")?.textContent).toBe(said);
    // The list may still have it as waiting.
    await act(async () => void (await api.accounts()));
    await click(inForm("[data-add-sign-in]"));
    expect(step()).toBe("signIn");
    expect(code()).toBeUndefined();
    await cancel();
    await click(addButton());
    expect(inForm("[data-account-notice]")).toBeNull();
  });

  it("goes back too when its user was here already", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    setFixtureDeviceToken("as_fixture_viewer");
    await start("kick");
    await mountPage();
    await act(() => vi.advanceTimersByTimeAsync(15 * DEVICE_LOGIN_POLL_MS));
    await vi.waitFor(() => expect(alreadyHere()).toContain("accountAlreadyHere:fixture_viewer"));
    expect(step()).toBe("choose");
    await click(platformOption("twitch"));
    expect(alreadyHere()).toBeUndefined();
  });

  it("takes the place of the other ways when another window started it", async () => {
    const { client, api } = await mountPage();
    await click(addButton());
    await copyFrom("twitch-2");
    await click(inForm("[data-add-sign-in]"));
    await start("twitch");
    await act(async () => void (await api.accounts()));
    expect(code()).toBe("WDJB-MJHT");
    expect(settings()).toBeNull();
    expect(inForm("[data-browser-login-address]")).toBeNull();
    expect(inForm("[data-import-open]")).toBeNull();
    await cancel();
    expect(addForm()).toBeNull();
    expect(requests(client)).toEqual(["DELETE /v1/accounts/sign-in/twitch/device-login"]);
  });

  it("is told from the one started here that it replaced", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    await mountPage();
    await startCode(await addTo("kick"));
    expect(settings()).not.toBeNull();
    vi.setSystemTime(Date.now() + 5000);
    await start("kick");
    await act(() => vi.advanceTimersByTimeAsync(DEVICE_LOGIN_POLL_MS));
    expect(code()).toBe("482913");
    expect(settings()).toBeNull();
  });

  it.each(["twitch", "kick"] as const)("opens on the newest one (%s)", async (platform) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-12-14T10:00:00Z");
    await start(platform === "twitch" ? "kick" : "twitch");
    vi.setSystemTime("2026-12-14T10:00:05Z");
    await start(platform);
    await mountPage();
    expect(methodsFor(platform)).not.toBeNull();
    expect(code()).toBe(platform === "kick" ? "482913" : "WDJB-MJHT");
  });

  it("is not cancelled by a form that never went on to it", async () => {
    const { client, api } = await mountPage();
    await click(addButton());
    await click(platformOption("kick"));
    // From another window.
    await start("kick");
    await act(async () => void (await api.accounts()));
    await cancel();
    expect(requests(client)).toEqual([]);
    await addTo("kick");
    expect(code()).toBe("482913");
    expect(settings()).toBeNull();
  });

  it("adds the account as if it had been started here", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await start("kick");
    const { viewed } = await mountPage();
    await act(() => vi.advanceTimersByTimeAsync(15 * DEVICE_LOGIN_POLL_MS));
    await vi.waitFor(() => expect(isOpen("kick-2")).toBe(true));
    expect(viewed.choose).toHaveBeenCalledWith({ id: "kick-2", platform: "kick" });
    expect(addForm()).toBeNull();
  });
});

describe("a platform without an account", () => {
  it("has no section, and is the one the form opens on", async () => {
    resetFixture("onePerPlatform");
    const { container } = await mountPage();
    expect(container.querySelector('[data-account-platform="kick"]')).toBeNull();
    expect(addForm()).toBeNull();
    await click(addButton());
    expect(platformOption("kick").getAttribute("aria-pressed")).toBe("true");
  });

  it("opens the form at once when it is the platform on screen", async () => {
    resetFixture("onePerPlatform");
    localStorage.setItem("lurkloot.app.popup:selectedAccount", '"kick"');
    await mountPage();
    expect(step()).toBe("choose");
    expect(platformOption("kick").getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(platformOption("kick"));
  });
});

describe("with no account at all", () => {
  beforeEach(() => resetFixture("none"));

  it("shows the form, which cannot be closed", async () => {
    const { container } = await mountPage();
    expect(container.textContent).toContain("appAccountsIntro");
    expect(rows()).toEqual([]);
    expect(step()).toBe("choose");
    expect(platformOption("twitch").getAttribute("aria-pressed")).toBe("true");
    expect(inForm("[data-add-warning]")).toBeNull();
    expect(settings()).toBeNull();
    expect(inForm("[data-add-cancel]")).toBeNull();
    expect(addButton()).toBeNull();
  });

  it("starts on the platform that was on screen", async () => {
    localStorage.setItem("lurkloot.app.popup:selectedAccount", '"kick"');
    await mountPage();
    expect(platformOption("kick").getAttribute("aria-pressed")).toBe("true");
  });

  it("goes back to the first step on Cancel", async () => {
    await mountPage();
    await startCode(await addTo("kick"));
    await vi.waitFor(() => expect(code()).toBe("482913"));
    await cancel();
    expect(step()).toBe("choose");
    expect(addForm().contains(document.activeElement)).toBe(true);
    const { deviceLogins } = await fixtureClient().request<AccountsAnswer>("GET", "/v1/accounts");
    expect(deviceLogins.kick?.status).toBe("cancelled");
  });

  it("has the focus ready for the arrow keys when it is asked for", async () => {
    await mountPage({ asked: "add" });
    expect(document.activeElement).toBe(platformOption("twitch"));
    expect(platformOption("twitch").tabIndex).toBe(0);
  });

  it("is gone once there is one", async () => {
    await mountPage();
    await paste(await addTo("twitch"), "as_nightowl");
    await vi.waitFor(() => expect(isOpen("twitch")).toBe(true));
    expect(addForm()).toBeNull();
    expect(addButton()).not.toBeNull();
  });
});

describe("in the app", () => {
  const switcher = () => document.querySelector<HTMLElement>("[data-account-switcher]")!;

  it("is opened by the switcher, and its account is then the one on screen", async () => {
    const { container } = await mountApp();
    await click(switcher());
    await click(document.querySelector("[data-account-add]"));
    expect(step()).toBe("choose");
    await vi.waitFor(() => expect(document.activeElement).toBe(platformOption("twitch")));
    expect(addForm().textContent).toContain(text("accountAddWarning").slice(-30));
    await paste(await addTo("twitch"), "as_owl");
    await vi.waitFor(() =>
      expect(switcher().getAttribute("data-account-switcher")).toBe("twitch-3"),
    );
    expect(isOpen("twitch-3")).toBe(true);
    expect(localStorage.getItem("lurkloot.app.popup:selectedAccount")).toBe('"twitch-3"');
    expect(container.querySelector("[data-app-notice]")).toBeNull();
    // The button is in the header here, outside the page.
    expect(container.querySelector("[data-accounts]")!.contains(addButton())).toBe(false);
    expect(document.activeElement).toBe(addButton());
  });

  it("leaves the account on screen that was picked while the sign-in waited", async () => {
    const { client, release } = holding((_method, path) => path.endsWith("/browser-login"));
    await mountApp(client);
    const pickAccount = async (id: string) => {
      await click(switcher());
      await click(document.querySelector(`[data-account-option="${id}"]`));
    };
    const add = async (token: string) => {
      await click(switcher());
      await click(document.querySelector("[data-account-add]"));
      await paste(await addTo("twitch"), token);
    };
    const shown = () => switcher().getAttribute("data-account-switcher");
    await add("as_owl");
    await pickAccount("kick");
    await release();
    await vi.waitFor(() => expect(rowOf("twitch-3")).not.toBeNull());
    expect(addForm()).toBeNull();
    expect(shown()).toBe("kick");
    expect(isOpen("twitch-3")).toBe(false);
    await openRow("twitch-3");
    expect(noteOf("twitch-3")).toBe(text("accountAdded").replace("$1", "owl"));
    await openRow("twitch-3");
    // Back to what it was is no change.
    await add("as_wren");
    await pickAccount("twitch");
    await pickAccount("kick");
    await release();
    await vi.waitFor(() => expect(shown()).toBe("twitch-4"));
    expect(isOpen("twitch-4")).toBe(true);
  });

  it("does not open again by itself with the page", async () => {
    const { container } = await mountApp();
    await click(switcher());
    await click(document.querySelector("[data-account-add]"));
    await click(container.querySelector('button[data-view="queue"]'));
    await click(switcher());
    await click(document.querySelector("[data-account-manage]"));
    expect(addForm()).toBeNull();
  });

  it("leaves a row's own sign-in alone", async () => {
    await mountPage();
    await signInTo("twitch-2");
    await click(addButton());
    expect(isOpen("twitch-2")).toBe(true);
    expect(within("twitch-2", "[data-browser-login-address]")).not.toBeNull();
  });
});
