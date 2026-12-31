import {
  PLATFORMS,
  type Platform,
  type PlatformAuthHealth,
  type PlatformAuthMessageKey,
  type PlatformAuthReasonCode,
  type PlatformAuthStatus,
  type PlatformProblemAlerts,
  type SchedulerState,
} from "@lurkloot/shared/models";
import { normalizeCriticalHealth } from "@lurkloot/shared/criticalHealth";
import { isRecord } from "@lurkloot/shared/records";
import { currentReasonCode } from "@lurkloot/shared/events";
import { normalizeWatchStreakState } from "./watchStreaks";
import { normalizeSecondChannels } from "./secondChannel";
import { normalizeRemovedCampaigns } from "./removedCampaigns";
import { normalizeCampaignAccounts, normalizeCampaignHistory } from "./campaignHistory";
import { normalizeCampaignHolds } from "./campaignHolds";
import { normalizeObtainedRewardTimes } from "./obtainedRewards";
import { normalizeRewardCodes } from "./rewardCodes";
import { normalizeStoredCampaigns } from "./storedCampaigns";

const AUTH_STATUSES = new Set<PlatformAuthStatus>([
  "checking",
  "healthy",
  "missing_credentials",
  "invalid_credentials",
  "blocked",
  "unavailable",
]);

const AUTH_REASONS: Record<PlatformAuthStatus, readonly PlatformAuthReasonCode[]> = {
  checking: [],
  healthy: [],
  missing_credentials: ["credentials_missing"],
  invalid_credentials: ["credentials_rejected"],
  blocked: ["security_policy_blocked"],
  unavailable: [
    "credential_lookup_failed",
    "platform_unavailable",
    "request_challenged",
    "network_unavailable",
  ],
};

const AUTH_MESSAGE_KEYS: Record<
  PlatformAuthStatus | PlatformAuthReasonCode,
  PlatformAuthMessageKey
> = {
  checking: "authChecking",
  healthy: "authHealthy",
  missing_credentials: "authMissingCredentials",
  invalid_credentials: "authInvalidCredentials",
  blocked: "authSecurityPolicyBlocked",
  unavailable: "authPlatformUnavailable",
  credentials_missing: "authMissingCredentials",
  credentials_rejected: "authInvalidCredentials",
  security_policy_blocked: "authSecurityPolicyBlocked",
  credential_lookup_failed: "authCredentialLookupFailed",
  platform_unavailable: "authPlatformUnavailable",
  request_challenged: "authPlatformUnavailable",
  network_unavailable: "authNetworkUnavailable",
};

function normalizedIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    return new Date(value).toISOString() === value ? value : undefined;
  } catch {
    return undefined;
  }
}

