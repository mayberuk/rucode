import { makeAsyncRotatingFileSink } from "@t3tools/shared/logging";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

const LARGE_ANSWER_THRESHOLD = 12_000;
// At about 90 bytes per line, two files hold roughly 20,000 answers for a month's look back.
const LARGE_ANSWER_LOG_MAX_BYTES = 1024 * 1024;

export class LargeToolAnswers extends Context.Reference<{
  readonly record: (tool: string, characters: number) => Effect.Effect<void>;
}>("t3/observability/LargeToolAnswers", {
  defaultValue: () => ({ record: () => Effect.void }),
}) {}

const encodeLine = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ time: Schema.String, tool: Schema.String, characters: Schema.Number }),
  ),
);

export const layer = Layer.effect(
  LargeToolAnswers,
  Effect.gen(function* () {
    const { serverTracePath } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const filePath = path.join(path.dirname(serverTracePath), "large-tool-answers.ndjson");
    const sink = yield* makeAsyncRotatingFileSink({
      filePath,
      maxBytes: LARGE_ANSWER_LOG_MAX_BYTES,
      maxFiles: 1,
    }).pipe(
      Effect.catch(() =>
        Effect.logWarning("large tool answers log unavailable", { filePath }).pipe(
          Effect.as(undefined),
        ),
      ),
    );

    return LargeToolAnswers.of({
      record: Effect.fnUntraced(function* (tool: string, characters: number) {
        if (sink === undefined || characters <= LARGE_ANSWER_THRESHOLD) return;
        const time = DateTime.formatIso(yield* DateTime.now);
        yield* encodeLine({ time, tool, characters }).pipe(
          Effect.flatMap((line) => sink.write(`${line}\n`)),
          Effect.catch(() =>
            Effect.logWarning("large tool answers log write failed", { filePath }),
          ),
        );
      }),
    });
  }),
);
