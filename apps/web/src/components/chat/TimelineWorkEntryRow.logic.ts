import { mSource, msg } from "gt-react";
import type { MarkdownExtensions } from "~/markdown/wordsHast";
<<<<<<< HEAD
import {
  resolveWorkEntryToolPresentation,
  toolGroupAction,
} from "@t3tools/client-runtime/work-log/presentation";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { isJavaScriptReplTool } from "@t3tools/shared/toolActivity";
import * as DateTime from "effect/DateTime";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import { m, type MessageResolver } from "../../i18n/messages";
import { workEntryDisplayIndicatesToolFailure } from "../../session-logic";
import { type TimelineWorkEntry, type TimelineRow } from "./timelineRowContext";
import { type WorkEntryIconName } from "./TimelineToolActivityIcon";
import {
  commandDurationSeconds,
  commandSummaryRowModel,
  type CommandSummaryRowModel,
} from "./commandViews/commandSummary.logic";

/** Null for an item without a summary, or with an outcome the summary cannot describe. */
export function workEntryCommandSummary(workEntry: TimelineWorkEntry): {
  readonly model: CommandSummaryRowModel;
  readonly rawCommand: string;
  readonly startedAtMs: number | null;
  readonly durationSeconds: number | null;
} | null {
  const item = workEntry.structuredPayload;
  if (item?.type !== "command_execution" || item.summary === undefined) return null;
  const model = commandSummaryRowModel(
    item.summary,
    workEntry.toolLifecycleStatus,
    workEntryDisplayIndicatesToolFailure(workEntry),
    item.exitCode,
  );
  if (model === null) return null;
  const startedAtMs = item.startedAt === null ? null : DateTime.toEpochMillis(item.startedAt);
  const completedAtMs = item.completedAt === null ? null : DateTime.toEpochMillis(item.completedAt);
  return {
    model,
    rawCommand: commandDisplayText(item.input),
    startedAtMs,
    durationSeconds: commandDurationSeconds(startedAtMs, completedAtMs),
  };
}
=======
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { markdownProseDirection, type TextDirection } from "~/textDirection";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import type { MessageResolver } from "../../i18n/messages";
import { type TimelineWorkEntry } from "./timelineRowContext";
>>>>>>> refs/upstream-sync/pin

export function workToneIconClassName(tone: TimelineWorkEntry["tone"]): string {
  if (tone === "thinking") return "text-icon-muted";
  if (tone === "info") return "text-muted-foreground";
  return "text-foreground/92";
}

export function workEntryRawCommand(
  workEntry: Pick<TimelineWorkEntry, "command" | "rawCommand">,
): string | null {
  const rawCommand = workEntry.rawCommand?.trim();
  if (!rawCommand || !workEntry.command) {
    return null;
  }
  return rawCommand === workEntry.command.trim() ? null : rawCommand;
}

export function buildToolCallExpandedBody(
  workEntry: TimelineWorkEntry,
  workspaceRoot: string | undefined,
  visibleLabel: string,
  viewedImagePath: string | null,
  resolve: MessageResolver = mSource,
): string | null {
  const blocks: string[] = [];
  const seen = new Set<string>([visibleLabel.trim()]);
  const addBlock = (value: string | null | undefined) => {
    const text = value?.trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    blocks.push(text);
  };
  if (workEntry.itemType === "dynamic_tool" && workEntry.toolData !== undefined) {
    const input =
      workEntry.structuredPayload?.type === "dynamic_tool"
        ? workEntry.structuredPayload.input
        : workEntry.toolData !== null &&
            typeof workEntry.toolData === "object" &&
            "input" in workEntry.toolData
          ? workEntry.toolData.input
          : undefined;
    if (input !== undefined) {
      addBlock(
        resolve(msg`Tool input
${{ input: JSON.stringify(input, null, 2) }}`),
      );
    }
  }
  const command = workEntry.command?.trim();
  const raw = workEntryRawCommand(workEntry);
  if (command === visibleLabel.trim()) {
    seen.add(command);
  } else {
    addBlock(raw ?? command);
  }
  const detail = workEntry.detail?.trim();
  if (detail !== viewedImagePath?.trim()) {
    addBlock(detail);
  }
  const viewedImagePaths = new Set(
    viewedImagePath
      ? [viewedImagePath.trim(), formatWorkspaceRelativePath(viewedImagePath, workspaceRoot)]
      : [],
  );
  const changedFiles = (workEntry.changedFiles ?? []).flatMap((filePath) => {
    const formattedPath = formatWorkspaceRelativePath(filePath, workspaceRoot);
    return viewedImagePaths.has(filePath) ||
      viewedImagePaths.has(formattedPath) ||
      filePath.trim() === detail ||
      formattedPath === detail
      ? []
      : [formattedPath];
  });
  if (changedFiles.length > 0) {
    addBlock([...new Set(changedFiles)].join("\n"));
  }
  return blocks.length > 0 ? blocks.join("\n\n") : null;
}

// Look past the visible label so long destinations and inline delimiters can close.
// This is bounded lookahead, not document-wide Markdown parity: a closing delimiter
// or reference definition beyond this prefix remains unresolved by the parser.
const THOUGHT_PREVIEW_SOURCE_MAX_LENGTH = 8_192;
const THOUGHT_PREVIEW_MAX_LENGTH = 2_048;

export function sliceThoughtPreviewSource(text: string): string {
  return text.slice(
    0,
    splitsSurrogatePair(text, THOUGHT_PREVIEW_SOURCE_MAX_LENGTH)
      ? THOUGHT_PREVIEW_SOURCE_MAX_LENGTH - 1
      : THOUGHT_PREVIEW_SOURCE_MAX_LENGTH,
  );
}

/** Reads only what the preview shows, so link targets and text cut from it cannot turn it around. */
export function thoughtPreviewDirection(source: string): TextDirection | undefined {
  const shown = source.replace(/(?<=\])\([^()`\n]*\)/g, "").slice(0, THOUGHT_PREVIEW_MAX_LENGTH);
  return markdownProseDirection(shown, { flatten: true });
}

const thoughtPreviews = new Map<string, MarkdownExtensions>();

/**
 * Compact reasoning keeps formulas while flattening other Markdown into label text.
 * Already-flattened text passes "text", so a `<Button>` from its code spans still shows.
 */
export function thoughtPreviewMarkdown(fallback: string, html?: "text"): MarkdownExtensions {
  const key = `${html ?? ""}:${fallback}`;
  let extensions = thoughtPreviews.get(key);
  if (!extensions) {
    extensions = {
      preview: { fallback, maxLength: THOUGHT_PREVIEW_MAX_LENGTH, ...(html && { html }) },
    };
    thoughtPreviews.set(key, extensions);
  }
  return extensions;
}
