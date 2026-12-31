import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  McpCapabilityUnavailableError,
  PreviewAutomationUnavailableError,
} from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "./McpInvocationContext.ts";

it.effect("reports other missing capabilities with the neutral error", () => {
  const invocation: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["preview"]),
    issuedAt: 1,
  };

  return Effect.gen(function* () {
    const error = yield* McpInvocationContext.requireMcpCapability("pull-requests").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.flip,
    );

    expect(error).toBeInstanceOf(McpCapabilityUnavailableError);
    expect(error).toMatchObject({
      capability: "pull-requests",
      threadId: invocation.thread?.threadId,
    });

    const scope = yield* McpInvocationContext.requireMcpCapability("preview").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    );
    expect(scope).toBe(invocation);
  });
});

it.effect("refuses thread-owned capabilities to a caller signed in from outside a thread", () => {
  const invocation: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "client:session-1",
    thread: undefined,
    client: { sessionId: "session-1", label: "Claude Code", access: "auto" },
    capabilities: new Set(["preview", "orchestration"]),
    issuedAt: 1,
  };

  return Effect.gen(function* () {
    const error = yield* McpInvocationContext.requireThreadMcpCapability("preview").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.flip,
    );
    expect(error).toBeInstanceOf(PreviewAutomationUnavailableError);
    expect(error).toMatchObject({ capability: "preview", environmentId: "environment-1" });
    expect(error.threadId).toBeUndefined();
  });
});

it("acts at an administrator's ceiling for a client approved above it", () => {
  const scope = (
    access: McpInvocationContext.McpClientCaller["access"],
    narrowedTo?: McpInvocationContext.ClientModes,
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "client:session-1",
    thread: undefined,
    client: { sessionId: "session-1", label: "Claude Code", access, narrowedTo },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  });
  const modes = (invocation: McpInvocationContext.McpInvocationScope, ceiling?: "auto") =>
    McpInvocationContext.clientModeCeiling(
      McpInvocationContext.withRuntimeModeCeiling(invocation, ceiling).client,
    );

  expect(modes(scope("full-access"), "auto")).toEqual({
    runtimeMode: "auto",
    interactionMode: "default",
  });
  // A narrower request and the approved mode still win below the ceiling.
  expect(
    modes(
      scope("full-access", { runtimeMode: "approval-required", interactionMode: "plan" }),
      "auto",
    ),
  ).toEqual({ runtimeMode: "approval-required", interactionMode: "plan" });
  expect(modes(scope("auto-accept-edits"), "auto").runtimeMode).toBe("auto-accept-edits");
  expect(modes(scope("full-access")).runtimeMode).toBe("full-access");
  // The scope says what the ceiling is, for a thread caller too.
  expect(
    McpInvocationContext.withRuntimeModeCeiling(scope("full-access"), "auto").runtimeModeCeiling,
  ).toBe("auto");
  expect(
    McpInvocationContext.withRuntimeModeCeiling(
      { ...scope("full-access"), client: undefined },
      "auto",
    ).runtimeModeCeiling,
  ).toBe("auto");
});

it.effect("shows coordinator tools only to a non-subagent thread with the matching role", () => {
  const caller = (
    role: McpInvocationContext.McpInvocationScope["coordinatorRole"],
    shape: "thread" | "subagent" | "outside",
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread:
      shape === "outside"
        ? undefined
        : {
            threadId: ThreadId.make("thread-1"),
            providerSessionId: "provider-session-1",
            providerInstanceId: ProviderInstanceId.make("codex"),
            ...(shape === "subagent" ? { subagent: true } : {}),
          },
    client:
      shape === "outside"
        ? { sessionId: "session-1", label: "Claude Code", access: "auto" }
        : undefined,
    capabilities: new Set(),
    issuedAt: 1,
    ...(role === undefined ? {} : { coordinatorRole: role }),
  });
  const visible = (scope: McpInvocationContext.McpInvocationScope) =>
    Effect.sync(() => ({
      coordinatorOnly: McpInvocationContext.coordinatorOnly(),
      overseenOnly: McpInvocationContext.overseenOnly(),
      coordinatorOrOverseen: McpInvocationContext.coordinatorOrOverseen(),
      visibleToThreads: McpInvocationContext.visibleToThreads(),
      chiefOrCoordinatorOnly: McpInvocationContext.chiefOrCoordinatorOnly(),
    })).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));

  return Effect.gen(function* () {
    expect(yield* visible(caller("coordinator", "thread"))).toEqual({
      coordinatorOnly: true,
      overseenOnly: false,
      coordinatorOrOverseen: true,
      visibleToThreads: true,
      chiefOrCoordinatorOnly: true,
    });
    expect(yield* visible(caller("overseen", "thread"))).toEqual({
      coordinatorOnly: false,
      overseenOnly: true,
      coordinatorOrOverseen: true,
      visibleToThreads: true,
      chiefOrCoordinatorOnly: false,
    });
    const hidden = {
      coordinatorOnly: false,
      overseenOnly: false,
      coordinatorOrOverseen: false,
      visibleToThreads: false,
      chiefOrCoordinatorOnly: false,
    };
    expect(yield* visible(caller(undefined, "thread"))).toEqual({
      ...hidden,
      visibleToThreads: true,
    });
    expect(yield* visible(caller("coordinator", "subagent"))).toEqual(hidden);
    expect(yield* visible(caller("overseen", "subagent"))).toEqual(hidden);
    expect(yield* visible(caller("coordinator", "outside"))).toEqual(hidden);
    expect(yield* visible(caller("overseen", "outside"))).toEqual(hidden);
    const chief = { ...caller(undefined, "thread"), chiefThreadId: ThreadId.make("thread-1") };
    expect((yield* visible(chief)).chiefOrCoordinatorOnly).toBe(true);
    const linked = caller(undefined, "outside");
    expect(
      (yield* visible({ ...linked, client: { ...linked.client!, linked: true } }))
        .chiefOrCoordinatorOnly,
    ).toBe(true);
  });
});

it.effect("shows coordinator tools to a thread the registry marks as not a subagent", () => {
  const scope = (role: "coordinator" | "overseen"): McpInvocationContext.McpInvocationScope => ({
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
      subagent: false,
    },
    client: undefined,
    capabilities: new Set(),
    issuedAt: 1,
    coordinatorRole: role,
  });
  const coordinatorOnly = (role: "coordinator" | "overseen") =>
    Effect.sync(() => McpInvocationContext.coordinatorOnly()).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope(role)),
    );

  return Effect.gen(function* () {
    expect(yield* coordinatorOnly("coordinator")).toBe(true);
    expect(yield* coordinatorOnly("overseen")).toBe(false);
  });
});

it.effect("hides coordinator tools when there is no invocation scope", () =>
  Effect.sync(() => {
    expect(McpInvocationContext.coordinatorOnly()).toBe(false);
    expect(McpInvocationContext.overseenOnly()).toBe(false);
    expect(McpInvocationContext.coordinatorOrOverseen()).toBe(false);
    expect(McpInvocationContext.visibleToThreads()).toBe(false);
  }),
);
