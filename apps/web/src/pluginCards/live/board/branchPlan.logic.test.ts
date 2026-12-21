import { describe, expect, it } from "vite-plus/test";

import { parseBranchPlan } from "./branchPlan.logic";

const plan = `---
part: branch-plan
title: Review a plan
---
# Review a plan

## Contracts
- Keep the existing wire format.

## Objective
Read the plan **in one place**.

~~~md
## Out of Scope
This heading belongs to the example.
~~~

## Approach
Render the plan as a document.
Keep the source available.

Use the existing Markdown renderer.

## Architecture Decisions
- Read the plan on demand.

## Phases
\`\`\`xml
<task id="3" wave="2" tier="standard" risk="low">
  <name>Phase 3 — Verify the document</name>
  <owned>check.ts</owned>
  <code>Render \`check.ts\`.</code>
</task>
\`\`\`

\`\`\`xml
<task id="bad" wave="2"><name>Discard this block</task>
\`\`\`

\`\`\`xml
<task id="2" wave="1" tier="complex" risk="high">
  <name>Phase 2 — Build the plan</name>
  <owned>
    document.tsx
    parser.ts
  </owned>
  <owned-region>shared.ts#plan
    parser.ts#read</owned-region>
  <action>Add **real** prose &amp; commands.</action>
  <code>Unused fallback.</code>
  <done>
    WHEN the plan loads, show the objective.

    IF a block is malformed, keep reading.
  </done>
  <verify>
    vp test &amp;&amp; vp lint

    <![CDATA[printf '%s' '<task>']]>
  </verify>
</task>
\`\`\`

\`\`\`xml
<task id='1' wave='1'>
  <name>Phase 1 — Keep the displayed order</name>
</task>
\`\`\`

## Out of Scope
Adding a new editing surface.

## Person-only steps
Read the rendered plan.

## Testing Strategy
Exercise the parsed document.

## Live probes
\`\`\`xml
<task id="outside" wave="1" />
\`\`\`

## Cost estimate
**Total:** $4.25`;

