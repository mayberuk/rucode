import type { ExpectedPoolMove, PoolSwitchingState } from "@t3tools/shared/accountSwitching";
import type {
  AccountKey,
  AccountPoolKey,
  AccountProvider,
  AccountRegistrySnapshot,
  AccountScope,
  EnvironmentId,
} from "@t3tools/contracts";
import {
  derivedPoolKey,
  effectivePoolKey,
  poolScopeOf,
  type AccountAttentionItem,
  type AccountFleet,
  type AccountFleetAccount,
  type AccountFleetSignIn,
} from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { mSource, msg, part, plural } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { accountDisplayLabel, planDisplayName, poolDisplayName } from "./addAccountDialog.logic";

const DAY_MS = 86_400_000;

export interface MachineSnapshotResult {
  readonly environmentId: EnvironmentId;
  readonly result: AsyncResult.AsyncResult<AccountRegistrySnapshot, unknown>;
}

export interface FleetLoad {
  readonly snapshots: ReadonlyArray<AccountRegistrySnapshot>;
  readonly loading: ReadonlyArray<EnvironmentId>;
  readonly failed: ReadonlyArray<EnvironmentId>;
}

export function fleetLoad(results: ReadonlyArray<MachineSnapshotResult>): FleetLoad {
  const snapshots: AccountRegistrySnapshot[] = [];
  const loading: EnvironmentId[] = [];
  const failed: EnvironmentId[] = [];
  for (const { environmentId, result } of results) {
    if (result._tag === "Success") snapshots.push(result.value);
    else if (result._tag === "Failure") failed.push(environmentId);
    else loading.push(environmentId);
  }
  return { snapshots, loading, failed };
}

export type FleetPageState = "noMachines" | "loading" | "failed" | "empty" | "ready";

export function fleetPageState(load: FleetLoad, connectedCount: number): FleetPageState {
  if (connectedCount === 0) return "noMachines";
  const hasAccounts = load.snapshots.some((snapshot) => snapshot.accounts.length > 0);
  if (hasAccounts) return "ready";
  // A machine still loading may hold accounts, so empty waits for every machine to answer. A failed
  // machine leaves the skeleton so its error and Retry show while the others load.
  if (load.loading.length > 0) return load.failed.length > 0 ? "failed" : "loading";
  if (load.snapshots.length === 0) return "failed";
  return "empty";
}

/** The connected machines whose own registry holds this account or pool, which a fan-out edit reaches. */
export function environmentsHolding(
  snapshots: ReadonlyArray<AccountRegistrySnapshot>,
  target: { readonly accountKey: AccountKey } | { readonly poolKey: AccountPoolKey },
): ReadonlyArray<EnvironmentId> {
  return snapshots
    .filter((snapshot) =>
      "accountKey" in target
        ? snapshot.accounts.some((entry) => entry.key === target.accountKey)
        : snapshot.pools.some((pool) => pool.key === target.poolKey),
    )
    .map((snapshot) => snapshot.environmentId);
}

export interface PoolGroup {
  readonly key: AccountPoolKey;
  readonly provider: AccountProvider;
  readonly scope: AccountScope;
  readonly name: string;
  readonly named: boolean;
  readonly accounts: ReadonlyArray<AccountFleetAccount>;
}

const byCreation = (left: AccountFleetAccount, right: AccountFleetAccount) =>
  DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt) ||
  left.key.localeCompare(right.key);

const providerOrder: Record<AccountProvider, number> = { claudeAgent: 0, codex: 1 };

/**
 * One group per pool that holds an account, by each account's effective pool. Personal pools come
 * first, then work pools, each Claude before Codex. Accounts sit in creation order, which the owner
 * cannot change, so a pool reads the same on every client.
 */
