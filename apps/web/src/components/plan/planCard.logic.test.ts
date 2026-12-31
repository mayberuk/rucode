import { NodeId, PlanId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PlanCheckState, PlanEstimate } from "@t3tools/contracts/planCheck";
import { describe, expect, it } from "vite-plus/test";

import {
  activeTime,
  axisTicks,
  formatDollars,
  hasEstimate,
  isCurrentProposal,
  matchesDispatchPlan,
  matchesProposedPlan,
  pickedOptions,
  planBars,
  planChoices,
} from "./planCard.logic";

type Part = NonNullable<PlanEstimate["parts"]>[number];

const step = (id: string, name: string, model: string | null) => ({
  id,
  name,
  wave: 1,
  tier: "standard",
  engine: model === null ? null : "claude",
  model,
  dependsOn: [],
  startMinute: 0,
  endMinute: 60,
  dollars: 1,
});
const part = (id: string, name: string, steps: Part["steps"]): Part => ({
  id,
  name,
  repo: "rucode",
  wave: 1,
  phases: steps.length,
  modelMinutes: 60,
  startMinute: 0,
  endMinute: 60,
  dollars: 1,
  steps,
});
const estimate = (parts: Part[]): PlanEstimate => ({
  v: 1,
  type: "plan-estimate",
  likelyMinutes: 60,
  parts,
});
const state = (value: PlanEstimate | null): PlanCheckState => ({
  threadId: ThreadId.make("thread-1"),
  planKey: "key",
  title: "Search across every chat",
  estimate: value,
  stale: false,
  check: { id: "", state: "none", startedAt: null, endedAt: null },
  start: { state: "idle", choices: [] },
});

const single = estimate([
  part("search", "Search", [
    step("1", "Index the messages", "claude-opus-5-6"),
    step("2", "Final check", null),
  ]),
]);

describe("bars", () => {
  it("draws the steps of a one-part plan, and no model for a step without one", () => {
    expect(planBars(single).map((bar) => [bar.name, bar.models.map((m) => m.model)])).toEqual([
      ["Index the messages", ["claude-opus-5-6"]],
      ["Final check", []],
    ]);
  });

  it("draws one bar per part and names each of its steps' models once", () => {
    const bars = planBars(
      estimate([
        part("web", "Web", [
          step("1", "a", "claude-opus-5-6"),
          step("2", "b", "claude-sonnet-5-6"),
          step("3", "c", "claude-opus-5-6"),
          step("4", "d", null),
        ]),
        part("phone", "Phone", [step("1", "e", null)]),
      ]),
    );
    expect(bars.map((bar) => [bar.name, bar.models.map((m) => m.model)])).toEqual([
      ["Web", ["claude-opus-5-6", "claude-sonnet-5-6"]],
      ["Phone", []],
    ]);
  });
});

it("spaces the axis as the design does for a six and an eleven hour plan", () => {
  expect(axisTicks(360)).toEqual([0, 120, 240, 360]);
  expect(axisTicks(660)).toEqual([0, 240, 480]);
});

it("writes hours and dollars the way the card shows them", () => {
  expect(activeTime(360)).toEqual({ unit: "h", count: 6 });
  expect(activeTime(290)).toEqual({ unit: "h", count: 4.8 });
  expect(activeTime(40)).toEqual({ unit: "min", count: 40 });
  expect(formatDollars(52, "en-US")).toBe("$52");
  expect(formatDollars(4.5, "en-US")).toBe("$4.50");
});

it("has no estimate to show without a finish, hours or dollars", () => {
  expect(hasEstimate(null)).toBe(false);
  expect(hasEstimate({ v: 1, type: "plan-estimate", parts: single.parts })).toBe(false);
});

describe("choices", () => {
  const options = [
    { key: "1", label: "Monthly" },
    { key: "2", label: "Yearly" },
  ];
  const need = { part: "search", why: "", atMinute: null, kind: "decide" as const };
  const choices = planChoices([
    { ...need, key: "a", text: "Billing period", options, suggested: "2" },
    { ...need, key: "b", text: "Where it lives", options },
    { key: "c", part: "search", why: "", atMinute: null, kind: "do", text: "Add the key" },
  ]);

  it("sends the default, and leaves a choice without one undecided", () => {
    const result = pickedOptions(choices, new Map(), []);
    expect(result.send).toEqual([{ text: "Billing period", label: "Yearly" }]);
    expect(result.undecided).toEqual(["Where it lives"]);
  });

  it("shows what was sent once the start is under way", () => {
    const result = pickedOptions(choices, new Map(), [
      { text: "Billing period", label: "Monthly" },
    ]);
    expect(result.picked.get("a")).toBe("1");
  });
});