describe("parseBranchPlan", () => {
  it("extracts the document outline, leads with the first approach paragraph, and keeps plan metadata", () => {
    const document = parseBranchPlan(plan);

    expect(document.sections).toEqual([
      {
        id: "objective",
        markdown:
          "Read the plan **in one place**.\n\n~~~md\n## Out of Scope\nThis heading belongs to the example.\n~~~",
        more: "",
      },
      {
        id: "approach",
        markdown: "Render the plan as a document.\nKeep the source available.",
        more: "Use the existing Markdown renderer.\n\n- Read the plan on demand.",
      },
      { id: "contracts", markdown: "- Keep the existing wire format.", more: "" },
      { id: "testing", markdown: "Exercise the parsed document.", more: "" },
      { id: "person", markdown: "Read the rendered plan.", more: "" },
      { id: "scope", markdown: "Adding a new editing surface.", more: "" },
    ]);
    expect(document.lines).toBe(85);
    expect(document.costTotal).toBe("$4.25");
  });

  it("skips a malformed block and retains the full task values in wave and document order", () => {
    expect(parseBranchPlan(plan).steps).toEqual([
      {
        number: 1,
        tasks: [
          {
            id: "2",
            name: "Build the plan",
            tier: "complex",
            highRisk: true,
            files: ["document.tsx", "parser.ts", "shared.ts"],
            action: "Add **real** prose & commands.",
            done: [
              "WHEN the plan loads, show the objective.",
              "IF a block is malformed, keep reading.",
            ],
            verify: ["vp test && vp lint", "printf '%s' '<task>'"],
          },
          {
            id: "1",
            name: "Keep the displayed order",
            tier: null,
            highRisk: false,
            files: [],
            action: "",
            done: [],
            verify: [],
          },
        ],
      },
      {
        number: 2,
        tasks: [
          {
            id: "3",
            name: "Verify the document",
            tier: "standard",
            highRisk: false,
            files: ["check.ts"],
            action: "Render `check.ts`.",
            done: [],
            verify: [],
          },
        ],
      },
    ]);
  });

  it("keeps a partial plan with missing sections, task attributes and task elements", () => {
    expect(
      parseBranchPlan(
        '## Contracts\r\nKeep the schema.\r\n## Phases\r\n```xml\r\n<task wave="1" />\r\n```',
      ),
    ).toEqual({
      sections: [{ id: "contracts", markdown: "Keep the schema.", more: "" }],
      steps: [
        {
          number: 1,
          tasks: [
            {
              id: "",
              name: "",
              tier: null,
              highRisk: false,
              files: [],
              action: "",
              done: [],
              verify: [],
            },
          ],
        },
      ],
      lines: 6,
      costTotal: null,
    });
  });

  it("leaves a task without an integer wave out of every step instead of placing it in step 0", () => {
    const markdown = [
      "## Phases",
      "```xml",
      '<task id="1" wave="2"><name>Kept</name></task>',
      "```",
      "```xml",
      '<task id="2"><name>No wave</name></task>',
      "```",
      "```xml",
      '<task id="3" wave="soon"><name>Word wave</name></task>',
      "```",
    ].join("\n");

    expect(
      parseBranchPlan(markdown).steps.map(({ number, tasks }) => [number, tasks.map((t) => t.id)]),
    ).toEqual([[2, ["1"]]]);
  });

  it("reads real task blocks that carry generics, && and angle-bracket prose", () => {
    const markdown = `## Phases

\`\`\`xml
<task id="2" wave="1" tier="standard" status="draft">
  <name>Phase 2 — Read dp stages, backlog and plan locations</name>
  <owned>
    apps/server/src/pluginCards/dispatch/initiativeState.ts
  </owned>
  <contract>
    export interface DispatchBacklogEntry { readonly part: string; readonly interfaces: ReadonlyArray<string>; readonly dependsOn: ReadonlyArray<string> }
    export const repoRootFor: (registry: DispatchLiveInitiative | null, repo: string) => string | null;
    export const planPathCandidates: (input: { readonly partId: string }) => Effect.Effect<ReadonlyArray<string>, never, Path.Path>;
  </contract>
  <action>
    ledgerActivity.ts: while reading lines, keep the latest \`spec-emitted\` row's \`spec\` string per \`part\` in \`specs\`.
  </action>
</task>
\`\`\`

\`\`\`xml
<task id="4" wave="2" tier="standard" status="draft" depends-on="1,2">
  <name>Phase 4 — Read the plan for a branch on demand</name>
  <owned>
    apps/server/src/pluginCards/core/PluginCards.ts
  </owned>
  <contract>
    PluginCards service gains readonly readBranchPlan: (input: PluginBranchPlanInput) => Effect.Effect<PluginBranchPlan, PluginCardError>
  </contract>
  <action>
    5. Otherwise build candidates from the ledger spec (read \`<initiativesRoot>/<slug>/ledger.jsonl\` through readLedgerActivity), then readPlanFile.
  </action>
  <verify>
    mise exec -- vp test run apps/server/src/pluginCards/core/PluginCards.test.ts
    mise exec -- vp run --filter t3 typecheck
  </verify>
</task>
\`\`\`

\`\`\`xml
<task id="5" wave="2" tier="standard" status="draft" depends-on="1,2">
  <name>Phase 5 — The initiative card source</name>
  <owned>
    apps/server/src/pluginCards/sources/dispatchInitiativeSource.ts
  </owned>
  <action>
    Tests: recognition of each verb, with flags, inside a \`cd x && ...\` chain, and refusal of \`show\`.
    - changes: a directory watcher on \`<initiativesRoot>/<slug>/\` accepting \`ledger.jsonl\`.
  </action>
</task>
\`\`\``;

    const { steps } = parseBranchPlan(markdown);

    expect(steps.map(({ number, tasks }) => [number, tasks.map((t) => [t.id, t.name])])).toEqual([
      [1, [["2", "Read dp stages, backlog and plan locations"]]],
      [
        2,
        [
          ["4", "Read the plan for a branch on demand"],
          ["5", "The initiative card source"],
        ],
      ],
    ]);
    expect(steps[0]!.tasks[0]!.files).toEqual([
      "apps/server/src/pluginCards/dispatch/initiativeState.ts",
    ]);
    expect(steps[0]!.tasks[0]!.action).toContain("`spec-emitted`");
    expect(steps[1]!.tasks[0]!.verify).toEqual([
      "mise exec -- vp test run apps/server/src/pluginCards/core/PluginCards.test.ts",
      "mise exec -- vp run --filter t3 typecheck",
    ]);
    expect(steps[1]!.tasks[1]!.action).toContain("`<initiativesRoot>/<slug>/`");
    expect(steps[1]!.tasks[1]!.action).toContain("`cd x && ...`");
  });

  it("does not cut an approach that opens with a fenced block at a blank line inside the fence", () => {
    const markdown = [
      "## Approach",
      "```ts",
      "const a = 1;",
      "",
      "const b = 2;",
      "```",
      "Then explain it.",
      "",
      "Second paragraph.",
    ].join("\n");

    expect(parseBranchPlan(markdown).sections).toEqual([
      {
        id: "approach",
        markdown: "```ts\nconst a = 1;\n\nconst b = 2;\n```\nThen explain it.",
        more: "Second paragraph.",
      },
    ]);
  });

  it("returns an empty model for an empty file", () => {
    expect(parseBranchPlan("")).toEqual({ sections: [], steps: [], lines: 0, costTotal: null });
  });

  it("counts a blank last line but excludes the final line terminator", () => {
    expect(parseBranchPlan("# Plan\n\n").lines).toBe(2);
  });
});
