import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  AccountSwitchingError,
  AccountSwitchingSettings,
  AccountSwitchList,
  AccountSwitchListInput,
  AccountSwitchMethod,
  AccountSwitchReason,
  AccountSwitchRecord,
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  ThreadAccountMode,
  ThreadAccountChoice,
  threadAccountChoice,
  AccountRunWait,
  AccountSwitchCause,
} from "./accountSwitching.ts";

const DEFAULTS = {
  automatic: true,
  moveAtFiveHourLeftPercent: 5,
  moveAtWeeklyLeftPercent: 2,
  moveWhenIdleLeftPercent: 10,
  idleAfterMinutes: 60,
  waitIfResetWithinMinutes: 15,
  extraRoomPercent: 15,
  compactOverTokens: 200_000,
};

const decodeSettings = Schema.decodeUnknownSync(AccountSwitchingSettings);
const encodeSettings = Schema.encodeSync(AccountSwitchingSettings);
const modeCodec = Schema.toCodecJson(ThreadAccountMode);
const decodeMode = Schema.decodeUnknownSync(modeCodec);
const encodeMode = Schema.encodeSync(modeCodec);
const recordCodec = Schema.toCodecJson(AccountSwitchRecord);
const decodeRecord = Schema.decodeUnknownSync(recordCodec);
const encodeRecord = Schema.encodeSync(recordCodec);
const decodeListInput = Schema.decodeUnknownSync(Schema.toCodecJson(AccountSwitchListInput));
const decodeList = Schema.decodeUnknownSync(Schema.toCodecJson(AccountSwitchList));
const errorCodec = Schema.toCodecJson(AccountSwitchingError);

const wireRecord = {
  switchId: "0b8f6c1e-8f43-4f0e-9a53-2f4f1f9a1c11",
  threadId: "thread-1",
  environmentId: "devbox-biruk",
  runId: null,
  threadTitle: null,
  provider: "claudeAgent",
  poolKey: "pool-work",
  fromAccountKey: "account-main",
  toAccountKey: "account-spare",
  fromInstanceId: "claude_main",
  toInstanceId: "claude_spare",
  at: "2026-10-01T12:00:00.000Z",
  reason: "pinned",
  trigger: null,
  method: "nativeResume",
  contextTokens: null,
  compactedFromTokens: null,
  savedMinutes: null,
  firstTurnCacheWriteTokens: null,
  settledAt: null,
};

describe("AccountSwitchingSettings", () => {
  it("decodes an empty struct to every default", () => {
    expect(decodeSettings({})).toStrictEqual(DEFAULTS);
    expect(DEFAULT_ACCOUNT_SWITCHING_SETTINGS).toStrictEqual(DEFAULTS);
  });

  it.each([true, false])("round-trips a stored moveOnForecast of %s", (moveOnForecast) => {
    const settings = decodeSettings({ moveOnForecast });
    expect(settings).toStrictEqual({ ...DEFAULTS, moveOnForecast });
    expect(encodeSettings(settings)).toStrictEqual(settings);
  });

  it.each([
    ["moveAtFiveHourLeftPercent", 0, 50],
    ["moveAtWeeklyLeftPercent", 0, 50],
    ["moveWhenIdleLeftPercent", 0, 50],
    ["idleAfterMinutes", 5, 1440],
    ["waitIfResetWithinMinutes", 0, 120],
    ["extraRoomPercent", 0, 100],
    ["compactOverTokens", 50_000, 1_000_000],
  ])("accepts whole numbers of %s from %i to %i only", (field, min, max) => {
    expect(decodeSettings({ [field]: min })).toStrictEqual({ ...DEFAULTS, [field]: min });
    expect(decodeSettings({ [field]: max })).toStrictEqual({ ...DEFAULTS, [field]: max });
    expect(() => decodeSettings({ [field]: min - 1 })).toThrow();
    expect(() => decodeSettings({ [field]: max + 1 })).toThrow();
    expect(() => decodeSettings({ [field]: min + 0.5 })).toThrow();
  });
});

describe("ThreadAccountMode", () => {
  it.each([
    { _tag: "automatic" },
    { _tag: "pinned", accountKey: "account-main" },
    { _tag: "returnAtReset", accountKey: "account-main", at: "2026-10-01T12:00:00.000Z" },
  ])("round-trips %j", (wire) => {
    const accountMode = decodeMode(wire);
    expect(encodeMode(accountMode)).toStrictEqual(wire);
    expect(threadAccountChoice({ accountMode })).toStrictEqual(accountMode);
  });

  it.each([
    { _tag: "picked", accountKey: "a" },
    { _tag: "manual" },
    { _tag: "pinned" },
    { _tag: "returnAtReset", accountKey: "a" },
  ])("rejects %j", (wire) => {
    expect(() => decodeMode(wire)).toThrow();
  });
});

