import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { combineQuestionInboxes } from "@t3tools/client-runtime/state/question-inbox-view";
import {
  QuestionInboxError,
  type EnvironmentId,
  type InstalledCopy,
  type QuestionInboxItem,
  type QuestionInboxState,
  type ReadyToTryItem,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg, part, plural } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

export const chiefThreadKey = (environmentId: string, threadId: string) =>
  `${environmentId}:${threadId}`;

export function readQuestionInboxes(
  results: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly result: AsyncResult.AsyncResult<QuestionInboxState | null, unknown>;
  }>,
) {
  const sources: Array<{ environmentId: EnvironmentId; state: QuestionInboxState | null }> = [];
  const chiefKeys = new Set<string>();
  const withoutList: Array<EnvironmentId> = [];
  const failed = new Map<EnvironmentId, { readonly asOf: string | null }>();
  const withOlder: Array<EnvironmentId> = [];
  for (const { environmentId, result } of results) {
    // A server without the list answers null and stays `waiting`, so only the value tells.
    const state = Option.getOrUndefined(AsyncResult.value(result));
    if (result._tag === "Failure") failed.set(environmentId, { asOf: state?.asOf ?? null });
    if (state === null) {
      withoutList.push(environmentId);
    } else if (state !== undefined) {
      sources.push({ environmentId, state });
      if (state.olderTotal > 0) withOlder.push(environmentId);
      if (state.chiefThreadId !== null) {
        chiefKeys.add(chiefThreadKey(environmentId, state.chiefThreadId));
      }
    } else if (result._tag !== "Failure") {
      sources.push({ environmentId, state: null });
    }
  }
  return {
    inbox: combineQuestionInboxes(sources),
    hasList: sources.some(({ state }) => state !== null),
    chiefKeys,
    withoutList,
    failed,
    withOlder,
  };
}

export type QuestionInboxesView = ReturnType<typeof readQuestionInboxes>;

type EnvironmentProblem = "offline" | "needs-update" | "read-failed" | "dp-missing" | "dp-too-old";

export interface ScreenEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly phase: string;
  readonly enabled: boolean;
}

interface ScreenProblem {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly problem: EnvironmentProblem;
  readonly retry: boolean;
  /** When the list still shown was read, if it ever was. */
  readonly asOf: string | null;
}

const PROBLEM_ORDER = ["offline", "needs-update"] as const;
const problemRank = ({ problem }: ScreenProblem) => {
  const rank = PROBLEM_ORDER.findIndex((first) => first === problem);
  return rank === -1 ? PROBLEM_ORDER.length : rank;
};

/** What the screen says about each environment, and whether it may claim the list is empty. */
export function screenNotices(
  view: QuestionInboxesView,
  environments: ReadonlyArray<ScreenEnvironment>,
  isReady: boolean,
) {
  const enabled = environments.filter((environment) => environment.enabled);
  const isWaiting = (environmentId: EnvironmentId) => view.inbox.loading.includes(environmentId);
  // A first connection is still loading; once anything has answered, it is an unknown state.
  const answered = enabled.some(({ environmentId }) => !isWaiting(environmentId));
  let starting = false;
  let unread = false;
  let read = false;
  const problems: Array<ScreenProblem> = [];
  for (const { environmentId, label, phase } of enabled) {
    const found = view.inbox.problems.find((problem) => problem.environmentId === environmentId);
    const status = found?.status;
    const lost = view.failed.get(environmentId);
    const report = (problem: EnvironmentProblem, retry: boolean) =>
      problems.push({
        environmentId,
        label,
        problem,
        retry,
        asOf: (found ?? lost)?.asOf ?? null,
      });
    if (phase === "connecting" && !answered) {
      starting = true;
    } else if (phase !== "connected") {
      report("offline", true);
    } else if (view.withoutList.includes(environmentId)) {
      report("needs-update", false);
    } else if (lost !== undefined || status === "failed") {
      unread = true;
      report("read-failed", true);
    } else if (status === "dp-missing") {
      report("dp-missing", false);
    } else if (status === "dp-too-old") {
      report("dp-too-old", false);
    } else if (isWaiting(environmentId)) {
      starting = true;
      unread = true;
    } else {
      read = true;
    }
  }
  return {
    noEnvironment: isReady && enabled.length === 0,
    problems: problems.sort((left, right) => problemRank(left) - problemRank(right)),
    loading: !isReady || (starting && !answered),
    nothingWaiting: view.inbox.questions.length === 0 && read && !unread,
  };
}

