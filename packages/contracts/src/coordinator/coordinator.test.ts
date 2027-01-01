import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as RpcSchema from "effect/rpc/RpcSchema";

import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "../auth.ts";
import {
  BoardRow,
  CallDraft,
  COORDINATOR_RPC_SCOPES,
  COORDINATOR_WS_METHODS,
  CoordinatorCall,
  CoordinatorError,
  CoordinatorPeer,
  CoordinatorProfile,
  CoordinatorRpcs,
  CoordinatorScope,
  CoordinatorSession,
  CoordinatorSetSettingsInput,
  CoordinatorSnapshot,
  CoordinatorStage,
  CompleteCallParameters,
  CompleteDeletionParameters,
  CompleteDeletionResult,
  MarkDeadLetterReadParameters,
  MarkDeadLetterReadResult,
  CoordinatorThreadRecord,
  Creation,
  Fact,
  GrantRequest,
  OverviewParameters,
  OverviewResult,
  RaiseCallParameters,
  RemoteOversight,
  RemoteThread,
  RuleId,
  StageValue,
  TurnContext,
} from "./index.ts";
import { WS_METHODS, WsRpcGroup } from "../rpc.ts";

const T0 = "2026-12-13T09:00:00.000Z";
const T1 = "2026-12-13T09:05:00.000Z";

const decodeOverview = Schema.decodeSync(OverviewResult);
const encodeOverview = Schema.encodeSync(OverviewResult);
const decodeOverviewParameters = Schema.decodeSync(OverviewParameters);

it("decodes a short overview and uncut detail, with one-based page numbers", () => {
  const summary = {
    asOf: T0,
    problems: { lines: ["Failed chat build"], leftOut: 2 },
    calls: {
      lines: [
        {
          id: "call_ship",
          question: "Ship?",
          threadId: "build",
          since: T1,
          status: "waits-for-you",
        },
      ],
      leftOut: 1,
    },
    pieces: { lines: [], leftOut: 0 },
    chats: {
      lines: ["changed build Build | failed"],
      leftOut: 3,
      comparison: "Changes since the last overview.",
    },
    more: ["whole", "chats"],
  } as const;
  const detail = { asOf: T0, page: 2, hasMore: false, text: '{ "title": "Build" }' };
  assert.deepEqual(encodeOverview(decodeOverview(summary)), summary);
  assert.deepEqual(encodeOverview(decodeOverview(detail)), detail);
  assert.isTrue(
    refuses(OverviewResult, { ...summary, problems: { lines: ["x".repeat(201)], leftOut: 0 } }),
  );
  assert.isTrue(
    refuses(OverviewResult, {
      ...summary,
      calls: { lines: [{ ...summary.calls.lines[0], question: "x".repeat(121) }], leftOut: 0 },
    }),
  );
  assert.isTrue(refuses(OverviewParameters, { part: "whole", page: 0 }));
  assert.deepEqual(decodeOverviewParameters({ part: "whole", page: 1 }), {
    part: "whole",
    page: 1,
  });
});

const decodeSnapshot = Schema.decodeSync(CoordinatorSnapshot);
const encodeSnapshot = Schema.encodeSync(CoordinatorSnapshot);
const decodeProfile = Schema.decodeSync(CoordinatorProfile);
const decodeUnknownProfile = Schema.decodeUnknownEffect(CoordinatorProfile);
const decodeRemoteOversight = Schema.decodeSync(RemoteOversight);
const decodeRemoteThread = Schema.decodeSync(RemoteThread);
const decodeSession = Schema.decodeSync(CoordinatorSession);
const decodeCall = Schema.decodeSync(CoordinatorCall);
const decodeRaiseCallParameters = Schema.decodeSync(RaiseCallParameters);
const decodeRuleId = Schema.decodeSync(RuleId);

const roundTrip = <S extends Schema.Top>(schema: S, value: S["Type"]) => {
  const encoded = Schema.encodeUnknownSync(schema as never)(value);
  return Schema.decodeUnknownSync(schema as never)(encoded);
};
const entriesOf = (record: Record<string, string>): Array<[string, string]> =>
  Object.entries(record);
const refuses = (schema: Schema.Top, input: unknown) =>
  Exit.isFailure(Schema.decodeUnknownExit(schema as never)(input));

const fact = <V>(
  value: V,
  source: Fact<V>["source"] = "rucode-events",
  budgetSeconds: number | null = null,
) => ({ value, source, observedAt: T0, budgetSeconds }) as const;

const evidence = {
  kind: "repo",
  ref: "docs/internals/01_architecture.md",
  label: "Architecture doc",
} as const;

