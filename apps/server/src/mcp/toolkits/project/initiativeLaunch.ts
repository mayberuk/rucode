import { CommandId, type OrchestrationV2AppThread, type ThreadId } from "@t3tools/contracts";
import type { Tool } from "effect/ai";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as LauncherTidying from "../../../coordinator/LauncherTidying.ts";
import {
  initiativeGroupId,
  type LaunchRecord,
  recordLaunch,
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
 * The thread to record as the launcher. The server later snoozes and settles it with its own
 * authority, so a caller may only name a thread it could organize itself.
 */
export const launcherFor = Effect.fn("mcp.launcherFor")(function* (
  context: Caller,
  initiative: Initiative | undefined,
) {
  if (initiative === undefined) return null;
  if (initiative.launcherThreadId !== undefined) {
    yield* McpToolAccess.assertMayWriteThread(context, initiative.launcherThreadId);
    return initiative.launcherThreadId;
  }
  if (context.caller !== undefined) return context.caller.id;
  // The peer reports its sender, which normally lives there. An id that names a thread here is
  // no request to act on it, so a refusal drops the launcher rather than the launch.
  const sender = context.scope.client?.senderThread?.threadId;
  return sender === undefined
    ? null
    : yield* McpToolAccess.assertMayWriteThread(context, sender).pipe(
        Effect.as(sender),
        Effect.orElseSucceed(() => null),
      );
});

// Never fails: the thread has already launched, so the result reports what was not done instead.
export const recordInitiativeLaunch = Effect.fn("mcp.recordInitiativeLaunch")(function* (input: {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly threads: ThreadManagementService["Service"];
  readonly thread: Pick<OrchestrationV2AppThread, "id" | "modelSelection" | "group" | "createdAt">;
  readonly initiative: Initiative;
  readonly launcherThreadId: ThreadId | null;
  readonly fresh: boolean;
}) {
  const { scope, threads, thread, initiative } = input;
  let groupId = initiativeGroupId(initiative.initiativeId);
  const notDone: Array<string> = [];
  let filed = false;
  if (input.fresh && scope.threadGroups !== true) {
    notDone.push(
      `Thread groups is off on this machine, so the thread was not put in group ${groupId}.`,
    );
  } else if (input.fresh) {
    const refused = yield* threads
      .dispatch({
        type: "thread.group.set",
        // The thread's own id, so the group is set once and never again after the user moves it.
        commandId: CommandId.make(`initiative-group:${thread.id}`),
        threadId: thread.id,
        group: { id: groupId, name: initiative.initiativeId },
        expectedGroup: null,
      })
      .pipe(
        Effect.as(null),
        Effect.tapCause((cause) =>
          Effect.logWarning("Filing a launched thread in its initiative's group failed", {
            threadId: thread.id,
            initiativeId: initiative.initiativeId,
            cause: Cause.pretty(cause),
          }),
        ),
        Effect.catch((error) => Effect.succeed(dispatchFailure(error).message)),
        Effect.catchDefect(() => Effect.succeed(unavailable().message)),
      );
    filed = refused === null;
    if (refused !== null) notDone.push(`The thread was not put in group ${groupId}: ${refused}`);
  }
  let record: LaunchRecord = {
    initiativeId: initiative.initiativeId,
    launcherThreadId: input.launcherThreadId,
    orchestratorSession: initiative.orchestratorSession ?? null,
    providerInstance: thread.modelSelection.instanceId,
    // A repeat writes a record only when the first write failed; the launch was when the thread began.
    recordedAt: DateTime.formatIso(input.fresh ? yield* DateTime.now : thread.createdAt),
  };
  const store = yield* Effect.serviceOption(CoordinatorStore.CoordinatorStore);
  let recorded = false;
  if (Option.isNone(store)) {
    notDone.push(
      "The coordinator store is not running on this machine, so the launch was not recorded.",
    );
  } else {
    const failed = yield* Effect.gen(function* () {
      if (input.fresh) return yield* recordLaunch(store.value, thread.id, record);
      const asked = record;
      record = yield* recordRepeatedLaunch(store.value, thread.id, asked);
      if (
        record.initiativeId !== asked.initiativeId ||
        record.launcherThreadId !== asked.launcherThreadId ||
        record.orchestratorSession !== asked.orchestratorSession
      )
        notDone.push("This call repeated an earlier launch, whose record stays as it was.");
    }).pipe(
      Effect.as(null),
      Effect.tapCause((cause) =>
        Effect.logWarning("Recording an initiative's launch failed", {
          threadId: thread.id,
          initiativeId: initiative.initiativeId,
          cause: Cause.pretty(cause),
        }),
      ),
      Effect.catch((error) => Effect.succeed(error.message)),
      Effect.catchDefect(() => Effect.succeed("the coordinator store failed")),
    );
    recorded = failed === null;
    if (failed !== null) notDone.push(`The launch was not recorded: ${failed}`);
    const tidying = yield* Effect.serviceOption(LauncherTidying.LauncherTidying);
    if (recorded && Option.isSome(tidying)) yield* tidying.value.launched(thread.id, record);
  }
  if (!input.fresh) {
    groupId = initiativeGroupId(record.initiativeId);
    filed = thread.group?.id === groupId;
    if (!filed)
      notDone.push(
        `This call repeated an earlier launch, which leaves the thread's group as it is, and the thread is not in group ${groupId}.`,
      );
  }
  const { recordedAt: _recordedAt, ...reported } = record;
  return {
    ...reported,
    groupId,
    recorded,
    filed,
    notDoneReason: notDone.length === 0 ? null : notDone.join(" "),
  };
});
