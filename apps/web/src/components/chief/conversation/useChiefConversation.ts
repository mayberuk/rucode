import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChiefAnswerInput, ChiefCard, ChiefSnapshot } from "@t3tools/contracts/chief";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { matchAnswer } from "@t3tools/shared/chief/answerMatch";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { useRef, useState, type RefObject } from "react";

import type { ChatComposerHandle } from "~/components/chat/ChatComposer";
import { readableFailure } from "~/components/pullRequest/pullRequestDetail.logic";
import { toastManager } from "~/components/ui/toast";
import {
  composerDraftHasNonPromptContent,
  useComposerDraftStore,
  type DraftId,
} from "~/composerDraftStore";
import {
  answerChiefCard,
  answerChiefReady,
  bringBackChiefCard,
  changeChiefAnswer,
  chiefSnapshotAtomFamily,
  sendChiefDraft,
  snoozeChiefCard,
} from "~/rpc/chief";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  answerTaken,
  chiefQuietRuns,
  decideSend,
  repeatsCard,
  type SendDecision,
} from "./chiefConversation.logic";
import { wantedQuestionAtom } from "./wantedQuestion";

type Answer = ChiefAnswerInput["answer"];
type DraftTarget = ScopedThreadRef | DraftId;

const NOT_CHIEF = Atom.make(AsyncResult.initial<ChiefSnapshot, never>()).pipe(
  Atom.withLabel("web-chief-conversation:none"),
);

/** What the message box holds, as far as it can be an answer: text and nothing else. */
function answerableLine(target: DraftTarget): string {
  const draft = useComposerDraftStore.getState().getComposerDraft(target);
  return draft === null || composerDraftHasNonPromptContent(draft) ? "" : draft.prompt;
}

