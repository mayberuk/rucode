import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginAgentRun } from "@t3tools/contracts/pluginCards";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import type { AgentModelCatalog } from "../agentModels.logic";
import {
  boardCardAgentsLine,
  boardCardSpend,
  boardCardStatus,
  boardCardWaitsOnYou,
  type BoardCardSpend,
  type BoardCardStatus,
} from "./boardCard.logic";
import { buildBoardLanes, type BoardLaneCard } from "./boardList.logic";

const nowMs = 1796040000000;
const cutoff = 1795435200000;
const stateAt = "2026-11-29T12:00:00.000Z";
const environmentId = EnvironmentId.make("workstation");

function card(overrides: Partial<BoardLaneCard> = {}): BoardLaneCard {
  return {
    environmentId,
    environmentLabel: "Workstation",
    online: true,
    slug: "checkout",
    title: "Checkout retries",
    lane: "next",
    index: 0,
    orchestratorThreadId: null,
    merged: 0,
    total: 2,
    activityAt: null,
    movedItselfFrom: null,
    closedAt: null,
    outcome: null,
    waitingDecisions: 0,
    initiativeSpendUsd: null,
    agentsRunning: [],
    checkout: null,
    repoRoots: [],
    ...overrides,
  };
}

const done = {
  lane: "done",
  outcome: "dropped",
  closedAt: 1795953600000,
  waitingDecisions: 1,
} as const;

describe("boardCardStatus", () => {
  it.each([
    [
      "offline wins over a closed card with pending work",
      { ...done, online: false },
      { kind: "offline" },
      false,
    ],
    [
      "Done wins over any waiting signal",
      done,
      { kind: "closed", outcome: "dropped", atMs: 1795953600000 },
      false,
    ],
    [
      "zero is a valid close time",
      { lane: "done", outcome: "verified", closedAt: 0 },
      { kind: "closed", outcome: "verified", atMs: 0 },
      false,
    ],
    [
      "missing Done metadata leaves age without inventing a closure",
      { lane: "done", waitingDecisions: 1 },
      { kind: "age", sinceMs: null },
      false,
    ],
    ["a waiting decision waits on you", { waitingDecisions: 1 }, { kind: "decision" }, true],
  ] satisfies Array<[string, Partial<BoardLaneCard>, BoardCardStatus, boolean]>)(
    "%s",
    (_name, fields, status, waits) => {
      const result = boardCardStatus(card(fields), nowMs, 7);
      expect(result).toStrictEqual(status);
      expect(boardCardWaitsOnYou(result)).toBe(waits);
    },
  );

  it.each([
    [
      "Now one millisecond past the window",
      "now",
      cutoff - 1,
      7,
      { kind: "idle", sinceMs: 1795435199999 },
    ],
    [
      "Next one millisecond past the window",
      "next",
      cutoff - 1,
      7,
      { kind: "idle", sinceMs: 1795435199999 },
    ],
    ["exactly at the window", "now", cutoff, 7, { kind: "age", sinceMs: 1795435200000 }],
    [
      "one millisecond before the window",
      "next",
      cutoff + 1,
      7,
      { kind: "age", sinceMs: 1795435200001 },
    ],
    ["Later despite old activity", "later", cutoff - 1, 7, { kind: "age", sinceMs: 1795435199999 }],
    [
      "Parked despite old activity",
      "parked",
      cutoff - 1,
      7,
      { kind: "age", sinceMs: 1795435199999 },
    ],
    ["a zero timestamp", "next", 0, 7, { kind: "idle", sinceMs: 0 }],
    ["missing activity", "next", null, 7, { kind: "age", sinceMs: null }],
    ["malformed activity", "next", Number.NaN, 7, { kind: "age", sinceMs: null }],
    ["future activity", "next", nowMs + 1, 7, { kind: "age", sinceMs: 1796040000001 }],
    ["a custom longer window", "next", cutoff - 1, 8, { kind: "age", sinceMs: 1795435199999 }],
    [
      "a zero-day window with past activity",
      "now",
      nowMs - 1,
      0,
      { kind: "idle", sinceMs: 1796039999999 },
    ],
    [
      "a zero-day window with current activity",
      "now",
      nowMs,
      0,
      { kind: "age", sinceMs: 1796040000000 },
    ],
    ["a negative window", "now", 0, -1, { kind: "age", sinceMs: 0 }],
  ] satisfies Array<[string, BoardLaneCard["lane"], number | null, number, BoardCardStatus]>)(
    "%s",
    (_name, lane, activityAt, idleAfterDays, expected) => {
      const placed = card({ lane, activityAt, index: 2 });
      const status = boardCardStatus(placed, nowMs, idleAfterDays);
      expect(status).toStrictEqual(expected);
      expect(boardCardWaitsOnYou(status)).toBe(false);
      expect([placed.lane, placed.index]).toStrictEqual([lane, 2]);
    },
  );
});