export function poolGroups(fleet: AccountFleet, resolve: MessageResolver = mSource): PoolGroup[] {
  const members = new Map<AccountPoolKey, AccountFleetAccount[]>();
  for (const account of fleet.accounts.toSorted(byCreation)) {
    const key = effectivePoolKey(account);
    const list = members.get(key);
    if (list) list.push(account);
    else members.set(key, [account]);
  }
  const groups = [...members].map(([key, accounts]): PoolGroup => {
    const provider = accounts[0]!.provider;
    const named = fleet.pools.find((pool) => pool.key === key)?.name ?? null;
    return {
      key,
      provider,
      scope: poolScopeOf(key),
      name: poolDisplayName(key, provider, fleet, resolve),
      named: named !== null,
      accounts,
    };
  });
  const firstCreated = (group: PoolGroup) => DateTime.toEpochMillis(group.accounts[0]!.createdAt);
  return groups.toSorted(
    (left, right) =>
      Number(left.scope === "work") - Number(right.scope === "work") ||
      providerOrder[left.provider] - providerOrder[right.provider] ||
      firstCreated(left) - firstCreated(right) ||
      left.key.localeCompare(right.key),
  );
}

/** The pools an account can move to: every other pool of its provider, plus its own derived pool. */
export function moveTargets(
  account: AccountFleetAccount,
  groups: ReadonlyArray<PoolGroup>,
): ReadonlyArray<AccountPoolKey> {
  const current = effectivePoolKey(account);
  const keys = groups
    .filter((group) => group.provider === account.provider)
    .map((group) => group.key);
  const derived = derivedPoolKey(account);
  return [...new Set([...keys, derived])].filter((key) => key !== current);
}

/** The update a move sends: crossing between personal and work needs the owner's override. */
export function movePatch(account: AccountFleetAccount, poolKey: AccountPoolKey) {
  return {
    poolKey,
    poolOverride: poolScopeOf(poolKey) !== poolScopeOf(derivedPoolKey(account)),
  };
}

export function accountTitle(
  account: AccountFleetAccount,
  fleet: AccountFleet,
  resolve: MessageResolver = mSource,
): string {
  const label = accountDisplayLabel(account, fleet, resolve);
  const plan = planDisplayName(account.provider, account.plan);
  return plan ? `${label} · ${plan}` : label;
}

export function hasOverride(account: AccountFleetAccount): boolean {
  return account.poolOverride !== null || account.signIns.some((signIn) => signIn.boundaryOverride);
}

export interface AccountRowStatus {
  readonly attention: boolean;
  readonly text: string;
}

function signInProblem(signIn: AccountFleetSignIn, now: DateTime.Utc, resolve: MessageResolver) {
  switch (signIn.status) {
    case "signedIn":
      return null;
    case "expiring":
      return signIn.loginExpiresAt === null
        ? resolve(msg("Expires soon"))
        : expiresIn(signIn.loginExpiresAt, now, resolve);
    case "expired":
      return resolve(msg("Sign-in expired"));
    case "signedOut":
      return resolve(msg("Signed out"));
    case "mismatch":
      return signIn.mismatchKind === "otherOrganization"
        ? resolve(msg("Different organization"))
        : resolve(msg("Different account"));
    case "unknown":
      return resolve(msg("Couldn't check"));
  }
}

function expiresIn(at: DateTime.Utc, now: DateTime.Utc, resolve: MessageResolver): string {
  const days = Math.floor((DateTime.toEpochMillis(at) - DateTime.toEpochMillis(now)) / DAY_MS);
  if (days < 1) return resolve(msg("Expires in less than a day"));
  return resolve(
    msg`${plural(
      { count: days },
      {
        one: part`Expires in ${{ count: days }} day`,
        other: part`Expires in ${{ count: days }} days`,
      },
    )}`,
  );
}

/** A short status for an account row; null while every sign-in is healthy, so the row stays short. */
export function accountRowStatus(
  account: AccountFleetAccount,
  now: DateTime.Utc,
  resolve: MessageResolver = mSource,
): AccountRowStatus | null {
  if (account.signIns.length === 0) {
    return { attention: false, text: resolve(msg("Not signed in on any machine")) };
  }
  const problems = account.signIns.flatMap((signIn) => {
    const problem = signInProblem(signIn, now, resolve);
    return problem === null ? [] : [problem];
  });
  if (problems.length === 0) return null;
  if (problems.length === 1) return { attention: true, text: problems[0]! };
  return {
    attention: true,
    text: resolve(
      msg`${plural(
        { count: problems.length },
        {
          one: part`${{ count: problems.length }} sign-in problem`,
          other: part`${{ count: problems.length }} sign-in problems`,
        },
      )}`,
    ),
  };
}

