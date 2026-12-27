import {
  AccountKey,
  AccountPoolKey,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type AccountRunWait,
  type AccountSwitchRecord,
  type UsageAccountReading,
} from "@t3tools/contracts";
import type { PoolTurnInput } from "@t3tools/shared/accountPools";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { accountMoveMarker, accountWaitRow, threadAccountNotice } from "./accountNotices.ts";

const now = DateTime.makeUnsafe("2026-12-26T10:00:00Z");
const until = DateTime.add(now, { hours: 1 });
const environmentId = EnvironmentId.make("laptop");
const poolId = AccountPoolKey.make("main");
const home = AccountKey.make("a");
const spare = AccountKey.make("b");
const fromInstanceId = ProviderInstanceId.make("first");
const toInstanceId = ProviderInstanceId.make("second");
const stamp = { by: environmentId, at: 1 };
const existence = { removed: false, stamp };
const reading: UsageAccountReading = {
  accountKey: home,
  providerInstanceIds: [fromInstanceId],
  activeSessions: 0,
  lastReadingAt: now,
  limitedUntil: null,
  windows: [
    {
      windowId: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 98,
      resetsAt: until,
      windowDurationMins: 300,
      observedAt: now,
      stale: false,
      pace: null,
      pointsPerHour: null,
      runsOutAt: null,
      unusedAtResetPercent: null,
    },
  ],
};
const input: PoolTurnInput = {
  environmentId,
  book: {
    version: 1,
    accounts: [home, spare].map((key) => ({
      key,
      existence,
      provider: "claudeAgent",
      owner: "personal",
      kind: "plan",
      settings: { name: key === home ? "Home" : "Spare", color: "#ababab", icon: "leaf", stamp },
    })),
    pools: [
      {
        id: poolId,
        provider: "claudeAgent",
        existence: { ...existence, replacedBy: null },
        settings: {
          name: null,
          owner: "personal",
          keep: { _tag: "percent", left: 2 },
          switchAutomatically: true,
          stamp,
        },
      },
    ],
    memberships: [home, spare].map((accountKey) => ({
      poolId,
      accountKey,
      existence: { ...existence, crossingAcceptedAt: null },
      settings: { backup: false, order: 0, keep: null, stamp },
    })),
    machineDefaults: [],
    instances: [],
  },
  provider: "claudeAgent",
  model: "opus",
  now,
  thread: { accountPool: { poolId, from: "thread" } },
  currentAccountKey: home,
  parentPoolId: null,
  projectPoolId: null,
  backgroundWork: false,
  midTurnLimit: null,
  choiceMadeAt: null,
  lastRunEndedAt: now,
  turnedOff: new Set(),
  withoutMemory: new Set(),
  withoutModel: new Set(),
  readings: [reading],
  signIns: [home, spare].map((accountKey) => ({
    accountKey,
    instanceId: accountKey === home ? fromInstanceId : toInstanceId,
    status: "signedIn",
    origin: "addAccount",
    mismatchKind: null,
    observedAccountKey: accountKey,
    loginExpiresAt: null,
    boundaryOverride: false,
    eligibleForAutomatic: true,
    checkedAt: now,
  })),
};
const long = { ...input, conversation: { usedTokens: 210_000 }, shortenedSinceLastTurn: false };
const useLast = { _tag: "useLast", accountKey: home, percent: 2 } as const;
const move = {
  _tag: "nextTurnMoves",
  from: home,
  to: spare,
  cause: "keepReached",
  percent: 2,
  useLast,
};
const pinnedWait: AccountRunWait = {
  reason: "pinnedLimit",
  accountKey: spare,
  until,
  canSpendKept: false,
};
const thread = {
  ...input.thread,
  accountWait: pinnedWait,
  accountChoice: { _tag: "pinned", accountKey: spare },
} as const;
const record: AccountSwitchRecord = {
  switchId: "move",
  threadId: ThreadId.make("thread"),
  environmentId,
  runId: null,
  threadTitle: null,
  provider: "claudeAgent",
  poolKey: poolId,
  fromAccountKey: home,
  toAccountKey: spare,
  fromInstanceId,
  toInstanceId,
  at: now,
  reason: "fiveHourLow",
  trigger: { windowKind: "session", leftPercent: 2, resetsAt: until },
  method: "nativeResume",
  contextTokens: 240_000,
  compactedFromTokens: null,
  savedMinutes: 60,
  firstTurnCacheWriteTokens: null,
  settledAt: null,
};

