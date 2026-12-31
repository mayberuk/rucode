import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import {
  collectAssistantCitations,
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";

export interface HeldComment {
  readonly id: string;
  readonly citation: AssistantCitation;
}

export function composeOutgoingPrompt(input: {
  readonly comments: ReadonlyArray<HeldComment>;
  readonly answersBlock: string;
  readonly typed: string;
}): string {
  const links = input.comments
    .map(({ citation }) =>
      serializeAssistantCitation(withAssistantCitationComment(citation, citation.comment ?? "")),
    )
    .join("\n");
  return [links, input.answersBlock, input.typed].filter((part) => part !== "").join("\n\n");
}

export type CommentMarkerState = "held" | "sent" | "answered";

export interface CommentMarker {
  readonly citation: AssistantCitation;
  readonly number: number;
  readonly state: CommentMarkerState;
  readonly heldId?: string;
  readonly userMessageId?: string;
  readonly sentAt?: string;
  readonly answeredAt?: string;
}

export function commentMarkers(input: {
  readonly held: ReadonlyArray<HeldComment>;
  readonly messages: ReadonlyArray<{
    readonly id: string;
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly createdAt: string;
    readonly finished: boolean;
  }>;
}): ReadonlyArray<CommentMarker> {
  const held = input.held.map<CommentMarker>(({ id, citation }, index) => ({
    citation,
    number: index + 1,
    state: "held",
    heldId: id,
  }));
  const sent: CommentMarker[][] = [];
  let answeredAt: string | undefined;
  for (let index = input.messages.length - 1; index >= 0; index -= 1) {
    const message = input.messages[index]!;
    if (message.role === "assistant") {
      if (message.finished) answeredAt = message.createdAt;
      continue;
    }
    const citations = collectAssistantCitations(message.text);
    if (citations.length === 0) continue;
    sent.push(
      citations.map<CommentMarker>(({ citation }, citationIndex) => ({
        citation,
        number: citationIndex + 1,
        userMessageId: message.id,
        sentAt: message.createdAt,
        ...(answeredAt === undefined ? { state: "sent" } : { state: "answered", answeredAt }),
      })),
    );
  }
  return held.concat(sent.reverse().flat());
}

export function commentTraySummary(comments: ReadonlyArray<HeldComment>): {
  readonly comments: number;
  readonly replies: number;
} {
  const replies = new Set(
    comments.map(({ citation }) =>
      JSON.stringify([citation.environmentId, citation.threadId, citation.messageId]),
    ),
  );
  return { comments: comments.length, replies: replies.size };
}
