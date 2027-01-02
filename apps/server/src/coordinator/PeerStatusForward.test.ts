import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CoordinatorError, PeerReportResult } from "@t3tools/contracts/coordinator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import * as PeerClient from "../peer/PeerMcpClient.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CoordinatorDirectory } from "./CoordinatorDirectory.ts";
import * as Registry from "./CoordinatorRegistry.ts";
import { usageTestLayer } from "./CoordinatorUsage.testkit.ts";
import * as Forward from "./PeerStatusForward.ts";

const threadId = ThreadId.make("worker");
const epoch = "1970-01-01T00:00:00.000Z";
const remote = {
  environmentId: EnvironmentId.make("work"),
  coordinatorName: "Work",
  matchedBy: "scope",
  createdAt: epoch,
  releasedAt: null,
} as const;
const first = {
  stage: "blocked",
  needs: "answer",
  needsDetail: "Which tag?",
  update: "Waiting",
} as const;
const merged = {
  number: 8,
  title: "Publish",
  repository: "github.com/org/repo",
  state: "merged",
  mergedAt: epoch,
  linkedAt: epoch,
  headSha: "a1",
  checks: "passing",
  url: "https://github.com/org/repo/pull/8",
} as const;

const conflictingDraft = {
  number: 9,
  title: "Follow-up",
  repository: "forge.example/org/repo",
  state: "open",
  mergedAt: null,
  linkedAt: epoch,
  checks: "unknown",
  draft: true,
  conflicting: true,
  url: "https://forge.example/org/repo/pull/9",
} as const;

const encodeCoordinatorError = Schema.encodeSync(CoordinatorError);
const refused = (reason: CoordinatorError["reason"]) => ({
  result: {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(
          encodeCoordinatorError(new CoordinatorError({ reason, detail: "Untrusted peer text" })),
        ),
      },
    ],
  },
});

