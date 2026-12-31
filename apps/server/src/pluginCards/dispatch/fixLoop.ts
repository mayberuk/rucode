import type {
  DispatchFixFaultKind,
  DispatchFixLoop,
  DispatchFixTry,
} from "@t3tools/contracts/pluginCards";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The rules are synchronous, and a decision's folder must match the question list's.
import * as NodePath from "node:path";

import type { DispatchLivePart } from "../sources/dispatchWaveSnapshot.ts";
import type { DispatchRunFeedRow } from "./runFeed.ts";

export type FixLoopRow = Extract<
  DispatchRunFeedRow,
  { event: "fixloop-opened" | "fixloop-moved" | "fixloop-settled" }
>;
export type GateSettledRow = Extract<DispatchRunFeedRow, { event: "gate-settled" }>;
type DecisionRaisedRow = Extract<DispatchRunFeedRow, { event: "decision-raised" }>;
type DecisionResolvedRow = Extract<DispatchRunFeedRow, { event: "decision-resolved" }>;
export type FixLoopTrailRow = FixLoopRow | GateSettledRow | DecisionRaisedRow | DecisionResolvedRow;
export type LoopLiveness = "running" | "gone" | "unknown";

type TaskRow = Extract<FixLoopRow, { event: "fixloop-opened" | "fixloop-moved" }>;
type Asked = NonNullable<DispatchFixLoop["asked"]>;
type Writable<T> = { -readonly [Key in keyof T]: T[Key] };
type FixTry = Writable<DispatchFixTry>;
type LoopEnd = Writable<Pick<DispatchFixLoop, "state" | "endedAt" | "asked">>;
interface FaultyTask {
  text: string;
  readonly tries: Array<FixTry>;
}

// These follow the limits in the contract; more would make the whole card unsendable.
const FAULTS_MAX = 6;
const TRIES_MAX = 8;
const FAULT_TEXT_MAX = 200;
/** The loop gives up after 45 minutes of work, so a longer silence means it died. */
const SILENCE_MS = 60 * 60 * 1000;
const TAKE_OVER = "take-over";

export const isFixLoopRow = (row: DispatchRunFeedRow): row is FixLoopRow =>
  row.event === "fixloop-opened" ||
  row.event === "fixloop-moved" ||
  row.event === "fixloop-settled";

export const endedClean = (row: DispatchRunFeedRow) =>
  row.event === "fixloop-settled" && row.state === "clean";

const endTry = (current: FixTry, state: "fixed" | "failed", at: string) => {
  if (current.endedAt !== null && current.state === state) return;
  current.state = state;
  current.endedAt = at;
};

const endOpenTries = (
  tasks: ReadonlyMap<string, FaultyTask>,
  state: "fixed" | "failed",
  at: string,
) => {
  for (const { tries } of tasks.values()) {
    const newest = tries.at(-1);
    if (newest?.endedAt === null) endTry(newest, state, at);
  }
};

const moveTask = (tasks: Map<string, FaultyTask>, row: TaskRow) => {
  const task = tasks.get(row.phase) ?? { text: "", tries: [] };
  tasks.set(row.phase, task);
  if (task.text === "") task.text = row.fault ?? "";

  let newest = task.tries.at(-1);
  if (newest === undefined || row.try > newest.number) {
    if (newest?.endedAt === null) endTry(newest, "failed", row.ts);
    newest = { number: row.try, state: "waiting", startedAt: row.ts, endedAt: null };
    task.tries.push(newest);
  } else if (row.try < newest.number) return;

  if (row.state === "fixed") endTry(newest, "fixed", row.ts);
  else if (row.state === "stuck") {
    // dispatch reports a task it stopped for before any fixer ran as a try that only waited.
    if (newest.state === "waiting") task.tries.pop();
    else endTry(newest, "failed", row.ts);
  } else {
    newest.state = row.state;
    newest.endedAt = null;
  }
};

const decisionOf = (
  id: string | undefined,
  loopDir: string,
  rows: ReadonlyArray<FixLoopTrailRow>,
): Asked["decision"] => {
  if (id === undefined || id === "") return null;
  const raised = rows.findLast((row) => row.event === "decision-raised" && row.id === id);
  return { dir: NodePath.resolve(raised?.dir ?? loopDir), id };
};

