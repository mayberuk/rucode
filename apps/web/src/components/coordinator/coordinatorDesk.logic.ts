import type {
  CoordinatorCall,
  CoordinatorPullRequest,
  CoordinatorSnapshot,
  CoordinatorStage,
  CoordinatorThreadRecord,
  RemoteThread,
} from "@t3tools/contracts";
import { isRunFinished, readFact } from "@t3tools/shared/coordinator";

import { coordinatorRuns } from "./coordinatorView.logic";

export interface DeskRow {
  readonly thread: CoordinatorThreadRecord | RemoteThread;
  readonly pullRequest: CoordinatorPullRequest | null;
  readonly helpers: ReadonlyArray<CoordinatorThreadRecord>;
}

export function groupDesk(snapshot: CoordinatorSnapshot, now: Date) {
  const needsYou: CoordinatorCall[] = [];
  const decided: CoordinatorCall[] = [];
  const lineage: DeskRow[] = [];
  const shipping: DeskRow[] = [];
  const building: DeskRow[] = [];
  const parked: DeskRow[] = [];
  const done: DeskRow[] = [];
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  // A run can settle after the desk's clock last ticked, so the snapshot's time counts as now too.
  const latest = Math.max(now.getTime(), Date.parse(snapshot.generatedAt));
  const today = (at: string) => Date.parse(at) >= midnight && Date.parse(at) <= latest;
  for (const call of snapshot.calls.open) {
    if (call.status === "waits-for-you") needsYou.push(call);
    if (call.status === "to-review") decided.push(call);
  }

  const placeOpen = (
    thread: CoordinatorThreadRecord | RemoteThread,
    helpers: ReadonlyArray<CoordinatorThreadRecord>,
    stage: CoordinatorStage | null | undefined,
    held: boolean,
  ) => {
    const remote = "environmentId" in thread;
    const prs = remote ? thread.pullRequests : (thread.pullRequests.value ?? []);
    const open = prs.filter((pr) => pr.state === "open");
    const unknown =
      !remote && readFact(thread.pullRequests, snapshot.sources, now).kind === "unknown";
    const parks = !open.length && (stage === "paused" || stage === "blocked" || held);
    if (!remote && thread.run.value !== null && !parks) {
      // With several open requests, showing one would pass its checks off as the run's.
      const only = !unknown && open.length === 1 ? open[0]! : null;
      lineage.push({ thread, pullRequest: only, helpers });
    } else if (open.length) {
      if (unknown) {
        shipping.push({ thread, pullRequest: null, helpers });
      } else {
        open.forEach((pullRequest, index) =>
          shipping.push({ thread, pullRequest, helpers: index === 0 ? helpers : [] }),
        );
      }
    } else if (parks) {
      parked.push({ thread, pullRequest: null, helpers });
    } else {
      building.push({ thread, pullRequest: null, helpers });
    }
  };

  for (const { record, helpers } of coordinatorRuns(snapshot.threads)) {
    const held = record.hold !== null && Date.parse(record.hold.until) > now.getTime();
    placeOpen(record, helpers, record.stage.value?.stage, held);
  }
  for (const record of snapshot.threads) {
    if (
      record.helper == null &&
      record.link.releasedAt === null &&
      isRunFinished(record) &&
      today(record.settledAt ?? record.stage.observedAt)
    ) {
      done.push({ thread: record, pullRequest: null, helpers: [] });
    }
  }
  for (const thread of snapshot.remoteThreads ?? []) {
    if (thread.stage !== "done") placeOpen(thread, [], thread.stage, false);
    else if (today(thread.reportedAt)) done.push({ thread, pullRequest: null, helpers: [] });
  }

  return {
    needsYou,
    decided,
    lineage,
    shipping,
    building,
    parked,
    done,
    reviewed: snapshot.calls.reviewedToday,
  };
}
