import {
  EnvironmentId,
  MessageId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type CoordinatorThreadRecord,
  type OrchestrationV2ThreadShell,
  type WaitingOn,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { presentThreadShell, type PendingSubagentRequest } from "../models.ts";
import { v2ThreadShell } from "../orchestrationV2TestFixtures.ts";
import { resolveThreadListRowStatus } from "../threadStatus.ts";
import { resolveThreadAsk, resolveThreadAsks, type ThreadAsk } from "./attention.ts";
import type { SidebarThreadStatus } from "./status.ts";

const environmentId = EnvironmentId.make("environment-a");
const coordinatorId = ThreadId.make("coordinator");
const at = (time: string) => DateTime.makeUnsafe(`2026-06-20T${time}:00.000Z`);

const question = (key: string, summary: string, time: string) => ({
  key,
  summary,
  kind: "needs-your-call" as const,
  firstAskedAt: at(time),
});

const request = (
  id: string,
  kind: NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>["kind"],
  time: string,
) => ({ id: RuntimeRequestId.make(id), kind, createdAt: at(time) });

const message = (text: string) => ({
  id: MessageId.make("message-1"),
  role: "assistant" as const,
  text,
  updatedAt: at("08:00"),
});

const recorded = {
  pendingRuntimeRequest: request("question:b:1", "user_input", "09:30"),
  openQuestions: [question("a", "Ship it today?", "09:00"), question("b", "Which name?", "09:30")],
  openQuestionCount: 2,
} satisfies Partial<OrchestrationV2ThreadShell>;

const oldestOf = (more: number): ThreadAsk => ({
  kind: "question",
  text: "Ship it today?",
  more,
  askedAt: "2026-06-20T09:00:00.000Z",
});

const possible = {
  latestRunId: RunId.make("run-1"),
  latestRunCompletedAt: at("08:05"),
  possibleQuestionAt: at("08:00"),
} satisfies Partial<OrchestrationV2ThreadShell>;

const waitingOn = (kind: WaitingOn["kind"]): Pick<CoordinatorThreadRecord, "waitingOn"> => ({
  waitingOn: {
    value: { kind, label: "question", since: "2026-06-20T09:00:00.000Z" },
    source: "rucode-events",
    observedAt: "2026-06-20T09:00:00.000Z",
    budgetSeconds: null,
  },
});

function askOf(
  source: Partial<OrchestrationV2ThreadShell>,
  options: {
    readonly status?: SidebarThreadStatus;
    readonly subagent?: PendingSubagentRequest;
    readonly record?: Pick<CoordinatorThreadRecord, "waitingOn">;
  } = {},
) {
  const thread = presentThreadShell(
    environmentId,
    { ...v2ThreadShell, ...source },
    options.subagent ?? null,
  );
  return resolveThreadAsk({
    thread,
    status: options.status ?? resolveThreadListRowStatus({ ...thread, remoteWorking: false }),
    record: options.record,
  });
}

describe("resolveThreadAsk", () => {
  it.each<[string, Partial<OrchestrationV2ThreadShell>, ThreadAsk | null]>([
    ["nothing on an idle thread", {}, null],
    ["the oldest recorded question and the number of others", recorded, oldestOf(1)],
    [
      "the oldest recorded question when the list is not in order",
      { ...recorded, openQuestions: recorded.openQuestions.toReversed() },
      oldestOf(1),
    ],
    [
      "the others the shell counts but does not list",
      { ...recorded, openQuestionCount: 6 },
      oldestOf(5),
    ],
    [
      "the listed others when an older server sends no count",
      { ...recorded, openQuestionCount: undefined },
      oldestOf(1),
    ],
    [
      "a live question card by its own time, not the words of an earlier recorded question",
      { ...recorded, pendingRuntimeRequest: request("request-1", "user_input", "10:00") },
      { kind: "question", text: null, more: 0, askedAt: "2026-06-20T10:00:00.000Z" },
    ],
    [
      "a live question card in its own words",
      {
        ...recorded,
        pendingRuntimeRequest: {
          ...request("request-1", "user_input", "10:00"),
          question: "Which scope?",
        },
      },
      {
        kind: "question",
        text: "Which scope?",
        more: 0,
        askedAt: "2026-06-20T10:00:00.000Z",
      },
    ],
    [
      "an approval by its request's time",
      { pendingRuntimeRequest: request("request-1", "command", "10:00") },
      { kind: "approval", text: null, more: 0, askedAt: "2026-06-20T10:00:00.000Z" },
    ],
    [
      "a guest's message with nothing invented",
      { pendingGuestMessageCount: 2 },
      { kind: "request", text: null, more: 0, askedAt: null },
    ],
    [
      "a failed run by its error and end",
      {
        latestRunId: RunId.make("run-1"),
        status: "failed",
        lastError: "The provider exited.",
        latestRunCompletedAt: at("07:00"),
      },
      {
        kind: "failed",
        text: "The provider exited.",
        more: 0,
        askedAt: "2026-06-20T07:00:00.000Z",
      },
    ],
    [
      "a failed run of unknown end and error",
      { latestRunId: RunId.make("run-1"), status: "failed", latestRunCompletedAt: null },
      { kind: "failed", text: null, more: 0, askedAt: null },
    ],
    [
      "nothing for a usage limit, which clears by itself",
      {
        latestRunId: RunId.make("run-1"),
        status: "failed",
        lastErrorClass: "usage_limit",
        latestRunCompletedAt: at("07:00"),
      },
      null,
    ],
  ])("returns %s", (_name, source, expected) => {
    expect(askOf(source)).toEqual(expected);
  });

  it("asks for a decision the shell carries no words or time for", () => {
    expect(askOf({}, { status: "decision" })).toEqual({
      kind: "decision",
      text: null,
      more: 0,
      askedAt: null,
    });
  });

  it("leaves a subagent's ask undated rather than using the thread's own question", () => {
    expect(askOf(recorded, { subagent: "approval" })).toEqual({
      kind: "approval",
      text: null,
      more: 0,
      askedAt: null,
    });
    // Its own questions stay listed while a run answers them, with no pending request.
    expect(askOf({ ...recorded, pendingRuntimeRequest: null }, { subagent: "user_input" })).toEqual(
      { kind: "question", text: null, more: 0, askedAt: null },
    );
  });

  describe("background work that waits on the person", () => {
    const signIn = {
      kind: "command" as const,
      taskId: "sign-in",
      awaited: true as const,
      needsUserAction: true as const,
      description: "Sign in to the registry",
      needsUserActionAt: "2026-06-20T11:00:00.000Z",
    };

    it("asks with the earliest task's description and age, and counts the others", () => {
      const undated = { ...signIn, taskId: "undated", needsUserActionAt: undefined };
      const later = {
        ...signIn,
        taskId: "later",
        description: "Accept the licence",
        needsUserActionAt: "2026-06-20T11:30:00.000Z",
      };
      const unattended = {
        kind: "command" as const,
        taskId: "build",
        awaited: true as const,
        description: "Build",
      };
      expect(askOf({ pendingBackgroundTasks: [undated, later, unattended, signIn] })).toEqual({
        kind: "action",
        text: "Sign in to the registry",
        more: 2,
        askedAt: "2026-06-20T11:00:00.000Z",
      });
    });

    it("returns an absent description and time as unknown", () => {
      const { description: _description, needsUserActionAt: _at, ...bare } = signIn;
      expect(askOf({ pendingBackgroundTasks: [bare] })).toEqual({
        kind: "action",
        text: null,
        more: 0,
        askedAt: null,
      });
    });
  });

  describe("a possible question", () => {
    it.each<[string, string | null, string | null, string]>([
      [
        "the last line that asks",
        "Done?\nShould I merge?\nThe build is green.",
        "Should I merge?",
        "08:05",
      ],
      [
        "the line without its emphasis",
        "All green.\n\n**Should I merge?**\n",
        "Should I merge?",
        "08:05",
      ],
      ["no text when no line asks", "The build is green.", null, "08:00"],
      ["no text when the message is not on the shell", null, null, "08:00"],
    ])("gives %s", (_name, text, expected, askedAt) => {
      expect(
        askOf({ ...possible, latestVisibleMessage: text === null ? null : message(text) }),
      ).toEqual({
        kind: "possible-question",
        text: expected,
        more: 0,
        askedAt: `2026-06-20T${askedAt}:00.000Z`,
      });
    });

    it("dates a later question by its own run, not by the first one the server kept", () => {
      const again = {
        ...possible,
        latestRunCompletedAt: at("11:00"),
        latestVisibleMessage: message("Want me to do Z?"),
      };
      expect(askOf(again)?.askedAt).toBe("2026-06-20T11:00:00.000Z");
      const reply = { ...again.latestVisibleMessage, role: "user" as const };
      expect(askOf({ ...again, latestVisibleMessage: reply })?.askedAt).toBe(
        "2026-06-20T08:00:00.000Z",
      );
    });

    it("stops asking once dismissed and asks again after a later run", () => {
      const tags = ["profile:work", "question-dismissed:2026-06-20T08:05:00.000Z"];
      expect(askOf({ ...possible, tags })).toBeNull();
      expect(askOf({ ...possible, tags, latestRunCompletedAt: at("08:40") })).toEqual({
        kind: "possible-question",
        text: null,
        more: 0,
        askedAt: "2026-06-20T08:00:00.000Z",
      });
    });

    it.each([null, undefined])("asks nothing while the run's end is %s", (latestRunCompletedAt) => {
      expect(askOf({ ...possible, latestRunCompletedAt })).toBeNull();
    });

    it.each<[string, Partial<OrchestrationV2ThreadShell>]>([
      ["listed", { openQuestions: recorded.openQuestions }],
      ["only counted", { openQuestions: [], openQuestionCount: 1 }],
    ])("gives way to a recorded question that is %s", (_name, questions) => {
      expect(askOf({ ...possible, ...questions })).toBeNull();
    });
  });

  describe("a thread a coordinator oversees", () => {
    const overseen = { ...recorded, overseenByThreadId: coordinatorId };

    it("leaves a question the coordinator can answer to it", () => {
      expect(askOf(overseen)).toBeNull();
      expect(askOf(overseen, { record: waitingOn("coordinator") })).toBeNull();
      expect(askOf({ ...possible, overseenByThreadId: coordinatorId })).toBeNull();
    });

    it("asks when the coordinator's record waits on the person", () => {
      expect(askOf(overseen, { record: waitingOn("person") })).toEqual(oldestOf(1));
    });

    it("asks when the thread itself needs the person, without a record", () => {
      expect(
        askOf({ ...overseen, pendingRuntimeRequest: request("request-1", "command", "10:00") }),
      ).toEqual({ kind: "approval", text: null, more: 0, askedAt: "2026-06-20T10:00:00.000Z" });
    });
  });
});

describe("resolveThreadAsks", () => {
  const asksOf = (
    source: Partial<OrchestrationV2ThreadShell>,
    subagent: PendingSubagentRequest | null = null,
    decisionIds: ReadonlyArray<string> = [],
  ) =>
    resolveThreadAsks({
      thread: presentThreadShell(environmentId, { ...v2ThreadShell, ...source }, subagent),
      decisionIds,
    }).map(({ kind, key, text }) => [kind, key ?? text]);

  it("gives every recorded question its key, and one without a key for those it cannot name", () => {
    const named = [
      ["question", "a"],
      ["question", "b"],
    ];
    expect(asksOf(recorded)).toEqual(named);
    expect(asksOf({ ...recorded, openQuestionCount: 3 })).toEqual([...named, ["question", null]]);
    expect(asksOf(recorded, "user_input")).toEqual([...named, ["question", null]]);
  });

  it("gives everything else it waits for at the same time, the most urgent first", () => {
    const signIn = {
      kind: "command" as const,
      taskId: "sign-in",
      awaited: true as const,
      needsUserAction: true as const,
      description: "Sign in",
    };
    const everything = {
      ...recorded,
      openQuestions: recorded.openQuestions.slice(0, 1),
      openQuestionCount: 1,
      pendingBackgroundTasks: [signIn],
      pendingGuestMessageCount: 1,
      latestRunId: RunId.make("run-1"),
      status: "failed" as const,
      lastError: "The provider exited.",
      latestRunCompletedAt: at("07:00"),
    };
    expect(asksOf(everything, "approval", ["card-1", "card-2"])).toEqual([
      ["approval", null],
      ["question", "a"],
      ["action", "Sign in"],
      ["decision", "card-1"],
      ["decision", "card-2"],
      ["request", null],
      ["failed", "The provider exited."],
    ]);
  });

  it("gives nothing for a guess at a question, or for what a coordinator can answer", () => {
    expect(asksOf(possible)).toEqual([]);
    expect(asksOf({ ...recorded, overseenByThreadId: coordinatorId })).toEqual([]);
  });
});
