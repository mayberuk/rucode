import type {
  AccountPoolBook,
  PoolBookAccount,
  PoolBookMembership,
  PoolBookPool,
} from "@t3tools/contracts/accountPools";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageAccountReading } from "@t3tools/contracts/usageLedger";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as rules from "@t3tools/shared/accountPools";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import { accountPoolPageModel, poolForecast } from "./accountPoolPage.ts";
import { syncPoolBooks } from "./accountPools.ts";

const environmentId = EnvironmentId.make("laptop");
const home = AccountPoolKey.make("home");
const spare = AccountPoolKey.make("spare");
const a = AccountKey.make("a");
const b = AccountKey.make("b");
const c = AccountKey.make("c");
const now = DateTime.makeUnsafe("2026-12-20T12:00:00Z");
const stamp = { at: 10, by: environmentId };
const existence = { removed: false, stamp };
const account = (key: AccountKey): PoolBookAccount => ({
  key,
  provider: "codex",
  owner: "personal",
  kind: "plan",
  existence,
  settings: { name: key, color: "#4f7ee0", icon: "star", stamp },
});
const pool = (id: AccountPoolKey): PoolBookPool => ({
  id,
  provider: "codex",
  existence: { ...existence, replacedBy: null },
  settings: {
    name: null,
    owner: "personal",
    keep: { _tag: "percent", left: 2 },
    switchAutomatically: true,
    stamp,
  },
});
const member = (accountKey: AccountKey, poolId = home, backup = false): PoolBookMembership => ({
  accountKey,
  poolId,
  existence: { ...existence, crossingAcceptedAt: null },
  settings: { backup, order: 0, keep: null, stamp },
});
const instance = (key: AccountKey) => ProviderInstanceId.make("on-" + key);
const book = {
  ...emptyPoolBook(),
  accounts: [account(a), account(b), account(c)],
  pools: [pool(home), pool(spare)],
  memberships: [member(a), member(c, home, true), member(b), member(b, spare)],
};
const sync = (value: AccountPoolBook) =>
  syncPoolBooks([{ environmentId, snapshot: { state: "ready", book: value, conversion: null } }]);
const reading = (
  accountKey: AccountKey,
  days: number,
  activeSessions: number,
): UsageAccountReading => ({
  accountKey,
  providerInstanceIds: [instance(accountKey)],
  activeSessions,
  lastReadingAt: now,
  limitedUntil: null,
  windows: [
    {
      windowId: "seven_day",
      kind: "weekly",
      label: "Week",
      observedAt: now,
      stale: false,
      usedPercent: 25,
      resetsAt: DateTime.add(now, { days }),
      windowDurationMins: 10080,
      pointsPerHour: null,
      pace: null,
      runsOutAt: null,
      unusedAtResetPercent: null,
    },
  ],
});
const input = {
  sync: sync(book),
  now,
  signIns: [a, b].map((accountKey) => ({
    accountKey,
    instanceId: instance(accountKey),
    environmentId,
    status: "signedIn" as const,
    origin: "addAccount" as const,
    mismatchKind: null,
    observedAccountKey: accountKey,
    loginExpiresAt: null,
    checkedAt: now,
    boundaryOverride: false,
    eligibleForAutomatic: true,
  })),
  readings: { _tag: "ready", values: [reading(a, 5, 1), reading(b, 2, 3), reading(c, 1, 0)] },
} as const;
const order = (page: ReturnType<typeof accountPoolPageModel>) =>
  page.pools.map(({ id, rows }) => [id, rows.map(({ accountKey }) => accountKey)]);

