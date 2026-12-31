import { DEFAULT_KEEP } from "@t3tools/contracts/accountPools";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageLimitEstimate, UsageLimitEstimateWindow } from "@t3tools/contracts/usage";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  poolSources,
  resolveThreadDetailsLimits,
  threadDetailsAccount,
  usageEstimateSplit,
} from "./ThreadDetailsUsage.logic";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:59:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("claudeAgent");

function limitsAt(usedPercent: number): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent,
        windowDurationMins: 300,
        resetsAt: "2026-10-30T13:17:00.000Z",
      },
    ],
  };
}

const unsupported: ServerProviderUsageLimits = {
  checkedAt,
  windows: [],
  unavailable: { reason: "unsupported" },
};

function claudeInstance(usageLimits: ServerProviderUsageLimits): ServerProvider {
  return {
    instanceId,
    driver: claude,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "customEndpoint",
      label: "Custom API endpoint",
      endpoint: "http://127.0.0.1:8317",
    },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

interface HubAccountInput {
  readonly id: string;
  readonly driver?: ProviderDriverKind;
  readonly models?: readonly string[];
  readonly limits: ServerProviderUsageLimits;
}

function hub(
  label: string,
  accounts: readonly HubAccountInput[],
  origin = "http://127.0.0.1:8317",
): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(label),
    kind: "cliproxy",
    label,
    origin,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: account.driver ?? claude,
      ...(account.models ? { models: account.models } : {}),
      usageLimits: account.limits,
    })),
  };
}

function shown(
  own: ServerProviderUsageLimits,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string | null,
) {
  const resolved = resolveThreadDetailsLimits(
    instanceId,
    model,
    [claudeInstance(own)],
    sources,
    now,
  );
  if (resolved?.kind !== "pool") return resolved;
  return {
    kind: resolved.kind,
    rows: resolved.windows.map((window) => ({
      label: window.label,
      left: window.remainingPercent,
      accounts: window.members.length,
      from: poolSources(window),
    })),
  };
}

describe("resolveThreadDetailsLimits", () => {
  it("pools only the accounts the hub routes the model to, even of another driver", () => {
    const sources = [
      hub("Hub", [
        { id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) },
        { id: "c.json", driver: codex, models: ["gpt-5.6-sol"], limits: limitsAt(30) },
      ]),
    ];
    expect(shown(unsupported, sources, "gpt-5.6-sol[1m]")).toEqual({
      kind: "pool",
      rows: [{ label: "Session", left: 70, accounts: 1, from: { hubs: ["Hub"], signedIn: false } }],
    });
  });
});

