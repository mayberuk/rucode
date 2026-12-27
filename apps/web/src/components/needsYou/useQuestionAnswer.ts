import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, QuestionInboxError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useState } from "react";

import { toastManager } from "~/components/ui/toast";
import { questionInboxEnvironment } from "~/state/questionInbox";
import { useEnvironmentScopeDenied } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import type { InboxQuestion } from "./useQuestionInbox";

type Progress = Pick<InboxQuestion, "pending" | "progress">;

type Request =
  | { readonly kind: "idle" }
  | { readonly kind: "sending"; readonly undoing: boolean }
  | { readonly kind: "sent"; readonly undoing: boolean; readonly before: Progress }
  | {
      readonly kind: "refused";
      readonly undoing: boolean;
      readonly before: Progress;
      readonly error: unknown;
    };

const IDLE: Request = { kind: "idle" };
const isInboxError = Schema.is(QuestionInboxError);

/** `onAnswered` runs once the server took an answer, before it is recorded. */
export function useQuestionAnswer(question: InboxQuestion, onAnswered?: () => void) {
  const { environmentId, id, pending, progress } = question;
  const gt = useGT();
  // The list can arrive before the host says what this client may do. The buttons stay until it
  // refuses, and a press made before then waits for its word.
  const readOnly = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const answer = useAtomCommand(questionInboxEnvironment.answer, { reportFailure: false });
  const notNeeded = useAtomCommand(questionInboxEnvironment.notNeeded, { reportFailure: false });
  const undo = useAtomCommand(questionInboxEnvironment.undo, { reportFailure: false });
  const [request, setRequest] = useState<Request>(IDLE);
  const [closing, setClosing] = useState(false);

  // The list has moved past the request, so neither it nor its refusal holds any more.
  if (
    (request.kind === "sent" || request.kind === "refused") &&
    (request.undoing ? pending?.until !== request.before.pending?.until : pending !== null)
  ) {
    setRequest(IDLE);
  }

  const recording =
    pending === null &&
    (progress?.status === "recording" ||
      // Any environment's change rebuilds the question itself, so only its progress tells.
      (request.kind === "sent" && (progress === null || progress === request.before.progress)));
  const busy = recording || (request.kind === "sending" && !request.undoing);

  const send = async (run: () => Promise<AtomCommandResult<unknown, unknown>>, undoing = false) => {
    setRequest({ kind: "sending", undoing });
    const result = await run();
    const before = { pending, progress };
    if (result._tag === "Success") {
      setRequest({ kind: "sent", undoing, before });
      if (!undoing) onAnswered?.();
    } else {
      setRequest({ kind: "refused", undoing, before, error: squashAtomCommandFailure(result) });
    }
    return result._tag === "Success";
  };

  const drop = async () => {
    setClosing(true);
    if (await send(() => notNeeded({ environmentId, input: { id } }))) {
      toastManager.add({ type: "success", title: gt`Closed. Nothing was picked.` });
    }
  };

  const refused = request.kind === "refused" && isInboxError(request.error) ? request.error : null;
  const problem = () => {
    if (busy) return null;
    if (request.kind !== "refused") {
      if (pending !== null || progress?.status !== "failed") return null;
      return progress.detail ?? gt`The answer wasn't recorded. Try again.`;
    }
    if (refused?.reason === "nowhere-to-answer") return gt`Open the thread to answer`;
    if (refused?.detail) return refused.detail;
    if (refused?.reason === "closed") return gt`This question is already closed`;
    if (refused?.reason === "too-late") return gt`Too late to undo`;
    if (refused?.reason === "dp-missing") return gt`dispatch is not installed`;
    return request.undoing
      ? gt`Couldn't undo. Try again.`
      : gt`The answer wasn't recorded. Try again.`;
  };

  return {
    readOnly,
    /** An answer is on its way, so no other may be given. */
    busy,
    recording,
    /** The question is being closed, so there is no answer to speak of. */
    closing,
    undoing: request.kind === "sending" || request.kind === "sent",
    problem: problem(),
    mustOpenThread: !busy && refused?.reason === "nowhere-to-answer",
    answer: (optionKey: string) => {
      setClosing(false);
      void send(() => answer({ environmentId, input: { id, optionKey } }));
    },
    drop: () => void drop(),
    undo: () => void send(() => undo({ environmentId, input: { id } }), true),
  };
}

export type QuestionAnswer = ReturnType<typeof useQuestionAnswer>;
