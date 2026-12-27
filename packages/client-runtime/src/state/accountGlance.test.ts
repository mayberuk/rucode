import {
  ACCOUNT_ICON_NAMES,
  AccountKey,
  AccountPoolKey,
  AccountRegistryError,
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type AccountReadBack,
  type AccountRegistrySnapshot,
  type AccountSignInStatus,
  type AccountSwitchReason,
  type AccountSwitchRecord,
  type ThreadAccountMode,
  type UsageAccountReading,
  type UsageFleetRead,
  type UsageWindowForecast,
} from "@t3tools/contracts";
import {
  ACCOUNT_COLORS,
  type AccountFleet,
  type AccountFleetAccount,
  type AccountFleetPool,
} from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { describe, expect, it } from "vite-plus/test";

import {
  accountConfirmDefaults,
  accountGlance,
  accountReadingsOf,
  accountSwitchView,
  boundInstanceIds,
  combineAccountSnapshots,
  uniformAutomaticSwitching,
} from "./accountGlance.ts";

const devbox = EnvironmentId.make("devbox-biruk");
const macBook = EnvironmentId.make("macbook");

const main = AccountKey.make("claudeAgent:0000000000000000:none");
const spare = AccountKey.make("claudeAgent:1111111111111111:none");
const work = AccountKey.make("claudeAgent:2222222222222222:org-1");
const pro = AccountKey.make("codex:3333333333333333:none");
const plus = AccountKey.make("codex:4444444444444444:none");
const codexMain = AccountKey.make("codex:0000000000000000:none");
const codexSpare = AccountKey.make("codex:1111111111111111:none");

const days = { Wed: 23, Thu: 24, Fri: 25, Sat: 26, Sun: 27, Mon: 28, Tue: 29 } as const;

/** `"Thu 14:05"` is in the week of 21 December 2026, the mock's week. */
function at(time: string): DateTime.Utc {
  const [day, clock] = time.split(" ") as [keyof typeof days, string];
  const seconds = clock.length === 5 ? `${clock}:00` : clock;
  return DateTime.makeUnsafe(`2026-12-${days[day]}T${seconds}Z`);
}
const now = at("Thu 14:05");
const on = DEFAULT_ACCOUNT_SWITCHING_SETTINGS;
const off = { ...on, automatic: false };

const instance = (id: string) => ProviderInstanceId.make(id);

function account(
  key: AccountKey,
  label: string | null,
  extra: {
    readonly icon?: AccountFleetAccount["icon"];
    readonly color?: string;
    readonly createdAt?: string;
    readonly instanceId?: string;
    readonly signIns?: ReadonlyArray<{
      readonly environmentId?: EnvironmentId;
      readonly status?: AccountSignInStatus;
      readonly loginExpiresAt?: string;
    }>;
  } = {},
): AccountFleetAccount {
  const [provider, , organization] = key.split(":") as ["claudeAgent" | "codex", string, string];
  const isWork = organization !== "none";
  const instanceId = instance(
    extra.instanceId ?? (label ?? key).toLowerCase().replaceAll(/[^a-z0-9_-]/g, "-"),
  );
  return {
    key,
    provider,
    organizationId: isWork ? organization : null,
    planKind: isWork ? "organization" : "individual",
    plan: null,
    scope: isWork ? "work" : "personal",
    label,
    icon: extra.icon ?? "house",
    color: extra.color ?? "#9a5bd8",
    poolOverride: null,
    createdAt: at(extra.createdAt ?? "Wed 10:00"),
    updatedAt: at("Wed 10:00"),
    signIns: (extra.signIns ?? [{}]).map(
      ({ environmentId = devbox, status = "signedIn", loginExpiresAt }) => ({
        environmentId,
        instanceId,
        accountKey: key,
        origin: "addAccount" as const,
        status,
        mismatchKind: status === "mismatch" ? ("otherOrganization" as const) : null,
        observedAccountKey: key,
        loginExpiresAt: loginExpiresAt === undefined ? null : at(loginExpiresAt),
        boundaryOverride: false,
        eligibleForAutomatic: status === "signedIn" || status === "expiring",
        checkedAt: at("Thu 14:00"),
      }),
    ),
  };
}

