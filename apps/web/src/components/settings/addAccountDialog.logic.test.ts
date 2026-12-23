import {
  AccountKey,
  AccountPoolKey,
  EnvironmentId,
  ProviderInstanceId,
  type AccountReadBack,
  type AccountRegistryEntry,
  type AccountSignIn,
} from "@t3tools/contracts";
import type { AccountFleet, AccountFleetAccount } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  accountDisplayLabel,
  addAccountReducer,
  confirmPlan,
  currentReadBack,
  currentSignIn,
  fanOutUpdate,
  initialAddAccountState,
  instancesToDiscard,
  isSignedIn,
  needsPrepare,
  needsReadBack,
  otherMachines,
  planDisplayName,
  poolChoices,
  poolDisplayName,
  prepareStatus,
  runningEnvironmentId,
  signInNeedsOverride,
  suggestedDraft,
  type AccountDraft,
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
const newPersonalKey = AccountKey.make("claudeAgent:4444444444444444:none");
const newWorkKey = AccountKey.make("claudeAgent:5555555555555555:org-work");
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

function readBack(overrides: Partial<AccountReadBack> = {}): AccountReadBack {
  return {
    instanceId: prepared.instanceId,
    identity: {
      provider: "claudeAgent",
      accountKey: newPersonalKey,
      organizationId: null,
      planKind: "individual",
      plan: "max",
      loginExpiresAt: null,
    },
    registered: null,
    derivedPoolKey: personalClaude,
    machineVerdict: "allowed",
    ...overrides,
  };
}

const personalDraft: AccountDraft = {
  label: "Personal 3",
  icon: "house",
  color: "#d0802b",
  poolKey: personalClaude,
};

const ref = ({ environmentId, instanceId }: PreparedSignIn) => ({ environmentId, instanceId });

const run = (state: AddAccountState, ...actions: AddAccountAction[]) =>
  actions.reduce(addAccountReducer, state);

const start = () => initialAddAccountState({ kind: "add", environmentId: devboxBiruk });
const atSignIn = () => run(start(), { type: "next" }, { type: "prepared", signIn: prepared });
const signedIn = () => run(atSignIn(), { type: "signedIn", signIn: prepared });
const atConfirm = (back: AccountReadBack = readBack(), draft: AccountDraft = personalDraft) =>
  run(
    signedIn(),
    { type: "next" },
    { type: "readBackSucceeded", environmentId: devboxBiruk, readBack: back, draft },
  );
const confirmedEntry = entry({ key: newPersonalKey, label: "Personal 3", color: "#d0802b" });
const atOtherMachines = () =>
  run(
    atConfirm(),
    { type: "confirmStarted" },
    {
      type: "confirmed",
      entry: confirmedEntry,
      signIn: prepared,
      poolOverride: false,
      boundaryOverride: false,
    },
  );

