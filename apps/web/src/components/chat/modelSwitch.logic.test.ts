import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { compactionOutcome } from "./modelSwitch.logic";

describe("compactionOutcome", () => {
  const messageId = MessageId.make("compact");
  const runId = RunId.make("run-compact");
  const run = (status: "queued" | "running" | "completed" | "failed") => [
    { id: runId, userMessageId: messageId, status },
  ];
  const compaction = (status: "completed" | "failed") => [
    { item: { type: "compaction" as const, runId, status } },
  ];

  it("waits until the run of that message ends", () => {
    expect(compactionOutcome(messageId, [], [])).toBe("waiting");
    expect(compactionOutcome(messageId, run("queued"), [])).toBe("waiting");
    expect(compactionOutcome(messageId, run("running"), compaction("completed"))).toBe("waiting");
  });

  it("fails on a failed run or a failed compaction in a finished run", () => {
    expect(compactionOutcome(messageId, run("completed"), compaction("completed"))).toBe("done");
    expect(compactionOutcome(messageId, run("completed"), compaction("failed"))).toBe("failed");
    expect(compactionOutcome(messageId, run("failed"), [])).toBe("failed");
  });
});