function poolsOf(accounts: ReadonlyArray<AccountFleetAccount>): ReadonlyArray<AccountFleetPool> {
  const keys = new Map<string, AccountFleetAccount[]>();
  for (const member of accounts) {
    const key =
      member.planKind === "individual"
        ? `${member.provider}:personal`
        : `${member.provider}:org:${member.organizationId}`;
    keys.set(key, [...(keys.get(key) ?? []), member]);
  }
  return [...keys].map(([key, members]) => ({
    key: AccountPoolKey.make(key),
    provider: members[0]!.provider,
    scope: members[0]!.scope,
    organizationId: members[0]!.organizationId,
    name: null,
    nameUpdatedAt: null,
    accountKeys: members.map((member) => member.key),
  }));
}

function fleetOf(...accounts: ReadonlyArray<AccountFleetAccount>): AccountFleet {
  return {
    machines: [
      { environmentId: devbox, machineScope: "any" },
      { environmentId: macBook, machineScope: "work" },
    ],
    accounts,
    pools: poolsOf(accounts),
  };
}

const mainAccount = account(main, "Main", { createdAt: "Wed 10:00" });
const spareAccount = account(spare, "Spare", {
  icon: "leaf",
  color: "#4f7ee0",
  createdAt: "Wed 10:01",
});
const workAccount = account(work, "Work", {
  icon: "briefcase",
  color: "#c2569a",
  createdAt: "Wed 10:02",
  signIns: [{}, { environmentId: macBook, status: "mismatch" }],
});
const proAccount = account(pro, "Pro", { icon: "zap", color: "#1597a6", createdAt: "Wed 10:03" });
const plusAccount = account(plus, "Plus", {
  icon: "feather",
  color: "#737a96",
  createdAt: "Wed 10:04",
  signIns: [{ status: "expired", loginExpiresAt: "Wed 21:10" }],
});

const mockFleet = fleetOf(workAccount, proAccount, plusAccount, spareAccount, mainAccount);
const switchableFleet = fleetOf(
  account(codexMain, "Main", { createdAt: "Wed 10:00" }),
  account(codexSpare, "Spare", { createdAt: "Wed 10:01" }),
);

function window(
  kind: "session" | "weekly",
  leftPercent: number,
  resetsAt: string,
  extra: Partial<UsageWindowForecast> = {},
): UsageWindowForecast {
  return {
    windowId: kind === "weekly" ? "seven_day" : "five_hour",
    kind,
    label: kind,
    usedPercent: 100 - leftPercent,
    resetsAt: at(resetsAt),
    windowDurationMins: kind === "weekly" ? 10_080 : 300,
    observedAt: at("Thu 14:00"),
    stale: false,
    pointsPerHour: null,
    pace: null,
    runsOutAt: null,
    unusedAtResetPercent: null,
    ...extra,
  };
}

function reading(
  accountKey: AccountKey,
  windows: ReadonlyArray<UsageWindowForecast>,
  input: { readonly activeSessions?: number; readonly limitedUntil?: string } = {},
): UsageAccountReading {
  return {
    accountKey,
    providerInstanceIds: [],
    windows,
    limitedUntil: input.limitedUntil === undefined ? null : at(input.limitedUntil),
    activeSessions: input.activeSessions ?? 0,
    lastReadingAt: at("Thu 14:00"),
  };
}

const mainReading = (key: AccountKey) =>
  reading(
    key,
    [
      window("session", 12, "Thu 15:40", {
        pointsPerHour: 144 / 13,
        runsOutAt: at("Thu 15:10"),
        pace: "ahead",
      }),
      window("weekly", 29, "Fri 09:00", { pointsPerHour: 2, runsOutAt: at("Fri 04:35") }),
    ],
    { activeSessions: 9 },
  );
const spareReading = (key: AccountKey) =>
  reading(key, [
    window("session", 88, "Thu 18:10"),
    window("weekly", 62, "Mon 11:00", { unusedAtResetPercent: 20 }),
  ]);
const workReading = reading(
  work,
  [
    window("session", 9, "Thu 16:20", { pointsPerHour: 15.6, runsOutAt: at("Thu 14:40") }),
    window("weekly", 47, "Sun 22:00"),
  ],
  { activeSessions: 7 },
);
const proReading = reading(
  pro,
  [window("session", 78, "Thu 17:55"), window("weekly", 72, "Tue 08:00")],
  { activeSessions: 2 },
);
const plusReading = reading(plus, [
  window("weekly", 42, "Tue 08:00", { observedAt: at("Wed 21:00"), stale: true }),
]);
const mockReadings = [mainReading(main), spareReading(spare), workReading, proReading, plusReading];
const switchableReadings = [mainReading(codexMain), spareReading(codexSpare)];

const glance = (fleet: AccountFleet, readings: ReadonlyArray<UsageAccountReading>, settings = on) =>
  accountGlance({ fleet, readings, settings, now });

