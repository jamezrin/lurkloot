// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NotificationTestResult, RuntimeMessage } from "@lurkloot/shared/messages";
import { I18nContext, PopupRuntimeContext } from "../../popup-ui/src/context";
import type { PopupAdapter } from "../../popup-ui/src/types";
import { DiscordWebhookSettings } from "../../popup-ui/src/discordWebhookSettings";
import en from "../../locales/messages/en.json";

const messages = en as Record<string, { message: string }>;
const t = (key: string) => messages[key]?.message ?? key;
const WEBHOOK = "https://discord.com/api/webhooks/123456789012345678/AbC_def-1234567890123456";

let root: Root | undefined;
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function mount(
  props: { url: string; managedByHost?: boolean },
  answer: () => Promise<NotificationTestResult> = async () => ({ ok: true }),
) {
  document.body.innerHTML = "<div id=app></div>";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onChange = vi.fn(async (_url: string) => undefined);
  const send = vi.fn(async (_message: RuntimeMessage) => answer());
  const adapter = { send } as unknown as PopupAdapter;
  const container = document.getElementById("app")!;
  const render = (url: string) =>
    root!.render(
      <PopupRuntimeContext.Provider value={{ adapter, preview: false }}>
        <I18nContext.Provider value={{ t, dir: "ltr", locale: "en" }}>
          <DiscordWebhookSettings
            url={url}
            managedByHost={props.managedByHost ?? false}
            onChange={onChange}
          />
        </I18nContext.Provider>
      </PopupRuntimeContext.Provider>,
    );
  act(() => {
    root = createRoot(container);
    render(props.url);
  });
  const input = container.querySelector("[data-discord-webhook-url]") as HTMLInputElement;
  const button = container.querySelector("[data-discord-webhook-test]") as HTMLButtonElement;
  const status = () => container.querySelector("[data-discord-webhook-status]")!.textContent;
  return {
    input,
    button,
    status,
    onChange,
    send,
    rerender: (url: string) => act(() => render(url)),
  };
}

function type(input: HTMLInputElement, value: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
}

async function click(button: HTMLButtonElement): Promise<void> {
  await act(async () => {
    button.click();
  });
}

describe("Discord webhook setting", () => {
  it("masks the URL and saves a valid one in canonical form", () => {
    const { input, onChange } = mount({ url: "" });
    expect(input.type).toBe("password");
    type(
      input,
      ` https://discordapp.com/api/v10/webhooks/123456789012345678/AbC_def-1234567890123456 `,
    );
    expect(onChange).toHaveBeenCalledWith(WEBHOOK);
  });

  it("shows an invalid URL and never saves it", () => {
    const { input, onChange, status, button } = mount({ url: "" });
    type(input, "https://example.com/api/webhooks/123456789012345678/AbC_def-1234567890123456");
    expect(onChange).not.toHaveBeenCalled();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(status()).toBe(t("discordWebhookInvalid"));
    expect(button.disabled).toBe(true);
  });

  it("clears the webhook when emptied", () => {
    const { input, onChange } = mount({ url: WEBHOOK });
    type(input, "");
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("tests only a saved webhook", () => {
    expect(mount({ url: "" }).button.disabled).toBe(true);
    expect(mount({ url: WEBHOOK }).button.disabled).toBe(false);
  });

  it.each([
    [{ ok: true } as const, "discordWebhookTestSent"],
    [{ ok: false, reason: "unauthorized", status: 404 } as const, "discordWebhookTestGone"],
    [
      { ok: false, reason: "rate_limited", retryAfterSeconds: 30 } as const,
      "discordWebhookTestRateLimited",
    ],
    [{ ok: false, reason: "timeout" } as const, "discordWebhookTestUnreachable"],
    [{ ok: false, reason: "rejected", status: 400 } as const, "discordWebhookTestFailed"],
  ])("reports %j inline", async (result, key) => {
    const { button, send, status } = mount({ url: WEBHOOK }, async () => result);
    await click(button);
    expect(send).toHaveBeenCalledWith({ type: "testNotificationChannel", channel: "discord" });
    expect(status()).toBe(t(key));
  });

  it("reports a failed request inline", async () => {
    const { button, status } = mount({ url: WEBHOOK }, async () => {
      throw new Error("offline");
    });
    await click(button);
    expect(status()).toBe(t("discordWebhookTestFailed"));
  });

  it("is read-only when the host sets it, and can still be tested", async () => {
    const { input, button, status, send } = mount({ url: "", managedByHost: true });
    expect(input.disabled).toBe(true);
    expect(input.value).toBe("");
    expect(status()).toBe(t("discordWebhookEnvironmentNote"));
    await click(button);
    expect(send).toHaveBeenCalledWith({ type: "testNotificationChannel", channel: "discord" });
  });
});
