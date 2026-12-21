import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Migration 095's backfill predates coordinator calls; keep in step with ProjectionStore's INLINE_TOOL_NAME.
  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET inline_work_output = 1
    WHERE type = 'dynamic_tool'
      AND inline_work_output = 0
      AND payload_json LIKE '%"toolName":"%coordinator_raise_call"%'
  `;
});
