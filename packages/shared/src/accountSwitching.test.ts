import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  type AccountSwitchRecord,
  type AccountSwitchingSettings,
  type ThreadAccountMode,
} from "@t3tools/contracts/accountSwitching";
import {
  AccountKey,
  AccountPoolKey,
  type AccountProvider,
  type AccountSignInStatus,
} from "@t3tools/contracts/accounts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageAccountReading, UsageWindowForecast } from "@t3tools/contracts/usageLedger";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { AccountFleet, AccountFleetPool } from "@t3tools/shared/accountRegistry";
import {
  announceSwitch,
  canThreadSwitch,
  expectedPoolMoves,
  expectedTurnMinutes,
  forecastSwitchingCoverage,
  mergeSwitchLists,
  newThreadAccount,
  pickPoolAccount,
  planTurnAccount,
  poolCandidates,
  poolSwitchingState,
  threadAccountChipData,
  type PoolCandidate,
  type TurnAccountPlan,
} from "@t3tools/shared/accountSwitching";

const devbox = EnvironmentId.make("devbox-biruk");
const macBook = EnvironmentId.make("macbook");
const main = AccountKey.make("codex:0000000000000000:none");
const spare = AccountKey.make("codex:1111111111111111:none");
const work = AccountKey.make("codex:2222222222222222:org-1");
const claudePro = AccountKey.make("claudeAgent:3333333333333333:none");
const claudeMax = AccountKey.make("claudeAgent:4444444444444444:none");
const personalKey = AccountPoolKey.make("codex:personal");
const workKey = AccountPoolKey.make("codex:org:org-1");
const claudeKey = AccountPoolKey.make("claudeAgent:personal");

const profiles = [
  { key: main, instanceId: "codex-main", label: "Main", icon: "house", color: "#9a5bd8" },
  { key: spare, instanceId: "codex-spare", label: "Spare", icon: "leaf", color: "#4f7ee0" },
  { key: work, instanceId: "codex-work", label: "Work", icon: "briefcase", color: "#c2569a" },
  { key: claudePro, instanceId: "claude-pro", label: "Pro", icon: "zap", color: "#1597a6" },
  { key: claudeMax, instanceId: "claude-max", label: "Max", icon: "feather", color: "#737a96" },
] as const;

function profile(key: AccountKey) {
  const found = profiles.find((entry) => entry.key === key);
  if (found === undefined) throw new Error(`no fixture profile for ${key}`);
  return { ...found, instanceId: ProviderInstanceId.make(found.instanceId) };
}
const instanceOf = (key: AccountKey) => profile(key).instanceId;

const days = { Wed: 23, Thu: 24, Fri: 25, Sat: 26, Sun: 27, Mon: 28, Tue: 29 } as const;

/** `"Thu 14:05"` is in the week of 21 December 2026, the mock's week. */
function at(time: string): DateTime.Utc {
  const [day, clock] = time.split(" ") as [keyof typeof days, string];
  const seconds = clock.length === 5 ? `${clock}:00` : clock;
  return DateTime.makeUnsafe(`2026-12-${days[day]}T${seconds}Z`);
}
const iso = (time: string) => DateTime.formatIso(at(time));
const format = (value: DateTime.Utc | null) => (value === null ? null : DateTime.formatIso(value));
const now = at("Thu 14:05");
const rules = DEFAULT_ACCOUNT_SWITCHING_SETTINGS;
const killSwitchOff: AccountSwitchingSettings = { ...rules, automatic: false };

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
    providerInstanceIds: [instanceOf(accountKey)],
    windows,
    limitedUntil: input.limitedUntil === undefined ? null : at(input.limitedUntil),
    activeSessions: input.activeSessions ?? 0,
    lastReadingAt: at("Thu 14:00"),
  };
}

interface SignInSpec {
  readonly environmentId?: EnvironmentId;
  readonly status?: AccountSignInStatus;
}

function account(
  key: AccountKey,
  input: {
    readonly signIns?: ReadonlyArray<SignInSpec>;
    readonly poolOverride?: AccountPoolKey;
  } = {},
): AccountFleet["accounts"][number] {
  const organization = key === work;
  return {
    key,
    provider: key.startsWith("codex") ? "codex" : "claudeAgent",
    organizationId: organization ? "org-1" : null,
    planKind: organization ? "organization" : "individual",
    plan: null,
    scope: organization ? "work" : "personal",
    label: profile(key).label,
    icon: profile(key).icon,
    color: profile(key).color,
    poolOverride: input.poolOverride ?? null,
    createdAt: at("Wed 10:00"),
    updatedAt: at("Wed 10:00"),
    signIns: (input.signIns ?? [{}]).map(({ environmentId = devbox, status = "signedIn" }) => ({
      environmentId,
      instanceId: instanceOf(key),
      accountKey: key,
      origin: "addAccount" as const,
      status,
      mismatchKind: status === "mismatch" ? ("otherOrganization" as const) : null,
      observedAccountKey: key,
      loginExpiresAt: null,
      boundaryOverride: false,
      eligibleForAutomatic: status === "signedIn" || status === "expiring",
      checkedAt: at("Thu 14:00"),
    })),
  };
}

function pool(key: AccountPoolKey, accountKeys: ReadonlyArray<AccountKey>): AccountFleetPool {
  return {
    key,
    provider: key.startsWith("codex") ? "codex" : "claudeAgent",
    scope: key.includes(":org:") ? "work" : "personal",
    organizationId: key.includes(":org:") ? "org-1" : null,
    name: null,
    nameUpdatedAt: null,
    accountKeys,
  };
}

const personalPool = pool(personalKey, [main, spare]);
const workPool = pool(workKey, [work]);
const claudePool = pool(claudeKey, [claudePro, claudeMax]);

const fleetOf = (...accounts: ReadonlyArray<AccountFleet["accounts"][number]>): AccountFleet => ({
  machines: [
    { environmentId: devbox, machineScope: "any" },
    { environmentId: macBook, machineScope: "work" },
  ],
  accounts,
  pools: [personalPool, workPool, claudePool],
});

const mockFleet = fleetOf(
  account(main),
  account(spare),
  account(work, { signIns: [{}, { environmentId: macBook, status: "mismatch" }] }),
  account(claudePro),
  account(claudeMax, { signIns: [{ status: "expired" }] }),
);

