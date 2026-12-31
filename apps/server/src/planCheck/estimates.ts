import * as NodeUtil from "node:util";

import { PlanEstimate } from "@t3tools/contracts/planCheck";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

interface PrintedCommand {
  readonly output: string;
  readonly at: string;
  /** Null when the provider does not report one. */
  readonly exitCode: number | null;
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeEstimate = Schema.decodeUnknownOption(PlanEstimate);

function containerEnd(text: string, start: number): number | null {
  const closers: string[] = [];
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === '"') inString = false;
      // A JSON string cannot span lines, so the quote came from a warning.
      else if (char === "\n") return null;
    } else if (char === '"') inString = true;
    else if (char === "{") closers.push("}");
    else if (char === "[") closers.push("]");
    else if (char === "}" || char === "]") {
      if (closers.pop() !== char) return null;
      if (closers.length === 0) return index + 1;
    }
  }
  return null;
}

function lastEstimate(output: string): PlanEstimate | null {
  if (!output.includes('"plan-estimate"')) return null;
  // toolItemStorage keeps both ends, so the missing middle could contain a newer estimate.
  if (/\n\[\d+ characters removed\]\n/.test(output)) return null;

  // A colour code holds a `[` and can sit on the estimate's first line.
  const text = output.includes("\u001b") ? NodeUtil.stripVTControlCharacters(output) : output;
  // Only the start of a top-level printed object is a `{` alone and unindented.
  const objectLine = /^\{\r?$/gm;

  // Match a JSON prefix so stray braces in prose don't hide the next object.
  const jsonString = /"(?:[^"\\\r\n]|\\[^\r\n])*"/.source;
  const containerStart = new RegExp(
    String.raw`\{(?=\s*(?:\}|${jsonString}\s*:))|\[(?=\s*(?:[[{\]\d-]|${jsonString}\s*[,\]]|(?:true|false|null)\b))`,
    "g",
  );
  let found: PlanEstimate | null = null;
  for (let match = containerStart.exec(text); match; match = containerStart.exec(text)) {
    const start = match.index;
    const end = containerEnd(text, start);
    if (end === null) {
      objectLine.lastIndex = start + 1;
      const next = objectLine.exec(text);
      if (next === null) break;
      containerStart.lastIndex = next.index;
      continue;
    }
    containerStart.lastIndex = end;
    if (match[0] === "[") continue;
    const object = decodeJson(text.slice(start, end));
    if (Option.isNone(object)) continue;
    found = Option.getOrNull(decodeEstimate(object.value)) ?? found;
  }
  return found;
}

export function newestEstimate(
  commands: ReadonlyArray<PrintedCommand>,
): { readonly estimate: PlanEstimate; readonly at: string } | null {
  let newest: { estimate: PlanEstimate; at: string } | null = null;
  for (let index = commands.length - 1; index >= 0; index -= 1) {
    const { exitCode, output, at } = commands[index]!;
    if (exitCode !== null && exitCode !== 0) continue;
    if (newest && Date.parse(at) <= Date.parse(newest.at)) continue;
    const estimate = lastEstimate(output);
    if (estimate !== null) newest = { estimate, at };
  }
  return newest;
}
