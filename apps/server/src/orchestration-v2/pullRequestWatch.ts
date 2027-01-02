import type {
  OrchestrationV2Notification,
  OrchestrationV2ThreadProjection,
  ThreadNewsItem,
} from "@t3tools/contracts/orchestrationV2";
import type {
  PullRequestCheck,
  PullRequestComment,
  PullRequestDetail,
} from "@t3tools/contracts/pullRequest";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import {
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  threadPullRequestKeyOf,
} from "../sourceControl/threadPullRequests.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto digest is effectful; a sync hash keeps evaluatePullRequestWatch pure.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Bounds consecutive comment-only wakes to stop bot reply loops; check, conflict, or push news resets it. */
export const PULL_REQUEST_WATCH_WAKE_LIMIT = 10;
/** How long a head may go without any check before the agent is told none reported. */
export const PULL_REQUEST_WATCH_NO_CHECKS_MS = 15 * 60_000;
/** How long unfinished checks may read the same before the agent is told, so none holds its chat for good. */
export const PULL_REQUEST_WATCH_QUIET_CHECKS_MS = 60 * 60_000;
/** A push can target another branch, so an unchanged head cannot hold the thread forever. */
export const PUSH_GRACE_MS = 30_000;
const LISTED_ITEMS = 10;
/** The finished wake is the only one to name held failures, so it lists far more of them. */
const LISTED_FAILURES = 100;

export type PullRequestWatchChange =
  | {
      readonly kind: "checks-failed";
      readonly failed: ReadonlyArray<PullRequestCheck>;
      /** CI jobs still run, so later failures wait for the wake that says every check finished. */
      readonly moreRunning?: true;
    }
  | { readonly kind: "checks-passed"; readonly count: number; readonly required: boolean }
  | {
      readonly kind: "checks-finished";
      readonly passed: number;
      readonly failing: ReadonlyArray<PullRequestCheck>;
    }
  | { readonly kind: "checks-awaiting-approval"; readonly checks: ReadonlyArray<PullRequestCheck> }
  | { readonly kind: "remarks"; readonly remarks: ReadonlyArray<PullRequestComment> }
  | { readonly kind: "no-checks"; readonly minutes: number }
  | { readonly kind: "checks-unread"; readonly minutes: number }
  | {
      readonly kind: "checks-stuck";
      readonly since: string;
      readonly pending: ReadonlyArray<PullRequestCheck>;
    }
  | { readonly kind: "conflicting" }
  | { readonly kind: "needs-rebase" }
  | { readonly kind: "merge-queue-removed"; readonly reason: string | null };

export interface PullRequestWatchReport {
  readonly changes: ReadonlyArray<PullRequestWatchChange>;
  readonly currentFailures: ReadonlyArray<PullRequestCheck>;
  readonly next: ThreadPullRequestWatch;
  readonly exhausted: boolean;
}

const checkIdentity = (check: PullRequestCheck) => check.attemptId ?? check.url ?? check.name;

const isFailedCheck = (check: PullRequestCheck) =>
  check.status === "failure" || check.status === "cancelled";

// A known failure keeps the identity it was stored under: waiting news refers to it, and older
// watches saved a URL where an attempt ID is now known.
function matchFailures(
  checks: ReadonlyArray<PullRequestCheck>,
  names: readonly string[],
  runs: readonly string[] | undefined,
) {
  const failing = checks.filter(isFailedCheck);
  const known = new Map<PullRequestCheck, number>();
  for (const check of failing) {
    const index = names.findIndex(
      (name, at) =>
        name === check.name &&
        (runs === undefined ||
          runs[at] === check.attemptId ||
          runs[at] === (check.url ?? check.name)),
    );
    if (index !== -1) known.set(check, index);
  }
  // Beside checks with attempt IDs, one without is a status, whose URL can change without a retry.
  if (checks.some((check) => check.attemptId !== undefined)) {
    for (const check of failing) {
      if (check.attemptId !== undefined || known.has(check)) continue;
      const taken = new Set(known.values());
      const index = names.findIndex((name, at) => name === check.name && !taken.has(at));
      if (index !== -1) known.set(check, index);
    }
  }
  const newlyFailed = failing.filter((check) => !known.has(check));
  const retained = [...known].sort(([, a], [, b]) => a - b);
  // Newest first, so a capped list keeps the latest retry even when the host lists it last.
  return {
    newlyFailed,
    failed: [...newlyFailed, ...retained.map(([check]) => check)],
    failedRunIds: [
      ...newlyFailed.map(checkIdentity),
      ...retained.map(([check, index]) => runs?.[index] ?? checkIdentity(check)),
    ],
  };
}

// A GitHub Actions job's URL extends its workflow run's URL; their names need not match.
const workflowRunOf = (url: string | null) => url?.match(/^.*\/actions\/runs\/\d+/)?.[0] ?? null;
// A running CI job ends, if only by timing out. An idle one or another system's check, such as a
// review bot's, may stay pending forever, so waiting for one could hold a failure back for good.
const isRunningCiJob = (check: PullRequestCheck) =>
  check.status === "pending" &&
  check.idle !== true &&
  check.url !== null &&
  (workflowRunOf(check.url) !== null || /\/-\/(?:jobs|pipelines)\/\d+/.test(check.url));
const isRunJob = (check: PullRequestCheck) => /\/actions\/runs\/\d+\/job/.test(check.url ?? "");
// A fork approval holds a whole run. An environment holds one job, and a run can have several.
// Older versions saved the bare run URL for both.
const approvalKey = (check: PullRequestCheck) => {
  const run = workflowRunOf(check.url);
  if (run === null) return check.name;
  return isRunJob(check) ? `${run} ${check.name}` : `${run}/`;
};

const runningReview = Schema.Struct({
  status: Schema.Literal("running"),
  has_any_findings: Schema.NullOr(Schema.Literal(false)),
  has_unresolved_findings: Schema.NullOr(Schema.Literal(false)),
});
// The connector can send an all-null security review when only code review runs.
const inactiveReview = Schema.Struct({
  commit_sha: Schema.Null,
  status: Schema.Null,
  has_any_findings: Schema.Null,
  has_unresolved_findings: Schema.Null,
});
const decodeCodexProgress = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      code_review: runningReview,
      security_review: Schema.optional(Schema.Union([Schema.Null, inactiveReview, runningReview])),
    }),
  ),
);

