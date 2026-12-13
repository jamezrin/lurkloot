import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebLoginStatus } from "@lurkloot/shared/controlPlane";
import { createDemoPopupAdapter } from "@lurkloot/ui";
// Not exported from the package root: the frame provides it to host views.
import { I18nContext, PopupRuntimeContext } from "../../ui/src/context";
import { ControlPlaneError, type ControlPlaneClient } from "../src/api";
import { SignInDialog, WebSignInCard } from "../src/signIn";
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
    status: vi.fn(async () => ({ available: true, passwordSet: true, signedIn: false, ...status })),
    signIn: vi.fn(async () => ({ ok: true as const })),
    setUp: vi.fn(async () => ({ ok: true as const })),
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

async function submitForm(container: Element) {
  await act(async () => {
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

const mode = (container: Element) =>
  container.querySelector("dialog")?.getAttribute("data-sign-in");
const error = (container: Element) => container.querySelector("[data-sign-in-error]")?.textContent;

describe("the sign-in page", () => {
  it("asks for the password once one is set, and lets the browser in with it", async () => {
    const api = fakeApi({ passwordSet: true });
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

  it("sets the first password with the token, checking it before asking serve", async () => {
    const api = fakeApi({ passwordSet: false });
    const { container, submit } = await mountDialog(api);
    expect(mode(container)).toBe("setup");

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

  it("says when the token that sets the first password is refused", async () => {
    const setUp = vi.fn(async () => ({ ok: false as const, code: "unauthorized" }));
    const { container, submit } = await mountDialog(fakeApi({ passwordSet: false }, { setUp }));
    fill(container, "[data-token-input]", "wrong-token-0123456789");
    fill(container, "[data-password-input]", "long enough");
    fill(container, "[data-confirm-input]", "long enough");
    await submitForm(container);
    expect(error(container)).toBe("appTokenRejected");
    expect(submit).not.toHaveBeenCalled();
  });

  it("signs in with the password when another browser set it first", async () => {
    const setUp = vi.fn(async () => ({ ok: false as const, code: "password_already_set" }));
    const { container } = await mountDialog(fakeApi({ passwordSet: false }, { setUp }));
    fill(container, "[data-token-input]", "serve-token-0123456789");
    fill(container, "[data-password-input]", "long enough");
    fill(container, "[data-confirm-input]", "long enough");
    await submitForm(container);
    expect(mode(container)).toBe("password");
  });

  it("still takes the access token instead of the password", async () => {
    const { container, submit } = await mountDialog(fakeApi({ passwordSet: true }));
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-use-token]")!.click();
    });
    expect(mode(container)).toBe("token");
    fill(container, "[data-token-input]", "  serve-token-0123456789 ");
    await submitForm(container);
    expect(submit).toHaveBeenCalledWith({ token: "serve-token-0123456789" });

    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-use-password]")!.click();
    });
    expect(mode(container)).toBe("password");
  });

  it("asks for the token alone where serve has no sign-in", async () => {
    const { container, submit } = await mountDialog(fakeApi({ available: false }), "rejected");
    expect(mode(container)).toBe("token");
    expect(error(container)).toBe("appTokenRejected");
    expect(container.querySelector("[data-use-password]")).toBeNull();
    fill(container, "[data-token-input]", "serve-token-0123456789");
    await submitForm(container);
    expect(submit).toHaveBeenCalledWith({ token: "serve-token-0123456789" });
  });
});

describe("the Accounts page's sign-in card", () => {
  async function mountCard(api: WebLoginApi, request = vi.fn(async () => ({}))) {
    const client: ControlPlaneClient = { request: request as ControlPlaneClient["request"] };
    const onSignOut = vi.fn();
    const adapter = createDemoPopupAdapter();
    const container = await render(
      <PopupRuntimeContext.Provider value={{ adapter, preview: false }}>
        <I18nContext.Provider value={{ t, dir: "ltr", locale: "en" }}>
          <WebSignInCard api={api} client={client} onSignOut={onSignOut} />
        </I18nContext.Provider>
      </PopupRuntimeContext.Provider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    return { container, request, onSignOut };
  }
  const notice = (container: Element) =>
    container.querySelector("[data-web-sign-in-notice]")?.textContent;

  it("is not there when serve has no sign-in", async () => {
    const { container } = await mountCard(fakeApi({ available: false }));
    expect(container.querySelector("[data-web-sign-in]")).toBeNull();
  });

  it("changes the password with the current one", async () => {
    const { container, request } = await mountCard(fakeApi({ passwordSet: true, signedIn: true }));
    fill(container, "[data-current-password]", "old password");
    fill(container, "[data-new-password]", "new password");
    fill(container, "[data-confirm-password]", "new password");
    await submitForm(container);
    expect(request).toHaveBeenCalledWith("POST", "/v1/login/password", {
      current: "old password",
      password: "new password",
    });
    expect(notice(container)).toBe("appPasswordChanged");
  });

  it("says when the current password is wrong", async () => {
    const request = vi.fn(async () => {
      throw new ControlPlaneError(401, "wrong_password", "That password is not right");
    });
    const { container } = await mountCard(fakeApi({ passwordSet: true }), request);
    fill(container, "[data-current-password]", "not it at all");
    fill(container, "[data-new-password]", "new password");
    fill(container, "[data-confirm-password]", "new password");
    await submitForm(container);
    expect(notice(container)).toBe("appSignInWrongPassword");
  });

  it("creates the first password for a browser the token let in", async () => {
    const { container, request } = await mountCard(fakeApi({ passwordSet: false, signedIn: true }));
    expect(container.querySelector("[data-current-password]")).toBeNull();
    fill(container, "[data-new-password]", "new password");
    fill(container, "[data-confirm-password]", "new password");
    await submitForm(container);
    expect(request).toHaveBeenCalledWith("POST", "/v1/login/setup", { password: "new password" });
    expect(notice(container)).toBe("appPasswordCreated");
    // Now there is one, the next change needs it.
    expect(container.querySelector("[data-current-password]")).not.toBeNull();
  });

  it("signs this browser out", async () => {
    const { container, onSignOut } = await mountCard(fakeApi({ passwordSet: true }));
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-web-sign-out]")!.click();
    });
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
      passwordSet: false,
      signedIn: false,
    });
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

  it("sends the token only to set the first password", async () => {
    const fetchImpl = vi.fn(async () => json(200, { signedIn: true }));
    const api = createWebLoginApi(fetchImpl);
    await api.setUp("serve-token-0123456789", "long enough");
    await api.signIn("long enough");
    const calls = fetchImpl.mock.calls as unknown as [string, RequestInit][];
    const headers = calls.map(([, init]) => (init.headers as Record<string, string>).authorization);
    expect(headers).toEqual(["Bearer serve-token-0123456789", undefined]);
  });

  it("reports a request that got no answer", async () => {
    const api = createWebLoginApi(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(api.signIn("long enough")).resolves.toEqual({ ok: false, code: "network_error" });
  });
});
