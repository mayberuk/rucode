import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
import { presentThreadShell } from "./models.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import { buildThreadListV2Items, buildThreadListV2ListItems } from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

describe("buildThreadListV2Items", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListV2ListItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type))).toEqual([
      pinned!.id,
      active!.id,
      "v2-working-shelf",
      working!.id,
      "v2-settled-shelf",
      settledOpen!.id,
    ]);
  });

  it("leaves out a thread a coordinator runs until it is released or waits for the person", () => {
    const base = active!;
    const thread = (id: string, shell: Partial<OrchestrationV2ThreadShell> = {}) => ({
      ...presentThreadShell(base.environmentId, {
        ...base.source,
        pendingRuntimeRequest: null,
        overseenByThreadId: ThreadId.make("coordinator"),
        ...shell,
        id: ThreadId.make(id),
        title: `Overseen ${id}`,
      }),
      pinnedAt: null,
      settledOverride: null,
    });
    const request = (
      id: string,
      kind: "command" | "user_input",
      fields: { readonly userOnly?: true } = {},
    ) => ({
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make(id),
        kind,
        createdAt: DateTime.makeUnsafe(NOW),
        ...fields,
      },
    });
    const threads = [
      thread("driver"),
      thread("failed", { status: "failed" }),
      thread("recorded-question", request("question:3f2a", "user_input")),
      thread("approval", request("request-1", "command")),
      thread("secret", request("item-1", "user_input", { userOnly: true })),
      thread("sign-in", {
        pendingBackgroundTasks: [
          { taskId: "login", kind: "command", needsUserAction: true, needsUserActionAt: NOW },
        ],
      }),
      { ...thread("subagent-approval"), pendingSubagentRequest: "approval" as const },
      thread("released", { overseenByThreadId: null }),
    ];
    const list = (input: { searchQuery?: string; selectedThreadKey?: string } = {}) =>
      buildThreadListV2Items({
        threads,
        environmentId: null,
        searchQuery: "",
        now: NOW,
        ...input,
      }).items.map((item) => item.thread.id);

    const listed = ["approval", "secret", "sign-in", "subagent-approval", "released"];
    expect(list().toSorted()).toEqual(listed.toSorted());
    expect(list({ selectedThreadKey: `${base.environmentId}:driver` }).toSorted()).toEqual(
      ["driver", ...listed].toSorted(),
    );
    expect(list({ searchQuery: "Overseen driver" })).toEqual(["driver"]);
  });
});
