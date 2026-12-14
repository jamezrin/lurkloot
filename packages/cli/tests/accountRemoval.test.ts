import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountNotRemovableError, removeAccountEverywhere } from "../src/accountRemoval";
import { readAccounts } from "../src/accountRegistry";
import { signIn } from "./helpers/accounts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lurkloot-removal-"));
  signIn(dir, { twitch: { authToken: "a" }, kick: { sessionToken: "b" } });
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const ids = () => readAccounts(dir, {}).accounts.map(({ id }) => id);

describe("removeAccountEverywhere", () => {
  it("drops the sign-in first, then the data, then the settings, and returns their notes", async () => {
    const seen: Array<[string, string, string[]]> = [];
    const step = (name: string) => async (id: string) => {
      seen.push([name, id, ids()]);
      return [{ level: "info" as const, message: `${name} gone` }];
    };
    const notes = await removeAccountEverywhere({
      authDir: dir,
      id: "twitch",
      deleteData: step("data"),
      deleteSettings: step("settings"),
    });
    expect(seen).toEqual([
      ["data", "twitch", ["kick"]],
      ["settings", "twitch", ["kick"]],
    ]);
    expect(notes.map(({ message }) => message)).toEqual(["data gone", "settings gone"]);
  });

  it.each([
    ["rejects", (message: string) => () => Promise.reject(new Error(message))],
    [
      "throws",
      (message: string) => () => {
        throw new Error(message);
      },
    ],
  ])("turns a deletion that %s into a note, and goes on", async (_name, failing) => {
    const notes = await removeAccountEverywhere({
      authDir: dir,
      id: "twitch",
      deleteData: failing("disk"),
      deleteSettings: failing("read-only"),
    });
    expect(ids()).toEqual(["kick"]);
    expect(notes.map(({ level }) => level)).toEqual(["warn", "warn"]);
    expect(notes[0].message).toContain("Could not delete the stored data of twitch: disk");
    expect(notes[1].message).toContain("Could not delete the settings of twitch: read-only");
  });

  it.each([
    ["an unknown id", "twitch-2", "unknown", "The accounts are: twitch, kick"],
    ["one a variable supplies", "kick", "supplied_by_environment", "SA_KICK_SESSION_TOKEN"],
  ])("refuses %s, and deletes nothing", async (_name, id, reason, message) => {
    vi.stubEnv("SA_KICK_SESSION_TOKEN", "env-secret");
    const unused = vi.fn(async () => []);
    const error = await removeAccountEverywhere({
      authDir: dir,
      id,
      deleteData: unused,
      deleteSettings: unused,
    }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(AccountNotRemovableError);
    expect(error).toMatchObject({ reason, message: expect.stringContaining(message) });
    expect((error as Error).message).not.toContain("env-secret");
    expect(unused).not.toHaveBeenCalled();
    expect(ids()).toEqual(["twitch", "kick"]);
  });
});
