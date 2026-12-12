import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// Which way the engine and the platforms depend on each other (#1235). Type
// imports count too: a contract the engine needs is declared in core/, not
// borrowed from the platform that implements it.
const coreSrc = resolve(import.meta.dirname, "../../core/src");

interface Dependency {
  from: string;
  to: string;
}

function dependencies(): Dependency[] {
  return readdirSync(coreSrc, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts"))
    .flatMap((name) => {
      const file = join(coreSrc, name);
      const source = readFileSync(file, "utf8");
      return [...source.matchAll(/\b(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)].map(
        ([, specifier]) => ({
          from: name.replaceAll("\\", "/"),
          to: relative(coreSrc, resolve(dirname(file), specifier!)).replaceAll("\\", "/"),
        }),
      );
    });
}

const all = dependencies();
const under = (path: string, ...dirs: string[]) =>
  dirs.some((dir) => path === dir || path.startsWith(`${dir}/`));
const offenders = (broken: (dependency: Dependency) => boolean) =>
  all.filter(broken).map(({ from, to }) => `${from} -> ${to}`);

describe("engine and platform dependencies", () => {
  it("reads the imports it checks", () => {
    expect(all).toContainEqual({ from: "core/scheduler.ts", to: "platforms/adapter" });
    expect(all).toContainEqual({ from: "platforms/twitch/index.ts", to: "core/fetchError" });
  });

  it("reaches a platform from the engine only through its seams", () => {
    expect(
      offenders(
        ({ from, to }) =>
          !under(from, "platforms", "extensions")
          && under(to, "platforms")
          && to !== "platforms/adapter"
          && to !== "platforms/channelUrl",
      ),
    ).toEqual([]);
  });

  it("keeps the engine's decisions out of the platforms", () => {
    expect(
      offenders(
        ({ from, to }) =>
          under(from, "platforms")
          && (under(to, "background", "notifications", "core/scheduler", "core/tabRegistry")
            || under(to, "extensions")),
      ),
    ).toEqual([]);
  });

  it("keeps the platforms apart from each other", () => {
    expect(
      offenders(
        ({ from, to }) =>
          (under(from, "platforms/twitch") && under(to, "platforms/kick"))
          || (under(from, "platforms/kick") && under(to, "platforms/twitch")),
      ),
    ).toEqual([]);
    // What both share knows neither; channelUrl.ts is the one map over them.
    expect(
      offenders(
        ({ from, to }) =>
          /^platforms\/[^/]+\.ts$/.test(from)
          && from !== "platforms/channelUrl.ts"
          && under(to, "platforms/twitch", "platforms/kick"),
      ),
    ).toEqual([]);
    expect(
      offenders(({ from, to }) => under(from, "extensions") && under(to, "platforms/kick")),
    ).toEqual([]);
  });

  it("keeps each platform's hosts out of the shared transport", () => {
    expect(readFileSync(join(coreSrc, "core/transport.ts"), "utf8")).not.toMatch(
      /kick\.com|twitch\.tv/,
    );
  });
});
