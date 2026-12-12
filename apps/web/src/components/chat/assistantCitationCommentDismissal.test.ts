import { describe, expect, it } from "vite-plus/test";

import { resolveAssistantCitationCommentDismissal } from "./assistantCitationCommentDismissal";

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
