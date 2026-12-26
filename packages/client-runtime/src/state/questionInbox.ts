import { type EnvironmentId, type QuestionInboxState, WS_METHODS } from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Stream from "effect/Stream";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** The defect a server answers with when it does not have the call at all. */
const isOlderServer = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) => reason._tag === "Die" && String(reason.defect).startsWith("Unknown request tag:"),
  );

const perQuestion = {
  mode: "singleFlight",
  key: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly id: string };
  }) => JSON.stringify([target.environmentId, target.input.id]),
} as const;

const perThread = {
  mode: "singleFlight",
  key: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly threadId: string };
  }) => JSON.stringify([target.environmentId, target.input.threadId]),
} as const;

export function createQuestionInboxEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    /** A null value means the environment's server has no list; loading has no value yet. */
    stateAtomFamily: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:question-inbox:state",
      tag: WS_METHODS.questionInboxSubscribe,
      transform: (stream) =>
        stream.pipe(
          Stream.map((state): QuestionInboxState | null => state),
          Stream.catchCause((cause) =>
            isOlderServer(cause) ? Stream.succeed(null) : Stream.failCause(cause),
          ),
        ),
    }),
    answer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:question-inbox:answer",
      tag: WS_METHODS.questionInboxAnswer,
      concurrency: perQuestion,
    }),
    notNeeded: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:question-inbox:not-needed",
      tag: WS_METHODS.questionInboxNotNeeded,
      concurrency: perQuestion,
    }),
    undo: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:question-inbox:undo",
      tag: WS_METHODS.questionInboxUndo,
      concurrency: perQuestion,
    }),
    readyDone: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:question-inbox:ready-done",
      tag: WS_METHODS.readyToTryDone,
      concurrency: perThread,
    }),
    readyUndoDone: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:question-inbox:ready-undo-done",
      tag: WS_METHODS.readyToTryUndoDone,
      concurrency: perThread,
    }),
    readyOlder: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:question-inbox:ready-older",
      tag: WS_METHODS.readyToTryOlder,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId }) => environmentId,
      },
    }),
    keptSummary: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:question-inbox:kept-summary",
      tag: WS_METHODS.threadKeptSummary,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.completedAt]),
      },
    }),
  } as const;
}
