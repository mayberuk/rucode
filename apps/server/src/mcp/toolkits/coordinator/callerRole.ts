import { CoordinatorError } from "@t3tools/contracts/coordinator";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as CoordinatorService from "../../../coordinator/CoordinatorService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export type CoordinatorToolRole =
  | "reporter"
  | "coordinator"
  | "overseen"
  | "coordinator-or-overseen";

const refusals = {
  reporter: "only a thread the coordinator oversees may call this",
  coordinator: "only the coordinator thread may call this",
  overseen: "only a thread the coordinator oversees may call this",
  "coordinator-or-overseen":
    "only the coordinator thread or a thread the coordinator oversees may call this",
} satisfies Record<CoordinatorToolRole, string>;

export const refuseGrant = (detail: string) =>
  new CoordinatorError({ reason: "grant_refused", detail });

/** Absent when the server runs without a coordinator, so every tool fails the same way there. */
export const coordinatorService = Effect.serviceOption(CoordinatorService.CoordinatorService).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () =>
        Effect.fail(
          new CoordinatorError({
            reason: "not_configured",
            detail: "The coordinator is not running here.",
          }),
        ),
      onSome: Effect.succeed,
    }),
  ),
);

/**
 * Discovery hides a tool from the wrong role; this is the authority. A delegated thread may only
 * report its own status, under its own oversight link.
 */
export const requireRole = Effect.fn("CoordinatorToolkit.requireRole")(function* (
  role: CoordinatorToolRole,
) {
  const service = yield* coordinatorService;
  const { thread } = yield* McpInvocationContext.McpInvocationContext;
  if (thread === undefined || (thread.subagent === true && role !== "reporter")) {
    return yield* refuseGrant(refusals[role]);
  }
  const isCoordinator = yield* service.isCoordinatorThread(thread.threadId);
  // The coordinator wins over a stale overseer link, as the discovery scope's role does.
  const allowed = isCoordinator
    ? role === "coordinator" || role === "coordinator-or-overseen"
    : role !== "coordinator" &&
      ((role === "reporter" && (yield* service.remoteOversightOf(thread.threadId)) !== null) ||
        (yield* service.overseerOf(thread.threadId)) !== null);
  if (!allowed) return yield* refuseGrant(refusals[role]);
  return {
    kind: "thread",
    threadId: thread.threadId,
  } satisfies CoordinatorService.CoordinatorCaller;
});
