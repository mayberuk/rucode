import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ChiefCard,
  ChiefCoordinatorSummary,
  ChiefSnapshot,
  ChiefWorkSummary,
} from "@t3tools/contracts/chief";
import type {
  CoordinatorDirectoryResult,
  CoordinatorSnapshot,
  CoordinatorThreadRecord,
  RemoteThread,
} from "@t3tools/contracts/coordinator";
import { isRunFinished } from "@t3tools/shared/coordinator";
import { graphemePrefix } from "@t3tools/shared/graphemes";

/** Claude Code saves a longer tool result to a file, and Chief reads this one on every wake. */
const CHIEF_OVERVIEW_MAX_CHARS = 20_000;
const READ_WITH = "ask that coordinator";
/** Lower is more urgent. */
const ATTENTION = 0;
const GROUP_URGENCY = { "needs-you": ATTENTION, watching: 1, "on-track": 2, paused: 3, done: 4 };
const HELPER_URGENCY = 5;
const HISTORY_SHOWN = 5;

type Ranked = { readonly urgency: number; readonly entry: ChiefWorkSummary };
type From = { readonly environmentId: EnvironmentId; readonly machine: string };
type Question = ChiefCoordinatorSummary["questions"][number];

export interface CoordinatorDraft {
  readonly summary: Omit<ChiefCoordinatorSummary, "work" | "leftOut">;
  readonly work: ReadonlyArray<Ranked>;
  /** Work the snapshot had no room for. */
  readonly beyond: number;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${graphemePrefix(text, max - 1)}…`;

const line = (text: string, max: number) => clip(oneLine(text), max);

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
const withoutLast = <A>(list: ReadonlyArray<A>, count: number) =>
  list.slice(0, list.length - count);

const needsLook = ({ health }: CoordinatorThreadRecord) =>
  health === "failed" || health === "attention";

/** Settled, as a driver still at work can have merged its only pull request so far. */
const mergedSinceStage = ({ pullRequests, settledAt, stage }: CoordinatorThreadRecord) => {
  const listed = pullRequests.value ?? [];
  return (
    settledAt != null &&
    listed.every(({ state }) => state === "merged") &&
    listed.some(({ mergedAt }) => Date.parse(mergedAt ?? "") > Date.parse(stage.observedAt))
  );
};

const localWork = (thread: CoordinatorThreadRecord): Ranked => {
  const { waitingOn, nextExpected, status, spend, stage, health } = thread;
  const needs = status.value?.needs;
  const limit = spend.value?.ceilingUsd ?? thread.budget?.highUsd;
  const shownStage = mergedSinceStage(thread) ? "merged" : stage.value?.stage;
  const finishBy = thread.budget?.finishBy;
  const urgency =
    needsLook(thread) || shownStage === "blocked" || waitingOn.value?.kind === "person"
      ? ATTENTION
      : thread.helper != null && thread.group !== "needs-you"
        ? HELPER_URGENCY
        : GROUP_URGENCY[thread.group];
  const step = shownStage === "merged" ? null : stage.value?.step;
  return {
    urgency,
    entry: {
      title: line(thread.title, 80),
      threadId: thread.threadId,
      state: line(
        `${shownStage ?? "no stage"}${step ? `: ${step}` : ""}${health === "ok" ? "" : ` (${health})`}`,
        100,
      ),
      ...present(
        "waitsFor",
        line(waitingOn.value?.label ?? (needs && needs !== "nothing" ? `needs ${needs}` : ""), 100),
      ),
      ...present(
        "finish",
        nextExpected.value
          ? line(`${nextExpected.value.dueAt} ${nextExpected.value.label}`, 80)
          : finishBy && `${finishBy} planned finish`,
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
    thread.stage === "blocked" || thread.question !== null || thread.waitingOn !== null
      ? ATTENTION
      : GROUP_URGENCY[
          thread.stage === "paused" || thread.stage === "done" ? thread.stage : "on-track"
        ],
  entry: {
    title: line(thread.title, 80),
    threadId: thread.threadId,
    environmentId: thread.environmentId,
    state: thread.stage ?? "no stage",
    ...present("waitsFor", line(thread.question ?? thread.waitingOn ?? "", 100)),
    ...present("money", thread.spendUsd === null ? null : dollars(thread.spendUsd)),
    ...present("pullRequests", openPullRequests(thread.pullRequests)),
  },
});

export const coordinatorDraft = (from: From, snapshot: CoordinatorSnapshot): CoordinatorDraft => {
  const local = snapshot.threads
    .filter((thread) => thread.settledAt == null || needsLook(thread))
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
  // A snapshot lists open work first, so a quiet finished thread in it means none was cut off.
  const listedEveryOpen = snapshot.threads.some(
    (thread) => isRunFinished(thread) && !needsLook(thread),
  );
  return {
    summary: {
      ...from,
      machine: line(from.machine, 80),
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
    beyond: listedEveryOpen
      ? 0
      : Math.max(0, (snapshot.threadTotal ?? 0) - snapshot.threads.length),
  };
};

const unansweredDraft = (from: From): CoordinatorDraft => ({
  summary: {
    ...from,
    machine: line(from.machine, 80),
    coordinator: null,
    answered: false,
    state: null,
    spentTodayUsd: null,
    questions: [],
    callsToReview: 0,
  },
  work: [],
  beyond: 0,
});

export const linkedDraft = (
  from: From,
  entry: CoordinatorDirectoryResult | null,
): ReadonlyArray<CoordinatorDraft> => {
  if (entry === null) return [unansweredDraft(from)];
  return entry.threadId !== null && entry.snapshot
    ? [coordinatorDraft({ ...from, machine: entry.environmentLabel }, entry.snapshot)]
    : [];
};

const shortCard = ({ id, short, options }: ChiefCard) => ({
  id,
  short,
  options: options.map(({ key, label }) => ({ key, label })),
});

const shortQuestion = ({ options: _, ...question }: Question) => question;

/** The characters an entry takes in a list, with its comma. */
const size = (entry: unknown) => JSON.stringify(entry).length + 1;

/** The first `count` entries, the last `short` of them in their short form. */
const shortenLast = <A, B>(
  list: ReadonlyArray<A>,
  count: number,
  short: number,
  form: (entry: A) => B,
) => list.slice(0, count).map((entry, at) => (at < list.length - short ? entry : form(entry)));

/**
 * Takes one thing at a time, least urgent first, until the answer fits. Nothing is cut inside:
 * an entry goes whole, in its one short form, or not at all.
 */
export const fitChiefOverview = (
  snapshot: ChiefSnapshot,
  drafts: ReadonlyArray<CoordinatorDraft>,
) => {
  const older = (list: ReadonlyArray<unknown>) => Math.max(0, list.length - HISTORY_SHOWN);
  const work = drafts.map((draft) => [...draft.work]);
  const dropped = {
    memories: 0,
    comingUp: 0,
    handedOn: older(snapshot.handedOn),
    finished: older(snapshot.finished),
    done: older(snapshot.done),
  };
  const cards = { short: 0, dropped: 0 };
  const questions = drafts.map(() => ({ short: 0, dropped: 0 }));

  const render = () => {
    const counts = Object.fromEntries(
      Object.entries({ ...dropped, cards: cards.dropped }).filter(([, count]) => count > 0),
    );
    const shortened = questions.reduce(
      (sum, { short, dropped }) => sum + short - dropped,
      cards.short - cards.dropped,
    );
    return {
      // Each list is newest or soonest first, so its end matters least.
      snapshot: {
        ...snapshot,
        cards: shortenLast(
          snapshot.cards,
          snapshot.cards.length - cards.dropped,
          cards.short,
          shortCard,
        ),
        comingUp: withoutLast(snapshot.comingUp, dropped.comingUp),
        done: withoutLast(snapshot.done, dropped.done),
        finished: withoutLast(snapshot.finished, dropped.finished),
        handedOn: withoutLast(snapshot.handedOn, dropped.handedOn),
        memories: withoutLast(snapshot.memories, dropped.memories),
      },
      coordinators: drafts.map((draft, index) => {
        const asked = draft.summary.questions;
        const { short, dropped } = questions[index]!;
        const cut = draft.work.length - work[index]!.length + draft.beyond;
        return {
          ...draft.summary,
          questions: shortenLast(asked, asked.length - dropped, short, shortQuestion),
          work: work[index]!.map(({ entry }) => entry),
          ...(cut === 0 && dropped === 0
            ? {}
            : {
                leftOut: {
                  work: cut,
                  ...(dropped === 0 ? {} : { questions: dropped }),
                  readWith: READ_WITH,
                },
              }),
        };
      }),
      ...(Object.keys(counts).length === 0 ? {} : { leftOut: counts }),
      ...(shortened === 0 ? {} : { shortened }),
    };
  };

  const cutWork = (above: number) => () => {
    // The longest list gives up first among equals, so no coordinator crowds out another.
    const [next] = work
      .filter((list) => (list.at(-1)?.urgency ?? -1) > above)
      .toSorted((a, b) => b.at(-1)!.urgency - a.at(-1)!.urgency || b.length - a.length);
    const taken = next?.pop();
    return taken && size(taken.entry);
  };
  const cutHistory = () => {
    const key = (["memories", "comingUp", "handedOn", "finished", "done"] as const).find(
      (name) => dropped[name] < snapshot[name].length,
    );
    return key && size(snapshot[key].at(-++dropped[key]));
  };
  const cutQuestion = (step: "short" | "dropped") => () => {
    const left = (index: number) =>
      drafts[index]!.summary.questions.length - questions[index]![step];
    const [most] = drafts
      .map((_, index) => index)
      .filter((index) => left(index) > 0)
      .toSorted((a, b) => left(b) - left(a));
    if (most === undefined) return undefined;
    const taken = drafts[most]!.summary.questions.at(-++questions[most]![step])!;
    return step === "short" ? size(taken) - size(shortQuestion(taken)) : size(shortQuestion(taken));
  };
  const cutCard = (step: "short" | "dropped") => () => {
    if (cards[step] === snapshot.cards.length) return undefined;
    const taken = snapshot.cards.at(-++cards[step])!;
    return step === "short" ? size(taken) - size(shortCard(taken)) : size(shortCard(taken));
  };

  // Measuring the whole answer after every step blocks the server for seconds on full lists.
  const measure = () => JSON.stringify(render()).length;
  let length = measure();
  for (const takeOne of [
    cutWork(ATTENTION),
    cutHistory,
    cutWork(-1),
    cutCard("short"),
    cutQuestion("short"),
    cutQuestion("dropped"),
    cutCard("dropped"),
  ]) {
    while (length > CHIEF_OVERVIEW_MAX_CHARS) {
      const freed = takeOne();
      if (freed === undefined) break;
      length -= freed;
      // `shortened` leaving the answer frees a few characters no step counts.
      if (length < CHIEF_OVERVIEW_MAX_CHARS + 100) length = measure();
    }
  }
  return render();
};
