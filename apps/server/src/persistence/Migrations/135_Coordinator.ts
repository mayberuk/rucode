import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { coordinatorSchema } from "../ForkSchema/coordinator.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const object of coordinatorSchema) yield* sql.unsafe(object.create);
});
