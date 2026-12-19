import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "@lurkloot/locales/messages/en.json";
import type { Platform } from "@lurkloot/shared/models";
import { type AccountEntry, createDemoPopupAdapter, Popup } from "@lurkloot/ui";
import { resetFixture } from "../fixture/controlPlane";
import { click, mountApp, unmountApp } from "./appHarness";
import { fixtureClient } from "./helpers";

// The account switcher at the top of the app's sidebar.

const text = (key: string, ...args: string[]) =>
  args.reduce(
    (message, arg, index) => message.replace(`$${index + 1}`, arg),
    (en as Record<string, { message: string }>)[key]!.message,
  );

let root: Root | undefined;

beforeEach(() => {
  resetFixture("several");
  localStorage.clear();
  sessionStorage.clear();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  unmountApp();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const FARMING = { labelKey: "accountFarming", tone: "ok" } as const;
const SIGN_IN_AGAIN = { labelKey: "accountSignInAgain", tone: "warning" } as const;

const entry = (id: string, rest: Partial<AccountEntry> = {}): AccountEntry => ({
  id,
  platform: id.split("-")[0] as Platform,
  login: "nightowl",
  status: FARMING,
  needsUser: false,
  ...rest,
});

/** The window frame with these accounts, by default in a wide sidebar. */
async function mount(
  entries: readonly AccountEntry[] | undefined,
  selected?: string,
  { collapsed = false } = {},
) {
  document.body.innerHTML = '<div id="root"></div>';
  const container = document.getElementById("root")!;
  // False: the account has nothing to show.
  const onSelect = vi.fn((_id: string): boolean => true);
  const onAdd = vi.fn();
  const adapter = { ...createDemoPopupAdapter(), getStorage: async () => ({}) };
  const render = async (entries: readonly AccountEntry[] | undefined, selected?: string) => {
    await act(async () => {
      root ??= createRoot(container);
      root.render(
        <Popup
          adapter={adapter}
          windowFrame={{
            initialSidebar: collapsed ? "collapsed" : "expanded",
            hostViews: [
              {
                id: "accounts",
                labelKey: "appNavAccounts",
                icon: () => null,
                render: () => <p data-accounts-body />,
              },
            ],
            accounts: { view: "accounts", entries, selected, onSelect, onAdd },
          }}
        />,
      );
    });
  };
  await render(entries, selected);
  await vi.waitFor(() => expect(switcher()).not.toBeNull());
  return { container, onSelect, onAdd, render };
}

const switcher = () => document.querySelector<HTMLElement>("[data-account-switcher]")!;
const menu = () => document.querySelector<HTMLElement>("[data-account-menu]");
const rows = () => [...document.querySelectorAll<HTMLElement>("[data-account-option]")];
const row = (id: string) => document.querySelector<HTMLElement>(`[data-account-option="${id}"]`)!;
const name = (element: Element) => element.querySelector("[data-account-name]")?.textContent;
const avatar = (element: Element) => element.querySelector("[data-account-avatar]")?.textContent;
const mark = () => document.querySelector("[data-account-mark]");
const page = () => document.querySelector("[data-accounts-body]");

async function press(key: string) {
  await act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

describe("the closed switcher", () => {
  it("sits under the brand row, above the entries", async () => {
    const { container } = await mount([entry("twitch")], "twitch");
    const sidebar = container.querySelector("#window-sidebar")!;
    const follows = (a: Element, b: Element) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const brand = [...sidebar.querySelectorAll("span")].find(
      ({ textContent }) => textContent === "Lurkloot",
    )!;
    expect(sidebar.contains(switcher())).toBe(true);
    expect(follows(brand, switcher())).toBe(true);
    expect(follows(switcher(), sidebar.querySelector("button[data-view]")!)).toBe(true);
    expect(container.querySelectorAll("[data-account-switcher]")).toHaveLength(1);
    // Its menu opens the page, so the page has no entry of its own.
    expect(container.querySelector("[data-host-view]")).toBeNull();
  });

  it("shows the initial, the username and the platform with the status", async () => {
    await mount([entry("twitch")], "twitch");
    expect(avatar(switcher())).toBe("N");
    expect(name(switcher())).toBe("nightowl");
    expect(switcher().textContent).toContain("Twitch · Farming");
    expect(switcher().getAttribute("aria-label")).toBe("nightowl, Twitch · Farming");
  });

  it("tells two accounts with the same username apart by platform", async () => {
    const entries = [entry("twitch"), entry("kick")];
    const { render } = await mount(entries, "twitch");
    expect(switcher().textContent).toContain("Twitch · ");
    await render(entries, "kick");
    expect(name(switcher())).toBe("nightowl");
    expect(switcher().textContent).toContain("Kick · Farming");
    expect(switcher().getAttribute("aria-label")).toContain("Kick");
  });

  it("names an account without a username by its platform", async () => {
    await mount(
      [entry("twitch", { login: undefined }), entry("kick", { login: undefined })],
      "kick",
    );
    expect(name(switcher())).toBe("Kick account");
    expect(avatar(switcher())).toBe("K");
    await click(switcher());
    expect(name(row("twitch"))).toBe("Twitch account");
    expect(avatar(row("twitch"))).toBe("T");
  });

  it.each([
    ["another one needs the user", "twitch", true],
    ["only the one shown does", "twitch-2", false],
  ])("marks that %s", async (_, selected, marked) => {
    const entries = [
      entry("twitch"),
      entry("twitch-2", { status: SIGN_IN_AGAIN, needsUser: true }),
    ];
    await mount(entries, selected);
    expect(mark() !== null).toBe(marked);
    const label = switcher().getAttribute("aria-label")!;
    expect(label.includes(text("accountNeedsYou"))).toBe(marked);
  });

  it("marks nothing for trouble the user can do nothing about", async () => {
    const status = { labelKey: "appAccountUnavailable", tone: "warning" } as const;
    await mount([entry("twitch"), entry("kick", { status })], "twitch");
    expect(mark()).toBeNull();
  });

  it("is the avatar alone in a collapsed sidebar, with its mark and the name in a tooltip", async () => {
    await mount([entry("twitch"), entry("kick", { needsUser: true })], "twitch", {
      collapsed: true,
    });
    expect(switcher().textContent).toBe("N");
    expect(mark()).not.toBeNull();
    expect(switcher().getAttribute("data-tooltip")).toContain("nightowl");
    await click(switcher());
    expect(rows()).toHaveLength(2);
  });
});

describe("the open switcher", () => {
  it("groups the accounts by platform in the order of their ids, then offers the page", async () => {
    const ids = ["twitch-10", "kick-2", "twitch-2", "twitch", "kick"];
    await mount(
      ids.map((id) => entry(id, { login: id })),
      "twitch-2",
    );
    await click(switcher());
    expect(
      [...menu()!.querySelectorAll("[data-account-group]")].map((group) => [
        group.querySelector("[data-account-group-label]")?.textContent,
        [...group.querySelectorAll("[data-account-option]")].map((each) =>
          each.getAttribute("data-account-option"),
        ),
      ]),
    ).toEqual([
      ["Twitch", ["twitch", "twitch-2", "twitch-10"]],
      ["Kick", ["kick", "kick-2"]],
    ]);
    expect(
      rows()
        .filter((each) => each.getAttribute("aria-checked") === "true")
        .map(name),
    ).toEqual(["twitch-2"]);
    expect(
      [...menu()!.querySelectorAll('[role="menuitem"]')].map((each) => each.textContent),
    ).toEqual([text("accountAdd"), text("windowAccountManage")]);
    // The heading names the platform, so a row does not.
    expect(row("twitch").textContent).not.toContain("Twitch ·");
  });

  it("leaves out a platform without accounts", async () => {
    await mount([entry("kick")], "kick");
    await click(switcher());
    expect(menu()!.textContent).not.toContain("Twitch");
    expect(menu()!.querySelectorAll("[data-account-group]")).toHaveLength(1);
  });

  it("says which account another one repeats", async () => {
    const status = {
      labelKey: "accountRepeats",
      labelArgs: ["nightowl"],
      tone: "warning" as const,
    };
    await mount([entry("twitch"), entry("twitch-2", { status, needsUser: true })], "twitch");
    await click(switcher());
    expect(row("twitch-2").textContent).toContain("Same user as nightowl");
  });

  it("scrolls many accounts and keeps the rest of the menu in view", async () => {
    const entries = Array.from({ length: 20 }, (_, index) =>
      entry(index ? `twitch-${index + 1}` : "twitch"),
    );
    await mount(entries, "twitch");
    await click(switcher());
    expect(rows()).toHaveLength(20);
    const list = menu()!.querySelector("[data-account-list]")!;
    expect(list.className).toContain("overflow-y-auto");
    expect(rows().every((each) => list.contains(each))).toBe(true);
    expect(list.contains(menu()!.querySelector("[data-account-add]"))).toBe(false);
    expect(menu()!.className).toContain("--available-height");
  });

  it("selects the account picked, and closes", async () => {
    const { onSelect } = await mount([entry("twitch"), entry("twitch-2")], "twitch");
    await click(switcher());
    await click(row("twitch-2"));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("twitch-2");
    await vi.waitFor(() => expect(menu()).toBeNull());
  });

  it("opens the page for an account that has nothing to show", async () => {
    const { onSelect } = await mount([entry("twitch"), entry("twitch-2")], "twitch");
    await click(switcher());
    await click(row("twitch-2"));
    expect(page()).toBeNull();
    onSelect.mockReturnValue(false);
    await click(switcher());
    await click(row("twitch-2"));
    expect(page()).not.toBeNull();
  });

  it("opens the page to manage accounts, or to add one", async () => {
    const { onAdd } = await mount([entry("twitch")], "twitch");
    await click(switcher());
    await click(document.querySelector("[data-account-manage]"));
    expect(page()).not.toBeNull();
    expect(onAdd).not.toHaveBeenCalled();
    expect(switcher().getAttribute("aria-current")).toBe("page");

    await click(document.querySelector('button[data-view="queue"]'));
    expect(page()).toBeNull();
    await click(switcher());
    await click(document.querySelector("[data-account-add]"));
    expect(page()).not.toBeNull();
    expect(onAdd).toHaveBeenCalledOnce();
  });

  it("finds an account by the first letters of its username", async () => {
    const entries = ["nina", "nate", "noah"].map((login, index) =>
      entry(index ? `twitch-${index + 1}` : "twitch", { login }),
    );
    await mount(entries, "twitch");
    switcher().focus();
    await press("ArrowDown");
    await vi.waitFor(() => expect(document.activeElement).toBe(row("twitch")));
    await press("n");
    await press("o");
    await vi.waitFor(() => expect(document.activeElement).toBe(row("twitch-3")));
  });

  it("works from the keyboard, and gives focus back to the button", async () => {
    const { onSelect } = await mount([entry("twitch"), entry("kick")], "twitch");
    switcher().focus();
    await press("ArrowDown");
    await vi.waitFor(() => expect(document.activeElement).toBe(row("twitch")));
    await press("ArrowDown");
    expect(document.activeElement).toBe(row("kick"));
    await press("Enter");
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("kick");
    await vi.waitFor(() => expect(menu()).toBeNull());
    expect(document.activeElement).toBe(switcher());

    await press("ArrowDown");
    await vi.waitFor(() => expect(menu()).not.toBeNull());
    await press("Escape");
    await vi.waitFor(() => expect(menu()).toBeNull());
    expect(document.activeElement).toBe(switcher());
    expect(onSelect).toHaveBeenCalledOnce();
  });
});

describe("without an account to show", () => {
  it("does not open by itself once there is one again", async () => {
    const { render } = await mount([entry("twitch")], "twitch");
    await click(switcher());
    expect(menu()).not.toBeNull();
    await render([], undefined);
    await render([entry("twitch-2")], "twitch-2");
    expect(menu()).toBeNull();
  });

  it.each([false, true])("is the way to add the first one (collapsed: %s)", async (collapsed) => {
    const { onAdd } = await mount([], undefined, { collapsed });
    expect(switcher().getAttribute("aria-label")).toBe(text("accountAddFirst"));
    if (collapsed) expect(switcher().getAttribute("data-tooltip")).toBe(text("accountAddFirst"));
    else {
      expect(switcher().textContent).toContain(text("accountAddFirst"));
      expect(switcher().textContent).toContain(text("accountAddFirstHint"));
    }
    await click(switcher());
    expect(menu()).toBeNull();
    expect(page()).not.toBeNull();
    expect(onAdd).toHaveBeenCalledOnce();
  });

  it("still lists the others when nobody is signed in to the platform shown", async () => {
    await mount([entry("twitch", { needsUser: true })], "kick");
    expect(name(switcher())).toBe(text("accountAddFirst"));
    expect(mark()).not.toBeNull();
    await click(switcher());
    expect(rows()).toHaveLength(1);
  });

  it("waits for the list", async () => {
    await mount(undefined);
    expect(switcher().textContent).not.toContain(text("accountAddFirst"));
    await click(switcher());
    expect(menu()).toBeNull();
    expect(page()).toBeNull();
  });
});

describe("in the app", () => {
  const poll = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
  async function expanded(client = fixtureClient()) {
    localStorage.setItem("lurkloot.window.sidebar", "expanded");
    return mountApp(client);
  }

  it("lists every account with its status, and shows the one picked", async () => {
    await expanded();
    expect(name(switcher())).toBe("fixture_viewer");
    expect(switcher().textContent).toContain("Twitch · Farming");
    expect(mark()).not.toBeNull();
    await click(switcher());
    expect(rows().map((each) => each.getAttribute("data-account-option"))).toEqual([
      "twitch",
      "twitch-2",
      "kick",
    ]);
    expect(row("twitch-2").textContent).toContain(text("accountSignInAgain"));
    await click(row("twitch-2"));
    await vi.waitFor(() => expect(name(switcher())).toBe("fixture_alt"));
    // The one on screen says so itself.
    expect(mark()).toBeNull();
    expect(localStorage.getItem("lurkloot.app.popup:selectedAccount")).toBe('"twitch-2"');
  });

  it("never lists a stand-in as an account", async () => {
    resetFixture("onePerPlatform");
    await expanded();
    await click(switcher());
    expect(rows().map((each) => each.getAttribute("data-account-option"))).toEqual(["twitch"]);
  });

  it("opens the Accounts page to add the first account", async () => {
    resetFixture("none");
    const { container } = await expanded();
    expect(switcher().textContent).toContain(text("accountAddFirst"));
    await click(switcher());
    expect(container.querySelector("[data-accounts]")).not.toBeNull();
  });

  it("follows an account changed elsewhere", async () => {
    await expanded();
    await click(switcher());
    await fixtureClient().request("POST", "/v1/accounts/kick/messages", {
      type: "setAutomation",
      platform: "kick",
      enabled: false,
    });
    await poll();
    await vi.waitFor(() => expect(row("kick").textContent).toContain(text("pausedStatus")));
    await fixtureClient().request("DELETE", "/v1/accounts/kick");
    await poll();
    await vi.waitFor(() => expect(row("kick")).toBeNull());
  });

  it("keeps the list through a failed poll, and waits for one answer before the next", async () => {
    const client = fixtureClient();
    const { request } = client;
    let reads = 0;
    let answer: "now" | "fails" | "never" = "now";
    client.request = ((method: string, path: string, ...rest: unknown[]) => {
      if (path !== "/v1/accounts") return request(method as "GET", path, ...(rest as [unknown]));
      reads += 1;
      if (answer === "fails") return Promise.reject(new Error("no answer"));
      if (answer === "never") return new Promise(() => {});
      return request(method as "GET", path);
    }) as typeof request;
    await expanded(client);
    answer = "fails";
    await poll();
    expect(name(switcher())).toBe("fixture_viewer");
    answer = "never";
    await poll();
    const waiting = reads;
    await poll();
    await poll();
    expect(reads).toBe(waiting);
    unmountApp();
    await poll();
    expect(reads).toBe(waiting);
  });

  it("says at once that the account on screen was paused", async () => {
    const { container } = await expanded();
    await click(container.querySelector("[data-run-switch]"));
    await vi.waitFor(() => expect(switcher().textContent).toContain("Twitch · Paused"));
  });
});
