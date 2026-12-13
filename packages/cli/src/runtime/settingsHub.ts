import { isDeepStrictEqual } from "node:util";
import { type EngineSettings, type Platform, PLATFORMS } from "@lurkloot/shared/models";
import { overlaySettingsPatch, type SettingsPatch } from "@lurkloot/shared/settings";
import type { Logger } from "../logger";
import { CliSettingsStoreError, NESTED_KEYS } from "../settingsStore";
import type { SettingsStore } from "./run";

// One settings document shared by several engines, one per account.
// `platform.<p>` belongs to the engines of that platform; every other key is
// shared by all of them.
//
// Two queues keep it consistent. `write` runs one message at a time, with the
// adoptions that follow it. The document queue covers a single read or
// read-change-save of the store, and never waits for an engine. Views use only
// the second, so an engine can load and save from inside a `write` or `adopt`.
//
// Anything laid over the store, such as withNotificationEnvOverride, goes
// under the hub, not over a view: its own loads would move the view's baseline.
export interface SettingsHub {
  // The store one engine's controller is built on. It shows every other
  // platform switched off, and a save writes only what the engine changed.
  view(id: string, platform: Platform): SettingsStore;
  // Runs a message that may write settings, one at a time across engines, then
  // gives changed shared keys to every other registered engine. Also does so
  // when the message fails after saving. Must not be called from inside a
  // `send` or an `adopt`: it would wait for itself.
  write<T>(id: string, send: () => Promise<T>): Promise<T>;
  // `adopt` applies a patch to the engine, normally as a `saveSettings`
  // message. The engine's view shows the old values until it does, since the
  // controller works out its reactions by comparing the patch with them.
  register(id: string, adopt: (patch: SettingsPatch) => Promise<void>): () => void;
}

type Fields = Record<string, unknown>;

function isRecord(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function changedFields(from: Fields, to: Fields): Fields {
  return Object.fromEntries(
    Object.entries(to).filter(([key, value]) => !isDeepStrictEqual(value, from[key])),
  );
}

// The patch that turns `from` into `to`, in the shape overlaySettingsPatch
// takes: whole values, except for the blocks it layers group by group.
function settingsChanges(from: EngineSettings, to: EngineSettings): SettingsPatch {
  const before = from as unknown as Fields;
  const patch = changedFields(before, to as unknown as Fields);
  for (const block of NESTED_KEYS) {
    const groups = patch[block];
    const oldGroups = before[block];
    if (!isRecord(groups) || !isRecord(oldGroups)) continue;
    patch[block] = Object.fromEntries(
      Object.entries(changedFields(oldGroups, groups)).map(([group, value]) => {
        const old = oldGroups[group];
        return [group, isRecord(value) && isRecord(old) ? changedFields(old, value) : value];
      }),
    );
  }
  return patch as SettingsPatch;
}

function sharedChanges(from: EngineSettings, to: EngineSettings): SettingsPatch {
  const { platform: _, ...shared } = settingsChanges(from, to);
  return shared;
}

function withOnlyPlatform(settings: EngineSettings, platform: Platform): EngineSettings {
  const shown = structuredClone(settings);
  for (const other of PLATFORMS) {
    if (other !== platform) shown.platform[other].enabled = false;
  }
  return shown;
}

// What went wrong without the error's message, which may quote a value.
function describeFailure(error: unknown): string {
  if (error instanceof CliSettingsStoreError) return `${error.name} ${error.code}`;
  return error instanceof Error ? error.name : "unknown error";
}

function createQueue(): <T>(operation: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (operation) => {
    const run = last.then(operation);
    last = run.catch(() => undefined);
    return run;
  };
}

export function createSettingsHub(store: SettingsStore, logger: Logger): SettingsHub {
  const inWriteOrder = createQueue();
  const withDocument = createQueue();
  const adopters = new Map<string, (patch: SettingsPatch) => Promise<void>>();
  // Per engine, the old values of shared keys it has not adopted yet. Only the
  // engine of the message in progress creates them, and they end with that
  // message's adoptions.
  const held = new Map<string, SettingsPatch>();
  // The engine whose message is running; undefined while the others adopt.
  let writer: string | undefined;

  const shownTo = (id: string, stored: EngineSettings): EngineSettings =>
    overlaySettingsPatch(stored, held.get(id) ?? {});

  function hold(id: string, stored: EngineSettings, shown: EngineSettings): void {
    const old = sharedChanges(stored, shown);
    if (Object.keys(old).length > 0) held.set(id, old);
    else held.delete(id);
  }

  async function adoptHeld(id: string, adopt: (patch: SettingsPatch) => Promise<void>) {
    if (!held.has(id)) return;
    let keys = "";
    try {
      const stored = await withDocument(() => store.load());
      const patch = structuredClone(sharedChanges(shownTo(id, stored), stored));
      keys = Object.keys(patch).join(", ");
      if (keys) await adopt(patch);
    } catch (error) {
      logger.warn(
        `Could not apply changed settings${keys ? ` (${keys})` : ""} to account ${id}: ${describeFailure(error)}`,
        "settings",
      );
    } finally {
      held.delete(id);
    }
  }

  function view(id: string, platform: Platform): SettingsStore {
    const others = PLATFORMS.filter((other) => other !== platform);
    // What the engine started from, to tell its changes from values that
    // moved since: the settings it patched, or else those it last loaded.
    const patchedFrom = new WeakMap<EngineSettings, EngineSettings>();
    let lastSeen: EngineSettings | undefined;
    const { applyPatch } = store;

    return {
      load: () =>
        withDocument(async () => {
          lastSeen = withOnlyPlatform(shownTo(id, await store.load()), platform);
          return structuredClone(lastSeen);
        }),
      save: (settings) => {
        const base = patchedFrom.get(settings) ?? lastSeen;
        const sent = structuredClone(settings);
        return withDocument(async () => {
          const previous = await store.load();
          const changes = settingsChanges(base ?? shownTo(id, previous), sent);
          if (changes.platform) for (const other of others) delete changes.platform[other];
          const next = overlaySettingsPatch(previous, changes);
          await store.save(next);
          lastSeen = sent;
          // The engine knows what it just saved. Values held for it that this
          // save did not touch stay held.
          hold(id, next, overlaySettingsPatch(shownTo(id, previous), changes));
          if (writer !== id) return;
          for (const other of adopters.keys()) {
            if (other !== id) hold(other, next, shownTo(other, previous));
          }
        });
      },
      ...(applyPatch
        ? {
            applyPatch: (current: EngineSettings, patch: SettingsPatch) => {
              const refused = others.filter((other) => patch.platform?.[other] !== undefined);
              if (refused.length > 0) {
                const paths = refused.map((other) => `platform.${other}`);
                throw new CliSettingsStoreError(
                  "unrepresentable",
                  `${paths.join(", ")} cannot be changed through account ${id}`,
                  paths,
                );
              }
              const result = withOnlyPlatform(applyPatch.call(store, current, patch), platform);
              patchedFrom.set(result, structuredClone(current));
              return result;
            },
          }
        : {}),
    };
  }

  return {
    view,
    write: (id, send) =>
      inWriteOrder(async () => {
        writer = id;
        try {
          return await send();
        } finally {
          writer = undefined;
          await Promise.all(
            [...adopters].map(([other, adopt]) =>
              other === id ? undefined : adoptHeld(other, adopt),
            ),
          );
        }
      }),
    register(id, adopt) {
      adopters.set(id, adopt);
      return () => {
        if (adopters.get(id) !== adopt) return;
        adopters.delete(id);
        held.delete(id);
      };
    },
  };
}