const botLogin = (remark: PullRequestComment) =>
  remark.author?.login.toLowerCase().replace(/\[bot\]$/, "");

/** Identifies the failed pre-merge checks in a CodeRabbit summary; null when it lists none. */
function preMergeFailuresDigest(body: string): string | null {
  const start = body.indexOf("<!-- pre_merge_checks_walkthrough_start -->");
  if (start === -1) return null;
  const end = body.indexOf("<!-- pre_merge_checks_walkthrough_end -->", start);
  const section = body.slice(start, end === -1 ? undefined : end);
  // The heading carries a count; a passed check's explanation can quote the bare words.
  const failures = section.search(/Failed checks(?:: | \()\d/);
  if (failures === -1) return null;
  return NodeCrypto.createHash("sha256").update(section.slice(failures)).digest("base64url");
}

const vercelProject =
  /^(?:<a href="https:\/\/vercel\.com\/[^"]+"><sup><img [^<>]+><\/sup><\/a> )?\[[\w.-]+\]\(https:\/\/vercel\.com\/[^\s()]+\)$/;
const vercelDeployment =
  /^!\[(Ready|Building|Skipped|Ignored)\]\(https:\/\/[^\s()]+\) \[\1\]\(https:\/\/[^\s()]+\)$/;
const vercelAction = /^\[(Preview|v0)\]\(https:\/\/[^\s()]+\)$/;
const vercelUpdated =
  /^<relative-time datetime="[\dT:.Z-]+">[A-Z][a-z]{2} \d{1,2}, \d{4} \d{1,2}:\d{2}[ap]m UTC<\/relative-time>$/;
const vercelRequestReview =
  /^<a href="https:\/\/vercel\.com\/vercel-agent\/request-review\?[^\s"<>]+" rel="noreferrer"><picture><source media="\(prefers-color-scheme: dark\)" srcset="https:\/\/agents-vade-review\.vercel\.sh\/request-review-dark\.svg"><source media="\(prefers-color-scheme: light\)" srcset="https:\/\/agents-vade-review\.vercel\.sh\/request-review-light\.svg"><img src="https:\/\/agents-vade-review\.vercel\.sh\/request-review-light\.svg" alt="Request Review"><\/picture><\/a>$/;

function isRoutineVercelUpdate(body: string): boolean {
  if (!/^\[vc\]: #\S+\r?\n/.test(body)) return false;
  const [, intro, ...lines] = body.split(/\r?\n/);
  if (
    intro !==
    "The latest updates on your projects. Learn more about [Vercel for GitHub](https://vercel.link/github-learn-more)."
  ) {
    return false;
  }
  // One comment can mix failed deployments with a collapsed table of skipped projects.
  let sawDeployment = false;
  for (const line of lines) {
    if (
      line === "" ||
      line === "| Project | Deployment | Actions | Updated |" ||
      line === "| :--- | :----- | :------ | :------ |" ||
      /^<details><summary>\d+ Skipped Deployments?<\/summary>$/.test(line) ||
      line === "</details>" ||
      vercelRequestReview.test(line)
    ) {
      continue;
    }
    if (!line.startsWith("| ") || !line.endsWith(" |")) return false;
    const cells = line.slice(2, -2).split(" | ");
    const [project, deployment, actions, updated] = cells;
    if (
      cells.length !== 4 ||
      !vercelProject.test(project!) ||
      !vercelDeployment.test(deployment!) ||
      (actions !== "" && !actions!.split(", ").every((action) => vercelAction.test(action))) ||
      !vercelUpdated.test(updated!)
    ) {
      return false;
    }
    sawDeployment = true;
  }
  return sawDeployment;
}

function isRoutineBotUpdate(
  remark: PullRequestComment,
  reported: ThreadPullRequestWatch["reportedPreMergeFailures"],
): boolean {
  const login = botLogin(remark);
  if (login === "vercel" && remark.kind === "issue-comment") {
    return isRoutineVercelUpdate(remark.body);
  }
  if (login === "chatgpt-codex-connector" && remark.kind === "issue-comment") {
    const header = remark.body.slice(0, 2_000);
    const state =
      /^<!-- codex-pull-request-review-summary -->\s*<!-- codex-review-state:v1 ([^\r\n]+) -->/.exec(
        header,
      )?.[1];
    return (
      state !== undefined &&
      header.includes("<summary><strong>Codex Review Summary</strong>: 🔄 Running</summary>") &&
      Option.isSome(decodeCodexProgress(state))
    );
  }
  if (login !== "coderabbitai") return false;
  if (
    /<!-- This is an auto-generated reply by CodeRabbit -->[\s\S]*?<summary>[^\p{L}<]*Actions? performed<\/summary>\s*(?:<dl>\s*<dd>\s*<br>\s*)?(?:Full review|Review) triggered\./u.test(
      remark.body.slice(0, 1_000),
    )
  ) {
    return true;
  }
  // Other notices share this marker, such as "Too many files!", which the agent can act on.
  if (
    !/<!-- This is an auto-generated comment: rate limited by coderabbit\.ai -->\s*> \[!WARNING\]\s*> ## Review limit reached\s/.test(
      remark.body.slice(0, 2_000),
    )
  ) {
    return false;
  }
  // The notice sits above the last walkthrough, whose failed checks may not have been reported.
  const failures = preMergeFailuresDigest(remark.body);
  return failures === null || (reported?.remarkId === remark.id && reported.digest === failures);
}

/** The host has shown checks running, not just none yet. */
export const pullRequestWatchChecksRunning = (watch: ThreadPullRequestWatch) =>
  watch.checksPending === true && watch.checksAwaitedSince == null;

