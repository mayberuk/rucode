import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ChiefAnswerInput,
  ChiefAnswerReadyInput,
  ChiefCard,
  ChiefProfile,
} from "@t3tools/contracts/chief";
import type { DesktopNoticeEvent, DesktopNoticeInput } from "@t3tools/contracts/ipc";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { matchAnswer } from "@t3tools/shared/chief/answerMatch";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import type { InboxReadyItem } from "../needsYou/useQuestionInbox";

type Source = { card: ChiefCard } | { ready: InboxReadyItem };
export type Notice = Source & { input: DesktopNoticeInput; picture?: string };
export type Response =
  | { kind: "answer"; input: ChiefAnswerInput }
  | { kind: "draft"; input: { cardId: string } }
  | { kind: "ready"; environmentId: EnvironmentId; input: ChiefAnswerReadyInput };

const open = (m: MessageResolver) => ({ key: "open", label: m(msg("Open")) });

function question(card: ChiefCard, m: MessageResolver, title: string): DesktopNoticeInput {
  const base = { id: card.id, title, body: card.draft?.text ?? card.text };
  // Option keys are the asker's free text, so not even "no" or "cancel" marks a safe answer.
  if (card.irreversible || base.body.length > 178) return { ...base, actions: [open(m)] };
  if (card.draft) {
    return {
      ...base,
      subtitle: card.draft.to,
      actions: [{ key: "send", label: m(msg("Send")) }, open(m)],
    };
  }
  const automatic = card.otherwise?.optionKey;
  const options = card.options.toSorted(
    (a, b) => Number(b.key === automatic) - Number(a.key === automatic),
  );
  return {
    ...base,
    actions: options.slice(0, 3).map(({ key, label }) => ({ key, label })),
    replyPlaceholder: m(msg("Reply")),
  };
}

export function openNotices(input: {
  environmentId?: EnvironmentId;
  cards: readonly ChiefCard[];
  ready: readonly InboxReadyItem[];
  notify: ChiefProfile["notify"];
  workspace: (id: string) => string;
  m: MessageResolver;
}): Map<string, Notice> {
  const { cards, ready, notify, workspace, m, environmentId } = input;
  const notices = new Map<string, Notice>();
  if (notify === "never") return notices;
  for (const card of cards) {
    if (card.status !== "open") continue;
    const title = card.workspaceId ? workspace(card.workspaceId) : card.from;
    notices.set(card.id, { card, input: question(card, m, title || m(msg("Chief"))) });
  }
  if (notify === "questions-and-ready") {
    for (const item of ready) {
      if (item.doneAt || item.agedOutAt || item.failed || !item.what || item.source !== "report")
        continue;
      const id = `ready:${item.environmentId}:${item.threadId}:${item.reportedAt}`;
      const local = environmentId === undefined || environmentId === item.environmentId;
      notices.set(id, {
        ready: item,
        ...(item.picture ? { picture: item.picture } : {}),
        input: {
          id,
          title: m(msg("Ready to try")),
          body: item.what,
          actions: local
            ? [
                open(m),
                { key: "works", label: m(msg("It works")) },
                { key: "wrong", label: m(msg("Not quite")) },
              ]
            : [open(m)],
          ...(local ? { replyPlaceholder: m(msg("What’s not right?")) } : {}),
        },
      });
    }
  }
  return notices;
}

/** Changes when the person would be answering something else, not when a name or button does. */
export function noticeVersion(notice: Notice): string {
  if ("ready" in notice) return notice.ready.reportedAt;
  const { askedAt, text, irreversible, options, draft } = notice.card;
  return JSON.stringify([askedAt, text, irreversible, options, draft]);
}

// The notice orders its buttons differently from Chief's numbered list.
const BARE_NUMBER = /^[\s#(]*\p{N}+[\s.!):]*$/u;

export function noticeResponse(notice: Notice, event: DesktopNoticeEvent): Response | null {
  if (event.kind === "open" || event.id !== notice.input.id) return null;
  if (event.kind === "action" && !notice.input.actions.some(({ key }) => key === event.key))
    return null;
  const text = event.kind === "reply" ? event.text.trim() : undefined;
  if (event.kind === "reply" && (!text || !notice.input.replyPlaceholder)) return null;
  if ("ready" in notice) {
    if (event.kind === "action" && event.key === "open") return null;
    return {
      kind: "ready",
      environmentId: notice.ready.environmentId,
      input: {
        threadId: notice.ready.threadId,
        works: event.kind === "action" && event.key === "works",
        ...(text ? { text } : {}),
      },
    };
  }
  const { card } = notice;
  const cardId = card.id;
  if (card.draft)
    return event.kind === "action" && event.key === "send"
      ? { kind: "draft", input: { cardId } }
      : null;
  if (event.kind === "action") {
    if (!notice.input.replyPlaceholder && event.key === "open") return null;
    return {
      kind: "answer",
      input: { cardId, answer: { kind: "option", optionKey: event.key, text: null } },
    };
  }
  if (BARE_NUMBER.test(event.text)) return null;
  const match = matchAnswer(card.options, event.text);
  return {
    kind: "answer",
    input: {
      cardId,
      answer: {
        kind: match?.kind ?? "typed",
        optionKey: match?.kind === "option" ? match.key : null,
        text: match ? null : event.text.trim(),
      },
    },
  };
}

export function noticeChanges(
  showing: ReadonlyMap<string, Notice>,
  wanted: ReadonlyMap<string, Notice>,
) {
  const remove = [...showing.keys()].filter((id) => !wanted.has(id));
  const show: Notice[] = [];
  const update: Notice[] = [];
  for (const [id, notice] of wanted) {
    const previous = showing.get(id);
    if (!previous) show.push(notice);
    else if (
      previous.picture !== notice.picture ||
      JSON.stringify(previous.input) !== JSON.stringify(notice.input)
    )
      update.push(notice);
  }
  return { show, update, remove };
}

export function quietNow(
  settings: Pick<
    ServerSettings,
    "phoneQuietHoursEnabled" | "phoneQuietHoursFrom" | "phoneQuietHoursTo"
  >,
  now: Date,
  timeZone?: string,
): boolean {
  const { phoneQuietHoursEnabled, phoneQuietHoursFrom: from, phoneQuietHoursTo: to } = settings;
  if (!phoneQuietHoursEnabled || from === to) return false;
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).format(now);
  return from < to ? time >= from && time < to : time >= from || time < to;
}
