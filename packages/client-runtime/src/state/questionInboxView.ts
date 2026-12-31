import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type QuestionInboxItem,
  type QuestionInboxState,
  type QuestionInboxStatus,
  questionReachedAt,
  type ReadyToTryItem,
} from "@t3tools/contracts/questionInbox";

type InEnvironment<A> = A & { readonly environmentId: EnvironmentId };

export type ListedQuestion = InEnvironment<QuestionInboxItem> & {
  /** The server closes a question by quoting a message, and no chat could take one. */
  readonly cannotClose?: true;
};

/** Steps for later that have no wording for a person, counted by the work they belong to. */
export interface LaterWork {
  readonly environmentId: EnvironmentId;
  readonly initiative: string | null;
  readonly initiativeSlug?: string | undefined;
  readonly threads: QuestionInboxItem["threads"];
  readonly count: number;
}

export interface CombinedQuestionInbox {
  readonly questions: ReadonlyArray<ListedQuestion>;
  readonly withChief?: ReadonlyArray<InEnvironment<{ threadId: ThreadId; key: string }>>;
  readonly parked: ReadonlyArray<ListedQuestion>;
  readonly later: ReadonlyArray<ListedQuestion>;
  readonly laterWork: ReadonlyArray<LaterWork>;
  readonly ready: ReadonlyArray<InEnvironment<ReadyToTryItem>>;
  readonly notCounted: QuestionInboxState["notCounted"];
  readonly olderTotal: number;
  /**
   * Every readable open question for the user, those `questions` lacks included. An older
   * server's total leaves out its `parked` ones.
   */
  readonly questionTotal: number;
  readonly unreadable: number;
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

/** An older server also lists chats that finished overnight. */
const isReport = ({ source }: ReadyToTryItem) => source === "report";

const newestFirst = <A>(items: ReadonlyArray<A>, at: (item: A) => string): Array<A> =>
  [...items].sort((left, right) => Date.parse(at(right)) - Date.parse(at(left)));

/** A typed "yes" passes over a question whose time ran out, so those never come first. */
const byReached = <A extends QuestionInboxItem>(items: ReadonlyArray<A>): Array<A> =>
  newestFirst(items, questionReachedAt).sort(
    (left, right) => Number(left.parkedAt !== null) - Number(right.parkedAt !== null),
  );

function byWork(steps: ReadonlyArray<InEnvironment<QuestionInboxItem>>): ReadonlyArray<LaterWork> {
  const works = new Map<string, LaterWork>();
  for (const { environmentId, initiative, initiativeSlug, threads } of steps) {
    const key = JSON.stringify([environmentId, initiative ?? threads[0]?.threadId]);
    const work = works.get(key);
    works.set(key, {
      environmentId,
      initiative,
      ...(initiativeSlug === undefined ? {} : { initiativeSlug }),
      threads: work?.threads.length ? work.threads : threads,
      count: (work?.count ?? 0) + 1,
    });
  }
  return [...works.values()];
}

/**
 * One list over the given environments; a null `state` has sent nothing yet. An environment
 * with a problem still contributes the lists it last read, also when its subscription `failed`.
 */
export function combineQuestionInboxes(
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly state: QuestionInboxState | null;
    readonly failed?: boolean;
  }>,
): CombinedQuestionInbox {
  const sent = environments.flatMap(({ environmentId, state }) =>
    state === null ? [] : [{ environmentId, state }],
  );
  const join = <A>(pick: (state: QuestionInboxState) => ReadonlyArray<A>) =>
    sent.flatMap(({ environmentId, state }) =>
      pick(state).map((item) => ({ ...item, environmentId })),
    );
  const joinQuestions = (pick: (state: QuestionInboxState) => ReadonlyArray<QuestionInboxItem>) =>
    byReached(
      join((state) =>
        pick(state).map((item) =>
          item.source === "question" && item.threadCount === 0 && state.chiefThreadId === null
            ? { ...item, cannotClose: true as const }
            : item,
        ),
      ),
    );
  const sum = (pick: (state: QuestionInboxState) => number) =>
    sent.reduce((total, { state }) => total + pick(state), 0);

  const questions = joinQuestions((state) => state.questions);
  const withChief = join((state) => state.withChief ?? []);
  const parked = joinQuestions((state) => state.parked);
  const later = joinQuestions((state) => state.later ?? []);
  const ready = newestFirst(
    join((state) => state.ready.filter(isReport)),
    (item) => item.reportedAt,
  );
  const refusals = sent.flatMap(({ environmentId, state }) =>
    state.lastRefusal === null ? [] : [{ ...state.lastRefusal, environmentId }],
  );

  return {
    questions,
    ...(withChief.length ? { withChief } : {}),
    parked,
    later: later.filter((item) => item.agentNotes !== true),
    laterWork: byWork(later.filter((item) => item.agentNotes === true)),
    ready,
    notCounted: {
      coordinator: sum((state) => state.notCounted.coordinator),
      agents: sum((state) => state.notCounted.agents),
    },
    olderTotal: sum((state) => state.olderTotal),
    questionTotal: sum((state) => state.questionTotal),
    unreadable: sum((state) => state.unreadable ?? 0),
    lastRefusal: newestFirst(refusals, (refusal) => refusal.at)[0] ?? null,
    needsYou:
      sum((state) => state.questionTotal) -
      questions.filter((item) => item.pending !== null).length,
    readyCount: ready.filter((item) => item.doneAt === null).length,
    problems: environments.flatMap(({ environmentId, state, failed = false }) => {
      const status = state?.status ?? "ok";
      if (status === "ok" && !failed) return [];
      return [
        { environmentId, status: status === "ok" ? "failed" : status, asOf: state?.asOf ?? null },
      ];
    }),
    loading: environments.flatMap(({ environmentId, state, failed = false }) =>
      state === null && !failed ? [environmentId] : [],
    ),
  };
}

