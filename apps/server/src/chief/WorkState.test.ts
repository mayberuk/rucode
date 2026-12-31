import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import {
  OWN_ENVIRONMENT,
  stubEnvironment,
  decodeAnswer,
} from "../coordinator/CoordinatorGrant.testkit.ts";
import { expect, expectTypeOf, it } from "@effect/vitest";
import type { CoordinatorLive } from "../coordinator/CoordinatorLive.ts";
import type { PeerLinks } from "../peer/PeerLinks.ts";
import { EnvironmentId, ThreadId, EventId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ChiefCard, ChiefWorkRef } from "@t3tools/contracts/chief";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as WorkState from "./WorkState.ts";
import * as Services from "./services.ts";

it("provides both peer services to Chief in the live coordinator layer", () => {
  type Peers = PeerLinks | PeerMcpClient.PeerMcpClient;
  expectTypeOf<Extract<Layer.Success<typeof CoordinatorLive>, Peers>>().toEqualTypeOf<Peers>();
});

const here = OWN_ENVIRONMENT;
const there = EnvironmentId.make("there");
const thread: ChiefWorkRef = { environmentId: here, kind: "thread", id: "build" };
const pr: ChiefWorkRef = {
  environmentId: here,
  kind: "pull-request",
  id: "pr",
  url: "https://example.com/project/pull/1",
};
const base = Layer.merge(
  CoordinatorStore.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironment, stubEnvironment),
).pipe(Layer.provide(Sqlite.layerMemory));

