import type { ForkSchemaObject } from "./ensureForkSchema.ts";

export const coordinatorSchema: ReadonlyArray<ForkSchemaObject> = [
  {
    kind: "table",
    name: "coordinator_kv",
    columns: ["key", "value_json", "updated_at"],
    create: `
    CREATE TABLE IF NOT EXISTS coordinator_kv (
      key TEXT NOT NULL PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID
  `,
  },
  {
    kind: "table",
    name: "coordinator_links",
    columns: [
      "thread_id",
      "overseer_thread_id",
      "reason",
      "created_at",
      "created_by",
      "released_at",
      "workdir",
    ],
    create: `
    CREATE TABLE IF NOT EXISTS coordinator_links (
      thread_id TEXT NOT NULL PRIMARY KEY,
      overseer_thread_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL,
      released_at TEXT,
      workdir TEXT
    ) WITHOUT ROWID
  `,
  },
  {
    kind: "table",
    name: "coordinator_facts",
    columns: ["thread_id", "fact_key", "value_json", "source", "observed_at", "budget_seconds"],
    create: `
    CREATE TABLE IF NOT EXISTS coordinator_facts (
      thread_id TEXT NOT NULL,
      fact_key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      source TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      budget_seconds REAL,
      PRIMARY KEY (thread_id, fact_key)
    ) WITHOUT ROWID
  `,
  },
  {
    kind: "table",
    name: "coordinator_stage_segments",
    columns: ["id", "thread_id", "kind", "stage", "step", "source", "started_at", "ended_at"],
    create: `
    CREATE TABLE IF NOT EXISTS coordinator_stage_segments (
      id INTEGER PRIMARY KEY,
      thread_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      stage TEXT,
      step TEXT,
      source TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT
    )
  `,
  },
  {
    kind: "index",
    name: "coordinator_stage_segments_thread_time",
    create: `
    CREATE INDEX IF NOT EXISTS coordinator_stage_segments_thread_time
    ON coordinator_stage_segments (thread_id, started_at)
  `,
  },
  {
    kind: "index",
    name: "coordinator_stage_segments_open",
    create: `
    CREATE INDEX IF NOT EXISTS coordinator_stage_segments_open
    ON coordinator_stage_segments (thread_id) WHERE ended_at IS NULL
  `,
  },
  {
    kind: "table",
    name: "coordinator_dispatch_runs",
    columns: [
      "run",
      "wave",
      "pid",
      "role",
      "dir",
      "part",
      "initiative",
      "state",
      "opened_at",
      "last_row_at",
      "every_s",
      "outcome",
      "view_json",
    ],
    create: `
    CREATE TABLE IF NOT EXISTS coordinator_dispatch_runs (
      run TEXT NOT NULL,
      wave INTEGER NOT NULL,
      pid INTEGER NOT NULL,
      role TEXT NOT NULL,
      dir TEXT NOT NULL,
      part TEXT NOT NULL,
      initiative TEXT,
      state TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      last_row_at TEXT NOT NULL,
      every_s REAL NOT NULL,
      outcome TEXT,
      view_json TEXT NOT NULL,
      PRIMARY KEY (run, wave, pid)
    ) WITHOUT ROWID
  `,
  },
  {
    kind: "table",
    name: "coordinator_phase_durations",
    columns: ["part", "phase", "seconds", "settled_at"],
    create: `
    CREATE TABLE IF NOT EXISTS coordinator_phase_durations (
      part TEXT NOT NULL,
      phase TEXT NOT NULL,
      seconds REAL NOT NULL,
      settled_at TEXT NOT NULL
    )
  `,
  },
  {
    kind: "index",
    name: "coordinator_phase_durations_part_time",
    create: `
    CREATE INDEX IF NOT EXISTS coordinator_phase_durations_part_time
    ON coordinator_phase_durations (part, settled_at)
  `,
  },
  {
    kind: "table",
    name: "coordinator_records",
    columns: ["kind", "id", "status", "thread_id", "created_at", "updated_at", "body_json"],
    create: `
    CREATE TABLE IF NOT EXISTS coordinator_records (
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      status TEXT,
      thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      body_json TEXT NOT NULL,
      PRIMARY KEY (kind, id)
    ) WITHOUT ROWID
  `,
  },
  {
    kind: "index",
    name: "coordinator_records_kind_status_time",
    create: `
    CREATE INDEX IF NOT EXISTS coordinator_records_kind_status_time
    ON coordinator_records (kind, status, created_at)
  `,
  },
];
