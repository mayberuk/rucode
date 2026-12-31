// oxlint-disable effecttsgo/node-builtin-import -- Ids are minted with node:crypto's synchronous randomUUID.
import type { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefCardAnswer } from "@t3tools/contracts/chief";
import {
  CoordinatorCallId,
  CoordinatorError,
  type CompleteCallParameters,
  type CallDecision,
  type RaiseCallParameters,
  type RaiseCallResult,
  type CallStatus,
  type CallSummary,
  type CoordinatorCall,
} from "@t3tools/contracts/coordinator";
import { lintCallCard } from "@t3tools/shared/coordinator";
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import {
  CoordinatorGrant,
  nowIso,
  startOfLocalDay,
  storeFailed,
  truncate,
  type GrantCaller,
} from "./CoordinatorGrant.ts";

// `CoordinatorCall.question`'s own limit.
const QUESTION_MAX_LENGTH = 280;

/** What the wake rules and the panel react to. */
export type CallChange =
  | {
      readonly kind: "decision-opened";
      readonly callId: CoordinatorCallId;
      readonly threadId: ThreadId | null;
      readonly question: string;
    }
  | {
      readonly kind: "person-acted-on-call";
      readonly callId: CoordinatorCallId;
      readonly threadId: ThreadId | null;
      readonly action: "approve" | "reverse" | "ask-why";
    }
  | { readonly kind: "call-changed"; readonly callId: CoordinatorCallId };

type CompleteCall =
  | Omit<Extract<CompleteCallParameters, { done: string }>, "callId">
  | { readonly answerWhy: string };

interface CallListFilter {
  readonly status?: CallStatus;
  readonly before?: IsoDateTime;
  readonly limit: number;
}

export class CoordinatorCalls extends Context.Service<
  CoordinatorCalls,
  {
    readonly raise: (
      caller: GrantCaller,
      draft: RaiseCallParameters,
    ) => Effect.Effect<RaiseCallResult, CoordinatorError>;
    readonly routeQuestions: (
      send: (call: CoordinatorCall) => Effect.Effect<CoordinatorCall>,
    ) => void;
    readonly setWaitingForChief: (
      id: CoordinatorCallId,
      waiting: boolean,
    ) => Effect.Effect<CoordinatorCall, CoordinatorError>;
    readonly answerFromChief: (
      id: CoordinatorCallId,
      answer: ChiefCardAnswer,
    ) => Effect.Effect<CoordinatorCall, CoordinatorError>;
    /** Person only. */
    readonly decide: (
      caller: GrantCaller,
      callId: CoordinatorCallId,
      decision: CallDecision,
    ) => Effect.Effect<CoordinatorCall, CoordinatorError>;
    /** Person only. */
    readonly askWhy: (
      caller: GrantCaller,
      callId: CoordinatorCallId,
      question: string,
    ) => Effect.Effect<CoordinatorCall, CoordinatorError>;
    readonly complete: (
      callId: CoordinatorCallId,
      input: CompleteCall,
    ) => Effect.Effect<CoordinatorCall, CoordinatorError>;
    readonly list: (
      filter: CallListFilter,
    ) => Effect.Effect<ReadonlyArray<CoordinatorCall>, CoordinatorError>;
    /** Waits-for-you first, then to-review, newest first within each. */
    readonly open: Effect.Effect<ReadonlyArray<CoordinatorCall>, CoordinatorError>;
    /** Calls decided or superseded today, newest first. */
    readonly reviewedToday: Effect.Effect<ReadonlyArray<CallSummary>, CoordinatorError>;
    readonly implementationToday: Effect.Effect<ReadonlyArray<CallSummary>, CoordinatorError>;
    /** Marks waiting calls linked to a dispatch decision that was answered elsewhere. */
    readonly supersedeForDecision: (
      dir: string,
      decisionId: string,
      choice: string | null,
    ) => Effect.Effect<ReadonlyArray<CoordinatorCall>, CoordinatorError>;
    readonly changes: Stream.Stream<CallChange>;
  }
