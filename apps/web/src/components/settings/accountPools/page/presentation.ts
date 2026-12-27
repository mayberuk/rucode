import type {
  AccountPoolSelection,
  accountPoolPageModel,
} from "@t3tools/client-runtime/state/accountPoolPage";
import { hasNoPools } from "@t3tools/client-runtime/state/accountPools";
import type {
  AccountKey,
  AccountPoolEdit,
  AccountPoolKey,
  AccountProvider,
  EnvironmentId,
  MachineAccountScope,
  ProviderInstanceId,
} from "@t3tools/contracts";
import {
  choosePoolAccount,
  poolCandidates,
  resolveThreadPool,
  signInsOutsideScope,
} from "@t3tools/shared/accountPools";
import type { AccountFleetSignIn } from "@t3tools/shared/accountRegistry";
import type * as DateTime from "effect/DateTime";
import { useState } from "react";

export type PageModel = ReturnType<typeof accountPoolPageModel>;
export type Pool = PageModel["pools"][number];
export type Member = Pool["rows"][number] & { signInUnknown?: boolean };
export type Account = PageModel["accounts"][number];
export type Selection = AccountPoolSelection;
export type Machine = PageModel["machines"][number] & {
  label: string;
  threads: number;
  scope: MachineAccountScope | null;
  manageable: boolean;
  defaults: ReadonlyArray<{
    provider: AccountProvider;
    poolId: AccountPoolKey;
    accountKey: AccountKey | null;
  }>;
};
export type EditState =
  | { _tag: "pending" | "saved" | "unknown" | "loading" }
  | { _tag: "failed"; reason: string };
export interface PageProps {
  model: PageModel;
  selection: Selection;
  onSelect: (next: Selection) => void;
  machineInfo: (id: EnvironmentId) => Pick<Machine, "label" | "threads" | "scope" | "manageable">;
  accountName?: (key: AccountKey) => string | undefined;
  poolName?: (key: AccountPoolKey) => string | undefined;
  poolImpact: (id: AccountPoolKey) => { threads: number; projects: number; machines: number };
  accountThreads: (key: AccountKey) => number;
  when: (at: DateTime.Utc) => string;
  editState?: EditState | undefined;
  onEdit: (edit: AccountPoolEdit) => void;
  onRetry: () => void;
  onAddAccount: (target: {
    poolId?: AccountPoolKey;
    accountKey?: AccountKey;
    environmentId?: EnvironmentId;
    instanceId?: ProviderInstanceId;
  }) => void;
  onNewPool: () => void;
  onSetScope: (id: EnvironmentId, scope: MachineAccountScope) => void;
  onConversion: (action: "undo" | "dismiss" | "convertAgain", only?: EnvironmentId) => void;
  signInsOn?: (id: EnvironmentId) => ReadonlyArray<{ name: string; signIn: AccountFleetSignIn }>;
}

export type DialogTarget =
  | { kind: "add"; poolId: AccountPoolKey; accountKey: AccountKey; backup?: boolean }
  | { kind: "delete"; poolId: AccountPoolKey }
  | { kind: "remove"; accountKey: AccountKey };

export type Display = PageProps & {
  machines: ReadonlyArray<Machine>;
  accountLabel: (account: Account) => string;
  poolLabel: (pool: Pool) => string;
  /** No pool change can be saved. Signing out does not need that. */
  disabled: boolean;
  /** A change is under way or its outcome is unknown. */
  busy: boolean;
  openDialog: (target: DialogTarget) => void;
};

/** Offline, loading, failed or too old: what this client knows about the machine is not current. */
export const isNotUpdated = ({ snapshot }: Pick<Machine, "snapshot">) =>
  typeof snapshot === "string";

/** Its sign-ins are unknown until its accounts arrive, which is also the only source of `scope`. */
export const hasUnknownSignIns = (machine: Pick<Machine, "snapshot" | "scope">) =>
  isNotUpdated(machine) || machine.scope === null;

/** Signing in records the account in the machine's pool file, which a read-only one refuses. */
export const canSignIn = ({ busy }: Pick<Display, "busy">, { manageable, snapshot }: Machine) =>
  !busy && manageable && (typeof snapshot === "string" || snapshot.state !== "readOnly");

export const providerName = (provider: AccountProvider) =>
  provider === "codex" ? "Codex" : "Claude";

function machineDefaults(
  { facts, pools }: PageModel,
  environmentId: EnvironmentId,
  scope: Machine["scope"],
): Machine["defaults"] {
  if (!facts) return [];
  const signIns = facts.signIns.filter((s) => s.environmentId === environmentId);
  const turnedOff = signInsOutsideScope(facts.book, scope ?? "any", signIns);
  return [...new Set(pools.map((pool) => pool.provider))].flatMap((provider) => {
    const choice = resolveThreadPool({
      book: facts.book,
      environmentId,
      provider,
      thread: {},
      parentPoolId: null,
      projectPoolId: null,
    });
    const pool = pools.find((p) => p.id === choice?.poolId);
    if (!pool) return [];
    const candidates = poolCandidates({ ...facts, signIns, turnedOff, poolId: pool.id });
    const next = choosePoolAccount(
      pool.settings.switchAutomatically ? candidates : candidates.filter((c) => !c.backup),
    );
    return [{ provider, poolId: pool.id, accountKey: next?.accountKey ?? null }];
  });
}

export function usePageMachines(model: PageModel, info: PageProps["machineInfo"]) {
  const [last, setLast] = useState<{
    model: PageModel;
    seen: ReadonlyMap<EnvironmentId, Machine["defaults"]>;
  } | null>(null);
  const seen = new Map(last?.seen);
  const machines = model.machines.map((machine) => {
    const { environmentId } = machine;
    const about = info(environmentId);
    const notUpdated = isNotUpdated(machine);
    // An offline machine's sign-ins are gone, so its line can only come from when it was connected.
    const noPools = hasNoPools(machine);
    const defaults = noPools
      ? []
      : ((notUpdated ? last?.seen.get(environmentId) : undefined) ??
        machineDefaults(model, environmentId, about.scope));
    if (!hasUnknownSignIns({ ...machine, ...about }) && model.facts) {
      seen.set(environmentId, defaults);
    }
    // An older machine sends no pools, yet its accounts can still be signed out.
    const manageable = about.manageable && (!notUpdated || noPools);
    return { ...machine, ...about, manageable, defaults };
  });
  if (last?.model !== model) setLast({ model, seen });
  return machines;
}

export function reorder(pool: Pool, from: number, to: number, onEdit: PageProps["onEdit"]) {
  const keys = pool.rows.filter((row) => row.backup).map((row) => row.accountKey);
  if (from === to || from < 0 || from >= keys.length || to < 0 || to >= keys.length) return;
  const [key] = keys.splice(from, 1);
  keys.splice(to, 0, key!);
  onEdit({ _tag: "reorderBackup", poolId: pool.id, accountKeys: keys });
}
