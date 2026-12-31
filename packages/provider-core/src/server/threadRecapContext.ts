import type { OrchestrationV2Actor } from "@t3tools/contracts/orchestrationV2";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";

import { limitTitleMessage, type ThreadTitleMessage } from "./threadTitleContext.ts";

type ThreadRecapMessage = ThreadTitleMessage & {
  readonly id: string;
  readonly createdBy?: OrchestrationV2Actor;
};

const MAX_MESSAGES = 40;
const MAX_MESSAGE = 2_000;
const MAX_CONTEXT = 24_000;
const SECTION_SEPARATOR = "\n\n";

function messageBudget(sections: ReadonlyArray<{ prefix: string; text: string }>): number {
  const prefixLength = sections.reduce((length, section) => length + section.prefix.length, 0);
  let remaining = MAX_CONTEXT - prefixLength - (sections.length - 1) * SECTION_SEPARATOR.length;
  const lengths = sections
    .map(({ text }) => Math.min(text.length, MAX_MESSAGE))
    .sort((a, b) => a - b);
  for (const [index, length] of lengths.entries()) {
    const share = Math.floor(remaining / (lengths.length - index));
    if (length > share) return share;
    remaining -= length;
  }
  return MAX_MESSAGE;
}

export function formatThreadRecapContext(messages: ReadonlyArray<ThreadRecapMessage>) {
  const eligible = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = isAttachmentOnlyBootstrapPrompt(message.text)
      ? ""
      : assistantCitationsToPlainText(message.text).trim();
    const names = message.attachments?.map((attachment) => attachment.name).join(", ");
    const contents = [text, names ? `[Attachments: ${names}]` : ""].filter(Boolean).join("\n");
    if (contents) {
      const isAutomatedUserMessage =
        message.role === "user" && message.createdBy !== undefined && message.createdBy !== "user";
      const label = isAutomatedUserMessage ? "ANOTHER AGENT" : message.role.toUpperCase();
      eligible.push({ index: eligible.length, id: message.id, label, text: contents });
    }
  }

  const newest = eligible.at(-1);
  if (newest === undefined) {
    return { context: "", includedMessageCount: 0, totalMessageCount: 0, newestMessageId: null };
  }

  const latestReply = eligible.findLast(({ label }) => label === "ASSISTANT");
  const firstUser =
    eligible.find(({ label }) => label === "USER") ??
    eligible.find(({ label }) => label === "ANOTHER AGENT");
  const latestUser = eligible.findLast(({ label }) => label === "USER");
  const pinned = new Set([firstUser, latestUser].filter((message) => message !== undefined));
  const recent = eligible
    .slice(-MAX_MESSAGES)
    .filter((message) => !pinned.has(message))
    .slice(-(MAX_MESSAGES - pinned.size));
  const selected = [...pinned, ...recent].sort((a, b) => a.index - b.index);

  let previousIndex = -1;
  const sections = selected.map(({ index, label, text }) => {
    const skipped = index - previousIndex - 1;
    previousIndex = index;
    const gap = skipped > 0 ? `[${skipped} earlier messages skipped]${SECTION_SEPARATOR}` : "";
    const heading = index === latestReply?.index ? "ASSISTANT (LATEST REPLY)" : label;
    return { prefix: `${gap}${heading}:\n`, text };
  });
  const budget = messageBudget(sections);

  return {
    context: sections
      .map(({ prefix, text }) => prefix + limitTitleMessage(text, budget))
      .join(SECTION_SEPARATOR),
    includedMessageCount: selected.length,
    totalMessageCount: eligible.length,
    newestMessageId: newest.id,
  };
}
