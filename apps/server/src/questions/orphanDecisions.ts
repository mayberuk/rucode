import { MessageId } from "@t3tools/contracts/baseSchemas";
import { decisionWaitsOnPerson } from "@t3tools/contracts/pluginCards";
import { truncate } from "@t3tools/shared/String";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { StopSwitch } from "../chief/services.ts";
import { CoordinatorRegistry } from "../coordinator/CoordinatorRegistry.ts";
import * as WakeScheduler from "../coordinator/WakeScheduler.ts";
import { OLD_DECISION_NOTE, REPEAT_OPEN_QUESTIONS } from "../orchestration-v2/needsYouQuestions.ts";
import { PluginCards } from "../pluginCards/core/PluginCards.ts";
import { PluginThreadIndex } from "../pluginCards/core/PluginThreadIndex.ts";
import {
  type DispatchDecisionRecord,
  listDecisionRecords,
  toDecisionCardData,
} from "../pluginCards/dispatch/decisionRecord.ts";
import {
  type DispatchLiveInitiative,
  dispatchInitiativesRoot,
  listLiveInitiatives,
} from "../pluginCards/dispatch/liveRegistry.ts";

const TWO_WEEKS_MS = Duration.toMillis(Duration.days(14));

export const DECISION_PREFIX = "decision:";

export const decisionItemId = ({ dir, id }: Pick<DispatchDecisionRecord, "dir" | "id">) =>
  `${DECISION_PREFIX}${dir}#${id}`;

export interface OrphanDecision {
  readonly record: DispatchDecisionRecord;
  readonly slug: string;
  /** Two weeks old, from work untouched for as long. */
  readonly stale: boolean;
}

/**
 * Open decisions that wait on the person and that no chat shows: those in a dispatch folder no chat
 * or project is in, and `unowned`, the ones in a project folder that no chat owns.
 */
export const listOrphanDecisions = Effect.fn("Questions.listOrphanDecisions")(function* (
  initiativesRoot: string,
  known: ReadonlyArray<string>,
  unowned: ReadonlyArray<DispatchDecisionRecord>,
) {
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const initiatives = yield* listLiveInitiatives(initiativesRoot);
  const bySlug = new Map(initiatives.map((entry) => [entry.slug, entry]));
  const skip = new Set(known.map((dir) => path.resolve(dir)));
  const folders = new Map(
    initiatives.flatMap((entry) =>
      [
        ...(entry.repos ?? []).flatMap((repo) => [repo.root, ...repo.worktrees]),
        ...(entry.orchestratorCwd ? [entry.orchestratorCwd] : []),
      ]
        .filter((folder) => folder !== "" && !skip.has(path.resolve(folder)))
        .map((folder) => [path.resolve(folder), entry] as const),
    ),
  );
  const isStale = (record: DispatchDecisionRecord, touched: string) =>
    now - Date.parse(record.raisedAt) > TWO_WEEKS_MS && now - Date.parse(touched) > TWO_WEEKS_MS;
  // `unowned` trails the disk, so only its ids are used: one just answered is still open in it.
  const unclaimed = new Set(unowned.map(decisionItemId));
  const read = new Map<string, DispatchLiveInitiative | undefined>(folders);
  for (const { dir } of unowned) if (!read.has(dir)) read.set(dir, undefined);
  const found: Array<OrphanDecision> = [];
  for (const [folder, listedBy] of read) {
    for (const record of yield* listDecisionRecords(folder)) {
      if (record.state !== "open") continue;
      if (listedBy === undefined && !unclaimed.has(decisionItemId(record))) continue;
      if (!decisionWaitsOnPerson(toDecisionCardData(record, null, "yes"))) continue;
      const entry = bySlug.get(record.initiative ?? "") ?? listedBy;
      found.push({
        record,
        slug: entry?.slug ?? record.initiative ?? path.basename(record.dir),
        // With no record of the work, nothing says it stopped.
        stale: entry !== undefined && isStale(record, entry.touched),
      });
    }
  }
  return found as ReadonlyArray<OrphanDecision>;
});

const askText = ({ record, slug }: OrphanDecision) =>
  [
    `A decision on "${slug}" has waited for the person since ${record.raisedAt.slice(0, 10)}, and that work has not moved in two weeks. It is not on their list.`,
    `"${truncate(record.question, 600)}" (decision ${record.id}, folder ${record.dir})`,
    "If they still need to decide it, ask them with `dp question ask`. If not, leave it.",
    "Do not answer the decision: only the person can.",
    REPEAT_OPEN_QUESTIONS,
  ].join("\n");

/**
 * Reads the orphan decisions the list shows. A stale one is left off only once a coordinator that
 * is on has been asked to put it to the person; otherwise it is shown.
 */
export const make = Effect.gen(function* () {
  const index = Option.getOrUndefined(yield* Effect.serviceOption(PluginThreadIndex));
  const wake = Option.getOrUndefined(yield* Effect.serviceOption(WakeScheduler.WakeDelivery));
  const control = Option.getOrUndefined(yield* Effect.serviceOption(StopSwitch));
  const cards = Option.getOrUndefined(yield* Effect.serviceOption(PluginCards));
  const registry = yield* CoordinatorRegistry;
  const root = yield* dispatchInitiativesRoot;
  const asked = new Set<string>();

  return Effect.fn("QuestionInbox.readOrphanDecisions")(function* () {
    if (index === undefined) return [];
    const known = yield* index.checkouts;
    // No folders at all is also what a failed read looks like, and would make every decision one.
    if (known.length === 0) return undefined;
    const unowned = cards === undefined ? [] : yield* cards.unownedDecisions;
    const found = yield* listOrphanDecisions(root, known, unowned);
    const coordinator = yield* registry.coordinatorThreadId;
    const state =
      control === undefined
        ? "on"
        : yield* control.state.pipe(Effect.orElseSucceed(() => "off" as const));
    if (coordinator === null || wake === undefined || state !== "on") return found;
    // Keyed by the coordinator too, so one that takes over is asked again.
    const keyOf = ({ record }: OrphanDecision) => `${coordinator}:${decisionItemId(record)}`;
    for (const orphan of found) {
      const key = keyOf(orphan);
      if (!orphan.stale || asked.has(key)) continue;
      yield* wake
        .deliver({
          threadId: coordinator,
          // One id for each decision, so a restart does not ask again.
          messageId: MessageId.make(`${OLD_DECISION_NOTE}${key}`),
          text: askText(orphan),
        })
        .pipe(
          Effect.tap(() => Effect.sync(() => asked.add(key))),
          Effect.catch((error) =>
            Effect.logWarning("Could not ask the coordinator about an old decision", {
              reason: error._tag,
            }),
          ),
        );
    }
    return found.filter((orphan) => !orphan.stale || !asked.has(keyOf(orphan)));
  });
});
