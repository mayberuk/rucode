import { TrimmedNonEmptyString, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2StopWorkflowInput,
  OrchestrationV2ForceStopThreadResult,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpCapabilitiesInput, OrchestratorMcpCapabilitiesResult, OrchestratorMcpEnvironmentLinkInput, OrchestratorMcpEnvironmentLinkResult, OrchestratorMcpEnvironmentLinksResult, OrchestratorMcpEnvironmentUnlinkInput, OrchestratorMcpEnvironmentUnlinkResult, OrchestratorMcpThreadHandoffInput, OrchestratorMcpThreadHandoffResult, OrchestratorMcpCreateThreadsInput, OrchestratorMcpCreateThreadsResult, OrchestratorMcpDelegateTaskInput, OrchestratorMcpDelegateTaskResult, OrchestratorMcpDeleteScheduledTaskInput, OrchestratorMcpDeleteScheduledTaskResult, OrchestratorMcpEnvironmentTarget, OrchestratorMcpRequestSecretInput, OrchestratorMcpRequestSecretResult, OrchestratorMcpFailure, OrchestratorMcpListScheduledTasksInput, OrchestratorMcpListScheduledTasksResult, OrchestratorMcpSaveScheduledTaskInput, OrchestratorMcpScheduleTaskResult, OrchestratorMcpTaskCancelInput, OrchestratorMcpTaskCancelResult, OrchestratorMcpTaskStatusInput, OrchestratorMcpThreadForceStopInput, OrchestratorMcpThreadInterruptInput, OrchestratorMcpThreadInterruptResult, OrchestratorMcpThreadListInput, OrchestratorMcpThreadListResult, OrchestratorMcpThreadReadInput, OrchestratorMcpThreadReadPage, OrchestratorMcpThreadSendInput, OrchestratorMcpThreadSendResult, OrchestratorMcpThreadWaitInput, OrchestratorMcpThreadWaitResult, OrchestratorMcpThreadFreshHandoffInput, OrchestratorMcpThreadFreshHandoffResult, OrchestratorMcpThreadReadView } from "@t3tools/contracts/orchestratorMcp";
import {
  ThreadMetadataMcpUpdateInput,
  ThreadMetadataMcpUpdateResult,
} from "@t3tools/contracts/threadMetadataMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ThreadHandoff from "../../../peer/handoff/ThreadHandoff.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";
import { ScheduledTaskCheckMode } from "@t3tools/contracts/scheduledTask";
import * as Digest from "effect/crypto/Digest";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ServerConfig from "../../../config.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";


const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  OrchestratorMcpService.OrchestratorMcpService,
];
/** Listing this environment's links. */
const linkDependencies = [...dependencies, PeerForwarding.PeerForwarding];
/** Making and forgetting links. */
const linkingDependencies = [
  ...dependencies,
  PeerLinkRequests.PeerLinkRequests,
  PeerLinks.PeerLinks,
];
/** A send there may record a follow-up to a remote task. */
const sendDependencies = [...dependencies, RemoteDelegation.RemoteDelegation];
const threadMetadataDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ThreadMetadataMcpService.ThreadMetadataMcpService,
];

const OrchestratorCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  description:
    "List providers, models, options, runtime modes, and delegate profiles for `delegate_task`. Short model list. `search` finds others. Any catalog model works.",
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Get orchestration capabilities")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const DelegateTaskTool = Tool.make("delegate_task", {
  description:
    "Start one child agent; it sees only `task`, no parent history. Needs `target.model` unless a named, role, or provider profile supplies it (never with `environmentId`). Separate checkout or PR per child: `isolation:'worktree'`. Keep `taskId` for `task_status` and `task_cancel`. No secrets in `task`.",
  parameters: OrchestratorMcpDelegateTaskInput,
  success: OrchestratorMcpDelegateTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Delegate a child task")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const TaskStatusTool = Tool.make("task_status", {
  description:
    "Read one delegated task you started. Do not call it on a running task before its completion wakes you. `workState`: working, waiting_for_children, result_available. A finished turn with live child work is not done. `summary`: final result. Reading it marks it delivered.",
  parameters: OrchestratorMcpTaskStatusInput,
  success: OrchestratorMcpDelegateTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Get delegated task status")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const TaskCancelTool = Tool.make("task_cancel", {
  description:
    "Stop a delegated task by `taskId`: its running and queued turns, delegates and PR watches, including later runs in its child thread. A finished task keeps its result.",
  parameters: OrchestratorMcpTaskCancelInput,
  success: OrchestratorMcpTaskCancelResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Cancel delegated task")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WorkflowStopTool = Tool.make("t3_workflow_stop", {
  description:
    "Stop a running Claude workflow in a thread. `subagentId`: coordinator from `t3_thread_read` 'activity'. The thread keeps running.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...OrchestrationV2StopWorkflowInput.fields,
  }),
  success: Schema.Struct({}),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Stop a workflow")
  .annotate(Tool.Destructive, true);