>()("t3/coordinator/CoordinatorCalls") {}

const OPEN_LIMIT = 50;
const SCAN_LIMIT = 500;
const UNDOABLE: ReadonlyArray<CallStatus> = ["approved", "declined", "kept", "reversed"];
const REVIEWED_STATUSES: ReadonlyArray<CallStatus> = [...UNDOABLE, "superseded"];
const NOTE_MAX = 280;

const normalizeQuestion = (question: string) =>
  question.toLowerCase().replace(/\p{P}/gu, "").replace(/\s+/g, " ").trim();

const refused = (detail: string) =>
  new CoordinatorError({ reason: "call_transition_refused", detail });

export const superseded = (call: CoordinatorCall, now: IsoDateTime): CoordinatorCall => ({
  ...call,
  status: "superseded",
  ...(call.waitsForChief ? { waitsForChief: false } : {}),
  previousStatus: call.status,
  reviewedAt: now,
});

const make = Effect.gen(function* () {
  const store = yield* CoordinatorStore.CoordinatorStore;
  const grant = yield* CoordinatorGrant;
  const changes = yield* PubSub.unbounded<CallChange>();
  const emit = (change: CallChange) => PubSub.publish(changes, change).pipe(Effect.asVoid);

  const requirePerson = (caller: GrantCaller) =>
    caller.kind === "person"
      ? Effect.void
      : Effect.fail(
          new CoordinatorError({
            reason: "grant_refused",
            detail: "only the person decides calls",
          }),
        );

  const save = (call: CoordinatorCall, createdAt: IsoDateTime, updatedAt: IsoDateTime) =>
    store
      .putRecord({
        kind: "call",
        id: call.id,
        status: call.status,
        threadId: call.threadId,
        createdAt,
        updatedAt,
        body: call,
      })
      .pipe(Effect.mapError(storeFailed));

  const load = Effect.fn("CoordinatorCalls.load")(function* (callId: CoordinatorCallId) {
    const found = yield* store.getRecord("call", callId).pipe(Effect.mapError(storeFailed));
    if (Option.isNone(found)) {
      return yield* new CoordinatorError({ reason: "not_found", detail: `no call ${callId}` });
    }
    return found.value;
  });

  const listBy = (input: Omit<Parameters<typeof store.listRecords>[0], "kind">) =>
    store.listRecords({ ...input, kind: "call" }).pipe(
      Effect.map((records) => records.map((record) => record.body)),
      Effect.mapError(storeFailed),
    );

  /** Runs `step` on the stored call inside one transaction so two decisions cannot interleave. */
  const modify = (
    callId: CoordinatorCallId,
    step: (
      call: CoordinatorCall,
      now: IsoDateTime,
    ) => Effect.Effect<CoordinatorCall, CoordinatorError>,
  ) =>
    store
      .inTransaction(
        Effect.gen(function* () {
          const record = yield* load(callId);
          const now = yield* nowIso;
          const next = yield* step(record.body, now);
          yield* save(next, record.createdAt, now);
          return next;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "CoordinatorError" ? error : storeFailed(error),
        ),
      );

  const findOpen = Effect.fn("CoordinatorCalls.findOpen")(function* (
    draft: RaiseCallParameters & Pick<CoordinatorCall, "environmentId">,
    status: "waits-for-you" | "to-review",
  ) {
    const question = normalizeQuestion(draft.question);
    const candidates = yield* listBy({
      status,
      ...(draft.threadId === null ? {} : { threadId: draft.threadId }),
      limit: Number.MAX_SAFE_INTEGER,
    });
    return (
      candidates.find(
        (call) =>
          call.class === "direction" &&
          call.threadId === draft.threadId &&
          call.environmentId === draft.environmentId &&
          call.dispatchDecision?.dir === draft.dispatchDecision?.dir &&
          call.dispatchDecision?.id === draft.dispatchDecision?.id &&
          normalizeQuestion(call.question) === question,
      ) ?? null
    );
  });

  let route = (call: CoordinatorCall) => Effect.succeed(call);
  const setWaitingForChief = Effect.fn("CoordinatorCalls.setWaitingForChief")(function* (
    id: CoordinatorCallId,
    waiting: boolean,
  ) {
    const call = yield* modify(id, (current) =>
      Effect.succeed(
        current.status === "waits-for-you" ? { ...current, waitsForChief: waiting } : current,
      ),
    );
    yield* emit({ kind: "call-changed", callId: id });
    return call;
  });

  const answerFromChief = Effect.fn("CoordinatorCalls.answerFromChief")(function* (
    id: CoordinatorCallId,
    answer: ChiefCardAnswer,
  ) {
    const call = yield* modify(id, (current, now) => {
      if (current.dispatchDecision || !current.reverse.reversible)
        return Effect.fail(refused("Only the person can decide this on the original call."));
      if (current.status !== "waits-for-you" || !current.waitsForChief) {
        return Effect.fail(refused("This question is no longer with Chief."));
      }
      if (
        answer.kind === "option" &&
        !current.options.some((option) => option.key === answer.optionKey)
      ) {
        return Effect.fail(refused("Choose an option of this call."));
      }
      return Effect.succeed({
        ...current,
        waitsForChief: false,
        status: "approved" as const,
        previousStatus: current.status,
        chosen: answer.optionKey,
        reviewedAt: now,
        answeredIn: "chat" as const,
        ...(answer.text?.trim() ? { note: truncate(answer.text, NOTE_MAX) } : {}),
      });
    });
    yield* emit({ kind: "call-changed", callId: id });
    return call;
  });

  const raise = Effect.fn("CoordinatorCalls.raise")(function* (
    caller: GrantCaller,
    draft: RaiseCallParameters,
  ) {
    if (
      draft.class === "direction" &&
      draft.grantRequest == null &&
      !draft.outsideGrantReason?.trim()
    ) {
      return yield* new CoordinatorError({
        reason: "call_card_invalid",
        detail: "Name the grant action this needs, or give outsideGrantReason",
      });
    }
    const issues = lintCallCard(draft);
    if (issues.length > 0) {
      return yield* new CoordinatorError({
        reason: "call_card_invalid",
        detail: truncate(
          issues.map(({ field, problem }) => `${field}: ${problem}`).join("\n"),
          1000,
        ),
      });
    }
    const request = draft.class === "direction" ? draft.grantRequest : null;
    // Another environment is asked first: the transaction holds the database's write lock.
    const reading =
      request == null ? undefined : yield* grant.readNamedEnvironment(caller, request);
    // A card about another environment says which, and only merges with one about the same.
    const other = reading === undefined || reading.state === "self" ? undefined : reading;
    const named =
      other === undefined
        ? ""
        : ` (restarts ${truncate(other.label?.replace(/\s+/g, " ") ?? "environment", 60)}: ${other.environmentId})`;
    const room = QUESTION_MAX_LENGTH - named.length;
    if (draft.question.length > room) {
      return yield* new CoordinatorError({
        reason: "call_card_invalid",
        detail: `question: too-long; keep it to ${room} characters so the card can name the environment`,
      });
    }
    const card = {
      ...draft,
      question: `${draft.question}${named}`,
      ...(other === undefined ? {} : { environmentId: other.environmentId }),
    };
    const result = yield* store
      .inTransaction(
        Effect.gen(function* () {
          const now = yield* nowIso;
          const review = request == null ? null : yield* findOpen(card, "to-review");
          const verdict =
            request == null ? null : yield* grant.check(caller, request, review === null, reading);
          const status: CallStatus =
            draft.class === "implementation"
              ? "logged"
              : verdict?.allowed
                ? "to-review"
                : "waits-for-you";
          const found = status === "waits-for-you" ? yield* findOpen(card, status) : review;
          if (found !== null) {
            const repeats = (found.repeats ?? 1) + 1;
            const call = { ...found, repeats };
            yield* save(call, call.createdAt, now);
            return {
              call,
              merged: true,
              repeats,
              mayAct: false,
            };
          }
          const call: CoordinatorCall = {
            id: CoordinatorCallId.make(`call_${NodeCrypto.randomUUID()}`),
            createdAt: now,
            threadId: draft.threadId,
            class: draft.class,
            status,
            question: card.question,
            ...(card.environmentId === undefined ? {} : { environmentId: card.environmentId }),
            options: draft.options,
            recommended: draft.recommended,
            chosen: status === "waits-for-you" ? null : (draft.chosen ?? draft.recommended),
            why: draft.why,
            rejected: draft.rejected,
            reverse: draft.reverse,
            evidence: draft.evidence,
            evidenceNote: draft.evidenceNote,
            grantEntryId: verdict?.entryId ?? null,
            outsideGrant: status === "waits-for-you",
            repeats: 1,
            comparison: draft.comparison,
            actedAt: status === "waits-for-you" ? null : now,
            reviewedAt: null,
            previousStatus: null,
            askWhy: [],
            dispatchDecision: draft.dispatchDecision,
            helperThreadId: null,
          };
          yield* save(call, now, now);
          return { call, mayAct: status !== "waits-for-you", merged: false, repeats: 1 };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "CoordinatorError" ? error : storeFailed(error),
        ),
      );
    const { merged } = result;
    let { call } = result;
    if (!merged && call.status === "waits-for-you") {
      call = yield* route(call);
      if (call.waitsForChief) return { ...result, call };
    }
    yield* emit(
      !merged && call.status !== "logged"
        ? {
            kind: "decision-opened",
            callId: call.id,
            threadId: call.threadId,
            question: call.question,
          }
        : { kind: "call-changed", callId: call.id },
    );
    return { ...result, call };
  });

  const sameLocalDay = (at: IsoDateTime, now: Date) =>
    startOfLocalDay(DateTime.toDate(DateTime.makeUnsafe(at))).getTime() ===
    startOfLocalDay(now).getTime();

  const transition = (
    call: CoordinatorCall,
    decision: CallDecision,
    now: Date,
  ): Effect.Effect<CoordinatorCall, CoordinatorError> => {
    const at = now.toISOString();
    const decided = (status: CallStatus, chosen: string | null): CoordinatorCall => ({
      ...call,
      status,
      chosen,
      ...(call.waitsForChief ? { waitsForChief: false } : {}),
      previousStatus: call.status,
      reviewedAt: at,
    });
    switch (decision.action) {
      case "approve":
        if (call.status !== "waits-for-you")
          return Effect.fail(refused(`${call.status} cannot be approved`));
        if (!call.options.some((option) => option.key === decision.option)) {
          return Effect.fail(refused(`${decision.option} is not an option of this call`));
        }
        return Effect.succeed(decided("approved", decision.option));
      case "not-now":
        return call.status === "waits-for-you"
          ? Effect.succeed(decided("declined", null))
          : Effect.fail(refused(`${call.status} cannot be declined`));
      case "keep":
        return call.status === "to-review"
          ? Effect.succeed(decided("kept", call.chosen))
          : Effect.fail(refused(`${call.status} cannot be kept`));
      case "reverse":
        return call.status === "to-review"
          ? Effect.succeed(decided("reversed", call.chosen))
          : Effect.fail(refused(`${call.status} cannot be reversed`));
      case "undo": {
        if (
          !UNDOABLE.includes(call.status) ||
          call.previousStatus === null ||
          call.reviewedAt === null
        ) {
          return Effect.fail(refused(`${call.status} cannot be undone`));
        }
        if (!sameLocalDay(call.reviewedAt, now)) {
          return Effect.fail(refused("a decision can be undone only on the day it was made"));
        }
        const { answeredIn: _answeredIn, note: _note, ...rest } = call;
        return Effect.succeed({
          ...rest,
          status: call.previousStatus,
          chosen: call.previousStatus === "waits-for-you" ? null : call.chosen,
          actedAt: call.previousStatus === "waits-for-you" ? null : call.actedAt,
          previousStatus: null,
          reviewedAt: null,
        });
      }
    }
  };

  const decide = Effect.fn("CoordinatorCalls.decide")(function* (
    caller: GrantCaller,
    callId: CoordinatorCallId,
    decision: CallDecision,
  ) {
    yield* requirePerson(caller);
    const call = yield* modify(callId, (current) =>
      Effect.flatMap(DateTime.nowAsDate, (now) => transition(current, decision, now)),
    );
    yield* emit({ kind: "call-changed", callId });
    if (decision.action === "approve" || decision.action === "reverse") {
      yield* emit({
        kind: "person-acted-on-call",
        callId,
        threadId: call.threadId,
        action: decision.action,
      });
    }
    return call;
  });

  const askWhy = Effect.fn("CoordinatorCalls.askWhy")(function* (
    caller: GrantCaller,
    callId: CoordinatorCallId,
    question: string,
  ) {
    yield* requirePerson(caller);
    const call = yield* modify(callId, (current, now) =>
      Effect.succeed({
        ...current,
        askWhy: [...current.askWhy, { at: now, question, answer: null, answeredAt: null }],
      }),
    );
    yield* emit({ kind: "call-changed", callId });
    yield* emit({
      kind: "person-acted-on-call",
      callId,
      threadId: call.threadId,
      action: "ask-why",
    });
    return call;
  });

  const requireReplacement = Effect.fnUntraced(function* (
    call: CoordinatorCall,
    replacedBy: CoordinatorCallId | undefined,
  ) {
    if (replacedBy === undefined)
      return yield* refused(
        "A to-review call can be withdrawn only with replacedBy, the open call that replaces it.",
      );
    const next = (yield* load(replacedBy).pipe(
      Effect.catchIf(
        (error) => error._tag === "CoordinatorError" && error.reason === "not_found",
        () => Effect.fail(refused(`no call ${replacedBy}`)),
      ),
    )).body;
    if (
      next.id === call.id ||
      next.threadId !== call.threadId ||
      (next.status !== "waits-for-you" && next.status !== "to-review")
    ) {
      return yield* refused(`${replacedBy} is not another open call on the same thread`);
    }
  });

  const complete = Effect.fn("CoordinatorCalls.complete")(function* (
    callId: CoordinatorCallId,
    input: CompleteCall,
  ) {
    const call = yield* modify(callId, (current, now) => {
      if ("answerWhy" in input) {
        const index = current.askWhy.findIndex((entry) => entry.answer === null);
        if (index < 0) return Effect.fail(refused("no question is waiting for an answer"));
        return Effect.succeed({
          ...current,
          askWhy: current.askWhy.map((entry, at) =>
            at === index ? { ...entry, answer: input.answerWhy, answeredAt: now } : entry,
          ),
        });
      }
      const note = input.note === undefined ? {} : { note: input.note };
      if (input.done === "answered-in-chat") {
        if (current.status !== "waits-for-you")
          return Effect.fail(
            refused(
              `Only waits-for-you calls can be answered in chat. This call is ${current.status}.`,
            ),
          );
        if (
          input.optionId !== undefined &&
          !current.options.some((option) => option.key === input.optionId)
        ) {
          return Effect.fail(refused(`${input.optionId} is not an option of this call`));
        }
        return Effect.succeed({
          ...current,
          status: "approved" as const,
          chosen: input.optionId ?? null,
          ...(current.waitsForChief ? { waitsForChief: false } : {}),
          answeredIn: "chat" as const,
          ...note,
          previousStatus: current.status,
          reviewedAt: now,
        });
      }
      if (input.done === "withdrawn") {
        const withdrawn = { ...superseded(current, now), ...note };
        if (current.status === "waits-for-you") return Effect.succeed(withdrawn);
        if (current.status !== "to-review")
          return Effect.fail(
            refused(
              `Only waits-for-you and to-review calls can be withdrawn. This call is ${current.status}.`,
            ),
          );
        // The person keeps a card to reverse the action from.
        return requireReplacement(current, input.replacedBy).pipe(Effect.as(withdrawn));
      }
      if (input.done === "reversed") {
        return current.status === "reversed"
          ? Effect.succeed(current)
          : Effect.fail(refused(`${current.status} was not reversed`));
      }
      return current.status === "approved"
        ? Effect.succeed({ ...current, actedAt: current.actedAt ?? now })
        : Effect.fail(refused(`${current.status} was not approved`));
    });
    yield* emit({ kind: "call-changed", callId });
    return call;
  });

  const list = (filter: CallListFilter) =>
    listBy({
      ...(filter.status === undefined ? {} : { status: filter.status }),
      ...(filter.before === undefined ? {} : { createdBefore: filter.before }),
      limit: Math.min(filter.limit, 100),
    });

  const open = Effect.gen(function* () {
    const waiting = yield* listBy({ status: "waits-for-you", limit: OPEN_LIMIT });
    const review = yield* listBy({ status: "to-review", limit: OPEN_LIMIT });
    return [...waiting, ...review].slice(0, OPEN_LIMIT);
  });

  const summary = (call: CoordinatorCall, at: IsoDateTime): CallSummary => ({
    id: call.id,
    question: call.question,
    status: call.status,
    at,
    threadId: call.threadId,
    ...(call.note === undefined ? {} : { note: call.note }),
  });

  const reviewedToday = Effect.gen(function* () {
    const dayStart = startOfLocalDay(yield* DateTime.nowAsDate).toISOString();
    const reviewed = yield* Effect.forEach(REVIEWED_STATUSES, (status) =>
      listBy({ status, limit: SCAN_LIMIT }),
    );
    return reviewed
      .flat()
      .flatMap((call) =>
        call.reviewedAt !== null && call.reviewedAt >= dayStart
          ? [summary(call, call.reviewedAt)]
          : [],
      )
      .toSorted((left, right) => (left.at < right.at ? 1 : left.at > right.at ? -1 : 0));
  });

  const implementationToday = Effect.gen(function* () {
    const dayStart = startOfLocalDay(yield* DateTime.nowAsDate).toISOString();
    const logged = yield* listBy({ status: "logged", createdFrom: dayStart, limit: SCAN_LIMIT });
    return logged.map((call) => summary(call, call.createdAt));
  });

  const supersedeForDecision = Effect.fn("CoordinatorCalls.supersedeForDecision")(function* (
    dir: string,
    decisionId: string,
    choice: string | null,
  ) {
    const waiting = yield* listBy({ status: "waits-for-you", limit: SCAN_LIMIT });
    const linked = waiting.filter(
      (call) => call.dispatchDecision?.dir === dir && call.dispatchDecision.id === decisionId,
    );
    const note = truncate(
      choice === null ? "Settled in dispatch" : `Settled in dispatch: ${choice}`,
      NOTE_MAX,
    );
    const answered: CoordinatorCall[] = [];
    for (const { id } of linked) {
      const call = yield* modify(id, (current, now) =>
        Effect.succeed(
          current.status === "waits-for-you" ? { ...superseded(current, now), note } : current,
        ),
      );
      answered.push(call);
      yield* emit({ kind: "call-changed", callId: id });
    }
    return answered;
  });

  return {
    raise,
    routeQuestions: (send: typeof route) => {
      route = send;
    },
    setWaitingForChief,
    answerFromChief,
    decide,
    askWhy,
    complete,
    list,
    open,
    reviewedToday,
    implementationToday,
    supersedeForDecision,
    changes: Stream.fromPubSub(changes),
  };
});

export const layer = Layer.effect(CoordinatorCalls, make);
