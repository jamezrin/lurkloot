import { describe, expect, it } from "vitest";
import { newAccountSettings } from "../src/newAccountSettings";
import { DEFAULT_CLI_SETTINGS } from "../src/settings";
import {
  accountEntry,
  type CliAccountSettings,
  type CliSettingsDocument,
  defaultAccountSettings,
} from "../src/settingsDocument";
import { settingsDocument } from "./helpers/settings";

const entry = (values: Partial<CliAccountSettings>): CliAccountSettings => ({
  ...defaultAccountSettings("twitch"),
  ...values,
});

function setup(
  accounts: Record<string, CliAccountSettings>,
  copyFrom?: string,
  known = ["twitch"],
) {
  let document: CliSettingsDocument = {
    ...settingsDocument(DEFAULT_CLI_SETTINGS),
    layout: "accounts",
    accounts,
  };
  const settings = newAccountSettings(
    async (change) => {
      const next = change(structuredClone(document), {});
      const changed = next !== document;
      document = next;
      return { changed };
    },
    { platform: "twitch", copyFrom },
    (id) => known.includes(id),
  );
  return {
    ...settings,
    get accounts() {
      return document.accounts;
    },
    edit(id: string, values: Partial<CliAccountSettings>) {
      const next = { ...accountEntry(document, { id, platform: "twitch" }), ...values };
      document = { ...document, accounts: { ...document.accounts, [id]: next } };
    },
  };
}

const COPIED = entry({ enabled: false, watchlistChannels: ["alpha"], autoClaim: false });

describe("the settings of a new account", () => {
  it("are gone again when the account was not added", async () => {
    const settings = setup({ twitch: COPIED }, "twitch");
    await settings.prepare("twitch-2");
    expect(settings.accounts["twitch-2"]).toEqual({ ...COPIED, enabled: true });
    // It was on by default.
    expect(settings.switchedOn("twitch-2")).toBe(false);
    await settings.discard("twitch-2");
    expect(settings.accounts).toEqual({ twitch: COPIED });
  });

  it("are again what the file had for the id before", async () => {
    const own = entry({ enabled: false, watchlistChannels: ["mine"] });
    for (const copyFrom of [undefined, "twitch"]) {
      const settings = setup({ twitch: COPIED, "twitch-2": own }, copyFrom);
      await settings.prepare("twitch-2");
      expect(settings.accounts["twitch-2"]?.enabled).toBe(true);
      expect(settings.switchedOn("twitch-2")).toBe(true);
      await settings.discard("twitch-2");
      expect(settings.accounts).toEqual({ twitch: COPIED, "twitch-2": own });
    }
  });

  it("leaves settings committed by another sign-in alone, even for matching fields", async () => {
    const known = ["twitch"];
    const settings = setup({ twitch: COPIED }, "twitch", known);
    await settings.prepare("twitch-2");
    known.push("twitch-2");
    settings.edit("twitch-2", { watchlistChannels: ["theirs"] });
    const committed = structuredClone(settings.accounts);
    await settings.discard("twitch-2");
    expect(settings.accounts).toEqual(committed);
  });

  it("keep what somebody else changed since", async () => {
    // Another process may have given the id to an account meanwhile.
    const settings = setup({ twitch: COPIED }, "twitch");
    await settings.prepare("twitch-2");
    settings.edit("twitch-2", { watchlistChannels: ["theirs"] });
    await settings.discard("twitch-2");
    expect(settings.accounts["twitch-2"]).toEqual(entry({ watchlistChannels: ["theirs"] }));
  });

  it("are left alone when nothing was changed for the id", async () => {
    const own = entry({ enabled: true, watchlistChannels: ["mine"] });
    const settings = setup({ "twitch-2": own });
    await settings.prepare("twitch-2");
    await settings.discard("twitch-2");
    await settings.discard("twitch-3");
    expect(settings.accounts).toEqual({ "twitch-2": own });
  });

  it("are not prepared from an account that was removed since it was chosen", async () => {
    const settings = setup({}, "twitch", []);
    await expect(settings.prepare("twitch-2")).rejects.toThrow(/twitch, whose settings/);
    await settings.discard("twitch-2");
    expect(settings.accounts).toEqual({});
  });
});
