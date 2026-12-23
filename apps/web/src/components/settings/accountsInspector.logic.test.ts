import {
  AccountKey,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
  type AccountSignIn,
  type AccountSignInStatus,
  type MachineAccountScope,
  type UsageAccountReading,
  type UsageActivityResult,
  type UsageConsumer,
  type UsageWindowForecast,
} from "@t3tools/contracts";
import { mergeAccountFleet } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  accountStatusSentence,
  accountWindowMeters,
  attentionTarget,
  canvasFocusOf,
  linkTargets,
  notConnectedText,
  notSignedOutText,
  pinnedThreadIds,
  poolStateText,
  removeAccountConfirmText,
  runningRows,
  signInAction,
  signInStatusText,
  unreachableMachines,
} from "./accountsInspector.logic";

const devboxBiruk = EnvironmentId.make("devbox-biruk");
const devboxWork = EnvironmentId.make("devbox-work");
const macBook = EnvironmentId.make("macbook");
const mainKey = AccountKey.make("claudeAgent:1111111111111111:none");
const spareKey = AccountKey.make("claudeAgent:2222222222222222:none");
const workKey = AccountKey.make("claudeAgent:3333333333333333:org-work");
const NOW = DateTime.makeUnsafe("2026-12-17T14:05:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (offsetMs: number) => DateTime.makeUnsafe(DateTime.toEpochMillis(NOW) + offsetMs);
/** "HH:MM" in UTC, so each expected sentence reads as the mock data writes it. */
const when = (time: DateTime.Utc) => DateTime.formatIso(time).slice(11, 16);
const names: Record<string, string> = { [mainKey]: "Main", [spareKey]: "Spare", [workKey]: "Work" };
const nameOf = (accountKey: AccountKey) => names[accountKey] ?? "?";

function window(
  windowId: string,
  kind: UsageWindowForecast["kind"],
  usedPercent: number,
  resetsAt: DateTime.Utc | null,
): UsageWindowForecast {
  return {
    windowId,
    kind,
    label: windowId,
    usedPercent,
    resetsAt,
    windowDurationMins: null,
    observedAt: NOW,
    stale: false,
    pointsPerHour: null,
    pace: null,
    runsOutAt: null,
    unusedAtResetPercent: null,
  };
}

function reading(
  accountKey: AccountKey,
  windows: ReadonlyArray<UsageWindowForecast>,
  activeSessions = 0,
): UsageAccountReading {
  return {
    accountKey,
    providerInstanceIds: [],
    windows,
    limitedUntil: null,
    activeSessions,
    lastReadingAt: NOW,
  };
}

// Main at 14:05: 12% left of the 5-hour window until 15:40, 29% of the week until Fri 09:00.
const mainReading = reading(
  mainKey,
  [
    window("five_hour", "session", 88, DateTime.makeUnsafe("2026-12-17T15:40:00Z")),
    window("seven_day", "weekly", 71, DateTime.makeUnsafe("2026-12-18T09:00:00Z")),
    window("seven_day_opus", "weekly", 99, DateTime.makeUnsafe("2026-12-18T09:00:00Z")),
  ],
  9,
);
const mainToSpare = {
  fromAccountKey: mainKey,
  toAccountKey: spareKey,
  moveAtLeftPercent: 5,
  at: DateTime.makeUnsafe("2026-12-17T14:45:00Z"),
};

describe("accountWindowMeters", () => {
  it("shows the 5-hour and weekly windows in % left with their resets, and leaves out model-scoped windows", () => {
    expect(accountWindowMeters(mainReading, NOW)).toEqual([
      {
        kind: "session",
        label: "5-hour",
        leftPercent: 12,
        resetsAt: DateTime.makeUnsafe("2026-12-17T15:40:00Z"),
        tone: "warning",
      },
      {
        kind: "weekly",
        label: "Weekly",
        leftPercent: 29,
        resetsAt: DateTime.makeUnsafe("2026-12-18T09:00:00Z"),
        tone: null,
      },
    ]);
  });

  it("reads a window whose reset has passed as full, and a missing window as absent", () => {
    const stale = reading(spareKey, [window("five_hour", "session", 95, at(-MINUTE))]);
    expect(accountWindowMeters(stale, NOW)).toEqual([
      { kind: "session", label: "5-hour", leftPercent: 100, resetsAt: null, tone: null },
    ]);
    expect(accountWindowMeters(null, NOW)).toEqual([]);
  });

  it("marks 10% left or less as an error", () => {
    const low = reading(workKey, [window("five_hour", "session", 91, at(2 * HOUR))]);
    expect(accountWindowMeters(low, NOW)[0]?.tone).toBe("error");
  });
});

describe("accountStatusSentence", () => {
  const base = { newThreadKey: null, moves: [], coverage: null, now: NOW, nameOf, when };

  it("says how many agents run, where they hand off and when the account refills", () => {
    expect(
      accountStatusSentence({
        ...base,
        accountKey: mainKey,
        reading: mainReading,
        newThreadKey: spareKey,
        moves: [mainToSpare],
      }),
    ).toBe("In use · 9 agents. Hands off to Spare at 5% left, about 14:45. Refills 15:40.");
  });

  it("refills at the weekly reset when the weekly window is the tighter one that hands off", () => {
    const weeklyTight = reading(
      mainKey,
      [
        window("five_hour", "session", 50, DateTime.makeUnsafe("2026-12-17T15:40:00Z")),
        window("seven_day", "weekly", 90, DateTime.makeUnsafe("2026-12-18T09:00:00Z")),
      ],
      3,
    );
    expect(
      accountStatusSentence({
        ...base,
        accountKey: mainKey,
        reading: weeklyTight,
        moves: [mainToSpare],
      }),
    ).toBe("In use · 3 agents. Hands off to Spare at 5% left, about 14:45. Refills 09:00.");
  });

  it("says new threads start on the account and which account's agents it takes", () => {
    expect(
      accountStatusSentence({
        ...base,
        accountKey: spareKey,
        reading: reading(spareKey, [window("five_hour", "session", 12, at(4 * HOUR))]),
        newThreadKey: spareKey,
        moves: [mainToSpare],
      }),
    ).toBe("New threads start here. Takes Main's agents about 14:45.");
  });

  it("states a move with no pace by its threshold alone", () => {
    const move = { ...mainToSpare, at: null };
    expect(
      accountStatusSentence({ ...base, accountKey: mainKey, reading: mainReading, moves: [move] }),
    ).toBe("In use · 9 agents. Hands off to Spare at 5% left. Refills 15:40.");
    expect(
      accountStatusSentence({ ...base, accountKey: spareKey, reading: null, moves: [move] }),
    ).toBe("Takes Main's agents at 5% left.");
  });

  it("says when a waiting account runs out and how long its gap lasts", () => {
    expect(
      accountStatusSentence({
        ...base,
        accountKey: workKey,
        reading: reading(workKey, [window("five_hour", "session", 91, at(2 * HOUR))], 1),
        coverage: {
          coveredUntil: null,
          gap: {
            start: DateTime.makeUnsafe("2026-12-17T14:40:00Z"),
            end: DateTime.makeUnsafe("2026-12-17T16:20:00Z"),
          },
          waiting: [workKey],
        },
      }),
    ).toBe("In use · 1 agent. Runs out about 14:40. Gap until 16:20.");
  });

  it("says nothing for an idle account with no move", () => {
    expect(
      accountStatusSentence({
        ...base,
        accountKey: spareKey,
        reading: reading(spareKey, []),
        newThreadKey: mainKey,
        moves: [mainToSpare].map((move) => ({ ...move, toAccountKey: workKey })),
      }),
    ).toBeNull();
  });
});

describe("pool state", () => {
  it.each([
    ["automatic", 2, "Automatic"],
    ["off", 2, "Switching off"],
    ["providerNotSwitchable", 2, "Manual"],
    ["providerNotSwitchable", 1, "One account"],
    ["oneAccount", 1, "One account"],
    [null, 2, null],
  ] as const)("reads %s with %i accounts as %s", (state, count, text) => {
    expect(poolStateText(state, count)).toBe(text);
  });
});

function signIn(
  accountKey: AccountKey,
  environmentId: EnvironmentId,
  status: AccountSignInStatus,
  overrides: Partial<AccountSignIn> = {},
) {
  return {
    environmentId,
    instanceId: ProviderInstanceId.make("claudeAgent"),
    accountKey,
    origin: "adopted" as const,
    status,
    mismatchKind: null,
    observedAccountKey: accountKey,
    loginExpiresAt: null,
    boundaryOverride: false,
    eligibleForAutomatic: status === "signedIn" || status === "expiring",
    checkedAt: null,
    ...overrides,
  };
}

describe("sign-in lines", () => {
  it.each([
    ["signedIn", "signOut"],
    ["expiring", "signInAgain"],
    ["expired", "signInAgain"],
    ["signedOut", "signInAgain"],
    ["mismatch", "review"],
    ["unknown", "checkAgain"],
  ] as const)("offers %s the %s action", (status, action) => {
    expect(signInAction(status)).toBe(action);
  });

  it.each([
    [
      "signed in with an expiry",
      "signedIn",
      { loginExpiresAt: at(23 * 24 * HOUR + HOUR) },
      "Good for 23 days",
    ],
    ["signed in", "signedIn", {}, "Signed in"],
    ["expiring", "expiring", { loginExpiresAt: at(2 * 24 * HOUR + 6 * HOUR) }, "Expires in 2 days"],
    ["expired", "expired", { loginExpiresAt: at(-17 * HOUR) }, "Expired 21:05"],
    ["expired without a time", "expired", {}, "Expired"],
    ["signed out", "signedOut", {}, "Signed out"],
    ["a different account", "mismatch", { mismatchKind: "otherAccount" }, "Different account"],
    [
      "another organization",
      "mismatch",
      { mismatchKind: "otherOrganization" },
      "Different account",
    ],
    ["unchecked", "unknown", {}, "Couldn't check"],
  ] as const)("states %s with its time", (_name, status, overrides, text) => {
    expect(signInStatusText(signIn(mainKey, devboxBiruk, status, overrides), NOW, when)).toBe(text);
  });
});

function entry(key: AccountKey, work = false): AccountRegistryEntry {
  return {
    key,
    provider: "claudeAgent",
    organizationId: work ? "org-work" : null,
    planKind: work ? "organization" : "individual",
    plan: work ? "team" : "max",
    scope: work ? "work" : "personal",
    label: null,
    icon: "house",
    color: "#9a5bd8",
    poolOverride: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function snapshot(
  environmentId: EnvironmentId,
  machineScope: MachineAccountScope,
  accounts: ReadonlyArray<AccountRegistryEntry>,
  signIns: ReadonlyArray<AccountSignIn>,
): AccountRegistrySnapshot {
  return { environmentId, machineScope, accounts, pools: [], signIns };
}

const strip = ({ environmentId: _, ...rest }: ReturnType<typeof signIn>): AccountSignIn => rest;
const fleet = mergeAccountFleet([
  snapshot(
    devboxBiruk,
    "personal",
    [entry(mainKey), entry(spareKey)],
    [strip(signIn(mainKey, devboxBiruk, "signedIn"))],
  ),
  snapshot(
    devboxWork,
    "work",
    [entry(workKey, true)],
    [strip(signIn(workKey, devboxWork, "signedIn"))],
  ),
  snapshot(macBook, "work", [entry(workKey, true)], []),
]);
const machines = [
  { environmentId: devboxBiruk, label: "devbox · biruk" },
  { environmentId: devboxWork, label: "devbox · work" },
  { environmentId: macBook, label: "MacBook" },
];
const accountOf = (key: AccountKey) => fleet.accounts.find((account) => account.key === key)!;
const everywhere = new Set([devboxBiruk, devboxWork, macBook]);

describe("linkTargets", () => {
  it("offers a personal account's own machine again and asks before work machines", () => {
    const targets = linkTargets({
      fleet,
      account: accountOf(mainKey),
      machines,
      manageable: everywhere,
    });
    expect(
      targets.map(({ environmentId, label, verdict, text }) => [
        environmentId,
        label,
        verdict.kind,
        text,
      ]),
    ).toEqual([
      [devboxBiruk, "devbox · biruk", "signInAgain", "Signed in · sign in again"],
      [devboxWork, "devbox · work", "outsideBoundary", "Work machine · Sign in anyway…"],
      [macBook, "MacBook", "outsideBoundary", "Work machine · Sign in anyway…"],
    ]);
  });

  it("offers a work account's machines and calls a personal machine personal", () => {
    const targets = linkTargets({
      fleet,
      account: accountOf(workKey),
      machines,
      manageable: everywhere,
    });
    expect(targets.map(({ verdict, text }) => [verdict.kind, text])).toEqual([
      ["outsideBoundary", "Personal machine · Sign in anyway…"],
      ["signInAgain", "Signed in · sign in again"],
      ["signIn", "Sign in here"],
    ]);
  });

  it("says a machine this session cannot manage can't take a sign-in", () => {
    const targets = linkTargets({
      fleet,
      account: accountOf(workKey),
      machines,
      manageable: new Set([devboxWork]),
    });
    expect(targets.map(({ verdict, text }) => [verdict.kind, text])).toEqual([
      ["unavailable", "Can't sign in here"],
      ["signInAgain", "Signed in · sign in again"],
      ["unavailable", "Can't sign in here"],
    ]);
  });
});

describe("running", () => {
  const consumer = (
    kind: UsageConsumer["kind"],
    key: string,
    label: string | null,
    threadId: string | null = null,
  ): UsageConsumer => ({
    kind,
    key,
    label,
    threadId: threadId === null ? null : ThreadId.make(threadId),
    initiative: null,
  });
  const row = (
    value: UsageConsumer,
    accountKeys: ReadonlyArray<AccountKey>,
    activeSessions: number,
  ) => ({
    consumer: value,
    accounts: accountKeys.map((accountKey) => ({
      accountKey,
      windowCostUsd: 1,
      costPerHourUsd: 1,
    })),
    activeSessions,
  });
  const activity: UsageActivityResult = {
    windows: [],
    rows: [
      row(
        consumer("coordinator", "coordinator", "Personal coordinator", "thread-coordinator"),
        [mainKey],
        1,
      ),
      row(consumer("initiative", "account-fleet", null), [mainKey], 6),
      row(
        consumer("thread", "thread-ledger", "Refactor the usage ledger reader", "thread-ledger"),
        [mainKey],
        1,
      ),
      row(consumer("terminal", "homebase", null), [mainKey], 1),
      {
        consumer: consumer("thread", "thread-moved", "Moved to Spare an hour ago", "thread-moved"),
        accounts: [
          { accountKey: mainKey, windowCostUsd: 2, costPerHourUsd: 0 },
          { accountKey: spareKey, windowCostUsd: 1, costPerHourUsd: 3 },
        ],
        activeSessions: 2,
      },
      row(
        consumer("thread", "thread-work", "Retry policy for card declines", "thread-work"),
        [workKey],
        1,
      ),
      row(consumer("thread", "thread-done", "Finished an hour ago", "thread-done"), [mainKey], 0),
    ],
  };

  it("lists what runs on the account, busiest first, and badges its pinned threads", () => {
    const pinned = pinnedThreadIds(
      [
        {
          id: ThreadId.make("thread-ledger"),
          accountMode: { _tag: "pinned", accountKey: mainKey },
        },
        {
          id: ThreadId.make("thread-coordinator"),
          accountMode: { _tag: "pinned", accountKey: spareKey },
        },
        { id: ThreadId.make("thread-work"), accountMode: { _tag: "automatic" } },
        { id: ThreadId.make("thread-done") },
      ],
      mainKey,
    );
    expect(pinned).toEqual(new Set([ThreadId.make("thread-ledger")]));
    expect(
      runningRows(activity, mainKey, pinned).map(
        ({ kind, name, activeSessions, pinned: badge }) => [kind, name, activeSessions, badge],
      ),
    ).toEqual([
      ["initiative", "account-fleet", 6, false],
      ["terminal", "homebase", 1, false],
      ["coordinator", "Personal coordinator", 1, false],
      ["thread", "Refactor the usage ledger reader", 1, true],
    ]);
  });
});

describe("Remove account", () => {
  it.each([
    [
      9,
      "Remove Main from RuCode? It signs out on every connected machine and its 9 running agents stop.",
    ],
    [
      1,
      "Remove Main from RuCode? It signs out on every connected machine and its 1 running agent stops.",
    ],
    [0, "Remove Main from RuCode? It signs out on every connected machine."],
  ])("names what happens to %i running agents", (agents, text) => {
    expect(removeAccountConfirmText("Main", agents)).toBe(text);
  });

  it("names the machines it cannot reach, since a sign-in there stays", () => {
    const machines = [
      { label: "devbox · biruk", load: { kind: "ready" } },
      { label: "MacBook", load: { kind: "disconnected" } },
      { label: "devbox · work", load: { kind: "failed" } },
      { label: "Studio", load: { kind: "loading" } },
    ];
    expect(unreachableMachines(machines)).toEqual(["MacBook", "devbox · work", "Studio"]);
    expect(notConnectedText(["MacBook"], "en")).toBe(
      "Couldn't reach MacBook. A sign-in there stays until you sign out on that machine.",
    );
    expect(notConnectedText(["MacBook", "Studio"], "en")).toBe(
      "Couldn't reach MacBook and Studio. A sign-in there stays until you sign out on that machine.",
    );
    expect(notConnectedText([], "en")).toBeNull();
  });

  it("names every machine that did not sign out", () => {
    expect(notSignedOutText(["MacBook"], "en")).toBe("MacBook did not sign out. Try again.");
    expect(notSignedOutText(["devbox · work", "MacBook"], "en")).toBe(
      "devbox · work and MacBook did not sign out. Try again.",
    );
  });
});

describe("selection", () => {
  it("opens a sign-in problem on its own line and lights its account on the canvas", () => {
    const target = attentionTarget({
      kind: "mismatch",
      environmentId: macBook,
      instanceId: ProviderInstanceId.make("claudeAgent"),
      accountKey: workKey,
      at: null,
    });
    expect(target).toEqual({
      kind: "signIn",
      accountKey: workKey,
      environmentId: macBook,
      instanceId: "claudeAgent",
    });
    expect(canvasFocusOf(target)).toEqual({ kind: "account", accountKey: workKey });
    expect(canvasFocusOf({ kind: "machine", environmentId: macBook })).toEqual({
      kind: "machine",
      environmentId: macBook,
    });
    expect(canvasFocusOf(null)).toBeNull();
  });
});
