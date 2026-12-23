import { ThreadId, type WakeItem } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { mergeWakeItems, renderDigest } from "./wakeDigest.ts";

const sidebar = ThreadId.make("thread:sidebar");
const docs = ThreadId.make("thread:docs");

const item = (overrides: Partial<WakeItem> = {}): WakeItem => ({
  ruleId: "deadline-passed",
  threadId: sidebar,
  threadTitle: "Fix the sidebar",
  fact: { kind: "deadline", text: "review was due at 10:20Z" },
  source: "status-tool",
  observedAt: "2026-12-13T10:20:30.000Z",
  count: 1,
  ...overrides,
});

const message = (senderThreadId: typeof sidebar, senderTitle: string, text: string) =>
  item({
    threadId: senderThreadId,
    threadTitle: senderTitle,
    ruleId: "agent-message",
    fact: { kind: "agent-message", text: "sent a message" },
    message: { senderThreadId, senderTitle, environmentLabel: "devbox", text },
  });

describe("renderDigest", () => {
  it("keeps separate messages even from one sender, after the rules", () => {
    const first = message(sidebar, "Sidebar", "first\n  line");
    const second = message(docs, "Docs", "second");
    const third = message(sidebar, "Sidebar", "third");
    const { text } = renderDigest([first, second, item(), third], first.observedAt, "urgent");
    assert.match(
      text,
      /deadline-passed[\s\S]*Sidebar.*thread:sidebar.*devbox\nfirst\n  line[\s\S]*Docs.*thread:docs.*devbox\nsecond[\s\S]*Sidebar.*\nthird$/,
    );
  });

  it.effect("defers whole messages beyond the 12000-character body budget", () =>
    Effect.sync(() => {
      const long = message(sidebar, "Sidebar", "x".repeat(4000));
      const overflow = message(docs, "Docs", "overflow");
      const { text, delivered, remaining } = renderDigest(
        [long, long, long, overflow],
        long.observedAt,
        "urgent",
      );
      assert.equal(text.split("x".repeat(4000)).length, 4);
      assert.notInclude(text, "overflow");
      assert.deepEqual(delivered, [long, long, long]);
      assert.deepEqual(remaining, [overflow]);
    }),
  );

  it("cites each item's source and observed time under a header with the count and reason", () => {
    const { text } = renderDigest(
      [
        item(),
        item({
          ruleId: "machine-overloaded",
          threadId: null,
          threadTitle: null,
          fact: { kind: "machine", text: "memory 93% used" },
          source: "referee",
          observedAt: "2026-12-13T10:21:59.000Z",
        }),
      ],
      "2026-12-13T10:05:00.000Z",
      "cache-window",
    );
    assert.strictEqual(
      text,
      [
        "RuCode coordinator wake: 2 items since 10:05Z (cache-window)",
        "- Fix the sidebar: review was due at 10:20Z [deadline-passed; status-tool at 10:20Z]",
        "- host: memory 93% used [machine-overloaded; referee at 10:21Z]",
      ].join("\n"),
    );
  });

  it("merges two fires of one rule on one thread into one line with a count and the newest fact", () => {
    const { text } = renderDigest(
      [
        item({
          fact: { kind: "deadline", text: "second review was due at 10:40Z" },
          observedAt: "2026-12-13T10:40:00.000Z",
        }),
        item(),
        item({ threadId: docs, threadTitle: "Write the docs" }),
        item({ ruleId: "watch-due", fact: { kind: "watch", text: "check the gate" } }),
      ],
      "2026-12-13T10:00:00.000Z",
      "urgent",
    );
    assert.strictEqual(
      text,
      [
        "RuCode coordinator wake: 3 items since 10:00Z (urgent)",
        "- Fix the sidebar: second review was due at 10:40Z (2 times) [deadline-passed; status-tool at 10:40Z]",
        "- Write the docs: review was due at 10:20Z [deadline-passed; status-tool at 10:20Z]",
        "- Fix the sidebar: check the gate [watch-due; status-tool at 10:20Z]",
      ].join("\n"),
    );
  });

  it("stays within 1500 characters and keeps the items that did not fit for the next wake", () => {
    const items = Array.from({ length: 20 }, (_, index) =>
      item({
        threadId: ThreadId.make(`thread:${index}`),
        threadTitle: `${"Long thread title ".repeat(6)}${index}`,
        fact: { kind: "deadline", text: "x".repeat(150) },
      }),
    );
    const { text, delivered, remaining } = renderDigest(
      items,
      "2026-12-13T10:00:00.000Z",
      "person",
    );
    const lines = text.split("\n");
    assert.isAtMost(text.length, 1500);
    assert.strictEqual(lines[0], "RuCode coordinator wake: 20 items since 10:00Z (person)");
    const shown = lines.slice(1, -1);
    const left = /^- (\d+) more items in the next wake$/.exec(lines.at(-1) ?? "");
    assert.isNotNull(left);
    assert.isAbove(shown.length, 0);
    assert.strictEqual(shown.length + Number(left![1]), 20);
    assert.deepStrictEqual(delivered, items.slice(0, shown.length));
    assert.deepStrictEqual(remaining, items.slice(shown.length));
  });
});

describe("mergeWakeItems", () => {
  it("adds the counts of every fire for one rule and thread", () => {
    const merged = mergeWakeItems([
      item({ count: 2 }),
      item({ observedAt: "2026-12-13T10:25:00.000Z" }),
    ]);
    assert.deepStrictEqual(merged, [item({ count: 3, observedAt: "2026-12-13T10:25:00.000Z" })]);
  });

  it("keeps the newest fact even when the newer fire arrives first", () => {
    const newer = item({
      fact: { kind: "deadline", text: "newer" },
      observedAt: "2026-12-13T10:50:00.000Z",
    });
    assert.deepStrictEqual(mergeWakeItems([newer, item()]), [{ ...newer, count: 2 }]);
  });
});
