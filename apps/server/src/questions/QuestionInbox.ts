import {
  CommandId,
  MessageId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type { CoordinatorCall } from "@t3tools/contracts/coordinator";
import {
  type QuestionInboxItem,
  type QuestionInboxState,
  type QuestionInboxStatus,
  questionReachedAt,
  type ReadyToTryItem,
} from "@t3tools/contracts/questionInbox";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Equal from "effect/Equal";
import * as FiberHandle from "effect/FiberHandle";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { type AccountAsk, AccountAsks } from "../accounts/ask/AccountAsks.ts";
import { ChiefCards, ChiefService } from "../chief/services.ts";
import * as ChiefQuestions from "./chiefQuestions.ts";
import { CoordinatorCalls } from "../coordinator/CoordinatorCalls.ts";
import { truncate } from "../coordinator/CoordinatorGrant.ts";
import { CoordinatorRegistry } from "../coordinator/CoordinatorRegistry.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import type { SettlementHolds } from "../orchestration-v2/SettlementHolds.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { CoordinatorStore } from "../persistence/CoordinatorStore.ts";
import { readLedgerActivity } from "../pluginCards/dispatch/ledgerActivity.ts";
import { dispatchInitiativesRoot } from "../pluginCards/dispatch/liveRegistry.ts";
import { isInitiativeSlug } from "../pluginCards/live/dispatchLiveSummary.ts";
import type { DpJsonRead } from "../pluginCards/runs/dpCommand.ts";
import { makeDirectoryWatcher } from "../pluginCards/sources/shared/directoryWatcher.ts";
import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { type DpQuestion, listQuestions, terminalOnlyAnswer } from "./dpQuestions.ts";
import * as OrphanDecisions from "./orphanDecisions.ts";
import { plainQuestion, workName } from "./plainQuestion.ts";
import {
  ACCOUNT_ID_PREFIX,
  type QuestionAnswerProgress,
  QuestionAnswers,
} from "./questionAnswers.ts";
import { ReadyToTry, type StoredReady } from "./ReadyToTry.ts";
import * as StillNeeded from "./stillNeeded.ts";

export class QuestionInbox extends Context.Service<
  QuestionInbox,
  {
    /** Waits for the first read, because an empty list would claim that nothing is open. */
    readonly state: Effect.Effect<QuestionInboxState>;
    readonly chief?:
      | Pick<
          NonNullable<Effect.Success<typeof ChiefQuestions.make>>,
          "answerCoordinator" | "receiveQuestion" | "resolve"
        >
      | undefined;
    /** Starts with the latest state; a slow reader gets only the newest of those it missed. */
    readonly changes: Stream.Stream<QuestionInboxState>;
    /** The ready entries `state` only counts, newest first. */
    readonly older: Effect.Effect<ReadonlyArray<ReadyToTryItem>>;
    /** Returns once a read that began after this call is in `state`. */
    readonly refresh: Effect.Effect<void>;
    readonly withChief?: (id: string) => boolean;
    /**
     * Takes where the reason for a refused typed yes is read from. Set after construction, because
     * the typed yes needs `refresh`.
     */
    readonly showRefusals: (
      lastRefusal: Effect.Effect<QuestionInboxState["lastRefusal"]>,
    ) => Effect.Effect<void>;
    readonly holds: (typeof SettlementHolds)["Service"];
  }
>()("t3/questions/QuestionInbox") {}

const LIST_INTERVAL = Duration.minutes(1);
const FOLDER_DEBOUNCE = Duration.millis(100);
const KEEP_LAST_GOOD_MS = Duration.toMillis(Duration.minutes(30));
/** dp applies a delayed answer only when it is called after `until`. */
const AFTER_PENDING_MS = 1_000;

// These follow the limits in the contract; a longer value would make the whole list unsendable.
const QUESTIONS_MAX = 200;
const LATER_MAX = 100;
const READY_MAX = 100;
const THREADS_MAX = 20;
const OPTIONS_MAX = 8;
const QUESTION_MAX_LENGTH = 2000;
const LABEL_MAX_LENGTH = 120;
const FACT_MAX_LENGTH = 500;
const QUOTE_MAX_LENGTH = 1000;

const STATUS_OF_READ = {
  ok: "ok",
  missing: "dp-missing",
  incompatible: "dp-too-old",
  failed: "failed",
} as const satisfies Record<DpJsonRead<unknown>["kind"], QuestionInboxStatus>;

const NOTHING_READ: QuestionInboxState = {
  status: "failed",
  asOf: null,
  chiefThreadId: null,
  questions: [],
  questionTotal: 0,
  parked: [],
  notCounted: { coordinator: 0, agents: 0 },
  ready: [],
  olderTotal: 0,
  lastRefusal: null,
};

type Titles = ReadonlyMap<string, string>;
type Progress = ReadonlyMap<string, QuestionAnswerProgress>;
type DecisionRef = NonNullable<QuestionInboxItem["decision"]>;
type LocateDecision = (decision: DecisionRef) => DecisionRef;
type Held = Effect.Success<QuestionInbox["Service"]["holds"]["read"]>;

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const decodeMessageId = Schema.decodeUnknownOption(MessageId);
const isOptionKey = Schema.is(TrimmedNonEmptyString);

const placesOf = (question: DpQuestion) => [
  ...new Set(question.places.flatMap((place) => Option.toArray(decodeThreadId(place)))),
];

const newestFirst = <A>(items: ReadonlyArray<A>, at: (item: A) => string) =>
  items.toSorted((left, right) => Date.parse(at(right)) - Date.parse(at(left)));

const normalizeText = (text: string) => text.replace(/\s+/g, " ").trim();

const label = (text: string) => truncate(text, LABEL_MAX_LENGTH);
const fact = (text: string) => truncate(text, FACT_MAX_LENGTH);

const whereAsked = (places: ReadonlyArray<ThreadId>, titles: Titles) => ({
  threads: places
    .flatMap((threadId) => {
      const title = titles.get(threadId);
      return title === undefined ? [] : [{ threadId, title }];
    })
    .slice(0, THREADS_MAX),
  threadCount: places.length,
});

const progressOf = (id: string, progress: Progress): QuestionInboxItem["progress"] => {
  const current = progress.get(id);
  if (current === undefined) return null;
  return {
    status: current.status,
    label: current.label === null ? null : label(current.label),
    detail: current.detail,
  };
};

const earlierOf = ({ earlier }: DpQuestion): QuestionInboxItem["earlier"] => {
  const threadId = decodeThreadId(earlier?.link?.threadId);
  const messageId = decodeMessageId(earlier?.link?.messageId);
  if (Option.isNone(threadId) || Option.isNone(messageId) || !earlier?.at) return null;
  return {
    quote: truncate(earlier.quote, QUOTE_MAX_LENGTH),
    threadId: threadId.value,
    messageId: messageId.value,
    at: earlier.at,
  };
};

const questionItem = (
  question: DpQuestion,
  titles: Titles,
  progress: Progress,
  workNames: Titles,
  locate: LocateDecision,
): QuestionInboxItem => {
  const { pending, open, fallback } = question;
  const plain = plainQuestion(question);
  const labelOf = (key: string) =>
    label(
      [...plain.options, ...question.options].find((option) => option.key === key)?.label ?? key,
    );
  return {
    id: question.id,
    source: "question",
    ...(question.decision === null ? {} : { decision: locate(question.decision) }),
    question: truncate(plain.question, QUESTION_MAX_LENGTH),
    initiative: question.initiative
      ? label(workNames.get(question.initiative) ?? workName(question.initiative))
      : null,
    ...(question.initiative ? { initiativeSlug: question.initiative } : {}),
    ...(plain.why === null ? {} : { why: fact(plain.why) }),
    ...(open === null || !/^https?:\/\//i.test(open.url)
      ? {}
      : {
          open: {
            url: open.url,
            ...(open.label === null ? {} : { label: label(open.label) }),
          },
        }),
    ...(fallback === null ? {} : { fallback: { label: labelOf(fallback.key), at: fallback.at } }),
    ...(question.waitsFor === null ? {} : { waitsFor: fact(question.waitsFor) }),
    ...(plain.agentNotes ? { agentNotes: true } : {}),
    options: plain.options
      .filter((option) => isOptionKey(option.key))
      .slice(0, OPTIONS_MAX)
      .map((option) => {
        const command = terminalOnlyAnswer(question, option.key);
        return {
          key: option.key,
          label: label(option.label),
          ...(option.shortLabel ? { shortLabel: label(option.shortLabel) } : {}),
          ...(option.effect ? { effect: fact(option.effect) } : {}),
          ...(command === null ? {} : { command }),
        };
      }),
    ...(question.decision === null ? {} : { final: true }),
    protected: question.protected !== null,
    estimateUsd: question.estimateUsd,
    raisedAt: question.raisedAt,
    ...(question.passedAt === null ? {} : { passedAt: question.passedAt }),
    endsAt: question.endsAt,
    parkedAt: question.parkedAt,
    ...whereAsked(placesOf(question), titles),
    earlier: earlierOf(question),
    changed: plain.changed === undefined ? question.changed : plain.changed,
    wouldPick: question.wouldPick,
    pending: pending === null ? null : { label: labelOf(pending.choice), until: pending.until },
    progress: progressOf(question.id, progress),
  };
};

const callItem = (
  call: CoordinatorCall,
  askedBy: ThreadId | null,
  titles: Titles,
  progress: Progress,
  locate: LocateDecision,
): QuestionInboxItem => {
  const id = `call:${call.id}`;
  return {
    id,
    source: "call",
    ...(call.dispatchDecision === null ? {} : { decision: locate(call.dispatchDecision) }),
    question: call.question,
    initiative: null,
    // Its other reasons say why not, which would read as what the answer does.
    options: call.options.map((option) =>
      option.key === call.recommended && call.why[0] !== undefined
        ? { ...option, effect: fact(call.why[0].text) }
        : option,
    ),
    // The coordinator acts on the answer at once.
    final: true,
    protected: false,
    estimateUsd: null,
    raisedAt: call.createdAt,
    endsAt: null,
    parkedAt: null,
    ...whereAsked(call.threadId === null ? [] : [call.threadId], titles),
    ...(askedBy === null ? {} : { askedBy }),
    earlier: null,
    changed: null,
    wouldPick: call.recommended,
    pending: null,
    progress: progressOf(id, progress),
  };
};

const accountItem = (ask: AccountAsk, titles: Titles, progress: Progress): QuestionInboxItem => {
  const id = `${ACCOUNT_ID_PREFIX}${ask.id}`;
  const accountName = truncate(ask.accountName, 100);
  return {
    id,
    source: "question",
    question: `Let “${truncate(ask.chatTitle, 80)}” use ${accountName}?`,
    initiative: null,
    options: [
      { key: "allow", label: "Allow" },
      { key: "no", label: "No" },
    ],
    final: true,
    cannotClose: true,
    accountAsk: { accountName, words: ask.words, limitUsd: ask.limitUsd },
    protected: false,
    estimateUsd: null,
    raisedAt: ask.createdAt,
    endsAt: null,
    parkedAt: null,
    ...whereAsked([ask.threadId], titles),
    earlier: null,
    changed: null,
    wouldPick: null,
    pending: null,
    progress: progressOf(id, progress),
  };
};

const orphanItem = (
  { record, slug }: OrphanDecisions.OrphanDecision,
  progress: Progress,
  workNames: Titles,
): QuestionInboxItem => {
  const id = OrphanDecisions.decisionItemId(record);
  return {
    id,
    source: "question",
    decision: { dir: record.dir, id: record.id },
    question: truncate(record.question, QUESTION_MAX_LENGTH),
    initiative: label(workNames.get(slug) ?? workName(slug)),
    initiativeSlug: slug,
    options: record.options
      .filter((option) => isOptionKey(option.key))
      .slice(0, OPTIONS_MAX)
      .map((option) => ({ key: option.key, label: label(option.label) })),
    final: true,
    cannotClose: true,
    protected: Boolean(record.protection),
    estimateUsd: null,
    raisedAt: record.raisedAt,
    endsAt: null,
    parkedAt: null,
    ...whereAsked([], new Map()),
    earlier: null,
    changed: null,
    wouldPick: record.recommended || null,
    pending: null,
    progress: progressOf(id, progress),
  };
};

/** `asOf` moves with every read, and nobody shows it while the reads work. */
const contentOf = ({ asOf: _, ...content }: QuestionInboxState) => content;

const changedHolds = (before: Held, after: Held) =>
  [
    ...new Set([
      ...before.withOpenQuestion,
      ...before.awaitingReady,
      ...after.withOpenQuestion,
      ...after.awaitingReady,
    ]),
  ].filter(
    (threadId) =>
      before.withOpenQuestion.has(threadId) !== after.withOpenQuestion.has(threadId) ||
      before.awaitingReady.has(threadId) !== after.awaitingReady.has(threadId),
  );

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService;
  const projections = yield* ProjectionStoreV2;
  const calls = yield* CoordinatorCalls;
  const chief = yield* ChiefQuestions.make;
  const chiefCards = Option.getOrUndefined(yield* Effect.serviceOption(ChiefCards));
  const chiefService = Option.getOrUndefined(yield* Effect.serviceOption(ChiefService));
  let routed: { readonly hidden: ReadonlySet<string> } = { hidden: new Set() };
  const coordinatorStore = yield* CoordinatorStore;
  const digest = yield* Digest.Digest;
  const registry = yield* CoordinatorRegistry;
  const answers = yield* QuestionAnswers;
  const readyToTry = yield* ReadyToTry;
  const accountAsks = Option.getOrUndefined(yield* Effect.serviceOption(AccountAsks));
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dpServices = (yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
  >()).pipe(
    Context.pick(
      FileSystem.FileSystem,
      Path.Path,
      ProcessRunner.ProcessRunner,
      HostProcess.Environment,
      HostProcess.HomeDirectory,
      HostProcess.Platform,
    ),
  );
  const initiativesRoot = yield* dispatchInitiativesRoot;
  const askStillNeeded = yield* StillNeeded.make;
  const readOrphanDecisions = yield* OrphanDecisions.make;
  let orphans: ReadonlyArray<OrphanDecisions.OrphanDecision> | undefined;
  const orphanReads = yield* Semaphore.make(1);
  const refreshOrphans = Effect.fnUntraced(function* () {
    const found = yield* readOrphanDecisions();
    if (found === undefined) return false;
    orphans = found;
    return true;
  }, orphanReads.withPermit);
  const openFolder = path.join(initiativesRoot, ".questions", "open");
  const watcher = yield* makeDirectoryWatcher({ debounce: FOLDER_DEBOUNCE });
  const pendingEnd = yield* FiberHandle.make<void>();

  const states = yield* PubSub.sliding<QuestionInboxState>({ capacity: 1, replay: 1 });
  const holdChanges = yield* PubSub.unbounded<ThreadId>();
  const firstRead = yield* Deferred.make<void>();
  const permit = yield* Semaphore.make(1);

  let status: QuestionInboxStatus = "failed";
  let loggedStatus: QuestionInboxStatus = "ok";
  let lastGood: {
    readonly questions: ReadonlyArray<DpQuestion>;
    readonly unreadable: number;
    readonly readAt: number;
  } | null = null;
  /** What dp last listed, and what it still lists but this server can no longer read. */
  let openInDp: ReadonlyArray<DpQuestion> = [];
  let latest: QuestionInboxState | null = null;
  /** Also keeps what was cleared since dp was read: without it an answered question looks open. */
  let laidProgress: Progress = new Map();
  let lastHeld: Held | null = null;

  /** Null when nothing is known: before a good read, or once the last one is too old to trust. */
  const knownRead = Effect.map(Clock.currentTimeMillis, (now) =>
    lastGood === null || (status !== "ok" && now - lastGood.readAt >= KEEP_LAST_GOOD_MS)
      ? null
      : lastGood,
  );
  const knownQuestions = Effect.map(knownRead, (read) => read?.questions ?? null);

  const readTitles = (threadIds: ReadonlyArray<ThreadId>) =>
    projections
      .getThreadTitles([...new Set(threadIds)])
      .pipe(Effect.map((titles): Titles => new Map(Object.entries(titles))));

  const workNames = new Map<string, string>();
  const readWorkNames = Effect.fnUntraced(function* (
    questions: ReadonlyArray<Pick<DpQuestion, "initiative">>,
  ) {
    for (const slug of new Set(questions.map(({ initiative }) => initiative))) {
      if (slug === null || workNames.has(slug) || !isInitiativeSlug(slug)) continue;
      const ledger = yield* fs
        .readFileString(path.join(initiativesRoot, slug, "ledger.jsonl"))
        .pipe(Effect.orElseSucceed(() => ""));
      const { title } = readLedgerActivity(ledger);
      if (title !== null) workNames.set(slug, title);
    }
  });

  // `calls.list` stops at 100, which would make the total too low.
  const waitingCards = coordinatorStore
    .listRecords({ kind: "call", status: "waits-for-you", limit: -1 })
    .pipe(Effect.map((records) => records.map((record) => record.body)));

  const splitReady = Effect.gen(function* () {
    const entries = yield* readyToTry.list;
    const titles = yield* readTitles(entries.map((entry) => entry.threadId));
    const existing = newestFirst(
      entries.filter((entry) => titles.has(entry.threadId) && entry.withdrawn === undefined),
      (entry) => entry.reportedAt,
    );
    const shown = new Set(existing.filter((entry) => entry.agedOutAt === null).slice(0, READY_MAX));
    return { shown: [...shown], older: existing.filter((entry) => !shown.has(entry)) };
  });

  const readyItems = Effect.fnUntraced(function* (entries: ReadonlyArray<StoredReady>) {
    const byThread = Map.groupBy(entries, (entry) => entry.threadId);
    const items = new Map<StoredReady, ReadyToTryItem>();
    const marks = yield* readyToTry.triedMarks(entries);
    for (const [threadId, ofThread] of byThread) {
      const thread = yield* projections.findThread(threadId);
      if (thread === null || thread.deletedAt !== null) continue;
      const unread = visibleThreadPullRequests(thread.pullRequests ?? []).flatMap((link) =>
        link.snapshot === null ? [link.url] : [],
      );
      for (const entry of ofThread) {
        const triedMark = marks.get(entry);
        items.set(entry, {
          ...entry,
          ...(triedMark === undefined ? {} : { triedMark }),
          threadTitle: thread.title,
          settled: thread.settledOverride === "settled",
          ...(unread.length === 0 ? {} : { unreadPullRequests: unread }),
        });
      }
    }
    return entries.flatMap((entry) => items.get(entry) ?? []);
  });

  let refusalRead: Effect.Effect<QuestionInboxState["lastRefusal"]> = Effect.succeed(null);

  const build = Effect.fn("QuestionInbox.build")(function* () {
    const known = yield* knownRead;
    const listed = known?.questions ?? [];
    const isLater = (question: DpQuestion) => plainQuestion(question).later;
    const all = listed.filter((question) => question.for === "person");
    const later = all.filter(isLater);
    const forPerson = all.filter(
      (question) => !isLater(question) && !routed.hidden.has(question.id),
    );
    const locate: LocateDecision = ({ dir, id }) => ({ dir: path.resolve(dir), id });
    const decisionKey = (decision: DecisionRef) => {
      const { dir, id } = locate(decision);
      return `${dir}\n${id}`;
    };
    const listedDecisions = new Set(
      all.flatMap((q) => (q.decision === null || isLater(q) ? [] : [decisionKey(q.decision)])),
    );
    const cards = (yield* waitingCards).filter(
      ({ id, dispatchDecision, waitsForChief }) =>
        !waitsForChief &&
        !chief?.pendingCalls.has(id) &&
        (dispatchDecision === null || !listedDecisions.has(decisionKey(dispatchDecision))),
    );
    // A recorded question or a card about the same decision already shows it, or speaks for it.
    const spokenFor = new Set([
      ...all.flatMap((q) => (q.decision === null ? [] : [decisionKey(q.decision)])),
      ...cards.flatMap(({ dispatchDecision }) =>
        dispatchDecision === null ? [] : [decisionKey(dispatchDecision)],
      ),
    ]);
    const unlisted = (orphans ?? []).filter(({ record }) => !spokenFor.has(decisionKey(record)));
    const coordinator = yield* registry.coordinatorThreadId;
    const { chiefThreadId } = yield* settings.getSettings;
    const localChief =
      chiefService && (yield* chiefService.current.pipe(Effect.orElseSucceed(() => null)));
    const openCards =
      chiefCards && localChief?.on
        ? (yield* chiefCards.open.pipe(Effect.orElseSucceed(() => []))).filter(
            (card) => card.status === "open" && !card.draft && card.options.length,
          )
        : [];
    laidProgress = new Map([...laidProgress, ...(yield* answers.progress)]);
    const progress = laidProgress;
    const { shown, older } = yield* splitReady;
    const ready = yield* readyItems(shown);
    const asks = accountAsks
      ? yield* accountAsks.open.pipe(
          Effect.catchDefect((defect) =>
            Effect.logWarning("Could not read the account questions", { defect }).pipe(
              Effect.as([]),
            ),
          ),
        )
      : [];

    // Time running out does not close a question, but a typed "yes" passes over it, so it is last.
    const open = [
      ...newestFirst(
        [
          ...forPerson.filter((question) => question.parkedAt === null),
          ...cards.map((call) => ({ call, raisedAt: call.createdAt })),
          ...openCards.map((card) => ({ card, raisedAt: card.askedAt })),
          ...unlisted.map((orphan) => ({ orphan, raisedAt: orphan.record.raisedAt })),
          ...asks.map((ask) => ({ ask, raisedAt: ask.createdAt })),
        ],
        questionReachedAt,
      ),
      ...newestFirst(
        forPerson.filter((question) => question.parkedAt !== null),
        questionReachedAt,
      ),
    ];
    const shownOpen = open.slice(0, QUESTIONS_MAX);
    const shownLater = newestFirst(later, questionReachedAt).slice(0, LATER_MAX);
    const titles = yield* readTitles(
      [...shownOpen, ...shownLater].flatMap((row) =>
        "card" in row || "orphan" in row
          ? []
          : "ask" in row
            ? row.ask.threadId
            : "call" in row
              ? (row.call.threadId ?? [])
              : placesOf(row),
      ),
    );
    yield* readWorkNames([
      ...shownOpen.flatMap<Pick<DpQuestion, "initiative">>((row) =>
        "call" in row || "card" in row || "ask" in row
          ? []
          : "orphan" in row
            ? [{ initiative: row.orphan.slug }]
            : [row],
      ),
      ...shownLater,
    ]);
    const countFor = (whom: DpQuestion["for"]) =>
      listed.filter((question) => question.for === whom).length;

    return {
      status,
      asOf: lastGood === null ? null : DateTime.formatIso(DateTime.makeUnsafe(lastGood.readAt)),
      chiefThreadId,
      questions: shownOpen.map((row) =>
        "card" in row
          ? ChiefQuestions.item(row.card, localChief?.threadId ?? null)
          : "call" in row
            ? callItem(row.call, coordinator, titles, progress, locate)
            : "orphan" in row
              ? orphanItem(row.orphan, progress, workNames)
              : "ask" in row
                ? accountItem(row.ask, titles, progress)
                : questionItem(row, titles, progress, workNames, locate),
      ),
      questionTotal: open.length,
      ...(known?.unreadable ? { unreadable: known.unreadable } : {}),
      parked: [],
      later: shownLater.map((question) =>
        questionItem(question, titles, progress, workNames, locate),
      ),
      notCounted: { coordinator: countFor("coordinator"), agents: countFor("agent") },
      ready,
      olderTotal: older.length,
      lastRefusal: yield* refusalRead,
    } satisfies QuestionInboxState;
  });

  const readHolds = Effect.gen(function* () {
    const overseen = yield* registry.overseenThreadIds;
    const questions = yield* knownQuestions;
    // Coordinated work waits until its questions are known; holding every thread would stop
    // ordinary settling wherever dp is missing.
    if (questions === null) {
      return { withOpenQuestion: new Set<ThreadId>(), awaitingReady: new Set(overseen) };
    }

    return {
      withOpenQuestion: new Set(
        questions.filter((question) => question.for === "person").flatMap(placesOf),
      ),
      awaitingReady: new Set<ThreadId>(),
    };
  });

  const announceHolds = Effect.gen(function* () {
    const held = yield* readHolds;
    const changed = lastHeld === null ? [] : changedHolds(lastHeld, held);
    lastHeld = held;
    yield* PubSub.publishAll(holdChanges, changed);
  });

  const update = permit.withPermits(1)(
    Effect.gen(function* () {
      yield* announceHolds;
      const next = yield* build();
      const isNew = latest === null || !Equal.equals(contentOf(latest), contentOf(next));
      latest = next;
      if (isNew) yield* PubSub.publish(states, next);
      return next;
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not build the list of questions", { reason: error._tag }).pipe(
          Effect.map(() => latest ?? NOTHING_READ),
        ),
      ),
    ),
  );

  // The key `detectAsks` gives the same text. The text kept beside it is cut at 500 characters.
  const threadKeyOf = (text: string) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(
      Effect.map((hash) => Hex.encode(hash).slice(0, 16)),
      Effect.orDie,
    );

  const dismissCopy = Effect.fn("QuestionInbox.dismissCopy")(function* (
    questionId: string,
    text: string,
    threadId: ThreadId,
  ) {
    const thread = yield* projections.findThread(threadId);
    if (thread === null || thread.deletedAt !== null) return;
    const key = yield* threadKeyOf(text);
    for (const asked of thread.openQuestions ?? []) {
      if (asked.key !== key) continue;
      const askedAt = DateTime.toEpochMillis(asked.firstAskedAt);
      yield* threads.dispatch({
        type: "thread.question.dismiss",
        commandId: CommandId.make(
          `server:question-closed:${questionId}:${threadId}:${asked.key}:${askedAt}`,
        ),
        threadId,
        questionKey: asked.key,
      });
    }
  });

  const dismissClosed = Effect.fnUntraced(function* (
    before: ReadonlyArray<DpQuestion>,
    after: ReadonlyArray<DpQuestion>,
  ) {
    const stillOpen = new Set(after.map((question) => question.id));
    const askKey = (text: string, threadId: ThreadId) => `${threadId}\n${text}`;
    // The same question can be raised again under a new id, and its copy must stay.
    const stillAsked = new Set(
      after.flatMap((question) =>
        placesOf(question).map((threadId) => askKey(normalizeText(question.question), threadId)),
      ),
    );
    for (const question of before) {
      if (stillOpen.has(question.id)) continue;
      const text = normalizeText(question.question);
      for (const threadId of placesOf(question)) {
        if (stillAsked.has(askKey(text, threadId))) continue;
        yield* dismissCopy(question.id, text, threadId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not dismiss a closed question in the thread that asked it", {
              questionId: question.id,
              threadId,
              reason: error._tag,
            }),
          ),
        );
      }
    }
  });

  const requests = yield* Queue.sliding<void>(1);
  let nextRead = Deferred.makeUnsafe<void>();
  /** Asks for a read that starts after now, and returns what completes with it. */
  const request = Effect.sync(() => {
    Queue.offerUnsafe(requests, undefined);
    return nextRead;
  });

  const wakeAfterPending = Effect.fnUntraced(function* (
    questions: ReadonlyArray<DpQuestion>,
    readStartedAt: number,
  ) {
    const now = yield* Clock.currentTimeMillis;
    // One that ended before this read began was dp's to apply; asking for it again would never stop.
    const next = Math.min(
      ...questions.flatMap(({ pending }) => {
        const callAt = pending === null ? 0 : Date.parse(pending.until) + AFTER_PENDING_MS;
        return callAt > readStartedAt ? [callAt] : [];
      }),
    );
    if (next === Infinity) return yield* FiberHandle.clear(pendingEnd);
    yield* FiberHandle.run(
      pendingEnd,
      Effect.sleep(Duration.millis(Math.max(0, next - now))).pipe(Effect.andThen(request)),
    );
  });

  const read = Effect.fn("QuestionInbox.read")(function* () {
    // Watching first, so a change made during the read is seen and leads to another.
    yield* watcher.watchWhenPresent(openFolder);
    const startedAt = yield* Clock.currentTimeMillis;
    const progressBefore = yield* answers.progress;
    const result = yield* listQuestions.pipe(Effect.provideContext(dpServices));
    const nextStatus = STATUS_OF_READ[result.kind];
    if (nextStatus !== "ok" && nextStatus !== loggedStatus) {
      yield* Effect.logWarning("Could not read dispatch's questions", {
        status: nextStatus,
        code: result.kind === "failed" ? result.code : null,
      });
    }
    loggedStatus = nextStatus;
    status = nextStatus;
    // After a failed read too: the timer that led to it is spent, and another answer may be pending.
    yield* wakeAfterPending(
      result.kind === "ok" ? result.value : (lastGood?.questions ?? []),
      startedAt,
    );
    if (chief) {
      routed = yield* waitingCards.pipe(
        Effect.flatMap((waiting) =>
          chief.sync(result.kind === "ok" ? result.value : null, waiting),
        ),
        Effect.orElseSucceed(() => ({ hidden: new Set<string>() })),
      );
    }
    yield* refreshOrphans();
    if (result.kind !== "ok") return yield* update;
    const before = openInDp;
    const readable = new Set(result.value.map((question) => question.id));
    // One without an id could be any question that is missing.
    const mayBeSkipped = (id: string) =>
      result.skipped.some((skipped) => skipped.id === id || skipped.id === null);
    openInDp = [
      ...result.value,
      ...before.filter(({ id }) => !readable.has(id) && mayBeSkipped(id)),
    ];
    const readAt = yield* Clock.currentTimeMillis;
    // Never while a state is being built, which would mix the old questions with the new progress.
    yield* permit.withPermits(1)(
      Effect.sync(() => {
        const unreadable = result.skipped.filter(({ forOthers }) => !forOthers).length;
        lastGood = { questions: result.value, unreadable, readAt };
        laidProgress = progressBefore;
      }),
    );
    yield* update;
    yield* dismissClosed(before, openInDp);
    yield* askStillNeeded(result.value).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not ask whether a question is still needed", {
          reason: error._tag,
        }),
      ),
    );
  });

  yield* forkParked(
    Effect.gen(function* () {
      yield* Queue.take(requests);
      const served = nextRead;
      nextRead = Deferred.makeUnsafe<void>();
      yield* read().pipe(
        Effect.catchDefect((defect) =>
          Effect.logError("Reading dispatch's questions stopped unexpectedly", { defect }),
        ),
        Effect.ensuring(
          Effect.andThen(
            Deferred.succeed(firstRead, undefined),
            Deferred.succeed(served, undefined),
          ),
        ),
      );
    }).pipe(Effect.forever),
  );
  // A state built before the first read ends would say that dp failed.
  const updateOnceRead = Effect.andThen(Deferred.await(firstRead), update);

  if (chief && chiefService) {
    yield* forkParked(
      chiefService.snapshot.pipe(
        Stream.map(
          ({ profile, chiefThreadId }) =>
            `${profile?.on ? chiefThreadId : null}:${profile?.triedFirst ?? true}`,
        ),
        Stream.changes,
        Stream.drop(1),
        Stream.runForEach(() => request),
        Effect.ignore({ log: true }),
      ),
    );
    yield* forkParked(
      Stream.merge(chief.changes, Stream.tick("1 minute")).pipe(
        Stream.runForEach(() => chief.deliverReplies),
      ),
    );
  }
  yield* forkParked(Stream.runForEach(watcher.changes, () => request));
  yield* forkParked(
    Stream.runForEach(answers.changes, () => Effect.andThen(request, updateOnceRead)),
  );
  const signal = <A, E>(stream: Stream.Stream<A, E>) => Stream.map(stream, () => undefined);
  yield* forkParked(
    Stream.mergeAll(
      [
        signal(calls.changes),
        ...(chiefCards ? [signal(chiefCards.changes)] : []),
        signal(readyToTry.changes),
        ...(accountAsks ? [signal(accountAsks.changes)] : []),
        settings.streamChanges.pipe(
          Stream.map((current) => current.chiefThreadId),
          Stream.changes,
          signal,
        ),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Stream.buffer({ capacity: 1, strategy: "sliding" }),
      Stream.runForEach(() => updateOnceRead),
    ),
  );
  yield* forkParked(
    registry.changes.pipe(
      Stream.filter((change) => change.kind === "record-changed"),
      Stream.buffer({ capacity: 1, strategy: "sliding" }),
      Stream.runForEach(() => permit.withPermits(1)(announceHolds)),
    ),
  );
  yield* forkParked(Effect.repeat(request, Schedule.spaced(LIST_INTERVAL)));
  yield* forkParked(
    Effect.gen(function* () {
      yield* Deferred.await(firstRead);
      if (orphans !== undefined) return;
      yield* Effect.sleep("1 second");
      if (orphans === undefined && (yield* refreshOrphans())) yield* update;
    }),
  );

  const showRefusals = Effect.fn("QuestionInbox.showRefusals")(function (
    lastRefusal: Effect.Effect<QuestionInboxState["lastRefusal"]>,
  ) {
    refusalRead = lastRefusal;
    return Effect.void;
  });

  return QuestionInbox.of({
    state: updateOnceRead,
    withChief: (id) => routed.hidden.has(id),
    chief,
    // A client's Retry is a new subscription: replaying the failure alone would change nothing.
    changes: Effect.suspend(() => (latest?.status === "failed" ? request : Effect.void)).pipe(
      Effect.as(Stream.fromPubSub(states)),
      Stream.unwrap,
    ),
    older: splitReady.pipe(
      Effect.flatMap(({ older }) => readyItems(older)),
      Effect.orDie,
      Effect.withSpan("QuestionInbox.older"),
    ),
    refresh: Effect.flatMap(request, Deferred.await),
    showRefusals,
    holds: {
      read: Effect.andThen(Deferred.await(firstRead), readHolds),
      changes: Stream.fromPubSub(holdChanges),
    },
  });
});

export const layer = Layer.effect(QuestionInbox, make);
