import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { truncate } from "@t3tools/shared/String";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { CoordinatorRegistry } from "../coordinator/CoordinatorRegistry.ts";
import * as WakeScheduler from "../coordinator/WakeScheduler.ts";
import {
  CALL_KEY,
  REPEAT_OPEN_QUESTIONS,
  STILL_NEEDED_NOTE,
} from "../orchestration-v2/needsYouQuestions.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { readLedgerActivity } from "../pluginCards/dispatch/ledgerActivity.ts";
import { dispatchInitiativesRoot } from "../pluginCards/dispatch/liveRegistry.ts";
import { isInitiativeSlug } from "../pluginCards/live/dispatchLiveSummary.ts";
import type { DpQuestion } from "./dpQuestions.ts";
import { plainQuestion } from "./plainQuestion.ts";

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

const askText = (question: DpQuestion, reason: string, asker: boolean) =>
  [
    `A question ${asker ? "you" : "one of your chats"} asked the person is still open: "${truncate(question.question, 600)}" (dp question ${question.id}).`,
    reason,
    `Is it still needed? If not, close it with \`dp question not-needed ${question.id} --reason "<why>"\`.`,
    "If it is, leave it open. Do not answer it: only the person can.",
    REPEAT_OPEN_QUESTIONS,
  ].join("\n");

/**
 * Asks the work behind an open question of the person's whether it is still needed, once, when its
 * time ran out, or its part started or merged after it was asked. Only the work closes it.
 */
export const make = Effect.gen(function* () {
  const wake = Option.getOrUndefined(yield* Effect.serviceOption(WakeScheduler.WakeDelivery));
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const registry = yield* CoordinatorRegistry;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* dispatchInitiativesRoot;
  const asked = new Set<string>();

  /** Reads each initiative's ledger once for all the questions of one pass. */
  const movedOn = Effect.fnUntraced(function* (
    { initiative, part, raisedAt }: DpQuestion,
    ledgers: Map<string, ReturnType<typeof readLedgerActivity>>,
  ) {
    if (initiative === null || part === null || !isInitiativeSlug(initiative)) return null;
    let activity = ledgers.get(initiative);
    if (activity === undefined) {
      const ledger = yield* fs
        .readFileString(path.join(root, initiative, "ledger.jsonl"))
        .pipe(Effect.orElseSucceed(() => ""));
      activity = readLedgerActivity(ledger);
      ledgers.set(initiative, activity);
    }
    const since = Date.parse(raisedAt);
    if ((activity.merged.get(part) ?? 0) >= since) return "merged";
    return (activity.started.get(part) ?? 0) >= since ? "started" : null;
  });

  /**
   * The chat that asked, or the coordinator once that chat is gone or settled. Null for a chat that waits on
   * the person in its own words: its reply to this would stop that question from marking it.
   */
  const target = Effect.fnUntraced(function* (question: DpQuestion) {
    const coordinator = yield* registry.coordinatorThreadId;
    const places = question.places.flatMap((place) => Option.toArray(decodeThreadId(place)));
    for (const threadId of [...places, ...(coordinator === null ? [] : [coordinator])]) {
      const thread = yield* projections.findThread(threadId);
      if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) continue;
      // A message would call off a move that is still waiting.
      if (thread.handoff != null && thread.handoff.state !== "failed") continue;
      if (thread.settledOverride === "settled" && threadId !== coordinator) continue;
      const waitsForPerson =
        thread.possibleQuestionAt != null ||
        (thread.openQuestions ?? []).some(
          ({ key, text, summary }) =>
            !key.startsWith(CALL_KEY) &&
            normalize(text ?? summary) !== normalize(question.question),
        );
      return waitsForPerson ? null : { threadId, asker: places.includes(threadId) };
    }
    return null;
  });

  return Effect.fn("QuestionInbox.askStillNeeded")(function* (
    questions: ReadonlyArray<DpQuestion>,
  ) {
    if (wake === undefined) return;
    const ledgers = new Map<string, ReturnType<typeof readLedgerActivity>>();
    for (const question of questions) {
      if (asked.has(question.id) || question.for !== "person" || question.pending !== null) {
        continue;
      }
      if (plainQuestion(question).later) continue;
      const moved = question.parkedAt === null ? yield* movedOn(question, ledgers) : null;
      const reason =
        question.parkedAt !== null
          ? "Its time ran out without an answer."
          : moved !== null
            ? `The part it belongs to has ${moved} since you asked.`
            : null;
      if (reason === null) continue;
      const to = yield* target(question);
      if (to === null) continue;
      // One refusal must not stop the others from being asked; this one stays listed.
      yield* wake
        .deliver({
          threadId: to.threadId,
          // One id for each question, so a restart does not ask again.
          messageId: MessageId.make(`${STILL_NEEDED_NOTE}${question.id}`),
          text: askText(question, reason, to.asker),
          retryRejected: true,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not ask whether a question is still needed", {
              reason: error._tag,
            }),
          ),
        );
      asked.add(question.id);
    }
  });
});
