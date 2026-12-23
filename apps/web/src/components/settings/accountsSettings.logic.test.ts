import {
  AccountKey,
  AccountPoolKey,
  EnvironmentId,
  ProviderInstanceId,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
  type AccountSignIn,
} from "@t3tools/contracts";
import type {
  AccountAttentionItem,
  AccountFleet,
  AccountFleetAccount,
} from "@t3tools/shared/accountRegistry";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  accountRowStatus,
  accountSwitchingLine,
  accountTitle,
  attentionCopy,
  environmentsHolding,
  fleetLoad,
  fleetPageState,
  hasOverride,
  machineAccountCount,
  movePatch,
  moveTargets,
  poolGroups,
  poolLine,
  type MachineSnapshotResult,
} from "./accountsSettings.logic";

const devboxBiruk = EnvironmentId.make("devbox-biruk");
const devboxWork = EnvironmentId.make("devbox-work");
const macBook = EnvironmentId.make("macbook");
const ORGANIZATION_ID = "org-7f3a91";
const personalClaude = AccountPoolKey.make("claudeAgent:personal");
const workClaude = AccountPoolKey.make(`claudeAgent:org:${ORGANIZATION_ID}`);
const otherOrgClaude = AccountPoolKey.make("claudeAgent:org:org-other");
const personalCodex = AccountPoolKey.make("codex:personal");
const mainKey = AccountKey.make("claudeAgent:1111111111111111:none");
const spareKey = AccountKey.make("claudeAgent:2222222222222222:none");
const workKey = AccountKey.make(`claudeAgent:3333333333333333:${ORGANIZATION_ID}`);
const proKey = AccountKey.make("codex:6666666666666666:none");
const plusKey = AccountKey.make("codex:7777777777777777:none");
const now = DateTime.makeUnsafe("2026-12-17T14:05:00Z");
const day = (n: number) => DateTime.makeUnsafe(`2026-12-0${n}T10:00:00Z`);

function entry(overrides: Partial<AccountRegistryEntry> & Pick<AccountRegistryEntry, "key">) {
  return {
    provider: "claudeAgent",
    organizationId: null,
    planKind: "individual",
    plan: "max",
    scope: "personal",
    label: null,
    icon: "house",
    color: "#9a5bd8",
    poolOverride: null,
    createdAt: day(1),
    updatedAt: day(1),
    ...overrides,
  } satisfies AccountRegistryEntry;
}

function signIn(
  accountKey: AccountKey,
  environmentId: EnvironmentId,
  status: AccountSignIn["status"] = "signedIn",
  overrides: Partial<AccountSignIn> = {},
) {
  return {
    instanceId: ProviderInstanceId.make(`${environmentId}-${accountKey.split(":")[1]}`),
    accountKey,
    origin: "adopted" as const,
    status,
    mismatchKind: null,
    observedAccountKey: accountKey,
    loginExpiresAt: null,
    boundaryOverride: false,
    eligibleForAutomatic: status === "signedIn" || status === "expiring",
    checkedAt: null,
    environmentId,
    ...overrides,
  };
}

const main: AccountFleetAccount = {
  ...entry({ key: mainKey, label: "Main", plan: "max" }),
  signIns: [signIn(mainKey, devboxBiruk)],
};
const spare: AccountFleetAccount = {
  ...entry({ key: spareKey, label: "Spare", icon: "leaf", color: "#4f7ee0", createdAt: day(2) }),
  signIns: [signIn(spareKey, devboxBiruk)],
};
const work: AccountFleetAccount = {
  ...entry({
    key: workKey,
    organizationId: ORGANIZATION_ID,
    planKind: "organization",
    plan: "team",
    scope: "work",
    label: "Work",
    icon: "briefcase",
    color: "#c2569a",
    createdAt: day(3),
  }),
  signIns: [
    signIn(workKey, devboxWork, "expiring", {
      loginExpiresAt: DateTime.makeUnsafe("2026-12-19T20:05:00Z"),
    }),
    signIn(workKey, macBook, "mismatch", { mismatchKind: "otherOrganization" }),
  ],
};
const pro: AccountFleetAccount = {
  ...entry({ key: proKey, provider: "codex", plan: "pro", label: "Pro", createdAt: day(4) }),
  signIns: [signIn(proKey, devboxBiruk)],
};
const plus: AccountFleetAccount = {
  ...entry({ key: plusKey, provider: "codex", plan: "plus", label: "Plus", createdAt: day(5) }),
  signIns: [
    signIn(plusKey, devboxBiruk, "expired", {
      loginExpiresAt: DateTime.makeUnsafe("2026-12-16T21:10:00Z"),
    }),
  ],
};

