import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  QuestionInboxError,
  type KeptSummaryInput,
  type KeptSummaryResult,
} from "@t3tools/contracts/questionInbox";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { act } from "../../../test/render";

await installFakeDriver();
const { finishTestAfter, openApp } = await import("../../../test/openApp");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");

// One thread per test: the app caches a thread's rows across tests.
let opened = 0;
const COMPLETED_AT = "2026-03-17T19:20:00.000Z";

type Reply = Effect.Effect<KeptSummaryResult, QuestionInboxError>;

async function openThread(
  options: {
    readonly item?: Partial<Extract<OrchestrationV2TurnItem, { type: "compaction" }>>;
    readonly replies?: ReadonlyArray<Reply>;
  } = {},
) {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  await page.viewport(1280, 800);
  appAtomRegistry.reset();
  stack.defer(() => appAtomRegistry.reset());

  const threadId = ThreadId.make(`thread-kept-${++opened}`);
  const history = threadWithHistory(threadId, 1);
  const at = DateTime.makeUnsafe(COMPLETED_AT);
  const compaction = {
    id: TurnItemId.make("compaction-1"),
    threadId,
    runId: history.runs[0]!.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "completed",
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    type: "compaction",
    driver: "claudeAgent" as never,
    ...options.item,
  } satisfies OrchestrationV2TurnItem;
  stack.use(installFakeEnvironment([{ ...history, items: [...history.items, compaction] }]));

  const asked: KeptSummaryInput[] = [];
  const replies = [...(options.replies ?? [])];
  stack.use(
    answerRpc(WS_METHODS.threadKeptSummary, (input: KeptSummaryInput) => {
      asked.push(input);
      return replies.shift() ?? Effect.never;
    }),
  );
  stack.use(await openApp(`/${ENVIRONMENT_ID}/${threadId}`));
  const row = () => document.querySelector<HTMLElement>('[data-timeline-row-id="compaction-1"]');
  await expect.poll(row).not.toBeNull();
  const owned = stack.move();
  const toggle = () => row()!.querySelector<HTMLElement>("[aria-expanded]");
  return {
    asked,
    request: { threadId, completedAt: COMPLETED_AT },
    toggle,
    text: () => row()!.textContent ?? "",
    loading: () => row()!.querySelector('[role="status"][aria-label="Loading"]'),
    retry: () => page.getByRole("button", { name: "Retry" }),
    press: () => act(() => toggle()!.click()),
    row: () => row()!,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

const kept = (text: string | null): Reply => Effect.succeed({ text });

describe("what a compaction kept", () => {
  it("asks once when opened and keeps the answer", async () => {
    await using thread = await openThread({ replies: [kept("The **kept** summary")] });
    expect(thread.asked).toEqual([]);

    await thread.press();
    await expect.poll(() => thread.row().querySelector("strong")?.textContent).toBe("kept");
    expect(thread.loading()).toBeNull();

    await thread.press();
    expect(thread.text()).not.toContain("summary");
    await thread.press();
    expect(thread.text()).toContain("The kept summary");
    expect(thread.asked).toEqual([thread.request]);
  });

  it("marks the row while the text is loading", async () => {
    const reply = Promise.withResolvers<KeptSummaryResult>();
    await using thread = await openThread({ replies: [Effect.promise(() => reply.promise)] });
    await thread.press();
    await expect.poll(thread.loading).not.toBeNull();
    // Answered before the test ends: a request still in flight is shared with the next one.
    reply.resolve({ text: "Here now" });
    await expect.poll(thread.text).toContain("Here now");
    expect(thread.loading()).toBeNull();
    expect(thread.asked).toEqual([thread.request]);
  });

  it.each([null, "", "  \n"])("says nothing was found for %j and stops", async (text) => {
    await using thread = await openThread({ replies: [kept(text)] });
    await thread.press();
    await expect.poll(thread.text).toContain("Nothing found");
    expect(thread.loading()).toBeNull();
    expect(thread.retry().elements()).toHaveLength(0);
  });

  it("offers Retry when the request fails", async () => {
    await using thread = await openThread({
      replies: [
        Effect.fail(new QuestionInboxError({ reason: "failed" })),
        kept("Found the second time"),
      ],
    });
    await thread.press();
    await expect.poll(thread.text).toContain("Could not load");

    await act(() => thread.retry().click());
    await expect.poll(thread.text).toContain("Found the second time");
    expect(thread.text()).not.toContain("Could not load");
    expect(thread.asked).toEqual([thread.request, thread.request]);
  });

  it("does not offer to open a running compaction", async () => {
    await using thread = await openThread({ item: { status: "running", completedAt: null } });
    expect(thread.toggle()).toBeNull();
  });

  it("shows HTML as text and runs none of it", async () => {
    const html = '<img src="x" onerror="window.keptRan = true">';
    await using thread = await openThread({ replies: [kept(`${html}\n\n<b>bold</b>`)] });
    await thread.press();
    await expect.poll(thread.text).toContain(html);
    expect(thread.text()).toContain("<b>bold</b>");
    expect(thread.row().querySelector("[onerror], img[src='x'], b")).toBeNull();
    expect(Reflect.get(window, "keptRan")).toBeUndefined();
  });
});
