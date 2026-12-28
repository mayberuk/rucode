import type {
  ChiefCard,
  ChiefCoordinatorSummary,
  ChiefSnapshot,
  ChiefWorkSummary,
  CoordinatorDirectoryResult,
  CoordinatorSnapshot,
  CoordinatorThreadRecord,
  EnvironmentId,
  RemoteThread,
} from "@t3tools/contracts";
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
/** What a message drafted for someone else, or a past action's values, keep when room runs short. */
const LONG_TEXT_CHARS = 200;
/** A waiting text keeps this much while options are still sent, and no less than the bare floor. */
const WAITING_CHARS = 40;
const BARE_WAITING_CHARS = 8;
const LONGEST_TEXT_CHARS = 2000;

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

/** Cuts the middle, so a machine name at the end of a question survives. */
const clipMiddle = (text: string, max: number) => {
  if (text.length <= max) return text;
  const tail = Math.min(40, Math.ceil(((max - 1) * 2) / 3));
  const end = text.slice(-tail).replace(/^[\uDC00-\uDFFF]/, "");
  return `${graphemePrefix(text, max - 1 - tail)}…${end}`;
};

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

const localWork = (thread: CoordinatorThreadRecord): Ranked => {
  const { waitingOn, nextExpected, status, spend, stage, health } = thread;
  const needs = status.value?.needs;
  const limit = spend.value?.ceilingUsd ?? thread.budget?.highUsd;
  const urgency =
    needsLook(thread) || stage.value?.stage === "blocked" || waitingOn.value?.kind === "person"
      ? ATTENTION
      : thread.helper != null && thread.group !== "needs-you"
        ? HELPER_URGENCY
        : GROUP_URGENCY[thread.group];
  const step = stage.value?.step;
  return {
    urgency,
    entry: {
      title: line(thread.title, 80),
      threadId: thread.threadId,
      state: line(
        `${stage.value?.stage ?? "no stage"}${step ? `: ${step}` : ""}${health === "ok" ? "" : ` (${health})`}`,
        100,
      ),
      ...present(
        "waitsFor",
        line(waitingOn.value?.label ?? (needs && needs !== "nothing" ? `needs ${needs}` : ""), 100),
      ),
      ...present(
        "finish",
        nextExpected.value && line(`${nextExpected.value.dueAt} ${nextExpected.value.label}`, 80),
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

/** `message` bounds what a card would send to someone else, `chars` every text in it. */
const shortCard = (card: ChiefCard, chars: number, message: number): ChiefCard => {
  if (chars === Number.POSITIVE_INFINITY && message === Number.POSITIVE_INFINITY) return card;
  const cut = (text: string) => clipMiddle(text, chars);
  const sent = (text: string) => clip(text, Math.min(chars, message));
  return {
    ...card,
    from: cut(card.from),
    short: cut(card.short),
    text: cut(card.text),
    why: cut(card.why),
    options: card.options.map(({ remind, tells, ...option }) => ({
      ...option,
      label: cut(option.label),
      means: chars < 280 ? [] : option.means,
      ...(remind ? { remind: { ...remind, title: cut(remind.title) } } : {}),
      ...(tells ? { tells: { who: cut(tells.who), text: sent(tells.text) } } : {}),
    })),
    refs:
      chars === Number.POSITIVE_INFINITY ? card.refs : card.refs.map(({ url: _, ...ref }) => ref),
    always: card.always && {
      offer: cut(card.always.offer),
      remember: cut(card.always.remember),
    },
    draft: card.draft && { ...card.draft, text: sent(card.draft.text) },
  };
};

/** `bare` sends the id and the question alone. */
const shortQuestion = (question: Question, chars: number, bare: boolean): Question => {
  if (bare) return { id: question.id, question: clipMiddle(question.question, chars) };
  if (chars === Number.POSITIVE_INFINITY) return question;
  return {
    ...question,
    question: clipMiddle(question.question, chars),
    ...present(
      "options",
      question.options?.map(({ key, label }) => ({ key, label: clipMiddle(label, chars) })),
    ),
  };
};

type Shape = { readonly chars: number; readonly bare: boolean; readonly cardsInFull: number };
const WHOLE: Shape = {
  chars: Number.POSITIVE_INFINITY,
  bare: false,
  cardsInFull: Number.POSITIVE_INFINITY,
};

/** The largest value from `low` to `high` that fits, or `low` when none does. */
const largest = (low: number, high: number, fits: (value: number) => boolean) => {
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
};

/** The least shortening of what waits for the person at which it fits on its own. */
const waitingShape = (cards: number, fits: (shape: Shape) => boolean): Shape => {
  if (fits(WHOLE)) return WHOLE;
  const longest = (shape: Shape, floor: number): Shape => ({
    ...shape,
    chars: largest(floor, LONGEST_TEXT_CHARS, (chars) => fits({ ...shape, chars })),
  });
  const short = { ...WHOLE, chars: WAITING_CHARS };
  if (fits(short)) return longest(short, WAITING_CHARS);
  // Chief wrote its own cards, so they give way to ids before a coordinator's question loses options.
  if (fits({ ...short, cardsInFull: 0 })) {
    const cardsInFull = largest(0, cards, (count) => fits({ ...short, cardsInFull: count }));
    return longest({ ...short, cardsInFull }, WAITING_CHARS);
  }
  return longest({ ...short, bare: true, cardsInFull: 0 }, BARE_WAITING_CHARS);
};

/** Cuts the least urgent first until the answer fits. What waits for the person is only shortened. */
export const fitChiefOverview = (
  snapshot: ChiefSnapshot,
  drafts: ReadonlyArray<CoordinatorDraft>,
) => {
  const older = (list: ReadonlyArray<unknown>) => Math.max(0, list.length - HISTORY_SHOWN);
  const shownAtMost = () => ({
    memories: 0,
    comingUp: 0,
    handedOn: older(snapshot.handedOn),
    finished: older(snapshot.finished),
    done: older(snapshot.done),
  });
  let work: Array<Array<Ranked>> = drafts.map(() => []);
  let dropped = {
    memories: snapshot.memories.length,
    comingUp: snapshot.comingUp.length,
    handedOn: snapshot.handedOn.length,
    finished: snapshot.finished.length,
    done: snapshot.done.length,
  };
  let longText = LONG_TEXT_CHARS;
  let idsListed = Number.POSITIVE_INFINITY;
  const wholeCards = snapshot.cards.map((card) => JSON.stringify(card));
  const wholeQuestions = drafts.map(({ summary }) =>
    summary.questions.map((question) => JSON.stringify(question)),
  );

  const waiting = (shape: Shape) => {
    const cards = snapshot.cards
      .slice(0, shape.cardsInFull)
      .map((card) => shortCard(card, shape.chars, longText));
    const questions = drafts.map(({ summary }) =>
      summary.questions.map((question) => shortQuestion(question, shape.chars, shape.bare)),
    );
    const cardIds = snapshot.cards
      .slice(cards.length)
      .map(({ id }) => id)
      .slice(0, idsListed);
    const changed = (items: ReadonlyArray<unknown>, whole: ReadonlyArray<string>) =>
      items.filter((item, index) => JSON.stringify(item) !== whole[index]).length;
    const shortened =
      changed(cards, wholeCards) +
      (snapshot.cards.length - cards.length) +
      questions.reduce((sum, list, index) => sum + changed(list, wholeQuestions[index]!), 0);
    return { cards, questions, cardIds, shortened };
  };

  const render = ({ cards, questions, cardIds, shortened }: ReturnType<typeof waiting>) => {
    const unlisted = snapshot.cards.length - cards.length - cardIds.length;
    const counts = Object.fromEntries(
      Object.entries({ ...dropped, cards: unlisted }).filter(([, count]) => count > 0),
    );
    const leftOut = { ...counts, ...present("cardIds", cardIds) };
    const done = withoutLast(snapshot.done, dropped.done);
    return {
      // Each list is newest or soonest first, so its end matters least.
      snapshot: {
        ...snapshot,
        cards,
        comingUp: withoutLast(snapshot.comingUp, dropped.comingUp),
        done:
          longText === Number.POSITIVE_INFINITY
            ? done
            : done.map((entry) => ({
                ...entry,
                why: clip(entry.why, longText),
                from: entry.from === null ? null : clip(entry.from, longText),
                to: entry.to === null ? null : clip(entry.to, longText),
              })),
        finished: withoutLast(snapshot.finished, dropped.finished),
        handedOn: withoutLast(snapshot.handedOn, dropped.handedOn),
        memories: withoutLast(snapshot.memories, dropped.memories),
      },
      coordinators: drafts.map((draft, index) => {
        const cut = draft.work.length - work[index]!.length + draft.beyond;
        return {
          ...draft.summary,
          questions: questions[index]!,
          work: work[index]!.map(({ entry }) => entry),
          ...(cut === 0 ? {} : { leftOut: { work: cut, readWith: READ_WITH } }),
        };
      }),
      ...(Object.keys(leftOut).length === 0 ? {} : { leftOut }),
      ...(shortened === 0 ? {} : { shortened }),
    };
  };
  const tooLong = (shown: ReturnType<typeof waiting>) =>
    JSON.stringify(render(shown)).length > CHIEF_OVERVIEW_MAX_CHARS;

  // Measured with everything cuttable gone, so only what waits for the person can shorten itself.
  const shape = waitingShape(snapshot.cards.length, (candidate) => !tooLong(waiting(candidate)));
  work = drafts.map((draft) => [...draft.work]);
  dropped = shownAtMost();
  longText = Number.POSITIVE_INFINITY;
  let shown = waiting(shape);

  const cutWork = (above: number) => {
    while (tooLong(shown)) {
      // The longest list gives up first among equals, so no coordinator crowds out another.
      const [next] = work
        .filter((list) => (list.at(-1)?.urgency ?? -1) > above)
        .toSorted((a, b) => b.at(-1)!.urgency - a.at(-1)!.urgency || b.length - a.length);
      if (next === undefined) return;
      next.pop();
    }
  };

  cutWork(ATTENTION);
  if (tooLong(shown)) {
    longText = LONG_TEXT_CHARS;
    shown = waiting(shape);
  }
  for (const key of ["memories", "comingUp", "handedOn", "finished", "done"] as const) {
    while (tooLong(shown) && dropped[key] < snapshot[key].length) dropped[key]++;
  }
  cutWork(-1);
  // Only card ids near the contract's longest get here.
  while (tooLong(shown) && shown.cardIds.length > 0) {
    idsListed = shown.cardIds.length - 1;
    shown = waiting(shape);
  }
  return render(shown);
};
