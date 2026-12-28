import { type ChiefError, OrchestratorMcpFailure } from "@t3tools/contracts";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ChiefService from "../../../chief/ChiefService.ts";
import * as Services from "../../../chief/services.ts";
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
  run: (service: S, input: P) => Effect.Effect<A, ChiefError>,
) =>
  McpToolAccess.writes(
    (input: P) =>
      requireLink.pipe(
        Effect.andThen(available(key)),
        Effect.flatMap((service) => run(service, input)),
      ),
    { linkedCallers: "allowed" },
  );

export const layer = McpToolAccess.toLayer(ChiefToolkit, {
  chief_overview: McpToolAccess.reads(() =>
    requireChief.pipe(
      Effect.flatMap(({ service, threadId }) => ChiefService.overview(service, threadId)),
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
    Effect.map(records.comingUp.remind(input), (reminder) => ({ reminder })),
  ),
  chief_remember: chiefWrite(Services.ChiefRecords, (records, input) =>
    Effect.map(records.memories.put(input), (memory) => ({ memory })),
  ),
  chief_answer_coordinator: chiefWrite(Services.ChiefCards, (cards, input) =>
    Effect.as(cards.answerCoordinator(input), {}),
  ),
  chief_change_setting: chiefWrite(Services.ChiefSettings, (settings, input) =>
    settings.change(input),
  ),
  chief_receive_question: linkedWrite(Services.ChiefCards, (cards, input) =>
    Effect.as(cards.receiveQuestion(input), {}),
  ),
  chief_receive_answer: linkedWrite(Services.ChiefCards, (cards, input) =>
    Effect.as(cards.receiveAnswer(input), {}),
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
  chief_apply_setting: linkedWrite(Services.ChiefSettings, (settings, input) =>
    Effect.map(settings.apply(input), (done) => ({ done })),
  ),
} satisfies McpToolAccess.Handlers<typeof ChiefToolkit.tools>);
