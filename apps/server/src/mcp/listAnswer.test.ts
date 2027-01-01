import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  HomeWidgetId,
  IsoDateTime,
  ProjectId,
  ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import type { HomeWidget } from "@t3tools/contracts/homeWidget";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { OrchestratorMcpScheduledTask } from "@t3tools/contracts/orchestratorMcp";
import type { WorkflowRun } from "@t3tools/contracts/workflow";
import { T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as HomeWidgets from "../homeWidgets.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as WidgetHandlers from "./toolkits/homeWidgets/handlers.ts";
import { HomeWidgetToolkit } from "./toolkits/homeWidgets/tools.ts";
import { type MachineNotes, notesAnswer } from "./toolkits/issues/notesAnswer.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import * as WorkflowHandlers from "./toolkits/workflow/handlers.ts";
import { WorkflowToolkit } from "./toolkits/workflow/tools.ts";

const environmentId = EnvironmentId.make("environment:lists");
const projectId = ProjectId.make("project:lists");
const date = IsoDateTime.make("2026-11-20T00:00:00.000Z");
const text = 'Read "this" \\ Ω '.repeat(25).slice(0, 400);
const rowCount = 300;
const scope = {
  environmentId,
  requestNamespace: "client:lists",
  thread: undefined,
  client: { sessionId: "session:lists", label: "List tests", access: "full-access" },
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
} satisfies McpInvocationContext.McpInvocationScope;
const access = Layer.mergeAll(
  NodeCrypto.layer,
  Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
  McpToolAccessTestkit.liveThreadsLayer,
);

function pageResult<A, E, R, OpenError, OpenContext>(
  effect: Effect.Effect<Stream.Stream<{ result: A }, E, R>, OpenError, OpenContext>,
) {
  return effect.pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((parts) => parts.at(-1)!.result),
  );
}

type Page<Marker> = {
  ids: ReadonlyArray<string>;
  marker: Marker;
  answer: {
    leftOut?: number | undefined;
    more?: boolean | undefined;
  };
};

function verifyPages<Marker, E, R>(
  expectedIds: ReadonlyArray<string>,
  read: (marker?: Marker) => Effect.Effect<Page<Marker>, E, R>,
  { countKnown = true, globalOrder = true } = {},
) {
  return Effect.gen(function* () {
    const all: string[] = [];
    let marker: Marker | undefined;
    for (let page = 0; page < expectedIds.length; page++) {
      const { ids, answer, marker: next } = yield* read(marker);
      expect(ids.length).toBeGreaterThan(0);
      expect(JSON.stringify(answer).length).toBeLessThanOrEqual(12_000);
      all.push(...ids);
      const remaining = expectedIds.length - all.length;
      if (countKnown) {
        expect(answer.leftOut).toBe(remaining);
        expect(answer.more).toBe(remaining > 0);
      }
      if (answer.more === false) break;
      expect(next).toBeDefined();
      marker = next;
    }
    expect(globalOrder ? all : all.toSorted()).toEqual(
      globalOrder ? expectedIds : expectedIds.toSorted(),
    );
  });
}

const makeTask = (index: number): OrchestratorMcpScheduledTask => ({
  scheduledTaskId: ScheduledTaskId.make(`task-${index}`),
  projectId,
  title: text,
  enabled: true,
  boundThreadId: null,
  freshSession: false,
  sendMode: "queue",
  checkScript: "echo ready",
  checkMode: "decide",
  schedule: { type: "interval", everyMs: 60_000 },
  nextRunAt: null,
  lastRunStatus: "succeeded",
});

const scheduledList = (tasks: ReadonlyArray<OrchestratorMcpScheduledTask>) => {
  const handlers = McpToolAccess.HandlersLayer.layer(OrchestratorHandlers.layer).pipe(
    Layer.provideMerge(access),
    Layer.provideMerge(
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Only the handler sees the list; the real service brings up the orchestrator and scheduler.
      Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
        listScheduledTasks: (caller, input) => {
          expect(caller).toEqual(scope);
          expect(input).toEqual({
            projectId,
            ...(input.scheduledTaskId === undefined
              ? {}
              : { scheduledTaskId: input.scheduledTaskId }),
          });
          return Effect.succeed({
            tasks: tasks.filter(
              (task) =>
                input.scheduledTaskId === undefined ||
                task.scheduledTaskId === input.scheduledTaskId,
            ),
          });
        },
      }),
    ),
  );
  return (input: { after?: ScheduledTaskId; scheduledTaskId?: ScheduledTaskId } = {}) =>
    Effect.gen(function* () {
      const toolkit = yield* OrchestratorToolkit;
      return yield* pageResult(toolkit.handle("list_scheduled_tasks", { projectId, ...input }));
    }).pipe(Effect.provide(handlers));
};