describe("threadAccountNotice", () => {
  it.each([
    [199_999, false, null],
    [200_000, false, { message: "/compact", estimatedTokens: 200_000 }],
    [210_000, false, { message: "/compact", estimatedTokens: 210_000 }],
    [210_000, true, null],
  ] as const)(
    "checks the whole context at %i tokens, already shortened %s",
    (usedTokens, shortenedSinceLastTurn, shorten) => {
      const conversation = { usedTokens, lastUsedTokens: 300, cachedInputTokens: 180_000 };
      expect(threadAccountNotice({ ...input, conversation, shortenedSinceLastTurn })).toEqual({
        _tag: "ready",
        banner: { ...move, shorten },
        waitingBox: null,
      });
    },
  );

  it.each([
    [
      "limited",
      {
        readings: [
          {
            ...reading,
            confirmedLimits: [
              { accountKey: home, modelIds: null, windowId: null, until, confirmedAt: now },
            ],
          },
        ],
      },
    ],
    ["signInLost", { signIns: input.signIns.slice(1) }],
    ["memoryUnavailable", { withoutMemory: new Set([home]) }],
    ["modelMissing", { withoutModel: new Set([fromInstanceId]) }],
    ["notAllowedHere", { turnedOff: new Set([fromInstanceId]) }],
    ["limitedMidTurn", { midTurnLimit: { alreadyMoved: false, until } }],
  ] as const)("does not offer shortening or held usage when blocked by %s", (cause, change) => {
    expect(threadAccountNotice({ ...long, ...change })).toEqual({
      _tag: "ready",
      banner: { ...move, cause, useLast: null, shorten: null },
      waitingBox: null,
    });
  });

  it("offers shortening for a manual move even with plenty left", () => {
    expect(
      threadAccountNotice({
        ...long,
        readings: [],
        thread: { ...input.thread, accountChoice: { _tag: "picked", accountKey: spare } },
      }),
    ).toEqual({
      _tag: "ready",
      banner: {
        ...move,
        cause: "picked",
        percent: null,
        useLast: null,
        shorten: { message: "/compact", estimatedTokens: 210_000 },
      },
      waitingBox: null,
    });
  });

  it.each([
    ["no move", { readings: [] }],
    ["first turn", { currentAccountKey: null }],
    ["background work holds the old account", { backgroundWork: true }],
  ] as const)("shows no notice for %s", (_, change) => {
    expect(threadAccountNotice({ ...long, ...change })).toEqual({
      _tag: "ready",
      banner: null,
      waitingBox: null,
    });
  });

  it("gives a recorded wait priority over a forecast and says where unpin leads", () => {
    expect(threadAccountNotice({ ...long, thread })).toEqual({
      _tag: "ready",
      banner: {
        _tag: "pinnedWait",
        poolId,
        environmentId,
        wait: pinnedWait,
        actions: ["unpin"],
        useLast: null,
        // The readings show room, so there is no limit to name.
        blocked: null,
        // Unpinning would only land on the account already being waited for.
        unpinTo: null,
      },
      waitingBox: { action: "queue", line: "sendsWhenBack", wait: pinnedWait },
    });
  });

  it("names the limit a pin can hit, not the amount the pool keeps back", () => {
    const window = reading.windows[0]!;
    const pinnedReading: UsageAccountReading = {
      ...reading,
      accountKey: spare,
      providerInstanceIds: [toInstanceId],
      windows: [
        { ...window, usedPercent: 100 },
        {
          ...window,
          windowId: "seven_day",
          kind: "weekly",
          label: "Week",
          usedPercent: 99,
          resetsAt: DateTime.add(now, { days: 1 }),
          windowDurationMins: 10080,
        },
      ],
    };
    expect(
      threadAccountNotice({ ...long, readings: [reading, pinnedReading], thread }),
    ).toMatchObject({
      banner: { blocked: { backAt: until, limit: { kind: "session" } } },
    });
  });

  it("offers the remaining reserve when the entire pool must wait", () => {
    const wait = { reason: "limit", accountKey: home, until, canSpendKept: true };
    expect(threadAccountNotice({ ...long, signIns: input.signIns.slice(0, 1) })).toEqual({
      _tag: "ready",
      banner: {
        _tag: "poolAtLimit",
        poolId,
        environmentId,
        wait,
        actions: ["chooseAccount"],
        useLast,
      },
      waitingBox: { action: "queue", line: "sendsWhenBack", wait },
    });
  });

  it("offers the reserve of a different account when the first to reset is empty", () => {
    const earlier = DateTime.add(now, { minutes: 15 });
    const wait = { reason: "limit", accountKey: spare, until: earlier, canSpendKept: true };
    const empty = {
      ...reading,
      accountKey: spare,
      providerInstanceIds: [toInstanceId],
      windows: [{ ...reading.windows[0]!, usedPercent: 100, resetsAt: earlier }],
    };
    expect(threadAccountNotice({ ...long, readings: [reading, empty] })).toEqual({
      _tag: "ready",
      banner: {
        _tag: "poolAtLimit",
        poolId,
        environmentId,
        wait,
        actions: ["chooseAccount"],
        useLast,
      },
      waitingBox: { action: "queue", line: "sendsWhenBack", wait },
    });
  });

  it("waits for background work even when the current account has a known reset", () => {
    const wait = {
      reason: "backgroundWork",
      accountKey: home,
      until,
      canSpendKept: false,
    } as const;
    const limited = { ...reading, windows: [{ ...reading.windows[0]!, usedPercent: 100 }] };
    expect(
      threadAccountNotice({ ...long, readings: [limited], backgroundWork: true }),
    ).toMatchObject({
      banner: { _tag: "backgroundWork" },
      waitingBox: { line: "reason", wait },
    });
    expect(accountWaitRow({ ...input, thread: { accountWait: wait } })).toEqual({
      _tag: "ready",
      row: { _tag: "waiting", accountKey: null, name: null, until: null },
    });
  });

  it("queues for sign-in without inventing a reset", () => {
    const wait = { reason: "signedOut", accountKey: null, until: null, canSpendKept: false };
    expect(threadAccountNotice({ ...long, signIns: [] })).toEqual({
      _tag: "ready",
      banner: { _tag: "noSignIn", poolId, environmentId, wait, actions: ["signIn"], useLast: null },
      waitingBox: { action: "queue", line: "sendsAfterSignIn", wait },
    });
  });

  it.each([
    ["pinnedSignedOut", "pinnedWait", ["signIn", "unpin"], "sendsAfterSignIn"],
    ["modelMissing", "modelMissing", ["chooseModel"], "reason"],
    ["emptyPool", "emptyPool", ["addAccount"], "reason"],
    ["memoryUnavailable", "memoryUnavailable", ["retry"], "reason"],
    ["crossingNeedsYes", "crossingNeedsYes", ["chooseAccount"], "reason"],
    ["spending", "spending", [], "reason"],
  ] as const)("keeps the specific %s wait and recovery", (reason, tag, actions, line) => {
    const wait = { ...pinnedWait, reason, until: null };
    expect(
      threadAccountNotice({ ...long, thread: { ...input.thread, accountWait: wait } }),
    ).toEqual({
      _tag: "ready",
      banner: {
        _tag: tag,
        poolId,
        environmentId,
        wait,
        actions,
        useLast: null,
        ...(tag === "pinnedWait" && { unpinTo: null, blocked: null }),
      },
      waitingBox: { action: "queue", line, wait },
    });
  });

  it("names the account unpinning would move to", () => {
    const readings = [
      { ...reading, windows: [{ ...reading.windows[0]!, usedPercent: 10 }] },
      {
        ...reading,
        accountKey: spare,
        providerInstanceIds: [toInstanceId],
        windows: [{ ...reading.windows[0]!, usedPercent: 100 }],
      },
    ];
    const notice = threadAccountNotice({ ...long, currentAccountKey: spare, readings, thread });
    expect(notice).toMatchObject({
      banner: {
        _tag: "pinnedWait",
        unpinTo: home,
        blocked: { limit: { kind: "session", leftPercent: 0, state: "reached" }, backAt: until },
      },
    });
  });
});

