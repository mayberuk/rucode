import {
  AccountPoolKey,
  type AccountColor,
  type AccountIdentity,
  type AccountKey,
  type AccountPlanKind,
  type AccountPool,
  type AccountProvider,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
  type AccountScope,
  type AccountSignIn,
  type EnvironmentId,
  type MachineAccountScope,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export const ACCOUNT_COLORS: readonly AccountColor[] = [
  "#9a5bd8",
  "#4f7ee0",
  "#c2569a",
  "#1597a6",
  "#737a96",
  "#d0802b",
  "#3f9d5b",
  "#c74b4b",
];

export const ACCOUNT_EXPIRING_WITHIN_HOURS = 72;

export interface AccountFleetSignIn extends AccountSignIn {
  readonly environmentId: EnvironmentId;
}

export interface AccountFleetAccount extends AccountRegistryEntry {
  readonly signIns: ReadonlyArray<AccountFleetSignIn>;
}

export interface AccountFleetPool extends Omit<AccountPool, "accountKeys"> {
  readonly accountKeys: ReadonlyArray<AccountKey>;
}

export interface AccountFleet {
  readonly machines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly machineScope: MachineAccountScope;
    readonly hasPools?: boolean;
  }>;
  readonly accounts: ReadonlyArray<AccountFleetAccount>;
  readonly pools: ReadonlyArray<AccountFleetPool>;
}

export interface AccountAttentionItem {
  readonly kind: "mismatch" | "expired" | "signedOut" | "expiring" | "unknown";
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly accountKey: AccountKey;
  readonly at: DateTime.Utc | null;
}

const organizationPlans = new Set([
  "team",
  "business",
  "self_serve_business_prolite",
  "self_serve_business_usage_based",
  "enterprise",
  "ent26",
  "enterprise_cbp_automation",
  "enterprise_cbp_usage_based",
  "edu",
  "education",
  "edu_plus",
  "edu_pro",
]);

export function planKindFor(_provider: AccountProvider, plan: string | null): AccountPlanKind {
  return plan !== null && organizationPlans.has(plan) ? "organization" : "individual";
}

export function derivedPoolKey(
  account: Pick<AccountIdentity, "provider" | "planKind" | "organizationId">,
): AccountPoolKey {
  const { provider, planKind, organizationId } = account;
  return AccountPoolKey.make(
    planKind === "individual"
      ? `${provider}:personal`
      : `${provider}:org:${organizationId ?? "none"}`,
  );
}

export function effectivePoolKey(entry: AccountRegistryEntry): AccountPoolKey {
  return entry.poolOverride ?? derivedPoolKey(entry);
}

export function poolScopeOf(poolKey: AccountPoolKey): AccountScope {
  return poolKey.split(":", 2)[1] === "org" ? "work" : "personal";
}

export function machineVerdict(
  machineScope: MachineAccountScope,
  accountScope: AccountScope,
): "allowed" | "outsideBoundary" {
  return machineScope === "any" || machineScope === accountScope ? "allowed" : "outsideBoundary";
}

export function poolVerdict(
  account: Pick<AccountIdentity, "provider" | "planKind" | "organizationId">,
  poolKey: AccountPoolKey,
): "allowed" | "outsideBoundary" {
  return poolScopeOf(poolKey) === poolScopeOf(derivedPoolKey(account))
    ? "allowed"
    : "outsideBoundary";
}

export function pickUnusedAccountColor(used: Iterable<AccountColor>): AccountColor {
  const usedColors = new Set(used);
  return ACCOUNT_COLORS.find((color) => !usedColors.has(color)) ?? ACCOUNT_COLORS[0]!;
}

export function suggestAccountLabelOrdinal(
  fleet: AccountFleet,
  scope: AccountScope,
  provider: AccountProvider,
): number {
  const matching = fleet.accounts.filter(
    (account) => account.scope === scope && account.provider === provider,
  );
  return matching.length + 1;
}

export function mergeAccountFleet(snapshots: ReadonlyArray<AccountRegistrySnapshot>): AccountFleet {
  const accounts = new Map<AccountKey, AccountRegistryEntry>();
  const signIns = new Map<AccountKey, AccountFleetSignIn[]>();
  const pools = new Map<AccountPoolKey, { pool: AccountPool; accountKeys: Set<AccountKey> }>();

  for (const snapshot of snapshots) {
    for (const entry of snapshot.accounts) {
      const previous = accounts.get(entry.key);
      if (!previous || DateTime.isGreaterThan(entry.updatedAt, previous.updatedAt)) {
        accounts.set(entry.key, entry);
      }
    }
    for (const signIn of snapshot.signIns) {
      const onMachine = { ...signIn, environmentId: snapshot.environmentId };
      const bindings = signIns.get(signIn.accountKey);
      if (bindings) bindings.push(onMachine);
      else signIns.set(signIn.accountKey, [onMachine]);
    }
    for (const pool of snapshot.pools) {
      const previous = pools.get(pool.key);
      if (!previous) {
        pools.set(pool.key, { pool, accountKeys: new Set(pool.accountKeys) });
        continue;
      }
      for (const accountKey of pool.accountKeys) previous.accountKeys.add(accountKey);
      if (
        pool.nameUpdatedAt !== null &&
        (previous.pool.nameUpdatedAt === null ||
          DateTime.isGreaterThan(pool.nameUpdatedAt, previous.pool.nameUpdatedAt))
      ) {
        previous.pool = pool;
      }
    }
  }

  return {
    machines: snapshots.map(({ environmentId, machineScope, hasPools }) => ({
      environmentId,
      machineScope,
      ...(hasPools === undefined ? {} : { hasPools }),
    })),
    accounts: [...accounts.values()].map((entry) => ({
      ...entry,
      signIns: signIns.get(entry.key) ?? [],
    })),
    pools: [...pools.values()].map(({ pool, accountKeys }) => ({
      ...pool,
      accountKeys: [...accountKeys],
    })),
  };
}

const attentionOrder: Record<AccountAttentionItem["kind"], number> = {
  mismatch: 0,
  expired: 1,
  signedOut: 2,
  unknown: 3,
  expiring: 4,
};

export function collectAccountAttention(
  fleet: AccountFleet,
  _now: DateTime.Utc,
): ReadonlyArray<AccountAttentionItem> {
  const items: AccountAttentionItem[] = [];
  for (const account of fleet.accounts) {
    for (const signIn of account.signIns) {
      const { status, accountKey, environmentId, instanceId, checkedAt, loginExpiresAt } = signIn;
      if (status === "signedIn") continue;
      items.push({
        kind: status,
        environmentId,
        instanceId,
        accountKey,
        at: status === "expired" || status === "expiring" ? loginExpiresAt : checkedAt,
      });
    }
  }
  return items.sort(
    (left, right) =>
      attentionOrder[left.kind] - attentionOrder[right.kind] ||
      left.environmentId.localeCompare(right.environmentId),
  );
}
