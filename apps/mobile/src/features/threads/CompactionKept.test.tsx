import {
  createKeptSummaryStore,
  keptSummaryTarget,
} from "@t3tools/client-runtime/state/question-inbox";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { KeptSummaryInput, KeptSummaryResult } from "@t3tools/contracts/questionInbox";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

const environmentId = EnvironmentId.make("environment-phone");
const target: KeptSummaryInput = {
  threadId: ThreadId.make("thread-kept"),
  completedAt: "2026-12-20T04:30:00.000Z",
};

/** A server whose requests stay open until the test answers them, oldest first. */
function server() {
  const asked: Array<unknown> = [];
  const waiting: Array<(result: AsyncResult.AsyncResult<KeptSummaryResult, unknown>) => void> = [];
  return {
    asked,
    ask: (request: unknown) => {
      asked.push(request);
      return new Promise<AsyncResult.AsyncResult<KeptSummaryResult, unknown>>((resolve) => {
        waiting.push(resolve);
      });
    },
    answer: (result: AsyncResult.AsyncResult<KeptSummaryResult, unknown>) => {
      const resolve = waiting.shift();
      if (!resolve) throw new Error("nothing was asked");
      resolve(result);
    },
  };
}

const answered = (text: string | null) => AsyncResult.success({ text });
const request = { environmentId, input: target };

describe("a compaction's kept text on a phone", () => {
  it("is loading until the server answers, then kept without asking again", async () => {
    const store = createKeptSummaryStore();
    const { ask, asked, answer } = server();
    let changes = 0;
    store.subscribe(() => changes++);

    const first = store.load(environmentId, target, ask);
    const second = store.load(environmentId, target, ask);
    expect(store.peek(environmentId, target)).toBeUndefined();
    answer(answered("## Kept\n"));
    await Promise.all([first, second]);
    expect(store.peek(environmentId, target)).toEqual({ status: "text", text: "## Kept\n" });
    expect(changes).toBeGreaterThan(0);
    await store.load(environmentId, target, ask);
    expect(asked).toEqual([request]);
  });

  it.each([null, "", "  \n"])("finds nothing in %j and does not ask again", async (text) => {
    const store = createKeptSummaryStore();
    const { ask, asked, answer } = server();

    const first = store.load(environmentId, target, ask);
    answer(answered(text));
    await first;
    await store.load(environmentId, target, ask);
    expect(store.peek(environmentId, target)).toEqual({ status: "empty" });
    expect(asked).toHaveLength(1);
  });

  it("shows a failure until a retry, which asks again", async () => {
    const store = createKeptSummaryStore();
    const { ask, asked, answer } = server();

    const first = store.load(environmentId, target, ask);
    answer(AsyncResult.failure(Cause.die("Unknown request tag: threads.keptSummary")));
    await first;
    expect(store.peek(environmentId, target)).toEqual({ status: "failed" });

    let changes = 0;
    store.subscribe(() => changes++);
    const retry = store.load(environmentId, target, ask);
    expect(store.peek(environmentId, target)).toBeUndefined();
    expect(changes).toBe(1);
    answer(answered("Kept"));
    await retry;
    expect(store.peek(environmentId, target)).toEqual({ status: "text", text: "Kept" });
    expect(asked).toEqual([request, request]);
  });

  it("is kept apart for each compaction and environment", async () => {
    const store = createKeptSummaryStore();
    const { ask, asked, answer } = server();
    const later = { ...target, completedAt: "2026-12-21T04:30:00.000Z" };
    const child = { ...target, threadId: ThreadId.make("thread-other") };
    const elsewhere = EnvironmentId.make("environment-other");

    const loads = [
      store.load(environmentId, target, ask),
      store.load(environmentId, later, ask),
      store.load(environmentId, child, ask),
      store.load(elsewhere, target, ask),
    ];
    for (const text of ["first", "later", "child", "elsewhere"]) answer(answered(text));
    await Promise.all(loads);
    expect(asked).toHaveLength(4);
    expect(store.peek(environmentId, later)).toEqual({ status: "text", text: "later" });
    expect(store.peek(environmentId, child)).toEqual({ status: "text", text: "child" });
    expect(store.peek(elsewhere, target)).toEqual({ status: "text", text: "elsewhere" });
  });

  const projected = (driver: string, status: string) =>
    ({
      sourceThreadId: ThreadId.make("thread-kept"),
      item: {
        type: "compaction",
        driver,
        status,
        completedAt: DateTime.makeUnsafe("2026-12-20T04:30:00.000Z"),
      },
    }) as unknown as OrchestrationV2ProjectedTurnItem;

  it("can be opened on a completed Claude compaction", () => {
    expect(keptSummaryTarget(projected("claudeAgent", "completed"))).toEqual(target);
  });

  it.each([
    ["claudeAgent", "running"],
    ["claudeAgent", "failed"],
    ["codex", "completed"],
  ])("cannot be opened for %s while %s", (driver, status) => {
    expect(keptSummaryTarget(projected(driver, status))).toBeNull();
  });
});
