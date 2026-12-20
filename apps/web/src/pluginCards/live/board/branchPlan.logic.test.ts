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
      parseBranchPlan("## Contracts\r\nKeep the schema.\r\n## Phases\r\n```xml\r\n<task />\r\n```"),
    ).toEqual({
      sections: [{ id: "contracts", markdown: "Keep the schema.", more: "" }],
      steps: [
        {
          number: 0,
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

  it("returns an empty model for an empty file", () => {
    expect(parseBranchPlan("")).toEqual({ sections: [], steps: [], lines: 0, costTotal: null });
  });

  it("counts a blank last line but excludes the final line terminator", () => {
    expect(parseBranchPlan("# Plan\n\n").lines).toBe(2);
  });
});
