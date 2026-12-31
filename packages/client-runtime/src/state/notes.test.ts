import {
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { vi } from "vite-plus/test";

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
import { createNoteEnvironmentAtoms } from "./notes.ts";

const ENVIRONMENT = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("notes-environment"),
  label: "Notes environment",
  httpBaseUrl: "https://notes.example.test",
  wsBaseUrl: "wss://notes.example.test",
});
const environmentId = ENVIRONMENT.environmentId;

const LIST_INPUT = { tab: "open", today: "2026-12-25" } as const;

const listOf = (flags: { filling?: boolean; checking?: boolean }) => ({
  rows: [
    { key: "settled", filling: false, checking: false },
    { key: "watched", filling: false, checking: false, ...flags },
  ],
  nextCursor: null,
  pickedUp: [],
});

const noteWith = (flags: { filling?: boolean; repeatOf?: { key: string; state: string } }) => ({
  key: "watched",
  filling: false,
  repeatOf: null,
  ...flags,
});

type Client = Record<string, (input: unknown) => Effect.Effect<unknown>>;

const makeHarness = Effect.fn("TestNotes.makeHarness")(function* (
  client: Client,
  scope: AuthEnvironmentScope = AuthSourceControlWriteScope,
) {
  const state: SupervisorConnectionState = {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
  };
  const session = {
    client,
    initialConfig: Effect.succeed({ environment: { capabilities: {} } }),
  } as unknown as RpcSession.RpcSession;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: ENVIRONMENT,
    state: yield* SubscriptionRef.make(state),
    session: yield* SubscriptionRef.make(Option.some(session)),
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
    scopes: [scope],
  } satisfies AuthSessionState;
  const atoms = createNoteEnvironmentAtoms(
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
  return { atoms, registry };
});

const fakeTimers = Effect.acquireRelease(
  Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
  () => Effect.sync(() => vi.useRealTimers()),
);

/** The answer once no read is in flight. */
const settled = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) =>
  AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
    Effect.tap(() => Effect.yieldNow),
  );

/** Answers each read in turn, repeating the last one. */
const answering = (...answers: ReadonlyArray<unknown>) => {
  const reads: Array<unknown> = [];
  return {
    reads,
    read: (input: unknown) =>
      Effect.sync(() => {
        reads.push(input);
        return answers[Math.min(reads.length, answers.length) - 1];
      }),
  };
};

describe("note reads", () => {
  it.effect.each([
    { busy: "a row is being filled in", flags: { filling: true } },
    { busy: "a row is being checked", flags: { checking: true } },
  ])("refreshes the list every 2 seconds while $busy, then stops", ({ flags }) =>
    Effect.gen(function* () {
      yield* fakeTimers;
      const server = answering(listOf(flags), listOf(flags), listOf({}));
      const { atoms, registry } = yield* makeHarness({ [WS_METHODS.notesList]: server.read });
      const list = atoms.list({ environmentId, input: LIST_INPUT });
      registry.mount(list);

      expect(yield* settled(registry, list)).toEqual(listOf(flags));
      vi.advanceTimersByTime(1_999);
      yield* settled(registry, list);
      expect(server.reads).toEqual([LIST_INPUT]);

      vi.advanceTimersByTime(1);
      yield* settled(registry, list);
      expect(server.reads).toHaveLength(2);

      vi.advanceTimersByTime(2_000);
      expect(yield* settled(registry, list)).toEqual(listOf({}));
      expect(server.reads).toHaveLength(3);

      vi.advanceTimersByTime(60_000);
      yield* settled(registry, list);
      expect(server.reads).toHaveLength(3);
    }),
  );

  it.effect.each([
    { busy: "it is being filled in", flags: { filling: true }, reads: 2 },
    {
      busy: "its repeat is being checked",
      flags: { repeatOf: { key: "old", state: "checking" } },
      reads: 2,
    },
    {
      busy: "its repeat check ended unclear",
      flags: { repeatOf: { key: "old", state: "unclear" } },
      reads: 1,
    },
  ])("reads the open note $reads times within 2 seconds when $busy", ({ flags, reads }) =>
    Effect.gen(function* () {
      yield* fakeTimers;
      const server = answering(noteWith(flags), noteWith({}));
      const { atoms, registry } = yield* makeHarness({ [WS_METHODS.notesGet]: server.read });
      const note = atoms.get({ environmentId, input: { key: "watched" } });
      registry.mount(note);

      yield* settled(registry, note);
      vi.advanceTimersByTime(2_000);
      yield* settled(registry, note);

      expect(server.reads).toEqual(Array.from({ length: reads }, () => ({ key: "watched" })));
    }),
  );

  it.effect("stops refreshing a busy list once nothing shows it", () =>
    Effect.gen(function* () {
      yield* fakeTimers;
      const server = answering(listOf({ filling: true }));
      const { atoms, registry } = yield* makeHarness({ [WS_METHODS.notesList]: server.read });
      const list = atoms.list({ environmentId, input: LIST_INPUT });
      const unmount = registry.mount(list);
      yield* settled(registry, list);

      unmount();
      yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
      vi.advanceTimersByTime(60_000);

      expect(server.reads).toHaveLength(1);
    }),
  );

  it.effect("does not restart a first read that takes longer than 2 seconds", () =>
    Effect.gen(function* () {
      yield* fakeTimers;
      const answer = yield* Deferred.make<unknown>();
      let reads = 0;
      const { atoms, registry } = yield* makeHarness({
        [WS_METHODS.notesList]: () =>
          Effect.suspend(() => {
            reads += 1;
            return Deferred.await(answer);
          }),
      });
      const list = atoms.list({ environmentId, input: LIST_INPUT });
      registry.mount(list);
      yield* Effect.yieldNow;

      vi.advanceTimersByTime(10_000);
      yield* Deferred.succeed(answer, listOf({}));

      expect(yield* settled(registry, list)).toEqual(listOf({}));
      expect(reads).toBe(1);
    }),
  );

  it.effect("shows a failed read against a server that has no notes calls", () =>
    Effect.gen(function* () {
      yield* fakeTimers;
      let reads = 0;
      const { atoms, registry } = yield* makeHarness({
        [WS_METHODS.notesList]: () =>
          Effect.suspend(() => {
            reads += 1;
            return Effect.die("Unknown request tag: notes.list");
          }),
      });
      const list = atoms.list({ environmentId, input: LIST_INPUT });
      registry.mount(list);

      yield* Effect.flip(Effect.sandbox(settled(registry, list)));
      vi.advanceTimersByTime(60_000);
      yield* Effect.yieldNow;

      const result = registry.get(list);
      expect({ tag: result._tag, waiting: result.waiting, reads }).toEqual({
        tag: "Failure",
        waiting: false,
        reads: 1,
      });
    }),
  );
});