describe("add account steps", () => {
  it("starts on step 1 with Claude and the machine the caller chose", () => {
    const state = start();
    expect(state.step).toBe(0);
    expect(state.provider).toBe("claudeAgent");
    expect(state.environmentId).toBe(devboxBiruk);
    expect(initialAddAccountState({ kind: "add", provider: "codex" }).provider).toBe("codex");
  });

  it("refuses Next on step 1 until a machine is chosen", () => {
    const state = initialAddAccountState({ kind: "add" });
    expect(run(state, { type: "next" }).step).toBe(0);
    expect(
      run(state, { type: "selectMachine", environmentId: macBook }, { type: "next" }).step,
    ).toBe(1);
  });

  it("moves to step 2 and starts preparing the sign-in folder on Next", () => {
    const state = run(start(), { type: "next" });
    expect(state.step).toBe(1);
    expect(prepareStatus(state)).toEqual({ status: "running" });
    expect(needsPrepare(state)).toBe(false);
    expect(currentSignIn(state)).toBeNull();
  });

  it("settles preparing on the prepared sign-in", () => {
    const state = atSignIn();
    expect(currentSignIn(state)).toEqual(prepared);
    expect(prepareStatus(state)).toEqual({ status: "idle" });
  });

  it("settles preparing on the failure and runs it again on Try again", () => {
    const failed = run(
      start(),
      { type: "next" },
      {
        type: "prepareFailed",
        provider: "claudeAgent",
        environmentId: devboxBiruk,
        message: "devbox · biruk refused",
      },
    );
    expect(prepareStatus(failed)).toEqual({ status: "failed", message: "devbox · biruk refused" });
    expect(prepareStatus(run(failed, { type: "retryPrepare" }))).toEqual({ status: "running" });
  });

  it("ignores a preparing failure for a machine the owner already left", () => {
    const state = run(
      start(),
      { type: "next" },
      {
        type: "prepareFailed",
        provider: "claudeAgent",
        environmentId: macBook,
        message: "MacBook refused",
      },
    );
    expect(prepareStatus(state)).toEqual({ status: "running" });
  });

  it("refuses Next on step 2 until the sign-in completes, then reads the account back", () => {
    expect(run(atSignIn(), { type: "next" }).step).toBe(1);
    const state = run(signedIn(), { type: "next" });
    expect(state.step).toBe(2);
    expect(currentReadBack(state)).toEqual({ status: "running" });
  });

  it("settles the read-back on the identity and the suggested values", () => {
    const state = atConfirm();
    expect(currentReadBack(state)).toEqual({ status: "done", value: readBack() });
    expect(state.draft).toEqual(personalDraft);
    expect(needsReadBack(state)).toBe(false);
  });

  it("settles the read-back on its error and reads again on Try again", () => {
    const failed = run(
      signedIn(),
      { type: "next" },
      {
        type: "readBackFailed",
        environmentId: devboxBiruk,
        instanceId: prepared.instanceId,
        message: "This login is not a subscription.",
      },
    );
    expect(currentReadBack(failed)).toEqual({
      status: "failed",
      message: "This login is not a subscription.",
    });
    expect(needsReadBack(failed)).toBe(true);
    expect(currentReadBack(run(failed, { type: "retryReadBack" }))).toEqual({ status: "running" });
  });

  it("drops a sign-in the machine no longer has and prepares a fresh one on Try again", () => {
    const gone = run(
      signedIn(),
      { type: "next" },
      {
        type: "readBackFailed",
        environmentId: devboxBiruk,
        instanceId: prepared.instanceId,
        message: "The provider instance is unavailable.",
        instanceGone: true,
      },
    );
    expect(gone.step).toBe(1);
    expect(currentSignIn(gone)).toBeNull();
    expect(isSignedIn(gone, ref(prepared))).toBe(false);
    expect(prepareStatus(gone)).toEqual({
      status: "failed",
      message: "The provider instance is unavailable.",
    });
    const retrying = run(gone, { type: "retryPrepare" });
    expect(prepareStatus(retrying)).toEqual({ status: "running" });
    const fresh = { ...prepared, instanceId: ProviderInstanceId.make("claudeAgent_account_3") };
    expect(currentSignIn(run(retrying, { type: "prepared", signIn: fresh }))).toEqual(fresh);
  });

  it("keeps another machine's preparation when a late read-back reports the first instance gone", () => {
    const gone = {
      type: "readBackFailed",
      environmentId: devboxBiruk,
      instanceId: prepared.instanceId,
      message: "The provider instance is unavailable.",
      instanceGone: true,
    } as const;
    const onMacBook = run(
      signedIn(),
      { type: "next" },
      { type: "back" },
      { type: "back" },
      { type: "selectMachine", environmentId: macBook },
      { type: "next" },
      gone,
    );
    expect(onMacBook.step).toBe(1);
    expect(onMacBook.prepared).toEqual([]);
    expect(isSignedIn(onMacBook, ref(prepared))).toBe(false);
    expect(onMacBook.readBack).toBeNull();
    expect(prepareStatus(onMacBook)).toEqual({ status: "running" });

    const failed = run(onMacBook, {
      type: "prepareFailed",
      provider: "claudeAgent",
      environmentId: macBook,
      message: "MacBook refused",
    });
    expect(prepareStatus(failed)).toEqual({ status: "failed", message: "MacBook refused" });
    expect(prepareStatus(run(failed, { type: "retryPrepare" }))).toEqual({ status: "running" });
  });

  it("returns to a fresh prepare when Confirm finds the instance gone", () => {
    const gone = run(
      atConfirm(),
      { type: "confirmStarted" },
      {
        type: "readBackFailed",
        environmentId: devboxBiruk,
        instanceId: prepared.instanceId,
        message: "The provider instance is unavailable.",
        instanceGone: true,
      },
    );
    expect(gone.step).toBe(1);
    expect(gone.confirming).toBeNull();
    expect(gone.prepared).toEqual([]);
    expect(currentSignIn(gone)).toBeNull();
    expect(currentReadBack(gone)).toEqual({ status: "idle" });
    expect(prepareStatus(gone)).toEqual({
      status: "failed",
      message: "The provider instance is unavailable.",
    });
  });

  it.each([
    { name: "step 2 to step 1", state: atSignIn, to: 0 },
    { name: "step 3 to step 2", state: () => atConfirm(), to: 1 },
    { name: "step 4 to step 3", state: atOtherMachines, to: 2 },
  ])("Back moves from $name", ({ state, to }) => {
    expect(run(state(), { type: "back" }).step).toBe(to);
  });

  it("has no Back on step 1 or when it opened on another machine's sign-in", () => {
    expect(run(start(), { type: "back" }).step).toBe(0);
    const elsewhere = initialAddAccountState({ kind: "signInElsewhere", accountKey: workKey });
    expect(elsewhere.step).toBe(3);
    expect(run(elsewhere, { type: "back" }).step).toBe(3);
  });

  it("jumps back to an earlier step only", () => {
    const state = atConfirm();
    expect(run(state, { type: "goToStep", step: 0 }).step).toBe(0);
    expect(run(state, { type: "goToStep", step: 3 }).step).toBe(2);
  });

  it("never discards a completed sign-in on Back and reuses it on Next", () => {
    const state = run(signedIn(), { type: "back" });
    expect(state.signedIn).toEqual([ref(prepared)]);
    expect(instancesToDiscard(state, new Set([devboxBiruk]))).toEqual([prepared]);
    expect(needsPrepare(state)).toBe(false);
    const forward = run(state, { type: "next" });
    expect(forward.step).toBe(1);
    expect(prepareStatus(forward)).toEqual({ status: "idle" });
    expect(currentSignIn(forward)).toEqual(prepared);
  });

  it("prepares a new folder when the owner picks another machine", () => {
    const state = run(
      atSignIn(),
      { type: "back" },
      {
        type: "selectMachine",
        environmentId: macBook,
      },
    );
    expect(currentSignIn(state)).toBeNull();
    expect(needsPrepare(state)).toBe(true);
  });

  it("only changes provider or machine on step 1", () => {
    expect(run(atSignIn(), { type: "selectProvider", provider: "codex" }).provider).toBe(
      "claudeAgent",
    );
    expect(run(atSignIn(), { type: "selectMachine", environmentId: macBook }).environmentId).toBe(
      devboxBiruk,
    );
  });
});

