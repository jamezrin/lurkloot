import { isWatchStreakHistorySort } from "@lurkloot/shared/watchStreakHistory";
import { LOCALE_OPTIONS } from "@lurkloot/shared/i18n";
import { PLATFORMS } from "@lurkloot/shared/models";
import { POPUP_SCALES, type UiPreferences } from "@lurkloot/shared/preferences";
import { asRecord, isRecord } from "@lurkloot/shared/records";
import { WATCH_STREAK_SORTS } from "@lurkloot/shared/watchStreaks";
import { isAccountId } from "../accountRegistry";
import type { DocumentStore } from "../runtimeStorage";
import { releaseOfTag } from "../version";
import { type ControlPlaneRoute, RequestError } from "./controlPlane";

const version = 1;
const validators: Record<keyof UiPreferences, (value: unknown) => boolean> = {
  language: (value) => LOCALE_OPTIONS.some(({ value: locale }) => locale === value),
  sidebar: (value) => value === "expanded" || value === "collapsed",
  platform: (value) => PLATFORMS.some((platform) => platform === value),
  // Not that there is such an account: it can be removed later all the same.
  account: (value) => typeof value === "string" && isAccountId(value),
  watchStreakView: (value) =>
    isRecord(value)
    && Object.entries(value).every(([key, field]) =>
      key === "followedOnly"
        ? typeof field === "boolean"
        : key === "sort" && WATCH_STREAK_SORTS.some((sort) => sort === field),
    ),
  appearance: (value) =>
    isRecord(value)
    && Object.entries(value).every(([key, field]) =>
      key === "mode"
        ? field === "system" || field === "dark" || field === "light"
        : key === "popupScale"
          ? POPUP_SCALES.some((scale) => scale === field)
          : (key === "light" || key === "dark")
            && typeof field === "string"
            && /^[a-z0-9-]{1,100}$/.test(field),
    ),
  watchStreakHistorySort: isWatchStreakHistorySort,
  collapsedSections: (value) =>
    isRecord(value)
    && Object.entries(value).every(
      ([key, field]) => /^[a-zA-Z0-9.-]{1,128}$/.test(key) && typeof field === "boolean",
    ),
  platformSwitch: (value) => typeof value === "boolean",
  dismissedUpdate: (value) => typeof value === "string" && releaseOfTag(`v${value}`) !== undefined,
};

function valid(key: string, value: unknown): boolean {
  return (
    Object.hasOwn(validators, key)
    && validators[key as keyof UiPreferences](value)
    && JSON.stringify(value).length <= 16384
  );
}

// Objects a write merges into rather than replaces, field by field.
const MERGED = ["appearance", "collapsedSections", "watchStreakView"] as const;

export function preferenceRoutes(store: DocumentStore): ControlPlaneRoute[] {
  const path = "/v1/preferences";
  let pending = Promise.resolve();
  async function read(): Promise<Record<string, unknown>> {
    const data = asRecord((await store.read())?.value) ?? {};
    if (data.version !== undefined && data.version !== version)
      throw new Error("Unsupported UI preferences version");
    return data;
  }
  function visible(data: Record<string, unknown>): UiPreferences {
    const fields = { ...data };
    for (const key of MERGED) {
      const object = asRecord(data[key]);
      if (object)
        fields[key] = Object.fromEntries(
          Object.entries(object).filter(([field, value]) => validators[key]({ [field]: value })),
        );
    }
    return Object.fromEntries(Object.entries(fields).filter(([key, value]) => valid(key, value)));
  }
  return [
    {
      path,
      method: "GET",
      async handle() {
        await pending;
        return { body: visible(await read()) };
      },
    },
    {
      path,
      method: "POST",
      async handle(body) {
        const invalid = () => new RequestError(400, "invalid_message", "Invalid UI preferences");
        if (!isRecord(body) || !Object.entries(body).every(([key, value]) => valid(key, value)))
          throw invalid();
        // One queue per server. Preserve unknown disk keys across downgrades.
        const write = pending.then(async () => {
          const prior = await read();
          const next: Record<string, unknown> = { ...prior, ...body, version };
          for (const key of MERGED) {
            if (!isRecord(body[key])) continue;
            const merged = { ...asRecord(prior[key]), ...body[key] };
            next[key] = merged;
            if (JSON.stringify(merged).length > 16384) throw invalid();
          }
          await store.write(next);
          return visible(next);
        });
        pending = write.then(
          () => {},
          () => {},
        );
        return { body: await write };
      },
    },
  ];
}