function valueOf<Value>(result: AtomCommandResult<Value, unknown>): Value {
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

/** Everything Chief's chat adds to an ordinary one, or null in an ordinary one. */
export function useChiefConversation(input: {
  readonly isChief: boolean;
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly draftTarget: DraftTarget;
  readonly promptRef: RefObject<string>;
  readonly composerRef: RefObject<ChatComposerHandle | null>;
  /** Whether the message box still belongs to the chat this was called for. */
  readonly isOnScreen: () => boolean;
}) {
  const { isChief, environmentId, connected, draftTarget, promptRef, composerRef } = input;
  const gt = useGT();
  const result = useAtomValue(
    isChief ? chiefSnapshotAtomFamily({ environmentId, input: {} }) : NOT_CHIEF,
  );
  const snapshot = Option.getOrNull(AsyncResult.value(result));
  const wakeSnapshot = result._tag === "Success" ? result.value : null;
  const quietRuns = chiefQuietRuns(wakeSnapshot);
  const answerCard = useAtomCommand(answerChiefCard, { reportFailure: false });
  const snooze = useAtomCommand(snoozeChiefCard, { reportFailure: false });
  const bringBackCard = useAtomCommand(bringBackChiefCard, { reportFailure: false });
  const changeCard = useAtomCommand(changeChiefAnswer, { reportFailure: false });
  const sendDraftCard = useAtomCommand(sendChiefDraft, { reportFailure: false });
  const answerReadyWork = useAtomCommand(answerChiefReady, { reportFailure: false });

  const askedRef = useRef<{ card: ChiefCard; at: number; lineBefore: string } | null>(null);
  const answeringRef = useRef(false);
  const [answering, setAnswering] = useState(false);
  const [asking, setAsking] = useState(false);
  const [shownId, setShownId] = useState<string | null>(null);
  const [wantedId, setWantedId] = useAtom(wantedQuestionAtom);
  const [failed, setFailed] = useState<{ cardId: string; line: string } | null>(null);
  const [confirming, setConfirming] = useState<{
    cardId: string;
    line: string;
    at: number;
  } | null>(null);

  if (!isChief) return null;

  // A command issued while offline would wait and run later, on a question that may have changed.
  const online = async () => {
    if (!connected) throw new Error(gt`Chief is offline.`);
  };
  // Anything typed since the line was sent stays.
  const clearLine = (line: string) => {
    const store = useComposerDraftStore.getState();
    if (store.getComposerDraft(draftTarget)?.prompt !== line) return;
    store.setPrompt(draftTarget, "");
    if (!input.isOnScreen() || promptRef.current !== line) return;
    promptRef.current = "";
    composerRef.current?.resetCursorState();
  };
  const answer = async (card: ChiefCard, given: Answer, line: string | null) => {
    await online();
    const returned = valueOf(
      await answerCard({ environmentId, input: { cardId: card.id, answer: given } }),
    );
    if (line !== null && answerTaken(returned, given)) clearLine(line);
  };
  const answerTyped = (card: ChiefCard, given: Answer, line: string) => {
    answeringRef.current = true;
    setAnswering(true);
    setFailed(null);
    const settle = (failure: { cardId: string; line: string } | null) => {
      answeringRef.current = false;
      setAnswering(false);
      setFailed(failure);
    };
    void answer(card, given, line).then(
      () => settle(null),
      () => settle({ cardId: card.id, line }),
    );
  };
  const reopen = (cardId: string, reopened: Promise<unknown>, title: string) => {
    setWantedId(cardId);
    reopened.catch((error: unknown) => {
      setWantedId(null);
      toastManager.add({
        type: "error",
        title,
        description: readableFailure(error, "") || undefined,
      });
    });
  };

  return {
    environmentId,
    snapshot,
    connected,
    draftTarget,
    answering,
    /** Whether a question is on screen for a typed line to answer. */
    asking,
    shownId,
    wantedId,
    failed,
    /** The typed line whose answer is sent only when it is sent again. */
    confirming,
    stopConfirming: () => setConfirming(null),
    quietRuns,
    hidesMessage: (message: { readonly id: string; readonly text: string }) =>
      repeatsCard(message, snapshot?.cards ?? null),
    /** The shelf says which question is on screen; only that one can be answered by typing. */
    onAsked: (card: ChiefCard | null, line: string) => {
      const before = askedRef.current;
      if (card === null) askedRef.current = null;
      else if (before?.card.id === card.id) askedRef.current = { ...before, card };
      else askedRef.current = { card, at: Date.now(), lineBefore: line };
      setAsking(card !== null);
      setConfirming((held) => (held?.cardId === card?.id && held?.line === line ? held : null));
      if (card === null) return;
      setShownId(card.id);
      setWantedId((wanted) => (wanted === card.id ? null : wanted));
    },
    show: setShownId,
    /** Answers with the composer's line if it is an answer. Only a "message" is left to send. */
    takeLine: (): SendDecision["kind"] => {
      const asked = askedRef.current;
      const line = answerableLine(draftTarget);
      const held =
        confirming?.cardId === asked?.card.id && confirming?.line === line ? confirming : null;
      const decision = decideSend({
        question: asked && {
          card: asked.card,
          shownForMs: Date.now() - asked.at,
          lineIsOlder: line === asked.lineBefore,
          confirmingForMs: held && Date.now() - held.at,
        },
        line,
        answering: answeringRef.current,
      });
      if (asked && decision.kind === "confirm") {
        setConfirming({ cardId: asked.card.id, line, at: Date.now() });
      }
      if (asked && decision.kind === "answer") answerTyped(asked.card, decision.answer, line);
      return decision.kind;
    },
    pressAnswer: (
      card: ChiefCard,
      pressed: { kind: "option"; optionKey: string } | { kind: "you-decide" },
      /** What the message box holds for this question. */
      line: string,
    ) => {
      setFailed(null);
      const optionKey = pressed.kind === "option" ? pressed.optionKey : null;
      const typed = matchAnswer(card.options, line);
      // A line that said the same is used up, or it would light up on the next question.
      const same =
        typed?.kind === pressed.kind && (typed.kind !== "option" || typed.key === optionKey);
      return answer(card, { kind: pressed.kind, optionKey, text: null }, same ? line : null);
    },
    later: async (cardId: string, until: string) => {
      await online();
      valueOf(await snooze({ environmentId, input: { cardId, until } }));
    },
    bringBack: (cardId: string) =>
      reopen(
        cardId,
        online()
          .then(() => bringBackCard({ environmentId, input: { cardId } }))
          .then(valueOf),
        gt`Couldn't bring the question back`,
      ),
    changeAnswer: (cardId: string) =>
      reopen(
        cardId,
        online()
          .then(() => changeCard({ environmentId, input: { cardId } }))
          .then(valueOf),
        gt`Couldn't change the answer`,
      ),
    sendDraft: async (cardId: string) => {
      await online();
      valueOf(await sendDraftCard({ environmentId, input: { cardId } }));
    },
    answerReady: async (
      threadId: Parameters<typeof answerReadyWork>[0]["input"]["threadId"],
      works: boolean,
      text?: string,
    ) => {
      await online();
      valueOf(
        await answerReadyWork({
          environmentId,
          input: { threadId, works, ...(text === undefined ? {} : { text }) },
        }),
      );
    },
    /** Starts a line only in an empty message box. */
    startLine: (text: string) => {
      if (promptRef.current.trim() === "") composerRef.current?.insertTextAtEnd(text);
    },
  };
}

export type ChiefConversation = NonNullable<ReturnType<typeof useChiefConversation>>;