const rowOf = (pools: ReturnType<typeof accountGlance>, key: AccountKey) =>
  pools.flatMap((pool) => pool.rows).find((row) => row.accountKey === key)!;

/** One account on its own, so only the field under test varies. */
const soloRow = (
  extra: Parameters<typeof account>[2],
  readings: ReadonlyArray<UsageAccountReading>,
) => glance(fleetOf(account(pro, "Pro", extra)), readings)[0]!.rows[0]!;

describe("accountGlance", () => {
  it("orders pools personal first, Claude before Codex, and rows by label", () => {
    expect(
      glance(mockFleet, mockReadings).map((pool) => ({
        key: pool.key,
        provider: pool.provider,
        scope: pool.scope,
        name: pool.name,
        defaultName: pool.defaultName,
        switching: pool.switching,
        rows: pool.rows.map((row) => [row.label, row.defaultLabel]),
      })),
    ).toEqual([
      {
        key: "claudeAgent:personal",
        provider: "claudeAgent",
        scope: "personal",
        name: null,
        defaultName: { scope: "personal", provider: "claudeAgent", ordinal: 1 },
        switching: "automatic",
        rows: [
          ["Main", { scope: "personal", ordinal: 1 }],
          ["Spare", { scope: "personal", ordinal: 2 }],
        ],
      },
      {
        key: "codex:personal",
        provider: "codex",
        scope: "personal",
        name: null,
        defaultName: { scope: "personal", provider: "codex", ordinal: 1 },
        switching: "automatic",
        rows: [
          ["Plus", { scope: "personal", ordinal: 2 }],
          ["Pro", { scope: "personal", ordinal: 1 }],
        ],
      },
      {
        key: "claudeAgent:org:org-1",
        provider: "claudeAgent",
        scope: "work",
        name: null,
        defaultName: { scope: "work", provider: "claudeAgent", ordinal: 1 },
        switching: "oneAccount",
        rows: [["Work", { scope: "work", ordinal: 1 }]],
      },
    ]);
  });

  it("numbers same-kind pools and unlabelled accounts by when they were created", () => {
    const newer = AccountKey.make("claudeAgent:5555555555555555:org-1");
    const older = AccountKey.make("claudeAgent:6666666666666666:org-2");
    const fleet = fleetOf(
      account(newer, null, { createdAt: "Wed 12:00" }),
      account(older, null, { createdAt: "Wed 11:00" }),
      account(AccountKey.make("claudeAgent:7777777777777777:org-2"), null, {
        createdAt: "Wed 13:00",
      }),
    );
    expect(
      glance(fleet, []).map((pool) => [
        pool.key,
        pool.defaultName.ordinal,
        pool.rows[0]!.label,
        pool.rows[0]!.defaultLabel.ordinal,
      ]),
    ).toEqual([
      ["claudeAgent:org:org-2", 1, null, 1],
      ["claudeAgent:org:org-1", 2, null, 2],
    ]);
  });

  it("covers a switching pool until the weekly reset, handing Main off to Spare", () => {
    const [pool] = glance(switchableFleet, switchableReadings);
    expect(pool!.switching).toBe("automatic");
    expect(pool!.coverage).toEqual({ coveredUntil: at("Fri 09:00"), gap: null, waiting: [] });
    expect(rowOf([pool!], codexMain)).toEqual({
      accountKey: codexMain,
      label: "Main",
      defaultLabel: { scope: "personal", ordinal: 1 },
      icon: "house",
      color: "#9a5bd8",
      plan: null,
      fiveHour: {
        windowId: "five_hour",
        kind: "session",
        leftPercent: 12,
        resetsAt: at("Thu 15:40"),
        pace: "ahead",
        stale: false,
      },
      weekly: {
        windowId: "seven_day",
        kind: "weekly",
        leftPercent: 29,
        resetsAt: at("Fri 09:00"),
        pace: null,
        stale: false,
      },
      state: { _tag: "inUse", agents: 9 },
      // 7 points to the 5% move point at 144/13 points an hour is 37 m 55 s after 14:05.
      forecast: {
        _tag: "handsOff",
        toAccountKey: codexSpare,
        at: at("Thu 14:42:55"),
        refillsAt: at("Thu 15:40"),
      },
      signInTarget: null,
    });
    expect(rowOf([pool!], codexSpare)).toMatchObject({
      state: { _tag: "next" },
      forecast: { _tag: "unusedAtReset", percent: 20 },
    });
  });

  it("forecasts Main's run-out and marks no account next with switching off", () => {
    const [pool] = glance(switchableFleet, switchableReadings, off);
    expect(pool!.switching).toBe("off");
    expect(pool!.coverage).toEqual({
      coveredUntil: null,
      gap: { start: at("Thu 15:10"), end: at("Thu 15:40") },
      waiting: [codexMain],
    });
    expect(pool!.rows.map((row) => [row.state, row.forecast])).toEqual([
      [
        { _tag: "inUse", agents: 9 },
        { _tag: "runsOut", at: at("Thu 15:10"), gapUntil: at("Thu 15:40") },
      ],
      [{ _tag: "idle" }, { _tag: "unusedAtReset", percent: 20 }],
    ]);
  });

  it("shows limits without next, hand-off, or coverage for a server-managed pool", () => {
    const fleet: AccountFleet = {
      ...switchableFleet,
      machines: [{ environmentId: devbox, machineScope: "any", hasPools: true }],
    };
    const [pool] = glance(fleet, switchableReadings);
    expect(pool!.coverage).toBeNull();
    expect(
      pool!.rows.map((row) => [
        row.accountKey,
        row.fiveHour?.leftPercent,
        row.weekly?.leftPercent,
        row.state,
        row.forecast,
      ]),
    ).toEqual([
      [codexMain, 12, 29, { _tag: "inUse", agents: 9 }, { _tag: "none" }],
      [codexSpare, 88, 62, { _tag: "idle" }, { _tag: "none" }],
    ]);
  });

  it("marks the hand-off destination next, not the account a new thread would get", () => {
    const [pool] = glance(switchableFleet, [
      reading(
        codexMain,
        [
          window("session", 6, "Thu 15:40", { pointsPerHour: 6 }),
          window("weekly", 90, "Fri 09:00", { unusedAtResetPercent: 90 }),
        ],
        { activeSessions: 1 },
      ),
      spareReading(codexSpare),
    ]);
    expect(rowOf([pool!], codexSpare).state).toEqual({ _tag: "next" });
  });

  it.each([
    { settings: on, spareState: { _tag: "next" } },
    { settings: off, spareState: { _tag: "idle" } },
  ])(
    "with nothing to move and automatic $settings.automatic, Spare is $spareState._tag",
    ({ settings, spareState }) => {
      const pools = glance(
        switchableFleet,
        [
          reading(codexMain, [window("weekly", 29, "Fri 09:00")]),
          reading(codexSpare, [window("weekly", 62, "Mon 11:00")]),
        ],
        settings,
      );
      expect(rowOf(pools, codexMain).state).toEqual({ _tag: "idle" });
      expect(rowOf(pools, codexSpare).state).toEqual(spareState);
    },
  );

  it("keeps a one-account pool's gap on the pool and flags its mismatched sign-in", () => {
    const pools = glance(mockFleet, mockReadings);
    const workPool = pools[2]!;
    expect(workPool.coverage).toEqual({
      coveredUntil: null,
      gap: { start: at("Thu 14:40"), end: at("Thu 16:20") },
      waiting: [work],
    });
    expect(workPool.rows[0]).toMatchObject({
      state: {
        _tag: "attention",
        item: {
          kind: "mismatch",
          environmentId: macBook,
          instanceId: "work",
          accountKey: work,
          at: at("Thu 14:00"),
        },
      },
      forecast: { _tag: "runsOut", at: at("Thu 14:40"), gapUntil: null },
      signInTarget: null,
    });
  });

  it.each([
    { name: "an older fleet", hasPools: false },
    { name: "a server-managed pool", hasPools: true },
  ])("keeps an expired account's last reading with $name", ({ hasPools }) => {
    const fleet: AccountFleet = hasPools
      ? { ...mockFleet, machines: [{ environmentId: devbox, machineScope: "any", hasPools }] }
      : mockFleet;
    const codexPool = glance(fleet, mockReadings)[1]!;
    expect(codexPool.coverage).toEqual(
      hasPools ? null : { coveredUntil: at("Tue 08:00"), gap: null, waiting: [] },
    );
    expect(rowOf([codexPool], pro)).toMatchObject({
      state: { _tag: "inUse", agents: 2 },
      forecast: { _tag: hasPools ? "none" : "lastsPastReset" },
      signInTarget: null,
    });
    expect(rowOf([codexPool], plus)).toMatchObject({
      fiveHour: null,
      weekly: { leftPercent: 42, stale: true },
      state: {
        _tag: "attention",
        item: { kind: "expired", environmentId: devbox, at: at("Wed 21:10") },
      },
      forecast: { _tag: "lastReading", leftPercent: 42, at: at("Wed 21:00") },
      signInTarget: { environmentId: devbox, instanceId: "plus", accountKey: plus },
    });
  });

  it("gives a pool with no readings no coverage", () => {
    for (const readings of [[], [reading(pro, [])]]) {
      const [pool] = glance(fleetOf(proAccount), readings);
      expect(pool!.coverage).toBeNull();
      expect(pool!.rows[0]).toMatchObject({
        fiveHour: null,
        weekly: null,
        state: { _tag: "idle" },
        forecast: { _tag: "none" },
      });
    }
  });

  it("covers a pool from the accounts that have a reading", () => {
    const [pool] = glance(fleetOf(proAccount, plusAccount), [proReading]);
    expect(pool!.coverage).toEqual({ coveredUntil: at("Tue 08:00"), gap: null, waiting: [] });
  });

  it("reads a signed-out sign-in with no reading as attention with nothing to forecast", () => {
    expect(soloRow({ signIns: [{ status: "signedOut" }] }, [])).toMatchObject({
      state: { _tag: "attention", item: { kind: "signedOut" } },
      forecast: { _tag: "none" },
      signInTarget: { environmentId: devbox, instanceId: "pro", accountKey: pro },
    });
  });

  it("reads a signed-out account's last reading from its tighter window", () => {
    const row = soloRow({ signIns: [{ status: "signedOut" }] }, [
      reading(pro, [window("session", 80, "Thu 17:55"), window("weekly", 30, "Tue 08:00")]),
    ]);
    expect(row.forecast).toEqual({ _tag: "lastReading", leftPercent: 30, at: at("Thu 14:00") });
  });

  it("still offers the lapsed sign-in when another machine's mismatch leads the row", () => {
    const signIns = [
      { environmentId: macBook, status: "mismatch" as const },
      { environmentId: devbox, status: "expired" as const, loginExpiresAt: "Wed 21:10" },
    ];
    expect(soloRow({ signIns }, [{ ...plusReading, accountKey: pro }])).toMatchObject({
      state: { _tag: "attention", item: { kind: "mismatch", environmentId: macBook } },
      forecast: { _tag: "lastReading", leftPercent: 42, at: at("Wed 21:00") },
      signInTarget: { environmentId: devbox, instanceId: "pro", accountKey: pro },
    });
  });

  it("asks for a lapsed sign-in before reporting a limit or a hand-off", () => {
    const lapsedMain = account(codexMain, "Main", { signIns: [{ status: "expired" }] });
    const [pool] = glance(fleetOf(lapsedMain, account(codexSpare, "Spare")), [
      { ...mainReading(codexMain), limitedUntil: at("Thu 15:40") },
      spareReading(codexSpare),
    ]);
    expect(rowOf([pool!], codexMain)).toMatchObject({
      state: { _tag: "attention", item: { kind: "expired" } },
      forecast: { _tag: "lastReading", leftPercent: 12, at: at("Thu 14:00") },
    });
  });

  it("refills a weekly hand-off at the weekly reset", () => {
    const [pool] = glance(switchableFleet, [
      reading(codexMain, [window("session", 80, "Thu 15:40"), window("weekly", 1, "Fri 09:00")], {
        activeSessions: 1,
      }),
      spareReading(codexSpare),
    ]);
    expect(rowOf([pool!], codexMain).forecast).toEqual({
      _tag: "handsOff",
      toAccountKey: codexSpare,
      at: at("Thu 14:05"),
      refillsAt: at("Fri 09:00"),
    });
  });

  it("offers no sign-in for a check that has not finished", () => {
    expect(soloRow({ signIns: [{ status: "unknown" }] }, [proReading])).toMatchObject({
      state: { _tag: "attention", item: { kind: "unknown" } },
      signInTarget: null,
    });
  });

  it("raises an expiring sign-in only when the row has nothing else to say", () => {
    const signIns = [{ status: "expiring" as const, loginExpiresAt: "Sat 09:00" }];
    expect(soloRow({ signIns }, [])).toMatchObject({
      state: { _tag: "attention", item: { kind: "expiring", at: at("Sat 09:00") } },
      signInTarget: { environmentId: devbox, instanceId: "pro", accountKey: pro },
    });
    expect(soloRow({ signIns }, [proReading])).toMatchObject({
      state: { _tag: "inUse", agents: 2 },
      signInTarget: null,
    });
  });

  it("reads a limit only while it is still ahead, before the agents on it", () => {
    const limited = (until: string) =>
      soloRow({}, [
        reading(pro, [window("session", 0, "Thu 17:55")], {
          activeSessions: 2,
          limitedUntil: until,
        }),
      ]).state;
    expect(limited("Thu 17:55")).toEqual({ _tag: "limited", until: at("Thu 17:55") });
    expect(limited("Thu 14:05")).toEqual({ _tag: "inUse", agents: 2 });
  });

  it.each([
    { unused: 0.9, forecast: { _tag: "none" } },
    { unused: 1, forecast: { _tag: "unusedAtReset", percent: 1 } },
    { unused: 19.6, forecast: { _tag: "unusedAtReset", percent: 20 } },
  ])("reports $unused percent unused at reset", ({ unused, forecast }) => {
    const row = soloRow({}, [
      reading(pro, [window("weekly", 62, "Mon 11:00", { unusedAtResetPercent: unused })]),
    ]);
    expect(row.forecast).toEqual(forecast);
  });

  it("says an account in use lasts, not what it leaves unused", () => {
    const row = soloRow({}, [
      reading(pro, [window("weekly", 62, "Mon 11:00", { unusedAtResetPercent: 20 })], {
        activeSessions: 1,
      }),
    ]);
    expect(row.forecast).toEqual({ _tag: "lastsPastReset" });
  });

  it("forecasts from the tighter of the account-wide windows still in their period", () => {
    const row = soloRow({}, [
      reading(pro, [
        // Reset at 13:00, so its run-out no longer applies.
        window("session", 3, "Thu 13:00", { runsOutAt: at("Thu 12:50") }),
        window("weekly", 1, "Fri 09:00", {
          windowId: "seven_day_opus",
          runsOutAt: at("Thu 15:00"),
        }),
        window("weekly", 62, "Mon 11:00", { unusedAtResetPercent: 20 }),
      ]),
    ]);
    expect(row.weekly).toMatchObject({ windowId: "seven_day", leftPercent: 62 });
    expect(row.forecast).toEqual({ _tag: "unusedAtReset", percent: 20 });
  });
});

