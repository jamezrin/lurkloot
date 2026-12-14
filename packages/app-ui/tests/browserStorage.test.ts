import { describe, expect, it, vi } from "vitest";
import { SIDEBAR_STORAGE_KEY } from "@lurkloot/ui";
import { serverPreferences } from "../src/preferences";
import { storageOrMemory } from "../src/browserStorage";

describe("storageOrMemory", () => {
  it("keeps the browser's storage when it can be read", () => {
    expect(storageOrMemory(() => sessionStorage)).toBe(sessionStorage);
  });

  it("falls back to memory when the getter itself throws", () => {
    const storage = storageOrMemory(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(storage.getItem("a")).toBeNull();
    storage.setItem("a", "1");
    expect(storage.getItem("a")).toBe("1");
    expect(storage.length).toBe(1);
    storage.removeItem("a");
    expect(storage.getItem("a")).toBeNull();
  });

  it("falls back to memory when the storage throws on first use", () => {
    const refusing = {
      getItem: () => {
        throw new DOMException("blocked", "SecurityError");
      },
    } as unknown as Storage;
    const storage = storageOrMemory(() => refusing);
    expect(storage).not.toBe(refusing);
    storage.setItem("b", "2");
    expect(storage.getItem("b")).toBe("2");
  });
});

it("reports a failed save and sends only the next changed keys after recovery", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(new Error("disk full"))
    .mockResolvedValueOnce({});
  const preferences = await serverPreferences({ request });
  await expect(preferences.setLanguage("es")).rejects.toThrow("disk full");
  expect(preferences.language()).toBe("browser");
  await preferences.setStorage({ [SIDEBAR_STORAGE_KEY]: "collapsed" });
  expect(request).toHaveBeenLastCalledWith("POST", "/v1/preferences", {
    sidebar: "collapsed",
  });
});
