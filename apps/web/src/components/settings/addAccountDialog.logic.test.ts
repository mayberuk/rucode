import {
  AccountKey,
  AccountPoolKey,
  type AccountRegistryEntry,
  type AccountSignIn,
} from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AccountFleet, AccountFleetAccount } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  accountDisplayLabel,
  addAccountReducer,
  initialAddAccountState,
  instancesToDiscard,
  otherMachines,
  planDisplayName,
  poolDisplayName,
  signInNeedsOverride,
  type AddAccountAction,
  type AddAccountState,
  type PreparedSignIn,
} from "./addAccountDialog.logic";

const devboxBiruk = EnvironmentId.make("devbox-biruk");
const devboxWork = EnvironmentId.make("devbox-work");
const macBook = EnvironmentId.make("macbook");
const personalClaude = AccountPoolKey.make("claudeAgent:personal");
const workClaude = AccountPoolKey.make("claudeAgent:org:org-work");
const otherOrgClaude = AccountPoolKey.make("claudeAgent:org:org-other");
const personalCodex = AccountPoolKey.make("codex:personal");
const createdAt = DateTime.makeUnsafe("2026-12-01T10:00:00Z");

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
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  } satisfies AccountRegistryEntry;
}

function signIn(
  accountKey: AccountKey,
  environmentId: EnvironmentId,
  instance: string,
  status: AccountSignIn["status"] = "signedIn",
) {
  return {
    instanceId: ProviderInstanceId.make(instance),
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
  };
}

const mainKey = AccountKey.make("claudeAgent:1111111111111111:none");
const spareKey = AccountKey.make("claudeAgent:2222222222222222:none");
const workKey = AccountKey.make("claudeAgent:3333333333333333:org-work");
const proKey = AccountKey.make("codex:6666666666666666:none");
const plusKey = AccountKey.make("codex:7777777777777777:none");

const main: AccountFleetAccount = {
  ...entry({ key: mainKey, label: "Main", icon: "house", color: "#9a5bd8" }),
  signIns: [signIn(mainKey, devboxBiruk, "claudeAgent")],
};
const spare: AccountFleetAccount = {
  ...entry({
    key: spareKey,
    label: "Spare",
    icon: "leaf",
    color: "#4f7ee0",
    createdAt: DateTime.makeUnsafe("2026-12-02T10:00:00Z"),
  }),
  signIns: [signIn(spareKey, devboxBiruk, "claudeAgent_account_1")],
};
const work: AccountFleetAccount = {
  ...entry({
    key: workKey,
    organizationId: "org-work",
    planKind: "organization",
    plan: "team",
    scope: "work",
    label: "Work",
    icon: "briefcase",
    color: "#c2569a",
  }),
  signIns: [
    signIn(workKey, devboxWork, "claudeAgent"),
    signIn(workKey, macBook, "claudeAgent", "mismatch"),
  ],
};
const pro: AccountFleetAccount = {
  ...entry({
    key: proKey,
    provider: "codex",
    plan: "pro",
    label: "Pro",
    icon: "zap",
    color: "#1597a6",
  }),
  signIns: [signIn(proKey, devboxBiruk, "codex")],
};
const plus: AccountFleetAccount = {
  ...entry({
    key: plusKey,
    provider: "codex",
    plan: "plus",
    label: "Plus",
    icon: "feather",
    color: "#737a96",
  }),
  signIns: [signIn(plusKey, devboxBiruk, "codex_account_1", "expired")],
};

const fleet: AccountFleet = {
  machines: [
    { environmentId: devboxBiruk, machineScope: "personal" },
    { environmentId: devboxWork, machineScope: "work" },
    { environmentId: macBook, machineScope: "work" },
  ],
  accounts: [main, spare, work, pro, plus],
  pools: [
    {
      key: personalClaude,
      provider: "claudeAgent",
      scope: "personal",
      organizationId: null,
      name: null,
      nameUpdatedAt: null,
      accountKeys: [mainKey, spareKey],
    },
    {
      key: workClaude,
      provider: "claudeAgent",
      scope: "work",
      organizationId: "org-work",
      name: null,
      nameUpdatedAt: null,
      accountKeys: [workKey],
    },
    {
      key: personalCodex,
      provider: "codex",
      scope: "personal",
      organizationId: null,
      name: null,
      nameUpdatedAt: null,
      accountKeys: [proKey, plusKey],
    },
  ],
};

