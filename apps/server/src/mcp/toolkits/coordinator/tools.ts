import {
  AttachEvidenceParameters,
  AttachEvidenceResult,
  CheckGrantParameters,
  CheckGrantResult,
  CompleteCallParameters,
  CompleteCallResult,
  CoordinatorDirectoryResult,
  CoordinatorError,
  EstimateParameters,
  EstimateResult,
  FlagsParameters,
  FlagsResult,
  GatherEvidenceParameters,
  GatherEvidenceResult,
  HandoverContextResult,
  MachineResult,
  OverseeParameters,
  OverseeResult,
  OverviewParameters,
  OverviewResult,
  RaiseCallParameters,
  RaiseCallResult,
  RecordCreationParameters,
  RecordCreationResult,
  PeerReportResult,
  RemoteThread,
  ReleaseParameters,
  ReleaseResult,
  ReportStatusParameters,
  ReportStatusResult,
  SetHoldParameters,
  SetHoldResult,
  SetStageParameters,
  SetStageResult,
  StandingOrderParameters,
  StandingOrderResult,
  UnwatchParameters,
  UnwatchResult,
  WatchParameters,
  WatchResult,
} from "@t3tools/contracts/coordinator";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PieceWaitParameters, PieceWaitResult } from "@t3tools/contracts/promises";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { coordinatorHandoverTool } from "./handover.ts";
import { coordinatorMessageTool } from "./messages.ts";

const shared = {
  failure: Schema.Union([CoordinatorError, OrchestratorMcpFailure]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
};

const visibleTo = <T extends Tool.Any>(
  tool: T,
  visible: () => boolean,
  title: string,
  readonly: boolean,
): T =>
  tool
    .annotate(Tool.Title, title)
    .annotate(Tool.Readonly, readonly)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, visible) as T;

// A fresh coordinator session needs these before its first step. Only coordinators list them, so no
// other chat pays for loading them.
const COORDINATOR_ALWAYS_LOAD = { "anthropic/alwaysLoad": true };

const ReportStatusTool = visibleTo(
  Tool.make("coordinator_report_status", {
    ...shared,
    description:
      "Tell your coordinator your stage, a one-line update and what you need. Use this, not a message; it wakes them only when you need something. Questions reach a coordinator on another server too. Done needs a merged part or PR, ready-to-merge a passed gate or checks; else it stays a claim and stageIgnored says why. readyToTry is for Chief only; tell your coordinator what is finished and how to try it. withdrawn takes yours back. A coordinator sends spendCeilingUsd to set its own limit, or with spendCeilingFor a job's; over a quarter more needs the person.",
    parameters: ReportStatusParameters,
    success: ReportStatusResult,
  }),
  McpInvocationContext.visibleToThreads,
  "Report status to the coordinator",
  false,
);

// The no-argument tools omit `parameters`: an explicit empty struct advertises `{not: {type: null}}`,
// which is not a valid MCP input schema.
const DirectoryTool = visibleTo(
  Tool.make("coordinator_directory", {
    ...shared,
    description: "Coordinator profile and thread id.",
    success: CoordinatorDirectoryResult,
  }),
  McpInvocationContext.linkedOutsideCallersOnly,
  "Read the coordinator directory",
  true,
);

const PeerReportTool = visibleTo(
  Tool.make("coordinator_peer_report", {
    ...shared,
    description: "Report a linked thread's status.",
    parameters: RemoteThread,
    success: PeerReportResult,
  }),
  McpInvocationContext.linkedOutsideCallersOnly,
  "Receive a linked thread's status",
  false,
);

const OverviewTool = visibleTo(
  Tool.make("coordinator_overview", {
    ...shared,
    description:
      "Read the coordinator overview when you wake and before deciding. Problems come first, then calls waiting for an answer, unfinished pieces and chats. Each section counts what's left out. Use threadId for a full chat record or part for details (see more); page starts at 1. Join the text of successive pages while hasMore is true.",
    parameters: OverviewParameters,
    success: OverviewResult,
  }),
  McpInvocationContext.coordinatorOnly,
  "Read the coordinator overview",
  true,
).annotate(Tool.Meta, COORDINATOR_ALWAYS_LOAD);

const PieceWaitTool = visibleTo(
  Tool.make("coordinator_piece_wait", {
    ...shared,
    description:
      "Record why an approved piece on this login waits, or end its wait early. Give the initiative and part. For set, give reason and until; for our-piece, name the exact missing thing in need. For other-person, give person and nextCheckAt within 24 hours. A replacement keeps the original time limit unless new work was recorded.",
    parameters: PieceWaitParameters,
    success: PieceWaitResult,
  }),
  McpInvocationContext.coordinatorOnly,
  "Record why work waits",
  false,
);