type PageSection =
  | "loading"
  | "refusal"
  | "questions"
  | "nothing"
  | "parked"
  | "ready"
  | "not-counted";

/** The parts of the page that have something to show, in the web page's order. */
export function pageSections(
  { inbox }: QuestionInboxesView,
  notices: { readonly loading: boolean; readonly nothingWaiting: boolean },
): ReadonlyArray<PageSection> {
  const shown: ReadonlyArray<readonly [PageSection, boolean]> = [
    ["loading", notices.loading],
    ["refusal", inbox.lastRefusal !== null],
    ["questions", inbox.questions.length > 0],
    ["nothing", notices.nothingWaiting],
    ["parked", inbox.parked.length > 0],
    ["ready", inbox.readyCount + inbox.overnightCount + inbox.olderTotal > 0],
    ["not-counted", inbox.notCounted.coordinator + inbox.notCounted.agents > 0],
  ];
  return shown.flatMap(([section, visible]) => (visible ? [section] : []));
}

/** The server keeps a done entry in the list for a day. */
export const openReady = ({ inbox }: QuestionInboxesView) =>
  inbox.ready.filter((item) => item.doneAt === null);

export const notCountedLine = (
  { coordinator, agents }: QuestionInboxState["notCounted"],
  translate: MessageResolver,
) =>
  translate(
    msg`Not counted: ${{ coordinator }} with the coordinator, ${{ agents }} between agents.`,
  );

/** One environment's problem; `several` says there are others to tell it apart from. */
export function problemLine(
  { label: name, problem, asOf }: Pick<ScreenProblem, "label" | "problem" | "asOf">,
  view: { readonly now: number; readonly several: boolean },
  translate: MessageResolver,
): string {
  switch (problem) {
    case "offline":
      return translate(msg`${{ name }} is offline`);
    case "needs-update":
      return translate(msg`Update RuCode on ${{ name }} to see its questions`);
    case "dp-missing":
      return translate(msg`dispatch is not installed on ${{ name }}`);
    case "dp-too-old":
      return translate(msg`dispatch on ${{ name }} is too old`);
    case "read-failed": {
      if (asOf === null) return translate(msg`Couldn't read the questions on ${{ name }}`);
      const count = Math.max(0, Math.floor((view.now - Date.parse(asOf)) / 60_000));
      const age = translate(
        msg`${plural(
          { count },
          {
            one: part`Last read ${{ count }} minute ago`,
            other: part`Last read ${{ count }} minutes ago`,
          },
        )}`,
      );
      return view.several ? `${name}: ${age}` : age;
    }
  }
}

/**
 * How many questions Needs you counts; 0 for its words alone, or null for no label. The label is
 * the phone's way to the page, so it stays while the page holds a held answer, an expired question
 * or an older entry.
 */
export function needsYouLabel({ inbox }: QuestionInboxesView): number | null {
  if (inbox.needsYou > 0) return inbox.needsYou;
  return inbox.questions.length + inbox.parked.length + inbox.olderTotal > 0 ? 0 : null;
}

/** The number on the Ready to try label; 0 for its words alone, or null for no label. */
export const readyLabel = ({ inbox }: QuestionInboxesView): number | null =>
  inbox.readyCount + inbox.overnightCount > 0 ? inbox.readyCount : null;

const anyLabel = (view: QuestionInboxesView) =>
  needsYouLabel(view) !== null || readyLabel(view) !== null;

export const chiefRowShowsLabels = (view: QuestionInboxesView, key: string) =>
  view.chiefKeys.has(key) && anyLabel(view);

