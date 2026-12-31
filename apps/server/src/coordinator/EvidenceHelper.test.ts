import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorCallId,
  type CoordinatorCall,
  type EvidenceSource,
  type RaiseCallParameters,
} from "@t3tools/contracts/coordinator";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { usageTestLayer } from "./CoordinatorUsage.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CoordinatorCalls, layer as callsLayer } from "./CoordinatorCalls.ts";
import { layer as directoryLayer } from "./CoordinatorDirectory.ts";
import { layer as grantLayer } from "./CoordinatorGrant.ts";
import { noLinkedEnvironments } from "./CoordinatorGrant.testkit.ts";
import { CoordinatorRegistry, layer as registryLayer } from "./CoordinatorRegistry.ts";
import { EvidenceHelper, layer as helperLayer } from "./EvidenceHelper.ts";

const MAIN_CHECKOUT = "/work/main-checkout";
const START = "2026-12-13T10:30:00.000Z";
const coordinator = ThreadId.make("thread:coordinator");
const worker = ThreadId.make("thread:worker");
const stranger = ThreadId.make("thread:stranger");
const helperId = ThreadId.make("thread:helper");
const coordinatorProject = ProjectId.make("project:coordinator");
const otherProject = ProjectId.make("project:other");
const provider = ProviderInstanceId.make("claudeAgent");
const person = { kind: "person" } as const;
const asCoordinator = { kind: "thread", threadId: coordinator } as const;

const platform = ServerSettings.ServerSettingsService.layerTest().pipe(
  Layer.provideMerge(ServerConfig.layerTest(MAIN_CHECKOUT, { prefix: "coordinator-test-" })),
  Layer.provideMerge(NodeServices.layer),
);

const infra = Layer.mergeAll(EventSink.layer, CoordinatorStore.layer, usageTestLayer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(platform),
);
const registryTestLayer = registryLayer.pipe(
  Layer.provide(
    directoryLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(PeerLinks)({ disabled: "Linked environments are off here." }),
          Layer.mock(PeerMcpClient)({}),
        ),
      ),
    ),
  ),
  Layer.provideMerge(infra),
);
const testLayer = callsLayer.pipe(
  Layer.provideMerge(grantLayer.pipe(Layer.provideMerge(registryTestLayer))),
  Layer.provide(noLinkedEnvironments),
);

