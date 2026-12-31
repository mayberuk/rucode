import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { QuestionInboxError } from "@t3tools/contracts/questionInbox";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as RpcHttp from "../rpc/http.ts";
import type * as RpcSession from "../rpc/session.ts";
import { createQuestionInboxEnvironmentAtoms, keptSummaryTarget } from "./questionInbox.ts";

const ENVIRONMENT = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("inbox-environment"),
  label: "Inbox environment",
  httpBaseUrl: "https://inbox.example.test",
  wsBaseUrl: "wss://inbox.example.test",
});
const environmentId = ENVIRONMENT.environmentId;
const threadId = ThreadId.make("thread-kite");

type Client = Record<
  string,
  (input: unknown) => Effect.Effect<unknown> | Stream.Stream<unknown, unknown>
>;

const makeHarness = Effect.fn("TestQuestionInbox.makeHarness")(function* (
  client: Client,
  scopes: ReadonlyArray<AuthEnvironmentScope> = [
    AuthOrchestrationReadScope,
    AuthOrchestrationOperateScope,
  ],
) {
  const state: SupervisorConnectionState = {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
  };
  const sessionWith = (sessionClient: Client) =>
    Option.some({
      client: sessionClient,
      initialConfig: Effect.succeed({ environment: { capabilities: {} } }),
    } as unknown as RpcSession.RpcSession);
  const session = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
    sessionWith(client),
  );
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: ENVIRONMENT,
    state: yield* SubscriptionRef.make(state),
    session,
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
      Option.some({
        environmentId: ENVIRONMENT.environmentId,
        label: ENVIRONMENT.label,
        httpBaseUrl: "https://environment.example.test",
        socketUrl: "wss://environment.example.test/ws",
        httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
        target: ENVIRONMENT,
      }),
    ),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _id,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const access = {
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "t3_session",
    },
    scopes: [...scopes],
  } satisfies AuthSessionState;
  const atoms = createQuestionInboxEnvironmentAtoms(
    Atom.runtime(
      Layer.merge(
        Layer.succeed(
          EnvironmentRegistry.EnvironmentRegistry,
          EnvironmentRegistry.EnvironmentRegistry.of({
            run,
            followStream,
            stateChanges: () => SubscriptionRef.changes(supervisor.state),
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        ),
        RpcHttp.layerRemoteHttpClient(async () => Response.json(access)),
      ),
    ),
  );
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      let cancelled = false;
      queueMicrotask(() => {
        if (!cancelled) task();
      });
      return () => {
        cancelled = true;
      };
    },
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  /** Drops the connection, then opens a new one to a server that answers as `next` does. */
  const reconnect = (next: Client) =>
    SubscriptionRef.set(session, Option.none()).pipe(
      Effect.andThen(Effect.yieldNow),
      Effect.andThen(SubscriptionRef.set(session, sessionWith(next))),
    );
  return { atoms, registry, reconnect };
});

/** Answers each call in turn, repeating the last one, and keeps what was sent. */
const answering = (...answers: ReadonlyArray<unknown>) => {
  const sent: Array<unknown> = [];
  return {
    sent,
    call: (input: unknown) =>
      Effect.sync(() => {
        sent.push(input);
        return answers[Math.min(sent.length, answers.length) - 1];
      }),
  };
};

const settled = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) => AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });

describe("the question list", () => {
  const stateTarget = { environmentId, input: {} };

  it.effect("shows the list the server sends, then the one that follows", () =>
    Effect.gen(function* () {
      const next = yield* Deferred.make<unknown>();
      const { atoms, registry } = yield* makeHarness({
        [WS_METHODS.questionInboxSubscribe]: () =>
          Stream.concat(Stream.make("first"), Stream.fromEffect(Deferred.await(next))),
      });
      const state = atoms.stateAtomFamily(stateTarget);
      registry.mount(state);
      const seen = (value: string) =>
        AtomRegistry.toStream(registry, state).pipe(
          Stream.filter(
            (result) => Option.getOrUndefined(AsyncResult.value(result)) === (value as never),
          ),
          Stream.runHead,
        );

      expect(Option.isSome(yield* seen("first"))).toBe(true);
      yield* Deferred.succeed(next, "second");
      expect(Option.isSome(yield* seen("second"))).toBe(true);
    }),
  );

  it.effect("shows an older server as having no list, and its list once it is updated", () =>
    Effect.gen(function* () {
      let calls = 0;
      const secondCall = yield* Deferred.make<void>();
      const older: Client = {
        [WS_METHODS.questionInboxSubscribe]: () =>
          Stream.unwrap(
            Effect.gen(function* () {
              calls += 1;
              if (calls === 2) yield* Deferred.succeed(secondCall, undefined);
              return Stream.die("Unknown request tag: questionInbox.subscribe");
            }),
          ),
      };
      const { atoms, registry, reconnect } = yield* makeHarness(older);
      const state = atoms.stateAtomFamily(stateTarget);
      registry.mount(state);
      expect(yield* AtomRegistry.getResult(registry, state)).toBeNull();

      yield* reconnect(older);
      yield* Deferred.await(secondCall);
      expect(yield* AtomRegistry.getResult(registry, state)).toBeNull();

      yield* reconnect({
        [WS_METHODS.questionInboxSubscribe]: () => Stream.concat(Stream.make("list"), Stream.never),
      });
      const values = AtomRegistry.toStream(registry, state).pipe(
        Stream.map((result) => Option.getOrUndefined(AsyncResult.value(result))),
      );
      yield* values.pipe(
        Stream.filter((value) => value === ("list" as never)),
        Stream.runHead,
      );
      expect(calls).toBe(2);
    }),
  );

  it.effect.each([
    { failure: "another defect", stream: Stream.die("the list broke") },
    {
      failure: "a refusal",
      stream: Stream.fail(new QuestionInboxError({ reason: "failed" })),
    },
  ])("keeps $failure as an error", ({ stream }) =>
    Effect.gen(function* () {
      const { atoms, registry } = yield* makeHarness({
        [WS_METHODS.questionInboxSubscribe]: () => stream,
      });
      const state = atoms.stateAtomFamily(stateTarget);
      registry.mount(state);

      yield* Effect.flip(Effect.sandbox(settled(registry, state)));
      expect(registry.get(state)._tag).toBe("Failure");
    }),
  );
});

