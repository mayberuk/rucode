import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  UsageFleetRead,
  UsageReadRequest,
  UsageRecord,
  UsageToolAnswer,
  UsageTotals,
} from "./usageLedger.ts";

const fleetReadJson = Schema.toCodecJson(UsageFleetRead);
const totalsJson = Schema.toCodecJson(UsageTotals);
const requestJson = Schema.toCodecJson(UsageReadRequest);
const recordJson = Schema.toCodecJson(UsageRecord);
const toolAnswerJson = Schema.toCodecJson(UsageToolAnswer);

const at = "2026-12-21T10:00:00.000Z";
const later = "2026-12-21T15:00:00.000Z";
const accountKey = "claudeAgent:0123456789abcdef:none";
const expiredAllowance = [{ accountKey, resetsAt: at, leftPercent: 12.5, sampleAgeMs: 90_000 }];
const confirmedLimits = [
  { accountKey, windowId: null, modelIds: null, until: later, confirmedAt: at },
  { accountKey, windowId: "seven_day_fable", modelIds: ["fable"], until: later, confirmedAt: at },
];
const tokens = {
  input: 10,
  cacheWrite5m: 20,
  cacheWrite1h: 0,
  cacheRead: 30,
  output: 40,
  reasoning: 5,
};
const totals = {
  tokens,
  costUsd: 1.25,
  requests: 3,
  unpricedRequests: 1,
  sessions: 2,
  activeHours: 0.5,
};
const consumer = {
  kind: "initiative",
  key: "insights",
  label: "Insights",
  threadId: "thread-1",
  initiative: "insights",
};
const ledgerQuery = {
  start: at,
  end: later,
  bucket: "hour",
  groupBy: "session",
  filter: {
    accountKeys: [accountKey, "none"],
    models: ["claude-opus"],
    environmentIds: ["devbox-biruk"],
    projectIds: ["rucode"],
    threadIds: ["thread-1"],
    initiatives: ["insights"],
    sources: ["subagent"],
    sessionIds: ["session-1"],
  },
  compareWithPrevious: true,
};
const status = {
  state: "ready",
  reason: null,
  lastIngestAt: at,
  otelReceiver: "listening",
};
const machineAnswer = (body: object, extra = {}) => ({
  ...extra,
  environmentId: "devbox-biruk",
  asOf: at,
  status,
  body,
});

const fleetRead = {
  asOf: at,
  partial: true,
  machines: [
    { environmentId: "devbox-biruk", label: "devbox · biruk", state: "answered", lastSeenAt: at },
    { environmentId: "macbook", label: "MacBook", state: "offline", lastSeenAt: null },
  ],
  answers: [
    machineAnswer({
      _tag: "ledger",
      result: {
        totals,
        previousTotals: totals,
        groups: [
          {
            key: "session-1",
            label: null,
            totals,
            latestContextTokens: 1000,
            compactions: 0,
          },
        ],
        series: [{ bucketStart: at, values: [{ key: "session-1", costUsd: 1.25, tokens: 100 }] }],
        oldestRecordAt: at,
      },
    }),
    machineAnswer(
      {
        _tag: "accounts",
        result: [
          {
            accountKey,
            providerInstanceIds: ["claudeAgent"],
            windows: [
              {
                windowId: "five_hour",
                kind: "session",
                label: "5-hour",
                usedPercent: 40,
                resetsAt: later,
                windowDurationMins: 300,
                observedAt: at,
                stale: false,
                pointsPerHour: 12,
                pace: "ahead",
                runsOutAt: null,
                unusedAtResetPercent: 0.5,
              },
            ],
            confirmedLimits,
            limitedUntil: null,
            activeSessions: 1,
            lastReadingAt: at,
          },
        ],
      },
      { expiredAllowance },
    ),
    machineAnswer({
      _tag: "activity",
      result: {
        windows: [{ accountKey, windowStart: at, windowEnd: later }],
        rows: [
          {
            consumer,
            accounts: [{ accountKey, windowCostUsd: 2, costPerHourUsd: 0.75 }],
            activeSessions: 1,
          },
        ],
      },
    }),
    machineAnswer({
      _tag: "window",
      result: {
        accountKey,
        windowId: "five_hour",
        since: at,
        until: later,
        startUsedPercent: 10,
        currentUsedPercent: 40,
        observedAt: at,
        contributors: [{ consumer, costUsd: 2, tokens: 100 }],
      },
    }),
  ],
};

const record = {
  provider: "claude",
  requestId: "req_1",
  at,
  model: "claude-opus",
  sessionId: "session-1",
  accountKey,
  providerAccountHash: "0123456789abcdef",
  providerInstanceId: "claudeAgent",
  environmentId: "devbox-biruk",
  origin: "transcript",
  source: "thread",
  projectId: "rucode",
  threadId: "thread-1",
  initiative: "insights",
  folder: null,
  tokens,
  costUsd: 0.25,
  costSource: "modelPriced",
};

