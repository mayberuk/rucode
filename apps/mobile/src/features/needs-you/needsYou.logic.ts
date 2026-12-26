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
import { msg, part, plural } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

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
  return { inbox: combineQuestionInboxes(sources), chiefKeys, withoutList, failed, withOlder };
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

/** What the screen says about each environment, and whether it may claim the list is empty. */
export function screenNotices(
  view: QuestionInboxesView,
  environments: ReadonlyArray<ScreenEnvironment>,
  isReady: boolean,
) {
  let loading = !isReady;
  let unread = false;
  let read = false;
  const problems: Array<ScreenProblem> = [];
  for (const { environmentId, label, phase, enabled } of environments) {
    if (!enabled) continue;
    const found = view.inbox.problems.find((problem) => problem.environmentId === environmentId);
    const status = found?.status;
    const lost = view.failed.get(environmentId);
    const waiting = view.inbox.loading.includes(environmentId);
    const report = (problem: EnvironmentProblem, retry: boolean) =>
      problems.push({
        environmentId,
        label,
        problem,
        retry,
        asOf: (found ?? lost)?.asOf ?? null,
      });
    if (phase === "connecting" && waiting) {
      loading = true;
    } else if (phase !== "connected") {
      unread = true;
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

const anythingCounted = (view: QuestionInboxesView) =>
  view.inbox.needsYou + view.inbox.readyCount > 0;

export const chiefRowShowsLabels = (view: QuestionInboxesView, key: string) =>
  view.chiefKeys.has(key) && anythingCounted(view);

/** Chief's counted label already says Needs you, so its own status gives way. */
export const chiefRowHidesStatus = (view: QuestionInboxesView, key: string, status: string) =>
  status === "action" && view.chiefKeys.has(key) && view.inbox.needsYou > 0;

/** `rows` are the threads the list holds: a filter, search or fold can leave Chief out. */
export const listShowsLabels = (
  view: QuestionInboxesView,
  rows: ReadonlyArray<{ readonly environmentId: string; readonly id: string }>,
) =>
  anythingCounted(view) &&
  !rows.some((row) => view.chiefKeys.has(chiefThreadKey(row.environmentId, row.id)));

/** A held answer offers Undo while seconds remain; a recording one offers nothing. */
export function questionControls(item: QuestionInboxItem, secondsLeft: number) {
  if (item.pending !== null) return secondsLeft > 0 ? "undo" : "held";
  return item.progress?.status === "recording" ? "recording" : "options";
}

/** What the row says in place of its buttons, or null while it has them. */
export function questionStatus(
  item: QuestionInboxItem,
  secondsLeft: number,
  translate: MessageResolver,
) {
  if (item.pending !== null) {
    const { label } = item.pending;
    return secondsLeft > 0 ? `${label} · ${translate(msg`${{ seconds: secondsLeft }} s`)}` : label;
  }
  return item.progress?.status === "recording" ? translate(msg("Recording")) : null;
}

const isQuestionInboxError = Schema.is(QuestionInboxError);

const REASONS: Record<QuestionInboxError["reason"], string> = {
  "not-found": msg("This question is no longer there."),
  closed: msg("This question is already closed"),
  "too-late": msg("Too late to undo"),
  "nowhere-to-answer": msg("Open the thread to answer"),
  "not-recorded": msg("The answer wasn't recorded. Try again."),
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

/** An older entry has no button: the server refuses Done once an entry has aged out. */
export function readyAction(item: ReadyToTryItem, older: boolean) {
  if (older) return null;
  return item.doneAt === null ? "done" : "undo";
}

/** The link to offer: agents wrote it, so only a web address opens. */
export const webLink = (link: string | null) =>
  link !== null && /^https?:\/\//i.test(link) ? link : null;