// Main runs out at 15:10 on its 5-hour window (12 points in 65 minutes) and before Friday's
// weekly reset (29 points at 2 an hour runs out at Fri 04:35).
const mainReading = reading(
  main,
  [
    window("session", 12, "Thu 15:40", {
      pointsPerHour: 144 / 13,
      runsOutAt: at("Thu 15:10"),
    }),
    window("weekly", 29, "Fri 09:00", { pointsPerHour: 2, runsOutAt: at("Fri 04:35") }),
  ],
  { activeSessions: 9 },
);
const spareReading = reading(spare, [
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
const claudeProReading = reading(
  claudePro,
  [window("session", 78, "Thu 17:55"), window("weekly", 72, "Tue 08:00")],
  { activeSessions: 2 },
);
const claudeMaxReading = reading(claudeMax, [
  window("weekly", 42, "Tue 08:00", { observedAt: at("Wed 21:00") }),
]);
const mockReadings = [mainReading, spareReading, workReading, claudeProReading, claudeMaxReading];

const keysOf = (candidates: ReadonlyArray<PoolCandidate>) =>
  candidates.map((candidate) => candidate.accountKey);

describe("poolSwitchingState", () => {
  it.each([
    ["two accounts with rules at defaults", personalPool, rules, "automatic"],
    ["two accounts with the kill switch off", personalPool, killSwitchOff, "off"],
    ["a pool of one account", workPool, rules, "oneAccount"],
    ["a Claude pool with rules at defaults", claudePool, rules, "automatic"],
    [
      "a provider outside the switching list",
      { ...personalPool, provider: "cursor" as AccountProvider },
      rules,
      "providerNotSwitchable",
    ],
  ] as const)("reads %s as %s", (_name, target, settings, expected) => {
    expect(poolSwitchingState(target, mockFleet, settings)).toBe(expected);
  });

  it("counts membership from each account's pool, not the pool's key list", () => {
    const moved = fleetOf(account(main, { poolOverride: workKey }), account(spare));
    expect(poolSwitchingState(personalPool, moved, rules)).toBe("oneAccount");
  });
});

describe("poolCandidates", () => {
  it("names the deciding machine's eligible instance, status and reading", () => {
    expect(poolCandidates(claudePool, mockFleet, mockReadings, devbox)).toEqual([
      {
        accountKey: claudePro,
        instanceId: instanceOf(claudePro),
        signInStatus: "signedIn",
        reading: claudeProReading,
      },
      {
        accountKey: claudeMax,
        instanceId: null,
        signInStatus: "expired",
        reading: claudeMaxReading,
      },
    ]);
  });

  it("leaves the instance and status empty on a machine without a sign-in", () => {
    expect(poolCandidates(personalPool, mockFleet, mockReadings, macBook)).toEqual([
      { accountKey: main, instanceId: null, signInStatus: null, reading: mainReading },
      { accountKey: spare, instanceId: null, signInStatus: null, reading: spareReading },
    ]);
  });

  it("reports a sign-in that is out of automatic use on that machine", () => {
    expect(poolCandidates(workPool, mockFleet, mockReadings, macBook)).toEqual([
      { accountKey: work, instanceId: null, signInStatus: "mismatch", reading: workReading },
    ]);
  });

  it("takes the first eligible sign-in anywhere when no machine is named", () => {
    const remote = fleetOf(
      account(work, {
        signIns: [{ environmentId: macBook, status: "mismatch" }, { environmentId: devbox }],
      }),
    );
    expect(poolCandidates(workPool, remote, [], null)).toEqual([
      { accountKey: work, instanceId: instanceOf(work), signInStatus: "signedIn", reading: null },
    ]);
  });

  it("leaves out an account moved to another pool that the old pool still lists", () => {
    const moved = fleetOf(account(main, { poolOverride: workKey }), account(spare), account(work));
    expect(keysOf(poolCandidates(personalPool, moved, mockReadings, devbox))).toEqual([spare]);
    expect(keysOf(poolCandidates(workPool, moved, mockReadings, devbox))).toEqual([main, work]);
  });
});

describe("pickPoolAccount", () => {
  const pick = (
    target: AccountFleetPool,
    readings: ReadonlyArray<UsageAccountReading>,
    fleet: AccountFleet = mockFleet,
  ) => pickPoolAccount(poolCandidates(target, fleet, readings, devbox), rules, now)?.accountKey;

  it("picks Spare over Main: Main's weekly runs out before reset, Spare has 20% unused", () => {
    expect(pick(personalPool, mockReadings)).toBe(spare);
  });

  it("picks Pro over Max, whose sign-in expired", () => {
    expect(pick(claudePool, mockReadings)).toBe(claudePro);
  });

  it.each([
    ["within a point goes to fewer active sessions", 20.5, 3, spare],
    ["exactly a point apart still goes to fewer active sessions", 21, 3, spare],
    ["more than a point apart goes to the larger unused share", 21.5, 3, main],
  ])("a weekly unused share %s", (_name, mainUnused, mainSessions, expected) => {
    const readings = [
      reading(
        main,
        [
          window("session", 60, "Thu 15:40"),
          window("weekly", 40, "Fri 09:00", { unusedAtResetPercent: mainUnused }),
        ],
        { activeSessions: mainSessions },
      ),
      spareReading,
    ];
    expect(pick(personalPool, readings)).toBe(expected);
  });

  it("ranks by weekly left when the reading has no pace", () => {
    const readings = [
      reading(main, [window("session", 60, "Thu 15:40"), window("weekly", 70, "Fri 09:00")]),
      reading(spare, [window("session", 60, "Thu 18:10"), window("weekly", 50, "Mon 11:00")]),
    ];
    expect(pick(personalPool, readings)).toBe(main);
  });

  it.each([
    ["5-hour window at the move point", window("session", 5, "Thu 15:40"), undefined],
    ["weekly window at the move point", window("weekly", 2, "Fri 09:00"), undefined],
    ["limited account", window("session", 60, "Thu 15:40"), "Thu 15:40"],
  ])("skips a %s even when it would leave more unused", (_name, low, limitedUntil) => {
    const others =
      low.kind === "session"
        ? [window("weekly", 50, "Fri 09:00", { unusedAtResetPercent: 40 })]
        : [window("session", 60, "Thu 15:40")];
    const mainLow = reading(
      main,
      [low, ...others],
      limitedUntil === undefined ? {} : { limitedUntil },
    );
    const spareRunsOut = reading(spare, [
      window("session", 60, "Thu 18:10"),
      window("weekly", 10, "Mon 11:00", { runsOutAt: at("Sat 10:00") }),
    ]);
    expect(pick(personalPool, [mainLow, spareRunsOut])).toBe(spare);
  });

  it("falls back to the most 5-hour left when nothing qualifies", () => {
    const readings = [
      reading(main, [window("session", 3, "Thu 15:40"), window("weekly", 60, "Fri 09:00")]),
      reading(spare, [window("session", 4, "Thu 18:10"), window("weekly", 60, "Mon 11:00")]),
    ];
    expect(pick(personalPool, readings)).toBe(spare);
  });

  it("gives null when every account is limited", () => {
    const readings = [
      reading(main, [window("session", 0, "Thu 15:40")], { limitedUntil: "Thu 15:40" }),
      reading(spare, [window("session", 0, "Thu 18:10")], { limitedUntil: "Thu 18:10" }),
    ];
    expect(pick(personalPool, readings)).toBeUndefined();
  });

  it("ranks a candidate without a reading after one with a reading", () => {
    const spareRunsOut = reading(spare, [
      window("session", 60, "Thu 18:10"),
      window("weekly", 10, "Mon 11:00", { runsOutAt: at("Sat 10:00") }),
    ]);
    expect(pick(personalPool, [spareRunsOut])).toBe(spare);
  });

  it("ignores a model-scoped weekly window", () => {
    const readings = [
      reading(main, [
        window("weekly", 1, "Fri 09:00", { windowId: "seven_day_opus" }),
        window("session", 60, "Thu 15:40"),
        window("weekly", 40, "Fri 09:00", { unusedAtResetPercent: 30 }),
      ]),
      spareReading,
    ];
    expect(pick(personalPool, readings)).toBe(main);
  });
});

describe("planTurnAccount", () => {
  interface Scenario {
    readonly current?: AccountKey;
    readonly provider?: AccountProvider;
    readonly mode?: ThreadAccountMode;
    readonly readings?: ReadonlyArray<UsageAccountReading>;
    readonly fleet?: AccountFleet;
    readonly lastRunEndedAt?: string;
    readonly midTurnLimit?: boolean;
    readonly settings?: AccountSwitchingSettings;
    readonly now?: string;
    readonly expectedTurnMinutes?: number | null;
  }

  function summary(plan: TurnAccountPlan) {
    switch (plan._tag) {
      case "move":
        return {
          _tag: plan._tag,
          to: plan.to.accountKey,
          toInstanceId: plan.to.instanceId,
          reason: plan.reason,
          trigger: plan.trigger && { ...plan.trigger, resetsAt: format(plan.trigger.resetsAt) },
          clearsMode: plan.clearsMode,
        };
      case "wait":
        return { _tag: plan._tag, until: format(plan.until), reason: plan.reason };
      default:
        return plan;
    }
  }

  function run(scenario: Scenario) {
    const readings = scenario.readings ?? [mainLeft(12), spareReading];
    return summary(
      planTurnAccount({
        provider: scenario.provider ?? "codex",
        currentAccountKey: scenario.current ?? main,
        mode: scenario.mode,
        lastRunEndedAt: at(scenario.lastRunEndedAt ?? "Thu 14:00"),
        midTurnLimit: scenario.midTurnLimit ?? false,
        candidates: poolCandidates(personalPool, scenario.fleet ?? mockFleet, readings, devbox),
        settings: scenario.settings ?? rules,
        now: scenario.now === undefined ? now : at(scenario.now),
        ...(scenario.expectedTurnMinutes === undefined
          ? {}
          : { expectedTurnMinutes: scenario.expectedTurnMinutes }),
      }),
    );
  }

  function mainLeft(
    sessionLeft: number,
    input: { readonly resetsAt?: string; readonly limitedUntil?: string } = {},
  ) {
    return reading(
      main,
      [
        window("session", sessionLeft, input.resetsAt ?? "Thu 15:40"),
        window("weekly", 29, "Fri 09:00", { runsOutAt: at("Fri 04:35") }),
      ],
      { activeSessions: 9, ...(input.limitedUntil ? { limitedUntil: input.limitedUntil } : {}) },
    );
  }

  const stay = { _tag: "stay" };
  const toSpare = (
    reason: string,
    trigger: { windowKind: string; leftPercent: number; resetsAt: string } | null,
  ) => ({
    _tag: "move",
    to: spare,
    toInstanceId: instanceOf(spare),
    reason,
    trigger: trigger && { ...trigger, resetsAt: iso(trigger.resetsAt) },
    clearsMode: false,
  });

  it("moves Main at 5% 5-hour left to Spare, with the 15:40 reset as trigger", () => {
    expect(run({ readings: [mainLeft(5), spareReading] })).toEqual(
      toSpare("fiveHourLow", { windowKind: "session", leftPercent: 5, resetsAt: "Thu 15:40" }),
    );
  });

  it("stays above the 5-hour move point", () => {
    expect(run({ readings: [mainLeft(6), spareReading] })).toEqual(stay);
  });

  it.each([
    ["10 minutes", "Thu 14:15", stay],
    ["exactly 15 minutes", "Thu 14:20", stay],
    [
      "16 minutes",
      "Thu 14:21",
      toSpare("fiveHourLow", { windowKind: "session", leftPercent: 5, resetsAt: "Thu 14:21" }),
    ],
  ])("Main at 5% with the reset in %s", (_name, resetsAt, expected) => {
    expect(run({ readings: [mainLeft(5, { resetsAt }), spareReading] })).toEqual(expected);
  });

  it("waits for the reset when Main is limited and it resets within 15 minutes", () => {
    const limited = mainLeft(0, { resetsAt: "Thu 14:15", limitedUntil: "Thu 14:15" });
    expect(run({ readings: [limited, spareReading] })).toEqual({
      _tag: "wait",
      until: iso("Thu 14:15"),
      reason: "limited",
    });
  });

  it("moves a limited Main whose reset is further off", () => {
    const limited = mainLeft(0, { limitedUntil: "Thu 15:40" });
    expect(run({ readings: [limited, spareReading] })).toEqual(
      toSpare("limited", { windowKind: "session", leftPercent: 0, resetsAt: "Thu 15:40" }),
    );
  });

  it("waits until Main's limit lifts when no account has room", () => {
    const limited = mainLeft(0, { limitedUntil: "Thu 15:40" });
    const spareLimited = reading(spare, [window("session", 0, "Thu 18:10")], {
      limitedUntil: "Thu 18:10",
    });
    expect(run({ readings: [limited, spareLimited] })).toEqual({
      _tag: "wait",
      until: iso("Thu 15:40"),
      reason: "limited",
    });
  });

  it.each([
    ["14 points more stays", 19, stay],
    [
      "exactly 15 points more moves",
      20,
      toSpare("fiveHourLow", { windowKind: "session", leftPercent: 5, resetsAt: "Thu 15:40" }),
    ],
  ])("a destination with %s", (_name, spareLeft, expected) => {
    const spareTight = reading(spare, [
      window("session", spareLeft, "Thu 18:10"),
      window("weekly", 62, "Mon 11:00"),
    ]);
    expect(run({ readings: [mainLeft(5), spareTight] })).toEqual(expected);
  });

  it("moves at the weekly move point", () => {
    const weeklyLow = reading(main, [
      window("session", 60, "Thu 15:40"),
      window("weekly", 2, "Fri 09:00"),
    ]);
    expect(run({ readings: [weeklyLow, spareReading] })).toEqual(
      toSpare("weeklyLow", { windowKind: "weekly", leftPercent: 2, resetsAt: "Fri 09:00" }),
    );
  });

  describe("both windows count", () => {
    const left = (key: AccountKey, session: number, weekly: number, sessionReset = "Thu 18:10") =>
      reading(key, [
        window("session", session, sessionReset),
        window("weekly", weekly, "Mon 11:00"),
      ]);

    it.each([
      ["Main, low on 5-hour, does not move to Spare, low on weekly", main],
      ["Spare, low on weekly, does not move to Main, low on 5-hour", spare],
    ])("%s", (_name, current) => {
      const readings = [left(main, 5, 29), left(spare, 88, 1)];
      expect(run({ current, readings })).toEqual(stay);
    });

    it("moves on the weekly window when Spare lacks the extra 5-hour room", () => {
      expect(run({ readings: [left(main, 5, 1), left(spare, 18, 62)] })).toEqual(
        toSpare("weeklyLow", { windowKind: "weekly", leftPercent: 1, resetsAt: "Mon 11:00" }),
      );
    });

    it("moves on the weekly window when the low 5-hour window is about to reset", () => {
      expect(run({ readings: [left(main, 5, 1, "Thu 14:15"), left(spare, 88, 62)] })).toEqual(
        toSpare("weeklyLow", { windowKind: "weekly", leftPercent: 1, resetsAt: "Mon 11:00" }),
      );
    });

    it("never sends a thread back to the account it just left", () => {
      const grid = [1, 2, 3, 5, 6, 10, 16, 20, 25, 60, 90];
      const accounts = (key: AccountKey) =>
        grid.flatMap((session) =>
          grid.map((weekly): PoolCandidate => ({
            accountKey: key,
            instanceId: instanceOf(key),
            signInStatus: "signedIn",
            reading: left(key, session, weekly),
          })),
        );
      const spares = accounts(spare);
      const bounces: string[] = [];
      let moves = 0;
      for (const extraRoomPercent of [0, 15]) {
        for (const lastRunEndedAt of [at("Thu 14:00"), at("Thu 13:00")]) {
          for (const from of accounts(main)) {
            for (const other of spares) {
              const plan = (currentAccountKey: AccountKey) =>
                planTurnAccount({
                  provider: "codex",
                  currentAccountKey,
                  mode: undefined,
                  lastRunEndedAt,
                  midTurnLimit: false,
                  candidates: [from, other],
                  settings: { ...rules, extraRoomPercent },
                  now,
                });
              const first = plan(main);
              if (first._tag !== "move") continue;
              moves += 1;
              const second = plan(first.to.accountKey);
              if (second._tag !== "move") continue;
              const lefts = [from, other].map(({ reading: entry }) =>
                entry?.windows.map((item) => 100 - item.usedPercent).join("/"),
              );
              bounces.push(
                `${lefts.join(" and ")}, extra ${extraRoomPercent}: ${first.reason}, ${second.reason}`,
              );
            }
          }
        }
      }
      expect(moves).toBeGreaterThan(0);
      expect(bounces).toEqual([]);
    });
  });

  it.each([
    [
      "61 minutes",
      "Thu 13:04",
      toSpare("idleLow", { windowKind: "session", leftPercent: 9, resetsAt: "Thu 15:40" }),
    ],
    [
      "exactly 60 minutes",
      "Thu 13:05",
      toSpare("idleLow", { windowKind: "session", leftPercent: 9, resetsAt: "Thu 15:40" }),
    ],
    ["59 minutes", "Thu 13:06", stay],
  ])("idle %s at 9% left", (_name, lastRunEndedAt, expected) => {
    expect(run({ readings: [mainLeft(9), spareReading], lastRunEndedAt })).toEqual(expected);
  });

  it("moves when idle at exactly the idle move point", () => {
    expect(run({ readings: [mainLeft(10), spareReading], lastRunEndedAt: "Thu 12:00" })).toEqual(
      toSpare("idleLow", { windowKind: "session", leftPercent: 10, resetsAt: "Thu 15:40" }),
    );
  });

  it("moves a limited Main on the window that stays out longest", () => {
    const bothOut = reading(
      main,
      [window("session", 0, "Thu 15:40"), window("weekly", 0, "Fri 09:00")],
      { limitedUntil: "Fri 09:00" },
    );
    expect(run({ readings: [bothOut, spareReading] })).toEqual(
      toSpare("limited", { windowKind: "weekly", leftPercent: 0, resetsAt: "Fri 09:00" }),
    );
  });

  it("moves to a pinned Spare without a trigger", () => {
    expect(run({ mode: { _tag: "pinned", accountKey: spare } })).toEqual(toSpare("pinned", null));
  });

  it("moves to a pinned Spare even when Spare is limited", () => {
    const spareLimited = reading(spare, [window("session", 0, "Thu 18:10")], {
      limitedUntil: "Thu 18:10",
    });
    expect(
      run({ mode: { _tag: "pinned", accountKey: spare }, readings: [mainLeft(12), spareLimited] }),
    ).toEqual(toSpare("pinned", null));
  });

  it("stays on a pinned current account even at 1%", () => {
    const mode = { _tag: "pinned", accountKey: main } as const;
    expect(run({ mode, readings: [mainLeft(1), spareReading] })).toEqual(stay);
  });

  it("stays when the pinned account has no sign-in here, even with Main limited", () => {
    const spareExpired = fleetOf(
      account(main),
      account(spare, { signIns: [{ status: "expired" }] }),
    );
    const mode = { _tag: "pinned", accountKey: spare } as const;
    const limited = mainLeft(0, { limitedUntil: "Thu 15:40" });
    expect(run({ mode, fleet: spareExpired, readings: [limited, spareReading] })).toEqual(stay);
  });

  describe("Return to Main at 15:40", () => {
    const mode = { _tag: "returnAtReset", accountKey: main, at: at("Thu 15:40") } as const;
    const spareLeft = (left: number) =>
      reading(spare, [window("session", left, "Thu 18:10"), window("weekly", 62, "Mon 11:00")]);

    it("moves back once due and clears the mode", () => {
      expect(
        run({ mode, current: spare, now: "Thu 15:40", readings: [mainLeft(5), spareLeft(80)] }),
      ).toEqual({
        _tag: "move",
        to: main,
        toInstanceId: instanceOf(main),
        reason: "returnAtReset",
        trigger: null,
        clearsMode: true,
      });
    });

    it("stays before it is due while Spare has room", () => {
      expect(run({ mode, current: spare, readings: [mainLeft(40), spareLeft(80)] })).toEqual(stay);
    });

    it("ends the return when an automatic move reaches Main before it is due", () => {
      expect(run({ mode, current: spare, readings: [mainLeft(40), spareLeft(5)] })).toEqual({
        _tag: "move",
        to: main,
        toInstanceId: instanceOf(main),
        reason: "fiveHourLow",
        trigger: { windowKind: "session", leftPercent: 5, resetsAt: iso("Thu 18:10") },
        clearsMode: true,
      });
    });

    it("keeps the mode when Main moves away before the return is due", () => {
      expect(run({ mode, readings: [mainLeft(5), spareLeft(80)] })).toEqual(
        toSpare("fiveHourLow", { windowKind: "session", leftPercent: 5, resetsAt: "Thu 15:40" }),
      );
    });

    it("ends an overdue return when Main, already current, moves away", () => {
      const mainLow = mainLeft(5, { resetsAt: "Thu 20:40" });
      expect(run({ mode, now: "Thu 16:00", readings: [mainLow, spareLeft(80)] })).toEqual({
        ...toSpare("fiveHourLow", {
          windowKind: "session",
          leftPercent: 5,
          resetsAt: "Thu 20:40",
        }),
        clearsMode: true,
      });
    });

    it("stays when due but Main is still limited", () => {
      const mainLimited = reading(main, [window("weekly", 0, "Fri 09:00")], {
        limitedUntil: "Fri 09:00",
      });
      expect(
        run({ mode, current: spare, now: "Thu 15:40", readings: [mainLimited, spareLeft(80)] }),
      ).toEqual(stay);
    });
  });

  it("stays at 1% with the kill switch off", () => {
    expect(run({ settings: killSwitchOff, readings: [mainLeft(1), spareReading] })).toEqual(stay);
  });

  it("still follows a pin with the kill switch off", () => {
    expect(run({ settings: killSwitchOff, mode: { _tag: "pinned", accountKey: spare } })).toEqual(
      toSpare("pinned", null),
    );
  });

  describe("a login that is a different account than registered", () => {
    const mismatched = (spareStatus: AccountSignInStatus = "signedIn") =>
      fleetOf(
        account(main, { signIns: [{ status: "mismatch" }] }),
        account(spare, { signIns: [{ status: spareStatus }] }),
      );
    const refuse = { _tag: "refuse", reason: "signInMismatch" };

    it("moves an automatic thread to Spare", () => {
      expect(run({ fleet: mismatched() })).toEqual(toSpare("signInLost", null));
    });

    it("refuses a thread pinned to the mismatched account", () => {
      expect(run({ fleet: mismatched(), mode: { _tag: "pinned", accountKey: main } })).toEqual(
        refuse,
      );
    });

    it("refuses when no other account is signed in here", () => {
      expect(run({ fleet: mismatched("expired") })).toEqual(refuse);
    });

    it("refuses with the kill switch off", () => {
      expect(run({ fleet: mismatched(), settings: killSwitchOff })).toEqual(refuse);
    });

    it("follows a pin to another account instead of refusing", () => {
      expect(run({ fleet: mismatched(), mode: { _tag: "pinned", accountKey: spare } })).toEqual(
        toSpare("pinned", null),
      );
    });
  });

  it("moves an automatic thread off a sign-in that expired", () => {
    const expired = fleetOf(account(main, { signIns: [{ status: "expired" }] }), account(spare));
    expect(run({ fleet: expired })).toEqual(toSpare("signInLost", null));
  });

  describe("a sign-in that could not be checked", () => {
    const unchecked = fleetOf(account(main, { signIns: [{ status: "unknown" }] }), account(spare));
    const spareAt60 = reading(spare, [
      window("session", 60, "Thu 18:10"),
      window("weekly", 60, "Mon 11:00"),
    ]);

    it("does not count as lost", () => {
      expect(run({ fleet: unchecked, readings: [mainLeft(80), spareAt60] })).toEqual(stay);
    });

    it("still moves at the 5-hour move point", () => {
      expect(run({ fleet: unchecked, readings: [mainLeft(5), spareAt60] })).toEqual(
        toSpare("fiveHourLow", { windowKind: "session", leftPercent: 5, resetsAt: "Thu 15:40" }),
      );
    });
  });

  describe("a run that hit a limit no reading shows", () => {
    const mainAt50 = (resetsAt: string) =>
      reading(main, [window("session", 50, resetsAt), window("weekly", 60, "Fri 09:00")]);

    it.each([
      ["95 minutes", "Thu 15:40"],
      ["10 minutes", "Thu 14:15"],
    ])("moves when Main's 5-hour window resets in %s", (_name, resetsAt) => {
      expect(run({ midTurnLimit: true, readings: [mainAt50(resetsAt), spareReading] })).toEqual(
        toSpare("limited", { windowKind: "session", leftPercent: 50, resetsAt }),
      );
    });

    it("waits without a time when no account has room", () => {
      const spareLimited = reading(spare, [window("session", 0, "Thu 18:10")], {
        limitedUntil: "Thu 18:10",
      });
      expect(run({ midTurnLimit: true, readings: [mainAt50("Thu 15:40"), spareLimited] })).toEqual({
        _tag: "wait",
        until: null,
        reason: "limited",
      });
    });
  });

  it("moves a run that hit a limit mid-turn on the tighter window", () => {
    expect(run({ midTurnLimit: true })).toEqual(
      toSpare("limited", { windowKind: "session", leftPercent: 12, resetsAt: "Thu 15:40" }),
    );
  });

  it("stays for a provider outside the switching list", () => {
    expect(
      run({ provider: "cursor" as AccountProvider, readings: [mainLeft(1), spareReading] }),
    ).toEqual(stay);
  });

  it("is not triggered by a model-scoped weekly window at 1% left", () => {
    const scoped = reading(main, [
      window("weekly", 1, "Fri 09:00", { windowId: "seven_day_opus" }),
      window("session", 60, "Thu 15:40"),
      window("weekly", 40, "Fri 09:00"),
    ]);
    expect(run({ readings: [scoped, spareReading] })).toEqual(stay);
  });

  it("is not triggered by a missing window", () => {
    const sessionOnly = reading(main, [window("session", 60, "Thu 15:40")]);
    expect(run({ readings: [sessionOnly, spareReading] })).toEqual(stay);
  });

  it("does not count a window whose reset has passed", () => {
    expect(run({ readings: [mainLeft(1, { resetsAt: "Thu 14:00" }), spareReading] })).toEqual(stay);
  });

  describe("a window that would reach its move point before the turn ends", () => {
    const paced = (
      sessionLeft: number,
      pointsPerHour: number | null,
      input: {
        readonly resetsAt?: string;
        readonly session?: Partial<UsageWindowForecast>;
        readonly weekly?: UsageWindowForecast;
      } = {},
    ) =>
      reading(main, [
        window("session", sessionLeft, input.resetsAt ?? "Thu 15:40", {
          pointsPerHour,
          ...input.session,
        }),
        input.weekly ?? window("weekly", 29, "Fri 09:00"),
      ]);
    const spareWith = (sessionLeft: number, weeklyLeft = 62) =>
      reading(spare, [
        window("session", sessionLeft, "Thu 18:10"),
        window("weekly", weeklyLeft, "Mon 11:00"),
      ]);
    const slowWeekly = paced(88, null, {
      weekly: window("weekly", 6, "Fri 09:00", { pointsPerHour: 1 }),
    });
    const forecast = (sessionLeft = 12, windowKind = "session", resetsAt = "Thu 15:40") =>
      toSpare("forecastLow", { windowKind, leftPercent: sessionLeft, resetsAt });

    it.each<[string, Scenario, object]>([
      [
        "12% at 20 points an hour and a 24 minute turn, projected 4%",
        { readings: [paced(12, 20), spareReading], expectedTurnMinutes: 24 },
        forecast(),
      ],
      [
        "a 12 minute turn, projected 8%",
        { readings: [paced(12, 20), spareReading], expectedTurnMinutes: 12 },
        stay,
      ],
      [
        "projected exactly the 5% move point",
        { readings: [paced(12, 17.5), spareReading], expectedTurnMinutes: 24 },
        forecast(),
      ],
      [
        "projected just above the move point",
        { readings: [paced(12, 17), spareReading], expectedTurnMinutes: 24 },
        stay,
      ],
      [
        "a stale reading",
        {
          readings: [paced(12, 20, { session: { stale: true } }), spareReading],
          expectedTurnMinutes: 24,
        },
        stay,
      ],
      ["no pace", { readings: [paced(12, null), spareReading], expectedTurnMinutes: 24 }, stay],
      [
        "no reset time",
        {
          readings: [paced(12, 20, { session: { resetsAt: null } }), spareReading],
          expectedTurnMinutes: 24,
        },
        stay,
      ],
      [
        "a reset 20 minutes off, during the turn",
        {
          readings: [paced(12, 20, { resetsAt: "Thu 14:25" }), spareReading],
          expectedTurnMinutes: 24,
        },
        stay,
      ],
      [
        "a reset exactly as the turn ends",
        {
          readings: [paced(12, 20, { resetsAt: "Thu 14:29" }), spareReading],
          expectedTurnMinutes: 24,
        },
        stay,
      ],
      [
        "a reset just after the turn ends",
        {
          readings: [paced(12, 20, { resetsAt: "Thu 14:30" }), spareReading],
          expectedTurnMinutes: 24,
        },
        forecast(12, "session", "Thu 14:30"),
      ],
      [
        "a reset after the turn but within the wait time",
        {
          readings: [paced(12, 100, { resetsAt: "Thu 14:15" }), spareReading],
          expectedTurnMinutes: 5,
        },
        stay,
      ],
      ["no finished turn", { readings: [paced(12, 20), spareReading] }, stay],
      [
        "an unknown turn length",
        { readings: [paced(12, 20), spareReading], expectedTurnMinutes: null },
        stay,
      ],
      [
        "forecast moves off",
        {
          readings: [paced(12, 20), spareReading],
          expectedTurnMinutes: 24,
          settings: { ...rules, moveOnForecast: false },
        },
        stay,
      ],
      [
        "switching off",
        {
          readings: [paced(12, 20), spareReading],
          expectedTurnMinutes: 24,
          settings: killSwitchOff,
        },
        stay,
      ],
      [
        "a pinned thread",
        {
          readings: [paced(12, 20), spareReading],
          expectedTurnMinutes: 24,
          mode: { _tag: "pinned", accountKey: main },
        },
        stay,
      ],
      [
        "Spare with exactly the extra room",
        { readings: [paced(12, 20), spareWith(27)], expectedTurnMinutes: 24 },
        forecast(),
      ],
      [
        "Spare one point short of the extra room",
        { readings: [paced(12, 20), spareWith(26)], expectedTurnMinutes: 24 },
        stay,
      ],
      [
        "a weekly window projected at 1%",
        { readings: [slowWeekly, spareReading], expectedTurnMinutes: 300 },
        forecast(6, "weekly", "Fri 09:00"),
      ],
      [
        "Spare short of the extra weekly room",
        { readings: [slowWeekly, spareWith(88, 20)], expectedTurnMinutes: 300 },
        stay,
      ],
      [
        "both windows projected out, naming the 5-hour one",
        {
          readings: [
            paced(12, 20, { weekly: window("weekly", 6, "Fri 09:00", { pointsPerHour: 12 }) }),
            spareReading,
          ],
          expectedTurnMinutes: 24,
        },
        forecast(),
      ],
      [
        "a window already at its move point, which keeps the threshold reason",
        { readings: [paced(5, 20), spareReading], expectedTurnMinutes: 24 },
        toSpare("fiveHourLow", { windowKind: "session", leftPercent: 5, resetsAt: "Thu 15:40" }),
      ],
      [
        "an idle thread low enough to move, which keeps the idle reason",
        {
          readings: [paced(10, 20), spareReading],
          expectedTurnMinutes: 24,
          lastRunEndedAt: "Thu 13:00",
        },
        toSpare("idleLow", { windowKind: "session", leftPercent: 10, resetsAt: "Thu 15:40" }),
      ],
    ])("plans for %s", (_name, scenario, expected) => {
      expect(run(scenario)).toEqual(expected);
    });
  });
});

describe("expectedTurnMinutes", () => {
  it.each<[string, ReadonlyArray<number>, number | null]>([
    ["no turns", [], null],
    ["one turn", [10], 10],
    ["an odd count", [10, 30, 20], 20],
    ["an even count", [5, 10, 20, 40], 15],
    ["numbers of different lengths", [9, 100, 10], 10],
    ["seven turns, by the last five", [1, 1, 10, 20, 30, 40, 50], 30],
    ["a zero-length turn", [0, 0, 10], 0],
    ["negative and non-finite entries", [10, -1, Number.NaN, Number.POSITIVE_INFINITY, 30], 20],
    ["invalid newest entries, which take no slot", [10, 20, 30, 40, 50, -1, Number.NaN], 30],
    ["only invalid entries", [-1, Number.NaN], null],
  ])("reads %s", (_name, minutes, expected) => {
    expect(expectedTurnMinutes(minutes)).toBe(expected);
  });
});

describe("announceSwitch", () => {
  const announce = (
    sessionLeft: number,
    input: {
      mode?: ThreadAccountMode;
      settings?: AccountSwitchingSettings;
      spare?: UsageAccountReading;
    } = {},
  ) =>
    announceSwitch({
      provider: "codex",
      currentAccountKey: main,
      mode: input.mode,
      lastRunEndedAt: at("Thu 14:00"),
      midTurnLimit: false,
      candidates: poolCandidates(
        personalPool,
        mockFleet,
        [
          reading(main, [
            window("session", sessionLeft, "Thu 15:40"),
            window("weekly", 29, "Fri 09:00"),
          ]),
          input.spare ?? spareReading,
        ],
        devbox,
      ),
      settings: input.settings ?? rules,
      now,
    });
  const announcement = (imminent: boolean, fromLeftPercent: number) => ({
    imminent,
    reason: "fiveHourLow",
    fromAccountKey: main,
    toAccountKey: spare,
    fromLeftPercent,
    toLeftPercent: 88,
    moveAtLeftPercent: 5,
    windowKind: "session",
  });

  it.each([
    ["7% is within the margin", 7, announcement(false, 7)],
    ["8% is the edge of the margin", 8, announcement(false, 8)],
    ["9% is outside the margin", 9, null],
    ["5% moves on the next turn", 5, announcement(true, 5)],
  ])("%s", (_name, left, expected) => {
    expect(announce(left)).toEqual(expected);
  });

  const announceForecast = (
    main5h: UsageWindowForecast,
    weekly: UsageWindowForecast,
    turn: number,
  ) =>
    announceSwitch({
      provider: "codex",
      currentAccountKey: main,
      mode: undefined,
      lastRunEndedAt: at("Thu 14:00"),
      midTurnLimit: false,
      candidates: poolCandidates(
        personalPool,
        mockFleet,
        [reading(main, [main5h, weekly]), spareReading],
        devbox,
      ),
      settings: rules,
      now,
      expectedTurnMinutes: turn,
    });
  const main12 = window("session", 12, "Thu 15:40", { pointsPerHour: 20 });

  it.each([
    ["the next turn would run Main out", 24, true],
    ["only the margin is reached, projected 8%", 12, false],
  ])("announces a forecast move when %s", (_name, turn, imminent) => {
    expect(announceForecast(main12, window("weekly", 29, "Fri 09:00"), turn)).toEqual({
      ...announcement(imminent, 12),
      reason: "forecastLow",
    });
  });

  it("says nothing when the projection stays outside the margin", () => {
    expect(announceForecast(main12, window("weekly", 29, "Fri 09:00"), 9)).toBeNull();
  });

  it("names the weekly move point for a weekly forecast move", () => {
    expect(
      announceForecast(
        window("session", 88, "Thu 15:40"),
        window("weekly", 6, "Fri 09:00", { pointsPerHour: 1 }),
        300,
      ),
    ).toEqual({
      imminent: true,
      reason: "forecastLow",
      fromAccountKey: main,
      toAccountKey: spare,
      fromLeftPercent: 6,
      toLeftPercent: 62,
      moveAtLeftPercent: 2,
      windowKind: "weekly",
    });
  });

  it("announces early when Spare's weekly is above its move point but inside the margin", () => {
    const spareWeekly4 = reading(spare, [
      window("session", 88, "Thu 18:10"),
      window("weekly", 4, "Mon 11:00"),
    ]);
    expect(announce(7, { spare: spareWeekly4 })).toEqual(announcement(false, 7));
    expect(announce(5, { spare: spareWeekly4 })).toEqual(announcement(true, 5));
  });

  it("says nothing for a pinned thread", () => {
    expect(announce(5, { mode: { _tag: "pinned", accountKey: main } })).toBeNull();
  });

  it("says nothing with the kill switch off", () => {
    expect(announce(5, { settings: killSwitchOff })).toBeNull();
  });
});

describe("expectedPoolMoves", () => {
  const moves = (settings: AccountSwitchingSettings) =>
    expectedPoolMoves(personalPool, mockFleet, mockReadings, settings, now).map((move) => ({
      ...move,
      at: format(move.at),
    }));

  // 7 points to the 5% move point at 144/13 points an hour is 91/144 h, 37 m 55 s.
  it("moves Main to Spare at 5% at the time its pace reaches it", () => {
    expect(moves(rules)).toEqual([
      { fromAccountKey: main, toAccountKey: spare, moveAtLeftPercent: 5, at: iso("Thu 14:42:55") },
    ]);
  });

  it("gives no time without a pace", () => {
    const noPace = [reading(main, [window("session", 12, "Thu 15:40")], { activeSessions: 2 })];
    expect(
      expectedPoolMoves(personalPool, mockFleet, [...noPace, spareReading], rules, now),
    ).toEqual([{ fromAccountKey: main, toAccountKey: spare, moveAtLeftPercent: 5, at: null }]);
  });

  describe("only expects moves the next turn would make", () => {
    const expected = (
      mainSession: UsageWindowForecast,
      spareLeft: number,
      spareReset = "Thu 18:10",
    ) =>
      expectedPoolMoves(
        personalPool,
        mockFleet,
        [
          reading(main, [mainSession, window("weekly", 60, "Fri 09:00")], { activeSessions: 9 }),
          reading(spare, [
            window("session", spareLeft, spareReset),
            window("weekly", 62, "Mon 11:00"),
          ]),
        ],
        rules,
        now,
      ).map((entry) => format(entry.at));
    const pace = { pointsPerHour: 144 / 13 };

    it.each([
      ["Main at 4% resets in 10 minutes", window("session", 4, "Thu 14:15", pace), []],
      ["Main at 4% resets in 16 minutes", window("session", 4, "Thu 14:21", pace), ["Thu 14:05"]],
      ["Main reaches 5% 12 minutes before", window("session", 12, "Thu 14:55", pace), []],
      ["Main has no pace and resets in 10 minutes", window("session", 12, "Thu 14:15"), []],
    ])("when %s", (_name, mainSession, times) => {
      expect(expected(mainSession, 88)).toEqual(times.map(iso));
    });

    it.each([
      ["15% left, short of the extra room", 15, "Thu 18:10", []],
      ["exactly the extra room", 20, "Thu 18:10", ["Thu 14:42:55"]],
      ["15% left that refills before the move", 15, "Thu 14:30", ["Thu 14:42:55"]],
    ])("when Spare has %s", (_name, spareLeft, spareReset, times) => {
      const mainAt12 = window("session", 12, "Thu 15:40", pace);
      expect(expected(mainAt12, spareLeft, spareReset)).toEqual(times.map(iso));
    });
  });

  it("expects nothing with the kill switch off", () => {
    expect(moves(killSwitchOff)).toEqual([]);
  });
});

describe("newThreadAccount", () => {
  it.each([
    ["Personal Codex", personalPool, rules, spare],
    ["Personal Claude, where Max has signed out", claudePool, rules, claudePro],
    ["Personal Codex with the kill switch off", personalPool, killSwitchOff, null],
    ["Work, a pool of one", workPool, rules, null],
  ])("starts %s on the right account", (_name, target, settings, expected) => {
    expect(newThreadAccount(target, mockFleet, mockReadings, settings, devbox, now)).toBe(expected);
  });

  it("finds nothing on a machine where no pool account is signed in", () => {
    expect(newThreadAccount(personalPool, mockFleet, mockReadings, rules, macBook, now)).toBeNull();
  });
});

describe("forecastSwitchingCoverage", () => {
  const cover = (
    target: AccountFleetPool,
    readings: ReadonlyArray<UsageAccountReading>,
    settings: AccountSwitchingSettings,
  ) => {
    const result = forecastSwitchingCoverage(target, mockFleet, readings, settings, now);
    return {
      coveredUntil: format(result.coveredUntil),
      gap: result.gap && [format(result.gap.start), format(result.gap.end)],
      waiting: result.waiting,
    };
  };

  it("covers Personal Codex until Friday's weekly reset with switching on", () => {
    expect(cover(personalPool, mockReadings, rules)).toEqual({
      coveredUntil: iso("Fri 09:00"),
      gap: null,
      waiting: [],
    });
  });

  it("keeps the insights gap 15:10–15:40 with switching off", () => {
    expect(cover(personalPool, mockReadings, killSwitchOff)).toEqual({
      coveredUntil: null,
      gap: [iso("Thu 15:10"), iso("Thu 15:40")],
      waiting: [main],
    });
  });

  it("keeps Work's gap 14:40–16:20 for a pool of one", () => {
    expect(cover(workPool, mockReadings, rules)).toEqual({
      coveredUntil: null,
      gap: [iso("Thu 14:40"), iso("Thu 16:20")],
      waiting: [work],
    });
  });

  // Main burns 12 an hour: 12% → 5% by 14:40, then Spare 10% → 5% by 15:05 and → 0% by 15:30
  // with Main still at its move point; Main's 5-hour reset at 15:40 restores it.
  it("opens a gap once the moved load runs Spare out with no account left with room", () => {
    const readings = [
      reading(
        main,
        [
          window("session", 12, "Thu 15:40", { pointsPerHour: 12 }),
          window("weekly", 60, "Fri 09:00"),
        ],
        { activeSessions: 4 },
      ),
      reading(spare, [window("session", 10, "Thu 18:10"), window("weekly", 60, "Mon 11:00")]),
    ];
    expect(cover(personalPool, readings, rules)).toEqual({
      coveredUntil: null,
      gap: [iso("Thu 15:30"), iso("Thu 15:40")],
      waiting: [main],
    });
  });

  it("keeps a gap when the only other account's weekly window has no reset time and is spent", () => {
    const readings = [
      reading(
        main,
        [
          window("session", 12, "Thu 15:40", { pointsPerHour: 12 }),
          window("weekly", 60, "Fri 09:00"),
        ],
        { activeSessions: 4 },
      ),
      reading(spare, [
        window("session", 88, "Thu 18:10"),
        { ...window("weekly", 1, "Mon 11:00"), resetsAt: null },
      ]),
    ];
    expect(cover(personalPool, readings, rules)).toEqual({
      coveredUntil: null,
      gap: [iso("Thu 15:05"), iso("Thu 15:40")],
      waiting: [main],
    });
  });

  it("is covered until the earliest weekly reset when nothing is running", () => {
    expect(cover(claudePool, [claudeProReading, claudeMaxReading], rules)).toEqual({
      coveredUntil: iso("Tue 08:00"),
      gap: null,
      waiting: [],
    });
  });
});

describe("pool predictions in a mixed fleet", () => {
  it.each([
    { name: "a signed-in member", key: spare, status: "signedIn", hasPools: true, managed: true },
    { name: "an expiring member", key: spare, status: "expiring", hasPools: true, managed: true },
    {
      name: "a signed-out member",
      key: spare,
      status: "signedOut",
      hasPools: true,
      managed: false,
    },
    { name: "a mismatched member", key: spare, status: "mismatch", hasPools: true, managed: false },
    { name: "an expired member", key: spare, status: "expired", hasPools: true, managed: false },
    { name: "an unverified member", key: spare, status: "unknown", hasPools: true, managed: true },
    {
      name: "a signed-in nonmember",
      key: work,
      status: "signedIn",
      hasPools: true,
      managed: false,
    },
    {
      name: "pools explicitly off",
      key: spare,
      status: "signedIn",
      hasPools: false,
      managed: false,
    },
  ] as const)("with $name on the second machine", ({ key, status, hasPools, managed }) => {
    const original = fleetOf(account(main), account(spare), account(work));
    const fleet: AccountFleet = {
      ...original,
      machines: [original.machines[0]!, { ...original.machines[1]!, hasPools }],
      accounts: original.accounts.map((entry) =>
        entry.key === key
          ? account(key, { signIns: [{}, { environmentId: macBook, status }] })
          : entry,
      ),
    };
    expect(newThreadAccount(personalPool, fleet, mockReadings, rules, devbox, now)).toBe(
      managed ? null : spare,
    );
    expect(expectedPoolMoves(personalPool, fleet, mockReadings, rules, now)).toEqual(
      managed
        ? []
        : [
            {
              fromAccountKey: main,
              toAccountKey: spare,
              moveAtLeftPercent: 5,
              at: at("Thu 14:42:55"),
            },
          ],
    );
    expect(forecastSwitchingCoverage(personalPool, fleet, mockReadings, rules, now)).toEqual(
      managed
        ? {
            coveredUntil: null,
            gap: { start: at("Thu 15:10"), end: at("Thu 15:40") },
            waiting: [main],
          }
        : { coveredUntil: at("Fri 09:00"), gap: null, waiting: [] },
    );
  });
});

describe("threadAccountChipData", () => {
  const spareFirst = fleetOf(
    account(spare, { signIns: [{}, { environmentId: macBook }] }),
    account(main),
    account(work),
  );
  const chip = (input: {
    readonly instanceId?: ProviderInstanceId | null;
    readonly isDraft?: boolean;
    readonly mode?: ThreadAccountMode;
    readonly readings?: ReadonlyArray<UsageAccountReading>;
    readonly fleet?: AccountFleet;
    readonly expectedTurnMinutes?: number;
  }) =>
    threadAccountChipData({
      environmentId: devbox,
      instanceId: input.instanceId === undefined ? instanceOf(main) : input.instanceId,
      isDraft: input.isDraft ?? false,
      mode: input.mode,
      lastRunEndedAt: at("Thu 14:00"),
      fleet: input.fleet ?? spareFirst,
      readings: input.readings ?? mockReadings,
      settings: rules,
      now,
      ...(input.expectedTurnMinutes === undefined
        ? {}
        : { expectedTurnMinutes: input.expectedTurnMinutes }),
    });
  const option = (key: AccountKey, current: boolean, extra: object) => ({
    accountKey: key,
    label: profile(key).label,
    icon: profile(key).icon,
    color: profile(key).color,
    limitedUntil: null,
    current,
    signedInHere: true,
    ...extra,
  });
  const mainAt7 = reading(main, [
    window("session", 7, "Thu 15:40"),
    window("weekly", 29, "Fri 09:00"),
  ]);

  it("shows a draft on Spare, the pool's pick, while automatic", () => {
    const data = chip({ isDraft: true });
    expect(data && { ...data, options: data.options.map((entry) => entry.accountKey) }).toEqual({
      accountKey: spare,
      label: "Spare",
      icon: "leaf",
      color: "#4f7ee0",
      poolKey: personalKey,
      poolName: null,
      poolState: "automatic",
      mode: { _tag: "automatic" },
      announcement: null,
      options: [main, spare],
    });
  });

  it.each([
    { name: "an older fleet", machineWithPools: null, announces: true },
    {
      name: "a machine without pools in a server-managed pool",
      machineWithPools: macBook,
      announces: true,
    },
    { name: "a machine with pools", machineWithPools: devbox, announces: false },
  ])("shows the bound account on $name", ({ machineWithPools, announces }) => {
    const fleet: AccountFleet = {
      ...spareFirst,
      machines: spareFirst.machines.map((machine) =>
        machine.environmentId === machineWithPools ? { ...machine, hasPools: true } : machine,
      ),
    };
    expect(chip({ fleet, isDraft: true })?.accountKey).toBe(
      machineWithPools === devbox ? main : spare,
    );
    expect(chip({ fleet, readings: [mainAt7, spareReading] })).toEqual({
      accountKey: main,
      label: "Main",
      icon: "house",
      color: "#9a5bd8",
      poolKey: personalKey,
      poolName: null,
      poolState: "automatic",
      mode: { _tag: "automatic" },
      announcement: announces
        ? {
            imminent: false,
            reason: "fiveHourLow",
            fromAccountKey: main,
            toAccountKey: spare,
            fromLeftPercent: 7,
            toLeftPercent: 88,
            moveAtLeftPercent: 5,
            windowKind: "session",
          }
        : null,
      options: [
        option(main, true, { leftPercent: 7, resetsAt: at("Thu 15:40") }),
        option(spare, false, { leftPercent: 62, resetsAt: at("Mon 11:00") }),
      ],
    });
  });

  it("keeps the saved pin and the current provider copy on a machine with pools", () => {
    const fleet: AccountFleet = {
      ...spareFirst,
      machines: [{ environmentId: devbox, machineScope: "any", hasPools: true }],
    };
    const data = chip({ fleet, mode: { _tag: "pinned", accountKey: spare } });
    expect(data && [data.accountKey, data.mode, data.announcement]).toEqual([
      main,
      { _tag: "pinned", accountKey: spare },
      null,
    ]);
  });

  it("announces a forecast move for the thread's expected turn length", () => {
    const mainBurning = reading(main, [
      window("session", 12, "Thu 15:40", { pointsPerHour: 20 }),
      window("weekly", 29, "Fri 09:00"),
    ]);
    const readings = [mainBurning, spareReading];
    expect(chip({ readings, expectedTurnMinutes: 24 })?.announcement).toEqual({
      imminent: true,
      reason: "forecastLow",
      fromAccountKey: main,
      toAccountKey: spare,
      fromLeftPercent: 12,
      toLeftPercent: 88,
      moveAtLeftPercent: 5,
      windowKind: "session",
    });
    expect(chip({ readings })?.announcement).toBeNull();
  });

  it("shows a pinned draft on its pin", () => {
    expect(chip({ isDraft: true, mode: { _tag: "pinned", accountKey: main } })?.accountKey).toBe(
      main,
    );
  });

  it.each([
    ["an instance bound to no account", ProviderInstanceId.make("codex-unregistered")],
    ["no instance", null],
  ])("gives null for %s", (_name, instanceId) => {
    expect(chip({ instanceId })).toBeNull();
  });
});

describe("canThreadSwitch", () => {
  const chipFor = (
    fleet: AccountFleet,
    readings: ReadonlyArray<UsageAccountReading>,
    mode?: ThreadAccountMode,
  ) =>
    threadAccountChipData({
      environmentId: devbox,
      instanceId: instanceOf(main),
      isDraft: false,
      mode,
      lastRunEndedAt: null,
      fleet,
      readings,
      settings: rules,
      now,
    })!;

  it.each([
    ["an automatic thread with Spare signed in here", mockFleet, mockReadings, undefined, true],
    [
      "a pinned thread",
      mockFleet,
      mockReadings,
      { _tag: "pinned", accountKey: main } as const,
      false,
    ],
    [
      "Spare limited",
      mockFleet,
      [
        mainReading,
        reading(spare, [window("session", 0, "Thu 18:10")], { limitedUntil: "Thu 18:10" }),
      ],
      undefined,
      false,
    ],
    [
      "Spare signed in only on another machine",
      fleetOf(account(main), account(spare, { signIns: [{ environmentId: macBook }] })),
      mockReadings,
      undefined,
      false,
    ],
  ])("%s gives %s", (_name, fleet, readings, mode, expected) => {
    expect(canThreadSwitch({ chip: chipFor(fleet, readings, mode) })).toBe(expected);
  });

  it("is false for a pool of one", () => {
    const chip = threadAccountChipData({
      environmentId: devbox,
      instanceId: instanceOf(work),
      isDraft: false,
      mode: undefined,
      lastRunEndedAt: null,
      fleet: mockFleet,
      readings: mockReadings,
      settings: rules,
      now,
    })!;
    expect(chip.poolState).toBe("oneAccount");
    expect(canThreadSwitch({ chip })).toBe(false);
  });
});

describe("Claude accounts", () => {
  const claudeFleet = fleetOf(account(claudePro), account(claudeMax));
  const claudeLow = (sessionLeft: number) =>
    reading(
      claudePro,
      [window("session", sessionLeft, "Thu 15:40"), window("weekly", 29, "Fri 09:00")],
      { activeSessions: 9 },
    );
  const claudeSpare = reading(claudeMax, [
    window("session", 88, "Thu 18:10"),
    window("weekly", 62, "Mon 11:00"),
  ]);
  const claudeReadings = [claudeLow(3), claudeSpare];
  const input = (
    overrides: Partial<Parameters<typeof planTurnAccount>[0]> & {
      readonly fleet?: AccountFleet;
    } = {},
  ) => {
    const { fleet = claudeFleet, ...rest } = overrides;
    return {
      provider: "claudeAgent" as const,
      currentAccountKey: claudePro,
      mode: undefined,
      lastRunEndedAt: at("Thu 14:00"),
      midTurnLimit: false,
      candidates: poolCandidates(claudePool, fleet, claudeReadings, devbox),
      settings: rules,
      now,
      ...rest,
    };
  };

  it("moves a thread to its pin", () => {
    expect(
      planTurnAccount(input({ mode: { _tag: "pinned", accountKey: claudeMax } })),
    ).toMatchObject({ _tag: "move", reason: "pinned", to: { accountKey: claudeMax } });
  });

  it("keeps a thread on its own pin", () => {
    expect(planTurnAccount(input({ mode: { _tag: "pinned", accountKey: claudePro } }))).toEqual({
      _tag: "stay",
    });
  });

  it("moves a due returnAtReset and clears the mode", () => {
    expect(
      planTurnAccount(
        input({ mode: { _tag: "returnAtReset", accountKey: claudeMax, at: at("Thu 14:00") } }),
      ),
    ).toMatchObject({ _tag: "move", reason: "returnAtReset", clearsMode: true });
  });

  it("moves on its own at 3% left", () => {
    expect(planTurnAccount(input())).toMatchObject({
      _tag: "move",
      reason: "fiveHourLow",
      to: { accountKey: claudeMax },
    });
  });

  it("moves when a turn stopped at a usage limit", () => {
    expect(planTurnAccount(input({ midTurnLimit: true }))).toMatchObject({
      _tag: "move",
      reason: "limited",
      to: { accountKey: claudeMax },
    });
  });

  describe("on a machine signed in as another account", () => {
    const mismatched = fleetOf(
      account(claudePro, { signIns: [{ status: "mismatch" }] }),
      account(claudeMax),
    );

    it("moves to the account that is signed in", () => {
      expect(planTurnAccount(input({ fleet: mismatched }))).toMatchObject({
        _tag: "move",
        reason: "signInLost",
        to: { accountKey: claudeMax },
      });
    });

    it("still moves to the pin", () => {
      expect(
        planTurnAccount(
          input({ fleet: mismatched, mode: { _tag: "pinned", accountKey: claudeMax } }),
        ),
      ).toMatchObject({ _tag: "move", reason: "pinned" });
    });
  });

  describe("chip data", () => {
    const chip = (overrides: { mode?: ThreadAccountMode; isDraft?: boolean } = {}) =>
      threadAccountChipData({
        environmentId: devbox,
        instanceId: instanceOf(claudePro),
        isDraft: overrides.isDraft ?? false,
        mode: overrides.mode,
        lastRunEndedAt: at("Thu 14:00"),
        fleet: claudeFleet,
        readings: [claudeLow(5), claudeSpare],
        settings: rules,
        now,
      });

    it("announces the move and offers both accounts", () => {
      const data = chip();
      expect(data).toMatchObject({
        accountKey: claudePro,
        poolKey: claudeKey,
        poolState: "automatic",
        mode: { _tag: "automatic" },
        announcement: { imminent: true, toAccountKey: claudeMax },
      });
      expect(data?.options.map((entry) => entry.accountKey)).toEqual([claudeMax, claudePro]);
      expect(canThreadSwitch({ chip: data! })).toBe(true);
    });

    it("keeps a pin and shows a pinned draft on it", () => {
      const mode = { _tag: "pinned", accountKey: claudeMax } as const;
      expect(chip({ mode })?.mode).toEqual(mode);
      expect(chip({ mode, isDraft: true })?.accountKey).toBe(claudeMax);
    });
  });
});

describe("mergeSwitchLists", () => {
  function record(
    switchId: string,
    when: string,
    input: { readonly settledAt?: string; readonly environmentId?: EnvironmentId } = {},
  ): AccountSwitchRecord {
    return {
      switchId,
      threadId: ThreadId.make(`thread-${switchId}`),
      environmentId: input.environmentId ?? devbox,
      runId: null,
      threadTitle: null,
      provider: "codex",
      poolKey: personalKey,
      fromAccountKey: main,
      toAccountKey: spare,
      fromInstanceId: instanceOf(main),
      toInstanceId: instanceOf(spare),
      at: at(when),
      reason: "fiveHourLow",
      trigger: { windowKind: "session", leftPercent: 5, resetsAt: at("Thu 15:40") },
      method: "nativeResume",
      contextTokens: 84_000,
      compactedFromTokens: null,
      savedMinutes: 55,
      firstTurnCacheWriteTokens: input.settledAt === undefined ? null : 96_000,
      settledAt: input.settledAt === undefined ? null : at(input.settledAt),
    };
  }
  const pending = record("thu-1445", "Thu 14:45");
  const settled = record("thu-1445", "Thu 14:45", { settledAt: "Thu 14:52" });
  const older = record("wed-2114", "Wed 21:14", { settledAt: "Wed 21:20" });

  it.each([
    ["the settled copy comes second", [[pending, older], [settled]]],
    ["the settled copy comes first", [[settled], [older, pending]]],
  ])("keeps the settled copy of a switch when %s, newest first", (_name, lists) => {
    expect(mergeSwitchLists(lists)).toEqual([settled, older]);
  });
});
