import {
  AccountKey,
  AccountPoolKey,
  EnvironmentId,
  ProviderInstanceId,
  type AccountPool,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
  type AccountSignIn,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  ACCOUNT_COLORS,
  ACCOUNT_EXPIRING_WITHIN_HOURS,
  collectAccountAttention,
  derivedPoolKey,
  effectivePoolKey,
  machineVerdict,
  mergeAccountFleet,
  pickUnusedAccountColor,
  planKindFor,
  poolScopeOf,
  poolVerdict,
  suggestAccountLabelOrdinal,
} from "@t3tools/shared/accountRegistry";

const accountKey = AccountKey.make("claudeAgent:0123456789abcdef:none");
const spareKey = AccountKey.make("claudeAgent:1111111111111111:none");
const workKey = AccountKey.make("claudeAgent:2222222222222222:org-1");
const codexKey = AccountKey.make("codex:3333333333333333:none");
const personalPoolKey = AccountPoolKey.make("claudeAgent:personal");
const workPoolKey = AccountPoolKey.make("claudeAgent:org:org-1");
const devbox = EnvironmentId.make("devbox-biruk");
const macBook = EnvironmentId.make("macbook");
const createdAt = DateTime.makeUnsafe("2026-12-01T10:00:00Z");
const earlierEdit = DateTime.makeUnsafe("2026-12-14T10:00:00Z");
const laterEdit = DateTime.makeUnsafe("2026-12-15T10:00:00Z");

const main: AccountRegistryEntry = {
  key: accountKey,
  provider: "claudeAgent",
  organizationId: null,
  planKind: "individual",
  plan: "max",
  scope: "personal",
  label: "Main",
  icon: "house",
  color: "#9a5bd8",
  poolOverride: null,
  createdAt,
  updatedAt: earlierEdit,
};
const work: AccountRegistryEntry = {
  ...main,
  key: workKey,
  organizationId: "org-1",
  planKind: "organization",
  plan: "team",
  scope: "work",
  label: "Work",
};
const pool: AccountPool = {
  key: personalPoolKey,
  provider: "claudeAgent",
  scope: "personal",
  organizationId: null,
  name: "Pro",
  nameUpdatedAt: earlierEdit,
  accountKeys: [accountKey],
};
const signIn: AccountSignIn = {
  instanceId: ProviderInstanceId.make("claudeAgent_account_1"),
  accountKey,
  origin: "adopted",
  status: "signedIn",
  mismatchKind: null,
  observedAccountKey: accountKey,
  loginExpiresAt: null,
  boundaryOverride: false,
  eligibleForAutomatic: true,
  checkedAt: laterEdit,
};

describe.each(["claudeAgent", "codex"] as const)("planKindFor %s", (provider) => {
  it.each([
    ["max", "individual"],
    ["pro", "individual"],
    ["plus", "individual"],
    ["free", "individual"],
    ["team", "organization"],
    ["enterprise", "organization"],
    ["business", "organization"],
    ["edu", "organization"],
    ["education", "organization"],
    ["other", "individual"],
    [null, "individual"],
  ] as const)("maps %s to %s", (plan, expected) => {
    expect(planKindFor(provider, plan)).toBe(expected);
  });
});

it.each([
  "self_serve_business_prolite",
  "self_serve_business_usage_based",
  "ent26",
  "enterprise_cbp_automation",
  "enterprise_cbp_usage_based",
  "edu_plus",
  "edu_pro",
])("maps Codex plan %s to organization", (plan) => {
  expect(planKindFor("codex", plan)).toBe("organization");
});

describe("account pools and boundaries", () => {
  it.each([
    ["claudeAgent", "individual", "org-1", "claudeAgent:personal", "personal"],
    ["codex", "individual", null, "codex:personal", "personal"],
    ["claudeAgent", "organization", "org-1", "claudeAgent:org:org-1", "work"],
    ["codex", "organization", "org-2", "codex:org:org-2", "work"],
    ["codex", "organization", null, "codex:org:none", "work"],
  ] as const)(
    "derives the %s %s pool with organization %s",
    (provider, planKind, organizationId, key, scope) => {
      expect(derivedPoolKey({ provider, planKind, organizationId })).toBe(key);
      expect(poolScopeOf(AccountPoolKey.make(key))).toBe(scope);
    },
  );

  it("uses the override when present and the derived key otherwise", () => {
    expect(effectivePoolKey(main)).toBe("claudeAgent:personal");
    expect(effectivePoolKey({ ...main, poolOverride: workPoolKey })).toBe("claudeAgent:org:org-1");
  });

  it.each([
    ["any", "personal", "allowed"],
    ["any", "work", "allowed"],
    ["personal", "personal", "allowed"],
    ["personal", "work", "outsideBoundary"],
    ["work", "personal", "outsideBoundary"],
    ["work", "work", "allowed"],
  ] as const)("on a %s machine, a %s account is %s", (machine, scope, result) => {
    expect(machineVerdict(machine, scope)).toBe(result);
  });

  it.each([
    { entry: main, key: "codex:personal", result: "allowed" },
    { entry: main, key: "claudeAgent:org:org-1", result: "outsideBoundary" },
    { entry: work, key: "claudeAgent:personal", result: "outsideBoundary" },
    { entry: work, key: "claudeAgent:org:org-2", result: "allowed" },
  ])("for a $entry.scope account, pool $key is $result", ({ entry, key, result }) => {
    expect(poolVerdict(entry, AccountPoolKey.make(key))).toBe(result);
  });

  it("compares against the derived scope even when an entry has an override", () => {
    const overridden: AccountRegistryEntry = { ...main, scope: "work", poolOverride: workPoolKey };
    expect(poolVerdict(overridden, workPoolKey)).toBe("outsideBoundary");
  });
});