describe("account pool page", () => {
  it("orders by reset then backup, shares a row across pools and counts its usage once", () => {
    const page = accountPoolPageModel(input);
    expect(page.state).toEqual({ _tag: "ready" });
    expect(order(page)).toEqual([
      [home, [b, a, c]],
      [spare, [b]],
    ]);
    expect(page.totals).toEqual({
      accounts: 3,
      activeSessions: 4,
      weeklyLeftPercent: 225,
      unknownWeeklyAccounts: 0,
    });
    expect(
      accountPoolPageModel({
        ...input,
        readings: { _tag: "ready", values: [reading(a, 5, 1), reading(c, 1, 0)] },
      }).totals,
    ).toMatchObject({ weeklyLeftPercent: 150, unknownWeeklyAccounts: 1 });
    expect(page.machines).toEqual(input.sync.machines);
    expect(page.lines).toEqual([
      { environmentId, poolId: home, accountKey: b, instanceId: instance(b) },
      { environmentId, poolId: home, accountKey: a, instanceId: instance(a) },
      { environmentId, poolId: spare, accountKey: b, instanceId: instance(b) },
    ]);
    expect(page.problems).toEqual([
      { poolId: home, accountKey: c, reason: "signedOut", backAt: null },
    ]);
  });

  it("keeps the line to a machine whose login expires soon", () => {
    const expiring = input.signIns.map((signIn) => ({ ...signIn, status: "expiring" as const }));
    expect(accountPoolPageModel({ ...input, signIns: expiring }).lines).toHaveLength(3);
  });

  it("shows read-only books without making them a sync source or destination", () => {
    const viewer = syncPoolBooks([
      { environmentId, snapshot: { state: "readOnly", book, conversion: null } },
    ]);
    const page = accountPoolPageModel({ ...input, sync: viewer });
    expect(viewer.book).toBeNull();
    expect(viewer.targets).toEqual([]);
    expect(page.state).toEqual({ _tag: "ready" });
    expect(page.readOnly).toBe(true);
    expect(order(page)).toEqual([
      [home, [b, a, c]],
      [spare, [b]],
    ]);
    expect(page.problems).toContainEqual({ environmentId, reason: "readOnly" });
    expect(poolForecast(page, spare)).toMatchObject({ _tag: "ready" });
    const empty = syncPoolBooks([
      { environmentId, snapshot: { state: "readOnly", book: emptyPoolBook(), conversion: null } },
    ]);
    expect(accountPoolPageModel({ ...input, sync: empty, previous: page }).state).toEqual({
      _tag: "empty",
      action: null,
    });
  });

  it("only forecasts the open pool", () => {
    using forecast = vi.spyOn(rules, "forecastPoolRuns");
    const page = accountPoolPageModel(input);
    expect(forecast).not.toHaveBeenCalled();
    expect(poolForecast(page, spare)).toEqual({
      _tag: "ready",
      runs: [{ accountKey: b, from: now }],
    });
    expect(forecast.mock.calls.map(([facts]) => facts.poolId)).toEqual([spare]);
    expect(poolForecast(page, AccountPoolKey.make("gone"))).toEqual({
      _tag: "failed",
      reason: "poolNotFound",
    });
    expect(forecast).toHaveBeenCalledTimes(1);
  });

  it.each(["loading", "failed", "unknown"] as const)(
    "preserves prior order while readings are %s",
    (_tag) => {
      const previous = accountPoolPageModel(input);
      const page = accountPoolPageModel({
        ...input,
        now: DateTime.add(now, { days: 3 }),
        previous,
        readings: { _tag },
      });
      const state = _tag === "loading" ? { _tag } : { _tag, action: "retry" };
      expect(page.state).toEqual(state);
      expect(order(page)).toEqual([
        [home, [b, a, c]],
        [spare, [b]],
      ]);
      expect(poolForecast(page, home)).toEqual(state);
    },
  );

  it("distinguishes first load and failure from confirmed empty, and shows rows after retry", () => {
    const empty = { ...input, sync: sync(emptyPoolBook()), signIns: [] };
    expect(accountPoolPageModel({ ...empty, readings: { _tag: "loading" } }).state).toEqual({
      _tag: "loading",
    });
    expect(accountPoolPageModel({ ...empty, readings: { _tag: "failed" } }).state).toEqual({
      _tag: "failed",
      action: "retry",
    });
    expect(
      accountPoolPageModel({ ...empty, readings: { _tag: "ready", values: [] } }).state,
    ).toEqual({ _tag: "empty", action: "addAccount" });
    expect(order(accountPoolPageModel(input))).toEqual([
      [home, [b, a, c]],
      [spare, [b]],
    ]);
  });

  it("does not confirm an empty fleet before a second machine answers", () => {
    const pending = syncPoolBooks([
      { environmentId, snapshot: { state: "ready", book: emptyPoolBook(), conversion: null } },
      { environmentId: EnvironmentId.make("pending"), snapshot: "loading" },
    ]);
    expect(accountPoolPageModel({ ...input, sync: pending }).state).toEqual({ _tag: "loading" });
  });

  it("does not present an unavailable book as empty", () => {
    let previous = accountPoolPageModel(input);
    for (const snapshot of ["offline", "loading", "failed"] as const) {
      const page = accountPoolPageModel({
        ...input,
        sync: syncPoolBooks([{ environmentId, snapshot }]),
      });
      expect(page.state).toEqual(
        snapshot === "loading"
          ? { _tag: "loading" }
          : { _tag: snapshot === "offline" ? "unknown" : "failed", action: "retry" },
      );
      expect(page.problems).toEqual([{ environmentId, reason: snapshot }]);
      previous = accountPoolPageModel({
        sync: syncPoolBooks([{ environmentId, snapshot }]),
        now: DateTime.add(now, { days: 3 }),
        readings: { _tag: "ready", values: [] },
        signIns: [],
        previous,
      });
      expect(previous.state).toEqual(page.state);
      expect(order(previous)).toEqual([
        [home, [b, a, c]],
        [spare, [b]],
      ]);
      expect(previous.lines).toHaveLength(3);
    }
    expect(
      accountPoolPageModel({ ...input, previous, sync: sync(emptyPoolBook()) }).accounts,
    ).toEqual([]);
  });
});
