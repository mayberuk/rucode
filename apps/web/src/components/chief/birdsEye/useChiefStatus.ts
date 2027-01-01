import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { chatQuestions, readyToTry } from "@t3tools/client-runtime/state/chief/view";
import {
  environmentConnectionAtom,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorThreadRecord, RemoteThread } from "@t3tools/contracts/coordinator";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react";

import { connectionAtomRuntime } from "../../../connection/runtime";
import { useNowMinute } from "../../../hooks/useNowMinute";
import {
  answerChiefReady,
  bringBackChiefCard,
  chiefSnapshotAtomFamily,
  undoChiefAction,
} from "../../../rpc/chief";
import { useThreadShell } from "../../../state/entities";
import { useEnvironments } from "../../../state/environments";
import { questionInboxEnvironment } from "../../../state/questionInbox";
import { useAtomCommand } from "../../../state/use-atom-command";
import { buildThreadRouteParams } from "../../../threadRoutes";
import { runStageLabel, STAGE_LABELS } from "../../coordinator/coordinatorView.logic";
import { useCoordinatorHomes } from "../../coordinator/useCoordinator";
import { useOpenReady } from "../../needsYou/useOpenReady";
import { type InboxReadyItem, useQuestionInbox } from "../../needsYou/useQuestionInbox";
import { openNoteSource } from "../../notes/openNoteSource";
import { useAskWords } from "../../sidebar/profiles/AskMark";
import type { ChiefPanelReady } from "../ChiefPanel";
import { plainWorkName, workPlace } from "../chiefPanel.logic";
import { wantedQuestionAtom } from "../conversation/wantedQuestion";
import { useChiefWork } from "../useChiefWork";
import type { BirdsEyeWork } from "./birdsEye.logic";

const readyKey = ({ environmentId, threadId }: InboxReadyItem) =>
  scopedThreadKey(scopeThreadRef(environmentId, threadId));

export const readyRow = (item: InboxReadyItem): ChiefPanelReady => ({
  key: readyKey(item),
  title: item.name ?? plainWorkName(item.what ?? item.threadTitle),
  firstStep: item.firstStep?.trim() || null,
  how: item.how,
  picture: item.picture ?? null,
  triedMark: item.triedMark,
  reportedAt: item.reportedAt,
});

const pullRequestNumber = (
  requests: ReadonlyArray<{ number: number; state: string; url: string }>,
) => {
  const request = requests.find(({ state }) => state === "open") ?? requests.at(-1);
  if (request === undefined) return "";
  return `${request.url.includes("/-/merge_requests/") ? "!" : "#"}${request.number}`;
};

/** What Chief's status shows and does, read from the same live sources by both of its views. */
export function useChiefStatus(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  onLeave: () => void,
) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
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
  const inbox = useQuestionInbox().view;
  const { first, more } = readyToTry(inbox.ready);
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
  const reportedBy = new Map<string, EnvironmentId>();
  const lost = new Set(
    homes.filter((home) => home.feed.kind === "lost").map((home) => home.environmentId),
  );
  // A live server's report of a thread outweighs a lost one's.
  const report = (key: string, source: EnvironmentId) => {
    const known = reportedBy.get(key);
    if (known === undefined || lost.has(known)) reportedBy.set(key, source);
  };
  for (const workspace of workspaces) {
    for (const record of workspace.snapshot?.threads ?? []) {
      const key = scopedThreadKey(scopeThreadRef(workspace.environmentId, record.threadId));
      if (!records.has(key)) records.set(key, record);
      report(key, workspace.environmentId);
    }
    for (const thread of workspace.snapshot?.remoteThreads ?? []) {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.threadId));
      remotes.set(key, thread);
      report(key, workspace.environmentId);
    }
  }
  const requestNames = new Map(
    snapshot?.requests?.map((request) => [
      scopedThreadKey(scopeThreadRef(request.environmentId, request.threadId)),
      request.name,
    ]),
  );
  const listed = work
    .flatMap(({ items }) => items)
    .flatMap(({ key, environmentId: threadEnvironmentId }) => {
      const record = records.get(key);
      const remote = remotes.get(key);
      const source = reportedBy.get(key);
      if (ready.has(key) || source === undefined) return [];
      const stage = record ? (record.stage.value?.stage ?? null) : (remote?.stage ?? null);
      const heardAt = record
        ? (record.lastHeardAt ?? record.link.createdAt)
        : (remote?.reportedAt ?? now);
      const place = workPlace(
        { ...(record ? { health: record.health } : {}), stage, heardAt },
        Date.parse(now),
      );
      if (place === null) return [];
      const stageLabel =
        stage === null ? "" : m(record ? runStageLabel(record, stage) : STAGE_LABELS[stage]);
      return [
        {
          key,
          title: requestNames.get(key) ?? plainWorkName((record ?? remote)?.title ?? ""),
          chatTitle: requestNames.has(key) ? plainWorkName((record ?? remote)?.title ?? "") : "",
          state: stageLabel || gt`Running`,
          place,
          environmentId: threadEnvironmentId,
          reportedBy: source,
          stage: stageLabel,
          pullRequest: pullRequestNumber(
            (record ? record.pullRequests.value : remote?.pullRequests) ?? [],
          ),
          expectedAt: record?.budget?.finishBy ?? record?.nextExpected.value?.dueAt ?? null,
          heardAt,
        } satisfies BirdsEyeWork & { state: string },
      ];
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
    const outcome = onAnotherMachine(item)
      ? await readyDone({
          environmentId: item.environmentId,
          input: { threadId: item.threadId },
        })
      : await answerReady({
          environmentId,
          input: { threadId: item.threadId, works, ...(text ? { text } : {}) },
        });
    if (outcome._tag === "Failure") throw squashAtomCommandFailure(outcome);
  };

  return {
    now,
    result,
    snapshot,
    connected,
    homes,
    workLoading,
    listed,
    inbox,
    first,
    more,
    chatRows,
    openThread,
    openWork,
    answerQuestion,
    answerWork,
    openReadyItem: (key: string) => {
      const item = ready.get(key);
      if (item === undefined) return;
      onLeave();
      openReady(item);
    },
    sayWhatIsWrong: (key: string) => {
      const item = ready.get(key);
      if (item === undefined || !onAnotherMachine(item)) return undefined;
      return () => {
        onLeave();
        sayWhatIsWrong(item);
      };
    },
    undo: async (doneId: string) => {
      const outcome = await undo({ environmentId, input: { doneId } });
      if (outcome._tag === "Failure") throw squashAtomCommandFailure(outcome);
    },
  };
}
