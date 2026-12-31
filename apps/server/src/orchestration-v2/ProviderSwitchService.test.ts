import { afterEach, assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { ProviderSessionId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { AccountTurnPlannerSlot } from "../accounts/switching/AccountTurnPlanner.ts";
import * as ProviderSwitch from "./ProviderSwitchService.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const nativeSwitch = vi.hoisted(() => ({ codex: false, claudeAgent: false }));

vi.mock("@t3tools/shared/accountSwitching", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/shared/accountSwitching")>()),
  get CODEX_ACCOUNT_SWITCH_NATIVE() {
    return nativeSwitch.codex;
  },
  get CLAUDE_ACCOUNT_SWITCH_NATIVE() {
    return nativeSwitch.claudeAgent;
  },
}));

afterEach(() => {
  nativeSwitch.codex = false;
  nativeSwitch.claudeAgent = false;
});

const driver = ProviderDriverKind.make("codex");
const currentInstanceId = ProviderInstanceId.make("codex_primary");
const currentSessionId = ProviderSessionId.make("session_primary");
const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const capabilitiesWithoutModelSwitch = {
  ...CodexProviderCapabilities,
  sessions: {
    ...CodexProviderCapabilities.sessions,
    supportsModelSwitchInSession: false,
  },
};

function projection(): OrchestrationV2ThreadProjection {
  return {
    thread: {
      id: ThreadId.make("thread_switch_service"),
      modelSelection: { instanceId: currentInstanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      worktreePath: "/repo",
    },
    providerSessions: [
      {
        id: currentSessionId,
        providerInstanceId: currentInstanceId,
        status: "ready",
        cwd: "/repo",
        capabilities: capabilitiesWithoutModelSwitch,
        updatedAt: now,
      },
    ],
    providerThreads: [],
  } as unknown as OrchestrationV2ThreadProjection;
}

function deadSessionRecord(
  id: string,
  status: "stopped" | "error",
  updatedAt: DateTime.Utc = DateTime.add(now, { seconds: 1 }),
) {
  return {
    ...projection().providerSessions[0]!,
    id: ProviderSessionId.make(id),
    status,
    updatedAt,
  };
}

function layerTest(
  metadata: Readonly<Record<string, { continuationKey: string; driver?: string }>>,
  planSelectionTransition: ProviderAdapter.ProviderAdapter["Service"]["planSelectionTransition"] = () =>
    Effect.succeed({ type: "restart_session" }),
) {
  const adapter = (instanceId: ProviderInstanceId): ProviderAdapter.ProviderAdapter["Service"] => ({
    instanceId,
    driver: ProviderDriverKind.make(metadata[instanceId]?.driver ?? driver),
    getCapabilities: () => Effect.succeed(capabilitiesWithoutModelSwitch),
    planSelectionTransition,
    openSession: () => Effect.die("ProviderSwitchService tests do not open sessions."),
  });
  const adapters = Object.keys(metadata).map((id) => adapter(ProviderInstanceId.make(id)));
  const continuationKeys = Object.fromEntries(
    Object.entries(metadata).map(([id, value]) => [id, value.continuationKey]),
  );
  return ProviderSwitch.layer.pipe(
    Layer.provide(ProviderAdapterRegistry.layerFromAdapters(adapters, { continuationKeys })),
  );
}

it.effect("releases the newest live session, not the newest record overall", () =>
  Effect.gen(function* () {
    const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
    const thread = projection();
    const newerLiveSessionId = ProviderSessionId.make("session_newer_live");
    const result = yield* service.plan({
      projection: {
        ...thread,
        providerSessions: [
          ...thread.providerSessions,
          {
            ...thread.providerSessions[0]!,
            id: newerLiveSessionId,
            updatedAt: DateTime.add(now, { seconds: 1 }),
          },
          deadSessionRecord("dead_session", "stopped", DateTime.add(now, { seconds: 2 })),
        ],
      },
      targetModelSelection: { instanceId: currentInstanceId, model: "gpt-5.2-codex" },
    });
    assert.equal(result.transition.type, "restart_and_resume");
    assert.deepEqual(result.releaseProviderSessionIds, [newerLiveSessionId]);
  }).pipe(
    Effect.provide(
      layerTest({ [currentInstanceId]: { continuationKey: "codex:account:primary" } }),
    ),
  ),
);

function deadNativeThreadProjection(
  status: "stopped" | "error",
  capabilities = capabilitiesWithoutModelSwitch,
): OrchestrationV2ThreadProjection {
  const thread = projection();
  return {
    ...thread,
    thread: {
      ...thread.thread,
      activeProviderThreadId: ProviderThreadId.make("provider-thread:native"),
    },
    providerSessions: [{ ...deadSessionRecord("dead_session", status), capabilities }],
    providerThreads: [
      {
        id: ProviderThreadId.make("provider-thread:native"),
        driver,
        providerInstanceId: currentInstanceId,
        providerSessionId: ProviderSessionId.make("dead_session"),
        appThreadId: thread.thread.id,
        ownerNodeId: null,
        nativeThreadRef: {
          driver,
          nativeId: "native-thread:abc",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
  } as OrchestrationV2ThreadProjection;
}

it.effect("rejects a model change the dead record never negotiated support for", () =>
  Effect.gen(function* () {
    const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
    const result = yield* service
      .plan({
        projection: deadNativeThreadProjection("stopped"),
        targetModelSelection: { instanceId: currentInstanceId, model: "gpt-5.2-codex" },
      })
      .pipe(Effect.flip);
    assert.instanceOf(result, ProviderSwitch.ProviderSwitchPlanError);
  }).pipe(
    Effect.provide(
      layerTest({ [currentInstanceId]: { continuationKey: "codex:account:primary" } }, (input) =>
        Effect.succeed(acpSelectionTransition(input)),
      ),
    ),
  ),
);

it.effect("distinguishes compatible and incompatible instances of the same driver", () =>
  Effect.gen(function* () {
    nativeSwitch.codex = true;
    const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
    const compatibleId = ProviderInstanceId.make("codex_compatible");
    const incompatibleId = ProviderInstanceId.make("codex_incompatible");
    const compatible = yield* service.plan({
      projection: projection(),
      targetModelSelection: { instanceId: compatibleId, model: "gpt-5.1-codex" },
    });
    const incompatible = yield* service.plan({
      projection: projection(),
      targetModelSelection: { instanceId: incompatibleId, model: "gpt-5.1-codex" },
    });
    assert.equal(compatible.transition.type, "restart_and_resume");
    assert.equal(incompatible.transition.type, "create_with_handoff");
  }).pipe(
    Effect.provide(
      layerTest({
        [currentInstanceId]: { continuationKey: "codex:account:primary" },
        codex_compatible: { continuationKey: "codex:account:primary" },
        codex_incompatible: { continuationKey: "codex:account:other" },
      }),
    ),
  ),
);

const sharedHistoryInstances = (instanceDriver: string) => ({
  [currentInstanceId]: { continuationKey: `${instanceDriver}:home:shared`, driver: instanceDriver },
  account_spare: { continuationKey: `${instanceDriver}:home:shared`, driver: instanceDriver },
});

it.effect.each(["codex", "claudeAgent"] as const)(
  "hands a %s account move over as a summary while native resume is off, even on a shared home",
  (instanceDriver) =>
    Effect.gen(function* () {
      const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
      const result = yield* service.plan({
        projection: projection(),
        targetModelSelection: {
          instanceId: ProviderInstanceId.make("account_spare"),
          model: "gpt-5.1-codex",
        },
      });
      assert.deepEqual(result, {
        instanceChanged: true,
        releaseProviderSessionIds: [currentSessionId],
        transition: { type: "create_with_handoff" },
      });
    }).pipe(Effect.provide(layerTest(sharedHistoryInstances(instanceDriver)))),
);

it.effect.each(["codex", "claudeAgent"] as const)(
  "resumes the native thread across %s accounts once native resume is on",
  (instanceDriver) =>
    Effect.gen(function* () {
      nativeSwitch[instanceDriver] = true;
      const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
      const result = yield* service.plan({
        projection: projection(),
        targetModelSelection: {
          instanceId: ProviderInstanceId.make("account_spare"),
          model: "gpt-5.1-codex",
        },
      });
      assert.equal(result.transition.type, "restart_and_resume");
    }).pipe(Effect.provide(layerTest(sharedHistoryInstances(instanceDriver)))),
);

it.effect.each(["codex", "claudeAgent"] as const)(
  "forces a written summary between owners even on a shared %s home",
  (instanceDriver) =>
    Effect.gen(function* () {
      nativeSwitch[instanceDriver] = true;
      const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
      const result = yield* service.plan({
        projection: projection(),
        crossedOwner: true,
        targetModelSelection: {
          instanceId: ProviderInstanceId.make("account_spare"),
          model: "gpt-5.1-codex",
        },
      });
      assert.deepEqual(result, {
        instanceChanged: true,
        releaseProviderSessionIds: [currentSessionId],
        transition: { type: "create_with_handoff" },
      });
    }).pipe(Effect.provide(layerTest(sharedHistoryInstances(instanceDriver)))),
);

it.effect("a direct switch checks the two logins even without a planned move", () =>
  Effect.gen(function* () {
    nativeSwitch.claudeAgent = true;
    const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
    const result = yield* service.plan({
      projection: projection(),
      targetModelSelection: {
        instanceId: ProviderInstanceId.make("account_spare"),
        model: "sonnet",
      },
    });
    assert.deepEqual(result.transition, { type: "create_with_handoff" });
  }).pipe(
    Effect.provide(layerTest(sharedHistoryInstances("claudeAgent"))),
    Effect.provideService(AccountTurnPlannerSlot, {
      current: {
        crossesOwner: (from, to) => {
          assert.equal(from, currentInstanceId);
          assert.equal(to, "account_spare");
          return Effect.succeed(true);
        },
        planThreadCreate: () => Effect.die("unexpected create"),
        planTurnStart: () => Effect.die("unexpected turn"),
        validateAccountMode: () => Effect.die("unexpected validation"),
      },
    }),
  ),
);

it.effect("keeps one driver's switch from deciding another driver's move", () =>
  Effect.gen(function* () {
    nativeSwitch.claudeAgent = true;
    const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
    const result = yield* service.plan({
      projection: projection(),
      targetModelSelection: {
        instanceId: ProviderInstanceId.make("account_spare"),
        model: "gpt-5.1-codex",
      },
    });
    assert.equal(result.transition.type, "create_with_handoff");
  }).pipe(Effect.provide(layerTest(sharedHistoryInstances("codex")))),
);

it.effect(
  "hands a move to a different driver over exactly as before, whatever the switches say",
  () =>
    Effect.gen(function* () {
      const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
      const plan = service.plan({
        projection: projection(),
        targetModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
        },
      });
      const withSwitchesOff = yield* plan;
      nativeSwitch.codex = true;
      nativeSwitch.claudeAgent = true;
      const withSwitchesOn = yield* plan;
      assert.deepEqual(withSwitchesOff, withSwitchesOn);
      assert.equal(withSwitchesOff.transition.type, "create_with_handoff");
      assert.deepEqual(withSwitchesOff.releaseProviderSessionIds, [currentSessionId]);
    }).pipe(
      Effect.provide(
        layerTest({
          [currentInstanceId]: { continuationKey: "codex:home:shared", driver: "codex" },
          claudeAgent: { continuationKey: "claudeAgent:home:shared", driver: "claudeAgent" },
        }),
      ),
    ),
);

it.effect(
  "applies a next-turn selection change when a shared session's cwd is another thread's",
  () =>
    Effect.gen(function* () {
      const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
      const thread = projection();
      const result = yield* service.plan({
        projection: {
          ...thread,
          providerSessions: [{ ...thread.providerSessions[0]!, cwd: "/other-thread-worktree" }],
        },
        targetModelSelection: {
          instanceId: currentInstanceId,
          model: "gpt-5.1-codex",
          options: [{ id: "fastMode", value: true }],
        },
      });
      assert.equal(result.transition.type, "switch_model_in_session");
      assert.deepEqual(result.releaseProviderSessionIds, []);
    }).pipe(
      Effect.provide(
        layerTest({ [currentInstanceId]: { continuationKey: "codex:account:primary" } }, () =>
          Effect.succeed({ type: "apply_on_next_turn" }),
        ),
      ),
    ),
);
