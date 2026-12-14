import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebLoginStatus } from "@lurkloot/shared/controlPlane";
import { createDemoPopupAdapter } from "@lurkloot/ui";
// Not exported from the package root: the frame provides it to host views.
import { I18nContext, PopupRuntimeContext } from "../../ui/src/context";
import { ControlPlaneError, type ControlPlaneClient } from "../src/api";
import { SignInDialog, signInSettingsGroup } from "../src/signIn";
import type { TokenRequest } from "../src/tokenPrompt";
import { createWebLoginApi, type WebLoginApi } from "../src/webLogin";

// Keys, with their substitutions, so the assertions do not depend on the copy.
const t = (key: string, substitutions?: string | string[]) =>
  substitutions === undefined ? key : `${key}:${[substitutions].flat().join("|")}`;

let root: Root | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = '<div id="root"></div>';
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function fakeApi(status: Partial<WebLoginStatus>, answers: Partial<WebLoginApi> = {}): WebLoginApi {
  return {
    status: vi.fn(async () => ({
      available: true,
      method: "password" as const,
      signedIn: false,
      ...status,
    })),
    signIn: vi.fn(async () => ({ ok: true as const })),
    setUp: vi.fn(async () => ({ ok: true as const })),
    chooseToken: vi.fn(async () => ({ ok: true as const })),
    signOut: vi.fn(async () => ({ ok: true as const })),
    ...answers,
  };
}

async function render(node: React.ReactNode) {
  const container = document.getElementById("root")!;
  await act(async () => {
    root = createRoot(container);
    root.render(node);
  });
  return container;
}

async function mountDialog(api: WebLoginApi, reason: TokenRequest["reason"] = "required") {
  const submit = vi.fn();
  const container = await render(<SignInDialog request={{ reason, submit }} api={api} t={t} />);
  await vi.waitFor(() =>
    expect(container.querySelector("dialog")?.getAttribute("data-sign-in")).not.toBe("loading"),
  );
  return { container, submit };
}

function fill(container: Element, selector: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(selector)!;
  input.value = value;
}

