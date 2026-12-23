import {
  type CoordinatorError,
  type CoordinatorPullRequest,
  PeerReportResult,
  REMOTE_THREAD_PULL_REQUESTS_MAX,
  REMOTE_THREAD_TITLE_MAX,
  type RemoteOversight,
  type RemoteThread,
  type ReportStatusParameters,
  type ReportStatusResult,
  StageValue,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { isPeerCallFailure, PeerMcpClient } from "../peer/PeerMcpClient.ts";
import { CoordinatorStore } from "../persistence/CoordinatorStore.ts";
import { UsageService } from "../usage/UsageService.ts";
import { CoordinatorDirectory } from "./CoordinatorDirectory.ts";
import { nowIso, storeFailed } from "./CoordinatorGrant.ts";
import { CoordinatorRegistry, isDoneBeforeReopen, reopenedAt } from "./CoordinatorRegistry.ts";
import { turnPricingInput } from "./readers/SpendMeter.ts";

export class PeerStatusForward extends Context.Service<
  PeerStatusForward,
  {
    readonly report: (
      threadId: ThreadId,
      input: ReportStatusParameters,
      remote: RemoteOversight,
    ) => Effect.Effect<ReportStatusResult, CoordinatorError>;
  }
>()("t3/coordinator/PeerStatusForward") {}

const decodeStage = Schema.decodeUnknownOption(StageValue);
const make = Effect.gen(function* () {
  const store = yield* CoordinatorStore;
  const registry = yield* CoordinatorRegistry;
  const projections = yield* ProjectionStoreV2;
  const usage = yield* UsageService;
  const environment = yield* ServerEnvironment;
  const client = yield* PeerMcpClient;
  const directory = yield* CoordinatorDirectory;
  const links = yield* PeerLinks;

  const report = Effect.fn("PeerStatusForward.report")(function* (
    threadId: ThreadId,
    input: ReportStatusParameters,
    remote: RemoteOversight,
  ) {
    const reportedAt = yield* nowIso;
    // Remote oversight has no local link, so the event ingest does not maintain its PR evidence.
    const projection = yield* projections
      .getThreadRecords(threadId, ["providerTurns"])
      .pipe(Effect.orElseSucceed(() => null));
    const pullRequests: CoordinatorPullRequest[] = [];
    for (const link of projection?.thread.pullRequests ?? []) {
      if (link.source === "stack-dismissed") continue;
      const watch = link.watch ?? link.endedWatch;
      pullRequests.push({
        number: link.number,
        title: (link.snapshot?.title ?? `#${link.number}`).slice(0, REMOTE_THREAD_TITLE_MAX),
        repository: `${link.host}/${link.repository}`,
        state: link.snapshot?.state ?? "open",
        mergedAt: link.snapshot?.mergedAt ?? null,
        url: link.url,
        checks: !watch
          ? "unknown"
          : watch.failedChecks.length
            ? "failing"
            : watch.passed
              ? "passing"
              : "pending",
      });
    }
    yield* store
      .putFact({
        threadId,
        factKey: "pullRequests",
        source: "rucode-events",
        observedAt: reportedAt,
        budgetSeconds: null,
        value: pullRequests,
      })
      .pipe(Effect.mapError(storeFailed));
    const { stageIgnored } = yield* registry.reportStatus(threadId, input);
    let stage = stageIgnored === null ? input.stage : undefined;
    if (stage === undefined) {
      const facts = new Map(
        (yield* store.getFacts(threadId).pipe(Effect.mapError(storeFailed))).map((fact) => [
          fact.factKey,
          fact,
        ]),
      );
      const previous = facts.get("stage.status-tool");
      const value = Option.getOrNull(decodeStage(previous?.value));
      if (previous !== undefined && value !== null) {
        const reopened = yield* reopenedAt(projections, projection?.thread ?? null, facts).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (!isDoneBeforeReopen(value, previous.observedAt, reopened)) stage = value.stage;
      }
    }
    let spendUsd: number | null = null;
    for (const turn of projection?.providerTurns ?? []) {
      const pricing = turnPricingInput(turn);
      if (pricing?.model === undefined) continue;
      const priced = yield* usage
        .priceTokens({ model: pricing.model, totals: pricing.totals })
        .pipe(Effect.orElseSucceed(() => null));
      if (priced !== null && priced.costSource !== "unpriced")
        spendUsd = (spendUsd ?? 0) + priced.costUsd;
    }
    const self = yield* environment.getDescriptor;
    const waitingOn = input.needs === "nothing" ? null : (input.needsDetail ?? input.needs);
    const body: RemoteThread = {
      threadId,
      title: (projection?.thread.title ?? threadId).slice(0, REMOTE_THREAD_TITLE_MAX),
      environmentId: self.environmentId,
      environmentLabel: self.label.slice(0, 200),
      stage: stage ?? null,
      waitingOn,
      question: input.needs === "nothing" ? null : (input.needsDetail ?? input.update),
      pullRequests: pullRequests.slice(-REMOTE_THREAD_PULL_REQUESTS_MAX),
      spendUsd,
      reportedAt,
    };
    const response = yield* client
      .call({
        environmentId: remote.environmentId,
        tool: "coordinator_peer_report",
        arguments: body,
        limits: { runtimeMode: "approval-required", interactionMode: "plan" },
        success: PeerReportResult,
      })
      .pipe(Effect.timeout("10 seconds"), Effect.result);
    const result = { recorded: true, overseer: null, stageIgnored } as const;
    if (Result.isSuccess(response)) return { ...result, woke: response.success.woke };
    const peer = (yield* directory.peers).find(
      (entry) => entry.environmentId === remote.environmentId,
    );
    const label = peer?.environmentLabel ?? remote.environmentId;
    const coordinator = `${remote.coordinatorName} on ${label}`;
    const failure = response.failure;
    const code =
      failure._tag === "TimeoutError"
        ? "timeout"
        : isPeerCallFailure(failure)
          ? failure.reason
          : failure.code;
    const linked = yield* links.list.pipe(
      Effect.map((listed) => listed.some((link) => link.environmentId === remote.environmentId)),
      Effect.orElseSucceed(() => true),
    );
    if (code === "not_configured" || !linked) {
      yield* registry.endRemoteOversight(threadId, remote.environmentId);
      return {
        ...result,
        woke: false,
        message: linked
          ? `Recorded here. ${coordinator} has no coordinator now, so this thread no longer reports there.`
          : `Recorded here. This machine is no longer linked to ${label}, so this thread no longer reports to ${coordinator}.`,
      };
    }
    if (code === "timeout" || code === "transport") {
      return {
        ...result,
        woke: false,
        message: `Recorded here; ${coordinator} is unreachable, so it has not seen this yet.`,
      };
    }
    let action = `Check that ${label} supports linked coordinator reports.`;
    switch (code) {
      case "grant_refused":
        action = "Link the machines again to restore status forwarding.";
        break;

      case "capability_denied":
        action = `Check the link permissions on ${label} or link the machines again.`;
        break;
    }
    return {
      ...result,
      woke: false,
      message: `Recorded here. ${coordinator} refused the report. ${action}`,
    };
  });
  return PeerStatusForward.of({ report });
});

export const layer = Layer.effect(PeerStatusForward, make);