it.effect(
  "reads a pull request's state, and neither its commits nor the questions written in the chat",
  () =>
    Effect.gen(function* () {
      const layer = WorkState.layer.pipe(
        Layer.provideMerge(
          ProjectionStore.layer.pipe(
            Layer.provide(Layer.merge(NodeCrypto.layerDigest, Sqlite.layerMemory)),
          ),
        ),
        Layer.provide(base),
      );
      yield* Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const work = yield* Services.WorkState;
        const threadId = ThreadId.make(thread.id);
        const time = yield* DateTime.now;
        const at = DateTime.formatIso(time);
        const initial = makeThread(threadId, time, {
          openQuestions: [
            {
              key: "495f0d454e96ac9f",
              summary: "Ship?",
              text: "Ship?",
              kind: "needs-your-call",
              runId: RunId.make("turn"),
              firstAskedAt: time,
            },
          ],
        });
        yield* projections.apply(threadCreatedEvent("created", initial));
        const sync = (state: "open" | "closed" | "merged", headSha: string) =>
          projections.apply({
            id: EventId.make(`sync:${state}:${headSha}`),
            threadId,
            type: "thread.pull-request-synced",
            occurredAt: time,
            payload: {
              ...initial,
              openQuestions: headSha === "a" ? initial.openQuestions : [],
              pullRequests: [
                {
                  host: "example.com",
                  repository: "org/project",
                  number: 1,
                  url: pr.url ?? "",
                  source: "manual",
                  linkedAt: at,
                  stack: null,
                  snapshot: {
                    state,
                    headSha,
                    title: "Build",
                    headBranch: "build",
                    baseBranch: "main",
                    isDraft: false,
                    updatedAt: at,
                    syncedAt: at,
                  },
                },
              ],
            },
          });
        yield* sync("open", "a");
        const before = yield* work.read([thread, pr]);
        yield* projections.apply({
          id: EventId.make("answered"),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: time,
          payload: { ...initial, openQuestions: [] },
        });
        yield* sync("open", "b");
        const after = yield* work.read([thread, pr]);
        expect(after[0]).toEqual(before[0]);
        expect(after[1]).toEqual(before[1]);
        expect(after[1]).toMatchObject({ known: true, ended: null });
        for (const state of ["closed", "merged"] as const) {
          yield* sync(state, "b");
          expect((yield* work.read([pr]))[0]).toMatchObject({ known: true, ended: state });
        }
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "batches linked work by server, preserving order and returning unknown for an unavailable server",
  () =>
    Effect.gen(function* () {
      const calls: unknown[] = [];
      const missing = EnvironmentId.make("offline");
      const layer = WorkState.layer.pipe(
        Layer.provide(
          Layer.succeed(PeerMcpClient.PeerMcpClient, {
            diagnose: () => Effect.die("unused"),
            call: (input) => {
              calls.push([input.environmentId, input.tool, input.arguments]);
              if (input.environmentId === missing)
                return Effect.fail(
                  new OrchestratorMcpFailure({ code: "orchestration_error", message: "offline" }),
                );
              return decodeAnswer(input.success, {
                fingerprint: "open",
                more: [{ fingerprint: "merged", ended: "merged" }],
              });
            },
          }),
        ),
        Layer.provide(base),
      );
      const first = { ...thread, environmentId: there };
      const second = { ...pr, environmentId: there };
      const unreachable = { ...thread, environmentId: missing };
      const work = yield* Services.WorkState.pipe(Effect.provide(layer));
      expect(yield* work.read([first, unreachable, second])).toEqual([
        { ref: first, known: true, ended: null, fingerprint: "open" },
        { ref: unreachable, known: false, ended: null, fingerprint: "" },
        { ref: second, known: true, ended: "merged", fingerprint: "merged" },
      ]);
      expect(calls).toHaveLength(2);
      expect(calls).toContainEqual([there, "chief_work_state", { ref: first, more: [second] }]);
    }),
);

it.effect("polls every five seconds only while there is linked work on a live card", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const layer = WorkState.layer.pipe(
      Layer.provide(
        Layer.succeed(PeerMcpClient.PeerMcpClient, {
          diagnose: () => Effect.die("unused"),
          call: (input) =>
            Effect.suspend(() => {
              calls.push(input.environmentId);
              return decodeAnswer(input.success, { fingerprint: "new" });
            }),
        }),
      ),
      Layer.provideMerge(base),
    );
    yield* Effect.gen(function* () {
      const work = yield* Services.WorkState;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const changes: ChiefWorkRef[] = [];
      yield* Stream.runForEach(work.changes, (ref) =>
        Effect.sync(() => {
          changes.push(ref);
        }),
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("4 minutes");
      expect(calls).toEqual([]);
      const linked = { ...thread, environmentId: there };
      const at = "1970-01-01T00:00:00.000Z";
      const save = (status: ChiefCard["status"]) =>
        store.putRecord({
          kind: "chief-card",
          id: "1",
          createdAt: at,
          updatedAt: at,
          threadId: null,
          status,
          body: {
            id: "1",
            kind: "message",
            workspaceId: null,
            from: "Build",
            short: "Send",
            text: "Send this",
            why: "",
            options: [],
            otherwise: null,
            askAgainAt: null,
            irreversible: false,
            refs: [linked],
            fingerprints: ["old"],
            askedAt: at,
            status,
            laterUntil: null,
            answer: null,
            always: null,
            draft: { to: "Ops", text: "Hello" },
          },
        });
      yield* save("open");
      yield* TestClock.adjust("4999 millis");
      expect(calls).toEqual([]);
      yield* TestClock.adjust("1 milli");
      expect(calls).toEqual([there]);
      expect(changes).toMatchObject([linked]);
      yield* save("withdrawn");
      yield* TestClock.adjust("4 minutes");
      expect(calls).toEqual([there]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("does not ask a login again while its last reply is still awaited", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const slow = EnvironmentId.make("slow");
    const reply = yield* Deferred.make<void>();
    const layer = WorkState.layer.pipe(
      Layer.provide(
        Layer.succeed(PeerMcpClient.PeerMcpClient, {
          diagnose: () => Effect.die("unused"),
          call: (input) =>
            Effect.suspend(() => {
              calls.push(input.environmentId);
              return Effect.andThen(
                input.environmentId === slow ? Deferred.await(reply) : Effect.void,
                decodeAnswer(input.success, { fingerprint: "open" }),
              );
            }),
        }),
      ),
      Layer.provideMerge(base),
    );
    yield* Effect.gen(function* () {
      const work = yield* Services.WorkState;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const at = "1970-01-01T00:00:00.000Z";
      yield* store.putRecord({
        kind: "chief-card",
        id: "1",
        createdAt: at,
        updatedAt: at,
        threadId: null,
        status: "open",
        body: {
          id: "1",
          kind: "message",
          workspaceId: null,
          from: "Build",
          short: "Send",
          text: "Send this",
          why: "",
          options: [],
          otherwise: null,
          askAgainAt: null,
          irreversible: false,
          refs: [
            { ...thread, environmentId: slow },
            { ...thread, environmentId: there },
          ],
          askedAt: at,
          status: "open",
          laterUntil: null,
          answer: null,
          always: null,
          draft: { to: "Ops", text: "Hello" },
        },
      });
      yield* Stream.runDrain(work.changes).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("9 seconds");
      // The slow login is asked once, and it does not hold up the other one.
      expect(calls.filter((id) => id === slow)).toHaveLength(1);
      yield* TestClock.adjust("1 second");
      expect(calls.filter((id) => id === there)).toHaveLength(2);
      yield* Deferred.succeed(reply, undefined);
    }).pipe(Effect.provide(layer));
  }),
);
