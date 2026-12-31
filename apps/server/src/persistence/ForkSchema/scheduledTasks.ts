import type { ForkSchemaObject } from "./ensureForkSchema.ts";

export const scheduledTasksSchema: ReadonlyArray<ForkSchemaObject> = [
  {
    kind: "column",
    table: "scheduled_tasks",
    // NULL: the task predates this, so who wrote its prompt is unknown.
    name: "prompt_editors_json",
    create: `ALTER TABLE scheduled_tasks ADD COLUMN prompt_editors_json TEXT`,
  },
  {
    kind: "column",
    table: "scheduled_tasks",
    name: "gate_reports_broken",
    create: `ALTER TABLE scheduled_tasks ADD COLUMN gate_reports_broken INTEGER NOT NULL DEFAULT 0`,
  },
];
