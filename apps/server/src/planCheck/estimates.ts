import { PlanEstimate } from "@t3tools/contracts";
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
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return null;
}

function lastEstimate(output: string): PlanEstimate | null {
  if (!output.includes('"plan-estimate"')) return null;
  // toolItemStorage keeps both ends, so the missing middle could contain a newer estimate.
  if (/\n\[\d+ characters removed\]\n/.test(output)) return null;

  // Match a JSON prefix so stray braces in prose don't hide the next object.
  const jsonString = /"(?:[^"\\\r\n]|\\[^\r\n])*"/.source;
  const containerStart = new RegExp(
    String.raw`\{(?=\s*(?:\}|${jsonString}\s*:))|\[(?=\s*(?:[[{\]\d-]|${jsonString}\s*[,\]]|(?:true|false|null)\b))`,
    "g",
  );
  let found: PlanEstimate | null = null;
  for (let match = containerStart.exec(output); match; match = containerStart.exec(output)) {
    const start = match.index;
    const end = containerEnd(output, start);
    if (end === null) break;
    containerStart.lastIndex = end;
    if (match[0] === "[") continue;
    const object = decodeJson(output.slice(start, end));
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
