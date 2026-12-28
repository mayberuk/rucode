import type {
  CoordinatorSnapshot,
  CoordinatorThreadRecord,
  OverviewResult,
  OverviewThread,
  UnstartedPart,
} from "@t3tools/contracts";

const isEmptyFact = (field: unknown) =>
  typeof field === "object" &&
  field !== null &&
  "value" in field &&
  (field.value === null || (Array.isArray(field.value) && field.value.length === 0));

const withoutEmptyFacts = (thread: CoordinatorThreadRecord) =>
  Object.fromEntries(
    Object.entries(thread).filter(([, field]) => !isEmptyFact(field)),
  ) as OverviewThread;

/**
 * A long-running desk's snapshot is far past the tool result limit, mostly finished threads, the
 * details of cards already acted on and each rule's fires.
 */
export const overviewOf = (
  { threadTotal, ...snapshot }: CoordinatorSnapshot,
  notStarted: ReadonlyArray<UnstartedPart>,
): OverviewResult => {
  const threads = snapshot.threads.filter(
    ({ settledAt, health }) => settledAt == null || health === "failed" || health === "attention",
  );
  let reviewCardDetails = 0;
  // Nothing else lists calls, so one the person still acts on or asked about stays whole.
  const open = snapshot.calls.open.map((call) => {
    if (call.status !== "to-review" || call.askWhy.some(({ answer }) => answer === null)) {
      return call;
    }
    reviewCardDetails++;
    const { id, threadId, question, status, chosen } = call;
    return { id, threadId, question, status, chosen };
  });
  return {
    snapshot: {
      ...snapshot,
      threads: threads.map(withoutEmptyFacts),
      calls: { ...snapshot.calls, open },
      rules: snapshot.rules.map((rule) => ({ ...rule, firesToday: rule.firesToday.length })),
    },
    leftOut: {
      settledThreads: (threadTotal ?? snapshot.threads.length) - threads.length,
      reviewCardDetails,
    },
    notStarted,
  };
};