it("takes the first available palette colour and wraps to the first when full", () => {
  const palette = [
    "#9a5bd8",
    "#4f7ee0",
    "#c2569a",
    "#1597a6",
    "#737a96",
    "#d0802b",
    "#3f9d5b",
    "#c74b4b",
  ];
  expect(ACCOUNT_COLORS).toEqual(palette);
  expect(pickUnusedAccountColor([])).toBe("#9a5bd8");
  expect(pickUnusedAccountColor(new Set(["#c2569a", "#9a5bd8"]))).toBe("#4f7ee0");
  expect(pickUnusedAccountColor(palette)).toBe("#9a5bd8");
});

describe("mergeAccountFleet", () => {
  const editedMain: AccountRegistryEntry = {
    ...main,
    label: "Work",
    icon: "briefcase",
    color: "#1597a6",
    scope: "work",
    poolOverride: workPoolKey,
    updatedAt: laterEdit,
  };
  const spare: AccountRegistryEntry = { ...main, key: spareKey, label: "Spare" };
  const spareSignIn: AccountSignIn = {
    ...signIn,
    instanceId: ProviderInstanceId.make("claudeAgent_account_2"),
    accountKey: spareKey,
    observedAccountKey: spareKey,
  };
  const devboxSnapshot: AccountRegistrySnapshot = {
    environmentId: devbox,
    machineScope: "any",
    accounts: [editedMain, spare],
    pools: [
      { ...pool, name: "Plus", nameUpdatedAt: laterEdit, accountKeys: [accountKey, spareKey] },
    ],
    signIns: [signIn, spareSignIn],
  };
  const macBookSignIn: AccountSignIn = { ...signIn, origin: "addAccount", checkedAt: null };
  const macBookSnapshot: AccountRegistrySnapshot = {
    environmentId: macBook,
    machineScope: "personal",
    accounts: [{ ...main, createdAt: DateTime.makeUnsafe("2026-12-12T10:00:00Z") }],
    pools: [{ ...pool, accountKeys: [accountKey, workKey] }],
    signIns: [macBookSignIn],
  };
  const expectedSignIns = [
    { ...signIn, environmentId: devbox },
    { ...macBookSignIn, environmentId: macBook },
  ];

  it.each([
    { order: "older machine first", snapshots: [devboxSnapshot, macBookSnapshot] },
    { order: "newer machine first", snapshots: [macBookSnapshot, devboxSnapshot] },
  ])("merges edits and keeps bindings by account key with $order", ({ snapshots }) => {
    const fleet = mergeAccountFleet(snapshots);
    expect(
      [...fleet.machines].sort((a, b) => a.environmentId.localeCompare(b.environmentId)),
    ).toEqual([
      { environmentId: devbox, machineScope: "any" },
      { environmentId: macBook, machineScope: "personal" },
    ]);
    expect(
      fleet.accounts.map(({ signIns, ...entry }) => ({
        ...entry,
        signIns: [...signIns].sort((a, b) => a.environmentId.localeCompare(b.environmentId)),
      })),
    ).toEqual([
      { ...editedMain, signIns: expectedSignIns },
      { ...spare, signIns: [{ ...spareSignIn, environmentId: devbox }] },
    ]);
    expect(
      fleet.pools.map((entry) => ({ ...entry, accountKeys: [...entry.accountKeys].sort() })),
    ).toEqual([
      {
        ...pool,
        name: "Plus",
        nameUpdatedAt: laterEdit,
        accountKeys: [accountKey, spareKey, workKey],
      },
    ]);
  });

  it("keeps each machine's pool flag in a mixed fleet", () => {
    const disabled = EnvironmentId.make("devbox-work");
    const fleet = mergeAccountFleet([
      macBookSnapshot,
      { ...devboxSnapshot, hasPools: true },
      { ...devboxSnapshot, environmentId: disabled, hasPools: false },
    ]);
    expect(fleet.machines).toStrictEqual([
      { environmentId: macBook, machineScope: "personal" },
      { environmentId: devbox, machineScope: "any", hasPools: true },
      { environmentId: disabled, machineScope: "any", hasPools: false },
    ]);
  });

  it("keeps a dated rename over an undated name and honors a later clear", () => {
    const undated = {
      ...macBookSnapshot,
      environmentId: EnvironmentId.make("devbox-work"),
      pools: [{ ...pool, name: null, nameUpdatedAt: null }],
    };
    const cleared = {
      ...devboxSnapshot,
      pools: [{ ...pool, name: null, nameUpdatedAt: laterEdit }],
    };
    expect(mergeAccountFleet([undated, macBookSnapshot]).pools).toEqual(macBookSnapshot.pools);
    expect(mergeAccountFleet([macBookSnapshot, cleared, undated]).pools).toEqual([
      { ...pool, name: null, nameUpdatedAt: laterEdit, accountKeys: [accountKey, workKey] },
    ]);
  });
});

