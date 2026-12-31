import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { presentThreadShell, type EnvironmentThreadShell } from "../models.ts";
import { v2ThreadShell } from "../orchestrationV2TestFixtures.ts";
import { partitionThreadList } from "../threadList.ts";
import { resolveThreadListRowStatus } from "../threadStatus.ts";
import { arrangeWorkspace, quietThreadOrder, type WorkspaceArrangement } from "./arrange.ts";
import { resolveThreadAsk } from "./attention.ts";

type Source = Partial<Omit<OrchestrationV2ThreadShell, "id">>;

const now = "2026-06-20T12:00:00.000Z";
const at = (time: string) => DateTime.makeUnsafe(`2026-06-20T${time}:00.000Z`);
const environmentA = EnvironmentId.make("environment-a");
const environmentB = EnvironmentId.make("environment-b");
const coordinatorId = ThreadId.make("coordinator");

function shell(id: string, source: Source = {}, environmentId = environmentA) {
  const threadId = ThreadId.make(id);
  return presentThreadShell(environmentId, {
    ...v2ThreadShell,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    ...source,
    id: threadId,
  });
}

const asked = (...times: ReadonlyArray<string>): Source => ({
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make("question:key:1"),
    kind: "user_input",
    createdAt: at(times.at(-1)!),
  },
  openQuestions: times.map((time, index) => ({
    key: `key-${index}`,
    summary: `Asked at ${time}?`,
    kind: "needs-your-call",
    firstAskedAt: at(time),
  })),
});
const approval = (time: string): Source => ({
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make("request-1"),
    kind: "command",
    createdAt: at(time),
  },
});
const working: Source = {
  latestRunId: RunId.make("run-1"),
  activeRunId: RunId.make("run-1"),
  status: "running",
};
const possible = (time: string): Source => ({
  latestRunId: RunId.make("run-1"),
  latestRunCompletedAt: at(time),
  possibleQuestionAt: at(time),
});
const snoozed = (time: string): Source => ({
  snoozedAt: at(time),
  snoozedUntil: at("20:00"),
});
const driver: Source = { overseenByThreadId: coordinatorId };

const projectKeyOf = (thread: EnvironmentThreadShell) => thread.projectId;

function arrange(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  coordinator: EnvironmentThreadShell | null = null,
) {
  return arrangeWorkspace({
    ...partitionThreadList({ threads, now, workingShelfEnabled: true }),
    coordinator,
    askOf: (thread) =>
      resolveThreadAsk({
        thread,
        status: resolveThreadListRowStatus({ ...thread, remoteWorking: false }),
      }),
    projectKeyOf,
    now,
  });
}

const ids = (threads: ReadonlyArray<EnvironmentThreadShell>) => threads.map(({ id }) => id);

const places = (arrangement: WorkspaceArrangement) => ({
  coordinator: arrangement.coordinator?.thread.id ?? null,
  waiting: ids(arrangement.waiting.map(({ thread }) => thread)),
  drivers: ids(arrangement.drivers),
  quiet: ids(arrangement.quiet),
  inProgress: ids(arrangement.inProgress),
  snoozed: ids(arrangement.snoozed),
  settled: ids(arrangement.settled),
  waitingCount: arrangement.waitingCount,
});
const empty = {
  coordinator: null,
  waiting: [],
  drivers: [],
  quiet: [],
  inProgress: [],
  snoozed: [],
  settled: [],
  waitingCount: 0,
};

