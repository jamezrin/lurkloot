// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NotificationTestResult, RuntimeMessage } from "@lurkloot/shared/messages";
import {
  NOTIFICATION_CHANNELS,
  type NotificationChannelSpec,
} from "@lurkloot/shared/notificationChannels";
import { I18nContext, PopupRuntimeContext } from "../../ui/src/context";
import type { PopupAdapter } from "../../ui/src/types";
import {
  NotificationChannelSettings,
  STORED_SECRET_MASK,
} from "../../ui/src/notificationChannelSettings";
import en from "../../locales/messages/en.json";

const messages = en as Record<string, { message: string }>;
const t = (key: string, substitutions?: string | string[]) => {
  const values = substitutions === undefined ? [] : [substitutions].flat();
  return (messages[key]?.message ?? key).replace(/\$(\d)/g, (_, n) => values[Number(n) - 1] ?? "");
};
const WEBHOOK = "https://discord.com/api/webhooks/123456789012345678/AbC_def-1234567890123456";
const OTHER_WEBHOOK =
  "https://discord.com/api/webhooks/876543210987654321/XyZ_ghi-6543210987654321";
const discord = NOTIFICATION_CHANNELS.discord;

let root: Root | undefined;
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

function mount<C>(
  spec: NotificationChannelSpec<C>,
  props: { config: C; managedFields?: readonly string[]; storedFields?: readonly string[] },
  answer: () => Promise<NotificationTestResult> = async () => ({ ok: true }),
) {
  document.body.innerHTML = "<div id=app></div>";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onChange = vi.fn(async (_patch: Partial<C>) => undefined);
  const send = vi.fn(async (_message: RuntimeMessage) => answer());
  const adapter = { send } as unknown as PopupAdapter;
  const container = document.getElementById("app")!;
  const render = (config: C, storedFields = props.storedFields ?? []) =>
    root!.render(
      <PopupRuntimeContext.Provider value={{ adapter, preview: false }}>
        <I18nContext.Provider value={{ t, dir: "ltr", locale: "en" }}>
          <NotificationChannelSettings
            spec={spec}
            config={config}
            managedFields={props.managedFields ?? []}
            storedFields={storedFields}
            onChange={onChange}
          />
        </I18nContext.Provider>
      </PopupRuntimeContext.Provider>,
    );
  act(() => {
    root = createRoot(container);
    render(props.config);
  });
  const field = (key: string) =>
    container.querySelector(`[data-notification-field="${key}"]`) as HTMLInputElement;
  const button = container.querySelector("[data-notification-test]") as HTMLButtonElement;
  const status = () => container.querySelector("[data-notification-status]")!.textContent;
  return {
    container,
    field,
    button,
    status,
    onChange,
    send,
    rerender: (config: C, storedFields?: readonly string[]) =>
      act(() => render(config, storedFields)),
  };
}

const mountDiscord = (
  url: string,
  managedFields?: readonly string[],
  answer?: () => Promise<NotificationTestResult>,
) => {
  const mounted = mount(
    discord,
    { config: { webhookUrl: url }, ...(managedFields ? { managedFields } : {}) },
    answer,
  );
  return { ...mounted, input: mounted.field("webhookUrl") };
};

function type(input: HTMLInputElement, value: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
}

