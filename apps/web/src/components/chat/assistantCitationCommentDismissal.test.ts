import { ASSISTANT_CITATION_MAX_COMMENT_LENGTH } from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import { describe, expect, it } from "vite-plus/test";

import {
  findAssistantCitationOccurrence,
  readStoredAssistantCitationComment,
  resolveAssistantCitationCommentDismissal,
  writeStoredAssistantCitationComment,
} from "./assistantCitationCommentDismissal";

describe("resolveAssistantCitationCommentDismissal", () => {
  it("commits typed text when the popover is dismissed by clicking away", () => {
    expect(
      resolveAssistantCitationCommentDismissal({
        reason: "outside-press",
        draft: "needs a retry",
        savedComment: undefined,
      }),
    ).toEqual({ kind: "commit", comment: "needs a retry" });
  });
  it.each([
    { name: "untouched", draft: null, savedComment: undefined, armed: false, expected: "close" },
    { name: "empty", draft: "", savedComment: undefined, armed: false, expected: "close" },
    { name: "whitespace", draft: "  ", savedComment: undefined, armed: false, expected: "close" },
    {
      name: "unchanged edit",
      draft: " saved ",
      savedComment: "saved",
      armed: false,
      expected: "close",
    },
    {
      name: "new text",
      draft: "draft",
      savedComment: undefined,
      armed: false,
      expected: "confirm-discard",
    },
    {
      name: "modified edit",
      draft: "updated",
      savedComment: "saved",
      armed: false,
      expected: "confirm-discard",
    },
    {
      name: "deleted edit",
      draft: "",
      savedComment: "saved",
      armed: false,
      expected: "confirm-discard",
    },
    {
      name: "second Escape",
      draft: "draft",
      savedComment: undefined,
      armed: true,
      expected: "close",
    },
    {
      name: "overlength text",
      draft: "x".repeat(8_001),
      savedComment: undefined,
      armed: false,
      expected: "confirm-discard",
    },
  ])("resolves Escape for $name in the comment box", ({ draft, savedComment, armed, expected }) => {
    expect(
      resolveAssistantCitationCommentDismissal({
        reason: "escape-key",
        draft,
        savedComment,
        escapeConfirmation: armed ? "armed" : "unarmed",
      }),
    ).toEqual({ kind: expected });
  });

  it("preserves legacy Escape behavior", () => {
    expect(
      resolveAssistantCitationCommentDismissal({
        reason: "escape-key",
        draft: "draft",
        savedComment: undefined,
      }),
    ).toEqual({ kind: "close" });
  });
});

describe("stored citation comment persistence", () => {
  const citation = {
    version: 1 as const,
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    messageId: MessageId.make("message"),
    text: "retry loop",
    start: 0,
    end: 10,
    prefix: "",
    suffix: "",
  };

  it("reads and writes a specific duplicate citation occurrence without disturbing siblings", () => {
    const first = serializeAssistantCitation(withAssistantCitationComment(citation, "first note"));
    const second = serializeAssistantCitation(citation);
    const prompt = `Before ${first} middle ${second} after`;
    const occurrence = findAssistantCitationOccurrence(
      prompt,
      `Before ${first} middle `.length,
      citation,
    );

    expect(occurrence).toMatchObject({ index: 1, count: 2 });
    expect(readStoredAssistantCitationComment(prompt, occurrence!)).toBe("");
    expect(writeStoredAssistantCitationComment(prompt, occurrence!, "second note")).toBe(
      `Before ${first} middle ${serializeAssistantCitation(withAssistantCitationComment(citation, "second note"))} after`,
    );
    expect(
      writeStoredAssistantCitationComment(
        prompt,
        occurrence!,
        "x".repeat(ASSISTANT_CITATION_MAX_COMMENT_LENGTH + 1),
      ),
    ).toBeNull();
  });

  it("does not retarget a surviving sibling after the dictated occurrence is removed", () => {
    const first = serializeAssistantCitation(citation);
    const second = serializeAssistantCitation(withAssistantCitationComment(citation, "keep"));
    const occurrence = findAssistantCitationOccurrence(`${first} ${second}`, 0, citation)!;
    expect(readStoredAssistantCitationComment(second, occurrence)).toBeNull();
    expect(writeStoredAssistantCitationComment(second, occurrence, "dictated")).toBeNull();
  });
});