describe("arrangeWorkspace", () => {
  it("puts every thread in one list and counts exactly the rows that ask", () => {
    const sections: Record<string, Source> = {
      plain: {},
      pinned: { pinnedAt: at("01:00") },
      snoozed: snoozed("10:00"),
      settled: { settledOverride: "settled", settledAt: at("10:00") },
    };
    const activities: Record<string, Source> = { idle: {}, working };
    const asks: Record<string, Source> = {
      silent: {},
      question: asked("09:00"),
      approval: approval("09:00"),
    };
    const overseers: Record<string, Source> = {
      own: {},
      driver,
      elsewhere: { overseenByThreadId: ThreadId.make("other-coordinator") },
    };
    const threads = Object.entries(sections).flatMap(([section, sectionSource]) =>
      Object.entries(activities).flatMap(([activity, activitySource]) =>
        Object.entries(asks).flatMap(([ask, askSource]) =>
          Object.entries(overseers).map(([overseer, overseerSource]) =>
            shell([section, activity, ask, overseer].join("/"), {
              ...sectionSource,
              ...activitySource,
              ...askSource,
              ...overseerSource,
            }),
          ),
        ),
      ),
    );
    const coordinator = shell("coordinator", approval("11:00"));
    const result = places(arrange([...threads, coordinator], coordinator));

    expect(threads).toHaveLength(72);
    expect(
      [
        result.coordinator!,
        ...result.waiting,
        ...result.drivers,
        ...result.quiet,
        ...result.inProgress,
        ...result.snoozed,
        ...result.settled,
      ].toSorted(),
    ).toEqual(ids([...threads, coordinator]).toSorted());
    expect(result.waiting).toHaveLength(12 + 4);
    // Six drivers ask for an approval, which also ends a snooze: plain, pinned and snoozed, each idle
    // or working. Driver questions go to the coordinator, and settled threads stay put away.
    expect(result.waitingCount).toBe(12 + 4 + 6 + 1);
  });

  it("orders waiting threads by their oldest question, with unknown times last by key", () => {
    const result = arrange([
      shell("unknown-b", { pendingGuestMessageCount: 1 }),
      shell("one-question", asked("09:00")),
      shell("unknown-a", { pendingGuestMessageCount: 1 }),
      shell("old-and-new", asked("08:00", "11:00")),
      shell("working-and-asking", { ...working, ...approval("08:30") }),
    ]);
    expect(places(result)).toEqual({
      ...empty,
      waiting: ["old-and-new", "working-and-asking", "one-question", "unknown-a", "unknown-b"],
      waitingCount: 5,
    });
    expect(result.waiting[0]?.ask).toEqual({
      kind: "question",
      text: "Asked at 08:00?",
      more: 1,
      askedAt: "2026-06-20T08:00:00.000Z",
    });
  });

  it("counts two shells of one thread once and the same id on another machine separately", () => {
    const threads = [
      shell("same", asked("09:00")),
      shell("same", asked("09:00")),
      shell("same", asked("09:30"), environmentB),
    ];
    const result = arrange(threads);
    expect(result.waiting.map(({ thread }) => thread.environmentId)).toEqual([
      environmentA,
      environmentB,
    ]);
    expect(result.waitingCount).toBe(2);
  });

  it("lists a thread once, by the highest place, when its shells disagree", () => {
    expect(places(arrange([shell("same"), shell("same", asked("09:00"))]))).toEqual({
      ...empty,
      waiting: ["same"],
      waitingCount: 1,
    });
  });

  describe("with a coordinator", () => {
    const coordinator = shell("coordinator");
    const drivers = [
      shell("answerable", { ...driver, ...asked("09:00"), latestUserMessageAt: at("08:00") }),
      shell("needs-person", { ...driver, ...approval("09:00") }),
      shell("newest", { ...driver, ...working, latestUserMessageAt: at("10:00") }),
      shell("later", { ...driver, ...snoozed("10:00") }),
      shell("done", { ...driver, settledOverride: "settled", settledAt: at("10:00") }),
    ];

    it("keeps troubled and asking drivers ahead of the most recent drivers", () => {
      const failed = shell("failed", {
        ...driver,
        status: "failed",
        latestUserMessageAt: at("07:00"),
      });
      const question = shell("mine", asked("11:00"));
      expect(places(arrange([coordinator, ...drivers, failed, question], coordinator))).toEqual({
        ...empty,
        coordinator: "coordinator",
        waiting: ["mine"],
        drivers: ["failed", "needs-person", "newest", "answerable"],
        snoozed: ["later"],
        settled: ["done"],
        waitingCount: 2,
      });
    });

    it("counts the coordinator's ask", () => {
      const asking = shell("coordinator", asked("07:00", "08:00"));
      const result = arrange([asking, shell("mine", asked("09:00"))], asking);
      expect(places(result)).toEqual({
        ...empty,
        coordinator: "coordinator",
        waiting: ["mine"],
        waitingCount: 2,
      });
      expect(result.coordinator?.ask).toEqual({
        kind: "question",
        text: "Asked at 07:00?",
        more: 1,
        askedAt: "2026-06-20T07:00:00.000Z",
      });
    });

    it.each([
      ["there is no coordinator", null],
      ["the coordinator is another one", shell("other-coordinator")],
      ["the same id is on another machine", shell("coordinator", {}, environmentB)],
    ])("lists drivers like any thread when %s", (_name, other) => {
      expect(places(arrange(drivers, other))).toEqual({
        ...empty,
        coordinator: other?.id ?? null,
        waiting: ["needs-person"],
        quiet: ["answerable"],
        inProgress: ["newest"],
        snoozed: ["later"],
        settled: ["done"],
        waitingCount: 1,
      });
    });
  });

  describe("a snoozed thread", () => {
    it.each<[string, Source]>([
      ["a recorded question", asked("09:00")],
      ["a possible question", possible("09:00")],
      ["a possible question at the same moment", possible("10:00")],
    ])("stays snoozed with %s no newer than the snooze", (_name, source) => {
      expect(places(arrange([shell("later", { ...snoozed("10:00"), ...source })]))).toEqual({
        ...empty,
        snoozed: ["later"],
      });
    });

    it("waits once a newer question arrives, dated by its oldest one", () => {
      const result = arrange([shell("later", { ...snoozed("10:00"), ...asked("09:00", "11:00") })]);
      expect(places(result)).toEqual({ ...empty, waiting: ["later"], waitingCount: 1 });
      expect(result.waiting[0]?.ask.askedAt).toBe("2026-06-20T09:00:00.000Z");
    });

    it("waits on a newer possible question, which alone does not end the snooze", () => {
      const result = arrange([shell("later", { ...snoozed("10:00"), ...possible("11:00") })]);
      expect(places(result)).toEqual({ ...empty, waiting: ["later"], waitingCount: 1 });
      expect(result.waiting[0]?.ask.askedAt).toBe("2026-06-20T11:00:00.000Z");
    });

    it("wakes on a question asked again after the snooze, with the times the server keeps", () => {
      const source: Source = {
        ...snoozed("10:00"),
        ...possible("11:00"),
        possibleQuestionAt: at("08:00"),
        latestVisibleMessage: {
          id: MessageId.make("message-1"),
          role: "assistant",
          text: "Want me to do Z?",
          updatedAt: at("11:00"),
        },
      };
      const result = arrange([shell("later", source)]);
      expect(places(result)).toEqual({ ...empty, waiting: ["later"], waitingCount: 1 });
      expect(result.waiting[0]?.ask.askedAt).toBe("2026-06-20T11:00:00.000Z");
    });

    it("stays settled when it is both", () => {
      const both = { ...snoozed("10:00"), settledOverride: "settled" as const };
      expect(places(arrange([shell("later", { ...both, ...possible("11:00") })]))).toEqual({
        ...empty,
        settled: ["later"],
      });
    });
  });

  it("orders parked drivers among the other parked threads", () => {
    const until = (time: string): Source => ({ snoozedAt: at("10:00"), snoozedUntil: at(time) });
    const settledAt = (time: string): Source => ({
      settledOverride: "settled",
      settledAt: at(time),
    });
    const result = arrange([
      shell("wakes-third", until("22:00")),
      shell("wakes-first", until("18:00")),
      shell("wakes-second", { ...driver, ...until("20:00") }),
      shell("settled-first", settledAt("06:00")),
      shell("settled-last", settledAt("08:00")),
      shell("settled-second", { ...driver, ...settledAt("07:00") }),
    ]);
    expect(places(result)).toEqual({
      ...empty,
      snoozed: ["wakes-first", "wakes-second", "wakes-third"],
      settled: ["settled-last", "settled-second", "settled-first"],
    });
  });
});