describe("boardCardSpend", () => {
  it.each([
    ["exact", false],
    ["estimated", true],
    ["incomplete", true],
    ["unknown", true],
  ] as const)("marks a lane card's %s initiative total as estimated: %s", (state, estimated) => {
    const lanes = buildBoardLanes(
      [
        {
          environmentId,
          label: "Workstation",
          online: true,
          memberActivity: new Map(),
          state: {
            asOf: stateAt,
            initiatives: [
              {
                slug: "checkout",
                title: null,
                closed: false,
                wave: { current: 1, total: 1, partsSettled: 0, partsTotal: 0 },
                settled: { count: 0, total: 0 },
                running: 0,
                openDecisions: 0,
                spend: { usd: 108, state },
                orchestratorThreadId: null,
                asOf: stateAt,
                parts: [],
              },
            ],
            children: [],
            decisions: [],
            waitingThreadIds: [],
            board: {
              revision: 0,
              placements: [],
              quietAfterDays: null,
              cards: [
                {
                  slug: "checkout",
                  lane: "next",
                  index: 0,
                  movedAt: stateAt,
                  movedItselfFrom: null,
                  returnTo: null,
                  closedAt: null,
                  outcome: null,
                },
              ],
            },
          },
        },
      ],
      { environmentId: null, projectRoot: null },
    );
    expect(boardCardSpend(lanes.next[0]!)).toStrictEqual({ kind: "total", usd: 108, estimated });
  });

  it.each([
    ["unknown spend", {}, { kind: "none" }],
    [
      "an initiative total retains its estimate",
      { initiativeSpendUsd: 108, initiativeSpendState: "estimated" },
      { kind: "total", usd: 108, estimated: true },
    ],
  ] satisfies Array<[string, Partial<BoardLaneCard>, BoardCardSpend]>)(
    "%s",
    (_name, fields, expected) => {
      expect(boardCardSpend(card(fields))).toStrictEqual(expected);
    },
  );
});

describe("boardCardAgentsLine", () => {
  const catalog: AgentModelCatalog = [
    {
      driverKind: ProviderDriverKind.make("claudeAgent"),
      models: [
        { slug: "claude-opus-5-5", name: "Claude Opus 5.5", aliases: ["opus"] },
        { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", aliases: ["sonnet"] },
      ],
    },
    {
      driverKind: ProviderDriverKind.make("codex"),
      models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol" }],
    },
  ];
  const run = (
    engine: string,
    model: string | null,
    role: PluginAgentRun["role"] = "executor",
  ): PluginAgentRun => ({ engine, model, role, part: null });
  const line = (agentsRunning: ReadonlyArray<PluginAgentRun>) =>
    boardCardAgentsLine(card({ agentsRunning }), catalog);

  it.each([
    ["no agents", [], null],
    ["one agent", [run("claude", "opus", "driver")], "1 agent · Opus"],
    [
      "four agents grouped by model, most first",
      [
        run("codex", "gpt-6.2-sol", "reviewer"),
        run("claude", "claude-opus-5-5"),
        run("claude", "claude-sonnet-5-5", "driver"),
        run("claude", "claude-opus-5-5", "fixer"),
      ],
      "4 agents · Opus ×2, Sonnet, Sol",
    ],
    [
      "two agents of different models keep a count of one each",
      [run("claude", "sonnet"), run("claude", "opus")],
      "2 agents · Opus, Sonnet",
    ],
    ["an agent with no recorded model", [run("claude", null)], "1 agent · Claude"],
  ] satisfies Array<[string, ReadonlyArray<PluginAgentRun>, string | null]>)(
    "%s",
    (_name, agents, text) => {
      expect(line(agents)).toBe(text);
    },
  );
});