describe("cancel discards what the dialog created", () => {
  const connected = new Set([devboxBiruk, devboxWork, macBook]);
  it.each([
    { name: "step 1", state: start, discard: [] },
    { name: "step 2 while preparing", state: () => run(start(), { type: "next" }), discard: [] },
    { name: "step 2", state: atSignIn, discard: [prepared] },
    { name: "step 3", state: () => atConfirm(), discard: [prepared] },
    { name: "step 4 after Add account", state: atOtherMachines, discard: [] },
  ])("at $name", ({ state, discard }) => {
    expect(instancesToDiscard(state(), connected)).toEqual(discard);
  });

  it("keeps an unconfirmed sign-in on another machine in the discard list", () => {
    const onMacBook: PreparedSignIn = {
      ...prepared,
      environmentId: macBook,
      instanceId: ProviderInstanceId.make("claudeAgent_account_1"),
    };
    const state = run(
      atOtherMachines(),
      { type: "machineStarted", environmentId: macBook, boundaryOverride: false },
      { type: "machinePrepared", signIn: onMacBook },
    );
    expect(instancesToDiscard(state, connected)).toEqual([onMacBook]);
  });

  it("tells apart two machines that name their sign-in the same", () => {
    const sameIdOnMacBook: PreparedSignIn = { ...prepared, environmentId: macBook };
    const both = run(
      atSignIn(),
      { type: "back" },
      { type: "selectMachine", environmentId: macBook },
      { type: "next" },
      { type: "prepared", signIn: sameIdOnMacBook },
    );
    expect(both.prepared).toEqual([prepared, sameIdOnMacBook]);
    expect(currentSignIn(both)).toEqual(sameIdOnMacBook);
    expect(instancesToDiscard(both, new Set([devboxBiruk, macBook]))).toEqual([
      prepared,
      sameIdOnMacBook,
    ]);
  });

  it("keeps a machine's sign-in apart from another machine's confirmed one of the same name", () => {
    const sameIdOnMacBook: PreparedSignIn = { ...prepared, environmentId: macBook };
    const state = run(
      atOtherMachines(),
      { type: "machineStarted", environmentId: macBook, boundaryOverride: false },
      { type: "machinePrepared", signIn: sameIdOnMacBook },
    );
    expect(instancesToDiscard(state, new Set([devboxBiruk, macBook]))).toEqual([sameIdOnMacBook]);
  });

  it("does not count another machine's finished sign-in or read-back as this one's", () => {
    const sameIdOnMacBook: PreparedSignIn = { ...prepared, environmentId: macBook };
    const state = run(
      signedIn(),
      { type: "next" },
      { type: "back" },
      { type: "back" },
      { type: "selectMachine", environmentId: macBook },
      { type: "next" },
      { type: "prepared", signIn: sameIdOnMacBook },
    );
    expect(isSignedIn(state, sameIdOnMacBook)).toBe(false);
    expect(run(state, { type: "next" }).step).toBe(1);
    expect(currentReadBack(state)).toEqual({ status: "idle" });
  });

  it("skips a machine that is no longer connected", () => {
    expect(instancesToDiscard(atSignIn(), new Set([macBook]))).toEqual([]);
    expect(runningEnvironmentId(atSignIn())).toBe(devboxBiruk);
    expect(runningEnvironmentId(start())).toBeNull();
    expect(runningEnvironmentId(atOtherMachines())).toBeNull();
  });
});

