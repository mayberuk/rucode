import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import { RunId } from "@t3tools/contracts/baseSchemas";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { splitTitleStatus, watcherLabel } from "./rowLabels.logic";

const at = (minute: number, second = 0) =>
  `2026-12-22T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;

type Task = ReturnType<typeof presentThreadShell>["pendingBackgroundTasks"][number];

const task = (
  kind: "command" | "background_task" | "monitor" | "subagent",
  extra: { taskId?: string; awaited?: true } = { awaited: true },
): Task => ({ taskId: `${kind}-1`, kind, ...extra });

const pullRequest = (watchStartedAt?: string): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "acme/app",
  number: 7,
  url: "https://github.com/acme/app/pull/7",
  source: "created",
  linkedAt: at(0),
  snapshot: null,
  stack: null,
  ...(watchStartedAt === undefined
    ? {}
    : {
        watch: {
          startedAt: watchStartedAt,
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: watchStartedAt,
          remarkIds: [],
          conflicting: false,
          checksPending: true,
          wakes: 0,
        },
      }),
});

const completedRun = (completedAt: string | null) => ({
  runId: RunId.make("run-1"),
  status: "completed" as const,
  requestedAt: at(1),
  startedAt: at(1),
  completedAt,
  assistantMessageId: null,
});

const shell = (input: {
  tasks?: ReadonlyArray<Task>;
  pullRequests?: ReadonlyArray<ThreadPullRequestLink>;
  completedAt?: string | null;
  noRun?: true;
}) =>
  makeThreadFixture({
    pendingBackgroundTasks: input.tasks ?? [],
    pullRequests: input.pullRequests ?? [],
    latestRun: input.noRun
      ? null
      : completedRun(input.completedAt === undefined ? at(20) : input.completedAt),
  });

describe("watcherLabel", () => {
  it("times a pull request watch from the watch, also during an active run", () => {
    const running = makeThreadFixture({
      pullRequests: [pullRequest(), pullRequest(at(16))],
      pendingBackgroundTasks: [],
      latestRun: { ...completedRun(null), status: "running" },
    });
    expect(watcherLabel(running)).toEqual({ kind: "ci", startedAtMs: Date.parse(at(16)) });
  });

  const finished = (link: ThreadPullRequestLink): ThreadPullRequestLink => ({
    ...link,
    watch: { ...link.watch!, checksPending: false },
  });
  const unread = (
    link: ThreadPullRequestLink,
    checksAwaitedSince?: string,
  ): ThreadPullRequestLink => {
    const { checksPending: _, ...watch } = link.watch!;
    return { ...link, watch: { ...watch, ...(checksAwaitedSince && { checksAwaitedSince }) } };
  };
  const dismissed = (link: ThreadPullRequestLink): ThreadPullRequestLink => ({
    ...link,
    source: "stack-dismissed",
  });

  it.each([
    ["finished checks", finished(pullRequest(at(16)))],
    ["checks no read has found yet", unread(pullRequest(at(16)))],
    ["a dismissed link", dismissed(pullRequest(at(16)))],
  ])("gives no CI label for %s", (_, link) => {
    expect(watcherLabel(shell({ pullRequests: [link] }))).toBeNull();
    expect(watcherLabel(shell({ pullRequests: [link], tasks: [task("command")] }))).toEqual({
      kind: "shell",
      startedAtMs: Date.parse(at(20)),
    });
  });

  it("times CI from the watch whose checks are still running", () => {
    const thread = shell({
      pullRequests: [finished(pullRequest(at(10))), pullRequest(at(16))],
    });
    expect(watcherLabel(thread)).toEqual({ kind: "ci", startedAtMs: Date.parse(at(16)) });
  });

  it("times CI while it waits for a new head's checks to appear", () => {
    const thread = shell({ pullRequests: [unread(pullRequest(at(16)), at(17))] });
    expect(watcherLabel(thread)).toEqual({ kind: "ci", startedAtMs: Date.parse(at(16)) });
  });

  it("puts the pull request watch before an awaited shell", () => {
    const thread = shell({ tasks: [task("command")], pullRequests: [pullRequest(at(16))] });
    expect(watcherLabel(thread)).toEqual({ kind: "ci", startedAtMs: Date.parse(at(16)) });
  });

  it.each([
    ["an awaited command", [task("command")], "shell"],
    ["an awaited background task", [task("background_task")], "shell"],
    ["an awaited monitor", [task("monitor")], "watch"],
    ["a monitor ahead of a command", [task("monitor"), task("command")], "watch"],
    ["a command ahead of a monitor", [task("command"), task("monitor")], "shell"],
    ["a subagent ahead of a command", [task("subagent"), task("command")], "shell"],
    ["an unawaited command ahead of a monitor", [task("command", {}), task("monitor")], "watch"],
  ] as const)("times %s from the latest run's completion", (_, tasks, kind) => {
    expect(watcherLabel(shell({ tasks }))).toEqual({ kind, startedAtMs: Date.parse(at(20)) });
  });

  it.each([
    ["no watch and no task", shell({})],
    ["a pull request that is not watched", shell({ pullRequests: [pullRequest()] })],
    ["a command nobody awaits", shell({ tasks: [task("command", {})] })],
    ["a monitor nobody awaits", shell({ tasks: [task("monitor", {})] })],
    ["a subagent", shell({ tasks: [task("subagent")] })],
    [
      "the pending-list entry of a watch that is gone",
      shell({
        tasks: [
          task("monitor", { taskId: "pull-request-watch:github.com/acme/app#7", awaited: true }),
        ],
      }),
    ],
  ])("gives no label for %s", (_, thread) => {
    expect(watcherLabel(thread)).toBeNull();
  });

  it.each([
    ["no run", shell({ tasks: [task("command")], noRun: true }), "shell"],
    ["an uncompleted run", shell({ tasks: [task("monitor")], completedAt: null }), "watch"],
  ] as const)("gives the kind without a start time for %s", (_, thread, kind) => {
    expect(watcherLabel(thread)).toEqual({ kind, startedAtMs: null });
  });
});

describe("splitTitleStatus", () => {
  it.each([
    ["(blocked) Fix login", "blocked", "Fix login"],
    ["(waiting on review)   Ship it", "waiting on review", "Ship it"],
    ["(done) (again) Fix login", "done", "(again) Fix login"],
  ])("splits %j", (input, status, title) => {
    expect(splitTitleStatus(input)).toEqual({ status, title });
  });

  it.each([
    "(blocked)",
    "(blocked) ",
    "(blocked)Fix login",
    "() Fix login",
    "( ) Fix login",
    "Fix login (blocked)",
    "Fix login",
  ])("leaves %j unchanged", (input) => {
    expect(splitTitleStatus(input)).toEqual({ status: null, title: input });
  });
});
