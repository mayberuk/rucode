import { PluginCardError } from "@t3tools/contracts/pluginCards";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { findQuotedTurn, type QuoteMatch } from "../dispatch/decisionAnswer.ts";

/** A queued message is written to the transcript only when the active turn ends. */
const QUOTE_DEADLINE = Duration.minutes(15);

/**
 * Waits for the person's posted message to reach the transcript and returns its line's uuid, which
 * is never one in `used`.
 */
export const awaitQuotedTurn = Effect.fn("PluginCards.awaitQuotedTurn")(function* (
  transcriptPath: string,
  text: string,
  after: string,
  fromOffset: number,
  match: QuoteMatch,
  used?: ReadonlySet<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  let offset = fromOffset;
  const scan = Effect.suspend(() =>
    findQuotedTurn(transcriptPath, text, after, offset, match, undefined, used),
  ).pipe(
    Effect.tap((found) => Effect.sync(() => void (offset = found.nextOffset))),
    Effect.map((found) => found.uuid),
  );
  // Scanning once the watcher is installed catches a line written before it was.
  const ready = yield* Queue.unbounded<void>();
  const changes = fs.watch(transcriptPath, {
    onReady: () => Queue.offerUnsafe(ready, undefined),
  });
  const uuid = yield* Stream.merge(Stream.fromQueue(ready), changes).pipe(
    Stream.mapEffect(() => scan),
    Stream.filter((found): found is string => found !== null),
    Stream.runHead,
    Effect.timeoutOption(QUOTE_DEADLINE),
    Effect.map(Option.flatten),
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  if (Option.isNone(uuid)) {
    return yield* new PluginCardError({
      reason: "message-not-in-transcript",
      detail: "The answer was posted, but it did not appear in the chat's transcript.",
    });
  }
  return uuid.value;
});
