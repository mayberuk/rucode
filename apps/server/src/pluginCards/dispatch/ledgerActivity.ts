import type { PluginInitiativeOutcome } from "@t3tools/contracts/pluginCards";
import * as DateTime from "effect/DateTime";

export interface LedgerActivity {
  readonly title: string | null;
  readonly lastEventAt: string | null;
  readonly closure: {
    readonly outcome: PluginInitiativeOutcome;
    readonly at: string | null;
    readonly note: string | null;
  } | null;
}

type LedgerRow = Readonly<Record<string, unknown>>;

const parseRow = (text: string): LedgerRow | null => {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as LedgerRow)
      : null;
  } catch {
    return null;
  }
};

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

const millisOf = (value: unknown) => {
  if (typeof value !== "string") return null;
  const millis = Date.parse(value);
  return Number.isNaN(millis) ? null : millis;
};

const isoOf = (millis: number | null) =>
  millis === null ? null : DateTime.formatIso(DateTime.makeUnsafe(millis));

const closureOf = (row: LedgerRow): LedgerActivity["closure"] => {
  const at = isoOf(millisOf(row.at));
  if (row.outcome === "dropped") return { outcome: "dropped", at, note: text(row.reason) };
  if (row.outcome !== "completed") return null;
  const verified = text(row.verified);
  // Closures written before dp required evidence carry neither key; they were never verified.
  return verified === null
    ? { outcome: "unverified", at, note: text(row.unverified) }
    : { outcome: "verified", at, note: verified };
};

/** Reads a dispatch `ledger.jsonl`; a malformed line is skipped, never fatal. */
export function readLedgerActivity(contents: string): LedgerActivity & {
  readonly specs: ReadonlyMap<string, string>;
  /** When each part last merged. */
  readonly merged: ReadonlyMap<string, number>;
  /** When each part was last handed to someone to build. */
  readonly started: ReadonlyMap<string, number>;
} {
  let title: string | null = null;
  let lastEventMillis: number | null = null;
  let closure: LedgerActivity["closure"] = null;
  const specs = new Map<string, string>();
  const merged = new Map<string, number>();
  const started = new Map<string, number>();
  for (const line of contents.split("\n")) {
    if (line.trim() === "") continue;
    const row = parseRow(line);
    if (row === null) continue;
    const millis = millisOf(row.at);
    if (millis !== null && (lastEventMillis === null || millis > lastEventMillis)) {
      lastEventMillis = millis;
    }
    if (row.type === "initiative-created") {
      title = text(row.title) ?? title;
    } else if (row.type === "initiative-closed") {
      closure = closureOf(row) ?? closure;
    } else if (row.type === "initiative-reopened") {
      closure = null;
    } else if (row.type === "spec-emitted" && typeof row.spec === "string") {
      const part = text(row.part);
      if (part !== null) specs.set(part, row.spec);
    } else if (row.type === "merged" && millis !== null) {
      const part = text(row.part);
      if (part !== null) merged.set(part, millis);
    } else if (row.type === "brief-issued" && millis !== null) {
      const part = text(row.part);
      if (part !== null) started.set(part, millis);
    }
  }
  return { title, lastEventAt: isoOf(lastEventMillis), closure, specs, merged, started };
}