const pool = (key: AccountPoolKey, accountKeys: AccountKey[], name: string | null = null) => ({
  key,
  provider: key.startsWith("codex") ? ("codex" as const) : ("claudeAgent" as const),
  scope: key.includes(":org:") ? ("work" as const) : ("personal" as const),
  organizationId: key.includes(":org:") ? key.split(":")[2]! : null,
  name,
  nameUpdatedAt: name === null ? null : day(6),
  accountKeys,
});

// Listed out of creation order, so the grouping's own order shows.
const fleet: AccountFleet = {
  machines: [
    { environmentId: devboxBiruk, machineScope: "personal" },
    { environmentId: devboxWork, machineScope: "work" },
    { environmentId: macBook, machineScope: "work" },
  ],
  accounts: [plus, work, spare, pro, main],
  pools: [
    pool(workClaude, [workKey]),
    pool(personalCodex, [proKey, plusKey]),
    pool(personalClaude, [mainKey, spareKey]),
  ],
};

const snapshot = (
  environmentId: EnvironmentId,
  accounts: ReadonlyArray<AccountRegistryEntry>,
): AccountRegistrySnapshot => ({
  environmentId,
  machineScope: "any",
  accounts,
  pools: [],
  signIns: [],
});

describe("fleetLoad and fleetPageState", () => {
  const delivered = (
    environmentId: EnvironmentId,
    accounts: AccountRegistryEntry[] = [],
  ): MachineSnapshotResult => ({
    environmentId,
    result: AsyncResult.success(snapshot(environmentId, accounts)),
  });
  const loading = (environmentId: EnvironmentId): MachineSnapshotResult => ({
    environmentId,
    result: AsyncResult.initial(true),
  });
  const failed = (environmentId: EnvironmentId): MachineSnapshotResult => ({
    environmentId,
    result: AsyncResult.failure(Cause.fail(new Error("Subscription closed"))),
  });

  it.each<[string, ReadonlyArray<MachineSnapshotResult>, number, string]>([
    ["no connected machine", [], 0, "noMachines"],
    ["every machine still loading", [loading(devboxBiruk), loading(macBook)], 2, "loading"],
    [
      "one machine delivered no accounts while another still loads",
      [delivered(devboxBiruk), loading(macBook)],
      2,
      "loading",
    ],
    ["every machine failed", [failed(devboxBiruk), failed(macBook)], 2, "failed"],
    [
      "one machine failed while another still loads",
      [failed(devboxBiruk), loading(macBook)],
      2,
      "failed",
    ],
    [
      "the machines that answered hold no account",
      [delivered(devboxBiruk), failed(macBook)],
      2,
      "empty",
    ],
    [
      "one machine holds accounts while another still loads",
      [delivered(devboxBiruk, [main]), loading(macBook)],
      2,
      "ready",
    ],
    [
      "one machine holds accounts while another failed",
      [failed(devboxBiruk), delivered(macBook, [work])],
      2,
      "ready",
    ],
  ])("%s", (_name, results, connected, expected) => {
    expect(fleetPageState(fleetLoad(results), connected)).toBe(expected);
  });

  it("names each machine by what its subscription did", () => {
    const load = fleetLoad([delivered(devboxBiruk, [main]), loading(devboxWork), failed(macBook)]);
    expect(load.snapshots.map((snapshot) => snapshot.environmentId)).toEqual([devboxBiruk]);
    expect(load.loading).toEqual([devboxWork]);
    expect(load.failed).toEqual([macBook]);
  });
});

describe("poolGroups", () => {
  it("groups the mock accounts into their pools in a fixed order", () => {
    expect(
      poolGroups(fleet).map((group) => [
        group.key,
        group.name,
        group.scope,
        group.accounts.map((account) => account.label),
      ]),
    ).toEqual([
      [personalClaude, "Personal Claude", "personal", ["Main", "Spare"]],
      [personalCodex, "Personal Codex", "personal", ["Pro", "Plus"]],
      [workClaude, "Work Claude", "work", ["Work"]],
    ]);
  });

  it("uses the owner's pool name and numbers further organization pools", () => {
    const second: AccountFleetAccount = {
      ...entry({
        key: AccountKey.make("claudeAgent:8888888888888888:org-other"),
        organizationId: "org-other",
        planKind: "organization",
        plan: "team",
        scope: "work",
        createdAt: day(7),
      }),
      signIns: [],
    };
    const groups = poolGroups({
      ...fleet,
      accounts: [...fleet.accounts, second],
      pools: [
        pool(personalClaude, [mainKey, spareKey], "Daily"),
        pool(workClaude, [workKey]),
        pool(otherOrgClaude, [second.key]),
        pool(personalCodex, [proKey, plusKey]),
      ],
    });
    expect(groups.map((group) => [group.name, group.named])).toEqual([
      ["Daily", true],
      ["Personal Codex", false],
      ["Work Claude", false],
      ["Work Claude 2", false],
    ]);
  });

  it("puts an overridden account in its chosen pool", () => {
    const moved = { ...main, poolOverride: workClaude, scope: "work" as const };
    const groups = poolGroups({ ...fleet, accounts: [moved, spare, work, pro, plus] });
    expect(groups.find((group) => group.key === workClaude)?.accounts.map((a) => a.label)).toEqual([
      "Main",
      "Work",
    ]);
    expect(
      groups.find((group) => group.key === personalClaude)?.accounts.map((a) => a.label),
    ).toEqual(["Spare"]);
    expect(hasOverride(moved)).toBe(true);
    expect(hasOverride(main)).toBe(false);
  });
});