const makeRun = (index: number, status: WorkflowRun["status"] = "completed"): WorkflowRun => ({
  runId: `run-${index}`,
  workflow: "review",
  version: 1,
  title: text,
  status,
  detail: text,
  result: null,
  pauses: status === "paused" ? 1 : 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: date,
  updatedAt: date,
  endedAt: status === "paused" ? null : date,
});

const workflowList = (runs: ReadonlyArray<WorkflowRun>) => {
  const handlers = McpToolAccess.HandlersLayer.layer(WorkflowHandlers.layer).pipe(
    Layer.provideMerge(access),
    Layer.provideMerge(
      Layer.succeed(Workflows.Workflows, {
        ...Workflows.disabled,
        get: (id) => {
          const run = runs.find((row) => row.runId === id);
          expect(run, `Unexpected cursor or read: ${id}`).toBeDefined();
          return Effect.succeed({ run: run!, steps: [], references: [], questions: [] });
        },
        list: (filter) => {
          expect(filter).toEqual({
            limit: 501,
            ...(filter?.status === undefined ? {} : { status: "paused" }),
            ...(filter?.before === undefined ? {} : { before: filter.before }),
          });
          const index =
            filter?.before === undefined
              ? -1
              : runs.findIndex((run) => run.runId === filter.before);
          if (filter?.before !== undefined) expect(index).toBeGreaterThanOrEqual(0);
          return Effect.succeed(
            runs
              .slice(index + 1)
              .filter((run) =>
                filter?.status === undefined
                  ? run.status !== "skipped"
                  : run.status === filter.status,
              )
              .slice(0, filter?.limit),
          );
        },
      }),
    ),
  );
  return (input: { action?: "read"; runId?: string; before?: string; limit?: number } = {}) =>
    Effect.gen(function* () {
      const toolkit = yield* WorkflowToolkit;
      return yield* pageResult(toolkit.handle("t3_workflow", { action: "list", ...input }));
    }).pipe(Effect.provide(handlers));
};

const makeWidget = (index: number): HomeWidget => ({
  id: HomeWidgetId.make(`widget-${index}`),
  title: `Widget ${index}`,
  elements: [
    { type: "text", text: text.slice(0, 200) },
    { type: "text", text: text.slice(200) },
  ],
  createdAt: date,
  updatedAt: date,
});

const widgetList = (widgets: ReadonlyArray<HomeWidget>) => {
  const handlers = McpToolAccess.HandlersLayer.layer(WidgetHandlers.layer).pipe(
    Layer.provideMerge(access),
    Layer.provideMerge(
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- The widget store caps writes below the number of rows this test needs.
      Layer.mock(HomeWidgets.HomeWidgetService)({
        list: (...args) => {
          expect(args).toEqual([]);
          return Effect.succeed({ widgets });
        },
      }),
    ),
  );
  return (input: { after?: HomeWidgetId; id?: HomeWidgetId } = {}) =>
    Effect.gen(function* () {
      const toolkit = yield* HomeWidgetToolkit;
      return yield* pageResult(toolkit.handle("t3_widget_list", input));
    }).pipe(Effect.provide(handlers));
};

type Note = MachineNotes["issues"][number];
const noteCursor = "notes notes";
const linkedCursor = "environment:laptop/notes notes";
const makeNote = (index: number): Note => ({
  key: `note-${index}`,
  displayKey: `note-${index}`,
  title: text,
  projectId,
  tracker: IssueTrackerKind.make("notes"),
  host: "notes",
  scope: "notes",
  url: `file:///notes/note-${index}.md`,
  state: { category: "open", name: "Open" },
  author: null,
  assignees: [],
  labels: [],
  updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(date) - index * 1000)),
  commentCount: 0,
  status: "open",
  comesBack: null,
  someday: false,
  flag: false,
  built: null,
  created: date,
  closedAt: null,
  repeatOf: null,
  startedByItself: false,
});

