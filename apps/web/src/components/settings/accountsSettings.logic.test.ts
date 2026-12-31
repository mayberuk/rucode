import {
  AccountKey,
  AccountPoolKey,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
  type AccountSignIn,
} from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AccountFleet, AccountFleetAccount } from "@t3tools/shared/accountRegistry";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import {
  accountRowStatus,
  fleetLoad,
  poolGroups,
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

describe("fleetLoad", () => {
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