describe("account titles", () => {
  it("numbers unnamed accounts of one provider and scope by creation", () => {
    const first = { ...main, label: null };
    const second = { ...spare, label: null };
    const unnamedWork = { ...work, label: null };
    const unnamed = { ...fleet, accounts: [second, unnamedWork, first, pro, plus] };
    expect(accountTitle(first, unnamed)).toBe("Personal · Max");
    expect(accountTitle(second, unnamed)).toBe("Personal 2 · Max");
    expect(accountTitle(unnamedWork, unnamed)).toBe("Work · Team");
    expect(accountTitle(pro, unnamed)).toBe("Pro · ChatGPT Pro");
  });
});

describe("accountRowStatus", () => {
  it.each<[string, AccountFleetAccount, ReturnType<typeof accountRowStatus>]>([
    ["every sign-in healthy", main, null],
    [
      "no sign-in",
      { ...main, signIns: [] },
      { attention: false, text: "Not signed in on any machine" },
    ],
    ["expired", plus, { attention: true, text: "Sign-in expired" }],
    ["two problems", work, { attention: true, text: "2 sign-in problems" }],
    [
      "expiring in two days",
      { ...work, signIns: [work.signIns[0]!] },
      { attention: true, text: "Expires in 2 days" },
    ],
    [
      "expiring within a day",
      {
        ...work,
        signIns: [
          { ...work.signIns[0]!, loginExpiresAt: DateTime.makeUnsafe("2026-12-18T02:05:00Z") },
        ],
      },
      { attention: true, text: "Expires in less than a day" },
    ],
    [
      "different organization",
      { ...work, signIns: [work.signIns[1]!] },
      { attention: true, text: "Different organization" },
    ],
    [
      "different account",
      { ...work, signIns: [{ ...work.signIns[1]!, mismatchKind: "otherAccount" }] },
      { attention: true, text: "Different account" },
    ],
    [
      "signed out",
      { ...main, signIns: [signIn(mainKey, devboxBiruk, "signedOut")] },
      { attention: true, text: "Signed out" },
    ],
    [
      "unknown",
      { ...main, signIns: [signIn(mainKey, devboxBiruk, "unknown")] },
      { attention: true, text: "Couldn't check" },
    ],
  ])("%s", (_name, account, expected) => {
    expect(accountRowStatus(account, now)).toEqual(expected);
  });
});

describe("attentionCopy", () => {
  const item = (kind: AccountAttentionItem["kind"], at: DateTime.Utc | null = null) => ({
    kind,
    environmentId: devboxBiruk,
    instanceId: ProviderInstanceId.make("codex_account_1"),
    accountKey: plusKey,
    at,
  });
  const context: Parameters<typeof attentionCopy>[1] = {
    account: "Plus",
    machine: "MacBook",
    mismatchKind: null,
    now,
    when: (at: DateTime.Utc) => `when ${DateTime.formatIso(at)}`,
  };

  it.each<[string, AccountAttentionItem, Partial<typeof context>, string, string]>([
    [
      "expired",
      item("expired", DateTime.makeUnsafe("2026-12-16T21:10:00Z")),
      {},
      "Plus sign-in expired when 2026-12-16T21:10:00.000Z",
      "signInAgain",
    ],
    ["expired without a time", item("expired"), {}, "Plus sign-in expired", "signInAgain"],
    [
      "expiring in two days",
      item("expiring", DateTime.makeUnsafe("2026-12-19T20:05:00Z")),
      { account: "Work" },
      "Work expires in 2 days",
      "signInAgain",
    ],
    [
      "expiring in one day",
      item("expiring", DateTime.makeUnsafe("2026-12-18T15:05:00Z")),
      { account: "Work" },
      "Work expires in 1 day",
      "signInAgain",
    ],
    [
      "expiring within a day",
      item("expiring", DateTime.makeUnsafe("2026-12-18T14:04:00Z")),
      { account: "Work" },
      "Work expires in less than a day",
      "signInAgain",
    ],
    [
      "a different organization",
      item("mismatch"),
      { mismatchKind: "otherOrganization" },
      "MacBook signed in to a different organization",
      "review",
    ],
    [
      "a different account",
      item("mismatch"),
      { mismatchKind: "otherAccount" },
      "MacBook signed in to a different account",
      "review",
    ],
    ["signed out", item("signedOut"), {}, "Plus signed out on MacBook", "signInAgain"],
    ["unknown", item("unknown"), {}, "Couldn't check Plus on MacBook", "checkAgain"],
  ])("%s", (_name, attention, overrides, title, action) => {
    expect(attentionCopy(attention, { ...context, ...overrides })).toEqual({ title, action });
  });
});