const HandoverContextTool = visibleTo(
  Tool.make("coordinator_handover_context", {
    ...shared,
    description:
      "Read the live state a fresh session needs: delegate registration, overseen threads, open calls and standing orders. Use it first in a session that starts from a handover note.",
    success: HandoverContextResult,
  }),
  McpInvocationContext.coordinatorOnly,
  "Read the handover context",
  true,
).annotate(Tool.Meta, COORDINATOR_ALWAYS_LOAD);

const OverseeTool = visibleTo(
  Tool.make("coordinator_oversee", {
    ...shared,
    description:
      "Start overseeing a thread so its status reaches you. Pass the reason you are taking it; a thread you launch yourself is recorded as launched-by-coordinator by the server.",
    parameters: OverseeParameters,
    success: OverseeResult,
  }),
  McpInvocationContext.coordinatorOnly,
  "Oversee a thread",
  false,
);

const ReleaseTool = visibleTo(
  Tool.make("coordinator_release", {
    ...shared,
    description:
      "Stop overseeing a thread. For a remote thread include its environmentId to remove it from this desk.",
    parameters: ReleaseParameters,
    success: ReleaseResult,
  }),
  McpInvocationContext.coordinatorOnly,
  "Release a thread",
  false,
);

const SetStageTool = visibleTo(
  Tool.make("coordinator_set_stage", {
    ...shared,
    description:
      "Set an overseen thread's stage yourself when its own reports are missing or wrong. Done needs a merged part or pull request and ready-to-merge a passed gate or passing checks; without them the stage is kept as a claim, and a refused stage comes back as claimRecorded.",
    parameters: SetStageParameters,
    success: SetStageResult,
  }),
  McpInvocationContext.coordinatorOnly,
  "Set a thread's stage",
  false,
);

const SetHoldTool = visibleTo(
  Tool.make("coordinator_set_hold", {
    ...shared,
    description: "Hold a thread so it wakes nobody, or clear a hold. If overseen, your own.",
    parameters: SetHoldParameters,
    success: SetHoldResult,
  }),
  McpInvocationContext.coordinatorOrOverseen,
  "Hold a thread",
  false,
);

const EstimateTool = visibleTo(
  Tool.make("coordinator_estimate", {
    ...shared,
    description:
      "Record when you expect a thread's next event, such as a gate or a merge, so you are woken if it runs late.",
    parameters: EstimateParameters,
    success: EstimateResult,
  }),
  McpInvocationContext.coordinatorOnly,
  "Estimate a thread's next event",
  false,
);

const RaiseCallTool = visibleTo(
  Tool.make("coordinator_raise_call", {
    ...shared,
    description:
      "Put a decision in front of the person as a call card: the question, the options, your recommendation and why. Use it for any direction-class choice. A direction call needs grantRequest, or outsideGrantReason saying why no grant action fits; one the grant allows goes to review without waiting. Raising an open question again only counts a repeat. A card that fails its checks comes back as call_card_invalid with the reasons in detail. Raising a question an overseen chat wrote? Then take it off that chat with t3_question_take_over.",
    parameters: RaiseCallParameters,
    success: RaiseCallResult,
  }),
  McpInvocationContext.coordinatorOnly,
  "Raise a call",
  false,
);

const CompleteCallTool = visibleTo(
  Tool.make("coordinator_complete_call", {
    ...shared,
    description:
      "Close a call once you acted on it (applied) or undid it (reversed), with a note; close a waiting call the person answered in chat (answered-in-chat, with optionId for their choice); take back a waiting call of yours that events overtook (withdrawn, with the reason as note); withdraw a to-review card that another replaces (withdrawn, with the note and replacedBy, the open card on the same thread that replaces it); or answer a why-question the person asked on it.",
    parameters: CompleteCallParameters,
    success: CompleteCallResult,
  }),
  McpInvocationContext.coordinatorOnly,
  "Complete a call",
  false,
);

const CheckGrantTool = visibleTo(
  Tool.make("coordinator_check_grant", {
    ...shared,
    description:
      "Check the person's grant before taking an action. Pass record: false to check, then true when you go ahead. " +
      "In request, give action and its keys: merge (repository, pullRequest), open-pull-request (repository, draft), " +
      "publish or make-public (target), answer-dispatch-decision (dir, decisionId, personOnly), " +
      "restart-rucode (optional environmentId), start-driver (briefPath, briefApproved), stop-process (pid, kind), " +
      "raise-spend-ceiling (run: the driver's thread id, currentUsd, newUsd; a run's raises count together), delete (target with kind and path), edit-files (path). " +
      "Set personOnly to null unless Dispatch marks the decision person-only. Use the marked value when it does.",
    parameters: CheckGrantParameters,
    success: CheckGrantResult,
  }),
  McpInvocationContext.coordinatorOnly,
  "Check the grant",
  false,
).annotate(Tool.Meta, COORDINATOR_ALWAYS_LOAD);

