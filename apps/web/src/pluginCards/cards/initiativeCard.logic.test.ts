import type {
  DispatchInitiativeCardData,
  PluginInitiativeBoard,
  PluginInitiativePart,
  PluginInitiativeStage,
  PluginInitiativeWave,
} from "@t3tools/contracts";
import { mFallback } from "gt-react";
import { assert, describe, expect, it } from "vite-plus/test";

import type { InitiativeBoardView } from "../live/liveAtoms";
import { initiativeCardModel } from "./initiativeCard.logic";

const card: DispatchInitiativeCardData = {
  slug: "reliability",
  title: "Reliability",
  reviewStage: null,
};

function branch(id: string, overrides: Partial<PluginInitiativePart> = {}): PluginInitiativePart {
  return {
    id,
    title: id,
    wave: 1,
    status: "planned",
    phases: [],
    gate: null,
    branch: null,
    mergeRequest: null,
    cost: { usd: null, state: "unknown" },
    startedAt: null,
    lastEventAt: null,
    ...overrides,
  };
}

function wave(
  number: number,
  parts: readonly PluginInitiativePart[],
  state?: PluginInitiativeStage["state"],
  approval: PluginInitiativeStage["approval"] = null,
): PluginInitiativeWave {
  return {
    number,
    name: `Branch group ${number}`,
    state: "waiting",
    parts,
    partsTotal: parts.length,
    partsSettled: 0,
    moreParts: 0,
    ...(state && {
      stage: { state, plans: { written: 0, total: parts.length }, needsPerson: true, approval },
    }),
  };
}

function board(
  waves: readonly PluginInitiativeWave[] = [],
  currentWave = 2,
): PluginInitiativeBoard {
  return {
    slug: card.slug,
    title: card.title,
    closed: false,
    startedAt: null,
    asOf: "2026-12-20T22:00:00Z",
    headline: { kind: "waiting", nextPart: null },
    parts: { settled: 0, total: waves.flatMap(({ parts }) => parts).length },
    spend: { usd: null, state: "unknown", ceilingUsd: null },
    currentWave,
    waves,
    needsYou: [],
  };
}

const model = (snapshot: PluginInitiativeBoard, reviewStage: number | null = null) =>
  initiativeCardModel(
    { ...card, reviewStage },
    { status: "ready", board: snapshot, needsYou: [] },
    mFallback,
  );

const coordinator = { actor: "coordinator", at: null, summary: null } as const;
const draftingBranch = branch("Draft", {
  backlog: { outcome: null, dependsOn: [], interfaces: [] },
});
const inProgress = branch("Storage", {
  status: "running",
  repo: "worker",
  plan: { tasks: 4, steps: 3, risky: 2 },
  phases: [
    { id: "1", name: "Prepare", state: "done", step: 1, attempt: null },
    { id: "2", name: "Migrate", state: "running", step: 2, attempt: null },
    { id: "3", name: "Verify", state: "pending", step: 3, attempt: null },
  ],
});
const failed = branch("Retries", {
  status: "gate-fail",
  phases: [
    { id: "1", name: "Prepare", state: "done", attempt: 1 },
    { id: "2", name: "Build", state: "done", attempt: 3 },
  ],
  gate: {
    state: "failed",
    at: null,
    checks: [
      { id: "types", state: "pass", summary: "Types match" },
      { id: "tests", state: "fail", summary: "Unit tests failed" },
    ],
  },
});