function machineNotes(
  cursorName: string,
  issues: ReadonlyArray<Note>,
  cursors: Readonly<Record<string, string>> = {},
  window = issues.length,
): MachineNotes {
  const marker = cursors[cursorName];
  const index =
    marker === undefined || marker === ""
      ? -1
      : issues.findIndex((note) => marker === `${note.updatedAt} ${note.key}`);
  if (marker !== undefined && marker !== "") expect(index).toBeGreaterThanOrEqual(0);
  const rows = issues.slice(index + 1, index + 1 + window);
  const leftOut = issues.length - index - 1 - rows.length;
  const last = rows.at(-1);
  return {
    cursorName,
    after: marker,
    issues: rows,
    nextCursors:
      leftOut > 0 && last !== undefined ? { [cursorName]: `${last.updatedAt} ${last.key}` } : {},
    errors: [],
    notSearched: [],
    leftOut,
    more: leftOut > 0,
  };
}

const cases = {
  chief_list: { later: "Promises are handled separately." },
  device_list: { later: "Device inventory is handled separately." },
  list_issues: { later: "Tracker scopes use their own cursors." },
  list_thread_issues: { later: "Thread issue links are handled separately." },
  list_thread_pull_requests: { later: "Thread pull request links are handled separately." },
  pull_request_list: { later: "Forge pages are handled separately." },
  t3_pending_request_list: { later: "Pending questions are handled separately." },
  t3_preview_list: { later: "Preview tabs are handled separately." },
  t3_project_list: { later: "Projects use their own cursor." },
  t3_queue_list: { later: "The message queue is handled separately." },
  t3_thread_list: { later: "It has its own byte budget." },
  t3_worktree_list: { later: "Worktrees are handled separately." },
  list_scheduled_tasks: () => {
    const tasks = Array.from({ length: rowCount }, (_, index) => makeTask(index));
    const failed = { ...tasks.at(-1)!, lastRunStatus: "failed" as const, title: "x".repeat(3100) };
    tasks.splice(-1, 1, failed);
    const blocked = { ...tasks[1]!, blockedByPolicy: "Outside the allowed hours" };
    tasks[1] = blocked;
    const list = scheduledList(tasks);
    return verifyPages(
      [failed, blocked, ...tasks.filter((task) => task !== failed && task !== blocked)].map(
        (task) => task.scheduledTaskId,
      ),
      (after?: ScheduledTaskId) =>
        Effect.gen(function* () {
          const answer = yield* list(after === undefined ? {} : { after });
          if (!("tasks" in answer)) throw new Error(JSON.stringify(answer));
          for (const row of answer.tasks) {
            expect(row).not.toHaveProperty("checkScript");
            expect(row.checkMode).toBe("decide");
          }
          if (after === undefined) expect(answer.tasks[0]?.title).toBe("x".repeat(200));
          return {
            ids: answer.tasks.map((task) => task.scheduledTaskId),
            marker: answer.tasks.at(-1)!.scheduledTaskId,
            answer,
          };
        }),
    );
  },
  t3_workflow: () => {
    const ordinary = Array.from({ length: rowCount - 1 }, (_, index) => makeRun(index));
    const paused = {
      ...makeRun(rowCount - 1, "paused"),
      title: "t".repeat(3100),
      detail: "d".repeat(3100),
      result: { long: "r".repeat(3100) },
    };
    const tagged = { ...ordinary[0]!, tags: ["tag".repeat(5_000)] };
    ordinary[0] = tagged;
    const list = workflowList([...ordinary, paused]);
    return verifyPages(
      [paused, ...ordinary].map((run) => run.runId),
      (before?: string) =>
        Effect.gen(function* () {
          const answer = yield* list(before === undefined ? {} : { before });
          if (!("runs" in answer) || answer.runs === undefined)
            throw new Error(JSON.stringify(answer));
          if (before === undefined) {
            expect(answer.runs[0]).toEqual({
              ...paused,
              title: "t".repeat(500),
              detail: "d".repeat(500),
              result: null,
            });
            expect(yield* list({ action: "read", runId: paused.runId })).toMatchObject({
              run: paused,
            });
            const { tags: _tags, ...taggedSummary } = tagged;
            expect(answer.runs[1]).toEqual(taggedSummary);
            expect(yield* list({ action: "read", runId: tagged.runId })).toMatchObject({
              run: tagged,
            });
          }
          return {
            ids: answer.runs.map((run) => run.runId),
            marker: answer.runs.at(-1)!.runId,
            answer,
          };
        }),
    );
  },
  t3_widget_list: () => {
    const widgets = Array.from({ length: rowCount }, (_, index) => makeWidget(index));
    const wide: HomeWidget = {
      ...widgets[0]!,
      elements: Array.from({ length: 12 }, () => ({
        type: "button",
        label: "Open",
        action: { type: "url", url: `https://example.com/${"x".repeat(1200)}` },
      })),
    };
    widgets[0] = wide;
    const list = widgetList(widgets);
    return verifyPages(
      widgets.map((widget) => widget.id),
      (after?: HomeWidgetId) =>
        Effect.gen(function* () {
          const answer = yield* list(after === undefined ? {} : { after });
          if (!("widgets" in answer)) throw new Error(JSON.stringify(answer));
          if (after === undefined) {
            expect(answer.widgets[0]).toEqual({ ...wide, elements: [], contentLeftOut: true });
            expect(yield* list({ id: wide.id })).toEqual({ widgets: [wide] });
          }
          return {
            ids: answer.widgets.map((widget) => widget.id),
            marker: answer.widgets.at(-1)!.id,
            answer,
          };
        }),
    );
  },
  list_notes: () => {
    const here = Array.from({ length: rowCount / 2 }, (_, index) => makeNote(index));
    const linked = Array.from({ length: rowCount / 2 }, (_, index) =>
      makeNote(index + here.length),
    );
    const twoMachines = verifyPages(
      [...here, ...linked].map((note) => note.key),
      (cursors?: Readonly<Record<string, string>>) =>
        Effect.sync(() => {
          const machines = [
            [noteCursor, here],
            [linkedCursor, linked],
          ] as const;
          const parts = machines.flatMap(([cursor, rows]) =>
            cursors === undefined || cursor in cursors
              ? [machineNotes(cursor, rows, cursors, 50)]
              : [],
          );
          const answer = notesAnswer(parts);
          if (cursors === undefined) {
            expect(Object.keys(answer.nextCursors).toSorted()).toEqual([linkedCursor, noteCursor]);
            const localNotes = answer.issues.filter((note) =>
              here.some((row) => row.key === note.key),
            );
            const linkedNotes = answer.issues.filter((note) =>
              linked.some((row) => row.key === note.key),
            );
            expect(localNotes.map((note) => note.key)).toEqual(
              here.slice(0, localNotes.length).map((note) => note.key),
            );
            expect(linkedNotes.map((note) => note.key)).toEqual(
              linked.slice(0, linkedNotes.length).map((note) => note.key),
            );
            expect(localNotes.length).toBeGreaterThan(0);
            expect(localNotes.length).toBe(linkedNotes.length);
          }
          expect(answer.issues.map((note) => note.updatedAt)).toEqual(
            answer.issues
              .map((note) => note.updatedAt)
              .toSorted()
              .reverse(),
          );
          return { ids: answer.issues.map((note) => note.key), marker: answer.nextCursors, answer };
        }),
      { globalOrder: false },
    );
    const machines = Array.from({ length: 25 }, (_, index) => ({
      cursor: `environment:machine-${index}/notes notes`,
      rows: [makeNote(index), makeNote(index + 25)],
    }));
    return twoMachines.pipe(
      Effect.andThen(
        verifyPages(
          machines.flatMap(({ rows }) => rows.map((row) => row.key)),
          (cursors?: Readonly<Record<string, string>>) =>
            Effect.sync(() => {
              const parts = machines.flatMap(({ cursor, rows }) =>
                cursors === undefined || cursor in cursors
                  ? [machineNotes(cursor, rows, cursors)]
                  : [],
              );
              const answer = notesAnswer(parts);
              return {
                ids: answer.issues.map((note) => note.key),
                marker: answer.nextCursors,
                answer,
              };
            }),
          { globalOrder: false },
        ),
      ),
    );
  },
};

