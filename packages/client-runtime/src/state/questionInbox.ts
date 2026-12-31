import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type {
  KeptSummaryInput,
  KeptSummaryResult,
  QuestionInboxState,
} from "@t3tools/contracts/questionInbox";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** The defect a server answers with when it does not have the call at all. */
const isOlderServer = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) => reason._tag === "Die" && String(reason.defect).startsWith("Unknown request tag:"),
  );

/**
 * Null while the server has no list. The defect ends the subscription, so this subscribes again
 * once the environment has another session: its server may have been updated.
 */
const nullOnOlderServer = <E, R>(
  stream: Stream.Stream<QuestionInboxState, E, R>,
): Stream.Stream<QuestionInboxState | null, E, R | EnvironmentSupervisor> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { session } = yield* EnvironmentSupervisor;
      const current = Option.getOrNull(yield* SubscriptionRef.get(session));
      const nextSession = SubscriptionRef.changes(session).pipe(
        Stream.filter((next) => Option.isSome(next) && next.value !== current),
        Stream.take(1),
      );
      return stream.pipe(
        Stream.map((state): QuestionInboxState | null => state),
        Stream.catchCause((cause) =>
          isOlderServer(cause)
            ? Stream.concat(
                Stream.succeed(null),
                Stream.flatMap(nextSession, () => nullOnOlderServer(stream)),
              )
            : Stream.failCause(cause),
        ),
      );
    }),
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

/** What to ask for when this item is a compaction whose kept text can be opened, else null. */
export function keptSummaryTarget(
  projected: OrchestrationV2ProjectedTurnItem | undefined,
): KeptSummaryInput | null {
  const item = projected?.item;
  if (item?.type !== "compaction" || item.driver !== "claudeAgent") return null;
  if (item.status !== "completed" || item.completedAt === null) return null;
  // An inherited row's text is in the transcript of the thread that compacted.
  return {
    threadId: projected!.sourceThreadId,
    completedAt: DateTime.formatIso(item.compactedAt ?? item.completedAt),
  };
}

export type KeptSummaryAnswer =
  | { readonly status: "failed" }
  | { readonly status: "empty" }
  | { readonly status: "text"; readonly text: string };

/** What a finished request shows. A server without the call is a failure like any other. */
export function keptSummaryAnswer(
  result: AsyncResult.AsyncResult<KeptSummaryResult, unknown>,
): KeptSummaryAnswer {
  if (!AsyncResult.isSuccess(result)) return { status: "failed" };
  const { text } = result.value;
  return text?.trim() ? { status: "text", text } : { status: "empty" };
}

/** A phone's kept texts, held outside its sheets so reopening one does not ask again. */
export function createKeptSummaryStore() {
  const answers = new Map<string, KeptSummaryAnswer>();
  const asking = new Set<string>();
  const listeners = new Set<() => void>();
  const keyOf = (environmentId: EnvironmentId, target: KeptSummaryInput) =>
    JSON.stringify([environmentId, target.threadId, target.completedAt]);
  const changed = () => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Undefined until the server has answered. */
    peek: (environmentId: EnvironmentId, target: KeptSummaryInput) =>
      answers.get(keyOf(environmentId, target)),
    /** Asks unless an answer is held or on its way. A failure is asked again. */
    load: async (
      environmentId: EnvironmentId,
      target: KeptSummaryInput,
      ask: (request: {
        readonly environmentId: EnvironmentId;
        readonly input: KeptSummaryInput;
      }) => Promise<AsyncResult.AsyncResult<KeptSummaryResult, unknown>>,
    ) => {
      const key = keyOf(environmentId, target);
      const held = answers.get(key);
      if (asking.has(key) || (held && held.status !== "failed")) return;
      asking.add(key);
      answers.delete(key);
      changed();
      const answer = keptSummaryAnswer(await ask({ environmentId, input: target }));
      asking.delete(key);
      answers.set(key, answer);
      changed();
    },
  };
}

export function createQuestionInboxEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    /** A null value means the environment's server has no list; loading has no value yet. */
    stateAtomFamily: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:question-inbox:state",
      tag: WS_METHODS.questionInboxSubscribe,
      transform: nullOnOlderServer,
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