describe("quietThreadOrder", () => {
  const project = (id: string) => ({ projectId: ProjectId.make(id) });
  const pinned = [
    shell("pin-old", { ...project("web"), pinnedAt: at("01:00") }),
    shell("pin-new", {
      ...project("api"),
      pinnedAt: at("02:00"),
      latestUserMessageAt: at("11:00"),
    }),
  ];
  const quiet = [
    shell("api-old", { ...project("api"), latestUserMessageAt: at("06:00") }),
    shell("web-middle", { ...project("web"), latestUserMessageAt: at("08:00") }),
    shell("api-new", { ...project("api"), latestUserMessageAt: at("09:00") }),
    shell("docs-unsent", { ...project("docs"), createdAt: at("07:00") }),
  ];
  const order = ["api-new", "api-old", "web-middle", "docs-unsent"];

  it("keeps pinned threads first and a project's threads together, by newest conversation", () => {
    expect(ids(quietThreadOrder(quiet, projectKeyOf))).toEqual(order);
    expect(ids(arrange([...pinned, ...quiet]).quiet)).toEqual([
      "pin-new",
      "pin-old",
      "api-new",
      "api-old",
      "web-middle",
      "docs-unsent",
    ]);
  });

  it("does not move a row for background work", () => {
    const background: Record<string, Source> = {
      "docs-unsent": { updatedAt: at("11:50"), lastVisitedAt: at("11:55") },
      // A wake posts in the user role, but the person last wrote at 08:00.
      "web-middle": {
        latestUserMessageAt: at("11:40"),
        latestUserAuthoredMessageAt: at("08:00"),
        latestRunCompletedAt: at("11:45"),
      },
    };
    const changed = quiet.map((thread) =>
      presentThreadShell(thread.environmentId, { ...thread.source, ...background[thread.id] }),
    );
    expect(ids(quietThreadOrder(changed, projectKeyOf))).toEqual(order);
  });

  it("breaks ties by thread key, whatever order the rows arrive in", () => {
    const tied = ["b", "a", "c"].map((id) => shell(id));
    expect(ids(quietThreadOrder(tied, projectKeyOf))).toEqual(["a", "b", "c"]);
    expect(ids(quietThreadOrder(tied.toReversed(), projectKeyOf))).toEqual(["a", "b", "c"]);
  });
});
