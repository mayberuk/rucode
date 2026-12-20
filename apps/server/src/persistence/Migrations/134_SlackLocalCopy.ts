import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { slackLocalCopySchema } from "../ForkSchema/slackLocalCopy.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const object of slackLocalCopySchema) yield* sql.unsafe(object.create);
});