export function evaluatePullRequestWatch(
  watch: ThreadPullRequestWatch,
  detail: Pick<
    PullRequestDetail,
    | "capabilities"
    | "headSha"
    | "checks"
    | "checksReadState"
    | "mergeability"
    | "viewer"
    | "author"
    | "rebaseRequired"
    | "mergeQueueRemoval"
  >,
  remarks: ReadonlyArray<PullRequestComment> | null,
  now: number,
): PullRequestWatchReport {
  const changes: Array<PullRequestWatchChange> = [];
  // A read without a head says nothing about pushes, so it keeps the last known one.
  const headSha = detail.headSha ?? watch.headSha;
  const headMoved = watch.headSha !== null && headSha !== watch.headSha;
  const checksBaseline = watch.awaitingBaseline !== undefined && !headMoved;

  // Hosts can return no checks on read failure; preserve prior state.
  let failedChecks = headMoved ? [] : watch.failedChecks;
  let failedRuns = headMoved ? undefined : watch.failedRuns;
  let passed = headMoved ? false : watch.passed;
  let passedChecks = headMoved ? [] : watch.passedChecks;
  let owedChecks = headMoved ? [] : (watch.owedChecks ?? []);
  const owedBefore = owedChecks;
  let heldFailures = headMoved ? undefined : watch.heldFailures;
  let awaitingApproval = headMoved ? [] : (watch.awaitingApproval ?? []);
  // A watch with rounds told of the holds it saved, bare run URLs included. Those keep their key,
  // so the same hold is not told again and its waiting news still finds it.
  const toldRuns = new Set(watch.approvalRounds === undefined ? [] : awaitingApproval);
  const holdKey = (check: PullRequestCheck) => {
    const run = workflowRunOf(check.url);
    return run !== null && toldRuns.has(run) ? run : approvalKey(check);
  };
  // A watch with no answer (saved before the field, or since a push) waits only while the clock
  // below runs.
  let checksPending = headMoved ? false : (watch.checksPending ?? watch.checksAwaitedSince != null);
  // An unavailable approval read cannot establish success or that no checks exist.
  const unread = detail.checks.some((check) => check.placeholder === true);
  const checks = detail.checks.filter((check) => check.placeholder !== true);
  const { failed, newlyFailed, failedRunIds } = matchFailures(checks, failedChecks, failedRuns);
  const held = checks.filter((check) => check.status === "action-required");
  const unfinished = checks.filter((check) => check.status === "pending" || held.includes(check));
  const newlyAwaiting: PullRequestCheck[] = [];
  // What passed before a hold is not news on the first read, or when an older version saw it.
  let passedEarlier = watch.headSha === null && held.length > 0;
  const failedBefore = failedChecks;
  const checksRound =
    (watch.checksRound ?? 0) +
    Number(
      !headMoved &&
        checks.length > 0 &&
        !unread &&
        failedBefore.some((name) => !failed.some((check) => check.name === name)),
    );
  let toldFailed = false;
  if (checks.length > 0) {
    // A run awaiting approval waits on a person, like a review, so only running checks count.
    // An unfinished baseline read keeps the seed below for the next one.
    checksPending =
      checks.some((check) => check.status === "pending") ||
      (checksBaseline && unread && watch.checksPending === true);
    // The baseline hides failures from before the watch, but CI running at the start can fail
    // before the first read.
    const ciRunning = checks.some(isRunningCiJob);
    const heldNames = heldFailures ?? [];
    const untold = failed.filter(
      (check) => newlyFailed.includes(check) || heldNames.includes(check.name),
    );
    if (untold.length > 0 && (!checksBaseline || watch.checksPending === true)) {
      if (heldFailures !== undefined && ciRunning) {
        heldFailures = [...new Set([...heldNames, ...untold.map((check) => check.name)])];
      } else {
        toldFailed = true;
        changes.push({
          kind: "checks-failed",
          failed: untold,
          ...(ciRunning && { moreRunning: true as const }),
        });
        heldFailures = ciRunning ? [] : heldFailures && [];
      }
    }
    failedChecks = failed.map((check) => check.name);
    failedRuns = failedRunIds;

    // Even the first read can find blocked CI. Runs on one head can appear in separate reads.
    const awaitingNow = new Set<string>();
    for (const check of held) {
      const key = holdKey(check);
      if (awaitingNow.has(key)) continue;
      awaitingNow.add(key);
      // v0.1.17 saved a bare run URL even when it silently recorded the initial hold.
      if (awaitingApproval.includes(workflowRunOf(key) ?? "")) passedEarlier = true;
      if (!awaitingApproval.includes(key)) newlyAwaiting.push(check);
    }

    // Reads can omit a hold. Keep a run's until its jobs show up, and a check's until it has a
    // result. GitHub shows one of several same-named checks, so any result under the name counts.
    const nameUnfinished = (name: string) => {
      const matching = checks.filter((check) => check.name === name);
      return (
        matching.length === 0 ||
        matching.some((check) => check.status === "pending" || check.status === "action-required")
      );
    };
    // GitHub deduplicates jobs across runs, so a visible pending job may hide one in an awaited run.
    // A pending check without a URL could be such a job; one with another host's URL cannot.
    const jobsPending = checks.some(
      (check) =>
        check.status === "pending" && (check.url === null || workflowRunOf(check.url) !== null),
    );
    const finished = new Set(
      jobsPending
        ? []
        : checks
            .filter((check) => check.status !== "action-required" && check.status !== "pending")
            .map((check) => workflowRunOf(check.url)),
    );
    awaitingApproval = [
      ...awaitingNow,
      ...awaitingApproval.filter((key) => {
        const run = workflowRunOf(key);
        if (awaitingNow.has(key)) return false;
        if (run === null) return nameUnfinished(key);
        if (key.startsWith(`${run} `)) return nameUnfinished(key.slice(run.length + 1));
        return !finished.has(run) && !held.some((check) => workflowRunOf(check.url) === run);
      }),
    ];
  }
  const required = checks.filter((check) => check.required === true);
  // Holds this read shows leave the other checks to pass alone. Required ones wait for a held
  // workflow run, whose jobs may be required, but not for an optional job.
  const gate = required.length > 0 ? required : checks.filter((check) => !held.includes(check));
  const apart = checks
    .filter((check) => required.length === 0 || (check.required !== true && isRunJob(check)))
    .map(holdKey);
  const passedNow =
    gate.length > 0 &&
    awaitingApproval.every((key) => apart.includes(key)) &&
    gate.every((check) => check.status !== "pending" && !isFailedCheck(check));
  if (checks.length > 0 && !(unread && passedNow)) {
    const gateNames = gate.map((check) => check.name);
    // A pass told on this head stays told through reruns until a gate check fails.
    const told = passed && passedChecks.length === 0 ? gateNames : passedChecks;
    const gateFailed = gate.some(isFailedCheck);
    // Checks can start and finish between sweeps; a new name in the gate is news.
    const gateGrew = gateNames.some((name) => !told.includes(name));
    // Other checks still pending when required ones passed are owed one wake when all settle.
    // Only those are owed, so later advisory churn never wakes. One turned required is gate news.
    const owed =
      !gateFailed && told.length > 0
        ? checks
            .filter((check) => check.required !== true && owedChecks.includes(check.name))
            .map((check) => check.name)
        : [];
    const settled =
      failed.length === 0 &&
      awaitingApproval.length === 0 &&
      checks.every((check) => check.status !== "pending");
    // A read can miss a hold, so nothing owed is dropped while one is known.
    owedChecks = !gateFailed && told.length > 0 && awaitingApproval.length > 0 ? owedChecks : owed;
    if (passedNow && (told.length === 0 || gateGrew)) {
      // CI running at the start that has since settled green is news. The start rollup can be
      // pending only on optional checks, so a passed gate alone is not.
      const ranBefore = watch.checksPending === true || failedBefore.length > 0;
      const news = checksBaseline
        ? watch.checksPending === true && (required.length === 0 || settled)
        : required.length > 0 || ranBefore || !passedEarlier;
      if (news) {
        changes.push({ kind: "checks-passed", count: gate.length, required: required.length > 0 });
      }
      owedChecks =
        required.length > 0
          ? unfinished.filter((check) => check.required !== true).map((check) => check.name)
          : [];
    } else if (settled && owed.length > 0) {
      changes.push({ kind: "checks-passed", count: checks.length, required: false });
      owedChecks = [];
    } else if (gateFailed) {
      // A failed gate never sends the passed wake. A failure seen while other checks run, or a
      // rerun, owes one wake once all have finished; one first told after the others finished gets
      // it now. When every check failed, the failed wake lists all of CI. Only emptiness of the
      // owed list matters, and the failed checks are never empty.
      const rerun = failedBefore.some((name) => !failedChecks.includes(name));
      const running =
        unread ||
        awaitingApproval.length > 0 ||
        checks.some((check) => check.status === "pending" || check.status === "action-required");
      if (running) {
        if (owedBefore.length > 0 || rerun || newlyFailed.length > 0) owedChecks = failedChecks;
      } else if (owedBefore.length > 0 || rerun || (toldFailed && failed.length < checks.length)) {
        changes.push({
          kind: "checks-finished",
          passed: checks.filter((check) => check.status === "success").length,
          failing: failed,
        });
      }
    }
    const allFinished =
      !unread &&
      awaitingApproval.length === 0 &&
      checks.every((check) => check.status !== "pending" && check.status !== "action-required");
    if (heldFailures !== undefined && allFinished) {
      heldFailures = undefined;
      if (failed.length > 0) {
        // The finished wake names every failure, so the ones held until now need no list of their own.
        const others = changes.filter(
          (change) => change.kind !== "checks-failed" && change.kind !== "checks-finished",
        );
        changes.splice(0, changes.length, ...others, {
          kind: "checks-finished",
          passed: checks.filter((check) => check.status === "success").length,
          failing: failed,
        });
        owedChecks = [];
      }
    }
    passed = passedNow;
    // Without required checks, told names add up, so a varying check list cannot wake twice.
    passedChecks = gateFailed
      ? []
      : !passedNow
        ? told
        : required.length > 0
          ? gateNames
          : [...new Set([...told, ...gateNames])];
  }
  const awaiting = changes.some((change) => change.kind === "checks-passed") ? held : newlyAwaiting;
  if (awaiting.length > 0) changes.push({ kind: "checks-awaiting-approval", checks: awaiting });

  // Only a head never read with checks waits for them; a legacy watch's clock starts at its next
  // push. CI can register late on any host, so every host waits, but running out of time is news
  // only where a host always reports checks, checks ran before the push, or the watch holds its
  // thread until merge: elsewhere an empty list can mean there are none.
  const awaitedBefore =
    headMoved || watch.awaitingBaseline === "all"
      ? DateTime.formatIso(DateTime.makeUnsafe(now))
      : (watch.checksAwaitedSince ??
        (watch.checksExpected ? DateTime.formatIso(DateTime.makeUnsafe(now)) : null));
  let checksAwaitedSince = checks.length > 0 ? null : awaitedBefore;
  let checksExpected =
    checksAwaitedSince !== null &&
    (watch.checksExpected === true || pullRequestWatchChecksRunning(watch));
  const awaitedMs = checksAwaitedSince === null ? 0 : now - Date.parse(checksAwaitedSince);
  if (!unread && awaitedMs >= PULL_REQUEST_WATCH_NO_CHECKS_MS) {
    if (
      detail.capabilities.checksAlwaysReport === true ||
      detail.checksReadState !== undefined ||
      checksExpected ||
      watch.until === "merged"
    ) {
      changes.push({ kind: "no-checks", minutes: Math.round(awaitedMs / 60_000) });
    }
    checksAwaitedSince = null;
    checksExpected = false;
    checksPending = false;
  } else if (checksAwaitedSince !== null) {
    checksPending = true;
  }

  let checksUnreadSince = headMoved ? undefined : watch.checksUnreadSince;
  if (detail.checksReadState === "unread") {
    if (checksUnreadSince === undefined) {
      checksUnreadSince = DateTime.formatIso(DateTime.makeUnsafe(now));
    }
    if (
      checksUnreadSince !== null &&
      now - Date.parse(checksUnreadSince) >= PULL_REQUEST_WATCH_NO_CHECKS_MS
    ) {
      changes.push({
        kind: "checks-unread",
        minutes: Math.round((now - Date.parse(checksUnreadSince)) / 60_000),
      });
      checksUnreadSince = null;
      checksAwaitedSince = null;
      checksExpected = false;
    }
    checksPending = checksUnreadSince !== null;
  } else {
    checksUnreadSince = undefined;
  }

  let quietChecks = headMoved ? undefined : watch.quietChecks;
  // Partial reads count: one that keeps failing would otherwise hold the chat for good.
  if (checks.length > 0) {
    const pending = checks.filter((check) => check.status === "pending");
    const names = pending.map((check) => check.name).toSorted();
    if (pending.length === 0) {
      quietChecks = undefined;
    } else if (quietChecks?.checks.join("\n") !== names.join("\n")) {
      quietChecks = { checks: names, since: DateTime.formatIso(DateTime.makeUnsafe(now)) };
    } else if (
      quietChecks.told !== true &&
      now - Date.parse(quietChecks.since) >= PULL_REQUEST_WATCH_QUIET_CHECKS_MS
    ) {
      changes.push({ kind: "checks-stuck", since: quietChecks.since, pending });
      quietChecks = { ...quietChecks, told: true };
    }
  }
  // Told once: the watch stays on but holds nothing until a check changes.
  if (quietChecks?.told === true && detail.checksReadState !== "unread") checksPending = false;

  const own = (detail.viewer ?? detail.author?.login)?.toLowerCase();
  const through = Date.parse(watch.remarksThrough);
  const activeAt = (remark: PullRequestComment) => remark.editedAt ?? remark.createdAt;
  // Hosts can stamp remarks to the second, so remarks at the boundary time are told apart by ID.
  const fresh = (remarks ?? []).filter((remark) => {
    const at = Date.parse(activeAt(remark));
    return (
      (at > through || (at === through && !watch.remarkIds.includes(remark.id))) &&
      remark.author?.login.toLowerCase() !== own
    );
  });
  let reportedPreMergeFailures = watch.reportedPreMergeFailures;
  const actionable = fresh.filter(
    (remark) => !isRoutineBotUpdate(remark, watch.reportedPreMergeFailures),
  );
  for (const remark of actionable) {
    if (remark.kind !== "issue-comment" || botLogin(remark) !== "coderabbitai") continue;
    const digest = preMergeFailuresDigest(remark.body);
    if (digest !== null) reportedPreMergeFailures = { remarkId: remark.id, digest };
    else if (reportedPreMergeFailures?.remarkId === remark.id) reportedPreMergeFailures = undefined;
  }
  if (actionable.length > 0) changes.push({ kind: "remarks", remarks: actionable });
  const latest = Math.max(through, ...fresh.map((remark) => Date.parse(activeAt(remark))));
  const atLatest = fresh.filter((remark) => Date.parse(activeAt(remark)) === latest);
  const remarksThrough = latest === through ? watch.remarksThrough : activeAt(atLatest[0]!);
  const remarkIds = [
    ...(latest === through ? watch.remarkIds : []),
    ...atLatest.map((remark) => remark.id),
  ];

  // A conflict or rebase a push did not resolve is news for the new head. One from before the watch
  // is news too: GitHub starts no pull_request workflows on a conflict, so no check would wake it.
  const toldConflict = !headMoved && watch.conflicting;
  if (detail.mergeability === "conflicting" && !toldConflict) {
    changes.push({ kind: "conflicting" });
  }
  const toldRebase = !headMoved && watch.rebaseRequired === true;
  if (detail.rebaseRequired === true && !toldRebase) {
    changes.push({ kind: "needs-rebase" });
  }
  const rebaseRequired = detail.rebaseRequired ?? (headMoved ? undefined : watch.rebaseRequired);
  // "unknown" is a host still computing after a push; only a clean answer clears a conflict.
  const conflicting =
    detail.mergeability === "unknown" ? toldConflict : detail.mergeability === "conflicting";

  // The queue's checks run on a commit of its own, so its head can stay green after the queue
  // drops it. After the first read, IDs avoid comparing the server clock with the host clock.
  // The initial read uses whole seconds to exclude historical removals.
  const removal = detail.mergeQueueRemoval;
  if (
    removal !== undefined &&
    // Merging also records a removal, up to a second before the pull request reads as merged.
    removal.reason !== "merged" &&
    removal.id !== watch.mergeQueueRemovalId &&
    (watch.mergeQueueRemovalId !== undefined ||
      Date.parse(removal.removedAt) >= Math.floor(Date.parse(watch.startedAt) / 1000) * 1000)
  ) {
    changes.push({ kind: "merge-queue-removed", reason: removal.reason });
  }
  // Null records an empty baseline; historical IDs are saved without waking the watch.
  const mergeQueueRemovalId = removal?.id ?? watch.mergeQueueRemovalId ?? null;

  const commentsOnly = changes.length > 0 && changes.every((change) => change.kind === "remarks");
  const previousApprovals = watch.approvalRounds;
  const nextRound =
    (previousApprovals?.next ?? 0) +
    Number(watch.awaitingApproval?.some((key) => !awaitingApproval.includes(key)) ?? false);
  const approvalRounds = {
    next: nextRound,
    active: awaitingApproval.map((key) => ({
      key,
      round: previousApprovals?.active.find((entry) => entry.key === key)?.round ?? nextRound,
    })),
  };
  const progress = headMoved || (changes.length > 0 && !commentsOnly);
  const wakes = (progress ? 0 : watch.wakes) + (commentsOnly ? 1 : 0);
  return {
    changes,
    currentFailures: failed,
    next: {
      startedAt: watch.startedAt,
      headSha,
      failedChecks,
      ...(failedRuns !== undefined && { failedRuns }),
      checksRound,
      quietRound:
        (watch.quietRound ?? 0) +
        Number(quietChecks !== undefined && quietChecks.since !== watch.quietChecks?.since),
      approvalRounds,
      conflictRound: (watch.conflictRound ?? 0) + Number(toldConflict && !conflicting),
      rebaseRound: (watch.rebaseRound ?? 0) + Number(toldRebase && rebaseRequired === false),
      passed,
      passedChecks,
      owedChecks,
      ...(heldFailures !== undefined && { heldFailures }),
      awaitingApproval,
      remarksThrough,
      remarkIds,
      ...(reportedPreMergeFailures !== undefined && { reportedPreMergeFailures }),
      conflicting,
      rebaseRequired,
      mergeQueueRemovalId,
      wakes,
      // Only a read that cannot be trusted to show the checks leaves the baseline to the next one.
      ...(checksBaseline &&
        (unread || (detail.headSha === undefined && checks.length === 0)) && {
          awaitingBaseline: "checks" as const,
        }),
      checksAwaitedSince,
      ...(checksUnreadSince !== undefined && { checksUnreadSince }),
      checksPending,
      ...(quietChecks !== undefined && { quietChecks }),
      ...(checksExpected && { checksExpected }),
      ...(watch.until !== undefined && { until: watch.until }),
    },
    exhausted: commentsOnly && wakes >= PULL_REQUEST_WATCH_WAKE_LIMIT,
  };
}

