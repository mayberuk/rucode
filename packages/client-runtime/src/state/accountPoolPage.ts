import type { AccountPoolBook } from "@t3tools/contracts/accountPools";
import type { AccountKey, AccountPoolKey, AccountSignIn } from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageAccountReading } from "@t3tools/contracts/usageLedger";
import { mergePoolBooks } from "@t3tools/shared/accountPoolBook";
import {
  forecastPoolRuns,
  orderPool,
  poolCandidates,
  type PoolAccountFacts,
} from "@t3tools/shared/accountPools";
import type * as DateTime from "effect/DateTime";
import type { syncPoolBooks } from "./accountPools.ts";

export type AccountPoolSelection =
  | { readonly _tag: "pool"; readonly poolId: AccountPoolKey }
  | { readonly _tag: "account"; readonly poolId: AccountPoolKey; readonly accountKey: AccountKey }
  | { readonly _tag: "machine"; readonly environmentId: EnvironmentId }
  | null;

type Readings =
  | { readonly _tag: "ready"; readonly values: ReadonlyArray<UsageAccountReading> }
  | { readonly _tag: "loading" | "failed" | "unknown" };

type PageState =
  | { readonly _tag: "ready" }
  | { readonly _tag: "loading" }
  | { readonly _tag: "failed" | "unknown"; readonly action: "retry" }
  | { readonly _tag: "empty"; readonly action: "addAccount" | null };

function pageState(state: Readings["_tag"], count: number, readOnly: boolean): PageState {
  switch (state) {
    case "failed":
    case "unknown":
      return { _tag: state, action: "retry" };
    case "loading":
      return { _tag: state };
    case "ready":
      return count === 0
        ? { _tag: "empty", action: readOnly ? null : "addAccount" }
        : { _tag: state };
  }
}

type PageFacts = Omit<PoolAccountFacts, "signIns"> & {
  readonly signIns: ReadonlyArray<AccountSignIn & { readonly environmentId: EnvironmentId }>;
};

export function accountPoolPageModel(input: {
  readonly sync: ReturnType<typeof syncPoolBooks>;
  readonly readings: Readings;
  readonly previous?: { readonly facts: PageFacts | null };
  readonly signIns: PageFacts["signIns"];
  readonly now: DateTime.Utc;
}) {
  const { sync, readings } = input;
  const { machines } = sync;
  const previous = input.previous?.facts;
  const displayBook =
    sync.book ??
    machines.reduce<AccountPoolBook | null>((book, { snapshot }) => {
      if (typeof snapshot === "string" || snapshot.state !== "readOnly") return book;
      return book ? mergePoolBooks(book, snapshot.book) : snapshot.book;
    }, null);
  const readOnly = sync.book === null;
  let facts: PageFacts | null = null;
  if (displayBook) {
    facts = {
      book: displayBook,
      signIns: input.signIns,
      readings: readings._tag === "ready" ? readings.values : (previous?.readings ?? []),
      now: readings._tag === "ready" ? input.now : (previous?.now ?? input.now),
      model: null,
      turnedOff: new Set(),
      withoutModel: new Set(),
      withoutMemory: new Set(),
    };
  } else if (
    machines.some(
      ({ snapshot }) => snapshot === "offline" || snapshot === "loading" || snapshot === "failed",
    )
  ) {
    facts = previous ?? null;
  }
  const book = facts?.book;
  const signIns = facts?.signIns ?? [];
  const byKey = new Map(facts?.readings.map((value) => [value.accountKey, value]));
  const accounts = book?.accounts.filter((account) => !account.existence.removed) ?? [];
  const accountsByKey = new Map(accounts.map((account) => [account.key, account]));
  const state = pageState(
    displayBook && sync.state !== "loading" ? readings._tag : sync.state,
    accounts.length,
    readOnly,
  );
  const pools = (book?.pools ?? [])
    .filter((pool) => !pool.existence.removed)
    .map((pool) => {
      const rows = facts === null ? [] : orderPool(poolCandidates({ ...facts, poolId: pool.id }));
      return {
        ...pool,
        rows: rows.map((row) => ({
          ...row,
          account: accountsByKey.get(row.accountKey)!,
          reading: byKey.get(row.accountKey) ?? null,
        })),
      };
    });
  const lines = pools.flatMap(({ id: poolId, rows }) =>
    rows.flatMap(({ accountKey }) =>
      signIns
        .filter(
          (signIn) =>
            signIn.accountKey === accountKey &&
            (signIn.status === "signedIn" || signIn.status === "expiring"),
        )
        .map(({ environmentId, instanceId }) => ({
          environmentId,
          poolId,
          accountKey,
          instanceId,
        })),
    ),
  );
  const problems = [
    ...sync.notUpdated,
    ...pools.flatMap(({ id: poolId, rows }) =>
      rows.flatMap(({ accountKey, block, backAt }) =>
        block === null ? [] : [{ poolId, accountKey, reason: block, backAt }],
      ),
    ),
  ];
  const weekly = new Map(
    pools.flatMap(({ rows }) => rows.map((row) => [row.accountKey, row.leftPercent] as const)),
  );
  const weeklyValues = [...weekly.values()];
  const totals = {
    accounts: accounts.length,
    activeSessions: accounts.reduce(
      (sum, { key }) => sum + (byKey.get(key)?.activeSessions ?? 0),
      0,
    ),
    weeklyLeftPercent: weeklyValues.reduce<number>((sum, value) => sum + (value ?? 0), 0),
    unknownWeeklyAccounts: weeklyValues.filter((value) => value === null).length,
  };
  return { state, readOnly, machines, accounts, pools, lines, problems, totals, facts };
}

export function poolForecast(
  page: ReturnType<typeof accountPoolPageModel>,
  poolId: AccountPoolKey,
) {
  if (page.state._tag !== "ready") return page.state;
  if (page.facts === null) return { _tag: "unknown", action: "retry" } as const;
  if (!page.pools.some((pool) => pool.id === poolId))
    return { _tag: "failed", reason: "poolNotFound" } as const;
  return { _tag: "ready", runs: forecastPoolRuns({ ...page.facts, poolId }) } as const;
}