function pressEnter(input: HTMLInputElement, value: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

function blur(input: HTMLInputElement): void {
  act(() => {
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
}

async function click(button: HTMLButtonElement): Promise<void> {
  await act(async () => {
    button.click();
  });
}

describe("Discord channel settings", () => {
  it("shows the channel's title and description", () => {
    const { container, input } = mountDiscord("");
    expect(container.textContent).toContain(t("notificationChannelDiscordTitle"));
    expect(container.textContent).toContain(t("notificationChannelDiscordDescription"));
    expect(input.getAttribute("aria-label")).toBe(t("notificationChannelDiscordTitle"));
  });

  it("masks the URL and saves a valid one in canonical form", () => {
    const { input, onChange } = mountDiscord("");
    expect(input.type).toBe("password");
    type(
      input,
      ` https://discordapp.com/api/v10/webhooks/123456789012345678/AbC_def-1234567890123456 `,
    );
    expect(onChange).toHaveBeenCalledWith({ webhookUrl: WEBHOOK });
  });

  it("shows an invalid URL and never saves it", () => {
    const { input, onChange, status, button } = mountDiscord("");
    type(input, "https://example.com/api/webhooks/123456789012345678/AbC_def-1234567890123456");
    expect(onChange).not.toHaveBeenCalled();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(status()).toBe(t("notificationChannelDiscordWebhookUrlInvalid"));
    expect(button.disabled).toBe(true);
  });

  it("clears the webhook when emptied", () => {
    const { input, onChange } = mountDiscord(WEBHOOK);
    type(input, "");
    expect(onChange).toHaveBeenCalledWith({ webhookUrl: "" });
  });

  it("does not save a value that is already saved", () => {
    const { input, onChange } = mountDiscord(WEBHOOK);
    type(input, ` ${WEBHOOK} `);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("saves once when Enter is followed by leaving the field", () => {
    const { input, onChange } = mountDiscord("");
    pressEnter(input, WEBHOOK);
    blur(input);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ webhookUrl: WEBHOOK });
  });

  it("saves again after a save that failed", async () => {
    const { input, onChange } = mountDiscord("");
    onChange.mockRejectedValueOnce(new Error("offline"));
    await act(async () => pressEnter(input, WEBHOOK));
    blur(input);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("after two queued saves fail, saves either value again", async () => {
    const { input, onChange } = mountDiscord("");
    const fails: Array<() => void> = [];
    const pending = () =>
      new Promise<undefined>((_, reject) => {
        fails.push(() => reject(new Error("offline")));
      });
    onChange.mockImplementationOnce(pending).mockImplementationOnce(pending);
    pressEnter(input, WEBHOOK);
    pressEnter(input, OTHER_WEBHOOK);
    await act(async () => fails[0]!());
    await act(async () => fails[1]!());
    // Neither value was stored, so the first is not taken as already saved.
    pressEnter(input, WEBHOOK);
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenLastCalledWith({ webhookUrl: WEBHOOK });
  });

  it("tests only a saved webhook", () => {
    expect(mountDiscord("").button.disabled).toBe(true);
    expect(mountDiscord(WEBHOOK).button.disabled).toBe(false);
  });

  it.each([
    [{ ok: true } as const, t("notificationChannelTestSent")],
    [
      { ok: false, reason: "unauthorized", status: 404 } as const,
      t("notificationChannelDiscordUnauthorized"),
    ],
    [{ ok: false, reason: "invalid_config" } as const, t("notificationChannelDiscordUnauthorized")],
    [
      { ok: false, reason: "rate_limited", retryAfterSeconds: 30 } as const,
      "Discord is limiting messages. Try again later.",
    ],
    [
      { ok: false, reason: "timeout" } as const,
      "Could not reach Discord. Check the connection and try again.",
    ],
    [
      { ok: false, reason: "rejected", status: 400 } as const,
      "Discord did not accept the test message.",
    ],
  ])("reports %j inline", async (result, text) => {
    const { button, send, status } = mountDiscord(WEBHOOK, undefined, async () => result);
    await click(button);
    expect(send).toHaveBeenCalledWith({ type: "testNotificationChannel", channel: "discord" });
    expect(status()).toBe(text);
  });

  it("keeps Send test off until the latest save is stored", async () => {
    const { input, button, onChange, rerender } = mountDiscord("");
    let stored!: () => void;
    onChange.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          stored = () => resolve(undefined);
        }),
    );
    pressEnter(input, WEBHOOK);
    // The host shows the new value before the save is stored.
    rerender({ webhookUrl: WEBHOOK });
    expect(button.disabled).toBe(true);
    await act(async () => stored());
    expect(button.disabled).toBe(false);
  });

  it("drops the answer of a test whose webhook was edited meanwhile", async () => {
    let answer!: (result: NotificationTestResult) => void;
    const { input, button, status } = mountDiscord(
      WEBHOOK,
      undefined,
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    await click(button);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "x");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => answer({ ok: false, reason: "unauthorized", status: 404 }));
    expect(status()).toBe("");
  });

  it("clears the last test's answer when the webhook is edited", async () => {
    const { input, button, status } = mountDiscord(WEBHOOK);
    await click(button);
    expect(status()).toBe(t("notificationChannelTestSent"));
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "x");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(status()).toBe("");
  });

  it("drops the last test's answer when the saved webhook changes from elsewhere", async () => {
    let finish = (_result: NotificationTestResult) => undefined as void;
    const view = mountDiscord(WEBHOOK);
    await click(view.button);
    expect(view.status()).toBe(t("notificationChannelTestSent"));
    // The same setup in a new object, as in every snapshot.
    view.rerender({ webhookUrl: WEBHOOK });
    expect(view.status()).toBe(t("notificationChannelTestSent"));
    view.rerender({ webhookUrl: "" });
    expect(view.status()).toBe("");

    view.rerender({ webhookUrl: WEBHOOK });
    view.send.mockImplementationOnce(
      () => new Promise<NotificationTestResult>((resolve) => (finish = resolve)),
    );
    await click(view.button);
    view.rerender({ webhookUrl: "" });
    await act(async () => finish({ ok: true }));
    expect(view.status()).toBe("");
  });

  it("reports a failed request inline", async () => {
    const { button, status } = mountDiscord(WEBHOOK, undefined, async () => {
      throw new Error("offline");
    });
    await click(button);
    expect(status()).toBe("Discord did not accept the test message.");
  });

  describe("stored by a host that does not send it (#1349)", () => {
    const mountStored = () => {
      const mounted = mount(discord, { config: { webhookUrl: "" }, storedFields: ["webhookUrl"] });
      return { ...mounted, input: mounted.field("webhookUrl") };
    };

    it("shows a mask that is never saved, and can be tested", async () => {
      const { input, button, onChange, send } = mountStored();
      expect(input.type).toBe("password");
      expect(input.value).toBe(STORED_SECRET_MASK);
      blur(input);
      pressEnter(input, STORED_SECRET_MASK);
      expect(onChange).not.toHaveBeenCalled();
      expect(input.getAttribute("aria-invalid")).toBe("false");
      expect(button.disabled).toBe(false);
      await click(button);
      expect(send).toHaveBeenCalledWith({ type: "testNotificationChannel", channel: "discord" });
    });

    it("replaces it with a new value, and removes it when emptied", async () => {
      const { input, button, onChange, rerender } = mountStored();
      type(input, WEBHOOK);
      expect(onChange).toHaveBeenLastCalledWith({ webhookUrl: WEBHOOK });
      // The host acknowledges the save with the mask again.
      rerender({ webhookUrl: "" }, ["webhookUrl"]);
      await act(async () => {});
      expect(button.disabled).toBe(false);
      type(input, "");
      expect(onChange).toHaveBeenLastCalledWith({ webhookUrl: "" });
      expect(onChange).toHaveBeenCalledTimes(2);
    });

    it("refuses an edit of the mask", () => {
      const { input, onChange } = mountStored();
      type(input, `${STORED_SECRET_MASK}x`);
      expect(onChange).not.toHaveBeenCalled();
      expect(input.getAttribute("aria-invalid")).toBe("true");
    });

    it("is off once the host no longer stores it", () => {
      const { input, button, rerender } = mountStored();
      rerender({ webhookUrl: "" }, []);
      expect(input.value).toBe("");
      expect(button.disabled).toBe(true);
    });
  });

  it("is read-only when the host sets it, and can still be tested", async () => {
    const { input, button, status, send } = mountDiscord("", ["webhookUrl"]);
    expect(input.disabled).toBe(true);
    expect(input.value).toBe("");
    expect(status()).toBe(
      "Set by LURKLOOT_DISCORD_WEBHOOK_URL where Lurkloot runs. Change it there.",
    );
    await click(button);
    expect(send).toHaveBeenCalledWith({ type: "testNotificationChannel", channel: "discord" });
  });
});