describe("usageEstimateSplit", () => {
  const anotherInstance = ProviderInstanceId.make("other-account");
  const window: UsageLimitEstimateWindow = {
    windowId: "five_hour",
    since: "2026-10-30T07:00:00.000Z",
    until: checkedAt,
    changePercent: 50,
    pricedUsd: 125,
    buckets: [
      { initiative: "elsewhere", usd: 20, percent: 8 },
      { initiative: "alpha", usd: 75, percent: 30 },
      { initiative: null, usd: 30, percent: 12 },
    ],
  };
  const weekly: UsageLimitEstimateWindow = {
    ...window,
    windowId: "seven_day",
    pricedUsd: 40,
    buckets: [{ initiative: "alpha", usd: 40, percent: 15 }],
  };

  function estimate(windows: readonly UsageLimitEstimateWindow[]): UsageLimitEstimate {
    return {
      accounts: [
        {
          instanceIds: [anotherInstance],
          lastSampleAt: window.since,
          windows: [{ ...window, pricedUsd: 999, buckets: [] }],
        },
        {
          instanceIds: [ProviderInstanceId.make("alias"), instanceId],
          lastSampleAt: checkedAt,
          windows,
        },
      ],
    };
  }

  const thisInitiative = { kind: "thisInitiative", usd: 75, percent: 30 };
  const otherInitiatives = { kind: "otherInitiatives", usd: 20, percent: 8 };
  const everythingElse = { kind: "everythingElse", usd: 30, percent: 12 };

  it.each([
    {
      name: "sorts all three categories",
      buckets: window.buckets,
      segments: [thisInitiative, otherInitiatives, everythingElse],
    },
    {
      name: "adds both amounts from every other initiative",
      buckets: [...window.buckets, { initiative: "beta", usd: 5, percent: 2 }],
      segments: [
        thisInitiative,
        { kind: "otherInitiatives", usd: 25, percent: 10 },
        everythingElse,
      ],
    },
    {
      name: "omits this initiative with zero dollars even if its percent is nonzero",
      buckets: window.buckets.map((bucket) =>
        bucket.initiative === "alpha" ? { ...bucket, usd: 0 } : bucket,
      ),
      segments: [otherInitiatives, everythingElse],
    },
    {
      name: "omits other initiatives with zero dollars",
      buckets: window.buckets.map((bucket) =>
        bucket.initiative === "elsewhere" ? { ...bucket, usd: 0 } : bucket,
      ),
      segments: [thisInitiative, everythingElse],
    },
    {
      name: "omits everything else with zero dollars",
      buckets: window.buckets.map((bucket) =>
        bucket.initiative === null ? { ...bucket, usd: 0 } : bucket,
      ),
      segments: [thisInitiative, otherInitiatives],
    },
    {
      name: "retains sub-cent spend with a zero percentage and drops malformed spend",
      buckets: [
        { initiative: "alpha", usd: 0.001, percent: 0 },
        { initiative: "invalid", usd: -2, percent: 4 },
        { initiative: null, usd: 5, percent: Number.NaN },
      ],
      segments: [{ kind: "thisInitiative", usd: 0.001, percent: 0 }],
    },
    {
      name: "adds amounts if a bucket is repeated",
      buckets: [...window.buckets, { initiative: "alpha", usd: 5, percent: 2 }],
      segments: [
        { kind: "thisInitiative", usd: 80, percent: 32 },
        otherInitiatives,
        everythingElse,
      ],
    },
    {
      name: "preserves estimates above one hundred percentage points across a reset",
      buckets: [{ initiative: "alpha", usd: 75, percent: 101 }],
      segments: [{ kind: "thisInitiative", usd: 75, percent: 101 }],
    },
  ])("$name", ({ buckets, segments }) => {
    expect(
      usageEstimateSplit(estimate([{ ...window, buckets }, weekly]), instanceId, "alpha"),
    ).toEqual(
      new Map([
        ["five_hour", { pricedUsd: 125, segments, lastSampleAt: checkedAt }],
        [
          "seven_day",
          {
            pricedUsd: 40,
            segments: [{ kind: "thisInitiative", usd: 40, percent: 15 }],
            lastSampleAt: checkedAt,
          },
        ],
      ]),
    );
  });

  it("uses only the priced total of each matched window outside an initiative", () => {
    expect(
      usageEstimateSplit(estimate([{ ...window, buckets: [] }, weekly]), instanceId, null),
    ).toEqual(
      new Map([
        ["five_hour", { pricedUsd: 125, segments: null, lastSampleAt: checkedAt }],
        ["seven_day", { pricedUsd: 40, segments: null, lastSampleAt: checkedAt }],
      ]),
    );
  });

  it.each([undefined, { accounts: [] }, estimate([window])])(
    "returns null when no account matches (%j)",
    (input) =>
      expect(usageEstimateSplit(input, ProviderInstanceId.make("missing"), "alpha")).toBeNull(),
  );

  it.each(
    [
      [],
      [{ ...window, pricedUsd: 0 }],
      [{ ...window, pricedUsd: -1 }],
      [{ ...window, pricedUsd: Number.POSITIVE_INFINITY }],
    ].map((windows) => ({ windows })),
  )("keeps no rows without a valid priced window (%j)", ({ windows }) =>
    expect(usageEstimateSplit(estimate(windows), instanceId, null)).toEqual(new Map()),
  );

  it("keeps no initiative rows for a window with no usable bucket", () => {
    expect(usageEstimateSplit(estimate([{ ...window, buckets: [] }]), instanceId, "alpha")).toEqual(
      new Map(),
    );
  });
});