describe("combineAccountSnapshots", () => {
  const snapshot = (
    environmentId: EnvironmentId,
    member: AccountFleetAccount,
  ): AccountRegistrySnapshot => {
    const { signIns, ...entry } = member;
    return {
      environmentId,
      machineScope: "any",
      accounts: [entry],
      pools: poolsOf([member]),
      signIns: signIns.map(({ environmentId: _, ...signIn }) => signIn),
    };
  };
  const answered = (environmentId: EnvironmentId, member: AccountFleetAccount) => ({
    environmentId,
    result: AsyncResult.success<AccountRegistrySnapshot, AccountRegistryError>(
      snapshot(environmentId, member),
    ),
  });

  it("merges the machines that answered and names the one that failed", () => {
    const combined = combineAccountSnapshots([
      answered(devbox, mainAccount),
      {
        environmentId: macBook,
        result: AsyncResult.failure(
          Cause.fail(new AccountRegistryError({ reason: "probeFailed", message: "no answer" })),
        ),
      },
    ]);
    expect(combined.fleet.accounts).toEqual([mainAccount]);
    expect(combined.pending).toBe(false);
    expect(combined.failedEnvironments).toEqual([macBook]);
  });

  it("is pending while a machine has not answered or is reading again", () => {
    const initial = combineAccountSnapshots([
      answered(devbox, mainAccount),
      { environmentId: macBook, result: AsyncResult.initial() },
    ]);
    expect(initial.pending).toBe(true);
    expect(initial.failedEnvironments).toEqual([]);

    const settled = answered(devbox, mainAccount);
    const waiting = combineAccountSnapshots([
      { ...settled, result: AsyncResult.waiting(settled.result) },
    ]);
    expect(waiting.pending).toBe(true);
    expect(waiting.fleet.accounts).toEqual([mainAccount]);
  });
});

