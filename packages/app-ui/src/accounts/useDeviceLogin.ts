import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "@lurkloot/ui";
import type { DeviceLoginView, SignInAnswer } from "@lurkloot/shared/controlPlane";
import type { Platform } from "@lurkloot/shared/models";
import { isControlPlaneError } from "../api";
import { type AuthApi, isDeviceLoginFinished, type SignInTarget } from "../auth";
import { describeAuthError, isUnknownAccount } from "../errors";
import type { Notice } from "./notices";

// How often a device login is read while it waits for approval.
export const DEVICE_LOGIN_POLL_MS = 2000;

/** `imported` says the sign-in came from a credentials file, which the user
 * should delete. */
export type OnDone = (result: SignInAnswer, imported: boolean) => void;

/** What to show of a sign-in that failed. Nothing for an account that is gone:
 * the newer list, asked for here, takes it off the page. */
export function useSignInFailure(
  api: AuthApi,
  { platform, accountId, options }: SignInTarget,
): (error: unknown) => Notice | undefined {
  const t = useT();
  const copies = options?.copySettingsFrom !== undefined;
  return useCallback(
    (error: unknown): Notice | undefined => {
      if (accountId !== undefined && isUnknownAccount(error)) {
        void api.accounts().catch(() => {});
        return undefined;
      }
      // The account to copy the settings from is gone, as the newer list says. It
      // has nothing to do with what was pasted.
      if (copies && isControlPlaneError(error) && error.code === "invalid_request") {
        void api.accounts().catch(() => {});
        return { tone: "error", text: t("appErrorGeneric", error.code) };
      }
      return { tone: "error", text: describeAuthError(error, t, platform) };
    },
    [accountId, api, copies, platform, t],
  );
}

export interface DeviceLogin {
  // The newest one, also once it has ended.
  login: DeviceLoginView | null;
  // It waits for approval.
  waiting: boolean;
  // It was started elsewhere, or before a reload, so with options nobody here knows.
  found: boolean;
  starting: boolean;
  cancelling: boolean;
  // Why it could not be started or cancelled.
  notice: Notice | undefined;
  start(): Promise<void>;
  // "approved" when it had succeeded by then, which its `OnDone` is told.
  cancel(): Promise<"cancelled" | "approved" | "failed">;
  // Forgets one that has ended.
  reset(): void;
}

/** The device login of a target: one started here, or the one `listed` that serve
 * has already. It is read until it ends. That can be seen by a poll, by the list
 * or by a cancel that came too late, and is told once, by whichever is first. */
export function useDeviceLogin({
  api,
  target,
  listed,
  onSubmit,
}: {
  api: AuthApi;
  target: SignInTarget;
  listed: DeviceLoginView | null;
  // Called for each login there is, started here or not. Its end goes to what this
  // returns, so that each is told from the others.
  onSubmit(): OnDone;
}): DeviceLogin {
  const { platform } = target;
  const [login, setLogin] = useState<DeviceLoginView | null>(null);
  const [found, setFound] = useState(false);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>();
  const failed = useSignInFailure(api, target);
  const latestOnSubmit = useRef(onSubmit);
  latestOnSubmit.current = onSubmit;
  // `login`, for what was answered since it was last drawn.
  const current = useRef<DeviceLoginView | null>(null);
  // When the newest login shown was started: the list may still have an older one,
  // or this one as waiting after it has ended.
  const newest = useRef<Partial<Record<Platform, number>>>({});
  // Bumped with each answer, so a poll sent before it cannot bring back an older
  // login.
  const pollGeneration = useRef(0);
  const finish = useRef<OnDone | undefined>(undefined);
  const startAnswer = useRef<Promise<DeviceLoginView | null> | undefined>(undefined);

  // Every answer comes through here. `submitted` is that of the login's own start.
  const take = useCallback(
    (next: DeviceLoginView | null, submitted?: OnDone) => {
      const known = next !== null && next.startedAt === current.current?.startedAt;
      // It was told already, and nothing follows its end.
      if (known && isDeviceLoginFinished(current.current)) return;
      pollGeneration.current += 1;
      current.current = next;
      setLogin(next);
      if (!next) return;
      if (!known) {
        newest.current[platform] = Date.parse(next.startedAt);
        finish.current = submitted ?? latestOnSubmit.current();
        setFound(submitted === undefined);
      }
      if (next.result) finish.current?.(next.result, false);
    },
    [platform],
  );

  // Before it is drawn, so that what does not go with a waiting login never shows.
  useLayoutEffect(() => {
    // The one in the list may be the one that is being started.
    if (!listed || starting) return;
    const follows = isDeviceLoginFinished(listed)
      ? listed.startedAt === current.current?.startedAt
      : Date.parse(listed.startedAt) > (newest.current[platform] ?? Number.NEGATIVE_INFINITY);
    if (follows) take(listed);
  }, [listed, platform, starting, take]);

  const waiting = !isDeviceLoginFinished(login);
  useEffect(() => {
    if (!waiting) return;
    let over = false;
    const interval = setInterval(() => {
      const generation = pollGeneration.current;
      void api.deviceLogin(target).then(
        ({ deviceLogin }) => {
          if (!over && generation === pollGeneration.current) take(deviceLogin);
        },
        // Only a missed poll, which the next one makes up for, unless the account
        // is gone.
        (error: unknown) => {
          if (!over && isUnknownAccount(error)) setNotice(failed(error));
        },
      );
    }, DEVICE_LOGIN_POLL_MS);
    return () => {
      over = true;
      clearInterval(interval);
    };
  }, [api, failed, take, target, waiting]);

  const start = async () => {
    setStarting(true);
    setNotice(undefined);
    const submitted = latestOnSubmit.current();
    const answering = api.startDeviceLogin(target).then(({ deviceLogin }) => deviceLogin);
    startAnswer.current = answering.catch(() => null);
    try {
      take(await answering, submitted);
    } catch (error) {
      setNotice(failed(error));
    } finally {
      startAnswer.current = undefined;
      setStarting(false);
    }
  };

  const cancel = async () => {
    setCancelling(true);
    setNotice(undefined);
    try {
      // The start may settle and clear its ref before the cancel response arrives.
      const pendingStart = startAnswer.current;
      let { deviceLogin } = await api.cancelDeviceLogin(target);
      // serve ends one that is being started, unless the cancel got there first.
      const started = await pendingStart;
      if (started && started.startedAt !== deviceLogin?.startedAt)
        ({ deviceLogin } = await api.cancelDeviceLogin(target));
      // serve may also answer with an older one, which is none of this.
      const { startedAt } = started ?? current.current ?? {};
      if (!deviceLogin || deviceLogin.startedAt !== startedAt) return "cancelled" as const;
      take(deviceLogin);
      return deviceLogin.result ? ("approved" as const) : ("cancelled" as const);
    } catch (error) {
      setNotice(failed(error));
      return "failed" as const;
    } finally {
      setCancelling(false);
    }
  };

  const reset = () => {
    current.current = null;
    setLogin(null);
    setFound(false);
    setNotice(undefined);
  };

  return { login, waiting, found, starting, cancelling, notice, start, cancel, reset };
}
