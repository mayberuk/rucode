import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import type { CoordinatorService } from "../coordinator/CoordinatorService.ts";

/** Runs a write that may choose another Chief. A chosen chat stops being watched before it is Chief. */
export const choosingChief = <A, E, R>(
  coordinator: Pick<CoordinatorService["Service"], "endWatchForChief" | "syncChiefWatch">,
  next: ThreadId | null | undefined,
  write: Effect.Effect<A, E, R>,
) =>
  next === undefined
    ? write
    : Effect.gen(function* () {
        if (next !== null) yield* coordinator.endWatchForChief(next);
        const result = yield* write.pipe(
          Effect.tapError(() => coordinator.syncChiefWatch.pipe(Effect.ignore({ log: true }))),
        );
        yield* coordinator.syncChiefWatch;
        return result;
      });
