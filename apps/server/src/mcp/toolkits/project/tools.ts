import { McpAttachmentInput } from "../attachment/input.ts";
import { GitRefName, NonBlankString, NonNegativeInt, TrimmedNonEmptyString, ThreadId, RunId, ProjectId, IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2DelegatedFrom, OrchestrationV2WorkflowOrigin, OrchestrationV2RunStatus, OrchestrationV2HandedOffFrom } from "@t3tools/contracts/orchestrationV2";
import { clampedPositiveInt, OrchestratorMcpClientRequestId, OrchestratorMcpEnvironmentTarget, OrchestratorMcpFailure, OrchestratorMcpModelSelection, OrchestratorMcpThreadImportInput, OrchestratorMcpThreadImportResult, orchestratorMcpAccountFields, orchestratorMcpLaunchWorkFields, OrchestratorMcpModelFromPerson } from "@t3tools/contracts/orchestratorMcp";
import {
  PROJECT_TRACKED_FOLDERS_MAX,
  Project,
  ProjectCreatePayload,
  ProjectUpdatePayload,
} from "@t3tools/contracts/project";
import { RepositoryIdentity } from "@t3tools/contracts/environment";
import { RuntimeMode, ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import {
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
} from "@t3tools/contracts/sourceControl";
import * as FileSystem from "effect/FileSystem";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ServerConfig from "../../../config.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SourceControlRepositoryService from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as LaunchNotices from "../../LaunchNotices.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as DateTime from "effect/DateTime";
import { InitiativeId } from "../../../coordinator/launchRecord.ts";

const shared = {
  success: Project,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    ServerSettings.ServerSettingsService,
    SecureRandom.SecureRandom,
  ],
};
/**
 * A listed project. Clients outside a thread get every `Project` field. An agent's rows only
 * identify the project; `t3_project_read` returns the rest.
 */
const ProjectListRow = Schema.Struct({
  ...Project.fields,
  repositoryIdentity: Schema.optional(
    Schema.NullOr(RepositoryIdentity.mapFields(Struct.mapPick(["locator"], Schema.optional))),
  ),
  ...Struct.map(
    Struct.pick(Project.fields, [
      "defaultModelSelection",
      "scripts",
      "createdAt",
      "updatedAt",
      "deletedAt",
    ]),
    Schema.optional,
  ),
});
export type ProjectListRow = typeof ProjectListRow.Type;
const ProjectListTool = Tool.make("t3_project_list", {
  ...shared,
  description: "List projects. Pages can shift.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Struct({
    projects: Schema.Array(ProjectListRow),
    nextCursor: Schema.NullOr(NonNegativeInt),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectReadTool = Tool.make("t3_project_read", {
  ...shared,
  description: "Read a project: workspace and saved scripts.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const ProjectCreateTool = Tool.make("t3_project_create", {
  ...shared,
  description:
    "Register a project folder. `createWorkspaceRootIfMissing` creates it; a registered folder is rejected. No `workspaceRoot`: makes a git repo from `title` with README, icon, first commit (`commitError` on failure; project stays). To clone: `t3_project_clone` first.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...ProjectCreatePayload.fields,
    workspaceRoot: Schema.optional(ProjectCreatePayload.fields.workspaceRoot),
    defaultModelSelection: Schema.optional(Schema.NullOr(OrchestratorMcpModelSelection)),
  }),
  success: Schema.Struct({ ...Project.fields, commitError: Schema.optional(Schema.String) }),
  dependencies: [...shared.dependencies, ManagedProjectFolders.ManagedProjectFolders],
}).annotate(Tool.Destructive, true);
const ProjectUpdateTool = Tool.make("t3_project_update", {
  ...shared,
  description: "Update a project's settings; omitted fields stay.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    ...ProjectUpdatePayload.fields,
    defaultModelSelection: Schema.optional(Schema.NullOr(OrchestratorMcpModelSelection)),
  }),
}).annotate(Tool.Destructive, true);
const ProjectDeleteTool = Tool.make("t3_project_delete", {
  ...shared,
  description: "Delete a project. Nonempty needs `force: true`. Folder on disk stays.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    force: Schema.optionalKey(Schema.Boolean),
  }),
  dependencies: [
    ...shared.dependencies,
    ProjectCloneTracker.ProjectCloneTracker,
    ManagedProjectFolders.ManagedProjectFolders,
  ],
}).annotate(Tool.Destructive, true);
const ProjectCloneTool = Tool.make("t3_project_clone", {
  ...shared,
  description:
    "Clone a repository into a new or empty `destinationPath`, then `t3_project_create`, same `environmentId`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...SourceControlCloneRepositoryInput.fields,
  }),
  success: SourceControlCloneRepositoryResult,
  dependencies: [
    ...shared.dependencies,
    SourceControlRepositoryService.SourceControlRepositoryService,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);
