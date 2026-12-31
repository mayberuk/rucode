import { ChiefError } from "@t3tools/contracts/chief";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { promiseModeOf, type ChiefTrackParameters } from "@t3tools/contracts/promises";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ChiefService from "../../../chief/ChiefService.ts";
import * as Services from "../../../chief/services.ts";
import { personMessages } from "../../../promises/personMessages.ts";
import { PromiseEntries } from "../../../promises/PromiseEntries.ts";
import { PromiseList } from "../../../promises/PromiseList.ts";
import { WorkReading } from "../../../promises/WorkReading.ts";
import * as QuestionInbox from "../../../questions/QuestionInbox.ts";
import * as Invocation from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ChiefToolkit } from "./tools.ts";

const denied = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "Only Chief can use this tool.",
});

const requireChief = Effect.gen(function* () {
  const scope = yield* Invocation.McpInvocationContext;
  const chief = yield* Effect.serviceOption(Services.ChiefService);
  if (Option.isNone(chief)) return yield* denied;
  const current = yield* chief.value.current.pipe(Effect.orElseSucceed(() => null));
  if (
    !current?.on ||
    current.environmentId !== scope.environmentId ||
    !Invocation.isChief(scope, current.threadId)
  )
    return yield* denied;
  return { service: chief.value, threadId: current.threadId };
});

const requireLink = Invocation.McpInvocationContext.pipe(
  Effect.filterOrFail(
    Invocation.isFullAccessLink,
    () =>
      new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Only a linked server with full access can use this tool.",
      }),
  ),
);

const available = <I, S>(key: Context.Key<I, S>): Effect.Effect<S, ChiefError> =>
  Effect.serviceOption(key).pipe(
    Effect.flatMap((service) =>
      Option.isSome(service) ? Effect.succeed(service.value) : Services.notAvailable(),
    ),
  );

const chiefWrite = <P, A, I, S>(
  key: Context.Key<I, S>,
  run: (service: S, input: P) => Effect.Effect<A, ChiefError>,
) =>
  McpToolAccess.either(
    () => Invocation.chiefToolVisible(false, false),
    McpToolAccess.writesWithCapability((input: P) =>
      requireChief.pipe(
        Effect.andThen(available(key)),
        Effect.flatMap((service) => run(service, input)),
      ),
    ),
    McpToolAccess.reads(() => Effect.fail(denied)),
  );

const linkedWrite = <P, A, I, S>(
  key: Context.Key<I, S>,
  run: (service: S, input: P, scope: Invocation.McpInvocationScope) => Effect.Effect<A, ChiefError>,
) =>
  McpToolAccess.writes(
    (input: P) =>
      requireLink.pipe(
        Effect.flatMap((scope) =>
          Effect.flatMap(available(key), (service) => run(service, input, scope)),
        ),
      ),
    { linkedCallers: "allowed" },
  );

const requireList = Effect.gen(function* () {
  const { threadId } = yield* requireChief;
  const list = yield* available(PromiseList);
  const owner = yield* list.runsOn;
  const directory = yield* available(Services.ChiefDirectory);
  const here = yield* directory.here;
  if (here?.thread.id !== threadId) return yield* denied;
  if (owner !== null)
    return yield* new ChiefError({
      reason: "not-available",
      detail: `The list of promises runs on ${owner}. Ask the Chief there.`,
    });
  if (promiseModeOf(here.profile) === "off")
    return yield* new ChiefError({
      reason: "not-available",
      detail: "The list of promises is switched off.",
    });
  return { list, threadId, activeRunId: here.thread.activeRunId };
});

// Parsed as written, a bare date would be the UTC midnight that starts it and drop the day.
const reportTime = Effect.fn("Chief.reportTime")(function* (value: string, end: boolean) {
  if (Number.isNaN(Date.parse(value)))
    return yield* new ChiefError({
      reason: "invalid-request",
      detail: "Give from and to as a date like 2026-12-27 or a full time.",
    });
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return value;
  const day = DateTime.makeZonedUnsafe(value, {
    timeZone: DateTime.zoneMakeLocal(),
    adjustForTimeZone: true,
  });
  return DateTime.formatIso(end ? DateTime.endOf(day, "day") : day);
});

const track = Effect.fn("Chief.track")(function* (input: ChiefTrackParameters) {
  const { threadId, activeRunId } = yield* requireList;
  const entries = yield* available(PromiseEntries);
  if (input.action === "link")
    return yield* entries.link(input.entryId, input.links, input.replaces);
  const messages = yield* personMessages(threadId, activeRunId);
  switch (input.action) {
    case "add":
      return yield* entries.add(messages, input.name, input.asks, input.links);
    case "decide":
      return yield* entries.decide(
        messages,
        input.piece === undefined ? { entryId: input.entryId } : { piece: input.piece },
        input.what,
        input.ask,
        input.until,
      );
    case "undo":
      return yield* entries.undo(messages, input.decisionId, input.entryId);
  }
});

