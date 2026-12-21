// @effect-diagnostics globalDate:off -- The rule under test reads ISO watermarks relative to a fixed epoch.
import {
  MessageId,
  ProviderInstanceId,
  RunId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadRunSummary, ThreadRuntimeSummary } from "./models.ts";
import {
  deriveThreadRecapFacts,
  newestRecapMessageId,
  recapAwayLabelInput,
  shouldOfferThreadRecap,
  type ThreadRecapFactsInput,
  type ThreadRecapMessage,
  type ThreadRecapOfferInput,
} from "./threadRecap.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const before = (ms: number) => new Date(NOW - ms).toISOString();

const offer = (input: Partial<ThreadRecapOfferInput>) =>
  shouldOfferThreadRecap({
    previousVisitAt: before(3 * HOUR),
    latestRunCompletedAt: before(2 * HOUR),
    now: NOW,
    offerAfter: "1h",
    ...input,
  });

describe("shouldOfferThreadRecap", () => {
  it.each([
    { name: "59 minutes away under 1h", previousVisitAt: before(59 * MINUTE), expected: false },
    { name: "61 minutes away under 1h", previousVisitAt: before(61 * MINUTE), expected: true },
    { name: "exactly 1h away under 1h", previousVisitAt: before(HOUR), expected: true },
    { name: "never visited", previousVisitAt: null, expected: true },
    { name: "a server without visit tracking", previousVisitAt: undefined, expected: false },
  ])("offers for $name: $expected", ({ previousVisitAt, expected }) => {
    expect(offer({ previousVisitAt })).toBe(expected);
  });

  it("never offers a thread without a finished run, however long the user was away", () => {
    expect(offer({ latestRunCompletedAt: null })).toBe(false);
    expect(offer({ latestRunCompletedAt: null, previousVisitAt: null })).toBe(false);
  });

  it("never offers for a run that finished after the user came back", () => {
    const afterReturn = new Date(NOW + MINUTE).toISOString();
    expect(offer({ latestRunCompletedAt: afterReturn })).toBe(false);
    expect(offer({ latestRunCompletedAt: afterReturn, previousVisitAt: null })).toBe(false);
  });

  it("never offers while the threshold is off", () => {
    expect(offer({ offerAfter: "off" })).toBe(false);
    expect(offer({ offerAfter: "off", previousVisitAt: null })).toBe(false);
  });

  it.each([
    { offerAfter: "30m", away: 31 * MINUTE, expected: true },
    { offerAfter: "30m", away: 29 * MINUTE, expected: false },
    { offerAfter: "4h", away: 3 * HOUR, expected: false },
    { offerAfter: "4h", away: 5 * HOUR, expected: true },
    { offerAfter: "1d", away: 23 * HOUR, expected: false },
    { offerAfter: "1d", away: 25 * HOUR, expected: true },
  ] as const)(
    "reads $offerAfter as its own span ($away ms away)",
    ({ offerAfter, away, expected }) => {
      expect(offer({ offerAfter, previousVisitAt: before(away) })).toBe(expected);
    },
  );
});

describe("recapAwayLabelInput", () => {
  it("is the time since the previous visit, and null when there was none", () => {
    expect(recapAwayLabelInput({ previousVisitAt: before(3 * HOUR), now: NOW })).toBe(3 * HOUR);
    expect(recapAwayLabelInput({ previousVisitAt: null, now: NOW })).toBeNull();
    expect(recapAwayLabelInput({ previousVisitAt: undefined, now: NOW })).toBeNull();
  });
});

const message = (
  id: string,
  fields: Partial<Omit<ThreadRecapMessage, "id">> = {},
): ThreadRecapMessage => ({
  id: MessageId.make(id),
  role: "assistant",
  text: "Done.",
  attachments: [],
  streaming: false,
  ...fields,
});

describe("newestRecapMessageId", () => {
  it("is the newest finished user or assistant message with text or attachments", () => {
    const image = {
      type: "image",
      id: "image-1",
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 10,
    } as const;
    expect(
      newestRecapMessageId([
        message("message-1", { role: "user" }),
        message("message-2", { role: "user", text: "", attachments: [image] }),
        message("message-3", { role: "system" }),
        message("message-4", { text: "  " }),
        message("message-5", { streaming: true }),
      ]),
    ).toBe("message-2");
  });

  it("is null when no message could be recapped", () => {
    expect(newestRecapMessageId([])).toBeNull();
    expect(newestRecapMessageId([message("message-1", { streaming: true })])).toBeNull();
  });
});