export const URGENT_MS = 2 * 60 * 60_000;

/** Questions about to be settled without the user, then the rest as they were. */
export function soonestFirst<A extends Pick<QuestionInboxItem, "fallback">>(
  questions: ReadonlyArray<A>,
  nowMs: number,
): ReadonlyArray<A> {
  const due = ({ fallback }: A) => {
    const left = fallback === undefined ? 0 : Date.parse(fallback.at) - nowMs;
    return left > 0 && left < URGENT_MS ? left : URGENT_MS;
  };
  return [...questions].sort((left, right) => due(left) - due(right));
}

const HEADLINE_MAX = 200;

const withoutFullStop = (sentence: string) => sentence.replace(/(?<!\.)\.$/, "");

/** The sentence that asks, to read on its own, and the rest of a long question. */
export function splitQuestion(text: string): { readonly headline: string; readonly rest: string } {
  const whole = text.trim();
  const asksLast = whole.endsWith("?") || !whole.includes("?");
  if (whole.length <= 140 && !whole.includes("\n") && asksLast)
    return { headline: withoutFullStop(whole), rest: "" };
  const asks = whole
    .split(/(?<=[.!?])\s+|\n+/)
    .find((sentence) => sentence.endsWith("?") && sentence.length <= HEADLINE_MAX);
  const headline = asks ?? whole.split("\n")[0]!;
  const at = whole.indexOf(headline);
  const parts = [whole.slice(0, at).trim(), whole.slice(at + headline.length).trim()];
  return { headline: withoutFullStop(headline), rest: parts.filter(Boolean).join("\n\n") };
}

/** The questions on the list that were asked in this thread. */
export const listedQuestionsOf = (
  { questions }: Pick<CombinedQuestionInbox, "questions">,
  thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId },
): ReadonlyArray<ListedQuestion> =>
  questions.filter(
    ({ askedBy, environmentId, source, threads }) =>
      environmentId === thread.environmentId &&
      (source === "call"
        ? askedBy === thread.id
        : threads.some(({ threadId }) => threadId === thread.id)),
  );

/** The older entries after a read; an environment whose read failed (null) keeps what it showed. */
export function olderAfterRead(
  shown: ReadonlyArray<InEnvironment<ReadyToTryItem>>,
  reads: ReadonlyArray<InEnvironment<{ readonly items: ReadonlyArray<ReadyToTryItem> | null }>>,
): ReadonlyArray<InEnvironment<ReadyToTryItem>> {
  return reads.flatMap(({ environmentId, items }) =>
    items === null
      ? shown.filter((item) => item.environmentId === environmentId)
      : items.filter(isReport).map((item) => ({ ...item, environmentId })),
  );
}

/** Whole seconds, rounded up, so Undo still reads 1 while any of the last second remains. */
export function undoSecondsLeft(until: string, nowMs: number): number {
  return Math.max(0, Math.ceil((Date.parse(until) - nowMs) / 1000));
}