describe("pool override", () => {
  it("blocks Add account when a personal account goes into a work pool", () => {
    const state = run(atConfirm(), { type: "selectPool", poolKey: workClaude });
    expect(confirmPlan(state)).toEqual({
      poolMismatch: true,
      outsideMachine: false,
      overriding: false,
      canConfirm: false,
      label: "Personal 3",
    });
    expect(run(state, { type: "confirmStarted" }).confirming).toBeNull();
  });

  it("allows Add anyway once the owner confirms the stated risk", () => {
    const state = run(
      atConfirm(),
      { type: "selectPool", poolKey: workClaude },
      {
        type: "overridePool",
      },
    );
    expect(confirmPlan(state)).toMatchObject({ canConfirm: true, overriding: true });
  });

  it("clears the override on Use the derived pool or another pool choice", () => {
    const overridden = run(
      atConfirm(),
      { type: "selectPool", poolKey: workClaude },
      {
        type: "overridePool",
      },
    );
    const derived = run(overridden, { type: "useDerivedPool" });
    expect(derived.draft?.poolKey).toBe(personalClaude);
    expect(derived.poolOverride).toBe(false);
    expect(confirmPlan(derived)).toMatchObject({ poolMismatch: false, canConfirm: true });
    expect(run(overridden, { type: "selectPool", poolKey: otherOrgClaude }).poolOverride).toBe(
      false,
    );
  });

  it("does not record an override for a pool of the account's own scope", () => {
    expect(run(atConfirm(), { type: "overridePool" }).poolOverride).toBe(false);
  });

  it("blocks a work account going into a personal pool the same way", () => {
    const workBack = readBack({
      identity: { ...readBack().identity, accountKey: newWorkKey, planKind: "organization" },
      derivedPoolKey: workClaude,
    });
    const state = atConfirm(workBack, { ...personalDraft, poolKey: personalClaude });
    expect(confirmPlan(state)).toMatchObject({ poolMismatch: true, canConfirm: false });
  });

  it("marks step 4 Override after Add anyway", () => {
    const state = run(
      atConfirm(),
      { type: "selectPool", poolKey: workClaude },
      { type: "overridePool" },
      { type: "confirmStarted" },
      {
        type: "confirmed",
        entry: confirmedEntry,
        signIn: prepared,
        poolOverride: true,
        boundaryOverride: false,
      },
    );
    expect(state.step).toBe(3);
    expect(state.confirmed).toEqual({
      entry: confirmedEntry,
      environmentId: devboxBiruk,
      poolOverride: true,
      boundaryOverride: false,
    });
    expect(atOtherMachines().confirmed?.poolOverride).toBe(false);
  });

  it("records the machine whose sign-in was confirmed when Back changed the chosen machine mid-confirm", () => {
    const state = run(
      atConfirm(),
      { type: "confirmStarted" },
      { type: "back" },
      { type: "back" },
      { type: "selectMachine", environmentId: macBook },
      {
        type: "confirmed",
        entry: confirmedEntry,
        signIn: prepared,
        poolOverride: false,
        boundaryOverride: false,
      },
    );
    expect(state.confirmed?.environmentId).toBe(devboxBiruk);
  });
});

