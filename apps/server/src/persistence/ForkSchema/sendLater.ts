import type { ForkSchemaObject } from "./ensureForkSchema.ts";

/** Messages waiting for their time, or held until a person acts. A sent or cancelled one has no row. */
export const sendLaterSchema: ReadonlyArray<ForkSchemaObject> = [
  {
    kind: "table",
    name: "send_later_messages",
    columns: [
      "message_id",
      "thread_id",
      "send_at",
      "created_at",
      "message_json",
      "hold_reason",
      "hold_detail",
      "attempt",
    ],
    create: `
    CREATE TABLE IF NOT EXISTS send_later_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      send_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      message_json TEXT NOT NULL,
      hold_reason TEXT,
      hold_detail TEXT,
      attempt INTEGER NOT NULL DEFAULT 0
    )
  `,
  },
  {
    kind: "index",
    name: "send_later_messages_thread",
    create: `
    CREATE INDEX IF NOT EXISTS send_later_messages_thread
    ON send_later_messages (thread_id, send_at)
  `,
  },
];
