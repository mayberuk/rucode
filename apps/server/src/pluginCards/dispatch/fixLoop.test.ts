import { describe, expect, it } from "@effect/vitest";

import type { DispatchLivePart } from "../sources/dispatchWaveSnapshot.ts";
import { type FixLoopTrailRow, fixLoopOf, type LoopLiveness } from "./fixLoop.ts";

/** Minutes after 10:00. */
const at = (minute: number) =>
  `2026-11-21T${String(10 + Math.floor(minute / 60))}:${String(minute % 60).padStart(2, "0")}:00Z`;

const STEP = { schema: "dp-run/1", dir: "/repo", part: "notes", wave: 3 } as const;
const LOOP = { ...STEP, run: "r-1", pid: 77 };

type Working = "waiting" | "fixing" | "checking" | "reviewing";
const opened = (minute: number, phase: string, fault: string, state: Working = "fixing") =>
  ({ ...LOOP, event: "fixloop-opened", ts: at(minute), phase, state, try: 1, fault }) as const;
const moved = (
  minute: number,
  phase: string,
  state: Working | "fixed" | "stuck",
  number = 1,
  fault?: string,
) =>
  ({
    ...LOOP,
    event: "fixloop-moved",
    ts: at(minute),
    phase,
    state,
    try: number,
    ...(fault === undefined ? {} : { fault }),
  }) as const;
const settled = (minute: number, state: "clean" | "fixed") =>
  ({ ...LOOP, event: "fixloop-settled", ts: at(minute), state }) as const;
const stuck = (minute: number, decision?: string) =>
  ({
    ...LOOP,
    event: "fixloop-settled",
    ts: at(minute),
    state: "stuck",
    reason: "two-failed",
    ...(decision === undefined ? {} : { decision }),
  }) as const;
const gate = (minute: number, outcome: string) =>
  ({ ...STEP, run: "r-1", event: "gate-settled", ts: at(minute), outcome }) as const;
const raised = (minute: number, id: string, dir = "/repo") =>
  ({ ...STEP, dir, event: "decision-raised", ts: at(minute), id, kind: "fix-loop" }) as const;
const resolved = (minute: number, id: string, choice: string | undefined, chosenBy = "person") =>
  ({
    ...STEP,
    event: "decision-resolved",
    ts: at(minute),
    id,
    kind: "fix-loop",
    state: choice === undefined ? "superseded" : "answered",
    chosen_by: chosenBy,
    ...(choice === undefined ? {} : { choice }),
  }) as const;

const PHASES: DispatchLivePart["phases"] = [
  { id: "model", name: "Data model", wave: 1, tier: "standard" },
  { id: "list", name: "Ticket list", wave: 3, tier: "standard" },
  { id: "search", name: "Search box", wave: 3, tier: "standard" },
  { id: "filters", name: "Filters", wave: 3, tier: "standard" },
  { id: "export", name: "Export", wave: 5, tier: "standard" },
];

const loopAt = (
  minute: number,
  rows: ReadonlyArray<FixLoopTrailRow>,
  liveness: LoopLiveness = "running",
) =>
  fixLoopOf({
    rows,
    phases: PHASES,
    step: 3,
    liveness,
    nowMs: Date.parse(at(minute)),
    faultKind: () => "finding",
  });

const triesOf = (loop: ReturnType<typeof loopAt>) =>
  loop?.faults.map(({ taskId, tries }) => [
    taskId,
    ...tries.map((attempt) => [attempt.number, attempt.state, attempt.startedAt, attempt.endedAt]),
  ]);

const FAULT = "The list is empty";
const twoFailed = [
  opened(5, "list", FAULT),
  moved(10, "list", "fixing", 2),
  raised(19, "d-1"),
  stuck(20, "d-1"),
];

describe("a step without a loop", () => {
  it.each([
    ["no row", []],
    [
      "only a gate and a decision",
      [raised(1, "d-1"), resolved(2, "d-1", "yes"), gate(3, "failed")],
    ],
    ["only a clean end", [settled(5, "clean")]],
    ["a review that ended clean", [opened(4, "list", FAULT, "reviewing"), settled(5, "clean")]],
  ] as const)("has none with %s", (_label, rows) => {
    expect(loopAt(6, rows)).toBeNull();
  });
});