describe("moving an account", () => {
  it("offers every other pool of the provider and its own derived pool", () => {
    const groups = poolGroups(fleet);
    expect(moveTargets(main, groups)).toEqual([workClaude]);
    expect(moveTargets(pro, groups)).toEqual([]);
    const moved = { ...main, poolOverride: workClaude, scope: "work" as const };
    expect(
      moveTargets(moved, poolGroups({ ...fleet, accounts: [moved, work, pro, plus] })),
    ).toEqual([personalClaude]);
  });

  it("asks the server for an override only when the move crosses personal and work", () => {
    expect(movePatch(main, workClaude)).toEqual({ poolKey: workClaude, poolOverride: true });
    expect(movePatch(main, personalClaude)).toEqual({
      poolKey: personalClaude,
      poolOverride: false,
    });
    expect(movePatch(work, otherOrgClaude)).toEqual({
      poolKey: otherOrgClaude,
      poolOverride: false,
    });
  });
});

describe("fan-out targets and machine counts", () => {
  const snapshots = [
    { ...snapshot(devboxBiruk, [main, spare]), pools: [pool(personalClaude, [mainKey, spareKey])] },
    { ...snapshot(devboxWork, [work]), pools: [pool(workClaude, [workKey])] },
    { ...snapshot(macBook, [work]), pools: [pool(workClaude, [workKey])] },
  ];

  it("reaches every machine whose registry holds the account or pool", () => {
    expect(environmentsHolding(snapshots, { accountKey: workKey })).toEqual([devboxWork, macBook]);
    expect(environmentsHolding(snapshots, { accountKey: mainKey })).toEqual([devboxBiruk]);
    expect(environmentsHolding(snapshots, { poolKey: workClaude })).toEqual([devboxWork, macBook]);
    expect(environmentsHolding(snapshots, { poolKey: personalCodex })).toEqual([]);
  });

  it("counts each account signed in on a machine once", () => {
    expect(machineAccountCount(fleet, devboxBiruk)).toBe(4);
    expect(machineAccountCount(fleet, devboxWork)).toBe(1);
    expect(machineAccountCount(fleet, macBook)).toBe(1);
    expect(machineAccountCount(fleet, EnvironmentId.make("elsewhere"))).toBe(0);
  });
});

describe("poolLine", () => {
  it.each([
    ["personal", "automatic", 2, "Personal accounts · Automatic"],
    ["personal", "off", 2, "Personal accounts · Switching off"],
    ["personal", "providerNotSwitchable", 2, "Personal accounts · Manual"],
    ["work", "providerNotSwitchable", 1, "Work org · One account"],
    ["work", "oneAccount", 1, "Work org · One account"],
    ["work", null, 2, "Work org"],
  ] as const)("reads a %s pool in state %s with %i accounts", (scope, state, count, line) => {
    expect(poolLine(scope, state, count)).toBe(line);
  });
});

describe("accountSwitchingLine", () => {
  const move = {
    fromAccountKey: mainKey,
    toAccountKey: spareKey,
    moveAtLeftPercent: 5,
    at: DateTime.makeUnsafe("2026-12-17T14:45:00Z") as DateTime.Utc | null,
  };
  const line = (accountKey: AccountKey, moves = [move], newThreadKey = mainKey) =>
    accountSwitchingLine({
      accountKey,
      newThreadKey,
      moves,
      nameOf: (key) => (key === spareKey ? "Spare" : "wrong account"),
      when: (at) => DateTime.formatIso(at).slice(11, 16),
    });

  it("names the expected move ahead of New threads", () => {
    expect(line(mainKey)).toBe("To Spare · at 5% left · about 14:45");
  });

  it("leaves out the time when the pace gives none", () => {
    expect(line(mainKey, [{ ...move, at: null }])).toBe("To Spare · at 5% left");
  });

  it("marks only the account new threads go to", () => {
    expect(line(mainKey, [])).toBe("New threads");
    expect(line(spareKey, [])).toBeNull();
  });
});
