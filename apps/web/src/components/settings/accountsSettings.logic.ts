import type {
  AccountPoolKey,
  AccountProvider,
  AccountRegistrySnapshot,
  AccountScope,
} from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  effectivePoolKey,
  poolScopeOf,
  type AccountFleet,
  type AccountFleetAccount,
  type AccountFleetSignIn,
} from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource, msg, part, plural } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { poolDisplayName } from "./addAccountDialog.logic";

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

interface AccountRowStatus {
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
  /** The machines that were read, as a list; null when every machine was. */
  readMachines: string | null = null,
): AccountRowStatus | null {
  if (account.signIns.length === 0) {
    const text =
      readMachines === null
        ? msg("Not signed in on any machine")
        : readMachines === ""
          ? msg("Couldn't check")
          : msg`Not signed in on ${{ machines: readMachines }}`;
    return { attention: false, text: resolve(text) };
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