/** Chief's counted label already says Needs you, so its own status gives way. */
export const chiefRowHidesStatus = (view: QuestionInboxesView, key: string, status: string) =>
  status === "action" && view.chiefKeys.has(key) && view.inbox.needsYou > 0;

/** `rows` are the threads the list holds: a filter, search or fold can leave Chief out. */
export const listShowsLabels = (
  view: QuestionInboxesView,
  rows: ReadonlyArray<{ readonly environmentId: string; readonly id: string }>,
) =>
  anyLabel(view) &&
  !rows.some((row) => view.chiefKeys.has(chiefThreadKey(row.environmentId, row.id)));

type Progress = Pick<QuestionInboxItem, "pending" | "progress">;

/** The row's last press, until the list shows what came of it. */
export type RowRequest =
  | { readonly kind: "idle" }
  | { readonly kind: "sending"; readonly undoing: boolean }
  | { readonly kind: "sent"; readonly undoing: boolean; readonly before: Progress }
  | {
      readonly kind: "refused";
      readonly undoing: boolean;
      readonly before: Progress;
      readonly error: unknown;
    };

export const IDLE: RowRequest = { kind: "idle" };

/** The request while the list has not moved past it, otherwise idle. */
export function liveRequest(request: RowRequest, item: Progress): RowRequest {
  if (request.kind !== "sent" && request.kind !== "refused") return request;
  const caughtUp = request.undoing
    ? item.pending?.until !== request.before.pending?.until
    : item.pending !== null ||
      (request.kind === "sent" &&
        item.progress?.status === "failed" &&
        item.progress !== request.before.progress);
  return caughtUp ? IDLE : request;
}

/** True from the press until the answer is recorded or refused: the buttons stay disabled. */
export function isRecording(request: RowRequest, { pending, progress }: Progress) {
  if (pending !== null) return false;
  return (
    progress?.status === "recording" ||
    (request.kind === "sending" && !request.undoing) ||
    (request.kind === "sent" && (progress === null || progress === request.before.progress))
  );
}

const isQuestionInboxError = Schema.is(QuestionInboxError);

/** Why the last press or recording failed, and the thread to open when the answer needs one. */
export function rowRefusal(
  request: RowRequest,
  item: Pick<QuestionInboxItem, "pending" | "progress" | "threads">,
  translate: MessageResolver,
): { readonly text: string; readonly threadId: ThreadId | null } | null {
  if (isRecording(request, item)) return null;
  const say = (text: string, threadId: ThreadId | null = null) => ({ text, threadId });
  const notRecorded = msg("The answer wasn't recorded. Try again.");
  if (request.kind !== "refused") {
    if (item.pending !== null || item.progress?.status !== "failed") return null;
    return say(item.progress.detail ?? translate(notRecorded));
  }
  const error = isQuestionInboxError(request.error) ? request.error : null;
  if (error?.reason === "nowhere-to-answer") {
    return say(translate(msg("Open the thread to answer")), item.threads[0]?.threadId ?? null);
  }
  if (error?.detail) return say(error.detail);
  if (error?.reason === "closed") return say(translate(msg("This question is already closed")));
  if (error?.reason === "too-late") return say(translate(msg("Too late to undo")));
  if (error?.reason === "dp-missing") return say(translate(msg("dispatch is not installed")));
  return say(translate(request.undoing ? msg("Couldn't undo. Try again.") : notRecorded));
}

/** What a notice adds below its title: the server's own words, never its error code. */
export const failureDetail = (failure: unknown, translate: MessageResolver) =>
  (isQuestionInboxError(failure) ? failure.detail : errorDisplayMessage(failure, translate)) ??
  undefined;

export const askedLine = (count: number, translate: MessageResolver) =>
  translate(
    msg`${plural(
      { count },
      {
        one: part`asked in ${{ count }} thread`,
        other: part`asked in ${{ count }} threads`,
      },
    )}`,
  );