it("names every tool whose list answer must be tracked", () => {
  const tools = [...T3_MCP_TOOL_NAMES].filter((name) => /(^|_)list(_|$)/.test(name));
  const expected = [...tools, "t3_workflow"];
  expect(expected.filter((name) => !Object.hasOwn(cases, name))).toEqual([]);
  expect(Object.keys(cases).toSorted()).toEqual(expected.toSorted());
});

it.effect.each(
  Object.entries(cases).flatMap(([name, entry]) =>
    typeof entry === "function" ? [{ name, run: entry }] : [],
  ),
)("$name fits the answer and pages through every row", ({ run }) => run());

it.effect("reads a whole scheduled task by id", () => {
  const task = { ...makeTask(0), prompt: "p".repeat(13_000), checkScript: "echo ready" };
  return scheduledList([task])({ scheduledTaskId: task.scheduledTaskId }).pipe(
    Effect.map((answer) => {
      expect(answer).toEqual({ tasks: [task] });
    }),
  );
});

it.effect("refuses an unknown scheduled task page marker", () =>
  scheduledList([makeTask(0)])({ after: ScheduledTaskId.make("missing") }).pipe(
    Effect.map((answer) => {
      expect(answer).toMatchObject({
        code: "invalid_request",
        message: "No listed task has that id. List again without `after`.",
      });
    }),
  ),
);