describe("accountReadingsOf", () => {
  it("merges each machine's account readings", () => {
    const answer = (environmentId: EnvironmentId, activeSessions: number) => ({
      environmentId,
      asOf: now,
      status: {
        state: "ready" as const,
        reason: null,
        lastIngestAt: null,
        otelReceiver: "off" as const,
      },
      body: {
        _tag: "accounts" as const,
        result: [reading(pro, [], { activeSessions })],
      },
    });
    const read: UsageFleetRead = {
      asOf: now,
      partial: false,
      machines: [],
      answers: [answer(devbox, 2), answer(macBook, 3)],
    };
    expect(
      accountReadingsOf(read).map((entry) => [entry.accountKey, entry.activeSessions]),
    ).toEqual([[pro, 5]]);
    expect(accountReadingsOf(null)).toEqual([]);
  });
});

describe("uniformAutomaticSwitching", () => {
  it.each([
    { values: [], expected: true },
    { values: [on, on], expected: true },
    { values: [off, off], expected: false },
    { values: [on, off], expected: null },
    { values: [off, on], expected: null },
  ])("reads $expected", ({ values, expected }) => {
    expect(uniformAutomaticSwitching(values)).toBe(expected);
  });
});

describe("boundInstanceIds", () => {
  it("names every instance an account is signed in on", () => {
    expect(boundInstanceIds(mockFleet)).toEqual(
      new Set(["main", "spare", "work", "pro", "plus"].map(instance)),
    );
  });
});

