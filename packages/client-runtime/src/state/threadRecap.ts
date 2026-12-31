import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import type { PullRequestChecksState, PullRequestState } from "@t3tools/contracts/pullRequest";
import type { ClientSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";

import {
  resolveThreadCurrentPullRequestLink,
  visibleThreadPullRequests,
} from "../threadPullRequests.ts";
import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./models.ts";

export type ThreadRecapOfferAfter = ClientSettings["threadRecapOfferAfter"];

const OFFER_AFTER_MS: Record<Exclude<ThreadRecapOfferAfter, "off">, number> = {
  "30m": 30 * 60_000,
  "1h": 60 * 60_000,
  "4h": 4 * 60 * 60_000,
  "1d": 24 * 60 * 60_000,
};

export interface ThreadRecapOfferInput {
  /** The thread's visit watermark as it stood when the view opened; undefined without visit tracking. */
  readonly previousVisitAt: string | null | undefined;
  readonly latestRunCompletedAt: string | null;
  /** When the view opened, not a ticking clock: away time measured to now would keep growing while the user reads. */
  readonly now: number;
  readonly offerAfter: ThreadRecapOfferAfter;
}

/** How long the user was away, or null when the thread was never visited or the watermark is unreadable. */
export function recapAwayLabelInput(
  input: Pick<ThreadRecapOfferInput, "previousVisitAt" | "now">,
): number | null {
  if (input.previousVisitAt == null) return null;
  const visitedAt = Date.parse(input.previousVisitAt);
  return Number.isNaN(visitedAt) ? null : Math.max(0, input.now - visitedAt);
}

export function shouldOfferThreadRecap(input: ThreadRecapOfferInput): boolean {
  if (input.offerAfter === "off" || input.previousVisitAt === undefined) return false;
  if (input.latestRunCompletedAt === null) return false;
  const completedAt = Date.parse(input.latestRunCompletedAt);
  if (Number.isNaN(completedAt) || completedAt > input.now) return false;
  if (input.previousVisitAt === null) return true;
  const away = recapAwayLabelInput(input);
  return away !== null && away >= OFFER_AFTER_MS[input.offerAfter];
}

export type ThreadRecapMessage = Pick<
  OrchestrationV2ConversationMessage,
  "role" | "text" | "attachments" | "streaming" | "createdAt"
>;

/**
 * The server recaps only finished user and assistant messages with text or attachments,
 * so the rest never make a recap stale.
 */
export function newRecapMessageCount(
  messages: ReadonlyArray<ThreadRecapMessage>,
  sinceIso: string,
): number {
  const since = Date.parse(sinceIso);
  let count = 0;
  for (const message of messages) {
    if (
      !message.streaming &&
      message.role !== "system" &&
      DateTime.toEpochMillis(message.createdAt) > since &&
      (message.text.trim() !== "" || message.attachments.length > 0)
    ) {
      count++;
    }
  }
  return count;
}

export type ThreadRecapRunState = "running" | "finished" | "failed" | "stopped";

export type ThreadRecapFact =
  | { readonly kind: "run"; readonly state: ThreadRecapRunState; readonly at: string | null }
  | { readonly kind: "waiting" }
  | { readonly kind: "branch"; readonly branch: string }
  | {
      readonly kind: "changes";
      readonly fileCount: number;
      readonly insertions: number;
      readonly deletions: number;
    }
  | {
      readonly kind: "pullRequest";
      readonly number: number;
      readonly url: string;
      readonly state: PullRequestState | null;
      readonly isDraft: boolean;
      readonly checks: PullRequestChecksState | null;
    }
  | { readonly kind: "helpers"; readonly count: number };

export type ThreadRecapFactsInput = Pick<
  EnvironmentThreadShell,
  | "branch"
  | "pullRequests"
  | "runningSubagentCount"
  | "pendingUserInputAt"
  | "latestRun"
  | "runtime"
>;

export interface ThreadRecapVcsStatus {
  readonly fileCount: number;
  readonly insertions: number;
  readonly deletions: number;
}

function runFact(thread: ThreadRecapFactsInput): Extract<ThreadRecapFact, { kind: "run" }> | null {
  if (threadRuntimeIsActive(thread.runtime)) {
    return {
      kind: "run",
      state: "running",
      at: thread.runtime?.activityStartedAt ?? thread.latestRun?.startedAt ?? null,
    };
  }
  const run = thread.latestRun;
  if (run?.completedAt == null) return null;
  switch (run.status) {
    case "failed":
      return { kind: "run", state: "failed", at: run.completedAt };
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return { kind: "run", state: "stopped", at: run.completedAt };
    default:
      return { kind: "run", state: "finished", at: run.completedAt };
  }
}

/**
 * What RuCode itself knows about the thread right now, most urgent first: a live run, a question
 * waiting on the user, then where the work stands, and a finished run last.
 */
export function deriveThreadRecapFacts(
  thread: ThreadRecapFactsInput,
  vcs: ThreadRecapVcsStatus | null,
): ReadonlyArray<ThreadRecapFact> {
  const facts: ThreadRecapFact[] = [];
  const run = runFact(thread);
  if (run?.state === "running") facts.push(run);
  if (thread.pendingUserInputAt != null) facts.push({ kind: "waiting" });
  if (thread.branch) facts.push({ kind: "branch", branch: thread.branch });
  if (vcs !== null && vcs.fileCount > 0) facts.push({ kind: "changes", ...vcs });
  const pullRequest = resolveThreadCurrentPullRequestLink(
    visibleThreadPullRequests(thread.pullRequests),
  );
  if (pullRequest !== null) {
    facts.push({
      kind: "pullRequest",
      number: pullRequest.number,
      url: pullRequest.url,
      state: pullRequest.snapshot?.state ?? null,
      isDraft: pullRequest.snapshot?.isDraft ?? false,
      checks: pullRequest.snapshot?.checksState ?? null,
    });
  }
  const helpers = thread.runningSubagentCount ?? 0;
  if (helpers > 0) facts.push({ kind: "helpers", count: helpers });
  if (run !== null && run.state !== "running") facts.push(run);
  return facts;
}
