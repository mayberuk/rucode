import type { ForkSchemaObject } from "./ensureForkSchema.ts";

/** What each chat came from, for the check that keeps personal chats off company accounts, and the
 * starts waiting for a person to allow an account only they may choose. */
export const accountsSchema: ReadonlyArray<ForkSchemaObject> = [
  {
    kind: "table",
    name: "thread_owner_facts",
    columns: ["thread_id", "facts_json"],
    create: `CREATE TABLE IF NOT EXISTS thread_owner_facts (thread_id TEXT PRIMARY KEY, facts_json TEXT NOT NULL)`,
  },
  {
    kind: "table",
    name: "thread_owner_causes",
    columns: ["thread_id", "cause_thread_id"],
    create: `
    CREATE TABLE IF NOT EXISTS thread_owner_causes (
      thread_id TEXT NOT NULL,
      cause_thread_id TEXT NOT NULL,
      PRIMARY KEY (thread_id, cause_thread_id)
    )
  `,
  },
  {
    kind: "table",
    name: "thread_owner_mode",
    columns: ["id", "mode"],
    create: `CREATE TABLE IF NOT EXISTS thread_owner_mode (id INTEGER PRIMARY KEY, mode TEXT NOT NULL)`,
  },
  {
    kind: "table",
    name: "thread_owner_unjudged",
    columns: ["thread_id"],
    create: `CREATE TABLE IF NOT EXISTS thread_owner_unjudged (thread_id TEXT PRIMARY KEY)`,
  },
  {
    kind: "table",
    name: "account_asks",
    columns: [
      "id",
      "thread_id",
      "account_key",
      "request_key",
      "request_json",
      "words",
      "limit_usd",
      "state",
      "reason",
      "created_at",
    ],
    create: `
    CREATE TABLE IF NOT EXISTS account_asks (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      account_key TEXT NOT NULL,
      request_key TEXT NOT NULL,
      request_json TEXT NOT NULL,
      words TEXT NOT NULL,
      limit_usd REAL,
      state TEXT NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL
    )
  `,
  },
];