const ThreadLaunchWorkspaceStrategy = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("root"),
    branch: Schema.optional(GitRefName),
  }),
  Schema.Struct({
    type: Schema.Literal("existing_worktree"),
    worktreePath: TrimmedNonEmptyString,
    branch: Schema.optional(GitRefName),
  }),
  Schema.Struct({
    type: Schema.Literal("worktree"),
    baseRef: Schema.optional(GitRefName),
    branch: Schema.optional(GitRefName),
    startFromOrigin: Schema.optional(Schema.Boolean),
    repositories: Schema.optional(
      Schema.Array(Schema.Struct({ path: NonBlankString }))
        .check(Schema.isMaxLength(PROJECT_TRACKED_FOLDERS_MAX))
        .annotate({
          description: "Tracked Git folders to give a worktree. Default: all, or none above 8.",
        }),
    ),
  }),
]);
const driverDateTimePattern =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
const DriverDoneBy = IsoDateTime.annotate({
  description: "Approved ETA (ISO with zone). Agent-only launcher sleeps till then.",
}).check(
  Schema.makeFilter(
    (value: string) => {
      if (!driverDateTimePattern.test(value) || !Number.isFinite(Date.parse(value))) return false;
      const day = value.slice(0, 10);
      return DateTime.formatIso(DateTime.makeUnsafe(`${day}T00:00:00Z`)).slice(0, 10) === day;
    },
    {
      expected: "a valid ISO date and time",
    },
  ),
);

