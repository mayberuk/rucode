import {
  CoordinatorError,
  type OverviewParameters,
  type ReportStatusParameters,
  type ReportStatusResult,
} from "@t3tools/contracts/coordinator";
import type { PieceWaitParameters } from "@t3tools/contracts/promises";
import { DRIVER_START_CHECK } from "@t3tools/provider-core/server/runtimeInstructions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { ChiefCards, ChiefDirectory } from "../../../chief/services.ts";
import type * as CoordinatorService from "../../../coordinator/CoordinatorService.ts";
import { endWait, setWait } from "../../../promises/pieceWaits.ts";
import { ReadyToTry } from "../../../questions/ReadyToTry.ts";
import { McpInvocationContext, isChief, isFullAccessLink } from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  coordinatorService,
  refuseGrant,
  requireRole,
  type CoordinatorToolRole,
} from "./callerRole.ts";
import { CoordinatorHandover, type CoordinatorHandoverInput } from "./handover.ts";
import { sendCoordinatorMessage, type CoordinatorMessageInput } from "./messages.ts";
import { makeOverview, makeOverviewDetail, overviewResult } from "./overview.ts";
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

const reportStatus = Effect.fn("CoordinatorToolkit.reportStatus")(function* ({
  readyToTry,
  ...status
}: ReportStatusParameters) {
  const scope = yield* McpInvocationContext;
  const { thread } = scope;
  const reporter = Effect.gen(function* () {
    const caller = yield* requireRole("reporter");
    return { caller, service: yield* coordinatorService };
  });
  if (status.spendCeilingUsd !== undefined && thread !== undefined) {
    const service = yield* coordinatorService;
    if (yield* service.isCoordinatorThread(thread.threadId)) {
      const caller = yield* requireRole("coordinator");
      return yield* service.reportStatus(caller, caller.threadId, status);
    }
  }
  if (readyToTry === undefined || thread === undefined) {
    const { caller, service } = yield* reporter;
    return yield* service.reportStatus(caller, caller.threadId, status);
  }
  const withdrawing = "withdrawn" in readyToTry;
  let refusal: string | null;
  if (withdrawing) {
    const items = yield* ReadyToTry;
    const kept = yield* Effect.result(items.withdraw(thread.threadId, readyToTry.withdrawn));
    refusal = Result.isSuccess(kept)
      ? null
      : (kept.failure.detail ?? "The ready to try report could not be saved. Send it again.");
  } else if (isChief(scope, scope.chiefThreadId ?? (yield* chiefHere)?.thread.id)) {
    refusal = "Use chief_ready_to_try.";
  } else if (
    thread.subagent !== true &&
    (scope.coordinatorRole === "coordinator" ||
      (yield* coordinatorService.pipe(
        Effect.flatMap((service) => service.isCoordinatorThread(thread.threadId)),
        Effect.orElseSucceed(() => false),
      )))
  ) {
    refusal = "Only Chief can mark something ready to try. Send it to Chief.";
  } else {
    refusal =
      "Only Chief can mark something ready to try. Tell your coordinator what is finished and how to try it, with coordinator_report_status.";
  }
  const role = yield* Effect.result(reporter);
  if (Result.isFailure(role)) {
    const { reason, detail } = role.failure;
    if (reason !== "grant_refused" && reason !== "not_configured") return yield* role.failure;
    return {
      recorded: false,
      overseer: null,
      stageIgnored: null,
      woke: false,
      ...(withdrawing
        ? {
            message: `${refusal ?? "The ready to try item was withdrawn."} No status was recorded: ${detail}`,
          }
        : refusal === null
          ? {}
          : { message: refusal }),
    } satisfies ReportStatusResult;
  }
  const { caller, service } = role.success;
  const result = yield* service.reportStatus(caller, caller.threadId, status);
  if (refusal === null) return result;
  return {
    ...result,
    message: result.message === undefined ? refusal : `${result.message} ${refusal}`,
  };
});

const chiefHere = Effect.serviceOption(ChiefDirectory).pipe(
  Effect.flatMap((directory) =>
    Option.isNone(directory) ? Effect.succeed(null) : directory.value.here,
  ),
  Effect.orElseSucceed(() => null),
);

const handlers = {
  coordinator_directory: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext;
      if (scope.client?.linked !== true)
        return yield* refuseGrant("Only a linked environment may read the coordinator directory.");
      const service = yield* coordinatorService;
      const directory = yield* isFullAccessLink(scope)
        ? service.directory({ includeSnapshot: true })
        : service.directory();
      const chief = yield* chiefHere;
      if (!chief?.profile?.on) return directory;
      const origin =
        scope.client.access === "full-access" ? scope.client.linkedEnvironmentId : undefined;
      const cards = Option.getOrUndefined(yield* Effect.serviceOption(ChiefCards));
      const openQuestions =
        cards && origin
          ? (yield* cards.open.pipe(Effect.orElseSucceed(() => []))).flatMap((card) =>
              card.refs.filter(
                (ref) =>
                  ref.environmentId === origin &&
                  (ref.kind === "coordinator-call" ||
                    ref.kind === "dispatch-question" ||
                    (ref.kind === "thread" && ref.url?.startsWith("question:"))),
              ),
            )
          : [];
      return {
        ...directory,
        chief: {
          createdAt: chief.profile.createdAt,
          ...(chief.thread.status === "failed" && { failed: true }),
          ...(openQuestions.length && { openQuestions }),
        },
      };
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
  coordinator_report_status: McpToolAccess.writesWithCapability(reportStatus),
  coordinator_piece_wait: handler("coordinator", (_service, caller, input: PieceWaitParameters) =>
    input.action === "set" ? setWait(caller.threadId, input) : endWait(input),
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
    Effect.map(service.checkGrant(caller, input), (verdict) =>
      input.request.action === "start-driver"
        ? { ...verdict, beforeStart: DRIVER_START_CHECK }
        : verdict,
    ),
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
      if (input.text !== undefined) {
        return yield* service.addStandingOrder(caller, input);
      }
      const order = yield* service.activeStandingOrder(input.retire);
      if (order === null) {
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
  "coordinator_message" | "coordinator_handover" | "coordinator_overview"
>;

export const layer = McpToolAccess.toLayer(
  CoordinatorToolkit,
  Effect.gen(function* () {
    const handover = yield* CoordinatorHandover;
    // The message tool declares no SecureRandom dependency, so the server's is taken here.
    const random = yield* SecureRandom.SecureRandom;
    const shortOverview = makeOverview();
    const detailOverview = makeOverviewDetail();
    return {
      ...handlers,
      coordinator_overview: handler("coordinator", (service, caller, input: OverviewParameters) =>
        Effect.flatMap(service.snapshot(caller), (snapshot) =>
          overviewResult(snapshot, input, shortOverview, detailOverview),
        ),
      ),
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