export const layer = McpToolAccess.toLayer(ChiefToolkit, {
  chief_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { list } = yield* requireList;
      if (input.view === "trial") {
        const to =
          input.to === undefined
            ? DateTime.formatIso(yield* DateTime.now)
            : yield* reportTime(input.to, true);
        const from =
          input.from === undefined
            ? DateTime.formatIso(DateTime.subtract(DateTime.makeUnsafe(to), { days: 7 }))
            : yield* reportTime(input.from, false);
        return { text: yield* list.trial(from, to), leftOut: 0 };
      }
      const { text, leftOut, entry, refs } = yield* list.list(input);
      return {
        text,
        leftOut,
        ...(entry === undefined ? {} : { entry }),
        ...(refs === undefined ? {} : { refs }),
      };
    }),
  ),
  chief_track: McpToolAccess.either(
    () => Invocation.chiefToolVisible(false, false),
    McpToolAccess.writesWithCapability(track),
    McpToolAccess.reads(() => Effect.fail(denied)),
  ),
  chief_work_reading: McpToolAccess.reads(() =>
    requireLink.pipe(
      Effect.andThen(available(WorkReading)),
      Effect.flatMap(({ read }) => read),
    ),
  ),
  chief_overview: McpToolAccess.reads(() =>
    requireChief.pipe(
      Effect.flatMap(({ service, threadId }) => ChiefService.overview(service, threadId)),
    ),
  ),
  chief_open_details: McpToolAccess.reads(({ ids }) =>
    requireChief.pipe(
      Effect.andThen(available(Services.ChiefRecords)),
      Effect.flatMap(({ mail }) => mail.openDetails(ids)),
    ),
  ),
  chief_ask: chiefWrite(Services.ChiefCards, (cards, input) =>
    Effect.map(cards.ask(input), (card) => ({ card })),
  ),
  chief_confirm_card: chiefWrite(Services.ChiefCards, (cards, input) =>
    Effect.map(cards.confirm(input), (card) => ({ card })),
  ),
  chief_withdraw_card: chiefWrite(Services.ChiefCards, (cards, input) =>
    Effect.map(cards.withdraw(input), (card) => ({ card })),
  ),
  chief_draft_message: chiefWrite(Services.ChiefCards, (cards, input) =>
    Effect.map(cards.draft(input), (card) => ({ card })),
  ),
  chief_ready_to_try: chiefWrite(Services.ChiefCards, (cards, input) => cards.readyToTry(input)),
  chief_remind: chiefWrite(Services.ChiefRecords, (records, input) =>
    Effect.gen(function* () {
      const reminder =
        input.at === undefined
          ? {}
          : {
              reminder: yield* records.comingUp.remind({
                at: input.at,
                title: input.title,
                workspaceId: input.workspaceId,
              }),
            };
      return input.done
        ? { ...reminder, done: yield* records.comingUp.finish(input.done) }
        : reminder;
    }),
  ),
  chief_remember: chiefWrite(Services.ChiefRecords, (records, input) =>
    Effect.map(records.memories.put(input), (memory) => ({ memory })),
  ),
  chief_answer_coordinator: chiefWrite(QuestionInbox.QuestionInbox, (inbox, input) =>
    inbox.chief
      ? Effect.map(inbox.chief.answerCoordinator(input), (answer) => ({ answer }))
      : Services.notAvailable(),
  ),
  chief_change_setting: chiefWrite(Services.ChiefSettings, (settings, input) =>
    settings.change(input),
  ),
  chief_receive_question: linkedWrite(QuestionInbox.QuestionInbox, (inbox, input, scope) =>
    inbox.chief && input.ref.environmentId === scope.client?.linkedEnvironmentId
      ? Effect.as(inbox.chief.receiveQuestion(input), {})
      : Services.notAvailable(),
  ),
  chief_receive_answer: linkedWrite(QuestionInbox.QuestionInbox, (inbox, input, scope) =>
    inbox.chief &&
    scope.client?.linkedEnvironmentId &&
    input.ref.environmentId === scope.environmentId
      ? Effect.map(inbox.chief.resolve(input, scope.client.linkedEnvironmentId), (answer) => ({
          answer,
        }))
      : Services.notAvailable(),
  ),
  chief_receive_copy: linkedWrite(Services.ChiefCopies, (copies, input, scope) =>
    input.copiedFrom.environmentId === scope.client?.linkedEnvironmentId
      ? copies.receive(input)
      : Services.notAvailable(),
  ),
  chief_stop_copy: linkedWrite(Services.ChiefCopies, (copies, { messageId }, scope) =>
    scope.client?.linkedEnvironmentId
      ? Effect.map(copies.stop(messageId, scope.client.linkedEnvironmentId), (state) => ({ state }))
      : Services.notAvailable(),
  ),
  chief_update_copy: linkedWrite(Services.ChiefCopies, (copies, input, scope) =>
    scope.client?.linkedEnvironmentId
      ? Effect.as(copies.update(input, scope.client.linkedEnvironmentId), {})
      : Services.notAvailable(),
  ),
  chief_work_state: McpToolAccess.reads(({ ref, more }) =>
    Effect.gen(function* () {
      const scope = yield* requireLink;
      const refs = [ref, ...(more ?? [])];
      if (refs.some((item) => item.environmentId !== scope.environmentId)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only work on this server can be read.",
        });
      }
      const work = yield* available(Services.WorkState);
      const entries = yield* work.read(refs);
      const [first, ...rest] = entries.map(({ known, fingerprint, ended }) => ({
        fingerprint: known ? fingerprint : null,
        ...(known && ended !== null ? { ended } : {}),
      }));
      return { ...(first ?? { fingerprint: null }), ...(more ? { more: rest } : {}) };
    }),
  ),
  chief_apply_ready: linkedWrite(Services.ChiefCards, (cards, input) => cards.applyReady(input)),
  chief_apply_setting: linkedWrite(Services.ChiefSettings, (settings, input) =>
    Effect.map(settings.apply(input), (done) => ({ done })),
  ),
} satisfies McpToolAccess.Handlers<typeof ChiefToolkit.tools>);
