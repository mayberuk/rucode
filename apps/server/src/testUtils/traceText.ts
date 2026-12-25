import { makeLocalFileTracer } from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";

/** Runs `effect` and returns its result with what the local trace file would hold after it. */
export const withTraceText = Effect.fn("withTraceText")(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  const records: string[] = [];
  const tracer = yield* makeLocalFileTracer({
    filePath: "unused",
    maxBytes: 1_024,
    maxFiles: 1,
    batchWindowMs: 1_000,
    sink: {
      filePath: "unused",
      push: (record) => records.push(JSON.stringify(record)),
      flush: Effect.void,
      flushSync: () => {},
      close: () => Effect.void,
    },
  });
  const result = yield* effect.pipe(Effect.withTracer(tracer));
  return { result, trace: records.join("\n") };
});
