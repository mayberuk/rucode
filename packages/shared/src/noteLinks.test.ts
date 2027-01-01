import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  formatComposerContextReference,
  toKindScopedComposerContextId,
} from "./composerContextReferences.ts";
import {
  formatNoteLink,
  noteLinksClipboard,
  noteReferencesToLinks,
  replaceNoteLinks,
} from "./noteLinks.ts";

const note = { environmentId: EnvironmentId.make("device-1"), key: "2026-12-29-kj0sm2j9" };

const linksIn = (markdown: string) => {
  const found: Array<{ environmentId: string; key: string; title: string }> = [];
  replaceNoteLinks(markdown, (link, title) => {
    found.push({ ...link, title });
    return undefined;
  });
  return found;
};

describe("note links", () => {
  it.each([
    "Fix the crash",
    "Fix [beta] crash \\ on <Enter>",
    "Rename `read_note` to **readNote**",
    "Trailing bracket ]",
  ])("reads back the title it was written with: %s", (title) => {
    expect(linksIn(`- ${formatNoteLink(note, title)}`)).toEqual([{ ...note, title }]);
  });

  it("keeps a title's lone backtick from pairing with code after the link", () => {
    expect(linksIn(`${formatNoteLink(note, "Fix ` key")} uses \`foo\``)).toEqual([
      { ...note, title: "Fix ` key" },
    ]);
  });

  it("keeps a key that would end a Markdown destination", () => {
    const named = { ...note, key: "release (v2) plan/b" };
    expect(linksIn(formatNoteLink(named, "Plan"))).toEqual([{ ...named, title: "Plan" }]);
  });

  it("copies several notes as a list, one link each", () => {
    const other = { ...note, key: "2026-12-30-a1b2c3d4" };
    const { text, html } = noteLinksClipboard([
      { ...note, title: "Fix <input>" },
      { ...other, title: "Order flowers" },
    ]);
    expect(linksIn(text)).toEqual([
      { ...note, title: "Fix <input>" },
      { ...other, title: "Order flowers" },
    ]);
    expect(text.split("\n")).toHaveLength(2);
    expect(html).toContain(">Fix &lt;input&gt;</a></li>");
  });

  it("leaves links written as code", () => {
    const link = formatNoteLink(note, "Fix the crash");
    const text = `\`${link}\`\n\n\`\`\`\n${link}\n\`\`\``;
    expect(replaceNoteLinks(text, () => "replaced")).toBe(text);
  });

  it("writes a note chip's reference as a link and leaves other chips", () => {
    const contextId = toKindScopedComposerContextId("note", "one");
    const chip = formatComposerContextReference({ kind: "note", contextId, label: "Fix" });
    const terminal = formatComposerContextReference({
      kind: "terminal",
      contextId: toKindScopedComposerContextId("terminal", "two"),
      label: "zsh",
    });
    expect(
      noteReferencesToLinks(`${chip} and ${terminal}`, (id) =>
        id === contextId ? { ...note, title: "Fix the crash" } : undefined,
      ),
    ).toBe(`${formatNoteLink(note, "Fix the crash")} and ${terminal}`);
  });
});
