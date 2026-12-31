import * as Effect from "effect/Effect";

import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";

/**
 * The questions Chief asked in a period, from `from` up to `to`. A small one has two choices, can be
 * undone and touches nothing; Chief's pick is its automatic answer.
 */
export const smallQuestions = Effect.fn("smallQuestions")(function* (period: {
  readonly from: string;
  readonly to: string;
}) {
  const store = yield* CoordinatorStore.CoordinatorStore;
  const rows = yield* store.listRecords({
    kind: "chief-card",
    createdFrom: period.from,
    createdBefore: period.to,
    limit: -1,
  });
  const count = {
    cards: 0,
    small: 0,
    picked: 0,
    passed: 0,
    noPick: 0,
    leftOut: { withdrawn: 0, unanswered: 0, overtaken: 0, unmarked: 0 },
  };
  for (const { body: card } of rows) {
    if (card.kind === "message") continue;
    if (card.status === "withdrawn") count.leftOut.withdrawn += 1;
    else if (card.status === "overtaken") count.leftOut.overtaken += 1;
    else if (card.answer?.by !== "person") count.leftOut.unanswered += 1;
    else if (card.touches === undefined) count.leftOut.unmarked += 1;
    else {
      count.cards += 1;
      if (card.options.length !== 2 || card.irreversible || card.touches.length > 0) continue;
      count.small += 1;
      if (!card.otherwise) count.noPick += 1;
      else if (card.answer.optionKey === card.otherwise.optionKey) count.picked += 1;
      else count.passed += 1;
    }
  }
  return count;
});
