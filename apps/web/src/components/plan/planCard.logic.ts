import type { PlanCheckState, PlanEstimate } from "@t3tools/contracts";

type Parts = NonNullable<PlanEstimate["parts"]>;
type Needs = NonNullable<PlanEstimate["needs"]>;
type CheckItem = NonNullable<PlanEstimate["check"]>["items"][number];

export interface PlanModel {
  readonly engine: string | null;
  readonly model: string;
}

export interface PlanBar {
  readonly key: string;
  readonly name: string;
  readonly from: number;
  readonly to: number;
  readonly models: ReadonlyArray<PlanModel>;
}

export const hasEstimate = (estimate: PlanEstimate | null): estimate is PlanEstimate =>
  estimate !== null &&
  (estimate.likelyMinutes != null || estimate.dollars != null || estimate.finish != null);

function modelsOf(steps: Parts[number]["steps"]): ReadonlyArray<PlanModel> {
  const byModel = new Map<string, PlanModel>();
  for (const { engine, model } of steps) {
    if (model !== null) byModel.set(model, { engine, model });
  }
  return [...byModel.values()];
}

export function planBars(estimate: PlanEstimate): ReadonlyArray<PlanBar> {
  const parts = estimate.parts ?? [];
  const rows =
    parts.length === 1 ? parts[0]!.steps.map((step) => ({ ...step, steps: [step] })) : parts;
  return rows.map((row) => ({
    key: row.id,
    name: row.name,
    from: row.startMinute,
    to: row.endMinute,
    models: modelsOf(row.steps),
  }));
}

const TICK_MINUTES = [15, 30, 60, 120, 240, 480, 720, 1440, 2880, 5760, 10_080];
const MAX_TICK_INTERVALS = 3;

export function axisTicks(totalMinutes: number): ReadonlyArray<number> {
  const step =
    TICK_MINUTES.find((minutes) => totalMinutes / minutes < MAX_TICK_INTERVALS + 1) ??
    Math.ceil(totalMinutes / MAX_TICK_INTERVALS);
  return Array.from({ length: Math.floor(totalMinutes / step) + 1 }, (_, index) => index * step);
}

export function activeTime(minutes: number): { unit: "min" | "h"; count: number } {
  if (Math.round(minutes) < 60) return { unit: "min", count: Math.round(minutes) };
  const hours = minutes / 60;
  return { unit: "h", count: hours < 10 ? Math.round(hours * 10) / 10 : Math.round(hours) };
}

export function formatDollars(value: number, locale?: string): string {
  const whole = value >= 10 || Number.isInteger(value);
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    currencyDisplay: "narrowSymbol",
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  }).format(value);
}

export interface PlanChoiceRow {
  readonly key: string;
  readonly text: string;
  readonly options: ReadonlyArray<{ readonly key: string; readonly label: string }>;
  /** Null when the plan names no default among its options, so the person has to decide. */
  readonly suggested: string | null;
}

export function planChoices(needs: Needs): ReadonlyArray<PlanChoiceRow> {
  return needs.flatMap((need) => {
    if (need.kind !== "decide") return [];
    const options = need.options ?? [];
    const suggested = options.some((option) => option.key === need.suggested)
      ? need.suggested!
      : null;
    return [{ key: need.key, text: need.text, options, suggested }];
  });
}

export function pickedOptions(
  choices: ReadonlyArray<PlanChoiceRow>,
  picks: ReadonlyMap<string, string>,
  recorded: PlanCheckState["start"]["choices"],
) {
  const picked = new Map<string, string>();
  const send: { text: string; label: string }[] = [];
  const undecided: string[] = [];
  for (const choice of choices) {
    const sent = recorded.find((entry) => entry.text === choice.text);
    const key =
      choice.options.find((option) => option.label === sent?.label)?.key ??
      picks.get(choice.key) ??
      choice.suggested;
    const option = choice.options.find((entry) => entry.key === key);
    if (option) {
      picked.set(choice.key, option.key);
      send.push({ text: choice.text, label: option.label });
    } else undecided.push(choice.text);
  }
  return { picked, send, undecided };
}

export function changeRows(items: ReadonlyArray<CheckItem>) {
  return items.map((item) => {
    const applied = item.outcome === "applied";
    return {
      applied,
      text: (applied ? item.change : null) ?? item.finding,
      why: applied ? null : item.why,
      // Positive is saved, negative is added; zero and unknown say nothing.
      minutes: applied ? item.savesMinutes || null : null,
      dollars: applied ? item.savesDollars || null : null,
    };
  });
}

export const partKey = (state: PlanCheckState) =>
  JSON.stringify((state.estimate?.parts ?? []).map((part) => part.id).sort());

const plain = (text: string) =>
  text.toLowerCase().replace(/[`*_]/g, "").replace(/\s+/g, " ").trim();

/** A plan message carries no plan key, so it is matched on the names the estimate took from it. */
export function matchesProposedPlan(
  state: PlanCheckState,
  markdown: string,
  title: string | null,
): boolean {
  if (!hasEstimate(state.estimate)) return false;
  const parts = state.estimate.parts ?? [];
  const heading = title === null ? "" : plain(title);
  if (heading !== "") {
    if (heading === plain(state.title)) return true;
    if (parts.length === 1 && heading === plain(parts[0]!.name)) return true;
  }
  const names = planBars(state.estimate).map((bar) => plain(bar.name));
  const body = plain(markdown);
  // One shared name, such as "Tests", is too weak to tie a message to a plan.
  return names.length > 1 && names.every((name) => name !== "" && body.includes(name));
}

export function matchesDispatchPlan(
  state: PlanCheckState,
  card: {
    readonly task: string;
    readonly part: string | null;
    readonly phases: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  },
): boolean {
  if (!hasEstimate(state.estimate)) return false;
  const phases = new Set(card.phases.map((phase) => JSON.stringify([phase.id, phase.name.trim()])));
  return (state.estimate.parts ?? []).some((part) =>
    part.steps.length === 0
      ? part.id === card.task || part.id === card.part
      : part.steps.length === phases.size &&
        part.steps.every((step) => phases.has(JSON.stringify([step.id, step.name.trim()]))),
  );
}