it.each([
  {
    pinned: true,
    // The pin already says it waits, so nothing follows it.
    afterThat: null,
    afterThatNote: null,
    accountState: "Pinned",
    from: "project",
    poolSource: "Project default",
  },
  {
    pinned: false,
    afterThat: "Home Claude",
    afterThatNote: "When Spare Claude is down to 2%",
    accountState: null,
    from: "thread",
    poolSource: "Chosen for this thread",
  },
  {
    pinned: false,
    homeUsedUp: true,
    afterThat: "Next is Home Claude, back Wed.",
    afterThatNote: null,
    accountState: null,
    from: "thread",
    poolSource: "Chosen for this thread",
  },
] as const)("shows $afterThat after a turn (pinned: $pinned)", (expected) => {
  const homeKey = AccountKey.make("home");
  const accountKey = AccountKey.make("spare");
  const source = AccountPoolKey.make("old-team");
  const poolId = AccountPoolKey.make("new-team");
  const environmentId = EnvironmentId.make("studio");
  const stamp = { at: 0, by: environmentId };
  const homeBack = DateTime.makeUnsafe(now + 3_600_000);
  const reading = (key: AccountKey, usedPercent: number, resetsAt: DateTime.Utc) => ({
    accountKey: key,
    providerInstanceIds: [ProviderInstanceId.make(key)],
    activeSessions: 0,
    lastReadingAt: DateTime.makeUnsafe(now),
    limitedUntil: null,
    windows: [
      {
        windowId: "seven_day",
        kind: "weekly" as const,
        label: "Week",
        usedPercent,
        resetsAt,
        windowDurationMins: 10080,
        observedAt: DateTime.makeUnsafe(now),
        stale: false,
        pointsPerHour: null,
        pace: null,
        runsOutAt: null,
        unusedAtResetPercent: null,
      },
    ],
  });
  const settings = { owner: "personal", keep: DEFAULT_KEEP, switchAutomatically: true, stamp };
  expect(
    threadDetailsAccount(
      {
        book: {
          ...emptyPoolBook(),
          pools: [
            {
              id: source,
              provider: "claudeAgent",
              settings: { ...settings, name: "Old team" },
              existence: { removed: true, replacedBy: poolId, stamp },
            },
            {
              id: poolId,
              provider: "claudeAgent",
              settings: { ...settings, name: "New team" },
              existence: { removed: false, replacedBy: null, stamp },
            },
          ],
          accounts: [accountKey, homeKey].map((key) => ({
            key,
            provider: "claudeAgent",
            kind: "plan",
            owner: "personal",
            existence: { removed: false, stamp },
            settings: {
              name: key === homeKey ? "Home Claude" : "Spare Claude",
              icon: "house",
              color: "#135790",
              stamp,
            },
          })),
          memberships: [accountKey, homeKey].map((key) => ({
            poolId,
            accountKey: key,
            existence: { removed: false, crossingAcceptedAt: null, stamp },
            settings: { keep: null, backup: false, order: 0, stamp },
          })),
        },
        thread: {
          accountChoice: expected.pinned ? { _tag: "pinned", accountKey } : { _tag: "automatic" },
          accountPool: { poolId: source, from: expected.from },
        },
        environmentId,
        provider: "claudeAgent",
        parentPoolId: null,
        projectPoolId: null,
        currentAccountKey: accountKey,
        lastRunEndedAt: null,
        choiceMadeAt: null,
        backgroundWork: false,
        midTurnLimit: null,
        model: null,
        signIns: [accountKey, homeKey].map((key) => ({
          accountKey: key,
          instanceId: ProviderInstanceId.make(key),
          origin: "addAccount",
          status: "signedIn",
          mismatchKind: null,
          observedAccountKey: key,
          loginExpiresAt: null,
          boundaryOverride: false,
          eligibleForAutomatic: true,
          checkedAt: DateTime.makeUnsafe(now),
        })),
        readings:
          "homeUsedUp" in expected
            ? [
                reading(homeKey, 100, homeBack),
                reading(accountKey, 40, DateTime.makeUnsafe(now + 86_400_000)),
              ]
            : [],
        turnedOff: new Set(),
        withoutModel: new Set(),
        withoutMemory: new Set(),
        now: DateTime.makeUnsafe(now),
      },
      "Studio",
      (at) => {
        expect(at).toEqual(homeBack);
        return "Wed";
      },
      () => "Unknown account",
    ),
  ).toEqual({
    account: "Spare Claude",
    afterThat: expected.afterThat,
    afterThatNote: expected.afterThatNote,
    accountState: expected.accountState,
    pool: "New team",
    poolSource: expected.poolSource,
  });
});
