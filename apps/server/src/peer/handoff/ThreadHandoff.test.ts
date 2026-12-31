import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  NodeId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { linkOriginIsFenced } from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import type { TaskFolder } from "@t3tools/contracts/workspaceFolders";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import type { CapturedTurn } from "../../../testkit/CapturingCodexAdapter.ts";
import {
  makeThreadHandoffHarness,
  movedNews,
  type Environment,
  type EnvironmentOptions,
} from "../../../testkit/ThreadHandoffHarness.ts";
import { addNews } from "../../orchestration-v2/ThreadNewsStore.ts";

const {
  book,
  boot,
  box,
  choose,
  createThread,
  custom,
  flakyThreadsOn,
  git,
  idle,
  laptop,
  layerTestHost,
  link,
  makeEnvironment,
  makeRepos,
  modelSelection,
  personal,
  projectAt,
  restartBoth,
  seedThread,
  sendTo,
  stamp,
  statusOf,
  threadId,
  until,
  work,
  workOnLaptop,
} = makeThreadHandoffHarness();

it.live.each([
  { lost: 0, checkoutRemoved: false },
  { lost: 2, checkoutRemoved: false },
  { lost: 2, checkoutRemoved: true },
])(
  "a thread moves with its conversation and work after $lost lost import replies (checkout removed: $checkoutRemoved)",
  ({ lost, checkoutRemoved }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: boxTurns });
        const dropped = yield* Ref.make(lost);
        const a = yield* makeEnvironment(laptop, {
          root,
          repo: laptopRepo,
          captured: laptopTurns,
          lostImportReplies: dropped,
        });
        yield* link(a, b, "full-access");
        yield* seedThread(a, laptopRepo);

        yield* addNews(a.sql, threadId, [], movedNews(true));

        // The thread's work on the laptop: an unpushed commit, then uncommitted edits.
        yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 2;\n",
        );
        yield* git(laptopRepo, ["commit", "--quiet", "-am", "unpushed fix"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 3;\n",
        );
        yield* fileSystem.writeFileString(path.join(laptopRepo, "notes.md"), "# findings\n");

        expect((yield* a.handoff.options(threadId)).options).toEqual([
          {
            environmentId: box.environmentId,
            label: "Box",
            projectId: "project:box",
            reason: null,
          },
        ]);
        const start = a.handoff.start({ threadId, environmentId: box.environmentId });
        if (lost > 0) {
          yield* Effect.flip(start);
          const before = yield* a.orchestrator.getThreadProjection(threadId);
          expect(before.thread.handoff?.state).toBe("departing");
          if (checkoutRemoved) {
            expect((yield* b.orchestrator.getShellSnapshot()).threads).toHaveLength(1);
            yield* fileSystem.remove(laptopRepo, { recursive: true });
          }
          yield* a.handoff.settle(threadId);
        } else {
          yield* start;
        }
        const source = yield* a.orchestrator.getThreadProjection(threadId);
        const moved = source.thread.handoff;
        expect(moved?.state).toBe("departed");
        if (moved?.state !== "departed") return;

        const rows =
          yield* b.sql`SELECT happening_key,state,uncertain FROM thread_news WHERE thread_id=${moved.threadId} ORDER BY happening_key`;
        expect(rows).toEqual([
          { happening_key: "comment-1", state: "told", uncertain: 0 },
          { happening_key: "comment-7", state: "waiting", uncertain: 1 },
        ]);
        expect(yield* a.sql`SELECT 1 FROM thread_news WHERE thread_id=${threadId}`).toHaveLength(0);

        // On the box: the thread, its history, its first run with that context.
        const there = yield* idle(b.orchestrator, moved.threadId);
        expect(there.thread.historyOrigin).toBe("v1_import");
        expect(there.messages.some((message) => message.text.includes("LAPTOP_QUESTION"))).toBe(
          true,
        );
        const [firstTurn] = yield* Ref.get(boxTurns);
        expect(firstTurn?.text).toContain("LAPTOP_QUESTION");
        expect(firstTurn?.text).toContain("Continue where it left off.");
        // ...in a new worktree on the branch, with the commit and the edits.
        const worktree = there.thread.worktreePath!;
        expect(there.thread.branch).toBe("fix/login");
        expect((yield* git(worktree, ["log", "-1", "--format=%s"])).trim()).toBe("unpushed fix");
        expect(yield* fileSystem.readFileString(path.join(worktree, "app.ts"))).toBe(
          "export const version = 3;\n",
        );
        expect(yield* fileSystem.readFileString(path.join(worktree, "notes.md"))).toBe(
          "# findings\n",
        );

        // On the laptop: read-only, pointing at the box.
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "departed", threadId: moved.threadId });
        const refused = yield* a.orchestrator
          .dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:send:after-move"),
            threadId,
            messageId: MessageId.make("message:after-move"),
            text: "Still here?",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(Effect.flip);
        expect(refused.message).toBe("This thread moved to Box. Continue it there.");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread whose subagents were stopped moves with their task and their work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured: turns,
        holdTurn: Queue.take(releases),
      });
      yield* link(a, b, "full-access");
      const seeding = yield* seedThread(a, laptopRepo).pipe(Effect.forkScoped);
      const asked = (yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      )).runs.at(-1)!;
      yield* a.orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("command:delegate:laptop-login"),
        parentThreadId: threadId,
        parentRunId: asked.id,
        parentNodeId: asked.rootNodeId!,
        task: "SUBAGENT_TASK: bisect the flake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      // The thread's own turn ends; its subagent is still at work.
      yield* Queue.offer(releases, undefined);
      yield* Fiber.join(seeding);
      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("subagents are still working");

      // Dispose before stopping so the completion cannot wake the parent during the move.
      const [task] = (yield* a.orchestrator.getThreadProjection(threadId)).subagents;
      yield* a.orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("command:delegate:laptop-login:dispose"),
        parentThreadId: threadId,
        taskId: task!.id,
      });
      yield* a.threads.stopDelegatedTasks({
        threadId,
        commandId: CommandId.make("command:delegate:laptop-login:stop"),
      });
      // The subagent worked in a checkout of its own, and left a file there.
      const child = task!.childThreadId!;
      const own = path.join(root, "laptop-subagent");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "sub/bisect", own]);
      // Only the subagent branch uses LFS.
      yield* fileSystem.writeFileString(
        path.join(own, "asset.bin"),
        `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 123\n`,
      );
      yield* git(own, ["add", "asset.bin"]);
      yield* git(own, ["commit", "--quiet", "-m", "Add LFS asset"]);
      yield* git(own, ["push", "--quiet", "--no-verify", "origin", "HEAD"]);
      yield* fileSystem.writeFileString(path.join(own, "bisect.md"), "# first bad commit\n");
      yield* a.orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:delegate:laptop-login:checkout"),
        threadId: child,
        branch: "sub/bisect",
        worktreePath: own,
      });
      const [stopped] = (yield* until(a.orchestrator, threadId, (projection) =>
        ["cancelled", "interrupted"].includes(projection.subagents[0]?.status ?? ""),
      )).subagents;
      // The newest result alone exceeds one report chunk. Older reports exhaust both budgets.
      const newest = "結果".repeat(3900) + " NEWEST_RESULT";
      yield* a.sink.write({
        events: [
          {
            type: "message.updated",
            threadId,
            runId: asked.id,
            id: EventId.make("event:laptop:answer"),
            occurredAt: stopped!.updatedAt,
            payload: {
              id: MessageId.make("message:laptop:answer"),
              threadId,
              runId: asked.id,
              nodeId: asked.rootNodeId,
              role: "assistant",
              text: "LAPTOP_ANSWER: retry race. " + "trace ".repeat(1000),
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: stopped!.updatedAt,
              updatedAt: stopped!.updatedAt,
            },
          },
          {
            type: "subagent.updated",
            threadId,
            id: EventId.make("event:report:latest"),
            occurredAt: stopped!.updatedAt,
            payload: { ...stopped!, startedAt: stopped!.updatedAt, result: newest },
          },
          ...Array.from({ length: 21 }, (_, index) => ({
            type: "subagent.updated" as const,
            threadId,
            id: EventId.make(`event:report:${index}`),
            occurredAt: stopped!.updatedAt,
            payload: {
              ...stopped!,
              id: NodeId.make(`node:report:${index}`),
              childThreadId: null,
              startedAt: null,
              origin: "provider_native" as const,
              status: "completed" as const,
              prompt: `Check log ${index} for retries`,
              result: `LOG_RESULT ${index} found retries ` + "x".repeat(7900),
            },
          })),
        ],
      });
      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("the thread did not move");
      const there = yield* idle(b.orchestrator, moved.threadId);
      const reports = there.messages.find((message) =>
        message.text.includes("Task: SUBAGENT_TASK: bisect the flake"),
      );
      expect(reports?.role).toBe("assistant");
      expect(reports?.text).toContain("(interrupted)");
      const branch = `t3code/moved/${moved.handoffId.slice(0, 8)}/1-sub-bisect`;
      expect(there.thread.movedSubagentBranches).toEqual([branch]);
      const first = (yield* Ref.get(turns)).find((turn) => turn.threadId === moved.threadId);
      expect(first?.text).toContain(`${branch} (Git LFS pointers)`);
      expect(first?.text).toContain("LFS endpoint already trusted on this machine");
      expect(first?.text).toContain("LOG_RESULT");
      expect(first?.text).toContain("SUBAGENT_TASK");
      expect(first?.text).toContain("NEWEST_RESULT");
      expect(first?.text).toContain("LAPTOP_QUESTION");
      expect(first?.text).toContain("LAPTOP_ANSWER");
      const summary = there.contextHandoffs[0]?.summaryText;
      expect(summary).toContain("LAPTOP_QUESTION");
      expect(summary).toContain("LAPTOP_ANSWER");
      const history = there.messages.map((message) => message.text).join("\n");
      expect(history).toContain("Check log 0 for retries");
      expect(history).toContain("LOG_RESULT 0 found retries");
      expect(reports?.text).toContain(`here as the branch ${branch}, whose last commit holds`);
      expect((yield* git(boxRepo, ["show", `${branch}:bisect.md`])).trim()).toBe(
        "# first bad commit",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("moves only this No project folder and resumes once after a lost reply", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-scratch-handoff-" });
      const scratch = path.join(root, "laptop-state", "scratch");
      const folder = path.join(scratch, "login");
      yield* fs.makeDirectory(path.join(folder, "results"), { recursive: true });
      yield* fs.writeFileString(path.join(folder, "results", "notes.md"), "# findings");
      yield* fs.writeFileString(path.join(folder, ".gitignore"), "private.txt");
      yield* fs.writeFileString(path.join(folder, "private.txt"), "private");
      yield* fs.writeFileString(path.join(scratch, "other-thread.txt"), "other");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const boxState = path.join(root, "box-state");
      const b = yield* makeEnvironment(box, { root, repo: root, captured: turns, projects: [] });
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: path.join(root, "laptop"),
        captured: turns,
        lostImportReplies: yield* Ref.make(2),
        projects: [projectAt("project:laptop", scratch)],
      });
      yield* seedThread(a, folder);
      // Link and move needs the transfer kind before the first machine is linked.
      expect(yield* a.handoff.options(threadId)).toEqual({ scratch: true, options: [] });
      const checkout = path.join(scratch, "checkout");
      yield* fs.makeDirectory(checkout);
      yield* git(checkout, ["init", "--quiet", "--initial-branch=main"]);
      yield* git(checkout, ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
      const checkoutId = ThreadId.make("thread:checkout");
      yield* createThread(a, checkout, checkoutId);
      expect((yield* a.handoff.options(checkoutId)).scratch).toBe(false);
      yield* link(a, b, "auto");
      expect((yield* a.handoff.options(threadId)).options).toEqual([
        { environmentId: box.environmentId, label: "Box", projectId: null, reason: null },
      ]);
      const hardlink = path.join(folder, "hardlink");
      yield* fs.link(path.join(folder, "results", "notes.md"), hardlink);
      const refused = yield* Effect.flip(
        a.handoff.start({ threadId, environmentId: box.environmentId }),
      );
      expect(refused.reason).toBe("refused");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "failed",
      );
      yield* fs.remove(hardlink);
      yield* Effect.flip(a.handoff.start({ threadId, environmentId: box.environmentId }));
      yield* fs.remove(folder, { recursive: true });
      yield* a.handoff.settle(threadId);
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(moved?.state).toBe("departed");
      if (moved?.state !== "departed") return;
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(there.thread.runtimeMode).toBe("auto");
      expect(there.messages.some((message) => message.text.includes("LAPTOP_QUESTION"))).toBe(true);
      const cwd = there.thread.worktreePath!;
      const destination = path.join(boxState, "scratch");
      expect(path.dirname(cwd)).toBe(destination);
      expect(yield* fs.readDirectory(destination)).toEqual([path.basename(cwd)]);
      expect(yield* fs.readFileString(path.join(cwd, "results", "notes.md"))).toBe("# findings");
      expect(yield* fs.exists(path.join(cwd, "private.txt"))).toBe(false);
      expect(yield* fs.exists(path.join(cwd, "other-thread.txt"))).toBe(false);
      expect(there.runs).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread outside git does not arrive without its files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
      const laptopFolder = path.join(root, "laptop-scratch");
      const boxFolder = path.join(root, "box-scratch");
      yield* fileSystem.makeDirectory(laptopFolder);
      yield* fileSystem.makeDirectory(boxFolder);
      yield* fileSystem.writeFileString(path.join(laptopFolder, "notes.md"), "# findings\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxFolder, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopFolder, captured: turns });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopFolder);

      // The picker offers no destination it would refuse once accepted.
      expect((yield* a.handoff.options(threadId)).options).toEqual([
        {
          environmentId: box.environmentId,
          label: "Box",
          projectId: null,
          reason: "This thread's folder is not a Git repository with a commit, so it cannot move.",
        },
      ]);
      const started = yield* Effect.result(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      // Either the move is refused, or the thread arrives with the folder's files.
      if (moved?.state !== "departed") {
        expect(started._tag).toBe("Failure");
        return;
      }
      const there = yield* idle(b.orchestrator, moved.threadId);
      const cwd = there.thread.worktreePath ?? boxFolder;
      expect(yield* fileSystem.exists(path.join(cwd, "notes.md"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** A second repository each side's project tracks beside its root, cloned from one origin. */
const makeLib = (root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const libOrigin = path.join(root, "lib-origin.git");
    const libSeed = path.join(root, "lib-seed");
    const laptopLib = path.join(root, "laptop-lib");
    const boxLib = path.join(root, "box-lib");
    yield* fileSystem.makeDirectory(libSeed);
    yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", libOrigin]);
    yield* git(libSeed, ["init", "--quiet", "--initial-branch=main"]);
    yield* fileSystem.writeFileString(path.join(libSeed, "lib.ts"), "export const lib = 1;\n");
    yield* git(libSeed, ["add", "."]);
    yield* git(libSeed, ["commit", "--quiet", "-m", "start"]);
    yield* git(libSeed, ["push", "--quiet", libOrigin, "main"]);
    yield* git(root, ["clone", "--quiet", libOrigin, laptopLib]);
    yield* git(root, ["clone", "--quiet", libOrigin, boxLib]);
    return { laptopLib, boxLib };
  });

const trackLib = (project: Project, lib: string): Project => ({
  ...project,
  trackedFolders: [{ path: lib, name: "lib" }],
});

it.live("a thread does not arrive without the edits in its project's tracked repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const { laptopLib, boxLib } = yield* makeLib(root);

      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, {
        root,
        repo: boxRepo,
        captured: turns,
        projects: [trackLib(projectAt("project:box", boxRepo), boxLib)],
      });
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured: turns,
        projects: [trackLib(projectAt("project:laptop", laptopRepo), laptopLib)],
      });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* fileSystem.writeFileString(
        path.join(laptopLib, "lib.ts"),
        "export const lib = 'SIBLING_EDIT';\n",
      );

      const started = yield* Effect.result(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      // Either the move is refused, or the sibling's edit reaches a checkout on the box.
      if (moved?.state !== "departed") {
        expect(started._tag).toBe("Failure");
        return;
      }
      const boxFiles = yield* fileSystem.readDirectory(root, { recursive: true });
      const carried = yield* Effect.forEach(
        boxFiles.filter(
          (file) => file.endsWith("lib.ts") && !file.startsWith("laptop") && !file.includes(".git"),
        ),
        (file) => fileSystem.readFileString(path.join(root, file)),
      );
      expect(carried.some((text) => text.includes("SIBLING_EDIT"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a worktree thread is held to its own task folder's repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const { laptopLib, boxLib } = yield* makeLib(root);
      // The thread's task folder: a worktree of the project folder and one of the tracked lib.
      const taskRoot = path.join(root, "task");
      const taskApp = path.join(taskRoot, "app");
      const taskLib = path.join(taskRoot, "lib");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "t3/task", taskApp]);
      yield* git(laptopLib, ["worktree", "add", "--quiet", "-b", "t3/task", taskLib]);
      const taskFolder: TaskFolder = {
        root: taskRoot,
        projectId: ProjectId.make("project:laptop"),
        projectRoot: laptopRepo,
        anchor: root,
        projectPath: taskApp,
        projectIsWorktree: true,
        repositories: [{ repositoryPath: laptopLib, worktreePath: taskLib, name: "lib" }],
      };

      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, {
        root,
        repo: boxRepo,
        captured: turns,
        projects: [trackLib(projectAt("project:box", boxRepo), boxLib)],
      });
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured: turns,
        projects: [trackLib(projectAt("project:laptop", laptopRepo), laptopLib)],
        taskFolder,
      });
      yield* link(a, b, "full-access");
      yield* seedThread(a, taskApp);
      // Someone else's work in the lib's own checkout is not this thread's to carry.
      yield* fileSystem.writeFileString(path.join(laptopLib, "notes.md"), "unrelated\n");
      yield* fileSystem.writeFileString(
        path.join(taskLib, "lib.ts"),
        "export const lib = 'SIBLING_EDIT';\n",
      );
      const move = a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
      });

      const refused = yield* Effect.flip(move);
      expect(refused.message).toContain("Tracked repository lib has uncommitted changes");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).not.toBe(
        "departed",
      );

      // A stash is saved work, not a change left in the working tree.
      yield* git(taskLib, ["config", "status.showStash", "true"]);
      yield* git(taskLib, ["stash", "push", "--quiet"]);
      yield* move;
      const departed = yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
      expect(departed.thread.handoff?.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved over a limited link stays fenced until its user there adopts it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "auto");
      yield* seedThread(a, laptopRepo);
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      const origin = b.orchestrator
        .getThreadProjection(moved.threadId)
        .pipe(Effect.map((projection) => projection.thread.linkOrigin));
      // The box cannot tell that a person accepted the move, so the link's fence holds.
      const arrived = yield* origin;
      // The thread ran in full access on the laptop; here it gets the most its link allows.
      expect((yield* b.orchestrator.getThreadProjection(moved.threadId)).thread.runtimeMode).toBe(
        "auto",
      );
      expect(arrived?.access).toBe("auto");
      expect(arrived !== undefined && linkOriginIsFenced(arrived)).toBe(true);

      const adopt = b.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt"),
        threadId: moved.threadId,
      });
      yield* adopt;
      const adopted = yield* origin;
      expect(adopted).toMatchObject({ access: "auto", adopted: true });
      expect(adopted !== undefined && linkOriginIsFenced(adopted)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread still held to a limited link cannot be moved on until it is adopted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      // The link onward is broader than the one this thread came in over.
      yield* link(a, b, "full-access");
      yield* a.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:create:fenced"),
        threadId,
        projectId: ProjectId.make("project:laptop"),
        title: "Came over a limited link",
        modelSelection,
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: laptopRepo,
        linkOrigin: { sessionId: "session-elsewhere", label: "Elsewhere", access: "auto" },
      });

      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("limited link");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();

      yield* a.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt:fenced"),
        threadId,
      });
      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      expect(moved.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** The laptop's thread commits on fix/login, and the box has its own commit on that branch. */
const divergeFixLogin = (laptopRepo: string, boxRepo: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
    yield* fileSystem.writeFileString(
      path.join(laptopRepo, "app.ts"),
      "export const version = 2;\n",
    );
    yield* git(laptopRepo, ["commit", "--quiet", "-am", "laptop fix"]);
    yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
    yield* fileSystem.writeFileString(path.join(boxRepo, "box.ts"), "export const b = 1;\n");
    yield* git(boxRepo, ["add", "."]);
    yield* git(boxRepo, ["commit", "--quiet", "-m", "box fix"]);
    yield* git(boxRepo, ["checkout", "--quiet", "main"]);
  });

