import { combineQuestionInboxes } from "@t3tools/client-runtime/state/question-inbox-view";
import {
  QuestionInboxError,
  type EnvironmentId,
  type InstalledCopy,
  type QuestionInboxItem,
  type QuestionInboxState,
  type ReadyToTryItem,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";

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
  const failed: Array<EnvironmentId> = [];
  const withOlder: Array<EnvironmentId> = [];
  for (const { environmentId, result } of results) {
    // A server without the list answers null and stays `waiting`, so only the value tells.
    const state = Option.getOrUndefined(AsyncResult.value(result));
    if (result._tag === "Failure") failed.push(environmentId);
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
  return { inbox: combineQuestionInboxes(sources), chiefKeys, withoutList, failed, withOlder };
}

export type QuestionInboxesView = ReturnType<typeof readQuestionInboxes>;

export type EnvironmentProblem =
  | "offline"
  | "needs-update"
  | "read-failed"
  | "dp-missing"
  | "dp-too-old";

export interface ScreenEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly phase: string;
  readonly enabled: boolean;
}

/** What the screen says about each environment, and whether it may claim the list is empty. */
export function screenNotices(
  view: QuestionInboxesView,
  environments: ReadonlyArray<ScreenEnvironment>,
  isReady: boolean,
) {
  let loading = !isReady;
  let unread = false;
  let read = false;
  const problems: Array<{
    environmentId: EnvironmentId;
    label: string;
    problem: EnvironmentProblem;
    retry: boolean;
  }> = [];
  for (const { environmentId, label, phase, enabled } of environments) {
    if (!enabled) continue;
    const status = view.inbox.problems.find(
      (problem) => problem.environmentId === environmentId,
    )?.status;
    const waiting = view.inbox.loading.includes(environmentId);
    const report = (problem: EnvironmentProblem, retry: boolean) =>
      problems.push({ environmentId, label, problem, retry });
    if (phase === "connecting" && waiting) {
      loading = true;
    } else if (phase !== "connected") {
      unread = true;
      report("offline", true);
    } else if (view.withoutList.includes(environmentId)) {
      report("needs-update", false);
    } else if (view.failed.includes(environmentId) || status === "failed") {
      unread = true;
      report("read-failed", true);
    } else if (status === "dp-missing") {
      report("dp-missing", false);
    } else if (status === "dp-too-old") {
      report("dp-too-old", false);
    } else if (waiting) {
      loading = true;
    } else {
      read = true;
    }
  }
  return {
    problems,
    loading,
    nothingWaiting: view.inbox.questions.length === 0 && read && !loading && !unread,
  };
}

const anythingCounted = (view: QuestionInboxesView) =>
  view.inbox.needsYou + view.inbox.readyCount > 0;

export const chiefRowShowsLabels = (view: QuestionInboxesView, key: string) =>
  view.chiefKeys.has(key) && anythingCounted(view);

/** Chief's counted label already says Needs you, so its own status gives way. */
export const chiefRowHidesStatus = (view: QuestionInboxesView, key: string, status: string) =>
  status === "action" && view.chiefKeys.has(key) && view.inbox.needsYou > 0;

export const listShowsLabels = (view: QuestionInboxesView) =>
  view.chiefKeys.size === 0 && anythingCounted(view);

/** A held answer offers Undo while seconds remain; a recording one offers nothing. */
export function questionControls(item: QuestionInboxItem, secondsLeft: number) {
  if (item.pending !== null) return secondsLeft > 0 ? "undo" : "held";
  return item.progress?.status === "recording" ? "recording" : "options";
}

const isQuestionInboxError = Schema.is(QuestionInboxError);

const REASONS: Record<QuestionInboxError["reason"], string> = {
  "not-found": msg("This question is no longer there."),
  closed: msg("This question is already closed."),
  "too-late": msg("Too late to undo."),
  "nowhere-to-answer": msg("There is no chat to answer in."),
  "not-recorded": msg("The answer was not recorded."),
  "dp-missing": msg("dispatch is not installed"),
  "dp-too-old": msg("dispatch needs an update"),
  refused: msg("The answer was refused."),
  failed: msg("That didn't work. Try again."),
};

/** Why a command was refused, in dispatch's own words when it gave any. Null for other errors. */
export function refusalLine(failure: unknown, translate: (encoded: string) => string) {
  if (!isQuestionInboxError(failure)) return null;
  return failure.detail ?? translate(REASONS[failure.reason]);
}

export const installedWord = (copy: InstalledCopy) =>
  copy.checked ? msg("Installed") : msg("Says it's installed");

export const nightWord = (item: ReadyToTryItem) =>
  item.source !== "night"
    ? null
    : item.failed
      ? msg("Failed overnight")
      : msg("Finished overnight");

/** The link to offer: agents wrote it, so only a web address opens. */
export const webLink = (link: string | null) =>
  link !== null && /^https?:\/\//i.test(link) ? link : null;
