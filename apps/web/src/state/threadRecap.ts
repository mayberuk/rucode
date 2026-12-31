import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  newRecapMessageCount,
  type ThreadRecapVcsStatus,
} from "@t3tools/client-runtime/state/thread-recap";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ThreadRecap, ThreadRecapError } from "@t3tools/contracts/threadRecap";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { getMessages, msg, type M } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentThreadDetails } from "./threads";
import { vcsEnvironment } from "./vcs";

export const generateThreadRecap = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:thread-recap:generate",
  tag: WS_METHODS.threadRecapGenerate,
});

// Providers give up on a text generation after three minutes; waiting a little longer lets
// their own error arrive first, and still ends a request whose reply was lost.
const RECAP_REQUEST_TIMEOUT = Duration.seconds(200);

export interface ThreadRecapFailure {
  readonly reason: ThreadRecapError["reason"];
  readonly detail: string;
}

export interface ThreadRecapMemo {
  readonly open: boolean;
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly result: ThreadRecap | null;
  readonly error: ThreadRecapFailure | null;
}

const CLOSED: ThreadRecapMemo = { open: false, status: "idle", result: null, error: null };

// Kept across thread switches so an up-to-date recap shows again without another model call.
export const threadRecapAtom = Atom.family((_threadKey: string) =>
  Atom.make(CLOSED).pipe(Atom.keepAlive),
);

export const threadRecapNewMessageCountAtom = Atom.family((threadKey: string) => {
  const threadRef = parseScopedThreadKey(threadKey);
  return Atom.make((get) => {
    const result = get(threadRecapAtom(threadKey)).result;
    if (threadRef === null || result === null) return 0;
    const thread = get(environmentThreadDetails.quietThreadAtom(threadRef));
    return thread === null
      ? 0
      : newRecapMessageCount(
          thread.projection.messages,
          result.newestMessageAt ?? result.generatedAt,
        );
  });
});

function isThreadRecapError(error: unknown): error is ThreadRecapError {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "ThreadRecapError"
  );
}

function failureOf(
  result: Extract<AtomCommandResult<ThreadRecap, unknown>, { readonly _tag: "Failure" }>,
  m: M,
): ThreadRecapFailure {
  if (isAtomCommandInterrupted(result)) return { reason: "failed", detail: "" };
  const error = squashAtomCommandFailure(result);
  if (isThreadRecapError(error)) return { reason: error.reason, detail: error.detail };
  return { reason: "failed", detail: thrownErrorMessage(error, m) ?? "" };
}

/** Asks the server for a new recap. The card shows it, or why there is none, when it settles. */
export async function writeThreadRecap(
  registry: AtomRegistry.AtomRegistry,
  threadRef: ScopedThreadRef,
): Promise<void> {
  const atom = threadRecapAtom(scopedThreadKey(threadRef));
  registry.update(atom, (memo): ThreadRecapMemo => ({
    ...memo,
    open: true,
    status: "loading",
    error: null,
  }));
  const outcome = await Effect.runPromise(
    Effect.promise((signal) =>
      runAtomCommand(
        registry,
        generateThreadRecap,
        { environmentId: threadRef.environmentId, input: { threadId: threadRef.threadId } },
        { reportFailure: false, signal },
      ),
    ).pipe(Effect.timeoutOption(RECAP_REQUEST_TIMEOUT)),
  );
  const m = await getMessages();
  registry.update(atom, (memo): ThreadRecapMemo => {
    if (Option.isNone(outcome)) {
      return {
        ...memo,
        status: "error",
        error: { reason: "failed", detail: m(msg("The model didn't answer in time.")) },
      };
    }
    const result = outcome.value;
    return result._tag === "Success"
      ? { ...memo, status: "ready", result: result.value, error: null }
      : { ...memo, status: "error", error: failureOf(result, m) };
  });
}

export function openThreadRecap(
  registry: AtomRegistry.AtomRegistry,
  threadRef: ScopedThreadRef,
): void {
  const threadKey = scopedThreadKey(threadRef);
  const atom = threadRecapAtom(threadKey);
  const memo = registry.get(atom);
  if (
    memo.status === "loading" ||
    (memo.result !== null && registry.get(threadRecapNewMessageCountAtom(threadKey)) === 0)
  ) {
    registry.set(atom, { ...memo, open: true });
    return;
  }
  void writeThreadRecap(registry, threadRef);
}

export function closeThreadRecap(
  registry: AtomRegistry.AtomRegistry,
  threadRef: ScopedThreadRef,
): void {
  registry.update(threadRecapAtom(scopedThreadKey(threadRef)), (memo) => ({
    ...memo,
    open: false,
  }));
}

/** Only the counts the recap shows, so other status changes don't re-render the card. */
export const threadRecapVcsStatusAtom = Atom.family(
  (status: ReturnType<typeof vcsEnvironment.status>) =>
    Atom.map(status, (result): ThreadRecapVcsStatus | null => {
      const data = AsyncResult.getOrElse(result, () => null);
      if (data === null || !data.isRepo) return null;
      const { workingTree } = data;
      return {
        fileCount: workingTree.fileCount ?? workingTree.files.length,
        insertions: workingTree.insertions,
        deletions: workingTree.deletions,
      };
    }).pipe(Atom.withEquality(Equal.equals)),
);
