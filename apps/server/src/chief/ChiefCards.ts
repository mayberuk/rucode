import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ChiefCard,
  ChiefError,
  ChiefReadyToTryResult,
  type ChiefAnswerInput,
  type ChiefCardAnswer,
  type ChiefWorkRef,
} from "@t3tools/contracts/chief";
import { movedDeadline } from "@t3tools/shared/chief/cardTimes";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { CoordinatorGrant } from "../coordinator/CoordinatorGrant.ts";
import * as WakeScheduler from "../coordinator/WakeScheduler.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { bareVersion } from "../questions/installCheck.ts";
import * as ReadyToTry from "../questions/ReadyToTry.ts";
import { lastWrote, workKey, type WorkChange } from "./WorkState.ts";
import {
  ChiefCards,
  ChiefDirectory,
  ChiefRecords,
  ChiefService,
  type SettingProposal,
  WorkState,
  notAvailable,
} from "./services.ts";

export const unavailable = ChiefCards.of({
  ask: notAvailable,
  askSetting: notAvailable,
  claimSetting: notAvailable,
  unsettledSettings: Effect.succeed([]),
  settleSetting: notAvailable,
  confirm: notAvailable,
  withdraw: notAvailable,
  answer: notAvailable,
  changeAnswer: notAvailable,
  later: notAvailable,
  bringBack: notAvailable,
  acceptAlways: notAvailable,
  answerReady: notAvailable,
  draft: notAvailable,
  sendDraft: notAvailable,
  readyToTry: notAvailable,
  applyReady: notAvailable,
  answerCoordinator: notAvailable,
  receiveQuestion: notAvailable,
  receiveAnswer: notAvailable,
  open: Effect.succeed([]),
  changes: Stream.empty,
});

type Stored = CoordinatorStore.CoordinatorRecordBody<"chief-card">;
type Delivery = CoordinatorStore.CoordinatorRecordBody<"chief-delivery">;
type Input<K extends keyof ChiefCards["Service"]> = ChiefCards["Service"][K] extends (
  input: infer I,
) => unknown
  ? I
  : never;
const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const doubted = (card: Stored) => Boolean(card.confirmAsked || card.unreached?.length);
const toCard = ({
  fingerprints: _,
  settingChange: _change,
  goAhead: _goAhead,
  confirmAsked,
  unreached,
  ...card
}: Stored): ChiefCard =>
  active(card) && (confirmAsked || unreached?.length) ? { ...card, checking: true } : card;
const invalid = (detail: string) => new ChiefError({ reason: "invalid-card", detail });
const failure = (error: CoordinatorStore.CoordinatorStoreError | ChiefError) =>
  error._tag === "ChiefError"
    ? error
    : new ChiefError({ reason: "store-failed", detail: "Could not save Chief's question." });
const active = (card: ChiefCard) =>
  card.status === "open" || card.status === "later" || card.status === "hidden";
const deadline = (card: Stored) =>
  card.status === "later"
    ? card.laterUntil
    : card.status === "open" && !card.irreversible && !doubted(card)
      ? (card.otherwise?.at ?? null)
      : null;
const approvedSetting = (card: Stored) =>
  card.status === "answered" &&
  card.answer?.by === "person" &&
  card.answer.kind === "option" &&
  card.answer.optionKey === "yes"
    ? card.settingChange
    : null;
const validate = Schema.is(ChiefCard);
const decodeRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(ChiefError));
/** Chief acts on these ids. Markdown shows nothing for a link definition, so its chat does not. */
export const hiddenIds = (ids: ReadonlyArray<readonly [name: string, id: string]>) =>
  `\n\n${ids.map(([name, id]) => `[${name}]: <${id}>`).join("\n")}`;