const callFixture = {
  id: "call_1",
  createdAt: T0,
  threadId: "thread-1",
  class: "direction",
  status: "to-review",
  question: "Which migration number should the coordinator tables take?",
  options: [
    { key: "next", label: "Next free number" },
    { key: "gap", label: "Leave a gap" },
  ],
  recommended: "next",
  chosen: "next",
  why: [
    { text: "Numbers are contiguous today.", source: evidence },
    { text: "A gap needs a rename later.", source: evidence },
  ],
  rejected: [{ option: "gap", text: "Gaps make replay order unclear." }],
  reverse: {
    reversible: true,
    how: "Rename the migration file.",
    cost: "One commit",
    undoEstimate: "5 min",
  },
  evidence: [{ label: "Migration list", tone: "info", source: evidence }],
  evidenceNote: "none",
  grantEntryId: "grant_1",
  outsideGrant: false,
  comparison: [{ label: "Codex share", value: 0.5, unit: "fraction" }],
  actedAt: T0,
  reviewedAt: null,
  previousStatus: null,
  askWhy: [{ at: T1, question: "Why not a gap?", answer: "See the replay note.", answeredAt: T1 }],
  dispatchDecision: { dir: "/tmp/run", id: "d-1" },
  helperThreadId: "thread-helper",
} satisfies typeof CoordinatorCall.Encoded;

const runFixture = {
  run: "r-7",
  part: "coord-core",
  initiative: "coord",
  wave: 1,
  dir: "/tmp/run",
  role: "wave-run",
  state: "open",
  phases: { total: 3, passed: 1, failed: 0 },
  lastRowAt: T0,
  everySeconds: 60,
  outcome: null,
  gate: { outcome: "passed", revision: "abc1234", failed: [], reused: false },
  openDecisions: [{ id: "d-1", kind: "scope", personOnly: "secret", needsPerson: true }],
  resolvedDecisions: [
    {
      id: "d-0",
      kind: "naming",
      state: "answered",
      chosenBy: "coordinator",
      chosenVia: null,
      at: T0,
    },
  ],
  silenceConfirmed: "alive",
} satisfies typeof CoordinatorThreadRecord.Encoded.run.value;

const threadFixture = {
  threadId: "thread-1",
  projectId: "project-1",
  title: "Coordinator core",
  link: {
    threadId: "thread-1",
    overseerThreadId: "thread-0",
    reason: "dispatch-driver",
    createdAt: T0,
    createdBy: "auto",
    releasedAt: null,
  },
  provider: fact({ providerKind: "claudeAgent", model: "claude-sonnet-5-5" }),
  helpers: fact({ claude: 1, codex: 2 }),
  status: fact(
    { threadStatus: "running", update: "Writing contracts", needs: "nothing" },
    "status-tool",
    2700,
  ),
  stage: fact(
    { stage: "building", step: "wave 1 · 1 of 3 phases", stageSource: "dispatch" },
    "dispatch-feed",
    180,
  ),
  health: "ok",
  group: "on-track",
  waitingOn: fact(
    {
      kind: "dispatch-gate",
      label: "Gate on wave 1",
      since: T0,
      threadId: "thread-2",
      resetAt: T1,
    },
    "dispatch-feed",
    180,
  ),
  nextExpected: fact(
    { label: "Phase settles", dueAt: T1, basis: "measured", samples: 12 },
    "dispatch-feed",
    180,
  ),
  spend: fact(
    {
      usd: 1.5,
      ceilingUsd: 5,
      ceilingSource: "status-tool",
      driverUsd: 1,
      helpersUsd: 0.5,
      unpricedTurns: 2,
    },
    "usage-pricing",
    600,
  ),
  run: fact(runFixture, "dispatch-feed", 180),
  progress: fact([{ kind: "phases", done: 1, total: 3 }], "dispatch-feed", 180),
  pullRequests: fact([
    {
      number: 12,
      title: "Contracts",
      repository: "github.com/mayberuk/rucode",
      state: "open",
      checks: "pending",
      url: "https://github.com/mayberuk/rucode/pull/12",
    },
  ]),
  stageClaim: { stage: "done", by: "status-tool", at: T0, missing: "done-needs-evidence" },
  hold: { until: T1, reason: "Waiting for the usage limit to reset", setBy: "person" },
  lastHeardAt: T0,
} satisfies typeof CoordinatorThreadRecord.Encoded;

