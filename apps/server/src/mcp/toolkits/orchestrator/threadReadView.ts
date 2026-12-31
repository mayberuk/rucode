import type {
  OrchestratorMcpThreadReadField,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadPage,
  OrchestratorMcpThreadReadView,
} from "@t3tools/contracts/orchestratorMcp";

import type { McpInvocationScope } from "../../McpInvocationContext.ts";

type ReadFields = Pick<OrchestratorMcpThreadReadInput, "include" | "runLimit">;

/**
 * Which parts a read shows. The CLI and linked environments call as clients and decode the whole
 * result, so only an agent in a thread gets the short form without asking for it.
 */
export const threadReadShows = (
  scope: Pick<McpInvocationScope, "thread">,
  input: ReadFields,
  field: Exclude<OrchestratorMcpThreadReadField, "all">,
): boolean => {
  const { include } = input;
  if (include === undefined && scope.thread === undefined) return true;
  if (field === "runs" && input.runLimit !== undefined) return true;
  return include?.some((asked) => asked === "all" || asked === field) ?? false;
};

function threadHeader(
  thread: OrchestratorMcpThreadReadView["thread"],
): OrchestratorMcpThreadReadView["thread"] {
  return {
    threadId: thread.threadId,
    title: thread.title,
    link: thread.link,
    ...(thread.status === undefined ? {} : { status: thread.status }),
    ...(thread.itemCount === undefined ? {} : { itemCount: thread.itemCount }),
    ...(thread.readOnly === undefined ? {} : { readOnly: thread.readOnly }),
    ...(thread.movedTo === undefined ? {} : { movedTo: thread.movedTo }),
    ...(thread.group === undefined ? {} : { group: thread.group }),
    ...(thread.pendingRequestCount ? { pendingRequestCount: thread.pendingRequestCount } : {}),
    ...(thread.pendingQuestionRequestIds?.length
      ? { pendingQuestionRequestIds: thread.pendingQuestionRequestIds }
      : {}),
    ...(thread.blockedOnThreadWait === true ? { blockedOnThreadWait: true } : {}),
    ...(thread.pendingBackgroundTasks?.length
      ? { pendingBackgroundTasks: thread.pendingBackgroundTasks }
      : {}),
  };
}

function messageLine(
  item: OrchestratorMcpThreadReadView["items"][number],
): OrchestratorMcpThreadReadView["items"][number] {
  return {
    position: item.position,
    type: item.type,
    ...(item.createdBy == null ? {} : { createdBy: item.createdBy }),
    ...(item.senderThreadId === undefined ? {} : { senderThreadId: item.senderThreadId }),
    ...(item.subagentId === undefined ? {} : { subagentId: item.subagentId }),
    ...(item.status === undefined || item.status === "completed" ? {} : { status: item.status }),
    ...(item.fileOperation === undefined ? {} : { fileOperation: item.fileOperation }),
    ...(item.title == null ? {} : { title: item.title }),
    // An agent's command item carries its text only in these fields.
    ...(item.text == null
      ? {
          ...(item.commandInput ? { commandInput: item.commandInput } : {}),
          ...(item.commandOutput ? { commandOutput: item.commandOutput } : {}),
        }
      : { text: item.text }),
    ...(item.textTruncated
      ? { itemId: item.itemId, textTruncated: true, nextTextOffset: item.nextTextOffset }
      : {}),
    updatedAt: item.updatedAt,
  };
}

export function threadReadView(
  scope: Pick<McpInvocationScope, "thread">,
  input: ReadFields,
  read: OrchestratorMcpThreadReadView | OrchestratorMcpThreadReadPage,
): OrchestratorMcpThreadReadView {
  const { thread, recentRuns, items, ...page } = read;
  return {
    thread: threadReadShows(scope, input, "thread") ? thread : threadHeader(thread),
    ...(recentRuns !== undefined && threadReadShows(scope, input, "runs") ? { recentRuns } : {}),
    items: threadReadShows(scope, input, "ids") ? items : items.map(messageLine),
    ...page,
  };
}