it.effect("refuses an unknown widget id", () =>
  widgetList([makeWidget(0)])({ id: HomeWidgetId.make("missing") }).pipe(
    Effect.map((answer) => {
      expect(answer).toMatchObject({
        code: "invalid_request",
        message: "No Home Screen widget has that id.",
      });
    }),
  ),
);

it.effect("refuses an unknown widget page marker", () =>
  widgetList([makeWidget(0)])({ after: HomeWidgetId.make("missing") }).pipe(
    Effect.map((answer) => {
      expect(answer).toMatchObject({
        code: "invalid_request",
        message: "No listed widget has that id. List again without `after`.",
      });
    }),
  ),
);

it.effect("counts workflow runs cut by the caller's row limit", () => {
  const runs = Array.from({ length: rowCount }, (_, index) => ({
    ...makeRun(index),
    title: `Review ${index}`,
    detail: null,
  }));
  return workflowList(runs)({ limit: 10 }).pipe(
    Effect.map((answer) => {
      expect(answer).toEqual({ runs: runs.slice(0, 10), leftOut: 290, more: true });
    }),
  );
});

it.effect("reaches an older ordinary run after more than 500 paused runs", () => {
  const paused = Array.from({ length: 501 }, (_, index) => makeRun(index, "paused"));
  const ordinary = makeRun(501);
  const list = workflowList([...paused, ordinary]);
  return verifyPages(
    [...paused, ordinary].map((run) => run.runId),
    (before?: string) =>
      Effect.gen(function* () {
        const answer = yield* list(before === undefined ? {} : { before });
        if (!("runs" in answer) || answer.runs === undefined)
          throw new Error(JSON.stringify(answer));
        if (before === undefined) {
          expect(answer.more).toBe(true);
          expect(answer).not.toHaveProperty("leftOut");
        }
        return {
          ids: answer.runs.map((run) => run.runId),
          marker: answer.runs.at(-1)!.runId,
          answer,
        };
      }),
    { countKnown: false },
  );
});

it("shortens a legacy oversized note and keeps the note after it", () => {
  const giant = { ...makeNote(0), title: "t".repeat(20_000), author: "a".repeat(600) };
  const next = makeNote(1);
  const answer = notesAnswer([machineNotes(noteCursor, [giant, next])]);
  expect(JSON.stringify(answer).length).toBeLessThanOrEqual(12_000);
  expect(answer).toEqual({
    issues: [{ ...giant, title: `${"t".repeat(199)}…`, author: `${"a".repeat(499)}…` }, next],
    nextCursors: {},
    errors: [],
    notSearched: [],
    leftOut: 0,
    more: false,
  });
});
