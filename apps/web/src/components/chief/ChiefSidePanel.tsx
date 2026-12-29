import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  chatQuestions,
  comingUp,
  openQuestions,
  readyToTry,
} from "@t3tools/client-runtime/state/chief/view";
import {
  environmentConnectionAtom,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  CoordinatorThreadRecord,
  EnvironmentId,
  RemoteThread,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { type ComponentProps, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import {
  answerChiefReady,
  bringBackChiefCard,
  chiefSnapshotAtomFamily,
  undoChiefAction,
} from "../../rpc/chief";
import { questionInboxEnvironment } from "../../state/questionInbox";
import { useThreadShell } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useChatCanvas } from "../chat/ChatCanvasContext";
import { ThreadDetailsCard } from "../chat/ThreadDetailsCard";
import { useAskWords } from "../sidebar/profiles/AskMark";
import { runStageLabel, STAGE_LABELS } from "../coordinator/coordinatorView.logic";
import { useCoordinatorHomes } from "../coordinator/useCoordinator";
import { openNoteSource } from "../notes/openNoteSource";
import { useOpenReady } from "../needsYou/useOpenReady";
import { type InboxReadyItem, useQuestionInbox } from "../needsYou/useQuestionInbox";
import { Popover } from "../ui/popover";
import { Sheet, SheetPopup, SheetTitle } from "../ui/sheet";
import { ChiefPanel, type ChiefPanelReady } from "./ChiefPanel";
import { plainWorkName, workPlace } from "./chiefPanel.logic";
import { wantedQuestionAtom } from "./conversation/wantedQuestion";
import { timeOrDay } from "./usageLimits.logic";
import { useChiefWork } from "./useChiefWork";

/** Chief's design: the panel starts closed in a window narrower than this. */
const STARTS_CLOSED_BELOW_PX = 1380;

const chiefThreadIdAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get): ThreadId | null =>
      get(serverEnvironment.configValueAtom(environmentId))?.settings.chiefThreadId ?? null,
  ).pipe(Atom.withLabel(`web-chief-thread:${environmentId}`)),
);

const readyKey = ({ environmentId, threadId }: InboxReadyItem) =>
  scopedThreadKey(scopeThreadRef(environmentId, threadId));

const readyRow = (item: InboxReadyItem): ChiefPanelReady => ({
  key: readyKey(item),
  title: item.name ?? plainWorkName(item.what ?? item.threadTitle),
  firstStep: item.firstStep?.trim() || null,
  how: item.how,
  picture: item.picture ?? null,
  reportedAt: item.reportedAt,
});

export function useIsChiefThread(environmentId: EnvironmentId, threadId: ThreadId): boolean {
  return useAtomValue(chiefThreadIdAtom(environmentId)) === threadId;
}

