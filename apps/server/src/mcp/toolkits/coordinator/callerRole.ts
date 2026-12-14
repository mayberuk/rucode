import { CoordinatorError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as CoordinatorService from "../../../coordinator/CoordinatorService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export type RequiredRole = "coordinator" | "overseen" | "coordinator-or-overseen";

type ThreadCaller = Extract<CoordinatorService.CoordinatorCaller, { readonly kind: "thread" }>;

const REFUSED_DETAIL: Record<RequiredRole, string> = {
  coordinator: "only the coordinator thread may call this",
  overseen: "only a thread the coordinator oversees may call this",
  "coordinator-or-overseen": "only the coordinator thread or a thread it oversees may call this",
};

const refused = (role: RequiredRole) =>
  new CoordinatorError({ reason: "grant_refused", detail: REFUSED_DETAIL[role] });

/** The authority behind tool discovery: hiding a tool is a convenience, this is the check. */
const resolve = Effect.fn("CoordinatorToolkit.resolve")(function* (role: RequiredRole) {
  const service = yield* Effect.serviceOption(CoordinatorService.CoordinatorService);
  if (Option.isNone(service)) {
    return yield* new CoordinatorError({
      reason: "not_configured",
      detail: "The coordinator is not running here.",
    });
  }
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) return yield* refused(role);
  const threadId = scope.thread.threadId;
  const isCoordinator =
    role === "overseen" ? false : yield* service.value.isCoordinatorThread(threadId);
  const isOverseen =
    role === "coordinator" || isCoordinator
      ? false
      : (yield* service.value.overseerOf(threadId)) !== null;
  if (!isCoordinator && !isOverseen) return yield* refused(role);
  return {
    service: service.value,
    caller: { kind: "thread", threadId } satisfies ThreadCaller,
    isCoordinator,
  };
});

export const requireRole = (role: RequiredRole) =>
  resolve(role).pipe(Effect.map(({ caller }) => caller));

/** Runs `use` for a caller holding `role`, with the service that vouched for the role. */
export const withRole = <A, E, R>(
  role: RequiredRole,
  use: (context: {
    readonly service: CoordinatorService.CoordinatorService["Service"];
    readonly caller: ThreadCaller;
    readonly isCoordinator: boolean;
  }) => Effect.Effect<A, E, R>,
) => resolve(role).pipe(Effect.flatMap(use));

export const refuseGrant = (detail: string) =>
  new CoordinatorError({ reason: "grant_refused", detail });