// A channel with two fields, to show the view is drawn from the spec alone.
interface PagerConfig {
  token: string;
  room: string;
}

const pager: NotificationChannelSpec<PagerConfig> = {
  // The view only sends the id back in the test message.
  id: "pager" as never,
  label: "Pager",
  defaults: { token: "", room: "" },
  fields: [
    {
      key: "token",
      kind: "secret",
      maxLength: 40,
      placeholder: "token",
      env: "PAGER_TOKEN",
      invalidKey: "pagerTokenInvalid",
      labelKey: "pagerToken",
    },
    {
      key: "room",
      kind: "secret",
      maxLength: 20,
      placeholder: "room",
      invalidKey: "pagerRoomInvalid",
      labelKey: "pagerRoom",
    },
  ],
  titleKey: "pagerTitle",
  descriptionKey: "pagerDescription",
  unauthorizedKey: "pagerUnauthorized",
  parse(raw) {
    const value = raw as Record<string, unknown>;
    const issues: { field: string; message: string }[] = [];
    const token = String(value.token ?? "").trim();
    const room = String(value.room ?? "")
      .trim()
      .toLowerCase();
    if (token && !/^t-\d+$/.test(token)) issues.push({ field: "token", message: "is not a token" });
    if (room && !/^[a-z]+$/.test(room)) issues.push({ field: "room", message: "is not a room" });
    return issues.length ? { ok: false, issues } : { ok: true, config: { token, room } };
  },
  isConfigured: (config) => config.token !== "" && config.room !== "",
};