// The form the platform id and username of a signed-in account may take.
export function isAuthIdentityValue(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

export function normalizePlatformAuthHealth(value: unknown): PlatformAuthHealth {
  if (!isRecord(value)) return { status: "checking" };
  const status = value.status;
  if (typeof status !== "string" || !AUTH_STATUSES.has(status as PlatformAuthStatus))
    return { status: "checking" };

  const normalizedStatus = status as PlatformAuthStatus;
  const health: PlatformAuthHealth = { status: normalizedStatus };
  if (normalizedStatus !== "checking") {
    const checkedAt = normalizedIsoTimestamp(value.checkedAt);
    if (checkedAt) health.checkedAt = checkedAt;
  }

  const reasonCode =
    typeof value.reasonCode === "string"
    && AUTH_REASONS[normalizedStatus].includes(value.reasonCode as PlatformAuthReasonCode)
      ? (value.reasonCode as PlatformAuthReasonCode)
      : undefined;
  if (reasonCode) health.reasonCode = reasonCode;
  if (normalizedStatus === "healthy") {
    if (isAuthIdentityValue(value.accountId)) health.accountId = value.accountId;
    if (isAuthIdentityValue(value.login)) health.login = value.login;
  }

  if (isRecord(value.message)) {
    const expectedKey = AUTH_MESSAGE_KEYS[reasonCode ?? normalizedStatus];
    if (value.message.key === expectedKey) {
      health.message = { key: expectedKey };
      if (isRecord(value.message.values)) {
        const reference = value.message.values.reference;
        const safeReference =
          (typeof reference === "string" && reference.length > 0 && reference.length <= 128)
          || (typeof reference === "number" && Number.isFinite(reference));
        if (safeReference) health.message.values = { reference: reference as string | number };
      }
    }
  }

  return health;
}

// Pure default scheduler state, shared by the extension's browser.storage layer
// and any other runtime (e.g. a headless CLI's file-backed storage). Kept
// browser-free here so both can seed/merge state without pulling in extension
// APIs.
const emptySession = (platform: Platform) => ({
  platform,
  offlineChecks: 0,
  status: "idle" as const,
});

export const DEFAULT_STATE: SchedulerState = {
  sessions: {
    twitch: emptySession("twitch"),
    kick: emptySession("kick"),
  },
  authHealth: {
    twitch: { status: "checking" },
    kick: { status: "checking" },
  },
  managedWatchTabs: {},
  managedPageContextTabs: {},
  campaignSearchBackoffs: {},
  campaigns: {
    twitch: [],
    kick: [],
  },
};

// Merges a persisted (possibly partial/older) state over DEFAULT_STATE, ensuring
// every per-platform slice is present. Shared by the extension's browser.storage
// layer and any file-backed storage so a new top-level slice only has to be
// added in one place.
export function mergeSchedulerState(stored: Partial<SchedulerState> | undefined): SchedulerState {
  const {
    events: _legacyEvents,
    criticalHealth: _rawCriticalHealth,
    ...operationalState
  } = (stored as Partial<SchedulerState> & { events?: unknown }) ?? {};
  const normalizedCriticalHealth = stored?.criticalHealth
    ? (Object.fromEntries(
        (Object.entries(stored.criticalHealth) as [Platform, unknown][]).map(
          ([platform, value]) => [platform, normalizeCriticalHealth(value)],
        ),
      ) as SchedulerState["criticalHealth"])
    : undefined;
  const criticalHealth =
    normalizedCriticalHealth && Object.keys(normalizedCriticalHealth).length > 0
      ? normalizedCriticalHealth
      : undefined;
  const watchStreaks = normalizeStoredWatchStreaks(stored?.watchStreaks);
  const secondChannels = normalizeSecondChannels(stored?.secondChannels);
  const removedCampaigns = normalizeRemovedCampaigns(stored?.removedCampaigns);
  const obtainedRewardTimes = normalizeObtainedRewardTimes(stored?.obtainedRewardTimes);
  const campaignHistory = normalizeCampaignHistory(stored?.campaignHistory);
  const campaignHolds = normalizeCampaignHolds(stored?.campaignHolds);
  const campaignAccounts = normalizeCampaignAccounts(stored?.campaignAccounts);
  const problemAlerts = normalizeProblemAlerts(stored?.problemAlerts);
  const rewardCodes = normalizeRewardCodes(stored?.rewardCodes);
  return {
    ...DEFAULT_STATE,
    ...operationalState,
    sessions: currentSessionReasonCodes({ ...DEFAULT_STATE.sessions, ...stored?.sessions }),
    authHealth: {
      twitch: normalizePlatformAuthHealth(stored?.authHealth?.twitch),
      kick: normalizePlatformAuthHealth(stored?.authHealth?.kick),
    },
    managedWatchTabs: { ...DEFAULT_STATE.managedWatchTabs, ...stored?.managedWatchTabs },
    managedPageContextTabs: {
      ...DEFAULT_STATE.managedPageContextTabs,
      ...stored?.managedPageContextTabs,
    },
    manualWatch: { ...stored?.manualWatch },
    manualWatchTabs: { ...stored?.manualWatchTabs },
    campaigns: normalizeStoredCampaigns({ ...DEFAULT_STATE.campaigns, ...stored?.campaigns }),
    ...(criticalHealth ? { criticalHealth } : {}),
    ...(watchStreaks ? { watchStreaks } : { watchStreaks: undefined }),
    ...(secondChannels ? { secondChannels } : { secondChannels: undefined }),
    ...(removedCampaigns ? { removedCampaigns } : { removedCampaigns: undefined }),
    ...(obtainedRewardTimes ? { obtainedRewardTimes } : { obtainedRewardTimes: undefined }),
    ...(rewardCodes ? { rewardCodes } : { rewardCodes: undefined }),
    ...(campaignHistory ? { campaignHistory } : { campaignHistory: undefined }),
    ...(campaignHolds ? { campaignHolds } : { campaignHolds: undefined }),
    ...(campaignAccounts ? { campaignAccounts } : { campaignAccounts: undefined }),
    ...(problemAlerts ? { problemAlerts } : { problemAlerts: undefined }),
  };
}

function normalizeProblemAlerts(value: unknown): SchedulerState["problemAlerts"] {
  if (!isRecord(value)) return undefined;
  const normalized: NonNullable<SchedulerState["problemAlerts"]> = {};
  for (const platform of PLATFORMS) {
    const stored = value[platform];
    if (!isRecord(stored)) continue;
    const record: PlatformProblemAlerts = {};
    if (isRecord(stored.account)) {
      const { id, login } = stored.account;
      record.account = {
        ...(isAuthIdentityValue(id) ? { id } : {}),
        ...(isAuthIdentityValue(login) ? { login } : {}),
      };
    }
    for (const key of ["refusedSince", "signInToldAt", "acceptedSince"] as const) {
      const at = normalizedIsoTimestamp(stored[key]);
      if (at) record[key] = at;
    }
    if (typeof stored.toldFailure === "string") record.toldFailure = stored.toldFailure;
    if (isRecord(stored.undelivered)) {
      const undelivered = Object.entries(stored.undelivered).flatMap(([key, channels]) => {
        const ids = Array.isArray(channels)
          ? channels.filter((id): id is string => typeof id === "string")
          : [];
        return ids.length > 0 ? [[key, ids] as const] : [];
      });
      if (undelivered.length > 0) record.undelivered = Object.fromEntries(undelivered);
    }
    if (Object.keys(record).length > 0) normalized[platform] = record;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function currentSessionReasonCodes(
  sessions: SchedulerState["sessions"],
): SchedulerState["sessions"] {
  const current = { ...sessions };
  for (const platform of PLATFORMS) {
    const session = current[platform];
    if (session?.reasonCode && currentReasonCode(session.reasonCode) !== session.reasonCode)
      current[platform] = { ...session, reasonCode: currentReasonCode(session.reasonCode) };
  }
  return current;
}

function normalizeStoredWatchStreaks(value: unknown): SchedulerState["watchStreaks"] {
  if (!isRecord(value)) return undefined;
  const normalized: NonNullable<SchedulerState["watchStreaks"]> = {};
  for (const platform of PLATFORMS) {
    const entry = normalizeWatchStreakState(value[platform]);
    if (entry) normalized[platform] = entry;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}
