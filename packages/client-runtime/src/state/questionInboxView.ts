import {
  type EnvironmentId,
  type QuestionInboxItem,
  type QuestionInboxState,
  type QuestionInboxStatus,
  questionReachedAt,
  type ReadyToTryItem,
} from "@t3tools/contracts";

type InEnvironment<A> = A & { readonly environmentId: EnvironmentId };

export interface CombinedQuestionInbox {
  readonly questions: ReadonlyArray<InEnvironment<QuestionInboxItem>>;
  readonly parked: ReadonlyArray<InEnvironment<QuestionInboxItem>>;
  readonly ready: ReadonlyArray<InEnvironment<ReadyToTryItem>>;
  readonly notCounted: QuestionInboxState["notCounted"];
  readonly olderTotal: number;
  readonly lastRefusal: InEnvironment<NonNullable<QuestionInboxState["lastRefusal"]>> | null;
  readonly needsYou: number;
  readonly readyCount: number;
  readonly problems: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly status: Exclude<QuestionInboxStatus, "ok">;
    readonly asOf: string | null;
  }>;
  readonly loading: ReadonlyArray<EnvironmentId>;
}

const newestFirst = <A>(items: ReadonlyArray<A>, at: (item: A) => string): Array<A> =>
  [...items].sort((left, right) => Date.parse(at(right)) - Date.parse(at(left)));

/**
 * One list over every connected environment; a null `state` has sent nothing yet. An environment
 * with a problem still contributes the lists it last read.
 */
export function combineQuestionInboxes(
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly state: QuestionInboxState | null;
  }>,
): CombinedQuestionInbox {
  const sent = environments.flatMap(({ environmentId, state }) =>
    state === null ? [] : [{ environmentId, state }],
  );
  const join = <A>(pick: (state: QuestionInboxState) => ReadonlyArray<A>) =>
    sent.flatMap(({ environmentId, state }) =>
      pick(state).map((item) => ({ ...item, environmentId })),
    );
  const sum = (pick: (state: QuestionInboxState) => number) =>
    sent.reduce((total, { state }) => total + pick(state), 0);

  const questions = newestFirst(
    join((state) => state.questions),
    questionReachedAt,
  );
  const ready = newestFirst(
    join((state) => state.ready),
    (item) => item.reportedAt,
  );
  const refusals = sent.flatMap(({ environmentId, state }) =>
    state.lastRefusal === null ? [] : [{ ...state.lastRefusal, environmentId }],
  );

  return {
    questions,
    parked: newestFirst(
      join((state) => state.parked),
      questionReachedAt,
    ),
    ready,
    notCounted: {
      coordinator: sum((state) => state.notCounted.coordinator),
      agents: sum((state) => state.notCounted.agents),
    },
    olderTotal: sum((state) => state.olderTotal),
    lastRefusal: newestFirst(refusals, (refusal) => refusal.at)[0] ?? null,
    needsYou:
      sum((state) => state.questionTotal) -
      questions.filter((item) => item.pending !== null).length,
    readyCount: ready.filter((item) => item.doneAt === null).length,
    problems: sent.flatMap(({ environmentId, state }) =>
      state.status === "ok" ? [] : [{ environmentId, status: state.status, asOf: state.asOf }],
    ),
    loading: environments.flatMap(({ environmentId, state }) =>
      state === null ? [environmentId] : [],
    ),
  };
}

/** The older entries after a read; an environment whose read failed (null) keeps what it showed. */
export function olderAfterRead(
  shown: ReadonlyArray<InEnvironment<ReadyToTryItem>>,
  reads: ReadonlyArray<InEnvironment<{ readonly items: ReadonlyArray<ReadyToTryItem> | null }>>,
): ReadonlyArray<InEnvironment<ReadyToTryItem>> {
  return reads.flatMap(({ environmentId, items }) =>
    items === null
      ? shown.filter((item) => item.environmentId === environmentId)
      : items.map((item) => ({ ...item, environmentId })),
  );
}

/** Whole seconds, rounded up, so Undo still reads 1 while any of the last second remains. */
export function undoSecondsLeft(until: string, nowMs: number): number {
  return Math.max(0, Math.ceil((Date.parse(until) - nowMs) / 1000));
}