describe("accountSwitchView", () => {
  const record = (extra: Partial<AccountSwitchRecord> = {}): AccountSwitchRecord => ({
    switchId: "thu-1445",
    threadId: ThreadId.make("add-switching-rules"),
    environmentId: devbox,
    runId: null,
    threadTitle: "Add switching rules to settings",
    provider: "claudeAgent",
    poolKey: AccountPoolKey.make("claudeAgent:personal"),
    fromAccountKey: main,
    toAccountKey: spare,
    fromInstanceId: instance("main"),
    toInstanceId: instance("spare"),
    at: at("Thu 14:45"),
    reason: "fiveHourLow",
    trigger: { windowKind: "session", leftPercent: 5, resetsAt: at("Thu 15:40") },
    method: "nativeResume",
    contextTokens: 84_000,
    compactedFromTokens: null,
    savedMinutes: 55,
    firstTurnCacheWriteTokens: 96_000,
    settledAt: at("Thu 14:52"),
    ...extra,
  });
  const view = (
    input: {
      readonly record?: AccountSwitchRecord;
      readonly mode?: ThreadAccountMode;
      readonly currentAccountKey?: AccountKey | null;
      readonly now?: string;
    } = {},
  ) =>
    accountSwitchView({
      record: input.record ?? record(),
      fleet: mockFleet,
      mode: input.mode,
      currentAccountKey: input.currentAccountKey === undefined ? spare : input.currentAccountKey,
      now: at(input.now ?? "Thu 15:15"),
    });
  const returnToMain = { accountKey: main, at: at("Thu 15:40") };
  const pinSpare = { accountKey: spare };

  it("carries the record with both accounts named", () => {
    expect(view()).toEqual({
      switchId: "thu-1445",
      reason: "fiveHourLow",
      method: "nativeResume",
      from: {
        accountKey: main,
        label: "Main",
        defaultLabel: { scope: "personal", ordinal: 1 },
      },
      to: {
        accountKey: spare,
        label: "Spare",
        defaultLabel: { scope: "personal", ordinal: 2 },
      },
      trigger: { windowKind: "session", leftPercent: 5, resetsAt: at("Thu 15:40") },
      at: at("Thu 14:45"),
      contextTokens: 84_000,
      compactedFromTokens: null,
      savedMinutes: 55,
      firstTurnCacheWriteTokens: 96_000,
      settled: true,
      returnAction: returnToMain,
      pinAction: pinSpare,
    });
  });

  it.each<{ name: string; extra: Partial<AccountSwitchRecord> }>([
    {
      name: "a compacted move",
      extra: {
        at: at("Wed 18:02"),
        compactedFromTokens: 231_000,
        contextTokens: 41_000,
        firstTurnCacheWriteTokens: 52_000,
        trigger: null,
      },
    },
    { name: "a move as is", extra: { at: at("Wed 21:14"), trigger: null } },
    {
      name: "a return",
      extra: {
        at: at("Thu 10:41"),
        reason: "returnAtReset",
        fromAccountKey: spare,
        toAccountKey: main,
        trigger: null,
        firstTurnCacheWriteTokens: 7_000,
      },
    },
    { name: "an unsettled move", extra: { settledAt: null, firstTurnCacheWriteTokens: null } },
  ])("carries $name", ({ extra }) => {
    const source = record(extra);
    expect(view({ record: source })).toMatchObject({
      reason: source.reason,
      at: source.at,
      trigger: source.trigger,
      contextTokens: source.contextTokens,
      compactedFromTokens: source.compactedFromTokens,
      firstTurnCacheWriteTokens: source.firstTurnCacheWriteTokens,
      settled: source.settledAt !== null,
      from: { accountKey: source.fromAccountKey },
      to: { accountKey: source.toAccountKey },
    });
  });

  it.each<AccountSwitchReason>([
    "fiveHourLow",
    "weeklyLow",
    "idleLow",
    "limited",
    "signInLost",
    "pinned",
    "returnAtReset",
    "forecastLow",
  ])("keeps the reason %s", (reason) => {
    expect(view({ record: record({ reason }) }).reason).toBe(reason);
  });

  it.each<{
    name: string;
    input: Parameters<typeof view>[0];
    returns: boolean;
    pins: boolean;
  }>([
    { name: "automatic", input: { mode: { _tag: "automatic" } }, returns: true, pins: true },
    { name: "at the reset", input: { now: "Thu 15:40" }, returns: false, pins: true },
    { name: "back on Main", input: { currentAccountKey: main }, returns: false, pins: true },
    { name: "account unknown", input: { currentAccountKey: null }, returns: false, pins: true },
    {
      name: "pinned to Spare",
      input: { mode: { _tag: "pinned", accountKey: spare } },
      returns: false,
      pins: false,
    },
    {
      name: "pinned to Main",
      input: { mode: { _tag: "pinned", accountKey: main } },
      returns: false,
      pins: true,
    },
    {
      name: "already returning",
      input: { mode: { _tag: "returnAtReset", accountKey: main, at: at("Thu 15:40") } },
      returns: false,
      pins: true,
    },
    {
      name: "no trigger",
      input: { record: record({ trigger: null }) },
      returns: false,
      pins: true,
    },
  ])("offers actions when $name", ({ input, returns, pins }) => {
    const result = view(input);
    expect(result.returnAction).toEqual(returns ? returnToMain : null);
    expect(result.pinAction).toEqual(pins ? pinSpare : null);
  });

  it("names nothing for an account no longer registered", () => {
    const gone = AccountKey.make("claudeAgent:9999999999999999:none");
    expect(view({ record: record({ fromAccountKey: gone }) }).from).toEqual({
      accountKey: gone,
      label: null,
      defaultLabel: null,
    });
  });
});