const ThreadLaunchTool = Tool.make("t3_thread_launch", {
  ...shared,
  description:
    "Top-level thread. Inherits project, modes (cannot exceed yours). In-thread: pass `modelSelection`. Outside: `projectId` or `scratch`. Reuse `clientRequestId` to retry or check via `t3_thread_list`. Follow: `t3_thread_read`/`t3_thread_wait`. Cite `link`. Chief/coordinator: set `forPerson`, `driverBudgetUsd` and, for Claude, `work`: agreed-plan (Sonnet) or analysis-or-decision (Opus). Override: `modelFromPerson`, the person's choice verbatim. RuCode cannot verify it.",
  parameters: Schema.Struct({
    ...orchestratorMcpAccountFields,
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    scratch: Schema.optional(
      Schema.Boolean.annotate({
        description: "New Scratch folder; no `projectId`/`workspaceStrategy`.",
      }),
    ),
    reviewPullRequest: Schema.optional(
      Schema.String.annotate({
        description: "Dedicated review PR URL. Settles on merge.",
      }),
    ),
    title: TrimmedNonEmptyString,
    generateTitle: Schema.optional(Schema.Boolean),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
    ...orchestratorMcpLaunchWorkFields,
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
    workspaceStrategy: Schema.optional(
      ThreadLaunchWorkspaceStrategy.annotate({
        description:
          "worktree: honor baseRef; else independent: default remote/branch, startFromOrigin true (no remote: local default); dependent/unpublished: local base, startFromOrigin false. root (default): project checkout. Uncommitted edits not copied.",
      }),
    ),
    message: Schema.optional(
      Schema.String.check(Schema.isMaxLength(120000)).annotate({
        description: "First prompt. Omit it and `attachments` for idle.",
      }),
    ),
    attachments: Schema.optional(
      Schema.Array(McpAttachmentInput).check(Schema.isMaxLength(8)).annotate({
        description: "Fresh t3_attachment_prepare_upload ids, not sent ones.",
      }),
    ),
    outputSchema: Schema.optional(
      Schema.Record(Schema.String, Schema.Json).annotate({
        description: "As in `t3_thread_send`. Needs `message`.",
      }),
    ),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
    notifyOnCompletion: Schema.optional(
      Schema.Boolean.annotate({
        description: "Best effort: wake once at first run's end, only to act on its result.",
      }),
    ),
    /** Set by a linked environment launching its agent's delegated task here; ignored otherwise. */
    delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
    /** Set by a linked environment handing a thread off here; ignored otherwise. */
    handedOffFrom: Schema.optional(OrchestrationV2HandedOffFrom),
    /** Set by a linked environment whose workflow run this thread is a step of; ignored otherwise. */
    workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
    driverDoneBy: Schema.optional(DriverDoneBy),

    initiative: Schema.optional(
      Schema.Struct({
        initiativeId: InitiativeId.annotate({
          description: "Its slug.",
        }),
        launcherThreadId: Schema.optional(
          ThreadId.annotate({
            description: "Default: this thread.",
          }),
        ),
        orchestratorSession: Schema.optional(
          Schema.String.check(Schema.isBetweenLength(1, 200)).annotate({
            description: "Your run ID.",
          }),
        ),
      }).annotate({
        description:
          "Initiative driver: records its launcher; filed under the initiative, not your threads.",
      }),
    ),
    // Made optional here: upstream edits the lines around `title` above, so changing it there conflicts.
  }).mapFields((fields) => ({
    ...fields,
    title: Schema.optional(
      TrimmedNonEmptyString.annotate({ description: "Default: from `message`." }),
    ),
  })),
  success: Schema.Struct({
    threadId: ThreadId,
    link: Schema.optional(Schema.String),
    projectId: ProjectId,
    modelSelection: ModelSelection,
    runId: Schema.NullOr(RunId),
    status: Schema.NullOr(OrchestrationV2RunStatus),
<<<<<<< ours
    accountNotice: Schema.optional(Schema.String),
    modelReason: Schema.optional(Schema.String),
    modelFromPerson: Schema.optional(OrchestratorMcpModelFromPerson),
    usualCost: Schema.optional(Schema.String),
    launchRecord: Schema.optional(
      Schema.Struct({
        initiativeId: Schema.NullOr(Schema.String),
        groupId: Schema.NullOr(Schema.String),
        launcherThreadId: Schema.NullOr(ThreadId),
        orchestratorSession: Schema.NullOr(Schema.String),
        providerInstance: Schema.NullOr(Schema.String),
        doneBy: Schema.optionalKey(IsoDateTime),
        recorded: Schema.Boolean,
        filed: Schema.Boolean,
        notDoneReason: Schema.NullOr(Schema.String),
      }),
    ),
||||||| base
=======
    next: Schema.optional(Schema.String),
>>>>>>> theirs
  }),
  dependencies: [
    ...shared.dependencies,
    ThreadLaunchService.ThreadLaunchService,
    LaunchNotices.LaunchNotices,
    ManagedProjectFolders.ManagedProjectFolders,
    GitVcsDriver.GitVcsDriver,
    FileSystem.FileSystem,
    ServerConfig.ServerConfig,
    ServerSettings.ServerSettingsService,
    ProviderRegistry.ProviderRegistry,
    DocumentText.DocumentText,
    Digest.Digest,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ThreadImportTool = Tool.make("t3_thread_import", {
  ...shared,
  description:
    "Create a thread here that continues a conversation handed off from another RuCode environment. `messages` become its history; `continuationPrompt` starts its first run. A retry with the same `source` returns the same thread.",
  parameters: OrchestratorMcpThreadImportInput,
  success: OrchestratorMcpThreadImportResult,
  dependencies: [
    ...shared.dependencies,
    ThreadImportService.ThreadImportService,
    ProviderRegistry.ProviderRegistry,
    HandoffImport.HandoffImport,
    ManagedProjectFolders.ManagedProjectFolders,
    GitVcsDriver.GitVcsDriver,
    FileSystem.FileSystem,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  // A linked environment's handoff calls this; nothing else is offered it.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const ProjectToolkit = Toolkit.make(
  ThreadLaunchTool,
  ThreadImportTool,
  ProjectListTool,
  ProjectReadTool,
  ProjectCreateTool,
  ProjectUpdateTool,
  ProjectDeleteTool,
  ProjectCloneTool,
);
