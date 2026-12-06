import { describe, expect, it } from "vitest";
import { buildDiscordWebhookMessage, type EngineNotification } from "@lurkloot/core/discordWebhook";

const NOW = Date.parse("2026-12-06T12:00:00Z");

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

const earned: EngineNotification = {
  kind: "reward_earned",
  title: "Reward earned",
  message: "Golden Hat from Winter Drops",
  platform: "twitch",
  gameName: "Some Game",
  imageUrl: "https://static-cdn.jtvnw.net/hat.png",
  url: "https://www.twitch.tv/drops/campaigns?dropID=abc",
};

describe("buildDiscordWebhookMessage", () => {
  it("builds a Components V2 container with an image section and a footer", () => {
    expect(buildDiscordWebhookMessage(earned, NOW)).toEqual({
      flags: 32768,
      allowed_mentions: { parse: [] },
      components: [
        {
          type: 17,
          accent_color: 5763719,
          components: [
            {
              type: 9,
              components: [
                { type: 10, content: "### Reward earned\nGolden Hat from Winter Drops" },
              ],
              accessory: { type: 11, media: { url: "https://static-cdn.jtvnw.net/hat.png" } },
            },
            { type: 14, divider: true, spacing: 1 },
            {
              type: 10,
              content: `-# [Twitch](<https://www.twitch.tv/drops/campaigns?dropID=abc>) · Some Game · <t:${NOW / 1000}:R>`,
            },
          ],
        },
      ],
    });
  });

  it("never sets content, embeds, components that act, or a sender override", () => {
    const message = buildDiscordWebhookMessage(earned, NOW) as unknown as Record<string, unknown>;
    expect(Object.keys(message).sort()).toEqual(["allowed_mentions", "components", "flags"]);
    expect(JSON.stringify(message)).not.toMatch(/"type":(2|3|5|6|7|8)\b/);
  });

  it("collapses the section to text when there is no image", () => {
    const message = buildDiscordWebhookMessage(
      {
        kind: "no_drops_left",
        title: "No drops left",
        message: "Kick has no eligible drops to farm.",
        platform: "kick",
      },
      NOW,
    );
    const [container] = message.components;
    expect(container.accent_color).toBe(0x99aab5);
    expect(container.components[0]).toEqual({
      type: 10,
      content: "### No drops left\nKick has no eligible drops to farm\\.",
    });
    expect(texts(message)[1]).toBe(`-# Kick · <t:${NOW / 1000}:R>`);
  });

  it("colors by kind, not by platform", () => {
    const color = (kind: EngineNotification["kind"], platform?: "twitch" | "kick") =>
      buildDiscordWebhookMessage({ kind, title: "t", message: "m", platform }, NOW).components[0]
        .accent_color;
    expect(color("reward_earned", "twitch")).toBe(color("reward_earned", "kick"));
    expect(color("reward_claimed")).toBe(color("reward_earned"));
    expect(
      new Set(
        ["reward_earned", "challenge_reward", "no_drops_left", "test"].map((k) =>
          color(k as never),
        ),
      ).size,
    ).toBe(4);
  });

  it("signs a test message as Lurkloot", () => {
    const message = buildDiscordWebhookMessage(
      { kind: "test", title: "Test", message: "Hello" },
      NOW,
    );
    expect(texts(message)[1]).toBe(`-# Lurkloot · <t:${NOW / 1000}:R>`);
  });

  it("escapes names so they cannot ping, format or link", () => {
    const message = buildDiscordWebhookMessage(
      {
        ...earned,
        title: "@everyone **bold**",
        message: "<@123> [click](https://evil.example) `code` ||spoiler|| # heading\n> quote",
        gameName: "<t:0:R> @here",
      },
      NOW,
    );
    const [heading, footer] = texts(message);
    expect(heading).toBe(
      "### \\@everyone \\*\\*bold\\*\\*\n\\<\\@123\\> \\[click\\]\\(https\\:\\/\\/evil\\.example\\) \\`code\\` \\|\\|spoiler\\|\\| \\# heading \\> quote",
    );
    expect(footer).toContain("\\<t\\:0\\:R\\> \\@here");
    expect(message.allowed_mentions).toEqual({ parse: [] });
  });

  it("clamps long names by code point", () => {
    const message = buildDiscordWebhookMessage(
      { ...earned, title: "🎁".repeat(500), message: "a".repeat(5000), gameName: "g".repeat(500) },
      NOW,
    );
    const [heading, footer] = texts(message);
    const [title, body] = heading.slice("### ".length).split("\n");
    expect(Array.from(title)).toHaveLength(200);
    expect(title.endsWith("…")).toBe(true);
    expect(body).toHaveLength(1000);
    expect(footer).toContain(`${"g".repeat(99)}…`);
    expect(texts(message).join("").length).toBeLessThan(4000);
  });

  it.each([
    ["http://static-cdn.jtvnw.net/hat.png"],
    ["javascript:alert(1)"],
    ["https://example.com/a(b).png"],
    ["https://example.com/a>b.png"],
    [`https://example.com/${"a".repeat(600)}.png`],
    ["https://user:pass@example.com/hat.png"],
  ])("drops an unsafe link or image: %s", (url) => {
    const message = buildDiscordWebhookMessage({ ...earned, imageUrl: url, url }, NOW);
    expect(message.components[0].components[0]).toMatchObject({ type: 10 });
    expect(texts(message)[1]).toBe(`-# Twitch · Some Game · <t:${NOW / 1000}:R>`);
  });
});
