import { isDeepStrictEqual } from "node:util";
import { withAbortSignal, withTimeout } from "@lurkloot/core/abort";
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
// No engine can keep the first queue: a message or an adoption holds it for at
// most SETTINGS_TURN_MS, and not at all once its engine unregisters.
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
  // `send` or an `adopt`: it would wait for itself. A message that outlasts its
  // turn is still answered, but what it saves from then on counts as a change
  // made directly in the store, which other engines see at their next load.
  //
  // `tick` is for a message that has its engine tick once it is saved: unless
  // it fails, the other engines adopt with `tick` too, even those with nothing
  // to adopt.
  write<T>(id: string, send: () => Promise<T>, options?: { tick?: boolean }): Promise<T>;
  // `adopt` applies a patch to the engine, normally as a `saveSettings`
  // message. The engine's view shows the old values until it does, since the
  // controller works out its reactions by comparing the patch with them. A
  // patch not applied within the turn is refused afterwards, because the store
  // may have moved on. With `tick` the engine is to tick as well, for the
  // reason that patch gives, which may be empty. What the patch holds is in the
  // store already, so saving it writes none of it: the store may have moved on
  // here too. Unregister an engine as soon as it stops.
  register(id: string, adopt: (patch: SettingsPatch, tick: boolean) => Promise<void>): () => void;
}

export const SETTINGS_TURN_MS = 10_000;

interface Adopter {
  adopt(patch: SettingsPatch, tick: boolean): Promise<void>;
  gone: AbortController;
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
  const adopters = new Map<string, Adopter>();
  // Patches whose adoption ran out of time.
  const expired = new WeakSet<SettingsPatch>();
  // The patches given to engines to adopt, and the settings made with them.
  const adoptions = new WeakSet<SettingsPatch | EngineSettings>();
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

  // Waits for an engine's work, settled either way, no longer than its turn and
  // not once the engine is gone. Returns whether the work settled.
  async function turnOf(work: Promise<unknown>, gone: AbortSignal | undefined): Promise<boolean> {
    const settled = work.then(
      () => true,
      () => true,
    );
    try {
      return (await withTimeout(withAbortSignal(settled, gone), SETTINGS_TURN_MS)) ?? false;
    } catch {
      return false;
    }
  }

  async function adoptHeld(id: string, { adopt, gone }: Adopter, tick: boolean) {
    if (!tick && !held.has(id)) return;
    let keys = "";
    try {
      const stored = await withDocument(() => store.load());
      const patch = structuredClone(sharedChanges(shownTo(id, stored), stored));
      keys = Object.keys(patch).join(", ");
      if (!tick && !keys) return;
      adoptions.add(patch);
      const adoption = (async () => adopt(patch, tick))();
      if (await turnOf(adoption, gone.signal)) await adoption;
      else {
        expired.add(patch);
        if (!gone.signal.aborted) throw new DOMException("Took too long", "TimeoutError");
      }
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
          const adopted = adoptions.has(settings);
          // An adoption alone has nothing to write.
          if (!adopted || !isDeepStrictEqual(next, previous)) await store.save(next);
          lastSeen = sent;
          // The engine knows what it just saved or adopted. Values held for it
          // that this save did not touch stay held.
          hold(id, next, adopted ? next : overlaySettingsPatch(shownTo(id, previous), changes));
          if (writer !== id) return;
          for (const other of adopters.keys()) {
            if (other !== id) hold(other, next, shownTo(other, previous));
          }
        });
      },
      ...(applyPatch
        ? {
            applyPatch: (current: EngineSettings, patch: SettingsPatch) => {
              if (expired.has(patch)) throw new Error("This settings change came too late");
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
              if (adoptions.has(patch)) adoptions.add(result);
              // What the engine adopts is no change of its own.
              patchedFrom.set(result, structuredClone(adoptions.has(patch) ? result : current));
              return result;
            },
          }
        : {}),
    };
  }

  return {
    view,
    async write<T>(id: string, send: () => Promise<T>, { tick = false } = {}) {
      let message!: Promise<T>;
      await inWriteOrder(async () => {
        const gone = adopters.get(id)?.gone.signal;
        writer = id;
        message = (async () => send())();
        let failed = false;
        message.catch(() => {
          failed = true;
        });
        const settled = await turnOf(message, gone);
        writer = undefined;
        if (!settled && !gone?.aborted) {
          logger.warn(`Account ${id} is slow to apply a settings change`, "settings");
        }
        await Promise.all(
          [...adopters].map(([other, adopter]) =>
            other === id ? undefined : adoptHeld(other, adopter, tick && !failed),
          ),
        );
      });
      return message;
    },
    register(id, adopt) {
      const adopter = { adopt, gone: new AbortController() };
      adopters.set(id, adopter);
      return () => {
        adopter.gone.abort();
        if (adopters.get(id) !== adopter) return;
        adopters.delete(id);
        held.delete(id);
      };
    },
  };
}
