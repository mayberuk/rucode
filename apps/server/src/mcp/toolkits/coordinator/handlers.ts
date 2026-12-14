import { CoordinatorError, type StandingOrderId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as CoordinatorService from "../../../coordinator/CoordinatorService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { refuseGrant, type RequiredRole, withRole } from "./callerRole.ts";
import { CoordinatorToolkit } from "./tools.ts";

type Service = CoordinatorService.CoordinatorService["Service"];
type Context = Parameters<Parameters<typeof withRole>[1]>[0];

const noResult = {} as const;

/** The service the layer was built beside reaches every call, which does not run in the layer's context. */
const provide = <A, E, R>(captured: Option.Option<Service>, effect: Effect.Effect<A, E, R>) =>
  Option.isSome(captured)
    ? Effect.provideService(effect, CoordinatorService.CoordinatorService, captured.value)
    : effect;

// `reads` rather than `actsAsCaller`: toLayer accepts the latter only for the two discovery
// predicates it names, and `withRole` already refuses every caller that is not a thread.
const callAs =
  (captured: Option.Option<Service>) =>
  <P, A, E, R>(role: RequiredRole, use: (context: Context, params: P) => Effect.Effect<A, E, R>) =>
    McpToolAccess.reads((params: P) =>
      provide(
        captured,
        withRole(role, (context) => use(context, params)),
      ),
    );

const retireOrder = Effect.fn("CoordinatorToolkit.retireOrder")(function* (
  { service, caller }: Context,
  id: StandingOrderId,
) {
  const snapshot = yield* service.snapshot(caller);
  const order = snapshot.standingOrders.find((candidate) => candidate.id === id);
  if (order === undefined) {
    return yield* new CoordinatorError({ reason: "not_found", detail: `no standing order ${id}` });
  }
  yield* service.retireStandingOrder(caller, id);
  const retiredAt = DateTime.formatIso(yield* DateTime.now);
  return { order: { ...order, retiredAt } };
});

const makeHandlers = (captured: Option.Option<Service>) => {
  const tool = callAs(captured);
  return {
    coordinator_report_status: tool("overseen", ({ service, caller }, params) =>
      service.reportStatus(caller, caller.threadId, params),
    ),
    coordinator_overview: tool("coordinator", ({ service, caller }) =>
      service.snapshot(caller).pipe(Effect.map((snapshot) => ({ snapshot }))),
    ),
    coordinator_handover_context: tool("coordinator", ({ service, caller }) =>
      service.handoverContext(caller),
    ),
    coordinator_oversee: tool("coordinator", ({ service, caller }, params) =>
      service.oversee(caller, params).pipe(Effect.map((link) => ({ link }))),
    ),
    coordinator_release: tool("coordinator", ({ service, caller }, params) =>
      service.release(caller, params.threadId).pipe(Effect.as(noResult)),
    ),
    coordinator_set_stage: tool("coordinator", ({ service, caller }, params) =>
      service.setStage(caller, params.threadId, {
        stage: params.stage,
        ...(params.step === undefined ? {} : { step: params.step }),
      }),
    ),
    coordinator_set_hold: tool(
      "coordinator-or-overseen",
      ({ service, caller, isCoordinator }, params: Parameters<Service["setHold"]>[1]) =>
        !isCoordinator && params.threadId !== caller.threadId
          ? Effect.fail(refuseGrant("a thread may hold only itself"))
          : service.setHold(caller, params).pipe(Effect.as(noResult)),
    ),
    coordinator_estimate: tool("coordinator", ({ service, caller }, params) =>
      service.estimate(caller, params.threadId, { label: params.label, dueAt: params.dueAt }),
    ),
    coordinator_raise_call: tool("coordinator", ({ service, caller }, params) =>
      service.raiseCall(caller, params),
    ),
    coordinator_complete_call: tool("coordinator", ({ service, caller }, params) =>
      service
        .completeCall(
          caller,
          params.callId,
          "answerWhy" in params
            ? { answerWhy: params.answerWhy }
            : { done: params.done, note: params.note },
        )
        .pipe(Effect.map((call) => ({ call }))),
    ),
    coordinator_check_grant: tool("coordinator", ({ service, caller }, params) =>
      service.checkGrant(caller, params),
    ),
    coordinator_record_creation: tool("coordinator-or-overseen", ({ service, caller }, params) =>
      service.recordCreation(caller, params).pipe(Effect.map(({ id }) => ({ id }))),
    ),
    coordinator_watch: tool("coordinator", ({ service, caller }, params) =>
      service.watch(caller, params).pipe(Effect.map((watch) => ({ watch }))),
    ),
    coordinator_unwatch: tool("coordinator", ({ service, caller }, params) =>
      service.removeWatch(caller, params.id).pipe(Effect.as(noResult)),
    ),
    coordinator_standing_order: tool("coordinator", (context, params) =>
      "retire" in params
        ? retireOrder(context, params.retire)
        : context.service
            .upsertStandingOrder(context.caller, params)
            .pipe(Effect.map((order) => ({ order }))),
    ),
    coordinator_gather_evidence: tool("coordinator", ({ service, caller }, params) =>
      service.gatherEvidence(caller, params),
    ),
    coordinator_attach_evidence: tool("overseen", ({ service, caller }, params) =>
      service.attachEvidence(caller, params),
    ),
    coordinator_machine: tool("coordinator", ({ service, caller }) => service.machine(caller)),
    coordinator_flags: tool("coordinator", ({ service, caller }, params) =>
      service
        .flags(caller, params.status === undefined ? {} : { status: params.status })
        .pipe(Effect.map((flags) => ({ flags }))),
    ),
  } satisfies McpToolAccess.Handlers<typeof CoordinatorToolkit.tools>;
};

export { CoordinatorToolkit };

export const layer = McpToolAccess.toLayer(
  CoordinatorToolkit,
  Effect.serviceOption(CoordinatorService.CoordinatorService).pipe(Effect.map(makeHandlers)),
);
