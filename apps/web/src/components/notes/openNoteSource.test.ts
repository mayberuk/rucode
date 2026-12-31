import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NoteSource } from "@t3tools/contracts/note";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { CLOSED_THREAD_FIND, useThreadFindStore } from "../chat/threadFindStore";
import { openNoteSource } from "./openNoteSource";

const environmentId = EnvironmentId.make("env");
const source: NoteSource = {
  threadId: ThreadId.make("thread-1"),
  messageId: MessageId.make("message-1"),
  threadTitle: "Phone setup",
  at: "2026-12-12T10:00:00.000Z",
  by: "user",
};
const route = {
  to: "/$environmentId/$threadId",
  params: { environmentId: "env", threadId: "thread-1" },
};

beforeEach(() => useThreadFindStore.setState(CLOSED_THREAD_FIND));

describe("openNoteSource", () => {
  it("opens the thread, then finds his first line at the linked message", async () => {
    const navigate = vi.fn(async () => {
      expect(useThreadFindStore.getState().threadKey).toBeNull();
    });
    await openNoteSource(environmentId, source, "it should just open\nsecond line", navigate);
    expect(navigate).toHaveBeenCalledExactlyOnceWith(route);
    expect(useThreadFindStore.getState()).toMatchObject({
      threadKey: "env:thread-1",
      query: "it should just open",
      start: { entryId: "message-1", occurrence: 0 },
    });
  });

  it.each([
    [
      "a long first line, cut at a word",
      "one more thing, I want RuCode on my phone without T3 Connect. it should just open",
      "one more thing, I want RuCode on my phone without T3",
    ],
    [
      "a word ending at the 60th character",
      `${"x".repeat(55)} abcd tail`,
      `${"x".repeat(55)} abcd`,
    ],
    ["a word ending at the 61st character", `${"x".repeat(55)} abcde tail`, "x".repeat(55)],
    ["one unbroken word", "y".repeat(80), "y".repeat(60)],
    ["an emoji across the limit", `${"z".repeat(59)}😀 more`, "z".repeat(59)],
    ["blank lines before his words", "\n  \n  the sidebar flickers  \n", "the sidebar flickers"],
  ])("searches for a phrase from %s", async (_name, said, phrase) => {
    await openNoteSource(
      environmentId,
      source,
      said,
      vi.fn(async () => {}),
    );
    expect(useThreadFindStore.getState().query).toBe(phrase);
  });

  it("only opens the thread when the source has no message", async () => {
    const navigate = vi.fn(async () => {});
    await openNoteSource(environmentId, { ...source, messageId: null }, "some words", navigate);
    expect(navigate).toHaveBeenCalledExactlyOnceWith(route);
    expect(useThreadFindStore.getState()).toEqual(CLOSED_THREAD_FIND);
  });
});
