import * as Effect from "effect/Effect";

export type LaunchOrigin =
  | "app"
  | "note"
  | "note-repeat"
  | "agent-launch"
  | "fresh-handoff"
  | "workflow-step"
  | "scheduled-task"
  | "evidence-helper"
  | "jarvis"
  | "welcome"
  | "acp-import";

export type DirectOrigin = "delegate-task" | "create-threads";
export type ThreadOrigin = LaunchOrigin | DirectOrigin;

const accountShownInChat = "There is no tool reply to read. The chat shows which account it uses.";

export const THREAD_ORIGINS: Record<
  ThreadOrigin,
  { tellsOtherAccount: true | string; keepsSlackContext: true | string; tool?: string }
> = {
  app: { tellsOtherAccount: accountShownInChat, keepsSlackContext: true },
  note: {
    tellsOtherAccount: accountShownInChat,
    keepsSlackContext: "The note supplies the prompt and its files.",
  },
  "note-repeat": {
    tellsOtherAccount: accountShownInChat,
    keepsSlackContext: "The helper gets a prompt built from the earlier try and the new report.",
  },
  "agent-launch": {
    tool: "t3_thread_launch",
    tellsOtherAccount: true,
    keepsSlackContext: "The tool takes a message and files and has no composer context input.",
  },
  "fresh-handoff": {
    tool: "t3_thread_fresh_handoff",
    tellsOtherAccount: "The handoff reply has no accountNotice field yet.",
    keepsSlackContext: "The first prompt comes from the handoff file.",
  },
  "workflow-step": {
    tellsOtherAccount: accountShownInChat,
    keepsSlackContext: "The first prompt comes from the workflow step.",
  },
  "scheduled-task": {
    tool: "run_scheduled_task_now",
    tellsOtherAccount: "A manual run reports status and the chat link, where the account is shown.",
    keepsSlackContext: "The first prompt comes from the scheduled task and its trigger.",
  },
  "evidence-helper": {
    tool: "coordinator_gather_evidence",
    tellsOtherAccount: "The reply gives the helper's thread ID. Its chat shows the account.",
    keepsSlackContext: "The coordinator supplies a question for the helper.",
  },
  jarvis: {
    tellsOtherAccount: accountShownInChat,
    keepsSlackContext: "Jarvis sends its own morning prompt.",
  },
  welcome: {
    tellsOtherAccount: accountShownInChat,
    keepsSlackContext: "The welcome chat starts empty.",
  },
  "acp-import": {
    tellsOtherAccount: accountShownInChat,
    keepsSlackContext:
      "The import attaches an existing provider session without sending a message.",
  },
  "delegate-task": {
    tool: "delegate_task",
    tellsOtherAccount: true,
    keepsSlackContext: "The child gets the task text supplied by the caller.",
  },
  "create-threads": {
    tool: "create_threads",
    tellsOtherAccount: true,
    keepsSlackContext: "The caller can supply a prompt as text.",
  },
};

export const startThread = <A, E, R>(origin: DirectOrigin, dispatch: Effect.Effect<A, E, R>) =>
  Effect.annotateCurrentSpan("thread.origin", origin).pipe(Effect.andThen(dispatch));