describe("accountWaitRow", () => {
  it("names the account the thread is waiting for, even when another is current", () => {
    expect(accountWaitRow({ ...input, thread })).toEqual({
      _tag: "ready",
      row: { _tag: "waitsUntil", accountKey: spare, name: "Spare", until },
    });
    expect(
      accountWaitRow({ ...input, thread: { accountWait: { ...pinnedWait, until: null } } }),
    ).toEqual({
      _tag: "ready",
      row: { _tag: "waitsFor", accountKey: spare, name: "Spare", until: null },
    });
    expect(
      accountWaitRow({
        ...input,
        thread: { accountWait: { ...pinnedWait, accountKey: null, until: null } },
      }),
    ).toEqual({
      _tag: "ready",
      row: { _tag: "waiting", accountKey: null, name: null, until: null },
    });
    // An empty pool's wait records the bound account, which the thread is not waiting for.
    expect(
      accountWaitRow({
        ...input,
        thread: { accountWait: { ...pinnedWait, reason: "emptyPool", until: null } },
      }),
    ).toEqual({
      _tag: "ready",
      row: { _tag: "waiting", accountKey: null, name: null, until: null },
    });
    expect(accountWaitRow(input)).toEqual({ _tag: "ready", row: null });
  });
});

describe("accountMoveMarker", () => {
  const from = { accountKey: home, name: "Home" };
  const to = { accountKey: spare, name: "Spare" };
  it("keeps the original trigger and reason on a pre-pools move", () => {
    expect(accountMoveMarker({ book: input.book, record })).toEqual({
      _tag: "ready",
      line: "downTo",
      from,
      to,
      reason: "fiveHourLow",
      record,
    });
    expect(
      accountMoveMarker({
        book: input.book,
        record: { ...record, reason: "limited", trigger: { ...record.trigger!, leftPercent: 40 } },
      }),
    ).toMatchObject({ line: "continued", reason: "limited" });
  });

  it.each([
    ["continued", { cause: "limitedMidTurn", trigger: null }],
    ["summary", { cause: "keepReached", method: "summaryHandoff" }],
    ["downTo", { cause: "keepReached", trigger: { ...record.trigger!, resetsAt: null } }],
    ["reachedLimit", { cause: "keepReached", trigger: { ...record.trigger!, leftPercent: 0.2 } }],
    ["moved", { cause: "picked", trigger: null }],
    ["moved", { cause: "cacheExpired", trigger: { ...record.trigger!, leftPercent: 60 } }],
  ] as const)(
    "selects %s and uses the recorded cause even if the source is gone",
    (line, change) => {
      const moved = { ...record, ...change };
      expect(
        accountMoveMarker({
          book: { ...input.book, accounts: input.book.accounts.slice(1) },
          record: moved,
        }),
      ).toEqual({
        _tag: "ready",
        line,
        from: { accountKey: home, name: null },
        to,
        reason: change.cause,
        record: moved,
      });
    },
  );

  it("labels a company destination only when the move crosses to it", () => {
    const moved = { ...record, crossedOwner: true, method: "summaryHandoff" as const };
    const accounts = [input.book.accounts[0]!, { ...input.book.accounts[1]!, owner: "org:acme" }];
    expect(accountMoveMarker({ book: { ...input.book, accounts }, record: moved })).toEqual({
      _tag: "ready",
      line: "companyAccount",
      from,
      to,
      reason: "fiveHourLow",
      record: moved,
    });
    expect(accountMoveMarker({ book: input.book, record: moved })).toMatchObject({
      line: "summary",
    });
    const picked = { ...moved, reason: "pinned", cause: "picked", trigger: null } as const;
    expect(accountMoveMarker({ book: { ...input.book, accounts }, record: picked })).toMatchObject({
      line: "movedToCompany",
    });
    expect(accountMoveMarker({ book: input.book, record: picked })).toMatchObject({
      line: "movedWithSummary",
    });
  });
});

it.each([
  ["loading", "readingsLoading", []],
  ["failed", "readingsFailed", ["retry"]],
  ["unknown", "editOutcomeUnknown", ["retry"]],
] as const)(
  "keeps the confirmed account instead of predicting while %s",
  (state, reason, actions) => {
    const pending = { ...long, thread, state };
    const expected = {
      _tag: state,
      currentAccountKey: home,
      choice: thread.accountChoice,
      reason,
      actions,
    };
    expect(threadAccountNotice(pending)).toEqual(expected);
    expect(accountWaitRow(pending)).toEqual(expected);
    expect(accountMoveMarker({ ...pending, record })).toEqual(expected);
  },
);