/**
 * Whether the watch is sure to wake its thread: running checks whose end is news, or a merge the
 * agent waits for. Stricter than holding the thread, since a watch can stop holding silently, as
 * when no check ever shows up or a rerun passes again.
 */
export function pullRequestWatchWillWake(
  link: Pick<ThreadPullRequestLink, "source" | "snapshot" | "watch">,
): boolean {
  const { watch, snapshot } = link;
  if (watch === undefined || link.source === "stack-dismissed") return false;
  // The agent gets no wake for a merge or close it made itself. Until a read shows it here,
  // AgentPullRequestEnds has it.
  if (snapshot !== null && snapshot.state !== "open") return false;
  if (watch.until === "merged") return true;
  if (!pullRequestWatchChecksRunning(watch) || (watch.awaitingApproval ?? []).length > 0) {
    return false;
  }
  const owed = (watch.owedChecks ?? []).length > 0;
  const failed = watch.failedChecks.length > 0;
  return watch.passed || watch.passedChecks.length > 0
    ? owed && !failed
    : owed || !failed || watch.heldFailures !== undefined;
}

function listed<T>(
  items: ReadonlyArray<T>,
  line: (item: T) => string,
  limit = LISTED_ITEMS,
): Array<string> {
  const lines = items.slice(0, limit).map(line);
  if (items.length > limit) lines.push(`  - and ${items.length - limit} more`);
  return lines;
}

