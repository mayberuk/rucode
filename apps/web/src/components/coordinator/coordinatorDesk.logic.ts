import type {
  CoordinatorCall,
  CoordinatorPullRequest,
  CoordinatorSnapshot,
  CoordinatorThreadRecord,
  RemoteThread,
} from "@t3tools/contracts";
import { readFact } from "@t3tools/shared/coordinator";

export interface DeskRow {
  readonly thread: CoordinatorThreadRecord | RemoteThread;
  readonly pullRequest: CoordinatorPullRequest | null;
}

export function groupDesk(snapshot: CoordinatorSnapshot, now: Date) {
  const needsYou: CoordinatorCall[] = [];
  const decided: CoordinatorCall[] = [];
  const shipping: DeskRow[] = [];
  const building: DeskRow[] = [];
  const parked: DeskRow[] = [];
  const done: DeskRow[] = [];
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const today = (at: string) => Date.parse(at) >= midnight && Date.parse(at) <= now.getTime();
  for (const call of snapshot.calls.open) {
    if (call.status === "waits-for-you") needsYou.push(call);
    if (call.status === "to-review") decided.push(call);
  }
  for (const thread of [...snapshot.threads, ...(snapshot.remoteThreads ?? [])]) {
    const remote = "environmentId" in thread;
    const requests = remote ? null : readFact(thread.pullRequests, snapshot.sources, now);
    const prs = remote ? thread.pullRequests : requests?.kind === "known" ? requests.value : [];
    const open = prs.filter((pr) => pr.state === "open");
    if (open.length) {
      for (const pullRequest of open) shipping.push({ thread, pullRequest });
      continue;
    }
    const row = { thread, pullRequest: null };
    const stageFact = remote ? null : readFact(thread.stage, snapshot.sources, now);
    const stage = remote
      ? thread.stage
      : stageFact?.kind === "known"
        ? stageFact.value.stage
        : null;
    const stageAt = remote ? thread.reportedAt : thread.stage.observedAt;
    if (
      prs.some((pr) => pr.state === "merged" && pr.mergedAt && today(pr.mergedAt)) ||
      (stage === "done" && today(stageAt))
    ) {
      done.push(row);
    } else if (
      stage === "paused" ||
      stage === "blocked" ||
      (!remote && thread.hold && Date.parse(thread.hold.until) > now.getTime())
    ) {
      parked.push(row);
    } else if (stage !== "done") {
      building.push(row);
    }
  }
  return {
    needsYou,
    decided,
    shipping,
    building,
    parked,
    done,
    reviewed: snapshot.calls.reviewedToday,
  };
}
