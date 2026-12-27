import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type {
  AccountKey,
  AccountPoolBook,
  AccountPoolKey,
  AccountProvider,
  AccountRegistrySnapshot,
  EnvironmentId,
} from "@t3tools/contracts";
import { poolResolver } from "@t3tools/shared/accountPoolBook";
import { resolveThreadPool } from "@t3tools/shared/accountPools";

export interface ProjectPools {
  readonly environmentId: EnvironmentId;
  readonly projectId: string;
  readonly pools: Partial<Record<AccountProvider, AccountPoolKey>>;
}

type Shell = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "projectId"
  | "providerInstanceId"
  | "accountPool"
  | "accountChoice"
  | "archivedAt"
>;

/** What uses each pool and account, for the questions asked before one is deleted or removed. */
export function poolUse(input: {
  readonly book: AccountPoolBook;
  readonly shells: ReadonlyArray<Shell>;
  readonly snapshots: ReadonlyArray<AccountRegistrySnapshot>;
  readonly projects: ReadonlyArray<ProjectPools>;
}) {
  const { book, snapshots, projects } = input;
  const resolve = poolResolver(book);
  const threads = input.shells.flatMap((shell) => {
    if (shell.archivedAt !== null) return [];
    const { environmentId } = shell;
    const instance = book.instances.find(
      (row) => row.environmentId === environmentId && row.instanceId === shell.providerInstanceId,
    );
    const accountKey =
      snapshots
        .find((row) => row.environmentId === environmentId)
        ?.signIns.find(
          (row) => row.instanceId === (instance?.sharesLoginOf ?? shell.providerInstanceId),
        )?.accountKey ?? instance?.accountKey;
    const provider = book.accounts.find((row) => row.key === accountKey)?.provider;
    if (!accountKey || !provider) return [];
    const projectPoolId =
      projects.find(
        (row) => row.environmentId === environmentId && row.projectId === shell.projectId,
      )?.pools[provider] ?? null;
    const pool = resolveThreadPool({
      book,
      environmentId,
      provider,
      thread: shell,
      parentPoolId: null,
      projectPoolId,
    });
    const { accountChoice: choice } = shell;
    const chosenKey = choice && choice._tag !== "automatic" ? choice.accountKey : null;
    return [{ poolId: pool?.poolId, accountKey, chosenKey }];
  });
  return {
    ofPool: (id: AccountPoolKey) => ({
      threads: threads.filter((thread) => thread.poolId === id).length,
      projects: projects.filter(({ pools }) =>
        Object.values(pools).some((poolId) => resolve(poolId)?.id === id),
      ).length,
      machines: new Set(
        book.machineDefaults
          .filter((row) => resolve(row.poolId)?.id === id)
          .map((row) => row.environmentId),
      ).size,
    }),
    threadsOfAccount: (key: AccountKey) =>
      threads.filter((thread) => thread.accountKey === key || thread.chosenKey === key).length,
  };
}
