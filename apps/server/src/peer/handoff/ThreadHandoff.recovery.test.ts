import { expect, it } from "@effect/vitest";
import { AccountKey } from "@t3tools/contracts/accounts";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import type { CapturedTurn } from "../../../testkit/CapturingCodexAdapter.ts";
import {
  makeThreadHandoffHarness,
  movedNews,
  type Environment,
} from "../../../testkit/ThreadHandoffHarness.ts";
import { addNews } from "../../orchestration-v2/ThreadNewsStore.ts";
import { descriptorOf } from "../PeerLinks.testkit.ts";

const {
  book,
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
  login,
  makeEnvironment,
  makeRepos,
  personal,
  seedThread,
  threadId,
  until,
  work,
} = makeThreadHandoffHarness();

it.live("finishes the original thread move after disconnecting during packaging", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const packaging = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured: turns,
        pauseFirstPack: Deferred.succeed(packaging, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
        ),
      });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);

      const request = yield* a.handoff
        .start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(packaging);
      const source = yield* a.orchestrator.getThreadProjection(threadId);
      // A WebSocket disconnect interrupts its outstanding request.
      const disconnect = yield* Fiber.interrupt(request).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(disconnect);

      const after = yield* until(
        a.orchestrator,
        threadId,
        ({ thread }) => thread.handoff?.state === "departed",
      );
      expect(after.thread.handoff?.handoffId).toBe(source.thread.handoff?.handoffId);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { group: false, waiting: false },
  { group: true, waiting: false },
  { group: true, waiting: true },
])("an older importer refuses news, group $group and pending $waiting", ({ group, waiting }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured,
        book,
        lostImportReplies: yield* Ref.make(0),
        firstImportFailure: new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Invalid parameters for tool 't3_thread_import': Unknown argument${group ? 's "group", "news"' : ' "news"'}. Accepted arguments: source.`,
        }),
      });
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured, book });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* choose(a, { _tag: "automatic" });
      if (group) {
        const { thread } = yield* a.orchestrator.getThreadProjection(threadId);
        yield* a.sink.write({
          events: [
            {
              type: "thread.metadata-updated",
              id: EventId.make("set-group"),
              threadId,
              occurredAt: thread.updatedAt,
              payload: { ...thread, group: { id: "example", name: "Example" } },
            },
          ],
        });
      }
      yield* addNews(a.sql, threadId, [], movedNews(waiting));
      const start = a.handoff.start({ threadId, environmentId: box.environmentId });
      if (waiting) {
        expect((yield* Effect.flip(start)).message).toContain("Update RuCode on the other machine");
        expect(yield* a.sql`SELECT 1 FROM thread_news WHERE state='waiting'`).toHaveLength(1);
        expect((yield* b.orchestrator.getShellSnapshot()).threads).toHaveLength(0);
      } else {
        const move = yield* start;
        if (move.state !== "departed") throw new Error("Move did not land");
        expect(
          yield* b.sql`SELECT 1 FROM thread_news WHERE thread_id=${move.threadId}`,
        ).toHaveLength(0);
        expect((yield* b.orchestrator.getThreadProjection(move.threadId)).thread.group).toBeFalsy();
      }
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** Points the box's worktrees at a file, so no checkout can be created there. */
const blockCheckouts = (b: Environment, root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkoutParent = path.join(root, "blocked-checkout");
    yield* fileSystem.writeFileString(checkoutParent, "not a directory");
    yield* b.settings.updateSettings({ worktreesDirectory: checkoutParent });
  });

it.live.each([{ lost: 0 }, { lost: 1 }])(
  "a move refused because the worktree is unavailable releases the source thread after $lost lost import replies",
  ({ lost }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
        const a = yield* makeEnvironment(laptop, {
          root,
          repo: laptopRepo,
          captured: turns,
          lostImportReplies: yield* Ref.make(lost),
        });
        yield* link(a, b, "full-access");
        yield* seedThread(a, laptopRepo);
        yield* blockCheckouts(b, root);

        const failed = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(failed.message).toContain("A checkout already sits where this one would go.");
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "failed" });
        // A move that will not happen keeps nothing for a return.
        expect(yield* git(laptopRepo, ["for-each-ref", "refs/t3code/"])).toBe("");
        // Released: the thread takes turns here again.
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:after-failure"),
          threadId,
          messageId: MessageId.make("message:after-failure"),
          text: "Keep going here then.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        // Nothing was created on the box.
        expect(
          (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
            shell.title.includes("Flaky"),
          ),
        ).toEqual([]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

/** What a server finds on restart after dying between sending an import and hearing back. */
const seedRestartedDeparture = (a: Environment) =>
  a.threads.dispatch({
    type: "thread.handoff.update",
    commandId: CommandId.make("command:restarted-departure-departure"),
    threadId,
    expected: null,
    handoff: {
      state: "departing",
      handoffId: "restarted-departure",
      environmentId: box.environmentId,
      label: "Box",
      projectId: ProjectId.make("project:box"),
      confirmingImport: true,
    },
  });

it.live("an older peer can confirm a lost import reply after its login changes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const boxKeys = [login];
      const laptopKeys = [login];
      const a = yield* makeEnvironment(
        descriptorOf("environment-laptop", "Laptop", { linkUsageRead: true }),
        {
          usage: laptopKeys,
          root,
          repo: laptopRepo,
          captured,
          book,
          lostImportReplies: yield* Ref.make(2),
          stopBeforeContinuation: true,
        },
      );
      const b = yield* makeEnvironment(
        descriptorOf("environment-box", "Box", { linkUsageRead: true }),
        {
          root,
          repo: boxRepo,
          captured,
          usage: boxKeys,
          book,
          lostImportReplies: yield* Ref.make(2),
        },
      );
      yield* link(a, b, "full-access");
      yield* link(b, a, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* choose(a, { _tag: "automatic" });
      yield* a.handoff.start({ threadId, environmentId: box.environmentId }).pipe(Effect.flip);
      const [landed] = yield* flakyThreadsOn(b);
      expect(landed).toBeDefined();
      expect((yield* b.orchestrator.getThreadProjection(landed!)).runs).toHaveLength(0);
      boxKeys[0] = work;
      yield* a.handoff.settle(threadId);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departed",
        threadId: landed,
      });
      expect(yield* flakyThreadsOn(b)).toEqual([landed]);
      const continued = yield* b.orchestrator.getThreadProjection(landed!);
      expect(continued.runs).toHaveLength(1);
      expect(
        continued.messages.find((m) => m.id === continued.runs[0]?.userMessageId)?.text,
      ).toContain("with its conversation and its uncommitted work");
      yield* idle(b.orchestrator, landed!);

      yield* b.threads.dispatch({
        type: "thread.account-choice.set",
        commandId: CommandId.make("choose-return-account"),
        threadId: landed!,
        poolId: personal,
        choice: { _tag: "automatic" },
      });
      const lost = yield* b.handoff
        .start({
          threadId: landed!,
          environmentId: laptop.environmentId,
          projectId: ProjectId.make("project:laptop"),
        })
        .pipe(Effect.flip);
      expect(lost.message).toContain("stopped answering");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
      laptopKeys[0] = work;
      yield* b.handoff.settle(landed!);
      expect((yield* b.orchestrator.getThreadProjection(landed!)).thread.handoff).toMatchObject({
        state: "departed",
        threadId,
      });
      expect((yield* idle(a.orchestrator, threadId)).runs).toHaveLength(2);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { name: "same owner", keys: [login], choice: { _tag: "automatic" }, allowed: true },
  { name: "unknown derived pool", keys: [login], choice: { _tag: "automatic" }, allowed: false },
  { name: "no usage capability", keys: [login], choice: { _tag: "automatic" }, allowed: false },
  { name: "other owner", keys: [work], choice: { _tag: "automatic" }, allowed: false },
  { name: "missing instance", keys: [], choice: { _tag: "automatic" }, allowed: false },
  {
    name: "unrecognized login",
    keys: [AccountKey.make("unknown")],
    choice: { _tag: "automatic" },
    allowed: false,
  },
  { name: "ambiguous login", keys: [login, work], choice: { _tag: "automatic" }, allowed: false },
  { name: "usage read failed", keys: undefined, choice: { _tag: "automatic" }, allowed: false },
  { name: "picked", keys: [login], choice: { _tag: "picked", accountKey: login }, allowed: false },
  { name: "pinned", keys: [login], choice: { _tag: "pinned", accountKey: login }, allowed: false },
] as const)(
  "checks an older Box before packing or sending the conversation ($name)",
  ({ name, keys, choice, allowed }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const packed = yield* Ref.make(false);
        const a = yield* makeEnvironment(laptop, {
          root,
          repo: laptopRepo,
          captured,
          book:
            name === "unknown derived pool"
              ? { ...book, pools: book.pools.filter((p) => p.id !== personal) }
              : book,
          pauseFirstPack: Ref.set(packed, true),
        });
        const b = yield* makeEnvironment(
          descriptorOf("environment-box", "Box", { linkUsageRead: name !== "no usage capability" }),
          { root, repo: boxRepo, captured, ...(keys && { usage: keys }) },
        );
        yield* link(a, b, "full-access");
        yield* seedThread(a, laptopRepo);
        yield* choose(a, choice);
        const start = a.handoff.start({ threadId, environmentId: box.environmentId });
        if (allowed) {
          const move = yield* start;
          if (move.state !== "departed") throw new Error("Move did not land");
          const there = yield* idle(b.orchestrator, move.threadId);
          expect(there.thread.accountPool).toBeUndefined();
          expect(there.messages.map((m) => m.text)).toContain(
            "LAPTOP_QUESTION: why does the login test flake?",
          );
        } else {
          const error = yield* start.pipe(Effect.flip);
          expect(error.message).toMatch(/update .*Box/i);
          expect(yield* Ref.get(packed)).toBe(false);
          expect(yield* flakyThreadsOn(b)).toEqual([]);
          yield* sendAfterRestart(a);
          expect((yield* idle(a.orchestrator, threadId)).messages.map((m) => m.text)).toContain(
            "Are you still there?",
          );
        }
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  "first attempt",
  "lost request",
  "restart",
  "different owner",
  "deleted",
  "missing local pool",
])("a pool refusal releases the source (%s)", (when) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured,
        book: when === "missing local pool" ? emptyPoolBook() : book,
        lostImportReplies: yield* Ref.make(0),
        firstImportFailure:
          when === "lost request"
            ? new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Request lost.",
              })
            : undefined,
      });
      const remote =
        when === "deleted" || when === "different owner"
          ? {
              ...book,
              pools: book.pools.map((pool) =>
                pool.id !== custom
                  ? pool
                  : when === "deleted"
                    ? {
                        ...pool,
                        existence: { ...pool.existence, removed: true, replacedBy: personal },
                      }
                    : { ...pool, settings: { ...pool.settings, owner: "org:acme" } },
              ),
            }
          : emptyPoolBook();
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured, book: remote });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* choose(a, { _tag: "automatic" });
      const advice =
        when === "missing local pool"
          ? /choose an available account pool/i
          : /connect both machines to the app once/i;
      if (when === "restart") {
        yield* seedRestartedDeparture(a);
        yield* a.handoff.settle(threadId);
      } else {
        const error = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(error.message).toMatch(advice);
      }
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "failed",
        lastError: expect.stringMatching(advice),
      });
      expect(yield* flakyThreadsOn(b)).toEqual([]);
      yield* sendAfterRestart(a);
      expect((yield* idle(a.orchestrator, threadId)).messages.map((m) => m.text)).toContain(
        "Are you still there?",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("an unrelated missing thread on an account retry cannot release the source", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured,
        book,
        lostImportReplies: yield* Ref.make(0),
        firstImportFailure: new OrchestratorMcpFailure({
          code: "thread_not_found",
          message: "Caller missing.",
        }),
      });
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured, book });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* choose(a, { _tag: "automatic" });
      yield* seedRestartedDeparture(a);
      yield* a.handoff.settle(threadId);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departing",
        confirmingImport: true,
      });
      yield* sendAfterRestart(a).pipe(Effect.flip);
      expect(yield* flakyThreadsOn(b)).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a refused retry of a move whose import reply was lost releases the source thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* blockCheckouts(b, root);
      yield* seedRestartedDeparture(a);

      yield* a.handoff.settle(threadId);

      const refused = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(refused).toMatchObject({
        state: "failed",
        handoffId: "restarted-departure",
        lastError: expect.stringContaining("A checkout already sits where this one would go."),
      });
      expect(yield* git(laptopRepo, ["for-each-ref", "refs/t3code/"])).toBe("");
      // Forgotten: the next sweep has nothing to retry, and the thread takes turns again.
      yield* a.handoff.settle(threadId);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toEqual(refused);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:after-restarted-refusal"),
        threadId,
        messageId: MessageId.make("message:after-restarted-refusal"),
        text: "Keep going here then.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      expect(yield* flakyThreadsOn(b)).toEqual([]);
      yield* a.handoff.cancel({ threadId, handoffId: "restarted-departure" });
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const sendAfterRestart = (a: Environment) =>
  a.orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make("command:send:while-departing"),
    threadId,
    messageId: MessageId.make("message:while-departing"),
    text: "Are you still there?",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });

it.live(
  "an older peer missing the import releases the source when its login no longer matches",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured, book });
        const b = yield* makeEnvironment(
          descriptorOf("environment-box", "Box", { linkUsageRead: true }),
          { root, repo: boxRepo, captured, usage: [work] },
        );
        yield* link(a, b, "full-access");
        yield* seedThread(a, laptopRepo);
        yield* choose(a, { _tag: "automatic" });
        yield* seedRestartedDeparture(a);
        yield* a.handoff.settle(threadId);
        expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
          state: "failed",
          lastError: expect.stringMatching(/update .*Box/i),
        });
        yield* sendAfterRestart(a);
        expect(yield* flakyThreadsOn(b)).toEqual([]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a departure restarted mid-import and refused by the link stays departing and fenced", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "read-only");
      const outsideGit = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fileSystem) => fileSystem.makeTempDirectoryScoped()),
      );
      yield* seedThread(a, outsideGit);
      yield* seedRestartedDeparture(a);

      yield* a.handoff.settle(threadId);

      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departing",
        handoffId: "restarted-departure",
      });
      expect(yield* sendAfterRestart(a).pipe(Effect.flip)).toBeDefined();
      expect(yield* flakyThreadsOn(b)).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a departure restarted mid-import and refused as already imported stays departing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* seedRestartedDeparture(a);
      yield* a.handoff.settle(threadId);
      const departed = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(departed).toMatchObject({ state: "departed", handoffId: "restarted-departure" });
      const landed = yield* flakyThreadsOn(b);
      expect(landed).toHaveLength(1);

      // The same move comes again over a new link: the box holds it from the first one.
      yield* a.links.unlink(box.environmentId);
      yield* link(a, b, "full-access");
      yield* a.threads.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:restarted-departure-again"),
        threadId,
        expected: "departed",
        handoff: {
          state: "departing",
          handoffId: "restarted-departure",
          environmentId: box.environmentId,
          label: "Box",
          projectId: ProjectId.make("project:box"),
          confirmingImport: true,
        },
      });

      yield* a.handoff.settle(threadId);

      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departing",
        handoffId: "restarted-departure",
      });
      expect(yield* flakyThreadsOn(b)).toEqual(landed);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a departure restarted mid-import stays departing while the answer is unknown", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const silent = yield* Ref.make(2);
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured: turns,
        lostImportReplies: silent,
      });
      yield* link(a, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* seedRestartedDeparture(a);

      yield* a.handoff.settle(threadId);

      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departing",
        handoffId: "restarted-departure",
      });
      // The sweep that follows asks again, and the answer that arrives settles the move.
      yield* a.handoff.settle(threadId);
      const after = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(after).toMatchObject({ state: "departed", handoffId: "restarted-departure" });
      expect(yield* flakyThreadsOn(b)).toEqual([after?.state === "departed" ? after.threadId : ""]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move a restart left on an archived thread settles once it is unarchived", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
      yield* link(a, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:archived"),
        threadId,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "archived-move",
          environmentId: box.environmentId,
          label: "Box",
          projectId: ProjectId.make("project:box"),
          confirmingImport: true,
        },
      });
      // A move to an environment that is gone fails at once, which marks the sweep's pass.
      const active = ThreadId.make("thread:laptop-active");
      yield* createThread(a, laptopRepo, active);
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:active"),
        threadId: active,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "active-move",
          environmentId: EnvironmentId.make("environment-gone"),
          label: "Gone",
        },
      });
      yield* a.orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive"),
        threadId,
      });

      yield* a.handoff.start_();
      yield* until(a.orchestrator, active, ({ thread }) => thread.handoff?.state !== "departing");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "departing",
      );
      yield* a.orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("command:unarchive"),
        threadId,
      });
      yield* until(a.orchestrator, threadId, ({ thread }) => thread.handoff?.state !== "departing");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);