const grantEntry = {
  id: "grant_1",
  section: "without-asking",
  action: "merge",
  label: "Merge dispatch and RuCode work",
  words: "make it such that they are merged in without me",
  saidOn: "2026-12-11",
  limits: {
    repositories: ["github.com/mayberuk/*"],
    maxRaiseFraction: 0.25,
    requireIdle: "no-run-mid-step",
  },
  enabled: true,
  updatedAt: T0,
  retiredAt: null,
  usedToday: 2,
} satisfies (typeof CoordinatorSnapshot.Encoded.grant)[number];

const standingOrder = {
  id: "order_1",
  text: "Measure before scaling.",
  scope: { kind: "threads", threadIds: ["thread-1"] },
  createdAt: T0,
  createdBy: "person",
  retiredAt: null,
} satisfies (typeof CoordinatorSnapshot.Encoded.standingOrders)[number];

const wake = {
  id: "wake_1",
  createdAt: T1,
  since: T0,
  reason: "cache-window",
  items: [
    {
      ruleId: "deadline-passed",
      threadId: "thread-1",
      threadTitle: "Coordinator core",
      fact: { kind: "deadline", text: "Phase is overdue" },
      source: "dispatch-feed",
      observedAt: T0,
      count: 2,
    },
  ],
  text: "RuCode coordinator wake: 1 items since 09:00Z (cache-window)",
  messageId: "message-1",
} satisfies NonNullable<typeof CoordinatorSnapshot.Encoded.lastWake>;

const snapshotFixture = {
  generatedAt: T1,
  coordinatorThreadId: "thread-0",
  sources: [
    {
      source: "dispatch-feed",
      state: "silent",
      lastHeardAt: T0,
      budgetSeconds: 60,
      detail: "no rows for 5 min",
    },
  ],
  threads: [threadFixture],
  calls: {
    open: [callFixture],
    reviewedToday: [
      { id: "call_1", question: "Which number?", status: "kept", at: T1, threadId: null },
    ],
    implementationToday: [
      { id: "call_2", question: "Name the table", status: "logged", at: T1, threadId: "thread-1" },
    ],
    counts: { waitsForYou: 0, toReview: 1 },
  },
  rules: [
    {
      id: "watch-due",
      effect: "batch",
      defaultEffect: "batch",
      snoozedUntil: T1,
      firesToday: [{ at: T0, threadId: null, summary: "Watch fired" }],
      lastFiredAt: T0,
    },
  ],
  cacheWindow: fact(
    { windowSeconds: 3600, lastModelCallAt: T0, lapsesAt: T1 },
    "session-file",
    21600,
  ),
  nextBatchAt: T1,
  pendingBatch: 3,
  watches: [
    {
      id: "watch_1",
      label: "CI",
      condition: "pull request 12 is green",
      dueAt: T1,
      threadId: "thread-1",
      createdAt: T0,
      removedAt: null,
      firedAt: null,
    },
  ],
  grant: [grantEntry],
  standingOrders: [standingOrder],
  host: fact(
    {
      host: "devbox",
      platform: "linux",
      cores: { total: 4, busy: 1.5, perCore: [0, 0.5, 1, 0] },
      memory: { totalBytes: 1000, usedBytes: 400, agentsBytes: null },
      disk: { usedFraction: 0.4 },
      load1: 0.8,
      jobs: [
        {
          id: "job-1",
          label: "gate",
          kind: "test",
          threadId: "thread-1",
          requestedByCoordinator: true,
          startedAt: T0,
          share: { cpus: 2, memoryBytes: 500, workers: 4 },
          use: { cpus: 1, memoryBytes: 250 },
          shareUsed: 0.5,
        },
      ],
      groups: { kind: "account", rows: [{ label: "Sezzle", threads: 3, memoryBytes: null }] },
    },
    "host",
    30,
  ),
  spend: fact(
    { day: "2026-12-13", usd: 3.2, dailyBudgetUsd: 50, calls: 7, unpricedTurns: 0 },
    "usage-pricing",
    600,
  ),
  modelMix: fact(
    {
      window: "24h",
      claude: 10,
      codex: 8,
      other: 0,
      codexShare: 0.44,
      target: { codexShare: 0.5, tolerance: 0.15 },
    },
    "rucode-events",
  ),
  flags: {
    open: 1,
    latest: [
      {
        at: T0,
        by: "smith",
        area: "web",
        summary: "Slow list",
        detail: "Scrolling lags",
        status: "open",
        statusSource: "overlay",
      },
    ],
  },
  lastWake: wake,
  delegate: fact(
    { state: "registered", threadId: "thread-0", reason: "Coordinator answers decisions" },
    "dispatch-cli",
    600,
  ),
} satisfies typeof CoordinatorSnapshot.Encoded;