const prepared: PreparedSignIn = {
  environmentId: devboxBiruk,
  instanceId: ProviderInstanceId.make("claudeAgent_account_2"),
  provider: "claudeAgent",
  homePath: "/home/biruk/.t3/accounts/homes/claudeAgent_account_2",
};

const ref = ({ environmentId, instanceId }: PreparedSignIn) => ({ environmentId, instanceId });

const run = (state: AddAccountState, ...actions: AddAccountAction[]) =>
  actions.reduce(addAccountReducer, state);

const start = () => initialAddAccountState({ kind: "signInElsewhere", accountKey: workKey });

describe("cancel discards what the dialog created", () => {
  const connected = new Set([devboxBiruk, macBook]);
  const onMacBook: PreparedSignIn = { ...prepared, environmentId: macBook };
  const both = () =>
    run(
      start(),
      { type: "machineStarted", environmentId: devboxBiruk, boundaryOverride: true },
      { type: "machinePrepared", signIn: prepared },
      { type: "machineStarted", environmentId: macBook, boundaryOverride: false },
      { type: "machinePrepared", signIn: onMacBook },
    );

  it("tells apart two machines that name their sign-in the same", () => {
    expect(instancesToDiscard(start(), connected)).toEqual([]);
    expect(instancesToDiscard(both(), connected)).toEqual([prepared, onMacBook]);
    const confirmed = run(
      both(),
      { type: "machineSignedIn", environmentId: devboxBiruk },
      { type: "machineReadBack", environmentId: devboxBiruk, sameAccount: true },
      { type: "machineConfirmed", environmentId: devboxBiruk, instanceId: prepared.instanceId },
    );
    expect(instancesToDiscard(confirmed, connected)).toEqual([onMacBook]);
  });

  it("skips a machine that is no longer connected", () => {
    expect(instancesToDiscard(both(), new Set([macBook]))).toEqual([onMacBook]);
  });
});

describe("sign in again", () => {
  const reauth = () =>
    initialAddAccountState({
      kind: "signInAgain",
      environmentId: macBook,
      instanceId: ProviderInstanceId.make("claudeAgent"),
      accountKey: workKey,
    });

  it("confirms a matching login without further steps", () => {
    const state = run(
      reauth(),
      { type: "reauthSignedIn" },
      { type: "reauthReadBack", sameAccount: true },
      { type: "reauthConfirmed" },
    );
    expect(state.reauth).toEqual({ phase: "signedInAgain" });
  });

  it("offers a different login as a new account and Try again", () => {
    const different = run(
      reauth(),
      { type: "reauthSignedIn" },
      { type: "reauthReadBack", sameAccount: false },
    );
    expect(different.reauth).toEqual({ phase: "differentAccount" });
    expect(run(different, { type: "reauthResolving" }, { type: "reauthResolved" }).reauth).toEqual({
      phase: "registeredAsNew",
    });
    const again = run(different, { type: "reauthRetry" });
    expect(again.reauth).toEqual({ phase: "signingIn" });
    expect(again.reauthAttempt).toBe(1);
  });

  it("settles on a failure with Try again and keeps a finished result", () => {
    const failed = run(
      reauth(),
      { type: "reauthSignedIn" },
      {
        type: "reauthFailed",
        message: "Could not read the account.",
      },
    );
    expect(failed.reauth).toEqual({ phase: "failed", message: "Could not read the account." });
    expect(run(failed, { type: "reauthRetry" }).reauth).toEqual({ phase: "signingIn" });
    const done = run(
      reauth(),
      { type: "reauthSignedIn" },
      { type: "reauthReadBack", sameAccount: true },
      { type: "reauthConfirmed" },
      { type: "reauthFailed", message: "late" },
    );
    expect(done.reauth).toEqual({ phase: "signedInAgain" });
  });
});