const toolAnswer = {
  asOf: at,
  partial: true,
  expiredAllowance,
  missingMachines: [{ label: "MacBook", lastSeenAt: null }],
  pools: [
    {
      poolKey: "claudeAgent:personal",
      name: "Pro",
      provider: "claudeAgent",
      scope: "personal",
      coveredUntil: null,
      gap: { start: at, end: later },
      headroomAt: later,
      accounts: [
        {
          accountKey,
          label: "Main",
          state: "limited",
          limitedUntil: later,
          windows: [
            {
              kind: "weekly",
              label: "Weekly",
              usedPercent: 100,
              resetsAt: later,
              observedAt: at,
              stale: false,
              pace: null,
              pointsPerHour: null,
              runsOutAt: null,
            },
          ],
          activeSessions: 0,
        },
      ],
    },
  ],
  burning: [
    {
      consumer,
      poolKey: "claudeAgent:personal",
      windowSharePercent: 62.5,
      estimated: true,
      costPerHourUsd: 0.75,
      activeSessions: 1,
      pauseCandidate: true,
      pauseCommand: null,
    },
  ],
  thread: {
    threadId: "thread-1",
    accountKey,
    limitedUntil: null,
    canSwitch: false,
    recoveryState: "waitingForReset",
  },
  spend: {
    range: "7d",
    groupBy: "thread",
    totals,
    groups: [
      {
        key: "thread-1",
        label: "Usage page",
        totals,
        costSource: "mixed",
        children: totals,
      },
    ],
  },
};

describe("UsageFleetRead", () => {
  it("still reads accounts and tool answers from peers without limit history", () => {
    const { expiredAllowance: _history, ...oldTool } = toolAnswer;
    expect(
      Schema.encodeSync(toolAnswerJson)(Schema.decodeSync(toolAnswerJson)(oldTool)),
    ).toStrictEqual(oldTool);
    const oldFleet = {
      ...fleetRead,
      answers: [
        machineAnswer({
          _tag: "accounts",
          result: [
            {
              accountKey,
              providerInstanceIds: [],
              windows: [],
              limitedUntil: null,
              activeSessions: 0,
              lastReadingAt: null,
            },
          ],
        }),
      ],
    };
    expect(
      Schema.encodeSync(fleetReadJson)(Schema.decodeUnknownSync(fleetReadJson)(oldFleet)),
    ).toStrictEqual(oldFleet);
  });

  it("keeps every answer and its tag", () => {
    const decoded = Schema.decodeUnknownSync(fleetReadJson)(fleetRead);

    expect(decoded.answers.map((answer) => answer.body._tag)).toEqual([
      "ledger",
      "accounts",
      "activity",
      "window",
    ]);
    expect(Schema.encodeSync(fleetReadJson)(decoded)).toStrictEqual(fleetRead);
  });
});

describe("UsageRecord", () => {
  const decode = Schema.decodeUnknownSync(recordJson);

  it("accepts every source", () => {
    for (const source of [
      "thread",
      "coordinator",
      "subagent",
      "dispatch",
      "terminal",
      "textGeneration",
      "unknown",
    ]) {
      expect(decode({ ...record, source }).source).toBe(source);
    }
  });

  it.each([
    ["negative input", { tokens: { ...tokens, input: -1 } }],
    ["negative cacheWrite5m", { tokens: { ...tokens, cacheWrite5m: -1 } }],
    ["negative cacheWrite1h", { tokens: { ...tokens, cacheWrite1h: -1 } }],
    ["negative cacheRead", { tokens: { ...tokens, cacheRead: -1 } }],
    ["negative output", { tokens: { ...tokens, output: -1 } }],
    ["negative reasoning", { tokens: { ...tokens, reasoning: -1 } }],
    ["unknown source", { source: "cron" }],
    ["numeric requestId", { requestId: 7 }],
  ])("rejects %s", (_name, override) => {
    expect(() => decode({ ...record, ...override })).toThrow(Object.keys(override)[0]);
  });
});

describe("UsageTotals costByType", () => {
  const decode = Schema.decodeUnknownSync(totalsJson);
  const costByType = { input: 0.25, cacheRead: 0, cacheWrite: 0.5, output: 0.5, other: 0 };

  it("round-trips a split", () => {
    const withSplit = { ...totals, costByType };
    expect(Schema.encodeSync(totalsJson)(decode(withSplit))).toStrictEqual(withSplit);
  });

  it("still decodes totals from a peer that omits it", () => {
    expect(decode(totals).costByType).toBeUndefined();
  });

  it.each(["input", "cacheRead", "cacheWrite", "output", "other"])(
    "rejects a negative %s",
    (key) => {
      expect(() => decode({ ...totals, costByType: { ...costByType, [key]: -0.01 } })).toThrow(key);
    },
  );
});

describe("UsageReadRequest", () => {
  const decode = Schema.decodeUnknownSync(requestJson);

  it.each([
    { _tag: "ledger", query: ledgerQuery },
    { _tag: "accounts" },
    { _tag: "accounts", refreshStale: true },
    { _tag: "activity" },
    { _tag: "window", query: { accountKey, windowId: "five_hour" } },
  ])("decodes a $_tag request", (request) => {
    expect(Schema.encodeSync(requestJson)(decode(request))).toStrictEqual(request);
  });

  it("rejects an unknown tag", () => {
    expect(() => decode({ _tag: "spend" })).toThrow("_tag");
  });
});

describe("UsageToolAnswer", () => {
  it("survives a JSON round trip", () => {
    const decode = Schema.decodeUnknownSync(toolAnswerJson);
    const value = decode(toolAnswer);
    const json = JSON.stringify(Schema.encodeSync(toolAnswerJson)(value));

    expect(JSON.parse(json)).toStrictEqual(toolAnswer);
    expect(decode(JSON.parse(json))).toStrictEqual(value);
  });
});