const runtime = (status: ThreadRuntimeSummary["status"], activityStartedAt: string | null) =>
  ({
    status,
    activeRunId: null,
    activityStartedAt,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
    updatedAt: before(0),
  }) satisfies ThreadRuntimeSummary;

const latestRun = (status: ThreadRunSummary["status"], completedAt: string | null) =>
  ({
    runId: RunId.make("run"),
    status,
    requestedAt: before(3 * HOUR),
    startedAt: before(3 * HOUR),
    completedAt,
    assistantMessageId: null,
  }) satisfies ThreadRunSummary;

const pullRequest = (
  number: number,
  overrides: Partial<ThreadPullRequestLink> = {},
): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "mayberuk/rucode",
  number,
  url: `https://github.com/mayberuk/rucode/pull/${number}`,
  source: "created",
  linkedAt: before(HOUR),
  snapshot: {
    state: "open",
    title: "Thread recap",
    headBranch: "thread-recap",
    baseBranch: "main",
    isDraft: true,
    updatedAt: before(HOUR),
    syncedAt: before(HOUR),
    checksState: "passing",
  },
  stack: null,
  ...overrides,
});

const quiet: ThreadRecapFactsInput = {
  branch: null,
  pullRequests: [],
  runningSubagentCount: 0,
  pendingUserInputAt: null,
  latestRun: null,
  runtime: null,
};

describe("deriveThreadRecapFacts", () => {
  it("leads with a live run and a waiting question, and lists the rest in a fixed order", () => {
    const facts = deriveThreadRecapFacts(
      {
        branch: "thread-recap",
        pullRequests: [pullRequest(79)],
        runningSubagentCount: 2,
        pendingUserInputAt: before(MINUTE),
        latestRun: latestRun("running", null),
        runtime: runtime("running", before(4 * MINUTE)),
      },
      { fileCount: 3, insertions: 120, deletions: 8 },
    );
    expect(facts).toEqual([
      { kind: "run", state: "running", at: before(4 * MINUTE) },
      { kind: "waiting" },
      { kind: "branch", branch: "thread-recap" },
      { kind: "changes", fileCount: 3, insertions: 120, deletions: 8 },
      {
        kind: "pullRequest",
        number: 79,
        url: "https://github.com/mayberuk/rucode/pull/79",
        state: "open",
        isDraft: true,
        checks: "passing",
      },
      { kind: "helpers", count: 2 },
    ]);
  });

  it.each([
    { status: "completed", state: "finished" },
    { status: "failed", state: "failed" },
    { status: "interrupted", state: "stopped" },
  ] as const)("puts a $status run last, as $state, at its completion", ({ status, state }) => {
    const facts = deriveThreadRecapFacts(
      {
        ...quiet,
        branch: "main",
        latestRun: latestRun(status, before(2 * HOUR)),
        runtime: runtime("idle", null),
      },
      null,
    );
    expect(facts).toEqual([
      { kind: "branch", branch: "main" },
      { kind: "run", state, at: before(2 * HOUR) },
    ]);
  });

  it("leaves out every fact whose source is absent or empty", () => {
    expect(deriveThreadRecapFacts(quiet, null)).toEqual([]);
    const { runningSubagentCount: _helpers, pendingUserInputAt: _waiting, ...untracked } = quiet;
    expect(
      deriveThreadRecapFacts(untracked, { fileCount: 0, insertions: 0, deletions: 0 }),
    ).toEqual([]);
  });

  it("shows no pull request the user dismissed from the thread", () => {
    expect(
      deriveThreadRecapFacts(
        { ...quiet, pullRequests: [pullRequest(80, { source: "stack-dismissed" })] },
        null,
      ),
    ).toEqual([]);
  });

  it("names a pull request whose snapshot has not loaded yet without a state or checks", () => {
    expect(
      deriveThreadRecapFacts(
        { ...quiet, pullRequests: [pullRequest(81, { snapshot: null })] },
        null,
      ),
    ).toEqual([
      {
        kind: "pullRequest",
        number: 81,
        url: "https://github.com/mayberuk/rucode/pull/81",
        state: null,
        isDraft: false,
        checks: null,
      },
    ]);
  });
});