describe("initiative card model", () => {
  it.each(["loading", "unavailable"] as const)(
    "keeps a %s subscription out of the ready modes",
    (status) => {
      const view: InitiativeBoardView = { status, board: board([]), needsYou: [] };
      expect(initiativeCardModel(card, view, mFallback).mode).toBe(status);
    },
  );

  it("selects the card's live review stage over an earlier unfinished stage and projects its plan states", () => {
    const snapshot = board(
      [
        wave(1, [inProgress], "running"),
        wave(
          2,
          [
            branch("Search", { status: "specced" }),
            draftingBranch,
            branch("Exports", { status: "briefed" }),
          ],
          "review",
        ),
      ],
      1,
    );
    expect(model(snapshot, 2)).toMatchObject({
      mode: "review",
      activeStage: 2,
      showApproval: true,
      stages: [
        { number: 1, rows: [{ title: "Storage", state: "Running · step 2 of 3" }] },
        {
          number: 2,
          state: "review",
          rows: [
            { title: "Search", state: "Plan written" },
            { title: "Draft", state: "Plan drafting" },
            { title: "Exports", state: "Plan drafting" },
          ],
        },
      ],
    });
  });

  it.each([
    ["a changed stage", "approved", true, coordinator, "running"],
    ["a coordinator-only review", "review", false, null, "review"],
    ["a recorded approval", "review", true, coordinator, "review"],
  ] as const)("hides the approval actions for %s", (_, state, needsPerson, approval, mode) => {
    const stage = wave(2, [draftingBranch], state, approval);
    expect(
      model(
        board([
          { ...stage, stage: { state, needsPerson, approval, plans: { written: 0, total: 1 } } },
        ]),
        2,
      ),
    ).toMatchObject({ mode, showApproval: false });
  });

  it("uses the lowest unmerged stage and counts progress by branch in stage order", () => {
    const snapshot = board(
      [
        wave(4, [draftingBranch], "drafting"),
        wave(3, [branch("Search", { status: "specced" })], "approved", coordinator),
        wave(2, [inProgress, failed], "running"),
        wave(1, [branch("Driver", { status: "merged" })], "merged", coordinator),
      ],
      3,
    );
    expect(model(snapshot)).toMatchObject({
      mode: "running",
      activeStage: 2,
      merged: 1,
      total: 5,
      stages: [
        {
          number: 1,
          label: "Stage 1 in the initiative",
          state: "merged",
          summary: "1 of 1 merged",
          cells: [{ id: "Driver", state: "merged" }],
        },
        {
          number: 2,
          label: "Stage 2 in the initiative",
          state: "running",
          summary: "0 of 2 merged",
          cells: [
            { id: "Storage", state: "active" },
            { id: "Retries", state: "failed" },
          ],
        },
        {
          number: 3,
          label: "Stage 3 in the initiative",
          state: "approved",
          summary: "1 branch · plans approved by the coordinator",
          cells: [{ id: "Search", state: "waiting" }],
        },
        {
          number: 4,
          label: "Stage 4 in the initiative",
          state: "drafting",
          summary: "1 branch · plans drafting",
          cells: [{ id: "Draft", state: "backlog" }],
        },
      ],
    });
  });

  it("uses currentWave with no stage information and treats an older backlog branch as planned", () => {
    const snapshot = board([wave(1, [branch("Earlier")]), wave(2, [draftingBranch])]);
    const result = model(snapshot, 2);
    assert(result.mode === "running");
    expect(result.activeStage).toBe(2);
    expect(result.showApproval).toBe(false);
    expect(result.stages[0]).toMatchObject({ number: 1, label: "Stage 1 in the initiative" });
    expect(result.stages.find(({ number }) => number === result.activeStage)).toMatchObject({
      number: 2,
      label: "Stage 2 in the initiative",
      cells: [{ id: "Draft", state: "waiting" }],
      rows: [{ title: "Draft", state: "Planned" }],
    });
  });

  it("reports plans as drafting for a backlog stage with multiple branches", () => {
    expect(
      model(
        board([
          wave(1, [inProgress], "running"),
          wave(2, [draftingBranch, { ...draftingBranch, id: "Receipts" }], "backlog"),
        ]),
      ),
    ).toMatchObject({
      activeStage: 1,
      stages: [
        { number: 1, summary: "0 of 1 merged" },
        { number: 2, summary: "2 branches · plans drafting" },
      ],
    });
  });

  it.each([
    ["all branches merged", [branch("Storage", { status: "merged" })], false, "done", null, true],
    [
      "board closed with every branch merged",
      [branch("Storage", { status: "merged" })],
      true,
      "done",
      null,
      true,
    ],
    ["board closed before a branch merged", [inProgress], true, "done", null, false],
    ["no branches", [], false, "running", 2, false],
    [
      "merge request still open",
      [branch("Storage", { status: "mr-open" })],
      false,
      "running",
      2,
      false,
    ],
  ] as const)(
    "derives the mode and active stage with %s",
    (_, branches, closed, mode, activeStage, allMerged) => {
      expect(model({ ...board([wave(2, branches)]), closed })).toMatchObject({
        mode,
        activeStage,
        allMerged,
        total: branches.length,
      });
    },
  );

  it.each([
    [branch("Driver", { status: "merged" }), "Merged", null, null],
    [inProgress, "Running · step 2 of 3", "worker · 4 tasks · 3 steps · 2 risky", null],
    [branch("Legacy", { status: "running" }), "Running", null, null],
    [failed, "Gate failed", null, "Unit tests failed · attempt 3"],
    [
      {
        ...failed,
        phases: [],
        gate: { state: "failed", at: null, checks: [{ id: "types", state: "fail", summary: "" }] },
      } satisfies PluginInitiativePart,
      "Gate failed",
      null,
      "types",
    ],
    [{ ...failed, phases: [], gate: null }, "Gate failed", null, null],
    [
      branch("Search", { status: "specced", repo: "web", plan: { tasks: 1, steps: 1, risky: 0 } }),
      "Plan written",
      "web · 1 task · 1 step",
      null,
    ],
    [branch("Receipt history"), "Planned", null, null],
    [draftingBranch, "Plan drafting", null, null],
  ] as const)(
    "derives %s state, optional branch detail, and gate detail",
    (part, state, detail, gateDetail) => {
      const result = model(board([wave(2, [part], "running")]));
      if (!("stages" in result)) throw new Error(`Expected a ready initiative, got ${result.mode}`);
      expect(
        result.stages.flatMap(({ rows }) =>
          rows.map((row) => [row.title, row.state, row.detail, row.gateDetail]),
        ),
      ).toEqual([[part.title, state, detail, gateDetail]]);
    },
  );
});
