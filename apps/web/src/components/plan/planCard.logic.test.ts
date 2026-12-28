import { type PlanCheckState, type PlanEstimate, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  activeTime,
  axisTicks,
  formatDollars,
  hasEstimate,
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
    task: "search",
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
