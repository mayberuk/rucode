import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { sortThreads } from "@t3tools/client-runtime/state/thread-sort";
import { isHeldForInput } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { COMPOSER_CONTEXT_LABEL_MAX_CHARS } from "@t3tools/contracts/composerContext";
import type {
  SlackConversationRef,
  SlackConversationSummary,
  SlackRow,
} from "@t3tools/contracts/slack";
import {
  useComposerDraftStore,
  type ComposerThreadTarget,
  type DraftId,
} from "~/composerDraftStore";
import type { ThreadRouteTarget } from "~/threadRoutes";
import type { SidebarThreadSortOrder } from "@t3tools/contracts/settings";
import { sanitizeComposerContextLabel } from "@t3tools/shared/composerContextReferences";
import { foldSearchQuery } from "@t3tools/shared/paletteSearch";

interface SlackMentionCopy {
  readonly thread: string;
  readonly directMessage: string;
  readonly groupMessage: string;
}

export function slackMentionLabel({
  summary,
  ref,
  copy,
}: {
  readonly summary: SlackConversationSummary;
  readonly ref: SlackConversationRef;
  readonly copy: SlackMentionCopy;
}): string {
  const name = summary.name?.trim();
  let title: string;
  switch (summary.kind) {
    case "channel":
    case "private-channel":
      title = `#${name || summary.id}`;
      break;
    case "dm":
      title = name || copy.directMessage;
      break;
    case "group-dm":
      title = name || copy.groupMessage;
      break;
  }

  const label = sanitizeComposerContextLabel(title, "slack");
  if (ref.threadTs === undefined) return label;

  const suffix = ` · ${copy.thread}`;
  const nameBudget = Math.max(0, COMPOSER_CONTEXT_LABEL_MAX_CHARS - suffix.length);
  const truncated = label.slice(0, nameBudget).replace(/[\uD800-\uDBFF]$/u, "");
  return sanitizeComposerContextLabel(`${truncated}${suffix}`, "slack");
}

export function latestMentionTargetThread<T extends EnvironmentThreadShell>(
  threads: ReadonlyArray<T>,
  environmentId: EnvironmentId,
  sortOrder: SidebarThreadSortOrder,
  now: string,
): T | null {
  return (
    sortThreads(
      threads.filter(
        (thread) =>
          thread.environmentId === environmentId &&
          thread.archivedAt === null &&
          thread.settledOverride !== "settled" &&
          !effectiveSnoozed(thread, { now }),
      ),
      sortOrder,
    )[0] ?? null
  );
}

export function mentionRouteTargetOnEnvironment(
  routeTarget: ThreadRouteTarget | null,
  environmentId: EnvironmentId,
): ThreadRouteTarget | null {
  if (routeTarget === null) return null;
  const openEnvironmentId =
    routeTarget.kind === "server"
      ? routeTarget.threadRef.environmentId
      : useComposerDraftStore.getState().getDraftSession(routeTarget.draftId)?.environmentId;
  return openEnvironmentId === environmentId ? routeTarget : null;
}

export function mentionComposerTarget(
  routeTarget: ThreadRouteTarget,
  queuedEditDraftId: DraftId | null,
): ComposerThreadTarget {
  if (routeTarget.kind === "draft") return routeTarget.draftId;
  return queuedEditDraftId ?? routeTarget.threadRef;
}

/**
 * A composer with a pending question shows the answer box, whose text never carries a Slack record.
 * The shell answers for a thread whose details are not loaded; it also covers secret requests.
 */
export function isAnsweringQuestion(
  projection: Pick<ThreadStructure, "runtimeRequests" | "turnItems"> | null,
  shell: Pick<EnvironmentThreadShell, "source"> | null,
): boolean {
  return (
    (shell !== null && isHeldForInput(shell.source)) ||
    (projection !== null && derivePendingThreadRequests(projection).userInputs.length > 0)
  );
}

export interface SlackMentionable {
  readonly kind: "person" | "channel";
  readonly id: string;
  readonly name: string;
  readonly url: string;
}

/** A row's link names the workspace, which a person's own link needs. */
function slackWorkspaceOrigin(permalink: string): string | null {
  if (!URL.canParse(permalink)) return null;
  const { hostname, origin } = new URL(permalink);
  return hostname.endsWith(".slack.com") && hostname !== "app.slack.com" ? origin : null;
}

export function slackMentionables(rows: ReadonlyArray<SlackRow>): SlackMentionable[] {
  const found = new Map<string, SlackMentionable>();
  for (const { author, conversation, permalink } of rows) {
    const origin = slackWorkspaceOrigin(permalink);
    if (origin === null) continue;
    const person = author?.name?.trim();
    if (author?.id && person && !author.isBot && !found.has(author.id)) {
      found.set(author.id, {
        kind: "person",
        id: author.id,
        name: person,
        url: `${origin}/team/${author.id}`,
      });
    }
    const channel = conversation.name?.trim();
    if (
      channel &&
      (conversation.kind === "channel" || conversation.kind === "private-channel") &&
      !found.has(conversation.id)
    ) {
      found.set(conversation.id, {
        kind: "channel",
        id: conversation.id,
        name: channel,
        url: `${origin}/archives/${conversation.id}`,
      });
    }
  }
  return [...found.values()];
}

const MAX_MENTION_MATCHES = 5;

/** Names match at the start of a word, so a file search does not turn up people by chance. */
export function matchSlackMentionables(
  mentionables: ReadonlyArray<SlackMentionable>,
  kind: SlackMentionable["kind"],
  search: string,
): SlackMentionable[] {
  const query = foldSearchQuery(search.replace(/^#/, ""));
  if (query === "") return [];
  return mentionables
    .filter(
      (mentionable) =>
        mentionable.kind === kind &&
        ` ${foldSearchQuery(mentionable.name).replace(/[-_.]/g, " ")}`.includes(
          ` ${query.replace(/[-_.]/g, " ")}`,
        ),
    )
    .slice(0, MAX_MENTION_MATCHES);
}
