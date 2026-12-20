import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { SaxesParser } from "saxes";

export interface BranchPlanTask {
  readonly id: string;
  readonly name: string;
  readonly tier: string | null;
  readonly highRisk: boolean;
  readonly files: ReadonlyArray<string>;
  readonly action: string;
  readonly done: ReadonlyArray<string>;
  readonly verify: ReadonlyArray<string>;
}

export interface BranchPlanStep {
  readonly number: number;
  readonly tasks: ReadonlyArray<BranchPlanTask>;
}

export interface BranchPlanSection {
  readonly id: "objective" | "approach" | "contracts" | "testing" | "person" | "scope";
  readonly markdown: string;
  readonly more: string;
}

export interface BranchPlanDocumentModel {
  readonly sections: ReadonlyArray<BranchPlanSection>;
  readonly steps: ReadonlyArray<BranchPlanStep>;
  readonly lines: number;
  readonly costTotal: string | null;
}

const SECTIONS = [
  ["objective", "objective"],
  ["approach", "approach"],
  ["contracts", "contracts"],
  ["testing strategy", "testing"],
  ["person-only steps", "person"],
  ["out of scope", "scope"],
] as const;

function nonEmptyLines(text: string) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

const FENCE = /^ {0,3}(`{3,}(?![^`]*`)|~{3,})(.*)$/;

const TASK_TAG_START =
  /<!\[CDATA\[[\s\S]*?\]\]>|(?<=^[ \t]*|>)<(?:task|name|owned|owned-region|test-edits|context-files|action|code|verify|done|contract)(?=[\s/>])|<\/(?:task|name|owned|owned-region|test-edits|context-files|action|code|verify|done|contract)(?=\s*>)|(<)|&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/gm;

// Plans put unescaped generics (`Map<string, string>`), `&&` and prose mentions of `<name>` in task
// text, which strict XML rejects. Only a line-leading open tag is structure.
function escapeTaskText(source: string) {
  return source.replace(TASK_TAG_START, (match, lt) =>
    lt !== undefined ? "&lt;" : match === "&" ? "&amp;" : match,
  );
}

function firstBlankLineOutsideFence(body: string) {
  let fence: string | undefined;
  let offset = 0;
  for (const line of body.split("\n")) {
    const marker = FENCE.exec(line);
    if (fence) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
    } else if (marker) {
      fence = marker[1]!;
    } else if (!line.trim()) {
      return { index: offset - 1, length: line.length + 2 };
    }
    offset += line.length + 1;
  }
  return undefined;
}

function parseTask(source: string): { wave: number; task: BranchPlanTask } | null {
  const root: { attributes?: Record<string, string> } = {};
  const fields = new Map<string, string[]>();
  let depth = 0;
  let text = "";
  const parser = new SaxesParser();
  parser.on("opentag", (tag) => {
    depth += 1;
    if (depth === 1 && tag.name === "task") root.attributes = tag.attributes;
    if (depth === 2) text = "";
  });
  parser.on("text", (chunk) => {
    if (depth >= 2) text += chunk;
  });
  parser.on("cdata", (chunk) => {
    if (depth >= 2) text += chunk;
  });
  parser.on("closetag", (tag) => {
    if (depth === 2) {
      const values = fields.get(tag.name) ?? [];
      values.push(text);
      fields.set(tag.name, values);
    }
    depth -= 1;
  });
  try {
    parser.write(escapeTaskText(source)).close();
  } catch {
    return null;
  }

  const attributes = root.attributes;
  if (attributes === undefined) return null;
  const field = (name: string) => fields.get(name)?.join("\n").trim() ?? "";
  const wave = /^\d+$/.test(attributes.wave?.trim() ?? "") ? Number(attributes.wave) : NaN;
  if (!Number.isSafeInteger(wave)) return null;
  const files = new Set([
    ...nonEmptyLines(field("owned")),
    ...nonEmptyLines(field("owned-region")).map((entry) => entry.split("#", 1)[0]!.trim()),
  ]);
  files.delete("");
  return {
    wave,
    task: {
      id: attributes.id?.trim() ?? "",
      name: field("name").replace(/^Phase\s+\d+\s+—\s+/i, ""),
      tier: attributes.tier?.trim() || null,
      highRisk: attributes.risk?.trim() === "high",
      files: [...files],
      action: field(fields.has("action") ? "action" : "code"),
      done: nonEmptyLines(field("done")),
      verify: nonEmptyLines(field("verify")),
    },
  };
}

export const parseBranchPlan = (markdown: string): BranchPlanDocumentModel => {
  const lines = maskMarkdownFrontmatter(markdown)
    .replace(/^\uFEFF/, "")
    .split(/\r\n?|\n/);
  if (lines.at(-1) === "") lines.pop();

  const bodies = new Map<string, string>();
  const steps = new Map<number, BranchPlanTask[]>();
  let section: { heading: string; start: number } | undefined;
  let fence: { marker: string; start: number; task: boolean } | undefined;
  let costTotal: string | null = null;

  function endSection(end: number) {
    if (section) bodies.set(section.heading, lines.slice(section.start, end).join("\n").trim());
  }

  for (const [index, line] of lines.entries()) {
    const marker = FENCE.exec(line);
    if (fence) {
      if (marker && marker[1]!.startsWith(fence.marker) && !marker[2]!.trim()) {
        if (fence.task) {
          const parsed = parseTask(lines.slice(fence.start, index).join("\n"));
          if (parsed) {
            const tasks = steps.get(parsed.wave) ?? [];
            tasks.push(parsed.task);
            steps.set(parsed.wave, tasks);
          }
        }
        fence = undefined;
      }
      continue;
    }
    if (marker) {
      fence = {
        marker: marker[1]!,
        start: index + 1,
        task: section?.heading === "phases" && /^xml(?:\s|$)/i.test(marker[2]!.trim()),
      };
      continue;
    }

    const heading = /^ {0,3}##[ \t]+(.+?)\s*$/.exec(line)?.[1];
    if (heading) {
      endSection(index);
      section = { heading: heading.replace(/[ \t]+#+$/, "").toLowerCase(), start: index + 1 };
    } else if (section?.heading === "cost estimate" && costTotal === null) {
      const amount = /^\s*(?:[-*+]\s+)?(?:\*\*)?Total:(?:\*\*)?\s*(.*)$/i.exec(line)?.[1];
      costTotal =
        amount
          ?.trim()
          .replace(/^\*\*|\*\*$/g, "")
          .trim() || null;
    }
  }
  endSection(lines.length);

  const sections: BranchPlanSection[] = [];
  for (const [heading, id] of SECTIONS) {
    const body = bodies.get(heading);
    if (body === undefined) continue;
    if (id === "approach") {
      const gap = firstBlankLineOutsideFence(body);
      const first = gap ? body.slice(0, gap.index) : body;
      const rest = gap ? body.slice(gap.index + gap.length).trim() : "";
      const more = [rest, bodies.get("architecture decisions")].filter(Boolean);
      sections.push({ id, markdown: first, more: more.join("\n\n") });
    } else {
      sections.push({ id, markdown: body, more: "" });
    }
  }

  return {
    sections,
    steps: [...steps].sort(([a], [b]) => a - b).map(([number, tasks]) => ({ number, tasks })),
    lines: lines.length,
    costTotal,
  };
};