describe("the question calls", () => {
  const writes = [
    { call: "answer", tag: WS_METHODS.questionInboxAnswer, input: { id: "a", optionKey: "yes" } },
    { call: "notNeeded", tag: WS_METHODS.questionInboxNotNeeded, input: { id: "a" } },
    { call: "undo", tag: WS_METHODS.questionInboxUndo, input: { id: "a" } },
    { call: "readyDone", tag: WS_METHODS.readyToTryDone, input: { threadId } },
    { call: "readyUndoDone", tag: WS_METHODS.readyToTryUndoDone, input: { threadId } },
  ] as const;

  it.effect.each(writes)("$call sends its input to $tag", ({ call, tag, input }) =>
    Effect.gen(function* () {
      const server = answering(undefined);
      const { atoms, registry } = yield* makeHarness({ [tag]: server.call });

      yield* atoms[call].run(registry, { environmentId, input: input as never });

      expect(server.sent).toEqual([input]);
    }),
  );

  it.effect.each(writes)("$call is not sent with read access only", ({ call, tag, input }) =>
    Effect.gen(function* () {
      const server = answering(undefined);
      const { atoms, registry } = yield* makeHarness({ [tag]: server.call }, [
        AuthOrchestrationReadScope,
      ]);

      const refusal = yield* atoms[call]
        .run(registry, { environmentId, input: input as never })
        .pipe(Effect.flip);

      expect(refusal).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthOrchestrationOperateScope,
      });
      expect(server.sent).toEqual([]);
    }),
  );

  it.effect("sends one answer at a time for a question, and another question's alongside", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const bothStarted = yield* Deferred.make<void>();
      const sent: Array<unknown> = [];
      const { atoms, registry } = yield* makeHarness({
        [WS_METHODS.questionInboxAnswer]: (input) =>
          Effect.suspend(() => {
            sent.push(input);
            return (
              sent.length === 2 ? Deferred.succeed(bothStarted, undefined) : Effect.void
            ).pipe(Effect.andThen(Deferred.await(release)));
          }),
      });
      const answer = (id: string) =>
        atoms.answer
          .run(registry, { environmentId, input: { id, optionKey: "yes" } })
          .pipe(Effect.forkChild({ startImmediately: true }));

      const calls = [yield* answer("a"), yield* answer("a"), yield* answer("b")];
      yield* Deferred.await(bothStarted);
      yield* Deferred.succeed(release, undefined);
      yield* Effect.forEach(calls, Fiber.join);

      expect(sent).toEqual([
        { id: "a", optionKey: "yes" },
        { id: "b", optionKey: "yes" },
      ]);
    }),
  );

  const reads = [
    { call: "readyOlder", tag: WS_METHODS.readyToTryOlder, input: {}, answer: { items: [] } },
    {
      call: "keptSummary",
      tag: WS_METHODS.threadKeptSummary,
      input: { threadId, completedAt: "2026-12-25T10:00:00.000Z" },
      answer: { text: "kept" },
    },
  ] as const;

  it.effect.each(reads)("$call needs only read access", ({ call, tag, input, answer }) =>
    Effect.gen(function* () {
      const server = answering(answer);
      const { atoms, registry } = yield* makeHarness({ [tag]: server.call }, [
        AuthOrchestrationReadScope,
      ]);

      const result = yield* atoms[call].run(registry, { environmentId, input: input as never });

      expect(result).toEqual(answer);
      expect(server.sent).toEqual([input]);
    }),
  );
});

describe("keptSummaryTarget", () => {
  const completedAt = "2026-03-17T19:20:00.000Z";
  const row = (item: Record<string, unknown>) =>
    ({
      sourceThreadId: "thread-parent",
      item: {
        type: "compaction",
        driver: "claudeAgent",
        status: "completed",
        threadId: "thread-fork",
        completedAt: DateTime.makeUnsafe(completedAt),
        ...item,
      },
    }) as never;

  it("asks the thread that compacted, at the completion time", () => {
    expect(keptSummaryTarget(row({}))).toEqual({ threadId: "thread-parent", completedAt });
  });

  it("asks at the time the harness compacted when the row was written later", () => {
    const compactedAt = "2026-03-17T19:05:00.000Z";
    expect(keptSummaryTarget(row({ compactedAt: DateTime.makeUnsafe(compactedAt) }))).toEqual({
      threadId: "thread-parent",
      completedAt: compactedAt,
    });
  });

  it.each([
    { name: "a running compaction", item: { status: "running", completedAt: null } },
    { name: "a failed one", item: { status: "failed" } },
    { name: "an interrupted one", item: { status: "interrupted" } },
    { name: "one without a completion time", item: { completedAt: null } },
    { name: "a Codex one", item: { driver: "codex" } },
    { name: "an unknown provider's", item: { driver: null } },
    { name: "another kind of item", item: { type: "reasoning" } },
  ])("offers nothing for $name", ({ item }) => {
    expect(keptSummaryTarget(row(item))).toBeNull();
  });
});