const RecordCreationTool = visibleTo(
  Tool.make("coordinator_record_creation", {
    ...shared,
    description:
      "Record a branch, worktree or folder you created, so it counts as yours to delete later. A thread you oversee records its own too.",
    parameters: RecordCreationParameters,
    success: RecordCreationResult,
  }),
  McpInvocationContext.coordinatorOrOverseen,
  "Record a creation",
  false,
);

const WatchTool = visibleTo(
  Tool.make("coordinator_watch", {
    ...shared,
    description:
      "Set a watch: a condition to check by a time, optionally about one thread. You are woken at the time if it has not been removed.",
    parameters: WatchParameters,
    success: WatchResult,
  }),
  McpInvocationContext.coordinatorOnly,
  "Watch for a condition",
  false,
);

const UnwatchTool = visibleTo(
  Tool.make("coordinator_unwatch", {
    ...shared,
    description: "Remove a watch once its condition is settled or no longer matters.",
    parameters: UnwatchParameters,
    success: UnwatchResult,
  }),
  McpInvocationContext.coordinatorOnly,
  "Remove a watch",
  false,
);

const StandingOrderTool = visibleTo(
  Tool.make("coordinator_standing_order", {
    ...shared,
    description:
      "Add a standing order that every thread you oversee (or the threads you name) sees at the start of each turn, or retire one by id. To replace an order, pass the new text with retire set to the old id: one call does both, and without scope the new order keeps the old one's. Use it for a rule that should hold across turns. When the person gave the rule, set forPerson: their orders are shown first when room runs out. To mark a rule of theirs already recorded without it, replace it with forPerson set. A warning in the result names any order that no longer fits. When the order is about using Codex, set codexShare (0 to 1), the least share of Claude and Codex spend Codex should take: RuCode then wakes you when the last 24 hours fall short. Without it nothing checks the order.",
    parameters: StandingOrderParameters,
    success: StandingOrderResult,
  }),
  McpInvocationContext.coordinatorOnly,
  "Set a standing order",
  false,
);

const GatherEvidenceTool = visibleTo(
  Tool.make("coordinator_gather_evidence", {
    ...shared,
    description:
      "Start a helper thread to look something up, so the search does not use your own context. Use it before raising a call that needs facts you do not have; the helper attaches what it finds.",
    parameters: GatherEvidenceParameters,
    success: GatherEvidenceResult,
  }),
  McpInvocationContext.coordinatorOnly,
  "Gather evidence",
  false,
);

const AttachEvidenceTool = visibleTo(
  Tool.make("coordinator_attach_evidence", {
    ...shared,
    description:
      "As an evidence helper, attach what you found, each item with its source, to the call you were started for. Say noWorkToolEvidence when you had no work tool to check with.",
    parameters: AttachEvidenceParameters,
    success: AttachEvidenceResult,
  }),
  McpInvocationContext.overseenOnly,
  "Attach evidence",
  false,
);

const MachineTool = visibleTo(
  Tool.make("coordinator_machine", {
    ...shared,
    description:
      "Read the machine's load, memory and the jobs running on it. Use it before you start or stop work that depends on headroom.",
    success: MachineResult,
  }),
  McpInvocationContext.coordinatorOnly,
  "Read the machine",
  true,
);

const FlagsTool = visibleTo(
  Tool.make("coordinator_flags", {
    ...shared,
    description:
      "Read the friction flags threads filed about RuCode, optionally only open, fixed or wontfix ones. Use it to spot a problem several threads keep hitting.",
    parameters: FlagsParameters,
    success: FlagsResult,
  }),
  McpInvocationContext.coordinatorOnly,
  "Read friction flags",
  true,
);

export const CoordinatorToolkit = Toolkit.make(
  ReportStatusTool,
  DirectoryTool,
  PeerReportTool,
  OverviewTool,
  PieceWaitTool,
  HandoverContextTool,
  OverseeTool,
  ReleaseTool,
  SetStageTool,
  SetHoldTool,
  EstimateTool,
  RaiseCallTool,
  CompleteCallTool,
  CheckGrantTool,
  RecordCreationTool,
  WatchTool,
  UnwatchTool,
  StandingOrderTool,
  GatherEvidenceTool,
  AttachEvidenceTool,
  MachineTool,
  FlagsTool,
  coordinatorMessageTool,
  coordinatorHandoverTool,
);