const BackgroundWaitTool = Tool.make("t3_background_wait", {
  description:
    "Keep thread Working for background shells/Monitors (not subagents, dev servers). `waiting=false` clears. `endsInMinutes`: expected time plus slack; still running then wakes you, default 4 h.",
  parameters: Schema.Struct({
    taskIds: Schema.Array(TrimmedNonEmptyString).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(20),
    ),
    waiting: Schema.optional(Schema.Boolean),
    needsUserAction: Schema.optional(Schema.Boolean),
    endsInMinutes: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1440 })),
    ),
  }),
  success: Schema.Struct({
    matched: Schema.Array(Schema.String),
    unmatched: Schema.Array(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Wait on background work")
  // Only marks which tasks keep the thread Working; Claude Plan mode blocks tools without this.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  // Claude Code defers MCP tools behind ToolSearch; agents that call this without loading guess `taskId`.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true })
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutBackgroundWait);

const ScheduleTaskTool = Tool.make("schedule_task", {
  description:
    "Schedule only if asked; to watch, wait here. Needs `prompt`, object `schedule`. Waits if busy; `sendMode=auto` steers. `scheduledTaskId` updates given fields; `enabled=false` pauses. Report next run/`webhookUrl` (new; else Settings). Webhook prompt: {{body.path}}, {{headers.name}}, {{query.name}}, {{body}}, {{request}} (untrusted).",
  parameters: OrchestratorMcpSaveScheduledTaskInput,
  success: OrchestratorMcpScheduleTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Schedule a task")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ScheduleTaskCheckModeTool = Tool.make("schedule_task_check_mode", {
  description:
    "Set the mode of an existing scheduled task's check script. Compare records findings and runs the full task. Decide can skip quiet checks when Watcher is On. Pass null to restore the exit-code check.",
  parameters: Schema.Struct({
    scheduledTaskId: ScheduledTaskId,
    checkMode: Schema.NullOr(ScheduledTaskCheckMode),
  }),
  success: OrchestratorMcpScheduleTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Set scheduled task check mode")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.chiefOrCoordinatorOnly);

const ListScheduledTasksTool = Tool.make("list_scheduled_tasks", {
  parameters: OrchestratorMcpListScheduledTasksInput,
  description:
    "List scheduled tasks. Omit `projectId` for this thread's project. Pass a `scheduledTaskId` to `schedule_task` or `delete_scheduled_task`. In a scheduled run, don't call this to find your task; do the prompt.",
  success: OrchestratorMcpListScheduledTasksResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List scheduled tasks")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const DeleteScheduledTaskTool = Tool.make("delete_scheduled_task", {
  description: "Delete a scheduled task now. To pause: `schedule_task` `enabled=false`.",
  parameters: OrchestratorMcpDeleteScheduledTaskInput,
  success: OrchestratorMcpDeleteScheduledTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Delete a scheduled task")
  .annotate(Tool.Destructive, true);

const RequestSecretTool = Tool.make("request_secret", {
  description:
    'Ask for secrets in a private card, one value per single-line input; never combine values in one. Open it, don\'t offer it. Returns one-use `secretRef`, or `delivery: "file"` a file read only in its command, e.g. `adb pair <ip:port> "$(cat <file>)"`. Asked how: call now. Sign-in link: `url`. Pasted secret for child/script: `value`. Never from an old thread.',
  parameters: OrchestratorMcpRequestSecretInput,
  success: OrchestratorMcpRequestSecretResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Request a secret from the user")
  .annotate(Tool.Destructive, false)
  // Claude Code defers MCP tools behind ToolSearch; agents that never load this one ask in chat.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true })
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const CreateThreadsTool = Tool.make("create_threads", {
  description:
    "Create top-level threads in this checkout. Not delegation. One thread or own worktree: `t3_thread_launch`. Each entry needs `target.model` unless a profile supplies it. Chief/coordinator: also `forPerson`, `driverBudgetUsd` and, for Claude, `work`: agreed-plan (Sonnet) or analysis-or-decision (Opus). Override: `modelFromPerson`, the person's choice verbatim. RuCode cannot verify it.",
  parameters: OrchestratorMcpCreateThreadsInput,
  success: OrchestratorMcpCreateThreadsResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Create RuCode threads")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ThreadListTool = Tool.make("t3_thread_list", {
  description:
    "Newest first by project or `allProjects`. `clientRequestId` finds your active launch (a miss may be in flight).",
  parameters: OrchestratorMcpThreadListInput,
  success: OrchestratorMcpThreadListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List RuCode threads")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadReadTool = Tool.make("t3_thread_read", {
  description:
    "Read a thread by id or provider session id. View `messages` (default), `activity` (all items) or `outline` (requests and answers). Newest first; older: `beforePosition=earlierPosition`; from the start: `afterPosition=-1`, then `nextPosition`. New messages: `afterPosition` = the second-to-last position you saw. Cut-off text: `itemId`, `textOffset=nextTextOffset`. Reading a child's final result marks it delivered. Cite its `link` verbatim.",
  parameters: OrchestratorMcpThreadReadInput,
<<<<<<< ours
  success: OrchestratorMcpThreadReadView,
||||||| base
  success: OrchestratorMcpThreadReadResult,
=======
  success: OrchestratorMcpThreadReadPage,
>>>>>>> theirs
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a RuCode thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadUpdateTool = Tool.make("t3_thread_update", {
  description:
    "Rename a thread (`action:'rename'` with `title`) or regenerate its title. Omit `threadId` for this thread. Workspace and branch cannot change here.",
  // Keeps the input's action/field check, which rebuilding the struct would drop.
  parameters: ThreadMetadataMcpUpdateInput.mapFields(
    Struct.assign({ environmentId: OrchestratorMcpEnvironmentTarget }),
    { unsafePreserveChecks: true },
  ),
  success: ThreadMetadataMcpUpdateResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: threadMetadataDependencies,
})
  .annotate(Tool.Title, "Update RuCode thread metadata")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false);

const ThreadSendTool = Tool.make("t3_thread_send", {
  description:
<<<<<<< ours
    "Message a thread with modes within yours; if `readOnly`, its parent. Coordinator sends are batched, except `steer` by a coordinator, or Chief for the person's request. `auto` starts idle threads, steers running turns, or queues. `queue`: new turn. `steer`: read between tool calls. `restart`: interrupt first. A finished child gets a new task (`taskId`). `threadId:'self'`: your own. Cite its `link` verbatim.",
||||||| base
    "Message a thread whose modes are within yours; if `readOnly`, message its parent. `mode:'auto'` starts an idle thread, steers a running turn, or queues. `queue`: new turn. `steer`: read between tool calls. `restart`: interrupt, restart. A send to a finished child thread starts a new task; returns its `taskId`. In your reply, name it as its `link` verbatim.",
=======
    "Message a thread whose modes are within yours; if `readOnly`, message its parent. `auto` (default) starts an idle thread, steers a running turn, or queues. `queue`: later work, after its turn. `steer`: read between tool calls. `restart`: interrupt, restart. A send to a finished child thread starts a new task; returns its `taskId`. In your reply, name it as its `link` verbatim.",
>>>>>>> theirs
  parameters: OrchestratorMcpThreadSendInput,
  success: OrchestratorMcpThreadSendResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: sendDependencies,
})
  .annotate(Tool.Title, "Send to a RuCode thread")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ThreadWaitTool = Tool.make("t3_thread_wait", {
  description:
    "Wait for a thread's run. No `runId`: latest. Idle: at once. On timeout, with `next` end your turn; without, call again.",
  parameters: OrchestratorMcpThreadWaitInput,
  success: OrchestratorMcpThreadWaitResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Wait for a RuCode thread")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadInterruptTool = Tool.make("t3_thread_interrupt", {
  description:
    "Interrupt a top-level thread's running turn. No `runId`: newest running turn. Idle: no effect. Delegates: use `task_cancel`.",
  parameters: OrchestratorMcpThreadInterruptInput,
  success: OrchestratorMcpThreadInterruptResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Interrupt a RuCode thread")
  .annotate(Tool.Destructive, true);

const ThreadForceStopTool = Tool.make("t3_thread_force_stop", {
  description:
    "Force stop a run that ignores Stop. Can kill the thread's agent process. Use only when the user asks to force stop. Delegates: use `task_cancel`.",
  parameters: OrchestratorMcpThreadForceStopInput,
  success: OrchestrationV2ForceStopThreadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Force stop a RuCode thread")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const ThreadHandoffTool = Tool.make("t3_thread_handoff", {
  description:
    "Move THIS thread with its code and edits. Call this even if the destination is unlinked or unknown: the move card handles linking. Stop at a safe point when the user is leaving. `environmentId` suggests a machine. Call this instead of asking in chat, then end your turn. Put remaining work in `continuationPrompt`. For a fresh thread from a handoff file, use `t3_thread_fresh_handoff`.",
  parameters: OrchestratorMcpThreadHandoffInput,
  success: OrchestratorMcpThreadHandoffResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [...dependencies, ThreadHandoff.ThreadHandoff],
})
  .annotate(Tool.Title, "Ask to move this thread to a linked environment")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLinksOff);

const ThreadFreshHandoffTool = Tool.make("t3_thread_fresh_handoff", {
  description:
    "Start a fresh thread from a handoff file you wrote, with none of this conversation, here or on a linked machine; the threads are linked as handed off from/to. Use when the user asks to hand off, start fresh, or continue in a new thread. To move THIS thread with its transcript, use t3_thread_handoff instead.",
  parameters: OrchestratorMcpThreadFreshHandoffInput,
  success: OrchestratorMcpThreadFreshHandoffResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    ...dependencies,
    ThreadLaunchService.ThreadLaunchService,
    ProjectService.ProjectService,
    PeerForwarding.PeerForwarding,
    PeerLinks.PeerLinks,
    ServerConfig.ServerConfig,
    FileSystem.FileSystem,
    Path.Path,
    Digest.Digest,
  ],
})
  .annotate(Tool.Title, "Hand off to a fresh thread")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

const EnvironmentLinksTool = Tool.make("t3_environment_links", {
  description:
    "List linked environments (the user's other machines) and whether each answers now. Pass one's `environmentId` to a tool to act there; `delegate_task` takes `target.environmentId`. Expired: relink with `t3_environment_link`.",
  success: OrchestratorMcpEnvironmentLinksResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: linkDependencies,
})
  .annotate(Tool.Title, "List linked environments")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLinksOff);

const EnvironmentLinkTool = Tool.make("t3_environment_link", {
  description:
    "Ask the user to link another machine, in a card. For a machine the user names that is not linked. Pass `hint` from their words, `environmentId` when one names it (already linked: returns `linked`), `url` only when the user gave an address. Returns `pending`; the outcome arrives as a message in this thread. Do not wait, poll, or call it again to check. Never ask for a pairing code in chat.",
  parameters: OrchestratorMcpEnvironmentLinkInput,
  success: OrchestratorMcpEnvironmentLinkResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: linkingDependencies,
})
  .annotate(Tool.Title, "Link another environment")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLinksOff);

const EnvironmentUnlinkTool = Tool.make("t3_environment_unlink", {
  description: "Forget a linked environment; its session there ends once that machine answers.",
  parameters: OrchestratorMcpEnvironmentUnlinkInput,
  success: OrchestratorMcpEnvironmentUnlinkResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: linkingDependencies,
})
  .annotate(Tool.Title, "Forget a linked environment")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileLinksOff);

export const OrchestratorToolkit = Toolkit.make(
  OrchestratorCapabilitiesTool,
  DelegateTaskTool,
  TaskStatusTool,
  TaskCancelTool,
  WorkflowStopTool,
  BackgroundWaitTool,
  ScheduleTaskTool,
  ScheduleTaskCheckModeTool,
  ListScheduledTasksTool,
  DeleteScheduledTaskTool,
  RequestSecretTool,
  CreateThreadsTool,
  ThreadListTool,
  ThreadReadTool,
  ThreadUpdateTool,
  ThreadSendTool,
  ThreadWaitTool,
  ThreadInterruptTool,
  ThreadForceStopTool,
  EnvironmentLinksTool,
  EnvironmentLinkTool,
  EnvironmentUnlinkTool,
  ThreadHandoffTool,
  ThreadFreshHandoffTool,
);
