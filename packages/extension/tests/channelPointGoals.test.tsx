import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { applySettingsPatch, DEFAULT_SETTINGS } from "@lurkloot/shared/settings";
import { IdleWatchlistPanel } from "../../ui/src/idleWatchlist";

it("keeps positive Twitch goals only for listed logins, and clears them on replacement or removal", () => {
  const settings = applySettingsPatch(DEFAULT_SETTINGS, {
    platform: {
      twitch: {
        watchlistChannels: ["red", "blue", "green"],
        channelPointGoals: { "@RED": 500, blue: -1, green: 1.5, other: 42 },
      },
    },
  });
  expect(settings.platform.twitch.channelPointGoals).toEqual({ red: 500 });
  for (const twitch of [{ channelPointGoals: {} }, { watchlistChannels: [] }]) {
    expect(
      applySettingsPatch(settings, { platform: { twitch } }).platform.twitch.channelPointGoals,
    ).toEqual({});
  }
  const html = renderToStaticMarkup(
    <IdleWatchlistPanel
      platform="twitch"
      streamers={[{ id: "red", name: "Red", live: true, points: { kind: "balance", points: 500 } }]}
      pointGoals={{ red: 500 }}
      onPointGoalChange={() => {}}
      onChange={() => {}}
    />,
  );
  expect(html).toContain("channelPointGoalReached");
});

it("removes a Kick channel's goal without changing the same Twitch login", () => {
  const settings = applySettingsPatch(DEFAULT_SETTINGS, {
    platform: {
      twitch: { watchlistChannels: ["blue"], channelPointGoals: { blue: 300 } },
      kick: { watchlistChannels: ["blue"], channelPointGoals: { "@Blue": 800 } },
    },
  });
  expect(settings.platform.kick.channelPointGoals).toEqual({ blue: 800 });
  const next = applySettingsPatch(settings, { platform: { kick: { watchlistChannels: [] } } });
  expect(next.platform.kick.channelPointGoals).toEqual({});
  expect(next.platform.twitch.channelPointGoals).toEqual({ blue: 300 });
});

it("offers a goal only on a channel with points, and keeps a saved one editable", () => {
  const render = (streamer: { id: string; pointsOff?: boolean }, goals: Record<string, number>) =>
    renderToStaticMarkup(
      <IdleWatchlistPanel
        platform="twitch"
        streamers={[{ name: streamer.id, live: true, ...streamer }]}
        pointGoals={goals}
        onPointGoalChange={() => {}}
        onChange={() => {}}
      />,
    );
  const add = "data-channel-point-goal-add";
  const edit = "data-channel-point-goal-edit";
  expect(render({ id: "red" }, {})).toContain(add);
  expect(render({ id: "red", pointsOff: true }, {})).not.toContain(add);
  expect(render({ id: "red", pointsOff: true }, { red: 500 })).toContain(edit);
  // A login that names an inherited object property has no goal of its own.
  const inherited = render({ id: "constructor" }, {});
  expect(inherited).toContain(add);
  expect(inherited).not.toContain(edit);
});
