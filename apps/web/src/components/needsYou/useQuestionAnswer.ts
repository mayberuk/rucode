import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { QuestionInboxError } from "@t3tools/contracts/questionInbox";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentConnected } from "~/state/environments";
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

/** Hears of what the server took, before it is recorded. A null option closed the question. */
export type AnswerListener = (
  event:
    | { readonly kind: "given"; readonly optionKey: string | null }
    | { readonly kind: "undone" },
) => void;

export function useQuestionAnswer(question: InboxQuestion, onAnswer?: AnswerListener) {
  const { environmentId, id, pending, progress } = question;
  const gt = useGT();
  // The list can arrive before the host says what this client may do. The buttons stay until it
  // refuses, and a press made before then waits for its word.
  const readOnly = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const offline = !useEnvironmentConnected(environmentId);
  const answer = useAtomCommand(questionInboxEnvironment.answer, { reportFailure: false });
  const notNeeded = useAtomCommand(questionInboxEnvironment.notNeeded, { reportFailure: false });
  const undo = useAtomCommand(questionInboxEnvironment.undo, { reportFailure: false });
  const [request, setRequest] = useState<Request>(IDLE);
  const [closing, setClosing] = useState(false);

  // A server that restarted has forgotten an answer it took but had not recorded.
  const [wasOffline, setWasOffline] = useState(offline);
  if (offline !== wasOffline) {
    setWasOffline(offline);
    if (!offline && request.kind === "sent") setRequest(IDLE);
  }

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

  const send = async (
    run: () => Promise<AtomCommandResult<unknown, unknown>>,
    event: Parameters<AnswerListener>[0],
  ) => {
    const undoing = event.kind === "undone";
    setRequest({ kind: "sending", undoing });
    const result = await run();
    const before = { pending, progress };
    if (result._tag === "Success") {
      setRequest({ kind: "sent", undoing, before });
      onAnswer?.(event);
    } else {
      setRequest({ kind: "refused", undoing, before, error: squashAtomCommandFailure(result) });
    }
  };

  const refused = request.kind === "refused" && isInboxError(request.error) ? request.error : null;
  const problem = () => {
    if (busy) return null;
    if (request.kind !== "refused") {
      if (pending !== null || progress?.status !== "failed") return null;
      return progress.detail ?? gt`The answer wasn't recorded. Try again.`;
    }
    if (refused?.reason === "nowhere-to-answer") {
      if (question.threads.length === 0) {
        return gt`No chat can take this yet. Choose “Make this Chief” in a chat's menu, then try again.`;
      }
      return closing
        ? gt`This can't be closed from here. Tell the agent in its chat.`
        : gt`This can't be saved from here. Answer in its chat.`;
    }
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
    offline,
    /** An answer is on its way, so no other may be given. */
    busy,
    recording,
    /** The question is being closed, so there is no answer to speak of. */
    closing,
    undoing: request.kind === "sending" || request.kind === "sent",
    problem: problem(),
    answer: (optionKey: string, note: string | null = null) => {
      setClosing(false);
      const input = note === null ? { id, optionKey } : { id, optionKey, note };
      void send(() => answer({ environmentId, input }), { kind: "given", optionKey });
    },
    drop: () => {
      setClosing(true);
      void send(() => notNeeded({ environmentId, input: { id } }), {
        kind: "given",
        optionKey: null,
      });
    },
    undo: () => void send(() => undo({ environmentId, input: { id } }), { kind: "undone" }),
  };
}

export type QuestionAnswer = ReturnType<typeof useQuestionAnswer>;