it.live("a move onto a box whose branch moved on continues on a fresh branch there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* divergeFixLogin(laptopRepo, boxRepo);
      const laptopTip = yield* git(laptopRepo, ["rev-parse", "HEAD"]);
      const boxFix = yield* git(boxRepo, ["rev-parse", "fix/login"]);

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      const there = (yield* b.orchestrator.getThreadProjection(moved.threadId)).thread;
      expect(there.branch).toMatch(/^fix\/login-.{8}$/);
      expect(yield* git(there.worktreePath ?? "", ["rev-parse", "HEAD"])).toBe(laptopTip);
      // The box's own branch keeps its commit.
      expect(yield* git(boxRepo, ["rev-parse", "fix/login"])).toBe(boxFix);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  {
    choice: { _tag: "picked", accountKey: work, spendKept: true },
    expected: { _tag: "picked", accountKey: work, spendKept: true },
  },
  {
    choice: { _tag: "pinned", accountKey: work, inheritedFrom: ThreadId.make("parent") },
    expected: { _tag: "pinned", accountKey: work },
  },
] as const)(
  "sends the $choice._tag account and saved permission without a local parent",
  ({ choice, expected }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured, book });
        const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured, book });
        yield* link(a, b, "full-access");
        yield* seedThread(a, laptopRepo);
        yield* choose(a, choice);
        const before = (yield* a.orchestrator.getThreadProjection(threadId)).thread;
        expect(before.acceptedCrossings).toHaveLength(1);
        const move = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
        if (move.state !== "departed") throw new Error("Move did not land");
        const { thread } = yield* idle(b.orchestrator, move.threadId);
        expect(thread.accountPool).toEqual({ poolId: custom, from: "thread" });
        expect(thread.accountChoice).toEqual(expected);
        expect(thread.acceptedCrossings).toEqual(before.acceptedCrossings);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move follows the replacement of the thread's recorded pool", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const replaced = {
        ...book,
        pools: book.pools.map((pool) =>
          pool.id === custom
            ? { ...pool, existence: { stamp, removed: true, replacedBy: personal } }
            : pool,
        ),
      };
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured,
        book: replaced,
      });
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured, book: replaced });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* choose(a, { _tag: "automatic" });
      const move = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (move.state !== "departed") throw new Error("Move did not land");
      const { thread } = yield* idle(b.orchestrator, move.threadId);
      expect(thread.accountPool).toEqual({ poolId: personal, from: "thread" });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a first move whose reply is lost, then two restarts, leaves only the moved thread writable",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const laptopReplies = yield* Ref.make(0);
        const laptopOptions: EnvironmentOptions = {
          book,
          root,
          repo: laptopRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
          lostImportReplies: laptopReplies,
        };
        const boxOptions: EnvironmentOptions = {
          book,
          root,
          repo: boxRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
        };
        const a = yield* boot(laptop, laptopOptions);
        const b = yield* boot(box, boxOptions);
        yield* link(a.environment, b.environment, "full-access");
        yield* link(b.environment, a.environment, "full-access");
        yield* seedThread(a.environment, laptopRepo);
        yield* workOnLaptop(laptopRepo);

        yield* choose(a.environment, { _tag: "pinned", accountKey: work });
        yield* Ref.set(laptopReplies, 2);
        yield* Effect.flip(
          a.environment.handoff.start({
            threadId,
            environmentId: box.environmentId,
            projectId: ProjectId.make("project:box"),
          }),
        );
        const cut = yield* a.environment.orchestrator.getThreadProjection(threadId);
        expect(cut.thread.handoff).toMatchObject({ state: "departing", confirmingImport: true });
        const arrived = yield* flakyThreadsOn(b.environment);
        expect(arrived).toHaveLength(1);
        const boxThreadId = arrived[0]!;
        const imported = yield* idle(b.environment.orchestrator, boxThreadId);
        expect(imported.thread.accountChoice).toEqual({ _tag: "pinned", accountKey: work });
        const deleted = {
          ...book,
          pools: book.pools.map((pool) =>
            pool.id === custom
              ? {
                  ...pool,
                  existence: { removed: true, replacedBy: personal, stamp: { ...stamp, at: 2 } },
                }
              : pool,
          ),
        };

        const [a2, b2] = yield* restartBoth([
          {
            server: a,
            descriptor: laptop,
            options: { ...laptopOptions, book: deleted, lostImportReplies: undefined },
          },
          { server: b, descriptor: box, options: { ...boxOptions, book: deleted } },
        ]);
        const laptopEnv = a2!.environment;
        const boxEnv = b2!.environment;
        const settled = yield* until(
          laptopEnv.orchestrator,
          threadId,
          ({ thread }) => thread.handoff?.state === "departed",
        );
        expect(settled.thread.handoff).toMatchObject({ state: "departed", threadId: boxThreadId });

        // Only the box's thread takes messages, and the retry made no second copy there.
        yield* sendTo(boxEnv, boxThreadId, "BOX_AGAIN: carry on.");
        const refused = yield* Effect.flip(sendTo(laptopEnv, threadId, "Still here?"));
        expect(refused.message).toBe("This thread moved to Box. Continue it there.");
        expect(yield* flakyThreadsOn(boxEnv)).toEqual([boxThreadId]);

        const worktree = (yield* boxEnv.orchestrator.getThreadProjection(boxThreadId)).thread
          .worktreePath!;
        expect((yield* git(worktree, ["log", "-1", "--format=%s"])).trim()).toBe("unpushed fix");
        expect(yield* statusOf(worktree)).toEqual([" M app.ts", "?? notes.md"]);
        expect(
          yield* fileSystem.readFileString(path.join(worktree, ".claude", "plans", "x.md")),
        ).toBe("# the plan\n");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

