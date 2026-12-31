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
  {
    kind: "column",
    table: "scheduled_tasks",
    name: "check_mode",
    create: `
    ALTER TABLE scheduled_tasks ADD COLUMN check_mode TEXT
      CHECK (check_mode IN ('compare', 'decide'))
  `,
  },
  {
    kind: "table",
    name: "scheduled_task_checks",
    columns: [
      "message_id",
      "task_id",
      "started_at",
      "duration_ms",
      "mode",
      "status",
      "error",
      "items_json",
      "wake_keys_json",
      "delivered_at",
    ],
    create: `
    CREATE TABLE IF NOT EXISTS scheduled_task_checks (
      message_id TEXT PRIMARY KEY NOT NULL,
      task_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('compare', 'decide')),
      status TEXT NOT NULL CHECK (status IN ('ok', 'broken')),
      error TEXT,
      items_json TEXT,
      wake_keys_json TEXT NOT NULL,
      delivered_at TEXT
    )
  `,
  },
  {
    kind: "index",
    name: "scheduled_task_checks_recent_deliveries",
    create: `
    CREATE INDEX IF NOT EXISTS scheduled_task_checks_recent_deliveries
      ON scheduled_task_checks(task_id, mode, delivered_at)
      WHERE delivered_at IS NOT NULL
  `,
  },
];
