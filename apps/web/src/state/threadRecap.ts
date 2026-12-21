import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/models";
import {
  newestRecapMessageId,
  type ThreadRecapVcsStatus,
} from "@t3tools/client-runtime/state/thread-recap";
import {
  WS_METHODS,
  type ScopedThreadRef,
  type ThreadRecap,
  type ThreadRecapError,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { m } from "../i18n/messages";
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

// Kept across thread switches so a recap still covering the newest message shows again for free.
export const threadRecapAtom = Atom.family((_threadKey: string) =>
  Atom.make(CLOSED).pipe(Atom.keepAlive),
);

/**
 * The newest message a recap would cover, from the loaded thread detail; undefined until the
 * detail loads. The shell's latestVisibleMessage cannot stand in: the server leaves it null.
 */
export const threadRecapNewestMessageIdAtom = Atom.family(
  (thread: Atom.Atom<EnvironmentThreadStructure | null>) =>
    Atom.map(thread, (value) =>
      value === null ? undefined : newestRecapMessageId(value.projection.messages),
    ),
);

/** The memo's recap while it still covers the newest message, or while messages are not loaded. */
export function currentThreadRecap(
  memo: ThreadRecapMemo,
  newestMessageId: string | null | undefined,
): ThreadRecap | null {
  if (memo.result === null) return null;
  return newestMessageId === undefined || memo.result.newestMessageId === newestMessageId
    ? memo.result
    : null;
}

function readNewestMessageId(registry: AtomRegistry.AtomRegistry, threadRef: ScopedThreadRef) {
  return registry.get(
    threadRecapNewestMessageIdAtom(environmentThreadDetails.quietThreadAtom(threadRef)),
  );
}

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
      : { ...memo, status: "error", error: failureOf(result) };
  });
}

/**
 * Opens the thread's recap card. It writes a recap unless one already covers the newest message
 * or one is being written.
 */
export function openThreadRecap(
  registry: AtomRegistry.AtomRegistry,
  threadRef: ScopedThreadRef,
): void {
  const atom = threadRecapAtom(scopedThreadKey(threadRef));
  const memo = registry.get(atom);
  if (
    memo.status === "loading" ||
    currentThreadRecap(memo, readNewestMessageId(registry, threadRef)) !== null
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