function ChiefStatus({
  environmentId,
  threadId,
  onLeave,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  onLeave: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const locale = useFormattingLocale();
  const timestampFormat = useClientSettings((client) => client.timestampFormat);
  const now = `${useNowMinute()}:00Z`;
  const result = useAtomValue(chiefSnapshotAtomFamily({ environmentId, input: {} }));
  const snapshot = Option.getOrNull(AsyncResult.value(result));
  const connection = useAtomValue(environmentConnectionAtom(connectionAtomRuntime, environmentId));
  const connected = Option.getOrNull(AsyncResult.value(connection))?.[0].phase === "connected";
  const homes = useCoordinatorHomes();
  const workspaces = homes.map((home) => ({
    workspaceId: home.environmentId,
    environmentId: home.environmentId,
    snapshot: home.feed.kind === "live" || home.feed.kind === "lost" ? home.feed.snapshot : null,
  }));
  const work = useChiefWork(workspaces);
  const workLoading = homes.length > 0 && homes.every((home) => home.feed.kind === "loading");
  const { first, more } = readyToTry(useQuestionInbox().view.ready);
  const ready = new Map([...first, ...more].map((item) => [readyKey(item), item]));
  const { open: openReady, sayWhatIsWrong } = useOpenReady();
  const showQuestion = useAtomSet(wantedQuestionAtom);
  const answerReady = useAtomCommand(answerChiefReady, { reportFailure: false });
  const readyDone = useAtomCommand(questionInboxEnvironment.readyDone, { reportFailure: false });
  const bringBack = useAtomCommand(bringBackChiefCard);
  const connections = useEnvironments().environments;
  const undo = useAtomCommand(undoChiefAction, { reportFailure: false });
  const chat = useThreadShell(scopeThreadRef(environmentId, threadId));
  const untitled = useAskWords({ kind: "question", text: null, more: 0, askedAt: null });
  const inChat = new Map(
    chatQuestions(chat?.source ?? null).items.map((item) => [`chat:${item.key}`, item]),
  );
  const chatRows = [...inChat].map(([key, { title }]) => ({ key, title: title ?? untitled }));

  const records = new Map<string, CoordinatorThreadRecord>();
  const remotes = new Map<string, RemoteThread>();
  for (const workspace of workspaces) {
    for (const record of workspace.snapshot?.threads ?? []) {
      const key = scopedThreadKey(scopeThreadRef(workspace.environmentId, record.threadId));
      if (!records.has(key)) records.set(key, record);
    }
    for (const thread of workspace.snapshot?.remoteThreads ?? []) {
      remotes.set(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.threadId)), thread);
    }
  }
  const listed = work
    .flatMap(({ items }) => items)
    .flatMap(({ key }) => {
      const record = records.get(key);
      const remote = remotes.get(key);
      if (ready.has(key) || (record === undefined && remote === undefined)) return [];
      const stage = record ? (record.stage.value?.stage ?? null) : (remote?.stage ?? null);
      const place = workPlace(
        {
          ...(record ? { health: record.health } : {}),
          stage,
          heardAt: record
            ? (record.lastHeardAt ?? record.link.createdAt)
            : (remote?.reportedAt ?? now),
        },
        Date.parse(now),
      );
      if (place === null) return [];
      const label =
        stage === null
          ? gt`Running`
          : m(record ? runStageLabel(record, stage) : STAGE_LABELS[stage]);
      return [{ key, title: plainWorkName((record ?? remote)?.title ?? ""), state: label, place }];
    });

  const openThread = (key: string) => {
    const threadRef = parseScopedThreadKey(key);
    if (threadRef === null) return;
    onLeave();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };
  const openWork = (key: string) => {
    if (snapshot?.comingUp.some((item) => item.id === key && item.kind === "sign-in")) {
      onLeave();
      void navigate({ to: "/settings/providers" });
      return;
    }
    openThread(key);
  };
  const answerQuestion = (cardId: string) => {
    onLeave();
    const asked = inChat.get(cardId);
    if (asked !== undefined) {
      const source = { threadId, messageId: asked.messageId, threadTitle: "", at: now };
      void openNoteSource(environmentId, { ...source, by: "agent" }, asked.title ?? "", navigate);
      return;
    }
    showQuestion(cardId);
    // A put-off question goes back onto the message box, where it is answered.
    if (snapshot?.cards.find(({ id }) => id === cardId)?.status === "later") {
      void bringBack({ environmentId, input: { cardId } }).then((outcome) => {
        // A question that comes back on its own later must not take the keyboard.
        if (outcome._tag === "Failure") showQuestion(null);
      });
    }
  };
  // Chief's server knows only its own work, so work on another machine is answered there.
  const onAnotherMachine = (item: InboxReadyItem) => item.environmentId !== environmentId;
  const answerWork = async (key: string, works: boolean, text?: string) => {
    const item = ready.get(key);
    if (item === undefined) return;
    // A command issued while offline would wait and run later.
    if (onAnotherMachine(item)) {
      const there = connections.find((entry) => entry.environmentId === item.environmentId);
      if (there?.connection.phase !== "connected") {
        throw new Error(gt`That machine is offline.`);
      }
    } else if (!connected) throw new Error(gt`Chief is offline.`);
    const { threadId } = item;
    const outcome = onAnotherMachine(item)
      ? await readyDone({ environmentId: item.environmentId, input: { threadId } })
      : await answerReady({
          environmentId,
          input: { threadId, works, ...(text ? { text } : {}) },
        });
    if (outcome._tag === "Failure") throw squashAtomCommandFailure(outcome);
  };

  return (
    <ChiefPanel
      questions={
        snapshot === null && chatRows.length === 0
          ? null
          : [
              ...chatRows,
              ...openQuestions(snapshot?.cards ?? [], now).current.map(({ id, short }) => ({
                key: id,
                title: short,
              })),
            ]
      }
      ready={first.map(readyRow)}
      more={more.map(readyRow)}
      onOpenReady={(key) => {
        const item = ready.get(key);
        if (item === undefined) return;
        onLeave();
        openReady(item);
      }}
      onAnswerReady={answerWork}
      onSayWhatIsWrong={(key) => {
        const item = ready.get(key);
        if (item === undefined || !onAnotherMachine(item)) return undefined;
        return () => {
          onLeave();
          sayWhatIsWrong(item);
        };
      }}
      underWay={workLoading ? null : listed.filter(({ place }) => place === "moving")}
      notMoving={workLoading ? null : listed.filter(({ place }) => place === "still")}
      comingUp={
        snapshot === null
          ? null
          : comingUp({ comingUp: snapshot.comingUp, cards: snapshot.cards, now })
      }
      done={snapshot?.done ?? null}
      stale={!connected}
      {...(result._tag === "Success"
        ? { asOf: timeOrDay(result.timestamp, Date.parse(now), timestampFormat, locale) }
        : {})}
      onOpenWork={openWork}
      onAnswerQuestion={answerQuestion}
      onUndo={async (doneId) => {
        const outcome = await undo({ environmentId, input: { doneId } });
        if (outcome._tag === "Failure") throw squashAtomCommandFailure(outcome);
      }}
    />
  );
}

