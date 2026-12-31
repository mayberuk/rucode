import { expect, it } from "@effect/vitest";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import type { CapturedTurn } from "../../../testkit/CapturingCodexAdapter.ts";
import {
  makeThreadHandoffHarness,
  movedNews,
  type Environment,
  type EnvironmentOptions,
} from "../../../testkit/ThreadHandoffHarness.ts";
import { ATTACHMENT_UPLOAD_ROUTE_PREFIX } from "../../assets/AttachmentUpload.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import { addNews } from "../../orchestration-v2/ThreadNewsStore.ts";
import { descriptorOf } from "../PeerLinks.testkit.ts";

const {
  book,
  boot,
  box,
  company,
  createThread,
  flakyThreadsOn,
  git,
  idle,
  laptop,
  layerTestHost,
  link,
  makeEnvironment,
  makeRepos,
  modelSelection,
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

it.live("a stalled upload does not block another thread's accepted move", () =>
  Effect.gen(function* () {
    const nativeFetch = yield* FetchHttpClient.Fetch;
    const uploadStarted = Promise.withResolvers<void>();
    let stalled = false;
    const fetch: typeof nativeFetch = (input, init) => {
      if (
        !stalled &&
        new URL(String(input)).pathname.startsWith(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`)
      ) {
        stalled = true;
        uploadStarted.resolve();
        return new Promise((_, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return nativeFetch(input, init);
    };
    yield* Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo, origin, forgeUrl } = yield* makeRepos;
        yield* git(laptopRepo, ["checkout", "-qb", "move-branch"]);
        const healthyRepo = path.join(root, "healthy");
        yield* git(root, ["clone", "--quiet", origin, healthyRepo]);
        yield* git(healthyRepo, ["remote", "set-url", "origin", forgeUrl]);
        yield* git(healthyRepo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
        const healthy = descriptorOf("environment-healthy", "Healthy box", {
          threadAccountChoice: true,
        });
        const c = yield* makeEnvironment(healthy, {
          root,
          repo: healthyRepo,
          captured: turns,
          projects: [projectAt("project:box", healthyRepo)],
        });
        const releases = yield* Queue.unbounded<void>();
        const a = yield* makeEnvironment(laptop, {
          root,
          repo: laptopRepo,
          captured: turns,
          holdTurn: Queue.take(releases),
        });
        yield* link(a, b, "full-access");
        yield* link(a, c, "full-access");
        yield* a.handoff.start_();

        const acceptDuringTurn = Effect.fnUntraced(function* (
          id: ThreadId,
          environmentId: EnvironmentId,
        ) {
          yield* createThread(a, laptopRepo, id);
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId: id,
            messageId: MessageId.make(`message:${id}`),
            text: "Move this thread after you finish.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          yield* until(a.orchestrator, id, (p) => p.runs.some((run) => run.status === "running"));
          yield* a.handoff.propose(
            {
              environmentId: laptop.environmentId,
              requestNamespace: id,
              thread: {
                threadId: id,
                providerSessionId: id,
                providerInstanceId: modelSelection.instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            },
            { environmentId },
          );
          const { turnItems } = yield* a.orchestrator.getThreadProjection(id);
          const card = turnItems.find((item) => item.type === "handoff_request");
          if (card === undefined) return yield* Effect.die("No move card");
          const move = yield* a.handoff.start({
            threadId: id,
            environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId: card.id,
          });
          expect(move.state).toBe("pending");
          yield* Queue.offer(releases, undefined);
        });

        yield* acceptDuringTurn(threadId, box.environmentId);
        yield* Effect.promise(() => uploadStarted.promise);
        const second = ThreadId.make("thread:laptop-other");
        yield* acceptDuringTurn(second, healthy.environmentId);
        yield* idle(a.orchestrator, second);
        yield* until(a.orchestrator, second, (p) => p.thread.handoff?.state === "departed").pipe(
          Effect.timeoutOption("10 seconds"),
        );
        const { thread } = yield* a.orchestrator.getThreadProjection(second);
        expect(thread.handoff?.state).toBe("departed");
      }),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  }).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "an agent's move waits for the user to accept and for its turn to end, and a message before then cancels it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        yield* git(boxRepo, ["remote", "remove", "origin"]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
        // The laptop's turns stay open until the test lets one finish; each
        // release lets exactly one waiting turn end.
        const releases = yield* Queue.unbounded<void>();
        const hold = Queue.take(releases);
        const releaseTurn = Queue.offer(releases, undefined);
        const a = yield* makeEnvironment(laptop, {
          root,
          repo: laptopRepo,
          captured: turns,
          holdTurn: hold,
        });
        yield* link(a, b, "full-access");
        yield* a.handoff.start_();
        yield* createThread(a, laptopRepo);
        expect((yield* a.handoff.options(threadId)).options).toMatchObject([
          { environmentId: box.environmentId, projectId: null, projectSelectionRequired: true },
        ]);
        const send = (id: string, text: string) =>
          a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
        const handoffState = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.thread.handoff?.state ?? null));
        // The agent only asks, with a card in its turn; the user answers it in a client.
        const propose = (input: Parameters<typeof a.handoff.propose>[1]) =>
          a.handoff.propose(
            {
              environmentId: laptop.environmentId,
              requestNamespace: "test",
              thread: {
                threadId,
                providerSessionId: "session",
                providerInstanceId: modelSelection.instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            },
            input,
          );
        const askToMove = propose({
          environmentId: EnvironmentId.make("unlinked-suggestion"),
          continuationPrompt: "SELF_HANDOFF_CONTINUE: run the e2e suite there.",
        });
        const cards = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.flatMap((item) =>
                item.type === "handoff_request"
                  ? [{ id: item.id, status: item.handoffStatus }]
                  : [],
              ),
            ),
          );
        const openCard = cards.pipe(
          Effect.map((all) => all.filter((card) => card.status === "pending")),
          Effect.flatMap((open) =>
            open.length === 1 ? Effect.succeed(open[0]!.id) : Effect.die("not one open card"),
          ),
        );
        const accept = Effect.flatMap(openCard, (turnItemId) =>
          a.handoff.start({
            threadId,
            environmentId: box.environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId,
          }),
        );
        const runTurn = (id: string, text: string) =>
          send(id, text).pipe(
            Effect.andThen(
              until(a.orchestrator, threadId, (projection) =>
                projection.runs.some((run) => run.status === "running"),
              ),
            ),
          );

        // Mid-turn, the agent asks to move: nothing moves yet.
        yield* runTurn("turn-1", "Wrap up and move this to the box.");
        // A project here is not a move between machines: no card, and the agent hears why.
        for (const input of [
          { projectId: ProjectId.make("project:laptop") },
          { environmentId: laptop.environmentId },
        ]) {
          const refused = yield* propose(input).pipe(Effect.flip);
          expect(refused).toMatchObject({ reason: "refused" });
          expect(refused.message).toContain("Move to project");
        }
        expect(yield* cards).toEqual([]);
        expect(yield* askToMove).toMatchObject({ environmentId: "unlinked-suggestion" });
        expect(yield* handoffState).toBe(null);
        expect((yield* accept).state).toBe("pending");
        expect((yield* cards).map((card) => card.status)).toEqual(["accepted"]);
        const [accepted] = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.filter(
          (item) => item.type === "handoff_request",
        );
        if (accepted?.runId == null || accepted.nodeId == null) {
          return yield* Effect.die("The accepted card lost its run or node.");
        }
        const lateDecline = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "handoff_request.record",
            commandId: CommandId.make("command:handoff:late-decline"),
            threadId,
            runId: accepted.runId,
            nodeId: accepted.nodeId,
            turnItemId: accepted.id,
            handoffStatus: "declined",
          }),
        );
        expect(lateDecline).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        // An agent the user works through steers the same turn before it ends:
        // new instructions win.
        yield* until(a.orchestrator, threadId, (projection) =>
          projection.providerTurns.some((turn) => turn.status === "running"),
        );
        const running = (yield* a.orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "running",
        );
        if (running === undefined) return yield* Effect.die("no running turn");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "web",
          commandId: CommandId.make("command:send:steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "Actually, stay here.",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: running.id },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff === undefined,
        );
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);

        // A message queued behind the turn calls the move off too, and then gets its turn.
        yield* runTurn("turn-queued", "Ask once more.");
        yield* askToMove;
        expect((yield* accept).state).toBe("pending");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:queued"),
          threadId,
          messageId: MessageId.make("message:queued"),
          text: "Do this here instead.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) =>
            projection.thread.handoff === undefined &&
            projection.runs.some(
              (run) => run.userMessageId === "message:queued" && run.status === "running",
            ),
        );
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);

        // Declined, the thread stays and the card cannot be answered again. A newer ask
        // replaces one still open.
        yield* runTurn("turn-2", "Ask again.");
        yield* askToMove;
        const declined = yield* openCard;
        yield* a.handoff.cancel({ threadId, turnItemId: declined });
        const rejectedMove = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "thread.handoff.update",
            commandId: CommandId.make("command:handoff:declined"),
            threadId,
            expected: null,
            handoff: {
              state: "pending",
              handoffId: "declined-move",
              environmentId: box.environmentId,
              label: "Box",
              projectId: ProjectId.make("project:box"),
              acceptedAt: "2026-01-01T00:00:00.000Z",
            },
            acceptRequestId: declined,
          }),
        );
        expect(rejectedMove).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        expect(yield* handoffState).toBe(null);
        expect(
          yield* Effect.flip(a.handoff.cancel({ threadId, turnItemId: declined })),
        ).toMatchObject({ reason: "refused" });
        yield* askToMove;
        yield* askToMove;
        expect((yield* cards).map((card) => card.status)).toEqual([
          "accepted",
          "accepted",
          "declined",
          "cancelled",
          "pending",
        ]);
        // An unanswered ask moves nothing and holds nothing up: the thread still takes turns.
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);
        yield* runTurn("turn-3", "Now move it.");
        // Accepted with nothing after it: it moves once the turn ends.
        expect((yield* accept).state).toBe("pending");
        // Settling it while the turn still runs, as a restart's sweep does, leaves it waiting.
        yield* a.handoff.settle(threadId);
        expect(yield* handoffState).toBe("pending");
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff?.state === "departed",
        );
        const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
        if (moved?.state !== "departed") return yield* Effect.die("not departed");
        yield* idle(b.orchestrator, moved.threadId);
        // The box's first turn is the agent's own continuation.
        expect((yield* Ref.get(turns)).at(-1)?.text).toContain("SELF_HANDOFF_CONTINUE");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

const otherThreadId = ThreadId.make("thread:laptop-other");

/** A second thread of the laptop's project, in `worktreePath`, whose turn stays open. */
const startOtherThread = (laptopEnv: Environment, worktreePath: string) =>
  Effect.gen(function* () {
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-other"),
      threadId: otherThreadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Other work",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
    });
    yield* laptopEnv.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:send:laptop-other"),
      threadId: otherThreadId,
      messageId: MessageId.make("message:laptop-other:1"),
      text: "Keep going.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    yield* until(laptopEnv.orchestrator, otherThreadId, (projection) =>
      projection.runs.some((run) => run.status === "running"),
    );
  });

/** A laptop whose turns each wait for one release, with the first turn already released. */
const makeHeldLaptop = (
  root: string,
  laptopRepo: string,
  turns: Ref.Ref<ReadonlyArray<CapturedTurn>>,
) =>
  Effect.gen(function* () {
    const releases = yield* Queue.unbounded<void>();
    const releaseTurn = Queue.offer(releases, undefined);
    const a = yield* makeEnvironment(laptop, {
      root,
      repo: laptopRepo,
      captured: turns,
      holdTurn: Queue.take(releases),
    });
    return { a, releaseTurn };
  });

it.live("a move is refused while another thread runs in the same checkout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const { a, releaseTurn } = yield* makeHeldLaptop(root, laptopRepo, turns);
      yield* link(a, b, "full-access");
      yield* releaseTurn;
      yield* seedThread(a, laptopRepo);
      yield* startOtherThread(a, laptopRepo);

      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused).toMatchObject({ reason: "refused" });
      expect(refused.message).toContain("Other work");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
      expect(
        (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toEqual([]);

      // The other thread's turn ending frees the checkout.
      yield* releaseTurn;
      yield* idle(a.orchestrator, otherThreadId);
      expect((yield* a.handoff.start({ threadId, environmentId: box.environmentId })).state).toBe(
        "departed",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread running in another checkout does not stop a move", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const { a, releaseTurn } = yield* makeHeldLaptop(root, laptopRepo, turns);
      yield* link(a, b, "full-access");
      yield* releaseTurn;
      yield* seedThread(a, laptopRepo);
      const elsewhere = path.join(root, "laptop-elsewhere");
      yield* fileSystem.makeDirectory(elsewhere);
      yield* startOtherThread(a, elsewhere);

      expect((yield* a.handoff.start({ threadId, environmentId: box.environmentId })).state).toBe(
        "departed",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each(["a dispatch wave run", "an open initiative"] as const)(
  "a move is refused while %s uses the checkout",
  (running) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
        const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: turns });
        yield* link(a, b, "full-access");
        yield* seedThread(a, laptopRepo);
        if (running === "a dispatch wave run") {
          yield* fileSystem.makeDirectory(path.join(laptopRepo, ".claude", "work"), {
            recursive: true,
          });
          yield* fileSystem.writeFileString(
            path.join(laptopRepo, ".claude", "work", "wave-run-1.json.alive"),
            JSON.stringify({ pid: process.pid }),
          );
        } else {
          yield* fileSystem.makeDirectory(path.join(a.initiativesDir, ".live"), {
            recursive: true,
          });
          yield* fileSystem.writeFileString(
            path.join(a.initiativesDir, ".live", "big-refactor.json"),
            JSON.stringify({
              orchestratorPid: process.pid,
              orchestratorCwd: laptopRepo,
              closed: false,
            }),
          );
        }

        const refused = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({ reason: "refused" });
        expect(refused.message).toContain(
          running === "a dispatch wave run" ? "dispatch step is running" : "big-refactor",
        );
        expect(
          (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff,
        ).toBeUndefined();
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move waiting for its turn is released when a wave run appears in the checkout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const { a, releaseTurn } = yield* makeHeldLaptop(root, laptopRepo, turns);
      yield* link(a, b, "full-access");
      yield* a.handoff.start_();
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:wave-turn"),
        threadId,
        messageId: MessageId.make("message:wave-turn"),
        text: "Wrap up and move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        {},
      );
      const [card] = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.filter(
        (item) => item.type === "handoff_request",
      );
      const accepted = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
        turnItemId: card!.id,
      });
      expect(accepted.state).toBe("pending");

      // The wave starts after the user accepted, so only the check at departure can see it.
      yield* fileSystem.makeDirectory(path.join(laptopRepo, ".claude", "work"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(laptopRepo, ".claude", "work", "wave-run-1.json.alive"),
        JSON.stringify({ pid: process.pid }),
      );
      yield* releaseTurn;
      const after = yield* until(
        a.orchestrator,
        threadId,
        ({ thread }) => thread.handoff?.state === "failed",
      );
      expect(after.thread.handoff).toMatchObject({ state: "failed" });
      expect(
        after.thread.handoff?.state === "failed" ? after.thread.handoff.lastError : "",
      ).toContain("dispatch step is running");

      // Released: its agent hears of the failure, and the thread takes turns here again.
      yield* releaseTurn;
      yield* until(
        a.orchestrator,
        threadId,
        (projection) =>
          projection.runs.length === 2 &&
          projection.runs.every((run) => run.status === "completed"),
      );
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:after-wave-refusal"),
        threadId,
        messageId: MessageId.make("message:after-wave-refusal"),
        text: "Keep going here.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      expect(
        (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** The laptop and the box, each served on its own socket and linked to the other. */
const makeRoundTrip = (laptopToBox: AuthMcpClientAccess = "full-access") =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { root, laptopRepo, boxRepo } = yield* makeRepos;
    const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const a = yield* makeEnvironment(laptop, { root, repo: laptopRepo, captured: laptopTurns });
    const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: boxTurns });
    yield* link(a, b, laptopToBox);
    yield* link(b, a, "full-access");
    yield* seedThread(a, laptopRepo);
    // The thread's work on the laptop: an unpushed commit, then an uncommitted edit.
    const fileSystem = yield* FileSystem.FileSystem;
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
    const tip = (yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim();

    const moved = yield* a.handoff.start({
      threadId,
      environmentId: box.environmentId,
      projectId: ProjectId.make("project:box"),
    });
    if (moved.state !== "departed") return yield* Effect.die("not departed");
    const boxThreadId = moved.threadId;
    const there = yield* idle(b.orchestrator, boxThreadId);
    const boxCheckout = there.thread.worktreePath!;
    // Work on the box: a message and its reply, and a change to the checkout.
    yield* b.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:send:on-the-box"),
      threadId: boxThreadId,
      messageId: MessageId.make("message:on-the-box"),
      text: "BOX_FOLLOWUP: also fix the logout test.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    yield* until(
      b.orchestrator,
      boxThreadId,
      (projection) =>
        projection.runs.length === 2 && projection.runs.every((run) => run.status === "completed"),
    );
    yield* fileSystem.writeFileString(
      path.join(boxCheckout, "app.ts"),
      "export const version = 4;\n",
    );
    yield* fileSystem.writeFileString(
      path.join(boxCheckout, "logout.ts"),
      "export const logout = 1;\n",
    );
    return { root, laptopRepo, tip, laptopTurns, a, b, boxThreadId, boxCheckout };
  });

/** The thread there moving back to the laptop. */
const moveBack = (trip: Effect.Success<ReturnType<typeof makeRoundTrip>>) =>
  trip.b.handoff.start({
    threadId: trip.boxThreadId,
    environmentId: laptop.environmentId,
    projectId: ProjectId.make("project:laptop"),
  });

it.live("a thread moved back continues as itself in the checkout it left", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const trip = yield* makeRoundTrip();
      const { a, b, laptopRepo } = trip;
      yield* addNews(b.sql, trip.boxThreadId, [], movedNews(true));
      const back = yield* moveBack(trip);
      expect(
        yield* a.sql`SELECT happening_key,state FROM thread_news WHERE thread_id=${threadId} ORDER BY happening_key`,
      ).toEqual([
        { happening_key: "comment-1", state: "told" },
        { happening_key: "comment-7", state: "waiting" },
      ]);
      expect(back).toMatchObject({ state: "departed", threadId });

      // The laptop's own thread is live again, and its next run starts from the box's work.
      const here = yield* until(
        a.orchestrator,
        threadId,
        (projection) =>
          projection.thread.handoff === undefined &&
          projection.runs.length === 2 &&
          projection.runs.every((run) => run.status === "completed"),
      );
      expect(here.thread.worktreePath).toBe(laptopRepo);
      const [, returned, ...more] = yield* Ref.get(trip.laptopTurns);
      expect(more).toEqual([]);
      expect(returned?.threadId).toBe(threadId);
      expect(returned?.text).toContain("BOX_FOLLOWUP");
      // The box's opening is not part of what was written there; the prompt closes the message.
      expect(returned?.text.split(ThreadImportService.DEFAULT_CONTINUATION).length).toBe(2);
      expect(returned?.text.endsWith(ThreadImportService.DEFAULT_CONTINUATION)).toBe(true);
      expect(returned?.text).not.toContain("LAPTOP_QUESTION");
      expect(
        (yield* a.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toMatchObject([{ id: threadId }]);

      // The same checkout, on the same commit, with the box's changes still uncommitted.
      expect((yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim()).toBe(trip.tip);
      expect((yield* git(laptopRepo, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(
        "fix/login",
      );
      expect(yield* fileSystem.readFileString(path.join(laptopRepo, "app.ts"))).toBe(
        "export const version = 4;\n",
      );
      expect(yield* fileSystem.readFileString(path.join(laptopRepo, "logout.ts"))).toBe(
        "export const logout = 1;\n",
      );
      expect(
        (yield* git(laptopRepo, ["status", "--porcelain", "--untracked-files=all"]))
          .split("\n")
          .filter((line) => line !== "")
          .toSorted(),
      ).toEqual([" M app.ts", "?? logout.ts"]);

      // The box's copy only reads now, pointing back at the laptop's thread.
      expect(
        (yield* b.orchestrator.getThreadProjection(trip.boxThreadId)).thread.handoff,
      ).toMatchObject({
        state: "departed",
        threadId,
      });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved back to a checkout changed since it left lands on a fresh branch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const trip = yield* makeRoundTrip();
      const { a, b, laptopRepo } = trip;
      // Someone kept working in the laptop's checkout while the thread was away.
      yield* fileSystem.writeFileString(
        path.join(laptopRepo, "app.ts"),
        "export const version = 9;\n",
      );

      const back = yield* moveBack(trip);
      if (back.state !== "departed") return yield* Effect.die("not departed");
      expect(back.threadId).not.toBe(threadId);
      const returning = (yield* b.orchestrator.getThreadProjection(trip.boxThreadId)).thread
        .handoff;
      const freshBranch = `fix/login-${returning?.handoffId.slice(0, 8)}`;

      const landed = yield* a.orchestrator.getThreadProjection(back.threadId);
      expect(landed.thread.branch).toBe(freshBranch);
      expect(landed.thread.worktreePath).not.toBe(laptopRepo);
      const reason = landed.messages.find((message) =>
        message.text.includes("changed after this thread left"),
      );
      expect(reason?.text).toContain(laptopRepo);
      expect(reason?.text).toContain(freshBranch);
      expect(
        yield* fileSystem.readFileString(path.join(landed.thread.worktreePath!, "app.ts")),
      ).toBe("export const version = 4;\n");

      // The original stays departed, and the laptop's checkout keeps its own edit.
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departed",
        threadId: trip.boxThreadId,
      });
      expect(yield* fileSystem.readFileString(path.join(laptopRepo, "app.ts"))).toBe(
        "export const version = 9;\n",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved back over a limited link comes down to that link's modes and runs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // The laptop's thread runs in full access; the box got it at the link's `auto`.
      const trip = yield* makeRoundTrip("auto");
      const { a, b } = trip;
      yield* b.handoff.adopt(trip.boxThreadId);
      yield* b.orchestrator.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("command:box-plan"),
        threadId: trip.boxThreadId,
        interactionMode: "plan",
      });

      const back = yield* moveBack(trip);
      expect(back).toMatchObject({ state: "departed", threadId });

      // The message carrying the box's work started a run under what the box's copy had.
      const here = yield* a.orchestrator.getThreadProjection(threadId);
      expect(here.thread.handoff).toBeUndefined();
      expect(here.runs).toHaveLength(2);
      expect(here.thread.runtimeMode).toBe("auto");
      expect(here.thread.interactionMode).toBe("plan");
      yield* idle(a.orchestrator, threadId);
      const [, returned] = yield* Ref.get(trip.laptopTurns);
      expect(returned?.text).toContain("BOX_FOLLOWUP");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved back on a rewritten branch lands on a fresh branch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const trip = yield* makeRoundTrip();
      const { a, b, laptopRepo } = trip;
      // On the box the laptop's commit was amended, so the box's branch no longer descends from it.
      yield* git(trip.boxCheckout, [
        "commit",
        "--quiet",
        "--amend",
        "-m",
        "unpushed fix, reworded",
      ]);

      const back = yield* moveBack(trip);
      if (back.state !== "departed") return yield* Effect.die("not departed");
      expect(back.threadId).not.toBe(threadId);
      const returning = (yield* b.orchestrator.getThreadProjection(trip.boxThreadId)).thread
        .handoff;
      const freshBranch = `fix/login-${returning?.handoffId.slice(0, 8)}`;
      const landed = yield* a.orchestrator.getThreadProjection(back.threadId);
      expect(landed.thread.branch).toBe(freshBranch);
      expect(
        yield* fileSystem.readFileString(path.join(landed.thread.worktreePath!, "app.ts")),
      ).toBe("export const version = 4;\n");
      const reason = landed.messages.find((message) => message.text.includes(freshBranch));
      expect(reason?.text).toContain(laptopRepo);
      expect(reason?.text).toContain("no longer builds on");

      // The original and its checkout are as the thread left them.
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "departed",
        threadId: trip.boxThreadId,
      });
      expect((yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim()).toBe(trip.tip);
      expect(yield* fileSystem.readFileString(path.join(laptopRepo, "app.ts"))).toBe(
        "export const version = 3;\n",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a move back restarted mid-import and refused before any write releases the box's copy",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const trip = yield* makeRoundTrip();
        const { a, b, laptopRepo } = trip;
        // The box's work builds on a commit the box believes origin has, which the laptop cannot fetch.
        yield* git(trip.boxCheckout, ["add", "--all"]);
        yield* git(trip.boxCheckout, ["commit", "--quiet", "-m", "box work"]);
        yield* git(trip.boxCheckout, ["update-ref", "refs/remotes/origin/never-pushed", "HEAD"]);
        // What the box finds after dying between sending the import and hearing back.
        yield* b.threads.dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make("command:restarted-return"),
          threadId: trip.boxThreadId,
          expected: null,
          handoff: {
            state: "departing",
            handoffId: "restarted-return",
            environmentId: laptop.environmentId,
            label: "Laptop",
            projectId: ProjectId.make("project:laptop"),
            confirmingImport: true,
          },
        });

        yield* b.handoff.settle(trip.boxThreadId);

        const released = (yield* b.orchestrator.getThreadProjection(trip.boxThreadId)).thread
          .handoff;
        expect(released).toMatchObject({ state: "failed", handoffId: "restarted-return" });
        expect(released?.state === "failed" ? released.lastError : "").toContain(
          "lacks the commits",
        );
        // Nothing changed on the laptop: its thread stays departed, its checkout as it was left.
        expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
          state: "departed",
          threadId: trip.boxThreadId,
        });
        expect(yield* fileSystem.readFileString(path.join(laptopRepo, "app.ts"))).toBe(
          "export const version = 3;\n",
        );
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move accepted while startup recovery runs departs when its turn ends", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      yield* git(boxRepo, ["remote", "remove", "origin"]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxRepo, captured: turns });
      const turnEnds = yield* Deferred.make<void>();
      // The startup sweep stops once it has seen the turn still running.
      const sweepSawTurn = yield* Deferred.make<void>();
      const sweepResumes = yield* Deferred.make<void>();
      const pauseSweep = yield* Ref.make(false);
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopRepo,
        captured: turns,
        holdTurn: Deferred.await(turnEnds),
        afterSettleReadsTurns: Ref.getAndSet(pauseSweep, false).pipe(
          Effect.flatMap((pause) =>
            pause
              ? Deferred.succeed(sweepSawTurn, undefined).pipe(
                  Effect.andThen(Deferred.await(sweepResumes)),
                )
              : Effect.void,
          ),
        ),
      });
      yield* link(a, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:startup"),
        threadId,
        messageId: MessageId.make("message:startup"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId, continuationPrompt: "SELF_HANDOFF_CONTINUE" },
      );
      const card = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "handoff_request",
      );
      if (card === undefined) return yield* Effect.die("no card");
      const accepted = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
        turnItemId: card.id,
      });
      expect(accepted.state).toBe("pending");

      yield* Ref.set(pauseSweep, true);
      // The turn ends after the sweep looked and before the server watches turns end.
      yield* a.handoff.start_();
      yield* Deferred.await(sweepSawTurn);
      yield* Deferred.succeed(turnEnds, undefined);
      // Its checkpoint lands too: that settles the run once more, and a watcher would see it.
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.every((run) => run.checkpointId != null),
      );
      yield* Deferred.succeed(sweepResumes, undefined);
      yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const encodeTurnItem = Schema.encodeUnknownEffect(OrchestrationV2TurnItem);

/** A move card as clients built before `failure` decode it. */
const decodeBeforeFailure = Schema.decodeUnknownEffect(
  Schema.Struct({
    type: Schema.Literal("handoff_request"),
    handoffStatus: Schema.Literals(["pending", "accepted", "declined", "cancelled"]),
  }),
);

it.live("an agent's accepted move that then fails does not read as accepted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
      // A folder with no commit: the move is refused only once it departs.
      const laptopFolder = path.join(root, "laptop-scratch");
      const boxFolder = path.join(root, "box-scratch");
      yield* fileSystem.makeDirectory(laptopFolder);
      yield* fileSystem.makeDirectory(boxFolder);
      yield* git(laptopFolder, ["init", "--quiet", "--initial-branch=main"]);
      yield* fileSystem.writeFileString(path.join(laptopFolder, "notes.md"), "# findings\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* makeEnvironment(box, { root, repo: boxFolder, captured: turns });
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeEnvironment(laptop, {
        root,
        repo: laptopFolder,
        captured: turns,
        holdTurn: Queue.take(releases),
      });
      yield* link(a, b, "full-access");
      yield* a.handoff.start_();
      yield* createThread(a, laptopFolder);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:move-fails"),
        threadId,
        messageId: MessageId.make("message:move-fails"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId },
      );
      const card = a.orchestrator.getThreadProjection(threadId).pipe(
        Effect.map((projection) =>
          projection.turnItems.find((item) => item.type === "handoff_request"),
        ),
        Effect.filterOrElse(
          (item) => item !== undefined,
          () => Effect.die("no card"),
        ),
      );
      expect(
        (yield* a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
          turnItemId: (yield* card).id,
        })).state,
      ).toBe("pending");
      yield* Queue.offer(releases, undefined);
      const failed = yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "failed",
      );
      expect(failed.thread.handoff).toMatchObject({ state: "failed" });
      // The agent that asked reads the card, not the thread's move: it must carry the failure.
      const lastError =
        failed.thread.handoff?.state === "failed" ? failed.thread.handoff.lastError : "";
      expect(yield* card).toMatchObject({ handoffStatus: "accepted", failure: lastError });
      // Clients built before `failure` existed still decode the card: they knew only these statuses.
      const encoded = yield* encodeTurnItem(yield* card);
      expect(yield* decodeBeforeFailure(encoded)).toEqual({
        type: "handoff_request",
        handoffStatus: "accepted",
      });
      // The agent ended its turn waiting for the move, so the failure wakes it.
      const woken = yield* until(a.orchestrator, threadId, (projection) =>
        projection.messages.some((message) => message.notification?.outcome === "failed"),
      );
      expect(
        woken.messages.find((message) => message.notification?.outcome === "failed")?.text,
      ).toContain(lastError);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const excludeLines = (checkout: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const common = (yield* git(checkout, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ])).trim();
    const exclude = yield* fileSystem
      .readFileString(path.join(common, "info", "exclude"))
      .pipe(Effect.orElseSucceed(() => ""));
    return exclude.split("\n").filter((line) => line.startsWith("/.claude"));
  });

it.live(
  "a return whose reply is lost, then two restarts, leaves only the original thread writable",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const laptopOptions: EnvironmentOptions = {
          book,
          root,
          repo: laptopRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
        };
        const boxReplies = yield* Ref.make(0);
        const boxOptions: EnvironmentOptions = {
          book,
          root,
          repo: boxRepo,
          captured: yield* Ref.make<ReadonlyArray<CapturedTurn>>([]),
          lostImportReplies: boxReplies,
        };
        const a = yield* boot(laptop, laptopOptions);
        const b = yield* boot(box, boxOptions);
        yield* link(a.environment, b.environment, "full-access");
        yield* link(b.environment, a.environment, "full-access");
        yield* seedThread(a.environment, laptopRepo);
        const tip = yield* workOnLaptop(laptopRepo);

        const moved = yield* a.environment.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        });
        if (moved.state !== "departed") return yield* Effect.die("not departed");
        const boxThreadId = moved.threadId;
        const there = yield* idle(b.environment.orchestrator, boxThreadId);
        yield* sendTo(b.environment, boxThreadId, "BOX_FOLLOWUP: also fix the logout test.");
        yield* until(
          b.environment.orchestrator,
          boxThreadId,
          ({ runs }) => runs.length === 2 && runs.every((run) => run.status === "completed"),
        );
        yield* fileSystem.writeFileString(
          path.join(there.thread.worktreePath!, "lib.ts"),
          "export const lib = 2;\n",
        );

        // The laptop takes the thread back, and both the reply and its retry are lost.
        yield* b.environment.threads.dispatch({
          type: "thread.account-choice.set",
          threadId: boxThreadId,
          commandId: CommandId.make("choose-return-account"),
          poolId: company,
          choice: { _tag: "picked", accountKey: work },
        });
        yield* Ref.set(boxReplies, 2);
        yield* Effect.flip(
          b.environment.handoff.start({
            threadId: boxThreadId,
            environmentId: laptop.environmentId,
            projectId: ProjectId.make("project:laptop"),
          }),
        );
        const cut = yield* b.environment.orchestrator.getThreadProjection(boxThreadId);
        expect(cut.thread.handoff).toMatchObject({ state: "departing", confirmingImport: true });
        yield* until(
          a.environment.orchestrator,
          threadId,
          ({ thread, runs }) =>
            thread.handoff === undefined &&
            runs.length === 2 &&
            runs.every((run) => run.status === "completed"),
        );

        const changed = {
          ...book,
          pools: book.pools.map((pool) =>
            pool.id === company
              ? {
                  ...pool,
                  settings: { ...pool.settings, owner: "personal", stamp: { ...stamp, at: 2 } },
                }
              : pool,
          ),
        };
        const [a2, b2] = yield* restartBoth([
          { server: a, descriptor: laptop, options: { ...laptopOptions, book: changed } },
          { server: b, descriptor: box, options: { ...boxOptions, lostImportReplies: undefined } },
        ]);
        const laptopEnv = a2!.environment;
        const boxEnv = b2!.environment;
        const settled = yield* until(
          boxEnv.orchestrator,
          boxThreadId,
          ({ thread }) => thread.handoff?.state === "departed",
        );
        expect(settled.thread.handoff).toMatchObject({ state: "departed", threadId });
        const returned = (yield* laptopEnv.orchestrator.getThreadProjection(threadId)).thread;
        expect(returned.accountPool).toEqual({ poolId: company, from: "thread" });
        expect(returned.accountChoice).toEqual({ _tag: "picked", accountKey: work });
        yield* sendTo(laptopEnv, threadId, "LAPTOP_AGAIN: carry on.");
        const refused = yield* Effect.flip(sendTo(boxEnv, boxThreadId, "Still here?"));
        expect(refused.message).toBe("This thread moved to Laptop. Continue it there.");
        expect(yield* flakyThreadsOn(laptopEnv)).toEqual([threadId]);
        expect((yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim()).toBe(tip);
        expect((yield* git(laptopRepo, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(
          "fix/login",
        );
        expect(yield* statusOf(laptopRepo)).toEqual([" M app.ts", " M lib.ts", "?? notes.md"]);
        expect(yield* fileSystem.readFileString(path.join(laptopRepo, "app.ts"))).toBe(
          "export const version = 3;\n",
        );
        expect(yield* fileSystem.readFileString(path.join(laptopRepo, "lib.ts"))).toBe(
          "export const lib = 2;\n",
        );
        expect(yield* fileSystem.readFileString(path.join(laptopRepo, "notes.md"))).toBe(
          "# findings\n",
        );
        expect(
          yield* fileSystem.readFileString(path.join(laptopRepo, ".claude", "plans", "x.md")),
        ).toBe("# the plan\n");
        expect(yield* excludeLines(laptopRepo)).toEqual(["/.claude/plans/"]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);
