import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isPullRequestWatchTask } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

export interface WatcherLabel {
  readonly kind: "ci" | "shell" | "watch";
  /** Epoch ms on the thread's server clock, which may not have reached it; null when unknown. */
  readonly startedAtMs: number | null;
}

/** What a thread is waiting on, when that is a pull request's checks, a shell or a monitor. */
export function watcherLabel(thread: EnvironmentThreadShell): WatcherLabel | null {
  const since = (kind: WatcherLabel["kind"], iso: string | null | undefined): WatcherLabel => {
    const startedAtMs = Date.parse(iso ?? "");
    return { kind, startedAtMs: Number.isNaN(startedAtMs) ? null : startedAtMs };
  };
  // Read from the links: the pending list is empty during a run, while the watch stays on.
  // A watch outlives its checks until the pull request closes, so finished checks are not CI.
  const watch = thread.pullRequests.find(
    (link) =>
      link.source !== "stack-dismissed" &&
      link.watch !== undefined &&
      (link.watch.checksPending ?? link.watch.checksAwaitedSince != null),
  )?.watch;
  if (watch !== undefined) return since("ci", watch.startedAt);
  const task = thread.pendingBackgroundTasks.find(
    (candidate) =>
      candidate.awaited === true &&
      candidate.kind !== "subagent" &&
      !isPullRequestWatchTask(candidate),
  );
  if (task === undefined) return null;
  return since(task.kind === "monitor" ? "watch" : "shell", thread.latestRun?.completedAt);
}

/** Splits a leading "(status) " off a title; a title with nothing after it stays whole. */
export function splitTitleStatus(title: string): {
  readonly status: string | null;
  readonly title: string;
} {
  const match = /^\(([^()]*)\)\s+(.*)$/s.exec(title);
  const status = match?.[1]?.trim();
  const rest = match?.[2]?.trim();
  return status && rest ? { status, title: rest } : { status: null, title };
}