describe("sign in on other machines", () => {
  const onMacBook: PreparedSignIn = {
    ...prepared,
    environmentId: macBook,
    instanceId: ProviderInstanceId.make("claudeAgent_account_1"),
  };
  const reading = () =>
    run(
      start(),
      { type: "machineStarted", environmentId: macBook, boundaryOverride: true },
      { type: "machinePrepared", signIn: onMacBook },
      { type: "machineSignedIn", environmentId: macBook },
    );

  it("runs prepare, sign in, read back and confirm on that machine", () => {
    expect(reading().machines[macBook]).toEqual({
      phase: "reading",
      instanceId: onMacBook.instanceId,
      boundaryOverride: true,
      attempt: 0,
    });
    const done = run(
      reading(),
      { type: "machineReadBack", environmentId: macBook, sameAccount: true },
      { type: "machineConfirmed", environmentId: macBook, instanceId: onMacBook.instanceId },
    );
    expect(done.machines[macBook]).toEqual({ phase: "signedIn" });
    expect(done.confirmedInstances).toEqual([ref(onMacBook)]);
  });

  it("retries a different account only when the machine's policy is known", () => {
    const different = run(reading(), {
      type: "machineReadBack",
      environmentId: macBook,
      sameAccount: false,
    });
    expect(different.machines[macBook]?.phase).toBe("differentAccount");
    const retry = {
      type: "machineRetry",
      environmentId: macBook,
      policyKnown: false,
      outside: false,
    } as const;
    expect(run(different, retry)).toBe(different);
    expect(
      run(different, { ...retry, policyKnown: true, outside: true }).machines[macBook],
    ).toEqual({
      phase: "signingIn",
      instanceId: onMacBook.instanceId,
      boundaryOverride: true,
      attempt: 1,
    });
  });

  const failedInside = () =>
    run(
      start(),
      { type: "machineStarted", environmentId: macBook, boundaryOverride: false },
      { type: "machinePrepared", signIn: onMacBook },
      { type: "machineFailed", environmentId: macBook, message: "MacBook refused" },
    );

  it("returns to the override prompt when retrying on a machine now outside the boundary", () => {
    const failed = run(failedInside(), { type: "revealOtherMachines" });
    const retry = {
      type: "machineRetry",
      environmentId: macBook,
      policyKnown: true,
      outside: true,
    } as const;
    const next = run(failed, retry);
    expect(next.machines[macBook]).toBeUndefined();
    expect(next.othersRevealed).toBe(true);
    expect(instancesToDiscard(next, new Set([macBook]))).toContainEqual(onMacBook);
  });

  it("starts another sign-in on retry when the machine stays inside the boundary", () => {
    const retry = {
      type: "machineRetry",
      environmentId: macBook,
      policyKnown: true,
      outside: false,
    } as const;
    expect(run(failedInside(), retry).machines[macBook]).toEqual({
      phase: "signingIn",
      instanceId: onMacBook.instanceId,
      boundaryOverride: false,
      attempt: 1,
    });
  });

  it("starts over from the override prompt when a running sign-in's machine is now outside the boundary", () => {
    const running = run(
      start(),
      { type: "machineStarted", environmentId: macBook, boundaryOverride: false },
      { type: "machinePrepared", signIn: onMacBook },
    );
    expect(signInNeedsOverride(running.machines[macBook], true)).toBe(true);
    expect(signInNeedsOverride(running.machines[macBook], false)).toBe(false);
    const overridden = run(running, {
      type: "machineStarted",
      environmentId: macBook,
      boundaryOverride: true,
    });
    expect(overridden.machines[macBook]).toEqual({ phase: "preparing", boundaryOverride: true });
    expect(signInNeedsOverride(overridden.machines[macBook], true)).toBe(false);
  });

  it("returns to the Sign in row when preparing that machine fails", () => {
    const failed = run(
      start(),
      { type: "machineStarted", environmentId: macBook, boundaryOverride: false },
      { type: "machineFailed", environmentId: macBook, message: "MacBook refused" },
    );
    expect(failed.machines[macBook]).toEqual({
      phase: "failed",
      message: "MacBook refused",
      instanceId: null,
      boundaryOverride: false,
      attempt: 0,
    });
    expect(
      run(failed, {
        type: "machineRetry",
        environmentId: macBook,
        policyKnown: true,
        outside: false,
      }).machines[macBook],
    ).toBeUndefined();
  });

  it("prepares a fresh sign-in on Try again when the machine dropped the instance", () => {
    const gone = run(reading(), {
      type: "machineFailed",
      environmentId: macBook,
      message: "The provider instance is unavailable.",
      instanceGone: true,
    });
    expect(gone.machines[macBook]).toMatchObject({ phase: "failed", instanceId: null });
    expect(
      run(gone, {
        type: "machineRetry",
        environmentId: macBook,
        policyKnown: true,
        outside: true,
      }).machines[macBook],
    ).toBeUndefined();
  });

  it("reveals the machines outside the boundary on Sign in there anyway", () => {
    expect(start().othersRevealed).toBe(false);
    expect(run(start(), { type: "revealOtherMachines" }).othersRevealed).toBe(true);
  });

  it.each([
    ["no machine named", {}, false],
    ["a machine inside the boundary", { environmentId: devboxWork }, false],
    [
      "a machine the owner overrode the boundary for",
      { environmentId: macBook, boundaryOverride: true },
      true,
    ],
  ] as const)(
    "opens Sign in elsewhere on the machine the caller named: %s",
    (_case, drop, revealed) => {
      const state = initialAddAccountState({
        kind: "signInElsewhere",
        accountKey: workKey,
        ...drop,
      });
      expect(state.othersRevealed).toBe(revealed);
      expect(state.machines).toEqual({});
    },
  );
});