/**
 * Chief's panel in the thread details slot. It is the usual card while that fits beside the chat.
 * The card's popover would cover the conversation, so otherwise it is a column beside the chat, or
 * a sheet on a phone.
 */
export function ChiefSidePanel({
  environmentId,
  threadId,
  anchor,
  handle,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
} & Pick<ComponentProps<typeof ThreadDetailsCard>, "anchor" | "handle">) {
  const gt = useGT();
  const view = useOwnerWindow();
  const phone = useMediaQuery("max-sm");
  const inline = useChatCanvas()?.detailsCardPlacement != null;
  const threadRef = { environmentId, threadId };
  const open = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, threadRef, "popover"),
  );
  const setOpen = (next: boolean) =>
    useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", next);
  const [marker, setMarker] = useState<HTMLElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the canvas and header read the store, so a narrow visit's closed start has to be written there
  useLayoutEffect(() => {
    const narrow = view.matchMedia(`(max-width: ${STARTS_CLOSED_BELOW_PX - 0.02}px)`);
    if (!narrow.matches) return;
    const ref = { environmentId, threadId };
    useRightPanelStore.getState().closeThreadPanelForVisit(ref);
    const end = () => useRightPanelStore.getState().endThreadPanelVisit(ref);
    const widened = () => {
      if (!narrow.matches) end();
    };
    narrow.addEventListener("change", widened);
    return () => {
      narrow.removeEventListener("change", widened);
      end();
    };
  }, [view, environmentId, threadId]);

  if (inline) {
    return (
      <ThreadDetailsCard threadRef={threadRef} anchor={anchor} handle={handle} contentKey="chief">
        {() => <ChiefStatus environmentId={environmentId} threadId={threadId} onLeave={() => {}} />}
      </ThreadDetailsCard>
    );
  }

  const row = marker?.closest("[data-chat-canvas]")?.parentElement ?? null;
  const column = (
    <div className="flex min-h-0 w-[calc(var(--thread-details-panel-width)+0.75rem)] shrink-0 flex-col py-3 pe-3">
      <aside
        {...workspaceAreaProps("details", 3, gt`Thread details`)}
        data-workspace-focus-key={`details:${environmentId}:${threadId}`}
        data-thread-details-panel="docked"
        className="dropdown-glass min-h-0 overflow-y-auto rounded-2xl"
      >
        <ChiefStatus environmentId={environmentId} threadId={threadId} onLeave={() => {}} />
      </aside>
    </div>
  );
  return (
    <>
      {/* The header's toggle is this popover's trigger while the card does not fit. Its own
          dismissals are refused, or a press in the chat would close the column. */}
      <Popover
        handle={handle}
        open={open}
        onOpenChange={(next, details) => {
          if (details.reason === "trigger-press") return setOpen(next);
          details.cancel();
          details.allowPropagation();
        }}
      />
      {phone ? (
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetPopup side="bottom" showCloseButton={false} className="max-h-[85dvh]">
            <SheetTitle className="sr-only">{gt`Status`}</SheetTitle>
            <div aria-hidden className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-border" />
            <div className="min-h-0 overflow-y-auto pb-safe">
              <ChiefStatus
                environmentId={environmentId}
                threadId={threadId}
                onLeave={() => setOpen(false)}
              />
            </div>
          </SheetPopup>
        </Sheet>
      ) : (
        <>
          <span ref={setMarker} hidden />
          {open && marker !== null ? (row === null ? column : createPortal(column, row)) : null}
        </>
      )}
    </>
  );
}
