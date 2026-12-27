import type {
  AccountPoolSelection,
  accountPoolPageModel,
} from "@t3tools/client-runtime/state/accountPoolPage";
import type {
  AccountKey,
  AccountPoolEdit,
  AccountPoolKey,
  AccountProvider,
  EnvironmentId,
  MachineAccountScope,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { choosePoolAccount, poolCandidates, resolveThreadPool } from "@t3tools/shared/accountPools";
import type * as DateTime from "effect/DateTime";
import { useState } from "react";

export type PageModel = ReturnType<typeof accountPoolPageModel>;
export type Pool = PageModel["pools"][number];
export type Member = Pool["rows"][number];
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
  accountName?: (key: AccountKey) => string;
  poolName?: (key: AccountPoolKey) => string;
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
  onConversion: (action: "undo" | "dismiss" | "convertAgain") => void;
}

export type DialogTarget =
  | { kind: "add"; poolId: AccountPoolKey; accountKey: AccountKey; backup?: boolean }
  | { kind: "delete"; poolId: AccountPoolKey }
  | { kind: "remove"; accountKey: AccountKey };

export type Display = PageProps & {
  machines: ReadonlyArray<Machine>;
  accountLabel: (account: Account) => string;
  poolLabel: (pool: Pool) => string;
  disabled: boolean;
  openDialog: (target: DialogTarget) => void;
};

export const providerName = (provider: AccountProvider) =>
  provider === "codex" ? "Codex" : "Claude";

function machineDefaults(
  { facts, pools }: PageModel,
  environmentId: EnvironmentId,
): Machine["defaults"] {
  if (!facts) return [];
  const signIns = facts.signIns.filter((s) => s.environmentId === environmentId);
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
    const candidates = poolCandidates({ ...facts, signIns, poolId: pool.id });
    const next = choosePoolAccount(
      pool.settings.switchAutomatically ? candidates : candidates.filter((c) => !c.backup),
    );
    return [{ provider, poolId: pool.id, accountKey: next?.accountKey ?? null }];
  });
}

export function usePageMachines(model: PageModel, info: PageProps["machineInfo"]) {
  const [last, setLast] = useState<{ model: PageModel; machines: ReadonlyArray<Machine> } | null>(
    null,
  );
  const machines = model.machines.map((machine) => {
    const { environmentId, snapshot } = machine;
    const previous = last?.machines.find((m) => m.environmentId === environmentId);
    const defaults =
      (typeof snapshot === "string" || last?.model === model) && previous
        ? previous.defaults
        : machineDefaults(model, environmentId);
    return { ...machine, ...info(environmentId), defaults };
  });
  // A live peer can change defaults and usage while this machine is disconnected.
  if (last?.model !== model) setLast({ model, machines });
  return machines;
}

export function reorder(pool: Pool, from: number, to: number, onEdit: PageProps["onEdit"]) {
  const keys = pool.rows.filter((row) => row.backup).map((row) => row.accountKey);
  if (from === to || from < 0 || from >= keys.length || to < 0 || to >= keys.length) return;
  const [key] = keys.splice(from, 1);
  keys.splice(to, 0, key!);
  onEdit({ _tag: "reorderBackup", poolId: pool.id, accountKeys: keys });
}
