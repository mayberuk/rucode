import {
  isCompactionCommandMessage,
  type OrchestrationV2HistoricalMessage,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { questionAnswerEntries } from "@t3tools/shared/questionAnswers";

import { historicalMessage, isConversationKind, isUserInstruction } from "./handoffBudget.ts";
import { limitTitleMessage, TRUNCATED } from "./threadTitleContext.ts";

/** About 60,000 tokens, which fits every default text generation model and a one-minute deadline. */
export const HANDOFF_TRANSCRIPT_CHARS = 240_000;
const USER_SHARE = 0.6;
const MAX_USER_MESSAGES = 600;
const ASSISTANT_CHARS = 4_000;
const TOOL_INPUT_CHARS = 600;
const TOOL_OUTPUT_CHARS = 1_200;
const PROVIDER_SUMMARY_CHARS = 20_000;

export interface HandoffTranscriptEntry {
  readonly itemId: string;
  readonly label: string;
  readonly text: string;
  readonly kind: "user" | "conversation" | "tool";
}

// Verdicts and error messages come last in tool output.
const outputTail = (text: string, limit: number) =>
  text.length <= limit
    ? text
    : `[start cut]\n${text.slice(-limit).replace(/^[\uDC00-\uDFFF]/u, "")}`;

const asText = (value: unknown) =>
  typeof value === "string" ? value : value === undefined ? "" : (JSON.stringify(value) ?? "");

function toolText(item: OrchestrationV2TurnItem, outputLimit: number): string | null {
  switch (item.type) {
    case "command_execution":
      return [
        `Command: ${limitTitleMessage(item.input, TOOL_INPUT_CHARS)}`,
        `Exit code: ${item.exitCode ?? `none (${item.status})`}`,
        outputTail(item.output ?? "", outputLimit),
      ]
        .filter(Boolean)
        .join("\n");
    case "dynamic_tool":
      return [
        `Tool: ${item.toolName ?? "unknown"} (${item.status})`,
        limitTitleMessage(asText(item.input), TOOL_INPUT_CHARS),
        outputTail(asText(item.output), outputLimit),
      ]
        .filter(Boolean)
        .join("\n");
    case "file_change":
    case "web_search":
      return historicalMessage(item)?.text ?? null;
    default:
      return null;
  }
}

export const isStoredAnswer = (item: OrchestrationV2TurnItem) =>
  item.type === "user_message" && item.messageId.startsWith("async-answer:");

/**
 * An answered question is stored as one message from the user, the agent's words included. This
 * says in the text who wrote which part, from the `user_input_request` items among `items`, which
 * are left out. Only an answer that names the client it came from is known to be the user's.
 */
export function attributeAnswers(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<OrchestrationV2TurnItem> {
  const requests = new Map<
    string,
    Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>
  >(
    items.flatMap((item) =>
      item.type === "user_input_request" && item.questionAnswer !== undefined
        ? [[`async-answer:${item.questionAnswer.requestId}`, item] as const]
        : [],
    ),
  );
  return items.flatMap((item): OrchestrationV2TurnItem[] => {
    if (item.type === "user_input_request") return [];
    if (item.type !== "user_message" || !isStoredAnswer(item)) return [item];
    const request = requests.get(item.messageId);
    const byUser =
      request !== undefined && item.createdBy === "user" && item.creationSource !== "server";
    const text =
      request?.questionAnswer === undefined
        ? `An agent asked this and it was answered; which words are whose is not recorded:\n${item.text}`
        : questionAnswerEntries(request.questionAnswer, request.questions)
            .map(
              ({ question = "", text, noneSelected }) =>
                `The agent asked: "${question.trim().replace(/\s+/gu, " ")}"\n${byUser ? "The user answered" : "Answered, with no record that it was by the user"}: ${noneSelected ? "none of the options" : text}`,
            )
            .join("\n");
    return [{ ...item, text, createdBy: byUser ? "user" : "agent" }];
  });
}

/** One item as the summary model reads it, or null when it says nothing about the conversation. */
export function handoffTranscriptEntry(
  item: OrchestrationV2TurnItem,
): HandoffTranscriptEntry | null {
  const entry = labelledItem(item);
  return entry === null ? null : { itemId: item.id, ...entry };
}

function labelledItem(
  item: OrchestrationV2TurnItem,
): Omit<HandoffTranscriptEntry, "itemId"> | null {
  switch (item.type) {
    case "user_message": {
      if (isCompactionCommandMessage({ role: "user", text: item.text })) return null;
      const names = item.attachments.map((attachment) => attachment.name).join(", ");
      const text = [
        // Cited assistant words stay marked as a quote, so they never read as the user's own.
        expandAssistantCitationsForProvider(item.text).trim(),
        names === "" ? "" : `[Attachments: ${names}]`,
      ]
        .filter(Boolean)
        .join("\n");
      if (text === "") return null;
      return { label: item.createdBy === "user" ? "USER" : "ANOTHER AGENT", text, kind: "user" };
    }
    case "assistant_message":
    case "proposed_plan": {
      const text = item.type === "assistant_message" ? item.text : item.markdown;
      if (text.trim() === "") return null;
      return {
        label: item.type === "assistant_message" ? "ASSISTANT" : "ASSISTANT PLAN",
        text: limitTitleMessage(text.trim(), ASSISTANT_CHARS),
        kind: "conversation",
      };
    }
    case "error":
      return { label: "ERROR", text: item.failure.message, kind: "conversation" };
    case "run_interrupt_result":
      return { label: "INTERRUPTED", text: item.message, kind: "conversation" };
    case "compaction":
      if (item.status !== "completed" || !item.summary?.trim()) return null;
      return {
        label: "ASSISTANT NOTES ON EARLIER WORK",
        text: limitTitleMessage(item.summary.trim(), PROVIDER_SUMMARY_CHARS),
        kind: "conversation",
      };
    default: {
      const text = toolText(item, TOOL_OUTPUT_CHARS);
      return text === null ? null : { label: "TOOL", text, kind: "tool" };
    }
  }
}

const SPEAKER_LINE =
  /^(?=(?:USER|ANOTHER AGENT|ASSISTANT|ASSISTANT PLAN|ASSISTANT NOTES ON EARLIER WORK|TOOL|ERROR|INTERRUPTED):)/gmu;

/** What an even split gives each message once the short ones have taken only what they need. */
function evenShare(lengths: ReadonlyArray<number>, budget: number): number {
  const sorted = lengths.toSorted((a, b) => a - b);
  let remaining = budget;
  for (const [index, length] of sorted.entries()) {
    const share = Math.floor(remaining / (sorted.length - index));
    if (length > share) return share;
    remaining -= length;
  }
  return Infinity;
}

/** Oldest first. Tool calls go first when it is too long, then assistant text, each oldest first. */
export function formatHandoffTranscript(
  entries: ReadonlyArray<HandoffTranscriptEntry>,
  budget = HANDOFF_TRANSCRIPT_CHARS,
): string {
  const rendered = new Map<number, string>();
  let remaining = budget;
  const add = (index: number, text: string) => {
    const { label } = entries[index]!;
    // Quoted output must not pass for a turn of its own.
    const section = `${label}:\n${text.replace(SPEAKER_LINE, "> ")}`;
    if (section.length + 2 > remaining) return false;
    rendered.set(index, section);
    remaining -= section.length + 2;
    return true;
  };
  const indexes = (kind: HandoffTranscriptEntry["kind"]) =>
    entries.flatMap((entry, index) => (entry.kind === kind ? [index] : []));

  const user = indexes("user");
  const kept =
    user.length <= MAX_USER_MESSAGES
      ? user
      : [user[0]!, ...user.slice(user.length - MAX_USER_MESSAGES + 1)];
  const share = evenShare(
    kept.map((index) => entries[index]!.text.length),
    budget * USER_SHARE,
  );
  for (const index of kept) add(index, limitTitleMessage(entries[index]!.text, share));
  for (const kind of ["conversation", "tool"] as const) {
    for (const index of indexes(kind).toReversed()) {
      if (!add(index, entries[index]!.text)) break;
    }
  }
  return [...rendered.keys()]
    .toSorted((a, b) => a - b)
    .map((index) => rendered.get(index)!)
    .join("\n\n");
}

export interface HandoffHistoryCandidate {
  readonly item: OrchestrationV2TurnItem;
  readonly message: OrchestrationV2HistoricalMessage;
}

const PINNED_MESSAGE_BYTES = 24_000;
const LAST_TOOL_OUTPUT_CHARS = 4_000;

/** Cuts the middle out so that at most `limit` UTF-8 bytes stay, never inside a character. */
function limitBytes(text: string, limit: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  const available = limit - Buffer.byteLength(TRUNCATED);
  if (available <= 0) return "";
  const continues = (index: number) => (bytes[index]! & 0xc0) === 0x80;
  let head = Math.ceil(available / 2);
  let tail = bytes.length - (available - head);
  while (head > 0 && continues(head)) head -= 1;
  while (tail < bytes.length && continues(tail)) tail += 1;
  return `${bytes.toString("utf8", 0, head)}${TRUNCATED}${bytes.toString("utf8", tail)}`;
}

function shortened(message: OrchestrationV2HistoricalMessage, limit: number) {
  if (Buffer.byteLength(message.text) <= limit) return message;
  const note = `\n[Shortened. Read the rest with t3_thread_read, item ${message.itemId}.]`;
  return {
    ...message,
    text: `${limitBytes(message.text, limit - Buffer.byteLength(note))}${note}`,
  };
}

/**
 * What goes word for word beside a written summary, oldest first: the user's own messages, newest
 * first up to `userBytes`, and the last exchange up to `exchangeBytes`. The first request, the
 * latest message, the latest reply and the latest tool outcome are always in it.
 */
export function selectVerbatimHistory(input: {
  readonly candidates: ReadonlyArray<HandoffHistoryCandidate>;
  readonly userBytes: number;
  readonly exchangeBytes: number;
}): ReadonlyArray<OrchestrationV2HistoricalMessage> {
  const { candidates } = input;
  const selected = new Map<number, OrchestrationV2HistoricalMessage>();
  const isInstruction = ({ message }: HandoffHistoryCandidate) => isUserInstruction(message);
  const pinnedLimit = (bytes: number) => Math.min(PINNED_MESSAGE_BYTES, Math.floor(bytes / 3));
  const fill = (bytes: number, pinned: ReadonlyArray<number>, rest: ReadonlyArray<number>) => {
    let remaining = bytes;
    const add = (index: number, message: OrchestrationV2HistoricalMessage) => {
      selected.set(index, message);
      remaining -= Buffer.byteLength(message.text);
    };
    for (const index of pinned) {
      if (index < 0 || selected.has(index)) continue;
      const { item, message } = candidates[index]!;
      const text = toolText(item, LAST_TOOL_OUTPUT_CHARS);
      add(index, shortened(text === null ? message : { ...message, text }, pinnedLimit(bytes)));
    }
    for (const index of rest) {
      const { message } = candidates[index]!;
      if (selected.has(index) || Buffer.byteLength(message.text) > remaining) continue;
      add(index, message);
    }
  };

  const newestFirst = candidates.map((_, index) => index).toReversed();
  const latestInstruction = candidates.findLastIndex(isInstruction);
  const userMessages = newestFirst.filter(
    (index) => candidates[index]!.item.type === "user_message",
  );
  const byUser = (index: number) => {
    const { item } = candidates[index]!;
    return item.type === "user_message" && item.createdBy === "user";
  };
  fill(
    input.userBytes,
    [latestInstruction, candidates.findIndex(isInstruction)],
    [...userMessages.filter(byUser), ...userMessages.filter((index) => !byUser(index))],
  );
  fill(
    input.exchangeBytes,
    [
      candidates.findLastIndex(({ item }) => item.type === "assistant_message"),
      candidates.findLastIndex(({ item }) => toolText(item, 0) !== null),
    ],
    newestFirst.filter(
      (index) => index > latestInstruction && isConversationKind(candidates[index]!.message.kind),
    ),
  );
  return [...selected.keys()].toSorted((a, b) => a - b).map((index) => selected.get(index)!);
}

export const RECORDED_FACTS_HEADING = "## Recorded by RuCode";
const MAX_CHANGED_FILES = 40;
const MAX_COMMITS = 20;
const MAX_BACKGROUND_WORK = 20;

export interface HandoffRecordedFacts {
  /** Most recently changed first. */
  readonly changedFiles: ReadonlyArray<string>;
  readonly git?: {
    readonly branch: string | null;
    readonly uncommittedFiles: number;
    readonly upstream: {
      readonly refName: string;
      readonly aheadCount: number;
      readonly behindCount: number;
    } | null;
    /** Newest first; null when they could not be read. */
    readonly commits: ReadonlyArray<string> | null;
  };
  readonly backgroundWork: ReadonlyArray<string>;
}

const singleLine = (text: string) =>
  limitBytes(text, 300).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/gu, " ");

const files = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;

/**
 * What RuCode knows without asking a model, so the summary cannot get it wrong. The lists shrink
 * until it takes at most `maxBytes`; the git state and who owns running work always stay.
 */
export function formatRecordedFacts(facts: HandoffRecordedFacts, maxBytes: number): string {
  for (let share = 1; ; share /= 2) {
    const text = recordedFacts(facts, share);
    if (Buffer.byteLength(text) <= maxBytes || share * MAX_CHANGED_FILES < 1) return text;
  }
}

function recordedFacts(facts: HandoffRecordedFacts, share: number): string {
  const { git } = facts;
  const entries = (all: ReadonlyArray<string>, max: number) => {
    const shown = all.slice(0, Math.floor(max * share));
    const hidden = all.length - shown.length;
    return [
      ...shown.map((entry) => `- ${singleLine(entry)}`),
      ...(hidden > 0 ? [`- and at least ${hidden} more`] : []),
    ];
  };
  const lines = [
    RECORDED_FACTS_HEADING,
    "RuCode took this from its own records at the time of the move. Where the summary above differs, this is right.",
  ];
  if (facts.changedFiles.length > 0) {
    lines.push(
      "Files the previous session changed, latest first:",
      ...entries(facts.changedFiles, MAX_CHANGED_FILES),
    );
  }
  if (git !== undefined) {
    lines.push(
      `Git branch: ${git.branch === null ? "none (detached HEAD)" : singleLine(git.branch)}. Uncommitted changes: ${git.uncommittedFiles === 0 ? "none" : files(git.uncommittedFiles)}.`,
      git.upstream === null
        ? "The branch has no upstream."
        : `Against ${singleLine(git.upstream.refName)} as last fetched: ${git.upstream.aheadCount} commits not pushed, ${git.upstream.behindCount} behind.`,
    );
    if (git.commits !== null) {
      lines.push(
        git.commits.length === 0
          ? "No commits on this branch since the thread began."
          : "Commits on this branch since the thread began, newest first, from anyone:",
        ...entries(git.commits, MAX_COMMITS),
      );
    }
  }
  if (facts.backgroundWork.length > 0) {
    lines.push(
      "Background work still recorded as running. The previous session started it. You do not own it, cannot control it and will not be told when it ends; check its state yourself before relying on it or starting it again:",
      ...entries(facts.backgroundWork, MAX_BACKGROUND_WORK),
    );
  }
  return lines.join("\n");
}