const approvalBatch = (checks: ReadonlyArray<PullRequestCheck>) => ({
  total: checks.length,
  lines: checks
    .slice(0, LISTED_ITEMS)
    .map((check) => `  - ${check.name}${check.url ? ` ${check.url}` : ""}`),
});

const approvalLines = (
  batch: { readonly total: number; readonly lines: readonly string[] },
  commit: string,
) => [
  `- Checks are waiting for approval or action from a maintainer${commit}:`,
  ...batch.lines,
  ...(batch.total > batch.lines.length ? [`  - and ${batch.total - batch.lines.length} more`] : []),
];

const failedCheckLine = (check: PullRequestCheck) =>
  `  - ${check.name}${check.status === "failure" ? "" : ` (${check.status})`}${check.url ? ` ${check.url}` : ""}`;

function changeLines(
  change: PullRequestWatchChange,
  context: { readonly baseBranch: string; readonly commit: string },
): Array<string> {
  switch (change.kind) {
    case "checks-failed":
      return [
        `- Checks failed${context.commit}:`,
        ...listed(change.failed, failedCheckLine),
        ...(change.moreRunning === true
          ? [
              "  Other CI jobs are still running. RuCode does not wake you for each further failure, only once more when every check has finished, with all failures listed.",
            ]
          : []),
      ];
    case "checks-finished":
      return [
        `- Every check has finished${context.commit}: ${change.passed} passed, ${change.failing.length} still failing:`,
        ...listed(change.failing, failedCheckLine, LISTED_FAILURES),
      ];
    case "checks-awaiting-approval":
      return approvalLines(approvalBatch(change.checks), context.commit);
    case "checks-passed":
      return [
        `- All ${change.count} ${change.required ? "required " : ""}${change.count === 1 ? "check" : "checks"} passed${context.commit}.`,
      ];
    case "remarks":
      return [
        `- ${change.remarks.length} new ${change.remarks.length === 1 ? "comment" : "comments"}:`,
        ...listed(change.remarks, (remark) => {
          const verdict = remark.reviewState?.toUpperCase();
          const action =
            verdict === "APPROVED"
              ? remark.approvalConfirmed === false
                ? "reviewed (approval not confirmed)"
                : "approved"
              : verdict === "CHANGES_REQUESTED"
                ? "requested changes"
                : "commented";
          return `  - ${remark.author?.login ?? "someone"} ${action}${remark.url ? ` ${remark.url}` : ""}`;
        }),
      ];
    case "no-checks":
      return [
        `- No checks have reported${context.commit} after ${change.minutes} minutes. None may be configured to run on this change.`,
      ];
    case "checks-unread":
      return [
        `- Check results could not be read${context.commit} after ${change.minutes} minutes.`,
      ];
    case "checks-stuck":
      return [
        `- Checks have been queued since ${change.since} with no change:`,
        ...listed(change.pending, (check) => `  - ${check.name}`),
      ];
    case "needs-rebase":
      return [`- The branch requires a rebase onto ${context.baseBranch}.`];
    case "conflicting":
      return [`- The branch now conflicts with ${context.baseBranch}.`];
    case "merge-queue-removed":
      return ["- It was removed from the merge queue without merging."];
  }
}