describe("thread account choices", () => {
  const codec = Schema.toCodecJson(ThreadAccountChoice);
  it.each([
    { _tag: "automatic" },
    { _tag: "picked", accountKey: "other" },
    { _tag: "picked", accountKey: "other", spendKept: true },
    { _tag: "pinned", accountKey: "other", inheritedFrom: "parent" },
    { _tag: "returnAtReset", accountKey: "other", at: wireRecord.at },
  ])("prefers %j to a legacy pin", (wire) => {
    const accountChoice = Schema.decodeSync(codec)(wire);
    const accountMode = decodeMode({ _tag: "pinned", accountKey: "old" });
    expect(
      Schema.encodeSync(codec)(threadAccountChoice({ accountChoice, accountMode })),
    ).toStrictEqual(wire);
  });

  it("defaults missing modes to automatic and only accepts explicit spendKept consent", () => {
    expect(threadAccountChoice({})).toStrictEqual({ _tag: "automatic" });
    expect(() =>
      Schema.decodeSync(codec)({ _tag: "picked", accountKey: "a", spendKept: false }),
    ).toThrow();
  });

  it("keeps new causes and wait reasons separate from the old switch reasons", () => {
    expect(AccountSwitchCause.literals).toStrictEqual([
      "keepReached",
      "limited",
      "limitedMidTurn",
      "signInLost",
      "removedFromPool",
      "modelMissing",
      "leftBackup",
      "cacheExpired",
      "picked",
      "pinned",
      "poolChanged",
      "returnedAfterReset",
      "notAllowedHere",
      "memoryUnavailable",
    ]);
    expect(AccountRunWait.fields.reason.literals).toStrictEqual([
      "limit",
      "pinnedLimit",
      "pinnedSignedOut",
      "signedOut",
      "emptyPool",
      "removedFromPool",
      "otherLogin",
      "checking",
      "notAllowedHere",
      "kindUnsupported",
      "modelMissing",
      "backgroundWork",
      "memoryUnavailable",
      "crossingNeedsYes",
      "spending",
    ]);
  });
});

describe("AccountSwitchRecord", () => {
  it("round-trips with every nullable field null", () => {
    expect(encodeRecord(decodeRecord(wireRecord))).toStrictEqual(wireRecord);
  });

  it("round-trips with a trigger and every nullable field set", () => {
    const wire = {
      ...wireRecord,
      runId: "run-1",
      threadTitle: "Fix the build",
      reason: "fiveHourLow",
      cause: "keepReached",
      crossedOwner: true,
      trigger: { windowKind: "session", leftPercent: 4.5, resetsAt: "2026-10-01T14:00:00.000Z" },
      method: "summaryHandoff",
      contextTokens: 80_000,
      compactedFromTokens: 260_000,
      savedMinutes: 120,
      firstTurnCacheWriteTokens: 0,
      settledAt: "2026-10-01T12:05:00.000Z",
    };
    const record = decodeRecord(wire);
    expect(DateTime.formatIso(record.at)).toBe("2026-10-01T12:00:00.000Z");
    expect(encodeRecord(record)).toStrictEqual(wire);
  });

  it.each([
    { reason: "manual" },
    { method: "copy" },
    { contextTokens: -1 },
    { savedMinutes: 1.5 },
    { provider: "cursor" },
  ])("rejects a record with %j", (change) => {
    expect(() => decodeRecord({ ...wireRecord, ...change })).toThrow();
  });

  it("names every switch reason and method", () => {
    expect(AccountSwitchReason.literals).toStrictEqual([
      "fiveHourLow",
      "weeklyLow",
      "idleLow",
      "limited",
      "signInLost",
      "pinned",
      "returnAtReset",
      "forecastLow",
    ]);
    expect(AccountSwitchMethod.literals).toStrictEqual(["nativeResume", "summaryHandoff"]);
  });
});

describe("switch list", () => {
  it("decodes a list of records and a bare since", () => {
    expect(decodeList({ switches: [wireRecord] }).switches).toStrictEqual([
      decodeRecord(wireRecord),
    ]);
    expect(Object.keys(decodeListInput({ since: "2026-10-01T00:00:00.000Z" }))).toStrictEqual([
      "since",
    ]);
  });

  it.each([1, 200])("accepts a limit of %i", (limit) => {
    expect(decodeListInput({ since: "2026-10-01T00:00:00.000Z", limit }).limit).toBe(limit);
  });

  it.each([0, 201])("rejects a limit of %i", (limit) => {
    expect(() => decodeListInput({ since: "2026-10-01T00:00:00.000Z", limit })).toThrow();
  });
});

describe("AccountSwitchingError", () => {
  it.each(["logUnavailable", "invalidRange"])("round-trips the %s reason", (reason) => {
    const wire = { _tag: "AccountSwitchingError", reason, message: "no switches" };
    expect(Schema.encodeSync(errorCodec)(Schema.decodeSync(errorCodec)(wire))).toStrictEqual(wire);
  });

  it("rejects an unknown reason", () => {
    expect(() =>
      Schema.decodeSync(errorCodec)({
        _tag: "AccountSwitchingError",
        reason: "other",
        message: "no switches",
      }),
    ).toThrow();
  });
});
