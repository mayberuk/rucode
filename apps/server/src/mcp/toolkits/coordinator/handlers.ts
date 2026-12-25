import { CoordinatorError } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type * as CoordinatorService from "../../../coordinator/CoordinatorService.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  coordinatorService,
  refuseGrant,
  requireRole,
  type CoordinatorToolRole,
} from "./callerRole.ts";
import { CoordinatorHandover, type CoordinatorHandoverInput } from "./handover.ts";
import { sendCoordinatorMessage, type CoordinatorMessageInput } from "./messages.ts";
import { CoordinatorToolkit } from "./tools.ts";

type Service = CoordinatorService.CoordinatorService["Service"];
type ThreadCaller = Extract<CoordinatorService.CoordinatorCaller, { readonly kind: "thread" }>;

// The role predicates are not thread-only predicates, so `actsAsCaller` would refuse this toolkit
// at build time; `requireRole` supplies the thread requirement instead.
const handler = <P, A, R>(
  role: CoordinatorToolRole,
  run: (service: Service, caller: ThreadCaller, input: P) => Effect.Effect<A, CoordinatorError, R>,
) =>
  McpToolAccess.writesWithCapability((input: P) =>
    Effect.gen(function* () {
      const caller = yield* requireRole(role);
      const service = yield* coordinatorService;
      return yield* run(service, caller, input);
    }),
  );

const handlers = {
  coordinator_directory: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      if ((yield* McpInvocationContext).client?.linked !== true)
        return yield* refuseGrant("Only a linked environment may read the coordinator directory.");
      return yield* (yield* coordinatorService).directory();
    }),
  ),
  coordinator_peer_report: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const { client, thread } = yield* McpInvocationContext;
        if (
          thread !== undefined ||
          client?.linked !== true ||
          client.linkedEnvironmentId !== input.environmentId
        )
          return yield* refuseGrant(
            "Report only for the environment paired with this link. Link the machines again if the link predates remote oversight.",
          );
        return yield* (yield* coordinatorService).peerReport(input);
      }),
    { linkedCallers: "allowed" },
  ),
  coordinator_report_status: handler("reporter", (service, caller, input) =>
    service.reportStatus(caller, caller.threadId, input),
  ),
  coordinator_overview: handler("coordinator", (service, caller) =>
    Effect.map(service.snapshot(caller), (snapshot) => ({ snapshot })),
  ),
  coordinator_handover_context: handler("coordinator", (service, caller) =>
    service.handoverContext(caller),
  ),
  coordinator_oversee: handler("coordinator", (service, caller, input) =>
    Effect.map(service.oversee(caller, input), (link) => ({ link })),
  ),
  coordinator_release: handler("coordinator", (service, caller, { threadId, environmentId }) =>
    Effect.as(
      environmentId === undefined
        ? service.release(caller, threadId)
        : service.release(caller, threadId, environmentId),
      {},
    ),
  ),
  coordinator_set_stage: handler("coordinator", (service, caller, { threadId, ...stage }) =>
    service.setStage(caller, threadId, stage),
  ),
  coordinator_set_hold: handler("coordinator-or-overseen", (service, caller, input) =>
    Effect.gen(function* () {
      if (
        input.threadId !== caller.threadId &&
        !(yield* service.isCoordinatorThread(caller.threadId))
      ) {
        return yield* refuseGrant("A thread you oversee may hold only itself.");
      }
      yield* service.setHold(caller, input);
      return {};
    }),
  ),
  coordinator_estimate: handler("coordinator", (service, caller, { threadId, ...estimate }) =>
    service.estimate(caller, threadId, estimate),
  ),
  coordinator_raise_call: handler("coordinator", (service, caller, input) =>
    service.raiseCall(caller, { ...input, grantRequest: input.grantRequest ?? null }),
  ),
  coordinator_complete_call: handler("coordinator", (service, caller, { callId, ...input }) =>
    Effect.map(service.completeCall(caller, callId, input), (call) => ({ call })),
  ),
  coordinator_check_grant: handler("coordinator", (service, caller, input) =>
    service.checkGrant(caller, input),
  ),
  coordinator_record_creation: handler("coordinator-or-overseen", (service, caller, input) =>
    Effect.map(service.recordCreation(caller, input), ({ id }) => ({ id })),
  ),
  coordinator_watch: handler("coordinator", (service, caller, input) =>
    Effect.map(service.watch(caller, input), (watch) => ({ watch })),
  ),
  coordinator_unwatch: handler("coordinator", (service, caller, { id }) =>
    Effect.as(service.removeWatch(caller, id), {}),
  ),
  coordinator_standing_order: handler("coordinator", (service, caller, input) =>
    Effect.gen(function* () {
      if (!("retire" in input)) {
        const order = yield* service.upsertStandingOrder(caller, input);
        const warning = yield* service.standingOrderWarning(order.id);
        return warning === null ? { order } : { order, warning };
      }
      const { standingOrders } = yield* service.snapshot(caller);
      const order = standingOrders.find((candidate) => candidate.id === input.retire);
      if (order === undefined) {
        return yield* new CoordinatorError({
          reason: "not_found",
          detail: `no active standing order ${input.retire}`,
        });
      }
      yield* service.retireStandingOrder(caller, order.id);
      // The service returns nothing for a retirement, so the result is the order read just before it.
      return { order: { ...order, retiredAt: DateTime.formatIso(yield* DateTime.now) } };
    }),
  ),
  coordinator_read_standing_orders: handler("overseen", (service, caller) =>
    Effect.map(service.readStandingOrders(caller), (standingOrders) => ({ standingOrders })),
  ),
  coordinator_gather_evidence: handler("coordinator", (service, caller, input) =>
    service.gatherEvidence(caller, input),
  ),
  coordinator_attach_evidence: handler("overseen", (service, caller, input) =>
    service.attachEvidence(caller, input),
  ),
  coordinator_machine: handler("coordinator", (service, caller) => service.machine(caller)),
  coordinator_flags: handler("coordinator", (service, caller, input) =>
    Effect.map(service.flags(caller, input), (flags) => ({ flags })),
  ),
} satisfies Omit<
  McpToolAccess.Handlers<typeof CoordinatorToolkit.tools>,
  "coordinator_message" | "coordinator_handover"
>;

export const layer = McpToolAccess.toLayer(
  CoordinatorToolkit,
  Effect.gen(function* () {
    const handover = yield* CoordinatorHandover;
    // The message tool declares no SecureRandom dependency, so the server's is taken here.
    const random = yield* SecureRandom.SecureRandom;
    return {
      ...handlers,
      coordinator_message: McpToolAccess.writesWithCapability((input: CoordinatorMessageInput) =>
        sendCoordinatorMessage(input).pipe(
          Effect.provideService(SecureRandom.SecureRandom, random),
        ),
      ),
      coordinator_handover: McpToolAccess.writesWithCapability((input: CoordinatorHandoverInput) =>
        "cancel" in input ? handover.cancel() : handover.arm(input),
      ),
    } satisfies McpToolAccess.Handlers<typeof CoordinatorToolkit.tools>;
  }),
);
