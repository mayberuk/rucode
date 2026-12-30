import { decisionWaitsOnPerson, MessageId } from "@t3tools/contracts";
import { truncate } from "@t3tools/shared/String";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { CoordinatorRegistry } from "../coordinator/CoordinatorRegistry.ts";
import * as WakeScheduler from "../coordinator/WakeScheduler.ts";
import { PluginThreadIndex } from "../pluginCards/core/PluginThreadIndex.ts";
import {
  type DispatchDecisionRecord,
  listDecisionRecords,
  toDecisionCardData,
} from "../pluginCards/dispatch/decisionRecord.ts";
import {
  dispatchInitiativesRoot,
  listLiveInitiatives,
} from "../pluginCards/dispatch/liveRegistry.ts";

/** Nothing showed a decision this old when the list learned to; the person is asked about those. */
const HELD_BEFORE_MS = Date.parse("2026-12-17T00:00:00Z");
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

/** Open decisions that wait on the person in a dispatch folder that no chat or project is in. */
export const listOrphanDecisions = Effect.fn("Questions.listOrphanDecisions")(function* (
  initiativesRoot: string,
  known: ReadonlyArray<string>,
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
  const found: Array<OrphanDecision> = [];
  for (const [folder, listedBy] of folders) {
    for (const record of yield* listDecisionRecords(folder)) {
      const raisedAt = Date.parse(record.raisedAt);
      if (record.state !== "open" || raisedAt < HELD_BEFORE_MS) continue;
      if (!decisionWaitsOnPerson(toDecisionCardData(record, null, "yes"))) continue;
      const entry = bySlug.get(record.initiative ?? "") ?? listedBy;
      found.push({
        record,
        slug: entry.slug,
        stale: now - raisedAt > TWO_WEEKS_MS && now - Date.parse(entry.touched) > TWO_WEEKS_MS,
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
  ].join("\n");

/**
 * Reads the orphan decisions the list shows. A stale one is not shown: the coordinator is asked,
 * once, to put it to the person if it still matters. Without a coordinator it is shown.
 */
export const make = Effect.gen(function* () {
  const index = Option.getOrUndefined(yield* Effect.serviceOption(PluginThreadIndex));
  const wake = Option.getOrUndefined(yield* Effect.serviceOption(WakeScheduler.WakeDelivery));
  const registry = yield* CoordinatorRegistry;
  const root = yield* dispatchInitiativesRoot;
  const asked = new Set<string>();

  return Effect.fn("QuestionInbox.readOrphanDecisions")(function* () {
    if (index === undefined) return [];
    const found = yield* listOrphanDecisions(root, yield* index.checkouts);
    const coordinator = yield* registry.coordinatorThreadId;
    if (coordinator === null || wake === undefined) return found;
    for (const orphan of found) {
      const id = decisionItemId(orphan.record);
      if (!orphan.stale || asked.has(id)) continue;
      yield* wake
        .deliver({
          threadId: coordinator,
          // One id for each decision, so a restart does not ask again.
          messageId: MessageId.make(`decision-still-needed:${id}`),
          text: askText(orphan),
          retryRejected: true,
        })
        .pipe(
          Effect.tap(() => Effect.sync(() => asked.add(id))),
          Effect.catch((error) =>
            Effect.logWarning("Could not ask the coordinator about an old decision", {
              reason: error._tag,
            }),
          ),
        );
    }
    return found.filter((orphan) => !orphan.stale);
  });
});
