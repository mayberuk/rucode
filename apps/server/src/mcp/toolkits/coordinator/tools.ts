import {
  AttachEvidenceParameters,
  AttachEvidenceResult,
  CheckGrantParameters,
  CheckGrantResult,
  CompleteCallParameters,
  CompleteCallResult,
  CoordinatorError,
  EstimateParameters,
  EstimateResult,
  FlagsParameters,
  FlagsResult,
  GatherEvidenceParameters,
  GatherEvidenceResult,
  HandoverContextResult,
  MachineResult,
  OrchestratorMcpFailure,
  OverseeParameters,
  OverseeResult,
  OverviewResult,
  RaiseCallParameters,
  RaiseCallResult,
  RecordCreationParameters,
  RecordCreationResult,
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
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";

const CoordinatorToolFailure = Schema.Union([CoordinatorError, OrchestratorMcpFailure]);

const dependencies = [McpInvocationContext.McpInvocationContext];

const ReportStatusTool = Tool.make("coordinator_report_status", {
  description:
    "Tell your coordinator your stage, a one-line update and whether you need anything. Use this instead of messaging it; it wakes the coordinator only when you need something. Done needs a merged part or pull request and ready-to-merge a passed gate or passing checks; without them your stage is kept as a claim and stageIgnored says why.",
  parameters: ReportStatusParameters,
  success: ReportStatusResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Report status to the coordinator")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.overseenOnly);

const OverviewTool = Tool.make("coordinator_overview", {
  description:
    "Read the state of every thread you oversee, your open calls, spend and the machine. Use it when you start and before you decide what needs you.",
  success: OverviewResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Coordinator overview")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

const HandoverContextTool = Tool.make("coordinator_handover_context", {
  description:
    "Read the short summary of overseen threads, open calls and standing orders that a fresh session needs. Use it right after you start from a handover note.",
  success: HandoverContextResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Handover context")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

const OverseeTool = Tool.make("coordinator_oversee", {
  description:
    "Start overseeing a thread, saying why. Use it for a thread that needs watching; from then on it reports to you.",
  parameters: OverseeParameters,
  success: OverseeResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Oversee a thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

const ReleaseTool = Tool.make("coordinator_release", {
  description: "Stop overseeing a thread that is finished or no longer needs you.",
  parameters: ReleaseParameters,
  success: ReleaseResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Release a thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

const SetStageTool = Tool.make("coordinator_set_stage", {
  description:
    "Set the stage of a thread you oversee when its own report is missing or wrong. Done needs a merged part or pull request and ready-to-merge a passed gate or passing checks; a refused stage comes back as claimRecorded.",
  parameters: SetStageParameters,
  success: SetStageResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Set a thread's stage")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

const SetHoldTool = Tool.make("coordinator_set_hold", {
  description:
    "Hold a thread so it is not chased: send until and reason, or send clear: true to lift the hold. A thread you oversee may hold only itself.",
  parameters: SetHoldParameters,
  success: SetHoldResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Hold or unhold a thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOrOverseen);

const EstimateTool = Tool.make("coordinator_estimate", {
  description:
    "Record when you expect a thread's next event, with a label, so the overview shows it and a late one wakes you.",
  parameters: EstimateParameters,
  success: EstimateResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Estimate a thread's next event")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

const RaiseCallTool = Tool.make("coordinator_raise_call", {
  description:
    "Put a decision in front of the person as a call card, or log an implementation call you already made. An incomplete card comes back as call_card_invalid with each problem listed.",
  parameters: RaiseCallParameters,
  success: RaiseCallResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Raise a call")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

const CompleteCallTool = Tool.make("coordinator_complete_call", {
  description:
    "Mark a call you acted on as applied or reversed: send done and note. Or answer the person's why-question on it: send answerWhy alone.",
  parameters: CompleteCallParameters,
  success: CompleteCallResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Complete a call")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

const CheckGrantTool = Tool.make("coordinator_check_grant", {
  description:
    "Ask whether the grant covers an act before you do it, and record the use when you go ahead. Check before merging, publishing, restarting RuCode, starting a driver, or stopping or deleting anything.",
  parameters: CheckGrantParameters,
  success: CheckGrantResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Check the grant")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

const RecordCreationTool = Tool.make("coordinator_record_creation", {
  description:
    "Record a branch, worktree or folder you created so it may be deleted later. A thread you oversee records what it creates the same way.",
  parameters: RecordCreationParameters,
  success: RecordCreationResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Record a creation")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOrOverseen);

const WatchTool = Tool.make("coordinator_watch", {
  description:
    "Set a watch: a condition to check by a time, optionally about one thread. You are woken when it falls due.",
  parameters: WatchParameters,
  success: WatchResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Watch for a condition")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

const UnwatchTool = Tool.make("coordinator_unwatch", {
  description: "Remove a watch you no longer need.",
  parameters: UnwatchParameters,
  success: UnwatchResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Remove a watch")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

const StandingOrderTool = Tool.make("coordinator_standing_order", {
  description:
    "Add a standing order that every thread you oversee, or the threads you name, is told at the start of each turn: send text and scope. Or retire one: send retire with its id alone.",
  parameters: StandingOrderParameters,
  success: StandingOrderResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Add or retire a standing order")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

const GatherEvidenceTool = Tool.make("coordinator_gather_evidence", {
  description:
    "Start a helper thread that gathers evidence for a question before you raise a call. Set workTools only when it must run commands in the project.",
  parameters: GatherEvidenceParameters,
  success: GatherEvidenceResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Gather evidence")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

const AttachEvidenceTool = Tool.make("coordinator_attach_evidence", {
  description:
    "From an evidence helper thread: attach the evidence you found to the call that asked for it, or say you found none from work tools.",
  parameters: AttachEvidenceParameters,
  success: AttachEvidenceResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Attach evidence")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.overseenOnly);

const MachineTool = Tool.make("coordinator_machine", {
  description:
    "Read the machine's load and the jobs running on it. Use it before starting more work.",
  success: MachineResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Machine load")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

const FlagsTool = Tool.make("coordinator_flags", {
  description: "Read the RuCode friction flags, optionally only those with one status.",
  parameters: FlagsParameters,
  success: FlagsResult,
  failure: CoordinatorToolFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Friction flags")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.coordinatorOnly);

export const CoordinatorToolkit = Toolkit.make(
  ReportStatusTool,
  OverviewTool,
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
);
