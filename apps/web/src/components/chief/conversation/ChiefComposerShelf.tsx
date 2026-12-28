import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { parsePullRequestReference } from "@t3tools/client-runtime/pull-request-link-input";
import { openQuestions } from "@t3tools/client-runtime/state/chief/view";
import type { ReadyToTryItem } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useLayoutEffect, useState, type ReactNode } from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { useChatCanvas } from "~/components/chat/ChatCanvasContext";
import { ComposerBanner } from "~/components/chat/ComposerBanner";
import { useQuestionInbox } from "~/components/needsYou/useQuestionInbox";
import { sidebarProfilesAtom } from "~/components/sidebar/profiles/useSidebarProfiles";
import { toastManager } from "~/components/ui/toast";
import { composerDraftHasNonPromptContent, useComposerThreadDraft } from "~/composerDraftStore";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useNowMinute } from "~/hooks/useNowMinute";
import { selectThreadPanelOpen, useRightPanelStore } from "~/rightPanelStore";
import { buildThreadRouteParams } from "~/threadRoutes";

import { shownQuestion } from "./chiefConversation.logic";
import { DraftMessage } from "./DraftMessage";
import { QuestionList } from "./QuestionList";
import { NotSent, QuestionStrip } from "./QuestionStrip";
import { ReadyCard } from "./ReadyCard";
import type { ChiefConversation } from "./useChiefConversation";

const readyKey = (item: ReadyToTryItem) => `${item.threadId}:${item.reportedAt}`;

/** What Chief is waiting on, attached to the message box: one thing at a time. */
export function ChiefComposerShelf({
  chief,
  typingElsewhere,
  timestampFormat,
  onFocusMessageBox,
}: {
  chief: ChiefConversation;
  /** The text is for something else, such as a queued message being edited. */
  typingElsewhere: boolean;
  timestampFormat: TimestampFormat;
  onFocusMessageBox: () => void;
}) {
  const now = `${useNowMinute()}:00Z`;
  const profiles = useAtomValue(sidebarProfilesAtom);
  const { ready } = useQuestionInbox().view;
  const draft = useComposerThreadDraft(chief.draftTarget);
  const typed = typingElsewhere || composerDraftHasNonPromptContent(draft) ? "" : draft.prompt;
  const [listOpen, setListOpen] = useState(false);
  const [notQuite, setNotQuite] = useState<ReadonlySet<string>>(() => new Set());

  const phone = useMediaQuery("max-sm");
  const panelKind = useChatCanvas()?.detailsCardPlacement != null ? "inline" : "popover";
  const panelOpen = useRightPanelStore(
    (state) =>
      chief.snapshot?.chiefThreadId != null &&
      selectThreadPanelOpen(
        state.threadPanelVisibilityByThreadKey,
        scopeThreadRef(chief.environmentId, chief.snapshot.chiefThreadId),
        panelKind,
      ),
  );

  const cards = chief.snapshot?.cards ?? [];
  const { current, later } = openQuestions(cards, now);
  const question = shownQuestion(current, [chief.wantedId, chief.shownId]);
  const showsList = listOpen && current.length + later.length > 0;
  const asked = showsList || typingElsewhere ? null : question;
  const { onAsked } = chief;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the send handler which question is on screen once it is
  useLayoutEffect(() => {
    onAsked(asked, typed);
  }, [asked, typed, onAsked]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- nothing can be answered by typing once the shelf is gone
  useLayoutEffect(() => () => onAsked(null, ""), [onAsked]);

  if (showsList) {
    return (
      <QuestionList
        current={current}
        later={later}
        comingUp={chief.snapshot?.comingUp ?? []}
        workspaces={profiles}
        timestampFormat={timestampFormat}
        onPick={chief.show}
        onBringBack={chief.bringBack}
        onClose={() => setListOpen(false)}
        onFocusMessageBox={onFocusMessageBox}
      />
    );
  }

  if (question) {
    const index = current.indexOf(question);
    const failed = chief.failed?.cardId === question.id && chief.failed.line === typed;
    return (
      <>
        <QuestionStrip
          card={question}
          index={index}
          total={current.length}
          typed={typed}
          confirmsTyped={
            chief.confirming?.cardId === question.id && chief.confirming.line === typed
          }
          onStopConfirmingTyped={chief.stopConfirming}
          workspace={profiles.find(({ id }) => id === question.workspaceId)}
          timestampFormat={timestampFormat}
          onAnswer={(answer) => chief.pressAnswer(question, answer, typed)}
          onLater={(until) => chief.later(question.id, until)}
          onOpenList={() => setListOpen(true)}
          onStep={(by) => {
            const next = current[(index + by + current.length) % current.length];
            if (next) chief.show(next.id);
          }}
          onFocusMessageBox={onFocusMessageBox}
        />
        {failed ? (
          <Shelf>
            <NotSent
              onRetry={() => {
                chief.takeLine();
                onFocusMessageBox();
              }}
            />
          </Shelf>
        ) : null}
      </>
    );
  }

  const message = cards.find((card) => card.kind === "message" && card.status === "open");
  if (message) {
    return (
      <Shelf>
        <WaitingDraft chief={chief} card={message} onFocusMessageBox={onFocusMessageBox} />
      </Shelf>
    );
  }

  const work = ready.find(
    (item) =>
      item.environmentId === chief.environmentId &&
      item.doneAt === null &&
      item.agedOutAt === null &&
      !notQuite.has(readyKey(item)),
  );
  // The open panel already lists it beside the chat; on a phone the panel covers the chat instead.
  if (!work || (panelOpen && !phone)) return null;
  return (
    <Shelf>
      <ReadyWork
        chief={chief}
        item={work}
        onNotQuite={() => setNotQuite((all) => new Set(all).add(readyKey(work)))}
      />
    </Shelf>
  );
}

function Shelf({ children }: { children: ReactNode }) {
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root density="spacious">{children}</ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

function WaitingDraft({
  chief,
  card,
  onFocusMessageBox,
}: {
  chief: ChiefConversation;
  card: Parameters<typeof DraftMessage>[0]["card"];
  onFocusMessageBox: () => void;
}) {
  const gt = useGT();
  const who = card.draft?.to ?? "";
  return (
    <DraftMessage
      card={card}
      onSend={() => chief.sendDraft(card.id)}
      onChange={() => {
        chief.startLine(gt`Change the message to ${{ who }}: `);
        onFocusMessageBox();
      }}
      onFocusMessageBox={onFocusMessageBox}
    />
  );
}

function ReadyWork({
  chief,
  item,
  onNotQuite,
}: {
  chief: ChiefConversation;
  item: ReadyToTryItem;
  onNotQuite: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const openLink = useOpenLink(null);
  // A pull request shows the code, which is no way to try the work.
  const link =
    item.link !== null &&
    /^https?:\/\//i.test(item.link) &&
    parsePullRequestReference(item.link) === null
      ? item.link
      : null;
  return (
    <ReadyCard
      item={item}
      onOpen={() => {
        if (link === null) {
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(chief.environmentId, item.threadId)),
          });
          return;
        }
        openLink(link).catch(() =>
          toastManager.add({ type: "error", title: gt`Could not open the link` }),
        );
      }}
      onAnswer={async (works, text) => {
        await chief.answerReady(item.threadId, works, text);
        if (!works) onNotQuite();
      }}
    />
  );
}