const profile = {
  name: "Work",
  scope: { patterns: ["gitlab.sezzle.com/*", "MOBILE-*"], unmatched: false },
  providerInstanceId: "work-claude",
  model: "opus",
  dailyBudgetUsd: 10.25,
  createdAt: T0,
} satisfies typeof CoordinatorProfile.Encoded;

const remoteThread = {
  environmentId: "remote-env",
  environmentLabel: "Devbox Work",
  threadId: "remote-thread",
  title: "Checkout fix",
  stage: "testing",
  waitingOn: "Tests",
  question: "Retry?",
  pullRequests: [
    {
      number: 12,
      title: "Checkout fix",
      repository: "gitlab.sezzle.com/team/checkout",
      state: "open",
      checks: "pending",
      url: "https://gitlab.sezzle.com/team/checkout/-/merge_requests/12",
    },
  ],
  spendUsd: 1.25,
  reportedAt: T1,
} satisfies typeof RemoteThread.Encoded;

const peer = {
  environmentId: "remote-env",
  environmentLabel: "Devbox Work",
  name: "Work",
  scope: profile.scope,
  reachable: false,
  observedAt: T1,
} satisfies typeof CoordinatorPeer.Encoded;

const session = {
  threadId: "thread-0",
  sessionStartedAt: T0,
  usedTokens: 150_000,
  rotation: "armed",
  carriedOverItems: 0,
} satisfies typeof CoordinatorSession.Encoded;

