import {
  CommandId,
  type IsoDateTime,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadReference,
  type ThreadId,
} from "@t3tools/contracts";
import type { Tool } from "effect/ai";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as LauncherTidying from "../../../coordinator/LauncherTidying.ts";
import {
  initiativeGroupId,
  type LaunchRecord,
  recordRepeatedLaunch,
} from "../../../coordinator/launchRecord.ts";
import type { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import * as CoordinatorStore from "../../../persistence/CoordinatorStore.ts";
import type * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { type Caller, dispatchFailure, unavailable } from "../../threadAccess.ts";
import type { ProjectToolkit } from "./tools.ts";

type LaunchParameters = Tool.Parameters<typeof ProjectToolkit.tools.t3_thread_launch>;

type Initiative = NonNullable<LaunchParameters["initiative"]>;

/**
 * The server snoozes and settles the launcher with its own authority, so a caller may only name
 * a thread it could organize itself.
 */
export const launcherFor = Effect.fn("mcp.launcherFor")(function* (
  context: Caller,
  launcherThreadId: ThreadId | undefined,
) {
  const sender = context.scope.client?.senderThread;
  const caller = context.caller;
  const localCaller: OrchestrationV2ThreadReference | undefined =
    caller === undefined ? undefined : { threadId: caller.id, title: caller.title };
  if (launcherThreadId !== undefined) {
    yield* McpToolAccess.assertMayWriteThread(context, launcherThreadId);
    if (launcherThreadId === localCaller?.threadId) return localCaller;
    const launcher = yield* context.threads
      .getThreadShell(launcherThreadId)
      .pipe(Effect.mapError(unavailable));
    if (launcher !== null && launcher.deletedAt === null) {
      return { threadId: launcherThreadId, title: launcher.title };
    }
    return launcherThreadId === sender?.threadId ? sender : { threadId: launcherThreadId };
  }
  if (localCaller !== undefined) return localCaller;
  // The peer reports its sender, which normally lives there. An id that names a thread here is
  // no request to act on it, so a refusal drops the launcher rather than the launch.
  return sender === undefined
    ? undefined
    : yield* McpToolAccess.assertMayWriteThread(context, sender.threadId).pipe(
        Effect.as(sender),
        Effect.orElseSucceed(() => undefined),
      );
});

// Never fails: the thread has already launched, so the result reports what was not done instead.
export const recordDriverLaunch = Effect.fn("mcp.recordDriverLaunch")(function* (input: {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly threads: ThreadManagementService["Service"];
  readonly thread: Pick<OrchestrationV2AppThread, "id" | "modelSelection" | "group" | "createdAt">;
  readonly initiative: Initiative | undefined;
  readonly launcherThreadId: ThreadId | null;
  readonly driverDoneBy?: IsoDateTime | undefined;
  readonly fresh: boolean;
}) {
  const { scope, threads, thread, initiative, driverDoneBy } = input;
  const initiativeId = initiative?.initiativeId ?? null;
  const requestedGroupId = initiativeId === null ? null : initiativeGroupId(initiativeId);
  const notDone: Array<string> = [];
  let filed = false;
  if (requestedGroupId !== null && input.fresh && scope.threadGroups !== true) {
    notDone.push(
      `Thread groups is off on this machine, so the thread was not put in group ${requestedGroupId}.`,
    );
  } else if (initiativeId !== null && requestedGroupId !== null && input.fresh) {
    const refused = yield* threads
      .dispatch({
        type: "thread.group.set",
        // The thread's own id, so the group is set once and never again after the user moves it.
        commandId: CommandId.make(`initiative-group:${thread.id}`),
        threadId: thread.id,
        group: { id: requestedGroupId, name: initiativeId },
        expectedGroup: null,
      })
      .pipe(
        Effect.as(null),
        Effect.tapCause((cause) =>
          Effect.logWarning("Filing a launched thread in its initiative's group failed", {
            threadId: thread.id,
            initiativeId,
            cause: Cause.pretty(cause),
          }),
        ),
        Effect.catch((error) => Effect.succeed(dispatchFailure(error).message)),
        Effect.catchDefect(() => Effect.succeed(unavailable().message)),
      );
    filed = refused === null;
    if (refused !== null)
      notDone.push(`The thread was not put in group ${requestedGroupId}: ${refused}`);
  }
  // A retry can backfill the record, so compare against the original launch time.
  const recordedAt = DateTime.formatIso(thread.createdAt);
  const doneBy =
    driverDoneBy !== undefined &&
    Date.parse(driverDoneBy) > DateTime.toEpochMillis(thread.createdAt)
      ? driverDoneBy
      : undefined;
  const asked: LaunchRecord = {
    initiativeId,
    launcherThreadId: input.launcherThreadId,
    orchestratorSession: initiative?.orchestratorSession ?? null,
    providerInstance: thread.modelSelection.instanceId,
    recordedAt,
    ...(doneBy === undefined ? {} : { doneBy }),
  };
  let record = asked;
  const store = yield* Effect.serviceOption(CoordinatorStore.CoordinatorStore);
  let recorded = false;
  if (Option.isNone(store)) {
    notDone.push(
      "The coordinator store is not running on this machine, so the launch was not recorded.",
    );
  } else {
    const stored = yield* recordRepeatedLaunch(store.value, thread.id, asked).pipe(
      Effect.tapCause((cause) =>
        Effect.logWarning("Recording a driver launch failed", {
          threadId: thread.id,
          initiativeId,
          cause: Cause.pretty(cause),
        }),
      ),
      Effect.mapError((error) => error.message),
      Effect.catchDefect(() => Effect.fail("the coordinator store failed")),
      Effect.result,
    );
    if (stored._tag === "Failure") {
      notDone.push(`The launch was not recorded: ${stored.failure}`);
    } else {
      recorded = true;
      record = stored.success;
      if (
        record.initiativeId !== asked.initiativeId ||
        record.launcherThreadId !== asked.launcherThreadId ||
        record.orchestratorSession !== asked.orchestratorSession ||
        (record.doneBy ?? undefined) !== doneBy
      )
        notDone.push("This call repeated an earlier launch, whose record stays as it was.");
      if (driverDoneBy !== undefined && record.doneBy != null && record.launcherThreadId !== null) {
        const launcher = yield* threads
          .getThreadShell(record.launcherThreadId)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (launcher === null || launcher?.deletedAt != null)
          notDone.push("The launching thread is not on this machine, so it will not sleep.");
      }
      const tidying = yield* Effect.serviceOption(LauncherTidying.LauncherTidying);
      if (Option.isSome(tidying)) yield* tidying.value.launched(thread.id, record);
    }
  }
  const groupId = record.initiativeId === null ? null : initiativeGroupId(record.initiativeId);
  if (groupId === null) {
    filed = false;
  } else if (!input.fresh || groupId !== requestedGroupId) {
    filed = thread.group?.id === groupId;
    if (!filed)
      notDone.push(
        `This call repeated an earlier launch, which leaves the thread's group as it is, and the thread is not in group ${groupId}.`,
      );
  }
  if (driverDoneBy !== undefined && doneBy === undefined && record.doneBy == null) {
    notDone.push(
      "The time given has passed, so the launching thread sleeps until this thread has been quiet for a day.",
    );
  }
  const { recordedAt: _recordedAt, doneBy: recordedDoneBy, ...reported } = record;
  return {
    ...reported,
    ...(recordedDoneBy == null ? {} : { doneBy: recordedDoneBy }),
    groupId,
    recorded,
    filed,
    notDoneReason: notDone.length === 0 ? null : notDone.join(" "),
  };
});