describe("machine boundary override", () => {
  const outside = () => atConfirm(readBack({ machineVerdict: "outsideBoundary" }));
  it("refuses Add account on a machine outside the account's scope", () => {
    expect(confirmPlan(outside())).toMatchObject({
      outsideMachine: true,
      canConfirm: false,
      overriding: false,
    });
  });

  it("allows Sign in anyway once the owner chooses it", () => {
    const state = run(outside(), { type: "overrideBoundary" });
    expect(confirmPlan(state)).toMatchObject({ canConfirm: true, overriding: true });
    const done = run(
      state,
      { type: "confirmStarted" },
      {
        type: "confirmed",
        entry: confirmedEntry,
        signIn: prepared,
        poolOverride: false,
        boundaryOverride: true,
      },
    );
    expect(done.confirmed?.boundaryOverride).toBe(true);
  });

  it("records no boundary override on a machine that fits", () => {
    expect(run(atConfirm(), { type: "overrideBoundary" }).boundaryOverride).toBe(false);
  });

  it("takes the override back, blocking Add account again", () => {
    const overridden = run(outside(), { type: "overrideBoundary" });
    expect(overridden.boundaryOverride).toBe(true);
    const cleared = run(overridden, { type: "clearBoundaryOverride" });
    expect(cleared.boundaryOverride).toBe(false);
    expect(confirmPlan(cleared)).toMatchObject({ canConfirm: false, overriding: false });
  });

  it("leaves the state unchanged when clearing an override that is not set", () => {
    const state = outside();
    expect(run(state, { type: "clearBoundaryOverride" })).toBe(state);
  });

  it("settles a refused confirm on its message and allows another try", () => {
    const state = run(
      atConfirm(),
      { type: "confirmStarted" },
      {
        type: "confirmFailed",
        message: "The login changed.",
      },
    );
    expect(state.confirming).toEqual({ status: "failed", message: "The login changed." });
    expect(confirmPlan(state).canConfirm).toBe(true);
  });

  it("confirms an empty label as no label", () => {
    const state = run(atConfirm(), { type: "editDraft", patch: { label: "   " } });
    expect(confirmPlan(state).label).toBeNull();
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
    expect(runningEnvironmentId(reauth())).toBe(macBook);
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
      atOtherMachines(),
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
    expect(done.confirmedInstances).toEqual([ref(prepared), ref(onMacBook)]);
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
      atOtherMachines(),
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
      atOtherMachines(),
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
      atOtherMachines(),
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
    expect(atOtherMachines().othersRevealed).toBe(false);
    expect(run(atOtherMachines(), { type: "revealOtherMachines" }).othersRevealed).toBe(true);
  });

  it.each([
    ["no machine named", {}, null, false],
    ["a machine inside the boundary", { environmentId: devboxWork }, devboxWork, false],
    [
      "a machine the owner overrode the boundary for",
      { environmentId: macBook, boundaryOverride: true },
      macBook,
      true,
    ],
  ] as const)(
    "opens Sign in elsewhere on the machine a canvas drop named: %s",
    (_case, drop, environmentId, revealed) => {
      const state = initialAddAccountState({
        kind: "signInElsewhere",
        accountKey: workKey,
        ...drop,
      });
      expect(state.step).toBe(3);
      expect(state.environmentId).toBe(environmentId);
      expect(state.othersRevealed).toBe(revealed);
      expect(state.machines).toEqual({});
    },
  );
});

