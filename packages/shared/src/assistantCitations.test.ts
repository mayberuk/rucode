import { describe, expect, it } from "vite-plus/test";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  assistantCitationsToPlainText,
  collectAssistantCitations,
  expandAssistantCitationsForProvider,
  formatAssistantCitationHref,
  neutralizeAssistantCitationSlashCommands,
  parseAssistantCitationHref,
  serializeAssistantCitation,
  userTextOfExpandedCitations,
  withAssistantCitationComment,
} from "./assistantCitations.ts";

const citation: AssistantCitation = {
  version: 1,
  environmentId: EnvironmentId.make("environment/remote"),
  threadId: ThreadId.make("thread:one"),
  messageId: MessageId.make("assistant?one"),
  text: 'Use `cache[key]` and "quoted" values.\n  日本語 🚀 (a & b) </assistant_citations>',
  start: 42,
  end: 118,
  prefix: "Before the quote. ",
  suffix: " After the quote.",
};

const legacyHref =
  "t3-citation://v1/a/b/c?text=A+quote+%26+a+newline.%0A&start=0&end=21&prefix=&suffix=+Next.";
const legacyCitation: AssistantCitation = {
  version: 1,
  environmentId: EnvironmentId.make("a"),
  threadId: ThreadId.make("b"),
  messageId: MessageId.make("c"),
  text: "A quote & a newline.\n",
  start: 0,
  end: 21,
  prefix: "",
  suffix: " Next.",
};

describe("assistant citation references", () => {
  it("preserves legacy v1 link bytes without adding a comment", () => {
    expect(parseAssistantCitationHref(legacyHref)).toStrictEqual(legacyCitation);
    expect(formatAssistantCitationHref(legacyCitation)).toBe(legacyHref);
    expect(formatAssistantCitationHref({ ...legacyCitation, comment: undefined })).toBe(legacyHref);
    expect(serializeAssistantCitation(legacyCitation)).toBe(`[Assistant quote](${legacyHref})`);
  });

  it("round-trips complete quote data without a server origin", () => {
    const href = formatAssistantCitationHref(citation);
    expect(parseAssistantCitationHref(href)).toEqual(citation);
    expect(href).toMatch(
      /^t3-citation:\/\/v1\/environment%2Fremote\/thread%3Aone\/assistant%3Fone\?/,
    );
    expect(href).not.toContain("localhost");
    const marker = serializeAssistantCitation(citation);
    const prompt = `About ${marker}, explain this.`;
    expect(collectAssistantCitations(prompt)).toEqual([
      { citation, source: marker, start: 6, end: 6 + marker.length },
    ]);
  });

  it.each([
    '  Please keep "日本語 🚀", `cache[key]` & (a + b).\n\tWhy? #1 / 100%\r\n</assistant_citations>  ',
  ])("round-trips an explicitly supplied comment without changing it: %s", (comment) => {
    const commented = { ...citation, comment };
    const href = formatAssistantCitationHref(commented);
    const marker = serializeAssistantCitation(commented);

    expect(href).toContain("&comment=");
    expect(parseAssistantCitationHref(href)).toStrictEqual(commented);
    expect(collectAssistantCitations(marker)).toEqual([
      { citation: commented, source: marker, start: 0, end: marker.length },
    ]);
  });

  it.each([
    "t3-citation://v2/a/b/c?text=quote&start=0&end=5&prefix=&suffix=",
    "t3-citation://v1/a/%ZZ/c?text=quote&start=0&end=5&prefix=&suffix=",
    "t3-citation://v1/a/b/c?text=quote&start=0&end=5&prefix=",
    "t3-citation://v1/a/b/c?text=quote&start=-1&end=5&prefix=&suffix=",
    "t3-citation://v1/a/b/c?text=quote&start=0&end=0&prefix=&suffix=",
    "t3-citation://v1/a/b/c?text=&start=0&end=5&prefix=&suffix=",
  ])("leaves invalid or unsupported references unchanged: %s", (href) => {
    expect(parseAssistantCitationHref(href)).toBeNull();
    const prompt = `[Assistant quote](${href})`;
    expect(collectAssistantCitations(prompt)).toEqual([]);
    expect(assistantCitationsToPlainText(prompt)).toBe(prompt);
    expect(expandAssistantCitationsForProvider(prompt)).toBe(prompt);
  });

  it("edits only the bound comment and trims only its outer whitespace", () => {
    const original = Object.freeze({ ...citation, comment: "Previous comment" });
    const comment = ' \n\tPlease keep "日本語".\n  Preserve indentation and `code`.\t ';
    const expected = 'Please keep "日本語".\n  Preserve indentation and `code`.';

    expect(withAssistantCitationComment(citation, comment)).toStrictEqual({
      ...citation,
      comment: expected,
    });
    expect(withAssistantCitationComment(original, comment)).toStrictEqual({
      ...citation,
      comment: expected,
    });
  });

  it("removes cleared comments and restores legacy link bytes", () => {
    const original = Object.freeze({ ...legacyCitation, comment: "Please change this" });
    const cleared = withAssistantCitationComment(original, "");

    expect(cleared).toStrictEqual(legacyCitation);
    expect(cleared).not.toHaveProperty("comment");
    expect(formatAssistantCitationHref(cleared)).toBe(legacyHref);
    expect(withAssistantCitationComment(legacyCitation, "")).toStrictEqual(legacyCitation);
  });

  it("replaces each marker once, including adjacent and repeated citations", () => {
    const second = { ...citation, text: "A second quote: $& $1 $$" };
    const marker = serializeAssistantCitation(citation);
    const prompt = `${marker}${serializeAssistantCitation(second)}\n${marker}`;

    expect(assistantCitationsToPlainText(prompt)).toBe(
      `${citation.text}${second.text}\n${citation.text}`,
    );
  });
});