export type AttentionAction = "signInAgain" | "review" | "checkAgain";

export interface AttentionCopy {
  readonly title: string;
  readonly action: AttentionAction;
}

export function attentionCopy(
  item: AccountAttentionItem,
  context: {
    readonly account: string;
    readonly machine: string;
    readonly mismatchKind: AccountFleetSignIn["mismatchKind"];
    readonly now: DateTime.Utc;
    /** The expiry as the user reads times, such as "yesterday at 21:10". */
    readonly when: (at: DateTime.Utc) => string;
  },
  resolve: MessageResolver = mSource,
): AttentionCopy {
  const { account, machine } = context;
  switch (item.kind) {
    case "expired":
      return {
        action: "signInAgain",
        title:
          item.at === null
            ? resolve(msg`${{ account }} sign-in expired`)
            : resolve(msg`${{ account }} sign-in expired ${{ when: context.when(item.at) }}`),
      };
    case "expiring": {
      if (item.at === null)
        return { action: "signInAgain", title: resolve(msg`${{ account }} expires soon`) };
      const days = Math.floor(
        (DateTime.toEpochMillis(item.at) - DateTime.toEpochMillis(context.now)) / DAY_MS,
      );
      return {
        action: "signInAgain",
        title:
          days < 1
            ? resolve(msg`${{ account }} expires in less than a day`)
            : resolve(
                msg`${plural(
                  { count: days },
                  {
                    one: part`${{ account }} expires in ${{ count: days }} day`,
                    other: part`${{ account }} expires in ${{ count: days }} days`,
                  },
                )}`,
              ),
      };
    }
    case "mismatch":
      return {
        action: "review",
        title:
          context.mismatchKind === "otherOrganization"
            ? resolve(msg`${{ machine }} signed in to a different organization`)
            : resolve(msg`${{ machine }} signed in to a different account`),
      };
    case "signedOut":
      return {
        action: "signInAgain",
        title: resolve(msg`${{ account }} signed out on ${{ machine }}`),
      };
    case "unknown":
      return {
        action: "checkAgain",
        title: resolve(msg`Couldn't check ${{ account }} on ${{ machine }}`),
      };
  }
}

/** How many accounts are signed in on a machine, counting each account once. */
export function machineAccountCount(fleet: AccountFleet, environmentId: EnvironmentId): number {
  return fleet.accounts.filter((account) =>
    account.signIns.some((signIn) => signIn.environmentId === environmentId),
  ).length;
}

/** A pool row's description; the switching half waits for a machine's settings. */
export function poolLine(
  scope: PoolGroup["scope"],
  state: PoolSwitchingState | null,
  accountCount: number,
  resolve: MessageResolver = mSource,
): string {
  const owner = resolve(scope === "personal" ? msg("Personal accounts") : msg("Work org"));
  if (state === null) return owner;
  // A provider that never switches automatically still reads "One account" while it has one.
  const label =
    accountCount < 2
      ? msg("One account")
      : {
          automatic: msg("Automatic"),
          off: msg("Switching off"),
          providerNotSwitchable: msg("Manual"),
          oneAccount: msg("One account"),
        }[state];
  return `${owner} · ${resolve(label)}`;
}

/** The expected move off this account, else whether new threads start on it, else null. */
export function accountSwitchingLine(
  input: {
    readonly accountKey: AccountKey;
    readonly newThreadKey: AccountKey | null;
    readonly moves: ReadonlyArray<ExpectedPoolMove>;
    readonly nameOf: (accountKey: AccountKey) => string;
    readonly when: (at: DateTime.Utc) => string;
  },
  resolve: MessageResolver = mSource,
): string | null {
  const move = input.moves.find((candidate) => candidate.fromAccountKey === input.accountKey);
  if (move === undefined) {
    return input.accountKey === input.newThreadKey ? resolve(msg("New threads")) : null;
  }
  const account = input.nameOf(move.toAccountKey);
  const percent = move.moveAtLeftPercent;
  return move.at === null
    ? resolve(msg`To ${{ account }} · at ${{ percent }}% left`)
    : resolve(
        msg`To ${{ account }} · at ${{ percent }}% left · about ${{ time: input.when(move.at) }}`,
      );
}
