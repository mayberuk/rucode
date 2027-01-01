import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  IssueCapabilities,
  IssueCommentAudience,
  IssueListState,
  IssueOperationError,
  IssueState,
  IssueTrackerKind,
  IssueUnavailableError,
  ThreadIssueLinkSource,
} from "@t3tools/contracts/issue";
import { Note, NoteError, NoteKey, NoteTitle } from "@t3tools/contracts/note";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import { ListAnswerFields } from "../../listAnswer.ts";

import * as IssueService from "../../../issue/IssueService.ts";
import * as NoteActions from "../../../notes/NoteActions.ts";
import * as NoteIntake from "../../../notes/NoteIntake.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  Orchestrator.OrchestratorV2,
  ProjectService.ProjectService,
  IssueService.IssueService,
  ThreadIssueService.ThreadIssueService,
  NoteIntake.NoteIntake,
  NoteActions.NoteActions,
];

/**
 * Either the issue's URL, or its key within a project's tracker. A key alone is read through the
 * project named, or the caller's own thread's project; a URL is read through whichever project
 * here is a checkout of that repository, read-only when none is.
 */
export const IssueTargetInput = Schema.Struct({
  url: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "The issue's web URL. Preferred when you have it.",
    }),
  ),
  key: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "The issue's key in the project's tracker, such as its number.",
    }),
  ),
  projectId: Schema.optional(
    ProjectId.annotate({
      description: "Project whose tracker holds key. Defaults to this thread's project.",
    }),
  ),
});
export type IssueTargetInput = typeof IssueTargetInput.Type;

const ThreadTargetInput = Schema.Struct({
  threadId: Schema.optional(
    ThreadId.annotate({ description: "Thread to act on. Omit for this thread." }),
  ),
});

export class IssueTargetIncompleteError extends Schema.TaggedError<IssueTargetIncompleteError>()(
  "IssueTargetIncompleteError",
  {},
) {
  override get message(): string {
    return "Pass either url, or key (with projectId when not running inside a RuCode thread).";
  }
}

export class IssueProjectRequiredError extends Schema.TaggedError<IssueProjectRequiredError>()(
  "IssueProjectRequiredError",
  {},
) {
  override get message(): string {
    return "Pass projectId: this MCP client is not running inside a RuCode thread.";
  }
}

export class IssueThreadRequiredError extends Schema.TaggedError<IssueThreadRequiredError>()(
  "IssueThreadRequiredError",
  {},
) {
  override get message(): string {
    return "Pass threadId: this MCP client is not running inside a RuCode thread.";
  }
}