/** A nested repository at `relative` with one commit; returns that commit. */
const nestedRepository = (checkout: string, relative: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(checkout, relative);
    yield* fileSystem.makeDirectory(directory, { recursive: true });
    yield* git(directory, ["init", "--quiet", "--initial-branch=main"]);
    yield* fileSystem.writeFileString(path.join(directory, "README.md"), `# ${relative}\n`);
    yield* git(directory, ["add", "."]);
    yield* git(directory, ["commit", "--quiet", "-m", "nested start"]);
    return (yield* git(directory, ["rev-parse", "HEAD"])).trim();
  });

const shellOf = (environment: Environment, id: ThreadId) =>
  environment.orchestrator
    .getShellSnapshot()
    .pipe(Effect.map((snapshot) => snapshot.threads.find((shell) => shell.id === id)));

it.live(
  "a move leaves nested repositories on the laptop and names them, and the return stays in place",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const a = yield* boot(laptop, {
          root,
          repo: laptopRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
        });
        const b = yield* boot(box, {
          root,
          repo: boxRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
        });
        yield* link(a.environment, b.environment, "full-access");
        yield* link(b.environment, a.environment, "full-access");
        yield* seedThread(a.environment, laptopRepo);
        yield* workOnLaptop(laptopRepo);
        const vendorHead = yield* nestedRepository(laptopRepo, "vendor/lib");
        const runbooksHead = yield* nestedRepository(laptopRepo, ".claude/docs/runbooks");

        const moved = yield* a.environment.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        });
        if (moved.state !== "departed") return yield* Effect.die("not departed");
        const boxThreadId = moved.threadId;
        const there = yield* idle(b.environment.orchestrator, boxThreadId);

        expect((yield* shellOf(b.environment, boxThreadId))?.handoffLeftOut).toEqual({
          paths: [".claude/docs/runbooks", "vendor/lib"],
          total: 2,
        });
        const worktree = there.thread.worktreePath!;
        for (const left of ["vendor/lib", ".claude/docs/runbooks"]) {
          expect(yield* fileSystem.exists(path.join(worktree, left))).toBe(false);
        }
        expect(
          yield* fileSystem.readFileString(path.join(worktree, ".claude", "plans", "x.md")),
        ).toBe("# the plan\n");
        expect(
          (yield* git(path.join(laptopRepo, "vendor/lib"), ["rev-parse", "HEAD"])).trim(),
        ).toBe(vendorHead);
        expect(
          (yield* git(path.join(laptopRepo, ".claude/docs/runbooks"), [
            "rev-parse",
            "HEAD",
          ])).trim(),
        ).toBe(runbooksHead);

        yield* b.environment.handoff.start({
          threadId: boxThreadId,
          environmentId: laptop.environmentId,
          projectId: ProjectId.make("project:laptop"),
        });
        yield* until(
          a.environment.orchestrator,
          threadId,
          ({ thread, runs }) =>
            thread.handoff === undefined &&
            runs.length === 2 &&
            runs.every((run) => run.status === "completed"),
        );
        expect(yield* flakyThreadsOn(a.environment)).toEqual([threadId]);
        expect((yield* shellOf(a.environment, threadId))?.handoffLeftOut).toBeUndefined();
        expect(yield* statusOf(laptopRepo)).toEqual([" M app.ts", "?? notes.md", "?? vendor/lib/"]);
        expect(
          (yield* git(path.join(laptopRepo, "vendor/lib"), ["rev-parse", "HEAD"])).trim(),
        ).toBe(vendorHead);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move with nothing left out leaves the moved thread without a left-out list", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const a = yield* boot(laptop, {
        root,
        repo: laptopRepo,
        captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
      });
      const b = yield* boot(box, {
        root,
        repo: boxRepo,
        captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
      });
      yield* link(a.environment, b.environment, "full-access");
      yield* link(b.environment, a.environment, "full-access");
      yield* seedThread(a.environment, laptopRepo);
      yield* workOnLaptop(laptopRepo);

      const moved = yield* a.environment.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
      });
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      yield* idle(b.environment.orchestrator, moved.threadId);
      const shell = yield* shellOf(b.environment, moved.threadId);
      expect(shell).toBeDefined();
      expect(shell?.handoffLeftOut).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);