describe("names", () => {
  it.each([
    {
      name: "personal Claude",
      key: personalClaude,
      provider: "claudeAgent" as const,
      expected: "Personal Claude",
    },
    {
      name: "personal Codex",
      key: personalCodex,
      provider: "codex" as const,
      expected: "Personal Codex",
    },
    {
      name: "first organization",
      key: workClaude,
      provider: "claudeAgent" as const,
      expected: "Work Claude",
    },
    {
      name: "a new organization",
      key: otherOrgClaude,
      provider: "claudeAgent" as const,
      expected: "Work Claude 2",
    },
    {
      name: "a new Codex organization",
      key: AccountPoolKey.make("codex:org:o"),
      provider: "codex" as const,
      expected: "Work Codex",
    },
  ])("names the $name pool", ({ key, provider, expected }) => {
    expect(poolDisplayName(key, provider, fleet)).toBe(expected);
  });

  it("labels an unnamed account by its place among accounts like it", () => {
    const unnamed = { ...spare, label: null };
    expect(accountDisplayLabel(unnamed, { ...fleet, accounts: [main, unnamed] })).toBe(
      "Personal 2",
    );
  });

  it("uses the owner's pool name", () => {
    const named = {
      ...fleet,
      pools: fleet.pools.map((pool) =>
        pool.key === workClaude ? { ...pool, name: "Day job" } : pool,
      ),
    };
    expect(poolDisplayName(workClaude, "claudeAgent", named)).toBe("Day job");
  });

  it.each([
    { provider: "claudeAgent" as const, plan: "max", expected: "Max" },
    { provider: "codex" as const, plan: "plus", expected: "ChatGPT Plus" },
    {
      provider: "codex" as const,
      plan: "self_serve_business_prolite",
      expected: "ChatGPT Self Serve Business Prolite",
    },
    { provider: "claudeAgent" as const, plan: null, expected: null },
  ])("names the $provider plan $plan", ({ provider, plan, expected }) => {
    expect(planDisplayName(provider, plan)).toBe(expected);
  });
});

describe("other machines", () => {
  const machines = [
    { environmentId: devboxBiruk, label: "devbox · biruk" },
    { environmentId: devboxWork, label: "devbox · work" },
    { environmentId: macBook, label: "MacBook" },
  ];

  it("offers a work account only on work machines that do not hold it yet", () => {
    expect(otherMachines({ fleet, accountKey: workKey, scope: "work", machines })).toEqual({
      signedIn: [machines[1]],
      offered: [machines[2]],
      outside: [machines[0]],
      unknown: [],
    });
  });

  it("keeps a personal account off work machines", () => {
    expect(otherMachines({ fleet, accountKey: mainKey, scope: "personal", machines })).toEqual({
      signedIn: [machines[0]],
      offered: [],
      outside: [machines[1], machines[2]],
      unknown: [],
    });
  });

  it("sets a machine the fleet has no snapshot for apart, neither offered nor outside", () => {
    const unknown = { environmentId: EnvironmentId.make("env-unknown"), label: "Unknown" };
    expect(
      otherMachines({
        fleet,
        accountKey: workKey,
        scope: "work",
        machines: [...machines, unknown],
      }),
    ).toEqual({
      signedIn: [machines[1]],
      offered: [machines[2]],
      outside: [machines[0]],
      unknown: [unknown],
    });
  });
});