const threadCreated = (
  id: ThreadId,
  projectId: ProjectId,
  parent: ThreadId | null = null,
  createdBy: "user" | "system" = "user",
) => {
  const now = DateTime.makeUnsafe(START);
  return {
    type: "thread.created",
    id: EventId.make(`event:${id}:created`),
    threadId: id,
    occurredAt: now,
    payload: {
      createdBy,
      creationSource: "web",
      id,
      projectId,
      title: `Title of ${id}`,
      providerInstanceId: provider,
      modelSelection: { instanceId: provider, model: "claude-opus-5-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: parent, relationshipToParent: null, rootThreadId: parent ?? id },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  } satisfies OrchestrationV2DomainEvent;
};

const source: EvidenceSource = {
  kind: "repo",
  ref: "docs/internals/01_architecture.md",
  label: "Architecture doc",
};

const draft = (): RaiseCallParameters => ({
  threadId: worker,
  class: "direction",
  question: "Merge the grant docs now?",
  options: [
    { key: "merge", label: "Merge now" },
    { key: "wait", label: "Wait for review" },
  ],
  recommended: "merge",
  why: [
    { text: "Every check is green.", source },
    { text: "Only documentation changes.", source },
  ],
  rejected: [{ option: "wait", text: "Nothing is left to review." }],
  reverse: {
    reversible: true,
    how: "Revert the merge commit.",
    cost: "One extra commit",
    undoEstimate: "2 min",
  },
  evidence: [{ label: "Checks are green", tone: "info", source }],
  evidenceNote: "none",
  comparison: null,
  dispatchDecision: null,
  grantRequest: null,
  outsideGrantReason: "Merging is left to the person.",
});

/** The coordinator thread exists and is set; each launch creates `thread:helper` and records its input. */
const world = (options: { readonly ingest: boolean }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(START));
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.write({
      events: [
        threadCreated(coordinator, coordinatorProject),
        threadCreated(worker, coordinatorProject),
      ],
    });
    const registry = yield* CoordinatorRegistry;
    yield* registry.setCoordinatorThread(coordinator);
    if (options.ingest) {
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putSetting(
        "coordinatorProfile",
        {
          name: "Personal",
          scope: { patterns: [], unmatched: true },
          providerInstanceId: provider,
          model: "claude-opus-5-5",
          dailyBudgetUsd: 50,
          createdAt: START,
        },
        START,
      );
      yield* registry.start();
    }

    const launched: ThreadLaunch.ThreadLaunchInput[] = [];
    const archived: Array<{ type: string; threadId: unknown }> = [];
    const helper = yield* EvidenceHelper.pipe(
      Effect.provide(
        helperLayer.pipe(
          Layer.provide(
            Layer.mock(ThreadLaunch.ThreadLaunchService)({
              launch: (input) =>
                Effect.gen(function* () {
                  launched.push(input);
                  // The running ingest links the helper as soon as the thread exists, before gather says what it is.
                  const linked = options.ingest
                    ? yield* registry.changes.pipe(
                        Stream.filter(
                          (change) =>
                            change.kind === "record-changed" && change.threadId === helperId,
                        ),
                        Stream.take(1),
                        Stream.runDrain,
                        Effect.forkChild({ startImmediately: true }),
                      )
                    : null;
                  yield* sink.write({
                    events: [
                      threadCreated(
                        helperId,
                        input.projectId,
                        input.parentThreadId ?? null,
                        "system",
                      ),
                    ],
                  });
                  if (linked !== null) yield* Fiber.join(linked);
                  return {
                    threadId: helperId,
                    resumed: false,
                    projection: {} as unknown as OrchestrationV2ThreadProjection,
                  };
                }).pipe(Effect.orDie),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Effect.sync(() => {
                  archived.push({
                    type: command.type,
                    threadId: "threadId" in command ? command.threadId : null,
                  });
                  return {} as never;
                }),
            }),
          ),
        ),
      ),
    );
    return { helper, registry, launched, archived, calls: yield* CoordinatorCalls };
  });

const begin = world({ ingest: false });

const waitingCall = (calls: CoordinatorCalls["Service"]) =>
  Effect.map(calls.raise({ kind: "person" }, draft()), ({ call }) => call);

const failureOf = <A, E extends { readonly reason: string }>(result: Result.Result<A, E>) =>
  Result.isFailure(result) ? result.failure.reason : "succeeded";

const reload = (calls: CoordinatorCalls["Service"], id: CoordinatorCallId) =>
  Effect.map(calls.list({ limit: 100 }), (all): CoordinatorCall => all.find((c) => c.id === id)!);

const ask = { question: "Is the grant doc accurate?", workTools: true } as const;
const item = (text: string) => ({ text, source });

describe("EvidenceHelper.gather", () => {
  it.effect("launches one Sonnet helper under the coordinator with the question and rules", () =>
    Effect.gen(function* () {
      const { helper, launched } = yield* begin;
      const result = yield* helper.gather(asCoordinator, ask);

      assert.strictEqual(result.helperThreadId, helperId);
      assert.strictEqual(launched.length, 1);
      const input = launched[0]!;
      assert.strictEqual(input.modelSelection.instanceId, "claudeAgent");
      assert.match(input.modelSelection.model, /^claude-sonnet-/);
      assert.strictEqual(input.parentThreadId, coordinator);
      assert.strictEqual(input.projectId, coordinatorProject);
      assert.strictEqual(input.interactionMode, "default");
      assert.deepStrictEqual(input.workspaceStrategy, { type: "root" });
      assert.strictEqual(input.creationSource, "server");
      assert.strictEqual(input.title, "Evidence: Is the grant doc accurate?");
      const text = input.initialMessage!.text;
      assert.isTrue(text.startsWith("Is the grant doc accurate?"));
      assert.include(text, "repo, design decisions and memory");
      assert.include(text, "common-sense");
      assert.include(text, "Slack, Confluence and Jira");
      assert.include(text, "mcp-gateway");
      assert.include(text, "coordinator_attach_evidence");
      assert.include(text, "at most 12 items");
      assert.include(text, "Never post, write or change anything.");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("leaves the gateway line out when work tools are off", () =>
    Effect.gen(function* () {
      const { helper, launched } = yield* begin;
      yield* helper.gather(asCoordinator, { ...ask, workTools: false });

      const text = launched[0]!.initialMessage!.text;
      assert.notInclude(text, "mcp-gateway");
      assert.notInclude(text, "Slack");
      assert.notInclude(text, "noWorkToolEvidence");
      assert.include(text, "coordinator_attach_evidence");
      assert.include(text, "Never post, write or change anything.");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("cuts the title at 60 characters and keeps the whole question in the message", () =>
    Effect.gen(function* () {
      const { helper, launched } = yield* begin;
      const question = `${"a".repeat(60)}TAIL`;
      yield* helper.gather(asCoordinator, { ...ask, question });

      assert.strictEqual(launched[0]!.title, `Evidence: ${"a".repeat(60)}`);
      assert.isTrue(launched[0]!.initialMessage!.text.startsWith(question));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("keeps a title of exactly 60 characters whole", () =>
    Effect.gen(function* () {
      const { helper, launched } = yield* begin;
      yield* helper.gather(asCoordinator, { ...ask, question: "b".repeat(60) });
      assert.strictEqual(launched[0]!.title, `Evidence: ${"b".repeat(60)}`);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("launches in the project that was asked for", () =>
    Effect.gen(function* () {
      const { helper, launched } = yield* begin;
      yield* helper.gather(person, { ...ask, projectId: otherProject });
      assert.strictEqual(launched[0]!.projectId, otherProject);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("links the helper to the coordinator as an evidence helper the coordinator made", () =>
    Effect.gen(function* () {
      const { helper, registry } = yield* begin;
      yield* helper.gather(asCoordinator, ask);

      const record = yield* registry.record(helperId);
      assert.strictEqual(record.link.reason, "evidence-helper");
      assert.strictEqual(record.link.overseerThreadId, coordinator);
      assert.strictEqual(record.link.createdBy, "coordinator");
      assert.strictEqual(record.link.releasedAt, null);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("narrows the link the ingest made when the helper was launched", () =>
    Effect.gen(function* () {
      const { helper, registry, calls } = yield* world({ ingest: true });
      const call = yield* waitingCall(calls);

      const result = yield* helper.gather(asCoordinator, { ...ask, callId: call.id });

      assert.strictEqual(result.helperThreadId, helperId);
      assert.strictEqual((yield* reload(calls, call.id)).helperThreadId, helperId);
      assert.strictEqual((yield* registry.record(helperId)).link.reason, "evidence-helper");
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("records the helper on the call it was asked for", () =>
    Effect.gen(function* () {
      const { helper, calls } = yield* begin;
      const call = yield* waitingCall(calls);
      yield* helper.gather(asCoordinator, { ...ask, callId: call.id });

      assert.strictEqual((yield* reload(calls, call.id)).helperThreadId, helperId);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("launches nothing for a call that does not exist", () =>
    Effect.gen(function* () {
      const { helper, launched } = yield* begin;
      const result = yield* helper
        .gather(asCoordinator, { ...ask, callId: CoordinatorCallId.make("call_missing") })
        .pipe(Effect.result);

      assert.strictEqual(failureOf(result), "not_found");
      assert.strictEqual(launched.length, 0);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses another thread and launches nothing", () =>
    Effect.gen(function* () {
      const { helper, launched } = yield* begin;
      const result = yield* helper
        .gather({ kind: "thread", threadId: stranger }, ask)
        .pipe(Effect.result);

      assert.strictEqual(failureOf(result), "grant_refused");
      assert.strictEqual(launched.length, 0);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("fails not_configured while no coordinator thread is set", () =>
    Effect.gen(function* () {
      const { helper, registry, launched } = yield* begin;
      yield* registry.setCoordinatorThread(null);
      const result = yield* helper.gather(person, ask).pipe(Effect.result);

      assert.strictEqual(failureOf(result), "not_configured");
      assert.strictEqual(launched.length, 0);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("EvidenceHelper.attach", () => {
  const withHelperCall = Effect.gen(function* () {
    const world = yield* begin;
    const call = yield* waitingCall(world.calls);
    yield* world.helper.gather(asCoordinator, { ...ask, callId: call.id });
    return { ...world, call };
  });

  it.effect("appends the items after the call's own evidence and archives the helper", () =>
    Effect.gen(function* () {
      const { helper, calls, call, archived } = yield* withHelperCall;
      const result = yield* helper.attach(helperId, {
        callId: call.id,
        items: [item("The doc matches the code."), item("Nothing else cites it.")],
        noWorkToolEvidence: false,
      });

      assert.strictEqual(result.attached, 2);
      const after = yield* reload(calls, call.id);
      assert.deepStrictEqual(
        after.evidence.map(({ label, tone }) => ({ label, tone })),
        [
          { label: "Checks are green", tone: "info" },
          { label: "The doc matches the code.", tone: "info" },
          { label: "Nothing else cites it.", tone: "info" },
        ],
      );
      assert.deepStrictEqual(after.evidence[1]!.source, source);
      assert.strictEqual(after.evidenceNote, "none");
      assert.deepStrictEqual(archived, [{ type: "thread.archive", threadId: helperId }]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("finds the call from the helper thread when no call id is given", () =>
    Effect.gen(function* () {
      const { helper, calls, call } = yield* withHelperCall;
      yield* helper.attach(helperId, {
        items: [item("Found by thread.")],
        noWorkToolEvidence: false,
      });
      assert.strictEqual((yield* reload(calls, call.id)).evidence.length, 2);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a thread other than the call's helper and changes nothing", () =>
    Effect.gen(function* () {
      const { helper, calls, call, archived } = yield* withHelperCall;
      const result = yield* helper
        .attach(stranger, {
          callId: call.id,
          items: [item("Planted.")],
          noWorkToolEvidence: true,
        })
        .pipe(Effect.result);

      assert.strictEqual(failureOf(result), "grant_refused");
      const after = yield* reload(calls, call.id);
      assert.strictEqual(after.evidence.length, 1);
      assert.strictEqual(after.evidenceNote, "none");
      assert.deepStrictEqual(archived, []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a thread that no call names when no call id is given", () =>
    Effect.gen(function* () {
      const { helper, archived } = yield* withHelperCall;
      const result = yield* helper
        .attach(stranger, { items: [item("Planted.")], noWorkToolEvidence: false })
        .pipe(Effect.result);

      assert.strictEqual(failureOf(result), "grant_refused");
      assert.deepStrictEqual(archived, []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a call that has no helper yet", () =>
    Effect.gen(function* () {
      const { helper, calls } = yield* begin;
      const call = yield* waitingCall(calls);
      const result = yield* helper
        .attach(helperId, { callId: call.id, items: [item("Early.")], noWorkToolEvidence: false })
        .pipe(Effect.result);
      assert.strictEqual(failureOf(result), "grant_refused");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("fails not_found for a call that does not exist", () =>
    Effect.gen(function* () {
      const { helper } = yield* begin;
      const result = yield* helper
        .attach(helperId, {
          callId: CoordinatorCallId.make("call_missing"),
          items: [],
          noWorkToolEvidence: false,
        })
        .pipe(Effect.result);
      assert.strictEqual(failureOf(result), "not_found");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("marks the call no-work-tool-evidence when the helper found none", () =>
    Effect.gen(function* () {
      const { helper, calls, call } = yield* withHelperCall;
      const result = yield* helper.attach(helperId, {
        callId: call.id,
        items: [],
        noWorkToolEvidence: true,
      });

      assert.strictEqual(result.attached, 0);
      const after = yield* reload(calls, call.id);
      assert.strictEqual(after.evidenceNote, "no-work-tool-evidence");
      assert.strictEqual(after.evidence.length, 1);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "keeps an existing no-work-tool-evidence note when a later report finds work evidence",
    () =>
      Effect.gen(function* () {
        const { helper, calls, call } = yield* withHelperCall;
        yield* helper.attach(helperId, { callId: call.id, items: [], noWorkToolEvidence: true });
        yield* helper.attach(helperId, {
          callId: call.id,
          items: [item("Later.")],
          noWorkToolEvidence: false,
        });
        assert.strictEqual((yield* reload(calls, call.id)).evidenceNote, "no-work-tool-evidence");
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("accepts 12 items and refuses 13 without touching the call", () =>
    Effect.gen(function* () {
      const { helper, calls, call, archived } = yield* withHelperCall;
      const items = (count: number) =>
        Array.from({ length: count }, (_, index) => item(`Point ${index}.`));

      const tooMany = yield* helper
        .attach(helperId, { callId: call.id, items: items(13), noWorkToolEvidence: false })
        .pipe(Effect.result);
      assert.strictEqual(failureOf(tooMany), "call_card_invalid");
      assert.strictEqual((yield* reload(calls, call.id)).evidence.length, 1);
      assert.deepStrictEqual(archived, []);

      const result = yield* helper.attach(helperId, {
        callId: call.id,
        items: items(12),
        noWorkToolEvidence: false,
      });
      assert.strictEqual(result.attached, 12);
      assert.strictEqual((yield* reload(calls, call.id)).evidence.length, 13);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("cuts a long item to the 60-character evidence label", () =>
    Effect.gen(function* () {
      const { helper, calls, call } = yield* withHelperCall;
      yield* helper.attach(helperId, {
        callId: call.id,
        items: [item("c".repeat(61))],
        noWorkToolEvidence: false,
      });
      const label = (yield* reload(calls, call.id)).evidence[1]!.label;
      assert.strictEqual(label.length, 60);
      assert.isTrue(label.startsWith("c".repeat(59)));
    }).pipe(Effect.provide(testLayer)),
  );
});
