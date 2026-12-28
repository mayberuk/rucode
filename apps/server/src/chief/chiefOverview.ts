import type {
  ChiefCoordinatorSummary,
  ChiefSnapshot,
  ChiefWorkSummary,
  CoordinatorDirectoryResult,
  CoordinatorSnapshot,
  CoordinatorThreadRecord,
  EnvironmentId,
  RemoteThread,
} from "@t3tools/contracts";

import { singleLine } from "../coordinator/StandingOrders.ts";

/** Claude Code saves a longer tool result to a file, and Chief reads this one on every wake. */
export const CHIEF_OVERVIEW_MAX_CHARS = 20_000;
const READ_WITH = "t3_thread_list with this environmentId, or the Coordinator page";
/** Lower is more urgent. Work at `ATTENTION` outlasts Chief's own history when both cannot fit. */
const ATTENTION = 0;
const GROUP_URGENCY = { "needs-you": ATTENTION, watching: 1, "on-track": 2, paused: 3, done: 4 };
const HELPER_URGENCY = 5;
const HISTORY = ["handedOn", "finished", "done", "memories", "comingUp"] as const;
const HISTORY_READ_WITH = "the Chief page in RuCode";
/** Characters kept of a question and of each option label; a question is shortened, never dropped. */
const QUESTION_CUTS = [
  { question: 200, label: 80 },
  { question: 100, label: 40 },
  { question: 60, label: 24 },
  { question: 40, label: 0 },
];

type Ranked = { readonly urgency: number; readonly entry: ChiefWorkSummary };

export interface CoordinatorDraft {
  readonly summary: Omit<ChiefCoordinatorSummary, "work" | "leftOut">;
  readonly work: ReadonlyArray<Ranked>;
}

const openPullRequests = (pullRequests: RemoteThread["pullRequests"]) =>
  pullRequests
    .filter(({ state }) => state === "open")
    .map(
      ({ repository, number, checks }) =>
        `${repository.split("/").at(-1)}#${number} open, checks ${checks}`,
    );

const present = <K extends string, V>(key: K, value: V | null | undefined) =>
  value == null || value === "" || (Array.isArray(value) && value.length === 0)
    ? {}
    : ({ [key]: value } as Record<K, V>);

const dollars = (usd: number) => `$${usd.toFixed(2)}`;
const cents = (usd: number | undefined) => (usd === undefined ? null : Math.round(usd * 100) / 100);
const withoutLast = <A>(list: ReadonlyArray<A>, count = 0) => list.slice(0, list.length - count);

const localWork = (thread: CoordinatorThreadRecord): Ranked => {
  const { waitingOn, nextExpected, status, spend, stage, health } = thread;
  const needs = status.value?.needs;
  const limit = spend.value?.ceilingUsd ?? thread.budget?.highUsd;
  const urgency =
    health === "failed" || health === "attention" || waitingOn.value?.kind === "person"
      ? ATTENTION
      : thread.helper != null && thread.group !== "needs-you"
        ? HELPER_URGENCY
        : GROUP_URGENCY[thread.group];
  const step = stage.value?.step;
  return {
    urgency,
    entry: {
      title: singleLine(thread.title, 80),
      threadId: thread.threadId,
      state: singleLine(
        `${stage.value?.stage ?? "no stage"}${step ? `: ${step}` : ""}${health === "ok" ? "" : ` (${health})`}`,
        100,
      ),
      ...present(
        "waitsFor",
        singleLine(
          waitingOn.value?.label ?? (needs && needs !== "nothing" ? `needs ${needs}` : ""),
          100,
        ),
      ),
      ...present(
        "finish",
        nextExpected.value &&
          singleLine(`${nextExpected.value.dueAt} ${nextExpected.value.label}`, 80),
      ),
      ...present(
        "money",
        spend.value &&
          `${dollars(spend.value.usd)}${limit == null ? "" : ` of $${limit.toString()}`}`,
      ),
      ...present("pullRequests", openPullRequests(thread.pullRequests.value ?? [])),
    },
  };
};

const remoteWork = (thread: RemoteThread): Ranked => ({
  urgency:
    thread.question !== null || thread.waitingOn !== null
      ? ATTENTION
      : GROUP_URGENCY[
          thread.stage === "blocked"
            ? "watching"
            : thread.stage === "paused" || thread.stage === "done"
              ? thread.stage
              : "on-track"
        ],
  entry: {
    title: singleLine(thread.title, 80),
    threadId: thread.threadId,
    environmentId: thread.environmentId,
    state: thread.stage ?? "no stage",
    ...present("waitsFor", singleLine(thread.question ?? thread.waitingOn ?? "", 100)),
    ...present("money", thread.spendUsd === null ? null : dollars(thread.spendUsd)),
    ...present("pullRequests", openPullRequests(thread.pullRequests)),
  },
});