const SUMMARY: Record<PullRequestWatchChange["kind"], string> = {
  "checks-failed": "checks failed",
  "checks-passed": "checks passed",
  "checks-finished": "checks finished",
  "checks-awaiting-approval": "checks await approval",
  remarks: "new comments",
  "no-checks": "no checks reported",
  "checks-unread": "checks stuck",
  "checks-stuck": "checks stuck",
  conflicting: "merge conflict",
  "needs-rebase": "rebase required",
  "merge-queue-removed": "removed from merge queue",
};

const WATCHING_CLOSING =
  "Look into each item and act on it as your task requires. This PR stays linked and watched, so do not link, watch, or list it again. End your turn when you are done, and RuCode wakes you on the next change. When you hand the work back to the user, call unwatch_pull_request first so the thread returns to their inbox.";
const WATCHING_CLOSING_PLURAL =
  "Look into each item and act on it as your task requires. Each PR RuCode still watches stays linked and watched, so do not link, watch, or list them again. End your turn when you are done, and RuCode wakes you on the next change. When you hand the work back to the user, call unwatch_pull_request for each first so the thread returns to their inbox.";

/** Only the agent knows whether its reply leaves something open once the thread can settle. */
export const PULL_REQUEST_ENDED_CLOSING =
  "A merged or closed PR can settle this thread when your turn ends. If you leave work unfinished or need the user's answer, first call t3_thread_organize with action unsettle to keep it open. A later wake clears that, so call it again if that turn also leaves something open.";

