import { vi } from "vitest";
import type { ControlPlaneClient } from "../src/api";
import { ControlPlaneError } from "../src/api";
import { handleFixtureRequest } from "../fixture/controlPlane";

/** Freezes an answer and all in it. The real client can return the same object for
 * the next poll (api.ts), so a test fails when the app writes to one. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

/** A client answered by the dev fixture, which follows serve's shapes and
 * error codes, so tests run the app against a control plane without a CLI. */
export function fixtureClient(): ControlPlaneClient & {
  calls: Array<{ method: string; path: string; body?: unknown }>;
} {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  return {
    calls,
    request: vi.fn(async <T>(method: string, path: string, body?: unknown) => {
      calls.push({ method, path, ...(body === undefined ? {} : { body }) });
      const answer = await handleFixtureRequest(method, path, body);
      if (answer.status >= 400) {
        const error = (
          answer.body as {
            error: { code: string; message: string; paths?: string[]; login?: string };
          }
        ).error;
        throw new ControlPlaneError(
          answer.status,
          error.code,
          error.message,
          error.paths,
          error.login,
        );
      }
      return deepFreeze(structuredClone(answer.body)) as T;
    }) as ControlPlaneClient["request"],
  };
}