it.effect.each([
  { outcome: "success" },
  { outcome: "offline" },
  { outcome: "timeout" },
  {
    outcome: "grant_refused",
    reply: refused("grant_refused"),
    message:
      "Recorded here. Work on Box refused the report. Link the machines again to restore status forwarding.",
  },
  {
    outcome: "not_configured",
    reply: refused("not_configured"),
    message:
      "Recorded here. Work on Box has no coordinator now, so this thread no longer reports there.",
  },
  {
    outcome: "tool hidden",
    reply: { error: { code: -32602, message: "Tool 'coordinator_peer_report' not found" } },
    message:
      "Recorded here. Work on Box refused the report. Check that Box supports linked coordinator reports.",
  },
])(
  "records before forwarding once, retrying at the next report on $outcome",
  ({ outcome, reply, message }) => {
    let calls = 0;
    const client = Layer.effect(
      PeerClient.PeerMcpClient,
      Effect.gen(function* () {
        const store = yield* CoordinatorStore.CoordinatorStore;
        const peer = yield* PeerClient.PeerMcpClient;
        return PeerClient.PeerMcpClient.of({
          diagnose: peer.diagnose,
          call: (input) =>
            Effect.gen(function* () {
              const retry = calls++ > 0;
              assert.deepStrictEqual<unknown>(input, {
                tool: "coordinator_peer_report",
                environmentId: "work",
                limits: { runtimeMode: "approval-required", interactionMode: "plan" },
                success: PeerReportResult,
                arguments: {
                  threadId: "worker",
                  title: "Publish",
                  environmentId: "local",
                  environmentLabel: "Laptop",
                  stage: retry ? "done" : "blocked",
                  waitingOn: retry ? null : "Which tag?",
                  question: retry ? null : "Which tag?",
                  pullRequests: [merged, conflictingDraft],
                  spendUsd: 3,
                  reportedAt: retry ? "1970-01-01T00:01:00.000Z" : epoch,
                },
              });
              const facts = yield* store.getFacts(threadId).pipe(Effect.orDie);
              assert.deepStrictEqual(facts.find((fact) => fact.factKey === "status")?.value, {
                threadStatus: "running",
                update: retry ? "Merged" : "Waiting",
                needs: retry ? "nothing" : "answer",
              });
              if (!retry && outcome === "offline")
                return yield* PeerClient.PeerTransportFailure.from({
                  kind: "unreachable",
                  label: "offline",
                  urls: [],
                });
              if (!retry && outcome === "timeout") return yield* Effect.never;
              if (!retry && reply !== undefined) return yield* peer.call(input);
              return { woke: !retry };
            }),
        });
      }),
    ).pipe(
      Layer.provide(PeerClient.layer),
      Layer.provide(
        Layer.mock(PeerLinks)({
          resolve: () =>
            Effect.succeed({
              link: {
                environmentId: remote.environmentId,
                label: "Box",
                urls: ["https://peer.example"],
                access: "auto",
                linkedAt: DateTime.makeUnsafe(0),
                expiresAt: DateTime.makeUnsafe(60000),
                lastReachedAt: null,
                lastError: null,
              },
              url: "https://peer.example",
              token: "fixture",
              capabilities: { repositoryIdentity: true },
            }),
          recordOutcome: () => Effect.void,
        }),
      ),
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            const body = request.body;
            if (body._tag !== "Uint8Array")
              return Effect.die("Expected a JSON request to the peer");
            const { method } = JSON.parse(new TextDecoder().decode(body.body)) as {
              method: string;
            };
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(method === "tools/call" ? JSON.stringify(reply) : null, {
                  status: method === "notifications/initialized" ? 202 : 200,
                  headers: { "mcp-session-id": "session" },
                }),
              ),
            );
          }),
        ),
      ),
    );
    const layer = Forward.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(client, Registry.layer)),
      Layer.provideMerge(
        Layer.mergeAll(
          CoordinatorStore.layer,
          usageTestLayer,
          Layer.mock(EventSinkV2)({}),
          Layer.mock(PeerLinks)({
            list: Effect.succeed([{ environmentId: remote.environmentId } as never]),
          }),
          Layer.mock(ProjectionStoreV2)({
            findThread: () => Effect.succeed(null),
            getThreadShell: (id) => {
              assert.strictEqual(id, threadId);
              return Effect.succeed({ status: "running" } as never);
            },
            getThreadRecords: (id, fields, filter) => {
              assert.deepStrictEqual<unknown>(
                [id, fields, filter],
                [threadId, ["providerTurns"], undefined],
              );
              return Effect.succeed({
                thread: {
                  id,
                  title: "Publish",
                  pullRequests: [
                    {
                      number: 8,
                      host: "github.com",
                      repository: "org/repo",
                      url: merged.url,
                      linkedAt: epoch,
                      snapshot: {
                        title: "Publish",
                        state: "merged",
                        mergedAt: epoch,
                        headSha: "a1",
                      },
                      endedWatch: { headSha: "a1", failedChecks: [], passed: true },
                    },
                    {
                      number: 9,
                      host: "forge.example",
                      repository: "org/repo",
                      url: conflictingDraft.url,
                      linkedAt: epoch,
                      snapshot: {
                        title: "Follow-up",
                        state: "open",
                        isDraft: true,
                        mergeability: "conflicting",
                      },
                    },
                    { source: "stack-dismissed" },
                  ],
                },
                providerTurns: [
                  {
                    model: "model-a",
                    turnTokenUsage: { usageStatus: "complete", inputTokens: 1000000 },
                  },
                ],
              } as never);
            },
          }),
          Layer.mock(ServerEnvironment)({
            getDescriptor: Effect.succeed({ environmentId: "local", label: "Laptop" } as never),
          }),
          Layer.mock(CoordinatorDirectory)({
            peers: Effect.succeed([
              {
                environmentId: remote.environmentId,
                environmentLabel: "Box",
                name: "Work",
                observedAt: epoch,
                scope: { patterns: [], unmatched: false },
                reachable: false,
              },
            ]),
          }),
        ),
      ),
      Layer.provide(SqlitePersistence.layerMemory),
    );
    return Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      const oversight = {
        kind: "remote-oversight",
        id: threadId,
        threadId,
        status: "active",
        createdAt: epoch,
        updatedAt: epoch,
        body: remote,
      } as const;
      yield* store.putRecord(oversight);
      const service = yield* Forward.PeerStatusForward;
      const result = service.report(threadId, first, remote);
      const recorded = { recorded: true, stageIgnored: null, overseer: null } as const;
      if (outcome === "success") {
        assert.deepStrictEqual(yield* result, { ...recorded, woke: true });
      } else {
        const fiber = yield* Effect.forkChild(result);
        if (outcome === "timeout") yield* TestClock.adjust("10 seconds");
        assert.deepStrictEqual(yield* Fiber.join(fiber), {
          ...recorded,
          woke: false,
          message:
            message ?? "Recorded here; Work on Box is unreachable, so it has not seen this yet.",
        });
        assert.strictEqual(calls, 1);
        yield* TestClock.setTime(60000);
        assert.deepStrictEqual(
          yield* service.report(
            threadId,
            { stage: "done", needs: "nothing", update: "Merged" },
            remote,
          ),
          { ...recorded, woke: false },
        );
      }
      assert.strictEqual(calls, outcome === "success" ? 1 : 2);
      assert.strictEqual(
        Option.getOrThrow(yield* store.getRecord("remote-oversight", threadId)).status,
        outcome === "not_configured" ? "ended" : "active",
      );
      assert.deepStrictEqual(yield* (yield* CoordinatorStore.CoordinatorStore).listLinks(), []);
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  { written: null, stage: "done" },
  { written: 30000, stage: null },
])(
  "forwards stage $stage for a done thread the person wrote to at $written",
  ({ written, stage }) => {
    const sent: unknown[] = [];
    const parents: unknown[] = [];
    const layer = Forward.layer.pipe(
      Layer.provideMerge(Registry.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          CoordinatorStore.layer,
          usageTestLayer,
          Layer.mock(EventSinkV2)({}),
          Layer.mock(PeerLinks)({}),
          Layer.mock(PeerClient.PeerMcpClient)({
            call: ((input: {
              readonly arguments: { readonly stage: unknown; readonly parentThreadId?: unknown };
            }) =>
              Effect.sync(() => {
                sent.push(input.arguments.stage);
                parents.push(input.arguments.parentThreadId);
                return { woke: true };
              })) as never,
          }),
          Layer.mock(ProjectionStoreV2)({
            findThread: () => Effect.succeed(null),
            getThreadShell: () =>
              Effect.succeed({
                status: "running",
                latestUserAuthoredMessageAt: written === null ? null : DateTime.makeUnsafe(written),
              } as never),
            getThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: threadId,
                  title: "Publish",
                  settledOverride: null,
                  unsettledAt: null,
                  archivedAt: null,
                  deletedAt: null,
                  lineage: {
                    parentThreadId: "thread:lead",
                    relationshipToParent: "subagent",
                  },
                },
                providerTurns: [],
              } as never),
          }),
          Layer.mock(ServerEnvironment)({
            getDescriptor: Effect.succeed({ environmentId: "local", label: "Laptop" } as never),
          }),
          Layer.mock(CoordinatorDirectory)({}),
        ),
      ),
      Layer.provide(SqlitePersistence.layerMemory),
    );
    return Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putFact({
        threadId,
        factKey: "stage.status-tool",
        value: { stage: "done", step: null, stageSource: "status-tool" },
        source: "status-tool",
        observedAt: epoch,
        budgetSeconds: null,
      });
      yield* store.putRecord({
        kind: "remote-oversight",
        id: threadId,
        threadId,
        status: "active",
        createdAt: epoch,
        updatedAt: epoch,
        body: remote,
      });
      yield* TestClock.setTime(60000);
      const service = yield* Forward.PeerStatusForward;
      yield* service.report(threadId, { needs: "nothing", update: "Looking" }, remote);
      assert.deepStrictEqual(sent, [stage]);
      assert.deepStrictEqual(parents, ["thread:lead"]);
    }).pipe(Effect.provide(layer));
  },
);