describe("matching a plan to its state", () => {
  const card = {
    specPath: "/repo/.claude/plans/search.md",
    initiative: null,
    part: null,
    phases: [
      { id: "1", name: "Index the messages" },
      { id: "2", name: "Final check" },
    ],
  };

  it("matches a dispatch card by its tasks", () => {
    expect(matchesDispatchPlan(state(single), card)).toBe(true);
    expect(matchesDispatchPlan(state(single), { ...card, phases: card.phases.slice(1) })).toBe(
      false,
    );
    expect(matchesDispatchPlan(state(null), card)).toBe(false);
  });

  it("matches a plan message by its title or by every step it names", () => {
    const named = "- Index the **messages**\n- Final check";
    expect(matchesProposedPlan(state(single), named, "Something else")).toBe(true);
    expect(matchesProposedPlan(state(single), "text", "Search across every chat")).toBe(true);
    expect(matchesProposedPlan(state(single), "- Final check", "Something else")).toBe(false);
    expect(matchesProposedPlan(state(null), named, "Search across every chat")).toBe(false);
  });
});

describe("what a card's Start would approve", () => {
  const whole = estimate([
    part("web", "Web", [step("1", "Page", null)]),
    part("server", "Server", [step("1", "Route", null)]),
  ]);
  const spec = (name: string, phase: string) => ({
    specPath: `/repo/.claude/plans/${name}.md`,
    initiative: null,
    part: null,
    phases: [{ id: "1", name: phase }],
  });

  it("is never one part's card when the estimate has several", () => {
    expect(matchesDispatchPlan(state(whole), spec("web", "Page"))).toBe(false);
    expect(matchesDispatchPlan(state(whole), spec("server", "Route"))).toBe(false);
    expect(matchesProposedPlan(state(whole), "Web and Server", "Web")).toBe(false);
    // The server titles a plan without an initiative after its first part.
    expect(matchesProposedPlan({ ...state(whole), title: "Web" }, "Web, Server", "Web")).toBe(
      false,
    );
    expect(matchesProposedPlan(state(whole), "Web and Server", "Another change")).toBe(false);
    expect(matchesProposedPlan(state(whole), "text", "Search across every chat")).toBe(true);
  });

  it("is a spec's card only for that spec's own part", () => {
    const one = state(estimate([part("web", "Web", [step("1", "Page", null)])]));
    expect(matchesDispatchPlan(one, spec("web", "Page"))).toBe(true);
    expect(matchesDispatchPlan(one, spec("admin", "Page"))).toBe(false);
    expect(matchesDispatchPlan(one, { ...spec("search-web", "Page"), initiative: "search" })).toBe(
      true,
    );
    expect(matchesDispatchPlan(one, { ...spec("w", "Page"), part: "web" })).toBe(true);
  });
});

describe("the proposal a chat is waiting on", () => {
  const runs = [1, 2].map((ordinal) => ({ id: RunId.make(`run-${ordinal}`), ordinal }));
  const plan = (id: string, run: number, status: "active" | "completed" | "draft" = "active") => ({
    id: PlanId.make(id),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make(`run-${run}`),
    nodeId: NodeId.make(`node-${id}`),
    kind: "proposed_plan" as const,
    status,
    markdown: "",
  });
  const item = (id: string) => ({ item: { type: "proposed_plan", planId: PlanId.make(id) } });
  const current = (id: string, plans: ReturnType<typeof plan>[], loaded: string[]) =>
    isCurrentProposal(PlanId.make(id), { plans, runs, visibleTurnItems: loaded.map(item) });

  it("is the newest one, while it is open", () => {
    const both = [plan("old", 1), plan("new", 2)];
    expect(current("old", both, ["old", "new"])).toBe(false);
    expect(current("new", both, ["old", "new"])).toBe(true);
    expect(current("new", [plan("new", 2, "completed")], ["new"])).toBe(false);
    expect(current("new", [plan("new", 2, "draft")], ["new"])).toBe(false);
  });

  it("is not an older one whose successor is outside the loaded history", () => {
    expect(current("old", [plan("old", 1), plan("new", 2)], ["old"])).toBe(false);
  });

  it("is the later of two from one run", () => {
    const both = [plan("first", 1), plan("second", 1)];
    expect(current("first", both, ["first", "second"])).toBe(false);
    expect(current("second", both, ["first", "second"])).toBe(true);
  });
});