describe("accountConfirmDefaults", () => {
  const readBack = (
    key: AccountKey,
    registered: AccountFleetAccount | null = null,
  ): AccountReadBack => ({
    instanceId: instance("pending"),
    identity: {
      provider: "codex",
      accountKey: key,
      organizationId: null,
      planKind: "individual",
      plan: null,
      loginExpiresAt: null,
    },
    registered,
    derivedPoolKey: AccountPoolKey.make("codex:personal"),
    machineVerdict: "allowed",
  });
  const fresh = AccountKey.make("codex:7777777777777777:none");

  it("gives a new personal account the next number and an unused icon and colour", () => {
    expect(accountConfirmDefaults(readBack(fresh), mockFleet)).toEqual({
      scope: "personal",
      label: null,
      labelOrdinal: 3,
      icon: "star",
      color: "#d0802b",
      poolKey: "codex:personal",
    });
  });

  it("files an organization account under work, numbered apart from personal ones", () => {
    const key = AccountKey.make("codex:8888888888888888:org-9");
    const joined: AccountReadBack = {
      ...readBack(key),
      identity: {
        ...readBack(key).identity,
        organizationId: "org-9",
        planKind: "organization",
      },
      derivedPoolKey: AccountPoolKey.make("codex:org:org-9"),
    };
    expect(accountConfirmDefaults(joined, mockFleet)).toEqual({
      scope: "work",
      label: null,
      labelOrdinal: 1,
      icon: "star",
      color: "#d0802b",
      poolKey: "codex:org:org-9",
    });
  });

  it("keeps what a known account already has", () => {
    expect(accountConfirmDefaults(readBack(plus), mockFleet)).toEqual({
      scope: "personal",
      label: "Plus",
      labelOrdinal: 2,
      icon: "feather",
      color: "#737a96",
      poolKey: "codex:personal",
    });
    // Known only to the machine being signed in.
    expect(accountConfirmDefaults(readBack(plus, plusAccount), fleetOf())).toMatchObject({
      label: "Plus",
      icon: "feather",
      color: "#737a96",
    });
  });

  it("repeats the first icon and colour once all are used", () => {
    const fleet = fleetOf(
      ...ACCOUNT_ICON_NAMES.map((icon, index) =>
        account(AccountKey.make(`codex:${index}:none`), `Account ${index}`, {
          icon,
          color: ACCOUNT_COLORS[index % ACCOUNT_COLORS.length]!,
        }),
      ),
    );
    expect(accountConfirmDefaults(readBack(fresh), fleet)).toMatchObject({
      labelOrdinal: 17,
      icon: "house",
      color: "#9a5bd8",
    });
  });
});