export class IssueThreadNotFoundError extends Schema.TaggedError<IssueThreadNotFoundError>()(
  "IssueThreadNotFoundError",
  { threadId: Schema.String },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found.`;
  }
}

export class IssueProjectNotFoundError extends Schema.TaggedError<IssueProjectNotFoundError>()(
  "IssueProjectNotFoundError",
  { projectId: Schema.String },
) {
  override get message(): string {
    return `Project ${this.projectId} was not found or has no issue tracker.`;
  }
}

export class IssueLinkFailedError extends Schema.TaggedError<IssueLinkFailedError>()(
  "IssueLinkFailedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not change the issue link.";
  }
}

export const IssueToolError = Schema.Union([
  OrchestratorMcpFailure,
  McpCapabilityUnavailableError,
  IssueUnavailableError,
  IssueOperationError,
  IssueTargetIncompleteError,
  IssueProjectRequiredError,
  IssueThreadRequiredError,
  IssueThreadNotFoundError,
  IssueProjectNotFoundError,
  IssueLinkFailedError,
  NoteError,
]);
export type IssueToolError = typeof IssueToolError.Type;

/** How a tool names an issue back: enough to pass to any other issue tool. */
const IssueKeyIdentity = {
  projectId: ProjectId,
  tracker: IssueTrackerKind,
  host: Schema.String,
  scope: Schema.String,
  key: Schema.String,
};
const IssueIdentity = { ...IssueKeyIdentity, url: Schema.String };
/** A write named by key alone never read the issue, so it has no URL to hand back. */
const IssueIdentityAfterWrite = { ...IssueKeyIdentity, url: Schema.optional(Schema.String) };

export const IssueEntry = Schema.Struct({
  ...IssueIdentity,
  displayKey: Schema.String,
  title: Schema.String,
  state: IssueState,
  author: Schema.NullOr(Schema.String),
  assignees: Schema.Array(Schema.String),
  labels: Schema.Array(Schema.String),
  updatedAt: Schema.String,
  commentCount: Schema.Int,
});
export type IssueEntry = typeof IssueEntry.Type;

export const ListIssuesResult = Schema.Struct({
  issues: Schema.Array(IssueEntry),
  /** Pass back as `cursors` to read the next slice of each scope that has one. */
  nextCursors: Schema.Record(Schema.String, Schema.String),
  errors: Schema.Array(Schema.Struct({ projectId: ProjectId, message: Schema.String })),
});
export type ListIssuesResult = typeof ListIssuesResult.Type;

const ListNotesResult = Schema.Struct({
  ...ListIssuesResult.fields,
  ...ListAnswerFields,
  errors: Schema.Array(
    Schema.Struct({
      projectId: ProjectId,
      message: Schema.String,
      /** Set for a linked machine. Two machines can share a label, so the message alone is not enough. */
      environmentId: Schema.optionalKey(EnvironmentId),
    }),
  ),
  issues: Schema.Array(
    Schema.Struct({
      ...IssueEntry.fields,
      status: Note.fields.status,
      comesBack: Note.fields.comesBack,
      someday: Note.fields.someday,
      flag: Note.fields.flag,
      built: Note.fields.built,
      created: Note.fields.created,
      closedAt: Note.fields.closedAt,
      repeatOf: Note.fields.repeatOf,
      startedByItself: Schema.Boolean,
      // Optional here and below because an older linked machine answers without them.
      environmentId: Schema.optionalKey(EnvironmentId),
      machine: Schema.optionalKey(Schema.String),
    }),
  ),
  notSearched: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        environmentId: EnvironmentId,
        machine: Schema.String,
        reason: Schema.String,
      }),
    ),
  ),
  /** Why no linked machine was searched: the links could not be listed, so none can be named. */
  linksNotListed: Schema.optionalKey(Schema.String),
});
export type ListNotesResult = typeof ListNotesResult.Type;

export const ReadIssueResult = Schema.Struct({
  ...IssueIdentity,
  displayKey: Schema.String,
  title: Schema.String,
  state: IssueState,
  /** False for an issue outside every project's own scope: it can be read, not changed. */
  writable: Schema.Boolean,
  capabilities: IssueCapabilities,
  states: Schema.Array(IssueState),
  author: Schema.NullOr(Schema.String),
  assignees: Schema.Array(Schema.String),
  labels: Schema.Array(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  closedAt: Schema.NullOr(Schema.String),
  body: Schema.String,
  /** Absent where the tracker keeps no files, or a linked machine is older. */
  attachments: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        mimeType: Schema.String,
        sizeBytes: Schema.Number,
        path: Schema.String,
      }),
    ),
  ),
  comments: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      author: Schema.NullOr(Schema.String),
      body: Schema.String,
      createdAt: Schema.String,
      /** Hidden from the customer. */
      internal: Schema.optional(Schema.Boolean),
    }),
  ),
  /** True when older comments remain or comments could not be read. */
  commentsTruncated: Schema.Boolean,
  linkedPullRequests: Schema.Array(
    Schema.Struct({
      url: Schema.String,
      title: Schema.String,
      state: Schema.String,
      closesIssue: Schema.Boolean,
    }),
  ),
});
export type ReadIssueResult = typeof ReadIssueResult.Type;

export const CreateIssueResult = Schema.Struct({
  ...IssueIdentity,
  displayKey: Schema.String,
});
export type CreateIssueResult = typeof CreateIssueResult.Type;

export const IssueWriteResult = Schema.Struct({ ...IssueIdentityAfterWrite });

export const ThreadIssueEntry = Schema.Struct({
  ...IssueIdentity,
  source: ThreadIssueLinkSource,
  /** As the tracker named the issue when it was linked; `read_issue` has its current state. */
  displayKey: Schema.String,
  title: Schema.String,
});
export type ThreadIssueEntry = typeof ThreadIssueEntry.Type;

export const LinkIssueResult = Schema.Struct({
  ...IssueIdentity,
  alreadyLinked: Schema.Boolean.annotate({
    description: "True when the issue was linked to this thread before the call.",
  }),
});
export type LinkIssueResult = typeof LinkIssueResult.Type;

export const UnlinkIssueResult = Schema.Struct({
  ...IssueIdentityAfterWrite,
  wasLinked: Schema.Boolean.annotate({
    description: "False when the issue was not linked to this thread to begin with.",
  }),
});
export type UnlinkIssueResult = typeof UnlinkIssueResult.Type;

export const ListThreadIssuesResult = Schema.Struct({
  issues: Schema.Array(ThreadIssueEntry),
});
export type ListThreadIssuesResult = typeof ListThreadIssuesResult.Type;

const ProjectInput = {
  projectId: Schema.optional(
    ProjectId.annotate({ description: "Defaults to this thread's project." }),
  ),
};

/** Not part of `IssueTargetInput`: a thread's link holds only a key, read on the thread's own machine. */
const EnvironmentInput = { environmentId: OrchestratorMcpEnvironmentTarget };

const ListInput = {
  ...ProjectInput,
  state: Schema.optional(IssueListState.annotate({ description: "Default: open." })),
  query: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
      description: "Free text the tracker matches itself.",
    }),
  ),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  cursors: Schema.optional(Schema.Record(Schema.String, Schema.String)),
};

const BodyInput = Schema.optional(Schema.String.check(Schema.isMaxLength(65_536)));

const NewEntryInput = {
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  body: BodyInput,
};

const ListIssuesTool = Tool.make("list_issues", {
  description:
    "List a project's issues, newest updated first, RuCode Notes (scope notes) included. Pass nextCursors as cursors for more.",
  parameters: Schema.Struct(ListInput),
  success: ListIssuesResult,
  failure: IssueToolError,
  dependencies,
})
  .annotate(Tool.Title, "List issues")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const ReadIssueTool = Tool.make("read_issue", {
  description: "Read an issue by url or key, with comments and linked PRs.",
  parameters: Schema.Struct({ ...EnvironmentInput, ...IssueTargetInput.fields }),
  success: ReadIssueResult,
  failure: IssueToolError,
  dependencies,
})
  .annotate(Tool.Title, "Read issue")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const CreateIssueTool = Tool.make("create_issue", {
  description: "File an issue.",
  parameters: Schema.Struct({
    ...ProjectInput,
    scope: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "A bound team or repository, such as OPS. Defaults to the project's first.",
      }),
    ),
    ...NewEntryInput,
    labels: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(50))),
    assignees: Schema.optional(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(25))),
  }),
  success: CreateIssueResult,
  failure: IssueToolError,
  dependencies,
})
  .annotate(Tool.Title, "Create issue")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const CreateNoteTool = Tool.make("create_note", {
  description:
    'Save a RuCode Note: an idea, finding or follow-up. For "note that" or "flag this", pass their words unchanged as said; title and body are dropped. If the named machine fails, say so; don\'t save it elsewhere.',
  parameters: Schema.Struct({
    ...EnvironmentInput,
    ...ProjectInput,
    said: Schema.optional(Schema.String),
    title: Schema.optional(NewEntryInput.title),
    body: Schema.optional(Schema.String),
    flag: Schema.optional(Schema.Boolean.annotate({ description: "Something is broken." })),
    threadId: Schema.optional(ThreadId),
  }),
  success: CreateIssueResult,
  failure: IssueToolError,
  dependencies,
})
  .annotate(Tool.Title, "Create note")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  // Claude Code defers MCP tools behind ToolSearch; told "note that", agents never load this one.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

const EditNoteTool = Tool.make("edit_note", {
  description: "Change a RuCode Note's title or body. body replaces all of it: read_issue first.",
  parameters: Schema.Struct({
    ...EnvironmentInput,
    key: NoteKey,
    title: Schema.optional(NoteTitle),
    body: BodyInput,
  }),
  success: IssueWriteResult,
  failure: IssueToolError,
  dependencies,
})
  .annotate(Tool.Title, "Edit note")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const ListNotesTool = Tool.make("list_notes", {
  description: "List RuCode Notes here and on links, newest updated first. Act with environmentId.",
  parameters: Schema.Struct(ListInput),
  success: ListNotesResult,
  failure: IssueToolError,
  dependencies,
})
  .annotate(Tool.Title, "List notes")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const CommentOnIssueTool = Tool.make("comment_on_issue", {
  description:
    "Post a comment. On Jira Service Management it is internal unless audience is public. Never resend a refused internal note as public.",
  parameters: Schema.Struct({
    ...EnvironmentInput,
    ...IssueTargetInput.fields,
    body: Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(65_536)),
    audience: Schema.optional(
      IssueCommentAudience.annotate({
        description:
          "public replies to the customer; set it only when the user asked to reply to them.",
      }),
    ),
  }),
  success: IssueWriteResult,
  failure: IssueToolError,
  dependencies,
})
  .annotate(Tool.Title, "Comment on issue")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const SetIssueStateTool = Tool.make("set_issue_state", {
  description:
    "Set a state read_issue lists under states. fixedBy: a closed note's fixing address or commit.",
  parameters: Schema.Struct({
    ...EnvironmentInput,
    ...IssueTargetInput.fields,
    state: TrimmedNonEmptyString.annotate({
      description: "A state name from read_issue's states.",
    }),
    fixedBy: Schema.optional(TrimmedNonEmptyString),
  }),
  success: IssueWriteResult,
  failure: IssueToolError,
  dependencies,
})
  .annotate(Tool.Title, "Set issue state")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const LinkIssueTool = Tool.make("link_issue", {
  description: "Link an issue to a thread. Link every issue you work on or file.",
  parameters: Schema.Struct({ ...IssueTargetInput.fields, ...ThreadTargetInput.fields }),
  success: LinkIssueResult,
  failure: IssueToolError,
  dependencies,
})
  .annotate(Tool.Title, "Link issue to thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const UnlinkIssueTool = Tool.make("unlink_issue", {
  description: "Unlink an issue from a thread; the issue is unchanged.",
  parameters: Schema.Struct({ ...IssueTargetInput.fields, ...ThreadTargetInput.fields }),
  success: UnlinkIssueResult,
  failure: IssueToolError,
  dependencies,
})
  .annotate(Tool.Title, "Unlink issue from thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const ListThreadIssuesTool = Tool.make("list_thread_issues", {
  description: "List a thread's linked issues.",
  parameters: ThreadTargetInput,
  success: ListThreadIssuesResult,
  failure: IssueToolError,
  dependencies,
})
  .annotate(Tool.Title, "List thread issues")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const IssuesToolkit = Toolkit.make(
  ListIssuesTool,
  ReadIssueTool,
  CreateIssueTool,
  CreateNoteTool,
  EditNoteTool,
  ListNotesTool,
  CommentOnIssueTool,
  SetIssueStateTool,
  LinkIssueTool,
  UnlinkIssueTool,
  ListThreadIssuesTool,
);