export const coordinatorDraft = (
  from: { readonly environmentId: EnvironmentId; readonly machine: string },
  snapshot: CoordinatorSnapshot,
): CoordinatorDraft => {
  const local = snapshot.threads
    .filter(
      ({ settledAt, health }) => settledAt == null || health === "failed" || health === "attention",
    )
    .map(localWork);
  const remote = (snapshot.remoteThreads ?? [])
    .filter(
      (thread) =>
        thread.stage !== "done" ||
        thread.question !== null ||
        thread.waitingOn !== null ||
        thread.pullRequests.some(({ state }) => state === "open"),
    )
    .map(remoteWork);
  return {
    summary: {
      ...from,
      coordinator: snapshot.profile?.name ?? null,
      answered: true,
      state: snapshot.runState ?? (snapshot.profile?.switchedOffAt ? "off" : "on"),
      spentTodayUsd: cents(snapshot.spentTodayUsd ?? snapshot.spend.value?.usd),
      questions: snapshot.calls.open
        .filter(({ status }) => status === "waits-for-you")
        .map(({ id, question, options, recommended, createdAt }) => ({
          id,
          question,
          options,
          recommended,
          since: createdAt,
        })),
      callsToReview: snapshot.calls.counts.toReview,
    },
    work: [...local, ...remote].toSorted((a, b) => a.urgency - b.urgency),
  };
};

export const unansweredDraft = (from: {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
}): CoordinatorDraft => ({
  summary: {
    ...from,
    coordinator: null,
    answered: false,
    state: null,
    spentTodayUsd: null,
    questions: [],
    callsToReview: 0,
  },
  work: [],
});

export const linkedDraft = (
  from: { readonly environmentId: EnvironmentId; readonly machine: string },
  entry: CoordinatorDirectoryResult | null,
): ReadonlyArray<CoordinatorDraft> => {
  if (entry === null) return [unansweredDraft(from)];
  return entry.threadId !== null && entry.snapshot
    ? [coordinatorDraft({ ...from, machine: entry.environmentLabel }, entry.snapshot)]
    : [];
};

const shortened = (
  { options, recommended, ...question }: ChiefCoordinatorSummary["questions"][number],
  cut: (typeof QUESTION_CUTS)[number],
) => ({
  ...question,
  question: singleLine(question.question, cut.question),
  ...(cut.label === 0 || options === undefined
    ? {}
    : {
        options: options.map(({ key, label }) => ({ key, label: singleLine(label, cut.label) })),
        ...present("recommended", recommended),
      }),
});

/** Cuts the least urgent first until the answer fits. Cards and questions are only shortened. */
export const fitChiefOverview = (
  snapshot: ChiefSnapshot,
  drafts: ReadonlyArray<CoordinatorDraft>,
) => {
  const work = drafts.map((draft) => [...draft.work]);
  const dropped: Partial<Record<(typeof HISTORY)[number], number>> = {};
  let cut = QUESTION_CUTS[0]!;
  let cards = snapshot.cards;
  const render = () => ({
    // Each history list is newest or soonest first, so its end matters least.
    snapshot: {
      ...snapshot,
      cards,
      comingUp: withoutLast(snapshot.comingUp, dropped.comingUp),
      done: withoutLast(snapshot.done, dropped.done),
      finished: withoutLast(snapshot.finished, dropped.finished),
      handedOn: withoutLast(snapshot.handedOn, dropped.handedOn),
      memories: withoutLast(snapshot.memories, dropped.memories),
    },
    coordinators: drafts.map((draft, index) => {
      const leftOut = draft.work.length - work[index]!.length;
      return {
        ...draft.summary,
        questions: draft.summary.questions.map((question) => shortened(question, cut)),
        work: work[index]!.map(({ entry }) => entry),
        ...(leftOut === 0 ? {} : { leftOut: { work: leftOut, readWith: READ_WITH } }),
      };
    }),
    ...(Object.keys(dropped).length === 0
      ? {}
      : { leftOut: { ...dropped, readWith: HISTORY_READ_WITH } }),
  });
  const tooLong = () => JSON.stringify(render()).length > CHIEF_OVERVIEW_MAX_CHARS;

  const cutWork = (above: number) => {
    while (tooLong()) {
      // The longest list gives up first among equals, so no coordinator crowds out another.
      const [next] = work
        .filter((list) => (list.at(-1)?.urgency ?? -1) > above)
        .toSorted((a, b) => b.at(-1)!.urgency - a.at(-1)!.urgency || b.length - a.length);
      if (next === undefined) return;
      next.pop();
    }
  };

  cutWork(ATTENTION);
  for (const key of HISTORY) {
    while (tooLong() && (dropped[key] ?? 0) < snapshot[key].length)
      dropped[key] = (dropped[key] ?? 0) + 1;
  }
  for (const next of QUESTION_CUTS.slice(1)) {
    if (!tooLong()) break;
    cut = next;
  }
  for (const length of [200, 60]) {
    if (!tooLong()) break;
    cards = snapshot.cards.map((card) => ({
      ...card,
      text: singleLine(card.text, length),
      why: singleLine(card.why, length),
      options: card.options.map((option) => ({ ...option, means: [] })),
    }));
  }
  cutWork(-1);
  return render();
};