/** Sent only on an indefinite snooze: a timed one brings the thread back by itself. */
export const SNOOZED_WAKE_NOTE =
  "This thread is snoozed with no end time, and this wake does not end the snooze, so the user will not see your reply. If what they are waiting for happened, you changed something, or you need them, call t3_thread_organize with action unsnooze before you reply. Otherwise leave it snoozed, and do not snooze it again.";

export interface PullRequestWatchWake {
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
}

/** One wake for news on several pull requests, with the closing instructions said once. */
export function combinePullRequestWatchWakes(
  wakes: readonly [PullRequestWatchWake, ...ReadonlyArray<PullRequestWatchWake>],
): PullRequestWatchWake {
  if (wakes.length === 1) return wakes[0];
  const closings = [
    [`\n\n${PULL_REQUEST_ENDED_CLOSING}`, PULL_REQUEST_ENDED_CLOSING],
    [`\n\n${WATCHING_CLOSING}`, WATCHING_CLOSING_PLURAL],
  ] as const;
  const outcomes = wakes.map((wake) => wake.notification.outcome);
  return {
    text: [
      ...wakes.map(({ text }) => {
        const closing = closings.find(([single]) => text.endsWith(single));
        return closing ? text.slice(0, -closing[0].length) : text;
      }),
      ...closings.flatMap(([single, combined]) =>
        wakes.some(({ text }) => text.endsWith(single)) ? [combined] : [],
      ),
    ].join("\n\n"),
    notification: {
      source: { kind: "monitor" },
      outcome: outcomes.includes("failed")
        ? "failed"
        : outcomes.every((outcome) => outcome === "completed")
          ? "completed"
          : "updated",
      summary: wakes.map((wake) => wake.notification.summary).join("; "),
    },
  };
}

export function pullRequestWatchEndMessage(input: {
  readonly number: number;
  readonly url: string;
  readonly detail: Pick<PullRequestDetail, "state" | "baseBranch" | "mergeCommitSha" | "mergedBy">;
}): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const { detail } = input;
  const merged = detail.state === "merged";
  const how = merged
    ? [
        `was merged into ${detail.baseBranch}`,
        detail.mergedBy ? ` by ${detail.mergedBy.login}` : "",
        detail.mergeCommitSha ? ` as ${detail.mergeCommitSha.slice(0, 7)}` : "",
      ].join("")
    : "was closed without merging";
  return {
    text: `${[
      `Pull request #${input.number} (${input.url}) ${how}, so RuCode stopped watching it.`,
      ...(merged ? [] : ["If it is reopened, call watch_pull_request to watch it again."]),
    ].join(" ")}\n\n${PULL_REQUEST_ENDED_CLOSING}`,
    notification: {
      source: { kind: "monitor" },
      outcome: merged ? "completed" : "updated",
      summary: `#${input.number}: ${merged ? "merged" : "closed"}, stopped watching`,
    },
  };
}

export function pullRequestWatchNews(
  link: ThreadPullRequestLink,
  report: PullRequestWatchReport,
  detail: Pick<PullRequestDetail, "baseBranch" | "checks">,
  readAt: string,
): ThreadNewsItem[] {
  const { next, exhausted } = report;
  const { headSha, startedAt } = next;
  const commit = headSha === null ? "" : ` on ${headSha.slice(0, 7)}`;
  const holdOf = (check: PullRequestCheck) =>
    next.approvalRounds?.active.find(
      ({ key }) => key === approvalKey(check) || key === workflowRunOf(check.url),
    ) ?? { key: approvalKey(check), round: undefined };
  const rows: ThreadNewsItem[] = [];
  const add = (
    change: PullRequestWatchChange,
    identity: unknown,
    check?: string,
    round?: number,
    extraLines: readonly string[] = [],
  ) => {
    const { kind } = change;
    const remark = kind === "remarks" ? change.remarks[0] : undefined;
    const lines = [
      ...changeLines(change, { baseBranch: detail.baseBranch, commit }),
      ...extraLines,
    ];
    rows.push({
      subject: threadPullRequestKeyOf(link),
      happeningKey: JSON.stringify([
        kind,
        remark || kind === "merge-queue-removed" ? null : headSha,
        identity,
        ...(round === undefined ? [] : [startedAt, round]),
      ]),
      sentence: (remark ? lines.slice(1) : lines).join("\n").trim(),
      link: link.url,
      happenedAt: remark?.editedAt ?? remark?.createdAt ?? readAt,
      detail: {
        // Linked servers on an older version reject kinds they do not know when a thread moves there.
        kind: kind === "checks-unread" ? "no-checks" : kind,
        ...(kind === "checks-unread" && { check: "unread" }),
        headSha,
        startedAt,
        number: link.number,
        summary: SUMMARY[kind],
        outcome:
          kind === "checks-passed"
            ? "completed"
            : kind === "checks-failed" ||
                kind === "checks-finished" ||
                kind === "conflicting" ||
                kind === "needs-rebase" ||
                kind === "merge-queue-removed"
              ? "failed"
              : "updated",
        ...(check !== undefined && { check }),
        ...(round !== undefined && { round }),
        ...(exhausted && { ended: true }),
      },
    });
  };
  for (const change of report.changes) {
    switch (change.kind) {
      case "remarks":
        for (const remark of change.remarks)
          add({ ...change, remarks: [remark] }, [remark.id, remark.editedAt]);
        break;
      case "checks-failed":
        for (const check of change.failed) {
          const run =
            next.failedRuns?.[report.currentFailures.indexOf(check)] ?? checkIdentity(check);
          add({ ...change, failed: [check] }, run, run, next.checksRound);
        }
        break;
      case "checks-awaiting-approval":
        for (const check of change.checks) {
          const { key, round } = holdOf(check);
          add({ ...change, checks: [check] }, key, key, round);
        }
        break;
      case "conflicting":
        add(change, null, undefined, next.conflictRound);
        break;
      case "needs-rebase":
        add(change, null, undefined, next.rebaseRound);
        break;
      case "merge-queue-removed":
        add(change, next.mergeQueueRemovalId);
        break;
      case "checks-passed": {
        // A hold told earlier gets no second row, so the pass itself says it still stands.
        const stillHeld = report.changes
          .flatMap((other) => (other.kind === "checks-awaiting-approval" ? other.checks : []))
          .filter((check) => link.watch?.awaitingApproval?.includes(holdOf(check).key));
        add(
          change,
          [change.required, change.count, detail.checks.map(checkIdentity).toSorted()],
          undefined,
          next.checksRound,
          stillHeld.length > 0 ? approvalLines(approvalBatch(stillHeld), commit) : [],
        );
        break;
      }
      case "checks-stuck":
        add(change, change.pending.map(checkIdentity).toSorted(), undefined, next.quietRound);
        break;
      case "checks-finished":
      case "no-checks":
      case "checks-unread":
        add(change, detail.checks.map(checkIdentity).toSorted(), undefined, next.checksRound);
    }
  }
  return rows;
}