describe("note calls", () => {
  const writes = [
    { call: "add", tag: WS_METHODS.notesAdd, input: { said: "Note that", flag: false } },
    { call: "start", tag: WS_METHODS.notesStart, input: { key: "a" } },
    { call: "stop", tag: WS_METHODS.notesStop, input: { key: "a" } },
    { call: "setStatus", tag: WS_METHODS.notesSetStatus, input: { key: "a", status: "closed" } },
    { call: "later", tag: WS_METHODS.notesLater, input: { key: "a", today: "2026-12-25" } },
    {
      call: "setComesBack",
      tag: WS_METHODS.notesSetComesBack,
      input: { key: "a", comesBack: null, someday: true },
    },
    {
      call: "answer",
      tag: WS_METHODS.notesAnswer,
      input: { key: "a", question: "Which?", answer: "Left" },
    },
    {
      call: "edit",
      tag: WS_METHODS.notesEdit,
      input: { key: "a", title: "Tidy", said: "New words", kind: "idea" },
    },
  ] as const;

  it.effect("reads a shown list again after a write succeeds", () =>
    Effect.gen(function* () {
      const list = answering({ rows: [], nextCursor: null, pickedUp: [] });
      const write = answering({ key: "a" });
      const { atoms, registry } = yield* makeHarness({
        [WS_METHODS.notesList]: list.read,
        [WS_METHODS.notesAdd]: write.read,
      });
      const read = atoms.list({ environmentId, input: { tab: "open", today: "2026-12-25" } });
      registry.mount(read);
      yield* settled(registry, read);
      expect(list.reads).toHaveLength(1);

      yield* atoms.add.run(registry, { environmentId, input: { said: "Note that", flag: false } });
      yield* settled(registry, read);

      expect(list.reads).toHaveLength(2);
    }),
  );

  it.effect.each(writes)("$call sends its input to $tag", ({ call, tag, input }) =>
    Effect.gen(function* () {
      const server = answering({ key: "a" });
      const { atoms, registry } = yield* makeHarness({ [tag]: server.read });

      const reply = yield* atoms[call].run(registry, {
        environmentId,
        input: input as never,
      });

      expect<unknown>(reply).toEqual({ key: "a" });
      expect(server.reads).toEqual([input]);
    }),
  );

  it.effect.each(writes)("$call is not sent with read access only", ({ call, tag, input }) =>
    Effect.gen(function* () {
      const server = answering({ key: "a" });
      const { atoms, registry } = yield* makeHarness(
        { [tag]: server.read },
        AuthOrchestrationReadScope,
      );

      const refusal = yield* atoms[call]
        .run(registry, { environmentId, input: input as never })
        .pipe(Effect.flip);

      expect(refusal).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthSourceControlWriteScope,
      });
      expect(server.reads).toEqual([]);
    }),
  );

  it.effect.each([
    { call: "five", tag: WS_METHODS.notesFive, input: { today: "2026-12-25" } },
    { call: "search", tag: WS_METHODS.notesSearch, input: { query: "sidebar" } },
  ] as const)("$call reads $tag", ({ call, tag, input }) =>
    Effect.gen(function* () {
      const server = answering([]);
      const { atoms, registry } = yield* makeHarness({ [tag]: server.read });
      const read = atoms[call]({ environmentId, input: input as never }) as Atom.Atom<
        AsyncResult.AsyncResult<unknown, Error>
      >;
      registry.mount(read);

      expect(yield* settled(registry, read)).toEqual([]);
      expect(server.reads).toEqual([input]);
    }),
  );
});
