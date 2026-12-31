import { afterEach, expect, it, vi } from "vitest";
import { fetchKickInBackgroundWith } from "@lurkloot/core/kick/transport";
import { fetchTwitchInBackgroundWith } from "@lurkloot/core/twitch/transport";
import { platformOriginRules } from "../src/core/platformRequestOrigin";
import { kickAdapter, twitchAdapter } from "./helpers/adapters";

afterEach(() => vi.unstubAllGlobals());

const productMarker = /lurkloot|(?:chrome|moz)-extension:/i;

it("leaves browser identity headers to the browser on both platforms' auth probes", async () => {
  const api = { cookies: { get: async () => ({ value: "fixture" }) } };
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
    Response.json({ id: 42, data: { currentUser: { id: "42" } } }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const twitch = twitchAdapter({
    fetchJson: (url, init) => fetchTwitchInBackgroundWith(api, url, init),
  });
  const kick = kickAdapter({
    fetchJson: (url, init) => fetchKickInBackgroundWith(api, url, init),
  });
  for (const adapter of [twitch, kick]) {
    expect((await adapter.checkAuthHealth()).status).toBe("healthy");
  }
  expect(fetchMock).toHaveBeenCalledTimes(2);
  for (const [url, init] of fetchMock.mock.calls) {
    const headers = new Headers(init?.headers);
    expect(headers.has("authorization")).toBe(true);
    headers.forEach((value, name) => {
      expect(name).not.toMatch(/^(user-agent|referer|cookie|sec-ch-.*)$/i);
      expect(name + value).not.toMatch(productMarker);
    });
    expect(init?.referrer).toBeUndefined();
    expect(decodeURIComponent(url)).not.toMatch(productMarker);
    expect(String(init?.body)).not.toMatch(productMarker);
  }
});

it("limits platform request and socket header edits to unbranded origins", () => {
  for (const rule of platformOriginRules("abcdefghijklmnop")) {
    for (const edit of rule.action.requestHeaders) {
      expect(edit.header).toBe("origin");
      expect(edit.value).not.toMatch(productMarker);
    }
  }
});
