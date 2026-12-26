import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { selectRemoteDriverShells, selectThreadRelationshipShells } from "./entities";

const shell = (id: string, parentThreadId: string | null = null) =>
  ({
    id,
    forkedFrom: null,
    lineage: { parentThreadId, relationshipToParent: parentThreadId === null ? null : "fork" },
  }) as unknown as OrchestrationV2ThreadShell;

const driverShell = (id: string, plans: string) =>
  ({ ...shell(id), driverFor: { threadId: plans } }) as unknown as OrchestrationV2ThreadShell;

const threadId = "current" as OrchestrationV2ThreadShell["id"];

describe("selectThreadRelationshipShells", () => {
  it("keeps the thread, its parent, its children and the threads its projection names", () => {
    const threads = [
      shell("current", "parent"),
      shell("parent"),
      shell("child", "current"),
      shell("subagent-child"),
      shell("workflow-member"),
      shell("transfer-source"),
      shell("unrelated"),
      shell("grandchild", "child"),
    ];
    const projection = {
      thread: threads[0],
      subagents: [
        {
          childThreadId: "subagent-child",
          workflow: { agents: [{ childThreadId: "workflow-member" }, {}] },
        },
        { childThreadId: null },
      ],
      contextTransfers: [{ sourceThreadId: "transfer-source", targetThreadId: "current" }],
    } as unknown as Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "subagents" | "contextTransfers"
    >;

    expect(
      selectThreadRelationshipShells(threadId, projection, threads).map((thread) => thread.id),
    ).toEqual([
      "current",
      "parent",
      "child",
      "subagent-child",
      "workflow-member",
      "transfer-source",
    ]);
  });

  it("keeps a driver of this thread from the planning side", () => {
    const threads = [
      shell("current"),
      driverShell("driver", "current"),
      driverShell("other-driver", "someone-else"),
    ];

    expect(
      selectThreadRelationshipShells(threadId, null, threads).map((thread) => thread.id),
    ).toEqual(["current", "driver"]);
  });
});

describe("selectRemoteDriverShells", () => {
  it("keeps only the drivers of this thread that run on another environment", () => {
    const ref = scopeThreadRef("here" as EnvironmentId, threadId);
    const remote = (id: string, environmentId: string, driverFor?: ScopedThreadRef) =>
      ({ id, environmentId, source: { driverFor } }) as unknown as EnvironmentThreadShell;
    const shells = [
      remote("remote-driver", "there", ref),
      remote("local-driver", "here", ref),
      remote("other-thread", "there", scopeThreadRef(ref.environmentId, "other" as ThreadId)),
      remote("other-environment", "there", scopeThreadRef("there" as EnvironmentId, threadId)),
      remote("not-a-driver", "there"),
    ];

    expect(selectRemoteDriverShells(ref, shells).map((shell) => shell.id)).toEqual([
      "remote-driver",
    ]);
  });
});