const takeAnswer = (loop: LoopEnd, row: DecisionResolvedRow | undefined) => {
  // A decision that dispatch withdraws is resolved too, without a choice.
  if (loop.asked === null || row?.choice === undefined || row.choice === "") return;
  loop.asked = {
    ...loop.asked,
    answer: { choice: row.choice, byPerson: row.chosen_by === "person", at: row.ts },
  };
  if (row.choice !== TAKE_OVER) return;
  loop.state = "taken-over";
  loop.endedAt = row.ts;
};

const gateDecided = (row: FixLoopTrailRow): row is GateSettledRow =>
  row.event === "gate-settled" && (row.outcome === "passed" || row.outcome === "failed");

const cutText = (text: string) =>
  text.length <= FAULT_TEXT_MAX ? text : `${text.slice(0, FAULT_TEXT_MAX - 1)}…`;

/** Null when the step has no loop to show. `rows` are those of one step of one run, in feed order. */
export function fixLoopOf(input: {
  readonly rows: ReadonlyArray<FixLoopTrailRow>;
  readonly phases: DispatchLivePart["phases"];
  readonly step: number;
  readonly liveness: LoopLiveness;
  readonly nowMs: number;
  readonly faultKind: (taskId: string, fault: string) => DispatchFixFaultKind;
}): DispatchFixLoop | null {
  const rows = input.rows.slice(input.rows.findLastIndex(endedClean) + 1);
  const first = rows.find(isFixLoopRow);
  const lastIndex = rows.findLastIndex(isFixLoopRow);
  const last = rows[lastIndex];
  if (first === undefined || last === undefined) return null;

  const tasks = new Map<string, FaultyTask>();
  const resolved = new Map<string, DecisionResolvedRow>();
  const loop: LoopEnd = {
    state: "working",
    endedAt: null,
    asked: null,
  };
  for (const row of rows) {
    switch (row.event) {
      case "fixloop-opened":
      case "fixloop-moved":
        loop.state = "working";
        loop.endedAt = null;
        moveTask(tasks, row);
        break;
      case "fixloop-settled":
        if (row.state === "stuck") {
          const decision = decisionOf(row.decision, row.dir, rows);
          endOpenTries(tasks, "failed", row.ts);
          loop.state = "asked";
          loop.endedAt = null;
          loop.asked = { at: row.ts, reason: row.reason, decision, answer: null };
          if (decision !== null) takeAnswer(loop, resolved.get(decision.id));
        } else {
          endOpenTries(tasks, "fixed", row.ts);
          loop.state = "fixed";
          loop.endedAt = row.ts;
        }
        break;
      case "decision-raised":
        resolved.delete(row.id);
        break;
      case "decision-resolved":
        resolved.set(row.id, row);
        if (loop.asked?.decision?.id === row.id) takeAnswer(loop, row);
        break;
      case "gate-settled":
        break;
    }
  }

  if (loop.state === "working") {
    const waits = [...tasks.values()].some(({ tries }) => tries.at(-1)?.state === "waiting");
    const silent = input.nowMs - Date.parse(last.ts) >= SILENCE_MS;
    if (input.liveness === "gone" || (input.liveness === "unknown" && silent && !waits)) {
      loop.state = "stopped";
    }
  }

  let gateFailedAt: string | null = null;
  const gate = rows.slice(lastIndex + 1).findLast(gateDecided);
  if (gate?.outcome === "passed") {
    endOpenTries(tasks, "fixed", gate.ts);
    if (loop.state !== "fixed") loop.endedAt = gate.ts;
    loop.state = "fixed";
  } else if (gate !== undefined && loop.state === "fixed") {
    gateFailedAt = gate.ts;
  }

  const displayName = (name: string | undefined) =>
    name?.replace(/^(?:Phase|Step)\s+\d+\s+—\s+/, "");
  const nameOf = (taskId: string) =>
    displayName(input.phases.find((phase) => phase.id === taskId)?.name);
  const firstOfStep = displayName(input.phases.find((phase) => phase.wave === input.step)?.name);
  return {
    ...loop,
    step: input.step,
    stepsTotal: Math.max(input.step, ...input.phases.map((phase) => phase.wave)),
    title: [...tasks.keys()].map(nameOf).find((name) => name !== undefined) ?? firstOfStep ?? "",
    faults: [...tasks].slice(-FAULTS_MAX).map(([taskId, { text, tries }]) => {
      const kind = input.faultKind(taskId, text);
      return {
        taskId,
        // The apps show this name, and an id must never be on screen.
        task: nameOf(taskId) ?? "",
        kind,
        text: kind === "finding" ? cutText(text) : "",
        tries: tries.slice(-TRIES_MAX),
      };
    }),
    startedAt: first.ts,
    gateFailedAt,
  };
}