describe("suggested values", () => {
  it("labels a new personal Claude account by its ordinal with an unused colour", () => {
    expect(suggestedDraft(readBack(), fleet)).toEqual({
      label: "Personal 3",
      icon: "house",
      color: "#d0802b",
      poolKey: personalClaude,
    });
  });

  it("labels the first work account Work", () => {
    const back = readBack({
      identity: { ...readBack().identity, accountKey: newWorkKey, planKind: "organization" },
      derivedPoolKey: otherOrgClaude,
    });
    const empty: AccountFleet = { machines: [], accounts: [], pools: [] };
    expect(suggestedDraft(back, empty)).toEqual({
      label: "Work",
      icon: "briefcase",
      color: "#9a5bd8",
      poolKey: otherOrgClaude,
    });
  });

  it("keeps a known account's label, icon, colour and pool", () => {
    const back = readBack({
      identity: { ...readBack().identity, accountKey: spareKey },
    });
    expect(suggestedDraft(back, fleet)).toEqual({
      label: "Spare",
      icon: "leaf",
      color: "#4f7ee0",
      poolKey: personalClaude,
    });
  });

  it("keeps an unnamed known account unnamed", () => {
    const unnamed = { ...spare, label: null };
    const back = readBack({ identity: { ...readBack().identity, accountKey: spareKey } });
    expect(suggestedDraft(back, { ...fleet, accounts: [main, unnamed] }).label).toBe("");
    expect(accountDisplayLabel(unnamed, { ...fleet, accounts: [main, unnamed] })).toBe(
      "Personal 2",
    );
  });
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

  it("uses the owner's pool name", () => {
    const named = {
      ...fleet,
      pools: fleet.pools.map((pool) =>
        pool.key === workClaude ? { ...pool, name: "Day job" } : pool,
      ),
    };
    expect(poolDisplayName(workClaude, "claudeAgent", named)).toBe("Day job");
  });

  it("offers the provider's pools plus the derived one", () => {
    expect(poolChoices(fleet, "claudeAgent", otherOrgClaude)).toEqual([
      personalClaude,
      workClaude,
      otherOrgClaude,
    ]);
    expect(poolChoices(fleet, "codex", personalCodex)).toEqual([personalCodex]);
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

describe("fan out an edit of a known account", () => {
  const onMacBook = {
    ...work,
    signIns: [signIn(workKey, devboxWork, "claudeAgent"), signIn(workKey, macBook, "claudeAgent")],
  };

  it("sends the new values to the other machines holding the account", () => {
    expect(fanOutUpdate(onMacBook, { ...work, label: "Day job" }, macBook)).toEqual({
      environmentIds: [devboxWork],
      patch: {
        label: "Day job",
        icon: "briefcase",
        color: "#c2569a",
        poolKey: workClaude,
        poolOverride: false,
      },
    });
  });

  it("sends nothing when nothing changed or nobody else holds it", () => {
    expect(fanOutUpdate(onMacBook, work, macBook)).toBeNull();
    expect(fanOutUpdate(null, work, macBook)).toBeNull();
    expect(fanOutUpdate(main, { ...main, label: "Home" }, devboxBiruk)).toBeNull();
  });
});
