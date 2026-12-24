// The application version is declared only in the repository root manifest,
// as for the extension (wxt.config.ts). esbuild inlines it into the bundle.
import rootManifest from "../../../package.json" with { type: "json" };

export const CLI_VERSION: string = rootManifest.version;

const VERSION = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i;

function parseVersion(version: string) {
  const match = VERSION.exec(version);
  if (!match) return undefined;
  const numbers = match.slice(1, 4).map(Number);
  // 0.0.0 stands for a build that is no version at all.
  return numbers.some((part) => part > 0)
    ? { numbers, prerelease: match[4] !== undefined }
    : undefined;
}

/** Whether a build has a version that can be compared with a release. */
export function isReleaseVersion(version: string): boolean {
  return parseVersion(version) !== undefined;
}

/** The version of a stable release's tag, `v2.0.0`. The tag comes from the
 * network and ends up in a link and in the log, so anything else is nothing. */
export function releaseOfTag(tag: unknown): string | undefined {
  return typeof tag === "string"
    ? /^v((?:(?:0|[1-9]\d{0,5})\.){2}(?:0|[1-9]\d{0,5}))$/.exec(tag)?.[1]
    : undefined;
}

/** Whether the stable `release` comes after `current`, which can be a
 * pre-release: 2.0.0 comes after 2.0.0-rc.1, and 1.25.0 does not. */
export function isNewerRelease(release: string, current: string): boolean {
  const next = parseVersion(release);
  const now = parseVersion(current);
  if (!next || !now) return false;
  const differs = next.numbers.findIndex((part, index) => part !== now.numbers[index]);
  return differs === -1 ? now.prerelease : next.numbers[differs]! > now.numbers[differs]!;
}
