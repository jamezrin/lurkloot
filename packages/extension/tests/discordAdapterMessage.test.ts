import { describe, expect, it } from "vitest";
import { buildDiscordWebhookMessage } from "@lurkloot/core/notifications/discord";
import type { EngineNotification } from "@lurkloot/core/notifications/types";

const ENDS_AT = "2026-12-20T18:00:00.000Z";
const ENDS_UNIX = Date.parse(ENDS_AT) / 1000;

function texts(message: ReturnType<typeof buildDiscordWebhookMessage>): string[] {
  const out: string[] = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    if (record.type === 10 && typeof record.content === "string") out.push(record.content);
    for (const value of Object.values(record)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") visit(value);
    }
  };
  message.components.forEach(visit);
  return out;
}

const claimed: EngineNotification = {
  type: "reward_claimed",
  title: "Reward claimed",
  message: "Golden Hat from Winter Drops",
  platform: "twitch",
  gameName: "Some Game",
  rewardName: "Golden Hat",
  imageUrl: "https://static-cdn.jtvnw.net/hat.png",
  ends: { at: ENDS_AT, label: "Ends $1" },
};

describe("buildDiscordWebhookMessage", () => {
  it("escapes the account name on the small line without changing the reward", () => {
    const named = buildDiscordWebhookMessage({ ...claimed, accountName: "nightowl_alt" });
    expect(texts(named)).toEqual([
      "### Twitch Reward claimed",
      "Golden Hat from Winter Drops",
      `-# nightowl\\_alt · Some Game · Ends <t:${ENDS_UNIX}:R>`,
    ]);
    expect(texts(buildDiscordWebhookMessage({ ...claimed, accountName: "  " }))).toEqual(
      texts(buildDiscordWebhookMessage(claimed)),
    );
  });

  it("builds one container: platform heading, text and details beside the image", () => {
    expect(buildDiscordWebhookMessage(claimed)).toEqual({
      flags: 32768,
      allowed_mentions: { parse: [] },
      components: [
        {
          type: 17,
          accent_color: 0x9146ff,
          components: [
            {
              type: 9,
              components: [
                { type: 10, content: "### Twitch Reward claimed" },
                { type: 10, content: "Golden Hat from Winter Drops" },
                { type: 10, content: `-# Some Game · Ends <t:${ENDS_UNIX}:R>` },
              ],
              accessory: {
                type: 11,
                media: { url: "https://static-cdn.jtvnw.net/hat.png" },
                description: "Golden Hat · Some Game",
              },
            },
          ],
        },
      ],
    });
  });

  it("never sets content, embeds, components that act, or a sender override", () => {
    const message = buildDiscordWebhookMessage(claimed) as unknown as Record<string, unknown>;
    expect(Object.keys(message).sort()).toEqual(["allowed_mentions", "components", "flags"]);
    expect(JSON.stringify(message)).not.toMatch(/"type":(2|3|5|6|7|8)\b/);
  });

  it("puts the text straight in the container when there is no image or detail", () => {
    const message = buildDiscordWebhookMessage({
      type: "no_drops_left",
      title: "No drops left",
      message: "Kick has no eligible drops to farm.",
      platform: "kick",
    });
    const [container] = message.components;
    expect(container.accent_color).toBe(0x53fc18);
    expect(container.components).toEqual([
      { type: 10, content: "### Kick No drops left" },
      { type: 10, content: "Kick has no eligible drops to farm\\." },
    ]);
  });

  it("colors by platform, whatever the kind", () => {
    const color = (kind: EngineNotification["type"], platform?: "twitch" | "kick") =>
      buildDiscordWebhookMessage({ type: kind, title: "t", message: "m", platform }).components[0]
        .accent_color;
    for (const kind of ["reward_earned", "reward_claimed", "challenge_reward", "no_drops_left"])
      expect([color(kind as never, "twitch"), color(kind as never, "kick")]).toEqual([
        0x9146ff, 0x53fc18,
      ]);
    expect(color("test")).toBe(0x5865f2);
  });

  it("heads a test message with its title alone", () => {
    expect(
      texts(buildDiscordWebhookMessage({ type: "test", title: "Test", message: "Hi" })),
    ).toEqual(["### Test", "Hi"]);
  });

  it("names the drop and the game in the image's alt text, unescaped", () => {
    const alt = (patch: Partial<EngineNotification>) => {
      const [section] = buildDiscordWebhookMessage({ ...claimed, ...patch }).components[0]
        .components;
      return section.type === 9 ? section.accessory.description : undefined;
    };
    expect(alt({ rewardName: "**Hat**", gameName: "Game: Two" })).toBe("**Hat** · Game: Two");
    expect(alt({ rewardName: undefined })).toBe("Some Game");
    expect(alt({ gameName: undefined })).toBe("Golden Hat");
    expect(alt({ rewardName: undefined, gameName: undefined })).toBeUndefined();
  });

  it("shows the label a campaign that ended gets, and skips an unreadable end", () => {
    const ended = buildDiscordWebhookMessage({
      ...claimed,
      ends: { at: ENDS_AT, label: "Ended $1" },
    });
    expect(texts(ended)[2]).toBe(`-# Some Game · Ended <t:${ENDS_UNIX}:R>`);
    for (const ends of [
      { at: "not a date", label: "Ends $1" },
      { at: ENDS_AT, label: "Ends soon" },
      { at: ENDS_AT, label: "$1 $1" },
    ])
      expect(texts(buildDiscordWebhookMessage({ ...claimed, ends }))[2]).toBe("-# Some Game");
    expect(texts(buildDiscordWebhookMessage({ ...claimed, gameName: undefined }))[2]).toBe(
      `-# Ends <t:${ENDS_UNIX}:R>`,
    );
  });

  it("escapes names so they cannot ping, format or link", () => {
    const message = buildDiscordWebhookMessage({
      ...claimed,
      title: "@everyone **bold**",
      message: "<@123> [click](https://evil.example) `code` ||spoiler|| # heading\n> quote",
      gameName: "<t:0:R> @here",
      ends: { at: ENDS_AT, label: "**$1** <@1>" },
    });
    const [heading, body, details] = texts(message);
    expect(heading).toBe("### Twitch \\@everyone \\*\\*bold\\*\\*");
    expect(body).toBe(
      "\\<\\@123\\> \\[click\\]\\(https\\:\\/\\/evil\\.example\\) \\`code\\` \\|\\|spoiler\\|\\| \\# heading \\> quote",
    );
    expect(details).toBe(`-# \\<t\\:0\\:R\\> \\@here · \\*\\*<t:${ENDS_UNIX}:R>\\*\\* \\<\\@1\\>`);
    expect(message.allowed_mentions).toEqual({ parse: [] });
  });

  it("clamps long names by code point", () => {
    const message = buildDiscordWebhookMessage({
      ...claimed,
      title: "🎁".repeat(500),
      message: "a".repeat(5000),
      gameName: "g".repeat(500),
    });
    const [heading, body, details] = texts(message);
    const title = heading.slice("### Twitch ".length);
    expect(Array.from(title)).toHaveLength(200);
    expect(title.endsWith("…")).toBe(true);
    expect(body).toHaveLength(1000);
    expect(details).toContain(`${"g".repeat(99)}…`);
    expect(texts(message).join("").length).toBeLessThan(4000);
  });

  it.each([
    ["http://static-cdn.jtvnw.net/hat.png"],
    ["javascript:alert(1)"],
    ["https://example.com/a(b).png"],
    ["https://example.com/a>b.png"],
    [`https://example.com/${"a".repeat(600)}.png`],
    ["https://user:pass@example.com/hat.png"],
  ])("drops an unsafe image: %s", (imageUrl) => {
    const message = buildDiscordWebhookMessage({ ...claimed, imageUrl });
    expect(message.components[0].components[0]).toEqual({
      type: 10,
      content: "### Twitch Reward claimed",
    });
  });
});
