import { ThreadId, type PluginLiveDecision } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveDispatchAttention, EMPTY_DISPATCH_ATTENTION } from "./dispatchAttention";

const at = "2026-11-28T12:00:00.000Z";
const earlier = "2026-11-28T11:59:59.999Z";
const later = "2026-11-28T12:00:00.001Z";
const driverThread = ThreadId.make("driver-current");

describe("deriveDispatchAttention", () => {
  const otherThread = ThreadId.make("other-thread");
  const waitingDecision = (
    id: string,
    overrides: Partial<PluginLiveDecision> = {},
  ): PluginLiveDecision => ({
    cardId: `dispatch.decision:/repo#${id}`,
    decisionId: id,
    dir: "/repo",
    kind: "choice",
    question: `Question ${id}?`,
    initiative: "feature",
    part: "core",
    threadId: driverThread,
    needsPerson: true,
    raisedAt: at,
    applyAfter: null,
    waitsOnPerson: true,
    ...overrides,
  });
  const attention = (...decisions: ReadonlyArray<PluginLiveDecision>) =>
    deriveDispatchAttention({
      asOf: at,
      initiatives: [],
      children: [],
      decisions,
      waitingThreadIds: [],
    });

  it.each([null, undefined])("answers nothing for a %s state", (state) => {
    expect(deriveDispatchAttention(state)).toBe(EMPTY_DISPATCH_ATTENTION);
    expect(EMPTY_DISPATCH_ATTENTION.unthreadedDecisionCount).toBe(0);
    expect(EMPTY_DISPATCH_ATTENTION.decisionByThreadId.size).toBe(0);
  });

  it("answers nothing for a state with no decisions", () => {
    const result = attention();
    expect(result.unthreadedDecisionCount).toBe(0);
    expect(result.decisionByThreadId.size).toBe(0);
  });

  it("keys a waiting decision by the thread that can answer it", () => {
    const result = attention(
      waitingDecision("one", { initiative: null, raisedAt: earlier, question: "Ship it?" }),
    );
    expect(result.unthreadedDecisionCount).toBe(0);
    expect([...result.decisionByThreadId]).toStrictEqual([
      [
        driverThread,
        {
          cardId: "dispatch.decision:/repo#one",
          decisionId: "one",
          initiative: null,
          question: "Ship it?",
          raisedAt: earlier,
          cardIds: ["dispatch.decision:/repo#one"],
        },
      ],
    ]);
  });

  it("counts a waiting decision without a thread and leaves the map empty", () => {
    const result = attention(
      waitingDecision("one", { threadId: null }),
      waitingDecision("two", { threadId: null }),
    );
    expect(result.unthreadedDecisionCount).toBe(2);
    expect(result.decisionByThreadId.size).toBe(0);
  });

  it("keeps separate entries for separate threads", () => {
    const result = attention(
      waitingDecision("one"),
      waitingDecision("two", { threadId: otherThread }),
    );
    expect(result.decisionByThreadId.get(driverThread)?.decisionId).toBe("one");
    expect(result.decisionByThreadId.get(otherThread)?.decisionId).toBe("two");
    expect(result.decisionByThreadId.get(driverThread)?.cardIds).toHaveLength(1);
    expect(result.decisionByThreadId.get(otherThread)?.cardIds).toHaveLength(1);
  });

  it.each([
    ["older first", ["old", "new"]],
    ["older last", ["new", "old"]],
  ])("keeps the older of two decisions in one thread when listed %s", (_name, order) => {
    const byId = {
      old: waitingDecision("old", { raisedAt: earlier }),
      new: waitingDecision("new", { raisedAt: later }),
    };
    const result = attention(...order.map((id) => byId[id as keyof typeof byId]));
    expect(result.decisionByThreadId.get(driverThread)).toMatchObject({
      decisionId: "old",
    });
  });

  it("reports every waiting decision of the thread", () => {
    const result = attention(
      waitingDecision("a", { raisedAt: later }),
      waitingDecision("b", { raisedAt: at }),
      waitingDecision("c", { raisedAt: earlier }),
    );
    expect(result.decisionByThreadId.get(driverThread)).toMatchObject({
      decisionId: "c",
      cardIds: ["a", "b", "c"].map((id) => `dispatch.decision:/repo#${id}`),
    });
  });

  it.each([
    ["listed in order", ["a", "b"]],
    ["listed reversed", ["b", "a"]],
  ])("breaks a raised-at tie by card id, %s", (_name, order) => {
    const byId = { a: waitingDecision("a"), b: waitingDecision("b") };
    const result = attention(...order.map((id) => byId[id as keyof typeof byId]));
    expect(result.decisionByThreadId.get(driverThread)).toMatchObject({
      decisionId: "a",
    });
  });

  it("orders by instant, not by the characters of the timestamp", () => {
    const result = attention(
      waitingDecision("fraction", { raisedAt: "2026-11-28T12:00:00.5Z" }),
      waitingDecision("whole", { raisedAt: "2026-11-28T12:00:00Z" }),
    );
    expect(result.decisionByThreadId.get(driverThread)?.decisionId).toBe("whole");
  });

  it("leaves out a decision the server says does not wait on a person", () => {
    const result = attention(
      waitingDecision("agent-default", { waitsOnPerson: false, needsPerson: true }),
      waitingDecision("agent-default-unthreaded", {
        waitsOnPerson: false,
        threadId: null,
        applyAfter: null,
      }),
    );
    expect(result.unthreadedDecisionCount).toBe(0);
    expect(result.decisionByThreadId.size).toBe(0);
  });

  it("leaves a non-waiting decision out of the waiting ones", () => {
    const result = attention(
      waitingDecision("waiting"),
      waitingDecision("not-waiting", { waitsOnPerson: false, raisedAt: earlier }),
    );
    expect(result.decisionByThreadId.get(driverThread)).toMatchObject({
      decisionId: "waiting",
      cardIds: ["dispatch.decision:/repo#waiting"],
    });
  });

  it("trusts an explicit waitsOnPerson over the fields it is computed from", () => {
    const result = attention(
      waitingDecision("protected", {
        waitsOnPerson: true,
        needsPerson: false,
        applyAfter: "2026-11-29T00:00:00Z",
      }),
    );
    expect(result.decisionByThreadId.get(driverThread)?.decisionId).toBe("protected");
  });

  it.each([
    ["needsPerson is true", { needsPerson: true, applyAfter: "2026-11-29T00:00:00Z" }, true],
    ["applyAfter is null", { needsPerson: false, applyAfter: null }, true],
    ["neither holds", { needsPerson: false, applyAfter: "2026-11-29T00:00:00Z" }, false],
  ] as const)(
    "without waitsOnPerson, counts a decision only when it %s",
    (_name, fields, counted) => {
      const { waitsOnPerson: _omitted, ...base } = waitingDecision("legacy");
      const result = attention({ ...base, ...fields });
      expect(result.decisionByThreadId.size).toBe(counted ? 1 : 0);
      const unthreaded = attention({ ...base, ...fields, threadId: null });
      expect(unthreaded.unthreadedDecisionCount).toBe(counted ? 1 : 0);
    },
  );
});