export function timeLeftLine(endsAt: string | null, now: number, translate: MessageResolver) {
  if (endsAt === null) return null;
  const minutes = Math.floor((Date.parse(endsAt) - now) / 60_000);
  if (minutes <= 0) return null;
  return minutes >= 60
    ? translate(msg`ends in ${{ hours: Math.floor(minutes / 60) }} h`)
    : translate(msg`ends in ${{ minutes }} min`);
}

export const earlierLead = (at: string, locale: string, translate: MessageResolver) =>
  translate(
    msg`You said on ${{
      date: new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(
        new Date(at),
      ),
    }}:`,
  );

/** A held answer, and the label of its Undo while seconds remain. */
export const heldAnswer = (label: string, seconds: number, translate: MessageResolver) => ({
  line: translate(msg`Answered “${{ answer: label }}”`),
  undo: seconds > 0 ? translate(msg`Undo (${{ seconds }} s)`) : null,
});

export function installedLine(
  { item, version, place, checked }: InstalledCopy,
  translate: MessageResolver,
) {
  const copy = version === null ? item : `${item} ${version}`;
  return translate(
    checked
      ? msg`Installed: ${{ copy }} on ${{ place }}`
      : msg`Says it's installed: ${{ copy }} on ${{ place }}`,
  );
}

/** The pull requests whose state could not be read, one line each. */
export const unreadLines = (item: ReadyToTryItem, translate: MessageResolver) =>
  (item.unreadPullRequests ?? []).map((url) =>
    translate(msg`Couldn't read the state of ${{ url }}`),
  );

/** One thread can have several older entries. */
export const readyKey = (
  item: Pick<ReadyToTryItem, "threadId" | "reportedAt"> & { readonly environmentId: EnvironmentId },
) => `${item.environmentId}:${item.threadId}:${item.reportedAt}`;

/** The entry is not sent again when its thread unsettles, so the thread's own state wins. */
export const showsSettled = (
  item: ReadyToTryItem,
  thread: { readonly settledOverride?: string | null } | null,
) => item.settled && thread?.settledOverride !== "active";

export const nightWord = (item: ReadyToTryItem) =>
  item.source !== "night"
    ? null
    : item.failed
      ? msg("Failed overnight")
      : msg("Finished overnight");

/** The link to offer: agents wrote it, so only a web address opens. */
export const webLink = (link: string | null) =>
  link !== null && /^https?:\/\//i.test(link) ? link : null;

type QuietHours = Pick<
  ServerSettings,
  "phoneQuietHoursEnabled" | "phoneQuietHoursFrom" | "phoneQuietHoursTo"
>;

/** The servers' quiet hours as one, with null for a value they differ on. */
export function sharedQuietHours(servers: ReadonlyArray<QuietHours>) {
  const [first] = servers;
  if (first === undefined) return null;
  const shared = <Key extends keyof QuietHours>(key: Key) =>
    servers.every((server) => server[key] === first[key]) ? first[key] : null;
  return {
    enabled: shared("phoneQuietHoursEnabled"),
    from: shared("phoneQuietHoursFrom"),
    to: shared("phoneQuietHoursTo"),
  };
}

/** Whose clock quiet hours follow; null while the only server has not said its zone. */
export const quietHoursClock = (
  serverCount: number,
  onlyZone: string | null,
  translate: MessageResolver,
) => (serverCount > 1 ? translate(msg("Each server's time zone")) : onlyZone);

/** A typed time in the server's HH:MM form, or null. */
export function quietHoursTime(text: string): string | null {
  const [, hours, minutes] = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text.trim()) ?? [];
  return hours === undefined ? null : `${hours.padStart(2, "0")}:${minutes}`;
}

/**
 * Space above the two parts of an empty home screen. The inset holds the navigation bar, which
 * covers the content on iOS only, so the first part drawn there clears it once.
 */
export const emptyHomeTops = (os: string, topInset: number, showsLabels: boolean) => ({
  labels: os === "ios" ? topInset : 0,
  emptyState: os === "ios" && showsLabels ? 0 : topInset,
});