function watchText(number: number, url: string, lines: readonly string[], exhausted = false) {
  return [
    `Update on pull request #${number} (${url}), which RuCode is watching for you:`,
    ...lines,
    "",
    exhausted
      ? `RuCode stopped watching after ${PULL_REQUEST_WATCH_WAKE_LIMIT} comment-only updates in a row. Call watch_pull_request to watch it again.`
      : WATCHING_CLOSING,
  ].join("\n");
}

export function combineQueuedCheckNotice(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
  wake: PullRequestWatchWake,
) {
  const { source } = wake.notification;
  if (source.kind !== "monitor") return;
  const { pullRequest: stamp, approvalBatch: incoming } = source;
  if ((!incoming && !source.failureBatch) || !stamp?.headSha || source.otherPullRequests) return;
  const link = threadPullRequestsOf(projection.thread).find((candidate) =>
    threadPullRequestKeysEqual(candidate, stamp),
  );
  if (!link) return;
  const queued = new Set(
    projection.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
  );
  for (const message of projection.messages) {
    if (!queued.has(message.id) || !message.notification) continue;
    const previous = message.notification.source;
    if (
      previous.kind !== "monitor" ||
      previous.otherPullRequests ||
      !previous.pullRequest ||
      previous.pullRequest.watchStartedAt !== stamp.watchStartedAt ||
      previous.pullRequest.headSha !== stamp.headSha ||
      !threadPullRequestKeysEqual(previous.pullRequest, stamp)
    ) {
      continue;
    }

    if (source.failureBatch && previous.failureBatch) return { ...message, ...wake };
    if (!incoming || !previous.approvalBatch) continue;
    const batch = {
      total: previous.approvalBatch.total + incoming.total,
      lines: [...previous.approvalBatch.lines, ...incoming.lines].slice(0, LISTED_ITEMS),
    };
    return {
      ...message,
      text: watchText(
        stamp.number,
        link.url,
        approvalLines(batch, ` on ${stamp.headSha.slice(0, 7)}`),
      ),
      notification: { ...message.notification, source: { ...previous, approvalBatch: batch } },
    };
  }
}

export function pullRequestWatchMessage(items: readonly ThreadNewsItem[], uncertain = false) {
  const sections: PullRequestWatchWake[] = [];
  for (const group of Map.groupBy(items, (item) => item.subject).values()) {
    const first = group[0]!;
    const ending = group.find((row) => row.detail.ended && row.detail.kind !== "remarks");
    const remarks = group.filter((row) => row.detail.kind === "remarks");
    const updates = group.filter((row) => !row.detail.ended && row.detail.kind !== "remarks");
    const lines = [...new Set(updates.map((row) => row.sentence))];
    if (remarks.length)
      lines.push(
        `- ${remarks.length} new comment${remarks.length === 1 ? "" : "s"}:`,
        ...remarks.map((row) => `  ${row.sentence}`),
      );
    const summary = [...new Set(group.map((row) => row.detail.summary))];
    const exhausted = remarks.some((row) => row.detail.ended);
    if (exhausted) summary.push("stopped watching");
    const at = group
      .map((row) => row.happenedAt)
      .toSorted()
      .at(-1);
    lines.push(`As of ${at}.`);
    const text = ending
      ? [ending.sentence, ...lines].join("\n")
      : watchText(first.detail.number, first.link, lines, exhausted);
    sections.push({
      text,
      notification: {
        source: { kind: "monitor" },
        outcome: group.some((row) => row.detail.outcome === "failed")
          ? "failed"
          : group.every((row) => row.detail.outcome === "completed")
            ? "completed"
            : "updated",
        summary: `#${first.detail.number}: ${summary.join(", ")}`,
      },
    });
  }
  const wake = combinePullRequestWatchWakes([sections[0]!, ...sections.slice(1)]);
  return uncertain ? { ...wake, text: `You may have had this already.\n\n${wake.text}` } : wake;
}

/**
 * A cheap superset of active threads whose payload may hold a pull request `watch` key: in
 * canonical JSON the key is the token `"watch"` or escapes one of its ASCII letters as `\u00XX`.
 * Partial indexes reject json_each, so readers recheck links exactly and must spell this the same.
 */
export const PULL_REQUEST_WATCH_CANDIDATE_CONDITION = `deleted_at IS NULL AND archived_at IS NULL
  AND (instr(payload_json, '"watch"') > 0 OR instr(payload_json, char(92) || 'u00') > 0)`;
