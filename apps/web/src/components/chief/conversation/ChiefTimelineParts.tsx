import { useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import { profileForEnvironment } from "@t3tools/client-runtime/state/sidebar-profiles/membership";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isCoordinatorWakeMessageId } from "@t3tools/contracts/coordinator";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { useGT, useMessages } from "gt-react";
import { useState, type ReactNode } from "react";

import { AfterTimelineMessageCtx } from "~/components/chat/timelineRowContext";
import { runStageLabel, STAGE_LABELS } from "~/components/coordinator/coordinatorView.logic";
import { useCoordinatorHomes } from "~/components/coordinator/useCoordinator";
import { sidebarProfilesAtom } from "~/components/sidebar/profiles/useSidebarProfiles";
import { useQuietThreadVisibleTurnItems, useThreadShell } from "~/state/entities";

import { BirdsEyeLarge } from "../birdsEye/BirdsEyeLarge";
import { useChiefWork } from "../useChiefWork";
import { AnsweredLine } from "./AnsweredLine";
import {
  placeTimelineParts,
  type TimelineMessage,
  type TimelinePart,
} from "./chiefConversation.logic";
import { DraftMessage } from "./DraftMessage";
import { FinishedFold } from "./FinishedFold";
import { HandedOnLines } from "./HandedOnLines";
import { RideLine } from "./MailLines";
import type { ChiefConversation } from "./useChiefConversation";

function timelineMessages(
  rows: ReadonlyArray<ThreadStructureVisibleTurnItem>,
  hidesMessage: ChiefConversation["hidesMessage"],
): ReadonlyArray<TimelineMessage> {
  return rows.flatMap(({ item }) => {
    if (item.type !== "user_message" && item.type !== "assistant_message") return [];
    if (isCoordinatorWakeMessageId(item.messageId)) return [];
    if (item.type === "user_message" && hidesMessage({ id: item.messageId, text: item.text })) {
      return [];
    }
    const at = item.startedAt ?? item.completedAt;
    return at === null
      ? []
      : [
          {
            id: item.messageId,
            role: item.type === "user_message" ? ("user" as const) : ("assistant" as const),
            runId: item.runId,
            at: DateTime.formatIso(at),
          },
        ];
  });
}

/** Adds Chief's lines between the messages of its chat. Any other chat passes through untouched. */
export function ChiefTimelineParts({
  chief,
  threadRef,
  detailRef,
  hasMoreHistory,
  timestampFormat,
  onOpenThread,
  children,
}: {
  chief: ChiefConversation | null;
  threadRef: ScopedThreadRef;
  /** Null until the thread's rows may be read. */
  detailRef: ScopedThreadRef | null;
  hasMoreHistory: boolean;
  timestampFormat: TimestampFormat;
  onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId) => void;
  children: ReactNode;
}) {
  const threadKey = scopedThreadKey(threadRef);
  const shell = useThreadShell(chief ? threadRef : null);
  // Read here, not in ChatView: every tool call replaces these rows.
  const items = useQuietThreadVisibleTurnItems(chief ? detailRef : null);
  // Being here moves the server's own mark, so the one from before this visit is kept.
  const [visit, setVisit] = useState<{ threadKey: string; since: string | null } | null>(null);
  if (shell !== null && visit?.threadKey !== threadKey) {
    setVisit({ threadKey, since: shell.lastVisitedAt ?? null });
  } else if (chief === null && visit !== null) {
    setVisit(null);
  }

  const parts =
    chief?.snapshot == null
      ? null
      : placeTimelineParts({
          messages: timelineMessages(items, chief.hidesMessage),
          handedOn: chief.snapshot.handedOn,
          rides: chief.snapshot.rides ?? [],
          cards: chief.snapshot.cards,
          finished: chief.snapshot.finished,
          since: visit?.threadKey === threadKey ? visit.since : null,
          timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
          hasMoreHistory,
        });

  const renderAfter =
    chief === null || parts === null
      ? null
      : (messageId: string) =>
          parts
            .get(messageId)
            ?.map((part) => (
              <Part
                key={part.key}
                part={part}
                chief={chief}
                timestampFormat={timestampFormat}
                onOpenThread={onOpenThread}
              />
            ));
  return (
    <AfterTimelineMessageCtx value={renderAfter}>
      <BirdsEyeLarge threadRef={threadRef}>{children}</BirdsEyeLarge>
    </AfterTimelineMessageCtx>
  );
}

function Part({
  part,
  chief,
  timestampFormat,
  onOpenThread,
}: {
  part: TimelinePart;
  chief: ChiefConversation;
  timestampFormat: TimestampFormat;
  onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId) => void;
}) {
  if (part.kind === "handed-on") {
    return <HandedOn threads={part.threads} onOpenThread={onOpenThread} />;
  }
  if (part.kind === "ride") {
    const { environmentId } = chief;
    return (
      <div className="-mt-2 mb-5">
        <RideLine ride={part.ride} reader={{ environmentId, timestampFormat, onOpenThread }} />
      </div>
    );
  }
  if (part.kind === "finished") {
    return <FinishedFold since={part.since} days={part.days} timestampFormat={timestampFormat} />;
  }
  const { card } = part;
  return card.kind === "message" ? (
    <DraftMessage card={card} onSend={() => chief.sendDraft(card.id)} onChange={() => {}} />
  ) : (
    <AnsweredLine card={card} onChange={chief.changeAnswer} />
  );
}

function HandedOn({
  threads,
  onOpenThread,
}: {
  threads: Extract<TimelinePart, { kind: "handed-on" }>["threads"];
  onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const profiles = useAtomValue(sidebarProfilesAtom);
  const workspaces = useCoordinatorHomes().map(({ environmentId, feed }) => ({
    workspaceId: environmentId,
    environmentId,
    snapshot: feed.kind === "live" || feed.kind === "lost" ? feed.snapshot : null,
  }));
  const underWay = useChiefWork(workspaces);
  const live = new Map(underWay.flatMap(({ items }) => items).map((item) => [item.key, item]));

  const nowLine = (key: string) => {
    for (const { environmentId, snapshot } of workspaces) {
      const record = snapshot?.threads.find(
        ({ threadId }) => scopedThreadKey(scopeThreadRef(environmentId, threadId)) === key,
      );
      if (!record) continue;
      const stage = record.stage.value;
      const said = record.status.value?.update ?? stage?.step;
      if (said != null) return said;
      if (stage) return m(runStageLabel(record, stage.stage));
    }
    for (const { snapshot } of workspaces) {
      const stage = snapshot?.remoteThreads?.find(
        (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.threadId)) === key,
      )?.stage;
      if (stage) return m(STAGE_LABELS[stage]);
    }
    return gt`Running`;
  };

  return (
    <HandedOnLines
      rows={threads.map((thread) => {
        const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.threadId));
        const item = live.get(key);
        return {
          key,
          title: item?.name ?? "",
          now: item ? nowLine(key) : "",
          ended: item === undefined,
          workspace:
            profiles.length > 1 ? profileForEnvironment(thread.environmentId, profiles) : undefined,
        };
      })}
      onOpen={(key) => {
        const ref = parseScopedThreadKey(key);
        if (ref) onOpenThread(ref.threadId, ref.environmentId);
      }}
    />
  );
}
