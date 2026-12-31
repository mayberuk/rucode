import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { shouldOfferFreshChat, type FreshChatOfferInput } from "./longChat.ts";

const other = ThreadId.make("thread:other");
const now = DateTime.makeUnsafe("2026-12-27T10:00:00.000Z");
const lineage = {
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: ThreadId.make("thread:long"),
} as const;
const link = {
  environmentId: EnvironmentId.make("environment:other"),
  threadId: other,
  title: "Next",
};
const thread = { lineage } satisfies FreshChatOfferInput["thread"];
const longIdleChat: FreshChatOfferInput = {
  thread,
  usedTokens: 250_000,
  runs: [{ status: "completed" }],
  hasBackgroundWork: false,
  awaitsPerson: false,
  isCoordinator: false,
};

it("offers a fresh chat on an idle chat that holds 250,000 tokens", () => {
  expect(shouldOfferFreshChat(longIdleChat)).toBe(true);
  // A fork is the person's own chat, and stored threads can hold null for what is unset.
  expect(
    shouldOfferFreshChat({
      ...longIdleChat,
      thread: {
        lineage: { ...lineage, parentThreadId: other, relationshipToParent: "fork" },
        overseenByThreadId: null,
        longChatNoticeClosedAt: null,
      },
    }),
  ).toBe(true);
});

it.each<[string, Partial<FreshChatOfferInput>]>([
  ["a draft or a chat still loading", { thread: null }],
  ["a chat of unknown size", { usedTokens: null }],
  ["a shorter chat", { usedTokens: 249_999 }],
  ["a run being prepared", { runs: [{ status: "preparing" }] }],
  ["a queued message", { runs: [{ status: "queued" }, { status: "completed" }] }],
  ["a run starting", { runs: [{ status: "starting" }] }],
  ["a run at work", { runs: [{ status: "running" }] }],
  ["a waiting run", { runs: [{ status: "waiting" }] }],
  ["background work", { hasBackgroundWork: true }],
  ["an open approval or question", { awaitsPerson: true }],
  ["the coordinator", { isCoordinator: true }],
  ["a closed notice", { thread: { ...thread, longChatNoticeClosedAt: now } }],
  ["a chat already handed off", { thread: { ...thread, handedOffTo: link } }],
  ["an overseen chat", { thread: { ...thread, overseenByThreadId: other } }],
  ["a task from another machine", { thread: { ...thread, delegatedFrom: link } }],
  [
    "a subagent",
    {
      thread: { lineage: { ...lineage, parentThreadId: other, relationshipToParent: "subagent" } },
    },
  ],
  [
    "a side chat",
    {
      thread: {
        lineage: {
          ...lineage,
          parentThreadId: other,
          relationshipToParent: "fork",
          sideChat: true,
        },
      },
    },
  ],
])("offers nothing for %s", (_name, change) => {
  expect(shouldOfferFreshChat({ ...longIdleChat, ...change })).toBe(false);
});