const endsWithPunctuation = /[\p{Sentence_Terminal}…,;:][\p{Pe}\p{Pf}"']*$/u;
const joinNotes = (text: string, note: string) =>
  [text, note.trim()].filter(Boolean).join(endsWithPunctuation.test(text) ? " " : ", ");
const question = (card: ChiefCard, { before = "", after = "" }) =>
  [
    before,
    `From ${card.from} · ${card.short}`,
    card.text,
    card.why,
    ...card.options.map((o) => `${o.key}. ${o.label} (${o.means.reduce(joinNotes, "")})`),
    after,
  ]
    .filter(Boolean)
    .join("\n") +
  hiddenIds([
    ["chief-card", card.id],
    ...card.refs.map(
      (ref, index) =>
        [
          `chief-ref-${index + 1}`,
          `${ref.kind} ${ref.environmentId} ${ref.url ?? ref.id}`,
        ] as const,
    ),
  ]);
const answerText = (answer: ChiefAnswerInput["answer"]) =>
  answer.kind === "you-decide"
    ? "You decide"
    : [answer.optionKey, answer.text].filter(Boolean).join(" · ");
const namedAnswer = (card: ChiefCard, answer: ChiefAnswerInput["answer"]) =>
  answerText({
    ...answer,
    optionKey: card.options.find((o) => o.key === answer.optionKey)?.label ?? null,
  });

const make = Effect.gen(function* () {
  const context = yield* Effect.context<never>();
  const optional = <I, S>(key: Context.Key<I, S>) =>
    Option.getOrUndefined(Context.getOption(context, key));
  const store = optional(CoordinatorStore.CoordinatorStore);
  const records = optional(ChiefRecords);
  const work = optional(WorkState);
  const random = optional(SecureRandom.SecureRandom);
  if (!store || !records || !work || !random) return unavailable;
  const chief = optional(ChiefService);
  const directory = optional(ChiefDirectory);
  const grant = optional(CoordinatorGrant);
  const environment = optional(ServerEnvironment.ServerEnvironment);
  const peers = optional(PeerMcpClient.PeerMcpClient);
  const links = optional(PeerLinks.PeerLinks);
  const activeChief = Effect.gen(function* () {
    const local = directory && (yield* directory.here);
    if (!local || local.profile?.on === false) return yield* notAvailable();
    return local.thread.id;
  });
  const wake = optional(WakeScheduler.WakeDelivery);
  const projections = optional(ProjectionStore.ProjectionStoreV2);
  const ready = yield* ReadyToTry.ReadyToTry;
  const here = environment && (yield* environment.getEnvironmentId);
  const linked = (ref: ChiefWorkRef) => here !== undefined && ref.environmentId !== here;
  const watching = new Map<string, Stored>();
  // Cards from before a restart show as being checked until they are read again.
  const unchecked = new Set<string>();
  const updates = yield* Effect.acquireRelease(PubSub.unbounded<ChiefCard>(), PubSub.shutdown);
  const reschedule = yield* Queue.sliding<void>(1);
  const exclusive = (yield* Semaphore.make(1)).withPermits(1);

  const list = Effect.forEach(["open", "later", "hidden"] as const, (status) =>
    store.listRecords({ kind: "chief-card", status, limit: -1 }),
  ).pipe(
    Effect.map((rows) => rows.flat().map((row) => row.body)),
    Effect.mapError(failure),
  );
  const get = Effect.fn("ChiefCards.get")(function* (id: string) {
    const row = yield* store.getRecord("chief-card", id).pipe(Effect.mapError(failure));
    if (Option.isNone(row)) return yield* invalid("That question no longer exists.");
    return row.value.body;
  });

  const send = Effect.fn("ChiefCards.send")(function* (
    target: "chiefThreadId" | "coordinatorThreadId",
    text: string,
    key: string,
  ) {
    if (target === "chiefThreadId" && chief) return yield* chief.tell(text, key);
    const thread =
      target === "chiefThreadId"
        ? yield* activeChief
        : Option.getOrNull(yield* store.getSetting(target).pipe(Effect.mapError(failure)));
    if (!wake || !thread) return yield* notAvailable();
    yield* wake
      .deliver({ threadId: thread, messageId: MessageId.make(key), text, retryRejected: true })
      .pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Chief message failed", { reason: error._tag }),
        ),
        Effect.mapError(
          () =>
            new ChiefError({ reason: "delivery-failed", detail: "Could not send the message." }),
        ),
      );
  });
  const currentReady = Effect.fn("ChiefCards.currentReady")(function* (id: ThreadId) {
    return (yield* ready.list).find((item) => item.threadId === id && item.agedOutAt === null);
  });
  const readyFailure = () =>
    new ChiefError({ reason: "ready-failed", detail: "Could not update the work to try." });
  const putDelivery = Effect.fn("ChiefCards.putDelivery")(function* (
    id: string,
    body: Delivery,
    status: "pending" | "latest" = "pending",
  ) {
    const at = yield* now;
    yield* store
      .putRecord({
        kind: "chief-delivery",
        id,
        status,
        threadId: body.ready?.threadId ?? null,
        createdAt: at,
        updatedAt: at,
        body,
      })
      .pipe(Effect.mapError(failure));
  });
  const deliver = Effect.fn("ChiefCards.deliver")(function* (id: string, body: Delivery) {
    const chiefOnly = {
      text: body.text,
      ...(body.by === undefined ? {} : { by: body.by }),
    };
    if (body.ready?.works) {
      const current = yield* currentReady(body.ready.threadId);
      if (current?.reportedAt === body.ready.reportedAt && current.doneAt === null)
        yield* ready.markDone(current.threadId).pipe(Effect.mapError(readyFailure));
      // A retry after Undo must only deliver the message.
      yield* putDelivery(id, chiefOnly);
    }
    if (body.reminder) yield* records.comingUp.put(body.reminder);
    const coordinator = body.coordinator
      ? yield* Effect.result(send("coordinatorThreadId", body.coordinator, `chief-message:${id}`))
      : undefined;
    const actor = body.by === "time" || body.by === "chief" ? `by-${body.by}:` : "";
    const result = body.chiefSent
      ? undefined
      : yield* Effect.result(send("chiefThreadId", body.text, `chief-answer:${actor}${id}`));
    if (coordinator?._tag === "Failure") {
      if (result?._tag === "Success") yield* putDelivery(id, { ...body, chiefSent: true });
      return yield* coordinator.failure;
    }
    if (result?._tag === "Failure") {
      if (coordinator) yield* putDelivery(id, chiefOnly);
      return yield* result.failure;
    }
    yield* store.removeRecord("chief-delivery", id).pipe(Effect.mapError(failure));
  });
  const save = Effect.fn("ChiefCards.save")(function* (
    card: Stored,
    delivery?: Delivery,
    replies: readonly ChiefWorkRef[] = [],
  ) {
    const id = yield* random.uuidV4();
    yield* store
      .inTransaction(
        Effect.gen(function* () {
          yield* store.putRecord({
            kind: "chief-card",
            id: card.id,
            status: card.status,
            threadId: null,
            createdAt: card.askedAt,
            updatedAt: yield* now,
            body: card,
          });
          if (delivery) yield* putDelivery(id, delivery);
          if (card.answer) {
            for (const ref of replies) {
              yield* store.putRecord({
                kind: "question-reply",
                id: `${id}:${workKey(ref)}`,
                status: "pending",
                threadId: null,
                createdAt: card.answer.at,
                updatedAt: card.answer.at,
                body: {
                  ref,
                  checked: true,
                  answer: {
                    ...card.answer,
                    text:
                      card.options.find((o) => o.key === card.answer?.optionKey)?.tells?.text ??
                      card.answer.text,
                  },
                },
              });
            }
          }
        }),
      )
      .pipe(Effect.mapError(failure));
    if (active(card)) watching.set(card.id, card);
    else watching.delete(card.id);
    const result = toCard(card);
    yield* Queue.offer(reschedule, undefined);
    yield* PubSub.publish(updates, result);
    // Saved is taken: the pending delivery is retried, and failing here would ask the person again.
    if (delivery) yield* deliver(id, delivery).pipe(Effect.ignore({ log: true }));
    return result;
  });

  const checkRoom = Effect.fn("ChiefCards.checkRoom")(function* (card: ChiefCard) {
    const cards = yield* list;
    if (cards.length >= 5)
      return yield* new ChiefError({
        reason: "too-many",
        detail: "Five questions are already open. Withdraw one or decide it yourself.",
      });
    // One chat can hold several decisions, so sharing only a chat does not repeat a question.
    const mine = new Set(card.refs.map(workKey));
    const repeats = (other: ChiefCard) => {
      const shared = other.refs.filter((ref) => mine.has(workKey(ref)));
      return (
        shared.some(({ kind }) => kind !== "thread") ||
        ((shared.length > 0 || (!mine.size && !other.refs.length)) &&
          other.workspaceId === card.workspaceId &&
          other.text.trim() === card.text.trim())
      );
    };
    if (cards.some(repeats)) return yield* invalid("There is already a question about this work.");
  });
  const checkReplies = Effect.fn("ChiefCards.checkReplies")(function* (card: ChiefCard) {
    if (!card.options.some((option) => option.tells)) return;
    for (const ref of card.refs) {
      if (ref.kind !== "coordinator-call" && ref.kind !== "dispatch-question") continue;
      const source = Option.getOrNull(
        yield* store.getRecord("question-source", workKey(ref)).pipe(Effect.mapError(failure)),
      );
      if (!source || source.body.irreversible)
        return yield* invalid("Leave this decision to the person on the original question.");
      for (const option of card.options) {
        const original = source.body.options.find((other) => other.key === option.key);
        if (
          !original ||
          original.label !== option.label ||
          original.means.length !== option.means.length ||
          original.means.some((meaning, index) => meaning !== option.means[index])
        )
          return yield* invalid(
            "Use the original option keys, labels and meanings when forwarding an answer.",
          );
      }
    }
  });
  const create = Effect.fn("ChiefCards.create")(function* (
    input: Omit<Input<"ask">, "goAhead"> | Input<"draft">,
    proposal?: SettingProposal,
    goAhead?: Stored["goAhead"],
  ) {
    const card: ChiefCard = {
      ...("draft" in input
        ? {
            ...input,
            kind: "message" as const,
            text: input.draft.text,
            why: "",
            options: [],
            otherwise: null,
            askAgainAt: null,
            irreversible: false,
            always: null,
          }
        : { ...input, kind: input.kind ?? "question", draft: null }),
      askedAt: yield* now,
      id: yield* random.uuidV4(),
      status: "open",
      laterUntil: null,
      answer: null,
    };
    if (
      !validate(card) ||
      !card.text.trim() ||
      !card.short.trim() ||
      !card.from.trim() ||
      (card.draft && !card.draft.to.trim()) ||
      [card.askAgainAt, card.otherwise?.at, ...card.options.map((o) => o.remind?.at)].some(
        (at) => at != null && Option.isNone(DateTime.make(at)),
      )
    )
      return yield* invalid("Check the question, choices and deadline.");
    if (card.options.some((option) => !option.means.some((value) => value.trim())))
      return yield* invalid("Each option needs a meaning.");
    const keys = new Set(card.options.map((o) => o.key));
    if (
      keys.size !== card.options.length ||
      (card.otherwise && !keys.has(card.otherwise.optionKey))
    )
      return yield* invalid(
        "Choose a distinct key for each option and an existing automatic answer.",
      );
    yield* checkReplies(card);
    yield* checkRoom(card);
    const states = yield* work.read(card.refs);
    return yield* save({
      ...card,
      settingChange: proposal ? { ...proposal, claimed: false } : null,
      ...(goAhead === undefined ? {} : { goAhead }),
      fingerprints: states.map((s) => (s.known ? s.fingerprint : null)),
      unreached: card.refs
        .filter((ref, i) => linked(ref) && !states[i]?.known)
        .map((ref) => workKey(ref)),
      status: states.some((s) => s.known && s.ended) ? "overtaken" : "open",
    });
  }, exclusive);

  /**
   * Ends a card whose linked work ended, and marks one that may no longer stand. `source` is who is
   * acting: "confirm" clears the mark, and "answer" records nothing because the answer settles it.
   */
  const refresh = Effect.fn("ChiefCards.refresh")(function* (
    card: Stored,
    source?: "confirm" | "answer" | "time" | WorkChange,
  ) {
    if (!active(card) || !card.refs.length) return card;
    const change = typeof source === "object" ? source : undefined;
    const index = change ? card.refs.findIndex((ref) => workKey(ref) === workKey(change)) : -1;
    const observation = change?.observation;
    if (observation && (card.fingerprints?.[index] ?? null) !== observation.previous) return card;
    const states = observation
      ? [observation.state]
      : yield* work.read(change ? [change] : card.refs);
    let unclear = false;
    const unreached = new Set(card.unreached);
    const fingerprints = card.refs.map((ref, i) => {
      const state = change ? (i === index ? states[0] : undefined) : states[i];
      const previous = card.fingerprints?.[i] ?? null;
      if (!state) return previous;
      if (!state.known) {
        if (linked(ref)) unreached.add(workKey(ref));
        return previous;
      }
      unreached.delete(workKey(ref));
      if (ref.kind !== "thread") return previous ?? state.fingerprint;
      const latest = lastWrote(state.fingerprint);
      if (latest === null) return previous ?? state.fingerprint;
      const seen = lastWrote(previous);
      if (seen !== null && latest <= seen) return previous;
      // With no earlier reading at all, the card's own age says whether the message is new.
      if (seen !== null || (previous === null && latest > card.askedAt)) unclear = true;
      return state.fingerprint;
    });
    if (states.some((s) => s.known && s.ended)) {
      const next = { ...card, status: "overtaken" as const, laterUntil: null };
      yield* save(next);
      return next;
    }
    if (source === "time" && states.some((s) => !s.known && !linked(s.ref)))
      return yield* new ChiefError({
        reason: "work-unknown",
        detail: "The work could not be checked.",
      });
    if (source === "answer") return card;
    const next: Stored = {
      ...card,
      fingerprints,
      unreached: [...unreached],
      confirmAsked:
        source !== "confirm" && (unclear || card.confirmAsked === true || card.status === "hidden"),
      // Only an earlier version hid cards, as unclear ones, so a restored one comes back marked.
      status: card.status !== "hidden" ? card.status : card.laterUntil ? "later" : "open",
    };
    if (source === "confirm") return next;
    const tell = unclear && !card.confirmAsked;
    if (
      tell ||
      next.status !== card.status ||
      next.unreached?.join() !== (card.unreached ?? []).join() ||
      fingerprints.some((fp, i) => fp !== card.fingerprints?.[i])
    )
      yield* save(
        next,
        tell
          ? {
              by: source === "time" ? "time" : "chief",
              text: question(card, {
                before: "The work changed. Please confirm or withdraw this question.",
              }),
            }
          : undefined,
      );
    return next;
  });

  const answer = Effect.fn("ChiefCards.answer")(function* (
    card: Stored,
    input: ChiefAnswerInput["answer"],
    by: ChiefCardAnswer["by"],
  ) {
    if (card.answer) return toCard(card);
    if (card.status !== "open" && !(by === "person" && card.status === "later"))
      return yield* invalid("This question is no longer open.");
    const option = card.options.find((o) => o.key === input.optionKey);
    if (
      input.kind === "option"
        ? !option
        : input.optionKey !== null || (input.kind === "typed" && !input.text?.trim())
    )
      return yield* invalid("Choose an option or write an answer.");
    if (option?.tells) yield* checkReplies(card);
    const checked = yield* refresh(card, by === "time" ? "time" : "answer");
    // Nothing answers by itself while it is unclear whether the question still stands.
    if (checked.status === "overtaken" || (by === "time" && doubted(checked)))
      return toCard(checked);
    const at = yield* now;
    const next: Stored = {
      ...checked,
      answer: { ...input, by, at },
      status: by === "time" ? "acted" : "answered",
      laterUntil: null,
    };
    if (!validate(next)) return yield* invalid("Check your answer.");
    const message =
      card.draft ?? (option?.tells ? { to: option.tells.who, text: option.tells.text } : null);
    const replies = option?.tells
      ? card.refs.filter(
          (ref) =>
            ref.kind === "coordinator-call" ||
            ref.kind === "dispatch-question" ||
            (ref.kind === "thread" && ref.url?.startsWith("question:")),
        )
      : [];
    const coordinatorMessage = message && !replies.length ? message : null;
    const undeliverable =
      coordinatorMessage !== null &&
      (!wake ||
        !Option.getOrNull(
          yield* store.getSetting("coordinatorThreadId").pipe(Effect.mapError(failure)),
        ));
    // Nobody can press an automatic answer again, so it is kept and Chief hears what was not sent.
    if (undeliverable && by !== "time")
      return yield* new ChiefError({
        reason: "no-coordinator",
        detail: "Not sent. This computer has no coordinator to pass the message on.",
      });
    return yield* save(
      next,
      {
        by,
        text: question(card, {
          after: card.draft
            ? `Approved by the person to send to ${card.draft.to}. Delivery is not confirmed.`
            : `Answered by ${by} · ${namedAnswer(card, input)}${
                undeliverable
                  ? `\nThe message to ${coordinatorMessage.to} was not sent. This computer has no coordinator.`
                  : ""
              }`,
        }),
        ...(coordinatorMessage && !undeliverable
          ? { coordinator: `To ${coordinatorMessage.to}\n${coordinatorMessage.text}` }
          : {}),
        ...(option?.remind
          ? {
              reminder: {
                ...option.remind,
                id: yield* random.uuidV4(),
                kind: "reminder",
                cardId: card.id,
                workspaceId: card.workspaceId,
              },
            }
          : {}),
      },
      replies,
    );
  });

  const due = Effect.fn("ChiefCards.due")(function* (id: string) {
    const card = yield* get(id);
    const at = deadline(card);
    if (!at || Date.parse(at) > (yield* Clock.currentTimeMillis)) return;
    if (card.status === "later") {
      yield* save({ ...card, status: "open", laterUntil: null });
    } else if (card.status === "open" && !card.irreversible && card.otherwise) {
      yield* answer(
        card,
        { kind: "option", optionKey: card.otherwise.optionKey, text: null },
        "time",
      );
    }
  }, exclusive);

  const retry = Effect.gen(function* () {
    const pending = yield* store.listRecords({
      kind: "chief-delivery",
      status: "pending",
      limit: -1,
    });
    for (const item of pending.toReversed())
      yield* deliver(item.id, item.body).pipe(Effect.ignore({ log: true }));
  }).pipe(exclusive, Effect.ignore({ log: true }));
  const schedule = Effect.gen(function* () {
    const cards = yield* list;
    let next = Infinity;
    const time = yield* Clock.currentTimeMillis;
    for (const card of cards) {
      const at = deadline(card);
      if (!at) continue;
      const ms = Date.parse(at);
      if (ms <= time) {
        const result = yield* Effect.result(due(card.id));
        if (result._tag === "Failure") next = Math.min(next, time + 120000);
      } else next = Math.min(next, ms);
    }
    const pending = yield* store.listRecords({
      kind: "chief-delivery",
      status: "pending",
      limit: 1,
    });
    if (pending.length) next = Math.min(next, time + 30000);
    const changed = Queue.take(reschedule).pipe(Effect.as(true));
    if (!Number.isFinite(next)) return yield* changed;
    const delay = Math.max(0, Math.min(2147483647, next - (yield* Clock.currentTimeMillis)));
    return yield* changed.pipe(
      Effect.timeoutOrElse({ duration: delay, orElse: () => Effect.succeed(false) }),
    );
  }).pipe(
    Effect.catch(() => Effect.sleep("30 seconds").pipe(Effect.as(false))),
    Effect.flatMap((changed) => (changed ? Effect.void : retry)),
    Effect.forever,
  );

  const follow = Effect.fn("ChiefCards.follow")(
    function* (ref: WorkChange) {
      for (const card of watching.values()) {
        if (card.refs.some((other) => workKey(other) === workKey(ref)))
          yield* refresh(yield* get(card.id), ref);
      }
    },
    exclusive,
    Effect.ignore({ log: true }),
  );
  for (const card of yield* list.pipe(Effect.orDie)) {
    watching.set(card.id, card);
    if (card.refs.length) unchecked.add(card.id);
  }
  yield* Effect.forkScoped(Stream.runForEach(work.changes, follow), { startImmediately: true });
  yield* retry;
  const recheck = Effect.fn("ChiefCards.recheck")(
    function* (id: string) {
      yield* get(id).pipe(
        Effect.flatMap((card) => refresh(card)),
        Effect.ignore({ log: true }),
      );
      unchecked.delete(id);
      yield* PubSub.publish(updates, toCard(yield* get(id)));
    },
    Effect.ignore({ log: true }),
  );
  yield* Effect.forkScoped(
    exclusive(Effect.forEach([...unchecked], recheck, { concurrency: "unbounded", discard: true })),
  );
  yield* Effect.forkScoped(schedule, { startImmediately: true });

  const relay = Effect.fn("ChiefCards.relay")(function* (
    ref: ChiefWorkRef,
    input: ChiefAnswerInput["answer"],
  ) {
    const key = workKey(ref);
    const card = (yield* list).find((item) => item.refs.some((r) => workKey(r) === key));
    if (card && !card.draft) {
      yield* answer(card, input, "chief");
      return;
    }
    if (ref.kind !== "coordinator-call") return yield* invalid("No matching question.");
    yield* send(
      "coordinatorThreadId",
      `Answer for ${ref.id}\n${answerText(input)}`,
      `chief-call:${key}`,
    );
  }, exclusive);

  const checkTried = Effect.fnUntraced(function* (
    { threadId, tried }: Input<"applyReady">,
    environmentId: Input<"readyToTry">["environmentId"],
  ) {
    if (tried !== undefined && "notTried" in tried) return;
    const here = directory ? yield* directory.here.pipe(Effect.mapError(readyFailure)) : null;
    if (!here?.profile || here.profile.triedFirst === false) return;
    const refused = (detail: string) => new ChiefError({ reason: "ready-failed", detail });
    if (tried === undefined) {
      return yield* refused(
        "Have a fresh helper follow the same steps in the installed app, changing nothing of the person's (use a test chat); send tried if they worked, or tried.notTried saying why it can't.",
      );
    }
    if (tried.threadId === threadId || tried.threadId === here.thread.id) {
      return yield* refused(
        "tried.threadId must be the helper's chat, not yours or the one that built this.",
      );
    }
    // A helper or an install on a linked computer cannot be looked up from here.
    const isLinked =
      environmentId !== undefined &&
      (environment === undefined || environmentId !== (yield* environment.getEnvironmentId));
    if (isLinked) return;
    const installed = yield* ready.installedVersion(tried.product);
    const named = bareVersion(tried.version);
    if (installed !== null && installed !== named) {
      return yield* refused(
        `tried.version is ${named}, but ${installed} is installed on this computer: try it there again, or send tried.notTried.`,
      );
    }
    if (!projections) return;
    const helper = yield* projections
      .findThread(tried.threadId)
      .pipe(Effect.mapError(readyFailure));
    if (helper === null || helper.deletedAt !== null) {
      return yield* refused("No chat has that tried.threadId.");
    }
  });
  const applyReady = Effect.fn("ChiefCards.applyReady")(function* ({
    threadId,
    installedOn,
    ...input
  }: Input<"applyReady">) {
    yield* ready
      .report(threadId, { ...input, installedOn: installedOn ?? [] })
      .pipe(
        Effect.mapError((error) =>
          error.detail === undefined
            ? readyFailure()
            : new ChiefError({ reason: "ready-failed", detail: error.detail }),
        ),
      );
    const entry = yield* currentReady(threadId);
    if (!entry) return yield* readyFailure();
    const thread = projections
      ? yield* projections.findThread(threadId).pipe(Effect.mapError(readyFailure))
      : null;
    return {
      item: {
        ...entry,
        threadTitle: thread?.title ?? input.name,
        settled: thread?.settledOverride === "settled",
      },
    };
  }, exclusive);

  return ChiefCards.of({
    ask: Effect.fn("ChiefCards.ask")(function* ({ goAhead, ...input }: Input<"ask">) {
      if (goAhead && !input.options.some((option) => option.key === goAhead.optionKey)) {
        return yield* invalid("goAhead must name one of the options.");
      }
      const chiefHere = directory ? yield* directory.here : null;
      if (
        (chiefHere?.profile?.birdsEye ?? true) &&
        !input.refs.some((ref) => ref.kind === "thread")
      )
        return yield* invalid(
          "Link the chat the person should open: add it to refs as a thread. A question about no chat belongs in your own message.",
        );
      if (!goAhead) return yield* create(input);
      const verdict =
        grant && chiefHere
          ? yield* grant
              .check({ kind: "thread", threadId: chiefHere.thread.id }, goAhead.request, false)
              .pipe(
                Effect.timeout("5 seconds"),
                Effect.catchCause(() => Effect.succeed(null)),
              )
          : null;
      const reason = input.irreversible
        ? "irreversible"
        : verdict?.allowed
          ? null
          : (verdict?.reason ?? "unreadable");
      return yield* create(input, undefined, {
        ...goAhead,
        allowed: reason === null,
        entryId: verdict?.entryId ?? null,
        reason,
      });
    }),
    draft: Effect.fn("ChiefCards.draft")((input: Input<"draft">) => create(input)),
    askSetting: create,
    claimSetting: Effect.fn("ChiefCards.claimSetting")(function* (
      cardId: string,
      answeredAt: string,
    ) {
      const row = yield* store.getRecord("chief-card", cardId).pipe(Effect.mapError(failure));
      if (Option.isNone(row)) return null;
      const card = row.value.body;
      const proposal = approvedSetting(card);
      if (!proposal || proposal.claimed || card.answer?.at !== answeredAt) return null;
      // Seal the answer before releasing the card lock so Change answer can't race the write.
      yield* store
        .putRecord({
          ...row.value,
          updatedAt: yield* now,
          body: { ...card, settingChange: { ...proposal, claimed: true, settled: false } },
        })
        .pipe(Effect.mapError(failure));
      return { card: toCard(card), proposal };
    }, exclusive),
    unsettledSettings: store
      .listRecords({ kind: "chief-card", status: "answered", limit: -1 })
      .pipe(
        Effect.map((rows) =>
          rows.flatMap(({ body }) => {
            const proposal = approvedSetting(body);
            return proposal && (!proposal.claimed || proposal.settled === false)
              ? [{ card: toCard(body), proposal, claimed: proposal.claimed }]
              : [];
          }),
        ),
        Effect.mapError(failure),
      ),
    settleSetting: Effect.fn("ChiefCards.settleSetting")(function* (cardId: string) {
      const row = yield* store.getRecord("chief-card", cardId).pipe(Effect.mapError(failure));
      if (Option.isNone(row) || !row.value.body.settingChange) return;
      const { body } = row.value;
      yield* store
        .putRecord({
          ...row.value,
          updatedAt: yield* now,
          body: { ...body, settingChange: { ...row.value.body.settingChange, settled: true } },
        })
        .pipe(Effect.mapError(failure));
    }, exclusive),
    open: list.pipe(
      Effect.map((cards) =>
        cards
          .filter((card) => card.status !== "hidden")
          .map((card) =>
            unchecked.has(card.id) ? { ...toCard(card), checking: true } : toCard(card),
          ),
      ),
    ),
    changes: Stream.fromPubSub(updates),
    answer: Effect.fn("ChiefCards.answerPerson")(function* ({
      cardId,
      answer: input,
    }: ChiefAnswerInput) {
      const card = yield* get(cardId);
      if (card.draft) return yield* invalid("Send the draft to approve it.");
      return yield* answer(card, input, "person");
    }, exclusive),
    sendDraft: Effect.fn("ChiefCards.sendDraft")(function* ({ cardId }: Input<"sendDraft">) {
      const card = yield* get(cardId);
      if (!card.draft) return yield* invalid("This is not a draft.");
      return yield* answer(
        card,
        { kind: "typed", text: card.draft.text, optionKey: null },
        "person",
      );
    }, exclusive),
    changeAnswer: Effect.fn("ChiefCards.changeAnswer")(function* ({
      cardId,
    }: Input<"changeAnswer">) {
      const card = yield* get(cardId);
      if (card.irreversible)
        return yield* new ChiefError({ reason: "cannot-undo", detail: "This can't be undone." });
      if (card.settingChange?.claimed)
        return yield* invalid("Use Undo on the settings change, or change it in Settings.");
      if (!card.answer || card.draft || (card.status !== "answered" && card.status !== "acted"))
        return yield* invalid("There is no answer to change.");
      yield* checkRoom(card);
      const checked = yield* refresh({ ...card, status: "open" }, "confirm");
      if (checked.status === "overtaken") return toCard(checked);
      return yield* save(
        {
          ...checked,
          status: "open",
          answer: null,
          otherwise: null,
          askAgainAt: card.askAgainAt ?? (yield* now),
        },
        {
          text: question(card, {
            before: `The person reopened this question. Previous answer by ${card.answer.by} · ${namedAnswer(card, card.answer)}`,
          }),
        },
      );
    }, exclusive),
    confirm: Effect.fn("ChiefCards.confirm")(function* ({ cardId }: Input<"confirm">) {
      const card = yield* get(cardId);
      if (card.status !== "hidden" && !(active(card) && doubted(card)))
        return yield* invalid("This question is not awaiting confirmation.");
      const updated = yield* refresh(card, "confirm");
      if (updated.status === "overtaken") return toCard(updated);
      return yield* save(updated);
    }, exclusive),
    withdraw: Effect.fn("ChiefCards.withdraw")(function* ({ cardId, why }: Input<"withdraw">) {
      const card = yield* get(cardId);
      if (!active(card) || !why.trim())
        return yield* invalid("An open question and a reason are required.");
      return yield* save({ ...card, status: "withdrawn", laterUntil: null, why });
    }, exclusive),
    later: Effect.fn("ChiefCards.later")(function* ({ cardId, until }: Input<"later">) {
      const card = yield* get(cardId);
      if (
        card.status !== "open" ||
        Option.isNone(DateTime.make(until)) ||
        Date.parse(until) <= (yield* Clock.currentTimeMillis)
      )
        return yield* invalid("Choose a future time for an open question.");
      const move = (at: string) =>
        movedDeadline({
          deadline: at,
          until,
          timeZone: DateTime.zoneToString(DateTime.zoneMakeLocal()),
        });
      return yield* save({
        ...card,
        status: "later",
        laterUntil: until,
        otherwise: card.otherwise && { ...card.otherwise, at: move(card.otherwise.at) },
        askAgainAt: card.askAgainAt && move(card.askAgainAt),
      });
    }, exclusive),
    bringBack: Effect.fn("ChiefCards.bringBack")(function* ({ cardId }: Input<"bringBack">) {
      const card = yield* get(cardId);
      if (card.status !== "later") return yield* invalid("This question is not set aside.");
      return yield* save({ ...card, status: "open", laterUntil: null });
    }, exclusive),
    acceptAlways: Effect.fn("ChiefCards.acceptAlways")(function* ({
      cardId,
    }: Input<"acceptAlways">) {
      const card = yield* get(cardId);
      if (!card.always || card.irreversible || !card.answer)
        return yield* invalid("There is no standing offer for this question.");
      return yield* records.memories.put({
        workspaceId: card.workspaceId,
        text: card.always.remember,
        always: true,
      });
    }, exclusive),
    readyToTry: Effect.fn("ChiefCards.readyToTry")(function* ({
      environmentId,
      ...input
    }: Input<"readyToTry">) {
      yield* checkTried(input, environmentId);
      if (environmentId === undefined) return yield* applyReady(input);
      if (!environment) return yield* notAvailable();
      if (environmentId === (yield* environment.getEnvironmentId)) return yield* applyReady(input);
      if (!peers || links?.disabled !== undefined) return yield* notAvailable();
      const send = (sent: typeof input) =>
        peers.call({
          environmentId,
          tool: "chief_apply_ready",
          arguments: sent,
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: ChiefReadyToTryResult,
        });
      const { tried: _, ...withoutTried } = input;
      return yield* send(input).pipe(
        // An older RuCode refuses the argument before it does anything.
        Effect.catchIf(
          ({ message }) =>
            /^Invalid parameters for tool '[^']*': Unknown argument "tried"/.test(message),
          () => send(withoutTried),
        ),
        Effect.mapError((error) => {
          if (
            error.code === "invalid_request" &&
            error.message === "Tool 'chief_apply_ready' not found"
          ) {
            return new ChiefError({
              reason: "linked-failed",
              detail: "That computer needs the RuCode update before its work can be shown here.",
            });
          }
          return Option.getOrElse(
            decodeRefusal(error.message),
            () =>
              new ChiefError({ reason: "linked-failed", detail: error.message.slice(0, 2_000) }),
          );
        }),
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.fail(
              new ChiefError({
                reason: "linked-failed",
                detail: "That computer did not answer. Check its work to try before trying again.",
              }),
            ),
        }),
      );
    }),
    applyReady,
    answerReady: Effect.fn("ChiefCards.answerReady")(function* ({
      threadId,
      works,
      text,
    }: Input<"answerReady">) {
      const entry = yield* currentReady(threadId);
      if (!entry) return yield* readyFailure();
      if (entry.doneAt !== null) return;
      const report = `ready:${threadId}:${entry.reportedAt}`;
      const body = {
        ready: { threadId, reportedAt: entry.reportedAt, works },
        text: `${entry.what ?? "Work to try"}\n${works ? "It works" : "It doesn't work"}${text ? "\n" + text : ""}${hiddenIds([["chief-thread", threadId]])}`,
      };
      const previous = Option.getOrNull(
        yield* store.getRecord("chief-delivery", report).pipe(Effect.mapError(failure)),
      );
      if (!works && previous?.body.ready?.works === false && previous.body.text === body.text)
        return;
      const id = yield* random.uuidV4();
      yield* store
        .inTransaction(
          putDelivery(report, body, "latest").pipe(Effect.andThen(putDelivery(id, body))),
        )
        .pipe(Effect.mapError(failure));
      yield* Queue.offer(reschedule, undefined);
      yield* deliver(id, body);
    }, exclusive),
    answerCoordinator: Effect.fn("ChiefCards.answerCoordinator")(({ ref, answer }) =>
      relay(ref, answer),
    ),
    receiveAnswer: Effect.fn("ChiefCards.receiveAnswer")(({ ref, answer }) => relay(ref, answer)),
    receiveQuestion: Effect.fn("ChiefCards.receiveQuestion")(function* ({ ref, ...input }) {
      yield* activeChief;
      yield* create({
        ...input,
        refs: [ref],
        short: input.text.slice(0, 60),
        workspaceId: null,
        otherwise: null,
        always: null,
        askAgainAt: DateTime.formatIso(DateTime.addDuration(yield* DateTime.now, "1 day")),
      });
    }),
  });
});

export const layer = Layer.effect(ChiefCards, make);