describe("tries", () => {
  it("sends the whole loop while the first try is being fixed", () => {
    expect(loopAt(6, [opened(5, "search", "The search finds nothing")])).toEqual({
      state: "working",
      step: 3,
      stepsTotal: 5,
      title: "Search box",
      faults: [
        {
          taskId: "search",
          task: "Search box",
          kind: "finding",
          text: "The search finds nothing",
          tries: [{ number: 1, state: "fixing", startedAt: at(5), endedAt: null }],
        },
      ],
      startedAt: at(5),
      endedAt: null,
      gateFailedAt: null,
      asked: null,
    });
  });

  it.each(["fixing", "checking", "reviewing"] as const)(
    "keeps the try and its start when it moves to %s",
    (state) => {
      const rows = [opened(5, "list", FAULT, "waiting"), moved(8, "list", state)];
      expect(triesOf(loopAt(9, rows))).toEqual([["list", [1, state, at(5), null]]]);
    },
  );

  it("fails an open try when the next begins, for a second and a third try", () => {
    const rows = [
      opened(5, "list", FAULT),
      moved(8, "list", "checking"),
      moved(10, "list", "fixing", 2),
      moved(14, "list", "reviewing", 2),
      moved(16, "list", "fixing", 3),
    ];
    expect(triesOf(loopAt(17, rows))).toEqual([
      [
        "list",
        [1, "failed", at(5), at(10)],
        [2, "failed", at(10), at(16)],
        [3, "fixing", at(16), null],
      ],
    ]);
  });

  it("keeps the end of a try that was reported stuck before the next began", () => {
    const rows = [
      opened(5, "list", FAULT),
      moved(8, "list", "stuck"),
      moved(12, "list", "fixing", 2),
    ];
    expect(triesOf(loopAt(13, rows))).toEqual([
      ["list", [1, "failed", at(5), at(8)], [2, "fixing", at(12), null]],
    ]);
  });

  it("shows no try where dispatch stopped before a fixer ran", () => {
    const rows = [
      opened(5, "list", "its review has no answer: it did not run", "waiting"),
      moved(5, "list", "stuck"),
      stuck(6, "d-1"),
    ];
    expect(triesOf(loopAt(7, rows))).toEqual([["list"]]);
  });

  it("keeps the words of a fault that is no finding to itself", () => {
    const input = { phases: PHASES, step: 3, liveness: "running", nowMs: 0 } as const;
    const rows = [opened(5, "list", "its executor has no result")];
    const loop = fixLoopOf({ ...input, rows, faultKind: () => "unknown" });
    expect(loop?.faults).toMatchObject([{ kind: "unknown", text: "" }]);
  });

  it("follows three tasks at once, one of them stuck, and says it was asked", () => {
    const rows = [
      opened(5, "search", "The search finds nothing"),
      moved(6, "list", "fixing", 1, FAULT),
      moved(7, "filters", "waiting", 1, "The filters reset"),
      moved(9, "search", "stuck"),
      moved(11, "list", "fixed"),
      raised(14, "d-1"),
    ];
    expect(loopAt(14, rows)?.state).toBe("working");
    expect(triesOf(loopAt(14, rows))).toEqual([
      ["search", [1, "failed", at(5), at(9)]],
      ["list", [1, "fixed", at(6), at(11)]],
      ["filters", [1, "waiting", at(7), null]],
    ]);

    const ended = loopAt(16, [...rows, stuck(15, "d-1")]);
    expect(ended).toMatchObject({ state: "asked", title: "Search box", endedAt: null });
    expect(triesOf(ended)).toEqual([
      ["search", [1, "failed", at(5), at(9)]],
      ["list", [1, "fixed", at(6), at(11)]],
      ["filters", [1, "failed", at(7), at(15)]],
    ]);
  });

  it("is fixed when it settles so, with every open try", () => {
    const rows = [
      opened(5, "list", FAULT),
      moved(6, "search", "reviewing", 1, "The search finds nothing"),
      moved(8, "list", "fixed"),
      settled(12, "fixed"),
    ];
    const loop = loopAt(200, rows, "gone");
    expect(loop).toMatchObject({ state: "fixed", endedAt: at(12), gateFailedAt: null });
    expect(triesOf(loop)).toEqual([
      ["list", [1, "fixed", at(5), at(8)]],
      ["search", [1, "fixed", at(6), at(12)]],
    ]);
  });

  it("keeps the 8 newest tries of a task, and the start of the loop", () => {
    const rows = [
      opened(1, "list", FAULT),
      ...Array.from({ length: 9 }, (_, index) => moved(index + 2, "list", "fixing", index + 2)),
    ];
    const loop = loopAt(12, rows);
    expect(loop?.faults[0]?.tries.map(({ number }) => number)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
    expect(loop?.startedAt).toBe(at(1));
  });

  it("keeps the 6 newest faults", () => {
    const rows = Array.from({ length: 8 }, (_, index) =>
      moved(index + 1, `task-${index + 1}`, "fixing", 1, `Fault ${index + 1}`),
    );
    expect(loopAt(12, rows)?.faults.map(({ taskId, text }) => [taskId, text])).toEqual([
      ["task-3", "Fault 3"],
      ["task-4", "Fault 4"],
      ["task-5", "Fault 5"],
      ["task-6", "Fault 6"],
      ["task-7", "Fault 7"],
      ["task-8", "Fault 8"],
    ]);
  });

  it("does not show the id of a task the plan lacks, and takes the step's first task as title", () => {
    expect(loopAt(6, [opened(5, "T-99", FAULT)])).toMatchObject({
      title: "Ticket list",
      faults: [{ task: "", text: FAULT }],
    });
  });

  it.each([
    ["Phase 4 — The choosing rule", "The choosing rule"],
    [
      "Step 8 — The /babysit command, its papers and the release",
      "The /babysit command, its papers and the release",
    ],
    ["Show Phase 4 — The choosing rule", "Show Phase 4 — The choosing rule"],
  ])("uses the display name for %s in the fault and both title paths", (name, displayName) => {
    const input = {
      phases: [{ id: "list", name, wave: 3, tier: "standard" }],
      step: 3,
      liveness: "running",
      nowMs: Date.parse(at(6)),
      faultKind: () => "finding" as const,
    } as const;
    expect(fixLoopOf({ ...input, rows: [opened(5, "list", FAULT)] })).toMatchObject({
      title: displayName,
      faults: [{ task: displayName }],
    });
    expect(fixLoopOf({ ...input, rows: [opened(5, "unknown", FAULT)] })).toMatchObject({
      title: displayName,
      faults: [{ task: "" }],
    });
  });

  it("takes the title from the first task with a fault that the plan names", () => {
    const rows = [
      opened(5, "T-99", FAULT),
      moved(6, "filters", "fixing", 1, "The filters reset"),
      moved(7, "search", "fixing", 1, "The search finds nothing"),
    ];
    expect(loopAt(8, rows)?.title).toBe("Filters");
  });

  it("leaves the newest try alone when a row names an older one", () => {
    const rows = [
      opened(5, "list", FAULT),
      moved(10, "list", "fixing", 2),
      moved(11, "list", "fixed", 1),
    ];
    expect(triesOf(loopAt(12, rows))).toEqual([
      ["list", [1, "failed", at(5), at(10)], [2, "fixing", at(10), null]],
    ]);
  });

  it.each([
    [200, "x".repeat(200)],
    [201, `${"x".repeat(199)}…`],
  ])("keeps a fault of %i characters within the 200 a card can hold", (length, text) => {
    expect(loopAt(6, [opened(5, "list", "x".repeat(length))])?.faults[0]?.text).toBe(text);
  });
});

describe("the question", () => {
  it("is named with the folder of the raised decision, resolved", () => {
    const rows = [
      opened(5, "list", FAULT),
      raised(19, "d-1", "/repo/other/../main/"),
      stuck(20, "d-1"),
    ];
    expect(loopAt(21, rows)).toMatchObject({
      state: "asked",
      endedAt: null,
      asked: { at: at(20), decision: { dir: "/repo/main", id: "d-1" }, answer: null },
    });
  });

  it("falls back to the loop's own folder when the decision was never read", () => {
    const rows = [opened(5, "list", FAULT), raised(19, "d-other", "/elsewhere"), stuck(20, "d-1")];
    expect(loopAt(21, rows)?.asked?.decision).toEqual({ dir: "/repo", id: "d-1" });
  });

  it("is still asked when the end names no decision", () => {
    expect(loopAt(21, [opened(5, "list", FAULT), stuck(20)])).toMatchObject({
      state: "asked",
      asked: { at: at(20), decision: null, answer: null },
    });
  });

  it.each([
    ["try-again", "person", true, "asked", null],
    ["leave-it", "coordinator", false, "asked", null],
    ["take-over", "person", true, "taken-over", at(25)],
    ["take-over", "coordinator", false, "taken-over", at(25)],
  ] as const)("answered %s by the %s", (choice, by, byPerson, state, endedAt) => {
    const loop = loopAt(26, [...twoFailed, resolved(25, "d-1", choice, by)]);
    expect(loop).toMatchObject({ state, endedAt });
    expect(loop?.asked).toEqual({
      at: at(20),
      reason: "two-failed",
      decision: { dir: "/repo", id: "d-1" },
      answer: { choice, byPerson, at: at(25) },
    });
  });

  it("takes an answer that the feed holds before the loop's end", () => {
    const rows = [
      opened(5, "list", FAULT),
      raised(18, "d-1"),
      resolved(19, "d-1", "take-over"),
      stuck(20, "d-1"),
    ];
    expect(loopAt(21, rows)).toMatchObject({
      state: "taken-over",
      asked: { answer: { choice: "take-over", byPerson: true, at: at(19) } },
    });
  });

  it.each([
    ["the answer to another decision", resolved(25, "d-2", "take-over")],
    ["a withdrawn decision", resolved(25, "d-1", undefined)],
  ])("stays open after %s", (_label, row) => {
    expect(loopAt(26, [...twoFailed, row])).toMatchObject({
      state: "asked",
      asked: { answer: null },
    });
  });

  it.each(["try-again", "take-over"])(
    "goes on with the next try after %s, and keeps the answer",
    (choice) => {
      const loop = loopAt(31, [
        ...twoFailed,
        resolved(25, "d-1", choice),
        moved(30, "list", "fixing", 3),
      ]);
      expect(loop).toMatchObject({
        state: "working",
        endedAt: null,
        asked: { answer: { choice, byPerson: true, at: at(25) } },
      });
      expect(triesOf(loop)).toEqual([
        [
          "list",
          [1, "failed", at(5), at(10)],
          [2, "failed", at(10), at(20)],
          [3, "fixing", at(30), null],
        ],
      ]);
    },
  );

  it("does not reuse the old answer when the same decision is raised again", () => {
    const loop = loopAt(50, [
      ...twoFailed,
      resolved(25, "d-1", "take-over"),
      moved(30, "list", "fixing", 3),
      raised(39, "d-1"),
      stuck(40, "d-1"),
    ]);
    expect(loop).toMatchObject({ state: "asked", asked: { at: at(40), answer: null } });
  });

  it("is the newest one when the loop asks again", () => {
    const loop = loopAt(50, [
      ...twoFailed,
      resolved(25, "d-1", "try-again"),
      moved(30, "list", "fixing", 3),
      raised(39, "d-2"),
      stuck(40, "d-2"),
    ]);
    expect(loop).toMatchObject({
      state: "asked",
      asked: { at: at(40), decision: { dir: "/repo", id: "d-2" }, answer: null },
    });
  });
});

describe("whether the loop still lives", () => {
  const fixing = [opened(5, "list", FAULT)];
  const waiting = [
    opened(3, "list", FAULT),
    moved(5, "search", "waiting", 1, "The search finds nothing"),
  ];
  const waited = [...waiting, moved(5, "search", "fixing")];
  it.each([
    ["gone at once", "gone", 6, fixing, "stopped"],
    ["gone while a task waits", "gone", 6, waiting, "stopped"],
    ["running and silent for two hours", "running", 125, fixing, "working"],
    ["unknown and silent for 59 minutes", "unknown", 64, fixing, "working"],
    ["unknown and silent for 60 minutes", "unknown", 65, fixing, "stopped"],
    ["unknown and silent for 61 minutes", "unknown", 66, fixing, "stopped"],
    ["unknown while a task waits for two hours", "unknown", 125, waiting, "working"],
    ["unknown and silent after the wait", "unknown", 66, waited, "stopped"],
  ] as const)("%s", (_label, liveness, minute, rows, state) => {
    const loop = loopAt(minute, rows, liveness);
    expect(loop).toMatchObject({ state, endedAt: null });
    expect(loop?.faults[0]?.tries.at(-1)).toMatchObject({ state: "fixing", endedAt: null });
  });

  it("leaves a loop that asked as it is when its process is gone", () => {
    expect(loopAt(500, twoFailed, "gone")?.state).toBe("asked");
  });

  it("works again when a stopped loop writes a new row", () => {
    const rows = [...fixing, moved(90, "list", "checking")];
    expect(loopAt(91, rows, "unknown")?.state).toBe("working");
  });
});

describe("the step's gate", () => {
  const takenOver = [...twoFailed, resolved(25, "d-1", "take-over")];
  const fixed = [opened(5, "list", FAULT), settled(12, "fixed")];

  it.each([
    ["after a take-over", takenOver, "taken-over", "failed", at(20)],
    ["after a question", twoFailed, "asked", "failed", at(20)],
    [
      "after the loop stopped",
      [opened(5, "list", FAULT), moved(10, "list", "checking", 2)],
      "stopped",
      "fixed",
      at(40),
    ],
  ] as const)("settles the loop as fixed when it passes %s", (_label, rows, before, last, end) => {
    expect(loopAt(39, rows, "gone")?.state).toBe(before);
    const loop = loopAt(41, [...rows, gate(40, "passed")], "gone");
    expect(loop).toMatchObject({ state: "fixed", endedAt: at(40), gateFailedAt: null });
    expect(triesOf(loop)).toEqual([["list", [1, "failed", at(5), at(10)], [2, last, at(10), end]]]);
  });

  it("keeps the loop's own end when it had already ended as fixed", () => {
    expect(loopAt(41, [...fixed, gate(40, "passed")])).toMatchObject({
      state: "fixed",
      endedAt: at(12),
      gateFailedAt: null,
    });
  });

  it("changes nothing when it passed before the loop's last row", () => {
    const rows = [opened(5, "list", FAULT), gate(10, "passed"), stuck(20)];
    expect(loopAt(21, rows)).toMatchObject({ state: "asked", endedAt: null });
  });

  it("gives a fixed loop the time it failed", () => {
    expect(loopAt(41, [...fixed, gate(40, "failed")])).toMatchObject({
      state: "fixed",
      endedAt: at(12),
      gateFailedAt: at(40),
    });
  });

  it("counts only the newest result", () => {
    expect(loopAt(51, [...fixed, gate(40, "failed"), gate(50, "passed")])).toMatchObject({
      state: "fixed",
      gateFailedAt: null,
    });
    expect(loopAt(51, [...fixed, gate(40, "passed"), gate(50, "failed")])?.gateFailedAt).toBe(
      at(50),
    );
    expect(loopAt(51, [...fixed, gate(40, "failed"), gate(50, "blocked")])?.gateFailedAt).toBe(
      at(40),
    );
  });

  it.each([
    ["asked", twoFailed],
    ["taken-over", takenOver],
    ["stopped", [opened(5, "list", FAULT)]],
  ] as const)("leaves a loop that is %s when it fails or gives no result", (state, rows) => {
    for (const outcome of ["failed", "blocked", "cancelled", "odd"]) {
      expect(loopAt(41, [...rows, gate(40, outcome)], "gone"), outcome).toMatchObject({
        state,
        gateFailedAt: null,
      });
    }
  });

  it.each(["blocked", "cancelled", "odd"])("leaves a fixed loop alone when it is %s", (outcome) => {
    expect(loopAt(41, [...fixed, gate(40, outcome)])).toMatchObject({
      state: "fixed",
      endedAt: at(12),
      gateFailedAt: null,
    });
  });
});