it("counts only distinct fleet accounts with the given provider and scope", () => {
  const accounts = [
    main,
    { ...main, key: spareKey, label: "Spare" },
    work,
    { ...main, key: codexKey, provider: "codex" as const, plan: "plus", label: "Plus" },
  ];
  const fleet = mergeAccountFleet([
    { environmentId: devbox, machineScope: "any", accounts, pools: [], signIns: [signIn] },
    {
      environmentId: macBook,
      machineScope: "personal",
      accounts: [main],
      pools: [],
      signIns: [signIn],
    },
  ]);
  expect(suggestAccountLabelOrdinal(fleet, "personal", "claudeAgent")).toBe(3);
  expect(suggestAccountLabelOrdinal(fleet, "work", "claudeAgent")).toBe(2);
  expect(suggestAccountLabelOrdinal(fleet, "work", "codex")).toBe(1);
});

describe("collectAccountAttention", () => {
  const now = DateTime.makeUnsafe("2026-12-20T12:00:00Z");
  const pastExpiry = DateTime.makeUnsafe("2026-12-19T12:00:00Z");
  const futureExpiry = DateTime.makeUnsafe("2026-12-22T12:00:00Z");
  const expiredId = ProviderInstanceId.make("claudeAgent_account_2");
  const signedOutId = ProviderInstanceId.make("claudeAgent_account_3");
  const unknownId = ProviderInstanceId.make("claudeAgent_account_4");
  const expiringId = ProviderInstanceId.make("claudeAgent_account_5");
  const healthyId = ProviderInstanceId.make("claudeAgent_account_6");

  it("orders the five attention statuses and carries the correct timestamps and binding", () => {
    const fleet = mergeAccountFleet([
      {
        environmentId: devbox,
        machineScope: "any",
        accounts: [main],
        pools: [],
        signIns: [
          { ...signIn, instanceId: healthyId, loginExpiresAt: pastExpiry },
          { ...signIn, instanceId: expiringId, status: "expiring", loginExpiresAt: futureExpiry },
          { ...signIn, instanceId: unknownId, status: "unknown", eligibleForAutomatic: false },
          {
            ...signIn,
            instanceId: signedOutId,
            status: "signedOut",
            eligibleForAutomatic: false,
            observedAccountKey: null,
          },
          {
            ...signIn,
            instanceId: expiredId,
            status: "expired",
            eligibleForAutomatic: false,
            loginExpiresAt: pastExpiry,
          },
          {
            ...signIn,
            status: "mismatch",
            eligibleForAutomatic: false,
            observedAccountKey: spareKey,
            mismatchKind: "otherAccount",
            loginExpiresAt: futureExpiry,
          },
        ],
      },
    ]);
    const bound = { environmentId: devbox, accountKey };
    expect(ACCOUNT_EXPIRING_WITHIN_HOURS).toBe(72);
    expect(collectAccountAttention(fleet, now)).toEqual([
      { ...bound, kind: "mismatch", instanceId: signIn.instanceId, at: laterEdit },
      { ...bound, kind: "expired", instanceId: expiredId, at: pastExpiry },
      { ...bound, kind: "signedOut", instanceId: signedOutId, at: laterEdit },
      { ...bound, kind: "unknown", instanceId: unknownId, at: laterEdit },
      { ...bound, kind: "expiring", instanceId: expiringId, at: futureExpiry },
    ]);
  });

  it("orders equal statuses by machine and uses null for missing expiry or check times", () => {
    const expired = { ...signIn, status: "expired" as const, eligibleForAutomatic: false };
    const unknown: AccountSignIn = {
      ...signIn,
      instanceId: unknownId,
      status: "unknown",
      eligibleForAutomatic: false,
      checkedAt: null,
    };
    const fleet = mergeAccountFleet([
      {
        environmentId: macBook,
        machineScope: "personal",
        accounts: [main],
        pools: [],
        signIns: [expired, unknown],
      },
      {
        environmentId: devbox,
        machineScope: "any",
        accounts: [main],
        pools: [],
        signIns: [expired],
      },
    ]);
    const bound = { accountKey, instanceId: signIn.instanceId };
    expect(collectAccountAttention(fleet, now)).toEqual([
      { ...bound, kind: "expired", environmentId: devbox, at: null },
      { ...bound, kind: "expired", environmentId: macBook, at: null },
      { kind: "unknown", environmentId: macBook, instanceId: unknownId, accountKey, at: null },
    ]);
  });
});