describe("coordinator contracts", () => {
  it("round-trips all four optional snapshot fields and both remote threads in order", () => {
    const input = {
      ...snapshotFixture,
      profile,
      session,
      remoteThreads: [
        remoteThread,
        {
          ...remoteThread,
          threadId: "remote-unreported",
          stage: null,
          waitingOn: null,
          question: null,
          pullRequests: [],
          spendUsd: null,
        },
      ],
      peers: [peer],
    };
    const decoded = decodeSnapshot(input);
    assert.deepStrictEqual(encodeSnapshot(decoded), input);
    assert.deepStrictEqual(roundTrip(CoordinatorSnapshot, decoded), input);
  });

  it("rejects a linked report with a 65-character pull request commit and accepts an omitted commit", () => {
    assert.isTrue(
      refuses(RemoteThread, {
        ...remoteThread,
        pullRequests: remoteThread.pullRequests.map((pullRequest) => ({
          ...pullRequest,
          headSha: "a".repeat(65),
        })),
      }),
    );
    assert.deepStrictEqual<unknown>(decodeRemoteThread(remoteThread), remoteThread);
  });

  it("round-trips an explicitly empty coordinator snapshot extension", () => {
    const input = {
      ...snapshotFixture,
      profile: null,
      session: null,
      remoteThreads: [],
      peers: [],
    };
    assert.deepStrictEqual(roundTrip(CoordinatorSnapshot, decodeSnapshot(input)), input);
  });

  it("decodes a legacy snapshot without adding the optional keys", () => {
    assert.deepStrictEqual<unknown>(decodeSnapshot(snapshotFixture), snapshotFixture);
    assert.deepStrictEqual<unknown>(decodeSnapshot({ ...snapshotFixture, profile }), {
      ...snapshotFixture,
      profile,
    });
  });

  it.each(["on", "limit", "stopping", "off"] as const)(
    "round-trips coordinator run state %s and the driver and call extensions",
    (runState) => {
      const input = {
        ...snapshotFixture,
        profile: { ...profile, switchedOffAt: runState === "off" ? T1 : null, limitStops: true },
        runState,
        spentTodayUsd: 10.25,
        threads: snapshotFixture.threads.map((thread) => ({
          ...thread,
          budget: {
            highMinutes: 520,
            highUsd: 118,
            activeMinutes: 290,
            spentUsd: 46,
            finishedShare: 0.5,
          },
        })),
        calls: {
          ...snapshotFixture.calls,
          open: [{ ...callFixture, waitsForChief: true }],
        },
      };
      const decoded = decodeSnapshot(input);
      assert.deepStrictEqual<unknown>(decoded, input);
      assert.deepStrictEqual(roundTrip(CoordinatorSnapshot, decoded), input);
    },
  );

  it.each(["profile", "session", "remoteThreads", "peers"] as const)(
    "refuses a malformed %s even when the other new keys are omitted",
    (key) => assert.isTrue(refuses(CoordinatorSnapshot, { ...snapshotFixture, [key]: {} })),
  );

  it.each([
    { name: "P", dailyBudgetUsd: 0.01 },
    { name: "P".repeat(40), dailyBudgetUsd: 93.5 },
  ])("keeps the accepted profile name and budget unchanged: %j", (fields) => {
    const input = { ...profile, ...fields };
    assert.deepStrictEqual(decodeProfile(input), input);
  });

  it.effect.each([
    ["empty name", { name: "" }],
    ["overlong name", { name: "P".repeat(41) }],
    ["missing name", { name: undefined }],
    ["non-string name", { name: 12 }],
    ["zero budget", { dailyBudgetUsd: 0 }],
    ["negative budget", { dailyBudgetUsd: -0.01 }],
    ["missing budget", { dailyBudgetUsd: undefined }],
    ["string budget", { dailyBudgetUsd: "12" }],
    ["infinite budget", { dailyBudgetUsd: Infinity }],
  ] as const)("refuses a profile with %s with a schema error", ([, fields]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(decodeUnknownProfile({ ...profile, ...fields }));
      assert.strictEqual(error._tag, "SchemaError");
    }),
  );

  it("accepts an empty scope and preserves its unmatched flag", () => {
    const input = { patterns: [], unmatched: true };
    assert.deepStrictEqual(roundTrip(CoordinatorScope, input), input);
  });

  it.each([
    { unmatched: false },
    { patterns: ["MOBILE-*"] },
    { patterns: "MOBILE-*", unmatched: false },
    { patterns: [1], unmatched: false },
    { patterns: [""], unmatched: false },
    { patterns: ["not a glob"], unmatched: false },
    { patterns: ["MOBILE-?"], unmatched: false },
    { patterns: ["MOBILE-*"], unmatched: "false" },
  ])("refuses an invalid scope: %j", (input) => assert.isTrue(refuses(CoordinatorScope, input)));

  it.each([
    ["scope", null],
    ["dispatch", null],
    ["person", T1],
  ] as const)("round-trips remote oversight matched by %s", (matchedBy, releasedAt) => {
    const input = {
      environmentId: "desk-env",
      coordinatorName: "Work",
      matchedBy,
      createdAt: T0,
      releasedAt,
    };
    const decoded = decodeRemoteOversight(input);
    assert.deepStrictEqual(roundTrip(RemoteOversight, decoded), input);
  });

  it("refuses an unknown remote oversight source", () => {
    assert.isTrue(
      refuses(RemoteOversight, {
        environmentId: "desk-env",
        coordinatorName: "Work",
        matchedBy: "provider",
        createdAt: T0,
        releasedAt: null,
      }),
    );
  });

  it.each(["idle", "sent"] as const)(
    "preserves a %s session with no recorded usage",
    (rotation) => {
      const input = {
        ...session,
        rotation,
        sessionStartedAt: null,
        usedTokens: null,
        carriedOverItems: null,
      };
      assert.deepStrictEqual<unknown>(decodeSession(input), input);
    },
  );

  it("refuses an unknown rotation state", () => {
    assert.isTrue(refuses(CoordinatorSession, { ...session, rotation: "rotating" }));
  });

  it.each([
    [1, "desk"],
    [2, "chat"],
  ] as const)("round-trips %i call repeats answered in %s", (repeats, answeredIn) => {
    const input = { ...callFixture, repeats, answeredIn };
    const decoded = decodeCall(input);
    assert.deepStrictEqual(roundTrip(CoordinatorCall, decoded), input);
  });

  it.each([
    { repeats: 0 },
    { repeats: -1 },
    { repeats: 1.5 },
    { repeats: "1" },
    { repeats: null },
    { answeredIn: "thread" },
    { answeredIn: null },
  ])("refuses invalid optional call fields: %j", (fields) => {
    assert.isTrue(refuses(CoordinatorCall, { ...callFixture, ...fields }));
  });

  describe("raise-call outside grant reason", () => {
    const draft = {
      threadId: callFixture.threadId,
      class: callFixture.class,
      question: callFixture.question,
      options: callFixture.options,
      recommended: callFixture.recommended,
      why: callFixture.why,
      rejected: callFixture.rejected,
      reverse: callFixture.reverse,
      evidence: callFixture.evidence,
      evidenceNote: callFixture.evidenceNote,
      comparison: callFixture.comparison,
      dispatchDecision: callFixture.dispatchDecision,
      grantRequest: null,
    };

    it("accepts a legacy draft with the reason omitted", () => {
      assert.deepStrictEqual<unknown>(decodeRaiseCallParameters(draft), draft);
    });

    it.each(["x", "x".repeat(280)])("retains the reason %s", (outsideGrantReason) => {
      const input = { ...draft, outsideGrantReason };
      assert.deepStrictEqual<unknown>(decodeRaiseCallParameters(input), input);
    });

    it.each(["", "x".repeat(281), null, 2])(
      "refuses an invalid reason %j",
      (outsideGrantReason) => {
        assert.isTrue(refuses(RaiseCallParameters, { ...draft, outsideGrantReason }));
      },
    );
  });

  it("accepts agent-message as a rule id", () => {
    assert.strictEqual(decodeRuleId("agent-message"), "agent-message");
  });

  it("round-trips a snapshot holding one of every entity", () => {
    assert.deepStrictEqual(
      roundTrip(CoordinatorSnapshot, snapshotFixture as never),
      snapshotFixture,
    );
  });

  it("round-trips the entities a snapshot does not carry", () => {
    const creation = {
      id: "made_1",
      kind: "worktree",
      path: "/tmp/wt",
      threadId: null,
      createdAt: T0,
      deletedAt: null,
    };
    const turnContext = {
      key: "rucode_coordinator",
      text: "You are overseen by Coordinator.",
      overseer: { threadId: "thread-0", title: "Coordinator" },
      standingOrders: [standingOrder],
    };
    const row = {
      threadId: "thread-1",
      projectId: "project-1",
      title: "Coordinator core",
      group: "watching",
      segments: [{ kind: "stage", stage: "building", from: T0, to: null }],
      due: { at: T1, label: "Phase settles" },
      spend: threadFixture.spend,
    };
    assert.deepStrictEqual(roundTrip(Creation, creation as never), creation);
    assert.deepStrictEqual(roundTrip(TurnContext, turnContext as never), turnContext);
    assert.deepStrictEqual(roundTrip(BoardRow, row as never), row);
  });

  it("round-trips every grant request shape", () => {
    const requests = [
      { action: "merge", repository: "github.com/mayberuk/rucode", pullRequest: 4 },
      { action: "publish", target: "dispatch" },
      { action: "answer-dispatch-decision", dir: "/d", decisionId: "d-1", personOnly: null },
      { action: "restart-rucode" },
      { action: "start-driver", briefPath: "/b.md", briefApproved: true },
      { action: "stop-process", pid: 42, kind: "runaway" },
      { action: "raise-spend-ceiling", run: "thread-1", currentUsd: 4, newUsd: 5 },
      { action: "open-pull-request", repository: "github.com/mayberuk/x", draft: true },
      { action: "delete", target: { kind: "branch", path: "feature" } },
      { action: "make-public", target: "repo" },
      { action: "edit-files", path: "/wt/a.ts" },
    ];
    for (const request of requests) {
      assert.deepStrictEqual(roundTrip(GrantRequest, request as never), request);
    }
  });

  describe("refusals", () => {
    it("refuses a call question of 281 characters and keeps 280", () => {
      assert.isTrue(refuses(CoordinatorCall, { ...callFixture, question: "q".repeat(281) }));
      assert.isFalse(refuses(CoordinatorCall, { ...callFixture, question: "q".repeat(280) }));
    });

    it("refuses a stage outside the eleven-stage list and keeps all eleven", () => {
      assert.isTrue(refuses(CoordinatorStage, "launching"));
      assert.isTrue(
        refuses(StageValue, { stage: "launching", step: null, stageSource: "dispatch" }),
      );
      assert.deepStrictEqual(CoordinatorStage.literals.length, 11);
      assert.isTrue(
        refuses(CoordinatorThreadRecord, {
          ...threadFixture,
          stage: fact({ stage: "launching", step: null, stageSource: "dispatch" }),
        }),
      );
    });

    it("refuses a grant request with an unknown action", () => {
      assert.isTrue(refuses(GrantRequest, { action: "format-disk" }));
      assert.isTrue(refuses(GrantRequest, { action: "merge" }));
    });

    it("refuses a fact without observedAt and accepts a null value", () => {
      const noObservedAt = { value: null, source: "host", budgetSeconds: null };
      assert.isTrue(refuses(Fact(Schema.String), noObservedAt));
      assert.isTrue(
        refuses(CoordinatorThreadRecord, {
          ...threadFixture,
          helpers: { value: { claude: 0, codex: 0 }, source: "rucode-events", budgetSeconds: null },
        }),
      );
      const decoded = Schema.decodeUnknownSync(Fact(Schema.String))({
        ...noObservedAt,
        observedAt: T0,
      });
      assert.deepStrictEqual(decoded.value, null);
    });

    it("refuses a call card whose lists are outside their counts", () => {
      const [one, two] = callFixture.options;
      const [why] = callFixture.why;
      assert.isTrue(refuses(CoordinatorCall, { ...callFixture, options: [one] }));
      assert.isTrue(
        refuses(CoordinatorCall, { ...callFixture, options: [one, two, one, two, one] }),
      );
      assert.isFalse(refuses(CoordinatorCall, { ...callFixture, options: [one, two, one, two] }));
      assert.isTrue(refuses(CoordinatorCall, { ...callFixture, why: [why] }));
      assert.isTrue(refuses(CoordinatorCall, { ...callFixture, why: [why, why, why, why] }));
      assert.isTrue(refuses(CoordinatorCall, { ...callFixture, rejected: [] }));
    });

    it("refuses an option key that is not lowercase letters, digits and hyphens up to 32", () => {
      const keyed = (key: string) => ({
        ...callFixture,
        options: [{ key, label: "a" }, callFixture.options[1]],
      });
      assert.isTrue(refuses(CoordinatorCall, keyed("Next")));
      assert.isTrue(refuses(CoordinatorCall, keyed("a".repeat(33))));
      assert.isTrue(refuses(CoordinatorCall, keyed("")));
      assert.isFalse(refuses(CoordinatorCall, keyed("a".repeat(32))));
    });

    it("refuses an id without its prefix", () => {
      assert.isTrue(refuses(CoordinatorCall, { ...callFixture, id: "order_1" }));
      assert.isTrue(refuses(CoordinatorCall, { ...callFixture, id: "call_" }));
    });

    it("refuses an unknown call error reason", () => {
      assert.isTrue(
        refuses(CoordinatorError, { _tag: "CoordinatorError", reason: "nope", detail: "x" }),
      );
      assert.deepStrictEqual(
        new CoordinatorError({ reason: "not_found", detail: "no such call" })._tag,
        "CoordinatorError",
      );
    });

    it("refuses an unknown rule id and a draft with a bad grant request", () => {
      assert.isTrue(refuses(RuleId, "thread-exploded"));
      const {
        id: _id,
        createdAt: _c,
        status: _s,
        chosen: _ch,
        actedAt: _a,
        reviewedAt: _r,
        previousStatus: _p,
        askWhy: _w,
        helperThreadId: _h,
        outsideGrant: _o,
        grantEntryId: _g,
        ...draft
      } = callFixture;
      assert.isFalse(refuses(CallDraft, { ...draft, grantRequest: null }));
      assert.isTrue(
        refuses(RaiseCallParameters, { ...draft, grantRequest: { action: "format-disk" } }),
      );
    });

    it("takes the same kinds to complete a deletion as to record a creation", () => {
      assert.deepStrictEqual(
        roundTrip(CompleteDeletionParameters, { kind: "worktree", path: "/work/a" }),
        { kind: "worktree", path: "/work/a" },
      );
      assert.isTrue(refuses(CompleteDeletionParameters, { kind: "repository", path: "/work/a" }));
      assert.isTrue(refuses(CompleteDeletionParameters, { kind: "branch" }));
      assert.deepStrictEqual(roundTrip(CompleteDeletionResult, {}), {});
    });

    it("names the dead letter to mark read, and returns nothing", () => {
      assert.deepStrictEqual(roundTrip(MarkDeadLetterReadParameters, { id: "dead_41" }), {
        id: "dead_41",
      });
      assert.isTrue(refuses(MarkDeadLetterReadParameters, {}));
      assert.deepStrictEqual(roundTrip(MarkDeadLetterReadResult, {}), {});
    });

    it("refuses to withdraw a card without a reason", () => {
      const withdrawal = { callId: "call_1", done: "withdrawn" };
      for (const note of [{}, { note: "" }, { note: " \n" }])
        assert.isTrue(refuses(CompleteCallParameters, { ...withdrawal, ...note }));
      assert.isFalse(refuses(CompleteCallParameters, { ...withdrawal, note: "Merged by hand." }));
    });

    it("refuses a routing share above 1 and a hold reason over 200 characters", () => {
      assert.isTrue(
        refuses(CoordinatorSetSettingsInput, {
          routingTarget: { codexShare: 1.01, tolerance: 0.15 },
        }),
      );
      assert.isTrue(
        refuses(CoordinatorThreadRecord, {
          ...threadFixture,
          hold: { until: T1, reason: "r".repeat(201), setBy: "person" },
        }),
      );
    });
  });

  describe("rpc", () => {
    const expected = [
      ["coordinatorSubscribe", "coordinator.subscribe", AuthOrchestrationReadScope],
      ["coordinatorGetBoard", "coordinator.getBoard", AuthOrchestrationReadScope],
      ["coordinatorListCalls", "coordinator.listCalls", AuthOrchestrationReadScope],
      ["coordinatorListWakes", "coordinator.listWakes", AuthOrchestrationReadScope],
      ["coordinatorCreate", "coordinator.create", AuthOrchestrationOperateScope],
      ["coordinatorUpdate", "coordinator.update", AuthOrchestrationOperateScope],
      ["coordinatorStartFresh", "coordinator.startFresh", AuthOrchestrationOperateScope],
      ["coordinatorRemove", "coordinator.remove", AuthOrchestrationOperateScope],
      ["coordinatorOversee", "coordinator.oversee", AuthOrchestrationOperateScope],
      ["coordinatorRelease", "coordinator.release", AuthOrchestrationOperateScope],
      ["coordinatorDecideCall", "coordinator.decideCall", AuthOrchestrationOperateScope],
      ["coordinatorAskWhy", "coordinator.askWhy", AuthOrchestrationOperateScope],
      ["coordinatorSetRuleEffect", "coordinator.setRuleEffect", AuthOrchestrationOperateScope],
      ["coordinatorSnoozeRule", "coordinator.snoozeRule", AuthOrchestrationOperateScope],
      [
        "coordinatorUpsertGrantEntry",
        "coordinator.upsertGrantEntry",
        AuthOrchestrationOperateScope,
      ],
      [
        "coordinatorRetireGrantEntry",
        "coordinator.retireGrantEntry",
        AuthOrchestrationOperateScope,
      ],
      [
        "coordinatorUpsertStandingOrder",
        "coordinator.upsertStandingOrder",
        AuthOrchestrationOperateScope,
      ],
      [
        "coordinatorRetireStandingOrder",
        "coordinator.retireStandingOrder",
        AuthOrchestrationOperateScope,
      ],
      ["coordinatorRemoveWatch", "coordinator.removeWatch", AuthOrchestrationOperateScope],
      ["coordinatorSetHold", "coordinator.setHold", AuthOrchestrationOperateScope],
      ["coordinatorSetSettings", "coordinator.setSettings", AuthOrchestrationOperateScope],
      ["coordinatorSetFlagStatus", "coordinator.setFlagStatus", AuthOrchestrationOperateScope],
      [
        "coordinatorMarkDeadLetterRead",
        "coordinator.markDeadLetterRead",
        AuthOrchestrationOperateScope,
      ],
    ] as const;

    it("names the 23 methods", () => {
      assert.deepStrictEqual(
        entriesOf(COORDINATOR_WS_METHODS),
        expected.map(([key, method]): [string, string] => [key, method]),
      );
    });

    it("defines the 23 rpcs in table order, and only the subscription streams", () => {
      assert.deepStrictEqual(
        CoordinatorRpcs.map((rpc) => rpc._tag),
        expected.map(([, method]) => method),
      );
      assert.deepStrictEqual(
        CoordinatorRpcs.filter((rpc) => RpcSchema.isStreamSchema(rpc.successSchema)).map(
          (rpc) => rpc._tag,
        ),
        ["coordinator.subscribe"],
      );
    });

    it("scopes the four reads to read and every other method to operate", () => {
      assert.deepStrictEqual(
        entriesOf(COORDINATOR_RPC_SCOPES),
        expected.map(([, method, scope]): [string, string] => [method, scope]),
      );
    });

    it("exposes only coordinator methods from the current aggregate", () => {
      // The off switch is declared with the Chief RPCs, so the table above leaves it out.
      const methods = [...expected.map(([, method]) => method), "coordinator.switch"].toSorted();
      assert.deepStrictEqual(
        Object.values(WS_METHODS)
          .filter((method) => method.startsWith("coordinator."))
          .toSorted(),
        methods,
      );
      assert.deepStrictEqual(
        [...WsRpcGroup.requests.keys()]
          .filter((method) => method.startsWith("coordinator."))
          .toSorted(),
        methods,
      );
    });

    it("refuses a list limit above its cap", () => {
      const [, getBoard, listCalls, listWakes] = CoordinatorRpcs;
      assert.isFalse(refuses(listCalls.payloadSchema, { limit: 100 }));
      assert.isTrue(refuses(listCalls.payloadSchema, { limit: 101 }));
      assert.isFalse(refuses(listWakes.payloadSchema, { limit: 50 }));
      assert.isTrue(refuses(listWakes.payloadSchema, { limit: 51 }));
      assert.isTrue(refuses(getBoard.payloadSchema, {}));
    });
  });
});
