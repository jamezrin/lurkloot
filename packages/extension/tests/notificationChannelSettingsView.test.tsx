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
  it("renders a visibly labelled, masked input per field and one test button", () => {
    const { container, field } = mount(pager, { config: { token: "", room: "" } });
    const label = (input: HTMLInputElement) =>
      container.querySelector(`label[for="${input.id}"]`)?.textContent;
    expect(field("token").type).toBe("password");
    expect(label(field("token"))).toBe("pagerToken");
    expect(field("token").maxLength).toBe(40);
    expect(label(field("room"))).toBe("pagerRoom");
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

describe("ntfy, Telegram and JSON webhook settings (#1450)", () => {
  const { ntfy, telegram, webhook } = NOTIFICATION_CHANNELS;
  const TOPIC = "https://ntfy.example/drops-4711";
  const TOKEN = "tk_AbCdEf0123456789AbCdEf0123456";
  const BOT_TOKEN = "123456789:AbCdEfGhIjKlMnOpQrStUvWxYz012345678";
  const input = (field: HTMLInputElement, value: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });

  it("mask what is secret and show what is not", () => {
    const { field, button } = mount(telegram, {
      config: { botToken: "", chatId: "-1001234567890" },
      storedFields: ["botToken"],
    });
    expect(field("botToken").type).toBe("password");
    expect(field("botToken").value).toBe(STORED_SECRET_MASK);
    expect(field("chatId").type).toBe("text");
    expect(field("chatId").value).toBe("-1001234567890");
    expect(button.disabled).toBe(false);
  });

  it("show a value the host sets when it is not a secret", () => {
    const { field, status } = mount(telegram, {
      config: { botToken: "", chatId: "42424242" },
      managedFields: ["botToken", "chatId"],
      storedFields: ["botToken"],
    });
    expect(field("botToken").value).toBe("");
    expect(field("chatId").value).toBe("42424242");
    expect(field("chatId").disabled).toBe(true);
    // One sentence for both.
    expect(status()).toBe(
      "Set by LURKLOOT_TELEGRAM_BOT_TOKEN and LURKLOOT_TELEGRAM_CHAT_ID where Lurkloot runs. Change it there.",
    );
  });

  it("can be tested only once the setup is complete", () => {
    const half = { botToken: "", chatId: "" };
    expect(mount(telegram, { config: half, storedFields: ["botToken"] }).button.disabled).toBe(
      true,
    );
    expect(mount(telegram, { config: half, managedFields: ["botToken"] }).button.disabled).toBe(
      true,
    );
    // The token of an ntfy topic is optional.
    expect(
      mount(ntfy, { config: { topicUrl: "", accessToken: "" }, storedFields: ["topicUrl"] }).button
        .disabled,
    ).toBe(false);
  });

  it("take an access token only once there is an address for it", () => {
    const { field } = mount(ntfy, { config: { topicUrl: "", accessToken: "" } });
    expect(field("accessToken").disabled).toBe(true);
    // At once, so that Tab reaches it, but not beside an address that is wrong.
    input(field("topicUrl"), TOPIC);
    expect(field("accessToken").disabled).toBe(false);
    type(field("topicUrl"), "nope");
    expect(field("accessToken").disabled).toBe(true);
  });

  it("keep what is being typed when the save of another field arrives", async () => {
    const { field, rerender, onChange } = mount(ntfy, {
      config: { topicUrl: "", accessToken: "" },
      storedFields: ["topicUrl", "accessToken"],
    });
    type(field("topicUrl"), TOPIC);
    act(() => field("accessToken").focus());
    input(field("accessToken"), "tk_AbC");
    // The app shows the change at once, and then the host's answer, in which the
    // old token did not move to the new server.
    rerender({ topicUrl: TOPIC, accessToken: "" }, ["topicUrl", "accessToken"]);
    rerender({ topicUrl: "", accessToken: "" }, ["topicUrl", "accessToken"]);
    expect(field("accessToken").value).toBe("tk_AbC");
    rerender({ topicUrl: "", accessToken: "" }, ["topicUrl"]);
    await act(async () => {});
    expect(field("accessToken").value).toBe("tk_AbC");
    type(field("accessToken"), TOKEN);
    expect(onChange).toHaveBeenLastCalledWith({ accessToken: TOKEN });
  });

  it("keep a value that does not parse when the save of another field arrives", () => {
    const { field, rerender, status } = mount(telegram, { config: { botToken: "", chatId: "" } });
    type(field("botToken"), BOT_TOKEN);
    type(field("chatId"), "not a chat");
    rerender({ botToken: BOT_TOKEN, chatId: "" });
    rerender({ botToken: "", chatId: "" }, ["botToken"]);
    expect(field("chatId").value).toBe("not a chat");
    expect(status()).toBe(t("notificationChannelTelegramChatIdInvalid"));
  });

  it("drop an unsaved token with its address, as in a reset", () => {
    const { field, rerender, status } = mount(ntfy, {
      config: { topicUrl: TOPIC, accessToken: "" },
    });
    type(field("accessToken"), "nope");
    expect(status()).toBe(t("notificationChannelNtfyAccessTokenInvalid"));
    rerender({ topicUrl: "", accessToken: "" });
    expect(field("accessToken").value).toBe("");
    expect(status()).toBe("");
  });

  it("say so when the host removed the token of the previous server", async () => {
    const view = mount(ntfy, {
      config: { topicUrl: "", accessToken: "" },
      storedFields: ["topicUrl", "accessToken"],
    });
    type(view.field("topicUrl"), TOPIC);
    view.rerender({ topicUrl: TOPIC, accessToken: "" }, ["topicUrl"]);
    view.rerender({ topicUrl: "", accessToken: "" }, ["topicUrl"]);
    await act(async () => {});
    expect(view.field("accessToken").value).toBe("");
    expect(view.status()).toBe(t("notificationChannelSecretRemoved"));
    type(view.field("accessToken"), TOKEN);
    expect(view.status()).toBe("");
  });

  it("say nothing of the server when another client removed only the token", async () => {
    const view = mount(ntfy, {
      config: { topicUrl: "", accessToken: "" },
      storedFields: ["topicUrl", "accessToken"],
    });
    view.rerender({ topicUrl: "", accessToken: "" }, ["topicUrl"]);
    expect(view.field("accessToken").value).toBe("");
    expect(view.status()).toBe("");
    // Nor after a change of the topic here that kept it.
    view.rerender({ topicUrl: "", accessToken: "" }, ["topicUrl", "accessToken"]);
    await act(async () => type(view.field("topicUrl"), TOPIC));
    view.rerender({ topicUrl: TOPIC, accessToken: "" }, ["topicUrl", "accessToken"]);
    view.rerender({ topicUrl: "", accessToken: "" }, ["topicUrl", "accessToken"]);
    view.rerender({ topicUrl: "", accessToken: "" }, ["topicUrl"]);
    expect(view.status()).toBe("");
  });

  it("say nothing of a token the user removed", async () => {
    const view = mount(ntfy, {
      config: { topicUrl: "", accessToken: "" },
      storedFields: ["topicUrl", "accessToken"],
    });
    type(view.field("accessToken"), "");
    view.rerender({ topicUrl: "", accessToken: "" }, ["topicUrl"]);
    await act(async () => {});
    expect(view.status()).toBe("");
    // Nor when the whole channel is turned off.
    view.rerender({ topicUrl: "", accessToken: "" }, ["topicUrl", "accessToken"]);
    view.rerender({ topicUrl: "", accessToken: "" }, []);
    expect(view.status()).toBe("");
  });

  describe("keep a new token from the previous server", () => {
    const OTHER_TOPIC = "https://other.example/drops-4711";
    const STORED = { topicUrl: "", accessToken: "" };
    const notSaved = `Could not save: ${t("notificationChannelNtfyTopicUrl")}. Press Enter in the field to try again.`;
    const mountStored = () =>
      mount(ntfy, { config: STORED, storedFields: ["topicUrl", "accessToken"] });
    // The app shows a change before it is stored, and what is stored after.
    const showSent = (view: ReturnType<typeof mountStored>) =>
      view.rerender({ topicUrl: OTHER_TOPIC, accessToken: "" }, ["topicUrl", "accessToken"]);
    const showStored = (view: ReturnType<typeof mountStored>) =>
      view.rerender({ ...STORED }, ["topicUrl", "accessToken"]);
    const failing = () => {
      let fail!: () => void;
      const save = new Promise<undefined>((_, reject) => {
        fail = () => reject(new Error("config_busy"));
      });
      return { save, fail: () => act(async () => fail()) };
    };

    it("when the address could not be saved", async () => {
      const { field, onChange, status, button } = mountStored();
      onChange.mockRejectedValueOnce(new Error("config_busy"));
      await act(async () => type(field("topicUrl"), OTHER_TOPIC));
      expect(field("topicUrl").value).toBe(OTHER_TOPIC);
      expect(status()).toBe(notSaved);
      expect(button.disabled).toBe(true);
      await act(async () => type(field("accessToken"), TOKEN));
      expect(onChange).toHaveBeenCalledTimes(2);
      expect(onChange).toHaveBeenLastCalledWith({ topicUrl: OTHER_TOPIC, accessToken: TOKEN });
      expect(status()).toBe("");
    });

    it.each(["before", "after"])(
      "when the app shows the stored setup again %s the failure",
      async (order) => {
        const view = mountStored();
        const { save, fail } = failing();
        view.onChange.mockReturnValueOnce(save);
        type(view.field("topicUrl"), OTHER_TOPIC);
        showSent(view);
        act(() => view.field("accessToken").focus());
        input(view.field("accessToken"), "tk_AbC");
        if (order === "before") showStored(view);
        await fail();
        if (order === "after") showStored(view);
        // Not the mask of the previous server's address.
        expect(view.field("topicUrl").value).toBe(OTHER_TOPIC);
        expect(view.field("accessToken").value).toBe("tk_AbC");
        expect(view.status()).toBe(notSaved);
        await act(async () => type(view.field("accessToken"), TOKEN));
        expect(view.onChange).toHaveBeenLastCalledWith({
          topicUrl: OTHER_TOPIC,
          accessToken: TOKEN,
        });
      },
    );

    it("when the address is still being saved", async () => {
      const view = mountStored();
      const { save, fail } = failing();
      view.onChange.mockReturnValueOnce(save);
      type(view.field("topicUrl"), OTHER_TOPIC);
      showSent(view);
      await act(async () => type(view.field("accessToken"), TOKEN));
      expect(view.onChange).toHaveBeenLastCalledWith({ topicUrl: OTHER_TOPIC, accessToken: TOKEN });
      // The second save stored both, so the first one's failure says nothing.
      await fail();
      expect(view.status()).toBe("");
    });

    it("when both could not be saved", async () => {
      const { field, onChange, status } = mountStored();
      onChange.mockRejectedValue(new Error("config_busy"));
      await act(async () => type(field("topicUrl"), OTHER_TOPIC));
      await act(async () => type(field("accessToken"), TOKEN));
      expect(status()).toContain(t("notificationChannelNtfyTopicUrl"));
      expect(status()).toContain(t("notificationChannelNtfyAccessToken"));
      onChange.mockResolvedValue(undefined);
      await act(async () => pressEnter(field("accessToken"), TOKEN));
      expect(onChange).toHaveBeenLastCalledWith({ topicUrl: OTHER_TOPIC, accessToken: TOKEN });
      expect(status()).toBe("");
    });

    it("and keep a first one being typed when its address could not be saved", async () => {
      const view = mount(ntfy, { config: STORED });
      const { save, fail } = failing();
      view.onChange.mockReturnValueOnce(save);
      type(view.field("topicUrl"), OTHER_TOPIC);
      view.rerender({ topicUrl: OTHER_TOPIC, accessToken: "" });
      act(() => view.field("accessToken").focus());
      input(view.field("accessToken"), "tk_AbC");
      await fail();
      view.rerender({ ...STORED });
      expect(view.field("topicUrl").value).toBe(OTHER_TOPIC);
      expect(view.field("accessToken").value).toBe("tk_AbC");
      expect(view.status()).toBe(notSaved);
    });

    it("and send it alone once its address is stored", async () => {
      const view = mountStored();
      await act(async () => type(view.field("topicUrl"), OTHER_TOPIC));
      showSent(view);
      view.rerender({ ...STORED }, ["topicUrl"]);
      await act(async () => type(view.field("accessToken"), TOKEN));
      expect(view.onChange).toHaveBeenLastCalledWith({ accessToken: TOKEN });
    });

    it("and drop an unsaved address when the settings are reset elsewhere", async () => {
      const view = mountStored();
      view.onChange.mockRejectedValueOnce(new Error("config_busy"));
      await act(async () => type(view.field("topicUrl"), OTHER_TOPIC));
      view.rerender({ ...STORED }, []);
      expect(view.field("topicUrl").value).toBe("");
      expect(view.status()).toBe("");
    });
  });

  it.each([
    [{ ok: false, reason: "unauthorized", status: 401 }, "notificationChannelNtfyUnauthorized"],
    [
      { ok: false, reason: "unauthorized", status: 400, problem: "destination" },
      "notificationChannelNtfyTopicRefused",
    ],
    [
      { ok: false, reason: "unavailable", status: 403, problem: "access" },
      "notificationChannelNtfyUnauthorized",
    ],
    [
      { ok: false, reason: "unavailable", status: 301, problem: "redirect" },
      "notificationChannelTestRedirected",
    ],
    [{ ok: false, reason: "network" }, "notificationChannelTestAddressUnreachable"],
    [{ ok: false, reason: "timeout" }, "notificationChannelTestAddressUnreachable"],
  ] as const)("say what to fix after %j", async (result, key) => {
    const { button, status } = mount(
      ntfy,
      { config: { topicUrl: TOPIC, accessToken: "" } },
      async () => result as NotificationTestResult,
    );
    await click(button);
    expect(messages[key]).toBeDefined();
    expect(status()).toBe(t(key));
  });

  it("give the status of a server of the user's own", async () => {
    for (const result of [
      { ok: false, reason: "rejected", status: 422 },
      { ok: false, reason: "unavailable", status: 502 },
    ] as const) {
      const { button, status } = mount(
        webhook,
        { config: { url: "https://hooks.example/" } },
        async () => result,
      );
      await click(button);
      expect(status()).toBe(`The server answered with error ${result.status}.`);
    }
  });

  it("tell an unknown chat from a wrong bot token", async () => {
    const config = { botToken: BOT_TOKEN, chatId: "42424242" };
    const after = async (result: NotificationTestResult) => {
      const { button, status } = mount(telegram, { config }, async () => result);
      await click(button);
      return status();
    };
    expect(
      await after({ ok: false, reason: "unauthorized", status: 400, problem: "destination" }),
    ).toBe(t("notificationChannelTelegramChatRefused"));
    expect(await after({ ok: false, reason: "unauthorized", status: 401 })).toBe(
      t("notificationChannelTelegramUnauthorized"),
    );
    expect(await after({ ok: false, reason: "network" })).toBe(
      "Could not reach Telegram. Check the connection and try again.",
    );
  });

  it("does not ask for another address when a fixed service redirects", async () => {
    const { button, status } = mountDiscord(WEBHOOK, undefined, async () => ({
      ok: false,
      reason: "unavailable",
      status: 302,
      problem: "redirect",
    }));
    await click(button);
    expect(status()).toBe("Could not reach Discord. Check the connection and try again.");
  });
});