describe("a channel with several fields", () => {
  it("renders a labelled, masked input per field and one test button", () => {
    const { container, field } = mount(pager, { config: { token: "", room: "" } });
    expect(field("token").type).toBe("password");
    expect(field("token").getAttribute("aria-label")).toBe("pagerToken");
    expect(field("token").maxLength).toBe(40);
    expect(field("room").getAttribute("aria-label")).toBe("pagerRoom");
    expect(container.querySelectorAll("[data-notification-test]")).toHaveLength(1);
    expect(container.textContent).toContain("pagerTitle");
  });

  it("patches only the field that changed, in canonical form", () => {
    const { field, onChange } = mount(pager, { config: { token: "t-1", room: "" } });
    type(field("room"), " Lobby ");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ room: "lobby" });
  });

  it("names the field that does not parse, and keeps the other's draft", () => {
    const { field, status, onChange, button } = mount(pager, {
      config: { token: "t-1", room: "lobby" },
    });
    type(field("token"), "nope");
    expect(onChange).not.toHaveBeenCalled();
    expect(field("token").getAttribute("aria-invalid")).toBe("true");
    expect(field("room").getAttribute("aria-invalid")).toBe("false");
    expect(status()).toBe("pagerTokenInvalid");
    expect(button.disabled).toBe(true);
  });

  it("tests only once every field is saved and the channel is configured", () => {
    expect(mount(pager, { config: { token: "t-1", room: "" } }).button.disabled).toBe(true);
    expect(mount(pager, { config: { token: "t-1", room: "lobby" } }).button.disabled).toBe(false);
  });

  it("makes only the host's fields read-only", async () => {
    const { field, status, button, send } = mount(pager, {
      config: { token: "", room: "lobby" },
      managedFields: ["token"],
    });
    expect(field("token").disabled).toBe(true);
    expect(field("room").disabled).toBe(false);
    expect(status()).toBe("Set by PAGER_TOKEN where Lurkloot runs. Change it there.");
    await click(button);
    expect(send).toHaveBeenCalledWith({ type: "testNotificationChannel", channel: "pager" });
  });

  it("names the channel in the generic failure copy", async () => {
    const { button, status } = mount(
      pager,
      { config: { token: "t-1", room: "lobby" } },
      async () => ({
        ok: false,
        reason: "network",
      }),
    );
    await click(button);
    expect(status()).toBe("Could not reach Pager. Check the connection and try again.");
  });

  it("uses the channel's own copy for a setup the service refuses", async () => {
    const { button, status } = mount(
      pager,
      { config: { token: "t-1", room: "lobby" } },
      async () => ({
        ok: false,
        reason: "unauthorized",
      }),
    );
    await click(button);
    expect(status()).toBe("pagerUnauthorized");
  });
});
