import { SlackError } from "@t3tools/contracts/slack";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as SlackActivity from "./SlackActivity.ts";
import { SLACK_CATCH_UP_MAX_WINDOW_MS } from "./SlackLiveEvents.ts";
import * as SlackReads from "./SlackReads.ts";

type Tab = "dms" | "threads";

/** How late a message may show while the live feed is down. */
const EVERY_MS: Record<Tab, number> = { dms: 10 * 60_000, threads: 30 * 60_000 };
/** A dropped stream usually reconnects and replays within this, so nothing needs reading. */
const FIRST_LOOK_MS = 60_000;
const MAX_SLOWED_MS = 60 * 60_000;

/** Looks for new direct messages and thread replies while the live feed cannot be reached. */
export const run = Effect.fn("SlackPoller.run")(function* <E, R>(
  enabled: Stream.Stream<boolean, E, R>,
) {
  const reads = yield* SlackReads.SlackReads;
  const activity = yield* SlackActivity.SlackActivity;
  // Kept across outages, so a flapping feed cannot make the timer read more often.
  const due: Record<Tab, number> = { dms: 0, threads: 0 };
  let failures = 0;

  const look = Effect.fnUntraced(function* (tab: Tab) {
    const found = yield* reads.poll(tab);
    const since = (yield* Clock.currentTimeMillis) - SLACK_CATCH_UP_MAX_WINDOW_MS;
    let failed: SlackError | undefined;
    for (const message of found) {
      if (Number(message.ts) * 1_000 < since) continue;
      const noted = yield* Effect.result(activity.note(message, tab === "dms" ? "dm" : "thread"));
      if (Result.isSuccess(noted)) continue;
      failed = noted.failure;
      if (failed.reason === "rate-limited") break;
    }
    if (failed !== undefined) return yield* failed;
  });

  const looking = Effect.gen(function* () {
    yield* Effect.sleep(FIRST_LOOK_MS);
    while (true) {
      const tab: Tab = due.dms <= due.threads ? "dms" : "threads";
      const wait = due[tab] - (yield* Clock.currentTimeMillis);
      if (wait > 0) {
        yield* Effect.sleep(wait);
        continue;
      }
      const looked = yield* look(tab).pipe(
        Effect.catchDefect((cause) =>
          Effect.fail(new SlackError({ reason: "failed", message: "Slack look failed.", cause })),
        ),
        Effect.result,
      );
      const now = yield* Clock.currentTimeMillis;
      if (Result.isSuccess(looked)) {
        failures = 0;
        due[tab] = now + EVERY_MS[tab];
        continue;
      }
      const { reason, retryAfterSeconds = 0 } = looked.failure;
      failures++;
      const retryAfterMs = retryAfterSeconds * 1_000;
      const slowed = Math.min(EVERY_MS[tab] * 2 ** failures, MAX_SLOWED_MS);
      due[tab] = now + Math.max(slowed, retryAfterMs);
      const other: Tab = tab === "dms" ? "threads" : "dms";
      due[other] = Math.max(due[other], now + retryAfterMs);
      yield* (failures === 1 ? Effect.logWarning : Effect.logDebug)(
        "Could not check Slack on the timer; slowing down.",
        { tab, reason },
      );
    }
  });

  const down = activity.events.pipe(
    Stream.filter((event) => event._tag === "status" || event._tag === "snapshot"),
    // Only a connected login reaches "reconnecting" with a user id.
    Stream.map(({ status }) => status._tag === "reconnecting" && status.userId !== undefined),
  );

  yield* Stream.zipLatestWith(down, enabled, (isDown, isEnabled) => isDown && isEnabled).pipe(
    Stream.changes,
    Stream.switchMap((on) => (on ? Stream.fromEffectDrain(looking) : Stream.empty)),
    Stream.runDrain,
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) => Effect.logWarning("The Slack timer stopped.", { cause: Cause.pretty(cause) }),
    ),
  );
});