async function click(element: Element | null) {
  if (!element) throw new Error("element missing");
  await act(async () => {
    (element as HTMLElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function submitForm(container: Element, selector = "form") {
  await act(async () => {
    container
      .querySelector(selector)!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

const mode = (container: Element) =>
  container.querySelector("dialog")?.getAttribute("data-sign-in");
const error = (container: Element) => container.querySelector("[data-sign-in-error]")?.textContent;

describe("the sign-in page", () => {
  it("asks how to sign in on the first visit, before any token or password", async () => {
    const { container } = await mountDialog(fakeApi({ method: null }));
    expect(mode(container)).toBe("choose");
    expect(container.querySelector("[data-token-input]")).toBeNull();
    expect(container.querySelector("[data-password-input]")).toBeNull();
    const choices = [...container.querySelectorAll("[data-choose]")].map((button) =>
      button.getAttribute("data-choose"),
    );
    expect(choices).toEqual(["password", "token"]);

    // Each choice can go back to the two buttons.
    await click(container.querySelector('[data-choose="password"]'));
    expect(mode(container)).toBe("setup");
    await click(container.querySelector("[data-sign-in-back]"));
    expect(mode(container)).toBe("choose");
    await click(container.querySelector('[data-choose="token"]'));
    expect(mode(container)).toBe("tokenChoice");
    await click(container.querySelector("[data-sign-in-back]"));
    expect(mode(container)).toBe("choose");
  });

  it("records the access token as the choice for every browser, and keeps it in this tab", async () => {
    const api = fakeApi({ method: null });
    const { container, submit } = await mountDialog(api);
    await click(container.querySelector('[data-choose="token"]'));
    expect(container.querySelector("[data-password-input]")).toBeNull();
    fill(container, "[data-token-input]", " serve-token-0123456789 ");
    await submitForm(container);
    expect(api.chooseToken).toHaveBeenCalledWith("serve-token-0123456789");
    expect(submit).toHaveBeenCalledWith({ token: "serve-token-0123456789" });
  });

  it("says when the token chosen is refused, and keeps the choice open", async () => {
    const chooseToken = vi.fn(async () => ({ ok: false as const, code: "unauthorized" }));
    const { container, submit } = await mountDialog(fakeApi({ method: null }, { chooseToken }));
    await click(container.querySelector('[data-choose="token"]'));
    fill(container, "[data-token-input]", "wrong-token-0123456789");
    await submitForm(container);
    expect(error(container)).toBe("appTokenRejected");
    expect(mode(container)).toBe("tokenChoice");
    expect(submit).not.toHaveBeenCalled();
  });

  it("sets the first password with the token, checking it before asking serve", async () => {
    const api = fakeApi({ method: null });
    const { container, submit } = await mountDialog(api);
    await click(container.querySelector('[data-choose="password"]'));

    fill(container, "[data-token-input]", "serve-token-0123456789");
    fill(container, "[data-password-input]", "short");
    fill(container, "[data-confirm-input]", "short");
    await submitForm(container);
    expect(error(container)).toBe("appPasswordLength:8|256");

    fill(container, "[data-password-input]", "long enough");
    fill(container, "[data-confirm-input]", "long enougg");
    await submitForm(container);
    expect(error(container)).toBe("appPasswordMismatch");
    expect(api.setUp).not.toHaveBeenCalled();

    fill(container, "[data-confirm-input]", "long enough");
    await submitForm(container);
    expect(api.setUp).toHaveBeenCalledWith("serve-token-0123456789", "long enough");
    expect(submit).toHaveBeenCalledWith({});
  });

  it("signs in with the password when another browser chose one first", async () => {
    for (const choice of ["password", "token"] as const) {
      const refused = vi.fn(async () => ({ ok: false as const, code: "password_already_set" }));
      const { container } = await mountDialog(
        fakeApi({ method: null }, { setUp: refused, chooseToken: refused }),
      );
      await click(container.querySelector(`[data-choose="${choice}"]`));
      fill(container, "[data-token-input]", "serve-token-0123456789");
      if (choice === "password") {
        fill(container, "[data-password-input]", "long enough");
        fill(container, "[data-confirm-input]", "long enough");
      }
      await submitForm(container);
      expect(mode(container)).toBe("password");
      act(() => root?.unmount());
      root = undefined;
    }
  });

  it("asks for the password once one is set, and lets the browser in with it", async () => {
    const api = fakeApi({ method: "password" });
    const { container, submit } = await mountDialog(api);
    expect(mode(container)).toBe("password");
    expect(container.querySelector("[data-token-input]")).toBeNull();
    expect(container.querySelector("[data-password-input]")?.getAttribute("autocomplete")).toBe(
      "current-password",
    );
    fill(container, "[data-password-input]", "correct horse");
    await submitForm(container);
    expect(api.signIn).toHaveBeenCalledWith("correct horse");
    // The cookie lets it in: no token to keep.
    expect(submit).toHaveBeenCalledWith({});
  });

  it("says when the password is wrong, and when to try again after too many", async () => {
    const signIn = vi
      .fn<WebLoginApi["signIn"]>()
      .mockResolvedValueOnce({ ok: false, code: "wrong_password" })
      .mockResolvedValueOnce({ ok: false, code: "too_many_attempts", retryAfterSeconds: 60 });
    const { container, submit } = await mountDialog(fakeApi({}, { signIn }));
    fill(container, "[data-password-input]", "nope nope");
    await submitForm(container);
    expect(error(container)).toBe("appSignInWrongPassword");
    await submitForm(container);
    expect(error(container)).toBe("appSignInTooManyAttempts:60");
    expect(submit).not.toHaveBeenCalled();
  });

  it("still takes the access token instead of the password", async () => {
    const { container, submit } = await mountDialog(fakeApi({ method: "password" }));
    await click(container.querySelector("[data-use-token]"));
    expect(mode(container)).toBe("token");
    fill(container, "[data-token-input]", "  serve-token-0123456789 ");
    await submitForm(container);
    expect(submit).toHaveBeenCalledWith({ token: "serve-token-0123456789" });

    await click(container.querySelector("[data-use-password]"));
    expect(mode(container)).toBe("password");
  });

  it("asks for the token alone, as before, once the token was chosen", async () => {
    const api = fakeApi({ method: "token" });
    const { container, submit } = await mountDialog(api, "rejected");
    expect(mode(container)).toBe("token");
    expect(error(container)).toBe("appTokenRejected");
    expect(container.querySelector("[data-use-password], [data-choose]")).toBeNull();
    fill(container, "[data-token-input]", "serve-token-0123456789");
    await submitForm(container);
    // Nothing to record: the choice was made.
    expect(api.chooseToken).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledWith({ token: "serve-token-0123456789" });
  });

  it("asks for the token alone where serve has no sign-in", async () => {
    const { container, submit } = await mountDialog(fakeApi({ available: false, method: null }));
    expect(mode(container)).toBe("token");
    expect(container.querySelector("[data-use-password], [data-choose]")).toBeNull();
    fill(container, "[data-token-input]", "serve-token-0123456789");
    await submitForm(container);
    expect(submit).toHaveBeenCalledWith({ token: "serve-token-0123456789" });
  });

  it("asks for the token alone, without asking serve, when told to", async () => {
    const api = fakeApi({ method: null });
    const submit = vi.fn();
    const container = await render(
      <SignInDialog request={{ reason: "required", submit }} api={api} t={t} tokenOnly />,
    );
    expect(mode(container)).toBe("token");
    expect(container.querySelector("[data-use-password], [data-choose]")).toBeNull();
    expect(api.status).not.toHaveBeenCalled();
    fill(container, "[data-token-input]", "serve-token-0123456789");
    await submitForm(container);
    expect(submit).toHaveBeenCalledWith({ token: "serve-token-0123456789" });
  });
});

describe("Settings: sign-in for this page", () => {
  async function mountGroup(status: WebLoginStatus, request = vi.fn(async () => ({}))) {
    const client: ControlPlaneClient = { request: request as ControlPlaneClient["request"] };
    const onStatusChange = vi.fn();
    const onSignOut = vi.fn();
    const onReload = vi.fn();
    const webLogin = fakeApi(status);
    const group = signInSettingsGroup({
      status,
      client,
      webLogin,
      onStatusChange,
      onSignOut,
      onReload,
    });
    const adapter = createDemoPopupAdapter();
    const container = await render(
      <PopupRuntimeContext.Provider value={{ adapter, preview: false }}>
        <I18nContext.Provider value={{ t, dir: "ltr", locale: "en" }}>
          {group.entries.map((entry) => (
            <div key={entry.id} data-entry={entry.id}>
              {entry.render()}
            </div>
          ))}
        </I18nContext.Provider>
      </PopupRuntimeContext.Provider>,
    );
    return { container, group, request, onStatusChange, onSignOut, onReload, webLogin };
  }
  const notice = (container: Element) =>
    container.querySelector("[data-sign-in-notice]")?.textContent;
  const methodTrigger = (container: Element) =>
    container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"][aria-label="appSignInMethodTitle"]',
    );
  async function pick(container: Element, value: string) {
    await click(methodTrigger(container));
    await click(
      [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (option) => option.dataset.value === value,
      ) ?? null,
    );
  }
  const signedIn = (method: WebLoginStatus["method"]): WebLoginStatus => ({
    available: true,
    method,
    signedIn: true,
  });

  it("is one group with the method, with a password changing it, and signing out", async () => {
    const withPassword = (await mountGroup(signedIn("password"))).group;
    expect(withPassword.id).toBe("general.signIn");
    expect(withPassword.entries.map((entry) => entry.id)).toEqual([
      "general.signIn.method",
      "general.signIn.changePassword",
      "general.signIn.signOut",
    ]);
    act(() => root?.unmount());
    root = undefined;
    for (const method of ["token", null] as const) {
      const { group, container } = await mountGroup(signedIn(method));
      expect(group.entries.map((entry) => entry.id)).toEqual([
        "general.signIn.method",
        "general.signIn.signOut",
      ]);
      // Nothing chosen yet works as the token does, so it reads as the token.
      expect(methodTrigger(container)?.dataset.value).toBe("token");
      act(() => root?.unmount());
      root = undefined;
    }
  });

  it("switches to a password: asks for one, sets it, and leaves this browser signed in", async () => {
    const { container, request, onStatusChange } = await mountGroup(signedIn("token"));
    await pick(container, "password");
    expect(container.querySelector("[data-sign-in-create]")).not.toBeNull();
    fill(container, "[data-new-password]", "new password");
    fill(container, "[data-confirm-password]", "other password");
    await submitForm(container, "[data-sign-in-create]");
    expect(notice(container)).toBe("appPasswordMismatch");
    expect(request).not.toHaveBeenCalled();

    fill(container, "[data-confirm-password]", "new password");
    await submitForm(container, "[data-sign-in-create]");
    expect(request).toHaveBeenCalledWith("POST", "/v1/login/setup", { password: "new password" });
    expect(onStatusChange).toHaveBeenCalledWith(signedIn("password"));
    expect(notice(container)).toBe("appPasswordCreated");
  });

  it("asks before switching to the token, which removes the password, then starts the page over", async () => {
    const { container, request, onReload } = await mountGroup(signedIn("password"));
    await pick(container, "token");
    expect(container.querySelector("[data-sign-in-switch-token]")?.textContent).toContain(
      "appSwitchToTokenBody",
    );
    expect(request).not.toHaveBeenCalled();
    await click(container.querySelector("[data-sign-in-method-save]"));
    expect(request).toHaveBeenCalledWith("POST", "/v1/login/method", { method: "token" });
    expect(onReload).toHaveBeenCalled();
  });

  it("cancels a switch and keeps the method", async () => {
    const { container, request } = await mountGroup(signedIn("password"));
    await pick(container, "token");
    await click(
      [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "appSignInCancel",
      ) ?? null,
    );
    expect(container.querySelector("[data-sign-in-switch-token]")).toBeNull();
    expect(methodTrigger(container)?.dataset.value).toBe("password");
    expect(request).not.toHaveBeenCalled();
  });

  it("says why a switch was refused", async () => {
    const request = vi.fn(async () => {
      throw new ControlPlaneError(401, "unauthorized", "A valid bearer token is required");
    });
    const { container, onReload } = await mountGroup(signedIn("password"), request);
    await pick(container, "token");
    await click(container.querySelector("[data-sign-in-method-save]"));
    expect(notice(container)).toBe("appTokenRejected");
    expect(onReload).not.toHaveBeenCalled();
  });

  it("changes the password with the current one, or with none for the token holder", async () => {
    const { container, request } = await mountGroup(signedIn("password"));
    fill(container, "[data-current-password]", "old password");
    fill(container, "[data-new-password]", "new password");
    fill(container, "[data-confirm-password]", "new password");
    await submitForm(container, "[data-change-password]");
    expect(request).toHaveBeenLastCalledWith("POST", "/v1/login/password", {
      current: "old password",
      password: "new password",
    });
    expect(notice(container)).toBe("appPasswordChanged");

    fill(container, "[data-new-password]", "newer password");
    fill(container, "[data-confirm-password]", "newer password");
    await submitForm(container, "[data-change-password]");
    expect(request).toHaveBeenLastCalledWith("POST", "/v1/login/password", {
      password: "newer password",
    });
  });

  it("says when the current password is wrong", async () => {
    const request = vi.fn(async () => {
      throw new ControlPlaneError(401, "wrong_password", "That password is not right");
    });
    const { container } = await mountGroup(signedIn("password"), request);
    fill(container, "[data-current-password]", "not it at all");
    fill(container, "[data-new-password]", "new password");
    fill(container, "[data-confirm-password]", "new password");
    await submitForm(container, "[data-change-password]");
    expect(notice(container)).toBe("appSignInWrongPassword");
  });

  it("shows a failed sign-out and lets the user retry before reloading", async () => {
    const { container, webLogin, onSignOut } = await mountGroup(signedIn("password"));
    vi.mocked(webLogin.signOut).mockResolvedValueOnce({ ok: false, code: "network_error" });
    await click(container.querySelector("[data-sign-out]"));
    expect(onSignOut).not.toHaveBeenCalled();
    expect(notice(container)).toBe("appErrorNetwork");
    await click(container.querySelector("[data-sign-out]"));
    expect(onSignOut).toHaveBeenCalledTimes(1);
  });

  it("signs this browser out", async () => {
    const { container, onSignOut } = await mountGroup(signedIn("password"));
    await click(container.querySelector("[data-sign-out]"));
    expect(onSignOut).toHaveBeenCalled();
  });
});

describe("createWebLoginApi", () => {
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });

  it("reads no sign-in from a serve that has no such route", async () => {
    const api = createWebLoginApi(async () => json(404, { error: { code: "not_found" } }));
    await expect(api.status()).resolves.toEqual({
      available: false,
      method: null,
      signedIn: false,
    });
  });

  it("reads the method, and nothing it does not know", async () => {
    for (const [method, read] of [
      ["password", "password"],
      ["token", "token"],
      [null, null],
      ["sso", null],
    ] as const) {
      const api = createWebLoginApi(async () => json(200, { available: true, method }));
      await expect(api.status()).resolves.toMatchObject({ method: read });
    }
  });

  it("sends the cookie same-origin and reads when to try again", async () => {
    const fetchImpl = vi.fn(async () =>
      json(
        429,
        { error: { code: "too_many_attempts", message: "wait" } },
        { "retry-after": "120" },
      ),
    );
    const api = createWebLoginApi(fetchImpl);
    await expect(api.signIn("guess guess")).resolves.toEqual({
      ok: false,
      code: "too_many_attempts",
      retryAfterSeconds: 120,
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/v1/login");
    expect(init.credentials).toBe("same-origin");
    expect(init.body).toBe('{"password":"guess guess"}');
  });

  it("sends the token only to set the first password or choose the token", async () => {
    const fetchImpl = vi.fn(async () => json(200, { signedIn: true }));
    const api = createWebLoginApi(fetchImpl);
    await api.setUp("serve-token-0123456789", "long enough");
    await api.chooseToken("serve-token-0123456789");
    await api.signIn("long enough");
    const calls = fetchImpl.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([url]) => url)).toEqual(["/v1/login/setup", "/v1/login/method", "/v1/login"]);
    expect(calls[1]![1].body).toBe('{"method":"token","firstChoice":true}');
    const headers = calls.map(([, init]) => (init.headers as Record<string, string>).authorization);
    expect(headers).toEqual([
      "Bearer serve-token-0123456789",
      "Bearer serve-token-0123456789",
      undefined,
    ]);
  });

  it("reports a request that got no answer", async () => {
    const api = createWebLoginApi(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(api.signIn("long enough")).resolves.toEqual({ ok: false, code: "network_error" });
  });
});
