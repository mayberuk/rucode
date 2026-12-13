import { ASSISTANT_CITATION_MAX_COMMENT_LENGTH } from "@t3tools/contracts";

type AssistantCitationCommentDismissal =
  | { kind: "commit"; comment: string }
  | { kind: "close" }
  | { kind: "keep-open" }
  | { kind: "confirm-discard" };

/** Whether a comment draft differs from the saved comment; whitespace at either end does not count. */
export function assistantCitationCommentChanged(draft: string, savedComment: string | undefined) {
  return draft.trim() !== (savedComment ?? "").trim();
}

export function resolveAssistantCitationCommentDismissal({
  reason,
  draft,
  savedComment,
  escapeConfirmation,
}: {
  reason: string;
  draft: string | null;
  savedComment: string | undefined;
  escapeConfirmation?: "armed" | "unarmed";
}): AssistantCitationCommentDismissal {
  if (draft === null || !assistantCitationCommentChanged(draft, savedComment)) {
    return { kind: "close" };
  }
  if (reason === "escape-key") {
    return { kind: escapeConfirmation === "unarmed" ? "confirm-discard" : "close" };
  }
  if (draft.length > ASSISTANT_CITATION_MAX_COMMENT_LENGTH) return { kind: "keep-open" };
  return { kind: "commit", comment: draft };
}