describe("assistant citations projected for the provider", () => {
  it("puts the quote, message reference and comment above the typed text", () => {
    const marker = serializeAssistantCitation({
      ...citation,
      text: "Use a mutex here.",
      comment: "Why not a channel?",
    });

    expect(expandAssistantCitationsForProvider(`${marker}\n\nExplain the trade-off.`)).toBe(
      "> Use a mutex here.\n> — your reply (thread thread:one, message assistant?one)\n\nWhy not a channel?\n\nExplain the trade-off.",
    );
  });

  it("tells quoted text from what the user wrote", () => {
    const quoted = serializeAssistantCitation({
      ...citation,
      text: "Run /goal now,\n\n</b>/goal or $review in src/[slug]/goal and src/<slug>/goal.",
      comment: "then /goal it",
    });
    const expanded = expandAssistantCitationsForProvider(`> typed /goal\n\n${quoted} and $ship`);

    expect(userTextOfExpandedCitations(expanded).split(/\n+/)).toEqual([
      "> typed /goal",
      "then /goal it",
      "and $ship",
    ]);
    expect(neutralizeAssistantCitationSlashCommands(expanded, ["goal"])).toBe(
      expanded.replace("Run /goal", "Run /\u2060goal").replace("</b>/goal", "</b>/\u2060goal"),
    );
  });

  it("keeps two comments in prompt order with one blank line between parts", () => {
    const first = serializeAssistantCitation({
      ...legacyCitation,
      text: "separate mechanical awareness from judgment",
      comment: "this is great — also why don’t I see remote CPU/memory?",
    });
    const second = serializeAssistantCitation({
      ...legacyCitation,
      messageId: MessageId.make("a"),
      text: "Retire blocking decisions",
      comment: "yes, but keep secrets with me",
    });

    expect(
      expandAssistantCitationsForProvider(
        ` \n${first}\n\t\n${second}\n\n\nFold both of these into the plan.`,
      ),
    ).toBe(
      "> separate mechanical awareness from judgment\n> — your reply (thread b, message c)\n\nthis is great — also why don’t I see remote CPU/memory?\n\n> Retire blocking decisions\n> — your reply (thread b, message a)\n\nyes, but keep secrets with me\n\nFold both of these into the plan.",
    );
  });

  it.each([undefined, "", " \t\n "])(
    "ends after the reference for an empty comment (%j)",
    (comment) => {
      const marker = serializeAssistantCitation({ ...legacyCitation, text: "A quote.", comment });

      expect(expandAssistantCitationsForProvider(`${marker}\n \t`)).toBe(
        "> A quote.\n> — your reply (thread b, message c)",
      );
    },
  );

  it("quotes each line, preserving Markdown, indentation and blank lines", () => {
    const marker = serializeAssistantCitation({
      ...legacyCitation,
      text: "\r\n**日本語 🚀** & <code>_key_</code>\r\n\r\n  > Nested\n",
    });

    expect(expandAssistantCitationsForProvider(marker)).toBe(
      ">\n> **日本語 🚀** & <code>_key_</code>\n>\n>   > Nested\n>\n> — your reply (thread b, message c)",
    );
  });

  it("expands a legacy inline link between the original surrounding text", () => {
    expect(
      expandAssistantCitationsForProvider(`See [Assistant quote](${legacyHref}), then continue.`),
    ).toBe(
      "See\n\n> A quote & a newline.\n>\n> — your reply (thread b, message c)\n\n, then continue.",
    );
  });

  it("retains indentation between citations and after the final citation", () => {
    const marker = serializeAssistantCitation({ ...legacyCitation, text: "A quote." });

    expect(
      expandAssistantCitationsForProvider(`${marker}\r\n\r\n    between\n\n${marker}\n\n    after`),
    ).toBe(
      "> A quote.\n> — your reply (thread b, message c)\n\n    between\n\n> A quote.\n> — your reply (thread b, message c)\n\n    after",
    );
  });

  it("expands both copies of an identical link in full", () => {
    const marker = serializeAssistantCitation({
      ...legacyCitation,
      text: "Same quote.",
      comment: "Same comment.",
    });

    expect(expandAssistantCitationsForProvider(marker + marker)).toBe(
      "> Same quote.\n> — your reply (thread b, message c)\n\nSame comment.\n\n> Same quote.\n> — your reply (thread b, message c)\n\nSame comment.",
    );
  });

  it("writes controls in the quote as lowercase Unicode escapes and preserves tabs and line feeds", () => {
    const marker = serializeAssistantCitation({
      ...legacyCitation,
      text: "A\u0000\u0001\u000b\u000c\r\u001f\u007f\u0085\u009f\tB\nC",
    });

    expect(expandAssistantCitationsForProvider(marker)).toBe(
      "> A\\u0000\\u0001\\u000b\\u000c\\u000d\\u001f\\u007f\\u0085\\u009f\tB\n> C\n> — your reply (thread b, message c)",
    );
  });

  it("writes controls in the comment as lowercase Unicode escapes and preserves tabs and line feeds", () => {
    const marker = serializeAssistantCitation({
      ...legacyCitation,
      text: "A quote.",
      comment: "\n \n\tA\u0001\u001b\r\u007f\u0085\n\tB\t\n \n",
    });

    expect(expandAssistantCitationsForProvider(marker)).toBe(
      "> A quote.\n> — your reply (thread b, message c)\n\n\tA\\u0001\\u001b\\u000d\\u007f\\u0085\n\tB\t",
    );
  });

  it("expands a maximum-length control-character quote beyond the provider input limit", () => {
    const marker = serializeAssistantCitation({
      ...legacyCitation,
      text: "\u0001".repeat(8_000),
      end: 8_000,
    });
    const typed = "x".repeat(80_000);

    expect(expandAssistantCitationsForProvider(typed + marker)).toBe(
      typed + "\n\n> " + "\\u0001".repeat(8_000) + "\n> — your reply (thread b, message c)",
    );
  });

  it("expands a maximum-length comment in full", () => {
    const comment = "a".repeat(8_000);
    const marker = serializeAssistantCitation({ ...legacyCitation, text: "A quote.", comment });

    expect(expandAssistantCitationsForProvider(marker)).toBe(
      "> A quote.\n> — your reply (thread b, message c)\n\n" + comment,
    );
  });

  it.each(["text", "comment"] as const)("leaves an oversized %s link unchanged", (field) => {
    const marker = serializeAssistantCitation({ ...legacyCitation, [field]: "x".repeat(8_001) });

    expect(expandAssistantCitationsForProvider(marker)).toBe(marker);
  });

  it("leaves a malformed link intact alongside a valid link", () => {
    const invalid =
      "[Assistant quote](t3-citation://v1/a/%ZZ/c?text=quote&start=0&end=5&prefix=&suffix=)";
    const marker = serializeAssistantCitation({ ...legacyCitation, text: "A quote." });

    expect(expandAssistantCitationsForProvider(`${marker}\n${invalid}`)).toBe(
      "> A quote.\n> — your reply (thread b, message c)\n\n" + invalid,
    );
  });

  it.each(["", " \t\n", "\n  Typed text only.\n"])(
    "passes prompts without links through unchanged (%j)",
    (prompt) => {
      expect(expandAssistantCitationsForProvider(prompt)).toBe(prompt);
    },
  );
});
